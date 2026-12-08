import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { app } from "electron";
import { CANONICAL_APP_ID } from "../core/bootstrap.ts";
import { XdgDesktopPortalAdapter } from "../core/platform/xdgPortal.ts";

/**
 * Starting Astra Navi Desktop when the user logs in:
 * - Windows / macOS: native Electron login item settings.
 * - Flatpak Linux: `org.freedesktop.portal.Background::RequestBackground` over persistent D-Bus.
 * - AppImage Linux: canonical `app.astranavi.Desktop.desktop` pointing to `process.env.APPIMAGE`.
 * - Packaged `.deb`/`.rpm` Linux: canonical `app.astranavi.Desktop.desktop` pointing to `process.execPath`.
 * - Dev checkout: canonical `app.astranavi.Desktop.desktop` pointing to `scripts/launch.sh`.
 */

export { CANONICAL_APP_ID };
export const AUTOSTART_DESKTOP_FILENAME = `${CANONICAL_APP_ID}.desktop` as const;
export const LEGACY_AUTOSTART_DESKTOP_FILENAME = "astra-navi-desktop.desktop" as const;

export type LinuxAutostartTarget =
  | {
      mode: "flatpak-portal";
      appId: string;
      commandline: string[];
    }
  | {
      mode: "appimage";
      execPath: string;
    }
  | {
      mode: "packaged-binary";
      execPath: string;
    }
  | {
      mode: "dev-script";
      execPath: string;
    };

export interface LoginStartDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  execPath?: string;
  appPath?: string;
  isPackaged?: boolean;
  exists?: (path: string) => boolean;
  portal?: Pick<XdgDesktopPortalAdapter, "requestBackground" | "dispose">;
  electronApp?: {
    getPath?(name: "home"): string;
    getAppPath?(): string;
    isPackaged?: boolean;
    getLoginItemSettings?(): { openAtLogin: boolean };
    setLoginItemSettings?(settings: { openAtLogin: boolean }): void;
  };
}

let lastFlatpakAutostartState: boolean | null = null;

function resolveHome(deps?: LoginStartDeps): string {
  if (deps?.home) return deps.home;
  const eApp = deps?.electronApp ?? app;
  if (eApp && typeof eApp.getPath === "function") {
    try {
      return eApp.getPath("home");
    } catch {
      // Fall back to os.homedir() when called outside an initialized Electron lifecycle.
    }
  }
  return homedir();
}

function resolveAppPath(deps?: LoginStartDeps): string {
  if (deps?.appPath) return deps.appPath;
  const eApp = deps?.electronApp ?? app;
  if (eApp && typeof eApp.getAppPath === "function") {
    try {
      return eApp.getAppPath();
    } catch {
      // Fall back to process.cwd().
    }
  }
  return process.cwd();
}

function resolveIsPackaged(deps?: LoginStartDeps): boolean {
  if (typeof deps?.isPackaged === "boolean") return deps.isPackaged;
  const eApp = deps?.electronApp ?? app;
  return Boolean(eApp?.isPackaged);
}

/** Returns the canonical `$XDG_CONFIG_HOME/autostart/app.astranavi.Desktop.desktop` path. */
export function autostartDesktopPath(deps?: LoginStartDeps): string {
  const env = deps?.env ?? process.env;
  const configHome = env["XDG_CONFIG_HOME"]?.trim() || join(resolveHome(deps), ".config");
  return join(configHome, "autostart", AUTOSTART_DESKTOP_FILENAME);
}

function legacyAutostartDesktopPath(deps?: LoginStartDeps): string {
  const env = deps?.env ?? process.env;
  const configHome = env["XDG_CONFIG_HOME"]?.trim() || join(resolveHome(deps), ".config");
  return join(configHome, "autostart", LEGACY_AUTOSTART_DESKTOP_FILENAME);
}

/**
 * Resolves the Linux autostart mechanism and executable path for the current distribution:
 * 1. Flatpak -> `org.freedesktop.portal.Background`
 * 2. AppImage (`process.env.APPIMAGE`) -> AppImage absolute path
 * 3. Packaged `.deb`/`.rpm` -> `process.execPath`
 * 4. Source checkout -> `<appPath>/scripts/launch.sh`
 */
