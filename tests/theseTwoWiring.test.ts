import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { ConfigSchema, ConfigStore } from "../src/core/config";
import { ExclusionPolicy } from "../src/core/exclusionPolicy";
import type { AnchorDeps } from "../src/core/theseTwo/anchor";
import {
  CAPTURE_HOLDER,
  CHROME_LAUNCHER_NOTE,
  EXCLUDED_SAID,
  hiddenMarkSaid,
  LOCKED_SAID,
} from "../src/core/theseTwo/capture";
import type { FileAnchor, LogAnchor, Mark } from "../src/core/theseTwo/types";
import { readLogLine } from "../src/core/theseTwo/unrealLogLine";
import { MARKS_STUB, markedPairBlock } from "../src/core/theseTwo/markedPrompt";
import {
  HANDED_CLIPBOARD_MAX,
  hashClipboardText,
  type ClipboardWant,
} from "../src/core/theseTwo/clipboardMark";
import {
  buildMarksRpcHandlers,
  MARKS_CLIPBOARD_METHOD,
} from "../src/daemon/handlers/marksHandlers";
import {
  KEEP_HOLDER,
  latestBuildAtFor,
  selectionLines,
  type AskClipboard,
} from "../src/daemon/theseTwoWiring";
import type { MarksView } from "../src/shared/ipc";
import { NO_ANCHOR, T0, selectedText, windowOf, wiringRig } from "./helpers/theseTwoWiringRig";

/**
 * "These two" as the daemon runs it (8A): the kept switch, the re-check after each change, what is
 * shown when a window is excluded since, the honest build time, and the daemon's calls. Every outside
 * thing is a fake (helpers/theseTwoWiringRig.ts); nothing reaches the desktop, the bus or git.
 */

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "these-two-wiring-"));
  tempDirs.push(dir);
  return dir;
}

