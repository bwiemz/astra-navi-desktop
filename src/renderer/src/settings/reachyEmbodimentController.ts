import type { ContinuityEndpoint } from "../../../core/continuity.ts";
import type { ReachyMiniTransportKind } from "../../../core/reachyMiniAdapter.ts";
import type { SettingsBridge } from "../../../shared/settings.ts";
import type { ContinuityReachyStatusView } from "../../../shared/v63ContinuityReachyIpc.ts";

/**
 * Controller for the Settings *4-Device Continuity* & *Embodiment (Reachy Mini)* panels.
 * Uses direct `doc.getElementById(...)` lookups and pure DOM node creation.
 */

export interface ReachyEmbodimentPanelHandle {
  refresh(): Promise<void>;
}

export function mountReachyEmbodimentPanel(
  bridge: Pick<SettingsBridge, "continuityReachy">,
  options: { doc?: Document; autoLoad?: boolean } = {},
): ReachyEmbodimentPanelHandle | null {
  const doc = options.doc ?? document;
  const contRoot = doc.getElementById("continuity-4device-root");
  const reachyRoot = doc.getElementById("reachy-embodiment-root");
  if ((!contRoot && !reachyRoot) || !bridge.continuityReachy) return null;

  const api = bridge.continuityReachy;

  // 4-Device Continuity elements
  const contRefreshBtn = doc.getElementById("continuity-refresh-btn") as HTMLButtonElement | null;
  const contActiveBadge = doc.getElementById("continuity-active-endpoint-badge");
  const contStatusLine = doc.getElementById("continuity-status-line");
  const contEndpointsList = doc.getElementById("continuity-endpoints-list");
  const contLeasesList = doc.getElementById("continuity-leases-list");
  const contDismissIdInput = doc.getElementById("continuity-dismiss-id") as HTMLInputElement | null;
  const contDismissEpSelect = doc.getElementById(
    "continuity-dismiss-endpoint",
  ) as HTMLSelectElement | null;
  const contTestAlertBtn = doc.getElementById(
    "continuity-test-alert-btn",
  ) as HTMLButtonElement | null;
  const contDismissBtn = doc.getElementById("continuity-dismiss-btn") as HTMLButtonElement | null;
  const contDismissFeedback = doc.getElementById("continuity-dismiss-feedback");

  // Reachy Mini Embodiment elements
  const reachyEstopBtn = doc.getElementById("reachy-estop-btn") as HTMLButtonElement | null;
  const reachyStatusBadge = doc.getElementById("reachy-status-badge");
  const reachyStatusLine = doc.getElementById("reachy-status-line");
  const reachyTransportSelect = doc.getElementById("reachy-transport") as HTMLSelectElement | null;
  const reachyEndpointInput = doc.getElementById(
    "reachy-endpoint-input",
  ) as HTMLInputElement | null;
  const reachyConnectBtn = doc.getElementById("reachy-connect-btn") as HTMLButtonElement | null;
  const reachyDisconnectBtn = doc.getElementById(
    "reachy-disconnect-btn",
  ) as HTMLButtonElement | null;
  const reachyResetLatchBtn = doc.getElementById(
    "reachy-reset-latch-btn",
  ) as HTMLButtonElement | null;
  const reachyActionFeedback = doc.getElementById("reachy-action-feedback");
  const reachyMaxTorqueInput = doc.getElementById("reachy-max-torque") as HTMLInputElement | null;
  const reachyMaxJointVelInput = doc.getElementById(
    "reachy-max-joint-vel",
  ) as HTMLInputElement | null;
  const reachyPosePitchInput = doc.getElementById("reachy-pose-pitch") as HTMLInputElement | null;
  const reachyPoseYawInput = doc.getElementById("reachy-pose-yaw") as HTMLInputElement | null;
  const reachyApplyLimitsBtn = doc.getElementById(
    "reachy-apply-limits-btn",
  ) as HTMLButtonElement | null;
  const reachyApplyPoseBtn = doc.getElementById(
    "reachy-apply-pose-btn",
  ) as HTMLButtonElement | null;
  const reachyGazeToggle = doc.getElementById(
    "reachy-gaze-follow-toggle",
  ) as HTMLInputElement | null;
  const reachyGazeStatus = doc.getElementById("reachy-gaze-follow-status");

  const renderStatus = (view: ContinuityReachyStatusView): void => {
    const c = view.continuity;
    if (contActiveBadge) {
      contActiveBadge.className = "mcp-badge mcp-badge-ok";
      contActiveBadge.textContent = `Active: ${c.activeEndpoint}`;
    }
    if (contStatusLine) {
      const roomPart = c.activeRoom ? ` · Room: ${c.activeRoom.roomId}` : "";
      contStatusLine.textContent =
        `Epoch ${c.epoch} · ${c.activeLeases.length} active lease(s) · ` +
        `${c.dismissedCount} dismissed · ${c.connectedWsClients} WS client(s)${roomPart}`;
    }
    if (contEndpointsList) {
      contEndpointsList.replaceChildren(
        ...c.endpoints.map((ep) => {
          const row = doc.createElement("div");
          row.className = "mcp-card";
          row.dataset["continuityEndpoint"] = ep.endpoint;
          const head = doc.createElement("div");
          head.className = "mcp-head";
          const title = doc.createElement("strong");
          title.textContent = `#${ep.priorityRank + 1} ${ep.endpoint}`;
          const badge = doc.createElement("span");
          badge.className =
            ep.endpoint === c.activeEndpoint
              ? "mcp-badge mcp-badge-ok"
              : ep.eligible
                ? "mcp-badge"
                : "mcp-badge mcp-badge-off";
          badge.textContent =
            ep.endpoint === c.activeEndpoint
              ? "LEASE HOLDER"
              : ep.eligible
                ? "READY"
                : ep.reason;
          head.append(title, badge);
          const meta = doc.createElement("p");
          meta.className = "why";
          meta.textContent =
            `Fresh: ${ep.fresh ? "yes" : "no"} · Eligible: ${ep.eligible ? "yes" : "no"}` +
            (ep.roomId ? ` · Room: ${ep.roomId}` : "") +
            (ep.satelliteId ? ` · Satellite: ${ep.satelliteId}` : "") +
            (ep.ageMs !== null ? ` · Seen ${ep.ageMs} ms ago` : " · No heartbeat yet");
          row.append(head, meta);
          return row;
        }),
      );
    }
    if (contLeasesList) {
      if (c.activeLeases.length === 0) {
        const empty = doc.createElement("p");
        empty.className = "why";
        empty.textContent = "No active notification leases.";
        contLeasesList.replaceChildren(empty);
      } else {
        contLeasesList.replaceChildren(
          ...c.activeLeases.map((lease) => {
            const card = doc.createElement("div");
            card.className = "mcp-card";
            card.dataset["leaseNotificationId"] = lease.notificationId;
            const label = doc.createElement("strong");
            label.textContent =
              `${lease.notificationId} -> ${lease.targetEndpoint} (${lease.payloadMode}, epoch ${lease.epoch})`;
            const meta = doc.createElement("p");
            meta.className = "why";
            meta.textContent =
              `Lease ${lease.leaseId}` +
              (lease.privacyConstrainedToDesktop ? " · Privacy: desktop-only" : "");
            card.append(label, meta);
            return card;
          }),
        );
      }
    }

    const r = view.reachy;
    if (reachyStatusBadge) {
      if (r.estopLatched || r.actuationDisabled) {
        reachyStatusBadge.className = "mcp-badge mcp-badge-off";
        reachyStatusBadge.textContent = "E-STOP LATCHED (HALTED)";
      } else if (r.connected) {
        reachyStatusBadge.className = "mcp-badge mcp-badge-ok";
        reachyStatusBadge.textContent = `Connected (${r.transport ?? "unknown"})`;
      } else {
        reachyStatusBadge.className = "mcp-badge mcp-badge-off";
        reachyStatusBadge.textContent = "Dormant (0 cold-boot probes)";
      }
    }
    if (reachyStatusLine) {
      reachyStatusLine.textContent =
        `Transport: ${r.transport ?? "none"} · Torque cap: ${r.limits.maxTorqueRatio.toFixed(2)} · ` +
        `Joint vel cap: ${r.limits.maxJointVelDegPerSec} deg/s · ` +
        `Pose (pitch=${r.currentPose.pitchDeg.toFixed(1)}°, yaw=${r.currentPose.yawDeg.toFixed(1)}°) · ` +
        `Frames: ${r.motorFramesSent} · E-Stops: ${r.estopCount}`;
    }
    if (reachyMaxTorqueInput) {
      reachyMaxTorqueInput.value = String(r.limits.maxTorqueRatio);
    }
    if (reachyMaxJointVelInput) {
      reachyMaxJointVelInput.value = String(r.limits.maxJointVelDegPerSec);
    }
    if (reachyGazeToggle) {
      reachyGazeToggle.checked = r.gazeFollowEnabled;
    }
    if (reachyGazeStatus) {
      reachyGazeStatus.textContent = r.estopLatched
        ? "Disabled while Physical E-Stop safety latch is active."
        : r.gazeFollowEnabled
          ? "Live gaze-follow active (clamped within 9-DoF desktop-safe kinematics)."
          : "Off by default. Requires connected transport and unlocked vault.";
    }
  };

  const refresh = async (): Promise<void> => {
    try {
      const view = await api.status();
      renderStatus(view);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (contStatusLine) contStatusLine.textContent = msg;
      if (reachyStatusLine) reachyStatusLine.textContent = msg;
    }
  };

  contRefreshBtn?.addEventListener("click", () => {
    void refresh();
  });

  contTestAlertBtn?.addEventListener("click", async () => {
    const customId = contDismissIdInput?.value.trim() || undefined;
    try {
      const res = await api.dispatchTestAlert({
        ...(customId ? { notificationId: customId } : {}),
        category: "system",
        urgency: "timely",
        title: "Continuity Lease Test Alert",
      });
      if (res.status) renderStatus(res.status);
      if (res.ok && res.result?.lease && contDismissIdInput && !customId) {
        contDismissIdInput.value = res.result.lease.notificationId;
      }
      if (contDismissFeedback) {
        contDismissFeedback.textContent = res.ok
          ? `Leased ${res.result?.lease?.notificationId ?? "alert"} exclusively to ${res.result?.lease?.targetEndpoint ?? "desktop"}.`
          : (res.error ?? "Failed to issue test lease.");
      }
    } catch (err: unknown) {
      if (contDismissFeedback) {
        contDismissFeedback.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  });

  contDismissBtn?.addEventListener("click", async () => {
    const notifId = contDismissIdInput?.value.trim() ?? "";
    const byEp = (contDismissEpSelect?.value ?? "watch") as ContinuityEndpoint;
    if (!notifId) {
      if (contDismissFeedback) {
        contDismissFeedback.textContent = "Enter or dispatch a notification ID first.";
      }
      return;
    }
    try {
      const res = await api.dismissNotification({ notificationId: notifId, byEndpoint: byEp });
      if (res.status) renderStatus(res.status);
      if (contDismissFeedback) {
        contDismissFeedback.textContent = res.ok
          ? `Dismissed ${notifId} from ${byEp} (revocation broadcast to ${res.result?.targetEndpoints.join(", ") ?? "other endpoints"}).`
          : (res.error ?? "Dismiss failed.");
      }
    } catch (err: unknown) {
      if (contDismissFeedback) {
        contDismissFeedback.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  });

  reachyEstopBtn?.addEventListener("click", async () => {
    try {
      const res = await api.reachyEstop("settings_ui_physical_estop");
      if (res.status) renderStatus(res.status);
      if (reachyActionFeedback) {
        reachyActionFeedback.textContent = res.ok
          ? `Physical E-STOP latched in ${(res.result?.tEstopMs ?? 0).toFixed(2)} ms (motors halted).`
          : (res.error ?? "E-Stop failed.");
      }
    } catch (err: unknown) {
      if (reachyActionFeedback) {
        reachyActionFeedback.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  });

  reachyConnectBtn?.addEventListener("click", async () => {
    const transport = (reachyTransportSelect?.value ?? "offline_sim") as ReachyMiniTransportKind;
    const rawEndpoint = reachyEndpointInput?.value.trim() ?? "";
    try {
      const res = await api.reachyConnect({
        transport,
        ...(transport === "usb_serial" ? { devicePath: rawEndpoint } : {}),
        ...(transport === "pinned_mtls_lan" ? { host: rawEndpoint, port: 8443 } : {}),
      });
      if (res.status) renderStatus(res.status);
      if (reachyActionFeedback) {
        reachyActionFeedback.textContent = res.ok
          ? `Connected Reachy Mini via ${transport}.`
          : (res.error ?? "Connect refused.");
      }
    } catch (err: unknown) {
      if (reachyActionFeedback) {
        reachyActionFeedback.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  });

  reachyDisconnectBtn?.addEventListener("click", async () => {
    try {
      const res = await api.reachyDisconnect();
      if (res.status) renderStatus(res.status);
      if (reachyActionFeedback) {
        reachyActionFeedback.textContent = res.ok
          ? "Disconnected Reachy Mini."
          : (res.error ?? "Disconnect failed.");
      }
    } catch (err: unknown) {
      if (reachyActionFeedback) {
        reachyActionFeedback.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  });

  reachyResetLatchBtn?.addEventListener("click", async () => {
    try {
      const res = await api.reachyResetSafetyLatch({
        physicalResetConfirmed: true,
        captainResetConfirmed: true,
        releaseEstopPin: true,
        restoreHeartbeatNow: true,
      });
      if (res.status) renderStatus(res.status);
      if (reachyActionFeedback) {
        reachyActionFeedback.textContent = res.ok
          ? "Safety latch reset after Captain + physical confirmation."
          : (res.error ?? "Reset refused.");
      }
    } catch (err: unknown) {
      if (reachyActionFeedback) {
        reachyActionFeedback.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  });

  reachyApplyLimitsBtn?.addEventListener("click", async () => {
    const maxTorqueRatio = Number(reachyMaxTorqueInput?.value ?? "0.65");
    const maxJointVelDegPerSec = Number(reachyMaxJointVelInput?.value ?? "90");
    try {
      const res = await api.reachySetLimits({
        ...(Number.isFinite(maxTorqueRatio) ? { maxTorqueRatio } : {}),
        ...(Number.isFinite(maxJointVelDegPerSec) ? { maxJointVelDegPerSec } : {}),
      });
      if (res.status) renderStatus(res.status);
      if (reachyActionFeedback) {
        reachyActionFeedback.textContent = res.ok
          ? `Clamps updated (torque <= ${res.result?.limits.maxTorqueRatio.toFixed(2)}, joint vel <= ${res.result?.limits.maxJointVelDegPerSec} deg/s).`
          : (res.error ?? "Failed to update clamps.");
      }
    } catch (err: unknown) {
      if (reachyActionFeedback) {
        reachyActionFeedback.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  });

  reachyApplyPoseBtn?.addEventListener("click", async () => {
    const pitchDeg = Number(reachyPosePitchInput?.value ?? "0");
    const yawDeg = Number(reachyPoseYawInput?.value ?? "0");
    try {
      const res = await api.reachySetPose({
        pose: {
          ...(Number.isFinite(pitchDeg) ? { pitchDeg } : {}),
          ...(Number.isFinite(yawDeg) ? { yawDeg } : {}),
        },
        reason: "settings_ui_bounded_pose",
      });
      if (res.status) renderStatus(res.status);
      if (reachyActionFeedback) {
        reachyActionFeedback.textContent = res.ok
          ? `Moved Reachy Mini to pitch=${res.result?.pose.pitchDeg.toFixed(1)}°, yaw=${res.result?.pose.yawDeg.toFixed(1)}°.`
          : (res.error ?? "Pose refused.");
      }
    } catch (err: unknown) {
      if (reachyActionFeedback) {
        reachyActionFeedback.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  });

  reachyGazeToggle?.addEventListener("change", async () => {
    const want = reachyGazeToggle.checked;
    try {
      const res = await api.reachySetGazeFollow({ enabled: want });
      if (res.status) renderStatus(res.status);
      if (!res.ok) {
        reachyGazeToggle.checked = !want;
      }
      if (reachyActionFeedback) {
        reachyActionFeedback.textContent = res.ok
          ? `Gaze-follow ${want ? "enabled" : "disabled"}.`
          : (res.error ?? "Gaze-follow change refused.");
      }
    } catch (err: unknown) {
      reachyGazeToggle.checked = !want;
      if (reachyActionFeedback) {
        reachyActionFeedback.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  });

  if (options.autoLoad !== false) {
    void refresh();
  }

  return { refresh };
}
