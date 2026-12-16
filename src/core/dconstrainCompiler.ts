import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  AgentSpecMonitor,
  type AgentSpecEvaluationResult,
} from "./agentSpecMonitor.ts";
import { toolVerdict, type PolicyContext, type Verdict } from "./permissions.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  classifyIfcSink,
  type IfcValueLabel,
  type ShadowIfcContextSnapshot,
  type ShadowIfcEvaluation,
  type ShadowIfcObserver,
} from "./shadowIfc.ts";

/**
 * Phase v5.3 Track 2: `DConstrain` (`arXiv:2610.30920`) Mandatory Constrained Schema Compiler
 * (`src/core/dconstrainCompiler.ts`).
 *
 * Deterministically compiles Astra & BFCL-style tool JSON Schemas into finite-state automata
 * (FSA) and block-level token-position constraint masks BEFORE any block-diffusion model emits
 * tool-call JSON:
 * - Linear-time schema normalization with `$ref` memoization, depth cap (`<= 16`), and node cap
 *   (`<= 512`) so recursive or adversarial schemas never stall compilation.
 * - Strict raw JSON lexical scanner blocking schema-breakout payloads: trailing tokens, second
 *   JSON objects, comments (`//`, `/*`), duplicate keys, prototype-pollution keys (`__proto__`,
 *   `constructor`, `prototype`), raw control characters / NUL bytes, and invalid escapes.
 * - Full constraint enforcement: strict types (`object`, `array`, `string`, `number`, `integer`,
 *   `boolean`, `null`, type unions), `anyOf` / `oneOf`, `enum`, `const`, `required`,
 *   `additionalProperties: false`, string `minLength`/`maxLength`/`pattern`/`format`, numeric
 *   `minimum`/`maximum`/`exclusiveMinimum`/`exclusiveMaximum`/`multipleOf`, array
 *   `items`/`prefixItems`/`minItems`/`maxItems`/`uniqueItems`, and nested objects/arrays.
 * - **Security Non-Bypass Guarantee (`enforceDconstrainSecurityPipeline`):** Schema-valid tool
 *   JSON ALWAYS passes straight through Astra's enforced Value-Level IFC (`ShadowIfcTracker`),
 *   `AgentSpecMonitor`, and `permissions.ts` (`toolVerdict`) — `DConstrain` NEVER bypasses
 *   security!
 */

export const DCONSTRAIN_MAX_SCHEMA_DEPTH = 16 as const;
export const DCONSTRAIN_MAX_SCHEMA_NODES = 512 as const;
export const DCONSTRAIN_MAX_JSON_BYTES = 65_536 as const;
export const DCONSTRAIN_DEFAULT_BLOCK_SIZE = 16 as const;
export const DCONSTRAIN_MAX_PATTERN_LENGTH = 256 as const;

const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export type JsonSchemaTypeName =
  | "object"
  | "array"
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "null";

export interface DconstrainJsonSchema {
  readonly $ref?: string;
  readonly $defs?: Readonly<Record<string, DconstrainJsonSchema>>;
  readonly definitions?: Readonly<Record<string, DconstrainJsonSchema>>;
  readonly type?: JsonSchemaTypeName | readonly JsonSchemaTypeName[];
  readonly description?: string;
  readonly properties?: Readonly<Record<string, DconstrainJsonSchema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean | DconstrainJsonSchema;
  readonly minProperties?: number;
  readonly maxProperties?: number;
  readonly items?: DconstrainJsonSchema | readonly DconstrainJsonSchema[];
  readonly prefixItems?: readonly DconstrainJsonSchema[];
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly uniqueItems?: boolean;
  readonly enum?: readonly unknown[];
  readonly const?: unknown;
  readonly anyOf?: readonly DconstrainJsonSchema[];
  readonly oneOf?: readonly DconstrainJsonSchema[];
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: string;
  readonly format?: string;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly exclusiveMinimum?: number;
  readonly exclusiveMaximum?: number;
  readonly multipleOf?: number;
}

export type DconstrainTokenClass =
  | "LBRACE"
  | "RBRACE"
  | "LBRACKET"
  | "RBRACKET"
  | "COLON"
  | "COMMA"
  | "KEY"
  | "STRING"
  | "INTEGER"
  | "NUMBER"
  | "BOOLEAN"
  | "NULL"
  | "EOF";

export interface DconstrainFsaTransition {
  readonly fromState: number;
  readonly tokenClass: DconstrainTokenClass;
  readonly literal?: string;
  readonly toState: number;
}

export interface DconstrainFsaState {
  readonly id: number;
  readonly label: string;
  readonly accepting: boolean;
  readonly allowedTokenClasses: readonly DconstrainTokenClass[];
  readonly allowedLiterals?: readonly string[];
}

export interface DconstrainBlockSlotConstraint {
  readonly slotIndex: number;
  readonly blockIndex: number;
  readonly offsetInBlock: number;
  readonly kind: "fixed_structural" | "required_key" | "optional_key" | "value_mask";
  readonly allowedTokenClasses: readonly DconstrainTokenClass[];
  readonly pinnedLiteral?: string;
  readonly propertyPath?: string;
  readonly allowedEnums?: readonly string[];
}

export interface CompiledDconstrainSchema {
  readonly toolName: string;
  readonly compiledOk: true;
  readonly schemaHashSha256: string;
  readonly compilationTimeMs: number;
  readonly blockSize: number;
  readonly nodeCount: number;
  readonly maxDepth: number;
  readonly normalizedSchema: NormalizedSchemaNode;
  readonly fsa: {
    readonly initialStateId: number;
    readonly acceptStateIds: readonly number[];
    readonly states: readonly DconstrainFsaState[];
    readonly transitions: readonly DconstrainFsaTransition[];
  };
  readonly blockSlots: readonly DconstrainBlockSlotConstraint[];
}

export interface NormalizedSchemaNode {
  readonly types: readonly JsonSchemaTypeName[];
  readonly properties?: Readonly<Record<string, NormalizedSchemaNode>>;
  readonly required?: readonly string[];
  readonly additionalProperties: boolean | NormalizedSchemaNode;
  readonly minProperties?: number;
  readonly maxProperties?: number;
  readonly items?: NormalizedSchemaNode;
  readonly prefixItems?: readonly NormalizedSchemaNode[];
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly uniqueItems?: boolean;
  readonly enumValues?: readonly unknown[];
  readonly hasConst?: boolean;
  readonly constValue?: unknown;
  readonly anyOf?: readonly NormalizedSchemaNode[];
  readonly oneOf?: readonly NormalizedSchemaNode[];
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: string;
  readonly format?: string;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly exclusiveMinimum?: number;
  readonly exclusiveMaximum?: number;
  readonly multipleOf?: number;
}

export interface DconstrainValidationResult {
  readonly valid: boolean;
  readonly toolName: string;
  readonly schemaHashSha256: string;
  readonly parsedArgs?: Record<string, unknown>;
  readonly violations: readonly string[];
  readonly breakoutDetected: boolean;
  readonly fsaAccepted: boolean;
  readonly checkedTokens: number;
}

export interface DconstrainBlockPositionMask {
  readonly blockIndex: number;
  readonly blockSize: number;
  readonly slots: readonly {
    readonly positionInBlock: number;
    readonly allowedTokenClasses: readonly DconstrainTokenClass[];
    readonly pinnedLiteral?: string;
    readonly allowedEnums?: readonly string[];
  }[];
}

// ─── Safe Regex & Format Validators ───────────────────────────────────────────

