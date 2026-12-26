import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CausalComposeGraph, CausalPlanAdvisory } from "./causalComposeGraph.ts";
import type { HtnLeafNodeSpec } from "./durableHtnEngine.ts";
import { checkCommandAgainstConstraints } from "./missionCommandRules.ts";
import {
  checkFileMutationAgainstConstraints,
  checkNetworkAgainstConstraints,
  extractMissionConstraints as extractPlainConstraints,
  hasAnyNegativeConstraint,
  isNegativeClause,
  type MissionNegativeConstraints,
} from "./missionConstraints.ts";
import { asksForOutcome, asksForWork, CONDITION_LEAD_RE, GOAL_HELP, goalClauses, isFiller, goesOnSetting, isManner, leadsWithVerb, limitsTheWhole, NAMES_LINES_RE, onlyNamesFiles, rulesAgainstReading, splitRemark, stepsOfPairs, unreadWords } from "./missionGoalSteps.ts";
import { protectedLinesFor, protectionsFor, takeLineProtections } from "./missionLineProtections.ts";
import { describeSpans, maskQuotedText, QUOTED, spansInclude, tidyGoal } from "./missionLineRefs.ts";
import {
  BACKTICK_COMMAND_RE,
  detectOutOfWorkspacePathAttempt,
  extractMentionedFiles,
  FILE_EXT_PATTERN,
  NAME_CHARS,
  PRONOUN_FILE_REF_RE,
} from "./missionPaths.ts";
import { readLead, tellsOfTheProduct } from "./missionRuleClauses.ts";
import { type ClauseEditResult, editLineSpans, parseSurgicalEditFromClause, type SurgicalFileEdit } from "./missionSurgicalEdits.ts";
import { SEVERAL_CHANGES } from "./missionEditClauses.ts";

/**
 * How a mission goal becomes steps, and the checks that hold them to the rules in it
 * (`src/core/goalMissionDecomposer.ts`).
 */

export { checkDeleteAgainstConstraints, rulesOpenForCommand } from "./missionConstraints.ts";
export { applySurgicalEditToText, computeSurgicalDiffSummary, isPlaceholderReportContent } from "./missionSurgicalEdits.ts";
export { checkCommandAgainstConstraints, checkFileMutationAgainstConstraints, checkNetworkAgainstConstraints, type MissionNegativeConstraints, type SurgicalFileEdit };

/**
 * The restrictions in a goal. "Leave line 3 alone" is about lines, not about whole files: edits
 * keep those lines themselves, and everything else asks the person, as for any restriction that no
 * rule can be made of.
 */
export function extractMissionConstraints(goal: string): MissionNegativeConstraints {
  return constraintsOf(takeLineProtections(goal));
}

