import { ACTION_WORDS, QUESTION_WORDS } from "../../../shared/plainWords.ts";
import { questionFactRows, type FactTone, type QuestionFacts } from "../../../shared/questionFacts.ts";
import { button, el } from "./dom.ts";
import { icon, type IconName } from "./icons.ts";

/**
 * A question of hers, with the same rules on every screen: what it touches, whether it can be
 * undone, whether anything is sent, the whole command, then the answers. "Don't allow" works at
 * once. "Allow once" works only after the end of the command has been on the screen, and not for
 * a tap that was already under way when it became possible.
 */
export interface Question {
  readonly facts: QuestionFacts;
  /** What she is asked to allow is high-impact: a yes needs the mouse, as in her own window. */
  readonly sensitive: boolean;
  /** For a step that runs a command and also changes files: the change, shown whole as well. */
  readonly alsoExact?: QuestionFacts["exact"];
  /** What stands in for the checker's words where a question has none of its own. */
  readonly ids?: { readonly body?: string; readonly allow?: string; readonly deny?: string };
}

/** How long an answer that just became possible ignores a tap that was meant for something else. */
export const ANSWER_GUARD_MS = 800;
/** Beyond this many characters the command is one text: a span for each word would be slow. */
const WORDS_UP_TO = 20_000;

const FACT_ICONS: Record<"touches" | "undo" | "sent", IconName> = {
  touches: "folder",
  undo: "undo",
  sent: "home",
};
const TONE_CLASS: Record<FactTone, string> = {
  plain: "",
  ok: "is-ok",
  care: "is-care",
  final: "is-final",
};

function factList(facts: QuestionFacts): HTMLElement {
  const list = el("dl", "facts");
  for (const row of questionFactRows(facts)) {
    const item = el("div", TONE_CLASS[row.tone]);
    item.append(icon(FACT_ICONS[row.id]), el("dt", "", row.label), el("dd", "", row.text));
    list.appendChild(item);
  }
  return list;
}

/** Whole, never shortened. A word stays in one piece, so that "--" never ends a line. */
function commandText(pre: HTMLElement, text: string): void {
  if (text.length > WORDS_UP_TO) {
    pre.appendChild(el("span", "", text));
    return;
  }
  for (const part of text.split(/(\s+)/)) {
    if (part === "") continue;
    pre.appendChild(el("span", /\s/.test(part) ? "" : "word", part));
  }
}

function changeText(pre: HTMLElement, text: string): void {
  for (const line of text.split("\n")) {
    const kind =
      line.startsWith("+") && !line.startsWith("+++")
        ? " diff-add"
        : line.startsWith("-") && !line.startsWith("---")
          ? " diff-del"
          : line.startsWith("@@")
            ? " diff-hunk"
            : "";
    pre.appendChild(el("div", `diff-line${kind}`, line === "" ? " " : line));
  }
}

/**
 * True for a mark that is on the screen in its whole width: it is as wide as the command above
 * it, so where its end is cut off, the end of a line of the command is cut off too.
 */
function wholeWidth({ isIntersecting, intersectionRect, boundingClientRect }: IntersectionObserverEntry): boolean {
  const { width } = boundingClientRect;
  return isIntersecting && width > 1 && intersectionRect.width >= width - 1;
}
/** Told again each time more of it shows, so that a wider window counts too. */
const EACH_TENTH = Array.from({ length: 11 }, (_, at) => at / 10);

/**
 * Calls `then` once `mark` has been on the screen. What is folded away or scrolled out of its box
 * has not been. Only a page that is never laid out has no way to tell, and nobody reads there.
 */
function whenSeen(mark: HTMLElement, then: () => void): void {
  if (typeof IntersectionObserver === "undefined") {
    then();
    return;
  }
  const watch = new IntersectionObserver(
    (entries) => {
      if (!entries.some(wholeWidth)) return;
      watch.disconnect();
      then();
    },
    { threshold: EACH_TENTH },
  );
  watch.observe(mark);
}

/** One page further, never past something: what was jumped over was not read. */
function scrollOnePage(card: HTMLElement, foot: HTMLElement): void {
  let scroller = card.parentElement;
  while (
    scroller &&
    !(scroller.scrollHeight > scroller.clientHeight && /auto|scroll/.test(getComputedStyle(scroller).overflowY))
  ) {
    scroller = scroller.parentElement;
  }
  const on = scroller ?? document.documentElement;
  on.scrollBy?.({ top: Math.max(40, (on.clientHeight - foot.offsetHeight) * 0.8), behavior: "smooth" });
}

