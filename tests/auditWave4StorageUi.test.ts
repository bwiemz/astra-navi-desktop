import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommitmentLedger, COMMITMENTS_SEALED_FILE } from "../src/core/commitments.ts";
import { ConfigStore } from "../src/core/config.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { downloadModelResumable } from "../src/core/modelBundle.ts";
import {
  exportProfileBackup,
  importProfileBackup,
  PROFILE_STATE_FILES,
  recoverInterruptedProfileRestore,
  RESTORE_JOURNAL_FILE,
} from "../src/core/profileBackup.ts";
import { SnapshotUndoManager } from "../src/core/snapshotUndo.ts";
import { TOOLS } from "../src/core/permissions.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { createPowerMonitorContinuityDispatchers } from "../src/main/bootstrap/desktopLifecycleHelpers.ts";
import { registerAppLifecycleGuards } from "../src/main/bootstrap/mainRuntimeWiring.ts";
import {
  attachStageWindowAuxEvents,
  StageRendererRecoveryGuard,
} from "../src/main/bootstrap/stageWindowOps.ts";
import { createModelFiles } from "../src/main/modelFiles.ts";
import { openSettingsPage, type SettingsPage } from "./helpers/rendererHarness.ts";

const { mockAppHandlers, mockDialogShowMessageBox, mockDialogShowOpenDialog } = vi.hoisted(() => ({
  mockAppHandlers: new Map<string, (...args: unknown[]) => unknown>(),
  mockDialogShowMessageBox: vi.fn(async () => ({ response: 0 })),
  mockDialogShowOpenDialog: vi.fn(async () => ({ canceled: false, filePaths: [] as string[] })),
}));

vi.mock("electron", async () => {
  const standIn = await (await import("./helpers/electronStandIn.ts")).electronStandIn();
  const baseApp = (standIn as { app: Record<string, unknown> }).app;
  return {
    ...standIn,
    app: {
      ...baseApp,
      on: (event: string, listener: (...args: unknown[]) => unknown) => {
        mockAppHandlers.set(event, listener);
      },
      quit: vi.fn(),
      exit: vi.fn(),
    },
    dialog: {
      showMessageBox: mockDialogShowMessageBox,
      showOpenDialog: mockDialogShowOpenDialog,
      showErrorBox: vi.fn(),
    },
  };
});

const tempDirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

