import { describe, expect, it, vi } from "vitest";

type Request = { url: string; resourceType: string };
type Answer = (result: { cancel?: boolean }) => void;

/** What the browser's resolver says of a name; a test sets it. */
const net = vi.hoisted(() => ({
  resolve: (): Promise<{ endpoints: { address: string }[] }> =>
    Promise.reject(new Error("net::ERR_NAME_NOT_RESOLVED")),
  /** How opening fails when the filter let the request pass. */
  afterwards: { code: -106, words: "ERR_INTERNET_DISCONNECTED" },
  /** Going to the empty page, once she is done with one. */
  leave: (): Promise<void> => Promise.resolve(),
  closed: 0,
}));

vi.mock("electron", () => {
  let filter: (details: Request, answer: Answer) => void = () => undefined;
  class FakeWindow {
    readonly heard = new Map<string, (...args: unknown[]) => void>();
    readonly webContents = {
      setWebRTCIPHandlingPolicy: () => undefined,
      setWindowOpenHandler: () => undefined,
      isDestroyed: () => false,
      on: (name: string, heard: (...args: unknown[]) => void) => this.heard.set(name, heard),
      once: () => undefined,
      off: (name: string) => this.heard.delete(name),
      stop: () => undefined,
      loadURL: (url: string) => {
        if (url === "about:blank") return net.leave();
        const fail = (code: number, words: string): void =>
          this.heard.get("did-fail-load")?.({}, code, words, url, true);
        filter({ url, resourceType: "mainFrame" }, ({ cancel }) => {
          // A picture of the page is stopped as well; that says nothing about the page.
          filter({ url: "http://10.0.0.7/a.png", resourceType: "image" }, () => {
            if (cancel) fail(-20, "ERR_BLOCKED_BY_CLIENT");
            else fail(net.afterwards.code, net.afterwards.words);
          });
        });
        return Promise.reject(new Error("failed"));
      },
    };
    on(): void {}
    isDestroyed(): boolean {
      return false;
    }
    hide(): void {}
    destroy(): void {
      net.closed += 1;
    }
  }
  return {
    app: { isPackaged: true, getName: () => "Astra Navi" },
    BrowserWindow: FakeWindow,
    session: {
      fromPartition: () => ({
        setPermissionRequestHandler: () => undefined,
        setPermissionCheckHandler: () => undefined,
        on: () => undefined,
        resolveHost: () => net.resolve(),
        webRequest: { onBeforeRequest: (made: typeof filter) => (filter = made) },
      }),
    },
    shell: {},
  };
});

import { BrowserDeck } from "../src/main/browser.ts";

describe("a page that her browser does not open", () => {
  /** What she is told about it. */
  const told = async (url: string): Promise<string> => {
    const deck = new BrowserDeck({ onNeedsHuman: () => undefined, isQuitting: () => false });
    const said = await deck.read(url).then(
      () => "opened",
      (error: Error) => error.message,
    );
    deck.dispose();
    return said;
  };

  it("is not blamed on a blocker of his when the name cannot be looked up", async () => {
    net.resolve = () => Promise.reject(new Error("net::ERR_NAME_NOT_RESOLVED"));
    const said = await told("https://example.org/");
    expect(said).toMatch(/example\.org could not be looked up.*internet cannot be reached/);
    expect(said).not.toMatch(/block|client/i);
    net.resolve = () => Promise.resolve({ endpoints: [] });
    expect(await told("https://example.org/")).toBe(said);
  });

  it("is said to be at home when its name leads there", async () => {
    net.resolve = () => Promise.resolve({ endpoints: [{ address: "192.168.1.4" }] });
    expect(await told("https://example.org/")).toMatch(/local network.*only pages on the internet/);
  });

  it("keeps the browser's own reason when the filter had no part in it", async () => {
    net.resolve = () => Promise.resolve({ endpoints: [{ address: "93.184.216.34" }] });
    expect(await told("https://example.org/")).toMatch(/ERR_INTERNET_DISCONNECTED/);
  });

  // Without a network a search once gave no answer at all for four minutes.
  it("is told of although the page is never left", async () => {
    vi.useFakeTimers();
    try {
      net.leave = () => new Promise(() => undefined);
      net.closed = 0;
      const deck = new BrowserDeck({ onNeedsHuman: () => undefined, isQuitting: () => false });
      const heard: string[] = [];
      const note = (error: Error): number => heard.push(error.message);
      void deck.search("cats").catch(note);
      void deck.search("dogs").catch(note);
      await vi.advanceTimersByTimeAsync(7_000);
      expect(heard).toHaveLength(2);
      // The page that would not go is closed with its window, once for each search.
      expect(net.closed).toBe(2);
      deck.dispose();
    } finally {
      net.leave = () => Promise.resolve();
      vi.useRealTimers();
    }
  });
});
