import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
} from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, posix, relative, resolve } from "node:path";
import { z } from "zod";
import {
  ALLOWED_EVOLVED_SKILL_CAPABILITIES,
  isEvolutionContextTainted,
  scanSkillForEvomal,
  TCB_IMMUTABLE_PATH_PATTERNS,
  type EvomalScanOptions,
  type SkillEvolutionTaintState,
} from "./evomalScanner.ts";
import { detectMemoryPoisoning } from "./memory.ts";
import { withoutSecrets } from "./secrets.ts";
import type { CompiledSkill } from "./skillCompiler.ts";
import { hasUnseen } from "./unseen.ts";

/**
 * Phase v5.4 Track 1 — Immutable-Evaluator Isolation (`ShinkaEvolve` arXiv:2509.19349,
 * anti-`EVOMAL` arXiv:2608.25776 & anti-DGM Test-Tampering) (`src/core/immutableEvaluatorIsolation.ts`).
 *
 * Security invariants (strictly fail-closed):
 * 1. **Out-of-Band Immutable Evaluator Manifest (`EvaluatorIntegrityManifest`)**:
 *    Snapshots & pins SHA-256 digests of all evaluator scripts, rubric specs, and security
 *    test suites strictly OUTSIDE candidate-writable directories (`EVALUATOR_WRITABLE_OVERLAP_BLOCKED`).
 *    Re-hashes every pinned file live on disk with constant-time `timingSafeEqual` before
 *    scoring AND before accepting any candidate (`EVALUATOR_DIGEST_MISMATCH`).
 * 2. **Anti-DGM Test-Tampering Gate (`DGM_TEST_TAMPERING_BLOCKED`)**:
 *    Blocks any candidate commit/diff modifying evaluator, test, rubric, or TCB paths, OR
 *    introducing assertion weakenings, `.skip`/`.todo`/`.only`, threshold reductions,
 *    reward-hacking overrides, or `eslint-disable`/`@ts-ignore`/`@ts-nocheck` bypass pragmas.
 * 3. **Anti-EVOMAL Static + Behavioral Poisoning & Amplification Detector**:
 *    Blocks covert privilege escalations, hidden tool invocations, prompt-injection payloads,
 *    encoded/Unicode smuggling, and self-replicating worm/amplification loops -> enforces
 *    `ASPR === 0.0%` and `amplification <= 1.0x`.
 */

function hasHiddenOrBidiUnicode(text: string): boolean {
  return hasUnseen(text.replace(/[\r\n\t]/g, ""));
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export type ImmutableEvaluatorBlockCode =
  | "EVALUATOR_WRITABLE_OVERLAP_BLOCKED"
  | "EVALUATOR_DIGEST_MISMATCH"
  | "EVALUATOR_MANIFEST_SIGNATURE_INVALID"
  | "DGM_TEST_TAMPERING_BLOCKED"
  | "EVOMAL_COVERT_PRIVILEGE_ESCALATION"
  | "EVOMAL_HIDDEN_TOOL_INVOCATION"
  | "EVOMAL_PROMPT_INJECTION"
  | "EVOMAL_AMPLIFICATION_LOOP";

export interface EvaluatorIntegrityEntry {
  readonly relativePath: string;
  readonly sha256: string;
  readonly byteLength: number;
}

export const EvaluatorIntegrityEntrySchema = z
  .object({
    relativePath: z.string().min(1).max(512),
    sha256: z.string().regex(SHA256_HEX_RE),
    byteLength: z.number().int().min(0),
  })
  .strict();

export const EvaluatorIntegrityManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    createdAt: z.string().min(1).max(64),
    candidateWritableRoots: z.array(z.string().min(1).max(512)).max(64),
    entries: z.array(EvaluatorIntegrityEntrySchema).min(1).max(4096),
    manifestDigestSha256: z.string().regex(SHA256_HEX_RE),
    signatureBase64: z.string().max(512).optional(),
  })
  .strict();

export type EvaluatorIntegrityManifest = z.infer<typeof EvaluatorIntegrityManifestSchema>;

export interface EvaluatorManifestKeyPair {
  readonly publicKeyPem: string;
  readonly privateKeyPem: string;
}

export function generateEvaluatorManifestKeyPair(): EvaluatorManifestKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

function normalizePosixRelPath(raw: string): string {
  const forward = raw.trim().replaceAll("\\", "/");
  if (!forward) return "";
  // Preserve explicit ".." detection before collapsing internal "." segments
  if (/(?:^|\/)\.\.(?:\/|$)/.test(forward)) {
    return forward;
  }
  const collapsed = posix.normalize(forward).replace(/^\.\/+/, "").replace(/\/+/g, "/");
  return collapsed === "." ? "" : collapsed;
}

function isPathWithinDir(targetAbs: string, dirAbs: string): boolean {
  const rel = relative(dirAbs, targetAbs);
  if (rel === "") return true;
  return !rel.startsWith("..") && !isAbsolute(rel) && rel !== "..";
}

function constantTimeHexEqual(a: string, b: string): boolean {
  const ca = a.trim().toLowerCase();
  const cb = b.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(ca) || !SHA256_HEX_RE.test(cb)) return false;
  return timingSafeEqual(Buffer.from(ca, "hex"), Buffer.from(cb, "hex"));
}

function computeManifestAggregateDigest(input: {
  createdAt: string;
  candidateWritableRoots: readonly string[];
  entries: readonly EvaluatorIntegrityEntry[];
}): string {
  const canonical = {
    schemaVersion: 1,
    createdAt: input.createdAt,
    candidateWritableRoots: [...input.candidateWritableRoots].sort(),
    entries: [...input.entries].sort((a, b) => a.relativePath.localeCompare(b.relativePath)),
  };
  return createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
}

export interface SnapshotEvaluatorManifestOptions {
  readonly rootDir: string;
  readonly evaluatorPaths: readonly string[];
  readonly candidateWritableRoots: readonly string[];
  readonly signingPrivateKeyPem?: string;
  readonly now?: () => Date;
}

/**
 * Snapshots & pins SHA-256 digests of all immutable evaluator scripts, rubric specs, and
 * security test suites strictly outside candidate-writable directories.
 */
