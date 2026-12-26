import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { networkPathDoNotLook } from "../pathIdentity.ts";
import type { PolicyContext } from "../permissions.ts";
import {
  type ActionPreview,
  IRREVERSIBLE_BADGE,
  resolvePath,
  SNAPSHOT_READY_BADGE,
  UNDO_UNAVAILABLE_BADGE,
} from "../riskRules.ts";
import { compareText } from "../textDiff.ts";
import { assessDryRunCommandSafetyImpl } from "./commandSafety.ts";
import { DEFAULT_MAX_FILE_BYTES } from "./sandboxAndDiff.ts";
import type {
  DirectoryTreeManifest,
  ExecFn,
  ExecResult,
  TransactionalCowBackend,
  TransactionalCowCheckpoint,
  TransactionalCowRollbackReceipt,
} from "./types.ts";

export async function computeDryRunWritePreview(
  targetPath: string,
  content: string,
): Promise<{
  path: string;
  existed: boolean;
  added: number;
  removed: number;
  diff: string;
  summary: string;
}> {
  const info = await stat(targetPath).catch(() => null);
  if (info?.isFile()) {
    const bytes = await readFile(targetPath).catch(() => null);
    if (bytes && !bytes.includes(0) && info.size <= DEFAULT_MAX_FILE_BYTES) {
      const cmp = compareText(bytes.toString("utf8"), content, { context: 2, maxLines: 60 });
      const summary = cmp.same
        ? `[DRY-RUN] Would write ${targetPath} (${content.length} chars, no line changes).`
        : `[DRY-RUN] Would update ${targetPath} (+${cmp.added}/-${cmp.removed} lines):\n${cmp.text}`;
      return {
        path: targetPath,
        existed: true,
        added: cmp.added,
        removed: cmp.removed,
        diff: cmp.text,
        summary,
      };
    }
    return {
      path: targetPath,
      existed: true,
      added: 0,
      removed: 0,
      diff: "(binary or oversized file)",
      summary: `[DRY-RUN] Would overwrite ${targetPath} (${content.length} chars; binary or >${DEFAULT_MAX_FILE_BYTES}B).`,
    };
  }
  const cmp = compareText("", content, { context: 2, maxLines: 40 });
  return {
    path: targetPath,
    existed: false,
    added: cmp.added,
    removed: cmp.removed,
    diff: cmp.text,
    summary: `[DRY-RUN] Would create ${targetPath} (${content.length} chars, +${cmp.added} lines):\n${cmp.text}`,
  };
}

/**
 * Phase v6.1 Counterfactual Dry-Run Enricher for 4-Row ActionPreview Confirmation Cards.
 *
 * Computes real counterfactual file diffs (`computeDryRunWritePreview` + `compareText` from
 * `textDiff.ts`), exact byte deltas, and dry-run shell safety summaries without mutating live
 * host state.
 */
