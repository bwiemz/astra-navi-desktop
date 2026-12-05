#!/usr/bin/env node
/**
 * Release-key checks and the signed checksum list for a release. See docs/RELEASING.md.
 *
 *   node scripts/sign-release.ts check-key --key-file <private.pem>
 *   node scripts/sign-release.ts sign-checksums --key-file <private.pem> --file <dir>/SHA256SUMS.txt
 *   node scripts/sign-release.ts verify-checksums --file <dir>/SHA256SUMS.txt
 *
 * `--public-key-file <public.pem>` puts another public key in place of the one pinned in
 * `src/core/pluginSigning.ts`: for rehearsing a key change, and for tests. Nothing here
 * prints a private key, and nothing here talks to the network.
 */
import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM } from "../src/core/pluginSigning.ts";

/**
 * What goes in front of the checksum list before it is signed. The same key signs plugin
 * manifests; with this in front, a signature made for one can never pass for the other.
 */
export const CHECKSUMS_SIGNATURE_CONTEXT = "astra-navi release checksums v1\n";

/** The public key of an Ed25519 private key, as PEM. Throws for any other kind of key. */
export function publicKeyPemOf(privateKeyPem: string): string {
  let key;
  try {
    key = createPrivateKey(privateKeyPem);
  } catch {
    // Node's own message is kept out: it must never be able to carry part of the key.
    throw new Error("The private key could not be read (expected an Ed25519 key as PKCS#8 PEM).");
  }
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error(`The private key is ${key.asymmetricKeyType ?? "unknown"}, not Ed25519.`);
  }
  return createPublicKey(key).export({ type: "spki", format: "pem" }).toString();
}

function publicKeyDer(publicKeyPem: string): Buffer {
  return createPublicKey(publicKeyPem).export({ type: "spki", format: "der" });
}

/** SHA-256 of the public key (its DER form), as hex: safe to print and to compare by eye. */
export function publicKeyFingerprint(publicKeyPem: string): string {
  return createHash("sha256").update(publicKeyDer(publicKeyPem)).digest("hex");
}

export function samePublicKey(firstPem: string, secondPem: string): boolean {
  return publicKeyDer(firstPem).equals(publicKeyDer(secondPem));
}

/**
 * Throws unless the private key is the one whose public half is `expectedPublicKeyPem`
 * (by default the key pinned in the app). Run before anything is signed, so that a wrong
 * key never overwrites a good signature and never reaches a release.
 */
export function assertKeyMatches(
  privateKeyPem: string,
  expectedPublicKeyPem: string = BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM,
): void {
  const derived = publicKeyPemOf(privateKeyPem);
  if (!samePublicKey(derived, expectedPublicKeyPem)) {
    throw new Error(
      `The private key is not the release key: its public key (SHA-256 ${publicKeyFingerprint(derived)}) ` +
        `is not the expected one (SHA-256 ${publicKeyFingerprint(expectedPublicKeyPem)}).`,
    );
  }
}

function checksumsMessage(sums: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from(CHECKSUMS_SIGNATURE_CONTEXT, "utf8"), sums]);
}

/** The signature of a checksum list, as base64. */
export function signChecksums(sums: Uint8Array, privateKeyPem: string): string {
  return sign(null, checksumsMessage(sums), privateKeyPem).toString("base64");
}

export function verifyChecksumsSignature(
  sums: Uint8Array,
  signatureBase64: string,
  publicKeyPem: string = BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM,
): boolean {
  const signature = Buffer.from(signatureBase64.trim(), "base64");
  if (signature.length !== 64) return false;
  try {
    return verify(null, checksumsMessage(sums), publicKeyPem, signature);
  } catch {
    return false;
  }
}

/** The files a checksum list names, as `sha256sum` writes it. File names may hold spaces. */
export function parseChecksums(text: string): Map<string, string> {
  const files = new Map<string, string>();
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (line === "") continue;
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    const name = match?.[2] ?? "";
    if (!match?.[1] || name.includes("/") || name.includes("\\") || name === "." || name === "..") {
      throw new Error(`Line ${index + 1} of the checksum list is not "<sha256>  <file name>".`);
    }
    if (files.has(name)) throw new Error(`The checksum list names "${name}" twice.`);
    files.set(name, match[1]);
  }
  if (files.size === 0) throw new Error("The checksum list names no files.");
  return files;
}

