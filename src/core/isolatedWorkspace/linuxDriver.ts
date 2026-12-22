import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import type { WorkspaceBackend } from "../workspaceBackendSelect.ts";
import {
  buildXauthorityFile,
  encodeXImageAsPng,
  endProcessesByEnvEntry,
  MAX_X_IMAGE_PIXELS,
  readDisplayNumber,
  removeStaleXDisplayFiles,
  workspaceProcessMarker,
  X_CAPTURE_PYTHON_SCRIPT,
  XImageHeaderSchema,
} from "../workspaceXDisplay.ts";
import { buildIsolatedInputPythonScript } from "./inputAndX11.ts";
import {
  allocateShortSocketDir,
  assertValidAppCommand,
  binaryExists,
  buildWorkspaceSandboxArgs,
  defaultExecRunner,
  dismissWatchdog,
  nameToWatchdog,
  spawnSandboxedProgram,
  startWorkspaceWatchdog,
  tellWatchdog,
  terminateProcessGroup,
  unmountPortalDocIfPresent,
  waitForFile,
  WorkspaceProgramError,
} from "./sandboxAndProcess.ts";
import type {
  WorkspaceDriver,
  WorkspaceDriverHandle,
  WorkspaceFrame,
  WorkspaceInputEvent,
} from "./types.ts";

const DISPLAY_RE = /^:\d+$/;
const WAYLAND_SOCKET_RE = /^[a-zA-Z0-9._-]{1,40}$/;

export class LinuxVirtualDisplayDriver implements WorkspaceDriver {
  readonly backend: WorkspaceBackend;
  private readonly execRunner: (
    program: string,
    args: readonly string[],
    options?: { env?: Record<string, string>; timeoutMs?: number },
  ) => Promise<{ stdout: string; stderr: string }>;
  private readonly now: () => Date;

  constructor(options: {
    backend: "kwin-xwayland" | "kwin-wayland" | "xvfb" | "bwrap-headless";
    execRunner?: (
      program: string,
      args: readonly string[],
      options?: { env?: Record<string, string>; timeoutMs?: number },
    ) => Promise<{ stdout: string; stderr: string }>;
    now?: () => Date;
  }) {
    this.backend = options.backend;
    this.execRunner = options.execRunner ?? defaultExecRunner;
    this.now = options.now ?? (() => new Date());
  }

