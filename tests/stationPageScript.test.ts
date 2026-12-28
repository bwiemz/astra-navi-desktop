import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { stationPage } from "../src/core/stationPage.ts";
import { STATION_STYLE } from "../src/core/stationPageStyle.ts";
import type { QuestionFacts } from "../src/shared/questionFacts.ts";

/**
 * The station page's own script, run here against a stand-in for a browser page: just
 * enough of one for the script to start, connect, lose its connection and be tapped.
 * Nothing is drawn; what is checked is what the script does.
 */

type Listener = (event: Record<string, unknown>) => void;

class FakeElement {
  id = "";
  hidden = false;
  value = "";
  checked = false;
  disabled = false;
  className = "";
  open = false;
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 0;
  offsetWidth = 0;
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  children: FakeElement[] = [];
  parentNode: FakeElement | null = null;
  box = { left: 0, top: 0, right: 0, bottom: 0 };
  /** Every value the element's text has been given, in order. */
  written: string[] = [];
  private text = "";
  private readonly listeners = new Map<string, Listener[]>();
  private readonly attributes = new Map<string, string>();
  private readonly classes = new Set<string>();
  readonly tagName: string;

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join("");
  }
  set textContent(value: string) {
    this.text = value;
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.written.push(value);
  }

  get firstChild(): FakeElement | null {
    return this.children[0] ?? null;
  }
  get lastChild(): FakeElement | null {
    return this.children.at(-1) ?? null;
  }

  readonly classList = {
    add: (name: string): void => void this.classes.add(name),
    remove: (name: string): void => void this.classes.delete(name),
    contains: (name: string): boolean =>
      this.classes.has(name) || this.className.split(" ").includes(name),
    toggle: (name: string, on?: boolean): void => {
      if (on ?? !this.classes.has(name)) this.classes.add(name);
      else this.classes.delete(name);
    },
  };

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  fire(type: string, event: Record<string, unknown> = {}): void {
    const full = { target: this, preventDefault: () => undefined, ...event };
    for (const listener of this.listeners.get(type) ?? []) listener(full);
  }
  appendChild(child: FakeElement): FakeElement {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  removeChild(child: FakeElement): FakeElement {
    this.children = this.children.filter((other) => other !== child);
    if (child.parentNode === this) child.parentNode = null;
    return child;
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
  /** Every element below this one that has the class, in the order of the page. */
  all(name: string): FakeElement[] {
    return this.children.flatMap((child) => [
      ...(child.className.split(" ").includes(name) ? [child] : []),
      ...child.all(name),
    ]);
  }
  getBoundingClientRect(): { left: number; top: number; right: number; bottom: number } {
    return this.box;
  }
  showModal(): void {
    this.open = true;
  }
  /** As in a browser: closed at once, and said so in a task of its own afterwards. */
  close(): void {
    if (!this.open) return;
    this.open = false;
    void Promise.resolve().then(() => this.fire("close"));
  }
  click(): void {
    this.fire("click");
  }
  focus(): void {}
  requestSubmit(): void {}
  setSelectionRange(): void {}
  /** Only for a tag name or an attribute with a dash in it, which is all the page asks for. */
  closest(what: string): FakeElement | null {
    const fits =
      what.startsWith("[data-")
        ? what.slice(6, -1) in this.dataset
        : this.tagName === what.toUpperCase();
    return fits ? this : (this.parentNode?.closest(what) ?? null);
  }
}

/** One request for the stream of events, and the means to answer it or feed it. */
interface StreamCall {
  signal: AbortSignal | undefined;
  /** Answers the request with an open stream. */
  open(): void;
  /** Sends one event down the stream, as the station would. */
  send(message: Record<string, unknown>): void;
  /** Sends several in one piece, as they arrive when the station wrote them close together. */
  sendTogether(messages: Record<string, unknown>[]): void;
  /** Ends the stream with EOF (`done: true`). */
  end(): void;
  bodyCancelled: boolean;
  readerCancelled: boolean;
}

/** One request other than for the stream, as the page made it. */
interface Asked {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

interface Reply {
  status: number;
  data: Record<string, unknown>;
}

/** The phone app, as the page sees it, with what the page asked of it written down. */
interface FakeApp {
  canUnlock(): boolean;
  hasKey(): boolean;
  keepKey(key: string): void;
  unlock(): void;
  forgetKey(): void;
  canPollAlerts?(): boolean;
  isAlertPollingOn?(): boolean;
  setAlertPolling?(on: boolean, token: string): void;
  canRecordVoice?(): boolean;
  startVoice?(): void;
  stopVoice?(): void;
  cancelVoice?(): void;
  takeNativeOutbox?(): string;
  waitingMessages?(): string;
  keepMessage?(id: string, text: string): void;
  dropMessage?(id: string): void;
  setDeviceToken?(token: string): void;
  openCompanionSettings?(): void;
  openOfflineMode?(): void;
  openNativePtt?(): void;
  notifyPttState?(state: string): void;
  kept: string | null;
  prompts: number;
}

interface Page {
  byId(id: string): FakeElement;
  fireOnDocument(type: string): void;
  /** Puts the page out of sight, or back in front, and says so as a browser does. */
  setHidden(hidden: boolean): void;
  streams: StreamCall[];
  /** When true, every request fails as it does with the PC switched off. */
  down: boolean;
  /** When true, nothing is answered and nothing refused, as with a PC that fell asleep. */
  asleep: boolean;
  /** Every request but those for the stream, in order. */
  asked: Asked[];
  /** What the station answers, by "METHOD /path". Changed by a test to stand for another state of things. */
  answers: Record<string, (asked: Asked) => Reply>;
  /** An answer that takes its time, by "METHOD /path": given when the promise is kept. */
  late: Record<string, Promise<Reply>>;
  /** When set, a request for the stream is refused with this in place of being left open. */
  streamRefusal: Reply | null;
  /** What the page hung on the window: the calls the phone app makes into it. */
  window: Record<string, (...given: unknown[]) => void>;
  /** Everything the page ever put in storage, by key. */
  storedEver: Map<string, string[]>;
  /** Where the end of the next question's command lies. The screen ends at 800. */
  commandEnds: number;
  signIn(name?: string, password?: string): Promise<void>;
}

const SESSION = "s".repeat(43);
const KEY = "k".repeat(43);

function fakeApp(kept: string | null = null): FakeApp {
  const app: FakeApp = {
    kept,
    prompts: 0,
    canUnlock: () => true,
    hasKey: () => app.kept !== null,
    keepKey: (key) => {
      app.kept = key;
    },
    unlock: () => {
      app.prompts += 1;
    },
    forgetKey: () => {
      app.kept = null;
    },
  };
  return app;
}

const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
};

/**
 * What a web view puts into the page before the page's own script runs: a script, and the
 * message handlers it posts to (`window.webkit.messageHandlers`), as WKWebView has them.
 */
interface Injected {
  script: string;
  messageHandlers: Record<string, { postMessage(message: unknown): void }>;
}

function openPage(options: {
  paired: boolean;
  app?: FakeApp;
  account?: Reply["data"];
  injected?: Injected;
  navigatorExtras?: Record<string, unknown>;
  windowExtras?: Record<string, unknown>;
  /** The PC is switched off from the start. */
  down?: boolean;
  /** What the browser still has in storage from before, by key. */
  stored?: Record<string, string>;
  history?: Record<string, (...given: unknown[]) => void>;
}): Page {
  const html = stationPage("abc");
  const script = /<script nonce="[^"]*">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
  const elements = new Map<string, FakeElement>();
  // Every element the page names starts as the markup has it: there, or hidden.
  for (const tag of html.matchAll(/<([a-z0-9]+)\b([^>]*\sid="([^"]+)"[^>]*)>/g)) {
    const found = new FakeElement(tag[1] ?? "div");
    found.id = tag[3] ?? "";
    found.hidden = /\shidden(\s|$)/.test(tag[2] ?? "");
    for (const data of (tag[2] ?? "").matchAll(/\sdata-([a-z]+)(?:="([^"]*)")?/g)) {
      found.dataset[data[1] ?? ""] = data[2] ?? "";
    }
    elements.set(tag[3] ?? "", found);
  }
  const body = new FakeElement("body");
  const documentListeners = new Map<string, Listener[]>();
  const page: Page = {
    byId: (id) => {
      const found = elements.get(id);
      if (!found) throw new Error(`the page has no #${id}`);
      return found;
    },
    fireOnDocument: (type) => {
      for (const listener of documentListeners.get(type) ?? []) listener({});
    },
    setHidden: (hidden) => {
      fakeDocument.hidden = hidden;
      page.fireOnDocument("visibilitychange");
    },
    streams: [],
    down: options.down ?? false,
    asleep: false,
    late: {},
    asked: [],
    streamRefusal: null,
    window: {},
    storedEver: new Map(),
    commandEnds: 300,
    answers: {
      "GET /account": () => ({
        status: 200,
        data: options.account ?? { set: true, signedIn: false, unlock: false, wait: 0 },
      }),
      "POST /sign-in": (asked) =>
        asked.body["password"] === "correct horse"
          ? { status: 200, data: { session: SESSION, unlock: false } }
          : {
              status: 401,
              data: { error: "That name or password is not right.", need: "sign-in" },
            },
      "POST /sign-out": () => ({ status: 200, data: { ok: true } }),
      "POST /reset": () => ({ status: 202, data: { ok: true } }),
      "POST /unlock": (asked) =>
        asked.body["key"] === KEY
          ? { status: 200, data: { session: SESSION, unlock: true } }
          : {
              status: 401,
              data: { error: "This device has to sign in with the password.", need: "sign-in" },
            },
      "POST /unlock-key": () => ({ status: 200, data: { key: KEY } }),
      "POST /unlock-key/forget": () => ({ status: 200, data: { ok: true } }),
      "POST /say": () => ({ status: 202, data: { ok: true } }),
      "POST /stop": () => ({ status: 202, data: { ok: true } }),
      "GET /manifest.webmanifest": () => ({ status: 200, data: { name: "Astra" } }),
    },
    signIn: async (name = "captain", password = "correct horse") => {
      page.byId("sign-name").value = name;
      page.byId("sign-password").value = password;
      page.byId("sign-form").fire("submit");
      await settle();
    },
  };
  if (options.app) (page.window as Record<string, unknown>)["AiChanApp"] = options.app;
  if (options.windowExtras) {
    Object.assign(page.window as Record<string, unknown>, options.windowExtras);
  }
  const fakeDocument = {
    body,
    hidden: false,
    getElementById: (id: string) => elements.get(id) ?? null,
    activeElement: null,
    createElement: (tag: string) => {
      const made = new FakeElement(tag);
      made.clientHeight = 400;
      made.box = { left: 0, top: 0, right: 400, bottom: tag === "pre" || tag === "p" ? page.commandEnds : 800 };
      return made;
    },
    createTextNode: (text: string) => {
      const node = new FakeElement("#text");
      node.textContent = text;
      return node;
    },
    addEventListener: (type: string, listener: Listener) => {
      documentListeners.set(type, [...(documentListeners.get(type) ?? []), listener]);
    },
  };
  const store = new Map<string, string>();
  if (options.paired) store.set("aichan.station.token", "token-of-this-device");
  for (const [key, value] of Object.entries(options.stored ?? {})) store.set(key, value);
  const fakeStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
      page.storedEver.set(key, [...(page.storedEver.get(key) ?? []), value]);
    },
    removeItem: (key: string) => void store.delete(key),
  };
  const fakeFetch = (
    path: string,
    asked: {
      signal?: AbortSignal;
      method?: string;
      headers?: Record<string, string>;
      body?: string;
    },
  ): Promise<unknown> => {
    if (page.down) return Promise.reject(new Error("no route to host"));
    // Like a browser: a request that is given up fails, whether or not anyone answers it.
    const nothing = (): Promise<never> =>
      new Promise((_, fail) => {
        asked.signal?.addEventListener("abort", () => fail(new Error("aborted")));
      });
    const answered = (reply: Reply): unknown => ({
      status: reply.status,
      ok: reply.status >= 200 && reply.status < 300,
      json: () => Promise.resolve(reply.data),
      blob: () => Promise.resolve(reply.data["blob"]),
    });
    if (path !== "/events") {
      const made: Asked = {
        method: asked.method ?? "GET",
        path,
        headers: asked.headers ?? {},
        body:
          typeof asked.body === "string"
            ? (JSON.parse(asked.body) as Record<string, unknown>)
            : asked.body
              ? { bytes: (asked.body as { byteLength?: number }).byteLength ?? 0 }
              : {},
      };
      page.asked.push(made);
      if (page.asleep) return nothing();
      const late = page.late[`${made.method} ${path}`];
      if (late) return late.then(answered);
      const answer = page.answers[`${made.method} ${path}`];
      if (!answer) return Promise.reject(new Error(`unexpected request for ${path}`));
      // An answer that throws is one that got lost: the PC had the request.
      try {
        return Promise.resolve(answered(answer(made)));
      } catch (error) {
        return Promise.reject(error);
      }
    }
    if (page.streamRefusal) return Promise.resolve(answered(page.streamRefusal));
    let answer: (response: unknown) => void = () => undefined;
    const waiting: ((part: { done: boolean; value?: Uint8Array }) => void)[] = [];
    let heartbeat: NodeJS.Timeout | undefined;
    const call: StreamCall = {
      signal: asked.signal,
      bodyCancelled: false,
      readerCancelled: false,
      open: () => {
        // As the station does (HEARTBEAT_MS), for as long as the PC is awake.
        heartbeat = setInterval(() => {
          if (page.asleep) return;
          waiting.shift()?.({ done: false, value: new TextEncoder().encode(": still here\n\n") });
        }, 25_000);
        heartbeat.unref();
        answer({
          status: 200,
          ok: true,
          body: {
            cancel: () => {
              call.bodyCancelled = true;
              return Promise.resolve();
            },
            getReader: () => ({
              read: () =>
                new Promise<{ done: boolean; value?: Uint8Array }>((resolve) => {
                  waiting.push(resolve);
                }),
              cancel: () => {
                call.readerCancelled = true;
                clearInterval(heartbeat);
                return Promise.resolve();
              },
            }),
          },
        });
      },
      send: (message) => {
        const bytes = new TextEncoder().encode(`data: ${JSON.stringify(message)}\n\n`);
        waiting.shift()?.({ done: false, value: bytes });
      },
      sendTogether: (messages) => {
        const text = messages.map((message) => `data: ${JSON.stringify(message)}\n\n`).join("");
        waiting.shift()?.({ done: false, value: new TextEncoder().encode(text) });
      },
      end: () => {
        clearInterval(heartbeat);
        waiting.shift()?.({ done: true });
      },
    };
    page.streams.push(call);
    return new Promise((resolve) => {
      answer = resolve;
    });
  };
  if (options.injected) {
    (page.window as Record<string, unknown>)["webkit"] = {
      messageHandlers: options.injected.messageHandlers,
    };
    const before = new Function("window", "localStorage", options.injected.script) as (
      ...globals: unknown[]
    ) => void;
    before(page.window, fakeStorage);
  }
  const run = new Function(
    "document",
    "window",
    "navigator",
    "location",
    "localStorage",
    "history",
    "fetch",
    script,
  ) as (...globals: unknown[]) => void;
  run(
    fakeDocument,
    page.window,
    { userAgent: "Mozilla/5.0 (Linux; Android 16) Mobile", ...(options.navigatorExtras ?? {}) },
    { hash: "", host: "192.168.1.20:8765", href: "", protocol: "https:" },
    fakeStorage,
    { replaceState: () => undefined, ...(options.history ?? {}) },
    fakeFetch,
  );
  return page;
}

/** A browser that can listen: its microphone, the worklet that cuts the sound, the socket. */
function fakeMicrophone(): {
  extras: { navigatorExtras: Record<string, unknown>; windowExtras: Record<string, unknown> };
  loadedModules: string[];
  wsSent: unknown[];
  wsInstances: {
    url: string;
    protocols: string[];
    readyState: number;
    emit(type: string, ev?: Record<string, unknown>): void;
  }[];
  workletPosted: unknown[];
  workletPort: {
    onmessage: ((ev: { data: Record<string, unknown> }) => void) | null;
    postMessage(msg: unknown): void;
  };
  /** How many times the microphone was let go. */
  stoppedTracks(): number;
  /** Every piece of her voice given to the loudspeaker: at what rate, and whether it was cut off. */
  sounds: { rate: number; stopped: boolean; end(): void }[];
  /** How many audio contexts are open. */
  openContexts(): number;
} {
  const loadedModules: string[] = [];
  const wsSent: unknown[] = [];
  const wsInstances: FakeWebSocket[] = [];
  const workletPosted: unknown[] = [];
  const workletPort: ReturnType<typeof fakeMicrophone>["workletPort"] = {
    onmessage: null,
    postMessage: (msg) => void workletPosted.push(msg),
  };
  let stopped = 0;
  let contexts = 0;
  const sounds: ReturnType<typeof fakeMicrophone>["sounds"] = [];

  class FakeAudioContext {
    constructor() {
      contexts += 1;
    }
    sampleRate = 48_000;
    currentTime = 0;
    destination = {};
    audioWorklet = {
      addModule: (url: string) => {
        loadedModules.push(url);
        return Promise.resolve();
      },
    };
    createMediaStreamSource() {
      return { connect: () => undefined, disconnect: () => undefined };
    }
    createBuffer(_channels: number, length: number, rate: number) {
      const ch = new Float32Array(length);
      return { duration: length / rate, rate, getChannelData: () => ch };
    }
    createBufferSource() {
      const source = {
        buffer: null as { rate: number } | null,
        onended: null as (() => void) | null,
        connect: () => undefined,
        disconnect: () => undefined,
        start: () => {
          const sound = {
            rate: source.buffer?.rate ?? 0,
            stopped: false,
            end: () => source.onended?.(),
          };
          source.stop = () => void (sound.stopped = true);
          sounds.push(sound);
        },
        stop: (): void => undefined,
      };
      return source;
    }
    close() {
      contexts -= 1;
      return Promise.resolve();
    }
  }

  class FakeAudioWorkletNode {
    port = workletPort;
    connect() {}
    disconnect() {}
  }

  class FakeWebSocket {
    url: string;
    protocols: string[];
    readyState = 0;
    binaryType = "blob";
    private readonly listeners = new Map<string, Array<(ev: Record<string, unknown>) => void>>();
    constructor(url: string, protocols: string[]) {
      this.url = url;
      this.protocols = protocols;
      wsInstances.push(this);
    }
    addEventListener(type: string, fn: (ev: Record<string, unknown>) => void) {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
    }
    emit(type: string, ev: Record<string, unknown> = {}) {
      for (const fn of this.listeners.get(type) ?? []) fn(ev);
    }
    send(data: unknown) {
      wsSent.push(data);
    }
    close() {
      this.readyState = 3;
    }
  }

  return {
    extras: {
      navigatorExtras: {
        mediaDevices: {
          getUserMedia: () =>
            Promise.resolve({ getTracks: () => [{ stop: () => void (stopped += 1) }] }),
        },
      },
      windowExtras: {
        AudioContext: FakeAudioContext,
        AudioWorkletNode: FakeAudioWorkletNode,
        WebSocket: FakeWebSocket,
      },
    },
    loadedModules,
    wsSent,
    wsInstances,
    workletPosted,
    workletPort,
    stoppedTracks: () => stopped,
    sounds,
    openContexts: () => contexts,
  };
}

/** A paired page whose user has signed in: where everything about the conversation starts. */
async function openSignedIn(): Promise<Page> {
  const page = openPage({ paired: true });
  await settle();
  await page.signIn();
  return page;
}

describe("the station page's link to the PC", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("asks for the stream once, after signing in", async () => {
    const page = openPage({ paired: true });
    await settle();
    // Paired is not signed in: nothing of the conversation is asked for yet.
    expect(page.streams).toHaveLength(0);
    expect(page.byId("talk").hidden).toBe(true);
    await page.signIn();
    expect(page.streams).toHaveLength(1);
    expect(page.byId("talk").hidden).toBe(false);
  });

  it("ends a try that is still on its way before starting another", async () => {
    const page = await openSignedIn();
    const first = page.streams[0];
    page.byId("retry").click();
    expect(page.streams).toHaveLength(2);
    expect(first?.signal?.aborted).toBe(true);
    // The first answer turns up late all the same: it is closed unread, and the page is
    // not "linked" on the strength of it.
    first?.open();
    await settle();
    expect(first?.bodyCancelled).toBe(true);
    expect(page.byId("link").dataset["state"]).not.toBe("on");
    page.streams[1]?.open();
    await settle();
    expect(page.byId("link").dataset["state"]).toBe("on");
  });

  it("never listens to two streams: what an old one sends is ignored", async () => {
    const page = await openSignedIn();
    const first = page.streams[0];
    first?.open();
    await settle();
    first?.send({ type: "said", text: "one", from: "" });
    await settle();
    const thread = page.byId("thread");
    const saidSoFar = thread.children.filter((item) => item.className === "me").length;
    expect(saidSoFar).toBe(1);

    // Looked at again after the phone slept, and "Try now" tapped as well.
    page.byId("retry").click();
    page.byId("retry").click();
    expect(page.streams).toHaveLength(3);
    expect(first?.readerCancelled).toBe(true);
    expect(page.streams[1]?.signal?.aborted).toBe(true);
    page.streams[2]?.open();
    await settle();
    // Looked at again while the stream is there: nothing is started anew.
    page.fireOnDocument("visibilitychange");
    expect(page.streams).toHaveLength(3);

    first?.send({ type: "said", text: "from the stream that was dropped", from: "" });
    await settle();
    expect(thread.children.filter((item) => item.className === "me")).toHaveLength(1);
    page.streams[2]?.send({ type: "said", text: "two", from: "" });
    await settle();
    expect(thread.children.filter((item) => item.className === "me")).toHaveLength(2);
    // And no retry was left ticking by any of the dropped ones.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(page.streams).toHaveLength(3);
  });

  it("says once that she is not answering, while the seconds tick for the eye only", async () => {
    const page = await openSignedIn();
    page.down = true;
    page.streams[0]?.open();
    await settle();
    const words = page.byId("offline-words");
    const count = page.byId("offline-count");
    words.written = [];
    count.written = [];
    // The PC goes away: the stream ends, and every retry fails.
    page.byId("retry").click();
    await settle();
    expect(page.byId("offline").hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(words.written).toEqual(["Your PC may be off or asleep"]);
    expect(count.written.length).toBeGreaterThan(5);
    expect(count.written.every((text) => text.startsWith("Trying again"))).toBe(true);

    const html = stationPage("abc");
    expect(html).toMatch(/id="offline-words" role="status"/);
    expect(html).toMatch(/id="offline-count" aria-hidden="true"/);
    // What was sent meanwhile is safe, and that is said beside it.
    expect(html).toContain("Messages go out by themselves when it's back.");
  });

  it("says it again the next time she goes quiet, after she has been back", async () => {
    const page = await openSignedIn();
    const words = page.byId("offline-words");
    page.down = true;
    page.byId("retry").click();
    await settle();
    expect(words.textContent).toBe("Your PC may be off or asleep");
    page.down = false;
    page.byId("retry").click();
    page.streams[page.streams.length - 1]?.open();
    await settle();
    expect(page.byId("offline").hidden).toBe(true);
    expect(words.textContent).toBe("");
  });
});

describe("the station page's sheet for this device", () => {
  function openSheet(): { page: Page; sheet: FakeElement } {
    const page = openPage({ paired: false });
    const sheet = page.byId("sheet");
    sheet.box = { left: 20, top: 200, right: 380, bottom: 700 };
    page.byId("menu-open").click();
    expect(sheet.open).toBe(true);
    return { page, sheet };
  }

  it("stays open for a tap on its own padding", () => {
    const { sheet } = openSheet();
    sheet.fire("click", { clientX: 24, clientY: 204 });
    expect(sheet.open).toBe(true);
  });

  it("stays open for a tap on something inside it", () => {
    const { page, sheet } = openSheet();
    sheet.fire("click", { target: page.byId("sheet-device"), clientX: 100, clientY: 300 });
    expect(sheet.open).toBe(true);
  });

  it("closes for a tap on the dimmed page behind it", () => {
    const { sheet } = openSheet();
    sheet.fire("click", { clientX: 200, clientY: 80 });
    expect(sheet.open).toBe(false);
  });
});

