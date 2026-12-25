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
 * Puts these children in `parent`, in this order, and moves only what is out of place: what is
 * open, focused, scrolled or pointed at in a child that stays is not disturbed by a live update.
 */
export function setChildren(parent: HTMLElement, next: readonly HTMLElement[]): void {
  const focused = document.activeElement as HTMLElement | null;
  const wanted = new Set<Element>(next);
  for (const node of Array.from(parent.children)) if (!wanted.has(node)) node.remove();
  let at = parent.firstElementChild;
  for (const node of next) {
    if (at !== null && at !== node && at.nextElementSibling === node) {
      // The one in between went further down: it is taken out, and all that follow stay.
      at.remove();
      at = node;
    }
    if (at === node) at = node.nextElementSibling;
    else parent.insertBefore(node, at);
  }
  if (focused && focused !== document.activeElement && parent.contains(focused)) {
    focused.focus({ preventScroll: true });
  }
}

/** Leaves the words alone when they are the same: what he selected in them stays selected. */
export function setText(node: HTMLElement, text: string): void {
  if (node.textContent !== text) node.textContent = text;
}

/** Parts in which he is at work: writing, or about to answer "Forget it?". What draws each anew. */
const drawnBy = new WeakMap<HTMLElement, () => void>();

/** No live update draws this part again until `release`. */
export function hold(part: HTMLElement): void {
  part.dataset.held = "yes";
}
/** He is done here: what came meanwhile is shown now. */
export function release(part: HTMLElement): void {
  if (part.dataset.held === undefined) return;
  delete part.dataset.held;
  for (let node: HTMLElement | null = part; node; node = node.parentElement) drawnBy.get(node)?.();
}
export function onRelease(part: HTMLElement, draw: () => void): void {
  drawnBy.set(part, draw);
}
export function isHeld(part: HTMLElement): boolean {
  return part.dataset.held !== undefined || part.querySelector("[data-held]") !== null;
}

interface PagedList {
  update(items: readonly unknown[], look: RowLook<never>): HTMLElement;
  startOver(): void;
}
const lists = new WeakMap<HTMLElement, PagedList>();

export interface RowLook<T> {
  /** What tells one row from the others; no two rows may have the same. */
  readonly key: (item: T) => string;
  readonly draw: (item: T) => HTMLElement;
  /** What stands there when there is no row at all. */
  readonly empty?: () => HTMLElement;
  readonly className?: string;
  /** Rows drawn at first, and with each "Show more". */
  readonly size?: number;
}

function createPagedList(first: RowLook<never>): PagedList {
  const root = el("div", "paged");
  const list = el("div", first.className ?? "rows");
  const more = button("", "btn btn-plain more-rows");
  const size = first.size ?? 60;
  const rows = new Map<string, { signature: string; node: HTMLElement }>();
  let items: readonly unknown[] = [];
  let look = first as unknown as RowLook<unknown>;
  let shown = size;

  const rowFor = (item: unknown): HTMLElement => {
    const key = look.key(item);
    const signature = JSON.stringify(item);
    const kept = rows.get(key);
    if (kept && (kept.signature === signature || isHeld(kept.node))) return kept.node;
    const node = look.draw(item);
    node.dataset.id = key;
    rows.set(key, { signature, node });
    return node;
  };
  const draw = (): void => {
    const before = Array.from(list.children) as HTMLElement[];
    const next = items.slice(0, shown).map(rowFor);
    const drawn = new Set(next);
    before.forEach((node, at) => {
      if (drawn.has(node) || !isHeld(node)) return;
      next.splice(Math.min(at, next.length), 0, node);
      drawn.add(node);
    });
    setChildren(list, next);
    for (const [key, { node }] of rows) if (!drawn.has(node)) rows.delete(key);
    more.hidden = shown >= items.length;
    more.textContent = `Show more (${items.length - shown} left)`;
    setChildren(root, next.length === 0 && look.empty ? [look.empty()] : [list, more]);
  };
  onRelease(root, () => keepPlace(root, draw));
  more.addEventListener("click", () => {
    const next = items[shown];
    shown += size;
    draw();
    // The button may be gone now: the keyboard goes on at the first new row.
    if (!more.hidden || next === undefined) return;
    const row = rowFor(next);
    row.tabIndex = -1;
    row.focus({ preventScroll: true });
  });
  return {
    update(next, nextLook) {
      items = next;
      look = nextLook as unknown as RowLook<unknown>;
      draw();
      return root;
    },
    startOver() {
      shown = size;
    },
  };
}

/**
 * The list of `owner`, in parts: thousands of rows drawn at once are slow, and nobody reads them
 * at once. Its rows stay the same elements from one live update to the next: only a row that says
 * something new is drawn again, and one in which he is at work stays as it is, also when the
 * thing it is about is gone meanwhile.
 */
export function pagedList<T>(
  owner: HTMLElement,
  items: readonly T[],
  look: RowLook<T>,
): HTMLElement {
  let list = lists.get(owner);
  if (!list) {
    list = createPagedList(look as unknown as RowLook<never>);
    lists.set(owner, list);
  }
  return list.update(items, look as unknown as RowLook<never>);
}
/** Back to the first part, for when he asks for something else. */
export function firstPart(owner: HTMLElement): void {
  lists.get(owner)?.startOver();
}

