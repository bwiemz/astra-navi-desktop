import type { AichanBridge, DetailItem, PastExchange } from "../../../shared/ipc.ts";
import {
  Latest,
  type LogItemKind,
  type Origin,
  type Step,
  dayKey,
  dayLabel,
  saidCaption,
  trimOldest,
  worthLogging,
} from "../conversation.ts";
import { detailCard } from "../detailCard.ts";
import { herItem } from "../logEntry.ts";
import { renderMarkdown } from "../markdown.ts";
import { marksAskedWithElement, type MarksAskedWith } from "../marksPanel.ts";
import { icon } from "./icons.ts";

const MAX_LOG_ENTRIES = 160;
/** What the list starts with; the rest comes when he asks for it. */
const FIRST_HISTORY = 40;
/** How many more each press on "Show older messages" brings. */
const OLDER_PAGE = 100;
const MAX_UNSPOKEN_REPLIES = 50;
const MAX_KEPT_CARDS = 50;
/** Keys that move a list up (the space bar does with Shift). */
const KEYS_UP = new Set(["ArrowUp", "PageUp", "Home", " "]);

export interface Detail {
  items: DetailItem[];
  more: number;
}

export interface LogEntry {
  at: number;
  said: string | null;
  raw?: string;
  origin: Origin;
  reply: string;
  steps: Step[];
  caution: string | null;
  isError: boolean;
  replyId?: string;
  detail?: Detail;
  marked?: MarksAskedWith;
}

export interface EntryInProgress {
  at: number;
  said: string | null;
  raw?: string;
  origin: Origin;
  replyId?: string;
  marked?: MarksAskedWith;
}

export interface LogControllerDeps {
  bridge: AichanBridge;
  logList: HTMLOListElement;
  reply: HTMLElement;
  caution: HTMLElement;
  heardAsNote: (raw: string) => HTMLSpanElement;
  stepElement: (step: Step) => HTMLLIElement;
  getEntryInProgress: () => EntryInProgress | null;
  setEntryInProgress: (entry: EntryInProgress | null) => void;
  getLiveReplyId: () => string | null;
  getReplyText: () => string;
  getSteps: () => Step[];
  setLiveIsLogged: (logged: boolean) => void;
  showBalloon: () => void;
  onForgetLastTurn: (putInInput: boolean) => Promise<void>;
}

export interface LogController {
  dayLine(key: string): HTMLLIElement;
  relabelDays(): void;
  markNotReadAloud(replyId: string): void;
  showDetail(replyId: string, detail: Detail): void;
  dropLiveCard(): void;
  hasLiveCard(): boolean;
  logToEnd(): void;
  appendEntry(entry: LogEntry): void;
  loadHistory(): Promise<void>;
  resetLogState(): void;
  finishEntry(): void;
  removeLatestTurnNodes(): void;
  getEntriesShown(): number;
}

