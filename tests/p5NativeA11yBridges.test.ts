import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, statSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccessibilitySwitch } from "../src/core/accessibilitySwitch.ts";
import {
  REST_AFTER_MS,
  HandsRefusal,
  NoSuchControl,
  SeveralControls,
  type Hands,
} from "../src/core/hands.ts";
import { LinuxPlatformAdapter } from "../src/core/platform/linux.ts";
import { MacOsPlatformAdapter, parseMacOsWindowsObject } from "../src/core/platform/macos.ts";
import {
  computeFileSha256,
  encodeNativeFrame,
  NativeFrameDecoder,
  NativeFrameType,
  NativeSubstrateSupervisor,
  resolveNativeHelperBinary,
} from "../src/core/platform/nativeSubstrate.ts";

const execFileAsync = promisify(execFile);
const ROOT = resolve(import.meta.dirname, "..");
const tempDirs: string[] = [];

async function makeTempDir(prefix = "astranavi-p5-a11y-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

type RpcHandler = (
  method: string,
  params: Record<string, unknown>,
) => { ok: true; result: unknown } | { ok: false; error: string };

function createMockAnhfSupervisor(
  platform: "linux" | "darwin",
  binaryPath: string,
  rpcHandler: RpcHandler,
  recordedCalls: Array<{ method: string; params: Record<string, unknown> }>,
): NativeSubstrateSupervisor {
  return new NativeSubstrateSupervisor({
    platform,
    binaryPath,
    checkDisk: false,
    authChannel: "hello-only",
    spawnProcess: () => {
      const emitter = new EventEmitter() as EventEmitter & {
        pid: number;
        stdin: PassThrough;
        stdout: PassThrough;
        stderr: PassThrough;
        stdio: [PassThrough, PassThrough, PassThrough];
        killed: boolean;
        exitCode: number | null;
        kill: () => boolean;
      };
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      emitter.pid = 88_123;
      emitter.stdin = stdin;
      emitter.stdout = stdout;
      emitter.stderr = stderr;
      emitter.stdio = [stdin, stdout, stderr];
      emitter.killed = false;
      emitter.exitCode = null;
      emitter.kill = () => {
        if (!emitter.killed) {
          emitter.killed = true;
          emitter.exitCode = 0;
          queueMicrotask(() => emitter.emit("exit", 0, "SIGTERM"));
        }
        return true;
      };

      const decoder = new NativeFrameDecoder();
      stdin.on("data", (chunk: Buffer) => {
        for (const frame of decoder.push(chunk)) {
          if (frame.type === NativeFrameType.HELLO) {
            const req = JSON.parse(frame.payload.toString("utf8")) as { nonce?: string };
            stdout.write(
              encodeNativeFrame({
                type: NativeFrameType.HELLO,
                payload: Buffer.from(
                  JSON.stringify({
                    ok: true,
                    authenticated: true,
                    backend: `${platform}-hands-native`,
                    platform,
                    version: "1.0.0",
                    protocolVersion: 1,
                    nonceEcho: req.nonce,
                    capabilities: [
                      "hello",
                      "ping",
                      "layout",
                      "controls",
                      "press",
                      "fill",
                      "pointer",
                      "keys",
                      "scroll",
                      "rest",
                      "shutdown",
                    ],
                  }),
                  "utf8",
                ),
              }),
            );
          } else if (frame.type === NativeFrameType.JSON_RPC_REQ) {
            const req = JSON.parse(frame.payload.toString("utf8")) as {
              id: string;
              method: string;
              params?: Record<string, unknown>;
            };
            const params = req.params ?? {};
            recordedCalls.push({ method: req.method, params });
            const outcome = rpcHandler(req.method, params);
            stdout.write(
              encodeNativeFrame({
                type: NativeFrameType.JSON_RPC_RES,
                payload: Buffer.from(
                  JSON.stringify(
                    outcome.ok
                      ? { id: req.id, ok: true, result: outcome.result }
                      : { id: req.id, ok: false, error: outcome.error },
                  ),
                  "utf8",
                ),
              }),
            );
          }
        }
      });

      return emitter as never;
    },
  });
}

describe("Phase 5 P5-3b: Native Rust Linux AT-SPI2 D-Bus helper & Wayland polish", () => {
  it("enforces offline zero-dependency Cargo.toml, fail-closed AT-SPI2 ordering, wtype modifiers, and Hyprland/Sway probes", () => {
    const cargoToml = readFileSync(join(ROOT, "hands", "linux-hands-native", "Cargo.toml"), "utf8");
    expect(cargoToml).toMatch(/\[dependencies\]\s*\n\s*\[profile\.release\]/);

    const atspiRs = readFileSync(
      join(ROOT, "hands", "linux-hands-native", "src", "atspi.rs"),
      "utf8",
    );
    const mainRs = readFileSync(
      join(ROOT, "hands", "linux-hands-native", "src", "main.rs"),
      "utf8",
    );
    const subRs = readFileSync(
      join(ROOT, "hands", "linux-hands-native", "src", "substrate.rs"),
      "utf8",
    );

    // AT-SPI2 D-Bus discovery, bounded DFS limits, actions & editable text
    expect(atspiRs).toContain("org.a11y.Bus");
    expect(atspiRs).toContain("GetAddress");
    expect(atspiRs).toContain("AT_SPI_BUS_ADDRESS");
    expect(atspiRs).toContain("MAX_DEPTH: usize = 16");
    expect(atspiRs).toContain("MAX_ELEMENTS: usize = 200");
    expect(atspiRs).toContain("MAX_VISITED: usize = 2000");
    expect(atspiRs).toContain("ROLE_PASSWORD_TEXT");
    expect(atspiRs).toContain("STATE_PROTECTED");
    expect(atspiRs).toContain("org.a11y.atspi.Action");
    expect(atspiRs).toContain("DoAction");
    expect(atspiRs).toContain("org.a11y.atspi.EditableText");
    expect(atspiRs).toContain("SetTextContents");

    // Fail-closed ordering inside walk_window: GetRole + GetState + is_password_or_protected
    // MUST occur strictly BEFORE atspi_get_label / atspi_get_text!
    const walkStart = atspiRs.indexOf("fn walk_window(");
    const getRoleIdx = atspiRs.indexOf("atspi_get_role(conn, &bus, &path)", walkStart);
    const getStateIdx = atspiRs.indexOf("atspi_get_state(conn, &bus, &path)", walkStart);
    const pwGuardIdx = atspiRs.indexOf("is_password_or_protected(role, &states)", walkStart);
    const getLabelIdx = atspiRs.indexOf("atspi_get_label(conn, &bus, &path)", walkStart);
    const getTextIdx = atspiRs.indexOf("atspi_get_text(conn, &bus, &path", walkStart);
    expect(walkStart).toBeGreaterThan(-1);
    expect(getRoleIdx).toBeGreaterThan(walkStart);
    expect(getStateIdx).toBeGreaterThan(getRoleIdx);
    expect(pwGuardIdx).toBeGreaterThan(getStateIdx);
    expect(pwGuardIdx).toBeLessThan(getLabelIdx);
    expect(getLabelIdx).toBeLessThan(getTextIdx);

    // wtype modifier combos preserved (-M / -k / -m)
    expect(mainRs).toContain("build_wtype_args");
    expect(mainRs).toContain('"-M"');
    expect(mainRs).toContain('"-k"');
    expect(mainRs).toContain('"-m"');
    expect(mainRs).toContain('\\"controlsImplemented\\":true');

    // Hyprland & Sway active-window fallbacks + ANHF controls/press/fill dispatch
    expect(subRs).toContain("parse_hyprctl_activewindow_json");
    expect(subRs).toContain("parse_hyprctl_cursorpos");
    expect(subRs).toContain("parse_sway_focused_window_json");
    expect(subRs).toContain("HYPRLAND_INSTANCE_SIGNATURE");
    expect(subRs).toContain("SWAYSOCK");
    expect(subRs).toContain('"controls" =>');
    expect(subRs).toContain('"press" =>');
    expect(subRs).toContain('"fill" =>');
  });

  it("smoke-tests compiled Rust linux-hands binary (< 3 MB, ANHF controls/capabilities) when present on Linux", async () => {
    const linuxBin = resolveNativeHelperBinary("linux", ROOT);
    if (process.platform !== "linux" || !linuxBin || !existsSync(linuxBin)) {
      return;
    }

    const sizeBytes = statSync(linuxBin).size;
    expect(sizeBytes).toBeLessThan(3 * 1024 * 1024);

    const ping = await execFileAsync(linuxBin, ["ping"], { encoding: "utf8" });
    expect(ping.stdout.trim()).toBe("pong");

    const expectedSha256 = await computeFileSha256(linuxBin);
    const sup = new NativeSubstrateSupervisor({
      platform: "linux",
      binaryPath: linuxBin,
      expectedSha256,
      allowedRoots: [ROOT],
    });
    try {
      const hello = await sup.start();
      expect(hello.authenticated).toBe(true);
      expect(hello.capabilities).toContain("controls");
      expect(hello.capabilities).toContain("press");
      expect(hello.capabilities).toContain("fill");

      const caps = await sup.capabilities();
      expect(caps["controlsImplemented"]).toBe(true);
    } finally {
      sup.dispose();
    }
  });
});

describe("Phase 5 P5-3b: LinuxPlatformAdapter native-first AT-SPI2 routing & Python fallback", () => {
  it("routes controls/press/fill through native linux-hands first, propagates security refusals fail-closed, and falls back to Python on unavailability", async () => {
    const nativeCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    let simulateUnavailable = false;
    let simulateRefusal = false;

    const sup = createMockAnhfSupervisor(
      "linux",
      "/opt/astra/hands/linux-hands",
      (method, params) => {
        if (simulateUnavailable) {
          return { ok: false, error: "ATSPI_UNAVAILABLE: bus disconnected" };
        }
        if (method === "controls") {
          return {
            ok: true,
            result: {
              window: "Editor",
              controls: [
                {
                  n: 1,
                  kind: "button",
                  name: "Save",
                  rect: { x: 10, y: 20, width: 80, height: 30 },
                },
                {
                  n: 2,
                  kind: "password field",
                  name: "[REDACTED]",
                  value: null,
                },
                {
                  n: 3,
                  kind: "field",
                  name: "Document Title",
                  value: "draft.md",
                  focused: true,
                },
              ],
              more: 0,
              text: ["Ready"],
              frame: { x: 0, y: 0 },
            },
          };
        }
        if (method === "press") {
          if (simulateRefusal) {
            return { ok: false, error: "Refused to press password or protected control." };
          }
          if (params["name"] === "Missing") {
            return { ok: false, error: "NOMATCH" };
          }
          if (params["name"] === "Dup") {
            return {
              ok: false,
              error: `SEVERAL ${JSON.stringify([{ n: 1, kind: "button", name: "Dup" }])}`,
            };
          }
          return {
            ok: true,
            result: { kind: "button", name: String(params["name"] ?? ""), on: false },
          };
        }
        if (method === "fill") {
          if (simulateRefusal) {
            return { ok: false, error: "Refused to fill password or protected control." };
          }
          return {
            ok: true,
            result: { field: String(params["name"] ?? ""), now: String(params["text"] ?? "") },
          };
        }
        return { ok: true, result: { rested: true } };
      },
      nativeCalls,
    );

    const pythonFallback = {
      hasAntiCheatGuard: () => false,
      setAntiCheatGuard: () => undefined,
      controls: vi.fn(async () => ({
        window: "Editor (Python)",
        controls: [{ n: 1, kind: "button", name: "PySave" }],
        more: 0,
        text: [],
      })),
      press: vi.fn(async () => ({ kind: "button", name: "PySave" })),
      fill: vi.fn(async (_t: unknown, _c: unknown, text: string) => ({
        field: "PyField",
        now: text,
      })),
      rest: vi.fn(async () => undefined),
      dispose: vi.fn(async () => undefined),
    } as unknown as Hands;

    const adapter = new LinuxPlatformAdapter({
      scriptDir: "/tmp/s",
      hands: pythonFallback,
      nativeSubstrate: sup,
      // No Wayland variables: this test is about the native result, not rect conversion.
      env: {},
    });

    try {
      expect(adapter.activeA11yBackend()).toBe("native");

      // 1) Native-first controls/press/fill with ZERO Python calls
      const list = await adapter.accessibilityTree.controls({ pid: 4242, title: "Editor" });
      expect(list.window).toBe("Editor");
      expect(list.frame).toEqual({ x: 0, y: 0 });
      expect(list.controls).toHaveLength(3);
      expect(list.controls[1]).toEqual({ n: 2, kind: "password field", name: "[REDACTED]" });
      expect(list.controls[2]).toMatchObject({
        name: "Document Title",
        value: "draft.md",
        focused: true,
      });

      const pressed = await adapter.accessibilityTree.press(
        { pid: 4242, title: "Editor" },
        { name: "Save" },
      );
      expect(pressed).toEqual({ kind: "button", name: "Save", on: false });

      const filled = await adapter.accessibilityTree.fill(
        { pid: 4242, title: "Editor" },
        { name: "Document Title" },
        "final.md",
      );
      expect(filled).toEqual({ field: "Document Title", now: "final.md" });
      expect(pythonFallback.controls).not.toHaveBeenCalled();
      expect(pythonFallback.press).not.toHaveBeenCalled();
      expect(pythonFallback.fill).not.toHaveBeenCalled();

      // 2) Security & semantic refusals propagate fail-closed WITHOUT falling back to Python!
      simulateRefusal = true;
      await expect(
        adapter.accessibilityTree.press({ pid: 4242, title: "Editor" }, { which: 2 }),
      ).rejects.toBeInstanceOf(HandsRefusal);
      await expect(
        adapter.accessibilityTree.fill({ pid: 4242, title: "Editor" }, { which: 2 }, "secret"),
      ).rejects.toBeInstanceOf(HandsRefusal);
      simulateRefusal = false;

      await expect(
        adapter.accessibilityTree.press({ pid: 4242, title: "Editor" }, { name: "Missing" }),
      ).rejects.toBeInstanceOf(NoSuchControl);
      await expect(
        adapter.accessibilityTree.press({ pid: 4242, title: "Editor" }, { name: "Dup" }),
      ).rejects.toBeInstanceOf(SeveralControls);
      expect(pythonFallback.press).not.toHaveBeenCalled();
      expect(pythonFallback.fill).not.toHaveBeenCalled();

      // 3) Transport / ATSPI_UNAVAILABLE cleanly falls back to Python AT-SPI2
      simulateUnavailable = true;
      const pyList = await adapter.accessibilityTree.controls({ pid: 4242, title: "Editor" });
      expect(pyList.window).toBe("Editor (Python)");
      const pyPress = await adapter.accessibilityTree.press(
        { pid: 4242, title: "Editor" },
        { name: "PySave" },
      );
      expect(pyPress.name).toBe("PySave");
      const pyFill = await adapter.accessibilityTree.fill(
        { pid: 4242, title: "Editor" },
        { name: "PyField" },
        "fallback text",
      );
      expect(pyFill).toEqual({ field: "PyField", now: "fallback text" });
      expect(pythonFallback.controls).toHaveBeenCalledTimes(1);
      expect(pythonFallback.press).toHaveBeenCalledTimes(1);
      expect(pythonFallback.fill).toHaveBeenCalledTimes(1);
      expect(nativeCalls.map((c) => c.method)).toContain("controls");
      expect(nativeCalls.map((c) => c.method)).toContain("press");
      expect(nativeCalls.map((c) => c.method)).toContain("fill");
    } finally {
      adapter.dispose();
      sup.dispose();
    }
  });
});

describe("Wayland: LinuxPlatformAdapter puts native and Python-fallback control rects in screen space", () => {
  const kcalc = {
    id: "w1",
    title: "Editor",
    app: "kcalc",
    active: true,
    minimized: false,
    pid: 4242,
    fullScreen: false,
    dialog: false,
    x: 480,
    y: 196,
    width: 640,
    height: 508,
    clientX: 480,
    clientY: 224,
  };
  const save = {
    n: 1,
    kind: "button",
    name: "Save",
    rect: { x: 10, y: 20, width: 80, height: 30 },
  };

  it("leaves positions out for GTK 4 on the native path, without asking for the layout", async () => {
    const sup = createMockAnhfSupervisor(
      "linux",
      "/opt/astra/hands/linux-hands",
      (method) =>
        method === "controls"
          ? {
              ok: true,
              result: {
                window: "Editor",
                controls: [save],
                more: 0,
                text: [],
                frame: { x: 0, y: 0 },
                toolkit: { name: "GTK", version: "4.24.2" },
              },
            }
          : { ok: true, result: {} },
      [],
    );
    const getDesktopLayout = vi.fn(async () => ({ windows: [kcalc], width: 1920, height: 1080 }));
    const adapter = new LinuxPlatformAdapter({
      scriptDir: "/tmp/s",
      nativeSubstrate: sup,
      env: { WAYLAND_DISPLAY: "wayland-0" },
      getDesktopLayout,
    });
    try {
      const out = await adapter.accessibilityTree.controls({ pid: 4242, title: "Editor" });
      expect(out.toolkit).toEqual({ name: "GTK", version: "4.24.2" });
      expect(out.controls).toHaveLength(1);
      expect("rect" in (out.controls[0] ?? {})).toBe(false);
      expect(getDesktopLayout).not.toHaveBeenCalled();
    } finally {
      adapter.dispose();
      sup.dispose();
    }
  });

  it("leaves positions out for GTK 4 through the Python fallback too", async () => {
    const python = {
      hasAntiCheatGuard: () => false,
      setAntiCheatGuard: () => undefined,
      controls: vi.fn(async () => ({
        window: "Editor",
        controls: [{ ...save }],
        more: 0,
        text: [],
        frame: { x: 0, y: 0 },
        toolkit: { name: "GTK", version: "4.24.2" },
      })),
      dispose: vi.fn(async () => undefined),
    } as unknown as Hands;
    const getDesktopLayout = vi.fn(async () => ({ windows: [kcalc], width: 1920, height: 1080 }));
    const adapter = new LinuxPlatformAdapter({
      scriptDir: "/tmp/s",
      hands: python,
      nativeHandsBinaryPath: null,
      env: { WAYLAND_DISPLAY: "wayland-0" },
      getDesktopLayout,
    });
    try {
      const out = await adapter.accessibilityTree.controls({ pid: 4242, title: "Editor" });
      expect("rect" in (out.controls[0] ?? {})).toBe(false);
      expect(getDesktopLayout).not.toHaveBeenCalled();
    } finally {
      adapter.dispose();
    }
  });

  it("leaves an XWayland native list alone without asking for the layout, and still converts Qt", async () => {
    let frame = { x: 480, y: 224 };
    let toolkit = { name: "Qt", version: "6.12.1" };
    const sup = createMockAnhfSupervisor(
      "linux",
      "/opt/astra/hands/linux-hands",
      (method) =>
        method === "controls"
          ? {
              ok: true,
              result: { window: "Editor", controls: [save], more: 0, text: [], frame, toolkit },
            }
          : { ok: true, result: {} },
      [],
    );
    const getDesktopLayout = vi.fn(async () => ({ windows: [kcalc], width: 1920, height: 1080 }));
    const adapter = new LinuxPlatformAdapter({
      scriptDir: "/tmp/s",
      nativeSubstrate: sup,
      env: { WAYLAND_DISPLAY: "wayland-0" },
      getDesktopLayout,
    });
    try {
      const target = { pid: 4242, title: "Editor" };
      const xway = await adapter.accessibilityTree.controls(target);
      expect(xway.controls[0]?.rect).toEqual(save.rect);
      expect(getDesktopLayout).not.toHaveBeenCalled();
      frame = { x: 0, y: 0 };
      toolkit = { name: "Qt", version: "6.12.1" };
      const qt = await adapter.accessibilityTree.controls(target);
      expect(qt.controls[0]?.rect).toEqual({ x: 490, y: 244, width: 80, height: 30 });
    } finally {
      adapter.dispose();
      sup.dispose();
    }
  });

  it.each([
    ["GTK 3", { name: "GTK", version: "3.24.43" }],
    ["no toolkit", undefined],
    ["Gecko", { name: "Gecko", version: "130" }],
  ])("leaves a %s list alone without asking for the layout", async (_label, toolkit) => {
    const python = {
      hasAntiCheatGuard: () => false,
      setAntiCheatGuard: () => undefined,
      controls: vi.fn(async () => ({
        window: "Editor",
        controls: [{ ...save }],
        more: 0,
        text: [],
        frame: { x: 0, y: 0 },
        ...(toolkit ? { toolkit } : {}),
      })),
      dispose: vi.fn(async () => undefined),
    } as unknown as Hands;
    const getDesktopLayout = vi.fn(async () => ({ windows: [kcalc], width: 1920, height: 1080 }));
    const adapter = new LinuxPlatformAdapter({
      scriptDir: "/tmp/s",
      hands: python,
      nativeHandsBinaryPath: null,
      env: { WAYLAND_DISPLAY: "wayland-0" },
      getDesktopLayout,
    });
    try {
      const out = await adapter.accessibilityTree.controls({ pid: 4242, title: "Editor" });
      expect(out.controls[0]?.rect).toEqual(save.rect);
      expect(getDesktopLayout).not.toHaveBeenCalled();
    } finally {
      adapter.dispose();
    }
  });

  it("converts the native result, and the Python fallback result exactly once", async () => {
    let unavailable = false;
    const sup = createMockAnhfSupervisor(
      "linux",
      "/opt/astra/hands/linux-hands",
      (method) =>
        unavailable
          ? { ok: false, error: "ATSPI_UNAVAILABLE: bus disconnected" }
          : method === "controls"
            ? {
                ok: true,
                result: {
                  window: "Editor",
                  controls: [save],
                  more: 0,
                  text: [],
                  frame: { x: 0, y: 0 },
                  toolkit: { name: "Qt", version: "6.12.1" },
                },
              }
            : { ok: true, result: {} },
      [],
    );
    const python = {
      hasAntiCheatGuard: () => false,
      setAntiCheatGuard: () => undefined,
      controls: vi.fn(async () => ({
        window: "Editor",
        controls: [{ ...save }],
        more: 0,
        text: [],
        frame: { x: 0, y: 0 },
        toolkit: { name: "Qt", version: "6.12.1" },
      })),
      dispose: vi.fn(async () => undefined),
    } as unknown as Hands;
    const adapter = new LinuxPlatformAdapter({
      scriptDir: "/tmp/s",
      hands: python,
      nativeSubstrate: sup,
      env: { WAYLAND_DISPLAY: "wayland-0" },
      getDesktopLayout: async () => ({ windows: [kcalc], width: 1920, height: 1080 }),
    });
    try {
      const expected = { x: 490, y: 244, width: 80, height: 30 };
      const viaNative = await adapter.accessibilityTree.controls({ pid: 4242, title: "Editor" });
      expect(viaNative.controls[0]?.rect).toEqual(expected);
      unavailable = true;
      const viaPython = await adapter.accessibilityTree.controls({ pid: 4242, title: "Editor" });
      expect(python.controls).toHaveBeenCalledTimes(1);
      expect(viaPython.controls[0]?.rect).toEqual(expected);
    } finally {
      adapter.dispose();
      sup.dispose();
    }
  });
});

describe("Phase 5 P5-3b: MacOsPlatformAdapter persistent darwin-hands ANHF routing vs JXA fallback", () => {
  it("routes layout/controls/press/fill/pointer/keys/scroll through persistent darwin-hands with ZERO osascript spawns and fail-closed AXSecureTextField refusal", async () => {
    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    let refuseSecure = false;

    const sup = createMockAnhfSupervisor(
      "darwin",
      "/opt/astra/hands/darwin-hands",
      (method, params) => {
        if (method === "layout") {
          return {
            ok: true,
            result: {
              width: 2560,
              height: 1440,
              titleRedacted: true,
              windows: [
                {
                  id: "42:101",
                  app: "1Password",
                  title: "[REDACTED]",
                  pid: 42,
                  bounds: { x: 100, y: 100, width: 800, height: 600 },
                  focused: true,
                },
                {
                  id: "77:202",
                  app: "Xcode",
                  title: "MacAccessibility.swift",
                  pid: 77,
                  bounds: { x: 0, y: 24, width: 1600, height: 1000 },
                  focused: false,
                },
              ],
            },
          };
        }
        if (method === "controls") {
          return {
            ok: true,
            result: {
              window: "Xcode",
              more: 0,
              text: [],
              controls: [
                // Defense-in-depth check: even if a leaked secure field arrived, macos.ts MUST drop it!
                {
                  n: 1,
                  kind: "textfield",
                  axRole: "AXTextField",
                  axSubrole: "AXSecureTextField",
                  name: "Vault Pass",
                  value: "NEVER-EXPOSE",
                },
                {
                  n: 2,
                  kind: "button",
                  axRole: "AXButton",
                  name: "Build",
                  rect: { x: 12, y: 40, width: 70, height: 28 },
                },
                {
                  n: 3,
                  kind: "textfield",
                  axRole: "AXTextField",
                  name: "Filter",
                  value: "swift",
                  focused: true,
                },
              ],
            },
          };
        }
        if (method === "press") {
          if (refuseSecure) {
            return { ok: false, error: "Refused AXSecureTextField control." };
          }
          return {
            ok: true,
            result: { kind: "button", name: String(params["name"] ?? ""), on: true },
          };
        }
        if (method === "fill") {
          if (refuseSecure) {
            return { ok: false, error: "Refused AXSecureTextField control." };
          }
          return {
            ok: true,
            result: { field: String(params["name"] ?? ""), now: String(params["text"] ?? "") },
          };
        }
        if (method === "pointer" || method === "keys" || method === "scroll") {
          return { ok: true, result: { ok: true } };
        }
        return { ok: true, result: {} };
      },
      rpcCalls,
    );

    const osascriptSpy = vi.fn(async () => ({ stdout: "{}", stderr: "" }));
    const adapter = new MacOsPlatformAdapter({
      runCommand: osascriptSpy,
      nativeSubstrate: sup,
    });

    try {
      expect(adapter.activeAutomationBackend()).toBe("native");

      // 1) layout via ANHF (supports bounds object + focused -> active)
      const layout = await adapter.windowManager.layout();
      expect(layout.width).toBe(2560);
      expect(layout.height).toBe(1440);
      expect(layout.windows).toHaveLength(2);
      expect(layout.windows[0]).toMatchObject({
        id: "42:101",
        app: "1Password",
        title: "[REDACTED]",
        active: true,
        x: 100,
        y: 100,
        width: 800,
        height: 600,
      });
      expect(layout.windows[1]?.active).toBe(false);

      // Also verify parseMacOsWindowsObject directly
      const parsedObj = parseMacOsWindowsObject({
        width: 1920,
        height: 1080,
        windows: [
          {
            id: "10:1",
            app: "Notes",
            title: "Todo",
            pid: 10,
            bounds: { x: 5, y: 10, width: 500, height: 400 },
            focused: true,
          },
        ],
      });
      expect(parsedObj.windows[0]).toMatchObject({
        x: 5,
        y: 10,
        width: 500,
        height: 400,
        active: true,
      });

      // 2) controls via ANHF (defense-in-depth drops AXSecureTextField!)
      const ctrlList = await adapter.accessibilityTree.controls({ pid: 77, title: "Xcode" });
      expect(ctrlList.controls).toHaveLength(2);
      expect(ctrlList.controls.map((c) => c.name)).toEqual(["Build", "Filter"]);
      expect(JSON.stringify(ctrlList)).not.toContain("NEVER-EXPOSE");

      // 3) press & fill via ANHF
      expect(
        await adapter.accessibilityTree.press({ pid: 77, title: "Xcode" }, { name: "Build" }),
      ).toEqual({ kind: "button", name: "Build", on: true });
      expect(
        await adapter.accessibilityTree.fill(
          { pid: 77, title: "Xcode" },
          { name: "Filter" },
          "MacAccessibility",
        ),
      ).toEqual({ field: "Filter", now: "MacAccessibility" });

      // 4) pointer, keys, scroll via ANHF
      await adapter.inputInjector.pointer(0.5, 0.25, { button: "left", clicks: 2 });
      await adapter.inputInjector.keys(["cmd", "shift", "k"], 2);
      await adapter.inputInjector.scroll(-4);

      // ZERO osascript spawns across all 7 operations!
      expect(osascriptSpy).not.toHaveBeenCalled();
      expect(rpcCalls.map((c) => c.method)).toEqual([
        "layout",
        "controls",
        "press",
        "fill",
        "pointer",
        "keys",
        "scroll",
      ]);

      // 5) Control-char injection rejected BEFORE RPC or osascript
      await expect(adapter.inputInjector.keys(['a\ndo shell script "id"'])).rejects.toThrow();

      // 6) AXSecureTextField refusal from darwin-hands throws fail-closed WITHOUT JXA fallback!
      refuseSecure = true;
      await expect(
        adapter.accessibilityTree.press({ pid: 77, title: "Xcode" }, { name: "Vault Pass" }),
      ).rejects.toThrow(/AXSecureTextField/i);
      await expect(
        adapter.accessibilityTree.fill({ pid: 77, title: "Xcode" }, { name: "Vault Pass" }, "pw"),
      ).rejects.toThrow(/AXSecureTextField/i);
      expect(osascriptSpy).not.toHaveBeenCalled();
    } finally {
      adapter.dispose();
      sup.dispose();
    }
  });

  it("falls back cleanly to JXA osascript when darwin-hands is absent or degraded", async () => {
    const dir = await makeTempDir();
    const brokenBin = join(dir, "broken-darwin-hands");
    await writeFile(brokenBin, "#!/bin/sh\nexit 1\n");
    await chmod(brokenBin, 0o755);

    const commands: string[] = [];
    const adapter = new MacOsPlatformAdapter({
      darwinHandsBinaryPath: null,
      runCommand: async (cmd, args) => {
        commands.push(cmd);
        const argStr = args.join(" ");
        if (argStr.includes("CGEventCreateScrollWheelEvent")) {
          return { stdout: "", stderr: "" };
        }
        if (argStr.includes("finder.desktop.window.bounds")) {
          return {
            stdout: JSON.stringify({
              width: 1728,
              height: 1117,
              windows: [
                {
                  id: "99:Safari",
                  app: "Safari",
                  title: "Docs",
                  pid: 99,
                  active: true,
                  x: 0,
                  y: 25,
                  width: 1200,
                  height: 800,
                },
              ],
            }),
            stderr: "",
          };
        }
        return { stdout: '{"ok":true}', stderr: "" };
      },
    });

    expect(adapter.activeAutomationBackend()).toBe("jxa");
    const layout = await adapter.windowManager.layout();
    expect(layout.windows).toHaveLength(1);
    expect(layout.windows[0]?.app).toBe("Safari");
    await adapter.inputInjector.keys(["cmd", "v"], 1);
    await adapter.inputInjector.scroll(3);
    expect(commands).toEqual(["osascript", "osascript", "osascript"]);
    adapter.dispose();
  });
});

describe("Phase 5 P5-3b: Swift 6 / macOS 15 SDK contract & AXSecureTextField fail-closed audit", () => {
  const macA11yPath = join(
    ROOT,
    "hands",
    "darwin-hands-native",
    "Sources",
    "DarwinHandsCore",
    "MacAccessibility.swift",
  );
  const serverPath = join(
    ROOT,
    "hands",
    "darwin-hands-native",
    "Sources",
    "DarwinHandsCore",
    "Server.swift",
  );
  const mainPath = join(
    ROOT,
    "hands",
    "darwin-hands-native",
    "Sources",
    "DarwinHands",
    "main.swift",
  );
  const swiftTestsPath = join(
    ROOT,
    "hands",
    "darwin-hands-native",
    "Tests",
    "DarwinHandsTests",
    "DarwinHandsTests.swift",
  );

  it("verifies MacAccessibility.swift strict Swift 6 Sendable safety, exact macOS 15 C/AX signatures, and fail-closed AXSecureTextField ordering", () => {
    const swift = readFileSync(macA11yPath, "utf8");

    // Platform guards & frameworks
    expect(swift).toContain("#if os(macOS)");
    expect(swift).toContain("import ApplicationServices");
    expect(swift).toContain("import CoreGraphics");

    // Strict Sendable payload contracts
    for (const typeDecl of [
      "public struct AxControlRect: Codable, Sendable, Equatable",
      "public struct AxControlEntry: Codable, Sendable, Equatable",
      "public struct AxControlsListPayload: Codable, Sendable, Equatable",
      "public struct AxPressResult: Codable, Sendable, Equatable",
      "public struct AxFillResult: Codable, Sendable, Equatable",
      "public struct MacLayoutWindow: Codable, Sendable, Equatable",
      "public struct MacLayoutPayload: Codable, Sendable, Equatable",
      "public struct MacInputResult: Codable, Sendable, Equatable",
      "public struct MacKeyStrokeSpec: Sendable, Equatable",
    ]) {
      expect(swift).toContain(typeDecl);
    }

    // Bounded DFS limits
    expect(swift).toContain("maxDepth: Int = 16");
    expect(swift).toContain("maxElements: Int = 200");
    expect(swift).toContain("maxVisited: Int = 2000");

    // Exact macOS CoreGraphics + ApplicationServices APIs
    expect(swift).toContain("CGWindowListCopyWindowInfo(");
    expect(swift).toContain("CGGetActiveDisplayList(");
    expect(swift).toContain("CGDisplayBounds(");
    expect(swift).toContain("AXUIElementCopyAttributeValue(");
    expect(swift).toContain(
      "AXUIElementPerformAction(resolved.element, kAXPressAction as CFString)",
    );
    expect(swift).toContain("AXUIElementIsAttributeSettable(");
    expect(swift).toContain("var settable: DarwinBoolean = false");
    expect(swift).toContain("AXUIElementSetAttributeValue(");
    expect(swift).toContain("kAXValueAttribute as CFString");
    expect(swift).toContain("scrollWheelEvent2Source: nil");
    expect(swift).toContain("keyboardSetUnicodeString(");

    // Zero Swift 6 bridging mistakes (no raw `text as CFTypeRef` or `rawArray[i] as CFTypeRef` on `[Any]`)
    expect(swift).not.toContain("text as CFTypeRef");
    expect(swift).not.toContain("rawArray[i] as CFTypeRef");
    expect(swift).not.toContain("kCFBooleanTrue");

    // FAIL-CLOSED ORDERING 1: traverseNodes checks isSecureAxRole BEFORE reader.title/description/value
    const traverseStart = swift.indexOf("public static func traverseNodes");
    const traverseSecureIdx = swift.indexOf(
      "isSecureAxRole(role: role, subrole: subrole)",
      traverseStart,
    );
    const traverseTitleIdx = swift.indexOf("reader.title(current.node)", traverseStart);
    const traverseDescIdx = swift.indexOf("reader.description(current.node)", traverseStart);
    const traverseValueIdx = swift.indexOf("reader.value(current.node)", traverseStart);
    expect(traverseStart).toBeGreaterThan(-1);
    expect(traverseSecureIdx).toBeGreaterThan(traverseStart);
    expect(traverseSecureIdx).toBeLessThan(traverseTitleIdx);
    expect(traverseSecureIdx).toBeLessThan(traverseDescIdx);
    expect(traverseSecureIdx).toBeLessThan(traverseValueIdx);

    // FAIL-CLOSED ORDERING 2: pressControl checks isSecureAxRole BEFORE AXUIElementPerformAction
    const pressStart = swift.indexOf("public static func pressControl");
    const pressSecureIdx = swift.indexOf(
      "isSecureAxRole(role: liveRole, subrole: liveSubrole)",
      pressStart,
    );
    const pressActionIdx = swift.indexOf("AXUIElementPerformAction(", pressStart);
    expect(pressSecureIdx).toBeGreaterThan(pressStart);
    expect(pressSecureIdx).toBeLessThan(pressActionIdx);

    // FAIL-CLOSED ORDERING 3: fillControl checks isSecureAxRole BEFORE AXUIElementSetAttributeValue
    const fillStart = swift.indexOf("public static func fillControl");
    const fillSecureIdx = swift.indexOf(
      "isSecureAxRole(role: liveRole, subrole: liveSubrole)",
      fillStart,
    );
    const fillSetIdx = swift.indexOf("AXUIElementSetAttributeValue(", fillStart);
    expect(fillSecureIdx).toBeGreaterThan(fillStart);
    expect(fillSecureIdx).toBeLessThan(fillSetIdx);
  });

  it("verifies Server.swift, main.swift, and DarwinHandsTests.swift wire all new RPCs while preserving DYLD_* exit-78 and d7c411e unescaped JSON", () => {
    const server = readFileSync(serverPath, "utf8");
    const main = readFileSync(mainPath, "utf8");
    const swiftTests = readFileSync(swiftTestsPath, "utf8");

    expect(server).toContain("withoutEscapingSlashes");
    for (const rpc of ["layout", "controls", "press", "fill", "pointer", "keys", "scroll"]) {
      expect(server).toContain(`"${rpc}"`);
    }
    expect(server).toContain("MacAccessibility.queryLayout()");
    expect(server).toContain("MacAccessibility.queryControls(");
    expect(server).toContain("MacAccessibility.pressControl(");
    expect(server).toContain("MacAccessibility.fillControl(");
    expect(server).toContain("MacAccessibility.injectPointer(");
    expect(server).toContain("MacAccessibility.injectKeys(");
    expect(server).toContain("MacAccessibility.injectScroll(");
    expect(server).toContain("MacProbes.queryMediaState(");
    expect(server).toContain("MacProbes.audioCaptureInfo()");
    expect(server).toContain("MacProbes.processTapStatus()");

    // DYLD_* exit-78 guard remains strictly first before ping/version/layout/capture-audio/serve
    const dyldIdx = main.indexOf("detectDangerousDyldEnv()");
    expect(dyldIdx).toBeGreaterThan(-1);
    expect(main).toContain("exit(78)");
    expect(main.indexOf('case "ping":')).toBeGreaterThan(dyldIdx);
    expect(main.indexOf('case "layout":')).toBeGreaterThan(dyldIdx);
    expect(main.indexOf('case "capture-audio":')).toBeGreaterThan(dyldIdx);
    expect(main.indexOf('case "serve":')).toBeGreaterThan(dyldIdx);

    // Swift XCTest coverage
    expect(swiftTests).toContain(
      "testMacAccessibilityPasswordRedactionNeverReadsTitleDescriptionOrValue",
    );
    expect(swiftTests).toContain("testMacAccessibilityBoundedDfsLimitsDepthAndElements");
    expect(swiftTests).toContain(
      "testMacAccessibilityLayoutPrivacyRedactionAndKeyPointerValidation",
    );
    expect(swiftTests).toContain("testServerAccessibilityAndInputRpcsDispatchAndUnescapedJson");
  });
});

describe("LinuxPlatformAdapter holds the accessibility switch for the native helper", () => {
  const made: { adapter: LinuxPlatformAdapter; sup: NativeSubstrateSupervisor }[] = [];
  afterEach(() => {
    for (const { adapter, sup } of made.splice(0)) {
      adapter.dispose();
      sup.dispose();
    }
  });
  function nativeAdapter(
    withOwner: boolean,
    late = false,
  ): {
    adapter: LinuxPlatformAdapter;
    log: string[];
    hold: ReturnType<typeof vi.fn>;
    release: ReturnType<typeof vi.fn>;
    settle: (() => void)[];
  } {
    const log: string[] = [];
    const release = vi.fn(() => {
      log.push("release");
    });
    const settle: (() => void)[] = [];
    const hold = vi.fn((holder: string) => {
      log.push(`hold ${holder}`);
      if (!late) return Promise.resolve(release);
      return new Promise<() => void>((resolve) => settle.push(() => resolve(release)));
    });
    const sup = createMockAnhfSupervisor(
      "linux",
      "/opt/astra/hands/linux-hands",
      (method) => {
        log.push(`native ${method}`);
        if (method === "controls") {
          return { ok: true, result: { window: "Editor", controls: [], more: 0, text: [] } };
        }
        if (method === "press") return { ok: true, result: { kind: "button", name: "Save" } };
        if (method === "fill") return { ok: true, result: { field: "Name", now: "x" } };
        return { ok: true, result: { rested: true } };
      },
      [],
    );
    const adapter = new LinuxPlatformAdapter({
      scriptDir: "/tmp/s",
      hands: {
        hasAntiCheatGuard: () => false,
        setAntiCheatGuard: () => undefined,
        rest: vi.fn(async () => undefined),
        dispose: vi.fn(async () => undefined),
      } as unknown as Hands,
      nativeSubstrate: sup,
      env: {},
      ...(withOwner ? { accessibilitySwitch: { hold } as unknown as AccessibilitySwitch } : {}),
    });
    made.push({ adapter, sup });
    return { adapter, log, hold, release, settle };
  }
  const TARGET = { pid: 4242, title: "Editor" };

  it("takes the hold before the native controls call, and press and fill reuse that one hold", async () => {
    const { adapter, log, hold } = nativeAdapter(true);
    try {
      await adapter.accessibilityTree.controls(TARGET);
      await adapter.accessibilityTree.press(TARGET, { name: "Save" });
      await adapter.accessibilityTree.fill(TARGET, { name: "Name" }, "x");
      expect(log.slice(0, 2)).toEqual(["hold adapter-native", "native controls"]);
      expect(hold).toHaveBeenCalledTimes(1);
    } finally {
      adapter.dispose();
    }
  });

  it("rest() releases the hold once, and dispose() releases a hold that is still held", async () => {
    const { adapter, hold, release } = nativeAdapter(true);
    await adapter.accessibilityTree.controls(TARGET);
    await adapter.rest();
    await adapter.rest();
    expect(release).toHaveBeenCalledTimes(1);
    await adapter.accessibilityTree.controls(TARGET);
    expect(hold).toHaveBeenCalledTimes(2);
    adapter.dispose();
    await new Promise((resolve) => setImmediate(resolve));
    expect(release).toHaveBeenCalledTimes(2);
  });

  it("takes no hold without an owner", async () => {
    const { adapter, log } = nativeAdapter(false);
    try {
      await adapter.accessibilityTree.controls(TARGET);
      expect(log).toEqual(["native controls"]);
    } finally {
      adapter.dispose();
    }
  });

  it("goes on to the native call when the hold fails", async () => {
    const { adapter, log, hold } = nativeAdapter(true);
    hold.mockRejectedValueOnce(new Error("bus gone"));
    try {
      await adapter.accessibilityTree.controls(TARGET);
      expect(log).toContain("native controls");
      await adapter.accessibilityTree.controls(TARGET);
      expect(hold).toHaveBeenCalledTimes(2);
    } finally {
      adapter.dispose();
    }
  });

  it("overlapping calls share one hold, released once at rest()", async () => {
    const { adapter, hold, release, settle } = nativeAdapter(true, true);
    const calls = [
      adapter.accessibilityTree.controls(TARGET),
      adapter.accessibilityTree.press(TARGET, { name: "Save" }),
    ];
    await new Promise((resolve) => setImmediate(resolve));
    settle[0]?.();
    await Promise.all(calls);
    expect(hold).toHaveBeenCalledTimes(1);
    await adapter.rest();
    await new Promise((resolve) => setImmediate(resolve));
    expect(release).toHaveBeenCalledTimes(1);
    adapter.dispose();
  });

  it("a hold still pending at rest() is released once it resolves, and the next call holds afresh", async () => {
    const { adapter, hold, release, settle } = nativeAdapter(true, true);
    const first = adapter.accessibilityTree.controls(TARGET);
    await new Promise((resolve) => setImmediate(resolve));
    await adapter.rest();
    settle[0]?.();
    await first;
    await new Promise((resolve) => setImmediate(resolve));
    expect(release).toHaveBeenCalledTimes(1);
    const second = adapter.accessibilityTree.controls(TARGET);
    await new Promise((resolve) => setImmediate(resolve));
    expect(hold).toHaveBeenCalledTimes(2);
    settle[1]?.();
    await second;
    adapter.dispose();
    await new Promise((resolve) => setImmediate(resolve));
    expect(release).toHaveBeenCalledTimes(2);
  });

  it("a hold still pending at dispose() is released once, and a later call takes none", async () => {
    const { adapter, hold, release, settle } = nativeAdapter(true, true);
    const first = adapter.accessibilityTree.controls(TARGET);
    await new Promise((resolve) => setImmediate(resolve));
    adapter.dispose();
    settle[0]?.();
    await first.catch(() => undefined);
    await new Promise((resolve) => setImmediate(resolve));
    expect(release).toHaveBeenCalledTimes(1);
    await adapter.accessibilityTree.controls(TARGET).catch(() => undefined);
    expect(hold).toHaveBeenCalledTimes(1);
  });

  it("lets go of the switch and rests the native helper after the idle time, and dispose() clears that timer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { adapter, log, release } = nativeAdapter(true);
      await adapter.accessibilityTree.controls(TARGET);
      expect(release).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(REST_AFTER_MS);
      expect(release).toHaveBeenCalledTimes(1);
      expect(log).toContain("native rest");

      await adapter.accessibilityTree.controls(TARGET); // a fresh hold, a fresh timer
      adapter.dispose();
      const restsBefore = log.filter((entry) => entry === "native rest").length;
      await vi.advanceTimersByTimeAsync(REST_AFTER_MS * 2);
      expect(log.filter((entry) => entry === "native rest").length).toBe(restsBefore);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
