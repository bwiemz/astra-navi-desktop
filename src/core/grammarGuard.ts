import type { ChatSessionModelFunctions } from "node-llama-cpp";
import { deedsOfCommand, wordsIn } from "./runtimeTruth/callWords.ts";
import { classifyReceiptEvidence } from "./runtimeTruth/receiptEvidence.ts";
import {
  buildToolActionDedupKey,
  DEFAULT_MAX_TOOL_STEPS,
  StreamingToolParamGuardError,
  type StreamingParamGuardFailureKind,
} from "./sharedToolLoop.ts";

export { StreamingToolParamGuardError, type StreamingParamGuardFailureKind };

/**
 * Grammar-Constrained Tool Decoding & Deterministic Loop Guards.
 *
 * Ensures small/medium local models (4B–9B) cannot drift into malformed nested JSON
 * arguments, degenerate repetition streams, or infinite retry / oscillation loops:
 * 1. `hardenFunctionsForGrammar` enforces recursive `additionalProperties: false`
 *    and normalized JSON Schema nodes on routed tools passed to `node-llama-cpp`.
 * 2. `compileJsonSchemaToGbnf` / `compileToolsToGbnf` produce explicit llama.cpp GBNF
 *    grammars for constrained decoding engines.
 * 3. `validateToolArguments` validates incoming nested arguments deterministically.
 * 4. `StreamingJsonParamGuard` aborts runaway/degenerate JSON parameter token loops mid-stream.
 * 5. `ToolLoopGuard` halts repeats that lead nowhere, alternating `A -> B -> A -> B` cycles,
 *    consecutive failures, and repeated malformed-argument attempts.
 */

export type JsonSchemaLike = Record<string, unknown>;

export interface SchemaValidationResult {
  ok: boolean;
  errors: string[];
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

/** Canonicalizes arbitrary JSON values with sorted object keys for deterministic loop detection. */
export function canonicalizeArgs(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalizeArgs).join(",")}]`;
  }
  if (isPlainRecord(value)) {
    const entries = Object.keys(value)
      .sort((a, b) => a.localeCompare(b))
      .filter((k) => value[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalizeArgs(value[k])}`);
    return `{${entries.join(",")}}`;
  }
  if (value === undefined) return "null";
  return JSON.stringify(value);
}

/**
 * Recursively hardens a JSON Schema object for strict GBNF grammar compilation:
 * sets `additionalProperties: false` on every object declaring `properties` unless
 * `allowDynamicProperties` is explicitly flagged.
 */
export function hardenJsonSchema(schema: unknown): JsonSchemaLike {
  if (!isPlainRecord(schema)) return { type: "object", additionalProperties: false };

  const out: JsonSchemaLike = { ...schema };
  if (isPlainRecord(schema["properties"])) {
    const nextProps: Record<string, unknown> = {};
    for (const [key, propSchema] of Object.entries(schema["properties"])) {
      nextProps[key] = hardenJsonSchema(propSchema);
    }
    out["properties"] = nextProps;
    if (out["type"] === undefined) out["type"] = "object";
    if (out["additionalProperties"] === undefined && out["allowDynamicProperties"] !== true) {
      out["additionalProperties"] = false;
    }
    if (Array.isArray(out["required"])) {
      out["required"] = out["required"].filter(
        (r): r is string => typeof r === "string" && r in nextProps,
      );
    }
  } else if (schema["type"] === "array" && schema["items"] !== undefined) {
    out["items"] = hardenJsonSchema(schema["items"]);
  }

  for (const unionKey of ["oneOf", "anyOf"] as const) {
    if (Array.isArray(schema[unionKey])) {
      out[unionKey] = schema[unionKey].map((branch) => hardenJsonSchema(branch));
    }
  }
  return out;
}

