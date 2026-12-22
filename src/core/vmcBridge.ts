import { createSocket, type Socket as UdpSocket } from "node:dgram";
import { withoutSecrets } from "./secrets.ts";
import {
  createDefaultVmcBridgeConfig,
  validateLoopbackHost,
  validateLoopbackPort,
  validateLoopbackWsUrl,
  validateVmcAvatarFrame,
  validateVmcBridgeConfig,
  VMC_BRIDGE_CHANNELS,
  type VmcAvatarFrame,
  type VmcBridgeConfig,
  type VmcBridgeConfigPatch,
  type VmcBridgeSendResult,
  type VmcBridgeStatusView,
} from "../shared/vmcBridgeIpc.ts";
import {
  buildVmcFrameBundle,
  buildVtsParameterValues,
  createNeutralVmcFrame,
} from "./vmcBridge/frameEncoding.ts";
import { VmcInboundOscReceiver } from "./vmcBridge/inboundReceiver.ts";
import {
  VTS_DEFAULT_CONNECT_TIMEOUT_MS,
  VTS_DEFAULT_RPC_TIMEOUT_MS,
  VtsLoopbackClient,
} from "./vmcBridge/vtsClient.ts";
import type {
  VmcBridgeOptions,
  VmcInboundPoseSnapshot,
  VmcInboundReceiverOptions,
  VmcInboundStats,
} from "./vmcBridge/types.ts";

export type {
  DecodeOscOptions,
  OscArg,
  OscBundle,
  OscMessage,
  OscPacket,
  SafeVmcOscDecodeResult,
  VmcBridgeOptions,
  VmcInboundBonePose,
  VmcInboundPoseSnapshot,
  VmcInboundReceiverOptions,
  VmcInboundStats,
  VtsLoopbackClientOptions,
  VtsParameterValue,
} from "./vmcBridge/types.ts";
export {
  decodeOscPacket,
  encodeOscBundle,
  encodeOscMessage,
  encodeOscString,
  MAX_OSC_ARGS_PER_MESSAGE,
  MAX_OSC_BUNDLE_DEPTH,
  MAX_OSC_BUNDLE_ITEMS,
  MAX_OSC_PACKET_BYTES,
  MAX_OSC_STRING_BYTES,
  safeDecodeVmcOscPacket,
  validateVmcOscMessage,
  VMC_EXT_ADDRESS_ALLOWLIST,
} from "./vmcBridge/osc.ts";
export {
  buildVmcFrameBundle,
  buildVtsParameterValues,
  createNeutralVmcFrame,
  eulerToQuaternion,
} from "./vmcBridge/frameEncoding.ts";
export { VtsLoopbackClient } from "./vmcBridge/vtsClient.ts";
export {
  OscInboundRateLimiter,
  validateVmcInboundBindHost,
  VMC_INBOUND_MAX_RATE_HZ,
  VmcInboundOscReceiver,
} from "./vmcBridge/inboundReceiver.ts";

/**
 * Loopback-Only VMC (UDP OSC 1.0) & VTube Studio WebSocket Bridge (`A-8`).
 *
 * Security & safety invariants (fail-closed):
 * 1. Opt-in by default (`enabled: false`): opens zero UDP/TCP handles until explicitly enabled.
 * 2. Strict loopback-only enforcement: accepts ONLY exact `127.0.0.1`, `::1`, or `localhost`
 *    (pinned directly to `127.0.0.1` without DNS lookups). Rejects `0.0.0.0`, `::`, LAN IPs,
 *    IPv4-mapped IPv6 addresses, link-local, public IPs, and arbitrary hostnames fail-closed.
 * 3. Secret hygiene: VTube Studio authentication tokens are stored only in private memory,
 *    NEVER logged, NEVER returned in `VmcBridgeStatusView`, and redacted from all error strings.
 * 4. `handsOff` hard stop: `setHandsOff(true)` immediately blocks subsequent emission,
 *    best-effort sends a neutral/zeroed pose frame before teardown, closes all active UDP and
 *    WebSocket handles cleanly, and clears `enabled` so explicit re-enable is required after
 *    `setHandsOff(false)`.
 */