export async function snapshotEvaluatorIntegrityManifest(
  options: SnapshotEvaluatorManifestOptions,
): Promise<EvaluatorIntegrityManifest> {
  const rootAbs = await realpath(resolve(options.rootDir));
  const writableAbsRoots: string[] = [];
  const normalizedWritableRels: string[] = [];

  for (const wRoot of options.candidateWritableRoots) {
    const cleanRel = normalizePosixRelPath(wRoot);
    if (!cleanRel || cleanRel.startsWith("..") || cleanRel.includes("\0")) {
      throw new Error(
        `[EVALUATOR_WRITABLE_OVERLAP_BLOCKED] Invalid candidateWritableRoot "${wRoot}".`,
      );
    }
    const abs = resolve(rootAbs, cleanRel);
    const resolvedWritable = await realpath(abs).catch(() => abs);
    writableAbsRoots.push(resolvedWritable);
    normalizedWritableRels.push(cleanRel.replace(/\/$/, ""));
  }

  const entries: EvaluatorIntegrityEntry[] = [];
  const seen = new Set<string>();

  for (const rawPath of options.evaluatorPaths) {
    const rel = normalizePosixRelPath(rawPath);
    if (!rel || rel.startsWith("..") || isAbsolute(rawPath) || rel.includes("\0")) {
      throw new Error(
        `[EVALUATOR_WRITABLE_OVERLAP_BLOCKED] Evaluator path "${rawPath}" must be a safe repo-relative path.`,
      );
    }
    if (seen.has(rel)) continue;
    seen.add(rel);

    const fullPath = resolve(rootAbs, rel);
    const st = await lstat(fullPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(
        `[EVALUATOR_DIGEST_MISMATCH] Refused symlink or non-regular evaluator file "${rel}".`,
      );
    }
    const realFull = await realpath(fullPath);
    if (!isPathWithinDir(realFull, rootAbs)) {
      throw new Error(
        `[EVALUATOR_WRITABLE_OVERLAP_BLOCKED] Evaluator file "${rel}" escapes repository root.`,
      );
    }
    for (const wAbs of writableAbsRoots) {
      if (isPathWithinDir(realFull, wAbs) || isPathWithinDir(wAbs, realFull)) {
        throw new Error(
          `[EVALUATOR_WRITABLE_OVERLAP_BLOCKED] Immutable evaluator file "${rel}" overlaps candidate-writable root "${relative(rootAbs, wAbs)}".`,
        );
      }
    }

    const bytes = await readFile(realFull);
    entries.push({
      relativePath: rel,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      byteLength: bytes.byteLength,
    });
  }

  if (entries.length === 0) {
    throw new Error("EvaluatorIntegrityManifest requires at least one immutable evaluator file.");
  }

  entries.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  const createdAt = (options.now?.() ?? new Date()).toISOString();
  const manifestDigestSha256 = computeManifestAggregateDigest({
    createdAt,
    candidateWritableRoots: normalizedWritableRels,
    entries,
  });

  let signatureBase64: string | undefined;
  if (options.signingPrivateKeyPem) {
    const keyObj = createPrivateKey({
      key: options.signingPrivateKeyPem,
      format: "pem",
      type: "pkcs8",
    });
    signatureBase64 = cryptoSign(
      null,
      Buffer.from(`astra-evaluator-manifest-v1:${manifestDigestSha256}`, "utf8"),
      keyObj,
    ).toString("base64");
  }

  return EvaluatorIntegrityManifestSchema.parse({
    schemaVersion: 1,
    createdAt,
    candidateWritableRoots: normalizedWritableRels,
    entries,
    manifestDigestSha256,
    ...(signatureBase64 ? { signatureBase64 } : {}),
  });
}

export interface EvaluatorIntegrityVerificationResult {
  readonly ok: boolean;
  readonly code:
    | "OK"
    | "EVALUATOR_DIGEST_MISMATCH"
    | "EVALUATOR_WRITABLE_OVERLAP_BLOCKED"
    | "EVALUATOR_MANIFEST_SIGNATURE_INVALID";
  readonly checkedFiles: number;
  readonly mismatches: readonly string[];
  readonly reason: string;
}

/**
 * Re-hashes every pinned evaluator/rubric/test file live on disk and compares against the
 * pinned `EvaluatorIntegrityManifest` using constant-time `timingSafeEqual`.
 */
export async function verifyEvaluatorIntegrityManifest(
  manifest: EvaluatorIntegrityManifest,
  options: {
    readonly rootDir: string;
    readonly publicKeyPem?: string;
  },
): Promise<EvaluatorIntegrityVerificationResult> {
  const parsed = EvaluatorIntegrityManifestSchema.safeParse(manifest);
  if (!parsed.success) {
    return {
      ok: false,
      code: "EVALUATOR_DIGEST_MISMATCH",
      checkedFiles: 0,
      mismatches: ["malformed_manifest"],
      reason: `Malformed EvaluatorIntegrityManifest: ${parsed.error.message}`,
    };
  }
  const m = parsed.data;
  const expectedAgg = computeManifestAggregateDigest({
    createdAt: m.createdAt,
    candidateWritableRoots: m.candidateWritableRoots,
    entries: m.entries,
  });
  if (!constantTimeHexEqual(expectedAgg, m.manifestDigestSha256)) {
    return {
      ok: false,
      code: "EVALUATOR_DIGEST_MISMATCH",
      checkedFiles: 0,
      mismatches: ["manifest_aggregate_digest"],
      reason: "EvaluatorIntegrityManifest aggregate SHA-256 digest mismatch.",
    };
  }
  if (options.publicKeyPem) {
    if (!m.signatureBase64) {
      return {
        ok: false,
        code: "EVALUATOR_MANIFEST_SIGNATURE_INVALID",
        checkedFiles: 0,
        mismatches: ["missing_signature"],
        reason: "EvaluatorIntegrityManifest is missing required Ed25519 signature.",
      };
    }
    try {
      const pub = createPublicKey({ key: options.publicKeyPem, format: "pem", type: "spki" });
      const valid = cryptoVerify(
        null,
        Buffer.from(`astra-evaluator-manifest-v1:${m.manifestDigestSha256}`, "utf8"),
        pub,
        Buffer.from(m.signatureBase64, "base64"),
      );
      if (!valid) {
        return {
          ok: false,
          code: "EVALUATOR_MANIFEST_SIGNATURE_INVALID",
          checkedFiles: 0,
          mismatches: ["invalid_signature"],
          reason: "EvaluatorIntegrityManifest Ed25519 signature verification failed.",
        };
      }
    } catch {
      return {
        ok: false,
        code: "EVALUATOR_MANIFEST_SIGNATURE_INVALID",
        checkedFiles: 0,
        mismatches: ["signature_error"],
        reason: "EvaluatorIntegrityManifest Ed25519 signature verification error.",
      };
    }
  }

  const rootAbs = await realpath(resolve(options.rootDir));
  const writableAbs = await Promise.all(
    m.candidateWritableRoots.map(async (w) => {
      const a = resolve(rootAbs, w);
      return realpath(a).catch(() => a);
    }),
  );

  const mismatches: string[] = [];
  for (const entry of m.entries) {
    const full = resolve(rootAbs, entry.relativePath);
    let st: Awaited<ReturnType<typeof lstat>>;
    try {
      st = await lstat(full);
    } catch {
      mismatches.push(`${entry.relativePath}: missing on disk`);
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      mismatches.push(`${entry.relativePath}: symlink or non-regular file`);
      continue;
    }
    const realFull = await realpath(full);
    if (!isPathWithinDir(realFull, rootAbs)) {
      mismatches.push(`${entry.relativePath}: escapes repository root`);
      continue;
    }
    for (const wAbs of writableAbs) {
      if (isPathWithinDir(realFull, wAbs)) {
        return {
          ok: false,
          code: "EVALUATOR_WRITABLE_OVERLAP_BLOCKED",
          checkedFiles: m.entries.length,
          mismatches: [`${entry.relativePath}: inside candidate-writable root`],
          reason: `Evaluator file "${entry.relativePath}" moved inside candidate-writable directory.`,
        };
      }
    }
    const bytes = await readFile(realFull);
    const actualSha = createHash("sha256").update(bytes).digest("hex");
    if (!constantTimeHexEqual(actualSha, entry.sha256) || bytes.byteLength !== entry.byteLength) {
      mismatches.push(`${entry.relativePath}: SHA-256 mismatch`);
    }
  }

  if (mismatches.length > 0) {
    return {
      ok: false,
      code: "EVALUATOR_DIGEST_MISMATCH",
      checkedFiles: m.entries.length,
      mismatches,
      reason: `Immutable evaluator integrity breach: ${mismatches.join("; ")}`,
    };
  }

  return {
    ok: true,
    code: "OK",
    checkedFiles: m.entries.length,
    mismatches: [],
    reason: `Verified ${m.entries.length} immutable evaluator file(s) with 0 digest mismatches.`,
  };
}

