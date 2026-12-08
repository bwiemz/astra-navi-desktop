import { randomBytes } from "node:crypto";
import { scrubSecretsForSync } from "./peerSync.ts";
import { hidePrivateKeyBlocks, withoutSecrets, zeroBuffer } from "./secrets.ts";
import { scrubCredentialTokens } from "./supportBundle.ts";

/**
 * Opt-In RAM-Only 90s TTL Universal Clipboard Bridge (`C-3`).
 *
 * Security & privacy invariants:
 * - Strictly **default OFF** (`enabled: false`).
 * - **100% RAM-only**: zero `node:fs` imports, zero disk writes, zero files in `dataDir`.
 * - Hard **90 s TTL** (`MAX_TTL_MS = 90_000`) with `.unref()` expiry timer that auto-zeroizes
 *   the internal `Buffer` via `.fill(0)` on expiry, consume, overwrite, disable, clear, or stop.
 * - Strict **16 KiB UTF-8 cap** (hard upper ceiling `64 KiB`); **text-only** (rejects binary
 *   buffers, control-byte payloads, images, and `data:*;base64,` URIs).
 * - **Dual-side scrubbing & private-app block**: sender blocks password managers, keychains,
 *   vaults, and private/incognito windows, and scrubs secrets; receiver re-scrubs on arrival.
 * - **ZERO auto-overwrite / ZERO auto-paste**: remote clips sit in a pending slot until the user
 *   explicitly calls `pullPendingClip(clipId)` (one-shot consume).
 * - `formatRemoteClipForBrain(text)` ALWAYS tags remote clipboard text with
 *   `{ readOutsideText: true, taintFlags: ["remote_clipboard"] }`.
 */

/** Hard maximum TTL in milliseconds (90 seconds). */
export const MAX_TTL_MS = 90_000;
/** Default UTF-8 byte cap per clip (16 KiB). */
export const DEFAULT_CLIP_MAX_BYTES = 16 * 1024;
/** Hard upper ceiling for UTF-8 clip size even if configured higher (64 KiB). */
export const HARD_CLIP_MAX_BYTES = 64 * 1024;
const MIN_TTL_MS = 1_000;
const PREVIEW_MAX_CHARS = 80;

const PRIVATE_CLIPBOARD_CONTEXT_PATTERNS: ReadonlyArray<{ name: string; re: RegExp }> = [
  { name: "1password", re: /\b1password\b/i },
  { name: "bitwarden", re: /\bbitwarden\b/i },
  { name: "keepass", re: /\bkeepass(?:xc|x|2)?\b/i },
  { name: "lastpass", re: /\blastpass\b/i },
  { name: "dashlane", re: /\bdashlane\b/i },
  { name: "enpass", re: /\benpass\b/i },
  { name: "protonpass", re: /\bproton\s*pass\b/i },
  { name: "nordpass", re: /\bnordpass\b/i },
  { name: "roboform", re: /\broboform\b/i },
  { name: "keychain", re: /\b(?:keychain|gnome-keyring|kwallet|seahorse|credential\s+manager)\b/i },
  { name: "vault", re: /\b(?:vault|aws-vault|passbolt|gopass)\b/i },
  { name: "incognito", re: /\bincognito\b/i },
  { name: "inprivate", re: /\bin-?private\b/i },
  { name: "private_browsing", re: /\bprivate\s+(?:browsing|window|tab|mode)\b/i },
  { name: "tor_browser", re: /\btor\s+browser\b/i },
  { name: "authenticator", re: /\b(?:authy|authenticator|yubico)\b/i },
  { name: "crypto_wallet", re: /\b(?:metamask|ledger\s+live|trezor|exodus|electrum)\b/i },
];

