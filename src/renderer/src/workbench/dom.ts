import { icon, type IconName } from "./icons.ts";

/** Typed DOM element builder shared across Workbench tab panels. */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function button(label: string, className = "btn", mark?: IconName): HTMLButtonElement {
  if (!mark) {
    const plain = el("button", className, label);
    plain.type = "button";
    return plain;
  }
  const node = el("button", className);
  node.type = "button";
  node.append(icon(mark, "i i-s"), el("span", "", label));
  return node;
}

/**
 * Runs `work` for a press, once at a time. The button is busy meanwhile, and not disabled: a
 * disabled button loses the keyboard's place.
 */
export function onPress(node: HTMLButtonElement, work: () => Promise<unknown>): void {
  let busy = false;
  node.addEventListener("click", () => {
    if (busy || node.disabled) return;
    busy = true;
    node.setAttribute("aria-busy", "true");
    void work().finally(() => {
      busy = false;
      node.setAttribute("aria-busy", "false");
    });
  });
}

/** A fold with its words; what is in it stays in the page while it is closed. */
export function fold(label: string, className = "fold"): HTMLDetailsElement {
  const node = el("details", className);
  node.appendChild(el("summary", "", label));
  return node;
}

/** What stands where a list would be: what this is for, and what to do first. */
export function emptyState(mark: IconName, title: string, words: string): HTMLElement {
  const node = el("div", "empty");
  node.append(icon(mark, "i i-l"), el("h3", "", title), el("p", "", words));
  return node;
}

export function loadingState(words = "One moment."): HTMLElement {
  const node = el("div", "empty is-loading");
  node.setAttribute("role", "status");
  node.append(icon("busy", "i i-l"), el("p", "", words));
  return node;
}

/** Something could not be read: said plainly, with the one thing to do about it. */
export function problemState(
  title: string,
  words: string,
  again: () => Promise<unknown>,
  /** What the program itself said, for whoever looks into it. */
  cause = "",
): HTMLElement {
  const node = el("div", "empty is-problem");
  node.setAttribute("role", "alert");
  const retry = button("Try again");
  onPress(retry, again);
  node.append(icon("warn", "i i-l"), el("h3", "", title), el("p", "", words), retry);
  if (cause) {
    const more = fold("Technical details");
    more.appendChild(el("p", "mono", cause));
    node.appendChild(more);
  }
  return node;
}

/**
 * Puts these children in `parent`, and touches it only when they are not there already: what is
 * open, focused or scrolled in a child that stays is not disturbed by a live update.
 */
export function setChildren(parent: HTMLElement, next: readonly HTMLElement[]): void {
  const now = Array.from(parent.children);
  if (now.length === next.length && next.every((node, at) => node === now[at])) return;
  const focused = document.activeElement as HTMLElement | null;
  parent.replaceChildren(...next);
  if (
    focused &&
    focused !== document.activeElement &&
    next.some((node) => node.contains(focused))
  ) {
    focused.focus({ preventScroll: true });
  }
}

/**
 * A long list in parts: thousands of rows drawn at once are slow, and nobody reads them at once.
 * How far he opened it is kept on `owner`, which stays when the list is drawn anew.
 */
export function pagedList<T>(
  owner: HTMLElement,
  items: readonly T[],
  draw: (item: T) => HTMLElement,
  className = "rows",
  size = 60,
): HTMLElement {
  const wrap = el("div", "paged");
  const list = el("div", className);
  wrap.appendChild(list);
  let drawn = 0;
  const more = button("", "btn btn-plain more-rows");
  const show = (upTo: number): HTMLElement | null => {
    const next = items.slice(drawn, upTo).map(draw);
    list.append(...next);
    drawn += next.length;
    more.hidden = drawn >= items.length;
    more.textContent = `Show more (${items.length - drawn} left)`;
    return next[0] ?? null;
  };
  show(Math.max(size, Number(owner.dataset.shown) || 0));
  if (drawn < items.length) wrap.appendChild(more);
  more.addEventListener("click", () => {
    const first = show(drawn + size);
    owner.dataset.shown = String(drawn);
    // The button may be gone now: the keyboard goes on at the first new row.
    if (more.hidden && first) {
      first.tabIndex = -1;
      first.focus({ preventScroll: true });
    }
  });
  return wrap;
}

/**
 * Draws the rows of `host` anew and puts the keyboard back where it was: on the same button of the
 * same row, or of the one that took its place. Rows carry their id in `data-id`.
 */