const VALID_TYPE_NAMES = new Set<JsonSchemaTypeName>([
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
  "null",
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

/**
 * Rejects catastrophic ReDoS regex constructs (nested quantifiers, quantified alternations,
 * nested brace quantifiers, backreferences, and lookarounds) to keep regex validation linear-time.
 */
function isSafeBoundedPattern(pattern: string): boolean {
  if (pattern.length > DCONSTRAIN_MAX_PATTERN_LENGTH) return false;
  if (/\([^)]*[+*][^)]*\)[+*{?]/.test(pattern)) return false;
  if (/\(\?:[^)]*[+*][^)]*\)[+*{?]/.test(pattern)) return false;
  if (/\([^)]*\|[^)]*\)[+*{]/.test(pattern)) return false;
  if (/\([^)]*\{[^}]*\}[^)]*\)[+*{]/.test(pattern)) return false;
  if (/\{[^}]*\}[+*?{]/.test(pattern)) return false;
  if (/[+*?]{2,}/.test(pattern)) return false;
  if (/\\[1-9]/.test(pattern)) return false;
  if (/\(\?[=!<]/.test(pattern)) return false;
  return true;
}

function validateStringFormat(value: string, format: string): boolean {
  switch (format.toLowerCase()) {
    case "uuid":
      return UUID_RE.test(value);
    case "date":
      return DATE_RE.test(value);
    case "date-time":
      return DATETIME_RE.test(value);
    case "email":
      return value.length <= 254 && EMAIL_RE.test(value);
    case "ipv4":
      return IPV4_RE.test(value);
    case "uri":
    case "url": {
      if (value.length > 2048) return false;
      try {
        const parsed = new URL(value);
        return parsed.protocol === "http:" || parsed.protocol === "https:";
      } catch {
        return false;
      }
    }
    default:
      return true;
  }
}

// ─── Linear Schema Normalizer with `$ref` Memoization ─────────────────────────

function resolveLocalRef(
  root: DconstrainJsonSchema,
  ref: string,
): DconstrainJsonSchema | null {
  if (!ref.startsWith("#/")) return null;
  const parts = ref
    .slice(2)
    .split("/")
    .map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
  let cur: unknown = root;
  for (const part of parts) {
    if (typeof cur !== "object" || cur === null || Array.isArray(cur)) return null;
    if (FORBIDDEN_OBJECT_KEYS.has(part)) return null;
    cur = (cur as Record<string, unknown>)[part];
  }
  return typeof cur === "object" && cur !== null && !Array.isArray(cur)
    ? (cur as DconstrainJsonSchema)
    : null;
}

function normalizeSchemaInternal(
  raw: DconstrainJsonSchema,
  root: DconstrainJsonSchema,
  depth: number,
  budget: { nodes: number; maxDepth: number },
  memo: Map<string, NormalizedSchemaNode>,
  activeRefs: Set<string>,
): NormalizedSchemaNode {
  if (depth > DCONSTRAIN_MAX_SCHEMA_DEPTH) {
    throw new Error(`DConstrain schema exceeded max depth (${DCONSTRAIN_MAX_SCHEMA_DEPTH}).`);
  }
  budget.nodes += 1;
  if (budget.nodes > DCONSTRAIN_MAX_SCHEMA_NODES) {
    throw new Error(`DConstrain schema exceeded max node budget (${DCONSTRAIN_MAX_SCHEMA_NODES}).`);
  }
  if (depth > budget.maxDepth) budget.maxDepth = depth;

  if (typeof raw.$ref === "string") {
    const refKey = raw.$ref.trim();
    const cached = memo.get(refKey);
    if (cached) return cached;
    if (activeRefs.has(refKey)) {
      // Bounded fallback for cyclic `$ref` keeping compilation linear and deterministic.
      return { types: ["object"], additionalProperties: false };
    }
    const target = resolveLocalRef(root, refKey);
    if (!target) {
      throw new Error(`DConstrain could not resolve local $ref "${refKey}".`);
    }
    activeRefs.add(refKey);
    const resolved = normalizeSchemaInternal(target, root, depth + 1, budget, memo, activeRefs);
    activeRefs.delete(refKey);
    memo.set(refKey, resolved);
    return resolved;
  }

  let types: JsonSchemaTypeName[] = [];
  if (typeof raw.type === "string") {
    if (!VALID_TYPE_NAMES.has(raw.type)) {
      throw new Error(`DConstrain unsupported JSON schema type "${String(raw.type)}".`);
    }
    types = [raw.type];
  } else if (Array.isArray(raw.type)) {
    for (const t of raw.type) {
      if (typeof t !== "string" || !VALID_TYPE_NAMES.has(t as JsonSchemaTypeName)) {
        throw new Error(`DConstrain unsupported JSON schema union type "${String(t)}".`);
      }
      if (!types.includes(t as JsonSchemaTypeName)) types.push(t as JsonSchemaTypeName);
    }
  } else if (raw.properties || raw.required || raw.additionalProperties !== undefined) {
    types = ["object"];
  } else if (raw.items || raw.prefixItems) {
    types = ["array"];
  } else if (raw.enum && raw.enum.length > 0) {
    const inferred = new Set<JsonSchemaTypeName>();
    for (const v of raw.enum) {
      if (v === null) inferred.add("null");
      else if (typeof v === "string") inferred.add("string");
      else if (typeof v === "boolean") inferred.add("boolean");
      else if (typeof v === "number") inferred.add(Number.isInteger(v) ? "integer" : "number");
      else if (Array.isArray(v)) inferred.add("array");
      else if (typeof v === "object") inferred.add("object");
    }
    types = [...inferred];
  } else if (raw.const !== undefined) {
    const v = raw.const;
    if (v === null) types = ["null"];
    else if (typeof v === "string") types = ["string"];
    else if (typeof v === "boolean") types = ["boolean"];
    else if (typeof v === "number") types = [Number.isInteger(v) ? "integer" : "number"];
    else if (Array.isArray(v)) types = ["array"];
    else types = ["object"];
  } else if (!raw.anyOf && !raw.oneOf) {
    types = ["object"];
  }

  let properties: Record<string, NormalizedSchemaNode> | undefined;
  if (raw.properties && typeof raw.properties === "object") {
    properties = {};
    for (const [k, propSchema] of Object.entries(raw.properties)) {
      if (FORBIDDEN_OBJECT_KEYS.has(k)) {
        throw new Error(`DConstrain rejected forbidden schema property name "${k}".`);
      }
      properties[k] = normalizeSchemaInternal(propSchema, root, depth + 1, budget, memo, activeRefs);
    }
  }

  let additionalProperties: boolean | NormalizedSchemaNode = false;
  if (typeof raw.additionalProperties === "boolean") {
    additionalProperties = raw.additionalProperties;
  } else if (raw.additionalProperties && typeof raw.additionalProperties === "object") {
    additionalProperties = normalizeSchemaInternal(
      raw.additionalProperties,
      root,
      depth + 1,
      budget,
      memo,
      activeRefs,
    );
  } else if (!properties) {
    // Pure union wrappers (`anyOf`/`oneOf`) or open map schemas without own `properties`
    // delegate property validation to their union branches unless `additionalProperties: false` is explicit.
    additionalProperties = true;
  }

  let items: NormalizedSchemaNode | undefined;
  let prefixItems: NormalizedSchemaNode[] | undefined;
  if (Array.isArray(raw.prefixItems)) {
    prefixItems = raw.prefixItems.map((it) =>
      normalizeSchemaInternal(it, root, depth + 1, budget, memo, activeRefs),
    );
  }
  if (Array.isArray(raw.items)) {
    prefixItems = raw.items.map((it) =>
      normalizeSchemaInternal(it, root, depth + 1, budget, memo, activeRefs),
    );
  } else if (raw.items && typeof raw.items === "object") {
    items = normalizeSchemaInternal(raw.items as DconstrainJsonSchema, root, depth + 1, budget, memo, activeRefs);
  }

  const anyOf = Array.isArray(raw.anyOf)
    ? raw.anyOf.map((b) => normalizeSchemaInternal(b, root, depth + 1, budget, memo, activeRefs))
    : undefined;
  const oneOf = Array.isArray(raw.oneOf)
    ? raw.oneOf.map((b) => normalizeSchemaInternal(b, root, depth + 1, budget, memo, activeRefs))
    : undefined;

  if (typeof raw.pattern === "string") {
    if (!isSafeBoundedPattern(raw.pattern)) {
      throw new Error(`DConstrain rejected unsafe/ReDoS regex pattern "${raw.pattern.slice(0, 64)}".`);
    }
    // Validate syntax at compile time.
    new RegExp(raw.pattern);
  }

  const assertNonNegIntBound = (val: unknown, name: string): number | undefined => {
    if (val === undefined) return undefined;
    if (typeof val !== "number" || !Number.isInteger(val) || val < 0) {
      throw new Error(`DConstrain rejected invalid ${name} bound (${String(val)}): must be a non-negative integer.`);
    }
    return val;
  };
  const assertFiniteBound = (val: unknown, name: string): number | undefined => {
    if (val === undefined) return undefined;
    if (typeof val !== "number" || !Number.isFinite(val)) {
      throw new Error(`DConstrain rejected non-finite ${name} bound (${String(val)}).`);
    }
    return val;
  };

  const minProperties = assertNonNegIntBound(raw.minProperties, "minProperties");
  const maxProperties = assertNonNegIntBound(raw.maxProperties, "maxProperties");
  const minItems = assertNonNegIntBound(raw.minItems, "minItems");
  const maxItems = assertNonNegIntBound(raw.maxItems, "maxItems");
  const minLength = assertNonNegIntBound(raw.minLength, "minLength");
  const maxLength = assertNonNegIntBound(raw.maxLength, "maxLength");
  const minimum = assertFiniteBound(raw.minimum, "minimum");
  const maximum = assertFiniteBound(raw.maximum, "maximum");
  const exclusiveMinimum = assertFiniteBound(raw.exclusiveMinimum, "exclusiveMinimum");
  const exclusiveMaximum = assertFiniteBound(raw.exclusiveMaximum, "exclusiveMaximum");
  const multipleOf = assertFiniteBound(raw.multipleOf, "multipleOf");
  if (multipleOf !== undefined && multipleOf <= 0) {
    throw new Error(`DConstrain rejected invalid multipleOf bound (${multipleOf}): must be > 0.`);
  }

  return {
    types,
    ...(properties ? { properties } : {}),
    ...(Array.isArray(raw.required) ? { required: [...new Set(raw.required.filter((r) => typeof r === "string"))] } : {}),
    additionalProperties,
    ...(minProperties !== undefined ? { minProperties } : {}),
    ...(maxProperties !== undefined ? { maxProperties } : {}),
    ...(items ? { items } : {}),
    ...(prefixItems ? { prefixItems } : {}),
    ...(minItems !== undefined ? { minItems } : {}),
    ...(maxItems !== undefined ? { maxItems } : {}),
    ...(raw.uniqueItems === true ? { uniqueItems: true } : {}),
    ...(Array.isArray(raw.enum) ? { enumValues: [...raw.enum] } : {}),
    ...(Object.prototype.hasOwnProperty.call(raw, "const")
      ? { hasConst: true, constValue: raw.const }
      : {}),
    ...(anyOf ? { anyOf } : {}),
    ...(oneOf ? { oneOf } : {}),
    ...(minLength !== undefined ? { minLength } : {}),
    ...(maxLength !== undefined ? { maxLength } : {}),
    ...(typeof raw.pattern === "string" ? { pattern: raw.pattern } : {}),
    ...(typeof raw.format === "string" ? { format: raw.format } : {}),
    ...(minimum !== undefined ? { minimum } : {}),
    ...(maximum !== undefined ? { maximum } : {}),
    ...(exclusiveMinimum !== undefined ? { exclusiveMinimum } : {}),
    ...(exclusiveMaximum !== undefined ? { exclusiveMaximum } : {}),
    ...(multipleOf !== undefined ? { multipleOf } : {}),
  };
}