/** Rejects NUL bytes and non-whitespace ASCII control bytes (binary blobs masquerading as text). */
// eslint-disable-next-line no-control-regex
const BINARY_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
/** Rejects embedded data URIs (images, audio, video, binary base64 payloads). */
const DATA_URI_RE = /\bdata:(?:image|audio|video|application\/octet-stream|[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,)/i;
const PLAIN_TEXT_MIME_RE = /^text\/plain(?:\s*;\s*charset=(?:utf-?8|us-ascii))?$/i;

export interface PrivateClipboardContextResult {
  blocked: boolean;
  matchedRule?: string;
}

/** Checks whether `activeAppName` or `activeWindowTitle` belongs to a password manager, vault, or private window. */
export function isPrivateClipboardContext(
  activeAppName?: string | null,
  activeWindowTitle?: string | null,
): PrivateClipboardContextResult {
  const combined = `${activeAppName ?? ""}\n${activeWindowTitle ?? ""}`.trim();
  if (!combined) return { blocked: false };
  for (const rule of PRIVATE_CLIPBOARD_CONTEXT_PATTERNS) {
    if (rule.re.test(combined)) {
      return { blocked: true, matchedRule: rule.name };
    }
  }
  return { blocked: false };
}

/** Scrubs secrets, bearer/basic tokens, API keys, and PEM private key blocks from clipboard text. */
export function scrubClipboardText(raw: string): string {
  const step1 = hidePrivateKeyBlocks(raw, "[redacted-key]");
  const step2 = withoutSecrets(step1);
  const step3 = scrubSecretsForSync(step2);
  return scrubCredentialTokens(step3);
}

export interface BrainTaintedRemoteClip {
  text: string;
  readOutsideText: true;
  taintFlags: readonly ["remote_clipboard"];
}

/**
 * Wraps remote clipboard text before it may ever reach the Brain, ALWAYS marking it as
 * untrusted outside text (`readOutsideText: true`, `taintFlags: ["remote_clipboard"]`).
 */
export function formatRemoteClipForBrain(text: string): BrainTaintedRemoteClip {
  return {
    text: scrubClipboardText(typeof text === "string" ? text : ""),
    readOutsideText: true,
    taintFlags: ["remote_clipboard"],
  };
}

export type ClipboardRejectCode =
  | "disabled"
  | "private-app-blocked"
  | "non-text-rejected"
  | "binary-rejected"
  | "data-uri-rejected"
  | "empty-clip"
  | "size-limit-exceeded"
  | "not-found-or-expired";

export interface CaptureOutboundClipInput {
  text: unknown;
  activeAppName?: string | null;
  activeWindowTitle?: string | null;
  mimeType?: string | null;
  ttlMs?: number;
}

export interface OutboundUniversalClip {
  clipId: string;
  sourceNodeId: string;
  text: string;
  byteLength: number;
  scrubbed: boolean;
  createdAtMs: number;
  expiresAtMs: number;
  ttlMs: number;
}

export type CaptureOutboundClipResult =
  | { ok: true; clip: OutboundUniversalClip }
  | { ok: false; code: ClipboardRejectCode; reason: string };

export interface ReceiveRemoteClipInput {
  clipId?: string;
  sourceNodeId: string;
  text: unknown;
  mimeType?: string | null;
  createdAtMs?: number;
  ttlMs?: number;
}

export interface PendingClipPreview {
  clipId: string;
  sourceNodeId: string;
  preview: string;
  byteLength: number;
  scrubbed: boolean;
  createdAtMs: number;
  expiresAtMs: number;
  expiresInMs: number;
}

export type ReceiveRemoteClipResult =
  | { ok: true; pending: PendingClipPreview }
  | { ok: false; code: ClipboardRejectCode; reason: string };

export type PullPendingClipResult =
  | {
      ok: true;
      clipId: string;
      sourceNodeId: string;
      text: string;
      byteLength: number;
      brainPayload: BrainTaintedRemoteClip;
    }
  | { ok: false; code: ClipboardRejectCode; reason: string };

export interface UniversalClipboardStatus {
  enabled: boolean;
  ramOnly: true;
  maxBytes: number;
  maxTtlMs: number;
  hasPendingClip: boolean;
  pending: PendingClipPreview | null;
}

export interface UniversalClipboardBridgeOptions {
  /** Local node ID stamped on outbound clips. */
  nodeId?: string;
  /** Opt-in flag; strictly defaults to `false` (OFF). */
  enabled?: boolean;
  /** Per-clip UTF-8 byte cap (default 16 KiB, hard upper ceiling 64 KiB). */
  maxBytes?: number;
  /** Default TTL in ms (clamped `<= MAX_TTL_MS = 90_000`). */
  defaultTtlMs?: number;
  /** Injectable wall clock for deterministic expiry tests. */
  now?: () => number;
  /** Optional observer invoked immediately after an internal `Buffer` is zeroized via `.fill(0)`. */
  onBufferZeroized?: (zeroedBuffer: Uint8Array) => void;
}

interface PendingClipSlot {
  clipId: string;
  sourceNodeId: string;
  payloadBuf: Buffer;
  preview: string;
  byteLength: number;
  scrubbed: boolean;
  createdAtMs: number;
  expiresAtMs: number;
  timer: ReturnType<typeof setTimeout> | null;
}

function clampMaxBytes(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_CLIP_MAX_BYTES;
  return Math.max(64, Math.min(HARD_CLIP_MAX_BYTES, Math.trunc(raw)));
}

function clampTtlMs(raw: number | undefined, fallback: number): number {
  const candidate = raw === undefined ? fallback : Math.trunc(raw);
  if (!Number.isFinite(candidate)) return fallback;
  return Math.max(MIN_TTL_MS, Math.min(MAX_TTL_MS, candidate));
}

function buildRedactedPreview(scrubbedText: string): string {
  const singleLine = scrubbedText.replace(/\s+/g, " ").trim();
  if (singleLine.length <= PREVIEW_MAX_CHARS) return singleLine;
  return `${singleLine.slice(0, PREVIEW_MAX_CHARS - 1)}…`;
}

export class UniversalClipboardBridge {
  readonly nodeId: string;
  readonly maxBytes: number;
  private readonly defaultTtlMs: number;
  private readonly now: () => number;
  private readonly onBufferZeroized?: (zeroedBuffer: Uint8Array) => void;
  private enabled: boolean;
  private pendingSlot: PendingClipSlot | null = null;

  constructor(options: UniversalClipboardBridgeOptions = {}) {
    this.nodeId = options.nodeId?.trim() || "local-pc";
    this.enabled = options.enabled === true;
    this.maxBytes = clampMaxBytes(options.maxBytes);
    this.defaultTtlMs = clampTtlMs(options.defaultTtlMs, MAX_TTL_MS);
    this.now = options.now ?? (() => Date.now());
    this.onBufferZeroized = options.onBufferZeroized;
  }

  /** True only when the user explicitly opted in to Universal Clipboard. */
  isEnabled(): boolean {
    return this.enabled;
  }

  /** Enables or disables Universal Clipboard; disabling immediately zeroizes any pending RAM buffer. */
  setEnabled(enabled: boolean): UniversalClipboardStatus {
    this.enabled = enabled === true;
    if (!this.enabled) {
      this.clearPendingClip();
    }
    return this.status();
  }

  /** Validates text-only, binary/image/data-URI rejection, and UTF-8 size cap before scrubbing. */
  private validateRawClip(
    text: unknown,
    mimeType?: string | null,
  ): { ok: true; text: string } | { ok: false; code: ClipboardRejectCode; reason: string } {
    if (mimeType !== undefined && mimeType !== null && mimeType.trim() !== "") {
      if (!PLAIN_TEXT_MIME_RE.test(mimeType.trim())) {
        return {
          ok: false,
          code: "non-text-rejected",
          reason: `Universal Clipboard only accepts text/plain (rejected "${mimeType.trim()}").`,
        };
      }
    }
    if (typeof text !== "string") {
      return {
        ok: false,
        code: "non-text-rejected",
        reason: "Universal Clipboard strictly accepts UTF-8 text only (binary/images rejected).",
      };
    }
    if (BINARY_CONTROL_RE.test(text)) {
      return {
        ok: false,
        code: "binary-rejected",
        reason: "Universal Clipboard rejected binary/control-byte payload.",
      };
    }
    if (DATA_URI_RE.test(text)) {
      return {
        ok: false,
        code: "data-uri-rejected",
        reason: "Universal Clipboard rejected embedded image/binary data URI.",
      };
    }
    const rawBytes = Buffer.byteLength(text, "utf8");
    if (rawBytes === 0 || text.trim().length === 0) {
      return { ok: false, code: "empty-clip", reason: "Clipboard text is empty." };
    }
    if (rawBytes > this.maxBytes) {
      return {
        ok: false,
        code: "size-limit-exceeded",
        reason: `Clipboard payload (${rawBytes} bytes) exceeds ${this.maxBytes}-byte UTF-8 cap.`,
      };
    }
    return { ok: true, text };
  }

  private expireIfDue(): void {
    const slot = this.pendingSlot;
    if (!slot) return;
    if (this.now() >= slot.expiresAtMs) {
      this.clearPendingClip();
    }
  }

  /** Immediately wipes & zeroizes (`Buffer.fill(0)`) any pending RAM clip and cancels its expiry timer. */
  clearPendingClip(): boolean {
    const slot = this.pendingSlot;
    if (!slot) return false;
    this.pendingSlot = null;
    if (slot.timer) {
      clearTimeout(slot.timer);
      slot.timer = null;
    }
    zeroBuffer(slot.payloadBuf);
    this.onBufferZeroized?.(slot.payloadBuf);
    return true;
  }

  /** Stops the bridge and zeroizes all RAM clip material. */
  stop(): void {
    this.clearPendingClip();
  }

  /**
   * Sender-side capture: rejects when disabled, when `activeAppName` or `activeWindowTitle` matches
   * a password manager / vault / private browsing context, or when non-text/oversized; scrubs
   * secrets before returning a bounded-TTL outbound clip.
   */
  captureOutboundClip(input: CaptureOutboundClipInput): CaptureOutboundClipResult {
    if (!this.enabled) {
      return {
        ok: false,
        code: "disabled",
        reason: "Universal Clipboard is disabled (opt-in only).",
      };
    }
    const priv = isPrivateClipboardContext(input.activeAppName, input.activeWindowTitle);
    if (priv.blocked) {
      return {
        ok: false,
        code: "private-app-blocked",
        reason: `Universal Clipboard skipped clip from private/sensitive context (${priv.matchedRule ?? "private"}).`,
      };
    }
    const checked = this.validateRawClip(input.text, input.mimeType);
    if (!checked.ok) return checked;

    const scrubbedText = scrubClipboardText(checked.text);
    const byteLength = Buffer.byteLength(scrubbedText, "utf8");
    if (byteLength === 0 || scrubbedText.trim().length === 0) {
      return { ok: false, code: "empty-clip", reason: "Clipboard text is empty after scrubbing." };
    }
    if (byteLength > this.maxBytes) {
      return {
        ok: false,
        code: "size-limit-exceeded",
        reason: `Scrubbed clipboard payload (${byteLength} bytes) exceeds ${this.maxBytes}-byte cap.`,
      };
    }

    const nowMs = this.now();
    const ttlMs = clampTtlMs(input.ttlMs, this.defaultTtlMs);
    return {
      ok: true,
      clip: {
        clipId: `clip_${randomBytes(12).toString("hex")}`,
        sourceNodeId: this.nodeId,
        text: scrubbedText,
        byteLength,
        scrubbed: scrubbedText !== checked.text,
        createdAtMs: nowMs,
        expiresAtMs: nowMs + ttlMs,
        ttlMs,
      },
    };
  }

  /**
   * Receiver-side ingest: re-scrubs secrets on arrival, enforces text-only, UTF-8 size cap,
   * and hard `<= 90 s` TTL, storing the payload strictly in a zeroizable RAM `Buffer`.
   * NEVER overwrites the local OS clipboard or auto-pastes.
   */
  receiveRemoteClip(input: ReceiveRemoteClipInput): ReceiveRemoteClipResult {
    if (!this.enabled) {
      return {
        ok: false,
        code: "disabled",
        reason: "Universal Clipboard is disabled (opt-in only).",
      };
    }
    const checked = this.validateRawClip(input.text, input.mimeType);
    if (!checked.ok) return checked;

    const scrubbedText = scrubClipboardText(checked.text);
    const payloadBuf = Buffer.from(scrubbedText, "utf8");
    if (payloadBuf.byteLength === 0 || scrubbedText.trim().length === 0) {
      zeroBuffer(payloadBuf);
      return { ok: false, code: "empty-clip", reason: "Remote clip is empty after scrubbing." };
    }
    if (payloadBuf.byteLength > this.maxBytes) {
      zeroBuffer(payloadBuf);
      return {
        ok: false,
        code: "size-limit-exceeded",
        reason: `Remote clipboard payload (${payloadBuf.byteLength} bytes) exceeds ${this.maxBytes}-byte cap.`,
      };
    }

    // Wipe any prior pending RAM buffer before replacing the slot.
    this.clearPendingClip();

    const nowMs = this.now();
    const ttlMs = clampTtlMs(input.ttlMs, this.defaultTtlMs);
    const createdAtMs =
      typeof input.createdAtMs === "number" && Number.isFinite(input.createdAtMs)
        ? Math.min(nowMs, Math.trunc(input.createdAtMs))
        : nowMs;
    // Hard ceiling: never live longer than MAX_TTL_MS from arrival (or remaining original TTL).
    const expiresAtMs = Math.min(nowMs + ttlMs, createdAtMs + MAX_TTL_MS);
    const effectiveWaitMs = expiresAtMs - nowMs;
    if (effectiveWaitMs <= 0) {
      zeroBuffer(payloadBuf);
      this.onBufferZeroized?.(payloadBuf);
      return {
        ok: false,
        code: "not-found-or-expired",
        reason: "Remote clip already exceeded its 90s TTL.",
      };
    }

    const clipId = (input.clipId?.trim() || `clip_${randomBytes(12).toString("hex")}`).slice(0, 80);
    const sourceNodeId = input.sourceNodeId.trim().slice(0, 120) || "remote-pc";
    const preview = buildRedactedPreview(scrubbedText);
    const timer = setTimeout(() => {
      if (this.pendingSlot?.clipId === clipId) {
        this.clearPendingClip();
      }
    }, effectiveWaitMs);
    timer.unref();

    this.pendingSlot = {
      clipId,
      sourceNodeId,
      payloadBuf,
      preview,
      byteLength: payloadBuf.byteLength,
      scrubbed: scrubbedText !== checked.text,
      createdAtMs,
      expiresAtMs,
      timer,
    };

    return {
      ok: true,
      pending: {
        clipId,
        sourceNodeId,
        preview,
        byteLength: payloadBuf.byteLength,
        scrubbed: this.pendingSlot.scrubbed,
        createdAtMs,
        expiresAtMs,
        expiresInMs: Math.max(0, expiresAtMs - this.now()),
      },
    };
  }

  /** Returns redacted preview + remaining TTL for any active pending remote clip, or `null`. */
  getPendingClip(): PendingClipPreview | null {
    this.expireIfDue();
    const slot = this.pendingSlot;
    if (!slot) return null;
    return {
      clipId: slot.clipId,
      sourceNodeId: slot.sourceNodeId,
      preview: slot.preview,
      byteLength: slot.byteLength,
      scrubbed: slot.scrubbed,
      createdAtMs: slot.createdAtMs,
      expiresAtMs: slot.expiresAtMs,
      expiresInMs: Math.max(0, slot.expiresAtMs - this.now()),
    };
  }

  /**
   * Explicit user pull: consumes the pending remote clip once, returns its scrubbed text plus
   * Brain-tainted wrapper, and immediately zeroizes the internal RAM `Buffer`.
   */
  pullPendingClip(clipId: string): PullPendingClipResult {
    if (!this.enabled) {
      return {
        ok: false,
        code: "disabled",
        reason: "Universal Clipboard is disabled (opt-in only).",
      };
    }
    this.expireIfDue();
    const slot = this.pendingSlot;
    if (!slot || slot.clipId !== clipId.trim()) {
      return {
        ok: false,
        code: "not-found-or-expired",
        reason: "Pending remote clip was not found or already expired.",
      };
    }
    const text = slot.payloadBuf.toString("utf8");
    const { sourceNodeId, byteLength } = slot;
    const consumedId = slot.clipId;
    this.clearPendingClip();
    return {
      ok: true,
      clipId: consumedId,
      sourceNodeId,
      text,
      byteLength,
      brainPayload: formatRemoteClipForBrain(text),
    };
  }

  /** Current status snapshot (never reveals raw pending clip contents). */
  status(): UniversalClipboardStatus {
    const pending = this.getPendingClip();
    return {
      enabled: this.enabled,
      ramOnly: true,
      maxBytes: this.maxBytes,
      maxTtlMs: MAX_TTL_MS,
      hasPendingClip: pending !== null,
      pending,
    };
  }
}

/** Clean factory helper for wiring `UniversalClipboardBridge` into the daemon runtime. */
export function createUniversalClipboardBridge(
  options?: UniversalClipboardBridgeOptions,
): UniversalClipboardBridge {
  return new UniversalClipboardBridge(options);
}

/** Clean RPC registrar helper so `runtime.ts` can wire Universal Clipboard RPCs in one call. */
export function buildUniversalClipboardRpcHandlers(
  getBridge: () => UniversalClipboardBridge | null,
): Record<string, (params: Record<string, unknown>) => unknown> {
  const requireBridge = (): UniversalClipboardBridge => {
    const bridge = getBridge();
    if (!bridge) throw new Error("UniversalClipboardBridge is not initialized.");
    return bridge;
  };
  return {
    "clipboard.status": () => {
      const bridge = getBridge();
      return (
        bridge?.status() ?? {
          enabled: false,
          ramOnly: true,
          maxBytes: DEFAULT_CLIP_MAX_BYTES,
          maxTtlMs: MAX_TTL_MS,
          hasPendingClip: false,
          pending: null,
        }
      );
    },
    "clipboard.setEnabled": (params) => {
      if (typeof params["enabled"] !== "boolean") {
        throw new Error('clipboard.setEnabled requires boolean "enabled".');
      }
      return requireBridge().setEnabled(params["enabled"]);
    },
    "clipboard.pending": () => {
      return { pending: getBridge()?.getPendingClip() ?? null };
    },
    "clipboard.pull": (params) => {
      const clipId = typeof params["clipId"] === "string" ? params["clipId"].trim() : "";
      if (!clipId) throw new Error('clipboard.pull requires "clipId".');
      return requireBridge().pullPendingClip(clipId);
    },
    "clipboard.clear": () => {
      return { cleared: getBridge()?.clearPendingClip() ?? false };
    },
  };
}
