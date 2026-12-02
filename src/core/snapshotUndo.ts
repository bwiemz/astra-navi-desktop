import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, posix, relative, resolve } from "node:path";
import type { ActionLog } from "./actionLog.ts";
import type { PolicyContext } from "./permissions.ts";
import {
  buildRefsCloneContract,
  buildVssShadowCreateContract,
  detectWindowsRefsVolume,
  extractWindowsDriveLetter,
} from "./platform/winSandbox.ts";
import {
  canonical,
  decodeFileUriInput,
  isBroadPath,
  isDarwinRootSystemSymlink,
  isInside,
  isPrivatePath,
  isSensitivePath,
  safePercentDecode,
} from "./riskRules.ts";

export type SnapshotBackend =
  | "btrfs-subvolume"
  | "btrfs-reflink"
  | "snapper"
  | "apfs-clone"
  | "apfs-tmutil"
  | "refs-clone"
  | "vss"
  | "cow-journal";

export interface SnapshotDirFileEntry {
  relPath: string;
  sha256: string;
  sizeBytes: number;
  mode: number;
  backupRelPath: string;
}

export interface SnapshotTargetEntry {
  path: string;
  existedBefore: boolean;
  kind: "file" | "directory" | "missing";
  sha256Before: string | null;
  sizeBytes: number | null;
  mode: number | null;
  backupRelPath: string | null;
  dirManifest?: SnapshotDirFileEntry[];
  dirTruncated?: boolean;
  dirPreExistingPaths?: string[];
  dirInventoryTruncated?: boolean;
}

export interface SnapshotRecord {
  snapshotId: string;
  createdAt: string;
  tool: string;
  reason: string;
  backend: SnapshotBackend;
  nativeRef?: string;
  workspace?: string;
  actionSeq?: number;
  undoneAt?: string;
  targets: SnapshotTargetEntry[];
}

export interface CapturePreChangeRequest {
  tool: string;
  paths: readonly string[];
  reason: string;
  workspace?: string;
  allowPrivate?: boolean;
}

export interface UndoResult {
  ok: boolean;
  snapshotId: string;
  backend: SnapshotBackend;
  restoredPaths: string[];
  removedPaths: string[];
  skippedPaths: { path: string; reason: string }[];
  error?: string;
}

export interface SnapshotExecResult {
  stdout: string;
  stderr: string;
}

export type SnapshotExecFn = (
  program: string,
  args: readonly string[],
  options?: { cwd?: string; timeoutMs?: number },
) => Promise<SnapshotExecResult>;

export interface SnapshotUndoManagerOptions {
  snapshotRoot: string;
  actionLog?: ActionLog;
  home?: string;
  privateDirs?: readonly string[];
  enableNativeSnapshots?: boolean;
  enableVss?: boolean;
  maxFilesPerDir?: number;
  maxTotalBytesPerDir?: number;
  ignoreDirNames?: readonly string[];
  platform?: NodeJS.Platform;
  exec?: SnapshotExecFn;
  now?: () => Date;
}

const SNAPSHOT_ID_RE = /^[A-Za-z0-9_-]{4,80}$/;

function assertValidSnapshotId(snapshotId: unknown): asserts snapshotId is string {
  if (typeof snapshotId !== "string" || !SNAPSHOT_ID_RE.test(snapshotId)) {
    let label: string;
    try {
      label = String(snapshotId);
    } catch {
      label = typeof snapshotId;
    }
    throw new Error(`Invalid snapshotId "${label}".`);
  }
}
const DEFAULT_MAX_FILES = 500;
const DEFAULT_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_INVENTORY_ENTRIES = 50_000;
const DEFAULT_IGNORE_DIRS = [".git", "node_modules"];

function defaultExec(
  program: string,
  args: readonly string[],
  options: { cwd?: string; timeoutMs?: number } = {},
): Promise<SnapshotExecResult> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      program,
      args,
      {
        cwd: options.cwd,
        timeout: options.timeoutMs ?? 8000,
        encoding: "utf8",
        maxBuffer: 2 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolvePromise({ stdout, stderr });
          return;
        }
        reject(error);
      },
    );
  });
}

async function sha256File(filePath: string): Promise<string> {
  const data = await readFile(filePath);
  return createHash("sha256").update(data).digest("hex");
}

