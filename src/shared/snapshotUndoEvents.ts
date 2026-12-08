/**
 * Pure Snapshot-Captured Event Contract (`SA-5a`).
 *
 * Strictly browser/renderer/preload-safe: ZERO `node:*` and ZERO `electron` imports!
 * Emitted by `Brain` right after `SnapshotUndoManager.capturePreChange(...)` succeeds
 * so Track 4's `#live-footer` renders 1-click Undo chips immediately.
 */

export const SNAPSHOT_CAPTURED_EVENT_TYPE = "snapshot-captured" as const;

export const SNAPSHOT_BACKEND_KINDS = [
  "btrfs-subvolume",
  "btrfs-reflink",
  "snapper",
  "apfs-clone",
  "apfs-tmutil",
  "refs-clone",
  "vss",
  "cow-journal",
] as const;
export type SnapshotBackendKind = (typeof SNAPSHOT_BACKEND_KINDS)[number];

const SNAPSHOT_BACKEND_SET: ReadonlySet<string> = new Set(SNAPSHOT_BACKEND_KINDS);

export const MAX_SNAPSHOT_EVENT_PATHS = 32;
const MAX_SNAPSHOT_PATH_CHARS = 260;
const MAX_SNAPSHOT_TOOL_CHARS = 80;
const MAX_SNAPSHOT_ID_CHARS = 120;
const MAX_SNAPSHOT_REASON_CHARS = 200;

export interface SnapshotCapturedEvent {
  type: typeof SNAPSHOT_CAPTURED_EVENT_TYPE;
  snapshotId: string;
  tool: string;
  paths: readonly string[];
  backend: SnapshotBackendKind;
  createdAt: string;
  reason?: string;
  partial?: boolean;
}

export interface SnapshotCapturedEventInput {
  snapshotId: string;
  tool: string;
  /** Explicit paths list, or derived automatically from `targets[].path` (e.g. `SnapshotRecord`). */
  paths?: readonly string[];
  targets?: readonly { path: string }[];
  backend: SnapshotBackendKind;
  createdAt?: string;
  reason?: string;
  partial?: boolean;
}

function stripControlChars(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      out += raw[i];
    }
  }
  return out.trim();
}

function sanitizePaths(
  paths: readonly string[] | undefined,
  targets: readonly { path: string }[] | undefined,
): string[] {
  const rawList: string[] = [];
  if (paths && paths.length > 0) {
    for (const p of paths) rawList.push(p);
  } else if (targets && targets.length > 0) {
    for (const t of targets) rawList.push(t.path);
  }

  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawList) {
    if (out.length >= MAX_SNAPSHOT_EVENT_PATHS) break;
    if (typeof raw !== "string") continue;
    const clean = stripControlChars(raw).slice(0, MAX_SNAPSHOT_PATH_CHARS);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/**
 * Pure constructor producing a typed `SnapshotCapturedEvent` from either explicit fields
 * or a `SnapshotRecord`-shaped object returned by `SnapshotUndoManager.capturePreChange()`.
 */
export function buildSnapshotCapturedEvent(
  input: SnapshotCapturedEventInput,
): SnapshotCapturedEvent {
  const snapshotId = stripControlChars(input.snapshotId).slice(0, MAX_SNAPSHOT_ID_CHARS);
  if (!snapshotId) {
    throw new Error("SnapshotCapturedEvent requires a non-empty snapshotId.");
  }
  const tool = stripControlChars(input.tool).slice(0, MAX_SNAPSHOT_TOOL_CHARS);
  if (!tool) {
    throw new Error("SnapshotCapturedEvent requires a non-empty tool name.");
  }
  if (!SNAPSHOT_BACKEND_SET.has(input.backend)) {
    throw new Error(`Invalid snapshot backend "${String(input.backend)}".`);
  }
  const createdAtRaw = input.createdAt ? stripControlChars(input.createdAt) : "";
  const createdAt =
    createdAtRaw && Number.isFinite(Date.parse(createdAtRaw))
      ? createdAtRaw
      : new Date().toISOString();
  const paths = sanitizePaths(input.paths, input.targets);
  const reason = input.reason ? stripControlChars(input.reason).slice(0, MAX_SNAPSHOT_REASON_CHARS) : "";

  return {
    type: SNAPSHOT_CAPTURED_EVENT_TYPE,
    snapshotId,
    tool,
    paths,
    backend: input.backend,
    createdAt,
    ...(reason ? { reason } : {}),
    ...(input.partial === true ? { partial: true } : {}),
  };
}

/** Runtime type guard for validating `SnapshotCapturedEvent` payloads across IPC/preload boundaries. */
export function isSnapshotCapturedEvent(value: unknown): value is SnapshotCapturedEvent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  if (rec["type"] !== SNAPSHOT_CAPTURED_EVENT_TYPE) return false;
  if (typeof rec["snapshotId"] !== "string" || rec["snapshotId"].trim().length === 0) return false;
  if (typeof rec["tool"] !== "string" || rec["tool"].trim().length === 0) return false;
  if (typeof rec["backend"] !== "string" || !SNAPSHOT_BACKEND_SET.has(rec["backend"])) return false;
  if (typeof rec["createdAt"] !== "string" || !Number.isFinite(Date.parse(rec["createdAt"]))) {
    return false;
  }
  if (!Array.isArray(rec["paths"])) return false;
  if (!rec["paths"].every((p) => typeof p === "string")) return false;
  if (rec["reason"] !== undefined && typeof rec["reason"] !== "string") return false;
  if (rec["partial"] !== undefined && typeof rec["partial"] !== "boolean") return false;
  return true;
}

/** Pure renderer-safe helper producing a concise 1-click Undo chip label (zero `node:path`). */
export function formatUndoChipLabel(event: SnapshotCapturedEvent): string {
  const count = event.paths.length;
  if (count === 0) return `Undo ${event.tool}`;
  if (count === 1) {
    const single = event.paths[0] ?? "";
    const segments = single.split(/[\\/]+/).filter(Boolean);
    const leaf = segments[segments.length - 1] ?? single;
    return `Undo ${event.tool} (${leaf.slice(0, 36)})`;
  }
  return `Undo ${event.tool} (${count} files)`;
}
