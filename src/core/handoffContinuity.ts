import { randomBytes } from "node:crypto";
import {
  evaluateHandoffPrivacy,
  HandoffBlockedError,
  scrubHandoffText,
  SessionContinuityManager,
  type HandoffTicket,
  type PendingHandoffCard,
} from "./continuity.ts";
import type { PinnedMissionView } from "./missionPlan.ts";
import { allWords, listOfWords, type WordsKept } from "./wordsKept.ts";

export interface MirroredThreadTurn {
  id: string;
  role: "user" | "assistant" | "system";
  source: "desktop" | "mobile";
  from: string;
  text: string;
  at: string;
}

export interface HandoffSessionPrivacyState {
  /**
   * Explicit owner-pinned LAN/Tailscale PC<->Phone handoff block flag. When present, this
   * governs LAN handoff independently of `cloudEgressBlocked`, so clean untainted
   * `CompanionState` `[rapport]` / vocal `[tone]` sessions can still hand off to the owner's
   * paired phone while staying strictly blocked from cloud egress.
   */
  lanOwnerHandoffBlocked?: boolean;
  /** Informational off-machine cloud egress lock flag (does not block owner LAN handoff alone). */
  cloudEgressBlocked?: boolean;
  sessionReadLocalOnly?: boolean;
  localOnly?: boolean;
  tainted?: boolean;
  readOutsideText?: boolean;
  visualTaint?: boolean | Record<string, unknown> | null;
  audioTaint?: boolean;
  contextPulseTaint?: boolean;
  exclusionPolicyHit?: boolean;
  mcpTaint?: boolean | Record<string, unknown> | null;
  provenanceClass?: string;
  taintReasons?: readonly string[];
}

export interface ThreadPreviewInput extends HandoffSessionPrivacyState {
  id?: string;
  role?: "user" | "assistant" | "system";
  source?: "desktop" | "mobile";
  from?: string;
  text?: string;
  said?: string;
  reply?: string;
  at?: string;
}

export interface PcLockHandoffInput extends HandoffSessionPrivacyState {
  summary?: string;
  title?: string;
  pinnedMission?: PinnedMissionView | { id: string; title: string } | null;
  allowMinimalPinnedMissionOnly?: boolean;
  threadPreview?: readonly ThreadPreviewInput[];
}

export type PcLockHandoffResult =
  | {
      ok: true;
      ticket: HandoffTicket;
      pendingCard: PendingHandoffCard;
      minimalPinnedOnly: boolean;
    }
  | {
      ok: false;
      blocked: true;
      reason: "local-only-or-tainted-session";
      details: readonly string[];
    }
  | {
      ok: false;
      blocked: false;
      reason: string;
    };

export type HandoffContinuityEvent =
  | { type: "handoff-ready"; ticket: PendingHandoffCard }
  | { type: "thread-mirror"; turn: MirroredThreadTurn; pinnedMission?: PinnedMissionView | null };

export interface HandoffClaimResult {
  ticket: HandoffTicket;
  pinnedMission: PinnedMissionView | null;
  thread: MirroredThreadTurn[];
}

export type HandoffThreadSnapshot =
  | {
      ok: true;
      turns: MirroredThreadTurn[];
      pinnedMission: PinnedMissionView | null;
      pendingHandoff: PendingHandoffCard | null;
    }
  | {
      ok: false;
      blocked: true;
      reason: "local-only-or-tainted-session";
      details: readonly string[];
    };

export interface HandoffContinuityOptions {
  continuity?: SessionContinuityManager;
  now?: () => number;
  maxThreadTurns?: number;
  getPinnedMission?: () => PinnedMissionView | null;
  /**
   * Optional live pull callback returning current desktop session privacy/taint flags
   * (e.g. `brain.getContextTaintState()` + `engine.isSessionLocalOnly()`). Evaluated
   * dynamically on every create/lock/claim/pending/thread/record call so taint transitions
   * and clears take effect immediately without relying on cached state.
   */
  getSessionPrivacy?: () => HandoffSessionPrivacyState | null | undefined;
}

const DEFAULT_MAX_THREAD_TURNS = 40;
const MAX_TURN_TEXT_CHARS = 2000;
const MAX_FROM_CHARS = 64;

