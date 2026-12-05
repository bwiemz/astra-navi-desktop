import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { noteRestoredPlainFiles } from "../src/core/sealedSince.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

/**
 * A config.json of hers (the one an older version left when her data was first sealed, as
 * `sealedSince.ts` notes it; any other is never read) is taken in at the next start and
 * replaces the settings it names. The settings as they were are kept first, sealed, where
 * `astra config rejected --show` can read them back. This runs a real `AstraDaemon` on a
 * temporary data folder: the keeping has to happen in the start the owner really gets.
 */

const PASSPHRASE = "config-kept-before-replaced-passphrase";
const BEFORE = "CanaryAddressBeforeAxolotl";
const BEFORE_KEY = "CanaryBraveKeyBeforeCaracal0123456789";
const AFTER = "CanaryAddressAfterDugong";

const tempDirs: string[] = [];
const daemons: AstraDaemon[] = [];

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop().catch(() => undefined);
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function boot(dataDir: string): Promise<AstraDaemon> {
  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: join(dataDir, "..", "workspace"),
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: PASSPHRASE,
  });
  daemons.push(daemon);
  await daemon.start();
  return daemon;
}

/** A data folder a daemon has run on with the "before" settings saved, stopped again. */
async function seededDataDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "astra-config-kept-"));
  tempDirs.push(root);
  const dataDir = join(root, "data");
  const daemon = await boot(dataDir);
  const config = daemon.getConfigStore();
  await config.update({
    character: { ...config.value.character, userAddress: BEFORE },
    search: { ...config.value.search, braveApiKey: BEFORE_KEY },
  });
  await daemon.stop();
  return dataDir;
}

/** Writes `config.json` and notes it as hers, as the first start after an older version does. */
async function placeHers(dataDir: string, text: string): Promise<void> {
  await writeFile(join(dataDir, "config.json"), text);
  const bytes = await readFile(join(dataDir, "config.json"));
  noteRestoredPlainFiles(new EncryptedStore({ dataDir, passphrase: PASSPHRASE }), [
    { name: "config.json", bytes },
  ]);
}

/** Every file under `dir` whose bytes hold one of `values`, as "file: value". */
function readableHits(dir: string, values: readonly string[]): string[] {
  const hits: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    const bytes = readFileSync(file);
    for (const value of values) if (bytes.includes(value)) hits.push(`${file}: ${value}`);
  }
  return hits;
}

describe("settings replaced by a config.json of hers", () => {
  it("are kept first as they were, sealed, and can be read back after the start that replaced them", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const dataDir = await seededDataDir();
    await placeHers(
      dataDir,
      JSON.stringify({ character: { userAddress: AFTER }, search: { braveApiKey: null } }),
    );

    const daemon = await boot(dataDir);
    // The file was taken in and is gone.
    expect(daemon.getConfigStore().value.character.userAddress).toBe(AFTER);
    expect(existsSync(join(dataDir, "config.json"))).toBe(false);

    // What it replaced is kept, whole, and says where it came from and why.
    const kept = await daemon.rejectedConfig({ showText: true });
    expect(kept).toHaveLength(1);
    expect(kept[0]?.from).toBe("config.enc");
    expect(kept[0]?.why).toContain("Replaced by the settings in config.json");
    const before = JSON.parse(kept[0]?.text ?? "null") as {
      character: { userAddress: string };
      search: { braveApiKey: string };
    };
    expect(before.character.userAddress).toBe(BEFORE);
    expect(before.search.braveApiKey).toBe(BEFORE_KEY);
    // Without `showText` the kept settings are named but not given.
    expect(await daemon.rejectedConfig()).toEqual([
      { at: kept[0]?.at, from: "config.enc", why: kept[0]?.why },
    ]);
    await daemon.stop();

    // Kept sealed: no file under the data folder holds either set of settings readably.
    expect(readableHits(dataDir, [BEFORE, BEFORE_KEY, AFTER])).toEqual([]);

    // And still there, once, after another start that had nothing to take in.
    const again = await boot(dataDir);
    expect(again.getConfigStore().value.character.userAddress).toBe(AFTER);
    const stillKept = await again.rejectedConfig({ showText: true });
    expect(stillKept).toEqual(kept);
  }, 60_000);

  it("keeps nothing aside when the config.json names only what is already so", async () => {
    const dataDir = await seededDataDir();
    await placeHers(dataDir, JSON.stringify({ character: { userAddress: BEFORE } }));

    const daemon = await boot(dataDir);
    expect(daemon.getConfigStore().value.character.userAddress).toBe(BEFORE);
    expect(existsSync(join(dataDir, "config.json"))).toBe(false);
    expect(await daemon.rejectedConfig({ showText: true })).toEqual([]);
  }, 60_000);
});
