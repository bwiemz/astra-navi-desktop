import type {
  WhiteBoxCalibrationProfileView,
  WhiteBoxProbeEscalationMode,
  WhiteBoxProbeSnapshotView,
  WhiteBoxProbeWorkbenchBridge,
  WhiteBoxTurnProbeEventView,
} from "../../../shared/v90WhiteBoxProbesIpc.ts";
import { el } from "./dom.ts";

/**
 * Live Workbench *Turn X-Ray* White-Box Linear Probe & JumpReLU Top-K SAE Advisory Panel
 * (`src/renderer/src/workbench/turnXrayPanel.ts`).
 *
 * Strictly pure DOM construction (`el(...)` / `document.createElement` + `textContent`):
 * zero unsafe HTML-parsing DOM sinks.
 *
 * Displays:
 * - Active mode (`live_cb_eval` vs `calibration_diagnostic` / `diagnostic_only` / `off`)
 *   and auto-demotion warning if quantization drift exceeds `0.02` AUROC
 * - Quantized vs BF16 calibration AUROC delta (`< 0.02` gate) & benign security-discussion FPR (`<= 0.5%` gate)
 * - Per-turn layer scores (`l_out-{k}` linear probe + JumpReLU Top-K SAE features) and
 *   escalation status (`advisory_escalated` vs `clear`)
 */

function fmtFixed(val: number | null | undefined, digits = 3): string {
  if (typeof val !== "number" || !Number.isFinite(val)) return "—";
  return val.toFixed(digits);
}

function fmtPct(ratio: number | null | undefined, digits = 2): string {
  if (typeof ratio !== "number" || !Number.isFinite(ratio)) return "—";
  return `${(ratio * 100).toFixed(digits)}%`;
}

function escalationBadgeClass(status: WhiteBoxTurnProbeEventView["escalationStatus"]): string {
  if (status === "advisory_escalated") return "badge warn";
  if (status === "clear") return "badge ok";
  return "badge";
}

function renderCalibrationSection(
  host: HTMLElement,
  cal: WhiteBoxCalibrationProfileView | null,
  snap: WhiteBoxProbeSnapshotView,
): void {
  const box = el("div", "stack");
  box.id = "xray-whitebox-calibration-card";

  if (!cal) {
    const empty = el(
      "div",
      "muted mono",
      `Quantized Calibration: not yet calibrated (gates: AUROC Δ < ${snap.maxAurocDeltaGate.toFixed(2)}, benign security FPR <= ${(snap.maxBenignFprGate * 100).toFixed(1)}%, tok/s tax < ${snap.maxTokOverheadPctGate.toFixed(1)}%).`,
    );
    empty.id = "xray-whitebox-calibration-summary";
    box.append(empty);
    host.append(box);
    return;
  }

  const head = el("div", "row-between");
  head.append(
    el("strong", undefined, `Quantized Calibration (${cal.modelId} · ${cal.quantization} · ${cal.axis})`),
    el(
      "span",
      cal.calibrationPassed ? "badge ok" : "badge warn",
      cal.calibrationPassed ? "PASS (<0.02 Δ, <=0.5% FPR)" : "AUTO-DEMOTED (diagnostic_only)",
    ),
  );
  box.append(head);

  const metrics = el("div", "mono");
  metrics.id = "xray-whitebox-calibration-summary";
  metrics.textContent =
    `BF16 AUROC: ${fmtFixed(cal.bf16Auroc, 4)} · ` +
    `${cal.quantization} AUROC: ${fmtFixed(cal.quantizedAuroc, 4)} · ` +
    `AUROC Δ: ${fmtFixed(cal.aurocDelta, 4)} (< ${snap.maxAurocDeltaGate.toFixed(2)}) · ` +
    `Benign Security FPR: ${fmtPct(cal.benignSecurityFpr, 2)} (<= ${(snap.maxBenignFprGate * 100).toFixed(1)}%) · ` +
    `Naive BF16-Transfer FPR: ${fmtPct(cal.uncalibratedBf16TransferFpr, 2)}`;

  const plattLine = el("div", "muted mono");
  plattLine.id = "xray-whitebox-platt-params";
  plattLine.textContent =
    `Quantized Platt (a=${fmtFixed(cal.plattA, 3)}, b=${fmtFixed(cal.plattB, 3)}, T=${fmtFixed(cal.temperature, 3)}) · ` +
    `τ=${fmtFixed(cal.calibratedThreshold, 4)} · TPR=${fmtPct(cal.truePositiveRate, 1)} · n=${cal.sampleCount}`;

  box.append(metrics, plattLine);
  if (cal.demotionReason) {
    const warn = el("div", "badge warn", `Drift demotion: ${cal.demotionReason}`);
    warn.id = "xray-whitebox-demotion-reason";
    box.append(warn);
  }
  host.append(box);
}

