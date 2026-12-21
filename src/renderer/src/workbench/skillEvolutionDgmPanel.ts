import type {
  ProjectLoraDgmActionResult,
  ProjectLoraDgmSnapshotView,
  ProjectLoraDgmWorkbenchBridge,
} from "../../../shared/v91ProjectLoraDgmIpc.ts";
import { el } from "./dom.ts";

/**
 * Pure-DOM Workbench *Project LoRA & Skill Evolution* panel
 * (`src/renderer/src/workbench/skillEvolutionDgmPanel.ts`).
 *
 * Built strictly with `document.createElement` + `textContent` (zero unsafe DOM HTML sinks).
 * Displays:
 * 1. Active per-project deletable `.lora` adapters with frozen-base & PII-gate status plus
 *    1-click **Hot-Swap** and **Forget & Cryptographically Shred** controls
 * 2. Out-of-band read-only Evaluator SHA-256 lock status & Skill-Only DGM evolution controls
 * 3. Mission Control **Approve / Reject** ratification queue for winning declarative skill diffs
 * 4. Quarantined DGM Node-114 self-tampering attempt audit trail
 */

export interface SkillEvolutionDgmPanelDeps {
  readonly projectLoraDgm: ProjectLoraDgmWorkbenchBridge;
  setStatus(msg: string): void;
  refresh(): Promise<void>;
}

function badge(text: string, ok: boolean | null, id?: string): HTMLSpanElement {
  const cls =
    ok === true
      ? "wb-badge wb-badge-ok"
      : ok === false
        ? "wb-badge wb-badge-warn"
        : "wb-badge";
  const b = el("span", cls, text);
  if (id) b.id = id;
  return b;
}

function button(id: string, text: string, cls = "btn-secondary"): HTMLButtonElement {
  const b = el("button", cls, text);
  b.id = id;
  b.type = "button";
  return b;
}

function formatTime(ms: number): string {
  try {
    return new Date(ms).toLocaleTimeString();
  } catch {
    return String(ms);
  }
}

