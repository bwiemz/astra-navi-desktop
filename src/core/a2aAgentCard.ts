import { randomUUID, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import { lazySchema } from "../shared/lazySchema.ts";
import type { A2aPolicyEngine } from "./a2aPolicyEngine.ts";
import { OWNER_ONLY_TOOLS } from "./household.ts";
import { hearOutBytesFor, hearOutRequestBody } from "./listenerSecurity.ts";
import { INTERNAL_FAILURE, outwardFailure } from "./outwardFailure.ts";
import { scrubSecretsForSync } from "./peerSync.ts";
import { PRIVATE_KEY_HEADER_TEST_RE } from "./secrets.ts";
import { isPrivateLanHost } from "./workerMesh.ts";

/**
 * Opt-In LAN-Only Agent2Agent (A2A) v1.0 Agent Card (`/.well-known/agent.json`)
 * and Bounded Task Delegation (`experimental`).
 *
 * Security & privacy boundaries:
 * - Strictly opt-in (`enabled = false` by default); disabled mode fails closed (HTTP 404/403).
 * - Strictly private LAN / loopback URLs & peers (`isPrivateLanHost`); public hosts refused.
 * - Hard-blocks any credential/secret patterns or private-memory/Vault exfiltration fields
 *   on BOTH inbound and outbound task payloads — never shares credentials or private memory.
 * - Never advertises or invokes `OWNER_ONLY_TOOLS` (remote/operate/run_command/look_at_screen).
 * - Bounded task execution: payload size cap, concurrency cap, execution timeout, and
 *   `maxDelegationDepth = 1` (prevents recursive agent loops).
 */

export const A2A_PROTOCOL_VERSION = "1.0" as const;
export const A2A_WELL_KNOWN_PATH = "/.well-known/agent.json" as const;

const SECRET_LEAK_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  PRIVATE_KEY_HEADER_TEST_RE,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/i,
  /\b(?:password|passwd|api[_-]?key|secret[_-]?token|auth[_-]?token)\s*[:=]\s*["']?[^\s"']{6,}/i,
];

const FORBIDDEN_PRIVATE_KEYS_NORMALIZED = new Set([
  "credentials",
  "credential",
  "secrets",
  "secret",
  "apikey",
  "authtoken",
  "privatekey",
  "password",
  "passwd",
  "privatememory",
  "memories",
  "memorydump",
  "vault",
  "vaultitems",
  "screencapture",
  "notifications",
  "cookies",
  "sessiontoken",
  "accesstoken",
  "refreshtoken",
]);

function normalizeSensitiveKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function bearerTokensMatch(authHeader: string, expectedToken: string): boolean {
  const prefix = "Bearer ";
  if (!authHeader.startsWith(prefix)) return false;
  const presented = Buffer.from(authHeader.slice(prefix.length), "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  if (presented.length !== expected.length) return false;
  return timingSafeEqual(presented, expected);
}

function isLanHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    return isPrivateLanHost(parsed.hostname);
  } catch {
    return false;
  }
}

export function containsCredentialOrSecret(text: string): boolean {
  return SECRET_LEAK_PATTERNS.some((re) => re.test(text));
}

function findForbiddenKeys(value: unknown, path = ""): string[] {
  const hits: string[] = [];
  if (Array.isArray(value)) {
    value.forEach((item, idx) => {
      hits.push(...findForbiddenKeys(item, `${path}[${idx}]`));
    });
    return hits;
  }
  if (typeof value === "object" && value !== null) {
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      const nextPath = path ? `${path}.${key}` : key;
      if (FORBIDDEN_PRIVATE_KEYS_NORMALIZED.has(normalizeSensitiveKey(key))) {
        hits.push(nextPath);
        continue;
      }
      hits.push(...findForbiddenKeys(val, nextPath));
    }
  }
  return hits;
}

