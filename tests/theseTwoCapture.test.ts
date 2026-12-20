import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, type Mock, vi } from "vitest";
import type { ExclusionTarget } from "../src/core/exclusionPolicy";
import type { SelectionRead } from "../src/core/platform/adapter";
import { toStationEvent } from "../src/core/reach";
import type { AnchorDeps } from "../src/core/theseTwo/anchor";
import {
  BOTH_TAKEN_SAID,
  capture,
  CHROME_LAUNCHER_NOTE,
  EXCLUDED_SAID,
  hiddenMarkSaid,
  LOCKED_SAID,
  WINDOW_CHANGED_SAID,
  type CaptureDeps,
  type ForegroundWindow,
} from "../src/core/theseTwo/capture";
import { ClipboardMark, type ClipboardSource } from "../src/core/theseTwo/clipboardMark";
import { MarkStore, revisionOf, spokenLabel } from "../src/core/theseTwo/marks";
import { formatClock } from "../src/core/theseTwo/pairEvidence";
import type { FileAnchor, Mark } from "../src/core/theseTwo/types";
import { readLogLine } from "../src/core/theseTwo/unrealLogLine";
import type { MarksView } from "../src/shared/ipc";
import { testLimit } from "./helpers/testLimit";
import { selectedText, windowOf, wiringRig } from "./helpers/theseTwoWiringRig";

/**
 * One press of the mark key, in route order (these-two spec §2): exclusions before any read, the
 * IDE only when it is the window in front, the accessibility bus, then copy-then-mark. Every
 * reader is a stand-in: nothing here touches the desktop, the bus, the clipboard or git.
 */

const T0 = Date.UTC(2026, 11, 15, 20, 0, 0);

const KONSOLE: ForegroundWindow = {
  app: "org.kde.konsole",
  title: "~/secret-title : bash — Konsole",
  pid: 4100,
  rect: { x: 10, y: 20, width: 800, height: 600 },
  clientOrigin: { x: 10, y: 50 },
};

/** Anchoring that finds nothing and reads nothing. */
const NO_ANCHOR: AnchorDeps = {
  repos: async () => [],
  unrealProject: () => null,
  readBranch: async () => null,
  readFile: async () => {
    throw new Error("no files here");
  },
  readLogLine: async () => null,
  git: {
    root: async () => null,
    head: async () => null,
    grep: async () => [],
    uncommitted: async () => false,
    showHead: async () => null,
  },
};

interface Rig {
  deps: CaptureDeps;
  store: MarkStore;
  clock: { now: number };
  clip: { current: string | null; reads: number };
  logged: string[];
  released: string[];
  ide: Mock<CaptureDeps["ideSelection"]>;
  read: Mock<CaptureDeps["readSelection"]>;
  hold: Mock<CaptureDeps["hold"]>;
  chrome: { shown: boolean; noted: number };
}

function rig(
  over: Partial<Omit<CaptureDeps, "clipboard" | "anchor">> & {
    window?: ForegroundWindow | null;
    selection?: SelectionRead;
    anchor?: AnchorDeps;
  } = {},
): Rig {
  const clock = { now: T0 };
  const clip = { current: "on the clipboard before" as string | null, reads: 0 };
  const source: ClipboardSource = {
    readCurrent: async () => {
      clip.reads += 1;
      return clip.current;
    },
  };
  const clipboard = new ClipboardMark({ source, now: () => clock.now });
  const logged: string[] = [];
  const released: string[] = [];
  const chrome = { shown: false, noted: 0 };
  const { window: given, selection, anchor, ...rest } = over;
  const window = given === undefined ? KONSOLE : given;
  const ide = vi.fn<CaptureDeps["ideSelection"]>(async () => null);
  const read = vi.fn<CaptureDeps["readSelection"]>(
    async () => selection ?? { none: "no-selection" },
  );
  const hold = vi.fn<CaptureDeps["hold"]>(async (holder) => () => void released.push(holder));
  const deps: CaptureDeps = {
    foreground: async () => window,
    isExcluded: () => false,
    ideSelection: ide,
    readSelection: read,
    keepSwitchOn: () => false,
    hold,
    clipboard,
    anchor: anchor ?? NO_ANCHOR,
    locked: () => false,
    hiddenNow: () => false,
    chromeNoteShown: () => chrome.shown,
    noteChromeShown: () => {
      chrome.shown = true;
      chrome.noted += 1;
    },
    now: () => clock.now,
    log: (line) => void logged.push(line),
    ...rest,
  };
  const store = new MarkStore({ now: () => clock.now, onChange: () => undefined });
  return { deps, store, clock, clip, logged, released, ide, read, hold, chrome };
}

function selected(
  text: string,
  over: Partial<Extract<SelectionRead, { text: string }>> = {},
): SelectionRead {
  return {
    text,
    toolkit: "konsole",
    app: "konsole",
    pid: 4100,
    start: 0,
    end: text.length,
    cut: false,
    ...over,
  };
}

const noHide = (): boolean => false;

afterEach(() => {
  vi.useRealTimers();
});