const rowsIn = (host: HTMLElement): HTMLElement[] =>
  Array.from(host.querySelectorAll<HTMLElement>("[data-id]"));

/** Rows looked at around the one he points at, for one that kept its place. */
const NEIGHBOURS = 10;

/**
 * Notes where the row under his pointer is on the screen, or the one that has the keyboard, and
 * gives what scrolls it back there: a press must hit the row he aimed at, also when something new
 * came in above it. A row that changed its own place is not followed; its neighbour is.
 */
function noteRowPlace(host: HTMLElement, before: readonly HTMLElement[], focused: number): () => void {
  const pointed = before.findIndex((row) => row.matches(":hover"));
  const from = pointed >= 0 ? pointed : focused;
  const row = before[from];
  const view = host.closest(".wb-main")?.getBoundingClientRect();
  if (!row || !view) return () => undefined;
  const place = row.getBoundingClientRect();
  if (place.bottom < view.top || place.top > view.bottom) return () => undefined;
  const ids = before.map((node) => node.dataset.id);
  const near: { at: number; top: number }[] = [];
  before.forEach((node, at) => {
    if (Math.abs(at - from) <= NEIGHBOURS) near.push({ at, top: node.getBoundingClientRect().top });
  });
  near.sort((a, b) => Math.abs(a.at - from) - Math.abs(b.at - from));
  return () => {
    const after = rowsIn(host);
    const idsAfter = after.map((node) => node.dataset.id);
    for (const { at, top } of near) {
      const now = idsAfter.indexOf(ids[at]);
      const stayed = after[now];
      if (!stayed) continue;
      if (ids[at + 1] !== idsAfter[now + 1] && ids[at - 1] !== idsAfter[now - 1]) continue;
      for (const scroller of [host.closest(".task-list"), host.closest(".wb-main")]) {
        const moved = stayed.getBoundingClientRect().top - top;
        if (scroller && Math.abs(moved) >= 1) scroller.scrollTop += moved;
      }
      return;
    }
  };
}

/**
 * Draws `host` anew and leaves him where he is: the row he points at stays under the pointer, and
 * the keyboard goes back to the same button, of the same row or of the one that took its place.
 * Rows carry their id in `data-id`.
 */
export function keepPlace(host: HTMLElement, draw: () => void): void {
  const active = document.activeElement as HTMLElement | null;
  const inside = active !== null && host.contains(active);
  const rows = rowsIn(host);
  const at = inside ? rows.findIndex((row) => row.contains(active)) : -1;
  const row = rows[at];
  const place = Array.from(row?.querySelectorAll("button") ?? []).indexOf(active as HTMLButtonElement);
  const label = active?.textContent;
  const putBack = noteRowPlace(host, rows, at);
  draw();
  putBack();
  if (!inside || document.activeElement === active) return;
  if (active.isConnected) {
    active.focus({ preventScroll: true });
    return;
  }
  const now = rowsIn(host);
  const next = row
    ? (now.find((entry) => entry.dataset.id === row.dataset.id) ?? now[Math.min(at, now.length - 1)])
    : host;
  const buttons = Array.from(next?.querySelectorAll("button") ?? []);
  const same =
    (active.id ? buttons.find((node) => node.id === active.id) : undefined) ??
    buttons.find((node) => node.textContent === label) ??
    (row ? (buttons[place] ?? buttons[0]) : undefined);
  same?.focus({ preventScroll: true });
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
  const waits = waitingDraws.has(host);
  waitingDraws.set(host, draw);
  if (waits) return;
  active.addEventListener(
    "blur",
    () => {
      // After the press that took the focus away, which may be on a button in here.
      setTimeout(() => {
        const latest = waitingDraws.get(host);
        if (!latest) return;
        // A field also says "blur" when another window comes to the front, and keeps its place:
        // then this waits for the next one.
        waitingDraws.delete(host);
        drawUnlessTyping(host, latest);
      }, 300);
    },
    { once: true },
  );
}

/**
 * Asks once more in place, where he is looking, before something that cannot be taken back.
 * The question stays in `host` until he answers it, whatever live updates arrive; Escape or
 * "Keep it" puts everything back. The answer takes the question away without him, for when
 * there is nothing left to ask about.
 */
export function confirmInPlace(
  opener: HTMLButtonElement,
  host: HTMLElement,
  question: { words: string; yes: string; no?: string; /** What it is about. */ about: string },
  work: () => Promise<unknown>,
): () => void {
  if (isHeld(host)) return () => undefined;
  hold(host);
  const box = el("div", "confirm");
  box.setAttribute("role", "group");
  box.setAttribute("aria-label", `${question.yes}: ${question.about.slice(0, 80)}`);
  const no = button(question.no ?? "Keep it");
  const yes = button(question.yes, "btn btn-final");
  const close = (): void => {
    if (!box.isConnected) return;
    box.remove();
    opener.setAttribute("aria-expanded", "false");
    if (opener.isConnected) opener.focus({ preventScroll: true });
    release(host);
  };
  no.addEventListener("click", close);
  box.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    close();
  });
  onPress(yes, async () => {
    await work();
    close();
  });
  const actions = el("div", "actions");
  actions.append(no, yes);
  box.append(el("p", "", question.words), actions);
  opener.setAttribute("aria-expanded", "true");
  host.appendChild(box);
  no.focus({ preventScroll: true });
  box.scrollIntoView?.({ block: "nearest" });
  return close;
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
