import type { Config } from "../core/config.ts";
import type { EffectiveInferenceLocality } from "../core/openaiBackend.ts";
import type { ApprovalCard } from "../core/missionApproval.ts";
import type { DurableMission } from "../core/missionPlan.ts";
import type {
  MissionInboxActRequest,
  MissionInboxActResult,
  MissionInboxSnapshot,
  WhereWereWeReport,
} from "../shared/missionInbox.ts";
import type { PluginSandboxPlatformSummary } from "../shared/wasmPluginSandbox.ts";
import type { PastExchange, PermissionDecision } from "../shared/ipc.ts";
import {
  DaemonAlreadyActiveError,
  DaemonIpcClient,
  DaemonNotRunningError,
  type DaemonIpcClientOptions,
  type DaemonIpcEvent,
} from "./ipcServer.ts";

export interface AttachedDaemonHealth {
  ok: boolean;
  pid: number;
  startedAt: string | null;
  uptimeMs: number;
  safeMode: boolean;
  offline: unknown;
  subsystems: Record<string, { ok: boolean; detail?: string }>;
}

export interface AttachedPresenceSnapshot {
  activeJobs: number;
  handsOff: boolean;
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
  away?: boolean;
  dryRun?: boolean;
  cloudConsent?: boolean;
  cloudConsentTarget?: string;
  allowHistoryTransfer?: boolean;
  pointerContext?: unknown;
}