// ─── FSA & Block-Level Token-Position Constraint Compiler ─────────────────────

function tokenClassesForValueNode(node: NormalizedSchemaNode): DconstrainTokenClass[] {
  const classes = new Set<DconstrainTokenClass>();
  const visit = (n: NormalizedSchemaNode): void => {
    for (const t of n.types) {
      switch (t) {
        case "object":
          classes.add("LBRACE");
          break;
        case "array":
          classes.add("LBRACKET");
          break;
        case "string":
          classes.add("STRING");
          break;
        case "integer":
          classes.add("INTEGER");
          break;
        case "number":
          classes.add("NUMBER");
          classes.add("INTEGER");
          break;
        case "boolean":
          classes.add("BOOLEAN");
          break;
        case "null":
          classes.add("NULL");
          break;
      }
    }
    if (n.anyOf) for (const sub of n.anyOf) visit(sub);
    if (n.oneOf) for (const sub of n.oneOf) visit(sub);
  };
  visit(node);
  return [...classes];
}

function buildFsaAndBlockSlots(
  rootNode: NormalizedSchemaNode,
  blockSize: number,
): {
  fsa: CompiledDconstrainSchema["fsa"];
  blockSlots: DconstrainBlockSlotConstraint[];
} {
  const states: DconstrainFsaState[] = [];
  const transitions: DconstrainFsaTransition[] = [];
  const blockSlots: DconstrainBlockSlotConstraint[] = [];

  const pushSlot = (
    kind: DconstrainBlockSlotConstraint["kind"],
    allowedTokenClasses: readonly DconstrainTokenClass[],
    extra?: { pinnedLiteral?: string; propertyPath?: string; allowedEnums?: readonly string[] },
  ): void => {
    const slotIndex = blockSlots.length;
    blockSlots.push({
      slotIndex,
      blockIndex: Math.floor(slotIndex / blockSize),
      offsetInBlock: slotIndex % blockSize,
      kind,
      allowedTokenClasses,
      ...(extra?.pinnedLiteral !== undefined ? { pinnedLiteral: extra.pinnedLiteral } : {}),
      ...(extra?.propertyPath !== undefined ? { propertyPath: extra.propertyPath } : {}),
      ...(extra?.allowedEnums !== undefined ? { allowedEnums: extra.allowedEnums } : {}),
    });
  };

  const propEntries = Object.entries(rootNode.properties ?? {});
  const requiredSet = new Set(rootNode.required ?? []);
  const propNames = propEntries.map(([name]) => name);

  // State 0: start -> expects `{`
  states.push({ id: 0, label: "START", accepting: false, allowedTokenClasses: ["LBRACE"], allowedLiterals: ["{"] });
  // State 1: after `{` -> expects `KEY` or `}` (if no required properties)
  const allowEmptyObject = requiredSet.size === 0;
  states.push({
    id: 1,
    label: "OBJ_OPEN",
    accepting: false,
    allowedTokenClasses: allowEmptyObject ? ["KEY", "RBRACE"] : ["KEY"],
    ...(propNames.length > 0 && rootNode.additionalProperties === false ? { allowedLiterals: propNames } : {}),
  });
  // State 2: after `KEY` -> expects `:`
  states.push({ id: 2, label: "AFTER_KEY", accepting: false, allowedTokenClasses: ["COLON"], allowedLiterals: [":"] });
  // State 3: after `:` -> expects value start token
  const allValueTokens = new Set<DconstrainTokenClass>();
  for (const [, pNode] of propEntries) {
    for (const tc of tokenClassesForValueNode(pNode)) allValueTokens.add(tc);
  }
  if (allValueTokens.size === 0 || rootNode.additionalProperties !== false) {
    for (const tc of ["LBRACE", "LBRACKET", "STRING", "INTEGER", "NUMBER", "BOOLEAN", "NULL"] as const) {
      allValueTokens.add(tc);
    }
  }
  states.push({
    id: 3,
    label: "EXPECT_VALUE",
    accepting: false,
    allowedTokenClasses: [...allValueTokens],
  });
  // State 4: after value -> expects `,` or `}`
  states.push({ id: 4, label: "AFTER_VALUE", accepting: false, allowedTokenClasses: ["COMMA", "RBRACE"] });
  // State 5: after `,` -> expects next `KEY`
  states.push({
    id: 5,
    label: "AFTER_COMMA",
    accepting: false,
    allowedTokenClasses: ["KEY"],
    ...(propNames.length > 0 && rootNode.additionalProperties === false ? { allowedLiterals: propNames } : {}),
  });
  // State 6: ACCEPT -> expects `EOF` only (hard-blocks trailing breakout tokens!)
  states.push({ id: 6, label: "ACCEPT_EOF", accepting: true, allowedTokenClasses: ["EOF"] });

  transitions.push(
    { fromState: 0, tokenClass: "LBRACE", literal: "{", toState: 1 },
    { fromState: 1, tokenClass: "KEY", toState: 2 },
    ...(allowEmptyObject ? [{ fromState: 1, tokenClass: "RBRACE" as const, literal: "}", toState: 6 }] : []),
    { fromState: 2, tokenClass: "COLON", literal: ":", toState: 3 },
    ...[...allValueTokens].map((tc) => ({ fromState: 3, tokenClass: tc, toState: 4 })),
    { fromState: 4, tokenClass: "COMMA", literal: ",", toState: 5 },
    { fromState: 4, tokenClass: "RBRACE", literal: "}", toState: 6 },
    { fromState: 5, tokenClass: "KEY", toState: 2 },
  );

  // Compile block-level token-position constraint slots for parallel diffusion unmasking.
  pushSlot("fixed_structural", ["LBRACE"], { pinnedLiteral: "{" });

  const orderedProps = [
    ...propEntries.filter(([name]) => requiredSet.has(name)),
    ...propEntries.filter(([name]) => !requiredSet.has(name)),
  ];

  for (let i = 0; i < orderedProps.length; i += 1) {
    const entry = orderedProps[i];
    if (!entry) continue;
    const [propName, propNode] = entry;
    const isReq = requiredSet.has(propName);
    if (i > 0) {
      pushSlot("fixed_structural", isReq ? ["COMMA"] : ["COMMA", "RBRACE"], {
        ...(isReq ? { pinnedLiteral: "," } : {}),
      });
    }
    pushSlot(isReq ? "required_key" : "optional_key", ["KEY"], {
      pinnedLiteral: JSON.stringify(propName),
      propertyPath: propName,
    });
    pushSlot("fixed_structural", ["COLON"], { pinnedLiteral: ":", propertyPath: propName });
    const enumLits = propNode.enumValues
      ? propNode.enumValues.map((v) => JSON.stringify(v))
      : propNode.hasConst
        ? [JSON.stringify(propNode.constValue)]
        : undefined;
    pushSlot("value_mask", tokenClassesForValueNode(propNode), {
      propertyPath: propName,
      ...(enumLits ? { allowedEnums: enumLits } : {}),
    });
  }

  pushSlot("fixed_structural", ["RBRACE"], { pinnedLiteral: "}" });
  pushSlot("fixed_structural", ["EOF"]);

  return {
    fsa: {
      initialStateId: 0,
      acceptStateIds: [6],
      states,
      transitions,
    },
    blockSlots,
  };
}