describe("exclusions come first", () => {
  it("an excluded window is never read", async () => {
    const r = rig({ isExcluded: () => true, selection: selected("never read") });
    const seen: ExclusionTarget[] = [];
    r.deps.isExcluded = (target) => {
      seen.push(target);
      return true;
    };
    r.deps.clipboard.clear();
    const out = await capture(r.store, r.deps);
    expect(out).toEqual({ refused: "excluded", said: "That window is one you've kept me out of." });
    expect(out.said).toBe(EXCLUDED_SAID);
    // Described the way the binder describes a window.
    expect(seen).toEqual([{ app: KONSOLE.app, title: KONSOLE.title }]);
    // Zero reads of any kind, and no hold on the switch.
    expect(r.ide).not.toHaveBeenCalled();
    expect(r.read).not.toHaveBeenCalled();
    expect(r.clip.reads).toBe(0);
    expect(r.hold).not.toHaveBeenCalled();
    expect(r.store.all()).toEqual([]);
    expect(r.deps.clipboard.pending()).toBe(false);
  });

  it("a private browser window counts as excluded", async () => {
    const r = rig({
      window: { ...KONSOLE, app: "firefox", title: "Bank — Mozilla Firefox", isPrivate: true },
      selection: selected("never read"),
    });
    expect(await capture(r.store, r.deps)).toEqual({ refused: "excluded", said: EXCLUDED_SAID });
    // Known by its title too, when the window reader did not say so.
    const titled = rig({
      window: { ...KONSOLE, app: "firefox", title: "Notes — Mozilla Firefox Private Browsing" },
      selection: selected("never read"),
    });
    expect(await capture(titled.store, titled.deps)).toEqual({
      refused: "excluded",
      said: EXCLUDED_SAID,
    });
    for (const x of [r, titled]) {
      expect(x.ide).not.toHaveBeenCalled();
      expect(x.read).not.toHaveBeenCalled();
      expect(x.hold).not.toHaveBeenCalled();
      expect(x.clip.reads).toBe(0);
    }
  });
});

describe("which reader is asked", () => {
  const VSCODE = {
    sessionId: "s1",
    clientId: "vscode-1",
    ide: "vscode",
    protocolVersion: 1,
    workspaces: ["/home/him/Shooter"],
    capabilities: ["cursorContext"],
    connectedAt: "2026-12-15T19:00:00.000Z",
    lastSeenAt: "2026-12-15T19:59:00.000Z",
  };
  const CURSOR = {
    file: "/home/him/Shooter/Source/Shooter/MyActor.cpp",
    languageId: "cpp",
    line: 118,
    column: 1,
    lineText: "if (Ammo <= 0) {",
    selection: "if (Ammo <= 0) {\n  return;\n}\n",
    symbol: null,
    selectionRange: { startLine: 118, startColumn: 1, endLine: 121, endColumn: 1 },
    documentVersion: 12,
    dirty: false,
  };

  it("the IDE's selection is taken only when the focused window is that IDE", async () => {
    const r = wiringRig();
    r.ide.clients = [VSCODE];
    r.ide.cursor = CURSOR;
    r.front.window = windowOf("firefox", "Docs — Mozilla Firefox", 6100);
    r.selection.next = selectedText("what he selected in Firefox", 6100);
    await r.wiring.capture();
    const a = r.wiring.store.get("A");
    expect(a?.route).toBe("atspi");
    expect(a?.source).toBe("Firefox");
    expect(a?.text).toBe("what he selected in Firefox");
    expect(r.ide.calls).toBe(0); // the bridge was not even asked
    expect(r.selection.reads).toBe(1);

    // In front of the IDE's own window, the bridge's selection is taken and the bus is not read.
    r.front.window = windowOf("code", "MyActor.cpp — Shooter — Visual Studio Code", 7100);
    await r.wiring.capture();
    const b = r.wiring.store.get("B");
    expect(b?.route).toBe("ide");
    expect(b?.source).toBe("VS Code");
    expect(r.ide.calls).toBe(1);
    expect(r.selection.reads).toBe(1);
    // The range ends at column 1 of line 121, so line 121 holds nothing selected.
    expect(b?.anchor?.kind === "file" && [b.anchor.startLine, b.anchor.endLine]).toEqual([
      118, 120,
    ]);
    expect(r.holds).toEqual(["these-two:capture"]); // held for Firefox's read only, never for the IDE
  });

  it("an IDE window whose bridge has no selection falls to the bus", async () => {
    const r = wiringRig();
    r.ide.clients = [VSCODE];
    r.ide.cursor = {
      ...CURSOR,
      selection: "",
      selectionRange: { startLine: 118, startColumn: 4, endLine: 118, endColumn: 4 },
    };
    r.front.window = windowOf("code", "MyActor.cpp — Shooter — Visual Studio Code", 7100);
    r.selection.next = selectedText("read over the bus", 7100);
    await r.wiring.capture();
    expect(r.wiring.store.get("A")?.route).toBe("atspi");
  });
});

describe("a lock", () => {
  it("screen lock drops both marks and the pending snapshot", async () => {
    const r = wiringRig();
    r.selection.next = selectedText("first");
    await r.wiring.capture();
    r.selection.next = { none: "not-on-bus" };
    r.front.window = windowOf("org.kde.okular", "manual.pdf — Okular", 4300);
    const offered = await r.wiring.capture();
    expect(offered.awaitingCopy).toBe(true);
    expect(offered.marks.map((m) => m.label)).toEqual(["A"]);

    r.wiring.onLock();
    expect(r.wiring.store.all()).toEqual([]);
    expect(r.views().at(-1)).toEqual({
      marks: [],
      evidence: [],
      notice: null,
      awaitingCopy: false,
    });
    // The snapshot went with them: a copy now is not taken by the next press.
    r.clip.current = "copied after the lock";
    const after = await r.wiring.capture();
    expect(after.marks).toEqual([]);
    expect(after.awaitingCopy).toBe(true); // a fresh first press, not the old one's second
  });

  it("capture while locked is refused, with nothing read and nothing held", async () => {
    const r = wiringRig();
    r.lock.locked = true;
    r.selection.next = selectedText("never read");
    const view = await r.wiring.capture();
    expect(view.marks).toEqual([]);
    expect(view.notice).toBe(LOCKED_SAID);
    expect(r.selection.reads).toBe(0);
    expect(r.holds).toEqual([]);
    expect(r.clip.reads).toBe(0);
  });
});

