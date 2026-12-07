import { readFile } from "node:fs/promises";
import type { NetworkInterfaceInfo } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  buildMeshPairingDeepLink,
  discoverPrivateMesh,
  inspectPrivateMeshInterfaces,
  isTailscaleCgnatIpv4,
  isTailscaleMagicDnsHost,
  isWireGuardPrivateIp,
  normalizeCertFingerprintSha256,
  parseMeshPairingDeepLink,
  validatePrivateMeshEndpoint,
} from "../src/core/tailscaleMesh.ts";
import { isAllowedClient, namesAnAddress } from "../src/core/station.ts";
import {
  assertSupportBundleSafe,
  buildRedactedSupportBundle,
  collectConfigRedactionLists,
  formatSupportBundleJson,
} from "../src/core/supportBundle.ts";
import {
  TAILSCALE_MESH_IPC,
  TAILSCALE_MESH_WIZARD_ROOT_ID,
  type PrivateMeshDiscoveryResult,
  type PrivateMeshPairingCreateRequest,
  type PrivateMeshPairingCreateResult,
  type TailscaleMeshWizardApi,
} from "../src/shared/tailscaleMesh.ts";
import {
  mountTailscaleMeshWizard,
  type WizardDomDocument,
  type WizardDomElement,
} from "../src/renderer/src/settings/tailscaleMeshWizard.ts";

const VALID_FP = "A1B2C3D4E5F60718293A4B5C6D7E8F90A1B2C3D4E5F60718293A4B5C6D7E8F90";
const VALID_FP_COLON = (VALID_FP.match(/.{2}/g) ?? []).join(":");

