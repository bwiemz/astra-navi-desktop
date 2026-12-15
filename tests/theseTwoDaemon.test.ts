import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LOCKED_SAID } from "../src/core/theseTwo/capture";
import type { Mark } from "../src/core/theseTwo/types";
import { AstraDaemon } from "../src/daemon/runtime";
import type { TheseTwoWiring } from "../src/daemon/theseTwoWiring";
import type { BrainEvent, MarksView } from "../src/shared/ipc";
import { testLimit } from "./helpers/testLimit";

/**
 * "These two" in a real daemon on a temporary data folder: its calls are there, a screen lock
 * drops both marks and says so, and her stop drops them too. No capture here reads the desktop:
 * the only capture is made while the screen is locked, which reads nothing.
 */

const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function markOf(label: "A" | "B", text: string): Mark {
  return {
    label,
    route: "atspi",
    source: "Konsole",
    text,
    takenAt: Date.now(),
    windowRect: null,
    textRect: null,
    anchor: null,
    stale: null,
  };
}

async function started(): Promise<{
  daemon: AstraDaemon;
  wiring: TheseTwoWiring;
  events: BrainEvent[];
  call: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
}> {
  const dir = await mkdtemp(join(tmpdir(), "astra-these-two-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const events: BrainEvent[] = [];
  const daemon = new AstraDaemon({
    dataDirOverride: dir,
    workspaceDirOverride: join(dir, "workspace"),
    startIpcServer: false,
    skipBackgroundTimers: true,
    uiBridge: { onBrainEvent: (event) => void events.push(event) },
  });
  cleanups.push(() => daemon.stop().catch(() => undefined));
  await daemon.start();
  const wiring = (daemon as unknown as { theseTwo: TheseTwoWiring }).theseTwo;
  const call = async (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
    const handler = daemon.getRegisteredRpcHandler(method);
    if (!handler) throw new Error(`${method} is not registered`);
    return handler(params, { emitEvent: () => undefined } as never);
  };
  return { daemon, wiring, events, call };
}

describe("these two in the daemon", () => {
  it(
    "a screen lock drops both marks and sends the empty panel; a capture while locked reads nothing",
    async () => {
      const { wiring, events, call } = await started();
      expect(await call("marks.list")).toEqual({
        marks: [],
        evidence: [],
        notice: null,
        awaitingCopy: false,
      });
      wiring.store.put(markOf("A", "CanaryLockedAway"));
      wiring.store.put(markOf("B", "CanaryLockedAwayToo"));
      // Re-checking them sends the panel with both (re-checking an unanchored mark reads nothing).
      const shown = (await call("marks.reanchor", { label: "A", accept: false })) as MarksView;
      expect(shown.marks.map((m) => m.label)).toEqual(["A", "B"]);

      await call("screenLock.set", { locked: true });
      expect(wiring.store.all()).toEqual([]);
      const marks = events.flatMap((e) => (e.type === "marks" ? [e.view] : []));
      expect(marks.at(-1)).toEqual({ marks: [], evidence: [], notice: null, awaitingCopy: false });

      const refused = (await call("marks.capture")) as MarksView;
      expect(refused.notice).toBe(LOCKED_SAID);
      expect(refused.marks).toEqual([]);
      await expect(call("marks.capture", { label: "C" })).rejects.toThrow(/"A" or "B"/);
      await call("screenLock.set", { locked: false });
    },
    testLimit(30_000),
  );

  it(
    "her stop drops both marks, and her settings start with the switch off",
    async () => {
      const { daemon, wiring } = await started();
      expect(daemon.getConfigStore().value.theseTwo).toEqual({
        keepAccessibilityOn: false,
        chromeNoteShown: false,
      });
      wiring.store.put(markOf("A", "CanaryStopped"));
      await daemon.stop();
      expect(wiring.store.all()).toEqual([]);
    },
    testLimit(30_000),
  );
});
