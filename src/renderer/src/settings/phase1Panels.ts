import type {
  CommunityAnpackInstallView,
  DailyRitualsStatusView,
  SettingsBridge,
} from "../../../shared/settings.ts";
import type { DoctorReport } from "../../../core/doctorFix.ts";
import type {
  CallHushingState,
  ExpressiveGpuTtsStatus,
  MicHotplugState,
} from "../../../shared/nativeVoiceIpc.ts";

/**
 * Phase 1 Control Center mount panels (`textContent`-only, zero HTML sinks):
 * - `#daily-rituals-root`: opt-in Daily Rituals toggles + encrypted Shared Scrapbook timeline (`S-4`)
 * - `#memory-forget-quick-root`: 1-click "Forget last hour" / "Forget today" episodic purge (`S-2b`)
 * - `#anpack-importer-root`: hardened MIT data-only `.anpack` community pack importer (`T-6a`)
 * - `#doctor-status-root`: read-only `astra doctor` diagnostic report viewer (`R-4b`)
 * - `#audio-calibration-root`: Track 4 USB mic selector / hotplug, call-hushing, & GPU TTS status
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

function mountDailyRitualsPanel(bridge: SettingsBridge): void {
  const root = document.getElementById("daily-rituals-root");
  if (!root || !bridge.getDailyRituals) return;
  root.replaceChildren();

  const card = makeEl("div", "cc-phase1-card");
  const title = makeEl("h3", "cc-phase1-title", "Daily Rituals & Shared Scrapbook");
  const meta = makeEl(
    "p",
    "cc-phase1-note",
    "Opt-in spoken rituals and local-only encrypted milestones. All toggles default OFF.",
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

  const morning = makeToggle("ritual-morning-hello", "Morning hello (once/day)", "morningHelloEnabled");
  const eod = makeToggle("ritual-eod-wrapup", "End-of-day wrap-up (once/day)", "eodWrapUpEnabled");
  const milestones = makeToggle(
    "ritual-milestones",
    "Round-number milestone callbacks",
    "milestoneCallbacksEnabled",
  );
  const gameBanter = makeToggle(
    "ritual-game-lull",
    "Headset-only game-lull banter (never mid-fight)",
    "gameLullBanterEnabled",
  );
  togglesWrap.append(morning.label, eod.label, milestones.label, gameBanter.label);

  const summary = makeEl("p", "cc-phase1-status");
  const scrapbookList = makeEl("ul", "cc-phase1-list");
  const clearBtn = makeEl("button", "secondary", "Clear Scrapbook");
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
    summary.textContent = `Day ${view.daysTogether} together · ${view.openLoopsCount} active open loop(s) · ${view.scrapbook.length} scrapbook entry(ies)`;
    scrapbookList.replaceChildren();
    if (view.scrapbook.length === 0) {
      scrapbookList.append(makeEl("li", "cc-phase1-empty", "No scrapbook entries yet."));
    } else {
      for (const entry of view.scrapbook.slice(0, 12)) {
        const li = makeEl("li", "cc-phase1-item");
        const text = makeEl(
          "span",
          "cc-phase1-item-text",
          `[${entry.date}] ${entry.title}: ${entry.summary}`,
        );
        const del = makeEl("button", "secondary", "Delete");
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

  card.append(title, meta, togglesWrap, summary, scrapbookList, clearBtn);
  root.append(card);

  void bridge
    .getDailyRituals()
    .then(render)
    .catch(() => {
      summary.textContent = "Daily rituals status unavailable right now.";
    });
}

function mountQuickForgetPanel(bridge: SettingsBridge): void {
  const root = document.getElementById("memory-forget-quick-root");
  if (!root || (!bridge.forgetEpisodicLastHour && !bridge.forgetEpisodicToday)) return;
  root.replaceChildren();

  const card = makeEl("div", "cc-phase1-card");
  const title = makeEl("h3", "cc-phase1-title", "Quick Episodic Forget");
  const row = makeEl("div", "cc-phase1-actions");
  const status = makeEl("p", "cc-phase1-status");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");

  const btnHour = makeEl("button", "secondary", "Forget last hour");
  btnHour.type = "button";
  btnHour.id = "memory-forget-last-hour";
  btnHour.addEventListener("click", () => {
    if (!bridge.forgetEpisodicLastHour) return;
    btnHour.disabled = true;
    void bridge
      .forgetEpisodicLastHour(true)
      .then((res) => {
        status.textContent = `Removed ${res.deleted} episode(s) from the last hour.`;
      })
      .catch(() => {
        status.textContent = "Could not forget the last hour.";
      })
      .finally(() => {
        btnHour.disabled = false;
      });
  });

  const btnToday = makeEl("button", "secondary", "Forget today");
  btnToday.type = "button";
  btnToday.id = "memory-forget-today";
  btnToday.addEventListener("click", () => {
    if (!bridge.forgetEpisodicToday) return;
    btnToday.disabled = true;
    void bridge
      .forgetEpisodicToday(true)
      .then((res) => {
        status.textContent = `Removed ${res.deleted} episode(s) from today.`;
      })
      .catch(() => {
        status.textContent = "Could not forget today's episodes.";
      })
      .finally(() => {
        btnToday.disabled = false;
      });
  });

  row.append(btnHour, btnToday);
  card.append(title, row, status);
  root.append(card);
}

function mountAnpackImporterPanel(bridge: SettingsBridge): void {
  const root = document.getElementById("anpack-importer-root");
  if (!root || !bridge.installCommunityAnpack) return;
  root.replaceChildren();

  const card = makeEl("div", "cc-phase1-card");
  const title = makeEl("h3", "cc-phase1-title", "Community .anpack Importer");
  const note = makeEl(
    "p",
    "cc-phase1-note",
    "Audits MIT data-only avatar/voice/theme packs before installing. Persona packs are always quarantined and never auto-applied.",
  );
  const btn = makeEl("button", "secondary", "Import .anpack folder…");
  btn.type = "button";
  btn.id = "anpack-import-btn";
  const status = makeEl("p", "cc-phase1-status");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  const violationsList = makeEl("ul", "cc-phase1-list");

  const renderResult = (res: CommunityAnpackInstallView): void => {
    violationsList.replaceChildren();
    if (res.canceled) {
      status.textContent = "Import canceled.";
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
    status.textContent = "Auditing .anpack folder…";
    void bridge
      .installCommunityAnpack({ sourceKind: "community" })
      .then(renderResult)
      .catch(() => {
        status.textContent = "Could not import .anpack folder.";
      })
      .finally(() => {
        btn.disabled = false;
      });
  });

  card.append(title, note, btn, status, violationsList);
  root.append(card);
}

function mountDoctorStatusPanel(bridge: SettingsBridge): void {
  const root = document.getElementById("doctor-status-root");
  if (!root || !bridge.getDoctorStatus) return;
  root.replaceChildren();

  const card = makeEl("div", "cc-phase1-card");
  const row = makeEl("div", "cc-phase1-actions");
  const btn = makeEl("button", "secondary", "Run Doctor Check (Read-Only)");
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

function mountAudioCalibrationPanel(bridge: SettingsBridge): void {
  const root = document.getElementById("audio-calibration-root");
  if (
    !root ||
    (!bridge.getMicHotplugState && !bridge.getCallHushingState && !bridge.getExpressiveTtsStatus)
  ) {
    return;
  }
  root.replaceChildren();

  const card = makeEl("div", "cc-phase1-card");
  const title = makeEl("h3", "cc-phase1-title", "Native Voice, Mic Hot-Plug & Call-Hushing");
  const micRow = makeEl("div", "cc-phase1-actions");
  const micLabel = makeEl("label", undefined, "Microphone input: ");
  const micSelect = makeEl("select");
  micSelect.id = "audio-mic-device-select";
  const defaultOpt = makeEl("option", undefined, "System default");
  defaultOpt.value = "default";
  micSelect.append(defaultOpt);
  micLabel.append(micSelect);
  const refreshBtn = makeEl("button", "secondary", "Refresh audio status");
  refreshBtn.type = "button";
  micRow.append(micLabel, refreshBtn);

  const micLine = makeEl("p", "cc-phase1-status");
  const callLine = makeEl("p", "cc-phase1-status");
  const ttsLine = makeEl("p", "cc-phase1-status");

  const renderMic = (state: MicHotplugState | null): void => {
    if (!state) {
      micLine.textContent = "Mic hot-plug: idle";
      return;
    }
    const prevVal = state.preferred.preferredDeviceId || "default";
    micSelect.replaceChildren();
    const def = makeEl("option", undefined, "System default");
    def.value = "default";
    micSelect.append(def);
    for (const dev of state.devices) {
      if (!dev.deviceId || dev.deviceId === "default") continue;
      const opt = makeEl("option", undefined, dev.label || dev.deviceId);
      opt.value = dev.deviceId;
      micSelect.append(opt);
    }
    micSelect.value = prevVal;
    micLine.textContent = `Mic (${state.status}): ${state.activeLabel ?? "default"}${state.usingFallbackDefault ? " [fallback]" : ""}`;
  };

  const renderCall = (state: CallHushingState | null): void => {
    if (!state) {
      callLine.textContent = "Call-hushing: standby";
      return;
    }
    callLine.textContent = state.active
      ? `Call-hushing ACTIVE (${state.source}${state.appName ? `: ${state.appName}` : ""})`
      : `Call-hushing: clear (${state.phase})`;
  };

  const renderTts = (status: ExpressiveGpuTtsStatus | null): void => {
    if (!status) {
      ttsLine.textContent = "Expressive GPU TTS: off (CPU Kokoro-82M active)";
      return;
    }
    ttsLine.textContent = `Expressive GPU TTS: ${status.activeBackend} (${status.mode}, tier=${status.vramTier ?? "unknown"}, reason=${status.lastFallbackReason})`;
  };

  micSelect.addEventListener("change", () => {
    if (!bridge.selectMicDevice) return;
    const selectedOpt = micSelect.selectedOptions[0];
    void bridge
      .selectMicDevice({
        preferredDeviceId: micSelect.value || "default",
        preferredLabel: selectedOpt?.textContent ?? undefined,
      })
      .catch(() => undefined);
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
  card.append(title, micRow, micLine, callLine, ttsLine);
  root.append(card);
  refresh();
}

export function mountPhase1ControlCenterPanels(bridge: SettingsBridge): void {
  mountDailyRitualsPanel(bridge);
  mountQuickForgetPanel(bridge);
  mountAnpackImporterPanel(bridge);
  mountDoctorStatusPanel(bridge);
  mountAudioCalibrationPanel(bridge);
}
