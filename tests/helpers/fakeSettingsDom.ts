import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A small stand-in for the browser DOM, built from the real `src/renderer/settings.html`, so
 * the real Settings renderer (`src/renderer/src/settings.ts`) can be loaded in a test and
 * driven by clicks. Every element of the page is here with its id, classes, attributes and
 * text; the renderer finds its controls by id exactly as it does in the window, so a control
 * missing from the page fails the test the way it would fail in the app.
 *
 * Only what the Settings renderer uses is implemented: no layout, no CSS, no real events.
 */

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "source",
  "track",
  "wbr",
]);

export interface FakeEvent {
  type: string;
  target: FakeElement;
  currentTarget: FakeElement;
  key?: string;
  preventDefault(): void;
  stopPropagation(): void;
}

type Listener = (event: FakeEvent) => void;

class FakeClassList {
  private readonly owner: FakeElement;
  constructor(owner: FakeElement) {
    this.owner = owner;
  }
  private read(): string[] {
    return (this.owner.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
  }
  private write(names: string[]): void {
    this.owner.setAttribute("class", names.join(" "));
  }
  add(...names: string[]): void {
    const now = this.read();
    for (const name of names) if (!now.includes(name)) now.push(name);
    this.write(now);
  }
  remove(...names: string[]): void {
    this.write(this.read().filter((name) => !names.includes(name)));
  }
  toggle(name: string, force?: boolean): boolean {
    const on = force ?? !this.contains(name);
    if (on) this.add(name);
    else this.remove(name);
    return on;
  }
  contains(name: string): boolean {
    return this.read().includes(name);
  }
}

export class FakeElement {
  readonly tagName: string;
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  readonly classList = new FakeClassList(this);
  readonly style: Record<string, string> = {};
  readonly dataset: Record<string, string>;
  parent: FakeElement | null = null;
  ownText = "";
  value = "";
  checked = false;
  disabled = false;
  type = "";
  placeholder = "";
  href = "";
  scrollLeft = 0;
  open = false;
  private explicitText: string | null = null;
  private readonly listeners = new Map<string, Listener[]>();

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
    const attrs = this.attributes;
    this.dataset = new Proxy({} as Record<string, string>, {
      get: (_t, key: string) => attrs.get(`data-${toKebab(key)}`),
      set: (_t, key: string, value: string) => {
        attrs.set(`data-${toKebab(key)}`, String(value));
        return true;
      },
      deleteProperty: (_t, key: string) => attrs.delete(`data-${toKebab(key)}`),
      has: (_t, key: string) => attrs.has(`data-${toKebab(key)}`),
    });
  }

  get id(): string {
    return this.attributes.get("id") ?? "";
  }
  set id(value: string) {
    this.attributes.set("id", value);
  }
  get className(): string {
    return this.attributes.get("class") ?? "";
  }
  set className(value: string) {
    this.attributes.set("class", value);
  }
  get hidden(): boolean {
    return this.attributes.has("hidden");
  }
  set hidden(on: boolean) {
    if (on) this.attributes.set("hidden", "");
    else this.attributes.delete("hidden");
  }
  get hash(): string {
    const at = this.href.indexOf("#");
    return at === -1 ? "" : this.href.slice(at);
  }

  get textContent(): string {
    if (this.explicitText !== null) return this.explicitText;
    return this.ownText + this.children.map((child) => child.textContent).join("");
  }
  set textContent(text: string | null) {
    this.explicitText = text ?? "";
    for (const child of this.children) child.parent = null;
    this.children.length = 0;
  }

  /** Text as a reader would see it: whitespace runs collapsed. */
  get shownText(): string {
    return this.textContent.replace(/\s+/g, " ").trim();
  }

