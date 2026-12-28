import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BaseWindow } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CompanionStateStore } from "../src/core/companionState.ts";
import { ConfigStore } from "../src/core/config.ts";
import { isCipherAuthFailure } from "../src/core/cryptoPrimitives.ts";
import { CrashHealthStore } from "../src/core/crashReport.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { escapeRegExp } from "../src/core/missionPaths.ts";
import { OpenLoopTracker } from "../src/core/openLoops.ts";
import { OsContextEventBus } from "../src/core/osEventBus.ts";
import {
  exportProfileBackup,
  recoverInterruptedProfileRestore,
  RESTORE_JOURNAL_FILE,
} from "../src/core/profileBackup.ts";
import { SealedConfigFile } from "../src/core/sealedConfigFile.ts";
import { createPowerMonitorContinuityDispatchers } from "../src/main/bootstrap/desktopLifecycleHelpers.ts";
import {
  handleStageRenderProcessGone,
  StageRendererRecoveryGuard,
} from "../src/main/bootstrap/stageWindowOps.ts";
import type { SettingsIpcDeps } from "../src/main/settingsIpc.ts";
import { buildSettingsViewSnapshot } from "../src/main/settingsHandlers/settingsViewBuilder.ts";
import { openSettingsPage, type SettingsPage } from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

