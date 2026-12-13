/**
 * Tool side of work presence: what a tool calls to say where it is about to act. The answer
 * never changes what the tool does, so every failure is swallowed here.
 */
import type { WorkPresencePort, WorkTargetRequest } from "../shared/workPresence.ts";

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
