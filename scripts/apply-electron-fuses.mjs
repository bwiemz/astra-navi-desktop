import { existsSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { FuseV1Options, FuseVersion, flipFuses } from "@electron/fuses";

/**
 * Security fuses applied to the packaged Electron binary during `electron-builder` `afterPack`.
 * Disables env/inspect injection and unverified non-ASAR loading while keeping `RunAsNode: true`
 * because packaged `browser-bridge/install-host.mjs` and `src/daemon/serviceUnits.ts` invoke the
 * app binary with `ELECTRON_RUN_AS_NODE=1`.
 */
export const REQUIRED_ELECTRON_FUSES = {
  version: FuseVersion.V1,
  [FuseV1Options.RunAsNode]: true,
  [FuseV1Options.EnableCookieEncryption]: true,
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
  [FuseV1Options.EnableNodeCliInspectArguments]: false,
  [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
  [FuseV1Options.OnlyLoadAppFromAsar]: true,
};

export function resolveElectronBinaryPath(context) {
  const { appOutDir, electronPlatformName, packager } = context;
  const appInfo = packager?.appInfo;
  const productFilename = appInfo?.productFilename ?? "Astra Navi Desktop";
  const executableName = packager?.executableName ?? productFilename;
  if (electronPlatformName === "darwin") {
    return join(appOutDir, `${productFilename}.app`, "Contents", "MacOS", executableName);
  }
  if (electronPlatformName === "win32") {
    return join(appOutDir, `${productFilename}.exe`);
  }
  return join(appOutDir, executableName);
}

/**
 * Builds the fuse configuration for the current target platform and signing mode.
 * On unsigned Apple Silicon (arm64 / universal) macOS builds, flipping fuses invalidates the
 * bundled Mach-O signature, so `resetAdHocDarwinSignature: true` is required for launch.
 */
export function buildElectronFuseConfig(context, env = process.env) {
  const isDarwin = context?.electronPlatformName === "darwin";
  const archRaw = context?.arch;
  const archLower = String(archRaw ?? "").toLowerCase();
  const isArm64OrUniversal =
    archRaw === 3 || archRaw === 4 || archLower === "arm64" || archLower === "universal";
  const isUnsigned =
    env?.ASTRA_NAVI_MAC_UNSIGNED_DRAFT === "1" ||
    env?.CSC_IDENTITY_AUTO_DISCOVERY === "false" ||
    !String(env?.CSC_LINK ?? "").trim();
  if (isDarwin && isArm64OrUniversal && isUnsigned) {
    return {
      ...REQUIRED_ELECTRON_FUSES,
      resetAdHocDarwinSignature: true,
    };
  }
  return { ...REQUIRED_ELECTRON_FUSES };
}

export default async function applyElectronFuses(context) {
  const binaryPath = resolveElectronBinaryPath(context);
  if (!existsSync(binaryPath)) {
    throw new Error(`Cannot apply Electron fuses: binary not found at ${binaryPath}`);
  }
  await flipFuses(binaryPath, buildElectronFuseConfig(context, process.env));
}