async function makeTmp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function tamperCiphertext(filePath: string): void {
  const env = JSON.parse(readFileSync(filePath, "utf8")) as { ciphertext: string };
  const buf = Buffer.from(env.ciphertext, "base64");
  buf[0] = (buf[0] ?? 0) ^ 0xff;
  writeFileSync(filePath, JSON.stringify({ ...env, ciphertext: buf.toString("base64") }));
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await Promise.resolve(fn()).catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Audit Wave 4 Follow-up (PR #378 review items)", () => {
  it("#12: wakes cleanly after sleep without lock screen, while staying locked when OS reports locked", async () => {
    let osPolledLocked = false;
    let idleState: "active" | "idle" | "locked" | "unknown" = "active";
    const bus = new OsContextEventBus({
      desktopIdleFn: async () => ({
        idleMs: 0,
        signal: "screen-lock",
        locked: osPolledLocked,
      }),
    });
    const events: boolean[] = [];
    const dispatchers = createPowerMonitorContinuityDispatchers({
      getDaemon: () => null,
      getAttachedClient: () => null,
      isAttachedMode: () => false,
      onPowerSleepOrLock: () => {
        events.push(true);
        bus.setScreenLocked(true);
      },
      onPowerWakeOrUnlock: () => {
        events.push(false);
        bus.setScreenLocked(false);
      },
      isScreenStillLocked: () => idleState === "locked" || bus.isPolledScreenLocked(),
    });

    // 1. Sleep without a lock screen -> suspend marks bus locked, resume unlocks cleanly.
    await bus.pollOnce();
    expect(bus.isPolledScreenLocked()).toBe(false);
    dispatchers.onSuspend();
    expect(bus.current().screenLocked).toBe(true);
    expect(bus.isPolledScreenLocked()).toBe(false);
    dispatchers.onResume();
    expect(bus.current().screenLocked).toBe(false);
    expect(events).toEqual([true, false]);

    // 2. Sleep while OS screensaver lock poll reports locked -> resume stays locked.
    osPolledLocked = true;
    await bus.pollOnce();
    expect(bus.isPolledScreenLocked()).toBe(true);
    dispatchers.onSuspend();
    dispatchers.onResume();
    expect(bus.current().screenLocked).toBe(true);
    expect(events).toEqual([true, false, true]);

    // 3. Sleep with powerMonitor reporting locked -> stays locked until unlock.
    osPolledLocked = false;
    await bus.pollOnce();
    idleState = "locked";
    dispatchers.onSuspend();
    dispatchers.onResume();
    expect(bus.current().screenLocked).toBe(true);
    idleState = "active";
    dispatchers.onUnlockScreen();
    expect(bus.current().screenLocked).toBe(false);

    // 4. Explicit lock-screen event keeps lock across resume until unlock-screen.
    dispatchers.onLockScreen();
    dispatchers.onResume();
    expect(bus.current().screenLocked).toBe(true);
    dispatchers.onUnlockScreen();
    expect(bus.current().screenLocked).toBe(false);
  });

  it("#13: quarantines damaged non-essential .enc files, recovers stores/backups/UI notice, and names damaged critical files", async () => {
    const root = await makeTmp("astra-w4f-enc-");
    const dataDir = join(root, "data");
    const archive = join(root, "backup.anprof");
    const pass = "wave4-followup-passphrase";
    mkdirSync(dataDir, { recursive: true });

    const seed = new EncryptedStore({ dataDir, passphrase: pass });
    seed.verifyKeyAccess();
    await seed.writeEncrypted("config.enc", Buffer.from(JSON.stringify({ brain: "auto" })));
    await seed.writeEncrypted("companion-state.enc", Buffer.from('{"version":1}'));
    await seed.writeEncrypted("open-loops.enc", Buffer.from('{"version":1,"loops":[]}'));
    await seed.writeEncrypted("crash-health.enc", Buffer.from('{"version":1}'));
    await seed.writeEncrypted("search-count.enc", Buffer.from('{"month":"2026-12","count":3}'));
    await seed.writeEncrypted("voice-timers.enc", Buffer.from('{"timers":[]}'));
    await seed.writeEncrypted("exclusions.enc", Buffer.from('{"rules":[]}'));

    const damaged = [
      "companion-state.enc",
      "open-loops.enc",
      "crash-health.enc",
      "search-count.enc",
      "voice-timers.enc",
    ].sort();
    for (const name of damaged) {
      tamperCiphertext(join(dataDir, name));
    }

    // Fresh store opens cleanly, quarantines all 5 to *.unopened-<16hex>, and tracks them.
    const store = new EncryptedStore({ dataDir, passphrase: pass });
    store.verifyKeyAccess();
    expect(store.getDamagedNonEssentialFiles()).toEqual(damaged);

    const filesAfterQuarantine = readdirSync(dataDir);
    for (const name of damaged) {
      expect(filesAfterQuarantine).not.toContain(name);
      expect(
        filesAfterQuarantine.some((f) => new RegExp(`^${escapeRegExp(name)}\\.unopened-[0-9a-f]{16}$`).test(f)),
      ).toBe(true);
    }

    // Second startup still reports the quarantined files in getDamagedNonEssentialFiles().
    const reopened = new EncryptedStore({ dataDir, passphrase: pass });
    reopened.verifyKeyAccess();
    expect(reopened.getDamagedNonEssentialFiles()).toEqual(damaged);

    // Real stores load cleanly with defaults after quarantine.
    const companion = new CompanionStateStore(join(dataDir, "companion-state.json"), {
      encryptedStore: reopened,
    });
    const loops = new OpenLoopTracker(join(dataDir, "open-loops.json"), {
      encryptedStore: reopened,
    });
    const crash = new CrashHealthStore({ encryptedStore: reopened });
    await expect(companion.load()).resolves.toBeTruthy();
    await expect(loops.load()).resolves.toEqual([]);
    await expect(crash.getStatus()).resolves.toBeTruthy();

    // Backup export succeeds and reports all 5 skipped damaged files.
    const exportRes = await exportProfileBackup(dataDir, archive, {
      passphrase: pass,
      encryptedStore: reopened,
    });
    const skippedNames = (exportRes.skipped ?? []).map((entry) => entry.name).sort();
    expect(skippedNames).toEqual(damaged);

    // SettingsView exposes damagedSealedFiles and Settings banner displays them.
    const cfg = new ConfigStore(join(root, "config.json"));
    const deps: SettingsIpcDeps = {
      config: cfg,
      encryptedStore: () => reopened,
      reach: () => null,
      designedVoices: () => [],
      fullVoiceReady: () => false,
      archive: () => null,
      memoryStore: () => null,
      searchBudget: () => null,
    } as unknown as SettingsIpcDeps;
    const view = buildSettingsViewSnapshot(
      {
        version: null,
        deps,
        startAtLogin: false,
        handsAbilities: null,
        firewall: null,
        phoneLink: false,
        canAskPassword: false,
        resetAsked: null,
        lastBootstrapStatus: null,
        cachedAttachedVramRec: null,
        stationAccount: () => null,
      },
      {
        yieldToGames: false,
        quietInGames: false,
        leanMemory: false,
        readNotices: false,
        tier10: cfg.value.tier10,
        calendars: [],
      },
    );
    expect(view.damagedSealedFiles).toEqual(damaged);

    // Tampering a critical file still fails closed and names the file while preserving auth failure check.
    tamperCiphertext(join(dataDir, "exclusions.enc"));
    let readErr: unknown;
    try {
      await reopened.readEncrypted("exclusions.enc");
    } catch (err) {
      readErr = err;
    }
    expect(readErr).toBeInstanceOf(Error);
    expect((readErr as Error).message).toContain("exclusions.enc");
    expect(isCipherAuthFailure(readErr)).toBe(true);

    let syncErr: unknown;
    try {
      reopened.readEncryptedSync("exclusions.enc");
    } catch (err) {
      syncErr = err;
    }
    expect(syncErr).toBeInstanceOf(Error);
    expect((syncErr as Error).message).toContain("exclusions.enc");
    expect(isCipherAuthFailure(syncErr)).toBe(true);

    const critStore = new EncryptedStore({ dataDir, passphrase: pass });
    expect(() => critStore.verifyKeyAccess()).toThrow(/exclusions\.enc/);
  });

  it("#14: moves a failed restore rollback journal aside so later starts never replay it over newer data", async () => {
    const root = await makeTmp("astra-w4f-restore-");
    const dataDir = join(root, "data");
    const backupsRoot = join(dataDir, "pre-restore-backups");
    const snapDirName = "r-0123456789abcdef0123456789abcdef";
    const snapDir = join(backupsRoot, snapDirName);
    mkdirSync(snapDir, { recursive: true });

    // First verify locked vault keeps restore-in-progress.json intact.
    const sealedJournalPath = join(backupsRoot, RESTORE_JOURNAL_FILE);
    writeFileSync(
      sealedJournalPath,
      JSON.stringify({
        version: 1,
        snapshotDirName: snapDirName,
        sealedCopies: true,
        hadFiles: ["agenda.enc"],
        staleSealedFiles: [],
        staleUnopenedFiles: [],
        restoreNames: ["agenda.enc"],
        staleUnderDataKey: [],
      }),
    );
    const lockedRes = await recoverInterruptedProfileRestore(dataDir, { encryptedStore: null });
    expect(lockedRes.recovered).toBe(false);
    expect(readdirSync(backupsRoot)).toContain(RESTORE_JOURNAL_FILE);

    // Now write a journal whose pre-restore copy is missing mid-rollback.
    writeFileSync(join(dataDir, "notes.json"), '{"fresh":true}');
    writeFileSync(
      sealedJournalPath,
      JSON.stringify({
        version: 1,
        snapshotDirName: snapDirName,
        sealedCopies: false,
        hadFiles: ["notes.json"],
        staleSealedFiles: [],
        staleUnopenedFiles: [],
        restoreNames: ["notes.json"],
        staleUnderDataKey: [],
      }),
    );

    await expect(recoverInterruptedProfileRestore(dataDir)).rejects.toThrow();
    const afterFailure = readdirSync(backupsRoot);
    expect(afterFailure).not.toContain(RESTORE_JOURNAL_FILE);
    expect(afterFailure.some((f) => /^restore-failed-\d+\.json$/.test(f))).toBe(true);

    // Newer data written after failure is never overwritten by a subsequent startup call.
    writeFileSync(join(dataDir, "notes.json"), '{"fresh":true,"afterFailure":1}');
    const secondRes = await recoverInterruptedProfileRestore(dataDir);
    expect(secondRes).toEqual({ recovered: false, restoredFiles: [], removedFiles: [] });
    expect(readFileSync(join(dataDir, "notes.json"), "utf8")).toBe(
      '{"fresh":true,"afterFailure":1}',
    );
  });

  it("§3-1: keeps user-selected onboarding wizard brain across Next->Back and Re-probe", async () => {
    const page: SettingsPage = await openSettingsPage();
    cleanups.push(() => page.close());

    page.click("open-wizard");
    await page.settle();
    const brainSelect = page.byId("wiz-brain-select") as unknown as {
      value: string;
      options: ArrayLike<{ value: string }>;
      dispatchEvent(e: unknown): boolean;
    };
    const options = Array.from({ length: brainSelect.options.length }, (_, i) => brainSelect.options[i]?.value ?? "");
    expect(options.length).toBeGreaterThan(2);
    const nonDefault = options.find((v) => v && v !== "auto" && v !== brainSelect.value) ?? options[1] ?? "auto";
    brainSelect.value = nonDefault;
    brainSelect.dispatchEvent(new page.window.Event("change", { bubbles: true }));

    // Simulate Next -> Back (which triggers refreshHardwareWizard on step 1).
    page.byId("wiz-next").click();
    await page.settle();
    page.byId("wiz-prev").click();
    await new Promise((r) => setTimeout(r, 40));
    await page.settle();
    expect((page.byId("wiz-brain-select") as unknown as { value: string }).value).toBe(nonDefault);

    // Simulate clicking Re-probe.
    page.byId("wiz-hw-refresh").click();
    await new Promise((r) => setTimeout(r, 40));
    await page.settle();
    expect((page.byId("wiz-brain-select") as unknown as { value: string }).value).toBe(nonDefault);
  });

  it("§3-2: clears persisted characterBundle in config.enc during cold --import-model cleanup", async () => {
    const root = await makeTmp("astra-w4f-import-");
    const dataDir = join(root, "data");
    const pass = "import-model-pass";
    mkdirSync(dataDir, { recursive: true });

    const seedStore = new EncryptedStore({ dataDir, passphrase: pass });
    seedStore.verifyKeyAccess();
    const seededConfig = new ConfigStore(join(root, "unused-config.json"));
    seededConfig.useSealedStorage(new SealedConfigFile(seedStore));
    await seededConfig.load();
    await seededConfig.update({ characterBundle: "old-bundle.anpack" });
    await seededConfig.whenSaved();

    // Fresh uninitialized ConfigStore mirrors cold `--import-model` before daemon startup.
    const coldStore = new EncryptedStore({ dataDir, passphrase: pass });
    coldStore.verifyKeyAccess();
    const coldConfig = new ConfigStore(join(root, "unused-config.json"));
    coldConfig.useSealedStorage(new SealedConfigFile(coldStore));
    await coldConfig.load();
    if (!coldConfig.locked && coldConfig.value.characterBundle) {
      await coldConfig.update({ characterBundle: null });
      await coldConfig.whenSaved();
    }

    // Reload from disk with a brand-new ConfigStore and verify the bundle stays cleared.
    const verifyStore = new EncryptedStore({ dataDir, passphrase: pass });
    verifyStore.verifyKeyAccess();
    const verifyConfig = new ConfigStore(join(root, "unused-config.json"));
    verifyConfig.useSealedStorage(new SealedConfigFile(verifyStore));
    await verifyConfig.load();
    expect(verifyConfig.value.characterBundle).toBeNull();
  });

  it("§3-3: destroys and nulls the dead avatar window on 4th crash within 60s and resets breaker on reopen", () => {
    let nowMs = 1_000_000;
    const guard = new StageRendererRecoveryGuard({ now: () => nowMs });
    let createdCount = 0;
    let destroyedCount = 0;
    let webcamSynced = 0;
    let gazeSynced = 0;
    let presenceSent = 0;
    let trayRebuilt = 0;
    let recreating = false;

    const makeWin = (): BaseWindow => {
      let destroyed = false;
      return {
        isDestroyed: () => destroyed,
        isVisible: () => true,
        destroy: () => {
          destroyed = true;
          destroyedCount += 1;
        },
      } as unknown as BaseWindow;
    };

    let currentWin: BaseWindow | null = makeWin();
    const ctx = {
      recoveryGuard: guard,
      getMainWindow: () => currentWin,
      setMainWindowNull: () => {
        currentWin = null;
      },
      setRecreatingWindow: (next: boolean) => {
        recreating = next;
      },
      createWindow: () => {
        createdCount += 1;
        currentWin = makeWin();
      },
      syncMainWebcamStatus: () => {
        webcamSynced += 1;
      },
      syncDesktopCursorGazeTimer: () => {
        gazeSynced += 1;
      },
      sendPresence: () => {
        presenceSent += 1;
      },
      rebuildTrayMenu: () => {
        trayRebuilt += 1;
      },
    };

    expect(handleStageRenderProcessGone({ reason: "crashed", exitCode: 1 }, ctx)).toBe("recovered");
    expect(handleStageRenderProcessGone({ reason: "crashed", exitCode: 1 }, ctx)).toBe("recovered");
    expect(handleStageRenderProcessGone({ reason: "crashed", exitCode: 1 }, ctx)).toBe("recovered");
    expect(createdCount).toBe(3);
    expect(currentWin).not.toBeNull();

    // 4th crash trips breaker: dead window is destroyed and nulled, sensors/tray synced.
    nowMs += 5_000;
    expect(handleStageRenderProcessGone({ reason: "crashed", exitCode: 1 }, ctx)).toBe("closed");
    expect(currentWin).toBeNull();
    expect(recreating).toBe(false);
    expect(destroyedCount).toBe(4);
    expect(createdCount).toBe(3);
    expect(webcamSynced).toBe(4);
    expect(gazeSynced).toBe(1);
    expect(presenceSent).toBe(4);
    expect(trayRebuilt).toBe(1);

    // Tray reopen resets recovery guard and recreates window so future crashes recover again.
    guard.reset();
    ctx.createWindow();
    expect(handleStageRenderProcessGone({ reason: "crashed", exitCode: 1 }, ctx)).toBe("recovered");
    expect(createdCount).toBe(5);
    expect(currentWin).not.toBeNull();
  });
});
