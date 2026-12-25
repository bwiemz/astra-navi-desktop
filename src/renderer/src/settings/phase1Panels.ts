import type {
  CommunityAnpackInstallView,
  DailyRitualsStatusView,
  SettingsBridge,
  SettingsView,
} from "../../../shared/settings.ts";
import type { DoctorReport } from "../../../core/doctorFix.ts";
import type {
  CallHushingState,
  ExpressiveGpuTtsEngine,
  ExpressiveGpuTtsMode,
  ExpressiveGpuTtsStatus,
  LiveRoomCalibrationView,
  MicHotplugState,
  PipeWireAecStatusView,
} from "../../../shared/nativeVoiceIpc.ts";
import { ipcErrorText } from "./errorWords.ts";
import { mountVoiceStudioPanel } from "./voiceStudioPanel.ts";

/**
 * Panels that build themselves into a mount anchor, with `textContent` only:
 * - `#daily-rituals-root`: small rituals and her scrapbook
 * - `#memory-forget-quick-root`: forget the last hour, or today
 * - `#anpack-importer-root`: add a checked, data-only `.anpack` pack
 * - `#doctor-status-root`: the read-only report of `astra doctor`
 * - `#voice-live-root`, `#voice-technical-root`: microphone; echo cancelling and graphics card voice
 * - `#audio-calibration-root`: the raw audio numbers for developers
 */

function makeEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

export function mountDailyRitualsPanel(bridge: SettingsBridge): void {
  const root = document.getElementById("daily-rituals-root");
  if (!root || !bridge.getDailyRituals) return;
  root.replaceChildren();

  const card = makeEl("div", "cc-phase1-card");
  const meta = makeEl(
    "p",
    "cc-phase1-note",
    "Things she says by herself, each at most once a day. All of them are off until you turn them on.",
  );
  const togglesWrap = makeEl("div", "cc-phase1-toggles");

  const makeToggle = (
    id: string,
    labelText: string,
    key:
      | "morningHelloEnabled"
      | "eodWrapUpEnabled"
      | "milestoneCallbacksEnabled"
      | "gameLullBanterEnabled",
  ): { label: HTMLLabelElement; input: HTMLInputElement } => {
    const label = makeEl("label", "cc-phase1-toggle");
    const input = makeEl("input");
    input.type = "checkbox";
    input.id = id;
    const span = makeEl("span", undefined, labelText);
    label.append(input, span);
    input.addEventListener("change", () => {
      if (!bridge.configureDailyRituals) return;
      input.disabled = true;
      void bridge
        .configureDailyRituals({ [key]: input.checked })
        .then(render)
        .catch(() => undefined)
        .finally(() => {
          input.disabled = false;
        });
    });
    return { label, input };
  };

  const morning = makeToggle("ritual-morning-hello", "Say hello in the morning", "morningHelloEnabled");
  const eod = makeToggle("ritual-eod-wrapup", "Look back on the day in the evening", "eodWrapUpEnabled");
  const milestones = makeToggle(
    "ritual-milestones",
    "Remember round days, like day 100",
    "milestoneCallbacksEnabled",
  );
  const gameBanter = makeToggle(
    "ritual-game-lull",
    "Chat in quiet moments of a game, only over a headset",
    "gameLullBanterEnabled",
  );
  togglesWrap.append(morning.label, eod.label, milestones.label, gameBanter.label);

  const summary = makeEl("p", "cc-phase1-status");
  const scrapbookList = makeEl("ul", "cc-phase1-list");
  const clearBtn = makeEl("button", "quiet", "Empty her scrapbook");
  clearBtn.type = "button";
  clearBtn.id = "ritual-scrapbook-clear";
  clearBtn.addEventListener("click", () => {
    if (!bridge.clearScrapbook) return;
    clearBtn.disabled = true;
    void bridge
      .clearScrapbook()
      .then(render)
      .catch(() => undefined)
      .finally(() => {
        clearBtn.disabled = false;
      });
  });

  const render = (view: DailyRitualsStatusView): void => {
    morning.input.checked = view.config.morningHelloEnabled;
    eod.input.checked = view.config.eodWrapUpEnabled;
    milestones.input.checked = view.config.milestoneCallbacksEnabled;
    gameBanter.input.checked = view.config.gameLullBanterEnabled;
    summary.textContent = [
      `Day ${view.daysTogether} together`,
      view.openLoopsCount === 1
        ? "1 thing you left open"
        : `${view.openLoopsCount} things you left open`,
      view.scrapbook.length === 1
        ? "1 moment in her scrapbook"
        : `${view.scrapbook.length} moments in her scrapbook`,
    ].join(", ");
    scrapbookList.replaceChildren();
    if (view.scrapbook.length === 0) {
      scrapbookList.append(makeEl("li", "cc-phase1-empty", "Her scrapbook is still empty."));
    } else {
      for (const entry of view.scrapbook.slice(0, 12)) {
        const li = makeEl("li", "cc-phase1-item");
        const text = makeEl(
          "span",
          "cc-phase1-item-text",
          `[${entry.date}] ${entry.title}: ${entry.summary}`,
        );
        const del = makeEl("button", "quiet", "Delete");
        del.type = "button";
        del.addEventListener("click", () => {
          if (!bridge.deleteScrapbookEntry) return;
          del.disabled = true;
          void bridge
            .deleteScrapbookEntry(entry.id)
            .then((res) => render(res.view))
            .catch(() => undefined);
        });
        li.append(text, del);
        scrapbookList.append(li);
      }
    }
    clearBtn.hidden = view.scrapbook.length === 0;
  };

  card.append(meta, togglesWrap, summary, scrapbookList, clearBtn);
  root.append(card);

  void bridge
    .getDailyRituals()
    .then(render)
    .catch(() => {
      summary.textContent = "This could not be read just now.";
    });
}