/** Lets the switch's hold (a resolved promise) land. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

const FILE_ANCHOR: FileAnchor = {
  kind: "file",
  path: "/home/him/Shooter/Source/Shooter/MyActor.cpp",
  shownPath: "Source/Shooter/MyActor.cpp",
  startLine: 118,
  endLine: 120,
  linesHash: "h",
  branch: "main",
  commit: "3f2a91c0",
  uncommitted: true,
  unsaved: false,
  documentVersion: null,
  side: "new",
};

const LOG_ANCHOR: LogAnchor = {
  kind: "log",
  path: "/home/him/Shooter/Saved/Logs/ShooterGame.log",
  shownName: "ShooterGame.log",
  line: 4212,
  lineHash: "l",
  occurrences: 1,
  loggedAt: "2026.12.15-16.04.11:208",
  loggedAtMs: T0,
  frame: 412,
  category: "LogShooter",
  verbosity: "Warning",
};

function markOf(label: "A" | "B", anchor: FileAnchor | LogAnchor | null, text: string): Mark {
  return {
    label,
    route: "atspi",
    source: "Konsole",
    text,
    takenAt: T0,
    windowRect: null,
    textRect: null,
    anchor,
    stale: null,
  };
}

describe("the kept switch", () => {
  it("is held from her start while the setting is on, and let go when it is turned off", async () => {
    const r = wiringRig({ settings: { keepAccessibilityOn: true } });
    r.wiring.syncKeepSwitch();
    await settle();
    expect(r.holds).toEqual([KEEP_HOLDER]);

    // With it held, a capture takes no hold of its own.
    r.selection.next = selectedText("read with the switch kept on");
    await r.wiring.capture();
    expect(r.holds).toEqual([KEEP_HOLDER]);
    expect(r.wiring.store.get("A")?.route).toBe("atspi");

    r.settings = { ...r.settings, keepAccessibilityOn: false };
    r.wiring.syncKeepSwitch();
    expect(r.released).toEqual([KEEP_HOLDER]);

    // Off: each read holds just around itself again.
    r.selection.next = selectedText("read with the switch off");
    await r.wiring.capture();
    expect(r.holds).toEqual([KEEP_HOLDER, CAPTURE_HOLDER]);
    expect(r.released).toEqual([KEEP_HOLDER, CAPTURE_HOLDER]);
  });

  it("is taken when the setting is turned on later, and let go at her stop", async () => {
    const r = wiringRig();
    r.wiring.syncKeepSwitch();
    await settle();
    expect(r.holds).toEqual([]);
    r.settings = { ...r.settings, keepAccessibilityOn: true };
    r.wiring.syncKeepSwitch();
    r.wiring.syncKeepSwitch(); // a second change notice holds nothing more
    await settle();
    expect(r.holds).toEqual([KEEP_HOLDER]);
    r.wiring.stop();
    expect(r.released).toEqual([KEEP_HOLDER]);
  });

  it("turned off before the hold lands, the hold is let go as soon as it does", async () => {
    const r = wiringRig({ settings: { keepAccessibilityOn: true } });
    r.wiring.syncKeepSwitch();
    r.settings = { ...r.settings, keepAccessibilityOn: false };
    r.wiring.syncKeepSwitch();
    await settle();
    expect(r.holds).toEqual([KEEP_HOLDER]);
    expect(r.released).toEqual([KEEP_HOLDER]);
  });

  it("is never held where selections are not read over the bus", async () => {
    const r = wiringRig({ settings: { keepAccessibilityOn: true } });
    r.platform = "win32";
    r.wiring.syncKeepSwitch();
    await settle();
    r.selection.next = selectedText("not read here");
    await r.wiring.capture();
    expect(r.holds).toEqual([]);
  });
});

describe("before anything is read", () => {
  it("an excluded window is not read by any route, and nothing is held", async () => {
    const r = wiringRig();
    r.front.window = windowOf("code", "secret-project — Visual Studio Code", 7100);
    r.ide.clients = [
      {
        sessionId: "s1",
        clientId: "vscode-1",
        ide: "vscode",
        protocolVersion: 1,
        workspaces: ["/home/him/secret-project"],
        capabilities: [],
        connectedAt: "2026-12-15T19:00:00.000Z",
        lastSeenAt: "2026-12-15T19:59:00.000Z",
      },
    ];
    r.exclude.test = (t) => t.app === "code";
    r.selection.next = selectedText("never read", 7100);
    const view = await r.wiring.capture();
    expect(view.notice).toBe(EXCLUDED_SAID);
    expect(view.marks).toEqual([]);
    expect(r.ide.calls).toBe(0);
    expect(r.selection.reads).toBe(0);
    expect(r.clip.reads).toBe(0);
    expect(r.holds).toEqual([]);
  });

  it("with no exclusion list to check against, nothing is read (fails closed)", async () => {
    const r = wiringRig();
    r.exclude.policy = false;
    r.selection.next = selectedText("never read");
    const view = await r.wiring.capture();
    expect(view.notice).toBe(EXCLUDED_SAID);
    expect(r.selection.reads).toBe(0);
    expect(r.holds).toEqual([]);
  });
});

describe("at display", () => {
  it("a mark whose window has been excluded since is shown without its text, and no evidence", async () => {
    const r = wiringRig();
    r.selection.next = selectedText("CanaryKonsoleLine");
    await r.wiring.capture();
    r.front.window = windowOf("firefox", "Docs — Mozilla Firefox", 6100);
    r.selection.next = selectedText("CanaryFirefoxLine", 6100);
    await r.wiring.capture();

    r.exclude.test = (t) => t.app === "org.kde.konsole";
    const view = r.wiring.list();
    const a = view.marks.find((m) => m.label === "A");
    expect(a).toMatchObject({
      hidden: true,
      preview: "",
      place: null,
      revision: null,
      stale: null,
    });
    expect(JSON.stringify(view)).not.toContain("CanaryKonsoleLine");
    expect(view.evidence).toEqual([]);
    expect(view.marks.find((m) => m.label === "B")?.preview).toBe("CanaryFirefoxLine");
  });

  it("a mark whose file is in an excluded folder is hidden", async () => {
    const r = wiringRig();
    r.wiring.store.put(markOf("A", FILE_ANCHOR, "CanaryFileText"), {
      origin: { app: "org.kde.konsole", title: "t" },
    });
    r.exclude.test = (t) => t.path?.startsWith("/home/him/Shooter/") === true;
    expect(r.wiring.list().marks[0]?.hidden).toBe(true);
    expect(JSON.stringify(r.wiring.list())).not.toContain("CanaryFileText");
  });

  it("with no exclusion list, every mark is hidden (fails closed)", async () => {
    const r = wiringRig();
    r.selection.next = selectedText("CanaryShownBefore");
    await r.wiring.capture();
    r.exclude.policy = false;
    expect(r.wiring.list().marks[0]?.hidden).toBe(true);
    expect(JSON.stringify(r.wiring.list())).not.toContain("CanaryShownBefore");
  });
});

describe("re-checking after each change", () => {
  it("a moved mark is asked about once; yes moves it to its new lines", async () => {
    const r = wiringRig();
    r.wiring.store.put(markOf("A", FILE_ANCHOR, "if (Ammo <= 0) {"));
    r.recheckAnswer.A = { stale: { moved: { from: 118, to: 130 } } };

    const first = await r.wiring.forget("B");
    expect(first.notice).toBe("A moved from line 118 to 130. Use the new place?");
    expect(first.marks[0]?.stale).toEqual({ moved: { from: 118, to: 130 } });
    const second = await r.wiring.forget("B");
    expect(second.notice).toBeNull(); // asked once

    r.recheckAnswer.A = { stale: null };
    const moved = await r.wiring.reanchor("A", true);
    const anchor = r.wiring.store.get("A")?.anchor;
    expect(anchor?.kind === "file" && [anchor.startLine, anchor.endLine]).toEqual([130, 132]);
    expect(moved.marks[0]?.stale).toBeNull();
  });

  it("no keeps the mark as taken, still shown stale, and she asks no more", async () => {
    const r = wiringRig();
    r.wiring.store.put(markOf("A", FILE_ANCHOR, "if (Ammo <= 0) {"));
    r.recheckAnswer.A = { stale: { branch: { was: "main", now: "feature/ammo" } } };
    const asked = await r.wiring.forget("B");
    expect(asked.notice).toBe(
      "A was marked on main, and you're on feature/ammo now. Find it on feature/ammo?",
    );
    const kept = await r.wiring.reanchor("A", false);
    expect(kept.notice).toBeNull();
    expect(kept.marks[0]?.stale).toEqual({ branch: { was: "main", now: "feature/ammo" } });
    expect(r.wiring.store.get("A")?.anchor).toEqual(FILE_ANCHOR);
  });

  it("a gone mark is not followed again until he re-anchors or clears it", async () => {
    const r = wiringRig();
    r.wiring.store.put(markOf("A", FILE_ANCHOR, "if (Ammo <= 0) {"));
    r.recheckAnswer.A = { stale: { gone: true } };
    const first = await r.wiring.forget("B");
    expect(first.notice).toBe("A is no longer where it was marked. Look for it again?");
    await r.wiring.forget("B");
    await r.wiring.forget("B");
    expect(r.rechecked).toEqual(["A"]);
  });

  it("a stale question about a hidden mark is not asked", async () => {
    const r = wiringRig();
    r.wiring.store.put(markOf("A", FILE_ANCHOR, "if (Ammo <= 0) {"), {
      origin: { app: "org.kde.konsole", title: "t" },
    });
    r.exclude.test = (t) => t.app === "org.kde.konsole";
    r.recheckAnswer.A = { stale: { moved: { from: 118, to: 130 } } };
    const view = await r.wiring.forget("B");
    expect(view.notice).toBeNull();
  });

  it("the build time is looked for with the warning's own log, and evidence goes when a mark does", async () => {
    const asked: (string | null)[] = [];
    const r = wiringRig({
      latestBuildAt: (warningPath) => {
        asked.push(warningPath);
        return async () => null;
      },
    });
    r.wiring.store.put(
      markOf("A", LOG_ANCHOR, "[2026.12.15-16.04.11:208][412]LogShooter: Warning: Ammo below zero"),
    );
    r.wiring.store.put(markOf("B", FILE_ANCHOR, "if (Ammo <= 0) {"));
    const both = await r.wiring.reanchor("A", false);
    expect(asked).toEqual([LOG_ANCHOR.path]);
    expect(both.evidence.length).toBeGreaterThan(0);
    const one = await r.wiring.forget("B");
    expect(one.evidence).toEqual([]);
    expect(r.wiring.list().evidence).toEqual([]);
  });
});

describe("the marks his turn carries", () => {
  it("with no mark held there is nothing to send", async () => {
    const r = wiringRig();
    expect(await r.wiring.marksForTurn()).toBeNull();
  });

  it("re-checks first: a moved mark is asked about once and sent as it is now", async () => {
    const r = wiringRig();
    r.wiring.store.put(markOf("A", FILE_ANCHOR, "if (Ammo <= 0) {"));
    r.recheckAnswer.A = {
      stale: { moved: { from: 118, to: 130 } },
      anchor: { ...FILE_ANCHOR, branch: "feature/ammo" },
    };
    const first = await r.wiring.marksForTurn();
    expect(r.rechecked).toEqual(["A"]);
    const said = r.views().map((view) => view.notice);
    expect(said).toEqual(["A moved from line 118 to 130. Use the new place?"]);
    const now = r.wiring.store.get("A");
    expect(now?.anchor).toEqual({ ...FILE_ANCHOR, branch: "feature/ammo" });
    expect(first).toEqual({
      block: markedPairBlock(now ? [now] : [], []),
      stub: "[asked with mark A]",
      evidence: [],
      // Its label and shown place, as the panel shows them, for the reply's log entry (R66a).
      shown: [{ label: "A", place: "Source/Shooter/MyActor.cpp:118-120" }],
    });
    expect(first?.block).toContain('stale="moved from line 118 to 130 since it was marked"');

    // The next turn re-checks again, and does not ask again.
    await r.wiring.marksForTurn();
    expect(r.rechecked).toEqual(["A", "A"]);
    expect(r.views().filter((view) => view.notice !== null)).toHaveLength(1);
  });

  it("both marks go with the facts between them, and the stub names both", async () => {
    const r = wiringRig();
    r.wiring.store.put(
      markOf("A", LOG_ANCHOR, "[2026.12.15-16.04.11:208][412]LogShooter: Warning: Ammo below zero"),
    );
    r.wiring.store.put(markOf("B", FILE_ANCHOR, "if (Ammo <= 0) { UE_LOG(LogShooter, Warning); }"));
    const turn = await r.wiring.marksForTurn();
    const view = r.wiring.list();
    expect(view.evidence.length).toBeGreaterThan(0);
    expect(turn?.evidence).toEqual(view.evidence);
    expect(turn?.stub).toBe(MARKS_STUB);
    expect(turn?.block).toBe(markedPairBlock(r.wiring.store.all(), view.evidence));
  });

  it("a mark hidden now is left out, and so are the facts", async () => {
    const r = wiringRig();
    r.wiring.store.put(markOf("A", LOG_ANCHOR, "CanaryHiddenLogLine"), {
      origin: { app: "org.kde.konsole", title: "t" },
    });
    r.wiring.store.put(markOf("B", FILE_ANCHOR, "if (Ammo <= 0) {"), {
      origin: { app: "code", title: "t" },
    });
    r.exclude.test = (t) => t.app === "org.kde.konsole";
    const turn = await r.wiring.marksForTurn();
    expect(turn?.stub).toBe("[asked with mark B]");
    expect(turn?.evidence).toEqual([]);
    expect(turn?.block).not.toContain("CanaryHiddenLogLine");
    expect(turn?.block).not.toContain("<evidence");
    expect(r.rechecked).toEqual(["B"]);
  });

  it("a turn keeps the marks from going idle", async () => {
    const r = wiringRig({ idleMs: 1_000 });
    r.wiring.store.put(markOf("A", null, "kept alive"));
    r.clock.now += 900;
    expect(await r.wiring.marksForTurn()).not.toBeNull();
    r.clock.now += 900;
    expect(r.wiring.store.get("A")).not.toBeNull();
  });

  it("nothing is sent while locked, or after her stop", async () => {
    const r = wiringRig();
    r.wiring.store.put(markOf("A", null, "not while locked"));
    r.lock.locked = true;
    expect(await r.wiring.marksForTurn()).toBeNull();
    expect(r.rechecked).toEqual([]);
    r.lock.locked = false;
    expect(await r.wiring.marksForTurn()).not.toBeNull();
    r.wiring.stop();
    expect(await r.wiring.marksForTurn()).toBeNull();
  });

  it("as held: no re-check, and the facts only while they are for the same two marks", async () => {
    const r = wiringRig();
    r.wiring.store.put(
      markOf("A", LOG_ANCHOR, "[2026.12.15-16.04.11:208][412]LogShooter: Warning: Ammo below zero"),
    );
    r.wiring.store.put(markOf("B", FILE_ANCHOR, "if (Ammo <= 0) { UE_LOG(LogShooter, Warning); }"));
    const turn = await r.wiring.marksForTurn();
    expect(turn?.evidence.length).toBeGreaterThan(0);
    r.rechecked.length = 0;
    expect(r.wiring.marksAsHeld()).toEqual(turn);
    expect(r.rechecked).toEqual([]);

    // B changed since (a re-check moved it): those facts were worked out for the old B.
    r.wiring.store.update("B", { stale: { moved: { from: 118, to: 130 } } });
    const after = r.wiring.marksAsHeld();
    expect(after?.evidence).toEqual([]);
    expect(after?.block).not.toContain("<evidence");
    expect(after?.block).toContain('stale="moved from line 118 to 130 since it was marked"');
    expect(after?.stub).toBe(MARKS_STUB);
  });

  it("as held does not wait on a re-check that never ends", async () => {
    const r = wiringRig({ recheck: () => new Promise<never>(() => undefined) });
    r.wiring.store.put(markOf("A", FILE_ANCHOR, "if (Ammo <= 0) {"));
    let answered = false;
    void r.wiring.marksForTurn().then(() => {
      answered = true;
    });
    await Promise.resolve();
    const held = r.wiring.marksAsHeld();
    const a = r.wiring.store.get("A");
    expect(held).toEqual({
      block: markedPairBlock(a ? [a] : [], []),
      stub: "[asked with mark A]",
      evidence: [],
      shown: [{ label: "A", place: "Source/Shooter/MyActor.cpp:118-120" }],
    });
    expect(answered).toBe(false);
  });

  it("as held leaves a hidden mark out, and gives nothing while locked or after her stop", () => {
    const r = wiringRig();
    r.wiring.store.put(markOf("A", LOG_ANCHOR, "CanaryHiddenLogLine"), {
      origin: { app: "org.kde.konsole", title: "t" },
    });
    r.wiring.store.put(markOf("B", FILE_ANCHOR, "if (Ammo <= 0) {"), {
      origin: { app: "code", title: "t" },
    });
    r.exclude.test = (t) => t.app === "org.kde.konsole";
    const held = r.wiring.marksAsHeld();
    expect(held?.stub).toBe("[asked with mark B]");
    expect(held?.block).not.toContain("CanaryHiddenLogLine");
    r.lock.locked = true;
    expect(r.wiring.marksAsHeld()).toBeNull();
    r.lock.locked = false;
    r.wiring.stop();
    expect(r.wiring.marksAsHeld()).toBeNull();
  });
});

describe("what leaves the wiring", () => {
  it("only `marks` events and only trace lines; the Chrome note is said once and saved as booleans", async () => {
    const r = wiringRig();
    r.front.window = windowOf("google-chrome", "CanaryChromeTitle — Google Chrome", 5100);
    r.selection.next = { none: "not-on-bus" };
    const offered = await r.wiring.capture();
    expect(offered.notice).toContain(CHROME_LAUNCHER_NOTE);
    expect(offered.awaitingCopy).toBe(true);
    r.clip.current = "CanaryCopiedFromChrome";
    const taken = await r.wiring.capture();
    expect(taken.marks.map((m) => m.route)).toEqual(["clipboard"]);
    expect(taken.notice).not.toContain(CHROME_LAUNCHER_NOTE);

    await r.wiring.forget("both");
    const again = await r.wiring.capture();
    expect(again.notice).not.toContain(CHROME_LAUNCHER_NOTE); // once, ever
    expect(r.updates).toEqual([
      { theseTwo: { keepAccessibilityOn: false, chromeNoteShown: true } },
    ]);

    r.front.window = windowOf("org.kde.konsole", "~/CanaryFolder : bash — Konsole", 4100);
    r.selection.next = selectedText("CanaryKonsoleSelection");
    await r.wiring.forget("both");
    await r.wiring.capture();

    expect(r.events.length).toBeGreaterThan(0);
    expect(r.events.every((e) => e.type === "marks")).toBe(true);
    expect(r.logged).toEqual([
      "mark A: route=clipboard source=Chrome chars=22 anchored=no stale=no",
      "mark A: route=atspi source=Konsole chars=22 anchored=no stale=no",
    ]);
    expect(r.logged.join("\n")).not.toMatch(/Canary/);
  });

  it("the Chrome note's flag, once saved, is announced so an attached desktop reloads it (R63)", async () => {
    const changed: string[] = [];
    const r = wiringRig({ onConfigChanged: (path) => void changed.push(path) });
    r.front.window = windowOf("google-chrome", "Docs — Google Chrome", 5100);
    r.selection.next = { none: "not-on-bus" };
    await r.wiring.capture();
    await settle();
    expect(r.settings.chromeNoteShown).toBe(true);
    expect(changed).toEqual(["theseTwo"]);
    // Not said again, so not saved or announced again.
    await r.wiring.forget("both");
    await r.wiring.capture();
    await settle();
    expect(changed).toEqual(["theseTwo"]);
  });

  it("an identical view is not sent twice, and an empty panel is not sent at all", async () => {
    const r = wiringRig();
    await r.wiring.forget("both");
    r.wiring.onLock();
    expect(r.events).toEqual([]);
    r.selection.next = selectedText("one");
    await r.wiring.capture();
    await r.wiring.forget("both");
    await r.wiring.forget("both");
    r.wiring.onLock();
    expect(r.views().map((v) => v.marks.length)).toEqual([1, 0]);
  });

  it("starts again after a stop: marks are taken and the kept hold comes back", async () => {
    const r = wiringRig({ settings: { keepAccessibilityOn: true } });
    r.wiring.start();
    await settle();
    r.wiring.stop();
    expect(r.released).toEqual([KEEP_HOLDER]);
    r.wiring.start();
    await settle();
    expect(r.holds).toEqual([KEEP_HOLDER, KEEP_HOLDER]);
    r.selection.next = selectedText("after a restart");
    await r.wiring.capture();
    expect(r.wiring.store.get("A")?.text).toBe("after a restart");
  });

  it("her stop drops both marks and any pending copy, and takes nothing afterwards", async () => {
    const r = wiringRig();
    r.selection.next = selectedText("first");
    await r.wiring.capture();
    r.wiring.stop();
    expect(r.wiring.store.all()).toEqual([]);
    expect(r.views().at(-1)?.marks).toEqual([]);
    r.selection.next = selectedText("after the stop");
    await r.wiring.capture();
    expect(r.wiring.store.all()).toEqual([]);
  });

  it("a lock while a read is under way takes nothing from it", async () => {
    let finishRead: (() => void) | undefined;
    const slow = wiringRig({
      adapter: () =>
        ({
          platform: "linux",
          windowManager: {
            layout: async () => ({
              windows: [windowOf("org.kde.konsole", "t", 4100)],
              width: 1,
              height: 1,
            }),
          },
          accessibilityTree: {
            readSelection: () =>
              new Promise((resolve) => {
                finishRead = () => resolve(selectedText("read before the lock"));
              }),
          },
        }) as never,
    });
    const pending = slow.wiring.capture();
    await vi.waitFor(() => expect(finishRead).toBeDefined());
    slow.wiring.onLock();
    finishRead?.();
    const view = await pending;
    expect(view.marks).toEqual([]);
    expect(slow.wiring.store.all()).toEqual([]);
    expect(slow.released).toEqual([CAPTURE_HOLDER]);
  });
});

const VSCODE_CLIENT = {
  sessionId: "s1",
  clientId: "vscode-shooter",
  ide: "vscode",
  protocolVersion: 1,
  workspaces: ["/home/him/Shooter"],
  capabilities: ["cursorContext"],
  connectedAt: "2026-12-15T19:00:00.000Z",
  lastSeenAt: "2026-12-15T19:59:00.000Z",
};

describe("a lock in the middle of a press", () => {
  it("during the IDE query: nothing is held or read, and no copy is awaited", async () => {
    const r = wiringRig();
    r.front.window = windowOf("code", "notes.txt — Shooter — Visual Studio Code", 7100);
    r.ide.clients = [VSCODE_CLIENT];
    r.ide.cursor = null; // the IDE has no selection, so the press would go on to the bus
    r.ide.onQuery = () => r.wiring.onLock();
    r.selection.next = selectedText("never read", 7100);
    const view = await r.wiring.capture();
    expect(view.notice).toBe(LOCKED_SAID);
    expect(r.holds).toEqual([]);
    expect(r.selection.reads).toBe(0);
    expect(r.clip.reads).toBe(0);
    expect(view.awaitingCopy).toBe(false);
    expect(r.views().every((v) => !v.awaitingCopy)).toBe(true);
  });

  it("during the first press's clipboard read: no view ever says a copy is awaited", async () => {
    const r = wiringRig();
    r.selection.next = { none: "not-on-bus" };
    r.clip.onRead = () => r.wiring.onLock();
    const view = await r.wiring.capture();
    expect(view.notice).toBe(LOCKED_SAID);
    expect(view.awaitingCopy).toBe(false);
    expect(r.wiring.list().awaitingCopy).toBe(false);
    expect(r.views().every((v) => !v.awaitingCopy)).toBe(true);
    // The next press after the unlock starts afresh: it takes nothing copied before.
    r.clip.onRead = undefined;
    r.clip.current = "copied around the lock";
    const next = await r.wiring.capture();
    expect(next.marks).toEqual([]);
  });
});

describe("a lock during the re-check that follows a change (C1)", () => {
  /**
   * A re-check that locks the screen while it is out reading A, and counts every read made after
   * the lock: another re-check, a blame or a build log.
   */
  function lockingRig(): {
    r: ReturnType<typeof wiringRig>;
    afterLock: string[];
    viewsAtLock: { n: number | null };
  } {
    const afterLock: string[] = [];
    const viewsAtLock = { n: null as number | null };
    const locked = (): boolean => viewsAtLock.n !== null;
    const r = wiringRig({
      recheck: async (mark: Mark) => {
        if (locked()) afterLock.push(`recheck ${mark.label}`);
        r.rechecked.push(mark.label);
        await Promise.resolve();
        if (mark.label === "A" && !locked()) {
          r.wiring.onLock();
          viewsAtLock.n = r.views().length;
        }
        return { stale: null };
      },
      linesChanged: async () => {
        if (locked()) afterLock.push("blame");
        return { newestCommitAt: T0 - 3_600_000, uncommitted: false };
      },
      latestBuildAt: () => async () => {
        if (locked()) afterLock.push("build log");
        return null;
      },
    });
    return { r, afterLock, viewsAtLock };
  }

  it("after a capture: no notice about the dropped marks, and nothing more is read", async () => {
    const { r, afterLock, viewsAtLock } = lockingRig();
    r.wiring.store.put(
      markOf("A", LOG_ANCHOR, "[2026.12.15-16.04.11:208][412]LogShooter: Warning: Ammo below zero"),
    );
    r.selection.next = selectedText("if (Ammo <= 0) { return; }");
    const view = await r.wiring.capture();
    expect(viewsAtLock.n).not.toBeNull();
    expect(r.rechecked).toEqual(["A"]); // B's check never runs
    expect(afterLock).toEqual([]);
    expect(view).toEqual({ marks: [], evidence: [], notice: null, awaitingCopy: false });
    for (const sent of r.views().slice(viewsAtLock.n ?? 0)) expect(sent.notice).toBeNull();
    expect(r.wiring.store.all()).toEqual([]);
  });

  it("after a re-anchor: no notice, and the other mark is not checked", async () => {
    const { r, afterLock, viewsAtLock } = lockingRig();
    r.wiring.store.put({
      ...markOf("A", FILE_ANCHOR, "if (Ammo <= 0) {"),
      stale: { moved: { from: 118, to: 130 } },
    });
    r.wiring.store.put(
      markOf("B", LOG_ANCHOR, "[2026.12.15-16.04.11:208][412]LogShooter: Warning: Ammo below zero"),
    );
    const view = await r.wiring.reanchor("A", true);
    expect(r.rechecked).toEqual(["A"]);
    expect(afterLock).toEqual([]);
    expect(view.notice).toBeNull();
    expect(view.marks).toEqual([]);
    for (const sent of r.views().slice(viewsAtLock.n ?? 0)) expect(sent.notice).toBeNull();
  });

  it("while a re-anchor looks for a gone mark: nothing is kept from it, and nothing is re-checked", async () => {
    const r = wiringRig({
      anchor: {
        ...NO_ANCHOR,
        repos: async () => {
          r.wiring.onLock();
          return ["/home/him/Shooter"];
        },
      },
    });
    r.wiring.store.put({ ...markOf("A", null, "if (Ammo <= 0) {"), stale: { gone: true } });
    r.wiring.store.put(markOf("B", FILE_ANCHOR, "if (Ammo <= 0) {"));
    const view = await r.wiring.reanchor("A", true);
    expect(r.rechecked).toEqual([]);
    expect(view).toEqual({ marks: [], evidence: [], notice: null, awaitingCopy: false });
    expect(r.wiring.store.all()).toEqual([]);
  });

  it("for his turn: nothing is sent, and the other mark is not checked", async () => {
    const { r, afterLock } = lockingRig();
    r.wiring.store.put(
      markOf("A", LOG_ANCHOR, "[2026.12.15-16.04.11:208][412]LogShooter: Warning: Ammo below zero"),
    );
    r.wiring.store.put(markOf("B", FILE_ANCHOR, "if (Ammo <= 0) {"));
    expect(await r.wiring.marksForTurn()).toBeNull();
    expect(r.rechecked).toEqual(["A"]);
    expect(afterLock).toEqual([]);
  });

  it("while the evidence is worked out: no build log is read after it", async () => {
    const reads: string[] = [];
    const r = wiringRig({
      linesChanged: async () => {
        reads.push("blame");
        r.wiring.onLock();
        // Committed before the warning, so the build log would be looked at next.
        return { newestCommitAt: T0 - 3_600_000, uncommitted: false };
      },
      latestBuildAt: () => async () => {
        reads.push("build log");
        return null;
      },
    });
    r.wiring.store.put(
      markOf("A", LOG_ANCHOR, "[2026.12.15-16.04.11:208][412]LogShooter: Warning: Ammo below zero"),
    );
    r.wiring.store.put(markOf("B", { ...FILE_ANCHOR, uncommitted: false }, "if (Ammo <= 0) {"));
    const view = await r.wiring.reanchor("A", false);
    expect(reads).toEqual(["blame"]);
    expect(view).toEqual({ marks: [], evidence: [], notice: null, awaitingCopy: false });
  });
});

