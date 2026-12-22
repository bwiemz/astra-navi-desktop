import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import { promisify } from "node:util";
import { isMissingError, readRegularFileBytes, sha256Buffer } from "./sanitization.ts";
import type { ExternalProbeResult, ExternalStateProbe } from "./types.ts";

const execFileAsync = promisify(execFile);

/**
 * Built-in probe: checks whether a target file exists and optionally matches an expected
 * SHA-256 hash or expected content/marker string.
 */
export const fileStateProbe: ExternalStateProbe = async (ctx): Promise<ExternalProbeResult> => {
  const target =
    ctx.probeSpec?.target ??
    (typeof ctx.probeSpec?.params?.["path"] === "string"
      ? ctx.probeSpec.params["path"]
      : undefined) ??
    ctx.target;
  if (!target) {
    return {
      verdict: "indeterminate",
      reason: "File state probe has no target path to inspect.",
    };
  }
  const read = await readRegularFileBytes(target);
  if (read.exists === "error") {
    return {
      verdict: "indeterminate",
      reason: `Could not inspect file "${target}": ${read.reason}`,
    };
  }
  if (!read.exists) {
    return {
      verdict: "not_applied",
      reason: `Target file "${target}" does not exist.`,
    };
  }
  const actualSha256 = sha256Buffer(read.bytes);
  const expectedSha256 =
    typeof ctx.probeSpec?.params?.["expectedSha256"] === "string"
      ? ctx.probeSpec.params["expectedSha256"].toLowerCase()
      : undefined;
  if (expectedSha256) {
    if (actualSha256 === expectedSha256) {
      return {
        verdict: "already_applied",
        reason: `Target file "${target}" matches expected SHA-256 (${actualSha256.slice(0, 12)}…).`,
        receipt: { path: target, sha256: actualSha256, size: read.bytes.length },
        output: `Verified file "${target}" (sha256=${actualSha256}).`,
      };
    }
    return {
      verdict: "indeterminate",
      reason: `Target file "${target}" exists with a different SHA-256 (${actualSha256.slice(0, 12)}… != ${expectedSha256.slice(0, 12)}…).`,
    };
  }

  const expectedContains =
    typeof ctx.probeSpec?.params?.["expectedContains"] === "string"
      ? ctx.probeSpec.params["expectedContains"]
      : undefined;
  if (expectedContains !== undefined) {
    const text = read.bytes.toString("utf8");
    if (text.includes(expectedContains)) {
      return {
        verdict: "already_applied",
        reason: `Target file "${target}" contains expected marker.`,
        receipt: { path: target, sha256: actualSha256, matchedMarker: expectedContains },
        output: `Verified marker in "${target}".`,
      };
    }
    return {
      verdict: "not_applied",
      reason: `Target file "${target}" does not contain expected marker.`,
    };
  }

  return {
    verdict: "already_applied",
    reason: `Target file "${target}" already exists (${read.bytes.length} bytes).`,
    receipt: { path: target, sha256: actualSha256, size: read.bytes.length },
    output: `Verified file "${target}" exists.`,
  };
};

/**
 * Built-in probe: checks an append-only receipt ledger / sent-receipt store file (JSONL, plain
 * line-per-receipt, or JSON array/object) for the step/job's `idempotencyKey` (or explicit receiptId).
 */
