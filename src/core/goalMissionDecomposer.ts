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
  extractMissionConstraints as extractPlainConstraints,
  FILE_EXT_PATTERN,
  FILE_PATH_TOKEN_SOURCE,
  hasAnyNegativeConstraint,
  isNegativeClause,
  NAME_CHARS,
  PRONOUN_FILE_REF_RE,
  type ConstraintCheckResult,
  type MissionNegativeConstraints,
} from "./missionConstraints.ts";
import { GOAL_HELP, goalClauses, isFiller, isManner, rulesAgainstReading } from "./missionGoalSteps.ts";
import { protectedLinesFor, protectionsFor, takeLineProtections } from "./missionLineProtections.ts";
import { describeSpans, maskQuotedText, spansInclude } from "./missionLineRefs.ts";
import {
  applySurgicalEditToText,
  computeSurgicalDiffSummary,
  editLineSpans,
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
  extractValuesFromSourceText,
  hasAnyNegativeConstraint,
  isPlaceholderReportContent,
  type ConstraintCheckResult,
  type ExtractReportResult,
  type MissionNegativeConstraints,
  type SurgicalDiffSummary,
  type SurgicalFileEdit,
};

/**
 * The restrictions in a goal. "Leave line 3 alone" is about lines, not about whole files: edits
 * keep those lines themselves, and everything else asks the person, as for any restriction that no
 * rule can be made of.
 */
export function extractMissionConstraints(goal: string): MissionNegativeConstraints {
  const { protections, rest } = takeLineProtections(goal);
  const constraints = extractPlainConstraints(rest);
  if (protections.length === 0) return constraints;
  return { ...constraints, unparsedNegativeClauses: [...constraints.unparsedNegativeClauses, ...protections.map((p) => p.words)] };
}

/**
 * The "leave line 3 alone" rules of a goal that the edits of a step keep by themselves. Nobody has
 * to compare those with the step; for a command, or an edit without them, somebody has to.
 */
export function lineRulesKeptByStep(goal: string, scopedInputs: Readonly<Record<string, unknown>>): string[] {
  const edits = scopedInputs["edits"];
  if (!Array.isArray(edits) || edits.length === 0 || scopedInputs["command"] !== undefined || scopedInputs["commandSpec"] !== undefined) return [];
  return takeLineProtections(goal)
    .protections.filter((rule) =>
      (edits as readonly unknown[]).every((raw) => {
        const edit = raw as Partial<SurgicalFileEdit> & { readonly keepLines?: unknown };
        if (typeof edit.relativePath !== "string") return false;
        if (protectionsFor([rule], edit.relativePath).length === 0) return true;
        const keeps = Array.isArray(edit.keepLines) ? (edit.keepLines as readonly (readonly [number, number])[]) : [];
        return edit.op === "append" ? rule.only === undefined : rule.spans.every(([from, to]) => spansInclude(keeps, from) && spansInclude(keeps, to));
      }),
    )
    .map((rule) => rule.words);
}

/** Rules about files that a step with a command may break: what a command changes is not known before it ran. */
export function fileRulesOpenForStep(rules: readonly string[], scopedInputs: Readonly<Record<string, unknown>>): string[] {
  if (!["command", "commandSpec", "script"].some((key) => scopedInputs[key] !== undefined)) return [];
  return rules.filter((rule) => {
    const { forbidAllWrites, forbiddenWritePaths, forbiddenDeletePaths } = extractPlainConstraints(rule);
    return forbidAllWrites || forbiddenWritePaths.length > 0 || forbiddenDeletePaths.length > 0;
  });
}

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

const STEP_LEAD = "^(?:(?:and|then|also|please|now|next|finally|first|just|step\\s+\\d+[:.)]?)\\s+)*";

/** Sending something out is a step only where the clause asks for it: "email" may also be a field. */
const IRREVERSIBLE_EXTERNAL_RE = new RegExp(
  `${STEP_LEAD}(?:(?:re)?publish|deploy|release|submit|push|upload|e-?mail\\s+(?!(?:address|of|from|and|or|is|in|on|for|field|column|value)))\\b|` +
    "\\b(?:git\\s+push|push\\s+(?:to|the|branch|changes)|(?:publish|deploy|submit)\\s+(?:to|it|the|them)\\b|send\\s+(?:an?\\s+|the\\s+)?(?:e-?mail|message|slack|discord|pr)|merge\\s+(?:the\\s+)?(?:pr|pull\\s+request)|upload\\s+to\\s+prod)\\b",
  "i",
);