const NEUTRAL_STOP_TIMEOUT_MS = 25;

// =========================================================================
// Unified Loopback VMC / VTube Studio Bridge Controller
// =========================================================================

export class VmcBridge {
  private config: VmcBridgeConfig;
  private handsOff: boolean;
  private vaultLocked: boolean;
  private readonly vtsConnectTimeoutMs: number;
  private readonly vtsRpcTimeoutMs: number;
  private readonly now: () => number;

  private udpSocket: UdpSocket | null = null;
  private udpFamily: 4 | 6 | null = null;
  private inboundReceiver: VmcInboundOscReceiver | null = null;
  private vtsClient: VtsLoopbackClient | null = null;
  private framesSentVmc = 0;
  private framesSentVts = 0;
  private lastFrameAt: number | null = null;
  private lastError: string | null = null;
  private lastTeardownMs: number | null = null;

  constructor(options: VmcBridgeOptions = {}) {
    const validated = validateVmcBridgeConfig(
      options.initialConfig ?? {},
      createDefaultVmcBridgeConfig(),
    );
    if (!validated.ok) {
      throw new Error(validated.reason);
    }
    this.handsOff = options.handsOff === true;
    this.vaultLocked = options.vaultLocked === true;
    this.config =
      this.handsOff || this.vaultLocked ? { ...validated.value, enabled: false } : validated.value;
    this.vtsConnectTimeoutMs = options.vtsConnectTimeoutMs ?? VTS_DEFAULT_CONNECT_TIMEOUT_MS;
    this.vtsRpcTimeoutMs = options.vtsRpcTimeoutMs ?? VTS_DEFAULT_RPC_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
  }

  private scrubError(err: unknown): string {
    let clean = err instanceof Error ? err.message : String(err);
    if (this.config.vtsAuthToken) {
      clean = clean.split(this.config.vtsAuthToken).join("[redacted-vts-token]");
    }
    if (this.vtsClient) {
      clean = this.vtsClient.redactError(clean);
    }
    return withoutSecrets(clean);
  }

  /** Returns a safe, secret-free status snapshot. */
  getStatus(): VmcBridgeStatusView {
    const hostCheck = validateLoopbackHost(this.config.vmcHost);
    const vtsCheck = validateLoopbackWsUrl(this.config.vtsUrl);
    return {
      enabled: this.config.enabled && !this.handsOff && !this.vaultLocked,
      handsOff: this.handsOff,
      mode: this.config.mode,
      vmcTarget: {
        host: this.config.vmcHost,
        resolvedAddress: hostCheck.ok ? hostCheck.resolvedAddress : "127.0.0.1",
        port: this.config.vmcPort,
        active: this.udpSocket !== null || (this.inboundReceiver?.isListening ?? false),
      },
      vtsTarget: {
        url: this.config.vtsUrl,
        resolvedAddress: vtsCheck.ok ? vtsCheck.resolvedAddress : "127.0.0.1",
        port: vtsCheck.ok ? vtsCheck.port : 8001,
        connected: this.vtsClient?.isConnected ?? false,
        authenticated: this.vtsClient?.isAuthenticated ?? false,
        hasAuthToken:
          Boolean(this.config.vtsAuthToken) || (this.vtsClient?.hasAuthToken ?? false),
      },
      framesSentVmc: this.framesSentVmc,
      framesSentVts: this.framesSentVts,
      lastFrameAt: this.lastFrameAt,
      lastError: this.lastError,
    };
  }

