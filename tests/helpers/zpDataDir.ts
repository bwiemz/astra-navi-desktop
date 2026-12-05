import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TLSSocket } from "node:tls";
import type { ChatHistoryItem } from "node-llama-cpp";
import type { KeyringSecretBackend } from "../../src/core/encryptedStore.ts";
import type { LocalEngine } from "../../src/core/engine.ts";
import { buildContextBucket } from "../../src/core/episodic.ts";
import { planMission } from "../../src/core/missionPlan.ts";
import type { RoutineWatch } from "../../src/core/routines.ts";
import { AstraDaemon, type HearingTranscriber } from "../../src/daemon/runtime.ts";
import { ACCOUNT_NAME, ACCOUNT_PASSWORD, canaryNeedles, useEverything } from "./sealedKeysRig.ts";

/**
 * What the "nothing readable under the data folder" tests share: a daemon on a temporary
 * data folder with a keyring kept in memory, a broad use of her (turns with her tools, notes,
 * episodes, lists, a connector, sync, the cost audit, an undo copy, a workflow, a workspace,
 * her settings, the keys and small state of `sealedKeysRig.ts`, a phone at the Station, a
 * stretch of sound heard), and the three ways the result is checked: every file is a sealed envelope or on a short
 * list with a reason, every column of her.db holds only what its rule allows, and no canary
 * (text, clock time, kind, device id) is found in any byte.
 */

export const PROBE = {
  platform: "linux" as const,
  safeStorageAvailable: true,
  hasSecretService: true,
};

export function memoryKeyring(): KeyringSecretBackend & { map: Map<string, Buffer> } {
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

/** Stands in for the speech model: whatever sound she is sent, these are the words in it. */
const standInEars: HearingTranscriber = {
  transcribe: () => Promise.resolve(`She heard ${CANARY.heard}.`),
  modelMissing: () => false,
  rest: () => Promise.resolve(),
};

/**
 * With `ipc`, she also listens on her local socket, which a custom data folder holds. Her
 * Station, when it is opened, is on this computer only and announces itself to no one.
 */
export function newDaemon(rig: Rig, options: { ipc?: boolean } = {}): AstraDaemon {
  return new AstraDaemon({
    dataDirOverride: rig.dataDir,
    workspaceDirOverride: rig.workspace,
    startIpcServer: options.ipc === true,
    skipBackgroundTimers: true,
    keyring: rig.keyring,
    secretBackend: PROBE,
    stationOptions: { mdns: false, localAddresses: () => ["127.0.0.1"], passwordCost: 1 << 14 },
    hearingOverrides: { transcriber: standInEars },
  });
}

/**
 * One HTTPS request to the Station on this computer, as a paired phone makes it. The
 * certificate is self-signed, so it is checked against the fingerprint the Station shows.
 */
function askStation(
  port: number,
  fingerprint: string,
  path: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const outgoing = request(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path,
        rejectUnauthorized: false,
        agent: false,
        headers: { ...headers, "Content-Type": "application/json" },
      },
      (response) => {
        const served = (response.socket as TLSSocket).getPeerCertificate().fingerprint256;
        if (served !== fingerprint) {
          reject(new Error(`The Station served another certificate: ${served}`));
          response.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          } catch {
            // not every answer is JSON
          }
          resolve({ status: response.statusCode ?? 0, json });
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
  // Her quarantined reader summarises what a file says with a session of its own.
  Object.assign(engine as unknown as Record<string, unknown>, {
    nativeLocalSession: () =>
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
      }),
  });
  return script;
}

// ---------- the files ----------

/** Every file under `dir` (not folders), as paths relative to it; sockets and links included. */
export function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (at: string, prefix: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(at, entry.name), rel);
      else out.push(rel);
    }
  };
  walk(dir, "");
  return out.sort();
}

/**
 * Why these bytes are not one of `EncryptedStore`'s sealed envelopes, or null when they are
 * one: the real format (AES-256-GCM, a 32-byte salt, a 12-byte nonce, a 16-byte tag, the
 * ciphertext, and nothing else but an optional context), whatever the file is called.
 */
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
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(env["ciphertext"])) return "ciphertext is not base64";
  const known = new Set(["version", "alg", "kdf", "salt", "iv", "tag", "ciphertext", "context"]);
  const extra = Object.keys(env).filter((key) => !known.has(key));
  return extra.length > 0 ? `unexpected fields: ${extra.join(", ")}` : null;
}