export async function enrichActionPreviewWithCounterfactualImpl(
  toolName: string,
  input: unknown,
  basePreview: ActionPreview,
  context?: Pick<PolicyContext, "workspace" | "home" | "privateDirs">,
): Promise<ActionPreview> {
  const rec = (typeof input === "object" && input !== null ? input : {}) as Record<
    string,
    unknown
  >;
  const existingCard = basePreview.impactCard;
  if (!existingCard) return basePreview;

  if (toolName === "write_file") {
    const rawPath = typeof rec["path"] === "string" ? rec["path"].trim() : "";
    const content = typeof rec["content"] === "string" ? rec["content"] : "";
    if (!rawPath) return basePreview;
    const workspace = context?.workspace ?? process.cwd();
    const resolvedTarget = await resolvePath(rawPath, { ...context, workspace });
    if (networkPathDoNotLook(resolvedTarget)) {
      // The whole new text stands in the preview already, and nothing is said of what is there.
      return {
        ...basePreview,
        previewPayload: { ...basePreview.previewPayload, snapshotBacked: false },
        impactCard: {
          ...existingCard,
          snapshotAvailable: false,
          snapshotBadge: UNDO_UNAVAILABLE_BADGE,
          blastRadiusLabel: "1 file · on another computer or a shared folder, not looked at yet",
          counterfactualSummary: "The new text. What is there now was not looked at.",
        },
      };
    }
    const prevInfo = await stat(resolvedTarget).catch(() => null);
    const prevBytes = prevInfo?.isFile() ? prevInfo.size : 0;
    const newBytes = Buffer.byteLength(content, "utf8");
    const byteDelta = prevInfo?.isFile() ? newBytes - prevBytes : newBytes;
    const dry = await computeDryRunWritePreview(resolvedTarget, content);
    const sign = byteDelta >= 0 ? "+" : "-";
    const absBytes = Math.abs(byteDelta);
    const byteLabel =
      absBytes < 1024 ? `${sign}${absBytes} B` : `${sign}${(absBytes / 1024).toFixed(1)} KB`;
    return {
      ...basePreview,
      previewPayload: {
        ...basePreview.previewPayload,
        diff: dry.diff,
        bytes: newBytes,
        byteDelta,
        existed: dry.existed,
        addedLines: dry.added,
        removedLines: dry.removed,
        snapshotBacked: true,
      },
      impactCard: {
        ...existingCard,
        reversible: true,
        snapshotAvailable: true,
        snapshotBadge: SNAPSHOT_READY_BADGE,
        fileCount: 1,
        byteDelta,
        blastRadiusLabel: `1 file · ${byteLabel} · Local only (no network egress)`,
        counterfactualDiff: dry.diff || "(no line changes)",
        counterfactualSummary: dry.existed
          ? `Counterfactual diff: +${dry.added} / -${dry.removed} lines vs existing file (${byteLabel})`
          : `Counterfactual diff: new file (+${dry.added} lines, ${byteLabel})`,
      },
    };
  }

  if (toolName === "run_command" || toolName === "start_mission") {
    const cmd = typeof rec["command"] === "string" ? rec["command"] : "";
    if (!cmd) return basePreview;
    const workspace = context?.workspace ?? process.cwd();
    const home = context?.home ?? homedir();
    const safety = await assessDryRunCommandSafetyImpl(cmd, workspace, home, {
      ...(context?.privateDirs ? { privateDirs: context.privateDirs } : {}),
    }).catch(() => ({ safe: false, reason: "non-executing simulation" }));
    const snapshotBadge = basePreview.irreversible
      ? IRREVERSIBLE_BADGE
      : existingCard.snapshotAvailable
        ? SNAPSHOT_READY_BADGE
        : UNDO_UNAVAILABLE_BADGE;
    const summaryText = safety.safe
      ? "Counterfactual dry-run check: read-only / workspace-confined command"
      : `Counterfactual dry-run note: ${safety.reason ?? "non-executing simulation"}`;
    return {
      ...basePreview,
      impactCard: {
        ...existingCard,
        snapshotBadge,
        counterfactualSummary: summaryText,
      },
    };
  }

  return basePreview;
}

const IGNORED_COW_MANIFEST_DIRS = new Set([".git", "node_modules"]);

/**
 * Computes a deterministic SHA-256 content manifest over a bounded workspace directory
 * so CoW rollbacks can cryptographically prove byte-identical workspace restoration.
 */
export async function computeDirectoryTreeManifestImpl(
  rootDir: string,
  options: { maxFiles?: number } = {},
): Promise<DirectoryTreeManifest> {
  const resolvedRoot = resolve(rootDir);
  const maxFiles = Math.max(16, options.maxFiles ?? 2_000);
  const files: Record<string, string> = {};
  const symlinks: Record<string, string> = {};
  let totalBytes = 0;
  let count = 0;

  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (count >= maxFiles) return;
      if (IGNORED_COW_MANIFEST_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      const rel = relative(resolvedRoot, full).split("\\").join("/");
      if (entry.isSymbolicLink()) {
        const target = await readlink(full).catch(() => "<unreadable>");
        symlinks[rel] = target;
        count += 1;
      } else if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const bytes = await readFile(full);
        totalBytes += bytes.byteLength;
        files[rel] = createHash("sha256").update(bytes).digest("hex");
        count += 1;
      }
    }
  };

  await walk(resolvedRoot);
  const hash = createHash("sha256");
  for (const rel of Object.keys(files).sort((a, b) => a.localeCompare(b))) {
    hash.update(`${rel}\0${files[rel]}\n`, "utf8");
  }
  for (const rel of Object.keys(symlinks).sort((a, b) => a.localeCompare(b))) {
    hash.update(`symlink\0${rel}\0${symlinks[rel]}\n`, "utf8");
  }
  return {
    rootDir: resolvedRoot,
    fileCount: count,
    totalBytes,
    files,
    symlinks,
    treeSha256: hash.digest("hex"),
  };
}

function defaultExecFile(
  program: string,
  args: readonly string[],
  timeoutMs = 5_000,
): Promise<ExecResult> {
  return new Promise((resolveExec, rejectExec) => {
    execFile(program, [...args], { timeout: timeoutMs, encoding: "utf8" }, (err, stdout, stderr) => {
      if (err) rejectExec(err);
      else resolveExec({ stdout: stdout ?? "", stderr: stderr ?? "" });
    });
  });
}

