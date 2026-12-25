import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, rmdirSync, rmSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { lazySchema } from "../shared/lazySchema.ts";
import { writeFileDurably } from "./durableFile.ts";
import { readFileNoFollowSync, type EncryptedStore } from "./encryptedStore.ts";
import {
  detectMemoryPoisoning,
  MemoryContractError,
  PROVENANCE_CLASSES,
  type ProvenanceClass,
} from "./memory.ts";
import { withoutSecrets } from "./secrets.ts";
import { compileSafeRegex } from "./safeRegex.ts";
import { SealedDocument } from "./sealedFile.ts";
import { noteBroughtIn, notePlainCopyLeft, plainCopyIsHers } from "./sealedSince.ts";
import {
  SkillParamSchema,
  type CompiledSkill,
  type SkillParam,
} from "./skillCompiler.ts";
import { hasUnseen } from "./unseen.ts";

export { compileSafeRegex };

export const WORKFLOW_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;

/**
 * A recorded workflow's sealed file: `workflow-<random>.enc`, top-level in the data folder so
 * key rotation re-seals it. The name says nothing: a workflow's id is made from the name the
 * user gave it, and a file name is readable to anyone holding the disk. Which file holds
 * which workflow is found by opening them.
 */
function newSealedWorkflowName(): string {
  return `workflow-${randomBytes(8).toString("hex")}.enc`;
}

/** A sealed workflow file that opened, and the workflow in it. */
interface SealedWorkflowEntry {
  name: string;
  bytes: Buffer;
  spec: WorkflowSpec;
}

/** Any sealed workflow file, also one an earlier build named `workflow-<id>.enc`. */
const SEALED_WORKFLOW_NAME_RE = /^workflow-[a-zA-Z0-9_][a-zA-Z0-9._-]*\.enc$/;
const RANDOM_WORKFLOW_NAME_RE = /^workflow-[0-9a-f]{16}\.enc$/;
/**
 * Left behind when a readable save was cut short: `<id>.json.<8 hex>.tmp` by an older
 * version, `<id>.json.<16 hex>.tmp` by one that saved through `writeFileDurably`.
 */
const LEGACY_WORKFLOW_TMP_RE = /\.json\.(?:[0-9a-f]{8}|[0-9a-f]{16})\.tmp$/;

export const WorkflowPreCheckSchema = lazySchema(() => z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("always_pass") }),
  z.object({
    kind: z.literal("file_exists"),
    path: z.string().min(1).max(400),
    expected: z.boolean().default(true),
  }),
  z.object({
    kind: z.literal("file_contains"),
    path: z.string().min(1).max(400),
    pattern: z.string().min(1).max(240),
  }),
  z.object({
    kind: z.literal("window_title"),
    includes: z.string().min(1).max(200),
    app: z.string().max(80).optional(),
  }),
  z.object({
    kind: z.literal("selector_present"),
    tier: z.enum(["os_api", "connector_mcp", "accessibility", "screenshot"]).default("os_api"),
    selector: z.union([z.string().min(1).max(400), z.record(z.string(), z.unknown())]),
  }),
  z.object({
    kind: z.literal("env_var"),
    name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/),
    expected: z.string().max(240).optional(),
  }),
  z.object({
    kind: z.literal("custom"),
    id: z.string().min(1).max(80),
    description: z.string().max(240).optional(),
  }),
]));
export type WorkflowPreCheck = z.infer<typeof WorkflowPreCheckSchema>;

export const RELATIVE_ANCHOR_RELATIONS = [
  "near",
  "inside",
  "above",
  "below",
  "left_of",
  "right_of",
  "after",
  "before",
] as const;
export type RelativeAnchorRelation = (typeof RELATIVE_ANCHOR_RELATIONS)[number];

/** Relative anchor cue tying a UI control to a nearby landmark (`O-5` multi-cue selectors). */
export const RelativeAnchorSchema = lazySchema(() => z.object({
  relation: z.enum(RELATIVE_ANCHOR_RELATIONS).default("near"),
  role: z.string().min(1).max(80).optional(),
  name: z.string().min(1).max(200),
  text: z.string().min(1).max(200).optional(),
}));
export type RelativeAnchor = z.infer<typeof RelativeAnchorSchema>;

export const OCR_FALLBACK_MATCH_MODES = ["exact", "contains", "case_insensitive"] as const;
export const OCR_FALLBACK_REGIONS = ["top", "bottom", "left", "right", "center", "any"] as const;

/** Deterministic OCR text fallback cue used only after accessibility cues fail (`O-5`). */
export const OcrFallbackCueSchema = lazySchema(() => z.object({
  text: z.string().min(1).max(200),
  matchMode: z.enum(OCR_FALLBACK_MATCH_MODES).default("case_insensitive"),
  regionHint: z.enum(OCR_FALLBACK_REGIONS).optional(),
}));
export type OcrFallbackCue = z.infer<typeof OcrFallbackCueSchema>;

/** Resilient multi-cue selector schema (`O-5`: `{ role, name, relativeAnchor?, ocrFallback? }`). */
export const MultiCueSelectorSchema = lazySchema(() => z.object({
  role: z.string().min(1).max(80),
  name: z.string().min(1).max(200),
  relativeAnchor: RelativeAnchorSchema.optional(),
  ocrFallback: z.union([z.string().min(1).max(200), OcrFallbackCueSchema]).optional(),
  window: z.string().min(1).max(200).optional(),
  app: z.string().min(1).max(120).optional(),
  ariaLabel: z.string().min(1).max(200).optional(),
  testId: z.string().min(1).max(200).optional(),
  css: z.string().min(1).max(400).optional(),
  cssSelector: z.string().min(1).max(400).optional(),
  automationId: z.string().min(1).max(200).optional(),
}));
export type MultiCueSelector = z.infer<typeof MultiCueSelectorSchema>;

export interface NormalizedMultiCueSelector {
  role?: string;
  name?: string;
  relativeAnchor?: RelativeAnchor;
  ocrFallback?: OcrFallbackCue;
  window?: string;
  app?: string;
}