export interface Needle {
  label: string;
  bytes: Buffer;
}

export function textNeedles(values: readonly string[]): Needle[] {
  const out: Needle[] = [];
  for (const value of new Set(values)) {
    if (!value) continue;
    out.push({ label: value, bytes: Buffer.from(value, "utf8") });
    out.push({ label: `${value} (utf16le)`, bytes: Buffer.from(value, "utf16le") });
    out.push({
      label: `${value} (base64)`,
      bytes: Buffer.from(Buffer.from(value).toString("base64").replace(/=+$/, "")),
    });
    const escaped = JSON.stringify(value).slice(1, -1);
    if (escaped !== value) {
      out.push({ label: `${value} (json)`, bytes: Buffer.from(escaped, "utf8") });
    }
  }
  return out;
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
    for (const needle of needles) {
      if (buf.includes(needle.bytes)) hits.push(`${rel}: ${needle.label}`);
    }
  }
  return hits;
}

/**
 * A clock time written out, in the forms her code writes one: ISO 8601, or milliseconds as
 * a number of its own (not thirteen digits inside a longer run of hex or base64).
 */
const CLOCK_TIME =
  /(?:19|20)\d\d-[01]\d-[0-3]\dT[0-2]\d:[0-5]\d|(?<![0-9A-Za-z+/])1[5-9]\d{11}(?![0-9A-Za-z+/=])/g;

/** Every clock time readable in `bytes`, each once. */
export function clockTimesIn(bytes: Buffer): string[] {
  return [...new Set(bytes.toString("latin1").match(CLOCK_TIME) ?? [])];
}

// ---------- her.db, column by column ----------

/** What a column of her.db may hold. Anything else in it is reported. */
type ColumnRule =
  | "sealed" // a sealed field (`enc:v1:` and an envelope), or empty
  | "digest" // a keyed digest (`hm1:` and 64 hex), or empty
  | "chain" // a keyed digest, or the fixed first link of a chain
  | "blind" // blinded search tokens (`bt_` and 24 hex), separated by spaces
  | "vector" // a sealed vector
  | "integer" // a row id, a sequence number or a counter
  | "fixed" // one of a few words her program writes, the same on every machine
  | RegExp; // an id she made at random

const RANDOM_ID = {
  memory: /^[0-9a-f]{8}$/,
  rule: /^or-[0-9a-f]{8}$/,
  edge: /^edge-[0-9a-f]{10}$/,
  order: /^w-[0-9a-f]{6}$/,
  connectorItem: /^conn-k[0-9a-f]{24}$/,
  connectorSetAside: /^sa-[0-9a-f]{16}$/,
};

/** The words `fixed` columns may hold. */
const FIXED_WORDS: Record<string, RegExp> = {
  "brought_over.what": /^[a-z0-9][a-z0-9:._-]*$/,
  "memory_vectors.kind": /^(?:passage|statement)$/,
  "sync_tombstones.namespace": /^memory$/,
  "sync_applied.namespace": /^memory$/,
  "sqlite_sequence.name": /^[a-z_]+$/,
};

/**
 * Every table of her.db and what each of its columns may hold. A table or column that is
 * not here fails the audit: whoever adds one has to say what it holds.
 */
