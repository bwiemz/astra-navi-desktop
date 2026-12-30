import { execFile } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { ChatHistoryItem } from "node-llama-cpp";
import { runCli } from "../../src/cli/index.ts";
import { EncryptedStore, type KeyringSecretBackend } from "../../src/core/encryptedStore.ts";
import type { LocalEngine } from "../../src/core/engine.ts";
import { buildContextBucket } from "../../src/core/episodic.ts";
import type { McpServerConfigInput } from "../../src/core/mcpClient.ts";
import { escapeRegExp } from "../../src/core/missionPaths.ts";
import { planMission } from "../../src/core/missionPlan.ts";
import type { RoutineWatch } from "../../src/core/routines.ts";
import { openVectorBytes } from "../../src/core/sealedColumns.ts";
import { RepairJournal } from "../../src/core/selfRepair/journal.ts";
import type { CompiledSkill } from "../../src/core/skillCompiler.ts";
import { localCopySealer, SnapshotVault } from "../../src/core/snapshotVault.ts";
import type { TurnTrace } from "../../src/core/trace.ts";
import { DEFAULT_WORKSPACE_BACKENDS } from "../../src/core/workspaceBackendSelect.ts";
import { DaemonIpcClient } from "../../src/daemon/ipcServer.ts";
import { AstraDaemon, type HearingTranscriber } from "../../src/daemon/runtime.ts";
import { isMadeBeside } from "./madeBeside.ts";
import { ACCOUNT_NAME, ACCOUNT_PASSWORD, canaryNeedles, useEverything } from "./sealedKeysRig.ts";
import { trustFingerprint } from "./stationTrust.ts";

/**
 * What the "nothing readable under the data folder" tests share: a daemon on a temporary
 * data folder with a keyring kept in memory, a broad use of her (turns with her tools, notes,
 * episodes, lists, a connector, sync, the cost audit, an undo copy, a workflow, a workspace,
 * her settings, the keys and small state of `sealedKeysRig.ts`, a phone at the Station, a
 * stretch of sound heard, and the writers that use leaves out: the jobs her timers run, the
 * record of replies, compiled skills, MCP tool pins, the CLI's exports, a second program on
 * her.db), and how the result is checked:
 *
 * - `DATA_DIR_LAYOUT` is the closed list of every file and folder name that may be under the
 *   data folder, each with what it is and how it is checked. Anything else fails.
 * - A sealed file must open with the test's own key, through the product's own code, under
 *   the exact context its name gives it; its tag is verified by that.
 * - A readable file must hold only the keys its shape names, each value of its type: a
 *   string is a fixed value or a strict shape (base64 of a fixed length, hex), never free text.
 * - her.db: every table, FTS5 index and column has a rule, and every sealed value opens.
 * - No canary (as text, UTF-16, hex, base64 at each of the three alignments) and no clock
 *   time (ISO 8601, epoch milliseconds, epoch seconds near the run) in any readable byte or
 *   in any file or folder name.
 * - `watchDataDirWrites` judges each file as it is written, through the `node:fs` calls the
 *   product makes, so a readable file that exists only for a moment is seen.
 */

export const PROBE = {
  platform: "linux" as const,
  safeStorageAvailable: true,
  hasSecretService: true,
};

/** An OS keyring kept in memory; `history` keeps every secret ever put in it. */
export function memoryKeyring(): KeyringSecretBackend & {
  map: Map<string, Buffer>;
  history: Buffer[];
} {
  const map = new Map<string, Buffer>();
  const history: Buffer[] = [];
  return {
    map,
    history,
    getSecret: (id) => {
      const v = map.get(id);
      return v ? Buffer.from(v) : null;
    },
    setSecret: (id, secret) => {
      map.set(id, Buffer.from(secret));
      if (!history.some((known) => known.equals(secret))) history.push(Buffer.from(secret));
    },
  };
}

export interface Rig {
  root: string;
  dataDir: string;
  workspace: string;
  keyring: ReturnType<typeof memoryKeyring>;
}

/** A data folder and a folder she works in, in a temporary place. `dirs` is cleaned by the caller. */
export async function makeRig(prefix: string, dirs: string[]): Promise<Rig> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(root);
  const workspace = join(root, "workspace");
  await mkdir(workspace, { recursive: true });
  return { root, dataDir: join(root, "data"), workspace, keyring: memoryKeyring() };
}

/** Every data key the test's keyring was ever given: what the test may open her files with. */
export function dataKeysOf(rig: Rig): Buffer[] {
  return rig.keyring.history.filter((key) => key.length === 32);
}

/** Stands in for the speech model: whatever sound she is sent, these are the words in it. */
const standInEars: HearingTranscriber = {
  transcribe: () => Promise.resolve(`She heard ${CANARY.heard}.`),
  modelMissing: () => false,
  rest: () => Promise.resolve(),
};

/** Where the CLI finds her local socket's token: outside the data folder. */
export function ipcTokenFile(rig: Rig): string {
  return join(rig.root, "astra.token");
}

/**
 * With `ipc`, she also listens on her local socket, which a custom data folder holds. Her
 * Station, when it is opened, is on this computer only and announces itself to no one.
 */
export function newDaemon(rig: Rig, options: { ipc?: boolean } = {}): AstraDaemon {
  return new AstraDaemon({
    dataDirOverride: rig.dataDir,
    workspaceDirOverride: rig.workspace,
    startIpcServer: options.ipc === true,
    ...(options.ipc === true ? { tokenFile: ipcTokenFile(rig) } : {}),
    skipBackgroundTimers: true,
    keyring: rig.keyring,
    secretBackend: PROBE,
    stationOptions: { mdns: false, localAddresses: () => ["127.0.0.1"], passwordCost: 1 << 14 },
    hearingOverrides: { transcriber: standInEars },
  });
}

/**
 * One HTTPS request to the Station on this computer, as a paired phone makes it: only the
 * certificate with the fingerprint the Station gives is trusted.
 */
async function askStation(
  port: number,
  fingerprint: string,
  path: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const trust = await trustFingerprint(port, fingerprint);
  return new Promise((resolvePromise, reject) => {
    const payload = JSON.stringify(body);
    const outgoing = request(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path,
        ...trust,
        agent: false,
        headers: { ...headers, "Content-Type": "application/json" },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          } catch {
            // not every answer is JSON
          }
          resolvePromise({ status: response.statusCode ?? 0, json });
        });
      },
    );
    outgoing.on("error", reject);
    outgoing.end(payload);
  });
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
  // What was already read back, as when she goes on at her start with something to forget.
  let history = engine.getHistory();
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
    isDownloaded: () => Promise.resolve(true),
  } satisfies Partial<Record<keyof LocalEngine, unknown>>);
  // Her quarantined reader summarises what a file says with a session of its own.
  Object.assign(engine as unknown as Record<string, unknown>, {
    inMemory: () => Promise.resolve({}),
    apartLocalSession: () =>
      Promise.resolve({
        prompt: () =>
          Promise.resolve(
            JSON.stringify({
              summary: "It is a short file.",
              keyPoints: [],
              containsSuspiciousInstructions: false,
            }),
          ),
        setChatHistory: () => undefined,
        getChatHistory: () => [],
        dispose: () => undefined,
      }),
  });
  return script;
}

// ---------- walking the folder ----------

/** Every file under `dir` (not folders), as paths relative to it; sockets and links included. */
export function listFiles(dir: string): string[] {
  return listEntries(dir)
    .filter((entry) => !entry.folder)
    .map((entry) => entry.rel);
}

export interface Entry {
  rel: string;
  folder: boolean;
}

/** Every file and folder under `dir`, as paths relative to it, folders before what they hold. */
export function listEntries(dir: string): Entry[] {
  if (!existsSync(dir)) return [];
  const out: Entry[] = [];
  const walk = (at: string, prefix: string): void => {
    let entries;
    try {
      entries = readdirSync(at, { withFileTypes: true });
    } catch (error) {
      // Gone since its folder was listed. Any other failure (a folder that cannot be read)
      // would hide what is in it, so it is not taken as empty.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        out.push({ rel, folder: true });
        walk(join(at, entry.name), rel);
      } else out.push({ rel, folder: false });
    }
  };
  walk(dir, "");
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

// ---------- canaries ----------

export interface Needle {
  label: string;
  bytes: Buffer;
}

/**
 * The base64 text that `bytes` turn into wherever they sit in a longer run of bytes, for
 * each of the three positions they can start at within a group of three: the characters
 * that depend only on `bytes`, without those shared with the bytes before or after.
 */
export function base64Cores(bytes: Buffer): string[] {
  return [0, 1, 2].map((alignment) => {
    const total = alignment + bytes.length;
    const encoded = Buffer.concat([Buffer.alloc(alignment), bytes]).toString("base64");
    const start = [0, 2, 3][alignment] ?? 0;
    const rest = total % 3;
    return encoded.slice(start, Math.floor(total / 3) * 4 + rest);
  });
}

/** Each value as text, UTF-16, hex (both cases), base64 and base64url at all three alignments, JSON-escaped. */
export function textNeedles(values: readonly string[]): Needle[] {
  const out: Needle[] = [];
  const add = (label: string, bytes: Buffer): void => {
    if (bytes.length >= 4 && !out.some((needle) => needle.bytes.equals(bytes))) {
      out.push({ label, bytes });
    }
  };
  for (const value of new Set(values)) {
    if (!value) continue;
    const utf8 = Buffer.from(value, "utf8");
    add(value, utf8);
    add(`${value} (utf16le)`, Buffer.from(value, "utf16le"));
    add(`${value} (hex)`, Buffer.from(utf8.toString("hex")));
    add(`${value} (HEX)`, Buffer.from(utf8.toString("hex").toUpperCase()));
    base64Cores(utf8).forEach((core, alignment) => {
      add(`${value} (base64@${alignment})`, Buffer.from(core));
      const url = core.replace(/\+/g, "-").replace(/\//g, "_");
      add(`${value} (base64url@${alignment})`, Buffer.from(url));
    });
    const escaped = JSON.stringify(value).slice(1, -1);
    if (escaped !== value) add(`${value} (json)`, Buffer.from(escaped, "utf8"));
  }
  return out;
}

/** Each needle found in `bytes`, by label. */
export function needlesIn(bytes: Buffer, needles: readonly Needle[]): string[] {
  return needles.filter((needle) => bytes.includes(needle.bytes)).map((needle) => needle.label);
}

/** Each needle a file or folder name holds: as itself whatever its case, or in any encoding. */
export function needlesInName(rel: string, needles: readonly Needle[]): string[] {
  const name = Buffer.from(rel, "utf8");
  const lowered = rel.toLowerCase();
  return needles
    .filter(
      (needle) =>
        name.includes(needle.bytes) ||
        (needle.bytes.toString("utf8") === needle.label &&
          lowered.includes(needle.label.toLowerCase())),
    )
    .map((needle) => needle.label);
}

/** Every canary found in any file under `dir`, as "file: canary". `skip` names files left out. */
export function findCanaries(
  dir: string,
  needles: readonly Needle[],
  skip: (rel: string) => boolean = () => false,
): string[] {
  const hits: string[] = [];
  for (const rel of listFiles(dir)) {
    if (skip(rel)) continue;
    let buf: Buffer;
    try {
      buf = readFileSync(join(dir, rel));
    } catch {
      continue; // a socket, or a file gone since it was listed
    }
    for (const label of needlesIn(buf, needles)) hits.push(`${rel}: ${label}`);
  }
  return hits;
}

// ---------- clock times ----------

/** Around this test run: from an hour before this file was loaded to four days after (a reminder for tomorrow). */
const LOADED_AT = Date.now();
export const RUN_WINDOW_SECONDS = {
  from: Math.floor((LOADED_AT - 3_600_000) / 1000),
  to: Math.floor((LOADED_AT + 4 * 86_400_000) / 1000),
};

const ISO_TIME = /(?:19|20)\d\d-[01]\d-[0-3]\dT[0-2]\d:[0-5]\d/g;
/** Milliseconds as a number of its own: not thirteen digits inside a run of hex or base64. */
const EPOCH_MS = /(?<![0-9A-Za-z+/])1[5-9]\d{11}(?![0-9A-Za-z+/=])/g;
/**
 * Seconds as a number of its own, the same way. Ten digits turn up by chance in ciphertext
 * (base64), digests and blinded tokens (hex) and the FTS5 index (hex terms cut by binary
 * bytes): a run of them counts only when no letter, digit, `+` or `/` is next to it, and only
 * when it falls in `RUN_WINDOW_SECONDS`, a few days out of three hundred years of ten digits.
 */
const EPOCH_SECONDS = /(?<![0-9A-Za-z+/])\d{10}(?![0-9A-Za-z+/=])/g;

function inWindow(seconds: string, window: { from: number; to: number }): boolean {
  const value = Number(seconds);
  return value >= window.from && value <= window.to;
}

/** Every clock time readable in `bytes`, each once: ISO 8601, epoch milliseconds, epoch seconds near the run. */
export function clockTimesIn(bytes: Buffer, window = RUN_WINDOW_SECONDS): string[] {
  const text = bytes.toString("latin1");
  return [
    ...new Set([
      ...(text.match(ISO_TIME) ?? []),
      ...(text.match(EPOCH_MS) ?? []),
      ...(text.match(EPOCH_SECONDS) ?? []).filter((seconds) => inWindow(seconds, window)),
    ]),
  ];
}

/**
 * Every clock time a file or folder name says. Names hold no ciphertext, so here a time only
 * has to stand apart from other digits: `x1796342400`, `T10-11` (a time as file names write
 * it) and thirteen digits of milliseconds all count. The random hex her names carry (sixteen
 * digits or more: `q-<16 hex>`, `s-<32 hex>`, `<name>.<16 hex>.tmp`) is left out first: a run
 * of thirteen decimal digits turns up in one of them by chance about once in ten thousand.
 */
export function clockTimesInName(rel: string, window = RUN_WINDOW_SECONDS): string[] {
  const text = rel
    .replace(/(?<![0-9a-f])[0-9a-f]{16,}(?![0-9a-f])/g, "-")
    .replace(/T(\d\d)-(\d\d)/g, "T$1:$2");
  return [
    ...new Set([
      ...(text.match(ISO_TIME) ?? []),
      ...(text.match(/(?<!\d)1[5-9]\d{11}(?!\d)/g) ?? []),
      ...(text.match(/(?<!\d)\d{10}(?!\d)/g) ?? []).filter((seconds) => inWindow(seconds, window)),
    ]),
  ];
}

// ---------- sealed envelopes ----------

const ENVELOPE_KEYS = ["version", "alg", "kdf", "salt", "iv", "tag", "ciphertext", "context"];

/** True when `text` is base64 as Node writes it (no other characters, no other padding). */
function isCanonicalBase64(text: string): boolean {
  return (
    /^[A-Za-z0-9+/]*={0,2}$/.test(text) && Buffer.from(text, "base64").toString("base64") === text
  );
}

function b64Bytes(value: unknown): number | null {
  return typeof value === "string" && isCanonicalBase64(value)
    ? Buffer.from(value, "base64").length
    : null;
}

interface ParsedEnvelope {
  text: string;
  context: string | undefined;
}

/** The envelope in `bytes` and why it is not one: strict, before anything is opened. */
function parseStrictEnvelope(bytes: Buffer): { envelope: ParsedEnvelope } | { why: string } {
  let parsed: unknown;
  const text = bytes.toString("utf8");
  try {
    parsed = JSON.parse(text);
  } catch {
    return { why: "not JSON" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { why: "not an object" };
  }
  const env = parsed as Record<string, unknown>;
  const extra = Object.keys(env).filter((key) => !ENVELOPE_KEYS.includes(key));
  if (extra.length > 0) return { why: `unexpected fields: ${extra.join(", ")}` };
  if (env["version"] !== 1) return { why: "version is not 1" };
  if (env["alg"] !== "aes-256-gcm") return { why: "alg is not aes-256-gcm" };
  if (env["kdf"] !== "hkdf" && env["kdf"] !== "scrypt") return { why: "unknown kdf" };
  if (b64Bytes(env["salt"]) !== 32) return { why: "salt is not 32 bytes of base64" };
  if (b64Bytes(env["iv"]) !== 12) return { why: "iv is not 12 bytes of base64" };
  if (b64Bytes(env["tag"]) !== 16) return { why: "tag is not 16 bytes of base64" };
  const ciphertext = b64Bytes(env["ciphertext"]);
  if (ciphertext === null) return { why: "ciphertext is not base64" };
  if (ciphertext === 0) return { why: "ciphertext is empty" };
  const context = env["context"];
  if (context !== undefined && typeof context !== "string") return { why: "context is not text" };
  return { envelope: { text, context } };
}

/**
 * Why these bytes are not one of `EncryptedStore`'s sealed envelopes, or null when they are
 * shaped as one: AES-256-GCM, a 32-byte salt, a 12-byte nonce, a 16-byte tag, a ciphertext
 * that is not empty, and nothing else but a context (text). Shape only: `openFindings` opens it.
 */
export function notAnEnvelope(bytes: Buffer): string | null {
  const parsed = parseStrictEnvelope(bytes);
  return "why" in parsed ? parsed.why : null;
}

/**
 * Stores that open with each of `keys` and never write a file to do it (each reads the key
 * slots of `dir` once, for a key change cut short).
 */
function openersFor(keys: readonly Buffer[], dir: string): EncryptedStore[] {
  return keys.map((key) => new EncryptedStore({ dataDir: dir, key }));
}

/** Whether `unseal` succeeds with one of `openers` (the tag verified, the context bound). */
function opensWith(openers: readonly EncryptedStore[], text: string, context: string): boolean {
  return openers.some((opener) => {
    try {
      opener.unseal(text, context);
      return true;
    } catch {
      return false;
    }
  });
}

// ---------- readable files: their keys and the type of each value ----------

export type Shape =
  | { t: "lit"; v: string | number | boolean | null }
  | { t: "int"; min: number; max: number }
  | { t: "posint" }
  | { t: "bool" }
  | { t: "re"; re: RegExp; what: string }
  | { t: "b64"; bytes: number }
  | { t: "any"; of: readonly Shape[] }
  | { t: "obj"; fields: Readonly<Record<string, Shape>>; optional?: readonly string[] };

const lit = (v: string | number | boolean | null): Shape => ({ t: "lit", v });
const hex32: Shape = { t: "re", re: /^[0-9a-f]{32}$/, what: "32 hex digits" };
const b64 = (bytes: number): Shape => ({ t: "b64", bytes });
const oneOf = (values: readonly (string | number | boolean | null)[]): Shape => ({
  t: "any",
  of: values.map(lit),
});

function shapeProblems(value: unknown, shape: Shape, path: string): string[] {
  const shown = JSON.stringify(value)?.slice(0, 80) ?? String(value);
  switch (shape.t) {
    case "lit":
      return value === shape.v ? [] : [`${path}: is ${shown}, not ${JSON.stringify(shape.v)}`];
    case "int":
      return Number.isInteger(value) &&
        (value as number) >= shape.min &&
        (value as number) <= shape.max
        ? []
        : [`${path}: is ${shown}, not a whole number from ${shape.min} to ${shape.max}`];
    case "posint":
      return Number.isSafeInteger(value) && (value as number) > 0
        ? []
        : [`${path}: is ${shown}, not a positive whole number`];
    case "bool":
      return typeof value === "boolean" ? [] : [`${path}: is ${shown}, not true or false`];
    case "re":
      return typeof value === "string" && shape.re.test(value)
        ? []
        : [`${path}: is ${shown}, not ${shape.what}`];
    case "b64":
      return b64Bytes(value) === shape.bytes
        ? []
        : [`${path}: is ${shown}, not ${shape.bytes} bytes of base64`];
    case "any":
      return shape.of.some((inner) => shapeProblems(value, inner, path).length === 0)
        ? []
        : [`${path}: is ${shown}, which is free text or not one of the values allowed here`];
    case "obj": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return [`${path}: is ${shown}, not an object`];
      }
      const record = value as Record<string, unknown>;
      const problems: string[] = [];
      for (const key of Object.keys(record)) {
        // Own keys only: `constructor` or `__proto__` in a file is a key like any other.
        const inner = Object.hasOwn(shape.fields, key) ? shape.fields[key] : undefined;
        if (!inner) problems.push(`${path}.${key}: a key that is not allowed here`);
        else problems.push(...shapeProblems(record[key], inner, `${path}.${key}`));
      }
      for (const key of Object.keys(shape.fields)) {
        if (!Object.hasOwn(record, key) && !(shape.optional ?? []).includes(key)) {
          problems.push(`${path}.${key}: missing`);
        }
      }
      return problems;
    }
  }
}

