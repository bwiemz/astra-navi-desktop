import type { Socket } from "node:net";
import {
  encodeWyomingEvent,
  WyomingFrameParser,
  type WyomingEvent,
} from "../../../plugins/home-assistant-mqtt/wyoming.ts";
import { normalizeClientIp } from "../listenerSecurity.ts";
import { withoutSecrets } from "../secrets.ts";
import { processWyomingBridgeEvent } from "./bridgeProtocol.ts";
import {
  AUTHENTICATED_HARD_QUEUE_CAP,
  AUTHENTICATED_PAUSE_HIGH_WATER,
  AUTHENTICATED_RESUME_LOW_WATER,
  DEFAULT_MAX_PENDING_FRAMES,
  MAX_UTTERANCE_AUDIO_BYTES,
} from "./constantsAndHelpers.ts";
import type {
  HardwareMuteState,
  WyomingBridgeConnectionDeps,
  WyomingBridgeEventState,
  WyomingSatelliteState,
} from "./types.ts";

export function handleWyomingBridgeConnection(
  deps: WyomingBridgeConnectionDeps,
  socket: Socket,
): void {
  const remoteIp = normalizeClientIp(socket.remoteAddress);
  if (!deps.isRemoteAddressAllowed(socket.remoteAddress)) {
    socket.destroy();
    return;
  }
  if (deps.sockets.size >= deps.maxConnections) {
    socket.destroy();
    return;
  }
  let ipConnCount = 0;
  for (const ip of deps.socketIps.values()) {
    if (ip === remoteIp) ipConnCount += 1;
  }
  if (ipConnCount >= deps.maxConnectionsPerIp) {
    socket.destroy();
    return;
  }

  const connRate = deps.preAuthLimiter.consume(`ip:${remoteIp}`);
  if (!connRate.allowed) {
    deps.drainingSockets.add(socket);
    let drainTimer: ReturnType<typeof setTimeout> | null = null;
    const finishDrain = (): void => {
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = null;
      }
      deps.drainingSockets.delete(socket);
    };
    socket.once("close", finishDrain);
    socket.on("error", () => {
      finishDrain();
      if (!socket.destroyed) socket.destroy();
    });
    if (!socket.destroyed && socket.writable) {
      drainTimer = setTimeout(() => {
        drainTimer = null;
        if (!socket.destroyed) socket.destroy();
      }, 250);
      drainTimer.unref?.();
      try {
        socket.end(
          encodeWyomingEvent({
            type: "error",
            data: { code: "rate_limited", text: "Wyoming connection rate limit exceeded." },
          }),
        );
      } catch {
        finishDrain();
        socket.destroy();
      }
    } else {
      finishDrain();
      socket.destroy();
    }
    return;
  }

  deps.sockets.add(socket);
  deps.socketIps.set(socket, remoteIp);

  const parser = new WyomingFrameParser();
  const state: WyomingBridgeEventState = {
    audioChunks: [],
    audioBytes: 0,
    audioFormat: { rate: 16_000, width: 2, channels: 1 },
    pendingLanguage: undefined,
    boundSatelliteId: null,
    utteranceAbortedByMute: false,
    authenticated: false,
    verifiedToken: null,
    closed: false,
    authTimer: null,
  };
  let detachScrubber: (() => void) | null = null;
  const queuedEvents: WyomingEvent[] = [];
  let queuedAudioBytes = 0;
  let queuedControlEvents = 0;
  let activeOutboundWrites = 0;
  let drainingQueue = false;
  let pausedForBackpressure = false;
  let forceDestroyTimer: ReturnType<typeof setTimeout> | null = null;
  const maxQueuedAudioBytes = Math.max(
    deps.maxSocketBackpressureBytes * 16,
    MAX_UTTERANCE_AUDIO_BYTES,
  );
  const pauseAudioHighWaterBytes = Math.max(64 * 1024, deps.maxSocketBackpressureBytes);
  const resumeAudioLowWaterBytes = Math.floor(pauseAudioHighWaterBytes / 2);

  const scrubPendingChunks = (): { bytesZeroized: number; residualNonZeroBytes: number } => {
    let bytesZeroized = 0;
    let residualNonZeroBytes = 0;
    for (const buf of state.audioChunks) {
      buf.fill(0);
      bytesZeroized += buf.byteLength;
      for (let i = 0; i < buf.length; i += 1) {
        if (buf[i] !== 0) residualNonZeroBytes += 1;
      }
    }
    state.audioChunks = [];
    state.audioBytes = 0;
    return { bytesZeroized, residualNonZeroBytes };
  };

  const writeEvent = (ev: WyomingEvent): boolean => {
    if (socket.destroyed || !socket.writable) return false;
    if (socket.writableLength > deps.maxSocketBackpressureBytes) {
      state.closed = true;
      socket.destroy();
      return false;
    }
    const encoded = encodeWyomingEvent(ev);
    if (encoded.length > deps.maxResponseBytes) {
      if (ev.type !== "error") {
        const errBuf = encodeWyomingEvent({
          type: "error",
          data: { code: "response_too_large", text: "Wyoming response exceeded maximum size." },
        });
        if (errBuf.length <= deps.maxResponseBytes) socket.write(errBuf);
      }
      return false;
    }
    socket.write(encoded);
    return true;
  };

  const waitForDrain = (): Promise<boolean> =>
    new Promise<boolean>((resolveDrain) => {
      if (state.closed || socket.destroyed || !socket.writable) {
        resolveDrain(false);
        return;
      }
      // In Node.js, "drain" is only emitted when writableNeedDrain is true; returning immediately
      // avoids deadlocking when maxSocketBackpressureBytes is below socket.writableHighWaterMark.
      if (!socket.writableNeedDrain) {
        resolveDrain(true);
        return;
      }
      let settled = false;
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.off("drain", onDrain);
        socket.off("close", onFail);
        socket.off("error", onFail);
        resolveDrain(ok);
      };
      const onDrain = (): void => finish(!state.closed && !socket.destroyed && socket.writable);
      const onFail = (): void => finish(false);
      // Wait cleanly for kernel drain up to the connection idle timeout so long streamed replies
      // never cut off mid-utterance while the peer is actively reading.
      const timer = setTimeout(() => {
        finish(false);
        state.closed = true;
        if (!socket.destroyed) socket.destroy();
      }, Math.max(deps.requestTimeoutMs, deps.idleTimeoutMs));
      timer.unref?.();
      socket.once("drain", onDrain);
      socket.once("close", onFail);
      socket.once("error", onFail);
    });

  const writeWithCallback = (encoded: Buffer): Promise<boolean> =>
    new Promise<boolean>((resolveWrite) => {
      if (state.closed || socket.destroyed || !socket.writable) {
        resolveWrite(false);
        return;
      }
      let settled = false;
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.off("close", onFail);
        socket.off("error", onFail);
        resolveWrite(ok);
      };
      const onFail = (): void => finish(false);
      const timer = setTimeout(() => {
        finish(false);
        state.closed = true;
        if (!socket.destroyed) socket.destroy();
      }, Math.max(deps.requestTimeoutMs, deps.idleTimeoutMs));
      timer.unref?.();
      socket.once("close", onFail);
      socket.once("error", onFail);
      try {
        socket.write(encoded, (err) => {
          finish(!err && !state.closed && !socket.destroyed && socket.writable);
        });
      } catch {
        finish(false);
      }
    });

  const writeEventAsync = async (ev: WyomingEvent): Promise<boolean> => {
    if (state.closed || socket.destroyed || !socket.writable) return false;
    const encoded = encodeWyomingEvent(ev);
    if (encoded.length > deps.maxResponseBytes) {
      if (ev.type !== "error") {
        const errBuf = encodeWyomingEvent({
          type: "error",
          data: { code: "response_too_large", text: "Wyoming response exceeded maximum size." },
        });
        if (errBuf.length <= deps.maxResponseBytes) socket.write(errBuf);
      }
      return false;
    }
    activeOutboundWrites += 1;
    try {
      if (socket.writableLength >= deps.maxSocketBackpressureBytes && socket.writableNeedDrain) {
        if (!(await waitForDrain())) return false;
      }
      if (state.closed || socket.destroyed || !socket.writable) return false;
      if (socket.writableLength >= deps.maxSocketBackpressureBytes && !socket.writableNeedDrain) {
        if (!(await writeWithCallback(encoded))) return false;
        if (socket.writableNeedDrain && !(await waitForDrain())) return false;
        return true;
      }
      const ok = socket.write(encoded);
      if (!ok && socket.writableNeedDrain) {
        if (!(await waitForDrain())) return false;
      }
      return true;
    } finally {
      activeOutboundWrites = Math.max(0, activeOutboundWrites - 1);
    }
  };

  const cleanup = (): void => {
    state.closed = true;
    scrubPendingChunks();
    detachScrubber?.();
    detachScrubber = null;
    if (state.boundSatelliteId) {
      const entry = deps.satelliteSockets.get(state.boundSatelliteId);
      if (entry?.socket === socket) {
        deps.satelliteSockets.delete(state.boundSatelliteId);
        deps.router.markDisconnected(state.boundSatelliteId);
      }
      state.boundSatelliteId = null;
    }
    if (state.authTimer) {
      clearTimeout(state.authTimer);
      state.authTimer = null;
    }
    if (forceDestroyTimer) {
      clearTimeout(forceDestroyTimer);
      forceDestroyTimer = null;
    }
    deps.sockets.delete(socket);
    deps.socketIps.delete(socket);
  };
  socket.on("close", cleanup);
  socket.on("error", cleanup);

  const closeSocketWithFrame = (ev: WyomingEvent): void => {
    if (state.closed) return;
    state.closed = true;
    if (state.authTimer) {
      clearTimeout(state.authTimer);
      state.authTimer = null;
    }
    if (!socket.destroyed && socket.writable) {
      if (!forceDestroyTimer) {
        forceDestroyTimer = setTimeout(() => {
          forceDestroyTimer = null;
          if (!socket.destroyed) socket.destroy();
        }, 250);
        forceDestroyTimer.unref?.();
      }
      try {
        socket.end(encodeWyomingEvent(ev));
      } catch {
        if (forceDestroyTimer) {
          clearTimeout(forceDestroyTimer);
          forceDestroyTimer = null;
        }
        socket.destroy();
      }
    } else {
      socket.destroy();
    }
  };

  state.authTimer = setTimeout(() => {
    if (!state.authenticated && !state.closed) {
      closeSocketWithFrame({
        type: "error",
        data: { code: "auth_timeout", text: "Wyoming authentication timed out." },
      });
    }
  }, deps.authTimeoutMs);
  state.authTimer.unref?.();

  socket.setTimeout(deps.idleTimeoutMs);
  socket.on("timeout", () => {
    if (
      !state.closed &&
      (drainingQueue || queuedEvents.length > 0 || activeOutboundWrites > 0)
    ) {
      // Node.js socket "timeout" is one-shot; re-arm so the socket is still reaped once idle.
      socket.setTimeout(deps.idleTimeoutMs);
      return;
    }
    state.closed = true;
    socket.destroy();
  });

  const bindSatelliteFromData = (data: Record<string, unknown>): WyomingSatelliteState | null => {
    const satIdRaw =
      typeof data["satelliteId"] === "string"
        ? data["satelliteId"]
        : typeof data["satellite_id"] === "string"
          ? data["satellite_id"]
          : state.boundSatelliteId;
    const roomIdRaw =
      typeof data["roomId"] === "string"
        ? data["roomId"]
        : typeof data["room_id"] === "string"
          ? data["room_id"]
          : typeof data["area"] === "string"
            ? data["area"]
            : undefined;
    if (!satIdRaw || !roomIdRaw) return null;
    const muteRaw =
      data["hardwareMuteState"] ??
      data["hardware_mute_state"] ??
      data["hardwareMute"] ??
      data["muted"];
    // When omitted on re-registration, pass undefined so `registerSatellite` preserves existing mute state;
    // fail closed to "unknown" if a supplied non-undefined mute field cannot be parsed.
    const parsedMute: HardwareMuteState | undefined =
      muteRaw === undefined
        ? undefined
        : (deps.normalizeHardwareMuteState(muteRaw) ?? "unknown");
    const existingOwner = deps.satelliteSockets.get(satIdRaw.trim());
    if (existingOwner && existingOwner.socket !== socket && !existingOwner.socket.destroyed) {
      return null;
    }
    const registered = deps.router.registerSatellite({
      satelliteId: satIdRaw,
      roomId: roomIdRaw,
      deviceModel:
        typeof data["deviceModel"] === "string"
          ? data["deviceModel"]
          : typeof data["device_model"] === "string"
            ? data["device_model"]
            : "Home Assistant Voice PE",
      rssiDbm:
        typeof data["rssiDbm"] === "number"
          ? data["rssiDbm"]
          : typeof data["rssi_dbm"] === "number"
            ? data["rssi_dbm"]
            : -60,
      doaDegrees:
        typeof data["doaDegrees"] === "number"
          ? data["doaDegrees"]
          : typeof data["doa_degrees"] === "number"
            ? data["doa_degrees"]
            : null,
      ...(parsedMute !== undefined ? { hardwareMuteState: parsedMute } : {}),
      speechEnergyDb:
        typeof data["speechEnergyDb"] === "number" ? data["speechEnergyDb"] : undefined,
      wakeWordConfidence:
        typeof data["wakeWordConfidence"] === "number" ? data["wakeWordConfidence"] : undefined,
      remoteAddress: remoteIp,
      connected: true,
    });
    detachScrubber?.();
    state.boundSatelliteId = registered.satelliteId;
    detachScrubber = deps.router.attachExternalScrubber(
      registered.satelliteId,
      scrubPendingChunks,
    );
    deps.satelliteSockets.set(registered.satelliteId, {
      socket,
      writeEvent,
      writeEventAsync,
      scrubPendingChunks,
    });
    return registered;
  };

  const eventCtx = {
    deps,
    socket,
    remoteIp,
    state,
    scrubPendingChunks,
    writeEvent,
    writeEventAsync,
    closeSocketWithFrame,
    bindSatelliteFromData,
  };

  const maybeResumeSocket = (): void => {
    if (
      pausedForBackpressure &&
      queuedEvents.length <= AUTHENTICATED_RESUME_LOW_WATER &&
      queuedAudioBytes <= resumeAudioLowWaterBytes &&
      !state.closed &&
      !socket.destroyed
    ) {
      pausedForBackpressure = false;
      socket.resume();
    }
  };

  const drainQueue = async (): Promise<void> => {
    if (drainingQueue) return;
    drainingQueue = true;
    try {
      while (!state.closed && queuedEvents.length > 0) {
        const ev = queuedEvents.shift();
        if (ev) {
          if (ev.type === "audio-chunk") {
            queuedAudioBytes = Math.max(0, queuedAudioBytes - (ev.payload?.length ?? 0));
          } else {
            queuedControlEvents = Math.max(0, queuedControlEvents - 1);
          }
        }
        maybeResumeSocket();
        if (!ev) continue;
        try {
          await processWyomingBridgeEvent(eventCtx, ev);
        } catch (err: unknown) {
          writeEvent({
            type: "error",
            data: {
              code: "handler_error",
              text: withoutSecrets(err instanceof Error ? err.message : String(err)),
            },
          });
        }
      }
    } finally {
      drainingQueue = false;
      maybeResumeSocket();
    }
  };

  socket.on("data", (chunk: Buffer) => {
    if (state.closed) return;
    let events: WyomingEvent[];
    try {
      events = parser.push(chunk);
    } catch (err) {
      closeSocketWithFrame({
        type: "error",
        data: {
          code: "protocol_error",
          text: withoutSecrets(err instanceof Error ? err.message : "Invalid Wyoming frame."),
        },
      });
      return;
    }
    for (const ev of events) {
      if (state.closed) break;
      const isAudioChunk = ev.type === "audio-chunk";
      const payloadBytes = isAudioChunk ? (ev.payload?.length ?? 0) : 0;
      if (!state.authenticated) {
        if (queuedEvents.length >= DEFAULT_MAX_PENDING_FRAMES) {
          closeSocketWithFrame({
            type: "error",
            data: { code: "rate_limited", text: "Too many queued Wyoming frames." },
          });
          return;
        }
      } else if (isAudioChunk) {
        // Bound authenticated audio queues strictly by byte budget + socket pause/resume
        // backpressure rather than disconnecting long replies sent in small chunks.
        if (queuedAudioBytes + payloadBytes > maxQueuedAudioBytes) {
          closeSocketWithFrame({
            type: "error",
            data: { code: "audio_too_large", text: "Queued Wyoming audio exceeded byte limit." },
          });
          return;
        }
      } else if (queuedControlEvents >= AUTHENTICATED_HARD_QUEUE_CAP) {
        closeSocketWithFrame({
          type: "error",
          data: { code: "rate_limited", text: "Too many queued Wyoming control frames." },
        });
        return;
      }
      queuedEvents.push(ev);
      if (isAudioChunk) {
        queuedAudioBytes += payloadBytes;
      } else {
        queuedControlEvents += 1;
      }
      if (
        state.authenticated &&
        (queuedEvents.length >= AUTHENTICATED_PAUSE_HIGH_WATER ||
          queuedAudioBytes >= pauseAudioHighWaterBytes) &&
        !pausedForBackpressure
      ) {
        pausedForBackpressure = true;
        socket.pause();
      }
    }
    void drainQueue();
  });
}
