import { randomBytes } from "node:crypto";
import { open, readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import {
  isAllowlistedSample2dRigAsset,
  normalizeSample2dRigManifest,
  SAMPLE_2D_RIG_ASSET_URLS,
  SAMPLE_2D_RIG_MANIFEST,
  type Sample2dRigAssetPath,
} from "../../shared/sample2dRig.ts";
import { readFileNoFollow } from "../encryptedStore.ts";
import { stationPage } from "../stationPage.ts";
import { AUDIO_WORKLET_SCRIPT } from "../stationVoiceStream.ts";
import { PLAIN_HEADERS, Refusal, type Tally } from "./httpShared.ts";
import { TOO_MANY_TRIES } from "./types.ts";

/**
 * Resolves the application/repository root from either unbundled `src/core/station/`
 * or bundled `out/main/` (matching `src/core/riskRules/shellRiskRules.ts`).
 */
const STATION_APP_ROOT =
  basename(import.meta.dirname) === "station"
    ? resolve(import.meta.dirname, "..", "..", "..")
    : resolve(import.meta.dirname, "..", "..");

export const STATION_SW_CACHE_NAME = "astra-station-shell-v6";
export const STATION_SW_CACHE_PREFIX = "astra-station-shell-";
export const STATION_SVG_SANDBOX_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

export const STATION_SW_SHELL_ASSETS: readonly string[] = [
  "/",
  "/audio-worklet.js",
  "/manifest.webmanifest",
  "/apple-touch-icon.png",
  ...SAMPLE_2D_RIG_ASSET_URLS,
];

export const STATION_SW_BYPASS_PREFIXES: readonly string[] = [
  "/api/",
  "/events",
  "/say",
  "/voice",
  "/unlock",
  "/approve",
  "/deny",
  "/pair",
  "/mission",
  "/alerts",
  "/state",
  "/handoff",
  "/sign-in",
  "/sign-out",
  "/account",
  "/reset",
  "/stop",
  "/traces",
  "/app/",
  "/app-pass",
  "/handover",
];

/** Builds the versioned Cache API Service Worker script served at `GET /sw.js`. */
export function buildStationServiceWorkerScript(): string {
  const shellAssetsJson = JSON.stringify(STATION_SW_SHELL_ASSETS);
  const bypassPrefixesJson = JSON.stringify(STATION_SW_BYPASS_PREFIXES);
  return [
    "(function () {",
    '  "use strict";',
    `  var CACHE_NAME = ${JSON.stringify(STATION_SW_CACHE_NAME)};`,
    `  var CACHE_PREFIX = ${JSON.stringify(STATION_SW_CACHE_PREFIX)};`,
    "  var PUSH_CONFIG = { pushEnabled: false };",
    `  var SHELL_ASSETS = ${shellAssetsJson};`,
    "  var SHELL_ASSET_SET = Object.create(null);",
    "  for (var i = 0; i < SHELL_ASSETS.length; i += 1) {",
    "    SHELL_ASSET_SET[SHELL_ASSETS[i]] = true;",
    "  }",
    `  var BYPASS_PREFIXES = ${bypassPrefixesJson};`,
    "",
    "  function hasSensitiveHeader(headers) {",
    '    if (!headers || typeof headers.get !== "function") return false;',
    "    return Boolean(",
    '      headers.get("Authorization") ||',
    '      headers.get("authorization") ||',
    '      headers.get("X-Session") ||',
    '      headers.get("x-session") ||',
    '      headers.get("Cookie") ||',
    '      headers.get("cookie")',
    "    );",
    "  }",
    "",
    "  function isBypassPath(pathname) {",
    '    if (pathname === "/api") return true;',
    "    for (var j = 0; j < BYPASS_PREFIXES.length; j += 1) {",
    "      var prefix = BYPASS_PREFIXES[j];",
    "      if (pathname === prefix || pathname.indexOf(prefix) === 0) return true;",
    "    }",
    "    return false;",
    "  }",
    "",
    "  function notifyClientsOfflineShell(pathname) {",
    '    if (!self.clients || typeof self.clients.matchAll !== "function") return;',
    '    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (list) {',
    "      for (var k = 0; k < list.length; k += 1) {",
    "        try {",
    '          list[k].postMessage({ type: "astra-offline-shell", cached: true, path: pathname });',
    "        } catch (e) { /* ignore detached window */ }",
    "      }",
    "    }).catch(function () {});",
    "  }",
    "",
    '  self.addEventListener("install", function (event) {',
    "    event.waitUntil(",
    "      caches.open(CACHE_NAME).then(function (cache) {",
    "        return Promise.all(",
    "          SHELL_ASSETS.map(function (assetUrl) {",
    '            return fetch(new Request(assetUrl, { cache: "no-cache", credentials: "omit" }))',
    "              .then(function (res) {",
    "                if (res && res.ok) return cache.put(assetUrl, res.clone());",
    "              })",
    "              .catch(function () {});",
    "          })",
    "        );",
    "      }).then(function () {",
    "        return self.skipWaiting();",
    "      })",
    "    );",
    "  });",
    "",
    '  self.addEventListener("activate", function (event) {',
    "    event.waitUntil(",
    "      caches.keys().then(function (keys) {",
    "        return Promise.all(",
    "          keys.map(function (key) {",
    "            if (key !== CACHE_NAME && (key.indexOf(CACHE_PREFIX) === 0 || key.length > 0)) {",
    "              return caches.delete(key);",
    "            }",
    "            return Promise.resolve(false);",
    "          })",
    "        );",
    "      }).then(function () {",
    "        return self.clients.claim();",
    "      })",
    "    );",
    "  });",
    "",
    '  self.addEventListener("fetch", function (event) {',
    "    var req = event.request;",
    "    // HARD SECURITY BYPASS: strictly bypass Cache API for any non-GET, cross-origin,",
    "    // credential-bearing (Authorization / X-Session / Cookie), or API/dynamic route.",
    '    if (!req || req.method !== "GET") return;',
    "    // Asked for with no-store it is to find out whether the PC answers: the store does not.",
    '    if (req.cache === "no-store") return;',
    "    var url = new URL(req.url);",
    "    if (url.origin !== self.location.origin) return;",
    "    if (hasSensitiveHeader(req.headers)) return;",
    "    if (isBypassPath(url.pathname)) return;",
    "    if (!SHELL_ASSET_SET[url.pathname]) return;",
    "",
    "    event.respondWith(",
    "      fetch(req).then(function (networkRes) {",
    '        if (networkRes && networkRes.ok && networkRes.type === "basic") {',
    "          var copy = networkRes.clone();",
    "          caches.open(CACHE_NAME).then(function (cache) {",
    "            return cache.put(url.pathname, copy);",
    "          }).catch(function () {});",
    "        }",
    "        return networkRes;",
    "      }).catch(function () {",
    "        return caches.open(CACHE_NAME).then(function (cache) {",
    "          return cache.match(url.pathname).then(function (cached) {",
    "            if (cached) {",
    '              if (url.pathname === "/") notifyClientsOfflineShell(url.pathname);',
    "              return cached;",
    "            }",
    '            return new Response("Offline shell asset unavailable.", {',
    "              status: 503,",
    '              headers: { "Content-Type": "text/plain; charset=utf-8" }',
    "            });",
    "          });",
    "        });",
    "      })",
    "    );",
    "  });",
    "",
    "  // W3C Web Push is strictly default-OFF (pushEnabled: false).",
    '  // Even when enabled, only zero-prose { kind: "wake" } pings are permitted.',
    '  self.addEventListener("push", function (event) {',
    "    if (!PUSH_CONFIG.pushEnabled) return;",
    "    var payload = null;",
    "    try {",
    "      payload = event.data ? event.data.json() : null;",
    "    } catch (e) {",
    "      payload = null;",
    "    }",
    '    if (!payload || payload.kind !== "wake") return;',
    "    event.waitUntil(",
    '      self.registration.showNotification("Astra Station", {',
    '        body: "Open Astra Station to check for updates.",',
    '        tag: "astra-wake"',
    "      })",
    "    );",
    "  });",
    "})();",
    "",
  ].join("\n");
}

const gzipped = promisify(gzip);

function takesGzip(request: IncomingMessage): boolean {
  const named = String(request.headers["accept-encoding"] ?? "")
    .split(",")
    .map((each) => each.toLowerCase().split(";").map((part) => part.trim()));
  const found = named.find(([name]) => name === "gzip");
  return found !== undefined && !/^q=0(\.0*)?$/.test(found[1] ?? "");
}

/**
 * Her page, whole: script and style are inside it. It is packed for the way, which an answer
 * with something of the user's must never be: this text is the same for everyone but for the
 * nonce, and takes nothing from the request.
 */
export async function sendPage(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const nonce = randomBytes(18).toString("base64");
  const page = Buffer.from(stationPage(nonce), "utf8");
  const packed = takesGzip(request) ? await gzipped(page) : null;
  response.writeHead(200, {
    ...PLAIN_HEADERS,
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": (packed ?? page).byteLength,
    Vary: "Accept-Encoding",
    ...(packed ? { "Content-Encoding": "gzip" } : {}),
    "Content-Security-Policy": [
      "default-src 'none'",
      `script-src 'nonce-${nonce}' 'self'`,
      "script-src-attr 'none'",
      `style-src 'nonce-${nonce}' 'self'`,
      "connect-src 'self' wss:",
      "manifest-src 'self'",
      "img-src 'self' blob:",
      "media-src 'self' blob:",
      "worker-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join("; "),
    "X-Frame-Options": "DENY",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    Link: '</manifest.webmanifest>; rel="manifest", </apple-touch-icon.png>; rel="apple-touch-icon"',
  });
  response.end(packed ?? page);
}

export function sendManifest(response: ServerResponse): void {
  const body = JSON.stringify({
    name: "Astra Navi Station",
    short_name: "Astra Station",
    description: "Local-first encrypted companion relay for phones on your home network.",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#1b1f3b",
    theme_color: "#1b1f3b",
    icons: [
      {
        src: "/apple-touch-icon.png",
        sizes: "180x180",
        type: "image/png",
        purpose: "any",
      },
    ],
  });
  response.writeHead(200, {
    ...PLAIN_HEADERS,
    "Content-Type": "application/manifest+json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  response.end(body);
}

export async function sendTouchIcon(response: ServerResponse): Promise<void> {
  let iconBytes: Buffer;
  try {
    iconBytes = await readFile(join(STATION_APP_ROOT, "assets", "icon.png"));
  } catch {
    // Valid 1x1 dark slate PNG fallback when packaged assets directory is absent in test harnesses.
    iconBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
      "base64",
    );
  }
  response.writeHead(200, {
    ...PLAIN_HEADERS,
    "Content-Type": "image/png",
    "Content-Length": iconBytes.byteLength,
  });
  response.end(iconBytes);
}

async function readSample2dRigAssetBytes(relPath: Sample2dRigAssetPath): Promise<Buffer | null> {
  const segments = relPath.split("/");
  const candidates = [
    join(STATION_APP_ROOT, "assets", "models", "sample-2d-rig", ...segments),
    join(process.cwd(), "assets", "models", "sample-2d-rig", ...segments),
  ];
  for (const candidate of candidates) {
    try {
      return await readFileNoFollow(candidate);
    } catch {
      // try next lookup root
    }
  }
  return null;
}

export async function sendSample2dRigAsset(
  response: ServerResponse,
  rawRelPath: string,
): Promise<void> {
  if (!isAllowlistedSample2dRigAsset(rawRelPath)) {
    response.writeHead(404, {
      ...PLAIN_HEADERS,
      "Content-Type": "text/plain; charset=utf-8",
      "Cross-Origin-Resource-Policy": "same-origin",
    });
    response.end("Not found");
    return;
  }

  const bytes = await readSample2dRigAssetBytes(rawRelPath);
  if (rawRelPath === "rig.json") {
    let parsed: unknown = undefined;
    if (bytes) {
      try {
        parsed = JSON.parse(bytes.toString("utf8")) as unknown;
      } catch {
        parsed = undefined;
      }
    }
    const manifest = normalizeSample2dRigManifest(parsed ?? SAMPLE_2D_RIG_MANIFEST);
    const body = JSON.stringify(manifest);
    response.writeHead(200, {
      ...PLAIN_HEADERS,
      "Cache-Control": "no-cache",
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Content-Length": Buffer.byteLength(body),
    });
    response.end(body);
    return;
  }

  if (!bytes) {
    response.writeHead(404, {
      ...PLAIN_HEADERS,
      "Content-Type": "text/plain; charset=utf-8",
      "Cross-Origin-Resource-Policy": "same-origin",
    });
    response.end("Not found");
    return;
  }

  response.writeHead(200, {
    ...PLAIN_HEADERS,
    "Cache-Control": "no-cache",
    "Content-Type": "image/svg+xml; charset=utf-8",
    "Content-Security-Policy": STATION_SVG_SANDBOX_CSP,
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Content-Length": bytes.byteLength,
  });
  response.end(bytes);
}

export function sendServiceWorker(response: ServerResponse): void {
  const swScript = buildStationServiceWorkerScript();
  response.writeHead(200, {
    ...PLAIN_HEADERS,
    "Cache-Control": "no-cache",
    "Content-Type": "application/javascript; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Service-Worker-Allowed": "/",
    "Content-Length": Buffer.byteLength(swScript),
  });
  response.end(swScript);
}

export function sendAudioWorklet(response: ServerResponse): void {
  response.writeHead(200, {
    ...PLAIN_HEADERS,
    "Content-Type": "application/javascript; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Content-Length": Buffer.byteLength(AUDIO_WORKLET_SCRIPT),
  });
  response.end(AUDIO_WORKLET_SCRIPT);
}

export async function sendVrmModel(
  response: ServerResponse,
  vrm: { file: string; name: string } | null | undefined,
): Promise<void> {
  if (!vrm || !vrm.file.toLowerCase().endsWith(".vrm")) {
    throw new Refusal(404, "No local VRM avatar model is configured on this PC.");
  }
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(vrm.file, "r");
  } catch {
    throw new Refusal(404, "No local VRM avatar model is configured on this PC.");
  }
  let size: number;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0) {
      await handle.close().catch(() => undefined);
      throw new Refusal(404, "No local VRM avatar model is configured on this PC.");
    }
    size = info.size;
  } catch (error) {
    await handle.close().catch(() => undefined);
    if (error instanceof Refusal) throw error;
    throw new Refusal(404, "No local VRM avatar model is configured on this PC.");
  }
  response.writeHead(200, {
    ...PLAIN_HEADERS,
    "Content-Type": "model/gltf-binary",
    "Content-Length": size,
    "X-Avatar-Name": vrm.name.replace(/[^\x20-\x7e]/g, "").slice(0, 64),
  });
  await new Promise<void>((resolveDone) => {
    const file = handle.createReadStream({ start: 0, end: size - 1 });
    file.on("error", () => {
      response.destroy();
      resolveDone();
    });
    response.on("close", () => {
      file.destroy();
      resolveDone();
    });
    file.pipe(response);
  });
}