export function createLogController(deps: LogControllerDeps): LogController {
  const { bridge, logList, reply, caution } = deps;
  const unspokenReplies = new Set<string>();
  const detailsByReply = new Map<string, Detail>();
  const wordlessEntries = new Map<string, { entry: LogEntry; nodes: HTMLLIElement[] }>();
  const historyAsked = new Latest();
  /** Earlier exchanges come from her archive, the ones since are on the page as they happen. */
  let shownSince = Date.now();

  let lastDayKey = "";
  let entriesShown = 0;
  /** What he asked to see stays in the list, on top of what it holds by itself. */
  let olderAskedFor = 0;
  let historyLoaded = false;
  let liveCard: HTMLElement | null = null;
  let latestTurnNodes: HTMLLIElement[] = [];
  let latestTurnActionsBar: HTMLElement | null = null;
  let cleanupTurnMenuListeners: (() => void) | null = null;

  function clearTurnMenu(): void {
    cleanupTurnMenuListeners?.();
    cleanupTurnMenuListeners = null;
    latestTurnActionsBar?.remove();
    latestTurnActionsBar = null;
  }
  let logPinned = true;
  let logLastTop = 0;
  /** The frame in which the end of the list is looked for again (`stayAtEnd`), or null. */
  let settling: number | null = null;

  function logItem(className: string): HTMLLIElement {
    const item = document.createElement("li");
    item.className = className;
    return item;
  }

  function dayLine(key: string): HTMLLIElement {
    const line = logItem("log-day");
    line.dataset["day"] = key;
    line.textContent = dayLabel(key, Date.now());
    return line;
  }

  function relabelDays(): void {
    const now = Date.now();
    for (const line of logList.querySelectorAll<HTMLElement>(".log-day[data-day]")) {
      const key = line.dataset["day"];
      if (!key) continue;
      const next = dayLabel(key, now);
      if (line.textContent !== next) line.textContent = next;
    }
  }

  function clockTime(at: number): string {
    return new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }

  function keepNewest<T>(kept: Map<string, T>, key: string, value: T): void {
    kept.set(key, value);
    for (const oldest of kept.keys()) {
      if (kept.size <= MAX_KEPT_CARDS) break;
      kept.delete(oldest);
    }
  }

  function cardFor(detail: Detail): HTMLElement {
    return detailCard(detail.items, detail.more, bridge);
  }

  function notReadAloudMark(): HTMLParagraphElement {
    const mark = document.createElement("p");
    mark.className = "not-read-aloud";
    mark.textContent = "Not read aloud";
    return mark;
  }

  function logHerFor(replyId: string): HTMLElement | undefined {
    return [...logList.querySelectorAll<HTMLElement>(".log-her")].find(
      (el) => el.dataset["replyId"] === replyId,
    );
  }

  function markNotReadAloud(replyId: string): void {
    unspokenReplies.add(replyId);
    for (const oldest of unspokenReplies) {
      if (unspokenReplies.size <= MAX_UNSPOKEN_REPLIES) break;
      unspokenReplies.delete(oldest);
    }
    const her = logHerFor(replyId);
    if (!her || her.querySelector(":scope > .not-read-aloud")) return;
    her.insertBefore(notReadAloudMark(), her.querySelector(":scope > .log-meta"));
  }

  function herElement(entry: LogEntry): HTMLLIElement {
    const words = document.createElement("div");
    words.className = entry.isError ? "reply rich is-error" : "reply rich";
    words.innerHTML = renderMarkdown(entry.reply);
    const meta = document.createElement("div");
    meta.className = "log-meta";
    const time = document.createElement("time");
    time.dateTime = new Date(entry.at).toISOString();
    time.textContent = clockTime(entry.at);
    meta.append(time);
    if (entry.reply.trim() !== "") {
      const copy = document.createElement("button");
      copy.type = "button";
      copy.className = "copy";
      copy.textContent = "Copy";
      copy.addEventListener("click", () => {
        bridge.copyText(entry.reply);
        copy.textContent = "Copied";
        window.setTimeout(() => (copy.textContent = "Copy"), 1400);
      });
      meta.append(copy);
    }
    const her = herItem(words, entry.caution, meta);
    if (entry.detail !== undefined) words.after(cardFor(entry.detail));
    if (entry.marked !== undefined) {
      (her.querySelector(":scope > .detail-card") ?? words).after(
        marksAskedWithElement(entry.marked),
      );
    }
    if (entry.replyId !== undefined) {
      her.dataset["replyId"] = entry.replyId;
      if (unspokenReplies.has(entry.replyId)) her.insertBefore(notReadAloudMark(), meta);
    }
    return her;
  }

  function entryElements(entry: LogEntry): HTMLLIElement[] {
    const items: HTMLLIElement[] = [];
    const day = dayKey(entry.at);
    if (day !== lastDayKey) {
      lastDayKey = day;
      items.push(dayLine(day));
    }
    const caption = saidCaption(entry.said, entry.origin);
    const said = logItem(caption.isEvent ? "log-said is-event" : "log-said");
    if (caption.from !== null) {
      const from = document.createElement("small");
      from.className = "log-from";
      from.textContent = caption.from;
      said.append(from);
    }
    said.append(caption.text);
    if (entry.raw !== undefined) said.append(deps.heardAsNote(entry.raw));
    said.dataset["day"] = day;
    said.dataset["at"] = new Date(entry.at).toISOString();
    said.title = new Date(entry.at).toLocaleString();
    items.push(said);
    const wordless = entry.reply === "" && entry.caution === null && entry.detail === undefined;
    if (wordless && entry.steps.length === 0) {
      const stopped = logItem("log-note");
      stopped.textContent = "Stopped before she answered.";
      items.push(stopped);
    }
    if (entry.steps.length > 0) {
      const list = document.createElement("ol");
      list.className = "log-steps";
      list.append(...entry.steps.map((step) => deps.stepElement(step)));
      const holder = logItem("log-steps-holder");
      holder.append(list);
      items.push(holder);
    }
    if (!wordless) {
      items.push(herElement(entry));
    } else if (entry.replyId !== undefined) {
      keepNewest(wordlessEntries, entry.replyId, { entry, nodes: items });
    }
    return items;
  }

  function attachLatestTurnActions(nodes: HTMLLIElement[]): void {
    clearTurnMenu();
    latestTurnNodes = nodes;
    const target = [...nodes]
      .reverse()
      .find((n) => n.classList.contains("log-her") || n.classList.contains("log-said"));
    if (!target || target.classList.contains("is-event")) return;
    const bar = document.createElement("div");
    bar.className = "log-turn-actions";
    const wrap = document.createElement("div");
    wrap.className = "reply-overflow-wrap";
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "icon-button";
    toggle.append(icon("dots"));
    toggle.setAttribute("aria-haspopup", "menu");
    toggle.setAttribute("aria-expanded", "false");
    toggle.setAttribute("aria-label", "More for the last message");
    toggle.title = "More for the last message";
    const menu = document.createElement("div");
    menu.className = "reply-overflow-menu";
    menu.setAttribute("role", "menu");
    menu.hidden = true;
    const closeMenu = (): void => {
      if (menu.hidden) return;
      menu.hidden = true;
      toggle.setAttribute("aria-expanded", "false");
    };
    const onDocClick = (event: MouseEvent): void => {
      if (menu.hidden) return;
      const evTarget = event.target as Node | null;
      if (evTarget && (menu.contains(evTarget) || toggle.contains(evTarget))) return;
      closeMenu();
    };
    const onDocKeydown = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !menu.hidden) {
        event.stopPropagation();
        closeMenu();
      }
    };
    document.addEventListener("click", onDocClick);
    document.addEventListener("keydown", onDocKeydown);
    cleanupTurnMenuListeners = () => {
      document.removeEventListener("click", onDocClick);
      document.removeEventListener("keydown", onDocKeydown);
    };
    toggle.addEventListener("click", (event) => {
      event.stopPropagation();
      const opening = menu.hidden;
      menu.hidden = !opening;
      toggle.setAttribute("aria-expanded", String(opening));
    });
    const editResend = document.createElement("button");
    editResend.type = "button";
    editResend.className = "menu-item";
    editResend.setAttribute("role", "menuitem");
    editResend.textContent = "Edit and send again";
    editResend.addEventListener("click", () => {
      closeMenu();
      void deps.onForgetLastTurn(true);
    });
    const forgetBtn = document.createElement("button");
    forgetBtn.type = "button";
    forgetBtn.className = "menu-item";
    forgetBtn.setAttribute("role", "menuitem");
    forgetBtn.textContent = "Forget the last message";
    forgetBtn.addEventListener("click", () => {
      closeMenu();
      void deps.onForgetLastTurn(false);
    });
    menu.append(editResend, forgetBtn);
    wrap.append(toggle, menu);
    bar.append(wrap);
    target.append(bar);
    latestTurnActionsBar = bar;
  }

  function cardInLog(replyId: string, detail: Detail): void {
    const her = logHerFor(replyId);
    if (her) {
      if (her.querySelector(":scope > .detail-card")) return;
      her.querySelector(":scope > .reply")?.after(cardFor(detail));
    } else {
      const drawn = wordlessEntries.get(replyId);
      const last = drawn?.nodes.at(-1);
      if (!drawn || !last?.isConnected) return;
      wordlessEntries.delete(replyId);
      const added = herElement({ ...drawn.entry, detail });
      last.after(added);
      drawn.nodes.push(added);
      if (latestTurnNodes === drawn.nodes) attachLatestTurnActions(drawn.nodes);
    }
    if (logPinned) stayAtEnd();
  }

  function showDetail(replyId: string, detail: Detail): void {
    if (detail.items.length === 0) return;
    if (deps.getEntryInProgress()?.replyId === replyId) keepNewest(detailsByReply, replyId, detail);
    else cardInLog(replyId, detail);
    if (replyId !== deps.getLiveReplyId() || liveCard !== null) return;
    liveCard = cardFor(detail);
    reply.after(liveCard);
    deps.showBalloon();
  }

  function dropLiveCard(): void {
    liveCard?.remove();
    liveCard = null;
  }

  logList.addEventListener(
    "scroll",
    () => {
      const top = logList.scrollTop;
      if (logList.clientHeight > 0) {
        if (top + logList.clientHeight >= logList.scrollHeight - 40) logPinned = true;
        else if (top < logLastTop && settling === null) logPinned = false;
      }
      logLastTop = top;
    },
    { passive: true },
  );
  new ResizeObserver(() => {
    if (logPinned) stayAtEnd();
  }).observe(logList);

  /**
   * Rows out of sight are not laid out and only have an estimated height (style.css); one coming
   * into view gets its own a frame later. So the end is looked for again until it stays put.
   */
  function stayAtEnd(): void {
    if (settling !== null) cancelAnimationFrame(settling);
    let height = 0;
    let unchanged = 0;
    const look = (): void => {
      settling = null;
      if (!logPinned) return;
      unchanged = logList.scrollHeight === height ? unchanged + 1 : 0;
      height = logList.scrollHeight;
      logList.scrollTop = height;
      if (logList.clientHeight > 0 && unchanged < 3) settling = requestAnimationFrame(look);
    };
    look();
  }

  function logToEnd(): void {
    logPinned = true;
    stayAtEnd();
  }

  /** He is about to move the list up: nothing may pull it back to the end under his hand. */
  function letGo(): void {
    if (settling !== null) cancelAnimationFrame(settling);
    settling = null;
  }

  // Where the end is changes on the way there, as rows come into view, so the key stops short.
  let wantsEnd = false;
  logList.addEventListener(
    "wheel",
    (event) => {
      wantsEnd = false;
      if (event.deltaY < 0) letGo();
    },
    { passive: true },
  );
  logList.addEventListener("pointerdown", (event) => {
    wantsEnd = false;
    const isScrollbar = event.target === logList && event.offsetX >= logList.clientWidth;
    if (isScrollbar) letGo();
  });
  document.addEventListener("keydown", (event) => {
    // The keys move the list when the focus is in it, and also when he only clicked in it.
    const at = event.target;
    const isForList = at === document.body || (at instanceof HTMLElement && logList.contains(at));
    wantsEnd = isForList && event.key === "End";
    if (isForList && KEYS_UP.has(event.key)) letGo();
  });
  logList.addEventListener("scrollend", () => {
    if (wantsEnd) logToEnd();
    wantsEnd = false;
  });

  function logItemKind(item: Element): LogItemKind {
    if (item.classList.contains("log-day")) return { kind: "day" };
    if (!item.classList.contains("log-said")) return { kind: "other" };
    const day = item instanceof HTMLElement ? item.dataset["day"] : undefined;
    return day === undefined ? { kind: "said" } : { kind: "said", day };
  }

  function appendEntry(entry: LogEntry): void {
    relabelDays();
    const nodes = entryElements(entry);
    logList.append(...nodes);
    attachLatestTurnActions(nodes);
    entriesShown += 1;
    const tooMany = entriesShown > MAX_LOG_ENTRIES + olderAskedFor;
    if (tooMany) logList.querySelector(":scope > .log-older")?.remove();
    while (entriesShown > MAX_LOG_ENTRIES + olderAskedFor) {
      const { remove, dayLineFor } = trimOldest([...logList.children].map(logItemKind));
      if (remove === 0) break;
      for (let gone = 0; gone < remove; gone++) logList.firstElementChild?.remove();
      if (dayLineFor !== null) logList.prepend(dayLine(dayLineFor));
      entriesShown -= 1;
    }
    if (tooMany) offerOlder();
    if (logPinned) stayAtEnd();
  }

  async function loadHistory(): Promise<void> {
    if (historyLoaded) return;
    historyLoaded = true;
    // A long session let go of its own beginning: what came before is reached from there.
    if (logList.querySelector(":scope > .log-older") !== null) return;
    const ticket = historyAsked.begin();
    logList.querySelector(".log-history-error")?.remove();
    let past: PastExchange[];
    try {
      past = await bridge.history(FIRST_HISTORY);
    } catch (error) {
      console.error(error);
      if (historyAsked.isLatest(ticket)) {
        historyLoaded = false;
        const errItem = logItem("log-history-error");
        errItem.setAttribute("role", "alert");
        errItem.textContent = "What you said earlier could not be loaded.";
        logList.prepend(errItem);
      }
      return;
    }
    if (!historyAsked.isLatest(ticket)) return;
    const earlier = past.filter((exchange) => Date.parse(exchange.at) < shownSince);
    if (earlier.length === 0) return;
    const sessionItems = [...logList.children];
    const sessionLastDay = lastDayKey;
    logList.replaceChildren();
    lastDayKey = "";
    entriesShown = 0;
    let lastPastNodes: HTMLLIElement[] = [];
    for (const exchange of earlier) {
      lastPastNodes = pastElements(exchange);
      logList.append(...lastPastNodes);
      entriesShown += 1;
    }
    const line = logItem("log-day");
    line.textContent = "This session";
    const firstSaid = sessionItems.findIndex((item) => !item.classList.contains("log-day"));
    logList.append(line, ...(firstSaid === -1 ? [] : sessionItems.slice(firstSaid)));
    const sessionEntries = sessionItems.filter((item) => item.classList.contains("log-said"));
    if (sessionEntries.length === 0 && lastPastNodes.length > 0) {
      attachLatestTurnActions(lastPastNodes);
    }
    entriesShown += sessionEntries.length;
    lastDayKey = sessionEntries.length > 0 ? sessionLastDay : dayKey(Date.now());
    if (past.length >= FIRST_HISTORY) offerOlder();
    relabelDays();
    logToEnd();
  }

  /** The time of the oldest exchange on show. */
  function oldestShown(): string | undefined {
    return logList.querySelector<HTMLElement>(".log-said[data-at]")?.dataset["at"];
  }

  function pastElements(exchange: PastExchange): HTMLLIElement[] {
    return entryElements({
      at: Date.parse(exchange.at),
      said: exchange.said,
      origin: { kind: "here" },
      reply: exchange.reply,
      steps: [],
      caution: null,
      isError: false,
    });
  }

  /** Puts the button above the oldest exchange on show, while there may be older ones. */
  function offerOlder(): void {
    logList.prepend(olderRow());
  }

  function olderRow(): HTMLLIElement {
    const row = logItem("log-older");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "button button-plain";
    button.textContent = "Show older messages";
    button.addEventListener("click", () => {
      button.disabled = true;
      void showOlder(row).catch((error: unknown) => {
        console.error(error);
        button.disabled = false;
        button.textContent = "That did not work. Try again";
      });
    });
    row.append(button);
    return row;
  }

  async function showOlder(row: HTMLLIElement): Promise<void> {
    const before = oldestShown() ?? new Date().toISOString();
    const past = await bridge.history(OLDER_PAGE, before);
    if (!row.isConnected) return; // the list was drawn afresh, or forgotten, meanwhile
    const older = past.filter((exchange) => Date.parse(exchange.at) < Date.parse(before));
    const newestDay = lastDayKey;
    lastDayKey = "";
    const nodes = older.flatMap(pastElements);
    // Its day goes on in the rows that were there already: their own line would say it twice.
    const next = row.nextElementSibling;
    const sameDay = next instanceof HTMLElement && next.dataset["day"] === lastDayKey;
    if (nodes.length > 0 && sameDay && next.classList.contains("log-day")) next.remove();
    entriesShown += older.length;
    olderAskedFor += older.length;
    lastDayKey = newestDay;
    const fromEnd = logList.scrollHeight - logList.scrollTop;
    row.replaceWith(...nodes);
    if (past.length >= OLDER_PAGE) offerOlder();
    relabelDays();
    logList.scrollTop = logList.scrollHeight - fromEnd; // what he was reading stays where it is
  }

  function resetLogState(): void {
    historyAsked.callOff();
    latestTurnNodes = [];
    clearTurnMenu();
    logList.replaceChildren();
    detailsByReply.clear();
    wordlessEntries.clear();
    entriesShown = 0;
    olderAskedFor = 0;
    lastDayKey = "";
    historyLoaded = false;
    shownSince = deps.getEntryInProgress()?.at ?? Date.now();
  }

  function finishEntry(): void {
    const started = deps.getEntryInProgress();
    deps.setEntryInProgress(null);
    if (!started) return;
    const cautionText = caution.hidden ? null : (caution.textContent ?? "");
    const settled = deps.getSteps().filter((step) => step.kind !== "asking");
    const replyText = deps.getReplyText();
    const worth = worthLogging({
      said: started.said,
      reply: replyText,
      steps: settled.length,
      caution: cautionText,
    });
    const detail = started.replyId === undefined ? undefined : detailsByReply.get(started.replyId);
    if (!worth && detail === undefined) return;
    appendEntry({
      at: started.at,
      said: started.said,
      ...(started.raw === undefined ? {} : { raw: started.raw }),
      origin: started.origin,
      reply: replyText,
      steps: settled,
      caution: cautionText,
      isError: reply.classList.contains("is-error"),
      replyId: started.replyId,
      detail,
      marked: started.marked,
    });
    deps.setLiveIsLogged(true);
  }

  function removeLatestTurnNodes(): void {
    // From his last message on: what she told him herself since then went with it.
    const said = [...logList.querySelectorAll(".log-said:not(.is-event)")].at(-1);
    const nodes = [...logList.children];
    const gone = said ? nodes.slice(nodes.indexOf(said)) : latestTurnNodes;
    if (gone.length > 0) {
      for (const node of gone) node.remove();
      latestTurnNodes = [];
      const entries = gone.filter((node) => node.classList.contains("log-said")).length;
      entriesShown = Math.max(0, entriesShown - entries);
      if (logList.lastElementChild?.classList.contains("log-day")) {
        logList.lastElementChild.remove();
      }
      const lastSaid = [...logList.querySelectorAll<HTMLElement>(".log-said[data-day]")].at(-1);
      lastDayKey = lastSaid?.dataset["day"] ?? "";
    }
    clearTurnMenu();
    // Re-attach turn actions to the now-latest turn group so subsequent Forget / Edit & Resend works.
    const prevNodes: HTMLLIElement[] = [];
    let cursor: Element | null = logList.lastElementChild;
    while (cursor) {
      if (
        cursor.classList.contains("log-day") ||
        cursor.classList.contains("log-older") ||
        cursor.classList.contains("log-history-error")
      ) {
        cursor = cursor.previousElementSibling;
        continue;
      }
      if (cursor instanceof HTMLLIElement) {
        prevNodes.unshift(cursor);
      }
      if (cursor.classList.contains("log-said")) break;
      cursor = cursor.previousElementSibling;
    }
    if (prevNodes.length > 0) {
      attachLatestTurnActions(prevNodes);
    }
  }

  return {
    dayLine,
    relabelDays,
    markNotReadAloud,
    showDetail,
    dropLiveCard,
    hasLiveCard: () => liveCard !== null,
    logToEnd,
    appendEntry,
    loadHistory,
    resetLogState,
    finishEntry,
    removeLatestTurnNodes,
    getEntriesShown: () => entriesShown,
  };
}