/**
 * The codes `startup-state.json` may give as the reason Safe Mode was asked for
 * (`SafeModeReason` of src/core/safeMode.ts): the one way to ask for it is the tray's.
 */
export const STARTUP_REASON_CODES: readonly string[] = ["tray"];

/**
 * Closed fallback reason codes `gpu-backend-state.json` may record when opt-in WebGPU falls
 * back to WebGL2 (`WebGpuFallbackReason` of src/core/safeMode.ts): never free text or paths.
 */
export const WEBGPU_FALLBACK_REASON_CODES: readonly string[] = [
  "init-failed",
  "device-lost",
  "unsupported-adapter",
  "shader-compile-failed",
];

/** The KDF settings written beside a wrapped key (an older file has none). */
const KDF_PARAMS_SHAPE: Readonly<Record<"scrypt" | "hkdf", Shape>> = {
  scrypt: {
    t: "obj",
    fields: {
      N: { t: "posint" },
      r: { t: "int", min: 1, max: 32 },
      p: { t: "int", min: 1, max: 16 },
      keyLength: lit(32),
    },
  },
  hkdf: { t: "obj", fields: { hash: lit("sha256"), keyLength: lit(32) } },
};

const wrappedKeySlot = (kdf: "scrypt" | "hkdf", recovery: boolean): Shape => ({
  t: "obj",
  optional: ["kdfParams"],
  fields: {
    kdf: lit(kdf),
    kdfParams: KDF_PARAMS_SHAPE[kdf],
    salt: b64(32),
    iv: b64(12),
    tag: b64(16),
    // The 32-byte data key, wrapped: as long as what it wraps.
    ciphertext: b64(32),
    // Kept so an older version reads the file; never a time.
    createdAt: lit("-"),
    ...(recovery ? { acknowledged: { t: "bool" } as Shape } : {}),
  },
});

const KEY_SLOTS_SHAPE: Shape = {
  t: "obj",
  fields: {
    magic: lit("ASTRANAVI_KEY_SLOTS_V1"),
    version: lit(1),
    storeId: hex32,
    keyCheck: hex32,
    passphrase: wrappedKeySlot("scrypt", false),
    recovery: wrappedKeySlot("hkdf", true),
    resealPending: lit(true),
    // While a key change is unfinished: each data key wrapped by the other.
    keyChange: {
      t: "obj",
      fields: {
        next: wrappedKeySlot("hkdf", false),
        previous: wrappedKeySlot("hkdf", false),
        nextKeyCheck: hex32,
      },
    },
  },
  optional: ["keyCheck", "passphrase", "recovery", "resealPending", "keyChange"],
};

const RECOVERY_ENVELOPE_SHAPE: Shape = {
  t: "obj",
  fields: {
    magic: lit("ASTRANAVI_RECOVERY_ENVELOPE_V1"),
    version: lit(1),
    alg: lit("aes-256-gcm"),
    kdf: lit("scrypt"),
    kdfParams: KDF_PARAMS_SHAPE.scrypt,
    salt: b64(32),
    iv: b64(12),
    tag: b64(16),
    ciphertext: b64(32),
  },
  optional: ["kdfParams"],
};

const STARTUP_STATE_SHAPE: Shape = {
  t: "obj",
  fields: {
    // Counted up to MAX_COUNTED_CRASHES of src/core/safeMode.ts, never past it.
    consecutiveCrashes: { t: "int", min: 0, max: 1000 },
    safeMode: { t: "bool" },
    manualReason: oneOf([null, ...STARTUP_REASON_CODES]),
  },
};

const GPU_BACKEND_STATE_SHAPE: Shape = {
  t: "obj",
  fields: {
    backend: oneOf(["webgl2", "webgpu"]),
    webgpuDisabled: { t: "bool" },
    fallbackReason: oneOf([null, ...WEBGPU_FALLBACK_REASON_CODES]),
    failureCount: { t: "int", min: 0, max: 1000 },
  },
};

const KEY_UPGRADE_LOCK_SHAPE: Shape = {
  t: "obj",
  fields: { pid: { t: "posint" }, token: hex32 },
};

const CAPTURE_OWNER_SHAPE: Shape = { t: "obj", fields: { pid: { t: "posint" } } };

function setAsideNoteShape(name: string): Shape {
  return {
    t: "obj",
    fields: {
      setAside: lit(true),
      name: lit(name),
      keptAs: {
        t: "re",
        re: new RegExp(`^${escapeRegExp(name)}\\.unopened-[0-9a-f]{16}$`),
        what: `"${name}.unopened-" and 16 hex digits`,
      },
    },
  };
}

/** What is wrong with the readable file `bytes` for `shape`: not JSON, or each key or value that does not fit. */
export function readableProblems(bytes: Buffer, shape: Shape): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    return ["is not JSON"];
  }
  return shapeProblems(parsed, shape, "");
}

// ---------- the closed list ----------

type Kind =
  | "folder"
  | "public-folder"
  | "binary-adapter"
  | "sealed"
  | "sealed-or-note"
  | "snapshot-manifest"
  | "snapshot-piece"
  | "pre-restore-copy"
  | "pre-restore-under-data-key"
  | "pre-restore-left"
  | "database"
  | "aux-database"
  | "wal"
  | "shm"
  | "socket"
  | "readable"
  | "planted";

export interface Expected {
  /** The name or pattern, as a path relative to the data folder. */
  match: RegExp;
  kind: Kind;
  /** What it is, and why it may be there. */
  reason: string;
  shape?: Shape;
  /** Written through a temporary file beside it (`<name>.<16 hex>.tmp`), checked as it. */
  viaTemp?: true;
}

/** Where "Start fresh" moves data that would not unlock, keeping each name; or nowhere. */
const ASIDE = String.raw`(?:quarantined-locked\/q-[0-9a-f]{16}\/)?`;

/** Her files sealed whole under her data key, each under its own name: `<name>.enc`. */
export const SEALED_FILES: readonly (readonly [string, string])[] = [
  ["config", "her settings"],
  ["exclusions", "what the user told her never to look at or keep"],
  ["memory", "her notes, kept beside her.db"],
  ["memory-os", "her 6-tier MIRIX-2.0 / A-MEM / Graphiti encrypted local Memory OS"],
  ["erasure-receipts", "her signed cryptographic erasure cascade receipts and tombstones"],
  [
    "visual-episodic-thumbs",
    "her opt-in AES-256-GCM rolling encrypted visual episodic thumbnail ring-buffer",
  ],
  ["companion-state", "her local-only affective continuity state (mood, energy, trust tier, and rapport)"],
  ["commitments", "her durable commitment and build-watch ledger"],
  ["daily-rituals", "her opt-in daily rituals, celebrated milestones, and local-only shared scrapbook"],
  ["open-loops", "her local-only soft owner open loops"],
  ["stories", "the shared stories he saved: what was hard and what fixed it, in his words"],
  ["cloud-profile-card", "her opt-in default-off manual static Cloud Profile Card"],
  ["lessons", "her practice lessons, which only her own functions write"],
  [
    "community-publisher-keys",
    "her PC-only sealed WASM-only community publisher keyring and dev-unsigned WASM pins",
  ],
  ["proactive-rules", "her conversationally tuned proactive notification rules"],
  [
    "project-watch-ledger",
    "her inspectable watched projects, per-target build state, and verified alert retirement ledger",
  ],
  [
    "project-knowledge-graph",
    "her bi-temporal owner_projects knowledge graph, RepoGraph AST symbol cache, resolution episodes, and per-skill L0-L3 mastery state",
  ],
  ["update-floor", "her monotonic TUF anti-rollback update floor"],
  ["updater-state", "her signed updater channel, staged update, quarantine, and boot-health rollback state"],
  ["crash-health", "her local opt-in sanitized crash ledger and session crash-free health counters"],
  ["interruption-log", "her local PII-scrubbed owner proactive interruption and reaction telemetry log"],
  ["portal-tokens", "her encrypted Wayland xdg-desktop-portal restore_tokens keyed by compositor and session"],
  ["wasm-registry-floor", "her monotonic TUF anti-rollback WASM registry version floor"],
  [
    "wasm-capability-lockfile",
    "her MCP03 per-plugin WASM capability-diff lockfile blocking silent privilege escalation",
  ],
  ["conversation", "the conversation so far"],
  ["conversations", "the archive of turns where no database is used"],
  ["journal", "turns not yet written up"],
  ["forget-later", "a \"forget that last message\" a busy file held up, for her next start"],
  ["held-for-later", "what she holds back to tell him later, kept across a restart"],
  ["agenda", "the user's agenda"],
  ["reminders", "the user's reminders"],
  ["routines", "the routines she noticed"],
  ["missions", "her missions"],
  ["mission-lease", "her fenced multi-PC mission executor leases and idempotent outbox ledger"],
  ["missions.json.bad", "an older version's missions file that did not read, kept sealed"],
  ["mission-inbox", "her unified Mission Inbox state"],
  ["voice-timers", "her active fast-voice countdown timers"],
  ["offline-outbox", "what waits to be sent once she is online"],
  ["compiled-skills", "skills she compiled from what she did"],
  ["listener-clients", "the programs allowed to listen to her"],
  ["station-tls", "the Station's certificate and its key"],
  ["station-devices", "the phones paired with the Station"],
  ["station-account", "the Station sign-in"],
  ["a2a-identity", "her key for talking with other agents"],
  ["a2a-peers", "the agents she trusts"],
  ["a2a-nonces", "messages from them already seen"],
  ["search-count", "how many web searches were used this month"],
  ["workflows-signing-key", "the key exported workflows are signed with"],
  ["sdft-epochs", "her local-only signed overnight SDFT QLoRA epoch registry"],
  ["sdft-signing-key", "her local-only Ed25519 key for signing overnight SDFT QLoRA epochs"],
  [
    "dreaming3-compartments",
    "her opt-in Dreaming 3.0 compartmentalized skills/style source records and SMF/LoRA epoch metadata",
  ],
  [
    "matter-fabric",
    "her local-only Matter 1.4 smart-home commissioned device registry, capability scopes, and opt-in experimental camera flag",
  ],
  [
    "matter-fabric-kv",
    "her encrypted @matter/main fabric operational credentials, CASE keys, and commissioned peer storage across restarts",
  ],
  [
    "household-member-vaults",
    "her cryptographically isolated per-member HKDF household memory partitions, room privacy rules, and tamper-evident wipe receipts",
  ],
  [
    "hardware-presence-auth",
    "her WebAuthn L3 hardware authenticators, fail-closed hardware-lock policy, and presence audit log",
  ],
  [
    "concierge-sdjwt-vault",
    "her encrypted IETF RFC 9901 SD-JWT selective-disclosure credential vault and holder binding keys",
  ],
  [
    "spatial-object-memory",
    "her opt-in local-only encrypted 3D semantic object-memory SQLite store (zero raw video retention)",
  ],
  [
    "rwkv-state-snapshots",
    "her opt-in encrypted RWKV-7 O(1) recurrent-state snapshots (zero plaintext state bytes on disk)",
  ],
  [
    "cluster-failover",
    "her machine-local encrypted SQLite home-cluster turn/tool failover checkpoints and per-node circuit-breaker history",
  ],
  [
    "a2a-fleet",
    "her enrolled A2A personal fleet peers, sticky revocations, local identity, and mission DAG state",
  ],
  [
    "durable-htn-missions",
    "her machine-local encrypted SQLite-WAL multi-hour durable HTN mission DAGs, Ed25519 signed envelopes, idempotency keys, and side-effect ledger",
  ],
  [
    "usage-health-pacing",
    "her local-only encrypted SQLite nocturnal usage-health pacing, social-bridge nudge, and epistemic-honesty guard audit store (0 outbound bytes, 0 raw message text)",
  ],
  [
    "vharness-audit",
    "her machine-local encrypted Verus astra-vharness-kernel TAP proof-ticket and cancel-barrier audit ledger",
  ],
  [
    "project-lora-adapters",
    "her local-only encrypted per-project deletable .lora adapter manifest registry and shred audit log",
  ],
  [
    "skill-dgm-archive",
    "her local-only encrypted Skill-Only Darwinian Evolution archive, ratified procedural skills, and Node-114 quarantine log",
  ],
  [
    "causal-ground",
    "her local-only encrypted SQLite Shared-Ground ledger, empirical CausalCompose tool-effect graph, Selective CMI audit log, and anti-deskilling Agency telemetry (0 outbound bytes)",
  ],
  [
    "sel4-edge-supervisor",
    "her machine-local encrypted seL4 Microkit Rust edge safety supervisor policy-halt latch and rejection audit ledger",
  ],
  [
    "fast-weight-shadow",
    "her local-only encrypted IFC-isolated Titans/TTT-E2E fast-weight base state snapshot and poison-rollback audit ledger",
  ],
  [
    "room-digital-twin",
    "her opt-in local-only encrypted Clio + SpatialLM-Qwen-0.5B 3D Room Digital Twin SQLite scene graph (zero raw video retention)",
  ],
  [
    "robotics-safety",
    "her machine-local encrypted robotics safety workspace keep-out bounds, E-stop/tamper latch, SmolVLA loopback config, and adversarial OSCBF intervention ledger",
  ],
  ["skill-evolution-ledger", "her local-only Ed25519-signed evolved skill generation ledger"],
  ["skill-evolution-signing-key", "her local-only Ed25519 key for signing evolved skill generations"],
  ["durable-execution", "her durable job queue and workflow execution checkpoints"],
  ["worker-copies", "which git settings a project had before a worker got its copy of it"],
  ["sync-identity", "this device's sync identity"],
  ["content-key", "the key of her keyed digests"],
  [
    "content-key-upgrade",
    'that an older version\'s plain chains may still be keyed: written before the content key, removed once they are (`{"v":1}`)',
  ],
  ["snapshot-key", "the key of the undo copies and of the copies a restore keeps"],
  [
    "snapshot-upgrade",
    "which plain undo copies an older version left in `snapshots/`, the only ones ever sealed: noted once, before the snapshot key, and made smaller as they are",
  ],
  ["model-key", "the key of the character model the user imported"],
  ["traces", "the record of each reply, when the user asked for it to be kept"],
  ["training-pairs", "preference pairs set aside from corrected replies"],
  ["training-sft", "examples set aside from replies"],
  ["repairs", "the record of each repair she tried"],
  ["skill-provenance", "which skills were imported from another assistant, and from which"],
  [
    "whitebox-probes",
    "calibrated quantized white-box probe profiles and Turn X-Ray advisory escalation audit trail",
  ],
  [
    "sealed-since",
    "which plain files an older version left when her data was first sealed, each by a digest: the only plain files ever read as hers",
  ],
];

export const SEALED_NAME_PATTERNS: readonly (readonly [string, string])[] = [
  [String.raw`workflow-[0-9a-f]{16}`, "a recorded workflow, named by a keyed digest"],
  [String.raw`fleet-[0-9a-f]{16}`, "a machine's keys, named by a keyed digest"],
  [
    String.raw`(?:traces|training-pairs|training-sft|repairs)-0\d{9}`,
    "a closed segment of one of those logs, numbered from 1 in the order closed",
  ],
  [
    String.raw`pre-migration\.(?:memory|conversations|actions|her-db)\.[0-9a-f]{16}`,
    "an older version's file, kept sealed before it was brought forward; the name is random",
  ],
  [
    String.raw`mission-artifact\.m-[0-9a-f]{6}\.step-\d+-try-\d+\.txt`,
    "what a mission step printed, named by the mission's random id and the step's number",
  ],
  [
    String.raw`wasm-plugin-kv\.[0-9a-f]{32}`,
    "sealed per-plugin WASM KV storage, named by a keyed SHA-256 digest of plugin id",
  ],
];

/** A sealed file's own name (no folder), as the closed list allows it. */
export const SEALED_NAME = new RegExp(
  `^(?:${[
    ...SEALED_FILES.map(([name]) => escapeRegExp(name)),
    ...SEALED_NAME_PATTERNS.map(([pattern]) => pattern),
    "mcp-tools\\.lock",
    "config-rejected",
  ].join("|")})\\.enc$`,
);

/**
 * Every file and folder name that may be under the data folder, each with what it is. The
 * test fails on anything else. Patterns admit random hex, numbers, and the names of her own
 * files: never a name a user or another program chose.
 *
 * Not on it, on purpose: the character model the user imports (`model.astranavi`, or
 * `model.aichan` of an older version) and the readable `model.key` an older version kept for
 * it. The bundle is sealed in a format of its own under a key bound to this computer, no test
 * can make one without a model of the user's, and the audit does not open it: on the list it
 * would be allowed unproven. A data folder holding one fails this test, as it should until
 * the audit opens it.
 */
