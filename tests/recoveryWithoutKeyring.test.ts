import { cp, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore, KEY_SLOTS_FILE, KeyUnavailableError } from "../src/core/encryptedStore.ts";
import {
  RECOVERY_KEYRING_DID_NOT_KEEP_MESSAGE,
  RECOVERY_NEEDS_PASSPHRASE_MESSAGE,
  recoverEncryptedStoreAccess,
} from "../src/core/keyRecovery.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { fileKeyring } from "./helpers/fileKeyring.ts";
import { testLimit } from "./helpers/testLimit.ts";

/**
 * A recovery on a computer with no usable keyring (Linux with only Chromium's `basic_text`
 * store, or `ASTRA_NAVI_NO_OS_KEYRING=1`) found the data key, opened the data once, and kept
 * the key nowhere: the next start was locked again. A recovery must leave the data openable at
 * the next start by the usual means: there, a passphrase of the user's choosing, wrapped in
 * the key slots before the recovery returns. Without one it refuses, having changed nothing.
 */

const dirs: string[] = [];
const daemons: AstraDaemon[] = [];
afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop().catch(() => undefined);
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function daemonOn(
  dataDir: string,
  workspace: string,
  keyring: ReturnType<typeof fileKeyring>,
): AstraDaemon {
  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: workspace,
    startIpcServer: false,
    skipBackgroundTimers: true,
    ...keyring,
  });
  daemons.push(daemon);
  return daemon;
}

async function snapshot(dir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const name of (await readdir(dir)).sort()) {
    try {
      out.set(name, (await readFile(join(dir, name))).toString("base64"));
    } catch {
      out.set(name, "<folder>");
    }
  }
  return out;
}

/**
 * Keyring-held data made on one computer, with a saved recovery key and a recovery
 * passphrase, copied to another computer whose only keyring is `basic_text`.
 */
async function copiedToKeyringlessComputer(): Promise<{
  dataDir: string;
  workspace: string;
  keystore: string;
  recoveryKey: string;
}> {
  delete process.env["ASTRA_NAVI_PASSPHRASE"];
  const first = await tempDir("astra-nokeyring-first-");
  const workspace = await tempDir("astra-nokeyring-ws-");
  const daemon = daemonOn(first, workspace, fileKeyring(await tempDir("astra-nokeyring-ks-a-")));
  await daemon.start();
  await daemon.getMemoryStore()?.save({ kind: "fact", text: "Moved computers canary" });
  const enc = daemon.getEncryptedStore();
  const recoveryKey = enc?.takePendingRecoveryKey() ?? "";
  expect(enc?.acknowledgeRecoveryKey(recoveryKey)).toBe(true);
  await enc?.createRecoveryEnvelope("the-recovery-passphrase");
  await daemon.stop();
  const dataDir = join(await tempDir("astra-nokeyring-second-"), "data");
  await cp(first, dataDir, { recursive: true });
  return { dataDir, workspace, keystore: await tempDir("astra-nokeyring-ks-b-"), recoveryKey };
}

async function startsAndHasNote(daemon: AstraDaemon): Promise<boolean> {
  await daemon.start();
  const has = (daemon.getMemoryStore()?.all() ?? []).some(
    (m) => m.text === "Moved computers canary",
  );
  await daemon.stop();
  return has;
}

