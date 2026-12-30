import type { MasteryLevel } from "../../../core/lessonFading.ts";
import {
  formatProjectErasureSummary,
  summarizeExecutedErasureSurfaces,
} from "../../../shared/erasureSurfaceSummary.ts";
import type {
  ProjectGraphEraseResponse,
  ProjectGraphWorkbenchBridge,
  ProjectGraphWorkbenchSnapshot,
} from "../../../shared/v64ProjectGraphIpc.ts";
import { el } from "./dom.ts";

/**
 * Live Workbench *Project Timeline & Graph* Panel
 * (`src/renderer/src/workbench/projectTimelineGraph.ts`).
 *
 * Interactive controls backed by `projectGraph` IPC (`owner_projects` compartment):
 * 1. Bi-Temporal Facts Timeline: browse active vs. superseded facts with valid/ingestion
 *    timestamps, add/supersede facts, and run point-in-time `asOfValid` time-travel queries.
 * 2. RepoGraph AST Symbol Graph & Linked Resolution Episodes: index workspace AST, query
 *    definitions/callers/callees/imports, and inspect recurring build/linker Resolution Episodes.
 * 3. Contingent Fading-Scaffolding Mastery (`L0`–`L3`): inspect, edit, reset per-skill mastery
 *    levels + explicit "Show full solution" opt-in toggle (default OFF; Anti-Collapse protected).
 * 4. 1-Click Erase Project: executes cryptographic erasure and renders the
 *    verified SHA-256 `ErasureCascadeReceipt` with `0` residual rows.
 *
 * Pure DOM construction (`document.createElement` / `textContent`), zero unsafe HTML sinks.
 */

export interface ProjectTimelineGraphUiState {
  selectedProjectId: string;
  showSuperseded: boolean;
  lastSymbolQueryOutput: string | null;
  lastEraseReceipt: ProjectGraphEraseResponse | null;
  /** The project she asks about before erasing it, and what would go. */
  eraseQuestion: { projectId: string; text: string } | null;
}

const MASTERY_OPTIONS: readonly MasteryLevel[] = ["L0", "L1", "L2", "L3"];

function formatTs(iso: string | null | undefined): string {
  if (!iso) return "open";
  return iso.length > 19 ? `${iso.slice(0, 19)}Z` : iso;
}

