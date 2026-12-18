import type { SettingsBridge } from "../../../shared/settings.ts";
import type {
  TruthfulnessAntiSycophancyMode,
  TruthfulnessConfigureRequest,
  TruthfulnessStatusView,
} from "../../../shared/v73TruthfulnessIpc.ts";
import { ipcErrorText, stamp } from "./dom.ts";

export interface TruthfulnessPanelHandle {
  refresh(): Promise<void>;
}

/**
 * Interactive Settings controller for Phase v7.3 *Truthfulness & Calibration*
 * (`src/renderer/src/settings/truthfulnessController.ts`).
 * Uses direct `document.getElementById(...)` lookups and safe `textContent` updates exclusively.
 */
export function mountTruthfulnessPanel(
  bridge: Pick<SettingsBridge, "truthfulness">,
  options?: { autoLoad?: boolean },
): TruthfulnessPanelHandle | null {
  const root = document.getElementById("truthfulness-calibration-root");
  const api = bridge.truthfulness;
  if (!root || !api) return null;

  const onnxBadge = document.getElementById("truthfulness-onnx-badge");
  const latencyBadge = document.getElementById("truthfulness-onnx-latency-badge");
  const refreshBtn = document.getElementById("truthfulness-refresh-btn") as HTMLButtonElement | null;
  const onnxToggle = document.getElementById("truthfulness-onnx-toggle") as HTMLInputElement | null;
  const singlePassToggle = document.getElementById(
    "truthfulness-singlepass-toggle",
  ) as HTMLInputElement | null;
  const alphaSlider = document.getElementById("truthfulness-alpha-slider") as HTMLInputElement | null;
  const alphaValue = document.getElementById("truthfulness-alpha-value");
  const inflationSlider = document.getElementById(
    "truthfulness-inflation-slider",
  ) as HTMLInputElement | null;
  const inflationValue = document.getElementById("truthfulness-inflation-value");
  const antiSycSelect = document.getElementById(
    "truthfulness-antisyc-select",
  ) as HTMLSelectElement | null;
  const gbnfToggle = document.getElementById("truthfulness-gbnf-toggle") as HTMLInputElement | null;
  const statusLine = document.getElementById("truthfulness-status-line");

  const render = (view: TruthfulnessStatusView): void => {
    if (onnxBadge) {
      if (view.locked) {
        onnxBadge.textContent = "Vault Locked (Redacted)";
        onnxBadge.classList.add("mcp-badge-off");
        onnxBadge.classList.remove("mcp-badge-on");
      } else if (view.onnxSessionLoaded) {
        onnxBadge.textContent = "ONNX int8 Active (Apache-2.0)";
        onnxBadge.classList.add("mcp-badge-on");
        onnxBadge.classList.remove("mcp-badge-off");
      } else if (view.onnxOnDisk && view.onnxPinSha256Verified) {
        onnxBadge.textContent = "ONNX SHA-256 Verified on Disk";
        onnxBadge.classList.add("mcp-badge-on");
        onnxBadge.classList.remove("mcp-badge-off");
      } else {
        onnxBadge.textContent = "Lexical Fallback (Model Absent)";
        onnxBadge.classList.add("mcp-badge-off");
        onnxBadge.classList.remove("mcp-badge-on");
      }
      onnxBadge.dataset["onnxLoaded"] = String(view.onnxSessionLoaded);
      onnxBadge.dataset["onnxOnDisk"] = String(view.onnxOnDisk);
      onnxBadge.dataset["locked"] = String(view.locked);
    }

    if (latencyBadge) {
      if (view.locked) {
        latencyBadge.textContent = "p95 CPU: — · RAM: —";
      } else {
        const ms = view.onnxP95CpuMs !== null ? `${view.onnxP95CpuMs.toFixed(1)} ms` : "standby";
        const ram = view.onnxEstimatedRamMb !== null ? `${view.onnxEstimatedRamMb.toFixed(1)} MB` : "—";
        latencyBadge.textContent = `p95 CPU: ${ms} · RAM: ${ram}`;
      }
    }

    if (onnxToggle) onnxToggle.checked = view.onnxSpanVerifierEnabled;
    if (singlePassToggle) singlePassToggle.checked = view.singlePassAbstentionEnabled;
    if (alphaSlider) alphaSlider.value = view.conformalAlpha.toFixed(2);
    if (alphaValue) alphaValue.textContent = view.conformalAlpha.toFixed(2);
    if (inflationSlider) inflationSlider.value = view.abstentionInflationCeiling.toFixed(2);
    if (inflationValue) {
      inflationValue.textContent = `${Math.round(view.abstentionInflationCeiling * 100)}%`;
    }
    if (antiSycSelect) antiSycSelect.value = view.antiSycophancyMode;
    if (gbnfToggle) gbnfToggle.checked = view.prefixMoodGbnfEnabled;

    if (statusLine) {
      if (view.locked) {
        statusLine.textContent =
          "Vault locked — unlock encrypted storage to view calibration telemetry or change truthfulness settings.";
      } else {
        const revShort = view.onnxRevision.slice(0, 10);
        statusLine.textContent =
          `${view.onnxModelId}@${revShort} (${view.onnxSpdxLicense}) · α=${view.conformalAlpha.toFixed(2)} ` +
          `(τ=${view.conformalThreshold.toFixed(2)}, guard ≤${Math.round(view.abstentionInflationCeiling * 100)}%) · ` +
          `stance=${view.antiSycophancyMode} · prefix GBNF=${view.prefixMoodGbnfEnabled ? "on" : "off"} · ` +
          `${view.onnxInferenceCount} span check(s)`;
      }
    }
  };

  const refresh = async (): Promise<void> => {
    try {
      const view = await api.getStatus();
      render(view);
    } catch (error) {
      if (statusLine) {
        statusLine.textContent = ipcErrorText(error, "Could not load Truthfulness & Calibration status.");
      }
    }
  };

  const saveConfig = async (patch: TruthfulnessConfigureRequest): Promise<void> => {
    try {
      const view = await api.configure(patch);
      render(view);
      stamp("Truthfulness & Calibration settings saved");
    } catch (error) {
      const msg = ipcErrorText(error, "Could not save Truthfulness & Calibration settings.");
      if (statusLine) statusLine.textContent = msg;
      stamp(msg, true);
    }
  };

  onnxToggle?.addEventListener("change", () => {
    void saveConfig({ onnxSpanVerifierEnabled: onnxToggle.checked });
  });

  singlePassToggle?.addEventListener("change", () => {
    void saveConfig({ singlePassAbstentionEnabled: singlePassToggle.checked });
  });

  alphaSlider?.addEventListener("input", () => {
    const val = Number(alphaSlider.value);
    if (alphaValue && Number.isFinite(val)) {
      alphaValue.textContent = val.toFixed(2);
    }
  });

  alphaSlider?.addEventListener("change", () => {
    const val = Number(alphaSlider.value);
    if (Number.isFinite(val)) {
      void saveConfig({ conformalAlpha: val });
    }
  });

  inflationSlider?.addEventListener("input", () => {
    const val = Number(inflationSlider.value);
    if (inflationValue && Number.isFinite(val)) {
      inflationValue.textContent = `${Math.round(val * 100)}%`;
    }
  });

  inflationSlider?.addEventListener("change", () => {
    const val = Number(inflationSlider.value);
    if (Number.isFinite(val)) {
      void saveConfig({ abstentionInflationCeiling: val });
    }
  });

  antiSycSelect?.addEventListener("change", () => {
    const val = antiSycSelect.value;
    if (val === "off" || val === "balanced" || val === "strict") {
      void saveConfig({ antiSycophancyMode: val as TruthfulnessAntiSycophancyMode });
    }
  });

  gbnfToggle?.addEventListener("change", () => {
    void saveConfig({ prefixMoodGbnfEnabled: gbnfToggle.checked });
  });

  refreshBtn?.addEventListener("click", () => {
    void refresh();
  });

  if (options?.autoLoad !== false) {
    void refresh();
  }

  return { refresh };
}
