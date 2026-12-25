import type { ApprovalBudgetSnapshot } from "../../../core/riskRules.ts";
import type {
  AichanBridge,
  PermissionRequest,
  PermissionRiskLevel,
} from "../../../shared/ipc.ts";
import { ACTION_WORDS, QUESTION_WORDS } from "../../../shared/plainWords.ts";
import {
  questionFactRows,
  type FactRow,
  type QuestionFacts,
  type UndoFact,
} from "../../../shared/questionFacts.ts";
import {
  formatActionImpactCard,
  formatApprovalBudgetPauseCard,
  mayAnswer,
  questionFactsOf,
} from "../conversation.ts";
import { icon } from "./icons.ts";

const PERMISSION_CLICK_GUARD_MS = 450;

const RISK_LABELS: Record<PermissionRiskLevel, string> = {
  "read-only": "Only looks",
  modify: "Changes something",
  "high-impact": "High impact",
};

const UNDO_TONES: Record<UndoFact["answer"], "snapshot" | "irreversible" | "read-only" | "warning"> = {
  yes: "snapshot",
  nothing: "read-only",
  no: "irreversible",
  unknown: "warning",
};

const CLICK_NEEDED = "This one needs a click on the button. Escape means no.";

/** Beyond this many characters its words are not kept whole one by one: the page would slow down. */
const WHOLE_WORDS_UP_TO = 6_000;

export interface PermissionControllerDeps {
  bridge: AichanBridge;
  permissionQueue: PermissionRequest[];
  answeredPermissions: Map<string, "allow" | "allow-session" | "deny">;
  permissionCard: HTMLElement;
  permissionTitle: HTMLElement;
  permissionRisk: HTMLElement;
  permissionFlag: HTMLElement;
  permissionDetail: HTMLElement;
  permissionDetailMore: HTMLElement;
  permissionPreview: HTMLDetailsElement;
  permissionPreviewSummary: HTMLElement;
  permissionPreviewBody: HTMLElement;
  permissionNote: HTMLElement;
  /** What scrolls: the title, the facts, the whole text. */
  permissionBody?: HTMLElement | null;
  permissionCount?: HTMLElement | null;
  permissionFacts?: HTMLElement | null;
  permissionWarnings?: HTMLElement | null;
  permissionExact?: HTMLElement | null;
  permissionExactLabel?: HTMLElement | null;
  permissionWords?: HTMLElement | null;
  permissionChoices?: HTMLElement | null;
  permissionChoicesToggle?: HTMLButtonElement | null;
  permissionGuardHint: HTMLElement;
  permissionAsk: HTMLElement;
  permissionAllow: HTMLElement;
  permissionSession: HTMLButtonElement;
  permissionDeny: HTMLElement;
  permissionImpactCard?: HTMLElement | null;
  permissionImpactActionTarget?: HTMLElement | null;
  permissionImpactReversibility?: HTMLElement | null;
  permissionImpactBlastRadius?: HTMLElement | null;
  permissionTrustOnce?: HTMLButtonElement | null;
  approvalBudgetCard?: HTMLElement | null;
  approvalBudgetTitle?: HTMLElement | null;
  approvalBudgetDetail?: HTMLElement | null;
  approvalBudgetFresh?: HTMLButtonElement | null;
  approvalBudgetDismiss?: HTMLButtonElement | null;
  onStartFreshFromBudget?: () => void;
  liveScroll: HTMLElement;
  logLive: HTMLElement;
  askInput: HTMLTextAreaElement;
  isLogOpen: () => boolean;
  liveHasContent: () => boolean;
  getLastTypedAt: () => number | null;
  showBalloon: () => void;
  updateLayout: () => void;
}

export interface PermissionController {
  showNextPermission(): void;
  showApprovalBudgetPaused(summary: ApprovalBudgetSnapshot): void;
  clearApprovalBudgetPaused(): void;
  answerPermission(
    decision: "allow" | "allow-session" | "deny",
    by: "pointer" | "key-on-button" | "escape",
    key?: string,
  ): void;
}

function renderDiffPreview(body: HTMLElement, text: string): void {
  body.replaceChildren(
    ...text.split("\n").map((line) => {
      const div = document.createElement("div");
      div.className =
        line.startsWith("+") && !line.startsWith("+++")
          ? "diff-line diff-add"
          : line.startsWith("-") && !line.startsWith("---")
            ? "diff-line diff-del"
            : line.startsWith("@@")
              ? "diff-line diff-hunk"
              : "diff-line";
      div.textContent = line === "" ? " " : line;
      return div;
    }),
  );
}

