import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore, SECRET_CHANGE_WHILE_VAULT_UNREADABLE } from "../src/core/config.ts";
import { CONFIG_SECRETS_FILE } from "../src/core/configSecrets.ts";
import { KeyUnavailableError } from "../src/core/encryptedStore.ts";
import { configFile } from "../src/core/paths.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

/**
 * When her data cannot be unlocked at start, the desktop app still opens Settings (to recover
 * or start fresh) with the daemon's ConfigStore. That store must hold the owner's settings, not
 * the defaults: a change made there is written to config.json.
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
  it("keeps the owner's settings, refuses token changes, and never writes a token in plain text", async () => {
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

    const sealedBefore = await readFile(join(dataDir, CONFIG_SECRETS_FILE));
    expect((await readFile(configFile(dataDir), "utf8")).includes(token)).toBe(false);

    const locked = makeDaemon(dataDir, workspace, "a-wrong-passphrase");
    await expect(locked.daemon.start()).rejects.toThrow(KeyUnavailableError);

    // Settings opened from the locked window shows and saves the owner's settings.
    expect(locked.config.value.character.displayName).toBe("Lyra");
    await locked.config.update({ handsOff: true });
    const onDisk = JSON.parse(await readFile(configFile(dataDir), "utf8")) as {
      character: { displayName: string };
      handsOff: boolean;
    };
    expect(onDisk.character.displayName).toBe("Lyra");
    expect(onDisk.handsOff).toBe(true);

    // A token cannot be kept while the vault is locked: refused, not written in plain text.
    const typed = "BSA-typed-while-locked-9876543210";
    await expect(
      locked.config.update({ search: { ...locked.config.value.search, braveApiKey: typed } }),
    ).rejects.toThrow(SECRET_CHANGE_WHILE_VAULT_UNREADABLE);
    expect((await readFile(configFile(dataDir), "utf8")).includes(typed)).toBe(false);
    expect((await readFile(join(dataDir, CONFIG_SECRETS_FILE))).equals(sealedBefore)).toBe(true);
    await locked.daemon.stop();

    // Unlocked again, everything is there, including the sealed token.
    const again = makeDaemon(dataDir, workspace, "the-right-passphrase");
    await again.daemon.start();
    expect(again.config.value.character.displayName).toBe("Lyra");
    expect(again.config.value.handsOff).toBe(true);
    expect(again.config.value.search.braveApiKey).toBe(token);
  });
});