export const DATA_DIR_LAYOUT: readonly Expected[] = [
  // Folders.
  {
    match: /^quarantined-locked$/,
    kind: "folder",
    reason: '"Start fresh": what would not unlock, moved aside, in folders of random names.',
  },
  {
    match: /^quarantined-locked\/q-[0-9a-f]{16}$/,
    kind: "folder",
    reason: "One start-fresh: what was set aside then; the name is random.",
  },
  {
    match: new RegExp(String.raw`^${ASIDE}snapshots$`),
    kind: "folder",
    reason: "The undo copies of the user's files, sealed under the snapshot key.",
  },
  {
    match: new RegExp(String.raw`^${ASIDE}snapshots\/s-[0-9a-f]{32}$`),
    kind: "folder",
    reason: "One undo copy, named by a keyed digest of its id.",
  },
  {
    match: new RegExp(String.raw`^${ASIDE}snapshots\/s-[0-9a-f]{32}\/files(?:\/d\d+)?$`),
    kind: "folder",
    reason: "The pieces of one undo copy, by number (`d<n>` for a copied folder).",
  },
  {
    match: new RegExp(String.raw`^${ASIDE}pre-restore-backups$`),
    kind: "folder",
    reason: "The copies a profile restore keeps of what it replaced, sealed.",
  },
  {
    match: new RegExp(String.raw`^${ASIDE}pre-restore-backups\/r-[0-9a-f]{32}$`),
    kind: "folder",
    reason: "One restore's copies; the name is random.",
  },
  {
    match: /^config-rejected-unopened$/,
    kind: "folder",
    reason: "A list of refused settings files that no longer opened, moved here, not written over.",
  },
  {
    match: /^(?:models|voice-env|bin)$/,
    kind: "public-folder",
    reason:
      "Downloaded public models and helper programs (the same bytes for everyone). The tests " +
      "download nothing, so after them each must be absent or empty.",
  },
  {
    match: new RegExp(String.raw`^${ASIDE}sdft-adapters$`),
    kind: "folder",
    reason:
      "Permanent local-only binary GGUF LoRA weights promoted by opt-in overnight SDFT (zero plaintext JSON or keys).",
  },
  {
    match: new RegExp(String.raw`^${ASIDE}sdft-adapters\/[A-Za-z0-9._-]+\.gguf$`),
    kind: "binary-adapter",
    viaTemp: true,
    reason:
      "Promoted local-only SDFT LoRA binary GGUF adapter weights (0600, SHA-256 and Ed25519 manifest bound in sdft-epochs.enc).",
  },
  {
    match: new RegExp(String.raw`^${ASIDE}dreaming3-adapters$`),
    kind: "folder",
    reason:
      "Disposable local-only binary SMF/LoRA compartment adapter cache for opt-in Dreaming 3.0 (zero plaintext JSON or keys).",
  },
  {
    match: new RegExp(String.raw`^${ASIDE}dreaming3-adapters\/d3-[0-9a-f]{16}-e\d+\.(?:smf|gguf)$`),
    kind: "binary-adapter",
    viaTemp: true,
    reason:
      "Disposable opt-in Dreaming 3.0 binary SMF/LoRA compartment weights (0600, SHA-256 bound in dreaming3-compartments.enc, zero-overwritten on erasure).",
  },
  {
    match: new RegExp(String.raw`^${ASIDE}project-lora-adapters$`),
    kind: "folder",
    reason:
      "Disposable local-only per-project binary .lora adapter cache (0600, hashed filenames, zero plaintext JSON or PII).",
  },
  {
    match: new RegExp(String.raw`^${ASIDE}project-lora-adapters\/plora-[0-9a-f]{16}-e\d+\.lora$`),
    kind: "binary-adapter",
    viaTemp: true,
    reason:
      "Deletable per-project binary GGUF .lora adapter weights (0600, SHA-256 and baseModelSha256 manifest bound in project-lora-adapters.enc, random+zero shredded on forget).",
  },
  // her.db.
  {
    match: new RegExp(String.raw`^${ASIDE}her\.db$`),
    kind: "database",
    reason:
      "The SQLite database: it cannot be one envelope and still be queried. Every table, FTS5 " +
      "index and column is audited, and every sealed value in it opened.",
  },
  {
    match: new RegExp(String.raw`^${ASIDE}her\.db-wal$`),
    kind: "wal",
    reason: "SQLite's write-ahead log: pages of her.db not yet written back into it.",
  },
  {
    match: new RegExp(String.raw`^${ASIDE}her\.db-shm$`),
    kind: "shm",
    reason: "SQLite's index of the write-ahead log: page numbers, nothing of a row.",
  },
  // Phase v7.1 encrypted auxiliary SQLite stores (procedural-skills.db & visual-episodic.db).
  {
    match: new RegExp(String.raw`^${ASIDE}procedural-skills\.db$`),
    kind: "aux-database",
    reason:
      "Her encrypted Memp dual-granularity procedural skill SQLite database (sealed payloads, sealed vectors, keyed digests, PRAGMA secure_delete = ON).",
  },
  {
    match: new RegExp(String.raw`^${ASIDE}procedural-skills\.db-wal$`),
    kind: "wal",
    reason: "SQLite write-ahead log for her encrypted procedural-skills.db database.",
  },
  {
    match: new RegExp(String.raw`^${ASIDE}procedural-skills\.db-shm$`),
    kind: "shm",
    reason: "SQLite WAL shared-memory index for her encrypted procedural-skills.db database.",
  },
  {
    match: new RegExp(String.raw`^${ASIDE}visual-episodic\.db$`),
    kind: "aux-database",
    reason:
      "Her opt-in local-only encrypted visual episodic SQLite database (sealed under visual_episodic HKDF compartment key, zero raw screenshots).",
  },
  {
    match: new RegExp(String.raw`^${ASIDE}visual-episodic\.db-wal$`),
    kind: "wal",
    reason: "SQLite write-ahead log for her opt-in encrypted visual-episodic.db database.",
  },
  {
    match: new RegExp(String.raw`^${ASIDE}visual-episodic\.db-shm$`),
    kind: "shm",
    reason: "SQLite WAL shared-memory index for her opt-in encrypted visual-episodic.db database.",
  },
  // Readable by necessity.
  {
    match: /^daemon\.sock$/,
    kind: "socket",
    reason: "The local socket her own programs reach her through. A socket has no content on disk.",
  },
  {
    match: /^daemon\.audio\.sock$/,
    kind: "socket",
    reason:
      "The local binary audio socket her desktop voice plane streams PCM frames over. A socket has no content on disk.",
  },
  {
    match: /^key-upgrade\.lock$/,
    kind: "readable",
    shape: KEY_UPGRADE_LOCK_SHAPE,
    reason:
      "Held while her key is changed, so two programs cannot both do it: a process number and a random token.",
  },
  {
    match: /^skill-provenance\.lock$/,
    kind: "readable",
    // The same lock helper as key-upgrade.lock, so the same two fields.
    shape: KEY_UPGRADE_LOCK_SHAPE,
    reason:
      "Held while the record of imported skills is read and written back, so two of her programs adding at once lose nothing: a process number and a random token. Removed after each write.",
  },
  {
    match: new RegExp(String.raw`^${ASIDE}snapshots\/\.sealing\.lock$`),
    kind: "readable",
    shape: KEY_UPGRADE_LOCK_SHAPE,
    reason:
      "Held while one program seals the plain undo copies an older version left, so two cannot " +
      "both do it: a process number and a random token. Removed when it is done; left only by a " +
      "crash, and taken over by the next start.",
  },
  {
    match: new RegExp(String.raw`^${ASIDE}snapshots\/s-[0-9a-f]{32}\/\.capturing$`),
    kind: "readable",
    shape: CAPTURE_OWNER_SHAPE,
    reason:
      "In an undo copy's folder while it is being made, so another program letting old copies " +
      "go does not take it for one a crash left: a process number. Removed once its record is " +
      "in; left only by a crash, and cleared with the folder once it is plainly abandoned.",
  },
  {
    match: /^startup-state\.json$/,
    kind: "readable",
    shape: STARTUP_STATE_SHAPE,
    viaTemp: true,
    reason:
      "What stops a start that keeps crashing, read before her key is: a count, a yes or no, a code.",
  },
  {
    match: /^gpu-backend-state\.json$/,
    kind: "readable",
    shape: GPU_BACKEND_STATE_SHAPE,
    viaTemp: true,
    reason:
      "Durable opt-in WebGPU -> WebGL2 fallback latch, read before her key is: backend enum, boolean, closed reason code, count.",
  },
  {
    match: new RegExp(String.raw`^${ASIDE}key-slots\.json$`),
    kind: "readable",
    shape: KEY_SLOTS_SHAPE,
    viaTemp: true,
    reason:
      "Her data key, wrapped, read before anything can be unsealed: ciphertext, nonces, a random id.",
  },
  {
    match: new RegExp(String.raw`^${ASIDE}recovery-envelope\.json$`),
    kind: "readable",
    shape: RECOVERY_ENVELOPE_SHAPE,
    viaTemp: true,
    reason: "Her data key wrapped by a recovery passphrase: ciphertext and KDF parameters.",
  },
  // Sealed.
  ...SEALED_FILES.map(([name, what]): Expected => ({
    match: new RegExp(`^${ASIDE}${escapeRegExp(name)}\\.enc$`),
    kind: "sealed",
    viaTemp: true,
    reason: `Sealed whole under her data key, under its own name: ${what}.`,
  })),
  ...SEALED_NAME_PATTERNS.map(([pattern, what]): Expected => ({
    match: new RegExp(`^${ASIDE}${pattern}\\.enc$`),
    kind: "sealed",
    viaTemp: true,
    reason: `Sealed whole under her data key, under its own name: ${what}.`,
  })),
  {
    match: new RegExp(String.raw`^${ASIDE}(?:mcp-tools\.lock|config-rejected)\.enc$`),
    kind: "sealed-or-note",
    viaTemp: true,
    reason:
      "Sealed under her data key (the MCP tool pins; the settings files she refused). After a " +
      "key change found one damaged, a note stands in its place: which file and what it is kept as.",
  },
  {
    match: new RegExp(String.raw`^${ASIDE}snapshots\/s-[0-9a-f]{32}\/manifest\.enc$`),
    kind: "snapshot-manifest",
    viaTemp: true,
    reason: "The sealed record of one undo copy (which files, when, why), under the snapshot key.",
  },
  {
    match: new RegExp(
      String.raw`^${ASIDE}snapshots\/s-[0-9a-f]{32}\/files\/(?:t\d+|d\d+\/f\d+)\.p\d+$`,
    ),
    kind: "snapshot-piece",
    viaTemp: true,
    reason: "A sealed piece of an undo copy, named by numbers only, under the snapshot key.",
  },
  {
    match: new RegExp(String.raw`^${ASIDE}pre-restore-backups\/r-[0-9a-f]{32}\/[^/]+\.copy\.enc$`),
    kind: "pre-restore-copy",
    viaTemp: true,
    reason:
      "A restore's sealed copy of one of her files (named after it), under a key made from the snapshot key.",
  },
  {
    match: new RegExp(
      String.raw`^${ASIDE}pre-restore-backups\/r-[0-9a-f]{32}\/[^/]+\.enc\.under-data-key$`,
    ),
    kind: "pre-restore-under-data-key",
    reason:
      "A sealed file of hers too large for a restore to copy, moved as it was (under her data " +
      "key, its own name its context) until the next start makes it a copy like the others.",
  },
  {
    match: new RegExp(String.raw`^${ASIDE}pre-restore-backups\/forget-in-copies\.enc$`),
    kind: "pre-restore-left",
    viaTemp: true,
    reason:
      "Which forgotten notes still have to go from a restore's copies (ids and digests), under " +
      "the key of those copies; deleted as soon as they are out.",
  },
  {
    match: new RegExp(
      String.raw`^${ASIDE}pre-restore-backups\/restore-in-progress\.json$`,
    ),
    kind: "readable",
    viaTemp: true,
    reason:
      "The temporary recovery journal written before a profile restore replaces files, deleted as soon as the restore commits.",
  },
  // Kept aside as found.
  {
    match: new RegExp(String.raw`^${ASIDE}[^/]+\.unopened-[0-9a-f]{16}$`),
    kind: "planted",
    reason:
      "A sealed file of hers that did not open, kept under a random name instead of being " +
      "written over. The tests make these themselves: the bytes must be ones the test planted.",
  },
  {
    match: /^config-rejected-unopened\/config-rejected\.enc\.[0-9a-f]{16}$/,
    kind: "planted",
    reason:
      "A list of refused settings files that did not open, kept under a random name. The bytes " +
      "must be ones the test planted.",
  },
];

/** `<name>.<16 hex>.tmp` (her atomic writers) or `startup-state.json.<pid>.<uuid>.tmp`. */
function tempTargetOf(rel: string): string | null {
  const atomic = /^(.+)\.[0-9a-f]{16}\.tmp$/.exec(rel);
  if (atomic?.[1]) return atomic[1];
  const startup =
    /^(startup-state\.json)\.\d+\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/.exec(
      rel,
    );
  return startup?.[1] ?? null;
}

// ---------- judging one file ----------

export type FindingRule =
  | "unexpected-entry"
  | "empty-folder"
  | "public-folder"
  | "not-regular"
  | "open-to-others"
  | "not-sealed"
  | "does-not-open"
  | "context"
  | "readable-field"
  | "not-planted"
  | "canary"
  | "canary-in-name"
  | "clock-time"
  | "clock-time-in-name"
  | "database"
  /** The audit itself failed on this file: nothing about it is proven. */
  | "audit-error";

export interface Finding {
  /** The path relative to the data folder (a folder's without a trailing slash). */
  rel: string;
  rule: FindingRule;
  detail: string;
}

export function describeFinding(finding: Finding): string {
  return `${finding.rule} ${finding.rel}: ${finding.detail}`;
}

export interface AuditOptions {
  /** Every data key the test made or was given: each sealed file must open with one of them. */
  dataKeys: readonly Buffer[];
  /** Canaries: found in any byte or any name, they fail. */
  needles?: readonly Needle[];
  /** Bytes the test itself put in files that are kept aside as not opening. */
  planted?: readonly Buffer[];
  /** Sealed files the test itself made through her code under a name of its own (exact names). */
  testOwnSealed?: readonly string[];
  /** Epoch seconds near the run; defaults to `RUN_WINDOW_SECONDS`. */
  window?: { from: number; to: number };
}

function isSealedName(name: string, options: AuditOptions): boolean {
  return SEALED_NAME.test(name) || (options.testOwnSealed ?? []).includes(name);
}

/** The entry of the closed list `rel` falls under, if any. */
export function expectedFor(rel: string, options: AuditOptions): Expected | null {
  const aside = /^quarantined-locked\/q-[0-9a-f]{16}\/(.+)$/.exec(rel);
  const local = aside?.[1] ?? rel;
  if (!local.includes("/") && (options.testOwnSealed ?? []).includes(local)) {
    return {
      match: /^/,
      kind: "sealed",
      viaTemp: true,
      reason: "a sealed file the test made itself",
    };
  }
  const entry = DATA_DIR_LAYOUT.find((candidate) => candidate.match.test(rel)) ?? null;
  if (entry?.kind === "planted" && /\.unopened-[0-9a-f]{16}$/.test(rel)) {
    // Only a file of hers is kept aside like this: the rest of the name must be one.
    const stem = basename(rel).replace(/\.unopened-[0-9a-f]{16}$/, "");
    if (!isSealedName(stem, options)) return null;
  }
  if (entry?.kind === "pre-restore-under-data-key") {
    // Only one of her sealed files is moved so: the rest of the name must be one.
    if (!isSealedName(basename(rel).replace(/\.under-data-key$/, ""), options)) return null;
  }
  if (entry?.kind === "pre-restore-copy") {
    const copied = basename(rel).replace(/\.copy\.enc$/, "");
    const top = DATA_DIR_LAYOUT.find((candidate) => candidate.match.test(copied));
    const ofHers =
      isSealedName(copied, options) ||
      (top !== undefined &&
        ["database", "readable"].includes(top.kind) &&
        copied !== "key-upgrade.lock");
    if (!ofHers) return null;
  }
  return entry;
}

/** The folder a `snapshots/` or `pre-restore-backups/` path is in, and the part after it. */
function containerOf(rel: string): string {
  const aside = /^(quarantined-locked\/q-[0-9a-f]{16})\//.exec(rel);
  return aside?.[1] ?? "";
}

