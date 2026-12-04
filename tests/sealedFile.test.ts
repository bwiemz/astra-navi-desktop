import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { SealedDocument, SealedLog } from "../src/core/sealedFile.ts";

const dirs: string[] = [];

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-sealed-file-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function everyByte(dir: string): string {
  return readdirSync(dir)
    .map((name) => readFileSync(join(dir, name)).toString("latin1"))
    .join("\n");
}

describe("SealedLog", () => {
  it("rolls into sealed segments, reads them back in order, and clears them all", async () => {
    const dir = await makeDir();
    const enc = new EncryptedStore({ dataDir: dir, passphrase: "sealed-log-pass" });
    await writeFile(join(dir, "traces.jsonl"), '{"n":"LegacyLine0"}\n');
    const log = new SealedLog(join(dir, "traces.jsonl"), { segmentChars: 60 });
    await log.useEncryptedStore(enc);
    expect(existsSync(join(dir, "traces.jsonl"))).toBe(false);

    for (let n = 1; n <= 6; n += 1) await log.append(`{"n":"SealedLine${n}"}\n`);
    const segments = readdirSync(dir).filter((name) => name.startsWith("traces"));
    // The open segment plus closed ones; none holds the lines in the clear.
    expect(segments.length).toBeGreaterThan(2);
    expect(segments).toContain("traces.enc");
    expect(everyByte(dir)).not.toMatch(/SealedLine|LegacyLine/);

    // A fresh reader (as after a restart) sees every line, the older version's first.
    const reread = new SealedLog(join(dir, "traces.jsonl"), { segmentChars: 60 });
    await reread.useEncryptedStore(enc);
    expect(await reread.readAll()).toEqual([
      { n: "LegacyLine0" },
      ...[1, 2, 3, 4, 5, 6].map((n) => ({ n: `SealedLine${n}` })),
    ]);

    await reread.append('{"n":"AfterRestart"}\n');
    expect((await reread.readAll()).at(-1)).toEqual({ n: "AfterRestart" });

    await reread.clear();
    expect(readdirSync(dir).filter((name) => name.startsWith("traces"))).toEqual([]);
    expect(await reread.readAll()).toEqual([]);
  });
});

describe("SealedLog ordering", () => {
  it("keeps the order of segments closed within the same millisecond", async () => {
    const dir = await makeDir();
    // A raw key, as the OS keyring gives: a passphrase would run scrypt for every seal.
    const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
    // Every append closes the segment before it.
    const log = new SealedLog(join(dir, "training-sft.jsonl"), { segmentChars: 1 });
    await log.useEncryptedStore(enc);
    const lines = Array.from({ length: 25 }, (_, n) => ({ n }));
    await Promise.all(lines.map((line) => log.append(`${JSON.stringify(line)}\n`)));
    expect(readdirSync(dir).filter((name) => name.startsWith("training-sft-"))).toHaveLength(24);
    expect(await log.readAll()).toEqual(lines);
  });
});

describe("SealedDocument", () => {
  it("seals an older plaintext file once, then deletes one that turns up again unread", async () => {
    const dir = await makeDir();
    const enc = new EncryptedStore({ dataDir: dir, passphrase: "sealed-doc-pass" });
    const plain = join(dir, "journal.json");
    await writeFile(plain, '{"said":"OldWords"}');
    await writeFile(`${plain}.tmp`, '{"said":"HalfWritten"}');

    const doc = new SealedDocument(plain, enc);
    expect(await doc.read()).toBe('{"said":"OldWords"}');
    expect(existsSync(plain)).toBe(false);
    expect(existsSync(`${plain}.tmp`)).toBe(false);
    expect(everyByte(dir)).not.toContain("OldWords");

    await doc.write('{"said":"NewWords"}');
    await writeFile(plain, '{"said":"InjectedLater"}');
    expect(await new SealedDocument(plain, enc).read()).toBe('{"said":"NewWords"}');
    expect(existsSync(plain)).toBe(false);
  });

  it("stays a plain private file without an EncryptedStore", async () => {
    const dir = await makeDir();
    const plain = join(dir, "conversation.json");
    const doc = new SealedDocument(plain);
    expect(await doc.read()).toBeNull();
    await doc.write("[]");
    expect(readFileSync(plain, "utf8")).toBe("[]");
    expect(existsSync(join(dir, "conversation.enc"))).toBe(false);
  });
});
