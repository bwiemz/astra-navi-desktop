import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildIsolatedInputPythonScript,
  IsolatedWorkspaceManager,
  LinuxVirtualDisplayDriver,
  MacOsWorkspaceDriver,
  mapBrowserKeyToX11Keysym,
  validateContainerPath,
  WindowsWorkspaceDriver,
  type WorkspaceDriver,
} from "../src/core/isolatedWorkspace.ts";
import { requireBwrap } from "./helpers/bwrap.ts";
import { testDoubleDriver } from "./helpers/workspaceTestDouble.ts";
import { testLimit } from "./helpers/testLimit.ts";

const tempDirs: string[] = [];
const managers: IsolatedWorkspaceManager[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (managers.length > 0) {
    const mgr = managers.pop();
    if (mgr) await mgr.dispose();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("F3.2 Isolated Virtual Workspace", () => {
  it("enforces state transitions (running_isolated -> user_watching -> user_takeover -> handed_back -> stopped)", async () => {
    const dir = await makeTempDir("astra-f32-states-");
    // The states are the manager's; the display behind them is the tests' stand-in.
    const mgr = new IsolatedWorkspaceManager({
      runtimeDir: dir,
      workspaceDir: dir,
      driver: testDoubleDriver(),
    });
    managers.push(mgr);

    const ws = await mgr.create({ name: "isolated-agent-1" });
    expect(ws.state).toBe("running_isolated");
    expect(ws.control).toBe("agent_control");
    expect(ws.status).toBe("ready");
    expect(ws.env["AI_CHAN_NO_VIRTUAL_INPUT"]).toBe("1");

    const watched = await mgr.watch(ws.id);
    expect(watched.state).toBe("user_watching");
    expect(watched.control).toBe("agent_control");

    const taken = await mgr.takeover(ws.id);
    expect(taken.state).toBe("user_takeover");
    expect(taken.control).toBe("user_control");

    // Double takeover rejected
    await expect(mgr.takeover(ws.id)).rejects.toThrow(/already in user_takeover/i);
    // Agent input rejected while user owns control
    await expect(
      mgr.sendInput(ws.id, { kind: "pointer_click", x: 10, y: 10, source: "agent" }),
    ).rejects.toThrow(/user_control/i);
    // User input allowed during takeover
    await expect(
      mgr.sendInput(ws.id, { kind: "pointer_click", x: 10, y: 10, source: "user" }),
    ).resolves.toBeUndefined();

    const handed = await mgr.handback(ws.id);
    expect(handed.state).toBe("handed_back");
    expect(handed.control).toBe("agent_control");

    // Handback when not in user_takeover rejected
    await expect(mgr.handback(ws.id)).rejects.toThrow(/cannot handback/i);
    // User input rejected when back in agent_control
    await expect(
      mgr.sendInput(ws.id, { kind: "key", key: "Return", source: "user" }),
    ).rejects.toThrow(/takeover/i);

    const frame = await mgr.captureFrame(ws.id);
    expect(frame.mimeType).toBe("image/png");
    const pngBytes = Buffer.from(frame.base64, "base64");
    expect(pngBytes.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );

    const stopped = await mgr.stop(ws.id);
    expect(stopped.state).toBe("stopped");
    expect(stopped.control).toBe("none");
    expect((await mgr.list()).some((item) => item.id === ws.id)).toBe(false);
    await expect(mgr.takeover(ws.id)).rejects.toThrow(/stopped/i);
  });

  it("enforces host-path isolation (blocks ~/.ssh, .env, dataDir) and fails closed on unknown backend", async () => {
    const dir = await makeTempDir("astra-f32-isolation-");
    const home = join(dir, "home");
    const dataDir = join(dir, "data");
    const sshDir = join(home, ".ssh");
    await mkdir(sshDir, { recursive: true, mode: 0o700 });
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await writeFile(join(sshDir, "id_ed25519"), "SECRET", { mode: 0o600 });

    const mgr = new IsolatedWorkspaceManager({
      runtimeDir: join(dir, "runtime"),
      workspaceDir: dir,
      dataDir,
      homeDir: home,
    });
    managers.push(mgr);

    await expect(mgr.create({ name: "ssh-leak", mounts: [sshDir] })).rejects.toThrow(/private|sensitive/i);
    await expect(mgr.create({ name: "data-leak", mounts: [dataDir] })).rejects.toThrow(/private|sensitive/i);
    await expect(
      mgr.create({ name: "bad-backend", backend: "nonexistent-compositor-v99" }),
    ).rejects.toThrow(/Unknown or unavailable/i);
  });

  it("supports Windows and macOS virtual workspace drivers behind injectable runners", async () => {
    const dir = await makeTempDir("astra-f32-crossplat-");
    const winCalls: { program: string; args: readonly string[] }[] = [];
    const winDriver = new WindowsWorkspaceDriver({
      backend: "win-desktop",
      env: { SystemRoot: "C:\\Windows" },
      execRunner: async (program, args) => {
        winCalls.push({ program, args });
        return { stdout: "ready", stderr: "" };
      },
    });
    const winHandle = await winDriver.start({
      id: "win-1",
      name: "Win Desktop",
      width: 1280,
      height: 720,
      runtimeDir: dir,
      mounts: [],
    });
    expect(winHandle.env["AI_CHAN_NO_VIRTUAL_INPUT"]).toBe("1");
    expect(winCalls[0]?.program).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(winCalls[0]?.args).toContain("-EncodedCommand");
    // It keeps no desktop open: no made-up picture, and input is refused, not swallowed.
    expect(winHandle.display).toBeUndefined();
    await expect(winHandle.captureFrame()).rejects.toThrow(/no display of its own/);
    await expect(winHandle.sendInput({ kind: "key", key: "a" })).rejects.toThrow(
      /no display of its own/,
    );
    await winHandle.stop();

    const wsbDriver = new WindowsWorkspaceDriver({
      backend: "win-sandbox",
      execRunner: async () => ({ stdout: "", stderr: "" }),
    });
    const wsbHandle = await wsbDriver.start({
      id: "wsb-1",
      name: "Win Sandbox",
      width: 1280,
      height: 720,
      runtimeDir: dir,
      mounts: [{ hostPath: dir, containerPath: "/work", readOnly: true }],
    });
    expect(wsbHandle.env["AI_CHAN_WSB_XML"]).toContain("<Networking>Disable</Networking>");
    await expect(wsbHandle.captureFrame()).rejects.toThrow(/no display of its own/);
    await expect(wsbHandle.sendInput({ kind: "key", key: "a" })).rejects.toThrow(
      /no display of its own/,
    );
    await wsbHandle.stop();

    const macCalls: string[] = [];
    const macDriver = new MacOsWorkspaceDriver({
      execRunner: async (program) => {
        macCalls.push(program);
        return { stdout: "", stderr: "" };
      },
    });
    const macHandle = await macDriver.start({
      id: "mac-1",
      name: "macOS Seatbelt",
      width: 1280,
      height: 720,
      runtimeDir: dir,
    });
    expect(macCalls).toEqual(["sandbox-exec"]);
    expect(macHandle.env["AI_CHAN_NO_VIRTUAL_INPUT"]).toBe("1");
    expect(macHandle.display).toBeUndefined();
    await expect(macHandle.captureFrame()).rejects.toThrow(/no display of its own/);
    await expect(macHandle.sendInput({ kind: "key", key: "a" })).rejects.toThrow(
      /no display of its own/,
    );
    await macHandle.stop();
  });

  const hasLiveKwin =
    process.platform === "linux" &&
    existsSync("/usr/bin/kwin_wayland") &&
    existsSync("/usr/bin/Xwayland") &&
    existsSync("/usr/bin/python3");

  it.skipIf(!hasLiveKwin)(
    "[LIVE LINUX] provisions real kwin_wayland --virtual + Xwayland workspace, captures PNG frame, and cleans up socket dir",
    async () => {
      const dir = await makeTempDir("astra-f32-live-kwin-");
      const mgr = new IsolatedWorkspaceManager({
        runtimeDir: dir,
        workspaceDir: dir,
      });
      managers.push(mgr);

      const ws = await mgr.create({
        name: "live-kwin-xwayland",
        backend: "kwin-xwayland",
        width: 800,
        height: 600,
      });
      expect(ws.display).toMatch(/^:\d+$/);
      // The workspace is the X display. The nested Wayland socket under it is not offered:
      // a window drawn there would be in neither the picture nor reach of the input.
      expect(ws.waylandDisplay).toBeUndefined();
      expect(ws.env["WAYLAND_DISPLAY"]).toBeUndefined();
      expect(ws.env["DISPLAY"]).toBe(ws.display);
      expect(ws.socketDir).toBeDefined();
      if (ws.socketDir) {
        expect(Buffer.byteLength(join(ws.socketDir, "wl-00000000"), "utf8")).toBeLessThan(100);
        const st = await stat(ws.socketDir);
        expect(st.mode & 0o777).toBe(0o700);
        // Only holders of the cookie get onto the display.
        expect(ws.env["XAUTHORITY"]).toBe(join(ws.socketDir, "Xauthority"));
        expect((await stat(join(ws.socketDir, "Xauthority"))).mode & 0o777).toBe(0o600);
      }
      expect(ws.env["AI_CHAN_NO_VIRTUAL_INPUT"]).toBe("1");
      // The system bus the caller was given (in tests, one that is not there): what runs in the
      // workspace never reaches the user's real Bluetooth or logind from a test.
      expect(ws.env["DBUS_SYSTEM_BUS_ADDRESS"]).toMatch(/astra-navi-vitest-no-bus/);

      await mgr.watch(ws.id);
      const frame = await mgr.captureFrame(ws.id);
      expect(frame.mimeType).toBe("image/png");
      const pngBytes = Buffer.from(frame.base64, "base64");
      expect(pngBytes.length).toBeGreaterThan(64);
      expect(pngBytes.subarray(0, 8)).toEqual(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      );

      await mgr.takeover(ws.id);
      await mgr.handback(ws.id);
      const socketDir = ws.socketDir ?? "";
      expect(socketDir.length).toBeGreaterThan(0);
      await mgr.stop(ws.id);

      expect(existsSync(socketDir)).toBe(false);
    },
    testLimit(20_000),
  );

  it("rejects non-array mounts, broad paths (~, /, ~/.config, /etc), symlinks, and unsafe containerPaths", async () => {
    const dir = await makeTempDir("astra-f32-mount-sec-");
    const home = join(dir, "home");
    const safeSub = join(dir, "project-data");
    const sshTarget = join(home, ".ssh");
    const linkDirect = join(dir, "link-direct");
    const linkParent = join(dir, "link-parent");
    await mkdir(join(home, ".config"), { recursive: true, mode: 0o700 });
    await mkdir(sshTarget, { recursive: true, mode: 0o700 });
    await mkdir(safeSub, { recursive: true, mode: 0o700 });
    await symlink(safeSub, linkDirect);
    await symlink(dir, linkParent);

    const mgr = new IsolatedWorkspaceManager({
      runtimeDir: join(dir, "runtime"),
      workspaceDir: dir,
      homeDir: home,
    });
    managers.push(mgr);

    // Non-array mounts rejected
    await expect(
      mgr.create({ name: "bad-mounts", mounts: 12345 as unknown as string[] }),
    ).rejects.toThrow(/expected an array/i);

    // Broad paths rejected
    for (const broad of ["~", "/", "~/.config", "/etc"]) {
      await expect(mgr.create({ name: "broad", mounts: [broad] })).rejects.toThrow(
        /private\/sensitive\/broad/i,
      );
    }

    // Direct symlink (with & without trailing slash) & intermediate symlink component rejected
    await expect(mgr.create({ name: "sym-direct", mounts: [linkDirect] })).rejects.toThrow(
      /Refused symlink mount/i,
    );
    await expect(mgr.create({ name: "sym-trailing-slash", mounts: [`${linkDirect}/`] })).rejects.toThrow(
      /Refused symlink mount/i,
    );
    await expect(
      mgr.create({ name: "sym-parent", mounts: [join(linkParent, "project-data")] }),
    ).rejects.toThrow(/symlink/i);

    // Container path validation
    expect(validateContainerPath("/mounts/data")).toBe("/mounts/data");
    expect(validateContainerPath("/work/repo")).toBe("/work/repo");
    for (const badCPath of ["/etc/passwd", "/proc/1", "/work/../etc", "relative"]) {
      await expect(
        mgr.create({ name: "bad-cpath", mounts: [{ hostPath: safeSub, containerPath: badCPath }] }),
      ).rejects.toThrow(/container mount path/i);
    }
  });

  it("runs real bwrap in bwrap-headless, fails closed on captureFrame/sendInput, prevents concurrent create() leaks, and maps X11 type/keys", async () => {
    const dir = await makeTempDir("astra-f32-bwrap-race-");
    const safeMount = join(dir, "mount-ok");
    await mkdir(safeMount, { recursive: true });

    // 1. Injectable execRunner bwrap-headless verification
    const bwrapCalls: { program: string; args: readonly string[] }[] = [];
    const bwrapDriver = new LinuxVirtualDisplayDriver({
      backend: "bwrap-headless",
      execRunner: async (program, args) => {
        bwrapCalls.push({ program, args });
        return { stdout: "", stderr: "" };
      },
    });
    const bwrapStart = bwrapDriver.start({
      id: "bw-1",
      name: "Bwrap",
      width: 800,
      height: 600,
      runtimeDir: join(dir, "rt1"),
      mounts: [{ hostPath: safeMount, containerPath: "/mounts/data", readOnly: true }],
      appCommand: "echo",
      appArgs: ["hello"],
    });
    if (process.platform === "linux") {
      const bwrapHandle = await bwrapStart;
      expect(bwrapCalls).toHaveLength(1);
      expect(bwrapCalls[0]?.program).toBe("bwrap");
      expect(bwrapCalls[0]?.args).toContain("--unshare-all");
      expect(bwrapCalls[0]?.args).toContain("/mounts/data");
      expect(bwrapCalls[0]?.args).toContain("echo");
      await expect(bwrapHandle.captureFrame()).rejects.toThrow(/no virtual display/i);
      await expect(bwrapHandle.sendInput({ kind: "key", key: "Enter" })).rejects.toThrow(/no virtual display/i);
      await bwrapHandle.stop();
    } else {
      // A Linux backend on any other system refuses before it runs anything.
      await expect(bwrapStart).rejects.toThrow(/requires Linux/);
      expect(bwrapCalls).toEqual([]);
    }

    // 2. Concurrent create({ id }) & dispose() race guard
    let started = 0;
    let stopped = 0;
    const slowDriver: WorkspaceDriver = {
      backend: "test-double",
      start: async (cfg) => {
        started += 1;
        await new Promise((r) => setTimeout(r, 40));
        return {
          backend: "test-double",
          profileDir: join(cfg.runtimeDir, cfg.id),
          env: { AI_CHAN_NO_VIRTUAL_INPUT: "1" },
          captureFrame: async () => ({
            mimeType: "image/png",
            base64: "",
            width: cfg.width,
            height: cfg.height,
            capturedAt: new Date().toISOString(),
          }),
          sendInput: async () => undefined,
          stop: async () => {
            stopped += 1;
          },
        };
      },
    };
    const raceMgr = new IsolatedWorkspaceManager({
      runtimeDir: join(dir, "rt-race"),
      workspaceDir: dir,
      driver: slowDriver,
    });
    const raceResults = await Promise.allSettled([
      raceMgr.create({ id: "race" }),
      raceMgr.create({ id: "race" }),
    ]);
    expect(raceResults.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(raceResults.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(started).toBe(1);
    await raceMgr.dispose();
    expect(stopped).toBe(1);

    // dispose() during an in-flight create() stops the started handle
    started = 0;
    stopped = 0;
    const disposeRaceMgr = new IsolatedWorkspaceManager({
      runtimeDir: join(dir, "rt-dispose-race"),
      workspaceDir: dir,
      driver: slowDriver,
    });
    const inflight = disposeRaceMgr.create({ id: "inflight" });
    await new Promise((r) => setTimeout(r, 10));
    await disposeRaceMgr.dispose();
    await expect(inflight).rejects.toThrow(/disposed/i);
    expect(started).toBe(1);
    expect(stopped).toBe(1);

    // 3. mapBrowserKeyToX11Keysym & buildIsolatedInputPythonScript type/keys support
    expect(mapBrowserKeyToX11Keysym("Enter")).toEqual({ keysym: "Return", shift: false });
    expect(mapBrowserKeyToX11Keysym("Backspace")).toEqual({ keysym: "BackSpace", shift: false });
    expect(mapBrowserKeyToX11Keysym("ArrowDown")).toEqual({ keysym: "Down", shift: false });
    expect(mapBrowserKeyToX11Keysym(" ")).toEqual({ keysym: "space", shift: false });

    const chordPy = buildIsolatedInputPythonScript(
      { kind: "key", keys: ["Control", "c"] },
      800,
      600,
    );
    expect(chordPy).toContain("Control_L");
    expect(chordPy).toContain("keysSpecs");

    const typePy = buildIsolatedInputPythonScript(
      { kind: "type", text: "Hi!" },
      800,
      600,
    );
    expect(typePy).toContain("typeSpecs");
    expect(typePy).toContain("exclam");
  });

  it("runs live Linux bwrap-headless workspace when rootless bwrap user namespaces are available", async ({ skip }) => {
    await requireBwrap({ skip });
    const dir = await makeTempDir("astra-f32-bwrap-live-");
    const safeMount = join(dir, "mount-ok");
    await mkdir(safeMount, { recursive: true });
    const liveMgr = new IsolatedWorkspaceManager({
      runtimeDir: join(dir, "rt-live-bw"),
      workspaceDir: dir,
    });
    managers.push(liveMgr);
    const liveBw = await liveMgr.create({
      id: "bw-live",
      backend: "bwrap-headless",
      mounts: [{ hostPath: safeMount, containerPath: "/mounts/data", readOnly: true }],
      appCommand: "true",
    });
    expect(liveBw.env["AI_CHAN_NO_VIRTUAL_INPUT"]).toBe("1");
    await expect(liveMgr.captureFrame(liveBw.id)).rejects.toThrow(/no virtual display/i);
    await liveMgr.stop(liveBw.id);
  });
});
