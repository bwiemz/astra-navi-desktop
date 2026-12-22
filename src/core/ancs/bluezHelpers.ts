import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import {
  ANCS_CONTROL_POINT_UUID,
  ANCS_DATA_SOURCE_UUID,
  ANCS_NOTIFICATION_SOURCE_UUID,
  ANCS_SERVICE_UUID,
} from "./protocol.ts";
import type {
  BluezAncsCharacteristics,
  BluezAvailability,
  BluezCommandRunner,
} from "./types.ts";

const execFileAsync = promisify(execFile);

export const defaultBluezRunner: BluezCommandRunner = async (program, args, timeoutMs = 5000) => {
  const res = await execFileAsync(program, args, {
    timeout: timeoutMs,
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  });
  return { stdout: res.stdout, stderr: res.stderr };
};

/** Probes Linux BlueZ D-Bus + `/sys/class/bluetooth/hci0` hardware presence without shell interpolation. */
export async function probeBluezAvailability(options: {
  adapterName?: string;
  runner?: BluezCommandRunner;
} = {}): Promise<BluezAvailability> {
  const adapterName = /^[a-z0-9]{2,12}$/i.test(options.adapterName ?? "hci0")
    ? (options.adapterName ?? "hci0")
    : "hci0";
  const adapterPresentInSysfs = existsSync(`/sys/class/bluetooth/${adapterName}`);
  const runner = options.runner ?? defaultBluezRunner;

  try {
    const { stdout } = await runner(
      "busctl",
      [
        "--system",
        "--json=short",
        "call",
        "org.bluez",
        "/",
        "org.freedesktop.DBus.ObjectManager",
        "GetManagedObjects",
      ],
      4000,
    );
    const hasAdapter = stdout.includes(`/org/bluez/${adapterName}`);
    return {
      available: hasAdapter,
      adapterPath: hasAdapter ? `/org/bluez/${adapterName}` : null,
      adapterPresentInSysfs,
      dbusReachable: true,
      reason: hasAdapter
        ? `BlueZ adapter /org/bluez/${adapterName} is online.`
        : `BlueZ D-Bus is reachable, but /org/bluez/${adapterName} was not found.`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message.split("\n")[0] ?? "busctl failed" : String(error);
    return {
      available: false,
      adapterPath: null,
      adapterPresentInSysfs,
      dbusReachable: false,
      reason: adapterPresentInSysfs
        ? `Hardware ${adapterName} detected in sysfs, but BlueZ system D-Bus is unreachable (${message}).`
        : `No BlueZ adapter available (${message}).`,
    };
  }
}

/**
 * Extracts ANCS GATT characteristic D-Bus object paths from a BlueZ `GetManagedObjects` JSON tree.
 */
export function findBluezAncsCharacteristics(
  managedObjects: Record<string, Record<string, Record<string, unknown>>>,
): BluezAncsCharacteristics[] {
  const servicesByPath = new Map<string, { devicePath: string; uuid: string }>();
  const deviceNames = new Map<string, string>();

  const unwrap = (val: unknown): unknown => {
    if (typeof val === "object" && val !== null && "data" in val) {
      return (val as { data: unknown }).data;
    }
    return val;
  };

  for (const [path, ifaces] of Object.entries(managedObjects)) {
    const dev = ifaces["org.bluez.Device1"];
    if (dev) {
      const alias = unwrap(dev["Alias"]) ?? unwrap(dev["Name"]) ?? "iPhone";
      deviceNames.set(path, String(alias));
    }
    const svc = ifaces["org.bluez.GattService1"];
    if (svc) {
      const uuid = String(unwrap(svc["UUID"]) ?? "").toLowerCase();
      const devicePath = String(unwrap(svc["Device"]) ?? "");
      if (uuid === ANCS_SERVICE_UUID && devicePath) {
        servicesByPath.set(path, { devicePath, uuid });
      }
    }
  }

  const found: BluezAncsCharacteristics[] = [];
  for (const [servicePath, { devicePath }] of servicesByPath) {
    let notifPath = "";
    let ctrlPath = "";
    let dataPath = "";
    for (const [path, ifaces] of Object.entries(managedObjects)) {
      const ch = ifaces["org.bluez.GattCharacteristic1"];
      if (!ch) continue;
      const parentSvc = String(unwrap(ch["Service"]) ?? "");
      if (parentSvc !== servicePath) continue;
      const uuid = String(unwrap(ch["UUID"]) ?? "").toLowerCase();
      if (uuid === ANCS_NOTIFICATION_SOURCE_UUID) notifPath = path;
      else if (uuid === ANCS_CONTROL_POINT_UUID) ctrlPath = path;
      else if (uuid === ANCS_DATA_SOURCE_UUID) dataPath = path;
    }
    if (notifPath && ctrlPath && dataPath) {
      found.push({
        devicePath,
        deviceName: deviceNames.get(devicePath) ?? "iPhone",
        notificationSourcePath: notifPath,
        controlPointPath: ctrlPath,
        dataSourcePath: dataPath,
      });
    }
  }
  return found;
}

/**
 * Parses a BlueZ `busctl --system monitor --json=short` line for `PropertiesChanged`
 * on `org.bluez.GattCharacteristic1` carrying a `Value` byte array.
 */
export function parseBluezCharacteristicSignal(
  line: string,
): { path: string; value: Buffer } | null {
  if (!line.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const msg = parsed as Record<string, unknown>;
  if (
    msg["type"] !== "signal" ||
    msg["interface"] !== "org.freedesktop.DBus.Properties" ||
    msg["member"] !== "PropertiesChanged"
  ) {
    return null;
  }
  const path = typeof msg["path"] === "string" ? msg["path"] : "";
  const payload = msg["payload"] as { data?: unknown[] } | undefined;
  if (!path || !Array.isArray(payload?.data)) return null;
  const [iface, changed] = payload.data;
  if (iface !== "org.bluez.GattCharacteristic1") return null;
  if (typeof changed !== "object" || changed === null) return null;
  const valProp = (changed as Record<string, unknown>)["Value"] as
    | { data?: unknown }
    | undefined;
  const rawBytes = valProp?.data;
  if (!Array.isArray(rawBytes) || rawBytes.length === 0) return null;
  const bytes = rawBytes.map((n) => Number(n) & 0xff);
  return { path, value: Buffer.from(bytes) };
}