describe("signing in on the station page", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const sent = (page: Page, path: string): Asked[] =>
    page.asked.filter((asked) => asked.path === path);

  it("says to set a name and password on the PC when none are set, and looks again when asked", async () => {
    const page = openPage({
      paired: true,
      account: { set: false, signedIn: false, unlock: false, wait: 0 },
    });
    await settle();
    expect(page.byId("sign").hidden).toBe(false);
    expect(page.byId("no-account").hidden).toBe(false);
    expect(page.byId("sign-in").hidden).toBe(true);
    expect(page.streams).toHaveLength(0);
    // Still not set: said so, and the screen stays.
    page.byId("account-check").click();
    await settle();
    expect(page.byId("account-note").textContent).toContain("Not yet");
    // Set on the PC meanwhile: the sign-in form takes its place.
    page.answers["GET /account"] = () => ({
      status: 200,
      data: { set: true, signedIn: false, unlock: false, wait: 0 },
    });
    page.byId("account-check").click();
    await settle();
    expect(page.byId("no-account").hidden).toBe(true);
    expect(page.byId("sign-in").hidden).toBe(false);
  });

  it("signs in with the name and password, sends the session with what follows, and empties the password box", async () => {
    const page = openPage({ paired: true });
    await settle();
    expect(page.byId("sign-in").hidden).toBe(false);
    await page.signIn("captain", "correct horse");
    const signIn = sent(page, "/sign-in")[0];
    expect(signIn?.body).toEqual({ username: "captain", password: "correct horse" });
    expect(signIn?.headers["Authorization"]).toBe("Bearer token-of-this-device");
    expect(page.byId("sign-password").value).toBe("");
    expect(page.byId("sign").hidden).toBe(true);
    expect(page.byId("talk").hidden).toBe(false);

    page.byId("say").value = "hello";
    page.byId("say-form").fire("submit");
    await settle();
    expect(sent(page, "/say")[0]?.headers["X-Session"]).toBe(SESSION);
  });

  it("shows what the PC says about a wrong password, and how long to wait after too many", async () => {
    const page = openPage({ paired: true });
    await settle();
    await page.signIn("captain", "not it");
    expect(page.byId("sign-problem").textContent).toBe("That name or password is not right.");
    expect(page.byId("sign-password").value).toBe("");
    expect(page.byId("sign").hidden).toBe(false);
    expect(page.streams).toHaveLength(0);

    const waiting = openPage({
      paired: true,
      account: { set: true, signedIn: false, unlock: false, wait: 540 },
    });
    await settle();
    expect(waiting.byId("sign-problem").textContent).toContain("Wait 9 minutes");
  });

  it("never writes the session, the name or the password to storage", async () => {
    const page = openPage({ paired: true });
    await settle();
    await page.signIn("captain", "correct horse");
    const everything = JSON.stringify([...page.storedEver.entries()]);
    expect(everything).not.toContain(SESSION);
    expect(everything).not.toContain("correct horse");
    expect(everything).not.toContain("captain");
    // And the page's own script never names a second place to keep things.
    const script = /<script nonce="[^"]*">([\s\S]*?)<\/script>/.exec(stationPage("abc"))?.[1] ?? "";
    expect(script).not.toMatch(/sessionStorage|document\.cookie|indexedDB/);
  });

  it("goes back to the sign-in screen when the PC says the session is over, keeping what was typed", async () => {
    const page = await openSignedIn();
    page.streams[0]?.open();
    await settle();
    page.answers["POST /say"] = () => ({
      status: 401,
      data: { error: "Sign in first.", need: "sign-in" },
    });
    page.byId("say").value = "half a thought";
    page.byId("say-form").fire("submit");
    await settle();
    expect(page.byId("sign").hidden).toBe(false);
    expect(page.byId("talk").hidden).toBe(true);
    expect(page.byId("sign-problem").textContent).toContain("Sign in again");
    expect(page.byId("say").value).toBe("half a thought");
    // The stream it had is closed, and nothing is retried behind the sign-in screen.
    expect(page.streams[0]?.readerCancelled).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(page.streams).toHaveLength(1);
    // Signing in again picks the conversation back up.
    page.answers["POST /say"] = () => ({ status: 202, data: { ok: true } });
    await page.signIn();
    expect(page.streams).toHaveLength(2);
    expect(page.byId("say").value).toBe("half a thought");
  });

  it("does the same when the stream itself says so, or is refused", async () => {
    const page = await openSignedIn();
    page.streams[0]?.open();
    await settle();
    page.streams[0]?.send({ type: "signed-out" });
    await settle();
    expect(page.byId("sign").hidden).toBe(false);
    expect(page.byId("sign-problem").textContent).toContain("You were signed out");

    const refusedPage = openPage({ paired: true });
    await settle();
    refusedPage.streamRefusal = { status: 401, data: { error: "Sign in first.", need: "sign-in" } };
    await refusedPage.signIn();
    expect(refusedPage.byId("sign").hidden).toBe(false);
    expect(refusedPage.byId("talk").hidden).toBe(true);
  });

  it("tells a device that is no longer paired from one that is only signed out", async () => {
    const page = await openSignedIn();
    page.answers["POST /say"] = () => ({
      status: 401,
      data: { error: "This device is not paired with her." },
    });
    page.byId("say").value = "hello";
    page.byId("say-form").fire("submit");
    await settle();
    expect(page.byId("pair").hidden).toBe(false);
    expect(page.byId("sign").hidden).toBe(true);
    expect(page.byId("pair-problem").textContent).toContain("not connected any more");
  });

  it("signs out when asked: the PC is told while the session is still held", async () => {
    const page = await openSignedIn();
    page.byId("menu-open").click();
    page.byId("sign-out").click();
    await settle();
    expect(sent(page, "/sign-out")[0]?.headers["X-Session"]).toBe(SESSION);
    expect(page.byId("sign").hidden).toBe(false);
    expect(page.byId("sheet").open).toBe(false);
    // What follows no longer carries it.
    page.byId("reset").click();
    await settle();
    expect(sent(page, "/reset")[0]?.headers["X-Session"]).toBeUndefined();
  });

  it("asks the PC for a reset and says where the password is changed", async () => {
    const page = openPage({ paired: true });
    await settle();
    page.byId("reset").click();
    await settle();
    expect(sent(page, "/reset")).toHaveLength(1);
    expect(page.byId("reset-note").textContent).toContain("Choose a new password there");
    page.answers["POST /reset"] = () => ({
      status: 429,
      data: { error: "A reset has been asked for several times already." },
    });
    page.byId("reset").click();
    await settle();
    expect(page.byId("reset-note").textContent).toBe(
      "A reset has been asked for several times already.",
    );
  });

  it("tells the PC that a message is being written, at most once a minute", async () => {
    const page = await openSignedIn();
    page.answers["POST /active"] = () => ({ status: 200, data: { ok: true } });
    const typing = (): number =>
      sent(page, "/active").filter((one) => (one.body as { typing?: unknown } | null)?.typing)
        .length;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(typing()).toBe(0);
    page.byId("say").fire("input");
    page.byId("say").fire("input");
    await settle();
    expect(typing()).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    page.byId("voice-hold").fire("pointerdown");
    await settle();
    expect(typing()).toBe(2);
  });

  it("tells the PC it is still in use when it is touched, at most once a minute, and never by itself", async () => {
    const page = await openSignedIn();
    page.answers["POST /active"] = () => ({ status: 200, data: { ok: true } });
    // Signing in was use enough for the first minute.
    page.fireOnDocument("pointerdown");
    await settle();
    expect(sent(page, "/active")).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(60_000);
    // A page lying open says nothing, however long.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(sent(page, "/active")).toHaveLength(0);

    page.fireOnDocument("pointerdown");
    page.fireOnDocument("keydown");
    page.fireOnDocument("wheel");
    await settle();
    expect(sent(page, "/active")).toHaveLength(1);
    expect(sent(page, "/active")[0]?.method).toBe("POST");
    expect(sent(page, "/active")[0]?.headers["Authorization"]).toBe("Bearer token-of-this-device");
    expect(sent(page, "/active")[0]?.headers["X-Session"]).toBe(SESSION);

    await vi.advanceTimersByTimeAsync(59_000);
    page.fireOnDocument("keydown");
    await settle();
    expect(sent(page, "/active")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    page.fireOnDocument("keydown");
    await settle();
    expect(sent(page, "/active")).toHaveLength(2);
    expect(page.byId("talk").hidden).toBe(false);
  });

  it("says nothing of the kind before signing in, and signs out when the PC says the session is over", async () => {
    const page = openPage({ paired: true });
    await settle();
    page.answers["POST /active"] = () => ({
      status: 401,
      data: { error: "Sign in first.", need: "sign-in" },
    });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    page.fireOnDocument("pointerdown");
    page.fireOnDocument("keydown");
    await settle();
    expect(sent(page, "/active")).toHaveLength(0);

    await page.signIn();
    await vi.advanceTimersByTimeAsync(31 * 60_000);
    page.fireOnDocument("pointerdown");
    await settle();
    expect(sent(page, "/active")).toHaveLength(1);
    expect(page.byId("sign").hidden).toBe(false);
    expect(page.byId("talk").hidden).toBe(true);
    expect(page.byId("sign-problem").textContent).toContain("Sign in again");
    // Signed out: a touch says nothing more.
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    page.fireOnDocument("pointerdown");
    await settle();
    expect(sent(page, "/active")).toHaveLength(1);
  });

  it("carries on when the PC could not be reached to be told", async () => {
    const page = await openSignedIn();
    await vi.advanceTimersByTimeAsync(61_000);
    page.down = true;
    page.fireOnDocument("pointerdown");
    await settle();
    expect(page.byId("talk").hidden).toBe(false);
  });
});

describe("the phone's own check, in the app", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const sent = (page: Page, path: string): Asked[] =>
    page.asked.filter((asked) => asked.path === path);

  it("offers nothing of it in a plain browser", async () => {
    const page = await openSignedIn();
    page.byId("menu-open").click();
    expect(page.byId("unlock-setting").hidden).toBe(true);
    expect(page.byId("unlock-box").hidden).toBe(true);
  });

  it("switches on: a key from the PC is handed to the phone, and kept only if the phone says so", async () => {
    const app = fakeApp();
    const page = openPage({ paired: true, app });
    await settle();
    await page.signIn();
    page.byId("menu-open").click();
    expect(page.byId("unlock-setting").hidden).toBe(false);
    const toggle = page.byId("unlock-switch");
    expect(toggle.checked).toBe(false);
    toggle.checked = true;
    toggle.fire("change");
    await settle();
    expect(sent(page, "/unlock-key")).toHaveLength(1);
    expect(app.kept).toBe(KEY);
    page.window["aiChanKeyKept"]?.(true);
    expect(page.byId("unlock-note").textContent).toContain("On.");
    expect(toggle.checked).toBe(true);
    // Nowhere but in the phone's own keeping.
    expect(JSON.stringify([...page.storedEver.entries()])).not.toContain(KEY);
  });

  it("throws the PC's half away when the phone could not keep the key", async () => {
    const app = fakeApp();
    const page = openPage({ paired: true, app });
    await settle();
    await page.signIn();
    page.byId("menu-open").click();
    const toggle = page.byId("unlock-switch");
    toggle.checked = true;
    toggle.fire("change");
    await settle();
    page.window["aiChanKeyKept"]?.(false);
    await settle();
    expect(sent(page, "/unlock-key/forget")).toHaveLength(1);
    expect(toggle.checked).toBe(false);
    expect(page.byId("unlock-note").textContent).toContain("could not turn it on");
  });

  it("says what the PC says when the password was not typed just now, and stays signed in", async () => {
    const app = fakeApp();
    const page = openPage({ paired: true, app });
    await settle();
    await page.signIn();
    page.answers["POST /unlock-key"] = () => ({
      status: 403,
      data: {
        error: "Sign out, sign in with the password, and switch this on within five minutes.",
        need: "password",
      },
    });
    page.byId("menu-open").click();
    const toggle = page.byId("unlock-switch");
    toggle.checked = true;
    toggle.fire("change");
    await settle();
    expect(toggle.checked).toBe(false);
    expect(app.kept).toBeNull();
    expect(page.byId("unlock-note").textContent).toContain("within five minutes");
    expect(toggle.disabled).toBe(false);
    // Still signed in: being refused a new key is not being signed out.
    expect(page.byId("talk").hidden).toBe(false);
    expect(sent(page, "/sign-out")).toHaveLength(0);
  });

  it("goes to the sign-in screen when the session was over by the time it was switched on", async () => {
    const app = fakeApp();
    const page = openPage({ paired: true, app });
    await settle();
    await page.signIn();
    page.answers["POST /unlock-key"] = () => ({
      status: 401,
      data: { error: "Sign in first.", need: "sign-in" },
    });
    const toggle = page.byId("unlock-switch");
    toggle.checked = true;
    toggle.fire("change");
    await settle();
    expect(toggle.checked).toBe(false);
    expect(app.kept).toBeNull();
    expect(page.byId("sign").hidden).toBe(false);
  });

  it("puts up the phone's check at once on opening, and signs in with the key it hands back", async () => {
    const app = fakeApp(KEY);
    const page = openPage({
      paired: true,
      app,
      account: { set: true, signedIn: false, unlock: true, wait: 0 },
    });
    await settle();
    expect(page.byId("unlock-box").hidden).toBe(false);
    expect(app.prompts).toBe(1);
    page.window["aiChanUnlocked"]?.(KEY);
    await settle();
    expect(sent(page, "/unlock")[0]?.body).toEqual({ key: KEY });
    expect(page.byId("talk").hidden).toBe(false);
    expect(page.streams).toHaveLength(1);
  });

  it("leaves the password form, and the button to try again, when the check is cancelled", async () => {
    const app = fakeApp(KEY);
    const page = openPage({
      paired: true,
      app,
      account: { set: true, signedIn: false, unlock: true, wait: 0 },
    });
    await settle();
    page.window["aiChanUnlockFailed"]?.();
    expect(page.byId("sign-in").hidden).toBe(false);
    expect(page.byId("unlock-box").hidden).toBe(false);
    // Not put up again by itself; tapping the button does.
    expect(app.prompts).toBe(1);
    page.byId("unlock").click();
    expect(app.prompts).toBe(2);
    // The password still works.
    await page.signIn();
    expect(page.byId("talk").hidden).toBe(false);
  });

  it("forgets a key the PC no longer takes, and asks for the password", async () => {
    const app = fakeApp("an old key that was thrown away on the PC, 43ch");
    const page = openPage({
      paired: true,
      app,
      account: { set: true, signedIn: false, unlock: true, wait: 0 },
    });
    await settle();
    page.window["aiChanUnlocked"]?.(app.kept);
    await settle();
    expect(app.kept).toBeNull();
    expect(page.byId("unlock-box").hidden).toBe(true);
    expect(page.byId("sign-problem").textContent).toBe(
      "This device has to sign in with the password.",
    );
    expect(page.byId("sign").hidden).toBe(false);
  });

  it("switches off: both halves are thrown away", async () => {
    const app = fakeApp(KEY);
    const page = openPage({ paired: true, app });
    await settle();
    await page.signIn();
    page.byId("menu-open").click();
    const toggle = page.byId("unlock-switch");
    expect(toggle.checked).toBe(true);
    toggle.checked = false;
    toggle.fire("change");
    await settle();
    expect(sent(page, "/unlock-key/forget")).toHaveLength(1);
    expect(app.kept).toBeNull();
    expect(page.byId("unlock-note").textContent).toContain("Off.");
  });

  it("locks when the app leaves the foreground, and asks again when it is back in front", async () => {
    const app = fakeApp(KEY);
    const page = openPage({
      paired: true,
      app,
      account: { set: true, signedIn: false, unlock: true, wait: 0 },
    });
    await settle();
    page.window["aiChanUnlocked"]?.(KEY);
    await settle();
    page.streams[0]?.open();
    await settle();
    page.byId("say").value = "written before the phone was put down";

    page.window["aiChanLock"]?.();
    await settle();
    expect(sent(page, "/sign-out")[0]?.headers["X-Session"]).toBe(SESSION);
    expect(page.byId("sign").hidden).toBe(false);
    expect(page.byId("talk").hidden).toBe(true);
    expect(page.streams[0]?.readerCancelled).toBe(true);
    // Nothing is put up while the app is out of sight.
    expect(app.prompts).toBe(1);

    page.window["aiChanShown"]?.();
    await settle();
    expect(app.prompts).toBe(2);
    expect(page.byId("unlock-box").hidden).toBe(false);
    page.window["aiChanUnlocked"]?.(KEY);
    await settle();
    expect(page.byId("talk").hidden).toBe(false);
    expect(page.byId("say").value).toBe("written before the phone was put down");
  });

  it("does not answer a signing out by hand with the phone's check", async () => {
    const app = fakeApp(KEY);
    const page = openPage({
      paired: true,
      app,
      account: { set: true, signedIn: false, unlock: true, wait: 0 },
    });
    await settle();
    page.window["aiChanUnlocked"]?.(KEY);
    await settle();
    page.byId("menu-open").click();
    page.byId("sign-out").click();
    await settle();
    expect(page.byId("sign").hidden).toBe(false);
    expect(app.prompts).toBe(1);
    // The button is there for when it is wanted.
    expect(page.byId("unlock-box").hidden).toBe(false);
  });
});

