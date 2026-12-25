import { basename, isAbsolute, normalize, relative, resolve } from "node:path";

/**
 * File and folder names in a mission goal (`src/core/missionPaths.ts`): how they are recognised in
 * a text, and when a path is one that a rule names.
 */

export const FILE_EXT_PATTERN =
  "md|mdx|txt|json|jsonc|json5|ts|tsx|js|jsx|mjs|cjs|yml|yaml|toml|csv|log|html|css|svg|sh|bat|ps1|cmd|py|rs|kt|kts|gradle|java|ini|env|cfg|conf|xml|sql|lock|properties|" +
  "scss|less|vue|svelte|go|rb|php|swift|lua|dart|gd|tf|proto|graphql|htm|bash|zsh|" +
  "blend|fbx|glb|gltf|obj|mtl|stl|usd|usda|usdc|abc|png|jpg|jpeg|exr|hdr|osl|" +
  "cs|unity|prefab|asset|mat|shader|hlsl|cginc|asmdef|csproj|sln|meta|uxml|uss|" +
  "uproject|uplugin|cpp|h|hpp|cc|c|usf|ush|uasset|umap";

/**
 * What a file or folder name is made of, for use inside [...]: Latin letters and digits, and the
 * letters of other languages. Without them "büro.txt" would be read as "ro.txt", another file.
 */
export const NAME_CHARS =
  "a-zA-Z0-9_.\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u167F\\u1681-\\u1FFF\\u2C00-\\u2DFF\\u3040-\\uDFFF\\uF900-\\uFDFF\\uFE70-\\uFEFE\\uFF10-\\uFFDC-";

/** Files known by their whole name. Case counts: a "license" is a thing, "LICENSE" is a file. */
const WHOLE_NAMES = "(?-i:Dockerfile|Makefile|Gemfile|Procfile|Jenkinsfile|Vagrantfile|Rakefile|Podfile|Pipfile|LICENSE|CODEOWNERS)";

export const FILE_PATH_TOKEN_SOURCE = `(?:[${NAME_CHARS}]+[/\\\\])*(?:[${NAME_CHARS}]+\\.(?:${FILE_EXT_PATTERN})|${WHOLE_NAMES})`;

const SAFE_RELATIVE_FILE_RE = new RegExp(
  `(?:^|[\\s"'\`(])(${FILE_PATH_TOKEN_SOURCE})(?=$|[\\s"'\`),;:!?]|\\.(?=$|[\\s"'\`),;:!?]))`,
  "gi",
);

export const BINARY_NON_TEXT_EXT_RE =
  /\.(?:blend|fbx|glb|png|jpe?g|exr|hdr|uasset|umap|zip|pdf|wasm|exe|dll|so|dylib|ico|webp|mp4|wav|mp3|ogg|ttf|otf|woff2?)$/i;