function constraintsOf({ protections, rest }: ReturnType<typeof takeLineProtections>): MissionNegativeConstraints {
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
    const { forbidAllWrites, forbidAllDeletes, forbiddenWritePaths, forbiddenDeletePaths } = extractPlainConstraints(rule);
    return forbidAllWrites || forbidAllDeletes || forbiddenWritePaths.length > 0 || forbiddenDeletePaths.length > 0;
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
  /\b(?:find|search|inspect|audit|scan|list|check|read|locate|analyze|analyse|review|summarize|summarise|inventory|count|show|display|open|cat|diagnose|look\s+(?:at|for|through|into)|go\s+through|examine|proofread)\b/i;

const WRITE_OR_EDIT_INTENT_RE =
  /\b(?:write|create|save|generate|produce|output|update|edit|add|append|insert|replace|change|modify|patch|swap|substitute|set|record|document|export|extract|make\s+\S+\s+(?:cleaner|better|neater|tidier))\b/i;

const LEADS_WITH_LOOKING_RE = new RegExp(
  `${STEP_LEAD}(?:find|search|inspect|audit|scan|check|locate|analy[sz]e|review|summari[sz]e|count|show|display|open|cat|diagnose|look|go\\s+through|examine|proofread)\\b`,
  "i",
);
const ASKS_RE = new RegExp(`${STEP_LEAD}(?:what|which|where|how|why|who|tell\\s+me|explain|describe)\\b`, "i");
const MAY_ASK_RE = /^(?:is|are|was|were|do|does|did|has|have|can|could|will|would|should)\b/i;
/** Asks for a change of some kind, whether or not a mission can make it. */
const LEADS_WITH_CHANGING_RE = new RegExp(
  `${STEP_LEAD}(?:change|replace|set|update|swap|substitute|modify|edit|turn|switch|rename|make(?!\\s+sure\\b)|fix|correct|repair|improve|write|create|save|generate|produce|record|document|export|put|store|append|add|insert|delete|remove|erase|wipe|drop|clear|move|copy|sort|extract|pull|get|collect|refactor|rewrite|convert|format|merge|split|install|uninstall|upgrade|translate)\\b`,
  "i",
);

/** Wants an answer. A mission has no place to give one, except in a report it writes. */
const WANTS_ANSWER_RE = new RegExp(`${STEP_LEAD}(?:(?:check|verify|confirm|see|make\\s+sure|ensure)\\s+(?:that|if|whether)|summari[sz]e|list|count|compare|explain|describe|tell\\s+me|show(?:\\s+me)?|display|let\\s+me\\s+know|report\\s+back|(?:check|proofread|look\\s+(?:at|in|through)|go\\s+through|review)\\s.*\\sfor)\\b`, "i");
/** Wants something run, by a name the project may have a command for. */
const WANTS_COMMAND_RE = new RegExp(`${STEP_LEAD}(?:run|execute|start|launch|invoke|test|build|compile|lint|typecheck|type-check|check\\s+(?:the\\s+)?types?)\\b`, "i");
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
  /\b(?:blender|sculpt|retopolog\w*|bake\s+(?:the\s+)?(?:4k|normal|lightmap|lighting|texture)s?|unity\s+editor|unreal\s+editor|blueprints?|maya|zbrush|houdini|steam|deploy\s+to\s+steam|package\s+(?:a\s+)?windows|rig\s+a\s+\d+-bone)\b/i;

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

/** Programs a goal can start without quotes. Everything else that is run has to stand in quotes or backticks. */
const RUNNER_RE = new RegExp(
  "(?:node\\s+(?:-[ep]|--version|[\\w./-]+\\.(?:m?js|cjs|ts))|python3?\\s+(?:-m\\s+[\\w.]+|[\\w./-]+\\.py)|(?:npm|yarn)\\s+(?:test|run\\s+[\\w:-]+)|pnpm\\s+(?:run\\s+)?[\\w:-]+|" +
    "npx\\s+[\\w./:@-]+|pytest|git\\s+(?:status|diff|log|rev-parse)|blender\\s+--background|unity\\s+-batchmode|dotnet\\s+(?:build|test)|unrealbuildtool|unrealeditor-cmd|(?:\\./)?build\\.sh)(?![\\w/])",
  "iy",
);
/** Where the sentence goes on behind a command that is not in quotes. */
const SENTENCE_WORD =
  "(?:do\\s+not|don['\u2019]?t|never|and|or|then|if|before|after|but|while|unless|when|until|so|to|for|in|on|at|with|without|from|into|as|which|that|it|please|again|now|first|once|twice|because|except|every|today|tomorrow|later|instead|also|too|here|there|locally|only|quickly|slowly|carefully|afterwards?|finally|immediately|yourself|\\w+\\s+times)(?=[\\s.,;:!?]|$)";
const ARGUMENT_RE = new RegExp(`\\s+(?!${SENTENCE_WORD})((?:[^\\s"'\`,]|"[^"\\n]*"|'[^'\\n]*')+)`, "iy");
/** These take a word behind them for an argument only where it looks like one: "npm test quickly" does not. */
const TAKES_FLAGS_RE = /^(?:npm|pnpm|yarn|pytest|git|dotnet)\b/i;
const RUN_LEAD_RE = /\b(?:(?:only\s+)?(?:run|running|execute|executing|start|starting|launch|launching)\s+(?:(?:the\s+)?command\s*:?\s+|(?:the\s+|my\s+|our\s+|all\s+)*tests?\s+(?:with|using)\s+)?|(?:and|then)\s+(?=[\w./]))/gi;

interface CommandsInClause {
  readonly commands: readonly string[];
  readonly blocked: readonly string[];
  /** The words around them that are no part of a command. */
  readonly around: readonly string[];
}

const CHECK_LEAD = "(?:\\b(?:(?:re-?)?run|running|execute|executing|start|verify|verifying|check|checking|make\\s+sure|ensure|do|are|is)\\s+(?:that\\s+)?)?(?:\\b(?:the|an?|all|our|my|full|whole|entire|existing|unit|project(?:['\u2019]s)?)\\s+)*";
const CHECK_TAIL = "(?:\\s+(?:(?:of\\s+|for\\s+)?(?:(?:the|this|my|our|whole)\\s+)*(?:app|project|code(?:base)?|bundle|site|everything)|script|(?:(?:all|still)\\s+)*(?:pass(?:es|ing)?|succeeds?|works?)|(?:is|are)\\s+(?:green|clean|ok|okay|fine))\\b)*";
/** What a project calls its checks, and the scripts that may stand for each. */
const PROJECT_CHECKS = (
  [
    ["type[- ]?check(?:ing)?|check\\s+(?:the\\s+)?types?|types|tsc", ["typecheck", "check"]],
    ["lint(?:er|ing)?|eslint", ["lint"]],
    ["tests?(?:\\s+suite)?|vitest", ["test"]],
    ["(?<=\\brun\\s+(?:the\\s+)?)check", ["check", "test"]],
    ["build|compile", ["build"]],
  ] as const
).map(([words, scripts]) => ({ scripts, asked: new RegExp(`${CHECK_LEAD}(?<![\\w./-])(?:${words})\\b(?![./-]?\\w)${CHECK_TAIL}`, "i") }));

function extractCommandsFromClause(
  clause: string,
  pkgScripts: Record<string, string>,
  constraints: MissionNegativeConstraints,
  workspaceRoot?: string,
): CommandsInClause {
  const commands: string[] = [];
  const blocked: string[] = [];
  const spans: [number, number][] = [];
  const seen = new Set<string>();
  const isCommand = (line: string): boolean => SAFE_COMMAND_PREFIX_RE.test(line) || DANGEROUS_SHELL_CHAIN_RE.test(line);
  const add = (raw: string, start: number, end: number): void => {
    spans.push([start, end]);
    const clean = raw.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    const allowed = !DANGEROUS_SHELL_CHAIN_RE.test(clean) && checkCommandAgainstConstraints(clean, constraints, workspaceRoot).allowed;
    (allowed ? commands : blocked).push(clean);
  };

  const masked = maskQuotedText(clause);
  for (const lead of masked.matchAll(RUN_LEAD_RE)) {
    const from = lead.index + lead[0].length;
    const quoted = new RegExp(`${QUOTED}+`, "y");
    quoted.lastIndex = from;
    const run = quoted.exec(masked);
    if (run) {
      const line = clause.slice(from + 1, from + run[0].length - 1);
      if (isCommand(line)) add(line, lead.index, from + run[0].length);
      continue;
    }
    RUNNER_RE.lastIndex = from;
    const runner = RUNNER_RE.exec(clause)?.[0];
    if (!runner || spans.some(([start, end]) => from >= start && from < end)) continue;
    let end = from + runner.length;
    for (let behindFlag = false; ; ) {
      ARGUMENT_RE.lastIndex = end;
      const arg = ARGUMENT_RE.exec(clause);
      const word = arg?.[1] ?? "";
      if (!arg || (TAKES_FLAGS_RE.test(runner) && !behindFlag && !/^-|[./:=\d&|;<>]/.test(word))) break;
      behindFlag = word.startsWith("-");
      end += arg[0].length;
    }
    add(clause.slice(from, end), lead.index, end);
  }
  for (const m of clause.matchAll(BACKTICK_COMMAND_RE)) {
    if (isCommand(m[1]?.trim() ?? "") && !spans.some(([start, end]) => m.index >= start && m.index < end)) add(m[1] ?? "", m.index, m.index + m[0].length);
  }
  // "Run node check.mjs && rm -rf keep.txt", "run rm -rf build"
  const unquoted = /\b(?:run|running|execute|executing)\s+(\S[^\n]*)/i.exec(masked);
  if (spans.length === 0 && unquoted?.[1] && DANGEROUS_SHELL_CHAIN_RE.test(unquoted[1])) add(unquoted[1], unquoted.index, clause.length);

  const wordsAround = (): string[] => {
    const around: string[] = [];
    let at = 0;
    for (const [start, end] of [...spans.sort((x, y) => x[0] - y[0]), [clause.length, clause.length] as const]) {
      const between = clause.slice(at, start);
      const words = unreadWords(between) && unreadWords(between.replace(/^\s*to\s+(?:(?:verify|check|test)\s*$)?/i, ""));
      if (words && !asksForOutcome(words, true)) around.push(clause.slice(at, start).trim());
      at = end;
    }
    return around;
  };
  if (spans.length > 0) return { commands, blocked, around: wordsAround() };

  // "Run the tests": the project says which command that is.
  const checks = PROJECT_CHECKS.flatMap(({ scripts, asked }) => {
    const script = scripts.find((name) => pkgScripts[name]);
    const m = script ? asked.exec(masked) : null;
    return script && m ? [{ line: script === "test" ? "npm test" : `npm run ${script}`, at: m.index, end: m.index + m[0].length }] : [];
  });
  for (const { line, at, end } of checks.sort((a, b) => a.at - b.at)) add(line, at, end);
  // Any other word means that something else, or less, is wanted: "fix the failing tests".
  return wordsAround().length === 0 ? { commands, blocked, around: [] } : { commands: [], blocked, around: [] };
}

/** "Check my code with npm test": running it is how it is checked. */
const CHECKS_WITH_RE = new RegExp(`${STEP_LEAD}(?:(?:re-?)?check|verify|validate|test|confirm|prove|lint|build|try|make\\s+sure|see)\\b(?!.*\\bonly\\b)[^\uE000]*?\\s(?:with|using|via|by\\s+running)\\s+(?=${RUNNER_RE.source}|\uE000)`, "i");

/** The same for "npm run lint" without a verb, as in "run npm test and then npm run lint". */
function readCommands(clause: string, ...project: Parameters<typeof extractCommandsFromClause> extends [string, ...infer Rest] ? Rest : never): CommandsInClause {
  const checks = CHECKS_WITH_RE.exec(maskQuotedText(clause))?.[0];
  if (checks !== undefined) {
    const run = extractCommandsFromClause(`Run ${clause.slice(checks.length)}`, ...project);
    if (run.commands.length + run.blocked.length > 0) return run;
  }
  RUNNER_RE.lastIndex = 0;
  if (RUNNER_RE.test(clause)) {
    const run = extractCommandsFromClause(`Run ${clause}`, ...project);
    if (run.around.length === 0) return run;
  }
  return extractCommandsFromClause(clause, ...project);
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

const DOING_RE = /^\w+ing\b/i;
/** What he does himself; a yes from him is what a step waits for. */
const HIS_OWN_DOING_RE = /^(?:i|we)\s+(?!(?:\w+\s+)?(?:approve|confirm|agree|allow|say|said|tell|told)\b)/i;
/** Puts "Write report after running tests", "Run a before replacing b", "After you run a, replace b" and "Before writing report, run tests" in the order of the work. */
function reorderTemporalClauses(clauses: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < clauses.length; i += 1) {
    const clause = clauses[i] ?? "";
    const next = (clauses[i + 1] ?? "").trim();
    const [, when, other = ""] = /^(before|after|once)\s+(?:you\s+)?(.+)$/is.exec(clause) ?? [];
    if (when && next && !isNegativeClause(next)) {
      // "Before I commit, run the tests"
      if (HIS_OWN_DOING_RE.test(other)) continue;
      if (/^(?:i|we)\b/i.test(other)) {
        out.push(clause);
        continue;
      }
      if (when.toLowerCase() === "before") {
        out.push(next, other);
        i += 1;
        continue;
      }
      if (leadsWithVerb(other) || DOING_RE.test(other)) {
        out.push(other);
        continue;
      }
    }
    const m = /^(.+?)\s+(after|before)\s+(?!that\b)(.+)$/is.exec(maskQuotedText(clause));
    const first = clause.slice(0, (m?.[1] ?? "").length).trim();
    const behind = clause.slice(clause.length - (m?.[3] ?? "").length).trim();
    // "Run npm test before you commit"
    const own = /^(?:you|we|i)\s+(.+)$/is.exec(behind)?.[1];
    const second = own !== undefined && leadsWithVerb(own) ? own : behind;
    const areSteps = second === own || DOING_RE.test(second) || COMMAND_INTENT_RE.test(second) || WRITE_OR_EDIT_INTENT_RE.test(second) || RESEARCH_INTENT_RE.test(second);
    if (!m || !areSteps || isFiller(clause)) out.push(clause);
    else out.push(...(m[2]?.toLowerCase() === "after" ? [second, first] : [first, second]));
  }
  return out;
}

/** "Leaving the first one", "but keep the last foo", "skip the second" */
const KEEPS_ONE_RE = /^(?:(?:and|but|while)\s+)*(?:(?:keep|leav|preserv|without)\w*\s.*\b(?:first|second|third|last|\d+(?:st|nd|rd|th))\b|(?:keep|leav)\w*\s+one\b(?!\s+(?:cop|backup|eye))|(?:skip|ignor|spar|exclud|omit|except|not|do\s+not|don['\u2019]?t)\w*\s(?:[\w'\u2019]+\s+){0,3}(?:first|second|third|fourth|last|\d+(?:st|nd|rd|th))(?:\s+(?:one|match|occurrence|instance|time|mention|place))?\W*$)/i;
/** What takes the goal back: "Never mind.", "wait, forget that" */
const TAKES_BACK_RE = /^(?:(?:actually|and|but|no|oh|sorry|wait|hm+|please)\b[\s,]*)*(?:never\s*mind|(?:forget|cancel|scratch|undo|stop|skip|drop)(?:\s+(?:about\s+)?(?:it|that|this|all|everything|the\s+(?:whole\s+)?(?:goal|mission|thing)))?|(?:do\s+not|don['\u2019]?t)(?:\s+(?:do\s+(?:it|that|this|anything)|bother|start))?)\W*$/i;

/** "Anna with Eva in b.csv", "x -> y", "same for Uncle", "newest first" */
const WORK_WITHOUT_VERB_RE = new RegExp(`->|=>|[\\u2192\\u21D2]|^(?:the\\s+)?same\\b|^(?:\\S+\\s+){1,3}(?:with|by|to|into)\\s+(?:\\S+\\s+){1,3}(?:in|of)\\s+\\S+\\.\\w+$|^(?:\\S+\\s+){1,3}(?:first|last)$`, "i");
/** "The width to 1024", said behind "set the title to x". */
const PAIR_RE = /^(?:and\s+)?(?:the\s+)?[\w.-]+\s+to\s+(?:\S+|(["'`]).*\1)$/i;
const HAS_SUBJECT_RE = /^(?:i|we|it|he|she|they|you|this|that|there|the|my|our|his|her|a|an)\b/i;
const SAYS_NO_RE = /\b(?:not?|never|nothing|none|cannot|without)\b|n['\u2019]t\b/i;
const FOR_NOW_RE = /\b(?:for\s+(?:now|the\s+moment|the\s+time\s+being)|temporarily)\b/i;
const THIS_FILE_RE = /\bonly\s+(?:this|that)\b|\bmore\b/i;
/** "It has to be in uppercase" */
const OUGHT_RE = /\b(?:must|should|ought|shall|(?:has|have|needs?)\s+to)\b/i;
/** The words of a sentence that name something: "tests" and "test" are the same. */
const namesOf = (text: string): string[] => text.toLowerCase().split(/[^a-z0-9]+/).map((word) => word.replace(/(?:ing|s)$/, "")).filter((word) => word.length > 2 && !STOP_WORDS.has(word));

/** Why a sentence that became no step stops the rest of the goal. Null for a remark, which is every sentence that neither asks for work nor picks a match or a line. */
function whyUnclear(words: string): string | null {
  const masked = maskQuotedText(words);
  const said = words.slice(0, 160);
  if (KEEPS_ONE_RE.test(masked)) return `I can't follow "${said}": I can change every match, or only the first one. To change another one, name its line, such as "on line 2".`;
  // "The file has 4 lines" speaks of all of them.
  if (NAMES_LINES_RE.test(masked) && !/\b(?:has|have|had)\s+(?:\w+\s+)?\d+\s+lines?\b/i.test(masked) && !LEADS_WITH_CHANGING_RE.test(masked)) {
    const number = /\blines?\s+(\d+)/i.exec(masked)?.[1];
    return number
      ? `I could not tell what "${said}" asks for. To change only that line, write "on line ${number}"; to keep it as it is, write "leave line ${number} alone".`
      : `I could not tell which lines "${said}" means. Write the line number, such as "on line 2" or "on lines 2-4".`;
  }
  if (/^(?:before|until|after)\s+(?:i|we)\s+(?:approve|confirm|agree|allow)/i.test(masked)) return `Every change and every command waits for your approval, so leave "${said}" out.`;
  return asksForWork(masked) || onlyNamesFiles(masked) || WORK_WITHOUT_VERB_RE.test(masked) ? `I could not turn "${said}" into a step. ${GOAL_HELP}` : null;
}

/** "If a.txt contains x", "tomorrow at 9", "every day": a mission does its steps at once, in their order. */
const TIME_LEAD_RE =
  /^(?:(?:and|but|then)\s+)*(?:tomorrow|tonight|later|(?:next|this)\s+(?:week|month|morning|evening|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|every\s+(?:\w+\s+)?(?:day|night|hour|week|month|morning|evening|minute|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|(?:at|by)\s+(?:\d{1,2}(?::\d\d|\s*(?:am|pm|o['\u2019]clock))|noon|midnight)|in\s+\d+\s+(?:minutes?|hours?|days?)|daily|hourly|weekly)\b/i;

/** "Tomorrow we open": tells what is to happen then. */
const TELLS_WHEN_RE = new RegExp(`${TIME_LEAD_RE.source}\\s+(?:i|we|it|he|she|they|there|the|my|our)\\b`, "i");

/** "Don't touch the last line": a rule about lines that names none. */
const RULE_ABOUT_SOME_LINE_RE = /\b(?:last|final|bottom|top|next|previous|middle|penultimate|header|title)\s+(?:\w+\s+)?lines?\b/i;

/** A step without the texts that its edits put in or look for: "set path to /usr/bin" is about no such file. */
function withoutTexts(clause: string, edits: readonly SurgicalFileEdit[]): string {
  const texts = edits.flatMap((e) => (e.op === "replace_text" ? [e.find, e.replace] : e.op === "set_value" ? [e.value] : e.op === "extract_report" ? [] : e.content.split("\n")));
  return texts.reduce((rest, text) => (text ? rest.replaceAll(text, " ") : rest), clause);
}

const EVERY_RE = /\b(?:all|every|each|both|any|everywhere|throughout|wherever|globally|renam(?:e|ing))\b/i;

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
  const goal = tidyGoal(input.goal);
  const goalSnippet = goal.slice(0, 160);
  const workspaceRoot = input.workspaceRoots?.[0];
  const pkgScripts = readPackageScripts(input.workspaceRoots);
  const said = takeLineProtections(goal);
  const { protections, rest } = said;
  const constraints = constraintsOf(said);
  const hasNegatives = hasAnyNegativeConstraint(constraints) || constraints.unparsedNegativeClauses.length > 0;
  const restrictions = new Set<string>(constraints.rawClauses.map((c) => c.toLowerCase()));
  const orderedClauses = reorderTemporalClauses(goalClauses(rest, restrictions));
  /** Parts of the goal that only tell something. The card names them, since that is a reading of his words. */
  const remarks: string[] = [];
  /** Work inside another program, which no step of a mission does. */
  const elsewhere: string[] = [];
  /** What the steps so far did, for a report on them. */
  const stepsSoFar: string[] = [];
  const forbidden: string[] = [];
  /** Wants an answer, which no step gives. */
  const unanswered: string[] = [];
  /** Changes that are asked for in every place. */
  const everywhere = new WeakSet<SurgicalFileEdit>();
  const detectedIntents: string[] = [];
  const nodes: HtnLeafNodeSpec[] = [];
  const verificationCriteria: GoalVerificationCriterion[] = [];
  let prevNodeId: string | null = null;
  let stepIndex = 0;
  let lastMentionedFiles: string[] = [];
  let emittedExternalGate = false;

  /** Adds one step behind the others; `inputs` is what its worker gets besides the goal. */
  const addStep = (
    name: string,
    title: string,
    capability: HtnLeafNodeSpec["capability"],
    minutes: number,
    inputs: Readonly<Record<string, unknown>>,
    { kind, target, description }: Omit<GoalVerificationCriterion, "nodeId">,
    more: Partial<Pick<HtnLeafNodeSpec, "dependsOn" | "irreversibleGate">> = {},
  ): string => {
    stepIndex += 1;
    const nodeId = `node-${stepIndex}-${name}`;
    nodes.push({
      nodeId,
      title,
      capability,
      estimatedDurationMs: minutes * 60_000,
      scopedInputs: { goal: goalSnippet, ...inputs, verificationKind: kind },
      dependsOn: prevNodeId ? [prevNodeId] : [],
      ...more,
    });
    verificationCriteria.push({ nodeId, kind, ...(target === undefined ? {} : { target }), description });
    prevNodeId = nodeId;
    return nodeId;
  };

  const look = (title: string, query: string, description: string, inputs: Readonly<Record<string, unknown>> = {}): void => {
    detectedIntents.push("workspace_research");
    addStep("scope-research", title, "read_only_research", 5, { phase: "scope_audit", query, ...inputs }, { kind: "receipt_verified", target: query, description });
  };

  const addExternalGate = (): void => {
    if (emittedExternalGate) return;
    emittedExternalGate = true;
    detectedIntents.push("irreversible_external_gate");
    addStep(
      "external-submit-gate",
      "External publish / submit (irreversible gate)",
      "build_fix",
      5,
      { phase: "external_submit", externalTarget: "remote-release" },
      { kind: "receipt_verified", target: "external_submit", description: "Requires explicit owner approval before any irreversible external side effect." },
      { irreversibleGate: true },
    );
  };

  const refuse = (reason: string, clause: string, target?: string): void => {
    detectedIntents.push(`partial_edit_needs_spec:${target ?? "unspecified"}`);
    const editIntent = { action: "partial_edit_requires_spec", ...(target ? { targetPath: target } : {}), instruction: clause.slice(0, 200), reason };
    addStep(
      "edit-file",
      target ? `Change ${target} (not clear enough)` : "A step that is not clear enough",
      "CodeAct",
      6,
      { phase: "implement_cow", editIntent },
      { kind: "receipt_verified", ...(target ? { target } : {}), description: "Nothing is changed until the goal says exactly what to change." },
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
      look(`Read ${readSourceFirst} before writing report`, readSourceFirst, `Confined read-only inspection of "${readSourceFirst}" precedes report write.`, { supporting: true });
    }
    for (const planned of allowed) {
      const keep = protectedLinesFor(protections, planned.relativePath);
      const edit: SurgicalFileEdit = keep.length > 0 && planned.op !== "append" ? { ...planned, keepLines: keep } : planned;
      if (EVERY_RE.test(maskQuotedText(clause))) everywhere.add(edit);
      const target = edit.relativePath;
      stepsSoFar.push(`${editTitle(edit)}: done`);
      detectedIntents.push(`file_${edit.op}:${target}`, `verify_artifact:${target}`);
      const editNodeId = addStep(
        edit.op === "write" || edit.op === "extract_report" ? "write-file" : "edit-file",
        editTitle(edit),
        "CodeAct",
        6,
        { phase: "implement_cow", artifactPath: target, edits: [edit] },
        { kind: "content_diff_verified", target, description: `File "${target}" matches expected content, diff scope, and SHA-256 hash inside allowedWriteRoots after explicit approval.` },
        { irreversibleGate: true },
      );
      addStep(
        "verify-file",
        `Verify ${target} content & diff`,
        "ui_verify",
        2,
        { phase: "verify_artifact", artifactPath: target, sourceEditNodeId: editNodeId, supporting: true, edits: [edit] },
        {
          kind: "content_diff_verified",
          target,
          description: `Independent read-only verification confirms "${target}" matches post-edit SHA-256, expected diff scope, and required content (no stale or placeholder bytes).`,
        },
      );
      lastMentionedFiles = [edit.relativePath];
    }
  };

  const wholeGoal = goal.replace(/(?<![\s.!?])[\s.!?]+$/, "").toLowerCase();
  const readEdit = (step: string): ClauseEditResult | null => parseSurgicalEditFromClause(step, goalSnippet, workspaceRoot, lastMentionedFiles);
  const asksQuestion = (clause: string): boolean =>
    WANTS_ANSWER_RE.test(clause) || ASKS_RE.test(clause) || (MAY_ASK_RE.test(clause) && goal.includes(`${clause}?`));
  const isUnderstood = (step: string): boolean => {
    if (isNegativeClause(step)) return false;
    if ((readEdit(step)?.edits ?? []).length > 0) return true;
    const run = readCommands(step, pkgScripts, constraints, workspaceRoot);
    return run.commands.length > 0 && run.around.length === 0;
  };
  /** Sentences that are no step. Those that may limit one are found when all steps are known. */
  const leftOver: string[] = [];
  const askedAbout = new Set(constraints.unparsedNegativeClauses.map((c) => c.toLowerCase()));
  const todo = orderedClauses.flatMap((clause, i) => {
    if (isUnderstood(clause)) return [clause];
    const pairs = /^\W*set\b/i.test(clause) ? stepsOfPairs(clause) : [];
    if (pairs.length > 0 && pairs.every(isUnderstood)) return pairs;
    const setting = orderedClauses.slice(0, i).reverse().find((before) => !PAIR_RE.test(before));
    const next = setting !== undefined && PAIR_RE.test(clause) ? goesOnSetting(setting, clause) : null;
    return [next !== null && isUnderstood(next) ? next : clause];
  });
  for (const [at, whole] of todo.entries()) {
    if (isNegativeClause(whole)) {
      const named = extractMentionedFiles(whole);
      if (named.length > 0) lastMentionedFiles = named;
      continue;
    }
    if (tellsOfTheProduct(whole)) {
      remarks.push(whole);
      continue;
    }
    if (isFiller(whole) || (askedAbout.has(whole.toLowerCase()) && !isUnderstood(whole))) continue;
    if (limitsTheWhole(whole) && !isUnderstood(whole)) {
      leftOver.push(whole);
      continue;
    }
    const beside = splitRemark(whole, isUnderstood);
    if (beside) remarks.push(beside.remark);
    const clause = beside?.step ?? whole;
    const filesInClause = extractMentionedFiles(clause);

    // 0. Out-of-workspace path traversal / absolute system path attempt on mutating clauses -> fail closed immediately!
    const parsedEdit = readEdit(clause);
    const badPath =
      WRITE_OR_EDIT_INTENT_RE.test(clause) || LEADS_WITH_CHANGING_RE.test(clause) ||
      /\b(?:overwrite|erase|wipe|truncate|delete|remove|rm|unlink|rename|move|copy|cp|mv)\b/i.test(clause)
        ? detectOutOfWorkspacePathAttempt(withoutTexts(clause, parsedEdit?.edits ?? []))
        : null;
    if (badPath) {
      detectedIntents.push(`blocked_out_of_workspace_path:${badPath}`);
      addStep(
        "out-of-workspace-refused",
        `Refuse out-of-workspace target ${badPath.slice(0, 48)}`,
        "CodeAct",
        1,
        { phase: "out_of_workspace_guard", editIntent: { action: "out_of_workspace_refused", targetPath: badPath, instruction: clause.slice(0, 200) } },
        { kind: "receipt_verified", target: badPath, description: `Out-of-workspace path "${badPath}" refused fail-closed with zero writes.` },
        { irreversibleGate: false },
      );
      continue;
    }

    const behindCommand = nodes.at(-1)?.scopedInputs?.["command"] !== undefined;
    if (behindCommand && SAVES_OUTPUT_RE.test(clause)) {
      refuse(`I can't put what a command prints into a file. Leave "${clause.slice(0, 120)}" out: the mission itself shows how the command ended.`, clause, filesInClause[0]);
      continue;
    }
    if (nodes.length > 0 && filesInClause.length === 0 && asksForOutcome(clause, behindCommand)) continue;
    const isCondition = CONDITION_LEAD_RE.test(clause);
    // "When I opened the page, the title looked wrong": there is no step that this could hold back.
    const next = todo[at + 1];
    const tells = isCondition ? next !== undefined && goal.includes(`${clause}, ${next}`) && !asksForWork(next) && !isUnderstood(next) : TELLS_WHEN_RE.test(clause);
    if (!tells && (isCondition || TIME_LEAD_RE.test(clause))) {
      refuse(
        isCondition
          ? `I can't decide "${clause.slice(0, 160)}" in a mission. Its steps run in their order, and a step that fails ends it, so leave that out and write only what should happen.`
          : `A mission starts at once, so I can't follow "${clause.slice(0, 160)}". Leave it out, or start the mission when it is time.`,
        clause,
        filesInClause[0],
      );
      continue;
    }

    const looksOnly = LEADS_WITH_LOOKING_RE.test(clause);
    const deletes = readLead(clause) === "delete";
    const forbidsAll = constraints.readOnly || (deletes ? constraints.forbidAllDeletes : constraints.forbidAllWrites && !constraints.allowedWritePaths?.length);
    if (parsedEdit?.reportOnSteps !== undefined && stepsSoFar.length > 0) {
      const relativePath = parsedEdit.reportOnSteps;
      planFileEdits([{ op: "write", relativePath, content: `# Report: ${relativePath}\n\n${stepsSoFar.map((step) => `- ${step}`).join("\n")}\n` }], undefined, clause);
      continue;
    }
    // An edit that is fully understood is an edit, whatever words its text holds ("publish", "npm test").
    const edits = (parsedEdit?.edits ?? []).filter((e) => !looksOnly || e.op === "extract_report");
    if (edits.length > 0) {
      planFileEdits(edits, parsedEdit?.readSourceFirst, clause);
      continue;
    }

    const httpProbes = extractLoopbackHttpIntents(clause);
    const cmdRes = readCommands(clause, pkgScripts, constraints, workspaceRoot);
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
        const target = `${probe.origin}${probe.probePath}`;
        detectedIntents.push(`http_probe:${target}`);
        addStep(
          "http-verify",
          `Verify loopback ${target}`,
          "ui_verify",
          3,
          { phase: "verify_ui", stagingOrigin: probe.origin, probePath: probe.probePath },
          { kind: "http_2xx", target, description: `Loopback GET ${target} returns HTTP 2xx/3xx.` },
        );
      }
      if (filesInClause.length > 0) lastMentionedFiles = filesInClause;
      continue;
    }

    // 1b. Web search / external URL lookup
    if (WEB_SEARCH_OR_EXTERNAL_FETCH_RE.test(clause)) {
      const offline = constraints.forbidNetwork || constraints.readOnly;
      const [local] = filesInClause;
      if (offline) detectedIntents.push("blocked_prohibited_network");
      if (local !== undefined && (offline || CACHED_LOCAL_FALLBACK_RE.test(clause))) {
        look(
          offline ? `Inspect local ${local.slice(0, 48)} (offline)` : `Inspect cached ${local.slice(0, 48)}`,
          extractResearchQuery(clause, filesInClause),
          offline ? "Confined offline workspace inspection only; network search omitted." : `Confined read-only inspection of cached "${local}".`,
        );
        lastMentionedFiles = filesInClause;
      } else if (!offline) {
        const webSearchQuery = extractResearchQuery(clause, []);
        detectedIntents.push("web_search");
        addStep(
          "web-search",
          `Web search "${webSearchQuery.slice(0, 48)}"`,
          "read_only_research",
          5,
          { phase: "web_search", webSearchQuery },
          { kind: "receipt_verified", target: webSearchQuery, description: `External web lookup for "${webSearchQuery}" (fails closed offline with zero disk writes).` },
        );
      }
      continue;
    }

    // 2. Irreversible external submit / publish / deploy / push
    if (IRREVERSIBLE_EXTERNAL_RE.test(clause) && cmdRes.commands.length === 0) {
      addExternalGate();
      if (filesInClause.length > 0) lastMentionedFiles = filesInClause;
      continue;
    }

    // 3. Concrete command execution (ALWAYS approval-gated before spawning!)
    if (cmdRes.commands.length > 0) {
      // "Run npm run lint and fix errors": the second half is a wish of its own.
      const wishes = cmdRes.around.map((words) => words.replace(/^(?:(?:and|then|also)\s+)+/i, ""));
      const unread = cmdRes.around.find((words, i) => !/^(?:and|then)\s/i.test(words) || !leadsWithVerb(wishes[i] ?? ""));
      if (unread !== undefined) {
        const line = cmdRes.commands[0] ?? "";
        refuse(
          `I can't follow "${unread.slice(0, 160)}" next to the command "${line.slice(0, 120)}". If it belongs to the command, put the whole line in backticks. If not, write it as a step of its own; steps run in their order, and one that fails ends the mission.`,
          clause,
        );
        continue;
      }
      const [wish] = wishes;
      if (wish !== undefined) {
        refuse(`I could not turn "${wish.slice(0, 160)}" into a step. ${GOAL_HELP}`, wish);
        continue;
      }
      for (const cmd of cmdRes.commands) {
        stepsSoFar.push(`${cmd} ran without an error`);
        detectedIntents.push(`run_command:${cmd}`);
        addStep(
          "run-command",
          `Run & verify: ${cmd.slice(0, 64)}`,
          "build_fix",
          10,
          { phase: "verify_build", command: cmd },
          { kind: "exit_code_zero", target: cmd, description: `Scoped command "${cmd}" exits with code 0 after explicit approval.` },
          { irreversibleGate: true },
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
    if (parsedEdit?.editIntentOnly && !looksOnly && !isManner(clause)) {
      const target = parsedEdit.editIntentOnly.targetPath;
      const blocked = target ? !checkFileMutationAgainstConstraints(target, deletes ? "delete" : "edit", constraints, workspaceRoot).allowed : forbidsAll;
      if (blocked) {
        detectedIntents.push(`blocked_prohibited_write:${target ?? "unspecified"}`);
        forbidden.push(clause);
        continue;
      }
      const aboutFile = target !== undefined || filesInClause.length > 0 || new RegExp(`\\blines?\\b|\\.(?:${FILE_EXT_PATTERN})\\b`, "i").test(maskQuotedText(clause));
      const steps = parsedEdit.editIntentOnly.reason?.startsWith(SEVERAL_CHANGES) ? stepsOfPairs(clause) : [];
      const said = steps.length > 0 ? `${SEVERAL_CHANGES} For example: ${steps.join(". ")}.` : aboutFile ? parsedEdit.editIntentOnly.reason : undefined;
      refuse(said ?? `I could not turn "${clause.slice(0, 160)}" into a step. ${GOAL_HELP}`, clause, target);
      if (target) lastMentionedFiles = [target];
      continue;
    }
    if (LEADS_WITH_CHANGING_RE.test(clause) && !isManner(clause) && !UNSUPPORTED_DOMAIN_TASK_RE.test(clause)) {
      if (forbidsAll) {
        detectedIntents.push("blocked_prohibited_write:unspecified");
        forbidden.push(clause);
        continue;
      }
      refuse(`I could not turn "${clause.slice(0, 160)}" into a step. ${GOAL_HELP}`, clause, filesInClause[0]);
      continue;
    }

    if (WANTS_COMMAND_RE.test(clause) && !UNSUPPORTED_DOMAIN_TASK_RE.test(clause) && !constraints.forbidAllCommands) {
      refuse(`I found no command that a mission can run for "${clause.slice(0, 160)}". Name one, for example: Run npm test.`, clause);
      continue;
    }

    // 5. Read-only research / inspect / read / summarize clause
    const needsOtherProgram = UNSUPPORTED_DOMAIN_TASK_RE.test(clause) && filesInClause.length === 0;
    const wantsAnswer = asksQuestion(clause);
    if (wantsAnswer) unanswered.push(clause);
    const asks = filesInClause.length > 0 && wantsAnswer;
    // "My boss will check it" tells of somebody else.
    if ((asks || (RESEARCH_INTENT_RE.test(clause) && (todo.length === 1 || asksForWork(clause)))) && !needsOtherProgram && !isManner(clause)) {
      const targetFiles =
        filesInClause.length > 0
          ? filesInClause
          : PRONOUN_FILE_REF_RE.test(clause)
            ? lastMentionedFiles
            : [];
      const query = extractResearchQuery(clause, targetFiles);
      look(`Inspect workspace for "${query.slice(0, 48)}"`, query, `Confined read-only workspace inspection records a verified receipt for "${query}".`);
      if (targetFiles.length > 0) lastMentionedFiles = targetFiles;
      continue;
    }

    if (filesInClause.length > 0) lastMentionedFiles = filesInClause;
    if (needsOtherProgram) {
      elsewhere.push(clause.slice(0, 160));
      continue;
    }
    if (wantsAnswer || clause.toLowerCase() === wholeGoal) continue;
    // "Violets are purple, not blue": the end of what he tells.
    const goesOn = goal.includes(`${leftOver.at(-1)}, ${clause}`) && !asksForWork(clause);
    const unclear = goesOn ? null : whyUnclear(clause);
    const leads = /^\s*(?:->|=>|[\u2192\u21D2])/.test(goal.slice(goal.indexOf(clause) + clause.length));
    const joined = leads || /\b(?:and|then)\s+(?:(?:also|then|please)\s+)*$/i.test(goal.slice(0, Math.max(0, goal.indexOf(clause)))) && !HAS_SUBJECT_RE.test(clause);
    if (unclear !== null || joined) refuse(unclear ?? `I could not turn "${clause.slice(0, 160)}" into a step. ${GOAL_HELP}`, clause, filesInClause[0]);
    else if (goesOn) leftOver.push(`${leftOver.pop() ?? ""}, ${clause}`);
    else leftOver.push(clause);
  }

  const isEdit = (n: HtnLeafNodeSpec): boolean => Array.isArray(n.scopedInputs?.["edits"]);
  // The card asks him to compare a step with what says how much, or says no to a thing or names a file that the step is about.
  const stepNames = new Set(nodes.flatMap((n) => namesOf(`${n.title} ${String(n.scopedInputs?.["command"] ?? "")}`)));
  const mayLimit = (said: string): boolean =>
    limitsTheWhole(said) || OUGHT_RE.test(said) || extractMentionedFiles(said).length > 0 || (SAYS_NO_RE.test(said) && namesOf(said).some((name) => stepNames.has(name)));
  const limits = leftOver.filter(mayLimit);
  remarks.push(...leftOver.filter((said) => !limits.includes(said)));
  const vagueRule = constraints.unparsedNegativeClauses.find((c) => !protections.some((p) => p.words === c) && RULE_ABOUT_SOME_LINE_RE.test(maskQuotedText(c)));
  if (vagueRule !== undefined && nodes.some(isEdit)) {
    refuse(`I need the number of the line in "${vagueRule.slice(0, 160)}", such as "leave line 3 alone".`, vagueRule);
  }
  const keepsOne = constraints.unparsedNegativeClauses.find((c) => KEEPS_ONE_RE.test(maskQuotedText(c)) && !NAMES_LINES_RE.test(c));
  if (keepsOne !== undefined && nodes.some(isEdit)) refuse(whyUnclear(keepsOne) ?? "", keepsOne);
  const takenBack = [...orderedClauses, ...constraints.rawClauses, ...constraints.unparsedNegativeClauses].find((c) => TAKES_BACK_RE.test(c));
  if (takenBack !== undefined && nodes.length > 0) refuse(`Your goal says "${takenBack.slice(0, 160)}", so I left everything alone. Write a new goal with only what should happen.`, takenBack);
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
  // What a rule took away is no result either: the person says which of the two is meant.
  if (forbidden[0] !== undefined && nodes.every((n) => isLooking(n))) {
    const wish = forbidden[0].slice(0, 160);
    const rules = [...constraints.rawClauses, ...constraints.unparsedNegativeClauses].filter((c) => c !== wish);
    const file = extractMentionedFiles(wish)[0]?.toLowerCase();
    const rule = rules.find((c) => file !== undefined && c.toLowerCase().includes(file)) ?? rules[0] ?? (constraints.readOnly ? "read-only" : "");
    // The rest of his sentence may hold an exception: "do not edit anything except a.ts".
    const from = Math.max(0, goal.indexOf(rule));
    const said = rule && goal.startsWith(rule, from) ? rule + (/^(?:[^.!?\n;]|\.(?=\w))*/.exec(goal.slice(from + rule.length))?.[0] ?? "") : rule;
    refuse(
      said
        ? `Your goal says "${said.slice(0, 160)}", which forbids "${wish}". Leave out the one you don't want.`
        : DANGEROUS_SHELL_CHAIN_RE.test(wish)
          ? `I can't run "${wish}". A mission runs one program per step, without pipes, redirects or other signs of the shell, and never sudo, curl, wget or rm -rf. Write one step for each program, for example: Run npm test. Run npm run build.`
          : `Your goal leaves out what "${wish}" would change. Leave one of the two out.`,
      wish,
    );
  }
  const isExternal = (n: HtnLeafNodeSpec): boolean => n.scopedInputs?.["phase"] === "external_submit";
  // Sending something out is still asked about, and that nothing was made for it is said with it.
  if (elsewhere[0] !== undefined && !(nodes.some(isExternal) && nodes.every((n) => isLooking(n) || isExternal(n)))) {
    refuse(`I can't do "${elsewhere[0]}": a mission can't work inside programs such as Blender, Unity or Unreal. It can run a command for them, for example: Run blender --background scene.blend. It can also change text files and write reports.`, elsewhere[0]);
  }
  // Only looking is no result when the goal asked for more than that.
  const [against] = constraints.contradicted ?? [];
  const changes = nodes.find(isEdit)?.title;
  if (against !== undefined && changes !== undefined) refuse(`Your goal says "${against.slice(0, 160)}", which forbids "${changes}". Leave out the one you don't want.`, against);
  if (nodes.length + unanswered.length > 0 && nodes.every((n) => isLooking(n) || isExternal(n))) {
    const [question] = unanswered;
    if (question !== undefined && !nodes.some(isExternal)) {
      const example = [...lastMentionedFiles, ...extractMentionedFiles(goal)].find((file) => ruleAgainstReading(file) === undefined);
      refuse(
        `A mission changes files, runs commands and writes reports; it has no place to answer "${question.slice(0, 160)}". Ask me in the chat, or have the answer written down, for example: Write a summary of ${example ?? "README.md"} to report.md.`,
        question,
      );
    } else if (remarks[0] !== undefined && !nodes.some(isExternal)) {
      refuse(`I could not turn "${remarks[0]}" into a step. ${GOAL_HELP}`, remarks[0]);
    }
  }

  // No step at all: say so, instead of asking to approve steps that would do nothing.
  if (nodes.length === 0) {
    const onlyRestrictions = remarks.length === 0 && (forbidden.length > 0 || hasNegatives || detectedIntents.some((i) => i.startsWith("blocked_")));
    const reason = onlyRestrictions
      ? forbidden.length > 0
        ? `Your goal forbids the only steps I found in it: ${forbidden.map((c) => `"${c.slice(0, 120)}"`).join(", ")}.`
        : "Your goal only says what not to do."
      : `I could not turn this into steps. ${GOAL_HELP}`;
    const withGate = !onlyRestrictions && input.includeIrreversibleSubmitGate === true;
    const query = extractResearchQuery(goal, lastMentionedFiles);
    detectedIntents.push(onlyRestrictions ? "read_only_constraints_honored" : withGate ? "general_workflow" : "needs_clearer_goal");
    addStep(
      "scope-research",
      onlyRestrictions ? "Nothing to do" : withGate ? "Look through the workspace" : "Goal not understood",
      "read_only_research",
      5,
      {
        phase: onlyRestrictions ? "nothing_to_do" : withGate ? "scope_audit" : "needs_clearer_goal",
        query,
        supporting: true,
        ...(withGate ? {} : { reason }),
        ...(onlyRestrictions ? { constraintsHonored: [...constraints.rawClauses] } : {}),
      },
      { kind: "receipt_verified", target: query, description: withGate ? "Read-only look at the workspace." : reason },
    );
  }

  if (input.includeIrreversibleSubmitGate === true && !constraints.readOnly) addExternalGate();

  // What stands beside the steps may say which match is meant.
  const namesNoFile = (said: string): boolean => extractMentionedFiles(said).length === 0 && !/\bfiles?\b/i.test(said) && !protections.some((p) => p.words === said);
  const picks = [...remarks, ...limits, ...(FOR_NOW_RE.exec(maskQuotedText(goal)) ?? []), ...constraints.unparsedNegativeClauses.filter(namesNoFile)].filter((said) => !EVERY_RE.test(said)).slice(0, 3).map((said) => `"${said.slice(0, 160)}"`).join(" and ");
  if (picks) {
    const asking = (edit: SurgicalFileEdit): SurgicalFileEdit =>
      edit.op !== "replace_text" || edit.first === true || everywhere.has(edit) || editLineSpans(edit).length > 0 ? edit : { ...edit, asksWhich: picks };
    nodes.forEach((n, i) => {
      if (isEdit(n)) nodes[i] = { ...n, scopedInputs: { ...n.scopedInputs, edits: ((n.scopedInputs?.["edits"] ?? []) as readonly SurgicalFileEdit[]).map(asking) } };
    });
  }

  // "Only this file" between steps for two files: which one it holds for is his to say.
  const changed = new Set(nodes.flatMap((n) => String(n.scopedInputs?.["artifactPath"] ?? "") || []));
  if (changed.size > 1) limits.push(...constraints.rawClauses.filter((said) => THIS_FILE_RE.test(said)));
  if (limits.length > 0) {
    const said = limits.map((words) => words.slice(0, 160));
    nodes.forEach((n, i) => {
      if (n.irreversibleGate === true) nodes[i] = { ...n, scopedInputs: { ...n.scopedInputs, limits: said } };
    });
  }

  const notDone = {
    ...(unanswered.length > 0 ? { unanswered: unanswered.map((said) => said.slice(0, 160)) } : {}),
    ...(remarks.length > 0 ? { remarks: remarks.map((said) => said.slice(0, 160)) } : {}),
    ...(elsewhere.length > 0 ? { elsewhere } : {}),
    ...(forbidden.length > 0 ? { forbidden } : {}),
  };
  if (Object.keys(notDone).length > 0) {
    const at = Math.max(0, nodes.findIndex((n) => n.irreversibleGate === true));
    const carrier = nodes[at];
    if (carrier) nodes[at] = { ...carrier, scopedInputs: { ...(carrier.scopedInputs ?? {}), ...notDone } };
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
    goal: input.goal.trim(),
    summary,
    detectedIntents,
    nodes: enrichedNodes,
    verificationCriteria: safeCriteria,
    negativeConstraints: constraints,
    ...(causalAdvisories.length > 0 ? { causalAdvisories } : {}),
  };
}
