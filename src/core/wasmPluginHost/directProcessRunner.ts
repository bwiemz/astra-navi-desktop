import { spawn } from "node:child_process";
import type { WasmPluginWsManager } from "../wasmPluginWs.ts";
import type { WasmPluginTrustTier } from "../../shared/wasmCommunityIpc.ts";
import {
  MAX_NDJSON_DEPTH,
  MAX_NDJSON_LINE_BYTES,
  REVOCATION_ABORT_FAILSAFE_MS,
  REVOCATION_SIGKILL_FALLBACK_MS,
} from "./constants.ts";
import {
  type HostcallConcurrencySemaphore,
  parseBoundedNdjsonFrame,
  type WasmActiveProcessRegistry,
} from "./ndjsonAndProcess.ts";
import type { WasmSpawnOutcome } from "./types.ts";
import { buildCleanWasmHostEnv } from "./wasmtimeProbe.ts";

export interface DirectWasmtimeRunParams {
  wasmtimeBinaryPath: string;
  wasmtimeArgs: string[];
  activeScratchDir: string;
  platform: NodeJS.Platform | undefined;
  runId: string;
  pluginId: string;
  trustTier: WasmPluginTrustTier;
  publisherKeyId?: string;
  publisherFingerprintSha256?: string;
  timeoutMs: number;
  maxStdoutBytes: number;
  maxStderrBytes: number;
  invokePayload: Record<string, unknown>;
  processRegistry: WasmActiveProcessRegistry;
  hostcallSemaphore: HostcallConcurrencySemaphore;
  wsManager: WasmPluginWsManager;
  signal?: AbortSignal;
  dispatchHostFrame: (
    frame: Record<string, unknown>,
    writeHostResponse: (resp: unknown) => void,
    trackPromise: (p: Promise<void>) => void,
    isCancelled: () => boolean,
  ) => boolean;
}

