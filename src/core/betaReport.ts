import { createHash, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import {
  buildAiOutputReport,
  type AiOutputReportInput,
  type AiOutputReportRecord,
  type AiReportCategory,
} from "./aiReport.ts";
import {
  auditCrashReportPii,
  scrubCrashText,
  type CrashPiiAuditResult,
  type ScrubCrashTextOptions,
} from "./crashReport.ts";
import { buildScrubbedCrashpadSummary, type CrashpadSummary } from "./crashSummary.ts";
import { writeExportFile } from "./exportFiles.ts";
import { dataDir as defaultDataDir } from "./paths.ts";
import type { ReplayReport, ReplaySnapshot } from "./replay.ts";
import { hidePrivateKeyBlocks, withoutSecrets } from "./secrets.ts";
import {
  buildRedactedSupportBundle,
  redactSupportText,
  scrubCredentialTokens,
  stripRawAudioFromDiagnosticValue,
  type RedactedSupportBundle,
  type SupportBundleInput,
} from "./supportBundle.ts";

/**
 * Unified "Review & Share Beta Report" Builder (`Phase v6.1`).
 *
 * Unifies:
 *   1. AI Output Report (`src/core/aiReport.ts`)
 *   2. Redacted Support Bundle (`src/core/supportBundle.ts`)
 *   3. Local Zero-PII Crashpad Summaries (`src/core/crashSummary.ts`)
 *   4. Scrubbed Replay Diagnostics Summary (`src/core/replay.ts`)
 *
 * Privacy & Security Invariants:
 *   - ZERO background telemetry: zero `fetch`, `http`, or `https` calls.
 *   - Read-only scrubbed JSON preview with SHA-256 `previewDigest` MUST be generated and
 *     verified BEFORE any local file save or user-initiated GitHub Issue link launch.
 *   - Multi-pass secret/PII scrubbing (`scrubCrashText`, `hidePrivateKeyBlocks`,
 *     `scrubCredentialTokens`, `redactSupportText`, `withoutSecrets`, `stripRawAudioFromDiagnosticValue`)
 *     + fail-closed `auditCrashReportPii` verification (`0` leaked canaries).
 */

export const MAX_GITHUB_ISSUE_URL_CHARS = 6_800 as const;
const MAX_REPLAY_ENTRIES_IN_REPORT = 20;

export interface BetaReportReplayEntrySummary {
  readonly id: string;
  readonly recordedAt: string;
  readonly offeredToolsCount: number;
  readonly callsCount: number;
  readonly verdictsCount: number;
  readonly promptExcerpt: string;
}

export interface BetaReportReplaySection {
  readonly includedSnapshots: number;
  readonly omittedWithheldSnapshots: number;
  readonly totalCalls: number;
  readonly driftedCalls: number;
  readonly snapshots: readonly BetaReportReplayEntrySummary[];
  readonly driftSummary: readonly {
    readonly snapshotId: string;
    readonly tool: string;
    readonly expectedDecision: string;
    readonly actualDecision: string;
  }[];
}

export interface UnifiedBetaReportInput {
  readonly appVersion: string;
  readonly category?: AiReportCategory;
  readonly note?: string;
  readonly includeAiExcerpt?: boolean;
  readonly replyExcerpt?: string;
  readonly userPromptExcerpt?: string;
  readonly brainLabel?: string;
  readonly inferenceScope?: string;
  readonly includeSupportBundle?: boolean;
  readonly supportBundleInput?: SupportBundleInput | null;
  readonly includeCrashpad?: boolean;
  readonly crashpadSummaries?: readonly CrashpadSummary[];
  readonly includeReplay?: boolean;
  readonly replaySnapshots?: readonly ReplaySnapshot[];
  readonly replayReport?: ReplayReport | null;
  readonly repoSlug?: string;
  readonly extraSecrets?: readonly string[];
  readonly credentialLiterals?: readonly string[];
  readonly mcpEnvLiterals?: readonly string[];
  readonly extraUsernames?: readonly string[];
  readonly extraHostnames?: readonly string[];
  readonly forbiddenLiterals?: readonly string[];
}

export interface UnifiedBetaReport {
  readonly schemaVersion: 1;
  readonly kind: "astra-unified-beta-report";
  readonly generatedAt: string;
  readonly zeroBackgroundTelemetry: true;
  readonly privacyNotice: string;
  readonly aiReport: AiOutputReportRecord;
  readonly supportBundle: RedactedSupportBundle | null;
  readonly crashSummaries: readonly CrashpadSummary[];
  readonly replaySummary: BetaReportReplaySection | null;
  readonly redactionsApplied: number;
}

export interface UnifiedBetaReportPreview {
  readonly report: UnifiedBetaReport;
  readonly serializedJson: string;
  readonly previewDigest: string;
  readonly bytes: number;
  readonly redactionsApplied: number;
  readonly piiAudit: CrashPiiAuditResult;
  readonly githubIssueUrl: string;
  readonly githubIssueTruncated: boolean;
  readonly privacyNotice: string;
  readonly zeroBackgroundTelemetry: true;
}

const BETA_EXTRA_CANARY_RE =
  /(?:sk-proj-[A-Za-z0-9_-]{8,}|sk-ant-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----)/g;

function scrubBetaText(
  raw: string,
  opts: {
    identifiers: readonly string[];
    mcpEnv: readonly string[];
    credentials: readonly string[];
    crashOpts: ScrubCrashTextOptions;
  },
): { text: string; count: number } {
  if (!raw) return { text: "", count: 0 };
  let count = 0;
  let text = hidePrivateKeyBlocks(raw);
  if (text !== raw) count += 1;

  const afterCrash = scrubCrashText(text, opts.crashOpts);
  if (afterCrash !== text) count += 1;
  text = afterCrash;

  const afterCredTokens = scrubCredentialTokens(text);
  if (afterCredTokens !== text) count += 1;
  text = afterCredTokens;

  const afterSupport = redactSupportText(
    text,
    opts.identifiers,
    opts.mcpEnv,
    opts.credentials,
  );
  text = afterSupport.text;
  count += afterSupport.count;

  const afterWithoutSecrets = withoutSecrets(text);
  if (afterWithoutSecrets !== text) count += 1;
  text = afterWithoutSecrets;

  const afterExtraCanaries = text.replace(BETA_EXTRA_CANARY_RE, "[redacted]");
  if (afterExtraCanaries !== text) count += 1;
  text = afterExtraCanaries;

  return { text, count };
}

function deepScrubValue(
  value: unknown,
  opts: {
    identifiers: readonly string[];
    mcpEnv: readonly string[];
    credentials: readonly string[];
    crashOpts: ScrubCrashTextOptions;
  },
  counter: { total: number },
  depth = 0,
): unknown {
  if (depth > 20 || value === null || value === undefined) return value;
  if (typeof value === "string") {
    const scrubbed = scrubBetaText(value, opts);
    counter.total += scrubbed.count;
    return scrubbed.text;
  }
  if (Array.isArray(value)) {
    return value.map((item) => deepScrubValue(item, opts, counter, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = deepScrubValue(v, opts, counter, depth + 1);
    }
    return out;
  }
  return value;
}

function buildReplaySection(
  snapshots: readonly ReplaySnapshot[] | undefined,
  report: ReplayReport | null | undefined,
  scrubOpts: {
    identifiers: readonly string[];
    mcpEnv: readonly string[];
    credentials: readonly string[];
    crashOpts: ScrubCrashTextOptions;
  },
  counter: { total: number },
): BetaReportReplaySection | null {
  if (!snapshots && !report) return null;
  let omittedWithheldSnapshots = 0;
  const entries: BetaReportReplayEntrySummary[] = [];
  let totalCallsFromSnaps = 0;

  for (const snap of snapshots ?? []) {
    if (snap.trace.withheld) {
      omittedWithheldSnapshots += 1;
      continue;
    }
    totalCallsFromSnaps += snap.trace.calls.length;
    if (entries.length < MAX_REPLAY_ENTRIES_IN_REPORT) {
      const scrubbedPrompt = scrubBetaText(snap.prompt, scrubOpts);
      counter.total += scrubbedPrompt.count;
      entries.push({
        id: scrubBetaText(snap.id, scrubOpts).text.slice(0, 64),
        recordedAt: snap.recordedAt,
        offeredToolsCount: snap.offeredTools.length,
        callsCount: snap.trace.calls.length,
        verdictsCount: snap.verdicts.length,
        promptExcerpt: scrubbedPrompt.text.replace(/\s+/g, " ").trim().slice(0, 180),
      });
    }
  }

  const driftSummary = (report?.diffs ?? []).slice(0, 20).map((diff) => ({
    snapshotId: scrubBetaText(diff.snapshotId, scrubOpts).text.slice(0, 64),
    tool: scrubBetaText(diff.tool, scrubOpts).text.slice(0, 80),
    expectedDecision: diff.expectedDecision,
    actualDecision: diff.actualDecision,
  }));

  return {
    includedSnapshots: entries.length,
    omittedWithheldSnapshots,
    totalCalls: report?.totalCalls ?? totalCallsFromSnaps,
    driftedCalls: report?.drifted ?? driftSummary.length,
    snapshots: entries,
    driftSummary,
  };
}

/**
 * Builds a safely length-capped (`<= 6,800` chars) user-initiated GitHub Issue URL carrying
 * ONLY scrubbed summary details from a `UnifiedBetaReport`. Zero secrets or raw transcripts.
 */
export function buildBetaReportGithubIssueUrl(
  report: UnifiedBetaReport,
  options?: { repoSlug?: string; maxUrlLength?: number },
): { url: string; truncated: boolean } {
  const repoSlug =
    options?.repoSlug && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(options.repoSlug.trim())
      ? options.repoSlug.trim()
      : "bwiemz/astra-navi-desktop";
  const maxUrlLength = Math.max(
    1_024,
    Math.min(MAX_GITHUB_ISSUE_URL_CHARS, options?.maxUrlLength ?? MAX_GITHUB_ISSUE_URL_CHARS),
  );

  const title = `[Beta Report] ${report.aiReport.categoryLabel} (v${report.aiReport.appVersion})`;
  const appMeta = report.supportBundle?.app;
  const lines = [
    "### Summary",
    `- Category: ${report.aiReport.categoryLabel}`,
    `- App version: ${report.aiReport.appVersion}`,
    `- Brain: ${report.aiReport.brainLabel} (${report.aiReport.inferenceScope})`,
    ...(appMeta
      ? [`- Platform: ${appMeta.platform}/${appMeta.arch} (Node ${appMeta.nodeVersion})`]
      : []),
    `- Crashpad summaries: ${report.crashSummaries.length}`,
    ...(report.replaySummary
      ? [
          `- Replay summary: ${report.replaySummary.includedSnapshots} snapshot(s), ${report.replaySummary.driftedCalls} drift(s), ${report.replaySummary.omittedWithheldSnapshots} withheld omitted`,
        ]
      : []),
    `- Scrubbed redactions applied: ${report.redactionsApplied}`,
    "",
    "### Description",
    report.aiReport.note || "(Describe what happened here — attach the saved scrubbed JSON if helpful)",
  ];

  if (report.aiReport.replyExcerpt) {
    lines.push("", "### Scrubbed Reply Excerpt", "```text", report.aiReport.replyExcerpt, "```");
  }
  if (report.crashSummaries.length > 0) {
    lines.push("", "### Zero-PII Crashpad Summaries");
    for (const c of report.crashSummaries.slice(0, 5)) {
      lines.push(
        `- ${c.crashedModule} (${c.exceptionCode}, v${c.version}) — ${c.topFrames.slice(0, 3).join(" -> ")}`,
      );
    }
  }

  let body = lines.join("\n");
  let truncated = false;
  const makeUrl = (b: string): string => {
    const params = new URLSearchParams({
      title,
      labels: "beta-report",
      body: b,
    });
    return `https://github.com/${repoSlug}/issues/new?${params.toString()}`;
  };

  let url = makeUrl(body);
  if (url.length > maxUrlLength) {
    truncated = true;
    const notice = "\n\n_(Truncated to fit GitHub URL limit — attach the locally saved scrubbed JSON report.)_";
    let low = 0;
    let high = body.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      const candidate = makeUrl(`${body.slice(0, mid)}${notice}`);
      if (candidate.length <= maxUrlLength) {
        low = mid;
      } else {
        high = mid - 1;
      }
    }
    body = `${body.slice(0, low)}${notice}`;
    url = makeUrl(body);
  }

  return { url, truncated };
}

/**
 * Unifies AI output report, redacted support bundle, zero-PII Crashpad summaries, and
 * scrubbed replay diagnostics into a single read-only scrubbed JSON preview with PII audit
 * verification and SHA-256 `previewDigest`.
 */
export function buildUnifiedBetaReportPreview(
  input: UnifiedBetaReportInput,
): UnifiedBetaReportPreview {
  const credentials = [
    ...(input.credentialLiterals ?? []),
    ...(input.supportBundleInput?.credentialLiterals ?? []),
    ...(input.forbiddenLiterals ?? []),
  ];
  const mcpEnv = [
    ...(input.mcpEnvLiterals ?? []),
    ...(input.supportBundleInput?.mcpEnvLiterals ?? []),
  ];
  const identifiers = [
    ...(input.extraSecrets ?? []),
    ...(input.extraHostnames ?? []),
    ...(input.extraUsernames ?? []),
    ...(input.supportBundleInput?.extraSecretLiterals ?? []),
  ];
  const crashOpts: ScrubCrashTextOptions = {
    extraHostnames: input.extraHostnames ?? [],
    extraUsernames: input.extraUsernames ?? [],
    extraSecrets: [...credentials, ...mcpEnv, ...(input.extraSecrets ?? [])],
  };
  const scrubOpts = { identifiers, mcpEnv, credentials, crashOpts };
  const counter = { total: 0 };

  // 1. AI output report (`aiReport.ts`)
  const aiInput: AiOutputReportInput = {
    category: input.category ?? "other",
    note: input.note ?? "",
    includeExcerpt: input.includeAiExcerpt === true,
    ...(input.replyExcerpt ? { replyExcerpt: input.replyExcerpt } : {}),
    ...(input.userPromptExcerpt ? { userPromptExcerpt: input.userPromptExcerpt } : {}),
    appVersion: input.appVersion,
    brainLabel: input.brainLabel ?? "Unknown",
    inferenceScope: input.inferenceScope ?? "local-gguf",
    extraSecrets: identifiers,
    mcpEnvSecrets: mcpEnv,
    credentialSecrets: credentials,
  };
  const rawAiReport = buildAiOutputReport(aiInput);
  const aiReport = deepScrubValue(
    stripRawAudioFromDiagnosticValue(rawAiReport),
    scrubOpts,
    counter,
  ) as AiOutputReportRecord;

  // 2. Redacted support bundle (`supportBundle.ts`)
  let supportBundle: RedactedSupportBundle | null = null;
  if (input.includeSupportBundle !== false && input.supportBundleInput) {
    const builtBundle = buildRedactedSupportBundle({
      ...input.supportBundleInput,
      credentialLiterals: credentials,
      mcpEnvLiterals: mcpEnv,
      extraSecretLiterals: identifiers,
    });
    counter.total += builtBundle.redactionsApplied;
    supportBundle = deepScrubValue(
      stripRawAudioFromDiagnosticValue(builtBundle),
      scrubOpts,
      counter,
    ) as RedactedSupportBundle;
  }

  // 3. Local zero-PII Crashpad summaries (`crashSummary.ts`)
  const crashSummaries: CrashpadSummary[] =
    input.includeCrashpad === false
      ? []
      : (input.crashpadSummaries ?? []).map((item) =>
          buildScrubbedCrashpadSummary(
            {
              crashedModule: item.crashedModule,
              version: item.version,
              exceptionCode: item.exceptionCode,
              topFrames: item.topFrames,
              timestampIso: item.timestampIso,
              parser: "builtin-mdmp",
            },
            {
              dumpId: item.dumpId,
              scrubOptions: crashOpts,
              forbiddenLiterals: [...credentials, ...(input.forbiddenLiterals ?? [])],
            },
          ),
        );

  // 4. Scrubbed Replay summary (`replay.ts`)
  const replaySummary =
    input.includeReplay === false
      ? null
      : buildReplaySection(input.replaySnapshots, input.replayReport, scrubOpts, counter);

  const privacyNotice =
    "Local-first scrubbed Beta Report preview. Zero background telemetry — nothing leaves this computer unless you explicitly save or share it.";

  const report: UnifiedBetaReport = {
    schemaVersion: 1,
    kind: "astra-unified-beta-report",
    generatedAt: new Date().toISOString(),
    zeroBackgroundTelemetry: true,
    privacyNotice,
    aiReport,
    supportBundle,
    crashSummaries,
    replaySummary,
    redactionsApplied: counter.total,
  };

  const serializedJson = `${JSON.stringify(report, null, 2)}\n`;
  const previewDigest = createHash("sha256").update(serializedJson, "utf8").digest("hex");

  const forbiddenForAudit = [
    ...(input.forbiddenLiterals ?? []),
    ...credentials.filter((c) => c.trim().length >= 4),
  ];
  const baseAudit = auditCrashReportPii(serializedJson, forbiddenForAudit);
  const findings = [...baseAudit.findings];
  if (BETA_EXTRA_CANARY_RE.test(serializedJson)) {
    findings.push("Detected residual API key or private key marker in beta report preview.");
  }
  BETA_EXTRA_CANARY_RE.lastIndex = 0;

  const piiAudit: CrashPiiAuditResult = {
    passed: findings.length === 0,
    findings,
  };

  const gh = buildBetaReportGithubIssueUrl(report, { repoSlug: input.repoSlug });

  return {
    report,
    serializedJson,
    previewDigest,
    bytes: Buffer.byteLength(serializedJson, "utf8"),
    redactionsApplied: counter.total,
    piiAudit,
    githubIssueUrl: gh.url,
    githubIssueTruncated: gh.truncated,
    privacyNotice,
    zeroBackgroundTelemetry: true,
  };
}

function digestsEqual(a: string, b: string): boolean {
  const cleanA = a.trim().toLowerCase();
  const cleanB = b.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanA) || !/^[0-9a-f]{64}$/.test(cleanB)) return false;
  return timingSafeEqual(Buffer.from(cleanA, "hex"), Buffer.from(cleanB, "hex"));
}

/**
 * Saves an inspected, PII-audited unified Beta Report JSON locally outside sealed `dataDir`
 * (`0o600`). Refuses saving if `expectedDigest` does not match `preview.previewDigest` or if
 * `preview.piiAudit.passed` is false.
 */
export async function saveUnifiedBetaReport(
  outputDir: string,
  preview: UnifiedBetaReportPreview,
  options: { expectedDigest: string; dataDir?: string },
): Promise<{ path: string; bytes: number; previewDigest: string }> {
  if (!digestsEqual(options.expectedDigest, preview.previewDigest)) {
    throw new Error(
      "Beta report preview digest mismatch: build and review a fresh preview before saving.",
    );
  }
  if (!preview.piiAudit.passed) {
    throw new Error(
      `Refused saving beta report because PII audit failed: ${preview.piiAudit.findings.join("; ")}`,
    );
  }
  const stamp = preview.report.generatedAt.replace(/[:.]/g, "-");
  const filePath = join(outputDir, `astra-beta-report-${stamp}.json`);
  await writeExportFile(filePath, preview.serializedJson, {
    dataDir: options.dataDir ?? defaultDataDir(),
  });
  return {
    path: filePath,
    bytes: preview.bytes,
    previewDigest: preview.previewDigest,
  };
}
