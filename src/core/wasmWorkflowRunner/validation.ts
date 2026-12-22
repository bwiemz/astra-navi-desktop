import { z } from "zod";
import {
  FORBIDDEN_BINDING_PATH_SEGMENTS,
  FORBIDDEN_HANDLE_KEYS,
  RAW_DIR_FLAG_RE,
  SAFE_ACTION_RE,
  SAFE_ID_RE,
  SAFE_PLUGIN_ID_RE,
  SHA256_HEX_RE,
  WASM_WORKFLOW_DEFAULT_FUEL_BUDGET,
  WASM_WORKFLOW_DEFAULT_TIMEOUT_MS,
  WASM_WORKFLOW_MAX_BINDING_JSON_BYTES,
  WASM_WORKFLOW_MAX_CONCURRENT_STEPS,
  WASM_WORKFLOW_MAX_FUEL_BUDGET,
  WASM_WORKFLOW_MAX_JSON_DEPTH,
  WASM_WORKFLOW_MAX_STEPS,
  WASM_WORKFLOW_MAX_TIMEOUT_MS,
  WASM_WORKFLOW_STEP_CAPABILITIES,
} from "./constants.ts";
import type {
  ValidatedWorkflowPlan,
  WasmWorkflowDefinition,
  WasmWorkflowReasonCode,
  WasmWorkflowStepSpec,
} from "./types.ts";

/**
 * Safe typed JSON payload validation, binding-expression parsing, DAG cycle detection,
 * and abort reason normalization for `wasmWorkflowRunner`.
 */

function validatePlainJsonValue(
  value: unknown,
  depth: number,
  seen: Set<unknown>,
): { ok: true } | { ok: false; code: WasmWorkflowReasonCode; reason: string } {
  if (depth > WASM_WORKFLOW_MAX_JSON_DEPTH) {
    return {
      ok: false,
      code: "BINDING_DEPTH_EXCEEDED",
      reason: `JSON binding exceeded maximum nesting depth (${WASM_WORKFLOW_MAX_JSON_DEPTH}).`,
    };
  }
  if (value === null || typeof value === "boolean") return { ok: true };
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return {
        ok: false,
        code: "INVALID_WORKFLOW",
        reason: "JSON bindings must not contain NaN or Infinity.",
      };
    }
    return { ok: true };
  }
  if (typeof value === "string") {
    if (RAW_DIR_FLAG_RE.test(value)) {
      return {
        ok: false,
        code: "RAW_HOST_HANDLE_FORBIDDEN",
        reason: "Refused raw --dir preopen flag inside workflow JSON payload.",
      };
    }
    return { ok: true };
  }
  if (typeof value !== "object") {
    return {
      ok: false,
      code: "RAW_HOST_HANDLE_FORBIDDEN",
      reason: `Refused non-JSON value of type "${typeof value}" in workflow JSON binding.`,
    };
  }
  if (seen.has(value)) {
    return {
      ok: false,
      code: "INVALID_WORKFLOW",
      reason: "Circular reference detected in workflow JSON binding.",
    };
  }
  seen.add(value);

  if (Array.isArray(value)) {
    for (const item of value) {
      const check = validatePlainJsonValue(item, depth + 1, seen);
      if (!check.ok) return check;
    }
    seen.delete(value);
    return { ok: true };
  }

  // Strictly reject Buffer, Uint8Array, Streams, FileHandles, Dates, Maps, class instances.
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) {
    return {
      ok: false,
      code: "RAW_HOST_HANDLE_FORBIDDEN",
      reason: "Refused non-plain object / host handle instance in workflow JSON binding.",
    };
  }

  for (const [key, entryVal] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_HANDLE_KEYS.has(key)) {
      return {
        ok: false,
        code: "RAW_HOST_HANDLE_FORBIDDEN",
        reason: `Refused forbidden host-handle or preopen key "${key}" in workflow JSON binding.`,
      };
    }
    if (entryVal === undefined) continue;
    const check = validatePlainJsonValue(entryVal, depth + 1, seen);
    if (!check.ok) return check;
  }

  seen.delete(value);
  return { ok: true };
}

