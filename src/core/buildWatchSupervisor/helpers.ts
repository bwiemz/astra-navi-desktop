import { createHash } from "node:crypto";
import { open, stat } from "node:fs/promises";
import { win32 } from "node:path";
import type { DetailItem } from "../../shared/ipc.ts";
import type { BuildLineage } from "../attention.ts";
import {
  onBranch,
  type BuildResult,
  type PendingTell,
  type PolicyEffect,
  type PolicyStep,
  type TellMoment,
  type WatchPolicyState,
} from "../buildWatchPolicy.ts";
import type {
  Commitment,
  WatchBranchAttribution,
  WatchNotificationDeliveryStatus,
  WatchResultRecord,
} from "../commitments.ts";
import { detailFromUnrealError } from "../detailItems.ts";
import type { UpsertInboxTaskInput } from "../missionInbox.ts";
import type { UnrealBuildError, UnrealBuildStatus } from "../unrealBuildWatch.ts";
import type { TimedRecord, UbtRunOnDisk } from "./types.ts";

export const DEFAULT_TICK_MS = 20_000;
export const DEFAULT_POLL_INTERVAL_MS = 1_000;
/** An editor log written to this recently means the editor is open. */
export const EDITOR_OPEN_MS = 10 * 60_000;
/** "Stop" is what the inbox reads as a no, so the store marks the item stopped with the watch. */
export const DECISION_OPTIONS = ["Got it", "Stop"];
export const STOP_OPTION = "stop";
export const TASK_PREFIX = "watch:";
/** The most of a failure line the phone alert carries; the Station cuts at 500 too. */
export const PHONE_BODY_MAX = 500;
const TRAILING_STOPS = /(?<![\s.!?])[\s.!?]+$/;
/**
 * A date and a time in a log line: the editor's `[2026.12.11-09.00.10:000]` prefix, or an ISO-like
 * `2026-12-11 09:00:10`. Only a header that has one tells one run from the next.
 */
export const HEADER_TIMESTAMP = /\d{4}[.-]\d{2}[.-]\d{2}[T\s_-]{0,3}\d{2}[.:]\d{2}[.:]\d{2}/;

export const SOURCE_WORDS = {
  both: "builds from Rider or Visual Studio, and from the editor while it's open",
  ubt: "builds from Rider or Visual Studio",
  editor: "builds from the editor while it's open",
} as const;

const LOG_META_SAMPLE_BYTES = 16 * 1024;
const BUILD_REVISION_RE = /\b(?:BuildRevision|build_revision)\s*[:=]\s*(\d{1,12})\b/i;

export function restoreToldAfterUndelivered(
  finalState: WatchPolicyState,
  prevState: WatchPolicyState,
  tell: PendingTell,
  status: WatchNotificationDeliveryStatus,
): void {
  if (prevState.told) finalState.told = structuredClone(prevState.told);
  else delete finalState.told;
  if (prevState.lastFailureTellAt !== undefined) {
    finalState.lastFailureTellAt = prevState.lastFailureTellAt;
  } else {
    delete finalState.lastFailureTellAt;
  }
  if (status === "suppressed") {
    finalState.pendingTell = structuredClone(tell);
  }
}

export function suppressionReasonFor(
  moment: TellMoment,
  phone: boolean,
  handsOff: boolean,
  dnd: boolean,
): string {
  if (handsOff) return "Suppressed while Hands-Off mode is active.";
  if (dnd) return "Suppressed while Do-Not-Disturb is active.";
  if (moment === "game") return "Suppressed during Game Mode.";
  if (moment === "away" && !phone) return "Suppressed while away with no reachable phone.";
  if (moment === "busy") return "Suppressed while busy / Do-Not-Disturb.";
  return "Suppressed by notification cooldown or policy.";
}

