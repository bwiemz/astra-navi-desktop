import { windowsSystemProgram } from "../windowsPrograms.ts";
import type {
  CaptureProviderIdentityFields,
  CaptureProviderMetadataValidationResult,
  CoWorkingPermittedScope,
  CoWorkingWindowMeta,
  PixelRect,
  WindowScopedCaptureCommand,
} from "./types.ts";

export function normalizePositivePixelRect(rect: PixelRect | undefined): PixelRect | null {
  if (!rect) return null;
  const x = Math.round(rect.x);
  const y = Math.round(rect.y);
  const width = Math.round(rect.width);
  const height = Math.round(rect.height);
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  return { x, y, width, height };
}

/**
 * Builds OS-native window-scoped capture commands strictly bounded to the permitted window ID
 * or live `{ x, y, width, height }` bounds — NEVER invoking whole-screen capture flags (`-f`,
 * `-window root`, bare `grim`, bare `screencapture`, or `VirtualScreen`).
 */
export function buildWindowScopedCaptureCommands(
  request: {
    file: string;
    expectedWindowId?: string;
    expectedBounds: PixelRect;
  },
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): WindowScopedCaptureCommand[] {
  const bounds = normalizePositivePixelRect(request.expectedBounds);
  if (!bounds) return [];
  const { x, y, width, height } = bounds;
  const winId = request.expectedWindowId?.trim() ?? "";

  if (platform === "darwin") {
    return [
      {
        program: "screencapture",
        args: ["-x", "-t", "png", "-R", `${x},${y},${width},${height}`, request.file],
      },
    ];
  }

  if (platform === "win32") {
    let psProgram: string;
    try {
      psProgram = windowsSystemProgram("powershell.exe", env);
    } catch {
      return [];
    }
    // Base64-encode dynamic output path so PowerShell never interpolates raw paths inside '...'.
    const outPathB64 = Buffer.from(request.file, "utf8").toString("base64");
    const isNumericHwnd = /^(?:0x[0-9a-fA-F]+|\d+)$/.test(winId);
    const script = isNumericHwnd
      ? [
          `$outPath = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${outPathB64}'))`,
          `Add-Type -AssemblyName System.Drawing`,
          `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class AstraWinCap { [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags); }'`,
          `$bmp = New-Object System.Drawing.Bitmap(${width}, ${height})`,
          `$g = [System.Drawing.Graphics]::FromImage($bmp)`,
          `$hdc = $g.GetHdc()`,
          `try { [void][AstraWinCap]::PrintWindow([IntPtr]::new([int64]${winId}), $hdc, 2) } finally { $g.ReleaseHdc($hdc); $g.Dispose() }`,
          `$bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)`,
          `$bmp.Dispose()`,
        ].join("; ")
      : [
          `$outPath = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${outPathB64}'))`,
          `Add-Type -AssemblyName System.Drawing`,
          `$bmp = New-Object System.Drawing.Bitmap(${width}, ${height})`,
          `$g = [System.Drawing.Graphics]::FromImage($bmp)`,
          `try { $g.CopyFromScreen(${x}, ${y}, 0, 0, (New-Object System.Drawing.Size(${width}, ${height}))) } finally { $g.Dispose() }`,
          `$bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)`,
          `$bmp.Dispose()`,
        ].join("; ");
    return [
      {
        program: psProgram,
        args: ["-NoProfile", "-NonInteractive", "-Command", script],
      },
    ];
  }

  const isWayland =
    (env["XDG_SESSION_TYPE"] ?? "").toLowerCase() === "wayland" ||
    Boolean(env["WAYLAND_DISPLAY"]) ||
    Boolean(env["HYPRLAND_INSTANCE_SIGNATURE"]) ||
    Boolean(env["SWAYSOCK"]);
  const display = env["DISPLAY"] ?? "";
  const isX11WindowId = /^0x[0-9a-fA-F]+$/i.test(winId);
  const commands: WindowScopedCaptureCommand[] = [];

  if (isWayland) {
    // Strictly bounded compositor region capture on wlroots (Sway/Hyprland) — never full screen.
    commands.push({
      program: "grim",
      args: ["-g", `${x},${y} ${width}x${height}`, request.file],
    });
    // Strictly active-window KDE capture (`-a`), NEVER fullscreen (`-f`).
    commands.push({
      program: "spectacle",
      args: ["-b", "-n", "-a", "-o", request.file],
    });
    if (display && isX11WindowId) {
      commands.push({
        program: "import",
        args: ["-window", winId, request.file],
      });
    }
    return commands;
  }

  if (isX11WindowId) {
    commands.push({
      program: "import",
      args: ["-window", winId, request.file],
    });
  }
  if (display) {
    commands.push({
      program: "ffmpeg",
      args: [
        "-y",
        "-f",
        "x11grab",
        "-video_size",
        `${width}x${height}`,
        "-i",
        `${display}+${x},${y}`,
        "-frames:v",
        "1",
        request.file,
      ],
    });
  }
  commands.push({
    program: "spectacle",
    args: ["-b", "-n", "-a", "-o", request.file],
  });
  return commands;
}

