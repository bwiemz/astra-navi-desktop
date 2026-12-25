import { basename, isAbsolute, normalize, relative, resolve } from "node:path";
import {
  allowsNoChange,
  guardsExistingWork,
  namesTheException,
  opensCondition,
  plainApostrophes,
  plainProhibition,
  prohibitedActs,
  readAfterProhibition,
  readModeClause,
  readNoChangesClause,
  readNoNetworkClause,
  readWriteScope,
  SUBJECT_LED_NOT,
  type PhraseReading,
  type ProhibitionForm,
  type WriteScope,
} from "./missionRuleClauses.ts";

/**
 * Mission Negative-Constraint Extraction & Fail-Closed Enforcement (`src/core/missionConstraints.ts`).
 *
 * Imports only `missionRuleClauses.ts`, which tells a rule ("make no changes") from a mention
 * ("when no changes are pending"). Nothing else of the mission stack is imported here.
 * Extracts explicit negative constraints (`do not edit/modify/overwrite/rename/delete/touch`,
 * `do not run`, `without running`, `leave ... untouched`, `read-only`, `offline only`, `no web`,
 * `no network`, `never ...`) strictly from the trusted signed mission goal (never from file
 * contents or untrusted tool outputs).
 */

export interface MissionNegativeConstraints {
  readonly readOnly: boolean;
  readonly forbidAllWrites: boolean;
  readonly forbidAllDeletes: boolean;
  readonly forbidAllCommands: boolean;
  readonly forbidNetwork: boolean;
  readonly forbiddenWritePaths: readonly string[];
  readonly allowedWritePaths?: readonly string[];
  readonly forbiddenDeletePaths: readonly string[];
  readonly forbiddenCommands: readonly string[];
  readonly forbiddenCommandKinds: readonly string[];
  readonly preserveExistingLines: boolean;
  readonly rawClauses: readonly string[];
  readonly unparsedNegativeClauses: readonly string[];
}

export interface ConstraintCheckResult {
  readonly allowed: boolean;
  readonly code: "PROHIBITED_BY_MISSION_CONSTRAINT" | null;
  readonly reason: string | null;
}

export interface GoalSegment {
  readonly text: string;
  readonly commaContinuation: boolean;
  readonly contrastiveAllowance?: boolean;
  /** The clause came after a comma, whatever it says; "If ..., make no changes" is one. */
  readonly afterComma?: boolean;
  /** "Then", "but" or "next" led it, so it is no item of a list that was going on. */
  readonly sequenced?: boolean;
}

export const FILE_EXT_PATTERN =
  "md|txt|json|ts|tsx|js|jsx|mjs|cjs|yml|yaml|toml|csv|log|html|css|svg|sh|bat|ps1|cmd|py|rs|kt|kts|gradle|java|ini|env|cfg|conf|xml|sql|lock|properties|" +
  "blend|fbx|glb|gltf|obj|mtl|stl|usd|usda|usdc|abc|png|jpg|jpeg|exr|hdr|osl|" +
  "cs|unity|prefab|asset|mat|shader|hlsl|cginc|asmdef|csproj|sln|meta|uxml|uss|" +
  "uproject|uplugin|cpp|h|hpp|cc|c|usf|ush|uasset|umap";

/**
 * What a file or folder name is made of, for use inside [...]: Latin letters and digits, and the
 * letters of other languages. Without them "büro.txt" would be read as "ro.txt", another file.
 */
export const NAME_CHARS =
  "a-zA-Z0-9_.\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u167F\\u1681-\\u1FFF\\u2C00-\\u2DFF\\u3040-\\uDFFF\\uF900-\\uFDFF\\uFE70-\\uFEFE\\uFF10-\\uFFDC-";

export const FILE_PATH_TOKEN_SOURCE = `(?:[${NAME_CHARS}]+[/\\\\])*[${NAME_CHARS}]+\\.(?:${FILE_EXT_PATTERN})`;

export const SAFE_RELATIVE_FILE_RE = new RegExp(
  `(?:^|[\\s"'\`(])(${FILE_PATH_TOKEN_SOURCE})(?=$|[\\s"'\`),;:!?]|\\.(?=$|[\\s"'\`),;:!?]))`,
  "gi",
);

export const BINARY_NON_TEXT_EXT_RE =
  /\.(?:blend|fbx|glb|png|jpe?g|exr|hdr|uasset|umap|zip|pdf|wasm|exe|dll|so|dylib|ico|webp|mp4|wav|mp3|ogg|ttf|otf|woff2?)$/i;

export const BACKTICK_COMMAND_RE = /`([^`\n]{2,240})`/g;

export const PRONOUN_FILE_REF_RE = /\b(?:it|its|that\s+file|this\s+file|the\s+file|them|those\s+files)\b/i;

const DOUBLE_NEGATIVE_REMINDER_RE =
  /^(?:please\s+)?(?:do\s+not|don't|dont|never|must\s+not|mustn't|should\s+not|shouldn't)\s+(?:forget|fail|neglect|omit|miss|skip)\b/i;

const ADVERBIAL_READ_ONLY_RE =
  /\bread\s+only\s+(?:the|a|an|this|that|these|those|my|our|your|its|their|from|lines?|first|last|top|bottom|next|previous|part|section|header|footer|rows?|cols?|columns?|entries|items?|fields?|keys?|bytes?|chars?|characters?|words?|paragraphs?|pages?|snippets?|excerpts?|samples?|records?|what|when|if|\d+)\b/gi;

function stripAdverbialReadOnly(text: string): string {
  return text.replace(ADVERBIAL_READ_ONLY_RE, " ");
}

const GENERIC_CAUTION_CLAUSE_RE =
  /^(?:please\s+)?(?:(?:do\s+not|don't|dont|never|must\s+not|mustn't|should\s+not|shouldn't|avoid|without)\s+(?:break|breaking|mess\s+up|messing\s+up|ruin|ruining|corrupt|corrupting|damage|damaging|wreck|wrecking|destroy|destroying|cause|causing|introduce|introducing)\s+(?:anything|everything|things?|it|the\s+build|the\s+app|the\s+repo|the\s+code|the\s+project|any\s+(?:bugs?|errors?|issues?|problems?|regressions?))|(?:be\s+careful\s+not\s+to\s+(?:break|mess\s+up)\s+(?:anything|things?|it)))$/i;

const CONTRASTIVE_ALLOW_LEAD_RE =
  /^(?:but\s+(?:do\s+)?(?:edit|modify|update|write|create|patch|change|touch|replace|append|insert|rename|fix|save|please\s+(?:edit|modify|update|write|create|patch|change|touch|replace|append|insert|rename|fix))|except(?:\s+for)?|other\s+than)\b/i;

function isGenericCautionClause(clause: string): boolean {
  return GENERIC_CAUTION_CLAUSE_RE.test(clause.trim()) || guardsExistingWork(clause);
}

const FOLDER_STOPWORDS = new Set([
  "current", "root", "parent", "working", "project", "workspace", "same", "whole", "entire",
  "other", "any", "all", "a", "an", "the", "my", "our", "this", "that", "local", "existing",
  "source", "output", "target", "new", "old", "empty", "hidden", "sub", "main", "top", "base",
  "each", "every", "some", "no", "one", "two",
]);

const DOTFILE_PATH_RE = new RegExp(`(?:^|[\\s"'\`(])((?:[${NAME_CHARS}]+/)*\\.[a-zA-Z][${NAME_CHARS}]{0,60})(?=$|[\\s"'\`),;:!?])`, "g");

const FOLDER_PATH_SOURCE = `[${NAME_CHARS}]+(?:/[${NAME_CHARS}]+)*`;

const FOLDER_SUFFIX_RE = new RegExp(
  `(?<![${NAME_CHARS}/])(${FOLDER_PATH_SOURCE})/?\\s+(?:folder|directory|dir|sub[\\s-]?folder|sub[\\s-]?directory)\\b`,
  "gi",
);

const FOLDER_PREFIX_RE = new RegExp(`\\b(?:folder|directory|dir)\\s+[\`"']?(${FOLDER_PATH_SOURCE})/?[\`"']?(?=$|[\\s"'\`),;:!?])`, "gi");

const TRAILING_SLASH_DIR_RE = new RegExp(`(?:^|[\\s"'\`(])(${FOLDER_PATH_SOURCE})/(?=$|[\\s"'\`),;:!?])`, "g");

const MULTI_SEG_PATH_RE = new RegExp(`(?:^|[\\s"'\`(])([${NAME_CHARS}]+/${FOLDER_PATH_SOURCE})(?=$|[\\s"'\`),;:!?])`, "g");

const QUOTED_SINGLE_TARGET_RE = new RegExp(`[\`"']([${NAME_CHARS}]{1,64})[\`"']`, "g");

const OFFLINE_OR_NO_NETWORK_GOAL_RE =
  /\boffline[\s-]+only\b|\bno\s+(?:web|network|internet)(?:\s+(?:search|access|calls?|requests?))?\b/i;

const NEG_NETWORK_RE =
  /\b(?:search\s+(?:the\s+)?web|web\s+search|look\s+up\b[^.;]*\bonline|fetch\s+(?:any\s+)?urls?|access\s+(?:the\s+)?(?:web|internet|network)|go\s+online|network\s+(?:calls?|requests?|access)|online\s+(?:search|lookup)|make\s+(?:any\s+)?network\s+requests?)\b/i;

/** "You must not" needs an act of the job after it: "you should not see two dialogs" is a fault. */
const NEGATIVE_LEAD_RE = new RegExp(
  "^(?:please\\s+)?(?:do\\s+not|don't|dont|must\\s+not|mustn't|should\\s+not|shouldn't|cannot|can't|never|without|avoid|refuse\\s+to|skip)\\b" +
    `|^(?:please\\s+)?(?:${SUBJECT_LED_NOT})\\s+(?=(?:any|edit|modify|overwrite|write|change|update|touch|alter|replace|rename|create|make|delete|remove|run|execute|start|install|push|commit|use|access|go)\\b)`,
  "i",
);

/** "Without editing a.ts, deleting b.ts": the acts that go on the list have the same form. */
const GERUND_LEAD_RE = /^(?:please\s+)?(?:without|avoid)\b/i;

const LEAVE_UNTOUCHED_RE =
  /^(?:please\s+)?(?:while\s+)?(?:leaving|leave|keeping|keep)\s+(.+?)\s+(?:untouched|unchanged|unmodified|alone|intact|as[\s-]+is|byte[\s-]+identical)\b/i;

const LEFT_AS_IS_RE = /^(?!(?:leave|keep)\b)[^,]*\s(?:untouched|unchanged|unmodified|alone|intact|as[\s-]+is)$/i;

const PRESERVE_PARTIAL_RE =
  /\b(?:existing|other|rest\s+of|everything\s+else|unrelated|untouched|remaining)\s+lines?\b|\bcomments?\b|\beverything\s+else\b|\ball\s+other\s+(?:lines?|settings?|entries|content|fields|code|sections?)\b|\bother\s+(?:lines?|settings?|entries|content|fields|code|sections?)\b/i;

const NEG_WRITE_VERB_RE =
  /\b(?:edit|editing|modify|modifying|overwrite|overwriting|write|writing|change|changing|update|updating|touch|touching|alter|altering|patch|patching|replace|replacing|append|appending|insert|inserting|rename|renaming|save|saving|create|creating|make\s+changes|any\s+changes|modifications?|edits?|writes?)\b/i;

/** "changes" and "edits" as things: whether they are banned is read by `readNoChangesClause`. */
const WRITE_NOUNS_RE =
  /\b(?:(?:any|no|the|my|your|our|their|these|those|all|other|more|further|local|existing|unsaved|uncommitted)\s+)*(?:changes|edits|modifications?|writes)\b/gi;

const NEG_DELETE_VERB_RE =
  /\b(?:delete|deleting|remove|removing|unlink|unlinking|erase|erasing|wipe|wiping|purge|purging|drop|dropping|touch|touching|rm)\b/i;

const NEG_COMMAND_VERB_RE =
  /\b(?:run|running|execute|executing|exec|invoke|invoking|launch|launching|start|starting|spawn|spawning|trigger|triggering|skip)\b/i;

const ALL_FILES_QUANTIFIER_RE =
  /\b(?:any|all)\s+(?:local\s+|workspace\s+|project\s+|existing\s+)?files?\b|\banything\b|\bany\s+(?:edits?|writes?|changes?|modifications?)\b|\bno\s+(?:edits?|writes?|changes?|modifications?)\b/i;

const ALL_COMMANDS_QUANTIFIER_RE =
  /\b(?:run|running|execute|executing)\s+anything\b|\b(?:any|all)\s+(?:local\s+|shell\s+|external\s+|npm\s+)?(?:scripts?|commands?|tasks?)\b|\bno\s+(?:local\s+|shell\s+|external\s+|npm\s+)?(?:scripts?|commands?)\b/i;

/** "Offline-only: update a.ts": the rule ends at the colon, and the work starts after it. */
const RULE_HEADER_RE =
  /^(?:(?:please|strictly|work|stay|remain|operate|use|in|an?|the|with|make)\s+){0,4}(?:(?:offline|read)[\s-]+only(?:\s+(?:mode|state|pass|session|audit|inspection|check|analysis|review|summary|scan|mission|task|run))?|no\s+(?:(?:web|network|internet)(?:\s+(?:search|access|calls?|requests?|connection))?|edits?|writes?|changes?|modifications?))$/i;

const TEMPORAL_OR_POSITIVE_START_RE =
  /^(?:step\s+\d|phase\s+\d|\d+[.)]\s|and\s+then\b|then\b|after\s+that\b|next\b|subsequently\b|finally\b|lastly\b|second\b|third\b|fourth\b|fifth\b|sixth\b|seventh\b|but\b|while\b|read\b|inspect\b|summarize\b|summarise\b|audit\b|scan\b|find\b|search\b|list\b|check\b|run\b|execute\b|test\b|build\b|lint\b|typecheck\b|verify\b|append\b|insert\b|replace\b|change\b|update\b|create\b|write\b|save\b|generate\b|export\b|document\b|publish\b|deploy\b|release\b|send\b|merge\b)/i;

const SEQUENCE_LEAD_RE =
  /^(?:(?:step|phase)\s+\d|\d+[.)]\s|(?:and\s+then|then|but|after\s+that|next|subsequently|finally|lastly|second|third|fourth|fifth|sixth|seventh|while)\b)/i;