async function hasSymlinkComponent(baseDir: string, relPath: string): Promise<boolean> {
  const parts = relPath.split(/[/\\]/).filter(Boolean);
  let cur = baseDir;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (!part || part === ".") continue;
    cur = join(cur, part);
    const st = await lstat(cur).catch(() => null);
    if (st?.isSymbolicLink() && !(await isDarwinRootSystemSymlink(cur))) return true;
  }
  return false;
}

async function hasAncestorSymlink(targetPath: string, workspace?: string): Promise<boolean> {
  const parentDir = dirname(resolve(targetPath));
  if (workspace) {
    const wsNorm = resolve(workspace);
    const rel = relative(wsNorm, parentDir);
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
      const wsStat = await lstat(wsNorm).catch(() => null);
      if (wsStat?.isSymbolicLink()) return true;
      if (rel && rel !== ".") {
        if (await hasSymlinkComponent(wsNorm, rel)) return true;
      }
      return false;
    }
  }
  const fsRoot = parse(parentDir).root;
  const relFromRoot = relative(fsRoot, parentDir);
  if (!relFromRoot || relFromRoot === ".") return false;
  return hasSymlinkComponent(fsRoot, relFromRoot);
}

async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(tmp, 0o600).catch(() => undefined);
  await rename(tmp, filePath);
}

/**
 * Captures pre-mutation filesystem snapshots (native Btrfs/snapper/APFS/VSS/ReFS
 * when available plus an atomic CoW `COPYFILE_FICLONE` backup journal) and supports
 * SHA-256-verified one-click `undo(snapshotId)` restoration (F6.3).
 */
export class SnapshotUndoManager {
  private readonly snapshotRoot: string;
  private actionLog: ActionLog | undefined;
  private readonly home: string;
  private readonly privateDirs: readonly string[];
  private readonly enableNativeSnapshots: boolean;
  private readonly enableVss: boolean;
  private readonly maxFilesPerDir: number;
  private readonly maxTotalBytesPerDir: number;
  private readonly ignoreDirNames: ReadonlySet<string>;
  private readonly platform: NodeJS.Platform;
  private readonly exec: SnapshotExecFn;
  private readonly now: () => Date;
  private readonly undoLocks = new Map<string, Promise<unknown>>();

  constructor(options: SnapshotUndoManagerOptions) {
    this.snapshotRoot = resolve(options.snapshotRoot);
    this.actionLog = options.actionLog;
    this.home = options.home ?? homedir();
    this.privateDirs = options.privateDirs ?? [];
    this.enableNativeSnapshots = options.enableNativeSnapshots ?? true;
    this.enableVss = options.enableVss ?? false;
    this.maxFilesPerDir = options.maxFilesPerDir ?? DEFAULT_MAX_FILES;
    this.maxTotalBytesPerDir = options.maxTotalBytesPerDir ?? DEFAULT_MAX_TOTAL_BYTES;
    this.ignoreDirNames = new Set(options.ignoreDirNames ?? DEFAULT_IGNORE_DIRS);
    this.platform = options.platform ?? process.platform;
    this.exec = options.exec ?? defaultExec;
    this.now = options.now ?? (() => new Date());
  }

  attachActionLog(actionLog: ActionLog): void {
    this.actionLog = actionLog;
  }

  private policyContext(workspace?: string): PolicyContext {
    return {
      workspace: workspace ?? this.snapshotRoot,
      home: this.home,
      privateDirs: this.privateDirs,
    };
  }