  /** Starts bi-directional inbound VMC OSC UDP listening strictly on `127.0.0.1` (`EM-8`). */
  async startInboundReceiver(options: VmcInboundReceiverOptions = {}): Promise<number> {
    if (this.handsOff) {
      throw new Error("Refused inbound VMC receiver: handsOff is active.");
    }
    if (this.vaultLocked) {
      throw new Error("Refused inbound VMC receiver: vault is locked.");
    }
    if (!this.config.enabled) {
      throw new Error("Refused inbound VMC receiver: bridge is disabled (opt-in required).");
    }
    await this.stopInboundReceiver();
    const receiver = new VmcInboundOscReceiver({
      ...options,
      bindHost: options.bindHost ?? "127.0.0.1",
      now: options.now ?? this.now,
    });
    const boundPort = await receiver.start();
    this.inboundReceiver = receiver;
    return boundPort;
  }

  /** Stops the inbound VMC OSC UDP receiver and wipes pose state cleanly. */
  async stopInboundReceiver(): Promise<void> {
    const rx = this.inboundReceiver;
    this.inboundReceiver = null;
    if (rx) {
      await rx.stopAndClear();
    }
  }

  getInboundPoseSnapshot(): VmcInboundPoseSnapshot | null {
    return this.inboundReceiver ? this.inboundReceiver.getPoseSnapshot() : null;
  }

  getInboundStats(): VmcInboundStats | null {
    return this.inboundReceiver ? this.inboundReceiver.getStats() : null;
  }

  getLastTeardownMs(): number | null {
    return this.lastTeardownMs;
  }

  get isVaultLocked(): boolean {
    return this.vaultLocked;
  }

  /** Updates bridge configuration fail-closed with strict loopback enforcement. */
  async configure(patch: VmcBridgeConfigPatch): Promise<VmcBridgeStatusView> {
    const validated = validateVmcBridgeConfig(patch, this.config);
    if (!validated.ok) {
      throw new Error(validated.reason);
    }
    const next = validated.value;
    if (this.handsOff && next.enabled) {
      throw new Error(
        "Cannot enable VMC/VTube Studio bridge while handsOff is active. Clear handsOff first.",
      );
    }
    if (this.vaultLocked && next.enabled) {
      throw new Error(
        "Cannot enable VMC/VTube Studio bridge while vault is locked. Unlock vault first.",
      );
    }

    const wasEnabled = this.config.enabled;
    const vmcTargetChanged =
      next.vmcHost !== this.config.vmcHost || next.vmcPort !== this.config.vmcPort;
    const vtsTargetChanged =
      next.vtsUrl !== this.config.vtsUrl ||
      next.vtsPluginName !== this.config.vtsPluginName ||
      next.vtsPluginDeveloper !== this.config.vtsPluginDeveloper ||
      next.vtsAuthToken !== this.config.vtsAuthToken;

    if (wasEnabled && !next.enabled) {
      await this.emitNeutralBestEffort();
      await this.closeSockets();
    } else {
      if (vmcTargetChanged || (next.mode !== "vmc" && next.mode !== "both")) {
        await this.closeUdpSocket();
      }
      if (vtsTargetChanged || (next.mode !== "vts" && next.mode !== "both")) {
        await this.closeVtsClient();
      }
    }

    this.config = next;
    this.lastError = null;
    return this.getStatus();
  }

  /** Explicitly toggles bridge emission; requires `handsOff === false` to enable. */
  async setEnabled(enabled: boolean): Promise<VmcBridgeStatusView> {
    return this.configure({ enabled });
  }

  /**
   * Hard stop / release for `handsOff`.
   * When `active === true`: immediately refuses new frames, best-effort emits a neutral pose
   * on active handles, clears `enabled`, and closes UDP/WS sockets cleanly.
   * When `active === false`: clears `handsOff` while keeping `enabled: false` until explicitly
   * re-enabled.
   */
  async setHandsOff(active: boolean): Promise<VmcBridgeStatusView> {
    if (active) {
      const startMs = performance.now();
      this.handsOff = true;
      await this.emitNeutralBestEffort();
      this.config = { ...this.config, enabled: false };
      await this.closeSockets();
      this.lastTeardownMs = Number(Math.max(0, performance.now() - startMs).toFixed(3));
      return this.getStatus();
    }
    this.handsOff = false;
    return this.getStatus();
  }

