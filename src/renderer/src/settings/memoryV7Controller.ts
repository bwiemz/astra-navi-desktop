import type { SettingsBridge } from "../../../shared/settings.ts";
import type {
  MemoryV7ErasureReceiptView,
  MemoryV7ProceduralSkillView,
  MemoryV7SnapshotView,
  MemoryV7VisualStatusView,
} from "../../../shared/v71MemoryIpc.ts";
import { ipcErrorText, stamp } from "./dom.ts";

/**
 * Interactive Settings controller for Phase v7.1 *Memory, Skills & Visual History*
 * (`src/renderer/src/settings/memoryV7Controller.ts`).
 *
 * Uses direct `doc.getElementById(...)` lookups and safe `document.createElement` /
 * `textContent` DOM construction exclusively.
 */

export interface MemoryV7PanelHandle {
  refresh(): Promise<void>;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

export function mountMemoryV7Panel(
  bridge: Pick<SettingsBridge, "memoryV7">,
  options: { doc?: Document; autoLoad?: boolean } = {},
): MemoryV7PanelHandle | null {
  const doc = options.doc ?? document;
  const root = doc.getElementById("memory-v7-root");
  const api = bridge.memoryV7;
  if (!root || !api) return null;

  const refreshBtn = doc.getElementById("memory-v7-refresh-btn") as HTMLButtonElement | null;
  const skillsSummaryEl = doc.getElementById("memory-v7-skills-summary");
  const statusEl = doc.getElementById("memory-v7-status");
  const skillsListEl = doc.getElementById("memory-v7-skills-list");

  const visualEnabledToggle = doc.getElementById(
    "memory-v7-visual-enabled",
  ) as HTMLInputElement | null;
  const visualThumbsToggle = doc.getElementById(
    "memory-v7-visual-thumbs-enabled",
  ) as HTMLInputElement | null;
  const retentionSelect = doc.getElementById(
    "memory-v7-visual-retention-days",
  ) as HTMLSelectElement | null;
  const visualStatusEl = doc.getElementById("memory-v7-visual-status");

  const forget15mBtn = doc.getElementById("memory-v7-forget-15m-btn") as HTMLButtonElement | null;
  const forgetAppInput = doc.getElementById(
    "memory-v7-forget-app-input",
  ) as HTMLInputElement | null;
  const forgetAppBtn = doc.getElementById("memory-v7-forget-app-btn") as HTMLButtonElement | null;
  const shredVisualBtn = doc.getElementById(
    "memory-v7-shred-visual-btn",
  ) as HTMLButtonElement | null;
  const receiptEl = doc.getElementById("memory-v7-erasure-receipt");

  const renderReceipt = (receiptView: MemoryV7ErasureReceiptView | null): void => {
    if (!receiptEl) return;
    if (!receiptView) {
      receiptEl.textContent = "No visual erasure receipt recorded in this session.";
      return;
    }
    const r = receiptView.receipt;
    const card = doc.createElement("div");
    card.className = "mcp-card";
    card.dataset["receiptId"] = r.receiptId;
    card.dataset["verified"] = String(receiptView.verified);

    const head = doc.createElement("div");
    head.className = "mcp-head";
    const title = doc.createElement("strong");
    title.textContent = `Erasure Receipt ${r.receiptId}`;
    const badge = doc.createElement("span");
    badge.className = receiptView.verified ? "mcp-badge mcp-badge-on" : "mcp-badge mcp-badge-off";
    badge.textContent = receiptView.verified ? "Verified SHA-256 Receipt" : "Integrity Warning";
    head.append(title, badge);

    const detail = doc.createElement("p");
    detail.className = "why";
    detail.textContent =
      `Scope: ${receiptView.scope} · Purged rows: ${receiptView.purgedRows}, vectors: ${receiptView.purgedVectors}, ` +
      `thumbnails: ${receiptView.purgedThumbnails} · Residual: ${receiptView.residualRows} · ` +
      `HKDF key shredded: ${receiptView.hkdfKeyShredded ? "yes" : "no"} · Hash: ${r.receiptHash.slice(0, 16)}…`;

    card.append(head, detail);
    receiptEl.replaceChildren(card);
  };

  const renderVisual = (v: MemoryV7VisualStatusView): void => {
    if (visualEnabledToggle) {
      visualEnabledToggle.checked = v.enabled;
    }
    if (visualThumbsToggle) {
      visualThumbsToggle.checked = v.visualThumbnailsEnabled;
      visualThumbsToggle.disabled = !v.enabled;
    }
    if (retentionSelect) {
      retentionSelect.value = String(v.visualRetentionDays);
    }
    if (visualStatusEl) {
      const stateLabel = v.enabled ? "Enabled (Local-Only)" : "Off (Default)";
      const thumbLabel = v.visualThumbnailsEnabled
        ? `Thumbnails ON (${v.thumbnailCount} stored, ${formatBytes(v.thumbnailBytesUsed)} / ${formatBytes(v.maxThumbnailRingBytes)})`
        : "Thumbnails OFF (0 raw screenshots)";
      visualStatusEl.textContent =
        `${stateLabel} · ${v.persistedEpisodeCount} episode(s) · ${thumbLabel} · ` +
        `TTL ${v.visualRetentionDays}d · Compartment ${v.compartmentId} (epoch ${v.compartmentEpoch})`;
      visualStatusEl.dataset["enabled"] = String(v.enabled);
      visualStatusEl.dataset["thumbnails"] = String(v.visualThumbnailsEnabled);
      visualStatusEl.dataset["epoch"] = String(v.compartmentEpoch);
    }
  };

  const renderSkills = (skills: readonly MemoryV7ProceduralSkillView[]): void => {
    if (skillsSummaryEl) {
      const activeCount = skills.filter((s) => s.state === "active").length;
      const proposedCount = skills.filter((s) => s.state === "proposed").length;
      const recalCount = skills.filter((s) => s.state === "needs_recalibration").length;
      skillsSummaryEl.textContent = `${skills.length} skill(s): ${activeCount} active, ${proposedCount} proposed, ${recalCount} drift`;
      skillsSummaryEl.classList.toggle("mcp-badge-on", activeCount > 0);
      skillsSummaryEl.classList.toggle("mcp-badge-off", activeCount === 0);
    }
    if (!skillsListEl) return;
    if (skills.length === 0) {
      const empty = doc.createElement("p");
      empty.className = "why";
      empty.textContent =
        "No compiled procedural skills yet. Clean zero-taint trajectories are compiled during idle sleep-time compute.";
      skillsListEl.replaceChildren(empty);
      return;
    }

    const cards = skills.map((skill) => {
      const card = doc.createElement("div");
      card.className = "mcp-card";
      card.dataset["skillId"] = skill.id;
      card.dataset["skillState"] = skill.state;

      const head = doc.createElement("div");
      head.className = "mcp-head";
      const nameEl = doc.createElement("strong");
      nameEl.textContent = `${skill.name} (${skill.slug})`;
      const badge = doc.createElement("span");
      badge.className =
        skill.state === "active" ? "mcp-badge mcp-badge-on" : "mcp-badge mcp-badge-off";
      badge.textContent = skill.state;
      head.append(nameEl, badge);

      const meta = doc.createElement("p");
      meta.className = "why";
      meta.textContent =
        `Trigger: ${skill.semanticTrigger} · WASI-0.3 sha256:${skill.componentSha256.slice(0, 12)} · ` +
        `Runs: ${skill.successCount} ok / ${skill.failCount} fail · Steps: ${skill.stepCount}` +
        (skill.driftReason ? ` · Drift: ${skill.driftReason}` : "");

      const actions = doc.createElement("div");
      actions.className = "backup-actions";

      if (skill.state === "proposed") {
        const ratifyBtn = doc.createElement("button");
        ratifyBtn.type = "button";
        ratifyBtn.textContent = "Ratify";
        ratifyBtn.dataset["action"] = "ratify";
        ratifyBtn.addEventListener("click", () => {
          void handleSkillAction("ratify", skill.id, skill.componentSha256);
        });
        actions.append(ratifyBtn);
      }

      if (skill.state === "needs_recalibration" || skill.state === "revoked") {
        const recalBtn = doc.createElement("button");
        recalBtn.type = "button";
        recalBtn.className = "quiet";
        recalBtn.textContent = "Recalibrate";
        recalBtn.dataset["action"] = "recalibrate";
        recalBtn.addEventListener("click", () => {
          void handleSkillAction("recalibrate", skill.id);
        });
        actions.append(recalBtn);
      }

      if (skill.state !== "revoked") {
        const revokeBtn = doc.createElement("button");
        revokeBtn.type = "button";
        revokeBtn.className = "quiet";
        revokeBtn.textContent = "Revoke";
        revokeBtn.dataset["action"] = "revoke";
        revokeBtn.addEventListener("click", () => {
          void handleSkillAction("revoke", skill.id);
        });
        actions.append(revokeBtn);
      }

      card.append(head, meta, actions);
      return card;
    });

    skillsListEl.replaceChildren(...cards);
  };

  const renderSnapshot = (snap: MemoryV7SnapshotView): void => {
    renderSkills(snap.skills);
    renderVisual(snap.visual);
    renderReceipt(snap.lastReceipt);
    if (statusEl) {
      statusEl.textContent = snap.locked
        ? "Encrypted vault is locked — unlock to manage procedural skills and visual history."
        : `Ready (${snap.skills.length} procedural skill(s), visual episodic ${snap.visual.enabled ? "on" : "off"}).`;
    }
  };

  const refresh = async (): Promise<void> => {
    try {
      const snap = await api.snapshot();
      renderSnapshot(snap);
    } catch (err) {
      if (statusEl) {
        statusEl.textContent = ipcErrorText(err, "Could not load Memory v7 status.");
      }
    }
  };

  const handleSkillAction = async (
    action: "ratify" | "revoke" | "recalibrate",
    id: string,
    expectedComponentSha256?: string,
  ): Promise<void> => {
    try {
      const res =
        action === "ratify"
          ? await api.ratifySkill({
              id,
              ...(expectedComponentSha256 ? { expectedComponentSha256 } : {}),
            })
          : action === "revoke"
            ? await api.revokeSkill({ id })
            : await api.recalibrateSkill({ id });
      if (!res.ok) {
        const msg = res.error ?? `Failed to ${action} skill.`;
        if (statusEl) statusEl.textContent = msg;
        stamp(msg, true);
        return;
      }
      if (res.snapshot) renderSnapshot(res.snapshot);
      stamp(`Skill ${action}d`);
    } catch (err) {
      const msg = ipcErrorText(err, `Failed to ${action} skill.`);
      if (statusEl) statusEl.textContent = msg;
      stamp(msg, true);
    }
  };

  const saveVisualConfig = async (): Promise<void> => {
    const enabled = visualEnabledToggle?.checked === true;
    const visualThumbnailsEnabled = enabled && visualThumbsToggle?.checked === true;
    const retentionRaw = Number(retentionSelect?.value ?? "7");
    const visualRetentionDays = Number.isFinite(retentionRaw) ? retentionRaw : 7;
    try {
      const res = await api.configureVisual({
        enabled,
        visualThumbnailsEnabled,
        visualRetentionDays,
      });
      if (!res.ok) {
        const msg = res.error ?? "Could not save visual episodic settings.";
        if (statusEl) statusEl.textContent = msg;
        stamp(msg, true);
        return;
      }
      if (res.snapshot) renderSnapshot(res.snapshot);
      stamp("Visual episodic settings saved");
    } catch (err) {
      const msg = ipcErrorText(err, "Could not save visual episodic settings.");
      if (statusEl) statusEl.textContent = msg;
      stamp(msg, true);
    }
  };

  visualEnabledToggle?.addEventListener("change", () => {
    void saveVisualConfig();
  });

  visualThumbsToggle?.addEventListener("change", () => {
    void saveVisualConfig();
  });

  retentionSelect?.addEventListener("change", () => {
    void saveVisualConfig();
  });

  forget15mBtn?.addEventListener("click", async () => {
    try {
      const res = await api.forgetVisualRecent({ minutes: 15 });
      if (!res.ok) {
        const msg = res.error ?? "Could not forget last 15m of visual history.";
        if (statusEl) statusEl.textContent = msg;
        stamp(msg, true);
        return;
      }
      if (res.snapshot) renderSnapshot(res.snapshot);
      else if (res.result) renderReceipt(res.result);
      stamp("Forgot last 15m of visual history");
    } catch (err) {
      const msg = ipcErrorText(err, "Could not forget last 15m of visual history.");
      if (statusEl) statusEl.textContent = msg;
      stamp(msg, true);
    }
  });

  forgetAppBtn?.addEventListener("click", async () => {
    const app = forgetAppInput?.value.trim() ?? "";
    if (!app) {
      if (statusEl) statusEl.textContent = "Enter an app name to forget from visual history.";
      return;
    }
    try {
      const res = await api.forgetVisualApp({ app });
      if (!res.ok) {
        const msg = res.error ?? `Could not forget visual history for ${app}.`;
        if (statusEl) statusEl.textContent = msg;
        stamp(msg, true);
        return;
      }
      if (forgetAppInput) forgetAppInput.value = "";
      if (res.snapshot) renderSnapshot(res.snapshot);
      else if (res.result) renderReceipt(res.result);
      stamp(`Forgot visual history for ${app}`);
    } catch (err) {
      const msg = ipcErrorText(err, `Could not forget visual history for ${app}.`);
      if (statusEl) statusEl.textContent = msg;
      stamp(msg, true);
    }
  });

  shredVisualBtn?.addEventListener("click", async () => {
    try {
      const res = await api.shredVisual();
      if (!res.ok) {
        const msg = res.error ?? "Could not shred visual memory.";
        if (statusEl) statusEl.textContent = msg;
        stamp(msg, true);
        return;
      }
      if (res.snapshot) renderSnapshot(res.snapshot);
      else if (res.result) renderReceipt(res.result);
      stamp("Shredded visual episodic memory");
    } catch (err) {
      const msg = ipcErrorText(err, "Could not shred visual memory.");
      if (statusEl) statusEl.textContent = msg;
      stamp(msg, true);
    }
  });

  refreshBtn?.addEventListener("click", () => {
    void refresh();
  });

  if (options.autoLoad !== false) {
    void refresh();
  }

  return { refresh };
}