  private async assertSafeTarget(rawPath: string, workspace?: string, allowPrivate = false): Promise<string> {
    const trimmed = rawPath.trim();
    const uriDecoded = decodeFileUriInput(trimmed);
    const pctDecoded = safePercentDecode(uriDecoded !== trimmed ? uriDecoded : trimmed);
    const reDecoded = decodeFileUriInput(pctDecoded);
    let slashNorm = reDecoded
      .replace(/\\/g, "/")
      .replace(/^\/([a-zA-Z]:\/)/, "$1")
      .replace(/^\/+(?=~(?:\/|$))/, "");
    if (this.platform !== "win32") {
      slashNorm = slashNorm.replace(/^[a-zA-Z]:(?=~(?:\/|$))/, "");
    }
    const expanded =
      slashNorm === "~"
        ? this.home
        : slashNorm.startsWith("~/")
          ? join(this.home, slashNorm.slice(2))
          : reDecoded;
    const ctx = this.policyContext(workspace);
    if (
      !allowPrivate &&
      (isSensitivePath(trimmed) ||
        isPrivatePath(trimmed, ctx) ||
        isSensitivePath(reDecoded) ||
        isPrivatePath(reDecoded, ctx))
    ) {
      throw new Error(`Snapshot refused: "${rawPath}" is a private or sensitive path.`);
    }
    const wsRaw = resolve(workspace ?? process.cwd());
    const wsCanon = await canonical(wsRaw);
    let candidatePath: string;
    if (isAbsolute(expanded)) {
      candidatePath = expanded;
    } else {
      const base = wsCanon === "/" ? "" : wsCanon.replace(/[/\\]+$/, "");
      candidatePath = `${base}/${expanded}`;
    }
    const absRaw = resolve(candidatePath);
    const rawLstat = await lstat(absRaw).catch(() => null);
    if (rawLstat?.isSymbolicLink()) {
      throw new Error(`Snapshot refused: target "${absRaw}" is a symbolic link.`);
    }

    if (!isAbsolute(expanded)) {
      let cur = wsCanon;
      for (const part of expanded.split(/[/\\]+/).filter(Boolean)) {
        if (part === ".") continue;
        if (part === "..") {
          cur = dirname(cur);
          continue;
        }
        cur = join(cur, part);
        const st = await lstat(cur).catch(() => null);
        if (st?.isSymbolicLink() && !(await isDarwinRootSystemSymlink(cur))) {
          throw new Error(`Snapshot refused: target "${absRaw}" traverses a symbolic link.`);
        }
      }
    }

    // Reject any symlink component from workspace (resolved once) down to absRaw, or from
    // filesystem root down to absRaw if target lies outside workspace.
    const relFromWsRaw = relative(wsRaw, absRaw);
    const relFromWsCanon = relative(wsCanon, absRaw);
    const insideWsRaw =
      relFromWsRaw === "" || (!relFromWsRaw.startsWith("..") && !isAbsolute(relFromWsRaw));
    const insideWsCanon =
      relFromWsCanon === "" || (!relFromWsCanon.startsWith("..") && !isAbsolute(relFromWsCanon));
    if (insideWsRaw && relFromWsRaw !== "") {
      if (await hasSymlinkComponent(wsCanon, relFromWsRaw)) {
        throw new Error(`Snapshot refused: target "${absRaw}" traverses a symbolic link.`);
      }
    } else if (insideWsCanon && relFromWsCanon !== "") {
      if (await hasSymlinkComponent(wsCanon, relFromWsCanon)) {
        throw new Error(`Snapshot refused: target "${absRaw}" traverses a symbolic link.`);
      }
    } else if (!insideWsRaw && !insideWsCanon) {
      const fsRoot = parse(absRaw).root;
      const relFromRoot = relative(fsRoot, absRaw);
      if (relFromRoot && relFromRoot !== "." && (await hasSymlinkComponent(fsRoot, relFromRoot))) {
        throw new Error(`Snapshot refused: target "${absRaw}" traverses a symbolic link.`);
      }
    }

    const resolved = await canonical(candidatePath);
    if (isBroadPath(absRaw, this.home) || isBroadPath(resolved, this.home)) {
      throw new Error(`Snapshot refused: "${resolved}" is a broad system or home directory.`);
    }
    if (
      !allowPrivate &&
      (isSensitivePath(absRaw) ||
        isSensitivePath(resolved) ||
        isPrivatePath(absRaw, ctx) ||
        isPrivatePath(resolved, ctx))
    ) {
      throw new Error(`Snapshot refused: "${resolved}" is a private or sensitive path.`);
    }
    if (isAbsolute(expanded)) return absRaw;
    const wsRoot = parse(wsRaw).root;
    const wsRelFromRoot = relative(wsRoot, wsRaw);
    const wsHasUserSymlink =
      Boolean(wsRelFromRoot) &&
      wsRelFromRoot !== "." &&
      (await hasSymlinkComponent(wsRoot, wsRelFromRoot));
    return wsHasUserSymlink ? resolved : resolve(wsRaw, expanded);
  }

