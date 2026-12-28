import { readdir, readFile, mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildStationServiceWorkerScript,
  Station,
  STATION_SVG_SANDBOX_CSP,
  STATION_SW_CACHE_NAME,
} from "../src/core/station.ts";
import { stationPage } from "../src/core/stationPage.ts";
import { STATION_SCRIPT } from "../src/core/stationPageScript.ts";
import { STATION_STYLE } from "../src/core/stationPageStyle.ts";
import {
  buildMeshPairingDeepLink,
  validatePrivateMeshEndpoint,
} from "../src/core/tailscaleMesh.ts";
import {
  formatTailscaleCertCommand,
  mountTailscaleMeshWizard,
  type ExtendedTailscaleMeshWizardApi,
  type WizardDomDocument,
  type WizardDomElement,
} from "../src/renderer/src/settings/tailscaleMeshWizard.ts";
import {
  isAllowlistedSample2dRigAsset,
  normalizeSample2dRigManifest,
  resolveSample2dRigFrame,
  SAMPLE_2D_RIG_ASSET_ALLOWLIST,
  SAMPLE_2D_RIG_ASSET_URLS,
  SAMPLE_2D_RIG_ID,
  SAMPLE_2D_RIG_SCHEMA_VERSION,
  type Sample2dRigContractExpression,
  type Sample2dRigContractViseme,
  type Sample2dRigLegacyViseme,
  type Sample2dRigMood,
} from "../src/shared/sample2dRig.ts";
import { validateRig2dManifest } from "../src/shared/rig2dSchema.ts";
import {
  TAILSCALE_MESH_WIZARD_ROOT_ID,
  type PrivateMeshDiscoveryResult,
  type PrivateMeshPairingCreateRequest,
  type PrivateMeshPairingCreateResult,
} from "../src/shared/tailscaleMesh.ts";
import { trustedOn, trustStation } from "./helpers/stationTrust.ts";

const ROOT = join(import.meta.dirname, "..");
const SAMPLE_2D_RIG_DIR = join(ROOT, "assets", "models", "sample-2d-rig");
const VALID_FP = "A1B2C3D4E5F60718293A4B5C6D7E8F90A1B2C3D4E5F60718293A4B5C6D7E8F90";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

interface HttpsReply {
  status: number;
  headers: IncomingMessage["headers"];
  text: string;
  body: Buffer;
}