describe("the key takes A, then B", () => {
  it("with nothing marked the key takes A, then B, then refuses", async () => {
    const r = rig({ selection: selected("first selection") });
    const a = await capture(r.store, r.deps);
    expect("taken" in a && a.taken.label).toBe("A");
    r.read.mockResolvedValueOnce(selected("second selection"));
    const b = await capture(r.store, r.deps);
    expect("taken" in b && b.taken.label).toBe("B");
    const reads = r.read.mock.calls.length;
    const third = await capture(r.store, r.deps);
    expect(third).toEqual({ refused: "both-taken", said: "You have A and B. Clear one first." });
    expect(third.said).toBe(BOTH_TAKEN_SAID);
    expect(r.read.mock.calls.length).toBe(reads); // nothing read for a refused press
    expect(r.store.all().map((m) => [m.label, m.text])).toEqual([
      ["A", "first selection"],
      ["B", "second selection"],
    ]);
    // "mark this as A" replaces A.
    r.read.mockResolvedValueOnce(selected("replacement"));
    const again = await capture(r.store, r.deps, "A");
    expect("taken" in again && again.taken.label).toBe("A");
    expect(r.store.get("A")?.text).toBe("replacement");
  });

  it("holds the switch only around the one read, and releases it", async () => {
    const r = rig({ selection: selected("held for this read") });
    let heldDuringRead = false;
    r.read.mockImplementationOnce(async () => {
      heldDuringRead = r.hold.mock.calls.length === 1 && r.released.length === 0;
      return selected("held for this read");
    });
    await capture(r.store, r.deps);
    expect(r.hold).toHaveBeenCalledTimes(1);
    expect(r.hold).toHaveBeenCalledWith("these-two:capture");
    expect(heldDuringRead).toBe(true);
    expect(r.released).toEqual(["these-two:capture"]);
    // A read that fails still lets go.
    r.read.mockRejectedValueOnce(new Error("bus gone"));
    await capture(r.store, r.deps);
    expect(r.released).toEqual(["these-two:capture", "these-two:capture"]);
    // With the setting keeping the switch on, the capture takes no hold of its own.
    const kept = rig({ selection: selected("kept on"), keepSwitchOn: () => true });
    await capture(kept.store, kept.deps);
    expect(kept.hold).not.toHaveBeenCalled();
  });

  it("the IDE route takes no hold, and the bus is not read", async () => {
    const r = rig();
    r.ide.mockResolvedValueOnce({
      text: "int total = base + bonus;",
      file: "/repo/Source/MyActor.cpp",
      startLine: 118,
      endLine: 118,
      documentVersion: 7,
      unsaved: false,
      ide: "vscode",
    });
    const out = await capture(r.store, r.deps);
    expect("taken" in out && out.taken.route).toBe("ide");
    expect("taken" in out && out.taken.source).toBe("VS Code");
    expect(r.ide).toHaveBeenCalledWith(KONSOLE.app, KONSOLE.title);
    expect(r.hold).not.toHaveBeenCalled();
    expect(r.read).not.toHaveBeenCalled();
  });

  it("a read from another program than the window checked is not kept", async () => {
    const r = rig({ selection: selected("from the window behind", { pid: 9999 }) });
    const out = await capture(r.store, r.deps);
    expect("refused" in out && out.refused).toBe("nothing");
    expect(r.store.all()).toEqual([]);
  });
});