/** Validates runtime arguments against a tool's hardened JSON Schema before executing side effects. */
export function validateToolArguments(
  schema: unknown,
  args: unknown,
  path = "params",
): SchemaValidationResult {
  if (!isPlainRecord(schema)) return { ok: true, errors: [] };
  const errors: string[] = [];

  if (Array.isArray(schema["oneOf"]) || Array.isArray(schema["anyOf"])) {
    const branches = (Array.isArray(schema["oneOf"]) ? schema["oneOf"] : schema["anyOf"]) as unknown[];
    const matches = branches.filter((b) => validateToolArguments(b, args, path).ok);
    if (matches.length === 0) {
      errors.push(`${path}: value does not match any allowed union schema branch.`);
    }
    return { ok: errors.length === 0, errors };
  }

  if ("const" in schema && schema["const"] !== args) {
    errors.push(`${path}: expected constant ${JSON.stringify(schema["const"])}.`);
    return { ok: false, errors };
  }

  if (Array.isArray(schema["enum"])) {
    if (!schema["enum"].includes(args)) {
      errors.push(
        `${path}: value ${JSON.stringify(args)} must be one of ${JSON.stringify(schema["enum"])}.`,
      );
    }
    return { ok: errors.length === 0, errors };
  }

  const schemaType = schema["type"];
  const allowedTypes = Array.isArray(schemaType)
    ? schemaType
    : typeof schemaType === "string"
      ? [schemaType]
      : [];

  if (allowedTypes.length > 0) {
    const matchesAny = allowedTypes.some((t) => {
      if (t === "null") return args === null;
      if (t === "boolean") return typeof args === "boolean";
      if (t === "string") return typeof args === "string";
      if (t === "integer") return typeof args === "number" && Number.isInteger(args);
      if (t === "number") return typeof args === "number" && Number.isFinite(args);
      if (t === "array") return Array.isArray(args);
      if (t === "object") return isPlainRecord(args);
      return true;
    });
    if (!matchesAny) {
      errors.push(`${path}: expected ${allowedTypes.join("|")}, got ${args === null ? "null" : Array.isArray(args) ? "array" : typeof args}.`);
      return { ok: false, errors };
    }
  }

  if (typeof args === "string") {
    if (typeof schema["minLength"] === "number" && args.length < schema["minLength"]) {
      errors.push(`${path}: string length ${args.length} < minLength ${schema["minLength"]}.`);
    }
    if (typeof schema["maxLength"] === "number" && args.length > schema["maxLength"]) {
      errors.push(`${path}: string length ${args.length} > maxLength ${schema["maxLength"]}.`);
    }
  }

  if (typeof args === "number") {
    if (typeof schema["minimum"] === "number" && args < schema["minimum"]) {
      errors.push(`${path}: ${args} < minimum ${schema["minimum"]}.`);
    }
    if (typeof schema["maximum"] === "number" && args > schema["maximum"]) {
      errors.push(`${path}: ${args} > maximum ${schema["maximum"]}.`);
    }
  }

  if (Array.isArray(args)) {
    if (typeof schema["minItems"] === "number" && args.length < schema["minItems"]) {
      errors.push(`${path}: array length ${args.length} < minItems ${schema["minItems"]}.`);
    }
    if (typeof schema["maxItems"] === "number" && args.length > schema["maxItems"]) {
      errors.push(`${path}: array length ${args.length} > maxItems ${schema["maxItems"]}.`);
    }
    if (isPlainRecord(schema["items"])) {
      for (let i = 0; i < args.length; i += 1) {
        const sub = validateToolArguments(schema["items"], args[i], `${path}[${i}]`);
        errors.push(...sub.errors);
      }
    }
  }

  if (isPlainRecord(args) && isPlainRecord(schema["properties"])) {
    const props = schema["properties"];
    const required = Array.isArray(schema["required"])
      ? schema["required"].filter((r): r is string => typeof r === "string")
      : [];
    for (const reqKey of required) {
      if (args[reqKey] === undefined) {
        errors.push(`${path}.${reqKey}: required parameter is missing.`);
      }
    }
    const rejectExtra = schema["additionalProperties"] === false;
    for (const [k, v] of Object.entries(args)) {
      if (v === undefined) continue;
      if (!(k in props)) {
        if (rejectExtra) {
          errors.push(`${path}.${k}: unknown parameter is disallowed by strict schema.`);
        }
        continue;
      }
      const sub = validateToolArguments(props[k], v, `${path}.${k}`);
      errors.push(...sub.errors);
    }
  }

  return { ok: errors.length === 0, errors };
}

// --- Deterministic JSON Schema -> GBNF Grammar Compiler -------------------

function sanitizeRuleName(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "node";
}

