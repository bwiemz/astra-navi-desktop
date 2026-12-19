import type { SettingsBridge } from "../../../shared/settings.ts";
import type { FlourishingStatusView } from "../../../shared/v83FlourishingIpc.ts";

/**
 * Interactive controller for Settings -> *Well-Being & Boundaries* (Phase v8.3 Track 2).
 *
 * Strictly uses `document.createElement` / `textContent` / `replaceChildren`
 * (zero unsafe DOM HTML sinks). Wires every control directly by ID.
 */

export interface FlourishingPanelHandle {
  refreshStatus(): Promise<void>;
}

export function mountFlourishingPanel(
  bridge: Pick<SettingsBridge, "flourishing">,
  options: { doc?: Document; autoLoad?: boolean } = {},
): FlourishingPanelHandle | null {
  const doc = options.doc ?? document;
  const root = doc.getElementById("flourishing-boundaries-root");
  const api = bridge.flourishing;
  if (!root || !api) return null;

  const openCoreBadge = doc.getElementById("flourishing-open-core-badge");
  const localOnlyBadge = doc.getElementById("flourishing-local-only-badge");
  const summaryEl = doc.getElementById("flourishing-status-summary");
  const actionStatusEl = doc.getElementById("flourishing-action-status");
  const summaryGridEl = doc.getElementById("flourishing-summary-grid");

  const epistemicToggle = doc.getElementById(
    "flourishing-epistemic-toggle",
  ) as HTMLInputElement | null;
  const nocturnalToggle = doc.getElementById(
    "flourishing-nocturnal-toggle",
  ) as HTMLInputElement | null;
  const socialBridgeToggle = doc.getElementById(
    "flourishing-social-bridge-toggle",
  ) as HTMLInputElement | null;
  const nocturnalStartEl = doc.getElementById(
    "flourishing-nocturnal-start",
  ) as HTMLInputElement | null;
  const nocturnalEndEl = doc.getElementById(
    "flourishing-nocturnal-end",
  ) as HTMLInputElement | null;
  const dailyMinutesEl = doc.getElementById(
    "flourishing-daily-minutes",
  ) as HTMLInputElement | null;
  const streakDaysEl = doc.getElementById(
    "flourishing-streak-days",
  ) as HTMLInputElement | null;

  const saveBtn = doc.getElementById("flourishing-save-btn") as HTMLButtonElement | null;
  const refreshBtn = doc.getElementById("flourishing-refresh-btn") as HTMLButtonElement | null;
  const resetHistoryBtn = doc.getElementById(
    "flourishing-reset-history-btn",
  ) as HTMLButtonElement | null;

  const renderCard = (title: string, value: string, detail: string): HTMLDivElement => {
    const card = doc.createElement("div");
    card.className = "mcp-card";
    const head = doc.createElement("div");
    head.className = "mcp-head";
    const strong = doc.createElement("strong");
    strong.textContent = title;
    const badge = doc.createElement("span");
    badge.className = "mcp-badge mcp-badge-ok";
    badge.textContent = value;
    head.append(strong, badge);
    const meta = doc.createElement("p");
    meta.className = "why";
    meta.textContent = detail;
    card.append(head, meta);
    return card;
  };

  const renderStatus = (view: FlourishingStatusView): void => {
    const s = view.summary;
    const cfg = s.config;

    if (openCoreBadge) {
      openCoreBadge.className = "mcp-badge mcp-badge-ok";
      openCoreBadge.textContent = s.openCore
        ? "Open-Core · Never Paywalled"
        : "Open-Core";
    }
    if (localOnlyBadge) {
      localOnlyBadge.className = "mcp-badge mcp-badge-ok";
      localOnlyBadge.textContent = `${s.outboundNetworkBytes} outbound bytes — local encrypted SQLite only`;
    }
    if (epistemicToggle) epistemicToggle.checked = cfg.epistemicHonestyEnabled;
    if (nocturnalToggle) nocturnalToggle.checked = cfg.nocturnalPacingEnabled;
    if (socialBridgeToggle) socialBridgeToggle.checked = cfg.socialBridgeNudgesEnabled;
    if (nocturnalStartEl) nocturnalStartEl.value = String(cfg.nocturnalStartHour);
    if (nocturnalEndEl) nocturnalEndEl.value = String(cfg.nocturnalEndHour);
    if (dailyMinutesEl) dailyMinutesEl.value = String(cfg.dailyIntensityMinutesThreshold);
    if (streakDaysEl) streakDaysEl.value = String(cfg.consecutiveNocturnalStreakThreshold);

    if (summaryEl) {
      summaryEl.textContent = view.vaultLocked
        ? "Encrypted storage is locked — 30-day usage-health summary is redacted until unlocked."
        : `Guard: ${cfg.epistemicHonestyEnabled ? "Active" : "Paused"} · ` +
          `Nocturnal window: ${String(cfg.nocturnalStartHour).padStart(2, "0")}:00–${String(cfg.nocturnalEndHour).padStart(2, "0")}:00 · ` +
          `30-day sessions: ${s.totalSessions} (${s.nocturnalSessions} nocturnal) · ` +
          `Guard interventions: ${s.guardBlocksTotal} · ` +
          `Sealed file: ${s.sealedFile} (${s.sealedFileExists ? "present" : "zero cold-boot writes"}).`;
    }

    if (summaryGridEl) {
      const cat = s.guardBlocksByCategory;
      summaryGridEl.replaceChildren(
        renderCard(
          "30-Day Local Usage Health",
          `${s.totalSessions} sessions`,
          `Nocturnal: ${s.nocturnalSessions} · High-disclosure: ${s.highDisclosureSessions} · ` +
            `Streak: ${s.currentNocturnalStreakDays}d (max ${s.maxNocturnalStreakDays}d) · Today: ${s.todayMinutes} min`,
        ),
        renderCard(
          "Cool-Down & Social-Bridge Nudges",
          `${s.cooldownPacingTriggers} triggers`,
          `Social-bridge nudges: ${s.socialBridgeNudges} · Last nudge: ${s.lastNudgeKind} · ` +
            `Outbound telemetry: ${s.outboundNetworkBytes} bytes`,
        ),
        renderCard(
          "Epistemic-Honesty Guard Audits",
          `${s.guardBlocksTotal} blocked`,
          `Guilt: ${cat.guilt_tripping} · Exclusivity: ${cat.exclusivity_hook} · ` +
            `False sentience: ${cat.false_sentience} · Romantic: ${cat.parasocial_romantic_escalation} · ` +
            `Isolation: ${cat.social_isolation} · Sycophancy: ${cat.sycophantic_dependency}`,
        ),
      );
    }
  };

  const refreshStatus = async (): Promise<void> => {
    try {
      const view = await api.status(30);
      renderStatus(view);
    } catch (err: unknown) {
      if (summaryEl) {
        summaryEl.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  };

  const saveCurrentConfig = async (): Promise<void> => {
    if (actionStatusEl) actionStatusEl.textContent = "Saving Well-Being & Boundaries settings…";
    try {
      const res = await api.configure({
        epistemicHonestyEnabled: epistemicToggle?.checked ?? true,
        nocturnalPacingEnabled: nocturnalToggle?.checked ?? true,
        socialBridgeNudgesEnabled: socialBridgeToggle?.checked ?? true,
        nocturnalStartHour: Number(nocturnalStartEl?.value ?? 23),
        nocturnalEndHour: Number(nocturnalEndEl?.value ?? 5),
        dailyIntensityMinutesThreshold: Number(dailyMinutesEl?.value ?? 90),
        consecutiveNocturnalStreakThreshold: Number(streakDaysEl?.value ?? 3),
      });
      if (res.ok) {
        renderStatus(res.status);
        if (actionStatusEl) {
          actionStatusEl.textContent =
            "Saved to local encrypted usage-health-pacing.enc (0 outbound bytes).";
        }
      } else {
        if (res.status) renderStatus(res.status);
        if (actionStatusEl) actionStatusEl.textContent = res.error;
      }
    } catch (err: unknown) {
      if (actionStatusEl) {
        actionStatusEl.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  };

  const markDirty = (): void => {
    if (actionStatusEl) {
      actionStatusEl.textContent = "Unsaved changes — click Save Boundaries & Pacing to apply.";
    }
  };

  epistemicToggle?.addEventListener("change", markDirty);
  nocturnalToggle?.addEventListener("change", markDirty);
  socialBridgeToggle?.addEventListener("change", markDirty);
  nocturnalStartEl?.addEventListener("change", markDirty);
  nocturnalEndEl?.addEventListener("change", markDirty);
  dailyMinutesEl?.addEventListener("change", markDirty);
  streakDaysEl?.addEventListener("change", markDirty);

  saveBtn?.addEventListener("click", () => {
    void saveCurrentConfig();
  });

  refreshBtn?.addEventListener("click", () => {
    if (actionStatusEl) actionStatusEl.textContent = "Refreshing 30-day local usage-health summary…";
    void refreshStatus().then(() => {
      if (actionStatusEl) {
        actionStatusEl.textContent = "30-day local summary refreshed (0 outbound bytes).";
      }
    });
  });

  resetHistoryBtn?.addEventListener("click", async () => {
    if (actionStatusEl) actionStatusEl.textContent = "Clearing local usage-health history…";
    try {
      const res = await api.resetHistory();
      if (res.ok) {
        renderStatus(res.status);
        if (actionStatusEl) {
          actionStatusEl.textContent =
            `Cleared ${res.reset.clearedSessions} local session(s) and ` +
            `${res.reset.clearedAuditEvents} guard audit event(s) ` +
            `(secure_delete + VACUUM: ${res.reset.vacuumed ? "yes" : "no-op"}).`;
        }
      } else {
        if (actionStatusEl) actionStatusEl.textContent = res.error;
      }
    } catch (err: unknown) {
      if (actionStatusEl) {
        actionStatusEl.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  });

  if (options.autoLoad) {
    void refreshStatus();
  }

  return { refreshStatus };
}
