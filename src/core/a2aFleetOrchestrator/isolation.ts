import { sign as cryptoSign, verify as cryptoVerify } from "node:crypto";
import type { MissionDagTaintLabel } from "../../shared/v64A2aFleetIpc.ts";
import { containsCredentialOrSecret } from "../a2aAgentCard.ts";
import { canonicalJsonBytes } from "../pluginSdk.ts";
import { withoutSecrets } from "../secrets.ts";
import {
  FORBIDDEN_ISOLATION_KEYS,
  MAX_FLEET_ENVELOPE_SKEW_MS,
  MAX_FLEET_PAYLOAD_BYTES,
  normalizeKey,
} from "./constants.ts";
import type { FleetExecutionEnvelope, FleetPayloadSanitizeResult } from "./types.ts";

function inspectAndSanitizeValue(
  value: unknown,
  path: string,
  depth: number,
  canaries: readonly string[],
):
  | { ok: true; value: unknown }
  | { ok: false; code: "FORBIDDEN_KEY_BLOCKED" | "SECRET_CANARY_BLOCKED"; reason: string } {
  if (depth > 12) {
    return {
      ok: false,
      code: "FORBIDDEN_KEY_BLOCKED",
      reason: `Task payload exceeded maximum nesting depth at "${path}".`,
    };
  }
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return { ok: true, value };
  }
  if (typeof value === "string") {
    for (const canary of canaries) {
      if (canary && value.includes(canary)) {
        return {
          ok: false,
          code: "SECRET_CANARY_BLOCKED",
          reason: `Blocked outbound fleet payload containing protected vault/secret canary at "${path || "root"}".`,
        };
      }
    }
    if (containsCredentialOrSecret(value) || withoutSecrets(value) !== value) {
      return {
        ok: false,
        code: "SECRET_CANARY_BLOCKED",
        reason: `Blocked outbound fleet payload containing detected credential or secret at "${path || "root"}".`,
      };
    }
    return { ok: true, value };
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i += 1) {
      const res = inspectAndSanitizeValue(value[i], `${path}[${i}]`, depth + 1, canaries);
      if (!res.ok) return res;
      out.push(res.value);
    }
    return { ok: true, value: out };
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const norm = normalizeKey(k);
      const nextPath = path ? `${path}.${k}` : k;
      if (FORBIDDEN_ISOLATION_KEYS.has(norm)) {
        return {
          ok: false,
          code: "FORBIDDEN_KEY_BLOCKED",
          reason: `Blocked cross-node serialization of forbidden private/vault field "${nextPath}".`,
        };
      }
      for (const canary of canaries) {
        if (canary && k.includes(canary)) {
          return {
            ok: false,
            code: "SECRET_CANARY_BLOCKED",
            reason: `Blocked outbound fleet payload key containing protected secret canary.`,
          };
        }
      }
      const res = inspectAndSanitizeValue(v, nextPath, depth + 1, canaries);
      if (!res.ok) return res;
      out[k] = res.value;
    }
    return { ok: true, value: out };
  }
  return { ok: true, value: String(value) };
}

/**
 * Strictly declassifies and validates an outbound task-scoped payload before cross-node wire
 * serialization. Hard-blocks `owner_vault`, `private_memory`, `untrusted_external` taint labels,
 * raw conversation history keys, credentials, and explicit secret canaries.
 */
export function sanitizeFleetTaskPayloadImpl(
  payload: Readonly<Record<string, unknown>> | undefined,
  options: {
    readonly taintLabel?: MissionDagTaintLabel;
    readonly secretCanaries?: readonly string[];
    readonly maxPayloadBytes?: number;
  } = {},
): FleetPayloadSanitizeResult {
  if (options.taintLabel !== undefined && options.taintLabel !== "task_scoped_clean") {
    return {
      ok: false,
      code: "TAINTED_PAYLOAD_BLOCKED",
      reason: `Refused cross-node transmission of non-clean taint label "${String(options.taintLabel)}": only explicitly declassified "task_scoped_clean" payloads may leave the local host.`,
    };
  }
  const source = payload ?? {};
  const canaries = (options.secretCanaries ?? []).filter(
    (c) => typeof c === "string" && c.length >= 4,
  );
  const walked = inspectAndSanitizeValue(source, "", 0, canaries);
  if (!walked.ok) {
    return { ok: false, code: walked.code, reason: walked.reason };
  }
  const sanitized = walked.value as Record<string, unknown>;
  const serialized = JSON.stringify(sanitized);
  const maxBytes = options.maxPayloadBytes ?? MAX_FLEET_PAYLOAD_BYTES;
  if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
    return {
      ok: false,
      code: "PAYLOAD_TOO_LARGE",
      reason: `Task payload exceeds maximum size (${maxBytes} bytes).`,
    };
  }
  return {
    ok: true,
    sanitizedPayload: sanitized,
    reason: "Task-scoped payload passed fail-closed isolation checks.",
  };
}

function envelopeCanonicalBytes(env: Omit<FleetExecutionEnvelope, "signature">): Buffer {
  return canonicalJsonBytes({
    senderNodeId: env.senderNodeId,
    targetNodeId: env.targetNodeId,
    missionId: env.missionId,
    stepId: env.stepId,
    skill: env.skill,
    accessClass: env.accessClass,
    issuedAtMs: env.issuedAtMs,
    nonce: env.nonce,
    payload: env.payload,
    ...(env.ownerApprovalDigest ? { ownerApprovalDigest: env.ownerApprovalDigest } : {}),
    ...(env.approvalProofKind ? { approvalProofKind: env.approvalProofKind } : {}),
  });
}

export function signFleetExecutionEnvelope(
  unsigned: Omit<FleetExecutionEnvelope, "signature">,
  privateKeyPem: string,
): FleetExecutionEnvelope {
  const signature = cryptoSign(null, envelopeCanonicalBytes(unsigned), privateKeyPem).toString(
    "base64",
  );
  return { ...unsigned, signature };
}

export function verifyFleetExecutionEnvelope(
  envelope: FleetExecutionEnvelope,
  publicKeyPem: string,
  options: { readonly nowMs?: number; readonly seenNonces?: Set<string> } = {},
): { readonly ok: boolean; readonly reason: string } {
  const nowMs = options.nowMs ?? Date.now();
  if (Math.abs(nowMs - envelope.issuedAtMs) > MAX_FLEET_ENVELOPE_SKEW_MS) {
    return { ok: false, reason: "Execution envelope timestamp outside allowed 120s skew window." };
  }
  if (!envelope.nonce || envelope.nonce.length < 12 || envelope.nonce.length > 128) {
    return { ok: false, reason: "Execution envelope nonce is invalid." };
  }
  const nonceKey = `${envelope.senderNodeId}:${envelope.nonce}`;
  if (options.seenNonces?.has(nonceKey)) {
    return { ok: false, reason: "Replayed execution envelope nonce rejected." };
  }
  let sigBytes: Buffer;
  try {
    sigBytes = Buffer.from(envelope.signature, "base64");
  } catch {
    return { ok: false, reason: "Malformed execution envelope signature encoding." };
  }
  let valid: boolean;
  try {
    valid = cryptoVerify(null, envelopeCanonicalBytes(envelope), publicKeyPem, sigBytes);
  } catch {
    valid = false;
  }
  if (!valid) {
    return { ok: false, reason: "Execution envelope Ed25519 signature verification failed." };
  }
  options.seenNonces?.add(nonceKey);
  return { ok: true, reason: "Verified execution envelope." };
}