export function validateJsonBindingObject(
  obj: unknown,
  maxBytes: number,
  label: string,
): { ok: true; value: Record<string, unknown>; byteLength: number } | { ok: false; code: WasmWorkflowReasonCode; reason: string } {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return {
      ok: false,
      code: "RAW_HOST_HANDLE_FORBIDDEN",
      reason: `${label} must be a plain JSON object.`,
    };
  }
  const shapeCheck = validatePlainJsonValue(obj, 0, new Set());
  if (!shapeCheck.ok) return shapeCheck;
  const serialized = JSON.stringify(obj);
  const byteLength = Buffer.byteLength(serialized, "utf8");
  if (byteLength > maxBytes) {
    return {
      ok: false,
      code: "BINDING_SIZE_EXCEEDED",
      reason: `${label} serialized size (${byteLength} bytes) exceeds cap (${maxBytes} bytes).`,
    };
  }
  // Deep-clone via JSON parse so steps never share mutable object references.
  return {
    ok: true,
    value: JSON.parse(serialized) as Record<string, unknown>,
    byteLength,
  };
}

export function extractPathValue(root: Record<string, unknown>, segments: readonly string[]): unknown {
  let cursor: unknown = root;
  for (const seg of segments) {
    if (FORBIDDEN_BINDING_PATH_SEGMENTS.has(seg)) {
      return undefined;
    }
    if (!cursor || typeof cursor !== "object" || Array.isArray(cursor)) {
      return undefined;
    }
    if (!Object.prototype.hasOwnProperty.call(cursor, seg)) {
      return undefined;
    }
    cursor = (cursor as Record<string, unknown>)[seg];
  }
  return cursor;
}

export function parseBindingExpression(expr: string):
  | { kind: "input"; segments: string[] }
  | { kind: "step"; stepId: string; segments: string[] }
  | null {
  const trimmed = expr.trim();
  if (trimmed === "$input") return { kind: "input", segments: [] };
  if (trimmed.startsWith("$input.")) {
    const segments = trimmed.slice("$input.".length).split(".");
    if (segments.some((s) => !s || FORBIDDEN_BINDING_PATH_SEGMENTS.has(s))) return null;
    return { kind: "input", segments };
  }
  if (trimmed.startsWith("$steps.")) {
    const parts = trimmed.slice("$steps.".length).split(".");
    const stepId = parts[0] ?? "";
    if (!SAFE_ID_RE.test(stepId)) return null;
    const segments = parts.slice(1);
    if (segments.some((s) => !s || FORBIDDEN_BINDING_PATH_SEGMENTS.has(s))) return null;
    return { kind: "step", stepId, segments };
  }
  return null;
}

// ---------- Workflow Definition Validation & DAG Cycle Detection ----------

const StepSpecSchema = z.object({
  id: z.string().regex(SAFE_ID_RE, "Invalid step id"),
  pluginId: z.string().regex(SAFE_PLUGIN_ID_RE, "Invalid step pluginId"),
  pluginVersion: z.string().min(1).max(64).optional(),
  publisherFingerprintSha256: z.string().regex(SHA256_HEX_RE).optional(),
  action: z.string().regex(SAFE_ACTION_RE, "Invalid step action"),
  dependsOn: z.array(z.string().regex(SAFE_ID_RE)).max(WASM_WORKFLOW_MAX_STEPS).optional(),
  capabilities: z.array(z.enum(WASM_WORKFLOW_STEP_CAPABILITIES)).min(1).max(5),
  input: z.record(z.string(), z.unknown()).optional(),
  inputBindings: z.record(z.string(), z.string().min(1).max(256)).optional(),
  maxFuel: z.number().int().positive().max(WASM_WORKFLOW_MAX_FUEL_BUDGET).optional(),
  timeoutMs: z.number().int().positive().max(WASM_WORKFLOW_MAX_TIMEOUT_MS).optional(),
  capabilityDiffApproved: z.boolean().optional(),
});