function normalizeAppToken(name: string): string {
  return name.trim().toLowerCase().replace(/\.(?:exe|app)$/i, "");
}

function collapseAppSeparators(token: string): string {
  return token.replace(/[\s_-]+/g, "");
}

const UNKNOWN_APP_IDENTITY_TOKENS = new Set([
  "unknown",
  "unknownapp",
  "none",
  "na",
  "null",
  "undefined",
]);

function isUnknownAppIdentity(value: string | undefined): boolean {
  if (!value) return true;
  const trimmed = value.trim();
  if (!trimmed) return true;
  const collapsed = collapseAppSeparators(normalizeAppToken(trimmed)).replace(/[^a-z0-9]/g, "");
  return !collapsed || UNKNOWN_APP_IDENTITY_TOKENS.has(collapsed);
}

function isReverseDnsAppId(token: string): boolean {
  return /^[a-z0-9-]+(?:\.[a-z0-9-]+){2,}$/i.test(token);
}

export function appMatchesName(candidate: string, allowed: string): boolean {
  const c = normalizeAppToken(candidate);
  const a = normalizeAppToken(allowed);
  if (!c || !a) return false;
  if (c === a) return true;
  const cCollapsed = collapseAppSeparators(c);
  const aCollapsed = collapseAppSeparators(a);
  if (cCollapsed && cCollapsed === aCollapsed) return true;
  // Match reverse-DNS desktop IDs (e.g. "com.epicgames.unrealeditor" vs "unrealeditor" / "Unreal Editor")
  // strictly when one side is a reverse-DNS bundle ID and the other is a plain name (never match
  // arbitrary dotted filenames by shared extension like "calc.bin" vs "unreal.bin").
  if (isReverseDnsAppId(c) && !a.includes(".")) {
    const cTail = c.split(".").at(-1) ?? "";
    if (cTail && (cTail === a || collapseAppSeparators(cTail) === aCollapsed)) return true;
  }
  if (isReverseDnsAppId(a) && !c.includes(".")) {
    const aTail = a.split(".").at(-1) ?? "";
    if (aTail && (aTail === c || collapseAppSeparators(aTail) === cCollapsed)) return true;
  }
  return false;
}

function normalizeWindowTitle(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, " ");
}

function isTitleWordChar(ch: string | undefined): boolean {
  return Boolean(ch && /[\p{L}\p{N}]/u.test(ch));
}

function isBoundedTitleSubstring(longer: string, shorter: string): boolean {
  if (shorter.length < 3) return false;
  let idx = longer.indexOf(shorter);
  while (idx !== -1) {
    const before = idx > 0 ? longer[idx - 1] : undefined;
    const after = idx + shorter.length < longer.length ? longer[idx + shorter.length] : undefined;
    if (!isTitleWordChar(before) && !isTitleWordChar(after)) {
      return true;
    }
    idx = longer.indexOf(shorter, idx + 1);
  }
  return false;
}

export function titlesCompatible(a: string, b: string): boolean {
  const na = normalizeWindowTitle(a);
  const nb = normalizeWindowTitle(b);
  if (!na || !nb) return true;
  if (na === nb) return true;
  if (na.length >= nb.length) {
    return isBoundedTitleSubstring(na, nb);
  }
  return isBoundedTitleSubstring(nb, na);
}

export function collectProviderAppFields(
  provider: CaptureProviderIdentityFields,
): Array<{ field: "app" | "appName" | "processName" | "sourceApp"; value: string }> {
  const out: Array<{ field: "app" | "appName" | "processName" | "sourceApp"; value: string }> = [];
  const entries: Array<["app" | "appName" | "processName" | "sourceApp", string | undefined]> = [
    ["app", provider.app],
    ["appName", provider.appName],
    ["processName", provider.processName],
    ["sourceApp", provider.sourceApp],
  ];
  for (const [field, raw] of entries) {
    if (typeof raw === "string" && raw.trim().length > 0) {
      out.push({ field, value: raw.trim() });
    }
  }
  return out;
}

