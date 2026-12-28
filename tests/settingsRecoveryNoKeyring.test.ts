import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EncryptedStore, KEY_SLOTS_FILE } from "../src/core/encryptedStore.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { fileKeyring } from "./helpers/fileKeyring.ts";
import { openSettingsPage, submitButton, type SettingsPage } from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/**
 * The Settings panel shown while her data is locked, on a computer with no usable keyring: a
 * recovery there must end with her data openable at the next start, so it asks for a new
 * passphrase (refusing, with nothing changed, until it has one) and wraps the recovered key
 * with it before the app restarts.
 */

let page: SettingsPage | null = null;
const dirs: string[] = [];
afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

describe("Settings: recovery on a computer with no usable keyring", () => {
  it("asks for a new passphrase, then leaves the data opening with it", async () => {
    // Her data, kept by another computer's keyring, with the recovery key the user saved.
    delete process.env["ASTRA_NAVI_PASSPHRASE"];
    const lockedDir = await tempDir("astra-settings-nokeyring-data-");
    const daemon = new AstraDaemon({
      dataDirOverride: lockedDir,
      workspaceDirOverride: await tempDir("astra-settings-nokeyring-ws-"),
      startIpcServer: false,
      skipBackgroundTimers: true,
      ...fileKeyring(await tempDir("astra-settings-nokeyring-ks-")),
    });
    await daemon.start();
    await daemon.getMemoryStore()?.save({ kind: "fact", text: "Settings recovery canary" });
    const recoveryKey = daemon.getEncryptedStore()?.takePendingRecoveryKey() ?? "";
    expect(daemon.getEncryptedStore()?.acknowledgeRecoveryKey(recoveryKey)).toBe(true);
    await daemon.stop();
    const slotsBefore = await readFile(join(lockedDir, KEY_SLOTS_FILE), "utf8");

    page = await openSettingsPage({
      deps: async () => {
        const { app } = await import("electron");
        return {
          encryptionLockState: () => ({
            locked: true,
            reason: "keyring_unavailable" as const,
            message: "No usable OS keyring.",
            existingCiphertextFiles: ["memory.enc"],
            dataDir: lockedDir,
          }),
          relaunchAfterRestore: () => {
            app.relaunch();
            app.exit(0);
          },
        };
      },
    });
    const settings = page;
    const form = settings.byId("enc-recovery-form");
    settings.query("#enc-more").setAttribute("open", "");
    settings.choose("enc-recovery-kind", "key");

    // The recovery key alone: refused, saying a passphrase is needed, and nothing changed.
    settings.fill("enc-recovery-secret", recoveryKey);
    settings.click(submitButton(form));
    await settings.until(
      () => settings.text("enc-recovery-status").startsWith("Still locked:"),
      "the refusal",
    );
    expect(settings.text("enc-recovery-status")).toMatch(/no usable OS keyring/);
    expect(settings.text("enc-recovery-status")).not.toContain(recoveryKey);
    expect(await readFile(join(lockedDir, KEY_SLOTS_FILE), "utf8")).toBe(slotsBefore);
    expect(settings.electron.app.relaunched).toBe(0);

    // With a new passphrase: recovered, and she restarts.
    settings.fill("enc-recovery-secret", recoveryKey);
    settings.fill("enc-recovery-new-passphrase", "settings-new-passphrase");
    settings.click(submitButton(form));
    await settings.until(
      () => settings.text("enc-recovery-status").startsWith("Open again."),
      "the recovery",
    );
    expect(settings.text("enc-recovery-status")).toMatch(/ASTRA_NAVI_PASSPHRASE/);
    expect(settings.input("enc-recovery-secret").value).toBe("");
    expect(settings.input("enc-recovery-new-passphrase").value).toBe("");
    expect(settings.calls("settings:recover-encryption").at(-1)?.args).toEqual([
      { recoveryKey, newPassphrase: "settings-new-passphrase" },
    ]);
    await settings.until(() => settings.electron.app.relaunched === 1, "the restart");

    // The next start opens it with that passphrase.
    const reopened = new EncryptedStore({
      dataDir: lockedDir,
      passphrase: "settings-new-passphrase",
    });
    reopened.verifyKeyAccess();
    expect(settings.strayErrors).toEqual([]);
  });
});
