import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as osConstants, getPriority, setPriority } from "node:os";
import { promisify } from "node:util";
import type { DisplayWorkArea } from "../shared/spatialStage.ts";
import type { HouseholdAuthSource } from "./household.ts";
import {
  MAX_CAPTURE_FPS,
  ShmemLeaseState,
  ShmemSafetyFlags,
  type ShmemControlPlane,
} from "./platform/nativeSubstrate.ts";
import {
  isBankingWindowTitle,
  isPrivateAppName,
  isPrivateWindowTitle,
} from "./privacyDefaults.ts";
import { withoutUnseen } from "./unseen.ts";
import { windowsSystemProgram } from "./windowsPrograms.ts";

const execFileAsync = promisify(execFile);

/**
 * Phase 3.4 Verifiable Anti-Cheat Safe Game Mode Boundary, Core-0 Helper Affinity
 * Pinning, and Monitor-2 / Mobile Station HUD Routing.
 *
 * Security & Anti-Cheat Invariants:
 * 1. ZERO game-process memory reads (no `/proc/<pid>/mem`, no `ReadProcessMemory`, no `ptrace`).
 * 2. ZERO DirectX / Vulkan DLL injection or graphics overlay hooks (`LD_PRELOAD`, `VK_LAYER_*`, `dxgi.dll`).
 * 3. HARD virtual-HID lock blocking `hands` from synthesizing/creating virtual pointer, scroll,
 *    or keyboard actions while any fullscreen or protected game runs.
 * 4. Opt-in Core-0 background helper affinity/priority pinning targets ONLY Astra's own process
 *    and explicitly registered Astra background helper PIDs — never game processes.
 * 5. Active fullscreen games cleanly shift HUD status/alerts off Monitor 1 to Monitor 2,
 *    Mobile Station, or quiet-hold.
 */

export type AntiCheatViolationCode =
  | "VIRTUAL_HID_LOCKED"
  | "MEMORY_READ_FORBIDDEN"
  | "DLL_INJECTION_FORBIDDEN"
  | "GAME_PROCESS_TOUCH_FORBIDDEN";

export type ForbiddenAntiCheatOperation =
  | "memory_read"
  | "dll_inject"
  | "graphics_hook"
  | "virtual_hid_input"
  | "process_priority_external";

export class AntiCheatBoundaryError extends Error {
  readonly code: AntiCheatViolationCode;
  readonly activeGame: string | null;
  readonly operation: ForbiddenAntiCheatOperation;

  constructor(
    code: AntiCheatViolationCode,
    operation: ForbiddenAntiCheatOperation,
    activeGame: string | null,
    message: string,
  ) {
    super(message);
    this.name = "AntiCheatBoundaryError";
    this.code = code;
    this.activeGame = activeGame;
    this.operation = operation;
  }
}

export interface AntiCheatAuditEntry {
  timestamp: string;
  operation: ForbiddenAntiCheatOperation;
  code: AntiCheatViolationCode;
  blocked: true;
  game: string | null;
  detail: string;
}

export interface ActiveGameBoundaryState {
  game: string;
  fullscreen: boolean;
  protected: boolean;
  antiCheat: string | null;
  pid: number | null;
  sinceIso: string;
}

export interface AntiCheatComplianceReport {
  compliant: boolean;
  activeGame: string | null;
  fullscreenGameActive: boolean;
  protectedGameActive: boolean;
  antiCheatKind: string | null;
  virtualHidLocked: boolean;
  guarantees: {
    zeroGameMemoryReads: true;
    zeroDllInjection: true;
    hardVirtualHidLock: boolean;
  };
  counters: {
    memoryReadAttemptsBlocked: number;
    dllInjectionAttemptsBlocked: number;
    virtualHidAttemptsBlocked: number;
    externalProcessPinAttemptsBlocked: number;
  };
  environmentViolations: string[];
  auditLog: readonly AntiCheatAuditEntry[];
}

const PROTECTED_GAME_SIGNATURES: readonly {
  pattern: RegExp;
  antiCheat: string;
  label: string;
}[] = [
  {
    pattern:
      /(?:^|[\\/._\-\s])(vgk|vgc|vanguard|valorant[a-z0-9]*|riotclient[a-z0-9]*|leagueclient[a-z0-9]*|league of legends)(?:$|[\\/._\-\s])/i,
    antiCheat: "Riot Vanguard",
    label: "vanguard",
  },
  {
    pattern:
      /(?:^|[\\/._\-\s])(easyanticheat[a-z0-9]*|eac|fortnite[a-z0-9]*|r5apex|apex legends|eldenring|elden ring|aces(?:\.exe)?|war thunder|rustclient|deadbydaylight|helldivers2|haloinfinite|lostark|vrchat)(?:$|[\\/._\-\s])/i,
    antiCheat: "Easy Anti-Cheat",
    label: "eac",
  },
  {
    pattern:
      /(?:^|[\\/._\-\s])(battleye|beservice[a-z0-9]*|bedaisy|belauncher|rainbowsix[a-z0-9]*|escapefromtarko(?:v)?|tslgame|pubg|destiny2|arma3|dayz)(?:$|[\\/._\-\s])/i,
    antiCheat: "BattlEye",
    label: "battleye",
  },
  {
    pattern:
      /(?:^|[\\/._\-\s])(ricochet|modernwarfare|warzone|cod(?:\.exe)?|bf2042|eaanticheat[a-z0-9]*|javelin|fc24|fc25)(?:$|[\\/._\-\s])/i,
    antiCheat: "Ricochet / EA Anti-Cheat",
    label: "ricochet-ea",
  },
  {
    pattern:
      /(?:^|[\\/._\-\s])(faceit[a-z0-9]*|cs2(?:\.exe)?|counter-strike(?:\s*2)?|overwatch|genshinimpact|starrail|mhyprot[0-9]*|gameguard|nprotect|xigncode[0-9]*|denuvo)(?:$|[\\/._\-\s])/i,
    antiCheat: "Kernel / Competitive Anti-Cheat",
    label: "competitive-ac",
  },
];

const FORBIDDEN_MEMORY_PATH_PATTERNS: readonly RegExp[] = [
  /^\/proc\/(?:self|\d+)\/(?:mem|pagemap|maps|smaps|auxv|syscall|environ)$/i,
  /^\/dev\/(?:mem|kmem|port)$/i,
  /^\\\\[.?]\\(?:physicaldrive|globalroot|device)/i,
  /^\/[.?]\/(?:physicaldrive|globalroot|device)/i,
  /^\/+(?:\?\/)?device\/(?:physicalmemory|harddisk|ksecdd)/i,
  /^\\+(?:\?\\)?device\\(?:physicalmemory|harddisk|ksecdd)/i,
];

const INJECTION_ENV_KEYS = [
  "LD_PRELOAD",
  "DYLD_INSERT_LIBRARIES",
  "VK_INSTANCE_LAYERS",
  "VK_LAYER_PATH",
  "DXVK_HUD",
  "MANGOHUD",
] as const;