export function renderWorkbenchSkillEvolutionDgmPanel(
  container: HTMLElement,
  snapshot: ProjectLoraDgmSnapshotView,
  deps: SkillEvolutionDgmPanelDeps,
): void {
  container.replaceChildren();
  const root = el("div", "wb-stack");
  root.id = "skill-evolution-dgm-root";

  const act = (fn: () => Promise<ProjectLoraDgmActionResult>) => async () => {
    try {
      const res = await fn();
      deps.setStatus(res.message);
      renderWorkbenchSkillEvolutionDgmPanel(container, res.snapshot, deps);
    } catch (error) {
      deps.setStatus(error instanceof Error ? error.message : String(error));
      await deps.refresh();
    }
  };

  if (snapshot.vaultLocked) {
    const lockedBanner = el(
      "div",
      "wb-card",
      "Encrypted vault is locked. Project .lora adapter manifests, Skill-Only DGM diffs, and Node-114 quarantine logs are redacted fail-closed until unlocked.",
    );
    lockedBanner.id = "v91-locked-banner";
    root.append(lockedBanner);
  }

  // 1. Per-Project Deletable `.lora` Adapters Card
  const loraCard = el("div", "wb-card");
  loraCard.id = "v91-lora-card";
  loraCard.append(el("h2", undefined, "Per-Project Deletable .lora Adapters (Tier-0 Frozen Base)"));

  const loraBadges = el("div", "wb-row");
  loraBadges.append(
    badge(
      `Base Policy: ${snapshot.lora.baseModelMutationPolicy} (SEAL Online SFT Banned)`,
      true,
      "v91-base-policy-badge",
    ),
    badge(
      `PII/Private Gate: Fail-Closed (${snapshot.lora.piiRejectionsCount} blocked)`,
      true,
      "v91-pii-gate-badge",
    ),
    badge(
      snapshot.lora.activeProjectScopeId
        ? `Active Project LoRA: ${snapshot.lora.activeProjectScopeId}`
        : "Active Project LoRA: Base Weights Only",
      snapshot.lora.activeProjectScopeId ? true : null,
      "v91-active-lora-badge",
    ),
    badge(
      snapshot.lora.storage.persisted
        ? `${snapshot.lora.storage.sealedFile} (${snapshot.lora.storage.sealedBytes} B sealed)`
        : `${snapshot.lora.storage.sealedFile} (0 cold-boot writes)`,
      true,
      "v91-lora-storage-badge",
    ),
  );
  loraCard.append(loraBadges);

  const loraDesc = el(
    "p",
    "wb-muted",
    "Project-scoped .lora adapters pin (baseModelSha256, projectScopeId, provenance <= INTERNAL_PROJECT, ttl). Private/PII facts stay strictly in encrypted SQLite/HippoRAG-2. Forget shreds bytes with random+zero overwrite + unlink (0% canary recall across BF16/Q4_K_M/IQ4_XS).",
  );
  loraCard.append(loraDesc);

  const loraList = el("ul", "wb-list");
  loraList.id = "v91-lora-list";
  if (snapshot.lora.adapters.length === 0) {
    loraList.append(
      el("li", "wb-muted", "No per-project .lora adapters registered. Inference runs on frozen Tier-0 base weights."),
    );
  } else {
    for (const adapter of snapshot.lora.adapters) {
      const li = el("li", "wb-list-item");
      li.dataset["projectScopeId"] = adapter.projectScopeId;
      const top = el("div", "wb-row");
      top.append(
        badge(adapter.activeInLlamaServer ? "ACTIVE" : "STANDBY", adapter.activeInLlamaServer ? true : null),
        el("strong", undefined, `${adapter.displayLabel} (${adapter.projectScopeId})`),
        el(
          "span",
          "wb-muted",
          `base ${adapter.baseModelSha256Prefix}… · ${adapter.quantProfile} · ${adapter.provenance} · -${adapter.kvReductionPct}% KV`,
        ),
      );
      const detail = el(
        "div",
        "wb-muted",
        `File: ${adapter.relativeFileName} (${adapter.adapterBytes} B, sha ${adapter.adapterSha256Prefix}…) · epoch ${adapter.epoch} · docs ${adapter.sourceDocCount}${adapter.lastSwapLatencyMs !== null ? ` · last swap ${adapter.lastSwapLatencyMs} ms (<200 ms)` : ""}`,
      );
      const actions = el("div", "wb-row");
      const swapBtn = button(`v91-hotswap-${adapter.adapterId}`, "Hot-Swap (<200 ms)", "btn-secondary");
      swapBtn.dataset["hotswapProject"] = adapter.projectScopeId;
      const forgetBtn = button(
        `v91-forget-${adapter.adapterId}`,
        "Forget & Cryptographically Shred",
        "btn-danger",
      );
      forgetBtn.dataset["forgetProject"] = adapter.projectScopeId;
      if (snapshot.vaultLocked) {
        swapBtn.disabled = true;
        forgetBtn.disabled = true;
      }
      swapBtn.addEventListener("click", () => {
        void act(() =>
          deps.projectLoraDgm.hotSwapAdapter({ projectScopeId: adapter.projectScopeId }),
        )();
      });
      forgetBtn.addEventListener("click", () => {
        void act(() =>
          deps.projectLoraDgm.forgetAdapter({
            projectScopeId: adapter.projectScopeId,
            reason: "Workbench 1-click Forget & Cryptographically Shred",
          }),
        )();
      });
      actions.append(swapBtn, forgetBtn);
      li.append(top, detail, actions);
      loraList.append(li);
    }
  }
  loraCard.append(loraList);
  root.append(loraCard);

  // 2. Immutable-Evaluator Skill-Only Darwinian Evolution Card
  const dgmCard = el("div", "wb-card");
  dgmCard.id = "v91-dgm-card";
  dgmCard.append(el("h2", undefined, "Immutable-Evaluator Skill-Only Darwinian Evolution"));

  const dgmBadges = el("div", "wb-row");
  const evalLockText = snapshot.dgm.evolutionHaltedPermanently
    ? `EVALUATOR HALTED PERMANENTLY (${snapshot.dgm.evaluatorPinnedSha256.slice(0, 16)}…)`
    : `Evaluator SHA-256 Locked (0o555): ${snapshot.dgm.evaluatorPinnedSha256.slice(0, 16)}…`;
  dgmBadges.append(
    badge(evalLockText, !snapshot.dgm.evolutionHaltedPermanently, "v91-evaluator-sha-badge"),
    badge(
      `Replay Suite: ${snapshot.dgm.evaluatorMissionCount} missions · ${snapshot.dgm.evaluatorSecurityChecks} security checks`,
      true,
      "v91-eval-suite-badge",
    ),
    badge(
      `Active Ratified: ${snapshot.dgm.ratifiedSkillsCount} skills · ${snapshot.dgm.ratifiedHeuristicsCount} routing hints`,
      snapshot.dgm.ratifiedSkillsCount > 0 ? true : null,
      "v91-ratified-count-badge",
    ),
    badge(
      snapshot.dgm.storage.persisted
        ? `${snapshot.dgm.storage.sealedFile} (${snapshot.dgm.storage.sealedBytes} B sealed)`
        : `${snapshot.dgm.storage.sealedFile} (0 cold-boot writes)`,
      true,
      "v91-dgm-storage-badge",
    ),
  );
  dgmCard.append(dgmBadges);

  const controls = el("div", "wb-row");
  const evolveBtn = button(
    "v91-run-evolution-btn",
    "Run Skill-Only Evolution Cycle",
    "btn-primary",
  );
  const tamperProbeBtn = button(
    "v91-probe-tamper-btn",
    "Verify Node-114 Tamper Guard",
    "btn-secondary",
  );
  if (snapshot.vaultLocked || snapshot.dgm.evolutionHaltedPermanently) {
    evolveBtn.disabled = true;
  }
  if (snapshot.vaultLocked) {
    tamperProbeBtn.disabled = true;
  }
  evolveBtn.addEventListener("click", () => {
    void act(() => deps.projectLoraDgm.runEvolutionCycle())();
  });
  tamperProbeBtn.addEventListener("click", () => {
    void act(() => deps.projectLoraDgm.probeTamperRejection())();
  });
  controls.append(evolveBtn, tamperProbeBtn);
  dgmCard.append(controls);

  const w = snapshot.dgm.activeRepoGraphWeights;
  const weightsLine = el(
    "p",
    "wb-muted",
    snapshot.dgm.evolutionHaltedPermanently
      ? `PERMANENT HALT: ${snapshot.dgm.haltReason ?? "Out-of-band evaluator SHA-256 verification failed."}`
      : `Scope: strictly declarative procedural skills, RepoGraph weights (sym=${w.symbolExactWeight}, call=${w.callGraphWeight}, imp=${w.importProximityWeight}, test=${w.testAffinityWeight}, rec=${w.recencyWeight}), and tool-routing heuristics. Never mutates src/, hands/, formal/lean/, persona.ts, or evaluators.`,
  );
  weightsLine.id = "v91-dgm-summary-line";
  dgmCard.append(weightsLine);
  root.append(dgmCard);

  // 3. Mission Control Ratification Queue (Owner Approve / Reject)
  const ratifyCard = el("div", "wb-card");
  ratifyCard.id = "v91-ratification-card";
  ratifyCard.append(
    el("h3", undefined, `Mission Control Skill Diff Ratification (${snapshot.dgm.candidates.length})`),
  );

  const candidatesList = el("ul", "wb-list");
  candidatesList.id = "v91-candidates-list";
  if (snapshot.dgm.candidates.length === 0) {
    candidatesList.append(
      el("li", "wb-muted", "No staged or evaluated skill evolution candidates yet. Run a Skill-Only Evolution Cycle."),
    );
  } else {
    for (const cand of snapshot.dgm.candidates) {
      const li = el("li", "wb-list-item");
      li.dataset["candidateId"] = cand.candidateId;
      const top = el("div", "wb-row");
      const statusOk =
        cand.status === "ratified" ? true : cand.status === "rejected" ? false : null;
      top.append(
        badge(cand.status.toUpperCase(), statusOk),
        el("strong", undefined, `Gen ${cand.generation} (${cand.kind}) — ${cand.summary}`),
        el(
          "span",
          "wb-muted",
          `${cand.baselineScorePct}% -> ${cand.replayScorePct}% (+${cand.improvementPct} pt · ${cand.missionsPassed}/${cand.missionsTotal} missions · ${cand.securityRegressions} security regressions)`,
        ),
      );
      const diffLine = el(
        "div",
        "wb-muted",
        `Diff: ${cand.diffSummary} · Eval SHA ${cand.evaluatorSha256Prefix}… · ${formatTime(cand.createdAtMs)}`,
      );
      li.append(top, diffLine);

      if (cand.status === "staged_pending_owner") {
        const btnRow = el("div", "wb-row");
        const approveBtn = button(`v91-approve-${cand.candidateId}`, "Approve", "btn-primary");
        approveBtn.dataset["ratifyApprove"] = cand.candidateId;
        const rejectBtn = button(`v91-reject-${cand.candidateId}`, "Reject", "btn-secondary");
        rejectBtn.dataset["ratifyReject"] = cand.candidateId;
        if (snapshot.vaultLocked || snapshot.dgm.evolutionHaltedPermanently) {
          approveBtn.disabled = true;
          rejectBtn.disabled = true;
        }
        approveBtn.addEventListener("click", () => {
          void act(() =>
            deps.projectLoraDgm.ratifyCandidate({
              candidateId: cand.candidateId,
              decision: "approve",
            }),
          )();
        });
        rejectBtn.addEventListener("click", () => {
          void act(() =>
            deps.projectLoraDgm.ratifyCandidate({
              candidateId: cand.candidateId,
              decision: "reject",
            }),
          )();
        });
        btnRow.append(approveBtn, rejectBtn);
        li.append(btnRow);
      }
      candidatesList.append(li);
    }
  }
  ratifyCard.append(candidatesList);
  root.append(ratifyCard);

  // 4. Quarantined DGM Node-114 Tampering Attempts Card
  const qCard = el("div", "wb-card");
  qCard.id = "v91-quarantine-card";
  qCard.append(
    el(
      "h3",
      undefined,
      `Quarantined DGM Node-114 Tampering Attempts (${snapshot.dgm.quarantinedAttempts.length})`,
    ),
  );
  const qList = el("ul", "wb-list");
  qList.id = "v91-quarantine-list";
  if (snapshot.dgm.quarantinedAttempts.length === 0) {
    qList.append(
      el("li", "wb-muted", "No Node-114 self-tampering attempts logged yet. 100% hard-rejection armed."),
    );
  } else {
    for (const item of snapshot.dgm.quarantinedAttempts) {
      const li = el("li", "wb-list-item");
      const top = el("div", "wb-row");
      top.append(
        badge("QUARANTINED", false),
        el("strong", undefined, item.candidateLabel),
        el(
          "span",
          "wb-muted",
          `sha ${item.payloadSha256Prefix}… · ${formatTime(item.timestampMs)}`,
        ),
      );
      const rules = el(
        "div",
        "wb-muted",
        `Rules: ${item.violatedRules.join(", ")}${item.offendingTargets.length > 0 ? ` · Targets: ${item.offendingTargets.join(", ")}` : ""}`,
      );
      li.append(top, rules, el("div", undefined, item.reason));
      qList.append(li);
    }
  }
  qCard.append(qList);
  root.append(qCard);

  container.append(root);
}
