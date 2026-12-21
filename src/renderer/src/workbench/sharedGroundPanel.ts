import {
  AGENCY_MODES,
  SHARED_GROUND_CATEGORIES,
  type AgencyMode,
  type CausalGroundActionResult,
  type CausalGroundSnapshotView,
  type CausalGroundWorkbenchBridge,
  type SharedGroundCategory,
} from "../../../shared/v91CausalGroundIpc.ts";
import { el } from "./dom.ts";

/**
 * Pure-DOM Workbench *Shared Ground & Causality* panel
 * (`src/renderer/src/workbench/sharedGroundPanel.ts`).
 *
 * Built strictly with `document.createElement` + `textContent` (zero unsafe DOM HTML sinks).
 * Displays:
 * 1. Inspectable Symbolic Shared-Ground Ledger rows (`user_seen_artifacts`, `active_goals`,
 *    `declared_constraints`, `unseen_agent_findings`) with working inline Edit, Delete,
 *    Mark Seen, and Add Row controls (every row carries `editable=true, deletable=true, sourceEventId`).
 * 2. Selective `CMI` Causal Memory Gate counters (rejected poison/contradiction/stale + p50/p95 ms).
 * 3. Empirical `CausalCompose` learned `do(action) -> effect` tool-effect edges.
 * 4. Adaptive Anti-Deskilling Agency Slider mode badge, scaffolding level, and local-only
 *    cognitive-offloading vs. unaided accuracy ratio (`0` outbound telemetry).
 */

export interface SharedGroundPanelUiState {
  editingId: string | null;
  editingDraftSummary: string;
  draftCategory: SharedGroundCategory;
  draftKey: string;
  draftSummary: string;
}

export interface SharedGroundPanelDeps {
  readonly causalGround: CausalGroundWorkbenchBridge;
  setStatus(msg: string): void;
  refresh(): Promise<void>;
}

const CATEGORY_LABELS: Readonly<Record<SharedGroundCategory, string>> = {
  user_seen_artifacts: "User-Seen Artifacts",
  active_goals: "Active Goals",
  declared_constraints: "Declared Constraints",
  unseen_agent_findings: "Unseen Agent Findings",
};

const AGENCY_LABELS: Readonly<Record<AgencyMode, string>> = {
  delegate: "Delegate (End-to-End)",
  copilot: "Co-Pilot (Balanced Default)",
  socratic_mentor: "Socratic Mentor (Fading Scaffolding)",
};

function badge(text: string, ok: boolean | null, id?: string): HTMLSpanElement {
  const cls =
    ok === true
      ? "wb-badge wb-badge-ok"
      : ok === false
        ? "wb-badge wb-badge-warn"
        : "wb-badge";
  const node = el("span", cls, text);
  if (id) node.id = id;
  return node;
}

function button(id: string, text: string, cls = "btn-secondary"): HTMLButtonElement {
  const b = el("button", cls, text);
  if (id) b.id = id;
  b.type = "button";
  return b;
}

function formatPct(ratio: number | null): string {
  if (ratio === null) return "—";
  return `${(ratio * 100).toFixed(1)}%`;
}

