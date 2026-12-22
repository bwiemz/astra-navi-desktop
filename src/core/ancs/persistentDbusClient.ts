import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { ANCS_SERVICE_UUID_UPPER } from "./protocol.ts";
import type {
  DbusBusKind,
  ManagedObjectsTree,
  PersistentDbusClientStats,
  PersistentDbusGattClientOptions,
  PersistentDbusStartResult,
} from "./types.ts";

const DBUS_OBJECT_PATH_RE = /^\/(?:[A-Za-z0-9_]+(?:\/[A-Za-z0-9_]+)*)?$/;
const DBUS_SERVICE_NAME_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_WORKER_IPC_LINE_BYTES = 2 * 1024 * 1024;

/**
 * Single long-lived Python3 `dbus` + `gi.repository.GLib` NDJSON GATT worker script.
 * - Subscribes to `InterfacesAdded`, `InterfacesRemoved`, and `PropertiesChanged` BEFORE
 *   calling `GetManagedObjects` (eliminates startup race conditions).
 * - Executes `StartNotify`, `StopNotify`, `WriteValue`, and `GetManagedObjects` over persistent
 *   D-Bus proxies (ZERO per-write `busctl` subprocesses!).
 * - Handles `SIGTERM` / `SIGINT` / stdin EOF cleanly with zero orphan processes.
 */