/** The opener of the undo copies kept beside `snapshot-key.enc` in `folder`, without making a key. */
function vaultIn(dataDir: string, folder: string, key: Buffer): SnapshotVault | null {
  const keyFolder = join(dataDir, folder);
  if (!existsSync(join(keyFolder, "snapshot-key.enc"))) return null;
  // The vault makes a key when there is none: the store it is given cannot write, so the
  // audit never makes one, even when the key is moved away between the look and the open.
  const store = new EncryptedStore({ dataDir: keyFolder, key });
  const readOnly = new Proxy(store, {
    get: (target, property) => {
      if (property === "writeEncryptedSync" || property === "writeEncrypted") {
        return () => {
          throw new Error("The audit writes nothing.");
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? (value as AnyFn).bind(target) : value;
    },
  });
  try {
    return new SnapshotVault(readOnly, join(keyFolder, "snapshots"));
  } catch {
    return null;
  }
}

/**
 * Whether these bytes open under the snapshot key kept beside `snapshot-key.enc` (in the data
 * folder, or in the start-fresh folder it was moved to), through the vault's own sealer: the
 * tag verified, the context bound. The bytes are opened as given, so a piece is judged the
 * moment it is written, before the manifest or the pieces after it exist.
 */
function snapshotOpens(
  dataDir: string,
  rel: string,
  text: string,
  context: string,
  keys: readonly Buffer[],
): boolean {
  const folder = containerOf(rel);
  return keys.some((key) => {
    const vault = vaultIn(dataDir, folder, key);
    if (!vault) return false;
    const { sealer } = vault as unknown as { sealer: EncryptedStore };
    return attempt(() => sealer.unseal(text, context));
  });
}

/** The context a file sealed at `rel` must carry: exactly this, derived from where it is. */
function expectedContext(rel: string, kind: Kind): string {
  if (kind === "snapshot-manifest" || kind === "snapshot-piece") {
    const parts =
      /snapshots\/(s-[0-9a-f]{32})\/(?:manifest\.enc|(files\/(?:t\d+|d\d+\/f\d+))\.p(\d+))$/.exec(
        rel,
      );
    if (!parts?.[1]) return "";
    return kind === "snapshot-manifest"
      ? `snapshot:${parts[1]}:manifest`
      : `snapshot:${parts[1]}:${parts[2] ?? ""}:${parts[3] ?? ""}`;
  }
  if (kind === "pre-restore-copy") {
    const parts = /pre-restore-backups\/(r-[0-9a-f]{32})\/([^/]+)\.copy\.enc$/.exec(rel);
    return parts ? `pre-restore:${parts[1] ?? ""}:${parts[2] ?? ""}` : "";
  }
  if (kind === "pre-restore-under-data-key") return basename(rel).replace(/\.under-data-key$/, "");
  return basename(rel);
}

/**
 * The context shapes a sealed file may carry, and nothing else (`expectedContext` gives the
 * exact one for each path): its own name; `snapshot:s-<32 hex>:manifest`;
 * `snapshot:s-<32 hex>:files/t<n>:<i>` or `files/d<n>/f<m>:<i>`;
 * `pre-restore:r-<32 hex>:<one of her file names>`.
 */
export const FILE_CONTEXT_SHAPES: readonly RegExp[] = [
  /^[a-z0-9.-]+\.enc$/,
  /^snapshot:s-[0-9a-f]{32}:manifest$/,
  /^snapshot:s-[0-9a-f]{32}:files\/(?:t\d+|d\d+\/f\d+):\d+$/,
  /^pre-restore:r-[0-9a-f]{32}:[a-z0-9.-]+$/,
];

/** The same findings, reported at `rel` (a temporary file judged as what it becomes). */
const asAt = (rel: string, found: readonly Finding[]): Finding[] =>
  found.map((finding) => ({ ...finding, rel }));

/** What is wrong with a sealed file's bytes at `rel`: its shape, its context, whether it opens. */
async function sealedFindings(
  dataDir: string,
  rel: string,
  kind: Kind,
  bytes: Buffer,
  options: AuditOptions,
): Promise<Finding[]> {
  const parsed = parseStrictEnvelope(bytes);
  if ("why" in parsed) return [{ rel, rule: "not-sealed", detail: parsed.why }];
  const wanted = expectedContext(rel, kind);
  const { context } = parsed.envelope;
  if (context !== undefined && context !== "" && context !== wanted) {
    return [
      {
        rel,
        rule: "context",
        detail: `its readable context is ${JSON.stringify(context.slice(0, 80))}, not ${JSON.stringify(wanted)}`,
      },
    ];
  }
  if (!FILE_CONTEXT_SHAPES.some((shape) => shape.test(wanted))) {
    return [{ rel, rule: "context", detail: `${JSON.stringify(wanted)} is not a context shape` }];
  }
  let opens: boolean;
  if (kind === "snapshot-manifest" || kind === "snapshot-piece") {
    opens = snapshotOpens(dataDir, rel, parsed.envelope.text, wanted, options.dataKeys);
  } else if (kind === "pre-restore-copy" || kind === "pre-restore-left") {
    const folder = containerOf(rel);
    const root = join(dataDir, folder, "pre-restore-backups");
    opens = options.dataKeys.some((key) => {
      try {
        const store = new EncryptedStore({ dataDir: join(dataDir, folder), key });
        localCopySealer(store, "pre-restore-backups", root, false).unseal(
          parsed.envelope.text,
          wanted,
        );
        return true;
      } catch {
        return false;
      }
    });
  } else {
    opens = opensWith(openersFor(options.dataKeys, dataDir), parsed.envelope.text, wanted);
  }
  return opens
    ? []
    : [{ rel, rule: "does-not-open", detail: `does not open with the test's keys as ${wanted}` }];
}

const SQLITE_HEADER = Buffer.from("SQLite format 3\u0000", "latin1");

/**
 * What is wrong with the file `rel` holding `bytes`, whatever it is: its name, its content
 * against its entry of the closed list, canaries, clock times. A temporary file
 * (`<name>.<16 hex>.tmp`) is judged as the file it becomes, and reported under its own name.
 */
export async function judgeFile(
  dataDir: string,
  rel: string,
  bytes: Buffer,
  options: AuditOptions,
): Promise<Finding[]> {
  const findings: Finding[] = [...judgeName(rel, options)];
  const temp = tempTargetOf(rel);
  const target = temp ?? rel;
  const entry = expectedFor(target, options);
  let readable = true;
  if (!entry || (temp !== null && entry.viaTemp !== true)) {
    findings.push({
      rel,
      rule: "unexpected-entry",
      detail: "no entry of the closed list names it",
    });
  } else {
    switch (entry.kind) {
      case "folder":
      case "public-folder":
      case "socket":
        findings.push({ rel, rule: "not-regular", detail: `a file where a ${entry.kind} belongs` });
        break;
      case "binary-adapter": {
        readable = false;
        const head = bytes.subarray(0, 64).toString("utf8").trimStart();
        if (
          bytes.length === 0 ||
          head.startsWith("{") ||
          head.startsWith("[") ||
          head.startsWith("-----BEGIN")
        ) {
          findings.push({
            rel,
            rule: "readable-field",
            detail: "SDFT adapter file must hold non-empty binary weights, never plaintext JSON or PEM keys",
          });
        }
        break;
      }
      case "sealed":
      case "snapshot-manifest":
      case "snapshot-piece":
      case "pre-restore-copy":
      case "pre-restore-under-data-key":
      case "pre-restore-left":
        readable = false;
        findings.push(
          ...asAt(rel, await sealedFindings(dataDir, target, entry.kind, bytes, options)),
        );
        break;
      case "sealed-or-note":
        if (notAnEnvelope(bytes) === null) {
          readable = false;
          findings.push(
            ...asAt(rel, await sealedFindings(dataDir, target, "sealed", bytes, options)),
          );
        } else {
          for (const problem of readableProblems(bytes, setAsideNoteShape(basename(target)))) {
            findings.push({ rel, rule: "readable-field", detail: problem });
          }
        }
        break;
      case "readable":
        for (const problem of readableProblems(bytes, entry.shape ?? { t: "lit", v: null })) {
          findings.push({ rel, rule: "readable-field", detail: problem });
        }
        break;
      case "database":
      case "aux-database":
        if (bytes.length > 0 && !bytes.subarray(0, 16).equals(SQLITE_HEADER)) {
          findings.push({ rel, rule: "database", detail: "is not an SQLite database" });
        }
        break;
      case "wal":
        if (bytes.length > 0 && ![0x377f0682, 0x377f0683].includes(bytes.readUInt32BE(0))) {
          findings.push({ rel, rule: "database", detail: "is not an SQLite write-ahead log" });
        }
        break;
      case "shm":
        if (bytes.length > 0 && bytes.readUInt32LE(0) !== 3007000) {
          findings.push({ rel, rule: "database", detail: "is not an SQLite WAL index" });
        }
        break;
      case "planted":
        if (!(options.planted ?? []).some((planted) => planted.equals(bytes))) {
          findings.push({
            rel,
            rule: "not-planted",
            detail: "kept aside as not opening, but holds bytes the test did not plant",
          });
        }
        break;
    }
  }
  for (const label of needlesIn(bytes, options.needles ?? [])) {
    findings.push({ rel, rule: "canary", detail: label });
  }
  if (readable) {
    for (const time of clockTimesIn(bytes, options.window)) {
      findings.push({ rel, rule: "clock-time", detail: time });
    }
  }
  return findings;
}

/** What a file or folder name says that it may not: a canary, a clock time. */
function judgeName(rel: string, options: AuditOptions): Finding[] {
  return [
    ...needlesInName(rel, options.needles ?? []).map((label): Finding => ({
      rel,
      rule: "canary-in-name",
      detail: label,
    })),
    ...clockTimesInName(rel, options.window).map((time): Finding => ({
      rel,
      rule: "clock-time-in-name",
      detail: time,
    })),
  ];
}

/** What is wrong with the name of the file `rel` alone: a canary, a clock time, no entry of the closed list. */
function judgeFileName(rel: string, options: AuditOptions): Finding[] {
  const findings = judgeName(rel, options);
  const temp = tempTargetOf(rel);
  const entry = expectedFor(temp ?? rel, options);
  if (!entry || (temp !== null && entry.viaTemp !== true)) {
    findings.push({
      rel,
      rule: "unexpected-entry",
      detail: "no entry of the closed list names it",
    });
  }
  return findings;
}

/** What is wrong with the folder `rel` (its name; `empty` when nothing is in it). */
export function judgeFolder(rel: string, empty: boolean, options: AuditOptions): Finding[] {
  const findings = judgeName(rel, options);
  const entry = expectedFor(rel, options);
  if (!entry) {
    findings.push({
      rel,
      rule: "unexpected-entry",
      detail: "no entry of the closed list names it",
    });
  } else if (entry.kind !== "folder" && entry.kind !== "public-folder") {
    findings.push({ rel, rule: "not-regular", detail: `a folder where a ${entry.kind} belongs` });
  } else if (entry.kind === "folder" && empty) {
    findings.push({ rel, rule: "empty-folder", detail: "a folder with nothing in it" });
  }
  return findings;
}

// ---------- the whole folder ----------

/**
 * Everything under `dataDir` that the closed list, the sealed files, the readable shapes,
 * the canaries and the clock times do not allow, with every her.db audited as well. One run
 * shows all of it.
 */
export async function auditDataDir(dataDir: string, options: AuditOptions): Promise<Finding[]> {
  const findings: Finding[] = [];
  const entries = listEntries(dataDir);
  for (const { rel, folder } of entries) {
    const full = join(dataDir, rel);
    if (folder) {
      const empty = !entries.some((other) => other.rel.startsWith(`${rel}/`));
      findings.push(...judgeFolder(rel, empty, options));
      if (/^(?:models|voice-env|bin)\//.test(rel)) {
        findings.push({ rel, rule: "public-folder", detail: "the tests download nothing" });
      }
      continue;
    }
    let stat;
    try {
      stat = lstatSync(full);
    } catch {
      continue; // gone since it was listed
    }
    if (/^(?:models|voice-env|bin)\//.test(rel)) {
      findings.push({ rel, rule: "public-folder", detail: "the tests download nothing" });
    }
    const entry = expectedFor(tempTargetOf(rel) ?? rel, options);
    if (entry?.kind === "socket") {
      findings.push(...judgeName(rel, options));
      if (!stat.isSocket()) findings.push({ rel, rule: "not-regular", detail: "not a socket" });
      continue;
    }
    if (!stat.isFile()) {
      findings.push(...judgeName(rel, options));
      findings.push({ rel, rule: "not-regular", detail: "not a regular file" });
      continue;
    }
    if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
      findings.push({
        rel,
        rule: "open-to-others",
        detail: `mode ${(stat.mode & 0o777).toString(8)}`,
      });
    }
    let bytes: Buffer;
    try {
      bytes = readFileSync(full);
    } catch {
      continue;
    }
    findings.push(...(await judgeFile(dataDir, rel, bytes, options)));
    if (entry?.kind === "database") {
      for (const problem of auditHerDb(full, {
        dataKeys: options.dataKeys,
        connectorIds: [CONNECTOR_ITEM_ID],
      }).problems) {
        findings.push({ rel, rule: "database", detail: problem });
      }
    } else if (entry?.kind === "aux-database") {
      for (const problem of auditAuxEncryptedDb(full, dirname(full), options.dataKeys)) {
        findings.push({ rel, rule: "database", detail: problem });
      }
    }
  }
  return findings;
}

/**
 * How long the name a new file is made at on Windows (`isMadeBeside`) may still be there before
 * it is reported. She removes it straight after linking the file to its own name, but on a busy
 * machine, or with a virus scanner holding it open, that can take a while.
 */
const MADE_BESIDE_GONE_WITHIN_MS = 2_000;

/** True once nothing is at `path` (looked at without following), looking until `withinMs` is up. */
async function goneWithin(path: string, withinMs: number): Promise<boolean> {
  const deadline = Date.now() + withinMs;
  for (;;) {
    try {
      if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return true;
    } catch {
      // There but not to be looked at, as a file being deleted on Windows is: still there.
    }
    if (Date.now() >= deadline) return false;
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
}

/**
 * `auditDataDir` while she runs. A temporary file may be read in the middle of being written:
 * one that fails is read again a moment later, and dropped if it then passes or is gone (its
 * bytes were judged as they were written by `watchDataDirWrites`, which must be watching).
 * The name a new file is made at on Windows is dropped once it is gone: the file is empty
 * there, and it is judged under the name it is given. One that stays is reported.
 */
export async function auditDataDirLive(dataDir: string, options: AuditOptions): Promise<Finding[]> {
  const found = await auditDataDir(dataDir, options);
  const kept: Finding[] = [];
  for (const finding of found) {
    if (isMadeBeside(finding.rel)) {
      if (!(await goneWithin(join(dataDir, finding.rel), MADE_BESIDE_GONE_WITHIN_MS))) {
        kept.push(finding);
      }
      continue;
    }
    if (tempTargetOf(finding.rel) === null) {
      kept.push(finding);
      continue;
    }
    let settled = false;
    for (let attempt = 0; attempt < 10 && !settled; attempt += 1) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
      let bytes: Buffer;
      try {
        bytes = readFileSync(join(dataDir, finding.rel));
      } catch {
        settled = true; // renamed into place or removed: judged as written
        break;
      }
      const again = await judgeFile(dataDir, finding.rel, bytes, options);
      if (!again.some((other) => describeFinding(other) === describeFinding(finding))) {
        settled = true;
      }
    }
    if (!settled) kept.push(finding);
  }
  return kept;
}

// ---------- files as they are written ----------

const nodeRequire = createRequire(import.meta.url);

export interface WriteWatch {
  /** Everything wrong with what was written so far, each as it was written. */
  findings(): Finding[];
  /** Each path under the data folder written, renamed into, copied or made, once. */
  seen(): string[];
  stop(): void;
}

type AnyFn = (...args: unknown[]) => unknown;

/**
 * Judges every file and folder the moment it is made under `dataDir`, through the `node:fs`
 * calls the product makes (in this process): the bytes handed to `writeFile`, a file's bytes
 * when a handle or descriptor written to is closed, what a rename, copy or link puts under a
 * name, what an append leaves, and the name of each folder made (`mkdir`, `mkdtemp`, a
 * folder renamed or copied: the names in it as well). A file made beside its name and given
 * it by a link (`isMadeBeside`, as a new file is made on Windows) is empty at that link: it is
 * judged when it is closed, under the name it was given. SQLite writes her.db itself, and a
 * callback-style `node:fs` call (which the product does not import) or another process is
 * not seen here; the whole-folder readings cover those.
 */
export function watchDataDirWrites(dataDir: string, options: () => AuditOptions): WriteWatch {
  const fs = nodeRequire("node:fs") as Record<string, unknown>;
  const fsp = nodeRequire("node:fs/promises") as Record<string, unknown>;
  const readNow = fs["readFileSync"] as (path: string) => Buffer;
  const root = resolve(dataDir);
  const findings: Finding[] = [];
  const seen = new Set<string>();
  const judging: Promise<void>[] = [];
  const restore: (() => void)[] = [];

  const relOf = (path: unknown): string | null => {
    let text: string;
    if (typeof path === "string") text = path;
    else if (path instanceof URL) text = fileURLToPath(path);
    else if (Buffer.isBuffer(path)) text = path.toString("utf8");
    else return null;
    const rel = relative(root, resolve(text));
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
    return rel.split(sep).join("/");
  };
  const lookAtBytes = (rel: string, bytes: Buffer): void => {
    seen.add(rel);
    judging.push(
      judgeFile(root, rel, bytes, options()).then(
        (found) => void findings.push(...found),
        (error: unknown) =>
          void findings.push({
            rel,
            rule: "audit-error",
            detail: error instanceof Error ? error.message : String(error),
          }),
      ),
    );
  };
  /**
   * Judges what is now at `rel`: a file's bytes, or a folder's name and the names in it. A
   * folder made or moved holds nothing new (what is in it was judged as it was written, and
   * is judged again by the whole-folder readings), but it gives everything in it a new name.
   * A new folder is empty until something is put in it, so emptiness is left to the readings.
   */
  const lookAt = (rel: string): void => {
    const full = join(root, rel);
    let stat;
    try {
      stat = lstatSync(full);
    } catch {
      return;
    }
    if (stat.isDirectory()) {
      const notEmptiness = (f: Finding): boolean => f.rule !== "empty-folder";
      seen.add(rel);
      findings.push(...judgeFolder(rel, false, options()).filter(notEmptiness));
      for (const entry of listEntries(full)) {
        const innerRel = `${rel}/${entry.rel}`;
        seen.add(innerRel);
        findings.push(
          ...(entry.folder
            ? judgeFolder(innerRel, false, options()).filter(notEmptiness)
            : judgeFileName(innerRel, options())),
        );
      }
      return;
    }
    if (!stat.isFile()) return;
    try {
      lookAtBytes(rel, readNow(full));
    } catch {
      // gone again
    }
  };
  const bytesOf = (data: unknown, encoding: unknown): Buffer | null => {
    if (typeof data === "string") {
      return Buffer.from(
        data,
        typeof encoding === "string" ? (encoding as BufferEncoding) : "utf8",
      );
    }
    if (Buffer.isBuffer(data)) return data;
    if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    return null;
  };
  const encodingOf = (opts: unknown): unknown =>
    typeof opts === "string" ? opts : (opts as { encoding?: unknown } | undefined)?.encoding;
  const writes = (flags: unknown): boolean => {
    if (typeof flags === "string") return /[wa+]/.test(flags);
    if (typeof flags === "number") {
      const c = (fs["constants"] ?? {}) as Record<string, number>;
      return (flags & ((c["O_WRONLY"] ?? 1) | (c["O_RDWR"] ?? 2) | (c["O_CREAT"] ?? 64))) !== 0;
    }
    return false;
  };
  /** The folders `path` would make, outermost first, that are not there yet. */
  const missingFolders = (path: unknown): string[] => {
    const rel = relOf(path);
    if (rel === null) return [];
    const parts = rel.split("/");
    const missing: string[] = [];
    for (let i = 1; i <= parts.length; i += 1) {
      const sub = parts.slice(0, i).join("/");
      if (!existsSync(join(root, sub))) missing.push(sub);
    }
    return missing;
  };
  const patch = (
    target: Record<string, unknown>,
    key: string,
    wrap: (orig: AnyFn) => AnyFn,
  ): void => {
    const orig = target[key] as AnyFn;
    target[key] = wrap(orig);
    restore.push(() => {
      target[key] = orig;
    });
  };

  /** A file made beside its name, and the name a link then gave it. */
  const givenNames = new Map<string, string>();
  const openFds = new Map<number, string>();
  /** True when this link gave a file just made its name: judged at its close, by that name. */
  const namesMadeFile = (from: unknown, to: unknown): boolean => {
    const fromRel = relOf(from);
    const toRel = relOf(to);
    if (fromRel === null || toRel === null || !isMadeBeside(fromRel)) return false;
    givenNames.set(fromRel, toRel);
    for (const [fd, rel] of openFds) if (rel === fromRel) openFds.set(fd, toRel);
    return true;
  };

  // Promises.
  patch(fsp, "writeFile", (orig) => async (...args) => {
    const rel = relOf(args[0]);
    const bytes = rel === null ? null : bytesOf(args[1], encodingOf(args[2]));
    if (rel !== null && bytes !== null) lookAtBytes(rel, bytes);
    return orig(...args);
  });
  patch(fsp, "appendFile", (orig) => async (...args) => {
    const result = await orig(...args);
    const rel = relOf(args[0]);
    if (rel !== null) lookAt(rel);
    return result;
  });
  for (const key of ["rename", "copyFile", "link", "cp"]) {
    patch(fsp, key, (orig) => async (...args) => {
      const result = await orig(...args);
      if (key === "link" && namesMadeFile(args[0], args[1])) return result;
      const rel = relOf(args[1]);
      if (rel !== null) lookAt(rel);
      return result;
    });
  }
  patch(fsp, "mkdir", (orig) => async (...args) => {
    const made = missingFolders(args[0]);
    const result = await orig(...args);
    for (const rel of made) lookAt(rel);
    return result;
  });
  patch(fsp, "open", (orig) => async (...args) => {
    const handle = (await orig(...args)) as { close(): Promise<void> };
    const rel = relOf(args[0]);
    if (rel !== null && writes(args[1])) {
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        lookAt(givenNames.get(rel) ?? rel);
      };
    }
    return handle;
  });
  // Synchronous, and by descriptor.
  patch(fs, "openSync", (orig) => (...args) => {
    const fd = orig(...args) as number;
    const rel = relOf(args[0]);
    if (rel !== null && writes(args[1])) openFds.set(fd, rel);
    return fd;
  });
  patch(fs, "closeSync", (orig) => (...args) => {
    const result = orig(...args);
    const rel = typeof args[0] === "number" ? openFds.get(args[0]) : undefined;
    if (rel !== undefined) {
      openFds.delete(args[0] as number);
      lookAt(rel);
    }
    return result;
  });
  patch(fs, "writeFileSync", (orig) => (...args) => {
    const rel = relOf(args[0]);
    const bytes = rel === null ? null : bytesOf(args[1], encodingOf(args[2]));
    if (rel !== null && bytes !== null) lookAtBytes(rel, bytes);
    return orig(...args);
  });
  patch(fs, "appendFileSync", (orig) => (...args) => {
    const result = orig(...args);
    const rel = relOf(args[0]);
    if (rel !== null) lookAt(rel);
    return result;
  });
  for (const key of ["renameSync", "copyFileSync", "linkSync", "cpSync"]) {
    patch(fs, key, (orig) => (...args) => {
      const result = orig(...args);
      if (key === "linkSync" && namesMadeFile(args[0], args[1])) return result;
      const rel = relOf(args[1]);
      if (rel !== null) lookAt(rel);
      return result;
    });
  }
  patch(fs, "mkdirSync", (orig) => (...args) => {
    const made = missingFolders(args[0]);
    const result = orig(...args);
    for (const rel of made) lookAt(rel);
    return result;
  });
  patch(fs, "mkdtempSync", (orig) => (...args) => {
    const made = orig(...args);
    const rel = relOf(made);
    if (rel !== null) lookAt(rel);
    return made;
  });
  patch(fsp, "mkdtemp", (orig) => async (...args) => {
    const made = await orig(...args);
    const rel = relOf(made);
    if (rel !== null) lookAt(rel);
    return made;
  });
  patch(fs, "createWriteStream", (orig) => (...args) => {
    const stream = orig(...args) as { on(event: string, fn: () => void): void };
    const rel = relOf(args[0]);
    if (rel !== null) stream.on("close", () => lookAt(rel));
    return stream;
  });
  syncBuiltinESMExports();

  return {
    findings: () => [...findings],
    seen: () => [...seen].sort(),
    stop: () => {
      for (const undo of restore.reverse()) undo();
      restore.length = 0;
      syncBuiltinESMExports();
    },
    // Not part of the interface: lets a caller wait for the judging still under way.
    ...{ settle: () => Promise.all(judging).then(() => undefined) },
  };
}

