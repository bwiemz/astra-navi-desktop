#!/usr/bin/env node
/**
 * Automated WinGet 1.6.0 manifest generator/updater for Astra Navi Desktop.
 *
 * Updates all 3 multi-file manifests under `packaging/winget/` (or `--out-dir`):
 *   - `AstraNavi.Desktop.yaml` (version)
 *   - `AstraNavi.Desktop.installer.yaml` (x64 & arm64 NSIS + MSIX URLs & SHA-256 digests)
 *   - `AstraNavi.Desktop.locale.en-US.yaml` (defaultLocale)
 *
 * Zero external npm dependencies. Output strictly conforms to
 * `scripts/verify-packaging-manifests.mjs` (`checkWinget`) and WinGet 1.6.0 schema.
 *
 * Usage:
 *   node scripts/update-winget-manifest.mjs --checksums upload/SHA256SUMS.txt
 *   node scripts/update-winget-manifest.mjs --version 1.0.0 --checksums dist/SHA256SUMS.txt --out-dir dist/winget
 *   node scripts/update-winget-manifest.mjs --dry-run --json
 */
import console from "node:console";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { semverToMsixQuad } from "./verify-packaging-manifests.mjs";

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_REPO_SLUG = "bwiemz/astra-navi-desktop";
const DEFAULT_PACKAGE_FAMILY_NAME = "app.astranavi.Desktop_REPLACE_PUBLISHER_ID";
const SHA256_RE = /^[0-9a-fA-F]{64}$/;
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export const WINGET_HASH_PLACEHOLDERS = Object.freeze({
  x64Nsis: "REPLACE_WITH_RELEASE_SHA256_WIN_X64_NSIS",
  arm64Nsis: "REPLACE_WITH_RELEASE_SHA256_WIN_ARM64_NSIS",
  x64Msix: "REPLACE_WITH_RELEASE_SHA256_WIN_X64_MSIX",
  x64MsixSignature: "REPLACE_WITH_RELEASE_SIGNATURE_SHA256_WIN_X64_MSIX",
  arm64Msix: "REPLACE_WITH_RELEASE_SHA256_WIN_ARM64_MSIX",
  arm64MsixSignature: "REPLACE_WITH_RELEASE_SIGNATURE_SHA256_WIN_ARM64_MSIX",
});

/**
 * Parses standard `sha256sum` (`<64-hex>  <filename>`) or PowerShell checksum lines.
 * @param {string} text
 * @returns {Map<string, string>} map of filename -> uppercase 64-hex SHA-256
 */
export function parseSha256Sums(text) {
  const out = new Map();
  if (typeof text !== "string") return out;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!match?.[1] || !match[2]) continue;
    const digest = match[1].toUpperCase();
    const fileName = match[2].trim().replace(/^\.\//, "");
    if (!fileName || fileName.includes("..")) continue;
    out.set(fileName, digest);
  }
  return out;
}

/**
 * Resolves a digest either from an explicit override or by matching a checksum map entry.
 * Throws if an explicitly supplied digest is malformed (not 64 hex chars).
 * @param {string | undefined} explicit
 * @param {Map<string, string>} sums
 * @param {(fileName: string) => boolean} matcher
 * @param {string} placeholder
 * @param {string} label
 */
function resolveInstallerDigest(explicit, sums, matcher, placeholder, label) {
  if (typeof explicit === "string" && explicit.trim().length > 0) {
    const clean = explicit.trim();
    if (!SHA256_RE.test(clean)) {
      throw new Error(`Invalid SHA-256 digest for ${label}: expected 64 hex characters.`);
    }
    return { sha256: clean.toUpperCase(), matchedFile: null, resolved: true };
  }
  for (const [fileName, digest] of sums.entries()) {
    if (matcher(fileName)) {
      return { sha256: digest, matchedFile: fileName, resolved: true };
    }
  }
  return { sha256: placeholder, matchedFile: null, resolved: false };
}

/**
 * Renders the 3 WinGet 1.6.0 manifest YAML strings for a given version & hash set.
 * @param {{
 *   version: string;
 *   repoSlug?: string;
 *   packageFamilyName?: string;
 *   checksums?: Map<string, string>;
 *   x64NsisSha256?: string;
 *   arm64NsisSha256?: string;
 *   x64MsixSha256?: string;
 *   x64MsixSignatureSha256?: string;
 *   arm64MsixSha256?: string;
 *   arm64MsixSignatureSha256?: string;
 *   requireAllHashes?: boolean;
 * }} input
 */
