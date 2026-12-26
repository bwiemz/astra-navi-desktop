import {
  execFile,
  execFileSync,
  spawn,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import {
  AntiCheatBoundaryError,
  assertAntiCheatBoundary,
  findProtectedGameTarget,
  type AntiCheatBoundaryGuard,
} from "./antiCheatGuard.ts";
import type { AccessibilitySwitch } from "./accessibilitySwitch.ts";
import type { PlatformAdapter, SelectionRead } from "./platform/adapter.ts";

export interface LinuxHandsProbe {
  hasPython: boolean;
  hasScript: boolean;
  nativeBin: string | null;
  hasXdotool: boolean;
  hasWtype: boolean;
  /** True when `/dev/uinput` is writable for native Rust kernel HID injection. */
  hasUinput?: boolean;
  /** True when Wayland + D-Bus session bus support native Rust `ConnectToEIS`. */
  hasWaylandEis?: boolean;
  forcePython?: boolean;
  preferNative?: boolean;
}

/**
 * Selects between the compiled native Rust `linux-hands` binary (AT-SPI2 D-Bus
 * `controls`/`press`/`fill` + Wayland `ConnectToEIS` / `/dev/uinput` HID) and the
 * `hands/hands.py` fallback. Prefers the compiled native Rust binary whenever present
 * unless `ASTRA_NAVI_FORCE_PYTHON_HANDS=1` (`forcePython: true`).
 */
export function selectLinuxHandsBackend(probe: LinuxHandsProbe): "python" | "native" {
  if (probe.forcePython) return "python";
  if (probe.nativeBin) return "native";
  return "python";
}

function commandOnPath(cmd: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!cmd) return false;
  if (isAbsolute(cmd) || cmd.includes("/") || cmd.includes("\\")) {
    try {
      accessSync(cmd, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  const pathVal = env["PATH"] ?? "";
  for (const dir of pathVal.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, cmd);
    try {
      accessSync(candidate, constants.X_OK);
      return true;
    } catch {
      // keep searching
    }
  }
  try {
    execFileSync("which", [cmd], { stdio: "ignore", timeout: 1000 });
    return true;
  } catch {
    return false;
  }
}

export function probeLinuxHandsRuntime(
  scriptPath: string,
  python = "python3",
  env: NodeJS.ProcessEnv = process.env,
): LinuxHandsProbe {
  let hasUinput: boolean;
  try {
    accessSync("/dev/uinput", constants.W_OK);
    hasUinput = true;
  } catch {
    hasUinput = false;
  }
  const hasWayland =
    Boolean(env["WAYLAND_DISPLAY"]) ||
    (env["XDG_SESSION_TYPE"] ?? "").toLowerCase() === "wayland";
  const hasSessionBus =
    Boolean(env["DBUS_SESSION_BUS_ADDRESS"]) ||
    (Boolean(env["XDG_RUNTIME_DIR"]) && existsSync(join(env["XDG_RUNTIME_DIR"] ?? "", "bus")));
  return {
    hasPython: commandOnPath(python, env),
    hasScript: Boolean(scriptPath) && existsSync(scriptPath),
    nativeBin: resolveNativeLinuxHandsBinary(dirname(scriptPath)),
    hasXdotool: commandOnPath("xdotool", env),
    hasWtype: commandOnPath("wtype", env),
    hasUinput,
    hasWaylandEis: hasWayland && hasSessionBus,
    forcePython: env["ASTRA_NAVI_FORCE_PYTHON_HANDS"] === "1",
    preferNative: env["ASTRA_NAVI_PREFER_NATIVE_HANDS"] === "1",
  };
}

/** Locates the compiled Rust `linux-hands` binary when built locally or bundled alongside `hands/`. */
export function resolveNativeLinuxHandsBinary(
  appRootOrHandsDir?: string,
  resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
): string | null {
  if (process.env["ASTRA_NAVI_FORCE_PYTHON_HANDS"] === "1") return null;
  const override = process.env["ASTRA_NAVI_LINUX_HANDS_BIN"];
  if (override && existsSync(override)) return override;
  const bases = new Set<string>();
  if (appRootOrHandsDir) bases.add(resolve(appRootOrHandsDir));
  if (resourcesPath) bases.add(resolve(resourcesPath));
  bases.add(resolve(dirname(import.meta.dirname), ".."));

  const candidates: string[] = [];
  for (const base of bases) {
    candidates.push(
      join(base, "hands", "linux-hands-native", "bin", "linux-hands"),
      join(base, "hands", "linux-hands-native", "target", "release", "linux-hands"),
      join(base, "linux-hands-native", "bin", "linux-hands"),
      join(base, "linux-hands-native", "target", "release", "linux-hands"),
    );
  }
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

/**
 * Her hands in other programs: the app's side of the small helper in `hands/hands.py`.
 *
 * The helper reads a window's controls through the desktop's accessibility service and
 * presses them, and it owns a virtual pointer and keyboard for programs that describe
 * nothing. It is started when first needed and put away after a few quiet minutes, so
 * the virtual devices and the accessibility switch exist only while she is working.
 * It makes no decisions: what she may touch is decided before anything is sent here.
 */

export interface ControlRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** One control in a window, as she is shown it. */
export interface Control {
  /** Its number in the list it came from; "which: 3" presses the third. */
  n: number;
  kind: string;
  name: string;
  value?: string;
  on?: boolean;
  selected?: boolean;
  greyed?: boolean;
  focused?: boolean;
  hidden?: boolean;
  rect?: ControlRect;
}

export interface ControlList {
  window: string;
  controls: Control[];
  /** How many more matched than are listed. */
  more: number;
  /** Text the window shows that is not a control: labels, status lines. */
  text: string[];
  /** The window's own screen origin as the helper reported it; after conversion to screen space, the client origin that was added. */
  frame?: { x: number; y: number };
  /** The application's toolkit as the helper reported it (e.g. GTK 4.24.2). */
  toolkit?: { name: string; version: string };
}

/** What the window manager says about the window in front, each time it changes. */
export interface WindowSeen {
  id: string;
  app: string;
  title: string;
  pid: number;
  fullScreen: boolean;
  dialog: boolean;
  width: number;
  height: number;
}

export interface HandsAbilities {
  /** She can read and press programs' controls. */
  controls: boolean;
  controlsProblem: string;
  /** She can move a pointer and press keys. */
  input: boolean;
  /** Native Linux Wayland ConnectToEIS portal availability (optional). */
  eisAvailable?: boolean;
  /** Native Linux /dev/uinput kernel HID writability (optional). */
  uinputWritable?: boolean;
  /** Active HID backend identifier reported by native linux-hands (optional). */
  hidBackend?: string;
}

/** The helper answered that the thing cannot be done; the message is written for her. */
export class HandsRefusal extends Error {}
/** The program does not describe its controls at all. */
export class NoControls extends HandsRefusal {}
/** Nothing in the window goes by that name. */
export class NoSuchControl extends HandsRefusal {}
/** Several controls fit equally well; they are listed so she can say which. */
export class SeveralControls extends HandsRefusal {
  readonly choices: Control[];
  /**
   * False when none of them goes by the name she gave: they only resemble it. A control
   * is pressed on its whole name or not at all.
   */
  readonly exact: boolean;
  constructor(choices: Control[], exact = true) {
    super("Several controls match.");
    this.choices = choices;
    this.exact = exact;
  }
}

export { AntiCheatBoundaryError };

export interface HandsOptions {
  /** Full path of hands.py. */
  script: string;
  /** Optional cross-platform adapter delegating accessibility and input injection. */
  adapter?: PlatformAdapter;
  /** Optional Anti-Cheat Safe Game Mode guard hard-locking virtual HID while protected games run. */
  antiCheatGuard?: AntiCheatBoundaryGuard;
  /** The Python to run it with. The desktop's own, since that is where the accessibility bindings live. */
  python?: string;
  /** Put the helper away after this long without a request. */
  restAfterMs?: number;
  /**
   * The one owner of the desktop's accessibility switch. With it, these hands hold the switch
   * while their own helper works controls and the helper leaves the switch alone; without it
   * the helper turns the switch on and off itself, and the client puts it back if it dies.
   */
  accessibilitySwitch?: AccessibilitySwitch;
  /** For tests: how the helper is started. */
  start?(python: string, script: string): ChildProcessWithoutNullStreams;
}

interface Waiting {
  resolve(value: Record<string, unknown>): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

export const REST_AFTER_MS = 5 * 60_000;
const STEP_TIMEOUT_MS = 20_000;
const HANDS_PY_IS_FOR_LINUX =
  "On Windows her hands work through the Windows adapter; hands.py is for Linux.";

function isControl(value: unknown): value is Control {
  if (typeof value !== "object" || value === null) return false;
  const control = value as Record<string, unknown>;
  return (
    typeof control["n"] === "number" &&
    typeof control["kind"] === "string" &&
    typeof control["name"] === "string"
  );
}

function readControlRect(value: unknown): ControlRect | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const r = value as Record<string, unknown>;
  const x = r["x"];
  const y = r["y"];
  const width = r["width"];
  const height = r["height"];
  if (
    typeof x !== "number" ||
    typeof y !== "number" ||
    typeof width !== "number" ||
    typeof height !== "number" ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return undefined;
  }
  return { x, y, width, height };
}

/** The window's own origin as a helper reports it; anything but two finite numbers is dropped. */
export function readFrameOrigin(value: unknown): { x: number; y: number } | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { x, y } = value as Record<string, unknown>;
  if (typeof x !== "number" || typeof y !== "number") return undefined;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined;
  return { x, y };
}

/** The application's toolkit as a helper reports it; both fields must be non-empty strings. */
export function readToolkit(value: unknown): { name: string; version: string } | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { name, version } = value as Record<string, unknown>;
  if (typeof name !== "string" || typeof version !== "string") return undefined;
  if (name === "" || version === "") return undefined;
  return { name, version };
}

const NONE_REASONS = ["no-selection", "not-on-bus", "no-focus", "too-big"] as const;
const SELECTION_TOOLKITS = ["konsole", "firefox", "chrome", "gtk", "qt", "other"] as const;

function selectionFrom(answer: Record<string, unknown>): SelectionRead {
  const none = NONE_REASONS.find((reason) => reason === answer["none"]);
  if (none) return { none };
  const toolkit = SELECTION_TOOLKITS.find((kit) => kit === answer["toolkit"]);
  if (typeof answer["text"] !== "string" || !toolkit) return { none: "not-on-bus" };
  return {
    text: answer["text"],
    toolkit,
    app: typeof answer["app"] === "string" ? answer["app"] : "",
    pid: typeof answer["pid"] === "number" ? answer["pid"] : -1,
    start: typeof answer["start"] === "number" ? answer["start"] : 0,
    end: typeof answer["end"] === "number" ? answer["end"] : 0,
    cut: answer["cut"] === true,
  };
}

function controlsIn(value: unknown): Control[] {
  if (!Array.isArray(value)) return [];
  const out: Control[] = [];
  for (const item of value) {
    if (!isControl(item)) continue;
    const raw = item as unknown as Record<string, unknown>;
    const rect = readControlRect(raw["rect"]);
    const copy: Control = { ...item };
    if (rect) copy.rect = rect;
    else delete copy.rect;
    out.push(copy);
  }
  return out;
}

function readSeen(value: unknown): WindowSeen | null {
  if (typeof value !== "object" || value === null) return null;
  const seen = value as Record<string, unknown>;
  if (typeof seen["id"] !== "string" || typeof seen["app"] !== "string") return null;
  return {
    id: seen["id"],
    app: seen["app"].slice(0, 120),
    title: typeof seen["title"] === "string" ? seen["title"].slice(0, 200) : "",
    pid: typeof seen["pid"] === "number" ? seen["pid"] : -1,
    fullScreen: seen["fullScreen"] === true,
    dialog: seen["dialog"] === true,
    width: typeof seen["width"] === "number" ? seen["width"] : 0,
    height: typeof seen["height"] === "number" ? seen["height"] : 0,
  };
}

export class Hands {
  private readonly options: HandsOptions;
  private child: ChildProcessWithoutNullStreams | null = null;
  private readonly waiting = new Map<number, Waiting>();
  private nextId = 1;
  private restTimer: NodeJS.Timeout | null = null;
  /** While something follows the window in front, the helper is kept running. */
  private windowListener: ((seen: WindowSeen) => void) | null = null;
  /** Called when the helper dies while something was following windows through it. */
  private onFollowLost: (() => void) | null = null;
  private disposed = false;
  /** The helper has switched the desktop's accessibility on and not yet off again. */
  private switchOn = false;
  /** This instance's name among the switch's holders: hands:<n>. */
  private readonly holderName = `hands:${++handsMade}`;
  /** Our hold on the switch, taken before controls go to our own helper, kept until it goes. */
  private switchHold: Promise<() => void> | null = null;
  private antiCheatGuard: AntiCheatBoundaryGuard | null = null;
  private unsubAntiCheat: (() => void) | null = null;
  private activeBackend: "python" | "native" | "custom" = "python";
  private cachedProbe: LinuxHandsProbe | null = null;

  constructor(options: HandsOptions) {
    this.options = options;
    if (options.antiCheatGuard) {
      this.setAntiCheatGuard(options.antiCheatGuard);
    }
  }

  /** Attaches or clears the Anti-Cheat Safe Game Mode virtual-HID lock guard. */
  setAntiCheatGuard(guard: AntiCheatBoundaryGuard | null): void {
    this.unsubAntiCheat?.();
    this.unsubAntiCheat = null;
    this.antiCheatGuard = guard;
    if (guard) {
      this.unsubAntiCheat = guard.onLockChange((locked) => {
        if (locked) {
          // Immediately release any active virtual-HID helper device when a protected game starts.
          void this.rest().catch(() => undefined);
        }
      });
      if (guard.isVirtualHidLocked()) {
        void this.rest().catch(() => undefined);
      }
    }
  }

  /** True when an Anti-Cheat Safe Game Mode guard is attached. */
  hasAntiCheatGuard(): boolean {
    return this.antiCheatGuard !== null;
  }

  /** True when the Anti-Cheat Safe Game Mode hard virtual-HID lock is currently engaged. */
  isVirtualHidLocked(): boolean {
    return this.antiCheatGuard?.isVirtualHidLocked() ?? false;
  }

  private rehearsing(): boolean {
    return Boolean(process.env["AI_CHAN_REHEARSE_DESKTOP"]);
  }

  private probeRuntime(): LinuxHandsProbe {
    const python = this.options.python ?? "python3";
    if (!this.cachedProbe) {
      this.cachedProbe = probeLinuxHandsRuntime(this.options.script, python);
    }
    return this.cachedProbe;
  }

  private ensure(): ChildProcessWithoutNullStreams {
    if (this.disposed) throw new Error("Her hands have been put away.");
    if (this.antiCheatGuard?.isVirtualHidLocked()) {
      this.antiCheatGuard.assertVirtualHidAllowed("spawn_virtual_hid_helper");
    }
    if (this.child) return this.child;
    const python = this.options.python ?? "python3";
    let child: ChildProcessWithoutNullStreams;
    if (this.options.start) {
      this.activeBackend = "custom";
      child = this.options.start(python, this.options.script);
    } else if (process.platform === "linux") {
      const probe = this.probeRuntime();
      const selected = selectLinuxHandsBackend(probe);
      if (selected === "native" && probe.nativeBin) {
        this.activeBackend = "native";
        child = spawn(probe.nativeBin, [], { stdio: ["pipe", "pipe", "pipe"], ...this.spawnEnv() });
      } else {
        this.activeBackend = "python";
        // -I: the helper must not pick up modules from the current folder or the user's site.
        child = spawn(python, ["-I", this.options.script], {
          stdio: ["pipe", "pipe", "pipe"],
          ...this.spawnEnv(),
        });
      }
    } else if (process.platform === "win32") {
      // hands.py is the Linux helper and cannot even load on Windows (it needs fcntl, AT-SPI and
      // uinput); there her hands go through the Windows adapter the daemon gives them. Starting
      // it would only run a bare "python3", which Node on Windows looks for in the current folder
      // first and which on a stock PC is the Store's stand-in, to see it die.
      throw new Error(HANDS_PY_IS_FOR_LINUX);
    } else {
      this.activeBackend = "python";
      child = spawn(python, ["-I", this.options.script], {
        stdio: ["pipe", "pipe", "pipe"],
        ...this.spawnEnv(),
      });
    }
    this.child = child;
    const fail = (reason: string): void => {
      if (this.child !== child) return;
      this.child = null;
      // A helper that died could not put the accessibility switch back; do it for it.
      if (this.switchOn && !this.options.accessibilitySwitch) restoreAccessibilitySwitch();
      this.switchOn = false;
      this.releaseSwitchHold();
      // Whoever was following windows has stopped hearing about them and must be told.
      if (this.windowListener) {
        const lost = this.onFollowLost;
        this.windowListener = null;
        this.onFollowLost = null;
        lost?.();
      }
      for (const [id, entry] of this.waiting) {
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
        this.waiting.delete(id);
      }
    };
    child.on("error", (error: NodeJS.ErrnoException) =>
      fail(
        error.code === "ENOENT"
          ? `This needs "${python}", which is not installed.`
          : `Her hands could not be started: ${error.message}`,
      ),
    );
    child.on("exit", () => fail("Her hands stopped unexpectedly."));
    child.stdin.on("error", () => undefined); // a helper that died is reported by "exit"
    child.stderr.on("data", () => undefined); // toolkit chatter; nothing she needs
    createInterface({ input: child.stdout }).on("line", (line) => this.onLine(line));
    return child;
  }

  /** Tells the helper the owner holds the switch, so it leaves the switch alone. */
  private spawnEnv(): { env?: NodeJS.ProcessEnv } {
    return this.options.accessibilitySwitch
      ? { env: { ...process.env, ASTRA_NAVI_A11Y_SWITCH_OWNED: "1" } }
      : {};
  }

  /** Takes the hold on the switch (once) before something goes to our own helper. */
  private async holdSwitch(): Promise<void> {
    const owner = this.options.accessibilitySwitch;
    if (!owner) return;
    // One retry: a helper that dies again during its hold is the helper's failure, not ours to chase.
    for (let attempt = 0; attempt < 2; attempt++) {
      this.ensure();
      this.switchHold ??= owner.hold(this.holderName);
      const pending = this.switchHold;
      try {
        await pending;
      } catch (error) {
        if (this.switchHold === pending) this.switchHold = null;
        throw error;
      }
      // The helper died while the hold was pending: fail() released it, so take it for the new one.
      if (this.switchHold === pending || this.disposed) return;
    }
    throw new Error("Her hands stopped unexpectedly.");
  }

  private releaseSwitchHold(): void {
    releaseHold(this.takeSwitchHold());
  }

  /** The hold, no longer this helper's: the next request takes a new one. */
  private takeSwitchHold(): Promise<() => void> | null {
    const pending = this.switchHold;
    this.switchHold = null;
    return pending;
  }

  private onLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof message !== "object" || message === null) return;
    const answer = message as Record<string, unknown>;
    if (answer["event"] === "window") {
      const seen = readSeen(answer["seen"]);
      if (seen) this.windowListener?.(seen);
      return;
    }
    const id = answer["id"];
    if (typeof id !== "number") return;
    const entry = this.waiting.get(id);
    if (!entry) return;
    this.waiting.delete(id);
    clearTimeout(entry.timer);
    if (typeof answer["switchOn"] === "boolean") this.switchOn = answer["switchOn"];
    if (answer["ok"] === true) return entry.resolve(answer);
    const error = typeof answer["error"] === "string" ? answer["error"] : "It did not work.";
    if (error === "BARE") return entry.reject(new NoControls("BARE"));
    if (error === "NOMATCH") return entry.reject(new NoSuchControl("NOMATCH"));
    if (error === "LATE") return entry.reject(new Error("The program did not answer in time."));
    for (const [mark, exact] of [
      ["SEVERAL ", true],
      ["CLOSEST ", false],
    ] as const) {
      if (!error.startsWith(mark)) continue;
      try {
        return entry.reject(
          new SeveralControls(controlsIn(JSON.parse(error.slice(mark.length))), exact),
        );
      } catch {
        return entry.reject(new HandsRefusal("Several controls match."));
      }
    }
    entry.reject(new HandsRefusal(error));
  }

  private ask(
    op: string,
    args: Record<string, unknown> = {},
    timeoutMs = STEP_TIMEOUT_MS,
  ): Promise<Record<string, unknown>> {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.ensure();
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    this.restLater();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error("The program did not answer in time."));
        // She is about to be told this step failed, so it must not happen later. The
        // helper refuses anything past its deadline; ending it settles the case where
        // it is stuck inside a program that has hung. It starts afresh when next needed.
        if (this.child === child) child.kill("SIGKILL");
      }, timeoutMs);
      this.waiting.set(id, { resolve, reject, timer });
      const deadline = (Date.now() + timeoutMs) / 1000;
      child.stdin.write(
        `${JSON.stringify({ id, op, rehearse: this.rehearsing(), deadline, ...args })}\n`,
      );
    });
  }

  private restLater(): void {
    if (this.restTimer) clearTimeout(this.restTimer);
    this.restTimer = setTimeout(
      () => void this.rest().catch(() => undefined),
      this.options.restAfterMs ?? REST_AFTER_MS,
    );
    this.restTimer.unref();
  }

  async abilities(): Promise<HandsAbilities> {
    if (this.antiCheatGuard?.isVirtualHidLocked()) {
      return {
        controls: false,
        controlsProblem: "Anti-Cheat Safe Game Mode virtual-HID lock is active.",
        input: false,
      };
    }
    if (this.options.adapter) {
      return this.options.adapter.abilities
        ? this.options.adapter.abilities()
        : { controls: true, controlsProblem: "", input: true };
    }
    const answer = await this.ask("hello", {}, 8000);
    if (answer["backend"] === "linux-hands-native") {
      const probe = this.probeRuntime();
      const controlsImplemented = answer["controlsImplemented"] === true;
      const controls = controlsImplemented && answer["controls"] === true;
      const uinputReady =
        answer["uinputWritable"] === true ||
        (answer["uinputSupported"] === true && probe.hasUinput === true);
      const eisReady =
        answer["eisAvailable"] === true ||
        (answer["eisSupported"] === true && probe.hasWaylandEis === true);
      const input =
        answer["input"] === true &&
        (uinputReady || eisReady || probe.hasXdotool || probe.hasWtype);
      const hidBackend =
        typeof answer["hidBackend"] === "string"
          ? answer["hidBackend"]
          : eisReady
            ? "wayland-eis"
            : uinputReady
              ? "uinput"
              : "x11-wayland-fallback";
      return {
        controls,
        controlsProblem: controls
          ? typeof answer["controlsProblem"] === "string"
            ? answer["controlsProblem"]
            : ""
          : typeof answer["controlsProblem"] === "string" && answer["controlsProblem"].length > 0
            ? answer["controlsProblem"]
            : "Native linux-hands AT-SPI2 D-Bus session socket is unavailable.",
        input,
        eisAvailable: eisReady,
        uinputWritable: uinputReady,
        hidBackend,
      };
    }
    return {
      controls: answer["controls"] === true,
      controlsProblem:
        typeof answer["controlsProblem"] === "string" ? answer["controlsProblem"] : "",
      input: answer["input"] === true,
    };
  }

  /**
   * The controls of one window. With `words`, only those whose name holds every word, hidden ones
   * included. `withinMs` is how long the answer is of use: the helper takes one request at a time
   * and drops one whose time has run out, so the next one does not wait behind it.
   */
  async controls(
    target: { pid: number; title: string; app?: string },
    words = "",
    withinMs?: number,
  ): Promise<ControlList> {
    if (
      this.antiCheatGuard?.isVirtualHidLocked() ||
      findProtectedGameTarget(target.app, target.title)
    ) {
      assertAntiCheatBoundary("controls", {
        guard: this.antiCheatGuard,
        targets: [target.app, target.title],
      });
    }
    if (this.options.adapter) {
      return this.options.adapter.accessibilityTree.controls(target, words, withinMs);
    }
    await this.holdSwitch();
    const answer = await this.ask("controls", {
      ...target,
      name: words,
      ...(withinMs !== undefined ? { deadline: (Date.now() + withinMs) / 1000 } : {}),
    });
    const frame = readFrameOrigin(answer["frame"]);
    const toolkit = readToolkit(answer["toolkit"]);
    return {
      window: typeof answer["window"] === "string" ? answer["window"] : "",
      controls: controlsIn(answer["controls"]),
      more: typeof answer["more"] === "number" ? answer["more"] : 0,
      text: Array.isArray(answer["text"])
        ? answer["text"].filter((line): line is string => typeof line === "string")
        : [],
      ...(frame ? { frame } : {}),
      ...(toolkit ? { toolkit } : {}),
    };
  }

  /** Presses a control by its name, or by its number in the last list. */
  async press(
    target: { pid: number; title: string; app?: string },
    control: { name?: string; which?: number },
  ): Promise<{ kind: string; name: string; on?: boolean }> {
    assertAntiCheatBoundary("press", {
      guard: this.antiCheatGuard,
      targets: [target.app, target.title],
    });
    if (this.options.adapter) {
      return this.options.adapter.accessibilityTree.press(target, control);
    }
    await this.holdSwitch();
    const answer = await this.ask("press", { ...target, ...control });
    const pressed = (answer["pressed"] ?? {}) as Record<string, unknown>;
    return {
      kind: typeof pressed["kind"] === "string" ? pressed["kind"] : "control",
      name: typeof pressed["name"] === "string" ? pressed["name"] : "",
      ...(typeof answer["on"] === "boolean" ? { on: answer["on"] } : {}),
    };
  }

  /** Puts text into a field, replacing what was there. Password fields are refused by the helper itself. */
  async fill(
    target: { pid: number; title: string; app?: string },
    control: { name?: string; which?: number },
    text: string,
  ): Promise<{ field: string; now: string }> {
    assertAntiCheatBoundary("fill", {
      guard: this.antiCheatGuard,
      targets: [target.app, target.title],
    });
    if (this.options.adapter) {
      return this.options.adapter.accessibilityTree.fill(target, control, text);
    }
    await this.holdSwitch();
    const answer = await this.ask("fill", { ...target, ...control, text });
    return {
      field: typeof answer["filled"] === "string" ? answer["filled"] : "",
      now: typeof answer["now"] === "string" ? answer["now"] : "",
    };
  }

  /**
   * What is selected in the program in front, read through the accessibility bus. It takes no hold
   * on the switch: the capture holds it around this read. It only reads, and nothing it reads is logged.
   */
  async readSelection(): Promise<SelectionRead> {
    if (this.options.adapter) {
      const read = this.options.adapter.accessibilityTree.readSelection;
      return read ? read.call(this.options.adapter.accessibilityTree) : { none: "not-on-bus" };
    }
    let answer: Record<string, unknown>;
    try {
      answer = await this.ask("read_selection");
    } catch (error) {
      // The native helper does not know the op; no bus to read from is the honest answer.
      if (this.activeBackend === "native" && error instanceof HandsRefusal) {
        return { none: "not-on-bus" };
      }
      throw error;
    }
    return selectionFrom(answer);
  }

  /** Moves the pointer to a spot given as fractions of the whole desktop, and clicks if asked. */
  async pointer(
    x: number,
    y: number,
    click?: { button: "left" | "right" | "middle"; clicks: number },
    target?: { app?: string; title?: string },
    screen?: { width: number; height: number; originX?: number; originY?: number },
  ): Promise<void> {
    assertAntiCheatBoundary("pointer", {
      guard: this.antiCheatGuard,
      targets: [target?.app, target?.title],
    });
    if (this.options.adapter) {
      await this.options.adapter.inputInjector.pointer(x, y, click, screen);
      return;
    }
    const screenPayload =
      screen &&
      Number.isFinite(screen.width) &&
      screen.width > 0 &&
      Number.isFinite(screen.height) &&
      screen.height > 0
        ? {
            screenWidth: Math.round(screen.width),
            screenHeight: Math.round(screen.height),
            ...(typeof screen.originX === "number" && Number.isFinite(screen.originX)
              ? { originX: Math.round(screen.originX) }
              : {}),
            ...(typeof screen.originY === "number" && Number.isFinite(screen.originY)
              ? { originY: Math.round(screen.originY) }
              : {}),
          }
        : {};
    await this.ask("pointer", { x, y, ...(click ?? {}), ...screenPayload });
  }

  /** Turns the wheel under the pointer; positive scrolls down. */
  async scroll(notches: number, target?: { app?: string; title?: string }): Promise<void> {
    assertAntiCheatBoundary("scroll", {
      guard: this.antiCheatGuard,
      targets: [target?.app, target?.title],
    });
    if (this.options.adapter) {
      await this.options.adapter.inputInjector.scroll(notches);
      return;
    }
    await this.ask("scroll", { notches });
  }

  /** Presses one key or combination ("ctrl", "s"), a number of times. */
  async keys(
    combo: readonly string[],
    times = 1,
    target?: { app?: string; title?: string },
  ): Promise<void> {
    assertAntiCheatBoundary("keys", {
      guard: this.antiCheatGuard,
      targets: [target?.app, target?.title],
    });
    if (this.options.adapter) {
      await this.options.adapter.inputInjector.keys(combo, times);
      return;
    }
    await this.ask("key", { keys: combo, times });
  }

  /**
   * Starts receiving the window manager's reports of the window in front. Returns where
   * the window manager must send them. While this is on, the helper is not put away.
   */
  async followWindows(
    listener: (seen: WindowSeen) => void,
    onLost?: () => void,
  ): Promise<{ bus: string; path: string; interface: string }> {
    const answer = await this.ask("watch", {}, 8000);
    if (typeof answer["bus"] !== "string") throw new Error("The helper gave no address.");
    this.windowListener = listener;
    this.onFollowLost = onLost ?? null;
    return {
      bus: answer["bus"],
      path: String(answer["path"]),
      interface: String(answer["interface"]),
    };
  }

  async unfollowWindows(): Promise<void> {
    this.windowListener = null;
    this.onFollowLost = null;
    if (this.child) await this.ask("unwatch", {}, 4000).catch(() => undefined);
  }

  /**
   * Lets go of the virtual devices and the accessibility switch. With nothing following
   * windows the helper itself is ended too; it starts again when next needed.
   */
  async rest(): Promise<void> {
    if (this.restTimer) clearTimeout(this.restTimer);
    this.restTimer = null;
    if (this.options.adapter?.rest) {
      await this.options.adapter.rest().catch(() => undefined);
    }
    const child = this.child;
    if (!child) return;
    // The hold this rest lets go of is taken now: a request while it waits below takes a hold of
    // its own (for a new helper, or for this one), which this rest must not release (M2).
    const hold = this.takeSwitchHold();
    if (this.windowListener) {
      await this.ask("rest", {}, 4000).catch(() => undefined);
      releaseHold(hold);
      if (this.restTimer) clearTimeout(this.restTimer);
      this.restTimer = null;
      return;
    }
    this.child = null;
    // Closing its input is the helper's cue to tidy up and leave; the kill is for one that hangs.
    child.stdin.end();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        if (this.switchOn && !this.options.accessibilitySwitch) restoreAccessibilitySwitch();
        // Waited for to go as well, briefly: one stuck in the kernel may not go even then.
        setTimeout(resolve, 500).unref();
      }, 2500);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    this.switchOn = false;
    releaseHold(hold);
  }

  async dispose(): Promise<void> {
    this.unsubAntiCheat?.();
    this.unsubAntiCheat = null;
    this.antiCheatGuard = null;
    this.windowListener = null;
    this.onFollowLost = null;
    // Put away first: nothing asked of her hands while the helper leaves starts another one.
    this.disposed = true;
    await this.rest();
  }
}