export const receiptStoreProbe: ExternalStateProbe = async (ctx): Promise<ExternalProbeResult> => {
  const ledgerPath =
    ctx.probeSpec?.target ??
    (typeof ctx.probeSpec?.params?.["ledgerPath"] === "string"
      ? ctx.probeSpec.params["ledgerPath"]
      : typeof ctx.probeSpec?.params?.["path"] === "string"
        ? ctx.probeSpec.params["path"]
        : undefined) ??
    ctx.target;
  if (!ledgerPath) {
    return {
      verdict: "indeterminate",
      reason: "Receipt store probe has no ledger path to inspect.",
    };
  }
  const needle =
    typeof ctx.probeSpec?.params?.["receiptId"] === "string" && ctx.probeSpec.params["receiptId"].trim()
      ? ctx.probeSpec.params["receiptId"].trim()
      : ctx.idempotencyKey;

  const read = await readRegularFileBytes(ledgerPath);
  if (read.exists === "error") {
    return {
      verdict: "indeterminate",
      reason: `Could not read receipt store "${ledgerPath}": ${read.reason}`,
    };
  }
  if (!read.exists) {
    return {
      verdict: "not_applied",
      reason: `Receipt store "${ledgerPath}" does not exist yet.`,
    };
  }

  const text = read.bytes.toString("utf8");
  const isFailedReceiptRecord = (rec: Record<string, unknown>): boolean => {
    if (rec["ok"] === false) return true;
    const status = typeof rec["status"] === "string" ? rec["status"].trim().toLowerCase() : "";
    return status === "failed" || status === "error" || status === "cancelled" || status === "rejected";
  };

  // First check whether the whole file is a single JSON document (object or array).
  // If it parses as JSON, NEVER fall through to substring matching.
  try {
    const whole = JSON.parse(text) as unknown;
    if (Array.isArray(whole)) {
      const match = whole.find((item) => {
        if (typeof item === "string") return item === needle;
        if (typeof item === "object" && item !== null && !Array.isArray(item)) {
          const rec = item as Record<string, unknown>;
          return (
            (rec["idempotencyKey"] === needle ||
              rec["receiptId"] === needle ||
              rec["id"] === needle) &&
            !isFailedReceiptRecord(rec)
          );
        }
        return false;
      });
      if (match !== undefined) {
        return {
          verdict: "already_applied",
          reason: `Found matching receipt "${needle}" in JSON receipt store "${ledgerPath}".`,
          receipt: match,
          output: typeof match === "string" ? match : JSON.stringify(match),
        };
      }
      return {
        verdict: "not_applied",
        reason: `Receipt "${needle}" not found as a succeeded entry in JSON receipt store "${ledgerPath}".`,
      };
    }
    if (typeof whole === "object" && whole !== null) {
      const wholeRec = whole as Record<string, unknown>;
      if (
        (wholeRec["idempotencyKey"] === needle ||
          wholeRec["receiptId"] === needle ||
          wholeRec["id"] === needle) &&
        !isFailedReceiptRecord(wholeRec)
      ) {
        return {
          verdict: "already_applied",
          reason: `Found matching receipt "${needle}" in JSON receipt store "${ledgerPath}".`,
          receipt: wholeRec,
          output: typeof wholeRec["output"] === "string" ? wholeRec["output"] : JSON.stringify(wholeRec),
        };
      }
      if (Object.hasOwn(wholeRec, needle)) {
        const match = wholeRec[needle];
        const failed =
          typeof match === "object" &&
          match !== null &&
          !Array.isArray(match) &&
          isFailedReceiptRecord(match as Record<string, unknown>);
        if (!failed && match !== false && match !== null && match !== undefined) {
          return {
            verdict: "already_applied",
            reason: `Found matching receipt key "${needle}" in JSON receipt store "${ledgerPath}".`,
            receipt: match,
            output: typeof match === "string" ? match : JSON.stringify(match),
          };
        }
      }
      return {
        verdict: "not_applied",
        reason: `Receipt "${needle}" not found as a succeeded entry in JSON receipt store "${ledgerPath}".`,
      };
    }
  } catch {
    // Not a single JSON document; fall through to line-by-line NDJSON / plain-text scan.
  }

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        if (
          (rec["idempotencyKey"] === needle ||
            rec["receiptId"] === needle ||
            rec["id"] === needle) &&
          !isFailedReceiptRecord(rec)
        ) {
          return {
            verdict: "already_applied",
            reason: `Found matching receipt "${needle}" in receipt store "${ledgerPath}".`,
            receipt: rec,
            output: typeof rec["output"] === "string" ? rec["output"] : line,
          };
        }
      }
      // Valid JSON line that did not match or was marked failed: NEVER fall through to substring match.
    } catch {
      // Non-JSON plain-text ledger line ONLY
      if (line.includes(needle)) {
        return {
          verdict: "already_applied",
          reason: `Found matching receipt entry "${needle}" in ledger "${ledgerPath}".`,
          receipt: { ledgerPath, entry: line, idempotencyKey: needle },
          output: line,
        };
      }
    }
  }

  return {
    verdict: "not_applied",
    reason: `Receipt "${needle}" not found in "${ledgerPath}" (${lines.length} entries scanned).`,
  };
};

/**
 * Built-in probe: verifies whether a build artifact exists and meets optional size/hash/freshness
 * constraints (never blind-retries if an artifact was already produced after step start).
 */