describe("copy, then mark", () => {
  it("a Chrome window without accessibility offers copy, then mark; the Chrome note is said once", async () => {
    const r = rig({
      window: { ...KONSOLE, app: "google-chrome", title: "Docs — Google Chrome", pid: 5100 },
      selection: { none: "not-on-bus" },
    });
    const first = await capture(r.store, r.deps);
    expect("copyThenMark" in first && first.copyThenMark).toBe("chrome");
    expect(first.said).toContain(
      "I can't see selections in Chrome unless it was started with accessibility on.",
    );
    expect(first.said).toContain(CHROME_LAUNCHER_NOTE);
    expect(first.said).toContain("Copy it and press the key again.");
    expect(r.chrome.noted).toBe(1);
    expect(r.deps.clipboard.pending()).toBe(true);
    // The second press, nothing new copied: refused, and the snapshot is gone.
    const second = await capture(r.store, r.deps);
    expect("clipboard" in second && second.clipboard).toBe("unchanged");
    // Next time round: the same offer, without the launcher sentence.
    const third = await capture(r.store, r.deps);
    expect("copyThenMark" in third && third.copyThenMark).toBe("chrome");
    expect(third.said).not.toContain(CHROME_LAUNCHER_NOTE);
    expect(third.said).not.toContain("launcher");
    expect(r.chrome.noted).toBe(1);
  });

  it("a press with nothing readable snapshots the clipboard; the next press within 30 s takes the copied text", async () => {
    const r = rig({
      window: { ...KONSOLE, app: "org.kde.okular", title: "manual.pdf — Okular" },
      selection: { none: "not-on-bus" },
    });
    const first = await capture(r.store, r.deps);
    expect("copyThenMark" in first && first.copyThenMark).toBe("not-readable");
    expect(first.said).toBe(
      "I can't see what's selected in Okular. Copy it and press the key again.",
    );
    expect(r.store.all()).toEqual([]);
    expect(r.store.view(noHide, [], null).awaitingCopy).toBe(false); // the store's own default
    r.clip.current = "Ammo pool exhausted";
    r.clock.now += 29_000;
    const second = await capture(r.store, r.deps);
    expect("taken" in second && second.taken.route).toBe("clipboard");
    expect(r.store.get("A")?.text).toBe("Ammo pool exhausted");
    expect(second.said).toBe("A: 1 line copied from Okular; I couldn't find it in your project.");
    expect(r.deps.clipboard.pending()).toBe(false);

    // Past 30 s it is not taken.
    const late = rig({ window: KONSOLE, selection: { none: "no-selection" } });
    const offered = await capture(late.store, late.deps);
    expect(offered.said).toBe(
      "I don't see anything selected in Konsole. Select it, or copy it, and press the key again.",
    );
    late.clip.current = "copied too late";
    late.clock.now += 31_000;
    const tooLate = await capture(late.store, late.deps);
    expect("clipboard" in tooLate && tooLate.clipboard).toBe("too-late");
    expect(late.store.all()).toEqual([]);
  });

  it("a password-like clipboard item is refused with her words", async () => {
    const r = rig({ selection: { none: "not-on-bus" } });
    await capture(r.store, r.deps);
    r.clip.current = "Zq7#mK2$pL9@wX4!";
    const out = await capture(r.store, r.deps);
    expect(out).toEqual({
      clipboard: "password-like",
      said: "That looks like a password; I won't take it.",
    });
    expect(r.store.all()).toEqual([]);
  });

  it("Firefox with the switch off says why", async () => {
    const r = rig({
      window: { ...KONSOLE, app: "firefox", title: "Docs — Mozilla Firefox", pid: 6100 },
      selection: { none: "no-selection" },
    });
    const out = await capture(r.store, r.deps);
    expect("copyThenMark" in out && out.copyThenMark).toBe("firefox-switch-off");
    expect(out.said).toContain("Firefox");
    expect(out.said).toContain("Copy it and press the key again.");
  });
});

describe("what a mark keeps", () => {
  it("a selection over 4,000 characters is cut and the mark says so", async () => {
    const long = `${"x".repeat(3_990)}\n${"y".repeat(10)}`; // 4,001 characters, as hands.py stops
    const r = rig({ selection: selected(long, { cut: true }) });
    const out = await capture(r.store, r.deps);
    expect("taken" in out && out.taken.text.length).toBe(4_000);
    expect(out.said).toMatch(/I kept the first 4,000 characters\.$/);
    expect(r.store.view(noHide, [], null).marks[0]?.cut).toBe(true);

    // A long clipboard text is cut the same way.
    const c = rig({ selection: { none: "not-on-bus" } });
    await capture(c.store, c.deps);
    c.clip.current = "word ".repeat(1_000);
    const took = await capture(c.store, c.deps);
    expect("taken" in took && took.taken.text.length).toBe(4_000);
    expect(c.store.view(noHide, [], null).marks[0]?.cut).toBe(true);
    // A short one is not.
    const s = rig({ selection: selected("short") });
    await capture(s.store, s.deps);
    expect(s.store.view(noHide, [], null).marks[0]?.cut).toBe(false);
  });

  it("selection text is redacted before it is kept", async () => {
    const r = rig({ selection: selected("token=ghp_abcdefghijklmnopqrstuvwxyz0123456789AB") });
    const out = await capture(r.store, r.deps);
    expect("taken" in out && out.taken.text).not.toContain(
      "ghp_abcdefghijklmnopqrstuvwxyz0123456789AB",
    );
  });

  it("capture while locked is refused, and nothing is read", async () => {
    const r = rig({ locked: () => true, selection: selected("never read") });
    expect(await capture(r.store, r.deps)).toEqual({ refused: "locked", said: LOCKED_SAID });
    expect(r.ide).not.toHaveBeenCalled();
    expect(r.read).not.toHaveBeenCalled();
    expect(r.hold).not.toHaveBeenCalled();
    expect(r.clip.reads).toBe(0);
  });

  it("a lock that comes while reading drops what was read", async () => {
    let locked = false;
    const r = rig({ locked: () => locked });
    r.read.mockImplementationOnce(async () => {
      locked = true;
      return selected("read as the screen locked");
    });
    expect(await capture(r.store, r.deps)).toEqual({ refused: "locked", said: LOCKED_SAID });
    expect(r.store.all()).toEqual([]);
  });
});