export function validateWasmWorkflowDefinition(
  definition: WasmWorkflowDefinition,
):
  | { ok: true; plan: ValidatedWorkflowPlan }
  | { ok: false; code: WasmWorkflowReasonCode; reason: string } {
  if (!definition || typeof definition !== "object") {
    return { ok: false, code: "INVALID_WORKFLOW", reason: "Workflow definition must be an object." };
  }
  if (typeof definition.id !== "string" || !SAFE_ID_RE.test(definition.id)) {
    return { ok: false, code: "INVALID_WORKFLOW", reason: "Workflow id is missing or invalid." };
  }
  if (!Array.isArray(definition.steps) || definition.steps.length === 0) {
    return {
      ok: false,
      code: "INVALID_WORKFLOW",
      reason: "Workflow must declare at least 1 step.",
    };
  }
  if (definition.steps.length > WASM_WORKFLOW_MAX_STEPS) {
    return {
      ok: false,
      code: "MAX_STEPS_EXCEEDED",
      reason: `Workflow declares ${definition.steps.length} steps (maximum allowed is ${WASM_WORKFLOW_MAX_STEPS}).`,
    };
  }

  const rawConcurrency = definition.maxConcurrentSteps ?? WASM_WORKFLOW_MAX_CONCURRENT_STEPS;
  if (
    !Number.isInteger(rawConcurrency) ||
    rawConcurrency < 1 ||
    rawConcurrency > WASM_WORKFLOW_MAX_CONCURRENT_STEPS
  ) {
    return {
      ok: false,
      code: "MAX_CONCURRENCY_EXCEEDED",
      reason: `maxConcurrentSteps (${rawConcurrency}) must be an integer between 1 and ${WASM_WORKFLOW_MAX_CONCURRENT_STEPS}.`,
    };
  }

  const totalTimeoutMs = Math.min(
    WASM_WORKFLOW_MAX_TIMEOUT_MS,
    Math.max(50, Math.round(definition.totalTimeoutMs ?? WASM_WORKFLOW_DEFAULT_TIMEOUT_MS)),
  );
  const totalFuelBudget = Math.min(
    WASM_WORKFLOW_MAX_FUEL_BUDGET,
    Math.max(1_000, Math.round(definition.totalFuelBudget ?? WASM_WORKFLOW_DEFAULT_FUEL_BUDGET)),
  );
  const maxBindingBytes = Math.min(
    WASM_WORKFLOW_MAX_BINDING_JSON_BYTES,
    Math.max(256, Math.round(definition.maxBindingBytes ?? WASM_WORKFLOW_MAX_BINDING_JSON_BYTES)),
  );

  const hasExplicitDeps = definition.steps.some(
    (s) => Array.isArray(s.dependsOn) && s.dependsOn.length > 0,
  );
  const mode: "sequential" | "dag" = definition.mode ?? (hasExplicitDeps ? "dag" : "sequential");

  const stepById = new Map<string, WasmWorkflowStepSpec>();
  for (const step of definition.steps) {
    // Hard-reject raw `--dir` preopens on step specs.
    if (
      step.preopens !== undefined ||
      step.dirPreopens !== undefined ||
      (Array.isArray(step.wasiArgs) &&
        step.wasiArgs.some((arg: unknown) => typeof arg === "string" && RAW_DIR_FLAG_RE.test(arg)))
    ) {
      return {
        ok: false,
        code: "RAW_HOST_HANDLE_FORBIDDEN",
        reason: `Step "${step.id}" declares forbidden raw --dir preopens.`,
      };
    }

    const parsed = StepSpecSchema.safeParse(step);
    if (!parsed.success) {
      return {
        ok: false,
        code: "INVALID_WORKFLOW",
        reason: `Step "${step.id}" failed validation: ${parsed.error.issues
          .map((i) => `${i.path.join(".") || "step"}: ${i.message}`)
          .join("; ")}`,
      };
    }
    if (stepById.has(step.id)) {
      return {
        ok: false,
        code: "INVALID_WORKFLOW",
        reason: `Duplicate step id "${step.id}" in workflow "${definition.id}".`,
      };
    }
    if (step.input !== undefined) {
      const inputCheck = validateJsonBindingObject(step.input, maxBindingBytes, `Step "${step.id}" input`);
      if (!inputCheck.ok) return inputCheck;
    }
    stepById.set(step.id, step);
  }

  // Build effective dependency edges.
  const effectiveDeps = new Map<string, string[]>();
  for (let i = 0; i < definition.steps.length; i += 1) {
    const step = definition.steps[i];
    if (!step) continue;
    if (mode === "sequential") {
      const prevStep = i > 0 ? definition.steps[i - 1] : undefined;
      const deps = new Set<string>(step.dependsOn ?? []);
      if (prevStep) deps.add(prevStep.id);
      effectiveDeps.set(step.id, [...deps]);
    } else {
      effectiveDeps.set(step.id, [...new Set<string>(step.dependsOn ?? [])]);
    }
  }

  // Verify every dependency exists.
  for (const [stepId, deps] of effectiveDeps) {
    for (const dep of deps) {
      if (!stepById.has(dep)) {
        return {
          ok: false,
          code: "INVALID_WORKFLOW",
          reason: `Step "${stepId}" depends on unknown step "${dep}".`,
        };
      }
      if (dep === stepId) {
        return {
          ok: false,
          code: "DAG_CYCLE_DETECTED",
          reason: `Step "${stepId}" cannot depend on itself.`,
        };
      }
    }
  }

  // Kahn's topological sort to detect cycles and compute transitive ancestors.
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const step of definition.steps) {
    inDegree.set(step.id, effectiveDeps.get(step.id)?.length ?? 0);
    dependents.set(step.id, []);
  }
  for (const [stepId, deps] of effectiveDeps) {
    for (const dep of deps) {
      dependents.get(dep)?.push(stepId);
    }
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) queue.push(id);
  }
  const topoOrder: string[] = [];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur) break;
    topoOrder.push(cur);
    for (const next of dependents.get(cur) ?? []) {
      const rem = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, rem);
      if (rem === 0) queue.push(next);
    }
  }
  if (topoOrder.length !== definition.steps.length) {
    return {
      ok: false,
      code: "DAG_CYCLE_DETECTED",
      reason: `Workflow "${definition.id}" contains a circular dependency cycle.`,
    };
  }

  const ancestors = new Map<string, Set<string>>();
  for (const id of topoOrder) {
    const anc = new Set<string>();
    for (const dep of effectiveDeps.get(id) ?? []) {
      anc.add(dep);
      for (const grand of ancestors.get(dep) ?? []) {
        anc.add(grand);
      }
    }
    ancestors.set(id, anc);
  }

  // Validate all `inputBindings` expressions reference strictly declared ancestors.
  for (const step of definition.steps) {
    if (!step.inputBindings) continue;
    const stepAncestors = ancestors.get(step.id) ?? new Set<string>();
    for (const [destKey, expr] of Object.entries(step.inputBindings)) {
      if (FORBIDDEN_HANDLE_KEYS.has(destKey)) {
        return {
          ok: false,
          code: "RAW_HOST_HANDLE_FORBIDDEN",
          reason: `Step "${step.id}" inputBinding uses forbidden key "${destKey}".`,
        };
      }
      if (typeof expr !== "string") {
        return {
          ok: false,
          code: "INVALID_BINDING_REFERENCE",
          reason: `Step "${step.id}" has non-string binding expression for "${destKey}".`,
        };
      }
      const parsed = parseBindingExpression(expr);
      if (!parsed) {
        return {
          ok: false,
          code: "INVALID_BINDING_REFERENCE",
          reason: `Step "${step.id}" has malformed binding expression "${expr}".`,
        };
      }
      if (parsed.kind === "step" && !stepAncestors.has(parsed.stepId)) {
        return {
          ok: false,
          code: "INVALID_BINDING_REFERENCE",
          reason: `Step "${step.id}" binds from "$steps.${parsed.stepId}" which is not an upstream dependency.`,
        };
      }
    }
  }

  return {
    ok: true,
    plan: {
      id: definition.id,
      mode,
      steps: definition.steps,
      stepById,
      effectiveDeps,
      ancestors,
      maxConcurrentSteps: mode === "sequential" ? 1 : rawConcurrency,
      totalTimeoutMs,
      totalFuelBudget,
      maxBindingBytes,
    },
  };
}

export function normalizeAbortReasonCode(reason: string): WasmWorkflowReasonCode {
  const lower = reason.trim().toLowerCase();
  if (lower.includes("handsoff") || lower.includes("hands-off") || lower.includes("hands_off")) {
    return "ABORTED_HANDS_OFF";
  }
  if (lower.includes("revok") || lower.includes("revoc") || lower.includes("crl")) {
    return "ABORTED_REVOCATION";
  }
  if (lower.includes("gamemode") || lower.includes("game-mode") || lower.includes("game_mode")) {
    return "ABORTED_GAME_MODE";
  }
  if (lower.includes("signal")) {
    return "ABORTED_SIGNAL";
  }
  return "ABORTED_MANUAL";
}
