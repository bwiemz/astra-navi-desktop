import { constants as fsConstants, type BigIntStats } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, join, posix, relative } from "node:path";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import { isGitControlPath } from "./gitRepoSafety.ts";
import { openNoFollow } from "./noFollowOpen.ts";
import { isNetworkPath } from "./pathIdentity.ts";
import type { PolicyContext } from "./permissions.ts";
import { isInside, isPrivatePath, isSensitivePath } from "./riskRules.ts";
import { withoutSecrets } from "./secrets.ts";
import { ASTRA_WASM_PROTOCOL_VERSION } from "../shared/wasmPluginSandbox.ts";

/**
 * Host-mediated, zero-copy Read-Only Virtual File System (RO VFS) for WebAssembly plugins.
 *
 * Replaces 32 MiB shadow directory copies and Windows NTFS `chmod` gaps:
 * - Zero WASI `--dir` preopens are passed to Wasmtime for `read_workspace`-only plugins.
 * - Read-only by construction: only `host_vfs_read`, `host_vfs_list`, and `host_vfs_stat`
 *   exist — zero write, create, truncate, chmod, rename, or unlink hostcalls exist.
 * - Every hostcall validates the virtual path, rejects `..` traversal, NUL/control bytes,
 *   drive-letter/UNC/ADS escapes, walks EVERY path component with `lstat` (rejecting POSIX
 *   symlinks and Windows NTFS symlinks/junctions/reparse points), enforces `ExclusionPolicy`,
 *   `privateDirs`, `.env*`/credential/key rules, and unconditional `.git` control refusal,
 *   and opens files via `openNoFollow` (no-follow open on POSIX, inode-verified check on Windows).
 */

export const MAX_VFS_PATH_LENGTH = 1024;
export const MAX_VFS_READ_BYTES = 256 * 1024; // 256 KiB per read
export const MAX_VFS_LIST_ENTRIES = 256;
export const MAX_VFS_CALLS_PER_RUN = 128;

const HARD_BLOCKED_SEGMENTS = new Set([
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".kube",
  ".password-store",
  ".env",
  ".gitconfig",
  ".git-credentials",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".pgpass",
  ".vault-token",
  ".terraformrc",
]);

const HARD_BLOCKED_FILE_PATTERNS: readonly RegExp[] = [
  /^\.env(?:\.|$)/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)/i,
  /\.(?:pem|key|p12|pfx|kdbx|age|jks|keystore)$/i,
  /^(?:credentials|secrets?)\.(?:json|ya?ml|toml|ini|txt|env)$/i,
];

export interface WasmVfsMount {
  /** Virtual mount prefix exposed to the guest (e.g. `"/workspace"`, `"/roots/1"`). */
  guestPath: string;
  /** Canonicalized, pre-validated host directory path (`realpath`). */
  realPath: string;
  kind: string;
}

export interface WasmVfsOptions {
  /** True only when manifest declares `read_workspace` or `write_workspace`. */
  enabled: boolean;
  mounts: readonly WasmVfsMount[];
  policyContext: PolicyContext;
  exclusionPolicy?: ExclusionPolicy;
  platform: NodeJS.Platform;
  maxReadBytes?: number;
  maxListEntries?: number;
  maxCalls?: number;
}

export interface HostVfsReadFrameRequest {
  protocol?: string;
  kind: "host_vfs_read";
  id: string;
  path: string;
  offset?: number;
  maxBytes?: number;
  encoding?: "utf8" | "base64";
}

export interface HostVfsListFrameRequest {
  protocol?: string;
  kind: "host_vfs_list";
  id: string;
  path?: string;
  limit?: number;
}

export interface HostVfsStatFrameRequest {
  protocol?: string;
  kind: "host_vfs_stat";
  id: string;
  path: string;
}

export type HostVfsFrameRequest =
  | HostVfsReadFrameRequest
  | HostVfsListFrameRequest
  | HostVfsStatFrameRequest;

export interface WasmVfsDirEntry {
  name: string;
  kind: "file" | "dir";
  size?: number;
}