describe("a lock seen after any wait stops the press there", () => {
  /** A rig whose `locked()` turns true at the named step, while that step is under way. */
  function lockingRig(at: "foreground" | "ide" | "hold" | "read" | "clipboard") {
    const state = { locked: false };
    const lock = (): void => {
      state.locked = true;
    };
    const r = rig({
      locked: () => state.locked,
      selection: { none: "not-on-bus" },
    });
    const { deps } = r;
    const foreground = deps.foreground;
    deps.foreground = async () => {
      if (at === "foreground") lock();
      return foreground();
    };
    r.ide.mockImplementation(async () => {
      if (at === "ide") lock();
      return null;
    });
    r.hold.mockImplementation(async (holder) => {
      if (at === "hold") lock();
      return () => void r.released.push(holder);
    });
    r.read.mockImplementation(async () => {
      if (at === "read") lock();
      return selected("read as the lock came");
    });
    const readCurrent = { calls: 0 };
    deps.clipboard = new ClipboardMark({
      source: {
        readCurrent: async () => {
          readCurrent.calls += 1;
          if (at === "clipboard") lock();
          return "on the clipboard";
        },
      },
      now: () => r.clock.now,
    });
    if (at !== "read") r.read.mockImplementation(async () => ({ none: "not-on-bus" }));
    return { r, readCurrent };
  }

  it("during the window read: nothing is asked, held or read", async () => {
    const { r, readCurrent } = lockingRig("foreground");
    expect(await capture(r.store, r.deps)).toEqual({ refused: "locked", said: LOCKED_SAID });
    expect(r.ide).not.toHaveBeenCalled();
    expect(r.hold).not.toHaveBeenCalled();
    expect(r.read).not.toHaveBeenCalled();
    expect(readCurrent.calls).toBe(0);
  });

  it("during the IDE query: no hold, no bus read, no clipboard read", async () => {
    const { r, readCurrent } = lockingRig("ide");
    expect(await capture(r.store, r.deps)).toEqual({ refused: "locked", said: LOCKED_SAID });
    expect(r.hold).not.toHaveBeenCalled();
    expect(r.read).not.toHaveBeenCalled();
    expect(readCurrent.calls).toBe(0);
    expect(r.deps.clipboard.pending()).toBe(false);
  });

  it("while the switch is being held: the bus is not read, and the hold is let go", async () => {
    const { r, readCurrent } = lockingRig("hold");
    expect(await capture(r.store, r.deps)).toEqual({ refused: "locked", said: LOCKED_SAID });
    expect(r.read).not.toHaveBeenCalled();
    expect(r.released).toEqual(["these-two:capture"]);
    expect(readCurrent.calls).toBe(0);
  });

  it("during the bus read: what was read is not kept, and the clipboard is not read", async () => {
    const { r, readCurrent } = lockingRig("read");
    expect(await capture(r.store, r.deps)).toEqual({ refused: "locked", said: LOCKED_SAID });
    expect(r.store.all()).toEqual([]);
    expect(readCurrent.calls).toBe(0);
    expect(r.logged).toEqual([]);
  });

  it("during the first press's clipboard read: no snapshot is left, and no Chrome note", async () => {
    const { r } = lockingRig("clipboard");
    r.deps.foreground = async () => ({ ...KONSOLE, app: "google-chrome", title: "Docs" });
    expect(await capture(r.store, r.deps)).toEqual({ refused: "locked", said: LOCKED_SAID });
    expect(r.deps.clipboard.pending()).toBe(false);
    expect(r.chrome.noted).toBe(0);
  });

  it("during the second press's clipboard read: nothing is taken", async () => {
    const state = { locked: false };
    const r = rig({ locked: () => state.locked, selection: { none: "not-on-bus" } });
    await capture(r.store, r.deps);
    expect(r.deps.clipboard.pending()).toBe(true);
    r.clip.current = "copied, then the lock";
    const take = r.deps.clipboard.take.bind(r.deps.clipboard);
    r.deps.clipboard.take = async () => {
      const out = await take();
      state.locked = true;
      return out;
    };
    expect(await capture(r.store, r.deps)).toEqual({ refused: "locked", said: LOCKED_SAID });
    expect(r.store.all()).toEqual([]);
    expect(r.deps.clipboard.pending()).toBe(false);
  });
});

describe("the same window, without a pid to compare", () => {
  it("the bus's program name stands in for the pid", async () => {
    const r = rig({
      window: { ...KONSOLE, pid: null },
      selection: selected("from konsole", { pid: 0, app: "konsole" }),
    });
    const out = await capture(r.store, r.deps);
    expect("taken" in out && out.taken.route).toBe("atspi");
  });

  it("another program's name means the window changed: nothing is kept", async () => {
    const r = rig({
      window: { ...KONSOLE, pid: null },
      selection: selected("from the window behind", { app: "Firefox" }),
    });
    expect(await capture(r.store, r.deps)).toEqual({
      refused: "nothing",
      said: WINDOW_CHANGED_SAID,
    });
    expect(r.store.all()).toEqual([]);
  });

  it("with neither a pid nor a name to compare, the bus's text is not used: copy, then mark", async () => {
    const r = rig({
      window: { ...KONSOLE, pid: null },
      selection: selected("cannot tell whose", { pid: 0, app: "" }),
    });
    const out = await capture(r.store, r.deps);
    expect("copyThenMark" in out && out.copyThenMark).toBe("not-readable");
    expect(r.store.all()).toEqual([]);
    expect(r.deps.clipboard.pending()).toBe(true);
  });
});

