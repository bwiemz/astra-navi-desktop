import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EncryptedStore, type KeyringSecretBackend } from "../src/core/encryptedStore.ts";
import type { EpisodicGraph } from "../src/core/episodic.ts";
import { GuidedCoach, type GuidedCoachOptions } from "../src/core/guidedCoachCore.ts";
import { quarantineLockedDataDir } from "../src/core/keyRecovery.ts";
import type { OutcomeDeps } from "../src/core/lessonOutcome.ts";
import type { LessonAttempt } from "../src/core/lessonTypes.ts";
import { LESSONS_SEALED_FILE, LessonsStore } from "../src/core/lessons.ts";
import { PracticeRuns } from "../src/core/practiceRun.ts";
import {
  exportProfileBackup,
  importProfileBackup,
  PROFILE_STATE_FILES,
} from "../src/core/profileBackup.ts";
import { storageReport } from "../src/core/selfCheck.ts";
import type { SpatialContextBinder } from "../src/core/spatialBinding.ts";
import {
  assertSupportBundleSafe,
  buildRedactedSupportBundle,
  FORBIDDEN_BUNDLE_FIELDS,
  formatSupportBundleJson,
} from "../src/core/supportBundle.ts";
import {
  createCompanionHandlers,
  type CompanionHandlerDeps,
} from "../src/daemon/handlers/companionHandlers.ts";

const PROBE = { platform: "linux" as const, safeStorageAvailable: true, hasSecretService: true };
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const LESSON_NAME = "Export the hero to FBX";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
  vi.doUnmock("electron");
  vi.restoreAllMocks();
  vi.resetModules();
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function memoryKeyring(): KeyringSecretBackend {
  const map = new Map<string, Buffer>();
  return {
    getSecret: (id) => {
      const v = map.get(id);
      return v ? Buffer.from(v) : null;
    },
    setSecret: (id, secret) => {
      map.set(id, Buffer.from(secret));
    },
  };
}

/** The save-time outcome check, faked: every absolute folder exists. */
const SAVE_DEPS: OutcomeDeps = {
  fs: {
    realpath: async (p: string) => p,
    readdir: async () => [],
    lstat: async () => ({
      isFile: () => false,
      isSymbolicLink: () => false,
      isDirectory: () => true,
      size: 0,
      mtimeMs: 0,
    }),
  },
  dataDir: "/nowhere/data",
  exclusionPolicy: () => null,
  wait: async () => undefined,
  platform: "linux",
  insideDataDir: async () => false,
};

function attempt(endedAt: number): LessonAttempt {
  return {
    startedAt: endedAt - 1000,
    endedAt,
    ended: "done",
    check: "none",
    helpAsked: [],
    shownAgain: [],
  };
}

async function openStore(dir: string, enc: EncryptedStore): Promise<LessonsStore> {
  const store = new LessonsStore(join(dir, "lessons.json"), {
    encryptedStore: enc,
    outcomeDeps: SAVE_DEPS,
  });
  await store.load();
  return store;
}

/**
 * A lesson with an attempt from days ago, one from two hours ago and one ending a minute
 * from now (so it is inside "today" and "the last hour" even if the test crosses midnight).
 * Between 00:00 and 02:00 the two-hour-old one is yesterday's, so Forget today keeps it.
 */
async function seeded(): Promise<{
  store: LessonsStore;
  lessonId: string;
  now: number;
  seededAt: number[];
}> {
  const dir = await tempDir("astra-lessons-wipe-");
  const store = await openStore(dir, new EncryptedStore({ dataDir: dir, key: randomBytes(32) }));
  const lesson = await store.addLesson({
    name: LESSON_NAME,
    steps: [{ title: "Open File", instruction: "Click the File menu." }],
    outcome: null,
  });
  const now = Date.now();
  const seededAt = [now - 3 * DAY, now - 2 * HOUR, now + 60_000];
  for (const endedAt of seededAt) {
    expect(await store.recordAttempt(lesson.id, attempt(endedAt))).toBe(true);
  }
  return { store, lessonId: lesson.id, now, seededAt };
}