const PERSISTENT_DBUS_GATT_WORKER_PY = [
  "import argparse, base64, json, os, signal, sys",
  "parser = argparse.ArgumentParser()",
  "parser.add_argument('--bus', choices=['system', 'session'], default='system')",
  "parser.add_argument('--bus-address', default='')",
  "parser.add_argument('--service', default='org.bluez')",
  "parser.add_argument('--adapter', default='/org/bluez/hci0')",
  "parser.add_argument('--advertise', action='store_true')",
  "parser.add_argument('--local-name', default='Astra Navi')",
  "parser.add_argument('--solicit-uuid', default='7905F431-B5CE-4E99-A40F-4B1E122D00D0')",
  "args = parser.parse_args()",
  "",
  "def emit(obj):",
  "    try:",
  "        sys.stdout.write(json.dumps(obj, separators=(',', ':')) + '\\n')",
  "        sys.stdout.flush()",
  "    except Exception:",
  "        pass",
  "",
  "try:",
  "    import dbus",
  "    import dbus.bus",
  "    import dbus.service",
  "    import dbus.mainloop.glib",
  "    from gi.repository import GLib",
  "except Exception as exc:",
  "    emit({'type': 'unavailable', 'code': 'missing-python-dbus', 'dbusReachable': False, 'reason': f'Python dbus/GLib bindings unavailable: {exc}'})",
  "    sys.exit(0)",
  "",
  "def to_json_val(val, depth=0):",
  "    if depth > 8:",
  "        return str(val)",
  "    if isinstance(val, (bool, dbus.Boolean)):",
  "        return bool(val)",
  "    if isinstance(val, (int, dbus.Byte, dbus.Int16, dbus.UInt16, dbus.Int32, dbus.UInt32, dbus.Int64, dbus.UInt64)):",
  "        return int(val)",
  "    if isinstance(val, (float, dbus.Double)):",
  "        return float(val)",
  "    if isinstance(val, (str, dbus.String, dbus.ObjectPath, dbus.Signature)):",
  "        return str(val)",
  "    if isinstance(val, (dict, dbus.Dictionary)):",
  "        return {str(k): to_json_val(v, depth + 1) for k, v in val.items()}",
  "    if isinstance(val, (list, tuple, dbus.Array, dbus.Struct)):",
  "        return [to_json_val(item, depth + 1) for item in val]",
  "    return str(val)",
  "",
  "dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)",
  "try:",
  "    if args.bus_address:",
  "        bus = dbus.bus.BusConnection(args.bus_address)",
  "    elif args.bus == 'session':",
  "        bus = dbus.SessionBus()",
  "    else:",
  "        bus = dbus.SystemBus()",
  "except Exception as exc:",
  "    emit({'type': 'unavailable', 'code': 'dbus-connect-failed', 'dbusReachable': False, 'reason': f'Failed to connect to D-Bus ({args.bus}): {exc}'})",
  "    sys.exit(0)",
  "",
  "loop = GLib.MainLoop()",
  "char_proxies = {}",
  "ad_registered = False",
  "ad_obj = None",
  "ad_path = '/app/astranavi/ancs_ad0'",
  "",
  "def get_char_iface(path):",
  "    iface = char_proxies.get(path)",
  "    if iface is None:",
  "        obj = bus.get_object(args.service, path, introspect=False)",
  "        iface = dbus.Interface(obj, 'org.bluez.GattCharacteristic1')",
  "        char_proxies[path] = iface",
  "    return iface",
  "",
  "def on_interfaces_added(object_path, interfaces_and_properties):",
  "    try:",
  "        emit({'type': 'interfaces_added', 'path': str(object_path), 'interfaces': to_json_val(interfaces_and_properties)})",
  "    except Exception as exc:",
  "        emit({'type': 'error', 'error': str(exc)})",
  "",
  "def on_interfaces_removed(object_path, interfaces):",
  "    try:",
  "        path_str = str(object_path)",
  "        iface_list = [str(i) for i in interfaces]",
  "        if 'org.bluez.GattCharacteristic1' in iface_list:",
  "            char_proxies.pop(path_str, None)",
  "        for existing in list(char_proxies.keys()):",
  "            if existing == path_str or existing.startswith(path_str + '/'):",
  "                char_proxies.pop(existing, None)",
  "        emit({'type': 'interfaces_removed', 'path': path_str, 'interfaces': iface_list})",
  "    except Exception as exc:",
  "        emit({'type': 'error', 'error': str(exc)})",
  "",
  "def on_properties_changed(iface, changed, invalidated, path=None):",
  "    try:",
  "        if str(iface) != 'org.bluez.GattCharacteristic1':",
  "            return",
  "        if 'Value' not in changed:",
  "            return",
  "        raw = bytes(int(b) & 0xff for b in changed['Value'])",
  "        if not raw:",
  "            return",
  "        emit({'type': 'characteristic_value', 'path': str(path or ''), 'valueBase64': base64.b64encode(raw).decode('ascii')})",
  "    except Exception as exc:",
  "        emit({'type': 'error', 'error': str(exc)})",
  "",
  "# Subscribe to ObjectManager + PropertiesChanged signals BEFORE initial enumeration.",
  "bus.add_signal_receiver(on_interfaces_added, signal_name='InterfacesAdded', dbus_interface='org.freedesktop.DBus.ObjectManager', bus_name=args.service)",
  "bus.add_signal_receiver(on_interfaces_removed, signal_name='InterfacesRemoved', dbus_interface='org.freedesktop.DBus.ObjectManager', bus_name=args.service)",
  "bus.add_signal_receiver(on_properties_changed, signal_name='PropertiesChanged', dbus_interface='org.freedesktop.DBus.Properties', bus_name=args.service, path_keyword='path')",
  "",
  "try:",
  "    root_obj = bus.get_object(args.service, '/', introspect=False)",
  "    obj_mgr = dbus.Interface(root_obj, 'org.freedesktop.DBus.ObjectManager')",
  "    raw_objects = obj_mgr.GetManagedObjects()",
  "except Exception as exc:",
  "    emit({'type': 'unavailable', 'code': 'bluez-unavailable', 'dbusReachable': True, 'reason': f'BlueZ ObjectManager unreachable ({exc})'})",
  "    sys.exit(0)",
  "",
  "objects_json = to_json_val(raw_objects)",
  "if args.adapter not in objects_json:",
  "    emit({'type': 'unavailable', 'code': 'adapter-missing', 'dbusReachable': True, 'reason': f'BlueZ D-Bus is reachable, but {args.adapter} was not found.'})",
  "    sys.exit(0)",
  "",
  "if args.advertise:",
  "    try:",
  "        class AncsAd(dbus.service.Object):",
  "            def __init__(self, conn, path):",
  "                super().__init__(conn, path)",
  "            @dbus.service.method('org.freedesktop.DBus.Properties', in_signature='s', out_signature='a{sv}')",
  "            def GetAll(self, iface):",
  "                if iface != 'org.bluez.LEAdvertisement1':",
  "                    return {}",
  "                return {",
  "                    'Type': 'peripheral',",
  "                    'LocalName': args.local_name,",
  "                    'SolicitUUIDs': dbus.Array([args.solicit_uuid], signature='s'),",
  "                    'Discoverable': dbus.Boolean(True),",
  "                }",
  "            @dbus.service.method('org.bluez.LEAdvertisement1')",
  "            def Release(self):",
  "                pass",
  "        ad_obj = AncsAd(bus, ad_path)",
  "        ad_mgr = dbus.Interface(bus.get_object(args.service, args.adapter, introspect=False), 'org.bluez.LEAdvertisingManager1')",
  "        ad_mgr.RegisterAdvertisement(dbus.ObjectPath(ad_path), dbus.Dictionary({}, signature='sv'), reply_handler=lambda: None, error_handler=lambda _e: None)",
  "        ad_registered = True",
  "    except Exception:",
  "        ad_registered = False",
  "",
  "def cleanup_and_quit(*_args):",
  "    if ad_registered:",
  "        try:",
  "            ad_mgr = dbus.Interface(bus.get_object(args.service, args.adapter, introspect=False), 'org.bluez.LEAdvertisingManager1')",
  "            ad_mgr.UnregisterAdvertisement(dbus.ObjectPath(ad_path))",
  "        except Exception:",
  "            pass",
  "    if loop.is_running():",
  "        loop.quit()",
  "    return False",
  "",
  "try:",
  "    GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGTERM, cleanup_and_quit)",
  "    GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGINT, cleanup_and_quit)",
  "except Exception:",
  "    signal.signal(signal.SIGTERM, lambda *_: cleanup_and_quit())",
  "    signal.signal(signal.SIGINT, lambda *_: cleanup_and_quit())",
  "",
  "def handle_command(req):",
  "    req_id = req.get('id')",
  "    cmd = req.get('cmd')",
  "    def ok(result=None):",
  "        emit({'type': 'reply', 'id': req_id, 'ok': True, 'result': result})",
  "    def fail(err):",
  "        emit({'type': 'reply', 'id': req_id, 'ok': False, 'error': str(err)})",
  "    try:",
  "        if cmd == 'shutdown':",
  "            ok(True)",
  "            GLib.idle_add(cleanup_and_quit)",
  "            return",
  "        if cmd == 'get_managed_objects':",
  "            obj_mgr.GetManagedObjects(reply_handler=lambda objs: ok(to_json_val(objs)), error_handler=fail)",
  "            return",
  "        path = req.get('path')",
  "        if not isinstance(path, str) or not path.startswith('/'):",
  "            fail('Invalid D-Bus object path')",
  "            return",
  "        iface = get_char_iface(path)",
  "        if cmd == 'start_notify':",
  "            iface.StartNotify(reply_handler=lambda *_r: ok(True), error_handler=fail)",
  "            return",
  "        if cmd == 'stop_notify':",
  "            iface.StopNotify(reply_handler=lambda *_r: ok(True), error_handler=fail)",
  "            return",
  "        if cmd == 'write_value':",
  "            raw = base64.b64decode(req.get('valueBase64', ''))",
  "            byte_arr = dbus.Array([dbus.Byte(b) for b in raw], signature='y')",
  "            raw_opts = req.get('options') or {}",
  "            dbus_opts = dbus.Dictionary({str(k): v for k, v in raw_opts.items()}, signature='sv')",
  "            iface.WriteValue(byte_arr, dbus_opts, signature='aya{sv}', reply_handler=lambda *_r: ok(True), error_handler=fail)",
  "            return",
  "        fail(f'Unknown command: {cmd}')",
  "    except Exception as exc:",
  "        fail(exc)",
  "",
  "stdin_fd = sys.stdin.fileno()",
  "os.set_blocking(stdin_fd, False)",
  "stdin_buf = b''",
  "def on_stdin(fd, cond):",
  "    global stdin_buf",
  "    if cond & (GLib.IO_HUP | GLib.IO_ERR):",
  "        cleanup_and_quit()",
  "        return False",
  "    try:",
  "        while True:",
  "            chunk = os.read(fd, 65536)",
  "            if not chunk:",
  "                cleanup_and_quit()",
  "                return False",
  "            stdin_buf += chunk",
  "            while b'\\n' in stdin_buf:",
  "                line, stdin_buf = stdin_buf.split(b'\\n', 1)",
  "                text = line.decode('utf-8', errors='replace').strip()",
  "                if not text:",
  "                    continue",
  "                try:",
  "                    req = json.loads(text)",
  "                    handle_command(req)",
  "                except Exception as exc:",
  "                    emit({'type': 'error', 'error': f'Invalid worker command: {exc}'})",
  "            if len(stdin_buf) > 1048576:",
  "                stdin_buf = b''",
  "    except BlockingIOError:",
  "        pass",
  "    except Exception:",
  "        cleanup_and_quit()",
  "        return False",
  "    return True",
  "",
  "GLib.io_add_watch(stdin_fd, GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, on_stdin)",
  "emit({'type': 'ready', 'bus': args.bus, 'adapterPath': args.adapter, 'adapterOnline': True, 'advertised': ad_registered, 'dbusReachable': True, 'objects': objects_json})",
  "loop.run()",
].join("\n");

