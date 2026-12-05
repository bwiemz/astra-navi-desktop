/**
 * The e2e suites wait for a daemon the way a real client reaches it. On Windows the daemon
 * listens on a named pipe (`\\.\pipe\astranavi-<hash>`) derived from the socket path it was
 * given: nothing is made at that path, and a pipe has no file mode, so waiting for a file with
 * mode 0o600 there timed every daemon test out. These run with the platform forced; the pipe
 * itself is stood in for by a socket at another path, which is what the product's own naming
 * would send a client to.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { normalizeIpcSocketPath } from "../src/daemon/ipcServer.ts";
import { daemonAddressFor, waitForDaemonReady } from "./e2e/helpers/daemonClient.ts";

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");

function forcePlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
}

let dir = "";
let server: Server | null = null;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "astra-e2e-ready-"));
});

afterEach(async () => {
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
  if (server) {
    const closing = server;
    server = null;
    await new Promise<void>((done) => closing.close(() => done()));
  }
  rmSync(dir, { recursive: true, force: true });
});

/** A listening socket at `path`, standing in for the daemon's pipe. */
async function listenAt(path: string, mode: number): Promise<void> {
  const srv = createServer((socket) => socket.end());
  server = srv;
  await new Promise<void>((done, fail) => {
    srv.once("error", fail);
    srv.listen(path, () => done());
  });
  chmodSync(path, mode);
}

describe("where the e2e helper reaches a daemon", () => {
  it("on Windows, the named pipe the product derives, with no file or mode to check", () => {
    forcePlatform("win32");
    const address = daemonAddressFor(join(dir, "runtime", "daemon.sock"), normalizeIpcSocketPath);
    expect(address.connectTo).toMatch(/^\\\\\.\\pipe\\astranavi-[0-9a-f]{20}$/);
    expect(address.connectTo).toBe(
      normalizeIpcSocketPath(join(dir, "runtime", "daemon.sock"), "win32"),
    );
    expect(address.isFile).toBe(false);
  });

  it("elsewhere, the socket file itself, whose mode is checked", () => {
    forcePlatform("linux");
    const socketPath = join(dir, "daemon.sock");
    expect(daemonAddressFor(socketPath, normalizeIpcSocketPath)).toEqual({
      connectTo: socketPath,
      isFile: true,
    });
  });
});

describe("waiting for a daemon to be ready", () => {
  it("on Windows, connects to the pipe and needs no socket file or 0o600 modes", async () => {
    forcePlatform("win32");
    const socketPath = join(dir, "daemon.sock");
    const pipe = join(dir, "pipe-stand-in.sock");
    const tokenPath = join(dir, "daemon.token");
    // Windows reports files as 0o666 whatever their ACL says.
    writeFileSync(tokenPath, "abc123\n", { mode: 0o644 });
    chmodSync(tokenPath, 0o644);
    await listenAt(pipe, 0o755);
    const token = await waitForDaemonReady(socketPath, tokenPath, 3_000, {
      isSubprocess: false,
      normalize: (raw) => (raw === socketPath ? pipe : raw),
    });
    expect(token).toBe("abc123");
  });

  it("on Windows, still waits for a token that is there and not empty", async () => {
    forcePlatform("win32");
    const socketPath = join(dir, "daemon.sock");
    const pipe = join(dir, "pipe-stand-in.sock");
    const tokenPath = join(dir, "daemon.token");
    writeFileSync(tokenPath, "  \n");
    await listenAt(pipe, 0o755);
    await expect(
      waitForDaemonReady(socketPath, tokenPath, 400, {
        isSubprocess: false,
        normalize: (raw) => (raw === socketPath ? pipe : raw),
      }),
    ).rejects.toThrow(/Timed out/);
  });

  it("on POSIX, still refuses a socket or token that is not 0o600", async () => {
    forcePlatform("linux");
    const socketPath = join(dir, "daemon.sock");
    const tokenPath = join(dir, "daemon.token");
    writeFileSync(tokenPath, "abc123\n", { mode: 0o600 });
    chmodSync(tokenPath, 0o600);
    await listenAt(socketPath, 0o644);
    await expect(
      waitForDaemonReady(socketPath, tokenPath, 400, {
        isSubprocess: false,
        normalize: normalizeIpcSocketPath,
      }),
    ).rejects.toThrow(/Timed out/);
    chmodSync(socketPath, 0o600);
    await expect(
      waitForDaemonReady(socketPath, tokenPath, 3_000, {
        isSubprocess: false,
        normalize: normalizeIpcSocketPath,
      }),
    ).resolves.toBe("abc123");
  });
});
