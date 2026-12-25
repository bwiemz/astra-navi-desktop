import type { Config } from "../core/config.ts";
import type {
  DaemonAuthUnlockRpcResult,
  DaemonUnlockStatus,
} from "../core/keyRecovery.ts";
import type { EffectiveInferenceLocality } from "../core/openaiBackend.ts";
import type { ApprovalCard } from "../core/missionApproval.ts";
import type { DurableMission } from "../core/missionPlan.ts";
import { zeroBuffer } from "../core/secrets.ts";
import type {
  MissionInboxActRequest,
  MissionInboxActResult,
  MissionInboxSnapshot,
  MissionInboxSource,
  WhereWereWeReport,
} from "../shared/missionInbox.ts";
import type { PluginSandboxPlatformSummary } from "../shared/wasmPluginSandbox.ts";
import type {
  BrainEvent,
  HoldForWordsResult,
  HoldListenerState,
  PastExchange,
  PermissionDecision,
  VoiceHoldRelease,
} from "../shared/ipc.ts";
import {
  BinaryAudioPlaneClient,
  DAEMON_IPC_PROTOCOL_VERSION,
  DaemonAlreadyActiveError,
  DaemonIpcClient,
  DaemonNotRunningError,
  DaemonVersionMismatchError,
  evaluateDaemonHelloCompatibility,
  resolveDaemonAudioSocketPath,
  resolveDefaultDaemonBuildInfo,
  type DaemonHelloRequest,
  type DaemonHelloResponse,
  type DaemonIpcClientOptions,
  type DaemonIpcEvent,
  type ReverseRpcHandler,
} from "./ipcServer.ts";

export interface AttachedDaemonHealth {
  ok: boolean;
  pid: number;
  startedAt: string | null;
  uptimeMs: number;
  safeMode: boolean;
  offline: unknown;
  subsystems: Record<string, { ok: boolean; detail?: string }>;
  /** True while her data is locked, so a client stops waiting (absent from older daemons). */
  locked?: boolean;
}

export interface AttachedPresenceSnapshot {
  activeJobs: number;
  handsOff: boolean;
  dryRun?: boolean;
  doNotDisturb: boolean;
  watching: boolean;
  hearingPc: boolean;
  stationOpen: boolean;
  stationPaired: number;
  waitingForName: boolean;
  safeMode: boolean;
  consecutiveCrashes: number;
  safeModeReason: string | null;
  workspaceDir: string;
  dataDir: string;
  effectiveLocality: EffectiveInferenceLocality;
}

export interface AttachedMissionList {
  missions: DurableMission[];
  pendingApprovals: ApprovalCard[];
  activeMissions: number;
}

export interface AttachedChatSendParams {
  text: string;
  taskId?: string;
  modelOverride?: string;
  spoken?: boolean;
  vocalTone?: string;
  vocalToneConfidence?: number;
  overReadOut?: boolean;
  /** His words as they read without the words he taught, when those changed them. */
  heardRaw?: string;
  /** This desktop draws the detail card (8B-3b): sent only as true. */
  showsCards?: boolean;
  away?: boolean;
  dryRun?: boolean;
  cloudConsent?: boolean;
  cloudConsentTarget?: string;
  allowHistoryTransfer?: boolean;
  pointerContext?: unknown;
}

export interface AttachedDaemonClientOptions extends DaemonIpcClientOptions {
  createClient?: (options: DaemonIpcClientOptions) => DaemonIpcClient;
  /** Client identifier advertised during `daemon.hello` handshake. */
  clientName?: string;
  /** Expected IPC protocol version for `daemon.hello` handshake. */
  protocolVersion?: number;
  /** Client app version checked against the daemon during `daemon.hello` handshake. */
  appVersion?: string;
  /** Client build hash checked against the daemon during `daemon.hello` handshake. */
  buildHash?: string;
  /** Capabilities advertised to the daemon during `daemon.hello` (defaults include `reverse-rpc`). */
  capabilities?: readonly string[];
  /** When false, skips `daemon.hello` handshake verification (default: true). */
  verifyHandshake?: boolean;
  /** When true, rejects daemons that do not implement `daemon.hello` (default: false for legacy mocks). */
  strictHandshake?: boolean;
  /** Optional reverse-RPC handlers registered prior to `connectAndVerify()`. */
  reverseHandlers?: Record<string, ReverseRpcHandler>;
  /**
   * How long a lock state the daemon did not take waits before it is sent again: `firstMs` at
   * first, doubling up to `maxMs` (default 500 ms, then up to 15 s). See `setScreenLocked`.
   */
  screenLockRetryMs?: { firstMs: number; maxMs: number };
}

const DEFAULT_SCREEN_LOCK_RETRY_MS = { firstMs: 500, maxMs: 15_000 } as const;

/** The lock state the desktop last set, and where it stands with the daemon. */
interface ScreenLockState {
  readonly locked: boolean;
  /** The daemon took it, on the connection open now. */
  landed: boolean;
  /** A `screenLock.set` carrying it has been sent and not yet answered. */
  sending: boolean;
}

export interface StartableStoppableDaemon {
  start(): Promise<void>;
  stop(): Promise<void>;
}

export type DesktopDaemonHandle<TDaemon extends StartableStoppableDaemon = StartableStoppableDaemon> =
  | {
      mode: "attached";
      attachedMode: true;
      daemon: null;
      client: AttachedDaemonClient;
      health: AttachedDaemonHealth;
      hello?: DaemonHelloResponse | null;
      /** Disconnects cleanly from the shared daemon without shutting it down. */
      dispose(): Promise<void>;
    }
  | {
      mode: "embedded";
      attachedMode: false;
      daemon: TDaemon;
      client: null;
      /** Stops the embedded daemon owned by this desktop process. */
      dispose(): Promise<void>;
    };

export type VersionMismatchDisposition = "reconnect" | "restart" | "abort";

export interface AttachOrStartDaemonOptions<
  TDaemon extends StartableStoppableDaemon = StartableStoppableDaemon,
