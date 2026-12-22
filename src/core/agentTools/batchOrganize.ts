import { lstat, mkdir, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import type { ChatSessionModelFunctions } from "node-llama-cpp";
import { defineChatSessionFunction } from "../toolFunction.ts";
import {
  arrangeWindows,
  CLIPBOARD_QUICK_ACTIONS,
  dispatchClipboardQuickAction,
  WINDOW_ARRANGE_PRESETS,
  type ClipboardQuickAction,
  type WindowArrangePreset,
} from "../desktopActions.ts";
import { renameReplacing } from "../durableFile.ts";
import { isNetworkPath } from "../pathIdentity.ts";
import { TOOLS, type PolicyContext } from "../permissions.ts";
import { isBroadPath, isPrivatePath, isSensitivePath } from "../riskRules.ts";
import { guardedImpl } from "./gate.ts";
import type {
  BatchOrganizeMove,
  BatchOrganizeOptions,
  BatchOrganizePlan,
  BatchOrganizeResult,
  BatchOrganizeScope,
  BatchOrganizeSkipped,
  BridgeOfficerToolDeps,
  ToolHost,
} from "./types.ts";

export const BATCH_ORGANIZE_SCOPES = ["downloads", "screenshots"] as const;

const BATCH_CATEGORY_BY_EXT: Readonly<Record<string, string>> = {
  ".png": "Images",
  ".jpg": "Images",
  ".jpeg": "Images",
  ".webp": "Images",
  ".gif": "Images",
  ".bmp": "Images",
  ".tif": "Images",
  ".tiff": "Images",
  ".heic": "Images",
  ".pdf": "Documents",
  ".doc": "Documents",
  ".docx": "Documents",
  ".odt": "Documents",
  ".rtf": "Documents",
  ".txt": "Documents",
  ".md": "Documents",
  ".csv": "Documents",
  ".xlsx": "Documents",
  ".xls": "Documents",
  ".pptx": "Documents",
  ".ppt": "Documents",
  ".epub": "Documents",
  ".zip": "Archives",
  ".tar": "Archives",
  ".gz": "Archives",
  ".tgz": "Archives",
  ".bz2": "Archives",
  ".xz": "Archives",
  ".7z": "Archives",
  ".rar": "Archives",
  ".mp3": "Audio",
  ".wav": "Audio",
  ".flac": "Audio",
  ".ogg": "Audio",
  ".m4a": "Audio",
  ".mp4": "Video",
  ".mkv": "Video",
  ".mov": "Video",
  ".webm": "Video",
  ".avi": "Video",
  ".deb": "Installers",
  ".rpm": "Installers",
  ".appimage": "Installers",
  ".dmg": "Installers",
  ".pkg": "Installers",
  ".msi": "Installers",
  ".exe": "Installers",
  ".json": "Data",
  ".yaml": "Data",
  ".yml": "Data",
  ".xml": "Data",
  ".toml": "Data",
  ".ts": "Code",
  ".js": "Code",
  ".py": "Code",
  ".rs": "Code",
  ".go": "Code",
};

const SECRET_FILENAME_RE =
  /(?:^|[._-])(?:env|dotenv|secret|secrets|key|keys|token|tokens|password|passwd|credential|credentials|vault|kdbx|pem|p12|pfx|id_rsa|id_ed25519|recovery)(?:$|[._-])/i;

function resolveBatchOrganizeDir(options: BatchOrganizeOptions): {
  dir: string;
  scope: BatchOrganizeScope | "custom";
} {
  const home = options.home ?? options.policyContext?.home ?? homedir();
  if (options.directory?.trim()) {
    return { dir: options.directory.trim(), scope: options.scope ?? "custom" };
  }
  const scope: BatchOrganizeScope = options.scope ?? "downloads";
  if (scope === "screenshots") {
    return { dir: join(home, "Pictures", "Screenshots"), scope };
  }
  return { dir: join(home, "Downloads"), scope };
}

function classifyBatchBucket(name: string, mtime: Date, scope: BatchOrganizeScope | "custom"): string {
  if (scope === "screenshots") {
    const year = mtime.getUTCFullYear();
    const month = String(mtime.getUTCMonth() + 1).padStart(2, "0");
    return `${year}-${month}`;
  }
  const ext = extname(name).toLowerCase();
  return BATCH_CATEGORY_BY_EXT[ext] ?? "Other";
}

function uniqueDestinationPath(
  destDir: string,
  fileName: string,
  reserved: Set<string>,
): string {
  const ext = extname(fileName);
  const stem = ext ? fileName.slice(0, -ext.length) : fileName;
  let candidate = join(destDir, fileName);
  let suffix = 1;
  while (reserved.has(candidate.toLowerCase())) {
    candidate = join(destDir, `${stem}-${suffix}${ext}`);
    suffix += 1;
  }
  reserved.add(candidate.toLowerCase());
  return candidate;
}

/**
 * Builds a deterministic, side-effect-free dry-run preview for safely organizing a
 * Downloads or Screenshots folder into clean category/date subfolders.
 * Rejects network shares, symlinks, hardlinks (`nlink !== 1`), hidden/secret files,
 * sensitive/private locations, and broad system/home roots.
 */
export async function planBatchOrganize(
  options: BatchOrganizeOptions = {},
): Promise<BatchOrganizePlan> {
  const { dir: rawDir, scope } = resolveBatchOrganizeDir(options);
  const fail = (reason: string, refused = true): BatchOrganizePlan => ({
    ok: false,
    ...(refused ? { refused: true } : {}),
    scope,
    rootDir: rawDir,
    dryRun: true,
    moves: [],
    skipped: [],
    summary: reason,
    reason,
  });

  if (!rawDir || rawDir.includes("\0")) {
    return fail("Refused empty or malformed folder path for batch_organize.");
  }
  if (isNetworkPath(rawDir, "win32") || isNetworkPath(rawDir)) {
    return fail("Refused batch_organize on a network or UNC share.");
  }

  const absDir = resolve(rawDir);
  const home = options.home ?? options.policyContext?.home ?? homedir();
  const effectivePolicy: PolicyContext = options.policyContext ?? {
    workspace: absDir,
    home,
  };
  if (
    isBroadPath(absDir, home) ||
    isSensitivePath(absDir) ||
    isPrivatePath(absDir, effectivePolicy) ||
    options.exclusionPolicy?.isExcluded({ path: absDir })
  ) {
    return fail(`Refused batch_organize target "${absDir}": broad, sensitive, private, or excluded folder.`);
  }

  let rootStat;
  try {
    rootStat = await lstat(absDir);
  } catch (err) {
    return fail(
      `Cannot inspect folder "${absDir}": ${err instanceof Error ? err.message : String(err)}`,
      false,
    );
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    return fail(`Refused batch_organize target "${absDir}": must be a real non-symlink directory.`);
  }

  const canonDir = await realpath(absDir);
  if (
    isNetworkPath(canonDir, "win32") ||
    isBroadPath(canonDir, home) ||
    isSensitivePath(canonDir) ||
    isPrivatePath(canonDir, effectivePolicy) ||
    options.exclusionPolicy?.isExcluded({ path: canonDir })
  ) {
    return fail(`Refused batch_organize target "${canonDir}": resolved directory is broad, private, or excluded.`);
  }

  const maxFiles = Math.max(1, Math.min(500, Math.trunc(options.maxFiles ?? 200)));
  const entries = await readdir(canonDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  const moves: BatchOrganizeMove[] = [];
  const skipped: BatchOrganizeSkipped[] = [];
  const reserved = new Set<string>();

  // Pre-seed existing files inside candidate category subfolders so we never clobber anything.
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.name.startsWith(".")) {
      const subPath = join(canonDir, entry.name);
      const subEntries = await readdir(subPath).catch(() => []);
      for (const child of subEntries) {
        reserved.add(join(subPath, child).toLowerCase());
      }
    }
  }

  for (const entry of entries) {
    const name = entry.name;
    const fullPath = join(canonDir, name);
    if (name.startsWith(".")) {
      skipped.push({ name, reason: "hidden dotfile" });
      continue;
    }
    const st = await lstat(fullPath).catch(() => null);
    if (!st) {
      skipped.push({ name, reason: "unreadable" });
      continue;
    }
    if (st.isDirectory()) {
      continue;
    }
    if (st.isSymbolicLink()) {
      skipped.push({ name, reason: "symlink refused" });
      continue;
    }
    if (!st.isFile()) {
      skipped.push({ name, reason: "non-regular file" });
      continue;
    }
    if (st.nlink !== 1) {
      skipped.push({ name, reason: `hard-linked file (nlink=${st.nlink}) refused` });
      continue;
    }
    if (
      SECRET_FILENAME_RE.test(name) ||
      isSensitivePath(fullPath) ||
      isPrivatePath(fullPath, effectivePolicy) ||
      options.exclusionPolicy?.isExcluded({ path: fullPath })
    ) {
      skipped.push({ name, reason: "sensitive or excluded file" });
      continue;
    }
    if (moves.length >= maxFiles) {
      skipped.push({ name, reason: `exceeds batch cap (${maxFiles})` });
      continue;
    }

    const category = classifyBatchBucket(name, st.mtime, scope);
    const destDir = join(canonDir, category);
    const destPath = uniqueDestinationPath(destDir, name, reserved);
    moves.push({
      from: fullPath,
      to: destPath,
      category,
      sizeBytes: st.size,
    });
  }

  const bucketCounts = new Map<string, number>();
  for (const move of moves) {
    bucketCounts.set(move.category, (bucketCounts.get(move.category) ?? 0) + 1);
  }
  const breakdown = [...bucketCounts.entries()]
    .map(([cat, count]) => `${cat}: ${count}`)
    .join(", ");

  const summary =
    moves.length === 0
      ? `[DRY-RUN] Nothing to organize in ${canonDir}${skipped.length > 0 ? ` (${skipped.length} skipped)` : ""}.`
      : `[DRY-RUN] Planned ${moves.length} file move(s) in ${canonDir} (${breakdown})${skipped.length > 0 ? `; ${skipped.length} skipped` : ""}. Pass dryRun: false with SnapshotUndo to apply.`;

  return {
    ok: true,
    scope,
    rootDir: canonDir,
    dryRun: true,
    moves,
    skipped,
    summary,
  };
}

