import type { SettingsBridge } from "../../../shared/settings.ts";
import type { ProactivityV7SnapshotView } from "../../../shared/v74ProactivityIpc.ts";
import { ipcErrorText, stamp } from "./dom.ts";

export interface ProactivityPanelHandle {
  refresh(): Promise<void>;
}

function formatSigned(val: number | null): string {
  if (val === null || !Number.isFinite(val)) return "—";
  return val >= 0 ? `+${val.toFixed(3)}` : val.toFixed(3);
}

/**
 * Interactive Settings controller for Phase v7.4 Track 1 *Proactivity & Adaptation*
 * (`src/renderer/src/settings/proactivityController.ts`).
 *
 * Uses direct `document.getElementById(...)` lookups and safe `textContent` updates exclusively.
 */
export function mountProactivityPanel(
  bridge: Pick<SettingsBridge, "proactivityV7">,
  options?: { autoLoad?: boolean },
): ProactivityPanelHandle | null {
  const root = document.getElementById("proactivity-adaptation-root");
  const api = bridge.proactivityV7;
  if (!root || !api) return null;

  const policyBadge = document.getElementById("proactivity-policy-badge");
  const epsilonBadge = document.getElementById("proactivity-epsilon-badge");
  const propensityBadge = document.getElementById("proactivity-propensity-badge");
  const drOpeBounds = document.getElementById("proactivity-drope-bounds");
  const drOpeSummary = document.getElementById("proactivity-drope-summary");
  const epsilonSelect = document.getElementById(
    "proactivity-epsilon-select",
  ) as HTMLSelectElement | null;
  const refreshBtn = document.getElementById("proactivity-refresh-btn") as HTMLButtonElement | null;
  const evaluateBtn = document.getElementById(
    "proactivity-evaluate-btn",
  ) as HTMLButtonElement | null;
  const resetBtn = document.getElementById("proactivity-reset-btn") as HTMLButtonElement | null;
  const statusLine = document.getElementById("proactivity-status-line");
  const hardBlocks = document.getElementById("proactivity-hard-blocks");
  const antiManipNote = document.getElementById("proactivity-antimanip-note");
  const rewardTbody = document.getElementById("proactivity-reward-tbody");

  const renderRewards = (view: ProactivityV7SnapshotView): void => {
    if (!rewardTbody) return;
    while (rewardTbody.firstChild) {
      rewardTbody.removeChild(rewardTbody.firstChild);
    }
    for (const row of view.antiManipulationRewards) {
      const tr = document.createElement("tr");
      const tdRes = document.createElement("td");
      tdRes.textContent = row.resolution;
      const tdWeight = document.createElement("td");
      tdWeight.textContent = row.weight >= 0 ? `+${row.weight.toFixed(1)}` : row.weight.toFixed(1);
      const tdMeaning = document.createElement("td");
      tdMeaning.textContent = row.meaning;
      tr.append(tdRes, tdWeight, tdMeaning);
      rewardTbody.appendChild(tr);
    }
  };

  const render = (view: ProactivityV7SnapshotView): void => {
    if (policyBadge) {
      if (view.vaultLocked) {
        policyBadge.textContent = "Policy: Vault Locked (Redacted)";
        policyBadge.classList.add("mcp-badge-off");
        policyBadge.classList.remove("mcp-badge-on");
      } else if (view.banditPolicyId === "dr_ope_contextual_bandit_v74") {
        policyBadge.textContent = "Policy: DR-OPE Contextual Bandit (v7.4)";
        policyBadge.classList.add("mcp-badge-on");
        policyBadge.classList.remove("mcp-badge-off");
      } else {
        policyBadge.textContent = "Policy: v4_heuristic_fallback";
        policyBadge.classList.add("mcp-badge-off");
        policyBadge.classList.remove("mcp-badge-on");
      }
      policyBadge.dataset["policyId"] = view.banditPolicyId;
      policyBadge.dataset["locked"] = String(view.vaultLocked);
    }

    if (epsilonBadge) {
      epsilonBadge.textContent = view.vaultLocked
        ? `Exploration ε: — (≤ ${view.maxExplorationEpsilon.toFixed(2)} cap)`
        : `Exploration ε: ${view.explorationEpsilon.toFixed(2)} (≤ ${view.maxExplorationEpsilon.toFixed(2)} cap)`;
    }

    if (propensityBadge) {
      const pct = Math.round(view.hardBlockCounters.deterministicPropensityRate * 100);
      propensityBadge.textContent = `Hard-Bound p(a|x)=1.0: ${pct}%`;
    }

    if (epsilonSelect) {
      epsilonSelect.value = view.explorationEpsilon >= 0.05 ? "0.05" : "0";
      epsilonSelect.disabled = view.vaultLocked;
    }
    if (evaluateBtn) evaluateBtn.disabled = view.vaultLocked;
    if (resetBtn) resetBtn.disabled = view.vaultLocked;

    if (drOpeBounds) {
      if (view.vaultLocked) {
        drOpeBounds.textContent =
          "Vault locked — unlock encrypted storage to inspect DR-OPE LCB bounds or reset policy.";
      } else if (view.drOpe.evaluated) {
        const uLcb = formatSigned(view.drOpe.utilityLcb);
        const uMean = formatSigned(view.drOpe.utilityMeanDelta);
        const fiLcb = formatSigned(view.drOpe.falseInterruptionDropLcb);
        const fiCand =
          view.drOpe.candidateFalseInterruptionRate !== null
            ? `${(view.drOpe.candidateFalseInterruptionRate * 100).toFixed(1)}%`
            : "—";
        const fiBase =
          view.drOpe.baselineFalseInterruptionRate !== null
            ? `${(view.drOpe.baselineFalseInterruptionRate * 100).toFixed(1)}%`
            : "—";
        drOpeBounds.textContent =
          `DR-OPE (α=${view.drOpe.alpha.toFixed(2)}): Utility Δ=${uMean} (LCB ${uLcb}) · ` +
          `FI-Drop LCB ${fiLcb} (bandit ${fiCand} vs v4 ${fiBase}) · ` +
          `gate=${view.drOpe.graduated ? "GRADUATED" : "v4_heuristic_fallback"}`;
      } else {
        drOpeBounds.textContent =
          `DR-OPE (α=${view.drOpe.alpha.toFixed(2)}): Not yet evaluated — active policy locked to v4_heuristic_fallback.`;
      }
    }

    if (drOpeSummary) {
      if (view.vaultLocked) {
        drOpeSummary.textContent = "Telemetry counters redacted while vault is locked.";
      } else {
        const rb = view.rollbackStatus;
        drOpeSummary.textContent =
          `interruption-log.enc v${view.schemaVersion}: ${view.totalTelemetryEvents} event(s), ` +
          `${view.labeledSamples} labeled · rolling 7d silenced+dismissed: ` +
          `${rb.rolling7dNegativeCount}/${rb.rolling7dThreshold}` +
          (rb.rollbackReason ? ` · rollback: ${rb.rollbackReason}` : "");
      }
    }

    if (hardBlocks) {
      const hb = view.hardBlockCounters;
      hardBlocks.textContent = view.vaultLocked
        ? "Hard-block counters redacted while vault is locked (deterministic p(a|x)=1.0 enforced)."
        : `Game Mode: ${hb.gameMode} · Deep Focus: ${hb.deepFocus} · ` +
          `Sleep Boundary: ${hb.sleepBoundary} · Post-Farewell: ${hb.postFarewell} ` +
          `(total=${hb.totalHardBlocked}, p(a|x)=1.0 on ${Math.round(hb.deterministicPropensityRate * 100)}%).`;
    }

    if (antiManipNote) {
      antiManipNote.textContent =
        `Closed anti-manipulation reward weights only — blocked engagement keys: ` +
        `${view.forbiddenEngagementKeys.join(", ")}. ` +
        `AI Chaperone mirrorGain ceiling ≤ ${view.mirrorGainCeiling.toFixed(2)} with EN/JA/ZH farewell dark-pattern guard.`;
    }

    renderRewards(view);

    if (statusLine) {
      if (view.vaultLocked) {
        statusLine.textContent =
          "Vault locked — unlock encrypted storage to evaluate or reset proactivity adaptation.";
      } else if (view.rollbackStatus.lastResetAt) {
        statusLine.textContent =
          `${view.activePolicyLabel} · ε=${view.explorationEpsilon.toFixed(2)} · ` +
          `last reset ${view.rollbackStatus.lastResetAt}`;
      } else {
        statusLine.textContent =
          `${view.activePolicyLabel} · ε=${view.explorationEpsilon.toFixed(2)} · ` +
          `schema v${view.schemaVersion} zero-PII`;
      }
    }
  };

  const refresh = async (): Promise<void> => {
    try {
      const snap = await api.snapshot();
      render(snap);
    } catch (error) {
      if (statusLine) {
        statusLine.textContent = ipcErrorText(error, "Could not load Proactivity & Adaptation status.");
      }
    }
  };

  refreshBtn?.addEventListener("click", () => {
    void refresh();
  });

  evaluateBtn?.addEventListener("click", async () => {
    try {
      const res = await api.trainAndEvaluate();
      render(res.snapshot);
      if (statusLine) statusLine.textContent = res.message;
      stamp(res.message, !res.ok);
    } catch (error) {
      const msg = ipcErrorText(error, "Could not evaluate DR-OPE contextual bandit.");
      if (statusLine) statusLine.textContent = msg;
      stamp(msg, true);
    }
  });

  resetBtn?.addEventListener("click", async () => {
    try {
      const res = await api.resetPolicy("owner_one_click_reset");
      render(res.snapshot);
      if (statusLine) statusLine.textContent = res.message;
      stamp(res.message, !res.ok);
    } catch (error) {
      const msg = ipcErrorText(error, "Could not reset learned proactivity policy.");
      if (statusLine) statusLine.textContent = msg;
      stamp(msg, true);
    }
  });

  epsilonSelect?.addEventListener("change", async () => {
    const val = Number(epsilonSelect.value);
    if (!Number.isFinite(val)) return;
    try {
      const res = await api.setExplorationEpsilon(val);
      render(res.snapshot);
      if (statusLine) statusLine.textContent = res.message;
      stamp(res.message, !res.ok);
    } catch (error) {
      const msg = ipcErrorText(error, "Could not update safe exploration rate.");
      if (statusLine) statusLine.textContent = msg;
      stamp(msg, true);
    }
  });

  if (options?.autoLoad !== false) {
    void refresh();
  }

  return { refresh };
}
