import type {
  CloudProfileCardFields,
  CloudProfileCardPreview,
  CloudProfileCardState,
} from "../../../core/cloudProfileCard.ts";
import type { CascadeControllerStats, EscalationReason } from "../../../core/cascade.ts";
import type { ManagedLlamaServerStatus } from "../../../core/llamaServerBackend.ts";
import type { SettingsBridge, SettingsView } from "../../../shared/settings.ts";

/**
 * Phase 3 Brain / Mind Control Center panel (`#cloud-cascade-root`):
 * - `CloudProfileCardStore` (`S-6b`): default-OFF toggle, manual owner-typed static profile
 *   fields + Save/Clear, scrubbed cloud preview, `CostAuditLog` summary, and `sessionReadLocalOnly`
 *   status badge.
 * - `CascadeController`: Small-to-Large / Game-Mode LAN failover mode selector + live status
 *   with dual-local-GGUF `<= 16 GB` VRAM guard notice.
 * - `ManagedLlamaServerBackend` (`R-7`): 24-32 GB+ opt-in loopback unified LLM+Vision toggle
 *   and live VRAM envelope readout.
 *
 * Strictly uses `document.createElement` + `textContent` (zero raw HTML string sinks).
 */

export const CLOUD_CASCADE_ROOT_ID = "cloud-cascade-root";

const MAX_DISPLAY_NAME = 48;
const MAX_TONE_PREFS = 160;
const MAX_DISPLAY_PREFS = 160;
const MAX_STATIC_BIO = 280;
const MANAGED_LLAMA_RECOMMENDED_VRAM_GB = 24;

export type CascadeFailoverMode = "local-only" | "small-to-large" | "game-mode-lan-failover";

export interface CloudProfileCardBridgeReply {
  state: CloudProfileCardState | null;
  preview: CloudProfileCardPreview | null;
}

export interface CloudProfileCardHookApi {
  get(): Promise<CloudProfileCardBridgeReply>;
  set(input: Partial<CloudProfileCardFields> & { enabled?: boolean }): Promise<CloudProfileCardBridgeReply>;
  clear(): Promise<CloudProfileCardBridgeReply>;
}

export interface CloudCostAuditSummaryView {
  offMachineCalls: number;
  blockedCalls: number;
  estimatedCostUsd: number;
  cloudProfileCardDisclosures: number;
  lastDisclosedAt?: string | null;
  sessionReadLocalOnly: boolean;
  sessionLocalOnlyReason?: string | null;
}

export interface CascadeStatusView {
  enabled: boolean;
  mode: CascadeFailoverMode;
  confidenceThreshold: number;
  targetLabel?: string | null;
  vramGuardActive?: boolean;
  stats?: CascadeControllerStats | null;
}

export interface CascadeConfigureInput {
  enabled?: boolean;
  mode?: CascadeFailoverMode;
  confidenceThreshold?: number;
}

export interface CascadeHookApi {
  getStatus(): Promise<CascadeStatusView | null>;
  configure(input: CascadeConfigureInput): Promise<CascadeStatusView | null>;
}

export interface ManagedLlamaConfigureInput {
  enabled: boolean;
  enableMtp?: boolean;
}

export interface ManagedLlamaHookApi {
  getStatus(): Promise<ManagedLlamaServerStatus | null>;
  configure(input: ManagedLlamaConfigureInput): Promise<ManagedLlamaServerStatus | null>;
}

/**
 * Optional preload/IPC extension properties `p3-integrator` may expose on `window.aichanSettings`.
 */
export interface CloudCascadeBridgeExtensions {
  cloudProfileCard?: CloudProfileCardHookApi;
  getCostAuditSummary?: () => Promise<CloudCostAuditSummaryView | null>;
  cascade?: CascadeHookApi;
  managedLlamaServer?: ManagedLlamaHookApi;
}

export interface CloudCascadePanelOptions {
  /** Automatically fetch remote/daemon state on mount (default `false` for zero-fetch boot). */
  autoLoad?: boolean;
  /** Optional explicit CloudProfileCardStore hooks (falls back to `bridge.cloudProfileCard`). */
  cloudProfileCard?: CloudProfileCardHookApi;
  /** Optional CostAuditLog + `sessionReadLocalOnly` summary hook. */
  getCostAuditSummary?: () => Promise<CloudCostAuditSummaryView | null>;
  /** Optional CascadeController status/configuration hooks. */
  cascade?: CascadeHookApi;
  /** Optional ManagedLlamaServerBackend status/configuration hooks. */
  managedLlamaServer?: ManagedLlamaHookApi;
  /** Invoked whenever `bridge.save()` returns an updated `SettingsView`. */
  onViewUpdated?: (view: SettingsView) => void;
}

