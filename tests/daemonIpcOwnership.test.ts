import type * as NodeCrypto from "node:crypto";
import type * as NodeFs from "node:fs";
import { existsSync, type PathLike } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The daemon's local socket (CLM-43): the client refuses a socket, or a socket folder, that
 * another account owns before it reads or sends the session token; the server refuses to take
 * over a socket path another account owns; and every frame's token is compared with
 * `crypto.timingSafeEqual`.
 *
 * Another account's socket cannot be made without root, so `lstatSync` (the call the IPC
 * code makes) reports a different owner for chosen paths and passes everything else through.
 * `timingSafeEqual` is the real function, recorded on the way through.
 */

const fsFake = vi.hoisted(() => ({ ownerByPath: new Map<string, number>() }));
const compared = vi.hoisted(() => ({ calls: [] as { a: string; b: string; equal: boolean }[] }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>();
  const lstatSync = ((path: PathLike, options?: unknown) => {
    const real = (actual.lstatSync as (p: PathLike, o?: unknown) => unknown)(path, options);
    const owner = fsFake.ownerByPath.get(String(path));
    if (owner === undefined || real === undefined) return real;
    const proto = Object.getPrototypeOf(real) as object;
    return Object.assign(Object.create(proto) as object, real, { uid: owner });
  }) as typeof actual.lstatSync;
  return { ...actual, default: { ...actual, lstatSync }, lstatSync };
});

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeCrypto>();
  const timingSafeEqual = (a: NodeJS.ArrayBufferView, b: NodeJS.ArrayBufferView): boolean => {
    const equal = actual.timingSafeEqual(a, b);
    const text = (view: NodeJS.ArrayBufferView): string =>
      Buffer.from(view.buffer, view.byteOffset, view.byteLength).toString("utf8");
    compared.calls.push({ a: text(a), b: text(b), equal });
    return equal;
  };
  return { ...actual, default: { ...actual, timingSafeEqual }, timingSafeEqual };
});

import {
  DaemonIpcClient,
  DaemonIpcServer,
  normalizeIpcSocketPath,
  resolveDaemonSocketPath,
  resolveDaemonTokenFile,
} from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const ME = typeof process.getuid === "function" ? process.getuid() : 0;
const SOMEONE_ELSE = ME + 4242;

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  fsFake.ownerByPath.clear();
  compared.calls.length = 0;
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Sends raw NDJSON frames on one connection, each after the reply to the one before, and
 * reports the replies and whether the server then closed the connection.
 */
async function converse(
  socketPath: string,
  frames: readonly Record<string, unknown>[],
): Promise<{ replies: Record<string, unknown>[]; closedByServer: boolean }> {
  return new Promise((resolve) => {
    const replies: Record<string, unknown>[] = [];
    let buf = "";
    let closedByServer = false;
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve({ replies, closedByServer });
    };
    const sendNext = (): void => {
      const next = frames[replies.length];
      if (next) sock.write(`${JSON.stringify(next)}\n`);
    };
    const sock = createConnection(socketPath, sendNext);
    const timer = setTimeout(finish, 3000);
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        replies.push(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
        buf = buf.slice(nl + 1);
        nl = buf.indexOf("\n");
        sendNext();
      }
    });
    // The server ends the connection (FIN, or a reset when it drops unread bytes).
    sock.on("end", () => {
      closedByServer = true;
    });
    sock.on("error", () => {
      closedByServer = true;
    });
    sock.on("close", finish);
  });
}

