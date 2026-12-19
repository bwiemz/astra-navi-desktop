import type {
  DuplexTaskResolveRequest,
  DuplexVoiceConfigureRequest,
  DuplexVoiceStatusView,
  SmartTurnStatusView,
} from "../../../shared/nativeVoiceIpc.ts";
import type { SettingsBridge } from "../../../shared/settings.ts";
import { ipcErrorText, stamp } from "./dom.ts";

export interface SmartTurnPanelHandle {
  refresh(): Promise<void>;
}

/**
 * Interactive Settings controller for the *Voice & Latency* Smart Turn v3 endpointing card
 * (Phase v7.0 Track 2). Uses direct `document.getElementById(...)` lookups and safe `textContent`
 * updates exclusively.
 */
export function mountSmartTurnPanel(
  bridge: Pick<SettingsBridge, "smartTurn"> & Partial<Pick<SettingsBridge, "duplexVoice">>,
  options?: { autoLoad?: boolean },
): SmartTurnPanelHandle | null {
  const root = document.getElementById("smart-turn-root");
  const api = bridge.smartTurn;
  if (!root || !api) return null;

  const sessionBadge = document.getElementById("smart-turn-session-badge");
  const p95Badge = document.getElementById("smart-turn-p95-ms");
  const refreshBtn = document.getElementById("smart-turn-refresh-btn") as HTMLButtonElement | null;
  const thresholdSlider = document.getElementById(
    "smart-turn-threshold-slider",
  ) as HTMLInputElement | null;
  const thresholdValue = document.getElementById("smart-turn-threshold-value");
  const holdNodToggle = document.getElementById(
    "smart-turn-hold-nod-toggle",
  ) as HTMLInputElement | null;
  const statusLine = document.getElementById("smart-turn-status-line");

  const render = (view: SmartTurnStatusView): void => {
    if (sessionBadge) {
      if (view.onnxSessionLoaded) {
        sessionBadge.textContent = "ONNX int8 Loaded (BSD-2-Clause)";
        sessionBadge.classList.add("mcp-badge-on");
        sessionBadge.classList.remove("mcp-badge-off");
      } else if (view.onnxOnDisk) {
        sessionBadge.textContent = "ONNX Verified on Disk (Lazy)";
        sessionBadge.classList.add("mcp-badge-on");
        sessionBadge.classList.remove("mcp-badge-off");
      } else {
        sessionBadge.textContent = "Prosody/Lexical Fallback";
        sessionBadge.classList.add("mcp-badge-off");
        sessionBadge.classList.remove("mcp-badge-on");
      }
      sessionBadge.dataset["onnxLoaded"] = String(view.onnxSessionLoaded);
      sessionBadge.dataset["onnxOnDisk"] = String(view.onnxOnDisk);
    }

    if (p95Badge) {
      p95Badge.textContent =
        view.p95CpuMs !== null
          ? `p95 CPU: ${view.p95CpuMs.toFixed(1)} ms (${view.inferenceCount} runs)`
          : "p95 CPU: standby";
    }

    if (thresholdSlider) {
      thresholdSlider.value = view.completeThreshold.toFixed(2);
    }
    if (thresholdValue) {
      thresholdValue.textContent = view.completeThreshold.toFixed(2);
    }
    if (holdNodToggle) {
      holdNodToggle.checked = view.holdNodEnabled;
    }

    if (statusLine) {
      const revShort = view.revision.slice(0, 10);
      const lastSummary =
        view.lastDecision !== null && view.lastProbability !== null
          ? ` · last: ${view.lastDecision} (${view.lastProbability.toFixed(2)})`
          : "";
      statusLine.textContent =
        `${view.modelId}@${revShort} (${view.spdxLicense}) · threshold ${view.completeThreshold.toFixed(2)} · ` +
        `hold nod ${view.holdNodEnabled ? "on" : "off"} · ${view.commitCount} commit(s), ${view.holdEventsCount} hold(s)${lastSummary}`;
    }
  };

  const refresh = async (): Promise<void> => {
    try {
      const view = await api.getStatus();
      render(view);
    } catch (error) {
      if (statusLine) {
        statusLine.textContent = ipcErrorText(error, "Could not load Smart Turn v3 status.");
      }
    }
  };

  const saveConfig = async (patch: {
    completeThreshold?: number;
    holdNodEnabled?: boolean;
  }): Promise<void> => {
    try {
      const view = await api.configure(patch);
      render(view);
      stamp("Smart Turn v3 settings saved");
    } catch (error) {
      const msg = ipcErrorText(error, "Could not save Smart Turn v3 settings.");
      if (statusLine) statusLine.textContent = msg;
      stamp(msg, true);
    }
  };

  thresholdSlider?.addEventListener("input", () => {
    const num = Number(thresholdSlider.value);
    if (thresholdValue && Number.isFinite(num)) {
      thresholdValue.textContent = num.toFixed(2);
    }
  });

  thresholdSlider?.addEventListener("change", () => {
    const num = Number(thresholdSlider.value);
    if (Number.isFinite(num)) {
      void saveConfig({ completeThreshold: num });
    }
  });

  holdNodToggle?.addEventListener("change", () => {
    void saveConfig({ holdNodEnabled: holdNodToggle.checked });
  });

  refreshBtn?.addEventListener("click", () => {
    void refresh();
  });

  // --- Phase v8.1 Track 1: Full-Duplex Thinker-Talker Voice card ---
  const duplexApi = bridge.duplexVoice;
  const duplexRoot = document.getElementById("duplex-voice-root");
  const probeBadge = document.getElementById("duplex-speech-probe-badge");
  const backendBadge = document.getElementById("duplex-talker-backend-badge");
  const shmemBadge = document.getElementById("duplex-shmem-badge");
  const latencyBadge = document.getElementById("duplex-latency-badge");
  const duplexEnabledToggle = document.getElementById(
    "duplex-enabled-toggle",
  ) as HTMLInputElement | null;
  const duplexBargeInToggle = document.getElementById(
    "duplex-bargein-toggle",
  ) as HTMLInputElement | null;
  const endpointInput = document.getElementById(
    "duplex-endpoint-input",
  ) as HTMLInputElement | null;
  const probeBtn = document.getElementById("duplex-probe-btn") as HTMLButtonElement | null;
  const resolveKeepBtn = document.getElementById(
    "duplex-resolve-keep-btn",
  ) as HTMLButtonElement | null;
  const resolveCancelBtn = document.getElementById(
    "duplex-resolve-cancel-btn",
  ) as HTMLButtonElement | null;
  const hibikiToggle = document.getElementById(
    "duplex-hibiki-optin-toggle",
  ) as HTMLInputElement | null;
  const noisyToggle = document.getElementById(
    "duplex-noisy-fallback-toggle",
  ) as HTMLInputElement | null;
  const duplexStatusLine = document.getElementById("duplex-status-line");

  const renderDuplex = (view: DuplexVoiceStatusView): void => {
    if (probeBadge) {
      const p = view.speechEndpointProbe;
      if (p?.reachable && p.audioSpeechSupported) {
        probeBadge.textContent = `/v1/audio/speech: Live (${p.latencyMs.toFixed(1)} ms)`;
        probeBadge.classList.add("mcp-badge-on");
        probeBadge.classList.remove("mcp-badge-off");
      } else if (p?.reachable) {
        probeBadge.textContent = "/v1/audio/speech: Unavailable -> PCM Fallback";
        probeBadge.classList.add("mcp-badge-off");
        probeBadge.classList.remove("mcp-badge-on");
      } else if (p) {
        probeBadge.textContent = "/v1/audio/speech: Unreachable -> PCM Fallback";
        probeBadge.classList.add("mcp-badge-off");
        probeBadge.classList.remove("mcp-badge-on");
      } else {
        probeBadge.textContent = "/v1/audio/speech: Standby (Not Probed)";
        probeBadge.classList.add("mcp-badge-off");
        probeBadge.classList.remove("mcp-badge-on");
      }
      probeBadge.dataset["audioSpeechSupported"] = String(p?.audioSpeechSupported === true);
    }

    if (backendBadge) {
      const engineName =
        view.activeTtsEngineName ||
        (view.activeTalkerBackend === "llama-server-audio-speech-hibiki-mimi"
          ? "HTTP /v1/audio/speech (BYO Hibiki/Mimi)"
          : view.activeTalkerBackend === "llama-server-audio-speech"
            ? "HTTP /v1/audio/speech"
            : view.activeTalkerBackend === "unavailable"
              ? "Unavailable — install a voice backend"
              : "Kokoro ONNX");
      backendBadge.textContent = `Talker: ${engineName}`;
      backendBadge.classList.toggle("mcp-badge-on", view.realTtsBackendAvailable !== false && view.activeTalkerBackend !== "unavailable");
      backendBadge.classList.toggle("mcp-badge-off", view.realTtsBackendAvailable === false || view.activeTalkerBackend === "unavailable");
      backendBadge.dataset["activeBackend"] = view.activeTalkerBackend;
      backendBadge.dataset["activeEngineName"] = engineName;
    }

    if (shmemBadge) {
      const s = view.shmemDuplex;
      if (s.antiCheatLocked) {
        shmemBadge.textContent = `SHM Duplex: Anti-Cheat Locked (epoch ${s.controlEpoch})`;
        shmemBadge.classList.add("mcp-badge-off");
        shmemBadge.classList.remove("mcp-badge-on");
      } else if (s.takeoverAbortActive) {
        shmemBadge.textContent = `SHM Duplex: Takeover Suppressed (epoch ${s.controlEpoch})`;
        shmemBadge.classList.add("mcp-badge-off");
        shmemBadge.classList.remove("mcp-badge-on");
      } else if (s.attached) {
        shmemBadge.textContent = `SHM Reflex Duplex: Attached (epoch ${s.controlEpoch}, ${s.reflexPreservedCount} preserved)`;
        shmemBadge.classList.add("mcp-badge-on");
        shmemBadge.classList.remove("mcp-badge-off");
      } else {
        shmemBadge.textContent = "SHM Reflex Duplex: Standby";
        shmemBadge.classList.add("mcp-badge-off");
        shmemBadge.classList.remove("mcp-badge-on");
      }
      shmemBadge.dataset["shmemAttached"] = String(s.attached);
    }

    if (latencyBadge) {
      const ttfaTxt =
        view.ttfaP95Ms !== null
          ? `${view.ttfaP50Ms?.toFixed(1) ?? "—"} / ${view.ttfaP95Ms.toFixed(1)} ms`
          : "standby";
      const bargeTxt =
        view.bargeInP95Ms !== null
          ? `${view.bargeInP50Ms?.toFixed(1) ?? "—"} / ${view.bargeInP95Ms.toFixed(1)} ms`
          : "standby";
      latencyBadge.textContent = `TTFA p50/p95: ${ttfaTxt} · Barge-In: ${bargeTxt}`;
    }

    if (duplexEnabledToggle) {
      duplexEnabledToggle.checked = view.enabled;
    }
    if (duplexBargeInToggle) {
      duplexBargeInToggle.checked = view.bargeInEnabled !== false;
    }
    if (endpointInput && document.activeElement !== endpointInput) {
      endpointInput.value = view.speechEndpointUrl;
    }
    if (hibikiToggle) {
      hibikiToggle.checked = view.hibikiMimiByoOptIn;
    }
    if (noisyToggle) {
      noisyToggle.checked = view.noisyRoomAutoFallback;
    }
    if (duplexStatusLine) {
      const fallbackNote = view.noisyRoomFallbackTriggered
        ? ` · fallback active (${view.noisyRoomFallbackReason ?? "noisy room"})`
        : "";
      const unavailableNote = view.unavailableReason ? ` · ${view.unavailableReason}` : "";
      const probeDetail = view.speechEndpointProbe ? ` · probe: ${view.speechEndpointProbe.detail}` : "";
      duplexStatusLine.textContent =
        `Engine: ${view.activeTtsEngineName} · Input: ${view.inputPipelineMode} · BYO Hibiki/Mimi: ${view.hibikiMimiByoOptIn ? "opt-in ON" : "OFF (default)"} · ` +
        `ambient blocked: ${view.ambientToolEscalationsBlocked} · stripped control tags: ${view.strippedControlArtifactsCount} · ` +
        `noisy delta: ${view.noisyRoomErrorDeltaPt.toFixed(2)} pt${unavailableNote}${fallbackNote}${probeDetail}`;
    }
  };

  const refreshDuplex = async (): Promise<void> => {
    if (!duplexRoot || !duplexApi) return;
    try {
      const view = await duplexApi.getStatus();
      renderDuplex(view);
    } catch (error) {
      if (duplexStatusLine) {
        duplexStatusLine.textContent = ipcErrorText(error, "Could not load Full-Duplex Voice status.");
      }
    }
  };

  const saveDuplexConfig = async (patch: DuplexVoiceConfigureRequest): Promise<void> => {
    if (!duplexApi) return;
    try {
      const view = await duplexApi.configure(patch);
      renderDuplex(view);
      stamp("Full-Duplex Thinker-Talker Voice settings saved");
    } catch (error) {
      const msg = ipcErrorText(error, "Could not save Full-Duplex Voice settings.");
      if (duplexStatusLine) duplexStatusLine.textContent = msg;
      stamp(msg, true);
    }
  };

  const runProbe = async (): Promise<void> => {
    if (!duplexApi) return;
    try {
      const url = endpointInput?.value.trim() ?? "";
      await duplexApi.probeEndpoint(url || undefined);
      await refreshDuplex();
      stamp("Probed /v1/audio/speech capability");
    } catch (error) {
      const msg = ipcErrorText(error, "Could not probe /v1/audio/speech endpoint.");
      if (duplexStatusLine) duplexStatusLine.textContent = msg;
      stamp(msg, true);
    }
  };

  const runTaskResolve = async (req: DuplexTaskResolveRequest): Promise<void> => {
    if (!duplexApi) return;
    try {
      const res = await duplexApi.resolveTask(req);
      await refreshDuplex();
      if (duplexStatusLine) {
        duplexStatusLine.textContent = `${res.reason} (stop ${res.bargeInStopMs.toFixed(2)} ms, epoch ${res.shmemControlEpoch})`;
      }
      stamp(`Gander task_resolve(${res.action}) completed`);
    } catch (error) {
      const msg = ipcErrorText(error, "Could not run Gander task_resolve.");
      if (duplexStatusLine) duplexStatusLine.textContent = msg;
      stamp(msg, true);
    }
  };

  if (duplexRoot && duplexApi) {
    duplexEnabledToggle?.addEventListener("change", () => {
      void saveDuplexConfig({ enabled: duplexEnabledToggle.checked });
    });
    duplexBargeInToggle?.addEventListener("change", () => {
      void saveDuplexConfig({ bargeIn: duplexBargeInToggle.checked });
    });
    endpointInput?.addEventListener("change", () => {
      void saveDuplexConfig({ speechEndpointUrl: endpointInput.value.trim() });
    });
    hibikiToggle?.addEventListener("change", () => {
      void saveDuplexConfig({ hibikiMimiByoOptIn: hibikiToggle.checked });
    });
    noisyToggle?.addEventListener("change", () => {
      void saveDuplexConfig({ noisyRoomAutoFallback: noisyToggle.checked });
    });
    probeBtn?.addEventListener("click", () => {
      void runProbe();
    });
    resolveKeepBtn?.addEventListener("click", () => {
      void runTaskResolve({ action: "keep_reflex", reason: "settings_ui_barge_in" });
    });
    resolveCancelBtn?.addEventListener("click", () => {
      void runTaskResolve({ action: "cancel", reason: "settings_ui_cancel" });
    });
  }

  const refreshAll = async (): Promise<void> => {
    await Promise.all([refresh(), refreshDuplex()]);
  };

  if (options?.autoLoad !== false) {
    void refreshAll();
  }

  return { refresh: refreshAll };
}