export const buildArtifactProbe: ExternalStateProbe = async (ctx): Promise<ExternalProbeResult> => {
  const artifactPath =
    ctx.probeSpec?.target ??
    (typeof ctx.probeSpec?.params?.["artifactPath"] === "string"
      ? ctx.probeSpec.params["artifactPath"]
      : undefined) ??
    ctx.target;
  if (!artifactPath) {
    return {
      verdict: "indeterminate",
      reason: "Build artifact probe has no artifactPath to inspect.",
    };
  }
  try {
    const info = await lstat(artifactPath);
    if (info.isSymbolicLink() || !info.isFile()) {
      return {
        verdict: "indeterminate",
        reason: `Build artifact "${artifactPath}" is not a regular file.`,
      };
    }
    const minBytes =
      typeof ctx.probeSpec?.params?.["minBytes"] === "number"
        ? ctx.probeSpec.params["minBytes"]
        : 1;
    if (info.size < minBytes) {
      return {
        verdict: "not_applied",
        reason: `Build artifact "${artifactPath}" is smaller than expected (${info.size} < ${minBytes} bytes).`,
      };
    }
    if (ctx.startedAt) {
      const startedMs = Date.parse(ctx.startedAt);
      if (Number.isFinite(startedMs) && info.mtimeMs + 1000 < startedMs) {
        return {
          verdict: "not_applied",
          reason: `Build artifact "${artifactPath}" predates the interrupted step.`,
        };
      }
    }
    const read = await readRegularFileBytes(artifactPath);
    if (read.exists !== true) {
      return {
        verdict: read.exists === false ? "not_applied" : "indeterminate",
        reason:
          read.exists === false
            ? `Build artifact "${artifactPath}" disappeared during inspection.`
            : `Could not read build artifact "${artifactPath}": ${read.reason}`,
      };
    }
    const sha256 = sha256Buffer(read.bytes);
    const expectedSha256 =
      typeof ctx.probeSpec?.params?.["expectedSha256"] === "string"
        ? ctx.probeSpec.params["expectedSha256"].toLowerCase()
        : undefined;
    if (expectedSha256 && sha256 !== expectedSha256) {
      return {
        verdict: "indeterminate",
        reason: `Build artifact "${artifactPath}" SHA-256 mismatch.`,
      };
    }
    return {
      verdict: "already_applied",
      reason: `Build artifact "${artifactPath}" already produced (${info.size} bytes).`,
      receipt: { path: artifactPath, size: info.size, sha256, mtimeMs: info.mtimeMs },
      output: `Verified build artifact "${artifactPath}" (${info.size} bytes).`,
    };
  } catch (error) {
    if (isMissingError(error)) {
      return {
        verdict: "not_applied",
        reason: `Build artifact "${artifactPath}" does not exist.`,
      };
    }
    return {
      verdict: "indeterminate",
      reason: `Could not inspect build artifact "${artifactPath}": ${error instanceof Error ? error.message : String(error)}`,
    };
  }
};

/**
 * Built-in probe: inspects git status / commit log in a repo to check whether a commit or tag
 * with an expected message/ref/idempotency marker was already applied before crash.
 */
export const gitStatusProbe: ExternalStateProbe = async (ctx): Promise<ExternalProbeResult> => {
  const repoDir =
    ctx.probeSpec?.target ??
    (typeof ctx.probeSpec?.params?.["cwd"] === "string" ? ctx.probeSpec.params["cwd"] : undefined) ??
    ctx.target;
  if (!repoDir) {
    return {
      verdict: "indeterminate",
      reason: "Git status probe has no repository path to inspect.",
    };
  }
  const expectedRef =
    typeof ctx.probeSpec?.params?.["expectedRef"] === "string"
      ? ctx.probeSpec.params["expectedRef"]
      : undefined;
  const expectedMessage =
    typeof ctx.probeSpec?.params?.["expectedMessage"] === "string"
      ? ctx.probeSpec.params["expectedMessage"]
      : undefined;

  try {
    if (expectedRef) {
      if (expectedRef.startsWith("-")) {
        return {
          verdict: "indeterminate",
          reason: `Invalid git ref "${expectedRef}": leading "-" is rejected.`,
        };
      }
      try {
        const { stdout } = await execFileAsync(
          "git",
          ["rev-parse", "--verify", "--end-of-options", expectedRef],
          {
            cwd: repoDir,
            timeout: 5000,
          },
        );
        const sha = stdout.trim();
        if (sha) {
          return {
            verdict: "already_applied",
            reason: `Git ref "${expectedRef}" already exists at ${sha.slice(0, 12)}.`,
            receipt: { cwd: repoDir, ref: expectedRef, sha },
            output: `Verified git ref ${expectedRef} (${sha}).`,
          };
        }
      } catch {
        return {
          verdict: "not_applied",
          reason: `Git ref "${expectedRef}" does not exist in "${repoDir}".`,
        };
      }
    }

    if (expectedMessage) {
      const { stdout } = await execFileAsync("git", ["log", "-n", "20", "--format=%H %s"], {
        cwd: repoDir,
        timeout: 5000,
      });
      const hit = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.includes(expectedMessage));
      if (hit) {
        const [sha] = hit.split(" ");
        return {
          verdict: "already_applied",
          reason: `Git commit matching "${expectedMessage}" already exists (${sha?.slice(0, 12)}).`,
          receipt: { cwd: repoDir, sha, commitLine: hit },
          output: hit,
        };
      }
      return {
        verdict: "not_applied",
        reason: `No recent git commit matching "${expectedMessage}" found in "${repoDir}".`,
      };
    }

    return {
      verdict: "indeterminate",
      reason: `Git status probe for "${repoDir}" requires expectedRef or expectedMessage to decide safely.`,
    };
  } catch (error) {
    return {
      verdict: "indeterminate",
      reason: `Git status probe failed for "${repoDir}": ${error instanceof Error ? error.message : String(error)}`,
    };
  }
};

export const BUILTIN_EXTERNAL_PROBES: Readonly<Record<string, ExternalStateProbe>> = Object.freeze({
  file_exists: fileStateProbe,
  file_sha256: fileStateProbe,
  receipt_store: receiptStoreProbe,
  ledger_line: receiptStoreProbe,
  build_artifact: buildArtifactProbe,
  git_status: gitStatusProbe,
});