/** Extracts normalized multi-cue fields (`role`, `name`, `relativeAnchor`, `ocrFallback`) safely. */
export function normalizeMultiCueSelector(
  selector: string | Record<string, unknown> | undefined,
): NormalizedMultiCueSelector | null {
  if (!selector) return null;
  if (typeof selector === "string") {
    const trimmed = selector.trim();
    return trimmed ? { name: trimmed } : null;
  }
  const roleRaw =
    typeof selector["role"] === "string"
      ? selector["role"]
      : typeof selector["kind"] === "string"
        ? selector["kind"]
        : typeof selector["ariaRole"] === "string"
          ? selector["ariaRole"]
          : typeof selector["aria_role"] === "string"
            ? selector["aria_role"]
            : "";
  const nameRaw =
    typeof selector["name"] === "string"
      ? selector["name"]
      : typeof selector["label"] === "string"
        ? selector["label"]
        : typeof selector["ariaLabel"] === "string"
          ? selector["ariaLabel"]
          : typeof selector["aria_label"] === "string"
            ? selector["aria_label"]
            : typeof selector["text"] === "string"
              ? selector["text"]
              : "";

  let relativeAnchor: RelativeAnchor | undefined;
  if (
    typeof selector["relativeAnchor"] === "object" &&
    selector["relativeAnchor"] !== null &&
    !Array.isArray(selector["relativeAnchor"])
  ) {
    const parsedAnchor = RelativeAnchorSchema.safeParse(selector["relativeAnchor"]);
    if (parsedAnchor.success) {
      relativeAnchor = parsedAnchor.data;
    }
  }

  let ocrFallback: OcrFallbackCue | undefined;
  if (typeof selector["ocrFallback"] === "string" && selector["ocrFallback"].trim().length > 0) {
    ocrFallback = {
      text: selector["ocrFallback"].trim().slice(0, 200),
      matchMode: "case_insensitive",
    };
  } else if (
    typeof selector["ocrFallback"] === "object" &&
    selector["ocrFallback"] !== null &&
    !Array.isArray(selector["ocrFallback"])
  ) {
    const parsedOcr = OcrFallbackCueSchema.safeParse(selector["ocrFallback"]);
    if (parsedOcr.success) {
      ocrFallback = parsedOcr.data;
    }
  }

  const win = typeof selector["window"] === "string" ? selector["window"].trim() : "";
  const app = typeof selector["app"] === "string" ? selector["app"].trim() : "";
  const role = roleRaw.trim();
  const name = nameRaw.trim();
  if (!role && !name && !relativeAnchor && !ocrFallback && !win && !app) return null;
  return {
    ...(role ? { role } : {}),
    ...(name ? { name } : {}),
    ...(relativeAnchor ? { relativeAnchor } : {}),
    ...(ocrFallback ? { ocrFallback } : {}),
    ...(win ? { window: win } : {}),
    ...(app ? { app } : {}),
  };
}

export const WorkflowSelectorSchema = lazySchema(() => z.union([
  z.string().min(1).max(400),
  z.record(z.string(), z.unknown()),
]));

export const WorkflowStepSchema = lazySchema(() => z.object({
  id: z.string().min(1).max(80),
  tier: z.enum(["os_api", "connector_mcp", "accessibility", "screenshot"]).default("os_api"),
  tool: z.string().min(1).max(120).optional(),
  action: z.string().min(1).max(60).optional(),
  command: z.string().min(1).max(400).optional(),
  selector: WorkflowSelectorSchema.optional(),
  args: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
  preCheck: WorkflowPreCheckSchema.optional(),
  postCheck: WorkflowPreCheckSchema.optional(),
  expectedOutputPattern: z.string().max(240).optional(),
  capability: z.string().min(1).max(80).default("workflow.step"),
}));
export type WorkflowStep = z.infer<typeof WorkflowStepSchema>;

export const WorkflowRevisionSchema = lazySchema(() => z.object({
  version: z.number().int().min(1),
  createdAt: z.string(),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  reason: z.string().min(1).max(240),
  createdBy: z.enum(["user", "agent", "repair", "import"]).default("user"),
  preChecks: z.array(WorkflowPreCheckSchema),
  steps: z.array(WorkflowStepSchema).min(1),
  requiredCapabilities: z.array(z.string()),
}));
export type WorkflowRevision = z.infer<typeof WorkflowRevisionSchema>;

/**
 * Set when he approved a workflow in full in a save prompt (see `savedTasks.ts`). It binds
 * that approval to the exact steps he saw: `approvedDigest` is the digest at the moment of
 * approval, so any later edit to the steps makes the marker stale and the task not offered.
 */
export const SavedTaskMarkerSchema = lazySchema(() => z.object({
  ownMachineOutsideText: z.boolean(),
  approvedAt: z.string(),
  approvedDigest: z.string().regex(/^[0-9a-f]{64}$/),
}));

export const WorkflowSpecSchema = lazySchema(() => z.object({
  schemaVersion: z.literal(2).default(2),
  id: z.string().regex(WORKFLOW_ID_RE),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/),
  name: z.string().min(1).max(120),
  description: z.string().max(400).default(""),
  mode: z.enum(["agent_run", "demonstration"]).default("agent_run"),
  status: z.enum(["active", "proposed", "needs_recalibration", "revoked"]).default("active"),
  version: z.number().int().min(1),
  revisions: z.array(WorkflowRevisionSchema).min(1),
  preChecks: z.array(WorkflowPreCheckSchema),
  steps: z.array(WorkflowStepSchema).min(1).max(60),
  // `example` is what a saved task's blank held when it was saved ("last time: ..."). Optional:
  // a spec saved before it existed has none, and still loads.
  params: z
    .array(SkillParamSchema.extend({ example: z.string().max(400).optional() }))
    .max(24)
    .default([]),
  paramsSchema: z
    .record(z.string(), z.unknown())
    .default({ type: "object", properties: {}, required: [] }),
  requiredCapabilities: z.array(z.string().min(1).max(80)).max(30),
  provenanceClass: z.enum(PROVENANCE_CLASSES).default("owner_direct"),
  imported: z.boolean().optional(),
  untrusted: z.boolean().optional(),
  ratifiedAt: z.string().nullable().optional(),
  savedTask: SavedTaskMarkerSchema.optional(),
  signature: z.string().max(512).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
}));
export type WorkflowSpec = z.infer<typeof WorkflowSpecSchema>;

export interface StartRecordingOptions {
  id?: string;
  name?: string;
  description?: string;
  mode?: "agent_run" | "demonstration";
  paramsSchema?: Record<string, unknown>;
  requiredCapabilities?: readonly string[];
  readOutsideText?: boolean;
  ownerConfirmed?: boolean;
  provenanceClass?: ProvenanceClass;
}

export type WorkflowPreCheckInput = z.input<typeof WorkflowPreCheckSchema>;

export interface RecordStepInput {
  id?: string;
  tier?: "os_api" | "connector_mcp" | "accessibility" | "screenshot";
  tool?: string;
  action?: string;
  command?: string;
  selector?: string | Record<string, unknown>;
  args?: Record<string, string | number | boolean>;
  value?: string | number | boolean;
  inputParam?: string;
  paramType?: "string" | "number" | "boolean";
  paramRequired?: boolean;
  preCheck?: WorkflowPreCheckInput;
  postCheck?: WorkflowPreCheckInput;
  expectedOutputPattern?: string;
  capability?: string;
}

export interface WorkflowRecorderOptions {
  dataDir?: string;
  now?: () => Date;
  /**
   * Seals each workflow as `workflow-<random>.enc` (the daemon always gives one). Without it
   * (her test rigs) they stay plain files under `workflows/`.
   */
  encryptedStore?: EncryptedStore | null;
}

function toSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || "workflow";
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (typeof value === "object" && value !== null) {
    const rec = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(rec).sort((a, b) => a.localeCompare(b))) {
      const v = rec[k];
      if (v !== undefined) out[k] = sortJson(v);
    }
    return out;
  }
  return value;
}

export function computeWorkflowDigest(
  workflow: Pick<WorkflowSpec, "preChecks" | "steps" | "paramsSchema" | "requiredCapabilities">,
): string {
  const payload = JSON.stringify(
    sortJson({
      preChecks: workflow.preChecks,
      steps: workflow.steps,
      paramsSchema: workflow.paramsSchema,
      requiredCapabilities: [...workflow.requiredCapabilities].sort((a, b) => a.localeCompare(b)),
    }),
  );
  return createHash("sha256").update(payload).digest("hex");
}

