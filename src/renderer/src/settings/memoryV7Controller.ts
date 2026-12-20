import type { SettingsBridge } from "../../../shared/settings.ts";
import type { StaleConflictDecision } from "../../../core/sleepTimeDreaming.ts";
import type {
  MemoryV7ErasureReceiptView,
  MemoryV7ProceduralSkillView,
  MemoryV7ProvenanceSummaryView,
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

  const provenanceSummaryEl = doc.getElementById("memory-v7-provenance-summary");
  const staleConflictsSummaryEl = doc.getElementById("memory-v7-stale-conflicts-summary");
  const staleConflictsListEl = doc.getElementById("memory-v7-stale-conflicts-list");
  const provenanceBadgesListEl = doc.getElementById("memory-v7-provenance-badges-list");

  const renderProvenance = (prov: MemoryV7ProvenanceSummaryView | undefined, locked: boolean): void => {
    const counts = prov?.countsByBadgeClass ?? {
      owner_told: 0,
      household_member: 0,
      tool_verified: 0,
      quoted_third_party: 0,
      external_untrusted: 0,
      astra_inferred: 0,
    };
    const conflicts = prov?.staleConflicts ?? [];
    const notes = prov?.notes ?? [];

    if (provenanceSummaryEl) {
      if (locked) {
        provenanceSummaryEl.textContent =
          "Vault locked — unlock encrypted storage to inspect 6-class provenance badges and STALE owner conflicts.";
      } else {
        provenanceSummaryEl.textContent =
          `Active notes: ${prov?.totalActive ?? 0} · [OWNER:told] ${counts.owner_told} · ` +
          `[HOUSEHOLD:*] ${counts.household_member} · [TOOL:verified] ${counts.tool_verified} · ` +
          `[QUOTED:third_party] ${counts.quoted_third_party} · [EXTERNAL:untrusted] ${counts.external_untrusted} · ` +
          `[ASTRA:inferred] ${counts.astra_inferred} · SQLite indexed: ${prov?.sqliteIndexedNotes ?? 0}`;
      }
      provenanceSummaryEl.dataset["ownerTold"] = String(counts.owner_told);
      provenanceSummaryEl.dataset["externalUntrusted"] = String(counts.external_untrusted);
      provenanceSummaryEl.dataset["astraInferred"] = String(counts.astra_inferred);
    }

    if (staleConflictsSummaryEl) {
      staleConflictsSummaryEl.textContent = `${conflicts.length} STALE conflict(s)`;
      staleConflictsSummaryEl.classList.toggle("mcp-badge-on", conflicts.length > 0);
      staleConflictsSummaryEl.classList.toggle("mcp-badge-off", conflicts.length === 0);
    }

    if (staleConflictsListEl) {
      if (locked || conflicts.length === 0) {
        const empty = doc.createElement("p");
        empty.className = "why";
        empty.textContent = locked
          ? "Unlock vault to review STALE owner conflicts."
          : "No open STALE owner conflicts. Implicit contradictions from dreaming appear here for explicit review.";
        staleConflictsListEl.replaceChildren(empty);
      } else {
        const cards = conflicts.map((item) => {
          const card = doc.createElement("div");
          card.className = "mcp-card";
          card.dataset["ownerNoteId"] = item.ownerNoteId;
          card.dataset["challengerNoteId"] = item.challengerNoteId;
          card.dataset["reasonCode"] = item.reasonCode;

          const head = doc.createElement("div");
          head.className = "mcp-head";
          const title = doc.createElement("strong");
          title.textContent = `STALE Conflict (${item.reasonCode}, score ${Math.round(item.contradictionScore * 100)}%)`;
          const scoreBadge = doc.createElement("span");
          scoreBadge.className = "mcp-badge mcp-badge-off";
          scoreBadge.textContent = item.question;
          head.append(title, scoreBadge);

          const ownerRow = doc.createElement("p");
          ownerRow.className = "why";
          ownerRow.dataset["side"] = "owner";
          ownerRow.textContent = `Current ${item.ownerBadge}: ${item.ownerText}`;

          const challengerRow = doc.createElement("p");
          challengerRow.className = "why";
          challengerRow.dataset["side"] = "challenger";
          challengerRow.textContent = `Challenger ${item.challengerBadge}: ${item.challengerText}`;

          const actions = doc.createElement("div");
          actions.className = "backup-actions";

          const acceptBtn = doc.createElement("button");
          acceptBtn.type = "button";
          acceptBtn.textContent = "Accept Update";
          acceptBtn.dataset["conflictAction"] = "accept";
          acceptBtn.addEventListener("click", () => {
            void handleConflictResolve(item.ownerNoteId, item.challengerNoteId, "accept");
          });

          const keepBtn = doc.createElement("button");
          keepBtn.type = "button";
          keepBtn.className = "quiet";
          keepBtn.textContent = "Keep Owner";
          keepBtn.dataset["conflictAction"] = "keep_owner";
          keepBtn.addEventListener("click", () => {
            void handleConflictResolve(item.ownerNoteId, item.challengerNoteId, "keep_owner");
          });

          const dismissBtn = doc.createElement("button");
          dismissBtn.type = "button";
          dismissBtn.className = "quiet";
          dismissBtn.textContent = "Dismiss";
          dismissBtn.dataset["conflictAction"] = "dismiss";
          dismissBtn.addEventListener("click", () => {
            void handleConflictResolve(item.ownerNoteId, item.challengerNoteId, "dismiss");
          });

          actions.append(acceptBtn, keepBtn, dismissBtn);
          card.append(head, ownerRow, challengerRow, actions);
          return card;
        });
        staleConflictsListEl.replaceChildren(...cards);
      }
    }

    if (provenanceBadgesListEl) {
      if (locked || notes.length === 0) {
        const empty = doc.createElement("p");
        empty.className = "why";
        empty.textContent = locked
          ? "Unlock vault to view active memory provenance badges."
          : "No active memory notes yet.";
        provenanceBadgesListEl.replaceChildren(empty);
      } else {
        const rows = notes.slice(0, 24).map((note) => {
          const row = doc.createElement("div");
          row.className = "mcp-card";
          row.dataset["noteId"] = note.id;
          row.dataset["badgeClass"] = note.badgeClass;

          const head = doc.createElement("div");
          head.className = "mcp-head";
          const badgeEl = doc.createElement("span");
          badgeEl.className =
            note.badgeClass === "owner_told" || note.badgeClass === "tool_verified"
              ? "mcp-badge mcp-badge-on"
              : "mcp-badge mcp-badge-off";
          badgeEl.textContent = note.badge;
          const authEl = doc.createElement("span");
          authEl.className = "why";
          authEl.textContent = `${note.kind} · authority ${note.writeAuthority.toFixed(2)}`;
          head.append(badgeEl, authEl);

          const body = doc.createElement("p");
          body.className = "why";
          body.textContent = note.text;

          row.append(head, body);
          return row;
        });
        provenanceBadgesListEl.replaceChildren(...rows);
      }
    }
  };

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
    renderProvenance(snap.provenance, snap.locked);
    if (statusEl) {
      const conflictCount = snap.provenance?.staleConflicts.length ?? 0;
      statusEl.textContent = snap.locked
        ? "Encrypted vault is locked — unlock to manage procedural skills, visual history, and provenance."
        : `Ready (${snap.skills.length} procedural skill(s), visual episodic ${snap.visual.enabled ? "on" : "off"}, ${conflictCount} STALE conflict(s)).`;
    }
  };

  const handleConflictResolve = async (
    ownerNoteId: string,
    challengerNoteId: string,
    decision: StaleConflictDecision,
  ): Promise<void> => {
    try {
      const res = await api.resolveConflict({ ownerNoteId, challengerNoteId, decision });
      if (!res.ok) {
        const msg = res.error ?? `Failed to resolve conflict (${decision}).`;
        if (statusEl) statusEl.textContent = msg;
        stamp(msg, true);
        return;
      }
      if (res.snapshot) renderSnapshot(res.snapshot);
      stamp(`Conflict resolved (${decision})`);
    } catch (err) {
      const msg = ipcErrorText(err, `Failed to resolve conflict (${decision}).`);
      if (statusEl) statusEl.textContent = msg;
      stamp(msg, true);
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