  async start(config: {
    id: string;
    name: string;
    width: number;
    height: number;
    runtimeDir: string;
    mounts: readonly { hostPath: string; containerPath: string; readOnly: boolean }[];
    appCommand?: string;
    appArgs?: readonly string[];
  }): Promise<WorkspaceDriverHandle> {
    if (process.platform !== "linux") {
      throw new Error(`Linux virtual workspace backend "${this.backend}" requires Linux.`);
    }

    // Nothing is made on disk until the checks that can refuse are behind us.
    const profileDir = join(config.runtimeDir, config.id);
    const configHome = join(profileDir, "config");
    const dataHome = join(profileDir, "data");

    if (this.backend === "bwrap-headless") {
      if (this.execRunner === defaultExecRunner && !(await binaryExists("bwrap"))) {
        throw new Error("bwrap binary is not installed; failing closed instead of leaking to host.");
      }
      if (config.appCommand !== undefined || config.appArgs !== undefined) {
        assertValidAppCommand("bwrap-headless", config.appCommand, config.appArgs);
      }

      await mkdir(configHome, { recursive: true, mode: 0o700 });
      await mkdir(dataHome, { recursive: true, mode: 0o700 });
      const bwrapWorkDir = join(profileDir, "work");
      await mkdir(bwrapWorkDir, { recursive: true, mode: 0o700 });
      const bwrapArgs = buildWorkspaceSandboxArgs({ workDir: bwrapWorkDir, mounts: config.mounts });

      let bwrapProc: ChildProcess | null = null;
      try {
        if (config.appCommand && this.execRunner === defaultExecRunner) {
          await spawnSandboxedProgram(
            [...bwrapArgs, "--", config.appCommand, ...(config.appArgs ?? [])],
            { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
            (proc) => {
              bwrapProc = proc;
            },
          );
        } else if (config.appCommand) {
          await this.execRunner("bwrap", [...bwrapArgs, "--", config.appCommand, ...(config.appArgs ?? [])], {
            timeoutMs: 8000,
          });
        } else {
          await this.execRunner("bwrap", [...bwrapArgs, "--", "true"], { timeoutMs: 8000 });
        }
      } catch (err) {
        await terminateProcessGroup(bwrapProc);
        await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
        throw err;
      }

      const env: Record<string, string> = {
        AI_CHAN_NO_VIRTUAL_INPUT: "1",
        AI_CHAN_BWRAP_ARGS: JSON.stringify(bwrapArgs),
        XDG_CONFIG_HOME: configHome,
        XDG_DATA_HOME: dataHome,
      };
      return {
        backend: "bwrap-headless",
        profileDir,
        env,
        captureFrame: async () => {
          throw new Error(
            "Headless bwrap workspace has no virtual display; frame capture is unavailable without an isolated display.",
          );
        },
        sendInput: async () => {
          throw new Error(
            "Headless bwrap workspace has no virtual display; input injection is unavailable without an isolated display.",
          );
        },
        stop: async () => {
          await terminateProcessGroup(bwrapProc);
          await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
        },
      };
    }

    const wantsX = this.backend === "xvfb" || this.backend === "kwin-xwayland";
    const wantsKwin = this.backend === "kwin-xwayland" || this.backend === "kwin-wayland";
    const missing: string[] = [];
    for (const program of [
      ...(this.backend === "xvfb" ? ["Xvfb"] : []),
      ...(wantsKwin ? ["kwin_wayland"] : []),
      ...(this.backend === "kwin-xwayland" ? ["Xwayland"] : []),
      ...(wantsX ? ["python3"] : []),
    ]) {
      if (!(await binaryExists(program))) missing.push(program);
    }
    if (missing.length > 0) {
      throw new Error(
        `${missing.join(", ")} not installed; "${this.backend}" cannot start, and nothing is shown on the host display instead.`,
      );
    }
    if (config.appCommand !== undefined || config.appArgs !== undefined) {
      assertValidAppCommand(this.backend, config.appCommand, config.appArgs);
      if (!wantsX) {
        throw new Error(
          `"${this.backend}" cannot start a program for you: it has no isolated X display to give it.`,
        );
      }
      if (!(await binaryExists("bwrap"))) {
        throw new WorkspaceProgramError(
          "bwrap is not installed; a program is only started in the workspace inside a bubblewrap sandbox, so none was started.",
        );
      }
    }

    const socketDir = await allocateShortSocketDir(config.id);
    const marker = workspaceProcessMarker(socketDir);
    const waylandSocket = `wl-${randomBytes(4).toString("hex")}`;
    if (!WAYLAND_SOCKET_RE.test(waylandSocket)) {
      throw new Error(`Invalid Wayland socket name "${waylandSocket}".`);
    }

    // What the display server and its helpers run with. Nothing of the host's session is in
    // it: no DISPLAY, no WAYLAND_DISPLAY, no session bus, and a runtime folder of its own. The
    // system bus is the machine's, at the address the caller was given where it was given one.
    const systemBus = process.env["DBUS_SYSTEM_BUS_ADDRESS"];
    const serverEnv: Record<string, string> = {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      HOME: profileDir,
      XDG_RUNTIME_DIR: socketDir,
      XDG_CONFIG_HOME: configHome,
      XDG_DATA_HOME: dataHome,
      AI_CHAN_NO_VIRTUAL_INPUT: "1",
      ...(systemBus ? { DBUS_SYSTEM_BUS_ADDRESS: systemBus } : {}),
    };

    /** Everything started here, in start order; stopped in reverse. */
    const servers: ChildProcess[] = [];
    let appProc: ChildProcess | null = null;
    let displayNumber: number | null = null;
    let atSpiBusAddress: string | undefined;
    let stopping: Promise<void> | null = null;
    // First of all, so that even a crash half-way through starting leaves nothing behind.
    let watchdog: ChildProcess;
    try {
      watchdog = await startWorkspaceWatchdog(socketDir, profileDir);
    } catch (err) {
      await rm(socketDir, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }

    const cleanup = (): Promise<void> => {
      stopping ??= (async () => {
        await terminateProcessGroup(appProc);
        for (const proc of [...servers].reverse()) {
          await terminateProcessGroup(proc);
        }
        // Whatever the display server or the session bus started on their own.
        await endProcessesByEnvEntry(marker);
        if (displayNumber !== null) await removeStaleXDisplayFiles(displayNumber);
        await unmountPortalDocIfPresent(socketDir);
        await rm(socketDir, { recursive: true, force: true }).catch(() => undefined);
        await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
        // Last: up to here the watchdog would still finish the job if this process died.
        dismissWatchdog(watchdog);
      })();
      return stopping;
    };

    try {
      await mkdir(configHome, { recursive: true, mode: 0o700 });
      await mkdir(dataHome, { recursive: true, mode: 0o700 });
      const xauthorityPath = join(socketDir, "Xauthority");
      const startXServer = async (
        program: "Xvfb" | "Xwayland",
        args: readonly string[],
        env: Record<string, string>,
      ): Promise<number> => {
        await writeFile(xauthorityPath, buildXauthorityFile(randomBytes(16)), {
          mode: 0o600,
          flag: "wx",
        });
        // `-displayfd`: the server picks a free display number and reports it once it accepts
        // clients. `-auth` without `-ac`: only holders of the cookie get in.
        const proc = spawn(
          program,
          [...args, "-displayfd", "3", "-auth", xauthorityPath, "-nolisten", "tcp", "-noreset"],
          { env, stdio: ["ignore", "ignore", "ignore", "pipe"], detached: true },
        );
        servers.push(proc);
        nameToWatchdog(watchdog, proc);
        proc.unref();
        const report = proc.stdio[3] as Readable;
        try {
          const number = await readDisplayNumber(report, proc, 10_000);
          if (!DISPLAY_RE.test(`:${number}`)) throw new Error("Invalid X display.");
          displayNumber = number;
          tellWatchdog(watchdog, `display=${number}`);
          return number;
        } finally {
          report.destroy();
        }
      };

      let sessionBusAddress: string | undefined;
      let waylandDisplay: string | undefined;
      if (this.backend === "xvfb") {
        await startXServer(
          "Xvfb",
          ["-screen", "0", `${config.width}x${config.height}x24`],
          serverEnv,
        );
      } else {
        const kwinEnv: Record<string, string> = { ...serverEnv, QT_QPA_PLATFORM: "wayland" };
        // Start isolated D-Bus session bus if dbus-daemon is available so we never touch host D-Bus.
        if (await binaryExists("dbus-daemon")) {
          sessionBusAddress = await new Promise<string>((resolveBus, rejectBus) => {
            const proc = spawn(
              "dbus-daemon",
              ["--session", "--nofork", "--nopidfile", "--print-address=1"],
              { env: kwinEnv, stdio: ["ignore", "pipe", "ignore"], detached: true },
            );
            servers.push(proc);
            nameToWatchdog(watchdog, proc);
            proc.unref();
            let buf = "";
            const timer = setTimeout(() => rejectBus(new Error("Timed out starting isolated dbus-daemon.")), 4000);
            proc.stdout.on("data", (chunk: Buffer) => {
              buf += chunk.toString("utf8");
              const line = buf.split("\n")[0]?.trim();
              if (line) {
                clearTimeout(timer);
                resolveBus(line);
              }
            });
            proc.once("error", (err) => {
              clearTimeout(timer);
              rejectBus(err);
            });
          });
          kwinEnv["DBUS_SESSION_BUS_ADDRESS"] = sessionBusAddress;
        }

        const kwinProc = spawn(
          "kwin_wayland",
          [
            "--virtual",
            "--no-lockscreen",
            "--no-global-shortcuts",
            "--no-kactivities",
            "--socket",
            waylandSocket,
            "--width",
            String(config.width),
            "--height",
            String(config.height),
          ],
          { env: kwinEnv, stdio: "ignore", detached: true },
        );
        servers.push(kwinProc);
        nameToWatchdog(watchdog, kwinProc);
        kwinProc.unref();
        await waitForFile(join(socketDir, waylandSocket), 6000, kwinProc);
        kwinEnv["WAYLAND_DISPLAY"] = waylandSocket;

        if (sessionBusAddress && (await binaryExists("dbus-update-activation-environment"))) {
          await this.execRunner(
            "dbus-update-activation-environment",
            ["WAYLAND_DISPLAY", "XDG_RUNTIME_DIR"],
            { env: kwinEnv, timeoutMs: 3000 },
          ).catch(() => undefined);
        }

        if (existsSync("/usr/lib/at-spi2-registryd")) {
          const atSpiProc = spawn("/usr/lib/at-spi2-registryd", [], {
            env: kwinEnv,
            stdio: "ignore",
            detached: true,
          });
          servers.push(atSpiProc);
          nameToWatchdog(watchdog, atSpiProc);
          atSpiProc.on("error", () => undefined);
          atSpiProc.unref();
          atSpiBusAddress = sessionBusAddress;
        }

        if (this.backend === "kwin-xwayland") {
          // One X screen shown as a single window of the nested KWin. Programs in the
          // workspace are clients of this X display, not of the nested Wayland one.
          await startXServer(
            "Xwayland",
            ["-geometry", `${config.width}x${config.height}`],
            kwinEnv,
          );
        } else {
          waylandDisplay = waylandSocket;
        }
      }

      // What a program shown in the workspace runs with. On an X backend it is told to use X
      // and is not given the nested Wayland socket: the picture and the input are the X
      // display's, so a window drawn anywhere else could be neither watched nor worked.
      const appEnv: Record<string, string> = {
        ...serverEnv,
        ...(sessionBusAddress ? { DBUS_SESSION_BUS_ADDRESS: sessionBusAddress } : {}),
        ...(displayNumber !== null
          ? {
              DISPLAY: `:${displayNumber}`,
              XAUTHORITY: xauthorityPath,
              QT_QPA_PLATFORM: "xcb",
              GDK_BACKEND: "x11",
            }
          : {
              QT_QPA_PLATFORM: "wayland",
              ...(waylandDisplay ? { WAYLAND_DISPLAY: waylandDisplay } : {}),
            }),
      };

      // A program in the workspace may resize the display it was given. Twice the size the
      // workspace was made with is read; anything beyond is refused unread.
      const maxFramePixels = Math.min(MAX_X_IMAGE_PIXELS, 2 * config.width * config.height);
      const captureFrame = async (): Promise<WorkspaceFrame> => {
        if (displayNumber !== null) {
          // In the runtime folder, which is memory-backed on most systems, and gone again at
          // once: the picture of the workspace is not left on disk.
          const rawFile = join(socketDir, `frame-${randomBytes(6).toString("hex")}.raw`);
          try {
            const { stdout } = await this.execRunner(
              "python3",
              ["-I", "-c", X_CAPTURE_PYTHON_SCRIPT, rawFile, String(maxFramePixels)],
              { env: appEnv, timeoutMs: 8000 },
            );
            let header;
            try {
              header = XImageHeaderSchema.parse(JSON.parse(stdout.trim()));
            } catch {
              throw new Error("The isolated display returned a picture that could not be read.");
            }
            if (header.width * header.height > maxFramePixels) {
              throw new Error("The isolated display returned a larger picture than it may.");
            }
            const png = await encodeXImageAsPng(header, await readFile(rawFile));
            return {
              mimeType: "image/png",
              base64: png.toString("base64"),
              width: header.width,
              height: header.height,
              capturedAt: this.now().toISOString(),
            };
          } finally {
            await rm(rawFile, { force: true }).catch(() => undefined);
          }
        }
        if (waylandDisplay && (await binaryExists("spectacle"))) {
          const outFile = join(socketDir, `spectacle-${randomBytes(6).toString("hex")}.png`);
          try {
            await this.execRunner("spectacle", ["-b", "-n", "-f", "-o", outFile], {
              env: appEnv,
              timeoutMs: 8000,
            });
            const bytes = await readFile(outFile);
            return {
              mimeType: "image/png",
              base64: bytes.toString("base64"),
              width: config.width,
              height: config.height,
              capturedAt: this.now().toISOString(),
            };
          } finally {
            await rm(outFile, { force: true }).catch(() => undefined);
          }
        }
        throw new Error(`No isolated frame capture tool available for backend "${this.backend}".`);
      };

      const sendInput = async (event: WorkspaceInputEvent): Promise<void> => {
        if (displayNumber === null) {
          throw new Error(
            `Isolated input injection requires Xwayland/Xvfb display; backend "${this.backend}" has no isolated X display.`,
          );
        }
        const script = buildIsolatedInputPythonScript(event, config.width, config.height);
        await this.execRunner("python3", ["-I", "-c", script], {
          env: appEnv,
          timeoutMs: 4000,
        });
      };

      if (config.appCommand !== undefined && displayNumber !== null) {
        const workDir = join(profileDir, "work");
        await mkdir(workDir, { recursive: true, mode: 0o700 });
        const sandboxArgs = buildWorkspaceSandboxArgs({
          workDir,
          mounts: config.mounts,
          xDisplay: { number: displayNumber, xauthorityPath },
        });
        const appCommand = config.appCommand;
        await spawnSandboxedProgram(
          [...sandboxArgs, "--", appCommand, ...(config.appArgs ?? [])],
          // bwrap itself carries the workspace's runtime folder, so stopping finds it; the
          // program inside gets only what the sandbox arguments set.
          { PATH: serverEnv["PATH"] ?? "/usr/bin:/bin", XDG_RUNTIME_DIR: socketDir },
          (proc) => {
            appProc = proc;
            nameToWatchdog(watchdog, proc);
          },
        ).catch((err: unknown) => {
          const why = (err instanceof Error ? err.message : String(err)).slice(0, 300);
          throw new WorkspaceProgramError(
            `"${appCommand.slice(0, 120)}" could not be started in the workspace: ${why}`,
          );
        });
      }

      return {
        backend: this.backend,
        ...(displayNumber !== null ? { display: `:${displayNumber}` } : {}),
        ...(waylandDisplay ? { waylandDisplay } : {}),
        ...(atSpiBusAddress ? { atSpiBusAddress } : {}),
        socketDir,
        profileDir,
        env: appEnv,
        captureFrame,
        sendInput,
        stop: cleanup,
      };
    } catch (err) {
      await cleanup();
      throw err;
    }
  }
}