/** Counts the hands made, so each holds the switch under its own name. */
let handsMade = 0;

/** Lets go of a hold once it has been taken; one that failed was never held. */
function releaseHold(pending: Promise<() => void> | null): void {
  void pending?.then((release) => release()).catch(() => undefined);
}

/** Puts the desktop's accessibility switch back to off, for a helper that could not. */
function restoreAccessibilitySwitch(): void {
  execFile(
    "busctl",
    [
      "--user",
      "set-property",
      "org.a11y.Bus",
      "/org/a11y/bus",
      "org.a11y.Status",
      "IsEnabled",
      "b",
      "false",
    ],
    { timeout: 4000 },
    () => undefined,
  );
}

/** Splits "ctrl+shift+s" into its keys. A lone "+" is the plus key itself. */
const LITERAL_PUNCT_NAMES: Readonly<Record<string, string>> = {
  "+": "plus",
  "-": "minus",
  "=": "equal",
  "/": "slash",
  ".": "period",
  ",": "comma",
  ";": "semicolon",
  "'": "apostrophe",
  "`": "grave",
  "[": "bracketleft",
  "]": "bracketright",
  "\\": "backslash",
};

export function parseKeys(written: string): string[] {
  const text = written.trim().toLowerCase();
  if (!text) return [];
  if (text === "+") return ["="];
  // Protect literal "+" key tokens (e.g. "ctrl++", "ctrl + +") so splitting on "+"
  // separators never drops the main key and leaves a bare modifier.
  const sentinel = "\u0000plus\u0000";
  const normalized = text
    .replace(/\+\s*\+(?=\s*$|\s*\+|\s+)/g, `+${sentinel}`)
    .replace(/^\+\s*(?=\+)/, sentinel);
  return normalized
    .split(/\s*\+\s*|\s+/)
    .map((key) => key.trim())
    .filter((key) => key.length > 0)
    .map((key) => (key === sentinel ? "plus" : (LITERAL_PUNCT_NAMES[key] ?? key)));
}
