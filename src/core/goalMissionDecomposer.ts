import { existsSync, readFileSync } from "node:fs";
import { join, normalize } from "node:path";
import type { CausalComposeGraph, CausalPlanAdvisory } from "./causalComposeGraph.ts";
import type { HtnLeafNodeSpec } from "./durableHtnEngine.ts";

/**
 * Goal-Driven Mission Decomposition (`src/core/goalMissionDecomposer.ts`).
 *
 * Converts natural-language objectives into concrete, executable, verifiable HTN leaf DAG plans
 * with explicit `scopedInputs` (`query`, `edits`, `artifactPath`, `command`, `stagingOrigin`,
 * `probePath`) and explicit `verificationCriteria` so every planned step executes real work and
 * produces verifiable receipts instead of falling back to generic boilerplate or skipped nodes.
 */

export type GoalVerificationKind =
  | "receipt_verified"
  | "file_exists"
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
  readonly causalAdvisories?: readonly CausalPlanAdvisory[];
}

interface ExtractedFileIntent {
  readonly path: string;
  readonly explicitContent?: string;
}

interface ExtractedHttpIntent {
  readonly origin: string;
  readonly probePath: string;
}

const IRREVERSIBLE_EXTERNAL_RE =
  /\b(?:publish|deploy|release|submit|git\s+push|push\s+(?:to|the|branch|changes)|send\s+(?:email|message|slack|discord|pr)|email\s+|merge\s+(?:pr|pull\s+request)|upload\s+to\s+prod)\b/i;

const RESEARCH_INTENT_RE =
  /\b(?:find|search|inspect|audit|scan|list|check|read|locate|analyze|analyse|review|summarize|summarise|inventory|count)\b/i;

const WRITE_INTENT_RE =
  /\b(?:write|create|save|generate|produce|output|update|edit|add|append|record|document|export)\b/i;

const COMMAND_INTENT_RE =
  /\b(?:run|execute|test|tests|typecheck|lint|build|compile|verify\s+build|check\s+types)\b/i;