export function renderWorkbenchSharedGroundPanel(
  container: HTMLElement,
  snapshot: CausalGroundSnapshotView,
  uiState: SharedGroundPanelUiState,
  deps: SharedGroundPanelDeps,
): void {
  container.replaceChildren();
  const root = el("div", "wb-stack");
  root.id = "shared-ground-root";

  const act = (fn: () => Promise<CausalGroundActionResult>, after?: () => void) => async () => {
    try {
      const res = await fn();
      after?.();
      deps.setStatus(res.message);
      renderWorkbenchSharedGroundPanel(container, res.snapshot, uiState, deps);
    } catch (error) {
      deps.setStatus(error instanceof Error ? error.message : String(error));
      await deps.refresh();
    }
  };

  if (snapshot.vaultLocked) {
    const banner = el(
      "div",
      "wb-card",
      "Encrypted vault is locked. Shared-Ground rows, CMI rejections, CausalCompose edges, and Agency ratios are redacted fail-closed until unlocked.",
    );
    banner.id = "sg-locked-banner";
    root.append(banner);
  }

  // 1. Overview, Agency Mode & Anti-Deskilling Telemetry Card
  const agencyCard = el("div", "wb-card");
  agencyCard.id = "sg-agency-card";
  agencyCard.append(
    el("h2", undefined, "Shared Ground, Causal Memory (CMI) & Anti-Deskilling Agency"),
  );

  const badgeRow = el("div", "wb-row");
  badgeRow.append(
    badge(
      `Agency Mode: ${AGENCY_LABELS[snapshot.agency.agencyMode]}`,
      true,
      "sg-agency-mode-badge",
    ),
    badge(
      `Scaffolding: ${snapshot.agency.scaffoldingLevel}${snapshot.agency.scaffoldingFaded ? " (faded)" : ""}`,
      true,
      "sg-scaffolding-badge",
    ),
    badge(
      `Cognitive Offloading: ${formatPct(snapshot.agency.cognitiveOffloadingRatio)} · Unaided Accuracy: ${formatPct(snapshot.agency.unaidedAccuracy)} (0 outbound telemetry)`,
      snapshot.agency.hasSamples ? true : null,
      "sg-offloading-badge",
    ),
    badge(
      snapshot.storage.persisted
        ? `${snapshot.storage.sealedFile} (${snapshot.storage.sealedBytes} B sealed)`
        : `${snapshot.storage.sealedFile} (0 cold-boot writes)`,
      true,
      "sg-storage-badge",
    ),
  );
  agencyCard.append(badgeRow);

  const agencyControls = el("div", "wb-row");
  const modeSelect = el("select");
  modeSelect.id = "sg-agency-mode-select";
  modeSelect.setAttribute("aria-label", "Agency collaboration mode");
  for (const mode of AGENCY_MODES) {
    const opt = el("option", undefined, AGENCY_LABELS[mode]);
    opt.value = mode;
    if (mode === snapshot.agency.agencyMode) opt.selected = true;
    modeSelect.append(opt);
  }
  modeSelect.disabled = snapshot.vaultLocked;
  modeSelect.addEventListener("change", () => {
    void act(() => deps.causalGround.setAgencyMode(modeSelect.value as AgencyMode))();
  });

  const selfTestBtn = button(
    "sg-selftest-btn",
    "Run Live CMI & CausalCompose Check",
    "btn-primary",
  );
  selfTestBtn.disabled = snapshot.vaultLocked;
  selfTestBtn.addEventListener("click", () => {
    void act(() => deps.causalGround.runSelfTest())();
  });

  agencyControls.append(el("label", "wb-muted", "Agency Slider:"), modeSelect, selfTestBtn);
  agencyCard.append(agencyControls);

  const summaryLine = el(
    "p",
    "wb-muted",
    snapshot.lastSelfTestSummary ??
      "Transparent symbolic Shared Ground tracks only explicit artifacts, goals, constraints, and unseen findings (zero covert profiling; every row editable & deletable).",
  );
  summaryLine.id = "sg-selftest-line";
  agencyCard.append(summaryLine);
  root.append(agencyCard);

  // 2. Inspectable Symbolic Shared-Ground Ledger Card (Add + Inline Edit + Delete)
  const ledgerCard = el("div", "wb-card");
  ledgerCard.id = "sg-ledger-card";
  ledgerCard.append(
    el(
      "h3",
      undefined,
      `Inspectable Symbolic Shared-Ground Ledger (${snapshot.sharedGround.entryCount} rows · ${snapshot.sharedGround.unseenFindingCount} unseen findings)`,
    ),
  );

  const addForm = el("form", "wb-row");
  addForm.id = "sg-add-form";
  const catSelect = el("select");
  catSelect.id = "sg-add-category";
  catSelect.setAttribute("aria-label", "Shared ground category");
  for (const cat of SHARED_GROUND_CATEGORIES) {
    const opt = el("option", undefined, CATEGORY_LABELS[cat]);
    opt.value = cat;
    if (cat === uiState.draftCategory) opt.selected = true;
    catSelect.append(opt);
  }
  catSelect.addEventListener("change", () => {
    uiState.draftCategory = catSelect.value as SharedGroundCategory;
  });

  const keyInput = el("input");
  keyInput.id = "sg-add-key";
  keyInput.type = "text";
  keyInput.maxLength = 140;
  keyInput.placeholder = "Key (e.g. constraint:no-force-push)";
  keyInput.value = uiState.draftKey;
  keyInput.addEventListener("input", () => {
    uiState.draftKey = keyInput.value;
  });

  const sumInput = el("input");
  sumInput.id = "sg-add-summary";
  sumInput.type = "text";
  sumInput.maxLength = 500;
  sumInput.placeholder = "Transparent summary (editable & deletable)";
  sumInput.value = uiState.draftSummary;
  sumInput.addEventListener("input", () => {
    uiState.draftSummary = sumInput.value;
  });

  const addBtn = el("button", "btn-secondary", "Add Row");
  addBtn.id = "sg-add-submit";
  addBtn.type = "submit";
  if (snapshot.vaultLocked) {
    catSelect.disabled = true;
    keyInput.disabled = true;
    sumInput.disabled = true;
    addBtn.disabled = true;
  }
  addForm.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const key = keyInput.value.trim();
    const summary = sumInput.value.trim();
    if (!key || !summary) {
      deps.setStatus("Enter both a Shared-Ground key and summary.");
      return;
    }
    void act(
      () =>
        deps.causalGround.upsertEntry({
          category: catSelect.value as SharedGroundCategory,
          key,
          summary,
          sourceEventId: `wb-user-${Date.now()}`,
        }),
      () => {
        uiState.draftKey = "";
        uiState.draftSummary = "";
      },
    )();
  });
  addForm.append(catSelect, keyInput, sumInput, addBtn);
  ledgerCard.append(addForm);

  const ledgerList = el("ul", "wb-list");
  ledgerList.id = "sg-entries-list";
  if (snapshot.sharedGround.entries.length === 0) {
    ledgerList.append(
      el(
        "li",
        "wb-muted",
        "No Shared-Ground entries yet. Add a goal/constraint above or run a live verification check.",
      ),
    );
  } else {
    for (const entry of snapshot.sharedGround.entries) {
      const li = el("li", "wb-list-item");
      li.dataset["entryId"] = entry.id;

      const top = el("div", "wb-row");
      top.append(
        badge(
          CATEGORY_LABELS[entry.category],
          entry.category === "unseen_agent_findings" && !entry.seenByUser ? false : true,
        ),
        el("strong", undefined, entry.key),
        el(
          "span",
          "wb-muted",
          `sourceEventId=${entry.sourceEventId} · editable=${String(entry.editable)} · deletable=${String(entry.deletable)}`,
        ),
      );
      li.append(top);

      if (uiState.editingId === entry.id) {
        const editRow = el("div", "wb-row");
        const editInput = el("input");
        editInput.id = `sg-edit-input-${entry.id}`;
        editInput.type = "text";
        editInput.maxLength = 500;
        editInput.value = uiState.editingDraftSummary;
        editInput.addEventListener("input", () => {
          uiState.editingDraftSummary = editInput.value;
        });
        const saveBtn = button(`sg-save-btn-${entry.id}`, "Save", "btn-primary");
        saveBtn.addEventListener("click", () => {
          const nextSummary = editInput.value.trim();
          if (!nextSummary) {
            deps.setStatus("Edited summary cannot be empty.");
            return;
          }
          void act(
            () => deps.causalGround.editEntry({ id: entry.id, summary: nextSummary }),
            () => {
              uiState.editingId = null;
              uiState.editingDraftSummary = "";
            },
          )();
        });
        const cancelBtn = button(`sg-cancel-edit-btn-${entry.id}`, "Cancel");
        cancelBtn.addEventListener("click", () => {
          uiState.editingId = null;
          uiState.editingDraftSummary = "";
          renderWorkbenchSharedGroundPanel(container, snapshot, uiState, deps);
        });
        editRow.append(editInput, saveBtn, cancelBtn);
        li.append(editRow);
      } else {
        const body = el("div", undefined, entry.summary);
        body.dataset["entrySummary"] = entry.id;
        li.append(body);

        const actions = el("div", "wb-row");
        const editBtn = button(`sg-edit-btn-${entry.id}`, "Edit");
        editBtn.disabled = snapshot.vaultLocked;
        editBtn.addEventListener("click", () => {
          uiState.editingId = entry.id;
          uiState.editingDraftSummary = entry.summary;
          renderWorkbenchSharedGroundPanel(container, snapshot, uiState, deps);
        });

        const deleteBtn = button(`sg-delete-btn-${entry.id}`, "Delete");
        deleteBtn.disabled = snapshot.vaultLocked;
        deleteBtn.addEventListener("click", () => {
          void act(() => deps.causalGround.deleteEntry(entry.id))();
        });

        actions.append(editBtn, deleteBtn);
        if (entry.category === "unseen_agent_findings" && !entry.seenByUser) {
          const seenBtn = button(`sg-seen-btn-${entry.id}`, "Mark Seen");
          seenBtn.disabled = snapshot.vaultLocked;
          seenBtn.addEventListener("click", () => {
            void act(() => deps.causalGround.markFindingsSeen([entry.id]))();
          });
          actions.append(seenBtn);
        }
        li.append(actions);
      }

      ledgerList.append(li);
    }
  }
  ledgerCard.append(ledgerList);
  root.append(ledgerCard);

  // 3. Selective CMI Causal Memory Gating Card
  const cmiCard = el("div", "wb-card");
  cmiCard.id = "sg-cmi-card";
  cmiCard.append(el("h3", undefined, "Selective CMI Causal Memory Gate (< 150 ms p95 target)"));
  const cmiLine = el(
    "p",
    undefined,
    snapshot.cmi.hasSamples
      ? `Evaluated: ${snapshot.cmi.totalEvaluated} · Selective Triggered: ${snapshot.cmi.selectiveTriggeredCount} · Accepted: ${snapshot.cmi.acceptedCount} · Rejected Poison: ${snapshot.cmi.rejectedPoisonCount} · Contradictions: ${snapshot.cmi.rejectedContradictionCount} · Stale: ${snapshot.cmi.rejectedStaleCount} · Latency p50=${snapshot.cmi.p50Ms ?? 0} ms, p95=${snapshot.cmi.p95Ms ?? 0} ms`
      : "No CMI gating evaluations recorded yet (runs automatically on low-provenance or cross-session recall).",
  );
  cmiLine.id = "sg-cmi-stats-line";
  cmiCard.append(cmiLine);

  const cmiList = el("ul", "wb-list");
  cmiList.id = "sg-cmi-rejections-list";
  if (snapshot.cmi.recentRejections.length === 0) {
    cmiList.append(el("li", "wb-muted", "No rejected memory candidates logged yet."));
  } else {
    for (const rej of snapshot.cmi.recentRejections.slice(0, 12)) {
      const li = el("li", "wb-list-item");
      const top = el("div", "wb-row");
      top.append(
        badge(rej.rejectionCode, false),
        el("strong", undefined, `${rej.candidateId} (${rej.provenanceTag})`),
        el("span", "wb-muted", `stability=${rej.stabilityScore} · ${rej.latencyMs} ms`),
      );
      li.append(top, el("div", "wb-muted", rej.reason));
      cmiList.append(li);
    }
  }
  cmiCard.append(cmiList);
  root.append(cmiCard);

  // 4. Empirical CausalCompose Tool-Effect Graph Card
  const ccCard = el("div", "wb-card");
  ccCard.id = "sg-causal-compose-card";
  ccCard.append(
    el(
      "h3",
      undefined,
      `Empirical CausalCompose Tool-Effect Graph (${snapshot.causalCompose.edgeCount} edges · ${snapshot.causalCompose.totalObservations} observations)`,
    ),
  );
  const ccList = el("ul", "wb-list");
  ccList.id = "sg-causal-edges-list";
  if (snapshot.causalCompose.edges.length === 0) {
    ccList.append(
      el(
        "li",
        "wb-muted",
        "No do(action) -> effect edges learned yet. Real tool and Durable HTN executions populate this graph automatically.",
      ),
    );
  } else {
    for (const edge of snapshot.causalCompose.edges.slice(0, 20)) {
      const li = el("li", "wb-list-item");
      const row = el("div", "wb-row");
      row.append(
        badge(`do(${edge.actionKey}) -> ${edge.effectKey}`, true),
        el(
          "span",
          "wb-muted",
          `p=${edge.confidence} · obs=${edge.observationCount} (ok=${edge.successCount}, fail=${edge.failureCount}) · ${edge.provenance} · ${edge.sourceEventId}`,
        ),
      );
      li.append(row);
      ccList.append(li);
    }
  }
  ccCard.append(ccList);
  root.append(ccCard);

  container.append(root);
}
