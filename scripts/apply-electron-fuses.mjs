import { existsSync } from "node:fs";
import { join } from "node:path";
import { FuseV1Options, FuseVersion, flipFuses } from "@electron/fuses";

/**
 * Security fuses applied to the packaged Electron binary during `electron-builder` `afterPack`.
 * Disables arbitrary Node execution, env/inspect injection, and unverified non-ASAR loading.
 */
export const REQUIRED_ELECTRON_FUSES = {
  version: FuseVersion.V1,
  [FuseV1Options.RunAsNode]: false,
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

export default async function applyElectronFuses(context) {
  const binaryPath = resolveElectronBinaryPath(context);
  if (!existsSync(binaryPath)) {
    throw new Error(`Cannot apply Electron fuses: binary not found at ${binaryPath}`);
  }
  await flipFuses(binaryPath, REQUIRED_ELECTRON_FUSES);
}