export function keepPlace(host: HTMLElement, draw: () => void): void {
  const active = document.activeElement as HTMLElement | null;
  const row = active && host.contains(active) ? active.closest<HTMLElement>("[data-id]") : null;
  if (!active || !row) {
    draw();
    return;
  }
  const rowsNow = (): HTMLElement[] => Array.from(host.querySelectorAll<HTMLElement>("[data-id]"));
  const at = rowsNow().indexOf(row);
  const label = active.textContent;
  draw();
  if (row.isConnected) return;
  const rows = rowsNow();
  const next = rows.find((entry) => entry.dataset.id === row.dataset.id) ?? rows[Math.min(at, rows.length - 1)];
  const buttons = Array.from(next?.querySelectorAll("button") ?? []);
  (buttons.find((node) => node.textContent === label) ?? buttons[0])?.focus({ preventScroll: true });
}

const waitingDraws = new WeakMap<HTMLElement, () => void>();

/**
 * Draws `host` anew, unless he is typing in it: then once he has left the field, with what is
 * newest by then. A live update must never take the words out of a field.
 */
export function drawUnlessTyping(host: HTMLElement, draw: () => void): void {
  const active = document.activeElement;
  const typing =
    active !== null &&
    active !== undefined &&
    /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName) &&
    host.contains(active);
  if (!typing) {
    waitingDraws.delete(host);
    draw();
    return;
  }
  if (!waitingDraws.has(host)) {
    active.addEventListener(
      "blur",
      () => {
        // After the press that took the focus away, which may be on a button in here.
        setTimeout(() => {
          const latest = waitingDraws.get(host);
          if (latest) drawUnlessTyping(host, latest);
        }, 300);
      },
      { once: true },
    );
  }
  waitingDraws.set(host, draw);
}

/**
 * Asks once more in place, where he is looking, before something that cannot be taken back.
 * The question takes the row's place; Escape or "Keep it" puts everything back.
 */
export function confirmInPlace(
  opener: HTMLButtonElement,
  host: HTMLElement,
  question: { words: string; yes: string; no?: string },
  work: () => Promise<unknown>,
): void {
  if (host.dataset.asking === "yes") return;
  host.dataset.asking = "yes";
  const box = el("div", "confirm");
  box.setAttribute("role", "group");
  box.setAttribute("aria-label", question.yes);
  const no = button(question.no ?? "Keep it");
  const yes = button(question.yes, "btn btn-final");
  const close = (): void => {
    delete host.dataset.asking;
    box.remove();
    opener.setAttribute("aria-expanded", "false");
    if (opener.isConnected) opener.focus({ preventScroll: true });
  };
  no.addEventListener("click", close);
  box.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    close();
  });
  onPress(yes, async () => {
    await work();
    if (box.isConnected) close();
  });
  const actions = el("div", "actions");
  actions.append(no, yes);
  box.append(el("p", "", question.words), actions);
  opener.setAttribute("aria-expanded", "true");
  host.appendChild(box);
  no.focus({ preventScroll: true });
  box.scrollIntoView?.({ block: "nearest" });
}

const DAY = 86_400_000;

function clock(at: Date): string {
  return at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

/** Whole days from today: 0 today, 1 tomorrow, -1 yesterday, by the calendar and not by 24 hours. */
function daysFromToday(at: Date, now: Date): number {
  const day = (when: Date): number =>
    Date.UTC(when.getFullYear(), when.getMonth(), when.getDate()) / DAY;
  return day(at) - day(now);
}

export function dayWords(iso: string, now = new Date()): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "At some time";
  const days = daysFromToday(at, now);
  if (days === 0) return "Today";
  if (days === 1) return "Tomorrow";
  if (days === -1) return "Yesterday";
  const near = Math.abs(days) < 7;
  return at.toLocaleDateString(undefined, {
    weekday: "long",
    ...(near ? {} : { day: "numeric", month: "long" }),
    ...(at.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
}

/** "Tomorrow, 09:00". */
export function whenWords(iso: string, now = new Date()): string {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? "" : `${dayWords(iso, now)}, ${clock(at)}`;
}

/** The same words inside a sentence: "today" is small there, a weekday or a month never is. */
export function midSentence(when: string): string {
  return when.replace(/^(?:Today|Tomorrow|Yesterday|At some time)/, (word) => word.toLowerCase());
}

export function clockWords(iso: string): string {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? "" : clock(at);
}
