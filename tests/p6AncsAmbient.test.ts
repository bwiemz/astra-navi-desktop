import { spawn, type ChildProcess } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { connect as tlsConnect, createServer as createTlsServer } from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AMBIENT_DEFAULT_HYSTERESIS_MS,
  AMBIENT_HA_FORBIDDEN_BUNDLE_FIELDS,
  AMBIENT_HA_REDACTION_PATTERNS,
  AMBIENT_HA_SCENE_ID_RE,
  AMBIENT_HA_SCENE_TURN_ON_PATH,
  AMBIENT_HA_SECRET_KEY,
  AMBIENT_MIN_DEBOUNCE_MS,
  AmbientPresenceEngine,
  clampAmbientDebounceMs,
  createP6AmbientAndAncsSubsystems,
  deriveAmbientMacroState,
  isStrictPrivateLanOrLoopbackIp,
  redactAmbientHaSecrets,
  validateAmbientSceneId,
  validateHomeAssistantEndpoint,
  type AmbientMacroState,
} from "../src/core/ambientPresence.ts";
import {
  AncsCategoryId,
  AncsEventFlag,
  AncsEventId,
  AncsNotificationAttributeId,
  BluezAncsManager,
  createAncsSubsystem,
  encodeAncsDataSourceResponse,
  encodeAncsNotificationSource,
  PersistentDbusGattClient,
  type AncsClientSession,
  type AncsGattTransport,
  type BluezAncsStateEvent,
} from "../src/core/ancs.ts";
import { CompanionSenses } from "../src/core/companionSenses.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";
import { shouldRunPrivateBus, startPrivateBus } from "./helpers/privateBus.ts";
import { requirePythonDbus, shouldRunPythonDbus } from "./helpers/pythonDbus.ts";
import { testLimit } from "./helpers/testLimit.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await Promise.resolve(fn()).catch(() => undefined);
  }
});

function certPinHex(certPem: string): string {
  return createHash("sha256").update(new X509Certificate(certPem).raw).digest("hex").toUpperCase();
}

