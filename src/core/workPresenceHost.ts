/**
 * Tool side of work presence: what a tool calls to say where it is about to act. The answer
 * never changes what the tool does, so every failure is swallowed here.
 */
import type { PresenceRect, WorkPresencePort, WorkTargetRequest } from "../shared/workPresence.ts";

export type WorkSubject = { kind: "path"; path: string } | { kind: "ide" } | { kind: "browser" };

export interface ToolPresence {
  target(req: WorkTargetRequest): Promise<void>;
  subject(s: WorkSubject): Promise<void>;
  launch<T>(hint: { appId?: string }, run: () => Promise<T>): Promise<T>;
}

export interface ToolPresenceDeps {
  port: WorkPresencePort;
  /** Read at call time: the reply being written may be from another device. */
  away: () => boolean;
}

export function createToolPresence(deps: ToolPresenceDeps): ToolPresence {
  return {
    async target(req) {
      try {
        await deps.port.show(req, { away: deps.away() });
      } catch {
        // Presence is decoration; a failure must never reach the tool.
      }
    },
    // Filled in by a later step: subject-driven targets and launch tracking.
    async subject() {},
    launch: (_hint, run) => run(),
  };
}

/** The four numbers of a window's box and nothing else: never spread a window, it has a title. */
export function windowRectOf(w: PresenceRect): PresenceRect {
  return { x: w.x, y: w.y, width: w.width, height: w.height };
}

/**
 * A control's box, but only when its centre lies inside the window. Some toolkits still report
 * boxes relative to the window; such a box would send her to the wrong place, so it is dropped.
 */
export function rectInsideWindow(
  rect: PresenceRect | undefined,
  window: PresenceRect,
): PresenceRect | undefined {
  if (!rect) return undefined;
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  const inside =
    cx >= window.x &&
    cx <= window.x + window.width &&
    cy >= window.y &&
    cy <= window.y + window.height;
  return inside ? windowRectOf(rect) : undefined;
}