export const HER_DB_COLUMNS: Record<string, Record<string, ColumnRule>> = {
  turns: { id: "integer", said: "sealed", reply: "sealed", vector: "vector", meta: "sealed" },
  turn_words: { words: "blind" },
  actions: {
    id: "integer",
    tool: "sealed",
    detail: "sealed",
    outcome: "sealed",
    seq: "integer",
    prev_hash: "chain",
    entry_hash: "chain",
    approval_sig: "digest",
    meta: "sealed",
  },
  action_snapshots: { seq: "integer", meta: "sealed" },
  brought_over: { what: "fixed" },
  play_sessions: { id: "integer", game: "sealed", meta: "sealed" },
  play_open: { singleton: "integer", game: "sealed", meta: "sealed" },
  standing_orders: {
    id: RANDOM_ID.order,
    title: "sealed",
    check_json: "sealed",
    value: "sealed",
    baseline: "sealed",
    meta: "sealed",
  },
  episodes: {
    id: "integer",
    context_bucket: "sealed",
    active_app: "sealed",
    summary: "sealed",
    action_key: "sealed",
    source_turn_id: "digest",
    meta: "sealed",
  },
  episode_contexts: {
    episode_id: "integer",
    window_title: "sealed",
    file_uri: "sealed",
    calendar_event: "sealed",
    participants_json: "sealed",
    transcript_excerpt: "sealed",
    url: "sealed",
  },
  episode_feedback: { id: "integer", episode_id: "integer", meta: "sealed" },
  episode_thresholds: { context_bucket: "digest", meta: "sealed" },
  episode_words: { episode_id: "integer", words: "blind" },
  memory_facts: {
    id: RANDOM_ID.memory,
    subject: "sealed",
    field: "sealed",
    value: "sealed",
    text: "sealed",
    quarantine_reason: "sealed",
    meta: "sealed",
  },
  memory_edges: {
    id: RANDOM_ID.edge,
    source_entity: "sealed",
    relation: "sealed",
    target_entity: "sealed",
    fact_id: RANDOM_ID.memory,
    namespace: "sealed",
    meta: "sealed",
  },
  memory_words: { id: RANDOM_ID.memory, words: "blind" },
  // Only written when nothing seals her records; with a key it stays empty.
  memory_trigrams: { id: RANDOM_ID.memory, words: "blind" },
  memory_vectors: { id: RANDOM_ID.memory, kind: "fixed", hash: "digest", vector: "vector" },
  owner_rules: { id: RANDOM_ID.rule, text: "sealed", meta: "sealed" },
  connector_items: {
    id: RANDOM_ID.connectorItem,
    source_kind: "digest",
    source_uri: "sealed",
    title: "sealed",
    text: "sealed",
    tags_json: "sealed",
    metadata_json: "sealed",
    meta: "sealed",
  },
  connector_words: { id: RANDOM_ID.connectorItem, words: "blind" },
  connector_items_set_aside: {
    id: RANDOM_ID.connectorSetAside,
    source_kind: "digest",
    row: "sealed",
  },
  screen_timeline: {
    id: "integer",
    app: "sealed",
    title: "sealed",
    url: "sealed",
    path: "sealed",
    meta: "sealed",
  },
  sync_tombstones: { id: "digest", namespace: "fixed", origin_node_id: "digest", meta: "sealed" },
  sync_meta: { key: "digest", meta: "sealed" },
  sync_applied: {
    namespace: "fixed",
    origin_node_id: "digest",
    record_key: "digest",
    meta: "sealed",
  },
  sync_peer_copies: { origin_node_id: "digest", record_key: "digest", meta: "sealed" },
  cost_audit: {
    seq: "integer",
    seen_content_hash: "digest",
    seen_summary: "sealed",
    disclosed_targets: "sealed",
    prev_hash: "chain",
    entry_hash: "chain",
    meta: "sealed",
  },
  sqlite_sequence: { name: "fixed", seq: "integer" },
};

const SEALED_FIELD = /^enc:v1:([A-Za-z0-9+/]+={0,2})$/;
const KEYED_DIGEST = /^hm1:[0-9a-f]{64}$/;
const BLIND_TOKENS = /^(?:bt_[0-9a-f]{24})(?: bt_[0-9a-f]{24})*$/;
/** The first link of a hash chain: sixty-four zeros, the same in every install. */
const CHAIN_START = /^0{64}$/;