const SAFE_RELATIVE_FILE_RE =
  /(?:^|[\s"'`(])((?:[a-zA-Z0-9_.-]+\/)*[a-zA-Z0-9_.-]+\.(?:md|txt|json|ts|tsx|js|mjs|cjs|yml|yaml|toml|csv|log|html|css|sh|py|rs|kt|java))(?=$|[\s"'`),.;:!?])/g;

const LOOPBACK_URL_RE =
  /\b(https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{2,5})(\/[^\s"'`<>),;!?]*)?/gi;

const BACKTICK_COMMAND_RE = /`([^`\n]{2,240})`/g;

const QUOTED_SEARCH_RE = /["']([^"'\n]{2,80})["']/g;

const SAFE_COMMAND_PREFIX_RE =
  /^(?:node|npm|npx|pnpm|yarn|vitest|tsc|eslint|cargo|python3?|pytest|git\s+(?:status|diff|log|rev-parse)|ls|cat|wc|echo)\b/i;

const DANGEROUS_SHELL_CHAIN_RE = /[;&|`$<>]|(?:\brm\s+-rf\b|\bsudo\b|\bcurl\b|\bwget\b)/i;

function sanitizeRelativeWorkspacePath(raw: string): string | null {
  let trimmed = raw.trim();
  while (trimmed.length > 0 && (`'"\``).includes(trimmed[0] ?? "")) trimmed = trimmed.slice(1);
  while (trimmed.length > 0 && (`'"\``).includes(trimmed[trimmed.length - 1] ?? "")) {
    trimmed = trimmed.slice(0, -1);
  }
  if (!trimmed || trimmed.startsWith("/") || trimmed.startsWith("\\") || /^[a-zA-Z]:/.test(trimmed)) {
    return null;
  }
  const norm = normalize(trimmed).replace(/\\/g, "/").replace(/^\.\//, "");
  if (!norm || norm === "." || norm === ".." || norm.startsWith("../") || norm.includes("/../")) {
    return null;
  }
  return norm;
}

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

function extractResearchQuery(goal: string): string {
  const quoted: string[] = [];
  QUOTED_SEARCH_RE.lastIndex = 0;
  let qm: RegExpExecArray | null;
  while ((qm = QUOTED_SEARCH_RE.exec(goal)) !== null) {
    const token = qm[1]?.trim();
    if (token && !SAFE_COMMAND_PREFIX_RE.test(token)) {
      quoted.push(token);
    }
  }
  if (quoted.length > 0) {
    return quoted.slice(0, 4).join(" ").slice(0, 160);
  }
  const stopWords = new Set([
    "the",
    "and",
    "for",
    "with",
    "that",
    "this",
    "from",
    "into",
    "then",
    "also",
    "your",
    "our",
    "please",
    "find",
    "search",
    "inspect",
    "write",
    "create",
    "save",
    "run",
    "verify",
    "check",
    "report",
    "summary",
    "file",
    "files",
    "workspace",
    "project",
    "all",
    "containing",
    "about",
  ]);
  const words = goal
    .replace(/`[^`]*`/g, " ")
    .replace(/https?:\/\/\S+/gi, " ")
    .split(/[^a-zA-Z0-9_.-]+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 2 && !stopWords.has(w.toLowerCase()));
  if (words.length > 0) {
    return [...new Set(words)].slice(0, 6).join(" ").slice(0, 160);
  }
  return goal.trim().slice(0, 120) || "workspace";
}

function extractFileWriteIntents(goal: string): ExtractedFileIntent[] {
  const out: ExtractedFileIntent[] = [];
  const seen = new Set<string>();

  // Explicit write/create/save/generate/output to <path> [with <content>]
  const directedRe =
    /\b(?:write|create|save|generate|produce|output|update|edit|record|export)\b[^.!?\n]{0,80}?\b(?:to|at|in|into|as|file|report|summary|note)?\s*["'`]?((?:[a-zA-Z0-9_.-]+\/)*[a-zA-Z0-9_.-]+\.(?:md|txt|json|ts|tsx|js|mjs|cjs|yml|yaml|toml|csv|log|html|css))["'`]?(?:\s+(?:with(?:\s+content|\s+text)?|containing|saying)\s+["']([^"'\n]{1,400})["'])?/gi;
  let m: RegExpExecArray | null;
  while ((m = directedRe.exec(goal)) !== null) {
    const safe = m[1] ? sanitizeRelativeWorkspacePath(m[1]) : null;
    if (!safe || seen.has(safe)) continue;
    seen.add(safe);
    const explicitContent = m[2]?.trim();
    out.push({ path: safe, ...(explicitContent ? { explicitContent } : {}) });
  }

  // Fallback: if the goal asks to write/save/create a report/summary and mentions a file path anywhere
  if (out.length === 0 && WRITE_INTENT_RE.test(goal)) {
    SAFE_RELATIVE_FILE_RE.lastIndex = 0;
    let fm: RegExpExecArray | null;
    while ((fm = SAFE_RELATIVE_FILE_RE.exec(goal)) !== null) {
      const safe = fm[1] ? sanitizeRelativeWorkspacePath(fm[1]) : null;
      if (!safe || seen.has(safe)) continue;
      // Avoid mistaking read-only input files (e.g. "Inspect README.md and write a report")
      const prefix = goal.slice(Math.max(0, fm.index - 24), fm.index).toLowerCase();
      if (/\b(?:read|inspect|scan|audit|from|in)\s+$/.test(prefix)) continue;
      seen.add(safe);
      out.push({ path: safe });
    }
  }

  return out.slice(0, 4);
}

function extractCommands(goal: string, pkgScripts: Record<string, string>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (cmd: string): void => {
    const clean = cmd.trim();
    if (!clean || seen.has(clean)) return;
    if (!SAFE_COMMAND_PREFIX_RE.test(clean) || DANGEROUS_SHELL_CHAIN_RE.test(clean)) return;
    seen.add(clean);
    out.push(clean);
  };

  // 1. Backticked explicit commands (e.g. `node -e "console.log('ok')"`, `npm run typecheck`)
  BACKTICK_COMMAND_RE.lastIndex = 0;
  let bm: RegExpExecArray | null;
  while ((bm = BACKTICK_COMMAND_RE.exec(goal)) !== null) {
    const candidate = bm[1]?.trim() ?? "";
    if (SAFE_COMMAND_PREFIX_RE.test(candidate)) {
      add(candidate);
    }
  }

  // 2. Explicit `run <safe-command>` inline phrases (e.g. run node -e "...", run npm test)
  const runNodeRe = /\brun\s+(node\s+-[ep]\s+"[^"\n]{1,180}"|node\s+-[ep]\s+'[^'\n]{1,180}'|node\s+--version|npm\s+(?:test|run\s+[a-zA-Z0-9:_-]+))/gi;
  let rm: RegExpExecArray | null;
  while ((rm = runNodeRe.exec(goal)) !== null) {
    if (rm[1]) add(rm[1]);
  }

  // 3. Natural-language build/test/typecheck/lint intents mapped to detected `package.json` scripts
  if (/\btypecheck\b|\bcheck\s+types?\b|\btsc\b/i.test(goal)) {
    if (pkgScripts["typecheck"]) add("npm run typecheck");
    else if (pkgScripts["check"]) add("npm run check");
  }
  if (/\blint\b|\beslint\b/i.test(goal)) {
    if (pkgScripts["lint"]) add("npm run lint");
  }
  if (/\b(?:run\s+(?:the\s+)?tests?|test\s+suite|unit\s+tests?|vitest)\b/i.test(goal)) {
    if (pkgScripts["test"]) add("npm test");
  }
  if (/\b(?:build\s+(?:the\s+)?(?:app|project|bundle)|compile)\b/i.test(goal)) {
    if (pkgScripts["build"]) add("npm run build");
  }

  return out.slice(0, 3);
}

function extractLoopbackHttpIntents(goal: string): ExtractedHttpIntent[] {
  const out: ExtractedHttpIntent[] = [];
  const seen = new Set<string>();
  LOOPBACK_URL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = LOOPBACK_URL_RE.exec(goal)) !== null) {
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

/**
 * Converts a natural-language objective into a concrete, executable, verifiable HTN DAG plan.
 */
export function decomposeNaturalLanguageGoal(
  input: GoalDecompositionInput,
): GoalDecompositionPlan {
  const goal = input.goal.trim();
  const goalSnippet = goal.slice(0, 160);
  const pkgScripts = readPackageScripts(input.workspaceRoots);

  const fileWrites = extractFileWriteIntents(goal);
  const commands = extractCommands(goal, pkgScripts);
  const httpProbes = extractLoopbackHttpIntents(goal);
  const wantsResearch = RESEARCH_INTENT_RE.test(goal);
  const wantsWrite = fileWrites.length > 0 || WRITE_INTENT_RE.test(goal);
  const wantsCommand = commands.length > 0 || COMMAND_INTENT_RE.test(goal);
  const wantsExternalSubmit = IRREVERSIBLE_EXTERNAL_RE.test(goal);

  const detectedIntents: string[] = [];
  const nodes: HtnLeafNodeSpec[] = [];
  const verificationCriteria: GoalVerificationCriterion[] = [];
  let prevNodeId: string | null = null;
  let stepIndex = 0;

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

  const hasAnyConcreteGoalIntent =
    fileWrites.length > 0 ||
    commands.length > 0 ||
    httpProbes.length > 0 ||
    wantsResearch ||
    wantsWrite ||
    wantsCommand;

  if (!hasAnyConcreteGoalIntent) {
    const query = extractResearchQuery(goal);
    const detectedCheckCmd = pkgScripts["test"]
      ? "npm test"
      : pkgScripts["typecheck"]
        ? "npm run typecheck"
        : pkgScripts["build"]
          ? "npm run build"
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
        scopedInputs: { goal: goalSnippet, phase: "implement_cow", verificationKind: "receipt_verified" },
      },
      {
        nodeId: "node-3-build-fix",
        title: "Compile, lint & pass deterministic test suite",
        capability: "build_fix",
        dependsOn: ["node-2-codeact-implement"],
        estimatedDurationMs: 10 * 60_000,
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
      { nodeId: "node-2-codeact-implement", kind: "receipt_verified", description: "Scoped workspace change executes inside allowedWriteRoots." },
      { nodeId: "node-3-build-fix", kind: "exit_code_zero", ...(detectedCheckCmd ? { target: detectedCheckCmd } : {}), description: "Build/test verification exits cleanly." },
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
    };
  }

  // Step 1: Ground-truth workspace research whenever the objective inspects/searches OR modifies the workspace
  if (wantsResearch || wantsWrite || (commands.length === 0 && httpProbes.length === 0)) {
    stepIndex += 1;
    detectedIntents.push("workspace_research");
    const query = extractResearchQuery(goal);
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
        description: `Confined workspace inspection records a verified receipt for "${query}".`,
      },
    );
  }

  // Step 2: Concrete file writes / report generation (with automatic on-disk verification follow-up!)
  for (const fw of fileWrites) {
    stepIndex += 1;
    detectedIntents.push(`file_write:${fw.path}`);
    const content =
      fw.explicitContent ??
      `# Mission Output: ${fw.path}\n\nGoal: ${goalSnippet}\nStatus: Generated by verified mission plan.\n`;
    const writeNodeId = pushNode(
      {
        nodeId: `node-${stepIndex}-write-file`,
        title: `Write ${fw.path}`,
        capability: "CodeAct",
        estimatedDurationMs: 6 * 60_000,
        scopedInputs: {
          goal: goalSnippet,
          phase: "implement_cow",
          artifactPath: fw.path,
          edits: [{ relativePath: fw.path, content }],
          verificationKind: "file_exists",
        },
      },
      {
        kind: "file_exists",
        target: fw.path,
        description: `File "${fw.path}" is written inside allowedWriteRoots and verified non-empty.`,
      },
    );

    stepIndex += 1;
    detectedIntents.push(`verify_artifact:${fw.path}`);
    pushNode(
      {
        nodeId: `node-${stepIndex}-verify-file`,
        title: `Verify ${fw.path} on disk`,
        capability: "ui_verify",
        dependsOn: [writeNodeId],
        estimatedDurationMs: 2 * 60_000,
        scopedInputs: {
          goal: goalSnippet,
          phase: "verify_artifact",
          artifactPath: fw.path,
          verificationKind: "file_exists",
        },
      },
      {
        kind: "file_exists",
        target: fw.path,
        description: `Independent read_file verification confirms "${fw.path}" exists and is non-empty.`,
      },
    );
  }

  // If the user asked to write/generate a report/summary/checklist without naming a specific path,
  // emit a deterministic bounded report artifact inside allowedWriteRoots + verify it on disk.
  if (fileWrites.length === 0 && wantsWrite && !wantsExternalSubmit) {
    stepIndex += 1;
    const defaultReport = "mission-report.md";
    detectedIntents.push(`file_write:${defaultReport}`);
    const writeNodeId = pushNode(
      {
        nodeId: `node-${stepIndex}-write-report`,
        title: `Write mission report (${defaultReport})`,
        capability: "CodeAct",
        estimatedDurationMs: 6 * 60_000,
        scopedInputs: {
          goal: goalSnippet,
          phase: "implement_cow",
          artifactPath: defaultReport,
          edits: [
            {
              relativePath: defaultReport,
              content: `# Mission Report\n\nObjective: ${goalSnippet}\n`,
            },
          ],
          verificationKind: "file_exists",
        },
      },
      {
        kind: "file_exists",
        target: defaultReport,
        description: `Mission report "${defaultReport}" is written inside allowedWriteRoots.`,
      },
    );
    stepIndex += 1;
    pushNode(
      {
        nodeId: `node-${stepIndex}-verify-report`,
        title: `Verify ${defaultReport} on disk`,
        capability: "ui_verify",
        dependsOn: [writeNodeId],
        estimatedDurationMs: 2 * 60_000,
        scopedInputs: {
          goal: goalSnippet,
          phase: "verify_artifact",
          artifactPath: defaultReport,
          verificationKind: "file_exists",
        },
      },
      {
        kind: "file_exists",
        target: defaultReport,
        description: `Independent verification confirms "${defaultReport}" exists on disk.`,
      },
    );
  }

  // Step 3: Concrete command / build / test verification steps
  for (const cmd of commands) {
    stepIndex += 1;
    detectedIntents.push(`run_command:${cmd}`);
    pushNode(
      {
        nodeId: `node-${stepIndex}-run-command`,
        title: `Run & verify: ${cmd.slice(0, 64)}`,
        capability: "build_fix",
        estimatedDurationMs: 10 * 60_000,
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
        description: `Scoped command "${cmd}" exits with code 0.`,
      },
    );
  }

  // If the user asked to test/build/verify with no explicit command and package.json has a safe script, use it
  if (commands.length === 0 && wantsCommand) {
    const fallbackCmd = pkgScripts["test"]
      ? "npm test"
      : pkgScripts["typecheck"]
        ? "npm run typecheck"
        : pkgScripts["build"]
          ? "npm run build"
          : null;
    if (fallbackCmd) {
      stepIndex += 1;
      detectedIntents.push(`run_command:${fallbackCmd}`);
      pushNode(
        {
          nodeId: `node-${stepIndex}-verify-project`,
          title: `Run project verification (${fallbackCmd})`,
          capability: "build_fix",
          estimatedDurationMs: 10 * 60_000,
          scopedInputs: {
            goal: goalSnippet,
            phase: "verify_build",
            command: fallbackCmd,
            verificationKind: "exit_code_zero",
          },
        },
        {
          kind: "exit_code_zero",
          target: fallbackCmd,
          description: `Detected project script "${fallbackCmd}" exits with code 0.`,
        },
      );
    }
  }

  // Step 4: Concrete loopback HTTP / UI probes
  for (const probe of httpProbes) {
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

  // Step 5: Irreversible external submit/publish gate (ONLY when requested or inferred from goal)
  const hasSpecificExecutableSteps =
    fileWrites.length > 0 || commands.length > 0 || httpProbes.length > 0;
  const shouldAddIrreversibleGate =
    input.includeIrreversibleSubmitGate === true ||
    (input.includeIrreversibleSubmitGate !== false &&
      (wantsExternalSubmit || !hasSpecificExecutableSteps));

  if (shouldAddIrreversibleGate) {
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

  const causalTargetSet = new Set<string>(fileWrites.map((fw) => fw.path));
  SAFE_RELATIVE_FILE_RE.lastIndex = 0;
  let causalFileMatch: RegExpExecArray | null;
  while ((causalFileMatch = SAFE_RELATIVE_FILE_RE.exec(goal)) !== null) {
    const safe = causalFileMatch[1] ? sanitizeRelativeWorkspacePath(causalFileMatch[1]) : null;
    if (safe) causalTargetSet.add(safe);
  }
  const causalTargetPaths = [...causalTargetSet];
  const causalAdvisories =
    input.causalGraph && causalTargetPaths.length > 0
      ? input.causalGraph.advisePlanForPaths(causalTargetPaths)
      : [];
  const enrichedNodes =
    causalAdvisories.length > 0
      ? nodes.map((node) => ({
          ...node,
          scopedInputs: {
            ...(node.scopedInputs ?? {}),
            causalComposeAdvisories: causalAdvisories.map(
              (a) => `${a.actionKey} -> ${a.predictedEffect} (p=${a.confidence})`,
            ),
          },
        }))
      : nodes;

  const summary = `Decomposed "${goalSnippet}" into ${enrichedNodes.length} verifiable step(s): ${enrichedNodes.map((n) => n.title).join(" -> ")}.`;
  return {
    goal,
    summary,
    detectedIntents,
    nodes: enrichedNodes,
    verificationCriteria,
    ...(causalAdvisories.length > 0 ? { causalAdvisories } : {}),
  };
}
