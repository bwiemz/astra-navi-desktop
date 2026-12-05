import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigStore, type Config } from "../../src/core/config.ts";
import { EncryptedStore, type EncryptedStoreOptions } from "../../src/core/encryptedStore.ts";
import { resolveDefaultEncryptedStoreOptions } from "../../src/core/secrets.ts";
import { readSealedConfig, SealedConfigFile } from "../../src/core/sealedConfigFile.ts";

/**
 * Her settings as a daemon left them on disk: `config.enc`, opened with the key the daemon
 * used. With no options that is the test run's own passphrase (`tests/setup.ts`), which a
 * daemon made with neither a keyring nor a passphrase takes.
 */
export async function sealedConfigOnDisk(
  dataDir: string,
  unlock?: Omit<EncryptedStoreOptions, "dataDir">,
): Promise<Config> {
  const store = new EncryptedStore(
    unlock ? { ...unlock, dataDir } : resolveDefaultEncryptedStoreOptions({ dataDir }),
  );
  return readSealedConfig(store);
}

/**
 * What `config.enc` holds, as it was written and before the settings schema reads it: for a
 * test that asks what was saved, not what a load would make of it. Unlocked like the above.
 */
export async function sealedConfigJsonOnDisk(
  dataDir: string,
  unlock?: Omit<EncryptedStoreOptions, "dataDir">,
): Promise<Record<string, unknown>> {
  const store = new EncryptedStore(
    unlock ? { ...unlock, dataDir } : resolveDefaultEncryptedStoreOptions({ dataDir }),
  );
  const text = await new SealedConfigFile(store).read();
  if (text === null) throw new Error("There is no config.enc to read.");
  return JSON.parse(text) as Record<string, unknown>;
}

/** The files at the top of `dir` (not in its folders) that hold `text` in readable form. */
export function topLevelFilesHolding(dir: string, text: string): string[] {
  if (!existsSync(dir)) return [];
  const needle = Buffer.from(text, "utf8");
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && readFileSync(join(dir, entry.name)).includes(needle))
    .map((entry) => entry.name)
    .sort();
}

/**
 * Her settings on `dataDir`, loaded and ready to change with no daemon running: what a test
 * uses to set something before it starts one. Unlocked like `sealedConfigOnDisk`.
 */
export async function sealedConfigStore(
  dataDir: string,
  unlock?: Omit<EncryptedStoreOptions, "dataDir">,
): Promise<ConfigStore> {
  const store = new EncryptedStore(
    unlock ? { ...unlock, dataDir } : resolveDefaultEncryptedStoreOptions({ dataDir }),
  );
  const config = new ConfigStore(join(dataDir, "config.json"));
  config.useSealedStorage(new SealedConfigFile(store));
  await config.load();
  return config;
}