export function resolveLinuxAutostartTarget(deps?: LoginStartDeps): LinuxAutostartTarget {
  const env = deps?.env ?? process.env;
  const exists = deps?.exists ?? existsSync;
  const flatpakId = env["FLATPAK_ID"]?.trim();
  if (Boolean(flatpakId) || exists("/.flatpak-info")) {
    return {
      mode: "flatpak-portal",
      appId: flatpakId || CANONICAL_APP_ID,
      commandline: ["astra-navi-desktop"],
    };
  }

  const appImage = env["APPIMAGE"]?.trim();
  if (appImage && appImage.startsWith("/")) {
    return {
      mode: "appimage",
      execPath: appImage,
    };
  }

  const isPackaged = resolveIsPackaged(deps);
  const execPath = deps?.execPath ?? process.execPath;
  const appPath = resolveAppPath(deps);
  const devScript = join(appPath, "scripts", "launch.sh");

  if (isPackaged || !exists(devScript)) {
    return {
      mode: "packaged-binary",
      execPath,
    };
  }

  return {
    mode: "dev-script",
    execPath: devScript,
  };
}

/** A path written the way a desktop entry's Exec line needs it: quoted, with its special characters escaped. */
export function desktopExecPath(path: string): string {
  return `"${path.replace(/[\\"`$]/g, "\\$&").replaceAll("%", "%%")}"`;
}

/** Formats the canonical `app.astranavi.Desktop.desktop` XDG autostart entry. */
export function buildAutostartDesktopEntry(execPath: string): string {
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Name=Astra Navi Desktop",
    "Comment=Local-first AI desktop navigator with 3D MMD companion.",
    `Exec=${desktopExecPath(execPath)}`,
    `Icon=${CANONICAL_APP_ID}`,
    `StartupWMClass=${CANONICAL_APP_ID}`,
    "Terminal=false",
    "X-GNOME-Autostart-enabled=true",
    "",
  ].join("\n");
}

export async function startsAtLogin(deps?: LoginStartDeps): Promise<boolean> {
  const platform = deps?.platform ?? process.platform;
  if (platform === "win32" || platform === "darwin") {
    const eApp = deps?.electronApp ?? app;
    return eApp?.getLoginItemSettings?.().openAtLogin ?? false;
  }

  const target = resolveLinuxAutostartTarget(deps);
  if (target.mode === "flatpak-portal" && lastFlatpakAutostartState !== null) {
    return lastFlatpakAutostartState;
  }

  for (const filePath of [autostartDesktopPath(deps), legacyAutostartDesktopPath(deps)]) {
    try {
      await readFile(filePath);
      return true;
    } catch {
      // Check next candidate.
    }
  }
  return false;
}

/** Adds or removes the entry (or Flatpak Background portal permission) that starts Astra at login. */
export async function setStartAtLogin(on: boolean, deps?: LoginStartDeps): Promise<void> {
  const platform = deps?.platform ?? process.platform;
  if (platform === "win32" || platform === "darwin") {
    const eApp = deps?.electronApp ?? app;
    eApp?.setLoginItemSettings?.({ openAtLogin: on });
    return;
  }

  const target = resolveLinuxAutostartTarget(deps);
  if (target.mode === "flatpak-portal") {
    const ownsPortal = !deps?.portal;
    const portal = deps?.portal ?? new XdgDesktopPortalAdapter({ env: deps?.env });
    try {
      const res = await portal.requestBackground({
        autostart: on,
        background: on,
        commandline: target.commandline,
        reason: on
          ? "Start Astra Navi Desktop when you log in."
          : "Disable Astra Navi Desktop login autostart.",
      });
      if (!res.ok) {
        throw new Error(res.reason);
      }
      lastFlatpakAutostartState = res.data.autostart;
      return;
    } finally {
      if (ownsPortal) {
        await portal.dispose();
      }
    }
  }

  const canonicalFile = autostartDesktopPath(deps);
  const legacyFile = legacyAutostartDesktopPath(deps);
  if (!on) {
    await rm(canonicalFile, { force: true });
    await rm(legacyFile, { force: true });
    return;
  }

  await mkdir(dirname(canonicalFile), { recursive: true });
  await writeFile(canonicalFile, buildAutostartDesktopEntry(target.execPath), "utf8");
  if (legacyFile !== canonicalFile) {
    await rm(legacyFile, { force: true });
  }
}

/** Resets in-memory Flatpak portal cache (intended for unit tests). */
export function resetFlatpakAutostartCacheForTest(): void {
  lastFlatpakAutostartState = null;
}