/** Waits for every judgement `watch` has begun. */
export async function settled(watch: WriteWatch): Promise<void> {
  await (watch as WriteWatch & { settle?: () => Promise<void> }).settle?.();
}

// ---------- her.db, column by column ----------

type Row = Record<string, unknown>;

/** What a column of her.db may hold. Anything else in it is reported. */
type ColumnRule =
  | { t: "sealed"; context: (row: Row) => string } // `enc:v1:` and an envelope that opens, or empty
  | { t: "digest" } // a keyed digest (`hm1:` and 64 hex), or empty
  | { t: "chain" } // a keyed digest, or the fixed first link of a chain
  | { t: "blind" } // blinded search tokens (`bt_` and 24 hex), separated by spaces
  | { t: "vector" } // `anv1:` and an envelope that opens
  | { t: "integer" } // a row id, a sequence number or a counter
  // one of her program's own words, or a word of one of `shapes` (made of her words and a code)
  | { t: "fixed"; values: readonly string[]; shapes?: readonly RegExp[] }
  | { t: "id"; shape: RegExp } // an id she made at random
  | { t: "connector-id" } // a connector item's id: see `CONNECTOR_ITEM_ID`
  | { t: "blob" } // FTS5's own index pages: checked through fts5vocab instead
  | { t: "fts-term" } // the first term of an FTS5 index page, or empty
  | { t: "varints"; count: number }; // FTS5's per-row token counts

const sealedAs = (context: (row: Row) => string): ColumnRule => ({ t: "sealed", context });
const meta = (table: string, ...keys: string[]): ColumnRule =>
  sealedAs((row) => `meta:${table}:${keys.map((key) => String(row[key])).join("|")}`);
const INTEGER: ColumnRule = { t: "integer" };
const DIGEST: ColumnRule = { t: "digest" };
const CHAIN: ColumnRule = { t: "chain" };
const BLIND: ColumnRule = { t: "blind" };
const VECTOR: ColumnRule = { t: "vector" };

/** A connector item's id: `conn-k` and a keyed digest of the item, with no kind in it. */
export const CONNECTOR_ITEM_ID = /^conn-k[0-9a-f]{24}$/;
/**
 * The ids `auditHerDb` accepts from a caller that names none of its own (`zpHerDbRows.test.ts`),
 * and those whose rows' sealed values it opens whatever the id column says.
 */
const CONNECTOR_ITEM_IDS_BY_DEFAULT: readonly RegExp[] = [CONNECTOR_ITEM_ID];

const RANDOM_ID = {
  memory: { t: "id", shape: /^[0-9a-f]{8}$/ } as ColumnRule,
  rule: { t: "id", shape: /^or-[0-9a-f]{8}$/ } as ColumnRule,
  edge: { t: "id", shape: /^edge-[0-9a-f]{10}$/ } as ColumnRule,
  order: { t: "id", shape: /^w-[0-9a-f]{6}$/ } as ColumnRule,
  connectorItem: { t: "connector-id" } as ColumnRule,
  connectorSetAside: { t: "id", shape: /^sa-[0-9a-f]{16}$/ } as ColumnRule,
  dreamingJournal: { t: "id", shape: /^dj-[0-9a-f]{16}$/ } as ColumnRule,
  entityEdge: { t: "id", shape: /^ee-[0-9a-f]{12}$/ } as ColumnRule,
  synonymyEdge: { t: "id", shape: /^sy-[0-9a-f]{12}$/ } as ColumnRule,
};

/** The markers her program notes in `brought_over`, from the code that writes each. */
export const BROUGHT_OVER_MARKERS = [
  "actions.jsonl", // actionLog.ts
  "actions:keyed", // actionLog.ts ACTIONS_KEYED
  "conversations.jsonl", // archive.ts
  "cost-audit:keyed", // costAudit.ts COST_AUDIT_KEYED
  "sealed-rows:v5", // encryptedStore.ts SEALED_ROWS_MARKER
  // The same marker as earlier builds wrote it, left in a database they brought forward.
  "sealed-rows:v2",
  "sealed-rows:v3",
  "sealed-rows:v4",
  // store.ts VACUUM_OWED_MARKER: rows were sealed and the vacuum after it has not finished yet.
  "vacuum-owed",
  "play-log.json", // gameWatch.ts
  "connector-ids:keyed", // memoryConnectors/index.ts ITEM_IDS_KEYED
  "connector-ids:unkinded", // memoryConnectors/index.ts, once the kind is out of the ids
  "standing-orders.json", // standingOrders.ts
] as const;

/** The markers her program notes in `brought_over` with a number or a code in them. */
export const BROUGHT_OVER_SHAPES: readonly RegExp[] = [
  // costAudit.ts PLAIN_COPY_PENDING: the starts that tried the plain copy, and a keyed digest.
  /^cost-audit:file-pending:[1-9]:hm1:[0-9a-f]{64}$/,
  // costAudit.ts PLAIN_COPY_LEFT: the code the plain copy was left where it is with.
  /^cost-audit:file-left:(E[A-Z0-9]{1,15}|link|not-recognised|unknown)$/,
];

/** Each column's sealed context, from the code that seals it, bound to its row. */
const field =
  (prefix: string, key: string, name: string) =>
  (row: Row): string =>
    `${prefix}:${String(row[key])}:${name}`;

/**
 * Every table of her.db and what each of its columns may hold. A table or column that is
 * not here fails the audit: whoever adds one has to say what it holds.
 */
export const HER_DB_COLUMNS: Record<string, Record<string, ColumnRule>> = {
  turns: {
    id: INTEGER,
    said: sealedAs(field("turn", "id", "said")),
    reply: sealedAs(field("turn", "id", "reply")),
    vector: VECTOR,
    meta: meta("turns", "id"),
  },
  turn_words: { words: BLIND },
  actions: {
    id: INTEGER,
    tool: sealedAs(field("action", "id", "tool")),
    detail: sealedAs(field("action", "id", "detail")),
    outcome: sealedAs(field("action", "id", "outcome")),
    seq: INTEGER,
    prev_hash: CHAIN,
    entry_hash: CHAIN,
    approval_sig: DIGEST,
    meta: meta("actions", "id"),
  },
  action_snapshots: { seq: INTEGER, meta: meta("action_snapshots", "seq") },
  brought_over: {
    what: { t: "fixed", values: BROUGHT_OVER_MARKERS, shapes: BROUGHT_OVER_SHAPES },
  },
  play_sessions: {
    id: INTEGER,
    game: sealedAs(() => "play:game"),
    meta: meta("play_sessions", "id"),
  },
  play_open: {
    singleton: INTEGER,
    game: sealedAs(() => "play:game"),
    meta: meta("play_open", "singleton"),
  },
  standing_orders: {
    id: RANDOM_ID.order,
    title: sealedAs(field("order", "id", "title")),
    check_json: sealedAs(field("order", "id", "check_json")),
    value: sealedAs(field("order", "id", "value")),
    baseline: sealedAs(field("order", "id", "baseline")),
    meta: meta("standing_orders", "id"),
  },
  episodes: {
    id: INTEGER,
    context_bucket: sealedAs(field("ep", "id", "context_bucket")),
    active_app: sealedAs(field("ep", "id", "active_app")),
    summary: sealedAs(field("ep", "id", "summary")),
    action_key: sealedAs(field("ep", "id", "action_key")),
    source_turn_id: DIGEST,
    meta: meta("episodes", "id"),
  },
  episode_contexts: {
    episode_id: INTEGER,
    window_title: sealedAs(field("ep", "episode_id", "window_title")),
    file_uri: sealedAs(field("ep", "episode_id", "file_uri")),
    calendar_event: sealedAs(field("ep", "episode_id", "calendar_event")),
    participants_json: sealedAs(field("ep", "episode_id", "participants")),
    transcript_excerpt: sealedAs(field("ep", "episode_id", "transcript")),
    url: sealedAs(field("ep", "episode_id", "url")),
  },
  episode_feedback: { id: INTEGER, episode_id: INTEGER, meta: meta("episode_feedback", "id") },
  episode_thresholds: {
    context_bucket: DIGEST,
    meta: meta("episode_thresholds", "context_bucket"),
  },
  episode_words: { episode_id: INTEGER, words: BLIND },
  memory_facts: {
    id: RANDOM_ID.memory,
    subject: sealedAs(field("fact", "id", "subject")),
    field: sealedAs(field("fact", "id", "field")),
    value: sealedAs(field("fact", "id", "value")),
    text: sealedAs(field("fact", "id", "text")),
    quarantine_reason: sealedAs(field("fact", "id", "quarantine_reason")),
    meta: meta("memory_facts", "id"),
  },
  memory_edges: {
    id: RANDOM_ID.edge,
    source_entity: sealedAs(field("edge", "id", "source")),
    relation: sealedAs(field("edge", "id", "relation")),
    target_entity: sealedAs(field("edge", "id", "target")),
    fact_id: RANDOM_ID.memory,
    namespace: sealedAs(field("edge", "id", "namespace")),
    meta: meta("memory_edges", "id"),
  },
  memory_words: { id: RANDOM_ID.memory, words: BLIND },
  // Only written when nothing seals her records; with a key it stays empty.
  memory_trigrams: { id: RANDOM_ID.memory, words: BLIND },
  memory_vectors: {
    id: RANDOM_ID.memory,
    kind: { t: "fixed", values: ["passage", "statement"] },
    hash: DIGEST,
    vector: VECTOR,
  },
  owner_rules: {
    id: RANDOM_ID.rule,
    text: sealedAs(field("owner_rule", "id", "text")),
    meta: meta("owner_rules", "id"),
  },
  connector_items: {
    id: RANDOM_ID.connectorItem,
    source_kind: DIGEST,
    source_uri: sealedAs(field("conn", "id", "source_uri")),
    title: sealedAs(field("conn", "id", "title")),
    text: sealedAs(field("conn", "id", "text")),
    tags_json: sealedAs(field("conn", "id", "tags")),
    metadata_json: sealedAs(field("conn", "id", "metadata")),
    meta: meta("connector_items", "id"),
  },
  connector_words: { id: RANDOM_ID.connectorItem, words: BLIND },
  // Made only when an item is found that does not open: kept whole, sealed, under a random id.
  connector_items_set_aside: {
    id: RANDOM_ID.connectorSetAside,
    source_kind: DIGEST,
    row: sealedAs((row) => `connector_set_aside:${String(row["id"])}`),
  },
  screen_timeline: {
    id: INTEGER,
    app: sealedAs(field("st", "id", "app")),
    title: sealedAs(field("st", "id", "title")),
    url: sealedAs(field("st", "id", "url")),
    path: sealedAs(field("st", "id", "path")),
    meta: meta("screen_timeline", "id"),
  },
  sync_tombstones: {
    id: DIGEST,
    namespace: { t: "fixed", values: ["memory"] },
    origin_node_id: DIGEST,
    meta: meta("sync_tombstones", "id", "namespace"),
  },
  sync_meta: { key: DIGEST, meta: meta("sync_meta", "key") },
  sync_applied: {
    namespace: { t: "fixed", values: ["memory"] },
    origin_node_id: DIGEST,
    record_key: DIGEST,
    meta: meta("sync_applied", "namespace", "origin_node_id", "record_key"),
  },
  sync_peer_copies: {
    origin_node_id: DIGEST,
    record_key: DIGEST,
    meta: meta("sync_peer_copies", "origin_node_id", "record_key"),
  },
  cost_audit: {
    seq: INTEGER,
    seen_content_hash: DIGEST,
    seen_summary: sealedAs(field("cost", "seq", "seen_summary")),
    disclosed_targets: sealedAs(field("cost", "seq", "disclosed_targets")),
    prev_hash: CHAIN,
    entry_hash: CHAIN,
    meta: meta("cost_audit", "seq"),
  },
  dreaming_journal: {
    id: RANDOM_ID.dreamingJournal,
    meta: meta("dreaming_journal", "id"),
  },
  dreaming_tombstones: {
    fingerprint: DIGEST,
    meta: meta("dreaming_tombstones", "fingerprint"),
  },
  memory_os_notes: {
    id: DIGEST,
    payload: sealedAs(field("mos", "id", "payload")),
    vector: VECTOR,
    meta: meta("memory_os_notes", "id"),
  },
  entity_edges: {
    id: RANDOM_ID.entityEdge,
    source_hash: DIGEST,
    target_hash: DIGEST,
    fact_id: DIGEST,
    payload: sealedAs(field("eedge", "id", "payload")),
    meta: meta("entity_edges", "id"),
  },
  synonymy_edges: {
    id: RANDOM_ID.synonymyEdge,
    node_a_hash: DIGEST,
    node_b_hash: DIGEST,
    payload: sealedAs(field("syn", "id", "payload")),
    meta: meta("synonymy_edges", "id"),
  },
  sqlite_sequence: { name: { t: "fixed", values: ["screen_timeline"] }, seq: INTEGER },
};

/** Her FTS5 tables, and the tokenizer of each (which decides what its terms may be). */
const FTS_TABLES: Record<string, "unicode61" | "trigram"> = {
  turn_words: "unicode61",
  episode_words: "unicode61",
  memory_words: "unicode61",
  memory_trigrams: "trigram",
  connector_words: "unicode61",
};

interface ShadowTable {
  /** The FTS5 table it belongs to. */
  of: string;
  /** Exactly the statement FTS5 creates it with: a table made by anyone else differs. */
  sql: string;
  columns: Record<string, ColumnRule>;
}

/**
 * The shadow tables FTS5 keeps for each of them, by their exact names (none is skipped by
 * its prefix), with the statement FTS5 makes each with and what each column holds.
 * `<x>_content` holds the virtual table's own columns (`c0`, `c1`).
 */
function shadowTables(): Record<string, ShadowTable> {
  const out: Record<string, ShadowTable> = {};
  for (const name of Object.keys(FTS_TABLES)) {
    const columns = Object.values(HER_DB_COLUMNS[name] ?? {});
    const cs = columns.map((_rule, index) => `c${index}`);
    out[`${name}_data`] = {
      of: name,
      sql: `CREATE TABLE '${name}_data'(id INTEGER PRIMARY KEY, block BLOB)`,
      columns: { id: INTEGER, block: { t: "blob" } },
    };
    out[`${name}_idx`] = {
      of: name,
      sql: `CREATE TABLE '${name}_idx'(segid, term, pgno, PRIMARY KEY(segid, term)) WITHOUT ROWID`,
      columns: { segid: INTEGER, term: { t: "fts-term" }, pgno: INTEGER },
    };
    out[`${name}_content`] = {
      of: name,
      sql: `CREATE TABLE '${name}_content'(id INTEGER PRIMARY KEY, ${cs.join(", ")})`,
      columns: {
        id: INTEGER,
        ...Object.fromEntries(columns.map((rule, index) => [`c${index}`, rule])),
      },
    };
    out[`${name}_docsize`] = {
      of: name,
      sql: `CREATE TABLE '${name}_docsize'(id INTEGER PRIMARY KEY, sz BLOB)`,
      columns: { id: INTEGER, sz: { t: "varints", count: columns.length } },
    };
    out[`${name}_config`] = {
      of: name,
      sql: `CREATE TABLE '${name}_config'(k PRIMARY KEY, v) WITHOUT ROWID`,
      columns: { k: { t: "fixed", values: ["version", "secure-delete"] }, v: INTEGER },
    };
  }
  return out;
}
export const FTS_SHADOW_TABLES = shadowTables();

