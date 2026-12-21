import { existsSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join, normalize, relative, resolve } from "node:path";
import type { CausalComposeGraph, CausalPlanAdvisory } from "./causalComposeGraph.ts";
import type { HtnLeafNodeSpec } from "./durableHtnEngine.ts";

/**
 * Goal-Driven Mission Decomposition, Negative-Constraint Enforcement & Surgical Edits
 * (`src/core/goalMissionDecomposer.ts`).
 *
 * Converts natural-language objectives into concrete, executable, verifiable HTN leaf DAG plans
 * with:
 * 1. Explicit negative-constraint extraction (`do not edit/modify/overwrite/delete/touch`,
 *    `do not run`, `without running`, `leave ... untouched`, `read-only`, `never ...`) enforced
 *    at BOTH planning time AND execution time strictly from the signed mission goal (immune to
 *    prompt injection inside read files).
 * 2. Clause-order sequential decomposition (`Step N:`, `first...then`, `then`, `after`, `before`,
 *    `;`, `and`) chained via `dependsOn` so multi-step ordering is preserved strictly.
 * 3. Surgical partial-edit operations (`write`, `replace_text`, `replace_line`, `append`) that
 *    preserve every untouched line and line ending byte-for-byte.
 * 4. Pre-execution approval gating (`irreversibleGate: true`) on every mutating file operation
 *    and every command execution node.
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

export type SurgicalFileEdit =
  | {
      readonly op: "write";
      readonly relativePath: string;
      readonly content: string;
    }
  | {
      readonly op: "replace_text";
      readonly relativePath: string;
      readonly find: string;
      readonly replace: string;
      readonly all?: boolean;
    }
  | {
      readonly op: "replace_line";
      readonly relativePath: string;
      readonly lineNumber: number;
      readonly content: string;
      readonly expectedOld?: string;
    }
  | {
      readonly op: "append";
      readonly relativePath: string;
      readonly content: string;
    };

export interface MissionNegativeConstraints {
  readonly readOnly: boolean;
  readonly forbidAllWrites: boolean;
  readonly forbidAllDeletes: boolean;
  readonly forbidAllCommands: boolean;
  readonly forbiddenWritePaths: readonly string[];
  readonly forbiddenDeletePaths: readonly string[];
  readonly forbiddenCommands: readonly string[];
  readonly forbiddenCommandKinds: readonly string[];
  readonly preserveExistingLines: boolean;
  readonly rawClauses: readonly string[];
}

export interface ConstraintCheckResult {
  readonly allowed: boolean;
  readonly code: "PROHIBITED_BY_MISSION_CONSTRAINT" | null;
  readonly reason: string | null;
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

const FILE_EXT_PATTERN =
  "md|txt|json|ts|tsx|js|mjs|cjs|yml|yaml|toml|csv|log|html|css|sh|py|rs|kt|java|ini|env|cfg|conf|xml|sql";

const FILE_PATH_TOKEN_SOURCE = `(?:[a-zA-Z0-9_.-]+/)*[a-zA-Z0-9_.-]+\\.(?:${FILE_EXT_PATTERN})`;

const SAFE_RELATIVE_FILE_RE = new RegExp(
  `(?:^|[\\s"'\`(])(${FILE_PATH_TOKEN_SOURCE})(?=$|[\\s"'\`),.;:!?])`,
  "gi",
);

const IRREVERSIBLE_EXTERNAL_RE =
  /\b(?:publish|deploy|release|submit|git\s+push|push\s+(?:to|the|branch|changes)|send\s+(?:email|message|slack|discord|pr)|email\s+|merge\s+(?:pr|pull\s+request)|upload\s+to\s+prod)\b/i;

const RESEARCH_INTENT_RE =
  /\b(?:find|search|inspect|audit|scan|list|check|read|locate|analyze|analyse|review|summarize|summarise|inventory|count|show|display|open|cat)\b/i;

const WRITE_OR_EDIT_INTENT_RE =
  /\b(?:write|create|save|generate|produce|output|update|edit|add|append|insert|replace|change|modify|patch|swap|substitute|set|record|document|export)\b/i;

const COMMAND_INTENT_RE =
  /\b(?:run|execute|test|tests|typecheck|lint|build|compile|verify\s+build|check\s+types)\b/i;

const LOOPBACK_URL_RE =
  /\b(https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{2,5})(\/[^\s"'`<>),;!?]*)?/gi;

const BACKTICK_COMMAND_RE = /`([^`\n]{2,240})`/g;

const QUOTED_SEARCH_RE = /["']([^"'\n]{2,80})["']/g;

const SAFE_COMMAND_PREFIX_RE =
  /^(?:node|npm|npx|pnpm|yarn|vitest|tsc|eslint|cargo|python3?|pytest|git\s+(?:status|diff|log|rev-parse)|ls|cat|wc|echo)\b/i;

const DANGEROUS_SHELL_CHAIN_RE = /[;&|`$<>]|(?:\brm\s+-rf\b|\bsudo\b|\bcurl\b|\bwget\b)/i;

const READ_ONLY_GOAL_RE = /\bread[\s-]+only\b|\bno\s+(?:edits?|writes?|modifications?|changes?)\b/i;

const NEGATIVE_LEAD_RE =
  /^(?:please\s+)?(?:do\s+not|don't|dont|must\s+not|mustn't|should\s+not|shouldn't|cannot|can't|never|without|avoid|refuse\s+to|skip)\b/i;

const LEAVE_UNTOUCHED_RE =
  /^(?:please\s+)?(?:while\s+)?(?:leaving|leave|keeping|keep)\s+(.+?)\s+(?:untouched|unchanged|unmodified|alone|intact|as[\s-]+is|byte[\s-]+identical)\b/i;

const PRESERVE_PARTIAL_RE =
  /\b(?:existing|other|rest\s+of|everything\s+else|unrelated|untouched|remaining)\s+lines?\b|\bcomments?\b|\beverything\s+else\b|\ball\s+other\s+(?:lines?|settings?|entries|content|fields)\b|\bother\s+(?:lines?|settings?|entries|content|fields)\b/i;

const NEG_WRITE_VERB_RE =
  /\b(?:edit|editing|modify|modifying|overwrite|overwriting|write|writing|change|changing|update|updating|touch|touching|alter|altering|patch|patching|replace|replacing|append|appending|insert|inserting|save|saving|create|creating|make\s+changes|any\s+changes|modifications?|edits?|writes?)\b/i;

const NEG_DELETE_VERB_RE =
  /\b(?:delete|deleting|remove|removing|unlink|unlinking|erase|erasing|wipe|wiping|purge|purging|drop|dropping|touch|touching|rm)\b/i;

const NEG_COMMAND_VERB_RE =
  /\b(?:run|running|execute|executing|exec|invoke|invoking|launch|launching|start|starting|spawn|spawning|trigger|triggering|skip)\b/i;

const ALL_FILES_QUANTIFIER_RE =
  /\b(?:any|all)\s+files?\b|\banything\b|\bany\s+(?:edits?|writes?|changes?|modifications?)\b|\bno\s+(?:edits?|writes?|changes?|modifications?)\b/i;

const ALL_COMMANDS_QUANTIFIER_RE =
  /\b(?:any|all)\s+(?:scripts?|commands?|npm\s+scripts?|shell\s+commands?|tasks?)\b|\bno\s+(?:scripts?|commands?)\b/i;

const PRONOUN_FILE_REF_RE = /\b(?:it|its|that\s+file|this\s+file|the\s+file|them|those\s+files)\b/i;

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "then", "also", "your", "our",
  "please", "find", "search", "inspect", "write", "create", "save", "run", "verify", "check",
  "report", "summary", "summarize", "file", "files", "workspace", "project", "all", "containing",
  "about", "first", "next", "after", "before", "only", "line", "lines", "contents", "content",
  "its", "their", "them", "read", "audit", "scan", "preserve", "everything", "else",
]);

function stripWrappingQuotes(raw: string): string {
  let s = raw.trim();
  if (s.length >= 2) {
    const first = s[0];
    const last = s[s.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'") || (first === "`" && last === "`")) {
      s = s.slice(1, -1);
    }
  }
  return s;
}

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

function normalizePathForMatch(rawPath: string, workspaceRoot?: string): {
  readonly rel: string;
  readonly base: string;
} {
  let normalized = rawPath.trim().replace(/\\/g, "/");
  if (workspaceRoot && isAbsolute(normalized)) {
    const rel = relative(resolve(workspaceRoot), resolve(normalized)).replace(/\\/g, "/");
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
      normalized = rel;
    }
  }
  normalized = normalized.replace(/^\.\//, "").toLowerCase();
  return { rel: normalized, base: basename(normalized) };
}

function pathMatchesForbidden(
  candidatePath: string,
  forbiddenList: readonly string[],
  workspaceRoot?: string,
): string | null {
  const { rel, base } = normalizePathForMatch(candidatePath, workspaceRoot);
  if (!rel) return null;
  for (const rawForbidden of forbiddenList) {
    const f = rawForbidden.trim().replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
    if (!f) continue;
    if (rel === f) return rawForbidden;
    if (!f.includes("/") && base === f) return rawForbidden;
    if (rel.endsWith(`/${f}`)) return rawForbidden;
  }
  return null;
}

function extractMentionedFiles(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  SAFE_RELATIVE_FILE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SAFE_RELATIVE_FILE_RE.exec(text)) !== null) {
    const safe = m[1] ? sanitizeRelativeWorkspacePath(m[1]) : null;
    if (!safe) continue;
    const key = safe.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(safe);
  }
  return out;
}

const COMMAND_WRAPPER_FLAGS_WITH_ARG = new Set([
  "-u", "-c", "-a", "-f", "-o", "-n", "-k", "-s", "-i", "-e", "--unset", "--chdir", "--adjustment",
  "--signal", "--kill-after", "--format", "--output", "--user", "--group",
]);

function normalizeCommandToken(raw: string): string {
  let cmd = stripWrappingQuotes(raw.trim()).replace(/\s+/g, " ").toLowerCase();
  for (let pass = 0; pass < 8; pass += 1) {
    const before = cmd;
    while (/^[a-z_][a-z0-9_]*=\S+\s+/.test(cmd)) {
      cmd = cmd.replace(/^[a-z_][a-z0-9_]*=\S+\s+/, "");
    }
    const tokens = cmd.split(" ").filter(Boolean);
    if (tokens.length === 0) return "";
    const exe = basename((tokens[0] ?? "").replace(/\\/g, "/")).replace(/\.(?:exe|cmd|bat)$/i, "");
    tokens[0] = exe;
    // Unwrap shell/process launcher wrappers and their flags.
    if (
      exe === "env" || exe === "command" || exe === "exec" || exe === "nohup" ||
      exe === "time" || exe === "nice" || exe === "ionice" || exe === "stdbuf" ||
      exe === "timeout" || exe === "sudo" || exe === "doas" || exe === "setsid"
    ) {
      let i = 1;
      while (i < tokens.length) {
        const tok = tokens[i] ?? "";
        if (tok === "--") { i += 1; break; }
        if (/^[a-z_][a-z0-9_]*=/.test(tok) && (exe === "env" || exe === "sudo")) { i += 1; continue; }
        if (tok.startsWith("-")) {
          const skipArg = !tok.includes("=") && COMMAND_WRAPPER_FLAGS_WITH_ARG.has(tok);
          i += skipArg ? 2 : 1;
          continue;
        }
        if (exe === "timeout" && /^\d+(?:\.\d+)?[smhd]?$/.test(tok)) { i += 1; break; }
        break;
      }
      cmd = tokens.slice(i).join(" ").trim();
      if (cmd !== before) continue;
    }
    // Strip global flags on npm/npx/pnpm/yarn so `npm --prefix . test` -> `npm test` and `npx --yes vitest` -> `npx vitest`.
    if (exe === "npm" || exe === "npx" || exe === "pnpm" || exe === "yarn") {
      const kept = [exe];
      let i = 1;
      while (i < tokens.length) {
        const tok = tokens[i] ?? "";
        if (tok === "--") { kept.push(...tokens.slice(i)); break; }
        if (tok.startsWith("-") && kept.length === 1) {
          const takesArg = !tok.includes("=") && /^--(?:prefix|dir|cwd|workspace|workspaces|filter|package|loglevel|cache|userconfig|registry)$|^-[cpw]$/.test(tok);
          i += takesArg ? 2 : 1;
          continue;
        }
        kept.push(...tokens.slice(i));
        break;
      }
      cmd = kept.join(" ").trim();
    } else {
      cmd = tokens.join(" ").trim();
    }
    if (cmd === before) break;
  }
  return cmd;
}

const EMBEDDED_EXEC_CALL_RE =
  /\b(?:execsync|execfilesync|execfile|exec|spawnsync|spawn|system|popen|subprocess\.(?:run|call|check_call|check_output|popen))\s*\(\s*(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|`([^`\\]*(?:\\.[^`\\]*)*)`)(?:\s*,\s*\[([^\]]{0,200})\])?/gi;

function splitShellSubCommands(rawCommand: string, depth = 0): string[] {
  if (depth > 4) return [rawCommand.trim()];
  const parts: string[] = [];
  let buf = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < rawCommand.length; i += 1) {
    const ch = rawCommand[i] ?? "";
    const prev = i > 0 ? rawCommand[i - 1] ?? "" : "";
    const next = rawCommand[i + 1] ?? "";
    if (ch === "'" && !inDouble && prev !== "\\") {
      inSingle = !inSingle;
      buf += ch;
      continue;
    }
    if (ch === '"' && !inSingle && prev !== "\\") {
      inDouble = !inDouble;
      buf += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
        if (buf.trim()) parts.push(buf.trim());
        buf = "";
        i += 1;
        continue;
      }
      if (ch === ";" || ch === "|" || ch === "\n") {
        if (buf.trim()) parts.push(buf.trim());
        buf = "";
        continue;
      }
    }
    buf += ch;
  }
  if (buf.trim()) parts.push(buf.trim());

  const expanded: string[] = [];
  for (const part of parts) {
    expanded.push(part);
    const wrappedMatch =
      /^(?:\/[\w./-]*\/)?(?:sh|bash|zsh|dash)\s+-[a-z]*c\s+(.+)$/i.exec(part) ??
      /^(?:cmd(?:\.exe)?\s+\/c|powershell(?:\.exe)?\s+(?:-\w+\s+)*-command)\s+(.+)$/i.exec(part);
    if (wrappedMatch?.[1]) {
      expanded.push(...splitShellSubCommands(stripWrappingQuotes(wrappedMatch[1]), depth + 1));
    }
    // Extract embedded shell/command strings inside node/python exec/spawn/system calls.
    // Use matchAll (never shared .lastIndex) because splitShellSubCommands recurses.
    for (const em of part.matchAll(EMBEDDED_EXEC_CALL_RE)) {
      const head = (em[1] ?? em[2] ?? em[3] ?? "").trim();
      if (!head) continue;
      const argTokens = (em[4] ?? "")
        .split(",")
        .map((t) => stripWrappingQuotes(t.trim()))
        .filter(Boolean);
      const combined = argTokens.length > 0 ? `${head} ${argTokens.join(" ")}` : head;
      expanded.push(...splitShellSubCommands(combined, depth + 1));
    }
  }
  return expanded;
}

/**
 * Splits a natural-language goal into ordered clause strings outside quotes, backticks, and
 * parentheses without breaking filenames (`demo.txt`), URLs (`127.0.0.1:8080/health`), or
 * inline parenthesized mappings (`(MODE=staging -> MODE=verified)`).
 */
