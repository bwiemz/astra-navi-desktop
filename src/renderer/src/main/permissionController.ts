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
import { giveFocus } from "./giveFocus.ts";
import { icon } from "./icons.ts";

const PERMISSION_CLICK_GUARD_MS = 450;
/** While something lies over a question: how often it is looked whether that is gone. */
const LOOK_AGAIN_MS = 250;
/** So many frames without a change, and her window and the card have the size they are to have. */
const STILL_FRAMES = 2;
/** A card with less of the text in view than this shows no line of it. */
const ONE_LINE_PX = 18;
/** How close together it is looked for what lies over her words: less than a line, and three letters. */
const LOOK_EVERY_PX = { across: 24, down: 12 };

const RISK_LABELS: Record<PermissionRiskLevel, string> = {
  "read-only": "Only looks",
  modify: "Changes something",
  "high-impact": "High impact",
};

const HER_WORDS = "Why, in her own words";
const NOTE_WITH_IT = "What came with the question";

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
  /** What the app itself said about why it asks. */
  permissionReasons?: HTMLElement | null;
  permissionNoteLabel?: HTMLElement | null;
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
  /** Under "More choices": no to this, and to everything after it. */
  permissionHandsOff?: HTMLButtonElement | null;
  approvalBudgetCard?: HTMLElement | null;
  approvalBudgetTitle?: HTMLElement | null;
  approvalBudgetDetail?: HTMLElement | null;
  approvalBudgetFresh?: HTMLButtonElement | null;
  approvalBudgetDismiss?: HTMLButtonElement | null;
  onStartFreshFromBudget?: () => void;
  liveScroll: HTMLElement;
  logLive: HTMLElement;
  askInput: HTMLTextAreaElement;
  /** Takes the focus after the last answer when what had it before is gone. */
  focusAfter?: HTMLElement;
  isLogOpen: () => boolean;
  liveHasContent: () => boolean;
  getLastTypedAt: () => number | null;
  /** The part of the page her window shows. */
  windowBox?: () => { y: number; width: number; height: number };
  /** Her window was asked to grow and has not yet. */
  isWindowGrowing?: () => boolean;
  showBalloon: () => void;
  updateLayout: () => void;
}

