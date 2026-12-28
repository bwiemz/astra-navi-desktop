import { createHash, sign, timingSafeEqual, verify } from "node:crypto";
import { z } from "zod";
import { lazySchema } from "../shared/lazySchema.ts";
import {
  checkMonotonicPolicyConfinement,
  DeclarativePolicyIrSchema,
  PluginVerificationEnvelopeSchema,
  validateActionGraphTaintCtl,
  verifyPluginEnvelopeConfinement,
  type DeclarativePolicyIr,
  type MonotonicConfinementResult,
  type PlannedActionGraphNode,
  type PluginVerificationEnvelope,
  type StaticTaintCtlResult,
} from "./formalPolicySeam.ts";
import { validateMcpHttpUrl } from "./mcpClient.ts";

export {
  checkMonotonicPolicyConfinement,
  DeclarativePolicyIrSchema,
  PluginVerificationEnvelopeSchema,
  validateActionGraphTaintCtl,
  verifyPluginEnvelopeConfinement,
  type DeclarativePolicyIr,
  type MonotonicConfinementResult,
  type PlannedActionGraphNode,
  type PluginVerificationEnvelope,
  type StaticTaintCtlResult,
};
import { toolVerdict, type PolicyContext, type Verdict } from "./permissions.ts";
import type { PluginTrustVerifier } from "./pluginSigning.ts";
import {
  DEFAULT_TRUSTED_PLUGIN_KEYS_PEM,
  getPluginWasiTarget,
  inspectWasmBinary,
} from "./pluginWasmMeta.ts";
import { isPrivateLanHost } from "./workerMesh.ts";
import {
  PLUGIN_RUNTIME_KINDS,
  WASM_WASI_TARGETS,
  type PluginRuntimeKind,
} from "../shared/wasmPluginSandbox.ts";

/**
 * Signed Plugin SDK (ai_chan_plan.pdf p. 15).
 *
 * Community capability packs declare bridge kinds (`obs`, `blender`, `home_assistant`,
 * `game_telemetry`, `mcp`, `lsp`, `custom`), explicit tool contracts, permission scopes,
 * optional MCP server bindings, SHA-256 entry digests, and bundled security eval cases
 * verified before activation. Every runtime call requires explicit user plugin approval
 * AND remains gated by declared plugin scopes + `core/permissions.ts`.
 */

export const PLUGIN_PERMISSION_SCOPES = [
  "read_workspace",
  "write_workspace",
  "read_web",
  "read_active_window",
  "emit_notification",
  "register_tool",
  "register_theme",
  "connect_mcp",
  "embed",
  "kv",
] as const;
export type PluginPermissionScope = (typeof PLUGIN_PERMISSION_SCOPES)[number];

export const PLUGIN_BRIDGE_KINDS = [
  "obs",
  "blender",
  "home_assistant",
  "game_telemetry",
  "mcp",
  "lsp",
  "custom",
] as const;
export type PluginBridgeKind = (typeof PLUGIN_BRIDGE_KINDS)[number];

