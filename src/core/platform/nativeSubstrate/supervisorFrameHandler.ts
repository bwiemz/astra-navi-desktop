import {
  decodeBinaryAudioPcmPayload,
  NATIVE_PROTOCOL_VERSION,
  NativeFrameType,
} from "./framing.ts";
import { constantTimeTokenEqual } from "./security.ts";
import { SHMEM_CONTROL_PLANE_BYTES, ShmemSafetyFlags } from "./shmemConstants.ts";
import type {
  BinaryAudioPcmChunk,
  DecodedNativeFrame,
  NativeHelloResult,
  NativeSubstrateEvent,
  PendingPcm,
  PendingPong,
  PendingRpc,
  ShmemControlPlaneSnapshot,
} from "./types.ts";

export interface SupervisorFrameHandlerContext {
  platform: "linux" | "win32" | "darwin";
  readonly helloWaiter: {
    nonce: string;
    resolve: (res: NativeHelloResult) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  } | null;
  clearHelloWaiter(): void;
  setCapabilitiesList(caps: string[]): void;
  pendingRpc: Map<string, PendingRpc>;
  pendingPongs: PendingPong[];
  pendingPcmWaiters: PendingPcm[];
  now(): number;
  onEvent?: (event: NativeSubstrateEvent) => void;
  onAudioPcm?: (chunk: BinaryAudioPcmChunk) => void;
  onTakeover?: (signal: ShmemControlPlaneSnapshot) => void;
  markDegraded(reason: string): void;
  failAllPending(reason: string): void;
  applyRemoteControlPlaneBytes(bytes: Buffer): ShmemControlPlaneSnapshot;
  currentControlPlaneSnapshot(): ShmemControlPlaneSnapshot;
}