describe("a press in an excluded window", () => {
  it("drops a copy still awaited, so the next press elsewhere cannot take it", async () => {
    const excluded = { now: false };
    const r = rig({
      isExcluded: () => excluded.now,
      selection: { none: "not-on-bus" },
    });
    await capture(r.store, r.deps);
    expect(r.deps.clipboard.pending()).toBe(true);
    excluded.now = true;
    expect(await capture(r.store, r.deps)).toEqual({ refused: "excluded", said: EXCLUDED_SAID });
    expect(r.deps.clipboard.pending()).toBe(false);
    excluded.now = false;
    r.clip.current = "copied inside the excluded window";
    const third = await capture(r.store, r.deps);
    expect("copyThenMark" in third).toBe(true); // a fresh first press, not a take
    expect(r.store.all()).toEqual([]);
  });

  it("an IDE selection in a file of an excluded folder is refused as excluded", async () => {
    const r = rig({
      window: { ...KONSOLE, app: "code", title: "Secret.cpp — Visual Studio Code" },
      isExcluded: (t) => t.path?.startsWith("/home/him/Secret/") === true,
    });
    r.ide.mockResolvedValue({
      text: "int secret = 1;",
      file: "/home/him/Secret/Secret.cpp",
      startLine: 3,
      endLine: 3,
      documentVersion: 1,
      unsaved: false,
      ide: "vscode",
    });
    expect(await capture(r.store, r.deps)).toEqual({ refused: "excluded", said: EXCLUDED_SAID });
    expect(r.store.all()).toEqual([]);
    expect(r.read).not.toHaveBeenCalled();
  });
});

describe("what she says about a mark that is hidden now", () => {
  it("names only the label", async () => {
    const r = rig({ selection: selected("CanaryHiddenText"), hiddenNow: () => true });
    const out = await capture(r.store, r.deps);
    expect(out.said).toBe(hiddenMarkSaid("A"));
    expect(out.said).toBe("A: marked. It's somewhere you've kept me out of, so I won't show it.");
  });
});

describe("an IDE selection of exactly 4,000 characters", () => {
  const line = `${"x".repeat(99)}\n`;
  const ideRig = (startLine: number, endLine: number) => {
    const r = rig({ window: { ...KONSOLE, app: "code", title: "A.cpp — Visual Studio Code" } });
    r.ide.mockResolvedValue({
      text: line.repeat(40),
      file: "/home/him/Shooter/A.cpp",
      startLine,
      endLine,
      documentVersion: 1,
      unsaved: false,
      ide: "vscode",
    });
    return r;
  };

  it("is not called cut when its lines are all there", async () => {
    const r = ideRig(1, 40);
    const out = await capture(r.store, r.deps);
    expect(out.said).not.toContain("4,000");
    expect(r.store.view(noHide, [], null).marks[0]?.cut).toBe(false);
  });

  it("is not called cut when the IDE sent no range", async () => {
    const r = ideRig(0, 0);
    await capture(r.store, r.deps);
    expect(r.store.view(noHide, [], null).marks[0]?.cut).toBe(false);
  });

  it("is called cut when the IDE's range holds more lines than arrived", async () => {
    const r = ideRig(1, 90);
    const out = await capture(r.store, r.deps);
    expect(out.said).toContain("I kept the first 4,000 characters.");
    expect(r.store.view(noHide, [], null).marks[0]?.cut).toBe(true);
  });
});

