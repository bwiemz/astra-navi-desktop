import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import {
  assertAntiCheatBoundary,
  type AntiCheatBoundaryGuard,
} from "./antiCheatGuard.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import {
  forbiddenBrowserAction,
  isBankingOrFinancialOrigin,
} from "./operateRules.ts";
import { isPrivateIpv4 } from "./permissions.ts";
import {
  CANONICAL_SENSITIVE_WINDOW_TITLE_RE,
  isBankingWindowTitle,
  isPrivateWindowTitle,
} from "./privacyDefaults.ts";
import type { ToolSequenceGuard } from "./riskRules.ts";
import { sameOriginRedirectsOnly } from "./sameOriginFetch.ts";
import {
  isBrowserOriginAllowed,
  type BrowserDomState,
  type BrowserOutsideTextEvent,
  type BrowserStepUpRequest,
  type InteractiveBrowserAction,
  type NativeBrowserDomClient,
  type TaggedBrowserDomState,
} from "./semanticBridge.ts";

/**
 * O-6 Practical Cross-OS Non-Interference — "Background Hands First".
 *
 * Lightweight background browser tab / user-owned loopback CDP worker (ZERO bundled Playwright!)
 * that executes read-only or explicitly opted-in interactive browser actions inside a background
 * tab without stealing user window focus or touching the OS mouse cursor.
 *
 * Security & Non-Interference Invariants:
 * 1. ZERO Playwright dependency — uses either the existing `NativeBrowserDomClient` extension
 *    background tab channel OR a user-owned strictly loopback CDP endpoint (`127.0.0.1` / `localhost` / `::1`).
 * 2. Strictly forbids focus-stealing CDP methods (`Page.bringToFront`, `Target.activateTarget`)
 *    and creates targets with `background: true`.
 * 3. Default-OFF interactive writes (`interactiveBrowserActionsEnabled === false` by default, `O-1b`).
 * 4. Hard-enforces loopback-only CDP discovery + WebSocket URL validation, SSRF target URL &
 *    DNS resolution blocking (RFC1918, loopback, link-local / cloud metadata `169.254.169.254`,
 *    IPv4-mapped IPv6, ULA, CGNAT, non-http(s) schemes), incognito/private tab refusal,
 *    banking/financial & password/sign-in hard blocks (`operateRules`), `ExclusionPolicy`,
 *    `AntiCheatBoundaryGuard` virtual-HID/protected-game locks, and `ToolSequenceGuard`
 *    `exfil_egress` classification.
 * 5. Tags ALL returned DOM content with `outsideText: true`, `outsideTextTainted: true`,
 *    `provenanceClass: "outside_tainted"` and fires `onOutsideText`.
 */

export type BackgroundBrowserBackendMode = "extension-background-tab" | "user-cdp";
export type BackgroundBrowserActionKind = "read" | InteractiveBrowserAction;

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "::1"]);

/** CDP methods that would steal OS/browser focus or disrupt the user's active window. */
export const FORBIDDEN_FOCUS_STEALING_CDP_METHODS: ReadonlySet<string> = new Set([
  "Page.bringToFront",
  "Target.activateTarget",
  "Browser.setWindowBounds",
]);

const CLOUD_METADATA_HOSTNAMES: ReadonlySet<string> = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata.internal",
  "instance-data",
  "instance-data.ec2.internal",
]);

function normalizeHost(rawHost: string): string {
  return rawHost.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/(?<!\.)\.+$/, "");
}

function isLoopbackHost(host: string): boolean {
  const norm = normalizeHost(host);
  if (LOOPBACK_HOSTS.has(norm)) return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(norm)) return true;
  if (norm === "::ffff:127.0.0.1" || norm === "0:0:0:0:0:0:0:1") return true;
  return false;
}

/** True when an IPv4 or IPv6 literal is loopback, RFC1918 private, link-local/metadata, CGNAT, or ULA. */
export function isSsrfRestrictedIp(rawIp: string): boolean {
  const ip = normalizeHost(rawIp);
  if (!ip) return true;
  const family = isIP(ip);
  if (family === 4) {
    if (ip === "0.0.0.0" || ip.startsWith("0.") || ip.startsWith("127.")) return true;
    if (isPrivateIpv4(ip)) return true;
    const parts = ip.split(".").map(Number);
    const a = parts[0] ?? 0;
    const b = parts[1] ?? 0;
    // Link-local & AWS/GCP/Azure metadata (169.254.0.0/16)
    if (a === 169 && b === 254) return true;
    // CGNAT (100.64.0.0/10)
    if (a === 100 && b >= 64 && b <= 127) return true;
    // Multicast / reserved (224.0.0.0/4+)
    if (a >= 224) return true;
    return false;
  }
  if (family === 6) {
    if (ip === "::" || ip === "::1" || ip === "0:0:0:0:0:0:0:1" || ip === "0:0:0:0:0:0:0:0") {
      return true;
    }
    // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1, ::ffff:169.254.169.254, ::ffff:7f00:1)
    const v4Mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
    if (v4Mapped?.[1]) {
      return isSsrfRestrictedIp(v4Mapped[1]);
    }
    const v4MappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
    if (v4MappedHex?.[1] && v4MappedHex[2]) {
      const hi = Number.parseInt(v4MappedHex[1], 16);
      const lo = Number.parseInt(v4MappedHex[2], 16);
      const dotted = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isSsrfRestrictedIp(dotted);
    }
    // Unique local (fc00::/7), link-local (fe80::/10), multicast (ff00::/8)
    if (/^(?:fc|fd|fe[89ab]|ff)/i.test(ip)) return true;
    return false;
  }
  return false;
}

