import { activityWords, type ActivityTone } from "../../../shared/activityWords.ts";
import {
  ACTIVITY_PAGE,
  MAX_ACTIVITY,
  type ActivityEntry,
  type ActivityPage,
  type ActivityUndoState,
  type EverydayBridge,
  type EverydayResult,
} from "../../../shared/everyday.ts";
import {
  button,
  clockWords,
  confirmInPlace,
  dayWords,
  el,
  emptyState,
  fold,
  isHeld,
  keepPlace,
  loadingState,
  onPress,
  onRelease,
  problemState,
  setChildren,
} from "./dom.ts";
import { icon, type IconName } from "./icons.ts";

/**
 * The Activity page: what she did, newest first and by day, in plain sentences. What changed a
 * file can be taken back from here for as long as a copy from before is kept.
 */

export interface ActivityHandlers {
  readonly everyday: Pick<EverydayBridge, "listActivity" | "undoActivity" | "undoingActivity">;
  setStatus(message: string): void;
}

export interface ActivityView {
  /** Where the expert part of the page is drawn, under "Technical details". */
  readonly expert: HTMLElement;
  reload(): Promise<void>;
  /** The same after something new, without reading all of it again. */
  renew(): Promise<void>;
}

const TONE_ICON: Record<ActivityTone, IconName> = { ok: "check", calm: "x", problem: "warn" };
const TAKEN_BACK = {
  possible: "",
  underWay: "Being taken back right now",
  cutOff: "The undo was cut off. Press Undo again to finish it.",
  partly: "Taken back in part",
  undoneInPart: "Taken back in part",
  undone: "Taken back",
} as const;
const ON_OFFER: ReadonlySet<ActivityUndoState> = new Set(["possible", "cutOff", "partly"]);
/** The undo that is still on offer. */
const undoOf = ({ undo }: ActivityEntry): ActivityEntry["undo"] =>
  undo && ON_OFFER.has(undo.state) ? undo : undefined;
/** So often it is asked how far an undo that he waits for is. */
const PROGRESS_EVERY_MS = 1_000;
/** Longer details are cut to this until he asks for the rest. */
const DETAIL_CHARS = 160;

type Filter = "all" | "undo" | "asked" | "problem";
const FILTERS: Record<Filter, { words: string; keep: (entry: ActivityEntry) => boolean }> = {
  all: { words: "Everything", keep: () => true },
  undo: { words: "What I can undo", keep: (entry) => undoOf(entry) !== undefined },
  asked: { words: "What I was asked about", keep: (entry) => entry.asked },
  problem: { words: "What did not work", keep: (entry) => entry.outcome === "failed" },
};

function detailText(text: string): HTMLElement {
  const node = el("p", "activity-detail");
  if (text.length <= DETAIL_CHARS) {
    node.textContent = text;
    return node;
  }
  const words = el("span", "", `${text.slice(0, DETAIL_CHARS)}… `);
  const all = button("Show all", "btn btn-link");
  all.addEventListener("click", () => {
    node.textContent = text;
    node.tabIndex = -1;
    node.focus({ preventScroll: true });
  });
  node.append(words, all);
  return node;
}

