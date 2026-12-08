import type { AcousticClassification } from "../../../core/acousticEvents.ts";
import type { SemanticContextPulseSnapshot } from "../../../core/contextPulse.ts";
import type { GuidedCoachSession } from "../../../core/guidedCoach.ts";
import type {
  LiveSubtitlesMode,
  LiveSubtitlesStatus,
  WebcamPresenceStatus,
} from "../../../shared/ipc.ts";
import type { SettingsBridge, SettingsView } from "../../../shared/settings.ts";

/**
 * Phase 3 Safety / Companion Control Center panel (`#agency-controls-root`):
 * - `browser.interactiveBrowserActionsEnabled` (`O-1b`): default-OFF toggle + origin allowlist editor
 * - `SemanticContextPulse` (`O-4`): default-OFF aside-only toggle + privacy / taint notice
 * - `GuidedCoach` (`O-3b`): live session status & explicit Hands-Off immediate-stop notice
 * - `A-6` RAM-only WebWorker webcam head-tracking toggles + explicit RAM-only / unverified-pin status
 * - `V-6b` `AcousticEventClassifier` + `LiveSubtitlesController` toggles
 *
 * Strictly uses `document.createElement` + `textContent` (zero raw HTML string sinks).
 */

export const AGENCY_CONTROLS_ROOT_ID = "agency-controls-root";

export interface BrowserAgencyConfigView {
  interactiveBrowserActionsEnabled: boolean;
  allowlist: readonly string[];
  userCdpUrl?: string;
}

export interface BrowserAgencyHookApi {
  getConfig(): Promise<BrowserAgencyConfigView | null>;
  saveConfig(patch: {
    interactiveBrowserActionsEnabled?: boolean;
    allowlist?: readonly string[];
  }): Promise<BrowserAgencyConfigView | null>;
}

export interface ContextPulseHookApi {
  getStatus(): Promise<SemanticContextPulseSnapshot | null>;
  setEnabled(enabled: boolean): Promise<SemanticContextPulseSnapshot | null>;
}

export interface GuidedCoachStatusView {
  active: boolean;
  blockedReason?: "hands-off" | "anti-cheat" | "fullscreen-game" | null;
  session?: GuidedCoachSession | null;
}

export interface GuidedCoachHookApi {
  getStatus(): Promise<GuidedCoachStatusView | null>;
  stop(): Promise<{ stopped: boolean }>;
}

export interface AcousticClassifierStatusView {
  enabled: boolean;
  narrowedOnly: boolean;
  lastEvent?: AcousticClassification | null;
}

export interface AcousticClassifierHookApi {
  getStatus(): Promise<AcousticClassifierStatusView | null>;
  setEnabled(enabled: boolean): Promise<AcousticClassifierStatusView | null>;
}

export interface FaceDetectorPinSummary {
  id: string;
  name: string;
  verifiedUpstreamPin: boolean;
  ramOnly: true;
}

/**
 * Mirrors `OPT_IN_FACE_DETECTOR_PINS` fail-closed state without importing `node:*` modules
 * into the browser bundle.
 */
const DEFAULT_FACE_DETECTOR_PINS: readonly FaceDetectorPinSummary[] = [
  {
    id: "ultraface-rfb-320",
    name: "UltraFace RFB-320 (ONNX)",
    verifiedUpstreamPin: false,
    ramOnly: true,
  },
  {
    id: "blazeface-short-range",
    name: "BlazeFace Short-Range 6-Keypoint (ONNX)",
    verifiedUpstreamPin: false,
    ramOnly: true,
  },
];

/** Optional preload/IPC extension hooks `p3-integrator` may expose on `window.aichanSettings`. */
export interface AgencyControlsBridgeExtensions {
  browserAgency?: BrowserAgencyHookApi;
  contextPulse?: ContextPulseHookApi;
  guidedCoach?: GuidedCoachHookApi;
  acousticClassifier?: AcousticClassifierHookApi;
}

export interface AgencyControlsPanelOptions {
  /** Automatically query optional daemon status hooks on mount (default `false`). */
  autoLoad?: boolean;
  browserAgency?: BrowserAgencyHookApi;
  contextPulse?: ContextPulseHookApi;
  guidedCoach?: GuidedCoachHookApi;
  acousticClassifier?: AcousticClassifierHookApi;
  faceDetectorPins?: readonly FaceDetectorPinSummary[];
  onViewUpdated?: (view: SettingsView) => void;
}

export interface AgencyControlsPanelHandle {
  syncView(view: SettingsView): void;
  refresh(): Promise<void>;
  unmount(): void;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  if (typeof err === "string" && err.trim()) return err.trim();
  return fallback;
}

/**
 * Validates and normalizes an allowlist origin/domain entry for background browser hands.
 * Rejects dangerous schemes (`javascript:`, `data:`, `file:`, `blob:`) and control chars.
 */
