import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AccessibilitySwitch, type SwitchBus } from "../src/core/accessibilitySwitch.ts";
import { announceHostSkip, hostToolRequired } from "./helpers/hostTools.ts";
import { testLimit } from "./helpers/testLimit.ts";

/** A stand-in for the desktop's switch: the real one is never touched by a test. */
function fakeBus(state: { enabled: boolean; screenReader: boolean }): SwitchBus & {
  writes: boolean[];
} {
  const writes: boolean[] = [];
  return {
    writes,
    read: () => Promise.resolve({ ...state }),
    write: (on) => {
      writes.push(on);
      state.enabled = on;
      return Promise.resolve();
    },
  };
}

describe("the one owner of the accessibility switch", () => {
  let folder = "";
  let marker = "";
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "a11y-switch-"));
    marker = join(folder, "a11y-switch-ours");
  });
  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  function owner(bus: SwitchBus, slept: number[] = []): AccessibilitySwitch {
    return new AccessibilitySwitch({
      bus,
      markerFile: marker,
      sleep: (ms) => {
        slept.push(ms);
        return Promise.resolve();
      },
    });
  }

  it("the switch stays on while another holder holds it", async () => {
    const bus = fakeBus({ enabled: false, screenReader: false });
    const owned = owner(bus);
    const hands = await owned.hold("hands");
    const theseTwo = await owned.hold("these-two");
    expect(owned.holders()).toEqual(["hands", "these-two"]);
    hands();
    await owned.settled();
    expect(bus.writes).toEqual([true]);
    theseTwo();
    await owned.settled();
    expect(bus.writes).toEqual([true, false]);
  });

  it("the switch is never turned off when it was on before us", async () => {
    const bus = fakeBus({ enabled: true, screenReader: false });
    const owned = owner(bus);
    const release = await owned.hold("hands");
    release();
    release();
    await owned.settled();
    expect(bus.writes).toEqual([]);
  });

  it("the owner waits for programs to wake after switching on", async () => {
    const slept: number[] = [];
    const owned = owner(fakeBus({ enabled: false, screenReader: false }), slept);
    const release = await owned.hold("hands");
    const second = await owned.hold("these-two");
    expect(slept).toEqual([1200]);
    release();
    second();
  });

  it("a marker left by a crash turns the switch off at start only when no screen reader is on", async () => {
    await mkdir(folder, { recursive: true });
    await writeFile(marker, "1");
    const plain = fakeBus({ enabled: true, screenReader: false });
    await owner(plain).recoverAfterCrash();
    expect(plain.writes).toEqual([false]);
    expect(existsSync(marker)).toBe(false);

    await writeFile(marker, "1");
    const reader = fakeBus({ enabled: true, screenReader: true });
    await owner(reader).recoverAfterCrash();
    expect(reader.writes).toEqual([]);
    expect(existsSync(marker)).toBe(false);
  });

  it("the switch is left on when a screen reader started while we held it", async () => {
    const state = { enabled: false, screenReader: false };
    const bus = fakeBus(state);
    const owned = owner(bus);
    const release = await owned.hold("hands");
    state.screenReader = true;
    release();
    await owned.settled();
    expect(bus.writes).toEqual([true]);
    expect(existsSync(marker)).toBe(false);
  });

  it("a marker is written while the switch is on by us and removed when it goes off", async () => {
    const bus = fakeBus({ enabled: false, screenReader: false });
    const owned = owner(bus);
    const release = await owned.hold("hands");
    expect(existsSync(marker)).toBe(true);
    release();
    await owned.settled();
    expect(existsSync(marker)).toBe(false);
  });
});

const HANDS_PY = resolve(import.meta.dirname, "..", "hands", "hands.py");
const PYTHON_MISSING =
  process.platform === "linux" && spawnSync("python3", ["--version"]).status !== 0;
if (PYTHON_MISSING && !hostToolRequired()) {
  announceHostSkip("accessibilitySwitch", "python3 (to load hands.py) is not installed");
}

describe.skipIf(process.platform !== "linux" || (PYTHON_MISSING && !hostToolRequired()))(
  "hands.py leaves the switch to its owner",
  () => {
    function sets(owned: boolean): string[] {
      const script = [
        "import importlib.util, os, sys",
        'spec = importlib.util.spec_from_file_location("hands_under_test", sys.argv[1])',
        "hands = importlib.util.module_from_spec(spec)",
        "spec.loader.exec_module(hands)",
        "calls = []",
        "class Reply:",
        "    def unpack(self): return (False,)",
        "class Status:",
        "    def call_sync(self, name, *rest):",
        "        calls.append(name)",
        "        return Reply()",
        "class Variant:",
        "    def __init__(self, *a): pass",
        "class FakeGLib:",
        "    Variant = Variant",
        "class FakeFlags:",
        "    NONE = 0",
        "class FakeGio:",
        "    DBusCallFlags = FakeFlags",
        "hands.GLib = FakeGLib",
        "hands.Gio = FakeGio",
        "hands.time.sleep = lambda s: None",
        "os.environ.pop('AT_SPI_BUS_ADDRESS', None)",
        "controls = hands.Controls()",
        "controls._status = lambda: Status()",
        "controls._switch_on()",
        "controls.enabled_by_us = True",
        "controls.switch_off()",
        'print(",".join(c for c in calls if c == "Set"))',
      ].join("\n");
      const ran = spawnSync("python3", ["-I", "-c", script, HANDS_PY], {
        encoding: "utf8",
        timeout: 20_000,
        env: owned
          ? { ...process.env, ASTRA_NAVI_A11Y_SWITCH_OWNED: "1" }
          : { ...process.env, ASTRA_NAVI_A11Y_SWITCH_OWNED: "" },
      });
      expect(ran.status, ran.stderr).toBe(0);
      return ran.stdout.trim().split(",").filter(Boolean);
    }

    it(
      "makes no Set call when the owner holds the switch",
      () => {
        expect(sets(true)).toEqual([]);
      },
      testLimit(20_000),
    );

    it(
      "sets the switch itself when no owner is given",
      () => {
        // _switch_on sets once; switch_off (enabled_by_us was true) sets again.
        expect(sets(false)).toEqual(["Set", "Set"]);
      },
      testLimit(20_000),
    );
  },
);
