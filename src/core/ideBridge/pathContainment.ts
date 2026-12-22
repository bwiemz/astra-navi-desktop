import { lstatSync, readlinkSync, statSync } from "node:fs";
import { lstat, readlink, stat } from "node:fs/promises";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_DIAGNOSTIC_URI_CHARS } from "./constants.ts";
import type { CanonicalPath, RemoteWorkspaceMapping } from "./types.ts";

// ---------- Canonical Path Containment (top-down symlink + dangling + loop safe) ----------

export function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function safePercentDecode(raw: string, maxPasses = 64): string {
  let cur = raw;
  for (let pass = 0; pass < maxPasses; pass += 1) {
    const next = cur.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq.replace(/%[0-9A-Fa-f]{2}/g, (one) => {
          try {
            return decodeURIComponent(one);
          } catch {
            return one;
          }
        });
      }
    });
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

const FILE_URI_PREFIX_RE =
  /^file:(?:\/\/|\/|(?:~|%7e)(?:[\\/]|%2f|%5c|$)|[A-Za-z]:(?:[\\/]|~(?:[\\/]|$)))/i;

export function decodeFileUriInput(raw: string): string {
  const trimmed = raw.trim();
  let candidate = trimmed;
  if (!FILE_URI_PREFIX_RE.test(candidate)) {
    if (!/^file%3a/i.test(candidate)) return raw;
    candidate = safePercentDecode(candidate);
    if (!FILE_URI_PREFIX_RE.test(candidate)) return raw;
  }
  let decodedPath: string;
  const afterScheme = candidate.slice(5);
  if (/^\/\/(?:~|%7e)(?:[\\/]|%2f|%5c|$)/i.test(afterScheme)) {
    decodedPath = `~${afterScheme.replace(/^\/\/(?:~|%7e)/i, "")}`;
  } else if (/^(?:~|%7e)(?:[\\/]|%2f|%5c|$)/i.test(afterScheme)) {
    decodedPath = `~${afterScheme.replace(/^(?:~|%7e)/i, "")}`;
  } else {
    try {
      decodedPath = fileURLToPath(candidate);
    } catch {
      decodedPath = candidate.replace(/^file:\/\/(?:localhost)?|^file:/i, "");
    }
  }
  let decoded = safePercentDecode(decodedPath);
  const slashNorm = decoded.replace(/\\/g, "/");
  if (/^\/+~(?:\/|$)/.test(slashNorm)) {
    decoded = slashNorm.replace(/^\/+(?=~(?:\/|$))/, "");
  } else if (/^~(?:\/|$)/.test(slashNorm)) {
    decoded = slashNorm;
  } else if (process.platform !== "win32" && /^\/?[A-Za-z]:~(?:\/|$)/.test(slashNorm)) {
    decoded = slashNorm.replace(/^\/?[A-Za-z]:(?=~(?:\/|$))/, "");
  }
  return decoded;
}

/**
 * A canonical path names a real file the way the system does: `C:\Users\…` on Windows, as
 * `join`, `dirname` and the IDE give it, not `C:/Users/…`. The walk itself works on `/`.
 */
