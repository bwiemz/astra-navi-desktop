import { isIP } from "node:net";
import type { BrowserWindowConstructorOptions } from "electron";
import { isPublicIp } from "../core/riskRules.ts";

export type NavigationPolicy =
  | { kind: "deny-all" }
  | { kind: "app-origin"; appOrigin: string; allowedPathnames?: readonly string[] }
  | { kind: "http-https-only" };

export interface HardenedWebPreferencesOptions {
  preload?: string;
  session?: Electron.Session;
  isPackaged: boolean;
  backgroundThrottling?: boolean;
}

/**
 * Returns a baseline-hardened Electron `webPreferences` object enforcing
 * `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, `webSecurity: true`,
 * no insecure content, no `<webview>`, no worker/subframe Node integration, no drag-drop
 * navigation, and DevTools disabled in packaged builds (F07).
 */
export function buildHardenedWebPreferences(
  options: HardenedWebPreferencesOptions,
): NonNullable<BrowserWindowConstructorOptions["webPreferences"]> {
  return {
    ...(options.preload ? { preload: options.preload } : {}),
    ...(options.session ? { session: options.session } : {}),
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    navigateOnDragDrop: false,
    devTools: !options.isPackaged,
    ...(options.backgroundThrottling !== undefined
      ? { backgroundThrottling: options.backgroundThrottling }
      : {}),
  };
}

export function isAllowedNavigationUrl(rawUrl: string, policy: NavigationPolicy): boolean {
  if (policy.kind === "deny-all") return false;
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (policy.kind === "app-origin") {
    const originPrefix = policy.appOrigin.replace(/(?<!\/)\/+$/, "");
    if (rawUrl !== originPrefix && !rawUrl.startsWith(`${originPrefix}/`)) return false;
    const suffix = rawUrl.slice(originPrefix.length) || "/";
    const cleanPath = suffix.split(/[?#]/)[0] || "/";
    if (cleanPath.includes("..") || cleanPath.includes("\\") || /%2e/i.test(cleanPath)) {
      return false;
    }
    const allowed = policy.allowedPathnames ?? ["/", "/index.html"];
    return allowed.includes(cleanPath);
  }
  if (policy.kind === "http-https-only") {
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    if (parsed.username || parsed.password) return false;
    return true;
  }
  return false;
}

export interface GuardableWebContents {
  setWindowOpenHandler(handler: () => { action: "deny" }): void;
  on(event: "will-attach-webview", listener: (event: { preventDefault(): void }) => void): unknown;
  on(
    event: "will-navigate" | "will-redirect",
    listener: (event: { preventDefault(): void }, url: string) => void,
  ): unknown;
}

const guardedWebContents = new WeakSet<object>();

export function isWebContentsGuarded(contents: object): boolean {
  return guardedWebContents.has(contents);
}

/**
 * Attaches fail-closed popup (`setWindowOpenHandler`), `<webview>` (`will-attach-webview`),
 * navigation (`will-navigate`), and server/meta redirect (`will-redirect`) guards (F07).
 */
export function attachNavigationGuards(
  contents: GuardableWebContents,
  policy: NavigationPolicy,
): void {
  guardedWebContents.add(contents);
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-attach-webview", (event) => {
    event.preventDefault();
  });
  contents.on("will-navigate", (event, rawUrl) => {
    if (typeof rawUrl !== "string" || !isAllowedNavigationUrl(rawUrl, policy)) {
      event.preventDefault();
    }
  });
  contents.on("will-redirect", (event, rawUrl) => {
    if (typeof rawUrl !== "string" || !isAllowedNavigationUrl(rawUrl, policy)) {
      event.preventDefault();
    }
  });
}

const MAX_EXTERNAL_OPEN_URL_CHARS = 8192;
const BLOCKED_EXTERNAL_HOSTNAMES = new Set([
  "localhost",
  "ip6-localhost",
  "ip6-loopback",
  "metadata",
  "metadata.google.internal",
]);
const BLOCKED_EXTERNAL_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".lan",
  ".home.arpa",
  ".localdomain",
];

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Strict URL validator for renderer-initiated `shell.openExternal` (`link:open`).
 * Accepts only canonical public `http:` / `https:` URLs without embedded credentials,
 * control characters, loopback/private/link-local/CGNAT/cloud-metadata IPs, or local hostnames.
 */