interface GoalSegment {
  readonly text: string;
  readonly commaContinuation: boolean;
}

const TEMPORAL_OR_POSITIVE_START_RE =
  /^(?:step\s+\d|phase\s+\d|\d+[.)]\s|and\s+then\b|then\b|after\s+that\b|next\b|subsequently\b|finally\b|lastly\b|second\b|third\b|fourth\b|fifth\b|sixth\b|but\b|while\b|read\b|inspect\b|summarize\b|summarise\b|audit\b|scan\b|find\b|search\b|list\b|check\b|run\b|execute\b|test\b|build\b|lint\b|typecheck\b|verify\b|append\b|insert\b|replace\b|change\b|update\b|create\b|write\b|save\b|generate\b|export\b|publish\b|deploy\b|release\b|send\b|merge\b)/i;

function splitGoalSegmentsDetailed(goal: string): GoalSegment[] {
  const rawSegments: GoalSegment[] = [];
  let buf = "";
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let parenDepth = 0;
  let nextIsCommaCont = false;

  const flush = (commaAfter: boolean): void => {
    const cleaned = buf.trim();
    if (cleaned) rawSegments.push({ text: cleaned, commaContinuation: nextIsCommaCont });
    buf = "";
    nextIsCommaCont = commaAfter;
  };

  for (let i = 0; i < goal.length; i += 1) {
    const ch = goal[i] ?? "";
    const prev = i > 0 ? goal[i - 1] ?? "" : "";
    const next = goal[i + 1] ?? "";
    if (ch === "`" && !inSingle && !inDouble && prev !== "\\") { inBacktick = !inBacktick; buf += ch; continue; }
    if (ch === '"' && !inSingle && !inBacktick && prev !== "\\") { inDouble = !inDouble; buf += ch; continue; }
    if (ch === "'" && !inDouble && !inBacktick && prev !== "\\") { inSingle = !inSingle; buf += ch; continue; }
    if (!inSingle && !inDouble && !inBacktick) {
      if (ch === "(") { parenDepth += 1; buf += ch; continue; }
      if (ch === ")" && parenDepth > 0) { parenDepth -= 1; buf += ch; continue; }
      if (parenDepth === 0) {
        if (ch === ";" || ch === "\n" || ch === "!" || ch === "?" || ch === "→") { flush(false); continue; }
        if (ch === "-" && next === ">") { flush(false); i += 1; continue; }
        if (ch === "," && (next === " " || next === "\t" || next === "")) { flush(true); continue; }
        if (ch === "." && (next === "" || /\s/.test(next))) {
          const trimmedBuf = buf.trim();
          if (/^\d+$/.test(trimmedBuf) || /\b(?:e\.g|i\.e)$/i.test(trimmedBuf)) { buf = ""; nextIsCommaCont = false; continue; }
          flush(false);
          continue;
        }
      }
    }
    buf += ch;
  }
  flush(false);

  const subClauseSplitRe =
    /\s+(?=(?:step\s+\d+[:.)]?\s|phase\s+\d+[:.)]?\s|and\s+then\s+|then\s+|after\s+that\s+|next\s+|subsequently\s+|finally\s+|lastly\s+|while\s+(?:leaving|keeping)\s+|without\s+|but\s+(?:do\s+not|don't|dont|must\s+not|never|avoid|leave|keep)\s+|and\s+(?:do\s+not|don't|dont|must\s+not|never|avoid|leave\s+\S+\s+(?:untouched|unchanged|alone|intact|byte[\s-]+identical|unmodified)|keep\s+\S+\s+(?:untouched|unchanged|alone|intact|byte[\s-]+identical|unmodified))\b|and\s+(?:run|execute|write|create|save|generate|produce|output|update|edit|append|insert|replace|change|modify|patch|swap|set|delete|remove|verify|inspect|read|audit|scan|summarize|summarise|check|test|build|lint|typecheck|publish|deploy|release|push|send|merge)\b))/i;

  const out: GoalSegment[] = [];
  for (const seg of rawSegments) {
    const pieces = splitOutsideQuotesAndParens(seg.text, subClauseSplitRe);
    pieces.forEach((rawPiece, idx) => {
      const trimmedRaw = rawPiece.trim();
      const breaksContinuity = idx > 0 || !seg.commaContinuation || TEMPORAL_OR_POSITIVE_START_RE.test(trimmedRaw);
      let piece = trimmedRaw;
      piece = piece.replace(/^(?:step|phase)\s+\d+[:.)]?\s*/i, "");
      piece = piece.replace(/^\d+[.)]\s+/, "");
      piece = piece.replace(/^(?:and\s+then|and|then|but|after\s+that|next|subsequently|finally|lastly|second|third|fourth|fifth|sixth)\s+/i, "");
      piece = piece.replace(/^[:,-]+\s*/, "").trim();
      if (piece) out.push({ text: piece, commaContinuation: !breaksContinuity });
    });
  }
  return out;
}