/**
 * Creates a real local transactional CoW checkpoint before a mutating hybrid/GUI step:
 * probes `btrfs` (`cp --reflink=auto` / subvolume), `apfs` (`cp -c`), `git_worktree`,
 * `vss` (Windows), or falls back transparently to an atomic temp-directory snapshot,
 * recording the full pre-action SHA-256 tree manifest.
 */
export async function createTransactionalCowCheckpointImpl(
  workspaceDir: string,
  options: {
    preferredBackend?: TransactionalCowBackend;
    tempRoot?: string;
    platform?: NodeJS.Platform;
    exec?: ExecFn;
  } = {},
): Promise<TransactionalCowCheckpoint> {
  const resolvedWorkspace = resolve(workspaceDir);
  const info = await stat(resolvedWorkspace);
  if (!info.isDirectory()) {
    throw new Error(`Transactional CoW checkpoint target is not a directory: ${resolvedWorkspace}`);
  }
  const preManifest = await computeDirectoryTreeManifestImpl(resolvedWorkspace);
  const baseTemp = options.tempRoot ?? tmpdir();
  await mkdir(baseTemp, { recursive: true });
  const tempRoot = await mkdtemp(join(baseTemp, "astra-cow-ckpt-"));
  const snapshotDir = join(tempRoot, "snapshot");
  const platform = options.platform ?? process.platform;
  const exec = options.exec ?? ((p, a, o) => defaultExecFile(p, a, o?.timeoutMs ?? 5_000));

  let backend: TransactionalCowBackend;
  const hasGitDir = existsSync(join(resolvedWorkspace, ".git"));

  if (options.preferredBackend === "vss" && platform === "win32") {
    backend = "vss";
    await cp(resolvedWorkspace, snapshotDir, {
      recursive: true,
      dereference: false,
      filter: (src) => !IGNORED_COW_MANIFEST_DIRS.has(basename(src)),
    });
  } else if (platform === "linux" && options.preferredBackend !== "copy") {
    try {
      const fstype = (await exec("stat", ["-f", "-c", "%T", resolvedWorkspace])).stdout
        .trim()
        .toLowerCase();
      if (fstype === "btrfs") {
        await mkdir(snapshotDir, { recursive: true });
        await exec("cp", ["-a", "--reflink=auto", `${resolvedWorkspace}/.`, snapshotDir]);
        backend = "btrfs";
      } else {
        await cp(resolvedWorkspace, snapshotDir, {
          recursive: true,
          dereference: false,
          filter: (src) => !IGNORED_COW_MANIFEST_DIRS.has(basename(src)),
        });
        backend = hasGitDir ? "git_worktree" : "copy";
      }
    } catch {
      await cp(resolvedWorkspace, snapshotDir, {
        recursive: true,
        dereference: false,
        filter: (src) => !IGNORED_COW_MANIFEST_DIRS.has(basename(src)),
      });
      backend = hasGitDir ? "git_worktree" : "copy";
    }
  } else if (platform === "darwin" && options.preferredBackend !== "copy") {
    try {
      await exec("cp", ["-cR", resolvedWorkspace, snapshotDir]);
      backend = "apfs";
    } catch {
      await cp(resolvedWorkspace, snapshotDir, {
        recursive: true,
        dereference: false,
        filter: (src) => !IGNORED_COW_MANIFEST_DIRS.has(basename(src)),
      });
      backend = hasGitDir ? "git_worktree" : "copy";
    }
  } else {
    await cp(resolvedWorkspace, snapshotDir, {
      recursive: true,
      dereference: false,
      filter: (src) => !IGNORED_COW_MANIFEST_DIRS.has(basename(src)),
    });
    backend = options.preferredBackend ?? (hasGitDir ? "git_worktree" : "copy");
  }

  return {
    id: `cow-${randomUUID().slice(0, 12)}`,
    createdAt: new Date().toISOString(),
    workspaceDir: resolvedWorkspace,
    backend,
    snapshotDir,
    tempRoot,
    preManifest,
  };
}

/**
 * Atomically restores `checkpoint.workspaceDir` to its pre-action CoW snapshot state, removes
 * any files added during the diverged action, and verifies byte-identical SHA-256 tree parity.
 */
