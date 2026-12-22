import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { generateSecondaryDesktopScript, generateWindowsSandboxConfig } from "../platform/winSandbox.ts";
import { windowsSystemProgram } from "../windowsPrograms.ts";
import type { WorkspaceBackend } from "../workspaceBackendSelect.ts";
import { defaultExecRunner } from "./sandboxAndProcess.ts";
import type { WorkspaceDriver, WorkspaceDriverHandle } from "./types.ts";

export class WindowsWorkspaceDriver implements WorkspaceDriver {
  readonly backend: WorkspaceBackend;
  private readonly execRunner: (
    program: string,
    args: readonly string[],
    options?: { env?: Record<string, string>; timeoutMs?: number },
  ) => Promise<{ stdout: string; stderr: string }>;
  /** Where `SystemRoot` is read from, for Windows' own PowerShell; by default this process's. */
  private readonly hostEnv: NodeJS.ProcessEnv;

  constructor(options: {
    backend: "win-desktop" | "win-sandbox";
    execRunner?: (
      program: string,
      args: readonly string[],
      options?: { env?: Record<string, string>; timeoutMs?: number },
    ) => Promise<{ stdout: string; stderr: string }>;
    env?: NodeJS.ProcessEnv;
  }) {
    this.backend = options.backend;
    this.execRunner = options.execRunner ?? defaultExecRunner;
    this.hostEnv = options.env ?? process.env;
  }

  async start(config: {
    id: string;
    name: string;
    width: number;
    height: number;
    runtimeDir: string;
    mounts: readonly { hostPath: string; containerPath: string; readOnly: boolean }[];
  }): Promise<WorkspaceDriverHandle> {
    if (process.platform !== "win32" && this.execRunner === defaultExecRunner) {
      throw new Error(`Windows backend "${this.backend}" requires Windows.`);
    }
    const profileDir = join(config.runtimeDir, config.id);
    await mkdir(profileDir, { recursive: true, mode: 0o700 });
    const env: Record<string, string> = {
      AI_CHAN_NO_VIRTUAL_INPUT: "1",
      AI_CHAN_WIN_BACKEND: this.backend,
    };
    if (this.backend === "win-sandbox") {
      const xml = generateWindowsSandboxConfig({
        repoPath: config.mounts[0]?.hostPath ?? profileDir,
        readOnly: true,
        memoryMb: 4096,
      });
      env["AI_CHAN_WSB_XML"] = xml;
    } else {
      const psScript = generateSecondaryDesktopScript({
        desktopName: `AstraIsolated_${config.id.replace(/[^a-zA-Z0-9_]/g, "_")}`,
        testCommand: "Write-Output 'ready'",
      });
      const b64 = Buffer.from(psScript, "utf16le").toString("base64");
      // Windows' own PowerShell by full path, never a "powershell.exe" looked up on PATH.
      let powershell: string;
      try {
        powershell = windowsSystemProgram("powershell.exe", this.hostEnv);
      } catch (error) {
        throw new Error(
          `The "${this.backend}" workspace is unavailable. ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
      await this.execRunner(powershell, ["-NoProfile", "-EncodedCommand", b64], {
        env,
        timeoutMs: 10_000,
      });
    }
    const backend = this.backend;
    return {
      backend,
      profileDir,
      env,
      // This backend checks that a second desktop or a sandbox configuration can be made. It
      // keeps no desktop open, so there is no picture to show and nowhere for input to go.
      captureFrame: async () => {
        throw new Error(
          `"${backend}" has no display of its own; there is no picture of it to show.`,
        );
      },
      sendInput: async () => {
        throw new Error(`"${backend}" has no display of its own; input cannot be sent to it.`);
      },
      stop: async () => {
        await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
      },
    };
  }
}

export class MacOsWorkspaceDriver implements WorkspaceDriver {
  readonly backend: WorkspaceBackend = "macos-sandbox";
  private readonly execRunner: (
    program: string,
    args: readonly string[],
    options?: { env?: Record<string, string>; timeoutMs?: number },
  ) => Promise<{ stdout: string; stderr: string }>;

  constructor(
    options: {
      execRunner?: (
        program: string,
        args: readonly string[],
        options?: { env?: Record<string, string>; timeoutMs?: number },
      ) => Promise<{ stdout: string; stderr: string }>;
    } = {},
  ) {
    this.execRunner = options.execRunner ?? defaultExecRunner;
  }

  async start(config: {
    id: string;
    name: string;
    width: number;
    height: number;
    runtimeDir: string;
  }): Promise<WorkspaceDriverHandle> {
    if (process.platform !== "darwin" && this.execRunner === defaultExecRunner) {
      throw new Error('macOS backend "macos-sandbox" requires macOS.');
    }
    const profileDir = join(config.runtimeDir, config.id);
    await mkdir(profileDir, { recursive: true, mode: 0o700 });
    const seatbeltProfile = [
      "(version 1)",
      "(deny default)",
      "(allow process-exec process-fork)",
      `(allow file-read* file-write* (subpath ${JSON.stringify(profileDir)}))`,
    ].join("\n");
    await this.execRunner("sandbox-exec", ["-p", seatbeltProfile, "/usr/bin/true"], {
      timeoutMs: 5000,
    });
    return {
      backend: "macos-sandbox",
      profileDir,
      env: { AI_CHAN_NO_VIRTUAL_INPUT: "1", AI_CHAN_MACOS_SEATBELT: "1" },
      // This backend checks that a sandbox profile is accepted. It opens no display, so there
      // is no picture to show and nowhere for input to go.
      captureFrame: async () => {
        throw new Error(
          '"macos-sandbox" has no display of its own; there is no picture of it to show.',
        );
      },
      sendInput: async () => {
        throw new Error('"macos-sandbox" has no display of its own; input cannot be sent to it.');
      },
      stop: async () => {
        await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
      },
    };
  }
}