const forgotten = (count: number): string =>
  count === 0
    ? "There was nothing to forget."
    : `Forgotten: ${count} ${count === 1 ? "moment" : "moments"}.`;

export function mountQuickForgetPanel(bridge: SettingsBridge): void {
  const root = document.getElementById("memory-forget-quick-root");
  if (!root || (!bridge.forgetEpisodicLastHour && !bridge.forgetEpisodicToday)) return;
  root.replaceChildren();

  const row = makeEl("div", "row setting");
  const title = makeEl("span", "what", "Forget what just happened");
  const buttons = makeEl("div", "backup-actions");
  const status = makeEl("span", "why");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");

  const btnHour = makeEl("button", "quiet", "Forget last hour");
  btnHour.type = "button";
  btnHour.id = "memory-forget-last-hour";
  btnHour.addEventListener("click", () => {
    if (!bridge.forgetEpisodicLastHour) return;
    btnHour.disabled = true;
    void bridge
      .forgetEpisodicLastHour(true)
      .then((res) => {
        status.textContent = forgotten(res.deleted);
      })
      .catch(() => {
        status.textContent = "That did not work. Nothing was forgotten.";
      })
      .finally(() => {
        btnHour.disabled = false;
      });
  });

  const btnToday = makeEl("button", "quiet", "Forget today");
  btnToday.type = "button";
  btnToday.id = "memory-forget-today";
  btnToday.addEventListener("click", () => {
    if (!bridge.forgetEpisodicToday) return;
    btnToday.disabled = true;
    void bridge
      .forgetEpisodicToday(true)
      .then((res) => {
        status.textContent = forgotten(res.deleted);
      })
      .catch(() => {
        status.textContent = "That did not work. Nothing was forgotten.";
      })
      .finally(() => {
        btnToday.disabled = false;
      });
  });

  buttons.append(btnHour, btnToday);
  row.append(title, buttons, status);
  root.append(row);
}