export const A2aSkillSchema = lazySchema(() => z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9._-]{1,63}$/),
    name: z.string().min(1).max(80),
    description: z.string().min(1).max(320),
    tags: z.array(z.string().min(1).max(32)).max(12).default([]),
    inputModes: z.array(z.enum(["text/plain", "application/json"])).min(1).max(4),
    outputModes: z.array(z.enum(["text/plain", "application/json"])).min(1).max(4),
    readOnly: z.boolean().default(true),
  })
  .superRefine((skill, ctx) => {
    if (OWNER_ONLY_TOOLS.has(skill.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Privileged owner-only tool "${skill.id}" must never be exposed as an A2A skill.`,
      });
    }
  }));

export type A2aSkill = z.infer<typeof A2aSkillSchema>;

export const A2aAgentCardSchema = lazySchema(() => z
  .object({
    protocolVersion: z.literal(A2A_PROTOCOL_VERSION),
    name: z.string().min(1).max(80),
    description: z.string().min(1).max(400),
    url: z
      .string()
      .url()
      .max(256)
      .refine(
        isLanHttpUrl,
        "A2A Agent Card URL must be an http/https loopback or private LAN host without embedded credentials.",
      ),
    version: z.string().min(1).max(32),
    provider: z
      .object({
        organization: z.string().min(1).max(80),
        url: z.string().url().max(256).optional(),
      })
      .optional(),
    capabilities: z.object({
      streaming: z.boolean(),
      pushNotifications: z.boolean(),
      stateTransitionHistory: z.boolean(),
    }),
    defaultInputModes: z.array(z.enum(["text/plain", "application/json"])).min(1),
    defaultOutputModes: z.array(z.enum(["text/plain", "application/json"])).min(1),
    authentication: z.object({
      schemes: z.array(z.enum(["mTLS", "Bearer"])).min(1),
    }),
    skills: z.array(A2aSkillSchema).max(32),
    privacyPolicy: z.object({
      lanOnly: z.literal(true),
      sharesCredentials: z.literal(false),
      sharesPrivateMemory: z.literal(false),
      sharesScreenCaptures: z.literal(false),
    }),
  })
  .superRefine((card, ctx) => {
    const serialized = JSON.stringify(card);
    if (containsCredentialOrSecret(serialized)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "A2A Agent Card metadata must never contain credentials or secret tokens.",
      });
    }
  }));

export type A2aAgentCard = z.infer<typeof A2aAgentCardSchema>;

export interface BuildAstraAgentCardOptions {
  /** Base LAN/loopback URL (e.g. `http://127.0.0.1:47910` or `https://192.168.1.25:47910`). */
  url: string;
  name?: string;
  description?: string;
  version?: string;
  skills?: readonly A2aSkill[];
  authSchemes?: readonly ("mTLS" | "Bearer")[];
}

export const DEFAULT_ASTRA_A2A_SKILLS: readonly A2aSkill[] = [
  {
    id: "lan.summarize_text",
    name: "Bounded Text Summary",
    description: "Summarizes short non-sensitive plain text supplied directly in the task payload.",
    tags: ["text", "summary", "read-only"],
    inputModes: ["text/plain"],
    outputModes: ["text/plain"],
    readOnly: true,
  },
  {
    id: "lan.status_check",
    name: "Node Availability Status",
    description: "Reports coarse workstation availability without revealing screen contents or memory.",
    tags: ["status", "availability"],
    inputModes: ["text/plain", "application/json"],
    outputModes: ["application/json"],
    readOnly: true,
  },
];

/** Builds and strictly validates an A2A v1.0 Agent Card for Astra Navi on the local LAN. */
export function buildAstraAgentCard(options: BuildAstraAgentCardOptions): A2aAgentCard {
  const cleanUrl = options.url.trim().replace(/(?<!\/)\/+$/, "");
  const candidate: A2aAgentCard = {
    protocolVersion: A2A_PROTOCOL_VERSION,
    name: scrubSecretsForSync(options.name ?? "Astra Navi").trim().slice(0, 80),
    description: scrubSecretsForSync(
      options.description ??
        "Local-first AI desktop companion offering opt-in bounded LAN-only task collaboration without sharing credentials or private memory.",
    )
      .trim()
      .slice(0, 400),
    url: cleanUrl,
    version: options.version ?? "0.1.0",
    provider: {
      organization: "Astra Navi Local Station",
    },
    capabilities: {
      streaming: false,
      pushNotifications: false,
      stateTransitionHistory: true,
    },
    defaultInputModes: ["text/plain", "application/json"],
    defaultOutputModes: ["text/plain", "application/json"],
    authentication: {
      schemes: [...(options.authSchemes ?? ["mTLS"])],
    },
    skills: [...(options.skills ?? DEFAULT_ASTRA_A2A_SKILLS)],
    privacyPolicy: {
      lanOnly: true,
      sharesCredentials: false,
      sharesPrivateMemory: false,
      sharesScreenCaptures: false,
    },
  };
  return A2aAgentCardSchema.parse(candidate);
}

/** Validates an untrusted A2A v1.0 Agent Card payload (from local config or a LAN peer). */
export function validateA2aAgentCard(
  raw: unknown,
): { ok: true; card: A2aAgentCard } | { ok: false; errors: string[] } {
  const parsed = A2aAgentCardSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((issue) => `${issue.path.join(".") || "card"}: ${issue.message}`),
    };
  }
  return { ok: true, card: parsed.data };
}

// --- Bounded LAN Task Delegation ------------------------------------------

export type A2aTaskState = "submitted" | "working" | "completed" | "failed" | "canceled" | "rejected";

export interface A2aTaskRequest {
  id?: string;
  peerId?: string;
  skillId: string;
  text: string;
  metadata?: Record<string, unknown>;
  sourcePaths?: readonly string[];
  /** Tracks delegation hops; rejected if `> maxDelegationDepth` (default 1). */
  delegationDepth?: number;
}

export interface A2aTaskRecord {
  id: string;
  skillId: string;
  state: A2aTaskState;
  outputText?: string;
  outputData?: Record<string, unknown>;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export type A2aSkillHandler = (input: {
  taskId: string;
  text: string;
  metadata: Record<string, unknown>;
  signal: AbortSignal;
}) => Promise<{ text?: string; data?: Record<string, unknown> }>;

export interface A2aTaskBrokerOptions {
  /** Strictly opt-in (`false` by default). */
  enabled?: boolean;
  card: A2aAgentCard;
  handlers?: Record<string, A2aSkillHandler>;
  policyEngine?: A2aPolicyEngine;
  maxPayloadBytes?: number;
  maxConcurrentTasks?: number;
  maxExecutionMs?: number;
  maxDelegationDepth?: number;
  maxStoredTasks?: number;
}

/**
 * Sanitizes and validates an A2A task payload before execution or outbound delegation.
 * Refuses credential tokens, private-memory fields, oversized payloads, and excessive hop depth.
 */
export function guardA2aTaskPayload(
  request: A2aTaskRequest,
  limits: { maxPayloadBytes: number; maxDelegationDepth: number },
): { ok: true; sanitizedText: string; metadata: Record<string, unknown> } | { ok: false; reason: string } {
  const rawBytes = Buffer.byteLength(JSON.stringify(request), "utf8");
  if (rawBytes > limits.maxPayloadBytes) {
    return {
      ok: false,
      reason: `A2A task payload (${rawBytes} bytes) exceeds bounded limit (${limits.maxPayloadBytes} bytes).`,
    };
  }
  const depth = request.delegationDepth ?? 0;
  if (!Number.isInteger(depth) || depth < 0 || depth > limits.maxDelegationDepth) {
    return {
      ok: false,
      reason: `A2A delegation depth ${depth} exceeds bounded maximum (${limits.maxDelegationDepth}).`,
    };
  }
  const forbiddenKeys = findForbiddenKeys(request.metadata ?? {});
  if (forbiddenKeys.length > 0) {
    return {
      ok: false,
      reason: `Refused A2A payload containing forbidden credential/private-memory field(s): ${forbiddenKeys.join(", ")}.`,
    };
  }
  const combinedText = `${request.text}\n${JSON.stringify(request.metadata ?? {})}`;
  if (containsCredentialOrSecret(combinedText)) {
    return {
      ok: false,
      reason: "Refused A2A payload containing detected credentials or secret tokens.",
    };
  }
  return {
    ok: true,
    sanitizedText: scrubSecretsForSync(request.text).trim(),
    metadata: request.metadata ? { ...request.metadata } : {},
  };
}

/**
 * Bounded opt-in A2A v1.0 task broker enforcing skill allowlisting, payload/time/concurrency
 * caps, and strict credential + private-memory isolation.
 */
export class A2aTaskBroker {
  enabled: boolean;
  readonly card: A2aAgentCard;
  private readonly allowedSkills: Map<string, A2aSkill>;
  private readonly handlers = new Map<string, A2aSkillHandler>();
  private readonly tasks = new Map<string, A2aTaskRecord>();
  private readonly aborts = new Map<string, AbortController>();
  private readonly maxPayloadBytes: number;
  private readonly maxConcurrentTasks: number;
  private readonly maxExecutionMs: number;
  private readonly maxDelegationDepth: number;
  private readonly maxStoredTasks: number;
  private readonly policyEngine?: A2aPolicyEngine;
  private activeCount = 0;

  constructor(options: A2aTaskBrokerOptions) {
    this.enabled = options.enabled ?? false;
    this.card = A2aAgentCardSchema.parse(options.card);
    this.allowedSkills = new Map(this.card.skills.map((s) => [s.id, s]));
    this.policyEngine = options.policyEngine;
    this.maxPayloadBytes = Math.max(512, options.maxPayloadBytes ?? 64 * 1024);
    this.maxConcurrentTasks = Math.max(1, Math.min(16, options.maxConcurrentTasks ?? 4));
    this.maxExecutionMs = Math.max(500, Math.min(60_000, options.maxExecutionMs ?? 15_000));
    this.maxDelegationDepth = Math.max(0, Math.min(2, options.maxDelegationDepth ?? 1));
    this.maxStoredTasks = Math.max(10, options.maxStoredTasks ?? 100);

    for (const [skillId, handler] of Object.entries(options.handlers ?? {})) {
      this.registerHandler(skillId, handler);
    }
  }

  registerHandler(skillId: string, handler: A2aSkillHandler): void {
    if (OWNER_ONLY_TOOLS.has(skillId)) {
      throw new Error(`Refused registering owner-only privileged tool "${skillId}" in A2A broker.`);
    }
    if (!this.allowedSkills.has(skillId)) {
      throw new Error(`Skill "${skillId}" is not declared in the validated A2A Agent Card.`);
    }
    this.handlers.set(skillId, handler);
  }

  getTask(id: string): A2aTaskRecord | null {
    return this.tasks.get(id) ?? null;
  }

  cancelTask(id: string): A2aTaskRecord | null {
    const existing = this.tasks.get(id);
    if (!existing) return null;
    const ctrl = this.aborts.get(id);
    ctrl?.abort();
    if (existing.state === "submitted" || existing.state === "working") {
      existing.state = "canceled";
      existing.updatedAt = new Date().toISOString();
    }
    return { ...existing };
  }

  private rememberTask(record: A2aTaskRecord): void {
    this.tasks.set(record.id, record);
    while (this.tasks.size > this.maxStoredTasks) {
      const oldest = this.tasks.keys().next().value;
      if (oldest === undefined) break;
      this.tasks.delete(oldest);
    }
  }

  async submitTask(request: A2aTaskRequest): Promise<A2aTaskRecord> {
    const now = new Date().toISOString();
    const id = request.id?.trim() || `a2a_${randomUUID()}`;

    if (!this.enabled) {
      return {
        id,
        skillId: request.skillId,
        state: "rejected",
        error: "LAN A2A task delegation is disabled (opt-in).",
        createdAt: now,
        updatedAt: now,
      };
    }

    if (OWNER_ONLY_TOOLS.has(request.skillId) || !this.allowedSkills.has(request.skillId)) {
      return {
        id,
        skillId: request.skillId,
        state: "rejected",
        error: `Skill "${request.skillId}" is not an allowed bounded LAN A2A skill.`,
        createdAt: now,
        updatedAt: now,
      };
    }

    const guarded = guardA2aTaskPayload(request, {
      maxPayloadBytes: this.maxPayloadBytes,
      maxDelegationDepth: this.maxDelegationDepth,
    });
    if (!guarded.ok) {
      const rejected: A2aTaskRecord = {
        id,
        skillId: request.skillId,
        state: "rejected",
        error: guarded.reason,
        createdAt: now,
        updatedAt: now,
      };
      this.rememberTask(rejected);
      return { ...rejected };
    }

    let handlerMetadata = guarded.metadata;
    if (this.policyEngine) {
      const policyDecision = this.policyEngine.evaluate({
        peerId: request.peerId ?? "anonymous",
        direction: "inbound",
        skillId: request.skillId,
        payload: guarded.metadata,
        sourcePaths: request.sourcePaths,
      });
      if (!policyDecision.allowed) {
        const rejected: A2aTaskRecord = {
          id,
          skillId: request.skillId,
          state: "rejected",
          error: policyDecision.reason,
          createdAt: now,
          updatedAt: now,
        };
        this.rememberTask(rejected);
        return { ...rejected };
      }
      handlerMetadata = policyDecision.filteredPayload ?? policyDecision.sanitizedPayload ?? {};
    }

    if (this.activeCount >= this.maxConcurrentTasks) {
      const rejected: A2aTaskRecord = {
        id,
        skillId: request.skillId,
        state: "rejected",
        error: `A2A broker busy (max ${this.maxConcurrentTasks} concurrent tasks).`,
        createdAt: now,
        updatedAt: now,
      };
      this.rememberTask(rejected);
      return { ...rejected };
    }

    const handler = this.handlers.get(request.skillId);
    if (!handler) {
      const failed: A2aTaskRecord = {
        id,
        skillId: request.skillId,
        state: "failed",
        error: `No handler registered for A2A skill "${request.skillId}".`,
        createdAt: now,
        updatedAt: now,
      };
      this.rememberTask(failed);
      return { ...failed };
    }

    const record: A2aTaskRecord = {
      id,
      skillId: request.skillId,
      state: "working",
      createdAt: now,
      updatedAt: now,
    };
    this.rememberTask(record);

    const controller = new AbortController();
    this.aborts.set(id, controller);
    const timeout = setTimeout(() => controller.abort(), this.maxExecutionMs);
    this.activeCount += 1;

    try {
      const result = await handler({
        taskId: id,
        text: guarded.sanitizedText,
        metadata: handlerMetadata,
        signal: controller.signal,
      });

      // Double-scrub outbound response (BOTH text AND structured data!) to guarantee zero accidental secret or private-memory leakage!
      const rawOutText = result.text ?? "";
      const serializedData = result.data ? JSON.stringify(result.data) : "";
      if (
        containsCredentialOrSecret(rawOutText) ||
        containsCredentialOrSecret(serializedData) ||
        findForbiddenKeys(result.data ?? {}).length > 0
      ) {
        record.state = "failed";
        record.error = "Blocked outbound A2A response containing sensitive credentials or private memory.";
      } else if (controller.signal.aborted) {
        record.state = "canceled";
        record.error = "Task timed out or was canceled.";
      } else {
        record.state = "completed";
        if (rawOutText) record.outputText = scrubSecretsForSync(rawOutText).slice(0, 8192);
        if (result.data) record.outputData = { ...result.data };
      }
      record.updatedAt = new Date().toISOString();
      return { ...record };
    } catch (err) {
      const canceled = controller.signal.aborted;
      const failure = outwardFailure("a2a", err);
      record.state = canceled ? "canceled" : "failed";
      record.error = canceled ? "Task timed out or was canceled." : failure;
      record.updatedAt = new Date().toISOString();
      return { ...record };
    } finally {
      clearTimeout(timeout);
      this.aborts.delete(id);
      this.activeCount = Math.max(0, this.activeCount - 1);
    }
  }
}

function normalizeIp(raw: string | undefined): string {
  return (raw ?? "").trim().replace(/^::ffff:/i, "");
}

/**
 * Starts an opt-in LAN-only plain-HTTP server serving `GET /.well-known/agent.json` and
 * bounded JSON-RPC `POST /a2a` (`tasks/send`, `tasks/get`, `tasks/cancel`).
 *
 * SECURITY NOTE: This is an unwired plain-HTTP test/protocol helper not started by
 * `AstraDaemon`, `src/main/`, or `src/cli/`. Production/daemon A2A runs exclusively over
 * `A2aTransport` (`src/core/a2aTransport.ts`) with mandatory HTTPS, mTLS, bearer auth,
 * Ed25519 signatures, and durable replay-nonce protection.
 */
export interface A2aLanServerHandle {
  url: string;
  port: number;
  close(): Promise<void>;
}

export async function startA2aLanServer(options: {
  host?: string;
  port?: number;
  broker: A2aTaskBroker;
  bearerToken?: string;
}): Promise<A2aLanServerHandle> {
  const host = (options.host ?? "127.0.0.1").trim();
  if (!isPrivateLanHost(host)) {
    throw new Error(`Refused non-LAN A2A bind host "${host}".`);
  }

  const sendJson = (res: ServerResponse, status: number, body: unknown, close = false): void => {
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      ...(close ? { connection: "close" } : {}),
    });
    res.end(JSON.stringify(body));
  };

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const remoteIp = normalizeIp(req.socket.remoteAddress);
    if (!remoteIp || !isPrivateLanHost(remoteIp)) {
      res.writeHead(403);
      res.end("LAN peers only.");
      return;
    }

    if (!options.broker.enabled) {
      sendJson(res, 404, { error: "A2A Agent Card is disabled (opt-in)." });
      return;
    }

    const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
    if (req.method === "GET" && urlPath === A2A_WELL_KNOWN_PATH) {
      sendJson(res, 200, options.broker.card);
      return;
    }

    if (req.method === "POST" && (urlPath === "/a2a" || urlPath === "/")) {
      if (options.bearerToken) {
        const auth = req.headers.authorization ?? "";
        if (!bearerTokensMatch(auth, options.bearerToken)) {
          sendJson(res, 401, { error: "Unauthorized A2A peer." });
          return;
        }
      }

      const chunks: Buffer[] = [];
      let total = 0;
      const limit = 128 * 1024;
      let aborted = false;

      const onData = (chunk: Buffer): void => {
        total += chunk.length;
        if (total > limit) {
          aborted = true;
          req.off("data", onData);
          // The rest is read and dropped first, so the peer can read the 413 (see the helper);
          // a body past the bound is not waited for, and is cut off once the answer is out.
          void hearOutRequestBody(req, hearOutBytesFor(limit)).then((whole) => {
            sendJson(res, 413, { error: "Payload too large." }, true);
            if (!whole) res.once("finish", () => req.socket.destroy());
          });
          return;
        }
        chunks.push(chunk);
      };
      req.on("data", onData);

      req.on("end", () => {
        if (aborted) return;
        let rpc: {
          jsonrpc?: string;
          id?: string | number | null;
          method?: string;
          params?: Record<string, unknown>;
        };
        try {
          rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as typeof rpc;
        } catch {
          sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
          return;
        }

        const rpcId = rpc.id ?? null;
        if (rpc.method === "tasks/get") {
          const taskId = String(rpc.params?.["id"] ?? "");
          const task = options.broker.getTask(taskId);
          if (!task) {
            sendJson(res, 404, { jsonrpc: "2.0", id: rpcId, error: { code: -32001, message: "Task not found" } });
            return;
          }
          sendJson(res, 200, { jsonrpc: "2.0", id: rpcId, result: task });
          return;
        }

        if (rpc.method === "tasks/cancel") {
          const taskId = String(rpc.params?.["id"] ?? "");
          const task = options.broker.cancelTask(taskId);
          if (!task) {
            sendJson(res, 404, { jsonrpc: "2.0", id: rpcId, error: { code: -32001, message: "Task not found" } });
            return;
          }
          sendJson(res, 200, { jsonrpc: "2.0", id: rpcId, result: task });
          return;
        }

        if (rpc.method === "tasks/send") {
          const params = rpc.params ?? {};
          void options.broker
            .submitTask({
              id: typeof params["id"] === "string" ? params["id"] : undefined,
              skillId: typeof params["skillId"] === "string" ? params["skillId"] : "",
              text: typeof params["text"] === "string" ? params["text"] : "",
              metadata:
                typeof params["metadata"] === "object" &&
                params["metadata"] !== null &&
                !Array.isArray(params["metadata"])
                  ? (params["metadata"] as Record<string, unknown>)
                  : undefined,
              delegationDepth:
                typeof params["delegationDepth"] === "number" ? params["delegationDepth"] : 0,
            })
            .then((result) => {
              const status = result.state === "rejected" ? 403 : 200;
              sendJson(res, status, { jsonrpc: "2.0", id: rpcId, result });
            })
            .catch((err: unknown) => {
              outwardFailure("a2a", err);
              sendJson(res, 500, {
                jsonrpc: "2.0",
                id: rpcId,
                error: { code: -32603, message: INTERNAL_FAILURE },
              });
            });
          return;
        }

        sendJson(res, 404, {
          jsonrpc: "2.0",
          id: rpcId,
          error: { code: -32601, message: `Unknown A2A method "${String(rpc.method ?? "")}".` },
        });
      });
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const addr = server.address() as AddressInfo;
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return {
    url: `http://${formattedHost}:${addr.port}`,
    port: addr.port,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Fetches and validates a LAN peer's `/.well-known/agent.json` A2A v1.0 Agent Card. */
export async function fetchPeerAgentCard(
  peerBaseUrl: string,
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal } = {},
): Promise<{ ok: true; card: A2aAgentCard } | { ok: false; errors: string[] }> {
  if (!isLanHttpUrl(peerBaseUrl)) {
    return {
      ok: false,
      errors: [`Refused non-LAN A2A peer URL "${peerBaseUrl}".`],
    };
  }
  const fetchFn = options.fetchImpl ?? fetch;
  const cardUrl = new URL(A2A_WELL_KNOWN_PATH, peerBaseUrl);
  const res = await fetchFn(cardUrl.toString(), {
    method: "GET",
    headers: { Accept: "application/json" },
    signal: options.signal,
  });
  if (!res.ok) {
    return { ok: false, errors: [`Peer agent card HTTP ${res.status}.`] };
  }
  const raw = (await res.json()) as unknown;
  return validateA2aAgentCard(raw);
}

/** Delegates a bounded task to a validated LAN A2A peer, refusing secrets and private memory. */
export async function delegateA2aTask(
  peerCard: A2aAgentCard,
  task: A2aTaskRequest,
  options: {
    bearerToken?: string;
    maxPayloadBytes?: number;
    maxDelegationDepth?: number;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  } = {},
): Promise<A2aTaskRecord> {
  const validCard = validateA2aAgentCard(peerCard);
  if (!validCard.ok) {
    throw new Error(`Invalid peer A2A Agent Card: ${validCard.errors.join("; ")}`);
  }
  const guarded = guardA2aTaskPayload(task, {
    maxPayloadBytes: options.maxPayloadBytes ?? 64 * 1024,
    maxDelegationDepth: options.maxDelegationDepth ?? 1,
  });
  if (!guarded.ok) {
    throw new Error(guarded.reason);
  }
  const fetchFn = options.fetchImpl ?? fetch;
  const endpoint = new URL("/a2a", validCard.card.url);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (options.bearerToken) headers["Authorization"] = `Bearer ${options.bearerToken}`;

  const res = await fetchFn(endpoint.toString(), {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: task.id ?? randomUUID(),
      method: "tasks/send",
      params: {
        id: task.id,
        skillId: task.skillId,
        text: guarded.sanitizedText,
        metadata: guarded.metadata,
        delegationDepth: (task.delegationDepth ?? 0) + 1,
      },
    }),
    signal: options.signal,
  });
  const body = (await res.json()) as { result?: A2aTaskRecord; error?: { message?: string } };
  if (!res.ok && !body.result) {
    throw new Error(body.error?.message ?? `Peer A2A task failed with HTTP ${res.status}.`);
  }
  if (!body.result) {
    throw new Error(body.error?.message ?? "Peer A2A response missing result.");
  }
  return body.result;
}