export function handleIncomingNativeFrame(
  ctx: SupervisorFrameHandlerContext,
  frame: DecodedNativeFrame,
): void {
    if (frame.type === NativeFrameType.HELLO) {
      const hw = ctx.helloWaiter;
      if (!hw) return;
      ctx.clearHelloWaiter();
      clearTimeout(hw.timer);
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(frame.payload.toString("utf8")) as Record<string, unknown>;
      } catch {
        hw.reject(new Error("Malformed JSON in native helper HELLO reply."));
        return;
      }
      if (parsed["ok"] !== true || parsed["authenticated"] !== true) {
        hw.reject(
          new Error(
            typeof parsed["error"] === "string"
              ? parsed["error"]
              : "Native helper rejected HELLO authentication.",
          ),
        );
        return;
      }
      const nonceEcho = typeof parsed["nonceEcho"] === "string" ? parsed["nonceEcho"] : undefined;
      if (nonceEcho !== undefined && !constantTimeTokenEqual(nonceEcho, hw.nonce)) {
        hw.reject(new Error("Native helper HELLO nonce verification failed."));
        return;
      }
      const caps = Array.isArray(parsed["capabilities"])
        ? parsed["capabilities"].filter((c): c is string => typeof c === "string")
        : [];
      ctx.setCapabilitiesList(caps);
      hw.resolve({
        ok: true,
        authenticated: true,
        backend: typeof parsed["backend"] === "string" ? parsed["backend"] : "native",
        platform: typeof parsed["platform"] === "string" ? parsed["platform"] : ctx.platform,
        version: typeof parsed["version"] === "string" ? parsed["version"] : "1.0.0",
        protocolVersion:
          typeof parsed["protocolVersion"] === "number"
            ? parsed["protocolVersion"]
            : NATIVE_PROTOCOL_VERSION,
        ...(nonceEcho ? { nonceEcho } : {}),
        capabilities: caps,
      });
      return;
    }

    if (frame.type === NativeFrameType.JSON_RPC_RES) {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(frame.payload.toString("utf8")) as Record<string, unknown>;
      } catch {
        return;
      }
      const id = typeof parsed["id"] === "string" ? parsed["id"] : String(parsed["id"] ?? "");
      const waiter = ctx.pendingRpc.get(id);
      if (!waiter) return;
      ctx.pendingRpc.delete(id);
      clearTimeout(waiter.timer);
      if (parsed["ok"] === true) {
        waiter.resolve(parsed["result"]);
      } else {
        waiter.reject(
          new Error(
            typeof parsed["error"] === "string" ? parsed["error"] : "Native helper RPC error.",
          ),
        );
      }
      return;
    }

    if (frame.type === NativeFrameType.PONG) {
      const payloadStr = frame.payload.toString("utf8");
      const idx = ctx.pendingPongs.findIndex((p) => p.expected === payloadStr);
      const entry = idx >= 0 ? ctx.pendingPongs.splice(idx, 1)[0] : ctx.pendingPongs.shift();
      if (!entry) return;
      clearTimeout(entry.timer);
      entry.resolve({ ok: true, latencyMs: Math.max(0, ctx.now() - entry.sentAt) });
      return;
    }

    if (frame.type === NativeFrameType.BINARY_AUDIO_PCM) {
      let chunk: BinaryAudioPcmChunk;
      try {
        chunk = decodeBinaryAudioPcmPayload(frame.payload);
      } catch {
        return;
      }
      const waiter = ctx.pendingPcmWaiters.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(chunk);
      }
      ctx.onAudioPcm?.(chunk);
      return;
    }

    if (frame.type === NativeFrameType.EVENT) {
      try {
        const parsed = JSON.parse(frame.payload.toString("utf8")) as Record<string, unknown>;
        const eventName = typeof parsed["event"] === "string" ? parsed["event"] : "event";
        const data =
          typeof parsed["data"] === "object" && parsed["data"] !== null
            ? (parsed["data"] as Record<string, unknown>)
            : parsed;
        ctx.onEvent?.({ event: eventName, data });
      } catch {
        // ignore malformed unsolicited event
      }
      return;
    }

    if (frame.type === NativeFrameType.SHMEM_CONTROL || frame.type === NativeFrameType.TAKEOVER_SIGNAL) {
      if (frame.payload.byteLength >= SHMEM_CONTROL_PLANE_BYTES) {
        try {
          const snap = ctx.applyRemoteControlPlaneBytes(frame.payload.subarray(0, SHMEM_CONTROL_PLANE_BYTES));
          if (
            frame.type === NativeFrameType.TAKEOVER_SIGNAL ||
            (snap.safetyFlags & ShmemSafetyFlags.TAKEOVER_ABORT) !== 0
          ) {
            ctx.onTakeover?.(ctx.currentControlPlaneSnapshot());
          }
          ctx.onEvent?.({
            event:
              frame.type === NativeFrameType.TAKEOVER_SIGNAL ? "physical_takeover" : "shmem_control",
            data: {
              controlEpoch: snap.controlEpoch.toString(),
              safetyFlags: snap.safetyFlags,
              leaseState: snap.leaseState,
              leaseTargetPid: snap.leaseTargetPid,
              activeCaptureFps: snap.activeCaptureFps,
              takeoverTier: snap.takeoverTier,
            },
          });
        } catch {
          // ignore malformed control plane packet fail-closed
        }
      }
      return;
    }

    if (frame.type === NativeFrameType.ERROR) {
      let msg = "Native helper returned framing error.";
      let code = "ERROR";
      try {
        const parsed = JSON.parse(frame.payload.toString("utf8")) as Record<string, unknown>;
        if (typeof parsed["code"] === "string") code = parsed["code"];
        if (typeof parsed["message"] === "string") msg = `${code}: ${parsed["message"]}`;
      } catch {
        const text = frame.payload.toString("utf8").trim();
        if (text) msg = text;
      }
      if (code === "AUTH_FAILED") {
        ctx.markDegraded(msg);
      }
      if (ctx.helloWaiter) {
        const hw = ctx.helloWaiter;
        ctx.clearHelloWaiter();
        clearTimeout(hw.timer);
        hw.reject(new Error(msg));
        return;
      }
      ctx.failAllPending(msg);
    }
}