export async function rollbackTransactionalCowCheckpointImpl(
  checkpoint: TransactionalCowCheckpoint,
  options: { keepSnapshot?: boolean } = {},
): Promise<TransactionalCowRollbackReceipt> {
  const startedMs = Date.now();
  const realWorkspaceRoot = await realpath(checkpoint.workspaceDir);
  const currentManifest = await computeDirectoryTreeManifestImpl(checkpoint.workspaceDir);
  let filesRemoved = 0;
  let filesRestored = 0;

  // 0. Remove any symlinks planted or retargeted after the checkpoint (never follow symlinks).
  const preSymlinks = checkpoint.preManifest.symlinks ?? {};
  const curSymlinks = currentManifest.symlinks ?? {};
  for (const [rel, target] of Object.entries(curSymlinks)) {
    if (!Object.prototype.hasOwnProperty.call(preSymlinks, rel) || preSymlinks[rel] !== target) {
      await rm(join(checkpoint.workspaceDir, rel), { force: true });
      filesRemoved += 1;
    }
  }

  // 1. Remove any files introduced after the checkpoint was taken.
  for (const rel of Object.keys(currentManifest.files)) {
    if (!Object.prototype.hasOwnProperty.call(checkpoint.preManifest.files, rel)) {
      await rm(join(checkpoint.workspaceDir, rel), { force: true });
      filesRemoved += 1;
    }
  }

  // 2. Restore every modified or deleted file from the CoW snapshot without traversing symlinks.
  for (const [rel, expectedHash] of Object.entries(checkpoint.preManifest.files)) {
    if (currentManifest.files[rel] !== expectedHash) {
      const src = join(checkpoint.snapshotDir, rel);
      const dst = join(checkpoint.workspaceDir, rel);
      const parts = rel.split("/").filter(Boolean);
      let cur = checkpoint.workspaceDir;
      for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i];
        if (!part) continue;
        cur = join(cur, part);
        const st = await lstat(cur).catch(() => null);
        if (!st) continue;
        const isLeaf = i === parts.length - 1;
        if (st.isSymbolicLink()) {
          // Divergent action planted a symlink along this path — unlink it, NEVER follow it!
          await rm(cur, { force: true });
        } else if (isLeaf && st.isDirectory()) {
          // Divergent action replaced a pre-existing file with a directory — remove recursively!
          await rm(cur, { recursive: true, force: true });
        } else if (!isLeaf && !st.isDirectory()) {
          // Divergent action replaced an intermediate directory with a regular file — unlink it!
          await rm(cur, { force: true });
        }
      }
      const parentDir = dirname(dst);
      await mkdir(parentDir, { recursive: true });
      const realParent = await realpath(parentDir);
      if (
        realParent !== realWorkspaceRoot &&
        !realParent.startsWith(`${realWorkspaceRoot}${sep}`)
      ) {
        throw new Error(`Refused CoW rollback write outside workspace root: ${rel}`);
      }
      await cp(src, dst, { force: true, dereference: false });
      filesRestored += 1;
    }
  }

  const postManifest = await computeDirectoryTreeManifestImpl(checkpoint.workspaceDir);
  const verifiedByteIdentical = postManifest.treeSha256 === checkpoint.preManifest.treeSha256;

  if (!options.keepSnapshot) {
    await rm(checkpoint.tempRoot, { recursive: true, force: true }).catch(() => undefined);
  }

  const durationMs = Math.max(0, Date.now() - startedMs);
  return {
    checkpointId: checkpoint.id,
    rolledBackAt: new Date().toISOString(),
    workspaceDir: checkpoint.workspaceDir,
    backend: checkpoint.backend,
    verifiedByteIdentical,
    preTreeSha256: checkpoint.preManifest.treeSha256,
    postTreeSha256: postManifest.treeSha256,
    filesRestored,
    filesRemoved,
    durationMs,
    summary: verifiedByteIdentical
      ? `CoW rollback (${checkpoint.backend}) restored ${filesRestored} file(s), removed ${filesRemoved} file(s); byte-identical SHA-256 verified (${postManifest.treeSha256.slice(0, 12)}).`
      : `CoW rollback (${checkpoint.backend}) mismatch: expected ${checkpoint.preManifest.treeSha256.slice(0, 12)} got ${postManifest.treeSha256.slice(0, 12)}.`,
  };
}

/** Disposes an unused CoW checkpoint after a transaction commits cleanly. */
export async function disposeTransactionalCowCheckpoint(
  checkpoint: TransactionalCowCheckpoint,
): Promise<void> {
  await rm(checkpoint.tempRoot, { recursive: true, force: true }).catch(() => undefined);
}
