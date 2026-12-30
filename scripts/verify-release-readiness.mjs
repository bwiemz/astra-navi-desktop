#!/usr/bin/env node
/**
 * Zero-network release-readiness verification gate (`T-3a` & Phase 3 Track 3).
 *
 * Verifies:
 * 1. Packaging & code-signing guardrails (`electron-builder.yml`, Windows Authenticode hooks in
 *    `scripts/sign-windows.ps1` and `.github/workflows/release.yml`, macOS Hardened Runtime +
 *    notarization hooks and `build/entitlements.mac.plist`).
 * 2. Zero bundled Playwright/Puppeteer dependencies in `package.json` or `electron-builder.yml`.
 * 3. Preload sandbox bundling invariant: zero `out/preload/chunks/` and zero relative `require()`
 *    splits across sandboxed preload entries.
 * 4. All 7/7 bundled `plugins/*` Ed25519 signatures and entry SHA-256 hashes against the pinned
 *    `BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM` in `src/core/pluginSigning.ts`.
 * 5. Zero-plaintext `dataDir` registry parity: every exported sealed `.enc` file constant in
 *    `src/core/` is tracked in BOTH `tests/helpers/zpDataDir.ts` and `src/core/profileBackup.ts`.
 * 6. Free-build invariants: MIT license, and no paid-edition switch anywhere in `src/` (no read of
 *    `ASTRA_NAVI_EDITION`, no edition or supporter gate). There is one edition, the free one.
 * 7. Documentation drift (`scripts/check-doc-counts.mjs`): README.md count markers match the live
 *    unit/E2E file and signed-plugin counts, no hand-typed test count in README.md/SECURITY.md
 *    contradicts them, and every repo path cited in `docs/CLAIMS.md` exists. Skipped (passing)
 *    only when `rootDir` has neither README.md nor docs/CLAIMS.md (synthetic fixture repos).
 *
 * Usage:
 *   node scripts/verify-release-readiness.mjs
 *   node scripts/verify-release-readiness.mjs --json
 *   node scripts/verify-release-readiness.mjs --require-build-output
 *   node scripts/verify-release-readiness.mjs --require-signing-env
 */

import { Buffer } from "node:buffer";
import console from "node:console";
import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { checkCatalogPins } from "./check-catalog-pins.mjs";
import { checkDocCounts } from "./check-doc-counts.mjs";
import { verifyClaimsAttestations } from "./update-claims-attestations.mjs";
import { verifyClaimsHonesty } from "./verify-claims-honesty.ts";

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const EXPECTED_PRELOAD_ENTRIES = [
  "index.cjs",
  "settings.cjs",
  "workbench.cjs",
  "subtitles.cjs",
  "coach.cjs",
];

const FORBIDDEN_BROWSER_AUTOMATION_PKGS = [
  "playwright",
  "playwright-core",
  "@playwright/test",
  "puppeteer",
  "puppeteer-core",
];

const IGNORED_SEALED_FILE_CONSTANTS = new Set([
  // Legacy read-once migration artifact; nothing writes it now.
  "config-secrets.enc",
  // Stored under snapshots/ subdirectory rather than top-level dataDir.
  "manifest.enc",
  // Pre-restore backup copy suffix inside pre-restore-backups/.
  ".copy.enc",
  // Stored beside those copies (`pre-restore-backups/`), only until a forget is through.
  "forget-in-copies.enc",
]);

/**
 * Recursively lists `.ts` files under `dir`.
 * @param {string} dir
 * @returns {Promise<string[]>}
 */