describe.skipIf(process.platform === "win32")(
  "Daemon IPC socket ownership and constant-time token check (CLM-43)",
  () => {
    it("refuses a socket or socket folder owned by another uid before reading or sending the token", async () => {
      const base = await tempDir("astra-ipc-owner-");
      const safeDir = join(base, "ipc");
      await mkdir(safeDir, { mode: 0o700 });
      const sockPath = join(safeDir, "daemon.sock");
      const tokenFile = join(base, "daemon.token");
      let handled = 0;
      const server = new DaemonIpcServer({
        socketPath: sockPath,
        tokenFile,
        handlers: { ping: () => ({ handled: ++handled }) },
      });
      await server.start();
      cleanups.push(() => server.stop());

      // The socket reports another owner: refused at the ownership check, nothing sent.
      fsFake.ownerByPath.set(sockPath, SOMEONE_ELSE);
      const toForeignSocket = new DaemonIpcClient({ socketPath: sockPath, tokenFile });
      await expect(toForeignSocket.call("ping")).rejects.toThrow(
        new RegExp(`IPC socket .*daemon\\.sock owned by uid ${SOMEONE_ELSE} \\(expected ${ME}\\)`),
      );
      expect(handled).toBe(0);

      // The folder reports another owner: refused before the socket is even looked at.
      fsFake.ownerByPath.clear();
      fsFake.ownerByPath.set(safeDir, SOMEONE_ELSE);
      const toForeignDir = new DaemonIpcClient({ socketPath: sockPath, tokenFile });
      await expect(toForeignDir.call("ping")).rejects.toThrow(
        new RegExp(`IPC socket directory .* owned by uid ${SOMEONE_ELSE} \\(expected ${ME}\\)`),
      );
      expect(handled).toBe(0);

      // A second server must not take over a socket path another account owns, nor delete it.
      fsFake.ownerByPath.clear();
      fsFake.ownerByPath.set(sockPath, SOMEONE_ELSE);
      const usurper = new DaemonIpcServer({ socketPath: sockPath, tokenFile, handlers: {} });
      await expect(usurper.start()).rejects.toThrow(
        new RegExp(`is owned by uid ${SOMEONE_ELSE} \\(expected ${ME}\\)`),
      );
      expect(existsSync(sockPath)).toBe(true);

      // Control: with the real owner reported, the same client connects and is answered.
      fsFake.ownerByPath.clear();
      const client = new DaemonIpcClient({ socketPath: sockPath, tokenFile });
      await expect(client.call("ping")).resolves.toEqual({ handled: 1 });
      await client.close();
    });

    it("creates a missing astranavi-ipc-<uid> socket folder as 0700 and keeps long socket paths inside it", async () => {
      const base = await tempDir("astra-ipc-mk-");
      const ipcDir = join(base, `astranavi-ipc-${ME}`);
      const sockPath = join(ipcDir, "s-test.sock");
      const server = new DaemonIpcServer({
        socketPath: sockPath,
        tokenFile: join(base, "daemon.token"),
        handlers: {},
      });
      await server.start();
      cleanups.push(() => server.stop());
      expect((await stat(ipcDir)).mode & 0o777).toBe(0o700);
      expect((await stat(sockPath)).mode & 0o777).toBe(0o600);

      const longPath = join(base, "x".repeat(140), "daemon.sock");
      const normalized = normalizeIpcSocketPath(longPath, "linux");
      expect(dirname(normalized)).toBe(`/tmp/astranavi-ipc-${ME}`);
      expect(Buffer.byteLength(normalized, "utf8")).toBeLessThanOrEqual(100);
    });

    it("checks the session token of every frame on the running daemon's socket with crypto.timingSafeEqual", async () => {
      const dir = await tempDir("astra-ipc-daemon-");
      const ws = await tempDir("astra-ipc-daemon-ws-");
      const daemon = new AstraDaemon({
        dataDirOverride: dir,
        workspaceDirOverride: ws,
        skipBackgroundTimers: true,
      });
      await daemon.start();
      cleanups.push(() => daemon.stop());

      const socketPath = resolveDaemonSocketPath(dir);
      const tokenFile = resolveDaemonTokenFile(dir);
      expect((await stat(socketPath)).mode & 0o777).toBe(0o600);
      expect((await stat(tokenFile)).mode & 0o777).toBe(0o600);
      expect((await stat(dirname(socketPath))).mode & 0o022).toBe(0);
      const token = (await readFile(tokenFile, "utf8")).trim();
      expect(token).toMatch(/^[0-9a-f]{64}$/);

      // Same length, one character different: rejected, the connection closed, and the
      // comparison made by timingSafeEqual.
      const lastChar = token.endsWith("0") ? "1" : "0";
      const nearMiss = `${token.slice(0, -1)}${lastChar}`;
      compared.calls.length = 0;
      const rejected = await converse(socketPath, [{ id: 1, token: nearMiss, method: "status" }]);
      expect(rejected.replies[0]?.["error"]).toEqual({ code: -32001, message: "Unauthorized" });
      expect(rejected.closedByServer).toBe(true);
      expect(compared.calls).toContainEqual({ a: token, b: nearMiss, equal: false });

      // A valid frame followed by a bad one on the same connection: the second is checked too.
      compared.calls.length = 0;
      const mixed = await converse(socketPath, [
        { id: 2, token, method: "status" },
        { id: 3, token: nearMiss, method: "status" },
      ]);
      expect(mixed.replies.find((r) => r["id"] === 2)?.["result"]).toBeTruthy();
      expect(mixed.replies.find((r) => r["id"] === 3)?.["error"]).toEqual({
        code: -32001,
        message: "Unauthorized",
      });
      expect(compared.calls).toContainEqual({ a: token, b: token, equal: true });
      expect(compared.calls).toContainEqual({ a: token, b: nearMiss, equal: false });

      // The daemon's own socket goes through the client's ownership check as well.
      fsFake.ownerByPath.set(socketPath, SOMEONE_ELSE);
      const client = new DaemonIpcClient({ socketPath, tokenFile });
      await expect(client.call("status")).rejects.toThrow(/owned by uid/);
      fsFake.ownerByPath.clear();
      const ok = new DaemonIpcClient({ socketPath, tokenFile });
      await expect(ok.call("status")).resolves.toBeTruthy();
      await ok.close();
    });
  },
);
