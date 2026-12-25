import {
  describeKeptPlaces,
  describeUncheckedCopies,
  describeWordPlaceCounts,
  WHAT_AN_ERASE_LOOKS_FOR,
} from "../../../shared/erasureSurfaceSummary.ts";
import { summarizeExclusionRule } from "../../../shared/exclusionRuleSummary.ts";
import type { SettingsBridge } from "../../../shared/settings.ts";
import type {
  ErasureReceiptView,
  MemoryOsSnapshotView,
} from "../../../shared/v6MountedIpc.ts";

/**
 * Controller for the Settings *Memory & Privacy* panel (`src/renderer/src/settings/memoryOsPrivacyPanel.ts`).
 *
 * Uses strictly `document.createElement` / `textContent` (zero raw HTML string sinks).
 */

export interface MemoryOsPrivacyPanelHandle {
  refreshAll(): Promise<void>;
}

export function mountMemoryOsPrivacyPanel(
  bridge: Pick<SettingsBridge, "memoryOs" | "erasureCascade" | "anlifeBundle" | "exclusions">,
  options: { doc?: Document; autoLoad?: boolean } = {},
): MemoryOsPrivacyPanelHandle | null {
  const doc = options.doc ?? document;
  const root = doc.getElementById("memory-os-privacy-root");
  if (!root || !bridge.memoryOs || !bridge.erasureCascade || !bridge.anlifeBundle) {
    return null;
  }

  const memApi = bridge.memoryOs;
  const erasureApi = bridge.erasureCascade;
  const anlifeApi = bridge.anlifeBundle;

  const statusText = doc.getElementById("memos-status-text");
  const tierCountsEl = doc.getElementById("memos-tier-counts");
  const factsListEl = doc.getElementById("memos-facts-list");
  const timelineListEl = doc.getElementById("memos-timeline-list");
  const refreshBtn = doc.getElementById("memos-refresh-btn") as HTMLButtonElement | null;
  const addTierEl = doc.getElementById("memos-add-tier") as HTMLSelectElement | null;
  const addKeyEl = doc.getElementById("memos-add-key") as HTMLInputElement | null;
  const addValEl = doc.getElementById("memos-add-value") as HTMLInputElement | null;
  const addSubmitBtn = doc.getElementById("memos-add-submit") as HTMLButtonElement | null;
  const addFeedbackEl = doc.getElementById("memos-add-feedback");
  const timelineQueryEl = doc.getElementById("memos-timeline-query") as HTMLInputElement | null;
  const timelineSearchBtn = doc.getElementById("memos-timeline-search") as HTMLButtonElement | null;

  const erasureQueryEl = doc.getElementById("erasure-target-query") as HTMLInputElement | null;
  const erasureIdEl = doc.getElementById("erasure-target-id") as HTMLInputElement | null;
  const erasureCompEl = doc.getElementById("erasure-compartment-id") as HTMLInputElement | null;
  const erasureReasonEl = doc.getElementById("erasure-reason") as HTMLInputElement | null;
  const erasureRunBtn = doc.getElementById("erasure-run-btn") as HTMLButtonElement | null;
  const erasurePreviewBox = doc.getElementById("erasure-preview-box") as HTMLElement | null;
  const erasurePreviewSummary = doc.getElementById("erasure-preview-summary");
  const erasurePreviewExcerpts = doc.getElementById("erasure-preview-excerpts");
  const erasureConfirmBtn = doc.getElementById("erasure-confirm-btn") as HTMLButtonElement | null;
  const erasureCancelBtn = doc.getElementById("erasure-cancel-btn") as HTMLButtonElement | null;
  const erasureRefreshBtn = doc.getElementById("erasure-refresh-receipts-btn") as HTMLButtonElement | null;
  const erasureStatusEl = doc.getElementById("erasure-status-line");
  const erasureReceiptListEl = doc.getElementById("erasure-receipt-list");
  let pendingErasureRequest: {
    targetIds?: readonly string[];
    matchTokens?: readonly string[];
    compartmentId?: string;
    reason: string;
  } | null = null;
  const clearErasurePreview = (): void => {
    pendingErasureRequest = null;
    if (erasurePreviewBox) erasurePreviewBox.hidden = true;
    if (erasurePreviewSummary) erasurePreviewSummary.textContent = "";
    if (erasurePreviewExcerpts) erasurePreviewExcerpts.replaceChildren();
  };

  const anlifePassEl = doc.getElementById("anlife-passphrase") as HTMLInputElement | null;
  const anlifePathEl = doc.getElementById("anlife-file-path") as HTMLInputElement | null;
  const anlifeExportBtn = doc.getElementById("anlife-export-btn") as HTMLButtonElement | null;
  const anlifeImportBtn = doc.getElementById("anlife-import-btn") as HTMLButtonElement | null;
  const anlifeStatusEl = doc.getElementById("anlife-status-line");
  const exclusionsApi = bridge.exclusions;
  const exclusionAppEl = doc.getElementById("exclusion-app-input") as HTMLInputElement | null;
  const exclusionUrlEl = doc.getElementById("exclusion-url-input") as HTMLInputElement | null;
  const exclusionPathEl = doc.getElementById("exclusion-path-input") as HTMLInputElement | null;
  const exclusionAddBtn = doc.getElementById("exclusion-add-btn") as HTMLButtonElement | null;
  const exclusionStatusEl = doc.getElementById("exclusion-status-line");
  const exclusionListEl = doc.getElementById("exclusion-rules-list");

  const renderExclusionRules = (
    rules: readonly {
      id: string;
      apps: readonly string[];
      urls: readonly string[];
      paths: readonly string[];
      reason?: string;
      locked: boolean;
    }[],
  ): void => {
    if (!exclusionListEl) return;
    if (rules.length === 0) {
      const li = doc.createElement("li");
      li.className = "note";
      li.textContent = "No exclusion rules configured.";
      exclusionListEl.replaceChildren(li);
      return;
    }
    const items = rules.map((rule) => {
      const li = doc.createElement("li");
      li.className = "mcp-card";
      const summary = doc.createElement("span");
      summary.textContent = `${rule.locked ? "[Locked] " : ""}${summarizeExclusionRule(rule)}`;
      li.append(summary);
      if (!rule.locked && exclusionsApi) {
        const rmBtn = doc.createElement("button");
        rmBtn.type = "button";
        rmBtn.className = "quiet";
        rmBtn.textContent = "Remove";
        rmBtn.addEventListener("click", async () => {
          rmBtn.disabled = true;
          try {
            const res = await exclusionsApi.remove(rule.id);
            if (exclusionStatusEl) {
              exclusionStatusEl.textContent = res.ok
                ? `Removed exclusion rule ${rule.id}.`
                : `Could not remove rule: ${res.error ?? "Unknown error"}`;
            }
            if (res.rules) renderExclusionRules(res.rules);
          } finally {
            rmBtn.disabled = false;
          }
        });
        li.append(rmBtn);
      }
      return li;
    });
    exclusionListEl.replaceChildren(...items);
  };

  const refreshExclusions = async (): Promise<void> => {
    if (!exclusionsApi) return;
    try {
      const res = await exclusionsApi.list();
      if (res.ok) renderExclusionRules(res.rules);
    } catch {
      // Leave list intact while locked.
    }
  };

  exclusionAddBtn?.addEventListener("click", async () => {
    if (!exclusionsApi) {
      if (exclusionStatusEl) exclusionStatusEl.textContent = "Exclusion rules bridge unavailable.";
      return;
    }
    const app = exclusionAppEl?.value.trim() ?? "";
    const url = exclusionUrlEl?.value.trim() ?? "";
    const path = exclusionPathEl?.value.trim() ?? "";
    if (!app && !url && !path) {
      if (exclusionStatusEl) {
        exclusionStatusEl.textContent = "Enter an app name, URL, or folder/file pattern first.";
      }
      return;
    }
    exclusionAddBtn.disabled = true;
    try {
      const res = await exclusionsApi.add({
        ...(app ? { apps: [app] } : {}),
        ...(url ? { urls: [url] } : {}),
        ...(path ? { paths: [path] } : {}),
      });
      if (res.ok) {
        if (exclusionAppEl) exclusionAppEl.value = "";
        if (exclusionUrlEl) exclusionUrlEl.value = "";
        if (exclusionPathEl) exclusionPathEl.value = "";
        if (exclusionStatusEl) exclusionStatusEl.textContent = "Exclusion rule saved to exclusions.enc.";
        if (res.rules) renderExclusionRules(res.rules);
      } else if (exclusionStatusEl) {
        exclusionStatusEl.textContent = `Could not add rule: ${res.error ?? "Unknown error"}`;
      }
    } finally {
      exclusionAddBtn.disabled = false;
    }
  });

  const renderTierCard = (label: string, count: number, detail: string, testId: string): HTMLElement => {
    const card = doc.createElement("div");
    card.className = "mcp-card";
    card.dataset["tier"] = testId;
    const head = doc.createElement("div");
    head.className = "mcp-head";
    const title = doc.createElement("strong");
    title.textContent = label;
    const badge = doc.createElement("span");
    badge.className = "mcp-badge";
    badge.id = `memos-count-${testId}`;
    badge.textContent = String(count);
    head.append(title, badge);
    const desc = doc.createElement("p");
    desc.className = "why";
    desc.textContent = detail;
    card.append(head, desc);
    return card;
  };

  const renderSnapshot = (snap: MemoryOsSnapshotView): void => {
    if (tierCountsEl) {
      const s = snap.stats;
      tierCountsEl.replaceChildren(
        renderTierCard(
          "Tier 1 — Core & Working",
          s.coreFactCount + s.scratchpadCount,
          `${s.coreFactCount} core fact(s), ${s.scratchpadCount} scratchpad item(s)`,
          "tier1-core",
        ),
        renderTierCard(
          "Tier 2 — Episodic Bitemporal",
          s.episodicTotalCount,
          `${s.episodicActiveCount} active, ${s.episodicTotalCount - s.episodicActiveCount} historical`,
          "tier2-episodic",
        ),
        renderTierCard(
          "Tier 3 — Semantic Notes",
          s.semanticNoteCount,
          "Zettelkasten cross-linked notes",
          "tier3-semantic",
        ),
        renderTierCard(
          "Tier 4 — Procedural Skills",
          s.proceduralSkillCount,
          "Verified reusable multi-step skills",
          "tier4-procedural",
        ),
        renderTierCard(
          "Tier 5 — Resource Artifacts",
          s.resourceArtifactCount,
          "Indexed documents & attachments",
          "tier5-resource",
        ),
        renderTierCard(
          "Tier 6 — HKDF Compartments",
          s.activeCompartmentCount,
          `${s.vaultEntryCount} sealed vault entry(ies), ${snap.tiers.erasedCompartmentCount} shredded compartment(s)`,
          "tier6-vault",
        ),
      );
    }

    if (factsListEl) {
      if (snap.tiers.coreFacts.length === 0) {
        const empty = doc.createElement("p");
        empty.className = "why";
        empty.textContent = "No Core Working facts stored yet.";
        factsListEl.replaceChildren(empty);
      } else {
        factsListEl.replaceChildren(
          ...snap.tiers.coreFacts.map((f) => {
            const row = doc.createElement("div");
            row.className = "mcp-card";
            row.dataset["factId"] = f.id;
            const title = doc.createElement("strong");
            title.textContent = `${f.key}: ${f.value}`;
            const meta = doc.createElement("p");
            meta.className = "why";
            meta.textContent = `ID: ${f.id} · Compartment: ${f.compartmentId}${f.pinned ? " · Pinned" : ""}`;
            row.append(title, meta);
            return row;
          }),
        );
      }
    }

    renderTimelineRows(snap.tiers.episodicEvents);
    if (statusText) {
      statusText.textContent = `Loaded 6 tiers (${snap.stats.coreFactCount} core, ${snap.stats.episodicTotalCount} episodic, ${snap.stats.semanticNoteCount} semantic, ${snap.stats.proceduralSkillCount} procedural, ${snap.stats.resourceArtifactCount} resources, ${snap.stats.activeCompartmentCount} compartments).`;
    }
  };

  const renderTimelineRows = (
    events: MemoryOsSnapshotView["tiers"]["episodicEvents"],
  ): void => {
    if (!timelineListEl) return;
    if (events.length === 0) {
      const empty = doc.createElement("p");
      empty.className = "why";
      empty.textContent = "No episodic timeline events matching filter.";
      timelineListEl.replaceChildren(empty);
      return;
    }
    timelineListEl.replaceChildren(
      ...events.map((ev) => {
        const row = doc.createElement("div");
        row.className = "mcp-card";
        row.dataset["episodicId"] = ev.id;
        const head = doc.createElement("strong");
        head.textContent = `${ev.entity}.${ev.attribute} = ${ev.value}`;
        const meta = doc.createElement("p");
        meta.className = "why";
        meta.textContent = `ID: ${ev.id} · Valid from ${ev.validFrom}${ev.validTo ? ` to ${ev.validTo}` : " (active)"} · Compartment: ${ev.compartmentId}`;
        row.append(head, meta);
        return row;
      }),
    );
  };

  const renderReceipts = (receipts: readonly ErasureReceiptView[]): void => {
    if (!erasureReceiptListEl) return;
    if (receipts.length === 0) {
      const empty = doc.createElement("p");
      empty.className = "why";
      empty.textContent = "No cryptographic erasure receipts recorded yet.";
      erasureReceiptListEl.replaceChildren(empty);
      return;
    }
    erasureReceiptListEl.replaceChildren(
      ...receipts
        .slice()
        .reverse()
        .map(({ receipt, verified }) => {
          const card = doc.createElement("div");
          card.className = "mcp-card";
          card.dataset["receiptId"] = receipt.receiptId;
          const head = doc.createElement("div");
          head.className = "mcp-head";
          const title = doc.createElement("strong");
          title.textContent = `Receipt ${receipt.receiptId}`;
          const badge = doc.createElement("span");
          badge.className = verified ? "mcp-badge mcp-badge-ok" : "mcp-badge mcp-badge-err";
          badge.textContent = verified ? "SHA-256 Verified" : "Integrity Mismatch";
          head.append(title, badge);

          const detail = doc.createElement("p");
          detail.className = "why";
          detail.textContent =
            `${receipt.executedAt} · ${receipt.reason} · ` +
            `Digests: ${receipt.targetIdDigests.length} · ` +
            `Hypergraph purged: ${receipt.surfaces.provenanceHypergraph.totalPurgedNodes} · ` +
            `SQLite purged: ${receipt.surfaces.sqliteAndVectors.purgedMemoryCount} · ` +
            `Hash: ${receipt.receiptHash.slice(0, 16)}…`;

          card.append(head, detail);
          return card;
        }),
    );
  };

  const refreshSnapshot = async (): Promise<void> => {
    try {
      const snap = await memApi.snapshot({ limit: 30 });
      renderSnapshot(snap);
    } catch (err: unknown) {
      if (statusText) {
        statusText.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  };

  const refreshReceipts = async (): Promise<void> => {
    try {
      const list = await erasureApi.listReceipts();
      renderReceipts(list);
    } catch (err: unknown) {
      if (erasureStatusEl) {
        erasureStatusEl.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  };

  const refreshAll = async (): Promise<void> => {
    await Promise.all([refreshSnapshot(), refreshReceipts()]);
  };

  refreshBtn?.addEventListener("click", () => {
    void refreshSnapshot();
  });

  addSubmitBtn?.addEventListener("click", async () => {
    const tier = addTierEl?.value === "episodic" ? "episodic" : "core";
    const keyOrEntity = addKeyEl?.value.trim() ?? "";
    const value = addValEl?.value.trim() ?? "";
    if (!keyOrEntity || !value) {
      if (addFeedbackEl) addFeedbackEl.textContent = "Enter both key/entity and value.";
      return;
    }
    if (addSubmitBtn) addSubmitBtn.disabled = true;
    try {
      const res = await memApi.addFact({
        tier,
        keyOrEntity,
        value,
      });
      if (!res.ok) {
        if (addFeedbackEl) addFeedbackEl.textContent = res.error;
      } else {
        if (addFeedbackEl) addFeedbackEl.textContent = `Saved (${res.id}).`;
        if (addKeyEl) addKeyEl.value = "";
        if (addValEl) addValEl.value = "";
        renderSnapshot(res.snapshot);
      }
    } catch (err: unknown) {
      if (addFeedbackEl) {
        addFeedbackEl.textContent = err instanceof Error ? err.message : String(err);
      }
    } finally {
      if (addSubmitBtn) addSubmitBtn.disabled = false;
    }
  });

  timelineSearchBtn?.addEventListener("click", async () => {
    const query = timelineQueryEl?.value.trim() ?? "";
    try {
      const events = await memApi.queryTimeline({
        ...(query ? { query } : {}),
        includeSuperseded: true,
        limit: 30,
      });
      renderTimelineRows(events);
    } catch (err: unknown) {
      if (statusText) {
        statusText.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  });

  for (const field of [erasureQueryEl, erasureIdEl, erasureCompEl, erasureReasonEl]) {
    field?.addEventListener("input", () => {
      if (pendingErasureRequest) {
        clearErasurePreview();
      }
    });
  }

  erasureRunBtn?.addEventListener("click", async () => {
    const queryToken = erasureQueryEl?.value.trim() ?? "";
    const targetId = erasureIdEl?.value.trim() ?? "";
    const compartmentId = erasureCompEl?.value.trim() ?? "";
    const reason = erasureReasonEl?.value.trim() || "Owner requested 7-surface erasure";

    if (!queryToken && !targetId && !compartmentId) {
      clearErasurePreview();
      if (erasureStatusEl) {
        erasureStatusEl.textContent = "Enter a target query/token, target ID, or compartment ID.";
      }
      return;
    }

    const request = {
      ...(targetId ? { targetIds: [targetId] } : {}),
      ...(queryToken ? { matchTokens: [queryToken] } : {}),
      ...(compartmentId ? { compartmentId } : {}),
      reason,
    };

    if (erasureRunBtn) erasureRunBtn.disabled = true;
    clearErasurePreview();
    try {
      const res = await erasureApi.preview({
        ...(targetId ? { targetIds: [targetId] } : {}),
        ...(queryToken ? { matchTokens: [queryToken] } : {}),
        ...(compartmentId ? { compartmentId } : {}),
      });
      if (!res.ok) {
        if (erasureStatusEl) erasureStatusEl.textContent = `Preview failed: ${res.error}`;
        return;
      }
      const c = res.preview.counts;
      pendingErasureRequest = request;
      if (erasurePreviewSummary) {
        erasurePreviewSummary.textContent =
          `Preview: ${c.totalMatches} match(es) will be erased — ` +
          `${c.memoryFacts} memory note(s), ${c.memoryEdges} graph edge(s), ` +
          `${c.episodes} episode(s), ${c.turns} turn(s), ` +
          `${c.conversationExchanges ?? 0} live conversation exchange(s), ` +
          `${c.journalTurns ?? 0} journal turn(s), ${c.companionEntries ?? 0} companion-state slot(s), ` +
          `${c.memoryOsNodes} Memory OS node(s), ${c.vcrCassettes} VCR cassette(s), ` +
          [`${c.evalLogLines} eval log line(s)`, ...describeWordPlaceCounts(c.places)].join(", ") +
          ". Confirm to execute permanent erasure." +
          [describeKeptPlaces(res.preview.kept ?? []), queryToken ? WHAT_AN_ERASE_LOOKS_FOR : null]
            .map((text) => (text === null ? "" : ` ${text}`))
            .join("");
      }
      if (erasurePreviewExcerpts) {
        const items = res.preview.excerpts.map((ex) => {
          const li = doc.createElement("li");
          li.textContent = `[${ex.surface}] ${ex.snippet}`;
          return li;
        });
        erasurePreviewExcerpts.replaceChildren(...items);
      }
      if (erasurePreviewBox) erasurePreviewBox.hidden = false;
      if (erasureStatusEl) {
        erasureStatusEl.textContent =
          `Preview ready (${c.totalMatches} match(es)). Nothing has been erased yet.`;
      }
    } catch (err: unknown) {
      if (erasureStatusEl) {
        erasureStatusEl.textContent = err instanceof Error ? err.message : String(err);
      }
    } finally {
      if (erasureRunBtn) erasureRunBtn.disabled = false;
    }
  });

  erasureCancelBtn?.addEventListener("click", () => {
    clearErasurePreview();
    if (erasureStatusEl) {
      erasureStatusEl.textContent = "Erasure canceled — nothing was deleted.";
    }
  });

  erasureConfirmBtn?.addEventListener("click", async () => {
    const request = pendingErasureRequest;
    if (!request) return;
    if (erasureConfirmBtn) erasureConfirmBtn.disabled = true;
    if (erasureCancelBtn) erasureCancelBtn.disabled = true;
    if (erasureRunBtn) erasureRunBtn.disabled = true;
    try {
      const res = await erasureApi.run(request);
      clearErasurePreview();
      const keptPlaces = res.ok
        ? describeKeptPlaces(res.receipt.surfaces.wordPlaces?.kept ?? [])
        : null;
      const kept = keptPlaces === null ? "" : ` ${keptPlaces}`;
      if (!res.ok) {
        if (erasureStatusEl) erasureStatusEl.textContent = `Erasure failed: ${res.error}`;
      } else if (!res.complete || res.residualSurfaces > 0 || res.incompleteSurfaces.length > 0) {
        const unchecked = describeUncheckedCopies(res.receipt.surfaces);
        const cleared = res.residualSurfaces === 0 && res.incompleteSurfaces.length === 0;
        const missingList =
          res.incompleteSurfaces.length > 0
            ? res.incompleteSurfaces.join(", ")
            : `${res.residualSurfaces}/${res.totalSurfaces} surfaces residual`;
        if (erasureStatusEl) {
          erasureStatusEl.textContent =
            cleared && unchecked !== null
              ? `Erased, but not everything could be checked. ${unchecked}${kept} (Receipt ${res.receipt.receiptId}.)`
              : `Not erased — try again (${missingList} could not be cleared · ` +
                `Receipt ${res.receipt.receiptId}).${unchecked === null ? "" : ` ${unchecked}`}`;
        }
        await refreshAll();
      } else {
        if (erasureStatusEl) {
          erasureStatusEl.textContent =
            `Verified 7-surface erasure complete (${res.residualSurfaces}/${res.totalSurfaces} surfaces residual · ` +
            `Receipt ${res.receipt.receiptId} · ${res.verified ? "SHA-256 verified" : "unverified"}).${kept}`;
        }
        if (erasureQueryEl) erasureQueryEl.value = "";
        if (erasureIdEl) erasureIdEl.value = "";
        await refreshAll();
      }
    } catch (err: unknown) {
      clearErasurePreview();
      if (erasureStatusEl) {
        erasureStatusEl.textContent = err instanceof Error ? err.message : String(err);
      }
    } finally {
      if (erasureConfirmBtn) erasureConfirmBtn.disabled = false;
      if (erasureCancelBtn) erasureCancelBtn.disabled = false;
      if (erasureRunBtn) erasureRunBtn.disabled = false;
    }
  });

  erasureRefreshBtn?.addEventListener("click", () => {
    void refreshReceipts();
  });

  anlifeExportBtn?.addEventListener("click", async () => {
    const passphrase = anlifePassEl?.value ?? "";
    const outputPath = anlifePathEl?.value.trim() || undefined;
    if (anlifeExportBtn) anlifeExportBtn.disabled = true;
    try {
      const res = await anlifeApi.exportBundle({
        passphrase,
        ...(outputPath ? { outputPath } : {}),
      });
      if (res.ok) {
        if (anlifeStatusEl) {
          anlifeStatusEl.textContent =
            `Exported ${res.summary.schema} (${res.summary.bundleId}) to ${res.summary.outputPath} · ` +
            `SHA-256: ${res.summary.manifestSha256.slice(0, 16)}… · ` +
            `${res.summary.counts.coreFacts} core / ${res.summary.counts.episodicEvents} episodic.`;
        }
      } else if (res.canceled) {
        if (anlifeStatusEl) anlifeStatusEl.textContent = "Export canceled.";
      } else {
        if (anlifeStatusEl) anlifeStatusEl.textContent = `Export failed: ${res.error ?? "Unknown error"}`;
      }
    } catch (err: unknown) {
      if (anlifeStatusEl) {
        anlifeStatusEl.textContent = err instanceof Error ? err.message : String(err);
      }
    } finally {
      if (anlifeExportBtn) anlifeExportBtn.disabled = false;
    }
  });

  anlifeImportBtn?.addEventListener("click", async () => {
    const passphrase = anlifePassEl?.value ?? "";
    const inputPath = anlifePathEl?.value.trim() || undefined;
    if (anlifeImportBtn) anlifeImportBtn.disabled = true;
    try {
      const res = await anlifeApi.importBundle({
        passphrase,
        ...(inputPath ? { inputPath } : {}),
      });
      if (res.ok) {
        if (anlifeStatusEl) {
          anlifeStatusEl.textContent =
            `Imported ${res.summary.schema} (${res.summary.bundleId}) · ` +
            `SHA-256: ${res.summary.manifestSha256.slice(0, 16)}… · ` +
            `Core facts: ${res.summary.importedStats.coreFactCount}, Anti-resurrection digests: ${res.summary.antiResurrectionDigestsCount}.`;
        }
        await refreshAll();
      } else if (res.canceled) {
        if (anlifeStatusEl) anlifeStatusEl.textContent = "Import canceled.";
      } else {
        if (anlifeStatusEl) anlifeStatusEl.textContent = `Import failed: ${res.error ?? "Unknown error"}`;
      }
    } catch (err: unknown) {
      if (anlifeStatusEl) {
        anlifeStatusEl.textContent = err instanceof Error ? err.message : String(err);
      }
    } finally {
      if (anlifeImportBtn) anlifeImportBtn.disabled = false;
    }
  });

  if (options.autoLoad) {
    void refreshAll();
    void refreshExclusions();
  }

  return {
    refreshAll: async () => {
      await Promise.all([refreshAll(), refreshExclusions()]);
    },
  };
}
