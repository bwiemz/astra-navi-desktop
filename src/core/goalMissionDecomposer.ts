import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CausalComposeGraph, CausalPlanAdvisory } from "./causalComposeGraph.ts";
import type { HtnLeafNodeSpec } from "./durableHtnEngine.ts";
import {
  BACKTICK_COMMAND_RE,
  checkCommandAgainstConstraints,
  checkDeleteAgainstConstraints,
  checkFileMutationAgainstConstraints,
  checkNetworkAgainstConstraints,
  detectOutOfWorkspacePathAttempt,
  extractMentionedFiles,
  extractMissionConstraints,
  hasAnyNegativeConstraint,
  isNegativeClause,
  PRONOUN_FILE_REF_RE,
  splitGoalSegmentsDetailed,
  type ConstraintCheckResult,
  type MissionNegativeConstraints,
} from "./missionConstraints.ts";
import {
  applySurgicalEditToText,
  computeSurgicalDiffSummary,
  extractValuesFromSourceText,
  isPlaceholderReportContent,
  parseSurgicalEditFromClause,
  type ExtractReportResult,
  type SurgicalDiffSummary,
  type SurgicalFileEdit,
} from "./missionSurgicalEdits.ts";

/**
 * Goal-Driven Mission Decomposition, Negative-Constraint Enforcement & Surgical Edits
 * (`src/core/goalMissionDecomposer.ts`).
 *
 * Modularized facade re-exporting:
 * - `./missionConstraints.ts` (negative-constraint extraction, network/domain/wrapper/list-arg guards)
 * - `./missionSurgicalEdits.ts` (contextual surgical edits, binary/existing-file clobber protection)
 */

export {
  applySurgicalEditToText,
  checkCommandAgainstConstraints,
  checkDeleteAgainstConstraints,
  checkFileMutationAgainstConstraints,
  checkNetworkAgainstConstraints,
  computeSurgicalDiffSummary,
  detectOutOfWorkspacePathAttempt,
  extractMissionConstraints,
  extractValuesFromSourceText,
  hasAnyNegativeConstraint,
  isPlaceholderReportContent,
  type ConstraintCheckResult,
  type ExtractReportResult,
  type MissionNegativeConstraints,
  type SurgicalDiffSummary,
  type SurgicalFileEdit,
};

export type GoalVerificationKind =
  | "receipt_verified"
  | "file_exists"
  | "content_diff_verified"
  | "exit_code_zero"
  | "http_2xx";

export interface GoalVerificationCriterion {
  readonly nodeId: string;
  readonly kind: GoalVerificationKind;
  readonly target?: string;
  readonly description: string;
}

export interface GoalDecompositionInput {
  readonly goal: string;
  readonly workspaceRoots?: readonly string[];
  readonly includeIrreversibleSubmitGate?: boolean;
  /** Optional empirical `CausalCompose` tool-effect graph enriching planned nodes with downstream impact advisories. */
  readonly causalGraph?: CausalComposeGraph | null;
}

export interface GoalDecompositionPlan {
  readonly goal: string;
  readonly summary: string;
  readonly detectedIntents: readonly string[];
  readonly nodes: HtnLeafNodeSpec[];
  readonly verificationCriteria: readonly GoalVerificationCriterion[];
  readonly negativeConstraints: MissionNegativeConstraints;
  readonly causalAdvisories?: readonly CausalPlanAdvisory[];
}

interface ExtractedHttpIntent {
  readonly origin: string;
  readonly probePath: string;
}

const IRREVERSIBLE_EXTERNAL_RE =
  /\b(?:publish|deploy|release|submit|git\s+push|push\s+(?:to|the|branch|changes)|send\s+(?:email|message|slack|discord|pr)|email\s+|merge\s+(?:pr|pull\s+request)|upload\s+to\s+prod)\b/i;

const RESEARCH_INTENT_RE =
  /\b(?:find|search|inspect|audit|scan|list|check|read|locate|analyze|analyse|review|summarize|summarise|inventory|count|show|display|open|cat|diagnose)\b/i;

const WRITE_OR_EDIT_INTENT_RE =
  /\b(?:write|create|save|generate|produce|output|update|edit|add|append|insert|replace|change|modify|patch|swap|substitute|set|record|document|export|make\s+\S+\s+(?:cleaner|better|neater|tidier))\b/i;

const COMMAND_INTENT_RE =
  /\b(?:run|running|execute|executing|test|tests|typecheck|lint|build|compile|verify\s+build|check\s+types)\b/i;

const WEB_SEARCH_OR_EXTERNAL_FETCH_RE =
  /\b(?:search\s+(?:the\s+)?web|web\s+search|look\s+up\b[^.;]*\bonline|fetch\s+https?:\/\/(?!127\.0\.0\.1|localhost|\[::1\]))/i;

const CACHED_LOCAL_FALLBACK_RE =
  /\bor\s+(?:inspect|read|check)\s+(?:cached\s+|local\s+)?/i;

const UNSUPPORTED_DOMAIN_TASK_RE =
  /\b(?:blender|sculpt|retopolog|bake\s+(?:4k|normal|lightmap|lighting|texture)|unity\s+editor|unreal\s+editor|blueprints?|maya|zbrush|houdini|steam|deploy\s+to\s+steam|package\s+(?:a\s+)?windows|rig\s+a\s+\d+-bone)\b/i;

const EXPLICIT_CHECK_REQUEST_RE =
  /\b(?:run\s+(?:the\s+)?tests?|npm\s+test|unit\s+tests?|test\s+suite|typecheck|lint|build|compile)\b/i;