export function buildWingetManifestFiles(input) {
  const version = String(input.version ?? "").trim().replace(/^v/, "");
  if (!SEMVER_RE.test(version)) {
    throw new Error(`Invalid SemVer version "${input.version}" for WinGet manifest generation.`);
  }
  const msixQuad = semverToMsixQuad(version);
  if (!msixQuad) {
    throw new Error(`Cannot derive MSIX 4-part quad from version "${version}".`);
  }
  const repoSlug = (input.repoSlug ?? DEFAULT_REPO_SLUG).trim();
  if (!REPO_SLUG_RE.test(repoSlug)) {
    throw new Error(`Invalid GitHub repoSlug "${repoSlug}" (expected owner/repo).`);
  }
  const packageFamilyName =
    (input.packageFamilyName ?? DEFAULT_PACKAGE_FAMILY_NAME).trim() || DEFAULT_PACKAGE_FAMILY_NAME;
  if (/[\r\n]/.test(packageFamilyName)) {
    throw new Error("Invalid packageFamilyName: control characters are not allowed.");
  }

  const sums = input.checksums ?? new Map();
  const norm = (name) => name.toLowerCase();

  const x64Nsis = resolveInstallerDigest(
    input.x64NsisSha256,
    sums,
    (f) => {
      const l = norm(f);
      return l.endsWith(".exe") && l.includes("setup") && !l.includes("arm64");
    },
    WINGET_HASH_PLACEHOLDERS.x64Nsis,
    "x64 NSIS",
  );
  const arm64Nsis = resolveInstallerDigest(
    input.arm64NsisSha256,
    sums,
    (f) => {
      const l = norm(f);
      return l.endsWith(".exe") && l.includes("setup") && l.includes("arm64");
    },
    WINGET_HASH_PLACEHOLDERS.arm64Nsis,
    "arm64 NSIS",
  );
  const x64Msix = resolveInstallerDigest(
    input.x64MsixSha256,
    sums,
    (f) => {
      const l = norm(f);
      return l.endsWith(".msix") && (l.includes("x64") || !l.includes("arm64")) && !l.endsWith(".sig.msix");
    },
    WINGET_HASH_PLACEHOLDERS.x64Msix,
    "x64 MSIX",
  );
  const x64MsixSig = resolveInstallerDigest(
    input.x64MsixSignatureSha256,
    sums,
    (f) => {
      const l = norm(f);
      return l.includes("x64") && l.includes("msix") && l.includes("signature");
    },
    WINGET_HASH_PLACEHOLDERS.x64MsixSignature,
    "x64 MSIX Signature",
  );
  const arm64Msix = resolveInstallerDigest(
    input.arm64MsixSha256,
    sums,
    (f) => {
      const l = norm(f);
      return l.endsWith(".msix") && l.includes("arm64");
    },
    WINGET_HASH_PLACEHOLDERS.arm64Msix,
    "arm64 MSIX",
  );
  const arm64MsixSig = resolveInstallerDigest(
    input.arm64MsixSignatureSha256,
    sums,
    (f) => {
      const l = norm(f);
      return l.includes("arm64") && l.includes("msix") && l.includes("signature");
    },
    WINGET_HASH_PLACEHOLDERS.arm64MsixSignature,
    "arm64 MSIX Signature",
  );

  if (input.requireAllHashes) {
    const missing = [["x64Nsis", x64Nsis]]
      .filter(([, entry]) => !entry.resolved)
      .map(([name]) => name);
    if (missing.length > 0) {
      throw new Error(`Missing required SHA-256 hashes for WinGet manifest: ${missing.join(", ")}`);
    }
  }

  const releaseBase = `https://github.com/${repoSlug}/releases/download/v${version}`;
  const x64NsisUrl = `${releaseBase}/Astra.Navi.Desktop.Setup.${version}.exe`;
  const arm64NsisUrl = `${releaseBase}/Astra.Navi.Desktop.Setup.${version}-arm64.exe`;
  const x64MsixUrl = `${releaseBase}/AstraNaviDesktop_${msixQuad}_x64.msix`;
  const arm64MsixUrl = `${releaseBase}/AstraNaviDesktop_${msixQuad}_arm64.msix`;

  const versionYaml = [
    "# yaml-language-server: $schema=https://aka.ms/winget-manifest.version.1.6.0.schema.json",
    "PackageIdentifier: AstraNavi.Desktop",
    `PackageVersion: ${version}`,
    "DefaultLocale: en-US",
    "ManifestType: version",
    "ManifestVersion: 1.6.0",
    "",
  ].join("\n");

  const installerLines = [
    "  - Architecture: x64",
    "    InstallerType: nullsoft",
    `    InstallerUrl: ${x64NsisUrl}`,
    `    InstallerSha256: ${x64Nsis.sha256}`,
  ];
  if (arm64Nsis.resolved) {
    installerLines.push(
      "  - Architecture: arm64",
      "    InstallerType: nullsoft",
      `    InstallerUrl: ${arm64NsisUrl}`,
      `    InstallerSha256: ${arm64Nsis.sha256}`,
    );
  }
  if (x64Msix.resolved) {
    installerLines.push(
      "  - Architecture: x64",
      "    InstallerType: msix",
      `    PackageFamilyName: ${packageFamilyName}`,
      `    InstallerUrl: ${x64MsixUrl}`,
      `    InstallerSha256: ${x64Msix.sha256}`,
      `    SignatureSha256: ${x64MsixSig.sha256}`,
    );
  }
  if (arm64Msix.resolved) {
    installerLines.push(
      "  - Architecture: arm64",
      "    InstallerType: msix",
      `    PackageFamilyName: ${packageFamilyName}`,
      `    InstallerUrl: ${arm64MsixUrl}`,
      `    InstallerSha256: ${arm64Msix.sha256}`,
      `    SignatureSha256: ${arm64MsixSig.sha256}`,
    );
  }

  const installerYaml = [
    "# yaml-language-server: $schema=https://aka.ms/winget-manifest.installer.1.6.0.schema.json",
    "PackageIdentifier: AstraNavi.Desktop",
    `PackageVersion: ${version}`,
    "InstallerLocale: en-US",
    "Platform:",
    "  - Windows.Desktop",
    "MinimumOSVersion: 10.0.19041.0",
    "Scope: user",
    "InstallModes:",
    "  - interactive",
    "  - silent",
    "  - silentWithProgress",
    "InstallerSwitches:",
    "  Silent: /S",
    "  SilentWithProgress: /S",
    "UpgradeBehavior: install",
    "AppsAndFeaturesEntries:",
    "  - DisplayName: Astra Navi Desktop",
    "    Publisher: Astra Navi Contributors",
    `    DisplayVersion: ${version}`,
    "    ProductCode: app.astranavi.Desktop",
    "Installers:",
    ...installerLines,
    "ManifestType: installer",
    "ManifestVersion: 1.6.0",
    "",
  ].join("\n");

  const localeYaml = [
    "# yaml-language-server: $schema=https://aka.ms/winget-manifest.defaultLocale.1.6.0.schema.json",
    "PackageIdentifier: AstraNavi.Desktop",
    `PackageVersion: ${version}`,
    "PackageLocale: en-US",
    "Publisher: Astra Navi Contributors",
    `PublisherUrl: https://github.com/${repoSlug}`,
    `PublisherSupportUrl: https://github.com/${repoSlug}/issues`,
    `PrivacyUrl: https://github.com/${repoSlug}/blob/main/PRIVACY.md`,
    "Author: Astra Navi Contributors",
    "PackageName: Astra Navi Desktop",
    `PackageUrl: https://github.com/${repoSlug}`,
    "License: MIT",
    `LicenseUrl: https://github.com/${repoSlug}/blob/main/LICENSE`,
    "Copyright: Copyright (c) 2026 Astra Navi Contributors",
    "ShortDescription: Local-first AI desktop companion with 3D VRM/MMD avatar, encrypted local memory, and explicit permission gating.",
    "Description: >-",
    "  Astra Navi Desktop (app.astranavi.Desktop) is an open-source, local-first AI desktop",
    "  navigator featuring an original 3D VRM/MMD companion avatar, encrypted on-device memory,",
    "  explicit per-action permission gating, and live MCP tool integration. All inference and",
    "  memory stay on your machine by default with zero telemetry; optional cloud providers and",
    "  on-demand local language models are configured explicitly by the user.",
    "Moniker: astra-navi",
    "Tags:",
    "  - ai",
    "  - assistant",
    "  - desktop-companion",
    "  - electron",
    "  - local-first",
    "  - mcp",
    "  - mmd",
    "  - privacy",
    "  - vrm",
    `ReleaseNotesUrl: https://github.com/${repoSlug}/blob/main/CHANGELOG.md`,
    "ManifestType: defaultLocale",
    "ManifestVersion: 1.6.0",
    "",
  ].join("\n");

  return {
    version,
    msixQuad,
    repoSlug,
    hashes: {
      x64Nsis,
      arm64Nsis,
      x64Msix,
      x64MsixSig,
      arm64Msix,
      arm64MsixSig,
    },
    files: {
      "AstraNavi.Desktop.yaml": versionYaml,
      "AstraNavi.Desktop.installer.yaml": installerYaml,
      "AstraNavi.Desktop.locale.en-US.yaml": localeYaml,
    },
  };
}

