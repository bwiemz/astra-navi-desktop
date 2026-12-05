import { execFile } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BusError,
  decodeMessage,
  encodeMessage,
  messageLength,
  SessionBus,
  sessionBusAddress,
  unixSocketOf,
  type BusCall,
} from "../src/core/sessionBus.ts";
import { shouldRunPrivateBus, startPrivateBus, type PrivateBus } from "./helpers/privateBus.ts";

/**
 * The small D-Bus client she asks the window manager through (src/core/sessionBus.ts), held
 * to the reference implementation: a real `dbus-daemon` of the tests' own, and `dbus-send`
 * talking to it.
 */

describe("which bus she connects to", () => {
  it("takes DBUS_SESSION_BUS_ADDRESS, else the user's bus in XDG_RUNTIME_DIR, else none", () => {
    expect(
      sessionBusAddress({ DBUS_SESSION_BUS_ADDRESS: "unix:path=/x/bus", XDG_RUNTIME_DIR: "/r" }),
    ).toBe("unix:path=/x/bus");
    expect(sessionBusAddress({ XDG_RUNTIME_DIR: "/run/user/1000" })).toBe(
      "unix:path=/run/user/1000/bus",
    );
    expect(sessionBusAddress({ XDG_RUNTIME_DIR: "relative" })).toBeNull();
    expect(sessionBusAddress({})).toBeNull();
  });

  it("uses only a local Unix socket, never TCP or a program to run", () => {
    expect(unixSocketOf("unix:path=/run/user/1000/bus")).toBe("/run/user/1000/bus");
    expect(unixSocketOf("unix:path=/tmp/a%20b/bus,guid=0123")).toBe("/tmp/a b/bus");
    expect(unixSocketOf("tcp:host=127.0.0.1,port=1;unix:path=/r/bus")).toBe("/r/bus");
    expect(unixSocketOf("tcp:host=192.0.2.1,port=55556")).toBeNull();
    expect(unixSocketOf("nonce-tcp:host=localhost,port=1,noncefile=/n")).toBeNull();
    expect(unixSocketOf("unixexec:path=/bin/sh,argv0=sh")).toBeNull();
    expect(unixSocketOf("autolaunch:")).toBeNull();
    expect(unixSocketOf("unix:path=relative/bus")).toBeNull();
    expect(unixSocketOf("unix:path=/bad%zzescape")).toBeNull();
    expect(unixSocketOf("unix:path=/tmp/😀 x/bus")).toBe("/tmp/😀 x/bus");
    expect(unixSocketOf("unix:path=/tmp/%F0%9F%98%80/bus")).toBe("/tmp/😀/bus");
    if (process.platform === "linux") {
      expect(unixSocketOf("unix:abstract=/tmp/dbus-XYZ")).toBe("\0/tmp/dbus-XYZ");
    }
  });

  it("refuses to open a bus that is not on a Unix socket, before connecting anywhere", async () => {
    await expect(SessionBus.open("tcp:host=127.0.0.1,port=1")).rejects.toThrow(
      "The session bus is not on a local Unix socket.",
    );
  });
});

describe("the wire format", () => {
  it("writes a message it can read back, with text of every kind", () => {
    const text = 'Notes — 日本語 🙂 "quoted" \\ {json}';
    const bytes = encodeMessage({
      type: 1,
      serial: 7,
      path: "/app/astranavi/WindowAnswer/AICHAN0123",
      interface: "app.astranavi.WindowAnswer",
      member: "Answer",
      destination: ":1.42",
      signature: "suib",
      body: [text, 4_000_000_000, -5, true],
    });
    expect(messageLength(bytes)).toBe(bytes.length);
    expect(decodeMessage(bytes)).toMatchObject({
      type: 1,
      serial: 7,
      path: "/app/astranavi/WindowAnswer/AICHAN0123",
      interface: "app.astranavi.WindowAnswer",
      member: "Answer",
      destination: ":1.42",
      signature: "suib",
      body: [text, 4_000_000_000, -5, true],
    });
  });

  it("reads a big-endian message as well", () => {
    // A method call with one string, built by hand in the other byte order.
    const body = Buffer.alloc(4 + 5 + 1);
    body.writeUInt32BE(5, 0);
    body.write("hello\0", 4, "ascii");
    const field = (code: number, type: string, value: string): Buffer => {
      const head = Buffer.from([code, 1, type.charCodeAt(0), 0]);
      if (type === "g") {
        return Buffer.concat([head, Buffer.from([value.length]), Buffer.from(`${value}\0`)]);
      }
      const len = Buffer.alloc(4);
      len.writeUInt32BE(Buffer.byteLength(value), 0);
      return Buffer.concat([head, len, Buffer.from(`${value}\0`)]);
    };
    const pad8 = (b: Buffer): Buffer => Buffer.concat([b, Buffer.alloc((8 - (b.length % 8)) % 8)]);
    const fields = Buffer.concat([
      pad8(field(1, "o", "/x")),
      pad8(field(3, "s", "Hi")),
      field(8, "g", "s"),
    ]);
    const fixed = Buffer.alloc(16);
    fixed.write("B", 0, "ascii");
    fixed[1] = 1;
    fixed[3] = 1;
    fixed.writeUInt32BE(10, 4); // body: length, five letters, NUL
    fixed.writeUInt32BE(3, 8);
    fixed.writeUInt32BE(fields.length, 12);
    const message = Buffer.concat([pad8(Buffer.concat([fixed, fields])), body]);
    expect(decodeMessage(message)).toMatchObject({
      type: 1,
      serial: 3,
      path: "/x",
      member: "Hi",
      signature: "s",
      body: ["hello"],
    });
  });

  it("refuses what D-Bus cannot carry or this client does not speak", () => {
    const base = { type: 1, serial: 1, path: "/x", member: "M" };
    expect(() => encodeMessage({ ...base, signature: "s", body: ["a\0b"] })).toThrow(/NUL/);
    expect(() => encodeMessage({ ...base, signature: "as", body: ["x"] })).toThrow(/not supported/);
    expect(() => encodeMessage({ ...base, signature: "u", body: [-1] })).toThrow(/out of range/);
    expect(() => encodeMessage({ ...base, path: "not/a/path" })).toThrow(/object path/);
    expect(() => encodeMessage({ ...base, signature: "ss", body: ["one"] })).toThrow(/match/);
  });
});

