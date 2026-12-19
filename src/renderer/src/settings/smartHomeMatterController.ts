import type { SettingsBridge } from "../../../shared/settings.ts";
import type {
  Matter14AuditEntry,
  MatterCapabilityScope,
  MatterControllerStatusSnapshot,
} from "../../../core/matter14Local.ts";

/**
 * Controller for the Settings *Smart Home (Matter 1.4 + Experimental 1.5.1 Cameras)* panel.
 * Uses direct `doc.getElementById(...)` lookups and pure DOM node creation.
 */

export interface SmartHomeMatterPanelHandle {
  refresh(): Promise<void>;
}

export function mountSmartHomeMatterPanel(
  bridge: Pick<SettingsBridge, "smartHomeMatter">,
  options: { doc?: Document; autoLoad?: boolean } = {},
): SmartHomeMatterPanelHandle | null {
  const doc = options.doc ?? document;
  const root = doc.getElementById("smart-home-matter-root");
  if (!root || !bridge.smartHomeMatter) return null;

  const api = bridge.smartHomeMatter;
  const refreshBtn = doc.getElementById("matter-refresh-btn") as HTMLButtonElement | null;
  const runtimeBadge = doc.getElementById("matter-runtime-badge");
  const statusLine = doc.getElementById("matter-status-line");
  const pairingCodeEl = doc.getElementById("matter-pairing-code") as HTMLInputElement | null;
  const deviceNameEl = doc.getElementById("matter-device-name") as HTMLInputElement | null;
  const deviceHostEl = doc.getElementById("matter-device-host") as HTMLInputElement | null;
  const devicePortEl = doc.getElementById("matter-device-port") as HTMLInputElement | null;
  const deviceScopeEl = doc.getElementById("matter-device-scope") as HTMLSelectElement | null;
  const commissionBtn = doc.getElementById("matter-commission-btn") as HTMLButtonElement | null;
  const commissionFeedback = doc.getElementById("matter-commission-feedback");
  const devicesListEl = doc.getElementById("matter-devices-list");
  const expCamerasToggle = doc.getElementById(
    "matter-experimental-cameras",
  ) as HTMLInputElement | null;
  const camerasStatusEl = doc.getElementById("matter-cameras-status");
  const auditListEl = doc.getElementById("matter-audit-log-list");

  const renderState = (
    status: MatterControllerStatusSnapshot,
    auditLog: readonly Matter14AuditEntry[],
  ): void => {
    if (runtimeBadge) {
      runtimeBadge.className = status.runtimeInitialized
        ? "mcp-badge mcp-badge-ok"
        : "mcp-badge mcp-badge-off";
      runtimeBadge.textContent = status.runtimeInitialized
        ? `Matter ${status.matterSpecVersion} Live (${status.runtimeLibrary})`
        : `Matter ${status.matterSpecVersion} Idle (Lazy)`;
    }
    if (statusLine) {
      statusLine.textContent =
        `${status.pairedDeviceCount} paired device(s) · ` +
        `${status.auditCount} audit entry(ies) · ` +
        `Experimental cameras: ${status.experimentalMatterCameras ? "Enabled (RAM-only)" : "Off (default)"}`;
    }
    if (expCamerasToggle) {
      expCamerasToggle.checked = status.experimentalMatterCameras;
    }
    if (camerasStatusEl) {
      camerasStatusEl.textContent = status.experimentalMatterCameras
        ? "Enabled (experimental, strictly RAM-only P2P WebRTC signaling — zero disk writes; physical Matter 1.5.1 camera hardware unverified)."
        : "Off by default. Frames stay strictly RAM-only (zero disk writes). Physical Matter 1.5.1 camera hardware is not yet proven in lab.";
    }

    if (devicesListEl) {
      if (status.devices.length === 0) {
        const empty = doc.createElement("p");
        empty.className = "why";
        empty.textContent = "No Matter 1.4 devices commissioned yet.";
        devicesListEl.replaceChildren(empty);
      } else {
        devicesListEl.replaceChildren(
          ...status.devices.map((dev) => {
            const card = doc.createElement("div");
            card.className = "mcp-card";
            card.dataset["matterNodeId"] = dev.nodeId;

            const head = doc.createElement("div");
            head.className = "mcp-head";
            const title = doc.createElement("strong");
            title.textContent = `${dev.name} (${dev.nodeId})`;
            const badge = doc.createElement("span");
            badge.className = "mcp-badge mcp-badge-ok";
            badge.textContent = `${dev.host}:${dev.port}`;
            head.append(title, badge);

            const meta = doc.createElement("p");
            meta.className = "why";
            meta.textContent =
              `Clusters: ${dev.clusters.map((c) => c.name).join(", ") || "none"} · ` +
              `Scopes: ${(dev.capabilityScopes ?? ["read"]).join(", ")}` +
              (dev.roomId ? ` · Room: ${dev.roomId}` : "");

            const actions = doc.createElement("div");
            actions.className = "backup-actions";

            const readBtn = doc.createElement("button");
            readBtn.type = "button";
            readBtn.className = "quiet";
            readBtn.textContent = "Read State";
            readBtn.addEventListener("click", () => {
              const targetCluster = dev.clusters[0]?.name ?? "OnOff";
              readBtn.disabled = true;
              void api
                .readCluster({ nodeId: dev.nodeId, cluster: targetCluster })
                .then((res) => {
                  if (res.status) renderState(res.status, res.auditLog ?? auditLog);
                  if (statusLine) {
                    statusLine.textContent = res.ok
                      ? `Read ${dev.nodeId}.${targetCluster}: ${JSON.stringify(res.result?.attributes ?? {})}`
                      : `Read failed: ${res.error ?? "unknown error"}`;
                  }
                })
                .catch((err: unknown) => {
                  if (statusLine) {
                    statusLine.textContent = `Read failed: ${err instanceof Error ? err.message : String(err)}`;
                  }
                })
                .finally(() => {
                  readBtn.disabled = false;
                });
            });

            const toggleBtn = doc.createElement("button");
            toggleBtn.type = "button";
            toggleBtn.className = "quiet";
            toggleBtn.textContent = "Toggle On/Off";
            toggleBtn.addEventListener("click", () => {
              toggleBtn.disabled = true;
              void api
                .invokeCommand({
                  nodeId: dev.nodeId,
                  cluster: "OnOff",
                  command: "toggle",
                  captainConfirmed: true,
                })
                .then((res) => {
                  if (res.status) renderState(res.status, res.auditLog ?? auditLog);
                  if (statusLine) {
                    statusLine.textContent = res.ok
                      ? `Toggled ${dev.name} (${dev.nodeId}).`
                      : `Toggle refused: ${res.error ?? "unknown error"}`;
                  }
                })
                .catch((err: unknown) => {
                  if (statusLine) {
                    statusLine.textContent = `Toggle failed: ${err instanceof Error ? err.message : String(err)}`;
                  }
                })
                .finally(() => {
                  toggleBtn.disabled = false;
                });
            });

            const removeBtn = doc.createElement("button");
            removeBtn.type = "button";
            removeBtn.className = "danger";
            removeBtn.textContent = "Remove";
            removeBtn.addEventListener("click", () => {
              removeBtn.disabled = true;
              void api
                .removeDevice(dev.nodeId)
                .then((res) => {
                  if (res.status) renderState(res.status, res.auditLog ?? auditLog);
                  if (statusLine) {
                    statusLine.textContent = res.ok
                      ? `Removed Matter device ${dev.nodeId}.`
                      : `Remove failed: ${res.error ?? "unknown error"}`;
                  }
                })
                .catch((err: unknown) => {
                  if (statusLine) {
                    statusLine.textContent = `Remove failed: ${err instanceof Error ? err.message : String(err)}`;
                  }
                })
                .finally(() => {
                  removeBtn.disabled = false;
                });
            });

            actions.append(readBtn, toggleBtn, removeBtn);
            card.append(head, meta, actions);
            return card;
          }),
        );
      }
    }

    if (auditListEl) {
      if (auditLog.length === 0) {
        const empty = doc.createElement("p");
        empty.className = "why";
        empty.textContent = "No Matter actions recorded yet.";
        auditListEl.replaceChildren(empty);
      } else {
        auditListEl.replaceChildren(
          ...auditLog
            .slice(-10)
            .reverse()
            .map((entry) => {
              const row = doc.createElement("div");
              row.className = "mcp-card";
              const head = doc.createElement("strong");
              head.textContent = `${entry.operation} · ${entry.nodeId} · ${entry.allowed ? "allowed" : "blocked"}`;
              const detail = doc.createElement("p");
              detail.className = "why";
              detail.textContent =
                `${new Date(entry.timestampMs).toISOString()}` +
                (entry.cluster ? ` · Cluster: ${entry.cluster}` : "") +
                (entry.command ? ` · Cmd: ${entry.command}` : "") +
                (entry.reason ? ` · ${entry.reason}` : "");
              row.append(head, detail);
              return row;
            }),
        );
      }
    }
  };

  const refresh = async (): Promise<void> => {
    try {
      const snap = await api.status();
      renderState(snap.status, snap.auditLog);
    } catch (err: unknown) {
      if (statusLine) {
        statusLine.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  };

  refreshBtn?.addEventListener("click", () => {
    void refresh();
  });

  commissionBtn?.addEventListener("click", async () => {
    const pairingCode = pairingCodeEl?.value.trim() ?? "";
    const name = deviceNameEl?.value.trim() || "Matter Device";
    const host = deviceHostEl?.value.trim() ?? "";
    const portNum = Number(devicePortEl?.value ?? "5540");
    const rawScopes = (deviceScopeEl?.value ?? "read,actuate").split(",");
    const capabilityScopes = rawScopes.filter(
      (s): s is MatterCapabilityScope => s === "read" || s === "actuate",
    );
    if (!pairingCode) {
      if (commissionFeedback) {
        commissionFeedback.textContent = "Enter an 11/21-digit manual code or MT: QR code.";
      }
      return;
    }
    if (commissionFeedback) commissionFeedback.textContent = "Commissioning over PASE/CASE...";
    commissionBtn.disabled = true;
    try {
      const res = await api.commissionWithCode({
        pairingCode,
        name,
        ...(host ? { host } : {}),
        ...(Number.isFinite(portNum) && portNum > 0 ? { port: Math.trunc(portNum) } : {}),
        capabilityScopes,
      });
      if (res.ok) {
        if (commissionFeedback) {
          commissionFeedback.textContent = `Commissioned ${res.result?.name ?? name}.`;
        }
        if (pairingCodeEl) pairingCodeEl.value = "";
      } else if (commissionFeedback) {
        commissionFeedback.textContent = res.error ?? "Commissioning failed.";
      }
      if (res.status) {
        renderState(res.status, res.auditLog ?? []);
      }
    } catch (err: unknown) {
      if (commissionFeedback) {
        commissionFeedback.textContent = `Commissioning failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    } finally {
      commissionBtn.disabled = false;
    }
  });

  expCamerasToggle?.addEventListener("change", async () => {
    const want = expCamerasToggle.checked;
    expCamerasToggle.disabled = true;
    try {
      const res = await api.setExperimentalCameras({
        enabled: want,
        captainOptIn: want,
      });
      if (!res.ok) {
        expCamerasToggle.checked = !want;
        if (statusLine) {
          statusLine.textContent = res.error ?? "Could not update Matter camera setting.";
        }
      }
      if (res.status) {
        renderState(res.status, res.auditLog ?? []);
      } else {
        await refresh();
      }
    } catch (err: unknown) {
      expCamerasToggle.checked = !want;
      if (statusLine) {
        statusLine.textContent = err instanceof Error ? err.message : String(err);
      }
    } finally {
      expCamerasToggle.disabled = false;
    }
  });

  if (options.autoLoad !== false) {
    void refresh();
  }

  return { refresh };
}