  /**
   * Instant `< 50 ms` vault-lock teardown (`EM-8`): immediately blocks sends, closes inbound
   * and outbound UDP sockets + VTS WebSocket, clears inbound pose state, and clears `enabled`.
   */
  async setVaultLocked(locked: boolean): Promise<VmcBridgeStatusView> {
    if (locked) {
      const startMs = performance.now();
      this.vaultLocked = true;
      this.config = { ...this.config, enabled: false };
      await this.closeSockets();
      this.lastTeardownMs = Number(Math.max(0, performance.now() - startMs).toFixed(3));
      return this.getStatus();
    }
    this.vaultLocked = false;
    return this.getStatus();
  }

  /** Connects and authenticates the loopback VTube Studio WebSocket client. */
  async connectVts(): Promise<VmcBridgeStatusView> {
    if (this.handsOff) {
      throw new Error("Refused VTube Studio connection: handsOff is active.");
    }
    if (!this.config.enabled) {
      throw new Error("Refused VTube Studio connection: bridge is disabled (opt-in required).");
    }
    if (this.config.mode !== "vts" && this.config.mode !== "both") {
      throw new Error(
        `Refused VTube Studio connection: current bridge mode is "${this.config.mode}" (expected "vts" or "both").`,
      );
    }

    const client = this.ensureVtsClient();
    let connectFailure: string | null = null;
    try {
      await client.connectAndAuthenticate();
      this.lastError = null;
    } catch (err) {
      connectFailure = this.scrubError(err);
      this.lastError = connectFailure;
      await this.closeVtsClient();
    }
    if (connectFailure !== null) {
      throw new Error(connectFailure);
    }
    return this.getStatus();
  }

  /** Emits one validated avatar frame over VMC UDP and/or VTube Studio WS (strictly loopback). */
  async sendFrame(rawFrame: VmcAvatarFrame): Promise<VmcBridgeSendResult> {
    if (this.handsOff) {
      return {
        ok: false,
        code: "HANDS_OFF",
        error: "VMC/VTube Studio bridge is stopped because handsOff is active.",
      };
    }
    if (this.vaultLocked) {
      return {
        ok: false,
        code: "DISABLED",
        error: "VMC/VTube Studio bridge is stopped because the vault is locked.",
      };
    }
    if (!this.config.enabled) {
      return {
        ok: false,
        code: "DISABLED",
        error: "VMC/VTube Studio bridge is disabled (opt-in required).",
      };
    }

    const validatedFrame = validateVmcAvatarFrame(rawFrame);
    if (!validatedFrame.ok) {
      return {
        ok: false,
        code: "INVALID_FRAME",
        error: validatedFrame.reason,
      };
    }
    const frame = validatedFrame.value;

    let vmcSent = false;
    let vmcBytes = 0;
    let vtsSent = false;
    let vtsParametersInjected = 0;

    if (this.config.mode === "vmc" || this.config.mode === "both") {
      const hostCheck = validateLoopbackHost(this.config.vmcHost);
      const portCheck = validateLoopbackPort(this.config.vmcPort);
      if (!hostCheck.ok || !portCheck.ok) {
        const reason = !hostCheck.ok ? hostCheck.reason : !portCheck.ok ? portCheck.reason : "Invalid target.";
        this.lastError = reason;
        return { ok: false, code: "INVALID_TARGET", error: reason };
      }
      try {
        const packet = buildVmcFrameBundle(frame, this.now() / 1000);
        await this.sendUdpPacket(packet, hostCheck.resolvedAddress, hostCheck.family, portCheck.value);
        vmcSent = true;
        vmcBytes = packet.byteLength;
        this.framesSentVmc += 1;
      } catch (err) {
        const msg = this.scrubError(err);
        this.lastError = msg;
        return { ok: false, code: "SEND_FAILED", error: msg };
      }
    }

    if (this.config.mode === "vts" || this.config.mode === "both") {
      if (!this.vtsClient || !this.vtsClient.isAuthenticated) {
        const msg = "VTube Studio WebSocket client is not connected and authenticated.";
        this.lastError = msg;
        return { ok: false, code: "VTS_NOT_CONNECTED", error: msg };
      }
      const params = buildVtsParameterValues(frame);
      if (params.length > 0) {
        try {
          await this.vtsClient.injectParameters(params, { faceFound: true });
          vtsSent = true;
          vtsParametersInjected = params.length;
          this.framesSentVts += 1;
        } catch (err) {
          const msg = this.scrubError(err);
          this.lastError = msg;
          return { ok: false, code: "SEND_FAILED", error: msg };
        }
      }
    }

    this.lastFrameAt = this.now();
    this.lastError = null;
    return {
      ok: true,
      vmcSent,
      vtsSent,
      vmcBytes,
      vtsParametersInjected,
    };
  }

