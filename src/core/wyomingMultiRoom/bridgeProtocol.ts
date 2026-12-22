import { performance } from "node:perf_hooks";
import type {
  WyomingAudioFormat,
  WyomingBridgeOptions,
  WyomingEvent,
  WyomingServiceInfo,
} from "../../../plugins/home-assistant-mqtt/wyoming.ts";
import type { HouseholdProfile, RoomSpeakerAttribution } from "../household.ts";
import { normalizeClientIp, scrubSecretsRecursive } from "../listenerSecurity.ts";
import { withoutSecrets } from "../secrets.ts";
import {
  extractAuthCandidate,
  MAX_UTTERANCE_AUDIO_BYTES,
  pcm16LeToMonoFloat32,
  withDeadline,
} from "./constantsAndHelpers.ts";
import type {
  BoundSocketEntry,
  WyomingBridgeEventContext,
  WyomingMultiRoomRouterLike,
  WyomingRoomTtsReceipt,
} from "./types.ts";

function transcriberUsable(asrInstalled?: WyomingBridgeOptions["asrInstalled"]): boolean {
  try {
    return asrInstalled?.() ?? true;
  } catch {
    return false;
  }
}

export function buildWyomingInfoEvent(options: {
  readonly info: WyomingServiceInfo;
  readonly router: WyomingMultiRoomRouterLike;
  readonly onTranscribe?: WyomingBridgeOptions["onTranscribe"];
  readonly asrInstalled?: WyomingBridgeOptions["asrInstalled"];
}): WyomingEvent {
  const { info, router, onTranscribe, asrInstalled } = options;
  const attribution = {
    name: "Astra Navi",
    url: "https://github.com/bwiemz/astra-navi-desktop",
  };
  const canTranscribe = onTranscribe !== undefined && transcriberUsable(asrInstalled);
  const snap = router.snapshot();
  return {
    type: "info",
    data: {
      asr: [
        {
          name: "astra-asr",
          description: info.description,
          installed: canTranscribe,
          version: info.version,
          attribution,
          models: [
            {
              name: info.asrModel?.name ?? "astra-multilingual-asr",
              description: info.asrModel?.description ?? "",
              installed: canTranscribe,
              version: info.version,
              attribution,
              languages: [...info.languages],
            },
          ],
        },
      ],
      tts: [
        {
          name: "astra-tts",
          description: info.description,
          installed: true,
          version: info.version,
          attribution,
          voices: (info.voices ?? []).map((v) => ({
            name: v.name,
            description: v.description ?? v.name,
            installed: true,
            version: info.version,
            attribution,
            languages: [...v.languages],
          })),
        },
      ],
      satellite: {
        name: info.name,
        description: info.description,
        installed: true,
        version: info.version,
        attribution,
        area: snap.activeRoomId ?? "lan-home",
        active_wake_words: [...(info.wakeWords ?? [])],
        multi_room: true,
        hardware_mute_fail_closed: true,
        active_room_id: snap.activeRoomId,
        active_satellite_id: snap.activeSatelliteId,
        connected_satellites: snap.satelliteCount,
      },
    },
  };
}

/**
 * Routes a TTS reply strictly to the targeted (or currently active) room's TCP satellite socket.
 * Never broadcasts audio to other connected rooms.
 */
