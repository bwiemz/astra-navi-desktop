import { ipcMain } from "electron";
import {
  buildMeshPairingDeepLink,
  discoverPrivateMesh,
  normalizeCertFingerprintSha256,
  validatePrivateMeshEndpoint,
} from "../core/tailscaleMesh.ts";
import {
  TAILSCALE_MESH_IPC,
  type PrivateMeshDiscoveryResult,
  type PrivateMeshKind,
  type PrivateMeshPairingCreateResult,
  type PrivateMeshValidationResult,
} from "../shared/tailscaleMesh.ts";

/**
 * Trusted-window IPC wiring for Astra Navi's Guided Tailscale / WireGuard Private Mesh Wizard.
 *
 * Exposes read-only mesh discovery, strict fail-closed pinned-TLS validation, and one-time
 * pairing deep-link generation (`astranavi://pair-mesh?...`) without ever exposing long-lived
 * Bearer tokens or trusting raw 100.64.0.0/10 subnets without a 64-hex DER SHA-256 pin.
 */

export interface TailscaleMeshStationHandle {
  readonly running: boolean;
  readonly port: number;
  fingerprint(): string | null;
  beginPairing(): { code: string; expiresAt: number };
}

export interface TailscaleMeshIpcDeps {
  station(): TailscaleMeshStationHandle | null;
  fromTrustedWindow(event: Electron.IpcMainInvokeEvent): boolean;
  /** Optional override for read-only discovery in tests. */
  discoverOverride?: typeof discoverPrivateMesh;
}

function strField(raw: unknown, key: string, max = 512): string {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "";
  const val = (raw as Record<string, unknown>)[key];
  if (typeof val !== "string") return "";
  return val.trim().slice(0, max);
}

/**
 * Clean 2-line registration helper invoked by main process bootstrap without editing `src/main/index.ts`.
 */
export function registerTailscaleMeshIpc(deps: TailscaleMeshIpcDeps): void {
  const assertTrusted = (event: Electron.IpcMainInvokeEvent): void => {
    if (!deps.fromTrustedWindow(event)) {
      throw new Error("Not allowed from here.");
    }
  };

  ipcMain.handle(
    TAILSCALE_MESH_IPC.discover,
    async (event): Promise<PrivateMeshDiscoveryResult> => {
      assertTrusted(event);
      const station = deps.station();
      const discover = deps.discoverOverride ?? discoverPrivateMesh;
      return discover({
        stationRunning: station?.running ?? false,
        stationPort: station?.running ? station.port : null,
        certFingerprintSha256: station?.fingerprint() ?? null,
      });
    },
  );

  ipcMain.handle(
    TAILSCALE_MESH_IPC.validate,
    (event, raw: unknown = {}): PrivateMeshValidationResult => {
      assertTrusted(event);
      const station = deps.station();
      const addr = strField(raw, "addr", 512);
      const meshRaw = strField(raw, "mesh", 24).toLowerCase();
      const mesh: PrivateMeshKind | undefined =
        meshRaw === "tailscale" || meshRaw === "wireguard" ? meshRaw : undefined;
      // Caller-supplied fingerprint takes precedence so unpinned tests fail closed; falls back only
      // when caller explicitly passes `useStationFingerprint: true`.
      const hasExplicitFp =
        typeof raw === "object" &&
        raw !== null &&
        !Array.isArray(raw) &&
        "certFingerprintSha256" in (raw as Record<string, unknown>);
      const useStationFp =
        typeof raw === "object" &&
        raw !== null &&
        !Array.isArray(raw) &&
        (raw as Record<string, unknown>)["useStationFingerprint"] === true;
      const certFingerprintSha256 = hasExplicitFp
        ? strField(raw, "certFingerprintSha256", 128)
        : useStationFp
          ? (station?.fingerprint() ?? "")
          : "";
      return validatePrivateMeshEndpoint({ addr, certFingerprintSha256, mesh });
    },
  );

  ipcMain.handle(
    TAILSCALE_MESH_IPC.createPairing,
    (event, raw: unknown = {}): PrivateMeshPairingCreateResult => {
      assertTrusted(event);
      const station = deps.station();
      if (!station || !station.running) {
        return {
          ok: false,
          code: "station-offline",
          reason: "Switch on Astra Station in Settings -> Devices before creating a Private Mesh pairing link.",
        };
      }
      const fp = normalizeCertFingerprintSha256(station.fingerprint());
      if (!fp) {
        return {
          ok: false,
          code: "missing-cert-fingerprint",
          reason: "Station TLS certificate fingerprint is unavailable. Restart Station first.",
        };
      }
      const addr = strField(raw, "addr", 512);
      const meshRaw = strField(raw, "mesh", 24).toLowerCase();
      if (meshRaw !== "tailscale" && meshRaw !== "wireguard") {
        return {
          ok: false,
          code: "invalid-mesh-kind",
          reason: 'Choose either "tailscale" or "wireguard" mesh mode.',
        };
      }
      // Validate endpoint + 64-hex pin BEFORE opening a 5-min pairing window.
      const precheck = validatePrivateMeshEndpoint({
        addr,
        certFingerprintSha256: fp,
        mesh: meshRaw,
      });
      if (!precheck.ok) {
        return precheck;
      }
      const { code, expiresAt } = station.beginPairing();
      const built = buildMeshPairingDeepLink({
        addr: precheck.normalizedAddr,
        certFingerprintSha256: fp,
        token: code,
        mesh: precheck.mesh,
      });
      if (!built.ok) {
        return built;
      }
      return {
        ok: true,
        deepLink: built.deepLink,
        qrMatrix: built.qrMatrix,
        normalizedAddr: built.normalizedAddr,
        certFingerprintSha256: built.certFingerprintSha256,
        mesh: built.mesh,
        code,
        expiresAt,
      };
    },
  );
}
