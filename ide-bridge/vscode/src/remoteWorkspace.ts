import { statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { isInsideWorkspace, resolveCanonicalSync } from "./testRunner.ts";

export interface RemoteWorkspaceMapping {
  /** Remote authority, e.g. `"ssh-remote+devbox"` or `"wsl+Ubuntu"`. */
  remoteAuthority: string;
  /** Absolute POSIX root path on the remote host/distro, e.g. `"/home/dev/project"`. */
  remoteRoot: string;
  /** Canonical local host directory mapped to `remoteRoot`. */
  localRoot: string;
}

const MAX_REMOTE_URI_CHARS = 1_024;
const VSCODE_REMOTE_SCHEME_RE = /^vscode-remote:\/\//i;
const VALID_REMOTE_AUTHORITY_RE = /^(?:ssh-remote|wsl)\+[A-Za-z0-9._:@-]+$/i;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function safePercentDecode(raw: string, maxPasses = 32): string {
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
  for (const variant of [rawPath, decoded]) {
    if (variant.split("/").some((seg) => seg === "..")) {
      return null;
    }
  }
  const collapsed = decoded.replace(/\/+/g, "/");
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : collapsed;
}

function parseVscodeRemoteUri(rawUri: string): { authority: string; remotePath: string } | null {
  if (typeof rawUri !== "string") return null;
  if (rawUri.includes("\0") || hasControlChars(rawUri)) return null;
  const trimmed = rawUri.trim();
  if (!VSCODE_REMOTE_SCHEME_RE.test(trimmed) || trimmed.length > MAX_REMOTE_URI_CHARS) {
    return null;
  }
  if (trimmed.includes("?") || trimmed.includes("#") || trimmed.includes("\\")) {
    return null;
  }
  const rest = trimmed.slice("vscode-remote://".length);
  const slashIdx = rest.indexOf("/");
  if (slashIdx <= 0) return null;

  const authority = safePercentDecode(rest.slice(0, slashIdx)).trim();
  if (!VALID_REMOTE_AUTHORITY_RE.test(authority)) {
    return null;
  }
  const remotePath = normalizeRemotePosixPath(rest.slice(slashIdx));
  if (!remotePath) return null;
  return { authority, remotePath };
}

function canonicalizeLocalRoot(localRoot: string): string | null {
  const trimmed = localRoot.trim();
  if (!trimmed || trimmed.includes("\0") || hasControlChars(trimmed) || !isAbsolute(trimmed)) {
    return null;
  }
  const canon = resolveCanonicalSync(resolve(trimmed));
  if (canon.loop) return null;
  try {
    if (!statSync(canon.path).isDirectory()) return null;
  } catch {
    return null;
  }
  return canon.path;
}

/**
 * Sanitizes raw configuration input for `astraIdeBridge.remoteWorkspaceMap`.
 * Fail-closed: returns `[]` whenever unset or malformed.
 */
export function sanitizeRemoteWorkspaceMap(raw: unknown): RemoteWorkspaceMapping[] {
  if (!Array.isArray(raw)) return [];
  const out: RemoteWorkspaceMapping[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const remoteAuthority =
      typeof rec["remoteAuthority"] === "string" ? rec["remoteAuthority"].trim() : "";
    const remoteRoot = typeof rec["remoteRoot"] === "string" ? rec["remoteRoot"].trim() : "";
    const localRoot = typeof rec["localRoot"] === "string" ? rec["localRoot"].trim() : "";
    if (!remoteAuthority || !remoteRoot || !localRoot) continue;
    out.push({ remoteAuthority, remoteRoot, localRoot });
  }
  return out;
}

/**
 * Maps an opt-in VS Code Remote-SSH (`vscode-remote://ssh-remote+<host>/...`) or WSL
 * (`vscode-remote://wsl+<distro>/...`) URI to a canonical local host path strictly contained
 * inside the mapped `localRoot` (and optional `allowedWorkspaces`).
 *
 * Fail-closed: returns `undefined` if `mappings` is empty, authority is unmapped,
 * `remotePath` contains `..` / escapes `remoteRoot`, or a symlink escapes `localRoot`.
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
      const c = canonicalizeLocalRoot(root);
      if (c) allowedCanon.push(c);
    }
    if (allowedCanon.length === 0) return undefined;
  }

  for (const entry of mappings) {
    const decodedAuth = safePercentDecode(entry.remoteAuthority.trim());
    if (!VALID_REMOTE_AUTHORITY_RE.test(decodedAuth)) continue;
    if (decodedAuth.toLowerCase() !== parsed.authority.toLowerCase()) continue;

    const normRemoteRoot = normalizeRemotePosixPath(entry.remoteRoot.trim());
    if (!normRemoteRoot || normRemoteRoot === "/") continue;

    if (
      parsed.remotePath !== normRemoteRoot &&
      !parsed.remotePath.startsWith(`${normRemoteRoot}/`)
    ) {
      continue;
    }

    const canonLocalRoot = canonicalizeLocalRoot(entry.localRoot);
    if (!canonLocalRoot) continue;

    if (
      allowedCanon.length > 0 &&
      !allowedCanon.some((root) => isInsideWorkspace(canonLocalRoot, root))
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
    const canonTarget = resolveCanonicalSync(resolve(candidateLocal));
    if (canonTarget.loop) return undefined;
    if (!isInsideWorkspace(canonTarget.path, canonLocalRoot)) return undefined;
    if (
      allowedCanon.length > 0 &&
      !allowedCanon.some((root) => isInsideWorkspace(canonTarget.path, root))
    ) {
      return undefined;
    }
    return canonTarget.path;
  }

  return undefined;
}

/**
 * Reverse-maps a canonical local path back into a `vscode-remote://` URI when a matching
 * mapping (and optional preferred remote authority) is configured.
 */
export function mapLocalPathToRemoteUri(
  localPath: string,
  mappings: readonly RemoteWorkspaceMapping[],
  preferredAuthority?: string,
): string | undefined {
  if (!localPath || localPath.includes("\0") || hasControlChars(localPath)) return undefined;
  if (!Array.isArray(mappings) || mappings.length === 0) return undefined;
  const canonTarget = resolveCanonicalSync(resolve(localPath));
  if (canonTarget.loop) return undefined;

  const normalizedPref = preferredAuthority
    ? safePercentDecode(preferredAuthority.trim()).toLowerCase()
    : undefined;

  for (const entry of mappings) {
    const decodedAuth = safePercentDecode(entry.remoteAuthority.trim());
    if (!VALID_REMOTE_AUTHORITY_RE.test(decodedAuth)) continue;
    if (normalizedPref && decodedAuth.toLowerCase() !== normalizedPref) continue;
    const normRemoteRoot = normalizeRemotePosixPath(entry.remoteRoot.trim());
    if (!normRemoteRoot || normRemoteRoot === "/") continue;
    const canonLocalRoot = canonicalizeLocalRoot(entry.localRoot);
    if (!canonLocalRoot) continue;
    if (!isInsideWorkspace(canonTarget.path, canonLocalRoot)) continue;

    const rel = relative(canonLocalRoot, canonTarget.path).replace(/\\/g, "/");
    if (rel.startsWith("..") || isAbsolute(rel)) continue;
    const remotePath = rel ? `${normRemoteRoot}/${rel}` : normRemoteRoot;
    return `vscode-remote://${decodedAuth}${remotePath}`;
  }
  return undefined;
}

/**
 * Resolves a VS Code `Uri` (`file:` or mapped `vscode-remote:`) to a canonical local host path.
 * Returns `undefined` for unsupported schemes or unmapped/unsafe remote URIs (fail-closed).
 */
export function resolveVscodeUriToLocalPath(
  uri: { scheme: string; fsPath: string; toString(skipEncoding?: boolean): string },
  mappings: readonly RemoteWorkspaceMapping[],
): string | undefined {
  if (uri.scheme === "file") {
    return uri.fsPath;
  }
  if (uri.scheme === "vscode-remote") {
    return mapRemoteWorkspaceUri(uri.toString(true), mappings);
  }
  return undefined;
}