interface PendingWorkerRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Persistent D-Bus GATT client backed by a single long-lived Python3 `dbus`/`GLib` session
 * communicating over stdin/stdout NDJSON.
 *
 * Supports both `--bus=system` (production BlueZ) and `--bus=session` / custom `busAddress`
 * (live private `dbus-daemon` verification), hot-attaches/detaches devices via ObjectManager
 * `InterfacesAdded`/`InterfacesRemoved`, and executes all GATT writes directly over the
 * persistent D-Bus proxy with zero per-write `busctl` spawns.
 */
export class PersistentDbusGattClient {
  private readonly options: PersistentDbusGattClientOptions;
  private readonly bus: DbusBusKind;
  private readonly serviceName: string;
  private readonly adapterName: string;
  private readonly adapterPath: string;
  private readonly localName: string;
  private readonly pythonBinary: string;
  private readonly requestTimeoutMs: number;
  private readonly stopTimeoutMs: number;
  private readonly spawnProcess: typeof spawn;
  private child: ChildProcess | null = null;
  private running = false;
  private stopping = false;
  private nextRpcId = 1;
  private readonly pendingRpcs = new Map<number, PendingWorkerRpc>();
  private readonly counters: PersistentDbusClientStats = {
    workerSpawns: 0,
    busctlSpawns: 0,
    writeCalls: 0,
    startNotifyCalls: 0,
    stopNotifyCalls: 0,
    interfacesAddedEvents: 0,
    interfacesRemovedEvents: 0,
    characteristicValueEvents: 0,
  };

