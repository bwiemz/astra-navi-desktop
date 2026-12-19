import type { SettingsBridge } from "../../../shared/settings.ts";
import type {
  SpatialObjectRecordView,
  VrmXrContinuityStatusView,
} from "../../../shared/v74VrmXrIpc.ts";

/**
 * Controller for the Phase v7.4 Track 2 + Phase v8.1 Track 2 Settings
 * *Embodiment, Spatial Memory & XR Continuity* panel.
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

  // Phase v8.1 Track 2 controls: Spatial Memory & XR Ambient Gestures
  const spatialZeroRawBadge = doc.getElementById("spatial-zero-raw-video-badge");
  const spatialGameModeBadge = doc.getElementById("spatial-gamemode-pause-badge");
  const spatialEnabledToggle = doc.getElementById(
    "spatial-memory-enabled-toggle",
  ) as HTMLInputElement | null;
  const spatialSummaryLine = doc.getElementById("spatial-memory-summary-line");
  const spatialLabelInput = doc.getElementById("spatial-label-input") as HTMLInputElement | null;
  const spatialZoneInput = doc.getElementById("spatial-zone-input") as HTMLInputElement | null;
  const spatialAddBtn = doc.getElementById("spatial-add-object-btn") as HTMLButtonElement | null;
  const spatialEraseZoneBtn = doc.getElementById(
    "spatial-erase-zone-btn",
  ) as HTMLButtonElement | null;
  const spatialWipeAllBtn = doc.getElementById("spatial-wipe-all-btn") as HTMLButtonElement | null;
  const spatialObjectsList = doc.getElementById("spatial-objects-list");
  const xrAmbientGesturesToggle = doc.getElementById(
    "xr-ambient-gestures-toggle",
  ) as HTMLInputElement | null;
  const xrAmbientLatencyBadge = doc.getElementById("xr-ambient-latency-badge");
  const xrAmbientPcOnlyBlocks = doc.getElementById("xr-ambient-pconly-blocks");
  const xrGestureSafeBtn = doc.getElementById(
    "xr-gesture-test-safe-btn",
  ) as HTMLButtonElement | null;
  const xrGesturePcOnlyBtn = doc.getElementById(
    "xr-gesture-test-pconly-btn",
  ) as HTMLButtonElement | null;
  const spatialXrFeedback = doc.getElementById("spatial-xr-feedback");

  const renderSpatialObjects = (
    objects: readonly SpatialObjectRecordView[],
    vaultLocked: boolean,
    enabled: boolean,
  ): void => {
    if (!spatialObjectsList) return;
    if (vaultLocked) {
      const p = doc.createElement("p");
      p.className = "why";
      p.textContent = "Vault locked — 3D spatial object records redacted.";
      spatialObjectsList.replaceChildren(p);
      return;
    }
    if (objects.length === 0) {
      const p = doc.createElement("p");
      p.className = "why";
      p.textContent = enabled
        ? "Spatial 3D Object Memory is ON — 0 stored objects."
        : "Spatial 3D Object Memory is OFF (0 stored objects).";
      spatialObjectsList.replaceChildren(p);
      return;
    }
    spatialObjectsList.replaceChildren(
      ...objects.slice(0, 25).map((obj) => {
        const row = doc.createElement("div");
        row.className = "mcp-card";
        row.dataset["spatialObjectId"] = obj.id;
        row.dataset["spatialRoomZone"] = obj.roomZone;
        const head = doc.createElement("div");
        head.className = "mcp-head";
        const label = doc.createElement("strong");
        label.textContent = `${obj.objectLabel} (${obj.roomZone})`;
        const badge = doc.createElement("span");
        badge.className = "mcp-badge";
        badge.textContent = `conf ${(obj.confidence * 100).toFixed(0)}% · ${obj.provenanceClass}`;
        head.append(label, badge);
        const meta = doc.createElement("p");
        meta.className = "why";
        const b = obj.bbox;
        meta.textContent =
          `3D bbox [${b.minX.toFixed(2)}, ${b.minY.toFixed(2)}, ${b.minZ.toFixed(2)}] -> ` +
          `[${b.maxX.toFixed(2)}, ${b.maxY.toFixed(2)}, ${b.maxZ.toFixed(2)}] · id: ${obj.id}`;
        row.append(head, meta);
        return row;
      }),
    );
  };

  const renderStatus = (view: VrmXrContinuityStatusView): void => {
    const vrm = view.vrmChoreography;
    const xr = view.xrContinuity;
    const sp = view.spatialMemory;
    const gest = view.xrAmbientGestures;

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
    if (spatialEnabledToggle && sp) {
      spatialEnabledToggle.checked = sp.enabled;
    }
    if (xrAmbientGesturesToggle && gest) {
      xrAmbientGesturesToggle.checked = gest.enabled;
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
    if (spatialZeroRawBadge && sp) {
      spatialZeroRawBadge.className = "mcp-badge mcp-badge-ok";
      spatialZeroRawBadge.textContent =
        `Zero-Raw-Video-Retention: ENFORCED (${sp.volatileBytesZeroized} B zeroized · ${sp.rawMediaRejections} media rejected)`;
    }
    if (spatialGameModeBadge && sp) {
      if (sp.gameModePaused) {
        spatialGameModeBadge.className = "mcp-badge mcp-badge-off";
        spatialGameModeBadge.textContent =
          `Game-Mode Hard Pause: PAUSED (${sp.gameModePausedDrops} captures skipped)`;
      } else {
        spatialGameModeBadge.className = "mcp-badge mcp-badge-ok";
        spatialGameModeBadge.textContent = "Game-Mode Hard Pause: ARMED";
      }
    }
    if (spatialSummaryLine && sp) {
      const stateLabel = sp.enabled ? "ON (opt-in)" : "OFF (default)";
      const zoneSummary = view.vaultLocked
        ? "redacted while vault locked"
        : sp.roomZones.length > 0
          ? sp.roomZones.map((z) => `${z.roomZone}:${z.count}`).join(", ")
          : "no zones";
      spatialSummaryLine.textContent =
        `${stateLabel} · ${sp.objectCount} objects · zones: ${zoneSummary} · ${sp.sealedFile}`;
    }
    if (xrAmbientLatencyBadge && gest) {
      xrAmbientLatencyBadge.className = gest.within300MsSla
        ? "mcp-badge mcp-badge-ok"
        : "mcp-badge mcp-badge-off";
      const p95Label = gest.p95LatencyMs === null ? "ready" : `p95 ${gest.p95LatencyMs.toFixed(1)} ms`;
      const lastLabel = gest.lastLatencyMs === null ? "" : ` (last ${gest.lastLatencyMs.toFixed(1)} ms)`;
      xrAmbientLatencyBadge.textContent =
        `Gesture Latency: ${p95Label}${lastLabel} · < ${gest.slaMs} ms SLA · ${gest.totalAccepted}/${gest.totalReceived} ok`;
    }
    if (xrAmbientPcOnlyBlocks && gest) {
      xrAmbientPcOnlyBlocks.className = "mcp-badge mcp-badge-ok";
      xrAmbientPcOnlyBlocks.textContent =
        `pcOnly Blocked: ${gest.pcOnlyBlockedCount} · Replays Blocked: ${gest.replayBlockedCount}`;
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

  const refreshSpatialList = async (view: VrmXrContinuityStatusView): Promise<void> => {
    if (!api.listSpatialObjects) return;
    try {
      const zoneFilter = spatialZoneInput?.value.trim() || undefined;
      const listRes = await api.listSpatialObjects(zoneFilter ? { roomZone: zoneFilter } : {});
      renderSpatialObjects(
        listRes.objects,
        listRes.vaultLocked || view.vaultLocked,
        listRes.status.spatialMemory.enabled,
      );
    } catch {
      renderSpatialObjects([], view.vaultLocked, view.spatialMemory?.enabled === true);
    }
  };

  const refresh = async (): Promise<void> => {
    try {
      const view = await api.status();
      renderStatus(view);
      await refreshSpatialList(view);
    } catch (err: unknown) {
      if (actionFeedback) {
        actionFeedback.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  };

  const applyConfig = async (
    patch: Parameters<NonNullable<SettingsBridge["vrmXrContinuity"]>["configure"]>[0],
    onFailureRevert?: () => void,
    feedbackEl: HTMLElement | null = actionFeedback,
  ): Promise<void> => {
    try {
      const res = await api.configure(patch);
      renderStatus(res.status);
      await refreshSpatialList(res.status);
      if (!res.ok) {
        onFailureRevert?.();
        if (feedbackEl) feedbackEl.textContent = res.error ?? "Configuration refused.";
      } else if (feedbackEl) {
        feedbackEl.textContent = "Embodiment, Spatial Memory & XR settings saved.";
      }
    } catch (err: unknown) {
      onFailureRevert?.();
      if (feedbackEl) {
        feedbackEl.textContent = err instanceof Error ? err.message : String(err);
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

  spatialEnabledToggle?.addEventListener("change", () => {
    const want = spatialEnabledToggle.checked;
    void applyConfig(
      { spatialObjectMemoryEnabled: want },
      () => {
        spatialEnabledToggle.checked = !want;
      },
      spatialXrFeedback,
    );
  });

  xrAmbientGesturesToggle?.addEventListener("change", () => {
    const want = xrAmbientGesturesToggle.checked;
    void applyConfig(
      { xrAmbientGesturesEnabled: want },
      () => {
        xrAmbientGesturesToggle.checked = !want;
      },
      spatialXrFeedback,
    );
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

  spatialAddBtn?.addEventListener("click", async () => {
    if (!api.upsertSpatialObject) return;
    const objectLabel = spatialLabelInput?.value.trim() || "ceramic_mug";
    const roomZone = spatialZoneInput?.value.trim() || "studio_desk";
    try {
      const res = await api.upsertSpatialObject({
        objectLabel,
        roomZone,
        bbox: { minX: 0.15, minY: 0.72, minZ: -0.45, maxX: 0.25, maxY: 0.84, maxZ: -0.35 },
        confidence: 0.94,
      });
      renderStatus(res.status);
      await refreshSpatialList(res.status);
      if (spatialXrFeedback) {
        spatialXrFeedback.textContent = res.ok && res.record
          ? `Stored 3D object "${res.record.objectLabel}" in ${res.record.roomZone} (encrypted SQLite).`
          : `Refused (${res.code ?? "ERROR"}): ${res.error ?? "Spatial memory refused write."}`;
      }
    } catch (err: unknown) {
      if (spatialXrFeedback) {
        spatialXrFeedback.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  });

  spatialEraseZoneBtn?.addEventListener("click", async () => {
    if (!api.eraseSpatialMemory) return;
    const roomZone = spatialZoneInput?.value.trim() || "studio_desk";
    try {
      const res = await api.eraseSpatialMemory({
        roomZone,
        reason: `Owner erased spatial room zone ${roomZone} from Settings`,
      });
      renderStatus(res.status);
      await refreshSpatialList(res.status);
      if (spatialXrFeedback) {
        spatialXrFeedback.textContent = res.ok
          ? `Erased ${res.purgedRows} object(s) in zone "${roomZone}" (vacuumed=${res.vacuumed}, receipt=${res.receiptId ?? "local"}, verified=${res.receiptVerified}).`
          : `Erase failed: ${res.error ?? "unknown error"}`;
      }
    } catch (err: unknown) {
      if (spatialXrFeedback) {
        spatialXrFeedback.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  });

  spatialWipeAllBtn?.addEventListener("click", async () => {
    if (!api.eraseSpatialMemory) return;
    try {
      const res = await api.eraseSpatialMemory({
        wipeAll: true,
        reason: "Owner wiped all 3D spatial object memory via 7-surface erasure",
      });
      renderStatus(res.status);
      await refreshSpatialList(res.status);
      if (spatialXrFeedback) {
        spatialXrFeedback.textContent = res.ok
          ? `7-Surface Wipe complete: ${res.purgedRows} object(s) purged, residual=${res.residualRows}, receipt=${res.receiptId ?? "local"} (verified=${res.receiptVerified}).`
          : `Wipe failed: ${res.error ?? "unknown error"}`;
      }
    } catch (err: unknown) {
      if (spatialXrFeedback) {
        spatialXrFeedback.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  });

  xrGestureSafeBtn?.addEventListener("click", async () => {
    if (!api.testAmbientGesture) return;
    try {
      const res = await api.testAmbientGesture({
        modality: "hand_pinch",
        requestedAction: "confirm_safe",
        dwellMs: 280,
        confidence: 0.94,
        command: "calendar_snooze_5m",
        title: "Snooze meeting reminder 5m",
        pcOnly: false,
      });
      renderStatus(res.status);
      if (spatialXrFeedback) {
        spatialXrFeedback.textContent = res.accepted
          ? `Silent Gaze+Pinch PASS (${res.resolvedAction}, ${res.latencyMs.toFixed(1)} ms < 300 ms SLA): ${res.reason}`
          : `Gesture blocked (${res.code}): ${res.reason}`;
      }
    } catch (err: unknown) {
      if (spatialXrFeedback) {
        spatialXrFeedback.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  });

  xrGesturePcOnlyBtn?.addEventListener("click", async () => {
    if (!api.testAmbientGesture) return;
    try {
      const res = await api.testAmbientGesture({
        modality: "hand_pinch",
        requestedAction: "confirm_safe",
        dwellMs: 290,
        confidence: 0.96,
        command: "shell: rm -rf /tmp/prod",
        title: "Run destructive shell",
        pcOnly: true,
      });
      renderStatus(res.status);
      if (spatialXrFeedback) {
        spatialXrFeedback.textContent = res.blocked
          ? `Gaze+Pinch pcOnly Refusal PASS (${res.code}): ${res.reason}`
          : `Unexpected allow (${res.code}): ${res.reason}`;
      }
    } catch (err: unknown) {
      if (spatialXrFeedback) {
        spatialXrFeedback.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  });

  if (options.autoLoad !== false) {
    void refresh();
  }

  return { refresh };
}