function gbnfLiteral(text: string): string {
  return `"${text.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

/**
 * Compiles a JSON Schema object into a llama.cpp GBNF grammar string for constrained
 * token generation of valid nested JSON payloads.
 */
export function compileJsonSchemaToGbnf(schema: unknown, rootRule = "root"): string {
  const rules = new Map<string, string>();
  let seq = 0;

  rules.set(
    "ws",
    `[ \\t\\n\\r]*`,
  );
  rules.set(
    "json-string",
    `"\\"" ([^"\\\\\\x00-\\x1f] | "\\\\" (["\\\\/bfnrt] | "u" [0-9a-fA-F]{4}))* "\\"" ws`,
  );
  rules.set(
    "json-number",
    `"-"? ("0" | [1-9] [0-9]*) ("." [0-9]+)? ([eE] [+-]? [0-9]+)? ws`,
  );
  rules.set("json-integer", `"-"? ("0" | [1-9] [0-9]*) ws`);
  rules.set("json-boolean", `("true" | "false") ws`);
  rules.set("json-null", `"null" ws`);
  rules.set(
    "json-value",
    `json-string | json-number | json-boolean | json-null | json-object | json-array`,
  );
  rules.set(
    "json-array",
    `"[" ws (json-value ("," ws json-value)*)? "]" ws`,
  );
  rules.set(
    "json-object",
    `"{" ws (json-string ":" ws json-value ("," ws json-string ":" ws json-value)*)? "}" ws`,
  );

  const emitRule = (node: unknown, hint: string): string => {
    const clean = hardenJsonSchema(node);
    const id = `${sanitizeRuleName(hint)}-${(seq += 1)}`;

    if (Array.isArray(clean["enum"]) && clean["enum"].length > 0) {
      const alts = clean["enum"].map((v) => `${gbnfLiteral(JSON.stringify(v))} ws`);
      rules.set(id, alts.join(" | "));
      return id;
    }
    if ("const" in clean) {
      rules.set(id, `${gbnfLiteral(JSON.stringify(clean["const"]))} ws`);
      return id;
    }

    const union = Array.isArray(clean["oneOf"])
      ? clean["oneOf"]
      : Array.isArray(clean["anyOf"])
        ? clean["anyOf"]
        : null;
    if (union && union.length > 0) {
      const alts = union.map((branch, idx) => emitRule(branch, `${hint}-alt${idx}`));
      rules.set(id, alts.join(" | "));
      return id;
    }

    const typ = clean["type"];
    if (Array.isArray(typ) && typ.length > 0) {
      const alts: string[] = [];
      for (const t of typ) {
        if (t === "string") alts.push("json-string");
        else if (t === "integer") alts.push("json-integer");
        else if (t === "number") alts.push("json-number");
        else if (t === "boolean") alts.push("json-boolean");
        else if (t === "null") alts.push("json-null");
        else if (t === "array") alts.push("json-array");
        else if (t === "object") alts.push("json-object");
      }
      if (alts.length > 0) {
        rules.set(id, [...new Set(alts)].join(" | "));
        return id;
      }
    }
    if (typ === "string") return "json-string";
    if (typ === "integer") return "json-integer";
    if (typ === "number") return "json-number";
    if (typ === "boolean") return "json-boolean";
    if (typ === "null") return "json-null";
    if (typ === "array") {
      const itemRule = clean["items"] ? emitRule(clean["items"], `${hint}-item`) : "json-value";
      rules.set(id, `"[" ws (${itemRule} ("," ws ${itemRule})*)? "]" ws`);
      return id;
    }

    if (typ === "object" && isPlainRecord(clean["properties"])) {
      const entries = Object.entries(clean["properties"]);
      if (entries.length === 0) {
        rules.set(id, `"{" ws "}" ws`);
        return id;
      }
      const required = new Set(
        Array.isArray(clean["required"])
          ? clean["required"].filter((r): r is string => typeof r === "string")
          : entries.map(([k]) => k),
      );
      const kvRules: { key: string; req: boolean; ruleName: string }[] = [];
      for (const [propKey, propSchema] of entries) {
        const valRule = emitRule(propSchema, `${hint}-${propKey}`);
        const kvRuleName = `${id}-${sanitizeRuleName(propKey)}-kv`;
        rules.set(kvRuleName, `${gbnfLiteral(JSON.stringify(propKey))} ws ":" ws ${valRule}`);
        kvRules.push({ key: propKey, req: required.has(propKey), ruleName: kvRuleName });
      }
      const requiredParts = kvRules.filter((k) => k.req).map((k) => k.ruleName);
      const optionalParts = kvRules.filter((k) => !k.req).map((k) => k.ruleName);

      if (requiredParts.length === entries.length) {
        rules.set(id, `"{" ws ${requiredParts.join(' "," ws ')} "}" ws`);
      } else {
        const ordered = [...requiredParts, ...optionalParts];
        if (requiredParts.length === 0) {
          rules.set(id, `"{" ws (${ordered.join(' ("," ws ')})? ${ordered.length > 1 ? ")".repeat(ordered.length - 1) : ""} "}" ws`);
          // Simpler unambiguous comma-separated optional sequence:
          const altZeroOrAny = ordered
            .map((_, startIdx) =>
              ordered
                .slice(startIdx)
                .map((r, offset) => (offset === 0 ? r : `("," ws ${r})?`))
                .join(" "),
            )
            .join(" | ");
          rules.set(id, `"{" ws (${altZeroOrAny})? "}" ws`);
        } else {
          const reqSeq = requiredParts.join(' "," ws ');
          const optSeq = optionalParts.map((r) => `("," ws ${r})?`).join(" ");
          rules.set(id, `"{" ws ${reqSeq} ${optSeq} "}" ws`);
        }
      }
      return id;
    }

    return "json-object";
  };

  const entryRule = emitRule(schema, rootRule);
  const outLines: string[] = [`${rootRule} ::= ${entryRule}`];
  for (const [name, expr] of rules) {
    if (name !== rootRule) outLines.push(`${name} ::= ${expr}`);
  }
  return outLines.join("\n");
}

/** Compiles a multi-tool `{ tool, arguments }` call union GBNF grammar for constrained decoding. */
export function compileToolsToGbnf(functions: ChatSessionModelFunctions): string {
  const names = Object.keys(functions);
  if (names.length === 0) return `root ::= "null"`;
  const oneOf = names.map((name) => ({
    type: "object",
    additionalProperties: false,
    required: ["name", "arguments"],
    properties: {
      name: { const: name },
      arguments: hardenJsonSchema(functions[name]?.params ?? { type: "object", additionalProperties: false }),
    },
  }));
  return compileJsonSchemaToGbnf({ oneOf }, "root");
}

// --- Streaming Parameter Degeneration Guard -------------------------------

export interface StreamingParamGuardOptions {
  maxParamBytes?: number;
  maxBraceDepth?: number;
  maxRepeatedCharRun?: number;
}

export type StreamingParamGuardPushResult =
  | { ok: true }
  | {
      ok: false;
      reason: string;
      kind: StreamingParamGuardFailureKind;
      functionName: string;
    };

/**
 * Watches `onFunctionCallParamsChunk` chunks from `node-llama-cpp` / streaming HTTP backends
 * to abort runaway nested JSON, oversized payloads, or token-repetition loops immediately mid-generation.
 */
export class StreamingJsonParamGuard {
  private readonly maxBytes: number;
  private readonly maxDepth: number;
  private readonly maxCharRun: number;
  private activeCallIndex = -1;
  private lastChunkDone = false;
  private buffer = "";
  private depth = 0;
  private inString = false;
  private escaped = false;
  trippedReason: string | null = null;
  trippedKind: StreamingParamGuardFailureKind | null = null;
  trippedFunctionName: string | null = null;

  constructor(options: StreamingParamGuardOptions = {}) {
    this.maxBytes = Math.max(512, options.maxParamBytes ?? 65_536);
    this.maxDepth = Math.max(4, options.maxBraceDepth ?? 12);
    this.maxCharRun = Math.max(16, options.maxRepeatedCharRun ?? 48);
  }

  get maxParamBytes(): number {
    return this.maxBytes;
  }

  reset(): void {
    this.activeCallIndex = -1;
    this.lastChunkDone = false;
    this.buffer = "";
    this.depth = 0;
    this.inString = false;
    this.escaped = false;
    this.trippedReason = null;
    this.trippedKind = null;
    this.trippedFunctionName = null;
  }

  pushChunk(chunk: {
    callIndex: number;
    functionName: string;
    paramsChunk: string;
    done: boolean;
  }): StreamingParamGuardPushResult {
    if (chunk.callIndex !== this.activeCallIndex || this.lastChunkDone) {
      this.activeCallIndex = chunk.callIndex;
      this.lastChunkDone = false;
      this.buffer = "";
      this.depth = 0;
      this.inString = false;
      this.escaped = false;
    }

    this.buffer += chunk.paramsChunk;
    if (this.buffer.length > this.maxBytes) {
      this.trippedReason = `Tool "${chunk.functionName}" parameter JSON exceeded ${this.maxBytes} bytes.`;
      this.trippedKind = "size";
      this.trippedFunctionName = chunk.functionName;
      return {
        ok: false,
        reason: this.trippedReason,
        kind: "size",
        functionName: chunk.functionName,
      };
    }

    for (let i = 0; i < chunk.paramsChunk.length; i += 1) {
      const ch = chunk.paramsChunk[i] ?? "";
      if (this.inString) {
        if (this.escaped) this.escaped = false;
        else if (ch === "\\") this.escaped = true;
        else if (ch === '"') this.inString = false;
        continue;
      }
      if (ch === '"') this.inString = true;
      else if (ch === "{" || ch === "[") {
        this.depth += 1;
        if (this.depth > this.maxDepth) {
          this.trippedReason = `Tool "${chunk.functionName}" JSON nesting exceeded depth ${this.maxDepth}.`;
          this.trippedKind = "depth";
          this.trippedFunctionName = chunk.functionName;
          return {
            ok: false,
            reason: this.trippedReason,
            kind: "depth",
            functionName: chunk.functionName,
          };
        }
      } else if (ch === "}" || ch === "]") {
        this.depth = Math.max(0, this.depth - 1);
      }
    }

    // Detect single-char degeneration (`aaaaaaaa...`) or short repeating tail (`",",","...`).
    // Ignore normal code indentation whitespace and comment/markdown divider runs (`----`, `====`)
    // so legitimate deeply indented source files (e.g. Flutter/Dart widget trees) are not aborted.
    const tail = this.buffer.slice(-this.maxCharRun);
    if (
      tail.length >= this.maxCharRun &&
      /^(.)\1+$/.test(tail) &&
      !/^[\s\-_=*#]+$/.test(tail)
    ) {
      this.trippedReason = `Detected degenerate character repetition in "${chunk.functionName}" parameters.`;
      this.trippedKind = "repetition";
      this.trippedFunctionName = chunk.functionName;
      return {
        ok: false,
        reason: this.trippedReason,
        kind: "repetition",
        functionName: chunk.functionName,
      };
    }
    const patternTail = this.buffer.slice(-64);
    if (patternTail.length === 64) {
      const repeatMatch = /^(.{2,6})\1{7,}/.exec(patternTail);
      if (repeatMatch?.[1] && !/^[\s\-_=*#\\nrt]+$/.test(repeatMatch[1])) {
        this.trippedReason = `Detected repetitive token loop in "${chunk.functionName}" parameters.`;
        this.trippedKind = "repetition";
        this.trippedFunctionName = chunk.functionName;
        return {
          ok: false,
          reason: this.trippedReason,
          kind: "repetition",
          functionName: chunk.functionName,
        };
      }
    }

    if (chunk.done) {
      this.lastChunkDone = true;
    }

    return { ok: true };
  }
}

// --- Deterministic Per-Turn Tool Loop Guard -------------------------------

export interface ToolLoopGuardOptions {
  maxExactRepeats?: number;
  maxConsecutiveFailures?: number;
  /**
   * Tools whose consecutive-failure limit differs from the default. `save_task`'s refusals are
   * corrections she is meant to act on, so she gets more drafts before the breaker stops her.
   */
  perToolMaxConsecutiveFailures?: Readonly<Record<string, number>>;
  maxSchemaFailures?: number;
  maxCallsPerTurn?: number;
  /** How often in a row his request asks for this call: `Infinity` for "until I say stop". */
  timesAskedFor?: (tool: string, args: Record<string, unknown>) => number;
}

const DEFAULT_PER_TOOL_MAX_CONSECUTIVE_FAILURES: Readonly<Record<string, number>> = {
  save_task: 6,
};

export interface LoopCheckDecision {
  allowed: boolean;
  reason?: string;
}

interface RecordedCall {
  tool: string;
  key: string;
  ok: boolean;
  schemaInvalid: boolean;
  /** What it answered, where the caller tells. */
  result: string | undefined;
  /** Whether other calls may see something else after it. */
  changes: boolean;
  /** Whether it lets time pass, after which a look can show something new. */
  waits: boolean;
  /** What it did where nobody can take it back, see `outsideAction`. */
  outside: OutsideAction | undefined;
}

const WAITS_RE = /\b(?:sleep|wait|timeout\s+\/t)\b/i;

/** False only for a call after which every other one answers as before. */
function mayChangeSomething(tool: string, args: Record<string, unknown>): boolean {
  if (WAITS_RE.test(String(args["command"] ?? ""))) return true;
  // Scrolling changes nothing, and yet shows another part of the page.
  if (tool === "operate") return args["action"] !== "controls";
  const { actionKinds } = classifyReceiptEvidence(tool, args, JSON.stringify(args), "");
  return !actionKinds.every((kind) => kind === "read_only" || kind === "file_read" || kind === "command");
}

/**
 * A call that reaches somebody, or a place outside of this computer: a message, a post, a reminder,
 * a ring, a skipped song. Each time it runs, it happens once more.
 */
interface OutsideAction {
  readonly key: string;
  /**
   * What is allowed beyond what he asked for. None where the call tells by itself that it did it.
   * `once more` where it does not, as with a request to a server. `after a change` where it may be
   * meant for another try then: a click on "Send" once other words were typed, a test that notifies.
   */
  readonly again: "never" | "once more" | "after a change";
}

/** Playing, pausing and a volume are set, and are as they were when set again. */
const SETS_HOW_IT_IS_RE = /^sound:(?!next|prev)/;
const CONNECTOR_RE = /^mcp|[.:/]|__/i;
const REACHES_OUT_RE =
  /^(?:send|post|reply|respond|comment|message|email|mail|text|notify|invite|share|forward|ring|call|dial|create|add|book|order|buy|pay|purchase|checkout|reserve|submit|publish|schedule|transfer|donate|skip|next|previous|remind|trigger|dispatch)$/;
const BUTTON_THAT_REACHES_OUT_RE =
  /\b(?:send|post|reply|comment|submit|publish|order|buy|pay|book|reserve|checkout|check\s+out|invite|share)\b/i;
const COMMAND_THAT_REACHES_OUT_RE = /^(?:send|send-file|(?:send|delete)-request|post|reply|comment|show|notify|ring|skip|print)$/;
const ASKS_A_SERVER_RE = /\b(?:curl|wget|https?|xh|Invoke-(?:RestMethod|WebRequest))\b/i;
/** Where requests are tests of what he is working on. */
const HIS_OWN_SERVER_RE = /\blocalhost\b|\b127\.\d+\.\d+\.\d+\b|\b0\.0\.0\.0\b|\[::1\]|\.(?:local|test|internal)\b|\$\{?\w/i;
const KINDS_THAT_REACH_OUT: ReadonlySet<string> = new Set(["message_send", "form_submit", "calendar_write", "reminder_create"]);

function outsideAction(tool: string, args: Record<string, unknown>): OutsideAction | undefined {
  const once = buildToolActionDedupKey(tool, args);
  if (once !== null) return SETS_HOW_IT_IS_RE.test(once) ? undefined : { key: once, again: "never" };
  const key = `${tool}\u0000${canonicalizeArgs(args)}`;
  if (tool === "operate") {
    const pressed = args["action"] === "click" && BUTTON_THAT_REACHES_OUT_RE.test(String(args["name"] ?? ""));
    return pressed ? { key, again: "after a change" } : undefined;
  }
  const evidence = (): readonly string[] => classifyReceiptEvidence(tool, args, JSON.stringify(args), "").actionKinds;
  if (tool === "run_command" || tool === "remote") {
    const command = String(args["command"] ?? "");
    const deeds = deedsOfCommand(command);
    if (deeds.length > 0 && deeds.every((deed) => COMMAND_THAT_REACHES_OUT_RE.test(deed))) {
      // `mail` and `playerctl next` do nothing else.
      if (!ASKS_A_SERVER_RE.test(command)) return { key, again: "never" };
      return { key, again: HIS_OWN_SERVER_RE.test(command) ? "after a change" : "once more" };
    }
    const reaches =
      deeds.some((deed) => COMMAND_THAT_REACHES_OUT_RE.test(deed)) ||
      evidence().some((kind) => KINDS_THAT_REACH_OUT.has(kind));
    return reaches ? { key, again: "after a change" } : undefined;
  }
  if (!CONNECTOR_RE.test(tool)) return undefined;
  // "slack_post", not the "post" in "blog.get_post".
  const words = [...wordsIn(tool.split(/[.:/]|__/).at(-1) ?? tool), ...wordsIn(String(args["action"] ?? ""))];
  if (!words.some((word) => REACHES_OUT_RE.test(word))) return undefined;
  const kinds = evidence();
  return kinds.includes("read_only") || kinds.includes("file_write") ? undefined : { key, again: "never" };
}

/**
 * Deterministic loop-breaker inspecting every tool call attempt in a turn. A loop leads nowhere:
 * it repeats a call, or two calls in turn, and gets the answers it had. Caught are such repeats,
 * consecutive same-tool failures, and repeated malformed-argument loops. What reaches out of this
 * computer runs as often as he asked for it and no more.
 */
export class ToolLoopGuard {
  private readonly maxExactRepeats: number;
  private readonly maxConsecutiveFailures: number;
  private readonly perToolMaxConsecutiveFailures: Readonly<Record<string, number>>;
  private readonly maxSchemaFailures: number;
  private readonly maxCallsPerTurn: number;
  private readonly askedFor: ToolLoopGuardOptions["timesAskedFor"];
  private readonly history: RecordedCall[] = [];
  /** Where the job was last begun: a loop has to have come about since. */
  private startedAt = 0;
  private _schemaRejections = 0;
  private _loopBreaks = 0;
  private _lastBreakReason: string | null = null;

  constructor(options: ToolLoopGuardOptions = {}) {
    this.maxExactRepeats = Math.max(2, options.maxExactRepeats ?? 3);
    this.maxConsecutiveFailures = Math.max(2, options.maxConsecutiveFailures ?? 3);
    this.perToolMaxConsecutiveFailures =
      options.perToolMaxConsecutiveFailures ?? DEFAULT_PER_TOOL_MAX_CONSECUTIVE_FAILURES;
    this.maxSchemaFailures = Math.max(1, options.maxSchemaFailures ?? 2);
    this.maxCallsPerTurn = Math.max(4, options.maxCallsPerTurn ?? DEFAULT_MAX_TOOL_STEPS);
    this.askedFor = options.timesAskedFor;
  }

  private timesAskedFor(tool: string, args: unknown): number {
    return this.askedFor?.(tool, isPlainRecord(args) ? args : {}) ?? 1;
  }

  private trip(reason: string): LoopCheckDecision {
    this._loopBreaks += 1;
    this._lastBreakReason = reason;
    return { allowed: false, reason };
  }

  /**
   * The model no longer sees what it did and may go through its job once more. That is no loop, and
   * is judged by itself; what has happened outside of this computer still has.
   */
  startOver(): void {
    this.startedAt = this.history.length;
  }

  checkBeforeCall(tool: string, args: unknown): LoopCheckDecision {
    if (this.history.length >= this.maxCallsPerTurn) {
      return this.trip(
        `Loop guard halted "${tool}": reached ${this.maxCallsPerTurn} tool calls in one turn.`,
      );
    }

    const sig = `${tool}\u0000${canonicalizeArgs(args)}`;
    const history = this.history.slice(this.startedAt);
    const sinceChange = history.slice(history.findLastIndex((h) => h.waits || (h.ok && h.changes)) + 1);

    // What happened outside happened, whatever ran since. Only a try that failed is worth another.
    const timesDone = this.timesDoneOutside(tool, isPlainRecord(args) ? args : {});
    if (timesDone > 0 && timesDone >= this.timesAskedFor(tool, args)) {
      return this.trip(
        `Loop guard halted "${tool}": this very action already happened ${timesDone} time(s), as often as it was asked for. ` +
          "This call did nothing: go on to the next step, or tell the user how often it really ran, no more.",
      );
    }

    // Asked for five times it is called five times; otherwise the same answer again leads nowhere.
    const timesInVain = this.timesInVain(sig, history, sinceChange);
    if (timesInVain >= Math.max(this.maxExactRepeats, this.timesAskedFor(tool, args))) {
      return this.trip(
        `Loop guard halted "${tool}": called with identical arguments ${timesInVain} times already, ` +
          "each time with the same answer. This call did nothing: tell the user how often it really ran, no more.",
      );
    }

    // Fail-fast if the model failed twice with identical arguments and nothing changed in between.
    if (sinceChange.filter((h) => h.key === sig && !h.ok).length >= 2) {
      return this.trip(
        `Loop guard halted "${tool}": failed twice with identical arguments and nothing has changed since.`,
      );
    }

    // Consecutive failure breaker for one tool (even with slightly tweaked args).
    let tailFailCount = 0;
    for (let i = history.length - 1; i >= 0; i -= 1) {
      const h = history[i];
      if (!h || h.tool !== tool || h.ok) break;
      tailFailCount += 1;
    }
    const failureLimit = this.perToolMaxConsecutiveFailures[tool] ?? this.maxConsecutiveFailures;
    if (tailFailCount >= failureLimit) {
      return this.trip(
        `Loop guard halted "${tool}": failed ${tailFailCount} consecutive times without recovery.`,
      );
    }

    // Schema rejection breaker.
    const schemaFails = history.filter((h) => h.tool === tool && h.schemaInvalid).length;
    if (schemaFails >= this.maxSchemaFailures) {
      return this.trip(
        `Loop guard halted "${tool}": emitted ${schemaFails} schema-invalid argument payloads.`,
      );
    }

    // An action and a look may take turns for as long as they show anything new.
    if (this.isGoingInCircles(DEFAULT_MAX_TOOL_STEPS) && this.history.length >= this.timesAskedFor(tool, args)) {
      return this.trip(
        `Loop guard halted "${tool}": the last ${DEFAULT_MAX_TOOL_STEPS} calls all gave an answer you already had.`,
      );
    }

    // Alternating A -> B -> A -> B oscillation check (`B -> A -> B` in history, now attempting `A` again).
    // "Next song", "what is playing", "next song" is none: the one changes what the other sees.
    const [prev3, prev2, prev1] = sinceChange.slice(-3);
    if (prev1 && prev2 && prev3 && sig === prev2.key && prev1.key === prev3.key && prev1.key !== sig) {
      if (prev1.result === prev3.result) {
        return this.trip(
          `Loop guard halted "${tool}": detected alternating cycle (${prev2.tool} <-> ${prev1.tool}).`,
        );
      }
    }

    return { allowed: true };
  }

  /**
   * How often this action has happened outside of this computer, 0 where it may well be done again.
   * One that does not tell by itself what came of it gets a second try, and some of those a new
   * start after a change. The same change made over again is a part of the loop and no new start.
   */
  private timesDoneOutside(tool: string, args: Record<string, unknown>): number {
    const action = outsideAction(tool, args);
    if (action === undefined) return 0;
    const done = (calls: readonly RecordedCall[]): RecordedCall[] =>
      calls.filter((h) => h.ok && h.outside?.key === action.key);
    if (action.again !== "after a change") {
      const times = done(this.history).length;
      return action.again === "once more" && times < 2 ? 0 : times;
    }
    const start = this.history.findLastIndex(
      (h, at) => h.ok && h.changes && !h.waits && !h.outside && this.history.findIndex((one) => one.key === h.key) === at,
    );
    const since = done(this.history.slice(start + 1));
    const same = since.filter((h) => h.result === since.at(-1)?.result).length;
    return same < 2 ? 0 : same;
  }

  /**
   * How often this call has come back with the answer it gave last, with nothing in between that
   * could have made it another. A look counts since the last change, anything else in one run.
   */
  private timesInVain(
    key: string,
    history: readonly RecordedCall[],
    sinceChange: readonly RecordedCall[],
  ): number {
    const last = history.at(-1);
    const inOneRun = last?.key === key && last.ok && last.changes;
    if (inOneRun && last.waits) return 0;
    const seen = inOneRun
      ? history.slice(history.findLastIndex((h) => h.key !== key) + 1)
      : sinceChange.filter((h) => h.key === key);
    const latest = seen.at(-1);
    return seen.length - 1 - seen.findLastIndex((h) => h.ok !== latest?.ok || h.result !== latest.result);
  }

  recordOutcome(
    tool: string,
    args: unknown,
    outcome: { ok: boolean; schemaInvalid?: boolean; result?: string },
  ): void {
    const schemaInvalid = outcome.schemaInvalid === true;
    if (schemaInvalid) this._schemaRejections += 1;
    const input = isPlainRecord(args) ? args : {};
    this.history.push({
      tool,
      key: `${tool}\u0000${canonicalizeArgs(args)}`,
      ok: outcome.ok,
      schemaInvalid,
      result: outcome.result,
      changes: mayChangeSomething(tool, input),
      waits: WAITS_RE.test(String(input["command"] ?? "")),
      outside: outsideAction(tool, input),
    });
  }

  /** True when the last `calls` calls all came back with an answer she already had. */
  private isGoingInCircles(calls: number): boolean {
    const history = this.history.slice(this.startedAt);
    const before = history.length - calls;
    return (
      before > 0 &&
      history
        .slice(before)
        .every((h, i) =>
          history.slice(0, before + i).some((earlier) => earlier.key === h.key && earlier.result === h.result),
        )
    );
  }

  stats(): {
    totalCalls: number;
    schemaRejections: number;
    loopBreaks: number;
    lastBreakReason: string | null;
    /** The turn may end at its step limit, but is not to be carried on in another one. */
    goingInCircles: boolean;
  } {
    return {
      totalCalls: this.history.length,
      schemaRejections: this._schemaRejections,
      loopBreaks: this._loopBreaks,
      lastBreakReason: this._lastBreakReason,
      goingInCircles: this.isGoingInCircles(Math.ceil(this.maxCallsPerTurn / 2)),
    };
  }
}

/**
 * Wraps routed `ChatSessionModelFunctions` with:
 * - recursively hardened `additionalProperties: false` parameter schemas for GBNF decoding
 * - strict pre-execution schema validation (`validateToolArguments`)
 * - deterministic per-turn `ToolLoopGuard` circuit breakers
 */
export interface RejectedToolCallTrace {
  tool: string;
  input: string;
  result: string;
  gateReason: string;
}

export function hardenFunctionsForGrammar(
  functions: ChatSessionModelFunctions,
  loopGuard?: ToolLoopGuard,
  failedPattern?: RegExp,
  onRejected?: (entry: RejectedToolCallTrace) => void,
): ChatSessionModelFunctions {
  const out: Record<string, ChatSessionModelFunctions[string]> = {};
  for (const [toolName, fn] of Object.entries(functions)) {
    if (!fn) continue;
    const hardenedParams = fn.params ? hardenJsonSchema(fn.params) : undefined;
    out[toolName] = {
      ...(fn.description !== undefined ? { description: fn.description } : {}),
      ...(hardenedParams !== undefined
        ? { params: hardenedParams as ChatSessionModelFunctions[string]["params"] }
        : {}),
      handler: async (rawInput: unknown): Promise<string> => {
        if (hardenedParams) {
          const valid = validateToolArguments(hardenedParams, rawInput);
          if (!valid.ok) {
            loopGuard?.recordOutcome(toolName, rawInput, { ok: false, schemaInvalid: true });
            const msg = `Schema validation rejected arguments for "${toolName}": ${valid.errors.join("; ")}. Fix the JSON structure cleanly or answer without calling this tool again.`;
            onRejected?.({
              tool: toolName,
              input: JSON.stringify(rawInput) ?? "",
              result: msg,
              gateReason: "schema_validation",
            });
            return msg;
          }
        }
        if (loopGuard) {
          const check = loopGuard.checkBeforeCall(toolName, rawInput);
          if (!check.allowed) {
            const msg = `${check.reason ?? "Tool loop halted."} Stop retrying tools and answer directly from what you already know.`;
            onRejected?.({
              tool: toolName,
              input: JSON.stringify(rawInput) ?? "",
              result: msg,
              gateReason: check.reason ?? "loop_guard",
            });
            return msg;
          }
        }
        const res = String(await fn.handler(rawInput as never));
        const failed = failedPattern ? failedPattern.test(res) : res.startsWith("That failed:");
        loopGuard?.recordOutcome(toolName, rawInput, { ok: !failed, result: res });
        return res;
      },
    };
  }
  return out;
}

// --- Per-Checkpoint GBNF Non-Empty Response Preflight ---------------------

export interface GbnfPreflightProbeResult {
  checkpointId: string;
  multimodal: boolean;
  gbnfSafe: boolean;
  emptyResponseDetected: boolean;
  fallbackMode: "strict-gbnf" | "json-schema-validator-only";
  rawSample: string;
  latencyMs: number;
  checkedAtMs: number;
  reason: string;
}

export type GbnfPreflightProbeFn = (
  prompt: string,
  gbnfGrammar: string,
) => Promise<{ text: string; tokensGenerated?: number }>;

const DEFAULT_PREFLIGHT_SCHEMA: JsonSchemaLike = {
  type: "object",
  additionalProperties: false,
  required: ["ok", "status"],
  properties: {
    ok: { type: "boolean" },
    status: { type: "string", minLength: 1 },
  },
};

const DEFAULT_PREFLIGHT_PROMPT =
  'Return strictly valid JSON matching {"ok": true, "status": "ready"}.';

/**
 * Matches checkpoints known to suffer from empty-response/BOS-EOS collisions under strict
 * llama.cpp GBNF grammars (notably Qwen3-VL / Qwen2.5-VL multimodal checkpoints).
 */
const GBNF_SENSITIVE_CHECKPOINT_RE =
  /\b(?:qwen3(?:\.\d+)?-vl|qwen2\.5-vl|qwen-vl|internvl|minicpm-v|minicpm-o)\b/i;

export function isKnownGbnfSensitiveCheckpoint(checkpointId: string): boolean {
  return GBNF_SENSITIVE_CHECKPOINT_RE.test(checkpointId.trim());
}

/**
 * Executes a deterministic single-turn GBNF probe against a checkpoint to verify it emits
 * a non-empty schema-valid JSON response under strict GBNF decoding rather than returning
 * an empty string (Qwen3-VL strict-grammar bug).
 */
export async function runGbnfCheckpointPreflight(
  checkpointId: string,
  probeFn: GbnfPreflightProbeFn,
  options: {
    multimodal?: boolean;
    schema?: JsonSchemaLike;
    prompt?: string;
    nowMs?: () => number;
  } = {},
): Promise<GbnfPreflightProbeResult> {
  const cleanId = checkpointId.trim() || "unknown-checkpoint";
  const multimodal = options.multimodal === true;
  const schema = hardenJsonSchema(options.schema ?? DEFAULT_PREFLIGHT_SCHEMA);
  const gbnf = compileJsonSchemaToGbnf(schema, "root");
  const prompt = options.prompt ?? DEFAULT_PREFLIGHT_PROMPT;
  const now = options.nowMs ?? (() => Date.now());
  const started = now();

  let rawText: string;
  let tokensGenerated: number | undefined;
  try {
    const out = await probeFn(prompt, gbnf);
    rawText = typeof out.text === "string" ? out.text : "";
    tokensGenerated = out.tokensGenerated;
  } catch (err) {
    const latencyMs = Math.max(0, now() - started);
    return {
      checkpointId: cleanId,
      multimodal,
      gbnfSafe: false,
      emptyResponseDetected: false,
      fallbackMode: "json-schema-validator-only",
      rawSample: "",
      latencyMs,
      checkedAtMs: now(),
      reason: `GBNF preflight probe threw (${err instanceof Error ? err.message : String(err)}); disabling strict GBNF in favor of runtime JSON Schema validation.`,
    };
  }

  const latencyMs = Math.max(0, now() - started);
  const trimmed = rawText.trim();
  if (trimmed.length === 0 || tokensGenerated === 0) {
    return {
      checkpointId: cleanId,
      multimodal,
      gbnfSafe: false,
      emptyResponseDetected: true,
      fallbackMode: "json-schema-validator-only",
      rawSample: "",
      latencyMs,
      checkedAtMs: now(),
      reason: `Checkpoint "${cleanId}" returned an empty response under strict GBNF (known Qwen3-VL grammar conflict); falling back to json-schema-validator-only.`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      checkpointId: cleanId,
      multimodal,
      gbnfSafe: false,
      emptyResponseDetected: false,
      fallbackMode: "json-schema-validator-only",
      rawSample: trimmed.slice(0, 200),
      latencyMs,
      checkedAtMs: now(),
      reason: `Checkpoint "${cleanId}" emitted non-JSON output under strict GBNF; falling back to json-schema-validator-only.`,
    };
  }

  const valid = validateToolArguments(schema, parsed);
  if (!valid.ok) {
    return {
      checkpointId: cleanId,
      multimodal,
      gbnfSafe: false,
      emptyResponseDetected: false,
      fallbackMode: "json-schema-validator-only",
      rawSample: trimmed.slice(0, 200),
      latencyMs,
      checkedAtMs: now(),
      reason: `Checkpoint "${cleanId}" failed GBNF probe schema validation (${valid.errors.join("; ")}); falling back to json-schema-validator-only.`,
    };
  }

  return {
    checkpointId: cleanId,
    multimodal,
    gbnfSafe: true,
    emptyResponseDetected: false,
    fallbackMode: "strict-gbnf",
    rawSample: trimmed.slice(0, 200),
    latencyMs,
    checkedAtMs: now(),
    reason: `Checkpoint "${cleanId}" passed non-empty GBNF preflight check.`,
  };
}

/**
 * Per-checkpoint cache of GBNF preflight results so each loaded GGUF/multimodal pair is
 * probed once per session and unsafe checkpoints automatically bypass strict GBNF while
 * retaining full runtime `validateToolArguments` + `ToolLoopGuard` protection.
 */
export class GbnfCheckpointPreflightCache {
  private readonly results = new Map<string, GbnfPreflightProbeResult>();

  private static keyOf(checkpointId: string, multimodal: boolean): string {
    return `${checkpointId.trim().toLowerCase()}::${multimodal ? "mm" : "text"}`;
  }

  getCached(checkpointId: string, multimodal = false): GbnfPreflightProbeResult | null {
    return this.results.get(GbnfCheckpointPreflightCache.keyOf(checkpointId, multimodal)) ?? null;
  }

  async preflight(
    checkpointId: string,
    probeFn: GbnfPreflightProbeFn,
    options: {
      multimodal?: boolean;
      schema?: JsonSchemaLike;
      prompt?: string;
      force?: boolean;
      nowMs?: () => number;
    } = {},
  ): Promise<GbnfPreflightProbeResult> {
    const multimodal = options.multimodal === true;
    const key = GbnfCheckpointPreflightCache.keyOf(checkpointId, multimodal);
    if (!options.force) {
      const existing = this.results.get(key);
      if (existing) return existing;
    }
    const result = await runGbnfCheckpointPreflight(checkpointId, probeFn, options);
    this.results.set(key, result);
    return result;
  }

  shouldUseStrictGbnf(
    checkpointId: string,
    multimodal = false,
  ): { useGbnf: boolean; reason: string; cached: GbnfPreflightProbeResult | null } {
    const cached = this.getCached(checkpointId, multimodal);
    if (cached) {
      return { useGbnf: cached.gbnfSafe, reason: cached.reason, cached };
    }
    if (multimodal || isKnownGbnfSensitiveCheckpoint(checkpointId)) {
      return {
        useGbnf: false,
        reason: `Checkpoint "${checkpointId}" requires a passing non-empty GBNF preflight before enabling strict GBNF.`,
        cached: null,
      };
    }
    return {
      useGbnf: true,
      reason: `Checkpoint "${checkpointId}" is not flagged as GBNF-sensitive.`,
      cached: null,
    };
  }

  invalidate(checkpointId: string, multimodal?: boolean): void {
    if (multimodal !== undefined) {
      this.results.delete(GbnfCheckpointPreflightCache.keyOf(checkpointId, multimodal));
      return;
    }
    this.results.delete(GbnfCheckpointPreflightCache.keyOf(checkpointId, false));
    this.results.delete(GbnfCheckpointPreflightCache.keyOf(checkpointId, true));
  }

  listResults(): GbnfPreflightProbeResult[] {
    return [...this.results.values()];
  }

  clear(): void {
    this.results.clear();
  }
}