export function mountAnpackImporterPanel(bridge: SettingsBridge): void {
  const root = document.getElementById("anpack-importer-root");
  if (!root || !bridge.installCommunityAnpack) return;
  root.replaceChildren();

  const card = makeEl("div", "cc-phase1-card");
  const title = makeEl("h3", "cc-phase1-title", "Packs others made");
  const note = makeEl(
    "p",
    "cc-phase1-note",
    "Looks, voices and themes in one folder (.anpack). Each is checked before it is added, and none of them can run anything. A personality in a pack is set aside and never used by itself.",
  );
  const btn = makeEl("button", "quiet", "Choose a folder…");
  btn.type = "button";
  btn.id = "anpack-import-btn";
  const status = makeEl("p", "cc-phase1-status");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  const violationsList = makeEl("ul", "cc-phase1-list");

  const renderResult = (res: CommunityAnpackInstallView): void => {
    violationsList.replaceChildren();
    if (res.canceled) {
      status.textContent = "Nothing was added.";
      return;
    }
    if (!res.ok) {
      status.textContent = `Blocked .anpack import (${res.violations.length} violation(s)).`;
      for (const v of res.violations) {
        violationsList.append(makeEl("li", "cc-phase1-violation", v));
      }
      return;
    }
    const label = res.packName ?? "pack";
    const flags = [
      res.untrusted ? "untrusted (quarantined)" : "verified",
      res.autoApplyAllowed ? "auto-apply allowed" : "manual review required",
      res.installedDir ? `installed to ${res.installedDir}` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    status.textContent = `Imported "${label}" (${res.kind ?? "data"}): ${flags}`;
  };

  btn.addEventListener("click", () => {
    if (!bridge.installCommunityAnpack) return;
    btn.disabled = true;
    status.textContent = "Checking the pack.";
    void bridge
      .installCommunityAnpack({ sourceKind: "community" })
      .then(renderResult)
      .catch(() => {
        status.textContent = "The pack could not be added.";
      })
      .finally(() => {
        btn.disabled = false;
      });
  });

  card.append(title, note, btn, status, violationsList);
  root.append(card);
}

export function mountDoctorStatusPanel(bridge: SettingsBridge): void {
  const root = document.getElementById("doctor-status-root");
  if (!root || !bridge.getDoctorStatus) return;
  root.replaceChildren();

  const card = makeEl("div", "cc-phase1-card");
  const row = makeEl("div", "cc-phase1-actions");
  const btn = makeEl("button", "quiet", "Run Doctor Check (Read-Only)");
  btn.type = "button";
  btn.id = "doctor-status-run";
  const summary = makeEl("p", "cc-phase1-status");
  const list = makeEl("ul", "cc-phase1-list");

  const renderReport = (report: DoctorReport): void => {
    summary.textContent = `${report.ok ? "Healthy" : "Attention needed"}: ${report.summary.ok} ok, ${report.summary.warn} warning(s), ${report.summary.error} error(s).`;
    list.replaceChildren();
    for (const f of report.findings) {
      const li = makeEl(
        "li",
        `cc-phase1-finding cc-phase1-finding-${f.severity}`,
        `[${f.severity.toUpperCase()}] ${f.title}: ${f.summary}`,
      );
      list.append(li);
    }
  };

  btn.addEventListener("click", () => {
    if (!bridge.getDoctorStatus) return;
    btn.disabled = true;
    summary.textContent = "Running read-only diagnostics…";
    void bridge
      .getDoctorStatus()
      .then(renderReport)
      .catch(() => {
        summary.textContent = "Diagnostics unavailable right now.";
      })
      .finally(() => {
        btn.disabled = false;
      });
  });

  row.append(btn);
  card.append(row, summary, list);
  root.append(card);
}

function normalizeHexPinInput(raw: string): string {
  return raw.replace(/[^0-9a-fA-F]/g, "").toLowerCase();
}

function validateExpressiveVoiceDraft(draft: {
  mode: ExpressiveGpuTtsMode;
  userConsented: boolean;
  endpointUrl: string;
  pinnedCertSha256: string;
}): { ok: boolean; message: string } {
  if (draft.mode === "off") {
    return {
      ok: true,
      message: "Off (default) — using zero-Python CPU Kokoro-82M ONNX (0 MB VRAM).",
    };
  }
  if (!draft.userConsented) {
    return {
      ok: false,
      message: "Explicit R-2 user consent is required before enabling Expressive GPU Voice.",
    };
  }
  const trimmedUrl = draft.endpointUrl.trim();
  if (!trimmedUrl) {
    return {
      ok: false,
      message:
        draft.mode === "local-gpu"
          ? "Enter a loopback endpoint URL (e.g. http://127.0.0.1:9090)."
          : "Enter a private-LAN HTTPS endpoint URL (e.g. https://192.168.1.50:8443).",
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmedUrl);
  } catch {
    return { ok: false, message: "Endpoint URL is invalid." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, message: "Endpoint URL must not embed credentials." };
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  if (draft.mode === "local-gpu") {
    if (!isLoopback) {
      return {
        ok: false,
        message: "Local GPU mode permits loopback hosts only (127.0.0.1, localhost, or ::1).",
      };
    }
    return {
      ok: true,
      message: "Local >= 16 GB VRAM loopback configuration valid (auto-yields to CPU Kokoro in Game Mode).",
    };
  }
  if (parsed.protocol !== "https:") {
    return {
      ok: false,
      message: "Pinned LAN GPU mode requires HTTPS with a 64-hex SHA-256 certificate pin.",
    };
  }
  const pin = normalizeHexPinInput(draft.pinnedCertSha256);
  if (pin.length !== 64) {
    return {
      ok: false,
      message: `Pinned LAN HTTPS requires a 64-hex SHA-256 DER pin (${pin.length}/64 hex chars entered).`,
    };
  }
  return {
    ok: true,
    message: `Pinned LAN HTTPS configuration valid (SHA-256 ${pin.slice(0, 12)}…).`,
  };
}

function populateMicSelect(select: HTMLSelectElement, state: MicHotplugState | null): void {
  const prevVal = state?.preferred?.preferredDeviceId || "default";
  select.replaceChildren();
  const def = makeEl("option", undefined, "System default");
  def.value = "default";
  select.append(def);
  for (const dev of state?.devices ?? []) {
    if (!dev.deviceId || dev.deviceId === "default") continue;
    const opt = makeEl("option", undefined, dev.label || dev.deviceId);
    opt.value = dev.deviceId;
    select.append(opt);
  }
  select.value = prevVal;
}

export interface Phase1ControlCenterOptions {
  onViewUpdated?: (view: SettingsView) => void;
}

export interface Phase1ControlCenterHandle {
  syncView(view: SettingsView): void;
}

/**
 * Her ears and a voice of the graphics card. Choosing the microphone belongs to everyone and
 * goes into `#voice-live-root`; echo cancelling, the graphics card voice and the voice studio go
 * into `#voice-technical-root`, or below the microphone where a page has no such place.
 */
export function mountVoiceSectionPanel(
  bridge: SettingsBridge,
  options?: Phase1ControlCenterOptions,
): { syncView(view: SettingsView): void } {
  const host = document.getElementById("voice-live-root") ?? document.getElementById("sec-voice");
  if (!host) return { syncView: () => undefined };
  const technicalHost = document.getElementById("voice-technical-root") ?? host;
  for (const existing of document.querySelectorAll("[data-p4-voice-panel]")) existing.remove();

  const wrapper = makeEl("div", "cc-phase1-card");
  wrapper.setAttribute("data-p4-voice-panel", "true");
  const technical = makeEl("div", "cc-phase1-card");
  technical.setAttribute("data-p4-voice-panel", "true");

  // --- Sub-panel A: User-Facing Live-Room Voice Calibration & Mic Selection ---
  const calNote = makeEl(
    "p",
    "cc-phase1-note",
    "The microphone she hears you with. She stays quiet by herself while you are in a call.",
  );
  const echoTitle = makeEl("h3", "cc-phase1-title", "Echo cancelling");

  const micRow = makeEl("div", "cc-phase1-actions");
  const micLabel = makeEl("label", undefined, "Microphone ");
  const micSelect = makeEl("select");
  micSelect.id = "voice-live-mic-select";
  const defaultOpt = makeEl("option", undefined, "System default");
  defaultOpt.value = "default";
  micSelect.append(defaultOpt);
  micLabel.append(micSelect);

  const calibrateBtn = makeEl("button", "quiet", "Check it");
  calibrateBtn.type = "button";
  calibrateBtn.id = "voice-room-calibration-btn";

  const aec3CalibrateBtn = makeEl("button", "quiet", "Run AEC3 Live-Room Calibration");
  aec3CalibrateBtn.type = "button";
  aec3CalibrateBtn.id = "voice-aec3-calibrate-btn";

  const pipewireAecBtn = makeEl("button", "quiet", "Toggle PipeWire WebRTC AEC");
  pipewireAecBtn.type = "button";
  pipewireAecBtn.id = "voice-pipewire-aec-toggle-btn";
  micRow.append(micLabel, calibrateBtn);
  const echoRow = makeEl("div", "cc-phase1-actions");
  echoRow.append(aec3CalibrateBtn, pipewireAecBtn);

  const roomStatus = makeEl("p", "cc-phase1-status");
  roomStatus.setAttribute("role", "status");
  roomStatus.setAttribute("aria-live", "polite");
  const aecCalibrationLine = makeEl(
    "p",
    "cc-phase1-status",
    "AEC3 / PipeWire canonical echo cancellation: standby.",
  );
  aecCalibrationLine.id = "voice-aec3-calibration-status";
  aecCalibrationLine.setAttribute("role", "status");
  aecCalibrationLine.setAttribute("aria-live", "polite");
  const callSummary = makeEl("p", "cc-phase1-status");

  // --- Sub-panel B: User-Facing Optional Expressive GPU Voice Controls ---
  const gpuTitle = makeEl("h3", "cc-phase1-title", "Expressive GPU Voice (Optional)");
  const gpuNote = makeEl(
    "p",
    "cc-phase1-note",
    "Off by default (zero Python, zero network). Opt into >= 16 GB local GPU TTS or a TLS-pinned private-LAN server; automatically falls back to CPU Kokoro-82M in Game Mode or low VRAM.",
  );

  const modeRow = makeEl("div", "cc-phase1-actions");
  const modeLabel = makeEl("label", undefined, "Expressive voice mode: ");
  const modeSelect = makeEl("select");
  modeSelect.id = "voice-expressive-mode";
  const modes: readonly { value: ExpressiveGpuTtsMode; label: string }[] = [
    { value: "off", label: "Off — CPU Kokoro-82M (default)" },
    { value: "local-gpu", label: "Local GPU (>= 16 GB VRAM loopback)" },
    { value: "lan-pinned", label: "Pinned LAN HTTPS Server" },
  ];
  for (const m of modes) {
    const opt = makeEl("option", undefined, m.label);
    opt.value = m.value;
    modeSelect.append(opt);
  }
  modeLabel.append(modeSelect);

  const engineLabel = makeEl("label", "cc-phase1-toggle");
  engineLabel.append(makeEl("span", undefined, "Engine: "));
  const engineSelect = makeEl("select");
  engineSelect.id = "voice-expressive-engine";
  const engines: readonly { value: ExpressiveGpuTtsEngine; label: string }[] = [
    { value: "qwen3-tts", label: "Qwen3-TTS-0.6B (Apache-2.0 Expressive GPU)" },
    { value: "chatterbox-turbo", label: "Chatterbox Turbo (MIT Opt-In Expressive GPU)" },
    { value: "kokoro-gpu", label: "Kokoro GPU (Apache-2.0)" },
    { value: "openai-audio-wav", label: "OpenAI-Compatible Audio Endpoint" },
  ];
  for (const e of engines) {
    const opt = makeEl("option", undefined, e.label);
    opt.value = e.value;
    engineSelect.append(opt);
  }
  engineLabel.append(engineSelect);

  const consentLabel = makeEl("label", "cc-phase1-toggle");
  const consentInput = makeEl("input");
  consentInput.type = "checkbox";
  consentInput.id = "voice-expressive-consent";
  const consentSpan = makeEl("span", undefined, "Allow Expressive GPU Voice (explicit R-2 opt-in)");
  consentLabel.append(consentInput, consentSpan);
  modeRow.append(modeLabel);

  const fieldsWrap = makeEl("div", "cc-phase1-toggles");
  const endpointLabel = makeEl("label", "cc-phase1-toggle");
  const endpointText = makeEl("span", undefined, "Endpoint URL: ");
  const endpointInput = makeEl("input");
  endpointInput.type = "text";
  endpointInput.id = "voice-expressive-endpoint";
  endpointInput.placeholder = "http://127.0.0.1:9090 or https://192.168.1.50:8443";
  endpointInput.autocomplete = "off";
  endpointLabel.append(endpointText, endpointInput);

  const pinLabel = makeEl("label", "cc-phase1-toggle");
  const pinText = makeEl("span", undefined, "LAN TLS SHA-256 pin: ");
  const pinInput = makeEl("input");
  pinInput.type = "text";
  pinInput.id = "voice-expressive-pin";
  pinInput.placeholder = "64-hex DER SHA-256 certificate pin (LAN mode)";
  pinInput.autocomplete = "off";
  pinLabel.append(pinText, pinInput);

  const tokenLabel = makeEl("label", "cc-phase1-toggle");
  const tokenText = makeEl("span", undefined, "Auth token (optional, write-only): ");
  const tokenInput = makeEl("input");
  tokenInput.type = "password";
  tokenInput.id = "voice-expressive-token";
  tokenInput.placeholder = "Optional bearer auth token (write-only)";
  tokenInput.autocomplete = "off";
  tokenLabel.append(tokenText, tokenInput);

  const clearTokenLabel = makeEl("label", "cc-phase1-toggle");
  const clearTokenInput = makeEl("input");
  clearTokenInput.type = "checkbox";
  clearTokenInput.id = "voice-expressive-clear-token";
  const clearTokenSpan = makeEl("span", undefined, "Clear saved auth token on save");
  clearTokenLabel.append(clearTokenInput, clearTokenSpan);

  fieldsWrap.append(engineLabel, consentLabel, endpointLabel, pinLabel, tokenLabel, clearTokenLabel);

  const gpuActions = makeEl("div", "cc-phase1-actions");
  const saveGpuBtn = makeEl("button", undefined, "Save Expressive Voice");
  saveGpuBtn.type = "button";
  saveGpuBtn.id = "voice-expressive-save";
  const checkGpuBtn = makeEl("button", "quiet", "Validate & Refresh Voice Status");
  checkGpuBtn.type = "button";
  checkGpuBtn.id = "voice-expressive-refresh";
  gpuActions.append(saveGpuBtn, checkGpuBtn);

  const gpuStatusLine = makeEl(
    "p",
    "cc-phase1-status",
    "Expressive GPU Voice: off (CPU Kokoro-82M active, 0 MB VRAM).",
  );
  gpuStatusLine.setAttribute("role", "status");
  gpuStatusLine.setAttribute("aria-live", "polite");

  let draftDirty = false;
  let hydratedFromView = false;
  let hasSavedToken = false;

  const updateFieldVisibility = (): void => {
    const mode = (modeSelect.value as ExpressiveGpuTtsMode) || "off";
    pinLabel.hidden = mode !== "lan-pinned";
    endpointLabel.hidden = mode === "off";
    tokenLabel.hidden = mode === "off";
    clearTokenLabel.hidden = mode === "off" || !hasSavedToken;
    tokenInput.placeholder = hasSavedToken
      ? "Saved token sealed (leave blank to keep)"
      : "Optional bearer auth token (write-only)";
  };

  const syncDraftFeedback = (): { ok: boolean; message: string } => {
    updateFieldVisibility();
    const mode = (modeSelect.value as ExpressiveGpuTtsMode) || "off";
    const check = validateExpressiveVoiceDraft({
      mode,
      userConsented: consentInput.checked,
      endpointUrl: endpointInput.value,
      pinnedCertSha256: pinInput.value,
    });
    gpuStatusLine.textContent = check.ok ? check.message : `Not active: ${check.message}`;
    return check;
  };

  const applySavedView = (view: SettingsView, force = false): void => {
    const saved = view.expressiveGpuTts;
    if (!saved) return;
    hasSavedToken = Boolean(saved.hasAuthToken);
    if (draftDirty && !force) {
      updateFieldVisibility();
      return;
    }
    modeSelect.value = saved.mode;
    engineSelect.value = saved.engine ?? "qwen3-tts";
    consentInput.checked = saved.userConsented;
    endpointInput.value = saved.endpointUrl;
    pinInput.value = saved.pinnedCertSha256;
    tokenInput.value = "";
    clearTokenInput.checked = false;
    hydratedFromView = true;
    updateFieldVisibility();
  };

  const renderMicSummary = (state: MicHotplugState | null): void => {
    populateMicSelect(micSelect, state);
    if (!state) {
      roomStatus.textContent = "Her ears are not open yet. They open when you talk to her.";
      return;
    }
    const label = state.activeLabel ?? "the one your system uses";
    roomStatus.textContent = state.usingFallbackDefault
      ? `The microphone you chose is not connected. She hears you with ${label} meanwhile.`
      : `She hears you with ${label}.`;
  };

  const renderCallSummary = (state: CallHushingState | null): void => {
    if (!state) {
      callSummary.textContent = "";
      return;
    }
    callSummary.textContent = state.active
      ? `You are in a call${state.appName ? ` (${state.appName})` : ""}, so she says nothing by herself.`
      : "You are not in a call.";
  };

  const describeBackendStatus = (status: ExpressiveGpuTtsStatus | null): string => {
    if (!status) {
      return "Expressive GPU Voice: off (built-in CPU Kokoro-82M active, 0 MB VRAM).";
    }
    if (status.activeBackend === "expressive-gpu") {
      const pinNote = status.tlsPinned ? ` · TLS pinned (${status.pinPrefix ?? "sha256"}…)` : "";
      return `Expressive GPU Voice ACTIVE (${status.mode}, ${status.engine}${pinNote}).`;
    }
    const tierNote = status.vramTier ? ` · GPU tier ${status.vramTier}` : "";
    return `CPU Kokoro-82M active (${status.lastFallbackReason}${tierNote}).`;
  };

  const renderExpressiveSummary = (
    status: ExpressiveGpuTtsStatus | null,
    allowInitialHydrate = false,
  ): void => {
    if (allowInitialHydrate && !draftDirty && !hydratedFromView && status) {
      modeSelect.value = status.mode;
      consentInput.checked = status.userConsented;
      updateFieldVisibility();
    }
    const backendText = describeBackendStatus(status);
    if (draftDirty) {
      const mode = (modeSelect.value as ExpressiveGpuTtsMode) || "off";
      const check = validateExpressiveVoiceDraft({
        mode,
        userConsented: consentInput.checked,
        endpointUrl: endpointInput.value,
        pinnedCertSha256: pinInput.value,
      });
      gpuStatusLine.textContent = check.ok
        ? `${check.message} · Live: ${backendText} (unsaved changes)`
        : `Not active: ${check.message} · Live: ${backendText}`;
      return;
    }
    gpuStatusLine.textContent = backendText;
  };

  let lastMicValue = micSelect.value;
  micSelect.addEventListener("focus", () => {
    lastMicValue = micSelect.value;
  });
  micSelect.addEventListener("change", () => {
    if (!bridge.selectMicDevice) return;
    const prevValue = lastMicValue;
    const nextValue = micSelect.value;
    const selectedOpt = micSelect.selectedOptions[0];
    micSelect.disabled = true;
    void bridge
      .selectMicDevice({
        preferredDeviceId: nextValue || "default",
        preferredLabel: selectedOpt?.textContent ?? undefined,
      })
      .then((res) => {
        if (res && typeof res === "object" && "ok" in res && res.ok === false) {
          micSelect.value = prevValue;
          roomStatus.textContent = "She cannot use this microphone. The one before stays.";
          return;
        }
        lastMicValue = nextValue;
        roomStatus.textContent = `She hears you with ${selectedOpt?.textContent ?? nextValue} now.`;
      })
      .catch((err: unknown) => {
        micSelect.value = prevValue;
        roomStatus.textContent = ipcErrorText(err, "She cannot use this microphone. The one before stays.");
      })
      .finally(() => {
        micSelect.disabled = false;
      });
  });

  const onDraftChange = (): void => {
    draftDirty = true;
    syncDraftFeedback();
  };

  modeSelect.addEventListener("change", onDraftChange);
  engineSelect.addEventListener("change", onDraftChange);
  consentInput.addEventListener("change", onDraftChange);
  endpointInput.addEventListener("input", onDraftChange);
  pinInput.addEventListener("input", onDraftChange);
  tokenInput.addEventListener("input", () => {
    draftDirty = true;
    if (tokenInput.value.trim().length > 0) clearTokenInput.checked = false;
  });
  clearTokenInput.addEventListener("change", () => {
    draftDirty = true;
    if (clearTokenInput.checked) tokenInput.value = "";
  });

  let pipewireAecEnabled = false;

  const renderPipeWireAecStatus = (status: PipeWireAecStatusView | null): void => {
    if (!status) return;
    pipewireAecEnabled = status.enabled;
    pipewireAecBtn.textContent = status.enabled
      ? "Disable PipeWire WebRTC AEC"
      : "Enable PipeWire WebRTC AEC";
    aecCalibrationLine.textContent = status.message;
  };

  const renderCalibrationSummary = (report: LiveRoomCalibrationView): void => {
    const readyText = report.bargeInReady ? "Barge-in READY" : "Needs AEC";
    aecCalibrationLine.textContent = `AEC3 Calibration (${readyText}, ${report.couplingStatus}): AEC3 ERLE ${report.aec3ErleDb.toFixed(1)} dB · lag ${report.estimatedLagMs.toFixed(1)} ms · wake pass ${(report.wakePassRate * 100).toFixed(0)}%.`;
  };

  const refreshAll = (allowInitialHydrate = false): void => {
    void Promise.resolve(bridge.getMicHotplugState?.())
      .then((state) => renderMicSummary(state ?? null))
      .catch(() => undefined);
    void Promise.resolve(bridge.getCallHushingState?.())
      .then((state) => renderCallSummary(state ?? null))
      .catch(() => undefined);
    void Promise.resolve(bridge.getExpressiveTtsStatus?.())
      .then((status) => renderExpressiveSummary(status ?? null, allowInitialHydrate))
      .catch(() => undefined);
    void Promise.resolve(bridge.getPipeWireAecStatus?.())
      .then((status) => renderPipeWireAecStatus(status ?? null))
      .catch(() => undefined);
  };

  calibrateBtn.addEventListener("click", () => {
    roomStatus.textContent = "One moment.";
    refreshAll(false);
  });

  aec3CalibrateBtn.addEventListener("click", () => {
    if (!bridge.runLiveRoomCalibration) {
      aecCalibrationLine.textContent =
        "Live-room AEC3 calibration runs when connected to the desktop voice controller.";
      return;
    }
    aec3CalibrateBtn.disabled = true;
    aecCalibrationLine.textContent = "Running Polyphase FIR + AEC3 live-room calibration…";
    void bridge
      .runLiveRoomCalibration()
      .then((report) => renderCalibrationSummary(report))
      .catch((err: unknown) => {
        aecCalibrationLine.textContent = `Calibration failed: ${err instanceof Error ? err.message : String(err)}`;
      })
      .finally(() => {
        aec3CalibrateBtn.disabled = false;
      });
  });

  pipewireAecBtn.addEventListener("click", () => {
    if (!bridge.togglePipeWireAec) {
      aecCalibrationLine.textContent = "PipeWire AEC toggle IPC is unavailable in this session.";
      return;
    }
    pipewireAecBtn.disabled = true;
    const nextEnabled = !pipewireAecEnabled;
    aecCalibrationLine.textContent = nextEnabled
      ? "Enabling canonical PipeWire WebRTC AEC…"
      : "Disabling canonical PipeWire WebRTC AEC…";
    void bridge
      .togglePipeWireAec({ enabled: nextEnabled })
      .then((status) => renderPipeWireAecStatus(status))
      .catch((err: unknown) => {
        aecCalibrationLine.textContent = `PipeWire AEC toggle failed: ${err instanceof Error ? err.message : String(err)}`;
      })
      .finally(() => {
        pipewireAecBtn.disabled = false;
      });
  });

  saveGpuBtn.addEventListener("click", () => {
    const check = syncDraftFeedback();
    if (!check.ok) {
      gpuStatusLine.textContent = `Not saved: ${check.message}`;
      return;
    }
    const mode = (modeSelect.value as ExpressiveGpuTtsMode) || "off";
    const tokenVal = tokenInput.value.trim();
    saveGpuBtn.disabled = true;
    gpuStatusLine.textContent = "Saving Expressive GPU Voice settings…";
    void bridge
      .save({
        expressiveGpuTts: {
          enabled: mode !== "off",
          userConsented: consentInput.checked,
          mode,
          engine: (engineSelect.value as ExpressiveGpuTtsEngine) || "qwen3-tts",
          endpointUrl: endpointInput.value.trim(),
          pinnedCertSha256: pinInput.value.trim(),
          ...(tokenVal.length > 0 ? { authToken: tokenVal } : {}),
          ...(clearTokenInput.checked ? { clearAuthToken: true } : {}),
        },
      })
      .then((fresh) => {
        draftDirty = false;
        applySavedView(fresh, true);
        options?.onViewUpdated?.(fresh);
        gpuStatusLine.textContent =
          mode === "off"
            ? "Saved: Expressive GPU Voice off (CPU Kokoro-82M active)."
            : `Saved Expressive GPU Voice (${mode}).`;
        void Promise.resolve(bridge.getExpressiveTtsStatus?.())
          .then((status) => {
            if (status && !draftDirty) renderExpressiveSummary(status, false);
          })
          .catch(() => undefined);
      })
      .catch((error: unknown) => {
        const msg =
          error instanceof Error && error.message.trim()
            ? error.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, "").trim()
            : "Could not save Expressive GPU Voice settings.";
        gpuStatusLine.textContent = `Save failed: ${msg}`;
      })
      .finally(() => {
        saveGpuBtn.disabled = false;
      });
  });

  checkGpuBtn.addEventListener("click", () => {
    syncDraftFeedback();
    void Promise.resolve(bridge.getExpressiveTtsStatus?.())
      .then((status) => {
        renderExpressiveSummary(status ?? null, false);
      })
      .catch(() => undefined);
  });

  updateFieldVisibility();

  wrapper.append(calNote, micRow, roomStatus, callSummary);
  technical.append(
    echoTitle,
    echoRow,
    aecCalibrationLine,
    gpuTitle,
    gpuNote,
    modeRow,
    fieldsWrap,
    gpuActions,
    gpuStatusLine,
  );
  mountVoiceStudioPanel(technical, bridge);
  host.append(wrapper);
  technicalHost.append(technical);

  if (bridge.getMicHotplugState || bridge.getCallHushingState || bridge.getExpressiveTtsStatus) {
    refreshAll(true);
  }

  return {
    syncView: (view: SettingsView): void => {
      applySavedView(view, false);
    },
  };
}

export function mountAudioCalibrationPanel(bridge: SettingsBridge): void {
  const root = document.getElementById("audio-calibration-root");
  if (
    !root ||
    (!bridge.getMicHotplugState && !bridge.getCallHushingState && !bridge.getExpressiveTtsStatus)
  ) {
    return;
  }
  root.replaceChildren();

  const card = makeEl("div", "cc-phase1-card");
  const title = makeEl("h3", "cc-phase1-title", "Developer Audio Calibration, ERLE & X-Ray Telemetry");
  const micRow = makeEl("div", "cc-phase1-actions");
  const micLabel = makeEl("label", undefined, "Microphone input: ");
  const micSelect = makeEl("select");
  micSelect.id = "audio-mic-device-select";
  const defaultOpt = makeEl("option", undefined, "System default");
  defaultOpt.value = "default";
  micSelect.append(defaultOpt);
  micLabel.append(micSelect);
  const refreshBtn = makeEl("button", "quiet", "Refresh audio telemetry");
  refreshBtn.type = "button";
  micRow.append(micLabel, refreshBtn);

  const micLine = makeEl("p", "cc-phase1-status");
  const callLine = makeEl("p", "cc-phase1-status");
  const aecLine = makeEl(
    "p",
    "cc-phase1-status",
    "AEC / Endpointing Telemetry: single-AudioContext WebRTC APM · AudioWorklet ring (10ms jitter / 5ms OLA) · Smart Turn v3 (180ms fast-commit / 1400ms hesitation hold)",
  );
  const ttsLine = makeEl("p", "cc-phase1-status");

  const renderMic = (state: MicHotplugState | null): void => {
    populateMicSelect(micSelect, state);
    if (!state) {
      micLine.textContent = "Mic hot-plug: idle";
      return;
    }
    micLine.textContent = `Mic (${state.status}, reason=${state.lastReason}, reconnects=${state.reconnectAttempts}): ${state.activeLabel ?? "default"}${state.usingFallbackDefault ? " [fallback]" : ""}`;
  };

  const renderCall = (state: CallHushingState | null): void => {
    if (!state) {
      callLine.textContent = "Call-hushing: standby";
      return;
    }
    callLine.textContent = state.active
      ? `Call-hushing ACTIVE (${state.source}, streams=${state.streamCount}${state.appName ? `: ${state.appName}` : ""})`
      : `Call-hushing: clear (phase=${state.phase}, streams=${state.streamCount})`;
  };

  const renderTts = (status: ExpressiveGpuTtsStatus | null): void => {
    if (!status) {
      ttsLine.textContent = "Expressive GPU TTS: off (CPU Kokoro-82M active)";
      return;
    }
    const latency = status.lastLatencyMs !== null ? `, latency=${status.lastLatencyMs}ms` : "";
    const pin = status.tlsPinned ? `, pin=${status.pinPrefix ?? "sha256"}` : "";
    ttsLine.textContent = `Expressive GPU TTS: ${status.activeBackend} (mode=${status.mode}, scope=${status.endpointScope}, tier=${status.vramTier ?? "unknown"}, reason=${status.lastFallbackReason}${pin}${latency})`;
  };

  let lastDevMicValue = micSelect.value;
  micSelect.addEventListener("focus", () => {
    lastDevMicValue = micSelect.value;
  });
  micSelect.addEventListener("change", () => {
    if (!bridge.selectMicDevice) return;
    const prevValue = lastDevMicValue;
    const nextValue = micSelect.value;
    const selectedOpt = micSelect.selectedOptions[0];
    micSelect.disabled = true;
    void bridge
      .selectMicDevice({
        preferredDeviceId: nextValue || "default",
        preferredLabel: selectedOpt?.textContent ?? undefined,
      })
      .then((res) => {
        if (res && typeof res === "object" && "ok" in res && res.ok === false) {
          micSelect.value = prevValue;
          micLine.textContent = "Microphone selection rejected.";
          return;
        }
        lastDevMicValue = nextValue;
      })
      .catch((err: unknown) => {
        micSelect.value = prevValue;
        micLine.textContent = `Microphone selection failed: ${err instanceof Error ? err.message : String(err)}`;
      })
      .finally(() => {
        micSelect.disabled = false;
      });
  });

  const refresh = (): void => {
    void Promise.resolve(bridge.getMicHotplugState?.())
      .then((state) => renderMic(state ?? null))
      .catch(() => undefined);
    void Promise.resolve(bridge.getCallHushingState?.())
      .then((state) => renderCall(state ?? null))
      .catch(() => undefined);
    void Promise.resolve(bridge.getExpressiveTtsStatus?.())
      .then((status) => renderTts(status ?? null))
      .catch(() => undefined);
  };

  refreshBtn.addEventListener("click", refresh);
  card.append(title, micRow, micLine, callLine, aecLine, ttsLine);
  root.append(card);
  refresh();
}

export function mountPhase1ControlCenterPanels(
  bridge: SettingsBridge,
  options?: Phase1ControlCenterOptions,
): Phase1ControlCenterHandle {
  mountDailyRitualsPanel(bridge);
  mountQuickForgetPanel(bridge);
  mountAnpackImporterPanel(bridge);
  mountDoctorStatusPanel(bridge);
  const voicePanel = mountVoiceSectionPanel(bridge, options);
  mountAudioCalibrationPanel(bridge);
  return {
    syncView(view: SettingsView): void {
      voicePanel.syncView(view);
    },
  };
}