const RESEARCH_INTENT_RE =
  /\b(?:find|search|inspect|audit|scan|list|check|read|locate|analyze|analyse|review|summarize|summarise|inventory|count|show|display|open|cat|diagnose|look\s+(?:at|through|into)|go\s+through|examine|proofread)\b/i;

const WRITE_OR_EDIT_INTENT_RE =
  /\b(?:write|create|save|generate|produce|output|update|edit|add|append|insert|replace|change|modify|patch|swap|substitute|set|record|document|export|extract|make\s+\S+\s+(?:cleaner|better|neater|tidier))\b/i;

const LEADS_WITH_LOOKING_RE = new RegExp(
  `${STEP_LEAD}(?:find|search|inspect|audit|scan|check|locate|analy[sz]e|review|summari[sz]e|count|show|display|open|cat|diagnose|look|go\\s+through|examine|proofread)\\b`,
  "i",
);
const ASKS_RE = new RegExp(`${STEP_LEAD}(?:what|which|where|how|why|who|when|is|are|does|did|has|have|tell\\s+me|explain|describe)\\b`, "i");
const LEADS_WITH_RUNNING_RE = new RegExp(`${STEP_LEAD}(?:run|execute|start|launch)\\b`, "i");
/** Asks for a change of some kind, whether or not a mission can make it. */
const LEADS_WITH_CHANGING_RE = new RegExp(
  `${STEP_LEAD}(?:change|replace|set|update|swap|substitute|modify|edit|turn|switch|rename|make(?!\\s+sure\\b)|fix|correct|repair|improve|write|create|save|generate|produce|record|document|export|put|store|append|add|insert|delete|remove|erase|wipe|drop|clear|move|copy|sort|extract|pull|get|collect|refactor|rewrite|convert|format|merge|split|install|uninstall|upgrade|translate)\\b`,
  "i",
);

/** Wants an answer. A mission has no place to give one, except in a report it writes. */
const WANTS_ANSWER_RE = new RegExp(`${STEP_LEAD}(?:summari[sz]e|list|count|compare|explain|describe|tell\\s+me|show(?:\\s+me)?|display|let\\s+me\\s+know|report\\s+back)\\b`, "i");
/** Wants something run, by a name the project may have a command for. */
const WANTS_COMMAND_RE = new RegExp(`${STEP_LEAD}(?:run|execute|test|build|compile|lint|typecheck|type-check|check\\s+(?:the\\s+)?types?)\\b`, "i");
const SAVES_OUTPUT_RE = new RegExp(
  `${STEP_LEAD}(?:save|write|put|store|record|export|output|copy|append|add)\\s+(?:all\\s+)?(?:it|them|that|this|(?:the|its|their|all)\\s+(?:(?:test|build|command|full|complete|whole)\\s+)?(?:results?|outputs?|logs?|errors?|failures?|findings))\\s+(?:in|to|into|as|under)\\b`,
  "i",
);

const COMMAND_INTENT_RE =
  /\b(?:run|running|execute|executing|test|tests|typecheck|lint|build|compile|verify\s+build|check\s+types)\b/i;

const WEB_SEARCH_OR_EXTERNAL_FETCH_RE =
  /\b(?:search\s+(?:the\s+)?web|web\s+search|look\s+up\b[^.;]*\bonline|fetch\s+https?:\/\/(?!127\.0\.0\.1|localhost|\[::1\]))/i;

const CACHED_LOCAL_FALLBACK_RE =
  /\bor\s+(?:inspect|read|check)\s+(?:cached\s+|local\s+)?/i;

const UNSUPPORTED_DOMAIN_TASK_RE =
  /\b(?:blender|sculpt|retopolog|bake\s+(?:4k|normal|lightmap|lighting|texture)|unity\s+editor|unreal\s+editor|blueprints?|maya|zbrush|houdini|steam|deploy\s+to\s+steam|package\s+(?:a\s+)?windows|rig\s+a\s+\d+-bone)\b/i;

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

