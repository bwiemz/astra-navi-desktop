import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertKeyMatches,
  CHECKSUMS_SIGNATURE_CONTEXT,
  countersignRuntimeManifestTimestamp,
  parseChecksums,
  publicKeyPemOf,
  renewRuntimeManifestFromExisting,
  selectLatestPublishedReleaseTag,
  signChecksums,
  signRuntimeManifestFromChecksums,
  verifyChecksumsSignature,
} from "../scripts/sign-release.ts";
import {
  canonicalJsonBytes,
  PluginManifestSchema,
  signPluginManifest,
} from "../src/core/pluginSdk.ts";
import { BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM } from "../src/core/pluginSigning.ts";
import { signRuntimeManifest } from "../src/core/signedRuntimeManifest.ts";
import { testLimit } from "./helpers/testLimit.ts";

// The release signing scripts, run as the release workflow and the owner run them: as
// programs, on files. The real release key exists on one machine and is not in the
// repository, so every key here is made in the test and thrown away with it.

const repoRoot = dirname(import.meta.dirname);
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

interface ThrowawayKey {
  privateFile: string;
  publicFile: string;
  privatePem: string;
  publicPem: string;
}

/** A work folder with a copy of one shipped plugin and a key of the test's own. */
async function workFolder(): Promise<{ dir: string; plugins: string; plugin: string }> {
  const dir = await mkdtemp(join(tmpdir(), "astra-release-sign-"));
  tempDirs.push(dir);
  const plugins = join(dir, "plugins");
  const plugin = join(plugins, "coding-companion");
  await cp(join(repoRoot, "plugins", "coding-companion"), plugin, { recursive: true });
  return { dir, plugins, plugin };
}

async function throwawayKey(dir: string, name: string): Promise<ThrowawayKey> {
  const pair = generateKeyPairSync("ed25519");
  const privatePem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const publicPem = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
  const privateFile = join(dir, `${name}-private.pem`);
  const publicFile = join(dir, `${name}-public.pem`);
  await writeFile(privateFile, privatePem, { mode: 0o600 });
  await writeFile(publicFile, publicPem);
  return { privateFile, publicFile, privatePem, publicPem };
}

interface Ran {
  code: number;
  out: string;
}

function run(script: string, args: readonly string[], env: NodeJS.ProcessEnv = {}): Promise<Ran> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [join(repoRoot, "scripts", script), ...args],
      { cwd: repoRoot, env: { ...process.env, ...env }, timeout: 60_000 },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : -1) : 0;
        resolve({ code, out: `${stdout}${stderr}` });
      },
    );
  });
}

/** Changes one byte of a file and gives back a way to put it right again. */
async function flipOneByte(file: string, at: number): Promise<() => Promise<void>> {
  const original = await readFile(file);
  const changed = Buffer.from(original);
  changed[at] = (changed[at] ?? 0) ^ 0x01;
  await writeFile(file, changed);
  return () => writeFile(file, original);
}

/** The body of a PEM, which is what must never show up in anything a script prints. */
const pemBody = (pem: string): string =>
  pem
    .split("\n")
    .filter((line) => line && !line.startsWith("-----"))
    .join("");