export function renderWorkbenchProjectTimelineGraphPanel(
  container: HTMLElement,
  snapshot: ProjectGraphWorkbenchSnapshot,
  uiState: ProjectTimelineGraphUiState,
  ops: {
    projectGraph: ProjectGraphWorkbenchBridge;
    setStatus(msg: string): void;
    refresh(projectId?: string): Promise<void>;
  },
): void {
  const wrap = el("div", "stack");
  wrap.id = "project-timeline-graph-root";

  const activeProjectId =
    uiState.selectedProjectId ||
    snapshot.projects[0]?.projectId ||
    "default-project";

  // 1. Overview & Project Scope Card
  const headerCard = el("div", "card stack");
  const topRow = el("div", "row-between");
  topRow.append(
    el("strong", undefined, "Bi-Temporal Project & Codebase Knowledge Graph (owner_projects)"),
    el(
      "span",
      `badge ${snapshot.locked ? "critical" : "ok"}`,
      snapshot.locked ? "Vault Locked (Read-Only)" : "Sealed in project-knowledge-graph.enc",
    ),
  );
  headerCard.append(
    topRow,
    el(
      "p",
      "muted",
      "Tracks active and superseded project facts with valid time + ingestion provenance, RepoGraph AST symbols/callers/callees, recurring Resolution Episodes, and contingent L0–L3 Mastery fading with deterministic Anti-Collapse.",
    ),
  );

  const metricsRow = el("div", "btn-row");
  metricsRow.append(
    el("span", "badge", `Projects: ${snapshot.projects.length}`),
    el("span", "badge ok", `Active Facts: ${snapshot.activeFacts.length}`),
    el("span", "badge warn", `Superseded History: ${snapshot.supersededFacts.length}`),
    el("span", "badge", `Resolution Episodes: ${snapshot.resolutionEpisodes.length}`),
    el("span", "badge", `Mastery Skills: ${snapshot.masteryRecords.length}`),
    el("span", "badge", `Local MCP Tools: ${snapshot.mcpTools.length}`),
  );
  headerCard.append(metricsRow);

  const projectBar = el("div", "toolbar");
  const projectInput = document.createElement("input");
  projectInput.id = "pg-project-id-input";
  projectInput.type = "text";
  projectInput.value = activeProjectId;
  projectInput.placeholder = "project-id (e.g. aetherfall-ue5)";
  projectInput.setAttribute("aria-label", "Project identifier");

  const filterBtn = el("button", undefined, "Filter Project");
  filterBtn.id = "pg-filter-project-btn";
  filterBtn.type = "button";
  filterBtn.addEventListener("click", async () => {
    filterBtn.disabled = true;
    try {
      uiState.selectedProjectId = projectInput.value.trim();
      await ops.refresh(uiState.selectedProjectId || undefined);
      ops.setStatus(
        uiState.selectedProjectId
          ? `Filtered Project Timeline & Graph to ${uiState.selectedProjectId}.`
          : "Showing all projects in owner_projects.",
      );
    } catch (err) {
      ops.setStatus(err instanceof Error ? err.message : String(err));
    } finally {
      filterBtn.disabled = false;
    }
  });

  const indexBtn = el("button", "btn-primary", "Index Workspace AST");
  indexBtn.id = "pg-index-workspace-btn";
  indexBtn.type = "button";
  indexBtn.disabled = snapshot.locked;
  indexBtn.addEventListener("click", async () => {
    const pid = projectInput.value.trim() || "default-project";
    uiState.selectedProjectId = pid;
    indexBtn.disabled = true;
    try {
      const res = await ops.projectGraph.indexWorkspace({ projectId: pid });
      if (res.ok && res.summary) {
        ops.setStatus(
          `Indexed ${res.summary.fileCount} files, ${res.summary.symbolCount} AST symbols, ${res.summary.edgeCount} edges (${res.summary.parserBackend}).`,
        );
      } else {
        ops.setStatus(res.error ?? "AST workspace indexing failed.");
      }
      await ops.refresh(pid);
    } finally {
      indexBtn.disabled = snapshot.locked;
    }
  });

  const confirmBox = el("div", "list-row stack");
  confirmBox.id = "pg-erase-confirm-box";
  confirmBox.hidden = !uiState.eraseQuestion;
  const confirmSummary = el("p", "muted", uiState.eraseQuestion?.text ?? "");
  confirmSummary.id = "pg-erase-confirm-summary";
  const confirmActions = el("div", "row");
  const confirmEraseBtn = el("button", "btn-danger", "Confirm Erase");
  confirmEraseBtn.id = "pg-erase-confirm-btn";
  confirmEraseBtn.type = "button";
  const cancelEraseBtn = el("button", "btn", "Cancel");
  cancelEraseBtn.id = "pg-erase-cancel-btn";
  cancelEraseBtn.type = "button";
  confirmActions.append(confirmEraseBtn, cancelEraseBtn);
  confirmBox.append(confirmSummary, confirmActions);
  // Kept with the page's state: the page is drawn anew whenever something changes, and the
  // question has to stand until it is answered.
  const askToErase = (question: { projectId: string; text: string } | null): void => {
    uiState.eraseQuestion = question;
    // Drawn anew while the numbers were being counted: the question belongs on the page he sees.
    const box = container.querySelector<HTMLElement>("#pg-erase-confirm-box") ?? confirmBox;
    box.hidden = question === null;
    (box.querySelector("#pg-erase-confirm-summary") ?? confirmSummary).textContent = question?.text ?? "";
  };
  const whatWouldGo = async (pid: string): Promise<{ ok: true; text: string } | { ok: false; error: string }> => {
    if (typeof ops.projectGraph.previewEraseProject !== "function") {
      return { ok: true, text: `Erase project "${pid}" by project ID/tag only?` };
    }
    const { ok, preview, error } = await ops.projectGraph.previewEraseProject({ projectId: pid });
    if (!ok || !preview) return { ok: false, error: error ?? "Could not preview project erasure." };
    const c = preview.counts;
    return {
      ok: true,
      text:
        `Erase project "${pid}" by project ID/tag only (unrelated memories are kept)? ` +
        `${c.projectGraphFacts ?? 0} fact node(s), ${c.projectGraphSymbols ?? 0} AST symbol(s), ` +
        `${c.projectGraphEpisodes ?? 0} resolution episode(s), ${c.projectGraphMastery ?? 0} mastery record(s), ` +
        `${c.memoryFacts} project-scoped memory note(s), ${c.memoryOsNodes} Memory OS node(s).`,
    };
  };
  cancelEraseBtn.addEventListener("click", () => {
    askToErase(null);
    ops.setStatus("Project erasure canceled.");
  });
  confirmEraseBtn.addEventListener("click", async () => {
    const pid = uiState.eraseQuestion?.projectId;
    if (!pid) return;
    confirmEraseBtn.disabled = true;
    try {
      // The question may have stood for a while: what he agrees to is what goes.
      const now = await whatWouldGo(pid);
      if (now.ok && now.text !== uiState.eraseQuestion?.text) {
        askToErase({ projectId: pid, text: now.text });
        ops.setStatus(`"${pid}" has changed since you were asked. Read the numbers again, then click Confirm Erase.`);
        return;
      }
      const res = await ops.projectGraph.eraseProject({
        projectId: pid,
        reason: `Workbench confirmed project erasure for ${pid}`,
      });
      uiState.lastEraseReceipt = res;
      askToErase(null);
      ops.setStatus(
        res.ok
          ? formatProjectErasureSummary(pid, res.receipt, res.residualRows)
          : (res.error ?? "Project erasure failed."),
      );
      await ops.refresh();
    } finally {
      confirmEraseBtn.disabled = false;
    }
  });

  const eraseBtn = el("button", "btn-danger", "Erase Project");
  eraseBtn.id = "pg-erase-project-btn";
  eraseBtn.type = "button";
  eraseBtn.disabled = snapshot.locked;
  eraseBtn.addEventListener("click", async () => {
    const pid = projectInput.value.trim();
    if (!pid) {
      ops.setStatus("Enter a Project ID before running project erasure.");
      return;
    }
    eraseBtn.disabled = true;
    try {
      const asked = await whatWouldGo(pid);
      if (!asked.ok) {
        ops.setStatus(asked.error);
        return;
      }
      askToErase({ projectId: pid, text: asked.text });
      ops.setStatus(`Read what would go from "${pid}", then click Confirm Erase.`);
    } finally {
      eraseBtn.disabled = snapshot.locked;
    }
  });

  projectBar.append(projectInput, filterBtn, indexBtn, eraseBtn);
  headerCard.append(projectBar, confirmBox);

  // Verified Erasure Receipt box
  const receiptBox = el("div", "stack");
  receiptBox.id = "pg-erasure-receipt";
  if (uiState.lastEraseReceipt) {
    const r = uiState.lastEraseReceipt;
    const pgSurf = r.receipt?.surfaces.projectKnowledgeGraph;
    const surfaceSummary = summarizeExecutedErasureSurfaces(r.receipt?.surfaces);
    const recCard = el("div", "list-row stack");
    const recHead = el("div", "row-between");
    recHead.append(
      el(
        "strong",
        undefined,
        `Erasure Receipt (${surfaceSummary.executedCount} surface${surfaceSummary.executedCount === 1 ? "" : "s"}) — ${r.projectId}`,
      ),
      el(
        "span",
        `badge ${r.ok && r.residualRows === 0 ? "ok" : "critical"}`,
        r.ok && r.residualRows === 0
          ? `Verified 0 residual rows`
          : `Residual rows: ${r.residualRows}`,
      ),
    );
    recCard.append(
      recHead,
      el(
        "div",
        "mono",
        `receiptId=${r.receipt?.receiptId ?? "none"} · sha256=${r.receipt?.receiptHash?.slice(0, 24) ?? "n/a"}…`,
      ),
      el(
        "div",
        "muted",
        `Executed (${surfaceSummary.executedCount}): ${surfaceSummary.executedSurfaces.join(", ") || "none"}`,
      ),
      el(
        "div",
        "muted",
        pgSurf
          ? `Purged ${pgSurf.purgedFactNodes} bi-temporal facts, ${pgSurf.purgedAstSymbols} AST symbols, ${pgSurf.purgedAstEdges} AST edges, ${pgSurf.purgedResolutionEpisodes} resolution episodes, ${pgSurf.purgedMasteryRecords} mastery records (residualRows=${pgSurf.residualRows}).`
          : (r.error ?? "Erasure receipt recorded."),
      ),
    );
    receiptBox.append(recCard);
  }
  headerCard.append(receiptBox);
  wrap.append(headerCard);

  // 2. Bi-Temporal Facts Timeline (Active vs Superseded)
  const factsCard = el("div", "card stack");
  factsCard.id = "pg-bitemporal-facts-card";
  const factsHead = el("div", "row-between");
  factsHead.append(el("h2", undefined, "Bi-Temporal Project Facts (Active vs. Superseded)"));

  const toggleHistLabel = el("label", "btn-row");
  const toggleHistCb = document.createElement("input");
  toggleHistCb.type = "checkbox";
  toggleHistCb.id = "pg-show-superseded-toggle";
  toggleHistCb.setAttribute("aria-label", "Show superseded history");
  toggleHistCb.checked = uiState.showSuperseded;
  toggleHistCb.addEventListener("change", () => {
    uiState.showSuperseded = toggleHistCb.checked;
    renderWorkbenchProjectTimelineGraphPanel(container, snapshot, uiState, ops);
  });
  toggleHistLabel.append(toggleHistCb, el("span", "muted", "Show superseded history"));
  factsHead.append(toggleHistLabel);
  factsCard.append(factsHead);

  // Quick Add / Supersede Fact form
  const factForm = el("div", "toolbar");
  const entityInput = document.createElement("input");
  entityInput.id = "pg-fact-entity";
  entityInput.type = "text";
  entityInput.placeholder = "Entity (e.g. RenderPipeline)";
  entityInput.setAttribute("aria-label", "Fact entity");

  const attrInput = document.createElement("input");
  attrInput.id = "pg-fact-attribute";
  attrInput.type = "text";
  attrInput.placeholder = "Attribute (e.g. backend)";
  attrInput.setAttribute("aria-label", "Fact attribute");

  const valInput = document.createElement("input");
  valInput.id = "pg-fact-value";
  valInput.type = "text";
  valInput.placeholder = "Value (supersedes prior active fact)";
  valInput.setAttribute("aria-label", "Fact value");

  const addFactBtn = el("button", "btn-primary", "Record Fact");
  addFactBtn.id = "pg-record-fact-btn";
  addFactBtn.type = "button";
  addFactBtn.disabled = snapshot.locked;
  addFactBtn.addEventListener("click", async () => {
    const pid = projectInput.value.trim() || activeProjectId;
    const entity = entityInput.value.trim();
    const attribute = attrInput.value.trim();
    const value = valInput.value.trim();
    if (!entity || !attribute || !value) {
      ops.setStatus("Provide entity, attribute, and value to record a bi-temporal fact.");
      return;
    }
    addFactBtn.disabled = true;
    try {
      const res = await ops.projectGraph.recordFact({
        projectId: pid,
        entity,
        attribute,
        value,
        source: "owner_direct",
      });
      if (res.ok) {
        entityInput.value = "";
        attrInput.value = "";
        valInput.value = "";
        const supCount = res.supersededIds?.length ?? 0;
        ops.setStatus(
          supCount > 0
            ? `Recorded fact ${entity}.${attribute} (superseded ${supCount} prior active fact(s)).`
            : `Recorded active fact ${entity}.${attribute}.`,
        );
        await ops.refresh(uiState.selectedProjectId || undefined);
      } else {
        ops.setStatus(res.error ?? "Failed to record fact.");
      }
    } catch (err) {
      ops.setStatus(err instanceof Error ? err.message : String(err));
    } finally {
      addFactBtn.disabled = snapshot.locked;
    }
  });
  factForm.append(entityInput, attrInput, valInput, addFactBtn);
  factsCard.append(factForm);

  const visibleFacts = uiState.showSuperseded
    ? [...snapshot.activeFacts, ...snapshot.supersededFacts]
    : [...snapshot.activeFacts];

  if (visibleFacts.length === 0) {
    factsCard.append(el("div", "muted", "No bi-temporal project facts recorded yet."));
  } else {
    for (const fact of visibleFacts) {
      const row = el("div", "list-row stack");
      const rTop = el("div", "row-between");
      rTop.append(
        el("strong", "mono", `[${fact.projectId}] ${fact.entity}.${fact.attribute} = ${fact.value}`),
        el(
          "span",
          `badge ${fact.supersededBy ? "warn" : "ok"}`,
          fact.supersededBy ? `Superseded by ${fact.supersededBy}` : "Active",
        ),
      );
      const rMeta = el(
        "div",
        "muted",
        `valid: ${formatTs(fact.validFrom)} → ${formatTs(fact.validTo)} · ingested: ${formatTs(fact.ingestedAt)} · source: ${fact.source}` +
          (fact.branch ? ` · branch: ${fact.branch}` : ""),
      );
      row.append(rTop, rMeta);
      factsCard.append(row);
    }
  }
  wrap.append(factsCard);

  // 3. RepoGraph AST Symbol Query & Linked Resolution Episodes
  const astCard = el("div", "card stack");
  astCard.id = "pg-ast-episodes-card";
  astCard.append(el("h2", undefined, "RepoGraph AST Symbol Graph & Linked Resolution Episodes"));

  if (snapshot.astSummaries.length > 0) {
    for (const ast of snapshot.astSummaries) {
      const row = el("div", "list-row row-between");
      row.append(
        el(
          "span",
          "mono",
          `${ast.projectId}: ${ast.fileCount} files · ${ast.symbolCount} symbols · ${ast.edgeCount} edges (${ast.parserBackend})`,
        ),
        el("span", "badge ok", `Indexed ${formatTs(ast.indexedAt)}`),
      );
      astCard.append(row);
    }
  } else {
    astCard.append(
      el("div", "muted", 'No AST cache indexed yet. Click "Index Workspace AST" above to parse symbols.'),
    );
  }

  const symBar = el("div", "toolbar");
  const symInput = document.createElement("input");
  symInput.id = "pg-symbol-query-input";
  symInput.type = "text";
  symInput.placeholder = "Symbol name (e.g. computeDamage or APlayerCharacter)";
  symInput.setAttribute("aria-label", "AST symbol query");

  const symBtn = el("button", "btn-primary", "Query Callers / Callees");
  symBtn.id = "pg-symbol-query-btn";
  symBtn.type = "button";
  symBtn.addEventListener("click", async () => {
    const pid = projectInput.value.trim() || activeProjectId;
    const symbolName = symInput.value.trim();
    symBtn.disabled = true;
    try {
      const res = await ops.projectGraph.querySymbols({
        projectId: pid,
        ...(symbolName ? { symbolName } : {}),
        direction: "both",
        depth: 2,
      });
      if (res.ok && res.result) {
        uiState.lastSymbolQueryOutput =
          res.result.compactContext ||
          `Matched ${res.result.matchedSymbols.length} symbol(s), ${res.result.callers.length} caller(s), ${res.result.callees.length} callee(s).`;
        ops.setStatus(
          `AST query matched ${res.result.matchedSymbols.length} symbol(s) (~${res.result.estimatedTokens} tokens vs ${res.result.fullRepoEstimatedTokens} full-repo).`,
        );
      } else {
        uiState.lastSymbolQueryOutput = res.error ?? "No matching symbols.";
        ops.setStatus(uiState.lastSymbolQueryOutput);
      }
      renderWorkbenchProjectTimelineGraphPanel(container, snapshot, uiState, ops);
    } catch (err) {
      ops.setStatus(err instanceof Error ? err.message : String(err));
    } finally {
      symBtn.disabled = false;
    }
  });
  symBar.append(symInput, symBtn);
  astCard.append(symBar);

  const symOutput = el(
    "pre",
    "mono",
    uiState.lastSymbolQueryOutput ?? "Run a symbol query to inspect definitions, callers, and callees.",
  );
  symOutput.id = "pg-symbol-query-output";
  astCard.append(symOutput);

  astCard.append(el("h3", undefined, "Resolution Episodes (Build Watch · Stories · These Two · Workflows)"));
  if (snapshot.resolutionEpisodes.length === 0) {
    astCard.append(el("div", "muted", "No linked Resolution Episodes recorded yet."));
  } else {
    for (const ep of snapshot.resolutionEpisodes) {
      const row = el("div", "list-row stack");
      const top = el("div", "row-between");
      top.append(
        el(
          "strong",
          "mono",
          `[${ep.projectId}] ${ep.errorCode ?? "ERR"} (${ep.branch ?? "default"}) — ${ep.fixSummary}`,
        ),
        el(
          "span",
          `badge ${ep.verifiedFix ? "ok" : "warn"}`,
          ep.workflowId ? `Replayable (${ep.workflowId})` : `${ep.fixSteps.length || 1} step(s)`,
        ),
      );
      row.append(
        top,
        el(
          "div",
          "muted",
          `signature: ${ep.errorSignature} · source: ${ep.source} · resolved: ${formatTs(ep.resolvedAt)} · recurrences: ${ep.recurrenceCount}`,
        ),
      );
      astCard.append(row);
    }
  }
  wrap.append(astCard);

  // 4. Contingent Fading-Scaffolding Mastery (L0–L3) & Explicit "Show full solution" Toggle
  const masteryCard = el("div", "card stack");
  masteryCard.id = "pg-mastery-card";
  masteryCard.append(
    el("h2", undefined, "Contingent Fading-Scaffolding Mastery (L0–L3) & Anti-Collapse Controls"),
    el(
      "p",
      "muted",
      "L0 New (spotlight + walkthrough) → L1 Learning (diagnostic question + 1-click highlight) → L2 Familiar (inline hotkey chip) → L3 Mastered (silent watch). Practice Mode NEVER dumps full solutions unless you explicitly enable 'Show full solution'.",
    ),
  );

  // Add/set skill mastery quick form
  const addSkillBar = el("div", "toolbar");
  const skillIdInput = document.createElement("input");
  skillIdInput.id = "pg-mastery-skill-input";
  skillIdInput.type = "text";
  skillIdInput.placeholder = "Skill ID (e.g. ue5-lnk2019-recovery)";
  skillIdInput.setAttribute("aria-label", "Skill identifier");

  const levelSelect = document.createElement("select");
  levelSelect.id = "pg-mastery-level-select";
  levelSelect.setAttribute("aria-label", "Mastery level");
  for (const lvl of MASTERY_OPTIONS) {
    const opt = document.createElement("option");
    opt.value = lvl;
    opt.textContent = lvl;
    levelSelect.append(opt);
  }

  const saveSkillBtn = el("button", "btn-primary", "Set Mastery Level");
  saveSkillBtn.id = "pg-mastery-save-btn";
  saveSkillBtn.type = "button";
  saveSkillBtn.disabled = snapshot.locked;
  saveSkillBtn.addEventListener("click", async () => {
    const skillId = skillIdInput.value.trim();
    if (!skillId) {
      ops.setStatus("Enter a Skill ID to update its L0–L3 Mastery state.");
      return;
    }
    const level = levelSelect.value as MasteryLevel;
    const pid = projectInput.value.trim() || undefined;
    saveSkillBtn.disabled = true;
    try {
      const res = await ops.projectGraph.setMastery({
        skillId,
        skillName: skillId,
        projectId: pid,
        level,
      });
      ops.setStatus(
        res.ok ? `Updated mastery for ${skillId} to ${level}.` : (res.error ?? "Failed to update mastery."),
      );
      await ops.refresh(uiState.selectedProjectId || undefined);
    } catch (err) {
      ops.setStatus(err instanceof Error ? err.message : String(err));
    } finally {
      saveSkillBtn.disabled = snapshot.locked;
    }
  });
  addSkillBar.append(skillIdInput, levelSelect, saveSkillBtn);
  masteryCard.append(addSkillBar);

  if (snapshot.masteryRecords.length === 0) {
    masteryCard.append(el("div", "muted", "No per-skill L0–L3 Mastery records yet."));
  } else {
    for (const rec of snapshot.masteryRecords) {
      const row = el("div", "list-row stack");
      row.dataset["skillId"] = rec.skillId;
      const top = el("div", "row-between");
      top.append(
        el(
          "strong",
          "mono",
          `${rec.skillName}${rec.projectId ? ` [${rec.projectId}]` : ""}`,
        ),
        el(
          "span",
          `badge ${rec.level === "L3" ? "ok" : rec.level === "L0" ? "warn" : ""}`,
          `${rec.level} (${rec.scaffolding.label}) · ${rec.scaffolding.overlayMode}`,
        ),
      );
      row.append(top, el("div", "muted", rec.scaffolding.summary));

      const controls = el("div", "btn-row");
      for (const lvl of MASTERY_OPTIONS) {
        const lvlBtn = el("button", rec.level === lvl ? "btn-primary" : undefined, lvl);
        lvlBtn.type = "button";
        lvlBtn.dataset["masterySet"] = `${rec.skillId}:${lvl}`;
        lvlBtn.disabled = snapshot.locked;
        lvlBtn.addEventListener("click", async () => {
          lvlBtn.disabled = true;
          try {
            const res = await ops.projectGraph.setMastery({
              skillId: rec.skillId,
              skillName: rec.skillName,
              projectId: rec.projectId,
              level: lvl,
            });
            ops.setStatus(
              res.ok ? `Set ${rec.skillId} to ${lvl}.` : (res.error ?? "Failed to set mastery."),
            );
            await ops.refresh(uiState.selectedProjectId || undefined);
          } catch (err) {
            ops.setStatus(err instanceof Error ? err.message : String(err));
          } finally {
            lvlBtn.disabled = snapshot.locked;
          }
        });
        controls.append(lvlBtn);
      }

      const resetBtn = el("button", undefined, "Reset to L0");
      resetBtn.type = "button";
      resetBtn.dataset["masteryReset"] = rec.skillId;
      resetBtn.disabled = snapshot.locked;
      resetBtn.addEventListener("click", async () => {
        resetBtn.disabled = true;
        try {
          const res = await ops.projectGraph.resetMastery({
            skillId: rec.skillId,
            projectId: rec.projectId,
          });
          ops.setStatus(
            res.ok ? `Reset ${rec.skillId} mastery to L0.` : (res.error ?? "Failed to reset mastery."),
          );
          await ops.refresh(uiState.selectedProjectId || undefined);
        } catch (err) {
          ops.setStatus(err instanceof Error ? err.message : String(err));
        } finally {
          resetBtn.disabled = snapshot.locked;
        }
      });

      const fullSolLabel = el("label", "btn-row");
      const fullSolCb = document.createElement("input");
      fullSolCb.type = "checkbox";
      fullSolCb.setAttribute("aria-label", `Show full solution for ${rec.skillId}`);
      fullSolCb.checked = rec.showFullSolutionOptIn;
      fullSolCb.disabled = snapshot.locked;
      fullSolCb.dataset["showFullSolutionToggle"] = rec.skillId;
      fullSolCb.addEventListener("change", async () => {
        const want = fullSolCb.checked;
        fullSolCb.disabled = true;
        try {
          const res = await ops.projectGraph.setShowFullSolution({
            skillId: rec.skillId,
            projectId: rec.projectId,
            enabled: want,
          });
          if (!res.ok) fullSolCb.checked = !want;
          ops.setStatus(
            res.ok
              ? `"Show full solution" ${want ? "ENABLED" : "DISABLED"} for ${rec.skillId}.`
              : (res.error ?? "Failed to update opt-in toggle."),
          );
          await ops.refresh(uiState.selectedProjectId || undefined);
        } catch (err) {
          fullSolCb.checked = !want;
          ops.setStatus(err instanceof Error ? err.message : String(err));
        } finally {
          fullSolCb.disabled = snapshot.locked;
        }
      });
      fullSolLabel.append(fullSolCb, el("span", "muted", "Show full solution"));

      controls.append(resetBtn, fullSolLabel);
      row.append(controls);
      masteryCard.append(row);
    }
  }
  wrap.append(masteryCard);

  container.replaceChildren(wrap);
}