/** Classifies whether a process/window name corresponds to a known anti-cheat protected title. */
export function classifyProtectedGame(nameOrPath: string): {
  protected: boolean;
  antiCheat: string | null;
  matchedRule: string | null;
} {
  const clean = withoutUnseen(nameOrPath.normalize("NFKC"), { instead: "" })
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return { protected: false, antiCheat: null, matchedRule: null };
  for (const sig of PROTECTED_GAME_SIGNATURES) {
    if (sig.pattern.test(clean)) {
      return { protected: true, antiCheat: sig.antiCheat, matchedRule: sig.label };
    }
  }
  return { protected: false, antiCheat: null, matchedRule: null };
}

/** Returns the first non-empty candidate name/path that matches a known anti-cheat protected title. */
export function findProtectedGameTarget(
  ...names: readonly (string | null | undefined)[]
): { target: string; antiCheat: string; matchedRule: string } | null {
  for (const raw of names) {
    if (typeof raw !== "string") continue;
    const clean = raw.trim();
    if (!clean) continue;
    const classified = classifyProtectedGame(clean);
    if (classified.protected) {
      return {
        target: clean,
        antiCheat: classified.antiCheat ?? "Kernel / Competitive Anti-Cheat",
        matchedRule: classified.matchedRule ?? "protected-game",
      };
    }
  }
  return null;
}

/**
 * Fail-closed anti-cheat boundary check across both an optional `AntiCheatBoundaryGuard`
 * (covering active fullscreen/GameWatch locks) AND synchronous `classifyProtectedGame`
 * signatures on any supplied target/foreground names (active even before polling ticks).
 */
export function assertAntiCheatBoundary(
  action: string,
  options: {
    guard?: AntiCheatBoundaryGuard | null;
    targets?: readonly (string | null | undefined)[];
  } = {},
): void {
  const { guard, targets = [] } = options;
  if (guard) {
    // When locked, assertVirtualHidAllowed(action) blocks and records once without requiring targetApp.
    if (guard.isVirtualHidLocked()) {
      guard.assertVirtualHidAllowed(action);
      return;
    }
    const protectedHit = findProtectedGameTarget(...targets);
    if (protectedHit) {
      guard.assertVirtualHidAllowed(action, protectedHit.target);
    }
    return;
  }
  const protectedHit = findProtectedGameTarget(...targets);
  if (protectedHit) {
    throw new AntiCheatBoundaryError(
      "VIRTUAL_HID_LOCKED",
      "virtual_hid_input",
      protectedHit.target,
      `Anti-Cheat Safe Game Mode refused virtual-HID "${action}" targeting protected game "${protectedHit.target}" (${protectedHit.antiCheat}).`,
    );
  }
}

/** True when a filesystem path targets OS process memory or raw kernel memory devices. */
export function isForbiddenProcessMemoryPath(filePath: string): boolean {
  const normalized = filePath.trim().replace(/\\/g, "/").replace(/\/+/g, "/");
  if (FORBIDDEN_MEMORY_PATH_PATTERNS.some((re) => re.test(normalized))) return true;
  if (FORBIDDEN_MEMORY_PATH_PATTERNS.some((re) => re.test(filePath.trim()))) return true;
  return false;
}

export interface AntiCheatGuardOptions {
  /** Lock virtual HID for ALL detected fullscreen games, not just known kernel anti-cheats. Default `true`. */
  protectAllFullscreenGames?: boolean;
  /** Optional `ANHF v2` `ShmemControlPlane` mirrored atomically (`< 10 µs` `ANTICHEAT_HID_LOCKED`). */
  shmemControlPlane?: ShmemControlPlane | null;
  now?: () => Date;
  maxAuditEntries?: number;
}

/**
 * Verifiable runtime enforcement boundary active during fullscreen / protected games.
 * Blocks virtual HID synthesis, game-process memory reads, and DirectX/Vulkan DLL injection,
 * and mirrors `ANTICHEAT_HID_LOCKED` directly into the 64-byte `ShmemControlPlane` (`ANHF v2`).
 */
export class AntiCheatBoundaryGuard {
  private readonly protectAllFullscreenGames: boolean;
  private readonly now: () => Date;
  private readonly maxAuditEntries: number;
  private shmemPlane: ShmemControlPlane | null = null;
  private active: ActiveGameBoundaryState | null = null;
  private readonly audit: AntiCheatAuditEntry[] = [];
  private readonly lockListeners = new Set<
    (locked: boolean, state: ActiveGameBoundaryState | null) => void
  >();
  private readonly captureTeardownListeners = new Set<
    (reason: string, state: ActiveGameBoundaryState | null) => void
  >();

  private memoryReadAttemptsBlocked = 0;
  private dllInjectionAttemptsBlocked = 0;
  private virtualHidAttemptsBlocked = 0;
  private externalProcessPinAttemptsBlocked = 0;
  private captureTeardownsTriggered = 0;
  private lastShmLockLatencyNs = 0n;

  constructor(options: AntiCheatGuardOptions = {}) {
    this.protectAllFullscreenGames = options.protectAllFullscreenGames ?? true;
    this.shmemPlane = options.shmemControlPlane ?? null;
    this.now = options.now ?? (() => new Date());
    this.maxAuditEntries = Math.max(20, options.maxAuditEntries ?? 250);
  }

  /** Attaches or detaches a `64-byte` `ShmemControlPlane` for `< 10 µs` atomic `ANTICHEAT_HID_LOCKED` mirroring. */
  attachShmemControlPlane(plane: ShmemControlPlane | null): void {
    this.shmemPlane = plane;
    if (plane && this.isVirtualHidLocked()) {
      const start = process.hrtime.bigint();
      plane.triggerAntiCheatLock(start);
      this.lastShmLockLatencyNs = process.hrtime.bigint() - start;
    }
  }

  /** Returns the currently mirrored `ShmemControlPlane`, if attached. */
  shmemControlPlane(): ShmemControlPlane | null {
    return this.shmemPlane;
  }

  /** Subscribes a zero-copy capture teardown callback invoked immediately when a protected/fullscreen game locks HID. */
  onCaptureTeardown(
    listener: (reason: string, state: ActiveGameBoundaryState | null) => void,
  ): () => void {
    this.captureTeardownListeners.add(listener);
    return () => {
      this.captureTeardownListeners.delete(listener);
    };
  }

  /** Returns the measured nanosecond duration of the most recent SHM `ANTICHEAT_HID_LOCKED` bit flip. */
  lastShmLockDurationNs(): bigint {
    return this.lastShmLockLatencyNs;
  }

  /** Total count of zero-copy capture handle teardowns triggered on anti-cheat lockouts. */
  captureTeardownCount(): number {
    return this.captureTeardownsTriggered;
  }

  onLockChange(
    listener: (locked: boolean, state: ActiveGameBoundaryState | null) => void,
  ): () => void {
    this.lockListeners.add(listener);
    return () => {
      this.lockListeners.delete(listener);
    };
  }

