/**
 * Her settings, sealed whole. `config.json` said how she addresses the owner, what she is
 * called, where the calendars are, which machines, MCP servers, vault folders and LAN peers
 * are set up, and what a plugin was connected with: all of it readable by anything that could
 * read the data folder. It is kept as `config.enc` instead, one document sealed by
 * `EncryptedStore`, at the top of the data folder so a key change re-seals it with the rest.
 *
 * The `config.json` an older version left when her data was first sealed is taken in at the
 * next start (`ConfigStore.load`) and removed; one that is not valid is kept in
 * `config-rejected.enc`. Any other `config.json` found there later (written by an older
 * version after a downgrade, or put there by hand or by anyone who can write to the folder) is
 * never read: it is left where it is and named (`sealedSince.ts`). Her settings are changed in
 * Settings or with `astra config set`.
 *
 * This file is what `ConfigStore` needs of that and nothing else: names, the storage it
 * writes through, and how a path into the settings is read. `sealedConfigFile.ts` is the
 * storage itself.
 */

/** The sealed settings. Top-level, so `rotateKey()` and profile backups carry it. */
export const CONFIG_SEALED_FILE = "config.enc";
/** A `config.json` (or sealed settings) that failed validation, kept sealed with why. */
export const CONFIG_REJECTED_FILE = "config-rejected.enc";
/** A `config.json` larger than this is not settings; it is left where it is, unread. */
export const MAX_PLAIN_CONFIG_BYTES = 4 * 1024 * 1024;

export interface RejectedConfig {
  /** When it was set aside (ISO). */
  at: string;
  /** The file it came from: `config.json` or `config.enc`. */
  from: string;
  why: string;
  /** The file's text, exactly as it was. */
  text: string;
}

/** Where a `ConfigStore` keeps her settings when they are sealed. */
export interface SealedConfigStorage {
  /** The sealed settings as JSON text; null when none are kept yet. Throws when they do not open. */
  read(): Promise<string | null>;
  write(text: string): Promise<void>;
  /**
   * The tokens an older version sealed apart from config.json (`config-secrets.enc`), by
   * their paths; null when there is no such file.
   */
  readLegacySecrets(): Promise<Record<string, string> | null>;
  dropLegacySecrets(): Promise<void>;
  keepRejected(entry: RejectedConfig): Promise<void>;
  listRejected(): Promise<RejectedConfig[]>;
  /**
   * Whether `bytes`, read from the plain settings file `file`, are hers: the file an older
   * version left when her data was first sealed (`sealedSince.ts`). Left out, none is.
   */
  plainCopyIsHers?(file: string, bytes: Buffer): boolean;
  /** Notes what became of the plain settings file: brought in, or left where it is, unread. */
  notePlainCopy?(file: string, outcome: "brought-in" | "left"): void;
}

/**
 * The storage of a start whose key could not be found: it opens nothing and writes nothing.
 * A `ConfigStore` on it holds the built-in defaults and refuses every change, so they are
 * never saved over the sealed settings.
 */
export function lockedConfigStorage(reason: Error): SealedConfigStorage {
  const refuse = (): Promise<never> => Promise.reject(reason);
  return {
    read: refuse,
    write: refuse,
    readLegacySecrets: refuse,
    dropLegacySecrets: refuse,
    keepRejected: refuse,
    listRejected: refuse,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** JSON can carry these as plain keys; assigning them would reach the prototype. */
function isUnsafeKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

/**
 * `incoming` laid over `base`: an object is merged key by key, anything else (a list, a
 * number, a text, null) replaces what was there. So a config.json that names one setting
 * changes that setting and leaves the rest of what is sealed as it was.
 */
export function mergeOverConfig(base: unknown, incoming: unknown): unknown {
  if (!isRecord(base) || !isRecord(incoming)) return structuredClone(incoming);
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(incoming)) {
    if (isUnsafeKey(key)) continue;
    out[key] = Object.hasOwn(base, key)
      ? mergeOverConfig(base[key], value)
      : structuredClone(value);
  }
  return out;
}

/**
 * A path into the settings as the CLI takes it: keys joined by dots, a list entry by its
 * number ("fleet.machines.0.host"). A dot inside a key is written `%2E` and a percent `%25`.
 */
export function splitConfigPath(path: string): string[] {
  const trimmed = path.trim();
  if (trimmed === "") return [];
  return trimmed
    .split(".")
    .map((part) =>
      part.replace(/%(25|2E)/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))),
    );
}

/** The value at `path`, and whether the path leads anywhere. */
export function getAtConfigPath(root: unknown, path: string): { found: boolean; value: unknown } {
  let node: unknown = root;
  for (const part of splitConfigPath(path)) {
    if (Array.isArray(node)) {
      if (!/^\d+$/.test(part) || Number(part) >= node.length) {
        return { found: false, value: undefined };
      }
      node = node[Number(part)];
    } else if (isRecord(node) && !isUnsafeKey(part) && Object.hasOwn(node, part)) {
      node = node[part];
    } else {
      return { found: false, value: undefined };
    }
  }
  return { found: true, value: node };
}

/**
 * A deep copy of `root` with `value` at `path`. Every step but the last must already be
 * there (a list entry may be the next free number); a mistyped path is refused, not created.
 */
export function setAtConfigPath<T>(root: T, path: string, value: unknown): T {
  const parts = splitConfigPath(path);
  if (parts.length === 0) {
    throw new Error("Say which setting, for example character.userAddress.");
  }
  const copy = structuredClone(root);
  let node: unknown = copy;
  const walked: string[] = [];
  for (const [index, part] of parts.entries()) {
    const last = index === parts.length - 1;
    const where = walked.length > 0 ? `"${walked.join(".")}"` : "the settings";
    if (Array.isArray(node)) {
      const at = /^\d+$/.test(part) ? Number(part) : Number.NaN;
      if (Number.isNaN(at) || at > node.length || (!last && at === node.length)) {
        throw new Error(`${where} is a list; "${part}" is not one of its entries.`);
      }
      if (last) node[at] = value;
      else node = node[at];
    } else if (isRecord(node)) {
      if (isUnsafeKey(part)) throw new Error(`"${part}" cannot be a setting's name.`);
      if (last) node[part] = value;
      else if (Object.hasOwn(node, part)) node = node[part];
      else throw new Error(`There is no "${part}" in ${where}.`);
    } else {
      throw new Error(`${where} holds a single value; there is nothing under it to set.`);
    }
    walked.push(part);
  }
  return copy;
}