/** The terms an FTS5 index may hold: pieces of blinded tokens, never a word. */
const FTS_TERM: Record<"unicode61" | "trigram", RegExp> = {
  // unicode61 splits `bt_<24 hex>` at the underscore.
  unicode61: /^(?:bt|[0-9a-f]{24})$/,
  trigram: /^(?:bt_|t_[0-9a-f]|_[0-9a-f]{2}|[0-9a-f]{3})$/,
};

/** SQLite's variable-length integers, as FTS5 writes a row's token counts; null if they do not decode. */
function decodeVarints(bytes: Uint8Array): number[] | null {
  const out: number[] = [];
  let i = 0;
  while (i < bytes.length) {
    let value = 0;
    let n = 0;
    for (;;) {
      const byte = bytes[i];
      if (byte === undefined) return null;
      i += 1;
      n += 1;
      if (n === 9) {
        value = value * 256 + byte;
        break;
      }
      value = value * 128 + (byte & 0x7f);
      if ((byte & 0x80) === 0) break;
    }
    out.push(value);
  }
  return out;
}

const SEALED_FIELD = /^enc:v1:([A-Za-z0-9+/]+={0,2})$/;
const KEYED_DIGEST = /^hm1:[0-9a-f]{64}$/;
const BLIND_TOKENS = /^(?:bt_[0-9a-f]{24})(?: bt_[0-9a-f]{24})*$/;
/** The first link of a hash chain: sixty-four zeros, the same in every install. */
const CHAIN_START = /^0{64}$/;
const VECTOR_PREFIX = Buffer.from("anv1:", "utf8");

/** A regular expression's pattern without its anchors, to be put inside another. */
const inner = (re: RegExp): string => re.source.replace(/^\^/, "").replace(/\$$/, "");

/**
 * The context shapes a sealed value of her.db may carry (`HER_DB_COLUMNS` gives the exact
 * one for each row): `turn:<n>:said|reply`, `action:<n>:tool|detail|outcome`,
 * `order:w-<6 hex>:<column>`, `play:game`, `ep:<n>:<column>`, `fact:<8 hex>:<column>`,
 * `edge:edge-<10 hex>:<column>`, `owner_rule:or-<8 hex>:text`, `conn:<item id>:<column>`,
 * `connector_set_aside:sa-<16 hex>`, `st:<n>:<column>`,
 * `cost:<n>:seen_summary|disclosed_targets`, `vector`, and
 * `meta:<table>:<row ids, random ids or keyed digests, joined by |>`.
 */
export function dbContextShapes(
  connectorIds: readonly RegExp[] = [CONNECTOR_ITEM_ID],
): readonly RegExp[] {
  const conn = `(?:${connectorIds.map(inner).join("|")})`;
  return [
    /^turn:\d+:(?:said|reply)$/,
    /^action:\d+:(?:tool|detail|outcome)$/,
    /^order:w-[0-9a-f]{6}:(?:title|check_json|value|baseline)$/,
    /^play:game$/,
    /^ep:\d+:(?:context_bucket|active_app|summary|action_key|window_title|file_uri|calendar_event|participants|transcript|url)$/,
    /^fact:[0-9a-f]{8}:(?:subject|field|value|text|quarantine_reason)$/,
    /^edge:edge-[0-9a-f]{10}:(?:source|relation|target|namespace)$/,
    /^owner_rule:or-[0-9a-f]{8}:text$/,
    new RegExp(`^conn:${conn}:(?:source_uri|title|text|tags|metadata)$`),
    /^connector_set_aside:sa-[0-9a-f]{16}$/,
    /^st:\d+:(?:app|title|url|path)$/,
    /^cost:\d+:(?:seen_summary|disclosed_targets)$/,
    /^mos:hm1:[0-9a-f]{64}:payload$/,
    /^eedge:ee-[0-9a-f]{12}:payload$/,
    /^syn:sy-[0-9a-f]{12}:payload$/,
    /^vector$/,
    new RegExp(
      `^meta:[a-z_]+:(?:\\d+|w-[0-9a-f]{6}|[0-9a-f]{8}|edge-[0-9a-f]{10}|or-[0-9a-f]{8}|dj-[0-9a-f]{16}|ee-[0-9a-f]{12}|sy-[0-9a-f]{12}|${conn}|hm1:[0-9a-f]{64}|memory)(?:\\|(?:hm1:[0-9a-f]{64}|memory))*$`,
    ),
  ];
}

interface DbRules {
  openers: readonly EncryptedStore[];
  connectorIds: readonly RegExp[];
  contextShapes: readonly RegExp[];
}

function sealedProblem(value: string, wanted: string, rules: DbRules): string | null {
  const sealed = SEALED_FIELD.exec(value);
  if (!sealed?.[1] || !isCanonicalBase64(sealed[1])) return "is not sealed";
  const parsed = parseStrictEnvelope(Buffer.from(sealed[1], "base64"));
  if ("why" in parsed) return `is not a sealed envelope (${parsed.why})`;
  const { context } = parsed.envelope;
  if (context !== undefined && context !== "" && context !== wanted) {
    return `its readable context is ${JSON.stringify(context.slice(0, 80))}, not ${JSON.stringify(wanted)}`;
  }
  if (!rules.contextShapes.some((shape) => shape.test(wanted))) {
    return `${JSON.stringify(wanted)} is not a context shape`;
  }
  const { openers } = rules;
  if (
    openers.length > 0 &&
    !openers.some((opener) => attempt(() => opener.unsealField(value, wanted)))
  ) {
    return `does not open with the test's keys as ${wanted}`;
  }
  return null;
}

function attempt(fn: () => unknown): boolean {
  try {
    fn();
    return true;
  } catch {
    return false;
  }
}

function breaksRule(rule: ColumnRule, value: unknown, row: Row, rules: DbRules): string | null {
  const { openers } = rules;
  if (value === null) return null;
  switch (rule.t) {
    case "integer":
      return Number.isInteger(value) ? null : "is not an integer";
    case "blob":
      return value instanceof Uint8Array ? null : "is not a blob";
    case "fts-term": {
      if (!(value instanceof Uint8Array)) return "is not a blob";
      const text = Buffer.from(value).toString("latin1");
      return text === "" || /^0[0-9a-f_bt]{1,24}$/.test(text)
        ? null
        : "is not a piece of a blinded token";
    }
    case "varints": {
      if (!(value instanceof Uint8Array)) return "is not a blob";
      return decodeVarints(value)?.length === rule.count ? null : "is not one count per column";
    }
    case "vector": {
      if (!(value instanceof Uint8Array)) return "is not a blob";
      const blob = Buffer.from(value);
      if (!blob.subarray(0, VECTOR_PREFIX.length).equals(VECTOR_PREFIX))
        return "is not a sealed vector";
      const parsed = parseStrictEnvelope(blob.subarray(VECTOR_PREFIX.length));
      if ("why" in parsed) return `is not a sealed vector (${parsed.why})`;
      if (parsed.envelope.context !== undefined && parsed.envelope.context !== "vector") {
        return `its readable context is ${JSON.stringify(parsed.envelope.context.slice(0, 80))}`;
      }
      if (
        openers.length > 0 &&
        !openers.some((opener) => openVectorBytes(opener, value) !== null)
      ) {
        return "does not open with the test's keys";
      }
      return null;
    }
    default:
      break;
  }
  if (typeof value !== "string") return `is a ${typeof value}`;
  switch (rule.t) {
    case "fixed":
      return rule.values.includes(value) || (rule.shapes ?? []).some((shape) => shape.test(value))
        ? null
        : "is not one of her program's words";
    case "id":
      return rule.shape.test(value) ? null : "is not an id she made at random";
    case "connector-id":
      return rules.connectorIds.some((shape) => shape.test(value))
        ? null
        : "is not a connector item's id";
    case "digest":
      return value === "" || KEYED_DIGEST.test(value) ? null : "is not a keyed digest";
    case "chain":
      return value === "" || KEYED_DIGEST.test(value) || CHAIN_START.test(value)
        ? null
        : "is not a keyed digest";
    case "blind":
      return value === "" || BLIND_TOKENS.test(value) ? null : "is not blinded tokens";
    case "sealed":
      return value === "" ? null : sealedProblem(value, rule.context(row), rules);
  }
  return null;
}

export interface HerDbAudit {
  /** Each thing found that a rule does not allow, as "table.column: why (value)". */
  problems: string[];
  /** How many values were checked, by table, so a test can tell the audit saw rows. */
  checked: Record<string, number>;
}

export interface HerDbAuditOptions {
  /** Every sealed value and vector must open with one of these. Without them, none is opened. */
  dataKeys?: readonly Buffer[];
  /**
   * What a connector item's id may be. Defaults to `CONNECTOR_ITEM_IDS_BY_DEFAULT`;
   * `auditDataDir` gives `CONNECTOR_ITEM_ID` alone.
   */
  connectorIds?: readonly RegExp[];
}

/** Why the table `name`, made with `sql`, is not the table her program or FTS5 makes. */
function tableProblem(
  name: string,
  sql: string,
  tables: ReadonlyMap<string, string>,
): string | null {
  const shadow = FTS_SHADOW_TABLES[name];
  if (shadow) {
    if (!tables.has(shadow.of)) return "a table named as FTS5's own, beside no FTS5 table";
    return sql === shadow.sql ? null : `not the table FTS5 makes (${sql.slice(0, 80)})`;
  }
  const tokenizer = FTS_TABLES[name];
  if (tokenizer) {
    return new RegExp(`^CREATE VIRTUAL TABLE ${name} USING fts5\\(`).test(sql) &&
      sql.includes(tokenizer)
      ? null
      : `not an FTS5 table with the ${tokenizer} tokenizer`;
  }
  return /^CREATE TABLE /.test(sql) ? null : `not a plain table (${sql.slice(0, 80)})`;
}

/**
 * Opens the her.db at `file` to read it, leaving nothing behind. A read-only connection to a
 * database in WAL mode makes `-wal` and `-shm` beside it when they are not there, and cannot
 * remove them: with no other connection open (they are not there), the file is opened as
 * immutable instead. With them there, she has it open, and a reader is one more.
 */
function openToRead(file: string): DatabaseSync {
  if (existsSync(`${file}-wal`) || existsSync(`${file}-shm`)) {
    return new DatabaseSync(file, { readOnly: true });
  }
  const url = pathToFileURL(file);
  url.searchParams.set("mode", "ro");
  url.searchParams.set("immutable", "1");
  return new DatabaseSync(url, { readOnly: true });
}

/**
 * Reads every row of every table of the her.db at `file` and reports each value its
 * column's rule does not allow, each table, column or other schema object that has no rule,
 * each table named as FTS5's own that FTS5 did not make, and each term of an FTS5 index that
 * is not a piece of a blinded token. With `dataKeys`, every sealed value and vector must
 * also open with one of them.
 */
