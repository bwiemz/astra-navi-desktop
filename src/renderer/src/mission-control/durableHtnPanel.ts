import type {
  DurableDagNodeState,
  DurableHtnActionResult,
  DurableHtnApprovalPreview,
  DurableHtnMissionView,
  DurableHtnSnapshotView,
  DurableHtnWorkbenchBridge,
  DurableMissionState,
} from "../../../shared/v83DurableHtnIpc.ts";

/**
 * Mission Control panel for Roadmap v8 Phase `v8.3` Track 1:
 * *Durable HTN Missions & Lookahead* (`src/renderer/src/mission-control/durableHtnPanel.ts`).
 *
 * Strictly zero unsafe DOM HTML sinks (`document.createElement` + `textContent` only).
 * Surfaces:
 * - The goal of a new mission; there is no mission without one
 * - What each step would do, in plain words, before it is approved
 * - Ed25519-signed Verifiable Mission Envelopes & CoW write roots
 * - Verifiable `<= 15 min` HTN DAG leaf nodes & fresh-context capabilities
 * - `AWAITING_USER_APPROVAL` irreversibility suspend gates (Approve / Reject)
 * - `side_effect_ledger`, `idempotency_keys`, and loop-breaker audit counts
 * - `< 800 ms` `WebDreamer`/`WMA` lookahead preview & rolling Brier calibration status
 */

