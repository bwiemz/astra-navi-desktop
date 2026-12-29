import type { ChatSessionModelFunctions } from "node-llama-cpp";
import { RepeatLimit, sameCallKey, usedUp, type GuardedFunction } from "./repeatLimit.ts";
import {
  DEFAULT_MAX_TOOL_STEPS,
  StreamingToolParamGuardError,
  type StreamingParamGuardFailureKind,
} from "./sharedToolLoop.ts";
import { isDeclinedOrRefusedToolResult, isFailedToolResult } from "./toolFailureWords.ts";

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

/** A limit that llama.cpp's grammars take: it refuses to repeat a rule more than 2,000 times. */
function isCount(limit: unknown): limit is number {
  return typeof limit === "number" && Number.isInteger(limit) && limit >= 1 && limit <= 1_500;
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
    if (typ === "string" && isCount(clean["maxLength"])) {
      rules.set(id, `"\\"" ([^"\\\\\\x00-\\x1f] | "\\\\" (["\\\\/bfnrt] | "u" [0-9a-fA-F]{4})){0,${clean["maxLength"]}} "\\"" ws`);
      return id;
    }
    if (typ === "string") return "json-string";
    if (typ === "integer") return "json-integer";
    if (typ === "number") return "json-number";
    if (typ === "boolean") return "json-boolean";
    if (typ === "null") return "json-null";
    if (typ === "array") {
      const itemRule = clean["items"] ? emitRule(clean["items"], `${hint}-item`) : "json-value";
      const more = isCount(clean["maxItems"]) ? `{0,${clean["maxItems"] - 1}}` : "*";
      rules.set(id, `"[" ws (${itemRule} ("," ws ${itemRule})${more})? "]" ws`);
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
  /** How often his request asks for this call, `Infinity` for "until I say stop", where it says so. */
  timesAskedFor?: (tool: string, args: Record<string, unknown>) => number | undefined;
  /** True for a connector's tool whose own server says that it changes something. */
  isDeclaredToChange?: (tool: string) => boolean;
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
  /** Whether the tool itself broke down, as against a command that ended badly or a button not found. */
  broke: boolean;
  schemaInvalid: boolean;
  /** What it answered, where the caller tells. */
  result: string | undefined;
  /** Whether another call may answer something new after it, because it did something or time passed. */
  isNews: boolean;
  /** Whether it was itself such a call, so that its own answers count in one run only. */
  movesOn: boolean;
}

const WAITS_RE = /\b(?:sleep|wait|timeout\s+\/t)\b/i;

/**
 * Deterministic loop-breaker inspecting every tool call attempt in a turn. A loop leads nowhere:
 * it repeats a call, or two calls in turn, and gets the answers it had. Caught are such repeats,
 * consecutive same-tool failures, and repeated malformed-argument loops. How often a call may do
 * what it does is for `RepeatLimit` to say.
 */
export class ToolLoopGuard {
  private readonly maxExactRepeats: number;
  private readonly maxConsecutiveFailures: number;
  private readonly perToolMaxConsecutiveFailures: Readonly<Record<string, number>>;
  private readonly maxSchemaFailures: number;
  private readonly maxCallsPerTurn: number;
  private readonly timesAskedFor: NonNullable<ToolLoopGuardOptions["timesAskedFor"]>;
  readonly isDeclaredToChange: (tool: string) => boolean;
  private readonly repeats: RepeatLimit;
  private readonly history: RecordedCall[] = [];
  /** Calls from before the job was begun once more: a loop has to have come about since. */
  private callsBefore = 0;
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
    this.timesAskedFor = options.timesAskedFor ?? (() => undefined);
    this.isDeclaredToChange = options.isDeclaredToChange ?? (() => false);
    // He may mean the second message that says the same. A loop makes a fourth.
    this.repeats = new RepeatLimit(
      (tool, args) => this.timesAskedFor(tool, args) ?? this.maxExactRepeats,
      this.isDeclaredToChange,
    );
  }

  private trip(reason: string): LoopCheckDecision {
    this._loopBreaks += 1;
    this._lastBreakReason = reason;
    return { allowed: false, reason };
  }

  /**
   * The model no longer sees what it did and may go through its job once more. That is no loop, and
   * is judged by itself. How often a call has done what it does still counts.
   */
  startOver(): void {
    this.callsBefore += this.history.length;
    this.history.length = 0;
  }

  checkBeforeCall(tool: string, args: unknown): LoopCheckDecision {
    if (this.callsBefore + this.history.length >= this.maxCallsPerTurn) {
      return this.trip(
        `Loop guard halted "${tool}": reached ${this.maxCallsPerTurn} tool calls in one turn.`,
      );
    }

    const timesUsedUp = this.repeats.timesUsedUp(tool, args);
    if (timesUsedUp > 0) {
      return this.trip(`Loop guard halted "${tool}": ${usedUp(tool, timesUsedUp)}`);
    }

    const sig = sameCallKey(tool, args);
    const sinceNews = this.history.slice(this.history.findLastIndex((h) => h.isNews) + 1);
    const asked = this.timesAskedFor(tool, isPlainRecord(args) ? args : {}) ?? 1;

    // Asked for five times it is called five times; otherwise the same answer again leads nowhere.
    const timesInVain = this.timesInVain(sig, sinceNews);
    if (timesInVain >= Math.max(this.maxExactRepeats, asked)) {
      return this.trip(
        `Loop guard halted "${tool}": called with identical arguments ${timesInVain} times already, ` +
          "each time with the same answer. This call did nothing: tell the user how often it really ran, no more.",
      );
    }

    // Fail-fast if the tool broke down twice with identical arguments and nothing changed in between.
    if (sinceNews.filter((h) => h.key === sig && h.broke).length >= 2) {
      return this.trip(
        `Loop guard halted "${tool}": failed twice with identical arguments and nothing has changed since.`,
      );
    }

    // Consecutive failure breaker for one tool (even with slightly tweaked args).
    let tailFailCount = 0;
    for (let i = this.history.length - 1; i >= 0; i -= 1) {
      const h = this.history[i];
      if (!h || h.tool !== tool || !h.broke) break;
      tailFailCount += 1;
    }
    const failureLimit = this.perToolMaxConsecutiveFailures[tool] ?? this.maxConsecutiveFailures;
    if (tailFailCount >= failureLimit) {
      return this.trip(
        `Loop guard halted "${tool}": failed ${tailFailCount} consecutive times without recovery.`,
      );
    }

    // Schema rejection breaker.
    const schemaFails = this.history.filter((h) => h.tool === tool && h.schemaInvalid).length;
    if (schemaFails >= this.maxSchemaFailures) {
      return this.trip(
        `Loop guard halted "${tool}": emitted ${schemaFails} schema-invalid argument payloads.`,
      );
    }

    // An action and a look may take turns for as long as they show anything new.
    if (this.isGoingInCircles(DEFAULT_MAX_TOOL_STEPS) && this.history.length >= asked) {
      return this.trip(
        `Loop guard halted "${tool}": the last ${DEFAULT_MAX_TOOL_STEPS} calls all gave an answer you already had.`,
      );
    }

    // Alternating A -> B -> A -> B oscillation check (`B -> A -> B` in history, now attempting `A` again).
    // "Next song", "what is playing", "next song" is none: the one changes what the other sees.
    const [prev3, prev2, prev1] = sinceNews.slice(-3);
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
   * How often this call has come back with the answer it gave last, with nothing in between that
   * could have made it another. What moves on through a page counts in one run, the rest since
   * there was news.
   */
  private timesInVain(key: string, sinceNews: readonly RecordedCall[]): number {
    const last = this.history.at(-1);
    const seen =
      last?.key === key && last.movesOn
        ? this.history.slice(this.history.findLastIndex((h) => h.key !== key) + 1)
        : sinceNews.filter((h) => h.key === key);
    const latest = seen.at(-1);
    return seen.length - 1 - seen.findLastIndex((h) => h.result !== latest?.result);
  }

  recordOutcome(
    tool: string,
    args: unknown,
    outcome: { ok: boolean; schemaInvalid?: boolean; result?: string },
  ): void {
    const schemaInvalid = outcome.schemaInvalid === true;
    if (schemaInvalid) this._schemaRejections += 1;
    const harmless = this.repeats.harmless(tool, args);
    const result = outcome.result ?? "";
    const isDone = outcome.ok && !isDeclinedOrRefusedToolResult(result);
    if (isDone) this.repeats.add(tool, args);
    this.history.push({
      tool,
      key: sameCallKey(tool, args),
      broke: !outcome.ok && (result === "" || /^That failed\b/.test(result)),
      schemaInvalid,
      result: outcome.result,
      isNews: (isDone && harmless !== "looks") || WAITS_RE.test(String(isPlainRecord(args) ? args["command"] : "")),
      movesOn: isDone && harmless === "moves about",
    });
  }

  /** True when the last `calls` calls all came back with an answer she already had. */
  private isGoingInCircles(calls: number): boolean {
    const before = this.history.length - calls;
    return (
      before > 0 &&
      this.history
        .slice(before)
        .every((h, i) =>
          this.history.slice(0, before + i).some((earlier) => earlier.key === h.key && earlier.result === h.result),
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
      totalCalls: this.callsBefore + this.history.length,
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
  onRejected?: (entry: RejectedToolCallTrace) => void,
): ChatSessionModelFunctions {
  const out: Record<string, GuardedFunction> = {};
  for (const [toolName, fn] of Object.entries(functions)) {
    if (!fn) continue;
    const hardenedParams = fn.params ? hardenJsonSchema(fn.params) : undefined;
    out[toolName] = {
      ...(fn.description !== undefined ? { description: fn.description } : {}),
      ...(hardenedParams !== undefined
        ? { params: hardenedParams as ChatSessionModelFunctions[string]["params"] }
        : {}),
      ...(loopGuard ? { isDeclaredToChange: loopGuard.isDeclaredToChange } : {}),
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
        loopGuard?.recordOutcome(toolName, rawInput, { ok: !isFailedToolResult(res), result: res });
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
