import { vi } from "vitest";

const GUARD_LINE_RE = /^\[brain\] her reply (?:did not hold up against the turn|was not sure enough): (.+)/s;

/**
 * Listens for the reasons why a check changed her words. They belong in the log, with their scores
 * and names of models; on the screen stands only what she says herself.
 */
export function listenToGuard(): { readonly reasons: () => string[] } {
  const heard: string[] = [];
  const warn = console.warn.bind(console);
  vi.spyOn(console, "warn").mockImplementation((...said: unknown[]) => {
    const reason = GUARD_LINE_RE.exec(String(said[0]))?.[1];
    if (reason === undefined) warn(...said);
    else heard.push(reason);
  });
  return { reasons: () => heard.splice(0) };
}
