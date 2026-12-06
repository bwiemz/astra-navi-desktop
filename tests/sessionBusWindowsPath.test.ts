/**
 * A D-Bus address is written the POSIX way on every system. The session bus code took `join`
 * and `isAbsolute` from `node:path`, which on Windows is the Windows one: there the address
 * from `XDG_RUNTIME_DIR=/run/user/1000` came out as `unix:path=\run\user\1000\bus`. Here
 * `node:path` is the Windows one, as it is on Windows, and the platform is Windows too.
 */
import type * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:path", async (importOriginal) => {
  const real = await importOriginal<typeof NodePath>();
  return { ...real.win32, default: real.win32 };
});

import { sep } from "node:path";
import { sessionBusAddress, unixSocketOf } from "../src/core/sessionBus.ts";

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");

beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
});

afterEach(() => {
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
});

describe("the session bus's address where node:path is Windows'", () => {
  it("stands in Windows' node:path", () => {
    expect(sep).toBe("\\");
  });

  it("is written with forward slashes from XDG_RUNTIME_DIR", () => {
    expect(sessionBusAddress({ XDG_RUNTIME_DIR: "/run/user/1000" })).toBe(
      "unix:path=/run/user/1000/bus",
    );
    expect(sessionBusAddress({ XDG_RUNTIME_DIR: "/run/user/1000/" })).toBe(
      "unix:path=/run/user/1000/bus",
    );
    expect(
      sessionBusAddress({ DBUS_SESSION_BUS_ADDRESS: "unix:path=/x/bus", XDG_RUNTIME_DIR: "/r" }),
    ).toBe("unix:path=/x/bus");
  });

  it("takes only a POSIX absolute path as a place for the bus", () => {
    // Absolute to Windows, not to D-Bus.
    expect(sessionBusAddress({ XDG_RUNTIME_DIR: "\\run\\user\\1000" })).toBeNull();
    expect(sessionBusAddress({ XDG_RUNTIME_DIR: "C:\\Users\\zorbly\\run" })).toBeNull();
    expect(unixSocketOf("unix:path=\\run\\user\\1000\\bus")).toBeNull();
    expect(unixSocketOf("unix:path=C:\\x\\bus")).toBeNull();
    expect(unixSocketOf("unix:path=relative/bus")).toBeNull();
    expect(unixSocketOf("unix:path=/run/user/1000/bus")).toBe("/run/user/1000/bus");
  });
});