describe("a recovery on a computer with no usable keyring", () => {
  it("without a new passphrase it refuses, changing nothing, instead of opening once and locking again", async () => {
    const { dataDir, keystore, recoveryKey } = await copiedToKeyringlessComputer();
    const before = await snapshot(dataDir);
    await expect(
      recoverEncryptedStoreAccess({
        dataDir,
        recoveryKey,
        ...fileKeyring(keystore, "basic_text"),
      }),
    ).rejects.toThrow(RECOVERY_NEEDS_PASSPHRASE_MESSAGE);
    expect(await snapshot(dataDir)).toEqual(before);
    expect(await readdir(keystore)).toEqual([]);
  });

  for (const how of ["recovery key", "recovery passphrase"] as const) {
    it(`with the ${how} and a new passphrase, the data opens at every start after it`, async () => {
      const { dataDir, workspace, keystore, recoveryKey } = await copiedToKeyringlessComputer();
      const slotsBefore = await readFile(join(dataDir, KEY_SLOTS_FILE), "utf8");
      const recovered = await recoverEncryptedStoreAccess({
        dataDir,
        ...(how === "recovery key"
          ? { recoveryKey }
          : { recoveryPassphrase: "the-recovery-passphrase" }),
        newPassphrase: "the-new-passphrase",
        ...fileKeyring(keystore, "basic_text"),
      });
      expect(recovered.passphraseSet).toBe(true);
      expect(recovered.reboundToKeyring).toBe(false);
      // Nothing went to the insecure store, and the slot is on the disk.
      expect(await readdir(keystore)).toEqual([]);
      const slots = JSON.parse(await readFile(join(dataDir, KEY_SLOTS_FILE), "utf8")) as Record<
        string,
        unknown
      >;
      expect(slots["passphrase"]).toBeDefined();
      // The recovery slot, and the saved recovery key with it, are kept.
      expect(slots["recovery"]).toEqual(
        (JSON.parse(slotsBefore) as Record<string, unknown>)["recovery"],
      );

      // The next start, and the one after, with the passphrase as she is always given it.
      process.env["ASTRA_NAVI_PASSPHRASE"] = "the-new-passphrase";
      for (let i = 0; i < 2; i += 1) {
        expect(
          await startsAndHasNote(daemonOn(dataDir, workspace, fileKeyring(keystore, "basic_text"))),
        ).toBe(true);
      }
      // Without it she is locked, as passphrase data is, and says what to set.
      delete process.env["ASTRA_NAVI_PASSPHRASE"];
      const locked = daemonOn(dataDir, workspace, fileKeyring(keystore, "basic_text"));
      await expect(locked.start()).rejects.toThrow(KeyUnavailableError);
      await locked.stop().catch(() => undefined);

      // The saved recovery key still opens it.
      const again = await recoverEncryptedStoreAccess({
        dataDir,
        recoveryKey,
        newPassphrase: "another-passphrase",
        ...fileKeyring(keystore, "basic_text"),
      });
      again.store.verifyKeyAccess();
      // Seven or eight scrypt runs at the strength real slots use (64 MB each, bound by memory
      // speed), three daemon starts and one that stops at the lock: about 0.7 s here and 1.9-2.4 s
      // on a CI runner, against Linux's 5 s default. With other work on the runner's cores it runs
      // about 2.5 times slower (6 scrypt loops on the same 4 cores: 0.65 s became 1.63 s), and on
      // CI it once ran past 5 s.
    }, testLimit(15_000));
  }

  it("a keyring that takes the key without keeping it is not trusted with it", async () => {
    const { dataDir, recoveryKey } = await copiedToKeyringlessComputer();
    const forgetful = {
      getSecret: (): Buffer | null => null,
      setSecret: (): void => undefined,
    };
    const probe = {
      platform: "linux" as const,
      safeStorageAvailable: true,
      hasSecretService: true,
    };
    await expect(
      recoverEncryptedStoreAccess({
        dataDir,
        recoveryKey,
        keyring: forgetful,
        secretBackend: probe,
      }),
    ).rejects.toThrow(RECOVERY_KEYRING_DID_NOT_KEEP_MESSAGE);
    // With a new passphrase it goes ahead, and says the keyring does not hold the key.
    const recovered = await recoverEncryptedStoreAccess({
      dataDir,
      recoveryKey,
      newPassphrase: "kept-by-passphrase",
      keyring: forgetful,
      secretBackend: probe,
    });
    expect(recovered.reboundToKeyring).toBe(false);
    expect(recovered.passphraseSet).toBe(true);
    new EncryptedStore({ dataDir, passphrase: "kept-by-passphrase" }).verifyKeyAccess();
  });

  it("with a usable keyring and a new passphrase, both open it", async () => {
    const { dataDir, workspace, keystore, recoveryKey } = await copiedToKeyringlessComputer();
    const recovered = await recoverEncryptedStoreAccess({
      dataDir,
      recoveryKey,
      newPassphrase: "both-ways-passphrase",
      ...fileKeyring(keystore),
    });
    expect(recovered.reboundToKeyring).toBe(true);
    expect(recovered.passphraseSet).toBe(true);
    delete process.env["ASTRA_NAVI_PASSPHRASE"];
    expect(await startsAndHasNote(daemonOn(dataDir, workspace, fileKeyring(keystore)))).toBe(true);
    process.env["ASTRA_NAVI_PASSPHRASE"] = "both-ways-passphrase";
    expect(
      await startsAndHasNote(daemonOn(dataDir, workspace, fileKeyring(keystore, "basic_text"))),
    ).toBe(true);
    new EncryptedStore({ dataDir, passphrase: "both-ways-passphrase" }).verifyKeyAccess();
  });
});