export async function dispatchWyomingRoomTts(
  deps: {
    readonly router: WyomingMultiRoomRouterLike;
    readonly satelliteSockets: Map<string, BoundSocketEntry>;
    readonly onSynthesize?: WyomingBridgeOptions["onSynthesize"];
    readonly requestTimeoutMs: number;
    readonly maxTtsAudioBytes: number;
  },
  request: {
    text: string;
    targetRoomId?: string;
    targetSatelliteId?: string;
    voice?: string;
    language?: string;
    audioPcm?: Buffer;
    format?: WyomingAudioFormat;
  },
): Promise<WyomingRoomTtsReceipt> {
  const text = request.text.trim();
  if (!text && !request.audioPcm) {
    return {
      delivered: false,
      targetRoomId: null,
      targetSatelliteId: null,
      bytesSent: 0,
      chunksSent: 0,
      otherRoomsIsolated: true,
      reason: "TTS dispatch requires non-empty text or PCM audio.",
    };
  }

  const target = deps.router.resolveTtsTarget({
    ...(request.targetRoomId ? { targetRoomId: request.targetRoomId } : {}),
    ...(request.targetSatelliteId ? { targetSatelliteId: request.targetSatelliteId } : {}),
  });
  if (!target.ok) {
    return {
      delivered: false,
      targetRoomId: null,
      targetSatelliteId: null,
      bytesSent: 0,
      chunksSent: 0,
      otherRoomsIsolated: true,
      reason: target.reason,
    };
  }

  const bound = deps.satelliteSockets.get(target.satelliteId);
  if (!bound || bound.socket.destroyed || !bound.socket.writable) {
    return {
      delivered: false,
      targetRoomId: target.roomId,
      targetSatelliteId: target.satelliteId,
      bytesSent: 0,
      chunksSent: 0,
      otherRoomsIsolated: true,
      reason: `No writable TCP connection for satellite "${target.satelliteId}".`,
    };
  }

  let audioPcm: Buffer;
  let format: WyomingAudioFormat;
  if (request.audioPcm) {
    audioPcm = request.audioPcm;
    format = request.format ?? { rate: 24_000, width: 2, channels: 1 };
  } else if (deps.onSynthesize) {
    const synth = await withDeadline(
      deps.onSynthesize(text, {
        ...(request.voice ? { voice: request.voice } : {}),
        ...(request.language ? { language: request.language } : {}),
        remoteAddress: normalizeClientIp(bound.socket.remoteAddress),
      }),
      deps.requestTimeoutMs,
      "Wyoming room TTS synthesis timed out.",
    );
    audioPcm = synth.audioPcm;
    format = synth.format;
  } else {
    audioPcm = Buffer.from(text, "utf8");
    format = request.format ?? { rate: 24_000, width: 2, channels: 1 };
  }

  if (audioPcm.length > deps.maxTtsAudioBytes) {
    return {
      delivered: false,
      targetRoomId: target.roomId,
      targetSatelliteId: target.satelliteId,
      bytesSent: 0,
      chunksSent: 0,
      otherRoomsIsolated: true,
      reason: "Synthesized room TTS audio exceeded maximum allowed bytes.",
    };
  }

  const started = await bound.writeEventAsync({
    type: "audio-start",
    data: {
      rate: format.rate,
      width: format.width,
      channels: format.channels,
      roomId: target.roomId,
      satelliteId: target.satelliteId,
      text,
    },
  });
  if (!started) {
    return {
      delivered: false,
      targetRoomId: target.roomId,
      targetSatelliteId: target.satelliteId,
      bytesSent: 0,
      chunksSent: 0,
      otherRoomsIsolated: true,
      reason: "Failed to write audio-start frame to target satellite.",
    };
  }

  let chunksSent = 0;
  const chunkSize = 16_384;
  for (let off = 0; off < audioPcm.length; off += chunkSize) {
    const slice = audioPcm.subarray(off, Math.min(audioPcm.length, off + chunkSize));
    const ok = await bound.writeEventAsync({
      type: "audio-chunk",
      data: {
        rate: format.rate,
        width: format.width,
        channels: format.channels,
        roomId: target.roomId,
        satelliteId: target.satelliteId,
      },
      payload: slice,
    });
    if (!ok) {
      return {
        delivered: false,
        targetRoomId: target.roomId,
        targetSatelliteId: target.satelliteId,
        bytesSent: off,
        chunksSent,
        otherRoomsIsolated: true,
        reason: "Socket backpressure or write failure while streaming room TTS.",
      };
    }
    chunksSent += 1;
  }

  const stopped = await bound.writeEventAsync({
    type: "audio-stop",
    data: { roomId: target.roomId, satelliteId: target.satelliteId },
  });
  if (!stopped) {
    return {
      delivered: false,
      targetRoomId: target.roomId,
      targetSatelliteId: target.satelliteId,
      bytesSent: audioPcm.length,
      chunksSent,
      otherRoomsIsolated: true,
      reason: "Socket closed or stalled before delivering audio-stop frame.",
    };
  }

  return {
    delivered: true,
    targetRoomId: target.roomId,
    targetSatelliteId: target.satelliteId,
    bytesSent: audioPcm.length,
    chunksSent,
    otherRoomsIsolated: true,
  };
}

