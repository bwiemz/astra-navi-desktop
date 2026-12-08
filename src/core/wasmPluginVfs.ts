import { constants as fsConstants, type BigIntStats } from "node:fs";
import { lstat, mkdir, readdir, realpath, rm } from "node:fs/promises";
import { basename, dirname, join, posix, relative } from "node:path";
import {
  renameReplacing,
  syncFolder,
  tempPathBeside,
  writeFlushedFile,
} from "./durableFile.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import { isGitControlPath } from "./gitRepoSafety.ts";
import { openNoFollow } from "./noFollowOpen.ts";
import { isNetworkPath } from "./pathIdentity.ts";
import type { PolicyContext } from "./permissions.ts";
import { isInside, isPrivatePath, isSensitivePath } from "./riskRules.ts";
import { withoutSecrets } from "./secrets.ts";
import type { WasmPluginTrustTier } from "../shared/wasmCommunityIpc.ts";
import { ASTRA_WASM_PROTOCOL_VERSION } from "../shared/wasmPluginSandbox.ts";

/**
 * Host-mediated, zero-preopen Virtual File System (VFS) for WebAssembly plugins.
 *
 * Replaces ALL raw WASI `--dir` preopens (for BOTH `read_workspace` and `write_workspace`):
 * - Zero WASI `--dir` preopens are passed to Wasmtime regardless of filesystem permissions.
 * - Read operations (`host_vfs_read`, `host_vfs_list`, `host_vfs_stat`) require `read_workspace`
 *   or `write_workspace`.
 * - Write operations (`host_vfs_write`, `host_vfs_mkdir`, `host_vfs_rename`) strictly require
 *   `write_workspace`, a writable mount, AND a non-`dev-unsigned` trust tier.
 * - Every hostcall validates the virtual path, rejects `..` traversal, NUL/control bytes,
 *   zero-width invisible Unicode, trailing dots/spaces, Windows DOS device names, drive-letter/
 *   UNC/ADS escapes, walks EVERY path component with `lstat` (rejecting POSIX symlinks and
 *   Windows NTFS symlinks/junctions/reparse points), enforces `ExclusionPolicy`, `privateDirs`,
 *   `.env*`/credential/key rules, and unconditional `.git` control refusal, opens reads via
 *   `openNoFollow`, and performs writes atomically through `durableFile.ts` (`writeFlushedFile` +
 *   `renameReplacing` + `syncFolder`) under strict per-file and per-run byte quotas.
 */

export const MAX_VFS_PATH_LENGTH = 1024;
export const MAX_VFS_READ_BYTES = 256 * 1024; // 256 KiB per read
export const MAX_VFS_LIST_ENTRIES = 256;
export const MAX_VFS_CALLS_PER_RUN = 128;
export const DEFAULT_VFS_WRITE_QUOTA_BYTES = 8 * 1024 * 1024; // 8 MiB per run
export const MAX_VFS_WRITE_QUOTA_BYTES_CAP = 32 * 1024 * 1024; // 32 MiB configurable ceiling
export const DEFAULT_VFS_MAX_WRITE_FILE_BYTES = 4 * 1024 * 1024; // 4 MiB per file
const MAX_RENAME_TREE_ENTRIES = 2_048;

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
  /** True only for mounts that may accept mediated writes (`write_workspace` + non-`dev-unsigned`). */
  writable?: boolean;
}