describe("the mark store", () => {
  function plain(label: "A" | "B", text: string, over: Partial<Mark> = {}): Mark {
    return {
      label,
      route: "atspi",
      source: "Konsole",
      text,
      takenAt: T0,
      windowRect: null,
      textRect: null,
      anchor: null,
      stale: null,
      ...over,
    };
  }

  it("a mark hidden now never goes to her turn, and does not count as used", () => {
    const clock = { now: T0 };
    const hidden = new Set<string>(["A"]);
    const store = new MarkStore({
      now: () => clock.now,
      idleMs: 60_000,
      onChange: () => undefined,
      hiddenNow: (mark) => hidden.has(mark.label),
    });
    const mark = (label: "A" | "B", text: string): Mark => ({
      label,
      route: "atspi",
      source: "Konsole",
      text,
      takenAt: T0,
      windowRect: null,
      textRect: null,
      anchor: null,
      stale: null,
    });
    store.put(mark("A", "CanaryHiddenNow"));
    store.put(mark("B", "shown"));
    expect(store.forTurn().map((m) => m.label)).toEqual(["B"]);
    hidden.add("B");
    clock.now += 59_000;
    expect(store.forTurn()).toEqual([]); // nothing shown: not a use
    clock.now += 2_000;
    expect(store.all()).toEqual([]); // so both expired on time
  });

  it("marks unused for 15 minutes are dropped", () => {
    const clock = { now: T0 };
    const changes: { view: MarksView; why: string }[] = [];
    const store = new MarkStore({
      now: () => clock.now,
      onChange: (view, why) => void changes.push({ view, why }),
    });
    store.put(plain("A", "a"));
    clock.now += 10 * 60_000;
    expect(store.forTurn()).toHaveLength(1); // used in a turn: the 15 minutes start again
    clock.now += 14 * 60_000;
    expect(store.all()).toHaveLength(1);
    clock.now += 60_000;
    expect(store.all()).toEqual([]);
    expect(changes).toEqual([
      { view: { marks: [], evidence: [], notice: null, awaitingCopy: false }, why: "idle" },
    ]);
    expect(store.next()).toBe("A");
  });

  it("the panel clears at 15 minutes with no turn and no press", () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const changes: string[] = [];
    const store = new MarkStore({
      now: Date.now,
      onChange: (_view, why) => void changes.push(why),
    });
    store.put(plain("A", "a"));
    store.put(plain("B", "b"));
    vi.advanceTimersByTime(15 * 60_000 - 1);
    expect(changes).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(changes).toEqual(["idle"]);
    store.dispose();
  });

  it("the view never carries mark text beyond the 3-line preview, and none when hidden", () => {
    const store = new MarkStore({ now: () => T0, onChange: () => undefined });
    const lines = [
      "line one",
      "line two",
      "line three",
      "CANARY-four",
      "five",
      "six",
      "seven",
      "eight",
      "nine",
      "ten",
    ];
    const anchor: FileAnchor = {
      kind: "file",
      path: "/home/him/repo/Source/Shooter/MyActor.cpp",
      shownPath: "Source/Shooter/MyActor.cpp",
      startLine: 118,
      endLine: 127,
      linesHash: "h",
      branch: "main",
      commit: "3f2a91c",
      uncommitted: false,
      unsaved: false,
      documentVersion: null,
      side: "new",
    };
    store.put(plain("A", lines.join("\n"), { anchor }), {
      origin: { app: "code", title: "MyActor.cpp" },
    });
    store.put(plain("B", `${"w".repeat(900)}\nsecond`));
    const view = store.view(noHide, [{ tag: "for", text: "Ammo appears in both" }], null);
    const [a, b] = view.marks;
    expect(a?.preview).toBe("line one\nline two\nline three");
    expect(a?.moreLines).toBe(7);
    expect(a?.place).toBe("Source/Shooter/MyActor.cpp:118-127");
    expect(a?.revision).toBe("main @ 3f2a91c · committed");
    expect(a?.openPath).toBe(anchor.path);
    expect(JSON.stringify(view)).not.toContain("CANARY");
    expect(b?.preview.length).toBe(400);
    expect(view.evidence).toEqual([{ tag: "for", text: "Ammo appears in both" }]);

    const hidden = store.view(
      (m) => m.label === "A",
      [{ tag: "for", text: "Ammo appears in both" }],
      null,
    );
    const [ha] = hidden.marks;
    expect(ha).toEqual({
      label: "A",
      source: "Konsole",
      route: "atspi",
      takenAt: T0,
      cut: false,
      place: null,
      revision: null,
      preview: "",
      moreLines: 0,
      stale: null,
      hidden: true,
    });
    const shown = JSON.stringify(hidden.marks[0]);
    for (const line of lines) expect(shown).not.toContain(line);
    // Evidence names words from both marks: none while one is hidden.
    expect(hidden.evidence).toEqual([]);
  });
});

