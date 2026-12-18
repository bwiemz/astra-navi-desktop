import type { SmartTurnStatusView } from "../../../shared/nativeVoiceIpc.ts";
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
  bridge: Pick<SettingsBridge, "smartTurn">,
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

  if (options?.autoLoad !== false) {
    void refresh();
  }

  return { refresh };
}