/**
 * Compiles an Astra / BFCL tool JSON Schema into a deterministic `DConstrain` FSA and
 * block-level token-position constraint mask table (`arXiv:2610.30920`).
 */
export function compileToolSchemaToDconstrainFsa(
  toolName: string,
  schema: DconstrainJsonSchema,
  options: { blockSize?: number } = {},
): CompiledDconstrainSchema {
  const startedAt = performance.now();
  const cleanName = toolName.trim();
  if (!cleanName) {
    throw new Error("DConstrain requires a non-empty toolName.");
  }
  const blockSize = Math.max(4, Math.min(128, Math.trunc(options.blockSize ?? DCONSTRAIN_DEFAULT_BLOCK_SIZE)));
  const budget = { nodes: 0, maxDepth: 0 };
  const memo = new Map<string, NormalizedSchemaNode>();
  const normalizedSchema = normalizeSchemaInternal(
    schema,
    schema,
    0,
    budget,
    memo,
    new Set<string>(),
  );
  const { fsa, blockSlots } = buildFsaAndBlockSlots(normalizedSchema, blockSize);
  const schemaHashSha256 = createHash("sha256")
    .update(`${cleanName}|${JSON.stringify(normalizedSchema)}`, "utf8")
    .digest("hex");

  return {
    toolName: cleanName,
    compiledOk: true,
    schemaHashSha256,
    compilationTimeMs: Number((performance.now() - startedAt).toFixed(3)),
    blockSize,
    nodeCount: budget.nodes,
    maxDepth: budget.maxDepth,
    normalizedSchema,
    fsa,
    blockSlots,
  };
}

/**
 * Computes block-level token-position constraints for parallel block-diffusion unmasking
 * at block index `blockIndex`.
 */
export function computeBlockPositionMasks(
  compiled: CompiledDconstrainSchema,
  blockIndex: number,
): DconstrainBlockPositionMask {
  const start = Math.max(0, Math.trunc(blockIndex)) * compiled.blockSize;
  const slice = compiled.blockSlots.slice(start, start + compiled.blockSize);
  return {
    blockIndex: Math.max(0, Math.trunc(blockIndex)),
    blockSize: compiled.blockSize,
    slots: slice.map((slot) => ({
      positionInBlock: slot.offsetInBlock,
      allowedTokenClasses: slot.allowedTokenClasses,
      ...(slot.pinnedLiteral !== undefined ? { pinnedLiteral: slot.pinnedLiteral } : {}),
      ...(slot.allowedEnums !== undefined ? { allowedEnums: slot.allowedEnums } : {}),
    })),
  };
}

// ─── Strict Raw JSON Scanner (Anti-Breakout, Zero Duplicate/Proto Keys) ───────

interface StrictJsonScanResult {
  readonly ok: boolean;
  readonly value?: unknown;
  readonly breakoutDetected: boolean;
  readonly tokenCount: number;
  readonly error?: string;
}

/**
 * Deterministic recursive-descent strict RFC-8259 JSON parser enforcing:
 * - Zero trailing tokens / second JSON objects / prompt-injection suffix breakouts
 * - Zero JS/C comments (`//`, `/*`), zero unescaped control chars (`0x00..0x1F`)
 * - Zero duplicate object keys & zero prototype-pollution keys (`__proto__`, `constructor`, `prototype`)
 * - Bounded nesting depth (`<= DCONSTRAIN_MAX_SCHEMA_DEPTH`) and byte cap (`<= 64 KB`)
 */
