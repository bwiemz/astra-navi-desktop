/**
 * Which backend an isolated workspace gets when none is named: the first real one the host can
 * run, or a refusal that says why and what to install. Never the in-process stand-in the tests
 * use, which the app has no way to select.
 */
import { mkdir, readdir, readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { registerWorkspaceWorkflowSubsystem } from "../src/core/agentQueue.ts";
import {
  IsolatedWorkspaceManager,
  LinuxVirtualDisplayDriver,
  WorkspaceProgramError,
  type WorkspaceDriver,
  type WorkspaceDriverHandle,
} from "../src/core/isolatedWorkspace.ts";
import {
  checkWorkspaceBackend,
  createWorkspaceHostProbe,
  DEFAULT_WORKSPACE_BACKENDS,
  describeWorkspaceAvailability,
  SELECTABLE_WORKSPACE_BACKENDS,
  WorkspaceUnavailableError,
  type SelectableWorkspaceBackend,
  type WorkspaceHostProbe,
} from "../src/core/workspaceBackendSelect.ts";
import { DaemonIpcClient } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { KEEPS_POSIX_MODES } from "./helpers/posixModes.ts";
import { testDoubleDriver } from "./helpers/workspaceTestDouble.ts";

const tempDirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

/** A host with exactly these programs, whose python3 loads the X libraries or not. */
function hostWith(
  platform: NodeJS.Platform,
  programs: readonly string[],
  xLibraries = true,
): WorkspaceHostProbe & { asked: string[] } {
  const asked: string[] = [];
  return {
    platform,
    asked,
    hasProgram: async (name) => {
      asked.push(name);
      return programs.includes(name);
    },
    canLoadLibraries: async () => xLibraries,
  };
}

/** A driver that starts nothing: records that it was asked, and fails or hands back a handle. */
function recordingDriver(
  backend: SelectableWorkspaceBackend,
  started: string[],
  failWith?: string,
): WorkspaceDriver {
  return {
    backend,
    start: async (cfg) => {
      started.push(backend);
      if (failWith) throw new Error(failWith);
      const handle: WorkspaceDriverHandle = {
        backend,
        profileDir: join(cfg.runtimeDir, cfg.id),
        env: {},
        captureFrame: async () => {
          throw new Error("no picture in this test");
        },
        sendInput: async () => undefined,
        stop: async () => undefined,
      };
      return handle;
    },
  };
}

const XVFB_HOST = ["Xvfb", "python3"];
const KWIN_HOST = ["kwin_wayland", "Xwayland", "python3"];

describe("isolated workspace backend selection", () => {
  it("picks Xvfb where it is installed, KWin with Xwayland where only that is, and Xvfb first where both are", async () => {
    const xvfb = await describeWorkspaceAvailability(hostWith("linux", XVFB_HOST));
    expect(xvfb).toMatchObject({ available: true, backend: "xvfb", candidates: ["xvfb"] });

    const kwin = await describeWorkspaceAvailability(hostWith("linux", KWIN_HOST));
    expect(kwin).toMatchObject({
      available: true,
      backend: "kwin-xwayland",
      candidates: ["kwin-xwayland"],
    });
    expect(kwin.checks.find((c) => c.backend === "xvfb")).toMatchObject({
      usable: false,
      missing: ["Xvfb"],
    });

    const both = await describeWorkspaceAvailability(
      hostWith("linux", [...XVFB_HOST, ...KWIN_HOST]),
    );
    expect(both.candidates).toEqual(["xvfb", "kwin-xwayland"]);
    expect(both.message).toContain('"xvfb"');
  });

  it("does not count a display server whose picture and input cannot be driven: python3 or the X libraries missing", async () => {
    const noPython = await describeWorkspaceAvailability(hostWith("linux", ["Xvfb"]));
    expect(noPython.available).toBe(false);
    expect(noPython.checks[0]?.missing).toEqual(["python3"]);

    const noLibs = await describeWorkspaceAvailability(hostWith("linux", XVFB_HOST, false));
    expect(noLibs.available).toBe(false);
    expect(noLibs.checks[0]?.missing).toEqual(["libX11.so.6", "libXtst.so.6"]);
    expect(noLibs.message).toContain("libXtst.so.6");
  });

  it("says the workspace is not available on a Linux host with no display server, with what is missing and what to install", async () => {
    const none = await describeWorkspaceAvailability(hostWith("linux", ["bwrap", "python3"]));
    expect(none.available).toBe(false);
    expect(none.backend).toBeUndefined();
    expect(none.candidates).toEqual([]);
    expect(none.message).toMatch(/^The isolated workspace is not available on this system: /);
    expect(none.message).toContain('"xvfb" needs Xvfb');
    expect(none.message).toContain('"kwin-xwayland" needs kwin_wayland, Xwayland');
    expect(none.message).toContain("sudo apt install xvfb libxtst6 python3");
    expect(none.message).toContain("sudo pacman -S xorg-server-xvfb");
  });

  it("says so on Windows and macOS, where no backend gives a real desktop, and looks for nothing", async () => {
    for (const platform of ["win32", "darwin"] as const) {
      // Even with every program the Windows and macOS backends name, and the Linux ones.
      const host = hostWith(platform, [
        "powershell.exe",
        "sandbox-exec",
        ...XVFB_HOST,
        ...KWIN_HOST,
      ]);
      const result = await describeWorkspaceAvailability(host);
      expect(result.available).toBe(false);
      expect(result.candidates).toEqual([]);
      expect(result.message).toMatch(/^The isolated workspace is not available on this system: /);
      expect(result.message).toContain("There is nothing to install.");
      expect(host.asked).toEqual([]);
    }
    const other = await describeWorkspaceAvailability(hostWith("freebsd", XVFB_HOST));
    expect(other.available).toBe(false);
    expect(other.message).toContain("freebsd");
  });

  it("only ever defaults to a backend with a real picture and real input", () => {
    const real = new Set<string>(["xvfb", "kwin-xwayland"]);
    for (const [platform, list] of Object.entries(DEFAULT_WORKSPACE_BACKENDS)) {
      expect(platform).toBe("linux");
      for (const backend of list ?? []) expect(real.has(backend)).toBe(true);
    }
    expect(SELECTABLE_WORKSPACE_BACKENDS as readonly string[]).not.toContain("virtual");
    expect(SELECTABLE_WORKSPACE_BACKENDS as readonly string[]).not.toContain("test-double");
  });

  it("checks a named backend against the platform it belongs to", async () => {
    const onLinux = hostWith("linux", ["powershell.exe", "sandbox-exec", "bwrap"]);
    expect(await checkWorkspaceBackend("win-desktop", onLinux)).toMatchObject({ usable: false });
    expect(await checkWorkspaceBackend("macos-sandbox", onLinux)).toMatchObject({ usable: false });
    expect(await checkWorkspaceBackend("bwrap-headless", onLinux)).toMatchObject({ usable: true });
    expect(await checkWorkspaceBackend("kwin-wayland", onLinux)).toMatchObject({
      usable: false,
      missing: ["kwin_wayland", "spectacle"],
    });
  });

  // Whether a file may be run is its execute bit, which Windows does not keep (there `X_OK` asks
  // only whether it exists), and no Windows backend looks on PATH: it names Windows' own
  // programs by their full paths (`hasSystemProgram`).
  it.skipIf(!KEEPS_POSIX_MODES)(
    "finds a program on PATH only when it may be run, and never one named with a path",
    async () => {
      const dir = await makeTempDir("astra-ws-probe-");
      const { writeFile, chmod } = await import("node:fs/promises");
      await writeFile(join(dir, "runnable"), "#!/bin/sh\n", { mode: 0o755 });
      await writeFile(join(dir, "plainfile"), "not a program\n", { mode: 0o644 });
      await chmod(join(dir, "plainfile"), 0o644);
      const probe = createWorkspaceHostProbe({ platform: "linux", pathEnv: `${dir}:relative/dir` });
      expect(await probe.hasProgram("runnable")).toBe(true);
      expect(await probe.hasProgram("plainfile")).toBe(false);
      expect(await probe.hasProgram("missing")).toBe(false);
      expect(await probe.hasProgram(join(dir, "runnable"))).toBe(false);
      expect(await probe.hasProgram("../runnable")).toBe(false);
      expect(probe.platform).toBe("linux");
    },
  );
});

describe("IsolatedWorkspaceManager without a named backend", () => {
  it("starts the first real backend the host can run", async () => {
    const dir = await makeTempDir("astra-ws-select-");
    const started: string[] = [];
    const mgr = new IsolatedWorkspaceManager({
      runtimeDir: join(dir, "rt"),
      workspaceDir: dir,
      hostProbe: hostWith("linux", KWIN_HOST),
      driverFactory: (backend) => recordingDriver(backend, started),
    });
    cleanups.push(() => mgr.dispose());
    const ws = await mgr.create({ name: "auto" });
    expect(ws.backend).toBe("kwin-xwayland");
    expect(started).toEqual(["kwin-xwayland"]);
    expect(await mgr.availability()).toMatchObject({ available: true, backend: "kwin-xwayland" });
  });

  it("goes on to the next real backend when the first has its programs but does not start", async () => {
    const dir = await makeTempDir("astra-ws-fallthrough-");
    const started: string[] = [];
    const mgr = new IsolatedWorkspaceManager({
      runtimeDir: join(dir, "rt"),
      workspaceDir: dir,
      hostProbe: hostWith("linux", [...XVFB_HOST, ...KWIN_HOST]),
      driverFactory: (backend) =>
        recordingDriver(backend, started, backend === "xvfb" ? "no free display" : undefined),
    });
    cleanups.push(() => mgr.dispose());
    const ws = await mgr.create({ name: "second-choice" });
    expect(started).toEqual(["xvfb", "kwin-xwayland"]);
    expect(ws.backend).toBe("kwin-xwayland");
  });

  it("refuses, naming each failure, when every real backend fails to start, and keeps no workspace", async () => {
    const dir = await makeTempDir("astra-ws-allfail-");
    const started: string[] = [];
    const mgr = new IsolatedWorkspaceManager({
      runtimeDir: join(dir, "rt"),
      workspaceDir: dir,
      hostProbe: hostWith("linux", [...XVFB_HOST, ...KWIN_HOST]),
      driverFactory: (backend) => recordingDriver(backend, started, `${backend} broke`),
    });
    cleanups.push(() => mgr.dispose());
    const failure = await mgr.create({ name: "none" }).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(WorkspaceUnavailableError);
    const message = (failure as Error).message;
    expect(message).toMatch(/^The isolated workspace is not available on this system: /);
    expect(message).toContain('"xvfb" did not start (xvfb broke)');
    expect(message).toContain('"kwin-xwayland" did not start (kwin-xwayland broke)');
    expect(await mgr.list({ includeStopped: true })).toEqual([]);
  });

  it("does not try another backend, or blame the system, when it is the program asked for that cannot start", async () => {
    const dir = await makeTempDir("astra-ws-badprogram-");
    const started: string[] = [];
    const mgr = new IsolatedWorkspaceManager({
      runtimeDir: join(dir, "rt"),
      workspaceDir: dir,
      hostProbe: hostWith("linux", [...XVFB_HOST, ...KWIN_HOST]),
      driverFactory: (backend) => ({
        backend,
        start: async () => {
          started.push(backend);
          throw new WorkspaceProgramError("no-such-program: not found");
        },
      }),
    });
    cleanups.push(() => mgr.dispose());
    const failure = await mgr
      .create({ name: "bad-program", appCommand: "no-such-program" })
      .catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(WorkspaceProgramError);
    expect(failure).not.toBeInstanceOf(WorkspaceUnavailableError);
    expect((failure as Error).message).toBe("no-such-program: not found");
    // The second backend was not started to run the same program a second time.
    expect(started).toEqual(["xvfb"]);
    expect(await mgr.list({ includeStopped: true })).toEqual([]);
  });

  it("refuses a program it could never start before any backend is started", async () => {
    const dir = await makeTempDir("astra-ws-invalidprogram-");
    const started: string[] = [];
    const mgr = new IsolatedWorkspaceManager({
      runtimeDir: join(dir, "rt"),
      workspaceDir: dir,
      hostProbe: hostWith("linux", [...XVFB_HOST, ...KWIN_HOST]),
      driverFactory: (backend) => recordingDriver(backend, started),
    });
    cleanups.push(() => mgr.dispose());
    for (const bad of [
      { appCommand: "has\0nul" },
      { appCommand: "true", appArgs: ["fine", "has\0nul"] },
      { appArgs: ["arguments", "for", "no", "program"] },
    ]) {
      const failure = await mgr.create(bad).catch((err: unknown) => err);
      expect(failure).toBeInstanceOf(WorkspaceProgramError);
      expect((failure as Error).message).toMatch(/^Invalid app(Command|Args) /);
    }
    expect(started).toEqual([]);
  });

  it("refuses a named backend the host cannot run with what it needs, and makes no folder for it", async () => {
    const dir = await makeTempDir("astra-ws-named-");
    const runtimeDir = join(dir, "rt");
    const mgr = new IsolatedWorkspaceManager({
      runtimeDir,
      workspaceDir: dir,
      hostProbe: hostWith("linux", ["bwrap"]),
    });
    cleanups.push(() => mgr.dispose());
    await expect(mgr.create({ backend: "xvfb" })).rejects.toThrow(
      /^The isolated workspace backend "xvfb" is not available on this system: "xvfb" needs Xvfb, python3\./,
    );
    await expect(mgr.create({ backend: "kwin-xwayland" })).rejects.toThrow(
      /"kwin-xwayland" needs kwin_wayland, Xwayland, python3\./,
    );
    await expect(mgr.create({ backend: "win-desktop" })).rejects.toThrow(
      /"win-desktop" runs on win32 only; this is linux\./,
    );
    await expect(mgr.create({ backend: "macos-sandbox" })).rejects.toThrow(
      /"macos-sandbox" runs on darwin only; this is linux\./,
    );
    expect(await mgr.list({ includeStopped: true })).toEqual([]);
    expect(await readdir(runtimeDir)).toEqual([]);
  });

  it("leaves no folder behind when a backend refuses before it has started anything", async () => {
    if (process.platform !== "linux") return;
    const dir = await makeTempDir("astra-ws-preflight-");
    const runtimeDir = join(dir, "rt");
    await mkdir(runtimeDir, { recursive: true });
    // Refused wherever this runs: KWin alone has no X display to give a program, and where
    // KWin is not installed it is refused for that.
    const driver = new LinuxVirtualDisplayDriver({ backend: "kwin-wayland" });
    await expect(
      driver.start({
        id: "ws-preflight",
        name: "preflight",
        width: 640,
        height: 480,
        runtimeDir,
        mounts: [],
        appCommand: "true",
      }),
    ).rejects.toThrow(/cannot start a program for you|not installed/);
    expect(await readdir(runtimeDir)).toEqual([]);
  });

  it("refuses and starts nothing when the host has no real backend, on Linux, Windows and macOS", async () => {
    const dir = await makeTempDir("astra-ws-nothing-");
    for (const platform of ["linux", "win32", "darwin"] as const) {
      const started: string[] = [];
      const mgr = new IsolatedWorkspaceManager({
        runtimeDir: join(dir, `rt-${platform}`),
        workspaceDir: dir,
        hostProbe: hostWith(platform, ["powershell.exe", "sandbox-exec", "bwrap"]),
        driverFactory: (backend) => recordingDriver(backend, started),
      });
      cleanups.push(() => mgr.dispose());
      await expect(mgr.create({ name: "x" })).rejects.toThrow(
        /The isolated workspace is not available on this system/,
      );
      expect(started).toEqual([]);
      expect(await mgr.list({ includeStopped: true })).toEqual([]);
      expect((await mgr.availability()).available).toBe(false);
    }
  });

  it("cannot be asked for the stand-in by any name, and never selects it for any host", async () => {
    const dir = await makeTempDir("astra-ws-nostandin-");
    const everything = [
      "Xvfb",
      "python3",
      "kwin_wayland",
      "Xwayland",
      "bwrap",
      "spectacle",
      "powershell.exe",
      "sandbox-exec",
    ];
    const hosts: WorkspaceHostProbe[] = [];
    for (const platform of ["linux", "win32", "darwin", "freebsd"] as const) {
      hosts.push(hostWith(platform, []), hostWith(platform, everything));
      for (const program of everything) hosts.push(hostWith(platform, [program]));
    }
    for (const host of hosts) {
      const started: string[] = [];
      const mgr = new IsolatedWorkspaceManager({
        runtimeDir: join(dir, "rt"),
        workspaceDir: dir,
        hostProbe: host,
        driverFactory: (backend) => recordingDriver(backend, started),
      });
      let backend: string | null = null;
      let refusal = "";
      try {
        backend = (await mgr.create({ name: "any" })).backend;
      } catch (err) {
        refusal = err instanceof Error ? err.message : String(err);
      }
      if (backend === null) {
        expect(refusal).toContain("not available on this system");
        expect(started).toEqual([]);
      } else {
        expect(["xvfb", "kwin-xwayland"]).toContain(backend);
      }
      for (const name of ["virtual", "test-double", "in-process", ""]) {
        await expect(mgr.create({ name: "named", backend: name })).rejects.toThrow(
          /Unknown or unavailable isolated workspace backend/,
        );
      }
      await mgr.dispose();
    }
  });

  it("uses the stand-in only when a test hands it over as the driver", async () => {
    const dir = await makeTempDir("astra-ws-double-");
    const driver = testDoubleDriver();
    const mgr = new IsolatedWorkspaceManager({
      runtimeDir: join(dir, "rt"),
      workspaceDir: dir,
      driver,
      hostProbe: hostWith("linux", []),
    });
    cleanups.push(() => mgr.dispose());
    const ws = await mgr.create({ name: "double" });
    expect(ws.backend).toBe("test-double");
    await mgr.takeover(ws.id);
    await mgr.sendInput(ws.id, { kind: "key", key: "a", source: "user" });
    expect(driver.inputLog).toHaveLength(1);
  });

  it("keeps the stand-in out of the app's source", async () => {
    const offenders: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (/\.(ts|tsx|js|mjs|html)$/.test(entry.name)) {
          const text = await readFile(full, "utf8");
          if (
            /VirtualInProcessDriver|TestDoubleWorkspaceDriver|workspaceTestDouble|buildSolidPngBase64/.test(
              text,
            )
          ) {
            offenders.push(full);
          }
        }
      }
    };
    await walk(join(import.meta.dirname, "..", "src"));
    expect(offenders).toEqual([]);
  });

  it("needs to be told where its runtime folder is", () => {
    expect(() => new IsolatedWorkspaceManager({} as unknown as { runtimeDir: string })).toThrow(
      /runtimeDir/,
    );
    expect(() => new IsolatedWorkspaceManager({ runtimeDir: "relative/dir" })).toThrow(
      /runtimeDir/,
    );
  });
});