export interface WasmVfsOptions {
  /** True only when manifest declares `read_workspace` or `write_workspace`. */
  enabled: boolean;
  /** True only when manifest declares `write_workspace` AND trust tier permits writes (never `dev-unsigned`). */
  allowWrite?: boolean;
  /** Verified plugin trust tier; `"dev-unsigned"` unconditionally disables all VFS writes. */
  trustTier?: WasmPluginTrustTier;
  mounts: readonly WasmVfsMount[];
  policyContext: PolicyContext;
  exclusionPolicy?: ExclusionPolicy;
  platform: NodeJS.Platform;
  maxReadBytes?: number;
  maxListEntries?: number;
  maxCalls?: number;
  /** Per-run cumulative write byte quota (defaults to 8 MiB, clamped to `MAX_VFS_WRITE_QUOTA_BYTES_CAP`). */
  maxWriteBytesPerRun?: number;
  /** Maximum single-file write size in bytes (defaults to 4 MiB, clamped to `MAX_VFS_WRITE_QUOTA_BYTES_CAP`). */
  maxWriteFileBytes?: number;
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

export interface HostVfsWriteFrameRequest {
  protocol?: string;
  kind: "host_vfs_write";
  id: string;
  path: string;
  content: string;
  encoding?: "utf8" | "base64";
  createParents?: boolean;
}

export interface HostVfsMkdirFrameRequest {
  protocol?: string;
  kind: "host_vfs_mkdir";
  id: string;
  path: string;
  recursive?: boolean;
}

export interface HostVfsRenameFrameRequest {
  protocol?: string;
  kind: "host_vfs_rename";
  id: string;
  from: string;
  to: string;
}

export type HostVfsFrameRequest =
  | HostVfsReadFrameRequest
  | HostVfsListFrameRequest
  | HostVfsStatFrameRequest
  | HostVfsWriteFrameRequest
  | HostVfsMkdirFrameRequest
  | HostVfsRenameFrameRequest;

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
  readOnly?: boolean;
  // write / mkdir / rename fields
  bytesWritten?: number;
  totalBytesWritten?: number;
  created?: boolean;
  from?: string;
  to?: string;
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
  private readonly allowWrite: boolean;
  private readonly trustTier: WasmPluginTrustTier;
  private readonly mounts: readonly WasmVfsMount[];
  private readonly policyContext: PolicyContext;
  private readonly exclusionPolicy?: ExclusionPolicy;
  private readonly platform: NodeJS.Platform;
  private readonly maxReadBytes: number;
  private readonly maxListEntries: number;
  private readonly maxCalls: number;
  private readonly maxWriteBytesPerRun: number;
  private readonly maxWriteFileBytes: number;
  private callCount = 0;
  private bytesWritten = 0;

  constructor(options: WasmVfsOptions) {
    this.enabled = options.enabled;
    this.trustTier = options.trustTier ?? "first-party";
    // Defense in depth: dev-unsigned plugins NEVER receive write access regardless of flags.
    this.allowWrite =
      options.allowWrite === true && this.enabled && this.trustTier !== "dev-unsigned";
    this.mounts = options.mounts.map((m) => ({
      ...m,
      writable: this.allowWrite && m.writable === true,
    }));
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
    this.maxWriteBytesPerRun = Math.max(
      1,
      Math.min(
        MAX_VFS_WRITE_QUOTA_BYTES_CAP,
        Math.trunc(options.maxWriteBytesPerRun ?? DEFAULT_VFS_WRITE_QUOTA_BYTES),
      ),
    );
    this.maxWriteFileBytes = Math.max(
      1,
      Math.min(
        MAX_VFS_WRITE_QUOTA_BYTES_CAP,
        Math.trunc(options.maxWriteFileBytes ?? DEFAULT_VFS_MAX_WRITE_FILE_BYTES),
      ),
    );
  }

  get totalBytesWritten(): number {
    return this.bytesWritten;
  }