function flipPinHex(pin: string): string {
  return pin.startsWith("0") ? `1${pin.slice(1)}` : `0${pin.slice(1)}`;
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5_000,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}.`);
}

// ---------- Live Private-Bus Mock BlueZ Service (Real D-Bus ObjectManager + GattCharacteristic1) ----------

const MOCK_BLUEZ_SERVICE_PY = [
  "import base64, json, os, signal, struct, sys",
  "import dbus, dbus.bus, dbus.service, dbus.mainloop.glib",
  "from gi.repository import GLib",
  "",
  "dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)",
  "bus = dbus.SessionBus()",
  "bus_name = dbus.service.BusName('org.bluez', bus)",
  "loop = GLib.MainLoop()",
  "",
  "ADAPTER_PATH = '/org/bluez/hci0'",
  "DEV_PATH = '/org/bluez/hci0/dev_AA_BB_CC_DD_EE_FF'",
  "SVC_PATH = DEV_PATH + '/service0010'",
  "NOTIF_PATH = SVC_PATH + '/char0011'",
  "CTRL_PATH = SVC_PATH + '/char0012'",
  "DATA_PATH = SVC_PATH + '/char0013'",
  "",
  "ANCS_SVC = '7905f431-b5ce-4e99-a40f-4b1e122d00d0'",
  "ANCS_NOTIF = '9fbf120d-6301-42d9-8c58-25e699a21dbd'",
  "ANCS_CTRL = '69d1d8f3-45e1-49a8-9821-9bbdfdaad9d9'",
  "ANCS_DATA = '22eac6e9-24d6-4bb5-be44-b36ace7c7bfb'",
  "",
  "def emit(obj):",
  "    sys.stdout.write(json.dumps(obj, separators=(',', ':')) + '\\n')",
  "    sys.stdout.flush()",
  "",
  "managed = {",
  "    dbus.ObjectPath(ADAPTER_PATH): {",
  "        'org.bluez.Adapter1': {'Powered': dbus.Boolean(True), 'Alias': dbus.String('MockHCI0')},",
  "    }",
  "}",
  "metrics = {'start_notify': [], 'stop_notify': [], 'writes': [], 'registered_ads': [], 'unregistered_ads': []}",
  "notif_store = {}",
  "char_objects = {}",
  "",
  "class RootObjectManager(dbus.service.Object):",
  "    @dbus.service.method('org.freedesktop.DBus.ObjectManager', out_signature='a{oa{sa{sv}}}')",
  "    def GetManagedObjects(self):",
  "        return dbus.Dictionary(managed, signature='oa{sa{sv}}')",
  "    @dbus.service.signal('org.freedesktop.DBus.ObjectManager', signature='oa{sa{sv}}')",
  "    def InterfacesAdded(self, object_path, interfaces_and_properties):",
  "        pass",
  "    @dbus.service.signal('org.freedesktop.DBus.ObjectManager', signature='oas')",
  "    def InterfacesRemoved(self, object_path, interfaces):",
  "        pass",
  "",
  "class MockAdapter(dbus.service.Object):",
  "    @dbus.service.method('org.bluez.LEAdvertisingManager1', in_signature='oa{sv}')",
  "    def RegisterAdvertisement(self, ad_path, opts):",
  "        metrics['registered_ads'].append(str(ad_path))",
  "    @dbus.service.method('org.bluez.LEAdvertisingManager1', in_signature='o')",
  "    def UnregisterAdvertisement(self, ad_path):",
  "        metrics['unregistered_ads'].append(str(ad_path))",
  "",
  "class MockCharacteristic(dbus.service.Object):",
  "    def __init__(self, conn, path, uuid):",
  "        super().__init__(conn, path)",
  "        self.char_path = path",
  "        self.uuid = uuid",
  "    @dbus.service.method('org.bluez.GattCharacteristic1')",
  "    def StartNotify(self):",
  "        metrics['start_notify'].append(self.char_path)",
  "    @dbus.service.method('org.bluez.GattCharacteristic1')",
  "    def StopNotify(self):",
  "        metrics['stop_notify'].append(self.char_path)",
  "    @dbus.service.method('org.bluez.GattCharacteristic1', in_signature='aya{sv}')",
  "    def WriteValue(self, value, options):",
  "        raw = bytes(int(b) & 0xff for b in value)",
  "        metrics['writes'].append({'path': self.char_path, 'b64': base64.b64encode(raw).decode('ascii')})",
  "        emit({'type': 'write_received', 'path': self.char_path, 'b64': base64.b64encode(raw).decode('ascii')})",
  "        if self.char_path == CTRL_PATH and len(raw) >= 5 and raw[0] == 0:",
  "            uid = struct.unpack('<I', raw[1:5])[0]",
  "            payload_b64 = notif_store.get(uid)",
  "            if payload_b64 and DATA_PATH in char_objects:",
  "                full = base64.b64decode(payload_b64)",
  "                # Fragment into small 9-byte ATT MTU chunks over live D-Bus PropertiesChanged!",
  "                def push_chunks():",
  "                    for off in range(0, len(full), 9):",
  "                        chunk = full[off:off + 9]",
  "                        char_objects[DATA_PATH].emit_value(chunk)",
  "                    return False",
  "                GLib.idle_add(push_chunks)",
  "    @dbus.service.signal('org.freedesktop.DBus.Properties', signature='sa{sv}as')",
  "    def PropertiesChanged(self, interface, changed, invalidated):",
  "        pass",
  "    def emit_value(self, raw_bytes):",
  "        arr = dbus.Array([dbus.Byte(b) for b in raw_bytes], signature='y')",
  "        self.PropertiesChanged('org.bluez.GattCharacteristic1', dbus.Dictionary({'Value': arr}, signature='sv'), dbus.Array([], signature='s'))",
  "",
  "root_mgr = RootObjectManager(bus, '/')",
  "adapter_obj = MockAdapter(bus, ADAPTER_PATH)",
  "",
  "def add_iphone():",
  "    dev_ifaces = {'org.bluez.Device1': {'Alias': dbus.String('Live Test iPhone'), 'Connected': dbus.Boolean(True)}}",
  "    svc_ifaces = {'org.bluez.GattService1': {'UUID': dbus.String(ANCS_SVC), 'Device': dbus.ObjectPath(DEV_PATH)}}",
  "    notif_ifaces = {'org.bluez.GattCharacteristic1': {'UUID': dbus.String(ANCS_NOTIF), 'Service': dbus.ObjectPath(SVC_PATH)}}",
  "    ctrl_ifaces = {'org.bluez.GattCharacteristic1': {'UUID': dbus.String(ANCS_CTRL), 'Service': dbus.ObjectPath(SVC_PATH)}}",
  "    data_ifaces = {'org.bluez.GattCharacteristic1': {'UUID': dbus.String(ANCS_DATA), 'Service': dbus.ObjectPath(SVC_PATH)}}",
  "    char_objects[NOTIF_PATH] = MockCharacteristic(bus, NOTIF_PATH, ANCS_NOTIF)",
  "    char_objects[CTRL_PATH] = MockCharacteristic(bus, CTRL_PATH, ANCS_CTRL)",
  "    char_objects[DATA_PATH] = MockCharacteristic(bus, DATA_PATH, ANCS_DATA)",
  "    for p, ifaces in [(DEV_PATH, dev_ifaces), (SVC_PATH, svc_ifaces), (NOTIF_PATH, notif_ifaces), (CTRL_PATH, ctrl_ifaces), (DATA_PATH, data_ifaces)]:",
  "        managed[dbus.ObjectPath(p)] = ifaces",
  "        root_mgr.InterfacesAdded(dbus.ObjectPath(p), dbus.Dictionary(ifaces, signature='sa{sv}'))",
  "",
  "def remove_iphone():",
  "    for p, ifaces in [(DATA_PATH, ['org.bluez.GattCharacteristic1']), (CTRL_PATH, ['org.bluez.GattCharacteristic1']), (NOTIF_PATH, ['org.bluez.GattCharacteristic1']), (SVC_PATH, ['org.bluez.GattService1']), (DEV_PATH, ['org.bluez.Device1'])]:",
  "        managed.pop(dbus.ObjectPath(p), None)",
  "        obj = char_objects.pop(p, None)",
  "        if obj is not None:",
  "            obj.remove_from_connection()",
  "        root_mgr.InterfacesRemoved(dbus.ObjectPath(p), dbus.Array(ifaces, signature='s'))",
  "",
  "def handle_cmd(req):",
  "    cmd = req.get('cmd')",
  "    if cmd == 'add_iphone':",
  "        add_iphone()",
  "        emit({'type': 'ack', 'cmd': cmd})",
  "    elif cmd == 'remove_iphone':",
  "        remove_iphone()",
  "        emit({'type': 'ack', 'cmd': cmd})",
  "    elif cmd == 'emit_notification':",
  "        uid = int(req['uid'])",
  "        notif_store[uid] = req['dataResponseBase64']",
  "        pkt = base64.b64decode(req['notifSourceBase64'])",
  "        char_objects[NOTIF_PATH].emit_value(pkt)",
  "        emit({'type': 'ack', 'cmd': cmd, 'uid': uid})",
  "    elif cmd == 'get_metrics':",
  "        emit({'type': 'metrics', 'metrics': metrics})",
  "    elif cmd == 'quit':",
  "        loop.quit()",
  "",
  "stdin_fd = sys.stdin.fileno()",
  "os.set_blocking(stdin_fd, False)",
  "buf = b''",
  "def on_stdin(fd, cond):",
  "    global buf",
  "    if cond & (GLib.IO_HUP | GLib.IO_ERR):",
  "        loop.quit()",
  "        return False",
  "    try:",
  "        while True:",
  "            chunk = os.read(fd, 65536)",
  "            if not chunk:",
  "                loop.quit()",
  "                return False",
  "            buf += chunk",
  "            while b'\\n' in buf:",
  "                line, buf = buf.split(b'\\n', 1)",
  "                s = line.decode('utf-8', errors='replace').strip()",
  "                if s:",
  "                    handle_cmd(json.loads(s))",
  "    except BlockingIOError:",
  "        pass",
  "    return True",
  "",
  "GLib.io_add_watch(stdin_fd, GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, on_stdin)",
  "GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGTERM, lambda *_: (loop.quit(), False)[1])",
  "emit({'type': 'ready'})",
  "loop.run()",
].join("\n");

interface MockBluezServiceHandle {
  addIphone(): Promise<void>;
  removeIphone(): Promise<void>;
  emitNotification(uid: number, notifSource: Buffer, dataResponse: Buffer): Promise<void>;
  getMetrics(): Promise<{
    start_notify: string[];
    stop_notify: string[];
    writes: Array<{ path: string; b64: string }>;
    registered_ads: string[];
    unregistered_ads: string[];
  }>;
  readonly writesReceived: Array<{ path: string; bytes: Buffer }>;
  stop(): Promise<void>;
}

async function startMockBluezService(busAddress: string): Promise<MockBluezServiceHandle> {
  const child: ChildProcess = spawn("python3", ["-u", "-c", MOCK_BLUEZ_SERVICE_PY], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: busAddress },
  });

  const writesReceived: Array<{ path: string; bytes: Buffer }> = [];
  const waiters: Array<(msg: Record<string, unknown>) => boolean> = [];
  let lineBuf = "";
  let stderrTail = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderrTail = (stderrTail + chunk).slice(-1024);
  });

  const waitEvent = (
    pred: (msg: Record<string, unknown>) => boolean,
    label: string,
  ): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Mock BlueZ timed out waiting for ${label}. stderr=${stderrTail}`));
      }, 5000);
      waiters.push((msg) => {
        if (!pred(msg)) return false;
        clearTimeout(timer);
        resolve(msg);
        return true;
      });
    });

  const readyPromise = waitEvent((m) => m["type"] === "ready", "ready");

  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    lineBuf += chunk;
    let cut: number;
    while ((cut = lineBuf.indexOf("\n")) !== -1) {
      const line = lineBuf.slice(0, cut).trim();
      lineBuf = lineBuf.slice(cut + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as Record<string, unknown>;
      if (msg["type"] === "write_received") {
        writesReceived.push({
          path: String(msg["path"] ?? ""),
          bytes: Buffer.from(String(msg["b64"] ?? ""), "base64"),
        });
      }
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i];
        if (w && w(msg)) {
          waiters.splice(i, 1);
        }
      }
    }
  });

  const stop = async (): Promise<void> => {
    if (child.exitCode === null) {
      const exited = new Promise((r) => child.once("exit", r));
      try {
        child.stdin?.write(`${JSON.stringify({ cmd: "quit" })}\n`);
        child.stdin?.end();
      } catch {
        // ignore
      }
      child.kill("SIGTERM");
      await Promise.race([exited, new Promise((r) => setTimeout(r, 1000))]);
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  };
  cleanups.push(stop);

  await readyPromise;

  const sendCmd = (obj: Record<string, unknown>): void => {
    child.stdin?.write(`${JSON.stringify(obj)}\n`);
  };

  return {
    writesReceived,
    async addIphone() {
      const ack = waitEvent((m) => m["type"] === "ack" && m["cmd"] === "add_iphone", "add_iphone");
      sendCmd({ cmd: "add_iphone" });
      await ack;
    },
    async removeIphone() {
      const ack = waitEvent(
        (m) => m["type"] === "ack" && m["cmd"] === "remove_iphone",
        "remove_iphone",
      );
      sendCmd({ cmd: "remove_iphone" });
      await ack;
    },
    async emitNotification(uid, notifSource, dataResponse) {
      const ack = waitEvent(
        (m) => m["type"] === "ack" && m["cmd"] === "emit_notification" && m["uid"] === uid,
        `emit_notification(${uid})`,
      );
      sendCmd({
        cmd: "emit_notification",
        uid,
        notifSourceBase64: notifSource.toString("base64"),
        dataResponseBase64: dataResponse.toString("base64"),
      });
      await ack;
    },
    async getMetrics() {
      const msg = waitEvent((m) => m["type"] === "metrics", "metrics");
      sendCmd({ cmd: "get_metrics" });
      const res = await msg;
      return res["metrics"] as {
        start_notify: string[];
        stop_notify: string[];
        writes: Array<{ path: string; b64: string }>;
        registered_ads: string[];
        unregistered_ads: string[];
      };
    },
    stop,
  };
}

// ---------- Live Loopback HTTPS HA + Raw TLS MITM Test Helpers ----------

