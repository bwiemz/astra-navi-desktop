import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { ConfigSchema, type Config } from "./config.ts";
import { CONFIG_SECRETS_FILE, SealedConfigSecrets } from "./configSecrets.ts";
import { UNOPENED_SETTINGS_DIR, type EncryptedStore } from "./encryptedStore.ts";
import {
  CONFIG_REJECTED_FILE,
  CONFIG_SEALED_FILE,
  type RejectedConfig,
  type SealedConfigStorage,
} from "./sealedConfig.ts";
import { noteBroughtIn, notePlainCopyLeft, plainCopyIsHers } from "./sealedSince.ts";

/** How many rejected files are kept; the oldest goes first. */
const MAX_REJECTED_KEPT = 4;
/** The folder a `config-rejected.enc` that no longer opens is moved to. */
const UNOPENED_DIR = UNOPENED_SETTINGS_DIR;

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

  plainCopyIsHers(file: string, bytes: Buffer): boolean {
    return plainCopyIsHers(this.store, file, bytes);
  }

  notePlainCopy(file: string, outcome: "brought-in" | "left"): void {
    if (outcome === "brought-in") noteBroughtIn(this.store, file);
    else notePlainCopyLeft(this.store, file);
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
      // (Named at random: a name is readable to anyone holding the disk.)
      const aside = `${UNOPENED_DIR}/${CONFIG_REJECTED_FILE}.${randomBytes(8).toString("hex")}`;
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
