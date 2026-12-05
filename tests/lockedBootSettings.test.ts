import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore, SETTINGS_LOCKED_NOTHING_SAVED } from "../src/core/config.ts";
import { KeyUnavailableError } from "../src/core/encryptedStore.ts";
import { configFile } from "../src/core/paths.ts";
import { CONFIG_SEALED_FILE } from "../src/core/sealedConfig.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

/**
 * When her data cannot be unlocked at start, the desktop app still opens Settings (to recover
 * or start fresh) with the daemon's ConfigStore. Her settings are sealed with that data, so
 * the store holds the built-in defaults. A change made there must never be written: it would
 * put the defaults in place of the owner's settings.
 */

const tempDirs: string[] = [];
const daemons: AstraDaemon[] = [];

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop().catch(() => undefined);
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeDaemon(
  dataDir: string,
  workspace: string,
  passphrase: string,
): { daemon: AstraDaemon; config: ConfigStore } {
  const config = new ConfigStore(configFile(dataDir));
  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: workspace,
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: passphrase,
    config,
  });
  daemons.push(daemon);
  return { daemon, config };
}

describe("settings while her data is locked", () => {
  it("keeps the owner's sealed settings as they are: shows the defaults, refuses every change, and writes nothing", async () => {
    const dataDir = await makeTempDir("astra-locked-settings-");
    const workspace = await makeTempDir("astra-locked-settings-ws-");
    const token = "BSA-sealed-search-token-0123456789";

    const first = makeDaemon(dataDir, workspace, "the-right-passphrase");
    await first.daemon.start();
    await first.config.update({
      character: { ...first.config.value.character, displayName: "Lyra" },
      search: { ...first.config.value.search, braveApiKey: token },
    });
    await first.daemon.stop();

    const sealedBefore = await readFile(join(dataDir, CONFIG_SEALED_FILE));
    const filesBefore = readdirSync(dataDir).sort();
    expect(existsSync(configFile(dataDir))).toBe(false);

    const locked = makeDaemon(dataDir, workspace, "a-wrong-passphrase");
    await expect(locked.daemon.start()).rejects.toThrow(KeyUnavailableError);

    // Settings opened from the locked window says so, and shows the built-in defaults: the
    // owner's settings cannot be opened, and none of them is readable anywhere.
    expect(locked.config.locked).toBe(true);
    expect(locked.config.value.character.displayName).toBe("");
    expect(locked.config.value.search.braveApiKey).toBeNull();

    // No change is saved, not even an ordinary one: it would write the defaults over hers.
    await expect(locked.config.update({ handsOff: true })).rejects.toThrow(
      SETTINGS_LOCKED_NOTHING_SAVED,
    );
    expect(locked.config.value.handsOff).toBe(false);
    // A token cannot be kept while her data is locked: refused, not written in plain text.
    const typed = "BSA-typed-while-locked-9876543210";
    await expect(
      locked.config.update({ search: { ...locked.config.value.search, braveApiKey: typed } }),
    ).rejects.toThrow(SETTINGS_LOCKED_NOTHING_SAVED);
    await locked.daemon.stop();
    expect(existsSync(configFile(dataDir))).toBe(false);
    expect(readdirSync(dataDir).sort()).toEqual(filesBefore);
    expect((await readFile(join(dataDir, CONFIG_SEALED_FILE))).equals(sealedBefore)).toBe(true);
    for (const entry of readdirSync(dataDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const bytes = await readFile(join(dataDir, entry.name));
      expect(bytes.includes(Buffer.from(typed)), entry.name).toBe(false);
    }

    // Unlocked again, everything is there, including the sealed token.
    const again = makeDaemon(dataDir, workspace, "the-right-passphrase");
    await again.daemon.start();
    expect(again.config.locked).toBe(false);
    expect(again.config.value.character.displayName).toBe("Lyra");
    expect(again.config.value.handsOff).toBe(false);
    expect(again.config.value.search.braveApiKey).toBe(token);
  });
});
