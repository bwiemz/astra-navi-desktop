/**
 * Phone-client stand-in for the E2E suites: a TypeScript model of what the Android
 * (`phone-app/`) and iOS (`ios-app/`) companions do against her Station (private-LAN/pinned
 * target checks, the offline outbox, camera borrow, approval IDs). It is test code only: the
 * desktop never loads it, so it lives here rather than under `src/` (see
 * `tests/noUnreferencedModules.test.ts`). It implements `MobileRuntimeAdapter` from
 * `src/core/platform/adapter.ts` so the contract stays type-checked.
 */
import { randomUUID, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import type {
  MobileCameraRequest,
  MobileCameraResult,
  MobileDiscoveredStation,
  MobileOutboxEntry,
  MobilePermissionKind,
  MobilePermissionStatus,
  MobilePlatformCapabilities,
  MobilePlatformName,
  MobileRuntimeAdapter,
  MobileServiceState,
  MobileVoiceCapture,
} from "../../src/core/platform/adapter.ts";

const MAX_OUTBOX_ITEMS = 25;
const SHA256_HEX_RE = /^[0-9A-Fa-f]{64}$/;
const APPROVAL_ID_RE = /^[A-Za-z0-9_-]{16,40}$/;

/**
 * Validates that a Station target URL stays strictly on localhost or a private LAN / Tailscale
 * unicast network (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `*.local`),
 * explicitly blocking cloud metadata (`169.254.0.0/16`), unspecified (`0.0.0.0/8`), IETF protocol
 * (`192.0.0.0/24`), multicast/reserved (`>= 224.0.0.0`), and IPv6 link-local/multicast/mapped
 * metadata equivalents, and requiring HTTPS for all non-loopback hosts.
 */
export function isPrivateLanStationUrl(rawUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  if (url.username || url.password) return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/(?<!\.)\.+$/, "");
  if (!host || host.startsWith(".") || host.includes("..")) return false;

  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    const octets = [
      Number(ipv4Match[1]),
      Number(ipv4Match[2]),
      Number(ipv4Match[3]),
      Number(ipv4Match[4]),
    ];
    if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
    const a = octets[0] ?? -1;
    const b = octets[1] ?? -1;
    // Block unspecified (0/8), link-local/cloud metadata (169.254/16), IETF protocol (192.0.0/24),
    // and multicast/reserved (>= 224.0.0.0).
    if (a === 0 || (a === 169 && b === 254) || (a === 192 && b === 0) || a >= 224) {
      return false;
    }
    // Loopback (127.0.0.0/8) permits http: or https:
    if (a === 127) {
      return true;
    }
    if (url.protocol !== "https:") return false;
    // RFC 1918 (10/8, 172.16/12, 192.168/16) and CGNAT/Tailscale (100.64/10)
    return (
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }

  if (host.includes(":") || isIP(host) === 6) {
    // Only IPv6 loopback (::1) is allowed; fe80::, ff00::, ::, and ::ffff:169.254.* are blocked.
    return host === "::1";
  }

  if (host === "localhost") {
    return true;
  }
  if (url.protocol !== "https:") return false;
  return (
    (host.endsWith(".local") && host.length > ".local".length) ||
    (host.endsWith(".lan") && host.length > ".lan".length) ||
    (host.endsWith(".ts.net") && host.length > ".ts.net".length)
  );
}

export function isValidSha256Fingerprint(hex: string): boolean {
  return SHA256_HEX_RE.test(hex.trim());
}

export function isValidApprovalId(id: string): boolean {
  return APPROVAL_ID_RE.test(id.trim());
}

export interface MobileHostBridge {
  discoverStations?(): Promise<MobileDiscoveredStation[]>;
  checkPermission?(kind: MobilePermissionKind): Promise<MobilePermissionStatus>;
  requestPermission?(kind: MobilePermissionKind): Promise<MobilePermissionStatus>;
  biometricsAvailable?(): Promise<boolean>;
  hasSealedKey?(): Promise<boolean>;
  sealKey?(key: string): Promise<void>;
  unlock?(reason: string): Promise<{ ok: boolean; key?: string; error?: string }>;
  signApprovalChallenge?(
    digestHex: string,
    reason: string,
  ): Promise<{
    ok: boolean;
    signatureBase64?: string;
    attestationType: "biometric" | "pin";
    error?: string;
  }>;
  forgetKey?(): Promise<void>;
  cameraAvailable?(): Promise<boolean>;
  borrowCameraFrame?(req: MobileCameraRequest): Promise<MobileCameraResult>;
  voiceAvailable?(): Promise<boolean>;
  startVoice?(sampleRateHz: number): Promise<void>;
  stopVoice?(): Promise<MobileVoiceCapture | null>;
  cancelVoice?(): Promise<void>;
  isAlertPollingOn?(): Promise<boolean>;
  setAlertPolling?(enabled: boolean, alertToken?: string): Promise<void>;
  presentAlert?(alert: {
    id: string;
    title: string;
    body: string;
    approvalId?: string;
  }): Promise<void>;
  scheduleBackgroundPolling?(intervalMinutes: number): Promise<{
    scheduled: boolean;
    mechanism: "job_scheduler" | "bg_app_refresh" | "none";
  }>;
  cancelBackgroundPolling?(): Promise<void>;
  sendOutboxItem?(
    target: { baseUrl: string; bearerToken: string },
    entry: MobileOutboxEntry,
  ): Promise<boolean>;
}