function breaksRule(rule: ColumnRule, key: string, value: unknown): string | null {
  if (value === null) return null;
  if (rule === "integer") return Number.isInteger(value) ? null : "is not an integer";
  if (rule === "vector") {
    if (!(value instanceof Uint8Array)) return "is not a blob";
    return Buffer.from(value.subarray(0, 5)).toString("utf8") === "anv1:"
      ? null
      : "is not a sealed vector";
  }
  if (typeof value !== "string") return `is a ${typeof value}`;
  if (value === "") return null;
  if (rule instanceof RegExp) return rule.test(value) ? null : "is not an id she made at random";
  if (rule === "fixed") {
    return FIXED_WORDS[key]?.test(value) === true ? null : "is not one of her program's words";
  }
  if (rule === "digest") return KEYED_DIGEST.test(value) ? null : "is not a keyed digest";
  if (rule === "chain") {
    return KEYED_DIGEST.test(value) || CHAIN_START.test(value) ? null : "is not a keyed digest";
  }
  if (rule === "blind") return BLIND_TOKENS.test(value) ? null : "is not blinded tokens";
  const sealed = SEALED_FIELD.exec(value);
  if (!sealed?.[1]) return "is not sealed";
  const why = notAnEnvelope(Buffer.from(sealed[1], "base64"));
  return why === null ? null : `is not a sealed envelope (${why})`;
}

/** The context a sealed value carries, readable beside its ciphertext. */
function sealedContext(value: unknown): string | null {
  const sealed = typeof value === "string" ? SEALED_FIELD.exec(value) : null;
  if (!sealed?.[1]) return null;
  try {
    const env = JSON.parse(Buffer.from(sealed[1], "base64").toString("utf8")) as {
      context?: unknown;
    };
    return typeof env.context === "string" ? env.context : null;
  } catch {
    return null;
  }
}

/** What a sealed value's readable context may be made of: names of her tables and columns, ids, digests. */
const CONTEXT_SHAPE = /^[a-z_]+(?::[A-Za-z0-9_|.-]*)*$/;

export interface HerDbAudit {
  /** Each thing found that a rule does not allow, as "table.column: why (value)". */
  problems: string[];
  /** How many values were checked, by table, so a test can tell the audit saw rows. */
  checked: Record<string, number>;
}

/**
 * Reads every row of every table of the her.db at `file` and reports each value its
 * column's rule does not allow, each table or column that has no rule, and each index on a
 * column that is not a key. FTS5's own shadow tables are covered by their virtual table.
 */