export function createActivityView(container: HTMLElement, handlers: ActivityHandlers): ActivityView {
  let page: ActivityPage | null = null;
  /** The most rows that are drawn, of those found in what was read of her record. */
  let shown = ACTIVITY_PAGE;
  let readingAll = false;
  let filter: Filter = "all";
  let query = "";

  const root = el("div", "page-in");
  const bar = el("div", "toolbar");
  const search = el("input", "input grow");
  search.type = "search";
  search.placeholder = "Search what she did";
  search.setAttribute("aria-label", "Search what she did");
  const choose = el("select", "select");
  choose.setAttribute("aria-label", "Show only");
  for (const [value, { words }] of Object.entries(FILTERS)) {
    const option = el("option", "", words);
    option.value = value;
    choose.appendChild(option);
  }
  bar.append(search, choose);
  const list = el("div", "timeline");
  const more = button("Show earlier", "btn btn-plain more-rows");
  const expertFold = fold("Technical details", "fold fold-card");
  const expert = el("div", "tech-body");
  expertFold.appendChild(expert);
  root.append(bar, list, more, expertFold);
  container.replaceChildren(root);
  list.appendChild(loadingState());
  more.hidden = true;

  /** Undoes a change, and says now and then how far it is while he waits. */
  const takeBack = async (id: string): Promise<EverydayResult> => {
    let waits = true;
    const tell = async (): Promise<void> => {
      const far = await handlers.everyday.undoingActivity(id).catch(() => null);
      if (waits && far?.ok) handlers.setStatus(far.message);
    };
    const timer = setInterval(() => void tell(), PROGRESS_EVERY_MS);
    try {
      return await handlers.everyday.undoActivity(id);
    } catch {
      return { ok: false, message: "That did not get through. Try again." };
    } finally {
      waits = false;
      clearInterval(timer);
    }
  };

  const rows = new Map<string, { entry: ActivityEntry; signature: string; node: HTMLElement }>();
  const rowFor = (entry: ActivityEntry): HTMLElement => {
    const signature = JSON.stringify(entry);
    const kept = rows.get(entry.key);
    if (kept && (kept.signature === signature || isHeld(kept.node))) return kept.node;
    const words = activityWords(entry);
    const node = el("li", "activity");
    node.dataset.id = entry.key;
    const time = el("time", "sub", clockWords(entry.at));
    time.dateTime = entry.at;
    const mark = el("span", `mark tone-${words.tone}`);
    mark.appendChild(icon(TONE_ICON[words.tone]));
    const body = el("div", "activity-words");
    body.appendChild(el("b", "", words.title));
    if (entry.detail) body.appendChild(detailText(entry.detail));
    if (words.result) body.appendChild(el("p", "sub", words.result));
    const took = TAKEN_BACK[entry.undo?.state ?? "possible"];
    if (took) body.appendChild(el("p", "sub", took));
    node.append(time, mark, body);
    const undo = undoOf(entry);
    if (undo) {
      const back = button("Undo", "btn", "undo");
      back.setAttribute("aria-label", `Undo: ${words.title}, ${entry.detail.slice(0, 80)}`);
      back.addEventListener("click", () =>
        confirmInPlace(
          back,
          body,
          {
            words:
              "Put the files back as they were before this? A file that was changed again since then is left alone.",
            yes: "Undo it",
            no: "Leave it",
            about: `${words.title}, ${entry.detail}`,
          },
          async () => {
            const result = await takeBack(undo.id);
            handlers.setStatus(result.message);
            await reload();
          },
        ),
      );
      node.appendChild(back);
    }
    rows.set(entry.key, { entry, signature, node });
    return node;
  };

  const days = new Map<string, HTMLElement>();
  const draw = (): void => {
    if (page === null) return;
    if (!page.ok) {
      setChildren(list, [
        problemState(
          "Her record can't be read right now",
          "Nothing is lost. Try again in a moment.",
          reload,
        ),
      ]);
      more.hidden = true;
      return;
    }
    const asked = query.trim().toLowerCase();
    const found = page.entries.filter(
      (entry) =>
        FILTERS[filter].keep(entry) &&
        (!asked ||
          entry.detail.toLowerCase().includes(asked) ||
          activityWords(entry).title.toLowerCase().includes(asked)),
    );
    const visible = found.slice(0, shown);
    // What he is about to undo stays, also when he searches on or much else came since.
    for (const { entry, node } of rows.values()) {
      if (!isHeld(node) || visible.some(({ key }) => key === entry.key)) continue;
      const at = visible.findIndex((other) => other.at < entry.at);
      visible.splice(at < 0 ? visible.length : at, 0, entry);
    }
    more.hidden = found.length <= shown && (isWhole(page) || narrowed());
    if (visible.length === 0) {
      setChildren(list, [
        page.entries.length === 0
          ? emptyState(
              "clock",
              "Nothing yet",
              "As soon as she does something on your PC, it shows up here, with what came of it.",
            )
          : isWhole(page)
            ? emptyState("ask", "Nothing found", "Try another word, or show everything.")
            : readingAll
              ? loadingState("Looking through everything she did.")
              : problemState(
                  "Not found among the newest",
                  "What she did before could not be read right now.",
                  readAll,
                ),
      ]);
      return;
    }
    const now = new Date();
    const groups = new Map<string, HTMLElement[]>();
    for (const entry of visible) {
      const day = dayWords(entry.at, now);
      const members = groups.get(day) ?? [];
      members.push(rowFor(entry));
      groups.set(day, members);
    }
    setChildren(
      list,
      Array.from(groups, ([day, members]) => {
        let section = days.get(day);
        if (!section) {
          section = el("section", "day");
          section.append(el("h2", "", day), el("ol", "activities"));
          days.set(day, section);
        }
        setChildren(section.lastElementChild as HTMLElement, members);
        return section;
      }),
    );
    const present = new Set(visible.map((entry) => entry.key));
    for (const key of rows.keys()) if (!present.has(key)) rows.delete(key);
    for (const day of days.keys()) if (!groups.has(day)) days.delete(day);
  };

  onRelease(list, () => keepPlace(list, draw));

  const narrowed = (): boolean => query.trim() !== "" || filter !== "all";
  const isWhole = (read: ActivityPage): boolean => !read.more || read.entries.length >= MAX_ACTIVITY;
  const ask = (count: number): Promise<ActivityPage> =>
    handlers.everyday
      .listActivity(count)
      .catch((): ActivityPage => ({ ok: false, entries: [], more: false }));

  async function reload(): Promise<void> {
    const read = await ask(narrowed() ? MAX_ACTIVITY : Math.min(MAX_ACTIVITY, shown));
    if (!read.ok && page?.ok) {
      handlers.setStatus("Her record can't be read right now. What you see is from before.");
    } else {
      page = read;
    }
    keepPlace(list, draw);
  }

  /** She did something: only the newest are read, however far back he has read or searched. */
  async function renew(): Promise<void> {
    if (!page?.ok || page.entries.length <= ACTIVITY_PAGE) return reload();
    const newest = await ask(ACTIVITY_PAGE);
    const last = newest.entries.at(-1);
    if (!newest.ok || !last) return;
    const keys = new Set(newest.entries.map(({ key }) => key));
    // Nothing in common: more was done since than was read now.
    if (!page.entries.some(({ key }) => keys.has(key))) return reload();
    const before = page.entries.filter(({ key, at }) => !keys.has(key) && at <= last.at);
    page = { ...page, entries: [...newest.entries, ...before] };
    keepPlace(list, draw);
  }

  /** A search goes through all of her record, and not only what was read of it so far. */
  async function readAll(): Promise<void> {
    if (readingAll || !page?.ok || isWhole(page)) return;
    readingAll = true;
    draw();
    const whole = await ask(MAX_ACTIVITY);
    if (whole.ok) page = whole;
    readingAll = false;
    keepPlace(list, draw);
  }
  const look = (): void => {
    shown = ACTIVITY_PAGE;
    draw();
    if (narrowed()) void readAll();
  };

  search.addEventListener("input", () => {
    query = search.value;
    look();
  });
  choose.addEventListener("change", () => {
    filter = choose.value as Filter;
    look();
  });
  onPress(more, async () => {
    shown += ACTIVITY_PAGE;
    if (page && !isWhole(page) && shown > page.entries.length) await reload();
    else keepPlace(list, draw);
  });
  return { expert, reload, renew };
}