export interface BridgeMobileRuntimeOptions {
  platform: MobilePlatformName;
  pairedStationId?: string | null;
  bridge?: MobileHostBridge;
  capabilities?: Partial<MobilePlatformCapabilities>;
}

/**
 * Bridge-backed `MobileRuntimeAdapter` unifying Android (`phone-app`) and iOS (`ios-app`)
 * device capabilities with deterministic fallbacks and LAN-only outbox enforcement.
 */
export class BridgeMobileRuntimeAdapter implements MobileRuntimeAdapter {
  readonly platform: MobilePlatformName;
  private readonly bridge: MobileHostBridge;
  private readonly caps: MobilePlatformCapabilities;
  private readonly pairedStationId: string | null;
  private outboxItems: MobileOutboxEntry[] = [];
  private pollingEnabled = false;
  private sealedKeyInMemory: string | null = null;
  private recordingVoice = false;

  constructor(options: BridgeMobileRuntimeOptions) {
    this.platform = options.platform;
    this.bridge = options.bridge ?? {};
    this.pairedStationId = options.pairedStationId ?? null;
    this.caps = {
      biometrics: options.capabilities?.biometrics ?? Boolean(this.bridge.unlock),
      cameraBorrow: options.capabilities?.cameraBorrow ?? Boolean(this.bridge.borrowCameraFrame),
      pushToTalk: options.capabilities?.pushToTalk ?? Boolean(this.bridge.startVoice),
      offlineOutbox: options.capabilities?.offlineOutbox ?? true,
      backgroundPolling:
        options.capabilities?.backgroundPolling ?? Boolean(this.bridge.scheduleBackgroundPolling),
      notifications: options.capabilities?.notifications ?? Boolean(this.bridge.presentAlert),
      mdnsDiscovery: options.capabilities?.mdnsDiscovery ?? Boolean(this.bridge.discoverStations),
    };
  }

  capabilities(): MobilePlatformCapabilities {
    return { ...this.caps };
  }

  readonly stationLink: MobileRuntimeAdapter["stationLink"] = {
    discoverStations: async () => {
      if (!this.bridge.discoverStations) return [];
      const found = await this.bridge.discoverStations();
      return found.filter((s) => isPrivateLanStationUrl(s.baseUrl));
    },
    isPrivateLanUrl: (url: string) => isPrivateLanStationUrl(url),
    verifyPinnedCert: (expectedSha256Hex: string, presentedSha256Hex: string) => {
      if (!isValidSha256Fingerprint(expectedSha256Hex) || !isValidSha256Fingerprint(presentedSha256Hex)) {
        return false;
      }
      const a = Buffer.from(expectedSha256Hex.trim().toLowerCase(), "utf8");
      const b = Buffer.from(presentedSha256Hex.trim().toLowerCase(), "utf8");
      return a.length === b.length && timingSafeEqual(a, b);
    },
  };

  readonly permissions: MobileRuntimeAdapter["permissions"] = {
    check: async (kind) =>
      this.bridge.checkPermission ? this.bridge.checkPermission(kind) : "unavailable",
    request: async (kind) =>
      this.bridge.requestPermission ? this.bridge.requestPermission(kind) : "unavailable",
  };

  readonly biometrics: MobileRuntimeAdapter["biometrics"] = {
    isAvailable: async () =>
      this.bridge.biometricsAvailable ? this.bridge.biometricsAvailable() : this.caps.biometrics,
    hasSealedKey: async () =>
      this.bridge.hasSealedKey ? this.bridge.hasSealedKey() : this.sealedKeyInMemory !== null,
    sealKey: async (key: string) => {
      if (this.bridge.sealKey) {
        await this.bridge.sealKey(key);
        return;
      }
      this.sealedKeyInMemory = key;
    },
    unlock: async (reason: string) => {
      if (this.bridge.unlock) {
        return this.bridge.unlock(reason);
      }
      if (this.sealedKeyInMemory !== null) {
        return { ok: true, key: this.sealedKeyInMemory };
      }
      return { ok: false, error: "No sealed key available." };
    },
    signApprovalChallenge: async (digestHex: string, reason: string) => {
      if (this.bridge.signApprovalChallenge) {
        return this.bridge.signApprovalChallenge(digestHex, reason);
      }
      return {
        ok: false,
        attestationType: "biometric",
        error: "Biometric approval signing is not available on this host bridge.",
      };
    },
    forgetKey: async () => {
      this.sealedKeyInMemory = null;
      if (this.bridge.forgetKey) await this.bridge.forgetKey();
    },
  };