describe("Tailscale / WireGuard Private Mesh validator & zero raw-subnet trust", () => {
  it("classifies Tailscale CGNAT (100.64.0.0/10), MagicDNS (*.ts.net), and WireGuard private IPs accurately", () => {
    expect(isTailscaleCgnatIpv4("100.64.0.1")).toBe(true);
    expect(isTailscaleCgnatIpv4("100.100.42.9")).toBe(true);
    expect(isTailscaleCgnatIpv4("100.127.255.254")).toBe(true);
    expect(isTailscaleCgnatIpv4("100.63.255.255")).toBe(false);
    expect(isTailscaleCgnatIpv4("100.128.0.1")).toBe(false);
    expect(isTailscaleCgnatIpv4("8.8.8.8")).toBe(false);

    expect(isTailscaleMagicDnsHost("workstation.tail1234.ts.net")).toBe(true);
    expect(isTailscaleMagicDnsHost("workstation.tail1234.ts.net.")).toBe(true);
    expect(isTailscaleMagicDnsHost("ts.net")).toBe(false);
    expect(isTailscaleMagicDnsHost("evil.example.com")).toBe(false);
    expect(isTailscaleMagicDnsHost("pc.ts.net.evil.com")).toBe(false);

    expect(isWireGuardPrivateIp("10.8.0.2")).toBe(true);
    expect(isWireGuardPrivateIp("172.20.0.5")).toBe(true);
    expect(isWireGuardPrivateIp("192.168.50.10")).toBe(true);
    expect(isWireGuardPrivateIp("::1")).toBe(true);
    expect(isWireGuardPrivateIp("fd7a:115c:a1e0::1")).toBe(false);
    expect(isWireGuardPrivateIp("1.1.1.1")).toBe(false);
    expect(isWireGuardPrivateIp("2001:4860:4860::8888")).toBe(false);

    expect(normalizeCertFingerprintSha256(VALID_FP.toLowerCase())).toBe(VALID_FP);
    expect(normalizeCertFingerprintSha256(VALID_FP_COLON)).toBe(VALID_FP);
    expect(normalizeCertFingerprintSha256("short")).toBeNull();
    expect(normalizeCertFingerprintSha256("Z".repeat(64))).toBeNull();
  });

  it("strictly rejects unpinned 100.64.0.0/10, *.ts.net, and WireGuard endpoints (zero raw-subnet trust)", () => {
    for (const addr of [
      "https://100.64.12.34:47821",
      "https://my-pc.tail9a1b.ts.net:47821",
      "https://10.8.0.2:47821",
    ]) {
      const missing = validatePrivateMeshEndpoint({ addr });
      expect(missing).toMatchObject({ ok: false, code: "missing-cert-fingerprint" });

      const malformed = validatePrivateMeshEndpoint({ addr, certFingerprintSha256: "deadbeef" });
      expect(malformed).toMatchObject({ ok: false, code: "invalid-cert-fingerprint" });
    }

    // Rejects plaintext http://, public IPs, public domains, and URL credentials/queries
    expect(
      validatePrivateMeshEndpoint({
        addr: "http://100.64.12.34:47821",
        certFingerprintSha256: VALID_FP,
        mesh: "tailscale",
      }),
    ).toMatchObject({ ok: false, code: "insecure-scheme" });

    expect(
      validatePrivateMeshEndpoint({
        addr: "https://8.8.8.8:47821",
        certFingerprintSha256: VALID_FP,
      }),
    ).toMatchObject({ ok: false, code: "disallowed-host" });

    expect(
      validatePrivateMeshEndpoint({
        addr: "https://evil.example.com:47821",
        certFingerprintSha256: VALID_FP,
        mesh: "tailscale",
      }),
    ).toMatchObject({ ok: false, code: "disallowed-host" });

    expect(
      validatePrivateMeshEndpoint({
        addr: "https://user:pass@100.64.12.34:47821",
        certFingerprintSha256: VALID_FP,
        mesh: "tailscale",
      }),
    ).toMatchObject({ ok: false, code: "forbidden-url-parts" });
  });

  it("builds and parses pinned astranavi://pair-mesh deep links & QR matrices and rejects long-lived tokens", () => {
    const builtTs = buildMeshPairingDeepLink({
      addr: "https://100.88.12.4:47821",
      certFingerprintSha256: VALID_FP_COLON,
      token: "482913",
      mesh: "tailscale",
    });
    expect(builtTs.ok).toBe(true);
    if (!builtTs.ok) throw new Error("expected ok");
    expect(builtTs.deepLink).toBe(
      `astranavi://pair-mesh?addr=${encodeURIComponent("https://100.88.12.4:47821")}&fp=${VALID_FP}&token=482913&mesh=tailscale`,
    );
    expect(builtTs.qrMatrix.size).toBeGreaterThan(20);

    const parsed = parseMeshPairingDeepLink(builtTs.deepLink);
    expect(parsed).toEqual({
      ok: true,
      addr: "https://100.88.12.4:47821",
      host: "100.88.12.4",
      port: 47821,
      fp: VALID_FP,
      token: "482913",
      mesh: "tailscale",
      isMagicDns: false,
    });

    // MagicDNS deep link also works when 64-hex pin is provided
    const builtDns = buildMeshPairingDeepLink({
      addr: "https://desktop.tail42ab.ts.net:47821",
      certFingerprintSha256: VALID_FP,
      token: "918273",
      mesh: "tailscale",
    });
    expect(builtDns.ok).toBe(true);
    if (builtDns.ok) {
      const parsedDns = parseMeshPairingDeepLink(builtDns.deepLink);
      expect(parsedDns).toMatchObject({ ok: true, isMagicDns: true, fp: VALID_FP });
    }

    // WireGuard IPv4 & IPv6 ULA
    const builtWg = buildMeshPairingDeepLink({
      addr: "https://10.66.66.1:47821",
      certFingerprintSha256: VALID_FP,
      token: "112233",
      mesh: "wireguard",
    });
    expect(builtWg.ok).toBe(true);

    // Reject unpinned deep links, long-lived tokens, and extra URI parts (path/userinfo/port)
    expect(
      parseMeshPairingDeepLink(
        "astranavi://pair-mesh?addr=https%3A%2F%2F100.88.12.4%3A47821&token=482913&mesh=tailscale",
      ),
    ).toMatchObject({ ok: false, code: "missing-cert-fingerprint" });

    expect(
      parseMeshPairingDeepLink(
        `astranavi://pair-mesh?addr=${encodeURIComponent("https://100.88.12.4:47821")}&fp=${VALID_FP}&token=astra_tok_longlivedsecret1234567890&mesh=tailscale`,
      ),
    ).toMatchObject({ ok: false, code: "invalid-token" });

    expect(
      parseMeshPairingDeepLink(
        `astranavi://pair-mesh?addr=${encodeURIComponent("https://100.88.12.4:47821")}&fp=${VALID_FP}&token=Bearer_secret123456&mesh=tailscale`,
      ),
    ).toMatchObject({ ok: false, code: "invalid-token" });

    expect(
      parseMeshPairingDeepLink(
        `astranavi://user@pair-mesh/extra?addr=${encodeURIComponent("https://100.88.12.4:47821")}&fp=${VALID_FP}&token=482913&mesh=tailscale`,
      ),
    ).toMatchObject({ ok: false, code: "forbidden-url-parts" });

    expect(
      buildMeshPairingDeepLink({
        addr: "https://100.88.12.4:47821",
        certFingerprintSha256: VALID_FP,
        token: "astra_tok_longlivedsecret1234567890",
        mesh: "tailscale",
      }),
    ).toMatchObject({ ok: false, code: "invalid-token" });
  });

  it("discovers local Tailscale & WireGuard interfaces with clean fallback when tailscale CLI is absent", async () => {
    const fakeNet = (): NodeJS.Dict<NetworkInterfaceInfo[]> => ({
      lo: [
        {
          address: "127.0.0.1",
          netmask: "255.0.0.0",
          family: "IPv4",
          mac: "00:00:00:00:00:00",
          internal: true,
          cidr: "127.0.0.1/8",
        },
      ],
      eth0: [
        {
          address: "203.0.113.45",
          netmask: "255.255.255.0",
          family: "IPv4",
          mac: "aa:bb:cc:dd:ee:01",
          internal: false,
          cidr: "203.0.113.45/24",
        },
      ],
      tailscale0: [
        {
          address: "100.101.202.5",
          netmask: "255.192.0.0",
          family: "IPv4",
          mac: "00:00:00:00:00:00",
          internal: false,
          cidr: "100.101.202.5/32",
        },
        {
          // Non-loopback IPv6 ULA on tailscale0 must NOT be recommended because Station.isAllowedClient rejects it
          address: "fd7a:115c:a1e0::1",
          netmask: "ffff:ffff:ffff:ffff::",
          family: "IPv6",
          mac: "00:00:00:00:00:00",
          internal: false,
          cidr: "fd7a:115c:a1e0::1/128",
          scopeid: 0,
        },
      ],
      wg0: [
        {
          address: "10.9.0.1",
          netmask: "255.255.255.0",
          family: "IPv4",
          mac: "00:00:00:00:00:00",
          internal: false,
          cidr: "10.9.0.1/24",
        },
      ],
    });

    const ifaces = inspectPrivateMeshInterfaces(fakeNet());
    expect(ifaces.map((i) => `${i.mesh}:${i.name}:${i.address}`)).toEqual([
      "tailscale:tailscale0:100.101.202.5",
      "wireguard:wg0:10.9.0.1",
    ]);

    const discovered = await discoverPrivateMesh({
      stationRunning: true,
      stationPort: 47821,
      certFingerprintSha256: VALID_FP_COLON,
      getNetworkInterfaces: fakeNet,
      probeTailscaleStatus: async () => ({
        installed: true,
        running: true,
        backendState: "Running",
        magicDnsHost: "pc.tail7788.ts.net",
        tailscaleIps: ["100.101.202.5"],
      }),
    });
    expect(discovered.detected).toBe(true);
    expect(discovered.certFingerprintSha256).toBe(VALID_FP);
    expect(discovered.recommendedEndpoints.map((e) => e.addr)).toEqual([
      "https://pc.tail7788.ts.net:47821",
      "https://100.101.202.5:47821",
      "https://10.9.0.1:47821",
    ]);
    // Every discovered endpoint MUST validate cleanly AND (when IP) pass Station.isAllowedClient
    for (const rec of discovered.recommendedEndpoints) {
      const checked = validatePrivateMeshEndpoint({
        addr: rec.addr,
        mesh: rec.mesh,
        certFingerprintSha256: discovered.certFingerprintSha256,
      });
      expect(checked.ok, rec.addr).toBe(true);
      if (!rec.isMagicDns) {
        expect(isAllowedClient(rec.host), rec.host).toBe(true);
      }
    }

    // Fallback when Tailscale CLI is not installed and no mesh interfaces exist
    const fallback = await discoverPrivateMesh({
      stationRunning: false,
      stationPort: null,
      getNetworkInterfaces: () => ({}),
      probeTailscaleStatus: async () => ({
        installed: false,
        running: false,
        backendState: null,
        magicDnsHost: null,
        tailscaleIps: [],
      }),
    });
    expect(fallback.detected).toBe(false);
    expect(fallback.tailscaleInstalled).toBe(false);
    expect(fallback.guidanceSteps.length).toBeGreaterThan(0);
  });

  it("allows valid *.ts.net Host headers on Station while rejecting arbitrary external hostnames", () => {
    expect(namesAnAddress("workstation.tail1234.ts.net:47821")).toBe(true);
    expect(namesAnAddress("100.88.12.4:47821")).toBe(true);
    expect(namesAnAddress("evil.example:47821")).toBe(false);
    expect(namesAnAddress("pc.ts.net.evil.example:47821")).toBe(false);
  });

  it("verifies supportBundle.ts cleanly redacts *.ts.net MagicDNS hostnames and 100.64.x.y CGNAT IPs", () => {
    const redaction = collectConfigRedactionLists({
      station: {
        tailscaleHostname: "captain-pc.tail9f3k.ts.net",
        tailscaleIp: "100.99.44.12",
      },
    });
    const bundle = buildRedactedSupportBundle({
      appVersion: "1.0.0-rc.1",
      edition: "community",
      platform: "linux",
      arch: "x64",
      nodeVersion: process.version,
      recentErrors: [
        "Failed connecting to https://captain-pc.tail9f3k.ts.net:47821/api/handoff/pending",
        "Fallback probe timed out on https://other-host.tail1234.ts.net:47821 and 100.64.22.99:47821",
      ],
      credentialLiterals: redaction.credentials,
      extraSecretLiterals: redaction.identifiers,
      mcpEnvLiterals: redaction.mcpCredentials,
    });
    const formatted = formatSupportBundleJson(bundle);
    expect(() => assertSupportBundleSafe(formatted)).not.toThrow();
    expect(formatted).not.toContain("captain-pc.tail9f3k.ts.net");
    expect(formatted).not.toContain("other-host.tail1234.ts.net");
    expect(formatted).not.toContain("100.99.44.12");
    expect(formatted).not.toContain("100.64.22.99");
  });

  it("mounts tailscaleMeshWizard with strictly textContent-only DOM (zero XSS sinks)", async () => {
    const wizardSrc = await readFile(
      join(import.meta.dirname, "..", "src", "renderer", "src", "settings", "tailscaleMeshWizard.ts"),
      "utf8",
    );
    expect(wizardSrc).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(/);
    expect(TAILSCALE_MESH_WIZARD_ROOT_ID).toBe("tailscale-mesh-wizard-root");

    // Minimal DOM harness verifying mount, discovery, validation, and XSS-safe rendering
    class MockEl {
      tagName: string;
      className = "";
      type = "";
      value = "";
      placeholder = "";
      hidden = false;
      disabled = false;
      dataset: Record<string, string> = {};
      children: MockEl[] = [];
      attrs = new Map<string, string>();
      listeners = new Map<string, (() => void)[]>();
      private _text = "";

      constructor(tag: string) {
        this.tagName = tag.toUpperCase();
      }
      get textContent(): string {
        return this._text + this.children.map((c) => c.textContent).join("");
      }
      set textContent(v: string) {
        this._text = v;
        this.children = [];
      }
      append(...nodes: MockEl[]): void {
        this.children.push(...nodes);
      }
      appendChild(node: MockEl): MockEl {
        this.children.push(node);
        return node;
      }
      setAttribute(k: string, v: string): void {
        this.attrs.set(k, v);
      }
      addEventListener(type: string, fn: () => void): void {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
      }
      removeEventListener(type: string, fn: () => void): void {
        this.listeners.set(
          type,
          (this.listeners.get(type) ?? []).filter((f) => f !== fn),
        );
      }
      click(): void {
        for (const fn of this.listeners.get("click") ?? []) fn();
      }
      find(predicate: (el: MockEl) => boolean): MockEl | null {
        if (predicate(this)) return this;
        for (const c of this.children) {
          const hit = c.find(predicate);
          if (hit) return hit;
        }
        return null;
      }
    }

    const mockDoc: WizardDomDocument = {
      createElement: (tag: string) => new MockEl(tag) as unknown as WizardDomElement,
      createElementNS: (_ns: string, tag: string) => new MockEl(tag) as unknown as WizardDomElement,
    };

    const container = new MockEl("div");
    const discovery: PrivateMeshDiscoveryResult = {
      detected: true,
      tailscaleInstalled: true,
      tailscaleRunning: true,
      tailscaleBackendState: "Running",
      magicDnsHost: "pc.tail1234.ts.net",
      stationRunning: true,
      stationPort: 47821,
      certFingerprintSha256: VALID_FP,
      interfaces: [
        { name: "tailscale0", mesh: "tailscale", address: "100.88.12.4", family: "IPv4" },
      ],
      recommendedEndpoints: [
        {
          mesh: "tailscale",
          label: "Tailscale (tailscale0: 100.88.12.4)",
          addr: "https://100.88.12.4:47821",
          host: "100.88.12.4",
          port: 47821,
          isMagicDns: false,
        },
      ],
      guidanceSteps: ["Step 1: Confirm Tailscale is running."],
    };

    const api: TailscaleMeshWizardApi = {
      discover: vi.fn(async () => discovery),
      validate: vi.fn(async (input) => validatePrivateMeshEndpoint(input)),
      createPairing: vi.fn(
        async ({ addr, mesh }: PrivateMeshPairingCreateRequest): Promise<PrivateMeshPairingCreateResult> => {
          const built = buildMeshPairingDeepLink({
            addr,
            certFingerprintSha256: VALID_FP,
            token: "654321",
            mesh,
          });
          if (!built.ok) return built;
          return {
            ok: true as const,
            deepLink: built.deepLink,
            qrMatrix: built.qrMatrix,
            normalizedAddr: built.normalizedAddr,
            certFingerprintSha256: built.certFingerprintSha256,
            mesh: built.mesh,
            code: "654321",
            expiresAt: Date.now() + 300_000,
          };
        },
      ),
    };

    const handle = mountTailscaleMeshWizard(
      container as unknown as WizardDomElement,
      api,
      mockDoc,
    );
    await handle.refresh();
    expect(api.discover).toHaveBeenCalled();

    const pairBtn = container.find((el) => el.dataset["action"] === "pair");
    expect(pairBtn).not.toBeNull();
    pairBtn?.click();
    await Promise.resolve();
    await Promise.resolve();

    const linkPre = container.find((el) => el.className === "mesh-wizard-link");
    expect(linkPre?.textContent).toContain("astranavi://pair-mesh?addr=");
    expect(linkPre?.textContent).toContain(`&fp=${VALID_FP}`);
    expect(TAILSCALE_MESH_IPC.createPairing).toBe("tailscale-mesh:create-pairing");

    handle.unmount();
    expect(container.children).toEqual([]);
  });

  it("registers trusted-window Tailscale Mesh IPC handlers cleanly and fails closed on untrusted/unpinned inputs", async () => {
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    vi.resetModules();
    vi.doMock("electron", () => ({
      ipcMain: {
        handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
          handlers.set(channel, fn);
        },
      },
    }));

    const { registerTailscaleMeshIpc } = await import("../src/main/tailscaleMeshIpc.ts");
    let trusted = true;
    let running = true;
    registerTailscaleMeshIpc({
      station: () => ({
        running,
        port: 47821,
        fingerprint: () => VALID_FP_COLON,
        beginPairing: () => ({ code: "739104", expiresAt: Date.now() + 300_000 }),
      }),
      fromTrustedWindow: () => trusted,
      discoverOverride: async (opts) => ({
        detected: true,
        tailscaleInstalled: true,
        tailscaleRunning: true,
        tailscaleBackendState: "Running",
        magicDnsHost: "pc.tail1234.ts.net",
        stationRunning: opts?.stationRunning ?? false,
        stationPort: opts?.stationPort ?? null,
        certFingerprintSha256: normalizeCertFingerprintSha256(opts?.certFingerprintSha256),
        interfaces: [],
        recommendedEndpoints: [],
        guidanceSteps: [],
      }),
    });

    const discoverFn = handlers.get(TAILSCALE_MESH_IPC.discover);
    const validateFn = handlers.get(TAILSCALE_MESH_IPC.validate);
    const pairFn = handlers.get(TAILSCALE_MESH_IPC.createPairing);
    if (!discoverFn || !validateFn || !pairFn) {
      throw new Error("expected all Tailscale Mesh IPC handlers to be registered");
    }

    // Untrusted renderer event rejected
    trusted = false;
    await expect(discoverFn({})).rejects.toThrow(/Not allowed/);
    expect(() => validateFn({}, { addr: "https://100.88.12.4:47821" })).toThrow(/Not allowed/);

    // Trusted renderer: unpinned 100.64.x.y rejected fail-closed
    trusted = true;
    expect(validateFn({}, { addr: "https://100.88.12.4:47821" })).toMatchObject({
      ok: false,
      code: "missing-cert-fingerprint",
    });

    // Valid pinned pairing creates astranavi://pair-mesh link with 64-hex fp + one-time 6-digit code
    const created = pairFn({}, { addr: "https://100.88.12.4:47821", mesh: "tailscale" }) as Record<
      string,
      unknown
    >;
    expect(created["ok"]).toBe(true);
    expect(String(created["deepLink"])).toContain("astranavi://pair-mesh?");
    expect(String(created["deepLink"])).toContain(`fp=${VALID_FP}`);
    expect(String(created["deepLink"])).toContain("token=739104");

    // Offline station rejected cleanly
    running = false;
    expect(pairFn({}, { addr: "https://100.88.12.4:47821", mesh: "tailscale" })).toMatchObject({
      ok: false,
      code: "station-offline",
    });

    vi.doUnmock("electron");
  });
});
