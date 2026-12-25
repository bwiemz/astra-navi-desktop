import { buildPanelNode } from "../settingsPanels/domBuilder.ts";
import { PANEL_SLOTS } from "../settingsPanels/index.ts";
import { resolveTabForSection, tabSpec } from "./controlCenterTabs.ts";
import {
  FILLER,
  JUST_A_STEP,
  NOT_A_SETTING,
  OTHER_WORDS,
  SCRIPT_BUILT,
} from "./searchWords.ts";

/**
 * What can be found in Settings, on pages that were opened and on pages that were not: the
 * rows of the page itself, those that are still waiting in `PANEL_SLOTS`, and the parts a
 * script builds, which are listed in `searchWords.ts`.
 */

export interface SearchEntry {
  readonly title: string;
  readonly detail: string;
  readonly sectionId: string;
  /** What to go to; `null` stands for the whole group. */
  readonly targetId: string | null;
  readonly page: string;
  /** Empty for a page as a whole. */
  readonly group: string;
  readonly advanced: boolean;
  /** What it is called, what else people call it, and everything said about it. */
  readonly named: readonly string[];
  readonly alsoNamed: readonly string[];
  readonly words: readonly string[];
}

/** "push-to-talk" and "push to talk" are the same words. */
const splitWords = (text: string): string[] =>
  text.toLowerCase().split(/[^\p{L}\p{N}.+#]+/u).filter(Boolean);

const textOf = (element: Element | null | undefined): string =>
  (element?.textContent ?? "").replace(/\s+/g, " ").trim();

const CONTROLS = "input, select, textarea, button";

/** A label's words without the choices and texts of the control inside it. */
const labelText = (label: Element): string =>
  textOf(label.querySelector(".what, .why, span")) ||
  [...label.childNodes]
    .filter((node) => node.nodeName !== "SELECT" && node.nodeName !== "TEXTAREA")
    .map((node) => node.textContent ?? "")
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();

/** The names of controls that say too little by themselves ("Check it"). */
const GIVEN_NAMES: ReadonlyMap<string, string> = new Map(
  Object.entries(SCRIPT_BUILT).flatMap(([root, names]) => names.filter(([id]) => id !== root)),
);

/** The name of a control that has no row of its own. */
function nameOf(control: Element): string {
  const given = GIVEN_NAMES.get(control.id);
  if (given !== undefined) return given;
  const own = control.getAttribute("aria-label");
  const label = control.closest("label");
  const name = own ?? (label ? labelText(label) : control.tagName === "BUTTON" ? textOf(control) : "");
  return name.replace(/:$/, "");
}

interface Found {
  readonly title: string;
  readonly detail: string;
  readonly targetId: string | null;
  readonly extra: string;
}

function scan(part: Element): Found[] {
  const found: Found[] = [];
  const covered = new Set<Element>();
  for (const row of part.querySelectorAll(".row")) {
    const controls = [...row.querySelectorAll(CONTROLS)];
    const title =
      controls.flatMap((control) => GIVEN_NAMES.get(control.id) ?? [])[0] ??
      textOf(row.querySelector(".what"));
    if (!title) continue;
    for (const control of controls) covered.add(control);
    found.push({
      title,
      detail: textOf(row.querySelector(".why")),
      targetId:
        controls.find((control) => control.id !== "")?.id ??
        (row.id || (row.querySelector("[id]") ?? row.closest("[id]"))?.id || null),
      extra: controls
        .flatMap((control) => [nameOf(control), control.getAttribute("placeholder") ?? ""])
        .concat([...row.querySelectorAll("option")].map(textOf))
        .join(" "),
    });
  }
  for (const control of part.querySelectorAll(CONTROLS)) {
    if (covered.has(control) || control.id === "" || NOT_A_SETTING.test(control.id)) continue;
    if (control.closest('[role="dialog"]')) continue;
    const title = nameOf(control);
    if (JUST_A_STEP.test(title)) continue;
    if (title) found.push({ title, detail: "", targetId: control.id, extra: "" });
  }
  for (const heading of part.querySelectorAll("h3, summary")) {
    const title = textOf(heading);
    const near = heading.id || heading.closest("[id]")?.id || null;
    if (title) found.push({ title, detail: "", targetId: near, extra: "" });
  }
  return found;
}

/** The rows of a slot that is on the page already, or of one that waits for its page. */
function scanSlot(slot: HTMLElement): Found[] {
  const nodes = slot.getAttribute("data-panel-mounted") === "true" ? null : PANEL_SLOTS[slot.id];
  if (!nodes) return [];
  const waiting = document.createElement("div");
  waiting.append(...nodes.map((node) => buildPanelNode(document, node)));
  return scan(waiting);
}

export function buildSearchIndex(): SearchEntry[] {
  const entries = new Map<string, SearchEntry>();
  for (const panel of document.querySelectorAll<HTMLElement>("main > .panel")) {
    const tab = resolveTabForSection(panel.id);
    const spec = tab && tabSpec(tab);
    if (!spec) continue;
    if (spec.sections[0] === panel.id) {
      entries.set(spec.id, {
        title: spec.label,
        detail: spec.intro,
        sectionId: panel.id,
        targetId: null,
        page: spec.label,
        group: "",
        advanced: spec.advancedOnly,
        named: splitWords(spec.label),
        alsoNamed: [],
        words: splitWords(spec.intro),
      });
    }
    const group = textOf(panel.querySelector("h2"));
    const found: Found[] = [
      { title: group, detail: textOf(panel.querySelector(".note")), targetId: null, extra: "" },
      ...scan(panel),
      ...[...panel.querySelectorAll<HTMLElement>(".cc-panel-slot")].flatMap(scanSlot),
    ];
    for (const root of panel.querySelectorAll<HTMLElement>(".cc-mount-anchor")) {
      for (const [id, title] of SCRIPT_BUILT[root.id] ?? []) {
        found.push({ title, detail: "", targetId: id, extra: "" });
      }
    }
    // A root inside a slot that is still waiting is not on the page: its slot names it.
    for (const slot of panel.querySelectorAll<HTMLElement>(".cc-panel-slot")) {
      for (const root of rootsIn(slot)) {
        for (const [id, title] of SCRIPT_BUILT[root] ?? []) {
          found.push({ title, detail: "", targetId: id, extra: "" });
        }
      }
    }
    for (const { title, detail, targetId, extra } of found) {
      const key = `${panel.id}|${title.toLowerCase()}`;
      if (entries.has(key)) continue;
      entries.set(key, {
        title,
        detail,
        sectionId: panel.id,
        targetId,
        page: spec.label,
        group,
        advanced: spec.advancedOnly,
        named: splitWords(title),
        alsoNamed: splitWords(OTHER_WORDS[targetId ?? panel.id] ?? ""),
        words: splitWords([detail, extra, group, spec.label].join(" ")),
      });
    }
  }
  return [...entries.values()];
}

/** The ids in each slot, read once: `PANEL_SLOTS` never changes. */
const slotIds = new Map<string, ReadonlySet<string>>();

function idsIn(slotId: string): ReadonlySet<string> {
  let ids = slotIds.get(slotId);
  if (!ids) {
    const text = JSON.stringify(PANEL_SLOTS[slotId] ?? []);
    ids = new Set([...text.matchAll(/"id":"([^"]+)"/g)].map(([, id]) => id ?? ""));
    slotIds.set(slotId, ids);
  }
  return ids;
}

const waitsIn = (slot: HTMLElement, id: string): boolean =>
  slot.getAttribute("data-panel-mounted") !== "true" && idsIn(slot.id).has(id);

const rootsIn = (slot: HTMLElement): string[] =>
  Object.keys(SCRIPT_BUILT).filter((root) => waitsIn(slot, root));

/** The group an element is in, also while its page was not opened yet. */
export function sectionOf(elementId: string): string | null {
  const there = document.getElementById(elementId)?.closest("main > .panel");
  if (there) return there.id;
  const slot = [...document.querySelectorAll<HTMLElement>("main > .panel .cc-panel-slot")].find(
    (each) => waitsIn(each, elementId),
  );
  return slot?.closest("main > .panel")?.id ?? null;
}

/** "downloads" also finds "download", and "sleeping" finds "sleep". */
const stem = (term: string): string =>
  term.length > 4 ? term.replace(/(?:ing|s)$/, "") : term;

/** How well one word fits an entry: its name counts most, then what else it is called. */
function fit(entry: SearchEntry, term: string): number {
  const root = stem(term);
  const begins = (word: string): boolean => word.startsWith(root);
  if (entry.named.some(begins)) return 6;
  if (entry.alsoNamed.some(begins)) return 5;
  if (entry.words.some(begins)) return 1;
  // In the middle of a word only the longer ones: "phone" is not looked for in "microphone".
  return root.length > 5 && [...entry.named, ...entry.words].some((word) => word.includes(root))
    ? 1
    : 0;
}

/**
 * The settings that carry the words, the closest first; settings for every day come before
 * those under Advanced. When none carries all of the words, those that carry most of them.
 */
export function searchSettings(index: readonly SearchEntry[], query: string): SearchEntry[] {
  const typed = splitWords(query);
  const telling = typed.filter((term) => !FILLER.has(term));
  const terms = telling.length > 0 ? telling : typed;
  if (terms.length === 0) return [];
  const asTyped = typed.join(" ");
  // "my name" is what she calls you, not any row with a name in it.
  const pairs = typed.slice(1).map((word, at) => ` ${typed[at] ?? ""} ${word} `);
  const scored = index.flatMap((entry) => {
    const fits = terms.map((term) => fit(entry, term));
    const carried = fits.filter((points) => points > 0).length;
    if (carried === 0) return [];
    const score =
      fits.reduce((sum, points) => sum + points, 0) +
      (entry.targetId === null ? 0 : 1) +
      (entry.named.join(" ") === asTyped ? 3 : 0) +
      (pairs.some((pair) => ` ${entry.alsoNamed.join(" ")} `.includes(pair)) ? 5 : 0) -
      (entry.advanced ? 5 : 0);
    return [{ entry, carried, score }];
  });
  const most = Math.max(0, ...scored.map(({ carried }) => carried));
  return scored
    .filter(({ carried }) => carried === most)
    .sort((a, b) => b.score - a.score)
    .map(({ entry }) => entry);
}