export function runDirectWasmtimeProcess(params: DirectWasmtimeRunParams): Promise<WasmSpawnOutcome> {
  return new Promise<WasmSpawnOutcome>((resolveSpawn) => {
    const {
      wasmtimeBinaryPath,
      wasmtimeArgs,
      activeScratchDir,
      platform,
      runId,
      pluginId,
      trustTier,
      publisherKeyId,
      publisherFingerprintSha256,
      timeoutMs,
      maxStdoutBytes,
      maxStderrBytes,
      invokePayload,
      processRegistry,
      hostcallSemaphore,
      wsManager,
      signal,
      dispatchHostFrame,
    } = params;
    const child = spawn(wasmtimeBinaryPath, wasmtimeArgs, {
      cwd: activeScratchDir,
      env: buildCleanWasmHostEnv(platform),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

      let stdoutBytes = 0;
      let stderrBytes = 0;
      let stdoutText = "";
      let stderrText = "";
      let lineBuffer = "";
      let timedOut = false;
      let outputExceeded = false;
      let hostCallBlocked = false;
      let protocolViolation: string | null = null;
      let revokedReason: string | null = null;
      let finalFrame: { ok?: boolean; result?: unknown; error?: string } | null = null;
      let settled = false;
      let exited = false;
      const exitWaiters = new Set<() => void>();
      const inFlightHostCalls = new Set<Promise<void>>();

      const notifyExited = (): void => {
        if (exited) return;
        exited = true;
        for (const w of exitWaiters) w();
        exitWaiters.clear();
      };

      const terminateFast = (sig: NodeJS.Signals): void => {
        wsManager.closeAll();
        try {
          if (!child.stdin.destroyed) child.stdin.destroy();
        } catch {
          // ignore
        }
        try {
          child.kill(sig);
        } catch {
          try {
            child.kill();
          } catch {
            // already gone
          }
        }
      };

      const abortForRevocation = (reason: string): Promise<void> => {
        if (!revokedReason) revokedReason = reason;
        if (exited || settled || child.exitCode !== null || child.signalCode !== null) {
          notifyExited();
          return Promise.resolve();
        }
        return new Promise<void>((resolveAbort) => {
          let done = false;
          let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
          let failsafeTimer: ReturnType<typeof setTimeout> | null = null;
          const finishAbort = (): void => {
            if (done) return;
            done = true;
            if (fallbackTimer) clearTimeout(fallbackTimer);
            if (failsafeTimer) clearTimeout(failsafeTimer);
            exitWaiters.delete(finishAbort);
            resolveAbort();
          };
          exitWaiters.add(finishAbort);
          terminateFast("SIGTERM");
          fallbackTimer = setTimeout(() => {
            if (!exited && child.exitCode === null && child.signalCode === null) {
              terminateFast("SIGKILL");
            }
          }, REVOCATION_SIGKILL_FALLBACK_MS);
          failsafeTimer = setTimeout(() => {
            if (!exited && child.exitCode === null && child.signalCode === null) {
              terminateFast("SIGKILL");
            }
            finishAbort();
          }, REVOCATION_ABORT_FAILSAFE_MS);
        });
      };

      const unregisterProcess = processRegistry.register({
        runId,
        pluginId: pluginId,
        trustTier,
        ...(publisherKeyId ? { publisherKeyId: publisherKeyId } : {}),
        ...(publisherFingerprintSha256
          ? { publisherFingerprintSha256: publisherFingerprintSha256 }
          : {}),
        ...(typeof child.pid === "number" ? { pid: child.pid } : {}),
        startedAtMs: Date.now(),
        abort: abortForRevocation,
      });

      const finish = (
        exitCode: number | null,
        sig: NodeJS.Signals | null,
        spawnError?: string,
      ): void => {
        if (settled) return;
        settled = true;
        notifyExited();
        unregisterProcess();
        clearTimeout(killTimer);
        signal?.removeEventListener("abort", onAbort);
        wsManager.closeAll();
        resolveSpawn({
          exitCode,
          signal: sig,
          stdout: stdoutText,
          stderr: stderrText,
          timedOut,
          outputExceeded,
          hostCallBlocked,
          protocolViolation,
          revokedReason,
          peakInFlightHostcalls: hostcallSemaphore.peakInFlight,
          finalFrame,
          ...(spawnError ? { spawnError } : {}),
        });
      };

      const killChild = (): void => {
        terminateFast("SIGKILL");
      };

      // Host wall-clock kill timer sits slightly above Wasmtime's internal epoch timeout
      // so Wasmtime gets first chance to emit a clean timeout trap.
      const killTimer = setTimeout(() => {
        timedOut = true;
        killChild();
      }, timeoutMs + 750);

      const onAbort = (): void => {
        killChild();
      };
      if (signal) {
        if (signal.aborted) {
          killChild();
        } else {
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }

      const writeHostResponse = (resp: unknown): void => {
        if (
          resp &&
          typeof resp === "object" &&
          (resp as { blocked?: unknown }).blocked === true
        ) {
          hostCallBlocked = true;
        }
        if (!settled && !exited && !child.stdin.destroyed && !child.stdin.writableEnded) {
          child.stdin.write(`${JSON.stringify(resp)}\n`);
        }
      };

      const handleStdoutLine = (rawLine: string): void => {
        if (protocolViolation || revokedReason) return;
        const parsedFrame = parseBoundedNdjsonFrame(rawLine, {
          maxDepth: MAX_NDJSON_DEPTH,
          maxLineBytes: MAX_NDJSON_LINE_BYTES,
        });
        if (!parsedFrame.ok) {
          if (
            parsedFrame.reason === "depth_exceeded" ||
            parsedFrame.reason === "line_too_large"
          ) {
            protocolViolation =
              parsedFrame.error ?? "Plugin NDJSON frame violated host framing limits.";
            hostCallBlocked = true;
            killChild();
          }
          return;
        }
        const parsed = parsedFrame.value;
        if (
          dispatchHostFrame(
            parsed,
            writeHostResponse,
            (p) => {
              inFlightHostCalls.add(p);
              void p.finally(() => inFlightHostCalls.delete(p));
            },
            () => settled || exited || revokedReason !== null,
          )
        ) {
          return;
        }
        const kind = parsed["kind"];
        if (kind === "result" || typeof parsed["ok"] === "boolean") {
          finalFrame = {
            ok: parsed["ok"] === true,
            ...(parsed["result"] !== undefined ? { result: parsed["result"] } : {}),
            ...(typeof parsed["error"] === "string" ? { error: parsed["error"] } : {}),
          };
          // Close stdin cleanly so guests waiting on stdin EOF exit immediately.
          if (!child.stdin.destroyed && !child.stdin.writableEnded) {
            child.stdin.end();
          }
        }
      };

      child.stdout.on("data", (chunk: Buffer) => {
        stdoutBytes += chunk.byteLength;
        if (stdoutBytes > maxStdoutBytes) {
          outputExceeded = true;
          killChild();
          return;
        }
        const text = chunk.toString("utf8");
        stdoutText += text;
        lineBuffer += text;
        let nl = lineBuffer.indexOf("\n");
        while (nl !== -1) {
          const line = lineBuffer.slice(0, nl);
          lineBuffer = lineBuffer.slice(nl + 1);
          handleStdoutLine(line);
          if (protocolViolation || revokedReason) return;
          nl = lineBuffer.indexOf("\n");
        }
        if (Buffer.byteLength(lineBuffer, "utf8") > MAX_NDJSON_LINE_BYTES) {
          protocolViolation = `Plugin NDJSON frame exceeded maximum line size (${MAX_NDJSON_LINE_BYTES} bytes).`;
          hostCallBlocked = true;
          killChild();
        }
      });

      child.stderr.on("data", (chunk: Buffer) => {
        if (stderrBytes >= maxStderrBytes) return;
        const remaining = maxStderrBytes - stderrBytes;
        const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
        stderrBytes += slice.byteLength;
        stderrText += slice.toString("utf8");
      });

      child.stdin.on("error", () => undefined);
      child.on("exit", () => notifyExited());
      child.on("error", (err) => finish(null, null, err.message));
      child.on("close", (code, sig) => {
        notifyExited();
        if (!protocolViolation && !revokedReason && lineBuffer.trim()) {
          handleStdoutLine(lineBuffer);
          lineBuffer = "";
        }
        void Promise.allSettled([...inFlightHostCalls]).finally(() => {
          finish(code, sig);
        });
      });

      // Deliver the structured invocation payload as a single NDJSON line.
      // Keep stdin open for bidirectional NDJSON hostcalls (VFS, KV, embed, HTTP, WS);
      // stdin closes automatically when the guest emits its `result` frame.
      child.stdin.write(`${JSON.stringify(invokePayload)}\n`);
    });
}