export function auditHerDb(file: string, options: HerDbAuditOptions = {}): HerDbAudit {
  const problems: string[] = [];
  const checked: Record<string, number> = {};
  const connectorIds = options.connectorIds ?? CONNECTOR_ITEM_IDS_BY_DEFAULT;
  const dbRules: DbRules = {
    openers: openersFor(options.dataKeys ?? [], dirname(file)),
    connectorIds,
    // A sealed value of a connector row is opened whatever its row's id: the id column
    // reports an id that is not allowed, once.
    contextShapes: dbContextShapes(CONNECTOR_ITEM_IDS_BY_DEFAULT),
  };
  const db = openToRead(file);
  try {
    const objects = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master").all() as {
      type: string;
      name: string;
      tbl_name: string;
      sql: string | null;
    }[];
    const tables = new Map(
      objects.filter((o) => o.type === "table").map((o) => [o.name, o.sql ?? ""]),
    );
    for (const object of objects) {
      if (object.type === "index") {
        if (!tables.has(object.tbl_name)) problems.push(`${object.name}: an index on no table`);
        continue;
      }
      if (object.type !== "table") {
        problems.push(`${object.name}: a ${object.type} the audit has no rules for`);
        continue;
      }
      const rules = HER_DB_COLUMNS[object.name] ?? FTS_SHADOW_TABLES[object.name]?.columns;
      if (!rules) {
        problems.push(`${object.name}: a table the audit has no rules for`);
        continue;
      }
      const made = tableProblem(object.name, object.sql ?? "", tables);
      if (made !== null) problems.push(`${object.name}: ${made}`);
      const columns = (
        db.prepare(`PRAGMA table_info("${object.name}")`).all() as { name: string }[]
      ).map((c) => c.name);
      for (const column of columns) {
        if (!(column in rules)) problems.push(`${object.name}.${column}: a column with no rule`);
      }
      const rows = db.prepare(`SELECT * FROM "${object.name}"`).all() as Row[];
      checked[object.name] = rows.length;
      for (const row of rows) {
        for (const column of columns) {
          const rule = rules[column];
          if (rule === undefined) continue;
          const why = breaksRule(rule, row[column], row, dbRules);
          if (why !== null) {
            const shown =
              row[column] instanceof Uint8Array
                ? `blob of ${(row[column] as Uint8Array).length} bytes`
                : String(row[column]).slice(0, 60);
            problems.push(`${object.name}.${column}: ${why} (${shown})`);
          }
        }
      }
    }
    // What each FTS5 index holds, term by term, as FTS5 itself reads it.
    for (const [name, tokenizer] of Object.entries(FTS_TABLES)) {
      if (!tables.has(name)) continue;
      const vocab = `temp.zp_vocab_${name}`;
      db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ${vocab} USING fts5vocab(main, ${name}, row)`);
      try {
        const terms = db.prepare(`SELECT term FROM ${vocab}`).all() as { term: string }[];
        checked[`${name} terms`] = terms.length;
        for (const { term } of terms) {
          if (!FTS_TERM[tokenizer].test(term)) {
            problems.push(`${name}: its index holds the term ${JSON.stringify(term.slice(0, 40))}`);
          }
        }
      } finally {
        db.exec(`DROP TABLE IF EXISTS ${vocab}`);
      }
    }
  } finally {
    db.close();
  }
  return { problems, checked };
}

// ---------- a broad use of her ----------

/** Canary text. Each is distinctive enough that finding it means it was written readable. */
export const CANARY = {
  said: "CanaryZpSaidKestrel",
  reply: "CanaryZpReplyMarmot",
  remembered: "CanaryZpRememberHeron",
  forgotten: "CanaryZpForgetOtter",
  namespace: "CanaryZpNamespaceOryx",
  subject: "CanaryZpSubjectHoopoe",
  tool: "mcp_CanaryZpToolYak",
  episodeApp: "CanaryZpEpisodeAppWren",
  actionKey: "user.CanaryZpActionKeyFinch",
  sourceTurn: "CanaryZpSourceTurnPipit",
  windowTitle: "CanaryZpWindowTitleDunlin",
  factValue: "CanaryZpEmployerServal",
  orderTitle: "CanaryZpOrderTitleLynx",
  orderValue: "CanaryZpOrderValueMoose",
  orderBaseline: "CanaryZpOrderBaselineBison",
  orderCommand: "CanaryZpOrderCommandVole",
  game: "CanaryZpGameIbex",
  seenFile: "CanaryZpSeenFileStoat",
  auditTarget: "CanaryZpAuditPeerGnu",
  auditTask: "CanaryZpAuditTaskSerow",
  reminder: "CanaryZpReminderOkapi",
  agenda: "CanaryZpAgendaTapir",
  mission: "CanaryZpMissionQuokka",
  routine: "CanaryZpRoutineNarwhal",
  outbox: "CanaryZpOutboxDingo",
  connectorSubject: "CanaryZpConnectorSubjectMink",
  connectorBody: "CanaryZpConnectorBodyLemur",
  peerNode: "CanaryZpPeerNodeCivet",
  ownerRule: "CanaryZpOwnerRuleSaiga",
  overwrittenName: "CanaryZpOverwrittenTakin",
  overwrittenText: "CanaryZpOldBytesPotoo",
  workflow: "CanaryZpWorkflowOcelot",
  workspaceFile: "CanaryZpWorkspaceFileKakapo",
  exported: "CanaryZpExportedTamarin",
  userAddress: "CanaryZpAddressSkua",
  displayName: "CanaryZpHerNameJacana",
  calendarFile: "CanaryZpCalendarFileAgouti",
  mcpCommand: "CanaryZpMcpCommandCoati",
  mcpArg: "CanaryZpMcpArgTenrec",
  mcpUrl: "CanaryZpMcpUrlPudu",
  mcpHeader: "CanaryZpMcpHeaderGenet",
  pluginUrl: "CanaryZpPluginUrlDhole",
  pluginToken: "CanaryZpPluginTokenBongo0123456789",
  pluginList: "CanaryZpPluginRoomKudu",
  // Not a real key: a canary in the shape of one.
  braveKey: "CanaryZpBraveKeyNyala0123456789",
  heard: "CanaryZpHeardCurlew",
  phoneName: "CanaryZpPhoneNameSiskin",
  phoneSaid: "CanaryZpPhoneSaidDunnock",
  rejectedSetting: "CanaryZpRejectedSettingTayra",
  // What the exercise set without a canary before, each with one now.
  routineId: "CanaryZpRoutineIdAgama",
  calendarName: "CanaryZpCalendarNameAddax",
  mcpLocalId: "canaryzpmcplocalbushbuck",
  mcpRemoteId: "canaryzpmcpremotegaur",
  emailFrom: "CanaryZpFromAddrMarten",
  emlFile: "CanaryZpEmlFileQuagga",
  workflowId: "wf-canaryzpworkflowidhyrax",
  workflowStepPath: "CanaryZpWorkflowStepPathAoudad",
  exportFile: "CanaryZpExportFileUrial",
  workspaceId: "canaryzpworkspaceidmara",
  actionDetail: "CanaryZpActionDetailCaracal",
  rewritten: "CanaryZpRewriteBytesSifaka",
  seenBytes: "CanaryZpSeenBytesGerenuk",
  missionStep: "CanaryZpMissionStepTitleDrill",
  missionCommand: "CanaryZpMissionCommandColugo",
  episodeSummary: "CanaryZpEpisodeSummaryOlingo",
} as const;

/** Canaries of the writers `exerciseUnreached` adds. */
export const UNREACHED_CANARY = {
  traceSaid: "CanaryZpTraceSaidBinturong",
  traceReply: "CanaryZpTraceReplyCuscus",
  traceCorrected: "CanaryZpTraceCorrectedFossa",
  skillName: "CanaryZpSkillNameKinkajou",
  skillArg: "CanaryZpSkillArgPotto",
  mcpServerId: "canaryzpmcpservertarsier",
  mcpToolName: "canaryzp_tool_galago",
  mcpToolDescription: "CanaryZpMcpToolDescriptionSaola",
  timelineApp: "CanaryZpTimelineAppDugong",
  timelineTitle: "CanaryZpTimelineTitleManatee",
  distillText: "CanaryZpDistillTextAxolotl",
  dreamFact: "CanaryZpDreamFactQuetzal",
} as const;

/** Clock times she is handed, each one of a kind, in years no test run happens in. */
export const CANARY_TIME = {
  episode: "2031-07-19T03:27:41.123Z",
  action: "2032-08-20T04:28:42.234Z",
  connector: "2033-09-21T05:29:43.000Z",
  orderCreated: "2034-10-22T06:30:44.345Z",
  // An order ends within a week of being made, or it is taken for one that was edited.
  orderExpires: "2034-10-25T07:31:45.456Z",
  game: "2036-01-24T08:32:46.000Z",
  memoryValidFrom: "2037-02-25T09:33:47.567Z",
  mutation: "2038-03-26T10:34:48.678Z",
} as const;

/**
 * Words her program writes for what the user did or what was seen: the kind of an episode,
 * of a note, of an audit entry; where a note came from. Long enough not to turn up by chance
 * in ciphertext.
 */
export const KIND_CANARIES = [
  "contextual_event",
  "memory_mutation",
  "tool_disclosure",
  "content_seen",
  "owner_direct",
  "agent_inferred",
  "outside_tainted",
  "preference",
] as const;

export interface Exercised {
  /** More to look for, known only once she ran: this device's sync id, ids before they were keyed. */
  needles: string[];
  snapshotId: string;
  overwritten: string;
  /** What must still be readable through her after a restart, a key change, a restore. */
  expectBack: {
    memoryId: string;
    episodeId: number;
    orderId: string;
  };
}

export interface ExerciseOptions {
  /** Called at points along the way, some of them while she is in the middle of something. */
  checkpoint?: (label: string) => Promise<void>;
}

/**
 * Whether `exerciseDaemon` can run on this platform. It makes an isolated workspace, and only
 * Linux has a backend for one (`DEFAULT_WORKSPACE_BACKENDS`): on Windows and macOS
 * `workspace.create` is refused with WorkspaceUnavailableError, as designed. Where a backend
 * could run but is missing (Linux without Xvfb or KWin), the exercise still fails.
 */
export const EXERCISE_CAN_RUN_HERE =
  (DEFAULT_WORKSPACE_BACKENDS[process.platform] ?? []).length > 0;

/**
 * Uses as much of her as can be reached without a model or the network, with canaries in
 * everything a user would bring: words, names, paths, clock times, kinds, device ids.
 */
export async function exerciseDaemon(
  daemon: AstraDaemon,
  rig: Rig,
  options: ExerciseOptions = {},
): Promise<Exercised> {
  const checkpoint = options.checkpoint ?? (() => Promise.resolve());
  const brain = daemon.getBrain();
  const recall = daemon.getRecall();
  const memory = daemon.getMemoryStore();
  const episodic = daemon.getEpisodicGraph();
  const actions = daemon.getActionLog();
  const orders = daemon.getStandingOrders();
  const games = daemon.getGameWatch();
  const { bridge } = daemon.ensureSyncSubsystem();
  const costAudit = daemon.getSafetyHandle()?.costAudit;
  const recorder = daemon.getWorkflowRecorder();
  if (
    !brain ||
    !recall ||
    !memory ||
    !episodic ||
    !actions ||
    !orders ||
    !games ||
    !costAudit ||
    !recorder
  ) {
    throw new Error("The daemon did not start every service the exercise needs.");
  }
  const needles: string[] = [];

  // A stand-in for the embedding model: nothing is downloaded, and the vectors are known.
  (recall.embedder as { embed: (texts: readonly string[]) => Promise<Float32Array[]> }).embed = (
    texts,
  ) => Promise.resolve(texts.map(() => Float32Array.from([1234.5, -8765.25, 4242.5, -1717.75])));
  const script = scriptModel(daemon);
  const turn = async (
    said: string,
    work: (functions: Prompted["functions"]) => Promise<void>,
  ): Promise<void> => {
    script.onPrompt = async ({ functions }) => {
      await work(functions);
      return `Done, ${CANARY.reply}.`;
    };
    if (!brain.send(said)) throw new Error("Her Brain did not take the message.");
    await brain.whenIdle();
  };

  // Her settings, with what a user puts in them: how she addresses him and what she is
  // called, a calendar file, MCP servers, what a plugin connects to and with which token,
  // a search key, and his yes to two helper models (nothing here uses either).
  await mkdir(join(rig.root, "connector-src"), { recursive: true });
  const calendar = join(rig.root, "connector-src", `${CANARY.calendarFile}.ics`);
  await writeFile(calendar, "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n");
  const config = daemon.getConfigStore();
  await config.update({
    character: {
      ...config.value.character,
      userAddress: CANARY.userAddress,
      displayName: CANARY.displayName,
      source: "custom",
      wakeAliasMigrated: true,
    },
    agenda: {
      ...config.value.agenda,
      calendars: [{ name: CANARY.calendarName, source: calendar }],
    },
    mcp: {
      servers: [
        {
          id: CANARY.mcpLocalId,
          transport: "stdio",
          enabled: false,
          command: `/opt/${CANARY.mcpCommand}/bin/server`,
          args: [`--vault=${CANARY.mcpArg}`],
          readOnlyAutoAllow: false,
        },
        {
          id: CANARY.mcpRemoteId,
          transport: "http",
          enabled: false,
          url: `http://127.0.0.1:9/${CANARY.mcpUrl}/mcp`,
          headers: { Authorization: `Bearer ${CANARY.mcpHeader}` },
          requireOAuth: false,
          readOnlyAutoAllow: false,
        },
      ],
    },
    wave2: {
      ...config.value.wave2,
      pluginConnections: {
        "home-assistant-mqtt": {
          destinations: ["127.0.0.1:8123"],
          settings: {
            url: `http://127.0.0.1:9/${CANARY.pluginUrl}`,
            token: CANARY.pluginToken,
            rooms: [CANARY.pluginList],
            retries: 3,
          },
        },
      },
    },
    helperModels: { ...config.value.helperModels, whisper: true, florence2: true },
    search: { ...config.value.search, braveApiKey: CANARY.braveKey },
  });
  await checkpoint("after her settings were changed");

  // The keys and small state files: an exclusion rule, a signed workflow, the Station with
  // a paired device and a sign-in, her key for another machine, an A2A message, a search.
  // (Before she reads anything from outside: after that she takes no A2A message.)
  const used = await useEverything(daemon);
  needles.push(...canaryNeedles(used), ACCOUNT_PASSWORD);

  // A phone paired with the Station signs in and sends what waited in its outbox.
  const station = daemon.getReach()?.station;
  if (!station) throw new Error("The Station is not open.");
  const port = config.value.devices.stationPort;
  const fingerprint = station.fingerprint() ?? "";
  const paired = await askStation(
    port,
    fingerprint,
    "/pair",
    {},
    {
      code: station.beginPairing().code,
      name: CANARY.phoneName,
    },
  );
  const phone = { Authorization: `Bearer ${String(paired.json["token"] ?? "")}` };
  const signedIn = await askStation(port, fingerprint, "/sign-in", phone, {
    username: ACCOUNT_NAME,
    password: ACCOUNT_PASSWORD,
  });
  script.onPrompt = () => Promise.resolve(`Noted, ${CANARY.reply}.`);
  const said = await askStation(
    port,
    fingerprint,
    "/say",
    { ...phone, "X-Session": String(signedIn.json["session"] ?? "") },
    { text: `From the phone: ${CANARY.phoneSaid}.` },
  );
  if (said.status !== 202) {
    throw new Error(`The Station did not take what the phone sent (${said.status}).`);
  }
  await brain.whenIdle();

  // A stretch of sound from a voice satellite, turned into words (by the stand-in).
  const heard = await daemon.hearSpeech(Buffer.alloc(32_000, 1), {
    rate: 16_000,
    width: 2,
    channels: 1,
  });
  if (!heard.text.includes(CANARY.heard)) throw new Error("She did not hear the sound.");

  // Turns: she remembers two notes with her tool, forgets one, overwrites a file (an undo
  // copy is made), and reads one (the cost audit records what she saw). The folder is looked
  // at in the middle of the first, while she is busy with it.
  await turn(`Hello, ${CANARY.said} here. Please remember this.`, async (functions) => {
    await functions["remember"]?.handler({ kind: "fact", text: `It is ${CANARY.remembered}.` });
    await functions["remember"]?.handler({ kind: "fact", text: `${CANARY.forgotten} passes.` });
    await checkpoint("in the middle of a turn, while she is busy");
  });
  const toForget = memory.search(CANARY.forgotten, 5)[0];
  if (!toForget) throw new Error("The remember tool did not save the second note.");
  await recall.warm();
  await turn(`Forget the passing note, ${CANARY.said}.`, async (functions) => {
    await functions["forget"]?.handler({ id: toForget.id });
  });
  const overwritten = join(rig.workspace, `${CANARY.overwrittenName}.txt`);
  await writeFile(overwritten, `${CANARY.overwrittenText}\n`);
  await turn("Rewrite the draft please.", async (functions) => {
    await functions["write_file"]?.handler({ path: overwritten, content: `${CANARY.rewritten}\n` });
  });
  const snapshotId = actions
    .query({ tool: "write_file" })
    .find((a) => typeof a.snapshotId === "string")?.snapshotId;
  if (!snapshotId) throw new Error("The write was not recorded with an undo copy.");
  const seen = join(rig.workspace, `${CANARY.seenFile}.txt`);
  await writeFile(seen, `${CANARY.seenBytes}\n`);
  await turn("Read the other file please.", async (functions) => {
    await functions["read_file"]?.handler({ path: seen });
  });

  // Notes with what a user gives them: a namespace, a time they hold from, a subject.
  const saved = await memory.save({
    kind: "preference",
    text: `${CANARY.subject} prefers tea`,
    namespace: CANARY.namespace,
    validFrom: CANARY_TIME.memoryValidFrom,
  });
  await memory.addOwnerRule(`Never mention ${CANARY.ownerRule}.`, {
    actor: "human_owner",
    ownerConfirmed: true,
  });

  // Her episodes, the record of what she did, a standing order, a game played.
  const episodeId = episodic.recordEpisode({
    at: CANARY_TIME.episode,
    kind: "contextual_event",
    contextBucket: buildContextBucket({ mode: "coding", app: CANARY.episodeApp, hour: 10 }),
    activeApp: CANARY.episodeApp,
    mode: "coding",
    summary: CANARY.episodeSummary,
    actionKey: CANARY.actionKey,
    sourceTurnId: CANARY.sourceTurn,
    context: {
      windowTitle: `${CANARY.windowTitle} - editor`,
      fileUri: `file:///home/user/${CANARY.windowTitle}.md`,
    },
  });
  // A fact that changes: the old one is closed, an edge joins the two, an episode says why.
  for (const value of [CANARY.factValue, `${CANARY.factValue}Two`]) {
    await memory.applyPreferenceMutation({
      subject: "user",
      field: "employer",
      value,
      source_event: { turnId: CANARY.sourceTurn, at: CANARY_TIME.mutation },
    });
  }
  episodic.recordReaction(episodeId, { kind: "acted", delayMs: 500 });
  actions.add({
    at: CANARY_TIME.action,
    tool: CANARY.tool,
    detail: CANARY.actionDetail,
    outcome: "done",
    asked: false,
    by: "her",
  });
  const orderDeps = (orders as unknown as { deps: Record<string, unknown> }).deps;
  orderDeps["read"] = () => Promise.resolve({ ok: true, text: CANARY.orderBaseline });
  orderDeps["mayLook"] = () => Promise.resolve(true);
  const orderId = "w-c0ffee";
  await orders.add({
    id: orderId,
    title: CANARY.orderTitle,
    check: {
      kind: "command",
      where: "here",
      whereName: "this PC",
      target: "",
      command: `cat /tmp/${CANARY.orderCommand}`,
    },
    tellWhen: "contains",
    value: CANARY.orderValue,
    everyMinutes: 5,
    repeat: true,
    createdAt: CANARY_TIME.orderCreated,
    expiresAt: CANARY_TIME.orderExpires,
    baseline: null,
    held: null,
    lastCheckedAt: null,
    paused: false,
  });
  let seenGame: string | null = CANARY.game;
  let clock = Date.parse(CANARY_TIME.game);
  const gameOptions = (games as unknown as { options: Record<string, unknown> }).options;
  gameOptions["look"] = () => Promise.resolve(seenGame);
  gameOptions["now"] = () => new Date((clock += 60_000));
  await games.look();
  await games.look();
  seenGame = null;
  await games.look();
  await games.look();

  // Her lists.
  const tomorrow = new Date(Date.now() + 86_400_000);
  await daemon.getReminders()?.add(CANARY.reminder, tomorrow);
  await daemon.getAgenda()?.add(CANARY.agenda, tomorrow, null, false);
  const planned = planMission(
    {
      title: CANARY.mission,
      notBefore: tomorrow.toISOString(),
      steps: [{ title: CANARY.missionStep, command: `echo ${CANARY.missionCommand}` }],
    },
    [],
    new Date(),
  );
  if ("problem" in planned) throw new Error(planned.problem);
  await daemon.getMissionBoard()?.add(planned.mission);
  await daemon.getMissionBoard()?.whenSaved();
  await (daemon as unknown as { routines: RoutineWatch }).routines.note(
    CANARY.routineId,
    CANARY.routine,
    new Date().toISOString(),
  );
  await daemon.getOfflineCoordinator()?.enqueueDeferredJob({
    kind: "web_request",
    payload: { url: `https://example.invalid/${CANARY.outbox}` },
  });

  // An email a connector brings in, with a time of its own. The folder is looked at while
  // the connector is still taking it in.
  const emlPath = join(rig.root, "connector-src", `${CANARY.emlFile}.eml`);
  await mkdir(join(rig.root, "connector-src"), { recursive: true });
  await writeFile(
    emlPath,
    `From: ${CANARY.emailFrom}@local.test\r\nSubject: ${CANARY.connectorSubject}\r\nDate: ${new Date(CANARY_TIME.connector).toUTCString()}\r\n\r\nThe ${CANARY.connectorBody} is here.`,
  );
  await rpc(daemon, "connectors.enable", {
    kind: "email",
    scopePromptConfirmed: true,
    sources: [emlPath],
  });
  const ingesting = rpc(daemon, "connectors.ingest", { kind: "email" });
  await checkpoint("while a connector takes an email in");
  await ingesting;

  // The cost audit: something disclosed to a named peer, for a named task.
  costAudit.record({
    taskId: CANARY.auditTask,
    kind: "tool_disclosure",
    disclosedDataKinds: ["remote"],
    disclosedTargets: [CANARY.auditTarget],
  });

  // Sync: her notes are put up for her other devices, one is forgotten afterwards (a forget
  // is kept under this device's id), and a device is revoked (kept under that device's id).
  needles.push(daemon.getSyncEngine()?.nodeId ?? "");
  await bridge.pushLocalChanges();
  const passing = await memory.save({ kind: "fact", text: `${CANARY.forgotten} again` });
  await bridge.pushLocalChanges();
  await memory.forget(passing.memory.id);
  await bridge.pushLocalChanges();
  bridge.revokeDevice(CANARY.peerNode);

  // A recorded workflow, exported to her own folder; a workspace with a file in it.
  await recorder.startRecording({ id: CANARY.workflowId, name: CANARY.workflow });
  await recorder.recordStep({
    id: "read-note",
    tool: "read_file",
    args: { path: `${CANARY.workflowStepPath}.md` },
    capability: "fs.read",
  });
  await recorder.save(await recorder.stopRecording());
  await rpc(daemon, "workflow.export", {
    workflowId: CANARY.workflowId,
    outputPath: `${CANARY.exportFile}.json`,
  });
  const workspace = (await rpc(daemon, "workspace.create", { id: CANARY.workspaceId })) as {
    profileDir?: string;
  };
  if (workspace.profileDir) {
    await writeFile(join(workspace.profileDir, `${CANARY.workspaceFile}.txt`), "in a workspace");
  }
  await memory.save({ kind: "fact", text: `${CANARY.exported} likes figs` });

  await daemon.getTraceFile().whenWritten();
  await daemon.getTrainingSink().whenWritten();
  await new Promise((r) => setTimeout(r, 50));
  await checkpoint("at the end of the exercise");
  return {
    needles: needles.filter(Boolean),
    snapshotId,
    overwritten,
    expectBack: { memoryId: saved.memory.id, episodeId, orderId },
  };
}

/** Every canary the exercise plants, as bytes to look for. */
export function allNeedles(exercised: Partial<Exercised> & Pick<Exercised, "needles">): Needle[] {
  return textNeedles([
    ...Object.values(CANARY),
    CANARY.episodeApp.toLowerCase(),
    ...Object.values(UNREACHED_CANARY),
    ...Object.values(CANARY_TIME),
    // The same times without their fraction, as a date header or a file name would carry them.
    ...Object.values(CANARY_TIME).map((time) => time.slice(0, 19)),
    ...Object.values(CANARY_TIME).map((time) => String(Date.parse(time))),
    ...Object.values(CANARY_TIME).map((time) => String(Math.floor(Date.parse(time) / 1000))),
    ...KIND_CANARIES,
    ...exercised.needles,
  ]);
}

// ---------- the writers the exercise above leaves out ----------

const runFile = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** A stdio MCP server with one tool, as a stand-in for a real one: it answers and does nothing. */
async function standInMcpServer(dir: string): Promise<string> {
  const script = join(dir, "zp-mcp-server.cjs");
  await writeFile(
    script,
    `
    const rl = require("node:readline").createInterface({ input: process.stdin });
    const reply = (id, result) =>
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.id === undefined) return;
      if (msg.method === "initialize") {
        reply(msg.id, {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "zp" },
        });
      } else if (msg.method === "tools/list") {
        reply(msg.id, {
          tools: [
            {
              name: ${JSON.stringify(UNREACHED_CANARY.mcpToolName)},
              description: ${JSON.stringify(UNREACHED_CANARY.mcpToolDescription)},
              inputSchema: { type: "object", properties: {} },
              annotations: { readOnlyHint: true },
            },
          ],
        });
      } else {
        reply(msg.id, {});
      }
    });
    `,
    "utf8",
  );
  return script;
}