/**
 * Generates and optionally writes the 3 WinGet 1.6.0 manifests.
 * @param {{
 *   rootDir?: string;
 *   outDir?: string;
 *   version?: string;
 *   checksumsPath?: string;
 *   checksumsText?: string;
 *   repoSlug?: string;
 *   packageFamilyName?: string;
 *   x64NsisSha256?: string;
 *   arm64NsisSha256?: string;
 *   x64MsixSha256?: string;
 *   x64MsixSignatureSha256?: string;
 *   arm64MsixSha256?: string;
 *   arm64MsixSignatureSha256?: string;
 *   requireAllHashes?: boolean;
 *   dryRun?: boolean;
 * }} [options]
 */
export async function updateWingetManifests(options = {}) {
  const rootDir = resolve(options.rootDir ?? DEFAULT_REPO_ROOT);
  let version = options.version?.trim();
  if (!version) {
    const pkgRaw = await readFile(join(rootDir, "package.json"), "utf8");
    const pkg = JSON.parse(pkgRaw);
    version = typeof pkg.version === "string" ? pkg.version.trim() : "";
  }

  let checksumsText = options.checksumsText ?? "";
  if (!checksumsText && options.checksumsPath) {
    const absSums = resolve(options.checksumsPath);
    if (!existsSync(absSums)) {
      throw new Error(`Checksums file not found: ${absSums}`);
    }
    checksumsText = await readFile(absSums, "utf8");
  }
  const checksums = parseSha256Sums(checksumsText);

  const built = buildWingetManifestFiles({
    version,
    repoSlug: options.repoSlug,
    packageFamilyName: options.packageFamilyName,
    checksums,
    x64NsisSha256: options.x64NsisSha256,
    arm64NsisSha256: options.arm64NsisSha256,
    x64MsixSha256: options.x64MsixSha256,
    x64MsixSignatureSha256: options.x64MsixSignatureSha256,
    arm64MsixSha256: options.arm64MsixSha256,
    arm64MsixSignatureSha256: options.arm64MsixSignatureSha256,
    requireAllHashes: options.requireAllHashes,
  });

  const outDir = resolve(options.outDir ?? join(rootDir, "packaging", "winget"));
  const writtenFiles = [];
  if (!options.dryRun) {
    await mkdir(outDir, { recursive: true });
    for (const [fileName, content] of Object.entries(built.files)) {
      const targetPath = join(outDir, fileName);
      await writeFile(targetPath, content, "utf8");
      writtenFiles.push(targetPath);
    }
  }

  return {
    ok: true,
    dryRun: Boolean(options.dryRun),
    version: built.version,
    msixQuad: built.msixQuad,
    outDir,
    writtenFiles,
    hashes: built.hashes,
    files: built.files,
  };
}