  constructor(options: PersistentDbusGattClientOptions = {}) {
    this.options = options;
    this.bus = options.bus === "session" ? "session" : "system";
    this.serviceName =
      options.serviceName && DBUS_SERVICE_NAME_RE.test(options.serviceName)
        ? options.serviceName
        : "org.bluez";
    this.adapterName = /^[a-z0-9]{2,12}$/i.test(options.adapterName ?? "hci0")
      ? (options.adapterName ?? "hci0")
      : "hci0";
    this.adapterPath = `/org/bluez/${this.adapterName}`;
    this.localName =
      (options.localName ?? "Astra Navi").replace(/[^A-Za-z0-9 _-]/g, "").slice(0, 24) ||
      "Astra Navi";
    this.pythonBinary = options.pythonBinary ?? "python3";
    this.requestTimeoutMs = Math.max(500, Math.min(30_000, options.requestTimeoutMs ?? 5000));
    this.stopTimeoutMs = Math.max(200, Math.min(10_000, options.stopTimeoutMs ?? 1500));
    this.spawnProcess = options.spawnProcess ?? spawn;
  }

  get isRunning(): boolean {
    return this.running && this.child !== null && this.child.exitCode === null;
  }

  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  get stats(): PersistentDbusClientStats {
    return { ...this.counters };
  }