> extends AttachedDaemonClientOptions {
  /** Factory invoked only when no live headless daemon is listening on the IPC socket/pipe. */
  createEmbeddedDaemon: () => TDaemon;
  /** Number of attach retries after a concurrent startup race or token-file write race. */
  raceRetries?: number;
  /** Delay between attach retries in milliseconds. */
  raceRetryDelayMs?: number;
  /**
   * How long attaching waits for a daemon that answers but has not finished starting (its
   * socket opens a few steps before `start()` completes). Default 5000 ms.
   */
  notReadyWaitMs?: number;
  /**
   * Called when `daemon.hello` detects a protocol/app-version/build-hash mismatch (e.g.
   * after an app upgrade). Return `"reconnect"` to retry attaching to a freshly restarted
   * service daemon, `"restart"` to wait for shutdown or boot the new embedded daemon, or
   * `"abort"` to rethrow `DaemonVersionMismatchError` (the fail-closed default).
   */
  onVersionMismatch?: (
    error: DaemonVersionMismatchError,
  ) => Promise<VersionMismatchDisposition> | VersionMismatchDisposition;
  /** Retries after `"reconnect"` / `"restart"` disposition on version mismatch. */
  versionMismatchRetries?: number;
  /** Delay between version-mismatch reconnect attempts in milliseconds. */
  versionMismatchRetryDelayMs?: number;
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** How long attaching waits, by default, for a daemon that answers but has not finished starting. */
const DEFAULT_NOT_READY_WAIT_MS = 5_000;
/** The first pause before asking a starting daemon again; it doubles up to the cap below. */
const NOT_READY_FIRST_PAUSE_MS = 25;
const NOT_READY_MAX_PAUSE_MS = 250;

/**
 * The daemon answered `health` but is not ready: still starting (its socket opens a few steps
 * before `start()` finishes), stopping, or, with `locked`, waiting for its data to be unlocked.
 */
export class DaemonNotReadyError extends Error {
  readonly locked: boolean;

  constructor(message: string, locked: boolean, options?: ErrorOptions) {
    super(message, options);
    this.name = "DaemonNotReadyError";
    this.locked = locked;
  }
}

/**
 * Returns true when `daemon.start()` failed because another `AstraDaemon` is already bound
 * to the configured Unix socket or Windows named pipe (e.g., concurrent startup race).
 */
export function isDaemonAlreadyActiveError(error: unknown): boolean {
  if (error instanceof DaemonAlreadyActiveError) return true;
  if (!error || typeof error !== "object") return false;
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "EADDRINUSE") return true;
  const msg = error instanceof Error ? error.message : String(error);
  return /AstraDaemon IPC (?:socket|pipe) already active/i.test(msg);
}

function isTransientAttachTokenError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as NodeJS.ErrnoException).code;
  const msg = error instanceof Error ? error.message : String(error);
  if (code === "ENOENT" && msg.includes("daemon.token")) return true;
  if (msg.includes("daemon's token was not found")) return true;
  // A fresh daemon between server.listen() and writeTokenFile() can momentarily reject a
  // client that read a stale daemon.token from a crashed predecessor with "Unauthorized".
  // Retry briefly during the startup window; still fails closed once retries exhaust.
  return /\bunauthorized\b/i.test(msg);
}

function isValidHealthPayload(value: unknown): value is AttachedDaemonHealth {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec["ok"] === "boolean" &&
    typeof rec["pid"] === "number" &&
    typeof rec["uptimeMs"] === "number"
  );
}

function isValidHelloPayload(value: unknown): value is DaemonHelloResponse {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec["protocolVersion"] === "number" &&
    typeof rec["appVersion"] === "string" &&
    typeof rec["buildHash"] === "string" &&
    typeof rec["pid"] === "number"
  );
}

function isMethodNotFoundError(error: unknown, method: string): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return msg.includes(`Method not found: ${method}`);
}

/**
 * Authenticated desktop client attached to an already-running headless `AstraDaemon`.
 *
 * Uses `DaemonIpcClient` so POSIX UID/0600/no-symlink checks, Windows named-pipe owner SID
 * verification, constant-time session-token authentication, `daemon.hello` handshake,
 * bidirectional reverse-RPC, and the dedicated `BinaryAudioPlane` are strictly enforced.
 */
export class AttachedDaemonClient {
  private readonly ipc: DaemonIpcClient;
  private readonly clientName: string;
  private readonly protocolVersion: number;
  private readonly appVersion: string;
  private readonly buildHash: string;
  private readonly capabilities: string[];
  private readonly verifyHandshake: boolean;
  private readonly strictHandshake: boolean;
  private readonly expectedWinSid?: string;
  private readonly verifyWindowsPipeOwner?: (pipePath: string, expectedSid: string) => Promise<void>;
  private readonly broadcastListeners = new Set<(ev: DaemonIpcEvent) => void>();
  private unsubscribeIpc: (() => void) | null = null;
  private unsubscribeReconnect: (() => void) | null = null;
  private unsubscribeDisconnect: (() => void) | null = null;
  private readonly screenLockRetryMs: { firstMs: number; maxMs: number };
  private screenLock: ScreenLockState | null = null;
  private screenLockRetry: ReturnType<typeof setTimeout> | null = null;
  private screenLockRetryDelayMs = 0;
  /** True while her daemon holds his takeover as this desktop last left it (see `setPointerTakeover`). */
  private pointerTakeoverHeld = false;
  private pointerTakeoverSeq = 0;
  private subscribed = false;
  /**
   * Whether the daemon last said her work is held for his words (8B-1). Only this desktop's
   * voice asks for a hold (`chat.hold`), on this link, so the daemon ends the hold as
   * `link-closed` when the link closes: but says so on that link, which is gone.
   */
  private holdOpen = false;
  /** How many hold events the daemon has broadcast here: an answer to `chat.hold` checks it. */
  private holdEvents = 0;
  private detached = false;
  private cachedHealth: AttachedDaemonHealth | null = null;
  private cachedHello: DaemonHelloResponse | null = null;
  private audioPlane: BinaryAudioPlaneClient | null = null;