export async function sendApp(
  response: ServerResponse,
  pass: string,
  address: string,
  opts: {
    now: number;
    failedAuth: Tally;
    appPasses: Map<string, number>;
    app: { file: string; version: string } | null | undefined;
  },
): Promise<void> {
  const { now, failedAuth, appPasses, app } = opts;
  if (failedAuth.over(address, now)) throw new Refusal(429, TOO_MANY_TRIES);
  const until = appPasses.get(pass);
  if (until === undefined || until <= now || !app) {
    failedAuth.add(address, now);
    throw new Refusal(404, "That download link has run out. Ask for the app again.");
  }
  // Opened once, so the length promised and the bytes sent are of the same file even
  // if the app is rebuilt while it is being fetched.
  const handle = await open(app.file, "r");
  const { size } = await handle.stat();
  response.writeHead(200, {
    ...PLAIN_HEADERS,
    "Content-Type": "application/vnd.android.package-archive",
    "Content-Length": size,
    "Content-Disposition": 'attachment; filename="astra-navi.apk"',
  });
  await new Promise<void>((resolveDone) => {
    const file = handle.createReadStream({ start: 0, end: Math.max(0, size - 1) });
    file.on("error", () => {
      response.destroy();
      resolveDone();
    });
    response.on("close", () => {
      file.destroy();
      resolveDone();
    });
    file.pipe(response);
  });
}
