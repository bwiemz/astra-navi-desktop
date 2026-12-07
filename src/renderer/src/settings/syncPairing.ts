import type {
  SettingsPatch,
  SettingsView,
  SyncPendingIncomingView,
  SyncPendingOutgoingView,
  SyncSettingsSummaryView,
} from "../../../shared/settings.ts";
import { bridge, element, ipcErrorText, redrawFromSaved, stamp, stamped } from "./dom.ts";

let currentSync: SyncSettingsSummaryView | null = null;
let currentPendingIncoming: SyncPendingIncomingView | null = null;
let currentPendingOutgoing: SyncPendingOutgoingView | null = null;
let currentActiveCodeText = "";

function setInlineStatus(id: string, message: string, failed = false): void {
  const el = element(id);
  el.textContent = message;
  el.classList.toggle("failed", failed);
}

function formatClockTime(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function formatTimestamp(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function parsePort(raw: string): number | null {
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < 0 || n > 65535) return null;
  return n;
}

function formatSyncListenerStatus(sync: SyncSettingsSummaryView): string {
  if (sync.listenerError) return `Error: ${sync.listenerError}`;
  if (sync.listenerRunning && sync.listenerUrl) {
    return `Running (${sync.listenerUrl})${sync.listenerLanOptIn ? " · LAN opt-in on" : " · loopback only"}`;
  }
  if (sync.listenerEnabled) return "Enabled (not running)";
  return "Off by default";
}

function renderPeersList(
  sync: SyncSettingsSummaryView,
  onView: (fresh: SettingsView) => void,
): void {
  const list = element("sync-peers-list");
  const peers = sync.peers ?? [];
  if (peers.length === 0) {
    const empty = document.createElement("li");
    const msg = document.createElement("span");
    msg.className = "why";
    msg.textContent = "No paired devices yet.";
    empty.append(msg);
    list.replaceChildren(empty);
    return;
  }

  list.replaceChildren(
    ...peers.map((peer) => {
      const item = document.createElement("li");
      item.dataset["syncPeer"] = peer.nodeId;

      const head = document.createElement("div");
      head.className = "mcp-head";

      const titleWrap = document.createElement("div");
      titleWrap.className = "backup-actions";

      const title = document.createElement("strong");
      title.textContent = peer.label === peer.nodeId ? peer.nodeId : `${peer.label} (${peer.nodeId})`;
      titleWrap.append(title);

      const fpBadge = document.createElement("span");
      fpBadge.className = "mcp-badge mcp-badge-ok sync-fingerprint";
      fpBadge.textContent = `fp ${peer.fingerprint}`;
      titleWrap.append(fpBadge);

      const actions = document.createElement("div");
      actions.className = "machine-actions";
      const unpairBtn = document.createElement("button");
      unpairBtn.type = "button";
      unpairBtn.className = "danger";
      unpairBtn.textContent = "Unpair";
      unpairBtn.addEventListener("click", () => {
        unpairBtn.disabled = true;
        setInlineStatus("sync-action-status", "");
        void bridge
          .syncUnpairPeer(peer.nodeId)
          .then((res) => {
            if (res.ok) {
              onView(res.view);
              setInlineStatus("sync-action-status", `Unpaired ${peer.label} (${peer.nodeId}).`);
              stamp("Device unpaired");
            } else {
              setInlineStatus("sync-action-status", res.error, true);
              stamp("Could not unpair device", true);
            }
          })
          .catch((error: unknown) => {
            const msg = ipcErrorText(error, "Could not unpair device.");
            setInlineStatus("sync-action-status", msg, true);
            stamp(msg, true);
          })
          .finally(() => {
            unpairBtn.disabled = false;
          });
      });
      actions.append(unpairBtn);

      head.append(titleWrap, actions);

      const detail = document.createElement("span");
      detail.className = "why";
      const where = peer.endpoint ? peer.endpoint : "inbound only (dials this device)";
      const pairedWhen = peer.pairedAt ? `paired ${formatTimestamp(peer.pairedAt)}` : "paired";
      const syncedWhen = peer.lastSyncedAt
        ? `last synced ${formatTimestamp(peer.lastSyncedAt)}`
        : "not synced yet";
      detail.textContent = `${where} · ${pairedWhen} · ${syncedWhen}`;

      item.append(head, detail);
      return item;
    }),
  );
}

export function renderSyncStatus(
  sync: SyncSettingsSummaryView,
  onView: (fresh: SettingsView) => void,
): void {
  currentSync = sync;
  currentPendingIncoming = sync.pendingIncoming ?? null;
  currentPendingOutgoing = sync.pendingOutgoing ?? null;

  const listenerState = sync.listenerRunning
    ? `listener ${sync.listenerUrl ?? "on"}`
    : sync.listenerEnabled
      ? "listener enabled (stopped)"
      : "/sync listener off by default";
  const initLabel = sync.initialized
    ? `Active (${sync.nodeId ?? "local"})`
    : "Lazy (not initialized)";
  const lastSyncPart = sync.lastSyncAt ? ` · last synced ${formatTimestamp(sync.lastSyncAt)}` : "";
  element("sync-summary-status").textContent =
    `${initLabel} · ${sync.pairedPeers} paired peer(s) · ${sync.recordCount} record(s) · ${listenerState}${lastSyncPart}`;

  const identityRow = element("sync-local-identity-row");
  const hasIdentity = Boolean(sync.initialized && sync.nodeId);
  identityRow.hidden = !hasIdentity;
  element("sync-local-node-id").textContent = sync.nodeId ?? "";
  element("sync-local-fingerprint").textContent = sync.fingerprint ?? "";

  element<HTMLInputElement>("sync-listener-enabled").checked = sync.listenerEnabled;
  element<HTMLInputElement>("sync-listener-lan").checked = Boolean(sync.listenerLanOptIn);
  const hostInput = element<HTMLInputElement>("sync-listener-host");
  if (document.activeElement !== hostInput) hostInput.value = sync.listenerHost ?? "127.0.0.1";
  const portInput = element<HTMLInputElement>("sync-listener-port");
  if (document.activeElement !== portInput) portInput.value = String(sync.listenerPort ?? 47825);
  const listenerStatus = element("sync-listener-status");
  listenerStatus.textContent = formatSyncListenerStatus(sync);
  listenerStatus.classList.toggle("failed", Boolean(sync.listenerError));

  element<HTMLButtonElement>("sync-run-now-btn").disabled = sync.pairedPeers === 0;

  // Active one-time pairing code (Host / Device A)
  const codeBanner = element("sync-pair-code-banner");
  const activeCode = sync.activeCode ?? null;
  codeBanner.hidden = activeCode === null;
  if (activeCode) {
    element("sync-pair-code-value").textContent = activeCode.code;
    element("sync-pair-code-endpoint").textContent = activeCode.endpoint;
    element("sync-pair-code-fingerprint").textContent = activeCode.fingerprint;
    element("sync-pair-code-expires").textContent =
      `One-time code · expires at ${formatClockTime(activeCode.expiresAt)} (5 min window)`;
    const attemptsEl = element("sync-pair-code-attempts");
    if (activeCode.failedAttempts > 0) {
      const lockNote =
        activeCode.lockedOutSources > 0
          ? ` · ${activeCode.lockedOutSources} address(es) locked out after 5 wrong guesses`
          : "";
      attemptsEl.textContent = `${activeCode.failedAttempts} wrong code attempt(s)${lockNote}.`;
      attemptsEl.hidden = false;
      attemptsEl.classList.add("failed");
    } else {
      attemptsEl.textContent = "";
      attemptsEl.hidden = true;
      attemptsEl.classList.remove("failed");
    }
    currentActiveCodeText = `Endpoint: ${activeCode.endpoint}\nCode: ${activeCode.code}\nFingerprint: ${activeCode.fingerprint}`;
  } else {
    element("sync-pair-code-value").textContent = "";
    element("sync-pair-code-endpoint").textContent = "";
    element("sync-pair-code-fingerprint").textContent = "";
    element("sync-pair-code-expires").textContent = "";
    element("sync-pair-code-attempts").textContent = "";
    element("sync-pair-code-attempts").hidden = true;
    currentActiveCodeText = "";
    const actionStatusText = element("sync-action-status").textContent ?? "";
    if (actionStatusText.startsWith("Pairing code active (")) {
      setInlineStatus(
        "sync-action-status",
        currentPendingIncoming
          ? "Incoming device requested pairing — compare fingerprints below."
          : "",
      );
    }
  }

  // Pending incoming peer confirmation (Host / Device A)
  const incomingBanner = element("sync-pending-incoming-banner");
  incomingBanner.hidden = currentPendingIncoming === null;
  if (currentPendingIncoming) {
    element("sync-incoming-peer").textContent =
      currentPendingIncoming.label === currentPendingIncoming.nodeId
        ? currentPendingIncoming.nodeId
        : `${currentPendingIncoming.label} (${currentPendingIncoming.nodeId})`;
    element("sync-incoming-fingerprint").textContent = currentPendingIncoming.fingerprint;
    element("sync-incoming-note").textContent =
      currentPendingIncoming.localApproval === "approved"
        ? "Confirmed on this device — waiting for the other device to confirm."
        : currentPendingIncoming.joinerConfirmed
          ? "The other device has confirmed. Verify its key fingerprint matches its screen, then confirm or reject."
          : "Verify this key fingerprint matches the other device before confirming.";
    element<HTMLButtonElement>("sync-incoming-confirm-btn").disabled =
      currentPendingIncoming.localApproval === "approved";
  } else {
    element("sync-incoming-peer").textContent = "";
    element("sync-incoming-fingerprint").textContent = "";
    element("sync-incoming-note").textContent = "";
    element<HTMLButtonElement>("sync-incoming-confirm-btn").disabled = false;
    const actionStatusText = element("sync-action-status").textContent ?? "";
    if (actionStatusText.startsWith("Confirmed on this device")) {
      setInlineStatus("sync-action-status", sync.pairedPeers > 0 ? "Pairing complete." : "");
    }
  }

  // Pending outgoing peer confirmation (Joiner / Device B)
  const outgoingBanner = element("sync-pending-outgoing-banner");
  outgoingBanner.hidden = currentPendingOutgoing === null;
  if (currentPendingOutgoing) {
    element("sync-outgoing-peer").textContent =
      currentPendingOutgoing.label === currentPendingOutgoing.nodeId
        ? currentPendingOutgoing.nodeId
        : `${currentPendingOutgoing.label} (${currentPendingOutgoing.nodeId})`;
    element("sync-outgoing-endpoint").textContent = currentPendingOutgoing.endpoint;
    element("sync-outgoing-fingerprint").textContent = currentPendingOutgoing.fingerprint;
  } else {
    element("sync-outgoing-peer").textContent = "";
    element("sync-outgoing-endpoint").textContent = "";
    element("sync-outgoing-fingerprint").textContent = "";
  }

  renderPeersList(sync, onView);
}

export function showSyncPairing(
  view: SettingsView,
  onView: (fresh: SettingsView) => void,
): void {
  if (!view.sync) return;
  renderSyncStatus(view.sync, onView);
}

export function wireSyncPairing(
  onView: (fresh: SettingsView) => void,
  save: (patch: SettingsPatch) => Promise<boolean>,
): void {
  const saveListenerPatch = async (
    patch: NonNullable<NonNullable<SettingsPatch["listeners"]>["sync"]>,
  ): Promise<void> => {
    setInlineStatus("sync-action-status", "");
    const ok = await save({ listeners: { sync: patch } });
    if (!ok) {
      setInlineStatus("sync-action-status", stamped() || "Could not update /sync listener.", true);
    }
  };

  element<HTMLInputElement>("sync-listener-enabled").addEventListener("change", (ev) => {
    const enabled = (ev.currentTarget as HTMLInputElement).checked;
    void saveListenerPatch({ enabled });
  });
  element<HTMLInputElement>("sync-listener-lan").addEventListener("change", (ev) => {
    const lanOptIn = (ev.currentTarget as HTMLInputElement).checked;
    void saveListenerPatch({ lanOptIn });
  });
  element<HTMLInputElement>("sync-listener-host").addEventListener("change", (ev) => {
    const host = (ev.currentTarget as HTMLInputElement).value.trim();
    void saveListenerPatch({ host });
  });
  element<HTMLInputElement>("sync-listener-port").addEventListener("change", (ev) => {
    const port = parsePort((ev.currentTarget as HTMLInputElement).value);
    if (port === null) {
      const msg = "Port must be an integer between 0 and 65535.";
      setInlineStatus("sync-action-status", msg, true);
      stamp(msg, true);
      redrawFromSaved(onView);
      return;
    }
    void saveListenerPatch({ port });
  });

  const beginBtn = element<HTMLButtonElement>("sync-pair-begin-btn");
  beginBtn.addEventListener("click", () => {
    beginBtn.disabled = true;
    setInlineStatus("sync-action-status", "");
    void bridge
      .syncPairBegin()
      .then((res) => {
        if (res.ok) {
          onView(res.view);
          setInlineStatus(
            "sync-action-status",
            `Pairing code active (${res.info.code}). Enter it on the other device and compare fingerprints.`,
          );
          stamp("Pairing code ready");
        } else {
          setInlineStatus("sync-action-status", res.error, true);
          stamp("Could not generate pairing code", true);
        }
      })
      .catch((error: unknown) => {
        const msg = ipcErrorText(error, "Could not generate pairing code.");
        setInlineStatus("sync-action-status", msg, true);
        stamp(msg, true);
      })
      .finally(() => {
        beginBtn.disabled = false;
      });
  });

  const refreshBtn = element<HTMLButtonElement>("sync-pair-refresh-btn");
  refreshBtn.addEventListener("click", () => {
    refreshBtn.disabled = true;
    void bridge
      .syncStatus()
      .then((status) => {
        renderSyncStatus(status, onView);
        stamp("Sync status refreshed");
      })
      .catch((error: unknown) => {
        const msg = ipcErrorText(error, "Could not refresh sync status.");
        setInlineStatus("sync-action-status", msg, true);
        stamp(msg, true);
      })
      .finally(() => {
        refreshBtn.disabled = false;
      });
  });

  const syncNowBtn = element<HTMLButtonElement>("sync-run-now-btn");
  syncNowBtn.addEventListener("click", () => {
    syncNowBtn.disabled = true;
    setInlineStatus("sync-action-status", "Syncing with paired devices…");
    void bridge
      .syncRunNow()
      .then((res) => {
        if (!res.ok) {
          setInlineStatus("sync-action-status", res.error, true);
          stamp("Sync failed", true);
          return;
        }
        onView(res.view);
        const r = res.result;
        if (r.errors.length > 0) {
          setInlineStatus(
            "sync-action-status",
            `Synced ${r.syncedPeers} peer(s) with errors: ${r.errors.join("; ")}`,
            true,
          );
          stamp("Sync finished with errors", true);
        } else if (
          r.syncedPeers === 0 &&
          (res.view.sync?.pairedPeers ?? currentSync?.pairedPeers ?? 0) > 0
        ) {
          setInlineStatus(
            "sync-action-status",
            `Exported ${r.exported} note(s). Paired devices without a /sync listener sync by dialing this device.`,
          );
          stamp("Local changes exported");
        } else {
          setInlineStatus(
            "sync-action-status",
            `Synced with ${r.syncedPeers} peer(s) · exported ${r.exported} note(s), applied ${r.memoryApplied} remote change(s).`,
          );
          stamp("Sync complete");
        }
      })
      .catch((error: unknown) => {
        const msg = ipcErrorText(error, "Sync failed.");
        setInlineStatus("sync-action-status", msg, true);
        stamp(msg, true);
      })
      .finally(() => {
        syncNowBtn.disabled = (currentSync?.pairedPeers ?? 0) === 0;
      });
  });

  element<HTMLButtonElement>("sync-pair-code-copy").addEventListener("click", () => {
    if (!currentActiveCodeText) return;
    void navigator.clipboard
      ?.writeText(currentActiveCodeText)
      .then(() => stamp("Copied pairing code & URL"))
      .catch(() => stamp("Select and copy the pairing code above", true));
  });

  const cancelCodeBtn = element<HTMLButtonElement>("sync-pair-cancel-btn");
  cancelCodeBtn.addEventListener("click", () => {
    cancelCodeBtn.disabled = true;
    void bridge
      .syncPairCancel()
      .then((res) => {
        if (res.ok) {
          onView(res.view);
          setInlineStatus("sync-action-status", "Pairing code cancelled.");
          stamp("Pairing cancelled");
        } else {
          setInlineStatus("sync-action-status", res.error, true);
          stamp("Could not cancel pairing", true);
        }
      })
      .catch((error: unknown) => {
        const msg = ipcErrorText(error, "Could not cancel pairing.");
        setInlineStatus("sync-action-status", msg, true);
      })
      .finally(() => {
        cancelCodeBtn.disabled = false;
      });
  });

  const confirmIncomingBtn = element<HTMLButtonElement>("sync-incoming-confirm-btn");
  confirmIncomingBtn.addEventListener("click", () => {
    const pending = currentPendingIncoming;
    if (!pending) return;
    confirmIncomingBtn.disabled = true;
    setInlineStatus("sync-action-status", "Confirming pairing…");
    void bridge
      .syncPairConfirmIncoming({ nodeId: pending.nodeId })
      .then((res) => {
        if (!res.ok) {
          setInlineStatus("sync-action-status", res.error, true);
          stamp("Could not confirm pairing", true);
          return;
        }
        onView(res.view);
        if (res.status === "paired" && res.peer) {
          setInlineStatus(
            "sync-action-status",
            `Paired with ${res.peer.label} (${res.peer.nodeId}, fp ${res.peer.fingerprint}).`,
          );
          stamp("Device paired");
        } else {
          setInlineStatus(
            "sync-action-status",
            "Confirmed on this device — waiting for the other device to confirm.",
          );
          stamp("Confirmed on this device");
        }
      })
      .catch((error: unknown) => {
        const msg = ipcErrorText(error, "Could not confirm pairing.");
        setInlineStatus("sync-action-status", msg, true);
        stamp(msg, true);
      })
      .finally(() => {
        confirmIncomingBtn.disabled = currentPendingIncoming?.localApproval === "approved";
      });
  });

  const rejectIncomingBtn = element<HTMLButtonElement>("sync-incoming-reject-btn");
  rejectIncomingBtn.addEventListener("click", () => {
    const pending = currentPendingIncoming;
    rejectIncomingBtn.disabled = true;
    void bridge
      .syncPairRejectIncoming(pending ? { nodeId: pending.nodeId } : {})
      .then((res) => {
        if (res.ok) {
          onView(res.view);
          setInlineStatus("sync-action-status", "Rejected incoming pairing request; nothing was paired.");
          stamp("Pairing rejected");
        } else {
          setInlineStatus("sync-action-status", res.error, true);
          stamp("Could not reject pairing", true);
        }
      })
      .catch((error: unknown) => {
        const msg = ipcErrorText(error, "Could not reject pairing.");
        setInlineStatus("sync-action-status", msg, true);
      })
      .finally(() => {
        rejectIncomingBtn.disabled = false;
      });
  });

  const joinForm = element<HTMLFormElement>("sync-pair-join-form");
  joinForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const endpointInput = element<HTMLInputElement>("sync-join-endpoint");
    const codeInput = element<HTMLInputElement>("sync-join-code");
    const labelInput = element<HTMLInputElement>("sync-join-label");
    const submitBtn = element<HTMLButtonElement>("sync-join-submit-btn");
    const endpoint = endpointInput.value.trim();
    const code = codeInput.value.trim();
    const label = labelInput.value.trim();
    if (!endpoint || !code) {
      setInlineStatus(
        "sync-join-status",
        "Enter the other device's /sync URL and 12-character pairing code.",
        true,
      );
      return;
    }
    submitBtn.disabled = true;
    setInlineStatus("sync-join-status", "Checking code and verifying peer identity…");
    void bridge
      .syncPairJoinStart({ endpoint, code, ...(label ? { label } : {}) })
      .then((res) => {
        if (!res.ok) {
          setInlineStatus("sync-join-status", res.error, true);
          stamp("Could not connect to peer", true);
          return;
        }
        codeInput.value = "";
        onView(res.view);
        setInlineStatus(
          "sync-join-status",
          `Peer answered (${res.pending.nodeId}). Verify its key fingerprint below before confirming.`,
        );
        stamp("Verify peer fingerprint");
      })
      .catch((error: unknown) => {
        const msg = ipcErrorText(error, "Could not connect to peer.");
        setInlineStatus("sync-join-status", msg, true);
        stamp(msg, true);
      })
      .finally(() => {
        submitBtn.disabled = false;
      });
  });

  const confirmOutgoingBtn = element<HTMLButtonElement>("sync-outgoing-confirm-btn");
  confirmOutgoingBtn.addEventListener("click", () => {
    const pending = currentPendingOutgoing;
    if (!pending) return;
    confirmOutgoingBtn.disabled = true;
    setInlineStatus("sync-join-status", "Confirming pairing with peer…");
    void bridge
      .syncPairJoinConfirm({ ticket: pending.ticket })
      .then((res) => {
        if (!res.ok) {
          setInlineStatus("sync-join-status", res.error, true);
          stamp("Pairing was not completed", true);
          redrawFromSaved(onView);
          return;
        }
        element<HTMLInputElement>("sync-join-endpoint").value = "";
        element<HTMLInputElement>("sync-join-label").value = "";
        onView(res.view);
        setInlineStatus(
          "sync-join-status",
          `Paired with ${res.peer.nodeId} (fp ${res.peer.fingerprint}).`,
        );
        stamp("Device paired");
      })
      .catch((error: unknown) => {
        const msg = ipcErrorText(error, "Pairing confirmation failed.");
        setInlineStatus("sync-join-status", msg, true);
        stamp(msg, true);
        redrawFromSaved(onView);
      })
      .finally(() => {
        confirmOutgoingBtn.disabled = false;
      });
  });

  const cancelOutgoingBtn = element<HTMLButtonElement>("sync-outgoing-cancel-btn");
  cancelOutgoingBtn.addEventListener("click", () => {
    const pending = currentPendingOutgoing;
    cancelOutgoingBtn.disabled = true;
    void bridge
      .syncPairJoinCancel(pending ? { ticket: pending.ticket } : {})
      .then((res) => {
        if (res.ok) {
          onView(res.view);
          setInlineStatus("sync-join-status", "Pairing cancelled; nothing was paired.");
          stamp("Pairing cancelled");
        } else {
          setInlineStatus("sync-join-status", res.error, true);
        }
      })
      .catch((error: unknown) => {
        const msg = ipcErrorText(error, "Could not cancel pairing.");
        setInlineStatus("sync-join-status", msg, true);
      })
      .finally(() => {
        cancelOutgoingBtn.disabled = false;
      });
  });

  bridge.onSyncStatus?.((status) => {
    renderSyncStatus(status, onView);
  });
}
