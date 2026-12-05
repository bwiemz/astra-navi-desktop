import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { expect } from "vitest";
import { EncryptedStore, type KeyringSecretBackend } from "../../src/core/encryptedStore.ts";
import type { LocalEngine } from "../../src/core/engine.ts";
import type { SnapshotUndoManager } from "../../src/core/snapshotUndo.ts";
import { AstraDaemon, type AstraDaemonOptions } from "../../src/daemon/runtime.ts";

/**
 * What the tests of her keys and the copies they open share (the undo copies under
 * `snapshots/`, the copies a restore keeps under `pre-restore-backups/`, the imported model):
 * a real `AstraDaemon` on a temporary data folder, with a keyring kept in memory, and her
 * model swapped for a script so a turn runs her real tools without loading anything.
 */

export const PROBE = {
  platform: "linux" as const,
  safeStorageAvailable: true,
  hasSecretService: true,
};

export type MemoryKeyring = KeyringSecretBackend & { map: Map<string, Buffer> };

export function memoryKeyring(): MemoryKeyring {
  const map = new Map<string, Buffer>();
  return {
    map,
    getSecret: (id) => {
      const v = map.get(id);
      return v ? Buffer.from(v) : null;
    },
    setSecret: (id, secret) => {
      map.set(id, Buffer.from(secret));
    },
  };
}

export interface Rig {
  root: string;
  dataDir: string;
  workspace: string;
  keyring: MemoryKeyring;
}

const dirs: string[] = [];
const closers: (() => Promise<void> | void)[] = [];

/** For `afterEach`: stops every daemon a test started and removes its folders. */
export async function cleanUpRigs(): Promise<void> {
  while (closers.length > 0) {
    const fn = closers.pop();
    if (fn) await Promise.resolve(fn()).catch(() => undefined);
  }
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}

export async function makeRig(prefix: string): Promise<Rig> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(root);
  const workspace = join(root, "workspace");
  await mkdir(workspace, { recursive: true });
  return { root, dataDir: join(root, "data"), workspace, keyring: memoryKeyring() };
}

export function newDaemon(rig: Rig, extra: Partial<AstraDaemonOptions> = {}): AstraDaemon {
  const daemon = new AstraDaemon({
    dataDirOverride: rig.dataDir,
    workspaceDirOverride: rig.workspace,
    startIpcServer: false,
    skipBackgroundTimers: true,
    keyring: rig.keyring,
    secretBackend: PROBE,
    ...extra,
  });
  closers.push(() => daemon.stop());
  return daemon;
}

export async function boot(rig: Rig): Promise<AstraDaemon> {
  const daemon = newDaemon(rig);
  await daemon.start();
  return daemon;
}

/** A store on the rig's folder with its keyring, as the app and the CLI open one. */
export function storeOf(rig: Rig): EncryptedStore {
  return new EncryptedStore({ dataDir: rig.dataDir, keyring: rig.keyring, secretBackend: PROBE });
}

/**
 * Makes the rig's data folder, as far as her undo copies go, one an older version left: one
 * that no version sealing its undo copies has looked at yet. Such a folder has her key, her.db
 * and the rest, but no note of what an older version left under `snapshots/` and no snapshot
 * key (`snapshot-upgrade.enc`, `snapshot-key.enc`): the next start of hers notes what plain
 * undo copies are there then, and seals them. Only for a folder with no sealed copy yet.
 */
export async function asAnOlderVersionLeftIt(rig: Pick<Rig, "dataDir">): Promise<void> {
  const snapshotRoot = join(rig.dataDir, "snapshots");
  const sealed = existsSync(snapshotRoot)
    ? readdirSync(snapshotRoot).filter((name) => /^s-[0-9a-f]{32}$/.test(name))
    : [];
  if (sealed.length > 0) throw new Error("This data folder already holds sealed undo copies.");
  for (const name of ["snapshot-upgrade.enc", "snapshot-key.enc"]) {
    await rm(join(rig.dataDir, name), { force: true });
  }
}

export function snapshotsOf(daemon: AstraDaemon): SnapshotUndoManager {
  const manager = daemon.getSafetyHandle()?.snapshotUndo;
  if (!manager) throw new Error("The daemon did not start its snapshot manager.");
  return manager;
}

export function rpc(
  daemon: AstraDaemon,
  name: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  const handler = daemon.getRegisteredRpcHandler(name);
  if (!handler) throw new Error(`${name} is not registered`);
  return Promise.resolve(handler(params, { emitEvent: () => undefined }));
}