/**
 * Validates that a user-owned Chrome DevTools Protocol (CDP) HTTP or WebSocket endpoint is
 * strictly loopback-only (`127.0.0.1`, `localhost`, or `[::1]`) with zero embedded credentials.
 */
export function validateLoopbackCdpUrl(
  rawUrl: string,
  expectedSchemes: readonly ("http:" | "ws:")[] = ["http:", "ws:"],
): { ok: true; url: URL } | { ok: false; reason: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: false, reason: "CDP endpoint URL is empty." };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: `Malformed CDP endpoint URL "${trimmed.slice(0, 120)}".` };
  }
  if (!expectedSchemes.includes(parsed.protocol as "http:" | "ws:")) {
    return {
      ok: false,
      reason: `Refused CDP URL scheme "${parsed.protocol}"; expected ${expectedSchemes.join(" or ")} on loopback.`,
    };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "Refused CDP URL containing embedded credentials." };
  }
  if (!isLoopbackHost(parsed.hostname)) {
    return {
      ok: false,
      reason: `Refused non-loopback CDP host "${parsed.hostname}"; CDP control is strictly loopback-only.`,
    };
  }
  return { ok: true, url: parsed };
}

export interface ValidateBrowserTargetUrlOptions {
  allowlist: readonly string[];
  exclusionPolicy?: ExclusionPolicy;
  /** Default `false`: blocks loopback/private/metadata SSRF targets even if in allowlist. */
  allowLoopbackTargets?: boolean;
  /** Optional DNS resolver override for deterministic offline SSRF DNS-rebinding checks. */
  resolveHost?: (hostname: string) => Promise<readonly string[]>;
  /** Skip live DNS lookup (default `false` when `resolveHost` is provided, `true` when omitted so offline tests never hit network DNS). */
  skipDnsCheck?: boolean;
}

/**
 * Validates a browser target URL against scheme, credentials, SSRF (private/loopback/metadata
 * IPs + DNS resolution), banking/financial origins, `ExclusionPolicy`, and exact allowlist.
 */
export async function validateBackgroundBrowserUrl(
  rawUrl: string,
  options: ValidateBrowserTargetUrlOptions,
): Promise<{ ok: true; url: URL } | { ok: false; reason: string }> {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: false, reason: "Browser target URL is empty." };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: `Malformed browser URL "${trimmed.slice(0, 120)}".` };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return {
      ok: false,
      reason: `Refused non-http(s) URL scheme "${parsed.protocol}".`,
    };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "Refused browser URL with embedded credentials." };
  }

  const host = normalizeHost(parsed.hostname);
  if (!host) return { ok: false, reason: "Browser URL has no hostname." };

  if (options.exclusionPolicy?.isExcluded({ url: trimmed })) {
    return { ok: false, reason: `Background browser refused excluded URL: ${trimmed}` };
  }
  if (isBankingOrFinancialOrigin(trimmed)) {
    return { ok: false, reason: `Background browser refused banking/financial origin: ${parsed.origin}` };
  }

  // SSRF defense: block cloud metadata, loopback (unless explicitly opted in), private LAN, ULA, CGNAT
  if (CLOUD_METADATA_HOSTNAMES.has(host) || host.endsWith(".internal") || host.endsWith(".local")) {
    return {
      ok: false,
      reason: `SSRF guard refused internal/metadata hostname "${host}".`,
    };
  }
  if (host === "localhost" || host.endsWith(".localhost")) {
    if (!options.allowLoopbackTargets) {
      return { ok: false, reason: `SSRF guard refused loopback hostname "${host}".` };
    }
  } else if (isIP(host) !== 0) {
    if (isSsrfRestrictedIp(host)) {
      if (!(options.allowLoopbackTargets && isLoopbackHost(host))) {
        return {
          ok: false,
          reason: `SSRF guard refused private/loopback/metadata IP "${host}".`,
        };
      }
    }
  } else if (options.resolveHost || options.skipDnsCheck === false) {
    const resolver =
      options.resolveHost ??
      (async (hostname: string) => {
        const records = await lookup(hostname, { all: true, verbatim: true });
        return records.map((r) => r.address);
      });
    let addresses: readonly string[];
    try {
      addresses = await resolver(host);
    } catch {
      return { ok: false, reason: `SSRF guard could not resolve hostname "${host}".` };
    }
    if (addresses.length === 0) {
      return { ok: false, reason: `SSRF guard found no DNS records for "${host}".` };
    }
    for (const addr of addresses) {
      if (isSsrfRestrictedIp(addr)) {
        if (!(options.allowLoopbackTargets && isLoopbackHost(addr))) {
          return {
            ok: false,
            reason: `SSRF guard blocked DNS resolution of "${host}" to restricted IP "${addr}".`,
          };
        }
      }
    }
  }

  if (!isBrowserOriginAllowed(trimmed, options.allowlist)) {
    return {
      ok: false,
      reason: `Background browser refused unlisted or restricted origin: ${parsed.origin}`,
    };
  }
  return { ok: true, url: parsed };
}

export interface CdpTargetDescriptor {
  id: string;
  type: string;
  url: string;
  title?: string;
  webSocketDebuggerUrl?: string;
  /** True if target runs in an incognito/private browser context. */
  incognito?: boolean;
  browserContextId?: string;
}