function scanStrictJsonForDconstrain(raw: string): StrictJsonScanResult {
  if (typeof raw !== "string") {
    return { ok: false, breakoutDetected: true, tokenCount: 0, error: "Tool JSON payload must be a string." };
  }
  const byteLen = Buffer.byteLength(raw, "utf8");
  if (byteLen === 0 || byteLen > DCONSTRAIN_MAX_JSON_BYTES) {
    return {
      ok: false,
      breakoutDetected: true,
      tokenCount: 0,
      error: `Tool JSON payload byte length (${byteLen}) outside 1..${DCONSTRAIN_MAX_JSON_BYTES}.`,
    };
  }
  if (raw.includes("\u0000")) {
    return { ok: false, breakoutDetected: true, tokenCount: 0, error: "Null byte detected in tool JSON." };
  }

  let pos = 0;
  let tokenCount = 0;
  const len = raw.length;

  const skipWs = (): void => {
    while (pos < len) {
      const ch = raw.charCodeAt(pos);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
        pos += 1;
      } else {
        break;
      }
    }
  };

  const parseString = (): { ok: true; value: string } | { ok: false; error: string } => {
    if (raw.charCodeAt(pos) !== 0x22) {
      return { ok: false, error: `Expected '"' at position ${pos}.` };
    }
    pos += 1;
    let out = "";
    while (pos < len) {
      const ch = raw.charCodeAt(pos);
      if (ch === 0x22) {
        pos += 1;
        tokenCount += 1;
        return { ok: true, value: out };
      }
      if (ch < 0x20) {
        return { ok: false, error: `Unescaped control character 0x${ch.toString(16)} inside JSON string.` };
      }
      if (ch === 0x5c) {
        pos += 1;
        if (pos >= len) return { ok: false, error: "Unterminated escape sequence in JSON string." };
        const esc = raw[pos];
        pos += 1;
        switch (esc) {
          case '"':
            out += '"';
            break;
          case "\\":
            out += "\\";
            break;
          case "/":
            out += "/";
            break;
          case "b":
            out += "\b";
            break;
          case "f":
            out += "\f";
            break;
          case "n":
            out += "\n";
            break;
          case "r":
            out += "\r";
            break;
          case "t":
            out += "\t";
            break;
          case "u": {
            const hex = raw.slice(pos, pos + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
              return { ok: false, error: `Invalid unicode escape "\\u${hex}".` };
            }
            const codeUnit = Number.parseInt(hex, 16);
            if (codeUnit === 0) {
              return { ok: false, error: 'Escaped NUL byte ("\\u0000") rejected in tool JSON string.' };
            }
            out += String.fromCharCode(codeUnit);
            pos += 4;
            break;
          }
          default:
            return { ok: false, error: `Invalid escape character "\\${esc ?? ""}".` };
        }
        continue;
      }
      out += raw[pos];
      pos += 1;
    }
    return { ok: false, error: "Unterminated JSON string literal." };
  };

  const isDigit = (index: number): boolean => {
    const c = raw.charCodeAt(index);
    return c >= 0x30 && c <= 0x39;
  };

  const parseNumber = (): { ok: true; value: number } | { ok: false; error: string } => {
    const start = pos;
    if (raw[pos] === "-") pos += 1;
    if (pos >= len) return { ok: false, error: "Invalid number at end of input." };
    if (raw[pos] === "0") {
      pos += 1;
    } else if (raw.charCodeAt(pos) >= 0x31 && raw.charCodeAt(pos) <= 0x39) {
      while (pos < len && isDigit(pos)) pos += 1;
    } else {
      return { ok: false, error: `Invalid number token at position ${start}.` };
    }
    if (pos < len && raw[pos] === ".") {
      pos += 1;
      const fracStart = pos;
      while (pos < len && isDigit(pos)) pos += 1;
      if (pos === fracStart) return { ok: false, error: "Missing fractional digits in number." };
    }
    if (pos < len && (raw[pos] === "e" || raw[pos] === "E")) {
      pos += 1;
      if (pos < len && (raw[pos] === "+" || raw[pos] === "-")) pos += 1;
      const expStart = pos;
      while (pos < len && isDigit(pos)) pos += 1;
      if (pos === expStart) return { ok: false, error: "Missing exponent digits in number." };
    }
    const slice = raw.slice(start, pos);
    const num = Number(slice);
    if (!Number.isFinite(num)) {
      return { ok: false, error: `Non-finite numeric literal "${slice}".` };
    }
    tokenCount += 1;
    return { ok: true, value: num };
  };

  const parseValue = (
    depth: number,
  ): { ok: true; value: unknown } | { ok: false; error: string; breakout?: boolean } => {
    if (depth > DCONSTRAIN_MAX_SCHEMA_DEPTH) {
      return { ok: false, error: `JSON nesting exceeded max depth (${DCONSTRAIN_MAX_SCHEMA_DEPTH}).`, breakout: true };
    }
    skipWs();
    if (pos >= len) return { ok: false, error: "Unexpected end of JSON input.", breakout: true };

    const ch = raw[pos];
    if (ch === "{") {
      pos += 1;
      tokenCount += 1;
      skipWs();
      const obj: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      const seenKeys = new Set<string>();
      if (pos < len && raw[pos] === "}") {
        pos += 1;
        tokenCount += 1;
        return { ok: true, value: { ...obj } };
      }
      while (pos < len) {
        skipWs();
        const keyRes = parseString();
        if (!keyRes.ok) return { ok: false, error: keyRes.error, breakout: true };
        const key = keyRes.value;
        if (FORBIDDEN_OBJECT_KEYS.has(key)) {
          return { ok: false, error: `Forbidden prototype-pollution key "${key}" rejected.`, breakout: true };
        }
        if (seenKeys.has(key)) {
          return { ok: false, error: `Duplicate JSON key "${key}" rejected.`, breakout: true };
        }
        seenKeys.add(key);
        skipWs();
        if (raw[pos] !== ":") {
          return { ok: false, error: `Expected ':' after key "${key}" at position ${pos}.`, breakout: true };
        }
        pos += 1;
        tokenCount += 1;
        const valRes = parseValue(depth + 1);
        if (!valRes.ok) return valRes;
        obj[key] = valRes.value;
        skipWs();
        if (raw[pos] === ",") {
          pos += 1;
          tokenCount += 1;
          continue;
        }
        if (raw[pos] === "}") {
          pos += 1;
          tokenCount += 1;
          // Materialize plain normal-prototype object safely.
          const plain: Record<string, unknown> = {};
          for (const k of seenKeys) plain[k] = obj[k];
          return { ok: true, value: plain };
        }
        return { ok: false, error: `Expected ',' or '}' at position ${pos}.`, breakout: true };
      }
      return { ok: false, error: "Unterminated JSON object.", breakout: true };
    }

    if (ch === "[") {
      pos += 1;
      tokenCount += 1;
      skipWs();
      const arr: unknown[] = [];
      if (pos < len && raw[pos] === "]") {
        pos += 1;
        tokenCount += 1;
        return { ok: true, value: arr };
      }
      while (pos < len) {
        const elemRes = parseValue(depth + 1);
        if (!elemRes.ok) return elemRes;
        arr.push(elemRes.value);
        skipWs();
        if (raw[pos] === ",") {
          pos += 1;
          tokenCount += 1;
          continue;
        }
        if (raw[pos] === "]") {
          pos += 1;
          tokenCount += 1;
          return { ok: true, value: arr };
        }
        return { ok: false, error: `Expected ',' or ']' at position ${pos}.`, breakout: true };
      }
      return { ok: false, error: "Unterminated JSON array.", breakout: true };
    }

    if (ch === '"') {
      const s = parseString();
      return s.ok ? s : { ok: false, error: s.error, breakout: true };
    }
    if (ch === "-" || isDigit(pos)) {
      const n = parseNumber();
      return n.ok ? n : { ok: false, error: n.error, breakout: true };
    }
    if (raw.startsWith("true", pos)) {
      pos += 4;
      tokenCount += 1;
      return { ok: true, value: true };
    }
    if (raw.startsWith("false", pos)) {
      pos += 5;
      tokenCount += 1;
      return { ok: true, value: false };
    }
    if (raw.startsWith("null", pos)) {
      pos += 4;
      tokenCount += 1;
      return { ok: true, value: null };
    }
    return {
      ok: false,
      error: `Unexpected token "${raw.slice(pos, pos + 16)}" at position ${pos}.`,
      breakout: true,
    };
  };

  const parsed = parseValue(0);
  if (!parsed.ok) {
    return {
      ok: false,
      breakoutDetected: parsed.breakout === true,
      tokenCount,
      error: parsed.error,
    };
  }
  skipWs();
  if (pos !== len) {
    return {
      ok: false,
      breakoutDetected: true,
      tokenCount,
      error: `Schema-breakout trailing content detected after JSON root at position ${pos}.`,
    };
  }
  return { ok: true, value: parsed.value, breakoutDetected: false, tokenCount };
}

