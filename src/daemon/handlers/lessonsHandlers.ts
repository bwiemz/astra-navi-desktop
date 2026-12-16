import { lstat, readdir, realpath } from "node:fs/promises";
import type { ExclusionPolicy } from "../../core/exclusionPolicy.ts";
import {
  validateCoachBounds,
  type CoachWindowTarget,
  type GuidedCoach,
} from "../../core/guidedCoachCore.ts";
import type { OutcomeDeps } from "../../core/lessonOutcome.ts";
import type { LessonDraft, LessonsStore } from "../../core/lessons.ts";
import type { PlatformAdapter } from "../../core/platform/adapter.ts";
import { PracticeRuns, type PracticeAction } from "../../core/practiceRun.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

/**
 * The daemon's `lessons.*` calls (phase 9 E1). Only the settings window's lesson editor
 * reaches the writers here (attached mode; embedded mode calls the store itself), behind
 * the owner-only daemon socket. `lessons.practise` and `lessons.command` start and drive a
 * practice, which writes only its attempt. The station and phone have no way to call any
 * of them, and no brain tool, MCP tool or config path reaches the store's writers.
 */

export interface LessonsHandlerDeps {
  lessons: () => LessonsStore | null;
  practice: () => PracticeRuns | null;
  isDataLocked: () => boolean;
}

const PRACTICE_ACTIONS: ReadonlySet<string> = new Set<PracticeAction>([
  "next",
  "hint",
  "again",
  "done",
  "stop",
  "pick",
  "yes",
  "no",
]);
const MAX_PICK = 200;
/** Her own windows, which a practice never anchors to (attached mode: the desktop is another process). */
const OWN_APP = /astra.?navi/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** An optional text field: absent or null is "not given"; anything else must be a string. */
function optionalText(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === "string";
}

function idParam(params: Record<string, unknown>, method: string): string {
  const id = params["id"];
  if (typeof id !== "string" || id.trim() === "") {
    throw new Error(`${method} requires an "id" string.`);
  }
  return id;
}

/**
 * The lesson as he wrote it, from its known fields only: anything else in the params (an
 * `addedBy`, say) is dropped, so the store stamps every lesson itself. Wrong types are
 * refused here; the content (lengths, line breaks, the folder) is the store's to refuse.
 */
function draftFrom(params: Record<string, unknown>, method: string): LessonDraft {
  const { name, app, steps, outcome } = params;
  if (typeof name !== "string") throw new Error(`${method} requires a "name" string.`);
  if (!optionalText(app)) throw new Error(`${method}: "app" must be a string.`);
  if (!Array.isArray(steps)) throw new Error(`${method} requires "steps" as a list.`);
  const draftSteps = steps.map((raw: unknown): LessonDraft["steps"][number] => {
    if (
      !isRecord(raw) ||
      typeof raw["title"] !== "string" ||
      typeof raw["instruction"] !== "string" ||
      !optionalText(raw["id"]) ||
      !optionalText(raw["control"])
    ) {
      throw new Error(`${method}: each step needs a "title" and an "instruction" string.`);
    }
    const { id, title, instruction, control } = raw;
    return {
      ...(typeof id === "string" ? { id } : {}),
      title,
      instruction,
      ...(typeof control === "string" ? { control } : {}),
    };
  });
  let draftOutcome: LessonDraft["outcome"] = null;
  if (outcome !== undefined && outcome !== null) {
    if (
      !isRecord(outcome) ||
      typeof outcome["folder"] !== "string" ||
      typeof outcome["pattern"] !== "string"
    ) {
      throw new Error(`${method}: "outcome" must be null or a "folder" and a "pattern" string.`);
    }
    draftOutcome = { folder: outcome["folder"], pattern: outcome["pattern"] };
  }
  return {
    name,
    ...(typeof app === "string" ? { app } : {}),
    steps: draftSteps,
    outcome: draftOutcome,
  };
}