describe("isolated workspace through AstraDaemon", () => {
  async function startDaemon(
    register?: (daemon: AstraDaemon, dir: string) => void,
  ): Promise<{ client: DaemonIpcClient; daemon: AstraDaemon }> {
    const dir = await makeTempDir("astra-ws-daemon-");
    const sockPath = join(dir, "daemon.sock");
    const tokenPath = join(dir, "daemon.token");
    const daemon = new AstraDaemon({
      socketPath: sockPath,
      tokenFile: tokenPath,
      dataDirOverride: join(dir, "data"),
      workspaceDirOverride: dir,
      startIpcServer: true,
      skipBackgroundTimers: true,
    });
    register?.(daemon, dir);
    await daemon.start();
    cleanups.push(() => daemon.stop());
    return { client: new DaemonIpcClient({ socketPath: sockPath, tokenFile: tokenPath }), daemon };
  }

  it("refuses over RPC with the reason and what to install when the host has no display server, and makes no workspace", async () => {
    const { client } = await startDaemon((daemon, dir) => {
      registerWorkspaceWorkflowSubsystem(daemon, {
        workspaces: new IsolatedWorkspaceManager({
          runtimeDir: join(dir, "rt"),
          workspaceDir: dir,
          hostProbe: hostWith("linux", ["python3", "bwrap"]),
        }),
      });
    });
    const availability = (await client.call("workspace.availability")) as {
      available: boolean;
      message: string;
    };
    expect(availability.available).toBe(false);
    expect(availability.message).toContain("sudo apt install xvfb libxtst6 python3");

    await expect(client.call("workspace.create", { name: "no-display" })).rejects.toThrow(
      /The isolated workspace is not available on this system.*Xvfb/s,
    );
    const listed = (await client.call("workspace.list")) as { workspaces: unknown[] };
    expect(listed.workspaces).toEqual([]);
  });

  it("refuses the stand-in by name over RPC on the daemon's own manager", async () => {
    // Nothing registered by hand: this is the manager the daemon builds for itself.
    const { client, daemon } = await startDaemon();
    for (const backend of ["virtual", "test-double"]) {
      await expect(client.call("workspace.create", { name: "sneak", backend })).rejects.toThrow(
        /Unknown or unavailable isolated workspace backend/,
      );
    }
    expect(await daemon.getWorkspaceManager()?.list({ includeStopped: true })).toEqual([]);
  });

  it("answers from the real host on the daemon's own manager: a real backend, or the refusal", async () => {
    const { client } = await startDaemon();
    const availability = (await client.call("workspace.availability")) as {
      available: boolean;
      backend?: string;
      message: string;
    };
    if (availability.available) {
      expect(["xvfb", "kwin-xwayland"]).toContain(availability.backend);
    } else {
      expect(availability.message).toContain("not available on this system");
    }
  });
});