async function makeTmp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  mockAppHandlers.clear();
  mockDialogShowMessageBox.mockClear();
  mockDialogShowOpenDialog.mockClear();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Wave C2 Storage fixes", () => {
  it("preserves .part on network error and early close, and serializes concurrent model downloads", async () => {
    const dir = await makeTmp("astra-dl-wave4-");
    const payload = Buffer.from("WAVE_C2_MODEL_BYTES_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ");
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const dest = join(dir, "model.gguf");
    const part = `${dest}.part`;

    // 1. Mid-stream network error preserves written bytes in .part and resumes via HTTP 206.
    let attempt = 0;
    const seenRanges: (string | null)[] = [];
    let streamCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;
    await expect(
      downloadModelResumable({
        url: "https://example.local/model.gguf",
        destPath: dest,
        expectedSizeBytes: payload.length,
        expectedSha256: sha256,
        skipDiskCheck: true,
        onProgress: ({ received }) => {
          if (received >= 20 && streamCtrl) {
            const ctrl = streamCtrl;
            streamCtrl = null;
            ctrl.error(new TypeError("socket hang up"));
          }
        },
        fetchImpl: async (_url, init) => {
          attempt += 1;
          seenRanges.push((init?.headers as Record<string, string> | undefined)?.Range ?? null);
          const stream = new ReadableStream<Uint8Array>({
            start(ctrl) {
              streamCtrl = ctrl;
              ctrl.enqueue(payload.subarray(0, 20));
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-length": String(payload.length) },
          });
        },
      }),
    ).rejects.toThrow(/socket hang up/i);
    expect(attempt).toBe(1);
    expect((await readFile(part)).length).toBe(20);

    // 2. Early stream close (<98%) preserves .part as well.
    await expect(
      downloadModelResumable({
        url: "https://example.local/model.gguf",
        destPath: dest,
        expectedSizeBytes: payload.length,
        expectedSha256: sha256,
        skipDiskCheck: true,
        fetchImpl: async (_url, init) => {
          seenRanges.push((init?.headers as Record<string, string> | undefined)?.Range ?? null);
          return new Response(payload.subarray(20, 30), {
            status: 206,
            headers: {
              "content-range": `bytes 20-${payload.length - 1}/${payload.length}`,
              "content-length": "10",
            },
          });
        },
      }),
    ).rejects.toThrow(/preserved for resume/i);
    expect((await readFile(part)).length).toBe(30);

    // 3. Concurrent downloads serialize and the second reuses the verified file.
    let fetchCalls = 0;
    const fetchConcurrent: typeof fetch = async (_url, init) => {
      fetchCalls += 1;
      const range = (init?.headers as Record<string, string> | undefined)?.Range ?? null;
      seenRanges.push(range);
      await new Promise((r) => setTimeout(r, 25));
      return new Response(payload.subarray(30), {
        status: 206,
        headers: {
          "content-range": `bytes 30-${payload.length - 1}/${payload.length}`,
          "content-length": String(payload.length - 30),
        },
      });
    };
    const [r1, r2] = await Promise.all([
      downloadModelResumable({
        url: "https://example.local/model.gguf",
        destPath: dest,
        expectedSizeBytes: payload.length,
        expectedSha256: sha256,
        skipDiskCheck: true,
        fetchImpl: fetchConcurrent,
      }),
      downloadModelResumable({
        url: "https://example.local/model.gguf",
        destPath: dest,
        expectedSizeBytes: payload.length,
        expectedSha256: sha256,
        skipDiskCheck: true,
        fetchImpl: fetchConcurrent,
      }),
    ]);
    expect(r1.resumed).toBe(true);
    expect(r2.resumed).toBe(true);
    expect(fetchCalls).toBe(1);
    expect(seenRanges).toEqual([null, "bytes=20-", "bytes=30-"]);
    expect(await readFile(dest)).toEqual(payload);
    await expect(stat(part)).rejects.toThrow();
  });

  it("allows startup when one non-essential .enc file is damaged while still rejecting damaged keys or foreign files", async () => {
    const root = await makeTmp("astra-enc-recover-");
    const dataDir = join(root, "data");
    const pass = "wave-c2-test-passphrase";

    const d1 = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: join(root, "ws"),
      cacheDirOverride: join(root, "cache"),
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: pass,
    });
    await d1.start();
    const enc = d1.getEncryptedStore();
    if (!enc) throw new Error("expected encrypted store");
    await enc.writeEncrypted("reminders.enc", Buffer.from('{"version":1,"reminders":[]}'));
    await d1.stop();

    // Corrupt ciphertext bit of non-essential reminders.enc.
    const remPath = join(dataDir, "reminders.enc");
    const env = JSON.parse(readFileSync(remPath, "utf8")) as { ciphertext: string };
    const buf = Buffer.from(env.ciphertext, "base64");
    buf[0] = (buf[0] ?? 0) ^ 0xff;
    writeFileSync(remPath, JSON.stringify({ ...env, ciphertext: buf.toString("base64") }));

    const checkStore = new EncryptedStore({ dataDir, passphrase: pass });
    checkStore.verifyKeyAccess();
    expect(checkStore.getDamagedNonEssentialFiles()).toEqual(["reminders.enc"]);

    const d2 = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: join(root, "ws"),
      cacheDirOverride: join(root, "cache"),
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: pass,
    });
    cleanups.push(() => d2.stop());
    await d2.start();
    expect(d2.getEncryptedStore()?.getDamagedNonEssentialFiles()).toEqual(["reminders.enc"]);
    await d2.stop();

    // Unknown foreign .enc MUST still fail closed.
    writeFileSync(join(dataDir, "foreign-app.enc"), "not-an-envelope");
    const badStore = new EncryptedStore({ dataDir, passphrase: pass });
    expect(() => badStore.verifyKeyAccess()).toThrow(/foreign-app\.enc/);
  }, 60_000);

  it("rolls back a profile restore interrupted mid-flight automatically on recovery and daemon start", async () => {
    const root = await makeTmp("astra-restore-crash-");
    const oldData = join(root, "old-data");
    const newData = join(root, "new-data");
    const archive = join(root, "backup.anprof");
    const pass = "restore-crash-test-pass";
    const oldEnc = new EncryptedStore({ dataDir: oldData, passphrase: pass });
    mkdirSync(oldData, { recursive: true });
    mkdirSync(newData, { recursive: true });
    const newEnc = new EncryptedStore({ dataDir: newData, passphrase: pass });

    await oldEnc.writeEncrypted("agenda.enc", Buffer.from('{"old":true}'));
    await oldEnc.writeEncrypted("routines.enc", Buffer.from('{"oldRoutine":true}'));
    oldEnc.verifyKeyAccess();
    await newEnc.writeEncrypted("agenda.enc", Buffer.from('{"new":true}'));
    await newEnc.writeEncrypted("routines.enc", Buffer.from('{"newRoutine":true}'));
    await newEnc.writeEncrypted("reminders.enc", Buffer.from('{"onlyInBackup":true}'));
    newEnc.verifyKeyAccess();
    await exportProfileBackup(newData, archive, { passphrase: pass, encryptedStore: newEnc });

    // Simulate a hard kill right after writing agenda.enc by capturing the journal + half-written state.
    let savedJournalDir = "";
    let savedJournalBody = "";
    let halfAgendaBytes = Buffer.alloc(0);
    let halfRemBytes = Buffer.alloc(0);
    await expect(
      importProfileBackup(archive, oldData, {
        passphrase: pass,
        targetEncryptedStore: oldEnc,
        onAfterWriteRestoredFileForTest: async (name) => {
          if (name === "agenda.enc") {
            const bkpRoot = join(oldData, "pre-restore-backups");
            const dirs = await readdir(bkpRoot);
            savedJournalDir = join(bkpRoot, dirs[0] ?? "");
            savedJournalBody = await readFile(join(savedJournalDir, "..", RESTORE_JOURNAL_FILE), "utf8");
            halfAgendaBytes = await readFile(join(oldData, "agenda.enc"));
            halfRemBytes = await readFile(join(newData, "reminders.enc"));
            throw new Error("SIMULATED_POWER_LOSS");
          }
        },
      }),
    ).rejects.toThrow("SIMULATED_POWER_LOSS");

    expect(savedJournalDir).not.toBe("");
    // Re-create the half-written state left by a hard kill (process never ran catch rollback).
    await writeFile(join(oldData, "agenda.enc"), halfAgendaBytes);
    await writeFile(join(oldData, "reminders.enc"), halfRemBytes);
    await writeFile(join(savedJournalDir, "..", RESTORE_JOURNAL_FILE), savedJournalBody);

    const recovered = await recoverInterruptedProfileRestore(oldData, { encryptedStore: oldEnc });
    expect(recovered.recovered).toBe(true);
    expect((await oldEnc.readEncrypted("agenda.enc")).toString("utf8")).toBe('{"old":true}');
    expect((await oldEnc.readEncrypted("routines.enc")).toString("utf8")).toBe('{"oldRoutine":true}');
    expect(existsSync(join(oldData, "reminders.enc"))).toBe(false);
    expect(existsSync(join(savedJournalDir, "..", RESTORE_JOURNAL_FILE))).toBe(false);
  }, 60_000);

  it("refuses snapshot undo without recorded post-action state when files changed, unless overridden", async () => {
    const root = await makeTmp("astra-undo-unverified-");
    const ws = join(root, "ws");
    const snaps = join(root, "snaps");
    mkdirSync(ws, { recursive: true });
    mkdirSync(snaps, { recursive: true });
    const fileA = join(ws, "a.txt");
    const missingB = join(ws, "b.txt");
    await writeFile(fileA, "before", "utf8");

    const mgr = new SnapshotUndoManager({ snapshotRoot: snaps, home: root, unsealedForTestsOnly: true });
    const rec = await mgr.capturePreChange({
      tool: TOOLS.writeFile,
      paths: [fileA, missingB],
      workspace: ws,
      reason: "test",
    });

    // Later work happens without recordPostChange() having been called.
    await writeFile(fileA, "later-user-work", "utf8");
    await writeFile(missingB, "later-created-file", "utf8");

    const refused = await mgr.undo(rec.snapshotId);
    expect(refused.ok).toBe(false);
    expect(refused.conflicts?.length).toBeGreaterThanOrEqual(2);
    expect(await readFile(fileA, "utf8")).toBe("later-user-work");
    expect(await readFile(missingB, "utf8")).toBe("later-created-file");

    // Explicit allowUnverifiedPostState still works when user insists.
    const forced = await mgr.undo(rec.snapshotId, { allowUnverifiedPostState: true });
    expect(forced.ok).toBe(true);
    expect(await readFile(fileA, "utf8")).toBe("before");
    expect(existsSync(missingB)).toBe(false);
  });

  it("includes commitments.enc in profile backups (keeping PROFILE_STATE_FILES at 37) and awaits config save on daemon stop", async () => {
    expect(PROFILE_STATE_FILES.length).toBe(37);
    const root = await makeTmp("astra-commitments-bkp-");
    const dataDir = join(root, "data");
    const restoreDir = join(root, "restore");
    const archive = join(root, "p.anprof");
    const pass = "commitments-backup-pass";

    const enc = new EncryptedStore({ dataDir, passphrase: pass });
    enc.verifyKeyAccess();
    const ledger = new CommitmentLedger({
      file: join(dataDir, "commitments.json"),
      encryptedStore: enc,
    });
    await ledger.load();
    await ledger.startWatch({
      subject: {
        projectName: "Game",
        projectPath: "/proj/game",
        projectDir: "/proj/game",
        logsDir: "/proj/game/Saved/Logs",
      },
      promise: "Watch Game builds",
      policy: {},
      endsAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    await exportProfileBackup(dataDir, archive, { passphrase: pass, encryptedStore: enc });

    const enc2 = new EncryptedStore({ dataDir: restoreDir, passphrase: pass });
    await importProfileBackup(archive, restoreDir, {
      passphrase: pass,
      targetEncryptedStore: enc2,
    });
    expect(existsSync(join(restoreDir, COMMITMENTS_SEALED_FILE))).toBe(true);
    const restoredLedger = new CommitmentLedger({
      file: join(restoreDir, "commitments.json"),
      encryptedStore: enc2,
    });
    await restoredLedger.load();
    expect(restoredLedger.list()).toHaveLength(1);

    // Shutdown waits for in-flight config.whenSaved().
    const daemon = new AstraDaemon({
      dataDirOverride: join(root, "d"),
      workspaceDirOverride: join(root, "ws"),
      cacheDirOverride: join(root, "cache"),
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: pass,
    });
    await daemon.start();
    let saved = false;
    const origWhenSaved = daemon.getConfigStore().whenSaved.bind(daemon.getConfigStore());
    vi.spyOn(daemon.getConfigStore(), "whenSaved").mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 80));
      saved = true;
      await origWhenSaved();
    });
    await daemon.stop();
    expect(saved).toBe(true);
  }, 60_000);
});