function httpsGet(
  port: number,
  path: string,
  method = "GET",
  headers: Record<string, string> = {},
): Promise<HttpsReply> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        hostname: "127.0.0.1",
        port,
        method,
        path,
        ...trustedOn(port),
        agent: false,
        headers: {
          Host: `127.0.0.1:${port}`,
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const body = Buffer.concat(chunks);
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: body.toString("utf8"),
            body,
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function startTestStation(): Promise<{ station: Station; port: number }> {
  const dir = await mkdtemp(join(tmpdir(), "astra-p5-pwa-rig-"));
  const station = new Station({
    dir,
    port: 0,
    mdns: false,
    passwordCost: 1 << 14,
    localAddresses: () => ["127.0.0.1"],
    onSay: () => true,
    onStop: () => undefined,
  });
  await station.start();
  await trustStation(station);
  cleanups.push(async () => {
    await station.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const port = Number(new URL(station.addresses()[0] ?? "").port);
  return { station, port };
}

describe("Phase 5 C-6: Shared MIT 2D sample-2d-rig schema & frame resolver", () => {
  it("has zero Node-only or ML/sharp imports in src/shared/sample2dRig.ts", async () => {
    const src = await readFile(join(ROOT, "src", "shared", "sample2dRig.ts"), "utf8");
    expect(src).not.toMatch(/from\s+["']node:/);
    expect(src).not.toMatch(/from\s+["'](?:sharp|onnxruntime-node|node-llama-cpp|kokoro-js)/);
  });

  it("matches every real file on disk in assets/models/sample-2d-rig/ with strict allowlist validation", async () => {
    const layerFiles = (await readdir(join(SAMPLE_2D_RIG_DIR, "layers")))
      .filter((name) => name.endsWith(".svg"))
      .sort()
      .map((name) => `layers/${name}`);
    const expected = ["rig.json", ...layerFiles];

    expect([...SAMPLE_2D_RIG_ASSET_ALLOWLIST]).toEqual(expected);
    for (const relPath of expected) {
      expect(isAllowlistedSample2dRigAsset(relPath), relPath).toBe(true);
    }

    const rejected = [
      "",
      "/",
      "/rig.json",
      "../package.json",
      "../../package.json",
      "%2e%2e/package.json",
      "layers/..%2fpackage.json",
      "layers\\base.svg",
      "layers/base.svg\0.png",
      "README.md",
      "LICENSE.txt",
      "layers/evil.svg",
    ];
    for (const bad of rejected) {
      expect(isAllowlistedSample2dRigAsset(bad), `should reject: ${bad}`).toBe(false);
    }
  });

  it("normalizes on-disk rig.json into the unified v1 manifest contract", async () => {
    const rawJson = JSON.parse(await readFile(join(SAMPLE_2D_RIG_DIR, "rig.json"), "utf8")) as unknown;
    const manifest = normalizeSample2dRigManifest(rawJson);

    expect(manifest.schemaVersion).toBe(SAMPLE_2D_RIG_SCHEMA_VERSION);
    expect(manifest.rigId).toBe(SAMPLE_2D_RIG_ID);
    expect(manifest.canvas).toEqual({ width: 512, height: 512 });
    expect(manifest.blinkFrames).toEqual({
      open: "layers/eyes_open.svg",
      closed: "layers/eyes_blink.svg",
    });
    expect(manifest.idleBob.amplitudePx).toBeGreaterThan(0);
    expect(manifest.idleBob.periodSec).toBeGreaterThan(0);
    expect(validateRig2dManifest(manifest, { source: "bundled-internal" }).ok).toBe(true);
    expect(validateRig2dManifest(manifest, { source: "third-party-anpack" }).ok).toBe(false);

    const expectedExpressions: Sample2dRigContractExpression[] = [
      "neutral",
      "happy",
      "warm",
      "focused",
      "thinking",
      "surprised",
      "sleepy",
      "alert",
    ];
    expect(Object.keys(manifest.expressions).sort()).toEqual([...expectedExpressions].sort());

    const expectedMouthVisemes: Sample2dRigContractViseme[] = ["closed", "aa", "ih", "ou", "ee", "oh"];
    expect(Object.keys(manifest.mouthVisemes).sort()).toEqual([...expectedMouthVisemes].sort());
  });

  it("resolves exact z-ordered layers across all moods, contract expressions, visemes, and blink states", () => {
    const moods: Sample2dRigMood[] = [
      "neutral",
      "happy",
      "thinking",
      "worried",
      "excited",
      "smug",
      "surprised",
      "sad",
    ];
    for (const mood of moods) {
      const frame = resolveSample2dRigFrame({ mood, speaking: false, blink: false });
      expect(frame.layers.map((l) => l.id)).toEqual([
        "halo-base",
        "body",
        "blush",
        "eyes",
        "brows",
        "mouth",
        "mood-overlay",
      ]);
      expect(frame.layers.map((l) => l.asset)).toEqual([
        "layers/base.svg",
        "layers/body.svg",
        "layers/blush.svg",
        "layers/eyes_open.svg",
        "layers/brows.svg",
        "layers/mouth_closed.svg",
        `layers/expr_${mood}.svg`,
      ]);
      // Strict monotonic zIndex ordering
      for (let i = 1; i < frame.layers.length; i += 1) {
        const curr = frame.layers[i];
        const prev = frame.layers[i - 1];
        expect(curr).toBeDefined();
        expect(prev).toBeDefined();
        if (curr && prev) {
          expect(curr.zIndex).toBeGreaterThan(prev.zIndex);
        }
      }
    }

    // Contract expression aliases map 1-to-1 with src/shared/rig2dSchema.ts SVG overlays
    expect(resolveSample2dRigFrame({ mood: "warm" }).layers[6]?.asset).toBe("layers/expr_excited.svg");
    expect(resolveSample2dRigFrame({ mood: "focused" }).layers[6]?.asset).toBe("layers/expr_smug.svg");
    expect(resolveSample2dRigFrame({ mood: "sleepy" }).layers[6]?.asset).toBe("layers/expr_sad.svg");
    expect(resolveSample2dRigFrame({ mood: "alert" }).layers[6]?.asset).toBe("layers/expr_worried.svg");

    // Blink swaps open eyes -> blink eyes (boolean or numeric >= 0.55)
    expect(resolveSample2dRigFrame({ blink: true }).layers[3]?.asset).toBe("layers/eyes_blink.svg");
    expect(resolveSample2dRigFrame({ blink: 0.7 }).layers[3]?.asset).toBe("layers/eyes_blink.svg");
    expect(resolveSample2dRigFrame({ blink: 0.2 }).layers[3]?.asset).toBe("layers/eyes_open.svg");

    // Legacy & contract visemes resolve identically while speaking; speaking: false forces closed mouth
    const visemePairs: Array<[Sample2dRigLegacyViseme, Sample2dRigContractViseme, string]> = [
      ["closed", "closed", "layers/mouth_closed.svg"],
      ["A", "aa", "layers/mouth_a.svg"],
      ["I", "ih", "layers/mouth_i.svg"],
      ["U", "ou", "layers/mouth_u.svg"],
      ["E", "ee", "layers/mouth_e.svg"],
      ["O", "oh", "layers/mouth_o.svg"],
    ];
    for (const [legacy, contract, expectedAsset] of visemePairs) {
      expect(
        resolveSample2dRigFrame({ speaking: true, viseme: legacy }).layers[5]?.asset,
      ).toBe(expectedAsset);
      expect(
        resolveSample2dRigFrame({ speaking: true, viseme: contract }).layers[5]?.asset,
      ).toBe(expectedAsset);
    }
    expect(resolveSample2dRigFrame({ speaking: true }).layers[5]?.asset).toBe("layers/mouth_a.svg");
    expect(resolveSample2dRigFrame({ speaking: false, viseme: "O" }).layers[5]?.asset).toBe(
      "layers/mouth_closed.svg",
    );
  });
});

describe("Phase 5 C-6: Live HTTPS Station static PWA shell, allowlisted 2D rig endpoint & versioned Cache API /sw.js", () => {
  it("serves the page as one document, allowlisted /assets/sample-2d-rig/* with strict headers, and rejects path traversal with 404", async () => {
    const { port } = await startTestStation();

    // 1. GET / keeps strict nonce + 'self' CSP and carries its own script and style once, inline
    const pageRes = await httpsGet(port, "/");
    expect(pageRes.status).toBe(200);
    const csp = String(pageRes.headers["content-security-policy"] ?? "");
    const nonce = /script-src 'nonce-([^']+)' 'self'/.exec(csp)?.[1] ?? "";
    expect(nonce.length).toBeGreaterThan(15);
    expect(csp).toContain(`style-src 'nonce-${nonce}' 'self'`);
    expect(csp).toContain("script-src-attr 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toContain("unsafe-eval");
    expect(pageRes.text).toContain('id="offline-shell-banner"');
    expect(pageRes.text.split(STATION_SCRIPT)).toHaveLength(2);
    expect(pageRes.text.split(STATION_STYLE)).toHaveLength(2);
    expect(() => new Function(STATION_SCRIPT)).not.toThrow();
    expect(STATION_SCRIPT).not.toMatch(
      /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/,
    );

    // 2. There is no second copy of the script and the style to fetch
    expect(String(pageRes.headers["link"])).not.toContain("station-app");
    expect((await httpsGet(port, "/station-app.js")).status).toBe(404);
    expect((await httpsGet(port, "/station-app.css")).status).toBe(404);

    // 3. GET /assets/sample-2d-rig/rig.json
    const rigRes = await httpsGet(port, "/assets/sample-2d-rig/rig.json");
    expect(rigRes.status).toBe(200);
    expect(rigRes.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(rigRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(rigRes.headers["cross-origin-resource-policy"]).toBe("same-origin");
    expect(rigRes.headers["cache-control"]).toBe("no-cache");
    const rigJson = JSON.parse(rigRes.text) as Record<string, unknown>;
    expect(rigJson["schemaVersion"]).toBe(1);
    expect(rigJson["rigId"]).toBe("sample-2d-rig");
    expect(rigJson["canvas"]).toEqual({ width: 512, height: 512 });
    expect(rigJson["expressions"]).toBeTruthy();
    expect(rigJson["mouthVisemes"]).toBeTruthy();
    expect(rigJson["blinkFrames"]).toBeTruthy();
    expect(rigJson["idleBob"]).toBeTruthy();
    const rigValidation = validateRig2dManifest(rigJson, { source: "bundled-internal" });
    expect(rigValidation.ok, rigValidation.ok ? "" : rigValidation.errors.join("; ")).toBe(true);
    expect(validateRig2dManifest(rigJson, { source: "third-party-anpack" }).ok).toBe(false);

    // 4. GET /assets/sample-2d-rig/layers/base.svg (and body.svg) with sandboxed SVG CSP
    for (const svgPath of [
      "/assets/sample-2d-rig/layers/base.svg",
      "/assets/sample-2d-rig/layers/body.svg",
      "/assets/sample-2d-rig/layers/eyes_blink.svg",
      "/assets/sample-2d-rig/layers/mouth_a.svg",
    ]) {
      const svgRes = await httpsGet(port, svgPath);
      expect(svgRes.status, svgPath).toBe(200);
      expect(svgRes.headers["content-type"]).toBe("image/svg+xml; charset=utf-8");
      expect(svgRes.headers["content-security-policy"]).toBe(STATION_SVG_SANDBOX_CSP);
      expect(svgRes.headers["x-content-type-options"]).toBe("nosniff");
      expect(svgRes.headers["cross-origin-resource-policy"]).toBe("same-origin");
      expect(svgRes.headers["cache-control"]).toBe("no-cache");
      expect(svgRes.text).toContain("<svg");
    }

    // 5. Path traversal & non-allowlisted filenames MUST return 404
    const traversalPaths = [
      "/assets/sample-2d-rig/../../package.json",
      "/assets/sample-2d-rig/%2e%2e/package.json",
      "/assets/sample-2d-rig/%2e%2e/%2e%2e/package.json",
      "/assets/sample-2d-rig/layers/..%2f..%2fpackage.json",
      "/assets/sample-2d-rig/layers%5cbody.svg",
      "/assets/sample-2d-rig/README.md",
      "/assets/sample-2d-rig/LICENSE.txt",
      "/assets/sample-2d-rig/does-not-exist.svg",
    ];
    for (const badPath of traversalPaths) {
      const badRes = await httpsGet(port, badPath);
      expect(badRes.status, badPath).toBe(404);
    }
  });

  it("serves versioned Cache API /sw.js that precaches static shell only, cleans old versions, strictly bypasses /api/ + auth headers, and keeps push default-OFF zero-prose wake-only", async () => {
    const { port } = await startTestStation();
    const swRes = await httpsGet(port, "/sw.js");
    expect(swRes.status).toBe(200);
    expect(swRes.headers["content-type"]).toBe("application/javascript; charset=utf-8");
    expect(swRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(swRes.headers["cross-origin-resource-policy"]).toBe("same-origin");
    expect(swRes.headers["service-worker-allowed"]).toBe("/");
    expect(swRes.text).toBe(buildStationServiceWorkerScript());
    expect(() => new Function(swRes.text)).not.toThrow();

    // Static source invariants
    expect(swRes.text).toContain(STATION_SW_CACHE_NAME);
    for (const bypass of [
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
      "Authorization",
      "X-Session",
      "Cookie",
      "pushEnabled: false",
    ]) {
      expect(swRes.text, bypass).toContain(bypass);
    }
    for (const assetUrl of [
      "/",
      "/audio-worklet.js",
      "/manifest.webmanifest",
      ...SAMPLE_2D_RIG_ASSET_URLS,
    ]) {
      expect(swRes.text, assetUrl).toContain(assetUrl);
    }

    // Behavioral execution inside a mock Service Worker runtime
    const listeners = new Map<string, (event: Record<string, unknown>) => void>();
    const cacheBuckets = new Map<string, Map<string, { body: string; status: number }>>();
    cacheBuckets.set("astra-station-shell-v4", new Map([["/", { body: "old", status: 200 }]]));

    const postedClientMessages: unknown[] = [];
    const shownNotifications: Array<{ title: string; options: Record<string, unknown> }> = [];
    let fetchOffline = false;
    const fetchedUrls: Array<{ url: string; credentials?: string }> = [];

    const mockCaches = {
      open: async (name: string) => {
        let bucket = cacheBuckets.get(name);
        if (!bucket) {
          bucket = new Map();
          cacheBuckets.set(name, bucket);
        }
        return {
          put: async (key: string, val: { body: string; status: number }) => {
            bucket.set(key, val);
          },
          match: async (key: string) => bucket.get(key) ?? undefined,
        };
      },
      keys: async () => [...cacheBuckets.keys()],
      delete: async (name: string) => cacheBuckets.delete(name),
    };

    const mockSelf = {
      location: { origin: "https://captain-pc.tail9a2b.ts.net:47821" },
      addEventListener: (type: string, fn: (event: Record<string, unknown>) => void) => {
        listeners.set(type, fn);
      },
      skipWaiting: async () => undefined,
      clients: {
        claim: async () => undefined,
        matchAll: async () => [
          {
            postMessage: (msg: unknown) => {
              postedClientMessages.push(msg);
            },
          },
        ],
      },
      registration: {
        showNotification: async (title: string, options: Record<string, unknown>) => {
          shownNotifications.push({ title, options });
        },
      },
    };

    class MockRequest {
      url: string;
      credentials?: string;
      constructor(url: string, init?: { credentials?: string }) {
        this.url = url;
        this.credentials = init?.credentials;
      }
    }

    class MockResponse {
      body: string;
      status: number;
      ok: boolean;
      type = "basic";
      headers: Record<string, string>;
      constructor(body: string, init?: { status?: number; headers?: Record<string, string> }) {
        this.body = body;
        this.status = init?.status ?? 200;
        this.ok = this.status >= 200 && this.status < 300;
        this.headers = init?.headers ?? {};
      }
      clone(): MockResponse {
        return new MockResponse(this.body, { status: this.status, headers: this.headers });
      }
    }

    const mockFetch = async (input: string | MockRequest | { url: string }) => {
      const url = typeof input === "string" ? input : input.url;
      const creds = input instanceof MockRequest ? input.credentials : undefined;
      fetchedUrls.push({ url, credentials: creds });
      if (fetchOffline) throw new Error("network unreachable");
      return new MockResponse(`cached:${url}`, { status: 200 });
    };

    const runSw = new Function("self", "caches", "fetch", "Request", "Response", swRes.text) as (
      ...args: unknown[]
    ) => void;
    runSw(mockSelf, mockCaches, mockFetch, MockRequest, MockResponse);

    // 1. Install precaches static shell + allowlisted rig assets with credentials: "omit"
    let installPromise: Promise<unknown> = Promise.resolve();
    listeners.get("install")?.({
      waitUntil: (p: Promise<unknown>) => {
        installPromise = p;
      },
    });
    await installPromise;
    const shellBucket = cacheBuckets.get(STATION_SW_CACHE_NAME);
    expect(shellBucket).toBeDefined();
    expect(shellBucket?.has("/")).toBe(true);
    expect(shellBucket?.has("/audio-worklet.js")).toBe(true);
    expect(shellBucket?.has("/station-app.js")).toBe(false);
    expect(shellBucket?.has("/station-app.css")).toBe(false);
    expect(shellBucket?.has("/assets/sample-2d-rig/rig.json")).toBe(true);
    expect(shellBucket?.has("/assets/sample-2d-rig/layers/body.svg")).toBe(true);
    expect(fetchedUrls.every((f) => f.credentials === "omit")).toBe(true);

    // 2. Activate cleans old cache version (v4 deleted, v5 retained)
    let activatePromise: Promise<unknown> = Promise.resolve();
    listeners.get("activate")?.({
      waitUntil: (p: Promise<unknown>) => {
        activatePromise = p;
      },
    });
    await activatePromise;
    expect(cacheBuckets.has("astra-station-shell-v4")).toBe(false);
    expect(cacheBuckets.has(STATION_SW_CACHE_NAME)).toBe(true);

    // 3. HARD SECURITY BYPASS: sensitive paths, non-GET, cross-origin, and credential headers NEVER call respondWith
    const makeHeaders = (map: Record<string, string>) => ({
      get: (name: string) => {
        const lower = name.toLowerCase();
        for (const [k, v] of Object.entries(map)) {
          if (k.toLowerCase() === lower) return v;
        }
        return null;
      },
    });
    const origin = mockSelf.location.origin;
    const bypassedRequests = [
      { method: "POST", url: `${origin}/`, headers: makeHeaders({}) },
      { method: "GET", url: "https://evil.example/station-app.js", headers: makeHeaders({}) },
      { method: "GET", url: `${origin}/`, headers: makeHeaders({ Authorization: "Bearer secret" }) },
      { method: "GET", url: `${origin}/`, headers: makeHeaders({ "X-Session": "sess-123" }) },
      { method: "GET", url: `${origin}/`, headers: makeHeaders({ Cookie: "sid=abc" }) },
      { method: "GET", url: `${origin}/api/companion/state`, headers: makeHeaders({}) },
      { method: "GET", url: `${origin}/events`, headers: makeHeaders({}) },
      { method: "GET", url: `${origin}/say`, headers: makeHeaders({}) },
      { method: "GET", url: `${origin}/voice`, headers: makeHeaders({}) },
      { method: "GET", url: `${origin}/unlock`, headers: makeHeaders({}) },
      { method: "GET", url: `${origin}/approve`, headers: makeHeaders({}) },
      { method: "GET", url: `${origin}/deny`, headers: makeHeaders({}) },
      { method: "GET", url: `${origin}/pair`, headers: makeHeaders({}) },
      { method: "GET", url: `${origin}/mission`, headers: makeHeaders({}) },
      { method: "GET", url: `${origin}/alerts`, headers: makeHeaders({}) },
      { method: "GET", url: `${origin}/state`, headers: makeHeaders({}) },
      { method: "GET", url: `${origin}/handoff`, headers: makeHeaders({}) },
      { method: "GET", url: `${origin}/unknown-dynamic-route`, headers: makeHeaders({}) },
      // How the page finds out whether the PC answers.
      {
        method: "GET",
        url: `${origin}/manifest.webmanifest`,
        headers: makeHeaders({}),
        cache: "no-store",
      },
    ];
    for (const req of bypassedRequests) {
      let responded = false;
      listeners.get("fetch")?.({
        request: req,
        respondWith: () => {
          responded = true;
        },
      });
      expect(responded, `${req.method} ${req.url} must bypass Cache API`).toBe(false);
    }

    // 4. Offline static shell fetch falls back to v5 cache and notifies window client
    fetchOffline = true;
    const offlineResponses: Array<Promise<MockResponse>> = [];
    listeners.get("fetch")?.({
      request: { method: "GET", url: `${origin}/`, headers: makeHeaders({}) },
      respondWith: (p: Promise<MockResponse>) => {
        offlineResponses.push(p);
      },
    });
    expect(offlineResponses).toHaveLength(1);
    const offlinePromise = offlineResponses[0];
    if (!offlinePromise) throw new Error("expected offline fallback response");
    const resolvedOffline = await offlinePromise;
    expect(resolvedOffline.status).toBe(200);
    expect(resolvedOffline.body).toBe("cached:/");
    expect(postedClientMessages).toContainEqual({
      type: "astra-offline-shell",
      cached: true,
      path: "/",
    });

    // 5. Push stays strictly default-OFF (0 notifications even with prose payload)
    listeners.get("push")?.({
      data: { json: () => ({ kind: "wake", text: "SECRET PROSE MUST NEVER DISPLAY" }) },
      waitUntil: () => undefined,
    });
    expect(shownNotifications).toEqual([]);
  });
});

describe("Phase 5 C-6: Station PWA MIT 2D rig canvas compositing, procedural fallback, and #offline-shell-banner", () => {
  function mountStationScriptHarness(options: {
    imageLoads: boolean;
    accountDown?: boolean;
  }) {
    const html = stationPage("nonce-test-123456");
    const win = new Window();
    // The page without its script, which is run below with stand-ins for what it asks for.
    const page = new win.DOMParser().parseFromString(html, "text/html");
    for (const script of page.querySelectorAll("script")) script.remove();
    win.document.write(`<!doctype html>${page.documentElement.outerHTML}`);
    const doc = win.document;

    const drawnSrcs: string[] = [];
    const filledRects: number[] = [];
    const canvas = doc.getElementById("pocket-avatar") as unknown as {
      width: number;
      height: number;
      getContext?: (kind: string) => Record<string, unknown>;
    };
    const fakeCtx = {
      clearRect: () => undefined,
      save: () => undefined,
      restore: () => undefined,
      translate: () => undefined,
      rotate: () => undefined,
      scale: () => undefined,
      beginPath: () => undefined,
      closePath: () => undefined,
      moveTo: () => undefined,
      lineTo: () => undefined,
      quadraticCurveTo: () => undefined,
      bezierCurveTo: () => undefined,
      arc: () => undefined,
      ellipse: () => undefined,
      clip: () => undefined,
      fill: () => undefined,
      stroke: () => undefined,
      fillRect: () => {
        filledRects.push(1);
      },
      strokeRect: () => undefined,
      setLineDash: () => undefined,
      createRadialGradient: () => ({ addColorStop: () => undefined }),
      createLinearGradient: () => ({ addColorStop: () => undefined }),
      drawImage: (img: { src: string }) => {
        drawnSrcs.push(img.src);
      },
      globalAlpha: 1,
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      lineCap: "round",
      lineJoin: "round",
    };
    canvas.width = 220;
    canvas.height = 220;
    canvas.getContext = () => fakeCtx;

    class MockImage {
      decoding = "async";
      complete = false;
      naturalWidth = 0;
      width = 0;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      private _src = "";
      get src(): string {
        return this._src;
      }
      set src(val: string) {
        this._src = val;
        if (options.imageLoads) {
          this.complete = true;
          this.naturalWidth = 512;
          this.width = 512;
          if (this.onload) this.onload();
        } else if (this.onerror) {
          this.onerror();
        }
      }
    }

    const swListeners = new Map<string, (ev: { data: unknown }) => void>();
    const store = new Map<string, string>([["aichan.station.token", "tok-123"]]);
    let accountDown = Boolean(options.accountDown);
    const mockWindow: Record<string, unknown> = {
      Image: MockImage,
      addEventListener: () => undefined,
    };
    const mockNavigator = {
      userAgent: "Mozilla/5.0",
      onLine: true,
      serviceWorker: {
        register: () => Promise.resolve(),
        addEventListener: (type: string, fn: (ev: { data: unknown }) => void) => {
          swListeners.set(type, fn);
        },
      },
    };
    const mockFetch = async (path: string) => {
      if (path === "/account") {
        if (accountDown) throw new Error("offline");
        return {
          status: 200,
          ok: true,
          json: async () => ({ set: true, signedIn: false, unlock: false, wait: 0 }),
        };
      }
      if (path === "/sign-in") {
        return {
          status: 200,
          ok: true,
          json: async () => ({ session: "s".repeat(43), unlock: false }),
        };
      }
      if (path === "/events" || path === "/api/mood/stream") {
        return { status: 503, ok: false, body: null };
      }
      return { status: 200, ok: true, json: async () => ({ ok: true }) };
    };

    const run = new Function(
      "document",
      "window",
      "navigator",
      "location",
      "localStorage",
      "history",
      "fetch",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      STATION_SCRIPT,
    ) as (...args: unknown[]) => void;
    run(
      doc,
      mockWindow,
      mockNavigator,
      { hash: "", host: "127.0.0.1:47821", href: "https://127.0.0.1:47821/", protocol: "https:" },
      {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
      },
      { replaceState: () => undefined },
      mockFetch,
      // The window's own timers, so that nothing of the page goes on once it is closed.
      win.setTimeout.bind(win),
      win.clearTimeout.bind(win),
      win.setInterval.bind(win),
      win.clearInterval.bind(win),
    );

    return {
      win,
      doc,
      drawnSrcs,
      filledRects,
      swListeners,
      setAccountDown: (v: boolean) => {
        accountDown = v;
      },
    };
  }

  it("composites allowlisted MIT sample-2d-rig SVG layers in canonical z-order and falls back cleanly when offline/unavailable", async () => {
    const signInHarness = async (win: Window): Promise<void> => {
      const doc = win.document;
      const nameInput = doc.getElementById("sign-name") as unknown as { value: string };
      const passInput = doc.getElementById("sign-password") as unknown as { value: string };
      const form = doc.getElementById("sign-form") as unknown as {
        dispatchEvent(ev: unknown): void;
      };
      nameInput.value = "captain";
      passInput.value = "correct horse";
      form.dispatchEvent(new win.Event("submit", { cancelable: true }));
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    };

    // 1. Loaded SVG layers -> composites exact sample-2d-rig order via drawImage
    const loaded = mountStationScriptHarness({ imageLoads: true });
    try {
      await signInHarness(loaded.win);
      const stage = loaded.doc.getElementById("pocket-stage");
      expect(stage?.getAttribute("data-rig")).toBe("sample-2d-rig");
      // Last 7 drawImage calls represent the complete composited frame in ascending z-order
      const lastFrame = loaded.drawnSrcs.slice(-7);
      expect(lastFrame).toEqual([
        "/assets/sample-2d-rig/layers/base.svg",
        "/assets/sample-2d-rig/layers/body.svg",
        "/assets/sample-2d-rig/layers/blush.svg",
        expect.stringMatching(/^\/assets\/sample-2d-rig\/layers\/eyes_(?:open|blink)\.svg$/),
        "/assets/sample-2d-rig/layers/brows.svg",
        "/assets/sample-2d-rig/layers/mouth_closed.svg",
        "/assets/sample-2d-rig/layers/expr_neutral.svg",
      ]);
      // Dynamic link elements attached for static PWA assets
      const headLinks = [...loaded.doc.head.querySelectorAll("link")].map((el) => ({
        rel: el.getAttribute("rel"),
        href: el.getAttribute("href"),
      }));
      expect(headLinks).toEqual([
        { rel: "manifest", href: "/manifest.webmanifest" },
        { rel: "apple-touch-icon", href: "/apple-touch-icon.png" },
      ]);
    } finally {
      await loaded.win.happyDOM.close();
    }

    // 2. Failed/unavailable SVG assets -> falls back gracefully to procedural 2D sprite (never crashes or blanks!)
    const fallback = mountStationScriptHarness({ imageLoads: false });
    try {
      await signInHarness(fallback.win);
      const stage = fallback.doc.getElementById("pocket-stage");
      expect(fallback.drawnSrcs).toEqual([]);
      expect(fallback.filledRects.length).toBeGreaterThan(0);
      expect(stage?.getAttribute("data-rig")).toBe("procedural");
    } finally {
      await fallback.win.happyDOM.close();
    }
  });

  it("surfaces #offline-shell-banner on SW offline-shell message / unreachable Station and hides it after manual Reconnect", async () => {
    const h = mountStationScriptHarness({ imageLoads: false, accountDown: true });
    try {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      const banner = h.doc.getElementById("offline-shell-banner") as unknown as {
        hidden: boolean;
        textContent: string;
      };
      expect(banner.hidden).toBe(false);
      expect(banner.textContent).toContain("Can't reach your PC");

      // SW offline-shell postMessage also keeps banner visible, and says the same in the same words
      h.swListeners.get("message")?.({ data: { type: "astra-offline-shell", cached: true } });
      expect(banner.hidden).toBe(false);
      expect(h.doc.getElementById("offline-shell-text")?.textContent).toBe("Can't reach your PC");

      // Station comes back online -> clicking Reconnect probes /account and hides the banner
      h.setAccountDown(false);
      (h.doc.getElementById("offline-shell-retry") as unknown as { click(): void }).click();
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(banner.hidden).toBe(true);
    } finally {
      await h.win.happyDOM.close();
    }
  });
});

describe("Phase 5 C-6: Collapsible optional tailscale cert <host>.ts.net Trusted-CA PWA Guide in #tailscale-mesh-wizard-root", () => {
  it("renders optional tailscale cert guide with 0 innerHTML while preserving Trust Ledger and pure-TS SVG QR", async () => {
    const src = await readFile(
      join(ROOT, "src", "renderer", "src", "settings", "tailscaleMeshWizard.ts"),
      "utf8",
    );
    expect(src).not.toMatch(/\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval)\b/);

    expect(formatTailscaleCertCommand(null)).toBe("tailscale cert <host>.ts.net");
    expect(formatTailscaleCertCommand("captain-pc.tail9a2b.ts.net")).toBe(
      "tailscale cert captain-pc.tail9a2b.ts.net",
    );
    expect(formatTailscaleCertCommand("bad; rm -rf /")).toBe("tailscale cert <host>.ts.net");

    const win = new Window();
    try {
      const doc = win.document;
      const rootEl = doc.createElement("div");
      rootEl.id = TAILSCALE_MESH_WIZARD_ROOT_ID;
      doc.body.appendChild(rootEl);

      const discovery: PrivateMeshDiscoveryResult = {
        detected: true,
        tailscaleInstalled: true,
        tailscaleRunning: true,
        tailscaleBackendState: "Running",
        magicDnsHost: "captain-pc.tail9a2b.ts.net",
        stationRunning: true,
        stationPort: 47821,
        certFingerprintSha256: VALID_FP,
        interfaces: [
          { name: "tailscale0", mesh: "tailscale", address: "100.88.12.4", family: "IPv4" },
        ],
        recommendedEndpoints: [
          {
            mesh: "tailscale",
            label: "Tailscale MagicDNS (captain-pc.tail9a2b.ts.net)",
            addr: "https://captain-pc.tail9a2b.ts.net:47821",
            host: "captain-pc.tail9a2b.ts.net",
            port: 47821,
            isMagicDns: true,
          },
        ],
        guidanceSteps: ["Confirm Tailscale is connected on both PC and phone."],
      };

      const api: ExtendedTailscaleMeshWizardApi = {
        discover: vi.fn(async () => discovery),
        validate: vi.fn(async (input) =>
          validatePrivateMeshEndpoint({
            ...input,
            certFingerprintSha256: input.certFingerprintSha256 || VALID_FP,
          }),
        ),
        createPairing: vi.fn(
          async ({
            addr,
            mesh,
          }: PrivateMeshPairingCreateRequest): Promise<PrivateMeshPairingCreateResult> => {
            const built = buildMeshPairingDeepLink({
              addr,
              certFingerprintSha256: VALID_FP,
              token: "654321",
              mesh,
            });
            if (!built.ok) return built;
            return {
              ok: true,
              deepLink: built.deepLink,
              qrMatrix: built.qrMatrix,
              normalizedAddr: built.normalizedAddr,
              certFingerprintSha256: built.certFingerprintSha256,
              mesh: built.mesh,
              code: "654321",
              expiresAt: Date.now() + 120_000,
            };
          },
        ),
      };

      const handle = mountTailscaleMeshWizard(
        rootEl as unknown as WizardDomElement,
        api,
        doc as unknown as WizardDomDocument,
        {
          autoDiscover: false,
          trustLedgerDevices: [
            {
              id: "dev-phone-pwa",
              name: "Pixel 9 PWA",
              platform: "station-pwa",
              role: "owner",
              transport: "tailscale",
              certSha256: VALID_FP,
              certPinned: true,
              activeSseStreams: 1,
            },
          ],
        },
      );

      // Collapsible guide starts closed (non-intrusive) with default placeholder command
      const guide = rootEl.querySelector('[data-role="pwa-trusted-ca-guide"]') as unknown as {
        tagName: string;
        open?: boolean;
        textContent: string | null;
      } | null;
      expect(guide).not.toBeNull();
      expect(guide?.tagName).toBe("DETAILS");
      expect(guide?.open).toBeFalsy();
      expect(guide?.textContent).toContain("Trusted HTTPS for PWA Offline Shell (Optional)");
      expect(guide?.textContent).toContain("self-signed LAN");
      expect(guide?.textContent).toContain("Service Worker");
      expect(guide?.textContent).toContain("64-hex SHA-256");
      expect(guide?.textContent).toContain("zero raw-subnet trust");
      expect(rootEl.querySelector('[data-role="tailscale-cert-command"]')?.textContent).toBe(
        "tailscale cert <host>.ts.net",
      );

      // Running refresh() populates the detected MagicDNS hostname cleanly
      await handle.refresh();
      expect(rootEl.querySelector('[data-role="tailscale-cert-command"]')?.textContent).toBe(
        "tailscale cert captain-pc.tail9a2b.ts.net",
      );

      // Unified Trust Ledger + pure-TS SVG QR continue working identically
      expect(rootEl.querySelectorAll(".trust-ledger-row").length).toBe(1);
      const pairBtn = rootEl.querySelector('[data-action="pair"]') as unknown as {
        click(): void;
      } | null;
      pairBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
      const svg = rootEl.querySelector(".mesh-wizard-qr svg");
      expect(svg).not.toBeNull();
      expect(svg?.querySelectorAll('rect[data-qr-module="1"]').length).toBeGreaterThan(200);

      handle.unmount();
      expect(rootEl.children.length).toBe(0);
    } finally {
      await win.happyDOM.close();
    }
  });
});