export const FORBIDDEN_PARAM_NAMES: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

function validateParamsSchemaPatterns(
  paramsSchema: Record<string, unknown>,
  label = "paramsSchema",
): void {
  const props = paramsSchema["properties"];
  if (typeof props !== "object" || props === null || Array.isArray(props)) return;
  for (const [k, rawProp] of Object.entries(props as Record<string, unknown>)) {
    if (typeof rawProp === "object" && rawProp !== null) {
      const pattern = (rawProp as Record<string, unknown>)["pattern"];
      if (typeof pattern === "string") {
        compileSafeRegex(pattern, `${label}.properties.${k}.pattern`);
      }
    }
  }
}

function assertTextSafe(label: string, text: string): void {
  if (hasUnseen(text)) {
    throw new MemoryContractError(
      "POISON_PAYLOAD_BLOCKED",
      `${label} contains invisible control characters.`,
    );
  }
  const poison = detectMemoryPoisoning(text);
  if (poison.poisoned) {
    throw new MemoryContractError(
      "POISON_PAYLOAD_BLOCKED",
      `${label} failed safety screening (${poison.category}): ${poison.reasons[0] ?? "blocked"}`,
    );
  }
}

function scrubAndScreenRecord(
  label: string,
  obj: Record<string, unknown>,
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (FORBIDDEN_PARAM_NAMES.has(key)) {
      throw new Error(`Forbidden key "${key}" in ${label}.`);
    }
    if (typeof val === "string") {
      const scrubbed = withoutSecrets(val);
      assertTextSafe(`${label}.${key}`, scrubbed);
      out[key] = scrubbed;
    } else if (typeof val === "number") {
      if (!Number.isFinite(val)) {
        throw new Error(`${label}.${key} must be a finite number.`);
      }
      out[key] = val;
    } else if (typeof val === "boolean") {
      out[key] = val;
    }
  }
  return out;
}

function screenSelectorRecord(
  obj: Record<string, unknown>,
  label: string,
  depth = 0,
): void {
  if (depth > 3) {
    throw new Error(`${label} exceeded maximum nesting depth.`);
  }
  for (const [k, v] of Object.entries(obj)) {
    if (FORBIDDEN_PARAM_NAMES.has(k)) {
      throw new Error(`Forbidden key "${k}" in ${label}.`);
    }
    if (typeof v === "string") {
      assertTextSafe(`${label}.${k}`, v);
      if (withoutSecrets(v) !== v) {
        throw new MemoryContractError(
          "POISON_PAYLOAD_BLOCKED",
          `${label}.${k} contains secret-like data.`,
        );
      }
    } else if (typeof v === "object" && v !== null && !Array.isArray(v)) {
      screenSelectorRecord(v as Record<string, unknown>, `${label}.${k}`, depth + 1);
    }
  }
}

function screenSelector(
  selector: string | Record<string, unknown> | undefined,
  label = "step.selector",
): void {
  if (!selector) return;
  if (typeof selector === "string") {
    assertTextSafe(label, selector);
    if (withoutSecrets(selector) !== selector) {
      throw new MemoryContractError("POISON_PAYLOAD_BLOCKED", `${label} contains secret-like data.`);
    }
    return;
  }
  if (Object.hasOwn(selector, "relativeAnchor") && selector["relativeAnchor"] !== undefined) {
    RelativeAnchorSchema.parse(selector["relativeAnchor"]);
  }
  if (Object.hasOwn(selector, "ocrFallback") && selector["ocrFallback"] !== undefined) {
    if (typeof selector["ocrFallback"] !== "string") {
      OcrFallbackCueSchema.parse(selector["ocrFallback"]);
    } else if (!selector["ocrFallback"].trim() || selector["ocrFallback"].length > 200) {
      throw new Error(`${label}.ocrFallback must be a non-empty string (<= 200 chars).`);
    }
  }
  screenSelectorRecord(selector, label, 0);
}

export function screenWorkflowCheck(
  label: "preCheck" | "postCheck",
  check: WorkflowPreCheck,
): void {
  if ("path" in check) {
    assertTextSafe(`${label}.path`, check.path);
    if (withoutSecrets(check.path) !== check.path) {
      throw new MemoryContractError(
        "POISON_PAYLOAD_BLOCKED",
        `${label}.path contains secret-like data.`,
      );
    }
  }
  if ("includes" in check) {
    assertTextSafe(`${label}.includes`, check.includes);
    if (withoutSecrets(check.includes) !== check.includes) {
      throw new MemoryContractError(
        "POISON_PAYLOAD_BLOCKED",
        `${label}.includes contains secret-like data.`,
      );
    }
  }
  if ("app" in check && typeof check.app === "string" && check.app.length > 0) {
    assertTextSafe(`${label}.app`, check.app);
    if (withoutSecrets(check.app) !== check.app) {
      throw new MemoryContractError(
        "POISON_PAYLOAD_BLOCKED",
        `${label}.app contains secret-like data.`,
      );
    }
  }
  if ("pattern" in check) {
    assertTextSafe(`${label}.pattern`, check.pattern);
  }
  if ("selector" in check) {
    screenSelector(check.selector, `${label}.selector`);
  }
  if ("name" in check) {
    assertTextSafe(`${label}.name`, check.name);
  }
  if ("expected" in check && typeof check.expected === "string") {
    assertTextSafe(`${label}.expected`, check.expected);
    if (withoutSecrets(check.expected) !== check.expected) {
      throw new MemoryContractError(
        "POISON_PAYLOAD_BLOCKED",
        `${label}.expected contains secret-like data.`,
      );
    }
  }
  if ("id" in check) {
    assertTextSafe(`${label}.id`, check.id);
  }
  if ("description" in check && typeof check.description === "string" && check.description.length > 0) {
    assertTextSafe(`${label}.description`, check.description);
    if (withoutSecrets(check.description) !== check.description) {
      throw new MemoryContractError(
        "POISON_PAYLOAD_BLOCKED",
        `${label}.description contains secret-like data.`,
      );
    }
  }
}

export interface LiveToolCallInput {
  /** Invoked tool name (e.g. "operate", "read_file", "run_command", "mcp:github.list_prs"). */
  tool: string;
  /** Raw tool call arguments object (scrubbed of secrets & sensitive keys before capture). */
  args?: unknown;
  /** Optional tool execution result (never persisted verbatim; used only for taint/origin hints). */
  result?: unknown;
  /** Whether the tool call succeeded (default `true`; failed calls are skipped). */
  ok?: boolean;
  /** Optional explicit tier override; otherwise inferred cleanly from `tool`. */
  tier?: "os_api" | "connector_mcp" | "accessibility" | "screenshot";
  /** Optional explicit multi-cue or string selector; otherwise inferred from UI args. */
  selector?: string | Record<string, unknown>;
  /** Optional explicit action name (e.g. operate action). */
  action?: string;
  /** Optional explicit shell command string. */
  command?: string;
  /** Optional explicit capability string; otherwise inferred from `tool`. */
  capability?: string;
  preCheck?: WorkflowPreCheckInput;
  postCheck?: WorkflowPreCheckInput;
  /** True when the session/turn read untrusted external text (tags workflow `outside_tainted`). */
  readOutsideText?: boolean;
  /** True when the session/turn saw screen pixels (tags workflow `outside_tainted`). */
  visualTaint?: boolean;
  /** Optional external origin URL or domain touched by this call (tags workflow untrusted). */
  originUrl?: string;
  provenanceClass?: ProvenanceClass;
}

