import { randomBytes } from "node:crypto";
import {
  createOffTacticalOfficerStatus,
  DEFAULT_TACTICAL_OFFICER_CONFIG,
  DEFAULT_TACTICAL_OFFICER_OFF_DETAIL,
  MIN_TACTICAL_GSI_TOKEN_LENGTH,
  type TacticalCalloutView,
  type TacticalGameId,
  type TacticalGsiConfigResult,
  type TacticalOfficerConfig,
  type TacticalOfficerStatus,
} from "../shared/tacticalOfficer.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import type { Initiative, TacticalDecisionRecord } from "./initiative.ts";
import type { PolicyContext } from "./permissions.ts";
import {
  applyEliteJournalEventToState,
  applyEliteStatusToState,
  createInitialEliteShipState,
  EliteDangerousWatcher,
  parseEliteJournalLine,
  parseEliteStatusJson,
} from "./tacticalOfficer/eliteDangerous.ts";
import {
  createInitialLegacyGameState,
  evaluateFactorioSnapshot,
  evaluateMinecraftSnapshot,
  evaluateRimWorldSnapshot,
  evaluateWarThunderSnapshot,
} from "./tacticalOfficer/legacyGames.ts";
import { asRecord, type TacticalNormalizedUpdate } from "./tacticalOfficer/sanitize.ts";
import {
  evaluateSimRacingSnapshot,
  parseSimRacingJsonPacket,
  SimRacingUdpReceiver,
  type SimRacingSnapshot,
} from "./tacticalOfficer/simRacing.ts";
import {
  createValveGsiAccumulator,
  generateValveGsiConfig,
  parseCs2GsiPayload,
  parseDota2GsiPayload,
  ValveGsiServer,
} from "./tacticalOfficer/valveGsi.ts";
import { listOfWords, takeOut, type WordsKept } from "./wordsKept.ts";

/**
 * Tactical Officer Controller: coordinates all opt-in, anti-cheat-safe game telemetry
 * bridges (Elite Dangerous journal/Status.json, Valve GSI HTTP for CS2/Dota 2, Sim-racing
 * UDP, plus War Thunder/RimWorld/Minecraft/Factorio snapshots) and routes EVERY callout
 * through `Initiative` so Astra only talks between fights.
 */

const MAX_RECENT_CALLOUTS = 10;

export interface TacticalOfficerOptions {
  initiative: Initiative;
  handsOff?: () => boolean;
  doNotDisturb?: () => boolean;
  policyContext?: () => PolicyContext;
  exclusionPolicy?: () => ExclusionPolicy | undefined;
  onStatusChange?: (status: TacticalOfficerStatus) => void;
  now?: () => number;
}

export class TacticalOfficerController {
  private readonly options: TacticalOfficerOptions;
  private config: TacticalOfficerConfig = structuredClone(DEFAULT_TACTICAL_OFFICER_CONFIG);
  private eliteWatcher: EliteDangerousWatcher | null = null;
  private valveGsi: ValveGsiServer | null = null;
  private simRacing: SimRacingUdpReceiver | null = null;

  // Standalone state accumulators for direct snapshot ingestion (`ingestGameSnapshot`)
  private readonly legacyState = createInitialLegacyGameState();
  private readonly directEliteState = createInitialEliteShipState();
  private readonly directValveAcc = createValveGsiAccumulator();
  private directSimPrev: SimRacingSnapshot | null = null;

  private activeGame: TacticalGameId | null = null;
  private inCombat = false;
  private combatReason = "idle";
  private combatSince: string | null = null;
  private suppressedMidFightCount = 0;
  private deliveredCalloutsCount = 0;
  private expiredCalloutsCount = 0;
  private calloutSeq = 0;
  private readonly recentCallouts: TacticalCalloutView[] = [];
  /** What she called out of late, players' names in it. */
  readonly words: WordsKept = listOfWords<TacticalCalloutView>({
    all: () => this.recentCallouts,
    words: ({ plain }) => [plain],
    at: () => null,
    remove: (gone) => takeOut(this.recentCallouts, gone),
  });
  private readonly statusListeners = new Set<(status: TacticalOfficerStatus) => void>();

