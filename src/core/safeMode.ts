import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/**
 * What the file holds. It has to be readable before her key is (it is what stops a start
 * that keeps crashing), so it says nothing of the user: a count, a yes or no, and one of
 * her program's own sentences. An older version also wrote when she last started and was
 * last well; those are no longer written, and are gone at the next start.
 */
export interface StartupState {
  consecutiveCrashes: number;
  safeMode: boolean;
  manualReason?: string | null;
}

export interface BootStartStatus {
  safeMode: boolean;
  consecutiveCrashes: number;
  reason: string | null;
}

const DEFAULT_STATE: StartupState = {
  consecutiveCrashes: 0,
  safeMode: false,
};

/**
 * Startup crash-loop guard storing `startup-state.json` (`0o600`).
 * After >= 2 consecutive unrecovered crashes before reaching healthy uptime, activates
 * Safe Mode so optional background hooks (watch, hands, PC audio, notices, station) stay paused.
 */
export class StartupGuard {
  readonly file: string;
  private readonly crashThreshold: number;

  constructor(dataDirPath: string, crashThreshold = 2) {
    this.file = join(dataDirPath, "startup-state.json");
    this.crashThreshold = Math.max(2, crashThreshold);
  }

  private async readState(): Promise<StartupState> {
    try {
      const raw = JSON.parse(await readFile(this.file, "utf8")) as Partial<StartupState>;
      return {
        consecutiveCrashes:
          typeof raw.consecutiveCrashes === "number" && raw.consecutiveCrashes >= 0
            ? Math.trunc(raw.consecutiveCrashes)
            : 0,
        safeMode: raw.safeMode === true,
        manualReason: typeof raw.manualReason === "string" ? raw.manualReason : null,
      };
    } catch {
      return { ...DEFAULT_STATE };
    }
  }

  private async writeState(state: StartupState): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      await chmod(tmp, 0o600).catch(() => undefined);
      await rename(tmp, this.file);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  async recordBootStart(): Promise<BootStartStatus> {
    const prev = await this.readState();
    const consecutiveCrashes = prev.consecutiveCrashes + 1;
    const safeMode = prev.safeMode || consecutiveCrashes >= this.crashThreshold;
    await this.writeState({
      consecutiveCrashes,
      safeMode,
      manualReason: prev.manualReason ?? null,
    });
    return {
      safeMode,
      consecutiveCrashes,
      reason: safeMode
        ? prev.manualReason ||
          `Safe Mode active after ${consecutiveCrashes} consecutive interrupted startups. Optional background hooks (Screen Watch, Desktop Hands, PC Audio, Notification Watch, and Station auto-start) are paused until you clear Safe Mode.`
        : null,
    };
  }

  async markBootHealthy(): Promise<void> {
    const prev = await this.readState();
    await this.writeState({
      consecutiveCrashes: 0,
      safeMode: prev.safeMode,
      manualReason: prev.manualReason ?? null,
    });
  }

  async requestSafeModeNextBoot(
    reason = "Restarted in Safe Mode from the system tray. Optional background hooks are paused until you clear Safe Mode.",
  ): Promise<void> {
    await this.writeState({
      consecutiveCrashes: 0,
      safeMode: true,
      manualReason: reason,
    });
  }

  async exitSafeMode(): Promise<void> {
    await this.writeState({
      consecutiveCrashes: 0,
      safeMode: false,
      manualReason: null,
    });
  }
}