export interface CloudCascadePanelHandle {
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

function formatReasons(reasons: readonly EscalationReason[]): string {
  return reasons.length > 0 ? reasons.join(", ") : "none";
}

function formatVramGb(gb: number | null | undefined): string {
  if (typeof gb !== "number" || !Number.isFinite(gb) || gb <= 0) return "unknown";
  return `${gb.toFixed(1)} GB`;
}

export function mountCloudCascadePanel(
  root: HTMLElement,
  bridge: SettingsBridge,
  options: CloudCascadePanelOptions = {},
): CloudCascadePanelHandle {
  const ext = bridge as SettingsBridge & CloudCascadeBridgeExtensions;
  const cardApi = options.cloudProfileCard ?? ext.cloudProfileCard;
  const costAuditFn = options.getCostAuditSummary ?? ext.getCostAuditSummary;
  const cascadeApi = options.cascade ?? ext.cascade;
  const llamaApi = options.managedLlamaServer ?? ext.managedLlamaServer;

  let encryptionLocked = false;
  let totalVramGb: number | null = null;
  let vramTierLabel = "unknown";
  let inferenceScopeLabel = "local";
  let yieldToGames = true;
  let cardState: CloudProfileCardState = {
    version: 1,
    enabled: false,
    fields: {
      displayName: "",
      tonePreferences: "",
      displayPreferences: "",
      staticBio: "",
    },
    origin: "manual_owner_input",
    updatedAt: null,
  };
  let cardPreview: CloudProfileCardPreview | null = null;
  let costSummary: CloudCostAuditSummaryView | null = null;
  let cascadeStatus: CascadeStatusView = {
    enabled: false,
    mode: "local-only",
    confidenceThreshold: 0.72,
    targetLabel: null,
    vramGuardActive: false,
    stats: null,
  };
  let llamaStatus: ManagedLlamaServerStatus | null = null;
  let llamaBinaryReady = false;
  let llamaMmprojReady = false;

  const container = el("div", "p3-panel");
  container.dataset["panel"] = "cloud-cascade";

  // ===================== 1. Cloud Profile Card (S-6b) =====================
  const cardSection = el("div", "p3-card");
  const cardHead = el("div", "p3-card-head");
  cardHead.append(el("h3", "p3-title", "Cloud Profile Card & Egress Audit (S-6b)"));

  const cardBadges = el("div", "p3-badge-row");
  const cardOriginBadge = el("span", "p3-badge p3-badge-info", "Manual owner input only");
  const localOnlyBadge = el("span", "p3-badge p3-badge-ok", "sessionReadLocalOnly: clear");
  cardBadges.append(cardOriginBadge, localOnlyBadge);
  cardHead.append(cardBadges);

  const cardLead = el(
    "p",
    "p3-note",
    "Strictly default-OFF and sealed at rest. Only manually typed static preferences may ever accompany opted-in cloud turns — memories, notes, connectors, and tainted sessions are hard-blocked.",
  );

  const lockBanner = el(
    "p",
    "p3-banner p3-banner-danger",
    "Data vault is locked — Cloud Profile Card writes are refused fail-closed until unlocked.",
  );
  lockBanner.hidden = true;

  const cardForm = el("form", "p3-form");
  cardForm.autocomplete = "off";

  const enableLabel = el("label", "p3-switch");
  const enableCheckbox = el("input");
  enableCheckbox.type = "checkbox";
  enableCheckbox.id = "cc-p3-cloud-card-enabled";
  enableCheckbox.checked = false;
  enableLabel.append(
    enableCheckbox,
    el("span", undefined, "Allow scrubbed Cloud Profile Card on opted-in off-machine turns (default OFF)"),
  );

  const fieldsGrid = el("div", "p3-field-grid");

  const nameLabel = el("label", "p3-label");
  nameLabel.append(el("span", undefined, "Preferred name / callsign (max 48)"));
  const nameInput = el("input", "p3-input");
  nameInput.type = "text";
  nameInput.id = "cc-p3-cloud-display-name";
  nameInput.maxLength = MAX_DISPLAY_NAME;
  nameInput.placeholder = "Captain";
  nameLabel.append(nameInput);

  const toneLabel = el("label", "p3-label");
  toneLabel.append(el("span", undefined, "Tone preferences (max 160)"));
  const toneInput = el("input", "p3-input");
  toneInput.type = "text";
  toneInput.id = "cc-p3-cloud-tone";
  toneInput.maxLength = MAX_TONE_PREFS;
  toneInput.placeholder = "Concise, direct, technical";
  toneLabel.append(toneInput);

  const prefsLabel = el("label", "p3-label");
  prefsLabel.append(el("span", undefined, "Display & formatting preferences (max 160)"));
  const prefsInput = el("input", "p3-input");
  prefsInput.type = "text";
  prefsInput.id = "cc-p3-cloud-display-prefs";
  prefsInput.maxLength = MAX_DISPLAY_PREFS;
  prefsInput.placeholder = "TypeScript examples, metric units, 24h time";
  prefsLabel.append(prefsInput);

  fieldsGrid.append(nameLabel, toneLabel, prefsLabel);

  const bioLabel = el("label", "p3-label");
  bioLabel.append(el("span", undefined, "Static non-sensitive bio (max 280)"));
  const bioInput = el("textarea", "p3-textarea");
  bioInput.id = "cc-p3-cloud-static-bio";
  bioInput.rows = 2;
  bioInput.maxLength = MAX_STATIC_BIO;
  bioInput.placeholder = "Desktop systems engineer on Linux";
  bioLabel.append(bioInput);

  const cardActions = el("div", "p3-actions");
  const saveCardBtn = el("button", undefined, "Save Cloud Card");
  saveCardBtn.type = "submit";
  saveCardBtn.id = "cc-p3-cloud-card-save";
  const clearCardBtn = el("button", "danger", "Clear Cloud Card");
  clearCardBtn.type = "button";
  clearCardBtn.id = "cc-p3-cloud-card-clear";
  const refreshCardBtn = el("button", "quiet", "Refresh Cloud & Cascade");
  refreshCardBtn.type = "button";
  refreshCardBtn.id = "cc-p3-cloud-card-refresh";
  cardActions.append(saveCardBtn, clearCardBtn, refreshCardBtn);

  cardForm.append(enableLabel, fieldsGrid, bioLabel, cardActions);

  const cardStatusLine = el("p", "p3-status");
  cardStatusLine.setAttribute("role", "status");
  cardStatusLine.setAttribute("aria-live", "polite");

  const costAuditSummaryEl = el("p", "p3-note");
  const previewPre = el("pre", "p3-pre");
  previewPre.hidden = true;

  cardSection.append(
    cardHead,
    cardLead,
    lockBanner,
    cardForm,
    cardStatusLine,
    costAuditSummaryEl,
    previewPre,
  );

  // ===================== 2. CascadeController =====================
  const cascadeSection = el("div", "p3-card");
  const cascadeHead = el("div", "p3-card-head");
  cascadeHead.append(el("h3", "p3-title", "Speculative Cascade & Game-Mode LAN Failover"));
  const cascadeBadge = el("span", "p3-badge", "Local-only");
  cascadeHead.append(cascadeBadge);

  const cascadeNote = el(
    "p",
    "p3-note",
    "Keeps routine turns on your local small brain and escalates multi-step, low-confidence, or high-impact turns. GPUs with <= 16 GB VRAM never double-load two local GGUFs simultaneously.",
  );

  const cascadeToggleLabel = el("label", "p3-switch");
  const cascadeToggle = el("input");
  cascadeToggle.type = "checkbox";
  cascadeToggle.id = "cc-p3-cascade-enabled";
  cascadeToggle.checked = false;
  cascadeToggleLabel.append(
    cascadeToggle,
    el("span", undefined, "Enable Small -> Large speculative cascade (default OFF)"),
  );

  const cascadeControlsGrid = el("div", "p3-field-grid");

  const modeLabel = el("label", "p3-label");
  modeLabel.append(el("span", undefined, "Escalation / Failover Mode"));
  const modeSelect = el("select", "p3-select");
  modeSelect.id = "cc-p3-cascade-mode";
  const modeOptions: readonly [CascadeFailoverMode, string][] = [
    ["local-only", "Local-only (no escalation)"],
    ["small-to-large", "Small -> Large speculative cascade"],
    ["game-mode-lan-failover", "Game-Mode LAN failover (yield local GPU)"],
  ];
  for (const [value, label] of modeOptions) {
    const opt = el("option", undefined, label);
    opt.value = value;
    modeSelect.append(opt);
  }
  modeLabel.append(modeSelect);

  const thresholdLabel = el("label", "p3-label");
  const thresholdTitle = el("span", undefined, "Confidence threshold: 0.72");
  const thresholdInput = el("input");
  thresholdInput.type = "range";
  thresholdInput.id = "cc-p3-cascade-threshold";
  thresholdInput.min = "0.50";
  thresholdInput.max = "0.95";
  thresholdInput.step = "0.01";
  thresholdInput.value = "0.72";
  thresholdLabel.append(thresholdTitle, thresholdInput);

  cascadeControlsGrid.append(modeLabel, thresholdLabel);

  const cascadeStatusLine = el("p", "p3-status");
  cascadeStatusLine.setAttribute("role", "status");
  cascadeStatusLine.setAttribute("aria-live", "polite");
  const cascadeStatsLine = el("p", "p3-note");

  cascadeSection.append(
    cascadeHead,
    cascadeNote,
    cascadeToggleLabel,
    cascadeControlsGrid,
    cascadeStatusLine,
    cascadeStatsLine,
  );

  // ===================== 3. ManagedLlamaServerBackend (R-7) =====================
  const llamaSection = el("div", "p3-card");
  const llamaHead = el("div", "p3-card-head");
  llamaHead.append(el("h3", "p3-title", "Managed Loopback llama-server (Unified LLM + Vision)"));
  const llamaBadge = el("span", "p3-badge", "Off · 127.0.0.1 only");
  llamaHead.append(llamaBadge);

  const llamaNote = el(
    "p",
    "p3-note",
    "24-32 GB+ workstation opt-in (R-7): runs one loopback-only llama-server with per-launch 256-bit bearer auth, unified --mmproj vision (~400 MiB CUDA context saved), and optional MoE/MTP.",
  );

  const llamaToggleLabel = el("label", "p3-switch");
  const llamaToggle = el("input");
  llamaToggle.type = "checkbox";
  llamaToggle.id = "cc-p3-managed-llama-enabled";
  llamaToggle.checked = false;
  llamaToggleLabel.append(
    llamaToggle,
    el("span", undefined, "Opt into managed loopback unified LLM + Vision server (default OFF)"),
  );

  const llamaVramEnvelope = el("p", "p3-banner");
  const llamaStatusLine = el("p", "p3-status");
  llamaStatusLine.setAttribute("role", "status");
  llamaStatusLine.setAttribute("aria-live", "polite");

  llamaSection.append(
    llamaHead,
    llamaNote,
    llamaToggleLabel,
    llamaVramEnvelope,
    llamaStatusLine,
  );

  container.append(cardSection, cascadeSection, llamaSection);
  root.replaceChildren(container);

  const renderCard = (): void => {
    lockBanner.hidden = !encryptionLocked;
    enableCheckbox.checked = cardState.enabled;
    enableCheckbox.disabled = encryptionLocked;
    nameInput.disabled = encryptionLocked;
    toneInput.disabled = encryptionLocked;
    prefsInput.disabled = encryptionLocked;
    bioInput.disabled = encryptionLocked;
    saveCardBtn.disabled = encryptionLocked;
    clearCardBtn.disabled = encryptionLocked;

    if (document.activeElement !== nameInput) nameInput.value = cardState.fields.displayName;
    if (document.activeElement !== toneInput) toneInput.value = cardState.fields.tonePreferences;
    if (document.activeElement !== prefsInput) prefsInput.value = cardState.fields.displayPreferences;
    if (document.activeElement !== bioInput) bioInput.value = cardState.fields.staticBio;

    if (encryptionLocked) {
      localOnlyBadge.className = "p3-badge p3-badge-danger";
      localOnlyBadge.textContent = "sessionReadLocalOnly: locked (fail-closed)";
    } else if (costSummary?.sessionReadLocalOnly) {
      localOnlyBadge.className = "p3-badge p3-badge-warn";
      localOnlyBadge.textContent = "sessionReadLocalOnly: BLOCKED (local data read)";
    } else {
      localOnlyBadge.className = "p3-badge p3-badge-ok";
      localOnlyBadge.textContent = "sessionReadLocalOnly: clear (cloud guard armed)";
    }

    if (costSummary) {
      const localReason = costSummary.sessionLocalOnlyReason
        ? ` · Local-only trigger: ${costSummary.sessionLocalOnlyReason}`
        : "";
      costAuditSummaryEl.textContent = `CostAuditLog: ${costSummary.offMachineCalls} off-machine call(s), ${costSummary.blockedCalls} blocked, $${costSummary.estimatedCostUsd.toFixed(4)} est., ${costSummary.cloudProfileCardDisclosures} profile-card disclosure(s)${localReason}.`;
    } else {
      costAuditSummaryEl.textContent = `CostAuditLog: 0 off-machine calls recorded in view (route=${inferenceScopeLabel}, card=${cardState.enabled ? "opted-in" : "off"}).`;
    }

    if (cardPreview && cardPreview.hasContent) {
      previewPre.hidden = false;
      const flags = [
        `bytes=${cardPreview.scrubbedBytes}`,
        `sha256=${cardPreview.scrubbedSha256.slice(0, 12)}…`,
        cardPreview.redactionsApplied ? "redacted" : "clean",
        cardPreview.exclusionBlocked
          ? `EXCLUSION BLOCKED (${cardPreview.exclusionReason ?? "policy"})`
          : "policy-clear",
      ].join(" · ");
      previewPre.textContent = `Scrubbed Cloud Preview (${flags}):\n${cardPreview.scrubbedText}`;
    } else {
      previewPre.hidden = true;
      previewPre.textContent = "";
    }
  };

  const renderCascade = (): void => {
    cascadeToggle.checked = cascadeStatus.enabled;
    cascadeToggle.disabled = encryptionLocked;
    modeSelect.value = cascadeStatus.mode;
    modeSelect.disabled = encryptionLocked;
    thresholdInput.value = cascadeStatus.confidenceThreshold.toFixed(2);
    thresholdInput.disabled = encryptionLocked;
    thresholdTitle.textContent = `Confidence threshold: ${cascadeStatus.confidenceThreshold.toFixed(2)}`;

    const vramGuarded =
      cascadeStatus.vramGuardActive === true ||
      (totalVramGb !== null && totalVramGb <= 16);
    if (!cascadeStatus.enabled || cascadeStatus.mode === "local-only") {
      cascadeBadge.className = "p3-badge p3-badge-ok";
      cascadeBadge.textContent = "Local-only";
    } else if (cascadeStatus.mode === "game-mode-lan-failover") {
      cascadeBadge.className = "p3-badge p3-badge-info";
      cascadeBadge.textContent = `Game-Mode LAN Failover${yieldToGames ? " · GPU Yield On" : ""}`;
    } else if (vramGuarded) {
      cascadeBadge.className = "p3-badge p3-badge-warn";
      cascadeBadge.textContent = "Small -> Large (<=16 GB dual-local guarded)";
    } else {
      cascadeBadge.className = "p3-badge p3-badge-info";
      cascadeBadge.textContent = "Small -> Large Active";
    }

    const stats = cascadeStatus.stats;
    if (stats) {
      cascadeStatsLine.textContent = `Evaluated: ${stats.evaluatedTurns} · Escalated: ${stats.escalatedTurns} · VRAM-guarded: ${stats.blockedByVramGuard} · Policy-blocked: ${stats.blockedByPolicy} · Last reasons: ${formatReasons(stats.lastReasons)}`;
    } else {
      const targetText = cascadeStatus.targetLabel ? ` Target: ${cascadeStatus.targetLabel}.` : "";
      const guardText = vramGuarded
        ? " <=16 GB VRAM guard active: escalate to private LAN or opted-in cloud rather than loading two local GGUFs."
        : "";
      cascadeStatsLine.textContent = `Route: ${inferenceScopeLabel} · Mode: ${cascadeStatus.mode}.${targetText}${guardText}`;
    }
  };

  const renderLlama = (): void => {
    const enabled = llamaStatus ? llamaStatus.enabled : llamaToggle.checked;
    llamaToggle.checked = enabled;
    llamaToggle.disabled = encryptionLocked;

    const meetsEnvelope = totalVramGb !== null && totalVramGb >= MANAGED_LLAMA_RECOMMENDED_VRAM_GB;
    if (totalVramGb === null) {
      llamaVramEnvelope.className = "p3-banner";
      llamaVramEnvelope.textContent = `VRAM Envelope: probing (${vramTierLabel}) — recommended for 24-32 GB+ VRAM workstations (llama-server: ${llamaBinaryReady ? "found" : "not detected"}, mmproj: ${llamaMmprojReady ? "ready" : "not downloaded"}).`;
    } else if (meetsEnvelope) {
      llamaVramEnvelope.className = "p3-banner";
      llamaVramEnvelope.textContent = `VRAM Envelope: ${formatVramGb(totalVramGb)} (${vramTierLabel}) — Eligible for 24-32 GB+ unified LLM + Vision (~400 MiB CUDA context saved; binary=${llamaBinaryReady ? "found" : "missing"}, mmproj=${llamaMmprojReady ? "ready" : "missing"}).`;
    } else {
      llamaVramEnvelope.className = "p3-banner p3-banner-warn";
      llamaVramEnvelope.textContent = `VRAM Envelope: ${formatVramGb(totalVramGb)} (${vramTierLabel}) — Below 24 GB workstation envelope; keep off or use standard local brain to protect VRAM headroom.`;
    }

    if (llamaStatus?.standIn) {
      // G23: her built-in engine answers while this server won't start; named, never the server.
      llamaBadge.className = "p3-badge p3-badge-warn";
      llamaBadge.textContent = "Built-in engine · standing in";
      llamaStatusLine.className = "p3-status";
      llamaStatusLine.textContent = `${llamaStatus.standIn.line} To try the server again, use Retry on Mission Control's Repair log.`;
    } else if (llamaStatus?.running) {
      llamaBadge.className = "p3-badge p3-badge-ok";
      llamaBadge.textContent = `Running · 127.0.0.1:${llamaStatus.port ?? "?"}`;
      llamaStatusLine.className = "p3-status p3-status-ok";
      llamaStatusLine.textContent = `Unified Vision: ${llamaStatus.unifiedVisionActive ? "active" : "off"} · Saved ~${llamaStatus.estimatedCudaContextSavedMb} MiB CUDA · MTP: ${llamaStatus.mtpEnabled ? "on" : "off"}${llamaStatus.cpuMoeLayers !== null ? ` · cpu-moe: ${llamaStatus.cpuMoeLayers}` : ""}`;
    } else if (llamaStatus?.lastError) {
      llamaBadge.className = "p3-badge p3-badge-danger";
      llamaBadge.textContent = "Error · Loopback";
      llamaStatusLine.className = "p3-status p3-status-error";
      llamaStatusLine.textContent = `Managed llama-server error: ${llamaStatus.lastError}`;
    } else {
      llamaBadge.className = enabled ? "p3-badge p3-badge-info" : "p3-badge";
      llamaBadge.textContent = enabled ? "Opted-in · Standby (127.0.0.1)" : "Off · 127.0.0.1 only";
      if (!llamaStatusLine.textContent) {
        llamaStatusLine.className = "p3-status";
        llamaStatusLine.textContent = enabled
          ? "Managed loopback llama-server opted in (binds strictly to 127.0.0.1 with ephemeral 256-bit bearer auth)."
          : "Managed loopback llama-server is off.";
      }
    }
  };

  const renderAll = (): void => {
    renderCard();
    renderCascade();
    renderLlama();
  };

  const refresh = async (): Promise<void> => {
    const notes: string[] = [];

    if (cardApi) {
      try {
        const res = await cardApi.get();
        if (res.state) cardState = res.state;
        cardPreview = res.preview;
        notes.push(res.state?.enabled ? "Cloud Profile Card loaded (opted-in)." : "Cloud Profile Card loaded (off).");
      } catch (err: unknown) {
        cardStatusLine.className = "p3-status p3-status-error";
        cardStatusLine.textContent = errorMessage(err, "Could not load Cloud Profile Card.");
      }
    } else {
      notes.push("Cloud Profile Card runtime bridge not attached yet (showing safe default-OFF view).");
    }

    if (costAuditFn) {
      try {
        costSummary = await costAuditFn();
      } catch {
        // Non-fatal: keep last summary
      }
    }

    if (cascadeApi) {
      try {
        const status = await cascadeApi.getStatus();
        if (status) cascadeStatus = status;
      } catch (err: unknown) {
        cascadeStatusLine.className = "p3-status p3-status-error";
        cascadeStatusLine.textContent = errorMessage(err, "Could not read cascade status.");
      }
    }

    if (llamaApi) {
      try {
        llamaStatus = await llamaApi.getStatus();
      } catch (err: unknown) {
        llamaStatusLine.className = "p3-status p3-status-error";
        llamaStatusLine.textContent = errorMessage(err, "Could not read managed llama-server status.");
      }
    }

    if (notes.length > 0 && !cardStatusLine.classList.contains("p3-status-error")) {
      cardStatusLine.className = "p3-status";
      cardStatusLine.textContent = notes.join(" ");
    }
    renderAll();
  };

  const saveCard = async (): Promise<void> => {
    if (encryptionLocked) {
      cardStatusLine.className = "p3-status p3-status-error";
      cardStatusLine.textContent = "Cannot save Cloud Profile Card while data vault is locked.";
      return;
    }
    const payload = {
      enabled: enableCheckbox.checked,
      displayName: nameInput.value.trim(),
      tonePreferences: toneInput.value.trim(),
      displayPreferences: prefsInput.value.trim(),
      staticBio: bioInput.value.trim(),
    };
    if (!cardApi) {
      cardState = {
        ...cardState,
        enabled: payload.enabled,
        fields: {
          displayName: payload.displayName,
          tonePreferences: payload.tonePreferences,
          displayPreferences: payload.displayPreferences,
          staticBio: payload.staticBio,
        },
      };
      cardStatusLine.className = "p3-status p3-status-warn";
      cardStatusLine.textContent =
        "Cloud Profile Card preload hook not wired yet — staged in UI only; wire settings:cloud-profile-card-set to persist sealed.";
      renderCard();
      return;
    }
    saveCardBtn.disabled = true;
    try {
      const res = await cardApi.set(payload);
      if (res.state) cardState = res.state;
      cardPreview = res.preview;
      cardStatusLine.className = "p3-status p3-status-ok";
      cardStatusLine.textContent = cardState.enabled
        ? "Saved sealed Cloud Profile Card (manual owner input)."
        : "Saved sealed Cloud Profile Card (currently OFF).";
    } catch (err: unknown) {
      cardStatusLine.className = "p3-status p3-status-error";
      cardStatusLine.textContent = errorMessage(err, "Refused saving Cloud Profile Card.");
    } finally {
      saveCardBtn.disabled = encryptionLocked;
      renderCard();
    }
  };

  const clearCard = async (): Promise<void> => {
    if (encryptionLocked) {
      cardStatusLine.className = "p3-status p3-status-error";
      cardStatusLine.textContent = "Cannot clear Cloud Profile Card while data vault is locked.";
      return;
    }
    if (!cardApi) {
      cardState = {
        version: 1,
        enabled: false,
        fields: { displayName: "", tonePreferences: "", displayPreferences: "", staticBio: "" },
        origin: "manual_owner_input",
        updatedAt: null,
      };
      cardPreview = null;
      cardStatusLine.className = "p3-status";
      cardStatusLine.textContent = "Cleared staged Cloud Profile Card fields and reset to OFF.";
      renderCard();
      return;
    }
    clearCardBtn.disabled = true;
    try {
      const res = await cardApi.clear();
      if (res.state) cardState = res.state;
      else {
        cardState = {
          version: 1,
          enabled: false,
          fields: { displayName: "", tonePreferences: "", displayPreferences: "", staticBio: "" },
          origin: "manual_owner_input",
          updatedAt: null,
        };
      }
      cardPreview = res.preview;
      cardStatusLine.className = "p3-status p3-status-ok";
      cardStatusLine.textContent = "Cleared sealed Cloud Profile Card and switched OFF.";
    } catch (err: unknown) {
      cardStatusLine.className = "p3-status p3-status-error";
      cardStatusLine.textContent = errorMessage(err, "Could not clear Cloud Profile Card.");
    } finally {
      clearCardBtn.disabled = encryptionLocked;
      renderCard();
    }
  };

  const applyCascadeChange = async (): Promise<void> => {
    if (encryptionLocked) {
      cascadeStatusLine.className = "p3-status p3-status-error";
      cascadeStatusLine.textContent = "Cannot modify cascade settings while data vault is locked.";
      renderCascade();
      return;
    }
    const nextEnabled = cascadeToggle.checked;
    const rawMode = modeSelect.value as CascadeFailoverMode;
    const nextMode: CascadeFailoverMode = !nextEnabled
      ? "local-only"
      : rawMode === "local-only"
        ? "small-to-large"
        : rawMode;
    const nextThreshold = Math.max(0.5, Math.min(0.95, Number(thresholdInput.value) || 0.72));

    cascadeStatus = {
      ...cascadeStatus,
      enabled: nextEnabled,
      mode: nextMode,
      confidenceThreshold: nextThreshold,
    };

    try {
      const updatedView = await bridge.save({ tier10: { modelCascade: nextEnabled } });
      options.onViewUpdated?.(updatedView);
      if (cascadeApi) {
        const fresh = await cascadeApi.configure({
          enabled: nextEnabled,
          mode: nextMode,
          confidenceThreshold: nextThreshold,
        });
        if (fresh) cascadeStatus = fresh;
      }
      cascadeStatusLine.className = "p3-status p3-status-ok";
      cascadeStatusLine.textContent = nextEnabled
        ? `Cascade enabled (${nextMode}, threshold ${nextThreshold.toFixed(2)}).`
        : "Cascade disabled — staying on local brain.";
    } catch (err: unknown) {
      cascadeStatusLine.className = "p3-status p3-status-error";
      cascadeStatusLine.textContent = errorMessage(err, "Could not save cascade settings.");
    } finally {
      renderCascade();
    }
  };

  const applyManagedLlamaChange = async (): Promise<void> => {
    if (encryptionLocked) {
      llamaStatusLine.className = "p3-status p3-status-error";
      llamaStatusLine.textContent = "Cannot modify managed llama-server while data vault is locked.";
      renderLlama();
      return;
    }
    const desired = llamaToggle.checked;
    if (llamaApi) {
      llamaToggle.disabled = true;
      try {
        const fresh = await llamaApi.configure({ enabled: desired });
        if (fresh) llamaStatus = fresh;
        llamaStatusLine.className = "p3-status p3-status-ok";
        llamaStatusLine.textContent = desired
          ? "Managed loopback llama-server enabled (127.0.0.1 only)."
          : "Managed loopback llama-server disabled.";
      } catch (err: unknown) {
        llamaToggle.checked = !desired;
        llamaStatusLine.className = "p3-status p3-status-error";
        llamaStatusLine.textContent = errorMessage(err, "Could not update managed llama-server.");
      } finally {
        llamaToggle.disabled = encryptionLocked;
        renderLlama();
      }
      return;
    }
    llamaStatusLine.className = "p3-status p3-status-warn";
    llamaStatusLine.textContent = desired
      ? "Opt-in noted (connect managedLlamaServer bridge hook to start loopback unified LLM+Vision server)."
      : "Managed loopback llama-server off.";
    renderLlama();
  };

  // Wire all interactive handlers (guarantees zero unwired controls in settingsPageWiring.test.ts).
  const onCardFieldInput = (): void => {
    cardState = {
      ...cardState,
      enabled: enableCheckbox.checked,
      fields: {
        displayName: nameInput.value,
        tonePreferences: toneInput.value,
        displayPreferences: prefsInput.value,
        staticBio: bioInput.value,
      },
    };
  };
  enableCheckbox.addEventListener("change", onCardFieldInput);
  nameInput.addEventListener("input", onCardFieldInput);
  toneInput.addEventListener("input", onCardFieldInput);
  prefsInput.addEventListener("input", onCardFieldInput);
  bioInput.addEventListener("input", onCardFieldInput);

  cardForm.addEventListener("submit", (event) => {
    event.preventDefault();
    void saveCard();
  });
  clearCardBtn.addEventListener("click", () => {
    void clearCard();
  });
  refreshCardBtn.addEventListener("click", () => {
    void refresh();
  });

  cascadeToggle.addEventListener("change", () => {
    if (cascadeToggle.checked && modeSelect.value === "local-only") {
      modeSelect.value = "small-to-large";
    } else if (!cascadeToggle.checked) {
      modeSelect.value = "local-only";
    }
    void applyCascadeChange();
  });
  modeSelect.addEventListener("change", () => {
    cascadeToggle.checked = modeSelect.value !== "local-only";
    void applyCascadeChange();
  });
  thresholdInput.addEventListener("input", () => {
    const val = Number(thresholdInput.value) || 0.72;
    thresholdTitle.textContent = `Confidence threshold: ${val.toFixed(2)}`;
  });
  thresholdInput.addEventListener("change", () => {
    void applyCascadeChange();
  });

  llamaToggle.addEventListener("change", () => {
    void applyManagedLlamaChange();
  });

  const syncView = (view: SettingsView): void => {
    encryptionLocked = view.encryption?.locked === true;
    inferenceScopeLabel = view.inference?.scope ?? "local";
    yieldToGames = view.yieldToGames;
    llamaBinaryReady = view.vision?.binaryFound === true;
    llamaMmprojReady = view.vision?.mmprojReady === true;

    const vramBytes = view.vramRecommendation?.snapshot?.totalVramBytes ?? null;
    if (typeof vramBytes === "number" && Number.isFinite(vramBytes) && vramBytes > 0) {
      totalVramGb = vramBytes / (1024 ** 3);
    }
    vramTierLabel =
      view.vramRecommendation?.recommendation?.tier ??
      view.hardware?.vramBudgetProfile ??
      "auto";

    const cascadeOn = view.tier10?.modelCascade === true;
    cascadeStatus = {
      ...cascadeStatus,
      enabled: cascadeOn,
      mode: cascadeOn
        ? cascadeStatus.mode === "local-only"
          ? "small-to-large"
          : cascadeStatus.mode
        : "local-only",
      vramGuardActive: totalVramGb !== null && totalVramGb <= 16,
    };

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

export function mountCloudCascadePanelById(
  bridge: SettingsBridge,
  options: CloudCascadePanelOptions = {},
): CloudCascadePanelHandle | null {
  const root = document.getElementById(CLOUD_CASCADE_ROOT_ID);
  if (!root) return null;
  return mountCloudCascadePanel(root, bridge, options);
}
