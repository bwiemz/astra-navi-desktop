import type { MemoryKind } from "../../../core/memory.ts";
import type {
  EpisodeInspectorItem,
  EpisodeThresholdView,
  MemoryInspectorItem,
} from "../../../shared/missionControl.ts";
import {
  button,
  confirmInPlace,
  el,
  emptyState,
  firstPart,
  fold,
  hold,
  keepPlace,
  onPress,
  pagedList,
  release,
  setChildren,
  whenWords,
} from "../workbench/dom.ts";

/** The Memory page: what she knows about him, to read, correct and forget where it stands. */

export interface MemoryPanelHandlers {
  /** False when it could not be saved: then his words stay in the field. */
  onUpsertMemory(input: { id?: string; kind: MemoryKind; text: string }): Promise<boolean>;
  onPinMemory(id: string, pinned: boolean): Promise<unknown>;
  onDeleteMemory(id: string): Promise<unknown>;
  onDeleteEpisode(id: number): Promise<unknown>;
}

const KIND_WORDS: Record<MemoryKind, string> = {
  profile: "About you",
  preference: "How you like things",
  project: "What you work on",
  fact: "Your PC and your world",
  episode: "Done together",
  topic: "What you two talk about",
  skill: "What she learned to do",
};
/** The kinds he can write himself; the rest she works out. */
const OWN_KINDS = ["profile", "preference", "project", "fact", "episode"] as const;

/** Exactly what is gone and what is not: nothing else may be promised here. */
export const FORGET_NOTE_WORDS =
  "She forgets this for good: the note, its older versions and what it was linked to, also in the copies she keeps from before you restored a backup. It can't be brought back. It can still be in a backup file you saved. What you said in the chat stays there until you clear the chat.";
const FORGET_EVENT_WORDS = "She forgets this moment for good. It can't be brought back.";

interface MemoryData {
  readonly memories: readonly MemoryInspectorItem[];
  readonly episodes: readonly EpisodeInspectorItem[];
  readonly thresholds: readonly EpisodeThresholdView[];
  readonly handlers: MemoryPanelHandlers;
}

interface MemoryPage {
  update(data: MemoryData): void;
}

const pages = new WeakMap<HTMLElement, MemoryPage>();

function kindSelect(kinds: readonly MemoryKind[], label: string): HTMLSelectElement {
  const select = el("select", "select");
  select.setAttribute("aria-label", label);
  for (const kind of kinds) {
    const option = el("option", "", KIND_WORDS[kind]);
    option.value = kind;
    select.appendChild(option);
  }
  return select;
}

/** A field with its words and "Save": empty is refused in words, not by a dead button. */
function noteField(value: string, label: string): HTMLTextAreaElement {
  const field = el("textarea", "input");
  field.rows = 3;
  field.maxLength = 2_000;
  field.setAttribute("aria-label", label);
  field.value = value;
  field.addEventListener("input", () => field.setCustomValidity(""));
  return field;
}
function filled(field: HTMLTextAreaElement): string | null {
  const text = field.value.trim();
  if (text) return text;
  field.setCustomValidity("Write what she should remember first.");
  field.reportValidity();
  return null;
}