function splitOutsideQuotesAndParens(input: string, splitRe: RegExp): string[] {
  const result: string[] = [];
  let start = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let parenDepth = 0;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i] ?? "";
    const prev = i > 0 ? input[i - 1] ?? "" : "";
    if (ch === "`" && !inSingle && !inDouble && prev !== "\\") inBacktick = !inBacktick;
    else if (ch === '"' && !inSingle && !inBacktick && prev !== "\\") inDouble = !inDouble;
    else if (ch === "'" && !inDouble && !inBacktick && prev !== "\\") inSingle = !inSingle;
    else if (!inSingle && !inDouble && !inBacktick) {
      if (ch === "(") parenDepth += 1;
      else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
      else if (parenDepth === 0 && /\s/.test(ch)) {
        const tail = input.slice(i);
        const m = splitRe.exec(tail);
        if (m && m.index === 0) {
          const left = input.slice(start, i).trim();
          if (left) result.push(left);
          start = i + m[0].length;
          i = Math.max(i, start - 1);
        }
      }
    }
  }
  const rest = input.slice(start).trim();
  if (rest) result.push(rest);
  return result;
}

function isNegativeClause(clause: string): boolean {
  const trimmed = clause.trim();
  return (
    NEGATIVE_LEAD_RE.test(trimmed) ||
    LEAVE_UNTOUCHED_RE.test(trimmed) ||
    /^read[\s-]+only\b/i.test(trimmed) ||
    /^no\s+(?:edits?|writes?|changes?|modifications?|scripts?|commands?|deletes?|deletions?)\b/i.test(trimmed)
  );
}

function addUnique(target: string[], value: string): void {
  const clean = value.trim();
  if (!clean) return;
  const key = clean.toLowerCase();
  if (!target.some((v) => v.toLowerCase() === key)) target.push(clean);
}