/** What Forget today keeps: attempts that ended before local midnight, cut as the code cuts. */
function keptByForgetToday(seededAt: number[]): number[] {
  const now = new Date();
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return seededAt.filter((t) => t < midnight);
}

function newCoach(): GuidedCoach {
  return new GuidedCoach({
    spatialBinder: {
      capture: async () => ({ window: null, excluded: false }),
    } as unknown as SpatialContextBinder,
    platformAdapter: {
      platform: "linux",
      windowManager: { layout: async () => ({ windows: [] }) },
      accessibilityTree: {
        controls: async () => ({ window: "w", more: 0, text: [], controls: [] }),
      },
    } as unknown as NonNullable<GuidedCoachOptions["platformAdapter"]>,
  });
}

/** A practice of the seeded lesson, started now and still open. */
async function openPractice(store: LessonsStore, lessonId: string): Promise<PracticeRuns> {
  const runs = new PracticeRuns({
    store,
    coach: newCoach(),
    outcomeDeps: SAVE_DEPS,
    layout: async () => [],
    isOwnWindow: () => false,
    now: () => Date.now(),
  });
  expect(await runs.start(lessonId)).toMatchObject({ started: true });
  return runs;
}

function endedTimes(store: LessonsStore, lessonId: string): number[] {
  return store.get(lessonId)?.attempts.map((a) => a.endedAt) ?? [];
}

function throwingGraph(): EpisodicGraph {
  return {
    forgetToday: () => {
      throw new Error("the episodic graph broke");
    },
    forgetLastHour: () => {
      throw new Error("the episodic graph broke");
    },
  } as unknown as EpisodicGraph;
}

function daemonForgets(
  store: LessonsStore,
  graph: EpisodicGraph | null,
  runs: PracticeRuns | null = null,
) {
  const deps = {
    getEpisodicGraph: () => graph,
    getOpenLoops: () => null,
    getDailyRituals: () => null,
    getLessons: () => store,
    getPracticeRuns: () => runs,
  } as unknown as CompanionHandlerDeps;
  const handlers = createCompanionHandlers(deps).buildRpcHandlers();
  const ctx = { emitEvent: () => undefined };
  return {
    today: async (params: Record<string, unknown>) =>
      handlers["episodic.forgetToday"]?.(params, ctx),
    lastHour: async (params: Record<string, unknown>) =>
      handlers["episodic.forgetLastHour"]?.(params, ctx),
  };
}