export function createQuestionCard(
  question: Question,
  answer: (allowed: boolean) => Promise<{ ok: boolean; message: string }>,
  now: () => number = () => performance.now(),
): HTMLElement {
  const { facts, sensitive, ids } = question;
  const root = el("div", "question ask");
  if (ids?.body) root.id = ids.body;
  root.setAttribute("role", "group");
  root.setAttribute("aria-label", `${QUESTION_WORDS.heading}: ${facts.title}`);
  root.dataset.read = "no";

  const top = el("p", "ask-top");
  top.appendChild(el("strong", "", QUESTION_WORDS.heading));
  root.appendChild(top);
  root.appendChild(el("h3", "ask-title", facts.title));
  if (facts.herWords) root.appendChild(el("p", "sub", `She says: ${facts.herWords}`));
  root.appendChild(factList(facts));
  if (facts.privateData) root.appendChild(el("p", "ask-care", QUESTION_WORDS.privateAtPc));
  for (const warning of facts.warnings) root.appendChild(el("p", "ask-care", warning));
  for (const reason of facts.reasons ?? []) root.appendChild(el("p", "ask-reason", reason));

  for (const exact of [facts.exact, ...(question.alsoExact ? [question.alsoExact] : [])]) {
    if (exact.text === "") continue;
    const box = el("div", "exact");
    box.appendChild(el("span", "exact-label", exact.label));
    const pre = el("pre");
    if (exact.kind === "change") changeText(pre, exact.text);
    else commandText(pre, exact.text);
    box.appendChild(pre);
    root.appendChild(box);
  }

  const more = button(QUESTION_WORDS.scrollToRead, "ask-more", "down");
  const deny = button(ACTION_WORDS.dontAllow);
  const allow = button(ACTION_WORDS.allowOnce);
  if (ids?.deny) deny.id = ids.deny;
  if (ids?.allow) allow.id = ids.allow;
  allow.setAttribute("aria-disabled", "true");
  const actions = el("div", "actions");
  actions.append(deny, allow);
  const said = el("p", "ask-said sub");
  said.setAttribute("role", "status");
  const foot = el("div", "ask-foot");
  foot.append(more, actions, said);
  // The answers stay in sight at the foot while he reads. They stand in their own place, right
  // under the last line of the command, only once this mark behind them is on the screen.
  const end = el("span", "exact-end");
  end.setAttribute("aria-hidden", "true");
  root.append(foot, end);

  const shownAt = now();
  let allowFrom: number | null = null;
  let answered = false;

  whenSeen(end, () => {
    root.dataset.read = "yes";
    allowFrom = now();
    allow.removeAttribute("aria-disabled");
    allow.className = facts.undo.tone === "final" ? "btn btn-final" : "btn btn-main";
  });
  more.addEventListener("click", () => scrollOnePage(root, foot));

  const give = (allowed: boolean): void => {
    answered = true;
    allow.setAttribute("aria-disabled", "true");
    deny.setAttribute("aria-disabled", "true");
    said.textContent = "One moment.";
    void answer(allowed)
      .catch(() => ({ ok: false, message: "That did not get through. Try again." }))
      .then((result) => {
        said.textContent = result.message;
        if (result.ok) return;
        answered = false;
        deny.removeAttribute("aria-disabled");
        if (allowFrom !== null) allow.removeAttribute("aria-disabled");
      });
  };
  deny.addEventListener("click", () => {
    if (!answered && now() - shownAt >= ANSWER_GUARD_MS) give(false);
  });
  allow.addEventListener("click", (event) => {
    if (answered) return;
    if (allowFrom === null) {
      said.textContent = "Read to the end first, then you can allow it.";
      return;
    }
    if (now() - allowFrom < ANSWER_GUARD_MS) return;
    // A press by key has no click count. What is high-impact is not allowed by a key.
    if (sensitive && event.detail === 0) {
      said.textContent = "This one needs the mouse: click Allow once, or choose Don't allow.";
      return;
    }
    give(true);
  });
  // A key held down from before must not run on into an answer.
  root.addEventListener("keydown", (event) => {
    if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
  });
  return root;
}
