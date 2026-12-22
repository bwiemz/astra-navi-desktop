import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  inspectSigningEnvironmentHooks,
  verifyReleaseReadiness,
} from "../scripts/verify-release-readiness.mjs";
import { testLimit } from "./helpers/testLimit.ts";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, "..");

const tempDirs: string[] = [];

async function makeTempRepo(): Promise<{
  root: string;
  privateKeyPem: string;
  publicKeyPem: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "astra-release-ready-"));
  tempDirs.push(root);

  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString().trim();

  await mkdir(join(root, "build"), { recursive: true });
  await mkdir(join(root, "scripts"), { recursive: true });
  await mkdir(join(root, ".github", "workflows"), { recursive: true });
  await mkdir(join(root, "src", "core"), { recursive: true });
  await mkdir(join(root, "src", "shared"), { recursive: true });
  await mkdir(join(root, "tests", "helpers"), { recursive: true });
  await mkdir(join(root, "out", "preload"), { recursive: true });

  await writeFile(
    join(root, "package.json"),
    JSON.stringify({ name: "fixture", version: "1.0.0", license: "MIT", dependencies: {}, devDependencies: {} }),
    "utf8",
  );
  await writeFile(
    join(root, "electron-builder.yml"),
    [
      "extraResources:",
      "  - from: hands",
      "    filter:",
      "      - '!win_hands.ps1'",
      "win:",
      "  signAndEditExecutable: true",
      "afterPack: scripts/apply-electron-fuses.mjs",
      "mac:",
      "  hardenedRuntime: true",
      "  gatekeeperAssess: false",
      "  entitlements: build/entitlements.mac.plist",
      "  entitlementsInherit: build/entitlements.mac.plist",
      "  notarize: true",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    join(root, "build", "entitlements.mac.plist"),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>\n`,
    "utf8",
  );
  await writeFile(
    join(root, "scripts", "sign-windows.ps1"),
    "Get-AuthenticodeSignature TimeStamperCertificate AZURE_CODE_SIGNING_ENDPOINT SIGNPATH_API_TOKEN ASTRA_NAVI_CERT_PFX\n",
    "utf8",
  );
  await writeFile(
    join(root, "scripts", "apply-electron-fuses.mjs"),
    [
      "[FuseV1Options.RunAsNode]: true",
      "[FuseV1Options.EnableCookieEncryption]: true",
      "[FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false",
      "[FuseV1Options.EnableNodeCliInspectArguments]: false",
      "[FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true",
      "[FuseV1Options.OnlyLoadAppFromAsar]: true",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    join(root, ".github", "workflows", "release.yml"),
    "PLUGIN_RELEASE_KEY_PEM sign-windows.ps1 -VerifyOnly -RequireAllTargets isTrustedReleaseRef\n",
    "utf8",
  );
  await writeFile(
    join(root, "electron.vite.config.ts"),
    'assert-self-contained-sandboxed-preloads output: { format: "cjs" }\n',
    "utf8",
  );
  for (const name of ["index.cjs", "settings.cjs", "workbench.cjs", "subtitles.cjs", "coach.cjs"]) {
    await writeFile(join(root, "out", "preload", name), 'const electron = require("electron");\n', "utf8");
  }
  await writeFile(
    join(root, "src", "core", "pluginSigning.ts"),
    `export const BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM = \`${publicKeyPem}\n\`;\n`,
    "utf8",
  );
  await writeFile(
    join(root, "src", "core", "sampleSealed.ts"),
    'export const SAMPLE_SEALED_FILE = "sample-state.enc";\n',
    "utf8",
  );
  await writeFile(
    join(root, "src", "core", "encryptedStore.ts"),
    'export const SELF_CHECKED_SEALED_FILES = new Set(["mcp-tools.lock.enc"]);\n',
    "utf8",
  );
  await writeFile(
    join(root, "src", "core", "profileBackup.ts"),
    'export const PROFILE_STATE_FILES = ["sample-state.enc"] as const;\n',
    "utf8",
  );
  await writeFile(
    join(root, "tests", "helpers", "zpDataDir.ts"),
    'export const SEALED_FILES = [["sample-state", "sample"]] as const;\n',
    "utf8",
  );

  // Create 7 properly signed synthetic plugins
  for (let i = 1; i <= 7; i += 1) {
    const id = `plug-${i}`;
    const dir = join(root, "plugins", id);
    await mkdir(dir, { recursive: true });
    const entrySrc = `export const id = "${id}";\n`;
    await writeFile(join(dir, "index.mjs"), entrySrc, "utf8");
    const sha256 = createHash("sha256").update(entrySrc, "utf8").digest("hex");
    const manifest = {
      author: "Fixture",
      defaultEnabled: false,
      description: "Fixture plugin",
      entry: "index.mjs",
      id,
      name: id,
      permissions: [],
      sha256,
      version: "1.0.0",
    };
    const canonical = Buffer.from(JSON.stringify(manifest), "utf8");
    const sig = sign(null, canonical, privateKeyPem).toString("base64");
    await writeFile(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    await writeFile(join(dir, "manifest.sig"), `${sig}\n`, "utf8");
  }

  return { root, privateKeyPem, publicKeyPem };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Phase 3 Track 3 (T-3a): Zero-Network Release-Readiness Guardrails", () => {
  it("passes all 7/7 offline release-readiness gates (incl. doc-counts) on the live repository via API and CLI", async () => {
    const report = await verifyReleaseReadiness({ rootDir: REPO_ROOT });
    expect(report.ok, JSON.stringify(report.checks, null, 2)).toBe(true);
    expect(report.passed).toBe(11);
    expect(report.total).toBe(11);
    expect(report.checks.find((c) => c.id === "stale_attestation")?.ok).toBe(true);
    expect(report.checks.find((c) => c.id === "catalog-pins")?.ok).toBe(true);
    expect(report.checks.find((c) => c.id === "claims-honesty")?.ok).toBe(true);
    expect(report.checks.find((c) => c.id === "electron-fuses")?.ok).toBe(true);

    const { stdout } = await execFileAsync(
      process.execPath,
      [join(REPO_ROOT, "scripts", "verify-release-readiness.mjs"), "--json"],
      { cwd: REPO_ROOT },
    );
    const cliReport = JSON.parse(stdout) as { ok: boolean; passed: number; total: number };
    expect(cliReport.ok).toBe(true);
    expect(cliReport.passed).toBe(11);
    expect(cliReport.total).toBe(11);
  }, testLimit(20_000));

  it("detects Windows Authenticode & macOS notarization signing env hooks cleanly", () => {
    const empty = inspectSigningEnvironmentHooks({});
    expect(empty.windowsConfigured).toBe(false);
    expect(empty.macConfigured).toBe(false);

    const configured = inspectSigningEnvironmentHooks({
      AZURE_CODE_SIGNING_ENDPOINT: "https://eus.codesigning.azure.net",
      AZURE_CODE_SIGNING_ACCOUNT: "astra-acct",
      AZURE_CODE_SIGNING_CERT_PROFILE: "astra-public",
      CSC_LINK: "base64-p12",
      CSC_KEY_PASSWORD: "secret",
      APPLE_API_KEY: "/tmp/AuthKey.p8",
      APPLE_API_KEY_ID: "ABC1234567",
      APPLE_API_ISSUER: "00000000-0000-0000-0000-000000000000",
    });
    expect(configured.windowsConfigured).toBe(true);
    expect(configured.windowsProviders.azureTrustedSigning).toBe(true);
    expect(configured.macConfigured).toBe(true);
    expect(configured.macHooks.notarizeApiKey).toBe(true);
  });

  it("fails closed on every single release-readiness regression (signing, Playwright, preload chunks, plugin tamper, registry drift, paid-edition gate)", async () => {
    const { root } = await makeTempRepo();

    // Baseline synthetic repo passes 7/7 (doc-counts skip-passes without README/CLAIMS)
    const baseline = await verifyReleaseReadiness({ rootDir: root, requireBuildOutput: true });
    expect(baseline.ok, JSON.stringify(baseline.checks, null, 2)).toBe(true);

    // 1. Missing signing env when --require-signing-env is set -> fails packaging-signing
    const noSignEnv = await verifyReleaseReadiness({
      rootDir: root,
      env: {},
      requireSigningEnv: true,
    });
    expect(noSignEnv.ok).toBe(false);
    expect(noSignEnv.checks.find((c) => c.id === "packaging-signing")?.ok).toBe(false);

    // 2. Dangerous get-task-allow entitlement in macOS plist -> fails packaging-signing
    await writeFile(
      join(root, "build", "entitlements.mac.plist"),
      `<plist><dict><key>com.apple.security.cs.allow-jit</key><true/><key>com.apple.security.get-task-allow</key><true/></dict></plist>`,
      "utf8",
    );
    const badPlist = await verifyReleaseReadiness({ rootDir: root });
    expect(badPlist.checks.find((c) => c.id === "packaging-signing")?.ok).toBe(false);

    // 3. Bundled Playwright -> fails zero-bundled-playwright
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({
        name: "fixture",
        license: "MIT",
        devDependencies: { playwright: "^1.50.0" },
      }),
      "utf8",
    );
    const badPkg = await verifyReleaseReadiness({ rootDir: root });
    expect(badPkg.checks.find((c) => c.id === "zero-bundled-playwright")?.ok).toBe(false);

    // 4. out/preload/chunks/ present -> fails preload-sandbox-bundling
    await mkdir(join(root, "out", "preload", "chunks"), { recursive: true });
    await writeFile(join(root, "out", "preload", "chunks", "shared.cjs"), "module.exports = {};", "utf8");
    const badPreload = await verifyReleaseReadiness({ rootDir: root, requireBuildOutput: true });
    expect(badPreload.checks.find((c) => c.id === "preload-sandbox-bundling")?.ok).toBe(false);

    // 5. Tampered plugin index.mjs -> fails bundled-plugins-signatures
    await writeFile(join(root, "plugins", "plug-1", "index.mjs"), 'export const id = "tampered";\n', "utf8");
    const badPlugin = await verifyReleaseReadiness({ rootDir: root });
    expect(badPlugin.checks.find((c) => c.id === "bundled-plugins-signatures")?.ok).toBe(false);

    // 6. Unregistered sealed .enc file in src/core -> fails zero-plaintext-registry-parity
    await writeFile(
      join(root, "src", "core", "rogueSealed.ts"),
      'export const ROGUE_SEALED_FILE = "unregistered-rogue.enc";\n',
      "utf8",
    );
    const badRegistry = await verifyReleaseReadiness({ rootDir: root });
    expect(badRegistry.checks.find((c) => c.id === "zero-plaintext-registry-parity")?.ok).toBe(
      false,
    );

    // 7. A paid-edition gate in src/ -> fails open-core-boundary
    await writeFile(
      join(root, "src", "core", "paywallViolation.ts"),
      'export function gate(edition: string) { return edition === "supporter"; }\n',
      "utf8",
    );
    const badOpenCore = await verifyReleaseReadiness({ rootDir: root });
    expect(badOpenCore.checks.find((c) => c.id === "open-core-boundary")?.ok).toBe(false);
  });
});
