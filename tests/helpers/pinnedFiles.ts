import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Helpers for the pinned-download tests: known bytes on 127.0.0.1, and their digests. */

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The id git gives a file's contents: SHA-1 over `blob <size>\0` and the bytes. */
export function gitBlobSha1Hex(bytes: Uint8Array): string {
  return createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");
}

/** Cleanups a test file runs in its `afterEach`, last first. */
export type Cleanups = (() => Promise<void>)[];

export async function runCleanups(cleanups: Cleanups): Promise<void> {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
}

export async function tempDirFor(cleanups: Cleanups, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

export interface ServedFiles {
  base: string;
  requests: { path: string; range: string | null }[];
  /** `authorization` and `cookie` header values any request carried. */
  credentials: string[];
}

/**
 * Serves `files` (path → bytes) on 127.0.0.1 with `Range` support: `bytes=N-` answers 206
 * with the rest, or 416 when nothing is left past N. A path in `stall` sends half of its
 * bytes and then waits, for stopping a download part way.
 */
export async function serveFiles(
  cleanups: Cleanups,
  files: Record<string, Buffer>,
  stall: readonly string[] = [],
): Promise<ServedFiles> {
  const requests: ServedFiles["requests"] = [];
  const credentials: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
    const range = req.headers.range ?? null;
    requests.push({ path, range });
    for (const value of [req.headers.authorization, req.headers.cookie]) {
      if (value) credentials.push(value);
    }
    const body = Object.hasOwn(files, path) ? files[path] : undefined;
    if (!body) {
      res.writeHead(404).end();
      return;
    }
    if (stall.includes(path)) {
      res.writeHead(200, { "content-length": String(body.length) });
      res.write(body.subarray(0, Math.floor(body.length / 2)));
      return;
    }
    const from = /^bytes=(\d+)-$/.exec(range ?? "");
    if (from?.[1] !== undefined) {
      const start = Number(from[1]);
      if (start >= body.length) {
        res.writeHead(416, { "content-range": `bytes */${body.length}` }).end();
        return;
      }
      res.writeHead(206, {
        "content-length": String(body.length - start),
        "content-range": `bytes ${start}-${body.length - 1}/${body.length}`,
      });
      res.end(body.subarray(start));
      return;
    }
    res.writeHead(200, { "content-length": String(body.length) });
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const { port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, requests, credentials };
}
