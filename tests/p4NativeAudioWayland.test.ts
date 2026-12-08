import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CANONICAL_APP_ID,
  checkBootstrapStatus,
  hasNativeDarwinHandsBinary,
  launcherTargetPath,
  runBootstrapTask,
} from "../src/core/bootstrap.ts";
import {
  MacOsPlatformAdapter,
  resolveMacOsAudioCapturePlan,
} from "../src/core/platform/macos.ts";
import {
  resolveWindowsAudioCapturePlan,
  WindowsPlatformAdapter,
} from "../src/core/platform/windows.ts";
import {
  dbusVariant,
  decodePortalDbusMessage,
  encodePortalDbusMessage,
  PORTAL_BUS_NAME,
  PORTAL_INTERFACES,
  PORTAL_OBJECT_PATH,
  PORTAL_REQUEST_INTERFACE,
  PORTAL_SESSION_INTERFACE,
  portalDbusMessageLength,
  predictPortalRequestPath,
  probePortalBusReachable,
  REMOTE_DESKTOP_DEVICE_TYPES,
  SCREENCAST_SOURCE_TYPES,
  XdgDesktopPortalAdapter,
  type DbusDict,
  type DbusValue,
  type PortalDbusMessage,
} from "../src/core/platform/xdgPortal.ts";
import { DBUS_INTERFACE, DBUS_PATH, DBUS_SERVICE, unixSocketOf } from "../src/core/sessionBus.ts";
import {
  computePaddedInputRegion,
  createLinuxInputRegionBackend,
  detectLinuxInputRegionBackendKind,
  extractX11WindowIdFromHandle,
  LinuxInputRegionController,
  MIN_INPUT_REGION_THROTTLE_MS,
  WaylandInputRegionBackend,
  X11_SHAPE_BOUNDING_FORBIDDEN,
  X11_SHAPE_INPUT,
  X11ShapeInputBackend,
  type InputRect,
  type X11ShapeCombineRectanglesCall,
} from "../src/main/linuxInputRegion.ts";
import {
  AUTOSTART_DESKTOP_FILENAME,
  autostartDesktopPath,
  buildAutostartDesktopEntry,
  LEGACY_AUTOSTART_DESKTOP_FILENAME,
  resetFlatpakAutostartCacheForTest,
  resolveLinuxAutostartTarget,
  setStartAtLogin,
  startsAtLogin,
} from "../src/main/loginStart.ts";
import { shouldRunPrivateBus, startPrivateBus, type PrivateBus } from "./helpers/privateBus.ts";

const ROOT = resolve(import.meta.dirname, "..");
const tempDirs: string[] = [];