function extractForbiddenCommandPhrases(clause: string): {
  commands: string[];
  kinds: string[];
  forbidAll: boolean;
} {
  const commands: string[] = [];
  const kinds: string[] = [];
  let forbidAll = false;

  if (ALL_COMMANDS_QUANTIFIER_RE.test(clause)) {
    forbidAll = true;
    addUnique(kinds, "scripts");
  }

  // Backticked forbidden commands
  BACKTICK_COMMAND_RE.lastIndex = 0;
  let bm: RegExpExecArray | null;
  while ((bm = BACKTICK_COMMAND_RE.exec(clause)) !== null) {
    if (bm[1]?.trim()) addUnique(commands, normalizeCommandToken(bm[1]));
  }

  // Strip leading negative verb phrase to inspect command targets
  const body = clause
    .replace(/^(?:please\s+)?(?:do\s+not|don't|dont|must\s+not|mustn't|should\s+not|shouldn't|cannot|can't|never|without|avoid|refuse\s+to|skip)\s+/i, "")
    .replace(/^(?:run|running|execute|executing|exec|invoke|invoking|launch|launching|start|starting|spawn|spawning|trigger|triggering)\s+/i, "")
    .trim();

  const cmdCandidates = body.split(/\s+(?:or|nor|and)\s+/i);
  for (const rawCand of cmdCandidates) {
    const clean = stripWrappingQuotes(rawCand.replace(/[.,;:!?]+$/, "").trim());
    if (!clean) continue;
    const lower = clean.toLowerCase();
    if (/^(?:any\s+)?(?:tests?|test\s+suite|unit\s+tests?|vitest|pytest|jest|mocha)$/.test(lower)) {
      addUnique(kinds, "test");
      addUnique(commands, "npm test");
      continue;
    }
    if (/^(?:any\s+)?(?:typecheck|check\s+types?|tsc)$/.test(lower)) {
      addUnique(kinds, "typecheck");
      addUnique(commands, "npm run typecheck");
      continue;
    }
    if (/^(?:any\s+)?(?:lint|linter|eslint)$/.test(lower)) {
      addUnique(kinds, "lint");
      addUnique(commands, "npm run lint");
      continue;
    }
    if (/^(?:any\s+)?(?:build|compile)$/.test(lower)) {
      addUnique(kinds, "build");
      addUnique(commands, "npm run build");
      continue;
    }
    if (/^(?:any\s+)?(?:scripts?|commands?|npm\s+scripts?|shell\s+commands?)$/.test(lower)) {
      forbidAll = true;
      addUnique(kinds, "scripts");
      continue;
    }
    if (/^(?:npm|npx|pnpm|yarn|node|git|python3?|pytest|cargo|eslint|tsc|vitest|rm|sudo|curl|wget)\b/i.test(clean)) {
      const norm = normalizeCommandToken(clean);
      addUnique(commands, norm);
      if (/^(?:npm\s+test|npm\s+t|npm\s+run\s+test|vitest|pytest|jest|mocha)\b/.test(norm)) {
        addUnique(kinds, "test");
      } else if (/^(?:npm\s+run\s+lint|eslint)\b/.test(norm)) {
        addUnique(kinds, "lint");
      } else if (/^(?:npm\s+run\s+typecheck|tsc)\b/.test(norm)) {
        addUnique(kinds, "typecheck");
      } else if (/^(?:npm\s+run\s+build|cargo\s+build)\b/.test(norm)) {
        addUnique(kinds, "build");
      }
    }
  }

  return { commands, kinds, forbidAll };
}

/**
 * Extracts explicit negative constraints / prohibitions strictly from the trusted mission goal
 * (NEVER from read file contents or untrusted tool outputs).
 */
export function extractMissionConstraints(goal: string): MissionNegativeConstraints {
  const detailedSegments = splitGoalSegmentsDetailed(goal);
  const rawClauses: string[] = [];
  const forbiddenWritePaths: string[] = [];
  const forbiddenDeletePaths: string[] = [];
  const forbiddenCommands: string[] = [];
  const forbiddenCommandKinds: string[] = [];

  let readOnly = READ_ONLY_GOAL_RE.test(goal);
  let forbidAllWrites = readOnly;
  let forbidAllDeletes = readOnly;
  let forbidAllCommands = false;
  let preserveExistingLines = false;

  if (/\bread[\s-]+only\b/i.test(goal)) {
    readOnly = true;
    forbidAllWrites = true;
    forbidAllDeletes = true;
    forbidAllCommands = true;
    addUnique(rawClauses, "read-only");
  }

  let lastMentionedFiles: string[] = [];
  let hasActiveNeg: boolean = false;
  let activeNegWrite: boolean = false;
  let activeNegDel: boolean = false;
  let activeNegCmd: boolean = false;
  let activeNegProtectDelete: boolean = false;

  for (let i = 0; i < detailedSegments.length; i += 1) {
    const item = detailedSegments[i];
    if (!item) continue;
    const seg = item.text;
    const mentioned = extractMentionedFiles(seg);
    const inheritsNeg: boolean = hasActiveNeg && item.commaContinuation;
    const inheritedWrite: boolean = inheritsNeg && activeNegWrite;
    const inheritedDel: boolean = inheritsNeg && activeNegDel;
    const inheritedCmd: boolean = inheritsNeg && activeNegCmd;
    const inheritedProtectDelete: boolean = inheritsNeg && activeNegProtectDelete;

    if (!isNegativeClause(seg) && !inheritsNeg) {
      hasActiveNeg = false;
      activeNegWrite = false;
      activeNegDel = false;
      activeNegCmd = false;
      activeNegProtectDelete = false;
      if (PRESERVE_PARTIAL_RE.test(seg)) preserveExistingLines = true;
      if (mentioned.length > 0) lastMentionedFiles = mentioned;
      continue;
    }

    addUnique(rawClauses, seg);

    // Partial-edit preservation ("without removing existing lines") must NOT ban editing the target file.
    if (!inheritsNeg && mentioned.length === 0 && PRESERVE_PARTIAL_RE.test(seg) && !ALL_FILES_QUANTIFIER_RE.test(seg)) {
      preserveExistingLines = true;
      hasActiveNeg = false;
      activeNegWrite = false;
      activeNegDel = false;
      activeNegCmd = false;
      activeNegProtectDelete = false;
      continue;
    }

    // "leave <file> untouched / unchanged / byte-identical"
    const leaveMatch = LEAVE_UNTOUCHED_RE.exec(seg);
    if (leaveMatch) {
      const targetFiles = mentioned.length > 0 ? mentioned : (PRONOUN_FILE_REF_RE.test(leaveMatch[1] ?? "") ? lastMentionedFiles : []);
      if (targetFiles.length > 0) {
        for (const f of targetFiles) {
          addUnique(forbiddenWritePaths, f);
          addUnique(forbiddenDeletePaths, f);
        }
      } else if (ALL_FILES_QUANTIFIER_RE.test(leaveMatch[1] ?? "")) {
        forbidAllWrites = true;
        forbidAllDeletes = true;
      }
      hasActiveNeg = true;
      activeNegWrite = true;
      activeNegDel = true;
      activeNegCmd = false;
      activeNegProtectDelete = true;
      continue;
    }

    // Collect bare verb list continuations (e.g. "Do not edit, overwrite, or delete demo.txt")
    const segWrite = NEG_WRITE_VERB_RE.test(seg) || /^no\s+(?:edits?|writes?|changes?|modifications?)\b/i.test(seg);
    const segDelete = NEG_DELETE_VERB_RE.test(seg) || /^no\s+(?:deletes?|deletions?)\b/i.test(seg);
    const segProtectDelete = /\b(?:edit|editing|modify|modifying|overwrite|overwriting|touch|touching|alter|altering|replace|replacing|change|changing|update|updating)\b/i.test(seg);
    const segCmd =
      NEG_COMMAND_VERB_RE.test(seg) ||
      /^no\s+(?:scripts?|commands?)\b/i.test(seg) ||
      /\b(?:npm\s+test|git\s+reset|npm\s+run)\b/i.test(seg);

    const negWrite: boolean = segWrite || inheritedWrite;
    const negDelete: boolean = segDelete || inheritedDel;
    const negCmd: boolean = segCmd || inheritedCmd;
    const protectDelete: boolean = segProtectDelete || inheritedProtectDelete;
    hasActiveNeg = true;
    activeNegWrite = negWrite;
    activeNegDel = negDelete;
    activeNegCmd = negCmd;
    activeNegProtectDelete = protectDelete;

    let targetFiles = mentioned;
    if (targetFiles.length === 0) {
      // Look ahead across comma-continued bare verb clauses ("Do not edit, overwrite, or delete demo.txt").
      for (let j = i + 1; j < detailedSegments.length; j += 1) {
        const nextItem = detailedSegments[j];
        if (!nextItem || !nextItem.commaContinuation) break;
        const nextFiles = extractMentionedFiles(nextItem.text);
        if (nextFiles.length > 0) {
          targetFiles = nextFiles;
          break;
        }
      }
    }
    if (targetFiles.length === 0 && PRONOUN_FILE_REF_RE.test(seg) && lastMentionedFiles.length > 0) {
      targetFiles = lastMentionedFiles;
    }

    if (negWrite) {
      if (targetFiles.length > 0) {
        for (const f of targetFiles) {
          addUnique(forbiddenWritePaths, f);
          if (protectDelete) {
            addUnique(forbiddenDeletePaths, f);
          }
        }
      } else if (ALL_FILES_QUANTIFIER_RE.test(seg) || /^no\s+(?:edits?|writes?|changes?|modifications?)\b/i.test(seg)) {
        forbidAllWrites = true;
      } else if (!negCmd && !negDelete) {
        forbidAllWrites = true;
      }
    }
    if (negDelete) {
      if (targetFiles.length > 0) {
        for (const f of targetFiles) addUnique(forbiddenDeletePaths, f);
      } else if (ALL_FILES_QUANTIFIER_RE.test(seg) || /^no\s+(?:deletes?|deletions?)\b/i.test(seg)) {
        forbidAllDeletes = true;
      }
    }
    if (negCmd) {
      const cmdInput = inheritsNeg ? `do not run ${seg.replace(/^(?:or|nor|and)\s+/i, "")}` : seg;
      const cmdExtracted = extractForbiddenCommandPhrases(cmdInput);
      if (cmdExtracted.forbidAll) forbidAllCommands = true;
      for (const c of cmdExtracted.commands) addUnique(forbiddenCommands, c);
      for (const k of cmdExtracted.kinds) addUnique(forbiddenCommandKinds, k);
    }

    if (mentioned.length > 0) lastMentionedFiles = mentioned;
  }

  return {
    readOnly,
    forbidAllWrites,
    forbidAllDeletes,
    forbidAllCommands,
    forbiddenWritePaths,
    forbiddenDeletePaths,
    forbiddenCommands,
    forbiddenCommandKinds,
    preserveExistingLines,
    rawClauses,
  };
}