describe("Forget today and Forget the last hour drop his practice attempts, never the lessons", () => {
  it("daemon: Forget today, with rituals off and no episodic graph", async () => {
    const { store, lessonId, seededAt } = await seeded();
    const res = await daemonForgets(store, null).today({ includeRituals: false });
    expect(res).toMatchObject({ deletedCount: 0 });
    expect(endedTimes(store, lessonId)).toEqual(keptByForgetToday(seededAt));
    expect(store.get(lessonId)?.name).toBe(LESSON_NAME);
  });

  it("daemon: Forget today drops them before a step that throws", async () => {
    const { store, lessonId, seededAt } = await seeded();
    await expect(daemonForgets(store, throwingGraph()).today({})).rejects.toThrow(/graph broke/);
    expect(endedTimes(store, lessonId)).toEqual(keptByForgetToday(seededAt));
  });

  it("daemon: Forget today during an open practice leaves no attempt when it ends", async () => {
    const { store, lessonId, seededAt } = await seeded();
    const runs = await openPractice(store, lessonId);
    await daemonForgets(store, null, runs).today({ includeRituals: false });
    // The practice is still on screen; he finishes it after the Forget.
    expect(runs.active()?.lessonId).toBe(lessonId);
    expect(await runs.command("stop")).toBe(true);
    await runs.settled();
    expect(endedTimes(store, lessonId)).toEqual(keptByForgetToday(seededAt));
  });

  it("daemon: Forget the last hour, with rituals off and no episodic graph", async () => {
    const { store, lessonId, now } = await seeded();
    await daemonForgets(store, null).lastHour({ includeRituals: false });
    expect(endedTimes(store, lessonId)).toEqual([now - 3 * DAY, now - 2 * HOUR]);
    expect(store.list()).toHaveLength(1);
  });

  it("daemon: Forget the last hour drops them before a step that throws", async () => {
    const { store, lessonId, now } = await seeded();
    await expect(
      daemonForgets(store, throwingGraph()).lastHour({ includeRituals: true }),
    ).rejects.toThrow(/graph broke/);
    expect(endedTimes(store, lessonId)).toEqual([now - 3 * DAY, now - 2 * HOUR]);
  });

  async function settingsForgets(deps: Record<string, unknown>) {
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    vi.doMock("electron", () => ({
      ipcMain: {
        handle: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => {
          handlers.set(channel, listener);
        },
        on: vi.fn(),
        removeHandler: (channel: string) => {
          handlers.delete(channel);
        },
      },
      dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
    }));
    const { registerCompanionSoulIpc } =
      await import("../src/main/settingsHandlers/companionSoulIpc.ts");
    registerCompanionSoulIpc({
      config: {} as never,
      assertSettingsWindow: () => undefined,
      assertDataUnlocked: () => undefined,
      getSettingsWindow: () => null,
      settingsView: () => ({}) as never,
      memoryStore: () => null,
      ...deps,
    } as never);
    const call = async (channel: string, raw: unknown): Promise<unknown> =>
      handlers.get(channel)?.({ sender: "settings-win" }, raw);
    return {
      today: (raw: unknown) => call("settings:episodic-forget-today", raw),
      lastHour: (raw: unknown) => call("settings:episodic-forget-last-hour", raw),
    };
  }

  it("settings: Forget today, with rituals off, no graph, and before the step that throws", async () => {
    const { store, lessonId, seededAt } = await seeded();
    const forgets = await settingsForgets({
      lessons: () => store,
      episodicGraph: () => null,
      attachedClient: () => null,
    });
    await expect(forgets.today({ includeRituals: false })).rejects.toThrow(/unavailable/);
    expect(endedTimes(store, lessonId)).toEqual(keptByForgetToday(seededAt));
    expect(store.get(lessonId)?.name).toBe(LESSON_NAME);
  });

  it("settings: Forget the last hour, with rituals off, no graph, and before the step that throws", async () => {
    const { store, lessonId, now } = await seeded();
    const forgets = await settingsForgets({
      lessons: () => store,
      episodicGraph: () => null,
      attachedClient: () => null,
    });
    await expect(forgets.lastHour({ includeRituals: false })).rejects.toThrow(/unavailable/);
    expect(endedTimes(store, lessonId)).toEqual([now - 3 * DAY, now - 2 * HOUR]);
  });

  it("settings, embedded: Forget the last hour during an open practice leaves no attempt", async () => {
    const { store, lessonId, now } = await seeded();
    const runs = await openPractice(store, lessonId);
    const forgets = await settingsForgets({
      lessons: () => store,
      practice: () => runs,
      episodicGraph: () => null,
      attachedClient: () => null,
    });
    await expect(forgets.lastHour({ includeRituals: false })).rejects.toThrow(/unavailable/);
    expect(await runs.command("stop")).toBe(true);
    await runs.settled();
    expect(endedTimes(store, lessonId)).toEqual([now - 3 * DAY, now - 2 * HOUR]);
  });

  it("settings, attached: no store here, so the daemon's call does it", async () => {
    const remote: [string, unknown][] = [];
    const forgets = await settingsForgets({
      lessons: () => null,
      episodicGraph: () => null,
      attachedClient: () => ({
        call: async (method: string, params?: Record<string, unknown>) => {
          remote.push([method, params]);
          return { deletedCount: 0, sinceIso: new Date().toISOString() };
        },
      }),
    });
    await forgets.today({ includeRituals: false });
    await forgets.lastHour({ includeRituals: false });
    expect(remote.map(([method]) => method)).toEqual([
      "episodic.forgetToday",
      "episodic.forgetLastHour",
    ]);
  });
});