export function createLessonsHandlers(deps: LessonsHandlerDeps): Record<string, DaemonRpcHandler> {
  /** Every call reads or writes the sealed file, so none runs while her data is locked. */
  const store = (doing: string): LessonsStore => {
    if (deps.isDataLocked()) {
      throw new Error(`Encrypted storage is locked; lessons cannot be ${doing} until unlocked.`);
    }
    const lessons = deps.lessons();
    if (!lessons) throw new Error("Lessons are unavailable while Astra is still starting.");
    return lessons;
  };
  const practice = (): PracticeRuns => {
    store("practised");
    const runs = deps.practice();
    if (!runs) throw new Error("Practice is unavailable: the guided coach is not running.");
    return runs;
  };

  return {
    "lessons.list": () => ({ lessons: store("read").list() }),
    "lessons.add": async (params) => {
      const lessons = store("changed");
      return { lesson: await lessons.addLesson(draftFrom(params, "lessons.add")) };
    },
    "lessons.edit": async (params) => {
      const lessons = store("changed");
      const id = idParam(params, "lessons.edit");
      return { lesson: await lessons.editLesson(id, draftFrom(params, "lessons.edit")) };
    },
    "lessons.delete": async (params) => {
      const lessons = store("changed");
      return { deleted: await lessons.deleteLesson(idParam(params, "lessons.delete")) };
    },
    "lessons.resetProgress": async (params) => {
      const lessons = store("changed");
      return {
        lesson: await lessons.resetLessonProgress(idParam(params, "lessons.resetProgress")),
      };
    },
    "lessons.deleteAll": async () => {
      await store("changed").deleteAllLessons();
      return { ok: true };
    },
    "lessons.practise": async (params) => {
      const runs = practice();
      return runs.start(idParam(params, "lessons.practise"));
    },
    "lessons.command": async (params) => {
      const runs = practice();
      const { action, pick } = params;
      if (typeof action !== "string" || !PRACTICE_ACTIONS.has(action)) {
        throw new Error(
          'lessons.command requires "action": next, hint, again, done, stop, pick, yes or no.',
        );
      }
      if (action === "pick" && (typeof pick !== "string" || pick.length > MAX_PICK)) {
        throw new Error(`lessons.command "pick" needs a "pick" string of at most ${MAX_PICK}.`);
      }
      const acted = await runs.command(
        action as PracticeAction,
        action === "pick" ? (pick as string) : undefined,
      );
      // Read after the command: a practice can run on with words that did nothing (a second
      // "done" during the check), and the desktop answers those itself rather than its brain.
      return { acted, running: runs.active() !== null };
    },
  };
}

/** The outcome check's reach: stat-only reads of his folder, never her own data folder. */
export function lessonOutcomeDeps(
  dataDir: string,
  exclusionPolicy: () => ExclusionPolicy | null,
): OutcomeDeps {
  return {
    fs: { realpath, readdir, lstat },
    dataDir,
    exclusionPolicy,
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    platform: process.platform,
  };
}

/**
 * The daemon's practice runs on its coach. A lesson's app is looked up in the desktop's
 * window list (read only), with her own windows left out.
 */
export function practiceRunsFor(
  store: LessonsStore,
  coach: GuidedCoach,
  outcomeDeps: OutcomeDeps,
  adapter: PlatformAdapter | null,
): PracticeRuns {
  const layout = async (): Promise<CoachWindowTarget[]> => {
    if (!adapter) return [];
    const windows = (await adapter.windowManager.layout()).windows ?? [];
    return windows
      .filter((w) => validateCoachBounds(w) !== null)
      .map((w) => ({
        id: w.id,
        app: w.app,
        title: w.title,
        pid: w.pid,
        x: w.x,
        y: w.y,
        width: w.width,
        height: w.height,
      }));
  };
  return new PracticeRuns({
    store,
    coach,
    outcomeDeps,
    layout,
    isOwnWindow: (w) =>
      w.pid === process.pid || OWN_APP.test(w.app ?? "") || OWN_APP.test(w.title ?? ""),
    now: () => Date.now(),
  });
}