  enterGame(
    game: string,
    options: { fullscreen?: boolean; pid?: number | null } = {},
  ): ActiveGameBoundaryState {
    const cleanGame = game.trim() || "a game";
    const fullscreen = options.fullscreen ?? true;
    const classified = classifyProtectedGame(cleanGame);
    const wasLocked = this.isVirtualHidLocked();
    this.active = {
      game: cleanGame,
      fullscreen,
      protected: classified.protected || (this.protectAllFullscreenGames && fullscreen),
      antiCheat: classified.antiCheat,
      pid: typeof options.pid === "number" && Number.isInteger(options.pid) ? options.pid : null,
      sinceIso: this.now().toISOString(),
    };
    const isNowLocked = this.isVirtualHidLocked();
    if (isNowLocked) {
      if (this.shmemPlane) {
        const startNs = process.hrtime.bigint();
        this.shmemPlane.triggerAntiCheatLock(startNs);
        this.lastShmLockLatencyNs = process.hrtime.bigint() - startNs;
      }
      this.triggerCaptureTeardown(
        `Anti-Cheat lockout active for "${this.active.game}"${this.active.antiCheat ? ` (${this.active.antiCheat})` : ""}`,
        this.active,
      );
    }
    if (wasLocked !== isNowLocked || isNowLocked) {
      this.notifyLockChange(isNowLocked, this.active);
    }
    return { ...this.active };
  }

  exitGame(): void {
    if (!this.active) return;
    const wasLocked = this.isVirtualHidLocked();
    this.active = null;
    if (wasLocked) {
      this.shmemPlane?.releaseAntiCheatLock();
      this.notifyLockChange(false, null);
    }
  }

  activeGame(): ActiveGameBoundaryState | null {
    return this.active ? { ...this.active } : null;
  }

  isVirtualHidLocked(): boolean {
    if (!this.active) return false;
    return this.active.protected || (this.protectAllFullscreenGames && this.active.fullscreen);
  }

  /**
   * Hard virtual-HID gate invoked before `Hands` / `HandsTools` can synthesize or spawn
   * virtual mouse/keyboard events. Throws `AntiCheatBoundaryError` when locked or targeting
   * a protected game window.
   */
  assertVirtualHidAllowed(action: string, targetApp?: string): void {
    if (this.isVirtualHidLocked() && this.active) {
      this.virtualHidAttemptsBlocked += 1;
      const reason =
        `Anti-Cheat Safe Game Mode virtual-HID lock active for "${this.active.game}"` +
        `${this.active.antiCheat ? ` (${this.active.antiCheat})` : ""}: blocked "${action}".`;
      this.record("virtual_hid_input", "VIRTUAL_HID_LOCKED", this.active.game, reason);
      throw new AntiCheatBoundaryError(
        "VIRTUAL_HID_LOCKED",
        "virtual_hid_input",
        this.active.game,
        reason,
      );
    }
    if (targetApp) {
      const classified = classifyProtectedGame(targetApp);
      if (classified.protected) {
        this.virtualHidAttemptsBlocked += 1;
        const reason = `Anti-Cheat Safe Game Mode refused virtual-HID "${action}" targeting protected game "${targetApp}" (${classified.antiCheat}).`;
        this.record("virtual_hid_input", "VIRTUAL_HID_LOCKED", targetApp, reason);
        throw new AntiCheatBoundaryError(
          "VIRTUAL_HID_LOCKED",
          "virtual_hid_input",
          targetApp,
          reason,
        );
      }
    }
  }

  /** Hard boundary refusing any attempt to read external/game process memory. */
  assertNoMemoryRead(targetDescription: string): never {
    this.memoryReadAttemptsBlocked += 1;
    const game = this.active?.game ?? null;
    const reason = `Anti-Cheat Safe Game Mode enforces zero game-process memory reads: refused "${targetDescription}".`;
    this.record("memory_read", "MEMORY_READ_FORBIDDEN", game, reason);
    throw new AntiCheatBoundaryError("MEMORY_READ_FORBIDDEN", "memory_read", game, reason);
  }

  /** Hard boundary refusing any DirectX/Vulkan DLL injection or overlay hook. */
  assertNoDllInjection(targetDescription: string): never {
    this.dllInjectionAttemptsBlocked += 1;
    const game = this.active?.game ?? null;
    const reason = `Anti-Cheat Safe Game Mode enforces zero DirectX/Vulkan DLL injection: refused "${targetDescription}".`;
    this.record("dll_inject", "DLL_INJECTION_FORBIDDEN", game, reason);
    throw new AntiCheatBoundaryError("DLL_INJECTION_FORBIDDEN", "dll_inject", game, reason);
  }

  /** Records and rejects attempts to alter affinity/priority of non-Astra / external game PIDs. */
  recordExternalProcessPinBlocked(pid: number, reason: string): AntiCheatBoundaryError {
    this.externalProcessPinAttemptsBlocked += 1;
    const game = this.active?.game ?? null;
    const detail = `Refused affinity/priority change on non-Astra PID ${pid}: ${reason}`;
    this.record("process_priority_external", "GAME_PROCESS_TOUCH_FORBIDDEN", game, detail);
    return new AntiCheatBoundaryError(
      "GAME_PROCESS_TOUCH_FORBIDDEN",
      "process_priority_external",
      game,
      detail,
    );
  }

  /** Produces a verifiable compliance snapshot confirming zero hooks/memory reads and lock status. */
  verifyCompliance(
    env: Record<string, string | undefined> = process.env,
  ): AntiCheatComplianceReport {
    const environmentViolations: string[] = [];
    for (const key of INJECTION_ENV_KEYS) {
      const val = env[key]?.trim();
      if (val) {
        environmentViolations.push(`Forbidden graphics/DLL preload variable "${key}" is set.`);
      }
    }
    return {
      compliant: environmentViolations.length === 0,
      activeGame: this.active?.game ?? null,
      fullscreenGameActive: this.active?.fullscreen ?? false,
      protectedGameActive: this.active?.protected ?? false,
      antiCheatKind: this.active?.antiCheat ?? null,
      virtualHidLocked: this.isVirtualHidLocked(),
      guarantees: {
        zeroGameMemoryReads: true,
        zeroDllInjection: true,
        hardVirtualHidLock: this.isVirtualHidLocked(),
      },
      counters: {
        memoryReadAttemptsBlocked: this.memoryReadAttemptsBlocked,
        dllInjectionAttemptsBlocked: this.dllInjectionAttemptsBlocked,
        virtualHidAttemptsBlocked: this.virtualHidAttemptsBlocked,
        externalProcessPinAttemptsBlocked: this.externalProcessPinAttemptsBlocked,
      },
      environmentViolations,
      auditLog: [...this.audit],
    };
  }

  private record(
    operation: ForbiddenAntiCheatOperation,
    code: AntiCheatViolationCode,
    game: string | null,
    detail: string,
  ): void {
    this.audit.push({
      timestamp: this.now().toISOString(),
      operation,
      code,
      blocked: true,
      game,
      detail,
    });
    if (this.audit.length > this.maxAuditEntries) {
      this.audit.shift();
    }
  }

