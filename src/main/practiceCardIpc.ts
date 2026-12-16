import { ipcMain } from "electron";
import type { CoachOverlayPayload, CoachPractice } from "../core/guidedCoachCore.ts";
import type { PracticeAction, PracticeRuns } from "../core/practiceRun.ts";
import type { CoachOverlayStepState, CoachPracticeCardState } from "../shared/ipc.ts";

/**
 * The practice buttons of the main window's coach card (phase 9 E1): [Hint] [Show me again]
 * [Done], [It worked] [It didn't] while "Did it work?" is asked, and one button per part while
 * "Which part?" is. Each sends a practice action to her practice: embedded, her daemon's own runs
 * in this process; attached, `lessons.command`. Its own channel: `coach:action` (the card's
 * Previous/Next/Stop) has no room for practice words (spec D-16).
 */

export const PRACTICE_CARD_CHANNEL = "coach:practice";

/** The actions the card may send: exactly a practice's actions. */
const PRACTICE_CARD_ACTIONS: ReadonlySet<string> = new Set<PracticeAction>([
  "next",
  "hint",
  "again",
  "done",
  "stop",
  "pick",
  "yes",
  "no",
]);
/** The longest pick her practice takes, as `lessons.command` does. */
const MAX_PICK = 200;

export interface PracticeCardIpcDeps {
  fromMainWindow(event: Electron.IpcMainEvent): boolean;
  /** Embedded: her daemon's practice runs in this process; null while attached. */
  practiceRuns(): Pick<PracticeRuns, "command"> | null;
  /** Attached: the link to her daemon, which runs the practice; null when embedded. */
  attachedClient(): {
    call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  } | null;
}

/** A practice action and its pick from the card, or null for anything else. */
export function parsePracticeCardAction(
  raw: unknown,
): { action: PracticeAction; pick?: string } | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const { action, pick } = raw as { action?: unknown; pick?: unknown };
  if (typeof action !== "string" || !PRACTICE_CARD_ACTIONS.has(action)) return null;
  if (action !== "pick") return { action: action as PracticeAction };
  if (typeof pick !== "string" || pick.trim() === "" || pick.length > MAX_PICK) return null;
  return { action: "pick", pick };
}

export function registerPracticeCardIpc(deps: PracticeCardIpcDeps): void {
  // The channel is written out (it is PRACTICE_CARD_CHANNEL): tests/window.test.ts finds each
  // channel's handler by its name and checks that it asks who is sending.
  ipcMain.on("coach:practice", (event, raw: unknown) => {
    if (!deps.fromMainWindow(event)) return;
    const parsed = parsePracticeCardAction(raw);
    if (!parsed) return;
    const { action, pick } = parsed;
    const send = async (): Promise<void> => {
      const runs = deps.practiceRuns();
      if (runs) {
        await runs.command(action, pick);
        return;
      }
      const remote = deps.attachedClient();
      if (remote) {
        await remote.call("lessons.command", { action, ...(pick === undefined ? {} : { pick }) });
      }
    };
    void send().catch((error: unknown) => console.warn("[coach] practice button failed:", error));
  });
}

function cardPractice(practice: CoachPractice): CoachPracticeCardState {
  const say = typeof practice.say === "string" && practice.say.trim() !== "" ? practice.say : null;
  const asking =
    practice.asking === "which-part" || practice.asking === "did-it-work" ? practice.asking : null;
  const parts =
    asking === "which-part" && Array.isArray(practice.parts)
      ? practice.parts.filter(
          (part) =>
            Number.isInteger(part?.number) && part.number > 0 && typeof part.title === "string",
        )
      : [];
  return {
    ...(say === null ? {} : { say }),
    ...(asking === null ? {} : { asking }),
    ...(parts.length > 0
      ? { parts: parts.map((part) => ({ number: part.number, title: part.title })) }
      : {}),
    // Its end line is on the card and nothing more is asked: the practice is over.
    over: asking === null && say !== null,
  };
}

/**
 * What the main window's coach card shows for a coach payload, embedded and attached alike: the
 * step, and while a practice runs its line, its question and its parts. Null hides the card.
 */
export function mainCoachCardState(
  payload: CoachOverlayPayload | null | undefined,
): CoachOverlayStepState | null {
  if (!payload || !payload.active) return null;
  const practice =
    typeof payload.practice === "object" && payload.practice !== null ? payload.practice : null;
  return {
    title: payload.title,
    instruction: payload.instruction,
    stepIndex: payload.stepIndex,
    totalSteps: payload.totalSteps,
    ariaAnnouncement: payload.ariaAnnouncement,
    ...(practice === null ? {} : { practice: cardPractice(practice) }),
  };
}
