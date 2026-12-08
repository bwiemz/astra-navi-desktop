import { readFile } from "node:fs/promises";
import type { NetworkInterfaceInfo } from "node:os";
import { join } from "node:path";
import { Window } from "happy-dom";
import { describe, expect, it, vi } from "vitest";
import {
  buildMeshPairingDeepLink,
  discoverPrivateMesh,
  inspectPrivateMeshInterfaces,
  isPrivateUlaIpv6,
  isStrictTailscaleIp,
  isTailscaleCgnatIpv4,
  isTailscaleIpv6,
  isTailscaleMagicDnsHost,
  isWireGuardPrivateIp,
  normalizeCertFingerprintSha256,
  parseMeshPairingDeepLink,
  resolvePinnedTailscaleTarget,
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
  COMPANION_PARITY_PLATFORMS,
  generateMeshQrMatrix,
  maskMeshDeepLinkToken,
  mountTailscaleMeshWizard,
  type MeshQrMatrix,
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

    expect(isTailscaleIpv6("fd7a:115c:a1e0::1")).toBe(true);
    expect(isTailscaleIpv6("fd12:3456::1")).toBe(false);
    expect(isTailscaleIpv6("fe80::1")).toBe(false);
    expect(isTailscaleIpv6("ff02::1")).toBe(false);
    expect(isTailscaleIpv6("2001:4860:4860::8888")).toBe(false);

    expect(isPrivateUlaIpv6("fd7a:115c:a1e0::1")).toBe(true);
    expect(isPrivateUlaIpv6("fd12:3456::1")).toBe(true);
    expect(isPrivateUlaIpv6("fc00::1")).toBe(true);
    expect(isPrivateUlaIpv6("fe80::1")).toBe(false);
    expect(isPrivateUlaIpv6("ff02::1")).toBe(false);
    expect(isPrivateUlaIpv6("2001:4860:4860::8888")).toBe(false);

    expect(isWireGuardPrivateIp("10.8.0.2")).toBe(true);
    expect(isWireGuardPrivateIp("172.20.0.5")).toBe(true);
    expect(isWireGuardPrivateIp("192.168.50.10")).toBe(true);
    expect(isWireGuardPrivateIp("::1")).toBe(true);
    expect(isWireGuardPrivateIp("fd7a:115c:a1e0::1")).toBe(true);
    expect(isWireGuardPrivateIp("fd12:3456::1")).toBe(true);
    expect(isWireGuardPrivateIp("fe80::1")).toBe(false);
    expect(isWireGuardPrivateIp("ff02::1")).toBe(false);
    expect(isWireGuardPrivateIp("169.254.1.1")).toBe(false);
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
          // Tailscale IPv6 (fd7a:115c:a1e0::/48) IS supported and aligned with Station.isAllowedClient
          address: "fd7a:115c:a1e0::1",
          netmask: "ffff:ffff:ffff:ffff::",
          family: "IPv6",
          mac: "00:00:00:00:00:00",
          internal: false,
          cidr: "fd7a:115c:a1e0::1/128",
          scopeid: 0,
        },
        {
          // Link-local IPv6 (fe80::/10) must NEVER be recommended
          address: "fe80::1",
          netmask: "ffff:ffff:ffff:ffff::",
          family: "IPv6",
          mac: "00:00:00:00:00:00",
          internal: false,
          cidr: "fe80::1/64",
          scopeid: 1,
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
      "tailscale:tailscale0:fd7a:115c:a1e0::1",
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
        tailscaleIps: ["100.101.202.5", "fd7a:115c:a1e0::1"],
      }),
    });
    expect(discovered.detected).toBe(true);
    expect(discovered.certFingerprintSha256).toBe(VALID_FP);
    expect(discovered.recommendedEndpoints.map((e) => e.addr)).toEqual([
      "https://pc.tail7788.ts.net:47821",
      "https://100.101.202.5:47821",
      "https://[fd7a:115c:a1e0::1]:47821",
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

  it("generates mathematically valid ISO/IEC 18004 QR matrices (V1-10, ECC L & M) with 0 RS syndrome and exact payload round-trip", () => {
    const GF_EXP = new Uint8Array(512);
    const GF_LOG = new Uint8Array(256);
    let x = 1;
    for (let i = 0; i < 255; i += 1) {
      GF_EXP[i] = x;
      GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255] ?? 0;
    const gfMul = (a: number, b: number): number =>
      a === 0 || b === 0 ? 0 : (GF_EXP[((GF_LOG[a] ?? 0) + (GF_LOG[b] ?? 0)) % 255] ?? 0);

    const alignmentByVersion: Record<number, readonly number[]> = {
      1: [],
      2: [6, 18],
      3: [6, 22],
      4: [6, 26],
      5: [6, 30],
      6: [6, 34],
      7: [6, 22, 38],
      8: [6, 24, 42],
      9: [6, 26, 46],
      10: [6, 28, 50],
    };

    const blockLayout: Record<string, { g1b: number; g1d: number; g2b: number; g2d: number; ecc: number }> = {
      "1-L": { g1b: 1, g1d: 19, g2b: 0, g2d: 0, ecc: 7 },
      "1-M": { g1b: 1, g1d: 16, g2b: 0, g2d: 0, ecc: 10 },
      "2-L": { g1b: 1, g1d: 34, g2b: 0, g2d: 0, ecc: 10 },
      "2-M": { g1b: 1, g1d: 28, g2b: 0, g2d: 0, ecc: 16 },
      "3-L": { g1b: 1, g1d: 55, g2b: 0, g2d: 0, ecc: 15 },
      "3-M": { g1b: 1, g1d: 44, g2b: 0, g2d: 0, ecc: 26 },
      "4-L": { g1b: 1, g1d: 80, g2b: 0, g2d: 0, ecc: 20 },
      "4-M": { g1b: 2, g1d: 32, g2b: 0, g2d: 0, ecc: 18 },
      "5-L": { g1b: 1, g1d: 108, g2b: 0, g2d: 0, ecc: 26 },
      "5-M": { g1b: 2, g1d: 43, g2b: 0, g2d: 0, ecc: 24 },
      "6-L": { g1b: 2, g1d: 68, g2b: 0, g2d: 0, ecc: 18 },
      "6-M": { g1b: 4, g1d: 27, g2b: 0, g2d: 0, ecc: 16 },
      "7-L": { g1b: 2, g1d: 78, g2b: 0, g2d: 0, ecc: 20 },
      "7-M": { g1b: 4, g1d: 31, g2b: 0, g2d: 0, ecc: 18 },
      "8-L": { g1b: 2, g1d: 97, g2b: 0, g2d: 0, ecc: 24 },
      "8-M": { g1b: 2, g1d: 38, g2b: 2, g2d: 39, ecc: 22 },
      "9-L": { g1b: 2, g1d: 116, g2b: 0, g2d: 0, ecc: 30 },
      "9-M": { g1b: 3, g1d: 36, g2b: 2, g2d: 37, ecc: 22 },
      "10-L": { g1b: 2, g1d: 68, g2b: 2, g2d: 69, ecc: 18 },
      "10-M": { g1b: 4, g1d: 43, g2b: 1, g2d: 44, ecc: 26 },
    };

    const maskFn = (mask: number, r: number, c: number): boolean => {
      switch (mask) {
        case 0: return (r + c) % 2 === 0;
        case 1: return r % 2 === 0;
        case 2: return c % 3 === 0;
        case 3: return (r + c) % 3 === 0;
        case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
        case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
        case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
        default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
      }
    };

    const verifyAndDecode = (matrix: MeshQrMatrix): string => {
      const n = matrix.size;
      expect(n).toBe(17 + 4 * matrix.version);

      // 1. Verify 7x7 finder patterns at all 3 corners
      for (const [r0, c0] of [[0, 0], [0, n - 7], [n - 7, 0]] as const) {
        for (let r = 0; r < 7; r += 1) {
          for (let c = 0; c < 7; c += 1) {
            const want = r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4);
            expect(matrix.modules[r0 + r]?.[c0 + c]).toBe(want);
          }
        }
      }
      // 2. Verify timing patterns & dark module
      for (let i = 8; i < n - 8; i += 1) {
        expect(matrix.modules[6]?.[i]).toBe(i % 2 === 0);
        expect(matrix.modules[i]?.[6]).toBe(i % 2 === 0);
      }
      expect(matrix.modules[n - 8]?.[8]).toBe(true);

      // 3. Read both format copies in ISO/IEC 18004 Figure 25 order and verify BCH + identical copies
      let fmt1 = 0;
      for (let i = 0; i <= 5; i += 1) if (matrix.modules[i]?.[8]) fmt1 |= 1 << i;
      if (matrix.modules[7]?.[8]) fmt1 |= 1 << 6;
      if (matrix.modules[8]?.[8]) fmt1 |= 1 << 7;
      if (matrix.modules[8]?.[7]) fmt1 |= 1 << 8;
      for (let i = 9; i < 15; i += 1) if (matrix.modules[8]?.[14 - i]) fmt1 |= 1 << i;

      let fmt2 = 0;
      for (let i = 0; i < 8; i += 1) if (matrix.modules[8]?.[n - 1 - i]) fmt2 |= 1 << i;
      for (let i = 8; i < 15; i += 1) if (matrix.modules[n - 15 + i]?.[8]) fmt2 |= 1 << i;
      expect(fmt1).toBe(fmt2);

      const unmaskedFmt = fmt1 ^ 0x5412;
      let fmtRem = unmaskedFmt;
      for (let i = 14; i >= 10; i -= 1) if ((fmtRem >>> i) & 1) fmtRem ^= 0x537 << (i - 10);
      expect(fmtRem).toBe(0);
      const ecBits = (unmaskedFmt >>> 13) & 0b11;
      const mask = (unmaskedFmt >>> 10) & 0b111;
      expect(ecBits).toBe(matrix.eccLevel === "L" ? 0b01 : 0b00);
      expect(mask).toBe(matrix.mask);

      // 4. Mark function cells, read zig-zag unmasked bits, de-interleave, check RS syndrome === 0
      const func: boolean[][] = Array.from({ length: n }, () => Array<boolean>(n).fill(false));
      const markRect = (r0: number, c0: number, h: number, w: number): void => {
        for (let r = r0; r < r0 + h; r += 1) {
          for (let c = c0; c < c0 + w; c += 1) {
            if (r >= 0 && r < n && c >= 0 && c < n) {
              const row = func[r];
              if (row) row[c] = true;
            }
          }
        }
      };
      markRect(0, 0, 9, 9);
      markRect(0, n - 8, 9, 8);
      markRect(n - 8, 0, 8, 9);
      for (let i = 0; i < n; i += 1) {
        if (func[6]) func[6][i] = true;
        const row = func[i];
        if (row) row[6] = true;
      }
      for (const ar of alignmentByVersion[matrix.version] ?? []) {
        for (const ac of alignmentByVersion[matrix.version] ?? []) {
          if (func[ar]?.[ac]) continue;
          markRect(ar - 2, ac - 2, 5, 5);
        }
      }
      if (matrix.version >= 7) {
        markRect(0, n - 11, 6, 3);
        markRect(n - 11, 0, 3, 6);
      }

      const layout = blockLayout[`${matrix.version}-${matrix.eccLevel}`];
      if (!layout) throw new Error(`missing layout for ${matrix.version}-${matrix.eccLevel}`);
      const totalCodewords = layout.g1b * (layout.g1d + layout.ecc) + layout.g2b * (layout.g2d + layout.ecc);
      const rawBits: number[] = [];
      for (let right = n - 1; right >= 1; right -= 2) {
        if (right === 6) right = 5;
        const upward = ((n - 1 - right) >> 1) % 2 === 0;
        for (let step = 0; step < n; step += 1) {
          const r = upward ? n - 1 - step : step;
          for (const c of [right, right - 1]) {
            if (func[r]?.[c]) continue;
            const bit = Boolean(matrix.modules[r]?.[c]) !== maskFn(mask, r, c);
            rawBits.push(bit ? 1 : 0);
          }
        }
      }
      const codewords: number[] = [];
      for (let i = 0; i < totalCodewords; i += 1) {
        let b = 0;
        for (let k = 0; k < 8; k += 1) b = (b << 1) | (rawBits[i * 8 + k] ?? 0);
        codewords.push(b);
      }

      const dataBlocks: number[][] = [];
      const eccBlocks: number[][] = [];
      const blockCount = layout.g1b + layout.g2b;
      for (let i = 0; i < blockCount; i += 1) {
        dataBlocks.push([]);
        eccBlocks.push([]);
      }
      let idx = 0;
      const maxD = Math.max(layout.g1d, layout.g2d);
      for (let col = 0; col < maxD; col += 1) {
        for (let b = 0; b < blockCount; b += 1) {
          const cap = b < layout.g1b ? layout.g1d : layout.g2d;
          if (col < cap) {
            dataBlocks[b]?.push(codewords[idx] ?? 0);
            idx += 1;
          }
        }
      }
      for (let col = 0; col < layout.ecc; col += 1) {
        for (let b = 0; b < blockCount; b += 1) {
          eccBlocks[b]?.push(codewords[idx] ?? 0);
          idx += 1;
        }
      }
      // Verify every block's Reed-Solomon syndromes equal 0 at alpha^0 .. alpha^(ecc-1)
      for (let b = 0; b < blockCount; b += 1) {
        const cw = [...(dataBlocks[b] ?? []), ...(eccBlocks[b] ?? [])];
        for (let s = 0; s < layout.ecc; s += 1) {
          const root = GF_EXP[s] ?? 1;
          let acc = 0;
          for (const coef of cw) acc = gfMul(acc, root) ^ coef;
          expect(acc, `RS syndrome s=${s} on block ${b}`).toBe(0);
        }
      }

      const dataStream = dataBlocks.flat();
      let bitCursor = 0;
      const readBits = (count: number): number => {
        let out = 0;
        for (let k = 0; k < count; k += 1) {
          const byte = dataStream[bitCursor >> 3] ?? 0;
          out = (out << 1) | ((byte >>> (7 - (bitCursor & 7))) & 1);
          bitCursor += 1;
        }
        return out;
      };
      expect(readBits(4)).toBe(0b0100); // Byte mode
      const byteLen = readBits(matrix.version <= 9 ? 8 : 16);
      const outBytes = new Uint8Array(byteLen);
      for (let i = 0; i < byteLen; i += 1) outBytes[i] = readBits(8);
      return new TextDecoder().decode(outBytes);
    };

    const shortUri = "astranavi://hi";
    const meshUri =
      `astranavi://pair-mesh?addr=${encodeURIComponent("https://captain-pc.tail1234.ts.net:47821")}` +
      `&fp=${VALID_FP}&token=654321&mesh=tailscale`;
    const longUri =
      `astranavi://pair-mesh?addr=${encodeURIComponent("https://very-long-workstation-hostname-for-v10.tail1234567890abcdef.ts.net:47821")}` +
      `&fp=${VALID_FP}&token=OneTimeToken_1234567890_ABCDEF_9876543210&mesh=tailscale`;

    for (const [payload, ecc] of [
      [shortUri, "M"],
      [shortUri, "L"],
      [meshUri, "M"],
      [meshUri, "L"],
      [longUri, "M"],
      [longUri, "L"],
    ] as const) {
      const mat = generateMeshQrMatrix(payload, ecc);
      expect(mat.version).toBeGreaterThanOrEqual(1);
      expect(mat.version).toBeLessThanOrEqual(10);
      expect(verifyAndDecode(mat)).toBe(payload);
    }
  });

  it("mounts #tailscale-mesh-wizard-root in live happy-dom with 5-platform parity strip, scannable <svg>+<rect> QR, masked/expiring token, and zero innerHTML", async () => {
    vi.useFakeTimers();
    const win = new Window();
    try {
      const doc = win.document;
      const rootEl = doc.createElement("div");
      rootEl.id = TAILSCALE_MESH_WIZARD_ROOT_ID;
      doc.body.appendChild(rootEl);

      const copied: string[] = [];
      const origNavigator = globalThis.navigator;
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: {
          clipboard: {
            writeText: async (value: string) => {
              copied.push(value);
            },
          },
        },
      });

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

      const validateCalls: unknown[] = [];
      const expiresAt = Date.now() + 60_000;
      const api: TailscaleMeshWizardApi = {
        discover: vi.fn(async () => discovery),
        validate: vi.fn(async (input) => {
          validateCalls.push(input);
          return validatePrivateMeshEndpoint({
            ...input,
            certFingerprintSha256: input.certFingerprintSha256 || VALID_FP,
          });
        }),
        createPairing: vi.fn(
          async ({ addr, mesh }: PrivateMeshPairingCreateRequest): Promise<PrivateMeshPairingCreateResult> => {
            const built = buildMeshPairingDeepLink({
              addr,
              certFingerprintSha256: VALID_FP,
              token: "847291",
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
              code: "847291",
              expiresAt,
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
          pairedDevices: [
            { name: "Pixel 9 Pro", role: "owner", certPinned: true, lastSeenAt: "just now" },
          ],
        },
      );

      // 1. autoDiscover: false does NOT call api.discover() on mount
      expect(api.discover).not.toHaveBeenCalled();

      // 2. Multi-Device Parity Matrix renders all 5 companion platforms + capabilities + paired device
      const parityCards = rootEl.querySelectorAll(".mesh-parity-card");
      expect(parityCards.length).toBe(COMPANION_PARITY_PLATFORMS.length);
      expect(parityCards.length).toBe(5);
      const parityText = rootEl.textContent ?? "";
      for (const expectedText of [
        "Android",
        "Wear OS",
        "iOS",
        "watchOS",
        "Station PWA",
        "TLS Pinning",
        "Biometric Step-Up <= 5m",
        "/api/handoff",
        "Hybrid Recovery",
        "Offline SmolLM2-135M",
        "ANCS Notifications",
        "Pixel 9 Pro",
      ]) {
        expect(parityText).toContain(expectedText);
      }

      // 3. Pre-scan Validate sends useStationFingerprint: true
      const addrInput = rootEl.querySelector("input") as unknown as { value: string } | null;
      const validateBtn = rootEl.querySelector('[data-action="validate"]') as unknown as {
        click(): void;
      } | null;
      expect(addrInput).not.toBeNull();
      expect(validateBtn).not.toBeNull();
      if (addrInput) addrInput.value = "https://captain-pc.tail9a2b.ts.net:47821";
      validateBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
      expect(validateCalls[0]).toMatchObject({
        addr: "https://captain-pc.tail9a2b.ts.net:47821",
        mesh: "tailscale",
        useStationFingerprint: true,
      });

      // 4. Generate Pair Link renders scannable <svg>+<rect> QR, masked URI, fingerprint badge, copy & expiry
      const pairBtn = rootEl.querySelector('[data-action="pair"]') as unknown as { click(): void } | null;
      expect(pairBtn).not.toBeNull();
      pairBtn?.click();
      await Promise.resolve();
      await Promise.resolve();

      const svg = rootEl.querySelector(".mesh-wizard-qr svg");
      expect(svg).not.toBeNull();
      expect(svg?.querySelectorAll("path").length).toBe(0);
      const bgRect = svg?.querySelector('rect[data-qr-bg="1"]');
      expect(bgRect).not.toBeNull();
      const moduleRects = svg?.querySelectorAll('rect[data-qr-module="1"]') ?? [];
      expect(moduleRects.length).toBeGreaterThan(200);

      // Reconstruct dark coordinate set directly from rendered <rect x="..." y="..."> and verify 3 7x7 finder patterns!
      const qrSize = Number(svg?.getAttribute("data-qr-size") ?? "0");
      expect(qrSize).toBeGreaterThanOrEqual(21);
      const darkCoords = new Set<string>();
      for (const rect of moduleRects) {
        expect(rect.getAttribute("width")).toBe("1");
        expect(rect.getAttribute("height")).toBe("1");
        darkCoords.add(`${rect.getAttribute("x")},${rect.getAttribute("y")}`);
      }
      const quiet = 4;
      for (const [r0, c0] of [[0, 0], [0, qrSize - 7], [qrSize - 7, 0]] as const) {
        for (let r = 0; r < 7; r += 1) {
          for (let c = 0; c < 7; c += 1) {
            const want = r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4);
            expect(darkCoords.has(`${c0 + c + quiet},${r0 + r + quiet}`)).toBe(want);
          }
        }
      }

      // Human-verifiable truncated 64-hex SHA-256 fingerprint badge is displayed
      const fpBadge = rootEl.querySelector('[data-role="fingerprint-badge"]');
      expect(fpBadge?.textContent).toContain(`${VALID_FP.slice(0, 12)}…${VALID_FP.slice(-12)}`);

      // One-time token is masked by default in visible deep-link text, revealed only on toggle, copied cleanly via button
      const linkPre = rootEl.querySelector(".mesh-wizard-link");
      expect(linkPre?.textContent).toContain("astranavi://pair-mesh?addr=");
      expect(linkPre?.textContent).toContain(`&fp=${VALID_FP}`);
      expect(linkPre?.textContent).toContain("&token=••••••");
      expect(linkPre?.textContent).not.toContain("847291");
      expect(maskMeshDeepLinkToken("astranavi://pair-mesh?addr=x&token=847291&mesh=tailscale")).toBe(
        "astranavi://pair-mesh?addr=x&token=••••••&mesh=tailscale",
      );

      const copyBtn = rootEl.querySelector('[data-action="copy-link"]') as unknown as {
        click(): void;
      } | null;
      copyBtn?.click();
      await Promise.resolve();
      expect(copied).toHaveLength(1);
      expect(copied[0]).toContain("token=847291");

      const toggleBtn = rootEl.querySelector('[data-action="toggle-token"]') as unknown as {
        click(): void;
      } | null;
      toggleBtn?.click();
      expect(linkPre?.textContent).toContain("token=847291");
      toggleBtn?.click();
      expect(linkPre?.textContent).not.toContain("847291");

      // Automatic expiry clears QR SVG and token cleanly!
      vi.advanceTimersByTime(61_000);
      expect(rootEl.querySelector(".mesh-wizard-qr svg")).toBeNull();
      expect(rootEl.querySelector(".mesh-wizard-link")?.textContent).toBe("");

      handle.unmount();
      expect(rootEl.children.length).toBe(0);
      Object.defineProperty(globalThis, "navigator", { configurable: true, value: origNavigator });
    } finally {
      await win.happyDOM.close();
      vi.useRealTimers();
    }
  });

  it("enforces strict Tailscale overlay IP verification & TOCTOU-free pinned lookup in resolvePinnedTailscaleTarget", async () => {
    expect(isStrictTailscaleIp("100.64.10.20")).toBe(true);
    expect(isStrictTailscaleIp("fd7a:115c:a1e0::5")).toBe(true);
    expect(isStrictTailscaleIp("192.168.1.5")).toBe(false);
    expect(isStrictTailscaleIp("127.0.0.1")).toBe(false);
    expect(isStrictTailscaleIp("169.254.169.254")).toBe(false);
    expect(isStrictTailscaleIp("fe80::1")).toBe(false);
    expect(isStrictTailscaleIp("199.38.181.239")).toBe(false);

    await expect(
      resolvePinnedTailscaleTarget("https://pc.tail9f3k.ts.net:47821", VALID_FP, {
        lookupAll: async () => [
          { address: "100.64.10.20", family: 4 },
          { address: "169.254.169.254", family: 4 },
        ],
      }),
    ).rejects.toThrow(/Refused Tailscale/i);

    const pinned = await resolvePinnedTailscaleTarget("https://pc.tail9f3k.ts.net:47821", VALID_FP, {
      lookupAll: async () => [{ address: "100.64.10.20", family: 4 }],
    });
    expect(pinned.primaryAddress).toBe("100.64.10.20");
    expect(pinned.certFingerprintSha256).toBe(VALID_FP);
  });
});
