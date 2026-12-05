import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EncryptedStore, KeyUnavailableError } from "../src/core/encryptedStore.ts";
import { resolveDefaultEncryptedStoreOptions } from "../src/core/secrets.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { fileKeyring } from "./helpers/fileKeyring.ts";
import { memoryKeyring, PROBE } from "./helpers/zpDataDir.ts";

/**
 * `ASTRA_NAVI_PASSPHRASE` and data whose key is kept by the OS keyring.
 *
 * When the data also has something a passphrase opens (a passphrase slot, or the recovery
 * passphrase set in Settings), the passphrase opens it, keyring or not. When it has none,
 * the passphrase is never tried as something else: with a usable keyring the data opens with
 * it and she says the passphrase was not used; without one, she says plainly that the data has
 * no passphrase, and changes nothing.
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
  keyring: ReturnType<typeof fileKeyring> | Record<string, never>,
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

/** Keyring-held data with one note, made with no passphrase set. */
async function keyringData(): Promise<{ dataDir: string; workspace: string; keystore: string }> {
  delete process.env["ASTRA_NAVI_PASSPHRASE"];
  const dataDir = await tempDir("astra-envpass-data-");
  const workspace = await tempDir("astra-envpass-ws-");
  const keystore = await tempDir("astra-envpass-keystore-");
  const daemon = daemonOn(dataDir, workspace, fileKeyring(keystore));
  await daemon.start();
  await daemon.getMemoryStore()?.save({ kind: "fact", text: "Keyring canary" });
  await daemon.stop();
  return { dataDir, workspace, keystore };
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

async function notesAfterStart(daemon: AstraDaemon): Promise<string[]> {
  await daemon.start();
  const notes = (daemon.getMemoryStore()?.all() ?? []).map((m) => m.text);
  await daemon.stop();
  return notes;
}

describe("ASTRA_NAVI_PASSPHRASE on data kept by the OS keyring", () => {
  it("with no passphrase and no usable keyring, says plainly the data has no passphrase and changes nothing", async () => {
    const { dataDir, workspace, keystore } = await keyringData();
    const before = await snapshot(dataDir);
    process.env["ASTRA_NAVI_PASSPHRASE"] = "a-passphrase-this-data-never-had";
    // Chromium's insecure basic_text store: no usable keyring on this machine.
    const daemon = daemonOn(dataDir, workspace, fileKeyring(keystore, "basic_text"));
    const refused = await daemon.start().then(
      () => null,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(KeyUnavailableError);
    expect((refused as Error).message).toMatch(/has no passphrase/);
    expect((refused as Error).message).toMatch(/astra recovery-key use/);
    await daemon.stop().catch(() => undefined);
    expect(await snapshot(dataDir)).toEqual(before);
  });

  it("the recovery passphrase set in Settings opens it with no keyring", async () => {
    const { dataDir, workspace, keystore } = await keyringData();
    const store = new EncryptedStore({ dataDir, ...fileKeyring(keystore) });
    store.verifyKeyAccess();
    await store.createRecoveryEnvelope("the-recovery-passphrase");

    process.env["ASTRA_NAVI_PASSPHRASE"] = "the-recovery-passphrase";
    const opened = daemonOn(dataDir, workspace, fileKeyring(keystore, "basic_text"));
    expect(await notesAfterStart(opened)).toContain("Keyring canary");

    // Not its recovery passphrase, with the keyring usable: opened with the keyring, and
    // said (without where the data is).
    process.env["ASTRA_NAVI_PASSPHRASE"] = "not-the-recovery-passphrase";
    const warn = vi.spyOn(console, "warn");
    let said: string[];
    try {
      expect(await notesAfterStart(daemonOn(dataDir, workspace, fileKeyring(keystore)))).toContain(
        "Keyring canary",
      );
      said = warn.mock.calls.map((call) => call.map(String).join(" "));
    } finally {
      warn.mockRestore();
    }
    expect(said.some((line) => /not her data's recovery passphrase/.test(line))).toBe(true);
    expect(said.filter((line) => line.includes(dataDir))).toEqual([]);

    // Not its recovery passphrase, and no keyring: refused, as locked, with nothing changed.
    const before = await snapshot(dataDir);
    process.env["ASTRA_NAVI_PASSPHRASE"] = "not-the-recovery-passphrase";
    const wrong = daemonOn(dataDir, workspace, fileKeyring(keystore, "basic_text"));
    const refused = await wrong.start().then(
      () => null,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(KeyUnavailableError);
    expect((refused as Error).message).toMatch(/not its recovery passphrase/);
    await wrong.stop().catch(() => undefined);
    expect(await snapshot(dataDir)).toEqual(before);
  });

  it("a passphrase added to keyring data opens it with no keyring, and the keyring still opens it", async () => {
    const { dataDir, workspace, keystore } = await keyringData();
    const store = new EncryptedStore({ dataDir, ...fileKeyring(keystore) });
    store.verifyKeyAccess();
    store.setPassphrase("an-added-passphrase");

    process.env["ASTRA_NAVI_PASSPHRASE"] = "an-added-passphrase";
    expect(
      await notesAfterStart(daemonOn(dataDir, workspace, fileKeyring(keystore, "basic_text"))),
    ).toContain("Keyring canary");
    delete process.env["ASTRA_NAVI_PASSPHRASE"];
    expect(await notesAfterStart(daemonOn(dataDir, workspace, fileKeyring(keystore)))).toContain(
      "Keyring canary",
    );
  });

  it("with a usable keyring, opens with it and says the passphrase was not used", async () => {
    const { dataDir, workspace, keystore } = await keyringData();
    process.env["ASTRA_NAVI_PASSPHRASE"] = "a-passphrase-this-data-never-had";
    const warn = vi.spyOn(console, "warn");
    let notes: string[];
    let said: string[];
    try {
      notes = await notesAfterStart(daemonOn(dataDir, workspace, fileKeyring(keystore)));
      said = warn.mock.calls.map((call) => call.map(String).join(" "));
    } finally {
      warn.mockRestore();
    }
    expect(notes).toContain("Keyring canary");
    expect(said.some((line) => /has no passphrase.*passphrase was not used/.test(line))).toBe(true);
    expect(said.filter((line) => line.includes(dataDir))).toEqual([]);
  });

  it("the command line, with the OS keyring holding the key, opens it rather than trying the passphrase", async () => {
    // As the `astra` command and the background service resolve it: no keyring handed in,
    // the OS keyring found by probing (a stand-in here; the real one is never asked).
    const dataDir = await tempDir("astra-envpass-cli-");
    const osKeyring = memoryKeyring();
    const osProbe = () => ({
      available: true,
      backendName: "secret-tool" as const,
      keyring: osKeyring,
      probe: PROBE,
    });
    const first = new EncryptedStore(
      resolveDefaultEncryptedStoreOptions({ dataDir, env: {}, osKeyringFactory: osProbe }),
    );
    first.verifyKeyAccess();
    await first.writeEncrypted("notes.enc", "kept in the OS keyring");

    const env = { ASTRA_NAVI_PASSPHRASE: "a-passphrase-this-data-never-had" };
    const resolved = resolveDefaultEncryptedStoreOptions({
      dataDir,
      env,
      osKeyringFactory: osProbe,
    });
    expect(resolved.passphrase).toBeUndefined();
    const again = new EncryptedStore(resolved);
    expect((await again.readEncrypted("notes.enc")).toString("utf8")).toBe(
      "kept in the OS keyring",
    );

    // Without the OS keyring there, the plain answer, not a cipher error.
    const noKeyring = new EncryptedStore(
      resolveDefaultEncryptedStoreOptions({
        dataDir,
        env,
        osKeyringFactory: () => ({
          available: false,
          backendName: "none",
          probe: { platform: "linux", safeStorageAvailable: false, hasSecretService: false },
        }),
      }),
    );
    expect(() => noKeyring.verifyKeyAccess()).toThrow(/has no passphrase/);
  });
});