describe("signing the shipped plugins (scripts/sign-plugins.ts)", () => {
  it("signs a copy of a plugin with a throwaway key, and verify passes against that key only", async () => {
    const { dir, plugins, plugin } = await workFolder();
    const key = await throwawayKey(dir, "release");
    // The copy still carries the real release key's signature, which this key did not make.
    const shipped = await readFile(join(plugin, "manifest.sig"), "utf8");
    const before = await run("sign-plugins.ts", [
      "--verify",
      "--plugins-dir",
      plugins,
      "--public-key-file",
      key.publicFile,
    ]);
    expect(before.code, before.out).toBe(1);
    expect(before.out).toContain(
      "FAIL coding-companion: Plugin signature failed Ed25519 verification.",
    );

    const signed = await run("sign-plugins.ts", [
      "--key-file",
      key.privateFile,
      "--plugins-dir",
      plugins,
      "--public-key-file",
      key.publicFile,
    ]);
    expect(signed.code, signed.out).toBe(0);
    expect(signed.out).toContain("Signed 1 bundled plugins: coding-companion");
    expect(signed.out).not.toContain(pemBody(key.privatePem));

    // What the script wrote is the signature of the manifest, by that key.
    const manifest = PluginManifestSchema.parse(
      JSON.parse(await readFile(join(plugin, "manifest.json"), "utf8")),
    );
    const written = await readFile(join(plugin, "manifest.sig"), "utf8");
    expect(written).toBe(`${signPluginManifest(manifest, key.privatePem)}\n`);
    expect(written).not.toBe(shipped);

    const verified = await run("sign-plugins.ts", [
      "--verify",
      "--plugins-dir",
      plugins,
      "--public-key-file",
      key.publicFile,
    ]);
    expect(verified.code, verified.out).toBe(0);
    expect(verified.out).toContain("Verified 1 bundled plugins");

    // The key pinned in the app did not sign this copy: without the flag, verify fails.
    const pinned = await run("sign-plugins.ts", ["--verify", "--plugins-dir", plugins]);
    expect(pinned.code, pinned.out).toBe(1);
    expect(pinned.out).toContain("Plugin signature failed Ed25519 verification.");
  });

  it("fails verification when one byte of the code, the manifest or the signature changes", async () => {
    const { dir, plugins, plugin } = await workFolder();
    const key = await throwawayKey(dir, "release");
    const verifyArgs = ["--verify", "--plugins-dir", plugins, "--public-key-file", key.publicFile];
    await run("sign-plugins.ts", [
      "--key-file",
      key.privateFile,
      "--plugins-dir",
      plugins,
      "--public-key-file",
      key.publicFile,
    ]);
    expect((await run("sign-plugins.ts", verifyArgs)).code).toBe(0);

    const restoreCode = await flipOneByte(join(plugin, "index.mjs"), 200);
    const code = await run("sign-plugins.ts", verifyArgs);
    expect(code.code, code.out).toBe(1);
    expect(code.out).toContain("FAIL coding-companion: Plugin entry file SHA-256 digest mismatch.");
    await restoreCode();
    expect((await run("sign-plugins.ts", verifyArgs)).code).toBe(0);

    // One letter of the description: still a valid manifest, no longer the one signed.
    const manifestFile = join(plugin, "manifest.json");
    const manifestText = await readFile(manifestFile, "utf8");
    const at = manifestText.indexOf('"description": "') + '"description": "'.length + 2;
    expect(at).toBeGreaterThan(20);
    const restoreManifest = await flipOneByte(manifestFile, at);
    expect(() => JSON.parse(manifestText)).not.toThrow();
    const manifest = await run("sign-plugins.ts", verifyArgs);
    expect(manifest.code, manifest.out).toBe(1);
    expect(manifest.out).toContain("Plugin signature failed Ed25519 verification.");
    await restoreManifest();
    expect((await run("sign-plugins.ts", verifyArgs)).code).toBe(0);

    const restoreSignature = await flipOneByte(join(plugin, "manifest.sig"), 10);
    const signature = await run("sign-plugins.ts", verifyArgs);
    expect(signature.code, signature.out).toBe(1);
    expect(signature.out).toContain("Plugin signature failed Ed25519 verification.");
    await restoreSignature();

    await rm(join(plugin, "manifest.sig"));
    const unsigned = await run("sign-plugins.ts", verifyArgs);
    expect(unsigned.code, unsigned.out).toBe(1);
    expect(unsigned.out).toContain("Missing manifest.sig");
  }, testLimit(30_000));

  it("fails verification against any key but the one that signed", async () => {
    const { dir, plugins } = await workFolder();
    const key = await throwawayKey(dir, "release");
    const other = await throwawayKey(dir, "other");
    await run("sign-plugins.ts", [
      "--key-file",
      key.privateFile,
      "--plugins-dir",
      plugins,
      "--public-key-file",
      key.publicFile,
    ]);
    const wrong = await run("sign-plugins.ts", [
      "--verify",
      "--plugins-dir",
      plugins,
      "--public-key-file",
      other.publicFile,
    ]);
    expect(wrong.code, wrong.out).toBe(1);
    expect(wrong.out).toContain("Plugin signature failed Ed25519 verification.");
  });

  it("refuses to sign with a key that is not the expected one, and leaves the signature as it was", async () => {
    const { dir, plugins, plugin } = await workFolder();
    const key = await throwawayKey(dir, "release");
    const other = await throwawayKey(dir, "other");
    const shipped = await readFile(join(plugin, "manifest.sig"), "utf8");

    // Against the key pinned in the app, which is what the script expects unless told otherwise.
    const againstPinned = await run("sign-plugins.ts", [
      "--key-file",
      key.privateFile,
      "--plugins-dir",
      plugins,
    ]);
    expect(againstPinned.code, againstPinned.out).toBe(1);
    expect(againstPinned.out).toContain("The private key is not the release key");
    expect(againstPinned.out).not.toContain(pemBody(key.privatePem));
    expect(await readFile(join(plugin, "manifest.sig"), "utf8")).toBe(shipped);

    const againstOther = await run("sign-plugins.ts", [
      "--key-file",
      key.privateFile,
      "--plugins-dir",
      plugins,
      "--public-key-file",
      other.publicFile,
    ]);
    expect(againstOther.code, againstOther.out).toBe(1);
    expect(await readFile(join(plugin, "manifest.sig"), "utf8")).toBe(shipped);

    // The key given in the environment is held to the same check.
    const fromEnv = await run("sign-plugins.ts", ["--plugins-dir", plugins], {
      ASTRA_PLUGIN_SIGNING_KEY_PEM: key.privatePem,
    });
    expect(fromEnv.code, fromEnv.out).toBe(1);
    expect(fromEnv.out).not.toContain(pemBody(key.privatePem));
    expect(await readFile(join(plugin, "manifest.sig"), "utf8")).toBe(shipped);
  });

  it("refuses a key file other users can read, and a key that is not Ed25519, without printing it", async () => {
    const { dir, plugins, plugin } = await workFolder();
    const key = await throwawayKey(dir, "release");
    const shipped = await readFile(join(plugin, "manifest.sig"), "utf8");
    const signArgs = ["--plugins-dir", plugins, "--public-key-file", key.publicFile];

    if (process.platform !== "win32") {
      await chmod(key.privateFile, 0o644);
      const readable = await run("sign-plugins.ts", ["--key-file", key.privateFile, ...signArgs]);
      expect(readable.code, readable.out).toBe(1);
      expect(readable.out).toContain("can be read by other users (mode 644)");
      await chmod(key.privateFile, 0o600);
    }

    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const rsaPem = rsa.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const rsaFile = join(dir, "rsa-private.pem");
    await writeFile(rsaFile, rsaPem, { mode: 0o600 });
    const wrongKind = await run("sign-plugins.ts", ["--key-file", rsaFile, ...signArgs]);
    expect(wrongKind.code, wrongKind.out).toBe(1);
    expect(wrongKind.out).toContain("The private key is rsa, not Ed25519.");
    expect(wrongKind.out).not.toContain(pemBody(rsaPem).slice(0, 40));

    const garbageFile = join(dir, "garbage.pem");
    await writeFile(
      garbageFile,
      "-----BEGIN PRIVATE KEY-----\nnot-a-key-FAKE\n-----END PRIVATE KEY-----\n",
      {
        mode: 0o600,
      },
    );
    const garbage = await run("sign-plugins.ts", ["--key-file", garbageFile, ...signArgs]);
    expect(garbage.code, garbage.out).toBe(1);
    expect(garbage.out).toContain("The private key could not be read");
    expect(garbage.out).not.toContain("not-a-key-FAKE");
    expect(await readFile(join(plugin, "manifest.sig"), "utf8")).toBe(shipped);
  });

  it("verifies the seven plugins in the repository against the key pinned in the app", async () => {
    const verified = await run("sign-plugins.ts", ["--verify"]);
    expect(verified.code, verified.out).toBe(0);
    expect(verified.out).toContain("Verified 7 bundled plugins");
  });
});