/** The desktop's clipboard as the daemon asks for it on win32/darwin: each `want`, in order. */
function desktopClipboard(answers: (string | null | Error | number)[]): {
  ask: AskClipboard;
  wants: ClipboardWant[];
  onAsk?: () => void;
} {
  const desk = {
    wants: [] as ClipboardWant[],
    onAsk: undefined as (() => void) | undefined,
    ask: async (want: ClipboardWant): Promise<unknown> => {
      const answer = answers[Math.min(desk.wants.length, answers.length - 1)] ?? null;
      desk.wants.push(want);
      await Promise.resolve();
      desk.onAsk?.();
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  return desk;
}

/** The snapshot's hash, as the daemon keeps it between a first press and a second. */
function heldHash(r: { wiring: unknown }): string | null | undefined {
  const { clipboard } = r.wiring as { clipboard: { snap: { hash: string | null } | null } };
  return clipboard.snap?.hash;
}

describe("on Windows and macOS the daemon asks the desktop for the clipboard (R60)", () => {
  function onWindows(): ReturnType<typeof wiringRig> {
    const r = wiringRig();
    r.platform = "win32";
    r.selection.next = { none: "not-on-bus" };
    return r;
  }

  it("an excluded window in front: the desktop is never asked, by either route", async () => {
    const embedded = desktopClipboard(["never"]);
    for (const r of [onWindows(), wiringRig({ desktopClipboard: embedded.ask })]) {
      r.platform = "win32";
      r.selection.next = { none: "not-on-bus" };
      const pressing = desktopClipboard(["never"]);
      r.front.window = windowOf("notepad", "CanaryPrivateNotes — Notepad", 6100);
      r.exclude.test = (t) => t.app === "notepad";
      for (let press = 0; press < 2; press += 1) {
        const view = await r.wiring.capture({}, pressing.ask);
        expect(view.notice).toBe(EXCLUDED_SAID);
        expect(view.awaitingCopy).toBe(false);
      }
      expect(pressing.wants).toEqual([]);
      expect(r.clip.reads).toBe(0);
    }
    expect(embedded.wants).toEqual([]);
  });

  it("is asked for the hash at the first press and for the text only when a copy is awaited", async () => {
    const r = onWindows();
    const desk = desktopClipboard(["on his clipboard before", "the words he copied"]);
    const first = await r.wiring.capture({}, desk.ask);
    expect(desk.wants).toEqual(["hash"]);
    expect(first.awaitingCopy).toBe(true);
    expect(heldHash(r)).toBe(hashClipboardText("on his clipboard before"));

    const second = await r.wiring.capture({}, desk.ask);
    expect(desk.wants).toEqual(["hash", "text"]);
    expect(second.marks.map((m) => [m.label, m.route, m.preview])).toEqual([
      ["A", "clipboard", "the words he copied"],
    ]);
    // A selection read over the bus, or by the IDE, is never followed by a clipboard ask.
    r.platform = "linux";
    r.selection.next = selectedText("read over the bus");
    await r.wiring.capture({}, desk.ask);
    expect(desk.wants).toEqual(["hash", "text"]);
    expect(r.clip.reads).toBe(0); // Klipper is not read on Windows
  });

  it("is asked before the client that pressed when the desktop is in this process", async () => {
    const embedded = desktopClipboard(["before", "copied"]);
    const r = wiringRig({ desktopClipboard: embedded.ask });
    r.platform = "win32";
    r.selection.next = { none: "not-on-bus" };
    const pressing = desktopClipboard(["not asked"]);
    await r.wiring.capture({}, pressing.ask);
    const view = await r.wiring.capture({}, pressing.ask);
    expect(embedded.wants).toEqual(["hash", "text"]);
    expect(pressing.wants).toEqual([]);
    expect(view.marks[0]?.preview).toBe("copied");
  });

  it("cuts the text at 100,000 characters before hashing it, so a copy changed past that is unchanged", async () => {
    const r = onWindows();
    const long = "x".repeat(150_000);
    const desk = desktopClipboard([long, `${"x".repeat(HANDED_CLIPBOARD_MAX)}${"y".repeat(9)}`]);
    await r.wiring.capture({}, desk.ask);
    expect(heldHash(r)).toBe(hashClipboardText(long.slice(0, HANDED_CLIPBOARD_MAX)));
    const second = await r.wiring.capture({}, desk.ask);
    expect(second.marks).toEqual([]);
    expect(second.notice).toMatch(/^Nothing new was copied/);
  });

  it("no answer is unproven: unavailable, never the hash of nothing", async () => {
    const unread = "I can't read the clipboard here, so I didn't take anything.";
    const answers: (string | null | Error | number)[] = [null, new Error("no window"), 42];
    for (const first of answers) {
      const r = onWindows();
      const desk = desktopClipboard([first, "copied after"]);
      const offered = await r.wiring.capture({}, desk.ask);
      expect(offered.awaitingCopy).toBe(true);
      expect(heldHash(r)).toBeNull();
      expect(heldHash(r)).not.toBe(hashClipboardText(""));
      const view = await r.wiring.capture({}, desk.ask);
      expect(view.marks).toEqual([]);
      expect(view.notice).toBe(unread);
    }
    // A text the desktop could not read at the second press is unavailable too.
    const r = onWindows();
    const desk = desktopClipboard(["before", null]);
    await r.wiring.capture({}, desk.ask);
    expect((await r.wiring.capture({}, desk.ask)).notice).toBe(unread);
    // No client to ask (a call from the command line, say): nothing is read, nothing taken.
    const bare = onWindows();
    await bare.wiring.capture();
    expect((await bare.wiring.capture()).notice).toBe(unread);
    expect(bare.clip.reads).toBe(0);
  });

  it("a lock that comes after the desktop answered drops what it answered", async () => {
    const r = onWindows();
    const desk = desktopClipboard(["before", "copied, then the lock"]);
    await r.wiring.capture({}, desk.ask);
    desk.onAsk = () => {
      r.lock.locked = true;
    };
    const view = await r.wiring.capture({}, desk.ask);
    expect(desk.wants).toEqual(["hash", "text"]);
    expect(view.notice).toBe(LOCKED_SAID);
    expect(r.wiring.store.all()).toEqual([]);
    expect(view.awaitingCopy).toBe(false);

    // At the first press: no copy is left awaited.
    const first = onWindows();
    const early = desktopClipboard(["before"]);
    early.onAsk = () => first.wiring.onLock();
    const offered = await first.wiring.capture({}, early.ask);
    expect(offered.notice).toBe(LOCKED_SAID);
    expect(offered.awaitingCopy).toBe(false);
  });

  it("the client is asked during its own capture only", async () => {
    const r = onWindows();
    const desk = desktopClipboard(["before", "copied"]);
    await r.wiring.capture({}, desk.ask);
    // Another caller's capture (no client of its own) does not reach the first one's client.
    expect((await r.wiring.capture()).marks).toEqual([]);
    expect(desk.wants).toEqual(["hash"]);
  });

  it("on Linux Klipper is read and no desktop is asked", async () => {
    const r = wiringRig({ desktopClipboard: desktopClipboard(["never"]).ask });
    r.selection.next = { none: "not-on-bus" };
    const desk = desktopClipboard(["never"]);
    await r.wiring.capture({}, desk.ask);
    r.clip.current = "copied on Linux";
    const view = await r.wiring.capture({}, desk.ask);
    expect(view.marks[0]?.preview).toBe("copied on Linux");
    expect(r.clip.reads).toBe(2);
    expect(desk.wants).toEqual([]);
  });
});

describe("a mark hidden as it is taken", () => {
  function closedProject(): string {
    const dir = tempDir();
    mkdirSync(join(dir, "Saved", "Logs"), { recursive: true });
    writeFileSync(join(dir, "ClosedGame.uproject"), "{}\n");
    writeFileSync(
      join(dir, "Saved", "Logs", "ClosedGame.log"),
      [
        "Log file open, 12/15/26 16:00:00",
        "[2026.12.15-16.00.00:000][  0]LogInit: Display: Starting",
        "[2026.12.15-16.04.33:123][ 42]LogClosed: Warning: Ammo pool exhausted",
        "",
      ].join("\n"),
    );
    return dir;
  }

  it("her words name only the label: no file, line or time", async () => {
    const project = closedProject();
    // His project is open to her. He excludes its Saved folder while the line is being read, so
    // the place is found and then hidden as it is taken (excluded before, it is not looked for: M3).
    let savedExcluded = false;
    const anchor: AnchorDeps = {
      ...NO_ANCHOR,
      readLogLine: async (file, n) => {
        const line = await readLogLine(file, n);
        savedExcluded = true;
        return line;
      },
      unrealProject: () => ({
        projectName: "ClosedGame",
        projectDir: project,
        logsDir: join(project, "Saved", "Logs"),
      }),
    };
    const r = wiringRig({ anchor });
    r.exclude.test = (t) => savedExcluded && t.path?.startsWith(join(project, "Saved")) === true;
    r.selection.next = selectedText(
      "[2026.12.15-16.04.33:123][ 42]LogClosed: Warning: Ammo pool exhausted",
    );
    const view = await r.wiring.capture();
    expect(r.wiring.store.get("A")?.anchor?.kind).toBe("log"); // it was anchored, in Saved/
    expect(view.marks[0]).toMatchObject({ hidden: true, place: null });
    expect(view.notice).toBe(hiddenMarkSaid("A"));
    for (const shown of ["ClosedGame", "line 3", "16:04", "Ammo"]) {
      expect(JSON.stringify(r.views())).not.toContain(shown);
    }
  });
});

describe("a mark hidden since it was taken", () => {
  it("never goes to her turn", async () => {
    const r = wiringRig();
    r.selection.next = selectedText("CanaryKonsoleLine");
    await r.wiring.capture();
    r.front.window = windowOf("firefox", "Docs — Mozilla Firefox", 6100);
    r.selection.next = selectedText("shown line", 6100);
    await r.wiring.capture();
    r.exclude.test = (t) => t.app === "org.kde.konsole";
    expect(r.wiring.store.forTurn().map((m) => m.label)).toEqual(["B"]);
  });

  it("is not re-checked, and no git or build log is read for the pair", async () => {
    const linesChanged = vi.fn(async () => ({ newestCommitAt: null, uncommitted: false }));
    const buildAsked: (string | null)[] = [];
    const r = wiringRig({
      linesChanged,
      latestBuildAt: (warningPath) => {
        buildAsked.push(warningPath);
        return async () => null;
      },
    });
    r.wiring.store.put(
      markOf("A", LOG_ANCHOR, "[2026.12.15-16.04.11:208][412]LogShooter: Warning: Ammo below zero"),
      { origin: { app: "org.kde.konsole", title: "t" } },
    );
    r.wiring.store.put(markOf("B", FILE_ANCHOR, "if (Ammo <= 0) {"), {
      origin: { app: "code", title: "t" },
    });
    r.exclude.test = (t) => t.app === "org.kde.konsole";
    const view = await r.wiring.reanchor("B", false);
    expect(r.rechecked).toEqual(["B"]);
    expect(linesChanged).not.toHaveBeenCalled();
    expect(buildAsked).toEqual([]);
    expect(view.evidence).toEqual([]);
  });

  it("re-anchoring it does no anchor work", async () => {
    const root = vi.fn(async () => null);
    const r = wiringRig({ anchor: { ...NO_ANCHOR, git: { ...NO_ANCHOR.git, root } } });
    r.wiring.store.put(
      { ...markOf("A", FILE_ANCHOR, "if (Ammo <= 0) {"), stale: { gone: true } },
      { origin: { app: "org.kde.konsole", title: "t" } },
    );
    r.exclude.test = (t) => t.app === "org.kde.konsole";
    await r.wiring.reanchor("A", true);
    expect(root).not.toHaveBeenCalled();
    expect(r.wiring.store.get("A")?.stale).toEqual({ gone: true });
  });

  it("folders he excluded are not searched for a mark's place", async () => {
    const asked: string[] = [];
    // Everything but `repos`, so the wiring's own list of folders is the one searched.
    const r = wiringRig({
      approvedRoots: () => ["/home/him/Secret", "/home/him/Shooter"],
      anchor: {
        unrealProject: NO_ANCHOR.unrealProject,
        readBranch: NO_ANCHOR.readBranch,
        readFile: NO_ANCHOR.readFile,
        readLogLine: NO_ANCHOR.readLogLine,
        git: {
          ...NO_ANCHOR.git,
          root: async (dir: string) => {
            asked.push(dir);
            return null;
          },
        },
      },
    });
    r.exclude.test = (t) => t.path?.startsWith("/home/him/Secret") === true;
    r.selection.next = selectedText('if (Ammo <= 0) { UE_LOG(LogShooter, Warning, TEXT("x")); }');
    await r.wiring.capture();
    expect(asked).toContain("/home/him/Shooter");
    expect(asked).not.toContain("/home/him/Secret");
  });
});

describe("a place he excluded is never read for a mark (M3)", () => {
  const LINE = "  config.apply(tuningTableForBosses);";
  const WARN = "[2026.12.15-16.04.33:123][ 42]LogShooter: Warning: Ammo pool exhausted";
  const FILL = "[2026.12.15-16.04.30:001][  1]LogInit: Display: Booting";

  it("a grep hit in an excluded folder is not read, and the open one is the place", async () => {
    const repo = tempDir();
    for (const dir of ["Secret", "Source"]) {
      mkdirSync(join(repo, dir));
      writeFileSync(join(repo, dir, "Tuning.cpp"), `// one\n${LINE}\n`);
    }
    const read: string[] = [];
    const r = wiringRig({
      approvedRoots: () => [repo],
      anchor: {
        ...NO_ANCHOR,
        repos: async () => [repo],
        readFile: async (file: string) => {
          read.push(file);
          return `// one\n${LINE}\n`;
        },
        git: {
          ...NO_ANCHOR.git,
          root: async () => repo,
          grep: async () => [
            { file: "Secret/Tuning.cpp", line: 2 },
            { file: "Source/Tuning.cpp", line: 2 },
          ],
        },
      },
    });
    r.exclude.test = (t) => t.path?.startsWith(join(repo, "Secret")) === true;
    r.selection.next = selectedText(LINE);
    await r.wiring.capture();
    expect(read.some((f) => f.includes("Secret"))).toBe(false);
    expect(r.wiring.store.get("A")?.anchor).toMatchObject({ shownPath: "Source/Tuning.cpp" });
  });

  it("an excluded Saved/Logs is not searched, though its project folder is not excluded", async () => {
    const project = tempDir();
    const logsDir = join(project, "Saved", "Logs");
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(join(logsDir, "Shooter.log"), `${FILL}\n${WARN}\n`);
    const lines: string[] = [];
    const r = wiringRig({
      anchor: {
        ...NO_ANCHOR,
        unrealProject: () => ({ projectName: "Shooter", projectDir: project, logsDir }),
        readLogLine: async (file: string, n: number) => {
          lines.push(file);
          return readLogLine(file, n);
        },
      },
    });
    r.selection.next = selectedText(WARN);
    await r.wiring.capture();
    // Not excluded: the line is found where it is.
    expect(r.wiring.store.get("A")?.anchor).toMatchObject({ kind: "log", line: 2 });
    expect(lines.length).toBeGreaterThan(0);
    lines.length = 0;
    r.exclude.test = (t) => t.path?.startsWith(logsDir) === true;
    r.selection.next = selectedText(WARN);
    await r.wiring.capture({ label: "B" });
    expect(lines).toEqual([]);
    expect(r.wiring.store.get("B")?.anchor ?? null).toBeNull();
  });
});

describe("an exclusion he adds while a mark is shown (M4)", () => {
  function realPolicy(): ExclusionPolicy {
    const home = tempDir();
    return new ExclusionPolicy({ home, workspace: home });
  }

  it("the policy tells its listeners when a rule is added or removed, and only then", () => {
    const policy = realPolicy();
    const heard: string[] = [];
    const stop = policy.onChange(() => heard.push("changed"));
    policy.onChange(() => {
      throw new Error("a listener's own fault");
    });
    const rule = policy.addRule({ apps: ["org.kde.konsole"] });
    expect(heard).toEqual(["changed"]);
    expect(() => policy.addRule({})).toThrow();
    expect(policy.removeRule("no-such-rule")).toBe(false);
    expect(heard).toEqual(["changed"]);
    expect(policy.removeRule(rule.id)).toBe(true);
    expect(heard).toEqual(["changed", "changed"]);
    stop();
    policy.addRule({ apps: ["firefox"] });
    expect(heard).toEqual(["changed", "changed"]);
  });

  it("hides the shown mark at once, with no text, and shows it again when the rule goes", async () => {
    const policy = realPolicy();
    const r = wiringRig({ exclusionPolicy: () => policy });
    r.selection.next = selectedText("CanaryKonsoleLine");
    await r.wiring.capture();
    expect(r.views().at(-1)?.marks[0]).toMatchObject({ label: "A", hidden: false });
    const sent = r.views().length;
    const rule = policy.addRule({ apps: ["org.kde.konsole"] });
    expect(r.views().length).toBe(sent + 1);
    expect(r.views().at(-1)?.marks[0]).toMatchObject({ label: "A", hidden: true });
    expect(JSON.stringify(r.views().at(-1))).not.toContain("CanaryKonsoleLine");
    // A rule that hides nothing more sends nothing.
    policy.addRule({ apps: ["firefox"] });
    expect(r.views().length).toBe(sent + 1);
    policy.removeRule(rule.id);
    expect(r.views().at(-1)?.marks[0]).toMatchObject({ label: "A", hidden: false });
  });

  it("after her stop, a rule change sends nothing", async () => {
    const policy = realPolicy();
    const r = wiringRig({ exclusionPolicy: () => policy });
    r.selection.next = selectedText("CanaryKonsoleLine");
    await r.wiring.capture();
    r.wiring.stop();
    const sent = r.events.length;
    policy.addRule({ apps: ["org.kde.konsole"] });
    expect(r.events.length).toBe(sent);
  });
});

describe("several windows of one IDE", () => {
  const SECRET_CLIENT = {
    ...VSCODE_CLIENT,
    sessionId: "s2",
    clientId: "vscode-secret",
    workspaces: ["/home/him/Secret"],
    lastSeenAt: "2026-12-15T19:59:59.000Z",
  };
  const CURSOR = {
    file: "/home/him/Shooter/Source/A.cpp",
    languageId: "cpp",
    line: 3,
    column: 1,
    lineText: "int a = 1;",
    selection: "int a = 1;",
    symbol: null,
    selectionRange: { startLine: 3, startColumn: 1, endLine: 3, endColumn: 11 },
    documentVersion: 1,
    dirty: false,
  };

  it("only the one whose folder the title names is asked; none named, none asked", async () => {
    const r = wiringRig();
    r.ide.clients = [VSCODE_CLIENT, SECRET_CLIENT];
    r.ide.cursor = CURSOR;
    r.front.window = windowOf("code", "notes.txt — Other — Visual Studio Code", 7100);
    r.selection.next = selectedText("read over the bus", 7100);
    await r.wiring.capture();
    expect(r.ide.calls).toBe(0); // the newest window is not guessed at
    expect(r.wiring.store.get("A")?.route).toBe("atspi");

    r.front.window = windowOf("code", "A.cpp — Shooter — Visual Studio Code", 7100);
    await r.wiring.capture();
    expect(r.ide.asked).toEqual(["/home/him/Shooter"]);
    expect(r.wiring.store.get("B")?.route).toBe("ide");
  });

  it("with one window of that IDE, it is asked even when the title names no folder", async () => {
    const r = wiringRig();
    r.ide.clients = [VSCODE_CLIENT];
    r.ide.cursor = CURSOR;
    r.front.window = windowOf("code", "A.cpp — Visual Studio Code", 7100);
    await r.wiring.capture();
    expect(r.ide.asked).toEqual(["/home/him/Shooter"]);
    expect(r.wiring.store.get("A")?.route).toBe("ide");
  });
});

describe("latestBuildAtFor", () => {
  function project(): string {
    const dir = tempDir();
    mkdirSync(join(dir, "Saved", "Logs"), { recursive: true });
    writeFileSync(join(dir, "ShooterGame.uproject"), "{}");
    return dir;
  }

  it("the warning's own log is not a build", async () => {
    const dir = project();
    const own = join(dir, "Saved", "Logs", "ShooterGame.log");
    writeFileSync(own, "LogShooter: Warning: x\nResult: Succeeded\n");
    expect(await latestBuildAtFor(own)(dir)).toBeNull();
  });

  it("a log that shows no build that went red or green is not a build", async () => {
    const dir = project();
    writeFileSync(join(dir, "Saved", "Logs", "ShooterGame.log"), "LogShooter: Display: hello\n");
    expect(await latestBuildAtFor(null)(dir)).toBeNull();
  });

  it("a green build in another log gives that log's time", async () => {
    const dir = project();
    const own = join(dir, "Saved", "Logs", "ShooterGame.log");
    writeFileSync(own, "LogShooter: Warning: x\n");
    const build = join(dir, "Saved", "Logs", "UnrealBuildTool.log");
    writeFileSync(build, "Building ShooterGameEditor...\nResult: Succeeded\n");
    const when = new Date(T0 - 60_000);
    utimesSync(build, when, when);
    utimesSync(own, new Date(T0 - 120_000), new Date(T0 - 120_000));
    expect(await latestBuildAtFor(own)(dir)).toBe(when.getTime());
  });

  it("no project folder gives nothing rather than an error", async () => {
    expect(await latestBuildAtFor(null)(join(tempDir(), "missing"))).toBeNull();
  });
});

describe("selectionLines", () => {
  it("an end at column 1 of a later line leaves that line out", () => {
    expect(selectionLines({ startLine: 118, startColumn: 1, endLine: 121, endColumn: 1 })).toEqual({
      startLine: 118,
      endLine: 120,
    });
  });
  it("any other end column keeps the end line", () => {
    expect(selectionLines({ startLine: 118, startColumn: 3, endLine: 121, endColumn: 2 })).toEqual({
      startLine: 118,
      endLine: 121,
    });
    expect(selectionLines({ startLine: 5, startColumn: 1, endLine: 5, endColumn: 1 })).toEqual({
      startLine: 5,
      endLine: 5,
    });
  });
  it("no range gives 0", () => {
    expect(selectionLines(null)).toEqual({ startLine: 0, endLine: 0 });
  });
});

describe("the daemon's calls", () => {
  const EMPTY: MarksView = { marks: [], evidence: [], notice: null, awaitingCopy: false };
  function calls() {
    const seen: unknown[] = [];
    const asks: (AskClipboard | undefined)[] = [];
    const handlers = buildMarksRpcHandlers({
      capture: async (p, ask) => (seen.push(["capture", p]), asks.push(ask), EMPTY),
      forget: async (w) => (seen.push(["forget", w]), EMPTY),
      list: () => (seen.push(["list"]), EMPTY),
      reanchor: async (l, a) => (seen.push(["reanchor", l, a]), EMPTY),
      where: async (l) => (seen.push(["where", l]), null),
    });
    const call = (
      name: string,
      params: Record<string, unknown>,
      ctx: Record<string, unknown> = {},
    ): unknown => {
      const handler = handlers[name];
      if (!handler) throw new Error(`no ${name}`);
      return handler(params, { emitEvent: () => undefined, ...ctx } as never);
    };
    return { seen, asks, call };
  }

  it("pass what is valid through", async () => {
    const { seen, call } = calls();
    await call("marks.capture", {});
    await call("marks.capture", { label: "B", ideOnly: true });
    // A clipboard handed in is not taken: the daemon asks for it itself, after the exclusions.
    await call("marks.capture", { clipboardHash: "a".repeat(64), clipboardText: "t" });
    await call("marks.forget", { which: "both" });
    await call("marks.list", {});
    await call("marks.reanchor", { label: "A", accept: false });
    expect(seen).toEqual([
      ["capture", {}],
      ["capture", { label: "B", ideOnly: true }],
      ["capture", {}],
      ["forget", "both"],
      ["list"],
      ["reanchor", "A", false],
    ]);
  });

  it("a capture asks the client that pressed for its clipboard, and nothing else", async () => {
    const { asks, call } = calls();
    const reverse: [string, unknown, unknown][] = [];
    const stop = new AbortController();
    await call(
      "marks.capture",
      {},
      {
        signal: stop.signal,
        callClient: async (method: string, params: unknown, options: unknown) => {
          reverse.push([method, params, options]);
          return "his copy";
        },
      },
    );
    expect(reverse).toEqual([]); // nothing is asked until the capture itself asks
    expect(await asks[0]?.("text")).toBe("his copy");
    expect(reverse).toEqual([
      [MARKS_CLIPBOARD_METHOD, { want: "text" }, { timeoutMs: 5_000, signal: stop.signal }],
    ]);
    expect(MARKS_CLIPBOARD_METHOD).toBe("ui.marksClipboard");
    // In process (the embedded daemon's own calls), there is no client to ask.
    await call("marks.capture", {});
    expect(asks[1]).toBeUndefined();
  });

  it("refuse what is not", () => {
    const { seen, call } = calls();
    expect(() => call("marks.capture", { label: "C" })).toThrow(/"A" or "B"/);
    expect(() => call("marks.capture", { ideOnly: "yes" })).toThrow(/true or false/);
    expect(() => call("marks.forget", { which: "all" })).toThrow(/"both"/);
    expect(() => call("marks.reanchor", { label: "A", accept: "yes" })).toThrow(/true or false/);
    expect(() => call("marks.reanchor", { accept: true })).toThrow(/"A" or "B"/);
    expect(seen).toEqual([]);
  });
});

describe("the settings", () => {
  it("both are off by default", () => {
    expect(ConfigSchema.parse({}).theseTwo).toEqual({
      keepAccessibilityOn: false,
      chromeNoteShown: false,
    });
  });

  it("the Chrome note's having been said is saved with her settings", async () => {
    const file = join(tempDir(), "config.json");
    const store = new ConfigStore(file);
    await store.load();
    await store.update({ theseTwo: { ...store.value.theseTwo, chromeNoteShown: true } });
    const again = new ConfigStore(file);
    await again.load();
    expect(again.value.theseTwo).toEqual({ keepAccessibilityOn: false, chromeNoteShown: true });
  });
});