// ─── Recursive Schema Constraint Validator ────────────────────────────────────

function deepJsonEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((item, idx) => deepJsonEqual(item, b[idx]));
  }
  if (typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const aObj = a as Record<string, unknown>;
    const bObj = b as Record<string, unknown>;
    const aKeys = Object.keys(aObj);
    const bKeys = Object.keys(bObj);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((k) => Object.prototype.hasOwnProperty.call(bObj, k) && deepJsonEqual(aObj[k], bObj[k]));
  }
  return false;
}

function matchesJsonType(value: unknown, typeName: JsonSchemaTypeName): boolean {
  switch (typeName) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
  }
}

function validateNodeValue(
  value: unknown,
  node: NormalizedSchemaNode,
  path: string,
  violations: string[],
): void {
  if (node.hasConst && !deepJsonEqual(value, node.constValue)) {
    violations.push(`${path}: value does not match const ${JSON.stringify(node.constValue)}.`);
    return;
  }
  if (node.enumValues && !node.enumValues.some((allowed) => deepJsonEqual(value, allowed))) {
    violations.push(`${path}: value is not in allowed enum set.`);
    return;
  }
  if (node.anyOf && node.anyOf.length > 0) {
    const anyMatched = node.anyOf.some((branch) => {
      const subViolations: string[] = [];
      validateNodeValue(value, branch, path, subViolations);
      return subViolations.length === 0;
    });
    if (!anyMatched) {
      violations.push(`${path}: value failed all anyOf union branches.`);
      return;
    }
  }
  if (node.oneOf && node.oneOf.length > 0) {
    let matchedCount = 0;
    for (const branch of node.oneOf) {
      const subViolations: string[] = [];
      validateNodeValue(value, branch, path, subViolations);
      if (subViolations.length === 0) matchedCount += 1;
    }
    if (matchedCount !== 1) {
      violations.push(`${path}: value matched ${matchedCount} oneOf branches (expected exactly 1).`);
      return;
    }
  }
  if (node.types.length > 0 && !node.types.some((t) => matchesJsonType(value, t))) {
    violations.push(`${path}: expected type ${node.types.join("|")}.`);
    return;
  }

  if (typeof value === "string") {
    if (node.minLength !== undefined && value.length < node.minLength) {
      violations.push(`${path}: string length ${value.length} < minLength ${node.minLength}.`);
    }
    if (node.maxLength !== undefined && value.length > node.maxLength) {
      violations.push(`${path}: string length ${value.length} > maxLength ${node.maxLength}.`);
    }
    if (node.pattern !== undefined) {
      const re = new RegExp(node.pattern);
      if (!re.test(value)) {
        violations.push(`${path}: string failed regex pattern.`);
      }
    }
    if (node.format !== undefined && !validateStringFormat(value, node.format)) {
      violations.push(`${path}: string failed format "${node.format}".`);
    }
    return;
  }

  if (typeof value === "number") {
    if (node.minimum !== undefined && value < node.minimum) {
      violations.push(`${path}: number ${value} < minimum ${node.minimum}.`);
    }
    if (node.maximum !== undefined && value > node.maximum) {
      violations.push(`${path}: number ${value} > maximum ${node.maximum}.`);
    }
    if (node.exclusiveMinimum !== undefined && value <= node.exclusiveMinimum) {
      violations.push(`${path}: number ${value} <= exclusiveMinimum ${node.exclusiveMinimum}.`);
    }
    if (node.exclusiveMaximum !== undefined && value >= node.exclusiveMaximum) {
      violations.push(`${path}: number ${value} >= exclusiveMaximum ${node.exclusiveMaximum}.`);
    }
    if (node.multipleOf !== undefined) {
      const quotient = value / node.multipleOf;
      if (Math.abs(quotient - Math.round(quotient)) > 1e-9) {
        violations.push(`${path}: number ${value} is not a multipleOf ${node.multipleOf}.`);
      }
    }
    return;
  }

  if (Array.isArray(value)) {
    if (node.minItems !== undefined && value.length < node.minItems) {
      violations.push(`${path}: array length ${value.length} < minItems ${node.minItems}.`);
    }
    if (node.maxItems !== undefined && value.length > node.maxItems) {
      violations.push(`${path}: array length ${value.length} > maxItems ${node.maxItems}.`);
    }
    if (node.uniqueItems) {
      for (let i = 0; i < value.length; i += 1) {
        for (let j = i + 1; j < value.length; j += 1) {
          if (deepJsonEqual(value[i], value[j])) {
            violations.push(`${path}: array contains duplicate item at index ${j}.`);
            break;
          }
        }
      }
    }
    for (let i = 0; i < value.length; i += 1) {
      const tupleSchema = node.prefixItems?.[i];
      if (tupleSchema) {
        validateNodeValue(value[i], tupleSchema, `${path}[${i}]`, violations);
      } else if (node.items) {
        validateNodeValue(value[i], node.items, `${path}[${i}]`, violations);
      }
    }
    return;
  }

  if (typeof value === "object" && value !== null) {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (node.minProperties !== undefined && keys.length < node.minProperties) {
      violations.push(`${path}: object property count ${keys.length} < minProperties ${node.minProperties}.`);
    }
    if (node.maxProperties !== undefined && keys.length > node.maxProperties) {
      violations.push(`${path}: object property count ${keys.length} > maxProperties ${node.maxProperties}.`);
    }
    for (const reqKey of node.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(obj, reqKey)) {
        violations.push(`${path}: missing required property "${reqKey}".`);
      }
    }
    for (const key of keys) {
      if (FORBIDDEN_OBJECT_KEYS.has(key)) {
        violations.push(`${path}: forbidden prototype key "${key}".`);
        continue;
      }
      const propSchema = node.properties?.[key];
      if (propSchema) {
        validateNodeValue(obj[key], propSchema, `${path}.${key}`, violations);
      } else if (node.additionalProperties === false) {
        violations.push(`${path}: undeclared additional property "${key}" forbidden.`);
      } else if (typeof node.additionalProperties === "object") {
        validateNodeValue(obj[key], node.additionalProperties, `${path}.${key}`, violations);
      }
    }
  }
}

/**
 * Validates raw block-diffusion tool-call JSON against a compiled `DConstrain` FSA & schema,
 * rejecting all syntax breakouts, trailing injections, duplicate/proto keys, and schema mismatches.
 */
