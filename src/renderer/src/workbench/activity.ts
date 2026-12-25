import { activityWords, type ActivityTone } from "../../../shared/activityWords.ts";
import {
  ACTIVITY_PAGE,
  MAX_ACTIVITY,
  type ActivityEntry,
  type ActivityPage,
  type EverydayBridge,
} from "../../../shared/everyday.ts";
import {
  button,
  clockWords,
  confirmInPlace,
  dayWords,
  el,
  emptyState,
  fold,
  keepPlace,
  loadingState,
  onPress,
  problemState,
  setChildren,
} from "./dom.ts";
import { icon, type IconName } from "./icons.ts";

/**
 * The Activity page: what she did, newest first and by day, in plain sentences. What changed a
 * file can be taken back from here for as long as a copy from before is kept.
 */

export interface ActivityHandlers {
  readonly everyday: Pick<EverydayBridge, "listActivity" | "undoActivity">;
  setStatus(message: string): void;
}

export interface ActivityView {
  /** Where the expert part of the page is drawn, under "Technical details". */
  readonly expert: HTMLElement;
  reload(): Promise<void>;
}

const TONE_ICON: Record<ActivityTone, IconName> = { ok: "check", calm: "x", problem: "warn" };
/** Longer details are cut to this until he asks for the rest. */
const DETAIL_CHARS = 160;

type Filter = "all" | "undo" | "asked" | "problem";
const FILTERS: Record<Filter, { words: string; keep: (entry: ActivityEntry) => boolean }> = {
  all: { words: "Everything", keep: () => true },
  undo: { words: "What I can undo", keep: (entry) => entry.undo?.state === "possible" },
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
  let limit = ACTIVITY_PAGE;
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

  const rows = new Map<string, { signature: string; node: HTMLElement }>();
  const rowFor = (entry: ActivityEntry): HTMLElement => {
    const signature = JSON.stringify(entry);
    const kept = rows.get(entry.key);
    if (kept?.signature === signature) return kept.node;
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
    if (entry.undo?.state === "undone") body.appendChild(el("p", "sub", "Taken back"));
    node.append(time, mark, body);
    const { undo } = entry;
    if (undo?.state === "possible") {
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
          },
          async () => {
            const result = await handlers.everyday
              .undoActivity(undo.id)
              .catch(() => ({ ok: false, message: "That did not get through. Try again." }));
            handlers.setStatus(result.message);
            await reload();
          },
        ),
      );
      node.appendChild(back);
    }
    rows.set(entry.key, { signature, node });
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
    more.hidden = !page.more || limit >= MAX_ACTIVITY;
    if (found.length === 0) {
      setChildren(list, [
        page.entries.length === 0
          ? emptyState(
              "clock",
              "Nothing yet",
              "As soon as she does something on your PC, it shows up here, with what came of it.",
            )
          : emptyState("ask", "Nothing found", "Try another word, or show everything."),
      ]);
      return;
    }
    const now = new Date();
    const groups = new Map<string, HTMLElement[]>();
    for (const entry of found) {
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
    const present = new Set(page.entries.map((entry) => entry.key));
    for (const key of rows.keys()) if (!present.has(key)) rows.delete(key);
    for (const day of days.keys()) if (!groups.has(day)) days.delete(day);
  };

  async function reload(): Promise<void> {
    page = await handlers.everyday
      .listActivity(limit)
      .catch((): ActivityPage => ({ ok: false, entries: [], more: false }));
    keepPlace(list, draw);
  }

  search.addEventListener("input", () => {
    query = search.value;
    draw();
  });
  choose.addEventListener("change", () => {
    filter = choose.value as Filter;
    draw();
  });
  onPress(more, async () => {
    limit = Math.min(MAX_ACTIVITY, limit + ACTIVITY_PAGE);
    await reload();
  });
  return { expert, reload };
}
