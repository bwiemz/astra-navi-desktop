import type { CrashReportPreview } from "../../../core/crashReport.ts";
import type { CrashpadSummary } from "../../../core/crashSummary.ts";
import type { SafeModeRollbackNotice, SignedUpdaterStatus } from "../../../core/signedUpdater.ts";
import type { SettingsBridge } from "../../../shared/settings.ts";
import { ipcErrorText, stamp } from "./dom.ts";

export interface UpdatesDiagnosticsPanelHandle {
  refresh(): Promise<void>;
}

/**
 * Interactive Settings controller for the *Updates & Diagnostics* panel.
 * Bridges all `betaTelemetryIpc` channels cleanly through `window.aichanSettings.betaDiagnostics`
 * using strictly safe DOM APIs (zero raw HTML string sinks).
 */
export function mountUpdatesDiagnosticsPanel(
  bridge: Pick<SettingsBridge, "betaDiagnostics">,
  options?: { autoLoad?: boolean },
): UpdatesDiagnosticsPanelHandle | null {
  const root = document.getElementById("updates-diagnostics-panel");
  const api = bridge.betaDiagnostics;
  if (!root || !api) return null;

  const banner = document.getElementById("beta-safe-mode-rollback-banner");
  const bannerDetail = document.getElementById("beta-safe-mode-rollback-detail");
  const bannerDismiss = document.getElementById(
    "beta-safe-mode-rollback-dismiss",
  ) as HTMLButtonElement | null;

  const channelSelect = document.getElementById("beta-updater-channel") as HTMLSelectElement | null;
  const channelApplyBtn = document.getElementById(
    "beta-updater-channel-apply",
  ) as HTMLButtonElement | null;
  const rollbackBtn = document.getElementById(
    "beta-updater-rollback-btn",
  ) as HTMLButtonElement | null;
  const updaterRefreshBtn = document.getElementById(
    "beta-updater-refresh-btn",
  ) as HTMLButtonElement | null;
  const updaterStatusEl = document.getElementById("beta-updater-status-text");

  const gpuProbeBtn = document.getElementById(
    "beta-gpu-quant-refresh-btn",
  ) as HTMLButtonElement | null;
  const gpuSummaryEl = document.getElementById("beta-gpu-quant-summary");

  const crashpadScanBtn = document.getElementById(
    "beta-crashpad-scan-btn",
  ) as HTMLButtonElement | null;
  const crashpadExportBtn = document.getElementById(
    "beta-crashpad-export-btn",
  ) as HTMLButtonElement | null;
  const crashpadStatusEl = document.getElementById("beta-crashpad-status");
  const crashpadListEl = document.getElementById("beta-crashpad-summary-list");
  const crashpadExportPre = document.getElementById("beta-crashpad-export-preview");

  const crashOptInCheckbox = document.getElementById(
    "beta-crash-reports-enabled",
  ) as HTMLInputElement | null;
  const crashHealthSummaryEl = document.getElementById("beta-crash-health-summary");
  const crashPreviewBtn = document.getElementById(
    "beta-crash-preview-btn",
  ) as HTMLButtonElement | null;
  const crashExportBtn = document.getElementById(
    "beta-crash-export-btn",
  ) as HTMLButtonElement | null;
  const crashExportStatusEl = document.getElementById("beta-crash-export-status");
  const crashPreviewPre = document.getElementById("beta-crash-preview-json");

  const intRefreshBtn = document.getElementById(
    "beta-interruption-refresh-btn",
  ) as HTMLButtonElement | null;
  const intJsonlBtn = document.getElementById(
    "beta-interruption-jsonl-btn",
  ) as HTMLButtonElement | null;
  const intSummaryEl = document.getElementById("beta-interruption-summary");
  const intJsonlPre = document.getElementById("beta-interruption-jsonl-view");

  let latestPreview: CrashReportPreview | null = null;
  let latestCrashpadSummaries: CrashpadSummary[] = [];

  const renderSafeModeNotice = (notice: SafeModeRollbackNotice | null): void => {
    if (!banner || !bannerDetail) return;
    if (!notice || !notice.active) {
      banner.hidden = true;
      bannerDetail.textContent = "";
      return;
    }
    banner.hidden = false;
    bannerDetail.textContent =
      `${notice.reason} (Failed v${notice.failedVersion} → restored v${notice.rolledBackToVersion}; ${notice.consecutiveRapidCrashes} rapid crash(es) within ${Math.round(notice.windowMs / 1000)}s at ${notice.triggeredAtIso}).`;
  };

  const renderUpdaterStatus = (status: SignedUpdaterStatus | null): void => {
    if (!updaterStatusEl) return;
    if (!status) {
      updaterStatusEl.textContent = "Signed updater unavailable (vault locked or attached mode).";
      if (rollbackBtn) rollbackBtn.disabled = true;
      return;
    }
    if (channelSelect) channelSelect.value = status.channel;
    const prevText = status.previousVersion ? ` · Previous: v${status.previousVersion}` : "";
    const blockedText =
      status.blockedVersions.length > 0
        ? ` · Quarantined: ${status.blockedVersions.join(", ")}`
        : "";
    updaterStatusEl.textContent = `Channel: ${status.channel} · Running v${status.currentVersion}${prevText} · Rollbacks: ${status.rollbackCount}${blockedText}`;
    if (rollbackBtn) {
      rollbackBtn.disabled = !status.previousVersion && !status.pendingActivationVersion;
    }
    if (status.safeModeRollbackNotice) {
      renderSafeModeNotice(status.safeModeRollbackNotice);
    }
  };

  const renderCrashpadSummaries = (
    summaries: readonly CrashpadSummary[],
    note?: string,
  ): void => {
    latestCrashpadSummaries = [...summaries];
    if (crashpadStatusEl && note) {
      crashpadStatusEl.textContent = note;
    }
    if (!crashpadListEl) return;
    if (summaries.length === 0) {
      const empty = document.createElement("li");
      empty.className = "why";
      empty.textContent = "No native Crashpad summaries recorded.";
      crashpadListEl.replaceChildren(empty);
      return;
    }
    crashpadListEl.replaceChildren(
      ...summaries.slice(-10).reverse().map((item) => {
        const li = document.createElement("li");
        const title = document.createElement("strong");
        title.textContent = `${item.crashedModule} · ${item.exceptionCode}`;
        const meta = document.createElement("span");
        meta.className = "why";
        meta.textContent = ` v${item.version} · ${item.timestampIso} · ${item.topFrames.slice(0, 3).join(" → ")}`;
        li.append(title, meta);
        return li;
      }),
    );
  };

  const refreshUpdater = async (): Promise<void> => {
    try {
      const [status, notice] = await Promise.all([
        api.updaterStatus(),
        api.updaterSafeModeNotice(),
      ]);
      renderUpdaterStatus(status);
      renderSafeModeNotice(notice ?? status?.safeModeRollbackNotice ?? null);
    } catch (error) {
      if (updaterStatusEl) {
        updaterStatusEl.textContent = ipcErrorText(error, "Could not load updater status.");
      }
    }
  };

  const refreshCrashHealth = async (): Promise<void> => {
    try {
      const status = await api.crashHealthStatus();
      if (!status) {
        if (crashHealthSummaryEl) {
          crashHealthSummaryEl.textContent = "Crash health ledger unavailable.";
        }
        return;
      }
      if (crashOptInCheckbox) crashOptInCheckbox.checked = status.crashReportsEnabled;
      if (crashHealthSummaryEl) {
        const pct = (status.crashFreeSessionRate * 100).toFixed(1);
        const uncleanLabel =
          status.crashedSessions === 1
            ? "1 unclean exit"
            : `${status.crashedSessions} unclean exits`;
        crashHealthSummaryEl.textContent = `Crash-free sessions: ${pct}% (${status.cleanSessions}/${status.cleanSessions + status.crashedSessions}, ${uncleanLabel}) · Stored crashes: ${status.storedCrashCount} · Crashpad summaries: ${status.crashpadSummaryCount ?? 0} · Exports: ${status.approvedExportsCount}`;
      }
    } catch (error) {
      if (crashHealthSummaryEl) {
        crashHealthSummaryEl.textContent = ipcErrorText(error, "Could not load crash health.");
      }
    }
  };

  const refreshCrashpad = async (processNow: boolean): Promise<void> => {
    try {
      const res = processNow ? await api.crashpadProcessNow() : await api.crashpadSummaries();
      const note = processNow
        ? `Scanned Crashpad dumps: ${res.summaries.length} scrubbed summary(s), ${res.purgedRawDumps} raw .dmp purged (${res.prunedExpiredDumps} expired >7d).`
        : `${res.summaries.length} scrubbed Crashpad summary(s) on disk (zero-upload, raw .dmp purged after extraction).`;
      renderCrashpadSummaries(res.summaries, note);
    } catch (error) {
      if (crashpadStatusEl) {
        crashpadStatusEl.textContent = ipcErrorText(error, "Could not read Crashpad summaries.");
      }
    }
  };

  const refreshInterruptions = async (): Promise<void> => {
    try {
      const summary = await api.interruptionSummary();
      if (!intSummaryEl) return;
      if (!summary) {
        intSummaryEl.textContent = "Interruption telemetry store is idle.";
        return;
      }
      const engaged = summary.byReaction.engaged ?? 0;
      const dismissed = summary.byReaction.dismissed ?? 0;
      const silenced = summary.byReaction.silenced ?? 0;
      const cancelled = summary.byReaction.cancelled ?? 0;
      const engagePct =
        summary.totalEvents > 0 ? ((engaged / summary.totalEvents) * 100).toFixed(1) : "0.0";
      intSummaryEl.textContent = `Total proactive events: ${summary.totalEvents} · Engaged: ${engaged} (${engagePct}%) · Dismissed: ${dismissed} · Silenced: ${silenced} · Cancelled: ${cancelled}`;
    } catch (error) {
      if (intSummaryEl) {
        intSummaryEl.textContent = ipcErrorText(error, "Could not load interruption summary.");
      }
    }
  };

  const refreshGpuQuant = async (): Promise<void> => {
    try {
      const res = await api.gpuQuantStatus();
      if (!gpuSummaryEl) return;
      const gpuName = res.gpuDetection.primaryGpu?.name ?? "No NVIDIA GPU detected";
      const cc = res.gpuDetection.primaryGpu
        ? `SM ${res.gpuDetection.primaryGpu.computeCapMajor}.${res.gpuDetection.primaryGpu.computeCapMinor}`
        : "CPU/non-NVIDIA";
      const fp4Ready =
        res.llamaFp4Support.nvfp4Supported ||
        res.llamaFp4Support.mxfp4Supported ||
        res.llamaFp4Support.blackwellNativeFp4Compiled;
      const reason =
        res.resolution.fallbackReason ??
        res.resolution.gateReasons[0] ??
        res.llamaFp4Support.reason;
      gpuSummaryEl.textContent = `${gpuName} (${cc}) · Effective quant: ${res.resolution.effectiveQuant} · FP4 runtime: ${fp4Ready ? "ready" : "not detected"} — ${reason}`;
    } catch (error) {
      if (gpuSummaryEl) {
        gpuSummaryEl.textContent = ipcErrorText(error, "Could not probe GPU quantization.");
      }
    }
  };

  const refresh = async (): Promise<void> => {
    await Promise.all([
      refreshUpdater(),
      refreshCrashHealth(),
      refreshCrashpad(false),
      refreshInterruptions(),
    ]);
  };

  channelApplyBtn?.addEventListener("click", () => {
    const ch = channelSelect?.value === "beta" ? "beta" : "stable";
    channelApplyBtn.disabled = true;
    void api
      .updaterSetChannel(ch)
      .then((status) => {
        renderUpdaterStatus(status);
        stamp(`Release channel set to ${status.channel}`);
      })
      .catch((error: unknown) => {
        if (updaterStatusEl) updaterStatusEl.textContent = ipcErrorText(error, "Channel change failed.");
        stamp(ipcErrorText(error, "Channel change failed."), true);
      })
      .finally(() => {
        channelApplyBtn.disabled = false;
      });
  });

  rollbackBtn?.addEventListener("click", () => {
    rollbackBtn.disabled = true;
    void api
      .updaterRollback("Manual rollback triggered from Settings Updates & Diagnostics.")
      .then(async (res) => {
        if (res.ok && res.event) {
          stamp(`Rolled back v${res.event.failedVersion} → v${res.event.rolledBackToVersion}`);
        } else {
          stamp(res.reason ?? "No previous version to roll back to.", true);
          if (updaterStatusEl) updaterStatusEl.textContent = res.reason ?? "Rollback unavailable.";
        }
        await refreshUpdater();
      })
      .catch((error: unknown) => {
        stamp(ipcErrorText(error, "Rollback failed."), true);
      })
      .finally(() => {
        rollbackBtn.disabled = false;
      });
  });

  updaterRefreshBtn?.addEventListener("click", () => {
    void refreshUpdater();
  });

  bannerDismiss?.addEventListener("click", () => {
    bannerDismiss.disabled = true;
    void api
      .updaterDismissSafeModeNotice()
      .then(() => {
        renderSafeModeNotice(null);
        stamp("Safe Mode rollback notice dismissed");
      })
      .catch((error: unknown) => stamp(ipcErrorText(error, "Could not dismiss notice."), true))
      .finally(() => {
        bannerDismiss.disabled = false;
      });
  });

  gpuProbeBtn?.addEventListener("click", () => {
    gpuProbeBtn.disabled = true;
    void refreshGpuQuant().finally(() => {
      gpuProbeBtn.disabled = false;
    });
  });

  crashpadScanBtn?.addEventListener("click", () => {
    crashpadScanBtn.disabled = true;
    void refreshCrashpad(true)
      .then(() => refreshCrashHealth())
      .finally(() => {
        crashpadScanBtn.disabled = false;
      });
  });

  crashpadExportBtn?.addEventListener("click", () => {
    if (!crashpadExportPre) return;
    const payload = JSON.stringify(
      {
        schemaVersion: 1,
        localOnly: true,
        summaries: latestCrashpadSummaries,
      },
      null,
      2,
    );
    crashpadExportPre.textContent = payload;
    crashpadExportPre.hidden = false;
    stamp(`Prepared ${latestCrashpadSummaries.length} zero-PII Crashpad summary(s) for export`);
  });

  crashOptInCheckbox?.addEventListener("change", () => {
    const enabled = crashOptInCheckbox.checked;
    void api
      .crashReportsSetEnabled(enabled)
      .then(() => refreshCrashHealth())
      .catch((error: unknown) => {
        crashOptInCheckbox.checked = !enabled;
        stamp(ipcErrorText(error, "Could not update crash reporting opt-in."), true);
      });
  });

  crashPreviewBtn?.addEventListener("click", () => {
    crashPreviewBtn.disabled = true;
    void api
      .crashReportPreview()
      .then((preview) => {
        latestPreview = preview;
        if (!preview) {
          if (crashPreviewPre) {
            crashPreviewPre.textContent = "No stored crash reports available to preview.";
            crashPreviewPre.hidden = false;
          }
          if (crashExportBtn) crashExportBtn.disabled = true;
          if (crashExportStatusEl) crashExportStatusEl.textContent = "No crash report stored.";
          return;
        }
        if (crashPreviewPre) {
          crashPreviewPre.textContent = preview.serializedJson;
          crashPreviewPre.hidden = false;
        }
        if (crashExportBtn) crashExportBtn.disabled = !preview.piiAudit.passed;
        if (crashExportStatusEl) {
          crashExportStatusEl.textContent = preview.piiAudit.passed
            ? `PII audit passed · Digest ${preview.approvalDigest.slice(0, 12)}… ready for explicit export.`
            : `PII audit blocked export: ${preview.piiAudit.findings.join("; ")}`;
        }
      })
      .catch((error: unknown) => {
        if (crashExportStatusEl) {
          crashExportStatusEl.textContent = ipcErrorText(error, "Preview failed.");
        }
      })
      .finally(() => {
        crashPreviewBtn.disabled = false;
      });
  });

  crashExportBtn?.addEventListener("click", () => {
    if (!latestPreview) return;
    crashExportBtn.disabled = true;
    void api
      .crashReportExport(latestPreview.approvalDigest)
      .then(async (res) => {
        if (res.ok) {
          if (crashExportStatusEl) {
            crashExportStatusEl.textContent = `Exported approved crash report ${res.crashId} (${res.bytesSent} B).`;
          }
          latestPreview = null;
          stamp("Crash report exported");
          await refreshCrashHealth();
        } else if (crashExportStatusEl) {
          crashExportStatusEl.textContent = `Export refused (${res.code}): ${res.reason}`;
        }
      })
      .catch((error: unknown) => {
        if (crashExportStatusEl) {
          crashExportStatusEl.textContent = ipcErrorText(error, "Crash report export failed.");
        }
      })
      .finally(() => {
        crashExportBtn.disabled = !latestPreview;
      });
  });

  intRefreshBtn?.addEventListener("click", () => {
    void refreshInterruptions();
  });

  intJsonlBtn?.addEventListener("click", () => {
    intJsonlBtn.disabled = true;
    void api
      .interruptionExportJsonl()
      .then((jsonl) => {
        if (intJsonlPre) {
          intJsonlPre.textContent = jsonl.trim() || "(No interruption telemetry records yet.)";
          intJsonlPre.hidden = false;
        }
      })
      .catch((error: unknown) => {
        if (intSummaryEl) {
          intSummaryEl.textContent = ipcErrorText(error, "Could not export interruption JSONL.");
        }
      })
      .finally(() => {
        intJsonlBtn.disabled = false;
      });
  });

  if (options?.autoLoad !== false) {
    void refresh();
  }

  return { refresh };
}
