import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HTMLDetailsElement } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SETTINGS_LOCKED_NOTHING_SAVED } from "../src/core/config.ts";
import type { KeyringSecretBackend } from "../src/core/encryptedStore.ts";
import type { AstraDaemonOptions } from "../src/daemon/runtime.ts";
import {
  HARNESS_PASSPHRASE,
  openSettingsPage,
  submitButton,
  type SettingsPage,
  type SettingsPageOptions,
} from "./helpers/rendererHarness.ts";
import { sealedConfigJsonOnDisk, topLevelFilesHolding } from "./helpers/sealedConfig.ts";
import { expectModeSync } from "./helpers/posixModes.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/**
 * The system half of "Her mind" in Settings, driven on the real page
 * (`tests/helpers/rendererHarness.ts`): profile backup and restore, the recovery key and
 * recovery passphrase, the panel shown while storage is locked, the offline switch, global
 * shortcuts, the window mode, the update check and Safe Mode. File dialogs and the restart
 * are Electron's, so they are the stand-in's: scripted answers, and a note that it was asked.
 */

/**
 * The page this test opened, or is still opening. Kept as the opening itself: a test that runs
 * out of time while its page opens (a daemon starts slowly on Windows) leaves that opening
 * going, and only one page may be open at a time, so every test after it would fail with "A
 * page is already open" unless the page is waited for and closed here.
 */
let opening: Promise<SettingsPage> | null = null;
const cleanups: (() => Promise<void>)[] = [];

function open(options?: SettingsPageOptions): Promise<SettingsPage> {
  const pending = openSettingsPage(options);
  opening = pending;
  return pending;
}