export function extractBuildRevision(logText?: string): number | undefined {
  if (!logText) return undefined;
  const match = BUILD_REVISION_RE.exec(logText);
  if (!match?.[1]) return undefined;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

export async function readLogMetadataSample(path: string): Promise<string | undefined> {
  try {
    const fh = await open(path, "r");
    try {
      const { size } = await fh.stat();
      if (size <= 0) return "";
      const readChunk = async (start: number, length: number): Promise<string> => {
        const buf = Buffer.allocUnsafe(length);
        let offset = 0;
        while (offset < length) {
          const { bytesRead } = await fh.read(buf, offset, length - offset, start + offset);
          if (bytesRead <= 0) break;
          offset += bytesRead;
        }
        return buf.subarray(0, offset).toString("utf8");
      };
      if (size <= LOG_META_SAMPLE_BYTES * 2) {
        return await readChunk(0, size);
      }
      const head = await readChunk(0, LOG_META_SAMPLE_BYTES);
      const tail = await readChunk(size - LOG_META_SAMPLE_BYTES, LOG_META_SAMPLE_BYTES);
      return `${head}\n${tail}`;
    } finally {
      await fh.close();
    }
  } catch {
    return undefined;
  }
}

/** `{ detail }` for a failure's full error, built with the watch's approved project root. */
export function detailOf(
  e: UnrealBuildError | null,
  root: string | undefined,
): { detail?: DetailItem } {
  return e ? { detail: detailFromUnrealError(e, root) } : {};
}

export function toRecord(state: WatchPolicyState): Record<string, unknown> {
  return { ...state };
}

/** For lines owed while she was not running: into the digest, never aloud. */
export function toDigest(step: PolicyStep): PolicyStep {
  const state = structuredClone(step.state);
  const effects: PolicyEffect[] = step.effects.map((effect) =>
    effect.kind === "tell" ? quietOf(effect.tell) : effect,
  );
  if (state.pendingTell) {
    effects.push(quietOf(state.pendingTell));
    delete state.pendingTell;
  }
  return { state, effects };
}

/** The end and lost-source lines go in as `watch:<id>:end`; one about a result keeps its lineage. */
function quietOf(tell: PendingTell): PolicyEffect {
  const aboutResult = tell.reason === "failure" || tell.reason === "green_again";
  return {
    kind: "quiet",
    text: tell.text,
    ...(aboutResult && tell.lineage ? { lineage: tell.lineage } : {}),
  };
}

export function lineageId(id: string, lineage: BuildLineage): string {
  return `${TASK_PREFIX}${id}:${lineage.run}:${lineage.sequence}`;
}

export function watchIdOf(taskId: string): string | null {
  if (!taskId.startsWith(TASK_PREFIX)) return null;
  const id = taskId.slice(TASK_PREFIX.length).trim();
  return id === "" ? null : id;
}

export function inboxStatus(c: Commitment): NonNullable<UpsertInboxTaskInput["status"]> {
  if (c.status === "ended") return c.endReason === "cancelled" ? "stopped" : "completed";
  return c.status === "needs_you" ? "waiting_decision" : "running";
}

export function outcomeOf(status: UnrealBuildStatus): BuildResult["outcome"] | null {
  if (status === "red") return "failed";
  if (status === "green") return "passed";
  return null;
}

/** The file as the project names it (or just its name), never a full path from the machine. */
export function firstErrorOf(e: UnrealBuildError | null): WatchResultRecord["firstError"] {
  if (!e) return undefined;
  const file = e.file === "" ? undefined : (e.relativeFile ?? win32.basename(e.file));
  return { ...(file ? { file, line: e.line } : {}), phase: e.phase, message: e.message };
}

export function ubtRecord(
  found: UbtRunOnDisk,
  branch: string,
  projectDir: string,
  branchAttribution?: WatchBranchAttribution,
): TimedRecord | null {
  const outcome = outcomeOf(found.run.parse.status);
  if (!outcome) return null;
  const firstError = firstErrorOf(found.run.parse.firstError);
  return {
    atMs: found.mtimeMs,
    record: {
      at: new Date(found.mtimeMs).toISOString(),
      outcome,
      branch,
      run: found.run.runKey ?? `ubt:${found.mtimeMs}`,
      source: "ubt",
      ...(branchAttribution !== undefined ? { branchAttribution } : {}),
      ...(firstError ? { firstError } : {}),
    },
    ...detailOf(found.run.parse.firstError, projectDir),
  };
}

export function resultSummary(r: WatchResultRecord): string {
  const when = clockTime(Date.parse(r.at));
  const on = onBranch(r.branch);
  if (r.outcome === "passed") return `The last build passed${on} at ${when}.`;
  const e = r.firstError;
  const where = e?.file ? (e.line !== undefined ? `${e.file}:${e.line}` : e.file) : "";
  const message = e?.message.replace(/\s+/g, " ").trim().replace(TRAILING_STOPS, "") ?? "";
  const detail = [where, message].filter((part) => part !== "").join(": ");
  return `The last build failed${on} at ${when}${detail ? `: ${detail}` : ""}.`;
}

export function clockTime(at: number): string {
  return new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

export function shortHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
}

export function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

export async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

export async function mtimeOf(path: string): Promise<number | null> {
  try {
    const { mtimeMs } = await stat(path);
    return Number.isFinite(mtimeMs) ? mtimeMs : null;
  } catch {
    return null;
  }
}

/** The last `maxBytes` of a log, from the first whole line. */
export async function readTail(path: string, maxBytes: number): Promise<string> {
  const fh = await open(path, "r");
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await fh.read(buf, offset, buf.length - offset, start + offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    const text = buf.subarray(0, offset).toString("utf8");
    return start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    await fh.close();
  }
}