export interface CdpSessionConnection {
  send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

export type CdpSessionFactory = (wsUrl: string, signal?: AbortSignal) => Promise<CdpSessionConnection>;

export interface BackgroundBrowserHandsOptions {
  /** Exact allowed origins for background browser inspection/actions. */
  allowlist: () => readonly string[];
  /** Separate explicit default-OFF opt-in for interactive writes (`click`/`fill`/`navigate`, `O-1b`). */
  interactiveBrowserActionsEnabled?: boolean | (() => boolean);
  /** Preferred backend: extension background tab via `NativeBrowserDomClient` (zero CDP required). */
  browserDom?: NativeBrowserDomClient;
  /** Optional user-owned loopback CDP base URL (e.g. `http://127.0.0.1:9222`), strictly loopback-only. */
  cdpEndpointUrl?: string;
  /** Unified ExclusionPolicy applied before and after every background action. */
  exclusionPolicy?: ExclusionPolicy;
  /** Anti-Cheat Safe Game Mode boundary guard (blocks actions while locked or targeting protected games). */
  antiCheatGuard?: AntiCheatBoundaryGuard;
  /** OWASP MCP10 ToolSequenceGuard classifying interactive writes/navigations as `exfil_egress`. */
  sequenceGuard?: ToolSequenceGuard;
  sequenceSession?: string;
  /** Step-up confirmation hook when MCP10 flags a toxic read -> egress pair. */
  confirmStepUp?: (req: BrowserStepUpRequest) => Promise<boolean> | boolean;
  /** Provenance latch invoked whenever DOM text/context is returned. */
  onOutsideText?: (event: BrowserOutsideTextEvent) => void;
  /** Optional foreground/target app name for synchronous `AntiCheatBoundaryGuard` checks. */
  activeGameOrApp?: () => string | null;
  /** Default `false`: keeps loopback targets blocked by SSRF guard unless explicitly opted in. */
  allowLoopbackTargets?: boolean;
  /** Optional DNS resolver override for offline SSRF DNS-rebinding tests. */
  resolveHost?: (hostname: string) => Promise<readonly string[]>;
  userAddress?: string;
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Pluggable CDP WebSocket session factory (defaults to Node 24 native `WebSocket`). */
  cdpSessionFactory?: CdpSessionFactory;
}

export interface BackgroundBrowserRequest {
  action: BackgroundBrowserActionKind;
  url: string;
  targetUrl?: string;
  title?: string;
  incognito?: boolean;
  selector?: string;
  text?: string;
  inputType?: string;
  inputName?: string;
  inputId?: string;
  autocomplete?: string;
  ariaLabel?: string;
  placeholder?: string;
  readOutsideText?: boolean;
  sensitive?: boolean;
  confirmStepUp?: (req: BrowserStepUpRequest) => Promise<boolean> | boolean;
  signal?: AbortSignal;
}

export interface BackgroundBrowserActionResult {
  ok: boolean;
  backend: BackgroundBrowserBackendMode;
  action: BackgroundBrowserActionKind;
  url: string;
  /** Guaranteed non-interference: background tab execution never steals focus or moves OS pointer. */
  readonly backgroundTab: true;
  readonly stealsFocus: false;
  readonly usesVirtualHid: false;
  /** Explicit MCP10 role (`exfil_egress` for writes/navigation, `neutral` for read-only). */
  sequenceGuardRole: "exfil_egress" | "neutral";
  /** Always true: returned DOM content is attacker-controlled untrusted outside text. */
  readonly outsideText: true;
  readonly outsideTextTainted: true;
  readonly provenanceClass: "outside_tainted";
  page: TaggedBrowserDomState | null;
  targetId?: string;
  detail?: string;
}

function tagDomState(page: BrowserDomState): TaggedBrowserDomState {
  return {
    ...page,
    outsideText: true,
    outsideTextTainted: true,
    provenanceClass: "outside_tainted",
  };
}

/** Creates a lightweight native Node 24 WebSocket CDP session (zero Playwright). */
async function createNativeWebSocketCdpSession(
  wsUrl: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<CdpSessionConnection> {
  const checked = validateLoopbackCdpUrl(wsUrl, ["ws:"]);
  if (!checked.ok) {
    throw new Error(checked.reason);
  }
  const WsCtor = globalThis.WebSocket;
  if (typeof WsCtor !== "function") {
    throw new Error("Node WebSocket runtime is unavailable for user-CDP session.");
  }

  return new Promise<CdpSessionConnection>((resolve, reject) => {
    const ws = new WsCtor(checked.url.toString());
    let nextId = 0;
    const pending = new Map<
      number,
      {
        resolve: (value: Record<string, unknown>) => void;
        reject: (err: Error) => void;
        timer: NodeJS.Timeout;
      }
    >();
    let opened = false;

    const failAll = (err: Error): void => {
      for (const [, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      pending.clear();
    };

    const onAbort = (): void => {
      const err = new Error("Background CDP session aborted.");
      failAll(err);
      try {
        ws.close();
      } catch {
        // ignore
      }
      if (!opened) reject(err);
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const connectTimer = setTimeout(() => {
      if (opened) return;
      try {
        ws.close();
      } catch {
        // ignore
      }
      reject(new Error("Timed out connecting to loopback CDP WebSocket."));
    }, timeoutMs);
    connectTimer.unref?.();

    ws.addEventListener("open", () => {
      opened = true;
      clearTimeout(connectTimer);
      resolve({
        send: (method: string, params?: Record<string, unknown>) => {
          if (FORBIDDEN_FOCUS_STEALING_CDP_METHODS.has(method)) {
            return Promise.reject(
              new Error(`Background Hands refused focus-stealing CDP method "${method}".`),
            );
          }
          const id = ++nextId;
          return new Promise<Record<string, unknown>>((res, rej) => {
            const timer = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`CDP method "${method}" timed out after ${timeoutMs}ms.`));
            }, timeoutMs);
            timer.unref?.();
            pending.set(id, { resolve: res, reject: rej, timer });
            ws.send(JSON.stringify({ id, method, params: params ?? {} }));
          });
        },
        close: async () => {
          signal?.removeEventListener("abort", onAbort);
          failAll(new Error("Background CDP session closed."));
          try {
            ws.close();
          } catch {
            // ignore
          }
        },
      });
    });

    ws.addEventListener("message", (event) => {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(String(event.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      const id = typeof parsed["id"] === "number" ? parsed["id"] : -1;
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      clearTimeout(entry.timer);
      const errObj = parsed["error"] as { message?: unknown } | undefined;
      if (errObj) {
        entry.reject(new Error(String(errObj.message ?? "CDP command failed.")));
      } else {
        entry.resolve((parsed["result"] as Record<string, unknown> | undefined) ?? {});
      }
    });

    ws.addEventListener("error", () => {
      clearTimeout(connectTimer);
      const err = new Error("Loopback CDP WebSocket transport error.");
      failAll(err);
      if (!opened) reject(err);
    });

    ws.addEventListener("close", () => {
      clearTimeout(connectTimer);
      signal?.removeEventListener("abort", onAbort);
      failAll(new Error("Loopback CDP WebSocket closed."));
    });
  });
}

function buildCdpDomActionScript(request: BackgroundBrowserRequest): string {
  const safeSel = JSON.stringify(request.selector ?? "");
  const safeText = JSON.stringify(request.text ?? "");
  if (request.action === "read") {
    return `(() => ({
      url: String(location.href || ""),
      title: String(document.title || ""),
      articleText: String((document.body && document.body.innerText) || "").slice(0, 12000),
      selection: String((window.getSelection && window.getSelection().toString()) || "").slice(0, 2000),
      incognito: false
    }))()`;
  }
  if (request.action === "click") {
    return `(() => {
      const el = document.querySelector(${safeSel});
      if (!el) return { ok: false, error: "Element not found for selector." };
      const tag = String(el.tagName || "").toLowerCase();
      const type = String(el.getAttribute && el.getAttribute("type") || "").toLowerCase();
      const ac = String(el.getAttribute && el.getAttribute("autocomplete") || "").toLowerCase();
      if (type === "password" || /password|one-time-code|cc-/.test(ac)) {
        return { ok: false, error: "Refused clicking password or sensitive credential input." };
      }
      if (typeof el.click === "function") el.click();
      return {
        ok: true,
        tag,
        page: {
          url: String(location.href || ""),
          title: String(document.title || ""),
          articleText: String((document.body && document.body.innerText) || "").slice(0, 12000),
          incognito: false
        }
      };
    })()`;
  }
  if (request.action === "fill") {
    return `(() => {
      const el = document.querySelector(${safeSel});
      if (!el) return { ok: false, error: "Input element not found for selector." };
      const type = String(el.getAttribute && el.getAttribute("type") || "").toLowerCase();
      const name = String(el.getAttribute && el.getAttribute("name") || "").toLowerCase();
      const ac = String(el.getAttribute && el.getAttribute("autocomplete") || "").toLowerCase();
      if (type === "password" || /password|passwd|otp|2fa|cvv|cc-/.test(name + " " + ac)) {
        return { ok: false, error: "Refused filling password or credential input." };
      }
      if ("value" in el) {
        el.value = ${safeText};
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      }
      return {
        ok: true,
        page: {
          url: String(location.href || ""),
          title: String(document.title || ""),
          articleText: String((document.body && document.body.innerText) || "").slice(0, 12000),
          incognito: false
        }
      };
    })()`;
  }
  return `(() => ({
    ok: true,
    page: {
      url: String(location.href || ""),
      title: String(document.title || ""),
      articleText: String((document.body && document.body.innerText) || "").slice(0, 12000),
      incognito: false
    }
  }))()`;
}

export class BackgroundBrowserHands {
  private readonly isInteractiveEnabled: () => boolean;
  private readonly allowlist: () => readonly string[];
  private readonly browserDom: NativeBrowserDomClient | null;
  private readonly cdpBaseUrl: URL | null;
  private readonly exclusionPolicy: ExclusionPolicy | undefined;
  private readonly antiCheatGuard: AntiCheatBoundaryGuard | undefined;
  private readonly sequenceGuard: ToolSequenceGuard | undefined;
  private readonly sequenceSession: string | undefined;
  private readonly confirmStepUp:
    | ((req: BrowserStepUpRequest) => Promise<boolean> | boolean)
    | undefined;
  private readonly onOutsideText: ((event: BrowserOutsideTextEvent) => void) | undefined;
  private readonly activeGameOrApp: (() => string | null) | undefined;
  private readonly allowLoopbackTargets: boolean;
  private readonly resolveHost: ((hostname: string) => Promise<readonly string[]>) | undefined;
  private readonly userAddress: string | undefined;
  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly cdpSessionFactory: CdpSessionFactory;
  private readonly managedBackgroundTargetIds = new Set<string>();

  constructor(options: BackgroundBrowserHandsOptions) {
    this.allowlist = options.allowlist;
    const rawInteractive = options.interactiveBrowserActionsEnabled;
    this.isInteractiveEnabled =
      typeof rawInteractive === "function"
        ? () => rawInteractive() === true
        : () => rawInteractive === true;
    this.browserDom = options.browserDom ?? null;
    if (options.cdpEndpointUrl) {
      const checked = validateLoopbackCdpUrl(options.cdpEndpointUrl, ["http:"]);
      if (!checked.ok) {
        throw new Error(checked.reason);
      }
      this.cdpBaseUrl = checked.url;
    } else {
      this.cdpBaseUrl = null;
    }
    this.exclusionPolicy = options.exclusionPolicy;
    this.antiCheatGuard = options.antiCheatGuard;
    this.sequenceGuard = options.sequenceGuard;
    this.sequenceSession = options.sequenceSession;
    this.confirmStepUp = options.confirmStepUp;
    this.onOutsideText = options.onOutsideText;
    this.activeGameOrApp = options.activeGameOrApp;
    this.allowLoopbackTargets = options.allowLoopbackTargets === true;
    this.resolveHost = options.resolveHost;
    this.userAddress = options.userAddress;
    this.requestTimeoutMs = Math.max(1_000, options.requestTimeoutMs ?? 8_000);
    this.fetchImpl = sameOriginRedirectsOnly(options.fetchImpl ?? fetch);
    this.cdpSessionFactory =
      options.cdpSessionFactory ??
      ((wsUrl, signal) => createNativeWebSocketCdpSession(wsUrl, this.requestTimeoutMs, signal));
  }

  /** Dynamic O-1b opt-in status (`false` by default). */
  get interactiveBrowserActionsEnabled(): boolean {
    return this.isInteractiveEnabled();
  }

  /** Selects the active non-interfering backend: extension background tab first, else user loopback CDP. */
  preferredBackend(): BackgroundBrowserBackendMode | null {
    if (this.browserDom) return "extension-background-tab";
    if (this.cdpBaseUrl) return "user-cdp";
    return null;
  }

  private assertNotAntiCheatLocked(action: BackgroundBrowserActionKind): void {
    const activeTarget = this.activeGameOrApp?.();
    assertAntiCheatBoundary(`background_browser:${action}`, {
      guard: this.antiCheatGuard ?? null,
      targets: activeTarget ? [activeTarget] : [],
    });
  }

  private async validatePreconditions(request: BackgroundBrowserRequest): Promise<{
    currentUrl: string;
    destinationUrl: string;
  }> {
    // 1. Anti-Cheat Safe Game Mode boundary lock (hard fail-closed while protected/fullscreen game runs)
    this.assertNotAntiCheatLocked(request.action);

    // 2. Separate explicit default-OFF opt-in for interactive writes (`O-1b`)
    if (request.action !== "read" && !this.interactiveBrowserActionsEnabled) {
      throw new Error(
        `Background browser interactive action "${request.action}" is disabled by default (O-1b opt-in required: interactiveBrowserActionsEnabled must be true).`,
      );
    }

    // 3. Incognito / private title / banking / sign-in checks on both read and interactive actions
    if (request.incognito === true) {
      throw new Error("Background browser refused incognito / private browsing tab.");
    }
    const title = (request.title ?? "").trim();
    if (title) {
      if (this.exclusionPolicy?.isExcluded({ title, url: request.url })) {
        throw new Error("Background browser refused excluded tab title or URL.");
      }
      if (
        isPrivateWindowTitle(title) ||
        isBankingWindowTitle(title) ||
        CANONICAL_SENSITIVE_WINDOW_TITLE_RE.test(title)
      ) {
        throw new Error("Background browser refused private, banking, or sign-in tab.");
      }
    }

    const currentUrl = request.url.trim();
    const destinationUrl =
      request.action === "navigate" ? (request.targetUrl?.trim() || currentUrl) : currentUrl;

    // 4. SSRF + ExclusionPolicy + Banking + Exact Allowlist checks on source and destination URLs
    const urlCheckOpts: ValidateBrowserTargetUrlOptions = {
      allowlist: this.allowlist(),
      ...(this.exclusionPolicy ? { exclusionPolicy: this.exclusionPolicy } : {}),
      allowLoopbackTargets: this.allowLoopbackTargets,
      ...(this.resolveHost ? { resolveHost: this.resolveHost } : { skipDnsCheck: true }),
    };
    const srcCheck = await validateBackgroundBrowserUrl(currentUrl, urlCheckOpts);
    if (!srcCheck.ok) {
      throw new Error(srcCheck.reason);
    }
    if (destinationUrl !== currentUrl) {
      const dstCheck = await validateBackgroundBrowserUrl(destinationUrl, urlCheckOpts);
      if (!dstCheck.ok) {
        throw new Error(dstCheck.reason);
      }
    }

    // 5. Full operateRules interactive browser write hard-blocks (password/sign-in/banking/MAX_TYPED_CHARS)
    if (request.action !== "read") {
      const refusal = forbiddenBrowserAction(
        {
          action: request.action,
          url: currentUrl,
          ...(request.action === "navigate" ? { targetUrl: destinationUrl } : {}),
          ...(request.title !== undefined ? { title: request.title } : {}),
          ...(request.incognito !== undefined ? { incognito: request.incognito } : {}),
          ...(request.selector !== undefined ? { selector: request.selector } : {}),
          ...(request.inputType !== undefined ? { inputType: request.inputType } : {}),
          ...(request.inputName !== undefined ? { inputName: request.inputName } : {}),
          ...(request.inputId !== undefined ? { inputId: request.inputId } : {}),
          ...(request.autocomplete !== undefined ? { autocomplete: request.autocomplete } : {}),
          ...(request.ariaLabel !== undefined ? { ariaLabel: request.ariaLabel } : {}),
          ...(request.placeholder !== undefined ? { placeholder: request.placeholder } : {}),
          ...(request.text !== undefined ? { text: request.text } : {}),
          ...(request.readOutsideText !== undefined ? { readOutsideText: request.readOutsideText } : {}),
        },
        this.userAddress,
      );
      if (refusal) {
        throw new Error(refusal);
      }
      if ((request.action === "click" || request.action === "fill") && !request.selector?.trim()) {
        throw new Error(`Background browser "${request.action}" requires a non-empty selector.`);
      }
    }

    return { currentUrl, destinationUrl };
  }

  private async enforceSequenceGuardForCdpWrite(
    action: InteractiveBrowserAction,
    destinationUrl: string,
    request: BackgroundBrowserRequest,
  ): Promise<void> {
    if (!this.sequenceGuard) return;
    const origin = new URL(destinationUrl).origin;
    const classified = {
      role: "exfil_egress" as const,
      sensitive: action === "fill" || request.sensitive === true,
      target: destinationUrl,
      what: `background browser ${action} on ${origin}`,
    };
    const toolName = `background_browser:${action}`;
    const input = {
      action,
      url: destinationUrl,
      ...(request.selector ? { selector: request.selector } : {}),
    };
    const evalRes = this.sequenceGuard.evaluate(toolName, input, {
      classified,
      ...(this.sequenceSession !== undefined ? { session: this.sequenceSession } : {}),
    });
    if (evalRes.blocked) {
      throw new Error(
        evalRes.reason ?? `Blocked background browser ${action} on ${origin} [MCP10].`,
      );
    }
    if (evalRes.stepUpRequired) {
      const confirmFn = request.confirmStepUp ?? this.confirmStepUp;
      const confirmed = confirmFn
        ? await confirmFn({
            action,
            url: destinationUrl,
            reason:
              evalRes.reason ??
              `Step-up confirmation required before background browser ${action} on ${origin} [MCP10].`,
            severity: evalRes.severity,
            ...(evalRes.pair ? { pair: evalRes.pair } : {}),
          })
        : false;
      if (!confirmed) {
        throw new Error(
          evalRes.reason ?? `Step-up confirmation required before background browser ${action} [MCP10].`,
        );
      }
    }
    this.sequenceGuard.record(toolName, input, {
      classified,
      ...(this.sequenceSession !== undefined ? { session: this.sequenceSession } : {}),
    });
  }

  private async validateReturnedPage(
    page: BrowserDomState | null,
    expectedUrl: string,
    action: BackgroundBrowserActionKind,
  ): Promise<TaggedBrowserDomState | null> {
    if (!page) return null;
    if (page.incognito === true) {
      throw new Error("Background browser refused incognito / private browsing tab response.");
    }
    const returnedUrl = (page.url || expectedUrl).trim();
    const urlCheck = await validateBackgroundBrowserUrl(returnedUrl, {
      allowlist: this.allowlist(),
      ...(this.exclusionPolicy ? { exclusionPolicy: this.exclusionPolicy } : {}),
      allowLoopbackTargets: this.allowLoopbackTargets,
      ...(this.resolveHost ? { resolveHost: this.resolveHost } : { skipDnsCheck: true }),
    });
    if (!urlCheck.ok) {
      throw new Error(`Background browser post-action redirect blocked: ${urlCheck.reason}`);
    }
    if (this.exclusionPolicy?.isExcluded({ url: returnedUrl, title: page.title })) {
      throw new Error("Background browser landed on an excluded page title or URL.");
    }
    if (
      isPrivateWindowTitle(page.title) ||
      isBankingWindowTitle(page.title) ||
      CANONICAL_SENSITIVE_WINDOW_TITLE_RE.test(page.title)
    ) {
      throw new Error("Background browser landed on a private, banking, or sign-in page.");
    }
    if (action !== "read") {
      const postRefusal = forbiddenBrowserAction(
        { action, url: returnedUrl, title: page.title, incognito: page.incognito },
        this.userAddress,
      );
      if (postRefusal) throw new Error(postRefusal);
    }
    return tagDomState(page);
  }

  private async executeViaExtension(
    request: BackgroundBrowserRequest,
    currentUrl: string,
    destinationUrl: string,
  ): Promise<BackgroundBrowserActionResult> {
    const client = this.browserDom;
    if (!client) {
      throw new Error("Extension background-tab client is not attached.");
    }
    if (request.action === "read") {
      const rawPage = await client.readPage(currentUrl);
      const tagged = await this.validateReturnedPage(rawPage, currentUrl, "read");
      this.onOutsideText?.({
        url: tagged?.url || currentUrl,
        title: tagged?.title ?? request.title ?? "",
        action: "read-page",
      });
      return {
        ok: true,
        backend: "extension-background-tab",
        action: "read",
        url: tagged?.url || currentUrl,
        backgroundTab: true,
        stealsFocus: false,
        usesVirtualHid: false,
        sequenceGuardRole: "neutral",
        outsideText: true,
        outsideTextTainted: true,
        provenanceClass: "outside_tainted",
        page: tagged,
      };
    }

    const baseOpts = {
      url: currentUrl,
      backgroundTab: true,
      ...(request.title !== undefined ? { title: request.title } : {}),
      ...(request.incognito !== undefined ? { incognito: request.incognito } : {}),
      ...(request.readOutsideText !== undefined ? { readOutsideText: request.readOutsideText } : {}),
      ...(request.sensitive !== undefined ? { sensitive: request.sensitive } : {}),
      ...(this.sequenceGuard ? { sequenceGuard: this.sequenceGuard } : {}),
      ...(this.sequenceSession !== undefined ? { sequenceSession: this.sequenceSession } : {}),
      ...(request.confirmStepUp ?? this.confirmStepUp
        ? { confirmStepUp: request.confirmStepUp ?? this.confirmStepUp }
        : {}),
    };

    const res =
      request.action === "click"
        ? await client.click({
            ...baseOpts,
            selector: request.selector ?? "",
            ...(request.inputType !== undefined ? { inputType: request.inputType } : {}),
            ...(request.inputName !== undefined ? { inputName: request.inputName } : {}),
            ...(request.inputId !== undefined ? { inputId: request.inputId } : {}),
            ...(request.autocomplete !== undefined ? { autocomplete: request.autocomplete } : {}),
            ...(request.ariaLabel !== undefined ? { ariaLabel: request.ariaLabel } : {}),
            ...(request.placeholder !== undefined ? { placeholder: request.placeholder } : {}),
          })
        : request.action === "fill"
          ? await client.fill({
              ...baseOpts,
              selector: request.selector ?? "",
              text: request.text ?? "",
              ...(request.inputType !== undefined ? { inputType: request.inputType } : {}),
              ...(request.inputName !== undefined ? { inputName: request.inputName } : {}),
              ...(request.inputId !== undefined ? { inputId: request.inputId } : {}),
              ...(request.autocomplete !== undefined ? { autocomplete: request.autocomplete } : {}),
              ...(request.ariaLabel !== undefined ? { ariaLabel: request.ariaLabel } : {}),
              ...(request.placeholder !== undefined ? { placeholder: request.placeholder } : {}),
            })
          : await client.navigate({
              ...baseOpts,
              targetUrl: destinationUrl,
            });

    const validatedPage = await this.validateReturnedPage(res.page, destinationUrl, request.action);
    this.onOutsideText?.({
      url: validatedPage?.url || res.url,
      title: validatedPage?.title ?? request.title ?? "",
      action: request.action,
    });
    return {
      ok: res.ok,
      backend: "extension-background-tab",
      action: request.action,
      url: validatedPage?.url || res.url,
      backgroundTab: true,
      stealsFocus: false,
      usesVirtualHid: false,
      sequenceGuardRole: "exfil_egress",
      outsideText: true,
      outsideTextTainted: true,
      provenanceClass: "outside_tainted",
      page: validatedPage,
      ...(res.detail ? { detail: res.detail } : {}),
    };
  }

  private async fetchCdpJson<T>(path: string, signal?: AbortSignal): Promise<T> {
    if (!this.cdpBaseUrl) {
      throw new Error("No user-owned loopback CDP endpoint configured.");
    }
    const url = new URL(path, this.cdpBaseUrl);
    const checked = validateLoopbackCdpUrl(url.toString(), ["http:"]);
    if (!checked.ok) {
      throw new Error(checked.reason);
    }
    const timeoutSignal = AbortSignal.timeout(this.requestTimeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const res = await this.fetchImpl(checked.url.toString(), {
      method: "GET",
      signal: combined,
    });
    if (!res.ok) {
      throw new Error(`Loopback CDP HTTP ${res.status} on ${path}.`);
    }
    return (await res.json()) as T;
  }

  private async executeViaUserCdp(
    request: BackgroundBrowserRequest,
    currentUrl: string,
    destinationUrl: string,
  ): Promise<BackgroundBrowserActionResult> {
    if (!this.cdpBaseUrl) {
      throw new Error("No user-owned loopback CDP endpoint configured.");
    }
    if (request.action !== "read") {
      await this.enforceSequenceGuardForCdpWrite(request.action, destinationUrl, request);
    }

    const targets = await this.fetchCdpJson<CdpTargetDescriptor[]>("/json/list", request.signal);
    const pageTargets = Array.isArray(targets)
      ? targets.filter((t) => t && t.type === "page")
      : [];

    // Find an existing non-incognito tab matching currentUrl origin, or create a non-active background target.
    const wantedOrigin = new URL(currentUrl).origin;
    let target = pageTargets.find((t) => {
      if (t.incognito === true) return false;
      if (t.title && isPrivateWindowTitle(t.title)) return false;
      try {
        return new URL(t.url).origin === wantedOrigin;
      } catch {
        return false;
      }
    });

    if (!target) {
      // Refuse if the only matching target is incognito.
      const incognitoMatch = pageTargets.find((t) => {
        if (t.incognito !== true && !(t.title && isPrivateWindowTitle(t.title))) return false;
        try {
          return new URL(t.url).origin === wantedOrigin;
        } catch {
          return false;
        }
      });
      if (incognitoMatch) {
        throw new Error("Background browser refused incognito / private CDP tab.");
      }

      // Create a background target via loopback CDP browser websocket or /json/new without activating it.
      const version = await this.fetchCdpJson<{ webSocketDebuggerUrl?: string }>(
        "/json/version",
        request.signal,
      ).catch(() => null);
      if (version?.webSocketDebuggerUrl) {
        const wsCheck = validateLoopbackCdpUrl(version.webSocketDebuggerUrl, ["ws:"]);
        if (!wsCheck.ok) {
          throw new Error(`CDP browser WebSocket rejected: ${wsCheck.reason}`);
        }
        const browserSession = await this.cdpSessionFactory(wsCheck.url.toString(), request.signal);
        try {
          // `background: true` guarantees the new tab NEVER steals OS window focus or cursor.
          const created = await browserSession.send("Target.createTarget", {
            url: destinationUrl,
            background: true,
          });
          const createdId = typeof created["targetId"] === "string" ? created["targetId"] : "";
          if (createdId) {
            this.managedBackgroundTargetIds.add(createdId);
            const refreshed = await this.fetchCdpJson<CdpTargetDescriptor[]>(
              "/json/list",
              request.signal,
            );
            target = refreshed.find((t) => t.id === createdId);
          }
        } finally {
          await browserSession.close();
        }
      }
    }

    if (!target) {
      throw new Error("Background CDP worker could not attach to a non-private background tab.");
    }
    if (target.incognito === true || (target.title && isPrivateWindowTitle(target.title))) {
      throw new Error("Background browser refused incognito / private CDP tab.");
    }
    if (!target.webSocketDebuggerUrl) {
      throw new Error("Loopback CDP target did not expose a webSocketDebuggerUrl.");
    }
    const targetWsCheck = validateLoopbackCdpUrl(target.webSocketDebuggerUrl, ["ws:"]);
    if (!targetWsCheck.ok) {
      throw new Error(`CDP target WebSocket rejected: ${targetWsCheck.reason}`);
    }

    const rawSession = await this.cdpSessionFactory(targetWsCheck.url.toString(), request.signal);
    // Hard-wrap session so focus-stealing methods can NEVER be sent even indirectly.
    const session: CdpSessionConnection = {
      send: (method, params) => {
        if (FORBIDDEN_FOCUS_STEALING_CDP_METHODS.has(method)) {
          return Promise.reject(
            new Error(`Background Hands refused focus-stealing CDP method "${method}".`),
          );
        }
        return rawSession.send(method, params);
      },
      close: () => rawSession.close(),
    };

    try {
      if (request.action === "navigate" && target.url !== destinationUrl) {
        await session.send("Page.navigate", { url: destinationUrl });
      }
      const evalRes = await session.send("Runtime.evaluate", {
        expression: buildCdpDomActionScript(request),
        returnByValue: true,
        awaitPromise: false,
      });
      const resultObj = evalRes["result"] as { value?: unknown } | undefined;
      const value = (resultObj?.value ?? {}) as Record<string, unknown>;
      if (request.action !== "read" && value["ok"] === false) {
        throw new Error(String(value["error"] ?? `Background CDP ${request.action} failed.`));
      }
      const rawPage =
        request.action === "read"
          ? (value as unknown as BrowserDomState)
          : ((value["page"] as BrowserDomState | undefined) ?? null);
      const validatedPage = await this.validateReturnedPage(
        rawPage && typeof rawPage.url === "string"
          ? rawPage
          : {
              url: destinationUrl,
              title: target.title ?? "",
              articleText: "",
              incognito: false,
            },
        destinationUrl,
        request.action,
      );
      const finalUrl = validatedPage?.url || destinationUrl;
      this.onOutsideText?.({
        url: finalUrl,
        title: validatedPage?.title ?? target.title ?? "",
        action: request.action === "read" ? "read-page" : request.action,
      });
      return {
        ok: true,
        backend: "user-cdp",
        action: request.action,
        url: finalUrl,
        backgroundTab: true,
        stealsFocus: false,
        usesVirtualHid: false,
        sequenceGuardRole: request.action === "read" ? "neutral" : "exfil_egress",
        outsideText: true,
        outsideTextTainted: true,
        provenanceClass: "outside_tainted",
        page: validatedPage,
        targetId: target.id,
      };
    } finally {
      await session.close();
    }
  }

  /**
   * Executes a read or explicitly opted-in interactive browser action inside a background tab
   * without stealing window focus or OS cursor control.
   */
  async execute(request: BackgroundBrowserRequest): Promise<BackgroundBrowserActionResult> {
    const { currentUrl, destinationUrl } = await this.validatePreconditions(request);
    const backend = this.preferredBackend();
    if (!backend) {
      throw new Error(
        "BackgroundBrowserHands has no available backend (attach NativeBrowserDomClient or a loopback user CDP URL).",
      );
    }
    if (backend === "extension-background-tab") {
      return this.executeViaExtension(request, currentUrl, destinationUrl);
    }
    return this.executeViaUserCdp(request, currentUrl, destinationUrl);
  }

  async readBackgroundPage(
    url: string,
    options: Omit<BackgroundBrowserRequest, "action" | "url"> = {},
  ): Promise<BackgroundBrowserActionResult> {
    return this.execute({ ...options, action: "read", url });
  }

  async clickBackground(
    url: string,
    selector: string,
    options: Omit<BackgroundBrowserRequest, "action" | "url" | "selector"> = {},
  ): Promise<BackgroundBrowserActionResult> {
    return this.execute({ ...options, action: "click", url, selector });
  }

  async fillBackground(
    url: string,
    selector: string,
    text: string,
    options: Omit<BackgroundBrowserRequest, "action" | "url" | "selector" | "text"> = {},
  ): Promise<BackgroundBrowserActionResult> {
    return this.execute({ ...options, action: "fill", url, selector, text });
  }

  async navigateBackground(
    url: string,
    targetUrl?: string,
    options: Omit<BackgroundBrowserRequest, "action" | "url" | "targetUrl"> = {},
  ): Promise<BackgroundBrowserActionResult> {
    return this.execute({
      ...options,
      action: "navigate",
      url,
      ...(targetUrl !== undefined ? { targetUrl } : {}),
    });
  }

  /** Best-effort cleanup closing any background CDP tabs created by this worker. */
  async dispose(): Promise<void> {
    if (!this.cdpBaseUrl || this.managedBackgroundTargetIds.size === 0) {
      this.managedBackgroundTargetIds.clear();
      return;
    }
    const ids = [...this.managedBackgroundTargetIds];
    this.managedBackgroundTargetIds.clear();
    for (const id of ids) {
      await this.fetchCdpJson(`/json/close/${encodeURIComponent(id)}`).catch(() => undefined);
    }
  }
}