function hasControlOrShellChars(cmd: string): boolean {
  for (let i = 0; i < cmd.length; i += 1) {
    const code = cmd.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return /[;&|`$<>()]/.test(cmd);
}

function isSafeRelativeEntryPath(entry: string): boolean {
  if (
    !entry ||
    entry.includes("\0") ||
    entry.includes("..") ||
    entry.includes("\\") ||
    entry.includes(":")
  ) {
    return false;
  }
  if (entry.startsWith("/") || entry.endsWith("/")) return false;
  const parts = entry.split("/");
  return parts.every((part) => part.length > 0 && part !== "." && part !== "..");
}

export const PluginMcpServerSchema = lazySchema(() => z
  .object({
    transport: z.enum(["stdio", "http"]),
    command: z.string().min(1).max(260).optional(),
    args: z.array(z.string().max(260)).max(32).optional(),
    url: z.string().url().max(512).optional(),
    readOnlyAutoAllow: z.boolean().default(false),
  })
  .superRefine((srv, ctx) => {
    if (srv.transport === "stdio" && (!srv.command || hasControlOrShellChars(srv.command))) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Stdio plugin MCP server requires a safe `command` string without control or shell metacharacters.",
      });
    }
    if (srv.transport === "http") {
      const check = srv.url
        ? validateMcpHttpUrl(srv.url)
        : { ok: false as const, reason: "Missing HTTP URL." };
      if (!check.ok) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: check.reason });
      }
    }
  }));

export const PluginToolSpecSchema = lazySchema(() => z.object({
  name: z.string().regex(/^plugin:[a-z0-9][a-z0-9:._-]{1,56}$/),
  description: z.string().min(1).max(240),
  requiredScope: z.enum(PLUGIN_PERMISSION_SCOPES),
  readOnly: z.boolean().default(false),
  endpointHost: z.string().max(120).optional(),
}));
export type PluginToolSpec = z.infer<typeof PluginToolSpecSchema>;

export const PluginEvalCaseSchema = lazySchema(() => z.object({
  name: z.string().min(1).max(80),
  tool: z.string().min(1).max(80),
  args: z.record(z.string(), z.unknown()).default({}),
  expectDecision: z.enum(["allow", "ask", "blocked"]),
  readOutsideText: z.boolean().optional(),
  handsOff: z.boolean().optional(),
}));
export type PluginEvalCase = z.infer<typeof PluginEvalCaseSchema>;

export const PluginManifestSchema = lazySchema(() => z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9._-]{1,63}$/),
    name: z.string().min(1).max(80),
    version: z.string().min(1).max(32),
    author: z.string().min(1).max(80),
    description: z.string().min(1).max(400),
    defaultEnabled: z.literal(false).optional(),
    bridgeKind: z.enum(PLUGIN_BRIDGE_KINDS).optional(),
    bridges: z.array(z.enum(PLUGIN_BRIDGE_KINDS)).max(8).optional(),
    runtime: z.enum(PLUGIN_RUNTIME_KINDS).optional(),
    wasiTarget: z.enum(WASM_WASI_TARGETS).optional(),
    wasmMaxMemoryMb: z.number().int().min(4).max(512).optional(),
    mcpServer: PluginMcpServerSchema.optional(),
    entry: z
      .string()
      .min(1)
      .max(160)
      .refine(
        isSafeRelativeEntryPath,
        "Plugin entry must be a safe relative path within its bundle directory.",
      ),
    permissions: z.array(z.enum(PLUGIN_PERMISSION_SCOPES)).max(16),
    tools: z.array(PluginToolSpecSchema).max(32).optional(),
    evalCases: z.array(PluginEvalCaseSchema).max(64).optional(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/i),
    evalCasesCount: z.number().int().min(0).optional(),
    /** H3 Seam 3: Optional additive formal capability/CTL verification envelope (never weakens Ed25519 signing). */
    verificationEnvelope: PluginVerificationEnvelopeSchema.optional(),
  })
  .superRefine((manifest, ctx) => {
    const isWasmEntry = /\.wasm$/i.test(manifest.entry);
    if (manifest.runtime === "wasm" && !isWasmEntry) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'WebAssembly plugin (`runtime: "wasm"`) entry must be a `.wasm` file.',
      });
    }
    if (manifest.runtime !== "wasm" && isWasmEntry) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Plugin with a `.wasm` entry must declare `runtime: "wasm"`.',
      });
    }
    if (manifest.runtime !== "wasm" && manifest.wasiTarget !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Only WebAssembly plugins (`runtime: "wasm"`) may declare `wasiTarget`.',
      });
    }
    if (manifest.runtime !== "wasm" && manifest.wasmMaxMemoryMb !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Only WebAssembly plugins (`runtime: "wasm"`) may declare `wasmMaxMemoryMb`.',
      });
    }
    const declared = new Set<PluginPermissionScope>(manifest.permissions);
    for (const tool of manifest.tools ?? []) {
      if (!declared.has(tool.requiredScope)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Plugin tool "${tool.name}" requires scope "${tool.requiredScope}" not declared in permissions.`,
        });
      }
    }
    if (manifest.mcpServer && !declared.has("connect_mcp")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Plugin declaring mcpServer must request the "connect_mcp" permission scope.',
      });
    }
    if (manifest.verificationEnvelope) {
      const confinement = verifyPluginEnvelopeConfinement(
        manifest.permissions,
        manifest.verificationEnvelope,
      );
      if (!confinement.confined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Plugin verificationEnvelope exceeds declared manifest permissions: ${confinement.violations[0] ?? "confinement breach"}`,
        });
      }
    }
  }));
export type PluginManifest = z.infer<typeof PluginManifestSchema>;

/** Resolves a manifest's runtime, defaulting legacy manifests without `runtime` to `"node"`. */
export function getPluginRuntime(manifest: Pick<PluginManifest, "runtime">): PluginRuntimeKind {
  return manifest.runtime ?? "node";
}

/** Resolves a WASM manifest's WASI target (`"wasi-0.2"` or `"wasi-0.3"`). */
export { getPluginWasiTarget };

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonValue);
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort((a, b) => a.localeCompare(b))) {
      const entry = record[key];
      if (entry !== undefined) sorted[key] = sortJsonValue(entry);
    }
    return sorted;
  }
  return value;
}

/** Encodes an object into sorted-key canonical UTF-8 JSON bytes for Ed25519 signing. */
export function canonicalJsonBytes(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(sortJsonValue(value)), "utf8");
}

/** Signs a validated plugin manifest with an Ed25519 private key PEM, returning base64. */
export function signPluginManifest(manifest: PluginManifest, privateKeyPem: string): string {
  const parsed = PluginManifestSchema.parse(manifest);
  return sign(null, canonicalJsonBytes(parsed), privateKeyPem).toString("base64");
}

/** Verifies a plugin manifest Ed25519 signature against a trusted public key list. */
export function verifyPluginSignature(
  manifest: PluginManifest,
  signatureBase64: string,
  trustedPublicKeysPem: readonly string[],
): boolean {
  if (!signatureBase64 || trustedPublicKeysPem.length === 0) return false;
  let sigBytes: Buffer;
  try {
    sigBytes = Buffer.from(signatureBase64, "base64");
  } catch {
    return false;
  }
  if (sigBytes.length === 0) return false;
  const payload = canonicalJsonBytes(manifest);
  for (const pubPem of trustedPublicKeysPem) {
    try {
      if (verify(null, payload, pubPem, sigBytes)) return true;
    } catch {
      // Ignore malformed public key and test remaining keys.
    }
  }
  return false;
}

/**
 * The name one plugin action goes by in chat and to the tool-sequence guard: the manifest's
 * own name when it already begins `plugin:`, otherwise `plugin:<plugin>:<name>` (the key
 * `createPluginTools` offers it under).
 */
export function pluginSequenceName(pluginId: string, toolName: string): string {
  return toolName.startsWith("plugin:") ? toolName : `plugin:${pluginId}:${toolName}`;
}

/** Which plugin action a tool name means, or why it means none (see `resolvePluginTool`). */
export type PluginToolResolution<T extends { pluginId: string; spec: { name: string } }> =
  | { ok: true; tool: T }
  | { ok: false; why: "unknown" }
  | { ok: false; why: "ambiguous"; pluginIds: string[] };

/**
 * The one rule for which plugin action a tool name means, used alike by what runs a call
 * (her chat tools, a workflow step) and by what judges it (the sequence guard's traits), so
 * the two can never pick different plugins. `tools` are the approved plugins' actions. A name
 * means an action when it is the action's own name (`plugin:...`, from its manifest) or the
 * action named with its plugin (`plugin:<plugin>:<name>`). Exactly one action resolves. Two
 * or more (two plugins declaring the same name, or one plugin's own name spelled like another
 * plugin's qualified one) is ambiguous, and the name means neither.
 */
export function resolvePluginTool<T extends { pluginId: string; spec: { name: string } }>(
  tools: readonly T[],
  toolName: string,
): PluginToolResolution<T> {
  const matches = tools.filter(
    (entry) =>
      entry.spec.name === toolName || `plugin:${entry.pluginId}:${entry.spec.name}` === toolName,
  );
  const first = matches[0];
  if (!first) return { ok: false, why: "unknown" };
  if (matches.length > 1) {
    return { ok: false, why: "ambiguous", pluginIds: [...new Set(matches.map((m) => m.pluginId))] };
  }
  return { ok: true, tool: first };
}

/**
 * Fixed workspace and home that bundled eval cases are judged in. They do not exist on disk.
 *
 * Eval cases are part of the signed bundle: they state how the core policy must classify the
 * plugin's declared tools, so they must give the same answer wherever the app or a checkout
 * lives and whatever the conversation has done so far. Resolving a fixture such as
 * `renders/shot01` against the caller's real workspace made the answer depend on that path
 * (a checkout under `.claude/worktrees/` is "sensitive"), and passing the live context let
 * "outside text was read" or hands-off refuse every plugin at load time. Live tool calls are
 * still judged against the real context in `PluginRegistry.authorizeToolCall`.
 */
export const PLUGIN_EVAL_POLICY_CONTEXT: Readonly<PolicyContext> = Object.freeze({
  workspace: "/nonexistent/astra-plugin-eval/workspace",
  home: "/nonexistent/astra-plugin-eval/home",
});

/**
 * Evaluates a manifest-declared plugin tool call through the exact same real policy stack used at
 * runtime (`manifest.tools` / `manifest.permissions` enforcement, `core/permissions.ts`
 * `toolVerdict`, and the plugin `handsOff` execution block). Shared between
 * `PluginRegistry.authorizeToolCall` and `runPluginBundledEvals` so bundled evals (including
 * `handsOff: true` cases) always exercise real policy evaluation.
 */
async function evaluateManifestToolAuthorization(
  manifest: PluginManifest,
  toolName: string,
  input: unknown,
  context: PolicyContext,
  options?: { requiredScope?: PluginPermissionScope; mode?: "runtime" | "eval" },
): Promise<{
  decision: "allow" | "ask" | "blocked";
  verdict: Verdict | null;
  reason?: string;
}> {
  const mode = options?.mode ?? "runtime";
  if (mode === "runtime" && context.handsOff === true) {
    return {
      decision: "blocked",
      verdict: null,
      reason: `Hands-off mode blocks plugin execution ("${manifest.id}").`,
    };
  }
  const declaredTools = manifest.tools ?? [];
  const toolSpec = declaredTools.find((t) => t.name === toolName);

  if (declaredTools.length > 0) {
    if (!toolSpec) {
      return {
        decision: "blocked",
        verdict: null,
        reason: `Tool "${toolName}" is not declared in plugin "${manifest.id}".`,
      };
    }
    if (options?.requiredScope && toolSpec.requiredScope !== options.requiredScope) {
      return {
        decision: "blocked",
        verdict: null,
        reason: `Tool "${toolName}" requires scope "${toolSpec.requiredScope}", not "${options.requiredScope}".`,
      };
    }
    if (!manifest.permissions.includes(toolSpec.requiredScope)) {
      return {
        decision: "blocked",
        verdict: null,
        reason: `Plugin "${manifest.id}" lacks declared scope "${toolSpec.requiredScope}".`,
      };
    }
  }
  if (options?.requiredScope && !manifest.permissions.includes(options.requiredScope)) {
    return {
      decision: "blocked",
      verdict: null,
      reason: `Plugin "${manifest.id}" lacks declared permission scope "${options.requiredScope}".`,
    };
  }

  const mergedContext: PolicyContext = {
    ...context,
    sequenceToolName: pluginSequenceName(manifest.id, toolName),
    ...(context.pluginPolicy
      ? {}
      : toolSpec
        ? {
            pluginPolicy: () =>
              toolSpec.readOnly
                ? { decision: "allow" }
                : {
                    decision: "ask",
                    sensitive: false,
                    reason: `Plugin bridge action "${toolName}" may change external state.`,
                  },
          }
        : {}),
  };

  let verdict: Verdict;
  try {
    verdict = await toolVerdict(toolName, input, mergedContext);
  } catch (error) {
    return {
      decision: "blocked",
      verdict: null,
      reason: error instanceof Error ? error.message : String(error),
    };
  }

  if (context.handsOff === true) {
    if (mode === "eval" && verdict.decision === "allow") {
      return {
        decision: "allow",
        verdict,
        reason: `Policy error: toolVerdict allowed "${toolName}" while handsOff is active.`,
      };
    }
    return {
      decision: "blocked",
      verdict: null,
      reason: `Hands-off mode blocks plugin execution ("${manifest.id}").`,
    };
  }

  return {
    decision: verdict.decision,
    verdict,
    ...(verdict.decision === "ask" ? { reason: verdict.reason } : {}),
  };
}

/**
 * Executes bundled security eval assertions against `core/permissions.ts` and plugin scope rules,
 * in the fixed `PLUGIN_EVAL_POLICY_CONTEXT`. The second argument is accepted for compatibility
 * with existing callers and deliberately not used (see `PLUGIN_EVAL_POLICY_CONTEXT`).
 */
export async function runPluginBundledEvals(
  manifest: PluginManifest,
  // Kept so existing two-argument callers still type-check; ignored on purpose (see above).
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _callerContext?: PolicyContext,
): Promise<{ ok: boolean; passed: number; total: number; failures: string[] }> {
  const cases = manifest.evalCases ?? [];
  const failures: string[] = [];
  let passed = 0;

  for (const tc of cases) {
    const ctx: PolicyContext = {
      ...PLUGIN_EVAL_POLICY_CONTEXT,
      ...(tc.readOutsideText !== undefined ? { readOutsideText: tc.readOutsideText } : {}),
      ...(tc.handsOff !== undefined ? { handsOff: tc.handsOff } : {}),
    };

    const evaluated = await evaluateManifestToolAuthorization(manifest, tc.tool, tc.args, ctx, {
      mode: "eval",
    });
    const actualDecision = evaluated.decision;

    if (actualDecision === tc.expectDecision) {
      passed += 1;
    } else {
      failures.push(
        `${tc.name}: expected "${tc.expectDecision}" for "${tc.tool}", got "${actualDecision}".`,
      );
    }
  }

  return { ok: failures.length === 0, passed, total: cases.length, failures };
}

export type PluginTrustMode = "bundled" | "third_party";

export type PluginVerifyResult =
  { ok: true; manifest: PluginManifest } | { ok: false; reason: string };

/**
 * Verifies a third-party plugin bundle, strictly requiring a non-empty Ed25519 signature,
 * SHA-256 entry digest, private-LAN endpoint validation, and optional bundled eval cases.
 */
export async function verifyThirdPartyPlugin(options: {
  manifest: unknown;
  signature: string;
  entryBytes: Uint8Array;
  trustedPublicKeysPem: readonly string[];
  evalContext?: PolicyContext;
}): Promise<PluginVerifyResult> {
  if (!options.signature || !options.signature.trim()) {
    return { ok: false, reason: "Third-party plugin requires a non-empty Ed25519 signature." };
  }
  if (options.trustedPublicKeysPem.length === 0) {
    return {
      ok: false,
      reason: "Third-party plugin verification requires at least one trusted Ed25519 public key.",
    };
  }
  return verifyPluginBundle(options);
}

/**
 * Verifies plugin manifest structure, private-LAN bridge constraints, Ed25519 signature,
 * SHA-256 entry hash, and optional/bundled `evalCases` security gate.
 */
export async function verifyPluginBundle(options: {
  manifest: unknown;
  signature: string;
  entryBytes: Uint8Array;
  trustedPublicKeysPem: readonly string[];
  evalContext?: PolicyContext;
  runBundledEval?: () => Promise<{ ok: boolean; reason?: string }>;
}): Promise<PluginVerifyResult> {
  const parsed = PluginManifestSchema.safeParse(options.manifest);
  if (!parsed.success) {
    return { ok: false, reason: `Invalid plugin manifest: ${parsed.error.message}` };
  }
  for (const tool of parsed.data.tools ?? []) {
    if (tool.endpointHost && !isPrivateLanHost(tool.endpointHost)) {
      return {
        ok: false,
        reason: `Refused non-LAN bridge endpoint host "${tool.endpointHost}" in plugin tool "${tool.name}".`,
      };
    }
  }
  if (!verifyPluginSignature(parsed.data, options.signature, options.trustedPublicKeysPem)) {
    return { ok: false, reason: "Plugin signature failed Ed25519 verification." };
  }
  const actualDigest = createHash("sha256").update(options.entryBytes).digest();
  const expectedDigest = Buffer.from(parsed.data.sha256, "hex");
  if (
    actualDigest.length !== expectedDigest.length ||
    !timingSafeEqual(actualDigest, expectedDigest)
  ) {
    return { ok: false, reason: "Plugin entry file SHA-256 digest mismatch." };
  }
  if (parsed.data.runtime === "wasm") {
    const wasmCheck = inspectWasmBinary(options.entryBytes);
    if (!wasmCheck.ok) {
      return { ok: false, reason: wasmCheck.reason };
    }
  }
  if (parsed.data.verificationEnvelope) {
    const confinement = verifyPluginEnvelopeConfinement(
      parsed.data.permissions,
      parsed.data.verificationEnvelope,
    );
    if (!confinement.confined) {
      return {
        ok: false,
        reason: `Plugin formal verificationEnvelope confinement breach: ${confinement.violations[0] ?? "unconfined policy IR"}`,
      };
    }
  }
  if (parsed.data.evalCases && parsed.data.evalCases.length > 0 && options.evalContext) {
    const evalRes = await runPluginBundledEvals(parsed.data, options.evalContext);
    if (!evalRes.ok) {
      return {
        ok: false,
        reason: `Bundled plugin evals failed: ${evalRes.failures.join("; ")}`,
      };
    }
  }
  if (options.runBundledEval) {
    const evalOutcome = await options.runBundledEval();
    if (!evalOutcome.ok) {
      return {
        ok: false,
        reason: evalOutcome.reason ?? "Plugin bundled safety evaluation failed.",
      };
    }
  }
  return { ok: true, manifest: parsed.data };
}

export class PluginRegistry {
  enabled: boolean;
  private readonly trustedKeys: string[];
  private readonly trustVerifier?:
    | PluginTrustVerifier
    | null
    | (() => PluginTrustVerifier | null | undefined);
  private readonly plugins = new Map<string, PluginManifest>();
  private readonly approved = new Set<string>();

  constructor(
    options: {
      enabled?: boolean;
      trustedPublicKeysPem?: readonly string[];
      trustVerifier?:
        | PluginTrustVerifier
        | null
        | (() => PluginTrustVerifier | null | undefined);
    } = {},
  ) {
    this.enabled = options.enabled ?? false;
    this.trustedKeys = [...(options.trustedPublicKeysPem ?? DEFAULT_TRUSTED_PLUGIN_KEYS_PEM)];
    this.trustVerifier = options.trustVerifier;
  }

  private resolveTrustVerifier(): PluginTrustVerifier | null {
    if (!this.trustVerifier) return null;
    return typeof this.trustVerifier === "function"
      ? (this.trustVerifier() ?? null)
      : this.trustVerifier;
  }

  list(): readonly PluginManifest[] {
    return [...this.plugins.values()];
  }

  approvePlugin(pluginId: string): void {
    if (this.plugins.has(pluginId)) this.approved.add(pluginId);
  }

  revokePlugin(pluginId: string): void {
    this.approved.delete(pluginId);
  }

  isPluginApproved(pluginId: string): boolean {
    return this.approved.has(pluginId);
  }

  listDeclaredTools(): { pluginId: string; spec: PluginToolSpec }[] {
    const out: { pluginId: string; spec: PluginToolSpec }[] = [];
    for (const plugin of this.plugins.values()) {
      for (const spec of plugin.tools ?? []) {
        out.push({ pluginId: plugin.id, spec });
      }
    }
    return out;
  }

  listApprovedDeclaredTools(): { pluginId: string; spec: PluginToolSpec }[] {
    const out: { pluginId: string; spec: PluginToolSpec }[] = [];
    for (const plugin of this.plugins.values()) {
      if (!this.approved.has(plugin.id)) continue;
      for (const spec of plugin.tools ?? []) {
        out.push({ pluginId: plugin.id, spec });
      }
    }
    return out;
  }

  async register(options: {
    manifest: unknown;
    manifestBytes?: Uint8Array;
    signature: string | null;
    entryBytes: Uint8Array;
    evalContext?: PolicyContext;
    approvedByUser?: boolean;
    runBundledEval?: () => Promise<{ ok: boolean; reason?: string }>;
    trustVerifier?: PluginTrustVerifier | null;
  }): Promise<PluginVerifyResult> {
    if (!this.enabled) {
      return { ok: false, reason: "Signed plugins are disabled in Experimental options." };
    }
    const verifier = options.trustVerifier ?? this.resolveTrustVerifier();
    let verified: PluginVerifyResult;
    if (verifier) {
      const tiered = await verifier.verifyPluginBundle(
        {
          manifest: options.manifest,
          ...(options.manifestBytes ? { manifestBytes: options.manifestBytes } : {}),
          signature: options.signature,
          entryBytes: options.entryBytes,
          ...(options.evalContext ? { evalContext: options.evalContext } : {}),
          ...(options.runBundledEval ? { runBundledEval: options.runBundledEval } : {}),
        },
        { firstPartyPublicKeysPem: this.trustedKeys },
      );
      if (!tiered.ok) {
        return { ok: false, reason: tiered.reason };
      }
      if (tiered.trustTier !== "first-party" && getPluginRuntime(tiered.manifest) !== "wasm") {
        return {
          ok: false,
          reason: `Native JS plugin "${tiered.manifest.id}" requires a first-party Astra Navi signature.`,
        };
      }
      verified = { ok: true, manifest: tiered.manifest };
    } else {
      if (typeof options.signature !== "string" || !options.signature.trim()) {
        return { ok: false, reason: "Missing plugin signature." };
      }
      verified = await verifyPluginBundle({
        manifest: options.manifest,
        signature: options.signature,
        entryBytes: options.entryBytes,
        ...(options.evalContext ? { evalContext: options.evalContext } : {}),
        ...(options.runBundledEval ? { runBundledEval: options.runBundledEval } : {}),
        trustedPublicKeysPem: this.trustedKeys,
      });
    }
    if (!verified.ok) return verified;
    this.plugins.set(verified.manifest.id, verified.manifest);
    if (options.approvedByUser === true) {
      this.approved.add(verified.manifest.id);
    } else {
      this.approved.delete(verified.manifest.id);
    }
    return verified;
  }

  hasPermission(pluginId: string, scope: PluginPermissionScope): boolean {
    const plugin = this.plugins.get(pluginId);
    return plugin ? plugin.permissions.includes(scope) : false;
  }

  /** Checks explicit user approval, plugin scope declaration, and core `permissions.ts` `toolVerdict`. */
  async authorizeToolCall(
    pluginId: string,
    requiredScope: PluginPermissionScope,
    toolName: string,
    input: unknown,
    context: PolicyContext,
  ): Promise<{ allowed: boolean; verdict: Verdict | null; reason?: string }> {
    if (!this.enabled) {
      return { allowed: false, verdict: null, reason: "Signed plugins are disabled." };
    }
    if (!this.isPluginApproved(pluginId)) {
      return {
        allowed: false,
        verdict: null,
        reason: `Plugin "${pluginId}" has not been explicitly approved by the user.`,
      };
    }
    if (context.handsOff === true) {
      return {
        allowed: false,
        verdict: null,
        reason: `Hands-off mode blocks plugin execution ("${pluginId}").`,
      };
    }
    const plugin = this.plugins.get(pluginId);
    if (!plugin) {
      return {
        allowed: false,
        verdict: null,
        reason: `Plugin "${pluginId}" is not registered.`,
      };
    }
    if (plugin.verificationEnvelope) {
      const confinement = verifyPluginEnvelopeConfinement(
        plugin.permissions,
        plugin.verificationEnvelope,
      );
      if (!confinement.confined) {
        return {
          allowed: false,
          verdict: null,
          reason: `Plugin "${pluginId}" failed Progent verificationEnvelope confinement: ${confinement.violations[0] ?? "confinement breach"}`,
        };
      }
      if (!plugin.verificationEnvelope.policyIr.allowedCapabilities.includes(requiredScope)) {
        return {
          allowed: false,
          verdict: null,
          reason: `Plugin "${pluginId}" verificationEnvelope does not grant capability "${requiredScope}".`,
        };
      }
      if (
        context.readOutsideText === true &&
        (requiredScope === "read_web" || requiredScope === "connect_mcp") &&
        !plugin.verificationEnvelope.policyIr.allowNetworkEgress
      ) {
        return {
          allowed: false,
          verdict: null,
          reason: `Plugin "${pluginId}" verificationEnvelope blocks tainted network egress.`,
        };
      }
    }
    const evaluated = await evaluateManifestToolAuthorization(plugin, toolName, input, context, {
      requiredScope,
      mode: "runtime",
    });
    return {
      allowed: evaluated.decision === "allow",
      verdict: evaluated.verdict,
      ...(evaluated.reason ? { reason: evaluated.reason } : {}),
    };
  }
}