function parseArg(argv, flag) {
  const idx = argv.indexOf(flag);
  return idx !== -1 ? argv[idx + 1] : undefined;
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes("--dry-run");
  const asJson = argv.includes("--json");
  const requireAllHashes = argv.includes("--require-all-hashes");

  const result = await updateWingetManifests({
    rootDir: parseArg(argv, "--root"),
    outDir: parseArg(argv, "--out-dir"),
    version: parseArg(argv, "--version"),
    checksumsPath: parseArg(argv, "--checksums"),
    repoSlug: parseArg(argv, "--repo"),
    packageFamilyName: parseArg(argv, "--package-family-name"),
    x64NsisSha256: parseArg(argv, "--x64-nsis-sha256"),
    arm64NsisSha256: parseArg(argv, "--arm64-nsis-sha256"),
    x64MsixSha256: parseArg(argv, "--x64-msix-sha256"),
    x64MsixSignatureSha256: parseArg(argv, "--x64-msix-sig-sha256"),
    arm64MsixSha256: parseArg(argv, "--arm64-msix-sha256"),
    arm64MsixSignatureSha256: parseArg(argv, "--arm64-msix-sig-sha256"),
    requireAllHashes,
    dryRun,
  });

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          ok: result.ok,
          dryRun: result.dryRun,
          version: result.version,
          msixQuad: result.msixQuad,
          outDir: result.outDir,
          writtenFiles: result.writtenFiles,
          hashes: result.hashes,
        },
        null,
        2,
      ),
    );
  } else {
    console.log(
      `WinGet 1.6.0 manifests ${result.dryRun ? "validated (dry-run)" : "updated"} for v${result.version} (MSIX quad ${result.msixQuad}) -> ${result.outDir}`,
    );
    for (const [key, entry] of Object.entries(result.hashes)) {
      console.log(`  - ${key}: ${entry.resolved ? entry.sha256 : `placeholder (${entry.sha256})`}`);
    }
  }
}
