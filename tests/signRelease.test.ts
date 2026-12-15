import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { signBundledPlugins } from "../scripts/sign-plugins.ts";
import {
  assertKeyMatches,
  normalizePrivateKeyPem,
  publicKeyPemOf,
  readPrivateKeyFile,
  signChecksums,
  signRuntimeManifestFromChecksums,
  verifyChecksumsSignature,
  verifyRuntimeManifestFile,
} from "../scripts/sign-release.ts";
import { BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM } from "../src/core/pluginSigning.ts";
import { testLimit } from "./helpers/testLimit.ts";

const repoRoot = dirname(import.meta.dirname);
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix = "astra-sign-release-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeEd25519KeyPair(): { privatePem: string; publicPem: string } {
  const pair = generateKeyPairSync("ed25519");
  return {
    privatePem: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicPem: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

function pemBody(pem: string): string {
  return pem
    .replace(/\r/g, "")
    .split("\n")
    .filter((line) => line && !line.startsWith("-----"))
    .join("");
}

function runScript(
  script: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = {},
): Promise<{ code: number; out: string }> {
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

describe("sign-release PEM transport normalization & strict Ed25519 key checks", () => {
  it("accepts standard, BOM+CRLF, quoted, literal-\\n, space-flattened, and base64-encoded Ed25519 PKCS#8 PEMs identically", () => {
    const { privatePem, publicPem } = makeEd25519KeyPair();
    const crlfPem = privatePem.replace(/\n/g, "\r\n");
    const bomCrlfPem = `\uFEFF  \r\n${crlfPem}  \r\n`;
    const literalNewlinePem = privatePem.trim().replace(/\n/g, "\\n");
    // Mirrors `.github/workflows/release.yml`: `printf '%s\n' "${PLUGIN_RELEASE_KEY_PEM}" > file`
    const literalNewlineWithTrailingLf = `${literalNewlinePem}\n`;
    const literalCrlfPem = `${privatePem.trim().replace(/\n/g, "\\r\\n")}\n`;
    const doubleQuotedPem = `"${literalNewlinePem}"\n`;
    const singleQuotedPem = `'${crlfPem.trim()}'\n`;
    const spaceFlattenedPem = `${privatePem.replace(/\n+/g, " ").trim()}\n`;
    const indentedPem = privatePem
      .split("\n")
      .map((line) => (line ? `    ${line}  ` : line))
      .join("\n");
    const base64SingleLine = Buffer.from(privatePem, "utf8").toString("base64");
    const base64Wrapped = `${(base64SingleLine.match(/.{1,64}/g) ?? [base64SingleLine]).join("\r\n")}\r\n`;
    const base64OfCrlf = Buffer.from(`\uFEFF${crlfPem}`, "utf8").toString("base64");
    const base64OfLiteralNewline = Buffer.from(literalNewlinePem, "utf8").toString("base64");

    const variants: Array<[string, string]> = [
      ["standard PKCS#8 PEM", privatePem],
      ["CRLF PEM", crlfPem],
      ["UTF-8 BOM + CRLF + whitespace", bomCrlfPem],
      ["literal-\\n single-line PEM", literalNewlinePem],
      ["literal-\\n PEM with trailing LF (CI printf)", literalNewlineWithTrailingLf],
      ["literal-\\r\\n PEM with trailing LF", literalCrlfPem],
      ["double-quoted literal-\\n PEM", doubleQuotedPem],
      ["single-quoted CRLF PEM", singleQuotedPem],
      ["space-flattened single-line PEM", spaceFlattenedPem],
      ["indented multiline PEM", indentedPem],
      ["base64-encoded single-line PEM", base64SingleLine],
      ["base64-encoded line-wrapped PEM", base64Wrapped],
      ["base64-encoded BOM+CRLF PEM", base64OfCrlf],
      ["base64-encoded literal-\\n PEM", base64OfLiteralNewline],
    ];

    const sampleSums = Buffer.from(`${"a".repeat(64)}  Astra Navi Desktop-1.0.0-beta.2.AppImage\n`);
    const baselineSig = signChecksums(sampleSums, privatePem);

    for (const [label, encoded] of variants) {
      expect(publicKeyPemOf(encoded), label).toBe(publicPem);
      expect(() => assertKeyMatches(encoded, publicPem), label).not.toThrow();
      const sig = signChecksums(sampleSums, encoded);
      expect(sig, label).toBe(baselineSig);
      expect(verifyChecksumsSignature(sampleSums, sig, publicPem), label).toBe(true);
    }
  });

  it("signs runtime manifests and bundled plugins identically with transport-encoded keys", async () => {
    const dir = await makeTempDir();
    const { privatePem, publicPem } = makeEd25519KeyPair();

    const uploadDir = join(dir, "upload");
    await mkdir(uploadDir, { recursive: true });
    const artifactName = "Astra Navi Desktop-1.0.0-beta.2.AppImage";
    const artifactBytes = Buffer.from("synthetic appimage payload for signing test\n");
    await writeFile(join(uploadDir, artifactName), artifactBytes);
    const sha = createHash("sha256").update(artifactBytes).digest("hex");
    const checksumsPath = join(uploadDir, "SHA256SUMS.txt");
    await writeFile(checksumsPath, `${sha}  ${artifactName}\n`, "utf8");

    const nowMs = Date.UTC(2026, 11, 15, 12, 0, 0);
    const base64Key = Buffer.from(privatePem, "utf8").toString("base64");
    const literalNewlineKey = `${privatePem.trim().replace(/\n/g, "\\n")}\n`;

    const stdManifest = await signRuntimeManifestFromChecksums({
      checksumsPath,
      version: "1.0.0-beta.2",
      tag: "v1.0.0-beta.2",
      nowMs,
      privateKeyPem: privatePem,
      expectedPublicKeyPem: publicPem,
    });
    const b64Manifest = await signRuntimeManifestFromChecksums({
      checksumsPath,
      version: "1.0.0-beta.2",
      tag: "v1.0.0-beta.2",
      nowMs,
      privateKeyPem: base64Key,
      expectedPublicKeyPem: publicPem,
    });
    const litManifest = await signRuntimeManifestFromChecksums({
      checksumsPath,
      version: "1.0.0-beta.2",
      tag: "v1.0.0-beta.2",
      nowMs,
      privateKeyPem: literalNewlineKey,
      expectedPublicKeyPem: publicPem,
    });

    expect(b64Manifest).toEqual(stdManifest);
    expect(litManifest).toEqual(stdManifest);

    const manifestOut = join(uploadDir, "runtime-manifest.json");
    await writeFile(manifestOut, `${JSON.stringify(b64Manifest, null, 2)}\n`, "utf8");
    const verified = await verifyRuntimeManifestFile(manifestOut, {
      publicKeyPem: publicPem,
      artifactsDir: uploadDir,
      nowMs: () => nowMs + 60_000,
    });
    expect(verified.ok, JSON.stringify(verified.problems)).toBe(true);

    // Bundled plugin signing also handles env/programmatic transport-encoded keys identically.
    const pluginsDir = join(dir, "plugins");
    await cp(join(repoRoot, "plugins", "coding-companion"), join(pluginsDir, "coding-companion"), {
      recursive: true,
    });
    await signBundledPlugins(privatePem, pluginsDir, { expectedPublicKeyPem: publicPem });
    const stdPluginSig = await readFile(
      join(pluginsDir, "coding-companion", "manifest.sig"),
      "utf8",
    );

    await signBundledPlugins(base64Key, pluginsDir, { expectedPublicKeyPem: publicPem });
    const b64PluginSig = await readFile(
      join(pluginsDir, "coding-companion", "manifest.sig"),
      "utf8",
    );
    expect(b64PluginSig).toBe(stdPluginSig);

    await signBundledPlugins(literalNewlineKey, pluginsDir, { expectedPublicKeyPem: publicPem });
    const litPluginSig = await readFile(
      join(pluginsDir, "coding-companion", "manifest.sig"),
      "utf8",
    );
    expect(litPluginSig).toBe(stdPluginSig);
  });

  it(
    "works end-to-end via CLI with CI-written literal-\\n and base64 key files without printing key material",
    async () => {
      const dir = await makeTempDir();
      const { privatePem, publicPem } = makeEd25519KeyPair();
      const body = pemBody(privatePem);

      const publicFile = join(dir, "release-public.pem");
      await writeFile(publicFile, publicPem, "utf8");

      const uploadDir = join(dir, "upload");
      await mkdir(uploadDir, { recursive: true });
      const artifact = "Astra Navi Desktop-1.0.0-beta.2.AppImage";
      await writeFile(join(uploadDir, artifact), "appimage bytes", "utf8");
      const digest = createHash("sha256").update("appimage bytes").digest("hex");
      const sumsPath = join(uploadDir, "SHA256SUMS.txt");
      await writeFile(sumsPath, `${digest}  ${artifact}\n`, "utf8");

      const keyFiles: Array<[string, string]> = [
        ["literal-nl.pem", `${privatePem.trim().replace(/\n/g, "\\n")}\n`],
        ["base64.pem", `${Buffer.from(privatePem, "utf8").toString("base64")}\n`],
        ["bom-crlf.pem", `\uFEFF${privatePem.replace(/\n/g, "\r\n")}`],
      ];

      for (const [filename, content] of keyFiles) {
        const keyPath = join(dir, filename);
        await writeFile(keyPath, content, { mode: 0o600 });

        const checked = await runScript("sign-release.ts", [
          "check-key",
          "--key-file",
          keyPath,
          "--public-key-file",
          publicFile,
        ]);
        expect(checked.code, `${filename}: ${checked.out}`).toBe(0);
        expect(checked.out).not.toContain(body);

        const signed = await runScript("sign-release.ts", [
          "sign-checksums",
          "--key-file",
          keyPath,
          "--file",
          sumsPath,
          "--public-key-file",
          publicFile,
        ]);
        expect(signed.code, `${filename}: ${signed.out}`).toBe(0);
        expect(signed.out).not.toContain(body);

        const manifestPath = join(uploadDir, `runtime-manifest-${filename}.json`);
        const signedManifest = await runScript("sign-release.ts", [
          "sign-runtime-manifest",
          "--key-file",
          keyPath,
          "--checksums",
          sumsPath,
          "--version",
          "1.0.0-beta.2",
          "--tag",
          "v1.0.0-beta.2",
          "--out",
          manifestPath,
          "--public-key-file",
          publicFile,
        ]);
        expect(signedManifest.code, `${filename}: ${signedManifest.out}`).toBe(0);
        expect(signedManifest.out).not.toContain(body);
      }

      // `readPrivateKeyFile` still refuses group/world-readable key files on POSIX.
      if (process.platform !== "win32") {
        const looseKey = join(dir, "loose.pem");
        await writeFile(looseKey, privatePem, { mode: 0o644 });
        await chmod(looseKey, 0o644);
        await expect(readPrivateKeyFile(looseKey)).rejects.toThrow(/can be read by other users/);
      }
    },
    testLimit(30_000),
  );

  it("rejects non-Ed25519 keys (RSA, EC, Ed448, X25519) in both raw and base64 PEM forms without leaking key bytes", () => {
    const nonEd25519: Array<[string, string, string]> = [
      [
        "rsa",
        generateKeyPairSync("rsa", { modulusLength: 2048 })
          .privateKey.export({ type: "pkcs8", format: "pem" })
          .toString(),
        "rsa",
      ],
      [
        "ec",
        generateKeyPairSync("ec", { namedCurve: "prime256v1" })
          .privateKey.export({ type: "pkcs8", format: "pem" })
          .toString(),
        "ec",
      ],
      [
        "ed448",
        generateKeyPairSync("ed448").privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
        "ed448",
      ],
      [
        "x25519",
        generateKeyPairSync("x25519")
          .privateKey.export({ type: "pkcs8", format: "pem" })
          .toString(),
        "x25519",
      ],
    ];

    for (const [label, pem, expectedType] of nonEd25519) {
      const fragment = pemBody(pem).slice(0, 32);
      const b64 = Buffer.from(pem, "utf8").toString("base64");
      for (const candidate of [pem, b64]) {
        let caught: Error | null = null;
        try {
          publicKeyPemOf(candidate);
        } catch (err) {
          caught = err as Error;
        }
        expect(caught, label).not.toBeNull();
        expect(caught?.message, label).toContain(
          `The private key is ${expectedType}, not Ed25519.`,
        );
        expect(caught?.message, label).not.toContain(fragment);
      }
    }
  });

  it("rejects corrupt, encrypted, public-only, double-base64, NUL-containing, and mismatched keys strictly without leaking secrets", () => {
    const { privatePem, publicPem } = makeEd25519KeyPair();
    const other = makeEd25519KeyPair();
    const doubleBase64 = Buffer.from(
      Buffer.from(privatePem, "utf8").toString("base64"),
      "utf8",
    ).toString("base64");
    const encryptedPem = generateKeyPairSync("ed25519")
      .privateKey.export({
        type: "pkcs8",
        format: "pem",
        cipher: "aes-256-cbc",
        passphrase: "test-passphrase-never-leaked",
      })
      .toString();

    const invalidInputs: Array<[string, string, string]> = [
      ["empty string", "", ""],
      ["whitespace only", "   \r\n\t  ", ""],
      [
        "corrupt PEM body",
        "-----BEGIN PRIVATE KEY-----\nSECRET_FRAGMENT_CORRUPT\n-----END PRIVATE KEY-----\n",
        "SECRET_FRAGMENT_CORRUPT",
      ],
      ["truncated PEM", privatePem.slice(0, 45), privatePem.slice(28, 45)],
      ["public key instead of private", publicPem, pemBody(publicPem).slice(0, 24)],
      [
        "base64-encoded public key",
        Buffer.from(publicPem, "utf8").toString("base64"),
        pemBody(publicPem).slice(0, 24),
      ],
      ["encrypted PKCS#8 PEM", encryptedPem, pemBody(encryptedPem).slice(0, 24)],
      ["double-base64-encoded PEM", doubleBase64, doubleBase64.slice(0, 24)],
      [
        "non-PEM base64 garbage",
        Buffer.from("SECRET_NOT_A_PEM_PAYLOAD", "utf8").toString("base64"),
        "SECRET_NOT_A_PEM_PAYLOAD",
      ],
      ["NUL byte injected", `${privatePem}\0`, pemBody(privatePem).slice(0, 24)],
    ];

    for (const [label, bad, forbiddenFragment] of invalidInputs) {
      let caught: Error | null = null;
      try {
        publicKeyPemOf(bad);
      } catch (err) {
        caught = err as Error;
      }
      expect(caught, label).not.toBeNull();
      expect(caught?.message, label).toBe(
        "The private key could not be read (expected an Ed25519 key as PKCS#8 PEM).",
      );
      if (forbiddenFragment) {
        expect(caught?.message, label).not.toContain(forbiddenFragment);
      }
    }

    // Double-base64 is NOT unwrapped by normalizePrivateKeyPem.
    expect(normalizePrivateKeyPem(doubleBase64)).toBe(doubleBase64);

    // Mismatched Ed25519 keys still fail strict assertKeyMatches against both another key and pinned key.
    const privateFragment = pemBody(privatePem);
    for (const candidate of [
      privatePem,
      privatePem.replace(/\n/g, "\r\n"),
      `${privatePem.trim().replace(/\n/g, "\\n")}\n`,
      Buffer.from(privatePem, "utf8").toString("base64"),
    ]) {
      for (const expectedPub of [other.publicPem, BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM]) {
        let caught: Error | null = null;
        try {
          assertKeyMatches(candidate, expectedPub);
        } catch (err) {
          caught = err as Error;
        }
        expect(caught).not.toBeNull();
        expect(caught?.message).toContain("The private key is not the release key");
        expect(caught?.message).not.toContain(privateFragment);
      }
    }
  });

  it("stays linear-time on pathological whitespace inputs and rejects non-Ed25519/NUL/corrupt keys in signBundledPlugins even without expectedPublicKeyPem", async () => {
    const pathological = `-----BEGIN PRIVATE KEY-----${" ".repeat(50_000)}!`;
    const started = performance.now();
    const normalized = normalizePrivateKeyPem(pathological);
    const elapsedMs = performance.now() - started;
    expect(normalized).toContain("-----BEGIN PRIVATE KEY-----");
    expect(elapsedMs).toBeLessThan(250);
    expect(() => publicKeyPemOf(pathological)).toThrow(/The private key could not be read/);

    const dir = await makeTempDir();
    const pluginsDir = join(dir, "plugins");
    const pluginDir = join(pluginsDir, "coding-companion");
    await cp(join(repoRoot, "plugins", "coding-companion"), pluginDir, { recursive: true });
    const sigPath = join(pluginDir, "manifest.sig");
    const originalSig = await readFile(sigPath, "utf8");

    const rsaPem = generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
    const { privatePem } = makeEd25519KeyPair();

    const rejectedCases: Array<[string, string, RegExp, string]> = [
      [
        "RSA key without expectedPublicKeyPem",
        rsaPem,
        /The private key is rsa, not Ed25519\./,
        pemBody(rsaPem).slice(0, 32),
      ],
      [
        "NUL-injected Ed25519 key without expectedPublicKeyPem",
        `${privatePem}\0`,
        /The private key could not be read/,
        pemBody(privatePem),
      ],
      [
        "corrupt PEM without expectedPublicKeyPem",
        "-----BEGIN PRIVATE KEY-----\nCORRUPT_PLUGIN_SECRET\n-----END PRIVATE KEY-----\n",
        /The private key could not be read/,
        "CORRUPT_PLUGIN_SECRET",
      ],
    ];

    for (const [label, badKey, expectedError, forbiddenFragment] of rejectedCases) {
      let caught: Error | null = null;
      try {
        await signBundledPlugins(badKey, pluginsDir);
      } catch (err) {
        caught = err as Error;
      }
      expect(caught, label).not.toBeNull();
      expect(caught?.message, label).toMatch(expectedError);
      expect(caught?.message, label).not.toContain(forbiddenFragment);
      expect(await readFile(sigPath, "utf8"), label).toBe(originalSig);
    }
  });
});
