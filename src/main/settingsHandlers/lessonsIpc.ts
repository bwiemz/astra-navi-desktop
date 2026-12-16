import { dialog, ipcMain, type BrowserWindow } from "electron";
import type { Lesson } from "../../core/lessonTypes.ts";
import type { LessonDraft, LessonsStore } from "../../core/lessons.ts";
import type { PracticeRuns } from "../../core/practiceRun.ts";

/**
 * The Lessons section of settings: list, review and save (add or edit), delete, reset, delete
 * all, and [Practise]. Embedded, the desktop's own store takes the change; attached, the daemon's
 * `lessons.*` calls do, and the desktop's store is never written. [Practise] never builds a
 * second `PracticeRuns`: two would record every attempt twice.
 */

export interface LessonsIpcDeps {
  assertSettingsWindow: (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => void;
  assertDataUnlocked: (actionLabel: string) => void;
  getSettingsWindow: () => BrowserWindow | null;
  lessons?(): LessonsStore | null;
  practice?(): PracticeRuns | null;
  attachedClient?(): {
    call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  } | null;
}

export type PractiseReply =
  { started: true; attemptNumber: number } | { started: false; reason: string };

const NOT_UNDERSTOOD = "That lesson could not be understood.";
const STARTING = "Lessons are unavailable while Astra is still starting.";
const NO_PRACTICE = "Practice is unavailable: the guided coach is not running.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalText(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === "string";
}