  constructor(options: TacticalOfficerOptions) {
    this.options = options;
    this.options.initiative.setTacticalObserver((record) => this.handleInitiativeDecision(record));
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  subscribe(listener: (status: TacticalOfficerStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  /** Generates a cryptographically strong 256-bit hex Valve GSI auth token. */
  static generateGsiAuthToken(): string {
    return randomBytes(24).toString("hex");
  }

  /** Generates a drop-in Valve KeyValues `.cfg` for CS2 or Dota 2. */
  generateGsiConfig(
    game: "cs2" | "dota2",
    options: { includeSavedToken?: boolean; portOverride?: number } = {},
  ): TacticalGsiConfigResult {
    const token = options.includeSavedToken ? this.config.valveGsi.authToken : "";
    return generateValveGsiConfig({
      game,
      port: options.portOverride ?? this.config.valveGsi.port,
      token,
    });
  }

  /** Applies updated configuration live: starts/stops watchers & loopback receivers cleanly. */
  async applyConfig(next: TacticalOfficerConfig): Promise<TacticalOfficerStatus> {
    this.config = structuredClone(next);
    this.options.initiative.configureTacticalBudget({
      cooldownMs: Math.max(1, next.calloutCooldownSeconds) * 1000,
      maxPerWindow: Math.max(1, next.maxCalloutsPerFiveMinutes),
    });

    await this.stopSources();

    const pausedByHandsOff = this.options.handsOff?.() === true;
    if (!next.enabled || pausedByHandsOff) {
      this.inCombat = false;
      this.combatReason = !next.enabled ? "off" : "hands-off";
      this.combatSince = null;
      this.options.initiative.setCombatState({
        inCombat: false,
        game: null,
        reason: this.combatReason,
      });
      this.options.initiative.clearTacticalQueue();
      const status = this.getStatus();
      this.emitStatus(status);
      return status;
    }

    // 1. Elite Dangerous journal + Status.json read-only watcher
    if (next.eliteDangerous.enabled) {
      this.eliteWatcher = new EliteDangerousWatcher({
        overrideDir: next.eliteDangerous.journalDir || undefined,
        pollMs: next.eliteDangerous.pollMs,
        policyContext: this.options.policyContext?.(),
        exclusionPolicy: this.options.exclusionPolicy?.(),
        now: this.options.now,
        onUpdate: (update) => this.handleTelemetryUpdate(update),
      });
      await this.eliteWatcher.start();
    }

    // 2. Valve GSI loopback-only HTTP receiver (requires strong token)
    if (next.valveGsi.enabled) {
      this.valveGsi = new ValveGsiServer({
        port: next.valveGsi.port,
        authToken: next.valveGsi.authToken,
        now: this.options.now,
        onUpdate: (update) => this.handleTelemetryUpdate(update),
        onRejected: () => this.emitStatus(this.getStatus()),
      });
      await this.valveGsi.start();
    }

    // 3. Sim-racing loopback-only UDP receiver
    if (next.simRacing.enabled) {
      this.simRacing = new SimRacingUdpReceiver({
        port: next.simRacing.port,
        format: next.simRacing.format,
        onUpdate: (update) => this.handleTelemetryUpdate(update),
        onRejected: () => this.emitStatus(this.getStatus()),
      });
      await this.simRacing.start();
    }

    const status = this.getStatus();
    this.emitStatus(status);
    return status;
  }

  /** Re-evaluates Hands-Off / DND gates live without recreating unrelated settings. */
  async syncGates(): Promise<TacticalOfficerStatus> {
    if (!this.config.enabled) {
      return this.getStatus();
    }
    const handsOff = this.options.handsOff?.() === true;
    const anyRunning =
      this.eliteWatcher !== null || this.valveGsi !== null || this.simRacing !== null;
    if (handsOff && anyRunning) {
      return this.applyConfig(this.config);
    }
    if (!handsOff && !anyRunning) {
      return this.applyConfig(this.config);
    }
    const status = this.getStatus();
    this.emitStatus(status);
    return status;
  }

  /** Stops all watchers, HTTP servers, and UDP sockets cleanly. */
  async stop(): Promise<void> {
    await this.stopSources();
    this.options.initiative.setTacticalObserver(undefined);
    this.options.initiative.clearTacticalQueue();
    this.inCombat = false;
    this.combatReason = "stopped";
    this.combatSince = null;
  }

  private async stopSources(): Promise<void> {
    if (this.eliteWatcher) {
      this.eliteWatcher.stop();
      this.eliteWatcher = null;
    }
    if (this.valveGsi) {
      const srv = this.valveGsi;
      this.valveGsi = null;
      await srv.stop().catch(() => undefined);
    }
    if (this.simRacing) {
      const udp = this.simRacing;
      this.simRacing = null;
      await udp.stop().catch(() => undefined);
    }
  }

  /**
   * Ingests a normalized or raw game telemetry snapshot for ANY of the 8 supported games
   * (War Thunder, RimWorld, Minecraft, Factorio, Elite Dangerous, CS2, Dota 2, Sim-racing)
   * and routes combat state + tactical callouts through `Initiative`.
   */
  ingestGameSnapshot(
    game: TacticalGameId,
    payload: unknown,
  ): { ok: true; update: TacticalNormalizedUpdate } | { ok: false; reason: string } {
    if (!this.config.enabled) {
      return { ok: false, reason: "Tactical Officer is disabled in Settings." };
    }
    if (this.options.handsOff?.() === true) {
      return { ok: false, reason: "Hands-Off mode suppresses Tactical Officer telemetry." };
    }
    const nowMs = this.now();
    let update: TacticalNormalizedUpdate | null = null;

    switch (game) {
      case "war-thunder":
        update = evaluateWarThunderSnapshot(payload);
        break;
      case "rimworld":
        update = evaluateRimWorldSnapshot(payload, this.legacyState);
        break;
      case "minecraft":
        update = evaluateMinecraftSnapshot(payload, this.legacyState);
        break;
      case "factorio":
        update = evaluateFactorioSnapshot(payload, this.legacyState);
        break;
      case "elite-dangerous": {
        const rec = asRecord(payload);
        if (rec && typeof rec["event"] === "string") {
          const ev = parseEliteJournalLine(JSON.stringify(rec));
          if (ev) update = applyEliteJournalEventToState(this.directEliteState, ev, nowMs);
        } else {
          const snap = parseEliteStatusJson(payload);
          if (snap) update = applyEliteStatusToState(this.directEliteState, snap, nowMs);
        }
        break;
      }
      case "cs2": {
        const rec = asRecord(payload);
        if (rec) {
          const parsed = parseCs2GsiPayload(rec, this.directValveAcc.cs2);
          this.directValveAcc.cs2 = parsed.state;
          update = parsed.update;
        }
        break;
      }
      case "dota2": {
        const rec = asRecord(payload);
        if (rec) {
          const parsed = parseDota2GsiPayload(rec, this.directValveAcc.dota2, nowMs);
          this.directValveAcc.dota2 = parsed.state;
          update = parsed.update;
        }
        break;
      }
      case "sim-racing": {
        const snap = parseSimRacingJsonPacket(payload);
        if (snap) {
          update = evaluateSimRacingSnapshot(snap, this.directSimPrev);
          this.directSimPrev = snap;
        }
        break;
      }
    }

    if (!update) {
      return { ok: false, reason: `Malformed telemetry payload for "${game}".` };
    }
    this.handleTelemetryUpdate(update);
    return { ok: true, update };
  }

  /** Forces an immediate poll of Elite Dangerous journal/Status.json (helpful for tests & diagnostics). */
  async pollEliteNow(): Promise<void> {
    await this.eliteWatcher?.pollOnce();
  }

  /** Active loopback port of Valve GSI receiver (null if not listening). */
  get valveGsiPort(): number | null {
    return this.valveGsi?.port ?? null;
  }

  /** Active loopback port of Sim-racing UDP receiver (null if not listening). */
  get simRacingPort(): number | null {
    return this.simRacing?.port ?? null;
  }

  private handleTelemetryUpdate(update: TacticalNormalizedUpdate): void {
    const nowMs = this.now();
    this.activeGame = update.game;
    const wasInCombat = this.inCombat;
    this.inCombat = update.inCombat;
    this.combatReason = update.combatReason;
    if (update.inCombat && !wasInCombat) {
      this.combatSince = new Date(nowMs).toISOString();
    } else if (!update.inCombat) {
      this.combatSince = null;
    }

    const raiseAll = (): void => {
      for (const callout of update.callouts) {
        this.options.initiative.raiseTacticalCallout({
          text: callout.text,
          plain: callout.plain,
          ...(callout.key ? { key: callout.key } : {}),
          tactical: {
            game: callout.game,
            category: callout.category,
            priority: callout.priority,
            expiresAt: nowMs + Math.max(1_000, callout.ttlMs),
            ...(callout.dedupeMs !== undefined ? { dedupeMs: callout.dedupeMs } : {}),
          },
        });
      }
    };

    if (wasInCombat && !update.inCombat) {
      // Combat -> lull transition: enqueue the lull's fresh recap/advice callouts first so
      // `setCombatState(false)` coalesces them cleanly with any surviving mid-fight alerts!
      raiseAll();
      this.options.initiative.setCombatState({
        inCombat: false,
        game: update.game,
        reason: update.combatReason,
      });
    } else {
      // Entering/staying in combat or already in a lull: update combat state first so
      // mid-fight callouts are immediately held.
      this.options.initiative.setCombatState({
        inCombat: update.inCombat,
        game: update.game,
        reason: update.combatReason,
      });
      raiseAll();
    }

    this.emitStatus(this.getStatus());
  }

  private handleInitiativeDecision(record: TacticalDecisionRecord): void {
    if (record.action === "queued-combat") {
      this.suppressedMidFightCount += 1;
    } else if (record.action === "delivered") {
      this.deliveredCalloutsCount += 1;
    } else if (record.action === "dropped-expired") {
      this.expiredCalloutsCount += 1;
    }

    this.calloutSeq += 1;
    const gameId = this.normalizeGameId(record.game);
    const view: TacticalCalloutView = {
      id: `tac-${this.calloutSeq}`,
      game: gameId,
      category: record.category,
      priority: record.priority,
      plain: record.plain,
      at: new Date(record.at).toISOString(),
      action: record.action,
      reason: record.reason,
    };
    this.recentCallouts.unshift(view);
    if (this.recentCallouts.length > MAX_RECENT_CALLOUTS) {
      this.recentCallouts.length = MAX_RECENT_CALLOUTS;
    }
    this.emitStatus(this.getStatus());
  }

  private normalizeGameId(raw: string): TacticalGameId {
    switch (raw) {
      case "war-thunder":
      case "rimworld":
      case "minecraft":
      case "factorio":
      case "elite-dangerous":
      case "cs2":
      case "dota2":
      case "sim-racing":
        return raw;
      default:
        return this.activeGame ?? "elite-dangerous";
    }
  }

  getStatus(): TacticalOfficerStatus {
    if (!this.config.enabled) {
      return createOffTacticalOfficerStatus(this.config);
    }

    const handsOff = this.options.handsOff?.() === true;
    const dnd = this.options.doNotDisturb?.() === true;
    const pauseReason = handsOff ? "hands-off" : dnd ? "do-not-disturb" : null;

    const elite = this.eliteWatcher?.getStatus() ?? {
      active: false,
      dir: null,
      journalFile: null,
      statusRead: false,
      system: this.directEliteState.system,
      ship: this.directEliteState.shipName || this.directEliteState.ship,
      error: null,
    };
    const gsi = this.valveGsi?.getStatus() ?? {
      listening: false,
      host: "127.0.0.1" as const,
      port: null,
      hasToken: this.config.valveGsi.authToken.trim().length >= MIN_TACTICAL_GSI_TOKEN_LENGTH,
      lastGame: null,
      packetsAccepted: 0,
      packetsRejected: 0,
      error: null,
    };
    const sim = this.simRacing?.getStatus() ?? {
      listening: false,
      host: "127.0.0.1" as const,
      port: null,
      format: this.config.simRacing.format,
      detectedFormat: null,
      packetsAccepted: 0,
      packetsRejected: 0,
      error: null,
    };

    const hasSourceError =
      (this.config.valveGsi.enabled && gsi.error !== null) ||
      (this.config.simRacing.enabled && sim.error !== null);

    const state: TacticalOfficerStatus["state"] = pauseReason
      ? "paused"
      : hasSourceError && !elite.active && !gsi.listening && !sim.listening
        ? "error"
        : this.inCombat
          ? "in-combat"
          : this.activeGame
            ? "lull"
            : "watching";

    const activeSources: string[] = [];
    if (elite.active) activeSources.push("Elite Dangerous");
    if (gsi.listening && gsi.port) activeSources.push(`Valve GSI 127.0.0.1:${gsi.port}`);
    if (sim.listening && sim.port) activeSources.push(`Sim-racing UDP 127.0.0.1:${sim.port}`);

    let detail: string;
    if (pauseReason === "hands-off") {
      detail = "Paused — Hands-Off kill switch is active (callouts suppressed).";
    } else if (pauseReason === "do-not-disturb") {
      detail = "Paused — Do Not Disturb is active (callouts suppressed).";
    } else if (this.inCombat && this.activeGame) {
      detail = `In combat (${this.activeGame}: ${this.combatReason}) — holding ${this.options.initiative.tacticalQueuedCount} callout(s) until a lull.`;
    } else if (this.activeGame) {
      detail = `Between fights (${this.activeGame}: ${this.combatReason}) — ${activeSources.join(", ") || "ready"}.`;
    } else if (activeSources.length > 0) {
      detail = `Watching (${activeSources.join(", ")}) — callouts routed through Initiative between fights.`;
    } else {
      detail =
        gsi.error ??
        sim.error ??
        elite.error ??
        DEFAULT_TACTICAL_OFFICER_OFF_DETAIL;
    }

    return {
      enabled: true,
      state,
      pauseReason,
      activeGame: this.activeGame,
      combat: {
        inCombat: this.inCombat,
        game: this.activeGame,
        reason: this.combatReason,
        since: this.combatSince,
      },
      queuedCallouts: this.options.initiative.tacticalQueuedCount,
      suppressedMidFightCount: this.suppressedMidFightCount,
      deliveredCalloutsCount: this.deliveredCalloutsCount,
      expiredCalloutsCount: this.expiredCalloutsCount,
      lastCallout: this.recentCallouts[0] ?? null,
      recentCallouts: this.recentCallouts.map((c) => ({ ...c })),
      sources: {
        eliteDangerous: elite,
        valveGsi: gsi,
        simRacing: sim,
      },
      detail,
    };
  }

  private emitStatus(status: TacticalOfficerStatus): void {
    this.options.onStatusChange?.(status);
    for (const listener of this.statusListeners) {
      try {
        listener(status);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }
}