async function makeTempDir(prefix = "astranavi-p4-6a-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  resetFlatpakAutostartCacheForTest();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

// ---------- Live Private D-Bus Mock Portal Server Helper ----------

interface RecordedPortalServerEvent {
  kind: "method" | "match_observed";
  iface: string;
  member: string;
  sender?: string;
  path?: string;
  body: readonly DbusValue[];
}

class MockDbusPortalServer {
  private readonly socket: Socket;
  private incoming: Buffer = Buffer.alloc(0);
  private serial = 0;
  private closed = false;
  readonly events: RecordedPortalServerEvent[] = [];
  readonly seenSenders = new Set<string>();
  readonly receivedSelectSourcesRestoreTokens: string[] = [];
  readonly receivedSelectDevicesRestoreTokens: string[] = [];
  readonly closedSessionHandles: string[] = [];
  private screenCastStartCount = 0;
  private lastGlobalShortcutsSession: string | null = null;

  private constructor(socket: Socket) {
    this.socket = socket;
  }

  static async start(address: string): Promise<MockDbusPortalServer> {
    const sockPath = unixSocketOf(address);
    if (!sockPath) throw new Error("Expected unix socket address for private D-Bus.");
    const uid = process.getuid?.();
    if (uid === undefined) throw new Error("Requires POSIX uid.");

    const socket = createConnection({ path: sockPath });
    const server = new MockDbusPortalServer(socket);

    await new Promise<void>((resolveReady, rejectReady) => {
      let line = "";
      const onData = (chunk: Buffer): void => {
        line += chunk.toString("latin1");
        const end = line.indexOf("\r\n");
        if (end === -1) return;
        socket.off("data", onData);
        if (!line.startsWith("OK ")) {
          rejectReady(new Error(`Mock portal auth failed: ${line}`));
          return;
        }
        server.incoming = Buffer.from(line.slice(end + 2), "latin1");
        socket.on("data", (data: Buffer) => server.onData(data));
        socket.write("BEGIN\r\n");
        resolveReady();
      };
      socket.on("data", onData);
      socket.once("error", rejectReady);
      socket.once("connect", () => {
        const hexUid = Buffer.from(String(uid), "ascii").toString("hex");
        socket.write(Buffer.concat([Buffer.from([0]), Buffer.from(`AUTH EXTERNAL ${hexUid}\r\n`)]));
      });
    });

    await server.sendCall(DBUS_SERVICE, DBUS_PATH, DBUS_INTERFACE, "Hello", "", []);
    await server.sendCall(DBUS_SERVICE, DBUS_PATH, DBUS_INTERFACE, "RequestName", "su", [
      PORTAL_BUS_NAME,
      0,
    ]);
    await server.sendCall(DBUS_SERVICE, DBUS_PATH, DBUS_INTERFACE, "RequestName", "su", [
      "org.freedesktop.impl.portal.desktop.gnome",
      0,
    ]);
    return server;
  }

  private readonly pendingReplies = new Map<number, () => void>();

  private nextSerial(): number {
    this.serial += 1;
    return this.serial;
  }

  private sendCall(
    destination: string,
    path: string,
    iface: string,
    member: string,
    signature: string,
    body: readonly DbusValue[],
  ): Promise<void> {
    return new Promise((resolveCall) => {
      const serial = this.nextSerial();
      this.pendingReplies.set(serial, resolveCall);
      this.socket.write(
        encodePortalDbusMessage({
          type: 1,
          serial,
          destination,
          path,
          interface: iface,
          member,
          signature,
          body,
        }),
      );
    });
  }

  emitGlobalShortcutActivated(shortcutId: string, timestamp = 123456n): void {
    if (!this.lastGlobalShortcutsSession || this.closed) return;
    this.socket.write(
      encodePortalDbusMessage({
        type: 4,
        serial: this.nextSerial(),
        path: PORTAL_OBJECT_PATH,
        interface: PORTAL_INTERFACES.GlobalShortcuts,
        member: "Activated",
        signature: "ost",
        body: [this.lastGlobalShortcutsSession, shortcutId, timestamp],
      }),
    );
  }

  private onData(chunk: Buffer): void {
    this.incoming = this.incoming.length > 0 ? Buffer.concat([this.incoming, chunk]) : chunk;
    for (;;) {
      const len = portalDbusMessageLength(this.incoming);
      if (len === null || this.incoming.length < len) return;
      const raw = this.incoming.subarray(0, len);
      this.incoming = this.incoming.subarray(len);
      const msg = decodePortalDbusMessage(raw);
      this.handleMessage(msg);
    }
  }

  private reply(msg: PortalDbusMessage, signature: string, body: readonly DbusValue[]): void {
    if (this.closed || !msg.sender) return;
    this.socket.write(
      encodePortalDbusMessage({
        type: 2,
        serial: this.nextSerial(),
        replySerial: msg.serial,
        destination: msg.sender,
        signature,
        body,
      }),
    );
  }

  private emitRequestResponse(
    sender: string,
    requestPath: string,
    responseCode: number,
    results: DbusDict,
  ): void {
    if (this.closed) return;
    this.socket.write(
      encodePortalDbusMessage({
        type: 4,
        serial: this.nextSerial(),
        destination: sender,
        path: requestPath,
        interface: PORTAL_REQUEST_INTERFACE,
        member: "Response",
        signature: "ua{sv}",
        body: [responseCode, results],
      }),
    );
  }

  private handleMessage(msg: PortalDbusMessage): void {
    if (msg.type === 2 || msg.type === 3) {
      if (msg.replySerial !== undefined) {
        const done = this.pendingReplies.get(msg.replySerial);
        if (done) {
          this.pendingReplies.delete(msg.replySerial);
          done();
        }
      }
      return;
    }
    if (msg.type !== 1 || !msg.sender) return;

    const iface = msg.interface ?? "";
    const member = msg.member ?? "";

    if (iface === "org.freedesktop.DBus.Introspectable" && member === "Introspect") {
      const xml =
        msg.destination === "org.freedesktop.impl.portal.desktop.gnome"
          ? `<node>
               <interface name="org.freedesktop.impl.portal.ScreenCast"/>
               <interface name="org.freedesktop.impl.portal.GlobalShortcuts"/>
               <interface name="org.freedesktop.impl.portal.RemoteDesktop"/>
               <interface name="org.freedesktop.impl.portal.Background"/>
             </node>`
          : `<node>
               <interface name="org.freedesktop.portal.ScreenCast"/>
               <interface name="org.freedesktop.portal.GlobalShortcuts"/>
               <interface name="org.freedesktop.portal.RemoteDesktop"/>
               <interface name="org.freedesktop.portal.Background"/>
             </node>`;
      this.reply(msg, "s", [xml]);
      return;
    }

    if (iface === "org.freedesktop.DBus.Properties" && member === "Get") {
      const targetIface = String(msg.body[0] ?? "");
      const prop = String(msg.body[1] ?? "");
      let val = 1;
      if (targetIface === PORTAL_INTERFACES.ScreenCast && prop === "version") val = 5;
      else if (targetIface === PORTAL_INTERFACES.ScreenCast && prop === "AvailableSourceTypes") val = 3;
      else if (targetIface === PORTAL_INTERFACES.ScreenCast && prop === "AvailableCursorModes") val = 7;
      else if (targetIface === PORTAL_INTERFACES.GlobalShortcuts && prop === "version") val = 1;
      else if (targetIface === PORTAL_INTERFACES.RemoteDesktop && prop === "version") val = 2;
      else if (targetIface === PORTAL_INTERFACES.RemoteDesktop && prop === "AvailableDeviceTypes") val = 3;
      else if (targetIface === PORTAL_INTERFACES.Background && prop === "version") val = 1;
      this.reply(msg, "v", [dbusVariant("u", val)]);
      return;
    }

    this.seenSenders.add(msg.sender);
    this.events.push({
      kind: "method",
      iface,
      member,
      sender: msg.sender,
      path: msg.path,
      body: msg.body,
    });

    if (iface === PORTAL_SESSION_INTERFACE && member === "Close") {
      if (msg.path) this.closedSessionHandles.push(msg.path);
      this.reply(msg, "", []);
      return;
    }

    // All portal request methods emit Response IMMEDIATELY (before reply returns!) to verify
    // the client strictly called AddMatch BEFORE issuing the portal method call!
    const sender = msg.sender;
    const senderSlug = sender.replace(/^:/, "").replace(/\./g, "_");

    if (member === "CreateSession") {
      const opts = (msg.body[0] ?? {}) as DbusDict;
      const handleToken = String(opts["handle_token"] ?? "req");
      const sessToken = String(opts["session_handle_token"] ?? "sess");
      const reqPath = predictPortalRequestPath(sender, handleToken);
      const sessHandle = `/org/freedesktop/portal/desktop/session/${senderSlug}/${sessToken}`;
      if (iface === PORTAL_INTERFACES.GlobalShortcuts) {
        this.lastGlobalShortcutsSession = sessHandle;
      }
      // Emit Response BEFORE sending method return to stress race-free pre-subscription!
      this.emitRequestResponse(sender, reqPath, 0, {
        session_handle: dbusVariant("s", sessHandle),
      });
      this.reply(msg, "o", [reqPath]);
      return;
    }

    if (iface === PORTAL_INTERFACES.ScreenCast && member === "SelectSources") {
      const opts = (msg.body[1] ?? {}) as DbusDict;
      const handleToken = String(opts["handle_token"] ?? "sel");
      const restoreTok = opts["restore_token"];
      if (typeof restoreTok === "string" && restoreTok.length > 0) {
        this.receivedSelectSourcesRestoreTokens.push(restoreTok);
      }
      const reqPath = predictPortalRequestPath(sender, handleToken);
      this.emitRequestResponse(sender, reqPath, 0, {});
      this.reply(msg, "o", [reqPath]);
      return;
    }

    if (iface === PORTAL_INTERFACES.ScreenCast && member === "Start") {
      const opts = (msg.body[2] ?? {}) as DbusDict;
      const handleToken = String(opts["handle_token"] ?? "start");
      const reqPath = predictPortalRequestPath(sender, handleToken);
      this.screenCastStartCount += 1;
      const nextToken = `sc-restore-tok-${this.screenCastStartCount}`;
      this.emitRequestResponse(sender, reqPath, 0, {
        streams: dbusVariant("a(ua{sv})", [[77, { source_type: dbusVariant("u", 1) }]]),
        restore_token: dbusVariant("s", nextToken),
      });
      this.reply(msg, "o", [reqPath]);
      return;
    }

    if (iface === PORTAL_INTERFACES.GlobalShortcuts && member === "BindShortcuts") {
      const opts = (msg.body[3] ?? {}) as DbusDict;
      const handleToken = String(opts["handle_token"] ?? "bind");
      const reqPath = predictPortalRequestPath(sender, handleToken);
      this.emitRequestResponse(sender, reqPath, 0, {});
      this.reply(msg, "o", [reqPath]);
      return;
    }

    if (iface === PORTAL_INTERFACES.RemoteDesktop && member === "SelectDevices") {
      const opts = (msg.body[1] ?? {}) as DbusDict;
      const handleToken = String(opts["handle_token"] ?? "rdsel");
      const restoreTok = opts["restore_token"];
      if (typeof restoreTok === "string" && restoreTok.length > 0) {
        this.receivedSelectDevicesRestoreTokens.push(restoreTok);
      }
      const reqPath = predictPortalRequestPath(sender, handleToken);
      this.emitRequestResponse(sender, reqPath, 0, {});
      this.reply(msg, "o", [reqPath]);
      return;
    }

    if (iface === PORTAL_INTERFACES.RemoteDesktop && member === "Start") {
      const opts = (msg.body[2] ?? {}) as DbusDict;
      const handleToken = String(opts["handle_token"] ?? "rdstart");
      const reqPath = predictPortalRequestPath(sender, handleToken);
      this.emitRequestResponse(sender, reqPath, 0, {
        devices: dbusVariant("u", 3),
        restore_token: dbusVariant("s", "rd-restore-tok-1"),
      });
      this.reply(msg, "o", [reqPath]);
      return;
    }

    if (iface === PORTAL_INTERFACES.Background && member === "RequestBackground") {
      const opts = (msg.body[1] ?? {}) as DbusDict;
      const handleToken = String(opts["handle_token"] ?? "bg");
      const autostart = opts["autostart"] === true;
      const reqPath = predictPortalRequestPath(sender, handleToken);
      this.emitRequestResponse(sender, reqPath, 0, {
        background: dbusVariant("b", true),
        autostart: dbusVariant("b", autostart),
      });
      this.reply(msg, "o", [reqPath]);
    }
  }

  close(): void {
    this.closed = true;
    this.socket.destroy();
  }
}

// ============================================================================
// 1. Windows Native WASAPI Process Loopback
// ============================================================================

describe("P4-6a Deliverable 1: Windows Native WASAPI Process Loopback (--exclude-pid / --target-pid)", () => {
  it("implements zero-unsafe NativeAOT ActivateAudioInterfaceAsync process loopback in WasapiLoopbackBridge.cs", () => {
    const bridgeCs = readFileSync(
      join(ROOT, "hands", "win-hands-native", "WasapiLoopbackBridge.cs"),
      "utf8",
    );
    const programCs = readFileSync(
      join(ROOT, "hands", "win-hands-native", "Program.cs"),
      "utf8",
    );

    // Subcommand dispatches BEFORE Console.SetOut text wrapper so stdout stays raw binary PCM
    const wasapiIdx = programCs.indexOf('args[0] == "wasapi-capture"');
    const setOutIdx = programCs.indexOf("Console.SetOut(");
    expect(wasapiIdx).toBeGreaterThan(-1);
    expect(wasapiIdx).toBeLessThan(setOutIdx);

    // Authoritative Windows Process Loopback COM/P-Invoke constants & IIDs
    expect(bridgeCs).toContain('VirtualAudioDeviceProcessLoopback = "VAD\\\\Process_Loopback"');
    expect(bridgeCs).toContain("ActivateAudioInterfaceAsync");
    expect(bridgeCs).toContain("AudioClientActivationTypeProcessLoopback = 1");
    expect(bridgeCs).toContain("ProcessLoopbackModeIncludeTargetProcessTree = 0");
    expect(bridgeCs).toContain("ProcessLoopbackModeExcludeTargetProcessTree = 1");
    expect(bridgeCs).toContain("PropVariantTypeBlob = 65");
    expect(bridgeCs.toLowerCase()).toContain("41d949ab-9862-444a-80f6-c261334da5eb"); // IActivateAudioInterfaceCompletionHandler
    expect(bridgeCs.toLowerCase()).toContain("94ea2b94-e9cc-49e0-c0ff-ee64ca8f5b90"); // IAgileObject
    expect(bridgeCs).toContain("--exclude-pid");
    expect(bridgeCs).toContain("--target-pid");
    expect(bridgeCs).toContain("s16le");
    expect(bridgeCs).toContain("f32le");

    // Strict zero-unsafe / zero-reflection / zero-shell invariants (check non-comment code lines)
    const bridgeCode = bridgeCs
      .split("\n")
      .filter((line) => !/^\s*(?:\/\/|\/\*|\*)/.test(line))
      .join("\n");
    expect(bridgeCode).not.toMatch(/\bunsafe\s*\{/);
    expect(bridgeCode).not.toMatch(
      /Type\.GetTypeFromCLSID|Activator\.CreateInstance|Marshal\.GetObjectForIUnknown|\bComImport\b|\bdynamic\s+/,
    );
    expect(bridgeCode).not.toMatch(/\b(?:cmd\.exe|powershell|pwsh)\b/i);
  });

  it("spawns native win-hands.exe wasapi-capture --exclude-pid <process.pid> in packaged Windows builds without PowerShell", async () => {
    const dir = await makeTempDir();
    const nativeDir = join(dir, "win-hands-native");
    await mkdir(nativeDir, { recursive: true });
    const fakeExe = join(nativeDir, "win-hands.exe");
    await writeFile(fakeExe, "MZ");
    const missingPs1 = join(dir, "win_hands.ps1"); // absent in packaged builds!

    const spawned: Array<{ cmd: string; args: readonly string[] }> = [];
    const adapter = new WindowsPlatformAdapter({
      scriptPath: missingPs1,
      spawnProcess: () => new EventEmitter() as never,
      spawnCaptureProcess: (cmd, args) => {
        spawned.push({ cmd, args });
        const proc = new EventEmitter() as EventEmitter & { stdout: PassThrough; kill: () => boolean };
        proc.stdout = new PassThrough();
        proc.kill = () => true;
        return proc as never;
      },
    });

    try {
      // Default loopback excludes current host PID (Astra's own TTS) — NO "not yet available" throw!
      adapter.audioLoopback.spawnCapture?.("default");
      expect(spawned).toHaveLength(1);
      expect(spawned[0]?.cmd).toBe(fakeExe);
      expect(spawned[0]?.args).toEqual([
        "wasapi-capture",
        "--exclude-pid",
        String(process.pid),
        "--rate",
        "16000",
        "--channels",
        "1",
        "--format",
        "f32le",
      ]);

      // Target-PID loopback via pid:<n> source
      adapter.audioLoopback.spawnCapture?.("pid:4242");
      expect(spawned[1]?.args).toEqual([
        "wasapi-capture",
        "--target-pid",
        "4242",
        "--rate",
        "16000",
        "--channels",
        "1",
        "--format",
        "f32le",
      ]);
    } finally {
      adapter.dispose();
    }

    // Pure planner checks: s16le + rate/channel clamping + PowerShell fallback when native exe absent
    const targetPlan = resolveWindowsAudioCapturePlan(
      "default",
      { targetPid: 8888, rate: 96_000, channels: 4, format: "s16le" },
      { scriptPath: missingPs1, nativeBinaryPath: fakeExe, powershell: null },
    );
    expect(targetPlan.backend).toBe("win-hands-native");
    expect(targetPlan.args).toEqual([
      "wasapi-capture",
      "--target-pid",
      "8888",
      "--rate",
      "48000",
      "--channels",
      "2",
      "--format",
      "s16le",
    ]);

    const presentPs1 = join(dir, "present_win_hands.ps1");
    await writeFile(presentPs1, "# fallback");
    const psFallback = resolveWindowsAudioCapturePlan(
      "default",
      {},
      {
        scriptPath: presentPs1,
        nativeBinaryPath: null,
        powershell: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      },
    );
    expect(psFallback.backend).toBe("powershell");
    expect(psFallback.args).toContain("wasapi-capture");
  });
});

// ============================================================================
// 2. macOS CoreAudio --exclude-pid, Sequoia Race Backoff & Call-Hushing
// ============================================================================

describe("P4-6a Deliverable 2: macOS CoreAudio --exclude-pid, Sequoia backoff & process-list Call-Hushing", () => {
  it("passes --exclude-pid <process.pid> and deduplicated caller excludePids from macos.ts spawnCapture", async () => {
    const dir = await makeTempDir();
    const fakeDarwinBin = join(dir, "darwin-hands");
    await writeFile(fakeDarwinBin, "#!/bin/sh\nexit 0\n");
    await chmod(fakeDarwinBin, 0o755);

    const plan = resolveMacOsAudioCapturePlan(
      "system",
      { rate: 16_000, channels: 1, excludePids: [4242, process.pid, 9001, 4242, -3, 0] },
      {
        darwinHandsBinaryPath: fakeDarwinBin,
        allowedBinaryRoots: [dir],
        env: { PATH: "/usr/bin" },
      },
    );
    expect(plan.backend).toBe("darwin-hands");
    expect(plan.excludePids).toEqual([process.pid, 4242, 9001]);
    expect(plan.args).toEqual([
      "capture-audio",
      "--rate",
      "16000",
      "--channels",
      "1",
      "--source",
      "system",
      "--exclude-pid",
      String(process.pid),
      "--exclude-pid",
      "4242",
      "--exclude-pid",
      "9001",
    ]);

    // Adapter spawnCapture forwards caller excludePids cleanly
    const spawnedArgs: string[][] = [];
    const adapter = new MacOsPlatformAdapter({
      darwinHandsBinaryPath: fakeDarwinBin,
      allowedBinaryRoots: [dir],
      env: { PATH: "/usr/bin" },
      spawnCommand: (_cmd, args) => {
        spawnedArgs.push([...args]);
        const proc = new EventEmitter() as EventEmitter & { stdout: PassThrough; kill: () => boolean };
        proc.stdout = new PassThrough();
        proc.kill = () => true;
        return proc as never;
      },
    });
    adapter.audioLoopback.spawnCapture("system", { excludePids: [7777] });
    expect(spawnedArgs[0]).toContain("--exclude-pid");
    expect(spawnedArgs[0]).toContain(String(process.pid));
    expect(spawnedArgs[0]).toContain("7777");
  });

  it("enforces Swift 6 & macOS 15 CI contracts across CoreAudioCapture, MacProbes, Server, and DarwinHandsTests", () => {
    const coreAudio = readFileSync(
      join(ROOT, "hands", "darwin-hands-native", "Sources", "DarwinHandsCore", "CoreAudioCapture.swift"),
      "utf8",
    );
    const macProbes = readFileSync(
      join(ROOT, "hands", "darwin-hands-native", "Sources", "DarwinHandsCore", "MacProbes.swift"),
      "utf8",
    );
    const server = readFileSync(
      join(ROOT, "hands", "darwin-hands-native", "Sources", "DarwinHandsCore", "Server.swift"),
      "utf8",
    );
    const swiftTests = readFileSync(
      join(ROOT, "hands", "darwin-hands-native", "Tests", "DarwinHandsTests", "DarwinHandsTests.swift"),
      "utf8",
    );

    // --exclude-pid & multi-PID CoreAudio translation
    expect(coreAudio).toContain('case "--exclude-pid":');
    expect(coreAudio).toContain("kAudioHardwarePropertyTranslatePIDToProcessObject");
    expect(coreAudio).toContain("effectiveExcludedPids(selfPid:");
    expect(coreAudio).toContain("TapFormatRetryHelper");
    expect(coreAudio).toContain("defaultMaxAttempts: Int = 5");
    expect(coreAudio).toContain("minBackoffMs: UInt32 = 20");
    expect(coreAudio).toContain("maxBackoffMs: UInt32 = 200");
    expect(coreAudio).toContain("OSStatus(truncatingIfNeeded: kAudioHardwareBadObjectError)");

    // Process-list Call-Hushing under @available(macOS 14.2, *)
    expect(macProbes).toContain("kAudioHardwarePropertyProcessObjectList");
    expect(macProbes).toContain("kAudioProcessPropertyPID");
    expect(macProbes).toContain("kAudioProcessPropertyIsRunningInput");
    expect(macProbes).toContain("kAudioProcessPropertyIsRunningOutput");
    expect(macProbes).toContain("kAudioProcessPropertyBundleID");
    expect(macProbes).toContain("public static func queryMediaState(excludePids: Set<Int> = [])");
    expect(macProbes).toContain("buildMediaStateFromProcesses(");
    expect(macProbes).not.toContain("trimmedBundle!");

    // Server RPC passes excludePids safely without NSNumber boolean-to-1 coercion
    expect(server).toContain("MacProbes.queryMediaState(excludePids: excludePids)");
    expect(server).toContain("parseExcludePids(from: params)");

    // Swift unit tests present
    expect(swiftTests).toContain("testExcludePidParsingDedupAndEffectiveList");
    expect(swiftTests).toContain("testSequoiaTapFormatRetryBackoffScheduleAndBehavior");
    expect(swiftTests).toContain("testProcessListCallHushingExclusionFiltering");
  });
});

// ============================================================================
// 3. Persistent Linux D-Bus Portals (Wire Codec + Live Private dbus-daemon)
// ============================================================================

describe("P4-6a Deliverable 3: Persistent Linux D-Bus Portals & Background::RequestBackground", () => {
  it("encodes and decodes portal D-Bus container messages (a{sv}, as, a(sa{sv}), a(ua{sv}), signals)", () => {
    const encoded = encodePortalDbusMessage({
      type: 4,
      serial: 7,
      path: "/org/freedesktop/portal/desktop/request/1_42/tok_1",
      interface: PORTAL_REQUEST_INTERFACE,
      member: "Response",
      signature: "ua{sv}",
      body: [
        0,
        {
          session_handle: dbusVariant("s", "/org/freedesktop/portal/desktop/session/1_42/s1"),
          restore_token: dbusVariant("s", "restore-xyz"),
          background: dbusVariant("b", true),
          streams: dbusVariant("a(ua{sv})", [[99, { source_type: dbusVariant("u", 1) }]]),
          commandline: dbusVariant("as", ["astra-navi-desktop", "--minimized"]),
        },
      ],
    });

    const decoded = decodePortalDbusMessage(encoded);
    expect(decoded.type).toBe(4);
    expect(decoded.interface).toBe(PORTAL_REQUEST_INTERFACE);
    expect(decoded.member).toBe("Response");
    expect(decoded.body[0]).toBe(0);
    const results = decoded.body[1] as DbusDict;
    expect(results["session_handle"]).toBe("/org/freedesktop/portal/desktop/session/1_42/s1");
    expect(results["restore_token"]).toBe("restore-xyz");
    expect(results["background"]).toBe(true);
    expect(results["commandline"]).toEqual(["astra-navi-desktop", "--minimized"]);
    expect(results["streams"]).toEqual([[99, { source_type: 1 }]]);
  });

  const runLiveDbus = shouldRunPrivateBus() ? it : it.skip;

  runLiveDbus(
    "runs persistent ScreenCast, GlobalShortcuts, RemoteDesktop, restore_token handoff, and Background::RequestBackground over a live dbus-daemon",
    async () => {
      let bus: PrivateBus | null = null;
      let mockPortal: MockDbusPortalServer | null = null;
      let adapter: XdgDesktopPortalAdapter | null = null;
      try {
        bus = await startPrivateBus();
        mockPortal = await MockDbusPortalServer.start(bus.address);

        const env: NodeJS.ProcessEnv = {
          DBUS_SESSION_BUS_ADDRESS: bus.address,
          XDG_CURRENT_DESKTOP: "GNOME",
          XDG_SESSION_TYPE: "wayland",
        };

        // Verify openSessionBus() reachability helper
        const reach = await probePortalBusReachable(env);
        expect(reach.reachable).toBe(true);
        expect(reach.uniqueName).toMatch(/^:/);

        const busctlNotAllowed = vi.fn(async () => {
          throw new Error("busctl must NOT be called when persistent D-Bus session is available!");
        });

        adapter = new XdgDesktopPortalAdapter({
          env,
          runner: busctlNotAllowed,
          exists: () => false,
        });

        // 1) Probe over persistent D-Bus (zero busctl calls!)
        const caps = await adapter.probe();
        expect(caps.portalDaemonAvailable).toBe(true);
        expect(caps.screenCast).toMatchObject({ available: true, version: 5, supportsPersistMode: true });
        expect(caps.globalShortcuts).toMatchObject({ available: true, version: 1 });
        expect(caps.remoteDesktop).toMatchObject({ available: true, version: 2, supportsPersistMode: true });
        expect(caps.background).toMatchObject({ available: true, version: 1 });
        expect(adapter.isPersistentBusConnected()).toBe(true);
        const persistentName = adapter.persistentBusUniqueName();
        expect(persistentName).toMatch(/^:/);

        // 2) ScreenCast CreateSession -> SelectSources -> Start (receives immediate Response because AddMatch ran BEFORE call!)
        const sc1 = await adapter.createScreenCastSession({
          sourceTypes: SCREENCAST_SOURCE_TYPES.MONITOR,
          persistMode: 2,
        });
        expect(sc1.ok).toBe(true);
        if (!sc1.ok) throw new Error(sc1.reason);
        const sc1Handle = sc1.data.sessionHandle;
        expect(sc1Handle).toMatch(/^\/org\/freedesktop\/portal\/desktop\/session\//);
        if (!sc1Handle) throw new Error("Missing sessionHandle from ScreenCast CreateSession");

        const started1 = await adapter.startScreenCastSession(sc1Handle);
        expect(started1.ok).toBe(true);
        if (!started1.ok) throw new Error(started1.reason);
        expect(started1.data.nodeIds).toEqual([77]);
        expect(started1.data.restoreToken).toBe("sc-restore-tok-1");
        expect(adapter.getRestoreToken("ScreenCast")).toBe("sc-restore-tok-1");

        // 3) Second ScreenCast session automatically hands off restore_token into SelectSources!
        const sc2 = await adapter.createScreenCastSession({
          sourceTypes: SCREENCAST_SOURCE_TYPES.MONITOR,
          persistMode: 2,
        });
        expect(sc2.ok).toBe(true);
        expect(mockPortal.receivedSelectSourcesRestoreTokens).toEqual(["sc-restore-tok-1"]);

        // 4) GlobalShortcuts CreateSession -> BindShortcuts -> live Activated signal over same connection!
        const activatedEvents: string[] = [];
        const gs = await adapter.bindGlobalShortcuts(
          [{ id: "ptt", description: "Push to talk", preferredTrigger: "LOGO+space" }],
          {
            onActivated: (id) => activatedEvents.push(id),
          },
        );
        expect(gs.ok).toBe(true);
        mockPortal.emitGlobalShortcutActivated("ptt", 99999n);
        await new Promise((r) => setTimeout(r, 80));
        expect(activatedEvents).toEqual(["ptt"]);

        // 5) RemoteDesktop CreateSession -> SelectDevices -> Start with restore_token capture
        const rd = await adapter.createRemoteDesktopSession({
          deviceTypes: REMOTE_DESKTOP_DEVICE_TYPES.KEYBOARD | REMOTE_DESKTOP_DEVICE_TYPES.POINTER,
          start: true,
        });
        expect(rd.ok).toBe(true);
        if (rd.ok) {
          expect(rd.data.restoreToken).toBe("rd-restore-tok-1");
        }
        expect(adapter.getRestoreToken("RemoteDesktop")).toBe("rd-restore-tok-1");

        // 6) Background::RequestBackground for Flatpak autostart
        const bg = await adapter.requestBackground({
          autostart: true,
          commandline: ["astra-navi-desktop"],
          reason: "Start Astra Navi Desktop when you log in.",
        });
        expect(bg.ok).toBe(true);
        if (bg.ok) {
          expect(bg.data.background).toBe(true);
          expect(bg.data.autostart).toBe(true);
          expect(bg.data.responseCode).toBe(0);
        }

        // Verify ALL portal calls came from the EXACT SAME persistent D-Bus connection name
        // and ZERO busctl commands were ever invoked!
        expect([...mockPortal.seenSenders]).toEqual([persistentName]);
        expect(busctlNotAllowed).not.toHaveBeenCalled();

        // 7) Clean dispose closes active sessions and shuts down persistent D-Bus socket
        await adapter.dispose();
        expect(adapter.isPersistentBusConnected()).toBe(false);
        expect(mockPortal.closedSessionHandles.length).toBeGreaterThanOrEqual(3);
      } finally {
        await adapter?.dispose();
        mockPortal?.close();
        await bus?.stop();
      }
    },
  );
});

// ============================================================================
// 4. Canonical app.astranavi.Desktop Autostart & bootstrap.ts darwin-hands Check
// ============================================================================

describe("P4-6a Deliverable 3b: Canonical app.astranavi.Desktop Autostart & bootstrap.ts darwin-hands check", () => {
  it("unifies canonical app.astranavi.Desktop in bootstrap.ts and verifies real darwin-hands binary existence", async () => {
    const dir = await makeTempDir();
    const home = join(dir, "home");
    const appRoot = join(dir, "app");
    const xdgDataHome = join(home, ".local", "share");
    await mkdir(join(appRoot, "assets"), { recursive: true });
    await writeFile(join(appRoot, "assets", "icon.png"), "PNG");

    expect(CANONICAL_APP_ID).toBe("app.astranavi.Desktop");

    const desktopPath = launcherTargetPath({ platform: "linux", home, xdgDataHome, appRoot });
    expect(desktopPath).toBe(join(xdgDataHome, "applications", "app.astranavi.Desktop.desktop"));

    await runBootstrapTask("launcher", {
      platform: "linux",
      home,
      xdgDataHome,
      appRoot,
      env: { APPIMAGE: "/opt/AstraNavi-1.0.0.AppImage" },
    });
    const entry = await readFile(desktopPath, "utf8");
    expect(entry).toContain("StartupWMClass=app.astranavi.Desktop");
    expect(entry).toContain('Exec="/opt/AstraNavi-1.0.0.AppImage"');
    expect(
      existsSync(join(xdgDataHome, "icons", "hicolor", "256x256", "apps", "app.astranavi.Desktop.png")),
    ).toBe(true);

    // bootstrap.ts:261 NO LONGER hardcodes `true` on darwin!
    expect(hasNativeDarwinHandsBinary(appRoot, {})).toBe(false);
    const darwinBefore = await checkBootstrapStatus({
      platform: "darwin",
      home,
      appRoot,
      dataRoot: join(dir, "data"),
      modelsRoot: join(dir, "models"),
      env: {},
    });
    expect(darwinBefore.nativeHands.ready).toBe(false);

    // Create compiled darwin-hands binary -> now reports ready: true
    const darwinBin = join(appRoot, "hands", "darwin-hands-native", "bin", "darwin-hands");
    await mkdir(join(appRoot, "hands", "darwin-hands-native", "bin"), { recursive: true });
    await writeFile(darwinBin, "#!/bin/sh\n");
    expect(hasNativeDarwinHandsBinary(appRoot, {})).toBe(true);
    const darwinAfter = await checkBootstrapStatus({
      platform: "darwin",
      home,
      appRoot,
      dataRoot: join(dir, "data"),
      modelsRoot: join(dir, "models"),
      env: {},
    });
    expect(darwinAfter.nativeHands.ready).toBe(true);
  });

  it("resolves AppImage, packaged .deb/.rpm, Flatpak Background portal, and dev checkout in loginStart.ts", async () => {
    const dir = await makeTempDir();
    const xdgConfigHome = join(dir, "config");

    // 1) AppImage resolution + canonical app.astranavi.Desktop.desktop + legacy cleanup
    const legacyPath = join(xdgConfigHome, "autostart", LEGACY_AUTOSTART_DESKTOP_FILENAME);
    await mkdir(join(xdgConfigHome, "autostart"), { recursive: true });
    await writeFile(legacyPath, "[Desktop Entry]\nName=Old\n", "utf8");

    const appImageTarget = resolveLinuxAutostartTarget({
      env: { APPIMAGE: "/home/user/Apps/AstraNavi.AppImage" },
      exists: () => false,
    });
    expect(appImageTarget).toEqual({
      mode: "appimage",
      execPath: "/home/user/Apps/AstraNavi.AppImage",
    });

    await setStartAtLogin(true, {
      platform: "linux",
      env: { XDG_CONFIG_HOME: xdgConfigHome, APPIMAGE: "/home/user/Apps/AstraNavi.AppImage" },
      exists: () => false,
    });
    const canonicalPath = autostartDesktopPath({ env: { XDG_CONFIG_HOME: xdgConfigHome } });
    expect(canonicalPath).toBe(join(xdgConfigHome, "autostart", AUTOSTART_DESKTOP_FILENAME));
    expect(existsSync(canonicalPath)).toBe(true);
    expect(existsSync(legacyPath)).toBe(false);
    const content = await readFile(canonicalPath, "utf8");
    expect(content).toContain('Exec="/home/user/Apps/AstraNavi.AppImage"');
    expect(content).toContain("Icon=app.astranavi.Desktop");
    expect(content).toContain("StartupWMClass=app.astranavi.Desktop");
    expect(await startsAtLogin({ platform: "linux", env: { XDG_CONFIG_HOME: xdgConfigHome }, exists: () => false })).toBe(true);

    // 2) Packaged .deb/.rpm -> process.execPath (NEVER scripts/launch.sh!)
    const pkgTarget = resolveLinuxAutostartTarget({
      env: {},
      isPackaged: true,
      execPath: "/opt/Astra Navi Desktop/astra-navi-desktop",
      appPath: "/opt/Astra Navi Desktop/resources/app.asar",
      exists: (p) => p !== "/.flatpak-info",
    });
    expect(pkgTarget).toEqual({
      mode: "packaged-binary",
      execPath: "/opt/Astra Navi Desktop/astra-navi-desktop",
    });
    if (pkgTarget.mode === "packaged-binary") {
      expect(buildAutostartDesktopEntry(pkgTarget.execPath)).not.toContain("launch.sh");
    }

    // 3) Disable autostart removes canonical .desktop cleanly
    await setStartAtLogin(false, {
      platform: "linux",
      env: { XDG_CONFIG_HOME: xdgConfigHome, APPIMAGE: "/home/user/Apps/AstraNavi.AppImage" },
      exists: () => false,
    });
    expect(existsSync(canonicalPath)).toBe(false);
    expect(await startsAtLogin({ platform: "linux", env: { XDG_CONFIG_HOME: xdgConfigHome }, exists: () => false })).toBe(false);

    // 4) Flatpak -> org.freedesktop.portal.Background::RequestBackground
    const bgCalls: Array<{ autostart?: boolean; commandline?: readonly string[] }> = [];
    const mockPortal = {
      requestBackground: vi.fn(async (opts: { autostart?: boolean; commandline?: readonly string[] }) => {
        bgCalls.push(opts);
        return {
          ok: true as const,
          portal: "Background" as const,
          compositor: "gnome" as const,
          data: {
            requestPath: "/org/freedesktop/portal/desktop/request/1_5/bg",
            background: true,
            autostart: opts.autostart === true,
            responseCode: 0,
          },
        };
      }),
      dispose: vi.fn(async () => undefined),
    };

    const flatpakEnv = { XDG_CONFIG_HOME: xdgConfigHome, FLATPAK_ID: "app.astranavi.Desktop" };
    expect(resolveLinuxAutostartTarget({ env: flatpakEnv, exists: () => false })).toEqual({
      mode: "flatpak-portal",
      appId: "app.astranavi.Desktop",
      commandline: ["astra-navi-desktop"],
    });
    await setStartAtLogin(true, {
      platform: "linux",
      env: flatpakEnv,
      exists: () => false,
      portal: mockPortal,
    });
    expect(bgCalls).toHaveLength(1);
    expect(bgCalls[0]?.autostart).toBe(true);
    expect(bgCalls[0]?.commandline).toEqual(["astra-navi-desktop"]);
    // Must NOT write a broken inside-sandbox ~/.config/autostart desktop entry!
    expect(existsSync(canonicalPath)).toBe(false);
    expect(await startsAtLogin({ platform: "linux", env: flatpakEnv, exists: () => false })).toBe(true);
  });
});

// ============================================================================
// 5. Input-Only Linux Silhouette Click-Through Helper
// ============================================================================

describe("P4-6a Deliverable 4: Input-Only Linux Silhouette Click-Through Helper (linuxInputRegion.ts)", () => {
  it("never calls visual BrowserWindow.setShape() and computes generous padded avatar + speech-balloon + hover-gutter union", () => {
    const src = readFileSync(join(ROOT, "src", "main", "linuxInputRegion.ts"), "utf8");
    const codeOnly = src
      .split("\n")
      .filter((line) => !/^\s*(?:\/\/|\/\*|\*)/.test(line))
      .join("\n");
    // Must never invoke BrowserWindow.setShape visual clipping
    expect(codeOnly).not.toMatch(/\.setShape\s*\(/);

    const rects = computePaddedInputRegion({
      windowBounds: { width: 500, height: 600 },
      avatarRects: [{ x: 150, y: 260, width: 180, height: 280 }],
      speechBalloonRect: { x: 120, y: 80, width: 220, height: 110 },
      avatarPaddingPx: 24,
      balloonPaddingPx: 16,
      hoverGutterPx: 28,
    });

    expect(rects.length).toBeGreaterThanOrEqual(2);
    // All rectangles stay clamped inside windowBounds
    for (const r of rects) {
      expect(r.x).toBeGreaterThanOrEqual(0);
      expect(r.y).toBeGreaterThanOrEqual(0);
      expect(r.x + r.width).toBeLessThanOrEqual(500);
      expect(r.y + r.height).toBeLessThanOrEqual(600);
    }

    // Generous padding extends beyond raw avatar/balloon bounds AND bridges the vertical gap (y=190..260)!
    const coversPoint = (px: number, py: number): boolean =>
      rects.some((r) => px >= r.x && px <= r.x + r.width && py >= r.y && py <= r.y + r.height);

    // Raw avatar edges + padding (hair/aura margin)
    expect(coversPoint(150 - 20, 260 - 20)).toBe(true);
    expect(coversPoint(330 + 20, 540 + 20)).toBe(true);
    // Raw speech balloon + padding
    expect(coversPoint(120 - 15, 80 - 15)).toBe(true);
    // Vertical hover-gutter bridge between speech balloon (bottom=190) and avatar (top=260)
    expect(coversPoint(230, 225)).toBe(true);
    // Far empty corner remains click-through (outside all input rects)
    expect(coversPoint(10, 10)).toBe(false);
    expect(coversPoint(490, 590)).toBe(false);
  });

  it("enforces X11 ShapeInput (2, never ShapeBounding=0) with HiDPI scaling and Wayland logical wl_surface coordinates", () => {
    expect(detectLinuxInputRegionBackendKind({ XDG_SESSION_TYPE: "wayland" }, "linux")).toBe(
      "wayland-input-region",
    );
    expect(detectLinuxInputRegionBackendKind({ XDG_SESSION_TYPE: "x11", DISPLAY: ":0" }, "linux")).toBe(
      "x11-shape-input",
    );
    expect(detectLinuxInputRegionBackendKind({}, "win32")).toBe("noop");

    // Extract XID from 8-byte native window handle
    const handle = Buffer.alloc(8);
    handle.writeBigUInt64LE(0x04a00007n, 0);
    expect(extractX11WindowIdFromHandle(handle)).toBe(0x04a00007);
    expect(extractX11WindowIdFromHandle(Buffer.alloc(8))).toBeNull();

    // X11 backend strictly targets ShapeInput=2 and scales by device scaleFactor
    const x11Calls: X11ShapeCombineRectanglesCall[] = [];
    const x11Cleared: number[] = [];
    const x11Backend = createLinuxInputRegionBackend({
      env: { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" },
      platform: "linux",
      nativeWindowHandle: handle,
      x11Bridge: {
        combineRectangles: (call) => {
          x11Calls.push(call);
          return true;
        },
        clearInputShape: (_winId, destKind) => {
          x11Cleared.push(destKind);
          return true;
        },
      },
    });
    expect(x11Backend).toBeInstanceOf(X11ShapeInputBackend);
    expect(x11Backend.usesVisualSetShape).toBe(false);
    x11Backend.applyInputRegion([{ x: 10, y: 20, width: 100, height: 50 }], 1.5);
    expect(x11Calls).toHaveLength(1);
    expect(x11Calls[0]?.destKind).toBe(X11_SHAPE_INPUT);
    expect(x11Calls[0]?.destKind).not.toBe(X11_SHAPE_BOUNDING_FORBIDDEN);
    expect(x11Calls[0]?.windowId).toBe(0x04a00007);
    expect(x11Calls[0]?.rects).toEqual([{ x: 15, y: 30, width: 150, height: 75 }]);
    x11Backend.clearInputRegion();
    expect(x11Cleared).toEqual([X11_SHAPE_INPUT]);

    // Wayland backend keeps logical coordinates unscaled and passes null on clear
    const waylandCalls: Array<readonly InputRect[] | null> = [];
    const waylandBackend = createLinuxInputRegionBackend({
      env: { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-1" },
      platform: "linux",
      waylandBridge: {
        setSurfaceInputRegion: (rects) => {
          waylandCalls.push(rects);
          return true;
        },
      },
    });
    expect(waylandBackend).toBeInstanceOf(WaylandInputRegionBackend);
    expect(waylandBackend.usesVisualSetShape).toBe(false);
    waylandBackend.applyInputRegion([{ x: 10, y: 20, width: 100, height: 50 }], 2.0);
    waylandBackend.clearInputRegion();
    expect(waylandCalls).toEqual([[{ x: 10, y: 20, width: 100, height: 50 }], null]);
  });

  it("enforces >= 100 ms throttling, coalesces bursts, deduplicates static frames, and clears on dispose", () => {
    vi.useFakeTimers();
    try {
      let nowMs = 1_000;
      const applied: Array<readonly InputRect[] | "clear"> = [];
      const backend = new WaylandInputRegionBackend({
        bridge: {
          setSurfaceInputRegion: (rects) => {
            applied.push(rects === null ? "clear" : rects);
            return true;
          },
        },
      });

      // Even if caller asks for 16 ms (60 FPS), controller strictly enforces >= 100 ms floor!
      const ctrl = new LinuxInputRegionController({
        backend,
        throttleMs: 16,
        now: () => nowMs,
      });
      expect(ctrl.diagnostics().throttleMs).toBe(MIN_INPUT_REGION_THROTTLE_MS);
      expect(ctrl.diagnostics().usesVisualSetShape).toBe(false);

      // Frame 1 applies immediately (leading edge)
      ctrl.updateFromSources({
        windowBounds: { width: 400, height: 500 },
        avatarRects: [{ x: 100, y: 100, width: 100, height: 200 }],
      });
      expect(applied).toHaveLength(1);

      // Identical duplicate frame skipped completely
      nowMs += 150;
      ctrl.updateFromSources({
        windowBounds: { width: 400, height: 500 },
        avatarRects: [{ x: 100, y: 100, width: 100, height: 200 }],
      });
      expect(applied).toHaveLength(1);
      expect(ctrl.diagnostics().skippedDuplicateCount).toBe(1);

      // Rapid 60 FPS burst inside 100 ms throttle window coalesces to ONE trailing update!
      nowMs += 10;
      ctrl.updateFromSources({
        windowBounds: { width: 400, height: 500 },
        avatarRects: [{ x: 110, y: 100, width: 100, height: 200 }],
      });
      expect(applied).toHaveLength(2); // elapsed since last apply (1000) was 160 >= 100

      nowMs += 16;
      ctrl.updateFromSources({
        windowBounds: { width: 400, height: 500 },
        avatarRects: [{ x: 120, y: 100, width: 100, height: 200 }],
      });
      nowMs += 16;
      ctrl.updateFromSources({
        windowBounds: { width: 400, height: 500 },
        avatarRects: [{ x: 130, y: 100, width: 100, height: 200 }],
      });
      nowMs += 16;
      ctrl.updateFromSources({
        windowBounds: { width: 400, height: 500 },
        avatarRects: [{ x: 140, y: 100, width: 100, height: 200 }],
      });
      expect(applied).toHaveLength(2);
      expect(ctrl.diagnostics().throttledCount).toBe(3);

      nowMs += 100;
      vi.advanceTimersByTime(100);
      expect(applied).toHaveLength(3);
      // Coalesced final rect reflects x=140 (minus padding 24+14=38 -> x=102)
      expect((applied[2] as InputRect[])[0]?.x).toBe(102);

      // Full pass-through applies empty input region [] (zero visual clip)
      ctrl.setFullPassThrough(true);
      expect(applied[3]).toEqual([]);

      // Dispose restores full-window input so window is never left stuck unclickable
      ctrl.dispose();
      expect(applied[4]).toBe("clear");
    } finally {
      vi.useRealTimers();
    }
  });
});