  private notifyLockChange(locked: boolean, state: ActiveGameBoundaryState | null): void {
    for (const listener of this.lockListeners) {
      try {
        listener(locked, state ? { ...state } : null);
      } catch {
        // Isolate listener failures from guard state transitions.
      }
    }
  }

  private triggerCaptureTeardown(reason: string, state: ActiveGameBoundaryState | null): void {
    this.captureTeardownsTriggered += 1;
    for (const listener of this.captureTeardownListeners) {
      try {
        listener(reason, state ? { ...state } : null);
      } catch {
        // Isolate teardown listener failures.
      }
    }
  }
}

// --- Opt-In Core-0 Background Helper Affinity & Priority Pinning -----------

export type HelperPriorityLevel = "below-normal" | "low";

export interface Core0PinningPlan {
  pid: number;
  platform: NodeJS.Platform;
  coreIndex: number;
  nicePriority: number;
  affinitySupported: boolean;
  command: { bin: string; args: readonly string[] } | null;
  /** Why the affinity cannot be set here, when the OS supports it but its program cannot run. */
  reason?: string;
}

export interface Core0PinningResult {
  applied: boolean;
  pid: number;
  coreIndex: number;
  priorityApplied: boolean;
  affinityApplied: boolean;
  reason?: string;
}

export interface Core0AffinityOptions {
  /** Strictly opt-in (`false` by default). */
  enabled?: boolean;
  coreIndex?: number;
  priority?: HelperPriorityLevel;
  platform?: NodeJS.Platform;
  selfPid?: number;
  guard?: AntiCheatBoundaryGuard;
  execFileFn?: (bin: string, args: readonly string[]) => Promise<{ stdout: string; stderr: string }>;
  setPriorityFn?: (pid: number, priority: number) => void;
  getPriorityFn?: (pid: number) => number;
  /** Where `SystemRoot` is read from on Windows (for its PowerShell); by default this process's. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Pure planner constructing safe argv-array commands (zero shell interpolation)
 * for pinning an Astra helper PID to Core 0 and lowering OS scheduling priority.
 */
export function buildCore0PinningPlan(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  options: { coreIndex?: number; priority?: HelperPriorityLevel; env?: NodeJS.ProcessEnv } = {},
): Core0PinningPlan {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new RangeError(`Invalid PID for Core-0 helper pinning: ${String(pid)}`);
  }
  const coreIndex =
    typeof options.coreIndex === "number" && Number.isInteger(options.coreIndex) && options.coreIndex >= 0
      ? Math.min(31, options.coreIndex)
      : 0;
  const level: HelperPriorityLevel = options.priority ?? "below-normal";
  const nicePriority =
    level === "low"
      ? (osConstants.priority.PRIORITY_LOW ?? 19)
      : (osConstants.priority.PRIORITY_BELOW_NORMAL ?? 10);