export interface HostVfsFrameResponse {
  protocol: typeof ASTRA_WASM_PROTOCOL_VERSION;
  kind: "host_vfs_result";
  id: string;
  ok: boolean;
  blocked?: boolean;
  path?: string;
  // read fields
  encoding?: "utf8" | "base64";
  content?: string;
  bytesRead?: number;
  truncated?: boolean;
  // list fields
  entries?: WasmVfsDirEntry[];
  // stat fields
  exists?: boolean;
  entryKind?: "file" | "dir";
  size?: number;
  mtimeMs?: number;
  readOnly?: true;
  error?: string;
}

function isInsidePrivateDir(targetPath: string, context: PolicyContext): boolean {
  return (context.privateDirs ?? []).some(
    (dir) => typeof dir === "string" && dir.trim().length > 1 && isInside(targetPath, dir),
  );
}

const ZERO_WIDTH_IGNORED_RE = /[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;
const WINDOWS_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function normalizeSegmentForPolicy(segment: string): string {
  let name = segment.normalize("NFC").replace(ZERO_WIDTH_IGNORED_RE, "");
  const colon = name.indexOf(":");
  if (colon !== -1) name = name.slice(0, colon);
  let end = name.length;
  while (end > 0 && (name[end - 1] === "." || name[end - 1] === " ")) end -= 1;
  return name.slice(0, end).trim().toLowerCase();
}

function isHardBlockedSegment(segment: string): boolean {
  const normalized = normalizeSegmentForPolicy(segment);
  if (!normalized) return false;
  if (HARD_BLOCKED_SEGMENTS.has(normalized)) return true;
  return (
    HARD_BLOCKED_FILE_PATTERNS.some((re) => re.test(segment)) ||
    HARD_BLOCKED_FILE_PATTERNS.some((re) => re.test(normalized))
  );
}

function isComponentPolicyBlocked(
  segment: string,
  relPath: string,
  hostPath: string,
  policyContext: PolicyContext,
  exclusionPolicy?: ExclusionPolicy,
): string | null {
  if (isGitControlPath(segment) || isGitControlPath(relPath)) {
    return `Access to git control path "${relPath}" is unconditionally blocked in WASM VFS.`;
  }
  if (isHardBlockedSegment(segment)) {
    return `Access to credential or secret path "${relPath}" is blocked in WASM VFS.`;
  }
  if (isNetworkPath(hostPath)) {
    return `Network or UNC path "${relPath}" is blocked in WASM VFS.`;
  }
  if (
    isPrivatePath(hostPath, policyContext) ||
    isInsidePrivateDir(hostPath, policyContext) ||
    isSensitivePath(hostPath) ||
    isSensitivePath(relPath)
  ) {
    return `Access to private or sensitive path "${relPath}" is blocked in WASM VFS.`;
  }
  if (exclusionPolicy && exclusionPolicy.isExcluded({ path: hostPath })) {
    return `Path "${relPath}" is blocked by ExclusionPolicy in WASM VFS.`;
  }
  return null;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function pathsMatchForPlatform(a: string, b: string, platform: NodeJS.Platform): boolean {
  if (platform === "win32" || platform === "darwin") {
    return a.toLowerCase() === b.toLowerCase();
  }
  return a === b;
}

interface ParsedVirtualPath {
  mount: WasmVfsMount;
  segments: string[];
  guestPath: string;
}

export class WasmPluginVfs {
  private readonly enabled: boolean;
  private readonly mounts: readonly WasmVfsMount[];
  private readonly policyContext: PolicyContext;
  private readonly exclusionPolicy?: ExclusionPolicy;
  private readonly platform: NodeJS.Platform;
  private readonly maxReadBytes: number;
  private readonly maxListEntries: number;
  private readonly maxCalls: number;
  private callCount = 0;

  constructor(options: WasmVfsOptions) {
    this.enabled = options.enabled;
    this.mounts = [...options.mounts];
    this.policyContext = options.policyContext;
    this.exclusionPolicy = options.exclusionPolicy;
    this.platform = options.platform;
    this.maxReadBytes = Math.max(
      1024,
      Math.min(MAX_VFS_READ_BYTES, Math.trunc(options.maxReadBytes ?? MAX_VFS_READ_BYTES)),
    );
    this.maxListEntries = Math.max(
      1,
      Math.min(MAX_VFS_LIST_ENTRIES, Math.trunc(options.maxListEntries ?? MAX_VFS_LIST_ENTRIES)),
    );
    this.maxCalls = Math.max(1, Math.trunc(options.maxCalls ?? MAX_VFS_CALLS_PER_RUN));
  }

  private consumeCallBudget(): string | null {
    if (this.callCount >= this.maxCalls) {
      return `WASM VFS hostcall limit reached (${this.maxCalls} calls per run).`;
    }
    this.callCount += 1;
    return null;
  }

  /**
   * Parses and validates a guest virtual path strictly against approved mounts.
   * Rejects NUL/control bytes, `..` traversal, Windows drive letters, NTFS ADS (`:`),
   * UNC/network paths, `file:` URIs, and any absolute path outside approved mounts.
   */
  private parseVirtualPath(
    rawInput: unknown,
    allowEmptyAsWorkspaceRoot: boolean,
  ): { ok: true; value: ParsedVirtualPath } | { ok: false; error: string } {
    if (rawInput === undefined || rawInput === null) {
      if (!allowEmptyAsWorkspaceRoot) {
        return { ok: false, error: "WASM VFS path is required." };
      }
      rawInput = "";
    }
    if (typeof rawInput !== "string") {
      return { ok: false, error: "WASM VFS path must be a string." };
    }
    if (rawInput.length > MAX_VFS_PATH_LENGTH) {
      return { ok: false, error: `WASM VFS path exceeds ${MAX_VFS_PATH_LENGTH} characters.` };
    }
    if (rawInput.includes("\0") || hasControlChars(rawInput)) {
      return { ok: false, error: "WASM VFS path contains illegal NUL or control characters." };
    }
    if (ZERO_WIDTH_IGNORED_RE.test(rawInput)) {
      ZERO_WIDTH_IGNORED_RE.lastIndex = 0;
      return { ok: false, error: "WASM VFS path contains forbidden invisible Unicode characters." };
    }
    ZERO_WIDTH_IGNORED_RE.lastIndex = 0;
    if (rawInput.length > 0 && rawInput !== rawInput.trim()) {
      return {
        ok: false,
        error: `Refused unsafe leading or trailing whitespace in WASM VFS path "${rawInput}".`,
      };
    }
    const trimmed = rawInput;
    if (
      isNetworkPath(trimmed) ||
      /^(?:\\\\|\/\/)/.test(trimmed) ||
      /^file:/i.test(trimmed) ||
      /^[A-Za-z]:/.test(trimmed) ||
      trimmed.includes(":")
    ) {
      return {
        ok: false,
        error: `Refused unsafe drive, UNC, URI, or alternate-stream path "${trimmed}".`,
      };
    }

    // Reject any `..` traversal, Windows trailing dot/space canonicalization alias, or reserved
    // DOS device name BEFORE normalization.
    const rawParts = trimmed.split(/[\\/]+/);
    for (const part of rawParts) {
      if (part === "..") {
        return {
          ok: false,
          error: `Path traversal ("..") is forbidden in WASM VFS ("${trimmed}").`,
        };
      }
      if (part.length === 0 || part === ".") continue;
      if (part !== part.trim() || part.endsWith(".") || part.endsWith(" ")) {
        return {
          ok: false,
          error: `Refused unsafe Windows trailing dot/space path segment "${part}" in WASM VFS.`,
        };
      }
      if (WINDOWS_RESERVED_DEVICE_RE.test(part)) {
        return {
          ok: false,
          error: `Refused reserved Windows device name "${part}" in WASM VFS.`,
        };
      }
    }

    const slashNorm = trimmed.replace(/\\/g, "/");
    const primaryMount = this.mounts.find((m) => m.guestPath === "/workspace") ?? this.mounts[0];
    if (!primaryMount) {
      return { ok: false, error: "No approved workspace root is mounted for WASM VFS." };
    }

    if (slashNorm === "" || slashNorm === ".") {
      if (!allowEmptyAsWorkspaceRoot) {
        return { ok: false, error: "WASM VFS file path cannot be empty." };
      }
      return {
        ok: true,
        value: { mount: primaryMount, segments: [], guestPath: primaryMount.guestPath },
      };
    }

    let selectedMount: WasmVfsMount | null = null;
    let relRemainder = slashNorm;

    if (slashNorm.startsWith("/")) {
      // Match longest approved mount prefix (e.g. `/workspace` or `/roots/1`).
      const sortedMounts = [...this.mounts].sort((a, b) => b.guestPath.length - a.guestPath.length);
      for (const m of sortedMounts) {
        if (slashNorm === m.guestPath || slashNorm.startsWith(`${m.guestPath}/`)) {
          selectedMount = m;
          relRemainder = slashNorm.slice(m.guestPath.length).replace(/^\/+/, "");
          break;
        }
      }
      if (!selectedMount) {
        return {
          ok: false,
          error: `Path "${trimmed}" is outside approved WASM VFS mounts.`,
        };
      }
    } else {
      selectedMount = primaryMount;
    }

    const segments = relRemainder
      .split("/")
      .filter((seg) => seg.length > 0 && seg !== ".");

    for (const seg of segments) {
      if (seg === ".." || seg.includes(":") || seg.includes("\0") || hasControlChars(seg)) {
        return { ok: false, error: `Refused unsafe path segment "${seg}" in WASM VFS.` };
      }
    }

    const guestPath =
      segments.length === 0
        ? selectedMount.guestPath
        : posix.join(selectedMount.guestPath, ...segments);

    return { ok: true, value: { mount: selectedMount, segments, guestPath } };
  }

  /**
   * Walks EVERY path component under `mount.realPath` using `lstat` (no symlink/junction
   * following), enforcing `.git`, `.env`/credential, `privateDirs`, and `ExclusionPolicy`
   * checks at every single step before touching the filesystem.
   */
  private async walkChecked(
    parsed: ParsedVirtualPath,
  ): Promise<
    | { ok: true; hostPath: string; stat: BigIntStats; guestPath: string }
    | { ok: false; notFound: true; guestPath: string }
    | { ok: false; notFound: false; blocked: boolean; error: string }
  > {
    const { mount, segments, guestPath } = parsed;
    let rootStat: BigIntStats;
    try {
      rootStat = await lstat(mount.realPath, { bigint: true });
    } catch {
      return { ok: false, notFound: false, blocked: true, error: "Approved VFS root is unavailable." };
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return {
        ok: false,
        notFound: false,
        blocked: true,
        error: "Refused symlink or non-directory VFS root.",
      };
    }

    if (segments.length === 0) {
      return { ok: true, hostPath: mount.realPath, stat: rootStat, guestPath };
    }

    let curPath = mount.realPath;
    let curRel = "";
    let lastStat: BigIntStats = rootStat;

    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      if (!seg) continue;
      const nextRel = curRel ? `${curRel}/${seg}` : seg;
      const nextPath = join(curPath, seg);
      if (!isInside(nextPath, mount.realPath)) {
        return {
          ok: false,
          notFound: false,
          blocked: true,
          error: `Path "${nextRel}" escaped canonical VFS root.`,
        };
      }

      // Check policy BEFORE touching disk so blocked paths never leak existence.
      const policyBlock = isComponentPolicyBlocked(
        seg,
        nextRel,
        nextPath,
        this.policyContext,
        this.exclusionPolicy,
      );
      if (policyBlock) {
        return { ok: false, notFound: false, blocked: true, error: policyBlock };
      }

      let st: BigIntStats;
      try {
        st = await lstat(nextPath, { bigint: true });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          return { ok: false, notFound: true, guestPath };
        }
        return {
          ok: false,
          notFound: false,
          blocked: true,
          error: `Could not inspect "${nextRel}" in WASM VFS.`,
        };
      }

      // Reject POSIX symlinks and Windows NTFS symlinks/junctions/reparse points unconditionally.
      if (st.isSymbolicLink()) {
        return {
          ok: false,
          notFound: false,
          blocked: true,
          error: `Symlink or reparse point "${nextRel}" is forbidden in WASM VFS.`,
        };
      }

      // Verify canonical realpath stays inside mount and matches walked path (catches hidden junctions/binds).
      let realStep: string;
      try {
        realStep = await realpath(nextPath);
      } catch {
        return {
          ok: false,
          notFound: false,
          blocked: true,
          error: `Could not canonicalize "${nextRel}" in WASM VFS.`,
        };
      }
      if (
        !isInside(realStep, mount.realPath) ||
        !pathsMatchForPlatform(realStep, nextPath, this.platform)
      ) {
        return {
          ok: false,
          notFound: false,
          blocked: true,
          error: `Path "${nextRel}" resolved outside approved VFS root.`,
        };
      }

      const realRel = relative(mount.realPath, realStep).replace(/\\/g, "/");
      const realPolicyBlock =
        isComponentPolicyBlocked(
          seg,
          nextRel,
          realStep,
          this.policyContext,
          this.exclusionPolicy,
        ) ??
        isComponentPolicyBlocked(
          basename(realStep),
          realRel || seg,
          realStep,
          this.policyContext,
          this.exclusionPolicy,
        );
      if (realPolicyBlock) {
        return { ok: false, notFound: false, blocked: true, error: realPolicyBlock };
      }

      const isLast = i === segments.length - 1;
      if (!isLast && !st.isDirectory()) {
        return {
          ok: false,
          notFound: false,
          blocked: false,
          error: `Intermediate path "${nextRel}" is not a directory.`,
        };
      }

      curPath = nextPath;
      curRel = nextRel;
      lastStat = st;
    }

    return { ok: true, hostPath: curPath, stat: lastStat, guestPath };
  }

  async readFile(req: HostVfsReadFrameRequest): Promise<HostVfsFrameResponse> {
    const id = typeof req.id === "string" && req.id.length <= 64 ? req.id : "vfs";
    const fail = (error: string, blocked = true): HostVfsFrameResponse => ({
      protocol: ASTRA_WASM_PROTOCOL_VERSION,
      kind: "host_vfs_result",
      id,
      ok: false,
      ...(blocked ? { blocked: true } : {}),
      error: withoutSecrets(error),
    });

    if (!this.enabled) {
      return fail(
        'Plugin VFS access denied: this plugin did not declare the "read_workspace" permission.',
        true,
      );
    }
    const budgetErr = this.consumeCallBudget();
    if (budgetErr) return fail(budgetErr, true);

    const parsed = this.parseVirtualPath(req.path, false);
    if (!parsed.ok) return fail(parsed.error, true);

    const walked = await this.walkChecked(parsed.value);
    if (!walked.ok) {
      if (walked.notFound) return fail(`File not found: "${walked.guestPath}".`, false);
      return fail(walked.error, walked.blocked);
    }
    if (!walked.stat.isFile()) {
      return fail(`"${walked.guestPath}" is not a regular file.`, false);
    }

    const encoding: "utf8" | "base64" = req.encoding === "base64" ? "base64" : "utf8";
    const offset =
      req.offset !== undefined
        ? Math.trunc(Number(req.offset))
        : 0;
    if (!Number.isFinite(offset) || offset < 0) {
      return fail("Invalid VFS read offset.", true);
    }

    const explicitMaxBytes =
      req.maxBytes !== undefined ? Math.trunc(Number(req.maxBytes)) : undefined;
    if (
      explicitMaxBytes !== undefined &&
      (!Number.isFinite(explicitMaxBytes) || explicitMaxBytes < 1)
    ) {
      return fail("Invalid VFS maxBytes.", true);
    }

    let handle;
    try {
      handle = await openNoFollow(walked.hostPath, fsConstants.O_RDONLY, undefined, this.platform);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ELOOP") {
        return fail(`Symlink or reparse point rejected when opening "${walked.guestPath}".`, true);
      }
      return fail(`Could not open "${walked.guestPath}" in WASM VFS.`, true);
    }

    try {
      const openedStat = await handle.stat({ bigint: true });
      if (
        !openedStat.isFile() ||
        openedStat.dev !== walked.stat.dev ||
        openedStat.ino !== walked.stat.ino
      ) {
        return fail(`File "${walked.guestPath}" changed during VFS open; refused.`, true);
      }
      const fileSize = Number(openedStat.size);
      if (offset > fileSize) {
        return {
          protocol: ASTRA_WASM_PROTOCOL_VERSION,
          kind: "host_vfs_result",
          id,
          ok: true,
          path: walked.guestPath,
          encoding,
          content: "",
          bytesRead: 0,
          size: fileSize,
          truncated: false,
          readOnly: true,
        };
      }
      const remaining = fileSize - offset;
      if (explicitMaxBytes === undefined && remaining > this.maxReadBytes) {
        return fail(
          `File "${walked.guestPath}" (${remaining} bytes) exceeds maximum VFS read cap (${this.maxReadBytes} bytes).`,
          true,
        );
      }
      const toRead = Math.min(
        remaining,
        explicitMaxBytes !== undefined
          ? Math.min(explicitMaxBytes, this.maxReadBytes)
          : this.maxReadBytes,
      );
      const buffer = Buffer.allocUnsafe(toRead);
      let filled = 0;
      while (filled < toRead) {
        const { bytesRead } = await handle.read(buffer, filled, toRead - filled, offset + filled);
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      const slice = buffer.subarray(0, filled);
      return {
        protocol: ASTRA_WASM_PROTOCOL_VERSION,
        kind: "host_vfs_result",
        id,
        ok: true,
        path: walked.guestPath,
        encoding,
        content: encoding === "base64" ? slice.toString("base64") : slice.toString("utf8"),
        bytesRead: filled,
        size: fileSize,
        truncated: offset + filled < fileSize,
        readOnly: true,
      };
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  async listDir(req: HostVfsListFrameRequest): Promise<HostVfsFrameResponse> {
    const id = typeof req.id === "string" && req.id.length <= 64 ? req.id : "vfs";
    const fail = (error: string, blocked = true): HostVfsFrameResponse => ({
      protocol: ASTRA_WASM_PROTOCOL_VERSION,
      kind: "host_vfs_result",
      id,
      ok: false,
      ...(blocked ? { blocked: true } : {}),
      error: withoutSecrets(error),
    });

    if (!this.enabled) {
      return fail(
        'Plugin VFS access denied: this plugin did not declare the "read_workspace" permission.',
        true,
      );
    }
    const budgetErr = this.consumeCallBudget();
    if (budgetErr) return fail(budgetErr, true);

    const parsed = this.parseVirtualPath(req.path ?? "", true);
    if (!parsed.ok) return fail(parsed.error, true);

    const walked = await this.walkChecked(parsed.value);
    if (!walked.ok) {
      if (walked.notFound) return fail(`Directory not found: "${walked.guestPath}".`, false);
      return fail(walked.error, walked.blocked);
    }
    if (!walked.stat.isDirectory()) {
      return fail(`"${walked.guestPath}" is not a directory.`, false);
    }

    const limit = Math.max(
      1,
      Math.min(
        this.maxListEntries,
        Math.trunc(Number(req.limit ?? this.maxListEntries)) || this.maxListEntries,
      ),
    );

    let dirents;
    try {
      dirents = await readdir(walked.hostPath, { withFileTypes: true });
    } catch {
      return fail(`Could not list "${walked.guestPath}" in WASM VFS.`, true);
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));

    const entries: WasmVfsDirEntry[] = [];
    let truncated = false;
    const baseRel = parsed.value.segments.join("/");

    for (const dirent of dirents) {
      if (dirent.isSymbolicLink()) continue;
      if (dirent.name.includes(":") || dirent.name.includes("\0") || hasControlChars(dirent.name)) {
        continue;
      }
      const childRel = baseRel ? `${baseRel}/${dirent.name}` : dirent.name;
      const childHost = join(walked.hostPath, dirent.name);
      if (
        isComponentPolicyBlocked(
          dirent.name,
          childRel,
          childHost,
          this.policyContext,
          this.exclusionPolicy,
        ) !== null
      ) {
        continue;
      }
      const childStat = await lstat(childHost, { bigint: true }).catch(() => null);
      if (!childStat || childStat.isSymbolicLink()) continue;
      if (!childStat.isFile() && !childStat.isDirectory()) continue;
      const realChild = await realpath(childHost).catch(() => null);
      if (
        !realChild ||
        !isInside(realChild, parsed.value.mount.realPath) ||
        !pathsMatchForPlatform(realChild, childHost, this.platform)
      ) {
        continue;
      }
      const realChildRel = relative(parsed.value.mount.realPath, realChild).replace(/\\/g, "/");
      if (
        isComponentPolicyBlocked(
          basename(realChild),
          realChildRel || childRel,
          realChild,
          this.policyContext,
          this.exclusionPolicy,
        ) !== null
      ) {
        continue;
      }

      if (entries.length >= limit) {
        truncated = true;
        break;
      }
      entries.push({
        name: dirent.name,
        kind: childStat.isDirectory() ? "dir" : "file",
        ...(childStat.isFile() ? { size: Number(childStat.size) } : {}),
      });
    }

    return {
      protocol: ASTRA_WASM_PROTOCOL_VERSION,
      kind: "host_vfs_result",
      id,
      ok: true,
      path: walked.guestPath,
      entries,
      truncated,
      readOnly: true,
    };
  }

  async statPath(req: HostVfsStatFrameRequest): Promise<HostVfsFrameResponse> {
    const id = typeof req.id === "string" && req.id.length <= 64 ? req.id : "vfs";
    const fail = (error: string, blocked = true): HostVfsFrameResponse => ({
      protocol: ASTRA_WASM_PROTOCOL_VERSION,
      kind: "host_vfs_result",
      id,
      ok: false,
      ...(blocked ? { blocked: true } : {}),
      error: withoutSecrets(error),
    });

    if (!this.enabled) {
      return fail(
        'Plugin VFS access denied: this plugin did not declare the "read_workspace" permission.',
        true,
      );
    }
    const budgetErr = this.consumeCallBudget();
    if (budgetErr) return fail(budgetErr, true);

    const parsed = this.parseVirtualPath(req.path, true);
    if (!parsed.ok) return fail(parsed.error, true);

    const walked = await this.walkChecked(parsed.value);
    if (!walked.ok) {
      if (walked.notFound) {
        return {
          protocol: ASTRA_WASM_PROTOCOL_VERSION,
          kind: "host_vfs_result",
          id,
          ok: true,
          path: walked.guestPath,
          exists: false,
          readOnly: true,
        };
      }
      return fail(walked.error, walked.blocked);
    }
    if (!walked.stat.isFile() && !walked.stat.isDirectory()) {
      return fail(`"${walked.guestPath}" is not a regular file or directory.`, true);
    }

    return {
      protocol: ASTRA_WASM_PROTOCOL_VERSION,
      kind: "host_vfs_result",
      id,
      ok: true,
      path: walked.guestPath,
      exists: true,
      entryKind: walked.stat.isDirectory() ? "dir" : "file",
      size: Number(walked.stat.size),
      mtimeMs: Math.trunc(Number(walked.stat.mtimeMs)),
      readOnly: true,
    };
  }

  async dispatch(req: HostVfsFrameRequest): Promise<HostVfsFrameResponse> {
    switch (req.kind) {
      case "host_vfs_read":
        return this.readFile(req);
      case "host_vfs_list":
        return this.listDir(req);
      case "host_vfs_stat":
        return this.statPath(req);
    }
  }
}
