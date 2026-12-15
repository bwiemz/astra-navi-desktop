import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** The desktop's own accessibility switch (org.a11y.Status), as the owner reads and sets it. */
export interface SwitchBus {
  read(): Promise<{ enabled: boolean; screenReader: boolean }>;
  write(on: boolean): Promise<void>;
}

const STATUS = ["--user", "org.a11y.Bus", "/org/a11y/bus", "org.a11y.Status"] as const;

function busctl(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("busctl", args, { timeout: 4000 }, (error, stdout) =>
      error ? reject(error) : resolve(stdout),
    );
  });
}

/** `busctl --user get/set-property org.a11y.Bus /org/a11y/bus org.a11y.Status IsEnabled|ScreenReaderEnabled`. */
export function busctlSwitchBus(): SwitchBus {
  const get = async (property: string): Promise<boolean> =>
    (await busctl(["--user", "get-property", ...STATUS.slice(1), property])).trim() === "b true";
  return {
    read: async () => ({
      enabled: await get("IsEnabled"),
      screenReader: await get("ScreenReaderEnabled"),
    }),
    write: async (on) => {
      await busctl([
        "--user",
        "set-property",
        ...STATUS.slice(1),
        "IsEnabled",
        "b",
        on ? "true" : "false",
      ]);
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
  }) {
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
    await this.chain;
  }

  /** Turns the switch on if needed and keeps it on until the returned release is called. */
  async hold(holder: string): Promise<() => void> {
    const entered = this.chain.then(() => this.enter(holder));
    this.chain = entered.catch(() => undefined);
    await entered;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.chain = this.chain.then(() => this.leave(holder)).catch(() => undefined);
    };
  }

  /** A marker left by a run that died with the switch on by us: put it off, unless a screen reader needs it. */
  async recoverAfterCrash(): Promise<void> {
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
    await rm(this.markerFile, { force: true });
  }

  private async enter(holder: string): Promise<void> {
    const first = this.held.length === 0;
    this.held.push(holder);
    if (!first) return;
    try {
      const { enabled } = await this.bus.read();
      if (enabled) return;
      await mkdir(dirname(this.markerFile), { recursive: true });
      await writeFile(this.markerFile, "1");
      await this.bus.write(true);
      this.weTurnedItOn = true;
      await this.sleep(this.wakeMs);
    } catch {
      // Without the switch, toolkits that are always on still work, so a failure is let pass.
    }
  }

  private async leave(holder: string): Promise<void> {
    const at = this.held.indexOf(holder);
    if (at === -1) return;
    this.held.splice(at, 1);
    if (this.held.length > 0 || !this.weTurnedItOn) return;
    this.weTurnedItOn = false;
    try {
      // A screen reader that started while we held the switch needs it left on.
      const { screenReader } = await this.bus.read();
      if (!screenReader) await this.bus.write(false);
    } finally {
      await rm(this.markerFile, { force: true });
    }
  }
}
