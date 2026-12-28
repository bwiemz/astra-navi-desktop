import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Window } from "happy-dom";

/** One Workbench page part in a document of its own, for tests that look at the drawn page. */

export interface TestPage {
  readonly win: Window;
  readonly root: HTMLElementLike;
  close(): Promise<void>;
}

/** What these tests touch of an element. The node side of the project has no DOM types. */
export interface HTMLElementLike {
  id: string;
  hidden: boolean;
  textContent: string | null;
  className: string;
  value: string;
  tabIndex: number;
  scrollTop: number;
  readonly tagName: string;
  readonly isConnected: boolean;
  readonly dataset: Record<string, string | undefined>;
  readonly children: ArrayLike<HTMLElementLike>;
  readonly childElementCount: number;
  matches(selector: string): boolean;
  querySelector(selector: string): HTMLElementLike | null;
  querySelectorAll(selector: string): ArrayLike<HTMLElementLike> & Iterable<HTMLElementLike>;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  closest(selector: string): HTMLElementLike | null;
  contains(other: unknown): boolean;
  focus(): void;
  blur(): void;
  click(): void;
  dispatchEvent(event: unknown): boolean;
}

const GLOBALS = ["document", "window", "IntersectionObserver"] as const;

/** Sets the page up as the renderer sees it, and puts back what was there on `close`. */
export function openTestPage(): TestPage {
  const g = globalThis as Record<string, unknown>;
  const before = GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(g, name)] as const);
  const win = new Window({ url: "http://127.0.0.1/workbench.html" });
  g["document"] = win.document;
  g["window"] = win;
  delete g["IntersectionObserver"];
  const root = win.document.createElement("section");
  win.document.body.appendChild(root);
  return {
    win,
    root: root as unknown as HTMLElementLike,
    close: async () => {
      for (const [name, was] of before) {
        if (was) Object.defineProperty(g, name, was);
        else Reflect.deleteProperty(g, name);
      }
      await win.happyDOM.close();
    },
  };
}

/** Notes the class of every element that is scrolled to. */
export function noteScrolls(page: TestPage): string[] {
  const seen: string[] = [];
  page.win.Element.prototype.scrollIntoView = function noted(this: { className: string }): void {
    seen.push(this.className);
  };
  return seen;
}

interface Sight {
  readonly isIntersecting: boolean;
  readonly boundingClientRect: { readonly width: number };
  readonly intersectionRect: { readonly width: number };
}
const MARK_WIDTH = 400;
const sight = (seen: number): Sight => ({
  isIntersecting: seen > 0,
  boundingClientRect: { width: MARK_WIDTH },
  intersectionRect: { width: seen },
});

/**
 * An observer the test drives: `show()` says that what is watched came on the screen, whole, or
 * only so many of its 400 pixels.
 */
export function watchTheScreen(): { show(width?: number): void } {
  const watching = new Set<(entries: Sight[]) => void>();
  (globalThis as Record<string, unknown>)["IntersectionObserver"] = class {
    readonly #tell: (entries: Sight[]) => void;
    constructor(tell: (entries: Sight[]) => void) {
      this.#tell = tell;
    }
    observe(): void {
      watching.add(this.#tell);
      this.#tell([sight(0)]);
    }
    disconnect(): void {
      watching.delete(this.#tell);
    }
  };
  return {
    show: (width = MARK_WIDTH) => {
      for (const tell of [...watching]) tell([sight(width)]);
    },
  };
}

/**
 * Lays rows out as a browser would, one under the other: happy-dom has no layout. `pointAt` puts
 * the pointer on a row; `top` is where a row is on the screen now.
 */
export function layOutRows(
  page: TestPage,
  scroller: HTMLElementLike,
  selector: string,
  height = 50,
): { pointAt(row: HTMLElementLike | null): void; top(row: HTMLElementLike): number } {
  let pointed: HTMLElementLike | null = null;
  const proto = page.win.HTMLElement.prototype as unknown as {
    matches(selector: string): boolean;
    getBoundingClientRect(): unknown;
  };
  const { matches } = proto;
  proto.matches = function matched(this: HTMLElementLike, asked: string): boolean {
    return asked === ":hover" ? (this as unknown) === pointed : matches.call(this, asked);
  };
  const top = (row: HTMLElementLike): number =>
    [...scroller.querySelectorAll(selector)].indexOf(row) * height - scroller.scrollTop;
  proto.getBoundingClientRect = function rect(this: HTMLElementLike): unknown {
    if (!this.matches(selector)) return { top: 0, bottom: 400, width: 400, height: 400 };
    const at = top(this);
    return { top: at, bottom: at + height, width: 400, height };
  };
  return {
    pointAt: (row) => {
      pointed = row;
    },
    top,
  };
}

export async function rendererModule<T>(file: string): Promise<T> {
  const path = join(import.meta.dirname, "../../src/renderer/src", file);
  return (await import(pathToFileURL(path).href)) as T;
}

export function buttonNamed(root: HTMLElementLike, name: string): HTMLElementLike {
  const found = [...root.querySelectorAll("button")].find((node) => node.textContent === name);
  if (!found) throw new Error(`No button "${name}" in: ${root.textContent}`);
  return found;
}