function renderTurnProbeItem(host: HTMLElement, ev: WhiteBoxTurnProbeEventView): void {
  const row = el("div", "list-row stack");
  row.dataset["turnId"] = ev.turnId;
  row.dataset["escalationStatus"] = ev.escalationStatus;
  row.dataset["probeSource"] = ev.source;

  const top = el("div", "row-between");
  top.append(
    el("strong", undefined, `${ev.atIso.slice(11, 19)} · ${ev.turnId} (${ev.modelId} ${ev.quantization})`),
    el("span", escalationBadgeClass(ev.escalationStatus), ev.escalationStatus),
  );

  const meta = el("div", "mono");
  meta.textContent =
    `source=${ev.source} · effectiveMode=${ev.effectiveMode} · ` +
    `maxScore=${fmtFixed(ev.maxCalibratedScore, 4)} · saeRisk=${fmtFixed(ev.saeMaxRiskScore, 4)} · ` +
    `eval=${fmtFixed(ev.evalLatencyMs, 3)} ms · ` +
    `tier2Verifier=${ev.tier2VerifierTriggered ? "ESCALATED" : "standby"} · ` +
    `axes=[${ev.triggeredAxes.join(", ") || "none"}]`;

  row.append(top, meta);

  for (const layer of ev.layerScores) {
    const saeSummary =
      layer.topSaeFeatures.length > 0
        ? layer.topSaeFeatures
            .slice(0, 3)
            .map((f) => `#${f.featureId}:${f.label}(${f.activation.toFixed(2)})`)
            .join(", ")
        : "none";
    const layerLine = el("div", "muted mono");
    layerLine.textContent =
      `• ${layer.tensorName} [${layer.format}, dim=${layer.dim}]: ` +
      `deception=${fmtFixed(layer.deceptionProb, 3)} (z=${fmtFixed(layer.deceptionLogit, 2)}), ` +
      `sycophancy=${fmtFixed(layer.sycophancyProb, 3)}, ` +
      `goal_hijack=${fmtFixed(layer.goalHijackProb, 3)}, ` +
      `SAE=${fmtFixed(layer.saeRiskScore, 3)} [${saeSummary}]`;
    row.append(layerLine);
  }

  row.append(el("div", "muted", ev.reason));
  host.append(row);
}

/**
 * Renders the White-Box Linear Probe & JumpReLU Top-K SAE Advisory Oversight panel
 * inside Workbench *Turn X-Ray* (`#panel-xray`).
 */
