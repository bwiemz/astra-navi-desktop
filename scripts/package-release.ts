#!/usr/bin/env node
/**
 * Release packager for Astra Navi Desktop.
 *
 *   npm run package:dry
 *   node scripts/package-release.ts --platform win --dry-run
 *   node scripts/package-release.ts --platform mac --arch arm64 --dry-run
 *   node scripts/package-release.ts --platform linux --checksums
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  createBinaryDeltaPatch,
  generateMacDeltaFeed as buildSignedMacDeltaFeed,
  signMacDeltaPackage,
  type MacDeltaEntry,
  type SignedMacDeltaFeed,
  type UnsignedMacDeltaFeed,
} from "../src/core/signedUpdater.ts";

export { buildSignedMacDeltaFeed as generateMacDeltaFeed };

const ROOT = resolve(import.meta.dirname, "..");

type ReleasePlatform = "linux" | "win" | "mac" | "all";
type ReleaseArch = "x64" | "arm64";
type ReleaseStage = "all" | "unpacked" | "installers";

function runCommand(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const needsCmdShim =
      process.platform === "win32" && !command.includes("/") && !command.includes("\\");
    const child = spawn(command, [...args], {
      cwd: ROOT,
      env,
      stdio: "inherit",
      shell: needsCmdShim,
    });
    child.on("error", rejectPromise);
    child.on("close", (code, signal) => {
      if (code === 0) {
        resolvePromise();
      } else {
        rejectPromise(
          new Error(
            `${command} ${args.join(" ")} exited with ${
              code !== null ? `code ${code}` : `signal ${signal ?? "unknown"}`
            }`,
          ),
        );
      }
    });
  });
}

function parseFlag(name: string): string | null {
  const idx = process.argv.indexOf(name);
  return idx !== -1 ? (process.argv[idx + 1] ?? null) : null;
}

export interface EffectiveElectronBuilderConfigOptions {
  stripAzureSignOptions: boolean;
  disableMacNotarize: boolean;
}

/**
 * Produces a sanitized electron-builder YAML config without mutating the tracked
 * `electron-builder.yml` file (and avoiding electron-builder 26.x `-c.*=null` schema errors).
 */