  /** Cleanly disconnects active UDP and VTS handles and disables emission. */
  async close(): Promise<void> {
    if (this.config.enabled && !this.handsOff) {
      await this.emitNeutralBestEffort();
    }
    this.config = { ...this.config, enabled: false };
    await this.closeSockets();
  }

  private ensureUdpSocket(family: 4 | 6): UdpSocket {
    if (this.udpSocket && this.udpFamily === family) {
      return this.udpSocket;
    }
    if (this.udpSocket) {
      try {
        this.udpSocket.close();
      } catch {
        // Ignore close errors.
      }
      this.udpSocket = null;
      this.udpFamily = null;
    }
    const sock = createSocket(family === 6 ? "udp6" : "udp4");
    sock.on("error", (err) => {
      this.lastError = this.scrubError(err);
    });
    this.udpSocket = sock;
    this.udpFamily = family;
    return sock;
  }

  private sendUdpPacket(
    packet: Buffer,
    resolvedAddress: "127.0.0.1" | "::1",
    family: 4 | 6,
    port: number,
  ): Promise<void> {
    const sock = this.ensureUdpSocket(family);
    return new Promise<void>((resolveSend, rejectSend) => {
      sock.send(packet, port, resolvedAddress, (err) => {
        if (err) rejectSend(err);
        else resolveSend();
      });
    });
  }

  private ensureVtsClient(): VtsLoopbackClient {
    if (this.vtsClient) return this.vtsClient;
    this.vtsClient = new VtsLoopbackClient({
      url: this.config.vtsUrl,
      pluginName: this.config.vtsPluginName,
      pluginDeveloper: this.config.vtsPluginDeveloper,
      ...(this.config.vtsAuthToken ? { authToken: this.config.vtsAuthToken } : {}),
      connectTimeoutMs: this.vtsConnectTimeoutMs,
      rpcTimeoutMs: this.vtsRpcTimeoutMs,
    });
    return this.vtsClient;
  }

