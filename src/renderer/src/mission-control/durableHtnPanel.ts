import { ACTION_WORDS, QUESTION_WORDS } from "../../../shared/plainWords.ts";
import { SENT, UNDO, type QuestionFacts } from "../../../shared/questionFacts.ts";
import type {
  DurableDagNodeState,
  DurableHtnActionResult,
  DurableHtnApprovalPreview,
  DurableHtnMissionView,
  DurableHtnSnapshotView,
  DurableHtnWorkbenchBridge,
  DurableMissionState,
} from "../../../shared/v83DurableHtnIpc.ts";
import { button, el, fold } from "../workbench/dom.ts";
import { icon, type IconName } from "../workbench/icons.ts";
import { createQuestionCard } from "../workbench/questionCard.ts";

/**
 * Goals in his project (`Durable HTN Missions & Lookahead`): the form of a new task, and one card
 * for each goal, both shown on the Tasks page.
 *
 * Strictly zero unsafe DOM HTML sinks (`document.createElement` + `textContent` only). There is no
 * mission without a goal, and a step that changes something is asked about in the words every
 * question has. Envelope, ledger, idempotency keys, loop breaker and the lookahead's calibration
 * are under "Technical details".
 */

export interface DurableHtnPanelActions {
  readonly bridge: DurableHtnWorkbenchBridge;
  readonly setStatus: (text: string) => void;
  readonly refresh: () => Promise<void>;
  /** A task was made of the goal: the page shows it. */
  readonly onCreated?: (result: DurableHtnActionResult) => void;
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

export const MISSION_STATE_LABEL: Record<DurableMissionState, string> = {
  READY: "Ready for the next step",
  RUNNING: "Working",
  AWAITING_USER_APPROVAL: "Needs your answer",
  PAUSED_THERMAL_GAME_MODE: "Paused while you play",
  WAITING_FOR_APPLY: "Waiting for you to apply a change",
  COMPLETED: "Done",
  NOTHING_DONE: "Nothing was done",
  NEEDS_CLEARER_GOAL: "I need a clearer goal",
  HALTED_ENVELOPE_BUDGET: "Stopped: limit reached",
  HALTED_LOOP_BREAKER: "Did not work: a step kept failing",
  ENVELOPE_VIOLATION_SUSPENDED: "Stopped: not allowed",
  ABORTED_USER_REJECTED: "Stopped by you",
};

const STEP_STATE_LABEL: Record<DurableDagNodeState, string> = {
  pending: "to do",
  running: "working",
  awaiting_approval: "needs your answer",
  completed: "done",
  skipped: "nothing to do",
  loop_halted: "stopped",
  replan_replaced: "planned again",
  failed: "failed",
  rejected: "not allowed",
};

function badgeClass(state: DurableMissionState): string {
  if (state === "COMPLETED") return "badge done";
  if (state === "AWAITING_USER_APPROVAL" || state === "WAITING_FOR_APPLY" || state === "NEEDS_CLEARER_GOAL") return "badge asking";
  return state.includes("VIOLATION") || state.includes("HALTED") ? "badge failed" : "badge";
}

const NO_PREVIEW =
  "No preview available: she can't show in advance what this step changes. If you are not sure, don't allow it.";

const changeOf = (text: string): QuestionFacts["exact"] => ({
  kind: "change",
  label: QUESTION_WORDS.exactChange,
  text,
});

/** The step's question in the words every question has. What her planner cannot tell counts as the worse. */
function approvalFacts(m: DurableHtnMissionView): QuestionFacts {
  const step = m.nodes.find((n) => n.nodeId === m.pendingApprovalNodeId);
  const preview: DurableHtnApprovalPreview = m.pendingApprovalPreview ?? { kind: "other", targetPaths: [], noPreview: true };
  const command = preview.exactCommandLine;
  const change = preview.unifiedDiff;
  const places = [...preview.targetPaths];
  return {
    version: 1,
    title: preview.plainSummary ?? `Do this step: ${step?.title ?? "the next one"}?`,
    herWords: preview.plainSummary && step ? step.title : null,
    touches: {
      text:
        places.length > 0
          ? places.join(", ")
          : command
            ? "I can't tell. Look at the command below."
            : "I can't tell.",
      places,
      count: places.length > 0 ? places.length : null,
    },
    undo: { ...UNDO.unknown, detail: null },
    // A change to files sends nothing, but the project may lie in a folder that is synced.
    sent: { ...(command || !change ? SENT.unknown : SENT.changeNotByHer), hosts: [] },
    exact: command
      ? {
          kind: "command",
          label: preview.cwd
            ? `${QUESTION_WORDS.exactCommand}, in ${preview.cwd}`
            : QUESTION_WORDS.exactCommand,
          text: command,
        }
      : change
        ? changeOf(change)
        : { kind: "none", label: "", text: "" },
    pcOnly: true,
    pcOnlyReason: null,
    privateData: false,
    warnings: [
      ...(preview.sourcePaths && preview.sourcePaths.length > 0
        ? [`It reads from: ${preview.sourcePaths.join(", ")}`]
        : []),
      ...(preview.diffSummary ? [preview.diffSummary] : []),
      ...(preview.notes ?? []),
      ...(preview.warning ? [preview.warning] : []),
      ...(!command && !change ? [NO_PREVIEW] : []),
    ],
  };
}

type OpenCards = Map<string, { question: string; card: HTMLElement }>;
/** The cards that are open, by page and goal: a live update must not take one away while he reads. */
const cardsOf = new WeakMap<HTMLElement, OpenCards>();

function approvalCard(
  m: DurableHtnMissionView,
  actions: DurableHtnPanelActions | undefined,
  openCards: OpenCards,
): HTMLElement {
  const nodeId = m.pendingApprovalNodeId ?? "";
  const question = JSON.stringify([nodeId, m.pendingApprovalPreview ?? null]);
  const open = openCards.get(m.missionId);
  if (open?.question === question) return open.card;
  const card = createQuestionCard(
    {
      facts: approvalFacts(m),
      ...(m.pendingApprovalPreview?.exactCommandLine && m.pendingApprovalPreview.unifiedDiff
        ? { alsoExact: changeOf(m.pendingApprovalPreview.unifiedDiff) }
        : {}),
      sensitive: false,
      ids: {
        body: `dhtn-approval-preview-${m.missionId}`,
        allow: `dhtn-approve-gate-${m.missionId}`,
        deny: `dhtn-reject-gate-${m.missionId}`,
      },
    },
    async (allowed) => {
      if (!actions) return { ok: false, message: "This can't be answered here." };
      const res = await actions.bridge.resolveApproval({
        missionId: m.missionId,
        nodeId,
        decision: allowed ? "approve" : "reject",
      });
      actions.setStatus(res.message);
      if (res.ok) openCards.delete(m.missionId);
      await actions.refresh();
      return { ok: res.ok, message: res.message };
    },
  );
  openCards.set(m.missionId, { question, card });
  return card;
}

/** What of it is shown: the form of a new task, or one goal. The rest stays in the page, hidden. */
export type GoalView = "new" | { readonly missionId: string };

/** The expert part: how far ahead she looks, how good that was, and the self-test. */
function expertDetails(
  snapshot: DurableHtnSnapshotView,
  actions: DurableHtnPanelActions | undefined,
  runAction: (btn: HTMLButtonElement, fn: () => Promise<DurableHtnActionResult>) => Promise<void>,
): HTMLElement {
  const details = fold(ACTION_WORDS.technicalDetails);
  details.id = "dhtn-expert";
  const box = el("div", "tech-body");

  const tests = el("div", "actions");
  const lookaheadBtn = button("Test risk check");
  lookaheadBtn.id = "dhtn-lookahead-btn";
  const selfTestBtn = button("Run self-test");
  selfTestBtn.id = "dhtn-selftest-btn";
  if (actions) {
    lookaheadBtn.addEventListener("click", () => {
      void runAction(lookaheadBtn, () => actions.bridge.runLookaheadPreview());
    });
    selfTestBtn.addEventListener("click", () => {
      void runAction(selfTestBtn, () => actions.bridge.runChaosSelfTest());
    });
  } else {
    lookaheadBtn.disabled = true;
    selfTestBtn.disabled = true;
  }
  tests.append(lookaheadBtn, selfTestBtn);

  const summaryBar = el("div", "list-row-top");
  summaryBar.id = "dhtn-ledger-summary";
  const { storage, lookaheadCalibration: cal } = snapshot;
  summaryBar.appendChild(
    el(
      "span",
      "muted",
      `Store: ${storage.sealedFile} (${storage.persisted ? `${storage.sealedBytes} B sealed` : "0 cold-boot writes"}) · ` +
        `Missions: ${storage.missionCount} · Side-Effect Ledger: ${storage.totalSideEffectsLogged} · Idempotency Keys: ${storage.totalIdempotencyKeys}`,
    ),
  );
  const brierBadge = el(
    "span",
    `badge ${cal.pruningAutoDisabled ? "failed" : "done"}`,
    cal.pruningAutoDisabled
      ? `WebDreamer Brier ${cal.rollingBrierScore ?? "n/a"} > ${cal.threshold} · PRUNING AUTO-DISABLED`
      : `WebDreamer Brier ${cal.rollingBrierScore !== null ? cal.rollingBrierScore : "calibrating"} (n=${cal.sampleCount}) · Pruning Active`,
  );
  brierBadge.id = "dhtn-brier-badge";
  summaryBar.appendChild(brierBadge);
  box.append(tests, summaryBar);

  if (cal.pruningAutoDisabled && actions) {
    const resetCalBtn = button("Reset Brier Calibration");
    resetCalBtn.id = "dhtn-reset-brier-btn";
    resetCalBtn.addEventListener("click", () => {
      void runAction(resetCalBtn, () => actions.bridge.resetLookaheadCalibration());
    });
    box.appendChild(resetCalBtn);
  }

  if (snapshot.lastSelfTestSummary) {
    const st = el("p", "muted", snapshot.lastSelfTestSummary);
    st.id = "dhtn-selftest-summary";
    box.appendChild(st);
  }

  if (snapshot.lastLookaheadPreview) {
    const lp = snapshot.lastLookaheadPreview;
    const lpBox = el("div", "step-item");
    lpBox.id = "dhtn-lookahead-card";
    const lpTop = el("div", "list-row-top");
    lpTop.append(
      el("strong", "", `WebDreamer/WMA Lookahead (${lp.elapsedMs} ms) — ${lp.toolName} -> ${lp.target}`),
      el(
        "span",
        `badge ${lp.riskLevel === "critical" || lp.riskLevel === "high" ? "failed" : "done"}`,
        `${lp.riskLevel.toUpperCase()} · p=${lp.hazardProbability} · ${lp.recommendation}`,
      ),
    );
    lpBox.appendChild(lpTop);
    lpBox.appendChild(el("div", "muted", lp.predictedStateDelta));
    for (const c of lp.predictedConsequences) lpBox.appendChild(el("div", "muted", `• ${c}`));
    box.appendChild(lpBox);
  }
  details.appendChild(box);
  return details;
}

const STEP_LOOK: Record<DurableDagNodeState, { cls: string; mark: IconName | null }> = {
  pending: { cls: "later", mark: null },
  running: { cls: "busy", mark: "busy" },
  awaiting_approval: { cls: "now", mark: "ask" },
  completed: { cls: "done", mark: "check" },
  skipped: { cls: "done", mark: "check" },
  loop_halted: { cls: "failed", mark: "warn" },
  replan_replaced: { cls: "later", mark: null },
  failed: { cls: "failed", mark: "warn" },
  rejected: { cls: "failed", mark: "x" },
};

function goalCard(
  m: DurableHtnMissionView,
  actions: DurableHtnPanelActions | undefined,
  runAction: (btn: HTMLButtonElement, fn: () => Promise<DurableHtnActionResult>) => Promise<void>,
  openCards: OpenCards,
): HTMLElement {
  const card = el("div", "goal");
  card.id = `dhtn-mission-${m.missionId}`;

  const head = el("header", "detail-head");
  const top = el("div", "list-row-top");
  top.appendChild(el("h2", "", m.title));
  const stateBadge = el("span", badgeClass(m.state), MISSION_STATE_LABEL[m.state] ?? m.state);
  stateBadge.id = `dhtn-mission-state-${m.missionId}`;
  top.appendChild(stateBadge);
  head.appendChild(top);
  if (m.goal && m.goal !== m.title) head.appendChild(el("p", "", m.goal));
  if (m.haltReason || m.violationDetail) {
    head.appendChild(el("p", "", [m.haltReason, m.violationDetail].filter(Boolean).join(" ")));
  }
  card.appendChild(head);

  const steps = el("ol", "track");
  for (const n of m.nodes) {
    const look = STEP_LOOK[n.state];
    const item = el("li", look.cls);
    const mark = el("span", "mark");
    if (look.mark) mark.appendChild(icon(look.mark));
    const said = n.state === "pending" || !n.lastOutputSummary ? "" : `: ${n.lastOutputSummary.slice(0, 300)}`;
    item.append(mark, el("b", "", n.title), el("span", "sub", `${STEP_STATE_LABEL[n.state] ?? n.state}${said}`));
    if (m.state === "AWAITING_USER_APPROVAL" && n.nodeId === m.pendingApprovalNodeId) {
      item.appendChild(approvalCard(m, actions, openCards));
    }
    steps.appendChild(item);
  }
  card.appendChild(steps);

  const buttons = el("div", "actions");
  if (actions && (m.state === "READY" || m.state === "RUNNING" || m.state === "WAITING_FOR_APPLY" || m.state === "PAUSED_THERMAL_GAME_MODE")) {
    const stepBtn = button(m.state === "WAITING_FOR_APPLY" ? "Check again" : "Do the next step", "btn btn-main");
    stepBtn.id = `dhtn-step-${m.missionId}`;
    stepBtn.addEventListener("click", () => {
      void runAction(stepBtn, () => actions.bridge.stepMission(m.missionId));
    });
    buttons.appendChild(stepBtn);
  }
  if (actions) {
    const recBtn = button("Check written files", "btn btn-plain");
    recBtn.id = `dhtn-reconcile-${m.missionId}`;
    recBtn.addEventListener("click", () => {
      void runAction(recBtn, () => actions.bridge.reconcileMission(m.missionId));
    });
    buttons.appendChild(recBtn);
  }
  if (buttons.childElementCount > 0) card.appendChild(buttons);

  const details = fold(ACTION_WORDS.technicalDetails);
  details.appendChild(
    el(
      "div",
      "muted tech-body",
      `${m.state} · ${m.missionId} · Ed25519 envelope ${m.envelope.signatureVerified ? "verified" : "INVALID"} (key ${m.envelope.keyId}, sha ${m.envelope.canonicalSha256Prefix}) · ` +
        `limits: ${formatDurationHours(m.envelope.maxDurationMs)}, ${m.envelope.maxTokens.toLocaleString()} tokens, ${m.envelope.maxRetriesPerNode} retries · ` +
        `${m.sideEffectLedgerCount} effects, ${m.idempotencyKeyCount} idempotency keys, ${m.loopBreakerTriggerCount} loop-breaker stops`,
    ),
  );
  card.appendChild(details);
  return card;
}

export function renderDurableHtnPanel(
  container: HTMLElement,
  snapshot: DurableHtnSnapshotView | null | undefined,
  actions?: DurableHtnPanelActions,
  view: GoalView = "new",
): void {
  rememberMissionGoalField();
  const openFolds = new Set(
    Array.from(container.querySelectorAll("details[open]")).map((node) => foldKey(node)),
  );
  let openCards = cardsOf.get(container);
  if (!openCards) {
    openCards = new Map();
    cardsOf.set(container, openCards);
  }

  const root = el("section", "goals");
  root.id = "durable-htn-root";
  const form = el("div", "goal-new");
  form.hidden = view !== "new";
  form.append(
    el("h2", "", "New task"),
    el(
      "p",
      "sub",
      "Tell her in the chat what you need, and she makes a task of it by herself. Or give her a goal in your project here: it becomes a list of small steps, and every step that changes a file or runs a command asks you first.",
    ),
  );
  root.appendChild(form);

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
  const finish = (): void => {
    container.replaceChildren(root);
    for (const node of container.querySelectorAll("details")) {
      if (openFolds.has(foldKey(node))) node.open = true;
    }
  };

  if (!snapshot) {
    form.appendChild(el("p", "sub", "Goals can't be read right now."));
    finish();
    return;
  }
  if (snapshot.vaultLocked) {
    const lockNote = el("p", "sub", "Her data is locked. Unlock it to see and start tasks.");
    lockNote.id = "dhtn-locked-notice";
    form.appendChild(lockNote);
    finish();
    return;
  }

  const goalWrap = el("div", "field");
  const goalLabel = el("label", "", "What should Astra do?");
  goalLabel.htmlFor = GOAL_INPUT_ID;
  const goalInput = el("textarea", "input");
  goalInput.id = GOAL_INPUT_ID;
  goalInput.rows = 3;
  goalInput.maxLength = 2_000;
  goalInput.placeholder = 'For example: Replace "old text" with "new text" in notes.txt. Then run npm test.';
  goalInput.value = goalField.text;
  shownGoalInput = goalInput;
  const createBtn = button("Start this task", "btn btn-main");
  createBtn.id = "dhtn-create-mission-btn";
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
        if (res.ok && res.code === "MISSION_CREATED") {
          if ((shown?.value ?? goalField.text).trim() === goal) {
            if (shown) shown.value = "";
            goalField.text = "";
          }
          actions.onCreated?.(res);
        }
        return res;
      }).then(() => {
        createBtn.disabled = !canCreate();
      });
    });
  }
  const goalButtons = el("div", "actions");
  goalButtons.appendChild(createBtn);
  goalWrap.append(
    goalLabel,
    goalInput,
    el("span", "sub", "Name the files and write one step per sentence. She can replace text, set a value, change or add a line, write a report from a file, and run a command."),
    goalButtons,
  );
  form.append(goalWrap, expertDetails(snapshot, actions, runAction));

  const list = el("div", "goal-list");
  list.id = "dhtn-missions-list";
  for (const m of snapshot.missions) {
    const card = goalCard(m, actions, runAction, openCards);
    card.hidden = view === "new" || view.missionId !== m.missionId;
    list.appendChild(card);
  }
  for (const id of openCards.keys()) {
    if (!snapshot.missions.some((m) => m.missionId === id)) openCards.delete(id);
  }
  root.appendChild(list);
  finish();
  if (goalField.focused) {
    goalField.focused = false;
    goalInput.focus();
    goalInput.setSelectionRange(goalField.from, goalField.to);
  }
}

/** Names a fold by the card it is in, so that it stays open when the panel is drawn anew. */
function foldKey(node: Element): string {
  return node.id || (node.closest("[id]")?.id ?? "");
}