export function collectProviderTitleFields(
  provider: CaptureProviderIdentityFields,
): Array<{ field: "title" | "windowTitle"; value: string }> {
  const out: Array<{ field: "title" | "windowTitle"; value: string }> = [];
  if (typeof provider.title === "string" && provider.title.trim().length > 0) {
    out.push({ field: "title", value: provider.title.trim() });
  }
  if (typeof provider.windowTitle === "string" && provider.windowTitle.trim().length > 0) {
    out.push({ field: "windowTitle", value: provider.windowTitle.trim() });
  }
  return out;
}

/**
 * Validates all application-identity metadata returned by a custom capture provider or frame source
 * (`app`, `appName`, `processName`, `sourceApp`, `title`, `windowTitle`, `windowId`) for:
 * 1. Internal consistency across every supplied identity field,
 * 2. Presence of verified non-unknown identity whenever app-restricted observation is enabled,
 * 3. Agreement with the permitted application/title scope, and
 * 4. Agreement with pre-capture and post-capture authoritative foreground window snapshots.
 *
 * Fails closed on ANY conflict, contradiction, spoofing, or missing restricted identity.
 */
export function validateCaptureProviderMetadata(options: {
  provider: CaptureProviderIdentityFields;
  scope?: CoWorkingPermittedScope;
  preCaptureMeta?: CoWorkingWindowMeta | null;
  postCaptureMeta?: CoWorkingWindowMeta | null;
  requireProviderIdentity?: boolean;
  requirePostCaptureLiveMeta?: boolean;
}): CaptureProviderMetadataValidationResult {
  const {
    provider,
    scope,
    preCaptureMeta = null,
    postCaptureMeta = null,
    requireProviderIdentity = false,
    requirePostCaptureLiveMeta = false,
  } = options;

  const appFields = collectProviderAppFields(provider);
  const titleFields = collectProviderTitleFields(provider);
  const providerWindowId =
    typeof provider.windowId === "string" && provider.windowId.trim().length > 0
      ? provider.windowId.trim()
      : undefined;

  // 1. Reject explicit unknown/sentinel app identity fields (e.g. appName: "unknown" or processName: "n/a").
  for (const entry of appFields) {
    if (isUnknownAppIdentity(entry.value)) {
      return {
        valid: false,
        conflict: true,
        reason: `Capture provider returned unknown application identity in "${entry.field}" ("${entry.value}").`,
      };
    }
  }

  // 2. Internal consistency across all app-identity fields returned by the provider.
  for (let i = 0; i < appFields.length; i += 1) {
    const a = appFields[i];
    if (!a) continue;
    for (let j = i + 1; j < appFields.length; j += 1) {
      const b = appFields[j];
      if (!b) continue;
      if (!appMatchesName(a.value, b.value)) {
        return {
          valid: false,
          conflict: true,
          reason: `Capture provider returned conflicting app metadata: ${a.field}="${a.value}" contradicts ${b.field}="${b.value}".`,
        };
      }
    }
  }

  // 3. Internal consistency across title & windowTitle returned by the provider.
  const t0 = titleFields[0];
  const t1 = titleFields[1];
  if (t0 && t1) {
    if (!titlesCompatible(t0.value, t1.value)) {
      return {
        valid: false,
        conflict: true,
        reason: `Capture provider returned conflicting window titles: ${t0.field}="${t0.value}" contradicts ${t1.field}="${t1.value}".`,
      };
    }
  }

  const allowedApps = scope?.apps && scope.apps.length > 0 ? scope.apps : null;
  const titleIncludes =
    scope?.titleIncludes && scope.titleIncludes.length > 0 ? scope.titleIncludes : null;
  const appRestricted = Boolean(requireProviderIdentity || allowedApps);

  // 4. Missing provider app identity while restricted to an application -> fail closed!
  if (appRestricted && appFields.length === 0) {
    return {
      valid: false,
      conflict: true,
      reason: "Capture provider omitted application identity while application-restricted observation is active.",
    };
  }
  if (titleIncludes && titleFields.length === 0) {
    return {
      valid: false,
      conflict: true,
      reason: "Capture provider omitted window title while title-restricted observation is active.",
    };
  }

  // 5. Post-capture foreground window must remain known when adapter-backed app-restricted capture runs.
  if (requirePostCaptureLiveMeta && (!postCaptureMeta || isUnknownAppIdentity(postCaptureMeta.app))) {
    return {
      valid: false,
      conflict: true,
      reason: "Post-capture foreground application became unknown during restricted capture.",
    };
  }

  // 6. Pre-capture vs post-capture foreground window continuity check.
  if (preCaptureMeta && postCaptureMeta) {
    if (
      !isUnknownAppIdentity(preCaptureMeta.app) &&
      !isUnknownAppIdentity(postCaptureMeta.app) &&
      !appMatchesName(preCaptureMeta.app, postCaptureMeta.app)
    ) {
      return {
        valid: false,
        conflict: true,
        reason: `Foreground application changed during capture: pre-capture="${preCaptureMeta.app}" vs post-capture="${postCaptureMeta.app}".`,
      };
    }
    const preWinId = preCaptureMeta.windowId?.trim();
    const postWinId = postCaptureMeta.windowId?.trim();
    if (preWinId && postWinId && preWinId !== postWinId) {
      return {
        valid: false,
        conflict: true,
        reason: `Foreground windowId changed during capture: pre-capture="${preWinId}" vs post-capture="${postWinId}".`,
      };
    }
  }

  // 7. Validate every provider identity field against BOTH pre-capture and post-capture foreground snapshots.
  const snapshots: Array<{ phase: "pre-capture" | "post-capture"; meta: CoWorkingWindowMeta }> = [];
  if (preCaptureMeta) snapshots.push({ phase: "pre-capture", meta: preCaptureMeta });
  if (postCaptureMeta) snapshots.push({ phase: "post-capture", meta: postCaptureMeta });

  for (const { phase, meta: fg } of snapshots) {
    if (!isUnknownAppIdentity(fg.app)) {
      for (const entry of appFields) {
        if (!appMatchesName(entry.value, fg.app)) {
          return {
            valid: false,
            conflict: true,
            reason: `Capture provider ${entry.field}="${entry.value}" conflicts with ${phase} foreground app "${fg.app}".`,
          };
        }
      }
    }
    const fgWindowId = fg.windowId?.trim();
    if (providerWindowId && fgWindowId && providerWindowId !== fgWindowId) {
      return {
        valid: false,
        conflict: true,
        reason: `Capture provider windowId="${providerWindowId}" conflicts with ${phase} foreground windowId "${fgWindowId}".`,
      };
    }
    if (fg.title && fg.title.trim().length > 0) {
      for (const tEntry of titleFields) {
        if (!titlesCompatible(tEntry.value, fg.title)) {
          return {
            valid: false,
            conflict: true,
            reason: `Capture provider ${tEntry.field}="${tEntry.value}" conflicts with ${phase} foreground title "${fg.title}".`,
          };
        }
      }
    }
  }

  // 8. Validate every provider identity field against the permitted application/title scope.
  if (allowedApps) {
    for (const entry of appFields) {
      if (!allowedApps.some((allowed) => appMatchesName(entry.value, allowed))) {
        const hasConflictContext =
          snapshots.length > 0 || appFields.length > 1 || entry.field !== "app";
        return {
          valid: false,
          conflict: hasConflictContext,
          reason: `Capture provider ${entry.field}="${entry.value}" is outside permitted app scope.`,
        };
      }
    }
  }
  if (titleIncludes) {
    for (const tEntry of titleFields) {
      const lower = tEntry.value.toLowerCase();
      if (!titleIncludes.some((sub) => sub.trim() && lower.includes(sub.trim().toLowerCase()))) {
        const hasConflictContext =
          snapshots.length > 0 || titleFields.length > 1 || tEntry.field !== "title";
        return {
          valid: false,
          conflict: hasConflictContext,
          reason: `Capture provider ${tEntry.field}="${tEntry.value}" is outside permitted title scope.`,
        };
      }
    }
  }

  const canonicalApp =
    appFields[0]?.value ??
    (postCaptureMeta && !isUnknownAppIdentity(postCaptureMeta.app) ? postCaptureMeta.app.trim() : undefined) ??
    (preCaptureMeta && !isUnknownAppIdentity(preCaptureMeta.app) ? preCaptureMeta.app.trim() : undefined);
  const canonicalTitle =
    titleFields[0]?.value ??
    (postCaptureMeta?.title?.trim() || undefined) ??
    (preCaptureMeta?.title?.trim() || undefined);
  const canonicalWindowId =
    providerWindowId ??
    (postCaptureMeta?.windowId?.trim() || undefined) ??
    (preCaptureMeta?.windowId?.trim() || undefined);

  return {
    valid: true,
    conflict: false,
    ...(canonicalApp ? { canonicalApp } : {}),
    ...(canonicalTitle ? { canonicalTitle } : {}),
    ...(canonicalWindowId ? { canonicalWindowId } : {}),
  };
}

export function computeLatencyPercentile(
  samples: readonly number[],
  percentile: number,
): number | null {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  if (percentile === 50) {
    const mid = Math.floor(sorted.length / 2);
    const val =
      sorted.length % 2 === 1
        ? (sorted[mid] ?? 0)
        : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
    return Number(val.toFixed(3));
  }
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1),
  );
  return Number((sorted[idx] ?? 0).toFixed(3));
}