export function sanitizeExternalOpenUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (hasControlChars(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_EXTERNAL_OPEN_URL_CHARS) return null;
  if (/\s/.test(trimmed)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (parsed.username || parsed.password) return null;

  const host = parsed.hostname.replace(/^\[|\]$/g, "").replace(/(?<!\.)\.+$/, "").toLowerCase();
  if (!host) return null;
  if (BLOCKED_EXTERNAL_HOSTNAMES.has(host)) return null;
  if (BLOCKED_EXTERNAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) return null;
  if (host === "100.100.100.200" || host === "169.254.169.254") return null;

  if (isIP(host) !== 0 && !isPublicIp(host)) {
    return null;
  }
  return parsed.toString();
}

export type AppPageName = "index" | "settings" | "workbench" | "subtitles" | "coach";

export type WebcamPauseReason = "hidden" | "game-mode" | "hands-off" | "screen-locked" | null;

/**
 * Returns true iff `rawUrlOrOrigin` parses cleanly to the exact same origin
 * (`scheme://host[:port]`, no credentials) as `appOrigin`. Works for custom
 * privileged schemes (`astranavi://app`) where WHATWG `URL.origin` is `"null"`
 * in Node.js, while failing closed on `"null"`, relative strings, credentials,
 * foreign schemes/hosts/ports, or control characters.
 */
export function isTrustedAppOrigin(
  rawUrlOrOrigin: string | null | undefined,
  appOrigin: string,
): boolean {
  if (typeof rawUrlOrOrigin !== "string") return false;
  const trimmed = rawUrlOrOrigin.trim();
  if (!trimmed || trimmed === "null" || hasControlChars(trimmed)) return false;
  let expected: URL;
  let actual: URL;
  try {
    expected = new URL(appOrigin);
    actual = new URL(trimmed);
  } catch {
    return false;
  }
  if (!expected.host || !actual.host) return false;
  if (expected.username || expected.password || actual.username || actual.password) return false;
  // Require explicit `scheme://host` authority (reject opaque `scheme:path`).
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return false;
  return (
    actual.protocol.toLowerCase() === expected.protocol.toLowerCase() &&
    actual.host.toLowerCase() === expected.host.toLowerCase()
  );
}

export interface MediaPermissionRequestInput {
  isTrustedWindow: boolean;
  appOrigin: string;
  permission: string;
  contentsUrl?: string | null;
  requestingUrl?: string | null;
  securityOrigin?: string | null;
  isMainFrame?: boolean;
  mediaTypes?: readonly string[] | null;
  webcamPresenceAllowed: boolean;
}

/**
 * Fail-closed Electron `session.setPermissionRequestHandler` evaluator:
 * - Only `"media"` from the trusted main window on `appOrigin` main frame is ever allowed.
 * - `"audio"` (microphone) is allowed for the trusted main window.
 * - `"video"` (camera) is allowed ONLY when `webcamPresenceAllowed` is explicitly `true`.
 * - Missing/empty/unknown `mediaTypes`, foreign origins, and subframes are denied.
 */
export function evaluateMediaPermissionRequest(input: MediaPermissionRequestInput): boolean {
  if (!input.isTrustedWindow) return false;
  if (input.permission !== "media") return false;
  if (input.isMainFrame === false) return false;

  const candidates = [input.requestingUrl, input.securityOrigin, input.contentsUrl].filter(
    (value): value is string => typeof value === "string" && value.trim().length > 0,
  );
  if (candidates.length === 0) return false;
  for (const candidate of candidates) {
    if (!isTrustedAppOrigin(candidate, input.appOrigin)) return false;
  }

  const mediaTypes = input.mediaTypes;
  if (!Array.isArray(mediaTypes) || mediaTypes.length === 0) return false;
  for (const mediaType of mediaTypes) {
    if (mediaType === "audio") continue;
    if (mediaType === "video") {
      if (!input.webcamPresenceAllowed) return false;
      continue;
    }
    return false;
  }
  return true;
}

export interface MediaPermissionCheckInput {
  isTrustedWindow: boolean;
  appOrigin: string;
  permission: string;
  contentsUrl?: string | null;
  requestingOrigin?: string | null;
  requestingUrl?: string | null;
  securityOrigin?: string | null;
  embeddingOrigin?: string | null;
  isMainFrame?: boolean;
  mediaType?: string | null;
  webcamPresenceAllowed: boolean;
}

/**
 * Fail-closed Electron `session.setPermissionCheckHandler` evaluator:
 * - Only `"media"` from the trusted main window on `appOrigin` main frame is ever allowed.
 * - `"audio"` is allowed; `"video"` is allowed ONLY when `webcamPresenceAllowed` is `true`.
 * - `"unknown"`, missing `mediaType`, subframes, and foreign origins are denied.
 */
export function evaluateMediaPermissionCheck(input: MediaPermissionCheckInput): boolean {
  if (!input.isTrustedWindow) return false;
  if (input.permission !== "media") return false;
  if (input.isMainFrame === false) return false;
  if (
    typeof input.embeddingOrigin === "string" &&
    input.embeddingOrigin.trim().length > 0 &&
    !isTrustedAppOrigin(input.embeddingOrigin, input.appOrigin)
  ) {
    return false;
  }

  const candidates = [
    input.requestingOrigin,
    input.requestingUrl,
    input.securityOrigin,
    input.contentsUrl,
  ].filter((value): value is string => typeof value === "string" && value.trim().length > 0);
  if (candidates.length === 0) return false;
  for (const candidate of candidates) {
    if (!isTrustedAppOrigin(candidate, input.appOrigin)) return false;
  }

  if (input.mediaType === "audio") return true;
  if (input.mediaType === "video") return input.webcamPresenceAllowed === true;
  return false;
}

/**
 * Determines whether opt-in webcam presence must pause right now due to privacy,
 * game mode, screen lock, or a hidden stage window.
 */
export function resolveWebcamPauseReason(input: {
  windowVisible: boolean;
  gameActive: boolean;
  handsOff: boolean;
  screenLocked: boolean;
}): WebcamPauseReason {
  if (input.handsOff) return "hands-off";
  if (input.screenLocked) return "screen-locked";
  if (input.gameActive) return "game-mode";
  if (!input.windowVisible) return "hidden";
  return null;
}

export function buildAppPageCspHeader(page: AppPageName): string {
  switch (page) {
    case "index":
      return "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'self'; img-src 'self' astranavi://model aichan://model blob: data:; connect-src 'self' astranavi://model aichan://model blob: data:; font-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-src 'none'; frame-ancestors 'none'";
    case "settings":
      return "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' blob:; media-src 'self' data: blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-src 'none'; frame-ancestors 'none'";
    case "workbench":
      return "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-src 'none'; frame-ancestors 'none'";
    case "subtitles":
      return "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-src 'none'; frame-ancestors 'none'";
    case "coach":
      return "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-src 'none'; frame-ancestors 'none'";
  }
}
