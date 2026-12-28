import type { OsKeyringProbeResult } from "../../core/secrets.ts";
import type { RepairClock } from "../../core/selfRepair/clock.ts";
import type { DaemonIpcClient } from "../../daemon/ipcServer.ts";
import type { AstraDaemon } from "../../daemon/runtime.ts";
import type { CustomModelsCliOverrides } from "../customModels.ts";
import type { DoctorCliOverrides } from "../doctor.ts";

export interface CliOutputStream {
  write(chunk: string): void;
  isTTY?: boolean;
}

/** A daemon started as a process of its own. */
export interface SpawnedDaemon {
  pid: number | undefined;
  /** Settles only if it ends (or never started): how. */
  ended: Promise<string>;
}

export interface CliDeps {
  stdout?: CliOutputStream;
  stderr?: CliOutputStream;
  stdin?: NodeJS.ReadableStream;
  createClient?: () => DaemonIpcClient;
  /** The clock `astra repairs` words its times against (tests pin it). */
  now?: () => number;
  /**
   * The clock calls to her daemon give up by: the recovery-key reminder's, and those of
   * `astra repairs` and `astra repair` (tests pin it).
   */
  repairClock?: RepairClock;
  createDaemon?: () => AstraDaemon;
  spawnDetachedDaemon?: (cliPath: string) => SpawnedDaemon;
  /** How long `astra daemon start` waits for the daemon it started to answer (tests shorten it). */
  daemonStartWaitMs?: number;
  /** Her data folder, for commands that work on it without a daemon (`dataDir()` if not given). */
  dataDir?: string;
  /** The OS keyring, as `createOsKeyringBackend` finds it (for tests: never the real one). */
  osKeyring?: () => OsKeyringProbeResult;
  /** Optional custom-model / ResourceGovernor overrides for standalone CLI & offline tests. */
  customModels?: CustomModelsCliOverrides;
  /** Optional fail-closed doctor diagnostic overrides for offline tests. */
  doctor?: DoctorCliOverrides;
}

export interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | boolean>;
  multiFlags: Record<string, string[]>;
}

export interface CliCommandContext {
  positional: readonly string[];
  flags: Record<string, string | boolean>;
  multiFlags: Record<string, string[]>;
  asJson: boolean;
  standalone: boolean;
  out: CliOutputStream;
  err: CliOutputStream;
  deps: CliDeps;
  cmd: string | undefined;
  sub: string | undefined;
}
