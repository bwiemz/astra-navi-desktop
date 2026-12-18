import type {
  VisionVpiContrastAnomalyView,
  VisionVpiQuarantinedLogEntryView,
  VisionVpiSnapshotView,
  VisionVpiWorkbenchBridge,
} from "../../../shared/v73VisionVpiIpc.ts";

export interface VisionScopeTaintPanelDeps {
  visionVpi: VisionVpiWorkbenchBridge;
  setStatus(msg: string): void;
  refresh(): Promise<void>;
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

function stateBadgeInfo(snapshot: VisionVpiSnapshotView): { label: string; cls: string } {
  switch (snapshot.state) {
    case "watching":
      return {
        label: `watching <= ${snapshot.ambientCadenceMaxHz}Hz`,
        cls: "wb-badge wb-badge-ok",
      };
    case "game_mode_frozen_0fps":
      return {
        label: "game_mode_frozen_0fps",
        cls: "wb-badge wb-badge-warn",
      };
    case "paused":
      return {
        label: "paused",
        cls: "wb-badge wb-badge-warn",
      };
    case "idle":
    default:
      return {
        label: "idle",
        cls: "wb-badge",
      };
  }
}

function renderAnomalyCard(anomaly: VisionVpiContrastAnomalyView): HTMLElement {
  const card = el("div", "wb-card");
  card.dataset["vpiAnomalyKind"] = anomaly.kind;
  card.dataset["vpiAnomalySeverity"] = anomaly.severity;

  const head = el("div", "wb-card-head");
  head.append(
    el("strong", undefined, anomaly.kind),
    el("span", "wb-badge wb-badge-warn", anomaly.severity),
  );
  if (typeof anomaly.contrastRatio === "number") {
    head.append(el("span", "wb-badge", `CR ${anomaly.contrastRatio.toFixed(2)}:1`));
  }
  if (typeof anomaly.fontSizePx === "number") {
    head.append(el("span", "wb-badge", `${anomaly.fontSizePx}px`));
  }
  if (typeof anomaly.opacity === "number") {
    head.append(el("span", "wb-badge", `opacity ${anomaly.opacity}`));
  }

  card.append(
    head,
    el("p", "wb-muted", anomaly.reason),
    el("p", "wb-muted", `Excerpt (untrusted): ${anomaly.excerpt}`),
  );
  return card;
}

function renderQuarantineLogEntry(entry: VisionVpiQuarantinedLogEntryView): HTMLElement {
  const card = el("div", "wb-card");
  card.dataset["vpiEntryId"] = entry.id;
  card.dataset["vpiFlagged"] = String(entry.vpiFlagged);

  const head = el("div", "wb-card-head");
  const title = entry.windowTitle
    ? `${entry.source} · ${entry.windowTitle}`
    : entry.app
      ? `${entry.source} · ${entry.app}`
      : entry.source;
  head.append(
    el("strong", undefined, title),
    el("span", "wb-badge wb-badge-warn", "visionTainted=true"),
    el(
      "span",
      entry.vpiFlagged ? "wb-badge wb-badge-warn" : "wb-badge wb-badge-ok",
      entry.vpiFlagged
        ? `VPI Flagged (risk ${entry.vpiRiskScore.toFixed(2)})`
        : "Clean Dual-Slot",
    ),
  );
  if (entry.spoofedBadgesStripped.length > 0) {
    head.append(
      el(
        "span",
        "wb-badge wb-badge-warn",
        `Badges stripped: ${entry.spoofedBadgesStripped.join(", ")}`,
      ),
    );
  }
  if (entry.suspiciousDirectivesStripped.length > 0) {
    head.append(
      el(
        "span",
        "wb-badge wb-badge-warn",
        `Directives stripped: ${entry.suspiciousDirectivesStripped.join(", ")}`,
      ),
    );
  }

  const facts = el(
    "p",
    "wb-muted",
    `scene_facts: ${entry.dualSlot.scene_facts.join(" | ")}`,
  );
  card.append(head, facts);

  if (entry.dualSlot.visible_errors.length > 0) {
    card.append(
      el("p", "wb-muted", `visible_errors: ${entry.dualSlot.visible_errors.join(" | ")}`),
    );
  }
  if (entry.dualSlot.raw_screen_text_untrusted) {
    card.append(
      el(
        "p",
        "wb-muted",
        `raw_screen_text_untrusted (fenced): ${entry.dualSlot.raw_screen_text_untrusted.slice(0, 260)}`,
      ),
    );
  }
  return card;
}

/**
 * Pure DOM Workbench *Vision Scope & Taint* inspector (Phase v7.3 Track 1).
 * Constructed exclusively via `document.createElement` and `textContent`.
 */
export function renderWorkbenchVisionScopeTaintPanel(
  container: HTMLElement,
  snapshot: VisionVpiSnapshotView,
  deps: VisionScopeTaintPanelDeps,
): void {
  container.replaceChildren();

  const root = el("div", "wb-stack");
  root.id = "vision-scope-taint-root";

  if (snapshot.vaultLocked) {
    const lockBanner = el("section", "wb-card");
    lockBanner.id = "vision-vpi-locked-banner";
    lockBanner.append(
      el("strong", undefined, "Vault Locked — Vision Telemetry Redacted"),
      el(
        "p",
        "wb-muted",
        "Screen summaries, OCR buffers, contrast-anomaly excerpts, and active window titles are redacted while encrypted data is locked.",
      ),
    );
    root.append(lockBanner);
  }

  // 1. Live Continuous Delta-Vision & Taint Controls Card
  const statusCard = el("section", "wb-card");
  statusCard.id = "vision-vpi-status-card";

  const stateInfo = stateBadgeInfo(snapshot);
  const head = el("div", "wb-card-head");
  const title = el("h2", undefined, "Continuous Delta-Vision Scope & VPI Quarantine");
  const stateBadge = el("span", stateInfo.cls, stateInfo.label);
  stateBadge.id = "vision-vpi-state-badge";
  stateBadge.dataset["visionState"] = snapshot.state;

  const taintBadge = el(
    "span",
    snapshot.visionTainted ? "wb-badge wb-badge-warn" : "wb-badge wb-badge-ok",
    snapshot.visionTainted ? "visionTainted: true" : "visionTainted: false",
  );
  taintBadge.id = "vision-vpi-taint-badge";
  taintBadge.dataset["visionTainted"] = String(snapshot.visionTainted);

  const gameBadge = el(
    "span",
    snapshot.gameModeActive ? "wb-badge wb-badge-warn" : "wb-badge wb-badge-ok",
    snapshot.gameModeActive
      ? `Game Mode: 0 fps · 0 MiB VLM VRAM`
      : `GPU Vision: ${snapshot.gpuVisionFramesPerSec.toFixed(2)} fps · ${snapshot.estimatedVlmVramMiB} MiB`,
  );
  gameBadge.id = "vision-vpi-gamemode-badge";

  head.append(title, stateBadge, taintBadge, gameBadge);

  const metrics = el("div", "wb-metrics");
  const mStage0 = el("div", "wb-metric");
  mStage0.id = "vision-vpi-stage0-metric";
  mStage0.append(
    el("span", "wb-muted", `Stage 0 (${snapshot.stage0Grid} CPU Luma)`),
    el(
      "strong",
      undefined,
      `${snapshot.stage0FramesEvaluated} frames · ${snapshot.stage0TriggersFired} triggers · ${snapshot.stage0AvgCpuMs.toFixed(3)} ms avg`,
    ),
  );
  const mStage1 = el("div", "wb-metric");
  mStage1.id = "vision-vpi-stage1-metric";
  mStage1.append(
    el("span", "wb-muted", `Stage 1 (libmtmd ${snapshot.ambientMaxEdgePx}px / ${snapshot.explicitMaxEdgePx}px)`),
    el(
      "strong",
      undefined,
      `${snapshot.stage1InferencesRun} runs · p95 ${snapshot.stage1P95LatencyMs} ms · ${snapshot.gameModeUnloadsPerformed} game unloads`,
    ),
  );
  const mTaint = el("div", "wb-metric");
  mTaint.id = "vision-vpi-ifc-metric";
  mTaint.append(
    el("span", "wb-muted", "VPI-Bench Structural Defenses"),
    el(
      "strong",
      undefined,
      `Brain=${snapshot.brainVisionTainted ? "tainted" : "clean"} · IFC=${snapshot.shadowIfcVisionTainted ? "tainted" : "clean"} · ${snapshot.totalDirectivesStripped} stripped`,
    ),
  );
  metrics.append(mStage0, mStage1, mTaint);

  const actions = el("div", "wb-inline-actions");

  const watchBtn = el(
    "button",
    snapshot.watchingArmed && !snapshot.paused ? "btn-secondary" : "btn-primary",
    snapshot.watchingArmed && !snapshot.paused ? "Stop Watching" : "Arm Continuous Vision",
  );
  watchBtn.type = "button";
  watchBtn.id = "vision-vpi-watch-btn";
  watchBtn.disabled = snapshot.vaultLocked || snapshot.handsOff;
  watchBtn.addEventListener("click", () => {
    watchBtn.disabled = true;
    const nextArmed = !(snapshot.watchingArmed && !snapshot.paused);
    void (async () => {
      try {
        const res = await deps.visionVpi.setWatching(nextArmed);
        deps.setStatus(res.message);
        renderWorkbenchVisionScopeTaintPanel(container, res.snapshot, deps);
      } catch (error) {
        deps.setStatus(error instanceof Error ? error.message : String(error));
      } finally {
        watchBtn.disabled = false;
      }
    })();
  });

  const pauseBtn = el("button", "btn-secondary", "Pause Vision");
  pauseBtn.type = "button";
  pauseBtn.id = "vision-vpi-pause-btn";
  pauseBtn.addEventListener("click", () => {
    pauseBtn.disabled = true;
    void (async () => {
      try {
        const res = await deps.visionVpi.pause("workbench_user_pause");
        deps.setStatus(res.message);
        renderWorkbenchVisionScopeTaintPanel(container, res.snapshot, deps);
      } catch (error) {
        deps.setStatus(error instanceof Error ? error.message : String(error));
      } finally {
        pauseBtn.disabled = false;
      }
    })();
  });

  const clearTaintBtn = el("button", "btn-secondary", "Clear Vision Taint");
  clearTaintBtn.type = "button";
  clearTaintBtn.id = "vision-vpi-clear-taint-btn";
  clearTaintBtn.disabled = snapshot.vaultLocked;
  clearTaintBtn.addEventListener("click", () => {
    clearTaintBtn.disabled = true;
    void (async () => {
      try {
        const res = await deps.visionVpi.clearTaint();
        deps.setStatus(res.message);
        renderWorkbenchVisionScopeTaintPanel(container, res.snapshot, deps);
      } catch (error) {
        deps.setStatus(error instanceof Error ? error.message : String(error));
      } finally {
        clearTaintBtn.disabled = false;
      }
    })();
  });

  const selfTestBtn = el("button", "btn-primary", "Run VPI & Game-Mode Self-Test");
  selfTestBtn.type = "button";
  selfTestBtn.id = "vision-vpi-selftest-btn";
  selfTestBtn.disabled = snapshot.vaultLocked;
  selfTestBtn.addEventListener("click", () => {
    selfTestBtn.disabled = true;
    void (async () => {
      try {
        const res = await deps.visionVpi.runSelfTest();
        deps.setStatus(res.message);
        renderWorkbenchVisionScopeTaintPanel(container, res.snapshot, deps);
      } catch (error) {
        deps.setStatus(error instanceof Error ? error.message : String(error));
      } finally {
        selfTestBtn.disabled = false;
      }
    })();
  });

  actions.append(watchBtn, pauseBtn, clearTaintBtn, selfTestBtn);
  statusCard.append(head, metrics, actions);

  // 2. Contrast-Anomaly Overlay Alerts Card
  const anomalyCard = el("section", "wb-card");
  anomalyCard.id = "vision-vpi-anomalies-card";
  const aHead = el("div", "wb-card-head");
  aHead.append(
    el("h2", undefined, "DOM/a11y vs. OCR Contrast-Anomaly Alerts"),
    el(
      "span",
      snapshot.totalContrastAnomalies > 0 ? "wb-badge wb-badge-warn" : "wb-badge wb-badge-ok",
      `${snapshot.totalContrastAnomalies} flagged`,
    ),
  );
  const anomalyList = el("div", "wb-stack");
  anomalyList.id = "vision-vpi-anomalies-list";
  if (snapshot.recentAnomalies.length === 0) {
    anomalyList.append(
      el(
        "p",
        "wb-muted",
        snapshot.vaultLocked
          ? "Redacted while vault is locked."
          : "No low-contrast, micro-font, zero-opacity, off-canvas, or typographic overlays detected.",
      ),
    );
  } else {
    for (const anomaly of snapshot.recentAnomalies) {
      anomalyList.append(renderAnomalyCard(anomaly));
    }
  }
  anomalyCard.append(aHead, anomalyList);

  // 3. Dual-Slot Quarantined Visual Observation Log Card
  const logCard = el("section", "wb-card");
  logCard.id = "vision-vpi-quarantine-card";
  const lHead = el("div", "wb-card-head");
  lHead.append(
    el("h2", undefined, "Dual-Slot Quarantined Visual Log"),
    el(
      "span",
      "wb-badge",
      `Rolling Context: ${snapshot.rollingSummaries.length} / ${snapshot.rollingSummaryCapacity}`,
    ),
  );
  const logList = el("div", "wb-stack");
  logList.id = "vision-vpi-quarantine-log";
  if (snapshot.quarantinedLog.length === 0) {
    logList.append(
      el(
        "p",
        "wb-muted",
        snapshot.vaultLocked
          ? "Redacted while vault is locked."
          : "No visual observations logged yet. Arm continuous delta-vision or run the VPI self-test above.",
      ),
    );
  } else {
    for (const entry of snapshot.quarantinedLog) {
      logList.append(renderQuarantineLogEntry(entry));
    }
  }
  logCard.append(lHead, logList);

  root.append(statusCard, anomalyCard, logCard);
  container.append(root);
}