function trace(overrides: Partial<TurnTrace>): TurnTrace {
  return {
    at: new Date().toISOString(),
    kind: "user",
    said: UNREACHED_CANARY.traceSaid,
    spoken: false,
    brain: "Standard (9B)",
    offered: ["check_notes"],
    calls: [
      {
        tool: "check_notes",
        input: JSON.stringify({ query: UNREACHED_CANARY.traceSaid }),
        outcome: "done",
        result: UNREACHED_CANARY.traceReply,
        asked: false,
        ms: 12,
      },
    ],
    reply: UNREACHED_CANARY.traceReply,
    checks: [],
    withheld: false,
    ms: { whole: 55, firstWord: 20, llm: 45, tools: 10 },
    tokens: { read: 120, written: 18, held: 138, prompt: 120 },
    ...overrides,
  };
}

export interface Unreached {
  /** Names (relative to the data folder) each writer must have left, so a silent one is noticed. */
  present: RegExp[];
  /** What the second program on her.db saw: it must have opened the notes. */
  secondOpen: { memories: number };
}

/**
 * The writers `exerciseDaemon` does not reach, each driven as far as it can be without a
 * model, the network, Electron or the GPU:
 * - the jobs her background timers run, called as the timers would call them (and the screen
 *   timeline, which keeps what it sees in memory);
 * - the record of replies and the examples set aside from them (`keepTraces`);
 * - a skill she compiled;
 * - an enabled MCP server (a stand-in on stdio), whose tools are pinned;
 * - the CLI's `memory export --out` and `npm run export-pairs -- --out`, both pointed into
 *   the data folder, both of which must refuse;
 * - a second program opening her.db as the MCP server does, while she runs.
 */
export async function exerciseUnreached(
  daemon: AstraDaemon,
  rig: Rig,
  options: ExerciseOptions = {},
): Promise<Unreached> {
  const checkpoint = options.checkpoint ?? (() => Promise.resolve());
  const present: RegExp[] = [];

  // The record of each reply, and the examples set aside from them, as kept when asked.
  const config = daemon.getConfigStore();
  await config.update({ keepTraces: true });
  const traces = daemon.getTraceFile();
  const sink = daemon.getTrainingSink();
  const turns = [
    trace({}),
    trace({
      brain: "Small (4B)",
      checks: [{ found: "claimed", did: "again" }],
      calls: [],
    }),
    trace({ kind: "again", brain: "Small (4B)", reply: UNREACHED_CANARY.traceCorrected }),
  ];
  for (const turn of turns) {
    traces.append(turn);
    sink.record(turn);
  }
  await traces.whenWritten();
  await sink.whenWritten();
  present.push(/^traces\.enc$/, /^training-sft\.enc$/, /^training-pairs\.enc$/);

  // The record of a repair she tried, written before the fix ran.
  const repairs = new RepairJournal(join(rig.dataDir, "repairs.jsonl"));
  const dataKey = dataKeysOf(rig).at(-1);
  if (!dataKey) throw new Error("The test's keyring holds no data key.");
  await repairs.useEncryptedStore(new EncryptedStore({ dataDir: rig.dataDir, key: dataKey }));
  await repairs.append({ t: "host-start", host: "daemon", at: 1 });
  await repairs.whenSaved();
  present.push(/^repairs\.enc$/);

  // A skill she compiled from what she did.
  const skills = daemon.getCompiledSkills();
  if (!skills) throw new Error("The daemon has no compiled skills.");
  const at = new Date().toISOString();
  const skill: CompiledSkill = {
    id: "zp-compiled-skill",
    name: UNREACHED_CANARY.skillName,
    slug: "zp-compiled-skill",
    description: `Opens ${UNREACHED_CANARY.skillName}`,
    params: [],
    steps: [
      {
        tool: "open_app",
        argsTemplate: { name: UNREACHED_CANARY.skillArg },
        capability: "apps",
      },
    ],
    requiredCapabilities: ["apps"],
    status: "proposed",
    verifiedRuns: 0,
    createdAt: at,
    updatedAt: at,
    ratifiedAt: null,
    driftReason: null,
    sayings: [],
  };
  await skills.propose(skill);
  present.push(/^compiled-skills\.enc$/);

  // An MCP server the user enabled: a stand-in on stdio. Her tool pins are written.
  const hub = daemon.getMcpHub();
  if (!hub) throw new Error("The daemon built no MCP hub.");
  const server: McpServerConfigInput = {
    id: UNREACHED_CANARY.mcpServerId,
    name: UNREACHED_CANARY.mcpServerId,
    transport: "stdio",
    enabled: true,
    command: process.execPath,
    args: [await standInMcpServer(rig.root)],
  };
  const synced = await hub.syncServers([server]);
  if (!synced.connected.includes(UNREACHED_CANARY.mcpServerId)) {
    throw new Error(`The stand-in MCP server did not connect: ${JSON.stringify(synced)}`);
  }
  present.push(/^mcp-tools\.lock\.enc$/);
  await checkpoint("with an MCP server connected");

  // The screen timeline: what it sees is kept in memory only.
  await rpc(daemon, "connectors.enable", {
    kind: "screen_timeline",
    scopePromptConfirmed: true,
  }).catch(() => undefined);
  const timeline = (
    daemon as unknown as {
      connectors?: { screenTimeline?: { recordActivity(entry: unknown): Promise<unknown> } };
    }
  ).connectors?.screenTimeline;
  await timeline
    ?.recordActivity({
      app: UNREACHED_CANARY.timelineApp,
      title: UNREACHED_CANARY.timelineTitle,
      timestamp: new Date().toISOString(),
    })
    .catch(() => undefined);

  // The jobs her background timers run, called as the timers call them.
  const memory = daemon.getMemoryStore();
  await memory?.save({ kind: "fact", text: `${UNREACHED_CANARY.dreamFact} is a fact` });
  await daemon.getReminders()?.start();
  await daemon.getMissionBoard()?.load();
  await daemon.getStandingOrders()?.start();
  daemon.getStandingOrders()?.dispose();
  await daemon.getGameWatch()?.start();
  await daemon.getAgendaWatch()?.look();
  await daemon.getRecall()?.warm();
  const offline = daemon.getOfflineCoordinator() as unknown as {
    probeConnectivity?: () => Promise<boolean>;
    checkConnectivity(options?: { forceProbe?: boolean }): Promise<unknown>;
  } | null;
  if (offline) {
    // A stand-in for the network: never reached.
    offline.probeConnectivity = () => Promise.resolve(false);
    await offline.checkConnectivity({ forceProbe: true });
  }
  const dreamer = daemon.getMemoryDreamer();
  const dreamt = await dreamer?.dream({
    enabled: true,
    localOnly: true,
    inferenceLocalityLeavesMachine: false,
    userAway: true,
    gameActive: false,
    conversationActive: false,
    idleMinutes: 120,
    minIdleMinutes: 30,
    idleSignal: "desktop",
    onAcPower: true,
    gpuTempC: 40,
    cpuThrottled: false,
    vramYielded: false,
  });
  if (!dreamt?.ran) throw new Error(`Her dreaming did not run: ${dreamt?.reason ?? "no dreamer"}`);
  await daemon.getStartupGuard()?.markBootHealthy();
  present.push(
    /^reminders\.enc$/,
    /^missions\.enc$/,
    /^offline-outbox\.enc$/,
    /^startup-state\.json$/,
  );
  await checkpoint("after the jobs her timers run");

  // The CLI's exports, pointed into the data folder: both refuse, and write nothing. The CLI
  // finds her data folder as it does for a user who keeps it in a place of their own.
  const cli = async (...args: string[]): Promise<{ code: number; stderr: string }> => {
    let stderr = "";
    const before = process.env["ASTRA_NAVI_DATA_DIR"];
    process.env["ASTRA_NAVI_DATA_DIR"] = rig.dataDir;
    try {
      const code = await runCli(args, {
        stdout: { write: () => true },
        stderr: { write: (text: string) => ((stderr += text), true) },
        createClient: () =>
          new DaemonIpcClient({
            socketPath: join(rig.dataDir, "daemon.sock"),
            tokenFile: ipcTokenFile(rig),
          }),
      });
      return { code, stderr };
    } catch (error) {
      return { code: 1, stderr: error instanceof Error ? error.message : String(error) };
    } finally {
      if (before === undefined) delete process.env["ASTRA_NAVI_DATA_DIR"];
      else process.env["ASTRA_NAVI_DATA_DIR"] = before;
    }
  };
  const intoData = join(rig.dataDir, "notes-export.json");
  const refused = await cli("memory", "export", "--out", intoData);
  if (refused.code === 0 || !/inside Astra Navi's data folder/.test(refused.stderr)) {
    throw new Error(
      `astra memory export --out into the data folder was not refused: ${refused.stderr}`,
    );
  }
  const allowed = join(rig.root, "notes-export.json");
  const exported = await cli("memory", "export", "--out", allowed);
  if (exported.code !== 0 || !existsSync(allowed)) {
    throw new Error(`astra memory export --out elsewhere did not write: ${exported.stderr}`);
  }
  const plainTraces = join(rig.root, "plain-traces.jsonl");
  await writeFile(plainTraces, `${JSON.stringify(trace({}))}\n`);
  const env: NodeJS.ProcessEnv = { ...process.env, ASTRA_NAVI_DATA_DIR: rig.dataDir };
  env["ASTRA_NAVI_PASSPHRASE"] = "zp-export-pairs-not-a-secret";
  let pairsRefused = false;
  try {
    await runFile(
      process.execPath,
      [
        join(REPO_ROOT, "scripts", "export-pairs.ts"),
        "--traces",
        plainTraces,
        "--out",
        join(rig.dataDir, "pairs-export.jsonl"),
      ],
      { cwd: REPO_ROOT, env },
    );
  } catch (error) {
    const failed = error as { code?: number; stderr?: string };
    pairsRefused = failed.code !== 0 && /inside Astra Navi's data folder/.test(failed.stderr ?? "");
    if (!pairsRefused) {
      throw new Error(`export-pairs failed otherwise: ${failed.stderr ?? ""}`, { cause: error });
    }
  }
  if (!pairsRefused) throw new Error("export-pairs --out into the data folder was not refused.");

  // A second program opening her.db as the MCP server does, while she runs.
  const key = dataKeysOf(rig).at(-1);
  if (!key) throw new Error("The test's keyring holds no data key.");
  const opened = await runFile(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
      const { EncryptedStore } = await import(${JSON.stringify(join(REPO_ROOT, "src", "core", "encryptedStore.ts"))});
      const { McpServer } = await import(${JSON.stringify(join(REPO_ROOT, "src", "core", "mcpServer.ts"))});
      const dataDir = process.env.ZP_DATA_DIR;
      const encryptedStore = new EncryptedStore({ dataDir, key: Buffer.from(process.env.ZP_KEY, "hex") });
      const server = new McpServer({ dataDir, encryptedStore, transport: "stdio" });
      await server["ensureStoresLoaded"]();
      const memories = server["memory"].all().length;
      await server.close();
      process.stdout.write(JSON.stringify({ memories }));
      `,
    ],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, ZP_DATA_DIR: rig.dataDir, ZP_KEY: key.toString("hex") },
    },
  );
  const secondOpen = JSON.parse(opened.stdout) as { memories: number };
  await checkpoint("after a second program opened her.db");
  return { present, secondOpen };
}

/** What `readBack` must return on any data folder the exercise was run on. */
export const EXPECT_BACK = {
  memoryNamespace: CANARY.namespace as string,
  memoryValidFrom: CANARY_TIME.memoryValidFrom as string,
  ownerRules: [`Never mention ${CANARY.ownerRule}.`],
  episode: {
    at: CANARY_TIME.episode as string,
    kind: "contextual_event",
    activeApp: CANARY.episodeApp as string,
    sourceTurnId: CANARY.sourceTurn as string,
    windowTitle: `${CANARY.windowTitle} - editor`,
  },
  episodesOfTheTurn: ["contextual_event", "memory_mutation", "memory_mutation"],
  thresholdSamples: 1,
  employer: [`${CANARY.factValue}Two`],
  orders: [[CANARY.orderTitle as string, CANARY_TIME.orderCreated, CANARY_TIME.orderExpires]],
  games: [CANARY.game as string],
  action: { at: CANARY_TIME.action as string, by: "her", asked: false },
  actionChain: true,
  connector: [["email", CANARY_TIME.connector as string, CANARY.connectorSubject as string]],
  disclosed: [[CANARY.auditTarget as string]],
  auditChain: true,
};

/** The same things, read through her on a running daemon: what a user would still have. */
export async function readBack(
  daemon: AstraDaemon,
  exercised: Pick<Exercised, "expectBack">,
): Promise<typeof EXPECT_BACK> {
  const memory = daemon.getMemoryStore();
  const episodic = daemon.getEpisodicGraph();
  const actions = daemon.getActionLog();
  const costAudit = daemon.getSafetyHandle()?.costAudit;
  if (!memory || !episodic || !actions || !costAudit) {
    throw new Error("The daemon did not start every service the read-back needs.");
  }
  // With background timers off these two are read in by hand, as their timers would.
  const orders = daemon.getStandingOrders();
  await orders?.start();
  orders?.dispose();
  await (daemon.getGameWatch() as unknown as { load(): Promise<void> } | null)?.load();
  const note = memory.get(exercised.expectBack.memoryId);
  const episode = episodic.getEpisode(exercised.expectBack.episodeId);
  const action = actions.query({ tool: CANARY.tool })[0];
  const found = (await rpc(daemon, "connectors.search", { query: CANARY.connectorBody })) as {
    results: { title?: string; timestamp: string; sourceKind: string }[];
  };
  return {
    memoryNamespace: note?.namespace ?? "",
    memoryValidFrom: note?.validFrom ?? "",
    ownerRules: memory.ownerRules().map((rule) => rule.text),
    episode: {
      at: episode?.at ?? "",
      kind: episode?.kind ?? "",
      activeApp: episode?.activeApp ?? "",
      sourceTurnId: episode?.sourceTurnId ?? "",
      windowTitle: episode?.context?.windowTitle ?? "",
    },
    episodesOfTheTurn: episodic.listByTurn(CANARY.sourceTurn).map((e) => e.kind),
    thresholdSamples: episodic.thresholdsFor(
      buildContextBucket({ mode: "coding", app: CANARY.episodeApp, hour: 10 }),
    ).sampleCount,
    employer: memory
      .all()
      .filter((m) => m.subject === "user" && m.field === "employer")
      .map((m) => m.value ?? ""),
    orders: (orders?.list() ?? []).map((o) => [o.title, o.createdAt, o.expiresAt]),
    games: (daemon.getGameWatch()?.log() ?? []).map((sitting) => sitting.game),
    action: { at: action?.at ?? "", by: action?.by ?? "", asked: action?.asked ?? true },
    actionChain: actions.verifyChain().ok,
    connector: found.results.map((item) => [item.sourceKind, item.timestamp, item.title ?? ""]),
    disclosed: costAudit.query({ taskId: CANARY.auditTask }).map((e) => e.disclosedTargets),
    auditChain: costAudit.verifyChain().ok,
  };
}

/**
 * Audits encrypted auxiliary SQLite stores (`procedural-skills.db`, `visual-episodic.db`):
 * every sealed text column must open with one of `dataKeys` under its row-bound context,
 * and every sealed vector blob must open via `openVectorBytes`.
 */
function auditAuxEncryptedDb(
  dbPath: string,
  dir: string,
  dataKeys: readonly Buffer[],
): string[] {
  const problems: string[] = [];
  const openers = openersFor(dataKeys, dir);
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>;
    const allowedTables = new Set([
      "procedural_skills",
      "procedural_skill_digest_stats",
      "visual_compartment_meta",
      "visual_episodes",
    ]);
    for (const { name } of tables) {
      if (!allowedTables.has(name)) {
        problems.push(`unexpected table "${name}"`);
        continue;
      }
      if (name === "procedural_skills") {
        const rows = db
          .prepare("SELECT row_key, payload_enc, vector_enc FROM procedural_skills")
          .all() as Array<{ row_key: string; payload_enc: string; vector_enc: Uint8Array | null }>;
        for (const r of rows) {
          const ctx = `proc_skill:${r.row_key}`;
          const ok = openers.some((o) => {
            try {
              o.openSealedField(r.payload_enc, ctx);
              return true;
            } catch {
              return false;
            }
          });
          if (!ok) problems.push(`procedural_skills.payload_enc failed to open for ${r.row_key}`);
          if (r.vector_enc instanceof Uint8Array && r.vector_enc.byteLength > 0) {
            const vecOk = openers.some((o) => openVectorBytes(o, r.vector_enc as Uint8Array) !== null);
            if (!vecOk) problems.push(`procedural_skills.vector_enc failed to open for ${r.row_key}`);
          }
        }
      } else if (name === "procedural_skill_digest_stats") {
        const rows = db
          .prepare("SELECT digest_row_key, stats_enc FROM procedural_skill_digest_stats")
          .all() as Array<{ digest_row_key: string; stats_enc: string }>;
        for (const r of rows) {
          const ctx = `proc_digest:${r.digest_row_key}`;
          const ok = openers.some((o) => {
            try {
              o.openSealedField(r.stats_enc, ctx);
              return true;
            } catch {
              return false;
            }
          });
          if (!ok) problems.push(`procedural_skill_digest_stats.stats_enc failed to open`);
        }
      } else if (name === "visual_compartment_meta") {
        const rows = db
          .prepare("SELECT meta_enc FROM visual_compartment_meta")
          .all() as Array<{ meta_enc: string }>;
        for (const r of rows) {
          const ok = openers.some((o) => {
            try {
              o.openSealedField(r.meta_enc, "visual_compartment_meta");
              return true;
            } catch {
              return false;
            }
          });
          if (!ok) problems.push(`visual_compartment_meta.meta_enc failed to open`);
        }
      } else if (name === "visual_episodes") {
        const rows = db
          .prepare("SELECT entry_key, payload_enc, vector_enc FROM visual_episodes")
          .all() as Array<{ entry_key: string; payload_enc: string; vector_enc: Uint8Array | null }>;
        for (const r of rows) {
          const ctx = `visual_episode:${r.entry_key}`;
          const ok = openers.some((o) => {
            try {
              o.openSealedField(r.payload_enc, ctx);
              return true;
            } catch {
              return false;
            }
          });
          if (!ok) problems.push(`visual_episodes.payload_enc failed to open for ${r.entry_key}`);
          if (r.vector_enc instanceof Uint8Array && r.vector_enc.byteLength > 0) {
            const vecOk = openers.some((o) => openVectorBytes(o, r.vector_enc as Uint8Array) !== null);
            if (!vecOk) problems.push(`visual_episodes.vector_enc failed to open for ${r.entry_key}`);
          }
        }
      }
    }
  } catch (err) {
    problems.push(`failed to open auxiliary SQLite DB: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore
    }
  }
  return problems;
}
