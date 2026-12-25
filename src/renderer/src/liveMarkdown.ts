import { type MarkdownBlock, markdownBlocks, oneLineEnd } from "./markdown.ts";

interface Shown extends MarkdownBlock {
  readonly element: Element;
}

/**
 * Keeps an element showing a text that grows (her reply as it streams). Only what the text ends in
 * is read and drawn again; the blocks above it are finished and stay, so a word costs the same at
 * the end of a long reply as at its start, and what he selected or is about to press (a code
 * block's Copy) is not replaced under his pointer. What it shows is always what `renderMarkdown`
 * makes of the whole text. Nothing else may write into the element.
 */
export class LiveMarkdown {
  private source = "";
  private resume = 0;
  private shown: Shown[] = [];
  private readonly into: HTMLElement;

  constructor(into: HTMLElement) {
    this.into = into;
  }

  show(text: string): void {
    const source = oneLineEnd(text);
    if (source === this.source) return;
    const grows = this.source !== "" && source.startsWith(this.source);
    const from = grows ? this.resume : 0;
    const { blocks, resume } = markdownBlocks(source, from);
    this.source = source;
    this.resume = resume;
    const next = elementsOf(blocks);
    if (!grows) {
      this.shown = next;
      this.into.replaceChildren(...next.map((block) => block.element));
      return;
    }
    const kept = this.shown.filter((block) => block.start < from);
    const open = this.shown.slice(kept.length);
    next.forEach((block, n) => {
      const had = open[n];
      if (had) kept.push({ ...block, element: become(had.element, block.element) as Element });
      else {
        this.into.append(block.element);
        kept.push(block);
      }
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

/** Changes `had` into `next` and leaves alone what is the same in both. Gives back what now stands there. */
function become(had: Node, next: Node): Node {
  // A Copy button is the same everywhere, but for the moment in which it says "Copied".
  if (had.isEqualNode(next) || (isCopy(had) && isCopy(next))) return had;
  if (had instanceof Text && next instanceof Text) {
    // Added, not set anew, so that a selection in it stays.
    if (next.data.startsWith(had.data)) had.appendData(next.data.slice(had.data.length));
    else had.data = next.data;
    return had;
  }
  if (had.cloneNode(false).isEqualNode(next.cloneNode(false))) {
    const old = [...had.childNodes];
    const now = [...next.childNodes];
    now.forEach((child, n) => {
      const before = old[n];
      if (before) become(before, child);
      else had.appendChild(child);
    });
    for (const gone of old.slice(now.length)) gone.remove();
    return had;
  }
  had.parentNode?.replaceChild(next, had);
  return next;
}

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
