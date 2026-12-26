import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import { EncryptedStore } from "../../src/core/encryptedStore.ts";

/** A sealed folder with a real key, for a test that puts a file in place and loads a store from it. */
export async function sealedRig(): Promise<{
  dir: string;
  enc: EncryptedStore;
  cleanup(): Promise<void>;
}> {
  const dir = await mkdtemp(join(tmpdir(), "astra-sealed-aside-"));
  const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
  return { dir, enc, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

/** The names of the copies set aside from `sealedName` because its owner could not read it. */
export function asideCopies(dir: string, sealedName: string): string[] {
  return readdirSync(dir).filter((name) => name.startsWith(`${sealedName}.unopened-`));
}

/** Exactly one copy was set aside, and its bytes are the ones that were on disk before. */
export function expectKeptAsideOnce(dir: string, sealedName: string, original: Buffer): void {
  const copies = asideCopies(dir, sealedName);
  expect(copies).toHaveLength(1);
  const [copy] = copies;
  expect(readFileSync(join(dir, copy as string)).equals(original)).toBe(true);
}

/** Changes one bit of what a sealed file holds: it no longer opens, though nearly all is there. */
export function damageSealedFile(dir: string, sealedName: string): void {
  const file = join(dir, sealedName);
  const envelope = JSON.parse(readFileSync(file, "utf8")) as { ciphertext: string };
  const bytes = Buffer.from(envelope.ciphertext, "base64");
  bytes.writeUInt8(bytes.readUInt8(bytes.length - 3) ^ 1, bytes.length - 3);
  writeFileSync(file, JSON.stringify({ ...envelope, ciphertext: bytes.toString("base64") }));
}