/** "write it to test-results.txt" asks for no test. */
const withoutFileNames = (text: string): string => text.replace(new RegExp(FILE_PATH_TOKEN_SOURCE, "gi"), " ");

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
    const words = withoutFileNames(clause);
    if (/\btypecheck\b|\bcheck\s+types?\b|\btsc\b/i.test(words)) {
      if (pkgScripts["typecheck"]) tryAdd("npm run typecheck");
      else if (pkgScripts["check"]) tryAdd("npm run check");
    }
    if (/\blint\b|\beslint\b/i.test(words)) {
      if (pkgScripts["lint"]) tryAdd("npm run lint");
    }
    if (/\b(?:run\s+(?:the\s+)?tests?|test\s+suite|unit\s+tests?|vitest|\btests?\b)\b/i.test(words)) {
      if (/\b(?:run|running|execute|executing|verify|tests?|vitest)\b/i.test(words) && pkgScripts["test"]) {
        tryAdd("npm test");
      }
    }
    if (/\brun\s+(?:the\s+)?check\b/i.test(words)) {
      if (pkgScripts["check"]) tryAdd("npm run check");
      else if (pkgScripts["test"]) tryAdd("npm test");
    }
    if (/\b(?:build\s+(?:the\s+)?(?:app|project|bundle)|run\s+(?:the\s+|a\s+)?build|compile)\b/i.test(words)) {
      if (pkgScripts["build"]) tryAdd("npm run build");
    }
  }

  return { commands: commands.slice(0, 4), blocked };
}

// Running a command already checks and reports how it ended.
const ASKS_HOW_IT_WENT_RE = new RegExp(
  "^(?:(?:and|then|also)\\s+)*(?:" +
    [
      "(?:verify|check|confirm|make\\s+sure|ensure|see)\\s+(?:(?:if|whether|that)\\s+)?(?:it|they|this|everything|all|(?:all\\s+)?(?:the\\s+)?(?:tests?|build|checks?|command))\\s+(?:(?:all|still|both)\\s+)*" +
        "(?:pass|work|succeed|exit|run|finish|complete|build|compile|(?:is|are|was|were)\\s+(?:ok|okay|fine|green|clean|good|successful))",
      "(?:verify|check|confirm|make\\s+sure|ensure|see)\\s+(?:that\\s+)?(?:there\\s+are\\s+)?(?:no\\s+errors?|nothing\\s+(?:fails?|breaks?|broke))\\b",
      "(?:check|see|show|tell|report|print|give)\\s+(?:me\\s+|back\\s+)?(?:it|if|whether|how|what|the\\s+(?:results?|output|outcome|exit\\s+code))\\b",
      "report\\s+back\\b",
    ].join("|") +
    ")",
  "i",
);

