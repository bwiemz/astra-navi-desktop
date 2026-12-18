import type { SettingsBridge } from "../../../shared/settings.ts";
import type { VrmXrContinuityStatusView } from "../../../shared/v74VrmXrIpc.ts";

/**
 * Controller for the Phase v7.4 Track 2 Settings *Embodiment & XR Continuity* panel.
 * Uses direct `doc.getElementById(...)` lookups and pure DOM node creation (zero unsafe sinks).
 */
export interface VrmXrContinuityPanelHandle {
  refresh(): Promise<void>;
}

export function mountVrmXrContinuityPanel(
  bridge: Pick<SettingsBridge, "vrmXrContinuity">,
  options: { doc?: Document; autoLoad?: boolean } = {},
): VrmXrContinuityPanelHandle | null {
  const doc = options.doc ?? document;
  const root = doc.getElementById("vrm-xr-continuity-root");
  if (!root || !bridge.vrmXrContinuity) return null;

  const api = bridge.vrmXrContinuity;

  const refreshBtn = doc.getElementById("xr-hud-refresh-btn") as HTMLButtonElement | null;
  const gameModeBadge = doc.getElementById("vrm-gamemode-fallback-badge");
  const avSyncLine = doc.getElementById("vrm-avsync-telemetry");
  const choreographyToggle = doc.getElementById(
    "vrm-choreography-toggle",
  ) as HTMLInputElement | null;
  const byoNeuralToggle = doc.getElementById("vrm-byo-neural-toggle") as HTMLInputElement | null;
  const byoBeat2AckToggle = doc.getElementById("vrm-byo-beat2-ack") as HTMLInputElement | null;
  const byoStatusLine = doc.getElementById("vrm-byo-status-line");
  const xrHudEnabledToggle = doc.getElementById(
    "xr-hud-enabled-toggle",
  ) as HTMLInputElement | null;
  const pcOnlyGuardBadge = doc.getElementById("xr-pconly-guard-badge");
  const endpointsSummary = doc.getElementById("xr-endpoints-summary");
  const testPcOnlyBtn = doc.getElementById("xr-hud-test-pconly-btn") as HTMLButtonElement | null;
  const actionFeedback = doc.getElementById("xr-hud-action-feedback");

  const renderStatus = (view: VrmXrContinuityStatusView): void => {
    const vrm = view.vrmChoreography;
    const xr = view.xrContinuity;

    if (choreographyToggle) {
      choreographyToggle.checked = vrm.prosodyChoreographyEnabled;
    }
    if (byoNeuralToggle) {
      byoNeuralToggle.checked = vrm.byoNeuralOptIn;
    }
    if (byoBeat2AckToggle) {
      byoBeat2AckToggle.checked = vrm.byoGestureBeat2Ack;
    }
    if (xrHudEnabledToggle) {
      xrHudEnabledToggle.checked = xr.xrHudEnabled;
    }
    if (gameModeBadge) {
      if (vrm.gameModeActive) {
        gameModeBadge.className = "mcp-badge mcp-badge-off";
        gameModeBadge.textContent = `Game-Mode 1-Frame Fallback (${vrm.gameModeFallbackFrames}f · 0 Hz)`;
      } else if (!vrm.prosodyChoreographyEnabled) {
        gameModeBadge.className = "mcp-badge mcp-badge-off";
        gameModeBadge.textContent = "VRM Prosody Disabled";
      } else if (vrm.byoNeuralEligible) {
        gameModeBadge.className = "mcp-badge mcp-badge-ok";
        gameModeBadge.textContent = "BYO GestureLSM Eligible (1-Frame Fallback Armed)";
      } else {
        gameModeBadge.className = "mcp-badge mcp-badge-ok";
        gameModeBadge.textContent = "0-VRAM Prosody Active · 1-Frame Game-Mode Fallback Ready";
      }
    }
    if (avSyncLine) {
      const avLabel = vrm.avSyncWithin30Ms ? "<= 30 ms" : "> 30 ms";
      const lockSuffix = view.vaultLocked ? " · Vault locked (redacted)" : "";
      avSyncLine.textContent =
        `|Δ_AV| ${vrm.avSyncMaxAbsSkewMs.toFixed(1)} ms (${avLabel}) · ` +
        `${vrm.recommendedRenderHz} Hz idle (${vrm.idleSettled ? "settled" : "active"}) · ` +
        `${vrm.clippedFrames} clips${lockSuffix}`;
    }
    if (byoStatusLine) {
      byoStatusLine.textContent = vrm.byoNeuralReason;
    }
    if (pcOnlyGuardBadge) {
      pcOnlyGuardBadge.className = "mcp-badge mcp-badge-ok";
      pcOnlyGuardBadge.textContent =
        `pcOnly Guard: ACTIVE (${xr.pcOnlyBlockedCategories.join(" / ")} refused · ${xr.xrClientCoreModule})`;
    }
    if (endpointsSummary) {
      endpointsSummary.replaceChildren(
        ...xr.endpoints.map((ep) => {
          const row = doc.createElement("div");
          row.className = "mcp-card";
          row.dataset["xrEndpoint"] = ep.endpoint;
          const head = doc.createElement("div");
          head.className = "mcp-head";
          const label = doc.createElement("strong");
          label.textContent = `#${ep.priorityRank + 1} ${ep.endpoint}`;
          const badge = doc.createElement("span");
          badge.className =
            ep.endpoint === xr.activeEndpoint
              ? "mcp-badge mcp-badge-ok"
              : ep.eligible
                ? "mcp-badge"
                : "mcp-badge mcp-badge-off";
          badge.textContent =
            ep.endpoint === xr.activeEndpoint
              ? "ACTIVE LEASE"
              : ep.eligible
                ? "READY"
                : ep.reason;
          head.append(label, badge);
          const meta = doc.createElement("p");
          meta.className = "why";
          meta.textContent =
            `Fresh: ${ep.fresh ? "yes" : "no"} · Eligible: ${ep.eligible ? "yes" : "no"}` +
            (ep.deviceName ? ` · Device: ${ep.deviceName}` : "") +
            (ep.endpoint === "xr_hud" ? ` · Pin: ${xr.xrPinningMode}` : "");
          row.append(head, meta);
          return row;
        }),
      );
    }
  };

  const refresh = async (): Promise<void> => {
    try {
      const view = await api.status();
      renderStatus(view);
    } catch (err: unknown) {
      if (actionFeedback) {
        actionFeedback.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  };

  const applyConfig = async (
    patch: Parameters<NonNullable<SettingsBridge["vrmXrContinuity"]>["configure"]>[0],
    onFailureRevert?: () => void,
  ): Promise<void> => {
    try {
      const res = await api.configure(patch);
      renderStatus(res.status);
      if (!res.ok) {
        onFailureRevert?.();
        if (actionFeedback) actionFeedback.textContent = res.error ?? "Configuration refused.";
      } else if (actionFeedback) {
        actionFeedback.textContent = "Embodiment & XR Continuity settings saved.";
      }
    } catch (err: unknown) {
      onFailureRevert?.();
      if (actionFeedback) {
        actionFeedback.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  };

  refreshBtn?.addEventListener("click", () => {
    void refresh();
  });

  choreographyToggle?.addEventListener("change", () => {
    const want = choreographyToggle.checked;
    void applyConfig({ prosodyChoreographyEnabled: want }, () => {
      choreographyToggle.checked = !want;
    });
  });

  byoNeuralToggle?.addEventListener("change", () => {
    const want = byoNeuralToggle.checked;
    void applyConfig({ byoNeuralOptIn: want }, () => {
      byoNeuralToggle.checked = !want;
    });
  });

  byoBeat2AckToggle?.addEventListener("change", () => {
    const want = byoBeat2AckToggle.checked;
    void applyConfig({ byoGestureBeat2Ack: want }, () => {
      byoBeat2AckToggle.checked = !want;
    });
  });

  xrHudEnabledToggle?.addEventListener("change", () => {
    const want = xrHudEnabledToggle.checked;
    void applyConfig({ xrHudEnabled: want }, () => {
      xrHudEnabledToggle.checked = !want;
    });
  });

  testPcOnlyBtn?.addEventListener("click", async () => {
    try {
      const res = await api.testPcOnlyGuard({ command: "shell: rm -rf /tmp/build" });
      renderStatus(res.status);
      if (actionFeedback) {
        actionFeedback.textContent = res.blocked
          ? `Verified fail-closed (${res.code}): ${res.reason}`
          : `Allowed (${res.code}): ${res.reason}`;
      }
    } catch (err: unknown) {
      if (actionFeedback) {
        actionFeedback.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  });

  if (options.autoLoad !== false) {
    void refresh();
  }

  return { refresh };
}
