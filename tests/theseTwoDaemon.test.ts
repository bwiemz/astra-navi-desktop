import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExclusionPolicy } from "../src/core/exclusionPolicy";
import { LOCKED_SAID, type CaptureDeps } from "../src/core/theseTwo/capture";
import type { Mark } from "../src/core/theseTwo/types";
import { AstraDaemon } from "../src/daemon/runtime";
import type { TheseTwoWiring } from "../src/daemon/theseTwoWiring";
import type { BrainEvent, MarksView } from "../src/shared/ipc";
import { testLimit } from "./helpers/testLimit";

/**
 * "These two" in a real daemon on a temporary data folder: its calls are there, a screen lock
 * drops both marks and says so, and her stop drops them too. No capture here reads the desktop:
 * the only capture is made while the screen is locked, which reads nothing. The model is a fake
 * answering on this process's fetch; nothing leaves the machine.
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

async function started(over: Partial<ConstructorParameters<typeof AstraDaemon>[0]> = {}): Promise<{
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
    ...over,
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
    "a lock her OS bus reads on X11 (the screen saver, beside the idle time) drops both marks",
    async () => {
      const { daemon, wiring, events } = await started();
      const bus = daemon.getOsEventBus();
      if (!bus) throw new Error("no OS bus");
      // As GNOME and KDE answer on X11 (#258): idle time, and the lock when asked. No window
      // reading: the adapter is taken out of the poll.
      const options = Reflect.get(bus, "options") as Record<string, unknown>;
      let locked = false;
      options["adapter"] = undefined;
      options["desktopIdleFn"] = () =>
        Promise.resolve({ idleMs: 4000, signal: "desktop" as const, locked });
      wiring.store.put(markOf("A", "CanaryX11Lock"));
      wiring.store.put(markOf("B", "CanaryX11LockToo"));
      await wiring.reanchor("A", false); // sends the panel with both

      await bus.pollOnce({ forceEmit: true });
      expect(wiring.store.all().map((m) => m.label)).toEqual(["A", "B"]);

      locked = true;
      expect((await bus.pollOnce({ forceEmit: true })).screenLocked).toBe(true);
      expect(wiring.store.all()).toEqual([]);
      const marks = events.flatMap((e) => (e.type === "marks" ? [e.view] : []));
      expect(marks.at(-1)).toEqual({ marks: [], evidence: [], notice: null, awaitingCopy: false });
    },
    testLimit(30_000),
  );

  it(
    "an exclusion added to her own policy hides a shown mark at once (M4)",
    async () => {
      const { daemon, wiring, events } = await started();
      const { memoryStore } = daemon as unknown as {
        memoryStore: { getExclusionPolicy(): ExclusionPolicy };
      };
      const policy = memoryStore.getExclusionPolicy();
      wiring.store.put(markOf("A", "CanaryExcludedLater"), {
        origin: { app: "org.kde.konsole", title: "t" },
      });
      await wiring.reanchor("A", false); // sends the panel with it
      const views = (): MarksView[] => events.flatMap((e) => (e.type === "marks" ? [e.view] : []));
      expect(views().at(-1)?.marks[0]).toMatchObject({ label: "A", hidden: false });
      policy.addRule({ apps: ["org.kde.konsole"] });
      expect(views().at(-1)?.marks[0]).toMatchObject({ label: "A", hidden: true });
      expect(JSON.stringify(views().at(-1))).not.toContain("CanaryExcludedLater");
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

describe("these two and the daemon's other callers", () => {
  it(
    "the Chrome note's flag, once saved, is announced; a save of his switch alone keeps it (R63)",
    async () => {
      const { daemon, wiring, call } = await started();
      const broadcasts: [string, unknown][] = [];
      // Stands in for the link to attached desktops (this daemon opens none).
      Reflect.set(daemon, "ipcServer", {
        broadcastEvent: (event: string, params: unknown) => void broadcasts.push([event, params]),
      });
      cleanups.push(() => Reflect.set(daemon, "ipcServer", null));
      const deps = (wiring as unknown as { captureDeps(): CaptureDeps }).captureDeps();
      deps.noteChromeShown();
      await vi.waitFor(() =>
        expect(broadcasts).toContainEqual(["config:changed", { path: "theseTwo" }]),
      );
      expect(daemon.getConfigStore().value.theseTwo.chromeNoteShown).toBe(true);

      // A desktop's settings save sends his switch alone: the daemon merges it.
      await call("config.patch", { patch: { theseTwo: { keepAccessibilityOn: true } } });
      expect(daemon.getConfigStore().value.theseTwo).toEqual({
        keepAccessibilityOn: true,
        chromeNoteShown: true,
      });
      await call("config.patch", { patch: { theseTwo: { keepAccessibilityOn: false } } });
      expect(daemon.getConfigStore().value.theseTwo).toEqual({
        keepAccessibilityOn: false,
        chromeNoteShown: true,
      });
    },
    testLimit(30_000),
  );

  it(
    "a phone or LAN turn (chat.send) never carries his marks, even when one is taken during it (R61)",
    async () => {
      let markTaken: () => Promise<void> = async () => undefined;
      const sse = JSON.stringify({ choices: [{ delta: { content: "[[neutral]] Here." } }] });
      const { daemon, wiring, events } = await started({
        encryptionPassphrase: "these-two-chat-send-passphrase",
        fetchImpl: async (_input, init) => {
          const body = typeof init?.body === "string" ? init.body : "";
          if (body.includes('"stream":false')) {
            return new Response(
              JSON.stringify({ choices: [{ message: { content: '{"claimed":0.0}' } }] }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          // His mark key, pressed while her reply to his phone is on its way.
          await markTaken();
          return new Response(`data: ${sse}\n\ndata: [DONE]\n\n`, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        },
      });
      await daemon.getConfigStore().update({
        inference: {
          provider: "openai-compatible",
          preset: "ollama",
          baseUrl: "http://127.0.0.1:11434/v1",
          model: "test-model",
          apiKey: "",
        },
      });
      await daemon.getEngine()?.setInferenceBackend(daemon.getConfigStore().value.inference);
      daemon.syncRoutingAndOfflineFromConfig();
      let taken = 0;
      markTaken = async () => {
        taken += 1;
        const label = taken === 1 ? "A" : "B";
        wiring.store.put(markOf(label, "CanaryMarkedDuringTheTurn"));
        await wiring.reanchor(label, false); // the refresh a capture ends with sends the view
      };

      const toCaller: [string, unknown][] = [];
      const reply = await daemon.sendChat(
        { text: "What's on my screen?", away: true },
        (event, params) => void toCaller.push([event, params]),
      );
      expect(reply.ok).toBe(true);
      expect(taken).toBeGreaterThan(0);
      // The turn's own events did reach the caller...
      expect(toCaller.length).toBeGreaterThan(0);
      // ...and the marks went to this PC's window, but never to the caller.
      expect(events.some((e) => e.type === "marks")).toBe(true);
      expect(toCaller.some(([, ev]) => (ev as BrainEvent).type === "marks")).toBe(false);
      expect(JSON.stringify(toCaller)).not.toContain("CanaryMarkedDuringTheTurn");
    },
    testLimit(30_000),
  );
});