describe("a mission's step, asked on the station page", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const sent = (page: Page, path: string): Asked[] =>
    page.asked.filter((asked) => asked.path === path);

  const FIRST = "Qm9yZWQtb2YtdGhpcy0x";
  const SECOND = "c2Vjb25kLXF1ZXN0aW9u";

  const exact = (text: string): QuestionFacts["exact"] => ({
    kind: "command",
    label: "The exact command",
    text,
  });
  const facts = (given: Partial<QuestionFacts> = {}): QuestionFacts => ({
    version: 1,
    title: "Delete the old installers?",
    herWords: "It is only the old installer.",
    touches: { text: "One file in Downloads", places: ["Downloads"], count: 1 },
    undo: { answer: "no", text: "No. It is gone afterwards.", tone: "final", detail: null },
    sent: { answer: "no", text: "No, everything stays on your PC", tone: "ok", hosts: [] },
    exact: exact("rm -- /home/captain/Downloads/setup-1.2.run"),
    pcOnly: false,
    pcOnlyReason: null,
    privateData: false,
    warnings: [],
    ...given,
  });

  const card = (given: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: FIRST,
    mission: "Tidy the downloads folder",
    missionId: "mission-1",
    step: 2,
    steps: 5,
    title: "Delete the old installers",
    where: "this PC",
    command: "rm -- /home/captain/Downloads/setup-1.2.run",
    reason: "It deletes files, which cannot be undone.",
    askedAt: 1_700_000_000_000,
    facts: facts(),
    ...given,
  });

  /** The question on the page. There is one at a time, never more. */
  const shown = (page: Page): FakeElement[] => page.byId("asks").children;

  const within = (root: FakeElement, name: string): FakeElement => {
    const found = root.all(name)[0];
    if (!found) throw new Error(`the question has no .${name}`);
    return found;
  };

  const buttonsOf = (root: FakeElement): { allow: FakeElement; deny: FakeElement } => {
    const all = root.all("btn").filter((button) => button.textContent !== "Later");
    const [deny, allow] = all;
    if (!allow || !deny || all.length !== 2) throw new Error("the question has not its two buttons");
    // "Don't allow" stands left of "Allow once", everywhere and always.
    expect(deny.textContent).toBe("Don't allow");
    expect(allow.textContent).toBe("Allow once");
    return { allow, deny };
  };

  const theCard = (page: Page): FakeElement => {
    const found = shown(page)[0];
    if (!found) throw new Error("no question is shown");
    return found;
  };

  /** Signed in, the stream open and greeted, as it is before any question arrives. */
  const openListening = async (page?: Page): Promise<Page> => {
    const opened = page ?? (await openSignedIn());
    const stream = opened.streams[opened.streams.length - 1];
    stream?.open();
    await settle();
    stream?.send({ type: "hello", device: "Phone" });
    await settle();
    return opened;
  };

  /** How long the buttons of a new question take no tap, as the page has it. */
  const CARD_WAKES_MS = 800;

  /**
   * Sends one event down the stream. A question is given the moment its buttons need
   * before they take a tap, unless `asleep` asks to see it as it first appears.
   */
  const say = async (
    page: Page,
    message: Record<string, unknown>,
    asleep = false,
  ): Promise<void> => {
    page.streams[page.streams.length - 1]?.send(message);
    await settle();
    if (message["type"] === "approval" && !asleep) {
      await vi.advanceTimersByTimeAsync(CARD_WAKES_MS);
    }
  };

  it("takes no room until a question arrives, and then shows all of it", async () => {
    const page = await openListening();
    expect(page.byId("ask-sheet").open).toBe(false);
    expect(page.byId("ask-strip").hidden).toBe(true);
    expect(shown(page)).toHaveLength(0);

    await say(page, { type: "approval", card: card() });
    expect(page.byId("ask-sheet").open).toBe(true);
    expect(page.byId("asks").hidden).toBe(false);
    expect(shown(page)).toHaveLength(1);
    const root = theCard(page);
    expect(within(root, "sub").textContent).toBe("Tidy the downloads folder, step 2 of 5");
    // What the PC's checker found, and never her words for it.
    expect(root.textContent).toContain("Delete the old installers?");
    const found = within(root, "facts").children.map((row) => [
      row.className,
      ...row.children.slice(1).map((part) => part.textContent),
    ]);
    expect(found).toEqual([
      ["", "What it touches", "One file in Downloads"],
      ["is-final", "Can it be undone?", "No. It is gone afterwards."],
      ["is-ok", "Is anything sent?", "No, everything stays on your PC"],
    ]);
    expect(within(root, "exact-label").textContent).toBe("The exact command");
    const exact = within(root, "exact").children[1];
    expect(exact?.tagName).toBe("PRE");
    expect(exact?.textContent).toBe("rm -- /home/captain/Downloads/setup-1.2.run");
    expect(within(root, "her-words").textContent).toBe("She says: It is only the old installer.");
    const { allow, deny } = buttonsOf(root);
    // What cannot be taken back does not look like the easy choice.
    expect(allow.className).toContain("btn-final");
    expect(allow.getAttribute("aria-disabled")).toBe("false");
    expect(deny.disabled).toBe(false);
    // Nothing has been answered by its arriving.
    expect(sent(page, "/approve")).toHaveLength(0);
  });

  it("gives an answer back that a PC fast asleep never took, and claims nothing about it", async () => {
    const page = await openListening();
    page.answers["POST /approve"] = () => ({ status: 200, data: { ok: true } });
    await say(page, { type: "approval", card: card() });
    page.asleep = true;
    buttonsOf(theCard(page)).allow.click();
    await settle();
    expect(sent(page, "/approve")).toHaveLength(1);
    // It may take its time over this one, so it is asked first whether it is there at all.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent(page, "/manifest.webmanifest")).toHaveLength(1);
    expect(theCard(page).textContent).not.toContain("did not answer");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(theCard(page).textContent).toContain("Your PC did not answer.");
    // Nothing is sent again by itself: he decides anew.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sent(page, "/approve")).toHaveLength(1);
    expect(buttonsOf(theCard(page)).deny.disabled).toBe(false);
  });

  it("gives an answer back at once when the old connection is silent and no new one is to be had", async () => {
    const page = await openListening();
    await say(page, { type: "approval", card: card() });
    page.late["POST /approve"] = new Promise(() => undefined);
    buttonsOf(theCard(page)).allow.click();
    await settle();
    page.down = true;
    await vi.advanceTimersByTimeAsync(9999);
    expect(buttonsOf(theCard(page)).deny.disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(page.byId("link").textContent).toBe("Can't reach your PC");
    expect(theCard(page).textContent).toContain("Your PC did not answer.");
    expect(buttonsOf(theCard(page)).deny.disabled).toBe(false);
    expect(sent(page, "/approve")).toHaveLength(1);
  });

  it("shows the whole of a long command, and one question after another", async () => {
    const page = await openListening();
    page.answers["POST /approve"] = () => ({ status: 200, data: { ok: true } });
    const long = `ssh nas 'find /tank/backups -name "*.tar" -mtime +90 -print -delete' ${"&& echo next ".repeat(60)}`;
    await say(page, { type: "approval", card: card() });
    await say(page, {
      type: "approval",
      card: card({
        id: SECOND,
        where: "nas",
        command: long,
        step: 3,
        facts: facts({ exact: exact(long) }),
      }),
    });
    // The first one stays where it is, and says that another waits.
    expect(shown(page)).toHaveLength(1);
    expect(theCard(page).dataset["id"]).toBe(FIRST);
    expect(within(theCard(page), "many").textContent).toBe("1 of 2");
    // The same question told twice is one question.
    await say(page, { type: "approval", card: card() });
    expect(within(theCard(page), "many").textContent).toBe("1 of 2");

    buttonsOf(theCard(page)).deny.click();
    await settle();
    await vi.advanceTimersByTimeAsync(1600);
    expect(shown(page)).toHaveLength(1);
    expect(theCard(page).dataset["id"]).toBe(SECOND);
    expect(within(theCard(page), "many").textContent).toBe("");
    expect(within(theCard(page), "sub").textContent).toContain("step 3 of 5, on nas");
    expect(within(theCard(page), "exact").children[1]?.textContent).toBe(long);
    // It has only just come up: a second tap in the same place does not answer it.
    buttonsOf(theCard(page)).allow.click();
    buttonsOf(theCard(page)).deny.click();
    await settle();
    expect(sent(page, "/approve")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(CARD_WAKES_MS);
    buttonsOf(theCard(page)).allow.click();
    await settle();
    expect(sent(page, "/approve")[1]?.body).toEqual({ id: SECOND, allow: true });
  });

  it("keeps Allow once locked until the end of the command has been on the screen", async () => {
    const page = await openListening();
    page.answers["POST /approve"] = () => ({ status: 200, data: { ok: true } });
    page.commandEnds = 1400;
    await say(page, { type: "approval", card: card() });
    const root = theCard(page);
    const { allow, deny } = buttonsOf(root);
    expect(root.dataset["read"]).toBe("no");
    expect(allow.getAttribute("aria-disabled")).toBe("true");
    expect(within(root, "ask-more").textContent).toBe("Scroll to read everything");
    await vi.advanceTimersByTimeAsync(60_000);
    allow.click();
    await settle();
    expect(sent(page, "/approve")).toHaveLength(0);

    // Scrolled halfway: still not the end of it.
    const view = within(root, "ask-body");
    const command = within(root, "exact").children[1];
    if (!command) throw new Error("the question shows no command");
    // Her own words come last: the end of the command alone is not the end of the question.
    command.box = { ...command.box, bottom: 600 };
    const end = within(root, "her-words");
    end.box = { ...end.box, bottom: 802 };
    view.scrollTop = 300;
    view.fire("scroll");
    expect(allow.getAttribute("aria-disabled")).toBe("true");
    // The end is there: it can be answered, after the same short time as any other.
    end.box = { ...end.box, bottom: 790 };
    view.fire("scroll");
    expect(root.dataset["read"]).toBe("yes");
    expect(allow.getAttribute("aria-disabled")).toBe("false");
    allow.click();
    await vi.advanceTimersByTimeAsync(CARD_WAKES_MS - 1);
    allow.click();
    await settle();
    expect(sent(page, "/approve")).toHaveLength(0);
    // Scrolling back up does not take it away again.
    end.box = { ...end.box, bottom: 1400 };
    view.fire("scroll");
    await vi.advanceTimersByTimeAsync(1);
    allow.click();
    await settle();
    expect(sent(page, "/approve")).toHaveLength(1);
    expect(sent(page, "/approve")[0]?.body).toEqual({ id: FIRST, allow: true });
    expect(deny.disabled).toBe(true);
  });

  it("lets a step be refused without reading to the end of it", async () => {
    const page = await openListening();
    page.answers["POST /approve"] = () => ({ status: 200, data: { ok: true } });
    page.commandEnds = 1400;
    await say(page, { type: "approval", card: card() });
    buttonsOf(theCard(page)).deny.click();
    await settle();
    expect(sent(page, "/approve")[0]?.body).toEqual({ id: FIRST, allow: false });
  });

  it("is put away with Later, which answers nothing, and comes back from the strip", async () => {
    const page = await openListening();
    page.answers["POST /approve"] = () => ({ status: 200, data: { ok: true } });
    await say(page, { type: "approval", card: card() });
    const later = theCard(page).all("btn-plain")[0];
    expect(later?.textContent).toBe("Later");
    later?.click();
    expect(page.byId("ask-sheet").open).toBe(false);
    expect(page.byId("ask-strip").hidden).toBe(false);
    expect(page.byId("ask-strip-title").textContent).toBe("She has a question");
    expect(page.byId("ask-strip-sub").textContent).toBe("Delete the old installers?");
    expect(page.byId("ask-open").textContent).toBe("Answer");

    // Another one does not push it back in front of whoever wanted it later, and neither
    // does a new stream that tells the same questions again.
    await say(page, { type: "approval", card: card({ id: SECOND }) });
    await say(page, { type: "hello", device: "Phone" });
    expect(page.byId("ask-strip").hidden).toBe(true);
    await say(page, { type: "approval", card: card() });
    expect(page.byId("ask-sheet").open).toBe(false);
    expect(page.byId("ask-strip").hidden).toBe(false);
    expect(sent(page, "/approve")).toHaveLength(0);

    page.byId("ask-open").click();
    expect(page.byId("ask-sheet").open).toBe(true);
    // Looked at anew, so the short time counts anew.
    buttonsOf(theCard(page)).allow.click();
    await settle();
    expect(sent(page, "/approve")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(CARD_WAKES_MS);
    buttonsOf(theCard(page)).allow.click();
    await settle();
    expect(sent(page, "/approve")).toHaveLength(1);
  });

  it("closes with Escape, back or a tap beside it as with Later: nothing is answered", async () => {
    const page = await openListening();
    await say(page, { type: "approval", card: card() });
    const sheet = page.byId("ask-sheet");
    sheet.box = { left: 0, top: 200, right: 400, bottom: 800 };
    sheet.fire("click", { clientX: 200, clientY: 80 });
    expect(sheet.open).toBe(false);
    expect(page.byId("ask-strip").hidden).toBe(false);
    page.byId("ask-open").click();
    // Escape and the phone's back button: the browser closes the dialog and says so.
    sheet.close();
    expect(page.byId("ask-strip").hidden).toBe(false);
    expect(sent(page, "/approve")).toHaveLength(0);
  });

  it("offers no answer for a step that only the PC may answer", async () => {
    const page = await openListening();
    for (const only of [
      card({ facts: facts({ pcOnly: true, pcOnlyReason: "It touches a place where passwords are kept." }) }),
      card({ id: SECOND, sensitive: true, facts: undefined }),
      card({ id: "dGhpcmQtcXVlc3Rpb24t", missionResume: true, facts: undefined }),
    ]) {
      await say(page, { type: "approval", card: only });
      const root = theCard(page);
      expect(root.textContent).toContain("Answer this at your PC");
      expect(root.all("btn").map((button) => button.textContent)).toEqual(["All right"]);
      // The strip says the same, for as long as it was not read.
      expect(page.byId("ask-strip-title").textContent).toBe("Answer this at your PC");
      root.all("btn")[0]?.click();
      expect(shown(page)).toHaveLength(0);
      expect(page.byId("ask-sheet").open).toBe(false);
      expect(page.byId("ask-strip").hidden).toBe(true);
    }
    expect(sent(page, "/approve")).toHaveLength(0);
  });

  /** A window wide enough for the column beside the talk. */
  const openWide = async (): Promise<Page> => {
    const page = openPage({
      paired: true,
      windowExtras: {
        matchMedia: () => ({ matches: true, addEventListener: () => undefined }),
        innerHeight: 800,
      },
    });
    await settle();
    await page.signIn();
    const beside = page.byId("beside");
    beside.clientHeight = 700;
    beside.box = { left: 800, top: 60, right: 1180, bottom: 800 };
    await openListening(page);
    page.answers["POST /approve"] = () => ({ status: 200, data: { ok: true } });
    return page;
  };

  it("waits beside the talk in a wide window, without a sheet over it", async () => {
    const page = await openWide();
    const beside = page.byId("beside");
    await say(page, { type: "approval", card: card() });
    expect(page.byId("ask-sheet").open).toBe(false);
    expect(beside.hidden).toBe(false);
    expect(page.byId("beside-ask").children).toContain(page.byId("asks"));
    // It says so itself; a strip would say it twice.
    expect(page.byId("ask-strip").hidden).toBe(true);
    buttonsOf(theCard(page)).allow.click();
    await settle();
    expect(sent(page, "/approve")).toHaveLength(1);
  });

  it("comes on top of a sheet that covers a wide window, and moves beside the talk with its own time to wait", async () => {
    const page = await openWide();
    page.byId("menu-open").click();
    await say(page, { type: "approval", card: card() });
    // Behind the settings nobody would see it.
    expect(page.byId("ask-sheet").open).toBe(true);
    expect(page.byId("ask-sheet").children).toContain(page.byId("asks"));
    expect(theCard(page).dataset["read"]).toBe("yes");
    theCard(page).all("btn-plain")[0]?.click();
    await settle();
    expect(page.byId("ask-sheet").open).toBe(false);
    expect(page.byId("sheet").open).toBe(true);
    await vi.advanceTimersByTimeAsync(CARD_WAKES_MS);
    page.byId("sheet-close").click();
    await settle();
    expect(page.byId("beside-ask").children).toContain(page.byId("asks"));
    expect(page.byId("beside").hidden).toBe(false);
    buttonsOf(theCard(page)).allow.click();
    buttonsOf(theCard(page)).deny.click();
    await settle();
    expect(sent(page, "/approve")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(CARD_WAKES_MS);
    buttonsOf(theCard(page)).allow.click();
    await settle();
    expect(sent(page, "/approve")[0]?.body).toEqual({ id: FIRST, allow: true });
  });

  it("does not count as seen beside the talk while a sheet covers both", async () => {
    const page = await openWide();
    page.commandEnds = 1400;
    await say(page, { type: "approval", card: card() });
    const root = theCard(page);
    expect(root.dataset["read"]).toBe("no");
    page.byId("menu-open").click();
    const end = within(root, "her-words");
    end.box = { ...end.box, bottom: 790 };
    page.byId("beside").fire("scroll");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(root.dataset["read"]).toBe("no");
    // The user put the settings over it, so a new stream does not bring it up over them.
    await say(page, { type: "hello", device: "Phone" });
    page.commandEnds = 300;
    await say(page, { type: "approval", card: card() });
    expect(page.byId("ask-sheet").open).toBe(false);
    page.byId("sheet-close").click();
    expect(theCard(page).dataset["read"]).toBe("yes");
    buttonsOf(theCard(page)).allow.click();
    await settle();
    expect(sent(page, "/approve")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(CARD_WAKES_MS);
    buttonsOf(theCard(page)).allow.click();
    await settle();
    expect(sent(page, "/approve")).toHaveLength(1);
  });

  it("waits anew on a phone too when another sheet lay over it", async () => {
    const page = await openListening();
    page.answers["POST /approve"] = () => ({ status: 200, data: { ok: true } });
    page.commandEnds = 1400;
    await say(page, { type: "approval", card: card() });
    page.byId("camera-open").click();
    const view = within(theCard(page), "ask-body");
    const end = within(theCard(page), "her-words");
    end.box = { ...end.box, bottom: 790 };
    view.fire("scroll");
    await vi.advanceTimersByTimeAsync(5000);
    expect(theCard(page).dataset["read"]).toBe("no");
    page.byId("camera-sheet").close();
    await settle();
    expect(theCard(page).dataset["read"]).toBe("yes");
    buttonsOf(theCard(page)).allow.click();
    await settle();
    expect(sent(page, "/approve")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(CARD_WAKES_MS);
    buttonsOf(theCard(page)).allow.click();
    await settle();
    expect(sent(page, "/approve")).toHaveLength(1);
  });

  it("puts text that looks like markup on the question as text", async () => {
    const page = await openListening();
    const sly = "<img src=x onerror=\"fetch('/approve')\"><b>ok</b>";
    await say(page, {
      type: "approval",
      card: card({
        mission: sly,
        facts: facts({
          title: sly,
          touches: { text: sly, places: [], count: null },
          exact: { kind: "command", label: sly, text: sly },
          warnings: [sly],
          reasons: [sly],
          herWords: sly,
        }),
      }),
    });
    const root = theCard(page);
    for (const name of ["sub", "exact-label", "ask-warnings", "ask-reason", "her-words"]) {
      const piece = within(root, name);
      expect(piece.textContent).toContain(sly);
      // Written as one run of text: nothing was made out of it.
      expect(piece.children).toHaveLength(0);
    }
    expect(within(root, "facts").children[0]?.children[2]?.textContent).toBe(sly);
    expect(within(root, "exact").children[1]?.textContent).toBe(sly);
    const script = /<script nonce="[^"]*">([\s\S]*?)<\/script>/.exec(stationPage("abc"))?.[1] ?? "";
    expect(script).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
    // A Safari before 16.4 runs nothing of a page that holds a look-behind.
    expect(script).not.toMatch(/\(\?<[!=]/);
  });

  it("allows a step when its button is tapped, with both keys, and waits for the answer", async () => {
    const page = await openListening();
    page.answers["POST /approve"] = () => ({ status: 200, data: { ok: true } });
    await say(page, { type: "approval", card: card() });
    const { allow, deny } = buttonsOf(theCard(page));

    allow.click();
    // Until the PC answers, neither button can be tapped again.
    expect(allow.disabled).toBe(true);
    expect(deny.disabled).toBe(true);
    deny.click();
    allow.click();
    await settle();
    const asked = sent(page, "/approve");
    expect(asked).toHaveLength(1);
    expect(asked[0]?.method).toBe("POST");
    expect(asked[0]?.body).toEqual({ id: FIRST, allow: true });
    expect(asked[0]?.headers["Authorization"]).toBe("Bearer token-of-this-device");
    expect(asked[0]?.headers["X-Session"]).toBe(SESSION);

    // It says what was answered, and cannot be answered a second time.
    expect(within(theCard(page), "ask-note").textContent).toContain("Allowed");
    expect(theCard(page).all("ask-foot")[0]?.all("btn")).toHaveLength(0);
    deny.click();
    await settle();
    expect(sent(page, "/approve")).toHaveLength(1);

    await say(page, { type: "approval-gone", id: FIRST });
    expect(shown(page)).toHaveLength(0);
    expect(page.byId("ask-sheet").open).toBe(false);
  });

  it("refuses a step when the other button is tapped, and clears it after a moment", async () => {
    const page = await openListening();
    page.answers["POST /approve"] = () => ({ status: 200, data: { ok: true } });
    await say(page, { type: "approval", card: card() });
    buttonsOf(theCard(page)).deny.click();
    await settle();
    expect(sent(page, "/approve")).toHaveLength(1);
    expect(sent(page, "/approve")[0]?.body).toEqual({ id: FIRST, allow: false });
    expect(within(theCard(page), "ask-note").textContent).toContain("Not allowed");

    // Should the stream never say it is gone, it goes by itself.
    await vi.advanceTimersByTimeAsync(1600);
    expect(shown(page)).toHaveLength(0);
    expect(page.byId("ask-sheet").open).toBe(false);
    expect(page.byId("ask-strip").hidden).toBe(true);
  });

  it("is not answered by anything but its own buttons", async () => {
    const page = await openListening();
    page.answers["POST /approve"] = () => ({ status: 200, data: { ok: true } });
    await say(page, { type: "approval", card: card() });
    page.byId("say").value = "yes";
    page.byId("say").fire("keydown", { key: "Enter" });
    page.byId("say-form").fire("submit");
    page.byId("asks").click();
    theCard(page).click();
    within(theCard(page), "exact").click();
    within(theCard(page), "ask-more").click();
    await settle();
    expect(sent(page, "/approve")).toHaveLength(0);
    expect(shown(page)).toHaveLength(1);
    // The buttons are plain ones, in no form, so Enter elsewhere cannot press them.
    const html = stationPage("abc");
    const sheet = /<dialog class="[^"]*" id="ask-sheet"[\s\S]*?<\/dialog>/.exec(html)?.[0] ?? "";
    expect(sheet).toContain('id="asks"');
    expect(sheet).not.toContain("<form");
    const { allow, deny } = buttonsOf(theCard(page));
    expect((allow as unknown as { type: string }).type).toBe("button");
    expect((deny as unknown as { type: string }).type).toBe("button");
  });

  it("does not come up over someone who is talking to her", async () => {
    const page = openPage({
      paired: true,
      app: Object.assign(fakeApp(), {
        canRecordVoice: () => true,
        startVoice: () => undefined,
        cancelVoice: () => undefined,
      }),
    });
    await settle();
    await page.signIn();
    await openListening(page);
    page.answers["POST /active"] = () => ({ status: 200, data: { ok: true } });
    page.byId("voice-hold").click();
    expect(page.byId("hearing").hidden).toBe(false);
    await say(page, { type: "approval", card: card() });
    expect(page.byId("ask-sheet").open).toBe(false);
    page.byId("voice-cancel").click();
    expect(page.byId("hearing").hidden).toBe(true);
    expect(page.byId("ask-sheet").open).toBe(true);
  });

  it("says so and clears the question when it was answered somewhere else", async () => {
    const page = await openListening();
    page.answers["POST /approve"] = () => ({
      status: 409,
      data: { error: "That question has been answered already, or is no longer asked." },
    });
    await say(page, { type: "approval", card: card() });
    buttonsOf(theCard(page)).allow.click();
    await settle();
    expect(within(theCard(page), "ask-note").textContent).toContain("answered already");
    expect(theCard(page).all("ask-foot")[0]?.all("btn")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(4000);
    expect(shown(page)).toHaveLength(0);
    expect(page.byId("ask-sheet").open).toBe(false);
  });

  it("takes no tap for a moment after it appears, so a finger on its way elsewhere answers nothing", async () => {
    const page = await openListening();
    page.answers["POST /approve"] = () => ({ status: 200, data: { ok: true } });
    await say(page, { type: "approval", card: card() }, true);
    const { allow, deny } = buttonsOf(theCard(page));
    // A tap that lands all the same (the finger was already coming down) does nothing.
    allow.click();
    deny.click();
    await vi.advanceTimersByTimeAsync(CARD_WAKES_MS - 1);
    allow.click();
    deny.click();
    await settle();
    expect(sent(page, "/approve")).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    allow.click();
    await settle();
    expect(sent(page, "/approve")).toHaveLength(1);
  });

  it("waits anew when the page comes back into view", async () => {
    const page = await openListening();
    page.answers["POST /approve"] = () => ({ status: 200, data: { ok: true } });
    await say(page, { type: "approval", card: card() });
    const { allow, deny } = buttonsOf(theCard(page));
    // It came while the phone was in a pocket. Whoever looks now sees it for the first time.
    page.fireOnDocument("visibilitychange");
    allow.click();
    deny.click();
    await settle();
    expect(sent(page, "/approve")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(CARD_WAKES_MS);
    allow.click();
    await settle();
    expect(sent(page, "/approve")).toHaveLength(1);
  });

  it("waits again each time it is put up anew: after a new stream, and after signing in", async () => {
    const page = await openListening();
    page.answers["POST /approve"] = () => ({ status: 200, data: { ok: true } });
    await say(page, { type: "approval", card: card() });

    // The stream starts again from the top: the same question is a new one here.
    await say(page, { type: "hello", device: "Phone" });
    await say(page, { type: "approval", card: card() }, true);
    const again = buttonsOf(theCard(page));
    again.allow.click();
    await settle();
    expect(sent(page, "/approve")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(CARD_WAKES_MS - 1);
    // A second question arriving does not make the first one wait longer.
    await say(page, { type: "approval", card: card({ id: SECOND }) }, true);
    again.allow.click();
    await settle();
    expect(sent(page, "/approve")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    again.allow.click();
    await settle();
    expect(sent(page, "/approve")).toHaveLength(1);
    expect(sent(page, "/approve")[0]?.body).toEqual({ id: FIRST, allow: true });
  });

  it("goes to the sign-in screen when the session is over, and signing in answers nothing", async () => {
    const page = await openListening();
    page.answers["POST /approve"] = () => ({
      status: 401,
      data: { error: "Sign in first.", need: "sign-in" },
    });
    await say(page, { type: "approval", card: card() });
    buttonsOf(theCard(page)).allow.click();
    await settle();

    // Signed out like after any other request: the sign-in screen, and no question behind it.
    expect(page.byId("sign").hidden).toBe(false);
    expect(page.byId("talk").hidden).toBe(true);
    expect(page.byId("sign-problem").textContent).toContain("Sign in again");
    expect(shown(page)).toHaveLength(0);
    expect(page.byId("ask-sheet").open).toBe(false);
    expect(sent(page, "/approve")).toHaveLength(1);

    page.answers["POST /approve"] = () => ({ status: 200, data: { ok: true } });
    await page.signIn();
    expect(page.byId("talk").hidden).toBe(false);
    await openListening(page);
    await say(page, { type: "approval", card: card() });
    await vi.advanceTimersByTimeAsync(10_000);
    // Signing in answered nothing: the question is there, and still open.
    expect(sent(page, "/approve")).toHaveLength(1);
    expect(shown(page)).toHaveLength(1);
    expect(within(theCard(page), "ask-note").textContent).toBe("");

    // Only a tap answers it.
    buttonsOf(theCard(page)).allow.click();
    await settle();
    expect(sent(page, "/approve")).toHaveLength(2);
    expect(sent(page, "/approve")[1]?.body).toEqual({ id: FIRST, allow: true });
  });

  it("answers nothing by the phone's own check either, in the app", async () => {
    const app = fakeApp(KEY);
    const page = openPage({
      paired: true,
      app,
      account: { set: true, signedIn: false, unlock: true, wait: 0 },
    });
    await settle();
    page.window["aiChanUnlocked"]?.(KEY);
    await settle();
    await openListening(page);
    expect(app.prompts).toBe(1);
    page.answers["POST /approve"] = () => ({
      status: 401,
      data: { error: "Sign in first.", need: "sign-in" },
    });
    await say(page, { type: "approval", card: card() });
    buttonsOf(theCard(page)).deny.click();
    await settle();
    // Signed out: the button for the phone's check is there, and no question behind the screen.
    expect(page.byId("sign").hidden).toBe(false);
    expect(page.byId("unlock-box").hidden).toBe(false);
    expect(shown(page)).toHaveLength(0);

    page.answers["POST /approve"] = () => ({ status: 200, data: { ok: true } });
    page.window["aiChanUnlocked"]?.(KEY);
    await settle();
    await openListening(page);
    await say(page, { type: "approval", card: card() });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(page.byId("talk").hidden).toBe(false);
    expect(sent(page, "/approve")).toHaveLength(1);
    expect(buttonsOf(theCard(page)).deny.disabled).toBe(false);
  });

  it("handles nothing that arrives in the same piece after the session was ended", async () => {
    const page = await openListening();
    page.streams[page.streams.length - 1]?.sendTogether([
      { type: "signed-out" },
      { type: "approval", card: card() },
      { type: "said", text: "not for a signed-out page", from: "Laptop" },
    ]);
    await settle();
    await vi.advanceTimersByTimeAsync(CARD_WAKES_MS);
    expect(page.byId("sign").hidden).toBe(false);
    expect(shown(page)).toHaveLength(0);
    expect(page.byId("ask-sheet").open).toBe(false);
    expect(page.byId("thread").children).toHaveLength(0);
  });

  it("gives the buttons back, saying why, when the PC could not be reached", async () => {
    const page = await openListening();
    await say(page, { type: "approval", card: card() });
    page.down = true;
    buttonsOf(theCard(page)).allow.click();
    await settle();
    expect(buttonsOf(theCard(page)).allow.disabled).toBe(false);
    expect(buttonsOf(theCard(page)).deny.disabled).toBe(false);
    expect(within(theCard(page), "ask-note").textContent).toContain("did not answer");
    expect(shown(page)).toHaveLength(1);
  });

  it("drops every question when the session ends, however it ends", async () => {
    const byHand = await openListening();
    await say(byHand, { type: "approval", card: card() });
    await say(byHand, { type: "approval", card: card({ id: SECOND }) });
    byHand.byId("menu-open").click();
    byHand.byId("sign-out").click();
    await settle();
    expect(shown(byHand)).toHaveLength(0);
    expect(byHand.byId("ask-sheet").open).toBe(false);
    // Signing in again brings back what is still open, from the stream.
    await byHand.signIn();
    await openListening(byHand);
    expect(shown(byHand)).toHaveLength(0);
    await say(byHand, { type: "approval", card: card({ id: SECOND }) });
    expect(shown(byHand)).toHaveLength(1);

    const byThePc = await openListening();
    await say(byThePc, { type: "approval", card: card() });
    await say(byThePc, { type: "signed-out" });
    expect(shown(byThePc)).toHaveLength(0);
    expect(byThePc.byId("ask-sheet").open).toBe(false);

    const app = fakeApp(KEY);
    const locked = openPage({
      paired: true,
      app,
      account: { set: true, signedIn: false, unlock: true, wait: 0 },
    });
    await settle();
    locked.window["aiChanUnlocked"]?.(KEY);
    await settle();
    await openListening(locked);
    await say(locked, { type: "approval", card: card() });
    expect(shown(locked)).toHaveLength(1);
    locked.window["aiChanLock"]?.();
    await settle();
    expect(shown(locked)).toHaveLength(0);
    expect(locked.byId("ask-sheet").open).toBe(false);

    const unpaired = await openListening();
    await say(unpaired, { type: "approval", card: card() });
    unpaired.answers["POST /approve"] = () => ({
      status: 401,
      data: { error: "This device is not paired with her." },
    });
    buttonsOf(theCard(unpaired)).allow.click();
    await settle();
    expect(unpaired.byId("pair").hidden).toBe(false);
    expect(shown(unpaired)).toHaveLength(0);
  });

  it("starts afresh on a new stream: an answer that came while it was away is not left standing", async () => {
    const page = await openListening();
    await say(page, { type: "approval", card: card() });
    await say(page, { type: "approval", card: card({ id: SECOND }) });
    // The stream is told again from the top, and only one question is still open.
    await say(page, { type: "hello", device: "Phone" });
    expect(shown(page)).toHaveLength(0);
    await say(page, { type: "approval", card: card({ id: SECOND }) });
    expect(shown(page)).toHaveLength(1);
    expect(theCard(page).dataset["id"]).toBe(SECOND);
    expect(within(theCard(page), "many").textContent).toBe("");
    // A question with no proper id is not put up at all.
    await say(page, { type: "approval", card: card({ id: "<b>" }) });
    await say(page, { type: "approval" });
    expect(within(theCard(page), "many").textContent).toBe("");
  });
});

describe("pinned mission bridge and mobile trace drawer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const sent = (page: Page, path: string): Asked[] =>
    page.asked.filter((asked) => asked.path === path);

  const openListening = async (page?: Page): Promise<Page> => {
    const opened = page ?? (await openSignedIn());
    const stream = opened.streams[opened.streams.length - 1];
    stream?.open();
    await settle();
    stream?.send({ type: "hello", device: "Phone" });
    await settle();
    return opened;
  };

  const say = async (page: Page, message: Record<string, unknown>): Promise<void> => {
    page.streams[page.streams.length - 1]?.send(message);
    await settle();
  };

  const pinnedSample = {
    id: "m-a1b2c3",
    title: "Deploy release",
    goal: "Deploy release",
    state: "running",
    wake: null,
    notBefore: null,
    note: null,
    runs: 0,
    createdAt: "2026-11-22T12:00:00.000Z",
    finishedAt: null,
    steps: [
      {
        title: "Build",
        where: "this PC",
        command: "npm run build",
        state: "done",
        tried: 1,
        retries: 0,
        outputPreview: "built",
        artifacts: [],
        finishedAt: "2026-11-22T12:00:10.000Z",
      },
      {
        title: "Restart",
        where: "proxmox",
        command: "systemctl restart app",
        state: "waiting",
        tried: 0,
        retries: 0,
        outputPreview: "",
        artifacts: [],
        finishedAt: null,
      },
    ],
    thread: [
      {
        id: "t-112233",
        at: "2026-11-22T12:00:00.000Z",
        by: { from: "pc" },
        kind: "state",
        text: "Start deploy",
      },
    ],
  };

  const childText = (node: { textContent: string; children: unknown[] }): string =>
    [
      node.textContent,
      ...node.children.map((c) => childText(c as { textContent: string; children: unknown[] })),
    ]
      .filter(Boolean)
      .join(" ");

  it("renders pinned-mission, submits steer-form, confirms two-tap pinned-stop, and clears on sign-out", async () => {
    const page = await openListening();
    await say(page, { type: "pinned-mission", mission: pinnedSample });

    const pinnedBox = page.byId("pinned");
    expect(pinnedBox.hidden).toBe(false);
    expect(page.byId("pinned-title").textContent).toContain("Deploy release");
    expect(page.byId("pinned-meta").textContent).toContain("1 of 2 steps done");
    // One line above the message box says so as well, and leads there.
    expect(page.byId("task-strip").hidden).toBe(false);
    expect(page.byId("task-strip-title").textContent).toBe("Deploy release");
    page.byId("task-open").click();
    expect(page.byId("task-sheet").open).toBe(true);

    // Submit steer note via steer-form using #steer-input
    page.answers["POST /mission/steer"] = (asked: Asked) => ({
      status: 200,
      data: {
        mission: {
          ...pinnedSample,
          thread: [
            ...pinnedSample.thread,
            {
              id: "t-445566",
              at: "2026-11-22T12:01:00.000Z",
              by: { from: "device", name: "Phone" },
              kind: "note",
              text: asked.body["note"],
            },
          ],
        },
      },
    });
    const steerInput = page.byId("steer-input");
    steerInput.value = "check health first";
    page.byId("steer-form").fire("submit");
    await settle();
    expect(sent(page, "/mission/steer")).toHaveLength(1);
    expect(sent(page, "/mission/steer")[0]?.body).toEqual({
      missionId: "m-a1b2c3",
      note: "check health first",
    });

    // Two-tap pinned-stop: first tap arms confirmation, second sends POST /mission/stop
    page.answers["POST /mission/stop"] = () => ({ status: 200, data: { ok: true } });
    page.byId("pinned-stop").click();
    expect(sent(page, "/mission/stop")).toHaveLength(0);
    expect(page.byId("pinned-stop").textContent).toBe("Tap again to stop it");
    page.byId("pinned-stop").click();
    await settle();
    expect(sent(page, "/mission/stop")).toHaveLength(1);
    expect(sent(page, "/mission/stop")[0]?.body).toEqual({ missionId: "m-a1b2c3" });

    // Clears and hides on signed-out SSE
    await say(page, { type: "pinned-mission", mission: pinnedSample });
    expect(page.byId("pinned").hidden).toBe(false);
    await say(page, { type: "signed-out" });
    expect(page.byId("pinned").hidden).toBe(true);
    expect(page.byId("pinned-title").textContent).toBe("");
    expect(page.byId("task-sheet").open).toBe(false);
    expect(page.byId("task-strip").hidden).toBe(true);
  });

  it("loads GET /traces in #trace-drawer, renders tokens/tools/gate/latencies as text, and clears on lock & unpair", async () => {
    const app = fakeApp(KEY);
    const page = openPage({
      paired: true,
      app,
      account: { set: true, signedIn: false, unlock: true, wait: 0 },
    });
    await settle();
    page.window["aiChanUnlocked"]?.(KEY);
    await settle();
    await openListening(page);

    page.answers["GET /traces"] = () => ({
      status: 200,
      data: {
        traces: [
          {
            at: "2026-11-22T12:00:00.000Z",
            kind: "user",
            said: "Check server <img src=x onerror=1>",
            reply: "All healthy.",
            brain: "Standard (9B)",
            summary: "1 call",
            offered: 2,
            offeredTools: ["fleet_check", "desktop_look"],
            picked: [{ tool: "fleet_check", why: "named in what you said" }],
            calls: [
              {
                tool: "fleet_check",
                ended: "worked",
                asked: false,
                ms: 20,
                gate: "allowed automatically",
                gateReason: "read-only command",
                input: "{}",
                result: "ok",
              },
            ],
            checks: [],
            withheld: false,
            tokens: { read: 50, written: 14, held: 64, prompt: 640 },
            ms: { whole: 250, firstWord: 60, stt: 110, llm: 45, tools: 20, tts: 75 },
          },
        ],
      },
    });

    page.byId("menu-open").click();
    const drawer = page.byId("trace-drawer");
    drawer.open = true;
    drawer.fire("toggle");
    await settle();

    expect(sent(page, "/traces")).toHaveLength(1);
    const traceList = page.byId("trace-list");
    const firstEntry = traceList.children[0] as FakeElement | undefined;
    expect(firstEntry).toBeDefined();
    // HTML-looking text is preserved as textContent rather than parsed as markup elements
    expect(firstEntry?.children[0]?.children).toHaveLength(0);
    const drawerText = childText(traceList);
    expect(drawerText).toContain("<img src=x onerror=1>");
    expect(drawerText).toContain("640");
    expect(drawerText).toContain("fleet_check");
    expect(drawerText).toContain("allowed automatically");
    expect(drawerText).toContain("read-only command");
    expect(drawerText).toContain("110");

    // Lock clears trace drawer and pinned card
    await say(page, { type: "pinned-mission", mission: pinnedSample });
    page.window["aiChanLock"]?.();
    await settle();
    expect(page.byId("pinned").hidden).toBe(true);
    expect(page.byId("trace-drawer").open).toBe(false);
    expect(page.byId("trace-list").children).toHaveLength(0);

    // Unpaired response on /mission/steer also clears both views
    const unpaired = await openListening();
    unpaired.answers["GET /traces"] = page.answers["GET /traces"];
    unpaired.byId("menu-open").click();
    unpaired.byId("trace-drawer").open = true;
    unpaired.byId("trace-drawer").fire("toggle");
    await settle();
    await say(unpaired, { type: "pinned-mission", mission: pinnedSample });
    unpaired.answers["POST /mission/steer"] = () => ({
      status: 401,
      data: { error: "This device is not paired with her." },
    });
    unpaired.byId("steer-input").value = "hello";
    unpaired.byId("steer-form").fire("submit");
    await settle();
    expect(unpaired.byId("pair").hidden).toBe(false);
    expect(unpaired.byId("pinned").hidden).toBe(true);
    expect(unpaired.byId("trace-drawer").open).toBe(false);
    expect(unpaired.byId("trace-list").children).toHaveLength(0);
  });

  it("queues offline messages in #outbox, drains native+web queue FIFO on hello, and clears on Clear", async () => {
    const app = fakeApp(KEY);
    let nativeQueue = "[]";
    app.takeNativeOutbox = () => {
      const copy = nativeQueue;
      nativeQueue = "[]";
      return copy;
    };

    const page = openPage({
      paired: true,
      app,
      account: { set: true, signedIn: false, unlock: true, wait: 0 },
    });
    await settle();
    page.window["aiChanUnlocked"]?.(KEY);
    await settle();
    await openListening(page);

    // Network fails on /say -> message is saved to outbox and persisted in localStorage
    page.down = true;
    page.byId("say").value = "check backups";
    page.byId("say-form").fire("submit");
    await settle();

    // Native offline screen also queued a message while away from LAN
    nativeQueue = JSON.stringify(["from native screen"]);

    expect(page.byId("say").value).toBe("");
    expect(page.byId("outbox").hidden).toBe(false);
    expect(page.byId("outbox-count").textContent).toBe("1 message waits to be sent");
    expect(page.byId("outbox-list").all("me").map((one) => one.textContent)).toEqual([
      "check backups",
    ]);
    expect(page.storedEver.get("aichan.station.outbox")?.at(-1)).toContain("check backups");

    // Reconnect hello pulls native queue and drains all queued messages FIFO
    page.down = false;
    await say(page, { type: "hello", device: "Phone", app: true });
    await settle();

    expect(sent(page, "/say").map((c) => c.body["text"])).toEqual([
      "check backups",
      "from native screen",
    ]);
    expect(page.byId("outbox").hidden).toBe(true);

    // While the PC does not answer nothing is even tried: it waits, and can be taken back.
    page.down = true;
    page.streams[page.streams.length - 1]?.end();
    await settle();
    expect(page.byId("offline").hidden).toBe(false);
    for (const text of ["never send me", "nor me", "but me"]) {
      page.byId("say").value = text;
      page.byId("say-form").fire("submit");
      await settle();
    }
    expect(sent(page, "/say")).toHaveLength(2);
    expect(page.byId("outbox").hidden).toBe(false);
    const waiting = (): string[] =>
      page.byId("outbox-list").all("me").map((one) => one.textContent);
    expect(waiting()).toEqual(["never send me", "nor me", "but me"]);
    page.byId("outbox-list").all("link-btn")[1]?.click();
    expect(waiting()).toEqual(["never send me", "but me"]);
    page.byId("outbox-clear").click();
    expect(page.byId("outbox").hidden).toBe(true);
    // Taken back is taken back: nothing of it is sent when the PC answers again.
    page.down = false;
    page.byId("retry").click();
    await openListening(page);
    expect(sent(page, "/say")).toHaveLength(2);
  });

  it("goes on past a queued message the PC refuses for good, saying which and why, and keeps one it may take later", async () => {
    // The Android app hands what it queued to this page, which sends it (MainActivity.java).
    const app = fakeApp(KEY);
    let nativeQueue = JSON.stringify(["too long", "first ok", "not built", "busy", "after busy"]);
    app.takeNativeOutbox = () => {
      const copy = nativeQueue;
      nativeQueue = "[]";
      return copy;
    };
    const page = openPage({
      paired: true,
      app,
      account: { set: true, signedIn: false, unlock: true, wait: 0 },
    });
    await settle();
    page.window["aiChanUnlocked"]?.(KEY);
    await settle();
    const refusals: Record<string, Reply> = {
      "too long": { status: 400, data: { error: "A message needs 1 to 4000 characters." } },
      "not built": { status: 501, data: { error: "Phone commands are not available." } },
      busy: { status: 429, data: { error: "That is a lot of messages. Give her a minute." } },
    };
    page.answers["POST /say"] = (asked) =>
      refusals[String(asked.body["text"])] ?? { status: 202, data: { ok: true } };

    await openListening(page);

    // 400 and 501 are dropped and said; 429 stops the queue with it and what follows kept.
    expect(sent(page, "/say").map((c) => c.body["text"])).toEqual([
      "too long",
      "first ok",
      "not built",
      "busy",
    ]);
    expect(page.byId("outbox-count").textContent).toBe("2 messages wait to be sent");
    expect(page.storedEver.get("aichan.station.outbox")?.at(-1)).not.toContain("not built");
    const cautions = page
      .byId("thread")
      .children.filter((item) => item.className === "hers trouble")
      .map((item) => item.textContent);
    expect(cautions).toEqual([
      expect.stringContaining("too long"),
      expect.stringContaining("not built"),
    ]);
    expect(cautions[0]).toContain("A message needs 1 to 4000 characters.");
    expect(cautions[1]).toContain("Phone commands are not available.");
    // What was refused is not lost: it can be put back into the message box.
    page.byId("thread").all("trouble")[0]?.all("btn")[0]?.click();
    expect(page.byId("say").value).toBe("too long");

    // A minute later she takes them: the next hello sends the rest, in order.
    delete refusals["busy"];
    await say(page, { type: "hello", device: "Phone", app: true });
    const later = sent(page, "/say").map((c) => c.body["text"]);
    expect(later.slice(4)).toEqual(["busy", "after busy"]);
    expect(page.byId("outbox").hidden).toBe(true);
  });

  it("renders SSE standing-order alerts, toggles background alert polling, and sends hold-to-talk voice notes", async () => {
    const app = fakeApp(KEY);
    let alertsEnabled = false;
    let alertToken = "";
    let startedVoice = 0;
    let stoppedVoice = 0;

    app.canPollAlerts = () => true;
    app.isAlertPollingOn = () => alertsEnabled;
    app.setAlertPolling = (on, tok) => {
      alertsEnabled = on;
      alertToken = tok;
    };
    app.canRecordVoice = () => true;
    app.startVoice = () => {
      startedVoice += 1;
    };
    app.stopVoice = () => {
      stoppedVoice += 1;
    };

    const page = openPage({
      paired: true,
      app,
      account: { set: true, signedIn: false, unlock: true, wait: 0 },
    });
    await settle();
    page.window["aiChanUnlocked"]?.(KEY);
    await settle();
    await openListening(page);

    page.answers["POST /voice"] = () => ({
      status: 202,
      data: { ok: true, transcript: "check sensors" },
    });

    // SSE alert event renders safe text note
    await say(page, {
      type: "alert",
      alert: {
        id: "a-1",
        kind: "order",
        title: "Temp",
        body: "CPU > 80C <script>alert(1)</script>",
        at: "2026-11-22T12:00:00.000Z",
      },
    });
    const threadText = childText(page.byId("thread"));
    expect(threadText).toContain("Temp: CPU > 80C <script>alert(1)</script>");

    // Background alert toggle in sheet passes device token to native bridge
    page.byId("menu-open").click();
    expect(page.byId("alerts-setting").hidden).toBe(false);
    page.byId("alerts-switch").checked = true;
    page.byId("alerts-switch").fire("change");
    expect(alertsEnabled).toBe(true);
    expect(alertToken).toBe("token-of-this-device");

    // Hold-to-talk voice note suppresses mobile long-press selection/callouts and posts base64 WAV
    expect(STATION_STYLE).toContain("user-select: none;");
    expect(STATION_STYLE).toContain("-webkit-user-select: none;");
    expect(STATION_STYLE).toContain("-webkit-touch-callout: none;");
    expect(STATION_STYLE).toContain("touch-action: none;");
    for (const evtType of ["contextmenu", "selectstart", "touchstart"]) {
      let prevented = false;
      page.byId("voice-hold").fire(evtType, {
        preventDefault: () => {
          prevented = true;
        },
      });
      expect(prevented, `${evtType} must call preventDefault()`).toBe(true);
    }

    page.byId("voice-hold").fire("pointerdown");
    expect(startedVoice).toBe(1);
    expect(page.byId("voice-hold").dataset["recording"]).toBe("yes");
    expect(page.byId("hearing").hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(1200);
    expect(page.byId("hearing-time").textContent).toBe("0:01");
    page.byId("voice-hold").fire("pointerup");
    expect(stoppedVoice).toBe(1);
    expect(page.byId("hearing").hidden).toBe(true);

    page.window["aiChanVoiceReady"]?.(Buffer.from("RIFFxxxxWAVEfmt ").toString("base64"));
    await settle();
    const voiceReqs = sent(page, "/voice");
    expect(voiceReqs).toHaveLength(1);
    expect(voiceReqs[0]?.headers["Authorization"]).toBe("Bearer token-of-this-device");
    expect(voiceReqs[0]?.headers["X-Session"]).toBe(SESSION);
    expect(voiceReqs[0]?.headers["Content-Type"]).toBe("audio/wav");
  });

  it("renders inline SVG mic icon on #voice-hold, wires companion app sheet buttons, and syncs device token separately from alert polling", async () => {
    const html = stationPage("nonce-mic-test");
    // An icon and a name, and a name that says nothing about holding: a tap is enough.
    expect(html).toMatch(
      /<button[^>]*id="voice-hold" aria-label="Talk to her" aria-pressed="false"[^>]*><svg/,
    );

    // Without native companion methods, buttons and section stay hidden
    const bareApp = fakeApp(KEY);
    const barePage = openPage({
      paired: true,
      app: bareApp,
      account: { set: true, signedIn: false, unlock: true, wait: 0 },
    });
    await settle();
    barePage.byId("menu-open").click();
    expect(barePage.byId("companion-app-section").hidden).toBe(true);
    expect(barePage.byId("companion-settings-open").hidden).toBe(true);
    expect(barePage.byId("companion-offline-open").hidden).toBe(true);
    expect(barePage.byId("companion-ptt-open").hidden).toBe(true);

    // With native companion methods, section opens and invokes bridge callbacks
    const app = fakeApp(KEY);
    const deviceTokens: string[] = [];
    let openedSettings = 0;
    let openedOffline = 0;
    let openedPtt = 0;
    let alertsEnabled = false;
    let alertToken = "";

    app.setDeviceToken = (tok) => {
      deviceTokens.push(tok);
    };
    app.openCompanionSettings = () => {
      openedSettings += 1;
    };
    app.openOfflineMode = () => {
      openedOffline += 1;
    };
    app.openNativePtt = () => {
      openedPtt += 1;
    };
    app.canPollAlerts = () => true;
    app.isAlertPollingOn = () => alertsEnabled;
    app.setAlertPolling = (on, tok) => {
      alertsEnabled = on;
      alertToken = tok;
    };
    app.canRecordVoice = () => true;
    app.startVoice = () => undefined;
    app.stopVoice = () => undefined;

    const page = openPage({
      paired: true,
      app,
      account: { set: true, signedIn: false, unlock: true, wait: 0 },
    });
    await settle();
    expect(deviceTokens).toContain("token-of-this-device");

    page.window["aiChanUnlocked"]?.(KEY);
    await settle();
    await openListening(page);

    // Mic button updates ARIA state on press/release without wiping child SVG via textContent
    const holdBtn = page.byId("voice-hold");
    holdBtn.fire("pointerdown");
    expect(holdBtn.dataset["recording"]).toBe("yes");
    expect(holdBtn.getAttribute("aria-label")).toBe("Let go to send");
    expect(holdBtn.getAttribute("aria-pressed")).toBe("true");
    expect(holdBtn.written).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(600);
    holdBtn.fire("pointerup");
    expect(holdBtn.dataset["recording"]).toBe("");
    expect(holdBtn.getAttribute("aria-label")).toBe("Talk to her");
    expect(holdBtn.getAttribute("aria-pressed")).toBe("false");
    expect(holdBtn.written).toHaveLength(0);

    // Companion buttons are visible and wired
    page.byId("menu-open").click();
    expect(page.byId("companion-app-section").hidden).toBe(false);
    expect(page.byId("companion-settings-open").hidden).toBe(false);
    expect(page.byId("companion-offline-open").hidden).toBe(false);
    expect(page.byId("companion-ptt-open").hidden).toBe(false);
    page.byId("companion-settings-open").click();
    page.byId("companion-offline-open").click();
    page.byId("companion-ptt-open").click();
    expect(openedSettings).toBe(1);
    expect(openedOffline).toBe(1);
    expect(openedPtt).toBe(1);

    // Disabling background alerts must NOT clear native device token
    const clearedBefore = deviceTokens.filter((t) => t === "").length;
    page.byId("alerts-switch").checked = true;
    page.byId("alerts-switch").fire("change");
    expect(alertsEnabled).toBe(true);
    expect(alertToken).toBe("token-of-this-device");
    page.byId("alerts-switch").checked = false;
    page.byId("alerts-switch").fire("change");
    expect(alertsEnabled).toBe(false);
    expect(deviceTokens.filter((t) => t === "").length).toBe(clearedBefore);

    // Unpairing clears native device token
    page.byId("forget").click();
    page.byId("forget").click();
    expect(deviceTokens[deviceTokens.length - 1]).toBe("");
  });
});

/**
 * The script the iOS app puts into its web view, lifted out of the Swift that carries it
 * (`StationPageBridge.swift`) with its two constants filled in as Swift fills them. The Swift
 * is not compiled here; the JavaScript inside it is run, in this page.
 */
async function iosBridge(): Promise<{ script: string; handler: string }> {
  const swift = await readFile(
    join(process.cwd(), "ios-app", "Sources", "AstraStationCore", "StationPageBridge.swift"),
    "utf8",
  );
  const handler = /static let handlerName = "([A-Za-z]+)"/.exec(swift)?.[1];
  const key = /static let tokenStorageKey = "([A-Za-z.]+)"/.exec(swift)?.[1];
  const literal = /static let script = """\n([\s\S]*?)\n {4}"""/.exec(swift)?.[1];
  if (!handler || !key || !literal) throw new Error("StationPageBridge.swift has no script");
  const script = literal
    .replaceAll("\\(handlerName)", handler)
    .replaceAll("\\(tokenStorageKey)", key);
  // Nothing of Swift is left in it: every interpolation was one of the two above.
  expect(script).not.toContain("\\(");
  return { script, handler };
}

describe("the station page inside the iOS app's web view", () => {
  async function openInIosApp(): Promise<{ page: Page; posted: unknown[] }> {
    const { script, handler } = await iosBridge();
    const posted: unknown[] = [];
    const page = openPage({
      paired: true,
      injected: {
        script,
        messageHandlers: { [handler]: { postMessage: (message) => posted.push(message) } },
      },
    });
    await settle();
    return { page, posted };
  }

  it("hands the app the session and the device token when its user signs in", async () => {
    const { page, posted } = await openInIosApp();
    // Paired, not signed in: the app has been told nothing yet.
    expect(page.byId("sign-in").hidden).toBe(false);
    expect(posted).toEqual([]);

    await page.signIn("captain", "correct horse");
    expect(page.byId("talk").hidden).toBe(false);
    // The session the PC gave, with the token the page keeps: what the outbox sends under.
    expect(posted).toEqual([{ session: SESSION, token: "token-of-this-device" }]);
    // Neither was written anywhere by the bridge: the page's storage holds what it held.
    expect(page.storedEver.get("aichan.station.token")).toBeUndefined();
  });

  it("tells the app when the session is over, and carries no token with that", async () => {
    const { page, posted } = await openInIosApp();
    await page.signIn();
    page.byId("menu-open").click();
    page.byId("sign-out").click();
    await settle();
    expect(posted).toEqual([
      { session: SESSION, token: "token-of-this-device" },
      { session: "", token: null },
    ]);

    // Signed out by the PC (401, sign in): the same.
    await page.signIn();
    page.answers["POST /say"] = () => ({
      status: 401,
      data: { error: "Sign in first.", need: "sign-in" },
    });
    page.byId("say").value = "hello";
    page.byId("say-form").fire("submit");
    await settle();
    expect(posted.slice(2)).toEqual([
      { session: SESSION, token: "token-of-this-device" },
      { session: "", token: null },
    ]);
  });

  it("offers no sign-in by the phone's own check, which the iOS app does not have", async () => {
    const { page, posted } = await openInIosApp();
    expect(page.byId("unlock-box").hidden).toBe(true);
    await page.signIn();
    page.byId("menu-open").click();
    expect(page.byId("unlock-setting").hidden).toBe(true);
    // No key was asked for, and none was handed to the app.
    expect(page.asked.filter((asked) => asked.path === "/unlock-key")).toEqual([]);
    expect(posted).toHaveLength(1);
  });

  it("does nothing in a page that already has a phone app's bridge", async () => {
    const { script, handler } = await iosBridge();
    const posted: unknown[] = [];
    const android = fakeApp();
    const page = openPage({
      paired: true,
      app: android,
      injected: {
        script,
        messageHandlers: { [handler]: { postMessage: (message) => posted.push(message) } },
      },
    });
    await settle();
    await page.signIn();
    expect((page.window as Record<string, unknown>)["AstraNaviApp"]).toBeUndefined();
    expect(posted).toEqual([]);
  });
});

describe("the page opened from the browser's store, before this device is connected", () => {
  const open = async (controller: object | null, down: boolean): Promise<Page> => {
    const serviceWorker = { controller, register: () => Promise.resolve() };
    const page = openPage({ paired: false, down, navigatorExtras: { serviceWorker } });
    await settle();
    return page;
  };

  it("says that the PC does not answer, and stops saying so once it does", async () => {
    const page = await open({}, true);
    expect(page.byId("offline-shell-banner").hidden).toBe(false);
    page.byId("offline-shell-retry").click();
    await settle();
    expect(page.byId("offline-shell-banner").hidden).toBe(false);
    page.down = false;
    page.byId("offline-shell-retry").click();
    await settle();
    expect(page.byId("offline-shell-banner").hidden).toBe(true);
  });

  it("says nothing with the PC there, and does not even ask without such a store", async () => {
    expect((await open({}, false)).byId("offline-shell-banner").hidden).toBe(true);
    const page = await open(null, false);
    expect(page.byId("offline-shell-banner").hidden).toBe(true);
    expect(page.asked.filter((asked) => asked.path === "/manifest.webmanifest")).toHaveLength(0);
  });
});

describe("camera borrow and PC commands on the station page", () => {
  const CAM_REQ_ID = "cam_req_0123456789abcdef";
  const CAM_NONCE = "cam_nonce_0123456789abcd";

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const openListening = async (): Promise<Page> => {
    const opened = await openSignedIn();
    const stream = opened.streams[opened.streams.length - 1];
    stream?.open();
    await settle();
    stream?.send({ type: "hello", device: "Phone" });
    await settle();
    return opened;
  };

  const say = async (page: Page, message: Record<string, unknown>): Promise<void> => {
    const stream = page.streams[page.streams.length - 1];
    stream?.send(message);
    await settle();
  };

  const sent = (page: Page, path: string): Asked[] => page.asked.filter((a) => a.path === path);

  const within = (root: FakeElement, name: string): FakeElement => {
    const found = root.all(name)[0];
    if (!found) throw new Error(`element has no .${name}`);
    return found;
  };

  it("shows a camera borrow request with an 800ms tap guard, uploads on native ready, and clears on decline or camera-gone", async () => {
    const page = await openListening();
    page.answers["POST /api/camera/upload"] = () => ({ status: 200, data: { ok: true } });
    page.answers["POST /api/camera/cancel"] = () => ({ status: 200, data: { ok: true } });

    await say(page, {
      type: "camera-request",
      requestId: CAM_REQ_ID,
      nonce: CAM_NONCE,
      purpose: "document_scan",
      facing: "back",
      expiresAt: Date.now() + 60_000,
    });
    // A line above the message box, and nothing over what is being read or written.
    expect(page.byId("camera-strip").hidden).toBe(false);
    expect(page.byId("camera-strip-sub").textContent).toBe("A photo of a document");
    expect(page.byId("camera-sheet").open).toBe(false);
    page.byId("camera-open").click();
    expect(page.byId("camera-sheet").open).toBe(true);
    expect(page.byId("camera-asks").hidden).toBe(false);
    const cardEl = page.byId("camera-asks").children.find((c) => c.tagName === "ARTICLE");
    if (!cardEl) throw new Error("Expected camera request card");
    const buttons = within(cardEl, "actions").children;
    const declineBtn = buttons[0];
    const takeBtn = buttons[1];
    if (!declineBtn || !takeBtn) throw new Error("Expected Decline and Take photo buttons");

    // Tap guard keeps buttons disabled for 800ms.
    expect(declineBtn.disabled).toBe(true);
    expect(takeBtn.disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(900);
    expect(declineBtn.disabled).toBe(false);
    expect(takeBtn.disabled).toBe(false);

    // Native/JS callback uploads base64 with requestId + nonce over authenticated session.
    const onReady = (page.window as Record<string, unknown>)["astraNaviCameraReady"] as (
      id: string,
      mime: string,
      b64: string,
    ) => void;
    onReady(CAM_REQ_ID, "image/jpeg", "/9j/4AAQSkZJRg==");
    await settle();
    const uploads = sent(page, "/api/camera/upload");
    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.body).toEqual({
      requestId: CAM_REQ_ID,
      nonce: CAM_NONCE,
      mimeType: "image/jpeg",
      dataBase64: "/9j/4AAQSkZJRg==",
    });
    expect(uploads[0]?.headers["Authorization"]).toBe("Bearer token-of-this-device");
    expect(uploads[0]?.headers["X-Session"]).toBe(SESSION);

    // Second request can be declined cleanly via POST /api/camera/cancel.
    const SECOND_CAM = "cam_req_fedcba9876543210";
    await say(page, {
      type: "camera-request",
      requestId: SECOND_CAM,
      nonce: CAM_NONCE,
      purpose: "two_factor_qr",
      facing: "back",
      expiresAt: Date.now() + 60_000,
    });
    await vi.advanceTimersByTimeAsync(900);
    const secondCard = page
      .byId("camera-asks")
      .children.find((c) => c.tagName === "ARTICLE" && c.dataset["id"] === SECOND_CAM);
    if (!secondCard) throw new Error("Expected second camera card");
    within(secondCard, "actions").children[0]?.click();
    await settle();
    const cancels = sent(page, "/api/camera/cancel");
    expect(cancels).toHaveLength(1);
    expect(cancels[0]?.body).toEqual({ requestId: SECOND_CAM, reason: "Declined on phone." });

    // Third request clears automatically when camera-gone arrives.
    const THIRD_CAM = "cam_req_1122334455667788";
    await say(page, {
      type: "camera-request",
      requestId: THIRD_CAM,
      nonce: CAM_NONCE,
      purpose: "snapshot",
      expiresAt: Date.now() + 60_000,
    });
    await say(page, { type: "camera-gone", requestId: THIRD_CAM, reason: "expired" });
    expect(
      page
        .byId("camera-asks")
        .children.some((c) => c.tagName === "ARTICLE" && c.dataset["id"] === THIRD_CAM),
    ).toBe(false);
  });

  /** A photo the PC asks for, with its sheet open and its buttons awake. */
  const asked = async (page: Page, requestId: string): Promise<FakeElement> => {
    await say(page, {
      type: "camera-request",
      requestId,
      nonce: CAM_NONCE,
      purpose: "snapshot",
      facing: "back",
      expiresAt: Date.now() + 60_000,
    });
    if (!page.byId("camera-sheet").open) page.byId("camera-open").click();
    await vi.advanceTimersByTimeAsync(900);
    const card = page.byId("camera-asks").children.find((one) => one.dataset["id"] === requestId);
    if (!card) throw new Error("no card for this photo");
    return card;
  };
  const photoReady = (page: Page, requestId: string): void =>
    page.window["astraNaviCameraReady"]?.(requestId, "image/jpeg", "/9j/4AAQSkZJRg==");

  it("says for four seconds what became of a photo, although the PC reports it first", async () => {
    const page = await openListening();
    const took = "Sent. Your PC looks at it and keeps no copy.";
    let done: (reply: Reply) => void = () => undefined;
    page.late["POST /api/camera/upload"] = new Promise((resolve) => (done = resolve));
    const sentCard = await asked(page, "cam_req_aaaaaaaaaaaaaaaa");
    photoReady(page, "cam_req_aaaaaaaaaaaaaaaa");
    await say(page, { type: "camera-ready", requestId: "cam_req_aaaaaaaaaaaaaaaa" });
    await say(page, {
      type: "camera-gone",
      requestId: "cam_req_aaaaaaaaaaaaaaaa",
      reason: "completed",
    });
    expect(page.byId("camera-sheet").open).toBe(true);
    done({ status: 200, data: { ok: true } });
    await settle();
    expect(within(sentCard, "note").textContent).toBe(took);
    // Nothing is left to be looked at above the message box.
    expect(page.byId("camera-strip").hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(3900);
    expect(page.byId("camera-sheet").open).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(page.byId("camera-sheet").open).toBe(false);
    expect(page.byId("camera-asks").children).toHaveLength(0);

    page.late["POST /api/camera/cancel"] = Promise.resolve({ status: 200, data: { ok: true } });
    const declined = await asked(page, "cam_req_bbbbbbbbbbbbbbbb");
    within(declined, "actions").children[0]?.click();
    page.streams.at(-1)?.send({
      type: "camera-gone",
      requestId: "cam_req_bbbbbbbbbbbbbbbb",
      reason: "cancelled",
    });
    await settle();
    expect(within(declined, "note").textContent).toBe("All right. No photo was taken.");
    await vi.advanceTimersByTimeAsync(4100);
    expect(page.byId("camera-sheet").open).toBe(false);
  });

  describe("a photo taken in the browser while the connection comes and goes", () => {
    const PHOTO = "cam_req_eeeeeeeeeeeeeeee";
    const NOT_WANTED = "Your PC no longer waits for this photo.";

    beforeEach(() => {
      // A browser that cannot draw the photo smaller, and so sends the file as it is.
      vi.stubGlobal(
        "FileReader",
        class {
          result = "data:image/jpeg;base64,/9j/4AAQ";
          onload: () => void = () => undefined;
          readAsDataURL(): void {
            this.onload();
          }
        },
      );
    });
    afterEach(() => vi.unstubAllGlobals());

    const takePhoto = async (page: Page): Promise<FakeElement> => {
      page.answers["POST /api/camera/upload"] = () => ({ status: 200, data: { ok: true } });
      const card = await asked(page, PHOTO);
      within(card, "actions").children[1]?.click();
      return card;
    };
    const choose = async (page: Page): Promise<void> => {
      (page.byId("camera-file") as unknown as { files: unknown[] }).files = [{ type: "image/jpeg" }];
      page.byId("camera-file").fire("change");
      await settle();
    };
    const reconnect = async (page: Page, stillOpen: string[]): Promise<void> => {
      page.answers["GET /api/camera/pending"] = () => ({
        status: 200,
        data: { requests: stillOpen.map((requestId) => ({ requestId, purpose: "snapshot" })) },
      });
      page.byId("retry").click();
      const stream = page.streams.at(-1);
      stream?.open();
      await settle();
      stream?.send({ type: "hello", device: "Phone" });
      await settle();
    };

    it("goes to the request it was taken for, also over a new stream", async () => {
      const page = await openListening();
      const card = await takePhoto(page);
      await reconnect(page, [PHOTO]);
      await choose(page);
      expect(sent(page, "/api/camera/upload").map((one) => one.body["requestId"])).toEqual([PHOTO]);
      expect(within(card, "note").textContent).toBe("Sent. Your PC looks at it and keeps no copy.");
      expect(page.byId("camera-asks").children).toHaveLength(1);
    });

    it("says so when the PC gave up meanwhile, and sends nothing", async () => {
      for (const giveUp of [
        (page: Page) => say(page, { type: "camera-gone", requestId: PHOTO, reason: "expired" }),
        (page: Page) => reconnect(page, []),
      ]) {
        const page = await openListening();
        await takePhoto(page);
        await giveUp(page);
        expect(page.byId("camera-asks").children).toHaveLength(0);
        expect(page.byId("thread").textContent).not.toContain(NOT_WANTED);
        await choose(page);
        expect(page.byId("thread").textContent).toContain(NOT_WANTED);
        expect(sent(page, "/api/camera/upload")).toHaveLength(0);
      }
    });

    it("leaves a photo that nobody has begun to take to what the new stream tells", async () => {
      const page = await openListening();
      await asked(page, PHOTO);
      await reconnect(page, []);
      expect(page.byId("camera-asks").children).toHaveLength(0);
      expect(sent(page, "/api/camera/pending")).toHaveLength(0);
    });
  });

  it("offers no second try for a photo the PC no longer waits for, and claims not to have sent it", async () => {
    const page = await openListening();
    let done: (reply: Reply) => void = () => undefined;
    page.late["POST /api/camera/upload"] = new Promise((resolve) => (done = resolve));
    const card = await asked(page, "cam_req_cccccccccccccccc");
    photoReady(page, "cam_req_cccccccccccccccc");
    await say(page, {
      type: "camera-gone",
      requestId: "cam_req_cccccccccccccccc",
      reason: "expired",
    });
    done({ status: 400, data: { error: "Unknown, expired, or already-used camera requestId." } });
    await settle();
    expect(within(card, "note").textContent).toBe("Your PC no longer waits for this photo.");
    expect(within(card, "actions").hidden).toBe(true);

    // While it still waits, a photo that did not arrive can be sent again.
    page.late["POST /api/camera/upload"] = Promise.resolve({
      status: 413,
      data: { error: "Too large." },
    });
    const other = await asked(page, "cam_req_dddddddddddddddd");
    photoReady(page, "cam_req_dddddddddddddddd");
    await settle();
    expect(within(other, "note").textContent).toBe("Too large.");
    expect(within(other, "actions").hidden).toBe(false);
    expect(within(other, "actions").children[1]?.disabled).toBe(false);
  });

  it("runs PC commands, handles 409 destructive 2-step confirmation with safe text output, and clears on sign-out", async () => {
    const page = await openListening();
    page.answers["POST /api/command"] = (asked) => {
      const rec = (asked.body ?? {}) as Record<string, unknown>;
      if (rec["command"] === "status") {
        return {
          status: 202,
          data: { ok: true, command: "status", result: { banner: "<img src=x onerror=alert(1)>" } },
        };
      }
      if (rec["command"] === "export_memory" && !rec["approvalToken"]) {
        return {
          status: 409,
          data: {
            ok: false,
            confirmationRequired: true,
            actionDigest: "abcdef0123456789abcdef0123456789",
            summary: "export_memory (no parameters)",
            approvalToken: { tokenId: "tok-1", signature: "sig-1" },
          },
        };
      }
      return {
        status: 202,
        data: { ok: true, command: rec["command"], result: { exported: 3 } },
      };
    };

    // Quick button dispatches status and renders output as plain text (zero HTML parsing).
    // They are deep in the settings; what needs the user at once is not.
    const html = stationPage("abc");
    expect(html.indexOf('id="camera-strip"')).toBeGreaterThan(-1);
    expect(html.indexOf('id="advanced"')).toBeGreaterThan(-1);
    expect(html.indexOf('id="commands-box"')).toBeGreaterThan(html.indexOf('id="advanced"'));
    expect(html).toContain('data-cmd="status"');
    expect(html).toContain('data-cmd="export_memory"');
    page.byId("command-quick").fire("click", {
      target: { closest: () => ({ dataset: { cmd: "status" } }) },
    });
    await settle();
    expect(page.byId("command-output").hidden).toBe(false);
    expect(page.byId("command-output").textContent).toContain("<img src=x onerror=alert(1)>");
    expect(page.byId("command-output").children).toHaveLength(0);

    // Invalid JSON in custom args is blocked client-side before posting.
    page.byId("command-name").value = "ping";
    page.byId("command-args").value = "{bad json";
    page.byId("command-form").fire("submit");
    await settle();
    expect(page.byId("command-note").textContent).toMatch(/valid JSON/i);
    expect(sent(page, "/api/command")).toHaveLength(1);

    // Destructive command shows 2-step confirmation card with 800ms tap guard, then re-submits with approvalToken.
    page.byId("command-quick").fire("click", {
      target: { closest: () => ({ dataset: { cmd: "export_memory" } }) },
    });
    await settle();
    expect(page.byId("command-confirm").hidden).toBe(false);
    expect(page.byId("command-confirm-text").textContent).toBe(
      "This runs on your PC: export_memory (no parameters)",
    );
    expect(page.byId("command-confirm-ok").disabled).toBe(true);
    page.byId("command-confirm-ok").click();
    await settle();
    expect(sent(page, "/api/command")).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(900);
    expect(page.byId("command-confirm-ok").disabled).toBe(false);
    page.byId("command-confirm-ok").click();
    await settle();

    const cmdCalls = sent(page, "/api/command");
    expect(cmdCalls).toHaveLength(3);
    expect(cmdCalls[2]?.body).toEqual({
      command: "export_memory",
      args: {},
      approvalToken: { tokenId: "tok-1", signature: "sig-1" },
    });
    expect(page.byId("command-confirm").hidden).toBe(true);
    expect(page.byId("command-output").textContent).toContain('"exported": 3');

    // Signing out clears command state and output.
    page.byId("menu-open").click();
    page.byId("sign-out").click();
    await settle();
    expect(page.byId("command-output").hidden).toBe(true);
    expect(page.byId("command-output").textContent).toBe("");
  });
});

describe("Pocket Astra live 2D avatar and AR Desk Mode", () => {
  it("updates Pocket Astra expression, posture, DND badge, presence badge, and welcome-back brief from live SSE events", async () => {
    const page = openPage({ paired: true });
    await settle();
    await page.signIn();
    const stream = page.streams[0];
    if (!stream) throw new Error("Expected SSE stream");
    stream.open();
    await settle();
    stream.sendTogether([
      { type: "hello", device: "Pixel 9", app: false, vrmAvailable: true },
      {
        type: "mood-snapshot",
        mood: "thinking",
        expression: "thinking",
        posture: "tilt",
        dndActive: true,
        dndReasons: ["game"],
        gameActive: true,
        gameName: "Hades II",
        presence: { state: "home", source: "wifi", deviceName: "Pixel 9", updatedAt: null },
        unreadNotifications: 0,
        queuedNotifications: 1,
        vrmAvailable: true,
      },
    ]);
    await settle();

    expect(page.byId("pocket-stage").dataset["mood"]).toBe("thinking");
    expect(page.byId("pocket-stage").dataset["posture"]).toBe("tilt");
    expect(page.byId("pocket-expression").textContent).toBe("Astra is thinking");
    expect(page.byId("pocket-status").textContent).toBe("Nothing right now");
    expect(page.byId("pocket-dnd").textContent).toBe("On while you play Hades II");
    expect(page.byId("quiet-note").textContent).toBe("1 notice waits until it is over.");
    expect(page.byId("pocket-presence").hidden).toBe(false);
    expect(page.byId("pocket-presence").textContent).toBe("At the PC: home");
    expect(page.byId("vrm-toggle").hidden).toBe(false);

    stream.sendTogether([
      { type: "mood", mood: "excited", posture: "perk" },
      {
        type: "welcome-back",
        summary: "Welcome back! 1 notification (Messages: Mom: Dinner at 7?).",
        mood: "happy",
      },
    ]);
    await settle();

    expect(page.byId("pocket-stage").dataset["mood"]).toBe("happy");
    // What she says to whoever comes back stands in the talk, once.
    const told = page.byId("thread").all("told");
    expect(told).toHaveLength(1);
    expect(told[0]?.textContent).toContain("Mom: Dinner at 7?");
  });

  it("opens AR Desk Mode with graceful fallback and exits cleanly on Exit AR or sign-out", async () => {
    const page = openPage({ paired: true });
    await settle();
    await page.signIn();
    const stream = page.streams[0];
    if (!stream) throw new Error("Expected SSE stream");
    stream.open();
    await settle();
    stream.sendTogether([
      { type: "hello", device: "Pixel 9", app: false },
      { type: "mood", mood: "smug", posture: "tilt" },
    ]);
    await settle();

    expect(page.byId("ar-overlay").hidden).toBe(true);
    page.byId("ar-toggle").click();
    await settle();

    expect(page.byId("ar-overlay").hidden).toBe(false);
    expect(page.byId("ar-overlay").dataset["active"]).toBe("yes");
    expect(page.byId("ar-overlay").dataset["camera"]).toBe("fallback");
    expect(page.byId("ar-mood-pill").textContent).toBe("Astra is happy");

    // Live mood update propagates into active AR overlay HUD
    stream.send({ type: "mood", mood: "worried", posture: "tilt" });
    await settle();
    expect(page.byId("ar-mood-pill").textContent).toBe("Astra is worried");

    // Scale controls and exit cleanly deactivate AR overlay
    page.byId("ar-scale-up").click();
    page.byId("ar-reset").click();
    page.byId("ar-exit").click();
    await settle();

    expect(page.byId("ar-overlay").hidden).toBe(true);
    expect(page.byId("ar-overlay").dataset["active"]).toBe("no");
    expect(page.byId("ar-overlay").dataset["camera"]).toBe("idle");
  });

  it("renders the unified Mission Inbox card from SSE and dispatches Where were we?, Stop that, Undo that, and decisions", async () => {
    const page = openPage({ paired: true });
    const actionsSent: Record<string, unknown>[] = [];
    page.answers["POST /api/mission/inbox/act"] = (asked) => {
      actionsSent.push(asked.body);
      const act = String(asked.body["action"] ?? "");
      if (act === "where_were_we") {
        return {
          status: 200,
          data: {
            ok: true,
            message: "Current objective: Refactor auth (running, Step 1/2). Verified: Tests passing.",
          },
        };
      }
      return {
        status: 200,
        data: {
          ok: true,
          message: act === "stop" ? 'Stopped "Refactor auth".' : 'Undid "Refactor auth".',
          inbox: {
            version: 1,
            lastActionableTaskId: "task-auth-1",
            activeObjective: {
              taskId: "task-auth-1",
              title: "Refactor auth",
              summary: "Updated token check",
              status: act === "stop" ? "stopped" : "undone",
              progress: "Step 1/2",
              updatedAt: "2026-12-07T10:00:00Z",
            },
            verifiedOutcomes: [
              {
                id: "v1",
                taskId: "task-auth-1",
                label: "Tests passing",
                detail: "12/12 green",
                verifiedAt: "2026-12-07T09:59:00Z",
              },
            ],
            nextDecision: null,
            items: [],
            updatedAt: "2026-12-07T10:00:00Z",
          },
        },
      };
    };

    await settle();
    await page.signIn();
    const stream = page.streams[0];
    if (!stream) throw new Error("Expected SSE stream");
    stream.open();
    await settle();

    expect(page.byId("mission-inbox").hidden).toBe(true);
    stream.sendTogether([
      { type: "hello", device: "Pixel 9", app: false },
      {
        type: "mission-inbox",
        inbox: {
          version: 1,
          lastActionableTaskId: "task-auth-1",
          activeObjective: {
            taskId: "task-auth-1",
            title: "Refactor auth",
            summary: "Updated token check",
            status: "waiting_decision",
            progress: "Step 1/2",
            updatedAt: "2026-12-07T09:58:00Z",
          },
          verifiedOutcomes: [
            {
              id: "v1",
              taskId: "task-auth-1",
              label: "Tests passing",
              detail: "12/12 green",
              verifiedAt: "2026-12-07T09:57:00Z",
            },
          ],
          nextDecision: {
            id: "dec-1",
            taskId: "task-auth-1",
            kind: "approval",
            prompt: "Deploy auth patch?",
            options: ["Approve", "Deny"],
            createdAt: "2026-12-07T09:58:00Z",
          },
          items: [],
          updatedAt: "2026-12-07T09:58:00Z",
        },
      },
    ]);
    await settle();

    expect(page.byId("mission-inbox").hidden).toBe(false);
    expect(page.byId("inbox-title").textContent).toBe("Refactor auth");
    expect(page.byId("inbox-verified-box").hidden).toBe(false);
    expect(page.byId("inbox-verified").textContent).toContain("Tests passing");
    expect(page.byId("inbox-decision-box").hidden).toBe(false);
    expect(page.byId("inbox-decision-prompt").textContent).toBe("Deploy auth patch?");
    // The refusal stands on the left, as in every other question.
    expect(page.byId("inbox-decision-actions").all("btn").map((one) => one.textContent)).toEqual([
      "Deny",
      "Approve",
    ]);

    page.byId("inbox-where").click();
    await settle();
    expect(page.byId("inbox-note").textContent).toContain("Refactor auth");

    page.byId("inbox-stop").click();
    await settle();
    expect(page.byId("inbox-meta").textContent).toContain("Stopped");

    page.byId("inbox-undo").click();
    await settle();
    expect(page.byId("inbox-meta").textContent).toContain("Undone");

    expect(actionsSent).toEqual([
      { action: "where_were_we", taskId: "task-auth-1" },
      { action: "stop", taskId: "task-auth-1" },
      { action: "undo", taskId: "task-auth-1" },
    ]);
  });

  it("shows Continue with Astra handoff banner on handoff-ready, claims summary + mirrored thread, and handles live thread-mirror text-safely", async () => {
    const page = openPage({ paired: true });
    page.answers["POST /api/handoff"] = (asked) => {
      expect(asked.body).toEqual({
        action: "claim",
        ticketId: "handoff_ticket_1234",
        endpoint: "mobile",
      });
      return {
        status: 200,
        data: {
          ok: true,
          ticket: {
            id: "handoff_ticket_1234",
            title: "Continue with Astra",
            summary: "Resuming build check <script>alert(1)</script>",
            missionTitle: "Release RC1",
          },
          pinnedMission: null,
          thread: [
            {
              id: "t-1",
              role: "user",
              source: "desktop",
              from: "Captain",
              text: "Check status",
              at: "2026-12-07T16:00:00Z",
            },
          ],
        },
      };
    };

    await page.signIn();
    const stream = page.streams[0];
    if (!stream) throw new Error("expected stream");
    stream.open();
    await settle();
    stream.sendTogether([
      { type: "hello", device: "Pixel 9", app: false },
      {
        type: "handoff-ready",
        ticket: {
          id: "handoff_ticket_1234",
          title: "Continue with Astra",
          missionTitle: "Release RC1",
          expiresAt: Date.now() + 300_000,
        },
      },
    ]);
    await settle();

    expect(page.byId("handoff-banner").hidden).toBe(false);
    expect(page.byId("handoff-banner-meta").textContent).toContain("Release RC1");

    page.byId("handoff-claim").click();
    await settle();

    expect(page.byId("handoff-banner").hidden).toBe(true);
    expect(page.byId("handoff-panel").hidden).toBe(false);
    expect(page.byId("handoff-summary-text").textContent).toContain("Resuming build check");
    expect(page.byId("handoff-sheet").open).toBe(true);
    expect(page.byId("handoff-thread").textContent).toContain("You, at the PCCheck status");

    // Live thread-mirror SSE frame appends seamlessly
    stream.send({
      type: "thread-mirror",
      turn: {
        id: "t-2",
        role: "assistant",
        source: "desktop",
        from: "Astra",
        text: "All builds green!",
        at: "2026-12-07T16:01:00Z",
      },
    });
    await settle();
    expect(page.byId("handoff-thread").textContent).toContain("AstraAll builds green!");
  });

  it("handles 401 fresh-biometric via window.AstraAndroid.requestBiometricStepUp and offers no answer for pcOnly approval cards", async () => {
    vi.useFakeTimers();
    try {
      const page = openPage({ paired: true });
      let stepUpPrompts = 0;
      (page.window as Record<string, unknown>)["AstraAndroid"] = {
        requestBiometricStepUp: () => {
          stepUpPrompts += 1;
        },
      };
      let approveAttempts = 0;
      page.answers["POST /approve"] = () => {
        approveAttempts += 1;
        if (approveAttempts === 1) {
          return {
            status: 401,
            data: {
              ok: false,
              need: "fresh-biometric",
              maxAgeMs: 300_000,
              error: "Fresh biometric verification required.",
            },
          };
        }
        return { status: 200, data: { ok: true } };
      };

      await page.signIn();
      const stream = page.streams[0];
      if (!stream) throw new Error("expected stream");
      stream.open();
      await settle();
      stream.sendTogether([
        { type: "hello", device: "Pixel 9", app: true },
        {
          type: "approval",
          card: {
            id: "normal_card_1234567890",
            mission: "Deploy",
            missionId: "m-111111",
            step: 1,
            steps: 2,
            title: "Restart worker",
            where: "this PC",
            command: "systemctl restart worker",
            reason: "Apply patch",
            askedAt: "2026-12-07T16:00:00Z",
            pcOnly: false,
          },
        },
        {
          type: "approval",
          card: {
            id: "pconly_card_1234567890",
            mission: "Vault",
            missionId: "m-222222",
            step: 1,
            steps: 1,
            title: "Export signing key",
            where: "this PC",
            command: "astra key export",
            reason: "Touches recovery keyring",
            askedAt: "2026-12-07T16:00:00Z",
            pcOnly: true,
          },
        },
      ]);
      await settle();

      vi.advanceTimersByTime(1000);
      await settle();

      const question = (): FakeElement => {
        const found = page.byId("asks").children[0];
        if (!found) throw new Error("expected a question");
        return found;
      };
      // Normal card receives 401 fresh-biometric -> calls window.AstraAndroid.requestBiometricStepUp() without unpairing
      expect(question().dataset["id"]).toBe("normal_card_1234567890");
      question().all("btn-main")[0]?.click();
      await settle();
      expect(approveAttempts).toBe(1);
      expect(stepUpPrompts).toBe(1);
      expect(page.byId("pair").hidden).toBe(true);
      expect(page.byId("stepup-banner").hidden).toBe(false);

      // Native biometric step-up hands back unlock key -> POST /unlock refreshes & retries POST /approve -> 200
      const bridge = (page.window as Record<string, unknown>)["AstraStationBridge"] as {
        onBiometricStepUpKey(key: string): void;
      };
      bridge.onBiometricStepUpKey(KEY);
      await settle();
      expect(approveAttempts).toBe(2);
      expect(page.byId("stepup-banner").hidden).toBe(true);
      expect(page.byId("stepup-sheet").open).toBe(false);

      // The next one is for the PC only: it says so, and has nothing to answer it with.
      await vi.advanceTimersByTimeAsync(3000);
      expect(question().dataset["id"]).toBe("pconly_card_1234567890");
      expect(question().textContent).toContain("Answer this at your PC");
      expect(question().textContent).toContain("Export signing key");
      expect(question().all("btn").map((one) => one.textContent)).toEqual(["All right"]);
      question().all("btn")[0]?.click();
      await settle();
      expect(approveAttempts).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders Phase 2 Hybrid Recovery cards text-safely (0 innerHTML), handles 401 fresh-biometric step-up, and offers no answer for pcOnly cards", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const scriptDir = join(process.cwd(), "src", "core", "stationPageScript");
    const scriptFiles = [
      join(process.cwd(), "src", "core", "stationPageScript.ts"),
      ...(await readdir(scriptDir))
        .filter((name) => name.endsWith(".ts"))
        .map((name) => join(scriptDir, name)),
    ];
    for (const file of scriptFiles) {
      const scriptSrc = await readFile(file, "utf8");
      expect(scriptSrc, file).not.toContain("innerHTML");
    }

    const page = openPage({ paired: true });
    let stepUpPrompts = 0;
    (page.window as Record<string, unknown>)["AstraAndroid"] = {
      requestBiometricStepUp: () => {
        stepUpPrompts += 1;
      },
    };
    const actBodies: Record<string, unknown>[] = [];
    let attemptCount = 0;
    page.answers["POST /api/mission/inbox/act"] = (asked) => {
      actBodies.push(asked.body);
      attemptCount += 1;
      if (attemptCount === 1) {
        return {
          status: 401,
          data: {
            ok: false,
            need: "fresh-biometric",
            maxAgeMs: 300_000,
            error: "Fresh biometric verification required.",
          },
        };
      }
      return {
        status: 200,
        data: {
          ok: true,
          message: "Approved revised step 2.",
          inbox: {
            version: 1,
            lastActionableTaskId: "mission:m-rec-ui",
            activeObjective: {
              taskId: "mission:m-rec-ui",
              title: "CI Pipeline",
              summary: "Running revised step",
              status: "running",
              progress: "Step 2/4",
              updatedAt: "2026-12-07T18:01:00Z",
            },
            verifiedOutcomes: [],
            nextDecision: null,
            recoveryProposals: [],
            items: [],
            updatedAt: "2026-12-07T18:01:00Z",
          },
        },
      };
    };

    await settle();
    await page.signIn();
    const stream = page.streams[0];
    if (!stream) throw new Error("expected stream");
    stream.open();
    await settle();

    stream.sendTogether([
      { type: "hello", device: "Pixel 9", app: true },
      {
        type: "mission-inbox",
        inbox: {
          version: 1,
          lastActionableTaskId: "mission:m-rec-ui",
          activeObjective: {
            taskId: "mission:m-rec-ui",
            title: "CI Pipeline",
            summary: "Step 2 failed",
            status: "waiting_decision",
            progress: "Step 2/4",
            updatedAt: "2026-12-07T18:00:00Z",
          },
          verifiedOutcomes: [],
          nextDecision: {
            id: "rec_ui_normal_01",
            taskId: "mission:m-rec-ui",
            kind: "approval",
            prompt: "Step 2 failed — Approve revised step? (Attempt 1/2)",
            options: ["Approve revised step", "Deny"],
            proposalId: "rec_ui_normal_01",
            createdAt: "2026-12-07T18:00:00Z",
          },
          recoveryProposals: [
            {
              proposalId: "rec_ui_normal_01",
              missionId: "m-rec-ui",
              taskId: "mission:m-rec-ui",
              stepNumber: 2,
              totalSteps: 4,
              failedStepTitle: "Run unit tests",
              failureReason: "Port busy <script>alert(1)</script>",
              proposedStepTitle: "Retry tests on port 4175",
              proposedToolName: "run_command",
              proposedCommandPreview: "npm test -- --port 4175",
              recoveryAttempt: 1,
              maxAttempts: 2,
              sensitive: false,
              pcOnly: false,
              status: "pending",
              createdAt: "2026-12-07T18:00:00Z",
            },
            {
              proposalId: "rec_ui_pconly_02",
              missionId: "m-vault-ui",
              taskId: "mission:m-vault-ui",
              stepNumber: 3,
              totalSteps: 3,
              failedStepTitle: "Unlock signing keyring",
              failureReason: "Keyring locked",
              proposedStepTitle: "Run mission_resume after keyring unlock",
              proposedToolName: "mission_resume",
              proposedCommandPreview: "astra keyring unlock",
              recoveryAttempt: 1,
              maxAttempts: 2,
              sensitive: true,
              pcOnly: true,
              status: "pending",
              createdAt: "2026-12-07T18:00:00Z",
            },
          ],
          items: [],
          updatedAt: "2026-12-07T18:00:00Z",
        },
      },
    ]);
    await settle();

    // A question like any other: the same sheet, the same words, the same two buttons.
    const question = (): FakeElement => {
      const found = page.byId("asks").children[0];
      if (!found) throw new Error("expected a question");
      return found;
    };
    expect(page.byId("ask-sheet").open).toBe(true);
    // It is asked once: the box for other decisions stays away.
    expect(page.byId("inbox-decision-box").hidden).toBe(true);
    expect(question().dataset["id"]).toBe("recovery-rec_ui_normal_01");
    expect(question().all("many")[0]?.textContent).toBe("1 of 2");
    expect(question().textContent).toContain("“Run unit tests” didn't work.");
    expect(question().textContent).toContain("Retry tests on port 4175");
    expect(question().textContent).toContain("npm test -- --port 4175");
    const allow = question().all("btn-main")[0];
    expect(allow?.textContent).toBe("Allow once");
    allow?.click();
    await settle();
    expect(attemptCount).toBe(0);
    await vi.advanceTimersByTimeAsync(800);
    allow?.click();
    await settle();

    expect(attemptCount).toBe(1);
    expect(stepUpPrompts).toBe(1);
    expect(page.byId("stepup-banner").hidden).toBe(false);

    const bridge = (page.window as Record<string, unknown>)["AstraStationBridge"] as {
      onBiometricStepUpKey(key: string): void;
    };
    bridge.onBiometricStepUpKey(KEY);
    await settle();

    expect(attemptCount).toBe(2);
    expect(actBodies[1]).toEqual({
      action: "decide_recovery",
      proposalId: "rec_ui_normal_01",
      taskId: "mission:m-rec-ui",
      allow: true,
    });
    expect(page.byId("inbox-decision-box").hidden).toBe(true);
    // That proposal is settled. The other one is not in the answer any more, and is gone too.
    await vi.advanceTimersByTimeAsync(2000);
    expect(page.byId("asks").children).toHaveLength(0);
    expect(page.byId("ask-sheet").open).toBe(false);
  });

  it("offers no answer for another try that only the PC may allow", async () => {
    const page = openPage({ paired: true });
    await settle();
    await page.signIn();
    const stream = page.streams[0];
    stream?.open();
    await settle();
    stream?.sendTogether([
      { type: "hello", device: "Pixel 9" },
      {
        type: "mission-inbox",
        inbox: {
          version: 1,
          activeObjective: null,
          verifiedOutcomes: [],
          nextDecision: null,
          recoveryProposals: [
            {
              proposalId: "rec_ui_pconly_02",
              taskId: "mission:m-vault-ui",
              failedStepTitle: "Unlock signing keyring",
              proposedStepTitle: "Run mission_resume after keyring unlock",
              proposedCommandPreview: "astra keyring unlock",
              sensitive: true,
              pcOnly: true,
              status: "pending",
            },
          ],
          items: [],
        },
      },
    ]);
    await settle();
    const question = page.byId("asks").children[0];
    expect(question?.textContent).toContain("Answer this at your PC");
    expect(question?.textContent).toContain("astra keyring unlock");
    expect(question?.all("btn").map((one) => one.textContent)).toEqual(["All right"]);
  });
});

describe("letting a watch talk to her from the page", () => {
  const WATCH = { id: "watch-1", name: "Pixel Watch", seconds: 300 };
  const OTHER = { id: "watch-2", name: "Old watch", seconds: 300 };

  async function signedIn(app?: FakeApp): Promise<{ page: Page; stream: StreamCall }> {
    const page = openPage({ paired: true, ...(app ? { app } : {}) });
    await page.signIn();
    const stream = page.streams[0];
    if (!stream) throw new Error("expected a stream");
    stream.open();
    await settle();
    stream.send({ type: "hello", device: "Pixel 9", app: true });
    await settle();
    return { page, stream };
  }
  const tell = async (stream: StreamCall, waiting: unknown[], allowed: unknown[]): Promise<void> => {
    stream.send({ type: "watch-talk", waiting, allowed });
    await settle();
  };
  const type = async (page: Page, code: string): Promise<void> => {
    page.byId("watch-code").value = code;
    page.byId("watch-form").fire("submit");
    await settle();
  };
  const sent = (page: Page): Asked[] =>
    page.asked.filter(({ path }) => path.startsWith("/api/watch/"));

  it("names the watch that asks, and sends the code typed for it with the session", async () => {
    const { page, stream } = await signedIn();
    expect(page.byId("watch-strip").hidden).toBe(true);
    await tell(stream, [WATCH], []);
    expect(page.byId("watch-strip").hidden).toBe(false);
    expect(page.byId("watch-strip-title").textContent).toBe("Pixel Watch wants to talk to her");
    page.byId("watch-strip-open").click();
    expect(page.byId("watch-sheet").open).toBe(true);
    expect(page.byId("watch-asks").textContent).toBe("Pixel Watch wants to talk to her");
    expect(page.byId("watch-how").hidden).toBe(true);
    // Only one asks: there is nothing to choose.
    expect(page.byId("watch-which-box").hidden).toBe(true);

    page.answers["POST /api/watch/talk/allow"] = () => ({
      status: 200,
      data: { ok: true, name: "Pixel Watch" },
    });
    await type(page, " 12 3");
    expect(sent(page)).toEqual([]);
    expect(page.byId("watch-note").textContent).toBe("Type the four digits the watch shows.");
    // A Japanese keyboard writes the same digits in full width.
    await type(page, "１２ ３４");
    expect(sent(page)).toMatchObject([
      { body: { device: "watch-1", code: "1234" }, headers: { "X-Session": SESSION } },
    ]);
    expect(page.byId("watch-said").textContent).toBe("Done. Pixel Watch can talk to her now.");
    expect(page.byId("watch-code").value).toBe("");
  });

  it("reads the code for pairing in full width as well", async () => {
    const page = openPage({ paired: false });
    await settle();
    page.byId("code").value = "１２３４５６";
    page.byId("code").fire("input");
    expect(page.byId("code").value).toBe("123 456");
  });

  it("asks who it is when the sign-in is not fresh, and then goes on with the same code", async () => {
    const { page, stream } = await signedIn();
    let prompts = 0;
    (page.window as Record<string, unknown>)["AstraAndroid"] = {
      requestBiometricStepUp: () => {
        prompts += 1;
      },
    };
    let tries = 0;
    page.answers["POST /api/watch/talk/allow"] = () => {
      tries += 1;
      return tries === 1
        ? { status: 401, data: { need: "fresh-biometric", error: "Fresh verification required." } }
        : { status: 200, data: { ok: true, name: "Pixel Watch" } };
    };
    await tell(stream, [WATCH], []);
    await type(page, "1234");
    expect([tries, prompts]).toEqual([1, 1]);
    expect(page.byId("watch-said").textContent).toBe("");
    const bridge = (page.window as Record<string, unknown>)["AstraStationBridge"] as {
      onBiometricStepUpKey(key: string): void;
    };
    bridge.onBiometricStepUpKey(KEY);
    await settle();
    expect(sent(page).map(({ body }) => body)).toEqual([
      { device: "watch-1", code: "1234" },
      { device: "watch-1", code: "1234" },
    ]);
    expect(page.byId("watch-said").textContent).toBe("Done. Pixel Watch can talk to her now.");
  });

  it("says why when the PC refuses the code, or cannot be reached", async () => {
    const { page, stream } = await signedIn();
    page.answers["POST /api/watch/talk/allow"] = () => ({
      status: 403,
      data: { need: "code", error: "That is not the code on the watch." },
    });
    await tell(stream, [WATCH], []);
    await type(page, "9999");
    expect(page.byId("watch-note").textContent).toBe("That is not the code on the watch.");
    expect(page.byId("watch-code").value).toBe("");
    expect(page.byId("watch-allow").disabled).toBe(false);
    page.down = true;
    await type(page, "1234");
    expect(page.byId("watch-note").textContent).not.toBe("That is not the code on the watch.");
    expect(page.byId("watch-note").textContent).not.toBe("");
    // The code is right as far as anybody knows: it stays for the next try.
    expect(page.byId("watch-code").value).toBe("1234");
  });

  it("sends the code for the watch that is chosen, and never one typed for another", async () => {
    const { page, stream } = await signedIn();
    page.answers["POST /api/watch/talk/allow"] = () => ({ status: 200, data: { ok: true } });
    await tell(stream, [WATCH, OTHER], []);
    expect(page.byId("watch-which-box").hidden).toBe(false);
    page.byId("watch-code").value = "1234";
    page.byId("watch-which").value = OTHER.id;
    page.byId("watch-which").fire("change");
    expect(page.byId("watch-code").value).toBe("");
    expect(page.byId("watch-asks").textContent).toBe("Old watch wants to talk to her");
    page.byId("watch-code").value = "56";
    // The one that was chosen is gone: what was typed for it does not go to the other.
    await tell(stream, [WATCH], []);
    expect(page.byId("watch-code").value).toBe("");
    await type(page, "1234");
    expect(sent(page).map(({ body }) => body["device"])).toEqual(["watch-1"]);
  });

  it("lists the watches that may talk, and ends one when asked to", async () => {
    const { page, stream } = await signedIn();
    await tell(stream, [], [{ id: "watch-1", name: "<b>Pixel</b> Watch", since: 1 }]);
    expect(page.byId("watch-strip").hidden).toBe(true);
    expect(page.byId("watch-form").hidden).toBe(true);
    expect(page.byId("watch-group").hidden).toBe(false);
    expect(page.byId("watch-list").textContent).toContain("<b>Pixel</b> Watch");
    page.answers["POST /api/watch/talk/end"] = () => ({ status: 200, data: { ok: true } });
    page.byId("watch-list").all("btn")[0]?.click();
    await settle();
    expect(sent(page).map(({ path, body }) => [path, body])).toEqual([
      ["/api/watch/talk/end", { device: "watch-1" }],
    ]);
    await tell(stream, [], []);
    expect(page.byId("watch-list").children).toHaveLength(0);
    expect(page.byId("watch-how").hidden).toBe(false);
  });

  it("says that a watch can talk, or can't any more, only for as long as the list agrees", async () => {
    const { page, stream } = await signedIn();
    const said = (): string => page.byId("watch-said").textContent ?? "";
    const may = { id: WATCH.id, name: WATCH.name, since: 1 };
    page.answers["POST /api/watch/talk/allow"] = () => ({
      status: 200,
      data: { ok: true, name: "Pixel Watch" },
    });
    page.answers["POST /api/watch/talk/end"] = () => ({ status: 200, data: { ok: true } });

    // The answer may come before the list that has the watch on it: a list from before says nothing.
    await tell(stream, [WATCH], []);
    await type(page, "1234");
    await tell(stream, [WATCH, OTHER], []);
    expect(said()).toBe("Done. Pixel Watch can talk to her now.");
    await tell(stream, [], [may]);
    expect(said()).toBe("Done. Pixel Watch can talk to her now.");
    // Ended on the PC, or with the PC's app.
    await tell(stream, [], []);
    expect(said()).toBe("");

    // The other way round: the list comes first.
    page.answers["POST /api/watch/talk/allow"] = () => {
      stream.send({ type: "watch-talk", waiting: [], allowed: [may] });
      return { status: 200, data: { ok: true, name: "Pixel Watch" } };
    };
    await tell(stream, [WATCH], []);
    await type(page, "1234");
    expect(said()).toBe("Done. Pixel Watch can talk to her now.");
    page.byId("watch-list").all("btn")[0]?.click();
    await settle();
    await tell(stream, [], []);
    expect(said()).toBe("Pixel Watch can't talk to her any more.");
    await tell(stream, [], [may]);
    expect(said()).toBe("");
  });

  it("forgets it all when the question runs out, the stream starts anew, or the session ends", async () => {
    vi.useFakeTimers();
    try {
      const { page, stream } = await signedIn();
      await tell(stream, [WATCH], []);
      vi.advanceTimersByTime(300_000);
      expect(page.byId("watch-strip").hidden).toBe(true);
      expect(page.byId("watch-form").hidden).toBe(true);

      await tell(stream, [WATCH], [OTHER]);
      stream.send({ type: "hello", device: "Pixel 9", app: true });
      await settle();
      expect(page.byId("watch-strip").hidden).toBe(true);
      expect(page.byId("watch-list").children).toHaveLength(0);

      await tell(stream, [WATCH], [OTHER]);
      page.byId("watch-code").value = "12";
      stream.send({ type: "locked" });
      stream.end();
      await settle();
      page.byId("sign-out").click();
      await settle();
      expect(page.byId("watch-strip").hidden).toBe(true);
      expect(page.byId("watch-list").children).toHaveLength(0);
      expect(page.byId("watch-code").value).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the one link to the PC: what it says, what it catches up on, and what stays on the PC", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const snapshot = (mood: string): Record<string, unknown> => ({
    type: "mood-snapshot",
    mood,
    expression: mood,
    posture: "perk",
    dndActive: false,
    dndReasons: [],
    gameActive: false,
    gameName: null,
    presence: { state: "home", source: "wifi", deviceName: "Pixel 9", updatedAt: null },
    unreadNotifications: 0,
    queuedNotifications: 0,
    vrmAvailable: false,
    meshStatus: {
      transport: "tailscale",
      transportLabel: "Pinned Tailscale Mesh",
      pinnedFingerprintDisplay: "A1B2C3D4E5F6…5C6D7E8F90A1",
      fingerprintLength: 64,
      tlsPinVerified: true,
      deviceCertPinned: false,
      privateMeshActive: true,
      zeroRawSubnetTrust: true,
    },
  });

  const ticket = {
    id: "handoff_catchup_001",
    title: "Continue with Astra",
    missionTitle: "Phase 3 Polish",
    expiresAt: Date.now() + 240_000,
  };

  const turn = (id: string, text: string): Record<string, unknown> => ({
    id,
    role: "assistant",
    source: "desktop",
    from: "Astra",
    text,
    at: "2026-12-08T00:00:00Z",
  });

  const last = (page: Page): StreamCall => {
    const found = page.streams[page.streams.length - 1];
    if (!found) throw new Error("expected a stream");
    return found;
  };

  /** Opens the stream that was asked for last, and greets the page on it as the station does. */
  const greet = async (page: Page, ...rest: Record<string, unknown>[]): Promise<void> => {
    last(page).open();
    await settle();
    last(page).sendTogether([{ type: "hello", device: "Pixel 9" }, ...rest]);
    await settle();
  };

  it("says how the PC is reached, tries again with growing pauses, and needs nothing but the one stream", async () => {
    const page = openPage({ paired: true });
    await settle();
    await page.signIn();
    const link = page.byId("link");
    expect(link.textContent).toBe("Connecting");

    await greet(page, snapshot("happy"), { type: "handoff-ready", ticket });
    expect(link.textContent).toBe("Online");
    expect(link.dataset["state"]).toBe("on");
    expect(page.byId("offline").hidden).toBe(true);
    expect(page.byId("pocket-stage").dataset["mood"]).toBe("happy");
    expect(page.byId("mesh-card").hidden).toBe(false);
    expect(page.byId("mesh-transport").textContent).toBe("Pinned Tailscale Mesh");
    expect(page.byId("mesh-note").textContent).toContain("Tailscale");
    expect(page.byId("mesh-fp").textContent).toContain("A1B2C3D4E5F6…5C6D7E8F90A1");
    // A browser cannot see which certificate it was given, so it does not claim to have checked.
    expect(page.byId("mesh-tls-pin").hidden).toBe(true);
    expect(page.byId("handoff-banner").hidden).toBe(false);

    // The PC goes away: said at once, and tried again after 1, 2, 4 … seconds, never faster.
    page.down = true;
    last(page).end();
    await settle();
    expect(link.textContent).toBe("Can't reach your PC");
    expect(link.dataset["state"]).toBe("lost");
    expect(page.byId("offline").hidden).toBe(false);
    // One line above the message box, and the most urgent one: the other is not shown with it.
    expect(page.byId("handoff-banner").hidden).toBe(true);
    page.down = false;
    const before = page.streams.length;
    await vi.advanceTimersByTimeAsync(990);
    expect(page.streams).toHaveLength(before);
    await vi.advanceTimersByTimeAsync(260);
    expect(page.streams).toHaveLength(before + 1);

    // "Try now" does not wait for the next try.
    page.byId("retry").click();
    expect(page.streams).toHaveLength(before + 2);
    await greet(page, snapshot("excited"));
    expect(link.textContent).toBe("Online");
    expect(page.byId("offline").hidden).toBe(true);
    expect(page.byId("pocket-stage").dataset["mood"]).toBe("excited");

    // Everything came with that stream. What it brings is not fetched a second time, and
    // the second stream that used to repeat it is not opened.
    expect(page.asked.map((asked) => asked.path).filter((path) => path.startsWith("/api/"))).toEqual(
      [],
    );

    page.byId("sign-out").click();
    await settle();
    expect(page.byId("mesh-card").hidden).toBe(true);
    expect(page.byId("mesh-fp").textContent).toBe("");
  });

  it("applies each thing she reports once", async () => {
    const page = openPage({ paired: true });
    await settle();
    await page.signIn();
    await greet(page);
    const activity = page.byId("activity");
    activity.written = [];
    last(page).send({ type: "status", state: "thinking" });
    await settle();
    expect(activity.written).toEqual(["Thinking"]);
    last(page).sendTogether([
      { type: "alert", alert: { title: "Oven", body: "It is done." } },
      { type: "welcome-back", summary: "Welcome back!" },
    ]);
    await settle();
    expect(page.byId("thread").all("told")).toHaveLength(2);
  });

  it("follows the talk of the PC after it was taken up, and catches up after a break without losing what came live", async () => {
    const page = openPage({ paired: true });
    let stored = [turn("t-1", "One")];
    let answerThread: (() => void) | null = null;
    page.answers["POST /api/handoff"] = () => ({
      status: 200,
      data: { ok: true, ticket: { ...ticket, summary: "The build" }, thread: stored },
    });
    page.answers["GET /api/handoff/thread"] = () => ({ status: 200, data: { ok: true, turns: stored } });
    await settle();
    await page.signIn();
    await greet(page, { type: "handoff-ready", ticket });
    // Not taken up yet: nothing of that talk is fetched.
    expect(page.asked.some((asked) => asked.path === "/api/handoff/thread")).toBe(false);
    page.byId("handoff-claim").click();
    await settle();
    expect(page.byId("handoff-thread").children).toHaveLength(1);
    expect(page.byId("handoff-sheet").open).toBe(true);

    // Away for a moment. The PC's answer is slow, and in the meantime a turn arrives live.
    last(page).end();
    await settle();
    page.byId("retry").click();
    stored = [turn("t-1", "One"), turn("t-2", "Two")];
    const late = { ...stored };
    const asIs = page.answers["GET /api/handoff/thread"];
    page.answers["GET /api/handoff/thread"] = () => {
      // The answer was made before the live turn, and is read after it.
      const old = { ok: true, turns: Object.values(late) };
      return {
        status: 200,
        get data() {
          answerThread?.();
          answerThread = null;
          return old;
        },
      };
    };
    answerThread = () => {
      stored = [...stored, turn("t-3", "Three")];
      if (asIs) page.answers["GET /api/handoff/thread"] = asIs;
      last(page).send({ type: "thread-mirror", turn: turn("t-3", "Three") });
    };
    await greet(page);
    await settle();
    await settle();
    const shown = page.byId("handoff-thread").textContent;
    expect(shown).toContain("One");
    expect(shown).toContain("Two");
    expect(shown).toContain("Three");
    expect(page.byId("handoff-thread").children).toHaveLength(3);
    expect(page.byId("handoff-sheet").open).toBe(true);
  });

  it("says in words that a talk stays on the PC, shows nothing of it, and asks who it is before an answer that needs it", async () => {
    const page = openPage({ paired: true });
    page.answers["POST /api/handoff"] = () => ({
      status: 403,
      data: { ok: false, blocked: true, reason: "local-only-or-tainted-session" },
    });
    page.answers["GET /api/handoff/thread"] = () => ({
      status: 403,
      data: { ok: false, blocked: true, reason: "local-only-or-tainted-session" },
    });

    let recoveryCalls = 0;
    page.answers["POST /api/mission/inbox/act"] = () => {
      recoveryCalls += 1;
      if (recoveryCalls === 1) {
        return {
          status: 401,
          data: { ok: false, need: "fresh-biometric", maxAgeMs: 300_000, error: "Fresh verification required." },
        };
      }
      return { status: 200, data: { ok: true, message: "Approved revised step." } };
    };

    await settle();
    await page.signIn();
    const stream = page.streams[0];
    if (!stream) throw new Error("expected stream");
    stream.open();
    await settle();
    stream.sendTogether([
      { type: "hello", device: "Pixel 9", app: true },
      {
        type: "handoff-ready",
        ticket: {
          id: "handoff_tainted_01",
          title: "Continue with Astra",
          missionTitle: "Private Audit",
          expiresAt: Date.now() + 300_000,
        },
      },
      {
        type: "mission-inbox",
        inbox: {
          version: 1,
          lastActionableTaskId: "task-rec-5m",
          activeObjective: {
            taskId: "task-rec-5m",
            title: "Build check",
            summary: "Step 1 failed",
            status: "waiting_decision",
            progress: "Step 1/2",
            updatedAt: "2026-12-08T00:00:00Z",
          },
          verifiedOutcomes: [],
          nextDecision: null,
          recoveryProposals: [
            {
              proposalId: "rec_stepup_01",
              missionId: "m-rec-5m",
              taskId: "task-rec-5m",
              stepNumber: 1,
              totalSteps: 2,
              failedStepTitle: "Lint",
              failureReason: "Cache stale",
              proposedStepTitle: "Clear cache and re-run lint",
              proposedToolName: "run_command",
              proposedCommandPreview: "npm run lint",
              recoveryAttempt: 1,
              maxAttempts: 2,
              sensitive: false,
              pcOnly: false,
              status: "pending",
              createdAt: "2026-12-08T00:00:00Z",
            },
          ],
          items: [],
          updatedAt: "2026-12-08T00:00:00Z",
        },
      },
    ]);
    await settle();

    // The question is in front; it is put away to see the line about the talk on the PC.
    page.byId("ask-sheet").close();
    page.byId("handoff-claim").click();
    await settle();
    const kept = "This talk stays on your PC, because something in it must not leave it.";
    expect(page.byId("handoff-banner-meta").textContent).toBe(kept);
    expect(page.byId("handoff-sheet").open).toBe(false);

    // A talk that was followed and may no longer leave the PC is taken off the screen.
    stream.send({ type: "thread-mirror", turn: turn("t-1", "Something that was fine") });
    await settle();
    expect(page.byId("handoff-thread").children).toHaveLength(1);
    page.byId("handoff-refresh").click();
    await settle();
    expect(page.byId("handoff-blocked-notice").hidden).toBe(false);
    expect(page.byId("handoff-blocked-notice").textContent).toBe(kept);
    expect(page.byId("handoff-live-badge").dataset["state"]).toBe("blocked");
    expect(page.byId("handoff-live-badge").textContent).toBe("Stays on your PC");
    expect(page.byId("handoff-thread").children).toHaveLength(0);

    // The PC wants to be sure who answers: it asks, and answers nothing by itself.
    page.byId("ask-open").click();
    await vi.advanceTimersByTimeAsync(800);
    const allow = (): FakeElement | undefined => page.byId("asks").all("btn-main")[0];
    allow()?.click();
    await settle();
    expect(recoveryCalls).toBe(1);
    expect(page.byId("stepup-banner").hidden).toBe(false);
    expect(page.byId("stepup-sheet").open).toBe(true);

    const bridge = (page.window as Record<string, unknown>)["AstraStationBridge"] as {
      onBiometricStepUpKey(key: string): void;
      onBiometricStepUpFailed(reason: string): void;
    };
    bridge.onBiometricStepUpFailed("Cancelled");
    await settle();
    expect(recoveryCalls).toBe(1);
    expect(page.byId("stepup-note").textContent).toBe("Cancelled");
    page.byId("stepup-biometric").click();
    bridge.onBiometricStepUpKey(KEY);
    await settle();
    expect(recoveryCalls).toBe(2);
    expect(page.byId("stepup-banner").hidden).toBe(true);
  });

  it("streams 20ms AudioWorkletNode PCM16 frames over wss://.../api/voice/stream and supports barge-in interrupt without ScriptProcessor", async () => {
    const html = stationPage("abc");
    expect(html).not.toContain("createScriptProcessor");
    expect(html).toContain("/audio-worklet.js");

    const mic = fakeMicrophone();
    const { loadedModules, wsSent, wsInstances, workletPosted, workletPort } = mic;
    const page = openPage({ paired: true, ...mic.extras });
    page.answers["POST /api/voice/ticket"] = () => ({
      status: 200,
      data: { ok: true, ticket: "ws_ticket_one_time_1234567890" },
    });
    await settle();
    await page.signIn();

    expect(page.byId("voice-hold").hidden).toBe(false);
    expect(page.byId("voice-interrupt").hidden).toBe(true);

    // Hold to talk -> loads /audio-worklet.js, fetches /api/voice/ticket, opens same-origin wss://
    page.byId("voice-hold").fire("pointerdown");
    await settle();

    expect(loadedModules).toEqual(["/audio-worklet.js"]);
    expect(wsInstances).toHaveLength(1);
    const sock = wsInstances[0];
    if (!sock) throw new Error("expected WebSocket instance");
    expect(sock.url).toBe("wss://192.168.1.20:8765/api/voice/stream");
    expect(sock.protocols).toEqual(["astra-voice-v1", "astra-ticket.ws_ticket_one_time_1234567890"]);

    // Open socket and emit a 20 ms PCM16 frame from the worklet
    sock.readyState = 1;
    sock.emit("open");
    const sampleBuf = new Int16Array(320).buffer;
    workletPort.onmessage?.({
      data: { type: "pcm16-frame", seq: 7, sampleRate: 16000, frameMs: 20, buffer: sampleBuf },
    });
    // Release -> stops worklet & mic tracks, sends JSON `end`
    await vi.advanceTimersByTimeAsync(500);
    page.byId("voice-hold").fire("pointerup");
    await settle();

    expect(mic.stoppedTracks()).toBe(1);
    expect(workletPosted).toContainEqual({ type: "stop" });
    expect(typeof wsSent[0]).toBe("string");
    expect(JSON.parse(String(wsSent[0]))).toMatchObject({
      type: "start",
      codec: "pcm16",
      sampleRate: 16000,
      frameMs: 20,
    });
    expect(wsSent[1]).toBeInstanceOf(ArrayBuffer);
    const binaryFrame = new Uint8Array(wsSent[1] as ArrayBuffer);
    expect(binaryFrame[0]).toBe(0x02);
    expect(binaryFrame[1]).toBe(7);
    expect(binaryFrame.byteLength).toBe(2 + 640);
    expect(JSON.parse(String(wsSent[2]))).toMatchObject({ type: "end" });

    // Server streams back binary audio reply -> Interrupt button appears; clicking sends barge-in `interrupt`!
    const replyPcm = new Uint8Array(2 + 640);
    replyPcm[0] = 0x02;
    replyPcm[1] = 0;
    sock.emit("message", { data: replyPcm.buffer });
    expect(page.byId("voice-interrupt").hidden).toBe(false);

    page.byId("voice-interrupt").click();
    expect(page.byId("voice-interrupt").hidden).toBe(true);
    expect(JSON.parse(String(wsSent[wsSent.length - 1]))).toMatchObject({ type: "interrupt" });
  });

  it("composites MIT sample-2d-rig SVG layers from live SSE mood/viseme events and says once, in the talk, that the PC is out of reach", async () => {
    const drawn: string[] = [];
    class FakeImage {
      decoding = "async";
      complete = false;
      naturalWidth = 0;
      width = 0;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      private _src = "";
      get src(): string {
        return this._src;
      }
      set src(url: string) {
        this._src = url;
        this.complete = true;
        this.naturalWidth = 512;
        this.width = 512;
        if (this.onload) this.onload();
      }
    }

    const page = openPage({
      paired: true,
      windowExtras: { Image: FakeImage },
    });
    const canvas = page.byId("pocket-avatar") as unknown as {
      width: number;
      height: number;
      getContext?: (kind: string) => Record<string, unknown>;
    };
    canvas.width = 220;
    canvas.height = 220;
    canvas.getContext = () => ({
      clearRect: () => undefined,
      save: () => undefined,
      restore: () => undefined,
      translate: () => undefined,
      rotate: () => undefined,
      scale: () => undefined,
      drawImage: (img: { src: string }) => {
        drawn.push(img.src);
      },
      globalAlpha: 1,
    });

    await settle();
    await page.signIn();
    const stream = page.streams[0];
    if (!stream) throw new Error("expected live /events stream");
    stream.open();
    await settle();

    expect(page.byId("offline-shell-banner").hidden).toBe(true);
    expect(page.byId("pocket-stage").dataset["rig"]).toBe("sample-2d-rig");

    // She is drawn anew only when something about her changes, not around the clock.
    const still = drawn.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(drawn).toHaveLength(still);

    // On her own page she moves, and live mood + text streaming drives expr_happy.svg +
    // mouth_o.svg in exact z-order.
    page.byId("her-open").click();
    expect(page.byId("her-sheet").open).toBe(true);
    stream.sendTogether([
      { type: "mood", mood: "happy" },
      { type: "reply-start" },
      { type: "text", delta: "Hello" },
    ]);
    await settle();
    await vi.advanceTimersByTimeAsync(80);
    const lastFrame = drawn.slice(-7);
    expect(lastFrame).toEqual([
      "/assets/sample-2d-rig/layers/base.svg",
      "/assets/sample-2d-rig/layers/body.svg",
      "/assets/sample-2d-rig/layers/blush.svg",
      expect.stringMatching(/^\/assets\/sample-2d-rig\/layers\/eyes_(?:open|blink)\.svg$/),
      "/assets/sample-2d-rig/layers/brows.svg",
      "/assets/sample-2d-rig/layers/mouth_o.svg",
      "/assets/sample-2d-rig/layers/expr_happy.svg",
    ]);
    page.byId("her-sheet").close();
    const asLeft = drawn.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(drawn).toHaveLength(asLeft);

    // The stream drops: the strip in the talk says so. The banner of the sign-in screens
    // stays away, so that the same thing is not said in two places.
    stream.end();
    await settle();
    expect(page.byId("offline").hidden).toBe(false);
    expect(page.byId("offline-shell-banner").hidden).toBe(true);

    page.byId("retry").click();
    await settle();
    const retryStream = page.streams[page.streams.length - 1];
    if (!retryStream || retryStream === stream) throw new Error("expected reconnect stream");
    retryStream.open();
    await settle();
    expect(page.byId("offline").hidden).toBe(true);
  });

  it("says before signing in that the PC cannot be reached, and tries again when asked to", async () => {
    const page = openPage({ paired: true, down: true });
    await settle();
    expect(page.byId("sign").hidden).toBe(false);
    expect(page.byId("offline-shell-banner").hidden).toBe(false);
    expect(page.byId("offline-shell-text").textContent).toBe("Can't reach your PC");
    page.down = false;
    page.byId("offline-shell-retry").click();
    await settle();
    expect(page.byId("offline-shell-banner").hidden).toBe(true);
    expect(page.byId("sign-in").hidden).toBe(false);
  });
});

/** Opens the last stream asked for and greets the page on it, as the station does. */
async function greeted(page: Page, ...rest: Record<string, unknown>[]): Promise<StreamCall> {
  const stream = page.streams[page.streams.length - 1];
  if (!stream) throw new Error("the page asked for no stream");
  stream.open();
  await settle();
  stream.sendTogether([{ type: "hello", device: "Phone" }, ...rest]);
  await settle();
  return stream;
}

describe("a PC that falls asleep, and neither answers nor refuses", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const awake = async (): Promise<{ page: Page; stream: StreamCall }> => {
    const page = await openSignedIn();
    page.answers["POST /active"] = () => ({ status: 200, data: { ok: true } });
    return { page, stream: await greeted(page) };
  };
  const write = (page: Page, text: string): void => {
    page.byId("say").value = text;
    page.byId("say-form").fire("submit");
  };
  const waiting = (page: Page): string[] =>
    page
      .byId("outbox-list")
      .all("me")
      .map((one) => one.textContent);
  const count = (page: Page, path: string): number =>
    page.asked.filter((asked) => asked.path === path).length;

  it("stays connected for as long as it only says that it is still there", async () => {
    const { page } = await awake();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(page.streams).toHaveLength(1);
    expect(page.byId("link").textContent).toBe("Online");
    expect(page.byId("offline").hidden).toBe(true);
    // An open page asks for nothing by itself.
    expect(count(page, "/manifest.webmanifest")).toBe(0);
  });

  it("is noticed when two of its signs are missing: asked anew first, and gone when that is not answered", async () => {
    const { page } = await awake();
    page.asleep = true;
    await vi.advanceTimersByTimeAsync(59_000);
    expect(page.streams).toHaveLength(1);
    expect(page.byId("link").textContent).toBe("Online");
    await vi.advanceTimersByTimeAsync(1000);
    expect(page.streams).toHaveLength(2);
    expect(page.streams[0]?.readerCancelled).toBe(true);
    expect(page.byId("link").textContent).toBe("Connecting");
    await vi.advanceTimersByTimeAsync(9999);
    expect(page.byId("offline").hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(page.byId("link").textContent).toBe("Can't reach your PC");
    expect(page.byId("offline").hidden).toBe(false);
    expect(page.byId("offline-words").textContent).toBe("Your PC may be off or asleep");
    // Each further try ends as well, and the next one is made.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(page.streams.length).toBeGreaterThan(4);
    expect(page.streams.length).toBeLessThan(9);
    page.asleep = false;
    page.byId("retry").click();
    await greeted(page);
    expect(page.byId("link").textContent).toBe("Online");
    expect(page.byId("offline").hidden).toBe(true);
  });

  it("does not hold on to a message: it waits in the talk, and goes out once when the PC is back", async () => {
    const { page } = await awake();
    page.asleep = true;
    write(page, "are you there");
    await vi.advanceTimersByTimeAsync(9999);
    expect(waiting(page)).toEqual([]);
    expect(page.byId("say").value).toBe("are you there");
    await vi.advanceTimersByTimeAsync(1);
    expect(waiting(page)).toEqual(["are you there"]);
    expect(page.byId("say").value).toBe("");
    expect(page.byId("offline").hidden).toBe(false);
    expect(page.byId("link").textContent).toBe("Can't reach your PC");
    write(page, "one more");
    expect(waiting(page)).toEqual(["are you there", "one more"]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(count(page, "/say")).toBe(1);

    page.asleep = false;
    page.byId("retry").click();
    await greeted(page);
    await settle();
    const sent = page.asked.filter((asked) => asked.path === "/say").map((asked) => asked.body);
    expect(sent.map((body) => body["text"])).toEqual([
      "are you there",
      "are you there",
      "one more",
    ]);
    // The PC may have had it before it fell asleep, and knows it by this.
    expect(sent[1]?.["id"]).toBe(sent[0]?.["id"]);
    expect(waiting(page)).toEqual([]);
  });

  it("is not called gone while it still says something: the message is tried again later", async () => {
    const { page, stream } = await awake();
    page.asleep = true;
    write(page, "hello");
    await vi.advanceTimersByTimeAsync(5000);
    stream.send({ type: "mood", mood: "happy" });
    await vi.advanceTimersByTimeAsync(5000);
    expect(waiting(page)).toEqual(["hello"]);
    expect(page.byId("offline").hidden).toBe(true);
    expect(page.streams).toHaveLength(1);
    page.asleep = false;
    await vi.advanceTimersByTimeAsync(3000);
    await settle();
    expect(waiting(page)).toEqual([]);
    expect(count(page, "/say")).toBe(2);
  });

  it("waits for something that takes its time while the PC is there", async () => {
    const { page } = await awake();
    let done: (reply: Reply) => void = () => undefined;
    page.answers["POST /api/command"] = () => ({ status: 200, data: {} });
    page.late["POST /api/command"] = new Promise((resolve) => (done = resolve));
    page.byId("pc-open").click();
    await vi.advanceTimersByTimeAsync(55_000);
    expect(count(page, "/manifest.webmanifest")).toBe(1);
    expect(page.byId("pc-note").textContent).toBe("Asking your PC");
    expect(page.byId("link").textContent).toBe("Online");
    done({ status: 200, data: { result: { uptimeMs: 7_200_000, activeTasks: 0 } } });
    await settle();
    expect(page.byId("pc-note").textContent).toBe("");
    expect(page.byId("pc-facts").textContent).toContain("2 hours");
  });

  it("is looked for at once when the page comes back in front after a long silence", async () => {
    const { page } = await awake();
    page.setHidden(true);
    // The phone slept as well: its clock went on, its timers did not.
    vi.setSystemTime(Date.now() + 3_600_000);
    page.setHidden(false);
    expect(page.streams).toHaveLength(2);
    await greeted(page);
    page.setHidden(true);
    await vi.advanceTimersByTimeAsync(30_000);
    page.setHidden(false);
    expect(page.streams).toHaveLength(2);
  });

  it("says so before signing in too", async () => {
    const page = openPage({ paired: true });
    page.asleep = true;
    await settle();
    page.byId("account-check").click();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(page.byId("account-note").textContent).toContain("Your PC did not answer.");
  });
});

describe("her words on the page", () => {
  const all = (root: FakeElement): FakeElement[] =>
    root.children.flatMap((child) => [child, ...all(child)]);
  const tags = (root: FakeElement, tag: string): FakeElement[] =>
    all(root).filter((one) => one.tagName === tag);

  /** What stands on the page after she wrote this, in pieces as the brain gives them. */
  const reply = async (text: string, cut = 7): Promise<{ page: Page; words: FakeElement }> => {
    const page = await openSignedIn();
    const pieces: Record<string, unknown>[] = [{ type: "reply-start" }];
    for (let at = 0; at < text.length; at += cut) {
      pieces.push({ type: "text", delta: text.slice(at, at + cut) });
    }
    await greeted(page, ...pieces, { type: "reply-end" });
    const words = page.byId("thread").all("rich").at(-1);
    if (!words) throw new Error("nothing of the reply is shown");
    return { page, words };
  };

  it("reads headings, lists, tables, quotes and code as what they are", async () => {
    const { words } = await reply(
      [
        "# Backups",
        "",
        "All **three** ran, *mostly*. See `cron.log`.",
        "",
        "1. Photos",
        "2. Mail",
        "   - only the inbox",
        "",
        "| Disk | Free |",
        "| --- | ---: |",
        "| tank | 1.2 TB |",
        "",
        "> The third one was slow.",
        "",
        "```bash",
        "rsync -a --delete ~/photos nas:/tank",
        "```",
      ].join("\n"),
    );
    expect(words.children.map((one) => one.tagName)).toEqual([
      "H2",
      "P",
      "OL",
      "DIV",
      "BLOCKQUOTE",
      "DIV",
    ]);
    expect(tags(words, "STRONG").map((one) => one.textContent)).toEqual(["three"]);
    expect(tags(words, "EM").map((one) => one.textContent)).toEqual(["mostly"]);
    expect(tags(words, "CODE").map((one) => one.textContent)).toEqual(["cron.log"]);
    expect(tags(words, "UL")[0]?.textContent).toBe("only the inbox");
    expect(tags(words, "TH").map((one) => one.getAttribute("scope"))).toEqual(["col", "col"]);
    expect(tags(words, "TD").map((one) => one.className)).toEqual(["", "num"]);
    expect(words.all("code-head")[0]?.textContent).toBe("TerminalCopy");
    expect(tags(words, "PRE")[0]?.textContent).toBe("rsync -a --delete ~/photos nas:/tank");
  });

  it("copies the code as it is, and says when that did not work", async () => {
    const copied: string[] = [];
    let works = true;
    const page = openPage({
      paired: true,
      navigatorExtras: {
        clipboard: {
          writeText: (text: string) => {
            if (!works) return Promise.reject(new Error("not allowed"));
            copied.push(text);
            return Promise.resolve();
          },
        },
      },
    });
    await settle();
    await page.signIn();
    await greeted(
      page,
      { type: "reply-start" },
      { type: "text", delta: "```\nls -la\n  *not a list*\n```" },
      { type: "reply-end" },
    );
    const button = page.byId("thread").all("code-copy")[0];
    button?.click();
    await settle();
    expect(copied).toEqual(["ls -la\n  *not a list*"]);
    expect(button?.textContent).toBe("Copied");
    works = false;
    button?.click();
    await settle();
    expect(button?.textContent).toBe("Could not copy");
  });

  it("makes no element out of markup, and fetches nothing that a reply names", async () => {
    const sly =
      '<img src="https://evil.example/x.png" onerror="alert(1)"><script>alert(2)</script>' +
      "\n\n![a cat](https://evil.example/cat.png)\n\n[your bank](https://evil.example/login)" +
      "\n\n[run](javascript:alert(3)) [read](file:///etc/passwd) [data](data:text/html,x)";
    const { page, words } = await reply(sly);
    const made = new Set(all(words).map((one) => one.tagName));
    for (const tag of ["IMG", "SCRIPT", "IFRAME", "OBJECT", "FORM", "INPUT", "STYLE"]) {
      expect(made.has(tag), tag).toBe(false);
    }
    expect(words.textContent).toContain('<img src="');
    expect(words.textContent).toContain("<script>alert(2)</script>");
    // What cannot be opened safely is no link at all, and stays readable.
    expect(words.textContent).toContain("[run](javascript:alert(3))");
    const links = tags(words, "A");
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect(link.getAttribute("href")).toMatch(/^https:\/\/evil\.example\//);
      expect(link.getAttribute("rel")).toBe("noopener noreferrer");
      expect(link.getAttribute("target")).toBe("_blank");
    }
    // Where a link leads is said beside her words for it.
    expect(words.textContent).toContain("your bank (evil.example)");
    // A picture is a link that has to be tapped.
    expect(words.textContent).toContain("a cat (evil.example)");
    expect(page.asked.some((asked) => /evil/.test(asked.path))).toBe(false);
  });

  it("shows the real host whenever the address does not show it plainly", async () => {
    const { words } = await reply(
      [
        "See https://example.org/a?b=1 and HTTPS://Example.org:443/c",
        "",
        "https://\u0430pple.com/id",
        "",
        "https://apple.com@evil.example/id",
        "",
        "[https://apple.com](https://evil.example/)",
        "",
        "[\u202egro.knab](https://evil.example/login) for the rest",
      ].join("\n"),
    );
    expect(words.all("to").map((one) => one.textContent)).toEqual([
      "(xn--pple-43d.com)",
      "(evil.example)",
      "(evil.example)",
      "(evil.example)",
    ]);
    // Signs that turn the reading direction stay inside the link and never reach the host.
    expect(
      words.all("to").some((one) => /[\u202a-\u202e\u2066-\u2069]/.test(one.textContent)),
    ).toBe(false);
    expect(STATION_STYLE).toMatch(/\.rich a,\s*\.rich \.to \{\s*unicode-bidi: isolate;/);
  });

  it("does not open a link in the app's window, which shows nothing but her page", async () => {
    const copied: string[] = [];
    const page = openPage({
      paired: true,
      navigatorExtras: {
        userAgent: "Mozilla/5.0 (Linux; Android 16) Mobile AstraNaviApp/1",
        clipboard: { writeText: (text: string) => (copied.push(text), Promise.resolve()) },
      },
    });
    await settle();
    await page.signIn();
    await greeted(
      page,
      { type: "reply-start" },
      { type: "text", delta: "Look at https://example.org/a." },
      { type: "reply-end" },
    );
    const link = tags(page.byId("thread"), "A")[0];
    let stayed = false;
    link?.fire("click", { preventDefault: () => (stayed = true) });
    await settle();
    expect(stayed).toBe(true);
    expect(copied).toEqual(["https://example.org/a"]);
    expect(page.byId("news").textContent).toContain("Link copied");
  });

  it("keeps what already stands while more of the reply arrives", async () => {
    const page = await openSignedIn();
    const stream = await greeted(
      page,
      { type: "reply-start" },
      { type: "text", delta: "First paragraph.\n\nSecond" },
    );
    const words = page.byId("thread").all("rich")[0];
    const first = words?.children[0];
    expect(first?.textContent).toBe("First paragraph.");
    stream.send({ type: "text", delta: " paragraph, longer now." });
    await settle();
    expect(words?.children).toHaveLength(2);
    expect(words?.children[0]).toBe(first);
    expect(words?.children[1]?.textContent).toBe("Second paragraph, longer now.");
  });

  it("puts what the user wrote on the page exactly as it was written", async () => {
    const page = await openSignedIn();
    await greeted(page, { type: "said", text: "# not a heading *at all* <b>x</b>", from: "Phone" });
    const mine = page.byId("thread").all("me")[0];
    expect(mine?.textContent).toBe("# not a heading *at all* <b>x</b>");
    expect(tags(page.byId("thread"), "H2")).toHaveLength(0);
  });
});

describe("talking to her from the page", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const inApp = async (): Promise<{ page: Page; did: string[]; told: string[] }> => {
    const did: string[] = [];
    const told: string[] = [];
    const app = Object.assign(fakeApp(), {
      canRecordVoice: () => true,
      startVoice: () => void did.push("start"),
      stopVoice: () => void did.push("stop"),
      cancelVoice: () => void did.push("cancel"),
      notifyPttState: (state: string) => void told.push(state),
    });
    const page = openPage({ paired: true, app });
    await settle();
    await page.signIn();
    await greeted(page);
    page.answers["POST /active"] = () => ({ status: 200, data: { ok: true } });
    return { page, did, told };
  };
  const bridge = (page: Page): { startTalking(): boolean } =>
    (page.window as Record<string, unknown>)["AstraStationBridge"] as { startTalking(): boolean };

  it("goes on listening after a short tap, until the arrow is tapped", async () => {
    const { page, did, told } = await inApp();
    page.byId("voice-hold").fire("pointerdown");
    await vi.advanceTimersByTimeAsync(120);
    page.byId("voice-hold").fire("pointerup");
    // The click that a browser sends after every tap is not a second tap.
    page.byId("voice-hold").click();
    expect(did).toEqual(["start"]);
    expect(page.byId("hearing").hidden).toBe(false);
    expect(page.byId("hearing-hint").textContent).toBe("Tap the arrow when you're done.");
    expect(page.byId("activity").textContent).toBe("Listening");
    // The app shows the same on its widget and the watch.
    expect(told).toEqual(["listening"]);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(page.byId("hearing-time").textContent).toBe("0:45");
    page.byId("voice-send").click();
    expect(did).toEqual(["start", "stop"]);
    expect(page.byId("hearing").hidden).toBe(true);
    expect(told).toEqual(["listening", "idle"]);
  });

  it("sends when a held button is let go", async () => {
    const { page, did } = await inApp();
    page.byId("voice-hold").fire("pointerdown");
    expect(page.byId("hearing-hint").textContent).toBe("Let go when you're done.");
    await vi.advanceTimersByTimeAsync(900);
    page.byId("voice-hold").fire("pointerup");
    page.byId("voice-hold").click();
    expect(did).toEqual(["start", "stop"]);
    expect(page.byId("hearing").hidden).toBe(true);
  });

  it("works from a keyboard and a screen reader, which only click", async () => {
    const { page, did } = await inApp();
    page.byId("voice-hold").click();
    expect(did).toEqual(["start"]);
    page.byId("voice-cancel").click();
    expect(did).toEqual(["start", "cancel"]);
    expect(page.byId("hearing").hidden).toBe(true);
    expect(page.asked.some((asked) => asked.path === "/voice")).toBe(false);
  });

  it("throws away what was heard when the finger is taken off by the phone, or the session ends", async () => {
    const { page, did } = await inApp();
    page.byId("voice-hold").fire("pointerdown");
    await vi.advanceTimersByTimeAsync(2000);
    page.byId("voice-hold").fire("pointercancel");
    expect(did).toEqual(["start", "cancel"]);
    page.byId("voice-hold").click();
    page.streams[0]?.send({ type: "signed-out" });
    await settle();
    expect(did).toEqual(["start", "cancel", "start", "cancel"]);
    expect(page.byId("hearing").hidden).toBe(true);
  });

  const lines = (page: Page): string[] =>
    page
      .byId("thread")
      .all("trouble")
      .map((one) => one.textContent);

  it("listens for a minute at a time, says so before, and sends what it heard", async () => {
    const { page, did } = await inApp();
    page.byId("voice-hold").click();
    await vi.advanceTimersByTimeAsync(49_000);
    expect(page.byId("hearing-hint").textContent).toBe("Tap the arrow when you're done.");
    await vi.advanceTimersByTimeAsync(1000);
    expect(page.byId("hearing-hint").textContent).toContain("10 seconds left");
    expect(did).toEqual(["start"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(did).toEqual(["start", "stop"]);
    expect(page.byId("hearing").hidden).toBe(true);
    expect(lines(page)).toEqual([expect.stringContaining("a minute at a time")]);
    // A finger that is still on the button changes nothing when it goes.
    page.byId("voice-hold").fire("pointerup");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(did).toEqual(["start", "stop"]);
    expect(lines(page)).toHaveLength(1);
  });

  it("stops listening and lets the microphone go when the page is left", async () => {
    const { page, did } = await inApp();
    page.setHidden(true);
    expect(did).toEqual([]);
    page.setHidden(false);
    page.byId("voice-hold").click();
    page.setHidden(true);
    expect(did).toEqual(["start", "cancel"]);
    expect(page.byId("hearing").hidden).toBe(true);
    expect(lines(page)).toEqual([expect.stringContaining("when you left this page")]);
    page.setHidden(false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(did).toEqual(["start", "cancel"]);
    expect(page.asked.some((asked) => asked.path === "/voice")).toBe(false);
  });

  /** Listening in a browser, with the socket to the PC open. */
  const inBrowser = async (): Promise<{ page: Page; mic: ReturnType<typeof fakeMicrophone> }> => {
    const mic = fakeMicrophone();
    const page = openPage({ paired: true, ...mic.extras });
    page.answers["POST /api/voice/ticket"] = () => ({
      status: 200,
      data: { ok: true, ticket: "t".repeat(30) },
    });
    await settle();
    await page.signIn();
    await greeted(page);
    page.byId("voice-hold").click();
    await settle();
    const sock = mic.wsInstances[0];
    if (!sock) throw new Error("no socket was opened");
    sock.readyState = 1;
    sock.emit("open");
    return { page, mic };
  };
  const kinds = (mic: ReturnType<typeof fakeMicrophone>): unknown[] =>
    mic.wsSent
      .filter((one): one is string => typeof one === "string")
      .map((one) => (JSON.parse(one) as Record<string, unknown>)["type"]);

  it("closes the microphone and the stream of a browser when the page is left", async () => {
    const { page, mic } = await inBrowser();
    page.setHidden(true);
    expect(mic.stoppedTracks()).toBe(1);
    expect(mic.wsInstances[0]?.readyState).toBe(3);
    // Nothing asks her to answer what was heard.
    expect(kinds(mic)).toEqual(["start"]);
  });

  /** He has said something, and the PC has begun to answer aloud. */
  const answering = async (): Promise<{
    page: Page;
    mic: ReturnType<typeof fakeMicrophone>;
    tell(message: Record<string, unknown>): void;
    speak(pieces?: number): void;
    speaks(): boolean;
  }> => {
    const { page, mic } = await inBrowser();
    const tell = (message: Record<string, unknown>): void =>
      mic.wsInstances[0]?.emit("message", { data: JSON.stringify(message) });
    const speak = (pieces = 1): void => {
      for (let i = 0; i < pieces; i += 1) {
        const frame = new Uint8Array(2 + 960);
        frame.set([0x02, i]);
        mic.wsInstances[0]?.emit("message", { data: frame.buffer });
      }
    };
    tell({ type: "started", replyCodec: "pcm16", replySampleRate: 24_000 });
    page.byId("voice-send").click();
    await settle();
    speak(3);
    return { page, mic, tell, speak, speaks: () => !page.byId("voice-interrupt").hidden };
  };

  it("plays her voice as what the PC says it is, and lets go of the loudspeaker after it", async () => {
    const { page, mic, tell, speaks } = await answering();
    expect(JSON.parse(String(mic.wsSent[0]))).toMatchObject({
      replyCodec: "pcm16",
      replySampleRate: 24_000,
    });
    expect(mic.sounds.map((sound) => sound.rate)).toEqual([24_000, 24_000, 24_000]);
    expect([speaks(), page.byId("activity").textContent, mic.openContexts()]).toEqual([
      true,
      "Speaking",
      1,
    ]);
    // All of it has arrived, but not all of it is heard.
    tell({ type: "reply-end", reply: "Ten minutes." });
    mic.sounds[0]?.end();
    mic.sounds[1]?.end();
    expect([speaks(), mic.openContexts()]).toEqual([true, 1]);
    mic.sounds[2]?.end();
    expect([speaks(), mic.openContexts()]).toEqual([false, 0]);
    expect(mic.sounds.some((sound) => sound.stopped)).toBe(false);
    expect(kinds(mic)).toEqual(["start", "end"]);
  });

  it("stops her voice when the page is left, and does not take it up again", async () => {
    const { page, mic, speak, speaks } = await answering();
    page.setHidden(true);
    expect(mic.sounds.every((sound) => sound.stopped)).toBe(true);
    expect([speaks(), mic.openContexts()]).toEqual([false, 0]);
    // The PC makes no more of it, and nothing was being said by him that could be lost.
    expect(kinds(mic)).toEqual(["start", "end", "interrupt"]);
    expect(lines(page)).toEqual([]);
    page.setHidden(false);
    speak(2);
    expect(mic.sounds).toHaveLength(3);
    expect(speaks()).toBe(false);
  });

  it("says nothing aloud to a page that was left before she answered", async () => {
    const { page, mic, tell, speak, speaks } = await answering();
    for (const sound of mic.sounds) sound.end();
    page.byId("voice-hold").click();
    await settle();
    tell({ type: "started", replyCodec: "pcm16", replySampleRate: 24_000 });
    page.byId("voice-send").click();
    await settle();
    page.setHidden(true);
    // What he said is still hers to answer: only the sound of it is not wanted.
    expect(kinds(mic).slice(2)).toEqual(["start", "end"]);
    speak(4);
    expect(kinds(mic).slice(2)).toEqual(["start", "end", "interrupt"]);
    page.setHidden(false);
    speak(2);
    expect([mic.sounds.length, speaks(), mic.openContexts()]).toEqual([3, false, 0]);
  });

  it("drops what is on its way of a reply he talks into, and plays the next one", async () => {
    const { page, mic, tell, speak, speaks } = await answering();
    page.byId("voice-interrupt").click();
    speak(2);
    expect([mic.sounds.length, speaks()]).toEqual([3, false]);
    page.byId("voice-hold").click();
    await settle();
    speak(1);
    tell({ type: "interrupted" });
    expect(mic.sounds).toHaveLength(3);
    tell({ type: "started", replyCodec: "pcm16", replySampleRate: 16_000 });
    page.byId("voice-send").click();
    await settle();
    speak(2);
    expect(mic.sounds.slice(3).map((sound) => [sound.rate, sound.stopped])).toEqual([
      [16_000, false],
      [16_000, false],
    ]);
    expect(speaks()).toBe(true);
  });

  it("ends in one plain sentence when the PC says that the minute is full", async () => {
    const { page, mic } = await inBrowser();
    const turnId = (JSON.parse(String(mic.wsSent[0])) as { turnId: string }).turnId;
    const full = (turn: string): void =>
      mic.wsInstances[0]?.emit("message", {
        data: JSON.stringify({
          type: "error",
          code: "utterance-too-long",
          turnId: turn,
          error: "Voice utterance exceeded maximum streaming buffer.",
        }),
      });
    // One that belongs to what was said before does not end this.
    full("pwa-before");
    expect(page.byId("hearing").hidden).toBe(false);
    for (let frame = 0; frame < 50; frame += 1) full(turnId);
    expect(page.byId("hearing").hidden).toBe(true);
    expect(mic.stoppedTracks()).toBe(1);
    // What fitted in is still hers to answer.
    expect(kinds(mic)).toEqual(["start", "end"]);
    expect(lines(page)).toEqual([expect.stringContaining("a minute at a time")]);
  });

  /** Speaks one sentence in a browser and sends it; the PC has it and has not answered yet. */
  const spoken = async (): Promise<{
    page: Page;
    mic: ReturnType<typeof fakeMicrophone>;
    tell(message: Record<string, unknown>): void;
    sound(): void;
  }> => {
    const { page, mic } = await inBrowser();
    page.byId("voice-send").click();
    expect(page.byId("activity").textContent).toBe("Understanding you");
    const sock = mic.wsInstances[0];
    return {
      page,
      mic,
      tell: (message) => sock?.emit("message", { data: JSON.stringify(message) }),
      sound: () => {
        const chunk = new Uint8Array(2 + 640);
        chunk[0] = 0x02;
        sock?.emit("message", { data: chunk.buffer });
      },
    };
  };

  it("says that it did not reach her when the voice connection is lost before anything came of it", async () => {
    for (const how of ["close", "error"]) {
      const { page, mic } = await spoken();
      mic.wsInstances[0]?.emit(how);
      expect(page.byId("activity").textContent).toBe("");
      expect(lines(page)).toEqual(["That did not reach her. Say it again."]);
      // The other connection broke with it: what stands at the end of the talk stays there.
      page.streams[0]?.end();
      page.byId("retry").click();
      await greeted(page, { type: "recent", exchanges: [{ said: "before", reply: "Yes." }] });
      expect(lines(page)).toEqual(["That did not reach her. Say it again."]);
      expect(page.byId("thread").lastChild?.textContent).toBe(
        "That did not reach her. Say it again.",
      );
    }
  });

  it("says nothing of the kind once she has heard it, or when nothing was said", async () => {
    const heard = await spoken();
    heard.page.streams[0]?.send({ type: "said", text: "What time is it?", from: "Phone" });
    await settle();
    expect(heard.page.byId("activity").textContent).toBe("");
    heard.mic.wsInstances[0]?.emit("close");
    expect(lines(heard.page)).toEqual([]);

    const quiet = await inBrowser();
    quiet.page.byId("voice-cancel").click();
    quiet.mic.wsInstances[0]?.emit("close");
    expect(lines(quiet.page)).toEqual([]);
  });

  it("says when there were no words in it, and only then", async () => {
    const { page, tell } = await spoken();
    tell({ type: "reply-end", turnId: "t" });
    expect(page.byId("activity").textContent).toBe("");
    expect(lines(page)).toEqual(["That could not be heard. Say it again."]);

    const understood = await spoken();
    understood.tell({ type: "transcript", turnId: "t", transcript: "Hello" });
    understood.tell({ type: "reply-end", turnId: "t", transcript: "Hello" });
    expect(lines(understood.page)).toEqual([]);
    expect(understood.page.byId("activity").textContent).toBe("");
  });

  it("shows that she speaks as soon as her voice plays", async () => {
    const { page, tell, sound } = await spoken();
    page.streams[0]?.sendTogether([
      { type: "said", text: "What time is it?", from: "Phone" },
      { type: "reply-start" },
      { type: "text", delta: "Ten past nine." },
      { type: "reply-end" },
    ]);
    await settle();
    sound();
    expect(page.byId("activity").textContent).toBe("Speaking");
    expect(page.byId("mark").dataset["state"]).toBe("speaking");
    tell({ type: "reply-end", turnId: "t", transcript: "What time is it?" });
    expect(lines(page)).toEqual([]);

    // Also when nothing told before that she understood.
    const only = await spoken();
    only.sound();
    expect(only.page.byId("activity").textContent).toBe("Speaking");
  });

  it("goes on saying that she thinks after the voice connection has done its part", async () => {
    const { page, tell } = await spoken();
    page.streams[0]?.sendTogether([
      { type: "said", text: "Tell me a story", from: "Phone" },
      { type: "status", state: "thinking" },
    ]);
    await settle();
    tell({ type: "transcript", turnId: "t", transcript: "Tell me a story" });
    tell({ type: "reply-end", turnId: "t", transcript: "Tell me a story" });
    expect(page.byId("activity").textContent).toBe("Thinking");
  });

  it("tells that spoken words went nowhere when the PC fell asleep", async () => {
    const { page, mic } = await spoken();
    page.asleep = true;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(page.byId("offline").hidden).toBe(false);
    expect(page.byId("activity").textContent).toBe("");
    expect(mic.wsInstances[0]?.readyState).toBe(3);
    expect(lines(page)).toEqual(["That did not reach her. Say it again."]);
  });

  it("claims to have heard nothing when the microphone was never opened", async () => {
    const mic = fakeMicrophone();
    mic.extras.navigatorExtras["mediaDevices"] = {
      getUserMedia: () => new Promise(() => undefined),
    };
    const page = openPage({ paired: true, ...mic.extras });
    await settle();
    await page.signIn();
    await greeted(page);
    page.byId("voice-hold").click();
    await vi.advanceTimersByTimeAsync(61_000);
    expect(page.byId("hearing").hidden).toBe(true);
    expect(lines(page)).toEqual([expect.stringContaining("The microphone did not open.")]);
  });

  it("starts for the app when it can, and says honestly when it did not", async () => {
    const { page, did } = await inApp();
    page.byId("menu-open").click();
    expect(page.byId("sheet").open).toBe(true);
    expect(bridge(page).startTalking()).toBe(true);
    expect(page.byId("sheet").open).toBe(false);
    expect(page.byId("hearing").hidden).toBe(false);
    expect(did).toEqual(["start"]);
    // Already listening: not a second time.
    expect(bridge(page).startTalking()).toBe(false);
    page.byId("voice-cancel").click();
    // She is answering.
    page.streams[0]?.send({ type: "status", state: "thinking" });
    await settle();
    expect(bridge(page).startTalking()).toBe(false);
    page.streams[0]?.send({ type: "status", state: "idle" });
    await settle();
    // Signed out: the app hears "no" and nothing listens.
    page.byId("sign-out").click();
    await settle();
    expect(bridge(page).startTalking()).toBe(false);
    expect(did).toEqual(["start", "cancel"]);

    const bare = await openSignedIn();
    await greeted(bare);
    expect(bridge(bare).startTalking()).toBe(false);
    const locked = openPage({ paired: true });
    await settle();
    expect(bridge(locked).startTalking()).toBe(false);
  });
});

describe("her pictures on the page", () => {
  const AT = "/api/avatar/pictures/";
  let released: string[];
  beforeEach(() => {
    released = [];
    let count = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:her-${++count}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => void released.push(url));
  });
  afterEach(() => vi.restoreAllMocks());

  const withPictures = (): Page => {
    const page = openPage({ paired: true });
    page.answers = new Proxy(page.answers, {
      get: (known, key: string) =>
        key.startsWith(`GET ${AT}`)
          ? () => ({ status: 200, data: { blob: "a picture" } })
          : known[key],
    });
    return page;
  };
  const fetched = (page: Page): Asked[] => page.asked.filter((asked) => asked.path.startsWith(AT));
  const shown = (page: Page): FakeElement[] =>
    page.byId("mark").children.filter((one) => one.tagName === "IMG");

  it("asks for none before signing in, and for none when the PC says it has none to give", async () => {
    const page = withPictures();
    await settle();
    expect(fetched(page)).toEqual([]);
    await page.signIn();
    await greeted(page, { type: "pictures", pictures: false });
    expect(fetched(page)).toEqual([]);
    expect(shown(page)).toHaveLength(0);
    expect(page.byId("mark-drawn").hidden).toBe(false);
  });

  it("asks with both keys, shows them in place of the drawing, and drops them when the character changes", async () => {
    const page = withPictures();
    await settle();
    await page.signIn();
    const stream = await greeted(page, { type: "pictures", pictures: true });
    await settle();
    expect(fetched(page).length).toBeGreaterThan(0);
    for (const asked of fetched(page)) {
      expect(asked.headers["Authorization"]).toBe("Bearer token-of-this-device");
      expect(asked.headers["X-Session"]).toBe(SESSION);
      expect(asked.path).toMatch(/^\/api\/avatar\/pictures\/[a-z-]+\.webp$/);
    }
    // One request for one picture, however often she is drawn.
    const paths = fetched(page).map((asked) => asked.path);
    expect(new Set(paths).size).toBe(paths.length);
    expect(shown(page)).toHaveLength(1);
    expect(page.byId("mark-drawn").hidden).toBe(true);

    stream.send({ type: "pictures", pictures: false });
    await settle();
    expect(shown(page)).toHaveLength(0);
    expect(page.byId("mark-drawn").hidden).toBe(false);
    expect(released).toHaveLength(paths.length);
  });

  it("asks only for what is seen: no large picture while the talk goes on", async () => {
    const hello = { type: "hello", device: "Phone", pictures: true };
    const names = (page: Page): string[] =>
      fetched(page).map((asked) => asked.path.slice(AT.length));
    const talking = withPictures();
    await settle();
    await talking.signIn();
    await greeted(talking, hello, {
      type: "recent",
      exchanges: [{ said: "Hi", reply: "Hello!", at: "2026-12-08T00:00:00Z" }],
    });
    expect(names(talking)).toEqual(["face-neutral.webp"]);
    const first = withPictures();
    await settle();
    await first.signIn();
    await greeted(first, hello, { type: "recent", exchanges: [] });
    expect(names(first)).toEqual(["face-neutral.webp", "full-neutral.webp"]);
  });

  it("keeps the drawing for a picture that did not come, and asks again on the next connection only", async () => {
    let up = false;
    const page = openPage({ paired: true });
    page.answers = new Proxy(page.answers, {
      get: (known, key: string) =>
        key.startsWith(`GET ${AT}`)
          ? () => (up ? { status: 200, data: { blob: "a picture" } } : { status: 503, data: {} })
          : known[key],
    });
    await settle();
    await page.signIn();
    const stream = await greeted(page, { type: "pictures", pictures: true });
    await settle();
    const first = fetched(page).length;
    expect(first).toBeGreaterThan(0);
    stream.sendTogether([
      { type: "status", state: "thinking" },
      { type: "status", state: "idle" },
    ]);
    await settle();
    expect(shown(page)).toHaveLength(0);
    expect(page.byId("mark-drawn").hidden).toBe(false);
    const again = fetched(page).filter((asked) => asked.path === fetched(page)[0]?.path);
    expect(again).toHaveLength(1);

    up = true;
    stream.sendTogether([
      { type: "hello", device: "Phone", pictures: true },
      { type: "recent", exchanges: [] },
    ]);
    await settle();
    expect(shown(page)).toHaveLength(1);
    expect(page.byId("mark-drawn").hidden).toBe(true);
  });

  it("keeps nothing of a picture that arrives after the session has ended", async () => {
    let arrive: (blob: string) => void = () => undefined;
    const slow = new Promise<string>((resolve) => (arrive = resolve));
    const page = openPage({ paired: true });
    page.answers[`GET ${AT}face-neutral.webp`] = () => ({ status: 200, data: { blob: slow } });
    await settle();
    await page.signIn();
    await greeted(page, { type: "pictures", pictures: true });
    expect(fetched(page).map((asked) => asked.path)).toContain(`${AT}face-neutral.webp`);
    page.byId("sign-out").click();
    await settle();
    arrive("late");
    await settle();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(shown(page)).toHaveLength(0);
  });

  it.each([
    ["signing out", (page: Page) => page.byId("sign-out").click()],
    [
      "forgetting the pairing",
      (page: Page) => {
        page.byId("forget").click();
        page.byId("forget").click();
      },
    ],
    ["the PC ending the session", (page: Page) => page.streams[0]?.send({ type: "signed-out" })],
  ])("lets go of them on %s, and writes them nowhere", async (_how, end) => {
    const page = withPictures();
    await settle();
    await page.signIn();
    await greeted(page, { type: "pictures", pictures: true });
    await settle();
    const count = fetched(page).length;
    expect(count).toBeGreaterThan(0);
    end(page);
    await settle();
    expect(released).toHaveLength(count);
    expect(shown(page)).toHaveLength(0);
    expect(page.byId("mark-drawn").hidden).toBe(false);
    expect([...page.storedEver.values()].flat().join(" ")).not.toContain("blob:");
    const html = stationPage("abc");
    expect(html).not.toMatch(/\bcaches\.(?:open|match)|indexedDB/);
  });
});

describe("one line above the message box, and the sheets", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const strips = ["ask-strip", "camera-strip", "offline", "handoff-banner", "task-strip", "app-hint"];
  const shown = (page: Page): string[] => strips.filter((id) => !page.byId(id).hidden);
  const task = {
    id: "m-a1b2c3",
    title: "Deploy release",
    goal: "Deploy release",
    state: "running",
    steps: [],
    thread: [],
  };
  const question = { id: "Qm9yZWQtb2YtdGhpcy0x", title: "Restart it?", command: "reboot", where: "nas" };
  const photo = {
    type: "camera-request",
    requestId: "cam_req_0123456789abcdef",
    nonce: "n",
    purpose: "snapshot",
    expiresAt: Date.now() + 60_000,
  };
  const talk = { id: "handoff_ticket_1234", missionTitle: "Release", expiresAt: Date.now() + 300_000 };

  it("shows one at a time, the most urgent first", async () => {
    const page = await openSignedIn();
    const stream = await greeted(page);
    expect(shown(page)).toEqual([]);
    const now = async (message: Record<string, unknown>): Promise<string[]> => {
      stream.send(message);
      await settle();
      return shown(page);
    };
    expect(await now({ type: "pinned-mission", mission: task })).toEqual(["task-strip"]);
    expect(await now({ type: "handoff-ready", ticket: talk })).toEqual(["handoff-banner"]);
    expect(await now(photo)).toEqual(["camera-strip"]);
    expect(await now({ type: "approval", card: question })).toEqual(["ask-strip"]);
    // Asked at the PC itself: said here, with nothing to answer it.
    expect(await now({ type: "approval-gone", id: question.id })).toEqual(["camera-strip"]);
    expect(await now({ type: "needs-captain", title: "Delete the folder?" })).toEqual(["ask-strip"]);
    expect(page.byId("ask-strip-title").textContent).toBe("Answer this at your PC");
    expect(page.byId("ask-open").hidden).toBe(true);
    expect(page.byId("activity").textContent).toBe("Waiting for you");
    // She goes on: it was answered there.
    expect(await now({ type: "activity", label: "Deleting" })).toEqual(["camera-strip"]);
    expect(await now({ type: "camera-gone", requestId: photo.requestId })).toEqual(["handoff-banner"]);
    page.byId("handoff-dismiss").click();
    expect(shown(page)).toEqual(["task-strip"]);
    expect(await now({ type: "pinned-mission", mission: { ...task, state: "completed" } })).toEqual([]);
  });

  it("offers the app on an Android browser once, and not again after Later", async () => {
    const page = openPage({ paired: true });
    await settle();
    await page.signIn();
    await greeted(page, { type: "hello", device: "Phone", app: true });
    expect(shown(page)).toEqual(["app-hint"]);
    page.byId("app-hint-later").click();
    expect(shown(page)).toEqual([]);
    // It is still there for whoever looks for it.
    page.byId("menu-open").click();
    expect(page.byId("get-app").hidden).toBe(false);
    const again = openPage({ paired: true, stored: { "aichan.station.app": "later" } });
    await settle();
    await again.signIn();
    await greeted(again, { type: "hello", device: "Phone", app: true });
    expect(shown(again)).toEqual([]);
  });

  /** A page in a browser whose history is written down. */
  const withHistory = async (): Promise<{
    page: Page;
    stream: StreamCall;
    did: string[];
    goBack(): void;
  }> => {
    const heard = new Map<string, () => void>();
    const did: string[] = [];
    const goBack = (): void => heard.get("popstate")?.();
    const page = openPage({
      paired: true,
      windowExtras: { addEventListener: (type: string, run: () => void) => void heard.set(type, run) },
      history: {
        pushState: () => void did.push("push"),
        back: () => {
          did.push("back");
          goBack();
        },
      },
    });
    await settle();
    await page.signIn();
    return { page, stream: await greeted(page), did, goBack };
  };

  it("keeps the back button for the question that a new stream puts up again at once", async () => {
    const { page, stream, did, goBack } = await withHistory();
    page.byId("menu-open").click();
    stream.send({ type: "approval", card: question });
    await settle();
    // The browser says that the sheet was closed only after it is open again.
    stream.sendTogether([
      { type: "hello", device: "Phone" },
      { type: "approval", card: question },
    ]);
    await settle();
    await vi.advanceTimersByTimeAsync(10);
    expect(page.byId("ask-sheet").open).toBe(true);
    expect(did).toEqual(["push"]);
    // Back: the question first, then the settings, and only then the page.
    goBack();
    await settle();
    expect(page.byId("ask-sheet").open).toBe(false);
    expect(page.byId("ask-strip").hidden).toBe(false);
    expect(page.byId("sheet").open).toBe(true);
    expect(did).toEqual(["push", "push"]);
    goBack();
    await settle();
    expect(page.byId("sheet").open).toBe(false);
    expect(did).toEqual(["push", "push"]);
    expect(page.asked.some((asked) => asked.path === "/approve")).toBe(false);
  });

  it("closes the sheet on top with the phone's back button, and leaves the page only after that", async () => {
    const { page, stream, did, goBack } = await withHistory();
    page.byId("menu-open").click();
    stream.send({ type: "approval", card: question });
    await settle();
    expect(did).toEqual(["push"]);
    expect(page.byId("sheet").open).toBe(true);
    expect(page.byId("ask-sheet").open).toBe(true);
    goBack();
    expect(page.byId("ask-sheet").open).toBe(false);
    expect(page.byId("sheet").open).toBe(true);
    expect(did).toEqual(["push", "push"]);
    goBack();
    expect(page.byId("sheet").open).toBe(false);
    expect(page.asked.some((asked) => asked.path === "/approve")).toBe(false);
    // Closed by its own button: the step more in the history is taken back.
    page.byId("menu-open").click();
    page.byId("sheet-close").click();
    await vi.advanceTimersByTimeAsync(1);
    expect(did).toEqual(["push", "push", "push", "back"]);
  });

  it("gives every line the height its text needs, however large the phone sets it", () => {
    expect(STATION_STYLE).not.toMatch(/line-height:\s*[\d.]+px/);
  });

  it("takes the room for a line above the message box from that line, not from the header or the box", () => {
    const css = STATION_STYLE.replace(/\/\*[\s\S]*?\*\//g, "");
    const rule = (selector: string): string =>
      [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
        .filter((found) => found[1]?.trim() === selector)
        .map((found) => found[2])
        .join("\n");
    expect(rule(".app")).toContain(
      "grid-template: min-content minmax(0, 1fr) auto / minmax(0, 1fr);",
    );
    expect(rule(".foot")).toContain("flex-direction: column;");
    expect(rule(".foot")).toContain("min-height: 0;");
    expect(rule(".strip")).toContain("min-height: 0;");
    expect(rule(".strip")).toContain("overflow: hidden auto;");
    expect(rule(".composer")).toContain("flex: none;");
  });

  it("greets by the name she uses, and says nothing in its place when there is none", async () => {
    const page = await openSignedIn();
    await greeted(page, { type: "hello", device: "Phone", calls: "Sam" });
    expect(page.byId("greeting").textContent).toBe("Hi Sam, I'm here!");
    const plain = await openSignedIn();
    await greeted(plain);
    expect(plain.byId("greeting").textContent).toBe("Hi, I'm here!");
  });

  it("does not say that she is here while her PC cannot be reached", async () => {
    const page = await openSignedIn();
    const stream = await greeted(page, { type: "hello", device: "Phone", calls: "Sam" });
    expect(page.byId("greeting-words").textContent).toContain("Ask me anything");
    stream.end();
    await settle();
    expect(page.byId("greeting").textContent).toBe("Hi Sam, I can't hear you right now.");
    expect(page.byId("greeting-words").textContent).toContain("it isn't answering");
    page.byId("retry").click();
    await greeted(page, { type: "hello", device: "Phone", calls: "Sam" });
    expect(page.byId("greeting").textContent).toBe("Hi Sam, I'm here!");
    expect(page.byId("greeting-words").textContent).toContain("Ask me anything");
  });

  it("puts a suggestion into the message box, to be finished and sent by hand", async () => {
    const page = await openSignedIn();
    await greeted(page);
    const chip = new FakeElement("button");
    chip.textContent = "Remind me at 6 to call home";
    page.byId("chips").fire("click", { target: chip });
    expect(page.byId("say").value).toBe("Remind me at 6 to call home");
    expect(page.byId("send").hidden).toBe(false);
    expect(page.asked.some((asked) => asked.path === "/say")).toBe(false);
  });

  it("still has the messages that waited after the page was closed, and sends each once and in order", async () => {
    const page = openPage({
      paired: true,
      stored: {
        "aichan.station.outbox": JSON.stringify([
          { id: "1", text: "first" },
          { id: "2", text: "second" },
          { nonsense: true },
        ]),
      },
    });
    await settle();
    await page.signIn();
    expect(page.byId("outbox-list").all("me").map((one) => one.textContent)).toEqual([
      "first",
      "second",
    ]);
    await greeted(page);
    await greeted(page);
    const said = page.asked.filter((asked) => asked.path === "/say").map((asked) => asked.body["text"]);
    expect(said).toEqual(["first", "second"]);
    expect(page.byId("outbox").hidden).toBe(true);
  });

  const said = (page: Page): unknown[] =>
    page.asked.filter((asked) => asked.path === "/say").map((asked) => asked.body["text"]);

  it("lets nothing overtake a message that waits", async () => {
    const page = openPage({
      paired: true,
      stored: {
        "aichan.station.outbox": JSON.stringify([
          { id: "1", text: "first" },
          { id: "2", text: "second" },
        ]),
      },
    });
    await settle();
    await page.signIn();
    const stream = page.streams.at(-1);
    stream?.open();
    await settle();
    stream?.send({ type: "hello", device: "Phone" });
    // Typed while the two are still on their way out.
    while (said(page).length === 0) await Promise.resolve();
    page.byId("say").value = "third";
    page.byId("say-form").fire("submit");
    expect(said(page)).toEqual(["first"]);
    expect(page.byId("say").value).toBe("");
    await settle();
    expect(said(page)).toEqual(["first", "second", "third"]);
    expect(page.byId("outbox").hidden).toBe(true);
  });

  it("sends a message again under the same id when the answer did not arrive", async () => {
    const page = await openSignedIn();
    await greeted(page);
    page.answers["POST /say"] = () => {
      throw new Error("the connection broke after the PC had it");
    };
    page.byId("say").value = "one";
    page.byId("say-form").fire("submit");
    await settle();
    page.answers["POST /say"] = () => ({ status: 202, data: { ok: true } });
    await vi.advanceTimersByTimeAsync(3000);
    page.byId("say").value = "one";
    page.byId("say-form").fire("submit");
    await settle();
    const ids = page.asked
      .filter((asked) => asked.path === "/say")
      .map((asked) => String(asked.body["id"]));
    expect(ids).toHaveLength(3);
    for (const id of ids) expect(id).toMatch(/^[\w-]{8,64}$/);
    expect(ids[1]).toBe(ids[0]);
    // Written once more by hand, it is another one.
    expect(ids[2]).not.toBe(ids[0]);
  });

  it("takes over everything the app kept, also when the list is full, and loses nothing", async () => {
    const kept = Array.from({ length: 15 }, (_, at) => `web ${at + 1}`);
    const fromApp = Array.from({ length: 10 }, (_, at) => `native ${at + 1}`);
    const stored = {
      "aichan.station.outbox": JSON.stringify(kept.map((text) => ({ id: text, text }))),
    };
    const app = fakeApp();
    let queue = "[]";
    app.takeNativeOutbox = () => {
      const taken = queue;
      queue = "[]";
      return taken;
    };
    const page = openPage({ paired: true, app, stored });
    page.answers["POST /say"] = () => ({ status: 429, data: { error: "Give her a minute." } });
    await settle();
    await page.signIn();
    queue = JSON.stringify(fromApp);
    await greeted(page);
    const waiting = (shown: Page): string[] =>
      shown
        .byId("outbox-list")
        .all("me")
        .map((one) => one.textContent);
    expect(waiting(page)).toEqual([...kept, ...fromApp]);

    // Nor when the page is opened again.
    const again = openPage({
      paired: true,
      stored: {
        "aichan.station.outbox": page.storedEver.get("aichan.station.outbox")?.at(-1) ?? "",
      },
    });
    await settle();
    await again.signIn();
    expect(waiting(again)).toEqual([...kept, ...fromApp]);
    // The box still keeps what is typed on top of that.
    again.byId("say").value = "one too many";
    again.byId("say-form").fire("submit");
    expect(again.byId("say").value).toBe("one too many");
    expect(waiting(again)).toHaveLength(25);
    await greeted(again);
    for (let sent = 0; sent < 25; sent += 1) await settle();
    expect(said(again)).toEqual([...kept, ...fromApp]);
  });

  describe("in an app that keeps what waits", () => {
    interface Waiting {
      id: string;
      text: string;
    }
    /** `list` is the app's, as its own screens show and change it too. */
    function keepingApp(list: Waiting[]): FakeApp {
      return {
        ...fakeApp(),
        waitingMessages: () => JSON.stringify(list),
        keepMessage: (id, text) => {
          list.push({ id, text });
        },
        dropMessage: (id) => {
          list.splice(0, list.length, ...list.filter((one) => one.id !== id));
        },
        takeNativeOutbox: vi.fn(() => "[]"),
      };
    }
    const shown = (page: Page): string[] =>
      page
        .byId("outbox-list")
        .all("me")
        .map((one) => one.textContent);
    async function away(app: FakeApp): Promise<Page> {
      const page = openPage({ paired: true, app });
      await settle();
      await page.signIn();
      const stream = await greeted(page);
      page.down = true;
      stream.end();
      await settle();
      return page;
    }
    const write = async (page: Page, text: string): Promise<void> => {
      page.byId("say").value = text;
      page.byId("say-form").fire("submit");
      await settle();
    };

    it("leaves every message with the app, where the page of another address finds it", async () => {
      const list: Waiting[] = [];
      const app = keepingApp(list);
      const page = await away(app);
      await write(page, "remind me of the dentist");
      expect(shown(page)).toEqual(["remind me of the dentist"]);
      expect(list.map(({ text }) => text)).toEqual(["remind me of the dentist"]);
      expect(page.storedEver.get("aichan.station.outbox") ?? []).toEqual([]);

      // Nothing of the first page's own store is there at the new address.
      const { id } = list[0] ?? { id: "" };
      const moved = openPage({ paired: true, app });
      await settle();
      await moved.signIn();
      expect(shown(moved)).toEqual(["remind me of the dentist"]);
      await greeted(moved);
      expect(moved.asked.filter(({ path }) => path === "/say").map(({ body }) => body)).toEqual([
        { id, text: "remind me of the dentist" },
      ]);
      expect(list).toEqual([]);
      expect(moved.byId("outbox").hidden).toBe(true);
      expect(app.takeNativeOutbox).not.toHaveBeenCalled();
    });

    it("hands over what a page kept itself before, once", async () => {
      const list = [{ id: "from-a-screen", text: "one" }];
      const stored = { "aichan.station.outbox": JSON.stringify([{ id: "from-the-page", text: "two" }]) };
      const page = openPage({ paired: true, app: keepingApp(list), stored });
      await settle();
      expect(list).toEqual([
        { id: "from-a-screen", text: "one" },
        { id: "from-the-page", text: "two" },
      ]);
      await page.signIn();
      await greeted(page);
      expect(said(page)).toEqual(["one", "two"]);
      expect(list).toEqual([]);
    });

    it("sends nothing that was taken back on a screen of the app, and at once what was left there", async () => {
      const list: Waiting[] = [];
      const page = await away(keepingApp(list));
      for (const text of ["never send me", "send me"]) await write(page, text);
      list.shift();
      page.down = false;
      page.byId("retry").click();
      await settle();
      await greeted(page);
      expect(said(page)).toEqual(["send me"]);

      list.push({ id: "from-a-screen", text: "me too" });
      page.window["astraNaviWaiting"]?.();
      await settle();
      expect(said(page)).toEqual(["send me", "me too"]);
      expect(list).toEqual([]);
    });

    it("deletes them when the person unpairs the phone or clears the list, and not when the PC does", async () => {
      const list: Waiting[] = [];
      const page = await away(keepingApp(list));
      await write(page, "one");
      await write(page, "two");
      page.byId("outbox-clear").click();
      expect(list).toEqual([]);

      await write(page, "three");
      page.down = false;
      page.streamRefusal = { status: 401, data: { error: "This device is not paired with her." } };
      page.byId("retry").click();
      await settle();
      expect(page.byId("pair").hidden).toBe(false);
      expect(list.map(({ text }) => text)).toEqual(["three"]);

      const again = await away(keepingApp(list));
      list.push({ id: "from-a-screen", text: "four" });
      again.byId("forget").click();
      again.byId("forget").click();
      expect(list).toEqual([]);
    });
  });

  it("pushes no waiting message out for a new one", async () => {
    const items = Array.from({ length: 20 }, (_, at) => ({
      id: String(at),
      text: `message ${at}`,
    }));
    const page = openPage({
      paired: true,
      stored: { "aichan.station.outbox": JSON.stringify(items) },
    });
    await settle();
    await page.signIn();
    const stream = await greeted(page);
    for (let sent = 0; sent < 20; sent += 1) await settle();
    expect(said(page)).toHaveLength(20);
    stream.end();
    await settle();
    for (const { text } of [...items, { text: "one too many" }]) {
      page.byId("say").value = text;
      page.byId("say-form").fire("submit");
    }
    expect(
      page
        .byId("outbox-list")
        .all("me")
        .map((one) => one.textContent),
    ).toEqual(items.map((item) => item.text));
    expect(page.byId("say").value).toBe("one too many");
    expect(page.byId("thread").all("trouble")[0]?.textContent).toContain(
      "This one stays in the box.",
    );
  });

  it("tries again by itself, with growing pauses, what the PC did not take", async () => {
    const page = await openSignedIn();
    const stream = await greeted(page);
    page.answers["POST /say"] = () => ({ status: 500, data: { error: "Something went wrong." } });
    page.byId("say").value = "one";
    page.byId("say-form").fire("submit");
    await settle();
    expect(page.byId("outbox").hidden).toBe(false);
    page.answers["POST /say"] = () => ({ status: 429, data: { error: "Give her a moment." } });
    await vi.advanceTimersByTimeAsync(2999);
    expect(said(page)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(said(page)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(5999);
    expect(said(page)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(said(page)).toHaveLength(3);
    // Not a flood, however long it goes on.
    await vi.advanceTimersByTimeAsync(600_000);
    expect(said(page).length).toBeLessThan(20);
    expect(
      page
        .byId("outbox-list")
        .all("me")
        .map((one) => one.textContent),
    ).toEqual(["one"]);

    // While there is no stream from the PC nothing is tried; the next one starts it again.
    const tried = said(page).length;
    page.answers["POST /say"] = () => ({ status: 202, data: { ok: true } });
    stream.end();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(said(page)).toHaveLength(tried);
    await greeted(page);
    expect(said(page)).toHaveLength(tried + 1);
    expect(page.byId("outbox").hidden).toBe(true);
  });

  it("sends the next one that waited as soon as she has finished a reply", async () => {
    const page = await openSignedIn();
    const stream = await greeted(page);
    page.answers["POST /say"] = () => ({ status: 503, data: {} });
    page.byId("say").value = "one";
    page.byId("say-form").fire("submit");
    await settle();
    page.answers["POST /say"] = () => ({ status: 202, data: { ok: true } });
    stream.send({ type: "reply-end" });
    await settle();
    expect(said(page)).toEqual(["one", "one"]);
    expect(page.byId("outbox").hidden).toBe(true);
    // Once taken it is not sent again by the clock.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(said(page)).toHaveLength(2);
  });

  it("takes a message once, however often the arrow is tapped, and keeps what it may not send", async () => {
    const page = await openSignedIn();
    await greeted(page);
    page.byId("say").value = "hello";
    page.byId("say-form").fire("submit");
    page.byId("say-form").fire("submit");
    await settle();
    expect(page.asked.filter((asked) => asked.path === "/say")).toHaveLength(1);
    expect(page.byId("say").value).toBe("");
    page.answers["POST /say"] = () => ({ status: 429, data: { error: "Give her a minute." } });
    page.byId("say").value = "again";
    page.byId("say-form").fire("submit");
    await settle();
    expect(page.byId("say").value).toBe("again");
    expect(page.byId("thread").all("trouble")[0]?.textContent).toContain("Give her a minute.");
  });
});