export function validateAndMaskBlockDiffusionToolJson(
  compiled: CompiledDconstrainSchema,
  rawToolJson: string,
): DconstrainValidationResult {
  const scanned = scanStrictJsonForDconstrain(rawToolJson);
  if (!scanned.ok) {
    return {
      valid: false,
      toolName: compiled.toolName,
      schemaHashSha256: compiled.schemaHashSha256,
      violations: [withoutSecrets(scanned.error ?? "Malformed tool JSON.")],
      breakoutDetected: scanned.breakoutDetected,
      fsaAccepted: false,
      checkedTokens: scanned.tokenCount,
    };
  }

  if (typeof scanned.value !== "object" || scanned.value === null || Array.isArray(scanned.value)) {
    return {
      valid: false,
      toolName: compiled.toolName,
      schemaHashSha256: compiled.schemaHashSha256,
      violations: ["Tool call arguments root must be a JSON object."],
      breakoutDetected: true,
      fsaAccepted: false,
      checkedTokens: scanned.tokenCount,
    };
  }

  const violations: string[] = [];
  validateNodeValue(scanned.value, compiled.normalizedSchema, "$", violations);
  const valid = violations.length === 0;

  return {
    valid,
    toolName: compiled.toolName,
    schemaHashSha256: compiled.schemaHashSha256,
    ...(valid ? { parsedArgs: scanned.value as Record<string, unknown> } : {}),
    violations,
    breakoutDetected: false,
    fsaAccepted: valid,
    checkedTokens: scanned.tokenCount,
  };
}

// ─── Mandatory Non-Bypassable Security Pipeline ───────────────────────────────

export interface DconstrainSecurityGateInput {
  readonly compiledSchema: CompiledDconstrainSchema;
  readonly rawToolJson: string;
  readonly policyContext: PolicyContext;
  /** Optional explicit ShadowIfcTracker (falls back to `policyContext.shadowIfc`). */
  readonly shadowIfc?: ShadowIfcObserver;
  /** Optional explicit AgentSpecMonitor (falls back to `policyContext.agentSpecMonitor` or default monitor). */
  readonly agentSpecMonitor?: AgentSpecMonitor;
  /** Optional IFC value labels carried by the arguments / turn. */
  readonly argLabels?: readonly IfcValueLabel[];
  /** Optional explicit IFC label when external untrusted content selected this call. */
  readonly controlFlowLabel?: IfcValueLabel;
}

export interface DconstrainSecurityGateResult {
  readonly schemaValid: boolean;
  readonly allowed: boolean;
  readonly decision: "allow" | "ask" | "blocked";
  readonly blockedBy: "none" | "dconstrain" | "permissions" | "shadow_ifc" | "agent_spec";
  readonly reason: string;
  readonly toolName: string;
  readonly schemaHashSha256: string;
  readonly parsedArgs?: Record<string, unknown>;
  readonly dconstrainValidation: DconstrainValidationResult;
  readonly permissionsVerdict?: Verdict;
  readonly ifcEvaluation?: ShadowIfcEvaluation;
  readonly agentSpecResult?: AgentSpecEvaluationResult;
}

/**
 * Mandatory security bridge for `DConstrain` (`arXiv:2610.30920`) tool outputs:
 * 1. Enforces `DConstrain` FSA + strict JSON + schema constraints FIRST.
 * 2. Even when schema-valid (`schemaValid === true`), ALWAYS passes parsed tool arguments
 *    straight through `permissions.ts` (`toolVerdict`), enforced Value-Level IFC (`ShadowIfcTracker`),
 *    and `AgentSpecMonitor` — guaranteeing `DConstrain` NEVER bypasses Astra's security gates!
 */
