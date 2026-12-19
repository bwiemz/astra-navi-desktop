import { createHash } from "node:crypto";
import { detectMemoryPoisoning, MemoryContractError } from "../memory.ts";
import { withoutSecrets } from "../secrets.ts";
import { hasUnseen } from "../unseen.ts";
import {
  compileSafeRegex,
  FORBIDDEN_PARAM_NAMES,
  type WorkflowSpec,
  type WorkflowStep,
} from "../workflowRecorder.ts";
import { WorkflowSigningKeyUnreadableError } from "./types.ts";

export function formatSegmentedSha256(hex64: string): string {
  return `sha256:${hex64.slice(0, 16)}-${hex64.slice(16, 32)}-${hex64.slice(32, 48)}-${hex64.slice(48, 64)}`;
}

export function normalizeDigestHex(digest: string): string {
  if (digest.startsWith("sha256:")) {
    return digest.slice("sha256:".length).replace(/-/g, "");
  }
  return digest;
}

export const FORBIDDEN_SECRET_KEYS = new Set([
  "token",
  "apikey",
  "api_key",
  "password",
  "passwd",
  "secret",
  "credentials",
  "authorization",
  "privatekey",
  "private_key",
  "access_token",
  "refresh_token",
]);

export function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonValue);
  if (typeof value === "object" && value !== null) {
    const rec = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(rec).sort((a, b) => a.localeCompare(b))) {
      const entry = rec[key];
      if (entry !== undefined) sorted[key] = sortJsonValue(entry);
    }
    return sorted;
  }
  return value;
}

export function canonicalBytes(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(sortJsonValue(value)), "utf8");
}

export function sha256Hex(value: unknown): string {
  return createHash("sha256").update(canonicalBytes(value)).digest("hex");
}

export function scrubValueForExport(value: unknown, keyName?: string): unknown {
  if (typeof value === "string") {
    if (keyName === "digest" && /^[0-9a-f]{64}$/.test(value)) {
      return formatSegmentedSha256(value);
    }
    if (value.startsWith("data:image/")) {
      return "[redacted-image]";
    }
    return withoutSecrets(value);
  }
  if (Array.isArray(value)) return value.map((item) => scrubValueForExport(item));
  if (typeof value === "object" && value !== null) {
    const rec = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      if (FORBIDDEN_SECRET_KEYS.has(k.toLowerCase())) continue;
      if (v !== undefined) out[k] = scrubValueForExport(v, k);
    }
    return out;
  }
  return value;
}

export function assertNoForbiddenKeys(value: unknown, path = "bundle"): void {
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertNoForbiddenKeys(item, `${path}[${idx}]`));
    return;
  }
  if (typeof value === "object" && value !== null) {
    const rec = value as Record<string, unknown>;
    for (const k of Object.getOwnPropertyNames(rec)) {
      if (FORBIDDEN_PARAM_NAMES.has(k)) {
        throw new MemoryContractError(
          "POISON_PAYLOAD_BLOCKED",
          `Imported workflow ${path} contains forbidden prototype key "${k}".`,
        );
      }
      assertNoForbiddenKeys(rec[k], `${path}.${k}`);
    }
  }
}

export function restoreImportedDigests(value: unknown, path = "workflow"): unknown {
  if (Array.isArray(value)) {
    return value.map((item, idx) => restoreImportedDigests(item, `${path}[${idx}]`));
  }
  if (typeof value === "object" && value !== null) {
    const rec = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.getOwnPropertyNames(rec)) {
      if (FORBIDDEN_PARAM_NAMES.has(k)) {
        throw new MemoryContractError(
          "POISON_PAYLOAD_BLOCKED",
          `Imported workflow ${path} contains forbidden prototype key "${k}".`,
        );
      }
      const v = rec[k];
      if (
        k === "digest" &&
        typeof v === "string" &&
        /^sha256:[0-9a-f]{16}-[0-9a-f]{16}-[0-9a-f]{16}-[0-9a-f]{16}$/.test(v)
      ) {
        out[k] = normalizeDigestHex(v);
      } else {
        out[k] = restoreImportedDigests(v, `${path}.${k}`);
      }
    }
    return out;
  }
  return value;
}