export function hasAnyNegativeConstraint(constraints: MissionNegativeConstraints): boolean {
  return (
    constraints.readOnly ||
    constraints.forbidAllWrites ||
    constraints.forbidAllDeletes ||
    constraints.forbidAllCommands ||
    constraints.forbiddenWritePaths.length > 0 ||
    constraints.forbiddenDeletePaths.length > 0 ||
    constraints.forbiddenCommands.length > 0 ||
    constraints.forbiddenCommandKinds.length > 0
  );
}

/** Hard fail-closed check before any file write/edit/append. */
export function checkFileMutationAgainstConstraints(
  targetPath: string,
  opKind: "write" | "edit" | "append" | "delete",
  constraints: MissionNegativeConstraints,
  workspaceRoot?: string,
): ConstraintCheckResult {
  if (opKind === "delete") {
    return checkDeleteAgainstConstraints(targetPath, constraints, workspaceRoot);
  }
  if (constraints.readOnly || constraints.forbidAllWrites) {
    return {
      allowed: false,
      code: "PROHIBITED_BY_MISSION_CONSTRAINT",
      reason: `Refused ${opKind} on "${targetPath}": mission goal prohibits file modifications (${constraints.rawClauses.join("; ") || "read-only"}).`,
    };
  }
  const matched = pathMatchesForbidden(targetPath, constraints.forbiddenWritePaths, workspaceRoot);
  if (matched) {
    return {
      allowed: false,
      code: "PROHIBITED_BY_MISSION_CONSTRAINT",
      reason: `Refused ${opKind} on "${targetPath}": matches prohibited path "${matched}" in mission constraints.`,
    };
  }
  return { allowed: true, code: null, reason: null };
}

/** Hard fail-closed check before any file deletion/removal. */
export function checkDeleteAgainstConstraints(
  targetPath: string,
  constraints: MissionNegativeConstraints,
  workspaceRoot?: string,
): ConstraintCheckResult {
  if (constraints.readOnly || constraints.forbidAllDeletes) {
    return {
      allowed: false,
      code: "PROHIBITED_BY_MISSION_CONSTRAINT",
      reason: `Refused delete on "${targetPath}": mission goal prohibits deletions (${constraints.rawClauses.join("; ") || "read-only"}).`,
    };
  }
  const matched = pathMatchesForbidden(targetPath, constraints.forbiddenDeletePaths, workspaceRoot);
  if (matched) {
    return {
      allowed: false,
      code: "PROHIBITED_BY_MISSION_CONSTRAINT",
      reason: `Refused delete on "${targetPath}": matches prohibited path "${matched}" in mission constraints.`,
    };
  }
  return { allowed: true, code: null, reason: null };
}

function matchesCommandKind(normSubCmd: string, kind: string): boolean {
  switch (kind) {
    case "test":
      return /^(?:npm\s+(?:test|t|run\s+test(?::[a-z0-9_-]+)?)|pnpm\s+(?:test|run\s+test|dlx\s+vitest)|yarn\s+(?:test|run\s+test|dlx\s+vitest)|(?:npx\s+)?(?:vitest|pytest|jest|mocha)|cargo\s+test|go\s+test|node\s+--test)\b/.test(normSubCmd);
    case "lint":
      return /^(?:npm\s+run\s+lint(?::[a-z0-9_-]+)?|pnpm\s+(?:lint|run\s+lint)|yarn\s+(?:lint|run\s+lint)|(?:npx\s+)?eslint)\b/.test(normSubCmd);
    case "typecheck":
      return /^(?:npm\s+run\s+typecheck(?::[a-z0-9_-]+)?|pnpm\s+(?:typecheck|run\s+typecheck)|yarn\s+(?:typecheck|run\s+typecheck)|(?:npx\s+)?tsc)\b/.test(normSubCmd);
    case "build":
      return /^(?:npm\s+run\s+build(?::[a-z0-9_-]+)?|pnpm\s+(?:build|run\s+build)|yarn\s+(?:build|run\s+build)|cargo\s+build|(?:npx\s+)?tsc)\b/.test(normSubCmd);
    case "scripts":
      return true;
    default:
      return false;
  }
}