export interface DurableHtnPanelActions {
  readonly bridge: DurableHtnWorkbenchBridge;
  readonly setStatus: (text: string) => void;
  readonly refresh: () => Promise<void>;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatDurationHours(ms: number): string {
  const mins = Math.round(ms / 60_000);
  if (mins >= 60) {
    const hrs = (mins / 60).toFixed(1).replace(/\.0$/, "");
    return `${hrs}h`;
  }
  return `${mins}m`;
}

const GOAL_INPUT_ID = "dhtn-goal-input";

/** The text in the goal field. The panel is drawn anew on every refresh, also while someone types. */
const goalField = { text: "", focused: false, from: 0, to: 0 };

let shownGoalInput: HTMLTextAreaElement | null = null;

/** Call before the panel's elements are removed, so that the goal field keeps its text and cursor. */
export function rememberMissionGoalField(): void {
  const input = shownGoalInput;
  if (!input) return;
  shownGoalInput = null;
  goalField.text = input.value;
  goalField.focused = document.activeElement === input;
  goalField.from = input.selectionStart;
  goalField.to = input.selectionEnd;
}

const MISSION_STATE_LABEL: Record<DurableMissionState, string> = {
  READY: "Ready for the next step",
  RUNNING: "Working",
  AWAITING_USER_APPROVAL: "Needs your approval",
  PAUSED_THERMAL_GAME_MODE: "Paused while you play",
  WAITING_FOR_APPLY: "Waiting for you to apply a change",
  COMPLETED: "Done",
  NOTHING_DONE: "Nothing was done",
  NEEDS_CLEARER_GOAL: "I need a clearer goal",
  HALTED_ENVELOPE_BUDGET: "Stopped: limit reached",
  HALTED_LOOP_BREAKER: "Stopped: a step kept failing",
  ENVELOPE_VIOLATION_SUSPENDED: "Stopped: not allowed",
  ABORTED_USER_REJECTED: "Stopped by you",
};

const STEP_STATE_LABEL: Record<DurableDagNodeState, string> = {
  pending: "to do",
  running: "working",
  awaiting_approval: "needs your approval",
  completed: "done",
  skipped: "nothing to do",
  loop_halted: "stopped",
  replan_replaced: "planned again",
  failed: "failed",
  rejected: "rejected",
};

function badgeClass(state: DurableMissionState): string {
  if (state === "COMPLETED") return "badge done";
  if (state === "AWAITING_USER_APPROVAL" || state === "WAITING_FOR_APPLY" || state === "NEEDS_CLEARER_GOAL") return "badge asking";
  return state.includes("VIOLATION") || state.includes("HALTED") ? "badge failed" : "badge";
}

/** What approving the pending step does. Never empty: without a preview it names the step. */
function approvalCard(m: DurableHtnMissionView): HTMLElement {
  const step = m.nodes.find((n) => n.nodeId === m.pendingApprovalNodeId);
  const preview: DurableHtnApprovalPreview = m.pendingApprovalPreview ?? { kind: "other", targetPaths: [], noPreview: true };
  const box = el("div", "step-item");
  box.id = `dhtn-approval-preview-${m.missionId}`;
  box.appendChild(el("strong", "", `Step to approve: ${step?.title ?? m.pendingApprovalNodeId ?? "next step"}`));
  if (preview.plainSummary) box.appendChild(el("p", "", preview.plainSummary));
  if (preview.targetPaths.length > 0) box.appendChild(el("div", "muted", `Changes: ${preview.targetPaths.join(", ")}`));
  if (preview.sourcePaths && preview.sourcePaths.length > 0) {
    box.appendChild(el("div", "muted", `Reads from: ${preview.sourcePaths.join(", ")}`));
  }
  if (preview.exactCommandLine) {
    if (preview.cwd) box.appendChild(el("div", "muted", `Command, run in ${preview.cwd}:`));
    const cmdPre = el("pre", "muted", preview.exactCommandLine);
    cmdPre.id = `dhtn-approval-cmd-${m.missionId}`;
    box.appendChild(cmdPre);
  }
  if (preview.diffSummary) box.appendChild(el("div", "muted", preview.diffSummary));
  if (preview.unifiedDiff) {
    const diffWrap = el("pre", "muted");
    diffWrap.id = `dhtn-approval-diff-${m.missionId}`;
    for (const line of preview.unifiedDiff.split("\n")) {
      const kind =
        line.startsWith("+") && !line.startsWith("+++")
          ? " diff-add"
          : line.startsWith("-") && !line.startsWith("---")
            ? " diff-del"
            : line.startsWith("@@")
              ? " diff-hunk"
              : "";
      diffWrap.appendChild(el("div", `diff-line${kind}`, line === "" ? " " : line));
    }
    box.appendChild(diffWrap);
  }
  for (const note of preview.notes ?? []) box.appendChild(el("div", "muted", note));
  if (preview.warning) box.appendChild(el("div", "muted", preview.warning));
  if (!preview.exactCommandLine && !preview.unifiedDiff) {
    box.appendChild(el("p", "muted", "No preview available: I can't show in advance what this step changes. If you are not sure, reject it."));
  }
  return box;
}

export function renderDurableHtnPanel(
  container: HTMLElement,
  snapshot: DurableHtnSnapshotView | null | undefined,
  actions?: DurableHtnPanelActions,
): void {
  rememberMissionGoalField();
  container.replaceChildren();

  const root = el("section", "card");
  root.id = "durable-htn-root";

  const header = el("div", "card-header");
  const titleWrap = el("div");
  titleWrap.appendChild(el("h2", "card-title", "Missions"));
  titleWrap.appendChild(
    el(
      "p",
      "muted",
      "Give Astra a goal in your project. It becomes a list of small steps, and every step that changes a file or runs a command asks you first.",
    ),
  );
  header.appendChild(titleWrap);

  const btnRow = el("div", "btn-row");
  const runAction = async (
    btn: HTMLButtonElement,
    fn: () => Promise<DurableHtnActionResult>,
  ): Promise<void> => {
    btn.disabled = true;
    try {
      const res = await fn();
      actions?.setStatus(res.message);
      await actions?.refresh();
    } catch (err) {
      actions?.setStatus(err instanceof Error ? err.message : String(err));
    } finally {
      btn.disabled = false;
    }
  };

  const lookaheadBtn = el("button", "", "Test risk check");
  lookaheadBtn.id = "dhtn-lookahead-btn";
  lookaheadBtn.type = "button";
  if (actions) {
    lookaheadBtn.addEventListener("click", () => {
      void runAction(lookaheadBtn, () => actions.bridge.runLookaheadPreview());
    });
  } else {
    lookaheadBtn.disabled = true;
  }

  const selfTestBtn = el("button", "", "Run self-test");
  selfTestBtn.id = "dhtn-selftest-btn";
  selfTestBtn.type = "button";
  if (actions) {
    selfTestBtn.addEventListener("click", () => {
      void runAction(selfTestBtn, () => actions.bridge.runChaosSelfTest());
    });
  } else {
    selfTestBtn.disabled = true;
  }

  btnRow.append(lookaheadBtn, selfTestBtn);
  header.appendChild(btnRow);
  root.appendChild(header);

  if (!snapshot) {
    root.appendChild(el("p", "muted", "Missions are not loaded yet."));
    container.appendChild(root);
    return;
  }

  if (snapshot.vaultLocked) {
    const lockNote = el(
      "p",
      "muted",
      "The vault is locked. Unlock it to see and start missions.",
    );
    lockNote.id = "dhtn-locked-notice";
    root.appendChild(lockNote);
    container.appendChild(root);
    return;
  }

  const goalWrap = el("div", "field");
  const goalLabel = el("label", "", "What should Astra do?");
  goalLabel.htmlFor = GOAL_INPUT_ID;
  const goalInput = el("textarea");
  goalInput.id = GOAL_INPUT_ID;
  goalInput.rows = 3;
  goalInput.maxLength = 2_000;
  goalInput.placeholder = 'For example: Replace "old text" with "new text" in notes.txt. Then run npm test.';
  goalInput.value = goalField.text;
  shownGoalInput = goalInput;
  const createBtn = el("button", "btn-primary", "Start mission");
  createBtn.id = "dhtn-create-mission-btn";
  createBtn.type = "button";
  const canCreate = (): boolean => actions !== undefined && goalInput.value.trim() !== "";
  createBtn.disabled = !canCreate();
  goalInput.addEventListener("input", () => {
    goalField.text = goalInput.value;
    createBtn.disabled = !canCreate();
  });
  if (actions) {
    createBtn.addEventListener("click", () => {
      const goal = goalInput.value.trim();
      if (!goal) return;
      void runAction(createBtn, async () => {
        const res = await actions.bridge.createMission({ goal, approvedByUser: true });
        // The text stays when nothing came of it, to be corrected.
        const shown = shownGoalInput;
        if (res.ok && res.code === "MISSION_CREATED" && (shown?.value ?? goalField.text).trim() === goal) {
          if (shown) shown.value = "";
          goalField.text = "";
        }
        return res;
      }).then(() => {
        createBtn.disabled = !canCreate();
      });
    });
  }
  const goalButtons = el("div", "btn-row");
  goalButtons.appendChild(createBtn);
  goalWrap.append(
    goalLabel,
    goalInput,
    el("span", "muted", "Name the files and write one step per sentence. I can replace text, set a value, change or add a line, write a report from a file, and run a command."),
    goalButtons,
  );
  root.appendChild(goalWrap);

  // Storage & Audit Summary Strip
  const summaryBar = el("div", "list-row-top");
  summaryBar.id = "dhtn-ledger-summary";
  summaryBar.appendChild(
    el(
      "span",
      "muted",
      `Store: ${snapshot.storage.sealedFile} (${snapshot.storage.persisted ? `${snapshot.storage.sealedBytes} B sealed` : "0 cold-boot writes"}) · ` +
        `Missions: ${snapshot.storage.missionCount} · Side-Effect Ledger: ${snapshot.storage.totalSideEffectsLogged} · Idempotency Keys: ${snapshot.storage.totalIdempotencyKeys}`,
    ),
  );

  const cal = snapshot.lookaheadCalibration;
  const brierBadge = el(
    "span",
    `badge ${cal.pruningAutoDisabled ? "failed" : "done"}`,
    cal.pruningAutoDisabled
      ? `WebDreamer Brier ${cal.rollingBrierScore ?? "n/a"} > ${cal.threshold} · PRUNING AUTO-DISABLED`
      : `WebDreamer Brier ${cal.rollingBrierScore !== null ? cal.rollingBrierScore : "calibrating"} (n=${cal.sampleCount}) · Pruning Active`,
  );
  brierBadge.id = "dhtn-brier-badge";
  summaryBar.appendChild(brierBadge);
  root.appendChild(summaryBar);

  if (cal.pruningAutoDisabled && actions) {
    const resetCalBtn = el("button", "", "Reset Brier Calibration");
    resetCalBtn.id = "dhtn-reset-brier-btn";
    resetCalBtn.type = "button";
    resetCalBtn.addEventListener("click", () => {
      void runAction(resetCalBtn, () => actions.bridge.resetLookaheadCalibration());
    });
    root.appendChild(resetCalBtn);
  }

  if (snapshot.lastSelfTestSummary) {
    const st = el("p", "muted", snapshot.lastSelfTestSummary);
    st.id = "dhtn-selftest-summary";
    root.appendChild(st);
  }

  // Last Advisory WebDreamer/WMA Lookahead Preview Card
  if (snapshot.lastLookaheadPreview) {
    const lp = snapshot.lastLookaheadPreview;
    const lpBox = el("div", "step-item");
    lpBox.id = "dhtn-lookahead-card";
    const lpTop = el("div", "list-row-top");
    lpTop.appendChild(
      el(
        "strong",
        "",
        `WebDreamer/WMA Lookahead (${lp.elapsedMs} ms) — ${lp.toolName} -> ${lp.target}`,
      ),
    );
    lpTop.appendChild(
      el(
        "span",
        `badge ${lp.riskLevel === "critical" || lp.riskLevel === "high" ? "failed" : "done"}`,
        `${lp.riskLevel.toUpperCase()} · p=${lp.hazardProbability} · ${lp.recommendation}`,
      ),
    );
    lpBox.appendChild(lpTop);
    lpBox.appendChild(el("div", "muted", lp.predictedStateDelta));
    for (const c of lp.predictedConsequences) {
      lpBox.appendChild(el("div", "muted", `• ${c}`));
    }
    root.appendChild(lpBox);
  }

  // Durable HTN Missions List
  const listWrap = el("div", "step-list");
  listWrap.id = "dhtn-missions-list";
  if (snapshot.missions.length === 0) {
    listWrap.appendChild(
      el(
        "p",
        "muted",
        "No missions yet. Write a goal above and press \"Start mission\".",
      ),
    );
  } else {
    for (const m of snapshot.missions) {
      const mCard = el("div", "step-item");
      mCard.id = `dhtn-mission-${m.missionId}`;

      const top = el("div", "list-row-top");
      top.appendChild(el("strong", "", m.title));
      const stateBadge = el("span", badgeClass(m.state), MISSION_STATE_LABEL[m.state] ?? m.state);
      stateBadge.id = `dhtn-mission-state-${m.missionId}`;
      top.appendChild(stateBadge);
      mCard.appendChild(top);
      if (m.goal && m.goal !== m.title) mCard.appendChild(el("div", "muted", `Goal: ${m.goal}`));
      if (m.haltReason || m.violationDetail) {
        mCard.appendChild(el("p", "", [m.haltReason, m.violationDetail].filter(Boolean).join(" ")));
      }

      if (m.state === "AWAITING_USER_APPROVAL" && m.pendingApprovalNodeId) mCard.appendChild(approvalCard(m));

      const mBtns = el("div", "btn-row");
      if (actions && (m.state === "READY" || m.state === "RUNNING" || m.state === "WAITING_FOR_APPLY" || m.state === "PAUSED_THERMAL_GAME_MODE")) {
        const stepBtn = el("button", "btn-primary", m.state === "WAITING_FOR_APPLY" ? "Check again" : "Do the next step");
        stepBtn.id = `dhtn-step-${m.missionId}`;
        stepBtn.type = "button";
        stepBtn.addEventListener("click", () => {
          void runAction(stepBtn, () => actions.bridge.stepMission(m.missionId));
        });
        mBtns.appendChild(stepBtn);
      }
      if (actions && m.state === "AWAITING_USER_APPROVAL" && m.pendingApprovalNodeId) {
        const gateNodeId = m.pendingApprovalNodeId;
        const approveBtn = el("button", "btn-ok", "Approve this step");
        approveBtn.id = `dhtn-approve-gate-${m.missionId}`;
        approveBtn.type = "button";
        approveBtn.addEventListener("click", () => {
          void runAction(approveBtn, () =>
            actions.bridge.resolveApproval({
              missionId: m.missionId,
              nodeId: gateNodeId,
              decision: "approve",
            }),
          );
        });
        const rejectBtn = el("button", "btn-danger", "Reject and stop");
        rejectBtn.id = `dhtn-reject-gate-${m.missionId}`;
        rejectBtn.type = "button";
        rejectBtn.addEventListener("click", () => {
          void runAction(rejectBtn, () =>
            actions.bridge.resolveApproval({
              missionId: m.missionId,
              nodeId: gateNodeId,
              decision: "reject",
            }),
          );
        });
        mBtns.append(approveBtn, rejectBtn);
      }
      if (actions) {
        const recBtn = el("button", "", "Check written files");
        recBtn.id = `dhtn-reconcile-${m.missionId}`;
        recBtn.type = "button";
        recBtn.addEventListener("click", () => {
          void runAction(recBtn, () => actions.bridge.reconcileMission(m.missionId));
        });
        mBtns.appendChild(recBtn);
      }
      if (mBtns.childElementCount > 0) mCard.appendChild(mBtns);

      const steps = el("ol");
      for (const n of m.nodes) {
        const outcome = n.state === "pending" || !n.lastOutputSummary ? "" : `: ${n.lastOutputSummary.slice(0, 300)}`;
        steps.appendChild(el("li", "muted", `${n.title} (${STEP_STATE_LABEL[n.state] ?? n.state})${outcome}`));
      }
      mCard.appendChild(steps);

      const details = el("details");
      details.appendChild(el("summary", "muted", "Technical details"));
      details.appendChild(
        el(
          "div",
          "muted",
          `${m.state} · ${m.missionId} · Ed25519 envelope ${m.envelope.signatureVerified ? "verified" : "INVALID"} (key ${m.envelope.keyId}, sha ${m.envelope.canonicalSha256Prefix}) · ` +
            `limits: ${formatDurationHours(m.envelope.maxDurationMs)}, ${m.envelope.maxTokens.toLocaleString()} tokens, ${m.envelope.maxRetriesPerNode} retries · ` +
            `${m.sideEffectLedgerCount} effects, ${m.idempotencyKeyCount} idempotency keys, ${m.loopBreakerTriggerCount} loop-breaker stops`,
        ),
      );
      mCard.appendChild(details);

      listWrap.appendChild(mCard);
    }
  }
  root.appendChild(listWrap);
  container.appendChild(root);
  if (goalField.focused) {
    goalField.focused = false;
    goalInput.focus();
    goalInput.setSelectionRange(goalField.from, goalField.to);
  }
}
