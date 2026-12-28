import { type MarkdownBlock, markdownBlocks, oneLineEnd, type Resume } from "./markdown.ts";

interface Shown extends MarkdownBlock {
  readonly element: Element;
}

/**
 * Keeps an element showing a text that grows (her reply as it streams). Only what the text ends in
 * is read and drawn again: its last block, and of a table, a list or a box of code only the last
 * row, item or lines. What is above is finished and stays, so a word costs no more to read at the
 * end of a long reply than at its start, and what he selected or is about to press (a code block's
 * Copy) is not replaced under his pointer. What it shows is always what `renderMarkdown` makes of
 * the whole text. Nothing else may write into the element.
 */
export class LiveMarkdown {
  private source = "";
  private resume: Resume | undefined;
  private shown: Shown[] = [];
  private readonly into: HTMLElement;

  constructor(into: HTMLElement) {
    this.into = into;
  }

  show(text: string): void {
    const source = oneLineEnd(text);
    if (source === this.source) return;
    const grows = this.source !== "" && source.startsWith(this.source);
    const from = grows ? this.resume : undefined;
    const { blocks, resume } = markdownBlocks(source, from);
    this.source = source;
    this.resume = resume;
    const next = elementsOf(blocks);
    if (!from) {
      this.shown = next;
      this.into.replaceChildren(...next.map((block) => block.element));
      return;
    }
    const kept = this.shown.filter((block) => block.start < from.start);
    const open = this.shown.slice(kept.length);
    next.forEach((block, n) => {
      const had = open[n];
      if (!had) this.into.append(block.element);
      const isLast = n === next.length - 1;
      const element = had ? become(had.element, block.element, block.left, isLast) : block.element;
      kept.push({ ...block, element });
    });
    for (const gone of open.slice(next.length)) gone.element.remove();
    this.shown = kept;
  }
}

function elementsOf(blocks: readonly MarkdownBlock[]): Shown[] {
  if (blocks.length === 0) return [];
  const template = document.createElement("template");
  template.innerHTML = blocks.map((block) => block.html).join("");
  const elements = [...template.content.children];
  return blocks.flatMap((block, n) => {
    const element = elements[n];
    return element ? [{ ...block, element }] : [];
  });
}

/**
 * Changes `had` into `next` and leaves alone what is the same in both. Gives back what now stands
 * there. `left` rows, items or lines at the start of `had` are finished, and `next` leaves them out.
 * What `isLast` in a text that has grown is hardly ever the same: comparing it whole at every depth
 * would only cost time.
 */
function become<T extends Node>(had: T, next: T, left: number, isLast: boolean): T {
  // A Copy button is the same everywhere, but for the moment in which it says "Copied".
  if (isCopy(had) && isCopy(next)) return had;
  if (left === 0 && !isLast && had.isEqualNode(next)) return had;
  if (had instanceof Text && next instanceof Text) {
    if (next.data === had.data) return had;
    // Added, not set anew, so that a selection in it stays.
    if (next.data.startsWith(had.data)) had.appendData(next.data.slice(had.data.length));
    else had.data = next.data;
    return had;
  }
  const isSameKind =
    had instanceof HTMLElement && next instanceof HTMLElement && had.tagName === next.tagName;
  if (!isSameKind) {
    had.parentNode?.replaceChild(next, had);
    return next;
  }
  if (!had.cloneNode(false).isEqualNode(next.cloneNode(false))) {
    for (const name of had.getAttributeNames()) had.removeAttribute(name);
    for (const { name, value } of next.attributes) had.setAttribute(name, value);
  }
  const into = left > 0 ? partsOf(had) : had;
  const now = [...(left > 0 ? partsOf(next) : next).childNodes];
  // Walked from the first that can change on, so that the many before it cost nothing.
  let old = into.childNodes[left] ?? null;
  for (const child of now) {
    const after = old?.nextSibling ?? null;
    if (old) become(old, child, 0, isLast && child === now.at(-1));
    else into.appendChild(child);
    old = after;
  }
  while (old) {
    const after = old.nextSibling;
    old.remove();
    old = after;
  }
  return had;
}

/** What holds the rows of a table, the lines of code, or the items of a list. */
const partsOf = (block: Element): Element =>
  block.querySelector(":scope > table > tbody, :scope > pre > code") ?? block;

const isCopy = (node: Node): boolean =>
  node instanceof HTMLElement && node.classList.contains("code-copy");

/** How long a pressed Copy says so. */
const COPIED_SHOWN_MS = 1_400;

/** Answers the Copy buttons of all code blocks in `container`, those that come later too. */
export function copyCodeIn(container: HTMLElement, copy: (code: string) => void): void {
  container.addEventListener("click", (event) => {
    const button = (event.target as Element).closest<HTMLElement>(".code-copy");
    const code = button?.closest(".code-box")?.querySelector("code");
    if (!button || !code) return;
    copy(code.textContent ?? "");
    button.textContent = "Copied";
    window.setTimeout(() => (button.textContent = "Copy"), COPIED_SHOWN_MS);
  });
}

/** What each starts on a line of its own. */
const APART = "p, h3, h4, li, tr, pre, br";

/** The words of a reply for someone who hears or reads them without its layout: no buttons, no labels. */
export function plainWords(reply: HTMLElement): string {
  const copy = reply.cloneNode(true) as HTMLElement;
  for (const head of copy.querySelectorAll(".code-head")) head.remove();
  for (const mark of copy.querySelectorAll(".task-mark")) {
    mark.textContent = `${mark.getAttribute("aria-label") ?? ""}: `;
  }
  for (const cell of copy.querySelectorAll("th + th, td + td")) cell.prepend(", ");
  for (const start of copy.querySelectorAll(APART)) start.before("\n");
  return (copy.textContent ?? "").replace(/\n{2,}/g, "\n").trim();
}
