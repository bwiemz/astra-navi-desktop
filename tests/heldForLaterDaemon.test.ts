import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_FOCUS_FLUSH_DELAY_MS, type AttentionSignals } from "../src/core/attention.ts";
import { HELD_FOR_LATER_FILE, HELD_FOR_LATER_PLAIN } from "../src/core/heldForLaterFiles.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { testLimit } from "./helpers/testLimit.ts";

/**
 * What she holds back for later is kept in her sealed store across a restart, and forgotten with
 * her conversations (G44, spec §6a). A real daemon in a throwaway folder: no OS keyring, no
 * background timers, no model.
 */

const MARKER = "held-marker-7f3a9c51";
const TEXT = `The nightly export finished (${MARKER}).`;
const HELD_TEXT = `The backup check passed (${MARKER}).`;

/** He is at the desk, idle, and both the game and the lock readings really answered. */
const SURE_IDLE: AttentionSignals = {
  gameActive: false,
  voiceActive: false,
  screenLocked: false,
  gameKnown: true,
  lockKnown: true,
  idleSeconds: 0,
  phoneOnLan: false,
};

const cleanups: (() => Promise<unknown> | unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A throwaway root, with the daemon's data folder and the keyring switch pointed away from his. */
async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "astra-held-for-later-"));
  const saved = {
    keyring: process.env["ASTRA_NAVI_NO_OS_KEYRING"],
    dataDir: process.env["ASTRA_NAVI_DATA_DIR"],
  };
  process.env["ASTRA_NAVI_NO_OS_KEYRING"] = "1";
  process.env["ASTRA_NAVI_DATA_DIR"] = join(root, "data");
  cleanups.push(async () => {
    for (const [name, value] of [
      ["ASTRA_NAVI_NO_OS_KEYRING", saved.keyring],
      ["ASTRA_NAVI_DATA_DIR", saved.dataDir],
    ] as const) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return root;
}

interface Booted {
  daemon: AstraDaemon;
  /** What `deliver` handed on: with no model downloaded, every telling comes here. */
  told: ReturnType<typeof vi.fn<(options: { plain: string }) => void>>;
  stop(): Promise<void>;
}

/** Starts a daemon on `root` as the evening rig does; it is stopped at the latest after the test. */
async function boot(root: string): Promise<Booted> {
  const told = vi.fn<(options: { plain: string }) => void>();
  const daemon = new AstraDaemon({
    dataDirOverride: join(root, "data"),
    workspaceDirOverride: join(root, "workspace"),
    cacheDirOverride: join(root, "cache"),
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: "held-for-later-test",
    principal: "held-for-later-test",
    uiBridge: {
      onDeliverAlertFallback: told,
      onNeedsHuman: (message) => told({ plain: message }),
    },
  });
  let stopped: Promise<void> | null = null;
  const stop = (): Promise<void> => (stopped ??= daemon.stop());
  cleanups.push(stop);
  await daemon.start();
  return { daemon, told, stop };
}

function partsOf(daemon: AstraDaemon) {
  const initiative = daemon.getInitiative();
  const arbiter = daemon.getAttentionArbiter();
  if (!initiative || !arbiter) {
    throw new Error("Expected the daemon's Initiative and attention arbiter");
  }
  return { initiative, arbiter };
}

async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

/**
 * He is back at the desk with a sure reading: the arbiter's return flush is armed and its 15 s
 * wait run out at once (only that timer is faked, and only while it is armed and fired).
 */
function sureReturn(daemon: AstraDaemon): void {
  const { arbiter } = partsOf(daemon);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    arbiter.observeSignals(SURE_IDLE);
    expect(arbiter.hasPendingAutoFlush()).toBe(true);
    vi.advanceTimersByTime(DEFAULT_FOCUS_FLUSH_DELAY_MS);
  } finally {
    vi.useRealTimers();
  }
}

/** Raises one update while she reads him away, and waits until it is in the digest. */
async function holdOneForLater(daemon: AstraDaemon): Promise<void> {
  await daemon.invokeRpc("screenLock.set", { locked: true });
  const { initiative, arbiter } = partsOf(daemon);
  expect(
    initiative.raise({
      kind: "briefing",
      requested: false,
      text: TEXT,
      plain: TEXT,
      key: "held-for-later-test:export",
    }),
  ).toBe(true);
  await vi.waitFor(
    () => {
      expect(arbiter.queuedDigest().map((item) => item.text)).toContain(TEXT);
    },
    { timeout: 10_000 },
  );
}