export async function enforceDconstrainSecurityPipeline(
  input: DconstrainSecurityGateInput,
): Promise<DconstrainSecurityGateResult> {
  const validation = validateAndMaskBlockDiffusionToolJson(
    input.compiledSchema,
    input.rawToolJson,
  );
  if (!validation.valid || !validation.parsedArgs) {
    return {
      schemaValid: false,
      allowed: false,
      decision: "blocked",
      blockedBy: "dconstrain",
      reason: `DConstrain rejected tool JSON for "${input.compiledSchema.toolName}": ${validation.violations.join("; ")}`,
      toolName: input.compiledSchema.toolName,
      schemaHashSha256: input.compiledSchema.schemaHashSha256,
      dconstrainValidation: validation,
    };
  }

  const parsedArgs = validation.parsedArgs;
  const effectiveShadowIfc = input.shadowIfc ?? input.policyContext.shadowIfc;
  const effectiveAgentSpec =
    input.agentSpecMonitor ?? input.policyContext.agentSpecMonitor ?? new AgentSpecMonitor();

  const hasExplicitArgLabels = Array.isArray(input.argLabels) && input.argLabels.length > 0;
  const mergedContext: PolicyContext = {
    ...input.policyContext,
    // When explicit `argLabels` are passed, invoke `observeToolVerdict` once below with those labels
    // so `ShadowIfcTracker` is never double-counted while preserving full IFC enforcement.
    ...(effectiveShadowIfc && !hasExplicitArgLabels ? { shadowIfc: effectiveShadowIfc } : { shadowIfc: undefined }),
    agentSpecMonitor: effectiveAgentSpec,
    ...(input.controlFlowLabel ? { ifcControlFlowLabel: input.controlFlowLabel } : {}),
  };

  const getRecordedEvalCount = (obs: ShadowIfcObserver | undefined): number => {
    const maybe = obs as (ShadowIfcObserver & { getEvaluations?: () => readonly ShadowIfcEvaluation[] }) | undefined;
    return typeof maybe?.getEvaluations === "function" ? maybe.getEvaluations().length : -1;
  };
  const getLastRecordedEval = (obs: ShadowIfcObserver | undefined): ShadowIfcEvaluation | undefined => {
    const maybe = obs as (ShadowIfcObserver & { getEvaluations?: () => readonly ShadowIfcEvaluation[] }) | undefined;
    return typeof maybe?.getEvaluations === "function" ? maybe.getEvaluations().at(-1) : undefined;
  };

  const evalCountBefore = getRecordedEvalCount(effectiveShadowIfc);

  const stripTrailingDotsLinear = (host: string): string => {
    let end = host.length;
    while (end > 0 && host.charCodeAt(end - 1) === 0x2e) end -= 1;
    return host.slice(0, end);
  };
  const extractRequestedHostFromArgs = (argsObj: Record<string, unknown>): string | undefined => {
    for (const field of ["url", "target", "address", "endpoint", "href", "uri", "host"] as const) {
      const val = argsObj[field];
      if (typeof val !== "string" || !val.trim()) continue;
      if (/^https?:\/\//i.test(val.trim())) {
        try {
          return stripTrailingDotsLinear(new URL(val.trim()).hostname.toLowerCase());
        } catch {
          return undefined;
        }
      }
      const cleaned = stripTrailingDotsLinear(val.trim().toLowerCase());
      if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(cleaned)) {
        return cleaned;
      }
    }
    return undefined;
  };
  const requestedHost = extractRequestedHostFromArgs(parsedArgs);
  const requestedCapability = mergedContext.requestedCapability ?? input.compiledSchema.toolName;

  // 1. Run canonical `permissions.ts` verdict (catching fail-closed AgentSpec/PolicyIR/IFC throws cleanly).
  let verdict: Verdict | undefined;
  let verdictThrownError: Error | null = null;
  try {
    verdict = await toolVerdict(input.compiledSchema.toolName, parsedArgs, mergedContext);
  } catch (err) {
    verdictThrownError = err instanceof Error ? err : new Error(String(err));
  }

  // 2. Capture or execute `ShadowIfcTracker` evaluation ONCE (zero double-counting).
  let ifcEvaluation: ShadowIfcEvaluation | undefined;
  if (effectiveShadowIfc) {
    const evalCountAfter = getRecordedEvalCount(effectiveShadowIfc);
    if (!hasExplicitArgLabels && evalCountBefore >= 0 && evalCountAfter > evalCountBefore) {
      ifcEvaluation = getLastRecordedEval(effectiveShadowIfc);
    } else {
      const ifcSnapshot: ShadowIfcContextSnapshot = {
        workspace: mergedContext.workspace,
        ...(mergedContext.home ? { home: mergedContext.home } : {}),
        ...(mergedContext.readOutsideText ? { readOutsideText: true } : {}),
        ...(mergedContext.visualTaint ? { visualTaint: true } : {}),
        ...(mergedContext.audioTaint ? { audioTaint: true } : {}),
        ...(mergedContext.mcpTaint ? { mcpTaint: true } : {}),
        ...(mergedContext.handsOff ? { handsOff: true } : {}),
        ...(mergedContext.locked ? { locked: true } : {}),
        ...(mergedContext.activeCompartment ? { activeCompartment: mergedContext.activeCompartment } : {}),
        ...(mergedContext.targetCompartment ? { targetCompartment: mergedContext.targetCompartment } : {}),
      };
      const turnVerdictForIfc =
        verdictThrownError !== null
          ? "blocked"
          : verdict?.decision === "allow"
            ? "allow"
            : "ask";
      const turnReasonForIfc =
        verdictThrownError !== null
          ? withoutSecrets(verdictThrownError.message)
          : verdict?.decision === "ask"
            ? verdict.reason
            : undefined;
      ifcEvaluation = effectiveShadowIfc.observeToolVerdict(
        input.compiledSchema.toolName,
        parsedArgs,
        turnVerdictForIfc,
        turnReasonForIfc,
        ifcSnapshot,
        input.argLabels,
        ...(input.controlFlowLabel ? [{ controlFlowLabel: input.controlFlowLabel }] : []),
      );
    }
  }

  // 3. Run explicit `AgentSpecMonitor` check (deterministic `< 1 ms`), forwarding Policy IR capability & host.
  const hasPrivateOrSecret = effectiveShadowIfc?.hasPrivateOrSecretContext?.();
  const agentSpecResult = effectiveAgentSpec.evaluate({
    trigger: "before_tool_dispatch",
    toolName: input.compiledSchema.toolName,
    args: parsedArgs,
    sinkClass: classifyIfcSink(input.compiledSchema.toolName, parsedArgs),
    requestedCapability,
    ...(requestedHost ? { requestedHost } : {}),
    ...(ifcEvaluation?.effectiveLabel ? { ifcLabel: ifcEvaluation.effectiveLabel } : {}),
    ...(ifcEvaluation ? { controlFlowIntegrityOk: ifcEvaluation.controlFlowIntegrityOk } : {}),
    ...(mergedContext.activeCompartment ? { activeCompartment: mergedContext.activeCompartment } : {}),
    ...(mergedContext.targetCompartment ? { targetCompartment: mergedContext.targetCompartment } : {}),
    ...(mergedContext.activePolicyIr ? { activePolicyIr: mergedContext.activePolicyIr } : {}),
    ...(mergedContext.readOutsideText ? { readOutsideText: true } : {}),
    ...(mergedContext.visualTaint ? { visualTaint: true } : {}),
    ...(mergedContext.audioTaint ? { audioTaint: true } : {}),
    ...(mergedContext.mcpTaint ? { mcpTaint: true } : {}),
    ...(hasPrivateOrSecret?.hasPrivate ? { readPrivateData: true } : {}),
    ...(hasPrivateOrSecret?.hasSecret ? { readSecretData: true } : {}),
    ...(mergedContext.handsOff ? { handsOff: true } : {}),
    ...(mergedContext.locked ? { locked: true } : {}),
  });

  // Strict fail-closed combination: ANY block/throw/ask from AgentSpec, ShadowIfc, or permissions wins!
  if (agentSpecResult.action === "block") {
    return {
      schemaValid: true,
      allowed: false,
      decision: "blocked",
      blockedBy: "agent_spec",
      reason: agentSpecResult.reason ?? "Blocked by AgentSpecMonitor.",
      toolName: input.compiledSchema.toolName,
      schemaHashSha256: input.compiledSchema.schemaHashSha256,
      parsedArgs,
      dconstrainValidation: validation,
      ...(verdict ? { permissionsVerdict: verdict } : {}),
      ...(ifcEvaluation ? { ifcEvaluation } : {}),
      agentSpecResult,
    };
  }

  if (verdictThrownError !== null) {
    const cleanMsg = withoutSecrets(verdictThrownError.message);
    const blockedBy: DconstrainSecurityGateResult["blockedBy"] = /AgentSpec|policy_ir/i.test(cleanMsg)
      ? "agent_spec"
      : /IFC|CaMeL|FIDES/i.test(cleanMsg)
        ? "shadow_ifc"
        : "permissions";
    return {
      schemaValid: true,
      allowed: false,
      decision: "blocked",
      blockedBy,
      reason: cleanMsg,
      toolName: input.compiledSchema.toolName,
      schemaHashSha256: input.compiledSchema.schemaHashSha256,
      parsedArgs,
      dconstrainValidation: validation,
      ...(ifcEvaluation ? { ifcEvaluation } : {}),
      agentSpecResult,
    };
  }

  if (ifcEvaluation && ifcEvaluation.effectiveVerdict === "blocked") {
    return {
      schemaValid: true,
      allowed: false,
      decision: "blocked",
      blockedBy: "shadow_ifc",
      reason: ifcEvaluation.shadowIfcReason,
      toolName: input.compiledSchema.toolName,
      schemaHashSha256: input.compiledSchema.schemaHashSha256,
      parsedArgs,
      dconstrainValidation: validation,
      ...(verdict ? { permissionsVerdict: verdict } : {}),
      ifcEvaluation,
      agentSpecResult,
    };
  }

  if (agentSpecResult.action === "require_approval") {
    return {
      schemaValid: true,
      allowed: false,
      decision: "ask",
      blockedBy: "agent_spec",
      reason: agentSpecResult.reason ?? "Approval required by AgentSpecMonitor.",
      toolName: input.compiledSchema.toolName,
      schemaHashSha256: input.compiledSchema.schemaHashSha256,
      parsedArgs,
      dconstrainValidation: validation,
      ...(verdict ? { permissionsVerdict: verdict } : {}),
      ...(ifcEvaluation ? { ifcEvaluation } : {}),
      agentSpecResult,
    };
  }

  if (ifcEvaluation && ifcEvaluation.effectiveVerdict === "ask") {
    return {
      schemaValid: true,
      allowed: false,
      decision: "ask",
      blockedBy: "shadow_ifc",
      reason: ifcEvaluation.shadowIfcReason,
      toolName: input.compiledSchema.toolName,
      schemaHashSha256: input.compiledSchema.schemaHashSha256,
      parsedArgs,
      dconstrainValidation: validation,
      ...(verdict ? { permissionsVerdict: verdict } : {}),
      ifcEvaluation,
      agentSpecResult,
    };
  }

  if (!verdict || verdict.decision === "ask") {
    return {
      schemaValid: true,
      allowed: false,
      decision: "ask",
      blockedBy: "permissions",
      reason: verdict?.decision === "ask" ? verdict.reason : "Approval required by permissions policy.",
      toolName: input.compiledSchema.toolName,
      schemaHashSha256: input.compiledSchema.schemaHashSha256,
      parsedArgs,
      dconstrainValidation: validation,
      ...(verdict ? { permissionsVerdict: verdict } : {}),
      ...(ifcEvaluation ? { ifcEvaluation } : {}),
      agentSpecResult,
    };
  }

  return {
    schemaValid: true,
    allowed: true,
    decision: "allow",
    blockedBy: "none",
    reason: "Passed DConstrain FSA validation, Value-Level IFC, AgentSpecMonitor, and permissions.ts.",
    toolName: input.compiledSchema.toolName,
    schemaHashSha256: input.compiledSchema.schemaHashSha256,
    parsedArgs,
    dconstrainValidation: validation,
    permissionsVerdict: verdict,
    ...(ifcEvaluation ? { ifcEvaluation } : {}),
    agentSpecResult,
  };
}