interface Prompted {
  text: string;
  functions: Record<string, { handler(input: unknown): Promise<unknown> }>;
}

/** Swaps her model for a script, so a turn runs her real tools without loading anything. */
export function scriptModel(daemon: AstraDaemon): { onPrompt(prompt: Prompted): Promise<string> } {
  const engine = daemon.getEngine();
  if (!engine) throw new Error("The daemon did not start its engine.");
  let history: ChatHistoryItem[] = [];
  const script: { onPrompt(prompt: Prompted): Promise<string> } = {
    onPrompt: () => Promise.resolve("Fine."),
  };
  const session = {
    prompt: async (
      text: string,
      options: { functions: Prompted["functions"]; onTextChunk?(chunk: string): void },
    ): Promise<string> => {
      history.push({ type: "user", text });
      const reply = await script.onPrompt({ text, functions: options.functions });
      options.onTextChunk?.(reply);
      history.push({ type: "model", response: [reply] });
      return reply;
    },
    decide: () => Promise.resolve({ claimed: { value: 0 } }),
  };
  Object.assign(engine as unknown as Record<string, unknown>, {
    session: () => Promise.resolve(session),
    getHistory: () => history.slice(),
    setHistory: (items: ChatHistoryItem[]) => {
      history = items.filter((item) => item.type !== "system");
    },
    sideQuestion: () => Promise.resolve(null),
    brainInfo: () =>
      Promise.resolve({ label: "Standard 9B", fileName: null, onDisk: true, loaded: true }),
  } satisfies Partial<Record<keyof LocalEngine, unknown>>);
  return script;
}

/**
 * She overwrites `path` with her write_file tool in a real turn. Returns what the tool said
 * and the id of the snapshot it was recorded with (null when none was).
 */
export async function writeThroughHerTool(
  daemon: AstraDaemon,
  path: string,
  content: string,
): Promise<{ said: string; snapshotId: string | null }> {
  const brain = daemon.getBrain();
  if (!brain) throw new Error("The daemon did not start her Brain.");
  const script = scriptModel(daemon);
  let said = "";
  script.onPrompt = async ({ functions }) => {
    said = String(await functions["write_file"]?.handler({ path, content }));
    return "Done.";
  };
  const before = new Set(
    (daemon.getActionLog()?.query({ tool: "write_file" }) ?? []).map((entry) => entry.snapshotId),
  );
  expect(brain.send("Rewrite that file please.")).toBe(true);
  await brain.whenIdle();
  const entry = (daemon.getActionLog()?.query({ tool: "write_file" }) ?? []).find(
    (action) => typeof action.snapshotId === "string" && !before.has(action.snapshotId),
  );
  return { said, snapshotId: entry?.snapshotId ?? null };
}

export function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out.sort();
}

/** Every file under `dir` with its bytes (hex), to tell whether anything at all changed. */
export function contentsOf(dir: string): [string, string][] {
  return listFiles(dir).map((file) => [
    file.slice(dir.length + 1),
    readFileSync(file).toString("hex"),
  ]);
}

/** Why `bytes` are not one of `EncryptedStore`'s sealed envelopes, or null when they are one. */
export function notAnEnvelope(bytes: Buffer): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    return "not JSON";
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return "not an object";
  }
  const env = parsed as Record<string, unknown>;
  if (env["version"] !== 1) return "version is not 1";
  if (env["alg"] !== "aes-256-gcm") return "alg is not aes-256-gcm";
  if (env["kdf"] !== "hkdf" && env["kdf"] !== "scrypt") return "unknown kdf";
  const b64 = (name: string): Buffer | null =>
    typeof env[name] === "string" ? Buffer.from(env[name], "base64") : null;
  if (b64("salt")?.length !== 32) return "salt is not 32 bytes";
  if (b64("iv")?.length !== 12) return "iv is not 12 bytes";
  if (b64("tag")?.length !== 16) return "tag is not 16 bytes";
  if (typeof env["ciphertext"] !== "string") return "no ciphertext";
  const known = new Set(["version", "alg", "kdf", "salt", "iv", "tag", "ciphertext", "context"]);
  const extra = Object.keys(env).filter((key) => !known.has(key));
  return extra.length > 0 ? `unexpected fields: ${extra.join(", ")}` : null;
}
