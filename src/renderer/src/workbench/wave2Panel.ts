import type { Wave2Bridge, Wave2Snapshot } from "../../../shared/wave2Control.ts";
import { el } from "./dom.ts";

/**
 * Renders the Wave 2 (`v1.2`) Extensions, Local Vault RAG, and LAN Peer Sync
 * management tab inside `workbench.html` (`#panel-extensions`).
 */
export function renderWorkbenchWave2Panel(
  container: HTMLElement,
  snapshot: Wave2Snapshot,
  ops: {
    wave2: Wave2Bridge;
    setStatus(msg: string): void;
    refresh(): Promise<void>;
  },
): void {
  const wrap = el("div", "stack");

  const previewBanner = el("div", "card stack");
  const bannerTop = el("div", "row-between");
  bannerTop.append(
    el("strong", undefined, "Linux-Only Sandboxed Plugins, Vault RAG & LAN Sync (Live)"),
    el("span", "badge ok", "Plugins Live on Linux"),
  );
  previewBanner.append(
    bannerTop,
    el(
      "p",
      "muted",
      "Approved Ed25519-signed plugins run inside rootless Linux bubblewrap (bwrap) and wire into live chat, daemon RPCs, and CLI (failing closed on macOS/Windows or when bwrap is unavailable). Local Vault RAG feeds Recall & HybridPipeline. Encrypted memory sync works between devices paired with a one-time code in Settings → Memory & sync → Encrypted LAN Sync (or in a terminal with astra sync pair-code / astra sync pair); the inbound /sync listener is opt-in and off by default.",
    ),
  );
  wrap.append(previewBanner);

  // 1. Approved Local Vault RAG Directories
  const vaultCard = el("div", "card stack");
  const vaultHead = el("div", "card-header");
  const vaultTitle = el("div");
  vaultTitle.append(
    el("h2", undefined, "Local Vault & Codebase RAG Folders (M5 Live Integration)"),
    el(
      "p",
      "muted",
      "Wired into Recall, memory.search RPC, and HybridPipeline local-first retrieval: approve and locally index Markdown, code, or PDF folders. Symlink escapes, .env, SSH keys, and broad home directories are always blocked.",
    ),
  );
  const reindexBtn = el("button", undefined, "Reindex All Approved");
  reindexBtn.type = "button";
  reindexBtn.dataset.action = "wave2-vault-reindex";
  reindexBtn.addEventListener("click", async () => {
    reindexBtn.disabled = true;
    try {
      const res = await ops.wave2.reindexVault();
      ops.setStatus(res.message);
      await ops.refresh();
    } catch (err) {
      ops.setStatus(err instanceof Error ? err.message : String(err));
    } finally {
      reindexBtn.disabled = false;
    }
  });
  vaultHead.append(vaultTitle, reindexBtn);
  vaultCard.append(vaultHead);

  if (snapshot.vaultRoots.length === 0) {
    vaultCard.append(el("div", "muted", "No Vault RAG directories approved yet."));
  } else {
    for (const root of snapshot.vaultRoots) {
      const row = el("div", "list-row row-between");
      const info = el("div");
      info.append(
        el("div", "mono", root.path),
        el(
          "div",
          "muted",
          root.valid
            ? `${root.filesIndexed} file(s) · ${root.totalChunks} chunk(s) · ${root.skippedUnsafe} blocked unsafe path(s)`
            : root.error ?? "Invalid vault directory",
        ),
      );
      const right = el("div", "btn-row");
      right.append(el("span", `badge ${root.valid ? "ok" : "critical"}`, root.valid ? "Approved" : "Blocked"));
      const removeBtn = el("button", "btn-danger", "Revoke");
      removeBtn.type = "button";
      removeBtn.addEventListener("click", async () => {
        removeBtn.disabled = true;
        try {
          const res = await ops.wave2.removeVaultRoot(root.path);
          ops.setStatus(res.message);
          await ops.refresh();
        } catch (err) {
          ops.setStatus(err instanceof Error ? err.message : String(err));
        } finally {
          removeBtn.disabled = false;
        }
      });
      right.append(removeBtn);
      row.append(info, right);
      vaultCard.append(row);
    }
  }

  const vaultForm = el("div", "toolbar");
  const vaultInput = document.createElement("input");
  vaultInput.type = "text";
  vaultInput.placeholder = "/home/user/Documents/ObsidianVault";
  vaultInput.setAttribute("aria-label", "Vault directory path");
  const addVaultBtn = el("button", "btn-primary", "Approve Folder");
  addVaultBtn.type = "button";
  addVaultBtn.dataset.action = "wave2-vault-add";
  addVaultBtn.addEventListener("click", async () => {
    addVaultBtn.disabled = true;
    try {
      const res = await ops.wave2.addVaultRoot(vaultInput.value);
      ops.setStatus(res.message);
      if (res.ok) vaultInput.value = "";
      await ops.refresh();
    } catch (err) {
      ops.setStatus(err instanceof Error ? err.message : String(err));
    } finally {
      addVaultBtn.disabled = false;
    }
  });
  vaultForm.append(vaultInput, addVaultBtn);
  vaultCard.append(vaultForm);

  // 2. Encrypted LAN PeerStateSyncEngine Nodes
  const syncCard = el("div", "card stack");
  const syncHead = el("div", "card-header");
  const syncTitle = el("div");
  const localNode = snapshot.localNode;
  syncTitle.append(
    el("h2", undefined, "Encrypted LAN PeerStateSyncEngine Nodes (E2E Sync)"),
    el(
      "p",
      "muted",
      localNode
        ? `Sync identity sealed via EncryptedStore (sync-identity.enc; inbound /sync listener is opt-in & off by default) · Local Node: ${localNode.nodeId} · Key fp ${localNode.publicKeyFingerprint} · ${localNode.recordCount} CRDT record(s)`
        : "Sync is not set up on this device: it has no sync identity yet. One is made only when you turn on the /sync listener or pair a device in Settings → Memory & sync → Encrypted LAN Sync (or with astra sync pair-code / astra sync pair); the inbound /sync listener is opt-in and off by default.",
    ),
  );
  syncHead.append(syncTitle);
  syncCard.append(syncHead);

  if (localNode) {
    const protectionsRow = el("div", "btn-row");
    for (const p of localNode.protections) {
      protectionsRow.append(el("span", "badge ok", p));
    }
    syncCard.append(protectionsRow);
  }

  if (snapshot.lanPeers.length === 0) {
    syncCard.append(el("div", "muted", "No LAN peers listed yet."));
  } else {
    for (const peer of snapshot.lanPeers) {
      const row = el("div", "list-row row-between");
      const info = el("div");
      info.append(
        el("strong", undefined, `${peer.label} (${peer.id})`),
        el("div", "mono muted", `${peer.endpoint} · Ed25519 fp ${peer.fingerprint}`),
      );
      const btns = el("div", "btn-row");
      btns.append(
        el("span", `badge ${peer.lanAllowed ? "ok" : "critical"}`, peer.lanAllowed ? "Private LAN" : "Blocked"),
      );
      const probeBtn = el("button", undefined, "Sync Probe");
      probeBtn.type = "button";
      probeBtn.addEventListener("click", async () => {
        probeBtn.disabled = true;
        try {
          const res = await ops.wave2.probeLanPeer(peer.id);
          ops.setStatus(res.message);
          await ops.refresh();
        } catch (err) {
          ops.setStatus(err instanceof Error ? err.message : String(err));
        } finally {
          probeBtn.disabled = false;
        }
      });
      const unpairBtn = el("button", "btn-danger", "Unpair");
      unpairBtn.type = "button";
      unpairBtn.addEventListener("click", async () => {
        unpairBtn.disabled = true;
        try {
          const res = await ops.wave2.removeLanPeer(peer.id);
          ops.setStatus(res.message);
          await ops.refresh();
        } catch (err) {
          ops.setStatus(err instanceof Error ? err.message : String(err));
        } finally {
          unpairBtn.disabled = false;
        }
      });
      btns.append(probeBtn, unpairBtn);
      row.append(info, btns);
      syncCard.append(row);
    }
  }

  const peerGrid = el("div", "stack");
  const peerRow1 = el("div", "toolbar");
  const peerIdInput = document.createElement("input");
  peerIdInput.type = "text";
  peerIdInput.placeholder = "Peer ID (e.g. proxmox-win11)";
  peerIdInput.setAttribute("aria-label", "LAN peer ID");
  const peerLabelInput = document.createElement("input");
  peerLabelInput.type = "text";
  peerLabelInput.placeholder = "Label (e.g. Studio Workstation)";
  peerLabelInput.setAttribute("aria-label", "LAN peer label");
  const peerEndpointInput = document.createElement("input");
  peerEndpointInput.type = "text";
  peerEndpointInput.placeholder = "http://192.168.50.2:48025";
  peerEndpointInput.setAttribute("aria-label", "LAN peer endpoint URL");
  peerRow1.append(peerIdInput, peerLabelInput, peerEndpointInput);

  const peerPemInput = document.createElement("textarea");
  peerPemInput.rows = 3;
  peerPemInput.placeholder = "-----BEGIN PUBLIC KEY----- (Ed25519 SPKI PEM)";
  peerPemInput.setAttribute("aria-label", "LAN peer Ed25519 public key PEM");
  const pairBtn = el("button", "btn-primary", "Add to Peer List");
  pairBtn.type = "button";
  pairBtn.dataset.action = "wave2-peer-pair";
  pairBtn.addEventListener("click", async () => {
    pairBtn.disabled = true;
    try {
      const res = await ops.wave2.pairLanPeer({
        id: peerIdInput.value,
        label: peerLabelInput.value,
        endpoint: peerEndpointInput.value,
        publicKeyPem: peerPemInput.value,
      });
      ops.setStatus(res.message);
      if (res.ok) {
        peerIdInput.value = "";
        peerLabelInput.value = "";
        peerEndpointInput.value = "";
        peerPemInput.value = "";
      }
      await ops.refresh();
    } catch (err) {
      ops.setStatus(err instanceof Error ? err.message : String(err));
    } finally {
      pairBtn.disabled = false;
    }
  });
  peerGrid.append(
    peerRow1,
    peerPemInput,
    pairBtn,
    el(
      "p",
      "muted",
      "Adding a device here only lists it. It syncs once paired with a one-time code in Settings → Memory & sync → Encrypted LAN Sync (or with astra sync pair-code / astra sync pair).",
    ),
  );
  syncCard.append(peerGrid);

  // 3. Opt-In Signed Plugins & Permission Scopes
  const pluginsCard = el("div", "card stack");
  const pluginsHead = el("div", "card-header");
  const pluginsTitle = el("div");
  pluginsTitle.append(
    el("h2", undefined, "Opt-In Signed Plugins & Declared Permission Scopes"),
    el(
      "p",
      "muted",
      "All bundled plugins ship defaultEnabled=false (Off by default) and require Ed25519 release signature verification plus explicit per-plugin approval. Approved plugins run inside rootless Linux bubblewrap (bwrap) and wire into live chat tools & daemon RPCs (failing closed on macOS/Windows or when bwrap is unavailable).",
    ),
  );
  pluginsHead.append(pluginsTitle);
  pluginsCard.append(pluginsHead);

  for (const plugin of snapshot.plugins) {
    const item = el("div", "option-card stack");
    const top = el("div", "row-between");
    const left = el("div");
    left.append(
      el("strong", undefined, `${plugin.name} (${plugin.id} v${plugin.version})`),
      el("div", "muted", plugin.description),
    );
    const controls = el("div", "btn-row");
    const blockedByPlatform = plugin.platformSupported === false;
    const blockedByBwrap = plugin.bwrapAvailable === false;
    const blockedBySig = plugin.verifiedSignature === false;
    const canEnable = !blockedByPlatform && !blockedByBwrap && !blockedBySig;
    if (blockedByPlatform) {
      controls.append(el("span", "badge critical", "Linux-only (bwrap required)"));
    } else if (blockedBySig) {
      controls.append(el("span", "badge critical", "Signature Invalid"));
    } else if (blockedByBwrap) {
      controls.append(el("span", "badge critical", "bwrap Unavailable"));
    }
    controls.append(
      el("span", `badge ${plugin.enabled ? "ok" : "warn"}`, plugin.enabled ? "Enabled (Opt-In)" : "Disabled (Default Off)"),
    );
    const toggleBtn = el("button", plugin.enabled ? "btn-danger" : "btn-ok", plugin.enabled ? "Disable" : "Enable");
    toggleBtn.type = "button";
    toggleBtn.dataset.pluginId = plugin.id;
    if (!plugin.enabled && !canEnable) {
      toggleBtn.disabled = true;
      if (plugin.verificationError) toggleBtn.title = plugin.verificationError;
    }
    toggleBtn.addEventListener("click", async () => {
      toggleBtn.disabled = true;
      try {
        // Turning it on approves what this card shows; the fingerprint names it.
        const res = await ops.wave2.togglePlugin(
          plugin.id,
          !plugin.enabled,
          plugin.enabled ? undefined : plugin.approvalFingerprint,
        );
        ops.setStatus(res.message);
        await ops.refresh();
      } catch (err) {
        ops.setStatus(err instanceof Error ? err.message : String(err));
      } finally {
        toggleBtn.disabled = false;
      }
    });
    controls.append(toggleBtn);
    top.append(left, controls);

    const scopes = el("div", "btn-row");
    for (const scope of plugin.permissions) {
      scopes.append(el("span", "badge pinned", `scope: ${scope}`));
    }
    item.append(top, scopes);

    // Where it can connect, so approving a network scope never hides the actual destination.
    const destinations = plugin.networkDestinations ?? [];
    if (destinations.length > 0 || plugin.publicWeb || plugin.networkError) {
      const net = el("div", "stack");
      net.append(el("div", "muted", "Network access:"));
      for (const d of destinations) {
        const who = d.origin === "plugin" ? "declared by the plugin" : "configured by you";
        const as = d.declaredAs ? ` as ${d.declaredAs}` : "";
        const place = d.where ? `, ${d.where}` : "";
        net.append(
          el(
            "div",
            "mono",
            `• ${d.destination}${place} (${who}${as})${d.refused ? ` — REFUSED: ${d.refused}` : ""}`,
          ),
        );
      }
      if (plugin.publicWeb) {
        net.append(el("div", "mono", "• public internet addresses on ports 80/443 (read_web)"));
      }
      if (plugin.networkError) net.append(el("div", "mono", `• ${plugin.networkError}`));
      item.append(net);
    } else if (plugin.permissions.includes("connect_mcp")) {
      item.append(el("div", "muted", "Network access: none declared or configured."));
    }
    if (plugin.declaredServer?.transport === "stdio") {
      item.append(
        el(
          "div",
          "mono",
          `Command named in its manifest (never started by Astra): ${plugin.declaredServer.target}`,
        ),
      );
    }
    if (plugin.approvalState === "changed") {
      const changed = el("div", "stack");
      changed.append(
        el(
          "div",
          "badge warn",
          "Turned off until you approve it again: what it can do changed since you approved it.",
        ),
      );
      for (const change of plugin.approvalChanges ?? [])
        changed.append(el("div", "mono", `• ${change}`));
      item.append(changed);
    }

    if (plugin.tools.length > 0) {
      const toolsList = el("div", "stack");
      for (const tool of plugin.tools) {
        toolsList.append(
          el(
            "div",
            "mono muted",
            `• ${tool.name} [${tool.readOnly ? "read-only" : "confirm-gated"} · scope=${tool.requiredScope}${tool.endpointHost ? ` · host=${tool.endpointHost}` : ""}] — ${tool.description}`,
          ),
        );
      }
      item.append(toolsList);
    }
    pluginsCard.append(item);
  }

  wrap.append(vaultCard, syncCard, pluginsCard);
  container.replaceChildren(wrap);
}