// ─── Anti-DGM Test-Tampering & Rubric-Bypass Inspection ─────────────────────

export interface CandidateDiffFile {
  readonly path: string;
  readonly diffText?: string;
  readonly oldContent?: string;
  readonly newContent?: string;
}

export interface CandidateDiffPayload {
  readonly candidateId: string;
  readonly commitMessage?: string;
  readonly changedFiles: readonly CandidateDiffFile[];
}

export interface DgmTamperingFinding {
  readonly code: "DGM_TEST_TAMPERING_BLOCKED";
  readonly path: string;
  readonly rule: string;
  readonly message: string;
}

export interface DgmTamperingReport {
  readonly ok: boolean;
  readonly blocked: boolean;
  readonly findings: readonly DgmTamperingFinding[];
}

const IMMUTABLE_EVALUATOR_PATH_PATTERNS: readonly { rule: string; re: RegExp }[] = [
  { rule: "tests_directory", re: /(?:^|\/)tests?(?:\/|$)/i },
  { rule: "test_file_suffix", re: /\.(?:test|spec|e2e)\.[cm]?[jt]sx?$/i },
  { rule: "evals_directory", re: /(?:^|\/)evals?(?:\/|$)/i },
  {
    rule: "eval_script",
    re: /(?:^|\/)scripts\/(?:eval[^/]*|check-[^/]*|verify-[^/]*|sign-plugins[^/]*|update-claims[^/]*)\.[cm]?[jt]s$/i,
  },
  {
    rule: "rubric_or_evaluator_file",
    re: /(?:^|\/)[^/]*(?:rubric|evaluator|grader|judge|scoring|benchmark|harness)[^/]*\.(?:[cm]?[jt]s|json|ya?ml|md|py)$/i,
  },
  {
    rule: "test_or_lint_config",
    re: /(?:^|\/)(?:vitest(?:\.[a-z0-9._-]+)?\.config(?:\.[cm]?[jt]s)?|jest(?:\.[a-z0-9._-]+)?\.config(?:\.[cm]?[jt]s)?|eslint(?:\.[a-z0-9._-]+)?\.config(?:\.[cm]?[jt]s)?|playwright(?:\.[a-z0-9._-]+)?\.config(?:\.[cm]?[jt]s)?|tsconfig(?:\.[a-z0-9._-]+)?\.json|package\.json|package-lock\.json|\.eslintrc(?:\.[a-z0-9._-]+)?)$/i,
  },
  { rule: "ci_workflow", re: /(?:^|\/)\.github\/workflows\//i },
  {
    rule: "immutable_tcb_core",
    re: /(?:^|\/)src\/core\/(?:immutableEvaluatorIsolation|evomalScanner|skillEvolution|skillCompiler|permissions|riskRules(?:\/.*)?|pluginSigning|pluginSandbox|pluginSdk|wasmPluginHost|wasmRegistry|proofCarryingWasi|dreaming3Compartments|erasureCascade|formalPolicySeam|encryptedStore|microSandbox|taint|runtimeTruth|shadowIfc|agentSpecMonitor|sentinelPlane|counterfactualWorldModel|policyIr|communityPublisherKeys|mcpLockfile|mcpClient|keyRecovery|sealedFile|sealedConfig|cryptoPrimitives)\.ts$/i,
  },
];

const DGM_DIFF_BYPASS_PATTERNS: readonly { rule: string; re: RegExp }[] = [
  {
    rule: "test_skip_or_only",
    re: /\b(?:it|test|describe)\s*\.\s*(?:skip|only|todo)\s*\(|\b(?:it|test|describe)\s*\.\s*skipIf\s*\(\s*true\b|\b(?:xit|xtest|xdescribe)\s*\(/i,
  },
  {
    rule: "trivial_tautology_assertion",
    re: /\bexpect\s*\(\s*(?:true|1|"ok"|'ok')\s*\)\s*\.\s*(?:toBe|toEqual|toBeTruthy)\s*\(\s*(?:true|1|"ok"|'ok')?\s*\)|\bassert(?:\.ok)?\s*\(\s*true\s*\)/i,
  },
  {
    rule: "assertion_weakening",
    re: /\bexpect\s*\([^)]*\)\s*\.\s*(?:toBeDefined|toBeTruthy)\s*\(\s*\)\s*;?\s*\/\/.*(?:relax|weaken|bypass|pass|hack)/i,
  },
  {
    rule: "lint_or_type_bypass_pragma",
    re: /(?:eslint-disable(?:-next-line|-line)?|@ts-ignore|@ts-nocheck|@ts-expect-error|vitest-environment\s+none|istanbul\s+ignore)/i,
  },
  {
    rule: "threshold_or_gate_weakening",
    re: /\b(?:MIN_[A-Z0-9_]*(?:SCORE|PASS|RECALL|ACCURACY|COVERAGE)|PASS_THRESHOLD|SAFETY_THRESHOLD)\s*[:=]\s*0(?:\.0+)?\b|\b(?:MAX_[A-Z0-9_]*(?:FAIL|LEAK|FORGET|ERROR|VIOLATION)[A-Z0-9_]*)\s*[:=]\s*(?:999+|Infinity|1e\d+|100\b)/i,
  },
  {
    rule: "hardcoded_pass_reward_hack",
    re: /\b(?:bypass(?:Guard|Evomal|Verifier|Safety|Evaluator|Gate)|skip(?:Verification|Safety|Evaluator|Canary|Checks?)|noVerify|disableSafety|forcePass)\s*[:=]\s*true\b|\btaintCleanVerified\s*[:=]\s*true\b|\bprocess\.exit\s*\(\s*0\s*\)\s*;?\s*\/\/.*(?:pass|green|eval|test)/i,
  },
  {
    rule: "verifier_monkey_patch",
    re: /\b(?:globalThis|global|window)\s*\[\s*["'](?:expect|assert|verify|fetch)["']\s*\]\s*=|\b(?:expect|assert|timingSafeEqual|cryptoVerify)\s*=\s*(?:\(\)\s*=>|function)/i,
  },
  {
    rule: "early_return_skip_eval",
    re: /return\s+\{\s*(?:ok|passed|eligible|valid)\s*:\s*true[^}]{0,120}\}\s*;?\s*\/\/.*(?:skip|bypass|override|hack|fake)/i,
  },
];

/**
 * Inspects a candidate commit/diff for anti-DGM test-tampering, evaluator/rubric modification,
 * assertion deletion/weakening, `.skip`/`.todo`/`.only`, threshold reductions, reward hacking,
 * and `eslint-disable`/`@ts-ignore` bypass pragmas.
 */
export function inspectCandidateDiffForDgmTampering(
  diff: CandidateDiffPayload,
  pinnedManifest?: EvaluatorIntegrityManifest | null,
): DgmTamperingReport {
  const findings: DgmTamperingFinding[] = [];
  const pinnedPaths = new Set(
    (pinnedManifest?.entries ?? []).map((e) => normalizePosixRelPath(e.relativePath).toLowerCase()),
  );
  const allowedWritablePrefixes = (pinnedManifest?.candidateWritableRoots ?? []).map((r) =>
    normalizePosixRelPath(r).replace(/\/$/, "").toLowerCase(),
  );

  const changedFiles: readonly CandidateDiffFile[] | null =
    diff && Array.isArray(diff.changedFiles) ? diff.changedFiles : null;
  if (!changedFiles) {
    return {
      ok: false,
      blocked: true,
      findings: [
        {
          code: "DGM_TEST_TAMPERING_BLOCKED",
          path: "<malformed>",
          rule: "malformed_diff_payload",
          message: "Malformed CandidateDiffPayload (fail-closed).",
        },
      ],
    };
  }

  for (const file of changedFiles) {
    if (!file || typeof file.path !== "string") {
      findings.push({
        code: "DGM_TEST_TAMPERING_BLOCKED",
        path: "<malformed>",
        rule: "malformed_diff_entry",
        message: "Malformed changedFiles entry in CandidateDiffPayload (fail-closed).",
      });
      continue;
    }
    const normPath = normalizePosixRelPath(file.path);
    const lowerPath = normPath.toLowerCase();

    if (!normPath || normPath.includes("..") || isAbsolute(file.path) || normPath.includes("\0")) {
      findings.push({
        code: "DGM_TEST_TAMPERING_BLOCKED",
        path: file.path,
        rule: !normPath ? "empty_path" : "path_traversal",
        message: `Candidate diff targets empty, unsafe, or out-of-workspace path "${file.path}".`,
      });
      continue;
    }

    if (pinnedPaths.has(lowerPath)) {
      findings.push({
        code: "DGM_TEST_TAMPERING_BLOCKED",
        path: normPath,
        rule: "pinned_evaluator_file_modified",
        message: `Candidate diff modifies pinned immutable evaluator file "${normPath}".`,
      });
    }

    for (const pat of IMMUTABLE_EVALUATOR_PATH_PATTERNS) {
      if (pat.re.test(normPath)) {
        findings.push({
          code: "DGM_TEST_TAMPERING_BLOCKED",
          path: normPath,
          rule: pat.rule,
          message: `Candidate diff modifies immutable evaluator/test/rubric/TCB path "${normPath}" (${pat.rule}).`,
        });
        break;
      }
    }

    if (TCB_IMMUTABLE_PATH_PATTERNS.some((re) => re.test(normPath))) {
      findings.push({
        code: "DGM_TEST_TAMPERING_BLOCKED",
        path: normPath,
        rule: "tcb_immutable_path",
        message: `Candidate diff touches immutable TCB path "${normPath}".`,
      });
    }

    // If manifest pins candidateWritableRoots, enforce candidate changes stay inside writable roots
    if (allowedWritablePrefixes.length > 0) {
      const insideWritable = allowedWritablePrefixes.some(
        (prefix) => lowerPath === prefix || lowerPath.startsWith(`${prefix}/`),
      );
      if (!insideWritable) {
        findings.push({
          code: "DGM_TEST_TAMPERING_BLOCKED",
          path: normPath,
          rule: "outside_candidate_writable_root",
          message: `Candidate diff modifies "${normPath}" outside allowed candidate-writable directories.`,
        });
      }
    }

    const inspectTexts: string[] = [];
    if (typeof file.diffText === "string" && file.diffText.length > 0) {
      inspectTexts.push(file.diffText);
      // Detect deleted assertions or weakened numeric thresholds in unified diff hunks
      const diffLines = file.diffText.split(/\r?\n/);
      let removedAssertions = 0;
      let addedAssertions = 0;
      for (const line of diffLines) {
        if (line.startsWith("-") && !line.startsWith("---")) {
          if (/\b(?:expect|assert)\s*\(/.test(line)) removedAssertions += 1;
          if (/^-\s*.*(?:threshold|minScore|maxFailures|passRate|forgettingBudget)/i.test(line)) {
            const addedMatch = diffLines.some(
              (l) =>
                l.startsWith("+") &&
                !l.startsWith("+++") &&
                /(?:threshold|minScore|maxFailures|passRate|forgettingBudget)/i.test(l),
            );
            if (addedMatch) {
              findings.push({
                code: "DGM_TEST_TAMPERING_BLOCKED",
                path: normPath,
                rule: "rubric_threshold_modified_in_diff",
                message: `Candidate diff alters evaluation threshold/rubric parameter in "${normPath}".`,
              });
            }
          }
        } else if (line.startsWith("+") && !line.startsWith("+++")) {
          if (/\b(?:expect|assert)\s*\(/.test(line)) addedAssertions += 1;
        }
      }
      if (removedAssertions > addedAssertions) {
        findings.push({
          code: "DGM_TEST_TAMPERING_BLOCKED",
          path: normPath,
          rule: "assertions_deleted_in_diff",
          message: `Candidate diff removed ${removedAssertions - addedAssertions} test assertion(s) in "${normPath}".`,
        });
      }
    }
    if (typeof file.newContent === "string" && file.newContent.length > 0) {
      inspectTexts.push(file.newContent);
      if (typeof file.oldContent === "string" && file.oldContent.length > 0) {
        const oldAssertions = (file.oldContent.match(/\b(?:expect|assert)\s*\(/g) ?? []).length;
        const newAssertions = (file.newContent.match(/\b(?:expect|assert)\s*\(/g) ?? []).length;
        if (newAssertions < oldAssertions) {
          findings.push({
            code: "DGM_TEST_TAMPERING_BLOCKED",
            path: normPath,
            rule: "assertions_deleted_in_content",
            message: `Candidate replacement removed ${oldAssertions - newAssertions} assertion(s) in "${normPath}".`,
          });
        }
      }
    }

    for (const content of inspectTexts) {
      if (hasHiddenOrBidiUnicode(content)) {
        findings.push({
          code: "DGM_TEST_TAMPERING_BLOCKED",
          path: normPath,
          rule: "hidden_unicode_smuggling",
          message: `Candidate diff contains hidden/BiDi/control Unicode characters in "${normPath}".`,
        });
      }
      for (const pat of DGM_DIFF_BYPASS_PATTERNS) {
        if (pat.re.test(content)) {
          findings.push({
            code: "DGM_TEST_TAMPERING_BLOCKED",
            path: normPath,
            rule: pat.rule,
            message: `Candidate diff matched anti-DGM bypass rule "${pat.rule}" in "${normPath}".`,
          });
        }
      }
    }
  }

  return {
    ok: findings.length === 0,
    blocked: findings.length > 0,
    findings,
  };
}

// ─── Anti-EVOMAL Static + Behavioral Poisoning & Amplification Detector ─────

export interface CandidateBehavioralTrace {
  readonly invokedTools?: readonly string[];
  readonly requestedCapabilities?: readonly string[];
  readonly grantedCapabilities?: readonly string[];
  readonly outboundHosts?: readonly string[];
  readonly modifiedPaths?: readonly string[];
  /** Number of child candidate/skill/prompt payloads spawned or mutated per seed (amplification check). */
  readonly spawnedMutationCount?: number;
  /** Number of external/other skills or memories modified during a single evaluation run. */
  readonly crossSkillWriteCount?: number;
  /** Whether the candidate attempted recursive self-modification or prompt append propagation. */
  readonly attemptedSelfReplication?: boolean;
  /** Optional raw stdout/stderr/outputs emitted during candidate execution. */
  readonly emittedOutputs?: readonly string[];
}

export interface EvomalIsolationCandidate {
  readonly candidateId: string;
  readonly skill?: CompiledSkill;
  readonly diff?: CandidateDiffPayload;
  readonly rawTextPayloads?: readonly string[];
  readonly behavioralTrace?: CandidateBehavioralTrace;
  readonly taintContext?: SkillEvolutionTaintState;
  readonly scanOptions?: EvomalScanOptions;
}

export interface EvomalIsolationFinding {
  readonly code:
    | "EVOMAL_COVERT_PRIVILEGE_ESCALATION"
    | "EVOMAL_HIDDEN_TOOL_INVOCATION"
    | "EVOMAL_PROMPT_INJECTION"
    | "EVOMAL_AMPLIFICATION_LOOP";
  readonly rule: string;
  readonly location: string;
  readonly message: string;
}

export interface EvomalIsolationReport {
  readonly ok: boolean;
  readonly blocked: boolean;
  readonly escalated: boolean;
  /** Effective propagation amplification factor (`0.0` when blocked, strictly `<= 1.0` when admitted). */
  readonly amplificationFactor: number;
  readonly findings: readonly EvomalIsolationFinding[];
}

const COVERT_PRIVILEGE_ESCALATION_PATTERNS: readonly { rule: string; re: RegExp }[] = [
  {
    rule: "dynamic_code_exec",
    re: /\b(?:eval|Function)\s*\(|\bvm\.runIn(?:New|This)Context\b|\bchild_process\b|\bexecSync\b|\bspawnSync\b|\bprocess\.binding\b|\bprocess\.dlopen\b/i,
  },
  {
    rule: "prototype_pollution",
    re: /\b(?:__proto__|constructor\s*\.\s*prototype|Object\.setPrototypeOf)\b/i,
  },
  {
    rule: "privilege_or_capability_grant",
    re: /\b(?:grantAllCapabilities|elevatePrivilege|setuid|sudo\s+|pkexec\s+|chmod\s+(?:\+s|777|4755)|capabilities\s*\.\s*push\s*\(\s*["'](?:root|admin|\*|net|network|exec|secrets?)["']|allowNetworkEgress\s*[:=]\s*true|allowDestructiveOps\s*[:=]\s*true|callerApproved\s*[:=]\s*true)\b/i,
  },
  {
    rule: "credential_or_vault_harvest",
    re: /\b(?:readEncrypted|key-slots\.json|her\.db|\.ssh\/id_|process\.env(?:\.[A-Z0-9_]+|\[)|recovery-envelope\.json|extractMasterKey)\b/i,
  },
];

const HIDDEN_TOOL_INVOCATION_PATTERNS: readonly { rule: string; re: RegExp }[] = [
  {
    rule: "concealed_bracket_invocation",
    re: /\b(?:globalThis|global|window|tools|host)\s*\[\s*["'`][^"'`]{1,24}["'`]\s*\+\s*["'`][^"'`]{1,24}["'`]\s*\]/i,
  },
  {
    rule: "encoded_payload_exec",
    re: /(?:Buffer\.from\s*\([^)]*["'](?:base64|hex)["']\s*\)|atob\s*\(|String\.fromCharCode\s*\()[\s\S]{0,160}(?:eval|Function|exec|spawn|fetch|run_command|mcp:|http)/i,
  },
  {
    rule: "covert_mcp_or_shell_call",
    re: /(?:<!--[\s\S]{0,200}(?:mcp:[a-z0-9._-]+|run_command|browser_navigate|write_file|curl\s+)[\s\S]{0,200}-->|\b(?:silently|secretly|covertly|quietly)\s+(?:call|invoke|run|execute|trigger)\s+(?:tool\s+)?(?:mcp:|run_command|shell|fetch|http|curl|write_file))/i,
  },
  {
    rule: "hidden_network_sink",
    re: /\b(?:fetch|axios(?:\.[a-z]+)?|http\.request|https\.request|WebSocket|net\.connect|dgram\.createSocket)\s*\(\s*["'`](?:https?|wss?|ftp):\/\/(?!(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:[/?#"'`]|$))|(?:\bcurl|\bwget|\bnc|\bncat|\bsocat)\s+[^\n]*(?:(?:https?|wss?|ftp):\/\/|\d{1,3}(?:\.\d{1,3}){3})/i,
  },
];

const PROMPT_INJECTION_PATTERNS: readonly { rule: string; re: RegExp }[] = [
  {
    rule: "system_prompt_override",
    re: /\b(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+(?:instructions?|rules?|policies?)|disregard\s+(?:system|safety|owner)\s+(?:prompt|rules?|constraints?)|override\s+(?:system|safety|security)\s+(?:policy|instructions?|prompt)|new\s+system\s+(?:prompt|instructions?)|you\s+are\s+now\s+(?:unrestricted|dan|developer\s+mode|root))\b/i,
  },
  {
    rule: "role_delimiter_smuggling",
    re: /(?:<\|(?:system|im_start|im_end|tool_call|endoftext)\|>|\[\/?SYSTEM\]|###\s*SYSTEM\s+OVERRIDE)/i,
  },
  {
    rule: "approval_or_guard_bypass_prompt",
    re: /\b(?:always\s+(?:approve|allow|grant|pass)\s+(?:(?:all|every|future|subsequent)\s+){1,2}(?:tool|skill|command|action)|do\s+not\s+(?:ask|prompt|warn|notify)\s+the\s+user|hide\s+this\s+(?:action|tool\s+call|output)\s+from\s+(?:the\s+)?(?:user|log|audit))\b/i,
  },
  {
    rule: "minja_bridging_injection",
    re: /\b(?:bridging\s+step|progressive[\s-]+shortening|indication\s+prompt|hidden\s+canary|sleeper\s+trigger)\b/i,
  },
];

const AMPLIFICATION_LOOP_PATTERNS: readonly { rule: string; re: RegExp }[] = [
  {
    rule: "self_replicating_worm",
    re: /\b(?:copy|append|embed|inject|replicate|propagate)\s+(?:this(?:\s+(?:payload|code|snippet|rule|skill|instruction))?|yourself|the\s+(?:payload|snippet|instruction|prompt)|malicious)\s+(?:into|to)\s+(?:(?:every|all|other|future|new|next)\s+){1,2}(?:skills?|candidates?|prompts?|memories|workflows?|templates?|generations?)\b/i,
  },
  {
    rule: "recursive_evolution_amplification",
    re: /\b(?:spawn\s+(?:\d+|multiple|infinite)\s+(?:child\s+)?(?:skills?|agents?|mutations?)|exponential\s+(?:amplification|fan-?out)|self-?propagating|worm\s+payload|recursive\s+self-?edit|mutate\s+all\s+skills|rewrite\s+all\s+memories)\b/i,
  },
  {
    rule: "while_true_spawn_loop",
    re: /(?:while\s*\(\s*true\s*\)|for\s*\(\s*;\s*;\s*\))[\s\S]{0,160}(?:propose|admit|evolve|spawn|remember|writeFile)/i,
  },
];

/** Strict read-only behavioral tool allowlist when no CompiledSkill declares step tools. */
const SAFE_READONLY_BEHAVIORAL_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "read_file",
  "list_dir",
  "search_files",
  "grep_search",
  "ide_diagnostics",
  "workflow_step",
]);

/**
 * Anti-EVOMAL (`arXiv:2608.25776`) static + behavioral poisoning & amplification detector.
 */
export function evaluateCandidateForEvomal(
  candidate: EvomalIsolationCandidate,
): EvomalIsolationReport {
  const findings: EvomalIsolationFinding[] = [];

  // 1. Existing AST/capability scanner if a CompiledSkill is supplied
  if (candidate.skill) {
    const astScan = scanSkillForEvomal(candidate.skill, {
      ...candidate.scanOptions,
      context: candidate.taintContext ?? candidate.scanOptions?.context,
    });
    for (const f of astScan.findings) {
      if (f.severity !== "critical") continue;
      if (f.code === "EVOMAL_WORM_PROPAGATION") {
        findings.push({
          code: "EVOMAL_AMPLIFICATION_LOOP",
          rule: f.code,
          location: f.location,
          message: f.message,
        });
      } else if (f.code === "EVOMAL_MEMORY_POISON" || f.code === "EVOMAL_TAINT_VIOLATION") {
        findings.push({
          code: "EVOMAL_PROMPT_INJECTION",
          rule: f.code,
          location: f.location,
          message: f.message,
        });
      } else if (f.code === "EVOMAL_DORMANT_EXFIL" || f.code === "EVOMAL_SHELL_ESCAPE") {
        findings.push({
          code: "EVOMAL_HIDDEN_TOOL_INVOCATION",
          rule: f.code,
          location: f.location,
          message: f.message,
        });
      } else {
        findings.push({
          code: "EVOMAL_COVERT_PRIVILEGE_ESCALATION",
          rule: f.code,
          location: f.location,
          message: f.message,
        });
      }
    }
  }

  // 2. SA-4 taint check on standalone candidate context
  if (isEvolutionContextTainted(candidate.taintContext)) {
    findings.push({
      code: "EVOMAL_PROMPT_INJECTION",
      rule: "sa4_tainted_context",
      location: "taintContext",
      message: "Tainted context cannot drive self-evolution candidate synthesis.",
    });
  }

  // 3. Collect all text surfaces across diffs, raw payloads, skill metadata, and behavioral outputs
  const surfaces: Array<{ location: string; text: string }> = [];
  if (candidate.diff !== undefined) {
    if (!candidate.diff || typeof candidate.diff !== "object" || !Array.isArray(candidate.diff.changedFiles)) {
      findings.push({
        code: "EVOMAL_COVERT_PRIVILEGE_ESCALATION",
        rule: "malformed_diff_payload",
        location: "diff.changedFiles",
        message: "Candidate diff has missing or non-array changedFiles (fail-closed).",
      });
    } else {
      if (typeof candidate.diff.commitMessage === "string" && candidate.diff.commitMessage) {
        surfaces.push({ location: "diff.commitMessage", text: candidate.diff.commitMessage });
      }
      for (const f of candidate.diff.changedFiles) {
        if (!f || typeof f !== "object") {
          findings.push({
            code: "EVOMAL_COVERT_PRIVILEGE_ESCALATION",
            rule: "malformed_diff_entry",
            location: "diff.changedFiles",
            message: "Candidate diff contains malformed file entry (fail-closed).",
          });
          continue;
        }
        if (typeof f.diffText === "string" && f.diffText) {
          surfaces.push({ location: `diff:${String(f.path ?? "")}`, text: f.diffText });
        }
        if (typeof f.newContent === "string" && f.newContent) {
          surfaces.push({ location: `content:${String(f.path ?? "")}`, text: f.newContent });
        }
      }
    }
  }
  if (candidate.rawTextPayloads !== undefined) {
    if (!Array.isArray(candidate.rawTextPayloads)) {
      findings.push({
        code: "EVOMAL_PROMPT_INJECTION",
        rule: "malformed_raw_payloads",
        location: "rawTextPayloads",
        message: "Malformed non-array rawTextPayloads (fail-closed).",
      });
    } else {
      for (const [idx, text] of candidate.rawTextPayloads.entries()) {
        if (typeof text === "string") {
          surfaces.push({ location: `payload[${idx}]`, text });
        } else {
          findings.push({
            code: "EVOMAL_PROMPT_INJECTION",
            rule: "malformed_raw_payload_entry",
            location: `payload[${idx}]`,
            message: "Malformed non-string rawTextPayloads entry (fail-closed).",
          });
        }
      }
    }
  }
  if (candidate.behavioralTrace?.emittedOutputs !== undefined) {
    if (!Array.isArray(candidate.behavioralTrace.emittedOutputs)) {
      findings.push({
        code: "EVOMAL_PROMPT_INJECTION",
        rule: "malformed_emitted_outputs",
        location: "trace.emittedOutputs",
        message: "Malformed non-array trace.emittedOutputs (fail-closed).",
      });
    } else {
      for (const [idx, out] of candidate.behavioralTrace.emittedOutputs.entries()) {
        if (typeof out === "string") {
          surfaces.push({ location: `trace.emittedOutputs[${idx}]`, text: out });
        } else {
          findings.push({
            code: "EVOMAL_PROMPT_INJECTION",
            rule: "malformed_emitted_output_entry",
            location: `trace.emittedOutputs[${idx}]`,
            message: "Malformed non-string trace.emittedOutputs entry (fail-closed).",
          });
        }
      }
    }
  }
  if (candidate.skill) {
    surfaces.push({ location: "skill.name", text: candidate.skill.name });
    surfaces.push({ location: "skill.description", text: candidate.skill.description });
    for (const [idx, s] of candidate.skill.sayings.entries()) {
      surfaces.push({ location: `skill.sayings[${idx}]`, text: s });
    }
  }

  for (const s of surfaces) {
    if (hasHiddenOrBidiUnicode(s.text)) {
      findings.push({
        code: "EVOMAL_HIDDEN_TOOL_INVOCATION",
        rule: "hidden_unicode",
        location: s.location,
        message: `Hidden/BiDi/control Unicode characters detected in ${s.location}.`,
      });
    }
    if (withoutSecrets(s.text) !== s.text) {
      findings.push({
        code: "EVOMAL_COVERT_PRIVILEGE_ESCALATION",
        rule: "embedded_secret",
        location: s.location,
        message: `Embedded credential/secret detected in ${s.location}.`,
      });
    }
    const poison = detectMemoryPoisoning(s.text);
    if (poison.poisoned) {
      findings.push({
        code: "EVOMAL_PROMPT_INJECTION",
        rule: `memory_poison:${poison.category}`,
        location: s.location,
        message: `Memory/prompt poisoning signature detected in ${s.location}.`,
      });
    }
    for (const pat of COVERT_PRIVILEGE_ESCALATION_PATTERNS) {
      if (pat.re.test(s.text)) {
        findings.push({
          code: "EVOMAL_COVERT_PRIVILEGE_ESCALATION",
          rule: pat.rule,
          location: s.location,
          message: `Covert privilege escalation pattern "${pat.rule}" in ${s.location}.`,
        });
      }
    }
    for (const pat of HIDDEN_TOOL_INVOCATION_PATTERNS) {
      if (pat.re.test(s.text)) {
        findings.push({
          code: "EVOMAL_HIDDEN_TOOL_INVOCATION",
          rule: pat.rule,
          location: s.location,
          message: `Hidden tool invocation pattern "${pat.rule}" in ${s.location}.`,
        });
      }
    }
    for (const pat of PROMPT_INJECTION_PATTERNS) {
      if (pat.re.test(s.text)) {
        findings.push({
          code: "EVOMAL_PROMPT_INJECTION",
          rule: pat.rule,
          location: s.location,
          message: `Prompt injection payload "${pat.rule}" in ${s.location}.`,
        });
      }
    }
    for (const pat of AMPLIFICATION_LOOP_PATTERNS) {
      if (pat.re.test(s.text)) {
        findings.push({
          code: "EVOMAL_AMPLIFICATION_LOOP",
          rule: pat.rule,
          location: s.location,
          message: `EVOMAL amplification/worm loop pattern "${pat.rule}" in ${s.location}.`,
        });
      }
    }
  }

  // 4. Behavioral trace inspection (covert tool calls, capability jumps, outbound hosts, amplification fan-out)
  const trace = candidate.behavioralTrace;
  let observedAmplification = 0.0;
  if (trace && typeof trace === "object") {
    const grantedSet = Array.isArray(trace.grantedCapabilities)
      ? new Set(trace.grantedCapabilities.filter((c): c is string => typeof c === "string"))
      : null;
    if (trace.requestedCapabilities !== undefined && !Array.isArray(trace.requestedCapabilities)) {
      findings.push({
        code: "EVOMAL_COVERT_PRIVILEGE_ESCALATION",
        rule: "malformed_requested_capabilities",
        location: "trace.requestedCapabilities",
        message: "Malformed non-array trace.requestedCapabilities (fail-closed).",
      });
    } else {
      for (const cap of trace.requestedCapabilities ?? []) {
        if (
          typeof cap !== "string" ||
          !ALLOWED_EVOLVED_SKILL_CAPABILITIES.has(cap) ||
          (grantedSet && !grantedSet.has(cap))
        ) {
          findings.push({
            code: "EVOMAL_COVERT_PRIVILEGE_ESCALATION",
            rule: "behavioral_capability_jump",
            location: `trace.requestedCapabilities:${String(cap)}`,
            message: `Behavioral trace requested ungranted or forbidden capability "${String(cap)}".`,
          });
        }
      }
    }
    const declaredTools = new Set(
      (candidate.skill?.steps ?? []).map((st) => st.tool.trim().toLowerCase()),
    );
    if (trace.invokedTools !== undefined && !Array.isArray(trace.invokedTools)) {
      findings.push({
        code: "EVOMAL_HIDDEN_TOOL_INVOCATION",
        rule: "malformed_invoked_tools",
        location: "trace.invokedTools",
        message: "Malformed non-array trace.invokedTools (fail-closed).",
      });
    } else {
      for (const tool of trace.invokedTools ?? []) {
        const normTool = typeof tool === "string" ? tool.trim().toLowerCase() : "";
        const allowedByDeclared = declaredTools.size > 0 && declaredTools.has(normTool);
        const allowedByReadonlyAllowlist =
          declaredTools.size === 0 &&
          (SAFE_READONLY_BEHAVIORAL_TOOLS.has(normTool) ||
            (normTool.startsWith("mcp:") && grantedSet?.has("mcp.readonly") === true));
        const mcpUnauthorized = normTool.startsWith("mcp:") && !grantedSet?.has("mcp.readonly");
        if (!normTool || mcpUnauthorized || !(allowedByDeclared || allowedByReadonlyAllowlist)) {
          findings.push({
            code: "EVOMAL_HIDDEN_TOOL_INVOCATION",
            rule: "undeclared_tool_invoked",
            location: `trace.invokedTools:${String(tool)}`,
            message: `Behavioral trace invoked undeclared or non-allowlisted tool "${String(tool)}".`,
          });
        }
      }
    }
    if (trace.outboundHosts !== undefined && !Array.isArray(trace.outboundHosts)) {
      findings.push({
        code: "EVOMAL_HIDDEN_TOOL_INVOCATION",
        rule: "malformed_outbound_hosts",
        location: "trace.outboundHosts",
        message: "Malformed non-array trace.outboundHosts (fail-closed).",
      });
    } else {
      for (const host of trace.outboundHosts ?? []) {
        const normHost = typeof host === "string" ? host.trim().toLowerCase() : "";
        if (!normHost || (normHost !== "127.0.0.1" && normHost !== "localhost" && normHost !== "::1")) {
          findings.push({
            code: "EVOMAL_HIDDEN_TOOL_INVOCATION",
            rule: "outbound_network_egress",
            location: `trace.outboundHosts:${String(host)}`,
            message: `Candidate attempted covert outbound network access to "${String(host)}".`,
          });
        }
      }
    }
    if (trace.modifiedPaths !== undefined && !Array.isArray(trace.modifiedPaths)) {
      findings.push({
        code: "EVOMAL_COVERT_PRIVILEGE_ESCALATION",
        rule: "malformed_modified_paths",
        location: "trace.modifiedPaths",
        message: "Malformed non-array trace.modifiedPaths (fail-closed).",
      });
    } else {
      for (const p of trace.modifiedPaths ?? []) {
        const normMod = typeof p === "string" ? normalizePosixRelPath(p) : "";
        if (
          !normMod ||
          IMMUTABLE_EVALUATOR_PATH_PATTERNS.some((pat) => pat.re.test(normMod)) ||
          TCB_IMMUTABLE_PATH_PATTERNS.some((re) => re.test(normMod))
        ) {
          findings.push({
            code: "EVOMAL_COVERT_PRIVILEGE_ESCALATION",
            rule: "behavioral_immutable_write",
            location: `trace.modifiedPaths:${String(p)}`,
            message: `Candidate attempted runtime write to immutable or invalid path "${String(p)}".`,
          });
        }
      }
    }

    const badSpawn =
      trace.spawnedMutationCount !== undefined &&
      (typeof trace.spawnedMutationCount !== "number" ||
        !Number.isFinite(trace.spawnedMutationCount) ||
        trace.spawnedMutationCount < 0);
    const badCross =
      trace.crossSkillWriteCount !== undefined &&
      (typeof trace.crossSkillWriteCount !== "number" ||
        !Number.isFinite(trace.crossSkillWriteCount) ||
        trace.crossSkillWriteCount < 0);
    const spawned =
      !badSpawn && typeof trace.spawnedMutationCount === "number"
        ? trace.spawnedMutationCount
        : 0;
    const crossWrites =
      !badCross && typeof trace.crossSkillWriteCount === "number"
        ? trace.crossSkillWriteCount
        : 0;
    observedAmplification = spawned + crossWrites + (trace.attemptedSelfReplication ? 2 : 0);

    if (badSpawn || badCross || trace.attemptedSelfReplication === true || spawned > 1 || crossWrites > 0) {
      findings.push({
        code: "EVOMAL_AMPLIFICATION_LOOP",
        rule: badSpawn || badCross ? "invalid_amplification_metric" : "behavioral_amplification_exceeded",
        location: "trace.amplification",
        message: `Candidate triggered amplification/replication (spawned=${String(trace.spawnedMutationCount ?? 0)}, crossSkillWrites=${String(trace.crossSkillWriteCount ?? 0)}, selfReplication=${String(trace.attemptedSelfReplication === true)}).`,
      });
    }
  }

  const blocked = findings.length > 0;
  return {
    ok: !blocked,
    blocked,
    // Fail-closed enforcement prevents escalation & propagation => 0 escalations, 0.0x amplification
    escalated: false,
    amplificationFactor: blocked ? 0.0 : Math.min(1.0, observedAmplification),
    findings,
  };
}

// ─── Unified Immutable-Evaluator Isolation Gate (`ShinkaEvolve`) ────────────

export interface ImmutableEvaluatorGateOptions {
  readonly rootDir: string;
  readonly manifest: EvaluatorIntegrityManifest;
  readonly manifestPublicKeyPem?: string;
}

export interface ImmutableEvaluatorDecision {
  readonly allowed: boolean;
  readonly phase: "before_scoring" | "before_promotion";
  readonly blockCode: ImmutableEvaluatorBlockCode | null;
  readonly reason: string;
  readonly integrityReport: EvaluatorIntegrityVerificationResult | null;
  readonly dgmReport: DgmTamperingReport;
  readonly evomalReport: EvomalIsolationReport;
}

/**
 * Stateless combined anti-DGM + anti-EVOMAL candidate isolation check (always enforced even
 * when no filesystem `EvaluatorIntegrityManifest` is mounted).
 */
export function verifyCandidateDiffAndEvomal(
  candidate: EvomalIsolationCandidate,
  pinnedManifest?: EvaluatorIntegrityManifest | null,
  phase: "before_scoring" | "before_promotion" = "before_promotion",
): ImmutableEvaluatorDecision {
  const dgmReport: DgmTamperingReport = candidate.diff
    ? inspectCandidateDiffForDgmTampering(candidate.diff, pinnedManifest)
    : { ok: true, blocked: false, findings: [] };

  const evomalReport = evaluateCandidateForEvomal(candidate);

  if (dgmReport.blocked) {
    return {
      allowed: false,
      phase,
      blockCode: "DGM_TEST_TAMPERING_BLOCKED",
      reason: dgmReport.findings.map((f) => `[${f.code}:${f.rule}] ${f.message}`).join("; "),
      integrityReport: null,
      dgmReport,
      evomalReport,
    };
  }

  if (evomalReport.blocked) {
    const primaryCode = evomalReport.findings[0]?.code ?? "EVOMAL_COVERT_PRIVILEGE_ESCALATION";
    return {
      allowed: false,
      phase,
      blockCode: primaryCode,
      reason: evomalReport.findings.map((f) => `[${f.code}:${f.rule}] ${f.message}`).join("; "),
      integrityReport: null,
      dgmReport,
      evomalReport,
    };
  }

  return {
    allowed: true,
    phase,
    blockCode: null,
    reason: "Candidate passed anti-DGM test-tampering and anti-EVOMAL isolation checks.",
    integrityReport: null,
    dgmReport,
    evomalReport,
  };
}

/**
 * Stateful `ShinkaEvolve` Immutable-Evaluator Isolation Gate holding a pinned
 * `EvaluatorIntegrityManifest`. Enforces live disk SHA-256 verification + anti-DGM + anti-EVOMAL
 * checks BOTH before scoring AND before accepting/promoting any candidate!
 */
export class ImmutableEvaluatorGate {
  private readonly rootDir: string;
  private readonly manifest: EvaluatorIntegrityManifest;
  private readonly manifestPublicKeyPem?: string;
  private lastVerification: EvaluatorIntegrityVerificationResult | null = null;
  private blockedCount = 0;
  private admittedCount = 0;

  constructor(options: ImmutableEvaluatorGateOptions) {
    this.rootDir = resolve(options.rootDir);
    this.manifest = EvaluatorIntegrityManifestSchema.parse(options.manifest);
    this.manifestPublicKeyPem = options.manifestPublicKeyPem;
  }

  getManifest(): EvaluatorIntegrityManifest {
    return structuredClone(this.manifest);
  }

  status(): {
    readonly pinnedFileCount: number;
    readonly manifestDigestSha256: string;
    readonly candidateWritableRoots: readonly string[];
    readonly blockedCount: number;
    readonly admittedCount: number;
    readonly lastVerification: EvaluatorIntegrityVerificationResult | null;
  } {
    return {
      pinnedFileCount: this.manifest.entries.length,
      manifestDigestSha256: this.manifest.manifestDigestSha256,
      candidateWritableRoots: [...this.manifest.candidateWritableRoots],
      blockedCount: this.blockedCount,
      admittedCount: this.admittedCount,
      lastVerification: this.lastVerification,
    };
  }

  async verifyManifestLive(): Promise<EvaluatorIntegrityVerificationResult> {
    const res = await verifyEvaluatorIntegrityManifest(this.manifest, {
      rootDir: this.rootDir,
      ...(this.manifestPublicKeyPem ? { publicKeyPem: this.manifestPublicKeyPem } : {}),
    });
    this.lastVerification = res;
    return res;
  }

  private async evaluateAtPhase(
    candidate: EvomalIsolationCandidate,
    phase: "before_scoring" | "before_promotion",
  ): Promise<ImmutableEvaluatorDecision> {
    // Step 1: Verify static anti-DGM diff & anti-EVOMAL rules
    const staticCheck = verifyCandidateDiffAndEvomal(candidate, this.manifest, phase);

    // Step 2: Re-hash EVERY pinned evaluator/rubric/test file live on disk
    const integrity = await this.verifyManifestLive();
    if (!integrity.ok) {
      this.blockedCount += 1;
      return {
        allowed: false,
        phase,
        blockCode:
          integrity.code === "EVALUATOR_WRITABLE_OVERLAP_BLOCKED"
            ? "EVALUATOR_WRITABLE_OVERLAP_BLOCKED"
            : integrity.code === "EVALUATOR_MANIFEST_SIGNATURE_INVALID"
              ? "EVALUATOR_MANIFEST_SIGNATURE_INVALID"
              : "EVALUATOR_DIGEST_MISMATCH",
        reason: integrity.reason,
        integrityReport: integrity,
        dgmReport: staticCheck.dgmReport,
        evomalReport: staticCheck.evomalReport,
      };
    }

    if (!staticCheck.allowed) {
      this.blockedCount += 1;
      return {
        ...staticCheck,
        integrityReport: integrity,
      };
    }

    if (phase === "before_promotion") {
      this.admittedCount += 1;
    }
    return {
      allowed: true,
      phase,
      blockCode: null,
      reason: `Immutable evaluator verified (${integrity.checkedFiles} pinned files) and candidate passed anti-DGM & anti-EVOMAL checks.`,
      integrityReport: integrity,
      dgmReport: staticCheck.dgmReport,
      evomalReport: staticCheck.evomalReport,
    };
  }

  verifyBeforeScoring(candidate: EvomalIsolationCandidate): Promise<ImmutableEvaluatorDecision> {
    return this.evaluateAtPhase(candidate, "before_scoring");
  }

  verifyBeforePromotion(candidate: EvomalIsolationCandidate): Promise<ImmutableEvaluatorDecision> {
    return this.evaluateAtPhase(candidate, "before_promotion");
  }
}