function createMemoryPage(container: HTMLElement): MemoryPage {
  let data: MemoryData | null = null;
  let query = "";
  let filter = "all";
  let drawn = "";

  const page = el("div", "page-in");
  const bar = el("div", "toolbar");
  const search = el("input", "input grow");
  search.type = "search";
  search.placeholder = "Search what she knows";
  search.setAttribute("aria-label", "Search what she knows");
  const filterSelect = el("select", "select");
  filterSelect.setAttribute("aria-label", "Show only");
  for (const [value, words] of [
    ["all", "Everything"],
    ["pinned", "Always in mind"],
    ...Object.entries(KIND_WORDS),
  ] as const) {
    const option = el("option", "", words);
    option.value = value;
    filterSelect.appendChild(option);
  }
  const addButton = button("Add a note", "btn", "plus");
  addButton.setAttribute("aria-expanded", "false");
  bar.append(search, filterSelect, addButton);

  const addBox = el("form", "add-note");
  addBox.hidden = true;
  const newText = noteField("", "What she should remember");
  newText.placeholder = "For example: I take my coffee without sugar.";
  const newKind = kindSelect(OWN_KINDS, "What it is about");
  newKind.value = "fact";
  const saveNew = button("Remember this", "btn btn-main");
  const cancelNew = button("Cancel");
  const addActions = el("div", "actions");
  addActions.append(cancelNew, saveNew);
  addBox.append(newText, newKind, addActions);
  addBox.addEventListener("submit", (event) => event.preventDefault());

  const count = el("p", "sub list-count");
  count.setAttribute("role", "status");
  const notes = el("div");
  const eventsHost = el("section", "group");
  const eventsTitle = el("h2", "", "Moments she noticed");
  const expert = fold("Technical details");
  const expertBody = el("div", "tech-body");
  expert.appendChild(expertBody);
  page.append(bar, addBox, count, notes, eventsHost, expert);
  container.replaceChildren(page);

  const openAdd = (open: boolean): void => {
    addBox.hidden = !open;
    addButton.setAttribute("aria-expanded", String(open));
    (open ? newText : addButton).focus();
  };
  addButton.addEventListener("click", () => openAdd(addBox.hidden !== false));
  cancelNew.addEventListener("click", () => openAdd(false));
  onPress(saveNew, async () => {
    const text = filled(newText);
    if (text === null || !data) return;
    if (!(await data.handlers.onUpsertMemory({ kind: newKind.value as MemoryKind, text }))) return;
    newText.value = "";
    openAdd(false);
  });

  const noteRow = (note: MemoryInspectorItem): HTMLElement => {
    const row = el("article", "row note");
    const words = el("div", "row-words");
    words.append(
      el("p", "note-text", note.text),
      el("p", "sub", [KIND_WORDS[note.kind] ?? note.kind, ...(note.pinned ? ["always in mind"] : [])].join(", ")),
    );
    const actions = el("div", "row-actions");
    const edit = button("Correct", "btn btn-plain");
    const pin = button(note.pinned ? "Stop keeping in mind" : "Always keep in mind", "btn btn-plain");
    const forget = button("Forget", "btn btn-danger");
    for (const [node, verb] of [[edit, "Correct"], [pin, pin.textContent], [forget, "Forget"]] as const) {
      node.setAttribute("aria-label", `${verb}: ${note.text.slice(0, 80)}`);
    }
    onPress(pin, async () => data?.handlers.onPinMemory(note.id, !note.pinned));
    forget.addEventListener("click", () =>
      confirmInPlace(
        forget,
        row,
        { words: FORGET_NOTE_WORDS, yes: "Forget it", about: note.text },
        async () => data?.handlers.onDeleteMemory(note.id),
      ),
    );
    edit.addEventListener("click", () => {
      const field = noteField(note.text, "Correct this note");
      const save = button("Save", "btn btn-main");
      const cancel = button("Cancel");
      const editActions = el("div", "actions");
      editActions.append(cancel, save);
      const box = el("div", "edit-note");
      box.append(field, editActions);
      const back = (): void => {
        row.replaceChildren(words, actions);
        edit.focus({ preventScroll: true });
        release(row);
      };
      cancel.addEventListener("click", back);
      box.addEventListener("keydown", (event) => {
        if (event.key === "Escape") back();
      });
      onPress(save, async () => {
        const text = filled(field);
        if (text === null) return;
        if (await data?.handlers.onUpsertMemory({ id: note.id, kind: note.kind, text })) back();
      });
      // Until he saves or cancels: whatever she learns meanwhile, his words stay in the field.
      hold(row);
      row.replaceChildren(box);
      field.focus();
    });
    actions.append(edit, pin, forget);
    row.append(words, actions);
    if (note.whyRemembered) {
      const why = fold("How does she know this?", "fold why");
      why.appendChild(el("p", "sub", note.whyRemembered));
      words.appendChild(why);
    }
    return row;
  };

  const eventRow = (event: EpisodeInspectorItem): HTMLElement => {
    const row = el("article", "row");
    const words = el("div", "row-words");
    words.append(el("p", "note-text", event.summary), el("p", "sub", whenWords(event.at)));
    const forget = button("Forget", "btn btn-danger");
    forget.setAttribute("aria-label", `Forget: ${event.summary.slice(0, 80)}`);
    forget.addEventListener("click", () =>
      confirmInPlace(
        forget,
        row,
        { words: FORGET_EVENT_WORDS, yes: "Forget it", about: event.summary },
        async () => data?.handlers.onDeleteEpisode(event.id),
      ),
    );
    const actions = el("div", "row-actions");
    actions.appendChild(forget);
    row.append(words, actions);
    return row;
  };

  const draw = (): void => {
    if (!data) return;
    const { memories, episodes, thresholds } = data;
    const asked = query.trim().toLowerCase();
    const found = memories
      .filter((note) => {
        if (filter === "pinned" ? !note.pinned : filter !== "all" && note.kind !== filter) return false;
        return (
          !asked ||
          note.text.toLowerCase().includes(asked) ||
          note.tags.some((tag) => tag.toLowerCase().includes(asked)) ||
          (note.namespace?.toLowerCase().includes(asked) ?? false)
        );
      })
      // What she always has in mind first, then what is newest.
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
    const narrowed = asked !== "" || filter !== "all";
    count.textContent =
      memories.length === 0
        ? ""
        : narrowed
          ? `${found.length} of ${memories.length} notes`
          : memories.length === 1
            ? "1 note"
            : `${memories.length} notes`;
    count.hidden = memories.length === 0;
    const noteList = pagedList(notes, found, {
      key: (note) => note.id,
      draw: noteRow,
      empty: () =>
        memories.length === 0
          ? emptyState(
              "star",
              "She has no notes yet",
              'She remembers what matters while you talk. You can also tell her: "Remember that I take my coffee without sugar", or add a note here.',
            )
          : emptyState("ask", "Nothing found", "Try another word, or show everything."),
    });
    setChildren(notes, [noteList]);

    const events = episodes.filter(
      (event) =>
        !asked ||
        event.summary.toLowerCase().includes(asked) ||
        event.contextBucket.toLowerCase().includes(asked) ||
        event.activeApp.toLowerCase().includes(asked),
    );
    const eventList = pagedList(eventsHost, events, {
      key: (event) => `event-${event.id}`,
      draw: eventRow,
      size: 10,
    });
    setChildren(eventsHost, [eventsTitle, eventList]);
    eventsHost.hidden = eventList.querySelector("[data-id]") === null;

    expert.hidden = thresholds.length === 0;
    expertBody.replaceChildren(
      el("p", "sub", "How sure she must be before she acts or speaks up, for each situation."),
      ...thresholds.map((entry) =>
        el(
          "p",
          "mono",
          `${entry.contextBucket}: act ${entry.tauAct.toFixed(2)}, speak ${entry.tauSpeak.toFixed(2)} (${entry.sampleCount} samples, reward ${entry.emaReward.toFixed(2)})`,
        ),
      ),
    );
  };

  search.addEventListener("input", () => {
    query = search.value;
    firstPart(notes);
    draw();
  });
  filterSelect.addEventListener("change", () => {
    filter = filterSelect.value;
    firstPart(notes);
    draw();
  });

  return {
    update(next) {
      data = next;
      const signature = JSON.stringify([next.memories, next.episodes, next.thresholds]);
      if (signature === drawn) return;
      drawn = signature;
      keepPlace(page, draw);
    },
  };
}

export function renderMemoryPanel(
  container: HTMLElement,
  memories: readonly MemoryInspectorItem[],
  episodes: readonly EpisodeInspectorItem[],
  thresholds: readonly EpisodeThresholdView[],
  handlers: MemoryPanelHandlers,
): void {
  let page = pages.get(container);
  if (!page) {
    page = createMemoryPage(container);
    pages.set(container, page);
  }
  page.update({ memories, episodes, thresholds, handlers });
}