export function normalizeBrowserAllowlistEntry(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: "Enter an origin (e.g. https://docs.example.com) or hostname." };
  if (trimmed.length > 300) return { ok: false, error: "Allowlist entry must be 300 characters or fewer." };
  if (/[\s<>'"`]/.test(trimmed)) {
    return { ok: false, error: "Allowlist entries cannot contain spaces or HTML punctuation." };
  }
  if (/^(?:javascript|data|file|vbscript|blob):/i.test(trimmed)) {
    return { ok: false, error: "Refused unsafe URL scheme in browser allowlist." };
  }
  if (trimmed.includes("://")) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        return { ok: false, error: "Only http:// and https:// origins may be allowlisted." };
      }
      if (!parsed.hostname) return { ok: false, error: "Origin must include a hostname." };
      return { ok: true, value: parsed.origin.toLowerCase() };
    } catch {
      return { ok: false, error: "Enter a valid URL origin (e.g. https://github.com)." };
    }
  }
  const host = trimmed.toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/.test(host)) {
    return { ok: false, error: "Enter a valid hostname (e.g. github.com) or https:// origin." };
  }
  return { ok: true, value: host };
}

export function mountAgencyControlsPanel(
  root: HTMLElement,
  bridge: SettingsBridge,
  options: AgencyControlsPanelOptions = {},
): AgencyControlsPanelHandle {
  const ext = bridge as SettingsBridge & AgencyControlsBridgeExtensions;
  const browserApi = options.browserAgency ?? ext.browserAgency;
  const pulseApi = options.contextPulse ?? ext.contextPulse;
  const coachApi = options.guidedCoach ?? ext.guidedCoach;
  const acousticApi = options.acousticClassifier ?? ext.acousticClassifier;
  const facePins = options.faceDetectorPins ?? DEFAULT_FACE_DETECTOR_PINS;

  let encryptionLocked = false;
  let handsOff = false;
  let hearPc = false;
  let browserConfig: BrowserAgencyConfigView = {
    interactiveBrowserActionsEnabled: false,
    allowlist: [],
  };
  let pulseEnabled = false;
  let pulseSnapshot: SemanticContextPulseSnapshot | null = null;
  let coachStatus: GuidedCoachStatusView = {
    active: false,
    blockedReason: null,
    session: null,
  };
  let webcamEnabled = false;
  let hologramModeEnabled = false;
  let webcamStatus: WebcamPresenceStatus | null = null;
  let acousticStatus: AcousticClassifierStatusView = {
    enabled: false,
    narrowedOnly: true,
    lastEvent: null,
  };
  let subtitlesEnabled = false;
  let subtitlesMode: LiveSubtitlesMode = "ja-en";
  let subtitlesStatus: LiveSubtitlesStatus | null = null;

  const container = el("div", "p3-panel");
  container.dataset["panel"] = "agency-controls";

  // ===================== 1. Interactive Browser Actions (O-1b) =====================
  const browserCard = el("div", "p3-card");
  const browserHead = el("div", "p3-card-head");
  browserHead.append(el("h3", "p3-title", "Background Browser Interactive Actions (O-1b)"));
  const browserBadge = el("span", "p3-badge p3-badge-ok", "Read-Only Default (OFF)");
  browserHead.append(browserBadge);

  const browserNote = el(
    "p",
    "p3-note",
    "Interactive browser clicks, typing, and navigation are strictly OFF by default. Banking, auth, and password origins stay hard-blocked even when opted in.",
  );

  const browserToggleLabel = el("label", "p3-switch");
  const browserToggle = el("input");
  browserToggle.type = "checkbox";
  browserToggle.id = "cc-p3-browser-interactive";
  browserToggle.checked = false;
  browserToggleLabel.append(
    browserToggle,
    el("span", undefined, "Allow interactive browser actions on allowlisted origins (default OFF)"),
  );

  const allowlistForm = el("form", "p3-filter-bar");
  allowlistForm.autocomplete = "off";
  const allowlistInput = el("input", "p3-input");
  allowlistInput.type = "text";
  allowlistInput.id = "cc-p3-browser-allowlist-input";
  allowlistInput.maxLength = 300;
  allowlistInput.placeholder = "https://docs.example.com or example.com";
  allowlistInput.setAttribute("aria-label", "Add browser allowlist origin");
  const allowlistAddBtn = el("button", "quiet", "Add origin");
  allowlistAddBtn.type = "submit";
  allowlistAddBtn.id = "cc-p3-browser-allowlist-add";
  const refreshAgencyBtn = el("button", "quiet", "Refresh Agency Status");
  refreshAgencyBtn.type = "button";
  refreshAgencyBtn.id = "cc-p3-agency-refresh";
  allowlistForm.append(allowlistInput, allowlistAddBtn, refreshAgencyBtn);

  const allowlistChips = el("div", "p3-chips");
  const browserStatusLine = el("p", "p3-status");
  browserStatusLine.setAttribute("role", "status");
  browserStatusLine.setAttribute("aria-live", "polite");

  browserCard.append(
    browserHead,
    browserNote,
    browserToggleLabel,
    allowlistForm,
    allowlistChips,
    browserStatusLine,
  );

  // ===================== 2. Semantic Context Pulse (O-4) =====================
  const pulseCard = el("div", "p3-card");
  const pulseHead = el("div", "p3-card-head");
  pulseHead.append(el("h3", "p3-title", "Semantic Context Pulse (O-4 — Aside-Only)"));
  const pulseBadge = el("span", "p3-badge", "Off · Zero idle GPU");
  pulseHead.append(pulseBadge);

  const pulsePrivacyNotice = el(
    "p",
    "p3-banner",
    "Privacy & Prompt-Safety Notice: Injects nonce-framed untrusted context strictly into per-turn user asides — NEVER mutates the KV-cached system prompt. Automatically latches T-1 scoped taint + sessionReadLocalOnly (blocking cloud egress) and applies ExclusionPolicy + private/banking redaction before caching.",
  );

  const pulseToggleLabel = el("label", "p3-switch");
  const pulseToggle = el("input");
  pulseToggle.type = "checkbox";
  pulseToggle.id = "cc-p3-context-pulse-enabled";
  pulseToggle.checked = false;
  pulseToggleLabel.append(
    pulseToggle,
    el("span", undefined, "Enable passive event-driven Semantic Context Pulse (default OFF)"),
  );

  const pulseStatusLine = el("p", "p3-status");
  pulseStatusLine.setAttribute("role", "status");
  pulseStatusLine.setAttribute("aria-live", "polite");

  pulseCard.append(pulseHead, pulsePrivacyNotice, pulseToggleLabel, pulseStatusLine);

  // ===================== 3. Guided Coach & Hands-Off Notice (O-3b) =====================
  const coachCard = el("div", "p3-card");
  const coachHead = el("div", "p3-card-head");
  coachHead.append(el("h3", "p3-title", "Guided Coach Overlay & Hands-Off Guard (O-3b)"));
  const coachBadge = el("span", "p3-badge p3-badge-ok", "Standby (Read-Only)");
  coachHead.append(coachBadge);

  const handsOffBanner = el(
    "p",
    "p3-banner p3-banner-danger",
    "Hands-Off kill switch is ACTIVE: Guided Coach is immediately stopped and blocked. Turn off Hands-Off to resume read-only step highlights.",
  );
  handsOffBanner.hidden = true;

  const coachNote = el(
    "p",
    "p3-note",
    "Guided Coach is strictly read-only (never clicks or mutates targets) and automatically refuses or tears down on Hands-Off, fullscreen games, or Anti-Cheat protected titles.",
  );

  const coachActions = el("div", "p3-actions");
  const coachStopBtn = el("button", "danger", "Stop Guided Coach");
  coachStopBtn.type = "button";
  coachStopBtn.id = "cc-p3-coach-stop";
  const coachHandsOffBtn = el("button", "quiet", "Enable Hands-Off Kill Switch");
  coachHandsOffBtn.type = "button";
  coachHandsOffBtn.id = "cc-p3-coach-handsoff-toggle";
  coachActions.append(coachStopBtn, coachHandsOffBtn);

  const coachStatusLine = el("p", "p3-status");
  coachStatusLine.setAttribute("role", "status");
  coachStatusLine.setAttribute("aria-live", "polite");

  coachCard.append(coachHead, handsOffBanner, coachNote, coachActions, coachStatusLine);

  // ===================== 4. A-6 RAM-Only WebWorker Webcam Head-Tracking =====================
  const webcamCard = el("div", "p3-card");
  const webcamHead = el("div", "p3-card-head");
  webcamHead.append(el("h3", "p3-title", "RAM-Only WebWorker Head Tracking (A-6)"));
  const webcamPinBadge = el("span", "p3-badge p3-badge-warn", "RAM-only · ONNX Pins Unverified");
  webcamHead.append(webcamPinBadge);

  const webcamRamBanner = el("p", "p3-banner p3-banner-warn");

  const webcamToggleLabel = el("label", "p3-switch");
  const webcamToggle = el("input");
  webcamToggle.type = "checkbox";
  webcamToggle.id = "cc-p3-webcam-head-tracking";
  webcamToggle.checked = false;
  webcamToggleLabel.append(
    webcamToggle,
    el("span", undefined, "Enable RAM-only WebWorker webcam presence & head-parallax tracking (default OFF)"),
  );

  const hologramModeLabel = el("label", "p3-switch");
  const hologramModeToggle = el("input");
  hologramModeToggle.type = "checkbox";
  hologramModeToggle.id = "cc-p3-hologram-offaxis";
  hologramModeToggle.checked = false;
  hologramModeLabel.append(
    hologramModeToggle,
    el("span", undefined, "Enable off-axis Hologram 3D parallax camera (RAM-only, default OFF)"),
  );

  const webcamStatusLine = el("p", "p3-status");
  webcamStatusLine.setAttribute("role", "status");
  webcamStatusLine.setAttribute("aria-live", "polite");

  webcamCard.append(
    webcamHead,
    webcamRamBanner,
    webcamToggleLabel,
    hologramModeLabel,
    webcamStatusLine,
  );

  // ===================== 5. V-6b Acoustic Events & Live Subtitles =====================
  const audioEventsCard = el("div", "p3-card");
  const audioEventsHead = el("div", "p3-card-head");
  audioEventsHead.append(
    el("h3", "p3-title", "Acoustic Event Classifier & Live Subtitles (V-6b)"),
  );
  const audioEventsBadge = el("span", "p3-badge", "RAM-only · Off");
  audioEventsHead.append(audioEventsBadge);

  const audioEventsNote = el(
    "p",
    "p3-note",
    "Acoustic alerts are strictly narrowed to high-precision match_found and alarm cues fused with OsContextEventBus (suppresses YouTube/podcasts/music; OS mic call-hushing takes precedence). Live Subtitles run RAM-only click-through captions with zero saved transcripts.",
  );

  const acousticToggleLabel = el("label", "p3-switch");
  const acousticToggle = el("input");
  acousticToggle.type = "checkbox";
  acousticToggle.id = "cc-p3-acoustic-classifier";
  acousticToggle.checked = false;
  acousticToggleLabel.append(
    acousticToggle,
    el("span", undefined, "Enable narrowed V-6b AcousticEventClassifier (match_found / alarm only)"),
  );

  const subtitlesRow = el("div", "p3-field-grid");
  const subtitlesToggleLabel = el("label", "p3-switch");
  const subtitlesToggle = el("input");
  subtitlesToggle.type = "checkbox";
  subtitlesToggle.id = "cc-p3-live-subtitles-enabled";
  subtitlesToggle.checked = false;
  subtitlesToggleLabel.append(
    subtitlesToggle,
    el("span", undefined, "Enable RAM-only Live Subtitles overlay (default OFF)"),
  );

  const subtitlesModeLabel = el("label", "p3-label");
  subtitlesModeLabel.append(el("span", undefined, "Live Subtitles mode"));
  const subtitlesModeSelect = el("select", "p3-select");
  subtitlesModeSelect.id = "cc-p3-live-subtitles-mode";
  const subtitleModeOptions: readonly [LiveSubtitlesMode, string][] = [
    ["ja-en", "Japanese -> English (anime/streams)"],
    ["auto-en", "Auto-detect -> English"],
    ["transcribe", "Same-language transcribe"],
    ["calls", "Calls / Meetings"],
  ];
  for (const [value, label] of subtitleModeOptions) {
    const opt = el("option", undefined, label);
    opt.value = value;
    subtitlesModeSelect.append(opt);
  }
  subtitlesModeLabel.append(subtitlesModeSelect);

  subtitlesRow.append(subtitlesToggleLabel, subtitlesModeLabel);

  const audioEventsStatusLine = el("p", "p3-status");
  audioEventsStatusLine.setAttribute("role", "status");
  audioEventsStatusLine.setAttribute("aria-live", "polite");

  audioEventsCard.append(
    audioEventsHead,
    audioEventsNote,
    acousticToggleLabel,
    subtitlesRow,
    audioEventsStatusLine,
  );

  container.append(browserCard, pulseCard, coachCard, webcamCard, audioEventsCard);
  root.replaceChildren(container);

  const renderBrowser = (): void => {
    browserToggle.checked = browserConfig.interactiveBrowserActionsEnabled;
    browserToggle.disabled = encryptionLocked || handsOff;
    allowlistInput.disabled = encryptionLocked || handsOff;
    allowlistAddBtn.disabled = encryptionLocked || handsOff;

    if (handsOff) {
      browserBadge.className = "p3-badge p3-badge-danger";
      browserBadge.textContent = "Blocked (Hands-Off)";
    } else if (browserConfig.interactiveBrowserActionsEnabled) {
      browserBadge.className = "p3-badge p3-badge-warn";
      browserBadge.textContent = `Interactive Opt-In · ${browserConfig.allowlist.length} origin(s)`;
    } else {
      browserBadge.className = "p3-badge p3-badge-ok";
      browserBadge.textContent = "Read-Only Default (OFF)";
    }

    allowlistChips.replaceChildren();
    if (browserConfig.allowlist.length === 0) {
      allowlistChips.append(
        el("span", "p3-note", "No allowlisted origins yet (interactive browser writes remain restricted)."),
      );
    } else {
      for (const origin of browserConfig.allowlist) {
        const chip = el("span", "p3-chip");
        chip.append(el("span", undefined, origin));
        const removeBtn = el("button", "quiet p3-chip-remove", "Remove");
        removeBtn.type = "button";
        removeBtn.disabled = encryptionLocked || handsOff;
        removeBtn.setAttribute("aria-label", `Remove ${origin} from browser allowlist`);
        removeBtn.addEventListener("click", () => {
          void updateBrowserConfig({
            allowlist: browserConfig.allowlist.filter((entry) => entry !== origin),
          });
        });
        chip.append(removeBtn);
        allowlistChips.append(chip);
      }
    }
  };

  const renderPulse = (): void => {
    pulseToggle.checked = pulseEnabled;
    pulseToggle.disabled = encryptionLocked;

    if (!pulseEnabled) {
      pulseBadge.className = "p3-badge";
      pulseBadge.textContent = "Off · Zero idle GPU";
    } else if (pulseSnapshot?.privacyRedacted) {
      pulseBadge.className = "p3-badge p3-badge-warn";
      pulseBadge.textContent = "Active · Privacy Redacted";
    } else {
      pulseBadge.className = "p3-badge p3-badge-info";
      pulseBadge.textContent = "Active · Aside-Only · Local-Only";
    }

    if (!pulseStatusLine.textContent) {
      pulseStatusLine.textContent = pulseEnabled
        ? `Sources: ${pulseSnapshot?.sources.join(", ") || "event-driven standby"} (never modifies system prompt).`
        : "Semantic Context Pulse is off (zero idle GPU cost, zero polling timers).";
    }
  };

  const renderCoach = (): void => {
    const blockedByHandsOff = handsOff || coachStatus.blockedReason === "hands-off";
    handsOffBanner.hidden = !blockedByHandsOff;
    coachHandsOffBtn.textContent = handsOff
      ? "Turn Off Hands-Off Kill Switch"
      : "Enable Hands-Off Kill Switch";
    coachHandsOffBtn.disabled = encryptionLocked;
    coachStopBtn.disabled = !coachStatus.active && !coachApi;

    if (blockedByHandsOff) {
      coachBadge.className = "p3-badge p3-badge-danger";
      coachBadge.textContent = "Stopped · Hands-Off Active";
      coachStatusLine.className = "p3-status p3-status-error";
      coachStatusLine.textContent =
        "Guided Coach stopped and blocked because Hands-Off mode is active.";
    } else if (coachStatus.blockedReason === "anti-cheat" || coachStatus.blockedReason === "fullscreen-game") {
      coachBadge.className = "p3-badge p3-badge-warn";
      coachBadge.textContent = `Paused · ${coachStatus.blockedReason}`;
      coachStatusLine.className = "p3-status p3-status-warn";
      coachStatusLine.textContent = `Guided Coach paused (${coachStatus.blockedReason} boundary enforced).`;
    } else if (coachStatus.active && coachStatus.session) {
      const stepNum = coachStatus.session.stepIndex + 1;
      coachBadge.className = "p3-badge p3-badge-info";
      coachBadge.textContent = `Active · Step ${stepNum}/${coachStatus.session.totalSteps}`;
      coachStatusLine.className = "p3-status p3-status-ok";
      coachStatusLine.textContent = `Coaching "${coachStatus.session.task}" (read-only highlights only).`;
    } else {
      coachBadge.className = "p3-badge p3-badge-ok";
      coachBadge.textContent = "Standby (Read-Only)";
      if (!coachStatusLine.textContent) {
        coachStatusLine.className = "p3-status";
        coachStatusLine.textContent = "No active Guided Coach session.";
      }
    }
  };

  const renderWebcam = (): void => {
    webcamToggle.checked = webcamEnabled;
    hologramModeToggle.checked = hologramModeEnabled;
    webcamToggle.disabled = encryptionLocked;
    hologramModeToggle.disabled = encryptionLocked;

    const unverifiedCount = facePins.filter((pin) => !pin.verifiedUpstreamPin).length;
    if (unverifiedCount > 0) {
      webcamPinBadge.className = "p3-badge p3-badge-warn";
      webcamPinBadge.textContent = `RAM-only · ${unverifiedCount}/${facePins.length} ONNX Pins Unverified`;
      webcamRamBanner.className = "p3-banner p3-banner-warn";
      webcamRamBanner.textContent = `RAM-only WebWorker invariant: zero frames written to disk or uploaded; releases camera on Hands-Off, screen lock, or Game Mode. Optional ONNX face detectors (${facePins.map((p) => p.id).join(", ")}) currently have verifiedUpstreamPin=false — remote downloads fail closed; built-in 32x24 luma tracker is used unless you supply a verified local ONNX file.`;
    } else {
      webcamPinBadge.className = "p3-badge p3-badge-ok";
      webcamPinBadge.textContent = "RAM-only · Pins Verified";
      webcamRamBanner.className = "p3-banner";
      webcamRamBanner.textContent =
        "RAM-only WebWorker head tracking: zero frames written to disk or uploaded.";
    }

    const detail =
      webcamStatus?.detail ??
      (webcamEnabled || hologramModeEnabled
        ? "Enabled (RAM-only WebWorker active in companion window)."
        : "Off (RAM-only — zero frames written to disk or uploaded).");
    webcamStatusLine.textContent = `Camera status: ${detail}`;
  };

  const renderAudioEvents = (): void => {
    acousticToggle.checked = acousticStatus.enabled;
    acousticToggle.disabled = encryptionLocked;
    subtitlesToggle.checked = subtitlesEnabled;
    subtitlesToggle.disabled = encryptionLocked;
    subtitlesModeSelect.value = subtitlesMode;
    subtitlesModeSelect.disabled = encryptionLocked;

    if (acousticStatus.enabled || subtitlesEnabled) {
      audioEventsBadge.className = "p3-badge p3-badge-info";
      audioEventsBadge.textContent = [
        acousticStatus.enabled ? "Acoustic V-6b On" : "Acoustic Off",
        subtitlesEnabled ? `Subtitles On (${subtitlesMode})` : "Subtitles Off",
      ].join(" · ");
    } else {
      audioEventsBadge.className = "p3-badge";
      audioEventsBadge.textContent = "RAM-only · Off";
    }

    const parts: string[] = [];
    if (acousticStatus.enabled) {
      parts.push(
        hearPc
          ? "AcousticEventClassifier: armed for match_found/alarm (fused with OS context)."
          : "AcousticEventClassifier: opted-in (enable Hear PC audio for system-audio cues).",
      );
    } else {
      parts.push("AcousticEventClassifier: off.");
    }
    if (subtitlesStatus?.detail) {
      parts.push(`Subtitles: ${subtitlesStatus.detail}`);
    } else {
      parts.push(
        subtitlesEnabled
          ? `Live Subtitles: on (${subtitlesMode}, RAM-only).`
          : "Live Subtitles: off (RAM-only).",
      );
    }
    audioEventsStatusLine.textContent = parts.join(" ");
  };

  const renderAll = (): void => {
    renderBrowser();
    renderPulse();
    renderCoach();
    renderWebcam();
    renderAudioEvents();
  };

  const updateBrowserConfig = async (patch: {
    interactiveBrowserActionsEnabled?: boolean;
    allowlist?: readonly string[];
  }): Promise<void> => {
    if (encryptionLocked) {
      browserStatusLine.className = "p3-status p3-status-error";
      browserStatusLine.textContent = "Cannot change browser actions while data vault is locked.";
      renderBrowser();
      return;
    }
    if (handsOff) {
      browserStatusLine.className = "p3-status p3-status-error";
      browserStatusLine.textContent = "Cannot enable interactive browser actions while Hands-Off is active.";
      renderBrowser();
      return;
    }
    const nextConfig: BrowserAgencyConfigView = {
      ...browserConfig,
      interactiveBrowserActionsEnabled:
        patch.interactiveBrowserActionsEnabled ?? browserConfig.interactiveBrowserActionsEnabled,
      allowlist: patch.allowlist ? [...patch.allowlist] : [...browserConfig.allowlist],
    };
    if (!browserApi) {
      browserConfig = nextConfig;
      browserStatusLine.className = "p3-status p3-status-warn";
      browserStatusLine.textContent =
        "Staged browser agency config locally (wire browserAgency bridge hook to persist into sealed config.browser).";
      renderBrowser();
      return;
    }
    try {
      const saved = await browserApi.saveConfig({
        interactiveBrowserActionsEnabled: nextConfig.interactiveBrowserActionsEnabled,
        allowlist: nextConfig.allowlist,
      });
      browserConfig = saved ?? nextConfig;
      browserStatusLine.className = "p3-status p3-status-ok";
      browserStatusLine.textContent = browserConfig.interactiveBrowserActionsEnabled
        ? `Saved interactive browser actions (${browserConfig.allowlist.length} allowlisted origin(s)).`
        : "Saved: interactive browser actions OFF (read-only mode).";
    } catch (err: unknown) {
      browserStatusLine.className = "p3-status p3-status-error";
      browserStatusLine.textContent = errorMessage(err, "Could not save browser agency settings.");
    } finally {
      renderBrowser();
    }
  };

  const refresh = async (): Promise<void> => {
    if (browserApi) {
      try {
        const cfg = await browserApi.getConfig();
        if (cfg) browserConfig = cfg;
      } catch (err: unknown) {
        browserStatusLine.className = "p3-status p3-status-error";
        browserStatusLine.textContent = errorMessage(err, "Could not load browser agency config.");
      }
    }
    if (pulseApi) {
      try {
        const snap = await pulseApi.getStatus();
        pulseSnapshot = snap;
        if (snap) pulseEnabled = snap.enabled;
      } catch (err: unknown) {
        pulseStatusLine.className = "p3-status p3-status-error";
        pulseStatusLine.textContent = errorMessage(err, "Could not load context pulse status.");
      }
    }
    if (coachApi) {
      try {
        const st = await coachApi.getStatus();
        if (st) coachStatus = st;
      } catch (err: unknown) {
        coachStatusLine.className = "p3-status p3-status-error";
        coachStatusLine.textContent = errorMessage(err, "Could not read Guided Coach status.");
      }
    }
    if (acousticApi) {
      try {
        const st = await acousticApi.getStatus();
        if (st) acousticStatus = st;
      } catch (err: unknown) {
        audioEventsStatusLine.className = "p3-status p3-status-error";
        audioEventsStatusLine.textContent = errorMessage(err, "Could not read acoustic classifier status.");
      }
    }
    renderAll();
  };

  // Wire all interactive listeners
  browserToggle.addEventListener("change", () => {
    void updateBrowserConfig({ interactiveBrowserActionsEnabled: browserToggle.checked });
  });

  allowlistForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const parsed = normalizeBrowserAllowlistEntry(allowlistInput.value);
    if (!parsed.ok) {
      browserStatusLine.className = "p3-status p3-status-error";
      browserStatusLine.textContent = parsed.error;
      return;
    }
    if (browserConfig.allowlist.includes(parsed.value)) {
      browserStatusLine.className = "p3-status";
      browserStatusLine.textContent = `${parsed.value} is already allowlisted.`;
      allowlistInput.value = "";
      return;
    }
    if (browserConfig.allowlist.length >= 64) {
      browserStatusLine.className = "p3-status p3-status-error";
      browserStatusLine.textContent = "Browser allowlist is full (max 64 origins).";
      return;
    }
    allowlistInput.value = "";
    void updateBrowserConfig({ allowlist: [...browserConfig.allowlist, parsed.value] });
  });

  allowlistInput.addEventListener("input", () => {
    if (browserStatusLine.classList.contains("p3-status-error")) {
      browserStatusLine.className = "p3-status";
      browserStatusLine.textContent = "";
    }
  });

  refreshAgencyBtn.addEventListener("click", () => {
    void refresh();
  });

  pulseToggle.addEventListener("change", () => {
    if (encryptionLocked) {
      pulseToggle.checked = pulseEnabled;
      pulseStatusLine.className = "p3-status p3-status-error";
      pulseStatusLine.textContent = "Cannot change Semantic Context Pulse while data vault is locked.";
      return;
    }
    const desired = pulseToggle.checked;
    if (!pulseApi) {
      pulseEnabled = desired;
      pulseStatusLine.className = "p3-status p3-status-warn";
      pulseStatusLine.textContent = desired
        ? "Semantic Context Pulse staged ON (aside-only; wire contextPulse bridge hook to persist)."
        : "Semantic Context Pulse off (zero idle GPU cost).";
      renderPulse();
      return;
    }
    pulseToggle.disabled = true;
    void pulseApi
      .setEnabled(desired)
      .then((snap) => {
        pulseSnapshot = snap;
        pulseEnabled = snap ? snap.enabled : desired;
        pulseStatusLine.className = "p3-status p3-status-ok";
        pulseStatusLine.textContent = pulseEnabled
          ? "Semantic Context Pulse enabled (per-turn user aside only; local-only taint latched)."
          : "Semantic Context Pulse disabled.";
      })
      .catch((err: unknown) => {
        pulseToggle.checked = pulseEnabled;
        pulseStatusLine.className = "p3-status p3-status-error";
        pulseStatusLine.textContent = errorMessage(err, "Could not update Semantic Context Pulse.");
      })
      .finally(() => {
        pulseToggle.disabled = encryptionLocked;
        renderPulse();
      });
  });

  coachStopBtn.addEventListener("click", () => {
    if (!coachApi) {
      coachStatus = { active: false, blockedReason: handsOff ? "hands-off" : null, session: null };
      coachStatusLine.className = "p3-status";
      coachStatusLine.textContent = "No active Guided Coach runtime hook attached (standby).";
      renderCoach();
      return;
    }
    coachStopBtn.disabled = true;
    void coachApi
      .stop()
      .then((res) => {
        coachStatus = { active: false, blockedReason: handsOff ? "hands-off" : null, session: null };
        coachStatusLine.className = "p3-status p3-status-ok";
        coachStatusLine.textContent = res.stopped
          ? "Guided Coach stopped and overlay cleared."
          : "Guided Coach was already idle.";
      })
      .catch((err: unknown) => {
        coachStatusLine.className = "p3-status p3-status-error";
        coachStatusLine.textContent = errorMessage(err, "Could not stop Guided Coach.");
      })
      .finally(() => {
        renderCoach();
      });
  });

  coachHandsOffBtn.addEventListener("click", () => {
    if (encryptionLocked) {
      coachStatusLine.className = "p3-status p3-status-error";
      coachStatusLine.textContent = "Cannot toggle Hands-Off while data vault is locked.";
      return;
    }
    const nextHandsOff = !handsOff;
    coachHandsOffBtn.disabled = true;
    void bridge
      .save({ handsOff: nextHandsOff })
      .then((view) => {
        handsOff = view.handsOff;
        if (handsOff) {
          coachStatus = { active: false, blockedReason: "hands-off", session: null };
        }
        options.onViewUpdated?.(view);
        renderAll();
      })
      .catch((err: unknown) => {
        coachStatusLine.className = "p3-status p3-status-error";
        coachStatusLine.textContent = errorMessage(err, "Could not update Hands-Off mode.");
      })
      .finally(() => {
        coachHandsOffBtn.disabled = encryptionLocked;
      });
  });

  webcamToggle.addEventListener("change", () => {
    const desired = webcamToggle.checked;
    webcamToggle.disabled = true;
    void bridge
      .save({ webcamPresence: desired })
      .then((view) => {
        webcamEnabled = view.webcamPresence;
        webcamStatus = view.webcamPresenceStatus;
        options.onViewUpdated?.(view);
        renderWebcam();
      })
      .catch((err: unknown) => {
        webcamToggle.checked = webcamEnabled;
        webcamStatusLine.className = "p3-status p3-status-error";
        webcamStatusLine.textContent = errorMessage(err, "Could not update webcam head tracking.");
      })
      .finally(() => {
        webcamToggle.disabled = encryptionLocked;
      });
  });

  hologramModeToggle.addEventListener("change", () => {
    const desired = hologramModeToggle.checked;
    hologramModeToggle.disabled = true;
    void bridge
      .save({ hologramMode: desired })
      .then((view) => {
        hologramModeEnabled = view.hologramMode;
        webcamStatus = view.webcamPresenceStatus;
        options.onViewUpdated?.(view);
        renderWebcam();
      })
      .catch((err: unknown) => {
        hologramModeToggle.checked = hologramModeEnabled;
        webcamStatusLine.className = "p3-status p3-status-error";
        webcamStatusLine.textContent = errorMessage(err, "Could not update Hologram Mode.");
      })
      .finally(() => {
        hologramModeToggle.disabled = encryptionLocked;
      });
  });

  acousticToggle.addEventListener("change", () => {
    if (encryptionLocked) {
      acousticToggle.checked = acousticStatus.enabled;
      return;
    }
    const desired = acousticToggle.checked;
    if (!acousticApi) {
      acousticStatus = { ...acousticStatus, enabled: desired };
      renderAudioEvents();
      return;
    }
    acousticToggle.disabled = true;
    void acousticApi
      .setEnabled(desired)
      .then((st) => {
        if (st) acousticStatus = st;
        else acousticStatus = { ...acousticStatus, enabled: desired };
        renderAudioEvents();
      })
      .catch((err: unknown) => {
        acousticToggle.checked = acousticStatus.enabled;
        audioEventsStatusLine.className = "p3-status p3-status-error";
        audioEventsStatusLine.textContent = errorMessage(err, "Could not update acoustic classifier.");
      })
      .finally(() => {
        acousticToggle.disabled = encryptionLocked;
      });
  });

  const saveLiveSubtitles = (): void => {
    if (encryptionLocked) {
      subtitlesToggle.checked = subtitlesEnabled;
      subtitlesModeSelect.value = subtitlesMode;
      return;
    }
    const desiredEnabled = subtitlesToggle.checked;
    const desiredMode = subtitlesModeSelect.value as LiveSubtitlesMode;
    subtitlesToggle.disabled = true;
    subtitlesModeSelect.disabled = true;
    void bridge
      .save({ liveSubtitles: { enabled: desiredEnabled, mode: desiredMode } })
      .then((view) => {
        subtitlesEnabled = view.liveSubtitles?.enabled === true;
        subtitlesMode = view.liveSubtitles?.mode ?? desiredMode;
        subtitlesStatus = view.liveSubtitlesStatus ?? null;
        options.onViewUpdated?.(view);
        renderAudioEvents();
      })
      .catch((err: unknown) => {
        subtitlesToggle.checked = subtitlesEnabled;
        subtitlesModeSelect.value = subtitlesMode;
        audioEventsStatusLine.className = "p3-status p3-status-error";
        audioEventsStatusLine.textContent = errorMessage(err, "Could not update Live Subtitles.");
      })
      .finally(() => {
        subtitlesToggle.disabled = encryptionLocked;
        subtitlesModeSelect.disabled = encryptionLocked;
      });
  };

  subtitlesToggle.addEventListener("change", saveLiveSubtitles);
  subtitlesModeSelect.addEventListener("change", saveLiveSubtitles);

  const syncView = (view: SettingsView): void => {
    encryptionLocked = view.encryption?.locked === true;
    handsOff = view.handsOff === true;
    hearPc = view.hearPc === true;
    webcamEnabled = view.webcamPresence === true;
    hologramModeEnabled = view.hologramMode === true;
    webcamStatus = view.webcamPresenceStatus ?? null;
    subtitlesEnabled = view.liveSubtitles?.enabled === true;
    subtitlesMode = view.liveSubtitles?.mode ?? "ja-en";
    subtitlesStatus = view.liveSubtitlesStatus ?? null;
    if (handsOff) {
      coachStatus = { active: false, blockedReason: "hands-off", session: null };
    }
    renderAll();
  };

  renderAll();
  if (options.autoLoad === true) {
    void refresh();
  }

  return {
    syncView,
    refresh,
    unmount: () => {
      root.replaceChildren();
    },
  };
}

export function mountAgencyControlsPanelById(
  bridge: SettingsBridge,
  options: AgencyControlsPanelOptions = {},
): AgencyControlsPanelHandle | null {
  const root = document.getElementById(AGENCY_CONTROLS_ROOT_ID);
  if (!root) return null;
  return mountAgencyControlsPanel(root, bridge, options);
}
