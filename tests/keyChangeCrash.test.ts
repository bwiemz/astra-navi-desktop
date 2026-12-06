import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cp, mkdtemp, readFile, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  CRASH_AT_ENV,
  EncryptedStore,
  KEY_SLOTS_FILE,
  KEY_UPGRADE_LOCK_FILE,
} from "../src/core/encryptedStore.ts";
import { recoverEncryptedStoreAccess } from "../src/core/keyRecovery.ts";
import { HerStore } from "../src/core/store.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { fileKeyring } from "./helpers/fileKeyring.ts";
import { howItEnded, type ChildEnd } from "./helpers/killedChild.ts";

/**
 * A key change cut short by a crash or a power cut must never leave her data unopenable.
 *
 * The change runs in a process of its own (`helpers/keyChangeCrashHost.ts`), the same code the
 * app and the CLI run, and that process is killed (SIGKILL, so nothing it would clean up is
 * cleaned up) at each point of the change in turn: after her.db was re-sealed, after the
 * keyring was given the new key, after the sealed files were replaced. Then a fresh start must
 * open everything, by the keyring and by the recovery key, and finish the change. (On Windows
 * the kill shows as exit code 1 with no signal: `helpers/killedChild.ts` tells it apart.)
 */

const HOST = fileURLToPath(new URL("./helpers/keyChangeCrashHost.ts", import.meta.url));
const FACTS = ["Crash canary one", "Crash canary two", "Crash canary three"];
const PASSPHRASE = "key-change-crash-passphrase";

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