function withSystemSeparators(path: string): string {
  return sep === "\\" ? path.replace(/\//g, "\\") : path;
}

/** One look at the disk the canonical walk asks for. */
type CanonicalLook = { lstat: string } | { readlink: string };

/**
 * How a runner answers a look: an lstat with "link", "missing" (ENOENT or ENOTDIR) or "other"
 * (anything else, a failed look included); a readlink with the target, or null when it failed.
 */
type CanonicalAnswer = "link" | "missing" | "other" | string | null;

/**
 * The canonical walk, written once: it yields each lstat and readlink it needs, and a runner
 * answers it from the disk, sync (`resolveCanonicalPathSync`) or with fs.promises
 * (`resolveCanonicalPath`), so the two can never disagree.
 */
function* canonicalPathWalk(
  inputPath: string,
): Generator<CanonicalLook, CanonicalPath, CanonicalAnswer> {
  const clean = decodeFileUriInput(inputPath).replace(/\\/g, "/");
  if (!isAbsolute(clean)) return { path: clean, loop: false };
  let currentRoot = (parse(clean).root || "/").replace(/\\/g, "/");
  let currentRootPrefix = currentRoot.endsWith("/") ? currentRoot : `${currentRoot}/`;
  const buildPath = (segs: readonly string[]): string =>
    segs.length === 0 ? currentRoot : `${currentRootPrefix}${segs.join("/")}`;

  const queue = clean
    .slice(currentRoot.length)
    .split(/\/+/)
    .filter((s) => s.length > 0 && s !== ".");
  let dotDotCount = 0;
  for (const s of queue) {
    if (s === "..") dotDotCount += 1;
  }

  const resolvedSegs: string[] = [];
  let missingDepth = 0;
  let hops = 0;

  while (queue.length > 0) {
    const seg = queue.shift();
    if (seg === undefined || seg === ".") continue;
    if (seg === "..") {
      dotDotCount -= 1;
      if (missingDepth > 0) missingDepth -= 1;
      if (resolvedSegs.length > 0) resolvedSegs.pop();
      continue;
    }
    if (missingDepth > 0) {
      if (dotDotCount === 0) {
        resolvedSegs.push(seg, ...queue);
        break;
      }
      resolvedSegs.push(seg);
      missingDepth += 1;
      continue;
    }
    resolvedSegs.push(seg);
    const candidate = buildPath(resolvedSegs);
    const kind = yield { lstat: candidate };
    if (kind === "missing") {
      missingDepth = 1;
      if (dotDotCount === 0 && queue.length > 0) {
        resolvedSegs.push(...queue);
        break;
      }
      continue;
    }
    if (kind === "link") {
      hops += 1;
      if (hops > 64) return { path: withSystemSeparators(candidate), loop: true };
      const rawTarget = yield { readlink: candidate };
      if (rawTarget === null) {
        return { path: withSystemSeparators(candidate), loop: true };
      }
      let targetNorm = rawTarget.replace(/\\/g, "/");
      if (/^\/\/\?\/UNC\//i.test(targetNorm)) {
        targetNorm = `//${targetNorm.slice(8)}`;
      } else if (/^\/\/[?.]\//.test(targetNorm)) {
        targetNorm = targetNorm.slice(4);
      }
      const targetRoot = parse(targetNorm).root;
      if (targetRoot) {
        currentRoot = targetRoot.replace(/\\/g, "/");
        currentRootPrefix = currentRoot.endsWith("/") ? currentRoot : `${currentRoot}/`;
        resolvedSegs.length = 0;
        missingDepth = 0;
        const targetSegs = targetNorm
          .slice(targetRoot.length)
          .split(/\/+/)
          .filter((s) => s.length > 0 && s !== ".");
        for (const ts of targetSegs) {
          if (ts === "..") dotDotCount += 1;
        }
        queue.unshift(...targetSegs);
      } else if (targetNorm.startsWith("/")) {
        resolvedSegs.length = 0;
        missingDepth = 0;
        const targetSegs = targetNorm.split(/\/+/).filter((s) => s.length > 0 && s !== ".");
        for (const ts of targetSegs) {
          if (ts === "..") dotDotCount += 1;
        }
        queue.unshift(...targetSegs);
      } else {
        resolvedSegs.pop();
        missingDepth = 0;
        const targetSegs = targetNorm.split(/\/+/).filter((s) => s.length > 0 && s !== ".");
        for (const ts of targetSegs) {
          if (ts === "..") dotDotCount += 1;
        }
        queue.unshift(...targetSegs);
      }
    }
  }

  return { path: withSystemSeparators(buildPath(resolvedSegs)), loop: false };
}

function lstatFailureKind(err: unknown): CanonicalAnswer {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "other";
}

export function resolveCanonicalPathSync(inputPath: string): CanonicalPath {
  const walk = canonicalPathWalk(inputPath);
  let step = walk.next();
  while (!step.done) {
    const look = step.value;
    let answer: CanonicalAnswer;
    if ("readlink" in look) {
      try {
        answer = readlinkSync(look.readlink);
      } catch {
        answer = null;
      }
    } else {
      try {
        answer = lstatSync(look.lstat).isSymbolicLink() ? "link" : "other";
      } catch (err) {
        answer = lstatFailureKind(err);
      }
    }
    step = walk.next(answer);
  }
  return step.value;
}

/**
 * `resolveCanonicalPathSync` with fs.promises, for the file half of `openLocation`, which the
 * main process asks before it shows a jump and must not block on a slow folder. Exported only so
 * a test can hold the two runners to the same answers.
 */
export async function resolveCanonicalPath(inputPath: string): Promise<CanonicalPath> {
  const walk = canonicalPathWalk(inputPath);
  let step = walk.next();
  while (!step.done) {
    const look = step.value;
    let answer: CanonicalAnswer;
    if ("readlink" in look) {
      try {
        answer = await readlink(look.readlink);
      } catch {
        answer = null;
      }
    } else {
      try {
        answer = (await lstat(look.lstat)).isSymbolicLink() ? "link" : "other";
      } catch (err) {
        answer = lstatFailureKind(err);
      }
    }
    step = walk.next(answer);
  }
  return step.value;
}

export function normalizeCompare(input: string): string {
  const norm = input.replace(/\\/g, "/").replace(/(?<!\/)\/+$/, "") || "/";
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}

export function isNormalizedInside(pathNorm: string, folderNorm: string): boolean {
  return (
    pathNorm === folderNorm ||
    pathNorm.startsWith(folderNorm.endsWith("/") ? folderNorm : `${folderNorm}/`)
  );
}

export function isPathInsideWorkspace(targetPath: string, workspaceDir: string): boolean {
  if (!targetPath || !workspaceDir || targetPath.includes("\0") || workspaceDir.includes("\0")) {
    return false;
  }
  const cleanTarget = decodeFileUriInput(targetPath);
  const cleanWorkspace = decodeFileUriInput(workspaceDir);
  const wsResolved = resolve(cleanWorkspace);
  const targetResolved = resolve(wsResolved, cleanTarget);
  if (!isNormalizedInside(normalizeCompare(targetResolved), normalizeCompare(wsResolved))) {
    return false;
  }
  const wsCanon = resolveCanonicalPathSync(wsResolved);
  if (wsCanon.loop) return false;
  const rawJoined = isAbsolute(cleanTarget) ? cleanTarget : join(wsResolved, cleanTarget);
  const targetCanon = resolveCanonicalPathSync(rawJoined);
  if (targetCanon.loop) return false;
  return isNormalizedInside(normalizeCompare(targetCanon.path), normalizeCompare(wsCanon.path));
}

export function canonicalizeWorkspaceDir(workspaceDir: string): string {
  if (!workspaceDir || typeof workspaceDir !== "string" || workspaceDir.includes("\0")) {
    throw new Error("Invalid workspace path.");
  }
  const decoded = decodeFileUriInput(workspaceDir).trim();
  if (!decoded || !isAbsolute(decoded)) {
    throw new Error("Workspace path must be an absolute directory path.");
  }
  const canon = resolveCanonicalPathSync(resolve(decoded));
  if (canon.loop) {
    throw new Error("Refused workspace path with a symbolic link loop.");
  }
  let st;
  try {
    st = statSync(canon.path);
  } catch {
    throw new Error(`Workspace directory does not exist: ${canon.path}`);
  }
  if (!st.isDirectory()) {
    throw new Error(`Workspace path is not a directory: ${canon.path}`);
  }
  return canon.path;
}

/**
 * `canonicalizeWorkspaceDir` that looks each folder up on disk once: one message's folders feed
 * both the allowed list and her presence list, and a slow network folder blocks the event loop.
 * A folder that failed fails the same way again.
 */
export function canonicalizeEachOnce(): (dir: string) => string {
  const seen = new Map<string, { canon: string } | { error: unknown }>();
  return (dir) => {
    let found = seen.get(dir);
    if (!found) {
      try {
        found = { canon: canonicalizeWorkspaceDir(dir) };
      } catch (error) {
        found = { error };
      }
      seen.set(dir, found);
    }
    if ("error" in found) throw found.error;
    return found.canon;
  };
}

/**
 * The canonical folders among `dirs`, looked up with fs.promises, in order and without repeats:
 * `canonicalizeWorkspaceDir` for roots that are passed over when they fail. A blank, relative,
 * missing or looping entry, or one that is not a folder, is left out, never an error.
 */
export async function canonicalFoldersAsync(dirs: readonly unknown[]): Promise<string[]> {
  const found = await Promise.all(
    dirs.map(async (dir): Promise<string | null> => {
      if (typeof dir !== "string" || !dir.trim() || dir.includes("\0")) return null;
      const decoded = decodeFileUriInput(dir).trim();
      if (!decoded || !isAbsolute(decoded)) return null;
      const canon = await resolveCanonicalPath(resolve(decoded));
      if (canon.loop) return null;
      try {
        return (await stat(canon.path)).isDirectory() ? canon.path : null;
      } catch {
        return null;
      }
    }),
  );
  return [...new Set(found.filter((dir): dir is string => dir !== null))];
}

/** Whether canonical `path` lies inside canonical `folder`: by name alone, with no lookup. */
export function isInsideCanonical(path: string, folder: string): boolean {
  return isNormalizedInside(normalizeCompare(path), normalizeCompare(folder));
}

// ---------- Opt-In VS Code Remote-SSH / WSL Workspace URI Mapping (Fail-Closed) ----------

const VSCODE_REMOTE_SCHEME_RE = /^vscode-remote:\/\//i;
const VALID_REMOTE_AUTHORITY_RE = /^(?:ssh-remote|wsl)\+[A-Za-z0-9._:@-]+$/i;

export function isVscodeRemoteUri(raw: string): boolean {
  return typeof raw === "string" && VSCODE_REMOTE_SCHEME_RE.test(raw.trim());
}

function normalizeRemotePosixPath(rawPath: string): string | null {
  if (!rawPath || rawPath.includes("\0") || hasControlChars(rawPath) || rawPath.includes("\\")) {
    return null;
  }
  const decoded = safePercentDecode(rawPath);
  if (
    !decoded ||
    decoded.includes("\0") ||
    hasControlChars(decoded) ||
    decoded.includes("\\") ||
    !decoded.startsWith("/")
  ) {
    return null;
  }
  // Reject ANY `..` segment on both raw and decoded forms so traversal is always fail-closed.
  for (const variant of [rawPath, decoded]) {
    if (variant.split("/").some((seg) => seg === "..")) {
      return null;
    }
  }
  const collapsed = decoded.replace(/\/+/g, "/");
  return collapsed.length > 1 && collapsed.endsWith("/") ? collapsed.slice(0, -1) : collapsed;
}

function parseVscodeRemoteUri(rawUri: string): { authority: string; remotePath: string } | null {
  if (typeof rawUri !== "string") return null;
  if (rawUri.includes("\0") || hasControlChars(rawUri)) return null;
  const trimmed = rawUri.trim();
  if (!VSCODE_REMOTE_SCHEME_RE.test(trimmed) || trimmed.length > MAX_DIAGNOSTIC_URI_CHARS) {
    return null;
  }
  if (trimmed.includes("?") || trimmed.includes("#") || trimmed.includes("\\")) {
    return null;
  }
  const rest = trimmed.slice("vscode-remote://".length);
  const slashIdx = rest.indexOf("/");
  if (slashIdx <= 0) return null;
  const rawAuthority = rest.slice(0, slashIdx);
  const rawPath = rest.slice(slashIdx);

  const authority = safePercentDecode(rawAuthority).trim();
  if (!VALID_REMOTE_AUTHORITY_RE.test(authority)) {
    return null;
  }
  const remotePath = normalizeRemotePosixPath(rawPath);
  if (!remotePath) return null;
  return { authority, remotePath };
}

/**
 * Maps an opt-in VS Code Remote-SSH (`vscode-remote://ssh-remote+<host>/<remoteRoot>/...`)
 * or WSL (`vscode-remote://wsl+<distro>/<remoteRoot>/...`) URI to a canonical local path
 * strictly contained inside the mapped `localRoot` AND intersected with `allowedWorkspaces`.
 *
 * Fail-closed: returns `undefined` whenever `mappings` is empty, the authority is unmapped,
 * the path escapes `remoteRoot`, contains `..` / control chars / NUL, traverses a symlink
 * escaping `localRoot`, or falls outside `allowedWorkspaces`.
 */
export function mapRemoteWorkspaceUri(
  rawUri: string,
  mappings: readonly RemoteWorkspaceMapping[],
  allowedWorkspaces?: readonly string[],
): string | undefined {
  if (!Array.isArray(mappings) || mappings.length === 0) return undefined;
  const parsed = parseVscodeRemoteUri(rawUri);
  if (!parsed) return undefined;

  const allowedCanon: string[] = [];
  if (allowedWorkspaces && allowedWorkspaces.length > 0) {
    for (const root of allowedWorkspaces) {
      if (typeof root !== "string" || !root.trim()) continue;
      try {
        allowedCanon.push(canonicalizeWorkspaceDir(root));
      } catch {
        // ignore invalid root
      }
    }
    if (allowedCanon.length === 0) return undefined;
  }

  for (const entry of mappings) {
    if (!entry || typeof entry !== "object") continue;
    const rawAuth = typeof entry.remoteAuthority === "string" ? entry.remoteAuthority.trim() : "";
    const decodedAuth = safePercentDecode(rawAuth);
    if (!VALID_REMOTE_AUTHORITY_RE.test(decodedAuth)) continue;
    if (decodedAuth.toLowerCase() !== parsed.authority.toLowerCase()) continue;

    const normRemoteRoot =
      typeof entry.remoteRoot === "string" ? normalizeRemotePosixPath(entry.remoteRoot.trim()) : null;
    // Refuse bare `/` as remoteRoot so a mapping can never expose an entire remote filesystem.
    if (!normRemoteRoot || normRemoteRoot === "/") continue;

    if (
      parsed.remotePath !== normRemoteRoot &&
      !parsed.remotePath.startsWith(`${normRemoteRoot}/`)
    ) {
      continue;
    }

    if (typeof entry.localRoot !== "string" || !entry.localRoot.trim()) continue;
    let canonLocalRoot: string;
    try {
      canonLocalRoot = canonicalizeWorkspaceDir(entry.localRoot);
    } catch {
      continue;
    }

    if (
      allowedCanon.length > 0 &&
      !allowedCanon.some((root) => isPathInsideWorkspace(canonLocalRoot, root))
    ) {
      continue;
    }

    const relPart =
      parsed.remotePath === normRemoteRoot
        ? ""
        : parsed.remotePath.slice(normRemoteRoot.length + 1);
    const relSegs = relPart ? relPart.split("/").filter(Boolean) : [];
    if (relSegs.some((seg) => seg === "." || seg === ".." || seg.includes("\0"))) {
      return undefined;
    }

    const candidateLocal =
      relSegs.length === 0 ? canonLocalRoot : join(canonLocalRoot, ...relSegs);
    const canonTarget = resolveCanonicalPathSync(resolve(candidateLocal));
    if (canonTarget.loop) return undefined;

    if (!isPathInsideWorkspace(canonTarget.path, canonLocalRoot)) {
      return undefined;
    }
    if (
      allowedCanon.length > 0 &&
      !allowedCanon.some((root) => isPathInsideWorkspace(canonTarget.path, root))
    ) {
      return undefined;
    }
    return canonTarget.path;
  }

  return undefined;
}

/**
 * Reverse-maps a canonical local path back into its configured `vscode-remote://` URI.
 * Returns `undefined` if `localPath` does not reside inside any configured mapping's `localRoot`.
 */
export function mapLocalPathToRemoteUri(
  localPath: string,
  mappings: readonly RemoteWorkspaceMapping[],
): string | undefined {
  if (!localPath || !Array.isArray(mappings) || mappings.length === 0) return undefined;
  if (localPath.includes("\0") || hasControlChars(localPath)) return undefined;
  const canonTarget = resolveCanonicalPathSync(resolve(decodeFileUriInput(localPath)));
  if (canonTarget.loop) return undefined;

  for (const entry of mappings) {
    if (!entry || typeof entry !== "object") continue;
    const rawAuth = typeof entry.remoteAuthority === "string" ? entry.remoteAuthority.trim() : "";
    const decodedAuth = safePercentDecode(rawAuth);
    if (!VALID_REMOTE_AUTHORITY_RE.test(decodedAuth)) continue;
    const normRemoteRoot =
      typeof entry.remoteRoot === "string" ? normalizeRemotePosixPath(entry.remoteRoot.trim()) : null;
    if (!normRemoteRoot || normRemoteRoot === "/") continue;
    if (typeof entry.localRoot !== "string" || !entry.localRoot.trim()) continue;
    let canonLocalRoot: string;
    try {
      canonLocalRoot = canonicalizeWorkspaceDir(entry.localRoot);
    } catch {
      continue;
    }
    if (!isPathInsideWorkspace(canonTarget.path, canonLocalRoot)) continue;
    const rel = relative(canonLocalRoot, canonTarget.path).replace(/\\/g, "/");
    if (rel.startsWith("..") || isAbsolute(rel)) continue;
    const remotePath = rel ? `${normRemoteRoot}/${rel}` : normRemoteRoot;
    return `vscode-remote://${decodedAuth}${remotePath}`;
  }
  return undefined;
}
