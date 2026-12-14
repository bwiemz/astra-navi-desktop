import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopLayout, WindowDetail } from "../src/core/desktop.ts";
import { watchForNewWindow } from "../src/core/workPresenceWatch.ts";
import { layoutOf, pwin } from "./helpers/presenceWindows.ts";

describe("watchForNewWindow", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function run(
    layoutAt: (ms: number) => DesktopLayout,
    extra: { appId?: string; signal?: AbortSignal; isExcluded?: (w: WindowDetail) => boolean } = {},
  ) {
    const start = Date.now();
    const onWindow = vi.fn<(w: WindowDetail) => void>();
    const getLayout = vi.fn(async () => layoutAt(Date.now() - start));
    const done = watchForNewWindow({
      getLayout,
      before: new Set(["old"]),
      isExcluded: extra.isExcluded ?? (() => false),
      onWindow,
      signal: extra.signal ?? new AbortController().signal,
      ...(extra.appId ? { appId: extra.appId } : {}),
    });
    return { onWindow, getLayout, done };
  }

  const old = pwin({ id: "old", app: "code" });

  it("reports a window that appears at 800 ms, once", async () => {
    const fresh = pwin({ id: "new", app: "gimp" });
    const { onWindow, done } = run((ms) => (ms >= 800 ? layoutOf(old, fresh) : layoutOf(old)));
    await vi.advanceTimersByTimeAsync(5000);
    await done;
    expect(onWindow).toHaveBeenCalledTimes(1);
    expect(onWindow.mock.calls[0]?.[0].id).toBe("new");
  });

  it("gives up at 4,000 ms when nothing appears", async () => {
    const { onWindow, getLayout, done } = run(() => layoutOf(old));
    let finished = false;
    void done.then(() => (finished = true));
    await vi.advanceTimersByTimeAsync(3900);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(finished).toBe(true);
    expect(onWindow).not.toHaveBeenCalled();
    const polls = getLayout.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(getLayout.mock.calls.length).toBe(polls);
  });

  it("stops polling when aborted", async () => {
    const abort = new AbortController();
    const { onWindow, getLayout, done } = run(() => layoutOf(old), { signal: abort.signal });
    await vi.advanceTimersByTimeAsync(900);
    abort.abort();
    await vi.advanceTimersByTimeAsync(100);
    await done;
    const polls = getLayout.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(getLayout.mock.calls.length).toBe(polls);
    expect(onWindow).not.toHaveBeenCalled();
  });

  it("matches a desktop entry id against the class and its last segment", async () => {
    for (const app of ["org.kde.dolphin", "dolphin"]) {
      const other = pwin({ id: "n0", app: "gimp", active: true });
      const fresh = pwin({ id: "n1", app });
      const { onWindow, done } = run(() => layoutOf(old, other, fresh), {
        appId: "org.kde.dolphin.desktop",
      });
      await vi.advanceTimersByTimeAsync(5000);
      await done;
      expect(onWindow.mock.calls[0]?.[0].id).toBe("n1");
    }
  });

  it("prefers an active new window and skips excluded ones", async () => {
    const quiet = pwin({ id: "q", app: "a" });
    const loud = pwin({ id: "l", app: "b", active: true });
    const secret = pwin({ id: "s", app: "c", active: true });
    const { onWindow, done } = run(() => layoutOf(old, quiet, secret, loud), {
      isExcluded: (w) => w.id === "s",
    });
    await vi.advanceTimersByTimeAsync(5000);
    await done;
    expect(onWindow.mock.calls[0]?.[0].id).toBe("l");
  });
});