export async function processWyomingBridgeEvent(
  ctx: WyomingBridgeEventContext,
  ev: WyomingEvent,
): Promise<void> {
  const {
    deps,
    socket,
    remoteIp,
    state,
    scrubPendingChunks,
    writeEvent,
    writeEventAsync,
    closeSocketWithFrame,
    bindSatelliteFromData,
  } = ctx;

  if (state.closed) return;

  if (!state.authenticated) {
    const preAuthRate = deps.preAuthLimiter.consume(`ip:${remoteIp}`);
    if (!preAuthRate.allowed) {
      closeSocketWithFrame({
        type: "error",
        data: { code: "rate_limited", text: "Wyoming authentication rate limit exceeded." },
      });
      return;
    }
    if (ev.type !== "auth" && ev.type !== "authenticate") {
      closeSocketWithFrame({
        type: "error",
        data: { code: "unauthorized", text: "Wyoming authentication required." },
      });
      return;
    }
    const candidate = extractAuthCandidate(ev.data);
    const verified = deps.tokenRegistry.verify(candidate);
    if (!verified) {
      closeSocketWithFrame({
        type: "error",
        data: { code: "unauthorized", text: "Invalid Wyoming authentication credentials." },
      });
      return;
    }
    if (state.authTimer) {
      clearTimeout(state.authTimer);
      state.authTimer = null;
    }
    state.authenticated = true;
    state.verifiedToken = verified;
    writeEvent({
      type: "auth-ok",
      data: { authenticated: true, tokenId: verified.id },
    });
    return;
  }

  if (ev.type === "auth" || ev.type === "authenticate") {
    writeEvent({
      type: "auth-ok",
      data: { authenticated: true, tokenId: state.verifiedToken?.id ?? "unknown" },
    });
    return;
  }

  const clientKey = `ip:${remoteIp}|tok:${state.verifiedToken?.id ?? "unknown"}`;
  const limiter = ev.type === "audio-chunk" ? deps.frameLimiter : deps.controlLimiter;
  const rate = limiter.consume(clientKey);
  if (!rate.allowed) {
    closeSocketWithFrame({
      type: "error",
      data: { code: "rate_limited", text: "Wyoming rate limit exceeded." },
    });
    return;
  }

  if (
    ev.type !== "describe" &&
    ev.type !== "ping" &&
    ev.type !== "hardware-mute" &&
    ev.type !== "satellite-mute"
  ) {
    const blockedReason = deps.inputGate?.() ?? null;
    if (blockedReason !== null) {
      scrubPendingChunks();
      writeEvent({
        type: "error",
        data: { code: "blocked", text: withoutSecrets(blockedReason) },
      });
      return;
    }
  }

  deps.onSatelliteEvent?.(ev, remoteIp);
  if (deps.bus) {
    deps.bus.emit({
      source: "mqtt",
      topic: `wyoming/${ev.type}`,
      payload: {
        type: ev.type,
        remoteIp,
        ...(state.boundSatelliteId ? { satelliteId: state.boundSatelliteId } : {}),
        data: scrubSecretsRecursive(ev.data ?? {}, withoutSecrets),
        payloadBytes: ev.payload?.length ?? 0,
      },
    });
  }

  switch (ev.type) {
    case "describe": {
      writeEvent(
        buildWyomingInfoEvent({
          info: deps.info,
          router: deps.router,
          onTranscribe: deps.onTranscribe,
          asrInstalled: deps.asrInstalled,
        }),
      );
      return;
    }
    case "ping": {
      writeEvent({
        type: "pong",
        data: ev.data?.["text"] ? { text: String(ev.data["text"]) } : {},
      });
      return;
    }
    case "satellite-register":
    case "satellite-info": {
      const registered = bindSatelliteFromData(ev.data ?? {});
      if (!registered) {
        writeEvent({
          type: "error",
          data: {
            code: "invalid_satellite",
            text: "satellite-register requires valid satelliteId and roomId.",
          },
        });
        return;
      }
      const active = deps.router.getActiveRoom();
      writeEvent({
        type: "satellite-registered",
        data: {
          satelliteId: registered.satelliteId,
          roomId: registered.roomId,
          deviceModel: registered.deviceModel,
          hardwareMuteState: registered.hardwareMuteState,
          activeRoomId: active.roomId,
          activeSatelliteId: active.satelliteId,
        },
      });
      return;
    }
    case "hardware-mute":
    case "satellite-mute":
    case "satellite-telemetry": {
      const data = ev.data ?? {};
      const requestedSatId =
        typeof data["satelliteId"] === "string"
          ? data["satelliteId"]
          : typeof data["satellite_id"] === "string"
            ? data["satellite_id"]
            : null;
      if (state.boundSatelliteId && requestedSatId && requestedSatId !== state.boundSatelliteId) {
        writeEvent({
          type: "error",
          data: {
            code: "satellite_mismatch",
            text: "Refused cross-satellite telemetry/mute spoofing from another socket.",
          },
        });
        return;
      }
      const satId = requestedSatId ?? state.boundSatelliteId;
      if (!satId) {
        writeEvent({
          type: "error",
          data: { code: "unknown_satellite", text: "Register satellite before reporting telemetry." },
        });
        return;
      }
      const owner = deps.satelliteSockets.get(satId);
      if (owner && owner.socket !== socket && !owner.socket.destroyed) {
        writeEvent({
          type: "error",
          data: {
            code: "satellite_mismatch",
            text: "Refused telemetry/mute update for a satellite owned by another active socket.",
          },
        });
        return;
      }
      const muteRaw =
        data["hardwareMuteState"] ??
        data["hardware_mute_state"] ??
        data["hardwareMute"] ??
        data["muted"];
      const isExplicitMuteFrame = ev.type === "hardware-mute" || ev.type === "satellite-mute";
      // Fail closed to "unknown" (scrubbing audio & locking capture) whenever a hardware-mute /
      // satellite-mute frame omits or sends an unparseable mute value!
      const parsedMute =
        muteRaw === undefined
          ? isExplicitMuteFrame
            ? "unknown"
            : null
          : (deps.normalizeHardwareMuteState(muteRaw) ?? "unknown");
      const t0 = performance.now();
      const updated = deps.router.updateTelemetry(
        satId,
        {
          ...(typeof data["rssiDbm"] === "number"
            ? { rssiDbm: data["rssiDbm"] }
            : typeof data["rssi_dbm"] === "number"
              ? { rssiDbm: data["rssi_dbm"] }
              : {}),
          ...(typeof data["doaDegrees"] === "number"
            ? { doaDegrees: data["doaDegrees"] }
            : typeof data["doa_degrees"] === "number"
              ? { doaDegrees: data["doa_degrees"] }
              : {}),
          ...(typeof data["speechEnergyDb"] === "number"
            ? { speechEnergyDb: data["speechEnergyDb"] }
            : {}),
          ...(typeof data["wakeWordConfidence"] === "number"
            ? { wakeWordConfidence: data["wakeWordConfidence"] }
            : {}),
          ...(parsedMute ? { hardwareMuteState: parsedMute } : {}),
        },
        { evaluateHandoff: ev.type === "satellite-telemetry" && data["requestHandoff"] === true },
      );
      if (parsedMute === "muted" || parsedMute === "unknown") {
        state.utteranceAbortedByMute = true;
      } else if (parsedMute === "unmuted") {
        state.utteranceAbortedByMute = false;
      }
      writeEvent({
        type: "hardware-mute-ack",
        data: {
          satelliteId: updated.state.satelliteId,
          roomId: updated.state.roomId,
          hardwareMuteState: updated.state.hardwareMuteState,
          unmuteConfirmed: updated.state.unmuteConfirmed,
          scrubbed: updated.muteEvent?.scrubbed === true,
          residualNonZeroBytes: updated.muteEvent?.scrubReceipt?.residualNonZeroBytes ?? 0,
          totalBytesZeroized: updated.muteEvent?.scrubReceipt?.totalBytesZeroized ?? 0,
          latencyMs: Number((performance.now() - t0).toFixed(4)),
          activeRoomId: deps.router.getActiveRoom().roomId,
          ...(updated.handoff ? { handoff: updated.handoff } : {}),
        },
      });
      return;
    }
    case "detect":
    case "wake": {
      const data = ev.data ?? {};
      const requestedSatId =
        typeof data["satelliteId"] === "string"
          ? data["satelliteId"]
          : typeof data["satellite_id"] === "string"
            ? data["satellite_id"]
            : null;
      if (state.boundSatelliteId && requestedSatId && requestedSatId !== state.boundSatelliteId) {
        writeEvent({
          type: "error",
          data: {
            code: "satellite_mismatch",
            text: "Refused cross-satellite wake event from another socket.",
          },
        });
        return;
      }
      const satId = requestedSatId ?? state.boundSatelliteId;
      if (!satId) {
        writeEvent({
          type: "error",
          data: { code: "unknown_satellite", text: "Satellite must register before wake detection." },
        });
        return;
      }
      const wakeOwner = deps.satelliteSockets.get(satId);
      if (wakeOwner && wakeOwner.socket !== socket && !wakeOwner.socket.destroyed) {
        writeEvent({
          type: "error",
          data: {
            code: "satellite_mismatch",
            text: "Refused wake event for a satellite owned by another active socket.",
          },
        });
        return;
      }
      const gate = deps.router.canDispatchWakeOrAsr(satId);
      if (!gate.allowed) {
        writeEvent({
          type: "error",
          data: {
            code: gate.reason ?? "hardware_mute_active",
            accepted: false,
            reason: gate.reason ?? "hardware_mute_active",
            satelliteId: satId,
            roomId: gate.roomId ?? null,
            text: "Wake/ASR refused: electrical hardware mute is active or unconfirmed.",
          },
        });
        return;
      }
      const handoff = deps.router.requestRoomHandoff(satId, {
        ...(typeof data["rssiDbm"] === "number" ? { rssiDbm: data["rssiDbm"] } : {}),
        ...(typeof data["speechEnergyDb"] === "number"
          ? { speechEnergyDb: data["speechEnergyDb"] }
          : {}),
        ...(typeof data["doaDegrees"] === "number" ? { doaDegrees: data["doaDegrees"] } : {}),
        ...(typeof data["wakeWordConfidence"] === "number"
          ? { wakeWordConfidence: data["wakeWordConfidence"] }
          : {}),
        ...(data["force"] === true ? { force: true } : {}),
      });
      const wakeWord = typeof data["name"] === "string" ? data["name"] : "astra";
      deps.onWakeDetected?.({
        satelliteId: satId,
        roomId: gate.roomId ?? "",
        wakeWord,
        handoff,
      });
      writeEvent({
        type: "detection",
        data: {
          accepted: true,
          name: wakeWord,
          satelliteId: satId,
          roomId: gate.roomId,
          activeRoomId: handoff.activeRoomId,
          activeSatelliteId: handoff.activeSatelliteId,
          handoffSwitched: handoff.switched,
          handoffReason: handoff.reason,
        },
      });
      return;
    }
    case "transcribe": {
      scrubPendingChunks();
      state.utteranceAbortedByMute = false;
      if (state.boundSatelliteId) {
        const gate = deps.router.canDispatchWakeOrAsr(state.boundSatelliteId);
        if (!gate.allowed) {
          state.utteranceAbortedByMute = true;
          writeEvent({
            type: "error",
            data: {
              code: gate.reason ?? "hardware_mute_active",
              accepted: false,
              reason: gate.reason ?? "hardware_mute_active",
              satelliteId: state.boundSatelliteId,
              roomId: gate.roomId ?? null,
              text: "Transcribe refused: electrical hardware mute is active.",
            },
          });
          return;
        }
      }
      state.pendingLanguage =
        typeof ev.data?.["language"] === "string" ? ev.data["language"] : undefined;
      return;
    }
    case "audio-start": {
      scrubPendingChunks();
      state.utteranceAbortedByMute = false;
      if (state.boundSatelliteId) {
        const gate = deps.router.canDispatchWakeOrAsr(state.boundSatelliteId);
        if (!gate.allowed) {
          state.utteranceAbortedByMute = true;
          writeEvent({
            type: "error",
            data: {
              code: gate.reason ?? "hardware_mute_active",
              accepted: false,
              reason: gate.reason ?? "hardware_mute_active",
              satelliteId: state.boundSatelliteId,
              roomId: gate.roomId ?? null,
              text: "Audio capture refused: electrical hardware mute is active.",
            },
          });
          return;
        }
      }
      state.audioFormat = {
        rate: Number(ev.data?.["rate"] ?? 16_000) || 16_000,
        width: Number(ev.data?.["width"] ?? 2) || 2,
        channels: Number(ev.data?.["channels"] ?? 1) || 1,
      };
      return;
    }
    case "audio-chunk": {
      if (state.boundSatelliteId) {
        const decision = deps.router.ingestAudioChunk(
          state.boundSatelliteId,
          ev.payload ?? Buffer.alloc(0),
        );
        if (!decision.accepted) {
          state.utteranceAbortedByMute = true;
          scrubPendingChunks();
          writeEvent({
            type: "error",
            data: {
              code: decision.reason ?? "hardware_mute_active",
              accepted: false,
              reason: decision.reason ?? "hardware_mute_active",
              satelliteId: state.boundSatelliteId,
              roomId: decision.roomId ?? null,
              residualNonZeroBytes: decision.scrubReceipt?.residualNonZeroBytes ?? 0,
              text: "Dropped audio chunk: electrical hardware mute is active.",
            },
          });
          return;
        }
      }
      if (ev.payload && ev.payload.length > 0) {
        if (state.audioBytes + ev.payload.length > MAX_UTTERANCE_AUDIO_BYTES) {
          scrubPendingChunks();
          writeEvent({
            type: "error",
            data: {
              code: "audio_too_large",
              text: "Satellite utterance audio exceeded maximum buffer size.",
            },
          });
          return;
        }
        state.audioChunks.push(Buffer.from(ev.payload));
        state.audioBytes += ev.payload.length;
      }
      return;
    }
    case "audio-stop": {
      if (state.boundSatelliteId) {
        const gate = deps.router.canDispatchWakeOrAsr(state.boundSatelliteId);
        if (state.utteranceAbortedByMute || !gate.allowed) {
          const scrubRes = scrubPendingChunks();
          state.utteranceAbortedByMute = false;
          writeEvent({
            type: "error",
            data: {
              code: gate.reason ?? "hardware_mute_active",
              accepted: false,
              reason: gate.reason ?? "hardware_mute_active",
              satelliteId: state.boundSatelliteId,
              roomId: gate.roomId ?? null,
              residualNonZeroBytes: scrubRes.residualNonZeroBytes,
              text: "ASR dispatch refused: utterance interrupted or blocked by electrical hardware mute.",
            },
          });
          return;
        }
      }
      const combined = Buffer.concat(state.audioChunks);
      scrubPendingChunks();
      if (!deps.onTranscribe) {
        combined.fill(0);
        writeEvent({
          type: "error",
          data: {
            code: "not_available",
            text: "This bridge has no speech recognition, so the audio was not transcribed.",
          },
        });
        return;
      }
      const boundState = state.boundSatelliteId
        ? deps.router.getSatellite(state.boundSatelliteId)
        : null;
      const activeRoomId =
        boundState?.roomId ?? deps.router.getActiveRoom().roomId ?? "wyoming-room";
      const turnStartMs = performance.now();
      let speakerAttribution: RoomSpeakerAttribution | undefined;
      let attributedProfile: HouseholdProfile | null = null;
      let result: { text: string; language?: string };
      try {
        if (deps.household && state.audioFormat.width === 2 && combined.length >= 512) {
          const floatPcm = pcm16LeToMonoFloat32(combined, state.audioFormat.channels);
          try {
            const attrRes = await deps.household.attributeRoomAudio(
              activeRoomId,
              floatPcm,
              state.audioFormat.rate,
              deps.diarization ? { diarization: deps.diarization } : {},
            );
            speakerAttribution = attrRes.attribution;
            attributedProfile = attrRes.profile;
          } finally {
            floatPcm.fill(0);
          }
        }
        result = await withDeadline(
          deps.onTranscribe(combined, state.audioFormat, {
            language: state.pendingLanguage,
            remoteAddress: remoteIp,
          }),
          deps.requestTimeoutMs,
          "Wyoming transcribe request timed out.",
        );
      } catch (err) {
        const msg = withoutSecrets(err instanceof Error ? err.message : String(err));
        writeEvent({
          type: "error",
          data: {
            code: msg.includes("timed out") ? "request_timeout" : "handler_error",
            text: msg,
          },
        });
        return;
      } finally {
        combined.fill(0);
      }
      if (Buffer.byteLength(result.text, "utf8") > deps.maxTranscriptBytes) {
        writeEvent({
          type: "error",
          data: {
            code: "response_too_large",
            text: "Transcript exceeded maximum response size.",
          },
        });
        return;
      }
      const wakeToTranscriptMs = Number((performance.now() - turnStartMs).toFixed(3));
      if (speakerAttribution) {
        deps.onSpeakerAttribution?.({
          satelliteId: state.boundSatelliteId,
          roomId: activeRoomId,
          attribution: speakerAttribution,
          profile: attributedProfile,
          transcript: result.text,
          wakeToTranscriptMs,
        });
      }
      writeEvent({
        type: "transcript",
        data: {
          text: result.text,
          ...(result.language ? { language: result.language } : {}),
          ...(state.boundSatelliteId ? { satelliteId: state.boundSatelliteId } : {}),
          roomId: activeRoomId,
          ...(speakerAttribution
            ? {
                speakerAttribution: {
                  roomId: speakerAttribution.roomId,
                  probableSpeaker: speakerAttribution.probableSpeaker,
                  probableDisplayName: speakerAttribution.probableDisplayName,
                  confidence: speakerAttribution.confidence,
                  authTier: speakerAttribution.authTier,
                  ambiguous: speakerAttribution.ambiguous,
                  guestFallback: speakerAttribution.guestFallback,
                  spokenIdentity: speakerAttribution.spokenIdentity,
                  ...(speakerAttribution.overlappingSpeakers
                    ? { overlappingSpeakers: [...speakerAttribution.overlappingSpeakers] }
                    : {}),
                },
              }
            : {}),
        },
      });
      return;
    }
    case "synthesize": {
      const text = typeof ev.data?.["text"] === "string" ? ev.data["text"].trim() : "";
      const voiceData = ev.data?.["voice"] as { name?: string; language?: string } | undefined;
      if (!text) {
        writeEvent({
          type: "error",
          data: { code: "empty_text", text: "synthesize requires non-empty text." },
        });
        return;
      }
      let synth: { audioPcm: Buffer; format: WyomingAudioFormat };
      try {
        synth = deps.onSynthesize
          ? await withDeadline(
              deps.onSynthesize(text, {
                voice: typeof voiceData?.name === "string" ? voiceData.name : undefined,
                language: typeof voiceData?.language === "string" ? voiceData.language : undefined,
                remoteAddress: remoteIp,
              }),
              deps.requestTimeoutMs,
              "Wyoming synthesize request timed out.",
            )
          : {
              audioPcm: Buffer.alloc(0),
              format: { rate: 24_000, width: 2, channels: 1 },
            };
      } catch (err) {
        const msg = withoutSecrets(err instanceof Error ? err.message : String(err));
        writeEvent({
          type: "error",
          data: {
            code: msg.includes("timed out") ? "request_timeout" : "handler_error",
            text: msg,
          },
        });
        return;
      }
      if (synth.audioPcm.length > deps.maxTtsAudioBytes) {
        writeEvent({
          type: "error",
          data: {
            code: "response_too_large",
            text: "Synthesized audio exceeded maximum response size.",
          },
        });
        return;
      }
      if (
        !(await writeEventAsync({
          type: "audio-start",
          data: {
            rate: synth.format.rate,
            width: synth.format.width,
            channels: synth.format.channels,
          },
        }))
      ) {
        return;
      }
      const chunkSize = 16_384;
      for (let off = 0; off < synth.audioPcm.length; off += chunkSize) {
        const slice = synth.audioPcm.subarray(
          off,
          Math.min(synth.audioPcm.length, off + chunkSize),
        );
        if (
          !(await writeEventAsync({
            type: "audio-chunk",
            data: {
              rate: synth.format.rate,
              width: synth.format.width,
              channels: synth.format.channels,
            },
            payload: slice,
          }))
        ) {
          return;
        }
      }
      await writeEventAsync({ type: "audio-stop" });
      return;
    }
    default:
      return;
  }
}