export interface LiveToolCallRecordResult {
  recorded: boolean;
  stepId?: string;
  untrustedTagged: boolean;
  secretsScrubbed: boolean;
  reason?: string;
}

const LIVE_TRACE_SKIP_TOOLS: ReadonlySet<string> = new Set([
  "plan_mission",
  "start_mission",
  "remember",
  "forget",
  "recall",
  "notices",
  "ship_status",
  "search_knowledge",
]);

const SENSITIVE_ARG_KEY_RE =
  /^(?:password|passwd|pwd|secret|token|api[-_]?key|auth(?:orization)?|cookie|session[-_]?id|bearer|private[-_]?key|passphrase|pin|otp|cvv|ssn)$/i;

const UNTRUSTED_ORIGIN_TOOLS: ReadonlySet<string> = new Set([
  "web_search",
  "read_web_page",
  "look_at_screen",
  "find_on_screen",
  "browser_read_page",
  "browser_click",
  "browser_fill",
  "browser_navigate",
]);

function inferTierForLiveTool(tool: string): "os_api" | "connector_mcp" | "accessibility" | "screenshot" {
  const lower = tool.toLowerCase();
  if (lower === "operate") return "accessibility";
  if (lower === "look_at_screen" || lower === "find_on_screen") return "screenshot";
  if (
    lower.startsWith("mcp:") ||
    lower.startsWith("plugin:") ||
    lower.startsWith("browser_") ||
    lower.startsWith("ide_")
  ) {
    return "connector_mcp";
  }
  return "os_api";
}

function inferCapabilityForLiveTool(tool: string): string {
  const lower = tool.toLowerCase();
  if (lower === "run_command") return "shell.exec";
  if (lower === "read_file" || lower === "list_files" || lower === "find_files") return "fs.read";
  if (lower === "write_file" || lower === "edit_file" || lower === "batch_organize") return "fs.write";
  if (lower === "operate") return "ui.operate";
  if (lower.startsWith("mcp:")) return "mcp.call";
  if (lower.startsWith("browser_")) return "browser.act";
  if (lower.startsWith("ide_")) return "ide.inspect";
  return "workflow.step";
}

function scrubLiveToolArgs(raw: unknown): {
  args: Record<string, string | number | boolean>;
  secretsScrubbed: boolean;
  detectedOrigin: string | null;
} {
  const out: Record<string, string | number | boolean> = {};
  let secretsScrubbed = false;
  let detectedOrigin: string | null = null;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { args: out, secretsScrubbed, detectedOrigin };
  }
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (FORBIDDEN_PARAM_NAMES.has(key)) continue;
    if (SENSITIVE_ARG_KEY_RE.test(key)) {
      secretsScrubbed = true;
      continue;
    }
    if (typeof val === "string") {
      const stripped = withoutSecrets(val);
      if (stripped !== val) secretsScrubbed = true;
      if (
        !detectedOrigin &&
        (key === "url" || key === "targetUrl" || key === "origin" || /^https?:\/\//i.test(stripped))
      ) {
        try {
          const parsed = new URL(stripped.trim());
          if (parsed.protocol === "http:" || parsed.protocol === "https:") {
            detectedOrigin = parsed.origin;
          }
        } catch {
          // ignore non-URL strings
        }
      }
      // Keep bounded sanitized string; skip if poison payload would fail safety screening.
      const bounded = stripped.slice(0, 400);
      if (detectMemoryPoisoning(bounded).poisoned || hasUnseen(bounded)) {
        secretsScrubbed = true;
        continue;
      }
      out[key] = bounded;
    } else if (typeof val === "number" && Number.isFinite(val)) {
      out[key] = val;
    } else if (typeof val === "boolean") {
      out[key] = val;
    }
  }
  return { args: out, secretsScrubbed, detectedOrigin };
}

function inferMultiCueSelectorFromLiveTool(
  tool: string,
  args: Record<string, string | number | boolean>,
): Record<string, unknown> | undefined {
  const name =
    typeof args["name"] === "string"
      ? args["name"]
      : typeof args["ariaLabel"] === "string"
        ? args["ariaLabel"]
        : typeof args["label"] === "string"
          ? args["label"]
          : typeof args["selector"] === "string"
            ? args["selector"]
            : "";
  const role =
    typeof args["role"] === "string"
      ? args["role"]
      : typeof args["kind"] === "string"
        ? args["kind"]
        : tool === "operate"
          ? "control"
          : "";
  const windowName = typeof args["window"] === "string" ? args["window"] : "";
  if (!name && !windowName) return undefined;
  const sel: Record<string, unknown> = {};
  if (role) sel["role"] = role;
  if (name) sel["name"] = name;
  if (windowName) sel["window"] = windowName;
  if (typeof args["anchorName"] === "string" && args["anchorName"].trim()) {
    sel["relativeAnchor"] = {
      relation:
        typeof args["anchorRelation"] === "string" &&
        (RELATIVE_ANCHOR_RELATIONS as readonly string[]).includes(args["anchorRelation"])
          ? args["anchorRelation"]
          : "near",
      name: args["anchorName"].trim(),
      ...(typeof args["anchorRole"] === "string" && args["anchorRole"].trim()
        ? { role: args["anchorRole"].trim() }
        : {}),
    };
  }
  if (typeof args["ocrFallback"] === "string" && args["ocrFallback"].trim()) {
    sel["ocrFallback"] = {
      text: args["ocrFallback"].trim(),
      matchMode: "case_insensitive",
    };
  }
  return Object.keys(sel).length > 0 ? sel : undefined;
}

interface ActiveRecordingSession {
  id: string;
  slug: string;
  name: string;
  description: string;
  mode: "agent_run" | "demonstration";
  provenanceClass: ProvenanceClass;
  untrustedOrigins: Set<string>;
  paramsSchema: Record<string, unknown>;
  params: SkillParam[];
  paramNames: Set<string>;
  capabilityAllowlist: Set<string> | null;
  steps: WorkflowStep[];
  preChecks: WorkflowPreCheck[];
  startedAt: string;
}

