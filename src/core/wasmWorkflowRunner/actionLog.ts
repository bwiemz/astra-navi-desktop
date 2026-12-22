import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { canonicalizeJsonUtf8 } from "../wasmRegistry.ts";
import { SHA256_HEX_RE, WASM_WORKFLOW_LOG_GENESIS_HASH } from "./constants.ts";
import type {
  VerifyWorkflowActionLogResult,
  WorkflowActionLog,
  WorkflowActionLogEntry,
} from "./types.ts";

/**
 * Tamper-evident HMAC-SHA256 chained `WorkflowActionLog` helpers.
 */

export function computeJsonSha256Hex(value: unknown): string {
  return createHash("sha256").update(canonicalizeJsonUtf8(value)).digest("hex").toLowerCase();
}

/**
 * Computes the per-entry chained HMAC-SHA256 digest:
 * `hmac(key, prevHash || stepIndex || pluginId || action || inputSha256 || outputSha256 || status || timestampMs)`
 * using unambiguous NUL (`\0`) field separation so fields can never collide.
 */
export function computeWorkflowActionEntryHmac(
  hmacKey: Uint8Array,
  fields: Pick<
    WorkflowActionLogEntry,
    | "prevHash"
    | "stepIndex"
    | "pluginId"
    | "action"
    | "inputSha256"
    | "outputSha256"
    | "status"
    | "timestampMs"
  >,
): string {
  const preimage = [
    fields.prevHash,
    String(fields.stepIndex),
    fields.pluginId,
    fields.action,
    fields.inputSha256,
    fields.outputSha256,
    fields.status,
    String(fields.timestampMs),
  ].join("\0");
  return createHmac("sha256", hmacKey).update(preimage, "utf8").digest("hex").toLowerCase();
}

function timingSafeHexEqual(aHex: string, bHex: string): boolean {
  const a = aHex.trim().toLowerCase();
  const b = bHex.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(a) || !SHA256_HEX_RE.test(b)) return false;
  const aBuf = Buffer.from(a, "hex");
  const bBuf = Buffer.from(b, "hex");
  return aBuf.length === 32 && bBuf.length === 32 && timingSafeEqual(aBuf, bBuf);
}

/**
 * Verifies a tamper-evident HMAC-chained `WorkflowActionLog` against its 256-bit ephemeral
 * `hmacKey`. Detects ANY field tampering, entry reordering, entry deletion (head or interior),
 * entry injection, wrong key, or broken chain linkage.
 */
export function verifyWorkflowActionLog(
  log: WorkflowActionLog,
  hmacKey: Uint8Array,
): VerifyWorkflowActionLogResult {
  if (!(hmacKey instanceof Uint8Array) || hmacKey.byteLength !== 32) {
    return {
      valid: false,
      brokenAtIndex: 0,
      reason: "Invalid HMAC key: expected a 32-byte (256-bit) key.",
    };
  }
  if (!log || !Array.isArray(log.entries)) {
    return {
      valid: false,
      brokenAtIndex: 0,
      reason: "Malformed WorkflowActionLog structure.",
    };
  }
  if (log.genesisHash !== WASM_WORKFLOW_LOG_GENESIS_HASH) {
    return {
      valid: false,
      brokenAtIndex: 0,
      reason: "WorkflowActionLog genesisHash does not match canonical 64-zero genesis hash.",
    };
  }

  let expectedPrevHash = log.genesisHash;
  for (let i = 0; i < log.entries.length; i += 1) {
    const entry = log.entries[i];
    if (!entry || typeof entry !== "object") {
      return { valid: false, brokenAtIndex: i, reason: `Log entry[${i}] is missing or malformed.` };
    }
    if (entry.stepIndex !== i) {
      return {
        valid: false,
        brokenAtIndex: i,
        reason: `Log entry[${i}] has non-sequential stepIndex ${entry.stepIndex} (expected ${i}).`,
      };
    }
    if (!SHA256_HEX_RE.test(entry.inputSha256) || !SHA256_HEX_RE.test(entry.outputSha256)) {
      return {
        valid: false,
        brokenAtIndex: i,
        reason: `Log entry[${i}] has malformed inputSha256 or outputSha256.`,
      };
    }
    if (!Number.isSafeInteger(entry.timestampMs) || entry.timestampMs < 0) {
      return {
        valid: false,
        brokenAtIndex: i,
        reason: `Log entry[${i}] has invalid timestampMs.`,
      };
    }
    if (!timingSafeHexEqual(entry.prevHash, expectedPrevHash)) {
      return {
        valid: false,
        brokenAtIndex: i,
        reason: `Log entry[${i}] prevHash link mismatch (possible deletion, reordering, or injection).`,
      };
    }
    const expectedHmac = computeWorkflowActionEntryHmac(hmacKey, entry);
    if (!timingSafeHexEqual(entry.hmac, expectedHmac)) {
      return {
        valid: false,
        brokenAtIndex: i,
        reason: `Log entry[${i}] HMAC-SHA256 verification failed (tampered entry or wrong key).`,
      };
    }
    expectedPrevHash = entry.hmac;
  }

  return { valid: true };
}