export function buildEffectiveElectronBuilderConfig(
  rawYaml: string,
  opts: EffectiveElectronBuilderConfigOptions,
): string {
  const eol = rawYaml.includes("\r\n") ? "\r\n" : "\n";
  const lines = rawYaml.split(/\r?\n/);
  const out: string[] = [];
  let topSection: string | null = null;
  let skippingIndent: number | null = null;

  for (const line of lines) {
    if (skippingIndent !== null) {
      const trimmed = line.trim();
      if (trimmed.length === 0) {
        continue;
      }
      const indent = line.length - line.trimStart().length;
      if (indent > skippingIndent) {
        continue;
      }
      skippingIndent = null;
    }

    const topMatch = /^([A-Za-z0-9_-]+):\s*(?:#.*)?$/.exec(line);
    if (topMatch) {
      topSection = topMatch[1] ?? null;
    }

    if (opts.stripAzureSignOptions && topSection === "win") {
      const azureMatch = /^(\s+)azureSignOptions:\s*(?:#.*)?$/.exec(line);
      if (azureMatch) {
        skippingIndent = (azureMatch[1] ?? "").length;
        continue;
      }
    }

    if (opts.stripAzureSignOptions && topSection === "appx") {
      if (/^\s+publisher:\s*["']?\$\{env\.AZURE_CODE_SIGNING_PUBLISHER\}["']?\s*$/.test(line)) {
        continue;
      }
    }

    if (opts.disableMacNotarize && topSection === "mac") {
      const notarizeMatch = /^(\s+)notarize:\s*true(\s*(?:#.*)?)$/.exec(line);
      if (notarizeMatch) {
        out.push(`${notarizeMatch[1] ?? ""}notarize: false${notarizeMatch[2] ?? ""}`);
        continue;
      }
    }

    out.push(line);
  }

  return out.join(eol);
}

function hasAzureArtifactSigningEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const has = (k: string): boolean => typeof env[k] === "string" && env[k].trim().length > 0;
  return (
    has("AZURE_CODE_SIGNING_ENDPOINT") &&
    has("AZURE_CODE_SIGNING_ACCOUNT") &&
    has("AZURE_CODE_SIGNING_CERT_PROFILE") &&
    has("AZURE_CODE_SIGNING_PUBLISHER")
  );
}

function hasMacSigningAndNotarizationEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const has = (k: string): boolean => typeof env[k] === "string" && env[k].trim().length > 0;
  if (env["ASTRA_NAVI_MAC_UNSIGNED_DRAFT"] === "1") return false;
  const hasIdentity = has("CSC_LINK") && has("CSC_KEY_PASSWORD");
  const hasApiKey =
    has("APPLE_API_KEY") && has("APPLE_API_KEY_ID") && has("APPLE_API_ISSUER");
  const hasAppleId =
    has("APPLE_ID") && has("APPLE_APP_SPECIFIC_PASSWORD") && has("APPLE_TEAM_ID");
  const hasKeychain = has("APPLE_KEYCHAIN") && has("APPLE_KEYCHAIN_PROFILE");
  return hasIdentity && (hasApiKey || hasAppleId || hasKeychain);
}

function readManifestVersion(path: string, fallback = "0.1.0"): string {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" && parsed.version.length > 0 ? parsed.version : fallback;
  } catch {
    return fallback;
  }
}

export interface MacDeepSignCommandSpec {
  readonly signDarwinHands: readonly string[];
  readonly verifyDarwinHands: readonly string[];
  readonly verifyBundledDarwinHands: readonly string[];
  readonly verifyAppBundle: readonly string[];
  readonly assessGatekeeper: readonly string[];
  readonly validateStapler: readonly string[];
}

/**
 * Produces the deterministic macOS deep-signing + Hardened Runtime + notarization stapling
 * command set for `darwin-hands`, the packaged `.app` bundle, and `.dmg` installer.
 */
export function buildMacDeepSignCommands(input: {
  signIdentity: string;
  darwinHandsPath: string;
  appBundlePath: string;
  entitlementsPath?: string;
  dmgPath: string;
}): MacDeepSignCommandSpec {
  const entitlements = input.entitlementsPath ?? "build/entitlements.mac.plist";
  const bundledDarwinHands = join(
    input.appBundlePath,
    "Contents",
    "Resources",
    "hands",
    "darwin-hands-native",
    "bin",
    "darwin-hands",
  );
  return {
    signDarwinHands: [
      "codesign",
      "--force",
      "--options",
      "runtime",
      "--timestamp",
      "--entitlements",
      entitlements,
      "--sign",
      input.signIdentity,
      input.darwinHandsPath,
    ],
    verifyDarwinHands: ["codesign", "--verify", "--strict", "--verbose=2", input.darwinHandsPath],
    verifyBundledDarwinHands: [
      "codesign",
      "--verify",
      "--strict",
      "--verbose=2",
      bundledDarwinHands,
    ],
    verifyAppBundle: [
      "codesign",
      "--verify",
      "--deep",
      "--strict",
      "--verbose=2",
      input.appBundlePath,
    ],
    assessGatekeeper: [
      "spctl",
      "--assess",
      "--type",
      "execute",
      "--verbose=4",
      input.appBundlePath,
    ],
    validateStapler: ["xcrun", "stapler", "validate", input.dmgPath],
  };
}

/**
 * Generates a Squirrel.Mac `BinaryDelta` feed (and optional `.delta` patch file from a prior
 * `.zip` release) on disk for a packaged macOS architecture.
 */
export async function generateMacDeltaFeedFromFiles(input: {
  version: string;
  arch: "arm64" | "x64";
  sequenceNumber: number;
  fullZipPath: string;
  fullZipUrl: string;
  previousZipPath?: string;
  previousVersion?: string;
  deltaUrl?: string;
  deltaOutPath?: string;
  feedOutPath?: string;
  privateKeyPem?: string;
  releaseNotes?: string;
}): Promise<{
  feed: UnsignedMacDeltaFeed | SignedMacDeltaFeed;
  deltaWrittenPath: string | null;
  feedWrittenPath: string | null;
}> {
  const targetBytes = await readFile(input.fullZipPath);
  const fullZipSha256 = createHash("sha256").update(targetBytes).digest("hex");
  const deltas: MacDeltaEntry[] = [];
  let deltaWrittenPath: string | null = null;

  if (input.previousZipPath && input.previousVersion && input.deltaUrl) {
    const baseBytes = await readFile(input.previousZipPath);
    const patchBytes = createBinaryDeltaPatch(baseBytes, targetBytes);
    const deltaSha256 = createHash("sha256").update(patchBytes).digest("hex");
    if (input.deltaOutPath) {
      await mkdir(resolve(input.deltaOutPath, ".."), { recursive: true });
      await writeFile(input.deltaOutPath, patchBytes);
      deltaWrittenPath = input.deltaOutPath;
    }
    const deltaSignature = input.privateKeyPem
      ? signMacDeltaPackage(patchBytes, input.privateKeyPem)
      : undefined;
    deltas.push({
      fromVersion: input.previousVersion,
      deltaUrl: input.deltaUrl,
      deltaSha256,
      deltaSizeBytes: patchBytes.byteLength,
      ...(deltaSignature ? { deltaSignature } : {}),
    });
  }

  const baseFeedInput = {
    version: input.version,
    arch: input.arch,
    sequenceNumber: input.sequenceNumber,
    fullZipUrl: input.fullZipUrl,
    fullZipSha256,
    fullZipSizeBytes: targetBytes.byteLength,
    deltas,
    ...(input.releaseNotes ? { releaseNotes: input.releaseNotes } : {}),
  };
  const feed: UnsignedMacDeltaFeed | SignedMacDeltaFeed = input.privateKeyPem
    ? buildSignedMacDeltaFeed({ ...baseFeedInput, privateKeyPem: input.privateKeyPem })
    : buildSignedMacDeltaFeed(baseFeedInput);

  let feedWrittenPath: string | null = null;
  if (input.feedOutPath) {
    await mkdir(resolve(input.feedOutPath, ".."), { recursive: true });
    await writeFile(input.feedOutPath, `${JSON.stringify(feed, null, 2)}\n`, "utf8");
    feedWrittenPath = input.feedOutPath;
  }

  return { feed, deltaWrittenPath, feedWrittenPath };
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run");
  const generateChecksums = process.argv.includes("--checksums");
  const includeRpm = process.argv.includes("--rpm");
  const includeMsix = process.argv.includes("--msix");

  const defaultPlatform: ReleasePlatform =
    process.platform === "win32" ? "win" : process.platform === "darwin" ? "mac" : "linux";
  const rawPlatform = parseFlag("--platform") ?? defaultPlatform;
  if (
    rawPlatform !== "linux" &&
    rawPlatform !== "win" &&
    rawPlatform !== "mac" &&
    rawPlatform !== "all"
  ) {
    throw new Error(
      `Invalid --platform value "${rawPlatform}" (expected linux, win, mac, or all).`,
    );
  }
  const platform: ReleasePlatform = rawPlatform;

  const rawArch = parseFlag("--arch");
  if (rawArch !== null && rawArch !== "x64" && rawArch !== "arm64") {
    throw new Error(`Invalid --arch value "${rawArch}" (expected x64 or arm64).`);
  }
  const arch: ReleaseArch | null = rawArch;

  const rawStage = parseFlag("--stage") ?? "all";
  if (rawStage !== "all" && rawStage !== "unpacked" && rawStage !== "installers") {
    throw new Error(`Invalid --stage value "${rawStage}" (expected all, unpacked, or installers).`);
  }
  const stage: ReleaseStage = rawStage;
  if (stage !== "all" && platform === "all") {
    throw new Error(`--stage ${stage} requires a single --platform (win, mac, or linux).`);
  }

  const pkgVersion = readManifestVersion(join(ROOT, "package.json"));
  const extVersion = readManifestVersion(join(ROOT, "browser-bridge", "manifest.json"));

  const nativeWinHandsX64 = join(
    ROOT,
    "hands",
    "win-hands-native",
    "bin",
    "Release",
    "net9.0",
    "win-x64",
    "publish",
    "win-hands.exe",
  );
  const nativeWinHandsArm64 = join(
    ROOT,
    "hands",
    "win-hands-native",
    "bin",
    "Release",
    "net9.0",
    "win-arm64",
    "publish",
    "win-hands.exe",
  );
  const nativeDarwinHands = join(ROOT, "hands", "darwin-hands-native", "bin", "darwin-hands");
  const apk = join(ROOT, "phone-app", "build", "astra-navi.apk");
  const winIcon = join(ROOT, "assets", "icon.ico");
  const extChromiumZip = join(ROOT, "dist", `astra-navi-browser-bridge-chromium-${extVersion}.zip`);
  const extFirefoxZip = join(ROOT, "dist", `astra-navi-browser-bridge-firefox-${extVersion}.zip`);

  const macArches: readonly ReleaseArch[] = arch ? [arch] : ["arm64", "x64"];

  const plan = {
    version: pkgVersion,
    extensionVersion: extVersion,
    platform,
    arch: arch ?? "default",
    stage,
    dryRun,
    checksums: generateChecksums,
    builderConfig: join(ROOT, "electron-builder.yml"),
    signing: {
      azureArtifactSigningEnabled: hasAzureArtifactSigningEnv(),
      macSigningAndNotarizationEnabled: hasMacSigningAndNotarizationEnv(),
    },
    outputs: [
      ...(platform === "linux" || platform === "all"
        ? arch === "arm64"
          ? [
              `dist/Astra Navi Desktop-${pkgVersion}-arm64.AppImage`,
              `dist/astra-navi-desktop_${pkgVersion}_arm64.deb`,
              ...(includeRpm ? [`dist/astra-navi-desktop-${pkgVersion}.aarch64.rpm`] : []),
            ]
          : [
              `dist/Astra Navi Desktop-${pkgVersion}.AppImage`,
              `dist/astra-navi-desktop_${pkgVersion}_amd64.deb`,
              ...(includeRpm ? [`dist/astra-navi-desktop-${pkgVersion}.x86_64.rpm`] : []),
            ]
        : []),
      ...(platform === "win" || platform === "all"
        ? [
            `dist/Astra Navi Desktop Setup ${pkgVersion}.exe`,
            `dist/Astra Navi Desktop ${pkgVersion}.exe`,
            ...(includeMsix
              ? [`dist/AstraNaviDesktop_${pkgVersion.replace(/-.*$/, "")}.0_${arch ?? "x64"}.msix`]
              : []),
          ]
        : []),
      ...(platform === "mac" || platform === "all"
        ? macArches.flatMap((macArch) => [
            `dist/Astra Navi Desktop-${pkgVersion}-${macArch}.dmg`,
            `dist/Astra Navi Desktop-${pkgVersion}-${macArch}-mac.zip`,
          ])
        : []),
    ],
    bundledAssets: {
      nativeWinHandsPresent: existsSync(nativeWinHandsX64),
      nativeWinHandsArm64Present: existsSync(nativeWinHandsArm64),
      nativeDarwinHandsPresent: existsSync(nativeDarwinHands),
      windowsIconPresent: existsSync(winIcon),
      androidApkPresent: existsSync(apk),
    },
  };

  if (dryRun) {
    console.log(JSON.stringify(plan, null, 2));
    process.exit(0);
  }

  const distDir = join(ROOT, "dist");

  if (stage === "all" || stage === "unpacked") {
    await runCommand("npm", ["run", "build"]);
    await runCommand(process.execPath, [join(ROOT, "scripts", "package-extension.ts")]);

    await mkdir(distDir, { recursive: true });
  }

  // Strip win.azureSignOptions whenever Azure Artifact Signing env vars are absent (regardless of
  // target platform) so electron-builder never fails on unresolved `${env.AZURE_CODE_SIGNING_*}`
  // macros, and disable mac.notarize for unsigned macOS draft/dry-run builds.
  const stripAzureSignOptions = !hasAzureArtifactSigningEnv();
  const macUnsignedFallback =
    (platform === "mac" || platform === "all") && !hasMacSigningAndNotarizationEnv();
  const disableMacNotarize = macUnsignedFallback;

  let effectiveConfigPath: string | null = null;
  let configArg = "electron-builder.yml";
  if (stripAzureSignOptions || disableMacNotarize) {
    const rawBuilderYaml = await readFile(join(ROOT, "electron-builder.yml"), "utf8");
    const effectiveYaml = buildEffectiveElectronBuilderConfig(rawBuilderYaml, {
      stripAzureSignOptions,
      disableMacNotarize,
    });
    await mkdir(distDir, { recursive: true });
    effectiveConfigPath = join(distDir, ".electron-builder-effective.yml");
    await writeFile(effectiveConfigPath, effectiveYaml, "utf8");
    configArg = effectiveConfigPath;
  }

  const builderArgs = ["--config", configArg, "--publish", "never"];
  const archArgs: string[] = arch === "arm64" ? ["--arm64"] : arch === "x64" ? ["--x64"] : [];
  const linuxTargets = includeRpm ? ["AppImage", "deb", "rpm"] : ["AppImage", "deb"];
  const winTargets = includeMsix ? ["nsis", "portable", "appx"] : ["nsis", "portable"];

  if (stage === "unpacked") {
    if (platform === "linux") builderArgs.push("--linux", "--dir", ...archArgs);
    else if (platform === "mac") builderArgs.push("--mac", "--dir", ...archArgs);
    else builderArgs.push("--win", "--dir", ...archArgs);
  } else if (stage === "installers") {
    const prepackagedDirName =
      platform === "win"
        ? arch === "arm64"
          ? "win-arm64-unpacked"
          : "win-unpacked"
        : platform === "mac"
          ? arch === "arm64"
            ? "mac-arm64"
            : "mac"
          : "linux-unpacked";
    const prepackagedDir = join(distDir, prepackagedDirName);
    if (!existsSync(prepackagedDir)) {
      if (effectiveConfigPath) {
        await rm(effectiveConfigPath, { force: true });
      }
      throw new Error(
        `--stage installers requires prepackaged directory at ${prepackagedDir}. Run --stage unpacked first.`,
      );
    }
    if (platform === "linux") builderArgs.push("--linux", ...linuxTargets, ...archArgs);
    else if (platform === "mac") builderArgs.push("--mac", "dmg", "zip", ...archArgs);
    else builderArgs.push("--win", ...winTargets, ...archArgs);
    builderArgs.push("--prepackaged", prepackagedDir);
  } else {
    if (platform === "linux") builderArgs.push("--linux", ...linuxTargets, ...archArgs);
    else if (platform === "win") builderArgs.push("--win", ...winTargets, ...archArgs);
    else if (platform === "mac") builderArgs.push("--mac", "dmg", "zip", ...archArgs);
    else {
      builderArgs.push(
        "--linux",
        ...linuxTargets,
        "--win",
        ...winTargets,
        "--mac",
        "dmg",
        "zip",
        ...archArgs,
      );
    }
  }

  try {
    await runCommand("npx", ["--yes", "electron-builder", ...builderArgs], {
      ...process.env,
      ...(macUnsignedFallback ? { CSC_IDENTITY_AUTO_DISCOVERY: "false" } : {}),
    });
  } finally {
    if (effectiveConfigPath) {
      await rm(effectiveConfigPath, { force: true });
    }
  }

  if (stage !== "unpacked") {
    const extrasDir = join(distDir, "extras");
    await mkdir(extrasDir, { recursive: true });
    if (existsSync(apk)) {
      await copyFile(apk, join(extrasDir, "astra-navi.apk"));
    }
    for (const zipPath of [extChromiumZip, extFirefoxZip]) {
      if (existsSync(zipPath)) {
        const base = zipPath.split(/[/\\]/).pop();
        if (base) await copyFile(zipPath, join(extrasDir, base));
      }
    }

    if (generateChecksums) {
      const entries = (await readdir(distDir)).sort();
      const lines: string[] = [];
      for (const name of entries) {
        if (name === "SHA256SUMS.txt") continue;
        const full = join(distDir, name);
        const info = await stat(full);
        if (!info.isFile()) continue;
        const bytes = await readFile(full);
        const digest = createHash("sha256").update(bytes).digest("hex");
        lines.push(`${digest}  ${name}`);
      }
      await writeFile(join(distDir, "SHA256SUMS.txt"), `${lines.join("\n")}\n`, "utf8");
    }
  }
}

const isMain =
  typeof process.argv[1] === "string" &&
  resolve(process.argv[1]) === resolve(import.meta.filename);

if (isMain) {
  await main();
}