/**
 * Executes a `batch_organize` operation (`O-7`).
 * - Defaults to `dryRun: true` (preview only, zero filesystem mutations).
 * - On `dryRun: false`, **FAILS CLOSED** if `snapshotUndo` is unavailable or if pre-change
 *   snapshot capture fails or is partial — guaranteeing every applied move has `SnapshotUndo` rollback.
 */
export async function executeBatchOrganize(
  options: BatchOrganizeOptions = {},
): Promise<BatchOrganizeResult> {
  const dryRun = options.dryRun !== false;
  const plan = await planBatchOrganize(options);
  if (!plan.ok) {
    return {
      ok: false,
      ...(plan.refused ? { refused: true } : {}),
      dryRun,
      scope: plan.scope,
      rootDir: plan.rootDir,
      moves: [],
      skipped: plan.skipped,
      movedCount: 0,
      failed: [],
      summary: plan.summary,
      reason: plan.reason,
    };
  }

  if (dryRun || plan.moves.length === 0) {
    return {
      ok: true,
      dryRun,
      scope: plan.scope,
      rootDir: plan.rootDir,
      moves: plan.moves,
      skipped: plan.skipped,
      movedCount: 0,
      failed: [],
      summary:
        plan.moves.length === 0
          ? `Nothing to organize in ${plan.rootDir}.`
          : plan.summary,
    };
  }

  // FAIL CLOSED if SnapshotUndo rollback protection is unavailable.
  const snapshotUndo = options.snapshotUndo;
  if (!snapshotUndo) {
    const reason =
      "Refused batch_organize apply: SnapshotUndo is unavailable; cannot move files without guaranteed rollback protection.";
    return {
      ok: false,
      refused: true,
      dryRun: false,
      scope: plan.scope,
      rootDir: plan.rootDir,
      moves: plan.moves,
      skipped: plan.skipped,
      movedCount: 0,
      failed: [],
      summary: reason,
      reason,
    };
  }

  let snapshot;
  try {
    snapshot = await snapshotUndo.capturePreChange({
      tool: "batch_organize",
      paths: [plan.rootDir],
      workspace: options.policyContext?.workspace ?? plan.rootDir,
      reason: `batch_organize:${plan.scope} (${plan.moves.length} file(s))`,
    });
  } catch (err) {
    const reason = `Refused batch_organize apply: pre-change SnapshotUndo capture failed (${err instanceof Error ? err.message : String(err)}).`;
    return {
      ok: false,
      refused: true,
      dryRun: false,
      scope: plan.scope,
      rootDir: plan.rootDir,
      moves: plan.moves,
      skipped: plan.skipped,
      movedCount: 0,
      failed: [],
      summary: reason,
      reason,
    };
  }

  if (!snapshot?.snapshotId || snapshot.partial === true) {
    const reason =
      "Refused batch_organize apply: pre-change SnapshotUndo capture was partial or incomplete; zero files were moved.";
    return {
      ok: false,
      refused: true,
      dryRun: false,
      scope: plan.scope,
      rootDir: plan.rootDir,
      ...(snapshot?.snapshotId ? { snapshotId: snapshot.snapshotId } : {}),
      moves: plan.moves,
      skipped: plan.skipped,
      movedCount: 0,
      failed: [],
      summary: reason,
      reason,
    };
  }

  const moved: BatchOrganizeMove[] = [];
  const failed: { from: string; to: string; reason: string }[] = [];

  try {
    for (const move of plan.moves) {
      try {
        const srcStat = await lstat(move.from);
        if (!srcStat.isFile() || srcStat.isSymbolicLink() || srcStat.nlink !== 1) {
          failed.push({
            from: move.from,
            to: move.to,
            reason: "Source changed into symlink, hardlink, or non-file before move.",
          });
          continue;
        }
        const destDir = dirname(move.to);
        await mkdir(destDir, { recursive: true });
        const destDirStat = await lstat(destDir);
        if (!destDirStat.isDirectory() || destDirStat.isSymbolicLink()) {
          failed.push({
            from: move.from,
            to: move.to,
            reason: "Destination category directory is a symlink; refused move.",
          });
          continue;
        }
        const existingDest = await lstat(move.to).catch(() => null);
        if (existingDest) {
          failed.push({
            from: move.from,
            to: move.to,
            reason: "Destination path already exists; refused clobber.",
          });
          continue;
        }
        await renameReplacing(move.from, move.to);
        moved.push(move);
      } catch (err) {
        failed.push({
          from: move.from,
          to: move.to,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } finally {
    await snapshotUndo.recordPostChange(snapshot.snapshotId).catch(() => undefined);
  }

  return {
    ok: failed.length === 0,
    dryRun: false,
    scope: plan.scope,
    rootDir: plan.rootDir,
    snapshotId: snapshot.snapshotId,
    moves: moved,
    skipped: plan.skipped,
    movedCount: moved.length,
    failed,
    summary: `Organized ${moved.length} file(s) in ${plan.rootDir} (snapshot ${snapshot.snapshotId} ready for undo)${failed.length > 0 ? `; ${failed.length} failed` : ""}.`,
    rollback: () => snapshotUndo.undo(snapshot.snapshotId),
  };
}

/**
 * Exposes `O-7` everyday bridge-officer tools (`arrange_windows`, `batch_organize`,
 * `clipboard_quick_action`), every one gated through `guarded()` so permission prompts,
 * hands-off mode, dry-run mode, `ToolSequenceGuard`, and `ActionLog` apply uniformly.
 */
export function createBridgeOfficerTools(
  host: ToolHost,
  deps: BridgeOfficerToolDeps = {},
): ChatSessionModelFunctions {
  return {
    [TOOLS.arrangeWindows]: defineChatSessionFunction({
      description:
        "Arrange open desktop windows using presets: split-left, split-right, focus, or tile.",
      params: {
        type: "object",
        properties: {
          preset: { enum: WINDOW_ARRANGE_PRESETS },
          window: {
            type: "string",
            description: "Optional words from the primary window's title or app.",
          },
          secondWindow: {
            type: "string",
            description: "Optional second window for split-left or split-right.",
          },
        },
        required: ["preset"],
      },
      handler: guardedImpl<{
        preset: WindowArrangePreset;
        window?: string;
        secondWindow?: string;
      }>(
        host,
        TOOLS.arrangeWindows,
        (input) => `Arranging windows (${input.preset})`,
        async (input) => {
          const res = await arrangeWindows({
            preset: input.preset,
            window: input.window,
            secondWindow: input.secondWindow,
            adapter: deps.adapter,
            scriptDir: deps.scriptDir,
            ownApps: deps.ownApps,
            antiCheatGuard: deps.antiCheatGuard,
            applyGeometry: deps.applyWindowGeometry,
            onOutsideText: () => host.noteOutsideText(),
          });
          return res.summary;
        },
      ),
    }),

    [TOOLS.batchOrganize]: defineChatSessionFunction({
      description:
        "Organize Downloads or Screenshots into clean category/date subfolders. Always defaults to dryRun: true preview; applying requires SnapshotUndo rollback.",
      params: {
        type: "object",
        properties: {
          scope: { enum: BATCH_ORGANIZE_SCOPES },
          directory: {
            type: "string",
            description: "Optional explicit folder path (defaults to Downloads or Screenshots).",
          },
          dryRun: {
            type: "boolean",
            description: "Defaults to true (preview only). Set false to apply with SnapshotUndo.",
          },
        },
      },
      handler: guardedImpl<{
        scope?: BatchOrganizeScope;
        directory?: string;
        dryRun?: boolean;
      }>(
        host,
        TOOLS.batchOrganize,
        (input) =>
          input.dryRun === false
            ? `Organizing ${input.scope ?? "folder"}`
            : `Previewing folder organization`,
        async (input) => {
          const policy = host.policy();
          const res = await executeBatchOrganize({
            scope: input.scope,
            directory: input.directory,
            dryRun: input.dryRun !== false,
            home: policy.home,
            policyContext: policy,
            exclusionPolicy: deps.exclusionPolicy ?? host.exclusionPolicy,
            snapshotUndo: deps.snapshotUndo,
          });
          if (res.ok && !res.dryRun && res.movedCount > 0) {
            host.noteChange();
          }
          return res.summary;
        },
      ),
    }),

    [TOOLS.clipboardQuickAction]: defineChatSessionFunction({
      description:
        "Transform clipboard text with summarize, translate, or fix (grammar/spelling) after ExclusionPolicy and secret checks. For plain reading or writing the clipboard, use clipboard instead.",
      params: {
        type: "object",
        properties: {
          action: { enum: CLIPBOARD_QUICK_ACTIONS },
          targetLanguage: {
            type: "string",
            description: "Target language when action is translate (default English).",
          },
        },
        required: ["action"],
      },
      handler: guardedImpl<{ action: ClipboardQuickAction; targetLanguage?: string }>(
        host,
        TOOLS.clipboardQuickAction,
        (input) => `Clipboard quick action: ${input.action}`,
        async (input) => {
          const activeWindow = deps.adapter
            ? await deps.adapter.windowManager
                .layout()
                .then((l) => l.windows.find((w) => w.active) ?? null)
                .catch(() => null)
            : null;
          const res = await dispatchClipboardQuickAction({
            action: input.action,
            targetLanguage: input.targetLanguage,
            adapter: deps.adapter,
            activeWindow,
            exclusionPolicy: deps.exclusionPolicy ?? host.exclusionPolicy,
            onOutsideText: () => host.noteOutsideText(),
            quarantinedReader: host.quarantinedReader,
            dispatch: deps.dispatchClipboardAction,
          });
          if (!res.ok) return res.reason ?? "Clipboard quick action could not run.";
          return res.output ?? res.prompt ?? "Prepared clipboard quick action.";
        },
      ),
    }),
  };
}

