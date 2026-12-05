import { randomBytes } from "node:crypto";
import { constants as fsConstants, existsSync } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { ConfigSchema, type Config } from "./config.ts";
import { CONFIG_SECRETS_FILE, SealedConfigSecrets } from "./configSecrets.ts";
import { readFileNoFollow, type EncryptedStore } from "./encryptedStore.ts";
import {
  CONFIG_REJECTED_FILE,
  CONFIG_SEALED_FILE,
  MAX_PLAIN_CONFIG_BYTES,
  type RejectedConfig,
  type SealedConfigStorage,
} from "./sealedConfig.ts";

/** How many rejected files are kept; the oldest goes first. */
const MAX_REJECTED_KEPT = 4;
/**
 * The folder a `config-rejected.enc` that no longer opens is moved to. Not the data folder
 * itself: a key change re-seals every sealed file there and stops at one it cannot open.
 */
const UNOPENED_DIR = "config-rejected-unopened";
/** Where a restore keeps what it replaced; older versions left a readable config.json there. */
const PRE_RESTORE_DIR = "pre-restore-backups";
const PLAIN_CONFIG_NAME = "config.json";
/** The name a snapshot's readable config.json takes when the snapshot has sealed settings too. */
const SNAPSHOT_DROPPED_NAME = "config-dropped.enc";

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRejectedConfig(value: unknown): value is RejectedConfig {
  return (
    isRecord(value) &&
    typeof value["at"] === "string" &&
    typeof value["from"] === "string" &&
    typeof value["why"] === "string" &&
    typeof value["text"] === "string"
  );
}

/** Her settings in `config.enc`, sealed with the daemon's `EncryptedStore`. */
export class SealedConfigFile implements SealedConfigStorage {
  private readonly store: EncryptedStore;

  constructor(store: EncryptedStore) {
    this.store = store;
  }

  async read(): Promise<string | null> {
    try {
      return (await this.store.readEncrypted(CONFIG_SEALED_FILE)).toString("utf8");
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async write(text: string): Promise<void> {
    await this.store.writeEncrypted(CONFIG_SEALED_FILE, text);
  }

  readLegacySecrets(): Promise<Record<string, string> | null> {
    if (!existsSync(join(this.store.dataDir, CONFIG_SECRETS_FILE))) return Promise.resolve(null);
    try {
      return Promise.resolve(new SealedConfigSecrets(this.store).read());
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  async dropLegacySecrets(): Promise<void> {
    await rm(join(this.store.dataDir, CONFIG_SECRETS_FILE), { force: true });
  }

  /**
   * Moves a `config-rejected.enc` that no longer opens into a folder of its own, where no
   * start and no key change looks, so it is never written over and stops neither. Returns
   * where it went (under the data folder), or null when the file opens or there is none.
   */
  async setAsideUnopenedRejected(): Promise<string | null> {
    try {
      await this.listRejected();
      return null;
    } catch (error) {
      const aside = `${UNOPENED_DIR}/${CONFIG_REJECTED_FILE}.${Date.now()}`;
      await mkdir(join(this.store.dataDir, UNOPENED_DIR), { recursive: true, mode: 0o700 });
      await rename(join(this.store.dataDir, CONFIG_REJECTED_FILE), join(this.store.dataDir, aside));
      console.warn(
        `[config] "${CONFIG_REJECTED_FILE}" did not open; it is kept as "${aside}":`,
        error instanceof Error ? error.message : error,
      );
      return aside;
    }
  }

  async keepRejected(entry: RejectedConfig): Promise<void> {
    // What was kept before may not open; it is moved aside first, never written over.
    await this.setAsideUnopenedRejected();
    const kept = await this.listRejected();
    const rejected = [...kept, entry].slice(-MAX_REJECTED_KEPT);
    await this.store.writeEncrypted(CONFIG_REJECTED_FILE, JSON.stringify({ version: 1, rejected }));
  }

  async listRejected(): Promise<RejectedConfig[]> {
    let text: string;
    try {
      text = (await this.store.readEncrypted(CONFIG_REJECTED_FILE)).toString("utf8");
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
    const parsed: unknown = JSON.parse(text);
    const list = isRecord(parsed) ? parsed["rejected"] : undefined;
    return Array.isArray(list) ? list.filter(isRejectedConfig) : [];
  }
}

/**
 * Her settings as they are sealed, read and checked without changing anything: for a tool
 * that only looks (the policy audit). A config.json waiting beside them is not in effect
 * yet and is not read. Throws when there are none, or when they are not valid.
 */
export async function readSealedConfig(store: EncryptedStore): Promise<Config> {
  const text = await new SealedConfigFile(store).read();
  if (text === null) {
    throw new Error(`There are no sealed settings (${CONFIG_SEALED_FILE}) to read.`);
  }
  const parsed = ConfigSchema.safeParse(JSON.parse(text));
  if (!parsed.success) {
    throw new Error(`The sealed settings (${CONFIG_SEALED_FILE}) are not valid for this version.`);
  }
  return parsed.data;
}

async function writePrivate(file: string, bytes: Buffer): Promise<void> {
  const tmp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  const handle = await open(
    tmp,
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | noFollow,
    0o600,
  );
  try {
    await handle.writeFile(bytes);
    await handle.close();
    await chmod(tmp, 0o600).catch(() => undefined);
    await rename(tmp, file);
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * A restore keeps what it replaced under `pre-restore-backups/<time>/`. Before settings were
 * sealed that included a readable `config.json`. Each one found is sealed where it lies, as
 * that folder's `config.enc` (or `config-dropped.enc` when the folder has sealed settings
 * already), read back, and the readable file removed. Returns how many were sealed.
 */
export async function sealPlainConfigInRestoreSnapshots(store: EncryptedStore): Promise<number> {
  const root = join(store.dataDir, PRE_RESTORE_DIR);
  let folders: string[];
  try {
    if (!(await lstat(root)).isDirectory()) return 0;
    folders = (await readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch (error) {
    if (isMissing(error)) return 0;
    throw error;
  }
  let sealed = 0;
  for (const folder of folders) {
    const plain = join(root, folder, PLAIN_CONFIG_NAME);
    const shown = `${PRE_RESTORE_DIR}/${folder}/${PLAIN_CONFIG_NAME}`;
    try {
      const st = await lstat(plain);
      // Never followed and never guessed at: only an ordinary file of a settings file's size.
      if (!st.isFile() || st.size > MAX_PLAIN_CONFIG_BYTES) {
        console.warn(`[config] "${shown}" is not an ordinary settings file; it is left as it is.`);
        continue;
      }
      const bytes = await readFileNoFollow(plain);
      const name = existsSync(join(root, folder, CONFIG_SEALED_FILE))
        ? SNAPSHOT_DROPPED_NAME
        : CONFIG_SEALED_FILE;
      const target = join(root, folder, name);
      await writePrivate(target, Buffer.from(JSON.stringify(store.seal(bytes, name), null, 2)));
      const back = store.unseal((await readFileNoFollow(target)).toString("utf8"), name);
      if (!back.equals(bytes)) throw new Error(`Could not verify the sealed copy "${name}".`);
      await rm(plain, { force: true });
      sealed += 1;
    } catch (error) {
      if (isMissing(error)) continue;
      console.warn(
        `[config] could not seal "${shown}":`,
        error instanceof Error ? error.message : error,
      );
    }
  }
  return sealed;
}