  constructor(options: AttachedDaemonClientOptions = {}) {
    const {
      createClient,
      clientName,
      protocolVersion,
      appVersion,
      buildHash,
      capabilities,
      verifyHandshake,
      strictHandshake,
      reverseHandlers,
      screenLockRetryMs,
      ...clientOptions
    } = options;
    this.screenLockRetryMs = screenLockRetryMs ?? DEFAULT_SCREEN_LOCK_RETRY_MS;
    const defaults = resolveDefaultDaemonBuildInfo();
    this.ipc = createClient ? createClient(clientOptions) : new DaemonIpcClient(clientOptions);
    this.clientName = clientName ?? "astra-desktop";
    this.protocolVersion = protocolVersion ?? DAEMON_IPC_PROTOCOL_VERSION;
    this.appVersion = appVersion ?? defaults.appVersion;
    this.buildHash = buildHash ?? defaults.buildHash;
    this.capabilities = [
      ...new Set([
        "control-ndjson",
        "reverse-rpc",
        "binary-audio-plane",
        "auth-unlock",
        ...(capabilities ? [...capabilities] : []),
      ]),
    ];
    this.verifyHandshake = verifyHandshake !== false;
    this.strictHandshake = strictHandshake === true;
    this.expectedWinSid = clientOptions.expectedWinSid;
    this.verifyWindowsPipeOwner = clientOptions.verifyWindowsPipeOwner;

    if (reverseHandlers) {
      for (const [method, handler] of Object.entries(reverseHandlers)) {
        this.ipc.registerReverseHandler(method, handler);
      }
    }
  }

  getSocketPath(): string {
    return this.ipc.getSocketPath();
  }

  isAttached(): boolean {
    return !this.detached && this.ipc.isConnected();
  }

  getLastHealth(): AttachedDaemonHealth | null {
    return this.cachedHealth;
  }

  getLastHello(): DaemonHelloResponse | null {
    return this.cachedHello;
  }

  getAudioPlane(): BinaryAudioPlaneClient | null {
    return this.audioPlane;
  }

  /** Registers a handler for daemon -> Electron reverse-RPC callbacks (permissions, browser reads, UI prompts). */
  registerReverseHandler(method: string, handler: ReverseRpcHandler): () => void {
    return this.ipc.registerReverseHandler(method, handler);
  }

  setReverseFallbackHandler(
    handler: ((method: string) => ReverseRpcHandler | undefined) | null,
  ): void {
    this.ipc.setReverseFallbackHandler(handler);
  }

  /**
   * Connects to the running daemon, runs the `daemon.hello` protocol/version/build-hash
   * handshake, verifies ownership + session-token auth via `health`, and subscribes to live
   * broadcast events (`events.subscribe`).
   */
  async connectAndVerify(): Promise<AttachedDaemonHealth> {
    this.detached = false;
    try {
      await this.ipc.connect();

      if (this.verifyHandshake) {
        const helloReq = this.helloRequest();
        try {
          const rawHello = await this.ipc.call<unknown>(
            "daemon.hello",
            helloReq as unknown as Record<string, unknown>,
          );
          if (isValidHelloPayload(rawHello)) {
            this.cachedHello = rawHello;
            const mismatch =
              evaluateDaemonHelloCompatibility(helloReq, rawHello) ??
              (rawHello.compatible === false
                ? (rawHello.mismatchReason ?? "protocol_version")
                : null);
            if (mismatch !== null) {
              throw new DaemonVersionMismatchError(
                mismatch,
                {
                  protocolVersion: this.protocolVersion,
                  appVersion: this.appVersion,
                  buildHash: this.buildHash,
                },
                rawHello,
              );
            }
          } else if (this.strictHandshake) {
            throw new Error("AstraDaemon returned an invalid daemon.hello handshake payload.");
          }
        } catch (helloError) {
          if (helloError instanceof DaemonVersionMismatchError) {
            throw helloError;
          }
          if (this.strictHandshake || !isMethodNotFoundError(helloError, "daemon.hello")) {
            throw helloError;
          }
          this.cachedHello = null;
        }
      }

      const rawHealth = await this.ipc.call<unknown>("health");
      if (!isValidHealthPayload(rawHealth)) {
        throw new Error("AstraDaemon responded to health check without healthy status.");
      }
      if (!rawHealth.ok) {
        throw rawHealth.locked === true
          ? new DaemonNotReadyError(
              "AstraDaemon is running, but her data is locked. Unlock it (auth.unlockWithPassphrase), then try again.",
              true,
            )
          : new DaemonNotReadyError(
              "AstraDaemon responded to health check without healthy status: it is not ready yet (still starting, or shutting down).",
              false,
            );
      }
      this.cachedHealth = rawHealth;

      if (!this.unsubscribeIpc) {
        this.unsubscribeIpc = this.ipc.onEvent((ev) => {
          // Only broadcast events (no requestId) go to shared subscribers, avoiding duplicates
          // with per-request `onEvent` callbacks on this same client.
          if (ev.requestId !== undefined) return;
          this.noteHold(ev);
          this.tellListeners(ev);
        });
      }

      // One handler for a dropped link, whichever of here and setScreenLocked registers it first.
      this.unsubscribeDisconnect ??= this.ipc.onDisconnect(() => this.onLinkDropped());

      if (!this.subscribed) {
        await this.ipc.call("events.subscribe");
        this.subscribed = true;
      }

      this.unsubscribeReconnect ??= this.ipc.onReconnect(() => {
        this.restoreConnectionState();
      });

      return rawHealth;
    } catch (error) {
      await this.detach().catch(() => undefined);
      throw error;
    }
  }