afterEach(async () => {
  const pending = opening;
  opening = null;
  try {
    // An opening that failed has closed what it had opened (see openSettingsPage).
    const page = await pending?.catch(() => null);
    await page?.close();
  } finally {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
  }
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** `text` as a pattern matching it alone: a Windows path's backslashes are escapes otherwise. */
function literally(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A keyring that lives in this test only: the real OS keyring is never asked. */
function memoryKeyring(): KeyringSecretBackend {
  const held = new Map<string, Buffer>();
  return {
    getSecret: (id) => {
      const secret = held.get(id);
      return secret ? Buffer.from(secret) : null;
    },
    setSecret: (id, secret) => {
      held.set(id, Buffer.from(secret));
    },
  };
}

/** A daemon whose data key is held by the (in-memory) OS keyring instead of a passphrase. */
function keyringDaemon(): Partial<AstraDaemonOptions> {
  return {
    encryptionPassphrase: undefined,
    keyring: memoryKeyring(),
    secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
  };
}

/** Types the backup passphrase into the page's own dialog and presses Continue. */
async function answerPassphrase(
  settings: SettingsPage,
  passphrase: string,
  again?: string,
): Promise<void> {
  expect(settings.isShown("profile-passphrase-dialog")).toBe(true);
  settings.fill("profile-passphrase-input", passphrase);
  if (again !== undefined) settings.fill("profile-passphrase-confirm", again);
  settings.click("profile-passphrase-submit");
  await settings.settle();
}

describe("Settings: profile backup and restore", () => {
  it("asks for the passphrase twice before exporting, and writes nothing when the user backs out", async () => {
    const settings = await open({ daemon: true });
    const target = join(await tempDir("astra-renderer-backup-"), "mine.anprof");

    settings.click("export-profile");
    expect(settings.text("passphrase-dialog-title")).toBe("Encrypt Profile Backup (.anprof)");
    expect(settings.isShown("profile-passphrase-confirm-wrap")).toBe(true);
    await answerPassphrase(settings, "   ", "   ");
    expect(settings.text("profile-passphrase-error")).toBe(
      "Passphrase cannot be empty or whitespace-only.",
    );
    await answerPassphrase(settings, "fake-backup-passphrase", "fake-backup-passphrasf");
    expect(settings.text("profile-passphrase-error")).toBe("Passphrases do not match.");
    expect(settings.isShown("profile-passphrase-dialog")).toBe(true);
    settings.click("profile-passphrase-cancel");
    await settings.settle();
    expect(settings.isShown("profile-passphrase-dialog")).toBe(false);
    expect(settings.text("profile-status")).toBe("Export canceled.");
    expect(settings.calls("settings:export-profile")).toEqual([]);

    // The passphrase given, the file dialog closed without choosing: still nothing written.
    settings.click("export-profile");
    await answerPassphrase(settings, "fake-backup-passphrase", "fake-backup-passphrase");
    expect(settings.text("profile-status")).toBe("Export canceled.");
    expect(settings.electron.dialog.calls.at(-1)).toMatchObject({
      kind: "save",
      options: { filters: [{ extensions: ["anprof"] }] },
    });
    expect(existsSync(target)).toBe(false);
    // The typed passphrase does not stay in the page.
    expect(settings.input("profile-passphrase-input").value).toBe("");
    expect(settings.input("profile-passphrase-confirm").value).toBe("");
  });

  it("exports to the chosen file, and restores from it only after Restore & Restart is chosen", async () => {
    const settings = await open({ daemon: true });
    const target = join(await tempDir("astra-renderer-backup-"), "mine.anprof");
    await settings.config.update({ doNotDisturb: true });

    settings.electron.dialog.save.push({ canceled: false, filePath: target });
    settings.click("export-profile");
    await answerPassphrase(settings, "fake-backup-passphrase", "fake-backup-passphrase");
    await settings.until(() => settings.stamp().text === "Exported profile", "the export");
    expect(settings.text("profile-status")).toMatch(
      new RegExp(
        `^Exported \\d+ files \\(\\d+ B, AES-256-GCM \\+ SHA-256 verified\\): ${literally(target)}`,
      ),
    );
    expect(statSync(target).size).toBeGreaterThan(100);
    // Sealed: the settings inside cannot be read from the file.
    expect(readFileSync(target, "latin1")).not.toContain("doNotDisturb");
    expect(settings.buttonById("export-profile").disabled).toBe(false);

    // Something changes after the backup was made.
    await settings.config.update({ doNotDisturb: false });
    const settingsFile = async (): Promise<{ doNotDisturb?: boolean }> =>
      (await settings.savedConfig()) as { doNotDisturb?: boolean };
    expect((await settingsFile()).doNotDisturb).toBe(false);

    // A wrong passphrase: said on the page, nothing replaced, no question asked.
    settings.electron.dialog.open.push({ canceled: false, filePaths: [target] });
    settings.click("import-profile");
    expect(settings.text("passphrase-dialog-title")).toBe("Decrypt Profile Backup (.anprof)");
    expect(settings.isShown("profile-passphrase-confirm-wrap")).toBe(false);
    await answerPassphrase(settings, "not-the-passphrase");
    await settings.until(
      () => settings.text("profile-status").startsWith("Restore failed:"),
      "the refusal",
    );
    expect((await settingsFile()).doNotDisturb).toBe(false);

    // The right passphrase, and the question closed without choosing: nothing replaced.
    settings.electron.dialog.open.push({ canceled: false, filePaths: [target] });
    settings.click("import-profile");
    await answerPassphrase(settings, "fake-backup-passphrase");
    await settings.until(
      () => settings.text("profile-status") === "Restore canceled.",
      "the restore to be called off",
    );
    expect(settings.electron.dialog.calls.at(-1)).toMatchObject({
      kind: "message",
      options: { buttons: ["Restore & Restart", "Cancel"], title: "Restore profile backup?" },
    });
    expect((await settingsFile()).doNotDisturb).toBe(false);
    expect(settings.electron.app.relaunched).toBe(0);

    // Restore & Restart: the files come back and the app is asked to restart.
    settings.electron.dialog.open.push({ canceled: false, filePaths: [target] });
    settings.electron.dialog.message.push({ response: 0 });
    settings.click("import-profile");
    await answerPassphrase(settings, "fake-backup-passphrase");
    await settings.until(
      () => /^Restored \d+ files\. Restarting…$/.test(settings.text("profile-status")),
      "the restore",
    );
    expect((await settingsFile()).doNotDisturb).toBe(true);
    await settings.until(() => settings.electron.app.relaunched === 1, "the restart");
    expect(settings.electron.app.exited).toEqual([0]);
    expect(settings.buttonById("import-profile").disabled).toBe(false);
  }, 60_000);

  it("says so when the export or the restore cannot be started", async () => {
    const settings = await open({ daemon: true });
    settings.failNext("settings:export-profile", "The backup service is busy.");
    settings.click("export-profile");
    await answerPassphrase(settings, "fake-backup-passphrase", "fake-backup-passphrase");
    expect(settings.text("profile-status")).toBe("Export failed: The backup service is busy.");
    expect(settings.buttonById("export-profile").disabled).toBe(false);

    settings.failNext("settings:import-profile", "The backup service is busy.");
    settings.click("import-profile");
    await answerPassphrase(settings, "fake-backup-passphrase");
    expect(settings.text("profile-status")).toBe("Restore failed: The backup service is busy.");
    expect(settings.buttonById("import-profile").disabled).toBe(false);
  });
});

describe("Settings: the recovery key and the recovery passphrase", () => {
  it("shows the waiting recovery key when asked, and takes the notice down once it is confirmed", async () => {
    const settings = await open({ daemon: true });
    const store = settings.daemon?.getEncryptedStore();
    if (!store) throw new Error("expected the encrypted store");
    expect(settings.isShown("recovery-key-pending-banner")).toBe(true);
    expect(settings.isShown("enc-pending-key-box")).toBe(false);

    settings.click("enc-pending-show");
    await settings.settle();
    const key = settings.text("enc-pending-key-value");
    expect(key).toMatch(/^ANRK1-/);
    expect(settings.isShown("enc-pending-key-box")).toBe(true);

    settings.click("enc-pending-ack");
    await settings.settle();
    expect(settings.stamp().text).toBe("Recovery key saved");
    expect(settings.isShown("recovery-key-pending-banner")).toBe(false);
    expect(settings.text("enc-pending-key-value")).toBe("");
    expect(settings.controller.settingsView().encryption?.recoveryKeyPending).not.toBe(true);
    expect(store.takePendingRecoveryKey()).toBeNull();
  });

  it("makes a new recovery key from the button, hides it, and keeps it only once confirmed", async () => {
    const settings = await open({ daemon: true });
    expect(settings.text("enc-status-badge")).toBe("Passphrase · Active");
    expect(settings.isShown("enc-recovery-key-box")).toBe(false);

    settings.click("enc-reveal-key");
    await settings.settle();
    const first = settings.text("enc-recovery-key-value");
    expect(first).toMatch(/^ANRK1-/);
    expect(settings.isShown("enc-recovery-key-box")).toBe(true);

    settings.click("enc-hide-key");
    expect(settings.isShown("enc-recovery-key-box")).toBe(false);
    expect(settings.text("enc-recovery-key-value")).toBe("");

    settings.click("enc-reveal-key");
    await settings.settle();
    const second = settings.text("enc-recovery-key-value");
    expect(second).toMatch(/^ANRK1-/);
    expect(second).not.toBe(first);

    settings.click("enc-recovery-key-ack");
    await settings.settle();
    expect(settings.stamp()).toMatchObject({ text: "Recovery key saved", failed: false });
    expect(settings.isShown("enc-recovery-key-box")).toBe(false);
    expect(settings.isShown("recovery-key-pending-banner")).toBe(false);
  });

  it("saves a recovery passphrase where the OS keyring holds the key, and refuses an empty one", async () => {
    const settings = await open({ daemon: keyringDaemon() });
    expect(settings.text("enc-status-badge")).toBe("OS Keyring (safeStorage) · Active");
    const form = settings.byId("enc-set-passphrase-form");

    settings.fill("enc-recovery-passphrase", "   ");
    settings.click(submitButton(form));
    await settings.settle();
    expect(settings.text("enc-passphrase-status")).toBe(
      "Recovery passphrase cannot be empty or whitespace-only.",
    );
    expect(settings.calls("settings:set-recovery-passphrase")).toEqual([]);

    settings.fill("enc-recovery-passphrase", "fake recovery passphrase 0000");
    settings.click(submitButton(form));
    await settings.until(
      () => settings.stamp().text === "Recovery passphrase saved",
      "the passphrase to be saved",
    );
    expect(settings.text("enc-passphrase-status")).toBe(
      "Recovery passphrase saved in recovery-envelope.json (0600).",
    );
    expect(settings.input("enc-recovery-passphrase").value).toBe("");
    expect(settings.text("enc-status-badge")).toBe(
      "OS Keyring (safeStorage) · Recovery Passphrase Set",
    );
    const envelope = join(settings.dataDir, "recovery-envelope.json");
    expect(readFileSync(envelope, "utf8")).not.toContain("fake recovery passphrase 0000");
    expectModeSync(envelope, 0o600);
  }, testLimit(30_000));

  it("greys out the recovery passphrase where a passphrase already unlocks the data", async () => {
    const settings = await open({ daemon: true });
    expect(settings.input("enc-recovery-passphrase").disabled).toBe(true);
    expect(settings.buttonById("enc-set-passphrase-btn").disabled).toBe(true);
  });

  it("says what went wrong when a recovery-key call fails, and leaves nothing unhandled", async () => {
    const settings = await open({ daemon: keyringDaemon() });

    settings.failNext("settings:take-pending-recovery-key", "The key store is busy.");
    settings.click("enc-pending-show");
    await settings.settle();
    expect(settings.text("enc-pending-status")).toBe("The key store is busy.");
    expect(settings.buttonById("enc-pending-show").disabled).toBe(false);

    settings.click("enc-pending-show");
    await settings.settle();
    settings.failNext("settings:acknowledge-recovery-key", "The key store is busy.");
    settings.click("enc-pending-ack");
    await settings.settle();
    expect(settings.text("enc-pending-status")).toBe("The key store is busy.");
    expect(settings.isShown("recovery-key-pending-banner")).toBe(true);

    settings.failNext("settings:reveal-recovery-key", "The key store is busy.");
    settings.click("enc-reveal-key");
    await settings.settle();
    expect(settings.stamp()).toMatchObject({ text: "The key store is busy.", failed: true });
    expect(settings.isShown("enc-recovery-key-box")).toBe(false);

    settings.click("enc-reveal-key");
    await settings.settle();
    settings.failNext("settings:acknowledge-recovery-key", "The key store is locked.");
    settings.click("enc-recovery-key-ack");
    await settings.settle();
    expect(settings.stamp()).toMatchObject({ text: "The key store is locked.", failed: true });
    expect(settings.isShown("enc-recovery-key-box")).toBe(true);

    settings.failNext("settings:set-recovery-passphrase", "The key store is busy.");
    settings.fill("enc-recovery-passphrase", "fake recovery passphrase 0000");
    settings.click(submitButton(settings.byId("enc-set-passphrase-form")));
    await settings.settle();
    expect(settings.text("enc-passphrase-status")).toBe("Failed: The key store is busy.");
    expect(existsSync(join(settings.dataDir, "recovery-envelope.json"))).toBe(false);

    expect(settings.strayErrors).toEqual([]);
  });
});

describe("Settings: the panel shown while encrypted storage is locked", () => {
  /** A data folder that holds sealed files nobody here can open. */
  async function lockedPage(): Promise<{ settings: SettingsPage; lockedDir: string }> {
    const lockedDir = await tempDir("astra-renderer-locked-");
    await mkdir(lockedDir, { recursive: true });
    await writeFile(join(lockedDir, "memory.json.enc"), "not-a-real-sealed-file");
    const settings = await open({
      deps: async () => {
        const { app } = await import("electron");
        return {
          encryptionLockState: () => ({
            locked: true,
            reason: "keyring_unavailable" as const,
            message: "The OS keyring did not open.",
            existingCiphertextFiles: ["memory.json.enc"],
            dataDir: lockedDir,
          }),
          relaunchAfterRestore: () => {
            app.relaunch();
            app.exit(0);
          },
        };
      },
    });
    return { settings, lockedDir };
  }

  it("says why it is locked, refuses a wrong credential, and moves the locked files aside only for RESET", async () => {
    const { settings, lockedDir } = await lockedPage();
    expect(settings.isShown("encryption-recovery-banner")).toBe(true);
    expect(settings.text("enc-lock-reason")).toBe("The OS keyring did not open.");
    expect(settings.text("enc-lock-files")).toBe("Preserved files: memory.json.enc");
    expect(settings.text("enc-status-badge")).toBe("Locked");
    expect(settings.buttonById("enc-reveal-key").disabled).toBe(true);

    // The keyring again: still locked, said on the page.
    settings.click("enc-retry-unlock");
    await settings.settle();
    expect(settings.text("enc-recovery-status")).toBe("The OS keyring did not open.");

    // Nothing typed, then a credential that opens nothing.
    const form = settings.byId("enc-recovery-form");
    settings.click(submitButton(form));
    await settings.settle();
    expect(settings.text("enc-recovery-status")).toBe(
      "Enter your recovery passphrase or ANRK1-… recovery key.",
    );
    expect(settings.calls("settings:recover-encryption")).toEqual([]);
    settings.choose("enc-recovery-kind", "key");
    settings.fill("enc-recovery-secret", "ANRK1-not-a-real-key");
    settings.click(submitButton(form));
    await settings.until(
      () => settings.text("enc-recovery-status").startsWith("Recovery failed:"),
      "the refusal",
    );
    expect(settings.calls("settings:recover-encryption").at(-1)?.args).toEqual([
      { recoveryKey: "ANRK1-not-a-real-key" },
    ]);
    expect(settings.input("enc-recovery-secret").value).toBe("");
    expect(settings.electron.app.relaunched).toBe(0);

    // Quarantine: only for the word RESET, and the files are moved, not deleted.
    settings.query<HTMLDetailsElement>("#enc-quarantine-details").open = true;
    settings.fill("enc-quarantine-confirm", "reset");
    settings.click("enc-quarantine-submit");
    await settings.settle();
    expect(settings.text("enc-recovery-status")).toBe(
      'Type "RESET" exactly to confirm moving locked files.',
    );
    expect(settings.calls("settings:quarantine-locked-data")).toEqual([]);
    expect(existsSync(join(lockedDir, "memory.json.enc"))).toBe(true);

    settings.fill("enc-quarantine-confirm", "RESET");
    settings.click("enc-quarantine-submit");
    await settings.until(
      () => settings.text("enc-recovery-status").startsWith("Moved 1 file(s) to "),
      "the files to be moved",
    );
    expect(existsSync(join(lockedDir, "memory.json.enc"))).toBe(false);
    const quarantine = settings.calls("settings:quarantine-locked-data");
    expect(quarantine).toHaveLength(1);
    await settings.until(() => settings.electron.app.relaunched === 1, "the restart");
  });

  it("on a daemon whose data really is locked, shows the built-in defaults, refuses every change with the reason, and writes nothing", async () => {
    const everyFile = (dir: string): string[] =>
      readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
        .sort()
        .map((file) => `${file} ${readFileSync(file).toString("hex")}`);
    let before: string[] = [];
    const settings = await open({
      locked: true,
      // The owner's settings, sealed by the start before the one this page is opened on.
      seed: async ({ config }) => {
        await config.update({
          doNotDisturb: true,
          character: { ...config.value.character, userAddress: "CanaryLockedPageAddress" },
        });
      },
      // Before the page loads: her settings really are sealed with what was set, nothing
      // readable holds them, and this is the folder as the page finds it.
      beforeLoad: async ({ dataDir }) => {
        const sealed = await sealedConfigJsonOnDisk(dataDir, { passphrase: HARNESS_PASSPHRASE });
        expect(sealed["doNotDisturb"]).toBe(true);
        expect((sealed["character"] as { userAddress?: string }).userAddress).toBe(
          "CanaryLockedPageAddress",
        );
        expect(existsSync(join(dataDir, "config.json"))).toBe(false);
        expect(topLevelFilesHolding(dataDir, "CanaryLockedPageAddress")).toEqual([]);
        before = everyFile(dataDir);
      },
    });
    expect(before.some((line) => line.includes("config.enc"))).toBe(true);

    // The page says her data is locked, and shows the defaults, not what she has sealed.
    expect(settings.isShown("encryption-recovery-banner")).toBe(true);
    expect(settings.text("enc-lock-reason")).toMatch(/passphrase/i);
    expect(settings.input("doNotDisturb").checked).toBe(false);
    expect(settings.input("char-userAddress").value).not.toContain("CanaryLockedPageAddress");
    expect(settings.document.body.textContent).not.toContain("CanaryLockedPageAddress");

    // A switch: refused with the reason, and put back to what is shown.
    settings.setChecked("doNotDisturb", true);
    await settings.settle();
    expect(settings.stamp()).toMatchObject({ text: SETTINGS_LOCKED_NOTHING_SAVED, failed: true });
    expect(settings.input("doNotDisturb").checked).toBe(false);

    // A typed field: the same.
    settings.fill("char-userAddress", "TypedWhileLocked");
    await settings.settle();
    expect(settings.stamp()).toMatchObject({ text: SETTINGS_LOCKED_NOTHING_SAVED, failed: true });

    // Opening the page and both refusals changed no file.
    expect(everyFile(settings.dataDir)).toEqual(before);
    expect(settings.strayErrors).toEqual([]);
  }, 60_000);

  it("says what went wrong when a recovery call fails, and leaves nothing unhandled", async () => {
    const { settings } = await lockedPage();

    settings.failNext("settings:retry-keyring-unlock", "The keyring service stopped.");
    settings.click("enc-retry-unlock");
    await settings.settle();
    expect(settings.text("enc-recovery-status")).toBe("The keyring service stopped.");
    expect(settings.buttonById("enc-retry-unlock").disabled).toBe(false);

    settings.failNext("settings:recover-encryption", "The keyring service stopped.");
    settings.fill("enc-recovery-secret", "a fake recovery passphrase");
    settings.click(submitButton(settings.byId("enc-recovery-form")));
    await settings.settle();
    expect(settings.text("enc-recovery-status")).toBe(
      "Recovery failed: The keyring service stopped.",
    );
    // What was typed is not left in the box after a failure either.
    expect(settings.input("enc-recovery-secret").value).toBe("");

    settings.query<HTMLDetailsElement>("#enc-quarantine-details").open = true;
    settings.failNext("settings:quarantine-locked-data", "The disk is read-only.");
    settings.fill("enc-quarantine-confirm", "RESET");
    settings.click("enc-quarantine-submit");
    await settings.settle();
    expect(settings.text("enc-recovery-status")).toBe("The disk is read-only.");
    expect(settings.buttonById("enc-quarantine-submit").disabled).toBe(false);

    expect(settings.strayErrors).toEqual([]);
  });
});

describe("Settings: working offline", () => {
  it("goes offline from the switch and back, and reports what Check Connectivity finds", async () => {
    let reachable = true;
    const settings = await open({
      daemon: {
        // The connectivity check reads this answer instead of the network.
        offlineProbe: async () => reachable,
        networkInterfaces: () => ({
          eth0: [
            {
              address: "10.11.12.13",
              netmask: "255.255.255.0",
              family: "IPv4",
              mac: "00:00:00:00:00:01",
              internal: false,
              cidr: "10.11.12.13/24",
            },
          ],
        }),
      },
    });
    const coordinator = settings.daemon?.getOfflineCoordinator();
    if (!coordinator) throw new Error("expected the offline coordinator");
    expect(settings.text("offline-status")).toBe("Online · Normal");
    expect(settings.input("offlineForced").checked).toBe(false);

    settings.setChecked("offlineForced", true);
    await settings.settle();
    expect(settings.stamp().text).toBe("Saved");
    expect(settings.text("offline-status")).toBe("Forced Offline (Reduced)");
    expect(settings.config.value.offline.forced).toBe(true);
    expect((await settings.savedConfig())["offline"]).toMatchObject({ forced: true });
    expect(coordinator.getState().mode).toBe("offline_reduced");

    settings.click("offline-replay-btn");
    await settings.settle();
    expect(settings.stamp().text).toBe("Skipped outbox replay while offline");

    settings.setChecked("offlineForced", false);
    await settings.settle();
    expect(settings.text("offline-status")).toBe("Online · Normal");
    expect(settings.config.value.offline.forced).toBe(false);
    expect(coordinator.getState().mode).toBe("normal");

    settings.click("offline-check-btn");
    await settings.settle();
    expect(settings.stamp()).toMatchObject({
      text: "Connectivity verified (online)",
      failed: false,
    });

    // The network gone, and she is not told to act on it: said, but still online.
    reachable = false;
    settings.click("offline-check-btn");
    await settings.settle();
    expect(settings.stamp()).toMatchObject({
      text: "Could not reach the network; still online (auto-detect is off)",
      failed: true,
    });
    expect(settings.text("offline-status")).toBe("Online · Normal");

    // Told to act on it: the same check now puts her in reduced mode.
    settings.setChecked("offlineAutoDetect", true);
    await settings.settle();
    expect(settings.config.value.offline.autoDetect).toBe(true);
    settings.click("offline-check-btn");
    await settings.settle();
    expect(settings.stamp().text).toBe("Offline reduced mode active");
    expect(settings.text("offline-status")).toBe("Offline · Reduced");
    expect(coordinator.getState().mode).toBe("offline_reduced");

    reachable = true;
    settings.click("offline-check-btn");
    await settings.settle();
    expect(settings.text("offline-status")).toBe("Online · Normal");
    settings.click("offline-replay-btn");
    await settings.settle();
    expect(settings.stamp().text).toBe("Replayed 0 queued job(s) (0 remaining)");
    expect(settings.refusedRequests).toEqual([]);
  });
});

describe("Settings: shortcuts, the window, updates and Safe Mode", () => {
  it("applies the typed shortcuts from the button, and says so only when they were registered", async () => {
    let refuse: string[] = [];
    const applied: string[] = [];
    const settings = await open({
      deps: ({ config }) => ({
        applyHotkeys: () => {
          applied.push(config.value.hotkeys.pushToTalk);
          return { registered: [], failed: refuse };
        },
      }),
    });

    settings.fill("hotkey-ptt", "Ctrl+Alt+F9");
    settings.fill("hotkey-summon", "Ctrl+Alt+F10");
    settings.click("hotkey-save");
    await settings.settle();
    expect(settings.text("hotkey-status")).toBe("Active.");
    expect(settings.stamp()).toMatchObject({ text: "Saved", failed: false });
    expect(settings.config.value.hotkeys).toEqual({
      pushToTalk: "Ctrl+Alt+F9",
      summonHide: "Ctrl+Alt+F10",
      clickThrough: "",
      markSelection: "Alt+Shift+M",
      dismissMarks: "",
    });
    expect((await settings.savedConfig())["hotkeys"]).toMatchObject({ pushToTalk: "Ctrl+Alt+F9" });
    expect(applied).toEqual(["Ctrl+Alt+F9"]);

    // Another program has the shortcut: the page must not call it active.
    refuse = ["Ctrl+Alt+F11"];
    settings.fill("hotkey-ptt", "Ctrl+Alt+F11");
    settings.click("hotkey-save");
    await settings.settle();
    expect(settings.stamp()).toMatchObject({
      text: "Could not register shortcut: Ctrl+Alt+F11. Another app may already be using it.",
      failed: true,
    });
    expect(settings.text("hotkey-status")).not.toBe("Active.");
    expect(settings.text("hotkey-status")).toBe("Not applied.");

    refuse = [];
    for (const id of ["hotkey-ptt", "hotkey-summon", "hotkey-click", "hotkey-mark"]) {
      settings.fill(id, "");
    }
    settings.click("hotkey-save");
    await settings.settle();
    expect(settings.text("hotkey-status")).toBe("All global hotkeys cleared.");
    expect(settings.config.value.hotkeys).toEqual({
      pushToTalk: "",
      summonHide: "",
      clickThrough: "",
      markSelection: "",
      dismissMarks: "",
    });
  });

  it("saves the window mode from its list and tells the stage", async () => {
    let stageTold = 0;
    const settings = await open({
      deps: () => ({
        applyStageOptions: () => {
          stageTold += 1;
        },
      }),
    });
    expect(settings.select("windowMode").value).toBe("floating");
    settings.choose("windowMode", "solid-docked");
    await settings.settle();
    expect(settings.stamp().text).toBe("Saved");
    expect(settings.config.value.windowMode).toBe("solid-docked");
    expect((await settings.savedConfig())["windowMode"]).toBe("solid-docked");
    expect(stageTold).toBe(1);
  });

  it("shows Dark at 100 % until something else is chosen, saves both and tells the open windows", async () => {
    let told = 0;
    const settings = await open({
      deps: () => ({ pageLook: { ground: () => "#04121e", apply: () => (told += 1) } }),
    });
    expect(settings.select("appearance").value).toBe("dark");
    expect(settings.select("textSize").value).toBe("100");
    settings.choose("appearance", "light");
    await settings.settle();
    settings.choose("textSize", "130");
    await settings.settle();
    expect(settings.stamp().text).toBe("Saved");
    expect(settings.config.value).toMatchObject({ appearance: "light", textSize: 130 });
    expect(await settings.savedConfig()).toMatchObject({ appearance: "light", textSize: 130 });
    expect(told).toBe(2);
    settings.choose("windowMode", "solid-docked");
    await settings.settle();
    expect(told).toBe(2);
  });

  it("checks for updates at GitHub Releases only, and says so when it cannot be reached", async () => {
    const settings = await open();
    settings.click("check-updates");
    expect(settings.text("update-status")).toBe("Checking GitHub Releases…");
    expect(settings.buttonById("check-updates").disabled).toBe(true);
    await settings.settle();
    // The harness keeps tests on this computer, so the one request made was refused.
    expect(settings.refusedRequests).toHaveLength(1);
    const reqUrl = new URL(settings.refusedRequests[0] ?? "");
    expect(reqUrl.hostname).toBe("github.com");
    expect(reqUrl.pathname).toBe(
      "/bwiemz/astra-navi-desktop/releases/latest/download/runtime-manifest.json",
    );
    expect(settings.text("update-status")).not.toBe("Checking GitHub Releases…");
    expect(settings.text("update-status")).toMatch(/fetch failed|Could not/i);
    expect(settings.buttonById("check-updates").disabled).toBe(false);
  });

  it("shows what the update check has to add after its result, and nothing when there is nothing", async () => {
    let notices: string[] | undefined = [
      "The newer release v1.1.0-beta.1 is not offered because its signature could not be verified.",
      "The signature on v1.0.0 is getting old.",
    ];
    const settings = await open({
      deps: () => ({
        checkSignedUpdates: async () => ({
          status: "up-to-date",
          channel: "standalone",
          currentVersion: "1.0.0",
          ...(notices ? { notices } : {}),
        }),
      }),
    });
    settings.click("check-updates");
    await settings.settle();
    expect(settings.text("update-status")).toBe(`Up to date (v1.0.0). ${notices.join(" ")}`);
    notices = undefined;
    settings.click("check-updates");
    await settings.settle();
    expect(settings.text("update-status")).toBe("Up to date (v1.0.0).");
  });

  it("shows the Safe Mode notice with its reason and takes it down from Resume", async () => {
    let active = true;
    let cleared = 0;
    const settings = await open({
      deps: () => ({
        safeModeStatus: () => ({
          active,
          consecutiveCrashes: 3,
          reason: active ? "She stopped unexpectedly three times in a row." : null,
        }),
        clearSafeMode: async () => {
          cleared += 1;
          active = false;
        },
      }),
    });
    expect(settings.isShown("safe-mode-banner")).toBe(true);
    expect(settings.text("safe-mode-reason")).toBe(
      "She stopped unexpectedly three times in a row.",
    );

    settings.failNext("settings:clear-safe-mode", "The start-up record is locked.");
    settings.click("clear-safe-mode");
    await settings.settle();
    expect(settings.stamp()).toMatchObject({ text: "Could not clear safe mode.", failed: true });
    expect(settings.isShown("safe-mode-banner")).toBe(true);

    settings.click("clear-safe-mode");
    await settings.settle();
    expect(settings.stamp()).toMatchObject({ text: "Safe mode cleared", failed: false });
    expect(settings.isShown("safe-mode-banner")).toBe(false);
    expect(cleared).toBe(1);
  });

  it("leaves the Safe Mode notice out when she started normally", async () => {
    const settings = await open({ daemon: true });
    expect(settings.isShown("safe-mode-banner")).toBe(false);
    expect(settings.daemon?.getSafeModeStatus().safeMode).toBe(false);
  });
});