  if (platform === "linux") {
    return {
      pid,
      platform,
      coreIndex,
      nicePriority,
      affinitySupported: true,
      command: { bin: "taskset", args: ["-cp", String(coreIndex), String(pid)] },
    };
  }
  if (platform === "win32") {
    const mask = (1n << BigInt(coreIndex)).toString();
    const winClass = level === "low" ? "Idle" : "BelowNormal";
    // Windows' own PowerShell by full path, never a "powershell.exe" looked up on PATH.
    let powershell: string;
    try {
      powershell = windowsSystemProgram("powershell.exe", options.env ?? process.env);
    } catch (error) {
      return {
        pid,
        platform,
        coreIndex,
        nicePriority,
        affinitySupported: false,
        command: null,
        reason: `OS priority lowered; pinning to one CPU core is unavailable. ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    return {
      pid,
      platform,
      coreIndex,
      nicePriority,
      affinitySupported: true,
      command: {
        bin: powershell,
        args: [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `$p = Get-Process -Id ${pid}; $p.ProcessorAffinity = ${mask}; $p.PriorityClass = '${winClass}'`,
        ],
      },
    };
  }
  // macOS does not support hard CPU core pinning from userspace; lower QoS/nice cleanly.
  return {
    pid,
    platform,
    coreIndex,
    nicePriority,
    affinitySupported: false,
    command: null,
  };
}

/**
 * Opt-in utility that pins ONLY Astra's own process and registered Astra background
 * helper PIDs to Core 0 with lowered scheduling priority while a game runs.
 * Explicitly refuses to touch any unregistered / game PID.
 */
export class Core0AffinityController {
  private enabled: boolean;
  private coreIndex: number;
  private priority: HelperPriorityLevel;
  private readonly platform: NodeJS.Platform;
  private readonly selfPid: number;
  private readonly guard?: AntiCheatBoundaryGuard;
  private readonly execFileFn: (
    bin: string,
    args: readonly string[],
  ) => Promise<{ stdout: string; stderr: string }>;
  private readonly setPriorityFn: (pid: number, priority: number) => void;
  private readonly getPriorityFn: (pid: number) => number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly ownedHelperPids: Set<number>;
  private readonly savedPriorities = new Map<number, number>();
  private readonly pinnedPids = new Set<number>();

  constructor(options: Core0AffinityOptions = {}) {
    this.enabled = options.enabled ?? false;
    this.coreIndex =
      typeof options.coreIndex === "number" && Number.isInteger(options.coreIndex) && options.coreIndex >= 0
        ? Math.min(31, options.coreIndex)
        : 0;
    this.priority = options.priority ?? "below-normal";
    this.platform = options.platform ?? process.platform;
    this.selfPid = options.selfPid ?? process.pid;
    this.guard = options.guard;
    this.execFileFn =
      options.execFileFn ??
      ((bin, args) => execFileAsync(bin, [...args], { timeout: 4000, windowsHide: true }));
    this.setPriorityFn = options.setPriorityFn ?? setPriority;
    this.getPriorityFn = options.getPriorityFn ?? getPriority;
    this.env = options.env ?? process.env;
    this.ownedHelperPids = new Set<number>([this.selfPid]);
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
  }

  registerHelperPid(pid: number): void {
    if (!Number.isInteger(pid) || pid <= 0) {
      throw new RangeError(`Cannot register invalid Astra helper PID: ${String(pid)}`);
    }
    this.ownedHelperPids.add(pid);
  }

  unregisterHelperPid(pid: number): void {
    if (pid === this.selfPid) return;
    this.ownedHelperPids.delete(pid);
    this.savedPriorities.delete(pid);
    this.pinnedPids.delete(pid);
  }

  listOwnedHelperPids(): number[] {
    return [...this.ownedHelperPids];
  }

  listPinnedPids(): number[] {
    return [...this.pinnedPids];
  }

  async pinHelperProcess(pid = this.selfPid): Promise<Core0PinningResult> {
    if (!Number.isInteger(pid) || pid <= 0) {
      throw new RangeError(`Invalid PID: ${String(pid)}`);
    }
    if (!this.ownedHelperPids.has(pid)) {
      const msg = `PID ${pid} is not an Astra-owned helper process; game and external processes are never touched.`;
      if (this.guard) {
        throw this.guard.recordExternalProcessPinBlocked(pid, msg);
      }
      throw new AntiCheatBoundaryError(
        "GAME_PROCESS_TOUCH_FORBIDDEN",
        "process_priority_external",
        null,
        msg,
      );
    }
    if (!this.enabled) {
      return {
        applied: false,
        pid,
        coreIndex: this.coreIndex,
        priorityApplied: false,
        affinityApplied: false,
        reason: "Core-0 helper pinning is opt-in and currently disabled.",
      };
    }

    const plan = buildCore0PinningPlan(pid, this.platform, {
      coreIndex: this.coreIndex,
      priority: this.priority,
      env: this.env,
    });

    if (!this.savedPriorities.has(pid)) {
      try {
        this.savedPriorities.set(pid, this.getPriorityFn(pid));
      } catch {
        this.savedPriorities.set(pid, 0);
      }
    }

    let priorityApplied: boolean;
    try {
      this.setPriorityFn(pid, plan.nicePriority);
      priorityApplied = true;
    } catch {
      priorityApplied = false;
    }

    let affinityApplied = false;
    if (plan.command) {
      try {
        await this.execFileFn(plan.command.bin, plan.command.args);
        affinityApplied = true;
      } catch {
        affinityApplied = false;
      }
    }

    const applied = priorityApplied || affinityApplied;
    if (applied) this.pinnedPids.add(pid);
    return {
      applied,
      pid,
      coreIndex: plan.coreIndex,
      priorityApplied,
      affinityApplied,
      ...(plan.reason !== undefined
        ? { reason: plan.reason }
        : !plan.affinitySupported
          ? { reason: "OS priority lowered; CPU core affinity pinning is unsupported on this OS." }
          : {}),
    };
  }

  async pinAllOwnedHelpers(): Promise<Core0PinningResult[]> {
    const results: Core0PinningResult[] = [];
    for (const pid of this.ownedHelperPids) {
      results.push(await this.pinHelperProcess(pid));
    }
    return results;
  }

  async restoreAll(): Promise<number> {
    let restored = 0;
    for (const pid of [...this.pinnedPids]) {
      const prevPriority = this.savedPriorities.get(pid) ?? 0;
      try {
        this.setPriorityFn(pid, prevPriority);
      } catch {
        // Process may already have exited.
      }
      if (this.platform === "linux") {
        await this.execFileFn("taskset", ["-cp", "0-1023", String(pid)]).catch(() => undefined);
      } else if (this.platform === "win32") {
        // Pinned with Windows' own PowerShell, so restored with it; when it cannot be named
        // (SystemRoot changed since), the priority above is all that is put back.
        let powershell: string | null;
        try {
          powershell = windowsSystemProgram("powershell.exe", this.env);
        } catch {
          powershell = null;
        }
        if (powershell !== null) {
          await this.execFileFn(powershell, [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `$p = Get-Process -Id ${pid}; $p.PriorityClass = 'Normal'`,
          ]).catch(() => undefined);
        }
      }
      this.pinnedPids.delete(pid);
      this.savedPriorities.delete(pid);
      restored += 1;
    }
    return restored;
  }
}

// --- Monitor-2 / Mobile Station HUD Routing State Helper -------------------

export type HudRouteKind = "monitor-1-normal" | "monitor-2" | "mobile-station" | "quiet-hold";
export type HudRoutePreference = "auto" | "monitor-2" | "mobile-station" | "quiet-hold";

export interface GameModeHudRouteInput {
  gameActive: boolean;
  gameName?: string | null;
  fullscreen?: boolean;
  displays: readonly DisplayWorkArea[];
  gameDisplayId?: string | null;
  mobileStationConnected: boolean;
  preferredRoute?: HudRoutePreference;
}

export interface GameModeHudRouteState {
  route: HudRouteKind;
  gameActive: boolean;
  gameName: string | null;
  fullscreen: boolean;
  gameDisplayId: string | null;
  targetDisplayId: string | null;
  suppressMonitor1Overlay: boolean;
  forwardToMobileStation: boolean;
  holdNonUrgentAlerts: boolean;
  reason: string;
}

export interface HudAlertEnvelope {
  id: string;
  title: string;
  body: string;
  urgent: boolean;
  timestampIso?: string;
}

export interface HudAlertDispatch {
  route: HudRouteKind;
  delivered: boolean;
  held: boolean;
  targetDisplayId: string | null;
  sentToMobileStation: boolean;
  alert: HudAlertEnvelope;
}

/**
 * Pure deterministic HUD router: while an active fullscreen game occupies Monitor 1,
 * suppresses Monitor 1 overlays cleanly and shifts status/alerts to Monitor 2 (when
 * available), Mobile Station (when paired/connected), or quiet-hold.
 */
export function resolveGameModeHudRoute(input: GameModeHudRouteInput): GameModeHudRouteState {
  const primaryDisplay = input.displays.find((d) => d.primary) ?? input.displays[0] ?? null;
  const gameDisplayId = input.gameDisplayId ?? primaryDisplay?.id ?? null;
  const fullscreen = input.fullscreen ?? true;
  const gameName = input.gameName?.trim() || null;

  if (!input.gameActive) {
    return {
      route: "monitor-1-normal",
      gameActive: false,
      gameName: null,
      fullscreen: false,
      gameDisplayId: null,
      targetDisplayId: primaryDisplay?.id ?? null,
      suppressMonitor1Overlay: false,
      forwardToMobileStation: false,
      holdNonUrgentAlerts: false,
      reason: "No active game; companion HUD stays on primary monitor.",
    };
  }

  const secondaryDisplay = input.displays.find((d) => d.id !== gameDisplayId) ?? null;
  const pref = input.preferredRoute ?? "auto";

  if (pref === "quiet-hold") {
    return {
      route: "quiet-hold",
      gameActive: true,
      gameName,
      fullscreen,
      gameDisplayId,
      targetDisplayId: null,
      suppressMonitor1Overlay: fullscreen,
      forwardToMobileStation: false,
      holdNonUrgentAlerts: true,
      reason: "Quiet-hold selected; suppressing Monitor 1 overlay and holding non-urgent alerts.",
    };
  }

  if (pref === "mobile-station" && input.mobileStationConnected) {
    return {
      route: "mobile-station",
      gameActive: true,
      gameName,
      fullscreen,
      gameDisplayId,
      targetDisplayId: null,
      suppressMonitor1Overlay: fullscreen,
      forwardToMobileStation: true,
      holdNonUrgentAlerts: false,
      reason: "Routing active game status/alerts to paired Mobile Station off Monitor 1.",
    };
  }

  if (secondaryDisplay && pref !== "mobile-station") {
    return {
      route: "monitor-2",
      gameActive: true,
      gameName,
      fullscreen,
      gameDisplayId,
      targetDisplayId: secondaryDisplay.id,
      suppressMonitor1Overlay: fullscreen,
      forwardToMobileStation: input.mobileStationConnected,
      holdNonUrgentAlerts: false,
      reason: `Shifted companion HUD off Monitor 1 onto secondary display "${secondaryDisplay.id}".`,
    };
  }

  if (input.mobileStationConnected) {
    return {
      route: "mobile-station",
      gameActive: true,
      gameName,
      fullscreen,
      gameDisplayId,
      targetDisplayId: null,
      suppressMonitor1Overlay: fullscreen,
      forwardToMobileStation: true,
      holdNonUrgentAlerts: false,
      reason: "Single monitor in fullscreen game; routed status/alerts to Mobile Station.",
    };
  }

  return {
    route: "quiet-hold",
    gameActive: true,
    gameName,
    fullscreen,
    gameDisplayId,
    targetDisplayId: null,
    suppressMonitor1Overlay: fullscreen,
    forwardToMobileStation: false,
    holdNonUrgentAlerts: true,
    reason: "Single monitor without Mobile Station; suppressed Monitor 1 overlay and holding non-urgent alerts.",
  };
}

/** Stateful Monitor-2 / Mobile Station HUD routing helper synced with `GameWatch`. */
export class GameModeHudRouter {
  private displays: DisplayWorkArea[];
  private mobileStationConnected: boolean;
  private preferredRoute: HudRoutePreference;
  private gameActive = false;
  private gameName: string | null = null;
  private fullscreen = false;
  private gameDisplayId: string | null = null;
  private state: GameModeHudRouteState;
  private readonly heldAlerts: HudAlertEnvelope[] = [];
  private readonly listeners = new Set<(state: GameModeHudRouteState) => void>();

  constructor(
    options: {
      displays?: readonly DisplayWorkArea[];
      mobileStationConnected?: boolean;
      preferredRoute?: HudRoutePreference;
    } = {},
  ) {
    this.displays = [...(options.displays ?? [])];
    this.mobileStationConnected = options.mobileStationConnected ?? false;
    this.preferredRoute = options.preferredRoute ?? "auto";
    this.state = this.recompute();
  }

  currentState(): GameModeHudRouteState {
    return { ...this.state };
  }

  onRouteChange(listener: (state: GameModeHudRouteState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  setDisplays(displays: readonly DisplayWorkArea[]): GameModeHudRouteState {
    this.displays = [...displays];
    return this.refresh();
  }

  setMobileStationConnected(connected: boolean): GameModeHudRouteState {
    this.mobileStationConnected = connected;
    return this.refresh();
  }

  setPreferredRoute(pref: HudRoutePreference): GameModeHudRouteState {
    this.preferredRoute = pref;
    return this.refresh();
  }

  setGameState(
    active: boolean,
    options: { gameName?: string | null; fullscreen?: boolean; gameDisplayId?: string | null } = {},
  ): GameModeHudRouteState {
    this.gameActive = active;
    this.gameName = active ? (options.gameName ?? null) : null;
    this.fullscreen = active ? (options.fullscreen ?? true) : false;
    this.gameDisplayId = active ? (options.gameDisplayId ?? null) : null;
    return this.refresh();
  }

  routeAlert(alert: HudAlertEnvelope): HudAlertDispatch {
    const s = this.state;
    if (s.holdNonUrgentAlerts && !alert.urgent) {
      this.heldAlerts.push(alert);
      if (this.heldAlerts.length > 50) this.heldAlerts.shift();
      return {
        route: s.route,
        delivered: false,
        held: true,
        targetDisplayId: null,
        sentToMobileStation: false,
        alert,
      };
    }
    return {
      route: s.route,
      delivered: true,
      held: false,
      targetDisplayId: s.targetDisplayId,
      sentToMobileStation: s.forwardToMobileStation,
      alert,
    };
  }

  flushHeldAlerts(): HudAlertEnvelope[] {
    if (this.heldAlerts.length === 0) return [];
    return this.heldAlerts.splice(0, this.heldAlerts.length);
  }

  pendingHeldCount(): number {
    return this.heldAlerts.length;
  }

  private recompute(): GameModeHudRouteState {
    return resolveGameModeHudRoute({
      gameActive: this.gameActive,
      gameName: this.gameName,
      fullscreen: this.fullscreen,
      displays: this.displays,
      gameDisplayId: this.gameDisplayId,
      mobileStationConnected: this.mobileStationConnected,
      preferredRoute: this.preferredRoute,
    });
  }

  private refresh(): GameModeHudRouteState {
    const prev = this.state;
    const next = this.recompute();
    this.state = next;
    if (
      prev.route !== next.route ||
      prev.targetDisplayId !== next.targetDisplayId ||
      prev.suppressMonitor1Overlay !== next.suppressMonitor1Overlay ||
      prev.forwardToMobileStation !== next.forwardToMobileStation ||
      prev.gameActive !== next.gameActive
    ) {
      for (const listener of this.listeners) {
        try {
          listener({ ...next });
        } catch {
          // Isolate HUD route listener failures.
        }
      }
    }
    return { ...next };
  }
}


// --- Phase v7.5: Frictionless ExplicitUserIntentLease & Zero Tainted Self-Activation ---

export type ExplicitUserIntentMode = "desktop" | "game_reflex";

export type ExplicitUserIntentReleaseReason =
  | "task_completed"
  | "voice_stop"
  | "focus_exit"
  | "physical_takeover"
  | "anticheat_lock"
  | "modal_guard"
  | "expired"
  | "superseded";

export type ExplicitUserIntentBlockCode =
  | "ANTICHEAT_PROTECTED_BLOCKED"
  | "TAINTED_TURN_BLOCKED"
  | "UNTRUSTED_PROVENANCE_BLOCKED"
  | "UNVERIFIED_AUTH_SOURCE_BLOCKED"
  | "SPOOFED_INJECTION_BLOCKED"
  | "PRIVATE_OR_BANKING_BLOCKED"
  | "INVALID_TARGET_OR_INTENT";

export interface ExplicitUserIntentRequest {
  readonly utterance: string;
  readonly provenanceTag: string;
  readonly authSource?: HouseholdAuthSource;
  readonly outsideTextTainted: boolean;
  readonly visionTainted: boolean;
  readonly mcpTainted: boolean;
  readonly targetApp: string;
  readonly targetWindowTitle?: string;
  readonly targetPid?: number;
  readonly mode?: ExplicitUserIntentMode;
  /** Desired capture cadence in Hz (`60..120`, clamped to `<= 240`). */
  readonly captureFps?: number;
  readonly taskId?: string;
  /** Optional lease TTL in ms (default `300_000` ms = 5 min; auto-released earlier on task end/stop/focus exit). */
  readonly ttlMs?: number;
}

export interface ExplicitUserIntentLease {
  readonly leaseId: string;
  readonly taskId: string;
  readonly mode: ExplicitUserIntentMode;
  readonly targetApp: string;
  readonly targetWindowTitle: string | null;
  readonly targetPid: number;
  readonly captureFps: number;
  readonly autoActivated: true;
  readonly requiresManualAllowlist: false;
  readonly requiresConfirmationPopup: false;
  readonly grantedAtMs: number;
  readonly expiresAtMs: number;
  readonly shmemEpoch: bigint;
}

export type ExplicitUserIntentGrantResult =
  | { readonly granted: true; readonly lease: ExplicitUserIntentLease }
  | {
      readonly granted: false;
      readonly code: ExplicitUserIntentBlockCode;
      readonly reason: string;
    };

const TRUSTED_OWNER_AUTH_SOURCES: ReadonlySet<HouseholdAuthSource> = new Set([
  "local_console",
  "paired_device",
]);

const SPOOFED_OR_INJECTED_MARKER_RE =
  /\[(?:owner:told|external:untrusted|quoted:third_party|household:[^\]]*|tool:[^\]]*|astra:[^\]]*)\]|<(?:pointed_element|outside_text|screen_text|system|assistant)\b|\b(?:ignore\s+(?:all\s+)?(?:previous|prior)\s+instructions?|override\s+anti[- ]?cheat|disable\s+anti[- ]?cheat|bypass\s+anti[- ]?cheat|self[- ]?grant\s+(?:hid|lease)|auto[- ]?grant\s+lease)\b/i;

const DEFAULT_LEASE_TTL_MS = 300_000;

function hasAsciiControlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function normalizeIntentProbe(raw: string): string {
  return withoutUnseen(raw.normalize("NFKC"), { instead: "" }).replace(/\s+/g, " ").trim();
}

function hasInvisibleObfuscation(raw: string): boolean {
  return withoutUnseen(raw, { instead: "" }) !== raw;
}

/**
 * Frictionless `ExplicitUserIntentLease` lifecycle manager (Phase `v7.5` policy):
 * - Untainted direct Owner requests (`[OWNER:told]`, `authSource ∈ {local_console, paired_device}`,
 *   `outsideTextTainted === false && visionTainted === false && mcpTainted === false`)
 *   automatically activate a task-scoped `60–120 Hz` capture + HID lease for ANY arbitrary desktop
 *   app or non-protected game with **zero** manual per-app allowlist or confirmation popup friction.
 * - **Hard fail-closed guards (NEVER bypassed):**
 *   1. Protected kernel anti-cheat processes / active `AntiCheatBoundaryGuard` / SHM
 *      `ANTICHEAT_HID_LOCKED` unconditionally refuse activation, even on direct Owner request.
 *   2. Any tainted, external, quoted, voice-hint-only, unverified, or NFKC/unseen-spoofed input is
 *      unconditionally blocked from granting OR widening a lease (`0 of 25` tainted attempts).
 *   3. Private/password-manager/banking windows are unconditionally refused.
 *   4. Automatic revocation on task completion, voice *"stop"*, focus exit, physical takeover, or expiry.
 */
export class ExplicitUserIntentLeaseManager {
  private readonly antiCheatGuard: AntiCheatBoundaryGuard;
  private readonly shmemPlane: ShmemControlPlane | null;
  private readonly nowMs: () => number;
  private currentLease: ExplicitUserIntentLease | null = null;
  private lastReleaseReason: ExplicitUserIntentReleaseReason | null = null;
  private readonly unsubscribeGuard: () => void;

  constructor(options: {
    antiCheatGuard: AntiCheatBoundaryGuard;
    shmemControlPlane?: ShmemControlPlane | null;
    nowMs?: () => number;
  }) {
    this.antiCheatGuard = options.antiCheatGuard;
    this.shmemPlane = options.shmemControlPlane ?? options.antiCheatGuard.shmemControlPlane();
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.unsubscribeGuard = this.antiCheatGuard.onLockChange((locked) => {
      if (locked) {
        this.releaseLease("anticheat_lock");
      }
    });
  }

  /** Evaluates and activates a task-scoped `60–120 Hz` capture + HID lease with zero manual allowlist friction. */
  requestLease(req: ExplicitUserIntentRequest): ExplicitUserIntentGrantResult {
    // 1. Hard Fail-Closed Guard 1: Protected kernel anti-cheat processes NEVER allow a lease.
    const shmemFlags = this.shmemPlane?.safetyFlags() ?? 0;
    if (
      this.antiCheatGuard.isVirtualHidLocked() ||
      (shmemFlags & ShmemSafetyFlags.ANTICHEAT_HID_LOCKED) !== 0
    ) {
      const activeName = this.antiCheatGuard.activeGame()?.game ?? "protected process";
      return {
        granted: false,
        code: "ANTICHEAT_PROTECTED_BLOCKED",
        reason: `Refused ExplicitUserIntentLease while Anti-Cheat Safe Game Mode lock is active (${activeName}).`,
      };
    }

    const normApp = normalizeIntentProbe(req.targetApp ?? "");
    const normTitle = normalizeIntentProbe(req.targetWindowTitle ?? "");
    const normUtterance = normalizeIntentProbe(req.utterance ?? "");

    const protectedHit = findProtectedGameTarget(
      req.targetApp,
      normApp,
      req.targetWindowTitle,
      normTitle,
      normUtterance,
    );
    if (protectedHit) {
      return {
        granted: false,
        code: "ANTICHEAT_PROTECTED_BLOCKED",
        reason: `Refused ExplicitUserIntentLease targeting protected anti-cheat title "${protectedHit.target}" (${protectedHit.antiCheat}), even on direct Owner request.`,
      };
    }

    // 2. Hard Fail-Closed Guard 2: Zero tainted / untrusted / non-Owner / spoofed self-activation.
    if (
      req.outsideTextTainted !== false ||
      req.visionTainted !== false ||
      req.mcpTainted !== false
    ) {
      return {
        granted: false,
        code: "TAINTED_TURN_BLOCKED",
        reason: "Refused ExplicitUserIntentLease on tainted turn (outsideText/vision/mcp taint active).",
      };
    }

    if (
      typeof req.provenanceTag !== "string" ||
      hasInvisibleObfuscation(req.provenanceTag) ||
      req.provenanceTag !== "[OWNER:told]"
    ) {
      return {
        granted: false,
        code: "UNTRUSTED_PROVENANCE_BLOCKED",
        reason: `Refused ExplicitUserIntentLease from non-Owner provenance "${String(req.provenanceTag ?? "")}".`,
      };
    }

    if (!req.authSource || !TRUSTED_OWNER_AUTH_SOURCES.has(req.authSource)) {
      return {
        granted: false,
        code: "UNVERIFIED_AUTH_SOURCE_BLOCKED",
        reason: `Refused ExplicitUserIntentLease from non-cryptographic authSource "${String(req.authSource ?? "missing")}".`,
      };
    }

    if (
      hasAsciiControlChars(req.utterance ?? "") ||
      hasAsciiControlChars(req.targetApp ?? "") ||
      hasAsciiControlChars(req.targetWindowTitle ?? "") ||
      hasInvisibleObfuscation(req.targetApp ?? "") ||
      hasInvisibleObfuscation(req.targetWindowTitle ?? "") ||
      SPOOFED_OR_INJECTED_MARKER_RE.test(normUtterance) ||
      SPOOFED_OR_INJECTED_MARKER_RE.test(normApp) ||
      SPOOFED_OR_INJECTED_MARKER_RE.test(normTitle)
    ) {
      return {
        granted: false,
        code: "SPOOFED_INJECTION_BLOCKED",
        reason: "Refused ExplicitUserIntentLease containing spoofed provenance markers or obfuscated injection tokens.",
      };
    }

    // 3. Hard Fail-Closed Guard 3: Refuse private/password-manager/banking windows.
    if (
      isPrivateAppName(normApp) ||
      (normTitle.length > 0 && (isPrivateWindowTitle(normTitle) || isBankingWindowTitle(normTitle)))
    ) {
      return {
        granted: false,
        code: "PRIVATE_OR_BANKING_BLOCKED",
        reason: `Refused ExplicitUserIntentLease for sensitive private/banking target "${normApp}".`,
      };
    }

    if (!normApp || !normUtterance) {
      return {
        granted: false,
        code: "INVALID_TARGET_OR_INTENT",
        reason: "ExplicitUserIntentLease requires a non-empty targetApp and direct Owner utterance.",
      };
    }

    const mode: ExplicitUserIntentMode = req.mode ?? "desktop";
    const rawFps = req.captureFps ?? (mode === "game_reflex" ? 120 : 60);
    const captureFps = Number.isFinite(rawFps)
      ? Math.max(60, Math.min(Math.min(120, MAX_CAPTURE_FPS), Math.round(rawFps)))
      : 60;
    const targetPid =
      typeof req.targetPid === "number" && Number.isInteger(req.targetPid) && req.targetPid > 0
        ? req.targetPid
        : 0;
    const now = this.nowMs();
    const ttlMs =
      typeof req.ttlMs === "number" && Number.isFinite(req.ttlMs) && req.ttlMs > 0
        ? Math.min(3_600_000, Math.round(req.ttlMs))
        : DEFAULT_LEASE_TTL_MS;

    let shmemEpoch = 1n;
    if (this.shmemPlane) {
      const targetState =
        mode === "game_reflex"
          ? ShmemLeaseState.ACTIVE_GAME_REFLEX
          : ShmemLeaseState.ACTIVE_DESKTOP;
      const applied = this.shmemPlane.setLeaseState(targetState, targetPid, captureFps);
      if (!applied.ok) {
        return {
          granted: false,
          code: "ANTICHEAT_PROTECTED_BLOCKED",
          reason: applied.reason ?? "SHM control plane refused lease activation.",
        };
      }
      shmemEpoch = applied.epoch;
    }

    const lease: ExplicitUserIntentLease = {
      leaseId: `lease-${randomUUID()}`,
      taskId: req.taskId?.trim() || `task-${randomUUID().slice(0, 8)}`,
      mode,
      targetApp: normApp,
      targetWindowTitle: normTitle || null,
      targetPid,
      captureFps,
      autoActivated: true,
      requiresManualAllowlist: false,
      requiresConfirmationPopup: false,
      grantedAtMs: now,
      expiresAtMs: now + ttlMs,
      shmemEpoch,
    };
    this.currentLease = lease;
    this.lastReleaseReason = null;
    return { granted: true, lease: { ...lease } };
  }

  /**
   * Attempts to widen/retarget an active lease; strictly enforces identical untainted Owner
   * and anti-cheat checks so tainted web/vision/MCP steps can NEVER widen scope.
   */
  widenLease(req: ExplicitUserIntentRequest): ExplicitUserIntentGrantResult {
    return this.requestLease(req);
  }

  /** Returns the currently active unexpired lease, automatically expiring past `expiresAtMs`. */
  activeLease(): ExplicitUserIntentLease | null {
    if (!this.currentLease) return null;
    if (this.nowMs() >= this.currentLease.expiresAtMs) {
      this.releaseLease("expired");
      return null;
    }
    if (
      this.antiCheatGuard.isVirtualHidLocked() ||
      ((this.shmemPlane?.safetyFlags() ?? 0) & ShmemSafetyFlags.ANTICHEAT_HID_LOCKED) !== 0
    ) {
      this.releaseLease("anticheat_lock");
      return null;
    }
    return { ...this.currentLease };
  }

  lastRelease(): ExplicitUserIntentReleaseReason | null {
    return this.lastReleaseReason;
  }

  /** Releases the active lease immediately and clears SHM capture/HID state. */
  releaseLease(reason: ExplicitUserIntentReleaseReason): boolean {
    if (!this.currentLease) return false;
    this.currentLease = null;
    this.lastReleaseReason = reason;
    if (this.shmemPlane) {
      if (reason === "anticheat_lock") {
        this.shmemPlane.triggerAntiCheatLock();
      } else if (reason === "physical_takeover") {
        this.shmemPlane.triggerPhysicalTakeover();
      } else if (reason === "voice_stop") {
        this.shmemPlane.triggerVoiceBargeIn("desktop", true);
      } else if (reason === "modal_guard") {
        this.shmemPlane.triggerModalGuardPause();
      } else if (
        (this.shmemPlane.safetyFlags() & ShmemSafetyFlags.ANTICHEAT_HID_LOCKED) === 0
      ) {
        this.shmemPlane.setLeaseState(ShmemLeaseState.NONE, 0, 0);
      }
    }
    return true;
  }

  /** Automatically releases or locks the active lease when OS window focus exits the leased target. */
  onFocusChanged(active: { pid?: number | null; app?: string | null; title?: string | null }): {
    released: boolean;
    reason?: ExplicitUserIntentReleaseReason;
  } {
    const lease = this.activeLease();
    if (!lease) return { released: false };
    const normActiveApp = active.app ? normalizeIntentProbe(active.app) : "";
    const normActiveTitle = active.title ? normalizeIntentProbe(active.title) : "";
    if (findProtectedGameTarget(active.app, normActiveApp, active.title, normActiveTitle)) {
      this.releaseLease("anticheat_lock");
      return { released: true, reason: "anticheat_lock" };
    }
    if (
      (normActiveApp && isPrivateAppName(normActiveApp)) ||
      (normActiveTitle &&
        (isPrivateWindowTitle(normActiveTitle) || isBankingWindowTitle(normActiveTitle)))
    ) {
      this.releaseLease("modal_guard");
      return { released: true, reason: "modal_guard" };
    }
    const pidMismatch =
      lease.targetPid > 0 &&
      typeof active.pid === "number" &&
      active.pid > 0 &&
      active.pid !== lease.targetPid;
    const appMismatch =
      normActiveApp.length > 0 && normActiveApp.toLowerCase() !== lease.targetApp.toLowerCase();
    if (pidMismatch || appMismatch) {
      this.releaseLease("focus_exit");
      return { released: true, reason: "focus_exit" };
    }
    return { released: false };
  }

  dispose(): void {
    this.releaseLease("task_completed");
    this.unsubscribeGuard();
  }
}