  private async copyWithCow(src: string, dst: string): Promise<{ usedReflink: boolean; usedApfsClone: boolean }> {
    await mkdir(dirname(dst), { recursive: true, mode: 0o700 });
    if (this.platform === "darwin") {
      try {
        await this.exec("cp", ["-c", src, dst], { timeoutMs: 5000 });
        return { usedReflink: false, usedApfsClone: true };
      } catch {
        // Fallback to standard copyFile below.
      }
    }
    if (this.platform === "linux") {
      try {
        await copyFile(src, dst, fsConstants.COPYFILE_FICLONE_FORCE);
        return { usedReflink: true, usedApfsClone: false };
      } catch {
        // Not on Btrfs/XFS or cross-filesystem; fall back cleanly.
      }
    }
    await copyFile(src, dst);
    return { usedReflink: false, usedApfsClone: false };
  }

  private async tryNativeDirectorySnapshot(
    targetDir: string,
    snapshotDir: string,
    snapshotId: string,
  ): Promise<{ backend: SnapshotBackend; nativeRef: string } | null> {
    if (!this.enableNativeSnapshots) return null;

    if (this.platform === "linux") {
      // 1. Btrfs subvolume snapshot (only succeeds if targetDir is an actual Btrfs subvolume and permitted).
      try {
        await this.exec("btrfs", ["subvolume", "show", targetDir], { timeoutMs: 3000 });
        const snapSubvol = join(snapshotDir, "native-subvol");
        await this.exec("btrfs", ["subvolume", "snapshot", "-r", targetDir, snapSubvol], {
          timeoutMs: 8000,
        });
        return { backend: "btrfs-subvolume", nativeRef: snapSubvol };
      } catch {
        // Not a subvolume or unprivileged; try snapper next.
      }

      // 2. Snapper CLI if a matching non-root config exists and succeeds unprivileged.
      try {
        const list = await this.exec("snapper", ["--no-dbus", "list-configs"], { timeoutMs: 3000 });
        const lines = list.stdout.split(/\r?\n/).slice(2);
        for (const line of lines) {
          const parts = line.split("|").map((s) => s.trim());
          const cfgName = parts[0];
          const subvol = parts[1];
          if (!cfgName || !subvol || subvol === "/") continue;
          if (isInside(targetDir, subvol)) {
            const created = await this.exec(
              "snapper",
              ["--no-dbus", "-c", cfgName, "create", "--print-number", "--description", snapshotId],
              { timeoutMs: 5000 },
            );
            const snapNum = created.stdout.trim();
            if (/^\d+$/.test(snapNum)) {
              return { backend: "snapper", nativeRef: `${cfgName}:${snapNum}` };
            }
          }
        }
      } catch {
        // Snapper unavailable or unprivileged.
      }
      return null;
    }

    if (this.platform === "darwin") {
      try {
        const out = await this.exec("tmutil", ["localsnapshot"], { timeoutMs: 8000 });
        const ref = out.stdout.trim() || `tmutil:${snapshotId}`;
        return { backend: "apfs-tmutil", nativeRef: ref };
      } catch {
        return null;
      }
    }

    if (this.platform === "win32") {
      const vol = await detectWindowsRefsVolume(targetDir, this.exec, "win32");
      const srcDrive = extractWindowsDriveLetter(targetDir);
      const dstDrive = extractWindowsDriveLetter(snapshotDir);
      if (vol?.isReFS && vol.supportsBlockCloning && srcDrive && dstDrive && srcDrive === dstDrive) {
        try {
          const refsBackupDir = join(snapshotDir, "native-refs");
          const contract = buildRefsCloneContract(targetDir, refsBackupDir, vol);
          await this.exec(contract.program, contract.args, { timeoutMs: 15_000 });
          return { backend: "refs-clone", nativeRef: refsBackupDir };
        } catch {
          // Fall through to VSS or CoW journal.
        }
      }
      if (this.enableVss) {
        try {
          const vss = buildVssShadowCreateContract(targetDir);
          const out = await this.exec(vss.program, vss.args, { timeoutMs: 15_000 });
          const shadowId = out.stdout.trim() || `vss:${snapshotId}`;
          return { backend: "vss", nativeRef: shadowId };
        } catch {
          // Fall back to CoW journal.
        }
      }
    }

    return null;
  }