export interface PermissionController {
  showNextPermission(): void;
  /** What hid the question, or lay over it, is gone: it is as new under his pointer. */
  appearedAgain(): void;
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

function fillList(list: HTMLElement | null | undefined, lines: readonly string[]): void {
  if (!list) return;
  list.hidden = lines.length === 0;
  list.replaceChildren(
    ...lines.map((words) => {
      const line = document.createElement("li");
      line.textContent = words;
      return line;
    }),
  );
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
    permissionReasons,
    permissionNoteLabel,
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
    permissionHandsOff,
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
  /**
   * How much of the question, from its top, has been on show without a gap: 0 to 1. A jump over a
   * part (to the choices below it, or to a button the Tab key went to) does not count as reading.
   */
  let seenShare = 0;
  /** The size of the card then. */
  let sizeWhenRead = { width: 0, height: 0 };
  let activeDeclassification: { toolName: string; exactTarget: string; ttlMs: 120_000 } | null =
    null;
  let declassifyInFlight = false;
  /** What had the focus before he went to her question. */
  let focusBefore: HTMLElement | null = null;
  let lookAgainTimer: number | undefined;
  let waitingForStillness = false;

  /** Something else of her window lies over a part of what he has to read. */
  function isCovered(): boolean {
    const { left, top, width, height } = permissionBody.getBoundingClientRect();
    const across = Math.max(1, Math.ceil(width / LOOK_EVERY_PX.across));
    const down = Math.max(1, Math.ceil(height / LOOK_EVERY_PX.down));
    for (let row = 0; row < down; row += 1) {
      for (let column = 0; column < across; column += 1) {
        const there = document.elementFromPoint?.(
          left + ((column + 0.5) * width) / across,
          top + ((row + 0.5) * height) / down,
        );
        if (there && !permissionBody.contains(there) && !there.contains(permissionBody)) return true;
      }
    }
    return false;
  }

  function appearedAgain(): void {
    permissionShownAt = performance.now();
    permissionButtonFocusedAt = null;
    permissionPointerDownAt = null;
    lookForTheEnd();
  }

  /**
   * A yes needs the whole question to have been on show; what was seen once stays seen, for as long
   * as the card has the room it had then.
   */
  function setRead(at: number | null): void {
    permissionReadAt = at;
    if (at === null) seenShare = 0;
    permissionCard.dataset["read"] = at === null ? "no" : "yes";
    // Whether there is more below is not known before the card has its size.
    permissionDetailMore.hidden = true;
    for (const button of yesButtons) {
      if (at === null) button?.setAttribute("aria-disabled", "true");
      else button?.removeAttribute("aria-disabled");
    }
  }

  const endOfText = (): DOMRect =>
    (permissionExact?.hidden === true ? permissionTitle : permissionDetail).getBoundingClientRect();

  function seenDownTo(): number {
    const { bottom } = permissionBody.getBoundingClientRect();
    const box = deps.windowBox?.();
    return box ? Math.min(bottom, box.y + box.height) : bottom;
  }

  /** The end of the exact text is in view, or was scrolled past. */
  function isEndAbove(): boolean {
    const end = endOfText();
    const { top } = permissionBody.getBoundingClientRect();
    const down = seenDownTo();
    return down - top >= Math.min(ONE_LINE_PX, end.height) && end.bottom <= down + 1;
  }

  /** Where the view begins and ends now, as shares of the question. */
  function shareInView(): { from: number; to: number; length: number } {
    const start = permissionBody.getBoundingClientRect().top - permissionBody.scrollTop;
    const length = Math.max(1, endOfText().bottom - start);
    return { from: permissionBody.scrollTop / length, to: (seenDownTo() - start) / length, length };
  }

  /** Adds what is in view to what was seen, unless something between the two was left out. */
  function noteSeen(): boolean {
    const { from, to, length } = shareInView();
    if (from * length > seenShare * length + 1) return false;
    seenShare = Math.max(seenShare, to);
    return true;
  }

  /** What must stand still: sizes as laid out, which a card that is still flying in has already. */
  function sizesNow(): string {
    const box = deps.windowBox?.();
    const { offsetWidth, offsetHeight } = permissionCard;
    return [shownPermissionId, box?.width, box?.height, offsetWidth, offsetHeight, permissionBody.clientHeight].join();
  }

  /**
   * Looks whether he has the end in view, once nothing has moved for two frames: a question often
   * comes while her window still grows for it, and is laid out in another way until then.
   */
  function lookForTheEnd(): void {
    if (waitingForStillness || permissionReadAt !== null || shownPermissionId === null) return;
    waitingForStillness = true;
    let last = sizesNow();
    let still = 0;
    const onFrame = (): void => {
      const now = sizesNow();
      still = now === last && deps.isWindowGrowing?.() !== true ? still + 1 : 0;
      last = now;
      if (still < STILL_FRAMES) {
        window.requestAnimationFrame(onFrame);
        return;
      }
      waitingForStillness = false;
      decideWhetherRead();
    };
    window.requestAnimationFrame(onFrame);
  }

  function decideWhetherRead(): void {
    if (permissionReadAt !== null || shownPermissionId === null) return;
    // Laid out is not shown: her window may be hidden, or the card in a panel that is.
    if (document.visibilityState === "hidden" || permissionCard.checkVisibility?.() === false) return;
    const isWhole = noteSeen();
    if (!isWhole || !isEndAbove()) {
      permissionDetailMore.hidden = false;
      return;
    }
    if (!isCovered()) {
      setRead(performance.now());
      sizeWhenRead = { width: permissionCard.offsetWidth, height: permissionCard.offsetHeight };
      return;
    }
    window.clearTimeout(lookAgainTimer);
    lookAgainTimer = window.setTimeout(lookForTheEnd, LOOK_AGAIN_MS);
  }

  /** A card with less room than when he read it may hide what he is about to allow. */
  function onCardResized(): void {
    const { offsetWidth, offsetHeight } = permissionCard;
    const shrank =
      offsetHeight > 0 && (offsetHeight < sizeWhenRead.height || offsetWidth < sizeWhenRead.width);
    if (permissionReadAt !== null && shrank && !isEndAbove()) {
      setRead(null);
      seenShare = shareInView().from;
    }
    lookForTheEnd();
  }

  permissionBody.addEventListener(
    "scroll",
    () => {
      if (permissionReadAt === null && document.visibilityState !== "hidden" && deps.isWindowGrowing?.() !== true) {
        noteSeen();
      }
      lookForTheEnd();
    },
    { passive: true },
  );
  document.addEventListener("visibilitychange", lookForTheEnd);
  const cardSize = new ResizeObserver(onCardResized);
  cardSize.observe(permissionCard);
  cardSize.observe(permissionBody);
  permissionDetailMore.addEventListener("click", () => {
    const { from, length } = shareInView();
    // One page further, or back to where he had read to.
    const isPast = from > seenShare;
    permissionBody.scrollBy({
      top: isPast
        ? (seenShare - from) * length - ONE_LINE_PX
        : Math.max(40, permissionBody.clientHeight * 0.85),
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

  function giveFocusBack(): void {
    giveFocus(focusBefore, deps.isLogOpen() ? null : deps.focusAfter);
  }

  function showNextPermission(): void {
    const request = permissionQueue[0];
    const holder = document.activeElement;
    // Her plates only stand in the card while she asks: what has the focus there keeps it.
    const onPlate = holder?.closest(".front-plates") != null;
    const hadFocus = permissionCard.contains(holder) && !onPlate;
    permissionCard.hidden = request === undefined;
    const isNew = request !== undefined && request.id !== shownPermissionId;
    if (isNew) permissionShownAt = performance.now();
    shownPermissionId = request?.id ?? null;
    if (permissionCount) {
      permissionCount.hidden = permissionQueue.length < 2;
      permissionCount.textContent = `1 of ${permissionQueue.length}`;
    }
    if (isNew || !request) {
      if (holder instanceof HTMLElement && hadFocus) holder.blur();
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
      const warnings = [
        ...(facts.privateData ? [QUESTION_WORDS.privateAtPc] : []),
        ...facts.warnings,
      ];
      fillList(permissionWarnings, warnings);
      const reasons = facts.reasons ?? [];
      fillList(permissionReasons, reasons);
      // The rules ask about these with care: what they said is no side note then.
      if (permissionReasons) permissionReasons.dataset["tone"] = request.sensitive ? "care" : "plain";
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
      // Without the checker's reasons nobody told her words and the app's apart: then the whole
      // note stands here, and passes for neither.
      const note = (facts.reasons === undefined ? request.note : facts.herWords) ?? "";
      permissionNote.textContent = note;
      if (permissionWords) permissionWords.hidden = note === "";
      if (permissionNoteLabel) {
        permissionNoteLabel.textContent = note === facts.herWords ? HER_WORDS : NOTE_WITH_IT;
      }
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
      permissionFlag.hidden = !facts.privateData;
      permissionSession.hidden = !request.canRemember;
      const [firstLine = "", ...rest] = facts.exact.text.split("\n");
      const more =
        rest.length === 0 ? "" : ` (and ${rest.length} more ${rest.length === 1 ? "line" : "lines"})`;
      const asking = [
        `${QUESTION_WORDS.heading}. ${facts.title}`,
        ...questionFactRows(facts).map((row) => `${row.label.replace(/\?$/, "")}: ${row.text}`),
        ...warnings,
        ...reasons,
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
    } else {
      // What made way for the question is on show again before the focus goes back to it.
      deps.updateLayout();
      if (hadFocus || (focusBefore && holder === document.body)) giveFocusBack();
      focusBefore = null;
      if (deps.isLogOpen()) {
        logLive.hidden = !deps.liveHasContent();
        if (document.activeElement === document.body) askInput.focus();
      }
    }
    deps.updateLayout();
    // The message box and other things make way for a question on a short screen.
    if (request && isNew && !hadFocus && holder instanceof HTMLElement && holder !== document.body) {
      if (holder.checkVisibility?.() === false) focusBefore = holder;
    }
    lookForTheEnd();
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
    const from = event.relatedTarget;
    if (from instanceof HTMLElement && !permissionCard.contains(from)) focusBefore = from;
    if (isAnswerButton(event.target)) permissionButtonFocusedAt = performance.now();
  });
  permissionCard.addEventListener("keydown", (event) => {
    // A key held down from before must not run on into an answer.
    if (event.repeat && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      return;
    }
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

  // Hands off comes first, so nothing of hers runs on in between. The no needs no guard: it can
  // only be pressed under "More choices", which every new question closes.
  permissionHandsOff?.addEventListener("click", () => {
    bridge.setHandsOff(true);
    const request = permissionQueue[0];
    if (!request || answeredPermissions.has(request.id)) return;
    answeredPermissions.set(request.id, "deny");
    bridge.answerPermission(request.id, "deny");
  });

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
    appearedAgain,
    showApprovalBudgetPaused,
    clearApprovalBudgetPaused,
    answerPermission,
  };
}