  get options(): FakeElement[] {
    return this.findAll((el) => el.tagName === "OPTION");
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
    if (name === "href") this.href = String(value);
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  toggleAttribute(name: string, force?: boolean): boolean {
    const on = force ?? !this.attributes.has(name);
    if (on) this.attributes.set(name, "");
    else this.attributes.delete(name);
    return on;
  }

  appendChild(child: FakeElement): FakeElement {
    child.parent?.removeChild(child);
    this.explicitText = null;
    child.parent = this;
    this.children.push(child);
    return child;
  }
  append(...nodes: (FakeElement | string)[]): void {
    for (const node of nodes) {
      if (typeof node === "string") {
        const text = new FakeElement("#text");
        text.ownText = node;
        this.appendChild(text);
      } else {
        this.appendChild(node);
      }
    }
  }
  prepend(...nodes: FakeElement[]): void {
    for (const node of [...nodes].reverse()) {
      node.parent?.removeChild(node);
      node.parent = this;
      this.children.unshift(node);
    }
  }
  replaceChildren(...nodes: (FakeElement | string)[]): void {
    for (const child of this.children) child.parent = null;
    this.children.length = 0;
    this.explicitText = null;
    this.ownText = "";
    this.append(...nodes);
  }
  removeChild(child: FakeElement): FakeElement {
    const at = this.children.indexOf(child);
    if (at !== -1) this.children.splice(at, 1);
    child.parent = null;
    return child;
  }
  remove(): void {
    this.parent?.removeChild(this);
  }
  contains(other: FakeElement | null): boolean {
    for (let node = other; node; node = node.parent) if (node === this) return true;
    return false;
  }
  /** This element, then its parent, and so on up to the root. */
  private selfAndAncestors(): FakeElement[] {
    const chain: FakeElement[] = [this];
    for (let node = this.parent; node; node = node.parent) chain.push(node);
    return chain;
  }
  closest(selector: string): FakeElement | null {
    return this.selfAndAncestors().find((node) => matchesSelector(node, selector)) ?? null;
  }
  matches(selector: string): boolean {
    return matchesSelector(this, selector);
  }

  findAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (node: FakeElement): void => {
      for (const child of node.children) {
        if (predicate(child)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  querySelectorAll(selector: string): FakeElement[] {
    return this.findAll((el) => el.tagName !== "#TEXT" && matchesSelector(el, selector, this));
  }
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  addEventListener(type: string, listener: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, listener: Listener): void {
    const list = this.listeners.get(type) ?? [];
    this.listeners.set(
      type,
      list.filter((fn) => fn !== listener),
    );
  }
  /** Runs this element's listeners for `type`, then its ancestors' (a bubbling event). */
  dispatch(type: string, extra: Partial<FakeEvent> = {}): FakeEvent {
    const event: FakeEvent = {
      type,
      target: this,
      currentTarget: this,
      preventDefault: () => undefined,
      stopPropagation: () => undefined,
      ...extra,
    };
    for (const node of this.selfAndAncestors()) {
      event.currentTarget = node;
      for (const fn of [...(node.listeners.get(type) ?? [])]) fn(event);
    }
    return event;
  }
  click(): void {
    if (this.disabled) return;
    if (this.tagName === "INPUT" && (this.type === "checkbox" || this.type === "radio")) {
      this.checked = !this.checked;
      this.dispatch("click");
      this.dispatch("change");
      return;
    }
    this.dispatch("click");
  }

  focus(): void {
    fakeDocumentState.activeElement = this;
  }
  blur(): void {
    if (fakeDocumentState.activeElement === this) fakeDocumentState.activeElement = null;
  }
  select(): void {
    // nothing to select in a stand-in
  }
  scrollIntoView(): void {
    // no layout
  }
  getBoundingClientRect(): { top: number; bottom: number; left: number; right: number } {
    return { top: 0, bottom: 0, left: 0, right: 0 };
  }
  showModal(): void {
    this.open = true;
  }
  close(): void {
    this.open = false;
  }
  reset(): void {
    for (const el of this.findAll((node) => ["INPUT", "TEXTAREA"].includes(node.tagName))) {
      el.value = "";
    }
  }
}

function toKebab(key: string): string {
  return key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

interface SimpleSelector {
  tag: string | null;
  id: string | null;
  classes: string[];
  attrs: { name: string; value: string | null }[];
}

function parseSimple(text: string): SimpleSelector {
  const out: SimpleSelector = { tag: null, id: null, classes: [], attrs: [] };
  const re = /([a-zA-Z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:=["']?([^"'\]]*)["']?)?\]/g;
  for (const m of text.matchAll(re)) {
    if (m[1]) out.tag = m[1].toUpperCase();
    else if (m[2]) out.id = m[2];
    else if (m[3]) out.classes.push(m[3]);
    else if (m[4]) out.attrs.push({ name: m[4], value: m[5] ?? null });
  }
  return out;
}

function matchesSimple(el: FakeElement, sel: SimpleSelector): boolean {
  if (sel.tag && el.tagName !== sel.tag) return false;
  if (sel.id && el.id !== sel.id) return false;
  for (const name of sel.classes) if (!el.classList.contains(name)) return false;
  for (const attr of sel.attrs) {
    const value = el.getAttribute(attr.name);
    if (value === null) return false;
    if (attr.value !== null && value !== attr.value) return false;
  }
  return true;
}

/** Supports compound selectors joined by descendant (space) and child (>) combinators, and commas. */
function matchesSelector(el: FakeElement, selector: string, scope?: FakeElement): boolean {
  return selector.split(",").some((one) => {
    const parts = one
      .trim()
      .replace(/\s*>\s*/g, " > ")
      .split(/\s+/)
      .filter(Boolean);
    return matchChain(el, parts, scope);
  });
}

function matchChain(el: FakeElement, parts: string[], scope?: FakeElement): boolean {
  const last = parts[parts.length - 1];
  if (last === undefined) return true;
  if (!matchesSimple(el, parseSimple(last))) return false;
  if (parts.length === 1) return true;
  const combinator = parts[parts.length - 2];
  if (combinator === ">") {
    const parent = el.parent;
    if (!parent || parent === scope?.parent) return false;
    return matchChain(parent, parts.slice(0, -2), scope);
  }
  for (let node = el.parent; node && node !== scope?.parent; node = node.parent) {
    if (matchChain(node, parts.slice(0, -1), scope)) return true;
  }
  return false;
}

const fakeDocumentState: { activeElement: FakeElement | null } = { activeElement: null };

/** Builds the element tree of an HTML file (tags, attributes, text); comments and scripts skipped. */
export function parseHtml(html: string): FakeElement {
  const root = new FakeElement("#document");
  const stack: FakeElement[] = [root];
  const cleaned = html.replace(/<!--[\s\S]*?-->/g, "").replace(/<!DOCTYPE[^>]*>/i, "");
  const tagRe =
    /<\/?([a-zA-Z][\w-]*)((?:\s+[^\s=>/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>/g;
  let at = 0;
  for (const match of cleaned.matchAll(tagRe)) {
    const index = match.index ?? 0;
    const text = cleaned.slice(at, index);
    at = index + match[0].length;
    const top = stack[stack.length - 1];
    if (text && top && top.tagName !== "SCRIPT" && top.tagName !== "STYLE") {
      const node = new FakeElement("#text");
      node.ownText = decodeEntities(text);
      top.appendChild(node);
    }
    const tag = (match[1] ?? "").toLowerCase();
    if (match[0].startsWith("</")) {
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i]?.tagName === tag.toUpperCase()) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const el = new FakeElement(tag);
    for (const attr of (match[2] ?? "").matchAll(
      /([^\s=>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g,
    )) {
      const name = (attr[1] ?? "").toLowerCase();
      const value = decodeEntities(attr[2] ?? attr[3] ?? attr[4] ?? "");
      el.setAttribute(name, value);
    }
    el.type = el.getAttribute("type") ?? (tag === "button" ? "submit" : "");
    el.value = el.getAttribute("value") ?? "";
    el.checked = el.hasAttribute("checked");
    el.disabled = el.hasAttribute("disabled");
    el.placeholder = el.getAttribute("placeholder") ?? "";
    top?.appendChild(el);
    if (!VOID_TAGS.has(tag) && match[3] !== "/") stack.push(el);
  }
  return root;
}

function decodeEntities(text: string): string {
  return text
    .replace(/&mdash;/g, "—")
    .replace(/&ndash;/g, "–")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&hellip;/g, "…")
    .replace(/&times;/g, "×");
}

export interface FakeSettingsPage {
  root: FakeElement;
  byId(id: string): FakeElement;
  /** Element whose first matching selector is `selector`, or a thrown error. */
  one(selector: string): FakeElement;
  windowListeners: Map<string, (() => void)[]>;
}

/**
 * Installs `document`, `window` and `requestAnimationFrame` on `globalThis` for the Settings
 * page, built from the real `settings.html`, with `bridge` as `window.aichanSettings`.
 * Returns a handle on the page and a function that removes the globals again.
 */
export function installFakeSettingsDom(
  repoRoot: string,
  bridge: unknown,
): { page: FakeSettingsPage; uninstall(): void } {
  const html = readFileSync(join(repoRoot, "src/renderer/settings.html"), "utf8");
  const root = parseHtml(html);
  const htmlEl = root.querySelector("html") ?? root;
  const body = root.querySelector("body") ?? root;
  fakeDocumentState.activeElement = null;
  const windowListeners = new Map<string, (() => void)[]>();
  const g = globalThis as Record<string, unknown>;
  const saved = {
    document: g["document"],
    window: g["window"],
    requestAnimationFrame: g["requestAnimationFrame"],
  };
  const document = {
    getElementById: (id: string) => root.querySelector(`#${id}`),
    querySelector: (sel: string) => root.querySelector(sel),
    querySelectorAll: (sel: string) => root.querySelectorAll(sel),
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
    createTextNode: (text: string) => {
      const node = new FakeElement("#text");
      node.ownText = text;
      return node;
    },
    get activeElement() {
      return fakeDocumentState.activeElement;
    },
    body,
    documentElement: Object.assign(htmlEl, { scrollHeight: 0 }),
  };
  const window = {
    aichanSettings: bridge,
    setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
    clearTimeout: (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle),
    addEventListener: (type: string, fn: () => void) => {
      const list = windowListeners.get(type) ?? [];
      list.push(fn);
      windowListeners.set(type, list);
    },
    removeEventListener: () => undefined,
    innerHeight: 800,
    scrollY: 0,
  };
  g["document"] = document;
  g["window"] = window;
  g["requestAnimationFrame"] = (fn: () => void) => setTimeout(fn, 0);
  const byId = (id: string): FakeElement => {
    const found = root.querySelector(`#${id}`);
    if (!found) throw new Error(`settings.html has no element with id "${id}"`);
    return found;
  };
  const one = (selector: string): FakeElement => {
    const found = root.querySelector(selector);
    if (!found) throw new Error(`settings.html has no element matching "${selector}"`);
    return found;
  };
  return {
    page: { root, byId, one, windowListeners },
    uninstall: () => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) Reflect.deleteProperty(g, key);
        else g[key] = value;
      }
    },
  };
}