  private tellListeners(ev: DaemonIpcEvent): void {
    for (const listener of this.broadcastListeners) {
      try {
        listener(ev);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  /** Follows the daemon's word on whether her work is held for his words. */
  private noteHold(ev: DaemonIpcEvent): void {
    if (ev.event !== "brain:event") return;
    const params = ev.params as { type?: unknown; state?: unknown } | null;
    if (params?.type !== "hold") return;
    this.holdEvents += 1;
    if (params.state === "held") this.holdOpen = true;
    else if (params.state === "settled") this.holdOpen = false;
  }

  /**
   * The link dropped while her work was held: the daemon has ended the hold as `link-closed`
   * (or went away with it), but its word was lost with the link. The desktop is told the same
   * here, so the voice side and the window stop waiting on a hold that is over. Letting go of
   * the daemon on purpose (`detach`, as quitting does) tells nothing.
   */
  private endHoldOnLostLink(): void {
    if (this.detached || !this.holdOpen) return;
    this.holdOpen = false;
    const ended = { type: "hold", state: "settled", how: "link-closed" } satisfies BrainEvent;
    this.tellListeners({ event: "brain:event", params: ended });
  }

  private helloRequest(): DaemonHelloRequest {
    return {
      clientName: this.clientName,
      protocolVersion: this.protocolVersion,
      appVersion: this.appVersion,
      buildHash: this.buildHash,
      capabilities: this.capabilities,
    };
  }

  /**
   * The link dropped and a call opened a new connection. The daemon kept this desktop's
   * capabilities (by which permission cards and page reads find it) and its event subscription
   * with the old connection, so both are set up again on this one. Otherwise every broadcast,
   * and every question meant for the desktop, would be lost for the rest of the app's life.
   * Before both, it is told the lock state the desktop last set (see `setScreenLocked`), and,
   * while he has the mouse, his takeover (see `setPointerTakeover`).
   *
   * All three are sent at once, none waiting for another's answer, so all three land ahead of
   * the calls that waited for this connection. The daemon handles one connection's requests in
   * the order they come, and takes a subscription or a hello as it reads it. So a waiting call
   * runs as if unlocked if the lock state lands after it, and it cannot reach the desktop with
   * a question if the hello lands after it. And whatever it broadcasts while it runs (a hold,
   * a caution, a status change) goes to nobody if the subscription lands after it.
   */
  private restoreConnectionState(): void {
    if (this.detached) return;
    // A daemon that restarted starts out unlocked, and with her hands free.
    this.resendScreenLock();
    if (this.pointerTakeoverHeld) {
      void this.ipc.call("pointerTakeover.set", { active: true }).catch(() => undefined);
    }
    if (this.verifyHandshake) {
      void this.ipc
        .call<unknown>("daemon.hello", this.helloRequest() as unknown as Record<string, unknown>)
        .then(
          (rawHello) => {
            if (isValidHelloPayload(rawHello)) this.cachedHello = rawHello;
          },
          // A daemon without daemon.hello, or the link dropped again: the subscription went anyway.
          () => undefined,
        );
    }
    if (!this.subscribed) return;
    // Should this connection drop too, the next one runs this again.
    void this.ipc.call("events.subscribe").catch(() => undefined);
  }

  /**
   * Tells the daemon whether this PC's screen is locked. The daemon refuses the PC's commands
   * that the lock screen does not allow, but only while it knows, so this keeps it told. The
   * state is kept and sent again, first of all, on every new connection, since a daemon that
   * restarted starts out unlocked. A send that fails is tried again, after `screenLockRetryMs`.
   * While the PC is locked, a dropped link is opened again by itself rather than at the PC's
   * next call, which may be a long way off.
   * Resolves true once the daemon took this state, false when it is left to those retries.
   */
  setScreenLocked(locked: boolean): Promise<boolean> {
    if (this.detached) return Promise.resolve(false);
    this.unsubscribeDisconnect ??= this.ipc.onDisconnect(() => this.onLinkDropped());
    this.clearScreenLockRetry();
    this.screenLockRetryDelayMs = 0;
    const state: ScreenLockState = { locked, landed: false, sending: false };
    this.screenLock = state;
    return this.sendScreenLock(state);
  }

  private sendScreenLock(state: ScreenLockState): Promise<boolean> {
    if (this.detached || this.screenLock !== state) return Promise.resolve(false);
    state.sending = true;
    return this.ipc.call("screenLock.set", { locked: state.locked }).then(
      () => {
        state.sending = false;
        if (this.screenLock === state) {
          state.landed = true;
          this.screenLockRetryDelayMs = 0;
          this.clearScreenLockRetry();
        }
        return true;
      },
      () => {
        state.sending = false;
        if (this.screenLock === state && !state.landed) this.retryScreenLockLater();
        return false;
      },
    );
  }

  /** A new connection: whatever the old one held, this one is told again. */
  private resendScreenLock(): void {
    const state = this.screenLock;
    if (!state) return;
    state.landed = false;
    this.clearScreenLockRetry();
    void this.sendScreenLock(state);
  }

  private onLinkDropped(): void {
    // The hold first: it settles even when no lock state was ever set.
    this.endHoldOnLostLink();
    const state = this.screenLock;
    if (!state || this.detached) return;
    state.landed = false;
    // An unlocked PC whose state landed loses nothing by waiting for its next call, since a
    // restarted daemon starts out unlocked anyway. One whose state did not land already has a
    // retry coming: a failed send is retried whichever way it went.
    if (state.locked) this.retryScreenLockLater();
  }

  private retryScreenLockLater(): void {
    if (this.detached || this.screenLockRetry) return;
    const { firstMs, maxMs } = this.screenLockRetryMs;
    this.screenLockRetryDelayMs =
      this.screenLockRetryDelayMs === 0
        ? firstMs
        : Math.min(maxMs, this.screenLockRetryDelayMs * 2);
    const timer = setTimeout(() => {
      this.screenLockRetry = null;
      void this.retryScreenLock();
    }, this.screenLockRetryDelayMs);
    timer.unref?.();
    this.screenLockRetry = timer;
  }

  private async retryScreenLock(): Promise<void> {
    const state = this.screenLock;
    if (!state || state.landed || state.sending || this.detached) return;
    try {
      // A new connection sends the state itself (restoreConnectionState), ahead of everything.
      await this.ipc.connect();
    } catch {
      if (this.screenLock === state && !state.landed && !state.sending) {
        this.retryScreenLockLater();
      }
      return;
    }
    if (this.detached) {
      // Detached while it opened: detach() closed the link before this one was up.
      await this.ipc.close().catch(() => undefined);
      return;
    }
    if (this.screenLock === state && !state.landed && !state.sending) {
      void this.sendScreenLock(state);
    }
  }

  private clearScreenLockRetry(): void {
    if (this.screenLockRetry) clearTimeout(this.screenLockRetry);
    this.screenLockRetry = null;
  }

  /** Performs or refreshes the `daemon.hello` protocol/version/build-hash handshake. */
  async hello(override: Partial<DaemonHelloRequest> = {}): Promise<DaemonHelloResponse> {
    const req: Record<string, unknown> = {
      clientName: override.clientName ?? this.clientName,
      protocolVersion: override.protocolVersion ?? this.protocolVersion,
      appVersion: override.appVersion ?? this.appVersion,
      buildHash: override.buildHash ?? this.buildHash,
      capabilities: [...(override.capabilities ?? this.capabilities)],
    };
    const res = await this.call<DaemonHelloResponse>("daemon.hello", req);
    this.cachedHello = res;
    return res;
  }

  /**
   * Opens and authenticates the dedicated local `BinaryAudioPlaneClient` so STT/TTS PCM
   * streams never traverse the 1 MiB NDJSON control plane as base64 JSON.
   */
  async openAudioPlane(options: {
    socketPath?: string;
    timeoutMs?: number;
    maxPendingWriteBytes?: number;
  } = {}): Promise<BinaryAudioPlaneClient> {
    if (this.detached) {
      throw new Error("AttachedDaemonClient is detached.");
    }
    if (this.audioPlane && this.audioPlane.isConnected()) {
      return this.audioPlane;
    }
    if (!this.ipc.isConnected()) {
      await this.ipc.connect();
    }
    const token = this.ipc.getToken();
    if (!token) {
      throw new Error("Control-plane session token unavailable for BinaryAudioPlane.");
    }
    const socketPath =
      options.socketPath ??
      this.cachedHello?.audioSocketPath ??
      resolveDaemonAudioSocketPath(this.getSocketPath());
    const plane = new BinaryAudioPlaneClient({
      socketPath,
      token,
      timeoutMs: options.timeoutMs,
      maxPendingWriteBytes: options.maxPendingWriteBytes,
      expectedWinSid: this.expectedWinSid,
      verifyWindowsPipeOwner: this.verifyWindowsPipeOwner,
    });
    await plane.connect();
    this.audioPlane = plane;
    return plane;
  }

  /** Closes the binary audio plane and zeroes all retained PCM buffers in RAM. */
  async closeAudioPlane(): Promise<void> {
    const plane = this.audioPlane;
    this.audioPlane = null;
    if (plane) {
      await plane.close().catch(() => undefined);
    }
  }

  /**
   * Subscribes to daemon broadcast events (`brain:event`, `mission:changed`,
   * `approval:offered`, `approval:withdrawn`, `presence:changed`, `config:changed`, etc.).
   */
  onEvent(listener: (ev: DaemonIpcEvent) => void): () => void {
    this.broadcastListeners.add(listener);
    return () => {
      this.broadcastListeners.delete(listener);
    };
  }

  /**
   * Tells `listener` when the link to her daemon drops, and when a new connection has been set up
   * again (after this client's own setup, so the subscription is asked for first). A restarted
   * daemon holds nothing of what the old one held. Nothing is told once this client is detached.
   */
  onLinkChange(listener: (link: "dropped" | "restored") => void): () => void {
    const stopDropped = this.ipc.onDisconnect(() => {
      if (!this.detached) listener("dropped");
    });
    const stopRestored = this.ipc.onReconnect(() => {
      if (!this.detached) listener("restored");
    });
    return () => {
      stopDropped();
      stopRestored();
    };
  }

  async call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    onEvent?: (ev: DaemonIpcEvent) => void,
  ): Promise<T> {
    if (this.detached) {
      throw new Error("AttachedDaemonClient is detached.");
    }
    return this.ipc.call<T>(method, params, onEvent);
  }

  ping(): Promise<{ ok: boolean; pid: number; uptimeMs: number }> {
    return this.call("ping");
  }

  async health(): Promise<AttachedDaemonHealth> {
    const res = await this.call<AttachedDaemonHealth>("health");
    this.cachedHealth = res;
    return res;
  }

  status(): Promise<Record<string, unknown>> {
    return this.call("status");
  }

  presenceSnapshot(): Promise<AttachedPresenceSnapshot> {
    return this.call("presence.snapshot");
  }

  sendChat(
    params: AttachedChatSendParams,
    onEvent?: (ev: DaemonIpcEvent) => void,
  ): Promise<{
    ok: true;
    taskId: string;
    reply: string;
    dryRun?: boolean;
    /** How his words settled the hold they arrived during, when they did (8B-1). */
    held?: "released" | "edit";
  }> {
    const payload: Record<string, unknown> = { text: params.text };
    if (params.taskId !== undefined) payload["taskId"] = params.taskId;
    if (params.modelOverride !== undefined) payload["modelOverride"] = params.modelOverride;
    if (params.spoken !== undefined) payload["spoken"] = params.spoken;
    if (params.vocalTone !== undefined) payload["vocalTone"] = params.vocalTone;
    if (params.vocalToneConfidence !== undefined) {
      payload["vocalToneConfidence"] = params.vocalToneConfidence;
    }
    if (params.overReadOut === true) payload["overReadOut"] = true;
    if (params.heardRaw !== undefined) payload["heardRaw"] = params.heardRaw;
    if (params.showsCards === true) payload["showsCards"] = true;
    if (params.away !== undefined) payload["away"] = params.away;
    if (params.dryRun !== undefined) payload["dryRun"] = params.dryRun;
    if (params.cloudConsent !== undefined) payload["cloudConsent"] = params.cloudConsent;
    if (params.cloudConsentTarget !== undefined) {
      payload["cloudConsentTarget"] = params.cloudConsentTarget;
    }
    if (params.allowHistoryTransfer !== undefined) {
      payload["allowHistoryTransfer"] = params.allowHistoryTransfer;
    }
    if (params.pointerContext !== undefined) payload["pointerContext"] = params.pointerContext;
    return this.call("chat.send", payload, onEvent);
  }

  /** A message seems to be coming: her daemon may get her brain ready. */
  messageComing(): Promise<{ ok: boolean }> {
    return this.call("chat.soon");
  }

  interruptChat(): Promise<{ ok: boolean }> {
    return this.call("chat.interrupt");
  }

  /**
   * A fast command ("never mind", "mute") was carried out on this desktop: her daemon's fast
   * memory drops the timer it held or her open "which one?", as one carried out there would.
   */
  clearFollowUps(): Promise<{ ok: boolean }> {
    return this.call("voice.clearFollowUps");
  }

  /**
   * He started talking over her (8B-1): asks her daemon to hold its work until his words are
   * known. Closing this connection settles the hold. An answer it does not know is "none".
   */
  async holdChat(): Promise<HoldForWordsResult> {
    const eventsBefore = this.holdEvents;
    const answer = await this.call<unknown>("chat.hold");
    const result =
      typeof answer === "object" && answer !== null
        ? (answer as { result?: unknown }).result
        : undefined;
    // The daemon says she is held before it answers, but not to a link it does not know yet: when
    // this call opened a dropped link again, its frame went before the desktop subscribed again.
    // Then the answer is the only word that she is held, unless some word came since the ask,
    // which is newer than the answer (her hold ended before the answer arrived, say).
    if (result === "held" && this.holdEvents === eventsBefore) this.holdOpen = true;
    return result === "held" || result === "interrupted" ? result : "none";
  }

  /** What the listener is doing while her daemon holds its work. */
  async holdListener(state: HoldListenerState): Promise<void> {
    await this.call("chat.holdListener", { state });
  }

  /** How his words came out, for the hold her daemon keeps. */
  async releaseHold(how: VoiceHoldRelease): Promise<void> {
    await this.call("chat.releaseHold", { how });
  }

  newConversation(): Promise<{ ok: boolean }> {
    return this.call("chat.new");
  }

  async chatHistory(limit = 40, before?: string): Promise<PastExchange[]> {
    const res = await this.call<{ exchanges?: PastExchange[] }>("chat.history", {
      limit,
      ...(before === undefined ? {} : { before }),
    });
    return Array.isArray(res?.exchanges) ? res.exchanges : [];
  }

  forgetLastTurn(): Promise<{
    removed: boolean;
    userText: string | null;
    forgottenMemories: number;
  }> {
    return this.call("chat.forgetLast");
  }

  forgetConversations(): Promise<{ ok: boolean }> {
    return this.call("chat.forgetAll");
  }

  answerPermission(id: string, decision: PermissionDecision): Promise<{ ok: boolean }> {
    return this.call("permission.answer", { id, decision });
  }

  listMissions(): Promise<AttachedMissionList> {
    return this.call("mission.list");
  }

  missionAction(
    id: string,
    action: "approve" | "pause" | "resume" | "cancel" | "rollback",
  ): Promise<{ ok: boolean; message: string }> {
    return this.call("mission.action", { id, action });
  }

  getMissionInbox(taskId?: string): Promise<{
    ok: boolean;
    inbox: MissionInboxSnapshot | null;
    whereWereWe: WhereWereWeReport | null;
  }> {
    return this.call("mission.inbox.get", taskId ? { taskId } : {});
  }

  /** `source` is who asked, for the inbox's record: "voice", "desktop" or "cli" (the default). */
  actMissionInbox(
    req: MissionInboxActRequest,
    options: { readonly source?: MissionInboxSource } = {},
  ): Promise<MissionInboxActResult> {
    const payload: Record<string, unknown> = { action: req.action };
    if (options.source !== undefined) payload["source"] = options.source;
    if (req.taskId !== undefined) payload["taskId"] = req.taskId;
    if (req.decisionId !== undefined) payload["decisionId"] = req.decisionId;
    if (req.allow !== undefined) payload["allow"] = req.allow;
    if (req.option !== undefined) payload["option"] = req.option;
    return this.call("mission.inbox.act", payload);
  }

  async listPendingApprovals(): Promise<ApprovalCard[]> {
    const res = await this.call<{ cards?: ApprovalCard[] }>("approval.pending");
    return Array.isArray(res?.cards) ? res.cards : [];
  }

  answerApproval(params: {
    id?: string;
    missionId?: string;
    allowed: boolean;
  }): Promise<{ ok: boolean; id?: string; missionId?: string; message?: string }> {
    const payload: Record<string, unknown> = { allowed: params.allowed };
    if (params.id !== undefined) payload["id"] = params.id;
    if (params.missionId !== undefined) payload["missionId"] = params.missionId;
    return this.call("approval.answer", payload);
  }

  voiceStatus(): Promise<Record<string, unknown>> {
    return this.call("voice.status");
  }

  voiceSay(
    params: { text: string; voice?: string; language?: string },
    onEvent?: (ev: DaemonIpcEvent) => void,
  ): Promise<{
    sampleRate: number;
    channels: number;
    width: number;
    bytes: number;
    durationMs: number;
    voice: string;
  }> {
    const payload: Record<string, unknown> = { text: params.text };
    if (params.voice !== undefined) payload["voice"] = params.voice;
    if (params.language !== undefined) payload["language"] = params.language;
    return this.call("voice.say", payload, onEvent);
  }

  coachAction(action: "prev" | "next" | "stop"): Promise<{ ok: boolean }> {
    return this.call("coach.action", { action });
  }

  async setHandsOff(off: boolean): Promise<{ ok: boolean; handsOff: boolean }> {
    if (off) {
      this.audioPlane?.setHandsOff(true);
    }
    const res = await this.call<{ ok: boolean; handsOff: boolean }>("handsOff.set", { off });
    if (!off) {
      this.audioPlane?.setHandsOff(false);
    }
    return res;
  }

  /**
   * His takeover ("leave my mouse alone") or its end ("resume hands"): her daemon holds it. What
   * her daemon answers is kept, and while it holds the takeover, a new connection tells it again
   * first of all, since a daemon that restarted has forgotten it. A hold whose answer never came
   * counts as held, so a daemon that comes back is told; a release counts only once it took.
   */
  setPointerTakeover(active: boolean): Promise<{ ok: boolean; takenOver: boolean }> {
    const seq = ++this.pointerTakeoverSeq;
    if (active) this.pointerTakeoverHeld = true;
    return this.call<{ ok: boolean; takenOver: boolean }>("pointerTakeover.set", { active }).then(
      (answer) => {
        if (seq === this.pointerTakeoverSeq) this.pointerTakeoverHeld = answer.takenOver === true;
        return answer;
      },
    );
  }

  /** Queries the daemon's `T-5a` encrypted storage unlock status. */
  authUnlockStatus(): Promise<DaemonUnlockStatus> {
    return this.call<DaemonUnlockStatus>("auth.unlockStatus");
  }

  /**
   * Interactively unlocks the daemon's `EncryptedStore` over the authenticated local IPC
   * socket without exposing `ASTRA_NAVI_PASSPHRASE` in `/proc/<pid>/environ`.
   * Zeroes temporary passphrase buffers before returning.
   */
  async authUnlockWithPassphrase(
    passphrase: string | Uint8Array,
    options: { initializeIfNew?: boolean; zeroInputBuffer?: boolean } = {},
  ): Promise<DaemonAuthUnlockRpcResult> {
    const passBuf =
      typeof passphrase === "string" ? Buffer.from(passphrase, "utf8") : Buffer.from(passphrase);
    try {
      const payload: Record<string, unknown> = {
        passphraseBase64: passBuf.toString("base64"),
      };
      if (options.initializeIfNew === true) {
        payload["initializeIfNew"] = true;
      }
      return await this.call<DaemonAuthUnlockRpcResult>("auth.unlockWithPassphrase", payload);
    } finally {
      zeroBuffer(passBuf);
      if (options.zeroInputBuffer === true && typeof passphrase !== "string") {
        zeroBuffer(passphrase);
      }
    }
  }

  configShow(showSecrets = false): Promise<Config> {
    return this.call("config.show", { showSecrets });
  }

  configGet(path: string, showSecrets = false): Promise<{ path: string; value: unknown }> {
    return this.call("config.get", { path, showSecrets });
  }

  configSet(path: string, value: unknown): Promise<{ path: string; value: unknown }> {
    return this.call("config.set", { path, value });
  }

  configPatch(patch: Partial<Config>): Promise<Config> {
    return this.call("config.patch", { patch });
  }

  getPluginSandboxStatus(): Promise<PluginSandboxPlatformSummary> {
    return this.call("plugins.sandbox.status");
  }

  recoveryKeyStatus(): Promise<{
    pending: boolean;
    hasSavedUserData?: boolean;
    shouldPrompt?: boolean;
  }> {
    return this.call("recoveryKey.status");
  }

  /**
   * Cleanly disconnects the IPC control & audio sockets WITHOUT stopping or shutting down
   * the headless daemon, scrubbing any retained binary audio RAM buffers.
   */
  async detach(): Promise<void> {
    await this.closeAudioPlane();
    if (this.detached && !this.ipc.isConnected()) return;
    this.detached = true;
    this.clearScreenLockRetry();
    this.screenLock = null;
    this.unsubscribeDisconnect?.();
    this.unsubscribeDisconnect = null;
    if (this.subscribed && this.ipc.isConnected()) {
      this.subscribed = false;
      await this.ipc.call("events.unsubscribe").catch(() => undefined);
    } else {
      this.subscribed = false;
    }
    this.unsubscribeIpc?.();
    this.unsubscribeIpc = null;
    this.unsubscribeReconnect?.();
    this.unsubscribeReconnect = null;
    this.holdOpen = false;
    this.broadcastListeners.clear();
    await this.ipc.close().catch(() => undefined);
  }
}

/**
 * Paces asking again while a daemon answers that it is not ready (and not because its data is
 * locked, which does not pass by itself): growing pauses until `waitMs` from now have passed.
 * The returned function pauses and resolves true when it is worth asking again, else false.
 */
function notReadyPacer(waitMs: number): (error: unknown) => Promise<boolean> {
  const deadline = Date.now() + Math.max(0, waitMs);
  let pauseMs = NOT_READY_FIRST_PAUSE_MS;
  return async (error) => {
    if (!(error instanceof DaemonNotReadyError) || error.locked) return false;
    const left = deadline - Date.now();
    if (left <= 0) return false;
    await pause(Math.min(pauseMs, left));
    pauseMs = Math.min(pauseMs * 2, NOT_READY_MAX_PAUSE_MS);
    return true;
  };
}

/** What attaching says once a daemon has answered "not ready" for all of `waitMs`. */
function notReadyAfterWait(waitMs: number, last: DaemonNotReadyError): DaemonNotReadyError {
  const waited = Number((Math.max(0, waitMs) / 1000).toFixed(1));
  return new DaemonNotReadyError(
    `AstraDaemon is listening but has not become ready after ${waited} s (it may still be starting, or shutting down). Try again in a moment, or restart it if this keeps happening.`,
    false,
    { cause: last },
  );
}

/**
 * Attaches to the daemon on the socket, if one is listening. Two waits, each bounded: a token
 * that looks stale is retried `retries` times in all, and a daemon that answers but is not ready
 * is asked again, with growing pauses, until `notReadyWaitMs` have passed.
 * Anything else (wrong owner, refused, locked data) fails at once.
 */
async function tryAttachWithTokenRetries(
  clientOptions: AttachedDaemonClientOptions,
  retries: number,
  retryDelayMs: number,
  notReadyWaitMs: number,
): Promise<
  | { state: "attached"; client: AttachedDaemonClient; health: AttachedDaemonHealth }
  | { state: "not-running" }
> {
  const attempts = Math.max(1, retries);
  const askAgainIfNotReady = notReadyPacer(notReadyWaitMs);
  let tokenAttempts = 0;
  for (;;) {
    const client = new AttachedDaemonClient(clientOptions);
    try {
      const health = await client.connectAndVerify();
      return { state: "attached", client, health };
    } catch (error) {
      await client.detach().catch(() => undefined);
      if (error instanceof DaemonNotRunningError) {
        return { state: "not-running" };
      }
      if (await askAgainIfNotReady(error)) continue;
      if (error instanceof DaemonNotReadyError && !error.locked) {
        throw notReadyAfterWait(notReadyWaitMs, error);
      }
      tokenAttempts += 1;
      if (isTransientAttachTokenError(error) && tokenAttempts < attempts) {
        await pause(retryDelayMs);
        continue;
      }
      throw error;
    }
  }
}

/**
 * Desktop attach-first controller:
 * 1. Probes the configured IPC socket/pipe first (verifying ownership + auth token + `daemon.hello`).
 * 2. If `daemon.hello` detects an upgrade version/build-hash mismatch, delegates cleanly to
 *    `onVersionMismatch` (`"reconnect"` / `"restart"` / `"abort"`) rather than attaching to
 *    an incompatible daemon or colliding on the socket.
 * 3. If a compatible headless `AstraDaemon` is already listening, attaches to it (`mode: "attached"`)
 *    so Electron and CLI share one runtime without colliding on the socket/pipe.
 * 4. Otherwise starts an embedded `AstraDaemon` (`mode: "embedded"`).
 * 5. If `start()` loses a simultaneous bind race (`DaemonAlreadyActiveError` / `EADDRINUSE`),
 *    automatically cleans up and falls back to attaching to the winning daemon.
 */
export async function attachOrStartDaemon<
  TDaemon extends StartableStoppableDaemon = StartableStoppableDaemon,
>(options: AttachOrStartDaemonOptions<TDaemon>): Promise<DesktopDaemonHandle<TDaemon>> {
  const {
    createEmbeddedDaemon,
    raceRetries = 6,
    raceRetryDelayMs = 80,
    notReadyWaitMs = DEFAULT_NOT_READY_WAIT_MS,
    onVersionMismatch,
    versionMismatchRetries = 3,
    versionMismatchRetryDelayMs = 150,
    ...clientOptions
  } = options;

  // Step 1: Probe existing headless daemon first (with optional upgrade mismatch recovery).
  let probe:
    | { state: "attached"; client: AttachedDaemonClient; health: AttachedDaemonHealth }
    | { state: "not-running" };

  try {
    probe = await tryAttachWithTokenRetries(clientOptions, 3, raceRetryDelayMs, notReadyWaitMs);
  } catch (probeError) {
    if (!(probeError instanceof DaemonVersionMismatchError) || !onVersionMismatch) {
      throw probeError;
    }
    const disposition = await onVersionMismatch(probeError);
    if (disposition === "abort") {
      throw probeError;
    }
    let recovered:
      | { state: "attached"; client: AttachedDaemonClient; health: AttachedDaemonHealth }
      | { state: "not-running" }
      | null = null;
    let lastMismatch: unknown = probeError;
    const maxAttempts = Math.max(1, versionMismatchRetries);
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (attempt > 0) await pause(versionMismatchRetryDelayMs);
      try {
        // A service daemon restarted for the new version is in its own startup window here.
        const next = await tryAttachWithTokenRetries(
          clientOptions,
          2,
          raceRetryDelayMs,
          notReadyWaitMs,
        );
        if (next.state === "attached") {
          recovered = next;
          break;
        }
        if (disposition === "restart") {
          recovered = next;
          break;
        }
        // In "reconnect" mode, keep waiting briefly for service manager to finish restarting.
        if (attempt + 1 >= maxAttempts) {
          recovered = next;
        }
      } catch (err) {
        lastMismatch = err;
        if (!(err instanceof DaemonVersionMismatchError)) {
          throw err;
        }
      }
    }
    if (recovered === null) {
      throw lastMismatch;
    }
    probe = recovered;
  }

  if (probe.state === "attached") {
    return {
      mode: "attached",
      attachedMode: true,
      daemon: null,
      client: probe.client,
      health: probe.health,
      hello: probe.client.getLastHello(),
      dispose: () => probe.client.detach(),
    };
  }

  // Step 2: No live daemon listening; start an embedded AstraDaemon.
  const embedded = createEmbeddedDaemon();
  try {
    await embedded.start();
    return {
      mode: "embedded",
      attachedMode: false,
      daemon: embedded,
      client: null,
      dispose: () => embedded.stop(),
    };
  } catch (startError) {
    if (!isDaemonAlreadyActiveError(startError)) {
      throw startError;
    }
    await embedded.stop().catch(() => undefined);

    // Step 3: Lost a simultaneous bind race — attach to the daemon that won the socket/pipe.
    // Having just bound it, the winner is still starting: its "not ready" answers are waited
    // out (bounded) without spending the race retries, which cover everything else.
    let lastAttachError: unknown = startError;
    const askAgainIfNotReady = notReadyPacer(notReadyWaitMs);
    for (let attempt = 0; attempt < Math.max(1, raceRetries);) {
      const client = new AttachedDaemonClient(clientOptions);
      try {
        const health = await client.connectAndVerify();
        return {
          mode: "attached",
          attachedMode: true,
          daemon: null,
          client,
          health,
          hello: client.getLastHello(),
          dispose: () => client.detach(),
        };
      } catch (attachErr) {
        lastAttachError = attachErr;
        await client.detach().catch(() => undefined);
        if (await askAgainIfNotReady(attachErr)) continue;
        // Past the wait, or locked (which does not pass by itself): more retries will not help.
        if (attachErr instanceof DaemonNotReadyError) {
          if (!attachErr.locked) lastAttachError = notReadyAfterWait(notReadyWaitMs, attachErr);
          break;
        }
        attempt += 1;
        if (attempt < raceRetries) {
          await pause(raceRetryDelayMs);
        }
      }
    }

    throw new Error(
      `AstraDaemon bind raced with another daemon, and fallback attach failed: ${
        lastAttachError instanceof Error ? lastAttachError.message : String(lastAttachError)
      }`,
      { cause: startError },
    );
  }
}