/** What a question touches, whether it can be undone, whether anything is sent: one line each. */
function factElement(row: FactRow, facts: QuestionFacts): HTMLElement {
  const line = document.createElement("div");
  line.className = "fact";
  line.dataset["fact"] = row.id;
  line.dataset["tone"] = row.tone;
  const label = document.createElement("dt");
  label.textContent = row.label;
  const answer = document.createElement("dd");
  answer.textContent = row.text;
  if (row.id === "undo" && facts.undo.detail) answer.title = facts.undo.detail;
  const drawing =
    row.id === "sent" ? (facts.sent.answer === "no" ? "sent" : "cloud") : row.id;
  line.append(icon(drawing), label, answer);
  return line;
}

/** Puts the text in as it is; a path or an address goes to the next line whole while it fits there. */
function renderExact(box: HTMLElement, text: string): void {
  if (text.length > WHOLE_WORDS_UP_TO) {
    box.textContent = text;
    return;
  }
  box.replaceChildren(
    ...text
      .split(/(\s+)/)
      .filter((part) => part !== "")
      .map((part) => {
        if (/^\s/.test(part)) return document.createTextNode(part);
        const word = document.createElement("span");
        word.className = "word";
        word.textContent = part;
        return word;
      }),
  );
}

/** Whether a preview only repeats the words he reads above it, as the one of a command does. */
function saysTheSame(diff: string, exact: string): boolean {
  if (diff.trim() === exact.trim()) return true;
  const lines = diff.split("\n").filter((line) => !/^(?:@@|\+\+\+|---)/.test(line));
  return (
    lines.every((line) => line.startsWith("+")) &&
    lines.map((line) => line.slice(1).replace(/^\$ /, "")).join("\n").trim() === exact.trim()
  );
}