export function assertBundleClean(value: unknown, path = "workflow", keyName?: string): void {
  if (typeof value === "string") {
    if (
      keyName === "digest" &&
      (/^[0-9a-f]{64}$/.test(value) ||
        /^sha256:[0-9a-f]{16}-[0-9a-f]{16}-[0-9a-f]{16}-[0-9a-f]{16}$/.test(value))
    ) {
      return;
    }
    if (hasUnseen(value)) {
      throw new MemoryContractError(
        "POISON_PAYLOAD_BLOCKED",
        `Imported workflow ${path} contains invisible control characters.`,
      );
    }
    if (withoutSecrets(value) !== value) {
      throw new MemoryContractError(
        "POISON_PAYLOAD_BLOCKED",
        `Imported workflow ${path} contains embedded secrets or credentials.`,
      );
    }
    const poison = detectMemoryPoisoning(value);
    if (poison.poisoned) {
      throw new MemoryContractError(
        "POISON_PAYLOAD_BLOCKED",
        `Imported workflow ${path} failed poison screening (${poison.category}): ${poison.reasons[0] ?? "blocked"}`,
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertBundleClean(item, `${path}[${idx}]`));
    return;
  }
  if (typeof value === "object" && value !== null) {
    const rec = value as Record<string, unknown>;
    for (const k of Object.getOwnPropertyNames(rec)) {
      if (FORBIDDEN_PARAM_NAMES.has(k)) {
        throw new MemoryContractError(
          "POISON_PAYLOAD_BLOCKED",
          `Imported workflow ${path} contains forbidden prototype key "${k}".`,
        );
      }
      if (FORBIDDEN_SECRET_KEYS.has(k.toLowerCase())) {
        throw new MemoryContractError(
          "POISON_PAYLOAD_BLOCKED",
          `Imported workflow contains forbidden secret field "${k}".`,
        );
      }
      assertBundleClean(rec[k], `${path}.${k}`, k);
    }
  }
}

export function substituteTemplateString(
  raw: string,
  stepId: string,
  params: Readonly<Record<string, unknown>>,
): string {
  return raw.replace(/\{\{([a-zA-Z_][a-zA-Z0-9_]*)\}\}/g, (_m, name: string) => {
    if (FORBIDDEN_PARAM_NAMES.has(name)) {
      throw new Error(`Forbidden workflow parameter name "${name}".`);
    }
    const val = Object.hasOwn(params, name) ? params[name] : undefined;
    if (val === undefined || val === null) {
      throw new Error(`Missing workflow parameter "${name}" for step "${stepId}".`);
    }
    return String(val);
  });
}

export function validateAndSubstituteArgs(
  step: WorkflowStep,
  params: Readonly<Record<string, unknown>>,
): Record<string, string | number | boolean> {
  const rendered: Record<string, string | number | boolean> = {};
  for (const [key, raw] of Object.entries(step.args)) {
    if (FORBIDDEN_PARAM_NAMES.has(key)) {
      throw new Error(`Forbidden step argument key "${key}".`);
    }
    if (typeof raw !== "string") {
      rendered[key] = raw;
      continue;
    }
    rendered[key] = substituteTemplateString(raw, step.id, params);
  }
  return rendered;
}

export function validateWorkflowPatterns(spec: WorkflowSpec): void {
  for (const step of spec.steps) {
    if (step.expectedOutputPattern) {
      compileSafeRegex(step.expectedOutputPattern, `step "${step.id}" expectedOutputPattern`);
    }
  }
  for (const rev of spec.revisions) {
    for (const step of rev.steps) {
      if (step.expectedOutputPattern) {
        compileSafeRegex(
          step.expectedOutputPattern,
          `revision ${rev.version} step "${step.id}" expectedOutputPattern`,
        );
      }
    }
  }
  for (const param of spec.params) {
    if (param.pattern) {
      compileSafeRegex(param.pattern, `parameter "${param.name}"`);
    }
  }
  const schemaProps = (spec.paramsSchema as { properties?: Record<string, unknown> })?.properties;
  if (schemaProps && typeof schemaProps === "object" && !Array.isArray(schemaProps)) {
    for (const [k, rawProp] of Object.entries(schemaProps)) {
      if (typeof rawProp === "object" && rawProp !== null) {
        const pattern = (rawProp as Record<string, unknown>)["pattern"];
        if (typeof pattern === "string") {
          compileSafeRegex(pattern, `paramsSchema.properties.${k}.pattern`);
        }
      }
    }
  }
}

export function validateWorkflowParams(
  workflow: WorkflowSpec,
  params: Readonly<Record<string, unknown>>,
): void {
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    throw new Error("Workflow parameters must be a plain object.");
  }
  for (const key of Object.keys(params)) {
    if (FORBIDDEN_PARAM_NAMES.has(key)) {
      throw new Error(`Forbidden workflow parameter name "${key}".`);
    }
  }
  for (const p of workflow.params) {
    if (FORBIDDEN_PARAM_NAMES.has(p.name)) {
      throw new Error(`Forbidden workflow parameter name "${p.name}".`);
    }
    const compiledParamRegex = p.pattern
      ? compileSafeRegex(p.pattern, `parameter "${p.name}"`)
      : null;
    const rawVal = Object.hasOwn(params, p.name) ? params[p.name] : undefined;
    const val = rawVal !== undefined ? rawVal : p.defaultValue;
    if (val === undefined) {
      if (p.required) throw new Error(`Missing required workflow parameter "${p.name}".`);
      continue;
    }
    if (p.type === "string") {
      if (typeof val !== "string") {
        throw new Error(`Workflow parameter "${p.name}" expected string.`);
      }
      if (hasUnseen(val)) {
        throw new Error(`Workflow parameter "${p.name}" contains invisible characters.`);
      }
      if (compiledParamRegex && !compiledParamRegex.test(val)) {
        throw new Error(`Workflow parameter "${p.name}" failed format validation.`);
      }
    } else if (p.type === "number") {
      if (typeof val !== "number" || !Number.isFinite(val)) {
        throw new Error(`Workflow parameter "${p.name}" expected finite number.`);
      }
    } else if (p.type === "boolean") {
      if (typeof val !== "boolean") {
        throw new Error(`Workflow parameter "${p.name}" expected boolean.`);
      }
    }
  }

  const schema = workflow.paramsSchema as {
    required?: unknown;
    properties?: Record<string, { type?: unknown; pattern?: unknown }>;
  };
  if (Array.isArray(schema?.required)) {
    for (const reqKey of schema.required) {
      if (typeof reqKey === "string") {
        if (FORBIDDEN_PARAM_NAMES.has(reqKey)) {
          throw new Error(`Forbidden workflow parameter name "${reqKey}".`);
        }
        if (!Object.hasOwn(params, reqKey) || params[reqKey] === undefined) {
          throw new Error(`Missing required workflow parameter "${reqKey}".`);
        }
      }
    }
  }
  if (schema?.properties && typeof schema.properties === "object") {
    for (const [k, prop] of Object.entries(schema.properties)) {
      if (FORBIDDEN_PARAM_NAMES.has(k)) {
        throw new Error(`Forbidden workflow parameter name "${k}".`);
      }
      const compiledSchemaRegex =
        typeof prop?.pattern === "string"
          ? compileSafeRegex(prop.pattern, `parameter "${k}"`)
          : null;
      const val = Object.hasOwn(params, k) ? params[k] : undefined;
      if (val === undefined) continue;
      if (prop?.type === "string" && typeof val !== "string") {
        throw new Error(`Workflow parameter "${k}" expected string.`);
      }
      if (prop?.type === "number" && (typeof val !== "number" || !Number.isFinite(val))) {
        throw new Error(`Workflow parameter "${k}" expected finite number.`);
      }
      if (prop?.type === "boolean" && typeof val !== "boolean") {
        throw new Error(`Workflow parameter "${k}" expected boolean.`);
      }
      if (typeof val === "string") {
        if (hasUnseen(val)) {
          throw new Error(`Workflow parameter "${k}" contains invisible characters.`);
        }
        if (compiledSchemaRegex && !compiledSchemaRegex.test(val)) {
          throw new Error(`Workflow parameter "${k}" failed format validation.`);
        }
      }
    }
  }
}

/**
 * A stored signing key pair, or null when there is no key file or it is empty (there is nothing
 * to lose). Text that is there but does not hold a key throws `WorkflowSigningKeyUnreadableError`
 * naming `fileName`: a new key is never made over it.
 */
export function parseSigningKeyPair(
  text: string | null,
  fileName: string,
): { publicKeyPem: string; privateKeyPem: string } | null {
  if (text === null || text === "") return null;
  let raw: { publicKeyPem?: unknown; privateKeyPem?: unknown } | null;
  try {
    raw = JSON.parse(text) as { publicKeyPem?: unknown; privateKeyPem?: unknown } | null;
  } catch (error) {
    throw new WorkflowSigningKeyUnreadableError(fileName, error);
  }
  if (typeof raw?.publicKeyPem === "string" && typeof raw.privateKeyPem === "string") {
    return { publicKeyPem: raw.publicKeyPem, privateKeyPem: raw.privateKeyPem };
  }
  throw new WorkflowSigningKeyUnreadableError(fileName);
}
