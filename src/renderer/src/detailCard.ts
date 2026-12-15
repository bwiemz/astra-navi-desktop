import type { AichanBridge, DetailItem, IdeCanOpenAnswer } from "../../shared/ipc.ts";

/**
 * The card under her reply (8B-3b): what her tools read, word for word. Each item shows where it
 * is in code font, its exact words, Copy, and an "Open in …" button while an editor can open it.
 * Item text is tool output, so everything here is set as text, never as markup.
 */

/** What a card needs of the desktop app: the clipboard, and the editor jump by id. */
export type DetailCardDeps = Pick<AichanBridge, "copyText" | "ideCanOpen" | "ideOpenLocation">;

/** How long a refused open says why under its item. */
export const REFUSAL_SHOWN_MS = 4_000;

/** As long as the code blocks' Copy says "Copied". */
const COPIED_SHOWN_MS = 1_400;

/** Said for an open that failed with no reason from main (its call itself failed). */
const COULD_NOT_OPEN = "Her editor could not open that file.";

/** Each card on the page with jumps, and how it asks main again which of them can be opened. */
const askAgain = new WeakMap<Element, () => void>();

/** The button's words for the editor a session named. */
function openLabel(ide: string): string {
  if (ide === "vscode") return "Open in VS Code";
  if (ide === "rider") return "Open in Rider";
  return "Open in editor";
}

/** Where an item is, as shown: `file:line`, or `file:line:column`; null when it names no file. */
function locationOf(item: DetailItem): string | null {
  if (item.file === undefined) return null;
  if (item.line === undefined) return item.file;
  const column = item.column === undefined ? "" : `:${item.column}`;
  return `${item.file}:${item.line}${column}`;
}

/** What Copy puts on the clipboard: `file:line: text`, or the words alone when no file is named. */
function copiedText(item: DetailItem): string {
  if (item.file === undefined) return item.text;
  const at = item.line === undefined ? item.file : `${item.file}:${item.line}`;
  return `${at}: ${item.text}`;
}

function button(className: string, label: string): HTMLButtonElement {
  const made = document.createElement("button");
  made.type = "button";
  made.className = className;
  made.textContent = label;
  return made;
}

/** One item; its open button, when it has a jump, is kept in `opens` under that id. */
function itemElement(
  item: DetailItem,
  deps: DetailCardDeps,
  opens: Map<string, HTMLButtonElement>,
): HTMLLIElement {
  const row = document.createElement("li");
  row.className = "detail-item";
  if (item.severity !== undefined) row.dataset["severity"] = item.severity;
  const head = document.createElement("div");
  head.className = "detail-head";
  const where = locationOf(item);
  if (where !== null) {
    const place = document.createElement("code");
    place.className = "detail-location";
    place.textContent = where;
    head.append(place);
  }
  const copy = button("code-copy-btn detail-copy", "Copy");
  copy.setAttribute("aria-label", where === null ? "Copy these words" : `Copy ${where}`);
  copy.addEventListener("click", () => {
    deps.copyText(copiedText(item));
    copy.textContent = "Copied";
    setTimeout(() => (copy.textContent = "Copy"), COPIED_SHOWN_MS);
  });
  head.append(copy);

  const words = document.createElement("pre");
  words.className = "detail-text";
  words.textContent = item.text;
  row.append(head, words);

  const { jumpId } = item;
  if (jumpId !== undefined) {
    // Shown once main says an editor can open it now.
    const open = button("code-copy-btn detail-open", "Open in editor");
    open.hidden = true;
    let refusal: HTMLParagraphElement | null = null;
    let refusalTimer: ReturnType<typeof setTimeout> | undefined;
    const refuse = (reason: string): void => {
      if (refusal === null) {
        refusal = document.createElement("p");
        refusal.className = "detail-refusal";
        refusal.setAttribute("role", "status");
      }
      refusal.textContent = reason;
      row.append(refusal);
      clearTimeout(refusalTimer);
      refusalTimer = setTimeout(() => refusal?.remove(), REFUSAL_SHOWN_MS);
    };
    open.addEventListener("click", () => {
      deps.ideOpenLocation(jumpId).then(
        (answer) => {
          if (!answer.ok) refuse(answer.reason);
        },
        () => refuse(COULD_NOT_OPEN),
      );
    });
    opens.set(jumpId, open);
    head.append(open);
  }
  return row;
}

/** Each open button as main answered: named for the editor that would open it, or hidden. */
function showOpens(opens: Map<string, HTMLButtonElement>, answer: IdeCanOpenAnswer): void {
  for (const [jumpId, open] of opens) {
    const editor = answer[jumpId] ?? null;
    open.hidden = editor === null;
    if (editor !== null) open.textContent = openLabel(editor.ide);
  }
}

/**
 * The card for one reply's items, for her balloon and for her log entry alike. `more` counts the
 * items her brain left out. Only items with a jump id are asked about, and only they get a button.
 */
export function detailCard(
  items: readonly DetailItem[],
  more: number,
  deps: DetailCardDeps,
): HTMLElement {
  // A group, not a landmark: the log can hold many cards.
  const card = document.createElement("div");
  card.className = "detail-card";
  card.setAttribute("role", "group");
  card.setAttribute("aria-label", "Exact words from her tools");
  const list = document.createElement("ol");
  list.className = "detail-items";
  const opens = new Map<string, HTMLButtonElement>();
  list.append(...items.map((item) => itemElement(item, deps, opens)));
  card.append(list);
  if (more > 0) {
    const rest = document.createElement("p");
    rest.className = "detail-more";
    rest.textContent = `and ${more} more`;
    card.append(rest);
  }
  if (opens.size > 0) {
    // Only the newest answer counts: an editor may come or go while one is on its way.
    let asked = 0;
    const ask = (): void => {
      asked += 1;
      const ticket = asked;
      deps.ideCanOpen([...opens.keys()]).then(
        (answer) => {
          if (ticket === asked) showOpens(opens, answer);
        },
        () => {
          if (ticket === asked) showOpens(opens, {});
        },
      );
    };
    askAgain.set(card, ask);
    ask();
  }
  return card;
}

/** An editor came or went: every card in `root` asks main again which items it can open. */
export function refreshDetailCards(root: ParentNode): void {
  for (const card of root.querySelectorAll(".detail-card")) askAgain.get(card)?.();
}
