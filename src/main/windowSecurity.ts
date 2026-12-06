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

export type AppPageName = "index" | "settings" | "workbench";

export function buildAppPageCspHeader(page: AppPageName): string {
  switch (page) {
    case "index":
      return "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'self'; img-src 'self' astranavi://model aichan://model blob: data:; connect-src 'self' astranavi://model aichan://model blob: data:; font-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-src 'none'; frame-ancestors 'none'";
    case "settings":
      return "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; media-src 'self' data: blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-src 'none'; frame-ancestors 'none'";
    case "workbench":
      return "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-src 'none'; frame-ancestors 'none'";
  }
}