export function auditHerDb(file: string): HerDbAudit {
  const problems: string[] = [];
  const checked: Record<string, number> = {};
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const objects = db.prepare("SELECT type, name, tbl_name FROM sqlite_master").all() as {
      type: string;
      name: string;
      tbl_name: string;
    }[];
    const virtual = new Set([
      "turn_words",
      "episode_words",
      "memory_words",
      "memory_trigrams",
      "connector_words",
    ]);
    const isShadow = (name: string): boolean =>
      [...virtual].some((v) => name.startsWith(`${v}_`) && name !== v);
    for (const object of objects) {
      if (object.type !== "table" || isShadow(object.name)) continue;
      const rules = HER_DB_COLUMNS[object.name];
      if (!rules) {
        problems.push(`${object.name}: a table the audit has no rules for`);
        continue;
      }
      const columns = (
        db.prepare(`PRAGMA table_info(${object.name})`).all() as { name: string }[]
      ).map((c) => c.name);
      for (const column of columns) {
        if (!(column in rules)) problems.push(`${object.name}.${column}: a column with no rule`);
      }
      const rows = db.prepare(`SELECT * FROM ${object.name}`).all() as Record<string, unknown>[];
      checked[object.name] = rows.length;
      for (const row of rows) {
        for (const column of columns) {
          const rule = rules[column];
          if (rule === undefined) continue;
          const key = `${object.name}.${column}`;
          const why = breaksRule(rule, key, row[column]);
          if (why !== null) {
            problems.push(`${key}: ${why} (${String(row[column]).slice(0, 60)})`);
            continue;
          }
          const context = sealedContext(row[column]);
          if (context !== null && !CONTEXT_SHAPE.test(context)) {
            problems.push(`${key}: its readable context says too much (${context.slice(0, 80)})`);
          }
          if (context !== null && clockTimesIn(Buffer.from(context)).length > 0) {
            problems.push(`${key}: its readable context holds a clock time (${context})`);
          }
        }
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

/**
 * Uses as much of her as can be reached without a model or the network, with canaries in
 * everything a user would bring: words, names, paths, clock times, kinds, device ids.
 */
export async function exerciseDaemon(daemon: AstraDaemon, rig: Rig): Promise<Exercised> {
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
    agenda: { ...config.value.agenda, calendars: [{ name: "Canary", source: calendar }] },
    mcp: {
      servers: [
        {
          id: "canary-local",
          transport: "stdio",
          enabled: false,
          command: `/opt/${CANARY.mcpCommand}/bin/server`,
          args: [`--vault=${CANARY.mcpArg}`],
          readOnlyAutoAllow: false,
        },
        {
          id: "canary-remote",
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
  // copy is made), and reads one (the cost audit records what she saw).
  await turn(`Hello, ${CANARY.said} here. Please remember this.`, async (functions) => {
    await functions["remember"]?.handler({ kind: "fact", text: `It is ${CANARY.remembered}.` });
    await functions["remember"]?.handler({ kind: "fact", text: `${CANARY.forgotten} passes.` });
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
    await functions["write_file"]?.handler({ path: overwritten, content: "Her rewrite.\n" });
  });
  const snapshotId = actions
    .query({ tool: "write_file" })
    .find((a) => typeof a.snapshotId === "string")?.snapshotId;
  if (!snapshotId) throw new Error("The write was not recorded with an undo copy.");
  const seen = join(rig.workspace, `${CANARY.seenFile}.txt`);
  await writeFile(seen, "A short file.\n");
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
    summary: "working",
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
    detail: "checked",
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
      steps: [{ title: "Look", command: "true" }],
    },
    [],
    new Date(),
  );
  if ("problem" in planned) throw new Error(planned.problem);
  await daemon.getMissionBoard()?.add(planned.mission);
  await daemon.getMissionBoard()?.whenSaved();
  await (daemon as unknown as { routines: RoutineWatch }).routines.note(
    "zp-routine",
    CANARY.routine,
    new Date().toISOString(),
  );
  await daemon.getOfflineCoordinator()?.enqueueDeferredJob({
    kind: "web_request",
    payload: { url: `https://example.invalid/${CANARY.outbox}` },
  });

  // An email a connector brings in, with a time of its own.
  const emlPath = join(rig.root, "connector-src", "canary.eml");
  await mkdir(join(rig.root, "connector-src"), { recursive: true });
  await writeFile(
    emlPath,
    `From: canary@local.test\r\nSubject: ${CANARY.connectorSubject}\r\nDate: ${new Date(CANARY_TIME.connector).toUTCString()}\r\n\r\nThe ${CANARY.connectorBody} is here.`,
  );
  await rpc(daemon, "connectors.enable", {
    kind: "email",
    scopePromptConfirmed: true,
    sources: [emlPath],
  });
  await rpc(daemon, "connectors.ingest", { kind: "email" });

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
  await recorder.startRecording({ id: "wf-zp-whole", name: CANARY.workflow });
  await recorder.recordStep({
    id: "read-note",
    tool: "read_file",
    args: { path: "README.md" },
    capability: "fs.read",
  });
  await recorder.save(await recorder.stopRecording());
  await rpc(daemon, "workflow.export", { workflowId: "wf-zp-whole", outputPath: "shared.json" });
  const workspace = (await rpc(daemon, "workspace.create", { id: "zp-ws-whole" })) as {
    profileDir?: string;
  };
  if (workspace.profileDir) {
    await writeFile(join(workspace.profileDir, `${CANARY.workspaceFile}.txt`), "in a workspace");
  }
  await memory.save({ kind: "fact", text: `${CANARY.exported} likes figs` });

  await daemon.getTraceFile().whenWritten();
  await daemon.getTrainingSink().whenWritten();
  await new Promise((r) => setTimeout(r, 50));
  return {
    needles: needles.filter(Boolean),
    snapshotId,
    overwritten,
    expectBack: { memoryId: saved.memory.id, episodeId, orderId },
  };
}

/** Every canary the exercise plants, as bytes to look for. */
export function allNeedles(exercised: Exercised): Needle[] {
  return textNeedles([
    ...Object.values(CANARY),
    CANARY.episodeApp.toLowerCase(),
    ...Object.values(CANARY_TIME),
    // The same times without their fraction, as a date header or a file name would carry them.
    ...Object.values(CANARY_TIME).map((time) => time.slice(0, 19)),
    ...Object.values(CANARY_TIME).map((time) => String(Date.parse(time))),
    ...KIND_CANARIES,
    ...exercised.needles,
  ]);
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