describe.runIf(shouldRunPrivateBus())("talking to a real dbus-daemon", () => {
  let bus: PrivateBus;
  beforeAll(async () => {
    bus = await startPrivateBus();
  });
  afterAll(async () => {
    await bus?.stop();
  });

  const dbusSend = (args: string[]): Promise<{ ok: boolean; out: string }> =>
    new Promise((resolve) => {
      execFile("dbus-send", [`--bus=${bus.address}`, "--print-reply", ...args], (error, so, se) =>
        resolve({ ok: !error, out: `${so}${se}` }),
      );
    });

  it("signs in, is given a name, and calls the bus itself", async () => {
    const client = await SessionBus.open(bus.address);
    try {
      expect(client.uniqueName).toMatch(/^:\d+\.\d+$/);
      const D = ["org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus"] as const;
      expect(await client.call(...D, "RequestName", "su", ["org.example.Owned", 4])).toEqual([1]);
      expect(await client.call(...D, "GetNameOwner", "s", ["org.example.Owned"])).toEqual([
        client.uniqueName,
      ]);
      const missing = await client
        .call(...D, "GetNameOwner", "s", ["org.kde.KWin"])
        .catch((error: unknown) => error);
      expect(missing).toBeInstanceOf(BusError);
      expect((missing as BusError).errorName).toBe("org.freedesktop.DBus.Error.NameHasNoOwner");
    } finally {
      client.close();
    }
  });

  it("serves a call from dbus-send, with the sender as the bus stamped it and the text intact", async () => {
    const client = await SessionBus.open(bus.address);
    const calls: BusCall[] = [];
    client.serve("/app/astranavi/Test", (call) => {
      calls.push(call);
      return { signature: "i", body: [7] };
    });
    try {
      const text = 'Notes — 日本語 🙂 "q" {"x":1}';
      const reply = await dbusSend([
        `--dest=${client.uniqueName}`,
        "/app/astranavi/Test",
        "app.astranavi.Test.Hello",
        `string:${text}`,
        "string:second",
      ]);
      expect(reply.ok).toBe(true);
      expect(reply.out).toMatch(/int32 7/);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        path: "/app/astranavi/Test",
        interface: "app.astranavi.Test",
        member: "Hello",
        signature: "ss",
        body: [text, "second"],
      });
      expect(calls[0]?.sender).toMatch(/^:\d+\.\d+$/);
      expect(calls[0]?.sender).not.toBe(client.uniqueName);
    } finally {
      client.close();
    }
  });

  it("refuses calls to what it does not serve, and a refusal echoes nothing the caller sent", async () => {
    const client = await SessionBus.open(bus.address);
    client.serve("/app/astranavi/Test", () => {
      throw new BusError("org.freedesktop.DBus.Error.AccessDenied", "");
    });
    try {
      const unknown = await dbusSend([`--dest=${client.uniqueName}`, "/nothing", "a.b.C"]);
      expect(unknown.ok).toBe(false);
      expect(unknown.out).toContain("org.freedesktop.DBus.Error.UnknownObject");
      const refused = await dbusSend([
        `--dest=${client.uniqueName}`,
        "/app/astranavi/Test",
        "a.b.C",
        "string:canary-echo-31",
      ]);
      expect(refused.ok).toBe(false);
      expect(refused.out).toContain("org.freedesktop.DBus.Error.AccessDenied");
      expect(refused.out).not.toContain("canary-echo-31");
    } finally {
      client.close();
    }
  });

  it("rejects what is still waiting when it closes", async () => {
    const asker = await SessionBus.open(bus.address);
    const other = await SessionBus.open(bus.address);
    // Closed before the reply can arrive.
    const pending = asker.call(other.uniqueName, "/x", "a.b", "C", "", [], { timeoutMs: 10_000 });
    asker.close();
    await expect(pending).rejects.toThrow(/closed/);
    await expect(asker.call(other.uniqueName, "/x", "a.b", "C")).rejects.toThrow(/closed/);
    other.close();
  });
});