describe("the release key check and the signed checksum list (scripts/sign-release.ts)", () => {
  it("check-key passes for the key's own public half and fails for any other, the pinned one included", async () => {
    const { dir } = await workFolder();
    const key = await throwawayKey(dir, "release");
    const other = await throwawayKey(dir, "other");

    const good = await run("sign-release.ts", [
      "check-key",
      "--key-file",
      key.privateFile,
      "--public-key-file",
      key.publicFile,
    ]);
    expect(good.code, good.out).toBe(0);
    expect(good.out).not.toContain(pemBody(key.privatePem));

    const mismatched = await run("sign-release.ts", [
      "check-key",
      "--key-file",
      key.privateFile,
      "--public-key-file",
      other.publicFile,
    ]);
    expect(mismatched.code, mismatched.out).toBe(1);
    expect(mismatched.out).toContain("The private key is not the release key");

    // What the release workflow runs: no flag, so the key pinned in the app is expected.
    const pinned = await run("sign-release.ts", ["check-key", "--key-file", key.privateFile]);
    expect(pinned.code, pinned.out).toBe(1);
    expect(pinned.out).not.toContain(pemBody(key.privatePem));

    expect(publicKeyPemOf(key.privatePem)).toBe(key.publicPem);
    expect(() => assertKeyMatches(key.privatePem, key.publicPem)).not.toThrow();
    expect(() => assertKeyMatches(key.privatePem, BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM)).toThrow(
      /not the release key/,
    );
  });

  // It starts the signing script eight times, each a new Node process: on a machine running the
  // whole suite that took past the 5 s default twice, at some 1.5 s alone.
  it("signs a checksum list, verifies it with every file, and fails on any change", async () => {
    const { dir } = await workFolder();
    const key = await throwawayKey(dir, "release");
    const other = await throwawayKey(dir, "other");
    const upload = join(dir, "upload");
    await mkdir(upload);
    // Names as the real release files have them, spaces included.
    const files = {
      "Astra Navi Desktop-1.0.0.AppImage": "app image bytes",
      "Astra Navi Desktop Setup 1.0.0.exe": "installer bytes",
      "edition-manifest.json": "{}\n",
    };
    const lines: string[] = [];
    for (const [name, content] of Object.entries(files)) {
      await writeFile(join(upload, name), content);
      lines.push(`${createHash("sha256").update(content).digest("hex")}  ${name}`);
    }
    const sums = join(upload, "SHA256SUMS.txt");
    await writeFile(sums, `${lines.join("\n")}\n`);
    const keyArgs = ["--public-key-file", key.publicFile];

    const unsigned = await run("sign-release.ts", ["verify-checksums", "--file", sums, ...keyArgs]);
    expect(unsigned.code, unsigned.out).toBe(1);
    expect(unsigned.out).toContain("SHA256SUMS.txt.sig is missing");

    const signed = await run("sign-release.ts", [
      "sign-checksums",
      "--key-file",
      key.privateFile,
      "--file",
      sums,
      ...keyArgs,
    ]);
    expect(signed.code, signed.out).toBe(0);
    expect(signed.out).not.toContain(pemBody(key.privatePem));
    const good = await run("sign-release.ts", ["verify-checksums", "--file", sums, ...keyArgs]);
    expect(good.code, good.out).toBe(0);
    expect(good.out).toContain("signature good, 3 files match");

    // The wrong key, and the key pinned in the app, did not sign it.
    for (const args of [["--public-key-file", other.publicFile], []]) {
      const wrong = await run("sign-release.ts", ["verify-checksums", "--file", sums, ...args]);
      expect(wrong.code, wrong.out).toBe(1);
      expect(wrong.out).toContain("not the release key's signature");
    }

    // One byte of a release file.
    const restoreFile = await flipOneByte(join(upload, "Astra Navi Desktop Setup 1.0.0.exe"), 3);
    const changedFile = await run("sign-release.ts", [
      "verify-checksums",
      "--file",
      sums,
      ...keyArgs,
    ]);
    expect(changedFile.code, changedFile.out).toBe(1);
    expect(changedFile.out).toContain(
      "Astra Navi Desktop Setup 1.0.0.exe does not match its SHA-256 in the list.",
    );
    await restoreFile();

    // One byte of the list: a digest swapped for another is caught by the signature.
    const restoreList = await flipOneByte(sums, 5);
    const changedList = await run("sign-release.ts", [
      "verify-checksums",
      "--file",
      sums,
      ...keyArgs,
    ]);
    expect(changedList.code, changedList.out).toBe(1);
    expect(changedList.out).toContain("not the release key's signature");
    await restoreList();

    // A file the list names that was not uploaded.
    await rm(join(upload, "edition-manifest.json"));
    const missing = await run("sign-release.ts", ["verify-checksums", "--file", sums, ...keyArgs]);
    expect(missing.code, missing.out).toBe(1);
    expect(missing.out).toContain("edition-manifest.json is named in the list and is not there.");
  }, testLimit(30_000));

  it("refuses to sign a checksum list with a key that is not the expected one", async () => {
    const { dir } = await workFolder();
    const key = await throwawayKey(dir, "release");
    const sums = join(dir, "SHA256SUMS.txt");
    await writeFile(sums, `${"a".repeat(64)}  file.bin\n`);
    const refused = await run("sign-release.ts", [
      "sign-checksums",
      "--key-file",
      key.privateFile,
      "--file",
      sums,
    ]);
    expect(refused.code, refused.out).toBe(1);
    expect(refused.out).toContain("The private key is not the release key");
    await expect(readFile(`${sums}.sig`)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps a plugin signature and a checksum signature from standing in for each other", async () => {
    const { dir, plugin } = await workFolder();
    const key = await throwawayKey(dir, "release");
    const sums = Buffer.from(`${"b".repeat(64)}  file.bin\n`);
    const signature = signChecksums(sums, key.privatePem);
    expect(verifyChecksumsSignature(sums, signature, key.publicPem)).toBe(true);
    expect(verifyChecksumsSignature(sums, signature, BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM)).toBe(
      false,
    );
    expect(CHECKSUMS_SIGNATURE_CONTEXT).toMatch(/^astra-navi release checksums v\d+\n$/);

    // A manifest's signature is over the manifest alone; over the same bytes as a checksum
    // list it is not a checksum signature, because that one is made with the words in front.
    const manifest = PluginManifestSchema.parse(
      JSON.parse(await readFile(join(plugin, "manifest.json"), "utf8")),
    );
    const manifestSignature = signPluginManifest(manifest, key.privatePem);
    const signedBytes = canonicalJsonBytes(manifest);
    expect(verify(null, signedBytes, key.publicPem, Buffer.from(manifestSignature, "base64"))).toBe(
      true,
    );
    expect(verifyChecksumsSignature(signedBytes, manifestSignature, key.publicPem)).toBe(false);
    expect(verifyChecksumsSignature(sums, "", key.publicPem)).toBe(false);
    expect(verifyChecksumsSignature(sums, "not base64 !!", key.publicPem)).toBe(false);
  });

  it("reads a checksum list strictly", () => {
    const digest = "c".repeat(64);
    expect([...parseChecksums(`${digest}  a b.exe\n${digest} *c.zip\n`)]).toEqual([
      ["a b.exe", digest],
      ["c.zip", digest],
    ]);
    for (const bad of [
      "",
      `${digest}  ../escape\n`,
      `${digest}  sub/file\n`,
      `${digest}  a\n${digest}  a\n`,
      `${digest.slice(1)}  short\n`,
      `${digest.toUpperCase()}  upper\n`,
      "not a line\n",
    ]) {
      expect(() => parseChecksums(bad), JSON.stringify(bad)).toThrow();
    }
  });

  it("renews an already-expired signed runtime manifest without installer binaries and rejects tampering", async () => {
    const { dir } = await workFolder();
    const key = await throwawayKey(dir, "release");
    const otherKey = await throwawayKey(dir, "other");
    const installerName = "Astra.Navi.Desktop.1.0.0-beta.6.AppImage";
    const installerBytes = Buffer.from("installer-bytes-for-renewal-test");
    const installerSha = createHash("sha256").update(installerBytes).digest("hex");
    await writeFile(join(dir, installerName), installerBytes);

    const sumsPath = join(dir, "SHA256SUMS.txt");
    const sumsBytes = Buffer.from(`${installerSha}  ${installerName}\n`, "utf8");
    await writeFile(sumsPath, sumsBytes);
    await writeFile(`${sumsPath}.sig`, `${signChecksums(sumsBytes, key.privatePem)}\n`, "utf8");

    // Sign an initial manifest 45 days in the past so it is ALREADY expired today.
    const pastMs = Date.now() - 45 * 24 * 60 * 60 * 1000;
    const oldManifest = await signRuntimeManifestFromChecksums({
      checksumsPath: sumsPath,
      version: "1.0.0-beta.6",
      tag: "v1.0.0-beta.6",
      repo: "bwiemz/astra-navi-desktop",
      sequenceNumber: 100,
      rollbackFloor: 100,
      lifetimeDays: 30,
      nowMs: pastMs,
      privateKeyPem: key.privatePem,
      expectedPublicKeyPem: key.publicPem,
    });
    const manifestPath = join(dir, "runtime-manifest.json");
    await writeFile(manifestPath, `${JSON.stringify(oldManifest, null, 2)}\n`, "utf8");

    // Remove the installer binary to prove renewal needs ONLY manifest + signed SHA256SUMS.
    await rm(join(dir, installerName));

    const renewedPath = join(dir, "runtime-manifest.renewed.json");
    const cliRenew = await run("sign-release.ts", [
      "renew-runtime-manifest",
      "--key-file",
      key.privateFile,
      "--public-key-file",
      key.publicFile,
      "--manifest",
      manifestPath,
      "--checksums",
      sumsPath,
      "--out",
      renewedPath,
      "--lifetime-days",
      "30",
    ]);
    expect(cliRenew.code, cliRenew.out).toBe(0);

    const renewed = JSON.parse(await readFile(renewedPath, "utf8")) as typeof oldManifest;
    expect(renewed.appVersion).toBe("1.0.0-beta.6");
    expect(renewed.tag).toBe("v1.0.0-beta.6");
    expect(renewed.artifacts).toEqual(oldManifest.artifacts);
    expect(renewed.sequenceNumber).toBeGreaterThan(oldManifest.sequenceNumber);
    expect(Date.parse(renewed.expiresAt) - Date.parse(renewed.issuedAt)).toBeLessThanOrEqual(
      30 * 24 * 60 * 60 * 1000,
    );
    expect(Date.parse(renewed.expiresAt)).toBeGreaterThan(Date.now());

    const verifyCli = await run("sign-release.ts", [
      "verify-runtime-manifest",
      "--file",
      renewedPath,
      "--manifest-only",
      "--checksums",
      sumsPath,
      "--public-key-file",
      key.publicFile,
    ]);
    expect(verifyCli.code, verifyCli.out).toBe(0);

    // Fail-closed: wrong private key.
    await expect(
      renewRuntimeManifestFromExisting({
        manifestPath,
        checksumsPath: sumsPath,
        privateKeyPem: otherKey.privatePem,
        expectedPublicKeyPem: key.publicPem,
      }),
    ).rejects.toThrow(/not the release key/);

    // Fail-closed: forged existing manifest signature.
    const forgedPath = join(dir, "forged.json");
    await writeFile(
      forgedPath,
      JSON.stringify({ ...oldManifest, signature: Buffer.alloc(64, 7).toString("base64") }),
      "utf8",
    );
    await expect(
      renewRuntimeManifestFromExisting({
        manifestPath: forgedPath,
        checksumsPath: sumsPath,
        privateKeyPem: key.privatePem,
        expectedPublicKeyPem: key.publicPem,
      }),
    ).rejects.toThrow(/failed authentication/);

    // Fail-closed: tampered SHA256SUMS.txt.sig.
    const badSumsDir = join(dir, "bad-sums");
    await mkdir(badSumsDir);
    const badSumsPath = join(badSumsDir, "SHA256SUMS.txt");
    await writeFile(badSumsPath, sumsBytes);
    await writeFile(`${badSumsPath}.sig`, `${Buffer.alloc(64, 9).toString("base64")}\n`, "utf8");
    await expect(
      renewRuntimeManifestFromExisting({
        manifestPath,
        checksumsPath: badSumsPath,
        privateKeyPem: key.privatePem,
        expectedPublicKeyPem: key.publicPem,
      }),
    ).rejects.toThrow(/Checksum signature verification failed/);

    // Fail-closed: valid signed SHA256SUMS.txt whose hash differs from the manifest artifact.
    const mismatchDir = join(dir, "mismatch-sums");
    await mkdir(mismatchDir);
    const mismatchSumsPath = join(mismatchDir, "SHA256SUMS.txt");
    const mismatchBytes = Buffer.from(`${"f".repeat(64)}  ${installerName}\n`, "utf8");
    await writeFile(mismatchSumsPath, mismatchBytes);
    await writeFile(
      `${mismatchSumsPath}.sig`,
      `${signChecksums(mismatchBytes, key.privatePem)}\n`,
      "utf8",
    );
    await expect(
      renewRuntimeManifestFromExisting({
        manifestPath,
        checksumsPath: mismatchSumsPath,
        privateKeyPem: key.privatePem,
        expectedPublicKeyPem: key.publicPem,
      }),
    ).rejects.toThrow(/does not match signed SHA256SUMS\.txt/);
  }, testLimit(30_000));

  it("selects the highest published SemVer release tag (including pre-releases) while skipping drafts", async () => {
    expect(
      selectLatestPublishedReleaseTag([
        { tag_name: "v1.0.0-beta.4", prerelease: true },
        { tag_name: "v2.0.0", draft: true },
        { tag_name: "v1.0.0-beta.6", prerelease: true },
        { tag_name: "not-a-semver" },
        { tag_name: "v1.0.0-beta.5", prerelease: true },
      ]),
    ).toBe("v1.0.0-beta.6");
    expect(
      selectLatestPublishedReleaseTag([
        { tag_name: "v1.0.0-beta.6", prerelease: true },
        { tag_name: "v1.0.0", prerelease: false },
      ]),
    ).toBe("v1.0.0");
    expect(selectLatestPublishedReleaseTag([{ tag_name: "v1.0.0", draft: true }])).toBeNull();

    const { dir } = await workFolder();
    const listFile = join(dir, "releases.json");
    await writeFile(
      listFile,
      JSON.stringify([
        { tag_name: "v1.0.0-beta.3", prerelease: true },
        { tag_name: "v1.0.0-beta.6", prerelease: true },
        { tag_name: "v1.0.0-rc.1", draft: true },
      ]),
    );
    const cli = await run("sign-release.ts", ["resolve-release-tag", "--file", listFile]);
    expect(cli.code, cli.out).toBe(0);
    expect(cli.out.trim()).toBe("v1.0.0-beta.6");
  });

  it("countersigns expired manifests using only the dedicated online timestamp key (TUF two-key split)", async () => {
    const { dir } = await workFolder();
    const rootKey = await throwawayKey(dir, "root");
    const tsKey = await throwawayKey(dir, "timestamp");
    const wrongKey = await throwawayKey(dir, "wrong");

    const installerName = "Astra.Navi.Desktop.1.0.0-beta.6.AppImage";
    const installerBytes = Buffer.from("tuf-two-key-installer-bytes");
    const installerSha = createHash("sha256").update(installerBytes).digest("hex");
    await writeFile(join(dir, installerName), installerBytes);

    const sumsPath = join(dir, "SHA256SUMS.txt");
    const sumsBytes = Buffer.from(`${installerSha}  ${installerName}\n`, "utf8");
    await writeFile(sumsPath, sumsBytes);
    await writeFile(`${sumsPath}.sig`, `${signChecksums(sumsBytes, rootKey.privatePem)}\n`, "utf8");

    const pastMs = Date.now() - 45 * 24 * 60 * 60 * 1000;
    const baseManifest = await signRuntimeManifestFromChecksums({
      checksumsPath: sumsPath,
      version: "1.0.0-beta.6",
      tag: "v1.0.0-beta.6",
      repo: "bwiemz/astra-navi-desktop",
      sequenceNumber: 100,
      rollbackFloor: 100,
      lifetimeDays: 30,
      nowMs: pastMs,
      privateKeyPem: rootKey.privatePem,
      expectedPublicKeyPem: rootKey.publicPem,
    });
    const manifestPath = join(dir, "runtime-manifest.json");
    await writeFile(manifestPath, `${JSON.stringify(baseManifest, null, 2)}\n`, "utf8");
    await rm(join(dir, installerName));

    // check-timestamp-key accepts only the matching timestamp key.
    const checkOk = await run("sign-release.ts", [
      "check-timestamp-key",
      "--key-file",
      tsKey.privateFile,
      "--timestamp-public-key-file",
      tsKey.publicFile,
    ]);
    expect(checkOk.code, checkOk.out).toBe(0);
    const checkBad = await run("sign-release.ts", [
      "check-timestamp-key",
      "--key-file",
      rootKey.privateFile,
      "--timestamp-public-key-file",
      tsKey.publicFile,
    ]);
    expect(checkBad.code, checkBad.out).toBe(1);

    // Renew with ONLY the timestamp key (never passing root private key).
    const renewedPath = join(dir, "runtime-manifest.renewed.json");
    const cliRenew = await run("sign-release.ts", [
      "renew-runtime-manifest",
      "--timestamp-key-file",
      tsKey.privateFile,
      "--public-key-file",
      rootKey.publicFile,
      "--timestamp-public-key-file",
      tsKey.publicFile,
      "--manifest",
      manifestPath,
      "--checksums",
      sumsPath,
      "--out",
      renewedPath,
      "--lifetime-days",
      "30",
    ]);
    expect(cliRenew.code, cliRenew.out).toBe(0);

    const renewed = JSON.parse(await readFile(renewedPath, "utf8")) as typeof baseManifest & {
      timestampAttestation?: { sequenceNumber: number; issuedAt: string; expiresAt: string; signature: string };
    };
    // Immutable base manifest + root signature MUST remain byte-for-byte identical.
    expect(renewed.signature).toBe(baseManifest.signature);
    expect(renewed.artifacts).toEqual(baseManifest.artifacts);
    expect(renewed.sequenceNumber).toBe(baseManifest.sequenceNumber);
    expect(renewed.timestampAttestation?.sequenceNumber).toBeGreaterThan(baseManifest.sequenceNumber);

    const verifyCli = await run("sign-release.ts", [
      "verify-runtime-manifest",
      "--file",
      renewedPath,
      "--manifest-only",
      "--checksums",
      sumsPath,
      "--public-key-file",
      rootKey.publicFile,
      "--timestamp-public-key-file",
      tsKey.publicFile,
    ]);
    expect(verifyCli.code, verifyCli.out).toBe(0);
    expect(verifyCli.out).not.toMatch(/warning/i);

    // A root signature 150 days old still verifies, and the command says how long it lasts.
    const agedPath = join(dir, "runtime-manifest.aged.json");
    const agedMs = Date.now() - 151 * 24 * 60 * 60 * 1000;
    const { signature: _signature, timestampAttestation: _attestation, ...unsigned } = renewed;
    void _signature;
    void _attestation;
    await writeFile(
      agedPath,
      JSON.stringify(
        signRuntimeManifest(
          {
            ...unsigned,
            issuedAt: new Date(agedMs).toISOString(),
            expiresAt: new Date(agedMs + 30 * 24 * 60 * 60 * 1000).toISOString(),
          },
          rootKey.privatePem,
        ),
      ),
      "utf8",
    );
    const agedRenewed = join(dir, "runtime-manifest.aged-renewed.json");
    const warningsFile = join(dir, "warnings.txt");
    const keyFlags = ["--public-key-file", rootKey.publicFile, "--timestamp-public-key-file", tsKey.publicFile];
    const agedRenew = await run("sign-release.ts", [
      "renew-runtime-manifest",
      "--timestamp-key-file",
      tsKey.privateFile,
      "--manifest",
      agedPath,
      "--checksums",
      sumsPath,
      "--out",
      agedRenewed,
      ...keyFlags,
    ]);
    expect(agedRenew.code, agedRenew.out).toBe(0);
    const agedVerify = await run("sign-release.ts", [
      "verify-runtime-manifest",
      "--file",
      agedRenewed,
      "--manifest-only",
      "--checksums",
      sumsPath,
      "--warnings-file",
      warningsFile,
      ...keyFlags,
    ]);
    expect(agedVerify.code, agedVerify.out).toBe(0);
    expect(agedVerify.out).toMatch(/151 days old.*180-day cap/);
    expect(await readFile(warningsFile, "utf8")).toMatch(/^v\S+: .*151 days old.*\n$/);

    // Fail-closed: wrong timestamp key or root key passed as timestamp key.
    await expect(
      countersignRuntimeManifestTimestamp({
        manifestPath,
        checksumsPath: sumsPath,
        timestampPrivateKeyPem: wrongKey.privatePem,
        expectedPublicKeyPem: rootKey.publicPem,
        expectedTimestampPublicKeyPem: tsKey.publicPem,
      }),
    ).rejects.toThrow(/not the release key/);
    await expect(
      countersignRuntimeManifestTimestamp({
        manifestPath,
        checksumsPath: sumsPath,
        timestampPrivateKeyPem: rootKey.privatePem,
        expectedPublicKeyPem: rootKey.publicPem,
        expectedTimestampPublicKeyPem: tsKey.publicPem,
      }),
    ).rejects.toThrow(/not the release key/);

    // Fail-closed: tampered base artifact rejected even with valid timestamp key.
    const tamperedBasePath = join(dir, "tampered-base.json");
    await writeFile(
      tamperedBasePath,
      JSON.stringify({
        ...baseManifest,
        artifacts: [{ ...baseManifest.artifacts[0], sha256: "e".repeat(64) }],
      }),
    );
    await expect(
      countersignRuntimeManifestTimestamp({
        manifestPath: tamperedBasePath,
        checksumsPath: sumsPath,
        timestampPrivateKeyPem: tsKey.privatePem,
        expectedPublicKeyPem: rootKey.publicPem,
        expectedTimestampPublicKeyPem: tsKey.publicPem,
      }),
    ).rejects.toThrow(/failed root authentication/);
  }, testLimit(30_000));
});