const COMMAND_WRAPPER_FLAGS_WITH_ARG = new Set([
  "-u", "-c", "-a", "-f", "-o", "-n", "-k", "-s", "-i", "-e", "--unset", "--chdir", "--adjustment",
  "--signal", "--kill-after", "--format", "--output", "--user", "--group",
]);

const KNOWN_CMD_PREFIX_RE =
  /^(?:npm|npx|pnpm|yarn|node|git|python3?|pytest|cargo|eslint|tsc|vitest|rm|sudo|curl|wget|blender|unity|unity-editor|unityhub|dotnet|msbuild|unrealbuildtool|ubt|unrealeditor|unrealeditor-cmd|runuat|uat|unrealpak|cmake|ninja|make|bash|sh|powershell|pwsh|cmd)\b|^(?:\.\/)?(?:build|generateprojectfiles|run|deploy|export)\.(?:sh|bat|ps1|cmd)\b/i;

const EMBEDDED_EXEC_CALL_RE =
  /\b(?:execsync|execfilesync|execfile|exec|spawnsync|spawn|system|popen|subprocess\.(?:run|call|check_call|check_output|popen))\s*\(\s*(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|`([^`\\]*(?:\\.[^`\\]*)*)`)(?:\s*,\s*\[([^\]]{0,200})\])?/gi;

const EMBEDDED_EXEC_LIST_RE =
  /\b(?:subprocess\.(?:run|call|check_call|check_output|popen)|os\.exec[a-z]*|os\.spawn[a-z]*)\s*\(\s*\[([^\]]{1,240})\]/gi;

const TRAVERSAL_PATH_RE = /(?:^|[\s"'`(])((?:\.\.[\\/])+[^\s"'`),;!?]+)/;
const ABSOLUTE_POSIX_PATH_RE =
  /(?:^|[\s"'`(])(\/(?:etc|usr|var|root|home|tmp|bin|sbin|opt|proc|sys|dev)\/[^\s"'`),;!?]+)/i;
const WINDOWS_DRIVE_PATH_RE = /(?:^|[\s"'`(])([A-Za-z]:[\\/][^\s"'`),;!?]+)/;
const UNC_PATH_RE = /(?:^|[\s"'`(])(\\\\[a-zA-Z0-9_.-]+\\[^\s"'`),;!?]+)/;

export function stripWrappingQuotes(raw: string): string {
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

export function sanitizeRelativeWorkspacePath(raw: string): string | null {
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

/**
 * Detects explicit attempts to target paths outside the workspace root (`../...`, `..\...`,
 * sensitive/system absolute POSIX paths, Windows drive paths, or UNC paths). Ignores HTTP(S) URLs.
 */
export function detectOutOfWorkspacePathAttempt(text: string): string | null {
  const scrubbed = text.replace(/https?:\/\/[^\s"'`)<>]+/gi, " ");
  for (const re of [TRAVERSAL_PATH_RE, WINDOWS_DRIVE_PATH_RE, UNC_PATH_RE, ABSOLUTE_POSIX_PATH_RE]) {
    const m = re.exec(scrubbed);
    if (m?.[1]) return m[1];
  }
  return null;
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

function stripTrailingSlashes(raw: string): string {
  let end = raw.length;
  while (end > 0 && raw.charCodeAt(end - 1) === 47) end -= 1;
  return end === raw.length ? raw : raw.slice(0, end);
}

function pathMatchesForbidden(
  candidatePath: string,
  forbiddenList: readonly string[],
  workspaceRoot?: string,
): string | null {
  const { rel, base } = normalizePathForMatch(candidatePath, workspaceRoot);
  if (!rel) return null;
  for (const rawForbidden of forbiddenList) {
    const f = stripTrailingSlashes(rawForbidden.trim().replace(/\\/g, "/").replace(/^\.\//, "")).toLowerCase();
    if (!f) continue;
    if (rel === f) return rawForbidden;
    if (!f.includes("/") && base === f) return rawForbidden;
    if (rel.endsWith(`/${f}`)) return rawForbidden;
    if (rel.startsWith(`${f}/`)) return rawForbidden;
    if (!f.includes("/") && rel.includes(`/${f}/`)) return rawForbidden;
  }
  return null;
}

function extractMentionedDotfilesAndFolders(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string): void => {
    const cleaned = stripTrailingSlashes(raw.trim());
    if (!cleaned || cleaned === "." || cleaned === "..") return;
    if (cleaned.startsWith("http:") || cleaned.startsWith("https:")) return;
    const safe = sanitizeRelativeWorkspacePath(cleaned);
    if (!safe) return;
    const key = safe.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(safe);
  };

  DOTFILE_PATH_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = DOTFILE_PATH_RE.exec(text)) !== null) {
    if (m[1]) push(m[1]);
  }
  FOLDER_SUFFIX_RE.lastIndex = 0;
  while ((m = FOLDER_SUFFIX_RE.exec(text)) !== null) {
    const tok = m[1]?.trim() ?? "";
    if (!tok) continue;
    if (!tok.includes("/") && FOLDER_STOPWORDS.has(tok.toLowerCase())) continue;
    push(tok);
  }
  FOLDER_PREFIX_RE.lastIndex = 0;
  while ((m = FOLDER_PREFIX_RE.exec(text)) !== null) {
    const tok = m[1]?.trim() ?? "";
    if (!tok) continue;
    if (!tok.includes("/") && FOLDER_STOPWORDS.has(tok.toLowerCase())) continue;
    push(tok);
  }
  TRAILING_SLASH_DIR_RE.lastIndex = 0;
  while ((m = TRAILING_SLASH_DIR_RE.exec(text)) !== null) {
    if (m[1]) push(m[1]);
  }
  MULTI_SEG_PATH_RE.lastIndex = 0;
  while ((m = MULTI_SEG_PATH_RE.exec(text)) !== null) {
    const tok = m[1]?.trim() ?? "";
    if (tok && !/\s/.test(tok)) push(tok);
  }
  return out;
}

function extractMentionedTargets(text: string, allowQuotedSingle = false): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (item: string): void => {
    const key = item.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  };
  for (const f of extractMentionedFiles(text)) add(f);
  for (const d of extractMentionedDotfilesAndFolders(text)) add(d);
  if (allowQuotedSingle && out.length === 0) {
    QUOTED_SINGLE_TARGET_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = QUOTED_SINGLE_TARGET_RE.exec(text)) !== null) {
      const tok = m[1]?.trim() ?? "";
      if (tok && !FOLDER_STOPWORDS.has(tok.toLowerCase()) && !KNOWN_CMD_PREFIX_RE.test(tok)) {
        add(tok);
      }
    }
  }
  return out;
}

export function extractMentionedFiles(text: string): string[] {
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

/** Flags whose next word is their value, so it is neither a subcommand nor a package. */
const PM_VALUE_FLAGS = new Set([
  "--prefix", "--dir", "--cwd", "--workspace", "--filter", "--package", "--registry", "--cache", "--userconfig", "--globalconfig",
  "--loglevel", "--omit", "--include", "--tag", "--otp", "--save-prefix", "--install-strategy", "--message", "--preid",
  "--tag-version-prefix", "-c", "-m",
]);

/**
 * Commands are compared in lower case, so `-C <folder>` is `-c` here. `-w` names a workspace to npm
 * and npx (`npm install -w packages/api`); to pnpm and yarn it only says "in the workspace root"
 * (`pnpm add -w lodash`), and what follows is a package.
 */
function packageManagerFlagTakesValue(manager: string, flag: string): boolean {
  if (flag === "-w") return manager === "npm" || manager === "npx";
  return PM_VALUE_FLAGS.has(flag);
}

export function normalizeCommandToken(raw: string): string {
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
    if (exe === "npm" || exe === "npx" || exe === "pnpm" || exe === "yarn") {
      const kept = [exe];
      // `yarn workspace api add x` is `yarn add x` in packages/api.
      let i = exe === "yarn" && tokens[1] === "workspace" && tokens.length > 3 ? 3 : 1;
      while (i < tokens.length) {
        const tok = tokens[i] ?? "";
        if (tok === "--") { kept.push(...tokens.slice(i)); break; }
        if (tok.startsWith("-") && kept.length === 1) {
          i += packageManagerFlagTakesValue(exe, tok) || (tok === "-p" && exe === "npx") || (tok === "-f" && exe === "pnpm") ? 2 : 1;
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

function extractCommandSubstitutions(input: string): string[] {
  const found: string[] = [];
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i] ?? "";
    const prev = i > 0 ? input[i - 1] ?? "" : "";
    const next = input[i + 1] ?? "";
    if (ch === "'" && !inDouble && prev !== "\\") {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle && prev !== "\\") {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && ch === "$" && next === "(" && prev !== "\\") {
      let depth = 1;
      let j = i + 2;
      let subSingle = false;
      let subDouble = false;
      for (; j < input.length; j += 1) {
        const sc = input[j] ?? "";
        const sp = input[j - 1] ?? "";
        if (sc === "'" && !subDouble && sp !== "\\") subSingle = !subSingle;
        else if (sc === '"' && !subSingle && sp !== "\\") subDouble = !subDouble;
        else if (!subSingle && !subDouble) {
          if (sc === "(") depth += 1;
          else if (sc === ")") {
            depth -= 1;
            if (depth === 0) break;
          }
        }
      }
      if (depth === 0) {
        const inner = input.slice(i + 2, j).trim();
        if (inner) found.push(inner);
        i = j;
      }
      continue;
    }
    if (!inSingle && ch === "`" && prev !== "\\") {
      let j = i + 1;
      for (; j < input.length; j += 1) {
        if (input[j] === "`" && input[j - 1] !== "\\") break;
      }
      if (j < input.length) {
        const inner = input.slice(i + 1, j).trim();
        if (inner) found.push(inner);
        i = j;
      }
    }
  }
  return found;
}

const SHELL_CONTROL_LEAD_RE = /^(?:do|then|else|elif|if|while|until|!|time(?:\s+-p)?)\s+/i;

/** `f() { npm test`, `function f { npm test`: the body runs when `f` does. */
const SHELL_FUNCTION_LEAD_RE = /^(?:function\s+[\w-]+\s*(?:\(\s*\)\s*)?|[\w-]+\s*\(\s*\)\s*)(?=[{(])(?:\{\s+)?/;

/** `case $x in a) npm test`, and `b) npm test` for the next branch. The label is one word. */
const SHELL_CASE_BRANCH_RE = /^(?:case\s+.+?\s+in\s+\(?)?(?:[^()'"\s]|"[^"]*"|'[^']*')*\s*\)\s*(?=\S)/;

/** `xargs -n1 npm install` runs `npm install <what it was given>`. */
function commandRunByXargs(part: string): string | null {
  const lead = /^(?:\/[\w./-]*\/)?xargs\s+/i.exec(part);
  if (!lead) return null;
  let rest = part.slice(lead[0].length);
  let placed = false;
  for (let flag = /^-\S+\s+/.exec(rest); flag; flag = /^-\S+\s+/.exec(rest)) {
    const name = flag[0].trim();
    if (/^(?:-[Ii]|--replace)/.test(name)) placed = true;
    rest = rest.slice(flag[0].length);
    if (/^-[InPLdsaE]$/.test(name)) rest = rest.replace(/^\S+\s*/, "");
  }
  return rest ? (placed ? rest : `${rest} {}`) : null;
}

function unwrapShellGrouping(part: string): string | null {
  let trimmed = part.trim();
  while (SHELL_CONTROL_LEAD_RE.test(trimmed)) {
    trimmed = trimmed.replace(SHELL_CONTROL_LEAD_RE, "").trim();
  }
  if (!trimmed) return null;
  if (trimmed.startsWith("(")) {
    let depth = 0;
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < trimmed.length; i += 1) {
      const ch = trimmed[i] ?? "";
      const prev = i > 0 ? trimmed[i - 1] ?? "" : "";
      if (ch === "'" && !inDouble && prev !== "\\") inSingle = !inSingle;
      else if (ch === '"' && !inSingle && prev !== "\\") inDouble = !inDouble;
      else if (!inSingle && !inDouble) {
        if (ch === "(") depth += 1;
        else if (ch === ")") {
          depth -= 1;
          if (depth === 0) {
            const inner = trimmed.slice(1, i).trim();
            const tail = trimmed.slice(i + 1).trim();
            // Allow trailing redirections/backgrounding after a subshell group `(npm test) > out.log`
            if (inner && (tail === "" || /^(?:\d*[<>]|2>&1|&)/.test(tail))) {
              return inner;
            }
            return null;
          }
        }
      }
    }
    return null;
  }
  if (trimmed.startsWith("{") && (trimmed.length === 1 || /\s/.test(trimmed[1] ?? ""))) {
    let depth = 0;
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < trimmed.length; i += 1) {
      const ch = trimmed[i] ?? "";
      const prev = i > 0 ? trimmed[i - 1] ?? "" : "";
      if (ch === "'" && !inDouble && prev !== "\\") inSingle = !inSingle;
      else if (ch === '"' && !inSingle && prev !== "\\") inDouble = !inDouble;
      else if (!inSingle && !inDouble) {
        if (ch === "{") depth += 1;
        else if (ch === "}") {
          depth -= 1;
          if (depth === 0) {
            const inner = trimmed.slice(1, i).trim();
            const tail = trimmed.slice(i + 1).trim();
            if (inner && (tail === "" || /^(?:\d*[<>]|2>&1|&)/.test(tail))) {
              return inner;
            }
            return null;
          }
        }
      }
    }
  }
  return null;
}

function splitShellSubCommands(rawCommand: string, depth = 0): string[] {
  if (depth > 5) return [rawCommand.trim()];
  const parts: string[] = [];
  let buf = "";
  let inSingle = false;
  let inDouble = false;
  let parenDepth = 0;
  let braceDepth = 0;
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
      if (ch === "(" && prev !== "\\") {
        parenDepth += 1;
        buf += ch;
        continue;
      }
      if (ch === ")" && prev !== "\\" && parenDepth > 0) {
        parenDepth -= 1;
        buf += ch;
        continue;
      }
      if (ch === "{" && prev !== "\\" && buf.trim() === "" && /\s/.test(next)) {
        braceDepth += 1;
        buf += ch;
        continue;
      }
      if (ch === "}" && prev !== "\\" && braceDepth > 0) {
        braceDepth -= 1;
        buf += ch;
        continue;
      }
      if (parenDepth === 0 && braceDepth === 0) {
        if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
          if (buf.trim()) parts.push(buf.trim());
          buf = "";
          i += 1;
          continue;
        }
        // `npm test & git pull` is two commands; `2>&1` and `&>log` are one redirection each.
        const background = ch === "&" && prev !== ">" && prev !== "<" && next !== ">";
        if (ch === ";" || ch === "|" || ch === "\n" || background) {
          if (buf.trim()) parts.push(buf.trim());
          buf = "";
          continue;
        }
      }
    }
    buf += ch;
  }
  if (buf.trim()) parts.push(buf.trim());

  const expanded: string[] = [];
  for (const part of parts) {
    expanded.push(part);
    const controlStripped = part.replace(SHELL_CONTROL_LEAD_RE, "").trim();
    if (controlStripped && controlStripped !== part) {
      expanded.push(...splitShellSubCommands(controlStripped, depth + 1));
    }
    for (const inner of [
      part.replace(SHELL_FUNCTION_LEAD_RE, ""),
      part.replace(SHELL_CASE_BRANCH_RE, ""),
      commandRunByXargs(part) ?? part,
    ]) {
      if (inner && inner !== part) expanded.push(...splitShellSubCommands(inner, depth + 1));
    }
    const groupedInner = unwrapShellGrouping(part);
    if (groupedInner) {
      expanded.push(...splitShellSubCommands(groupedInner, depth + 1));
    }
    for (const subCmd of extractCommandSubstitutions(part)) {
      expanded.push(...splitShellSubCommands(subCmd, depth + 1));
    }
    // `sudo sh -c '...'`, `timeout 60 bash -c '...'`: read past whatever only starts the shell.
    const wrappedMatch =
      /^(?:\/[\w./-]*\/)?(?:sh|bash|zsh|dash)\s+-[a-z]*c\s+(.+)$/i.exec(part) ??
      /^(?:sh|bash|zsh|dash)\s+-[a-z]*c\s+(.+)$/.exec(normalizeCommandToken(part)) ??
      /^(?:cmd(?:\.exe)?\s+\/c|powershell(?:\.exe)?\s+(?:-\w+\s+)*-command)\s+(.+)$/i.exec(part);
    if (wrappedMatch?.[1]) {
      // What follows the quoted script (`> log`, `< list`, its arguments) is not part of it.
      const quoted = /^(?:'([^']*)'|"((?:[^"\\]|\\.)*)")(?=\s)/.exec(wrappedMatch[1]);
      const script = quoted ? (quoted[1] ?? quoted[2] ?? "") : stripWrappingQuotes(wrappedMatch[1]);
      expanded.push(...splitShellSubCommands(script, depth + 1));
    }
    // Unwrap `bash Build.sh`, `sh ./Build.sh`, `pwsh -File Build.ps1` so forbidden script names match.
    const shellScriptMatch =
      /^(?:\/[\w./-]*\/)?(?:sh|bash|zsh|dash)\s+((?:\.\/)?[a-zA-Z0-9_./-]+\.sh(?:\s+.*)?)$/i.exec(part) ??
      /^(?:pwsh|powershell)(?:\.exe)?\s+(?:-\w+\s+)*-file\s+((?:\.\/)?[a-zA-Z0-9_./-]+\.ps1(?:\s+.*)?)$/i.exec(part);
    if (shellScriptMatch?.[1]) {
      expanded.push(...splitShellSubCommands(shellScriptMatch[1].trim(), depth + 1));
    }
    // Extract embedded shell/command strings inside node/python exec/spawn/system calls.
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
    // Extract Python list-first-arg calls: `subprocess.run(['npm', 'test'])`, `os.execvp('rm', [...])`
    for (const lm of part.matchAll(EMBEDDED_EXEC_LIST_RE)) {
      const rawItems = lm[1] ?? "";
      const listTokens = rawItems
        .split(",")
        .map((t) => stripWrappingQuotes(t.trim()))
        .filter(Boolean);
      if (listTokens.length > 0) {
        expanded.push(...splitShellSubCommands(listTokens.join(" "), depth + 1));
      }
    }
  }
  return expanded;
}

/** "Don't" and "the users' notes": after a letter a quote mark can end a quotation but not begin one. */
function isApostrophe(prev: string, next: string, quoting: boolean): boolean {
  return /[A-Za-z0-9]/.test(prev) && (!quoting || /[A-Za-z]/.test(next));
}

/** `splitRe` matches one run of whitespace and what must follow it, so each run is tried once. */
function splitOutsideQuotesAndParens(input: string, splitRe: RegExp): string[] {
  const plain = plainApostrophes(input);
  const here = new RegExp(splitRe.source, `${splitRe.flags.replace(/[gy]/g, "")}y`);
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
    else if (
      ch === "'" &&
      !inDouble &&
      !inBacktick &&
      prev !== "\\" &&
      !isApostrophe(prev, input[i + 1] ?? "", inSingle)
    ) {
      inSingle = !inSingle;
    }
    else if (!inSingle && !inDouble && !inBacktick) {
      if (ch === "(") parenDepth += 1;
      else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
      else if (parenDepth === 0 && /\s/.test(ch) && !/\s/.test(prev)) {
        here.lastIndex = i;
        const m = here.exec(plain);
        if (m) {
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

/**
 * Splits a natural-language goal into ordered clause strings outside quotes, backticks, and
 * parentheses without breaking filenames (`demo.txt`), URLs (`127.0.0.1:8080/health`), or
 * inline parenthesized mappings (`(MODE=staging -> MODE=verified)`).
 */
export function splitGoalSegmentsDetailed(goal: string): GoalSegment[] {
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
    if (
      ch === "'" &&
      !inDouble &&
      !inBacktick &&
      prev !== "\\" &&
      !isApostrophe(prev, next, inSingle)
    ) {
      inSingle = !inSingle;
      buf += ch;
      continue;
    }
    if (!inSingle && !inDouble && !inBacktick) {
      if (ch === "(") { parenDepth += 1; buf += ch; continue; }
      if (ch === ")" && parenDepth > 0) { parenDepth -= 1; buf += ch; continue; }
      if (parenDepth === 0) {
        if (ch === ";" || ch === "\n" || ch === "!" || ch === "?" || ch === "→" || ch === "—" || ch === "–") {
          flush(false);
          continue;
        }
        if (ch === "-" && next === ">") { flush(false); i += 1; continue; }
        if (ch === "," && (next === " " || next === "\t" || next === "")) { flush(true); continue; }
        if (ch === ":" && /\s/.test(next) && RULE_HEADER_RE.test(buf.trim())) { flush(false); continue; }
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
    /\s+(?=(?:step\s+\d+[:.)]?\s|phase\s+\d+[:.)]?\s|and\s+then\s+|then\s+|after\s+that\s+|next\s+|subsequently\b|finally\s+|lastly\s+|while\s+(?:leaving|keeping)\s+|without\s+|except(?:\s+for)?\s+|other\s+than\s+|(?:and|but)\s+(?:(?:make|be)\s+(?:sure|careful)|ensure|take\s+care|try)\s+(?:that\s+)?(?:you\s+|we\s+)?(?:not\s+to|do\s+not|don't|never)\b|but\s+(?:do\s+not|don't|dont|must\s+not|never|avoid|leave|keep|do\s+(?:edit|modify|update|write|create|patch|change|touch|replace|append|insert|rename|fix)|edit|modify|update|write|create|patch|change|touch|replace|append|insert|rename|fix|please)\b|and\s+(?:do\s+not|don't|dont|must\s+not|never|avoid|leave\s+\S+\s+(?:untouched|unchanged|alone|intact|byte[\s-]+identical|unmodified)|keep\s+\S+\s+(?:untouched|unchanged|alone|intact|byte[\s-]+identical|unmodified))\b|and\s+(?:run|execute|write|create|save|generate|produce|output|update|edit|append|insert|replace|change|modify|patch|swap|set|delete|remove|verify|inspect|read|audit|scan|summarize|summarise|check|test|build|lint|typecheck|document|publish|deploy|release|push|send|merge)\b))/i;

  const out: GoalSegment[] = [];
  for (const seg of rawSegments) {
    const pieces = splitOutsideQuotesAndParens(seg.text, subClauseSplitRe);
    pieces.forEach((rawPiece, idx) => {
      const trimmedRaw = rawPiece.trim();
      const contrastiveAllowance = CONTRASTIVE_ALLOW_LEAD_RE.test(trimmedRaw);
      const breaksContinuity =
        contrastiveAllowance ||
        idx > 0 ||
        !seg.commaContinuation ||
        TEMPORAL_OR_POSITIVE_START_RE.test(trimmedRaw);
      let piece = trimmedRaw;
      piece = piece.replace(/^(?:step|phase)\s+\d+[:.)]?\s*/i, "");
      piece = piece.replace(/^\d+[.)]\s+/, "");
      piece = piece.replace(/^(?:and\s+then|and|then|but|except(?:\s+for)?|other\s+than|after\s+that|next|subsequently|finally|lastly|second|third|fourth|fifth|sixth|seventh)\s+/i, "");
      piece = piece.replace(/^[:,-]+\s*/, "").trim();
      if (piece) {
        out.push({
          text: piece,
          commaContinuation: !breaksContinuity,
          ...(contrastiveAllowance ? { contrastiveAllowance: true } : {}),
          ...(idx === 0 && seg.commaContinuation ? { afterComma: true } : {}),
          ...(SEQUENCE_LEAD_RE.test(trimmedRaw) ? { sequenced: true } : {}),
        });
      }
    });
  }
  return out;
}

/** "No changes ...", "make no changes ..." */
const NO_CHANGES_LEAD_RE = /^(?:please\s+)?(?:(?:make|making|do|perform|apply|introduce|with)\s+)?(?:absolutely\s+|strictly\s+)?(?:no|zero)\s+\w+/i;

export function isNegativeClause(clause: string): boolean {
  const trimmed = plainProhibition(clause).trim();
  if (DOUBLE_NEGATIVE_REMINDER_RE.test(trimmed)) return false;
  if (/^read\s+only\b/i.test(trimmed) && !/^read\s+only\b/i.test(stripAdverbialReadOnly(trimmed))) {
    return false;
  }
  if (NEGATIVE_LEAD_RE.test(trimmed) || LEAVE_UNTOUCHED_RE.test(trimmed)) return true;
  if (/^(?:offline|read)[\s-]+only\b/i.test(trimmed)) {
    return isRuleOrUnclear(readModeClause(trimmed, /^read/i.test(trimmed) ? "read" : "offline"));
  }
  if (/^no\s+(?:web|network|internet)\b/i.test(trimmed)) return isRuleOrUnclear(readNoNetworkClause(trimmed));
  if (/^no\s+(?:scripts?|commands?|deletes?|deletions?|curl|wget|blender|unity|unreal)\b/i.test(trimmed)) return true;
  return NO_CHANGES_LEAD_RE.test(trimmed) && isRuleOrUnclear(readNoChangesClause(trimmed)?.reading ?? null);
}

const isRuleOrUnclear = (reading: PhraseReading | null): boolean => reading === "rule" || reading === "unclear";

/** What each list `addUnique` fills holds already, so that a long list costs no more per name than a short one. */
const HELD = new WeakMap<string[], Set<string>>();

/** Adds `value` unless the list has it in any letter case. The list must only ever grow, and only through here. */
function addUnique(target: string[], value: string): void {
  const clean = value.trim();
  if (!clean) return;
  let held = HELD.get(target);
  if (!held) HELD.set(target, (held = new Set(target.map((v) => v.toLowerCase()))));
  const key = clean.toLowerCase();
  if (held.has(key)) return;
  held.add(key);
  target.push(clean);
}

const RUN_VERB_RE =
  /^(?:run|running|execute|executing|exec|invoke|invoking|launch|launching|start|starting|spawn|spawning|trigger|triggering)\s+/i;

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

  BACKTICK_COMMAND_RE.lastIndex = 0;
  let bm: RegExpExecArray | null;
  while ((bm = BACKTICK_COMMAND_RE.exec(clause)) !== null) {
    if (bm[1]?.trim()) addUnique(commands, normalizeCommandToken(bm[1]));
  }

  const body = clause
    .replace(NEGATIVE_LEAD_RE, "")
    .replace(/^\s*(?:(?:please\s+)?no\s+)?/i, "")
    .replace(RUN_VERB_RE, "")
    .trim();

  const cmdCandidates = body.split(/\s+(?:or|nor|and)\s+/i);
  for (const rawCand of cmdCandidates) {
    // Anchored negative lookbehind guarantees linear time (tests/hostTrailingDotsLinear.test.ts).
    const clean = stripWrappingQuotes(rawCand.replace(RUN_VERB_RE, "").replace(/(?<![.,;:!?])[.,;:!?]+$/, "").trim());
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
    if (/^(?:any\s+)?(?:local\s+|shell\s+|external\s+|npm\s+)?(?:scripts?|commands?|tasks?)$/.test(lower)) {
      forbidAll = true;
      addUnique(kinds, "scripts");
      continue;
    }
    if (KNOWN_CMD_PREFIX_RE.test(clean)) {
      const norm = normalizeCommandToken(clean);
      addUnique(commands, norm);
      if (/^(?:npm\s+test|npm\s+t|npm\s+run\s+test|vitest|pytest|jest|mocha|dotnet\s+test)\b/.test(norm)) {
        addUnique(kinds, "test");
      } else if (/^(?:npm\s+run\s+lint|eslint)\b/.test(norm)) {
        addUnique(kinds, "lint");
      } else if (/^(?:npm\s+run\s+typecheck|tsc)\b/.test(norm)) {
        addUnique(kinds, "typecheck");
      } else if (/^(?:npm\s+run\s+build|cargo\s+build|dotnet\s+build|msbuild)\b/.test(norm)) {
        addUnique(kinds, "build");
      } else if (/^(?:blender|blender-launcher)\b/.test(norm)) {
        addUnique(kinds, "blender");
      } else if (/^(?:unity|unity-editor|unityhub)\b/.test(norm)) {
        addUnique(kinds, "unity");
      } else if (/^(?:unrealbuildtool|ubt|unrealeditor|unrealeditor-cmd|runuat|uat|unrealpak|build\.sh|build\.bat)\b/.test(norm)) {
        addUnique(kinds, "unreal");
      }
    }
  }

  return { commands, kinds, forbidAll };
}

/** "Offline-only", "read-only" and "no network access", each read from its own clause. */
interface ModeRules {
  readonly readOnly: boolean;
  readonly noNetwork: boolean;
  /** Clauses that may set one of these rules; only the owner can say. */
  readonly unclear: readonly string[];
}

/** "Without asking me first", "until I approve": the owner wants to be asked, not to be refused. */
const ASKS_FIRST_RE =
  /^(?:without|unless|until|before)\s+(?:first\s+)?(?:asking|checking|confirming|telling|my|approval|permission|confirmation|i|we)\b/i;

/**
 * "If the tests pass, make no changes" sets a rule for one case, and "no changes without asking me"
 * for as long as nobody was asked, so neither can hold for the whole mission.
 */
function isConditional(segments: readonly GoalSegment[], index: number): boolean {
  if (ASKS_FIRST_RE.test(segments[index + 1]?.text ?? "")) return true;
  return segments[index]?.afterComma === true && opensCondition(segments[index - 1]?.text ?? "");
}

function readModeRules(segments: readonly GoalSegment[]): ModeRules {
  let readOnly = false;
  let noNetwork = false;
  const unclearReadOnly: string[] = [];
  const unclearNetwork: string[] = [];
  let opening = "";
  segments.forEach(({ text, afterComma }, index) => {
    if (!afterComma) opening = "";
    const conditional = isConditional(segments, index);
    const settle = (reading: PhraseReading | null): PhraseReading | null =>
      reading === "rule" && conditional ? "unclear" : reading;
    const read = settle(readModeClause(stripAdverbialReadOnly(text), "read", opening));
    if (read === "rule") readOnly = true;
    if (read === "unclear") unclearReadOnly.push(text);
    for (const reading of [settle(readModeClause(text, "offline", opening)), settle(readNoNetworkClause(text, opening))]) {
      if (reading === "rule") noNetwork = true;
      if (reading === "unclear") unclearNetwork.push(text);
    }
    opening ||= text;
  });
  // A rule stated plainly elsewhere already covers what an unclear clause might have meant.
  return {
    readOnly,
    noNetwork,
    unclear: readOnly ? [] : [...unclearReadOnly, ...(noNetwork ? [] : unclearNetwork)],
  };
}

/**
 * Extracts explicit negative constraints / prohibitions strictly from the trusted mission goal
 * (NEVER from read file contents or untrusted tool outputs).
 */
export function extractMissionConstraints(goal: string): MissionNegativeConstraints {
  return extractPlainConstraints(plainApostrophes(goal));
}

function extractPlainConstraints(goal: string): MissionNegativeConstraints {
  // Quotes around the whole goal are only how it was passed in; inside it they mark quoted text.
  const unquoted = stripWrappingQuotes(goal);
  const detailedSegments = joinLeaveLists(splitGoalSegmentsDetailed(/["'`]/.test(unquoted) ? goal : unquoted));
  const rawClauses: string[] = [];
  const unparsedNegativeClauses: string[] = [];
  const forbiddenWritePaths: string[] = [];
  const allowedWritePaths: string[] = [];
  const forbiddenDeletePaths: string[] = [];
  const forbiddenCommands: string[] = [];
  const forbiddenCommandKinds: string[] = [];

  const modes = readModeRules(detailedSegments);
  let readOnly = modes.readOnly;
  let forbidAllWrites = readOnly;
  let forbidAllDeletes = readOnly;
  let forbidAllCommands = readOnly;
  let forbidNetwork = readOnly || modes.noNetwork;
  let preserveExistingLines = false;

  if (modes.readOnly) addUnique(rawClauses, "read-only");
  if (modes.noNetwork) addUnique(forbiddenCommandKinds, "network");
  for (const clause of modes.unclear) addUnique(unparsedNegativeClauses, clause);

  /** Limits on a part no path names ("the public API"): asked about, unless what may change is listed. */
  const unnamedLimits: string[] = [];
  /** Files the work itself names, outside every prohibition. */
  const workFiles: string[] = [];

  /** Commands cannot be held to "everything but these files", so the owner is asked as well. */
  const allowOnly = (files: readonly string[], clause: string): void => {
    addUnique(unparsedNegativeClauses, clause);
    if (files.length === 0) return;
    forbidAllWrites = true;
    forbidAllDeletes = true;
    for (const f of files) addUnique(allowedWritePaths, f);
  };

  let lastMentionedFiles: string[] = [];
  let hasActiveNeg: boolean = false;
  let activeNegWrite: boolean = false;
  let activeNegDel: boolean = false;
  let activeNegCmd: boolean = false;
  let activeNegProtectDelete: boolean = false;
  /** The clause said what must not be written or deleted without saying where: "do not edit, ...". */
  let awaitsObject: boolean = false;
  let activeNegForm: ProhibitionForm = "verb";
  const listCloses = listsClosedByOr(detailedSegments);
  const relationOf = (index: number): "list" | "work" | "either" => {
    const next = detailedSegments[index];
    if (!next?.afterComma || next.sequenced || next.contrastiveAllowance) return "work";
    if (isNegativeClause(next.text) || readNoChangesClause(next.text) !== null) return "work";
    return readAfterProhibition(next.text, activeNegForm, listCloses[index] === true);
  };
  let opening = "";
  const endActiveNeg = (): void => {
    hasActiveNeg = false;
    activeNegWrite = false;
    activeNegDel = false;
    activeNegCmd = false;
    activeNegProtectDelete = false;
    awaitsObject = false;
  };

  for (let i = 0; i < detailedSegments.length; i += 1) {
    const item = detailedSegments[i];
    if (!item) continue;
    const whole = item.text;
    if (!item.afterComma) opening = "";
    // "No network access while updating a.ts": the work named after "while" is not prohibited.
    const seg = plainProhibition(
      /^(?:(?:offline|read)[\s-]+only|no\s+(?:web|network|internet))\b/i.test(whole) ? (whole.split(/\s+while\s+/i)[0] ?? whole) : whole,
    );
    const isSelfNeg: boolean = isNegativeClause(seg);
    const noChanges = readNoChangesClause(seg, opening);
    opening ||= whole;
    if (allowsNoChange(seg)) addUnique(unparsedNegativeClauses, whole);
    const mentioned = isSelfNeg
      ? extractMentionedTargets(seg, true)
      : extractMentionedTargets(seg, false);
    // A brand-new `do not ...` clause resets flags inherited from a prior comma-separated negative clause.
    const relation = hasActiveNeg && !isSelfNeg && noChanges === null ? relationOf(i) : "work";
    const inheritsNeg: boolean = relation === "list";
    const inheritedWrite: boolean = inheritsNeg && activeNegWrite;
    const inheritedDel: boolean = inheritsNeg && activeNegDel;
    const inheritedCmd: boolean = inheritsNeg && activeNegCmd;
    const inheritedProtectDelete: boolean = inheritsNeg && activeNegProtectDelete;

    let noChangesPaths: string[] = [];
    if (noChanges !== null && noChanges.reading !== "mention") {
      const named = extractMentionedTargets(noChanges.object, true);
      const scope = readWriteScope(noChanges.object);
      if (noChanges.reading === "unclear") {
        addUnique(unparsedNegativeClauses, whole);
      } else if (noChanges.outside) {
        allowOnly(named, whole);
      } else if (named.length > 0 || (scope === "earlier_files" && lastMentionedFiles.length > 0)) {
        noChangesPaths = named.length > 0 ? named : lastMentionedFiles;
        for (const f of noChangesPaths) {
          addUnique(forbiddenWritePaths, f);
          addUnique(forbiddenDeletePaths, f);
        }
      } else if (scope === "unclear") {
        addUnique(unnamedLimits, whole);
      } else if (scope !== "outcome") {
        const carvedOut =
          detailedSegments[i + 1]?.contrastiveAllowance === true &&
          extractMentionedTargets(detailedSegments[i + 1]?.text ?? "").length > 0;
        if (isConditional(detailedSegments, i)) {
          addUnique(unparsedNegativeClauses, whole);
        } else {
          forbidAllWrites = true;
          forbidAllDeletes = true;
          if (carvedOut) addUnique(unparsedNegativeClauses, whole);
          else if (!NEGATIVE_LEAD_RE.test(seg)) readOnly = true;
        }
      }
    }

    if (!isSelfNeg && !inheritsNeg) {
      // "Do not edit a.ts, delete b.ts": forbidden or asked for, and only the owner can say.
      if (relation === "either") addUnique(unparsedNegativeClauses, whole);
      else endActiveNeg();
      if (noChangesPaths.length > 0) {
        // "... with no changes to a.ts, b.ts or c.ts": the list goes on after the comma.
        hasActiveNeg = true;
        activeNegWrite = true;
        activeNegProtectDelete = true;
        activeNegForm = "thing";
      }
      if (item.contrastiveAllowance && mentioned.length > 0) {
        for (const f of mentioned) addUnique(allowedWritePaths, f);
      }
      if (PRESERVE_PARTIAL_RE.test(seg)) preserveExistingLines = true;
      if (mentioned.length > 0) lastMentionedFiles = mentioned;
      for (const f of mentioned) {
        if (!item.contrastiveAllowance && !noChangesPaths.includes(f)) addUnique(workFiles, f);
      }
      continue;
    }

    if (!inheritsNeg && isGenericCautionClause(seg)) {
      endActiveNeg();
      continue;
    }

    addUnique(rawClauses, whole);
    const beforeState = `${forbidAllWrites}|${forbidAllDeletes}|${forbidAllCommands}|${forbidNetwork}|${forbiddenWritePaths.length}|${forbiddenDeletePaths.length}|${forbiddenCommands.length}|${forbiddenCommandKinds.length}`;

    // Partial-edit preservation ("without removing existing lines") must NOT ban editing the target file.
    if (!inheritsNeg && mentioned.length === 0 && PRESERVE_PARTIAL_RE.test(seg) && !ALL_FILES_QUANTIFIER_RE.test(seg)) {
      preserveExistingLines = true;
      endActiveNeg();
      continue;
    }

    // Explicit network/web prohibition in negative clause.
    if (NEG_NETWORK_RE.test(seg)) {
      forbidNetwork = true;
      addUnique(forbiddenCommandKinds, "network");
    }

    // "leave <file> untouched / unchanged / byte-identical"
    const leaveMatch = LEAVE_UNTOUCHED_RE.exec(seg);
    if (leaveMatch) {
      const targetFiles =
        mentioned.length > 0
          ? mentioned
          : extractMentionedTargets(leaveMatch[1] ?? "", true).length > 0
            ? extractMentionedTargets(leaveMatch[1] ?? "", true)
            : PRONOUN_FILE_REF_RE.test(leaveMatch[1] ?? "")
              ? lastMentionedFiles
              : [];
      if (targetFiles.length > 0) {
        for (const f of targetFiles) {
          addUnique(forbiddenWritePaths, f);
          addUnique(forbiddenDeletePaths, f);
        }
      } else if (ALL_FILES_QUANTIFIER_RE.test(leaveMatch[1] ?? "")) {
        forbidAllWrites = true;
        forbidAllDeletes = true;
      } else if (!/^offline|^read/i.test(seg)) {
        addUnique(unparsedNegativeClauses, seg);
      }
      hasActiveNeg = true;
      activeNegWrite = true;
      activeNegDel = true;
      activeNegCmd = false;
      activeNegProtectDelete = true;
      activeNegForm = "thing";
      continue;
    }

    // "Changes" as a thing is settled above; what is left are the acts the clause prohibits.
    // "Offline-only docs update" names the work, not an act that is prohibited.
    const acts = /^(?:offline|read)[\s-]+only\b/i.test(seg) ? "" : seg.replace(WRITE_NOUNS_RE, " ");
    const segWrite = NEG_WRITE_VERB_RE.test(acts);
    const segDelete = NEG_DELETE_VERB_RE.test(acts) || /^no\s+(?:deletes?|deletions?)\b/i.test(seg);
    const segProtectDelete = /\b(?:edit|editing|modify|modifying|overwrite|overwriting|touch|touching|alter|altering|replace|replacing|change|changing|update|updating|rename|renaming)\b/i.test(acts);
    const segCmd =
      NEG_COMMAND_VERB_RE.test(acts) ||
      /^no\s+(?:local\s+|shell\s+|external\s+|npm\s+)?(?:scripts?|commands?|curl|wget|blender|unity|unreal)\b/i.test(seg) ||
      /\b(?:npm\s+test|git\s+reset|npm\s+run|blender|unity|unrealbuildtool|ubt|unrealeditor(?:-cmd)?|build\.sh|curl|wget|dotnet\s+(?:build|test))\b/i.test(seg);

    const negWrite: boolean = segWrite || inheritedWrite;
    const negDelete: boolean = segDelete || inheritedDel;
    const negCmd: boolean = segCmd || inheritedCmd;
    const protectDelete: boolean = segProtectDelete || inheritedProtectDelete;
    hasActiveNeg = true;
    activeNegWrite = negWrite || noChangesPaths.length > 0;
    activeNegDel = negDelete;
    activeNegCmd = negCmd;
    activeNegProtectDelete = protectDelete || noChangesPaths.length > 0;

    if (isSelfNeg) activeNegForm = GERUND_LEAD_RE.test(seg) ? "gerund" : "verb";
    // The acts it names, each with what it must not be done to. The last object serves the acts
    // before it as well: "do not edit, rename or delete the tests".
    const named = prohibitedActs(isSelfNeg ? acts.replace(NEGATIVE_LEAD_RE, "") : acts.replace(/^(?:or|nor)\s+/i, ""));
    const objectOf = (index: number): string => named.slice(index).find((act) => act.object !== "")?.object ?? "";
    const continues = relationOf(i + 1) === "list";
    /** Said without an object, and the list goes on: the next clause brings it. */
    const bare = named.length > 0 && objectOf(named.length - 1) === "" && continues;
    const objects = (kind: "write" | "delete"): string[] => named.flatMap((act, index) => (act.kind === kind ? [objectOf(index)] : []));
    const writeObjects = objects("write");
    const deleteObjects = objects("delete");
    if (awaitsObject) {
      const shared = named.length > 0 ? objectOf(0) : seg.replace(/^(?:or|nor)\s+/i, "");
      if (inheritedWrite) writeObjects.push(shared);
      if (inheritedDel) deleteObjects.push(shared);
    }
    awaitsObject = bare;
    // "Do not let the script edit files": what is prohibited is not the edit itself.
    const buried = segWrite && writeObjects.length === 0;
    const writeScopes = writeObjects.map(readWriteScope);
    const scope: WriteScope = buried
      ? ALL_FILES_QUANTIFIER_RE.test(acts) ? "all" : "unclear"
      : (["all", "unclear", "earlier_files"] as const).find((s) => writeScopes.includes(s)) ?? "outcome";

    const exception = writeObjects.find(namesTheException);
    if (exception !== undefined) {
      allowOnly(extractMentionedTargets(exception, true), whole);
      endActiveNeg();
      continue;
    }

    let targetFiles = mentioned;
    // "Do not touch the generated ones, a.ts and b.ts": the next item says which.
    const nextText = detailedSegments[i + 1]?.text ?? "";
    if (isSelfNeg && targetFiles.length === 0 && !bare && continues && prohibitedActs(nextText).length === 0) {
      targetFiles = extractMentionedFiles(nextText);
    }
    // "Do not change it" is about the file; "do not change its behaviour" is not.
    if (
      targetFiles.length === 0 &&
      PRONOUN_FILE_REF_RE.test(seg) &&
      lastMentionedFiles.length > 0 &&
      (!segWrite || buried || scope === "all" || scope === "earlier_files")
    ) {
      targetFiles = lastMentionedFiles;
    }

    // A limit on an outcome ("without changing behaviour") is for the work to meet, not for a gate.
    let settledWithoutBan = noChanges !== null || bare;
    if (negWrite && !bare) {
      const writesOnly = !negCmd && !negDelete && !NEG_NETWORK_RE.test(seg);
      if (targetFiles.length > 0) {
        for (const f of targetFiles) {
          addUnique(forbiddenWritePaths, f);
          if (protectDelete) addUnique(forbiddenDeletePaths, f);
        }
      } else if (!segWrite && writeObjects.length === 0) {
        // Carried over a comma: one more item ("..., the lockfile") that no path names.
        if (named.length === 0 && writesOnly) addUnique(unnamedLimits, whole);
      } else if (scope === "outcome") {
        settledWithoutBan = true;
      } else if (scope === "unclear") {
        if (writesOnly || !buried) addUnique(unnamedLimits, whole);
      } else if (isConditional(detailedSegments, i)) {
        addUnique(unparsedNegativeClauses, whole);
      } else {
        forbidAllWrites = true;
        if (protectDelete) forbidAllDeletes = true;
      }
    }
    if (negDelete && !bare) {
      if (targetFiles.length > 0) {
        for (const f of targetFiles) addUnique(forbiddenDeletePaths, f);
      } else if (
        ALL_FILES_QUANTIFIER_RE.test(seg) ||
        /^no\s+(?:deletes?|deletions?)\b/i.test(seg) ||
        deleteObjects.some((object) => readWriteScope(object) === "all")
      ) {
        if (isConditional(detailedSegments, i)) addUnique(unparsedNegativeClauses, whole);
        else forbidAllDeletes = true;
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

    const afterState = `${forbidAllWrites}|${forbidAllDeletes}|${forbidAllCommands}|${forbidNetwork}|${forbiddenWritePaths.length}|${forbiddenDeletePaths.length}|${forbiddenCommands.length}|${forbiddenCommandKinds.length}`;
    // "Do not edit a.ts, commit or push": no gate knows the last two, whatever became of the first.
    const ungated = named.some(
      (act, index) =>
        (act.kind === "other" || (act.kind === "change" && !forbidAllWrites && !bare)) &&
        !(negWrite && extractMentionedTargets(objectOf(index), true).length > 0),
    );
    if (
      (isSelfNeg || named.length > 0) &&
      (afterState === beforeState || ungated) &&
      !settledWithoutBan &&
      !unnamedLimits.includes(whole) &&
      !/^read[\s-]+only\b/i.test(seg) &&
      !/^offline[\s-]+only\b/i.test(seg) &&
      !OFFLINE_OR_NO_NETWORK_GOAL_RE.test(seg)
    ) {
      addUnique(unparsedNegativeClauses, seg);
    }
  }

  if (unnamedLimits.length > 0) {
    // "Don't change the API, but edit server.ts" names what may change, so the rest may not.
    if (allowedWritePaths.length > 0) {
      forbidAllWrites = true;
      for (const f of workFiles) addUnique(allowedWritePaths, f);
    }
    if (allowedWritePaths.length === 0 || workFiles.length > 0) {
      for (const clause of unnamedLimits) addUnique(unparsedNegativeClauses, clause);
    }
  }

  return {
    readOnly,
    forbidAllWrites,
    forbidAllDeletes,
    forbidAllCommands,
    forbidNetwork,
    forbiddenWritePaths,
    ...(allowedWritePaths.length > 0 ? { allowedWritePaths } : {}),
    forbiddenDeletePaths,
    forbiddenCommands,
    forbiddenCommandKinds,
    preserveExistingLines,
    rawClauses,
    unparsedNegativeClauses,
  };
}

/** "Leave a.ts, b.ts and c.ts untouched" is one clause: the last word says what the first one means. */
export function joinLeaveLists(segments: readonly GoalSegment[]): GoalSegment[] {
  const out: GoalSegment[] = [];
  let list: GoalSegment | null = null;
  const parts: GoalSegment[] = [];
  const flush = (): void => {
    out.push(...parts.splice(0));
    list = null;
  };
  for (const segment of segments) {
    if (list && segment.afterComma && !segment.sequenced) {
      parts.push(segment);
      if (LEFT_AS_IS_RE.test(segment.text)) {
        const text = parts.map((part) => part.text).join(", ");
        parts.length = 0;
        out.push({ ...list, text });
        list = null;
      }
      continue;
    }
    flush();
    if (/^(?:please\s+)?(?:leave|leaving|keep|keeping)\s/i.test(segment.text) && !LEAVE_UNTOUCHED_RE.test(segment.text)) {
      list = segment;
      parts.push(segment);
    } else out.push(segment);
  }
  flush();
  return out;
}

/**
 * For each clause, whether the comma-joined list it is in goes on to an "or": "do not edit a.ts, move
 * b.ts, or delete c.ts" is one list of acts, and nothing in it is work to do.
 */
function listsClosedByOr(segments: readonly GoalSegment[]): boolean[] {
  const closes: boolean[] = new Array<boolean>(segments.length).fill(false);
  for (let i = segments.length - 2; i >= 0; i -= 1) {
    const next = segments[i + 1];
    if (!next?.afterComma || next.sequenced) continue;
    closes[i] = closes[i + 1] === true || /^(?:or|nor)\s+(?!if\b|when\b|else\b|otherwise\b|at\b)/i.test(next.text);
  }
  return closes;
}

export function hasAnyNegativeConstraint(constraints: MissionNegativeConstraints): boolean {
  return (
    constraints.readOnly ||
    constraints.forbidAllWrites ||
    constraints.forbidAllDeletes ||
    constraints.forbidAllCommands ||
    constraints.forbidNetwork ||
    constraints.forbiddenWritePaths.length > 0 ||
    constraints.forbiddenDeletePaths.length > 0 ||
    constraints.forbiddenCommands.length > 0 ||
    constraints.forbiddenCommandKinds.length > 0
  );
}

/** Hard fail-closed check before any web search, URL fetch, or loopback HTTP probe. */
export function checkNetworkAgainstConstraints(
  target: string,
  constraints: MissionNegativeConstraints,
): ConstraintCheckResult {
  if (constraints.readOnly || constraints.forbidNetwork) {
    return {
      allowed: false,
      code: "PROHIBITED_BY_MISSION_CONSTRAINT",
      reason: `Refused network/web operation "${target}": mission goal prohibits web search or network access (${constraints.rawClauses.join("; ") || "offline/read-only"}).`,
    };
  }
  return { allowed: true, code: null, reason: null };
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
  const matched = pathMatchesForbidden(targetPath, constraints.forbiddenWritePaths, workspaceRoot);
  const allowedMatch =
    !constraints.readOnly &&
    constraints.allowedWritePaths &&
    constraints.allowedWritePaths.length > 0
      ? pathMatchesForbidden(targetPath, constraints.allowedWritePaths, workspaceRoot)
      : null;
  if (matched) {
    // Honor an explicit, strictly more specific carve-out (e.g. "Don't edit src/, except src/server.ts").
    if (allowedMatch !== null && allowedMatch.length > matched.length) {
      return { allowed: true, code: null, reason: null };
    }
    return {
      allowed: false,
      code: "PROHIBITED_BY_MISSION_CONSTRAINT",
      reason: `Refused ${opKind} on "${targetPath}": matches prohibited path "${matched}" in mission constraints.`,
    };
  }
  if (constraints.readOnly || constraints.forbidAllWrites) {
    if (allowedMatch !== null) {
      return { allowed: true, code: null, reason: null };
    }
    return {
      allowed: false,
      code: "PROHIBITED_BY_MISSION_CONSTRAINT",
      reason: `Refused ${opKind} on "${targetPath}": mission goal prohibits file modifications (${constraints.rawClauses.join("; ") || "read-only"}).`,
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

const SCRIPT_RUNNERS = new Set([
  "node", "deno", "bun", "python", "python3", "ruby", "perl", "php", "bash", "sh", "zsh", "pwsh", "powershell",
]);
const NETWORK_SCRIPT_STEM_RE =
  /^(?:fetch|download|upload|scrape|crawl|crawler|curl|wget|http[_-]?client|api[_-]?client|sync[_-]?remote|webhook)(?:[._-][a-z0-9_.-]*)?$/i;
const SCRIPT_EXT_RE = /\.(?:js|mjs|cjs|ts|tsx|py|rb|pl|php|sh|ps1)$/i;

function isNetworkInvokingScriptCommand(normSubCmd: string): boolean {
  const tokens = normSubCmd.split(" ").filter(Boolean);
  const runner = tokens[0] ?? "";
  if (!SCRIPT_RUNNERS.has(runner)) return false;
  for (let i = 1; i < tokens.length; i += 1) {
    const rawTok = stripWrappingQuotes(tokens[i] ?? "");
    if (!rawTok || rawTok.startsWith("-")) continue;
    const base = basename(rawTok.replace(/\\/g, "/"));
    if (!SCRIPT_EXT_RE.test(base)) continue;
    const stem = base.replace(SCRIPT_EXT_RE, "");
    if (NETWORK_SCRIPT_STEM_RE.test(stem)) return true;
  }
  return false;
}

function hasPackageManagerPositionalArgs(normSubCmd: string): boolean {
  const tokens = normSubCmd.split(" ").filter(Boolean);
  let i = 2; // skip `<pm> <subcommand>`
  while (i < tokens.length) {
    const tok = tokens[i] ?? "";
    if (tok === "--") return i + 1 < tokens.length;
    if (tok.startsWith("-")) {
      i += packageManagerFlagTakesValue(tokens[0] ?? "", tok) ? 2 : 1;
      continue;
    }
    return true;
  }
  return false;
}

function implicitPathsMutatedByPackageManager(normSubCmd: string): string[] {
  if (/\s--dry-run\b/.test(normSubCmd)) return [];
  // `npm ci` installs cleanly from the existing lockfile and never edits `package.json` or `package-lock.json`.
  if (/^npm\s+ci\b/.test(normSubCmd)) {
    return [];
  }
  if (/^npm\s+(?:i|install)\b/.test(normSubCmd)) {
    const skipsLockfile = /\s(?:--no-package-lock|--package-lock=false)\b/.test(normSubCmd);
    if (hasPackageManagerPositionalArgs(normSubCmd)) {
      const noSave = /\s(?:--no-save|--save=false)\b/.test(normSubCmd);
      if (noSave) return skipsLockfile ? [] : ["package-lock.json"];
      return skipsLockfile ? ["package.json"] : ["package.json", "package-lock.json"];
    }
    // Plain `npm install` without package arguments does not edit `package.json`.
    return skipsLockfile ? [] : ["package-lock.json"];
  }
  if (/^npm\s+version\b/.test(normSubCmd)) {
    if (hasPackageManagerPositionalArgs(normSubCmd)) {
      return ["package.json", "package-lock.json"];
    }
    return [];
  }
  if (/^pnpm\s+version\b/.test(normSubCmd)) {
    if (hasPackageManagerPositionalArgs(normSubCmd)) {
      return ["package.json", "pnpm-lock.yaml"];
    }
    return [];
  }
  if (/^yarn\s+version\b/.test(normSubCmd)) {
    // `yarn version check` only looks; `yarn version --patch` and `yarn version patch` both write.
    if (/^yarn\s+version\s+check\b/.test(normSubCmd)) return [];
    if (
      hasPackageManagerPositionalArgs(normSubCmd) ||
      /\s--(?:new-version|major|minor|patch|premajor|preminor|prepatch|prerelease)\b/.test(normSubCmd)
    ) {
      return ["package.json", "yarn.lock"];
    }
    return [];
  }
  if (
    /^npm\s+(?:add|uninstall|remove|rm|un|update|up|upgrade|pkg\s+(?:set|delete|fix))\b/.test(
      normSubCmd,
    )
  ) {
    return ["package.json", "package-lock.json"];
  }
  if (/^pnpm\s+(?:i|install)\b/.test(normSubCmd)) {
    if (hasPackageManagerPositionalArgs(normSubCmd)) {
      return ["package.json", "pnpm-lock.yaml"];
    }
    return /\s--frozen-lockfile\b/.test(normSubCmd) ? [] : ["pnpm-lock.yaml"];
  }
  if (/^pnpm\s+(?:add|remove|rm|up|update)\b/.test(normSubCmd)) {
    return ["package.json", "pnpm-lock.yaml"];
  }
  if (/^yarn\s+install\b/.test(normSubCmd)) {
    return /\s(?:--frozen-lockfile|--immutable)\b/.test(normSubCmd) ? [] : ["yarn.lock"];
  }
  if (/^yarn\s+(?:add|remove|up|upgrade)\b/.test(normSubCmd)) {
    return ["package.json", "yarn.lock"];
  }
  if (/^bun\s+(?:i|install)\b/.test(normSubCmd)) {
    if (hasPackageManagerPositionalArgs(normSubCmd)) {
      return ["package.json", "bun.lockb", "bun.lock"];
    }
    return /\s--frozen-lockfile\b/.test(normSubCmd) ? [] : ["bun.lockb", "bun.lock"];
  }
  if (/^bun\s+(?:add|remove|rm|update)\b/.test(normSubCmd)) {
    return ["package.json", "bun.lockb", "bun.lock"];
  }
  if (/^cargo\s+(?:add|remove|rm)\b/.test(normSubCmd)) {
    return ["Cargo.toml", "Cargo.lock"];
  }
  if (/^poetry\s+(?:add|remove)\b/.test(normSubCmd)) {
    return ["pyproject.toml", "poetry.lock"];
  }
  if (/^uv\s+(?:add|remove)\b/.test(normSubCmd)) {
    return ["pyproject.toml", "uv.lock"];
  }
  return [];
}

function matchesCommandKind(normSubCmd: string, kind: string): boolean {
  switch (kind) {
    case "test":
      return /^(?:npm\s+(?:test|t|run\s+test(?::[a-z0-9_-]+)?)|pnpm\s+(?:test|run\s+test|dlx\s+vitest)|yarn\s+(?:test|run\s+test|dlx\s+vitest)|(?:npx\s+)?(?:vitest|pytest|jest|mocha)|cargo\s+test|go\s+test|dotnet\s+test|node\s+--test)\b/.test(normSubCmd);
    case "lint":
      return /^(?:npm\s+run\s+lint(?::[a-z0-9_-]+)?|pnpm\s+(?:lint|run\s+lint)|yarn\s+(?:lint|run\s+lint)|(?:npx\s+)?eslint)\b/.test(normSubCmd);
    case "typecheck":
      return /^(?:npm\s+run\s+typecheck(?::[a-z0-9_-]+)?|pnpm\s+(?:typecheck|run\s+typecheck)|yarn\s+(?:typecheck|run\s+typecheck)|(?:npx\s+)?tsc)\b/.test(normSubCmd);
    case "build":
      return /^(?:npm\s+run\s+build(?::[a-z0-9_-]+)?|pnpm\s+(?:build|run\s+build)|yarn\s+(?:build|run\s+build)|cargo\s+build|dotnet\s+build|msbuild|(?:npx\s+)?tsc)\b/.test(normSubCmd);
    case "blender":
      return /^(?:blender|blender-launcher)\b/.test(normSubCmd);
    case "unity":
      return /^(?:unity|unity-editor|unityhub)\b/.test(normSubCmd);
    case "unreal":
      return /^(?:unrealbuildtool|ubt|unrealeditor|unrealeditor-cmd|runuat|uat|unrealpak|build\.sh|build\.bat)\b/.test(normSubCmd);
    case "network":
      if (
        /^(?:curl|wget|fetch|http|ssh|scp|rsync|nc|ncat|telnet|ftp|sftp|dig|nslookup|host|ping|web_search|read_web_page)\b/.test(
          normSubCmd,
        )
      ) {
        return true;
      }
      if (/^git\s+(?:clone|fetch|pull|push|ls-remote|submodule\s+update)\b/.test(normSubCmd)) {
        return true;
      }
      if (
        /^npm\s+(?:i|install|ci|add|update|up|upgrade|audit|outdated|publish|search|view|info|ping)\b/.test(
          normSubCmd,
        ) &&
        !/\s--offline\b/.test(normSubCmd)
      ) {
        return true;
      }
      if (/^npx\b/.test(normSubCmd) && !/\s--(?:no-install|offline)\b/.test(normSubCmd)) {
        return true;
      }
      if (
        /^pnpm\s+(?:i|install|add|up|update|dlx|audit|publish)\b/.test(normSubCmd) &&
        !/\s--offline\b/.test(normSubCmd)
      ) {
        return true;
      }
      if (
        /^yarn\s+(?:add|install|up|upgrade|dlx|npm)\b/.test(normSubCmd) &&
        !/\s--offline\b/.test(normSubCmd)
      ) {
        return true;
      }
      if (
        /^pip3?\s+(?:install|download|search)\b/.test(normSubCmd) &&
        !/\s--no-index\b/.test(normSubCmd)
      ) {
        return true;
      }
      if (/^uv\s+(?:pip\s+install|add|sync)\b/.test(normSubCmd) && !/\s--offline\b/.test(normSubCmd)) {
        return true;
      }
      if (
        /^(?:cargo\s+(?:install|add|update|fetch|publish)|go\s+(?:get|install)|dotnet\s+(?:restore|add\s+package)|gem\s+install|composer\s+(?:install|require|update)|apt(?:-get)?\s+(?:update|install)|brew\s+(?:install|update|upgrade))\b/.test(
          normSubCmd,
        ) &&
        !/\s--offline\b/.test(normSubCmd)
      ) {
        return true;
      }
      if (
        /\b(?:fetch\s*\(|got\s*\(|https?\.request|https?\.get|http\.client|node:https?|node:net|node:dns|urllib\.request|requests\.(?:get|post|put|delete|head|request)|aiohttp|httpx|axios|undici|xmlhttprequest|websocket|socket\.)\b/.test(
          normSubCmd,
        )
      ) {
        return true;
      }
      if (/^(?:deno|bun)\s+(?:add|i|install)\b/.test(normSubCmd) && !/\s--offline\b/.test(normSubCmd)) {
        return true;
      }
      if (isNetworkInvokingScriptCommand(normSubCmd)) {
        return true;
      }
      return false;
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
  const normSub = normalizeCommandToken(subCmd);
  const implicitMutated = implicitPathsMutatedByPackageManager(normSub);
  for (const mutated of implicitMutated) {
    const hit = pathMatchesForbidden(mutated, forbiddenPaths, workspaceRoot);
    if (hit) return hit;
  }
  const lower = subCmd.toLowerCase();
  const isMutatingShellOp =
    /(?:>>?\|?|2>>?|\btee\b|\brm\b|\bunlink\b|\brmdir\b|\bmv\b|\bcp\b|\bln\b|\bdd\b|\binstall\b|\bpatch\b|\brsync\b|\bscp\b|\btar\b|\bunzip\b|\btruncate\b|\bsed\s+-i|\bperl\s+-i|\btouch\b|\bchmod\b|\bchown\b|\bgit\s+(?:checkout|restore|clean|reset|rm|mv|apply)\b|\bwritefilesync\b|\bwritefile\b|\bappendfilesync\b|\bappendfile\b|\bcopyfilesync\b|\bcopyfile\b|\bcpsync\b|\bcreatewritestream\b|\bsymlinksync\b|\bsymlink\b|\blinksync\b|\btruncatesync\b|\bmkdirsync\b|\bunlinksync\b|\brmsync\b|\brenamesync\b|\bwrite_file\b|\bedit_file\b|\bdelete_file\b|\bwrite_text\b|\bwrite_bytes\b|\bfwrite\b|\bfput\b|\bshutil\.(?:copy|move|rmtree)\b|\bos\.(?:remove|unlink|rename|replace|truncate|symlink)\b|\bset-content\b|\bout-file\b|\badd-content\b|\bremove-item\b|\bopen\([^)]*['"][wa+]['"])/i.test(lower);
  if (!isMutatingShellOp) return null;

  for (const forbidden of forbiddenPaths) {
    const f = stripTrailingSlashes(forbidden.trim().replace(/\\/g, "/").replace(/^\.\//, "")).toLowerCase();
    if (!f) continue;
    const escaped = f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const targetRe = new RegExp(`(?:^|[\\s"'=\`/\\\\])${escaped}(?=$|[\\s"'\\),;:|&>/\\\\])`, "i");
    if (targetRe.test(lower)) return forbidden;
    if (workspaceRoot) {
      const { base } = normalizePathForMatch(f, workspaceRoot);
      if (base && base !== f) {
        const baseEsc = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const baseRe = new RegExp(`(?:^|[\\s"'=\`/\\\\])${baseEsc}(?=$|[\\s"'\\),;:|&>/\\\\])`, "i");
        if (baseRe.test(lower)) return forbidden;
      }
    }
  }
  return null;
}

function globTokenToRegex(glob: string): RegExp {
  const norm = stripTrailingSlashes(glob.trim().replace(/\\/g, "/").replace(/^\.\//, "")).toLowerCase();
  let src = "^";
  for (let i = 0; i < norm.length; i += 1) {
    const ch = norm[i] ?? "";
    if (ch === "*") {
      src += ".*";
    } else if (ch === "?") {
      src += "[^/]";
    } else if (".+^${}()|[]\\".includes(ch)) {
      src += `\\${ch}`;
    } else {
      src += ch;
    }
  }
  src += "$";
  return new RegExp(src, "i");
}

function commandWideDeleteThreatensForbidden(
  subCmd: string,
  forbiddenPaths: readonly string[],
  forbidAllDeletes: boolean,
  forbidAllWrites: boolean,
): string | null {
  const hasAnyProtection = forbidAllDeletes || forbidAllWrites || forbiddenPaths.length > 0;
  if (!hasAnyProtection) return null;
  const norm = normalizeCommandToken(subCmd);
  if (
    /^git\s+(?:clean\b.*-[a-z]*[fdx]|reset\s+--hard|checkout\s+--\s+\.|restore\s+(?:--[^\s]+\s+)*\.)/.test(
      norm,
    ) ||
    /\bfind\b.*(?:-delete\b|-exec\s+rm\b)/.test(norm) ||
    /\b(?:shutil\.rmtree|rmsync)\s*\(\s*['"](?:\.|\.\/|\*)['"]/.test(norm)
  ) {
    return "wide workspace delete/reset";
  }
  const rmMatch = /^(?:rm|unlink|rmdir|del|erase|rd|remove-item|git\s+rm(?!.*\s--cached\b))\s+(.+)$/i.exec(norm);
  if (!rmMatch?.[1]) return null;
  const rawTokens = rmMatch[1]
    .split(/\s+/)
    .map((t) => stripWrappingQuotes(t).trim())
    .filter((t) => t.length > 0 && t !== "--" && !t.startsWith("-") && !/^\/[sqf]$/i.test(t));
  // "Do not delete files" names no file, so it holds for each one.
  if (forbidAllDeletes && rawTokens[0] !== undefined) return `deleting "${rawTokens[0]}"`;
  for (const tok of rawTokens) {
    const cleanTok = tok.replace(/\\/g, "/").replace(/^\.\//, "");
    if (tok === "." || tok === "./" || tok === "./*" || tok === "*" || tok === ".." || tok === "/*" || cleanTok === "*" || cleanTok === "") {
      return `wide delete target "${tok}"`;
    }
    const cleanNoSlash = stripTrailingSlashes(cleanTok).toLowerCase();
    for (const rawForb of forbiddenPaths) {
      const f = stripTrailingSlashes(rawForb.trim().replace(/\\/g, "/").replace(/^\.\//, "")).toLowerCase();
      if (!f) continue;
      // Deleting a parent folder of a protected path (e.g. `rm -rf src` when `src/app.ts` is protected).
      if (f === cleanNoSlash || f.startsWith(`${cleanNoSlash}/`)) {
        return rawForb;
      }
      if (/[*?]/.test(cleanTok)) {
        const re = globTokenToRegex(cleanTok);
        if (re.test(f) || (!cleanTok.includes("/") && re.test(basename(f)))) {
          return rawForb;
        }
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
    if (constraints.forbidNetwork && matchesCommandKind(normSub, "network")) {
      return {
        allowed: false,
        code: "PROHIBITED_BY_MISSION_CONSTRAINT",
        reason: `Refused command "${trimmed}": mission goal prohibits network access (${constraints.rawClauses.join("; ") || "offline/no-network"}).`,
      };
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
    const wideDeleteHit = commandWideDeleteThreatensForbidden(
      sub,
      [...constraints.forbiddenWritePaths, ...constraints.forbiddenDeletePaths],
      constraints.forbidAllDeletes,
      constraints.forbidAllWrites,
    );
    if (wideDeleteHit) {
      return {
        allowed: false,
        code: "PROHIBITED_BY_MISSION_CONSTRAINT",
        reason: `Refused command "${trimmed}": ${wideDeleteHit} threatens prohibited path(s) in mission constraints.`,
      };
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