export const BACKTICK_COMMAND_RE = /`([^`\n]{2,240})`/g;

export const PRONOUN_FILE_REF_RE = /\b(?:it|its|that\s+file|this\s+file|the\s+file|them|those\s+files)\b/i;

const FOLDER_STOPWORDS = new Set([
  "current", "root", "parent", "working", "project", "workspace", "same", "whole", "entire",
  "other", "any", "all", "a", "an", "the", "my", "our", "this", "that", "local", "existing",
  "source", "output", "target", "new", "old", "empty", "hidden", "sub", "main", "top", "base",
  "each", "every", "some", "no", "one", "two",
]);

const DOTFILE_PATH_RE = new RegExp(`(?:^|[\\s"'\`(])\\*?((?:[${NAME_CHARS}]+/)*\\.[a-zA-Z][${NAME_CHARS}]{0,60})(?=$|[\\s"'\`),;:!?])`, "g");

const FOLDER_PATH_SOURCE = `[${NAME_CHARS}]+(?:/[${NAME_CHARS}]+)*`;

const FOLDER_SUFFIX_RE = new RegExp(
  `(?<![${NAME_CHARS}/])(${FOLDER_PATH_SOURCE})/?\\s+(?:folder|directory|dir|sub[\\s-]?folder|sub[\\s-]?directory)\\b`,
  "gi",
);

const FOLDER_PREFIX_RE = new RegExp(`\\b(?:folder|directory|dir)\\s+[\`"']?(${FOLDER_PATH_SOURCE})/?[\`"']?(?=$|[\\s"'\`),;:!?])`, "gi");

const TRAILING_SLASH_DIR_RE = new RegExp(`(?:^|[\\s"'\`(])(${FOLDER_PATH_SOURCE})/(?=$|[\\s"'\`),;:!?])`, "g");

const MULTI_SEG_PATH_RE = new RegExp(`(?:^|[\\s"'\`(])([${NAME_CHARS}]+/${FOLDER_PATH_SOURCE})(?=$|[\\s"'\`),;:!?])`, "g");

const QUOTED_SINGLE_TARGET_RE = new RegExp(`[\`"']([${NAME_CHARS}]{1,64})[\`"']`, "g");

export const KNOWN_CMD_PREFIX_RE =
  /^(?:npm|npx|pnpm|yarn|node|git|python3?|pytest|cargo|eslint|tsc|vitest|rm|sudo|curl|wget|blender|unity|unity-editor|unityhub|dotnet|msbuild|unrealbuildtool|ubt|unrealeditor|unrealeditor-cmd|runuat|uat|unrealpak|cmake|ninja|make|bash|sh|powershell|pwsh|cmd)\b|^(?:\.\/)?(?:build|generateprojectfiles|run|deploy|export)\.(?:sh|bat|ps1|cmd)\b/i;

const TRAVERSAL_PATH_RE = /(?:^|[\s"'`(])((?:\.\.[\\/])+[^\s"'`),;!?]+)/;
const ABSOLUTE_POSIX_PATH_RE =
  /(?:^|[\s"'`(])(\/(?:etc|usr|var|root|home|tmp|bin|sbin|opt|proc|sys|dev)\/[^\s"'`),;!?]+)/i;
const WINDOWS_DRIVE_PATH_RE = /(?:^|[\s"'`(])([A-Za-z]:[\\/][^\s"'`),;!?]+)/;
const UNC_PATH_RE = /(?:^|[\s"'`(])(\\\\[a-zA-Z0-9_.-]+\\[^\s"'`),;!?]+)/;

export function stripWrappingQuotes(raw: string): string {
  const s = raw.trim();
  return s.length >= 2 && /["'`]/.test(s[0] ?? "") && s.endsWith(s[0] ?? "") ? s.slice(1, -1) : s;
}

export const wordsIn = (text: string): string[] => text.split(/\s+/).filter(Boolean);
/** Line breaks and runs of blanks become one blank. */
export const onOneLine = (text: string): string => text.replace(/\s+/g, " ");

/** A path with "/" between its names and no "./" before it. */
export const withSlashes = (raw: string): string => raw.replace(/\\/g, "/").replace(/^\.\//, "");

export function sanitizeRelativeWorkspacePath(raw: string): string | null {
  const trimmed = raw.trim().replace(/^["'`]+/, "").replace(/(?<!["'`])["'`]+$/, "");
  if (!trimmed || trimmed.startsWith("/") || trimmed.startsWith("\\") || /^[a-zA-Z]:/.test(trimmed)) {
    return null;
  }
  const norm = withSlashes(normalize(trimmed));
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

export function normalizePathForMatch(rawPath: string, workspaceRoot?: string): {
  readonly rel: string;
  readonly base: string;
} {
  let normalized = withSlashes(rawPath.trim());
  if (workspaceRoot && isAbsolute(normalized)) {
    const rel = withSlashes(relative(resolve(workspaceRoot), resolve(normalized)));
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) normalized = rel;
  }
  normalized = withSlashes(normalized).toLowerCase();
  return { rel: normalized, base: basename(normalized) };
}

export function stripTrailingSlashes(raw: string): string {
  let end = raw.length;
  while (end > 0 && raw.charCodeAt(end - 1) === 47) end -= 1;
  return end === raw.length ? raw : raw.slice(0, end);
}

/** A path as it is compared: with "/", without "./" before it or a slash behind it, in lower case. */
export const plainPath = (raw: string): string => stripTrailingSlashes(withSlashes(raw.trim())).toLowerCase();

export const escapeRegExp = (raw: string): string => raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function pathMatchesForbidden(
  candidatePath: string,
  forbiddenList: readonly string[],
  workspaceRoot?: string,
): string | null {
  const { rel, base } = normalizePathForMatch(candidatePath, workspaceRoot);
  if (!rel) return null;
  for (const rawForbidden of forbiddenList) {
    const f = plainPath(rawForbidden);
    if (!f) continue;
    // ".md files" are all with that ending; ".env" is one of them.
    if (/^\.[^/]+$/.test(f) && base.endsWith(f)) return rawForbidden;
    if (rel === f || rel.endsWith(`/${f}`) || rel.startsWith(`${f}/`)) return rawForbidden;
    if (!f.includes("/") && (base === f || rel.includes(`/${f}/`))) return rawForbidden;
  }
  return null;
}

/** The paths among some names, each once, in whatever letter case it stands. */
function workspacePaths(names: Iterable<string | undefined>): string[] {
  const found = new Map<string, string>();
  for (const name of names) {
    const path = name && !/^https?:/.test(name) ? sanitizeRelativeWorkspacePath(name) : null;
    if (path && !found.has(path.toLowerCase())) found.set(path.toLowerCase(), path);
  }
  return [...found.values()];
}

/** `matchAll` copies the pattern each time, and most clauses name no path at all. */
const firstGroups = (text: string, re: RegExp): string[] => (text.search(re) < 0 ? [] : [...text.matchAll(re)].map((m) => m[1] ?? ""));

export function extractMentionedFiles(text: string): string[] {
  return workspacePaths(firstGroups(text, SAFE_RELATIVE_FILE_RE));
}

/** Files, dotfiles and folders; with `allowQuotedSingle` also a bare name in quotes, when nothing else is named. */
export function extractMentionedTargets(text: string, allowQuotedSingle = false): string[] {
  const folders = [FOLDER_SUFFIX_RE, FOLDER_PREFIX_RE].flatMap((re) => firstGroups(text, re)).filter((name) => !FOLDER_STOPWORDS.has(name.toLowerCase()));
  const named = [...firstGroups(text, DOTFILE_PATH_RE), ...folders, ...firstGroups(text, TRAILING_SLASH_DIR_RE), ...firstGroups(text, MULTI_SEG_PATH_RE)];
  const found = workspacePaths([...extractMentionedFiles(text), ...named.map(stripTrailingSlashes)]);
  if (!allowQuotedSingle || found.length > 0) return found;
  const quoted = firstGroups(text, QUOTED_SINGLE_TARGET_RE).filter((name) => !FOLDER_STOPWORDS.has(name.toLowerCase()) && !KNOWN_CMD_PREFIX_RE.test(name));
  return [...new Map(quoted.map((name) => [name.toLowerCase(), name])).values()];
}