/** Runs the host until it exits or is killed; `howItEnded` says "killed" when the crash point hit. */
function runHost(
  mode: "rotate-keyring" | "recover-passphrase",
  dataDir: string,
  keystore: string,
  crashAt: string,
): Promise<ChildEnd & { stderr: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, [CRASH_AT_ENV]: crashAt };
  delete env["ASTRA_NAVI_PASSPHRASE"];
  if (mode === "recover-passphrase") env["KEY_CHANGE_HOST_PASSPHRASE"] = PASSPHRASE;
  const child = spawn(process.execPath, [HOST, mode, dataDir, keystore], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
  return new Promise((resolve) => {
    // "close", not "exit": all it wrote has been read by then, its own-exit mark included.
    child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

/**
 * The killed change held the key-change lock, and it stays behind. A later program takes it
 * over once its holder is gone and it is a minute old (`withExclusiveLockFile`): here the
 * minute passes at once, rather than in real time.
 */
async function letTheLeftLockAge(dataDir: string): Promise<boolean> {
  const lock = join(dataDir, KEY_UPGRADE_LOCK_FILE);
  const left = await stat(lock).catch(() => null);
  if (!left) return false;
  const aMinuteAndMoreAgo = new Date(Date.now() - 2 * 60 * 1000);
  await utimes(lock, aMinuteAndMoreAgo, aMinuteAndMoreAgo);
  return true;
}

function daemonOn(
  dataDir: string,
  workspace: string,
  key: { keystore: string } | { passphrase: string },
): AstraDaemon {
  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: workspace,
    startIpcServer: false,
    skipBackgroundTimers: true,
    ...("keystore" in key ? fileKeyring(key.keystore) : { encryptionPassphrase: key.passphrase }),
  });
  daemons.push(daemon);
  return daemon;
}

/** Her notes as her.db holds them, each opened with `enc` (throws when one does not open). */
function factsInHerDb(dataDir: string, enc: EncryptedStore): string[] {
  const store = new HerStore(join(dataDir, "her.db"), { encryptedStore: enc });
  try {
    return store
      .all<{ id: string; text: string }>("SELECT id, text FROM memory_facts")
      .map((row) => enc.openSealedField(row.text, `fact:${row.id}:text`))
      .sort();
  } finally {
    store.close();
  }
}

/** A data folder whose key is in the keyring, with notes in her.db and in memory.enc. */
async function keyringData(): Promise<{
  dataDir: string;
  workspace: string;
  keystore: string;
  recoveryKey: string;
}> {
  delete process.env["ASTRA_NAVI_PASSPHRASE"];
  const dataDir = await tempDir("astra-crash-data-");
  const workspace = await tempDir("astra-crash-ws-");
  const keystore = await tempDir("astra-crash-keystore-");
  const daemon = daemonOn(dataDir, workspace, { keystore });
  await daemon.start();
  for (const text of FACTS) await daemon.getMemoryStore()?.save({ kind: "fact", text });
  const enc = daemon.getEncryptedStore();
  const recoveryKey = enc?.takePendingRecoveryKey() ?? "";
  expect(enc?.acknowledgeRecoveryKey(recoveryKey)).toBe(true);
  await daemon.stop();
  return { dataDir, workspace, keystore, recoveryKey };
}

/** A data folder protected by `PASSPHRASE`, with notes in her.db and in memory.enc. */
async function passphraseData(): Promise<{
  dataDir: string;
  workspace: string;
  keystore: string;
  recoveryKey: string;
}> {
  const dataDir = await tempDir("astra-crash-pass-data-");
  const workspace = await tempDir("astra-crash-pass-ws-");
  const keystore = await tempDir("astra-crash-pass-keystore-");
  const daemon = daemonOn(dataDir, workspace, { passphrase: PASSPHRASE });
  await daemon.start();
  for (const text of FACTS) await daemon.getMemoryStore()?.save({ kind: "fact", text });
  const enc = daemon.getEncryptedStore();
  const recoveryKey = enc?.takePendingRecoveryKey() ?? "";
  expect(enc?.acknowledgeRecoveryKey(recoveryKey)).toBe(true);
  await daemon.stop();
  return { dataDir, workspace, keystore, recoveryKey };
}

/** Whether the folder's notes open with the recovery key, on a copy, with a fresh keyring. */
async function opensWithRecoveryKey(dataDir: string, recoveryKey: string): Promise<string[]> {
  const copy = join(await tempDir("astra-crash-copy-"), "data");
  await cp(dataDir, copy, { recursive: true });
  const recovered = await recoverEncryptedStoreAccess({
    dataDir: copy,
    recoveryKey,
    ...fileKeyring(await tempDir("astra-crash-copy-keystore-")),
  });
  return factsInHerDb(copy, recovered.store);
}

async function startAndReadNotes(daemon: AstraDaemon): Promise<string[]> {
  await daemon.start();
  const notes = (daemon.getMemoryStore()?.all() ?? []).map((m) => m.text).sort();
  await daemon.stop();
  return notes;
}

describe("a key change cut short", () => {
  for (const crashAt of [
    "key-change:after-journal",
    "key-change:after-her-db",
    "key-change:after-keyring",
    "key-change:after-files",
  ]) {
    it(`keyring data killed at ${crashAt} opens by the keyring and the recovery key, and the change finishes`, async () => {
      const { dataDir, workspace, keystore, recoveryKey } = await keyringData();
      const host = await runHost("rotate-keyring", dataDir, keystore, crashAt);
      expect(host.stderr).toBe("");
      expect(howItEnded(host)).toBe("killed");
      expect(await letTheLeftLockAge(dataDir)).toBe(true);

      // The recovery key the user saved still opens everything, the half-changed her.db too.
      expect(await opensWithRecoveryKey(dataDir, recoveryKey)).toEqual([...FACTS].sort());

      // The next start opens it with the keyring and finishes the change.
      const notes = await startAndReadNotes(daemonOn(dataDir, workspace, { keystore }));
      expect(notes).toEqual(expect.arrayContaining(FACTS));
      const slots = JSON.parse(await readFile(join(dataDir, KEY_SLOTS_FILE), "utf8")) as Record<
        string,
        unknown
      >;
      expect(slots["keyChange"]).toBeUndefined();
      const enc = new EncryptedStore({ dataDir, ...fileKeyring(keystore) });
      enc.verifyKeyAccess();
      expect(factsInHerDb(dataDir, enc)).toEqual([...FACTS].sort());
      // And again: nothing is left half-done for a later start.
      expect(await startAndReadNotes(daemonOn(dataDir, workspace, { keystore }))).toEqual(
        expect.arrayContaining(FACTS),
      );
    });
  }

  for (const crashAt of ["key-change:after-her-db", "key-change:after-keyring"]) {
    it(`recovery by passphrase onto the keyring, killed at ${crashAt}, still opens with the passphrase and the recovery key`, async () => {
      const { dataDir, workspace, keystore, recoveryKey } = await passphraseData();
      const host = await runHost("recover-passphrase", dataDir, keystore, crashAt);
      expect(host.stderr).toBe("");
      expect(howItEnded(host)).toBe("killed");
      expect(await letTheLeftLockAge(dataDir)).toBe(true);

      expect(await opensWithRecoveryKey(dataDir, recoveryKey)).toEqual([...FACTS].sort());
      const notes = await startAndReadNotes(
        daemonOn(dataDir, workspace, { passphrase: PASSPHRASE }),
      );
      expect(notes).toEqual(expect.arrayContaining(FACTS));
      const slots = JSON.parse(await readFile(join(dataDir, KEY_SLOTS_FILE), "utf8")) as Record<
        string,
        unknown
      >;
      expect(slots["keyChange"]).toBeUndefined();
      expect(
        await startAndReadNotes(daemonOn(dataDir, workspace, { passphrase: PASSPHRASE })),
      ).toEqual(expect.arrayContaining(FACTS));
    });
  }

  it("a keyring that takes the new key without keeping it stops the change, and her data opens as before", async () => {
    const { dataDir, workspace, keystore, recoveryKey } = await keyringData();
    const kept = fileKeyring(keystore);
    // The same keyring, except that from now on what it is given is not kept.
    const forgetful = {
      keyring: { getSecret: kept.keyring.getSecret, setSecret: (): void => undefined },
      secretBackend: kept.secretBackend,
    };
    const store = new EncryptedStore({ dataDir, ...forgetful });
    store.verifyKeyAccess();
    await expect(store.rotateKey(randomBytes(32))).rejects.toThrow(/did not keep the new key/);
    expect(await startAndReadNotes(daemonOn(dataDir, workspace, { keystore }))).toEqual(
      expect.arrayContaining(FACTS),
    );
    expect(await opensWithRecoveryKey(dataDir, recoveryKey)).toEqual([...FACTS].sort());
  });
});
