import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Window } from "happy-dom";
import { describe, expect, it, vi } from "vitest";
import {
  buildMeshPairingDeepLink,
  validatePrivateMeshEndpoint,
} from "../src/core/tailscaleMesh.ts";
import {
  TAILSCALE_MESH_WIZARD_ROOT_ID,
  type PrivateMeshDiscoveryResult,
  type PrivateMeshPairingCreateRequest,
  type PrivateMeshPairingCreateResult,
} from "../src/shared/tailscaleMesh.ts";
import {
  COMPANION_PARITY_PLATFORMS,
  formatTruncatedCertPin,
  mountTailscaleMeshWizard,
  type ExtendedTailscaleMeshWizardApi,
  type TrustLedgerDeviceEntry,
  type WizardDomDocument,
  type WizardDomElement,
} from "../src/renderer/src/settings/tailscaleMeshWizard.ts";

const VALID_FP = "A1B2C3D4E5F60718293A4B5C6D7E8F90A1B2C3D4E5F60718293A4B5C6D7E8F90";
const PHONE_PIN = "11223344556677889900AABBCCDDEEFF11223344556677889900AABBCCDDEEFF";
const WATCH_PIN = "AABBCCDDEEFF00112233445566778899AABBCCDDEEFF00112233445566778899";
const LAPTOP_PIN = "00112233445566778899AABBCCDDEEFF00112233445566778899AABBCCDDEEFF";
const GPU_PIN = "FFEEDDCCBBAA99887766554433221100FFEEDDCCBBAA99887766554433221100";

function makeMockApi(): {
  api: ExtendedTailscaleMeshWizardApi;
  validateCalls: unknown[];
} {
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
  const api: ExtendedTailscaleMeshWizardApi = {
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
          token: "918273",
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
          code: "918273",
          expiresAt: Date.now() + 120_000,
        };
      },
    ),
  };

  return { api, validateCalls };
}

