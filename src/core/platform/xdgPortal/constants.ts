import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { DbusCommandRunner } from "./types.ts";

const execFileAsync = promisify(execFile);

export const DBUS_VARIANT_TAG = Symbol("astra.dbus.variant");

export const PORTAL_BUS_NAME = "org.freedesktop.portal.Desktop";
export const PORTAL_OBJECT_PATH = "/org/freedesktop/portal/desktop";
export const PORTAL_REQUEST_INTERFACE = "org.freedesktop.portal.Request";
export const PORTAL_SESSION_INTERFACE = "org.freedesktop.portal.Session";

export const PORTAL_INTERFACES = {
  ScreenCast: "org.freedesktop.portal.ScreenCast",
  GlobalShortcuts: "org.freedesktop.portal.GlobalShortcuts",
  RemoteDesktop: "org.freedesktop.portal.RemoteDesktop",
  InputCapture: "org.freedesktop.portal.InputCapture",
  Background: "org.freedesktop.portal.Background",
} as const;

export const IMPL_PORTAL_INTERFACES = {
  ScreenCast: "org.freedesktop.impl.portal.ScreenCast",
  GlobalShortcuts: "org.freedesktop.impl.portal.GlobalShortcuts",
  RemoteDesktop: "org.freedesktop.impl.portal.RemoteDesktop",
  InputCapture: "org.freedesktop.impl.portal.InputCapture",
  Background: "org.freedesktop.impl.portal.Background",
} as const;

export const SCREENCAST_SOURCE_TYPES = {
  MONITOR: 1,
  WINDOW: 2,
  VIRTUAL: 4,
} as const;

export const SCREENCAST_CURSOR_MODES = {
  HIDDEN: 1,
  EMBEDDED: 2,
  METADATA: 4,
} as const;

export const REMOTE_DESKTOP_DEVICE_TYPES = {
  KEYBOARD: 1,
  POINTER: 2,
  TOUCHSCREEN: 4,
} as const;

export const defaultRunner: DbusCommandRunner = async (program, args, timeoutMs = 4_000) => {
  const { stdout } = await execFileAsync(program, args, {
    timeout: timeoutMs,
    encoding: "utf8",
    maxBuffer: 2 * 1024 * 1024,
  });
  return stdout;
};