describe("what she says and logs", () => {
  let project = "";
  const logLine =
    "[2026.12.15-16.04.33:123][ 42]LogShooter: Warning: Ammo pool exhausted in AMyActor::Fire";

  beforeAll(() => {
    project = mkdtempSync(join(tmpdir(), "these-two-capture-"));
    const logs = join(project, "Saved", "Logs");
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(project, "ShooterGame.uproject"), "{}\n");
    // The header and the first line agree as local time, so this log's times are local.
    const body = [
      "Log file open, 12/15/26 16:00:00",
      "[2026.12.15-16.00.00:000][  0]LogInit: Display: Starting",
    ];
    while (body.length < 4_211) {
      body.push(`[2026.12.15-16.01.00:000][  1]LogTemp: Display: filler ${body.length + 1}`);
    }
    body.push(logLine);
    body.push("[2026.12.15-16.05.00:000][ 43]LogTemp: Display: after");
    writeFileSync(join(logs, "ShooterGame.log"), `${body.join("\n")}\n`);
  });
  afterAll(() => {
    rmSync(project, { recursive: true, force: true });
  });

  it(
    "spoken labels",
    async () => {
      const anchor: AnchorDeps = {
        ...NO_ANCHOR,
        readLogLine,
        unrealProject: () => ({
          projectName: "ShooterGame",
          projectDir: project,
          logsDir: join(project, "Saved", "Logs"),
        }),
      };
      const r = rig({ selection: selected(logLine), anchor });
      const out = await capture(r.store, r.deps);
      expect(out.said).toBe("A: a warning in ShooterGame.log, line 4,212, at 16:04.");
      const a = r.store.get("A")?.anchor;
      expect(a?.kind === "log" && a.loggedAtMs !== null && formatClock(a.loggedAtMs)).toBe("16:04");

      // The other two forms, from spec §1.
      const change: Mark = {
        label: "B",
        route: "ide",
        source: "VS Code",
        text: "x",
        takenAt: T0,
        windowRect: null,
        textRect: null,
        anchor: {
          kind: "file",
          path: "/repo/Source/Shooter/MyActor.cpp",
          shownPath: "Source/Shooter/MyActor.cpp",
          startLine: 118,
          endLine: 131,
          linesHash: "h",
          branch: "main",
          commit: "3f2a91c",
          uncommitted: true,
          unsaved: false,
          documentVersion: 3,
          side: "new",
        },
        stale: null,
      };
      expect(spokenLabel(change, false)).toBe(
        "B: your change in MyActor.cpp, lines 118 to 131, uncommitted, on main.",
      );
      const copied: Mark = {
        ...change,
        route: "clipboard",
        source: "Firefox",
        text: Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n"),
        anchor: null,
      };
      expect(spokenLabel(copied, false)).toBe(
        "B: 12 lines copied from Firefox; I couldn't find them in your project.",
      );
    },
    testLimit(20_000),
  );

  it("a file outside git is never called committed: her words and the card say so (M1)", () => {
    const outside: Mark = {
      label: "B",
      route: "atspi",
      source: "Konsole",
      text: "x",
      takenAt: T0,
      windowRect: null,
      textRect: null,
      anchor: {
        kind: "file",
        path: "/home/him/notes/fix.cpp",
        shownPath: "fix.cpp",
        startLine: 3,
        endLine: 4,
        linesHash: "h",
        branch: null,
        commit: null,
        uncommitted: false,
        unsaved: null,
        documentVersion: null,
        side: "new",
      },
      stale: null,
    };
    expect(spokenLabel(outside, false)).toBe(
      "B: your change in fix.cpp, lines 3 to 4, not in git.",
    );
    expect(revisionOf(outside.anchor)).toBe("not in git");
    // In a repository with no commit yet there is a branch but nothing committed.
    const fresh = { ...outside, anchor: { ...outside.anchor, branch: "main" } } as Mark;
    expect(spokenLabel(fresh, false)).toBe(
      "B: your change in fix.cpp, lines 3 to 4, uncommitted, on main.",
    );
    expect(revisionOf(fresh.anchor)).toBe("main · uncommitted");
    // With a commit it is committed, as before.
    const kept = {
      ...outside,
      anchor: { ...outside.anchor, branch: "main", commit: "3f2a91c" },
    } as Mark;
    expect(revisionOf(kept.anchor)).toBe("main @ 3f2a91c · committed");
  });

  it(
    "a warning that appears more than once: her words and the panel say how often, and which she took (R74)",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "these-two-repeats-"));
      try {
        const logs = join(dir, "Saved", "Logs");
        mkdirSync(logs, { recursive: true });
        writeFileSync(join(dir, "ShooterGame.uproject"), "{}\n");
        const warning = (at: string, frame: number): string =>
          `[2026.12.15-${at}][${frame}]LogShooter: Warning: Ammo pool exhausted in AMyActor::Fire`;
        writeFileSync(
          join(logs, "ShooterGame.log"),
          [
            "Log file open, 12/15/26 16:00:00",
            "[2026.12.15-16.00.00:000][  0]LogInit: Display: Starting",
            warning("16.01.10:000", 10),
            warning("16.02.20:000", 20),
            warning("16.04.33:123", 42),
            "",
          ].join("\n"),
        );
        const r = wiringRig({
          anchor: {
            ...NO_ANCHOR,
            readLogLine,
            unrealProject: () => ({ projectName: "ShooterGame", projectDir: dir, logsDir: logs }),
          },
        });
        // Copied from the Output Log panel: no time, so the newest of the three is taken.
        r.selection.next = selectedText(
          "LogShooter: Warning: Ammo pool exhausted in AMyActor::Fire",
        );
        const view = await r.wiring.capture();
        expect(view.notice).toBe(
          "A: a warning in ShooterGame.log, line 5, at 16:04. It appears 3 times; I took the one at 16:04:33.",
        );
        expect(view.marks[0]?.repeats).toBe("appears 3 times; I took the one at 16:04:33");

        // Found once, it says nothing of it.
        const once = wiringRig({
          anchor: {
            ...NO_ANCHOR,
            readLogLine,
            unrealProject: () => ({ projectName: "ShooterGame", projectDir: dir, logsDir: logs }),
          },
        });
        once.selection.next = selectedText(warning("16.02.20:000", 20));
        const one = await once.wiring.capture();
        expect(one.notice).toBe("A: a warning in ShooterGame.log, line 4, at 16:02.");
        expect(one.marks[0]).not.toHaveProperty("repeats");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    testLimit(30_000),
  );

  it("the capture's log line holds no text, title or path", async () => {
    const text = "CANARY-TEXT reading /home/him/secret/path.cpp";
    const r = rig({ selection: selected(text) });
    await capture(r.store, r.deps);
    expect(r.logged).toEqual([
      `mark A: route=atspi source=Konsole chars=${text.length} anchored=no stale=no`,
    ]);
    const line = r.logged.join("\n");
    expect(line).not.toContain("CANARY");
    expect(line).not.toContain("secret");
    expect(line).not.toContain("/home");
    // Nothing is logged for a refused press.
    const refused = rig({ isExcluded: () => true });
    await capture(refused.store, refused.deps);
    expect(refused.logged).toEqual([]);
  });
});

describe("it stays on this PC", () => {
  it("the marks event never reaches the phone", () => {
    const view: MarksView = {
      marks: [
        {
          label: "A",
          source: "Konsole",
          route: "atspi",
          takenAt: T0,
          place: "ShooterGame.log:4212",
          revision: null,
          preview: "LogShooter: Warning: CANARY",
          moreLines: 0,
          cut: false,
          stale: null,
          hidden: false,
          openPath: "/home/him/ShooterGame/Saved/Logs/ShooterGame.log",
        },
      ],
      evidence: [{ tag: "for", text: "Ammo appears in both" }],
      notice: "A: a warning in ShooterGame.log, line 4,212, at 16:04.",
      awaitingCopy: false,
    };
    expect(toStationEvent({ type: "marks", view })).toBeNull();
  });
});