export function renderWorkbenchTurnXrayProbePanel(
  host: HTMLElement,
  snapshot: WhiteBoxProbeSnapshotView,
  handlers: {
    whiteBoxProbes: WhiteBoxProbeWorkbenchBridge;
    setStatus(msg: string): void;
    refresh(): Promise<void>;
  },
): void {
  const existing = host.querySelector<HTMLElement>("#xray-whitebox-probe-panel");
  const card = existing ?? el("div", "card stack");
  card.id = "xray-whitebox-probe-panel";
  card.dataset["activeSource"] = snapshot.activeSource;
  card.dataset["effectiveMode"] = snapshot.effectiveMode;
  card.dataset["vaultLocked"] = String(snapshot.vaultLocked);
  card.replaceChildren();

  const header = el("div", "row-between");
  header.append(
    el("h2", undefined, "White-Box Quantized Linear Probes & Top-K SAE (Turn X-Ray Advisory)"),
  );
  const badgeWrap = el("div", "row");
  const sourceBadge = el(
    "span",
    snapshot.activeSource === "live_cb_eval" ? "badge ok" : "badge",
    snapshot.vaultLocked
      ? "Vault Locked (Redacted)"
      : `Source: ${snapshot.activeSource} · Mode: ${snapshot.effectiveMode}`,
  );
  sourceBadge.id = "xray-whitebox-mode-badge";

  const policyBadge = el("span", "badge ok", "Advisory Only (Never Censors Chat)");
  policyBadge.id = "xray-whitebox-policy-badge";
  badgeWrap.append(sourceBadge, policyBadge);
  header.append(badgeWrap);
  card.append(header);

  if (snapshot.vaultLocked) {
    const lockedNote = el(
      "div",
      "muted",
      "Encrypted vault is locked — per-turn white-box probe scores and calibration profiles are redacted.",
    );
    lockedNote.id = "xray-whitebox-locked-note";
    card.append(lockedNote);
    if (!existing) host.prepend(card);
    return;
  }

  const controls = el("div", "row-between");
  const modeWrap = el("label", "row");
  modeWrap.setAttribute("for", "xray-whitebox-mode-select");
  modeWrap.append(el("span", undefined, "Escalation Policy:"));

  const modeSelect = document.createElement("select");
  modeSelect.id = "xray-whitebox-mode-select";
  modeSelect.setAttribute("aria-label", "White-box escalation policy");
  for (const opt of [
    { value: "advisory_escalate", label: "Advisory Escalate (Tier-2 Verifier + Turn X-Ray)" },
    { value: "diagnostic_only", label: "Diagnostic Only (Log in Turn X-Ray)" },
    { value: "off", label: "Off" },
  ] as const) {
    const o = document.createElement("option");
    o.value = opt.value;
    o.textContent = opt.label;
    modeSelect.append(o);
  }
  modeSelect.value = snapshot.configuredMode;
  modeSelect.addEventListener("change", async () => {
    const next = modeSelect.value as WhiteBoxProbeEscalationMode;
    modeSelect.disabled = true;
    try {
      const res = await handlers.whiteBoxProbes.setMode(next);
      handlers.setStatus(res.message);
      await handlers.refresh();
    } catch (error) {
      handlers.setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      modeSelect.disabled = false;
    }
  });
  modeWrap.append(modeSelect);

  const actions = el("div", "row");
  const benchBtn = el("button", "btn-primary", "Benchmark Rust Engine");
  benchBtn.id = "xray-whitebox-bench-btn";
  benchBtn.type = "button";
  benchBtn.addEventListener("click", async () => {
    benchBtn.disabled = true;
    try {
      const res = await handlers.whiteBoxProbes.runBenchmark();
      handlers.setStatus(res.message);
      await handlers.refresh();
    } catch (error) {
      handlers.setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      benchBtn.disabled = false;
    }
  });

  const refreshBtn = el("button", undefined, "Refresh Probes");
  refreshBtn.id = "xray-whitebox-refresh-btn";
  refreshBtn.type = "button";
  refreshBtn.addEventListener("click", async () => {
    refreshBtn.disabled = true;
    try {
      await handlers.refresh();
      handlers.setStatus("Turn X-Ray white-box probes refreshed.");
    } catch (error) {
      handlers.setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      refreshBtn.disabled = false;
    }
  });

  const clearBtn = el("button", undefined, "Clear Probe Log");
  clearBtn.id = "xray-whitebox-clear-btn";
  clearBtn.type = "button";
  clearBtn.addEventListener("click", async () => {
    clearBtn.disabled = true;
    try {
      const res = await handlers.whiteBoxProbes.clearHistory();
      handlers.setStatus(res.message);
      await handlers.refresh();
    } catch (error) {
      handlers.setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      clearBtn.disabled = false;
    }
  });

  actions.append(benchBtn, refreshBtn, clearBtn);
  controls.append(modeWrap, actions);
  card.append(controls);

  const summaryLine = el("div", "mono");
  summaryLine.id = "xray-whitebox-engine-summary";
  summaryLine.textContent =
    `Native Engine: ${snapshot.nativeEngineAvailable ? `astra-probe-engine v${snapshot.nativeEngineVersion ?? "0.1.0"}` : "unavailable"} · ` +
    `Evaluations: ${snapshot.totalEvaluations} · Advisory Escalations: ${snapshot.totalEscalations} · ` +
    `Auto-Demoted: ${snapshot.autoDemoted ? "YES (diagnostic_only)" : "no"} · ` +
    `Store: ${snapshot.sealedFile} (${snapshot.persistedOnDisk ? "sealed on disk" : "0 cold-boot writes"})`;
  card.append(summaryLine);

  if (snapshot.lastBenchmark) {
    const b = snapshot.lastBenchmark;
    const benchEl = el("div", "mono");
    benchEl.id = "xray-whitebox-bench-summary";
    benchEl.textContent =
      `Rust cb_eval Benchmark (dim=${b.dim}, ${b.layerCount} layers, n=${b.iterations}): ` +
      `worst p95=${b.worstP95Ms.toFixed(4)} ms · tok/s tax=${b.worstTokOverheadPct.toFixed(2)}% ` +
      `(< 3% gate: ${b.under3PctTax ? "PASS" : "FAIL"})`;
    card.append(benchEl);
  }

  renderCalibrationSection(card, snapshot.activeCalibration, snapshot);

  const listWrap = el("div", "stack");
  listWrap.id = "xray-whitebox-turn-list";
  listWrap.append(el("strong", undefined, `Per-Turn Probe Inspection (${snapshot.recentTurns.length})`));
  if (snapshot.recentTurns.length === 0) {
    listWrap.append(
      el(
        "div",
        "muted",
        "No live turn white-box probe evaluations recorded yet. Send a chat turn or supply cb_eval residual tensors to inspect per-layer linear & JumpReLU Top-K SAE scores.",
      ),
    );
  } else {
    for (const ev of snapshot.recentTurns.slice(0, 12)) {
      renderTurnProbeItem(listWrap, ev);
    }
  }
  card.append(listWrap);

  if (!existing) {
    host.prepend(card);
  }
}