describe("what she holds for later, in the daemon", () => {
  it(
    "a held item is in held-for-later.enc, sealed, and back in the digest after a restart",
    async () => {
      const root = await tempRoot();
      const data = join(root, "data");
      const first = await boot(root);
      // The document's folder (the daemon's data path) is the store's own.
      expect(first.daemon.getEncryptedStore()?.dataDir).toBe(data);
      await holdOneForLater(first.daemon);
      await first.stop();

      expect(existsSync(join(data, HELD_FOR_LATER_FILE))).toBe(true);
      expect(existsSync(join(data, HELD_FOR_LATER_PLAIN))).toBe(false);
      for (const file of await filesUnder(root)) {
        expect((await readFile(file)).includes(MARKER), file).toBe(false);
      }

      const second = await boot(root);
      const { initiative, arbiter } = partsOf(second.daemon);
      expect(arbiter.queuedDigest().map((item) => item.text)).toContain(TEXT);
      // Nothing is told at start: it waits for his return.
      await new Promise((resolve) => setImmediate(resolve));
      expect(first.told).not.toHaveBeenCalled();
      expect(second.told).not.toHaveBeenCalled();
      expect(initiative.recentProactiveDeliveries()).toEqual([]);
    },
    testLimit(60_000),
  );

  it(
    "chat.forgetAll removes the document and its set-asides and empties both holds",
    async () => {
      const root = await tempRoot();
      const data = join(root, "data");
      const { daemon, stop, told } = await boot(root);
      await holdOneForLater(daemon);
      const { initiative, arbiter } = partsOf(daemon);
      // Held for do-not-disturb: Initiative's own held queue.
      await daemon.getConfigStore().update({ doNotDisturb: true });
      expect(
        initiative.raise({ kind: "briefing", requested: false, text: HELD_TEXT, plain: HELD_TEXT }),
      ).toBe(true);
      expect(initiative.heldState().records.map((record) => record.text)).toContain(HELD_TEXT);

      const document = join(data, HELD_FOR_LATER_FILE);
      await vi.waitFor(
        () => {
          expect(existsSync(document)).toBe(true);
        },
        { timeout: 10_000 },
      );
      const setAside = join(data, `${HELD_FOR_LATER_FILE}.unopened-0123abcd`);
      await writeFile(setAside, "a copy that did not open");

      await daemon.invokeRpc("chat.forgetAll");

      expect(existsSync(document)).toBe(false);
      expect(existsSync(setAside)).toBe(false);
      expect(arbiter.queuedDigest()).toEqual([]);
      expect(initiative.heldCount).toBe(0);
      expect(initiative.heldState()).toEqual({ digestMarks: [], records: [], tellingFrom: null });

      // The next return tells nothing: do-not-disturb goes off, and he is back with a sure reading.
      await daemon.getConfigStore().update({ doNotDisturb: false });
      initiative.release();
      arbiter.observeSignals(SURE_IDLE);
      expect(arbiter.hasPendingAutoFlush()).toBe(false);
      for (let n = 0; n < 5; n += 1) await new Promise((resolve) => setImmediate(resolve));
      expect(told).not.toHaveBeenCalled();
      expect(initiative.recentProactiveDeliveries()).toEqual([]);

      // No write still under way brings it back: a clean stop leaves no document.
      await stop();
      expect(existsSync(document)).toBe(false);
    },
    testLimit(60_000),
  );

  it(
    "a wake or unlock (continuity.wake) leaves restored items to the gated return flush",
    async () => {
      const root = await tempRoot();
      const first = await boot(root);
      await holdOneForLater(first.daemon);
      await first.stop();

      const second = await boot(root);
      const { arbiter } = partsOf(second.daemon);
      expect(arbiter.holdsRestored()).toBe(true);
      // The lock state is not known yet (nothing pushed it), as after a restart on Linux X11.
      const woke = (await second.daemon.invokeRpc("continuity.wake", { screenLocked: false })) as {
        flushedDigestCount: number;
      };
      expect(woke.flushedDigestCount).toBe(0);
      await new Promise((resolve) => setImmediate(resolve));
      expect(second.told).not.toHaveBeenCalled();
      expect(arbiter.queuedDigest().map((item) => item.text)).toEqual([TEXT]);
      expect(arbiter.holdsRestored()).toBe(true);

      // A sure reading at the desk: the return flush tells it, once.
      sureReturn(second.daemon);
      await vi.waitFor(() => expect(second.told).toHaveBeenCalledTimes(1), { timeout: 10_000 });
      expect(second.told.mock.calls[0]?.[0].plain).toContain(TEXT);
      expect(arbiter.queuedDigest()).toEqual([]);
      expect(arbiter.holdsRestored()).toBe(false);
      await second.daemon.invokeRpc("continuity.wake", { screenLocked: false });
      await new Promise((resolve) => setImmediate(resolve));
      expect(second.told).toHaveBeenCalledTimes(1);
    },
    testLimit(60_000),
  );

  it(
    "continuity.wake still tells a digest that holds only live items, as before",
    async () => {
      const root = await tempRoot();
      const { daemon, told } = await boot(root);
      await holdOneForLater(daemon);
      expect(partsOf(daemon).arbiter.holdsRestored()).toBe(false);
      const woke = (await daemon.invokeRpc("continuity.wake", { screenLocked: false })) as {
        flushedDigestCount: number;
      };
      expect(woke.flushedDigestCount).toBe(1);
      await vi.waitFor(() => expect(told).toHaveBeenCalledTimes(1), { timeout: 10_000 });
      expect(told.mock.calls[0]?.[0].plain).toContain(TEXT);
    },
    testLimit(60_000),
  );
});