function commandMutatesForbiddenPath(
  subCmd: string,
  forbiddenPaths: readonly string[],
  workspaceRoot?: string,
): string | null {
  if (forbiddenPaths.length === 0) return null;
  const lower = subCmd.toLowerCase();
  const isMutatingShellOp =
    /(?:>>?\|?|2>>?|\btee\b|\brm\b|\bunlink\b|\brmdir\b|\bmv\b|\bcp\b|\bln\b|\bdd\b|\binstall\b|\bpatch\b|\brsync\b|\bscp\b|\btar\b|\bunzip\b|\btruncate\b|\bsed\s+-i|\bperl\s+-i|\btouch\b|\bchmod\b|\bchown\b|\bgit\s+(?:checkout|restore|clean|reset|rm|mv|apply)\b|\bwritefilesync\b|\bwritefile\b|\bappendfilesync\b|\bappendfile\b|\bcopyfilesync\b|\bcopyfile\b|\bcpsync\b|\bcreatewritestream\b|\bsymlinksync\b|\bsymlink\b|\blinksync\b|\btruncatesync\b|\bmkdirsync\b|\bunlinksync\b|\brmsync\b|\brenamesync\b|\bwrite_file\b|\bedit_file\b|\bdelete_file\b|\bwrite_text\b|\bwrite_bytes\b|\bfwrite\b|\bfput\b|\bshutil\.(?:copy|move|rmtree)\b|\bos\.(?:remove|unlink|rename|replace|truncate|symlink)\b|\bset-content\b|\bout-file\b|\badd-content\b|\bremove-item\b|\bopen\([^)]*['"][wa+]['"])/i.test(lower);
  if (!isMutatingShellOp) return null;

  for (const forbidden of forbiddenPaths) {
    const f = forbidden.trim().replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
    if (!f) continue;
    const escaped = f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const targetRe = new RegExp(`(?:^|[\\s"'=\`/\\\\])${escaped}(?=$|[\\s"'\\),;:|&>])`, "i");
    if (targetRe.test(lower)) {
      return forbidden;
    }
    if (workspaceRoot) {
      const { base } = normalizePathForMatch(f, workspaceRoot);
      if (base && base !== f) {
        const baseEsc = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const baseRe = new RegExp(`(?:^|[\\s"'=\`/\\\\])${baseEsc}(?=$|[\\s"'\\),;:|&>])`, "i");
        if (baseRe.test(lower)) return forbidden;
      }
    }
  }
  return null;
}

/** Hard fail-closed check before executing any shell/CLI command. */
export function checkCommandAgainstConstraints(
  command: string,
  constraints: MissionNegativeConstraints,
  workspaceRoot?: string,
): ConstraintCheckResult {
  const trimmed = command.trim();
  if (!trimmed) return { allowed: true, code: null, reason: null };

  if (constraints.readOnly || constraints.forbidAllCommands) {
    return {
      allowed: false,
      code: "PROHIBITED_BY_MISSION_CONSTRAINT",
      reason: `Refused command "${trimmed}": mission goal prohibits running scripts/commands (${constraints.rawClauses.join("; ") || "read-only"}).`,
    };
  }

  const subCommands = splitShellSubCommands(trimmed);
  for (const sub of subCommands) {
    const normSub = normalizeCommandToken(sub);
    for (const forbiddenCmd of constraints.forbiddenCommands) {
      const normForb = normalizeCommandToken(forbiddenCmd);
      if (!normForb) continue;
      if (
        normSub === normForb ||
        normSub.startsWith(`${normForb} `) ||
        (normForb === "npm test" && /^(?:npm\s+t|npm\s+run\s+test(?::[a-z0-9_-]+)?)\b/.test(normSub))
      ) {
        return {
          allowed: false,
          code: "PROHIBITED_BY_MISSION_CONSTRAINT",
          reason: `Refused command "${trimmed}": matches prohibited command "${forbiddenCmd}" in mission constraints.`,
        };
      }
    }
    for (const kind of constraints.forbiddenCommandKinds) {
      if (matchesCommandKind(normSub, kind)) {
        return {
          allowed: false,
          code: "PROHIBITED_BY_MISSION_CONSTRAINT",
          reason: `Refused command "${trimmed}": matches prohibited command category "${kind}" in mission constraints.`,
        };
      }
    }
    const mutatedPath = commandMutatesForbiddenPath(
      sub,
      [...constraints.forbiddenWritePaths, ...constraints.forbiddenDeletePaths],
      workspaceRoot,
    );
    if (mutatedPath) {
      return {
        allowed: false,
        code: "PROHIBITED_BY_MISSION_CONSTRAINT",
        reason: `Refused command "${trimmed}": appears to mutate prohibited path "${mutatedPath}" in mission constraints.`,
      };
    }
  }
  return { allowed: true, code: null, reason: null };
}

/**
 * Applies a surgical file edit preserving every untouched line and line ending byte-for-byte.
 * Never fabricates or clobbers content when a target pattern/line is missing.
 */
export function applySurgicalEditToText(
  existing: string | null,
  edit: SurgicalFileEdit,
): { readonly ok: true; readonly nextContent: string; readonly changed: boolean } | { readonly ok: false; readonly error: string } {
  if (edit.op === "write") {
    return { ok: true, nextContent: edit.content, changed: existing !== edit.content };
  }
  if (edit.op === "replace_text") {
    if (existing === null) {
      return { ok: false, error: `Cannot replace text in missing file "${edit.relativePath}".` };
    }
    if (!edit.find) {
      return { ok: false, error: `Refused empty find pattern for replace_text on "${edit.relativePath}".` };
    }
    if (!existing.includes(edit.find)) {
      return {
        ok: false,
        error: `Target text "${edit.find.slice(0, 80)}" not found in "${edit.relativePath}"; file left untouched.`,
      };
    }
    const nextContent = edit.all
      ? existing.split(edit.find).join(edit.replace)
      : existing.replace(edit.find, () => edit.replace);
    return { ok: true, nextContent, changed: nextContent !== existing };
  }
  if (edit.op === "replace_line") {
    if (existing === null) {
      return { ok: false, error: `Cannot replace line ${edit.lineNumber} in missing file "${edit.relativePath}".` };
    }
    if (!Number.isInteger(edit.lineNumber) || edit.lineNumber < 1) {
      return { ok: false, error: `Invalid line number ${String(edit.lineNumber)} for "${edit.relativePath}".` };
    }
    const tokens = existing.match(/[^\r\n]*\r?\n|[^\r\n]+/g) ?? [];
    if (edit.lineNumber > tokens.length) {
      return {
        ok: false,
        error: `Line ${edit.lineNumber} out of range for "${edit.relativePath}" (${tokens.length} line(s)); file left untouched.`,
      };
    }
    const rawLine = tokens[edit.lineNumber - 1] ?? "";
    const eol = rawLine.endsWith("\r\n") ? "\r\n" : rawLine.endsWith("\n") ? "\n" : "";
    const body = rawLine.slice(0, rawLine.length - eol.length);
    let nextBody = edit.content;
    if (edit.expectedOld !== undefined) {
      if (body === edit.expectedOld) {
        nextBody = edit.content;
      } else if (body.includes(edit.expectedOld)) {
        nextBody = body.replace(edit.expectedOld, () => edit.content);
      } else {
        return {
          ok: false,
          error: `Line ${edit.lineNumber} of "${edit.relativePath}" did not contain expected "${edit.expectedOld.slice(0, 80)}"; file left untouched.`,
        };
      }
    }
    tokens[edit.lineNumber - 1] = `${nextBody}${eol}`;
    const nextContent = tokens.join("");
    return { ok: true, nextContent, changed: nextContent !== existing };
  }
  // edit.op === "append"
  if (existing === null || existing.length === 0) {
    const nextContent = edit.content.endsWith("\n") || edit.content.endsWith("\r\n")
      ? edit.content
      : `${edit.content}\n`;
    return { ok: true, nextContent, changed: true };
  }
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const prefix = existing.endsWith("\n") ? existing : `${existing}${eol}`;
  const suffix = edit.content.endsWith("\n") || edit.content.endsWith("\r\n")
    ? edit.content
    : `${edit.content}${eol}`;
  return { ok: true, nextContent: `${prefix}${suffix}`, changed: true };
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
    if (!SAFE_COMMAND_PREFIX_RE.test(clean) || DANGEROUS_SHELL_CHAIN_RE.test(clean)) return;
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
    if (SAFE_COMMAND_PREFIX_RE.test(candidate)) tryAdd(candidate);
  }

  const runExplicitRe =
    /\brun\s+(node\s+-[ep]\s+"[^"\n]{1,180}"|node\s+-[ep]\s+'[^'\n]{1,180}'|node\s+--version|node\s+(?:[a-zA-Z0-9_.-]+\/)*[a-zA-Z0-9_.-]+\.(?:m?js|cjs|ts)(?:\s+[a-zA-Z0-9_./:-]+){0,6}|python3?\s+(?:[a-zA-Z0-9_.-]+\/)*[a-zA-Z0-9_.-]+\.py(?:\s+[a-zA-Z0-9_./:-]+){0,6}|npm\s+(?:test|run\s+[a-zA-Z0-9:_-]+)|npx\s+[a-zA-Z0-9_./:@-]+(?:\s+[a-zA-Z0-9_./:-]+){0,5}|pnpm\s+(?:test|run\s+[a-zA-Z0-9:_-]+|[a-zA-Z0-9:_-]+)|yarn\s+(?:test|run\s+[a-zA-Z0-9:_-]+)|pytest(?:\s+[a-zA-Z0-9_./:-]+){0,4}|git\s+(?:status|diff|log|rev-parse)(?:\s+[a-zA-Z0-9_./:-]+){0,4})/gi;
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
      if (/\b(?:run|execute|verify|tests?|vitest)\b/i.test(clause) && pkgScripts["test"]) {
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

  return { commands: commands.slice(0, 3), blocked };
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

interface ClauseEditResult {
  readonly edit?: SurgicalFileEdit;
  readonly editIntentOnly?: { readonly targetPath?: string; readonly instruction: string };
  readonly unspecifiedUpdate?: boolean;
}

function parseSurgicalEditFromClause(
  clause: string,
  goalSnippet: string,
  workspaceRoot: string | undefined,
  lastMentionedFiles: readonly string[],
): ClauseEditResult | null {
  const filesInClause = extractMentionedFiles(clause);
  const resolvedFile =
    filesInClause[0] ?? (PRONOUN_FILE_REF_RE.test(clause) ? lastMentionedFiles[0] : undefined);

  // 1. Line N explicit update: "Update demo.txt line 2 from X to Y" / "Change line 2 from X to Y in demo.txt"
  const lineFromToRe = new RegExp(
    `(?:(?:${FILE_PATH_TOKEN_SOURCE})\\s+)?line\\s+(\\d+)(?:\\s+(?:in|of)\\s+(?:${FILE_PATH_TOKEN_SOURCE}))?\\s+from\\s+["'\`]?([^"'\`\\n]+?)["'\`]?\\s+to\\s+["'\`]?([^"'\`\\n]+?)["'\`]?(?=\\s+(?:in|of)\\s+${FILE_PATH_TOKEN_SOURCE}|\\s+(?:and|while|without|preserving|preserve|leaving)\\b|$)`,
    "i",
  );
  const lineFromTo = lineFromToRe.exec(clause);
  if (lineFromTo && resolvedFile) {
    const lineNumber = Number.parseInt(lineFromTo[1] ?? "", 10);
    const expectedOld = stripWrappingQuotes(lineFromTo[2] ?? "");
    const content = stripWrappingQuotes(lineFromTo[3] ?? "");
    if (Number.isInteger(lineNumber) && lineNumber >= 1 && expectedOld && content) {
      return {
        edit: { op: "replace_line", relativePath: resolvedFile, lineNumber, expectedOld, content },
      };
    }
  }

  // 2. "Set/Change line N in <file> to <content>" / "Change line N to <content> in <file>"
  const lineToRe = new RegExp(
    `\\b(?:set|change|update|replace)\\s+line\\s+(\\d+)(?:\\s+(?:in|of)\\s+["'\`]?(${FILE_PATH_TOKEN_SOURCE})["'\`]?)?\\s+(?:to|with)\\s+["'\`]?([^"'\`\\n]+?)["'\`]?(?=\\s+(?:in|of)\\s+${FILE_PATH_TOKEN_SOURCE}|\\s+(?:and|while|without|preserving|preserve|leaving)\\b|$)`,
    "i",
  );
  const lineTo = lineToRe.exec(clause);
  if (lineTo && (lineTo[2] || resolvedFile)) {
    const lineNumber = Number.parseInt(lineTo[1] ?? "", 10);
    const rel = sanitizeRelativeWorkspacePath(lineTo[2] ?? resolvedFile ?? "");
    const content = stripWrappingQuotes(lineTo[3] ?? "");
    if (rel && Number.isInteger(lineNumber) && lineNumber >= 1 && content) {
      return { edit: { op: "replace_line", relativePath: rel, lineNumber, content } };
    }
  }

  // 3. Parenthesized or colon arrow mapping: "(MODE=staging -> MODE=verified)" or ": port=8080 -> port=9090"
  const arrowRe = /\(\s*([^()\n]+?)\s*(?:->|→)\s*([^()\n]+?)\s*\)|:\s*([^\s"'`\n]+(?:=[^\s"'`\n]*)?)\s*(?:->|→)\s*([^\s"'`\n]+(?:=[^\s"'`\n]*)?)/;
  const arrow = arrowRe.exec(clause);
  if (arrow && resolvedFile && /\b(?:change|replace|update|edit|modify|set|swap|patch)\b/i.test(clause)) {
    const find = stripWrappingQuotes((arrow[1] ?? arrow[3] ?? "").trim());
    const replace = stripWrappingQuotes((arrow[2] ?? arrow[4] ?? "").trim());
    if (find && replace) {
      return { edit: { op: "replace_text", relativePath: resolvedFile, find, replace } };
    }
  }

  // 4. "Replace [token|text] <old> with <new> [in <file>]"
  const replaceWithRe =
    /\b(?:replace|swap|substitute)\s+(?:(?:the\s+)?(?:token|text|string|value|word|line)\s+)?(?:"([^"\n]+)"|'([^'\n]+)'|`([^`\n]+)`|([^\s"'\n]+))\s+with\s+(?:"([^"\n]+)"|'([^'\n]+)'|`([^`\n]+)`|([^\s"'\n]+))/i;
  const replaceWith = replaceWithRe.exec(clause);
  if (replaceWith && resolvedFile) {
    const find = replaceWith[1] ?? replaceWith[2] ?? replaceWith[3] ?? replaceWith[4] ?? "";
    const replace = replaceWith[5] ?? replaceWith[6] ?? replaceWith[7] ?? replaceWith[8] ?? "";
    if (find && replace !== undefined) {
      return { edit: { op: "replace_text", relativePath: resolvedFile, find, replace } };
    }
  }

  // 5. "Change/Update [only] [one line / setting] [in <file>] from <old> to <new>" or "Update <old> to <new> in <file>"
  const fromToRe =
    /\bfrom\s+(?:"([^"\n]+)"|'([^'\n]+)'|`([^`\n]+)`|([^\s"'\n]+))\s+to\s+(?:"([^"\n]+)"|'([^'\n]+)'|`([^`\n]+)`|([^\s"'\n]+))/i;
  const fromTo = fromToRe.exec(clause);
  if (fromTo && resolvedFile && /\b(?:change|update|edit|modify|replace|set|patch)\b/i.test(clause)) {
    const find = fromTo[1] ?? fromTo[2] ?? fromTo[3] ?? fromTo[4] ?? "";
    const replace = fromTo[5] ?? fromTo[6] ?? fromTo[7] ?? fromTo[8] ?? "";
    if (find && replace) {
      return { edit: { op: "replace_text", relativePath: resolvedFile, find, replace } };
    }
  }
  const kvToRe = /\b(?:change|update|set|modify)\s+(?:only\s+)?([a-zA-Z0-9_.-]+=[a-zA-Z0-9_./:-]+)\s+to\s+([a-zA-Z0-9_.-]+=[a-zA-Z0-9_./:-]+)\b/i;
  const kvTo = kvToRe.exec(clause);
  if (kvTo && resolvedFile) {
    return {
      edit: {
        op: "replace_text",
        relativePath: resolvedFile,
        find: kvTo[1] ?? "",
        replace: kvTo[2] ?? "",
      },
    };
  }

  // 6. "Append [one line] [<content>] to <file>" / "Add line <content> to <file>"
  if (/\b(?:append|add\s+(?:a|one)\s+line)\b/i.test(clause) && resolvedFile) {
    const quotedContent = /["'`]([^"'`\n]{1,400})["'`]/.exec(clause)?.[1];
    const colonContent = /:\s*([^\n]{1,400})$/.exec(clause)?.[1]?.trim();
    const content = quotedContent ?? colonContent ?? `Appended entry: ${goalSnippet}`;
    return { edit: { op: "append", relativePath: resolvedFile, content } };
  }

  // 7. Explicit full-file write/create/save/generate/produce/output/export
  if (/\b(?:write|create|save|generate|produce|output|record|document|export)\b/i.test(clause)) {
    const explicitContentMatch =
      /\b(?:with(?:\s+content|\s+text)?|containing|saying)\s+["']([^"'\n]{1,400})["']/i.exec(clause);
    const explicitContent = explicitContentMatch?.[1]?.trim();
    if (resolvedFile) {
      const content =
        explicitContent ??
        `# Mission Output: ${resolvedFile}\n\nGoal: ${goalSnippet}\nStatus: Generated by verified mission plan.\n`;
      return { edit: { op: "write", relativePath: resolvedFile, content } };
    }
    if (/\b(?:report|summary|note|changelog|document|log)\b/i.test(clause)) {
      const defaultReport = "mission-report.md";
      return {
        edit: {
          op: "write",
          relativePath: defaultReport,
          content: explicitContent ?? `# Mission Report\n\nObjective: ${goalSnippet}\n`,
        },
      };
    }
    return null;
  }

  // 8. "Update <file>" with no find/replace and no explicit content -> NEVER synthesize fake overwrite/append!
  if (/\bupdate\b/i.test(clause) && resolvedFile) {
    const explicitContent =
      /\b(?:with(?:\s+content|\s+text)?|containing|saying)\s+["']([^"'\n]{1,400})["']/i.exec(clause)?.[1]?.trim();
    if (explicitContent) {
      return { edit: { op: "write", relativePath: resolvedFile, content: explicitContent } };
    }
    return {
      unspecifiedUpdate: true,
      editIntentOnly: {
        targetPath: resolvedFile,
        instruction: clause.slice(0, 200),
      },
    };
  }

  // 9. Partial edit / replace intent WITHOUT explicit find/replace spec -> NEVER overwrite the whole file!
  if (/\b(?:replace|change|modify|patch|swap|substitute|edit)\b/i.test(clause)) {
    return {
      editIntentOnly: {
        ...(resolvedFile ? { targetPath: resolvedFile } : {}),
        instruction: clause.slice(0, 200),
      },
    };
  }

  return null;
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

    const httpProbes = extractLoopbackHttpIntents(clause);
    const cmdRes = extractCommandsFromClause(clause, pkgScripts, constraints, workspaceRoot);
    for (const blockedCmd of cmdRes.blocked) {
      detectedIntents.push(`blocked_prohibited_command:${blockedCmd}`);
    }

    // 1. Loopback HTTP probe
    if (httpProbes.length > 0) {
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
      if (filesInClause.length > 0) lastMentionedFiles = filesInClause;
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

    // 4. Write / surgical edit / append intent (checked against constraints BEFORE planning; ALWAYS approval-gated!)
    if (WRITE_OR_EDIT_INTENT_RE.test(clause)) {
      const parsedEdit = parseSurgicalEditFromClause(
        clause,
        goalSnippet,
        workspaceRoot,
        lastMentionedFiles,
      );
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
        // Inspect the target file read-only before an unspecified first-step update.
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
                ? `Replace text in ${edit.relativePath}`
                : `Write ${edit.relativePath}`;
        detectedIntents.push(`file_${edit.op}:${edit.relativePath}`);
        const editNodeId = pushNode(
          {
            nodeId: `node-${stepIndex}-${edit.op === "write" ? "write-file" : "edit-file"}`,
            title: actionLabel,
            capability: "CodeAct",
            estimatedDurationMs: 6 * 60_000,
            irreversibleGate: true,
            scopedInputs: {
              goal: goalSnippet,
              phase: "implement_cow",
              artifactPath: edit.relativePath,
              edits: [edit],
              verificationKind: "file_exists",
            },
          },
          {
            kind: "file_exists",
            target: edit.relativePath,
            description: `File "${edit.relativePath}" is updated inside allowedWriteRoots after explicit approval.`,
          },
        );
        stepIndex += 1;
        detectedIntents.push(`verify_artifact:${edit.relativePath}`);
        pushNode(
          {
            nodeId: `node-${stepIndex}-verify-file`,
            title: `Verify ${edit.relativePath} on disk`,
            capability: "ui_verify",
            dependsOn: [editNodeId],
            estimatedDurationMs: 2 * 60_000,
            scopedInputs: {
              goal: goalSnippet,
              phase: "verify_artifact",
              artifactPath: edit.relativePath,
              verificationKind: "file_exists",
            },
          },
          {
            kind: "file_exists",
            target: edit.relativePath,
            description: `Independent read-only verification confirms "${edit.relativePath}" exists and is non-empty.`,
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
        // Inspect the target file read-only before an unspecified first-step update.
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
    if (hasNegatives) {
      // Pure negative/read-only constraint goal (e.g. "Do not run npm test" or "Read-only"):
      // NEVER fall into general_workflow with CodeAct or npm test!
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
    } else {
      const query = extractResearchQuery(goal, lastMentionedFiles);
      const candidateCheckCmd = pkgScripts["test"]
        ? "npm test"
        : pkgScripts["typecheck"]
          ? "npm run typecheck"
          : pkgScripts["build"]
            ? "npm run build"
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

  // Only add an explicit trailing external-submit gate when caller explicitly requested `includeIrreversibleSubmitGate: true`
  // AND there are no conflicting negative constraints forbidding it.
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

  // Final defense-in-depth planning filter: drop any node that violates extracted constraints
  // and re-chain dependsOn sequentially so no dangling references exist.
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

  const causalTargetSet = new Set<string>(extractMentionedFiles(goal));
  const causalTargetPaths = [...causalTargetSet];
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