export function createPermissionController(deps: PermissionControllerDeps): PermissionController {
  const {
    bridge,
    permissionQueue,
    answeredPermissions,
    permissionCard,
    permissionTitle,
    permissionRisk,
    permissionFlag,
    permissionDetail,
    permissionDetailMore,
    permissionPreview,
    permissionPreviewSummary,
    permissionPreviewBody,
    permissionNote,
    permissionCount,
    permissionFacts,
    permissionWarnings,
    permissionExact,
    permissionExactLabel,
    permissionWords,
    permissionChoices,
    permissionChoicesToggle,
    permissionGuardHint,
    permissionAsk,
    permissionAllow,
    permissionSession,
    permissionDeny,
    permissionImpactCard,
    permissionImpactActionTarget,
    permissionImpactReversibility,
    permissionImpactBlastRadius,
    permissionTrustOnce,
    approvalBudgetCard,
    approvalBudgetTitle,
    approvalBudgetDetail,
    approvalBudgetFresh,
    approvalBudgetDismiss,
    liveScroll,
    logLive,
    askInput,
  } = deps;
  const permissionBody = deps.permissionBody ?? permissionCard;
  const yesButtons = [permissionAllow, permissionSession, permissionTrustOnce ?? null];
  const answerButtons = [...yesButtons, permissionDeny];

  let shownPermissionId: string | null = null;
  let permissionShownAt = 0;
  let permissionButtonFocusedAt: number | null = null;
  let permissionPointerDownAt: number | null = null;
  let lastPermissionKey: string | undefined;
  /** When the end of the question on show came into view; null while it has not. */
  let permissionReadAt: number | null = null;
  let activeDeclassification: { toolName: string; exactTarget: string; ttlMs: 120_000 } | null =
    null;
  let declassifyInFlight = false;

  /** A yes needs the whole question to have been on show; what was seen once stays seen. */
  function setRead(at: number | null): void {
    permissionReadAt = at;
    permissionCard.dataset["read"] = at === null ? "no" : "yes";
    permissionDetailMore.hidden = at !== null;
    for (const button of yesButtons) {
      if (at === null) button?.setAttribute("aria-disabled", "true");
      else button?.removeAttribute("aria-disabled");
    }
  }

  function lookForTheEnd(): void {
    if (permissionReadAt !== null || shownPermissionId === null) return;
    // Laid out is not shown: her window may be hidden, or the card in a panel that is.
    if (document.visibilityState === "hidden" || permissionCard.checkVisibility?.() === false) return;
    const end = permissionExact?.hidden === true ? permissionTitle : permissionDetail;
    const seenDownTo = permissionBody.getBoundingClientRect().bottom;
    if (end.getBoundingClientRect().bottom <= seenDownTo + 1) setRead(performance.now());
  }

  permissionBody.addEventListener("scroll", lookForTheEnd, { passive: true });
  document.addEventListener("visibilitychange", lookForTheEnd);
  new ResizeObserver(lookForTheEnd).observe(permissionBody);
  permissionDetailMore.addEventListener("click", () => {
    permissionBody.scrollBy({
      top: Math.max(40, permissionBody.clientHeight * 0.85),
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });
  });

  function setChoicesOpen(open: boolean): void {
    if (!permissionChoices) return;
    permissionChoices.hidden = !open;
    permissionChoicesToggle?.setAttribute("aria-expanded", String(open));
    if (open) permissionChoices.scrollIntoView?.({ block: "nearest" });
  }
  permissionChoicesToggle?.addEventListener("click", () =>
    setChoicesOpen(permissionChoices?.hidden === true),
  );

  function showNextPermission(): void {
    const request = permissionQueue[0];
    permissionCard.hidden = request === undefined;
    const isNew = request !== undefined && request.id !== shownPermissionId;
    if (isNew) permissionShownAt = performance.now();
    shownPermissionId = request?.id ?? null;
    if (permissionCount) {
      permissionCount.hidden = permissionQueue.length < 2;
      permissionCount.textContent = `1 of ${permissionQueue.length}`;
    }
    if (isNew || !request) {
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && permissionCard.contains(focused)) focused.blur();
      permissionButtonFocusedAt = null;
      permissionPointerDownAt = null;
      permissionGuardHint.hidden = true;
      permissionGuardHint.textContent = "";
      permissionAsk.textContent = "";
      activeDeclassification = null;
      declassifyInFlight = false;
      if (permissionTrustOnce) {
        permissionTrustOnce.hidden = true;
        permissionTrustOnce.disabled = false;
      }
    }
    if (request && isNew) {
      const risk: PermissionRiskLevel = request.risk ?? (request.sensitive ? "high-impact" : "modify");
      const impact = formatActionImpactCard(request);
      const facts = questionFactsOf(request);
      setRead(null);
      setChoicesOpen(false);
      permissionCard.dataset["undo"] = facts.undo.tone;
      permissionTitle.textContent = facts.title;
      permissionFacts?.replaceChildren(
        ...questionFactRows(facts).map((row) => factElement(row, facts)),
      );
      if (permissionWarnings) {
        const warnings = [
          ...(facts.privateData ? [QUESTION_WORDS.privateAtPc] : []),
          ...facts.warnings,
        ];
        permissionWarnings.hidden = warnings.length === 0;
        permissionWarnings.replaceChildren(
          ...warnings.map((words) => {
            const line = document.createElement("li");
            line.textContent = words;
            return line;
          }),
        );
      }
      permissionRisk.dataset["risk"] = risk;
      permissionRisk.textContent = RISK_LABELS[risk];

      // 4-Row ActionPreview Impact Card (Rows 1–3 structured rows + Row 4 expandable diff)
      if (permissionImpactCard) {
        permissionImpactCard.hidden = false;
      }
      if (permissionImpactActionTarget) {
        permissionImpactActionTarget.textContent = `${impact.actionLabel} → ${impact.exactTarget}`;
      }
      if (permissionImpactReversibility) {
        // The same answer as in the facts above: the preview only knows that a copy may be made.
        const { answer, text, detail } = facts.undo;
        permissionImpactReversibility.dataset["tone"] = UNDO_TONES[answer];
        permissionImpactReversibility.textContent = text;
        permissionImpactReversibility.title = detail ?? "";
      }
      if (permissionImpactBlastRadius) {
        permissionImpactBlastRadius.textContent = impact.blastRadiusSummary;
      }

      renderExact(permissionDetail, facts.exact.text);
      if (permissionExact) permissionExact.hidden = facts.exact.text === "";
      if (permissionExactLabel) permissionExactLabel.textContent = facts.exact.label;
      const herWords = facts.herWords ?? request.note ?? "";
      permissionNote.textContent = herWords;
      if (permissionWords) permissionWords.hidden = herWords === "";
      permissionBody.scrollTop = 0;
      if (impact.counterfactualDiffText && !saysTheSame(impact.counterfactualDiffText, facts.exact.text)) {
        permissionPreviewSummary.textContent = ACTION_WORDS.whatWouldChange;
        renderDiffPreview(permissionPreviewBody, impact.counterfactualDiffText);
        permissionPreview.open = true;
        permissionPreview.hidden = false;
      } else {
        permissionPreviewBody.replaceChildren();
        permissionPreview.open = false;
        permissionPreview.hidden = true;
      }

      if (
        permissionTrustOnce &&
        impact.declassification &&
        impact.declassification.eligible &&
        typeof bridge.approvalPreview?.declassifyTargetOnce === "function"
      ) {
        activeDeclassification = {
          toolName: impact.declassification.toolName,
          exactTarget: impact.declassification.exactTarget,
          ttlMs: impact.declassification.ttlMs,
        };
        permissionTrustOnce.textContent = impact.declassification.buttonLabel;
        permissionTrustOnce.dataset["toolName"] = impact.declassification.toolName;
        permissionTrustOnce.dataset["exactTarget"] = impact.declassification.exactTarget;
        permissionTrustOnce.hidden = false;
        permissionTrustOnce.disabled = false;
      } else if (permissionTrustOnce) {
        permissionTrustOnce.hidden = true;
      }
      permissionCard.classList.toggle("is-sensitive", request.sensitive);
      permissionFlag.hidden = !request.sensitive;
      permissionSession.hidden = !request.canRemember;
      const [firstLine = "", ...rest] = facts.exact.text.split("\n");
      const more =
        rest.length === 0 ? "" : ` (and ${rest.length} more ${rest.length === 1 ? "line" : "lines"})`;
      const asking = [
        `${QUESTION_WORDS.heading}. ${facts.title}`,
        ...questionFactRows(facts).map((row) => `${row.label.replace(/\?$/, "")}: ${row.text}`),
        ...(firstLine === "" ? [] : [`${facts.exact.label}: ${firstLine.slice(0, 300)}${more}`]),
        "Answer with the buttons in her window, or press Escape for no.",
      ].join("\n");
      window.setTimeout(() => {
        if (shownPermissionId === request.id) permissionAsk.textContent = asking;
      }, 60);
      deps.showBalloon();
      liveScroll.scrollTop = liveScroll.scrollHeight;
    } else if (request) {
      deps.showBalloon();
    } else if (deps.isLogOpen()) {
      logLive.hidden = !deps.liveHasContent();
      if (document.activeElement === document.body) askInput.focus();
    }
    deps.updateLayout();
    lookForTheEnd();
    // Her window grows for the question after this: what is in view is looked at again then.
    if (request && isNew) window.requestAnimationFrame(lookForTheEnd);
  }

  function answerPermission(
    decision: "allow" | "allow-session" | "deny",
    by: "pointer" | "key-on-button" | "escape",
    key?: string,
  ): void {
    const request = permissionQueue[0];
    if (!request || declassifyInFlight || answeredPermissions.has(request.id)) return;
    const risk: PermissionRiskLevel = request.risk ?? (request.sensitive ? "high-impact" : "modify");
    const counts = mayAnswer({
      now: performance.now(),
      shownAt: permissionShownAt,
      guardMs: PERMISSION_CLICK_GUARD_MS,
      by,
      buttonFocusedAt: permissionButtonFocusedAt,
      pointerDownAt: permissionPointerDownAt,
      risk,
      decision,
      lastTypedAt: deps.getLastTypedAt(),
      inputFocused: document.activeElement === askInput,
      readAt: permissionReadAt,
      ...(key ? { key } : {}),
    });
    if (!counts) {
      if (by === "key-on-button" && risk === "high-impact" && decision !== "deny") {
        permissionGuardHint.textContent = CLICK_NEEDED;
        permissionGuardHint.hidden = false;
      }
      return;
    }
    answeredPermissions.set(request.id, decision);
    bridge.answerPermission(request.id, decision);
  }

  function isAnswerButton(target: EventTarget | null): boolean {
    return answerButtons.some((button) => button !== null && button.contains(target as Node | null));
  }

  permissionCard.addEventListener("focusin", (event) => {
    if (isAnswerButton(event.target)) permissionButtonFocusedAt = performance.now();
  });
  permissionCard.addEventListener("keydown", (event) => {
    if (isAnswerButton(event.target) && (event.key === "Enter" || event.key === " ")) {
      lastPermissionKey = event.key;
      window.setTimeout(() => {
        if (lastPermissionKey === event.key) lastPermissionKey = undefined;
      }, 300);
    }
  });
  permissionCard.addEventListener("pointerdown", (event) => {
    if (isAnswerButton(event.target)) {
      permissionPointerDownAt = performance.now();
    }
  });

  function answerWith(decision: "allow" | "allow-session" | "deny"): (event: MouseEvent) => void {
    return (event) => {
      const key = lastPermissionKey;
      lastPermissionKey = undefined;
      answerPermission(decision, event.detail === 0 ? "key-on-button" : "pointer", key);
    };
  }

  permissionAllow.addEventListener("click", answerWith("allow"));
  permissionSession.addEventListener("click", answerWith("allow-session"));
  permissionDeny.addEventListener("click", answerWith("deny"));

  permissionTrustOnce?.addEventListener("click", (event) => {
    const request = permissionQueue[0];
    const binding = activeDeclassification;
    if (!request || !binding || declassifyInFlight || answeredPermissions.has(request.id)) return;
    const key = lastPermissionKey;
    lastPermissionKey = undefined;
    const by: "pointer" | "key-on-button" = event.detail === 0 ? "key-on-button" : "pointer";
    const risk: PermissionRiskLevel = request.risk ?? (request.sensitive ? "high-impact" : "modify");
    const counts = mayAnswer({
      now: performance.now(),
      shownAt: permissionShownAt,
      guardMs: PERMISSION_CLICK_GUARD_MS,
      by,
      buttonFocusedAt: permissionButtonFocusedAt,
      pointerDownAt: permissionPointerDownAt,
      risk,
      decision: "allow",
      lastTypedAt: deps.getLastTypedAt(),
      inputFocused: document.activeElement === askInput,
      readAt: permissionReadAt,
      ...(key ? { key } : {}),
    });
    if (!counts) {
      if (by === "key-on-button" && risk === "high-impact") {
        permissionGuardHint.textContent = CLICK_NEEDED;
        permissionGuardHint.hidden = false;
      }
      return;
    }
    const api = bridge.approvalPreview?.declassifyTargetOnce;
    if (!api) return;
    declassifyInFlight = true;
    permissionTrustOnce.disabled = true;
    void api({
      permissionId: request.id,
      toolName: binding.toolName,
      target: binding.exactTarget,
      ttlMs: binding.ttlMs,
    })
      .then((res) => {
        if (res.ok) {
          answeredPermissions.set(request.id, "allow");
          permissionGuardHint.textContent =
            "Trusted exactly this, once, for 2 minutes. Everything else is still asked.";
          permissionGuardHint.hidden = false;
        } else {
          permissionGuardHint.textContent =
            res.error ?? "That could not be trusted. Allow it once instead, or say no.";
          permissionGuardHint.hidden = false;
          permissionTrustOnce.disabled = false;
        }
      })
      .catch((error: unknown) => {
        permissionGuardHint.textContent =
          error instanceof Error ? error.message : String(error);
        permissionGuardHint.hidden = false;
        permissionTrustOnce.disabled = false;
      })
      .finally(() => {
        declassifyInFlight = false;
      });
  });

  function showApprovalBudgetPaused(summary: ApprovalBudgetSnapshot): void {
    if (!approvalBudgetCard) return;
    const view = formatApprovalBudgetPauseCard(summary);
    if (approvalBudgetTitle) approvalBudgetTitle.textContent = view.title;
    if (approvalBudgetDetail) {
      approvalBudgetDetail.textContent = view.detail;
      approvalBudgetDetail.title = `${view.turnCounter}, ${view.episodeCounter}`;
    }
    approvalBudgetCard.dataset["turnEscalations"] = String(summary.turnEscalations);
    approvalBudgetCard.dataset["episodeEscalations"] = String(summary.episodeEscalations);
    approvalBudgetCard.hidden = false;
    deps.showBalloon();
    deps.updateLayout();
  }

  function clearApprovalBudgetPaused(): void {
    if (!approvalBudgetCard) return;
    approvalBudgetCard.hidden = true;
    deps.updateLayout();
  }

  approvalBudgetFresh?.addEventListener("click", () => {
    clearApprovalBudgetPaused();
    void Promise.resolve(bridge.approvalPreview?.resetApprovalBudget?.()).catch(() => undefined);
    deps.onStartFreshFromBudget?.();
  });

  approvalBudgetDismiss?.addEventListener("click", () => {
    clearApprovalBudgetPaused();
  });

  return {
    showNextPermission,
    showApprovalBudgetPaused,
    clearApprovalBudgetPaused,
    answerPermission,
  };
}
