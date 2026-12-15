import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AccessibilitySwitch,
  busctlSwitchBus,
  type RunProgram,
  stopAccessibilitySwitch,
  type SwitchBus,
} from "../src/core/accessibilitySwitch.ts";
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

  function owner(
    bus: SwitchBus,
    slept: number[] = [],
    env: NodeJS.ProcessEnv = {},
  ): AccessibilitySwitch {
    return new AccessibilitySwitch({
      bus,
      markerFile: marker,
      env,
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

  it("the marker goes when switching on failed after it was written", async () => {
    const bus = fakeBus({ enabled: false, screenReader: false });
    bus.write = () => Promise.reject(new Error("bus gone"));
    const owned = owner(bus);
    await owned.hold("hands");
    expect(existsSync(marker)).toBe(false);
  });

  it("switching on that timed out after it landed keeps the marker and the hold", async () => {
    const state = { enabled: false, screenReader: false };
    const bus = fakeBus(state);
    bus.write = (on) => {
      bus.writes.push(on);
      state.enabled = on; // the Set landed, but the call reported a timeout
      return Promise.reject(new Error("timeout"));
    };
    const owned = owner(bus);
    const release = await owned.hold("hands");
    expect(existsSync(marker)).toBe(true);
    release();
    await owned.settled();
    expect(bus.writes).toEqual([true, false]);
  });

  it("switching on that failed and cannot be shown to have landed removes the marker", async () => {
    const bus = fakeBus({ enabled: false, screenReader: false });
    let reads = 0;
    const read = bus.read.bind(bus);
    bus.read = () => (++reads > 1 ? Promise.reject(new Error("bus gone")) : read());
    bus.write = () => Promise.reject(new Error("timeout"));
    await owner(bus).hold("hands");
    expect(existsSync(marker)).toBe(false);
  });

  it("a marker kept by a failed switch-off survives a later hold, and the next last release switches off", async () => {
    const state = { enabled: false, screenReader: false };
    const bus = fakeBus(state);
    const owned = owner(bus);
    const first = await owned.hold("a");
    const read = bus.read.bind(bus);
    const write = bus.write.bind(bus);
    bus.read = () => Promise.reject(new Error("bus gone"));
    bus.write = () => Promise.reject(new Error("bus gone"));
    first();
    await owned.settled();
    expect(existsSync(marker)).toBe(true);
    // The bus is still down: this first hold's read fails, and must not take the kept marker away.
    const second = await owned.hold("b");
    expect(existsSync(marker)).toBe(true);
    bus.read = read;
    bus.write = write;
    second();
    await owned.settled();
    expect(bus.writes).toEqual([true, false]);
    expect(state.enabled).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });

  it("a marker that cannot be taken away does not fail the hold or leave its holder wrong", async () => {
    const bus = fakeBus({ enabled: false, screenReader: false });
    bus.write = () => Promise.reject(new Error("timeout"));
    let reads = 0;
    const read = bus.read.bind(bus);
    bus.read = () => (++reads > 1 ? Promise.reject(new Error("bus gone")) : read());
    const owned = new AccessibilitySwitch({
      bus,
      markerFile: marker,
      env: {},
      sleep: () => Promise.resolve(),
      removeMarker: () => Promise.reject(Object.assign(new Error("denied"), { code: "EACCES" })),
    });
    const release = await owned.hold("a");
    expect(owned.holders()).toEqual(["a"]);
    release();
    await owned.settled();
    expect(owned.holders()).toEqual([]);
  });

  it("a stop waits for a first hold still waking programs, and for its release", async () => {
    const bus = fakeBus({ enabled: false, screenReader: false });
    let wake: () => void = () => undefined;
    const owned = new AccessibilitySwitch({
      bus,
      markerFile: marker,
      env: {},
      sleep: () =>
        new Promise<void>((resolve) => {
          wake = resolve;
        }),
    });
    const holding = owned.hold("hands");
    await new Promise((resolve) => setTimeout(resolve, 20));
    let stopped = false;
    const stopping = stopAccessibilitySwitch(owned).then(() => {
      stopped = true;
    });
    wake();
    const release = await holding;
    release();
    await stopping;
    expect(stopped).toBe(true);
    expect(bus.writes).toEqual([true, false]);
  });

  it("the marker stays when switching off failed, and when the bus could not be read", async () => {
    const bus = fakeBus({ enabled: false, screenReader: false });
    const owned = owner(bus);
    const release = await owned.hold("hands");
    bus.write = () => Promise.reject(new Error("bus gone"));
    release();
    await owned.settled();
    expect(existsSync(marker)).toBe(true);

    const other = fakeBus({ enabled: false, screenReader: false });
    await rm(marker, { force: true });
    const second = owner(other);
    const again = await second.hold("hands");
    other.read = () => Promise.reject(new Error("bus gone"));
    again();
    await second.settled();
    expect(existsSync(marker)).toBe(true);
  });

  it("a private accessibility bus is never read, written or recovered", async () => {
    const bus = fakeBus({ enabled: false, screenReader: false });
    const read = vi.spyOn(bus, "read");
    const owned = owner(bus, [], { AT_SPI_BUS_ADDRESS: "unix:path=/tmp/private" });
    const release = await owned.hold("hands");
    release();
    release();
    await writeFile(marker, "1");
    await owned.recoverAfterCrash();
    await owned.settled();
    expect(read).not.toHaveBeenCalled();
    expect(bus.writes).toEqual([]);
    expect(existsSync(marker)).toBe(true);
  });

  it("a stop waits for the switch to go off", async () => {
    const bus = fakeBus({ enabled: false, screenReader: false });
    const finish: (() => void)[] = [];
    const write = bus.write.bind(bus);
    bus.write = (on) =>
      on ? write(on) : new Promise<void>((resolve) => finish.push(() => resolve(write(on))));
    const owned = owner(bus);
    const pending = owned.hold("hands");
    const release = await pending;
    // The release is queued a turn later by the hands, as Hands.releaseSwitchHold does.
    void Promise.resolve().then(release);
    let stopped = false;
    const stopping = stopAccessibilitySwitch(owned).then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopped).toBe(false);
    finish[0]?.();
    await stopping;
    expect(bus.writes).toEqual([true, false]);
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

describe("the switch's bus on a host without busctl", () => {
  it("falls back to gdbus, asking for busctl once", async () => {
    const calls: string[][] = [];
    const run: RunProgram = (file, args, _options, done) => {
      calls.push([file, ...args]);
      if (file === "busctl") {
        done(Object.assign(new Error("not found"), { code: "ENOENT" }), "");
      } else if (args.includes("org.freedesktop.DBus.Properties.Get")) {
        done(null, args.includes("IsEnabled") ? "(<true>,)\n" : "(<false>,)\n");
      } else done(null, "()\n");
    };
    const bus = busctlSwitchBus(run);
    expect(await bus.read()).toEqual({ enabled: true, screenReader: false });
    await bus.write(false);
    expect(calls.filter(([file]) => file === "busctl")).toHaveLength(1);
    const set = calls.find((call) => call.includes("org.freedesktop.DBus.Properties.Set"));
    expect(set?.[0]).toBe("gdbus");
    expect(set?.slice(-3)).toEqual(["org.a11y.Status", "IsEnabled", "<false>"]);
  });

  it("uses busctl when it is there", async () => {
    const calls: string[] = [];
    const run: RunProgram = (file, _args, _options, done) => {
      calls.push(file);
      done(null, "b true\n");
    };
    expect(await busctlSwitchBus(run).read()).toEqual({ enabled: true, screenReader: true });
    expect(new Set(calls)).toEqual(new Set(["busctl"]));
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