export function toPendingHandoffCard(ticket: HandoffTicket): PendingHandoffCard {
  return {
    id: ticket.id,
    title: ticket.title ?? "Continue with Astra",
    ...(ticket.missionTitle ? { missionTitle: ticket.missionTitle } : {}),
    ...(ticket.missionId ? { missionId: ticket.missionId } : {}),
    from: ticket.from,
    to: ticket.to,
    createdAt: ticket.createdAt,
    expiresAt: ticket.expiresAt,
  };
}

function scrubLabel(raw: string, maxLen: number): string {
  return scrubHandoffText(raw)
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

/**
 * Coordinates PC-lock "Continue with Astra" handoffs, fail-closed taint/local-only privacy gating,
 * and scrubbed live desktop<->phone thread mirroring for owner devices.
 */
export class HandoffContinuityManager {
  readonly continuity: SessionContinuityManager;
  private readonly now: () => number;
  private readonly maxThreadTurns: number;
  private getPinnedMissionProvider: (() => PinnedMissionView | null) | undefined;
  private getSessionPrivacyProvider:
    | (() => HandoffSessionPrivacyState | null | undefined)
    | undefined;
  private sessionPrivacy: HandoffSessionPrivacyState = {};
  private readonly mirroredTurns: MirroredThreadTurn[] = [];
  private readonly listeners = new Set<(event: HandoffContinuityEvent) => void>();

  constructor(options?: HandoffContinuityOptions) {
    this.now = options?.now ?? (() => Date.now());
    this.continuity =
      options?.continuity ?? new SessionContinuityManager({ enabled: true, now: this.now });
    this.maxThreadTurns = Math.max(
      1,
      Math.min(200, Math.trunc(options?.maxThreadTurns ?? DEFAULT_MAX_THREAD_TURNS)),
    );
    this.getPinnedMissionProvider = options?.getPinnedMission;
    this.getSessionPrivacyProvider = options?.getSessionPrivacy;
  }

  /** Attaches or updates the pinned-mission reader used in thread snapshots and handoff claims. */
  setPinnedMissionProvider(provider: (() => PinnedMissionView | null) | undefined): void {
    this.getPinnedMissionProvider = provider;
  }

  /** Attaches or updates the live session privacy/taint reader evaluated on every handoff check. */
  setSessionPrivacyProvider(
    provider: (() => HandoffSessionPrivacyState | null | undefined) | undefined,
  ): void {
    this.getSessionPrivacyProvider = provider;
  }

  private pinnedMission(): PinnedMissionView | null {
    return this.getPinnedMissionProvider?.() ?? null;
  }

  /** Subscribes to live owner-only `handoff-ready` and `thread-mirror` events. */
  subscribe(listener: (event: HandoffContinuityEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: HandoffContinuityEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Never allow a subscriber failure to disrupt handoff state.
      }
    }
  }

  private normalizePrivacyState(state: HandoffSessionPrivacyState): HandoffSessionPrivacyState {
    const effectiveLanBlocked =
      state.lanOwnerHandoffBlocked !== undefined
        ? state.lanOwnerHandoffBlocked === true
        : state.sessionReadLocalOnly === true;
    const baseReasons = Array.isArray(state.taintReasons)
      ? state.taintReasons
          .filter((r): r is string => typeof r === "string" && r.trim().length > 0)
          .map((r) => r.trim().slice(0, 64))
      : [];
    const extraReasons: string[] = [];
    if (state.lanOwnerHandoffBlocked === true) extraReasons.push("lanOwnerHandoffBlocked");
    if (state.audioTaint === true) extraReasons.push("audioTaint");
    if (state.contextPulseTaint === true) extraReasons.push("contextPulseTaint");
    if (state.exclusionPolicyHit === true) extraReasons.push("exclusionPolicyHit");
    const taintReasons = [...new Set([...baseReasons, ...extraReasons])];
    return {
      ...(state.cloudEgressBlocked !== undefined
        ? { cloudEgressBlocked: state.cloudEgressBlocked === true }
        : {}),
      ...(state.lanOwnerHandoffBlocked !== undefined
        ? { lanOwnerHandoffBlocked: state.lanOwnerHandoffBlocked === true }
        : {}),
      sessionReadLocalOnly: effectiveLanBlocked,
      localOnly: state.localOnly === true,
      tainted: state.tainted === true,
      readOutsideText: state.readOutsideText === true,
      visualTaint: state.visualTaint ?? false,
      ...(state.audioTaint === true ? { audioTaint: true } : {}),
      ...(state.contextPulseTaint === true ? { contextPulseTaint: true } : {}),
      ...(state.exclusionPolicyHit === true ? { exclusionPolicyHit: true } : {}),
      mcpTaint: state.mcpTaint ?? false,
      ...(typeof state.provenanceClass === "string" && state.provenanceClass.trim()
        ? { provenanceClass: state.provenanceClass.trim() }
        : {}),
      taintReasons,
    };
  }

  private evaluateInputPrivacy(input: HandoffSessionPrivacyState): {
    blocked: boolean;
    reasons: string[];
  } {
    const normalized = this.normalizePrivacyState(input);
    return evaluateHandoffPrivacy({
      ...(input as Record<string, unknown>),
      ...(normalized as Record<string, unknown>),
    });
  }

  /**
   * Updates active desktop session privacy/taint flags. When `sessionReadLocalOnly` or any taint
   * flag is set, `/api/handoff`, `/api/handoff/thread`, and `thread-mirror` fail closed until
   * a clean session explicitly resets the flags.
   */
  setSessionPrivacy(state: HandoffSessionPrivacyState): void {
    this.sessionPrivacy = this.normalizePrivacyState(state);
  }

  /** Returns whether the active session is currently blocked from handoff/mirroring. */
  isSessionBlocked(): { blocked: boolean; reasons: string[] } {
    const manual = evaluateHandoffPrivacy(this.sessionPrivacy as Record<string, unknown>);
    const liveRaw = this.getSessionPrivacyProvider?.();
    if (!liveRaw) return manual;
    const live = evaluateHandoffPrivacy(
      this.normalizePrivacyState(liveRaw) as Record<string, unknown>,
    );
    const reasons = [...new Set([...manual.reasons, ...live.reasons])];
    return { blocked: reasons.length > 0, reasons };
  }

  /** Clears buffered mirrored thread turns (e.g. on desktop session reset). */
  clearThread(): void {
    this.mirroredTurns.length = 0;
  }

  /** The mirrored exchanges, each with its answer, and the tickets to go on elsewhere. */
  readonly words: WordsKept = allWords(
    listOfWords<MirroredThreadTurn[]>({
      all: () => {
        const exchanges: MirroredThreadTurn[][] = [];
        for (const turn of this.mirroredTurns) {
          if (turn.role === "user" || exchanges.length === 0) exchanges.push([]);
          exchanges.at(-1)?.push(turn);
        }
        return exchanges;
      },
      words: (exchange) => exchange.map(({ text }) => text),
      at: (exchange) => exchange[0]?.at,
      remove: (gone) => {
        const turns = new Set([...gone].flat());
        const kept = this.mirroredTurns.filter((turn) => !turns.has(turn));
        this.mirroredTurns.splice(0, this.mirroredTurns.length, ...kept);
      },
    }),
    {
      find: (erased) => this.continuity.words.find(erased),
      drop: (erased) => this.continuity.words.drop(erased),
    },
  );

  /**
   * Records a single desktop<->phone turn into the scrubbed mirror buffer and broadcasts a
   * `thread-mirror` frame. Returns `null` fail-closed when the session or turn is local-only/tainted.
   */
  recordThreadTurn(
    input: {
      id?: string;
      role: "user" | "assistant" | "system";
      source: "desktop" | "mobile";
      from: string;
      text: string;
      at?: string;
      emit?: boolean;
    } & HandoffSessionPrivacyState,
  ): MirroredThreadTurn | null {
    if (this.isSessionBlocked().blocked) return null;
    if (this.evaluateInputPrivacy(input).blocked) return null;

    const cleanText = scrubHandoffText(input.text).trim().slice(0, MAX_TURN_TEXT_CHARS);
    if (!cleanText) return null;
    const cleanFrom =
      scrubLabel(input.from, MAX_FROM_CHARS) || (input.role === "assistant" ? "Astra" : "Captain");
    const id =
      typeof input.id === "string" && /^[A-Za-z0-9._:-]{1,80}$/.test(input.id.trim())
        ? input.id.trim()
        : `turn-${randomBytes(8).toString("base64url")}`;
    const parsedAt = input.at ? Date.parse(input.at) : Number.NaN;
    const at = Number.isFinite(parsedAt)
      ? new Date(parsedAt).toISOString()
      : new Date(this.now()).toISOString();

    const turn: MirroredThreadTurn = {
      id,
      role: input.role,
      source: input.source,
      from: cleanFrom,
      text: cleanText,
      at,
    };

    const existingIdx = this.mirroredTurns.findIndex((entry) => entry.id === turn.id);
    if (existingIdx >= 0) {
      this.mirroredTurns[existingIdx] = turn;
    } else {
      this.mirroredTurns.push(turn);
      while (this.mirroredTurns.length > this.maxThreadTurns) {
        this.mirroredTurns.shift();
      }
    }

    if (input.emit !== false) {
      this.emit({
        type: "thread-mirror",
        turn: { ...turn },
        pinnedMission: this.pinnedMission(),
      });
    }
    return { ...turn };
  }

  /**
   * Invoked when the user locks their PC. Creates a 5-minute scrubbed "Continue with Astra"
   * handoff ticket and emits an owner-only `handoff-ready` SSE event, failing closed whenever
   * the session is marked `sessionReadLocalOnly` or `tainted` unless `allowMinimalPinnedMissionOnly`
   * is explicitly opted in with a valid pinned mission title.
   */
  onPcLocked(input: PcLockHandoffInput): PcLockHandoffResult {
    const sessionCheck = this.isSessionBlocked();
    const inputCheck = this.evaluateInputPrivacy(input);
    const mergedReasons = [...new Set([...sessionCheck.reasons, ...inputCheck.reasons])];
    const isBlocked = mergedReasons.length > 0;

    // When blocked by local-only or taint flags, NEVER trust caller-supplied title, missionTitle,
    // missionId, or pinnedMission — ONLY the server-authoritative pinned mission provider may be used.
    const serverPinned = this.pinnedMission();
    const pinned = isBlocked ? serverPinned : (input.pinnedMission ?? serverPinned);
    const pinnedId = typeof pinned?.id === "string" ? scrubLabel(pinned.id, 64) : "";
    const pinnedTitle = typeof pinned?.title === "string" ? scrubLabel(pinned.title, 140) : "";

    if (isBlocked) {
      if (input.allowMinimalPinnedMissionOnly === true && pinnedTitle.length > 0) {
        try {
          const ticket = this.continuity.createHandoff({
            from: "desktop",
            to: "mobile",
            title: "Continue with Astra",
            summary: "",
            ...(pinnedId ? { missionId: pinnedId } : {}),
            missionTitle: pinnedTitle,
            sessionReadLocalOnly: true,
            tainted: true,
            taintReasons: mergedReasons,
            allowMinimalPinnedMissionOnly: true,
          });
          const pendingCard = toPendingHandoffCard(ticket);
          this.emit({ type: "handoff-ready", ticket: pendingCard });
          return { ok: true, ticket, pendingCard, minimalPinnedOnly: true };
        } catch (error) {
          if (error instanceof HandoffBlockedError) {
            return {
              ok: false,
              blocked: true,
              reason: "local-only-or-tainted-session",
              details: error.details,
            };
          }
          return {
            ok: false,
            blocked: false,
            reason: error instanceof Error ? error.message : String(error),
          };
        }
      }
      return {
        ok: false,
        blocked: true,
        reason: "local-only-or-tainted-session",
        details: mergedReasons,
      };
    }

    // Ingest clean, non-tainted thread preview entries into the mirrored buffer.
    if (Array.isArray(input.threadPreview)) {
      for (const entry of input.threadPreview) {
        if (!entry || typeof entry !== "object") continue;
        if (this.evaluateInputPrivacy(entry).blocked) continue;
        if (typeof entry.text === "string" && entry.text.trim()) {
          this.recordThreadTurn({
            id: entry.id,
            role: entry.role ?? "assistant",
            source: entry.source ?? "desktop",
            from: entry.from ?? (entry.role === "user" ? "PC" : "Astra"),
            text: entry.text,
            at: entry.at,
          });
        } else {
          if (typeof entry.said === "string" && entry.said.trim()) {
            this.recordThreadTurn({
              id: entry.id ? `${entry.id}:u` : undefined,
              role: "user",
              source: entry.source ?? "desktop",
              from: entry.from ?? "PC",
              text: entry.said,
              at: entry.at,
            });
          }
          if (typeof entry.reply === "string" && entry.reply.trim()) {
            this.recordThreadTurn({
              id: entry.id ? `${entry.id}:a` : undefined,
              role: "assistant",
              source: entry.source ?? "desktop",
              from: "Astra",
              text: entry.reply,
              at: entry.at,
            });
          }
        }
      }
    }

    const rawSummary = typeof input.summary === "string" ? scrubHandoffText(input.summary).trim() : "";
    const summary =
      rawSummary ||
      (pinnedTitle
        ? `Continue pinned mission: ${pinnedTitle}`
        : "Continue where you left off on your PC.");

    try {
      const ticket = this.continuity.createHandoff({
        from: "desktop",
        to: "mobile",
        title: input.title ?? "Continue with Astra",
        summary,
        ...(pinnedId ? { missionId: pinnedId } : {}),
        ...(pinnedTitle ? { missionTitle: pinnedTitle } : {}),
      });
      const pendingCard = toPendingHandoffCard(ticket);
      this.emit({ type: "handoff-ready", ticket: pendingCard });
      return { ok: true, ticket, pendingCard, minimalPinnedOnly: false };
    } catch (error) {
      if (error instanceof HandoffBlockedError) {
        return {
          ok: false,
          blocked: true,
          reason: "local-only-or-tainted-session",
          details: error.details,
        };
      }
      return {
        ok: false,
        blocked: false,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** Creates a handoff ticket subject to active session + payload privacy/taint gates. */
  createHandoff(input: Parameters<SessionContinuityManager["createHandoff"]>[0]): HandoffTicket {
    const sessionCheck = this.isSessionBlocked();
    const inputCheck = this.evaluateInputPrivacy(input as HandoffSessionPrivacyState);
    const mergedReasons = [...new Set([...sessionCheck.reasons, ...inputCheck.reasons])];
    const isBlocked = mergedReasons.length > 0;

    if (isBlocked) {
      // Never accept caller-supplied title, summary, missionTitle, or missionId from a tainted/local-only
      // request. Only a server-authoritative pinned mission may be emitted as a minimal pinned-only card.
      const serverPinned = this.pinnedMission();
      const safePinnedTitle =
        typeof serverPinned?.title === "string" ? scrubLabel(serverPinned.title, 140) : "";
      const safePinnedId =
        typeof serverPinned?.id === "string" ? scrubLabel(serverPinned.id, 64) : "";
      if (input.allowMinimalPinnedMissionOnly !== true || !safePinnedTitle) {
        throw new HandoffBlockedError(
          "Handoff blocked: session contains local-only or tainted context.",
          mergedReasons,
        );
      }
      const ticket = this.continuity.createHandoff({
        from: input.from,
        to: input.to,
        title: "Continue with Astra",
        summary: "",
        ...(safePinnedId ? { missionId: safePinnedId } : {}),
        missionTitle: safePinnedTitle,
        sessionReadLocalOnly: true,
        tainted: true,
        taintReasons: mergedReasons,
        allowMinimalPinnedMissionOnly: true,
      });
      if (ticket.to === "mobile") {
        this.emit({ type: "handoff-ready", ticket: toPendingHandoffCard(ticket) });
      }
      return ticket;
    }

    const ticket = this.continuity.createHandoff(input);
    if (ticket.to === "mobile") {
      this.emit({ type: "handoff-ready", ticket: toPendingHandoffCard(ticket) });
    }
    return ticket;
  }

  /** Claims a single-use handoff ticket and returns the scrubbed ticket + mirrored thread + pinned mission. */
  claimHandoff(ticketId: string, endpoint: "desktop" | "mobile"): HandoffClaimResult | null {
    const blocked = this.isSessionBlocked();
    if (blocked.blocked) {
      const candidate = this.continuity
        .activeTickets()
        .find((entry) => entry.id === ticketId && entry.to === endpoint);
      if (candidate && candidate.minimalPinnedOnly !== true) {
        throw new HandoffBlockedError(
          "Handoff claim blocked: session contains local-only or tainted context.",
          blocked.reasons,
        );
      }
    }
    const ticket = this.continuity.claimHandoff(ticketId, endpoint);
    if (!ticket) return null;
    const thread =
      ticket.minimalPinnedOnly === true || blocked.blocked
        ? []
        : this.mirroredTurns.map((entry) => ({ ...entry }));
    return {
      ticket,
      pinnedMission: this.pinnedMission(),
      thread,
    };
  }

  /** Returns minimal safe pending handoff cards (zero thread prose) for Bearer-only notification polling. */
  pendingFor(destination: "desktop" | "mobile" = "mobile"): PendingHandoffCard[] {
    if (this.isSessionBlocked().blocked) {
      return this.continuity
        .activeTickets()
        .filter((ticket) => ticket.to === destination && ticket.minimalPinnedOnly === true)
        .map((ticket) => toPendingHandoffCard(ticket));
    }
    return this.continuity.peekPending(destination);
  }

  /** Returns the scrubbed live thread mirror snapshot, failing closed on local-only or tainted sessions. */
  getThreadSnapshot(): HandoffThreadSnapshot {
    const blocked = this.isSessionBlocked();
    if (blocked.blocked) {
      return {
        ok: false,
        blocked: true,
        reason: "local-only-or-tainted-session",
        details: blocked.reasons,
      };
    }
    const pending = this.pendingFor("mobile")[0] ?? null;
    return {
      ok: true,
      turns: this.mirroredTurns.map((entry) => ({ ...entry })),
      pinnedMission: this.pinnedMission(),
      pendingHandoff: pending,
    };
  }
}

export interface WireHandoffContinuityDeps {
  station: {
    attachHandoffContinuity?(manager: HandoffContinuityManager): void;
    pushHandoffReady(ticket: PendingHandoffCard): void;
    pushThreadMirror(turn: MirroredThreadTurn, pinnedMission?: PinnedMissionView | null): void;
  };
  manager: HandoffContinuityManager;
  /** Optional screen-lock listener registrar (e.g. Electron `powerMonitor.on("lock-screen", cb)`). */
  onScreenLock?: (handler: () => void) => (() => void) | undefined;
  /** Optional callback returning the current desktop handoff context when the PC locks. */
  getLockContext?: () => PcLockHandoffInput | null | undefined;
}

/**
 * Clean 2-line integration helper connecting `HandoffContinuityManager` to `Station` and optional
 * OS screen-lock triggers without editing `src/main/index.ts`.
 */
export function wireHandoffContinuity(deps: WireHandoffContinuityDeps): () => void {
  let disposed = false;
  let unsubManager: (() => void) | null = null;
  if (typeof deps.station.attachHandoffContinuity === "function") {
    deps.station.attachHandoffContinuity(deps.manager);
  } else {
    unsubManager = deps.manager.subscribe((ev) => {
      if (ev.type === "handoff-ready") {
        deps.station.pushHandoffReady(ev.ticket);
      } else if (ev.type === "thread-mirror") {
        deps.station.pushThreadMirror(ev.turn, ev.pinnedMission);
      }
    });
  }

  let unsubLock: (() => void) | undefined;
  if (deps.onScreenLock && deps.getLockContext) {
    const getContext = deps.getLockContext;
    unsubLock = deps.onScreenLock(() => {
      if (disposed) return;
      const ctx = getContext();
      if (!ctx) return;
      deps.manager.onPcLocked(ctx);
    });
  }

  return () => {
    if (disposed) return;
    disposed = true;
    unsubManager?.();
    unsubManager = null;
    if (typeof unsubLock === "function") unsubLock();
  };
}
