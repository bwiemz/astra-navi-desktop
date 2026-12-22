import { z } from "zod";
import { withoutUnseen } from "./unseen.ts";

/**
 * Phase v8.1 Track 2 — Abstract OpenXR Gaze/Pinch Ambient Micro-Gesture Input Bus
 * (`src/core/xrAmbientGestureBus.ts`).
 *
 * Architectural & Security Invariants:
 * - Extensible HID Event Schema covering OpenXR gaze/hand micro-gestures
 *   (`gaze_dwell`, `hand_pinch`, `double_pinch`, `head_nod_dismiss`) PLUS reserved
 *   future wrist-sEMG modality tags (`emg_pinch`, `emg_flick`) so v10 wrist sEMG
 *   hardware plugs directly into the exact same validated bus without wire churn.
 * - Strict anti-jitter thresholds: `dwellMs >= 250` and `confidence >= 0.75`.
 * - Strict monotonic per-device sequence replay defense (`sequence > lastSequence`).
 * - Debounced card-action resolution strictly restricted to `dismiss`, `snooze`,
 *   and `confirm_safe` — NEVER `approve_pc_only` or high-impact mutations
 *   (shell / file_write / credential / payment / server `pcOnly: true`).
 * - Target `< 300 ms` silent ambient action resolution SLA tracked with live
 *   rolling `p95LatencyMs` and fail-closed `pcOnlyBlockedCount` counters.
 */

export const OPENXR_ACTIVE_GESTURE_MODALITIES = [
  "gaze_dwell",
  "hand_pinch",
  "double_pinch",
  "head_nod_dismiss",
] as const;

export const WRIST_SEMG_RESERVED_MODALITIES = [
  "emg_pinch",
  "emg_flick",
] as const;

export const AMBIENT_GESTURE_MODALITIES = [
  ...OPENXR_ACTIVE_GESTURE_MODALITIES,
  ...WRIST_SEMG_RESERVED_MODALITIES,
] as const;

export type AmbientGestureModality = (typeof AMBIENT_GESTURE_MODALITIES)[number];

export type AmbientGestureModalityFamily = "openxr_gaze_hand" | "wrist_semg_reserved";

export const AMBIENT_CARD_ACTIONS = ["dismiss", "snooze", "confirm_safe"] as const;
export type AmbientCardAction = (typeof AMBIENT_CARD_ACTIONS)[number];

export const AMBIENT_GESTURE_MIN_DWELL_MS = 250 as const;
export const AMBIENT_GESTURE_MIN_CONFIDENCE = 0.75 as const;
export const AMBIENT_GESTURE_SLA_MS = 300 as const;
export const DEFAULT_AMBIENT_DEBOUNCE_MS = 180 as const;
export const DEFAULT_GAZE_FOCUS_TTL_MS = 4_000 as const;
export const DEFAULT_MAX_GESTURE_AGE_MS = 5_000 as const;
export const DEFAULT_AMBIENT_SNOOZE_MS = 5 * 60 * 1_000;
export const AMBIENT_PC_ONLY_REJECTED_CODE = "PC_ONLY_ACTION_REJECTED" as const;

export type AmbientGestureErrorCode =
  | "AMBIENT_GESTURE_DISABLED"
  | "INVALID_GESTURE_EVENT"
  | "AMBIENT_ACTION_FORBIDDEN"
  | typeof AMBIENT_PC_ONLY_REJECTED_CODE
  | "INSUFFICIENT_GAZE_DWELL"
  | "LOW_GESTURE_CONFIDENCE"
  | "GESTURE_SEQUENCE_REPLAY"
  | "GESTURE_STALE_TIMESTAMP"
  | "GESTURE_DEBOUNCED"
  | "CARD_NOT_FOUND"
  | "OWNER_REQUIRED";

export const AmbientMicroGestureEventSchema = z.object({
  modality: z.enum(AMBIENT_GESTURE_MODALITIES),
  cardId: z.string().trim().min(1).max(128),
  requestedAction: z.string().trim().min(1).max(64).optional(),
  dwellMs: z.number().finite().min(0).max(60_000),
  confidence: z.number().finite().min(0).max(1),
  sequence: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  clientTimestampMs: z.number().finite().min(0),
  gazeTargetCardId: z.string().trim().min(1).max(128).optional(),
  snoozeMs: z.number().int().min(10_000).max(3_600_000).optional(),
});

export type AmbientMicroGestureEvent = z.infer<typeof AmbientMicroGestureEventSchema>;