  private async collectDirectoryInventory(
    dirPath: string,
    snapshotRootCanonical: string,
    options: { copyLimit?: number; byteLimit?: number; maxInventory?: number } = {},
  ): Promise<{
    files: { relPath: string; absPath: string; sizeBytes: number; mode: number }[];
    allRelPaths: string[];
    truncated: boolean;
    inventoryTruncated: boolean;
  }> {
    const copyLimit = options.copyLimit ?? this.maxFilesPerDir;
    const byteLimit = options.byteLimit ?? this.maxTotalBytesPerDir;
    const maxInventory = options.maxInventory ?? MAX_INVENTORY_ENTRIES;
    const rootCanon = await canonical(dirPath);
    const files: { relPath: string; absPath: string; sizeBytes: number; mode: number }[] = [];
    const allRelPaths: string[] = [];
    const queue: string[] = [""];
    let totalBytes = 0;
    let truncated = false;
    let inventoryTruncated = false;

    while (queue.length > 0) {
      const relDir = queue.shift();
      if (relDir === undefined) break;
      const absDir = relDir === "" ? rootCanon : join(rootCanon, relDir);
      const entries = await readdir(absDir, { withFileTypes: true }).catch(() => []);
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const abs = join(absDir, entry.name);
        if (!isInside(abs, rootCanon)) continue;
        if (isInside(abs, snapshotRootCanonical)) continue;
        const rel = relDir === "" ? entry.name : posix.join(relDir, entry.name);
        if (entry.isDirectory()) {
          if (this.ignoreDirNames.has(entry.name)) continue;
          queue.push(rel);
        } else if (entry.isFile()) {
          if (allRelPaths.length >= maxInventory) {
            inventoryTruncated = true;
            truncated = true;
            break;
          }
          allRelPaths.push(rel);
          if (copyLimit <= 0) continue;
          if (files.length >= copyLimit) {
            truncated = true;
            continue;
          }
          const st = await lstat(abs).catch(() => null);
          if (!st || st.isSymbolicLink() || !st.isFile()) continue;
          if (totalBytes + st.size > byteLimit) {
            truncated = true;
            continue;
          }
          totalBytes += st.size;
          files.push({
            relPath: rel,
            absPath: abs,
            sizeBytes: st.size,
            mode: st.mode & 0o777,
          });
        }
      }
      if (inventoryTruncated) break;
    }
    return { files, allRelPaths, truncated, inventoryTruncated };
  }

  async capturePreChange(req: CapturePreChangeRequest): Promise<SnapshotRecord> {
    const snapshotId = `snap-${this.now().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
    const snapshotDir = join(this.snapshotRoot, snapshotId);
    const filesBackupDir = join(snapshotDir, "files");
    await mkdir(filesBackupDir, { recursive: true, mode: 0o700 });
    const snapshotRootCanonical = await canonical(this.snapshotRoot);

    const uniqueRawPaths = [...new Set(req.paths.map((p) => p.trim()).filter(Boolean))];
    if (uniqueRawPaths.length === 0) {
      throw new Error("Snapshot capture requires at least one target path.");
    }

    let backend: SnapshotBackend = "cow-journal";
    let nativeRef: string | undefined;
    let sawReflink = false;
    let sawApfsClone = false;
    const targets: SnapshotTargetEntry[] = [];

    for (let idx = 0; idx < uniqueRawPaths.length; idx += 1) {
      const raw = uniqueRawPaths[idx];
      if (!raw) continue;
      const resolved = await this.assertSafeTarget(raw, req.workspace, req.allowPrivate === true);
      const lInfo = await lstat(resolved).catch(() => null);

      if (!lInfo) {
        targets.push({
          path: resolved,
          existedBefore: false,
          kind: "missing",
          sha256Before: null,
          sizeBytes: null,
          mode: null,
          backupRelPath: null,
        });
        continue;
      }

      if (lInfo.isSymbolicLink()) {
        throw new Error(`Snapshot refused: target "${resolved}" is a symbolic link.`);
      }

      if (lInfo.isFile()) {
        const backupRelPath = `files/t${idx}`;
        const backupAbs = join(snapshotDir, backupRelPath);
        const cloneInfo = await this.copyWithCow(resolved, backupAbs);
        if (cloneInfo.usedReflink) sawReflink = true;
        if (cloneInfo.usedApfsClone) sawApfsClone = true;
        const hash = await sha256File(backupAbs);
        targets.push({
          path: resolved,
          existedBefore: true,
          kind: "file",
          sha256Before: hash,
          sizeBytes: lInfo.size,
          mode: lInfo.mode & 0o777,
          backupRelPath,
        });
        continue;
      }

      if (lInfo.isDirectory()) {
        if (!nativeRef) {
          const native = await this.tryNativeDirectorySnapshot(resolved, snapshotDir, snapshotId);
          if (native) {
            backend = native.backend;
            nativeRef = native.nativeRef;
          }
        }
        const inv = await this.collectDirectoryInventory(resolved, snapshotRootCanonical);
        const dirManifest: SnapshotDirFileEntry[] = [];
        for (let fIdx = 0; fIdx < inv.files.length; fIdx += 1) {
          const item = inv.files[fIdx];
          if (!item) continue;
          const backupRelPath = `files/d${idx}/${item.relPath}`;
          const backupAbs = join(snapshotDir, backupRelPath);
          const cloneInfo = await this.copyWithCow(item.absPath, backupAbs);
          if (cloneInfo.usedReflink) sawReflink = true;
          if (cloneInfo.usedApfsClone) sawApfsClone = true;
          const hash = await sha256File(backupAbs);
          dirManifest.push({
            relPath: item.relPath,
            sha256: hash,
            sizeBytes: item.sizeBytes,
            mode: item.mode,
            backupRelPath,
          });
        }
        targets.push({
          path: resolved,
          existedBefore: true,
          kind: "directory",
          sha256Before: null,
          sizeBytes: null,
          mode: lInfo.mode & 0o777,
          backupRelPath: null,
          dirManifest,
          ...(inv.truncated ? { dirTruncated: true } : {}),
          ...(inv.truncated && !inv.inventoryTruncated
            ? { dirPreExistingPaths: inv.allRelPaths }
            : {}),
          ...(inv.inventoryTruncated ? { dirInventoryTruncated: true } : {}),
        });
      }
    }

    if (backend === "cow-journal") {
      if (sawReflink) backend = "btrfs-reflink";
      else if (sawApfsClone) backend = "apfs-clone";
    }

    const record: SnapshotRecord = {
      snapshotId,
      createdAt: this.now().toISOString(),
      tool: req.tool,
      reason: req.reason,
      backend,
      ...(nativeRef ? { nativeRef } : {}),
      ...(req.workspace ? { workspace: await canonical(req.workspace) } : {}),
      targets,
    };

    await writeJsonAtomic(join(snapshotDir, "manifest.json"), record);
    return record;
  }

  async getSnapshot(snapshotId: string): Promise<SnapshotRecord | null> {
    assertValidSnapshotId(snapshotId);
    const manifestPath = join(this.snapshotRoot, snapshotId, "manifest.json");
    const raw = await readFile(manifestPath, "utf8").catch(() => null);
    if (!raw) return null;
    return JSON.parse(raw) as SnapshotRecord;
  }

  async listSnapshots(limit = 50): Promise<SnapshotRecord[]> {
    const dirs = await readdir(this.snapshotRoot, { withFileTypes: true }).catch(() => []);
    const records: SnapshotRecord[] = [];
    for (const d of dirs) {
      if (!d.isDirectory() || !SNAPSHOT_ID_RE.test(d.name)) continue;
      const rec = await this.getSnapshot(d.name).catch(() => null);
      if (rec) records.push(rec);
    }
    records.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return records.slice(0, Math.max(0, limit));
  }

  async undo(snapshotId: string): Promise<UndoResult> {
    assertValidSnapshotId(snapshotId);
    const prev = this.undoLocks.get(snapshotId) ?? Promise.resolve();
    const current = prev.catch(() => undefined).then(() => this.executeUndo(snapshotId));
    const lockTail = current.catch(() => undefined);
    this.undoLocks.set(snapshotId, lockTail);
    try {
      return await current;
    } finally {
      if (this.undoLocks.get(snapshotId) === lockTail) {
        this.undoLocks.delete(snapshotId);
      }
    }
  }

  private async executeUndo(snapshotId: string): Promise<UndoResult> {
    const snapshotDir = join(this.snapshotRoot, snapshotId);
    const manifestPath = join(snapshotDir, "manifest.json");
    const raw = await readFile(manifestPath, "utf8").catch(() => null);
    if (!raw) {
      return {
        ok: false,
        snapshotId,
        backend: "cow-journal",
        restoredPaths: [],
        removedPaths: [],
        skippedPaths: [],
        error: `Snapshot "${snapshotId}" not found.`,
      };
    }

    const record = JSON.parse(raw) as SnapshotRecord;
    if (record.undoneAt) {
      return {
        ok: false,
        snapshotId,
        backend: record.backend,
        restoredPaths: [],
        removedPaths: [],
        skippedPaths: [],
        error: `Snapshot "${snapshotId}" was already undone at ${record.undoneAt}.`,
      };
    }

    // Phase 1: Verify SHA-256 integrity of EVERY backup artifact before touching disk.
    for (const target of record.targets) {
      if (target.kind === "file") {
        if (!target.backupRelPath || !target.sha256Before) {
          return {
            ok: false,
            snapshotId,
            backend: record.backend,
            restoredPaths: [],
            removedPaths: [],
            skippedPaths: [],
            error: `Snapshot "${snapshotId}" is missing backup metadata for "${target.path}".`,
          };
        }
        const backupAbs = join(snapshotDir, target.backupRelPath);
        const actualHash = await sha256File(backupAbs).catch(() => null);
        if (actualHash !== target.sha256Before) {
          return {
            ok: false,
            snapshotId,
            backend: record.backend,
            restoredPaths: [],
            removedPaths: [],
            skippedPaths: [],
            error: `Snapshot backup integrity check failed for "${target.path}" (expected ${target.sha256Before}, got ${actualHash ?? "missing"}).`,
          };
        }
      } else if (target.kind === "directory") {
        for (const item of target.dirManifest ?? []) {
          const backupAbs = join(snapshotDir, item.backupRelPath);
          const actualHash = await sha256File(backupAbs).catch(() => null);
          if (actualHash !== item.sha256) {
            return {
              ok: false,
              snapshotId,
              backend: record.backend,
              restoredPaths: [],
              removedPaths: [],
              skippedPaths: [],
              error: `Snapshot directory backup integrity check failed for "${item.relPath}" (expected ${item.sha256}, got ${actualHash ?? "missing"}).`,
            };
          }
        }
      }
    }

    const restoredPaths: string[] = [];
    const removedPaths: string[] = [];
    const skippedPaths: { path: string; reason: string }[] = [];
    const snapshotRootCanonical = await canonical(this.snapshotRoot);

    // Phase 2: Perform atomic restoration & cleanup.
    for (const target of record.targets) {
      if (target.kind === "missing") {
        if (await hasAncestorSymlink(target.path, record.workspace)) {
          skippedPaths.push({
            path: target.path,
            reason: "Target path traverses a symbolic link; refused removal.",
          });
          continue;
        }
        const cur = await lstat(target.path).catch(() => null);
        if (!cur) continue;
        if (cur.isSymbolicLink() || cur.isDirectory()) {
          skippedPaths.push({
            path: target.path,
            reason: cur.isSymbolicLink()
              ? "Target became a symlink; refused removal."
              : "Target became a directory; refused recursive removal.",
          });
          continue;
        }
        await rm(target.path, { force: true });
        removedPaths.push(target.path);
        continue;
      }

      if (target.kind === "file") {
        if (!target.backupRelPath) {
          skippedPaths.push({ path: target.path, reason: "Missing backup path." });
          continue;
        }
        if (await hasAncestorSymlink(target.path, record.workspace)) {
          skippedPaths.push({
            path: target.path,
            reason: "Target path traverses a symbolic link; refused overwrite.",
          });
          continue;
        }
        const cur = await lstat(target.path).catch(() => null);
        if (cur?.isSymbolicLink()) {
          skippedPaths.push({ path: target.path, reason: "Target is a symbolic link; refused overwrite." });
          continue;
        }
        if (cur?.isDirectory()) {
          await rm(target.path, { recursive: true, force: true });
        }
        const backupAbs = join(snapshotDir, target.backupRelPath);
        await mkdir(dirname(target.path), { recursive: true });
        const tmpDst = `${target.path}.astra-undo-${process.pid}.${randomUUID()}.tmp`;
        try {
          await copyFile(backupAbs, tmpDst);
          if (target.mode !== null) {
            await chmod(tmpDst, target.mode).catch(() => undefined);
          }
          await rename(tmpDst, target.path);
        } catch (err) {
          await rm(tmpDst, { force: true }).catch(() => undefined);
          throw err;
        }
        restoredPaths.push(target.path);
        continue;
      }

      if (target.kind === "directory") {
        if (await hasAncestorSymlink(target.path, record.workspace)) {
          skippedPaths.push({
            path: target.path,
            reason: "Target directory path traverses a symbolic link; refused overwrite.",
          });
          continue;
        }
        const dirInfo = await lstat(target.path).catch(() => null);
        if (dirInfo?.isSymbolicLink()) {
          skippedPaths.push({
            path: target.path,
            reason: "Target directory became a symbolic link; refused overwrite.",
          });
          continue;
        }
        if (dirInfo && !dirInfo.isDirectory()) {
          await rm(target.path, { force: true });
        }
        if (!dirInfo || !dirInfo.isDirectory()) {
          await mkdir(target.path, { recursive: true });
        }
        const expectedByRel = new Map(
          (target.dirManifest ?? []).map((entry) => [entry.relPath, entry]),
        );

        // Remove files added inside the directory after the snapshot.
        // If directory capture was truncated without a complete pre-existing inventory,
        // skip deleting extra files so uncaptured pre-existing files are never lost.
        if (
          target.dirInventoryTruncated ||
          (target.dirTruncated && !target.dirPreExistingPaths)
        ) {
          skippedPaths.push({
            path: target.path,
            reason:
              "Directory capture was truncated without full inventory; skipped deleting added files to protect pre-existing files.",
          });
        } else {
          const knownPreExisting = new Set<string>([
            ...expectedByRel.keys(),
            ...(target.dirPreExistingPaths ?? []),
          ]);
          const curInv = await this.collectDirectoryInventory(
            target.path,
            snapshotRootCanonical,
            { copyLimit: 0, byteLimit: 0, maxInventory: MAX_INVENTORY_ENTRIES },
          );
          for (const relPath of curInv.allRelPaths) {
            if (!knownPreExisting.has(relPath)) {
              const absPath = join(target.path, relPath);
              await rm(absPath, { force: true });
              removedPaths.push(absPath);
            }
          }
        }

        // Restore all files captured in dirManifest.
        for (const item of target.dirManifest ?? []) {
          const dstPath = join(target.path, item.relPath);
          if (await hasSymlinkComponent(target.path, item.relPath)) {
            skippedPaths.push({
              path: dstPath,
              reason: "Destination path traverses a symbolic link; refused overwrite.",
            });
            continue;
          }
          const cur = await lstat(dstPath).catch(() => null);
          if (cur?.isSymbolicLink()) {
            skippedPaths.push({ path: dstPath, reason: "Destination is a symbolic link; refused overwrite." });
            continue;
          }
          if (cur?.isDirectory()) {
            await rm(dstPath, { recursive: true, force: true });
          }
          const backupAbs = join(snapshotDir, item.backupRelPath);
          await mkdir(dirname(dstPath), { recursive: true });
          const tmpDst = `${dstPath}.astra-undo-${process.pid}.${randomUUID()}.tmp`;
          try {
            await copyFile(backupAbs, tmpDst);
            await chmod(tmpDst, item.mode).catch(() => undefined);
            await rename(tmpDst, dstPath);
          } catch (err) {
            await rm(tmpDst, { force: true }).catch(() => undefined);
            throw err;
          }
          restoredPaths.push(dstPath);
        }
      }
    }

    const undoneAt = this.now().toISOString();
    const updated: SnapshotRecord = {
      ...record,
      undoneAt,
    };
    await writeJsonAtomic(manifestPath, updated);

    this.actionLog?.add({
      at: undoneAt,
      tool: "snapshot_undo",
      detail: `Undid ${snapshotId} (restored ${restoredPaths.length}, removed ${removedPaths.length})`,
      outcome: skippedPaths.length === 0 ? "done" : "done",
      asked: true,
      by: "her",
      snapshotId,
    });

    return {
      ok: true,
      snapshotId,
      backend: record.backend,
      restoredPaths,
      removedPaths,
      skippedPaths,
    };
  }
}