describe("start fresh: the locked start-over moves lessons.enc", () => {
  it("moves it aside, and the next store lists no lessons", async () => {
    const dir = await tempDir("astra-lessons-quarantine-");
    const store = await openStore(dir, new EncryptedStore({ dataDir: dir, key: randomBytes(32) }));
    await store.addLesson({
      name: LESSON_NAME,
      steps: [{ title: "Open File", instruction: "Click the File menu." }],
      outcome: null,
    });
    expect(existsSync(join(dir, LESSONS_SEALED_FILE))).toBe(true);

    const res = await quarantineLockedDataDir(dir, { confirmQuarantine: true });
    expect(res.movedFiles).toContain(LESSONS_SEALED_FILE);
    expect(existsSync(join(dir, LESSONS_SEALED_FILE))).toBe(false);
    expect(existsSync(join(res.quarantineDir ?? "", LESSONS_SEALED_FILE))).toBe(true);

    const fresh = await openStore(dir, new EncryptedStore({ dataDir: dir, key: randomBytes(32) }));
    expect(fresh.list()).toEqual([]);
  });
});

describe("backup and restore carry lessons.enc", () => {
  it("lists it among her state files, and a round trip brings the lesson back", async () => {
    expect(PROFILE_STATE_FILES).toContain(LESSONS_SEALED_FILE);

    const root = await tempDir("astra-lessons-backup-");
    const dirA = join(root, "machine-a");
    const dirB = join(root, "machine-b");
    await mkdir(dirA, { recursive: true });
    await mkdir(dirB, { recursive: true });
    const encA = new EncryptedStore({
      dataDir: dirA,
      keyring: memoryKeyring(),
      secretBackend: PROBE,
    });
    encA.verifyKeyAccess();
    const storeA = await openStore(dirA, encA);
    const lesson = await storeA.addLesson({
      name: LESSON_NAME,
      app: "Blender",
      steps: [
        { title: "Open File", instruction: "Click the File menu.", control: "File" },
        { title: "Export", instruction: "Choose Export, then FBX." },
      ],
      outcome: { folder: "/home/alice/Exports", pattern: "*.fbx" },
    });
    await storeA.recordAttempt(lesson.id, attempt(Date.now() - DAY));

    const archive = join(root, "profile.anprof");
    const summary = await exportProfileBackup(dirA, archive, {
      passphrase: "lessons-backup-pass",
      encryptedStore: encA,
    });
    expect(summary.files.map((f) => f.name)).toContain(LESSONS_SEALED_FILE);

    const encB = new EncryptedStore({
      dataDir: dirB,
      keyring: memoryKeyring(),
      secretBackend: PROBE,
    });
    encB.verifyKeyAccess();
    const restored = await importProfileBackup(archive, dirB, {
      passphrase: "lessons-backup-pass",
      targetEncryptedStore: encB,
    });
    expect(restored.restoredFiles).toContain(LESSONS_SEALED_FILE);

    const storeB = await openStore(dirB, encB);
    expect(storeB.list()).toEqual([storeA.get(lesson.id)]);
    expect((await readdir(dirB)).filter((n) => n.includes(".unopened-"))).toEqual([]);
  }, 60_000);
});