export interface AmbientTargetCardDescriptor {
  readonly cardId: string;
  readonly kind: "notification" | "queued_action" | "approval_card";
  readonly title: string;
  readonly command: string;
  readonly pcOnly: boolean;
  readonly alreadyResolved?: boolean;
}

export interface AmbientGestureEvaluationInput {
  readonly deviceId: string;
  readonly isOwner: boolean;
  readonly event: unknown;
  readonly targetCard?: AmbientTargetCardDescriptor | null;
  readonly receivedAtMs?: number;
}

export interface AmbientGestureRecentRecord {
  readonly atMs: number;
  readonly modality: AmbientGestureModality;
  readonly modalityFamily: AmbientGestureModalityFamily;
  readonly resolvedAction: AmbientCardAction | "focus" | "rejected";
  readonly ok: boolean;
  readonly code: string;
  readonly cardId: string;
  readonly sequence: number;
  readonly latencyMs: number;
  readonly within300MsSla: boolean;
}

export type AmbientGestureEvaluationResult =
  | {
      readonly ok: true;
      readonly status: 200;
      readonly code: "GAZE_FOCUS_LATCHED" | "AMBIENT_GESTURE_ACCEPTED";
      readonly modality: AmbientGestureModality;
      readonly modalityFamily: AmbientGestureModalityFamily;
      readonly resolvedAction: AmbientCardAction | "focus";
      readonly cardId: string;
      readonly sequence: number;
      readonly latencyMs: number;
      readonly within300MsSla: boolean;
      readonly snoozeUntilMs?: number;
      readonly reason: string;
    }
  | {
      readonly ok: false;
      readonly status: 400 | 403 | 404 | 409;
      readonly code: AmbientGestureErrorCode;
      readonly modality?: AmbientGestureModality;
      readonly modalityFamily?: AmbientGestureModalityFamily;
      readonly cardId: string;
      readonly sequence: number;
      readonly latencyMs: number;
      readonly reason: string;
    };

export interface XrAmbientGestureBusSnapshot {
  readonly enabled: boolean;
  readonly minDwellMs: number;
  readonly minConfidence: number;
  readonly slaMs: typeof AMBIENT_GESTURE_SLA_MS;
  readonly supportedModalities: readonly AmbientGestureModality[];
  readonly activeOpenXrModalities: readonly (typeof OPENXR_ACTIVE_GESTURE_MODALITIES)[number][];
  readonly reservedSemgModalities: readonly (typeof WRIST_SEMG_RESERVED_MODALITIES)[number][];
  readonly allowedCardActions: readonly AmbientCardAction[];
  readonly totalReceived: number;
  readonly totalAccepted: number;
  readonly totalRejected: number;
  readonly pcOnlyBlockedCount: number;
  readonly replayBlockedCount: number;
  readonly lowConfidenceBlockedCount: number;
  readonly lowDwellBlockedCount: number;
  readonly debouncedCount: number;
  readonly lastLatencyMs: number | null;
  readonly p95LatencyMs: number | null;
  readonly within300MsSla: boolean;
  readonly recentEvents: readonly AmbientGestureRecentRecord[];
}

export interface XrAmbientGestureBusOptions {
  readonly enabled?: boolean;
  readonly minDwellMs?: number;
  readonly minConfidence?: number;
  readonly debounceWindowMs?: number;
  readonly gazeFocusTtlMs?: number;
  readonly maxEventAgeMs?: number;
  readonly now?: () => number;
  readonly isHighImpactCommand?: (command: string, title?: string) => boolean;
}

const XR_SAFE_AMBIENT_EXACT_IDS = new Set([
  "hud_notification_safe_ack",
  "notification_ack",
  "notification_dismiss",
  "notification_snooze",
  "reminder_ack",
  "reminder_dismiss",
  "reminder_snooze",
  "calendar_snooze_5m",
  "リマインダー確認",
  "提醒确认",
]);

const XR_SAFE_AMBIENT_ID_RE =
  /^(?:calendar|reminder|timer|alarm|notification)_(?:ack|dismiss|snooze)(?:_[a-z0-9]{1,12})?$/i;

const XR_SAFE_AMBIENT_PREFIX_RE =
  /^(?:lights|focus|media|timer|alarm|reminder|calendar):\s*[\p{L}\p{N}\s.,!?_-]{1,80}$/u;