/** The lesson as he wrote it, from its known fields only; the store refuses bad content. */
function parseDraft(raw: unknown): LessonDraft {
  if (!isRecord(raw)) throw new Error(NOT_UNDERSTOOD);
  const { name, app, steps, outcome } = raw;
  if (typeof name !== "string" || !optionalText(app) || !Array.isArray(steps)) {
    throw new Error(NOT_UNDERSTOOD);
  }
  const draftSteps = steps.map((step: unknown): LessonDraft["steps"][number] => {
    if (
      !isRecord(step) ||
      typeof step["title"] !== "string" ||
      typeof step["instruction"] !== "string" ||
      !optionalText(step["id"]) ||
      !optionalText(step["control"])
    ) {
      throw new Error(NOT_UNDERSTOOD);
    }
    const { id, title, instruction, control } = step;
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
      throw new Error(NOT_UNDERSTOOD);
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

export function registerLessonsIpc(deps: LessonsIpcDeps): void {
  const { assertSettingsWindow, assertDataUnlocked } = deps;

  const ownerWindow = (): BrowserWindow | undefined => {
    const win = deps.getSettingsWindow();
    return win && !win.isDestroyed() ? win : undefined;
  };

  const store = (): LessonsStore => {
    const lessons = deps.lessons?.();
    if (!lessons) throw new Error(STARTING);
    return lessons;
  };

  /** The lessons as they now stand, from whichever side holds them. */
  const current = async (): Promise<Lesson[]> => {
    const remote = deps.attachedClient?.();
    if (remote) return (await remote.call<{ lessons: Lesson[] }>("lessons.list")).lessons;
    return store().list();
  };

  /** One question, once. Only his yes (the first button) goes on. */
  const confirmed = async (message: string, detail: string, yes: string): Promise<boolean> => {
    const options: Electron.MessageBoxOptions = {
      type: "question",
      buttons: [yes, "Cancel"],
      defaultId: 1,
      cancelId: 1,
      message,
      detail,
    };
    const owner = ownerWindow();
    const { response } = owner
      ? await dialog.showMessageBox(owner, options)
      : await dialog.showMessageBox(options);
    return response === 0;
  };

  const idOf = (raw: unknown): string => {
    if (typeof raw !== "string" || raw === "") throw new Error(NOT_UNDERSTOOD);
    return raw;
  };

  ipcMain.handle("settings:lessons-list", async (event): Promise<Lesson[]> => {
    assertSettingsWindow(event);
    assertDataUnlocked("reading lessons");
    return current();
  });

  /** The lesson as a save would store it (cleaned text, real folder), writing nothing. */
  ipcMain.handle(
    "settings:lesson-review",
    async (event, rawDraft: unknown, rawId?: unknown): Promise<LessonDraft> => {
      assertSettingsWindow(event);
      assertDataUnlocked("saving lessons");
      const draft = parseDraft(rawDraft);
      const id = rawId === undefined || rawId === null ? null : idOf(rawId);
      const remote = deps.attachedClient?.();
      if (remote) {
        const reply = await remote.call<{ draft: unknown }>("lessons.review", {
          ...(id ? { id } : {}),
          ...draft,
        });
        return parseDraft(reply.draft);
      }
      return store().reviewLesson(draft, id);
    },
  );

  ipcMain.handle(
    "settings:lesson-save",
    async (event, rawDraft: unknown, rawId?: unknown): Promise<Lesson[]> => {
      assertSettingsWindow(event);
      assertDataUnlocked("saving lessons");
      const draft = parseDraft(rawDraft);
      const id = rawId === undefined || rawId === null ? null : idOf(rawId);
      const remote = deps.attachedClient?.();
      if (remote) {
        await remote.call(id ? "lessons.edit" : "lessons.add", { ...(id ? { id } : {}), ...draft });
      } else if (id) {
        await store().editLesson(id, draft);
      } else {
        await store().addLesson(draft);
      }
      return current();
    },
  );

  /** A change he must say yes to first: asks once, then does it on the side that holds them. */
  const askedChange = async (
    label: string,
    question: { message: string; detail: string; yes: string },
    embedded: (lessons: LessonsStore) => Promise<unknown>,
    attached: { method: string; params?: Record<string, unknown> },
  ): Promise<Lesson[]> => {
    assertDataUnlocked(label);
    if (await confirmed(question.message, question.detail, question.yes)) {
      const remote = deps.attachedClient?.();
      if (remote) await remote.call(attached.method, attached.params);
      else await embedded(store());
    }
    return current();
  };

  ipcMain.handle("settings:lesson-delete", async (event, rawId: unknown): Promise<Lesson[]> => {
    assertSettingsWindow(event);
    const id = idOf(rawId);
    return askedChange(
      "deleting lessons",
      {
        message: "Delete this lesson?",
        detail:
          "The lesson and its practice record are erased from this computer. This cannot be undone.",
        yes: "Delete it",
      },
      (lessons) => lessons.deleteLesson(id),
      { method: "lessons.delete", params: { id } },
    );
  });

  ipcMain.handle("settings:lesson-reset", async (event, rawId: unknown): Promise<Lesson[]> => {
    assertSettingsWindow(event);
    const id = idOf(rawId);
    return askedChange(
      "resetting lessons",
      {
        message: "Reset this lesson's progress?",
        detail: "Her record of your practices is erased, so the next one is the first again.",
        yes: "Reset it",
      },
      (lessons) => lessons.resetLessonProgress(id),
      { method: "lessons.resetProgress", params: { id } },
    );
  });

  ipcMain.handle("settings:lessons-delete-all", async (event): Promise<Lesson[]> => {
    assertSettingsWindow(event);
    return askedChange(
      "deleting lessons",
      {
        message: "Delete every lesson?",
        detail: "All lessons and their practice records are erased. This cannot be undone.",
        yes: "Delete them all",
      },
      (lessons) => lessons.deleteAllLessons(),
      { method: "lessons.deleteAll" },
    );
  });

  ipcMain.handle(
    "settings:lesson-practise",
    async (event, rawId: unknown): Promise<PractiseReply> => {
      assertSettingsWindow(event);
      assertDataUnlocked("practising lessons");
      const id = idOf(rawId);
      const remote = deps.attachedClient?.();
      if (remote) return remote.call<PractiseReply>("lessons.practise", { id });
      const runs = deps.practice?.();
      if (!runs) return { started: false, reason: NO_PRACTICE };
      return runs.start(id);
    },
  );

  ipcMain.handle("settings:lesson-pick-folder", async (event): Promise<string | null> => {
    assertSettingsWindow(event);
    const options: Electron.OpenDialogOptions = {
      title: "Folder to look in",
      properties: ["openDirectory"],
    };
    const owner = ownerWindow();
    const picked = owner
      ? await dialog.showOpenDialog(owner, options)
      : await dialog.showOpenDialog(options);
    return picked.canceled ? null : (picked.filePaths[0] ?? null);
  });
}
