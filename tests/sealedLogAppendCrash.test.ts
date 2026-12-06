import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { SealedLog } from "../src/core/sealedFile.ts";
import { howItEnded, type ChildEnd } from "./helpers/killedChild.ts";

/**
 * Her reply records (`traces`) and training examples are kept sealed in segments: the open one
 * and closed ones. Closing a full segment and starting the next takes two writes. A program of
 * hers that dies between them (power cut, kill) must leave each record in exactly one segment:
 * read after the crash, nothing appears twice, and the log goes on from there.
 *
 * The crash is real: a child process appends through the real `SealedLog` and is killed with
 * SIGKILL at the moment the closed segment has been written and the open one has not, caught
 * by wrapping the store's own write (no seam in the product). On Windows the kill shows as exit
 * code 1 with no signal: `helpers/killedChild.ts` tells it apart from an end of its own.
 */

const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const SOURCE = resolve(import.meta.dirname, "..", "src", "core");
const KILLED_CHILD = resolve(import.meta.dirname, "helpers", "killedChild.ts");

/** Appends `{"n":1}` ... `{"n":count}`; killed as soon as a closed segment is followed by the open one. */
const CHILD = `
const [dir, keyHex, count, segmentChars] = process.argv.slice(1);
const { markOwnExit } = await import(${JSON.stringify(pathToFileURL(KILLED_CHILD).href)});
markOwnExit();
const { EncryptedStore } = await import(${JSON.stringify(pathToFileURL(join(SOURCE, "encryptedStore.ts")).href)});
const { SealedLog } = await import(${JSON.stringify(pathToFileURL(join(SOURCE, "sealedFile.ts")).href)});
const enc = new EncryptedStore({ dataDir: dir, key: Buffer.from(keyHex, "hex") });
const write = enc.writeEncrypted.bind(enc);
let closed = false;
enc.writeEncrypted = async (name, data) => {
  if (closed && name === "traces.enc") {
    process.kill(process.pid, "SIGKILL");
    await new Promise(() => undefined);
  }
  await write(name, data);
  if (/^traces-\\d{10}\\.enc$/.test(name)) closed = true;
};
const log = new SealedLog(dir + "/traces.jsonl", { segmentChars: Number(segmentChars) });
await log.useEncryptedStore(enc);
for (let n = 1; n <= Number(count); n += 1) await log.append(JSON.stringify({ n }) + "\\n");
process.stdout.write("finished without being killed");
`;

function runChild(
  dir: string,
  key: Buffer,
  count: number,
  segmentChars: number,
): Promise<ChildEnd> {
  return new Promise((done) => {
    execFile(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        CHILD,
        dir,
        key.toString("hex"),
        String(count),
        String(segmentChars),
      ],
      { env: { ...process.env, ASTRA_NAVI_NO_OS_KEYRING: "1" }, timeout: 60_000 },
      (error, stdout) => {
        const failed = error as { code?: unknown; signal?: NodeJS.Signals | null } | null;
        // No error: it exited with 0. A code that is not a number: it never ran (ENOENT, say).
        const code = failed === null ? 0 : typeof failed.code === "number" ? failed.code : null;
        done({ code, signal: failed?.signal ?? null, stdout: String(stdout) });
      },
    );
  });
}

async function reread(dir: string, key: Buffer, segmentChars: number): Promise<SealedLog> {
  const log = new SealedLog(join(dir, "traces.jsonl"), { segmentChars });
  await log.useEncryptedStore(new EncryptedStore({ dataDir: dir, key }));
  return log;
}

describe("SealedLog append across a crash", () => {
  it("a process killed between closing a segment and writing the open one leaves each record once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-sealed-log-crash-"));
    dirs.push(dir);
    const key = randomBytes(32);
    // `{"n":1}\n` is 8 characters: five fit in a segment of 40, the sixth closes it.
    const child = await runChild(dir, key, 10, 40);
    expect(howItEnded(child)).toBe("killed");
    expect(child.stdout).toBe("");
    expect(readdirSync(dir).filter((name) => /^traces-\d{10}\.enc$/.test(name))).toHaveLength(1);

    // The sixth record was never acknowledged; the first five are there, each once.
    const after = await reread(dir, key, 40);
    expect(await after.readAll()).toEqual([1, 2, 3, 4, 5].map((n) => ({ n })));

    // The log goes on from there, through further closed segments, and reads the same later.
    for (const n of [6, 7, 8, 9, 10, 11, 12]) await after.append(`${JSON.stringify({ n })}\n`);
    const expected = Array.from({ length: 12 }, (_, i) => ({ n: i + 1 }));
    expect(await after.readAll()).toEqual(expected);
    expect(await (await reread(dir, key, 40)).readAll()).toEqual(expected);
  });

  it("the copy an earlier version's crash left in both segments is read once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-sealed-log-earlier-crash-"));
    dirs.push(dir);
    const key = randomBytes(32);
    const enc = new EncryptedStore({ dataDir: dir, key });
    // What an earlier version left when it stopped between its two writes: the closed segment
    // and the open one hold the same records (it wrote the open one without a number).
    const lines = ['{"n":1}', '{"n":2}'].map((line) => `${line}\n`).join("");
    await enc.writeEncrypted("traces-0000000001.enc", lines);
    await enc.writeEncrypted("traces.enc", lines);

    const log = await reread(dir, key, 40);
    expect(await log.readAll()).toEqual([{ n: 1 }, { n: 2 }]);
    await log.append('{"n":3}\n');
    expect(await (await reread(dir, key, 40)).readAll()).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
  });
});