async function walkTsFiles(dir) {
  if (!existsSync(dir)) return [];
  const entries = await readdir(dir, { withFileTypes: true });
  const out = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await walkTsFiles(full)));
    } else if (entry.name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Reads a UTF-8 file or returns `null` when missing.
 * @param {string} filePath
 * @returns {Promise<string | null>}
 */
async function readTextIfExists(filePath) {
  if (!existsSync(filePath)) return null;
  return readFile(filePath, "utf8");
}

/**
 * Inspects signing environment hooks without leaking secret values.
 * @param {Record<string, string | undefined>} env
 */
export function inspectSigningEnvironmentHooks(env = process.env) {
  const has = (name) => typeof env[name] === "string" && env[name].trim().length > 0;
  const winAzure =
    has("AZURE_CODE_SIGNING_ENDPOINT") &&
    has("AZURE_CODE_SIGNING_ACCOUNT") &&
    (has("AZURE_CODE_SIGNING_CERT_PROFILE") || has("AZURE_CODE_SIGNING_CERT_PROFILE_PRIVATE"));
  const winSignPath =
    has("SIGNPATH_API_TOKEN") && has("SIGNPATH_ORG_SLUG") && has("SIGNPATH_PROJECT_SLUG");
  const winPfx = has("ASTRA_NAVI_CERT_PFX_B64") || has("ASTRA_NAVI_CERT_PFX");
  const macIdentity = has("CSC_LINK") && has("CSC_KEY_PASSWORD");
  const macNotarizeApiKey =
    has("APPLE_API_KEY") && has("APPLE_API_KEY_ID") && has("APPLE_API_ISSUER");
  const macNotarizeAppleId =
    has("APPLE_ID") && has("APPLE_APP_SPECIFIC_PASSWORD") && has("APPLE_TEAM_ID");
  const macNotarizeKeychain = has("APPLE_KEYCHAIN") && has("APPLE_KEYCHAIN_PROFILE");
  return {
    windowsConfigured: winAzure || winSignPath || winPfx,
    windowsProviders: {
      azureTrustedSigning: winAzure,
      signPath: winSignPath,
      pfx: winPfx,
    },
    macConfigured:
      macIdentity && (macNotarizeApiKey || macNotarizeAppleId || macNotarizeKeychain),
    macHooks: {
      signingIdentity: macIdentity,
      notarizeApiKey: macNotarizeApiKey,
      notarizeAppleId: macNotarizeAppleId,
      notarizeKeychain: macNotarizeKeychain,
    },
  };
}

/**
 * Check 1: Packaging & Windows/macOS code-signing guardrails (`T-3a`).
 * @param {string} root
 * @param {Record<string, string | undefined>} env
 * @param {boolean} requireSigningEnv
 */
async function checkPackagingAndSigning(root, env, requireSigningEnv) {
  const failures = [];
  const builderYml = await readTextIfExists(join(root, "electron-builder.yml"));
  if (!builderYml) {
    failures.push("Missing electron-builder.yml");
  } else {
    if (!/\bsignAndEditExecutable:\s*true\b/.test(builderYml)) {
      failures.push("electron-builder.yml missing win.signAndEditExecutable: true");
    }
    if (!/!win_hands\.ps1/.test(builderYml)) {
      failures.push("electron-builder.yml missing !win_hands.ps1 exclusion");
    }
    if (!/^mac:\s*$/m.test(builderYml)) {
      failures.push("electron-builder.yml missing mac: packaging block");
    }
    if (!/\bhardenedRuntime:\s*true\b/.test(builderYml)) {
      failures.push("electron-builder.yml missing mac.hardenedRuntime: true");
    }
    if (!/\bentitlements:\s*build\/entitlements\.mac\.plist\b/.test(builderYml)) {
      failures.push("electron-builder.yml missing mac.entitlements: build/entitlements.mac.plist");
    }
    if (!/\bentitlementsInherit:\s*build\/entitlements\.mac\.plist\b/.test(builderYml)) {
      failures.push(
        "electron-builder.yml missing mac.entitlementsInherit: build/entitlements.mac.plist",
      );
    }
    if (!/\bnotarize:\s*true\b/.test(builderYml)) {
      failures.push("electron-builder.yml missing mac.notarize: true");
    }
  }

  const macPlist = await readTextIfExists(join(root, "build", "entitlements.mac.plist"));
  if (!macPlist) {
    failures.push("Missing build/entitlements.mac.plist for macOS Hardened Runtime");
  } else {
    if (!macPlist.includes("<plist") || !macPlist.includes("com.apple.security.cs.allow-jit")) {
      failures.push("build/entitlements.mac.plist missing valid plist/JIT entitlement");
    }
    if (macPlist.includes("com.apple.security.get-task-allow")) {
      failures.push(
        "build/entitlements.mac.plist must not enable com.apple.security.get-task-allow (rejected by Apple notarization)",
      );
    }
  }

  const signPs1 = await readTextIfExists(join(root, "scripts", "sign-windows.ps1"));
  if (!signPs1) {
    failures.push("Missing scripts/sign-windows.ps1 Authenticode signing script");
  } else {
    for (const marker of [
      "Get-AuthenticodeSignature",
      "TimeStamperCertificate",
      "AZURE_CODE_SIGNING_ENDPOINT",
      "SIGNPATH_API_TOKEN",
      "ASTRA_NAVI_CERT_PFX",
    ]) {
      if (!signPs1.includes(marker)) {
        failures.push(`scripts/sign-windows.ps1 missing required hook: ${marker}`);
      }
    }
  }

  const releaseYml = await readTextIfExists(join(root, ".github", "workflows", "release.yml"));
  if (!releaseYml) {
    failures.push("Missing .github/workflows/release.yml");
  } else {
    for (const marker of [
      "PLUGIN_RELEASE_KEY_PEM",
      "sign-windows.ps1",
      "-VerifyOnly",
      "-RequireAllTargets",
      "isTrustedReleaseRef",
    ]) {
      if (!releaseYml.includes(marker)) {
        failures.push(`.github/workflows/release.yml missing required guardrail: ${marker}`);
      }
    }
  }

  const signingEnv = inspectSigningEnvironmentHooks(env);
  if (requireSigningEnv) {
    if (!signingEnv.windowsConfigured) {
      failures.push(
        "Windows Authenticode signing environment variables are not configured (--require-signing-env)",
      );
    }
    if (!signingEnv.macConfigured) {
      failures.push(
        "macOS signing & notarization environment variables are not configured (--require-signing-env)",
      );
    }
  }

  return {
    id: "packaging-signing",
    ok: failures.length === 0,
    detail:
      failures.length === 0
        ? `Windows Authenticode + macOS Hardened Runtime/notarization hooks verified (winEnv=${signingEnv.windowsConfigured}, macEnv=${signingEnv.macConfigured})`
        : failures.join("; "),
    failures,
    meta: { signingEnv },
  };
}

/**
 * Check 2: Zero bundled Playwright / Puppeteer dependencies.
 * @param {string} root
 */
async function checkZeroBundledPlaywright(root) {
  const failures = [];
  const pkgText = await readTextIfExists(join(root, "package.json"));
  if (!pkgText) {
    failures.push("Missing package.json");
  } else {
    const pkg = JSON.parse(pkgText);
    for (const section of [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
      "peerDependencies",
    ]) {
      const deps = pkg[section];
      if (!deps || typeof deps !== "object") continue;
      for (const depName of Object.keys(deps)) {
        const lower = depName.toLowerCase();
        if (
          FORBIDDEN_BROWSER_AUTOMATION_PKGS.includes(lower) ||
          lower.startsWith("@playwright/")
        ) {
          failures.push(`Forbidden bundled browser-automation dependency in ${section}: ${depName}`);
        }
      }
    }
  }

  const builderYml = await readTextIfExists(join(root, "electron-builder.yml"));
  if (builderYml && /\bplaywright\b/i.test(builderYml)) {
    failures.push("electron-builder.yml must not bundle Playwright");
  }

  return {
    id: "zero-bundled-playwright",
    ok: failures.length === 0,
    detail:
      failures.length === 0
        ? "Zero Playwright/Puppeteer dependencies in package.json or electron-builder.yml"
        : failures.join("; "),
    failures,
  };
}

/**
 * Check 3: Preload sandbox bundling invariant (zero `out/preload/chunks/`).
 * @param {string} root
 * @param {boolean} requireBuildOutput
 */
async function checkPreloadBundling(root, requireBuildOutput) {
  const failures = [];
  const viteConfig = await readTextIfExists(join(root, "electron.vite.config.ts"));
  if (!viteConfig) {
    failures.push("Missing electron.vite.config.ts");
  } else {
    if (!viteConfig.includes("assert-self-contained-sandboxed-preloads")) {
      failures.push("electron.vite.config.ts missing assert-self-contained-sandboxed-preloads guard");
    }
    if (!/format:\s*["']cjs["']/.test(viteConfig)) {
      failures.push("electron.vite.config.ts preload output must emit single-file CJS bundles");
    }
  }

  const preloadOutDir = join(root, "out", "preload");
  const chunksDir = join(preloadOutDir, "chunks");
  let checkedEntries = 0;

  if (existsSync(chunksDir)) {
    failures.push("Forbidden out/preload/chunks/ directory present (breaks Electron sandbox: true)");
  }

  if (existsSync(preloadOutDir)) {
    const entries = await readdir(preloadOutDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        failures.push(`Unexpected subdirectory inside out/preload/: ${entry.name}`);
      } else if (entry.name.endsWith(".cjs") || entry.name.endsWith(".js")) {
        const code = await readFile(join(preloadOutDir, entry.name), "utf8");
        if (/\brequire\(\s*["']\.\.?\//.test(code)) {
          failures.push(
            `Sandboxed preload bundle out/preload/${entry.name} contains a relative require()`,
          );
        }
        checkedEntries += 1;
      }
    }
    for (const expected of EXPECTED_PRELOAD_ENTRIES) {
      if (!existsSync(join(preloadOutDir, expected))) {
        failures.push(`Missing built preload entry out/preload/${expected}`);
      }
    }
  } else if (requireBuildOutput) {
    failures.push("out/preload/ is missing (--require-build-output requires `npm run build` first)");
  }

  return {
    id: "preload-sandbox-bundling",
    ok: failures.length === 0,
    detail:
      failures.length === 0
        ? existsSync(preloadOutDir)
          ? `0 out/preload/chunks/, ${checkedEntries} self-contained CJS preload bundles verified`
          : "electron.vite.config.ts sandboxed preload guard intact (out/preload not built yet)"
        : failures.join("; "),
    failures,
  };
}

/**
 * Recursively sorts object keys using `localeCompare` to match `src/core/pluginSdk.ts`.
 * @param {unknown} value
 * @returns {unknown}
 */
function sortJsonValue(value) {
  if (Array.isArray(value)) return value.map(sortJsonValue);
  if (typeof value === "object" && value !== null) {
    const sorted = {};
    for (const key of Object.keys(value).sort((a, b) => a.localeCompare(b))) {
      const entry = value[key];
      if (entry !== undefined) sorted[key] = sortJsonValue(entry);
    }
    return sorted;
  }
  return value;
}

/**
 * Applies `PluginManifestSchema` defaults (`tools[*].readOnly = false`, `evalCases[*].args = {}`)
 * and serializes to canonical sorted-key UTF-8 JSON bytes matching `signPluginManifest`.
 * @param {Record<string, unknown>} manifest
 * @returns {Buffer}
 */
function canonicalManifestBytes(manifest) {
  const normalized = { ...manifest };
  if (Array.isArray(normalized.tools)) {
    normalized.tools = normalized.tools.map((tool) =>
      tool && typeof tool === "object" ? { readOnly: false, ...tool } : tool,
    );
  }
  if (Array.isArray(normalized.evalCases)) {
    normalized.evalCases = normalized.evalCases.map((item) =>
      item && typeof item === "object" ? { args: {}, ...item } : item,
    );
  }
  return Buffer.from(JSON.stringify(sortJsonValue(normalized)), "utf8");
}

/**
 * Check 4: Bundled plugins Ed25519 signature + SHA-256 integrity verification (7/7).
 * @param {string} root
 */
async function checkBundledPluginSignatures(root) {
  const failures = [];
  const signingSrc = await readTextIfExists(join(root, "src", "core", "pluginSigning.ts"));
  const wasmMetaSrc = await readTextIfExists(join(root, "src", "core", "pluginWasmMeta.ts"));
  if (!signingSrc && !wasmMetaSrc) {
    return {
      id: "bundled-plugins-signatures",
      ok: false,
      detail: "Missing src/core/pluginSigning.ts and src/core/pluginWasmMeta.ts",
      failures: ["Missing src/core/pluginSigning.ts and src/core/pluginWasmMeta.ts"],
    };
  }

  const pemRe =
    /BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM\s*=\s*`(-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----)\s*`/;
  const pemMatch = signingSrc?.match(pemRe) ?? wasmMetaSrc?.match(pemRe);
  if (!pemMatch?.[1]) {
    return {
      id: "bundled-plugins-signatures",
      ok: false,
      detail:
        "Could not locate BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM in src/core/pluginSigning.ts or src/core/pluginWasmMeta.ts",
      failures: ["Could not locate BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM"],
    };
  }

  let publicKey;
  try {
    publicKey = createPublicKey(pemMatch[1]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      id: "bundled-plugins-signatures",
      ok: false,
      detail: `Invalid BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM: ${message}`,
      failures: [`Invalid BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM: ${message}`],
    };
  }

  const pluginsDir = join(root, "plugins");
  if (!existsSync(pluginsDir)) {
    return {
      id: "bundled-plugins-signatures",
      ok: false,
      detail: "Missing plugins/ directory",
      failures: ["Missing plugins/ directory"],
    };
  }

  const entries = (await readdir(pluginsDir, { withFileTypes: true }))
    .filter((e) => e.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));

  let verifiedCount = 0;
  let totalPlugins = 0;

  for (const dirEntry of entries) {
    const dir = join(pluginsDir, dirEntry.name);
    const manifestPath = join(dir, "manifest.json");
    if (!existsSync(manifestPath)) continue;
    totalPlugins += 1;

    const sigPath = join(dir, "manifest.sig");
    if (!existsSync(sigPath)) {
      failures.push(`plugins/${dirEntry.name}: missing manifest.sig`);
      continue;
    }

    const manifestBytes = await readFile(manifestPath);
    let manifest;
    try {
      manifest = JSON.parse(manifestBytes.toString("utf8"));
    } catch {
      failures.push(`plugins/${dirEntry.name}: invalid manifest.json`);
      continue;
    }

    const sigRaw = (await readFile(sigPath, "utf8")).trim();
    const sigBytes = Buffer.from(sigRaw, "base64");
    const canonicalBytes = canonicalManifestBytes(manifest);
    const sigOk =
      sigBytes.length === 64 && cryptoVerify(null, canonicalBytes, publicKey, sigBytes);
    if (!sigOk) {
      failures.push(`plugins/${dirEntry.name}: invalid Ed25519 manifest.sig`);
      continue;
    }

    if (manifest.defaultEnabled !== false) {
      failures.push(`plugins/${dirEntry.name}: manifest defaultEnabled must be false`);
      continue;
    }

    const entryRel = typeof manifest.entry === "string" ? manifest.entry : "index.mjs";
    const entryPath = join(dir, entryRel);
    if (!existsSync(entryPath)) {
      failures.push(`plugins/${dirEntry.name}: missing entry ${entryRel}`);
      continue;
    }
    const actualSha = createHash("sha256").update(await readFile(entryPath)).digest("hex");
    if (
      typeof manifest.sha256 !== "string" ||
      actualSha.toLowerCase() !== manifest.sha256.toLowerCase()
    ) {
      failures.push(`plugins/${dirEntry.name}: entry SHA-256 mismatch`);
      continue;
    }

    verifiedCount += 1;
  }

  if (totalPlugins < 7) {
    failures.push(`Expected at least 7 bundled plugins under plugins/, found ${totalPlugins}`);
  }

  return {
    id: "bundled-plugins-signatures",
    ok: failures.length === 0,
    detail:
      failures.length === 0
        ? `${verifiedCount}/${totalPlugins} bundled plugins verified (Ed25519 + SHA-256 + defaultEnabled=false)`
        : failures.join("; "),
    failures,
    meta: { verifiedCount, totalPlugins },
  };
}

/**
 * Check 5: Zero-plaintext `dataDir` sealed-file registry parity across `src/core/`,
 * `tests/helpers/zpDataDir.ts`, and `src/core/profileBackup.ts`.
 * @param {string} root
 */
async function checkZeroPlaintextRegistryParity(root) {
  const failures = [];
  const zpText = await readTextIfExists(join(root, "tests", "helpers", "zpDataDir.ts"));
  const backupText = await readTextIfExists(join(root, "src", "core", "profileBackup.ts"));
  const encStoreText = await readTextIfExists(join(root, "src", "core", "encryptedStore.ts"));
  const cryptoPrimitivesText = await readTextIfExists(
    join(root, "src", "core", "cryptoPrimitives.ts"),
  );

  if (!zpText) failures.push("Missing tests/helpers/zpDataDir.ts");
  if (!backupText) failures.push("Missing src/core/profileBackup.ts");
  if (!encStoreText) failures.push("Missing src/core/encryptedStore.ts");
  if (failures.length > 0) {
    return {
      id: "zero-plaintext-registry-parity",
      ok: false,
      detail: failures.join("; "),
      failures,
    };
  }

  // Extract registered sealed stems from zpDataDir.ts
  const zpStems = new Set();
  for (const m of zpText.matchAll(/\[\s*"([A-Za-z0-9._-]+)"\s*,/g)) {
    if (m[1]) zpStems.add(`${m[1]}.enc`);
  }
  if (zpText.includes('mcp-tools\\\\.lock')) zpStems.add("mcp-tools.lock.enc");
  if (zpText.includes('"config-rejected"')) zpStems.add("config-rejected.enc");

  // Extract imported symbol -> filename map from src/core/*.ts constants
  const constToFile = new Map();
  const discoveredFiles = new Set();
  const coreFiles = await walkTsFiles(join(root, "src", "core"));
  const constRe = /export\s+const\s+([A-Z0-9_]*FILE[A-Z0-9_]*)\s*=\s*"([A-Za-z0-9._-]+\.enc)"/g;
  for (const filePath of coreFiles) {
    const content = await readFile(filePath, "utf8");
    for (const match of content.matchAll(constRe)) {
      const sym = match[1];
      const file = match[2];
      if (!sym || !file) continue;
      constToFile.set(sym, file);
      if (!IGNORED_SEALED_FILE_CONSTANTS.has(file)) {
        discoveredFiles.add(file);
      }
    }
  }

  // Extract sealed files referenced directly or via imported constant in profileBackup.ts + SELF_CHECKED_SEALED_FILES
  // (`SELF_CHECKED_SEALED_FILES` lives in cryptoPrimitives.ts and is re-exported by encryptedStore.ts).
  const backupFiles = new Set();
  for (const m of backupText.matchAll(/"([A-Za-z0-9._-]+\.enc)"/g)) {
    if (m[1]) backupFiles.add(m[1]);
  }
  for (const text of [encStoreText, cryptoPrimitivesText]) {
    if (!text) continue;
    for (const m of text.matchAll(/"([A-Za-z0-9._-]+\.enc)"/g)) {
      if (m[1]) backupFiles.add(m[1]);
    }
  }
  for (const [sym, file] of constToFile.entries()) {
    const symRe = new RegExp(`\\b${sym}\\b`);
    if (
      symRe.test(backupText) ||
      symRe.test(encStoreText) ||
      (cryptoPrimitivesText !== null && symRe.test(cryptoPrimitivesText))
    ) {
      backupFiles.add(file);
    }
  }

  if (discoveredFiles.size === 0) {
    failures.push("No exported sealed .enc file constants discovered in src/core/");
  }

  for (const file of [...discoveredFiles].sort()) {
    if (!zpStems.has(file)) {
      failures.push(`Sealed file "${file}" missing from tests/helpers/zpDataDir.ts SEALED_FILES`);
    }
    if (!backupFiles.has(file)) {
      failures.push(
        `Sealed file "${file}" missing from src/core/profileBackup.ts / SELF_CHECKED_SEALED_FILES`,
      );
    }
  }

  return {
    id: "zero-plaintext-registry-parity",
    ok: failures.length === 0,
    detail:
      failures.length === 0
        ? `${discoveredFiles.size}/${discoveredFiles.size} exported sealed .enc files synchronized across zpDataDir.ts and profileBackup.ts`
        : failures.join("; "),
    failures,
    meta: { discoveredCount: discoveredFiles.size },
  };
}

/**
 * Check 6: Free-build invariants. The app has one edition, the free one, so nothing in `src/` may
 * read an edition switch or gate behaviour on a paid edition.
 * @param {string} root
 */
async function checkOpenCoreBoundary(root) {
  const failures = [];
  const pkgText = await readTextIfExists(join(root, "package.json"));
  if (!pkgText) {
    failures.push("Missing package.json");
  } else {
    const pkg = JSON.parse(pkgText);
    if (pkg.license !== "MIT") {
      failures.push(`Open-core repository license must remain MIT (found "${pkg.license}")`);
    }
  }

  const srcFiles = await walkTsFiles(join(root, "src"));
  const paidEditionRe =
    /\bASTRA_NAVI_EDITION\b|\bedition\s*===?\s*["']supporter["']|\bresolveEdition\s*\(|\beditionFeatures\s*\(/;
  for (const filePath of srcFiles) {
    const content = await readFile(filePath, "utf8");
    if (paidEditionRe.test(content)) {
      failures.push(
        `${filePath.slice(root.length + 1)} reads an edition switch or gates on a paid edition (the app has one free edition)`,
      );
    }
  }

  return {
    id: "open-core-boundary",
    ok: failures.length === 0,
    detail:
      failures.length === 0
        ? "MIT license and no paid-edition switch in src/"
        : failures.join("; "),
    failures,
  };
}

/**
 * Check 7: Documentation drift (live test/plugin counts and `docs/CLAIMS.md` paths).
 * @param {string} root
 */
async function checkDocumentationDrift(root) {
  if (!existsSync(join(root, "README.md")) && !existsSync(join(root, "docs", "CLAIMS.md"))) {
    return {
      id: "doc-counts",
      ok: true,
      detail: "Skipped: rootDir has neither README.md nor docs/CLAIMS.md",
      failures: [],
      meta: { skipped: true },
    };
  }
  const report = await checkDocCounts({ rootDir: root });
  const { unit, e2e, plugins } = report.counts;
  return {
    id: "doc-counts",
    ok: report.ok,
    detail: report.ok
      ? `README counts match live disk (${unit} unit files, ${e2e} E2E files, ${plugins} signed plugins), 0 contradicting test counts, ${report.claimsPathsChecked} docs/CLAIMS.md paths exist`
      : report.failures.join("; "),
    failures: report.failures,
    meta: { counts: report.counts, claimsPathsChecked: report.claimsPathsChecked },
  };
}

/**
 * Check 8: 4-tier `docs/CLAIMS.md` attestation freshness (`stale_attestation` gate).
 * Skipped (passing) when `rootDir` has neither `docs/CLAIMS.md` nor `docs/claims-attestations.json`.
 * @param {string} root
 */
async function checkClaimsStaleAttestations(root) {
  const report = await verifyClaimsAttestations({ rootDir: root });
  return {
    id: "stale_attestation",
    ok: report.ok,
    detail: report.detail,
    failures: report.failures,
    meta: {
      skipped: report.skipped,
      checkedClaims: report.checkedClaims,
      checkedFiles: report.checkedFiles,
      findings: report.findings,
    },
  };
}

/**
 * Check 9: `ROLLING_MODEL_CATALOG` 40-hex upstream commit SHA & allowed SPDX license pinning.
 * Skipped (passing) when `rootDir` has no `src/core/models.ts` (synthetic fixture repos).
 * @param {string} root
 */
async function checkModelCatalogPins(root) {
  const report = await checkCatalogPins({ rootDir: root });
  return {
    id: "catalog-pins",
    ok: report.ok,
    detail: report.detail,
    failures: report.violations.map((v) => `[${v.code}] ${v.detail}`),
    meta: {
      skipped: report.skipped,
      checkedEntries: report.checkedEntries,
      pinnedCount: report.pinnedCount,
      violations: report.violations,
    },
  };
}

/**
 * Check 10: Pre-v6 Entry Gate `G0.3` dual-field `docs/CLAIMS.md` honesty (`CLM-132+`
 * `Proven live:` + `Not proven:`, zero `IO = []`/simulator-only `live_runtime` claims) and
 * `evals/results/BENCHMARKS.md` `§34.1` Live Binary vs Contract/Simulator split.
 * Skipped (passing) when `rootDir` has neither `docs/CLAIMS.md` nor `evals/results/BENCHMARKS.md`.
 * @param {string} root
 */
async function checkClaimsHonestyGate(root) {
  const report = await verifyClaimsHonesty({ rootDir: root });
  return {
    id: "claims-honesty",
    ok: report.ok,
    detail: report.detail,
    failures: report.violations.map((v) => `[${v.code}] ${v.detail}`),
    meta: {
      skipped: report.skipped,
      checkedClaims: report.checkedClaims,
      dualFieldCompliant: report.dualFieldCompliant,
      liveRuntimeChecked: report.liveRuntimeChecked,
      benchmarksSplitChecked: report.benchmarksSplitChecked,
      violations: report.violations,
    },
  };
}

/** Verifies `electron-builder.yml` hooks `scripts/apply-electron-fuses.mjs` with `RunAsNode: true` (required by packaged helpers) and the 5 locked security fuses. */
async function checkElectronFusesConfig(root) {
  const failures = [];
  const builderPath = join(root, "electron-builder.yml");
  const scriptPath = join(root, "scripts", "apply-electron-fuses.mjs");
  if (!existsSync(builderPath)) {
    failures.push("electron-builder.yml is missing.");
  } else {
    const builderYml = await readFile(builderPath, "utf8");
    if (!/^afterPack:\s*scripts\/apply-electron-fuses\.mjs\s*$/m.test(builderYml)) {
      failures.push("electron-builder.yml must set `afterPack: scripts/apply-electron-fuses.mjs`.");
    }
  }
  if (!existsSync(scriptPath)) {
    failures.push("scripts/apply-electron-fuses.mjs is missing.");
  } else {
    const scriptSrc = await readFile(scriptPath, "utf8");
    const required = [
      "[FuseV1Options.RunAsNode]: true",
      "[FuseV1Options.EnableCookieEncryption]: true",
      "[FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false",
      "[FuseV1Options.EnableNodeCliInspectArguments]: false",
      "[FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true",
      "[FuseV1Options.OnlyLoadAppFromAsar]: true",
    ];
    for (const needle of required) {
      if (!scriptSrc.includes(needle)) {
        failures.push(`scripts/apply-electron-fuses.mjs missing fuse setting: ${needle}`);
      }
    }
  }
  return {
    id: "electron-fuses",
    ok: failures.length === 0,
    detail:
      failures.length === 0
        ? "electron-builder.yml wires scripts/apply-electron-fuses.mjs with RunAsNode: true (required by packaged browser-bridge/daemon) and all 5 other Electron security fuses locked."
        : failures.join(" "),
    failures,
  };
}

/**
 * Runs all zero-network release-readiness checks against `rootDir`.
 * @param {{ rootDir?: string; env?: Record<string, string | undefined>; requireBuildOutput?: boolean; requireSigningEnv?: boolean }} [options]
 */
export async function verifyReleaseReadiness(options = {}) {
  const rootDir = resolve(options.rootDir ?? DEFAULT_REPO_ROOT);
  const env = options.env ?? process.env;
  const requireBuildOutput = options.requireBuildOutput === true;
  const requireSigningEnv = options.requireSigningEnv === true;

  const checks = await Promise.all([
    checkPackagingAndSigning(rootDir, env, requireSigningEnv),
    checkZeroBundledPlaywright(rootDir),
    checkPreloadBundling(rootDir, requireBuildOutput),
    checkBundledPluginSignatures(rootDir),
    checkZeroPlaintextRegistryParity(rootDir),
    checkOpenCoreBoundary(rootDir),
    checkDocumentationDrift(rootDir),
    checkClaimsStaleAttestations(rootDir),
    checkModelCatalogPins(rootDir),
    checkClaimsHonestyGate(rootDir),
    checkElectronFusesConfig(rootDir),
  ]);

  const passed = checks.filter((c) => c.ok).length;
  return {
    ok: passed === checks.length,
    passed,
    total: checks.length,
    rootDir,
    checks,
  };
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const args = new Set(process.argv.slice(2));
  const asJson = args.has("--json");
  const requireBuildOutput = args.has("--require-build-output");
  const requireSigningEnv = args.has("--require-signing-env");

  const report = await verifyReleaseReadiness({
    requireBuildOutput,
    requireSigningEnv,
  });

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `Release Readiness Audit: ${report.ok ? "PASS" : "FAIL"} (${report.passed}/${report.total} gates)`,
    );
    for (const check of report.checks) {
      console.log(`  [${check.ok ? "PASS" : "FAIL"}] ${check.id}: ${check.detail}`);
    }
  }

  if (!report.ok) {
    process.exitCode = 1;
  }
}