  private assertWritePermitted(mount?: WasmVfsMount): string | null {
    if (this.trustTier === "dev-unsigned") {
      return "Dev-unsigned WASM quarantine hard-locks workspace writes; only read-only VFS is permitted.";
    }
    if (!this.allowWrite) {
      return 'Plugin VFS write access denied: this plugin did not declare the "write_workspace" permission.';
    }
    if (mount && mount.writable !== true) {
      return `VFS mount "${mount.guestPath}" is read-only; writes are not permitted.`;
    }
    return null;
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
          readOnly: parsed.value.mount.writable !== true,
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
        readOnly: parsed.value.mount.writable !== true,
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
      readOnly: parsed.value.mount.writable !== true,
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
          readOnly: parsed.value.mount.writable !== true,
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
      readOnly: parsed.value.mount.writable !== true,
    };
  }

  /**
   * Walks and verifies EVERY parent component before a write/mkdir/rename target, checking
   * policy on ALL segments (including the leaf) BEFORE touching disk so blocked paths never
   * create directories or leak existence, and rejecting any symlink/junction/reparse escape.
   */
  private async walkParentForWrite(
    parsed: ParsedVirtualPath,
    options: { createMissingParents: boolean },
  ): Promise<
    | {
        ok: true;
        parentHostPath: string;
        parentStat: BigIntStats;
        targetHostPath: string;
        targetRel: string;
        guestPath: string;
      }
    | { ok: false; blocked: boolean; error: string }
  > {
    const { mount, segments, guestPath } = parsed;
    if (segments.length === 0) {
      return { ok: false, blocked: true, error: `Cannot modify VFS mount root "${guestPath}".` };
    }

    let rootStat: BigIntStats;
    try {
      rootStat = await lstat(mount.realPath, { bigint: true });
    } catch {
      return { ok: false, blocked: true, error: "Approved VFS root is unavailable." };
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return {
        ok: false,
        blocked: true,
        error: "Refused symlink or non-directory VFS root.",
      };
    }

    // Policy pre-check EVERY segment (including target leaf) BEFORE touching disk.
    let prePath = mount.realPath;
    let preRel = "";
    for (const seg of segments) {
      const nextRel = preRel ? `${preRel}/${seg}` : seg;
      const nextPath = join(prePath, seg);
      if (!isInside(nextPath, mount.realPath)) {
        return { ok: false, blocked: true, error: `Path "${nextRel}" escaped canonical VFS root.` };
      }
      const policyBlock = isComponentPolicyBlocked(
        seg,
        nextRel,
        nextPath,
        this.policyContext,
        this.exclusionPolicy,
      );
      if (policyBlock) {
        return { ok: false, blocked: true, error: policyBlock };
      }
      prePath = nextPath;
      preRel = nextRel;
    }

    // Walk every parent directory component with lstat + realpath verification.
    let curPath = mount.realPath;
    let curRel = "";
    let curStat: BigIntStats = rootStat;

    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i];
      if (!seg) continue;
      const nextRel = curRel ? `${curRel}/${seg}` : seg;
      const nextPath = join(curPath, seg);

      let st: BigIntStats | null = null;
      try {
        st = await lstat(nextPath, { bigint: true });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") {
          return {
            ok: false,
            blocked: true,
            error: `Could not inspect parent "${nextRel}" in WASM VFS.`,
          };
        }
      }

      if (st === null) {
        if (!options.createMissingParents) {
          return {
            ok: false,
            blocked: false,
            error: `Parent directory "${nextRel}" does not exist.`,
          };
        }
        try {
          await mkdir(nextPath, { recursive: false, mode: 0o700 });
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code !== "EEXIST") {
            return {
              ok: false,
              blocked: true,
              error: `Could not create parent directory "${nextRel}" in WASM VFS.`,
            };
          }
        }
        try {
          st = await lstat(nextPath, { bigint: true });
        } catch {
          return {
            ok: false,
            blocked: true,
            error: `Could not verify parent directory "${nextRel}" in WASM VFS.`,
          };
        }
      }

      if (st.isSymbolicLink()) {
        return {
          ok: false,
          blocked: true,
          error: `Symlink or reparse point "${nextRel}" is forbidden in WASM VFS.`,
        };
      }
      if (!st.isDirectory()) {
        return {
          ok: false,
          blocked: false,
          error: `Intermediate path "${nextRel}" is not a directory.`,
        };
      }

      let realStep: string;
      try {
        realStep = await realpath(nextPath);
      } catch {
        return {
          ok: false,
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
        return { ok: false, blocked: true, error: realPolicyBlock };
      }

      curPath = nextPath;
      curRel = nextRel;
      curStat = st;
    }

    const leafSeg = segments[segments.length - 1] ?? "";
    const targetRel = curRel ? `${curRel}/${leafSeg}` : leafSeg;
    const targetHostPath = join(curPath, leafSeg);
    if (!isInside(targetHostPath, mount.realPath)) {
      return {
        ok: false,
        blocked: true,
        error: `Path "${targetRel}" escaped canonical VFS root.`,
      };
    }

    return {
      ok: true,
      parentHostPath: curPath,
      parentStat: curStat,
      targetHostPath,
      targetRel,
      guestPath,
    };
  }

  /**
   * Verifies that a directory tree being renamed contains zero symlinks, hidden junctions,
   * `.git` control paths, or policy-blocked files before moving it.
   */
  private async assertDirectoryTreeClean(
    dirHostPath: string,
    mountRealPath: string,
    baseRel: string,
  ): Promise<string | null> {
    let seen = 0;
    const walk = async (curHost: string, curRel: string): Promise<string | null> => {
      let entries;
      try {
        entries = await readdir(curHost, { withFileTypes: true });
      } catch {
        return `Could not inspect directory "${curRel}" before VFS rename.`;
      }
      for (const entry of entries) {
        seen += 1;
        if (seen > MAX_RENAME_TREE_ENTRIES) {
          return `Directory "${baseRel}" exceeds maximum VFS rename entry cap (${MAX_RENAME_TREE_ENTRIES}).`;
        }
        const childRel = curRel ? `${curRel}/${entry.name}` : entry.name;
        const childHost = join(curHost, entry.name);
        if (entry.isSymbolicLink()) {
          return `Symlink "${childRel}" inside directory cannot be renamed in WASM VFS.`;
        }
        const blocked = isComponentPolicyBlocked(
          entry.name,
          childRel,
          childHost,
          this.policyContext,
          this.exclusionPolicy,
        );
        if (blocked) return blocked;
        const st = await lstat(childHost, { bigint: true }).catch(() => null);
        if (!st || st.isSymbolicLink()) {
          return `Symlink or unreadable entry "${childRel}" cannot be renamed in WASM VFS.`;
        }
        const realChild = await realpath(childHost).catch(() => null);
        if (
          !realChild ||
          !isInside(realChild, mountRealPath) ||
          !pathsMatchForPlatform(realChild, childHost, this.platform)
        ) {
          return `Entry "${childRel}" resolved outside approved VFS root.`;
        }
        if (st.isDirectory()) {
          const nested = await walk(childHost, childRel);
          if (nested) return nested;
        } else if (!st.isFile()) {
          return `Special file "${childRel}" cannot be renamed in WASM VFS.`;
        }
      }
      return null;
    };
    return walk(dirHostPath, baseRel);
  }

  async writeFile(req: HostVfsWriteFrameRequest): Promise<HostVfsFrameResponse> {
    const id = typeof req.id === "string" && req.id.length <= 64 ? req.id : "vfs";
    const fail = (error: string, blocked = true): HostVfsFrameResponse => ({
      protocol: ASTRA_WASM_PROTOCOL_VERSION,
      kind: "host_vfs_result",
      id,
      ok: false,
      ...(blocked ? { blocked: true } : {}),
      error: withoutSecrets(error),
    });

    const writeDenied = this.assertWritePermitted();
    if (writeDenied) return fail(writeDenied, true);

    const budgetErr = this.consumeCallBudget();
    if (budgetErr) return fail(budgetErr, true);

    if (typeof req.content !== "string") {
      return fail("WASM VFS write content must be a string.", true);
    }
    const encoding = req.encoding ?? "utf8";
    if (encoding !== "utf8" && encoding !== "base64") {
      return fail(`Unsupported VFS write encoding "${String(encoding)}".`, true);
    }

    let bytes: Buffer;
    if (encoding === "base64") {
      if (req.content.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(req.content)) {
        return fail("Invalid base64 payload for WASM VFS write.", true);
      }
      const estimatedBytes = Math.floor((req.content.length * 3) / 4);
      if (estimatedBytes > this.maxWriteFileBytes + 3) {
        return fail(
          `File write exceeds maximum VFS file size limit (${this.maxWriteFileBytes} bytes).`,
          true,
        );
      }
      bytes = Buffer.from(req.content, "base64");
    } else {
      bytes = Buffer.from(req.content, "utf8");
    }

    if (bytes.byteLength > this.maxWriteFileBytes) {
      return fail(
        `File write (${bytes.byteLength} bytes) exceeds maximum VFS file size limit (${this.maxWriteFileBytes} bytes).`,
        true,
      );
    }
    if (this.bytesWritten + bytes.byteLength > this.maxWriteBytesPerRun) {
      return fail(
        `File write (${bytes.byteLength} bytes) exceeds per-run VFS write byte quota (${this.maxWriteBytesPerRun} bytes; ${this.bytesWritten} bytes already used).`,
        true,
      );
    }

    const parsed = this.parseVirtualPath(req.path, false);
    if (!parsed.ok) return fail(parsed.error, true);

    const mountDenied = this.assertWritePermitted(parsed.value.mount);
    if (mountDenied) return fail(mountDenied, true);

    // Reserve quota synchronously before any async I/O so concurrent writes cannot bypass cap.
    this.bytesWritten += bytes.byteLength;
    let quotaCommitted = false;
    try {
      const walked = await this.walkParentForWrite(parsed.value, {
        createMissingParents: req.createParents === true,
      });
      if (!walked.ok) return fail(walked.error, walked.blocked);

      const existing = await lstat(walked.targetHostPath, { bigint: true }).catch((err) => {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      });
      if (existing) {
        if (existing.isSymbolicLink()) {
          return fail(
            `Symlink or reparse point "${walked.targetRel}" cannot be overwritten in WASM VFS.`,
            true,
          );
        }
        if (existing.isDirectory()) {
          return fail(`"${walked.guestPath}" is a directory.`, false);
        }
        if (!existing.isFile()) {
          return fail(`"${walked.guestPath}" is not a regular file.`, true);
        }
      }

      // Durable atomic write: write to random sibling via openNoFollow (O_CREAT|O_EXCL) + fsync,
      // re-verify parent identity and non-symlink target before renameReplacing, then sync folder.
      const tmpPath = tempPathBeside(walked.targetHostPath);
      await writeFlushedFile(tmpPath, bytes, 0o600);
      let renamed = false;
      try {
        const parentNow = await lstat(walked.parentHostPath, { bigint: true });
        if (
          parentNow.isSymbolicLink() ||
          !parentNow.isDirectory() ||
          parentNow.dev !== walked.parentStat.dev ||
          parentNow.ino !== walked.parentStat.ino
        ) {
          return fail(`Parent directory "${walked.guestPath}" changed during VFS write; refused.`, true);
        }
        const realParentNow = await realpath(walked.parentHostPath);
        if (
          !isInside(realParentNow, parsed.value.mount.realPath) ||
          !pathsMatchForPlatform(realParentNow, walked.parentHostPath, this.platform)
        ) {
          return fail(`Parent directory "${walked.guestPath}" escaped VFS root during write; refused.`, true);
        }
        const targetNow = await lstat(walked.targetHostPath, { bigint: true }).catch((err) => {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
          throw err;
        });
        if (targetNow) {
          if (targetNow.isSymbolicLink() || !targetNow.isFile()) {
            return fail(
              `Target "${walked.targetRel}" became a symlink or non-file during VFS write; refused.`,
              true,
            );
          }
        }
        await renameReplacing(tmpPath, walked.targetHostPath, this.platform);
        renamed = true;
      } finally {
        if (!renamed) {
          await rm(tmpPath, { force: true }).catch(() => undefined);
        }
      }
      await syncFolder(walked.parentHostPath, this.platform).catch(() => undefined);

      quotaCommitted = true;
      return {
        protocol: ASTRA_WASM_PROTOCOL_VERSION,
        kind: "host_vfs_result",
        id,
        ok: true,
        path: walked.guestPath,
        bytesWritten: bytes.byteLength,
        totalBytesWritten: this.bytesWritten,
        size: bytes.byteLength,
        readOnly: false,
      };
    } catch (err) {
      return fail(
        `Could not write "${parsed.value.guestPath}" in WASM VFS: ${
          err instanceof Error ? err.message : String(err)
        }`,
        true,
      );
    } finally {
      if (!quotaCommitted) {
        this.bytesWritten = Math.max(0, this.bytesWritten - bytes.byteLength);
      }
    }
  }

  async makeDir(req: HostVfsMkdirFrameRequest): Promise<HostVfsFrameResponse> {
    const id = typeof req.id === "string" && req.id.length <= 64 ? req.id : "vfs";
    const fail = (error: string, blocked = true): HostVfsFrameResponse => ({
      protocol: ASTRA_WASM_PROTOCOL_VERSION,
      kind: "host_vfs_result",
      id,
      ok: false,
      ...(blocked ? { blocked: true } : {}),
      error: withoutSecrets(error),
    });

    const writeDenied = this.assertWritePermitted();
    if (writeDenied) return fail(writeDenied, true);

    const budgetErr = this.consumeCallBudget();
    if (budgetErr) return fail(budgetErr, true);

    const parsed = this.parseVirtualPath(req.path, false);
    if (!parsed.ok) return fail(parsed.error, true);

    const mountDenied = this.assertWritePermitted(parsed.value.mount);
    if (mountDenied) return fail(mountDenied, true);

    const walked = await this.walkParentForWrite(parsed.value, {
      createMissingParents: req.recursive === true,
    });
    if (!walked.ok) return fail(walked.error, walked.blocked);

    const existing = await lstat(walked.targetHostPath, { bigint: true }).catch((err) => {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    });
    if (existing) {
      if (existing.isSymbolicLink()) {
        return fail(`Symlink or reparse point "${walked.targetRel}" is forbidden in WASM VFS.`, true);
      }
      if (existing.isDirectory()) {
        const realExisting = await realpath(walked.targetHostPath).catch(() => null);
        if (
          !realExisting ||
          !isInside(realExisting, parsed.value.mount.realPath) ||
          !pathsMatchForPlatform(realExisting, walked.targetHostPath, this.platform)
        ) {
          return fail(`Directory "${walked.targetRel}" resolved outside approved VFS root.`, true);
        }
        if (req.recursive === true) {
          return {
            protocol: ASTRA_WASM_PROTOCOL_VERSION,
            kind: "host_vfs_result",
            id,
            ok: true,
            path: walked.guestPath,
            entryKind: "dir",
            created: false,
            readOnly: false,
          };
        }
        return fail(`Directory already exists: "${walked.guestPath}".`, false);
      }
      return fail(`Path already exists and is not a directory: "${walked.guestPath}".`, false);
    }

    try {
      const parentNow = await lstat(walked.parentHostPath, { bigint: true });
      if (
        parentNow.isSymbolicLink() ||
        !parentNow.isDirectory() ||
        parentNow.dev !== walked.parentStat.dev ||
        parentNow.ino !== walked.parentStat.ino
      ) {
        return fail(`Parent directory changed before VFS mkdir; refused.`, true);
      }
      await mkdir(walked.targetHostPath, { recursive: false, mode: 0o700 });
      const createdStat = await lstat(walked.targetHostPath, { bigint: true });
      const realCreated = await realpath(walked.targetHostPath);
      if (
        createdStat.isSymbolicLink() ||
        !createdStat.isDirectory() ||
        !isInside(realCreated, parsed.value.mount.realPath) ||
        !pathsMatchForPlatform(realCreated, walked.targetHostPath, this.platform)
      ) {
        return fail(`Created directory "${walked.targetRel}" failed post-creation verification.`, true);
      }
      await syncFolder(walked.parentHostPath, this.platform).catch(() => undefined);
      return {
        protocol: ASTRA_WASM_PROTOCOL_VERSION,
        kind: "host_vfs_result",
        id,
        ok: true,
        path: walked.guestPath,
        entryKind: "dir",
        created: true,
        readOnly: false,
      };
    } catch (err) {
      return fail(
        `Could not create directory "${walked.guestPath}" in WASM VFS: ${
          err instanceof Error ? err.message : String(err)
        }`,
        true,
      );
    }
  }

  async renamePath(req: HostVfsRenameFrameRequest): Promise<HostVfsFrameResponse> {
    const id = typeof req.id === "string" && req.id.length <= 64 ? req.id : "vfs";
    const fail = (error: string, blocked = true): HostVfsFrameResponse => ({
      protocol: ASTRA_WASM_PROTOCOL_VERSION,
      kind: "host_vfs_result",
      id,
      ok: false,
      ...(blocked ? { blocked: true } : {}),
      error: withoutSecrets(error),
    });

    const writeDenied = this.assertWritePermitted();
    if (writeDenied) return fail(writeDenied, true);

    const budgetErr = this.consumeCallBudget();
    if (budgetErr) return fail(budgetErr, true);

    const fromParsed = this.parseVirtualPath(req.from, false);
    if (!fromParsed.ok) return fail(fromParsed.error, true);
    const toParsed = this.parseVirtualPath(req.to, false);
    if (!toParsed.ok) return fail(toParsed.error, true);

    if (fromParsed.value.segments.length === 0 || toParsed.value.segments.length === 0) {
      return fail("Cannot rename VFS mount root.", true);
    }
    const fromMountDenied = this.assertWritePermitted(fromParsed.value.mount);
    if (fromMountDenied) return fail(fromMountDenied, true);
    const toMountDenied = this.assertWritePermitted(toParsed.value.mount);
    if (toMountDenied) return fail(toMountDenied, true);

    if (toParsed.value.guestPath.startsWith(`${fromParsed.value.guestPath}/`)) {
      return fail(
        `Cannot rename "${fromParsed.value.guestPath}" into its own descendant "${toParsed.value.guestPath}".`,
        true,
      );
    }

    const fromWalked = await this.walkChecked(fromParsed.value);
    if (!fromWalked.ok) {
      if (fromWalked.notFound) return fail(`Source path not found: "${fromWalked.guestPath}".`, false);
      return fail(fromWalked.error, fromWalked.blocked);
    }
    if (!fromWalked.stat.isFile() && !fromWalked.stat.isDirectory()) {
      return fail(`"${fromWalked.guestPath}" is not a regular file or directory.`, true);
    }

    if (fromWalked.stat.isDirectory()) {
      const treeErr = await this.assertDirectoryTreeClean(
        fromWalked.hostPath,
        fromParsed.value.mount.realPath,
        fromParsed.value.segments.join("/"),
      );
      if (treeErr) return fail(treeErr, true);
    }

    const toWalked = await this.walkParentForWrite(toParsed.value, {
      createMissingParents: false,
    });
    if (!toWalked.ok) return fail(toWalked.error, toWalked.blocked);

    if (fromWalked.guestPath === toWalked.guestPath) {
      return {
        protocol: ASTRA_WASM_PROTOCOL_VERSION,
        kind: "host_vfs_result",
        id,
        ok: true,
        path: toWalked.guestPath,
        from: fromWalked.guestPath,
        to: toWalked.guestPath,
        readOnly: false,
      };
    }

    const existingTo = await lstat(toWalked.targetHostPath, { bigint: true }).catch((err) => {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    });
    if (existingTo) {
      if (existingTo.isSymbolicLink()) {
        return fail(
          `Symlink or reparse point "${toWalked.targetRel}" cannot be overwritten by VFS rename.`,
          true,
        );
      }
      if (fromWalked.stat.isFile() && existingTo.isDirectory()) {
        return fail(`Cannot rename file onto directory "${toWalked.guestPath}".`, false);
      }
      if (fromWalked.stat.isDirectory() && !existingTo.isDirectory()) {
        return fail(`Cannot rename directory onto non-directory "${toWalked.guestPath}".`, false);
      }
    }

    try {
      // Re-verify source and destination parent identities immediately before renameReplacing.
      const fromNow = await lstat(fromWalked.hostPath, { bigint: true });
      if (
        fromNow.isSymbolicLink() ||
        fromNow.dev !== fromWalked.stat.dev ||
        fromNow.ino !== fromWalked.stat.ino
      ) {
        return fail(`Source "${fromWalked.guestPath}" changed during VFS rename; refused.`, true);
      }
      const toParentNow = await lstat(toWalked.parentHostPath, { bigint: true });
      if (
        toParentNow.isSymbolicLink() ||
        !toParentNow.isDirectory() ||
        toParentNow.dev !== toWalked.parentStat.dev ||
        toParentNow.ino !== toWalked.parentStat.ino
      ) {
        return fail(`Destination parent changed during VFS rename; refused.`, true);
      }
      const realToParent = await realpath(toWalked.parentHostPath);
      if (
        !isInside(realToParent, toParsed.value.mount.realPath) ||
        !pathsMatchForPlatform(realToParent, toWalked.parentHostPath, this.platform)
      ) {
        return fail(`Destination parent escaped VFS root during rename; refused.`, true);
      }
      const toTargetNow = await lstat(toWalked.targetHostPath, { bigint: true }).catch((err) => {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      });
      if (toTargetNow && toTargetNow.isSymbolicLink()) {
        return fail(
          `Destination "${toWalked.targetRel}" became a symlink during VFS rename; refused.`,
          true,
        );
      }

      await renameReplacing(fromWalked.hostPath, toWalked.targetHostPath, this.platform);
      await syncFolder(toWalked.parentHostPath, this.platform).catch(() => undefined);
      const fromParent = dirname(fromWalked.hostPath);
      if (fromParent !== toWalked.parentHostPath) {
        await syncFolder(fromParent, this.platform).catch(() => undefined);
      }

      return {
        protocol: ASTRA_WASM_PROTOCOL_VERSION,
        kind: "host_vfs_result",
        id,
        ok: true,
        path: toWalked.guestPath,
        from: fromWalked.guestPath,
        to: toWalked.guestPath,
        readOnly: false,
      };
    } catch (err) {
      return fail(
        `Could not rename "${fromWalked.guestPath}" to "${toWalked.guestPath}" in WASM VFS: ${
          err instanceof Error ? err.message : String(err)
        }`,
        true,
      );
    }
  }

  async dispatch(req: HostVfsFrameRequest): Promise<HostVfsFrameResponse> {
    switch (req.kind) {
      case "host_vfs_read":
        return this.readFile(req);
      case "host_vfs_list":
        return this.listDir(req);
      case "host_vfs_stat":
        return this.statPath(req);
      case "host_vfs_write":
        return this.writeFile(req);
      case "host_vfs_mkdir":
        return this.makeDir(req);
      case "host_vfs_rename":
        return this.renamePath(req);
    }
  }
}