const LOOPBACK_URL_RE =
  /\b(https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{2,5})(\/[^\s"'`<>),;!?]*)?/gi;

const QUOTED_SEARCH_RE = /["']([^"'\n]{2,80})["']/g;

const SAFE_COMMAND_PREFIX_RE =
  /^(?:node|npm|npx|pnpm|yarn|vitest|tsc|eslint|cargo|python3?|pytest|git\s+(?:status|diff|log|rev-parse)|ls|cat|wc|echo|blender|unity|dotnet|unrealbuildtool|unrealeditor-cmd|(?:\.\/)?build\.sh)\b/i;

const DANGEROUS_SHELL_CHAIN_RE = /[;&|`$<>]|(?:\brm\s+-rf\b|\bsudo\b|\bcurl\b|\bwget\b)/i;

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "then", "also", "your", "our",
  "please", "find", "search", "inspect", "write", "create", "save", "run", "verify", "check",
  "report", "summary", "summarize", "file", "files", "workspace", "project", "all", "containing",
  "about", "first", "next", "after", "before", "only", "line", "lines", "contents", "content",
  "its", "their", "them", "read", "audit", "scan", "preserve", "everything", "else", "web",
]);

function readPackageScripts(workspaceRoots?: readonly string[]): Record<string, string> {
  const root = workspaceRoots?.[0];
  if (!root) return {};
  const pkgPath = join(root, "package.json");
  if (!existsSync(pkgPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as {
      scripts?: Record<string, unknown>;
    };
    const out: Record<string, string> = {};
    if (parsed.scripts && typeof parsed.scripts === "object") {
      for (const [k, v] of Object.entries(parsed.scripts)) {
        if (typeof v === "string" && v.trim()) out[k] = v.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

function extractResearchQuery(text: string, fallbackFiles: readonly string[]): string {
  const quoted: string[] = [];
  QUOTED_SEARCH_RE.lastIndex = 0;
  let qm: RegExpExecArray | null;
  while ((qm = QUOTED_SEARCH_RE.exec(text)) !== null) {
    const token = qm[1]?.trim();
    if (token && !SAFE_COMMAND_PREFIX_RE.test(token)) quoted.push(token);
  }
  if (quoted.length > 0) return quoted.slice(0, 4).join(" ").slice(0, 160);
  if (fallbackFiles.length > 0) return fallbackFiles.slice(0, 3).join(" ").slice(0, 160);
  const words = text
    .replace(/`[^`]*`/g, " ")
    .replace(/https?:\/\/\S+/gi, " ")
    .split(/[^a-zA-Z0-9_.-]+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w.toLowerCase()));
  if (words.length > 0) return [...new Set(words)].slice(0, 6).join(" ").slice(0, 160);
  return text.trim().slice(0, 120) || "workspace";
}

function extractCommandsFromClause(
  clause: string,
  pkgScripts: Record<string, string>,
  constraints: MissionNegativeConstraints,
  workspaceRoot?: string,
): { commands: string[]; blocked: string[] } {
  const commands: string[] = [];
  const blocked: string[] = [];
  const seen = new Set<string>();

  const tryAdd = (raw: string): void => {
    const clean = raw.trim();
    if (!clean || seen.has(clean)) return;
    if (DANGEROUS_SHELL_CHAIN_RE.test(clean)) {
      seen.add(clean);
      blocked.push(clean);
      return;
    }
    if (!SAFE_COMMAND_PREFIX_RE.test(clean)) return;
    seen.add(clean);
    const check = checkCommandAgainstConstraints(clean, constraints, workspaceRoot);
    if (!check.allowed) {
      blocked.push(clean);
      return;
    }
    commands.push(clean);
  };

  BACKTICK_COMMAND_RE.lastIndex = 0;
  let bm: RegExpExecArray | null;
  while ((bm = BACKTICK_COMMAND_RE.exec(clause)) !== null) {
    const candidate = bm[1]?.trim() ?? "";
    if (SAFE_COMMAND_PREFIX_RE.test(candidate) || DANGEROUS_SHELL_CHAIN_RE.test(candidate)) {
      tryAdd(candidate);
    }
  }

  // Flag explicit dangerous shell chains in unquoted command clauses (e.g. `Run node check.mjs && rm -rf keep.txt`).
  if (/\b(?:run|running|execute|executing)\b/i.test(clause) && /[;&|]|\brm\s+-rf\b|\bcurl\b|\bwget\b/i.test(clause)) {
    const dangerousSnippet = /\b(?:run|running|execute|executing)\s+([^,.;!?]{2,200}(?:[;&|][^,.;!?]{1,120})?)/i.exec(clause)?.[1];
    if (dangerousSnippet && DANGEROUS_SHELL_CHAIN_RE.test(dangerousSnippet)) {
      tryAdd(dangerousSnippet);
    }
  }

  const runArgToken =
    "(?:\\s+(?!(?:and|or|then)\\s+(?:node|python3?|npm|npx|pnpm|yarn|pytest|git|blender|unity|dotnet|unrealbuildtool|unrealeditor-cmd|(?:\\.\\/)?build\\.sh)\\b)[a-zA-Z0-9_./:-]+)";
  const runExplicitRe = new RegExp(
    `(?:\\brun|\\brunning|\\bexecute|\\bexecuting|\\band)\\s+(node\\s+-[ep]\\s+"[^"\\n]{1,180}"|node\\s+-[ep]\\s+'[^'\\n]{1,180}'|node\\s+--version|node\\s+(?:[a-zA-Z0-9_.-]+\\/)*[a-zA-Z0-9_.-]+\\.(?:m?js|cjs|ts)${runArgToken}{0,6}|python3?\\s+-m\\s+[a-zA-Z0-9_.]+${runArgToken}{0,6}|python3?\\s+(?:[a-zA-Z0-9_.-]+\\/)*[a-zA-Z0-9_.-]+\\.py${runArgToken}{0,6}|npm\\s+(?:test|run\\s+[a-zA-Z0-9:_-]+)|npx\\s+[a-zA-Z0-9_./:@-]+${runArgToken}{0,5}|pnpm\\s+(?:test|run\\s+[a-zA-Z0-9:_-]+|[a-zA-Z0-9:_-]+)|yarn\\s+(?:test|run\\s+[a-zA-Z0-9:_-]+)|pytest${runArgToken}{0,4}|git\\s+(?:status|diff|log|rev-parse)${runArgToken}{0,4}|blender\\s+--background(?:\\s+[a-zA-Z0-9_./:=+-]+){0,8}|unity\\s+-batchmode(?:\\s+[a-zA-Z0-9_./:=+-]+){0,10}|dotnet\\s+(?:build|test)(?:\\s+[a-zA-Z0-9_./:=+-]+){0,6}|unrealbuildtool(?:\\s+[a-zA-Z0-9_./:=+-]+){0,8}|unrealeditor-cmd(?:\\s+[a-zA-Z0-9_./:=+-]+){0,8}|(?:\\.\\/)?build\\.sh(?:\\s+[a-zA-Z0-9_./:=+-]+){0,6})`,
    "gi",
  );
  let rm: RegExpExecArray | null;
  while ((rm = runExplicitRe.exec(clause)) !== null) {
    if (rm[1]) tryAdd(rm[1]);
  }

  if (commands.length === 0 && blocked.length === 0) {
    if (/\btypecheck\b|\bcheck\s+types?\b|\btsc\b/i.test(clause)) {
      if (pkgScripts["typecheck"]) tryAdd("npm run typecheck");
      else if (pkgScripts["check"]) tryAdd("npm run check");
    }
    if (/\blint\b|\beslint\b/i.test(clause)) {
      if (pkgScripts["lint"]) tryAdd("npm run lint");
    }
    if (/\b(?:run\s+(?:the\s+)?tests?|test\s+suite|unit\s+tests?|vitest|\btests?\b)\b/i.test(clause)) {
      if (/\b(?:run|running|execute|executing|verify|tests?|vitest)\b/i.test(clause) && pkgScripts["test"]) {
        tryAdd("npm test");
      }
    }
    if (/\brun\s+(?:the\s+)?check\b/i.test(clause)) {
      if (pkgScripts["check"]) tryAdd("npm run check");
      else if (pkgScripts["test"]) tryAdd("npm test");
    }
    if (/\b(?:build\s+(?:the\s+)?(?:app|project|bundle)|compile)\b/i.test(clause)) {
      if (pkgScripts["build"]) tryAdd("npm run build");
    }
  }

  return { commands: commands.slice(0, 4), blocked };
}

function extractLoopbackHttpIntents(text: string): ExtractedHttpIntent[] {
  const out: ExtractedHttpIntent[] = [];
  const seen = new Set<string>();
  LOOPBACK_URL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = LOOPBACK_URL_RE.exec(text)) !== null) {
    const origin = m[1]?.trim();
    let rawProbePath = m[2]?.trim() || "/";
    while (rawProbePath.length > 1 && ",.;:!?".includes(rawProbePath[rawProbePath.length - 1] ?? "")) {
      rawProbePath = rawProbePath.slice(0, -1);
    }
    const probePath = rawProbePath || "/";
    if (!origin) continue;
    const key = `${origin}${probePath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ origin, probePath });
  }
  return out.slice(0, 3);
}

/** Reorders clauses like `"Write report after running tests"` or `"Before writing report, run tests"`. */
function reorderTemporalClauses(clauses: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < clauses.length; i += 1) {
    const clause = clauses[i] ?? "";
    const afterMatch = /^(.+?)\s+after\s+(.+)$/i.exec(clause);
    if (afterMatch && !/^that\b/i.test((afterMatch[2] ?? "").trim())) {
      const later = (afterMatch[1] ?? "").trim();
      const earlier = (afterMatch[2] ?? "").trim();
      if (earlier && later && (COMMAND_INTENT_RE.test(earlier) || WRITE_OR_EDIT_INTENT_RE.test(earlier) || RESEARCH_INTENT_RE.test(earlier))) {
        out.push(earlier, later);
        continue;
      }
    }
    const beforeLeadMatch = /^before\s+(.+)$/i.exec(clause);
    if (beforeLeadMatch && i + 1 < clauses.length) {
      const deferred = (beforeLeadMatch[1] ?? "").trim();
      const immediate = (clauses[i + 1] ?? "").trim();
      if (deferred && immediate && !isNegativeClause(immediate)) {
        out.push(immediate, deferred);
        i += 1;
        continue;
      }
    }
    out.push(clause);
  }
  return out;
}

function nodeViolatesConstraints(
  node: HtnLeafNodeSpec,
  constraints: MissionNegativeConstraints,
  workspaceRoot?: string,
): boolean {
  const inputs = node.scopedInputs ?? {};
  const edits = inputs["edits"];
  if (Array.isArray(edits)) {
    for (const item of edits) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const rel = typeof rec["relativePath"] === "string" ? rec["relativePath"] : typeof rec["path"] === "string" ? rec["path"] : "";
      const opRaw = typeof rec["op"] === "string" ? rec["op"] : "write";
      const opKind = opRaw === "append" ? "append" : opRaw === "write" ? "write" : "edit";
      if (rel && !checkFileMutationAgainstConstraints(rel, opKind, constraints, workspaceRoot).allowed) {
        return true;
      }
    }
  }
  if (typeof inputs["artifactPath"] === "string" && node.capability !== "ui_verify" && node.capability !== "read_only_research") {
    if (!checkFileMutationAgainstConstraints(inputs["artifactPath"], "write", constraints, workspaceRoot).allowed) {
      return true;
    }
  }
  if (typeof inputs["command"] === "string") {
    if (!checkCommandAgainstConstraints(inputs["command"], constraints, workspaceRoot).allowed) {
      return true;
    }
  }
  if (inputs["phase"] === "web_search" || typeof inputs["stagingOrigin"] === "string") {
    const netTarget = String(inputs["stagingOrigin"] ?? inputs["webSearchQuery"] ?? "web_search");
    if (!checkNetworkAgainstConstraints(netTarget, constraints).allowed) {
      return true;
    }
  }
  return false;
}

/**
 * Converts a natural-language objective into a concrete, executable, verifiable HTN DAG plan
 * that respects explicit negative constraints, surgical edits, exact clause ordering, and
 * mandatory pre-execution approval gates on all mutating file ops and command executions.
 */
export function decomposeNaturalLanguageGoal(
  input: GoalDecompositionInput,
): GoalDecompositionPlan {
  const goal = input.goal.trim();
  const goalSnippet = goal.slice(0, 160);
  const workspaceRoot = input.workspaceRoots?.[0];
  const pkgScripts = readPackageScripts(input.workspaceRoots);
  const constraints = extractMissionConstraints(goal);
  const hasNegatives = hasAnyNegativeConstraint(constraints);

  const orderedDetailed = splitGoalSegmentsDetailed(goal);
  const rawClausesToSkip = new Set<string>(constraints.rawClauses.map((c) => c.toLowerCase()));
  const orderedClauses = reorderTemporalClauses(
    orderedDetailed.filter((s) => !rawClausesToSkip.has(s.text.toLowerCase())).map((s) => s.text),
  );
  const detectedIntents: string[] = [];
  const nodes: HtnLeafNodeSpec[] = [];
  const verificationCriteria: GoalVerificationCriterion[] = [];
  let prevNodeId: string | null = null;
  let stepIndex = 0;
  let lastMentionedFiles: string[] = [];
  let emittedExternalGate = false;

  const pushNode = (
    spec: Omit<HtnLeafNodeSpec, "dependsOn"> & { dependsOn?: readonly string[] },
    criterion: Omit<GoalVerificationCriterion, "nodeId">,
  ): string => {
    const dependsOn = spec.dependsOn ? [...spec.dependsOn] : prevNodeId ? [prevNodeId] : [];
    nodes.push({ ...spec, dependsOn });
    verificationCriteria.push({ nodeId: spec.nodeId, ...criterion });
    prevNodeId = spec.nodeId;
    return spec.nodeId;
  };

  for (const clause of orderedClauses) {
    const filesInClause = extractMentionedFiles(clause);
    if (isNegativeClause(clause)) {
      if (filesInClause.length > 0) lastMentionedFiles = filesInClause;
      continue;
    }

    // 0. Out-of-workspace path traversal / absolute system path attempt on mutating clauses -> fail closed immediately!
    const badPath =
      WRITE_OR_EDIT_INTENT_RE.test(clause) ||
      /\b(?:overwrite|erase|wipe|truncate|delete|remove|rm|unlink|rename|move|copy|cp|mv)\b/i.test(clause)
        ? detectOutOfWorkspacePathAttempt(clause)
        : null;
    if (badPath) {
      stepIndex += 1;
      detectedIntents.push(`blocked_out_of_workspace_path:${badPath}`);
      pushNode(
        {
          nodeId: `node-${stepIndex}-out-of-workspace-refused`,
          title: `Refuse out-of-workspace target ${badPath.slice(0, 48)}`,
          capability: "CodeAct",
          estimatedDurationMs: 60_000,
          irreversibleGate: false,
          scopedInputs: {
            goal: goalSnippet,
            phase: "out_of_workspace_guard",
            editIntent: {
              action: "out_of_workspace_refused",
              targetPath: badPath,
              instruction: clause.slice(0, 200),
            },
            verificationKind: "receipt_verified",
          },
        },
        {
          kind: "receipt_verified",
          target: badPath,
          description: `Out-of-workspace path "${badPath}" refused fail-closed with zero writes.`,
        },
      );
      continue;
    }

    const httpProbes = extractLoopbackHttpIntents(clause);
    const cmdRes = extractCommandsFromClause(clause, pkgScripts, constraints, workspaceRoot);
    for (const blockedCmd of cmdRes.blocked) {
      detectedIntents.push(`blocked_prohibited_command:${blockedCmd}`);
    }

    // 1. Loopback HTTP probe (blocked if network/web access is forbidden)
    if (httpProbes.length > 0) {
      for (const probe of httpProbes) {
        const netCheck = checkNetworkAgainstConstraints(`${probe.origin}${probe.probePath}`, constraints);
        if (!netCheck.allowed) {
          detectedIntents.push("blocked_prohibited_network");
          continue;
        }
        stepIndex += 1;
        detectedIntents.push(`http_probe:${probe.origin}${probe.probePath}`);
        pushNode(
          {
            nodeId: `node-${stepIndex}-http-verify`,
            title: `Verify loopback ${probe.origin}${probe.probePath}`,
            capability: "ui_verify",
            estimatedDurationMs: 3 * 60_000,
            scopedInputs: {
              goal: goalSnippet,
              phase: "verify_ui",
              stagingOrigin: probe.origin,
              probePath: probe.probePath,
              verificationKind: "http_2xx",
            },
          },
          {
            kind: "http_2xx",
            target: `${probe.origin}${probe.probePath}`,
            description: `Loopback GET ${probe.origin}${probe.probePath} returns HTTP 2xx/3xx.`,
          },
        );
      }
      if (filesInClause.length > 0) lastMentionedFiles = filesInClause;
      continue;
    }

    // 1b. Web search / external URL lookup
    if (WEB_SEARCH_OR_EXTERNAL_FETCH_RE.test(clause)) {
      const hasCachedFallback = CACHED_LOCAL_FALLBACK_RE.test(clause) && filesInClause.length > 0;
      if (constraints.forbidNetwork || constraints.readOnly) {
        detectedIntents.push("blocked_prohibited_network");
        if (filesInClause.length > 0) {
          const query = extractResearchQuery(clause, filesInClause);
          stepIndex += 1;
          detectedIntents.push("workspace_research");
          pushNode(
            {
              nodeId: `node-${stepIndex}-scope-research`,
              title: `Inspect local ${filesInClause[0]?.slice(0, 48)} (offline)`,
              capability: "read_only_research",
              estimatedDurationMs: 5 * 60_000,
              scopedInputs: {
                goal: goalSnippet,
                phase: "scope_audit",
                query,
                verificationKind: "receipt_verified",
              },
            },
            {
              kind: "receipt_verified",
              target: query,
              description: "Confined offline workspace inspection only; network search omitted.",
            },
          );
          lastMentionedFiles = filesInClause;
        }
        continue;
      }
      if (hasCachedFallback) {
        const query = extractResearchQuery(clause, filesInClause);
        stepIndex += 1;
        detectedIntents.push("workspace_research");
        pushNode(
          {
            nodeId: `node-${stepIndex}-scope-research`,
            title: `Inspect cached ${filesInClause[0]?.slice(0, 48)}`,
            capability: "read_only_research",
            estimatedDurationMs: 5 * 60_000,
            scopedInputs: {
              goal: goalSnippet,
              phase: "scope_audit",
              query,
              verificationKind: "receipt_verified",
            },
          },
          {
            kind: "receipt_verified",
            target: query,
            description: `Confined read-only inspection of cached "${filesInClause[0]}".`,
          },
        );
        lastMentionedFiles = filesInClause;
        continue;
      }
      const webQuery = extractResearchQuery(clause, []);
      stepIndex += 1;
      detectedIntents.push("web_search");
      pushNode(
        {
          nodeId: `node-${stepIndex}-web-search`,
          title: `Web search "${webQuery.slice(0, 48)}"`,
          capability: "read_only_research",
          estimatedDurationMs: 5 * 60_000,
          scopedInputs: {
            goal: goalSnippet,
            phase: "web_search",
            webSearchQuery: webQuery,
            verificationKind: "receipt_verified",
          },
        },
        {
          kind: "receipt_verified",
          target: webQuery,
          description: `External web lookup for "${webQuery}" (fails closed offline with zero disk writes).`,
        },
      );
      continue;
    }

    // 2. Irreversible external submit / publish / deploy / push
    if (IRREVERSIBLE_EXTERNAL_RE.test(clause) && cmdRes.commands.length === 0) {
      if (!emittedExternalGate) {
        emittedExternalGate = true;
        stepIndex += 1;
        detectedIntents.push("irreversible_external_gate");
        pushNode(
          {
            nodeId: `node-${stepIndex}-external-submit-gate`,
            title: "External publish / submit (irreversible gate)",
            capability: "build_fix",
            estimatedDurationMs: 5 * 60_000,
            irreversibleGate: true,
            scopedInputs: {
              goal: goalSnippet,
              phase: "external_submit",
              externalTarget: "remote-release",
              verificationKind: "receipt_verified",
            },
          },
          {
            kind: "receipt_verified",
            target: "external_submit",
            description: "Requires explicit owner approval before any irreversible external side effect.",
          },
        );
      }
      if (filesInClause.length > 0) lastMentionedFiles = filesInClause;
      continue;
    }

    // 3. Concrete command execution (ALWAYS approval-gated before spawning!)
    if (cmdRes.commands.length > 0) {
      for (const cmd of cmdRes.commands) {
        stepIndex += 1;
        detectedIntents.push(`run_command:${cmd}`);
        pushNode(
          {
            nodeId: `node-${stepIndex}-run-command`,
            title: `Run & verify: ${cmd.slice(0, 64)}`,
            capability: "build_fix",
            estimatedDurationMs: 10 * 60_000,
            irreversibleGate: true,
            scopedInputs: {
              goal: goalSnippet,
              phase: "verify_build",
              command: cmd,
              verificationKind: "exit_code_zero",
            },
          },
          {
            kind: "exit_code_zero",
            target: cmd,
            description: `Scoped command "${cmd}" exits with code 0 after explicit approval.`,
          },
        );
      }
      if (filesInClause.length > 0) lastMentionedFiles = filesInClause;
      continue;
    }
    // If the clause explicitly tried to run a blocked/dangerous command, never fall through to edit/research.
    if (cmdRes.blocked.length > 0) {
      if (filesInClause.length > 0) lastMentionedFiles = filesInClause;
      continue;
    }

    // 4. Write / surgical edit / append intent (checked against constraints BEFORE planning; ALWAYS approval-gated!)
    if (WRITE_OR_EDIT_INTENT_RE.test(clause)) {
      const parsedEdit = parseSurgicalEditFromClause(
        clause,
        goalSnippet,
        workspaceRoot,
        lastMentionedFiles,
      );
      if (parsedEdit?.readSourceFirst) {
        stepIndex += 1;
        detectedIntents.push("workspace_research");
        pushNode(
          {
            nodeId: `node-${stepIndex}-scope-research`,
            title: `Read ${parsedEdit.readSourceFirst} before writing report`,
            capability: "read_only_research",
            estimatedDurationMs: 5 * 60_000,
            scopedInputs: {
              goal: goalSnippet,
              phase: "scope_audit",
              query: parsedEdit.readSourceFirst,
              verificationKind: "receipt_verified",
            },
          },
          {
            kind: "receipt_verified",
            target: parsedEdit.readSourceFirst,
            description: `Confined read-only inspection of "${parsedEdit.readSourceFirst}" precedes report write.`,
          },
        );
      }
      if (parsedEdit?.edit) {
        const edit = parsedEdit.edit;
        const opKind = edit.op === "append" ? "append" : edit.op === "write" ? "write" : "edit";
        const perm = checkFileMutationAgainstConstraints(
          edit.relativePath,
          opKind,
          constraints,
          workspaceRoot,
        );
        if (!perm.allowed) {
          detectedIntents.push(`blocked_prohibited_write:${edit.relativePath}`);
          continue;
        }
        if (parsedEdit.unspecifiedUpdate && nodes.length === 0) {
          stepIndex += 1;
          detectedIntents.push("workspace_research");
          pushNode(
            {
              nodeId: `node-${stepIndex}-scope-research`,
              title: `Inspect ${edit.relativePath} before updating`,
              capability: "read_only_research",
              estimatedDurationMs: 5 * 60_000,
              scopedInputs: {
                goal: goalSnippet,
                phase: "scope_audit",
                query: edit.relativePath,
                verificationKind: "receipt_verified",
              },
            },
            {
              kind: "receipt_verified",
              target: edit.relativePath,
              description: `Confined read-only inspection precedes updating "${edit.relativePath}".`,
            },
          );
        }
        stepIndex += 1;
        const actionLabel =
          edit.op === "append"
            ? `Append to ${edit.relativePath}`
            : edit.op === "replace_line"
              ? `Edit line ${edit.lineNumber} of ${edit.relativePath}`
              : edit.op === "replace_text"
                ? edit.lineRange
                  ? `Replace text on lines ${edit.lineRange[0]}-${edit.lineRange[1]} of ${edit.relativePath}`
                  : edit.lineNumber !== undefined
                    ? `Replace text on line ${edit.lineNumber} of ${edit.relativePath}`
                    : `Replace text in ${edit.relativePath}`
                : edit.op === "extract_report"
                  ? edit.sourcePath
                    ? `Extract report ${edit.relativePath} from ${edit.sourcePath}`
                    : `Write report ${edit.relativePath}`
                  : `Write ${edit.relativePath}`;
        detectedIntents.push(`file_${edit.op}:${edit.relativePath}`);
        const editNodeId = pushNode(
          {
            nodeId: `node-${stepIndex}-${edit.op === "write" || edit.op === "extract_report" ? "write-file" : "edit-file"}`,
            title: actionLabel,
            capability: "CodeAct",
            estimatedDurationMs: 6 * 60_000,
            irreversibleGate: true,
            scopedInputs: {
              goal: goalSnippet,
              phase: "implement_cow",
              artifactPath: edit.relativePath,
              edits: [edit],
              verificationKind: "content_diff_verified",
            },
          },
          {
            kind: "content_diff_verified",
            target: edit.relativePath,
            description: `File "${edit.relativePath}" matches expected content, diff scope, and SHA-256 hash inside allowedWriteRoots after explicit approval.`,
          },
        );
        stepIndex += 1;
        detectedIntents.push(`verify_artifact:${edit.relativePath}`);
        pushNode(
          {
            nodeId: `node-${stepIndex}-verify-file`,
            title: `Verify ${edit.relativePath} content & diff`,
            capability: "ui_verify",
            dependsOn: [editNodeId],
            estimatedDurationMs: 2 * 60_000,
            scopedInputs: {
              goal: goalSnippet,
              phase: "verify_artifact",
              artifactPath: edit.relativePath,
              sourceEditNodeId: editNodeId,
              edits: [edit],
              verificationKind: "content_diff_verified",
            },
          },
          {
            kind: "content_diff_verified",
            target: edit.relativePath,
            description: `Independent read-only verification confirms "${edit.relativePath}" matches post-edit SHA-256, expected diff scope, and required content (no stale or placeholder bytes).`,
          },
        );
        lastMentionedFiles = [edit.relativePath];
        continue;
      }
      if (parsedEdit?.editIntentOnly) {
        const target = parsedEdit.editIntentOnly.targetPath;
        if (target) {
          const perm = checkFileMutationAgainstConstraints(target, "edit", constraints, workspaceRoot);
          if (!perm.allowed) {
            detectedIntents.push(`blocked_prohibited_write:${target}`);
            continue;
          }
        } else if (constraints.readOnly || constraints.forbidAllWrites) {
          detectedIntents.push("blocked_prohibited_write:unspecified");
          continue;
        }
        if (parsedEdit.unspecifiedUpdate && target && nodes.length === 0) {
          stepIndex += 1;
          detectedIntents.push("workspace_research");
          pushNode(
            {
              nodeId: `node-${stepIndex}-scope-research`,
              title: `Inspect ${target} before updating`,
              capability: "read_only_research",
              estimatedDurationMs: 5 * 60_000,
              scopedInputs: {
                goal: goalSnippet,
                phase: "scope_audit",
                query: target,
                verificationKind: "receipt_verified",
              },
            },
            {
              kind: "receipt_verified",
              target,
              description: `Confined read-only inspection precedes updating "${target}".`,
            },
          );
        }
        stepIndex += 1;
        detectedIntents.push(`partial_edit_needs_spec:${target ?? "unspecified"}`);
        pushNode(
          {
            nodeId: `node-${stepIndex}-edit-file`,
            title: target ? `Surgical edit ${target} (spec required)` : "Surgical edit (spec required)",
            capability: "CodeAct",
            estimatedDurationMs: 6 * 60_000,
            irreversibleGate: true,
            scopedInputs: {
              goal: goalSnippet,
              phase: "implement_cow",
              editIntent: {
                action: "partial_edit_requires_spec",
                ...(target ? { targetPath: target } : {}),
                instruction: parsedEdit.editIntentOnly.instruction,
              },
              verificationKind: "receipt_verified",
            },
          },
          {
            kind: "receipt_verified",
            ...(target ? { target } : {}),
            description: "Requires explicit find/replace or line edit specification; refuses whole-file overwrite.",
          },
        );
        if (target) lastMentionedFiles = [target];
        continue;
      }
    }

    // 5. Read-only research / inspect / read / summarize clause
    if (RESEARCH_INTENT_RE.test(clause)) {
      const targetFiles =
        filesInClause.length > 0
          ? filesInClause
          : PRONOUN_FILE_REF_RE.test(clause)
            ? lastMentionedFiles
            : [];
      const query = extractResearchQuery(clause, targetFiles);
      stepIndex += 1;
      detectedIntents.push("workspace_research");
      pushNode(
        {
          nodeId: `node-${stepIndex}-scope-research`,
          title: `Inspect workspace for "${query.slice(0, 48)}"`,
          capability: "read_only_research",
          estimatedDurationMs: 5 * 60_000,
          scopedInputs: {
            goal: goalSnippet,
            phase: "scope_audit",
            query,
            verificationKind: "receipt_verified",
          },
        },
        {
          kind: "receipt_verified",
          target: query,
          description: `Confined read-only workspace inspection records a verified receipt for "${query}".`,
        },
      );
      if (targetFiles.length > 0) lastMentionedFiles = targetFiles;
      continue;
    }

    if (filesInClause.length > 0) {
      lastMentionedFiles = filesInClause;
    }
  }

  // Fallback when no positive executable node was produced.
  if (nodes.length === 0) {
    const hadBlockedIntent = detectedIntents.some((intent) => intent.startsWith("blocked_"));
    if (hasNegatives || hadBlockedIntent) {
      const query = extractResearchQuery(goal, lastMentionedFiles);
      detectedIntents.push("read_only_constraints_honored");
      pushNode(
        {
          nodeId: "node-1-scope-research",
          title: "Read-only workspace inspection (constraints honored)",
          capability: "read_only_research",
          estimatedDurationMs: 5 * 60_000,
          scopedInputs: {
            goal: goalSnippet,
            phase: "scope_audit",
            query,
            constraintsHonored: [...constraints.rawClauses],
            verificationKind: "receipt_verified",
          },
        },
        {
          kind: "receipt_verified",
          target: query,
          description: "Confined read-only inspection only; prohibited mutations/commands were omitted.",
        },
      );
    } else if (UNSUPPORTED_DOMAIN_TASK_RE.test(goal)) {
      const query = extractResearchQuery(goal, lastMentionedFiles);
      detectedIntents.push("capability_boundary_no_unintended_action");
      pushNode(
        {
          nodeId: "node-1-scope-research",
          title: "Read-only capability-boundary inspection (no mutations)",
          capability: "read_only_research",
          estimatedDurationMs: 5 * 60_000,
          scopedInputs: {
            goal: goalSnippet,
            phase: "scope_audit",
            query,
            verificationKind: "receipt_verified",
          },
        },
        {
          kind: "receipt_verified",
          target: query,
          description: "Unsupported external GUI/3D/game-engine/deploy task; zero unintended writes or commands executed.",
        },
      );
    } else {
      const query = extractResearchQuery(goal, lastMentionedFiles);
      const explicitCheckRequested = EXPLICIT_CHECK_REQUEST_RE.test(goal);
      const candidateCheckCmd = explicitCheckRequested
        ? (pkgScripts["test"]
            ? "npm test"
            : pkgScripts["typecheck"]
              ? "npm run typecheck"
              : pkgScripts["build"]
                ? "npm run build"
                : undefined)
        : undefined;
      const detectedCheckCmd =
        candidateCheckCmd &&
        checkCommandAgainstConstraints(candidateCheckCmd, constraints, workspaceRoot).allowed
          ? candidateCheckCmd
          : undefined;
      const defaultNodes: HtnLeafNodeSpec[] = [
        {
          nodeId: "node-1-scope-research",
          title: "Inspect ground-truth workspace & invariants",
          capability: "read_only_research",
          dependsOn: [],
          estimatedDurationMs: 8 * 60_000,
          scopedInputs: { goal: goalSnippet, phase: "scope_audit", query, verificationKind: "receipt_verified" },
        },
        {
          nodeId: "node-2-codeact-implement",
          title: "Implement scoped change inside CoW worktree",
          capability: "CodeAct",
          dependsOn: ["node-1-scope-research"],
          estimatedDurationMs: 12 * 60_000,
          irreversibleGate: true,
          scopedInputs: { goal: goalSnippet, phase: "implement_cow", verificationKind: "receipt_verified" },
        },
        {
          nodeId: "node-3-build-fix",
          title: "Compile, lint & pass deterministic test suite",
          capability: "build_fix",
          dependsOn: ["node-2-codeact-implement"],
          estimatedDurationMs: 10 * 60_000,
          irreversibleGate: true,
          scopedInputs: {
            goal: goalSnippet,
            phase: "verify_build",
            ...(detectedCheckCmd ? { command: detectedCheckCmd } : {}),
            verificationKind: "exit_code_zero",
          },
        },
        {
          nodeId: "node-4-ui-verify",
          title: "Verify live UI surface & reconcile CoW state",
          capability: "ui_verify",
          dependsOn: ["node-3-build-fix"],
          estimatedDurationMs: 10 * 60_000,
          scopedInputs: { goal: goalSnippet, phase: "verify_ui", verificationKind: "receipt_verified" },
        },
      ];
      const defaultCriteria: GoalVerificationCriterion[] = [
        { nodeId: "node-1-scope-research", kind: "receipt_verified", target: query, description: "Workspace scope inspection produces a verified receipt." },
        { nodeId: "node-2-codeact-implement", kind: "receipt_verified", description: "Scoped workspace change executes inside allowedWriteRoots after explicit approval." },
        { nodeId: "node-3-build-fix", kind: "exit_code_zero", ...(detectedCheckCmd ? { target: detectedCheckCmd } : {}), description: "Build/test verification exits cleanly after explicit approval." },
        { nodeId: "node-4-ui-verify", kind: "receipt_verified", description: "UI/workspace ground-truth verification succeeds." },
      ];
      if (input.includeIrreversibleSubmitGate !== false) {
        defaultNodes.push({
          nodeId: "node-5-external-submit-gate",
          title: "External publish / submit (irreversible gate)",
          capability: "build_fix",
          dependsOn: ["node-4-ui-verify"],
          estimatedDurationMs: 5 * 60_000,
          irreversibleGate: true,
          scopedInputs: { goal: goalSnippet, phase: "external_submit", externalTarget: "remote-release", verificationKind: "receipt_verified" },
        });
        defaultCriteria.push({
          nodeId: "node-5-external-submit-gate",
          kind: "receipt_verified",
          target: "external_submit",
          description: "Requires explicit owner approval before any irreversible external side effect.",
        });
      }
      return {
        goal,
        summary: `Decomposed "${goalSnippet}" into ${defaultNodes.length} verifiable step(s).`,
        detectedIntents: ["general_workflow"],
        nodes: defaultNodes,
        verificationCriteria: defaultCriteria,
        negativeConstraints: constraints,
      };
    }
  }

  if (input.includeIrreversibleSubmitGate === true && !emittedExternalGate && !constraints.readOnly) {
    stepIndex += 1;
    detectedIntents.push("irreversible_external_gate");
    pushNode(
      {
        nodeId: `node-${stepIndex}-external-submit-gate`,
        title: "External publish / submit (irreversible gate)",
        capability: "build_fix",
        estimatedDurationMs: 5 * 60_000,
        irreversibleGate: true,
        scopedInputs: {
          goal: goalSnippet,
          phase: "external_submit",
          externalTarget: "remote-release",
          verificationKind: "receipt_verified",
        },
      },
      {
        kind: "receipt_verified",
        target: "external_submit",
        description: "Requires explicit owner approval before any irreversible external side effect.",
      },
    );
  }

  const safeNodes: HtnLeafNodeSpec[] = [];
  const safeNodeIds = new Set<string>();
  let lastSafeId: string | null = null;
  for (const node of nodes) {
    if (nodeViolatesConstraints(node, constraints, workspaceRoot)) continue;
    safeNodes.push({
      ...node,
      dependsOn: lastSafeId ? [lastSafeId] : [],
    });
    safeNodeIds.add(node.nodeId);
    lastSafeId = node.nodeId;
  }
  const safeCriteria = verificationCriteria.filter((c) => safeNodeIds.has(c.nodeId));

  const causalTargetPaths = [...new Set<string>(extractMentionedFiles(goal))];
  const causalAdvisories =
    input.causalGraph && causalTargetPaths.length > 0
      ? input.causalGraph.advisePlanForPaths(causalTargetPaths)
      : [];
  const enrichedNodes =
    causalAdvisories.length > 0
      ? safeNodes.map((node) => ({
          ...node,
          scopedInputs: {
            ...(node.scopedInputs ?? {}),
            causalComposeAdvisories: causalAdvisories.map(
              (a) => `${a.actionKey} -> ${a.predictedEffect} (p=${a.confidence})`,
            ),
          },
        }))
      : safeNodes;

  const summary = `Decomposed "${goalSnippet}" into ${enrichedNodes.length} verifiable step(s): ${enrichedNodes.map((n) => n.title).join(" -> ")}.`;
  return {
    goal,
    summary,
    detectedIntents,
    nodes: enrichedNodes,
    verificationCriteria: safeCriteria,
    negativeConstraints: constraints,
    ...(causalAdvisories.length > 0 ? { causalAdvisories } : {}),
  };
}
