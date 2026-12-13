/**
 * The e2e suites wait for a daemon the way a real client reaches it. On Windows the daemon
 * listens on a named pipe (`\\.\pipe\astranavi-<hash>`) derived from the socket path it was
 * given: nothing is made at that path, and a pipe has no file mode, so waiting for a file with
 * mode 0o600 there timed every daemon test out. These run with the platform forced. On a Windows
 * host the daemon's pipe is stood in for by a real pipe, at the very name the product derives;
 * elsewhere by a socket at another path, which the product's naming is made to send a client to.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { normalizeIpcSocketPath } from "../src/daemon/ipcServer.ts";
import {
  daemonAddressFor,
  waitForDaemonReady,
  type IpcAddressNormalizer,
} from "./e2e/helpers/daemonClient.ts";

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
/** The system these run on, whatever platform a test forces. */
const hostPlatform = process.platform;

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

/** A listening socket or pipe at `path`, standing in for the daemon's. */
async function listenAt(path: string, mode: number): Promise<void> {
  const srv = createServer((socket) => socket.end());
  server = srv;
  await new Promise<void>((done, fail) => {
    srv.once("error", fail);
    srv.listen(path, () => done());
  });
  // A named pipe has no file mode to set.
  if (!/^\\\\\.\\pipe\\/i.test(path)) chmodSync(path, mode);
}

/**
 * The stand-in for the pipe a daemon started on `socketPath` listens on, and the naming that
 * sends the helper there. On a Windows host a socket file cannot be listened on (`listen
 * EACCES`): the stand-in is a real named pipe at the name the product itself derives
 * (`normalizeIpcSocketPath`), and the product's naming is used as it is. Elsewhere a socket
 * file stands in for the pipe, and the naming sends the helper to it.
 */
function pipeStandIn(socketPath: string): { listenOn: string; normalize: IpcAddressNormalizer } {
  if (hostPlatform === "win32") {
    return {
      listenOn: normalizeIpcSocketPath(socketPath, "win32"),
      normalize: normalizeIpcSocketPath,
    };
  }
  const listenOn = join(dir, "pipe-stand-in.sock");
  return { listenOn, normalize: (raw) => (raw === socketPath ? listenOn : raw) };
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
    const pipe = pipeStandIn(socketPath);
    const tokenPath = join(dir, "daemon.token");
    // Windows reports files as 0o666 whatever their ACL says.
    writeFileSync(tokenPath, "abc123\n", { mode: 0o644 });
    chmodSync(tokenPath, 0o644);
    await listenAt(pipe.listenOn, 0o755);
    const token = await waitForDaemonReady(socketPath, tokenPath, 3_000, {
      isSubprocess: false,
      normalize: pipe.normalize,
    });
    expect(token).toBe("abc123");
  });

  it("on Windows, still waits for a token that is there and not empty", async () => {
    forcePlatform("win32");
    const socketPath = join(dir, "daemon.sock");
    const pipe = pipeStandIn(socketPath);
    const tokenPath = join(dir, "daemon.token");
    writeFileSync(tokenPath, "  \n");
    await listenAt(pipe.listenOn, 0o755);
    await expect(
      waitForDaemonReady(socketPath, tokenPath, 400, {
        isSubprocess: false,
        normalize: pipe.normalize,
      }),
    ).rejects.toThrow(/Timed out/);
  });

  // Only on a POSIX host: Windows can listen on no socket file (`listen EACCES`) and reports
  // every file's mode as 0o666 or 0o444, so neither the refusal nor the 0o600 could be shown.
  const onAPosixHost = it.skipIf(hostPlatform === "win32");
  onAPosixHost("on POSIX, still refuses a socket or token that is not 0o600", async () => {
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

  // The daemon takes connections, and its token is readable, before its start() is over: a
  // `health` asked in between answers `ok: false`. The CLI says "AstraDaemon listening on"
  // only once start() has returned, so for a daemon in another process that line, not a
  // socket that answers, is what says it is ready (as `await start()` is for one in this one).
  async function expectSubprocessWaitsForListeningLine(
    socketPath: string,
    tokenPath: string,
    normalize: IpcAddressNormalizer,
  ): Promise<void> {
    let listeningLineSeen = false;
    const options = {
      isSubprocess: true,
      isListeningLineSeen: () => listeningLineSeen,
      normalize,
    };
    await expect(waitForDaemonReady(socketPath, tokenPath, 400, options)).rejects.toThrow(
      /Timed out.*listening line not seen/,
    );
    const ready = waitForDaemonReady(socketPath, tokenPath, 3_000, options);
    setTimeout(() => {
      listeningLineSeen = true;
    }, 100);
    await expect(ready).resolves.toBe("abc123");
  }

  onAPosixHost(
    "on POSIX, waits for a subprocess daemon's listening line, not only a socket that answers",
    async () => {
      forcePlatform("linux");
      const socketPath = join(dir, "daemon.sock");
      const tokenPath = join(dir, "daemon.token");
      writeFileSync(tokenPath, "abc123\n", { mode: 0o600 });
      chmodSync(tokenPath, 0o600);
      await listenAt(socketPath, 0o600);
      await expectSubprocessWaitsForListeningLine(socketPath, tokenPath, normalizeIpcSocketPath);
    },
  );

  it("on Windows, waits for a subprocess daemon's listening line, not only a pipe that answers", async () => {
    forcePlatform("win32");
    const socketPath = join(dir, "daemon.sock");
    const pipe = pipeStandIn(socketPath);
    const tokenPath = join(dir, "daemon.token");
    writeFileSync(tokenPath, "abc123\n");
    await listenAt(pipe.listenOn, 0o755);
    await expectSubprocessWaitsForListeningLine(socketPath, tokenPath, pipe.normalize);
  });
});