  async start(): Promise<PersistentDbusStartResult> {
    const platform = this.options.platform ?? process.platform;
    if (platform !== "linux") {
      return {
        available: false,
        adapterPath: null,
        adapterPresentInSysfs: false,
        dbusReachable: false,
        advertised: false,
        code: "bluez-unavailable",
        reason: `BlueZ ANCS is only supported on Linux (current platform: ${platform}).`,
        objects: {},
      };
    }
    const adapterPresentInSysfs = existsSync(`/sys/class/bluetooth/${this.adapterName}`);
    if (this.isRunning) {
      const objects = await this.getManagedObjects();
      return {
        available: true,
        adapterPath: this.adapterPath,
        adapterPresentInSysfs,
        dbusReachable: true,
        advertised: this.options.advertise !== false,
        code: "ready",
        reason: `BlueZ adapter ${this.adapterPath} is online (persistent D-Bus session active).`,
        objects,
      };
    }

    this.stopping = false;
    const args: string[] = [
      "-u",
      "-c",
      PERSISTENT_DBUS_GATT_WORKER_PY,
      `--bus=${this.bus}`,
      `--service=${this.serviceName}`,
      `--adapter=${this.adapterPath}`,
      `--local-name=${this.localName}`,
      `--solicit-uuid=${ANCS_SERVICE_UUID_UPPER}`,
    ];
    if (this.options.busAddress) {
      args.push(`--bus-address=${this.options.busAddress}`);
    }
    if (this.options.advertise !== false) {
      args.push("--advertise");
    }

    const env: NodeJS.ProcessEnv = { ...process.env };
    if (this.options.busAddress) {
      if (this.bus === "session") {
        env["DBUS_SESSION_BUS_ADDRESS"] = this.options.busAddress;
      } else {
        env["DBUS_SYSTEM_BUS_ADDRESS"] = this.options.busAddress;
      }
    }

    let child: ChildProcess;
    try {
      this.counters.workerSpawns += 1;
      child = this.spawnProcess(this.pythonBinary, args, {
        stdio: ["pipe", "pipe", "pipe"],
        env,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        available: false,
        adapterPath: null,
        adapterPresentInSysfs,
        dbusReachable: false,
        advertised: false,
        code: "spawn-failed",
        reason: `Failed to launch persistent D-Bus GATT worker (${msg}).`,
        objects: {},
      };
    }

    this.child = child;
    let stderrTail = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-1024);
    });

    return await new Promise<PersistentDbusStartResult>((resolveStart) => {
      let settled = false;
      let lineBuf = "";

      const finish = (result: PersistentDbusStartResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(startupTimer);
        if (!result.available) {
          this.running = false;
          void this.stop();
        }
        resolveStart(result);
      };

      const startupTimer = setTimeout(() => {
        finish({
          available: false,
          adapterPath: null,
          adapterPresentInSysfs,
          dbusReachable: false,
          advertised: false,
          code: "timeout",
          reason: `Persistent D-Bus GATT worker timed out during startup (${this.requestTimeoutMs} ms).`,
          objects: {},
        });
      }, this.requestTimeoutMs);
      startupTimer.unref?.();

      const processLine = (line: string): void => {
        if (!line) return;
        let msg: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(line);
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
          msg = parsed as Record<string, unknown>;
        } catch {
          return;
        }
        const kind = msg["type"];
        if (kind === "ready") {
          this.running = true;
          const rawObjects = msg["objects"];
          const objects: ManagedObjectsTree =
            typeof rawObjects === "object" && rawObjects !== null && !Array.isArray(rawObjects)
              ? (rawObjects as ManagedObjectsTree)
              : {};
          finish({
            available: true,
            adapterPath: typeof msg["adapterPath"] === "string" ? msg["adapterPath"] : this.adapterPath,
            adapterPresentInSysfs,
            dbusReachable: true,
            advertised: msg["advertised"] === true,
            code: "ready",
            reason: `BlueZ adapter ${this.adapterPath} is online via persistent D-Bus session.`,
            objects,
          });
          return;
        }
        if (kind === "unavailable") {
          const codeRaw = msg["code"];
          const code: PersistentDbusStartResult["code"] =
            codeRaw === "missing-python-dbus" ||
            codeRaw === "dbus-connect-failed" ||
            codeRaw === "bluez-unavailable" ||
            codeRaw === "adapter-missing"
              ? codeRaw
              : "dbus-connect-failed";
          finish({
            available: false,
            adapterPath: null,
            adapterPresentInSysfs,
            dbusReachable: msg["dbusReachable"] === true,
            advertised: false,
            code,
            reason:
              typeof msg["reason"] === "string" && msg["reason"]
                ? msg["reason"]
                : `BlueZ persistent D-Bus unavailable (${code}).`,
            objects: {},
          });
          return;
        }
        if (kind === "reply") {
          const id = typeof msg["id"] === "number" ? msg["id"] : -1;
          const pending = this.pendingRpcs.get(id);
          if (!pending) return;
          this.pendingRpcs.delete(id);
          clearTimeout(pending.timer);
          if (msg["ok"] === true) {
            pending.resolve(msg["result"]);
          } else {
            pending.reject(
              new Error(typeof msg["error"] === "string" ? msg["error"] : "D-Bus worker RPC failed."),
            );
          }
          return;
        }
        if (kind === "interfaces_added") {
          const path = typeof msg["path"] === "string" ? msg["path"] : "";
          const interfaces = msg["interfaces"];
          if (path && typeof interfaces === "object" && interfaces !== null && !Array.isArray(interfaces)) {
            this.counters.interfacesAddedEvents += 1;
            this.options.onInterfacesAdded?.(
              path,
              interfaces as Record<string, Record<string, unknown>>,
            );
          }
          return;
        }
        if (kind === "interfaces_removed") {
          const path = typeof msg["path"] === "string" ? msg["path"] : "";
          const interfaces = Array.isArray(msg["interfaces"])
            ? msg["interfaces"].filter((i): i is string => typeof i === "string")
            : [];
          if (path) {
            this.counters.interfacesRemovedEvents += 1;
            this.options.onInterfacesRemoved?.(path, interfaces);
          }
          return;
        }
        if (kind === "characteristic_value") {
          const path = typeof msg["path"] === "string" ? msg["path"] : "";
          const valueBase64 = typeof msg["valueBase64"] === "string" ? msg["valueBase64"] : "";
          if (path && valueBase64) {
            const value = Buffer.from(valueBase64, "base64");
            if (value.length > 0) {
              this.counters.characteristicValueEvents += 1;
              this.options.onCharacteristicValue?.(path, value);
            }
          }
          return;
        }
        if (kind === "error") {
          const errMsg = typeof msg["error"] === "string" ? msg["error"] : "D-Bus worker error";
          this.options.onError?.(new Error(errMsg));
        }
      };

      child.stdin?.on("error", () => {
        // Ignore asynchronous EPIPE/broken-pipe errors when the worker exits during teardown or RPC.
      });
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        lineBuf += chunk;
        let cut: number;
        while ((cut = lineBuf.indexOf("\n")) !== -1) {
          const line = lineBuf.slice(0, cut).trim();
          lineBuf = lineBuf.slice(cut + 1);
          processLine(line);
        }
        if (lineBuf.length > MAX_WORKER_IPC_LINE_BYTES) {
          lineBuf = "";
        }
      });

      child.on("error", (error: Error) => {
        if (this.child === child) this.child = null;
        this.running = false;
        this.rejectAllPending(error);
        finish({
          available: false,
          adapterPath: null,
          adapterPresentInSysfs,
          dbusReachable: false,
          advertised: false,
          code: "spawn-failed",
          reason: `Failed to spawn persistent D-Bus GATT worker (${error.message}).`,
          objects: {},
        });
      });

      child.on("exit", (code, signal) => {
        if (this.child === child) this.child = null;
        this.running = false;
        this.rejectAllPending(
          new Error(`Persistent D-Bus GATT worker exited (code=${String(code)}, signal=${String(signal)}).`),
        );
        if (!settled) {
          const detail = stderrTail.trim().split("\n")[0] ?? `exit code ${String(code)}`;
          finish({
            available: false,
            adapterPath: null,
            adapterPresentInSysfs,
            dbusReachable: false,
            advertised: false,
            code: "dbus-connect-failed",
            reason: `Persistent D-Bus GATT worker exited before ready (${detail}).`,
            objects: {},
          });
        }
        if (!this.stopping) {
          this.options.onExit?.({ code, signal });
        }
      });
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.running = false;
    this.rejectAllPending(new Error("Persistent D-Bus GATT client stopped."));
    const child = this.child;
    this.child = null;
    if (!child) return;

    if (child.exitCode !== null) {
      return;
    }

    await new Promise<void>((resolveStop) => {
      let done = false;
      let killTimer: NodeJS.Timeout | null = null;
      let finalTimer: NodeJS.Timeout | null = null;
      const finish = (): void => {
        if (done) return;
        done = true;
        if (killTimer !== null) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        if (finalTimer !== null) {
          clearTimeout(finalTimer);
          finalTimer = null;
        }
        resolveStop();
      };

      child.once("exit", finish);
      try {
        if (
          child.stdin &&
          !child.stdin.destroyed &&
          child.stdin.writable &&
          !child.stdin.writableEnded
        ) {
          child.stdin.write(`${JSON.stringify({ id: 0, cmd: "shutdown" })}\n`, () => undefined);
          child.stdin.end();
        }
      } catch {
        // Ignore broken pipe during teardown.
      }
      try {
        child.kill("SIGTERM");
      } catch {
        finish();
        return;
      }

      killTimer = setTimeout(() => {
        if (child.exitCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            // Process already gone.
          }
        }
        // Final bounded fallback in case kernel exit notification lags.
        finalTimer = setTimeout(finish, 250);
        finalTimer.unref?.();
      }, this.stopTimeoutMs);
      killTimer.unref?.();
    });
  }

  async startNotify(charPath: string): Promise<void> {
    this.assertValidObjectPath(charPath);
    this.counters.startNotifyCalls += 1;
    await this.sendRpc({ cmd: "start_notify", path: charPath });
  }

  async stopNotify(charPath: string): Promise<void> {
    this.assertValidObjectPath(charPath);
    this.counters.stopNotifyCalls += 1;
    await this.sendRpc({ cmd: "stop_notify", path: charPath });
  }

  async writeValue(
    charPath: string,
    data: Buffer,
    options: Record<string, string | number | boolean> = {},
  ): Promise<void> {
    this.assertValidObjectPath(charPath);
    this.counters.writeCalls += 1;
    await this.sendRpc({
      cmd: "write_value",
      path: charPath,
      valueBase64: data.toString("base64"),
      options,
    });
  }

  async getManagedObjects(): Promise<ManagedObjectsTree> {
    const res = await this.sendRpc({ cmd: "get_managed_objects" });
    if (typeof res === "object" && res !== null && !Array.isArray(res)) {
      return res as ManagedObjectsTree;
    }
    return {};
  }

  private assertValidObjectPath(path: string): void {
    if (!DBUS_OBJECT_PATH_RE.test(path)) {
      throw new Error(`Invalid BlueZ D-Bus object path "${path}".`);
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [id, pending] of this.pendingRpcs) {
      this.pendingRpcs.delete(id);
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }

  private sendRpc(payload: Record<string, unknown>): Promise<unknown> {
    const child = this.child;
    if (!this.running || !child || child.exitCode !== null || !child.stdin || child.stdin.destroyed) {
      return Promise.reject(new Error("Persistent D-Bus GATT client is not running."));
    }
    const id = this.nextRpcId;
    this.nextRpcId += 1;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(new Error(`Persistent D-Bus GATT RPC "${String(payload["cmd"])}" timed out.`));
      }, this.requestTimeoutMs);
      timer.unref?.();

      this.pendingRpcs.set(id, { resolve, reject, timer });
      try {
        child.stdin?.write(`${JSON.stringify({ ...payload, id })}\n`, (err) => {
          if (err) {
            const pending = this.pendingRpcs.get(id);
            if (pending) {
              this.pendingRpcs.delete(id);
              clearTimeout(pending.timer);
              pending.reject(err);
            }
          }
        });
      } catch (error) {
        this.pendingRpcs.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }
}