export interface AttachedDaemonClientOptions extends DaemonIpcClientOptions {
  createClient?: (options: DaemonIpcClientOptions) => DaemonIpcClient;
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

export interface AttachOrStartDaemonOptions<
  TDaemon extends StartableStoppableDaemon = StartableStoppableDaemon,
> extends AttachedDaemonClientOptions {
  /** Factory invoked only when no live headless daemon is listening on the IPC socket/pipe. */
  createEmbeddedDaemon: () => TDaemon;
  /** Number of attach retries after a concurrent startup race or token-file write race. */
  raceRetries?: number;
  /** Delay between attach retries in milliseconds. */
  raceRetryDelayMs?: number;
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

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

/**
 * Authenticated desktop client attached to an already-running headless `AstraDaemon`.
 *
 * Uses `DaemonIpcClient` so POSIX UID/0600/no-symlink checks, Windows named-pipe owner SID
 * verification, and constant-time session-token authentication are strictly enforced before
 * any RPC frame is exchanged.
 */
export class AttachedDaemonClient {
  private readonly ipc: DaemonIpcClient;
  private readonly broadcastListeners = new Set<(ev: DaemonIpcEvent) => void>();
  private unsubscribeIpc: (() => void) | null = null;
  private subscribed = false;
  private detached = false;
  private cachedHealth: AttachedDaemonHealth | null = null;

  constructor(options: AttachedDaemonClientOptions = {}) {
    const { createClient, ...clientOptions } = options;
    this.ipc = createClient ? createClient(clientOptions) : new DaemonIpcClient(clientOptions);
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

  /**
   * Connects to the running daemon, verifies ownership + session-token auth via `health`,
   * and subscribes to live broadcast events (`events.subscribe`).
   */
  async connectAndVerify(): Promise<AttachedDaemonHealth> {
    this.detached = false;
    try {
      await this.ipc.connect();
      const rawHealth = await this.ipc.call<unknown>("health");
      if (!isValidHealthPayload(rawHealth) || !rawHealth.ok) {
        throw new Error("AstraDaemon responded to health check without healthy status.");
      }
      this.cachedHealth = rawHealth;

      if (!this.unsubscribeIpc) {
        this.unsubscribeIpc = this.ipc.onEvent((ev) => {
          // Only broadcast events (no requestId) go to shared subscribers, avoiding duplicates
          // with per-request `onEvent` callbacks on this same client.
          if (ev.requestId !== undefined) return;
          for (const listener of this.broadcastListeners) {
            try {
              listener(ev);
            } catch {
              // Isolate subscriber errors.
            }
          }
        });
      }

      if (!this.subscribed) {
        await this.ipc.call("events.subscribe");
        this.subscribed = true;
      }

      return rawHealth;
    } catch (error) {
      await this.detach().catch(() => undefined);
      throw error;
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
  ): Promise<{ ok: true; taskId: string; reply: string; dryRun?: boolean }> {
    const payload: Record<string, unknown> = { text: params.text };
    if (params.taskId !== undefined) payload["taskId"] = params.taskId;
    if (params.modelOverride !== undefined) payload["modelOverride"] = params.modelOverride;
    if (params.spoken !== undefined) payload["spoken"] = params.spoken;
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

  interruptChat(): Promise<{ ok: boolean }> {
    return this.call("chat.interrupt");
  }

  newConversation(): Promise<{ ok: boolean }> {
    return this.call("chat.new");
  }

  async chatHistory(limit = 40): Promise<PastExchange[]> {
    const res = await this.call<{ exchanges?: PastExchange[] }>("chat.history", { limit });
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

  actMissionInbox(req: MissionInboxActRequest): Promise<MissionInboxActResult> {
    const payload: Record<string, unknown> = { action: req.action };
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

  setHandsOff(off: boolean): Promise<{ ok: boolean; handsOff: boolean }> {
    return this.call("handsOff.set", { off });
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

  recoveryKeyStatus(): Promise<{ pending: boolean }> {
    return this.call("recoveryKey.status");
  }

  /**
   * Cleanly disconnects the IPC socket WITHOUT stopping or shutting down the headless daemon.
   */
  async detach(): Promise<void> {
    if (this.detached && !this.ipc.isConnected()) return;
    this.detached = true;
    if (this.subscribed && this.ipc.isConnected()) {
      this.subscribed = false;
      await this.ipc.call("events.unsubscribe").catch(() => undefined);
    } else {
      this.subscribed = false;
    }
    this.unsubscribeIpc?.();
    this.unsubscribeIpc = null;
    this.broadcastListeners.clear();
    await this.ipc.close().catch(() => undefined);
  }
}

async function tryAttachWithTokenRetries(
  clientOptions: AttachedDaemonClientOptions,
  retries: number,
  retryDelayMs: number,
): Promise<
  | { state: "attached"; client: AttachedDaemonClient; health: AttachedDaemonHealth }
  | { state: "not-running" }
> {
  const attempts = Math.max(1, retries);
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const client = new AttachedDaemonClient(clientOptions);
    try {
      const health = await client.connectAndVerify();
      return { state: "attached", client, health };
    } catch (error) {
      await client.detach().catch(() => undefined);
      if (error instanceof DaemonNotRunningError) {
        return { state: "not-running" };
      }
      if (isTransientAttachTokenError(error) && attempt + 1 < attempts) {
        await pause(retryDelayMs);
        continue;
      }
      throw error;
    }
  }
  return { state: "not-running" };
}

/**
 * Desktop attach-first controller:
 * 1. Probes the configured IPC socket/pipe first (verifying ownership + auth token).
 * 2. If a live headless `AstraDaemon` is already listening, attaches to it (`mode: "attached"`)
 *    so Electron and CLI share one runtime without colliding on the socket/pipe.
 * 3. Otherwise starts an embedded `AstraDaemon` (`mode: "embedded"`).
 * 4. If `start()` loses a simultaneous bind race (`DaemonAlreadyActiveError` / `EADDRINUSE`),
 *    automatically cleans up and falls back to attaching to the winning daemon.
 */
export async function attachOrStartDaemon<
  TDaemon extends StartableStoppableDaemon = StartableStoppableDaemon,
>(options: AttachOrStartDaemonOptions<TDaemon>): Promise<DesktopDaemonHandle<TDaemon>> {
  const {
    createEmbeddedDaemon,
    raceRetries = 6,
    raceRetryDelayMs = 80,
    ...clientOptions
  } = options;

  // Step 1: Probe existing headless daemon first.
  const probe = await tryAttachWithTokenRetries(clientOptions, 3, raceRetryDelayMs);
  if (probe.state === "attached") {
    return {
      mode: "attached",
      attachedMode: true,
      daemon: null,
      client: probe.client,
      health: probe.health,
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
    let lastAttachError: unknown = startError;
    for (let attempt = 0; attempt < Math.max(1, raceRetries); attempt += 1) {
      const client = new AttachedDaemonClient(clientOptions);
      try {
        const health = await client.connectAndVerify();
        return {
          mode: "attached",
          attachedMode: true,
          daemon: null,
          client,
          health,
          dispose: () => client.detach(),
        };
      } catch (attachErr) {
        lastAttachError = attachErr;
        await client.detach().catch(() => undefined);
        if (attempt + 1 < raceRetries) {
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
