/**
 * An error that nothing in her program caught. Without this, Electron answers it with a message
 * box of its own that stops the whole main process, her window included, until somebody closes
 * it; behind a full-screen game or on another workspace she just stands still.
 *
 * It is kept with the recent errors of the diagnostics and she goes on, as she does after that
 * box. Only before her first page is made is a box shown: a start that fails must be seen.
 */
export function goOnAfterStrayErrors(parts: {
  readonly listen: (heard: (error: unknown) => void) => void;
  readonly onFirstPage: (made: () => void) => void;
  readonly showBox: (title: string, text: string) => void;
  readonly record: (source: string, error: unknown) => void;
}): void {
  let started = false;
  parts.onFirstPage(() => {
    started = true;
  });
  parts.listen((error) => {
    parts.record("uncaughtException", error);
    const text = error instanceof Error ? (error.stack ?? error.message) : String(error);
    console.error("[main] uncaught:", text);
    if (!started) parts.showBox("Astra Navi could not start as usual", text);
  });
}