/** "run npm run lint and fix errors" gives "fix errors": words behind a command that no step covers. */
function wordsBehindCommands(clause: string, commands: readonly string[], hasCommand: (text: string) => boolean): string {
  const end = Math.max(0, ...commands.map((c) => (clause.includes(c) ? clause.lastIndexOf(c) + c.length : 0)));
  const behind = /(?:^\s+(?=-)|\s(?:and|then)\s+(?:(?:then|also)\s+)?)(\S.*)$/is.exec(maskQuotedText(clause).slice(end));
  if (!behind?.[1]) return "";
  const words = clause.slice(clause.length - behind[1].length).trim();
  const covered = isManner(words) || isFiller(words) || ASKS_HOW_IT_WENT_RE.test(words) || hasCommand(words);
  return covered ? "" : words;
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
    const afterMatch = /^(.+?)\s+after\s+(.+)$/i.exec(maskQuotedText(clause));
    if (afterMatch && !/^that\b/i.test((afterMatch[2] ?? "").trim())) {
      const later = clause.slice(0, (afterMatch[1] ?? "").length).trim();
      const earlier = clause.slice(clause.length - (afterMatch[2] ?? "").length).trim();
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

/** Leads a fragment that has no verb: "docs too", "as well as b.txt", "same for b.txt". */
const FRAGMENT_LEAD = "(?:(?:and|also|the|plus|likewise|as\\s+well\\s+as|(?:do\\s+)?(?:the\\s+)?same(?:\\s+(?:thing|change))?|in|for|to|with)\\s+)*";
const FRAGMENT_WITH_FILE_RE = new RegExp(`^${FRAGMENT_LEAD}(?:${FILE_PATH_TOKEN_SOURCE})`, "i");
/** "It has 4 lines" only tells something; "the last line should stay" does not. */
const REMARK_ABOUT_LINES_RE = /^(?:(?:and|but)\s+)?(?:it|this|that|there|they|(?:the|my|our)(?:\s+(?!lines?\b)\w+){1,3}?)\s+(?:has|have|is|are|was|were|contains?)\b/i;

/** "the last line", "docs folder too": words that limit or widen another step instead of asking for one. */
function whyUnclear(words: string): string | null {
  const masked = maskQuotedText(words);
  const said = words.slice(0, 160);
  if (/\blines?\b/i.test(masked) && !REMARK_ABOUT_LINES_RE.test(masked) && !LEADS_WITH_CHANGING_RE.test(masked)) {
    const number = /\blines?\s+(\d+)/i.exec(masked)?.[1];
    return number
      ? `I could not tell what "${said}" asks for. To change only that line, write "on line ${number}"; to keep it as it is, write "leave line ${number} alone".`
      : `I could not tell which lines "${said}" means. Write the line number, such as "on line 2" or "on lines 2-4".`;
  }
  const isPart = masked !== words || FRAGMENT_WITH_FILE_RE.test(words) || /\b(?:too|either|as\s+well)$/i.test(words) || (LEADS_WITH_CHANGING_RE.test(masked) && /\blines?\b/i.test(masked));
  return isPart ? `I could not turn "${said}" into a step. ${GOAL_HELP}` : null;
}

/** "Don't touch the last line": a rule about lines that names none. */
const RULE_ABOUT_SOME_LINE_RE = /\b(?:last|final|bottom|top|next|previous|middle|penultimate|header|title)\s+(?:\w+\s+)?lines?\b/i;

/** What an edit step is called in the list of steps. */
function editTitle(edit: SurgicalFileEdit): string {
  const name = edit.relativePath;
  const spans = editLineSpans(edit);
  const place = spans.length > 0 ? `on ${describeSpans(spans)} of ${name}` : `in ${name}`;
  switch (edit.op) {
    case "append":
      return `Append to ${name}`;
    case "replace_line":
      return `Edit line ${edit.lineNumber} of ${name}`;
    case "replace_text":
      return `Replace text ${place}`;
    case "set_value":
      return edit.key ? `Set ${edit.key.slice(0, 48)} ${place}` : `Set the value ${place}`;
    case "extract_report":
      return edit.sourcePath ? `Extract report ${name} from ${edit.sourcePath}` : `Write report ${name}`;
    case "write":
      return `Write ${name}`;
  }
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
  const { protections, rest } = takeLineProtections(goal);
  const constraints = extractMissionConstraints(goal);
  const hasNegatives = hasAnyNegativeConstraint(constraints) || constraints.unparsedNegativeClauses.length > 0;
  const restrictions = new Set<string>(constraints.rawClauses.map((c) => c.toLowerCase()));
  const orderedClauses = reorderTemporalClauses(goalClauses(rest, restrictions));
  /** Parts of the goal that become no step. The card and the end of the mission say so. */
  const leftOut: string[] = [];
  /** The first step that wants something run without saying what. */
  let withoutCommand: string | undefined;
  const forbidden: string[] = [];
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

  const refuse = (reason: string, clause: string, target?: string): void => {
    stepIndex += 1;
    detectedIntents.push(`partial_edit_needs_spec:${target ?? "unspecified"}`);
    pushNode(
      {
        nodeId: `node-${stepIndex}-edit-file`,
        title: target ? `Change ${target} (not clear enough)` : "A step that is not clear enough",
        capability: "CodeAct",
        estimatedDurationMs: 6 * 60_000,
        scopedInputs: {
          goal: goalSnippet,
          phase: "implement_cow",
          editIntent: {
            action: "partial_edit_requires_spec",
            ...(target ? { targetPath: target } : {}),
            instruction: clause.slice(0, 200),
            reason,
          },
          verificationKind: "receipt_verified",
        },
      },
      {
        kind: "receipt_verified",
        ...(target ? { target } : {}),
        description: "Nothing is changed until the goal says exactly what to change.",
      },
    );
  };

  /** The rules of a goal are read as names without spaces, so for other names the words are compared. */
  const isNamedInRule = (path: string): boolean =>
    !new RegExp(`^[/${NAME_CHARS}]*$`).test(path) &&
    [...constraints.rawClauses, ...constraints.unparsedNegativeClauses].some((c) => c.toLowerCase().includes((path.split("/").pop() ?? path).toLowerCase()));

  /** One step to make each change and one to check it, for every file of an understood edit. */
  const planFileEdits = (edits: readonly SurgicalFileEdit[], readSourceFirst: string | undefined, clause: string): void => {
    const allowed = edits.filter((edit) => {
      const opKind = edit.op === "append" ? "append" : edit.op === "write" ? "write" : "edit";
      if (!isNamedInRule(edit.relativePath) && checkFileMutationAgainstConstraints(edit.relativePath, opKind, constraints, workspaceRoot).allowed) return true;
      detectedIntents.push(`blocked_prohibited_write:${edit.relativePath}`);
      return false;
    });
    if (allowed.length === 0) forbidden.push(clause);
    else for (const edit of edits) if (!allowed.includes(edit)) forbidden.push(`change ${edit.relativePath}`);
    for (const edit of allowed) {
      const only = protectionsFor(protections, edit.relativePath).find((p) => p.only !== undefined);
      if (edit.op !== "append" || !only?.only) continue;
      refuse(`Your goal says "${only.words}", and a new line at the end is another line. Leave one of the two out.`, clause, edit.relativePath);
      return;
    }
    const isRead = nodes.some((n) => n.capability === "read_only_research" && n.scopedInputs?.["query"] === readSourceFirst);
    if (allowed.length > 0 && readSourceFirst && !isRead) {
      stepIndex += 1;
      detectedIntents.push("workspace_research");
      pushNode(
        {
          nodeId: `node-${stepIndex}-scope-research`,
          title: `Read ${readSourceFirst} before writing report`,
          capability: "read_only_research",
          estimatedDurationMs: 5 * 60_000,
          scopedInputs: { goal: goalSnippet, phase: "scope_audit", query: readSourceFirst, supporting: true, verificationKind: "receipt_verified" },
        },
        {
          kind: "receipt_verified",
          target: readSourceFirst,
          description: `Confined read-only inspection of "${readSourceFirst}" precedes report write.`,
        },
      );
    }
    for (const planned of allowed) {
      const keep = protectedLinesFor(protections, planned.relativePath);
      const edit: SurgicalFileEdit = keep.length > 0 && planned.op !== "append" ? { ...planned, keepLines: keep } : planned;
      stepIndex += 1;
      detectedIntents.push(`file_${edit.op}:${edit.relativePath}`);
      const editNodeId = pushNode(
        {
          nodeId: `node-${stepIndex}-${edit.op === "write" || edit.op === "extract_report" ? "write-file" : "edit-file"}`,
          title: editTitle(edit),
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
            supporting: true,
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
    }
  };

  for (const clause of orderedClauses) {
    const filesInClause = extractMentionedFiles(clause);
    if (isNegativeClause(clause)) {
      if (filesInClause.length > 0) lastMentionedFiles = filesInClause;
      continue;
    }

    // 0. Out-of-workspace path traversal / absolute system path attempt on mutating clauses -> fail closed immediately!
    const badPath =
      WRITE_OR_EDIT_INTENT_RE.test(clause) || LEADS_WITH_CHANGING_RE.test(clause) ||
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

    const behindCommand = nodes.at(-1)?.scopedInputs?.["command"] !== undefined;
    if (behindCommand && SAVES_OUTPUT_RE.test(clause)) {
      refuse(`I can't put what a command prints into a file. Leave "${clause.slice(0, 120)}" out: the mission itself shows how the command ended.`, clause, filesInClause[0]);
      continue;
    }

    const parsedEdit = parseSurgicalEditFromClause(clause, goalSnippet, workspaceRoot, lastMentionedFiles);
    const looksOnly = LEADS_WITH_LOOKING_RE.test(clause);
    // An edit that is fully understood is an edit, whatever words its text holds ("publish", "npm test").
    const edits = LEADS_WITH_RUNNING_RE.test(clause)
      ? []
      : (parsedEdit?.edits ?? []).filter((e) => !looksOnly || e.op === "extract_report");
    if (edits.length > 0) {
      const alsoRuns = /\b(?:run|running|execute|executing)\b/i.test(maskQuotedText(clause)) && extractCommandsFromClause(clause, {}, constraints, workspaceRoot).commands.length > 0;
      if (alsoRuns) {
        refuse(`"${clause.slice(0, 160)}" both changes a file and runs a command. Write it as two sentences, in the order you want.`, clause, edits[0]?.relativePath);
        continue;
      }
      const more = parsedEdit?.leftOver ?? "";
      const unclear = more && !isManner(more) && !isFiller(more) ? whyUnclear(more) : null;
      if (unclear !== null) {
        refuse(unclear, clause, edits[0]?.relativePath);
        continue;
      }
      planFileEdits(edits, parsedEdit?.readSourceFirst, clause);
      if (more && !isManner(more) && !isFiller(more)) leftOut.push(more.slice(0, 160));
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
          forbidden.push(clause);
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
      const more = wordsBehindCommands(clause, cmdRes.commands, (text) => extractCommandsFromClause(text, pkgScripts, constraints, workspaceRoot).commands.length > 0);
      if (more) leftOut.push(more.slice(0, 160));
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
      forbidden.push(clause);
      if (filesInClause.length > 0) lastMentionedFiles = filesInClause;
      continue;
    }

    // 4. A change that is not clear enough to make
    if (isFiller(clause)) continue;
    if (behindCommand && filesInClause.length === 0 && ASKS_HOW_IT_WENT_RE.test(clause)) continue;
    if (parsedEdit?.editIntentOnly && !looksOnly && !isManner(clause)) {
      const target = parsedEdit.editIntentOnly.targetPath;
      const blocked = target
        ? !checkFileMutationAgainstConstraints(target, "edit", constraints, workspaceRoot).allowed
        : constraints.readOnly || constraints.forbidAllWrites;
      if (blocked) {
        detectedIntents.push(`blocked_prohibited_write:${target ?? "unspecified"}`);
        forbidden.push(clause);
        continue;
      }
      const aboutFile = target !== undefined || filesInClause.length > 0 || new RegExp(`\\blines?\\b|\\.(?:${FILE_EXT_PATTERN})\\b`, "i").test(maskQuotedText(clause));
      const said = aboutFile ? parsedEdit.editIntentOnly.reason : undefined;
      refuse(said ?? `I could not turn "${clause.slice(0, 160)}" into a step. ${GOAL_HELP}`, clause, target);
      if (target) lastMentionedFiles = [target];
      continue;
    }
    if (LEADS_WITH_CHANGING_RE.test(clause) && !isManner(clause) && !UNSUPPORTED_DOMAIN_TASK_RE.test(clause)) {
      if (constraints.readOnly || constraints.forbidAllWrites) {
        detectedIntents.push("blocked_prohibited_write:unspecified");
        forbidden.push(clause);
        continue;
      }
      refuse(`I could not turn "${clause.slice(0, 160)}" into a step. ${GOAL_HELP}`, clause, filesInClause[0]);
      continue;
    }

    if (WANTS_COMMAND_RE.test(clause) && !UNSUPPORTED_DOMAIN_TASK_RE.test(clause) && !constraints.forbidAllCommands) {
      withoutCommand ??= clause;
      leftOut.push(clause.slice(0, 160));
      continue;
    }

    // 5. Read-only research / inspect / read / summarize clause
    const needsOtherProgram = UNSUPPORTED_DOMAIN_TASK_RE.test(clause) && filesInClause.length === 0;
    const asks = filesInClause.length > 0 && ASKS_RE.test(clause);
    if ((RESEARCH_INTENT_RE.test(clause) || asks) && !needsOtherProgram && !isManner(clause)) {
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

    if (filesInClause.length > 0) lastMentionedFiles = filesInClause;
    if (isManner(clause) || clause.toLowerCase() === goal.toLowerCase()) continue;
    const unclear = whyUnclear(clause);
    if (unclear !== null) refuse(unclear, clause, filesInClause[0]);
    else leftOut.push(clause.slice(0, 160));
  }

  const isEdit = (n: HtnLeafNodeSpec): boolean => Array.isArray(n.scopedInputs?.["edits"]);
  const vagueRule = constraints.unparsedNegativeClauses.find((c) => !protections.some((p) => p.words === c) && RULE_ABOUT_SOME_LINE_RE.test(maskQuotedText(c)));
  if (vagueRule !== undefined && nodes.some(isEdit)) {
    refuse(`I need the number of the line in "${vagueRule.slice(0, 160)}", such as "leave line 3 alone".`, vagueRule);
  }
  const isLooking = (n: HtnLeafNodeSpec): boolean => n.scopedInputs?.["phase"] === "scope_audit";
  const filesRead = nodes.flatMap((n) => [
    ...(isLooking(n) && n.scopedInputs?.["supporting"] !== true ? extractMentionedFiles(String(n.scopedInputs?.["query"] ?? "")) : []),
    ...((n.scopedInputs?.["edits"] ?? []) as readonly SurgicalFileEdit[]).flatMap((edit) => (edit.op === "extract_report" && edit.sourcePath ? [edit.sourcePath] : [])),
  ]);
  const ruleAgainstReading = rulesAgainstReading(goal);
  for (const path of new Set(filesRead)) {
    const rule = ruleAgainstReading(path);
    if (rule === undefined) continue;
    refuse(`Your goal says "${rule.slice(0, 160)}", and I would have to read "${path}" for the rest of it. Leave one of the two out.`, rule);
    break;
  }
  // Only looking is no result when the goal asked for more than that.
  const isExternal = (n: HtnLeafNodeSpec): boolean => n.scopedInputs?.["phase"] === "external_submit";
  if (withoutCommand !== undefined && nodes.every((n) => isLooking(n))) {
    refuse(`I found no command that a mission can run for "${withoutCommand.slice(0, 160)}". Name one, for example: Run npm test.`, withoutCommand);
  } else if (nodes.length > 0 && nodes.every((n) => isLooking(n) || isExternal(n))) {
    const question = orderedClauses.find((c) => (WANTS_ANSWER_RE.test(c) || ASKS_RE.test(c)) && !isNegativeClause(c));
    if (question !== undefined && !nodes.some(isExternal)) {
      const example = [...lastMentionedFiles, ...extractMentionedFiles(goal)].find((file) => ruleAgainstReading(file) === undefined);
      refuse(
        `A mission changes files, runs commands and writes reports; it has no place to answer "${question.slice(0, 160)}". Ask me in the chat, or have the answer written down, for example: Write a summary of ${example ?? "README.md"} to report.md.`,
        question,
      );
    } else if (leftOut[0] !== undefined && !nodes.some(isExternal)) {
      refuse(`I could not turn "${leftOut[0]}" into a step. ${GOAL_HELP}`, leftOut[0]);
    }
  }

  // No step at all: say so, instead of asking to approve steps that would do nothing.
  if (nodes.length === 0) {
    const onlyRestrictions = leftOut.length === 0 && (forbidden.length > 0 || hasNegatives || detectedIntents.some((i) => i.startsWith("blocked_")));
    const reason = onlyRestrictions
      ? forbidden.length > 0
        ? `Your goal forbids the only steps I found in it: ${forbidden.map((c) => `"${c.slice(0, 120)}"`).join(", ")}.`
        : "Your goal only says what not to do."
      : UNSUPPORTED_DOMAIN_TASK_RE.test(goal)
        ? "I can't work inside programs such as Blender, Unity or Unreal in a mission. I can run a command for them, for example: Run blender --background scene.blend. I can also change text files and write reports."
        : `I could not turn this into steps. ${GOAL_HELP}`;
    const withGate = !onlyRestrictions && input.includeIrreversibleSubmitGate === true;
    const query = extractResearchQuery(goal, lastMentionedFiles);
    stepIndex += 1;
    detectedIntents.push(onlyRestrictions ? "read_only_constraints_honored" : withGate ? "general_workflow" : "needs_clearer_goal");
    pushNode(
      {
        nodeId: `node-${stepIndex}-scope-research`,
        title: onlyRestrictions ? "Nothing to do" : withGate ? "Look through the workspace" : "Goal not understood",
        capability: "read_only_research",
        estimatedDurationMs: 5 * 60_000,
        scopedInputs: {
          goal: goalSnippet,
          phase: onlyRestrictions ? "nothing_to_do" : withGate ? "scope_audit" : "needs_clearer_goal",
          query,
          supporting: true,
          ...(withGate ? {} : { reason }),
          ...(onlyRestrictions ? { constraintsHonored: [...constraints.rawClauses] } : {}),
          verificationKind: "receipt_verified",
        },
      },
      { kind: "receipt_verified", target: query, description: withGate ? "Read-only look at the workspace." : reason },
    );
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

  const said = {
    ...(leftOut.length > 0 ? { leftOut } : {}),
    ...(forbidden.length > 0 ? { forbidden } : {}),
  };
  if (leftOut.length + forbidden.length > 0) {
    const at = Math.max(0, nodes.findIndex((n) => n.irreversibleGate === true));
    const carrier = nodes[at];
    if (carrier) nodes[at] = { ...carrier, scopedInputs: { ...(carrier.scopedInputs ?? {}), ...said } };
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
