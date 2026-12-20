import type { SettingsBridge } from "../../../shared/settings.ts";
import type {
  RealtimeReflexStatusView,
  WaylandTakeoverTier,
} from "../../../shared/v75RealtimeReflexIpc.ts";

/**
 * Controller for the Phase v7.5 Track 2 Settings *Real-Time Reflex & Input* panel.
 * Uses direct `doc.getElementById(...)` lookups and pure DOM text updates (zero unsafe sinks).
 */
export interface RealtimeReflexPanelHandle {
  refresh(): Promise<void>;
}

export function mountRealtimeReflexPanel(
  bridge: Pick<SettingsBridge, "realtimeReflex">,
  options: { doc?: Document; autoLoad?: boolean } = {},
): RealtimeReflexPanelHandle | null {
  const doc = options.doc ?? document;
  const root = doc.getElementById("realtime-reflex-root");
  if (!root || !bridge.realtimeReflex) return null;

  const api = bridge.realtimeReflex;

  const estopBtn = doc.getElementById("reflex-estop-btn") as HTMLButtonElement | null;
  const clearEstopBtn = doc.getElementById("reflex-clear-estop-btn") as HTMLButtonElement | null;
  const refreshBtn = doc.getElementById("reflex-refresh-btn") as HTMLButtonElement | null;
  const leaseBadge = doc.getElementById("reflex-intent-lease-badge");
  const antiCheatBadge = doc.getElementById("reflex-anticheat-badge");
  const nativeEngineBadge = doc.getElementById("reflex-native-engine-badge");
  const telemetryLine = doc.getElementById("reflex-telemetry-line");
  const waylandSelect = doc.getElementById("reflex-wayland-tier") as HTMLSelectElement | null;
  const waylandNote = doc.getElementById("reflex-wayland-note");
  const hudToggle = doc.getElementById("reflex-hud-overlay-toggle") as HTMLInputElement | null;
  const s0Toggle = doc.getElementById("reflex-s0-enabled-toggle") as HTMLInputElement | null;
  const s1Toggle = doc.getElementById("reflex-s1-enabled-toggle") as HTMLInputElement | null;
  const coinBiasSlider = doc.getElementById("reflex-coin-bias") as HTMLInputElement | null;
  const coinBiasOut = doc.getElementById("reflex-coin-bias-out");
  const pausePopupToggle = doc.getElementById(
    "reflex-pause-popup-toggle",
  ) as HTMLInputElement | null;
  const feedback = doc.getElementById("reflex-action-feedback");

  const renderStatus = (view: RealtimeReflexStatusView): void => {
    if (waylandSelect) {
      waylandSelect.value = view.waylandTakeoverTier;
    }
    if (waylandNote) {
      waylandNote.textContent = `Active takeover path: ${view.waylandTakeoverExpectedMs}.`;
    }
    if (hudToggle) {
      hudToggle.checked = view.hudOverlayEnabled;
    }
    if (s0Toggle) {
      s0Toggle.checked = view.s0ReflexEnabled;
    }
    if (s1Toggle) {
      s1Toggle.checked = view.s1ActionDslEnabled;
    }
    if (coinBiasSlider) {
      coinBiasSlider.value = String(view.tunableParams.coinBias);
    }
    if (coinBiasOut) {
      coinBiasOut.textContent = view.tunableParams.coinBias.toFixed(2);
    }
    if (pausePopupToggle) {
      pausePopupToggle.checked = view.tunableParams.pauseOnPopup;
    }

    if (leaseBadge) {
      if (view.estopActive) {
        leaseBadge.className = "mcp-badge mcp-badge-off";
        leaseBadge.textContent = "E-STOP ENGAGED · All Reflexes Halted";
      } else if (view.intentLease.active) {
        leaseBadge.className = "mcp-badge mcp-badge-ok";
        const target = view.intentLease.targetApp
          ? ` (${view.intentLease.targetApp})`
          : view.vaultLocked
            ? " (vault redacted)"
            : "";
        leaseBadge.textContent = `ExplicitUserIntentLease: ACTIVE${target} · Epoch ${view.intentLease.controlEpoch}`;
      } else {
        leaseBadge.className = "mcp-badge";
        leaseBadge.textContent = `ExplicitUserIntentLease: Idle · Epoch ${view.intentLease.controlEpoch}`;
      }
    }

    if (antiCheatBadge) {
      if (view.antiCheatHidLocked) {
        antiCheatBadge.className = "mcp-badge mcp-badge-off";
        const proc = view.antiCheatLockedProcess ? ` (${view.antiCheatLockedProcess})` : "";
        antiCheatBadge.textContent = `ANTICHEAT_HID_LOCKED${proc} · 0 MiB VRAM`;
      } else {
        antiCheatBadge.className = "mcp-badge mcp-badge-ok";
        antiCheatBadge.textContent = `Anti-Cheat Guard: Clear · VRAM ${view.reflexVramMb}/${view.reflexMaxVramMb} MiB`;
      }
    }

    if (nativeEngineBadge) {
      const eng = view.nativeEngine;
      if (!eng) {
        nativeEngineBadge.className = view.nativeEngineReady ? "mcp-badge mcp-badge-ok" : "mcp-badge";
        nativeEngineBadge.textContent = view.nativeEngineReady
          ? "Native Engine (astra-reflex): Ready"
          : "Native Engine (astra-reflex): Binary not installed";
      } else if (!eng.binaryFound) {
        nativeEngineBadge.className = "mcp-badge mcp-badge-off";
        nativeEngineBadge.textContent = "Native Engine (astra-reflex): Binary missing";
      } else if (eng.running) {
        nativeEngineBadge.className = "mcp-badge mcp-badge-ok";
        const pidPart = eng.pid !== null ? ` PID ${eng.pid}` : "";
        const ortPart = eng.ortLoaded
          ? ` · ORT ${eng.ortVersion ?? "loaded"}${eng.cudaGraphSupported ? " (CUDA)" : " (CPU)"}`
          : " · ORT fallback";
        const shmPart = eng.shmBacking === "os_shm_file" ? " · OS SHM" : " · SAB";
        nativeEngineBadge.textContent = `Native Engine (astra-reflex): Running${pidPart}${ortPart}${shmPart}`;
      } else {
        nativeEngineBadge.className = "mcp-badge";
        const shmPart = eng.shmBacking === "os_shm_file" ? " · OS SHM" : "";
        const errPart = eng.lastError ? ` (${eng.lastError})` : "";
        nativeEngineBadge.textContent = `Native Engine (astra-reflex): Standby${shmPart}${errPart}`;
      }
    }

    if (telemetryLine) {
      const t = view.telemetry;
      const p50 = t.sampleCount > 0 ? t.p2aP50Ms.toFixed(1) : "--";
      const p95 = t.sampleCount > 0 ? t.p2aP95Ms.toFixed(1) : "--";
      const p99 = t.sampleCount > 0 ? t.p2aP99Ms.toFixed(1) : "--";
      const lockSuffix = view.vaultLocked ? " · Vault locked (redacted)" : "";
      telemetryLine.textContent =
        `S0 ${t.s0CadenceHz} Hz · S1 ${t.s1CadenceHz} Hz · ` +
        `P2A p50/p95/p99: ${p50} / ${p95} / ${p99} ms · ` +
        `NW I/V/W: ${t.nightWatchInterrupts}/${t.nightWatchVoids}/${t.nightWatchWakes}${lockSuffix}`;
    }
  };

  const refresh = async (): Promise<void> => {
    try {
      const st = await api.status();
      renderStatus(st);
    } catch (err: unknown) {
      if (feedback) {
        feedback.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  };

  const applyConfig = async (
    patch: Parameters<NonNullable<SettingsBridge["realtimeReflex"]>["configure"]>[0],
    onRevert?: () => void,
  ): Promise<void> => {
    try {
      const res = await api.configure(patch);
      renderStatus(res.status);
      if (!res.ok) {
        onRevert?.();
      }
      if (feedback) feedback.textContent = res.message;
    } catch (err: unknown) {
      onRevert?.();
      if (feedback) feedback.textContent = err instanceof Error ? err.message : String(err);
    }
  };

  estopBtn?.addEventListener("click", async () => {
    try {
      const res = await api.estop("settings_emergency_reflex_estop");
      renderStatus(res.status);
      if (feedback) feedback.textContent = res.message;
    } catch (err: unknown) {
      if (feedback) feedback.textContent = err instanceof Error ? err.message : String(err);
    }
  });

  clearEstopBtn?.addEventListener("click", async () => {
    try {
      const res = await api.clearEstop();
      renderStatus(res.status);
      if (feedback) feedback.textContent = res.message;
    } catch (err: unknown) {
      if (feedback) feedback.textContent = err instanceof Error ? err.message : String(err);
    }
  });

  refreshBtn?.addEventListener("click", () => {
    void refresh();
  });

  waylandSelect?.addEventListener("change", () => {
    const prev = waylandSelect.value === "evdev_opt_in" ? "zero_priv" : "evdev_opt_in";
    const next = (waylandSelect.value === "evdev_opt_in"
      ? "evdev_opt_in"
      : "zero_priv") as WaylandTakeoverTier;
    void applyConfig({ waylandTakeoverTier: next }, () => {
      waylandSelect.value = prev;
    });
  });

  hudToggle?.addEventListener("change", () => {
    const want = hudToggle.checked;
    void applyConfig({ hudOverlayEnabled: want }, () => {
      hudToggle.checked = !want;
    });
  });

  s0Toggle?.addEventListener("change", () => {
    const want = s0Toggle.checked;
    void applyConfig({ s0ReflexEnabled: want }, () => {
      s0Toggle.checked = !want;
    });
  });

  s1Toggle?.addEventListener("change", () => {
    const want = s1Toggle.checked;
    void applyConfig({ s1ActionDslEnabled: want }, () => {
      s1Toggle.checked = !want;
    });
  });

  coinBiasSlider?.addEventListener("change", async () => {
    const val = Number.parseFloat(coinBiasSlider.value);
    if (coinBiasOut && Number.isFinite(val)) {
      coinBiasOut.textContent = val.toFixed(2);
    }
    try {
      const res = await api.updateParams({ coinBias: val });
      renderStatus(res.status);
      if (feedback) feedback.textContent = res.message;
    } catch (err: unknown) {
      if (feedback) feedback.textContent = err instanceof Error ? err.message : String(err);
    }
  });

  pausePopupToggle?.addEventListener("change", async () => {
    const want = pausePopupToggle.checked;
    try {
      const res = await api.updateParams({ pauseOnPopup: want });
      renderStatus(res.status);
      if (!res.ok) pausePopupToggle.checked = !want;
      if (feedback) feedback.textContent = res.message;
    } catch (err: unknown) {
      pausePopupToggle.checked = !want;
      if (feedback) feedback.textContent = err instanceof Error ? err.message : String(err);
    }
  });

  if (options.autoLoad !== false) {
    void refresh();
  }

  return { refresh };
}
