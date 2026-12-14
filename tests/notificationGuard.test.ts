import { describe, expect, it } from "vitest";
import {
  createNotificationGuard,
  OWNER_CACHE_MS,
  OWNER_CHECK_TIMEOUT_MS,
  SLOW_SHOW_MS,
  type NoticeLike,
  type NotificationGuardDeps,
} from "../src/main/notificationGuard.ts";

type Deferred<T> = { promise: Promise<T>; resolve(value: T): void; reject(error: unknown): void };

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Lets every settled promise's handlers run. */
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

type Harness = {
  deps: NotificationGuardDeps;
  shown: string[];
  clicks: (() => void)[];
  fallbacks: number;
  checks: number;
  logs: string[];
  time: { now: number };
  delays: Deferred<undefined>[];
};

function harness(
  options: {
    platform?: NodeJS.Platform;
    supported?: boolean;
    hasOwner?: () => Promise<boolean>;
    showTakesMs?: number;
  } = {},
): Harness {
  const h: Harness = {
    shown: [],
    clicks: [],
    fallbacks: 0,
    checks: 0,
    logs: [],
    time: { now: 1_000_000 },
    delays: [],
    deps: undefined as unknown as NotificationGuardDeps,
  };
  h.deps = {
    platform: options.platform ?? "linux",
    isSupported: () => options.supported ?? true,
    create: (body): NoticeLike => ({
      on: (_event, listener) => {
        h.clicks.push(listener);
      },
      show: () => {
        h.time.now += options.showTakesMs ?? 5;
        h.shown.push(body);
      },
    }),
    fallback: () => {
      h.fallbacks += 1;
    },
    hasOwner: () => {
      h.checks += 1;
      return (options.hasOwner ?? (() => Promise.resolve(true)))();
    },
    now: () => h.time.now,
    // Each timeout is a promise the test settles by hand.
    delay: (ms) => {
      expect(ms).toBe(OWNER_CHECK_TIMEOUT_MS);
      const d = deferred<undefined>();
      h.delays.push(d);
      return d.promise;
    },
    log: (message) => {
      h.logs.push(message);
    },
  };
  return h;
}

describe("notification guard", () => {
  it("shows the notification once the notification service has an owner", async () => {
    const h = harness();
    const guard = createNotificationGuard(h.deps);
    let clicked = 0;
    guard.show("Repair log: Voice", () => {
      clicked += 1;
    });
    // Never shown in the caller's own tick: the check is a child process.
    expect(h.shown).toEqual([]);
    await flush();
    expect(h.shown).toEqual(["Repair log: Voice"]);
    expect(h.fallbacks).toBe(0);
    h.clicks[0]?.();
    expect(clicked).toBe(1);
  });

  it("uses the fallback, and never makes a notification, when nothing owns the name", async () => {
    const h = harness({ hasOwner: () => Promise.resolve(false) });
    const guard = createNotificationGuard(h.deps);
    guard.show("gave up", () => undefined);
    await flush();
    expect(h.shown).toEqual([]);
    expect(h.fallbacks).toBe(1);
  });

  it("treats a failed check as no owner, without throwing", async () => {
    const h = harness({ hasOwner: () => Promise.reject(new Error("gdbus: no session bus")) });
    const guard = createNotificationGuard(h.deps);
    expect(() => guard.show("gave up", () => undefined)).not.toThrow();
    await flush();
    expect(h.shown).toEqual([]);
    expect(h.fallbacks).toBe(1);
  });

  it("treats a check that never answers as no owner once its time is up", async () => {
    const h = harness({ hasOwner: () => new Promise<boolean>(() => undefined) });
    const guard = createNotificationGuard(h.deps);
    guard.show("gave up", () => undefined);
    await flush();
    expect(h.fallbacks).toBe(0);
    expect(h.delays).toHaveLength(1);
    h.delays[0]?.resolve(undefined);
    await flush();
    expect(h.shown).toEqual([]);
    expect(h.fallbacks).toBe(1);
  });

  it("turns notifications off for the session after one slow show, and says so once", async () => {
    const h = harness({ showTakesMs: SLOW_SHOW_MS + 30_000 });
    const guard = createNotificationGuard(h.deps);
    guard.show("first", () => undefined);
    await flush();
    expect(h.shown).toEqual(["first"]);
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]).toMatch(/off until the app restarts/);

    guard.show("second", () => undefined);
    guard.show("third", () => undefined);
    await flush();
    expect(h.shown).toEqual(["first"]);
    expect(h.fallbacks).toBe(2);
    expect(h.logs).toHaveLength(1);
  });

  it("runs one check at a time, and every notification waiting on it goes out", async () => {
    const answer = deferred<boolean>();
    const h = harness({ hasOwner: () => answer.promise });
    const guard = createNotificationGuard(h.deps);
    guard.show("one", () => undefined);
    guard.show("two", () => undefined);
    await flush();
    expect(h.checks).toBe(1);
    answer.resolve(true);
    await flush();
    expect(h.shown).toEqual(["one", "two"]);
  });

  it("keeps the answer for a minute, then asks again", async () => {
    const h = harness();
    const guard = createNotificationGuard(h.deps);
    guard.show("one", () => undefined);
    await flush();
    h.time.now += OWNER_CACHE_MS - 1_000;
    guard.show("two", () => undefined);
    await flush();
    expect(h.checks).toBe(1);
    h.time.now += 2_000;
    guard.show("three", () => undefined);
    await flush();
    expect(h.checks).toBe(2);
    expect(h.shown).toEqual(["one", "two", "three"]);
  });

  it("skips the check off Linux and shows at once, as before", () => {
    for (const platform of ["win32", "darwin"] as const) {
      const h = harness({ platform, showTakesMs: SLOW_SHOW_MS + 30_000 });
      const guard = createNotificationGuard(h.deps);
      guard.show("hello", () => undefined);
      guard.show("again", () => undefined);
      expect(h.checks).toBe(0);
      expect(h.shown).toEqual(["hello", "again"]);
      expect(h.logs).toEqual([]);
    }
  });

  it("uses the fallback when notifications are not supported", () => {
    const h = harness({ supported: false });
    const guard = createNotificationGuard(h.deps);
    guard.show("hello", () => undefined);
    expect(h.checks).toBe(0);
    expect(h.fallbacks).toBe(1);
  });
});