const XR_SAFE_AMBIENT_META_RE = /[|;&$`><(){}\\/'"\n\r]|(?:^|[\s:_-])--?auto-approve|:\/\//;

const XR_HIGH_IMPACT_VERB_RE =
  /(?:^|[\s_.:/\\-])(?:shell|bash|sh|zsh|fish|powershell(?:\.exe)?|pwsh|cmd(?:\.exe)?|run_command|exec|execsync|eval|spawn|spawnsync|child_process|terminal|sudo|doas|rm|rmdir|del|remove-item|chmod|chown|mkfs|dd|kill|pkill|systemctl|shutdown|reboot|terraform|tofu|git|push|psql|sql|drop|destroy|docker|kubectl|ssh|scp|curl|wget|osascript|wscript|cscript|mshta|regedit|schtasks|node|perl|ruby|python3?|php|write_file|writefile|writefilesync|edit_file|editfile|delete_file|deletefile|delete|file_write|save_file|savefile|create_file|createfile|overwrite|truncate|unlink|unlinksync|rmsync|patch_file|apply_patch|tee|mv|install|uninstall|credentials?|passwords?|passwd|secrets?|api_?key|tokens?|ssh_?key|id_rsa|id_ed25519|keychain|vault|oauth|cookies?|private_?key|bearer|jwt|totp|mfa|2fa|seed|mnemonic|\.env|aws_access|payments?|pay|paypal|venmo|purchase|buy|checkout|transfer|wire|bank|invoice|billing|stripe|credit_?card|debit|wallet|crypto|bitcoin|eth_send|sign_tx|charge|refund|iban|ach)(?:$|[\s_.:/\\-])|ghp_|シェル|コマンド実行|実行命令|执行命令|运行命令|系统命令|端末|终端|ファイル書|書き込|上書き|ファイル削除|削除|写入文件|寫入文件|修改文件|覆盖文件|删除文件|删除|パスワード|認証情報|秘密鍵|トークン|シークレット|密码|密碼|凭证|憑證|私钥|私鑰|密钥|密鑰|令牌|口令|銀行振込|振込|決済|支払|送金|購入|銀行轉帳|银行转账|转账|轉帳|付款|支付|汇款|匯款|购买|購買|刷卡|钱包/i;

/**
 * Strict fail-closed allowlist check for ambient XR micro-gestures (`xr_hud`):
 * returns `true` (high-impact / PC-only) for EVERYTHING unless the normalized command
 * strictly matches a harmless notification, reminder, calendar-snooze, or comfort action
 * with zero shell metacharacters or destructive/sensitive verbs.
 */
export function isXrSafeAmbientAllowlistedCommand(command: string, title = ""): boolean {
  if (typeof command !== "string" || command.length > 200) return false;
  if (typeof title === "string" && title.length > 200) return false;
  const cleanCmd = withoutUnseen(command.normalize("NFKC")).trim();
  if (!cleanCmd || cleanCmd.length > 160) return false;
  const cleanTitle = withoutUnseen((typeof title === "string" ? title : "").normalize("NFKC")).trim();
  const combined = cleanTitle ? `${cleanCmd} ${cleanTitle}` : cleanCmd;
  if (XR_SAFE_AMBIENT_META_RE.test(combined)) return false;
  if (XR_HIGH_IMPACT_VERB_RE.test(combined)) return false;
  return (
    XR_SAFE_AMBIENT_EXACT_IDS.has(cleanCmd) ||
    XR_SAFE_AMBIENT_ID_RE.test(cleanCmd) ||
    XR_SAFE_AMBIENT_PREFIX_RE.test(cleanCmd)
  );
}

function defaultHighImpactCheck(command: string, title = ""): boolean {
  return !isXrSafeAmbientAllowlistedCommand(command, title);
}

export function classifyGestureModalityFamily(
  modality: AmbientGestureModality,
): AmbientGestureModalityFamily {
  return modality === "emg_pinch" || modality === "emg_flick"
    ? "wrist_semg_reserved"
    : "openxr_gaze_hand";
}

function isAllowedAmbientCardAction(value: string): value is AmbientCardAction {
  return value === "dismiss" || value === "snooze" || value === "confirm_safe";
}

function defaultActionForModality(modality: AmbientGestureModality): AmbientCardAction | "focus" {
  switch (modality) {
    case "gaze_dwell":
      return "focus";
    case "hand_pinch":
    case "emg_pinch":
      return "confirm_safe";
    case "double_pinch":
    case "emg_flick":
      return "snooze";
    case "head_nod_dismiss":
      return "dismiss";
  }
}

function looksLikePcOnlyEscalationAction(rawAction: string): boolean {
  const normalized = withoutUnseen(rawAction.normalize("NFKC")).trim().toLowerCase();
  return (
    normalized.includes("pc_only") ||
    normalized.includes("pconly") ||
    normalized.includes("approve") ||
    normalized.includes("exec") ||
    normalized.includes("shell") ||
    normalized.includes("elevate") ||
    normalized.includes("mutat") ||
    normalized.includes("payment") ||
    normalized.includes("credential")
  );
}

function computeP95(samples: readonly number[]): number | null {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
  const value = sorted[idx] ?? 0;
  return Math.round(value * 100) / 100;
}

/**
 * Stateful OpenXR Gaze/Pinch (+ reserved wrist sEMG) ambient micro-gesture input bus.
 * Evaluates raw HID gesture frames deterministically in `< 1 ms` server CPU time so
 * end-to-end loopback/LAN `X25519MLKEM768` TLS WebSocket HUD actions stay well `< 300 ms`.
 */
export class XrAmbientGestureBus {
  private enabled: boolean;
  private minDwellMs: number;
  private minConfidence: number;
  private readonly debounceWindowMs: number;
  private readonly gazeFocusTtlMs: number;
  private readonly maxEventAgeMs: number;
  private readonly now: () => number;
  private readonly isHighImpactCommand: (command: string, title?: string) => boolean;

  private readonly lastSequenceByDevice = new Map<string, number>();
  private readonly gazeFocusByDevice = new Map<
    string,
    { cardId: string; dwellMs: number; latchedAtMs: number }
  >();
  private readonly lastActionByKey = new Map<string, number>();
  private readonly latencySamplesMs: number[] = [];
  private readonly recentEvents: AmbientGestureRecentRecord[] = [];

  private totalReceived = 0;
  private totalAccepted = 0;
  private totalRejected = 0;
  private pcOnlyBlockedCount = 0;
  private replayBlockedCount = 0;
  private lowConfidenceBlockedCount = 0;
  private lowDwellBlockedCount = 0;
  private debouncedCount = 0;
  private lastLatencyMs: number | null = null;

  constructor(options: XrAmbientGestureBusOptions = {}) {
    this.enabled = options.enabled !== false;
    this.minDwellMs = Math.max(
      AMBIENT_GESTURE_MIN_DWELL_MS,
      Math.min(5_000, Math.trunc(options.minDwellMs ?? AMBIENT_GESTURE_MIN_DWELL_MS)),
    );
    this.minConfidence = Math.max(
      0.5,
      Math.min(
        0.99,
        typeof options.minConfidence === "number" && Number.isFinite(options.minConfidence)
          ? Math.round(options.minConfidence * 100) / 100
          : AMBIENT_GESTURE_MIN_CONFIDENCE,
      ),
    );
    this.debounceWindowMs = Math.max(
      0,
      Math.min(5_000, Math.trunc(options.debounceWindowMs ?? DEFAULT_AMBIENT_DEBOUNCE_MS)),
    );
    this.gazeFocusTtlMs = Math.max(
      500,
      Math.min(30_000, Math.trunc(options.gazeFocusTtlMs ?? DEFAULT_GAZE_FOCUS_TTL_MS)),
    );
    this.maxEventAgeMs = Math.max(
      500,
      Math.min(60_000, Math.trunc(options.maxEventAgeMs ?? DEFAULT_MAX_GESTURE_AGE_MS)),
    );
    this.now = options.now ?? (() => Date.now());
    this.isHighImpactCommand = options.isHighImpactCommand ?? defaultHighImpactCheck;
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = Boolean(enabled);
  }

  setThresholds(input: { readonly minDwellMs?: number; readonly minConfidence?: number }): void {
    if (typeof input.minDwellMs === "number" && Number.isFinite(input.minDwellMs)) {
      this.minDwellMs = Math.max(
        AMBIENT_GESTURE_MIN_DWELL_MS,
        Math.min(5_000, Math.trunc(input.minDwellMs)),
      );
    }
    if (typeof input.minConfidence === "number" && Number.isFinite(input.minConfidence)) {
      this.minConfidence = Math.max(0.5, Math.min(0.99, Math.round(input.minConfidence * 100) / 100));
    }
  }

  /** Clears per-device sequence/gaze caches without losing monotonic counters if desired, or full reset. */
  resetDeviceState(deviceId?: string): void {
    if (deviceId) {
      const clean = deviceId.trim();
      this.lastSequenceByDevice.delete(clean);
      this.gazeFocusByDevice.delete(clean);
      for (const key of this.lastActionByKey.keys()) {
        if (key.startsWith(`${clean}:`)) {
          this.lastActionByKey.delete(key);
        }
      }
      return;
    }
    this.lastSequenceByDevice.clear();
    this.gazeFocusByDevice.clear();
    this.lastActionByKey.clear();
  }

  private recordRecent(entry: AmbientGestureRecentRecord): void {
    this.recentEvents.push(entry);
    if (this.recentEvents.length > 24) {
      this.recentEvents.splice(0, this.recentEvents.length - 24);
    }
  }

  private recordAcceptedLatency(latencyMs: number): void {
    const clean = Math.max(0, Math.round(latencyMs * 100) / 100);
    this.lastLatencyMs = clean;
    this.latencySamplesMs.push(clean);
    if (this.latencySamplesMs.length > 200) {
      this.latencySamplesMs.splice(0, this.latencySamplesMs.length - 200);
    }
  }

  /**
   * Evaluates one incoming ambient micro-gesture HID event fail-closed.
   * Rejects disabled bus, non-owner callers, forbidden actions (`approve_pc_only`),
   * replayed sequences, stale timestamps, insufficient dwell (`< 250 ms`), low confidence
   * (`< 0.75`), debounced repeats, and ANY `confirm_safe` targeting a `pcOnly` or high-impact card.
   */
  processGesture(input: AmbientGestureEvaluationInput): AmbientGestureEvaluationResult {
    const receivedAtMs = input.receivedAtMs ?? this.now();
    const t0 = performance.now();
    this.totalReceived += 1;

    const rawObj =
      input.event && typeof input.event === "object" && !Array.isArray(input.event)
        ? (input.event as Record<string, unknown>)
        : {};
    const rawCardId = typeof rawObj["cardId"] === "string" ? rawObj["cardId"].trim().slice(0, 128) : "";
    const rawSeq =
      typeof rawObj["sequence"] === "number" && Number.isInteger(rawObj["sequence"])
        ? rawObj["sequence"]
        : 0;

    if (!this.enabled) {
      this.totalRejected += 1;
      return {
        ok: false,
        status: 403,
        code: "AMBIENT_GESTURE_DISABLED",
        cardId: rawCardId,
        sequence: rawSeq,
        latencyMs: Math.round((performance.now() - t0) * 100) / 100,
        reason: "XR ambient gaze/pinch micro-gestures are disabled in Settings.",
      };
    }

    if (!input.isOwner) {
      this.totalRejected += 1;
      return {
        ok: false,
        status: 403,
        code: "OWNER_REQUIRED",
        cardId: rawCardId,
        sequence: rawSeq,
        latencyMs: Math.round((performance.now() - t0) * 100) / 100,
        reason: "Only an owner-paired XR device may trigger ambient HUD micro-gestures.",
      };
    }

    const parsed = AmbientMicroGestureEventSchema.safeParse(input.event);
    if (!parsed.success) {
      this.totalRejected += 1;
      return {
        ok: false,
        status: 400,
        code: "INVALID_GESTURE_EVENT",
        cardId: rawCardId,
        sequence: rawSeq,
        latencyMs: Math.round((performance.now() - t0) * 100) / 100,
        reason: `Malformed ambient micro-gesture payload: ${parsed.error.issues[0]?.message ?? "invalid schema"}`,
      };
    }

    const ev = parsed.data;
    const modalityFamily = classifyGestureModalityFamily(ev.modality);
    const cleanDeviceId = input.deviceId.trim() || "xr_unknown";
    const computeLatency = (): number => {
      const serverMs = Math.max(0.05, performance.now() - t0);
      if (ev.clientTimestampMs > 0) {
        const delta = receivedAtMs - ev.clientTimestampMs;
        if (delta >= 0 && delta <= this.maxEventAgeMs) {
          return Math.round(Math.max(serverMs, delta) * 100) / 100;
        }
      }
      return Math.round(serverMs * 100) / 100;
    };

    // 1. Strict monotonic sequence anti-replay check (per paired device)
    const lastSeq = this.lastSequenceByDevice.get(cleanDeviceId) ?? 0;
    if (ev.sequence <= lastSeq) {
      this.totalRejected += 1;
      this.replayBlockedCount += 1;
      const latencyMs = computeLatency();
      this.recordRecent({
        atMs: receivedAtMs,
        modality: ev.modality,
        modalityFamily,
        resolvedAction: "rejected",
        ok: false,
        code: "GESTURE_SEQUENCE_REPLAY",
        cardId: ev.cardId,
        sequence: ev.sequence,
        latencyMs,
        within300MsSla: latencyMs < AMBIENT_GESTURE_SLA_MS,
      });
      return {
        ok: false,
        status: 403,
        code: "GESTURE_SEQUENCE_REPLAY",
        modality: ev.modality,
        modalityFamily,
        cardId: ev.cardId,
        sequence: ev.sequence,
        latencyMs,
        reason: `Rejected non-monotonic gesture sequence ${ev.sequence} (last seen ${lastSeq}).`,
      };
    }

    // 2. Reject stale or far-future timestamps
    const ageMs = receivedAtMs - ev.clientTimestampMs;
    if (ageMs > this.maxEventAgeMs || ageMs < -this.maxEventAgeMs) {
      this.totalRejected += 1;
      const latencyMs = Math.round((performance.now() - t0) * 100) / 100;
      return {
        ok: false,
        status: 403,
        code: "GESTURE_STALE_TIMESTAMP",
        modality: ev.modality,
        modalityFamily,
        cardId: ev.cardId,
        sequence: ev.sequence,
        latencyMs,
        reason: `Rejected stale ambient gesture timestamp (skew ${Math.round(ageMs)} ms exceeds ${this.maxEventAgeMs} ms).`,
      };
    }

    // 3. Reject forbidden actions BEFORE consuming sequence or accepting (fail-closed on `approve_pc_only` etc.)
    let resolvedAction: AmbientCardAction | "focus";
    if (ev.requestedAction !== undefined) {
      if (!isAllowedAmbientCardAction(ev.requestedAction)) {
        this.totalRejected += 1;
        const isPcOnlyAttempt = looksLikePcOnlyEscalationAction(ev.requestedAction);
        const code: AmbientGestureErrorCode = isPcOnlyAttempt
          ? AMBIENT_PC_ONLY_REJECTED_CODE
          : "AMBIENT_ACTION_FORBIDDEN";
        if (isPcOnlyAttempt) {
          this.pcOnlyBlockedCount += 1;
        }
        const latencyMs = computeLatency();
        this.recordRecent({
          atMs: receivedAtMs,
          modality: ev.modality,
          modalityFamily,
          resolvedAction: "rejected",
          ok: false,
          code,
          cardId: ev.cardId,
          sequence: ev.sequence,
          latencyMs,
          within300MsSla: latencyMs < AMBIENT_GESTURE_SLA_MS,
        });
        return {
          ok: false,
          status: 403,
          code,
          modality: ev.modality,
          modalityFamily,
          cardId: ev.cardId,
          sequence: ev.sequence,
          latencyMs,
          reason:
            "Ambient micro-gestures permit ONLY dismiss, snooze, or confirm_safe — never approve_pc_only or high-impact mutations.",
        };
      }
      resolvedAction = ev.requestedAction;
    } else {
      resolvedAction = defaultActionForModality(ev.modality);
    }

    // 4. Strict confidence threshold (`confidence >= this.minConfidence`)
    if (ev.confidence < this.minConfidence) {
      this.totalRejected += 1;
      this.lowConfidenceBlockedCount += 1;
      const latencyMs = computeLatency();
      this.recordRecent({
        atMs: receivedAtMs,
        modality: ev.modality,
        modalityFamily,
        resolvedAction: "rejected",
        ok: false,
        code: "LOW_GESTURE_CONFIDENCE",
        cardId: ev.cardId,
        sequence: ev.sequence,
        latencyMs,
        within300MsSla: latencyMs < AMBIENT_GESTURE_SLA_MS,
      });
      return {
        ok: false,
        status: 400,
        code: "LOW_GESTURE_CONFIDENCE",
        modality: ev.modality,
        modalityFamily,
        cardId: ev.cardId,
        sequence: ev.sequence,
        latencyMs,
        reason: `Gesture confidence ${ev.confidence.toFixed(2)} is below required ${this.minConfidence.toFixed(2)} threshold.`,
      };
    }

    // 5. Strict gaze-dwell threshold (`dwellMs >= this.minDwellMs` either directly or via live latched gaze_dwell on the same card)
    const activeFocus = this.gazeFocusByDevice.get(cleanDeviceId);
    const hasValidLatchedFocus =
      activeFocus !== undefined &&
      activeFocus.cardId === ev.cardId &&
      receivedAtMs - activeFocus.latchedAtMs <= this.gazeFocusTtlMs &&
      activeFocus.dwellMs >= this.minDwellMs;
    const effectiveDwellMs = Math.max(ev.dwellMs, hasValidLatchedFocus ? activeFocus.dwellMs : 0);

    if (ev.gazeTargetCardId && ev.gazeTargetCardId !== ev.cardId) {
      this.totalRejected += 1;
      this.lowDwellBlockedCount += 1;
      const latencyMs = computeLatency();
      return {
        ok: false,
        status: 400,
        code: "INSUFFICIENT_GAZE_DWELL",
        modality: ev.modality,
        modalityFamily,
        cardId: ev.cardId,
        sequence: ev.sequence,
        latencyMs,
        reason: "Gaze target card does not match the gesture cardId.",
      };
    }

    if (effectiveDwellMs < this.minDwellMs) {
      this.totalRejected += 1;
      this.lowDwellBlockedCount += 1;
      const latencyMs = computeLatency();
      this.recordRecent({
        atMs: receivedAtMs,
        modality: ev.modality,
        modalityFamily,
        resolvedAction: "rejected",
        ok: false,
        code: "INSUFFICIENT_GAZE_DWELL",
        cardId: ev.cardId,
        sequence: ev.sequence,
        latencyMs,
        within300MsSla: latencyMs < AMBIENT_GESTURE_SLA_MS,
      });
      return {
        ok: false,
        status: 400,
        code: "INSUFFICIENT_GAZE_DWELL",
        modality: ev.modality,
        modalityFamily,
        cardId: ev.cardId,
        sequence: ev.sequence,
        latencyMs,
        reason: `Gaze dwell ${Math.round(effectiveDwellMs)} ms is below required ${this.minDwellMs} ms threshold.`,
      };
    }

    // Advance monotonic sequence watermark now that event structure, freshness & thresholds passed
    this.lastSequenceByDevice.set(cleanDeviceId, ev.sequence);

    // 6. Pure gaze_dwell latches focus on cardId so a subsequent hand_pinch / emg_pinch resolves cleanly
    if (resolvedAction === "focus") {
      this.gazeFocusByDevice.set(cleanDeviceId, {
        cardId: ev.cardId,
        dwellMs: ev.dwellMs,
        latchedAtMs: receivedAtMs,
      });
      const latencyMs = computeLatency();
      this.totalAccepted += 1;
      this.recordAcceptedLatency(latencyMs);
      this.recordRecent({
        atMs: receivedAtMs,
        modality: ev.modality,
        modalityFamily,
        resolvedAction: "focus",
        ok: true,
        code: "GAZE_FOCUS_LATCHED",
        cardId: ev.cardId,
        sequence: ev.sequence,
        latencyMs,
        within300MsSla: latencyMs < AMBIENT_GESTURE_SLA_MS,
      });
      return {
        ok: true,
        status: 200,
        code: "GAZE_FOCUS_LATCHED",
        modality: ev.modality,
        modalityFamily,
        resolvedAction: "focus",
        cardId: ev.cardId,
        sequence: ev.sequence,
        latencyMs,
        within300MsSla: latencyMs < AMBIENT_GESTURE_SLA_MS,
        reason: `Gaze dwell (${Math.round(ev.dwellMs)} ms) latched onto card ${ev.cardId}.`,
      };
    }

    // 7. Fail-closed pcOnly & high-impact refusal BEFORE debounce/execution on `confirm_safe`!
    if (resolvedAction === "confirm_safe") {
      const card = input.targetCard ?? null;
      if (!card) {
        this.totalRejected += 1;
        const latencyMs = computeLatency();
        return {
          ok: false,
          status: 404,
          code: "CARD_NOT_FOUND",
          modality: ev.modality,
          modalityFamily,
          cardId: ev.cardId,
          sequence: ev.sequence,
          latencyMs,
          reason: `No active safe approval card matches "${ev.cardId}".`,
        };
      }
      const highImpact = card.pcOnly || this.isHighImpactCommand(card.command, card.title);
      if (highImpact) {
        this.totalRejected += 1;
        this.pcOnlyBlockedCount += 1;
        const latencyMs = computeLatency();
        this.recordRecent({
          atMs: receivedAtMs,
          modality: ev.modality,
          modalityFamily,
          resolvedAction: "rejected",
          ok: false,
          code: AMBIENT_PC_ONLY_REJECTED_CODE,
          cardId: ev.cardId,
          sequence: ev.sequence,
          latencyMs,
          within300MsSla: latencyMs < AMBIENT_GESTURE_SLA_MS,
        });
        return {
          ok: false,
          status: 403,
          code: AMBIENT_PC_ONLY_REJECTED_CODE,
          modality: ev.modality,
          modalityFamily,
          cardId: ev.cardId,
          sequence: ev.sequence,
          latencyMs,
          reason:
            "High-impact or pcOnly action CANNOT be approved via XR gaze/pinch micro-gesture — approve on PC.",
        };
      }
      if (card.alreadyResolved) {
        this.totalRejected += 1;
        const latencyMs = computeLatency();
        return {
          ok: false,
          status: 409,
          code: "GESTURE_DEBOUNCED",
          modality: ev.modality,
          modalityFamily,
          cardId: ev.cardId,
          sequence: ev.sequence,
          latencyMs,
          reason: "Target card was already resolved.",
        };
      }
    }

    // 8. Debounce repeated identical (deviceId, cardId, action) bursts
    const debounceKey = `${cleanDeviceId}:${ev.cardId}:${resolvedAction}`;
    const lastActionAt = this.lastActionByKey.get(debounceKey);
    if (
      lastActionAt !== undefined &&
      this.debounceWindowMs > 0 &&
      receivedAtMs - lastActionAt < this.debounceWindowMs
    ) {
      this.totalRejected += 1;
      this.debouncedCount += 1;
      const latencyMs = computeLatency();
      this.recordRecent({
        atMs: receivedAtMs,
        modality: ev.modality,
        modalityFamily,
        resolvedAction: "rejected",
        ok: false,
        code: "GESTURE_DEBOUNCED",
        cardId: ev.cardId,
        sequence: ev.sequence,
        latencyMs,
        within300MsSla: latencyMs < AMBIENT_GESTURE_SLA_MS,
      });
      return {
        ok: false,
        status: 409,
        code: "GESTURE_DEBOUNCED",
        modality: ev.modality,
        modalityFamily,
        cardId: ev.cardId,
        sequence: ev.sequence,
        latencyMs,
        reason: `Debounced duplicate ${resolvedAction} gesture within ${this.debounceWindowMs} ms window.`,
      };
    }

    if (this.lastActionByKey.size >= 512) {
      const oldest = this.lastActionByKey.keys().next().value;
      if (oldest) this.lastActionByKey.delete(oldest);
    }
    this.lastActionByKey.set(debounceKey, receivedAtMs);

    // Clear latched gaze focus after action fires so accidental double-pinches require fresh dwell
    if (activeFocus?.cardId === ev.cardId) {
      this.gazeFocusByDevice.delete(cleanDeviceId);
    }

    const latencyMs = computeLatency();
    const within300MsSla = latencyMs < AMBIENT_GESTURE_SLA_MS;
    this.totalAccepted += 1;
    this.recordAcceptedLatency(latencyMs);

    const snoozeUntilMs =
      resolvedAction === "snooze"
        ? receivedAtMs + (ev.snoozeMs ?? DEFAULT_AMBIENT_SNOOZE_MS)
        : undefined;

    this.recordRecent({
      atMs: receivedAtMs,
      modality: ev.modality,
      modalityFamily,
      resolvedAction,
      ok: true,
      code: "AMBIENT_GESTURE_ACCEPTED",
      cardId: ev.cardId,
      sequence: ev.sequence,
      latencyMs,
      within300MsSla,
    });

    return {
      ok: true,
      status: 200,
      code: "AMBIENT_GESTURE_ACCEPTED",
      modality: ev.modality,
      modalityFamily,
      resolvedAction,
      cardId: ev.cardId,
      sequence: ev.sequence,
      latencyMs,
      within300MsSla,
      ...(snoozeUntilMs !== undefined ? { snoozeUntilMs } : {}),
      reason: `Silent ${ev.modality} -> ${resolvedAction} resolved in ${latencyMs.toFixed(1)} ms.`,
    };
  }

  snapshot(options: { redactSensitive?: boolean } = {}): XrAmbientGestureBusSnapshot {
    const p95 = computeP95(this.latencySamplesMs);
    const redact = options.redactSensitive === true;
    return {
      enabled: this.enabled,
      minDwellMs: this.minDwellMs,
      minConfidence: this.minConfidence,
      slaMs: AMBIENT_GESTURE_SLA_MS,
      supportedModalities: AMBIENT_GESTURE_MODALITIES,
      activeOpenXrModalities: OPENXR_ACTIVE_GESTURE_MODALITIES,
      reservedSemgModalities: WRIST_SEMG_RESERVED_MODALITIES,
      allowedCardActions: AMBIENT_CARD_ACTIONS,
      totalReceived: this.totalReceived,
      totalAccepted: this.totalAccepted,
      totalRejected: this.totalRejected,
      pcOnlyBlockedCount: this.pcOnlyBlockedCount,
      replayBlockedCount: this.replayBlockedCount,
      lowConfidenceBlockedCount: this.lowConfidenceBlockedCount,
      lowDwellBlockedCount: this.lowDwellBlockedCount,
      debouncedCount: this.debouncedCount,
      lastLatencyMs: this.lastLatencyMs,
      p95LatencyMs: p95,
      within300MsSla: p95 === null ? true : p95 < AMBIENT_GESTURE_SLA_MS,
      recentEvents: redact ? [] : this.recentEvents.map((e) => ({ ...e })),
    };
  }
}
