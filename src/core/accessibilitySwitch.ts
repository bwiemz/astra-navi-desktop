import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** The desktop's own accessibility switch (org.a11y.Status), as the owner reads and sets it. */
export interface SwitchBus {
  read(): Promise<{ enabled: boolean; screenReader: boolean }>;
  write(on: boolean): Promise<void>;
}

const STATUS = ["org.a11y.Bus", "/org/a11y/bus", "org.a11y.Status"] as const;

/** How a program is run: the real execFile, or a stand-in in tests. */
export type RunProgram = (
  file: string,
  args: string[],
  options: { timeout: number },
  done: (error: NodeJS.ErrnoException | null, stdout: string) => void,
) => void;

function runWith(run: RunProgram, file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    run(file, args, { timeout: 4000 }, (error, stdout) =>
      error ? reject(error) : resolve(String(stdout)),
    );
  });
}

/**
 * Reads and sets the switch with `busctl --user get/set-property org.a11y.Bus /org/a11y/bus
 * org.a11y.Status IsEnabled|ScreenReaderEnabled`, or with `gdbus` on a host without busctl
 * (no systemd). Which of the two worked is remembered, so the missing one is asked for once.
 */
export function busctlSwitchBus(run: RunProgram = execFile as unknown as RunProgram): SwitchBus {
  let tool: "busctl" | "gdbus" = "busctl";
  const call = async (busctlArgs: string[], gdbusArgs: string[]): Promise<string> => {
    if (tool === "busctl") {
      try {
        return await runWith(run, "busctl", busctlArgs);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        tool = "gdbus";
      }
    }
    return runWith(run, "gdbus", gdbusArgs);
  };
  const get = async (property: string): Promise<boolean> => {
    const out = await call(
      ["--user", "get-property", ...STATUS, property],
      [
        "call",
        "--session",
        "--dest",
        STATUS[0],
        "--object-path",
        STATUS[1],
        "--method",
        "org.freedesktop.DBus.Properties.Get",
        STATUS[2],
        property,
      ],
    );
    const text = out.trim();
    return text === "b true" || text === "(<true>,)";
  };
  return {
    read: async () => ({
      enabled: await get("IsEnabled"),
      screenReader: await get("ScreenReaderEnabled"),
    }),
    write: async (on) => {
      const word = on ? "true" : "false";
      await call(
        ["--user", "set-property", ...STATUS, "IsEnabled", "b", word],
        [
          "call",
          "--session",
          "--dest",
          STATUS[0],
          "--object-path",
          STATUS[1],
          "--method",
          "org.freedesktop.DBus.Properties.Set",
          STATUS[2],
          "IsEnabled",
          `<${word}>`,
        ],
      );
    },
  };
}

const WAKE_MS = 1200;

/**
 * The one owner of the desktop's accessibility switch. Whoever needs it on (her hands, the
 * "these two" marking) holds it; it goes off only when the last holder lets go, and only if
 * this owner was the one that turned it on.
 */
export class AccessibilitySwitch {
  private readonly bus: SwitchBus;
  private readonly env: NodeJS.ProcessEnv;
  private readonly removeMarker: (file: string) => Promise<void>;
  private readonly markerFile: string;
  private readonly wakeMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly held: string[] = [];
  private weTurnedItOn = false;
  /** Serialises the first hold and the last release, so a hold never races a switch-off. */
  private chain: Promise<void> = Promise.resolve();