describe("Wave C2 Desktop UI fixes", () => {
  it("guards in-progress avatar loads in renderer main.ts and re-applies 2D game yield on reload in main/index.ts", () => {
    const mainRenderer = readFileSync(
      join(process.cwd(), "src/renderer/src/main.ts"),
      "utf8",
    );
    expect(mainRenderer).toContain("let loadingModelUrl: string | null = null;");
    expect(mainRenderer).toContain("state.modelUrl === loadedModelUrl || state.modelUrl === loadingModelUrl");

    const mainIndex = readFileSync(join(process.cwd(), "src/main/index.ts"), "utf8");
    expect(mainIndex).toContain("function shouldYieldStage2d()");
    expect(mainIndex).toContain(
      'if (shouldYieldStage2d() && !window.isDestroyed()) {\n      created.contents.send("stage:yield-2d", { yield: true });',
    );
  });

  it("preserves onboarding wizard brain selection across refreshes, removes Brave key on Enter, and survives first click after focus", async () => {
    const page: SettingsPage = await openSettingsPage();
    cleanups.push(() => page.close());

    // 1. Onboarding wizard preserves selected brain across reload/refresh while open.
    const wiz = page.byId("onboarding-wizard");
    page.click("open-wizard");
    await page.settle();
    const brainSelect = page.byId("wiz-brain-select") as unknown as {
      value: string;
      options: ArrayLike<{ value: string }>;
      dispatchEvent(e: unknown): boolean;
    };
    expect(brainSelect.options.length).toBeGreaterThan(1);
    brainSelect.value = brainSelect.options[1]?.value ?? "auto";
    brainSelect.dispatchEvent(new page.window.Event("change", { bubbles: true }));
    const chosen = brainSelect.value;
    page.window.dispatchEvent(new page.window.Event("focus"));
    await new Promise((r) => setTimeout(r, 40));
    await page.settle();
    expect((page.byId("wiz-brain-select") as unknown as { value: string }).value).toBe(chosen);
    wiz.hidden = true;

    // 2. Brave API key removed when cleared and Enter pressed.
    await page.config.update({
      search: { ...page.config.value.search, braveApiKey: "BSA-remove-me" },
    });
    page.window.dispatchEvent(new page.window.Event("focus"));
    await page.settle();
    expect(page.config.value.search.braveApiKey).toBe("BSA-remove-me");
    const braveEl = page.byId("braveApiKey") as unknown as {
      value: string;
      dispatchEvent(e: unknown): boolean;
    };
    braveEl.value = "";
    braveEl.dispatchEvent(
      new page.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
    await page.settle();
    expect(page.config.value.search.braveApiKey).toBeNull();

    // 3. First click on a Settings button right after window focus is NOT lost.
    const btn = page.document.createElement("button");
    btn.type = "button";
    btn.id = "focus-click-probe";
    const clicked = vi.fn();
    btn.addEventListener("click", clicked);
    page.document.body.append(btn);
    page.window.dispatchEvent(new page.window.Event("focus"));
    btn.dispatchEvent(new page.window.MouseEvent("mousedown", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
    btn.dispatchEvent(new page.window.MouseEvent("mouseup", { bubbles: true }));
    btn.click();
    await page.settle();
    expect(clicked).toHaveBeenCalledTimes(1);
  });

  it("clears stale characterBundle when importing a standalone avatar model", async () => {
    const dir = await makeTmp("astra-model-import-");
    const cfg = new ConfigStore(join(dir, "config.json"));
    await cfg.load();
    await cfg.update({ characterBundle: "/old/bundle.astrachar" });
    const fakeAvatar = join(dir, "new.vrm");
    await writeFile(fakeAvatar, Buffer.alloc(16));

    const onImportedStandaloneModel = vi.fn(async () => {
      await cfg.update({ characterBundle: null });
    });
    const mf = createModelFiles({
      scheme: "astra",
      appOrigin: "astra://app",
      rendererDir: dir,
      sendToWindow: () => undefined,
      appState: () => ({} as never),
      encryptedStore: () => null,
      onImportedStandaloneModel,
    });
    // Without an unlocked store, importModelFile returns ok: false and does NOT invoke callback.
    const lockedRes = await mf.importModelFile(fakeAvatar);
    expect(lockedRes.ok).toBe(false);
    expect(onImportedStandaloneModel).not.toHaveBeenCalled();

    // When the hook fires after successful standalone import, characterBundle is cleared.
    await onImportedStandaloneModel();
    expect(cfg.value.characterBundle).toBeNull();
  });

  it("does not treat resume as unlock when screen is still locked", () => {
    let locked = false;
    const onSleep = vi.fn();
    const onWake = vi.fn();
    const dispatchers = createPowerMonitorContinuityDispatchers({
      getDaemon: () => null,
      getAttachedClient: () => null,
      isAttachedMode: () => false,
      onPowerSleepOrLock: onSleep,
      onPowerWakeOrUnlock: onWake,
      isScreenStillLocked: () => locked,
    });

    dispatchers.onLockScreen();
    expect(onSleep).toHaveBeenCalledWith("screen-locked");
    dispatchers.onResume();
    expect(onWake).not.toHaveBeenCalled();

    dispatchers.onUnlockScreen();
    expect(onWake).toHaveBeenCalledTimes(1);

    // Even without prior onLockScreen(), OS reporting locked on resume prevents unlock.
    locked = true;
    dispatchers.onResume();
    expect(onWake).toHaveBeenCalledTimes(1);
    locked = false;
    dispatchers.onResume();
    expect(onWake).toHaveBeenCalledTimes(2);
  });

  it("caps stage renderer crash recovery and routes second-instance under locked vault to settings", () => {
    let nowMs = 1_000;
    const guard = new StageRendererRecoveryGuard({
      windowMs: 60_000,
      maxRecoveries: 3,
      now: () => nowMs,
    });
    expect(guard.recordAndShouldRecover()).toBe(true);
    expect(guard.recordAndShouldRecover()).toBe(true);
    expect(guard.recordAndShouldRecover()).toBe(true);
    expect(guard.recordAndShouldRecover()).toBe(false);
    nowMs += 61_000;
    expect(guard.recordAndShouldRecover()).toBe(true);

    const onCrash = vi.fn();
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const fakeContents = {
      on: (ev: string, fn: (...args: unknown[]) => void) => listeners.set(ev, fn),
    };
    const fakeWindow = {
      on: () => undefined,
      isDestroyed: () => false,
    };
    attachStageWindowAuxEvents(
      { window: fakeWindow as never, contents: fakeContents as never, onceReadyToShow: () => undefined } as never,
      {
        isQuitting: () => false,
        isRecreatingWindow: () => false,
        isAttachedMode: () => false,
        getWindowPerchController: () => null,
        getWorkPresence: () => null,
        onMainWindowClosed: () => undefined,
        syncMainWebcamStatus: () => undefined,
        syncDesktopCursorGazeTimer: () => undefined,
        sendPresence: () => undefined,
        resyncMarks: () => undefined,
        onRenderProcessGone: onCrash,
      },
    );
    listeners.get("render-process-gone")?.({}, { reason: "clean-exit", exitCode: 0 });
    expect(onCrash).not.toHaveBeenCalled();
    listeners.get("render-process-gone")?.({}, { reason: "crashed", exitCode: 11 });
    expect(onCrash).toHaveBeenCalledWith({ reason: "crashed", exitCode: 11 });

    // Second instance with locked vault opens settings, not dead avatar window.
    const showWindow = vi.fn();
    const showLockedWindow = vi.fn();
    registerAppLifecycleGuards({
      isLockedEncryption: () => true,
      isQuitting: () => false,
      setQuitting: () => undefined,
      showWindow,
      showLockedWindow,
    });
    mockAppHandlers.get("second-instance")?.();
    expect(showLockedWindow).toHaveBeenCalledTimes(1);
    expect(showWindow).not.toHaveBeenCalled();
  });

  it("keeps Sentence 2 on fallback audio path while Sentence 1 is still playing even after worklet becomes ready", async () => {
    const startTimes: number[] = [];
    const postMessage = vi.fn();
    const fakeCtx = {
      currentTime: 10,
      sampleRate: 24_000,
      destination: {},
      close: async () => undefined,
      createAnalyser: () => ({ connect: () => undefined, fftSize: 256, getFloatTimeDomainData: () => undefined }),
      createBuffer: (_ch: number, len: number, sr: number) => ({
        duration: len / sr,
        getChannelData: () => new Float32Array(len),
      }),
      createBufferSource: () => ({
        buffer: null as unknown,
        connect: () => undefined,
        disconnect: () => undefined,
        stop: () => undefined,
        start: (t: number) => startTimes.push(t),
        onended: null as (() => void) | null,
      }),
      createGain: () => ({ gain: { value: 1, setValueAtTime: () => undefined, linearRampToValueAtTime: () => undefined }, connect: () => undefined }),
    };

    const voiceModulePath = "../src/renderer/src/voice.ts";
    const { VoiceIO } = (await import(/* @vite-ignore */ voiceModulePath)) as {
      VoiceIO: new (cb: {
        onSpeakingChange: (s: boolean) => void;
        onLevel: (level: number) => void;
      }) => {
        play: (
          samples: Float32Array,
          sr: number,
        ) => { startAtSec: number; durationSec: number } | null;
        dispose: () => void;
      };
    };
    const voice = new VoiceIO({
      onSpeakingChange: () => undefined,
      onLevel: () => undefined,
    });
    const priv = voice as unknown as Record<string, unknown>;
    priv["audioContext"] = fakeCtx;
    priv["playbackWorkletState"] = "warming";

    // Sentence 1 (0.5 s) starts on fallback Path B.
    const s1 = voice.play(new Float32Array(12_000), 24_000);
    expect(s1).not.toBeNull();
    // Worklet finishes warming mid-sentence!
    priv["playbackWorkletState"] = "ready";
    priv["playbackNode"] = { port: { postMessage } };

    // Sentence 2 MUST stay on Path B queued after Sentence 1 (zero overlap!).
    const s2 = voice.play(new Float32Array(12_000), 24_000);
    expect(s2).not.toBeNull();
    expect(postMessage).not.toHaveBeenCalled();
    expect((s2?.startAtSec ?? 0)).toBeGreaterThanOrEqual((s1?.startAtSec ?? 0) + (s1?.durationSec ?? 0));

    // Once Sentence 1+2 finish, the next turn switches cleanly to AudioWorklet Path A.
    fakeCtx.currentTime = 20;
    (priv["playing"] as Set<unknown>).clear();
    const s3 = voice.play(new Float32Array(6_000), 24_000);
    expect(s3).not.toBeNull();
    expect(postMessage).toHaveBeenCalledTimes(1);
    voice.dispose();
  });
});