describe("Phase 4 C-2: Unified Trust Ledger & One-Tap Revoke Everywhere in #tailscale-mesh-wizard-root", () => {
  it("contains strictly zero unsafe DOM HTML sinks in tailscaleMeshWizard.ts", async () => {
    const src = await readFile(
      join(import.meta.dirname, "..", "src", "renderer", "src", "settings", "tailscaleMeshWizard.ts"),
      "utf8",
    );
    expect(src).not.toMatch(/\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval)\b/);
  });

  it("renders Phone, Watch, Laptop, and LAN GPU entries with truncated pins, active voice/SSE badges, One-Tap Revoke Everywhere, SVG QR, and 5-platform parity intact", async () => {
    const win = new Window();
    try {
      const doc = win.document;
      const rootEl = doc.createElement("div");
      rootEl.id = TAILSCALE_MESH_WIZARD_ROOT_ID;
      doc.body.appendChild(rootEl);

      const { api, validateCalls } = makeMockApi();
      const revokedCalls: Array<{ deviceId: string; reason?: string }> = [];
      const revokeEverywhere = vi.fn(async (deviceId: string, opts?: { reason?: string }) => {
        revokedCalls.push({ deviceId, reason: opts?.reason });
        return {
          ok: true,
          deviceId,
          elapsedMs: 9,
          droppedSseStreams: 2,
          droppedVoiceStreams: 1,
        };
      });

      const ledgerEntries: TrustLedgerDeviceEntry[] = [
        {
          id: "dev-phone-1",
          name: 'Pixel 9 Pro <img src=x onerror="alert(1)">',
          platform: "phone",
          role: "owner",
          transport: "tailscale",
          certSha256: PHONE_PIN,
          certPinned: true,
          lastSeenAt: "just now",
          activeVoiceStream: true,
          activeSseStreams: 2,
        },
        {
          id: "dev-watch-1",
          name: "Apple Watch Ultra",
          platform: "watch",
          role: "owner",
          transport: "lan",
          certSha256: WATCH_PIN,
          certPinned: true,
          lastSeenAt: "2m ago",
          activeVoiceStream: false,
          activeSseStreams: 1,
        },
        {
          id: "dev-laptop-1",
          name: "ThinkPad X1 Carbon",
          platform: "laptop",
          role: "owner",
          transport: "wireguard",
          certSha256: LAPTOP_PIN,
          certPinned: true,
          lastSeenAt: "10m ago",
          activeVoiceStream: false,
          activeSseStreams: 0,
        },
        {
          id: "dev-gpu-1",
          name: "RTX 4090 LAN GPU",
          platform: "lan-gpu",
          role: "peer",
          transport: "lan",
          certSha256: GPU_PIN,
          certPinned: true,
          lastSeenAt: "1m ago",
          activeVoiceStream: false,
          activeSseStreams: 0,
        },
      ];

      const handle = mountTailscaleMeshWizard(
        rootEl as unknown as WizardDomElement,
        api,
        doc as unknown as WizardDomDocument,
        {
          autoDiscover: false,
          trustLedgerDevices: ledgerEntries,
          revokeEverywhere,
        },
      );

      // 1. autoDiscover: false does NOT invoke api.discover() on mount.
      expect(api.discover).not.toHaveBeenCalled();

      // 2. Unified Trust Ledger renders all 4 device classes safely with zero injected DOM nodes.
      expect(rootEl.querySelectorAll("img").length).toBe(0);
      const ledgerRows = rootEl.querySelectorAll(".trust-ledger-row");
      expect(ledgerRows.length).toBe(4);

      const statusText = rootEl.querySelector('[data-role="trust-ledger-status"]')?.textContent ?? "";
      expect(statusText).toContain("4 trusted");
      expect(statusText).toContain("1 active voice");
      expect(statusText).toContain("3 active SSE");

      const phoneRow = rootEl.querySelector('[data-device-id="dev-phone-1"]');
      expect(phoneRow).not.toBeNull();
      expect(phoneRow?.querySelector('[data-role="platform-badge"]')?.textContent).toBe("Phone · owner");
      expect(phoneRow?.querySelector('[data-role="transport-badge"]')?.textContent).toBe("Tailscale");
      expect(phoneRow?.querySelector('[data-role="device-pin"]')?.textContent).toContain(
        formatTruncatedCertPin(PHONE_PIN),
      );
      expect(phoneRow?.querySelector('[data-role="device-pin"]')?.textContent).not.toContain(PHONE_PIN);
      expect(phoneRow?.querySelector('[data-role="live-badge"]')?.textContent).toBe("Live: Voice + 2 SSE");

      const watchRow = rootEl.querySelector('[data-device-id="dev-watch-1"]');
      expect(watchRow?.querySelector('[data-role="platform-badge"]')?.textContent).toBe("Watch · owner");
      expect(watchRow?.querySelector('[data-role="live-badge"]')?.textContent).toBe("Live: 1 SSE");

      const laptopRow = rootEl.querySelector('[data-device-id="dev-laptop-1"]');
      expect(laptopRow?.querySelector('[data-role="platform-badge"]')?.textContent).toBe("Laptop · owner");
      expect(laptopRow?.querySelector('[data-role="transport-badge"]')?.textContent).toBe("WireGuard");
      expect(laptopRow?.querySelector('[data-role="live-badge"]')?.textContent).toBe("Idle");

      const gpuRow = rootEl.querySelector('[data-device-id="dev-gpu-1"]');
      expect(gpuRow?.querySelector('[data-role="platform-badge"]')?.textContent).toBe("LAN GPU · peer");
      expect(gpuRow?.querySelector('[data-role="transport-badge"]')?.textContent).toBe("LAN");

      // 3. One-Tap "Revoke Everywhere" invokes callback, updates inline confirmation status, and removes the row.
      const revokeBtn = rootEl.querySelector(
        'button[data-action="revoke-everywhere"][data-device-id="dev-phone-1"]',
      ) as unknown as { click(): void } | null;
      expect(revokeBtn).not.toBeNull();
      revokeBtn?.click();
      await Promise.resolve();
      await Promise.resolve();

      expect(revokeEverywhere).toHaveBeenCalledTimes(1);
      expect(revokedCalls[0]).toEqual({
        deviceId: "dev-phone-1",
        reason: "owner-revoke-everywhere",
      });
      expect(rootEl.querySelectorAll(".trust-ledger-row").length).toBe(3);
      expect(rootEl.querySelector('[data-device-id="dev-phone-1"]')).toBeNull();
      const confirmText =
        rootEl.querySelector('[data-role="trust-ledger-confirm"]')?.textContent ?? "";
      expect(confirmText).toContain("Revoked");
      expect(confirmText).toContain("(9 ms)");
      expect(confirmText).toContain("active SSE/voice streams dropped");

      // 4. Existing 5-platform parity strip, pre-scan useStationFingerprint: true, and pure-TS SVG QR stay intact!
      expect(rootEl.querySelectorAll(".mesh-parity-card").length).toBe(COMPANION_PARITY_PLATFORMS.length);

      const addrInput = rootEl.querySelector("input") as unknown as { value: string } | null;
      const validateBtn = rootEl.querySelector('[data-action="validate"]') as unknown as {
        click(): void;
      } | null;
      expect(addrInput).not.toBeNull();
      if (addrInput) addrInput.value = "https://captain-pc.tail9a2b.ts.net:47821";
      validateBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
      expect(validateCalls[0]).toMatchObject({
        addr: "https://captain-pc.tail9a2b.ts.net:47821",
        mesh: "tailscale",
        useStationFingerprint: true,
      });

      const pairBtn = rootEl.querySelector('[data-action="pair"]') as unknown as { click(): void } | null;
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

  it("handles revoke failure gracefully without removing the device row", async () => {
    const win = new Window();
    try {
      const doc = win.document;
      const rootEl = doc.createElement("div");
      doc.body.appendChild(rootEl);

      const { api } = makeMockApi();
      const failingRevoke = vi.fn(async () => ({
        ok: false,
        deviceId: "dev-watch-fail",
        error: "station offline",
      }));

      const handle = mountTailscaleMeshWizard(
        rootEl as unknown as WizardDomElement,
        api,
        doc as unknown as WizardDomDocument,
        {
          autoDiscover: false,
          trustLedgerDevices: [
            {
              id: "dev-watch-fail",
              name: "Wear OS Watch",
              platform: "wear-os",
              role: "owner",
              transport: "lan",
              certSha256: WATCH_PIN,
              activeSseStreams: 1,
            },
          ],
          revokeEverywhere: failingRevoke,
        },
      );

      const btn = rootEl.querySelector(
        'button[data-action="revoke-everywhere"][data-device-id="dev-watch-fail"]',
      ) as unknown as { click(): void; disabled: boolean; textContent: string | null } | null;
      btn?.click();
      await Promise.resolve();
      await Promise.resolve();

      expect(failingRevoke).toHaveBeenCalledTimes(1);
      expect(rootEl.querySelectorAll(".trust-ledger-row").length).toBe(1);
      expect(btn?.disabled).toBe(false);
      expect(btn?.textContent).toBe("Revoke Everywhere");
      expect(rootEl.querySelector('[data-role="trust-ledger-confirm"]')?.textContent).toContain(
        "Revoke failed for Wear OS Watch: station offline",
      );

      handle.unmount();
    } finally {
      await win.happyDOM.close();
    }
  });
});