  private async emitNeutralBestEffort(): Promise<void> {
    if (!this.config.sendNeutralOnStop) return;
    const neutral = createNeutralVmcFrame(this.now() / 1000);

    if (this.udpSocket && (this.config.mode === "vmc" || this.config.mode === "both")) {
      const hostCheck = validateLoopbackHost(this.config.vmcHost);
      const portCheck = validateLoopbackPort(this.config.vmcPort);
      if (hostCheck.ok && portCheck.ok) {
        try {
          const packet = buildVmcFrameBundle(neutral, this.now() / 1000);
          await this.sendUdpPacket(
            packet,
            hostCheck.resolvedAddress,
            hostCheck.family,
            portCheck.value,
          );
          this.framesSentVmc += 1;
        } catch {
          // Best-effort neutralization during stop/handsOff.
        }
      }
    }

    if (
      this.vtsClient &&
      this.vtsClient.isAuthenticated &&
      (this.config.mode === "vts" || this.config.mode === "both")
    ) {
      try {
        const params = buildVtsParameterValues(neutral);
        await this.vtsClient.injectParameters(params, {
          faceFound: false,
          timeoutMs: NEUTRAL_STOP_TIMEOUT_MS,
        });
        this.framesSentVts += 1;
      } catch {
        // Best-effort neutralization during stop/handsOff.
      }
    }
  }

  private async closeUdpSocket(): Promise<void> {
    const sock = this.udpSocket;
    this.udpSocket = null;
    this.udpFamily = null;
    if (!sock) return;
    await new Promise<void>((resolveClose) => {
      try {
        sock.close(() => resolveClose());
      } catch {
        resolveClose();
      }
    });
  }

  private async closeVtsClient(): Promise<void> {
    const client = this.vtsClient;
    this.vtsClient = null;
    if (!client) return;
    await client.close();
  }

  private async closeSockets(): Promise<void> {
    await Promise.all([
      this.closeUdpSocket(),
      this.stopInboundReceiver(),
      this.closeVtsClient(),
    ]);
  }
}

// =========================================================================
// Zero-Collision Electron IPC Registration Helper (No Runtime Electron Import)
// =========================================================================

/** Minimal structural `ipcMain` contract compatible with `Electron.IpcMain` and test fakes. */
export interface VmcBridgeIpcMainLike<TEvent = unknown> {
  handle(channel: string, listener: (event: TEvent, ...args: unknown[]) => unknown): void;
  removeHandler?(channel: string): void;
}

export interface RegisterVmcBridgeIpcDeps<TEvent = unknown> {
  bridge: VmcBridge;
  /** Fail-closed encrypted-data lock guard invoked on mutating IPC calls. */
  assertDataUnlocked: (actionLabel: string) => void;
  /** Live `handsOff` state provider; when true, mutating/emission calls fail closed. */
  isHandsOff: () => boolean;
  /** Optional trusted-window origin guard. */
  fromTrustedWindow?: (event: TEvent) => boolean;
  /** Optional callback invoked after state-mutating IPC calls succeed. */
  onChanged?: (status: VmcBridgeStatusView) => void;
}

export interface VmcBridgeIpcRegistration {
  dispose(): void;
}

/**
 * Registers all `VMC_BRIDGE_CHANNELS` handlers cleanly so `p3-integrator` can wire the
 * loopback VMC/VTube Studio bridge in main-process bootstrap in ~3 lines with zero conflicts.
 *
 * Security guarantees:
 * - Enforces `fromTrustedWindow` (when provided) on every channel.
 * - Enforces `assertDataUnlocked()` on every mutating IPC call.
 * - Enforces `isHandsOff()` fail-closed on mutating/emission calls (and hard-stops the bridge).
 */