export interface ChecksumsVerdict {
  ok: boolean;
  /** One line a problem; empty when `ok`. */
  problems: string[];
  files: number;
}

/**
 * Checks a signed checksum list: the signature against the public key, then every file it
 * names, in the list's own folder, against its SHA-256. A file that is named and missing is
 * a problem; so is a list without a signature.
 */
export async function verifyChecksumsFile(
  sumsPath: string,
  publicKeyPem: string = BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM,
): Promise<ChecksumsVerdict> {
  const sums = await readFile(sumsPath);
  const signature = await readFile(`${sumsPath}.sig`, "utf8").catch(() => null);
  if (signature === null) {
    return { ok: false, problems: [`${sumsPath}.sig is missing.`], files: 0 };
  }
  if (!verifyChecksumsSignature(sums, signature, publicKeyPem)) {
    return {
      ok: false,
      problems: ["The signature is not the release key's signature of this checksum list."],
      files: 0,
    };
  }
  const named = parseChecksums(sums.toString("utf8"));
  const problems: string[] = [];
  for (const [name, expected] of named) {
    let actual: string;
    try {
      actual = await sha256OfFile(join(dirname(sumsPath), name));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
      problems.push(
        code === "ENOENT"
          ? `${name} is named in the list and is not there.`
          : `${name} could not be read (${code}).`,
      );
      continue;
    }
    if (actual !== expected) problems.push(`${name} does not match its SHA-256 in the list.`);
  }
  return { ok: problems.length === 0, problems, files: named.size };
}

/** Read a piece at a time: an installer need not fit in memory to be checked. */
async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

function flag(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index !== -1 ? (process.argv[index + 1] ?? null) : null;
}

/** The private key from `--key-file`. Refuses a file that others on the machine can read. */
export async function readPrivateKeyFile(path: string): Promise<string> {
  const info = await stat(path);
  if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
    throw new Error(
      `${path} can be read by other users (mode ${(info.mode & 0o777).toString(8)}). Run: chmod 600 "${path}"`,
    );
  }
  return readFile(path, "utf8");
}

const USAGE = [
  "Usage:",
  "  node scripts/sign-release.ts check-key --key-file <private.pem> [--public-key-file <public.pem>]",
  "  node scripts/sign-release.ts sign-checksums --key-file <private.pem> --file <SHA256SUMS.txt> [--public-key-file <public.pem>]",
  "  node scripts/sign-release.ts verify-checksums --file <SHA256SUMS.txt> [--public-key-file <public.pem>]",
].join("\n");

async function main(): Promise<number> {
  const command = process.argv[2];
  const publicKeyFile = flag("--public-key-file");
  const publicKeyPem = publicKeyFile
    ? await readFile(publicKeyFile, "utf8")
    : BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM;
  const keyFile = flag("--key-file");
  const file = flag("--file");

  if (command === "check-key" && keyFile) {
    assertKeyMatches(await readPrivateKeyFile(keyFile), publicKeyPem);
    console.log(
      `The private key matches the expected public key (SHA-256 ${publicKeyFingerprint(publicKeyPem)}).`,
    );
    return 0;
  }
  if (command === "sign-checksums" && keyFile && file) {
    const privateKeyPem = await readPrivateKeyFile(keyFile);
    assertKeyMatches(privateKeyPem, publicKeyPem);
    const sums = await readFile(file);
    const named = parseChecksums(sums.toString("utf8"));
    await writeFile(`${file}.sig`, `${signChecksums(sums, privateKeyPem)}\n`, "utf8");
    const verdict = await verifyChecksumsFile(file, publicKeyPem);
    if (!verdict.ok) {
      for (const problem of verdict.problems) console.error(`FAIL ${problem}`);
      return 1;
    }
    console.log(`Signed ${file} (${named.size} files) as ${file}.sig and checked it.`);
    return 0;
  }
  if (command === "verify-checksums" && file) {
    const verdict = await verifyChecksumsFile(file, publicKeyPem);
    if (!verdict.ok) {
      for (const problem of verdict.problems) console.error(`FAIL ${problem}`);
      return 1;
    }
    console.log(`${file}: signature good, ${verdict.files} files match.`);
    return 0;
  }
  console.error(USAGE);
  return 2;
}

const isCli =
  typeof process.argv[1] === "string" && resolve(process.argv[1]) === resolve(import.meta.filename);

if (isCli) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