export class WorkflowRecorder {
  private readonly dataDir?: string;
  private readonly encryptedStore: EncryptedStore | null;
  private readonly now: () => Date;
  private active: ActiveRecordingSession | null = null;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options: WorkflowRecorderOptions = {}) {
    this.dataDir = options.dataDir;
    this.encryptedStore = options.encryptedStore ?? null;
    this.now = options.now ?? (() => new Date());
  }

  isRecording(): boolean {
    return this.active !== null;
  }

  async startRecording(options: StartRecordingOptions = {}): Promise<void> {
    if (this.active) {
      throw new Error("A workflow recording session is already active; stop or abort it first.");
    }
    if (options.readOutsideText === true && options.ownerConfirmed !== true) {
      throw new MemoryContractError(
        "TAINTED_WRITE_BLOCKED",
        "Workflow recording blocked: turn is readOutsideText-tainted without explicit owner confirmation.",
      );
    }
    if (options.provenanceClass === "outside_tainted" && options.ownerConfirmed !== true) {
      throw new MemoryContractError(
        "TAINTED_WRITE_BLOCKED",
        "Workflow recording blocked: outside_tainted provenance requires explicit owner confirmation.",
      );
    }

    const name = (options.name ?? "Recorded Workflow").replace(/\s+/g, " ").trim().slice(0, 120);
    if (!name) {
      throw new Error("Workflow name cannot be empty.");
    }
    assertTextSafe("workflow.name", name);
    if (withoutSecrets(name) !== name) {
      throw new MemoryContractError("POISON_PAYLOAD_BLOCKED", "Workflow name contains secret-like data.");
    }

    const description = (options.description ?? "").trim().slice(0, 400);
    if (description) {
      assertTextSafe("workflow.description", description);
    }

    const slug = toSlug(name);
    const id = options.id?.trim() || `wf-${slug.slice(0, 28)}-${randomUUID().slice(0, 8)}`;
    if (!WORKFLOW_ID_RE.test(id)) {
      throw new Error(`Invalid workflow id "${id}".`);
    }

    const paramsSchema = options.paramsSchema
      ? structuredClone(options.paramsSchema)
      : { type: "object", properties: {}, required: [] as string[] };
    validateParamsSchemaPatterns(paramsSchema, "workflow.paramsSchema");
    const capAllow =
      options.requiredCapabilities && options.requiredCapabilities.length > 0
        ? new Set(options.requiredCapabilities)
        : null;

    this.active = {
      id,
      slug,
      name,
      description,
      mode: options.mode ?? "agent_run",
      provenanceClass: options.provenanceClass ?? "owner_direct",
      untrustedOrigins: new Set(),
      paramsSchema,
      params: [],
      paramNames: new Set(),
      capabilityAllowlist: capAllow,
      steps: [],
      preChecks: [],
      startedAt: this.now().toISOString(),
    };
  }

  async recordStep(input: RecordStepInput): Promise<void> {
    if (!this.active) {
      throw new Error("No active workflow recording session; call startRecording() first.");
    }
    if (this.active.steps.length >= 60) {
      throw new Error("Recorded workflow exceeded 60-step maximum.");
    }

    if (input.tool) assertTextSafe("step.tool", input.tool);
    if (input.action) assertTextSafe("step.action", input.action);
    if (input.command) {
      assertTextSafe("step.command", input.command);
    }
    if (input.expectedOutputPattern) {
      assertTextSafe("step.expectedOutputPattern", input.expectedOutputPattern);
      compileSafeRegex(input.expectedOutputPattern, "step.expectedOutputPattern");
    }
    screenSelector(input.selector);

    const capability = (input.capability ?? "workflow.step").trim();
    if (!capability) {
      throw new Error("Workflow step capability cannot be empty.");
    }
    if (this.active.capabilityAllowlist && !this.active.capabilityAllowlist.has(capability)) {
      throw new Error(
        `Recorded step capability "${capability}" exceeds declared workflow capabilities.`,
      );
    }

    const args = input.args ? scrubAndScreenRecord("step.args", input.args) : {};
    if (input.value !== undefined) {
      if (typeof input.value === "string") {
        const scrubbedVal = withoutSecrets(input.value);
        assertTextSafe("step.value", scrubbedVal);
        args["value"] = scrubbedVal;
      } else {
        args["value"] = input.value;
      }
    }

    if (input.inputParam) {
      const paramName = input.inputParam.trim();
      if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(paramName) || FORBIDDEN_PARAM_NAMES.has(paramName)) {
        throw new Error(`Invalid workflow parameter name "${input.inputParam}".`);
      }
      const pType = input.paramType ?? "string";
      const required = input.paramRequired ?? true;
      if (!this.active.paramNames.has(paramName)) {
        this.active.paramNames.add(paramName);
        this.active.params.push({
          name: paramName,
          type: pType,
          description: `Parameter "${paramName}" captured for step ${this.active.steps.length + 1}`,
          required,
        });
        const props = (this.active.paramsSchema["properties"] ?? {}) as Record<string, unknown>;
        props[paramName] = { type: pType };
        this.active.paramsSchema["properties"] = props;
        if (required) {
          const reqList = Array.isArray(this.active.paramsSchema["required"])
            ? ([...this.active.paramsSchema["required"]] as string[])
            : [];
          if (!reqList.includes(paramName)) reqList.push(paramName);
          this.active.paramsSchema["required"] = reqList;
        }
      }
      args[paramName] = `{{${paramName}}}`;
    }

    const parsedPreCheck = input.preCheck ? WorkflowPreCheckSchema.parse(input.preCheck) : undefined;
    const parsedPostCheck = input.postCheck ? WorkflowPreCheckSchema.parse(input.postCheck) : undefined;

    if (parsedPreCheck) {
      screenWorkflowCheck("preCheck", parsedPreCheck);
      this.active.preChecks.push(parsedPreCheck);
    }
    if (parsedPostCheck) {
      screenWorkflowCheck("postCheck", parsedPostCheck);
    }

    const stepId = input.id?.trim() || `step-${this.active.steps.length + 1}`;
    const step = WorkflowStepSchema.parse({
      id: stepId,
      tier: input.tier ?? "os_api",
      ...(input.tool ? { tool: input.tool } : {}),
      ...(input.action ? { action: input.action } : {}),
      ...(input.command ? { command: withoutSecrets(input.command) } : {}),
      ...(input.selector !== undefined ? { selector: input.selector } : {}),
      args,
      ...(parsedPreCheck ? { preCheck: parsedPreCheck } : {}),
      ...(parsedPostCheck ? { postCheck: parsedPostCheck } : {}),
      ...(input.expectedOutputPattern ? { expectedOutputPattern: input.expectedOutputPattern } : {}),
      capability,
    });

    this.active.steps.push(step);
  }

  /**
   * Captures a live session tool-call trace into the active recording session (`O-5`).
   * Strictly operates on structured tool calls (ZERO global OS input hooks!), recursively
   * scrubs secrets and sensitive argument keys, and tags untrusted origins/tainted turns
   * so compiled workflows require explicit ratification (`status: "proposed"`, `untrusted: true`).
   */
  async recordLiveToolCall(input: LiveToolCallInput): Promise<LiveToolCallRecordResult> {
    if (!this.active) {
      return {
        recorded: false,
        untrustedTagged: false,
        secretsScrubbed: false,
        reason: "No active workflow recording session.",
      };
    }
    if (input.ok === false) {
      return {
        recorded: false,
        untrustedTagged: false,
        secretsScrubbed: false,
        reason: "Skipped failed live tool call.",
      };
    }
    const tool = input.tool.trim();
    if (!tool || LIVE_TRACE_SKIP_TOOLS.has(tool) || tool.startsWith("workflow:") || tool.startsWith("skill:")) {
      return {
        recorded: false,
        untrustedTagged: false,
        secretsScrubbed: false,
        reason: `Tool "${tool}" is excluded from live workflow trace capture.`,
      };
    }
    if (this.active.steps.length >= 60) {
      return {
        recorded: false,
        untrustedTagged: false,
        secretsScrubbed: false,
        reason: "Recorded workflow reached 60-step maximum.",
      };
    }

    const { args, secretsScrubbed, detectedOrigin } = scrubLiveToolArgs(input.args);
    let scrubbedAny = secretsScrubbed;

    let command = input.command;
    if (!command && tool === "run_command" && typeof args["command"] === "string") {
      command = args["command"];
    }
    if (command !== undefined) {
      const scrubbedCmd = withoutSecrets(command);
      if (scrubbedCmd !== command) scrubbedAny = true;
      command = scrubbedCmd.slice(0, 400);
    }

    const action =
      input.action ??
      (tool === "operate" && typeof args["action"] === "string" ? args["action"] : undefined);

    const originUrl = input.originUrl?.trim() || detectedOrigin || undefined;
    const isUntrustedSource =
      input.readOutsideText === true ||
      input.visualTaint === true ||
      input.provenanceClass === "outside_tainted" ||
      input.provenanceClass === "imported" ||
      UNTRUSTED_ORIGIN_TOOLS.has(tool) ||
      tool.startsWith("mcp:") ||
      Boolean(originUrl);

    if (isUntrustedSource) {
      this.active.provenanceClass = "outside_tainted";
      if (originUrl) {
        const cleanOrigin = withoutSecrets(originUrl).slice(0, 180);
        this.active.untrustedOrigins.add(cleanOrigin);
      } else {
        this.active.untrustedOrigins.add(tool);
      }
    }

    const selector = input.selector ?? inferMultiCueSelectorFromLiveTool(tool, args);
    const tier = input.tier ?? inferTierForLiveTool(tool);
    const capability = input.capability ?? inferCapabilityForLiveTool(tool);

    if (this.active.capabilityAllowlist && !this.active.capabilityAllowlist.has(capability)) {
      return {
        recorded: false,
        untrustedTagged: isUntrustedSource,
        secretsScrubbed: scrubbedAny,
        reason: `Capability "${capability}" outside declared recording allowlist.`,
      };
    }

    const stepId = `step-${this.active.steps.length + 1}`;
    await this.recordStep({
      id: stepId,
      tier,
      tool,
      ...(action ? { action } : {}),
      ...(command ? { command } : {}),
      ...(selector !== undefined ? { selector } : {}),
      args,
      ...(input.preCheck ? { preCheck: input.preCheck } : {}),
      ...(input.postCheck ? { postCheck: input.postCheck } : {}),
      capability,
    });

    return {
      recorded: true,
      stepId,
      untrustedTagged: isUntrustedSource,
      secretsScrubbed: scrubbedAny,
    };
  }

  /**
   * Compiles a captured array of live session tool calls directly into a deterministic
   * `WorkflowSpec` (with secret scrubbing and untrusted-origin tagging, zero OS input hooks).
   */
  async compileLiveTraceToWorkflow(
    options: StartRecordingOptions,
    traces: readonly LiveToolCallInput[],
  ): Promise<{ spec: WorkflowSpec; recordedSteps: number; untrustedOrigins: string[] }> {
    await this.startRecording({ ...options, mode: options.mode ?? "agent_run" });
    let recordedSteps = 0;
    try {
      for (const trace of traces) {
        const res = await this.recordLiveToolCall(trace);
        if (res.recorded) recordedSteps += 1;
      }
      const untrustedOrigins = [...(this.active?.untrustedOrigins ?? [])];
      const spec = await this.stopRecording();
      return { spec, recordedSteps, untrustedOrigins };
    } catch (err) {
      await this.abort();
      throw err;
    }
  }

  /** Returns untrusted origins observed during the current active live trace capture. */
  getActiveUntrustedOrigins(): string[] {
    return this.active ? [...this.active.untrustedOrigins] : [];
  }

  async stopRecording(): Promise<WorkflowSpec> {
    const session = this.active;
    if (!session) {
      throw new Error("No active workflow recording session to stop.");
    }
    if (session.steps.length === 0) {
      throw new Error("Cannot finalize an empty/zero-step workflow recording.");
    }
    this.active = null;

    const nowIso = this.now().toISOString();
    const requiredCapabilities = session.capabilityAllowlist
      ? [...session.capabilityAllowlist].sort((a, b) => a.localeCompare(b))
      : [...new Set(session.steps.map((s) => s.capability))].sort((a, b) => a.localeCompare(b));

    const digest = computeWorkflowDigest({
      preChecks: session.preChecks,
      steps: session.steps,
      paramsSchema: session.paramsSchema,
      requiredCapabilities,
    });

    const initialRevision: WorkflowRevision = {
      version: 1,
      createdAt: nowIso,
      digest,
      reason: `Recorded via ${session.mode}`,
      createdBy: session.mode === "demonstration" ? "user" : "agent",
      preChecks: structuredClone(session.preChecks),
      steps: structuredClone(session.steps),
      requiredCapabilities: [...requiredCapabilities],
    };

    validateParamsSchemaPatterns(session.paramsSchema, "workflow.paramsSchema");
    const isTainted = session.provenanceClass === "outside_tainted";
    const spec = WorkflowSpecSchema.parse({
      schemaVersion: 2,
      id: session.id,
      slug: session.slug,
      name: session.name,
      description: session.description,
      mode: session.mode,
      status: isTainted ? "proposed" : "active",
      version: 1,
      revisions: [initialRevision],
      preChecks: session.preChecks,
      steps: session.steps,
      params: session.params,
      paramsSchema: session.paramsSchema,
      requiredCapabilities,
      provenanceClass: session.provenanceClass,
      untrusted: isTainted,
      ratifiedAt: isTainted ? null : nowIso,
      createdAt: session.startedAt,
      updatedAt: nowIso,
    });

    return structuredClone(spec);
  }

  async abort(): Promise<void> {
    this.active = null;
  }

  async recordFromDemoEvents(
    options: StartRecordingOptions,
    events: readonly RecordStepInput[],
  ): Promise<WorkflowSpec> {
    await this.startRecording({ ...options, mode: options.mode ?? "demonstration" });
    try {
      for (const ev of events) {
        await this.recordStep(ev);
      }
      return await this.stopRecording();
    } catch (err) {
      await this.abort();
      throw err;
    }
  }

  fromCompiledSkill(skill: CompiledSkill): WorkflowSpec {
    const nowIso = this.now().toISOString();
    const steps: WorkflowStep[] = skill.steps.map((s, idx) => {
      if (s.expectedOutputPattern) {
        compileSafeRegex(
          s.expectedOutputPattern,
          `compiledSkill "${skill.slug}" step ${idx + 1} expectedOutputPattern`,
        );
      }
      return {
        id: `step-${idx + 1}`,
        tier: "os_api",
        tool: s.tool,
        args: structuredClone(s.argsTemplate),
        ...(s.expectedOutputPattern ? { expectedOutputPattern: s.expectedOutputPattern } : {}),
        capability: s.capability,
      };
    });
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    for (const p of skill.params) {
      if (p.pattern) {
        compileSafeRegex(p.pattern, `compiledSkill "${skill.slug}" parameter "${p.name}"`);
      }
      properties[p.name] = { type: p.type, ...(p.pattern ? { pattern: p.pattern } : {}) };
      if (p.required) required.push(p.name);
    }
    const paramsSchema = { type: "object", properties, required };
    const preChecks: WorkflowPreCheck[] = [];
    const digest = computeWorkflowDigest({
      preChecks,
      steps,
      paramsSchema,
      requiredCapabilities: skill.requiredCapabilities,
    });
    const prov = skill.provenanceClass ?? "owner_direct";
    const isUntrustedProv = prov === "outside_tainted" || prov === "imported";
    return WorkflowSpecSchema.parse({
      schemaVersion: 2,
      id: skill.id,
      slug: skill.slug,
      name: skill.name,
      description: skill.description,
      mode: "agent_run",
      status: isUntrustedProv ? "proposed" : skill.status,
      version: skill.version ?? 1,
      revisions: [
        {
          version: skill.version ?? 1,
          createdAt: skill.updatedAt,
          digest,
          reason: "Converted from CompiledSkill",
          createdBy: "agent",
          preChecks,
          steps,
          requiredCapabilities: [...skill.requiredCapabilities],
        },
      ],
      preChecks,
      steps,
      params: structuredClone(skill.params),
      paramsSchema,
      requiredCapabilities: [...skill.requiredCapabilities],
      provenanceClass: prov,
      untrusted: isUntrustedProv,
      ratifiedAt: isUntrustedProv ? null : nowIso,
      createdAt: skill.createdAt || nowIso,
      updatedAt: skill.updatedAt || nowIso,
    });
  }

  private workflowsDir(): string {
    if (!this.dataDir) {
      throw new Error("WorkflowRecorder dataDir is required for disk persistence.");
    }
    return join(this.dataDir, "workflows");
  }

  private filePathFor(id: string): string {
    if (!WORKFLOW_ID_RE.test(id)) {
      throw new Error(`Invalid workflow id "${id}".`);
    }
    return join(this.workflowsDir(), `${id}.json`);
  }

  /**
   * Every sealed workflow file that opens and holds a workflow, and the first one that did
   * not open (her data is locked, or the file was changed).
   */
  private sealedEntriesSync(): {
    entries: SealedWorkflowEntry[];
    unopened: { name: string; error: unknown } | null;
  } {
    const enc = this.encryptedStore;
    const entries: SealedWorkflowEntry[] = [];
    let unopened: { name: string; error: unknown } | null = null;
    if (!enc) return { entries, unopened };
    let names: string[];
    try {
      names = WorkflowRecorder.sealedNames(readdirSync(enc.dataDir));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { entries, unopened };
      throw err;
    }
    for (const name of names) {
      let bytes: Buffer;
      try {
        bytes = enc.readEncryptedSync(name);
      } catch (error) {
        unopened ??= { name, error };
        continue;
      }
      try {
        const spec = WorkflowRecorder.parseSpec(bytes.toString("utf8"));
        if (spec) entries.push({ name, bytes, spec });
      } catch {
        // not a workflow
      }
    }
    return { entries, unopened };
  }

  /**
   * Of the files that hold one workflow (more than one after a rename that was cut short),
   * the one that counts comes first: the newest, and of two as new the one named at random.
   */
  private static newestFirst(a: SealedWorkflowEntry, b: SealedWorkflowEntry): number {
    return (
      b.spec.updatedAt.localeCompare(a.spec.updatedAt) ||
      Number(RANDOM_WORKFLOW_NAME_RE.test(b.name)) - Number(RANDOM_WORKFLOW_NAME_RE.test(a.name))
    );
  }

  /**
   * The sealed file that holds workflow `id`, or null when none that opens does. With
   * `strict`, a file that does not open throws when the workflow is not among those that
   * do: it may be the one asked for.
   */
  private sealedNameOfSync(id: string, strict: boolean): string | null {
    const { entries, unopened } = this.sealedEntriesSync();
    const held = entries.filter((entry) => entry.spec.id === id).sort(WorkflowRecorder.newestFirst);
    if (held[0]) return held[0].name;
    if (strict && unopened !== null) {
      const why = unopened.error instanceof Error ? unopened.error.message : String(unopened.error);
      throw new Error(
        `The sealed workflow file "${unopened.name}" does not open, and it may hold workflow "${id}": ${why}`,
        { cause: unopened.error },
      );
    }
    return null;
  }

  /**
   * One workflow's document: sealed when there is a store (in the file that holds it, or a
   * new one for a workflow that has none yet), otherwise the plain file.
   */
  private documentFor(id: string, strict = true): SealedDocument {
    const plainFile = this.filePathFor(id);
    const name = this.sealedNameOfSync(id, strict) ?? newSealedWorkflowName();
    return new SealedDocument(plainFile, this.encryptedStore, name);
  }

  /**
   * Leaves each sealed workflow in one file with a random name. One an earlier build named
   * after its id is sealed again under a random name (a sealed file is tied to its name),
   * read back, and only then removed. Of several files holding the same workflow (a rename
   * cut short, or two of her programs doing it at once) the newest is the one kept, so an
   * edit that was being saved meanwhile is never the one removed. A file that does not
   * open stays as it is.
   */
  private tidySealedSync(): void {
    const enc = this.encryptedStore;
    if (!enc) return;
    let entries: SealedWorkflowEntry[];
    try {
      entries = this.sealedEntriesSync().entries;
    } catch {
      return;
    }
    const byId = new Map<string, SealedWorkflowEntry[]>();
    for (const entry of entries) {
      byId.set(entry.spec.id, [...(byId.get(entry.spec.id) ?? []), entry]);
    }
    for (const held of byId.values()) {
      const [keep, ...rest] = held.sort(WorkflowRecorder.newestFirst);
      if (!keep) continue;
      try {
        if (!RANDOM_WORKFLOW_NAME_RE.test(keep.name)) {
          const renamed = newSealedWorkflowName();
          enc.writeEncryptedSync(renamed, keep.bytes);
          if (!enc.readEncryptedSync(renamed).equals(keep.bytes)) {
            rmSync(join(enc.dataDir, renamed), { force: true });
            throw new Error(`Could not verify the sealed copy "${renamed}".`);
          }
          rest.push(keep);
        }
        for (const other of rest) rmSync(join(enc.dataDir, other.name), { force: true });
      } catch (error) {
        console.warn(
          "[workflows] a sealed workflow could not be given a new file name and stays as it is:",
          error instanceof Error ? error.message : error,
        );
      }
    }
  }

  /**
   * Seals the workflows an older version left readable in `workflows/`: each is read back
   * from its sealed copy before the readable file is deleted, and the folder goes once it
   * is empty. Only one of hers is (`plainCopyIsHers`: left there when her data was first
   * sealed, as it was then); any other is never read as hers, and is left where it is, named.
   */
  moveInLegacySync(): void {
    const enc = this.encryptedStore;
    if (!enc || !this.dataDir) return;
    this.tidySealedSync();
    const dir = this.workflowsDir();
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const file of entries) {
      const full = join(dir, file);
      if (LEGACY_WORKFLOW_TMP_RE.test(file)) {
        rmSync(full, { force: true });
        continue;
      }
      if (!file.endsWith(".json") || file.startsWith(".")) continue;
      const id = file.slice(0, -".json".length);
      if (!WORKFLOW_ID_RE.test(id)) continue;
      try {
        if (!lstatSync(full).isFile()) continue;
        // A sealed copy that opens makes the readable one a leftover. A sealed workflow
        // that does not open throws (it may be this one): the readable file is then the
        // only copy that can be read, and stays.
        const legacy = readFileNoFollowSync(full);
        if (!plainCopyIsHers(enc, full, legacy)) {
          notePlainCopyLeft(enc, full);
          continue;
        }
        const sealedAlready = this.sealedNameOfSync(id, true) !== null;
        if (!sealedAlready) {
          const name = newSealedWorkflowName();
          enc.writeEncryptedSync(name, legacy);
          if (!enc.readEncryptedSync(name).equals(legacy)) {
            throw new Error(`Could not verify the sealed copy "${name}".`);
          }
        }
        noteBroughtIn(enc, full);
        rmSync(full, { force: true });
      } catch (error) {
        console.warn(`[workflows] "${file}" could not be sealed and stays where it is:`, error);
      }
    }
    try {
      rmdirSync(dir);
    } catch {
      // not empty yet: the signing key an older version kept there, or files that are not hers
    }
  }

  /** The sealed workflow files in the store's folder. */
  private static sealedNames(entries: readonly string[]): string[] {
    return entries.filter((name) => SEALED_WORKFLOW_NAME_RE.test(name));
  }

  /**
   * Newest first, one of each: a workflow found in two files (a rename cut short) is the
   * same workflow.
   */
  private static newestOfEach(specs: readonly WorkflowSpec[]): WorkflowSpec[] {
    const seen = new Set<string>();
    return [...specs]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .filter((spec) => !seen.has(spec.id) && seen.add(spec.id));
  }

  private static parseSpec(raw: string): WorkflowSpec | null {
    const parsed = WorkflowSpecSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  }

  async save(workflow: WorkflowSpec): Promise<string> {
    const parsed = WorkflowSpecSchema.parse(workflow);
    const targetPath = this.filePathFor(parsed.id);
    const dir = this.workflowsDir();
    const payload = JSON.stringify(parsed, null, 2);

    if (this.encryptedStore) {
      // Which file is looked up inside the chain: a save queued before this one may be
      // what first gives this workflow a file.
      let sealedName = "";
      this.writeChain = this.writeChain.then(async () => {
        const document = this.documentFor(parsed.id, false);
        sealedName = document.sealedName;
        await document.write(payload);
      });
      await this.writeChain;
      return join(this.encryptedStore.dataDir, sealedName);
    }

    this.writeChain = this.writeChain.then(async () => {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFileDurably(targetPath, payload);
    });
    await this.writeChain;
    return targetPath;
  }

  /**
   * Saves a workflow under an id that has no file yet. Never replaces one: fails with
   * EEXIST instead, so an imported workflow cannot take the place of an existing one.
   */
  async saveNew(workflow: WorkflowSpec): Promise<string> {
    const parsed = WorkflowSpecSchema.parse(workflow);
    const targetPath = this.filePathFor(parsed.id);
    const dir = this.workflowsDir();
    const payload = JSON.stringify(parsed, null, 2);
    const enc = this.encryptedStore;
    let sealedName = "";
    const write = this.writeChain.then(async () => {
      if (enc) {
        // Saves go one at a time through this chain, so nothing can take the id in between.
        // A sealed workflow that does not open may be this one: then nothing is written.
        // (A readable copy an older version left, not yet sealed, is this workflow too.)
        if (this.sealedNameOfSync(parsed.id, true) !== null || existsSync(targetPath)) {
          throw Object.assign(new Error(`EEXIST: workflow "${parsed.id}" already exists`), {
            code: "EEXIST",
          });
        }
        const document = this.documentFor(parsed.id);
        sealedName = document.sealedName;
        await document.write(payload);
        return;
      }
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(targetPath, payload, { encoding: "utf8", mode: 0o600, flag: "wx" });
    });
    // A refused write must not hold up the saves queued behind it.
    this.writeChain = write.catch(() => undefined);
    await write;
    return enc ? join(enc.dataDir, sealedName) : targetPath;
  }

  async load(id: string): Promise<WorkflowSpec | null> {
    if (!this.dataDir) return null;
    if (!WORKFLOW_ID_RE.test(id)) return null;
    if (this.encryptedStore) {
      // A sealed copy that does not open (her data is locked) throws: it is not run.
      const raw = await this.documentFor(id).read();
      return raw === null ? null : WorkflowRecorder.parseSpec(raw);
    }
    try {
      const raw = await readFile(this.filePathFor(id), "utf8");
      const parsed = WorkflowSpecSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  async list(): Promise<WorkflowSpec[]> {
    if (!this.dataDir) return [];
    const enc = this.encryptedStore;
    if (enc) {
      this.moveInLegacySync();
      let names: string[];
      try {
        names = WorkflowRecorder.sealedNames(await readdir(enc.dataDir));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw err;
      }
      const sealed: WorkflowSpec[] = [];
      for (const name of names) {
        try {
          const spec = WorkflowRecorder.parseSpec((await enc.readEncrypted(name)).toString("utf8"));
          if (spec) sealed.push(spec);
        } catch {
          // one that does not open or is not a workflow is not listed, and so not run
        }
      }
      return WorkflowRecorder.newestOfEach(sealed);
    }
    const dir = this.workflowsDir();
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    const specs: WorkflowSpec[] = [];
    for (const file of entries) {
      if (!file.endsWith(".json") || file.startsWith(".")) continue;
      try {
        const raw = await readFile(join(dir, file), "utf8");
        const parsed = WorkflowSpecSchema.safeParse(JSON.parse(raw));
        if (parsed.success) specs.push(parsed.data);
      } catch {
        // skip corrupted or non-workflow files
      }
    }
    return specs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  listSync(): WorkflowSpec[] {
    if (!this.dataDir) return [];
    const enc = this.encryptedStore;
    if (enc) {
      this.moveInLegacySync();
      let names: string[];
      try {
        names = WorkflowRecorder.sealedNames(readdirSync(enc.dataDir));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw err;
      }
      const sealed: WorkflowSpec[] = [];
      for (const name of names) {
        try {
          const spec = WorkflowRecorder.parseSpec(enc.readEncryptedSync(name).toString("utf8"));
          if (spec) sealed.push(spec);
        } catch {
          // one that does not open or is not a workflow is not listed, and so not run
        }
      }
      return WorkflowRecorder.newestOfEach(sealed);
    }
    const dir = this.workflowsDir();
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    const specs: WorkflowSpec[] = [];
    for (const file of entries) {
      if (!file.endsWith(".json") || file.startsWith(".")) continue;
      try {
        const raw = readFileSync(join(dir, file), "utf8");
        const parsed = WorkflowSpecSchema.safeParse(JSON.parse(raw));
        if (parsed.success) specs.push(parsed.data);
      } catch {
        // skip corrupted or non-workflow files
      }
    }
    return specs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async delete(id: string): Promise<boolean> {
    if (!this.dataDir || !WORKFLOW_ID_RE.test(id)) return false;
    const enc = this.encryptedStore;
    if (enc) {
      // Every file that holds it (more than one after a rename cut short), and a readable
      // copy an older version left.
      let existed = false;
      for (const entry of this.sealedEntriesSync().entries) {
        if (entry.spec.id !== id) continue;
        await rm(join(enc.dataDir, entry.name), { force: true });
        existed = true;
      }
      const plain = new SealedDocument(this.filePathFor(id), enc, newSealedWorkflowName());
      return (await plain.remove()) || existed;
    }
    try {
      await rm(this.filePathFor(id), { force: false });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    }
  }
}
