/**
 * The Repair log card's Restart now (self-repair part 3, spec §5.8 step 6): her code is built
 * first, as `launch.sh` does, and the app is relaunched only once that build passed. A failed or
 * refused build relaunches nothing and says so, so the code she runs is never one that did not
 * build.
 */
import { app } from "electron";

const RESTARTING = "The build passed. She is restarting now.";
const BUILD_FAILED =
  "The build failed, so she wasn't restarted. Undo takes her fix back out of your folder.";
const NOT_RESTARTED = "She wasn't restarted.";
/** Characters of the build's output kept for the log: its end says what broke. */
const LOGGED_OUTPUT_CHARS = 2_000;
/**
 * How long the quit waits for the app's shutdown before it goes on anyway (T12-306). Longer than
 * the locked-encryption quit's 1.5 s: here her daemon, its brain server and her writes all stop.
 */
export const SHUTDOWN_BOUND_MS = 20_000;

/**
 * Waits for `shutDown` at most `boundMs`, then resolves anyway, so a shutdown that hangs cannot
 * leave the app with no windows and, after Restart now, no relaunch. What `shutDown` does is not
 * changed: one still running goes on until the app exits. Never rejects.
 */
export async function boundedShutdown(
  shutDown: () => Promise<void>,
  boundMs: number = SHUTDOWN_BOUND_MS,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), boundMs);
  });
  const done = (async (): Promise<"done"> => {
    try {
      await shutDown();
    } catch {
      // A failed shutdown still lets the quit go on, as it did before.
    }
    return "done";
  })();
  try {
    if ((await Promise.race([done, late])) === "late") {
      console.warn(`[shutdown] still not done after ${boundMs / 1000} s; quitting anyway.`);
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Restart now's relaunch (R56): a clean quit, never `app.exit`. The app's quitting flag is set
 * first, so no window close handler hides the window instead of closing it; `will-quit` then runs
 * the shutdown (her daemon disposed, her brain's server and sidecars stopped, durable writes
 * flushed), and the relaunch `app.relaunch` scheduled happens when the app exits. Run after every
 * applied fix, it must not leave her old brain server holding the graphics card.
 */
export function relaunchCleanly(markQuitting: () => void): void {
  markQuitting();
  app.relaunch();
  app.quit();
}

export async function buildThenRelaunch(deps: {
  build(): Promise<{ ok: boolean; output: string }>;
  relaunch(): void;
}): Promise<{ ok: boolean; message: string }> {
  let built: { ok: boolean; output: string };
  try {
    built = await deps.build();
  } catch (error) {
    // Her daemon refused it (a build already running, say): her sentence, then what came of it.
    const said = error instanceof Error ? error.message.trim() : "";
    return { ok: false, message: said === "" ? NOT_RESTARTED : `${said} ${NOT_RESTARTED}` };
  }
  if (!built.ok) {
    console.warn(
      "[self-repair] the build before Restart now failed:",
      built.output.slice(-LOGGED_OUTPUT_CHARS),
    );
    return { ok: false, message: BUILD_FAILED };
  }
  deps.relaunch();
  return { ok: true, message: RESTARTING };
}