  readonly camera: MobileRuntimeAdapter["camera"] = {
    isAvailable: async () =>
      this.bridge.cameraAvailable ? this.bridge.cameraAvailable() : this.caps.cameraBorrow,
    borrowFrame: async (req: MobileCameraRequest): Promise<MobileCameraResult> => {
      if (!this.bridge.borrowCameraFrame) {
        return {
          ok: false,
          unsupported: true,
          error: `Remote camera borrow (${req.purpose}) requires a paired mobile device bridge.`,
        };
      }
      return this.bridge.borrowCameraFrame(req);
    },
  };

  readonly voice: MobileRuntimeAdapter["voice"] = {
    isAvailable: async () =>
      this.bridge.voiceAvailable ? this.bridge.voiceAvailable() : this.caps.pushToTalk,
    startPushToTalk: async (opts) => {
      const rate = opts?.sampleRateHz ?? 16_000;
      this.recordingVoice = true;
      if (this.bridge.startVoice) {
        await this.bridge.startVoice(rate);
      }
    },
    stopPushToTalk: async () => {
      this.recordingVoice = false;
      if (!this.bridge.stopVoice) return null;
      return this.bridge.stopVoice();
    },
    cancelPushToTalk: async () => {
      this.recordingVoice = false;
      if (this.bridge.cancelVoice) await this.bridge.cancelVoice();
    },
  };

  readonly outbox: MobileRuntimeAdapter["outbox"] = {
    enqueue: async (item) => {
      const entry: MobileOutboxEntry = {
        id: randomUUID(),
        kind: item.kind ?? "say",
        text: item.text.trim(),
        ...(item.commandPayload ? { commandPayload: item.commandPayload } : {}),
        createdAt: new Date().toISOString(),
      };
      this.outboxItems.push(entry);
      if (this.outboxItems.length > MAX_OUTBOX_ITEMS) {
        this.outboxItems = this.outboxItems.slice(-MAX_OUTBOX_ITEMS);
      }
      return entry;
    },
    list: async () => [...this.outboxItems],
    takeAll: async () => {
      const taken = [...this.outboxItems];
      this.outboxItems = [];
      return taken;
    },
    flush: async (target) => {
      if (!isPrivateLanStationUrl(target.baseUrl)) {
        throw new Error(
          `Refused mobile outbox flush to non-LAN/non-HTTPS Station URL: ${target.baseUrl}`,
        );
      }
      let sent = 0;
      const remaining: MobileOutboxEntry[] = [];
      for (const entry of this.outboxItems) {
        const delivered = this.bridge.sendOutboxItem
          ? await this.bridge.sendOutboxItem(target, entry).catch(() => false)
          : false;
        if (delivered) {
          sent += 1;
        } else {
          remaining.push(entry);
        }
      }
      this.outboxItems = remaining;
      return { sent, remaining: remaining.length };
    },
  };

  readonly notifications: MobileRuntimeAdapter["notifications"] = {
    isPollingEnabled: async () =>
      this.bridge.isAlertPollingOn ? this.bridge.isAlertPollingOn() : this.pollingEnabled,
    setPollingEnabled: async (enabled, alertToken) => {
      this.pollingEnabled = enabled;
      if (this.bridge.setAlertPolling) {
        await this.bridge.setAlertPolling(enabled, alertToken);
      }
    },
    presentAlert: async (alert) => {
      if (alert.approvalId !== undefined && !isValidApprovalId(alert.approvalId)) {
        throw new Error(`Invalid mobile approvalId format: ${alert.approvalId}`);
      }
      if (this.bridge.presentAlert) {
        await this.bridge.presentAlert(alert);
      }
    },
  };

  readonly lifecycle: MobileRuntimeAdapter["lifecycle"] = {
    state: async (): Promise<MobileServiceState> => ({
      platform: this.platform,
      pairedStationId: this.pairedStationId,
      pollingEnabled: await this.notifications.isPollingEnabled(),
      outboxCount: this.outboxItems.length,
      hasSealedKey: await this.biometrics.hasSealedKey(),
      recordingVoice: this.recordingVoice,
    }),
    scheduleBackgroundPolling: async (intervalMinutes = 15) => {
      if (this.bridge.scheduleBackgroundPolling) {
        return this.bridge.scheduleBackgroundPolling(intervalMinutes);
      }
      return {
        scheduled: false,
        mechanism: this.platform === "android" ? "job_scheduler" : "bg_app_refresh",
      };
    },
    cancelBackgroundPolling: async () => {
      this.pollingEnabled = false;
      if (this.bridge.cancelBackgroundPolling) {
        await this.bridge.cancelBackgroundPolling();
      }
    },
  };
}

export function createMobileRuntimeAdapter(
  options: BridgeMobileRuntimeOptions,
): MobileRuntimeAdapter {
  return new BridgeMobileRuntimeAdapter(options);
}