interface RecordedHaRequest {
  method: string;
  url: string;
  authorization: string | undefined;
  bodyText: string;
  bodyJson: Record<string, unknown> | null;
}

async function startMockHomeAssistantHttpsServer(options?: {
  hangForever?: boolean;
  onRequestReceived?: () => void;
}): Promise<{
  port: number;
  url: string;
  certPin: string;
  requests: RecordedHaRequest[];
  close: () => Promise<void>;
}> {
  const cert = generateSelfSignedCertPem({ commonName: "Home Assistant Local" });
  const certPin = certPinHex(cert.certPem);
  const requests: RecordedHaRequest[] = [];
  const openResponses = new Set<ServerResponse>();

  const server = createHttpsServer(
    { cert: cert.certPem, key: cert.keyPem },
    (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const bodyText = Buffer.concat(chunks).toString("utf8");
        let bodyJson: Record<string, unknown> | null;
        try {
          bodyJson = JSON.parse(bodyText) as Record<string, unknown>;
        } catch {
          bodyJson = null;
        }
        requests.push({
          method: req.method ?? "",
          url: req.url ?? "",
          authorization: req.headers.authorization,
          bodyText,
          bodyJson,
        });
        options?.onRequestReceived?.();
        if (options?.hangForever) {
          openResponses.add(res);
          res.on("close", () => openResponses.delete(res));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([{ entity_id: bodyJson?.["entity_id"] ?? "" }]));
      });
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const close = async (): Promise<void> => {
    for (const res of openResponses) {
      res.destroy();
    }
    openResponses.clear();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  cleanups.push(close);

  return {
    port,
    url: `https://127.0.0.1:${port}`,
    certPin,
    requests,
    close,
  };
}

async function startRawTlsMitmServer(options?: { maxVersion?: "TLSv1.2" | "TLSv1.3" }): Promise<{
  port: number;
  certPin: string;
  getConnectionCount: () => number;
  getHandshakeCount: () => number;
  getReceivedBytes: () => number;
  getReceivedText: () => string;
  close: () => Promise<void>;
}> {
  const mitmCert = generateSelfSignedCertPem({ commonName: "HA MITM Attacker" });
  const certPin = certPinHex(mitmCert.certPem);
  let connections = 0;
  let handshakes = 0;
  const receivedChunks: Buffer[] = [];

  const server = createTlsServer(
    {
      cert: mitmCert.certPem,
      key: mitmCert.keyPem,
      minVersion: "TLSv1.2",
      ...(options?.maxVersion ? { maxVersion: options.maxVersion } : {}),
    },
    (tlsSocket) => {
      handshakes += 1;
      tlsSocket.on("data", (chunk: Buffer) => {
        receivedChunks.push(Buffer.from(chunk));
      });
      tlsSocket.on("error", () => undefined);
    },
  );
  server.on("connection", () => {
    connections += 1;
  });
  server.on("tlsClientError", () => undefined);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const close = async (): Promise<void> => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  cleanups.push(close);

  return {
    port,
    certPin,
    getConnectionCount: () => connections,
    getHandshakeCount: () => handshakes,
    getReceivedBytes: () => receivedChunks.reduce((sum, b) => sum + b.byteLength, 0),
    getReceivedText: () => Buffer.concat(receivedChunks).toString("utf8"),
    close,
  };
}

// ============================================================================
// PART 1: Live Persistent D-Bus GATT ANCS Tests
// ============================================================================

describe("Phase 6 C-7: Live Persistent D-Bus GATT ANCS (Hot-Attach, Zero busctl, Fail-Closed Gate)", () => {
  // The live tests need a private dbus-daemon AND Python's D-Bus bindings (the ANCS worker and
  // the mock BlueZ service are both dbus-python + GLib). Missing either skips them locally with
  // one line saying which; in CI on Linux both are installed and a missing one fails loudly.
  const runLiveBus = shouldRunPrivateBus() && shouldRunPythonDbus();

  it.skipIf(!runLiveBus)(
    "hot-attaches iPhones connecting AFTER startup via InterfacesAdded, writes Control Point over persistent D-Bus with 0 busctl spawns, enforces <50ms handsOff/locked kill, and tears down cleanly",
    async () => {
      requirePythonDbus();
      const bus = await startPrivateBus();
      cleanups.push(() => bus.stop());
      const mockBluez = await startMockBluezService(bus.address);

      const spawnedPrograms: string[] = [];
      const spySpawn: typeof spawn = ((command: string, ...rest: unknown[]) => {
        spawnedPrograms.push(command);
        return (spawn as (...args: unknown[]) => ChildProcess)(command, ...rest);
      }) as typeof spawn;

      const senses = new CompanionSenses({ notificationsEnabled: true });
      const stateEvents: BluezAncsStateEvent[] = [];
      const attachedPaths: string[] = [];
      const detachedPaths: string[] = [];
      const ingestedUids: number[] = [];

      const subsystem = createAncsSubsystem({
        senses,
        bus: "session",
        busAddress: bus.address,
        adapterName: "hci0",
        localName: "Astra Navi P6",
        advertise: true,
        spawnProcess: spySpawn,
        onStateChange: (ev) => stateEvents.push(ev),
        onDeviceAttached: (dev) => attachedPaths.push(dev.devicePath),
        onDeviceDetached: (p) => detachedPaths.push(p),
        onNotificationIngested: (ev) => ingestedUids.push(ev.notificationUid),
      });
      cleanups.push(() => subsystem.stop());

      // 1. Start BEFORE any iPhone is connected -> adapter online, 0 sessions, 0 busctl spawns
      const startAvail = await subsystem.start();
      expect(startAvail.available).toBe(true);
      expect(startAvail.adapterPath).toBe("/org/bluez/hci0");
      expect(subsystem.status().activeSessions).toBe(0);
      expect(subsystem.status().transportMode).toBe("persistent-dbus");
      expect(subsystem.status().busctlSpawnCount).toBe(0);
      expect(spawnedPrograms).toEqual(["python3"]);
      expect(spawnedPrograms.filter((p) => p.includes("busctl"))).toHaveLength(0);

      // 2. Dynamically connect an iPhone AFTER startup via ObjectManager.InterfacesAdded!
      await mockBluez.addIphone();
      await waitFor(() => attachedPaths.length === 1, 5_000, "dynamic InterfacesAdded hot-attach");

      expect(attachedPaths).toEqual(["/org/bluez/hci0/dev_AA_BB_CC_DD_EE_FF"]);
      expect(subsystem.status().activeSessions).toBe(1);

      const metricsAfterAttach = await mockBluez.getMetrics();
      expect(metricsAfterAttach.start_notify).toContain(
        "/org/bluez/hci0/dev_AA_BB_CC_DD_EE_FF/service0010/char0011",
      );
      expect(metricsAfterAttach.start_notify).toContain(
        "/org/bluez/hci0/dev_AA_BB_CC_DD_EE_FF/service0010/char0013",
      );
      expect(metricsAfterAttach.registered_ads).toContain("/app/astranavi/ancs_ad0");

      // 3. Emit live iOS notification + sensitive 1Password OTP -> Control Point WriteValue over
      //    persistent D-Bus proxy with ZERO busctl spawns!
      const msgUid = 4101;
      const msgNotifPkt = encodeAncsNotificationSource({
        eventId: AncsEventId.Added,
        eventFlags: AncsEventFlag.PositiveAction | AncsEventFlag.NegativeAction,
        categoryId: AncsCategoryId.Social,
        categoryCount: 1,
        notificationUid: msgUid,
      });
      const msgDataResp = encodeAncsDataSourceResponse(msgUid, [
        { id: AncsNotificationAttributeId.AppIdentifier, value: "com.apple.MobileSMS" },
        { id: AncsNotificationAttributeId.Title, value: "Alex" },
        { id: AncsNotificationAttributeId.Subtitle, value: "" },
        { id: AncsNotificationAttributeId.Message, value: "On my way home!" },
        { id: AncsNotificationAttributeId.Date, value: "20261208T183000" },
      ]);
      await mockBluez.emitNotification(msgUid, msgNotifPkt, msgDataResp);
      await waitFor(() => ingestedUids.includes(msgUid), 5_000, "normal iOS notification ingest");

      const otpUid = 4102;
      const otpNotifPkt = encodeAncsNotificationSource({
        eventId: AncsEventId.Added,
        eventFlags: AncsEventFlag.Important,
        categoryId: AncsCategoryId.Other,
        categoryCount: 1,
        notificationUid: otpUid,
      });
      const otpDataResp = encodeAncsDataSourceResponse(otpUid, [
        { id: AncsNotificationAttributeId.AppIdentifier, value: "com.agilebits.onepassword7" },
        { id: AncsNotificationAttributeId.Title, value: "1Password" },
        { id: AncsNotificationAttributeId.Subtitle, value: "" },
        { id: AncsNotificationAttributeId.Message, value: "Your OTP code is 884219" },
        { id: AncsNotificationAttributeId.Date, value: "20261208T183005" },
      ]);
      await mockBluez.emitNotification(otpUid, otpNotifPkt, otpDataResp);
      await waitFor(() => ingestedUids.includes(otpUid), 5_000, "OTP iOS notification ingest");

      const recent = senses.deliveredNotifications();
      const smsRecord = recent.find((n) => n.id.includes(`-${msgUid}-`));
      const otpRecord = recent.find((n) => n.id.includes(`-${otpUid}-`));
      expect(smsRecord).toMatchObject({
        app: "Messages",
        title: "Alex",
        text: "On my way home!",
        source: "ios-ancs",
        notRead: false,
      });
      expect(otpRecord).toMatchObject({
        packageName: "com.agilebits.onepassword7",
        source: "ios-ancs",
        notRead: true,
        text: "",
      });

      // Perform a Negative notification action directly over the persistent D-Bus proxy
      const deviceId = "_org_bluez_hci0_dev_AA_BB_CC_DD_EE_FF";
      await subsystem.performAction(deviceId, msgUid, "negative");
      await waitFor(() => mockBluez.writesReceived.length >= 3, 3_000, "performAction WriteValue");

      // Prove ZERO busctl spawns & strictly ONE persistent Python worker across all writes!
      expect(spawnedPrograms).toEqual(["python3"]);
      expect(subsystem.status().busctlSpawnCount).toBe(0);
      expect(subsystem.status().workerStats?.workerSpawns).toBe(1);
      expect(subsystem.status().workerStats?.busctlSpawns).toBe(0);
      expect(subsystem.status().workerStats?.writeCalls).toBeGreaterThanOrEqual(3);

      // 4. Instant (< 50 ms) fail-closed handsOff gate suppresses notifications & refuses writes
      const writesBeforePause = mockBluez.writesReceived.length;
      const ciKillBudgetMs = process.env["CI"] || process.platform === "win32" ? 250 : 50;
      const t0 = performance.now();
      subsystem.setHandsOff(true);
      const pauseLatencyMs = performance.now() - t0;
      expect(pauseLatencyMs).toBeLessThan(ciKillBudgetMs);
      expect(subsystem.status().paused).toBe(true);
      expect(subsystem.status().state).toBe("paused");
      expect(subsystem.status().pauseReason).toBe("hands-off");
      expect(stateEvents.at(-1)).toMatchObject({
        state: "paused",
        paused: true,
        handsOff: true,
        pauseReason: "hands-off",
      });

      await expect(subsystem.performAction(deviceId, msgUid, "positive")).rejects.toThrow(
        /paused \(hands-off\)/i,
      );
      await expect(
        subsystem.manager.writeControlPoint(deviceId, Buffer.from([2, 1, 0, 0, 0, 0])),
      ).rejects.toThrow(/paused \(hands-off\)/i);

      const suppressedUid = 4103;
      await mockBluez.emitNotification(
        suppressedUid,
        encodeAncsNotificationSource({
          eventId: AncsEventId.Added,
          categoryId: AncsCategoryId.Social,
          notificationUid: suppressedUid,
        }),
        encodeAncsDataSourceResponse(suppressedUid, [
          { id: AncsNotificationAttributeId.AppIdentifier, value: "com.apple.MobileSMS" },
          { id: AncsNotificationAttributeId.Title, value: "Blocked" },
          { id: AncsNotificationAttributeId.Subtitle, value: "" },
          { id: AncsNotificationAttributeId.Message, value: "Must not arrive under handsOff" },
          { id: AncsNotificationAttributeId.Date, value: "20261208T183100" },
        ]),
      );
      await new Promise((r) => setTimeout(r, 80));
      expect(ingestedUids).not.toContain(suppressedUid);
      expect(mockBluez.writesReceived.length).toBe(writesBeforePause);

      // 5. Instant (< 50 ms) fail-closed locked gate suppresses notifications & refuses writes
      subsystem.setHandsOff(false);
      const tLock = performance.now();
      subsystem.setLocked(true);
      expect(performance.now() - tLock).toBeLessThan(ciKillBudgetMs);
      expect(subsystem.status().state).toBe("paused");
      expect(subsystem.status().pauseReason).toBe("locked");

      await expect(subsystem.performAction(deviceId, msgUid, "negative")).rejects.toThrow(
        /paused \(locked\)/i,
      );

      const lockedUid = 4104;
      await mockBluez.emitNotification(
        lockedUid,
        encodeAncsNotificationSource({
          eventId: AncsEventId.Added,
          categoryId: AncsCategoryId.Email,
          notificationUid: lockedUid,
        }),
        encodeAncsDataSourceResponse(lockedUid, [
          { id: AncsNotificationAttributeId.AppIdentifier, value: "com.apple.mobilemail" },
          { id: AncsNotificationAttributeId.Title, value: "Secret" },
          { id: AncsNotificationAttributeId.Subtitle, value: "" },
          { id: AncsNotificationAttributeId.Message, value: "Must not arrive while locked" },
          { id: AncsNotificationAttributeId.Date, value: "20261208T183200" },
        ]),
      );
      await new Promise((r) => setTimeout(r, 80));
      expect(ingestedUids).not.toContain(lockedUid);
      expect(mockBluez.writesReceived.length).toBe(writesBeforePause);

      // Unlocking restores normal ANCS notification ingestion
      subsystem.setLocked(false);
      expect(subsystem.status().state).toBe("active");
      const resumedUid = 4105;
      await mockBluez.emitNotification(
        resumedUid,
        encodeAncsNotificationSource({
          eventId: AncsEventId.Added,
          categoryId: AncsCategoryId.Social,
          notificationUid: resumedUid,
        }),
        encodeAncsDataSourceResponse(resumedUid, [
          { id: AncsNotificationAttributeId.AppIdentifier, value: "com.apple.MobileSMS" },
          { id: AncsNotificationAttributeId.Title, value: "Resumed" },
          { id: AncsNotificationAttributeId.Subtitle, value: "" },
          { id: AncsNotificationAttributeId.Message, value: "Back online" },
          { id: AncsNotificationAttributeId.Date, value: "20261208T183300" },
        ]),
      );
      await waitFor(() => ingestedUids.includes(resumedUid), 5_000, "resumed iOS notification");

      // 6. InterfacesRemoved cleanly hot-detaches the disconnecting iPhone
      await mockBluez.removeIphone();
      await waitFor(() => detachedPaths.length === 1, 5_000, "InterfacesRemoved hot-detach");
      expect(detachedPaths).toEqual(["/org/bluez/hci0/dev_AA_BB_CC_DD_EE_FF"]);
      expect(subsystem.status().activeSessions).toBe(0);

      // 7. Clean SIGTERM teardown with zero orphan worker processes
      const workerPid = subsystem.status().workerPid;
      expect(typeof workerPid).toBe("number");
      await subsystem.stop();
      expect(subsystem.status().running).toBe(false);
      expect(subsystem.status().transportMode).toBe("idle");
      expect(subsystem.status().workerPid).toBeNull();
      if (workerPid !== null) {
        expect(() => process.kill(workerPid, 0)).toThrow();
      }
    },
    testLimit(20_000),
  );

  it("drops and zeros partial buffered ANCS Data Source attribute bytes in RAM immediately on handsOff/lock", async () => {
    const hooks: {
      emitNotif?: (pkt: Buffer) => void;
      emitData?: (chunk: Buffer) => void;
    } = {};
    const writes: Buffer[] = [];

    const transport: AncsGattTransport = {
      deviceId: "virtual-ios-1",
      deviceName: "Test iPhone",
      writeControlPoint: async (buf) => {
        writes.push(Buffer.from(buf));
      },
      onNotificationSource: (cb) => {
        hooks.emitNotif = cb;
        return () => {
          hooks.emitNotif = undefined;
        };
      },
      onDataSource: (cb) => {
        hooks.emitData = cb;
        return () => {
          hooks.emitData = undefined;
        };
      },
    };

    const senses = new CompanionSenses({ notificationsEnabled: true });
    const manager = new BluezAncsManager({ senses });
    const session: AncsClientSession = manager.attachTransport(transport);

    const uid = 777;
    const fullResp = encodeAncsDataSourceResponse(uid, [
      { id: AncsNotificationAttributeId.AppIdentifier, value: "com.apple.MobileSMS" },
      { id: AncsNotificationAttributeId.Title, value: "Private" },
      { id: AncsNotificationAttributeId.Subtitle, value: "" },
      { id: AncsNotificationAttributeId.Message, value: "Sensitive partial payload" },
      { id: AncsNotificationAttributeId.Date, value: "20261208T190000" },
    ]);

    // Trigger notification and feed only the first half of the TLV response so bytes sit buffered in RAM
    hooks.emitNotif?.(
      encodeAncsNotificationSource({
        eventId: AncsEventId.Added,
        categoryId: AncsCategoryId.Social,
        notificationUid: uid,
      }),
    );
    await vi.waitFor(() => {
      expect(writes).toHaveLength(1);
    });

    hooks.emitData?.(fullResp.subarray(0, 20));
    expect(session.bufferedAttributeBytes).toBe(20);
    expect(session.pendingCount).toBe(1);

    // Engage handsOff -> buffered RAM is dropped & zeroed synchronously
    const t0 = performance.now();
    manager.setHandsOff(true);
    const handsOffBudgetMs = process.env["CI"] || process.platform === "win32" ? 250 : 50;
    expect(performance.now() - t0).toBeLessThan(handsOffBudgetMs);
    expect(session.bufferedAttributeBytes).toBe(0);
    expect(session.pendingCount).toBe(0);

    // Feeding remaining TLV bytes after handsOff must NEVER complete ingestion
    hooks.emitData?.(fullResp.subarray(20));
    expect(senses.deliveredNotifications()).toHaveLength(0);

    await manager.stop();
  });

  it("degrades gracefully without crashing when python3/dbus-python or BlueZ adapter is absent", async () => {
    const senses = new CompanionSenses({ notificationsEnabled: true });
    const events: BluezAncsStateEvent[] = [];

    // Case A: Missing python3 binary
    const missingPy = new BluezAncsManager({
      senses,
      pythonBinary: "/nonexistent/python3-missing-binary",
      onStateChange: (ev) => events.push(ev),
    });
    const resA = await missingPy.start();
    expect(resA.available).toBe(false);
    expect(missingPy.isRunning).toBe(false);
    expect(events.at(-1)?.state).toBe("unavailable");

    // Case B: Real private dbus-daemon with NO org.bluez service registered
    if (runLiveBus) {
      requirePythonDbus();
      const bus = await startPrivateBus();
      cleanups.push(() => bus.stop());
      const client = new PersistentDbusGattClient({
        bus: "session",
        busAddress: bus.address,
        adapterName: "hci0",
        advertise: false,
      });
      const resB = await client.start();
      expect(resB.available).toBe(false);
      expect(resB.code).toBe("bluez-unavailable");
      expect(client.isRunning).toBe(false);
      await client.stop();
    }
  });
});

// ============================================================================
// PART 2: Opt-In Macro-Transition Ambient Home Assistant Engine Tests
// ============================================================================

describe("Phase 6 C-7: Opt-In Macro-Transition Ambient Home Assistant Engine", () => {
  const SAMPLE_HA_JWT =
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJoYS10ZXN0LWxvbmdsaXZlZCIsImlhdCI6MTczMzY4MDAwMH0.s3cr3tS1gn4tur3T0k3nValue999";

  it("is strictly opt-in (default OFF), owner-only, rejects mood_turn strobing, and enforces macro precedence & >= 10 min debounce clamp", async () => {
    // 1. Default OFF
    const defaultEngine = new AmbientPresenceEngine();
    expect(defaultEngine.isEnabled).toBe(false);
    expect(defaultEngine.effectiveDebounceMs).toBe(AMBIENT_MIN_DEBOUNCE_MS);
    expect(defaultEngine.effectiveHysteresisMs).toBe(AMBIENT_DEFAULT_HYSTERESIS_MS);
    expect(AMBIENT_MIN_DEBOUNCE_MS).toBe(600_000);
    expect(AMBIENT_DEFAULT_HYSTERESIS_MS).toBe(30_000);

    const disabledRes = await defaultEngine.evaluateSignal({
      kind: "macro",
      actorRole: "owner",
      phonePresence: "home",
      gameActive: false,
      attentionState: "active",
    });
    expect(disabledRes).toMatchObject({ triggered: false, reason: "disabled" });

    // 2. Hard clamp on debounceMs (< 10 min is clamped to 600_000 ms)
    expect(clampAmbientDebounceMs(1_000)).toBe(AMBIENT_MIN_DEBOUNCE_MS);
    expect(clampAmbientDebounceMs(0)).toBe(AMBIENT_MIN_DEBOUNCE_MS);
    expect(clampAmbientDebounceMs(-5000)).toBe(AMBIENT_MIN_DEBOUNCE_MS);
    expect(clampAmbientDebounceMs(15 * 60 * 1000)).toBe(15 * 60 * 1000);

    // 3. Deterministic macro-state precedence: away > gaming > focus > welcome_home
    expect(
      deriveAmbientMacroState({
        phonePresence: "away",
        gameActive: true,
        attentionState: "focus",
      }),
    ).toBe("away");
    expect(
      deriveAmbientMacroState({
        phonePresence: "home",
        gameActive: true,
        attentionState: "focus",
      }),
    ).toBe("gaming");
    expect(
      deriveAmbientMacroState({
        phonePresence: "home",
        gameActive: false,
        attentionState: "focus",
      }),
    ).toBe("focus");
    expect(
      deriveAmbientMacroState({
        phonePresence: "home",
        gameActive: false,
        attentionState: "active",
      }),
    ).toBe("welcome_home");

    // 4. Owner-only configuration mutation: member is rejected
    const memberCfg = defaultEngine.configure({ enabled: true }, "member");
    expect(memberCfg.ok).toBe(false);
    expect(defaultEngine.isEnabled).toBe(false);
  });

  it("fires live pinned-HTTPS /api/services/scene/turn_on across macro transitions, rejects mood_turn & member role, and enforces exact 30s hysteresis + 10-minute debounce boundaries", async () => {
    const ha = await startMockHomeAssistantHttpsServer();
    let nowMs = 1_000_000;

    const engine = new AmbientPresenceEngine({
      enabled: true,
      homeAssistantUrl: ha.url,
      certSha256: ha.certPin,
      debounceMs: 5_000, // Deliberately tiny -> MUST be clamped to >= 10 min (600_000 ms)!
      hysteresisMs: AMBIENT_DEFAULT_HYSTERESIS_MS,
      scenes: {
        welcome_home: "scene.welcome_home",
        focus: "scene.deep_focus",
        gaming: "scene.battle_station",
        away: "scene.all_off_away",
      },
      getToken: async () => SAMPLE_HA_JWT,
      now: () => nowMs,
    });

    expect(engine.effectiveDebounceMs).toBe(AMBIENT_MIN_DEBOUNCE_MS);

    // Status object MUST NEVER leak the Bearer token
    expect(JSON.stringify(engine.status())).not.toContain(SAMPLE_HA_JWT);

    // 1. Per-turn mood events are ALWAYS rejected (ZERO mood strobing!)
    const moodRes = await engine.evaluateSignal({
      kind: "mood_turn",
      mood: "excited",
      actorRole: "owner",
    });
    expect(moodRes).toMatchObject({ triggered: false, reason: "mood-strobing-forbidden" });
    expect(ha.requests).toHaveLength(0);

    // 2. Household member role is ALWAYS rejected
    const memberRes = await engine.evaluateSignal({
      kind: "macro",
      role: "member",
      phonePresence: "home",
      gameActive: false,
      attentionState: "active",
    });
    expect(memberRes).toMatchObject({ triggered: false, reason: "owner-only" });
    expect(ha.requests).toHaveLength(0);

    // 3. Hysteresis stability (30 s): oscillating signals reset hysteresis and fire 0 requests
    const r1 = await engine.evaluateSignal({
      kind: "macro",
      actorRole: "owner",
      phonePresence: "home",
      gameActive: false,
      attentionState: "active",
      ancsConnected: true,
    });
    expect(r1).toMatchObject({
      triggered: false,
      reason: "hysteresis-pending",
      targetState: "welcome_home",
      remainingHysteresisMs: 30_000,
    });

    // Oscillate to gaming at +15s -> resets hysteresis!
    nowMs += 15_000;
    const rOsc = await engine.evaluateSignal({
      kind: "macro",
      actorRole: "owner",
      phonePresence: "home",
      gameActive: true,
      attentionState: "active",
    });
    expect(rOsc).toMatchObject({
      triggered: false,
      reason: "hysteresis-pending",
      targetState: "gaming",
      remainingHysteresisMs: 30_000,
    });

    // Settle on welcome_home at +15s (t = 1_030_000) -> starts fresh 30s window
    nowMs += 15_000;
    const rStartWelcome = await engine.evaluateSignal({
      kind: "macro",
      actorRole: "owner",
      phonePresence: "home",
      gameActive: false,
      attentionState: "active",
    });
    expect(rStartWelcome).toMatchObject({ triggered: false, reason: "hysteresis-pending" });

    // At +29,999ms: still 1ms short of hysteresis stability
    nowMs += 29_999;
    const rAlmostStable = await engine.evaluateSignal({
      kind: "macro",
      actorRole: "owner",
      phonePresence: "home",
      gameActive: false,
      attentionState: "active",
    });
    expect(rAlmostStable).toMatchObject({
      triggered: false,
      reason: "hysteresis-pending",
      remainingHysteresisMs: 1,
    });
    expect(ha.requests).toHaveLength(0);

    // At +30,000ms: stable -> fires scene.welcome_home over live pinned HTTPS!
    nowMs += 1;
    const rWelcome = await engine.evaluateSignal({
      kind: "macro",
      actorRole: "owner",
      phonePresence: "home",
      gameActive: false,
      attentionState: "active",
      ancsConnected: true,
    });
    expect(rWelcome).toMatchObject({
      triggered: true,
      reason: "triggered",
      targetState: "welcome_home",
      currentState: "welcome_home",
      sceneId: "scene.welcome_home",
      statusCode: 200,
      endpointMode: "lan",
    });
    expect(ha.requests).toHaveLength(1);
    expect(ha.requests[0]).toMatchObject({
      method: "POST",
      url: AMBIENT_HA_SCENE_TURN_ON_PATH,
      authorization: `Bearer ${SAMPLE_HA_JWT}`,
      bodyJson: { entity_id: "scene.welcome_home" },
    });

    // 4. Rapid transition within < 10 min is strictly blocked by debounce!
    const trigger1At = nowMs;
    nowMs = trigger1At + 60_000; // +1 min: propose gaming
    await engine.evaluateSignal({
      kind: "macro",
      actorRole: "owner",
      phonePresence: "home",
      gameActive: true,
      attentionState: "active",
    });
    nowMs = trigger1At + 90_000; // +1.5 min: stable for 30s, but still < 10 min debounce
    const debouncedEarly = await engine.evaluateSignal({
      kind: "macro",
      actorRole: "owner",
      phonePresence: "home",
      gameActive: true,
      attentionState: "active",
    });
    expect(debouncedEarly).toMatchObject({
      triggered: false,
      reason: "debounced",
      targetState: "gaming",
      currentState: "welcome_home",
      remainingDebounceMs: 510_000,
    });

    // At 599,999ms (1 ms shy of 10 min): STILL blocked!
    nowMs = trigger1At + AMBIENT_MIN_DEBOUNCE_MS - 1;
    const debouncedEdge = await engine.evaluateSignal({
      kind: "macro",
      actorRole: "owner",
      phonePresence: "home",
      gameActive: true,
      attentionState: "active",
    });
    expect(debouncedEdge).toMatchObject({
      triggered: false,
      reason: "debounced",
      remainingDebounceMs: 1,
    });
    expect(ha.requests).toHaveLength(1);

    // At exact 600,000ms (10 min): triggers scene.battle_station!
    nowMs = trigger1At + AMBIENT_MIN_DEBOUNCE_MS;
    const rGaming = await engine.evaluateSignal({
      kind: "macro",
      actorRole: "owner",
      phonePresence: "home",
      gameActive: true,
      attentionState: "active",
    });
    expect(rGaming).toMatchObject({
      triggered: true,
      reason: "triggered",
      currentState: "gaming",
      sceneId: "scene.battle_station",
    });

    // Transition through remaining macro states (focus, away) after >= 10 min each
    const statesToVerify: Array<{
      input: { phonePresence: "home" | "away"; gameActive: boolean; attentionState: "focus" | "idle" | "active" };
      expectedState: AmbientMacroState;
      expectedScene: string;
    }> = [
      {
        input: { phonePresence: "home", gameActive: false, attentionState: "focus" },
        expectedState: "focus",
        expectedScene: "scene.deep_focus",
      },
      {
        input: { phonePresence: "away", gameActive: false, attentionState: "idle" },
        expectedState: "away",
        expectedScene: "scene.all_off_away",
      },
    ];

    for (const step of statesToVerify) {
      nowMs += AMBIENT_MIN_DEBOUNCE_MS;
      await engine.evaluateSignal({ kind: "macro", actorRole: "owner", ...step.input });
      nowMs += AMBIENT_DEFAULT_HYSTERESIS_MS;
      const res = await engine.evaluateSignal({ kind: "macro", actorRole: "owner", ...step.input });
      expect(res).toMatchObject({
        triggered: true,
        currentState: step.expectedState,
        sceneId: step.expectedScene,
      });
    }

    expect(ha.requests.map((r) => r.bodyJson?.["entity_id"])).toEqual([
      "scene.welcome_home",
      "scene.battle_station",
      "scene.deep_focus",
      "scene.all_off_away",
    ]);
  });

  it("strictly enforces scene.* allowlist and rejects dangerous entities, SSRF/public/metadata/Funnel hosts, and DNS rebinding", async () => {
    // 1. Strict scene.* allowlist
    expect(AMBIENT_HA_SCENE_ID_RE.test("scene.cozy_evening_1")).toBe(true);
    for (const badEntity of [
      "lock.front_door",
      "alarm_control_panel.home",
      "switch.garage_opener",
      "shell_command.exec",
      "script.unlock_house",
      "scene.ok/../lock.front_door",
      "scene.UPPERCASE",
      "scene.",
      `scene.${"a".repeat(65)}`,
      "scene.bad space",
    ]) {
      expect(validateAmbientSceneId(badEntity).ok).toBe(false);
    }

    const engine = new AmbientPresenceEngine({
      enabled: true,
      homeAssistantUrl: "https://127.0.0.1:8123",
    });
    expect(
      engine.configure({ scenes: { gaming: "lock.front_door" } }, "owner").ok,
    ).toBe(false);
    expect(
      engine.configure({ scenes: { away: "shell_command.exec" } }, "owner").ok,
    ).toBe(false);

    // 2. Endpoint SSRF validation (public, cloud metadata, link-local, unpinned/HTTP Tailscale)
    const samplePin = "A".repeat(64);
    expect(validateHomeAssistantEndpoint("https://8.8.8.8:8123", samplePin)).toMatchObject({
      ok: false,
      code: "disallowed-host",
    });
    expect(validateHomeAssistantEndpoint("https://169.254.169.254:8123", samplePin)).toMatchObject({
      ok: false,
      code: "disallowed-host",
    });
    expect(validateHomeAssistantEndpoint("https://[fe80::1]:8123", samplePin)).toMatchObject({
      ok: false,
      code: "disallowed-host",
    });
    expect(validateHomeAssistantEndpoint("https://example.com:8123", samplePin)).toMatchObject({
      ok: false,
      code: "disallowed-host",
    });
    expect(validateHomeAssistantEndpoint("http://ha.tail1234.ts.net:8123", samplePin)).toMatchObject({
      ok: false,
      code: "insecure-tailscale-http",
    });
    expect(validateHomeAssistantEndpoint("https://ha.tail1234.ts.net:8123")).toMatchObject({
      ok: false,
      code: "missing-tailscale-pin",
    });
    expect(validateHomeAssistantEndpoint("http://127.0.0.1:8123", samplePin)).toMatchObject({
      ok: false,
      code: "tls-pin-on-http",
    });
    expect(validateHomeAssistantEndpoint("https://user:pass@127.0.0.1:8123")).toMatchObject({
      ok: false,
      code: "forbidden-url-parts",
    });
    expect(isStrictPrivateLanOrLoopbackIp("169.254.169.254")).toBe(false);
    expect(isStrictPrivateLanOrLoopbackIp("fe80::1")).toBe(false);
    expect(isStrictPrivateLanOrLoopbackIp("192.168.1.42")).toBe(true);
    expect(isStrictPrivateLanOrLoopbackIp("127.0.0.1")).toBe(true);

    // 3. DNS rebinding / metadata IP on *.local host is blocked before dialing
    const lanRebindEngine = new AmbientPresenceEngine({
      enabled: true,
      homeAssistantUrl: "https://homeassistant.local:8123",
      certSha256: samplePin,
      hysteresisMs: 0,
      scenes: { gaming: "scene.gaming" },
      getToken: async () => SAMPLE_HA_JWT,
      lookupAll: async () => [
        { address: "192.168.1.10", family: 4 },
        { address: "169.254.169.254", family: 4 },
      ],
    });
    const rebindRes = await lanRebindEngine.evaluateSignal({
      kind: "macro",
      actorRole: "owner",
      phonePresence: "home",
      gameActive: true,
      attentionState: "active",
    });
    expect(rebindRes.triggered).toBe(false);
    expect(rebindRes.reason).toBe("dispatch-failed");
    expect(rebindRes.error).toMatch(/disallowed non-private|169\.254\.169\.254/i);
    expect(rebindRes.error).not.toContain(SAMPLE_HA_JWT);

    // 4. Tailscale Funnel public IP returned for *.ts.net is blocked before dialing
    const funnelEngine = new AmbientPresenceEngine({
      enabled: true,
      homeAssistantUrl: "https://homeassistant.tail42ab.ts.net:8123",
      certSha256: samplePin,
      hysteresisMs: 0,
      scenes: { gaming: "scene.gaming" },
      getToken: async () => SAMPLE_HA_JWT,
      lookupAll: async () => [{ address: "198.51.100.42", family: 4 }],
    });
    const funnelRes = await funnelEngine.evaluateSignal({
      kind: "macro",
      actorRole: "owner",
      phonePresence: "home",
      gameActive: true,
      attentionState: "active",
    });
    expect(funnelRes.triggered).toBe(false);
    expect(funnelRes.reason).toBe("dispatch-failed");
    expect(funnelRes.error).toMatch(/non-Tailscale|Funnel/i);
  });

  it("flushes ZERO HTTP bytes to a live raw TLS MITM server (both LAN & pinned Tailscale *.ts.net) and succeeds over pinned Tailscale on matching pin", async () => {
    const mitm12 = await startRawTlsMitmServer({ maxVersion: "TLSv1.2" });
    const mitm13 = await startRawTlsMitmServer();
    const wrongPin12 = flipPinHex(mitm12.certPin);
    const wrongPin13 = flipPinHex(mitm13.certPin);

    // 1. Local loopback HTTPS with mismatched pin -> 0 HTTP bytes flushed to MITM (TLS 1.2)
    const lanMitmEngine = new AmbientPresenceEngine({
      enabled: true,
      homeAssistantUrl: `https://127.0.0.1:${mitm12.port}`,
      certSha256: wrongPin12,
      hysteresisMs: 0,
      scenes: { focus: "scene.focus" },
      getToken: async () => SAMPLE_HA_JWT,
    });
    const lanRes = await lanMitmEngine.evaluateSignal({
      kind: "macro",
      actorRole: "owner",
      phonePresence: "home",
      gameActive: false,
      attentionState: "focus",
    });
    expect(lanRes.triggered).toBe(false);
    expect(lanRes.reason).toBe("dispatch-failed");
    expect(lanRes.error).toMatch(/TLS fingerprint mismatch/i);
    expect(lanRes.error).not.toContain(SAMPLE_HA_JWT);

    // 2. Pinned Tailscale *.ts.net HTTPS with mismatched pin -> 0 HTTP bytes flushed to MITM (TLS 1.3)
    const tsMitmEngine = new AmbientPresenceEngine({
      enabled: true,
      homeAssistantUrl: `https://homeassistant.tail42ab.ts.net:${mitm13.port}`,
      certSha256: wrongPin13,
      hysteresisMs: 0,
      scenes: { gaming: "scene.gaming" },
      getToken: async () => SAMPLE_HA_JWT,
      lookupAll: async () => [{ address: "100.77.88.9", family: 4 }],
      tailscaleCreateConnection: () =>
        tlsConnect({
          host: "127.0.0.1",
          port: mitm13.port,
          rejectUnauthorized: false,
        }),
    });
    const tsRes = await tsMitmEngine.evaluateSignal({
      kind: "macro",
      actorRole: "owner",
      phonePresence: "home",
      gameActive: true,
      attentionState: "active",
    });
    expect(tsRes.triggered).toBe(false);
    expect(tsRes.reason).toBe("dispatch-failed");
    expect(tsRes.error).toMatch(/TLS fingerprint mismatch/i);
    expect(tsRes.error).not.toContain(SAMPLE_HA_JWT);

    await new Promise((r) => setTimeout(r, 40));
    expect(mitm12.getConnectionCount()).toBe(1);
    expect(mitm12.getHandshakeCount()).toBe(1);
    expect(mitm12.getReceivedBytes()).toBe(0);
    expect(mitm12.getReceivedText()).toBe("");
    expect(mitm13.getConnectionCount()).toBe(1);
    expect(mitm13.getReceivedBytes()).toBe(0);
    expect(mitm13.getReceivedText()).toBe("");

    // 3. Matching Tailscale *.ts.net pin succeeds via requestPinnedTailscaleHttps
    const ha = await startMockHomeAssistantHttpsServer();
    const tsGoodEngine = new AmbientPresenceEngine({
      enabled: true,
      homeAssistantUrl: `https://homeassistant.tail42ab.ts.net:${ha.port}`,
      certSha256: ha.certPin,
      hysteresisMs: 0,
      scenes: { away: "scene.away_mode" },
      getToken: async () => SAMPLE_HA_JWT,
      lookupAll: async () => [{ address: "100.77.88.9", family: 4 }],
      tailscaleCreateConnection: () =>
        tlsConnect({
          host: "127.0.0.1",
          port: ha.port,
          rejectUnauthorized: false,
        }),
    });
    const tsOk = await tsGoodEngine.evaluateSignal({
      kind: "macro",
      actorRole: "owner",
      phonePresence: "away",
      gameActive: false,
      attentionState: "idle",
    });
    expect(tsOk).toMatchObject({
      triggered: true,
      endpointMode: "tailscale",
      sceneId: "scene.away_mode",
      statusCode: 200,
    });
    expect(ha.requests).toHaveLength(1);
    expect(ha.requests[0]).toMatchObject({
      method: "POST",
      url: AMBIENT_HA_SCENE_TURN_ON_PATH,
      authorization: `Bearer ${SAMPLE_HA_JWT}`,
      bodyJson: { entity_id: "scene.away_mode" },
    });
  });

  it("aborts an in-flight HTTPS Home Assistant dispatch in < 50 ms on setHandsOff(true) and setLocked(true)", async () => {
    let resolveReceived!: () => void;
    let requestArrived = new Promise<void>((r) => {
      resolveReceived = r;
    });

    const slowHa = await startMockHomeAssistantHttpsServer({
      hangForever: true,
      onRequestReceived: () => resolveReceived(),
    });

    const engine = new AmbientPresenceEngine({
      enabled: true,
      homeAssistantUrl: slowHa.url,
      certSha256: slowHa.certPin,
      hysteresisMs: 0,
      requestTimeoutMs: 10_000,
      scenes: {
        gaming: "scene.gaming",
        focus: "scene.focus",
      },
      getToken: async () => SAMPLE_HA_JWT,
    });

    // 1. Abort in-flight dispatch with setHandsOff(true) in < 50 ms
    const inFlightHandsOff = engine.evaluateSignal({
      kind: "macro",
      actorRole: "owner",
      phonePresence: "home",
      gameActive: true,
      attentionState: "active",
    });
    await requestArrived;

    const tHandsOff = performance.now();
    engine.setHandsOff(true);
    const handsOffResult = await inFlightHandsOff;
    const handsOffKillMs = performance.now() - tHandsOff;

    const ciAbortBudgetMs = process.env["CI"] || process.platform === "win32" ? 250 : 50;
    expect(handsOffKillMs).toBeLessThan(ciAbortBudgetMs);
    expect(handsOffResult).toMatchObject({
      triggered: false,
      reason: "hands-off",
      aborted: true,
    });

    // Subsequent signals while handsOff fail closed immediately
    const blockedHandsOff = await engine.evaluateSignal({
      kind: "macro",
      actorRole: "owner",
      phonePresence: "home",
      gameActive: false,
      attentionState: "focus",
    });
    expect(blockedHandsOff).toMatchObject({ triggered: false, reason: "hands-off" });

    // 2. Abort in-flight dispatch with setLocked(true) in < 50 ms
    engine.setHandsOff(false);
    requestArrived = new Promise<void>((r) => {
      resolveReceived = r;
    });
    const inFlightLocked = engine.evaluateSignal({
      kind: "macro",
      actorRole: "owner",
      phonePresence: "home",
      gameActive: false,
      attentionState: "focus",
    });
    await requestArrived;

    const tLock = performance.now();
    engine.setLocked(true);
    const lockedResult = await inFlightLocked;
    const lockKillMs = performance.now() - tLock;

    expect(lockKillMs).toBeLessThan(ciAbortBudgetMs);
    expect(lockedResult).toMatchObject({
      triggered: false,
      reason: "locked",
      aborted: true,
    });
  });

  it("blocks concurrent overlapping evaluateSignal() calls so parallel callers can NEVER bypass >= 10 min debounce", async () => {
    const ha = await startMockHomeAssistantHttpsServer();
    const nowMs = 2_000_000;
    const engine = new AmbientPresenceEngine({
      enabled: true,
      homeAssistantUrl: ha.url,
      certSha256: ha.certPin,
      hysteresisMs: 0,
      scenes: {
        gaming: "scene.battle_station",
        focus: "scene.deep_focus",
      },
      getToken: async () => {
        // Yield briefly to widen concurrency window across Promise.all
        await new Promise((r) => setTimeout(r, 20));
        return SAMPLE_HA_JWT;
      },
      now: () => nowMs,
    });

    const [first, second] = await Promise.all([
      engine.evaluateSignal({
        kind: "macro",
        actorRole: "owner",
        phonePresence: "home",
        gameActive: true,
        attentionState: "active",
      }),
      engine.evaluateSignal({
        kind: "macro",
        actorRole: "owner",
        phonePresence: "home",
        gameActive: false,
        attentionState: "focus",
      }),
    ]);

    expect(ha.requests).toHaveLength(1);
    expect(first).toMatchObject({
      triggered: true,
      reason: "triggered",
      currentState: "gaming",
      sceneId: "scene.battle_station",
    });
    expect(second).toMatchObject({
      triggered: false,
      reason: "dispatch-in-flight",
      targetState: "focus",
    });

    // Follow-up immediately after completion must still be debounced (< 10 min)
    const after = await engine.evaluateSignal({
      kind: "macro",
      actorRole: "owner",
      phonePresence: "home",
      gameActive: false,
      attentionState: "focus",
    });
    expect(after).toMatchObject({
      triggered: false,
      reason: "debounced",
      remainingDebounceMs: AMBIENT_MIN_DEBOUNCE_MS,
    });
    expect(ha.requests).toHaveLength(1);
  });

  it("aborts hanging .local LAN and *.ts.net Tailscale DNS lookups in < 50 ms on setHandsOff(true) and setLocked(true)", async () => {
    const samplePin = "B".repeat(64);
    const hangingLookup = () => new Promise<never>(() => undefined);

    // 1. Hanging .local LAN DNS aborted by setHandsOff(true) in < 50 ms
    const lanDnsEngine = new AmbientPresenceEngine({
      enabled: true,
      homeAssistantUrl: "https://homeassistant.local:8123",
      certSha256: samplePin,
      hysteresisMs: 0,
      scenes: { focus: "scene.focus" },
      getToken: async () => SAMPLE_HA_JWT,
      lookupAll: hangingLookup,
    });
    const lanPending = lanDnsEngine.evaluateSignal({
      kind: "macro",
      actorRole: "owner",
      phonePresence: "home",
      gameActive: false,
      attentionState: "focus",
    });
    await new Promise((r) => setTimeout(r, 10));
    const ciDnsKillBudgetMs = process.env["CI"] || process.platform === "win32" ? 250 : 50;
    const tLan = performance.now();
    lanDnsEngine.setHandsOff(true);
    const lanRes = await lanPending;
    expect(performance.now() - tLan).toBeLessThan(ciDnsKillBudgetMs);
    expect(lanRes).toMatchObject({ triggered: false, reason: "hands-off", aborted: true });

    // 2. Hanging Tailscale *.ts.net DNS aborted by setLocked(true)
    const tsDnsEngine = new AmbientPresenceEngine({
      enabled: true,
      homeAssistantUrl: "https://ha.tail42ab.ts.net:8123",
      certSha256: samplePin,
      hysteresisMs: 0,
      scenes: { gaming: "scene.gaming" },
      getToken: async () => SAMPLE_HA_JWT,
      lookupAll: hangingLookup,
    });
    const tsPending = tsDnsEngine.evaluateSignal({
      kind: "macro",
      actorRole: "owner",
      phonePresence: "home",
      gameActive: true,
      attentionState: "active",
    });
    await new Promise((r) => setTimeout(r, 10));
    const tTs = performance.now();
    tsDnsEngine.setLocked(true);
    const tsRes = await tsPending;
    expect(performance.now() - tTs).toBeLessThan(ciDnsKillBudgetMs);
    expect(tsRes).toMatchObject({ triggered: false, reason: "locked", aborted: true });
  });

  it("exports keyring secret constant, redaction helpers, and unified createP6AmbientAndAncsSubsystems factory", async () => {
    expect(AMBIENT_HA_SECRET_KEY).toBe("ambientPresence.homeAssistantToken");
    expect(AMBIENT_HA_REDACTION_PATTERNS.length).toBeGreaterThanOrEqual(4);
    expect(AMBIENT_HA_FORBIDDEN_BUNDLE_FIELDS).toContain("homeAssistantToken");

    const sampleLog = [
      `{"ambientPresence.homeAssistantToken": "${SAMPLE_HA_JWT}"}`,
      `homeAssistantToken=${SAMPLE_HA_JWT}`,
      `Authorization: Bearer ${SAMPLE_HA_JWT}`,
      `raw jwt leaked: ${SAMPLE_HA_JWT}`,
    ].join("\n");
    const redacted = redactAmbientHaSecrets(sampleLog);
    expect(redacted).not.toContain(SAMPLE_HA_JWT);
    expect(redacted).toContain("[redacted-ha-secret]");

    // Unified 5-line runtime factory propagates handsOff & locked to BOTH ANCS and Ambient HA
    const senses = new CompanionSenses({ notificationsEnabled: true });
    const combined = createP6AmbientAndAncsSubsystems({
      senses,
      ambient: {
        enabled: true,
        homeAssistantUrl: "https://127.0.0.1:8123",
        scenes: { gaming: "scene.gaming" },
      },
    });
    expect(combined.status().ancs.paused).toBe(false);
    expect(combined.status().ambient.paused).toBe(false);

    const t0 = performance.now();
    combined.setHandsOff(true);
    expect(performance.now() - t0).toBeLessThan(50);
    expect(combined.status().ancs.handsOff).toBe(true);
    expect(combined.status().ambient.handsOff).toBe(true);

    combined.setHandsOff(false);
    combined.setLocked(true);
    expect(combined.status().ancs.locked).toBe(true);
    expect(combined.status().ambient.locked).toBe(true);

    await combined.stop();
  });
});