export function registerVmcBridgeIpc<TEvent = unknown>(
  ipcMain: VmcBridgeIpcMainLike<TEvent>,
  deps: RegisterVmcBridgeIpcDeps<TEvent>,
): VmcBridgeIpcRegistration {
  const assertTrusted = (event: TEvent): void => {
    if (deps.fromTrustedWindow && !deps.fromTrustedWindow(event)) {
      throw new Error("Not allowed from here.");
    }
  };

  const enforceNotHandsOff = async (actionLabel: string): Promise<void> => {
    if (deps.isHandsOff()) {
      await deps.bridge.setHandsOff(true);
      throw new Error(`Refused ${actionLabel}: handsOff is active.`);
    }
  };

  ipcMain.handle(VMC_BRIDGE_CHANNELS.status, async (event): Promise<VmcBridgeStatusView> => {
    assertTrusted(event);
    if (deps.isHandsOff() && !deps.bridge.getStatus().handsOff) {
      await deps.bridge.setHandsOff(true);
    }
    return deps.bridge.getStatus();
  });

  ipcMain.handle(
    VMC_BRIDGE_CHANNELS.configure,
    async (event, rawPatch: unknown = {}): Promise<VmcBridgeStatusView> => {
      assertTrusted(event);
      deps.assertDataUnlocked("configuring the VMC/VTube Studio bridge");
      await enforceNotHandsOff("configuring the VMC/VTube Studio bridge");
      const status = await deps.bridge.configure(rawPatch as VmcBridgeConfigPatch);
      deps.onChanged?.(status);
      return status;
    },
  );

  ipcMain.handle(
    VMC_BRIDGE_CHANNELS.setEnabled,
    async (event, rawArg: unknown): Promise<VmcBridgeStatusView> => {
      assertTrusted(event);
      deps.assertDataUnlocked("toggling the VMC/VTube Studio bridge");
      const enabled =
        typeof rawArg === "boolean"
          ? rawArg
          : typeof rawArg === "object" &&
              rawArg !== null &&
              !Array.isArray(rawArg) &&
              (rawArg as Record<string, unknown>)["enabled"] === true;
      if (enabled) {
        await enforceNotHandsOff("enabling the VMC/VTube Studio bridge");
      }
      const status = await deps.bridge.setEnabled(enabled);
      deps.onChanged?.(status);
      return status;
    },
  );

  ipcMain.handle(
    VMC_BRIDGE_CHANNELS.sendFrame,
    async (event, rawFrame: unknown): Promise<VmcBridgeSendResult> => {
      assertTrusted(event);
      deps.assertDataUnlocked("sending a VMC/VTube Studio avatar frame");
      await enforceNotHandsOff("sending a VMC/VTube Studio avatar frame");
      return deps.bridge.sendFrame(rawFrame as VmcAvatarFrame);
    },
  );

  ipcMain.handle(
    VMC_BRIDGE_CHANNELS.connectVts,
    async (event): Promise<VmcBridgeStatusView> => {
      assertTrusted(event);
      deps.assertDataUnlocked("connecting the VTube Studio loopback bridge");
      await enforceNotHandsOff("connecting the VTube Studio loopback bridge");
      const status = await deps.bridge.connectVts();
      deps.onChanged?.(status);
      return status;
    },
  );

  ipcMain.handle(
    VMC_BRIDGE_CHANNELS.disconnect,
    async (event): Promise<VmcBridgeStatusView> => {
      assertTrusted(event);
      deps.assertDataUnlocked("disconnecting the VMC/VTube Studio bridge");
      await deps.bridge.close();
      const status = deps.bridge.getStatus();
      deps.onChanged?.(status);
      return status;
    },
  );

  ipcMain.handle(
    VMC_BRIDGE_CHANNELS.setHandsOff,
    async (event, rawArg: unknown): Promise<VmcBridgeStatusView> => {
      assertTrusted(event);
      const active =
        typeof rawArg === "boolean"
          ? rawArg
          : typeof rawArg === "object" &&
              rawArg !== null &&
              !Array.isArray(rawArg) &&
              (rawArg as Record<string, unknown>)["active"] === true;
      if (!active) {
        deps.assertDataUnlocked("clearing VMC/VTube Studio bridge handsOff");
        await enforceNotHandsOff("clearing VMC/VTube Studio bridge handsOff");
      }
      const status = await deps.bridge.setHandsOff(active);
      deps.onChanged?.(status);
      return status;
    },
  );

  const channels = Object.values(VMC_BRIDGE_CHANNELS);
  return {
    dispose(): void {
      for (const ch of channels) {
        ipcMain.removeHandler?.(ch);
      }
    },
  };
}
