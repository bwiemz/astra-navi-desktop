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
  const xrConnectionStatusLine = doc.getElementById("xr-connection-status-line");
  const actionFeedback = doc.getElementById("xr-hud-action-feedback");

  // Phase v8.1 Track 2 controls: Spatial Memory & XR Ambient Gestures
  const spatialZeroRawBadge = doc.getElementById("spatial-zero-raw-video-badge");
  const spatialGameModeBadge = doc.getElementById("spatial-gamemode-pause-badge");
  const spatialEnabledToggle = doc.getElementById(
    "spatial-memory-enabled-toggle",
  ) as HTMLInputElement | null;
  const spatialSummaryLine = doc.getElementById("spatial-memory-summary-line");
  const spatialZoneInput = doc.getElementById("spatial-zone-input") as HTMLInputElement | null;
  const spatialEraseZoneBtn = doc.getElementById(
    "spatial-erase-zone-btn",
  ) as HTMLButtonElement | null;
  const spatialWipeAllBtn = doc.getElementById("spatial-wipe-all-btn") as HTMLButtonElement | null;
  const spatialObjectsList = doc.getElementById("spatial-objects-list");
  const xrAmbientGesturesToggle = doc.getElementById(
    "xr-ambient-gestures-toggle",
  ) as HTMLInputElement | null;
  const xrAmbientMinDwellInput = doc.getElementById(
    "xr-ambient-min-dwell-input",
  ) as HTMLInputElement | null;
  const xrAmbientMinConfidenceInput = doc.getElementById(
    "xr-ambient-min-confidence-input",
  ) as HTMLInputElement | null;
  const xrAmbientLatencyBadge = doc.getElementById("xr-ambient-latency-badge");
  const xrAmbientPcOnlyBlocks = doc.getElementById("xr-ambient-pconly-blocks");
  const xrAmbientLastGestureLine = doc.getElementById("xr-ambient-last-gesture-line");
  const spatialXrFeedback = doc.getElementById("spatial-xr-feedback");

  // Phase v9.3 Track 1 controls: Room Twin & Erasure
  const roomTwinVramRamBadge = doc.getElementById("room-twin-vram-ram-badge");
  const roomTwinSbomBadge = doc.getElementById("room-twin-sbom-badge");
  const roomTwinEnabledToggle = doc.getElementById(
    "room-twin-enabled-toggle",
  ) as HTMLInputElement | null;
  const roomTwinSpatialLmToggle = doc.getElementById(
    "room-twin-spatiallm-toggle",
  ) as HTMLInputElement | null;
  const roomTwinRelightingToggle = doc.getElementById(
    "room-twin-relighting-toggle",
  ) as HTMLInputElement | null;
  const roomTwinStereoArToggle = doc.getElementById(
    "room-twin-stereo-ar-toggle",
  ) as HTMLInputElement | null;
  const roomTwinEraseBtn = doc.getElementById("room-twin-erase-btn") as HTMLButtonElement | null;
  const roomTwinStatusLine = doc.getElementById("room-twin-status-line");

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
    const rt = view.roomTwin;

    if (roomTwinEnabledToggle && rt) {
      roomTwinEnabledToggle.checked = rt.enabled;
    }
    if (roomTwinSpatialLmToggle && rt) {
      roomTwinSpatialLmToggle.checked = rt.spatialLmOptIn;
    }
    if (roomTwinRelightingToggle && rt) {
      roomTwinRelightingToggle.checked = rt.ambientRelightingEnabled;
    }
    if (roomTwinStereoArToggle && rt) {
      roomTwinStereoArToggle.checked = rt.stereoArEnabled;
    }
    if (roomTwinVramRamBadge && rt) {
      roomTwinVramRamBadge.className = rt.gameModePaused
        ? "mcp-badge mcp-badge-off"
        : "mcp-badge mcp-badge-ok";
      roomTwinVramRamBadge.textContent = rt.gameModePaused
        ? "Game-Mode Auto-Pause: PAUSED (0 B VRAM / 0 B RAM)"
        : `Resource Cap: ${(rt.allocatedVramBytes / 1e6).toFixed(0)}/${(rt.maxVramBytes / 1e6).toFixed(0)} MB VRAM · ${(rt.allocatedRamBytes / 1e6).toFixed(0)}/${(rt.maxRamBytes / 1e6).toFixed(0)} MB RAM`;
    }
    if (roomTwinSbomBadge && rt) {
      roomTwinSbomBadge.className =
        rt.sbomBannedHits === 0 ? "mcp-badge mcp-badge-ok" : "mcp-badge mcp-badge-off";
      roomTwinSbomBadge.textContent = `SBOM Gate: ${rt.sbomBannedHits} Banned Hits (0 FLAME / HOV-SG / MonoGS / RTG-SLAM / InsightFace)`;
    }
    if (roomTwinStatusLine && rt) {
      roomTwinStatusLine.textContent = view.vaultLocked
        ? "Vault locked — Room Twin objects redacted."
        : `Room Twin ${rt.enabled ? "ON" : "OFF"} · ${rt.objectCount} objects across ${rt.zoneCount} zone(s) · ${rt.sealedFile}${rt.tamperLatched ? " (TAMPER LATCHED)" : ""}`;
    }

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
    if (xrAmbientMinDwellInput && gest) {
      xrAmbientMinDwellInput.value = String(gest.minDwellMs);
    }
    if (xrAmbientMinConfidenceInput && gest) {
      xrAmbientMinConfidenceInput.value = gest.minConfidence.toFixed(2);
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
    if (xrConnectionStatusLine) {
      const xrEp = xr.endpoints.find((ep) => ep.endpoint === "xr_hud");
      const xrConnected = Boolean(xrEp && (xrEp.fresh || xrEp.active));
      xrConnectionStatusLine.textContent = xrConnected
        ? `XR headset connected (active endpoint: ${xr.activeEndpoint} · ${xr.connectedWsClients} Station WS client(s))`
        : "No XR headset connected — listening on Station continuity WebSocket";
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
    if (xrAmbientLastGestureLine && gest) {
      const last = gest.recentEvents[gest.recentEvents.length - 1];
      if (view.vaultLocked) {
        xrAmbientLastGestureLine.textContent = "Vault locked — recent XR gesture telemetry redacted.";
      } else if (!last) {
        xrAmbientLastGestureLine.textContent =
          `No XR gestures received yet (dwell >= ${gest.minDwellMs} ms, conf >= ${gest.minConfidence.toFixed(2)}) — listening on Station continuity WebSocket.`;
      } else {
        xrAmbientLastGestureLine.textContent =
          `Last XR gesture: ${last.modality} -> ${last.resolvedAction} (${last.code}, ${last.latencyMs.toFixed(1)} ms) · total ${gest.totalAccepted}/${gest.totalReceived} accepted.`;
      }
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

  xrAmbientMinDwellInput?.addEventListener("change", () => {
    const parsed = Number(xrAmbientMinDwellInput.value);
    const clamped = Number.isFinite(parsed) ? Math.max(250, Math.min(5_000, Math.trunc(parsed))) : 250;
    xrAmbientMinDwellInput.value = String(clamped);
    void applyConfig({ xrAmbientMinDwellMs: clamped }, undefined, spatialXrFeedback);
  });

  xrAmbientMinConfidenceInput?.addEventListener("change", () => {
    const parsed = Number(xrAmbientMinConfidenceInput.value);
    const clamped = Number.isFinite(parsed)
      ? Math.max(0.5, Math.min(0.99, Math.round(parsed * 100) / 100))
      : 0.75;
    xrAmbientMinConfidenceInput.value = clamped.toFixed(2);
    void applyConfig({ xrAmbientMinConfidence: clamped }, undefined, spatialXrFeedback);
  });

  spatialZoneInput?.addEventListener("change", () => {
    void refresh();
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

  roomTwinEnabledToggle?.addEventListener("change", () => {
    const want = roomTwinEnabledToggle.checked;
    void applyConfig(
      { roomDigitalTwinEnabled: want },
      () => {
        roomTwinEnabledToggle.checked = !want;
      },
      roomTwinStatusLine,
    );
  });

  roomTwinSpatialLmToggle?.addEventListener("change", () => {
    const want = roomTwinSpatialLmToggle.checked;
    void applyConfig(
      { spatialLmOptIn: want },
      () => {
        roomTwinSpatialLmToggle.checked = !want;
      },
      roomTwinStatusLine,
    );
  });

  roomTwinRelightingToggle?.addEventListener("change", () => {
    const want = roomTwinRelightingToggle.checked;
    void applyConfig(
      { ambientRelightingEnabled: want },
      () => {
        roomTwinRelightingToggle.checked = !want;
      },
      roomTwinStatusLine,
    );
  });

  roomTwinStereoArToggle?.addEventListener("change", () => {
    const want = roomTwinStereoArToggle.checked;
    void applyConfig(
      { stereoArEnabled: want },
      () => {
        roomTwinStereoArToggle.checked = !want;
      },
      roomTwinStatusLine,
    );
  });

  roomTwinEraseBtn?.addEventListener("click", async () => {
    if (!api.eraseRoomTwin) return;
    try {
      const res = await api.eraseRoomTwin({
        wipeAll: true,
        reason: "Owner triggered 7-surface Room Digital Twin erasure from Settings",
      });
      renderStatus(res.status);
      await refreshSpatialList(res.status);
      if (roomTwinStatusLine) {
        roomTwinStatusLine.textContent = res.ok
          ? `7-Surface Room Twin Erasure complete: ${res.purgedRows} purged, residual=${res.residualRows}, receipt=${res.receiptId ?? "local"} (verified=${res.receiptVerified}).`
          : `Room Twin erase failed: ${res.error ?? "unknown error"}`;
      }
    } catch (err: unknown) {
      if (roomTwinStatusLine) {
        roomTwinStatusLine.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  });

  if (options.autoLoad !== false) {
    void refresh();
  }

  return { refresh };
}