  constructor(deps: {
    bus: SwitchBus;
    markerFile: string;
    wakeMs?: number;
    sleep?: (ms: number) => Promise<void>;
    /** Defaults to process.env; a private accessibility bus (AT_SPI_BUS_ADDRESS) is never touched. */
    env?: NodeJS.ProcessEnv;
    /** Takes the marker file away; replaced in tests to make that fail. */
    removeMarker?: (file: string) => Promise<void>;
  }) {
    this.removeMarker = deps.removeMarker ?? ((file) => rm(file, { force: true }));
    this.env = deps.env ?? process.env;
    this.bus = deps.bus;
    this.markerFile = deps.markerFile;
    this.wakeMs = deps.wakeMs ?? WAKE_MS;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  holders(): readonly string[] {
    return [...this.held];
  }

  /** Resolves once every switch change asked for so far has been carried out. */
  async settled(): Promise<void> {
    // A release queued while this waited (a first hold's wake-up ending, say) is waited for too.
    for (;;) {
      const seen = this.chain;
      await seen;
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (this.chain === seen) return;
    }
  }

  /** Turns the switch on if needed and keeps it on until the returned release is called. */
  async hold(holder: string): Promise<() => void> {
    if (this.env["AT_SPI_BUS_ADDRESS"]) return () => undefined;
    const entered = this.chain.then(() => this.enter(holder));
    this.chain = entered.catch(() => undefined);
    try {
      await entered;
    } catch (error) {
      // A hold that failed must not leave its holder behind, or a later hold would not be the first.
      const at = this.held.indexOf(holder);
      if (at !== -1) this.held.splice(at, 1);
      throw error;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.chain = this.chain.then(() => this.leave(holder)).catch(() => undefined);
    };
  }

  /** A marker left by a run that died with the switch on by us: put it off, unless a screen reader needs it. */
  async recoverAfterCrash(): Promise<void> {
    if (this.env["AT_SPI_BUS_ADDRESS"]) return;
    const left = await readFile(this.markerFile).then(
      () => true,
      () => false,
    );
    if (!left) return;
    try {
      const state = await this.bus.read();
      if (state.enabled && !state.screenReader) await this.bus.write(false);
    } catch {
      // The bus is out of reach; the marker still goes, or it would be acted on at every start.
    }
    await this.removeMarker(this.markerFile).catch(() => undefined);
  }

  private async enter(holder: string): Promise<void> {
    const first = this.held.length === 0;
    this.held.push(holder);
    // Still on by us from a switch-off that failed: nothing to turn on, and not someone else's.
    if (!first || this.weTurnedItOn) return;
    let wroteMarker = false;
    try {
      const { enabled } = await this.bus.read();
      if (enabled) return;
      await mkdir(dirname(this.markerFile), { recursive: true });
      await writeFile(this.markerFile, "1");
      wroteMarker = true;
      try {
        await this.bus.write(true);
      } catch (error) {
        // A timeout can fire after the Set landed: look again before saying it did not.
        const landed = await this.bus.read().then(
          (now) => now.enabled,
          () => false,
        );
        if (!landed) throw error;
      }
      this.weTurnedItOn = true;
      await this.sleep(this.wakeMs);
    } catch {
      // Without the switch, toolkits that are always on still work, so a failure is let pass.
      // A marker for a switch we did not turn on would have a later start turn off someone else's.
      // Only a marker this call wrote: one kept by a failed switch-off still stands for a switch on by us.
      if (wroteMarker && !this.weTurnedItOn) {
        await this.removeMarker(this.markerFile).catch(() => undefined);
      }
    }
  }

  private async leave(holder: string): Promise<void> {
    const at = this.held.indexOf(holder);
    if (at === -1) return;
    this.held.splice(at, 1);
    if (this.held.length > 0 || !this.weTurnedItOn) return;
    this.weTurnedItOn = false;
    // A screen reader that started while we held the switch needs it left on. If the bus could
    // not be read or written, the switch is still on by us: the marker stays for the next start.
    try {
      const { screenReader } = await this.bus.read();
      if (!screenReader) await this.bus.write(false);
    } catch (error) {
      // Still on by us: the next last release tries again.
      this.weTurnedItOn = true;
      throw error;
    }
    await this.removeMarker(this.markerFile).catch(() => undefined);
  }
}

/** The daemon's owner: made on its data folder, with a crash's leftover marker already undone. */
export async function createAccessibilitySwitch(dataPath: string): Promise<AccessibilitySwitch> {
  const owner = new AccessibilitySwitch({
    bus: busctlSwitchBus(),
    markerFile: join(dataPath, "a11y-switch-ours"),
  });
  await owner.recoverAfterCrash();
  return owner;
}

/** At the end of a stop: runs the releases that the closing queued, then waits for the switch to go off. */
export async function stopAccessibilitySwitch(owner: AccessibilitySwitch | null): Promise<void> {
  if (!owner) return;
  await new Promise<void>((resolve) => setImmediate(resolve));
  await owner.settled();
}