describe("a restore takes his lessons with the profile they belong to", () => {
  const PASS = "lessons-restore-pass";
  const draft = (name: string) => ({
    name,
    steps: [{ title: "Open File", instruction: "Click the File menu." }],
    outcome: null,
  });

  it("a backup without lessons.enc takes the one here with the old profile; one with it restores it", async () => {
    const dir = await tempDir("astra-lessons-restore-");
    const enc = new EncryptedStore({ dataDir: dir, key: Buffer.alloc(32, 0x47) });
    await enc.writeEncrypted("config.enc", JSON.stringify({ v: 1 }));
    const bare = join(await tempDir("astra-lessons-archive-"), "bare.anprof");
    await exportProfileBackup(dir, bare, { passphrase: PASS, encryptedStore: enc });

    // Written after that backup was made: the restore takes it out with the profile it was in.
    const here = await openStore(dir, enc);
    await here.addLesson(draft("Written after the backup"));
    expect(existsSync(join(dir, LESSONS_SEALED_FILE))).toBe(true);
    const withLessons = join(await tempDir("astra-lessons-archive-"), "with.anprof");
    await exportProfileBackup(dir, withLessons, { passphrase: PASS, encryptedStore: enc });

    const restoredBare = await importProfileBackup(bare, dir, {
      passphrase: PASS,
      targetEncryptedStore: enc,
    });
    expect(restoredBare.removedFiles).toContain(LESSONS_SEALED_FILE);
    expect(existsSync(join(dir, LESSONS_SEALED_FILE))).toBe(false);
    expect((await openStore(dir, enc)).list()).toEqual([]);
    for (const note of restoredBare.notes) expect(note).not.toContain(LESSONS_SEALED_FILE);

    // A backup that holds lessons brings them back over whatever is here.
    await (await openStore(dir, enc)).addLesson(draft("Written after the restore"));
    const restoredWith = await importProfileBackup(withLessons, dir, {
      passphrase: PASS,
      targetEncryptedStore: enc,
    });
    expect(restoredWith.restoredFiles).toContain(LESSONS_SEALED_FILE);
    expect((await openStore(dir, enc)).list().map((l) => l.name)).toEqual([
      "Written after the backup",
    ]);
  }, 60_000);

  it("takes lessons that do not open with the old profile too, and no note names their file", async () => {
    const dir = await tempDir("astra-lessons-restore-");
    const enc = new EncryptedStore({ dataDir: dir, key: Buffer.alloc(32, 0x48) });
    await enc.writeEncrypted("config.enc", JSON.stringify({ v: 1 }));
    const bare = join(await tempDir("astra-lessons-archive-"), "bare.anprof");
    await exportProfileBackup(dir, bare, { passphrase: PASS, encryptedStore: enc });
    // Sealed under another key: it does not open with this one.
    const other = new EncryptedStore({ dataDir: dir, key: Buffer.alloc(32, 0x49) });
    await other.writeEncrypted(LESSONS_SEALED_FILE, JSON.stringify({ version: 1, lessons: [] }));

    const restored = await importProfileBackup(bare, dir, {
      passphrase: PASS,
      targetEncryptedStore: enc,
    });
    expect(restored.removedFiles).toContain(LESSONS_SEALED_FILE);
    expect(existsSync(join(dir, LESSONS_SEALED_FILE))).toBe(false);
    expect(restored.backupSnapshotDir).not.toBeNull();
    expect(restored.notes.length).toBeGreaterThan(0);
    for (const note of restored.notes) expect(note).not.toContain(LESSONS_SEALED_FILE);
  }, 60_000);
});

describe("the support bundle never carries lessons", () => {
  it("forbids the lessons keys, and a bundle made beside a lesson holds neither", async () => {
    expect(FORBIDDEN_BUNDLE_FIELDS).toContain("lessons");
    expect(FORBIDDEN_BUNDLE_FIELDS).toContain("lessons.enc");
    for (const key of ["lessons", "lessons.enc"]) {
      expect(() =>
        assertSupportBundleSafe(JSON.stringify({ schemaVersion: 1, nested: { [key]: [] } })),
      ).toThrow(/forbidden field/i);
    }

    const dataDir = await tempDir("astra-lessons-bundle-");
    const store = await openStore(dataDir, new EncryptedStore({ dataDir, key: randomBytes(32) }));
    await store.addLesson({
      name: LESSON_NAME,
      steps: [{ title: "Open File", instruction: "Click the File menu." }],
      outcome: null,
    });
    expect(existsSync(join(dataDir, LESSONS_SEALED_FILE))).toBe(true);
    const bundle = buildRedactedSupportBundle({
      appVersion: "1.0.0",
      edition: "community",
      platform: "linux",
      arch: "x64",
      nodeVersion: process.version,
      selfCheck: {
        lines: [],
        storage: await storageReport(dataDir, join(dataDir, "models"), null),
        freeBytes: null,
      },
      recentErrors: [],
    });
    const json = formatSupportBundleJson(bundle);
    expect(json).not.toMatch(/lessons/i);
    expect(json).not.toContain(LESSON_NAME);
    expect(json).not.toContain("Click the File menu.");
  });
});
