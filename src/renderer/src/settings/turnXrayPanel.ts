import type { AttentionState } from "../../../core/attention.ts";
import type { DoctorReport } from "../../../core/doctorFix.ts";
import type { ShownTrace } from "../../../core/trace.ts";
import type { TurnBudgetKind } from "../../../core/turnBudget.ts";
import type { HearingHeardFrom, HearingTurn } from "../../../shared/hearingTimeline.ts";
import type { SettingsBridge, SettingsView } from "../../../shared/settings.ts";

/**
 * Phase 3 Developer / X-Ray Control Center panel (`#turn-xray-root`) and `#doctor-status-root`
 * interactive fail-closed `Run Doctor Fix` enhancement (`astra doctor --fix`):
 * - Live Turn X-Ray & Companion Diagnostics strip:
 *   - Heard her after: ms from the end of his speech to the first moment he could hear her
 *     (her first audio, scheduled audio, or a cue), or first words on screen for a typed turn
 *   - A compact table of the last 10 spoken turns, each with its timing details
 *   - VRAM / CPU RAM / ONNX helper pool occupancy
 *   - Active brain tier & cascade route
 *   - AEC ERLE (dB)
 *   - `AttentionArbiter` state & queued digest count
 * - Recent turn latency breakdown from `bridge.traces()`
 * - Fail-closed `Run Doctor Fix (Safe Repairs)` button in `#doctor-status-root`
 *
 * Strictly uses `document.createElement` + `textContent` (zero raw HTML string sinks).
 */

export const TURN_XRAY_ROOT_ID = "turn-xray-root";
export const DOCTOR_STATUS_ROOT_ID = "doctor-status-root";

export interface TurnXrayDiagnosticsSnapshot {
  /** Heard-her-after for the latest spoken turn, in milliseconds (target < 1000 ms). */
  ttfaMs: number | null;
  heardFrom?: HearingHeardFrom;
  /** Newest first, at most 10. Numbers and route only; never any text from the turn. */
  recentHearing?: HearingTurn[];
  /** First words on screen when the latest turn was typed. */
  firstTextMs?: number | null;
  /** The latest turn was typed: never show a spoken number for it. */
  latestTyped?: boolean;
  /** The latest turn ran out of its time budget (absent or null: it did not). */
  budgetStop?: {
    kind: TurnBudgetKind;
    limitMs: number;
    usedMs: number;
    notStarted: string[];
  } | null;
  /** Attached mode: first result is not measured, so say why instead of a bare dash. */
  firstResultUnmeasured?: true;
  vramUsedMb: number | null;
  vramTotalMb: number | null;
  cpuRamUsedMb: number | null;
  cpuRamCapMb: number | null;
  onnxPoolLoaded: number | null;
  onnxPoolCapacity: number | null;
  activeTier: string | null;
  cascadeRoute: string | null;
  aecErleDb: number | null;
  attentionState: AttentionState | null;
  queuedDigestCount?: number;
  takenAt?: string;
}

/** Optional preload/IPC extension hooks `p3-integrator` may expose on `window.aichanSettings`. */
export interface TurnXrayBridgeExtensions {
  getTurnXrayDiagnostics?: () => Promise<TurnXrayDiagnosticsSnapshot | null>;
  runDoctorFix?: () => Promise<DoctorReport>;
}

export interface TurnXrayPanelOptions {
  /** Automatically fetch traces + diagnostics on mount (default `false` for zero-fetch boot). */
  autoLoad?: boolean;
  /** Optional live Companion Diagnostics hook (falls back to `bridge.getTurnXrayDiagnostics`). */
  getDiagnostics?: () => Promise<TurnXrayDiagnosticsSnapshot | null>;
  /** Initial snapshot (useful for deterministic hydration or tests). */
  initialDiagnostics?: Partial<TurnXrayDiagnosticsSnapshot>;
}

export interface DoctorFixEnhanceOptions {
  /** Optional fail-closed `astra doctor --fix` hook (falls back to `bridge.runDoctorFix`). */
  runDoctorFix?: () => Promise<DoctorReport>;
}

export interface TurnXrayPanelHandle {
  syncView(view: SettingsView): void;
  updateDiagnostics(snapshot: Partial<TurnXrayDiagnosticsSnapshot>): void;
  refresh(): Promise<void>;
  unmount(): void;
}

export interface DoctorFixHandle {
  setLocked(locked: boolean): void;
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

function formatGibFromMb(mb: number | null): string {
  if (typeof mb !== "number" || !Number.isFinite(mb) || mb < 0) return "—";
  return `${(mb / 1024).toFixed(1)} GiB`;
}

const BUDGET_KIND_WORDS: Record<TurnBudgetKind, string> = {
  spoken: "spoken turn",
  typed: "typed turn",
  event: "turn she started",
  away: "turn while you were away",
};

const HEARD_FROM_LABEL: Record<HearingHeardFrom, string> = {
  answerStarted: "her first audio",
  answerScheduled: "scheduled audio",
  firstCue: "cue",
};

const HEARD_FROM_DETAIL: Record<HearingHeardFrom, string> = {
  answerStarted: "From her first audio",
  answerScheduled: "From scheduled audio",
  firstCue: "From the cue",
};

const ROUTE_LABEL: Record<HearingTurn["route"], string> = {
  voice: "Voice",
  fast: "Fast command",
};

const MAX_HEARING_ROWS = 10;

function ms(value: number | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? `${Math.round(value)} ms` : "—";
}

function clockTime(startedAt: number): string {
  if (!Number.isFinite(startedAt)) return "—";
  return new Date(startedAt).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function mountTurnXrayPanel(
  root: HTMLElement,
  bridge: SettingsBridge,
  options: TurnXrayPanelOptions = {},
): TurnXrayPanelHandle {
  const ext = bridge as SettingsBridge & TurnXrayBridgeExtensions;
  const diagnosticsFn = options.getDiagnostics ?? ext.getTurnXrayDiagnostics;

  let diag: TurnXrayDiagnosticsSnapshot = {
    ttfaMs: options.initialDiagnostics?.ttfaMs ?? null,
    heardFrom: options.initialDiagnostics?.heardFrom,
    recentHearing: options.initialDiagnostics?.recentHearing ?? [],
    firstTextMs: options.initialDiagnostics?.firstTextMs ?? null,
    latestTyped: options.initialDiagnostics?.latestTyped ?? false,
    firstResultUnmeasured: options.initialDiagnostics?.firstResultUnmeasured,
    vramUsedMb: options.initialDiagnostics?.vramUsedMb ?? null,
    vramTotalMb: options.initialDiagnostics?.vramTotalMb ?? null,
    cpuRamUsedMb: options.initialDiagnostics?.cpuRamUsedMb ?? null,
    cpuRamCapMb: options.initialDiagnostics?.cpuRamCapMb ?? null,
    onnxPoolLoaded: options.initialDiagnostics?.onnxPoolLoaded ?? null,
    onnxPoolCapacity: options.initialDiagnostics?.onnxPoolCapacity ?? null,
    activeTier: options.initialDiagnostics?.activeTier ?? null,
    cascadeRoute: options.initialDiagnostics?.cascadeRoute ?? null,
    aecErleDb: options.initialDiagnostics?.aecErleDb ?? null,
    attentionState: options.initialDiagnostics?.attentionState ?? null,
    queuedDigestCount: options.initialDiagnostics?.queuedDigestCount ?? 0,
    takenAt: options.initialDiagnostics?.takenAt,
  };
  let recentTraces: ShownTrace[] = [];

  const container = el("div", "p3-panel");
  container.dataset["panel"] = "turn-xray";

  const card = el("div", "p3-card");
  const head = el("div", "p3-card-head");
  head.append(el("h3", "p3-title", "Turn X-Ray & Live Companion Diagnostics"));
  const badgeRow = el("div", "p3-badge-row");
  const routeBadge = el("span", "p3-badge p3-badge-ok", "Route: local");
  const attentionBadge = el("span", "p3-badge", "Attention: standby");
  badgeRow.append(routeBadge, attentionBadge);
  head.append(badgeRow);

  const metricsGrid = el("div", "p3-metrics-grid");

  const makeMetric = (
    labelText: string,
    initialValue: string,
    initialDetail: string,
    metricKey: string,
  ): { box: HTMLDivElement; valueEl: HTMLSpanElement; detailEl: HTMLSpanElement } => {
    const box = el("div", "p3-metric");
    box.dataset["metric"] = metricKey;
    const labelEl = el("span", "p3-metric-label", labelText);
    const valueEl = el("span", "p3-metric-value", initialValue);
    const detailEl = el("span", "p3-metric-detail", initialDetail);
    box.append(labelEl, valueEl, detailEl);
    return { box, valueEl, detailEl };
  };

  const ttfaMetric = makeMetric("Heard her after", "— ms", "Target < 1000 ms", "ttfa");
  const vramMetric = makeMetric("VRAM / CPU RAM", "— / —", "ONNX pool: —", "memory-pool");
  const tierMetric = makeMetric("Active Tier & Route", "auto", "Cascade: standby", "tier-route");
  const aecMetric = makeMetric("AEC ERLE", "— dB", "Barge-in echo suppression", "aec-erle");
  const attentionMetric = makeMetric("AttentionArbiter", "standby", "Queued digest: 0", "attention");

  metricsGrid.append(
    ttfaMetric.box,
    vramMetric.box,
    tierMetric.box,
    aecMetric.box,
    attentionMetric.box,
  );

  const actionsRow = el("div", "p3-actions");
  const refreshBtn = el("button", "quiet", "Refresh Turn X-Ray");
  refreshBtn.type = "button";
  refreshBtn.id = "cc-p3-xray-refresh";
  actionsRow.append(refreshBtn);

  const statusLine = el("p", "p3-status");
  statusLine.setAttribute("role", "status");
  statusLine.setAttribute("aria-live", "polite");

  // One collapsed line when the latest turn ran out of its time budget; empty and hidden otherwise.
  const budgetLine = el("details", "p3-budget-stop");
  budgetLine.dataset["budgetStop"] = "";
  budgetLine.hidden = true;

  const hearingList = el("ul", "p3-hearing-list");
  hearingList.setAttribute("aria-label", "Recent spoken turns");

  const tracesList = el("ul", "p3-list");

  card.append(head, metricsGrid, actionsRow, statusLine, budgetLine, hearingList, tracesList);
  container.append(card);
  root.replaceChildren(container);

  const hearingRow = (turn: HearingTurn): HTMLElement => {
    const li = el("li", "p3-hearing-row");
    li.dataset["hearingRow"] = String(turn.seq);
    const details = el("details", "p3-hearing-details");
    const summary = el("summary", "p3-hearing-summary");
    const source = turn.heardFrom ? ` (${HEARD_FROM_LABEL[turn.heardFrom]})` : "";
    const when = clockTime(turn.startedAt);
    const heardPart =
      typeof turn.heardAfterMs === "number"
        ? `Heard after ${ms(turn.heardAfterMs)}${turn.heardFrom ? `, from ${HEARD_FROM_LABEL[turn.heardFrom]}` : ""}`
        : "Not heard";
    summary.setAttribute(
      "aria-label",
      `${heardPart}, at ${when}, ${ROUTE_LABEL[turn.route].toLowerCase()}`,
    );
    const heard = el("span", "p3-hearing-num", `${ms(turn.heardAfterMs)}${source}`);
    if (typeof turn.heardAfterMs === "number" && turn.heardAfterMs > 1000) {
      heard.classList.add("p3-hearing-slow");
    }
    summary.append(
      heard,
      el("span", "p3-hearing-when", when),
      el("span", "p3-hearing-route", ROUTE_LABEL[turn.route]),
    );
    const fields = el("dl", "p3-hearing-fields");
    const field = (key: string, label: string, value: string, hint?: string): void => {
      const dt = el("dt", "p3-hearing-label", label);
      if (hint) dt.title = hint;
      const dd = el("dd", "p3-hearing-num", value);
      dd.dataset["hearingField"] = key;
      fields.append(dt, dd);
    };
    field("transcript", "Transcript", ms(turn.marks.transcript));
    field("firstCue", "Cue", ms(turn.marks.firstCue));
    field("answerScheduled", "Answer scheduled", ms(turn.marks.answerScheduled));
    field("answerStarted", "Answer started", ms(turn.marks.answerStarted));
    field(
      "firstResult",
      "First result",
      turn.marks.firstResult === undefined && diag.firstResultUnmeasured === true
        ? "Not measured when attached"
        : turn.waitedOnHim === true
          ? `${ms(turn.marks.firstResult)} · waited on you`
          : ms(turn.marks.firstResult),
      diag.firstResultUnmeasured === true
        ? "Not measured when the app is attached to a separate background service"
        : undefined,
    );
    field(
      "interruptions",
      "Interruption → silence",
      turn.interruptions.length === 0
        ? "—"
        : turn.interruptions.map((i) => `${ms(i.atMs)} → ${ms(i.silentAfterMs)}`).join(", "),
    );
    details.append(summary, fields);
    li.append(details);
    return li;
  };

  const renderHearing = (): void => {
    hearingList.replaceChildren();
    const turns = (diag.recentHearing ?? []).slice(0, MAX_HEARING_ROWS);
    if (turns.length === 0) {
      hearingList.append(el("li", "p3-note", "No spoken turns yet since the app started"));
      return;
    }
    const header = el("li", "p3-hearing-head");
    header.setAttribute("aria-hidden", "true");
    header.append(
      el("span", "", "Heard after"),
      el("span", "", "When"),
      el("span", "", "Route"),
    );
    hearingList.append(header, ...turns.map(hearingRow));
  };

  const renderBudget = (): void => {
    const stop = diag.budgetStop;
    budgetLine.replaceChildren();
    budgetLine.hidden = !stop;
    if (!stop) return;
    const summary = el("summary", "p3-budget-summary");
    summary.append(
      "Stopped at the time budget: ",
      el("span", "p3-budget-num", `${Math.round(stop.limitMs / 1000)} s`),
      ` for a ${BUDGET_KIND_WORDS[stop.kind] ?? "turn"}, `,
      el("span", "p3-budget-num", `${(stop.usedMs / 1000).toFixed(1)} s`),
      " used",
    );
    budgetLine.append(summary);
    budgetLine.append(
      el(
        "p",
        "p3-budget-detail",
        stop.notStarted.length > 0
          ? `Not started: ${stop.notStarted.join(", ")}`
          : "Wrapped up before her next step.",
      ),
    );
  };

  const render = (): void => {
    renderBudget();
    const heardAfter = diag.ttfaMs;
    if (diag.latestTyped === true) {
      if (typeof diag.firstTextMs === "number") {
        ttfaMetric.valueEl.textContent = `${Math.round(diag.firstTextMs)} ms`;
        ttfaMetric.detailEl.textContent = "First words on screen (typed turn, no audio)";
      } else {
        ttfaMetric.valueEl.textContent = "—";
        ttfaMetric.detailEl.textContent = "Latest turn was typed";
      }
    } else if (heardAfter !== null) {
      ttfaMetric.valueEl.textContent = `${Math.round(heardAfter)} ms`;
      const from = diag.heardFrom ? `${HEARD_FROM_DETAIL[diag.heardFrom]} · ` : "";
      ttfaMetric.detailEl.textContent = `${from}${
        heardAfter <= 1000 ? "within target < 1000 ms" : "above target < 1000 ms"
      }`;
    } else {
      ttfaMetric.valueEl.textContent = "—";
      // A record with no number means nothing of hers was heard for the latest turn.
      ttfaMetric.detailEl.textContent =
        (diag.recentHearing ?? []).length > 0
          ? "Not heard — no answer audio for the latest turn"
          : "Awaiting spoken turn telemetry";
    }

    const vramText =
      diag.vramTotalMb !== null
        ? `${formatGibFromMb(diag.vramUsedMb)} / ${formatGibFromMb(diag.vramTotalMb)}`
        : "—";
    const cpuText =
      diag.cpuRamCapMb !== null
        ? `CPU ${formatGibFromMb(diag.cpuRamUsedMb)} / ${formatGibFromMb(diag.cpuRamCapMb)}`
        : diag.cpuRamUsedMb !== null
          ? `CPU ${formatGibFromMb(diag.cpuRamUsedMb)}`
          : "CPU —";
    const onnxText =
      diag.onnxPoolLoaded !== null
        ? `ONNX pool: ${diag.onnxPoolLoaded}/${diag.onnxPoolCapacity ?? "?"} loaded`
        : "ONNX pool: idle";
    vramMetric.valueEl.textContent = vramText;
    vramMetric.detailEl.textContent = `${cpuText} · ${onnxText}`;

    const tierText = diag.activeTier ?? "auto";
    const routeText = diag.cascadeRoute ?? "local (direct)";
    tierMetric.valueEl.textContent = tierText;
    tierMetric.detailEl.textContent = `Route: ${routeText}`;
    routeBadge.textContent = `Route: ${routeText}`;
    routeBadge.className = routeText.includes("cloud")
      ? "p3-badge p3-badge-warn"
      : routeText.includes("lan")
        ? "p3-badge p3-badge-info"
        : "p3-badge p3-badge-ok";

    if (typeof diag.aecErleDb === "number" && Number.isFinite(diag.aecErleDb)) {
      aecMetric.valueEl.textContent = `${diag.aecErleDb.toFixed(1)} dB`;
      aecMetric.detailEl.textContent =
        diag.aecErleDb >= 12 ? "Echo cancellation healthy" : "Low ERLE — check speaker bleed";
    } else {
      aecMetric.valueEl.textContent = "— dB";
      aecMetric.detailEl.textContent = "Standby (active during duplex speech)";
    }

    const att = diag.attentionState ?? "idle_at_desk";
    const digestCount = diag.queuedDigestCount ?? 0;
    attentionMetric.valueEl.textContent = att;
    attentionMetric.detailEl.textContent =
      att === "gaming" || att === "deep_focus"
        ? `GPU wake suppressed · ${digestCount} queued`
        : `Queued digest: ${digestCount}`;
    attentionBadge.textContent = `Attention: ${att}`;
    attentionBadge.className =
      att === "gaming" || att === "deep_focus"
        ? "p3-badge p3-badge-warn"
        : att === "conversational"
          ? "p3-badge p3-badge-info"
          : "p3-badge p3-badge-ok";

    renderHearing();

    tracesList.replaceChildren();
    if (recentTraces.length === 0) {
      tracesList.append(
        el("li", "p3-note", 'Click "Refresh Turn X-Ray" to inspect recent turn latency traces.'),
      );
      return;
    }

    for (const trace of recentTraces.slice(0, 5)) {
      const li = el("li", "p3-list-item");
      const body = el("div", "p3-item-body");
      const firstWord =
        typeof trace.ms.firstWord === "number" ? `${Math.round(trace.ms.firstWord)}ms first-word` : "n/a";
      const ttsPart =
        typeof trace.ms.tts === "number" ? `, ${Math.round(trace.ms.tts)}ms tts` : "";
      body.append(
        el(
          "span",
          "p3-item-title",
          `${trace.brain} · ${Math.round(trace.ms.whole)}ms total (${firstWord}${ttsPart})`,
        ),
        el(
          "span",
          "p3-item-meta",
          `${trace.summary} · offered ${trace.offered} tool(s)${trace.checks.length > 0 ? ` · ${trace.checks.length} check(s)` : ""}`,
        ),
      );
      li.append(body);
      tracesList.append(li);
    }
  };

  const refresh = async (): Promise<void> => {
    refreshBtn.disabled = true;
    const errors: string[] = [];
    try {
      if (typeof bridge.traces === "function") {
        try {
          recentTraces = await bridge.traces();
        } catch (err: unknown) {
          errors.push(errorMessage(err, "Traces unavailable"));
        }
      }
      if (diagnosticsFn) {
        try {
          const fresh = await diagnosticsFn();
          if (fresh) {
            diag = { ...diag, ...fresh };
          }
        } catch (err: unknown) {
          errors.push(errorMessage(err, "Live diagnostics unavailable"));
        }
      }
      if (errors.length > 0) {
        statusLine.className = "p3-status p3-status-error";
        statusLine.textContent = errors.join(" · ");
      } else {
        statusLine.className = "p3-status p3-status-ok";
        statusLine.textContent = `Turn X-Ray updated (${recentTraces.length} recent turn(s)).`;
      }
    } finally {
      refreshBtn.disabled = false;
      render();
    }
  };

  refreshBtn.addEventListener("click", () => {
    void refresh();
  });

  const syncView = (view: SettingsView): void => {
    const snap = view.vramRecommendation?.snapshot;
    const rec = view.vramRecommendation?.recommendation;
    if (snap) {
      diag = {
        ...diag,
        vramUsedMb: Math.round(
          (snap.usedVramBytes ?? snap.allocatedVramBytes) / (1024 * 1024),
        ),
        vramTotalMb: Math.round(snap.totalVramBytes / (1024 * 1024)),
        cpuRamUsedMb: Math.round(snap.allocatedRamBytes / (1024 * 1024)),
        cpuRamCapMb: Math.round(snap.cpuRamCapBytes / (1024 * 1024)),
      };
    }
    if (view.helperModels) {
      const readyCount = view.helperModels.filter((m) => m.onDisk).length;
      diag = {
        ...diag,
        onnxPoolLoaded: readyCount,
        onnxPoolCapacity: view.helperModels.length,
      };
    }
    const route =
      view.tier10?.modelCascade === true
        ? `cascade (${view.inference?.scope ?? "local"})`
        : `${view.inference?.scope ?? "local"} (direct)`;
    diag = {
      ...diag,
      activeTier: rec?.tier ? `${view.brain} (${rec.tier})` : view.brain,
      cascadeRoute: route,
    };
    render();
  };

  const updateDiagnostics = (snapshot: Partial<TurnXrayDiagnosticsSnapshot>): void => {
    diag = { ...diag, ...snapshot };
    render();
  };

  render();
  if (options.autoLoad === true) {
    void refresh();
  }

  return {
    syncView,
    updateDiagnostics,
    refresh,
    unmount: () => {
      root.replaceChildren();
    },
  };
}

export function mountTurnXrayPanelById(
  bridge: SettingsBridge,
  options: TurnXrayPanelOptions = {},
): TurnXrayPanelHandle | null {
  const root = document.getElementById(TURN_XRAY_ROOT_ID);
  if (!root) return null;
  return mountTurnXrayPanel(root, bridge, options);
}

/**
 * Enhances `#doctor-status-root` with an interactive fail-closed `Run Doctor Fix` action
 * (`astra doctor --fix`) while preserving `#doctor-status-run` from Phase 1 intact.
 */
export function enhanceDoctorStatusPanel(
  root: HTMLElement,
  bridge: SettingsBridge,
  options: DoctorFixEnhanceOptions = {},
): DoctorFixHandle {
  const ext = bridge as SettingsBridge & TurnXrayBridgeExtensions;
  const runFixFn = options.runDoctorFix ?? ext.runDoctorFix;

  let encryptionLocked = false;

  // Avoid duplicate button mounting if enhanced more than once on the same root.
  if (root.dataset["p3DoctorFixWired"] === "1") {
    return {
      setLocked: (locked: boolean) => {
        encryptionLocked = locked;
        const btn = root.querySelector<HTMLButtonElement>('[data-p3-doctor-fix="1"]');
        if (btn) btn.disabled = locked;
      },
      unmount: () => {
        root.dataset["p3DoctorFixWired"] = "";
      },
    };
  }
  root.dataset["p3DoctorFixWired"] = "1";

  const existingCard = root.querySelector<HTMLElement>(".cc-phase1-card");
  const existingActions = root.querySelector<HTMLElement>(".cc-phase1-actions");
  const existingSummary = root.querySelector<HTMLElement>(".cc-phase1-status");
  const existingList = root.querySelector<HTMLUListElement>(".cc-phase1-list");

  let card: HTMLElement;
  let actionsRow: HTMLElement;
  let summaryEl: HTMLElement;
  let listEl: HTMLUListElement;

  const createdStandalone = !existingCard || !existingActions || !existingSummary || !existingList;
  if (createdStandalone) {
    card = el("div", "p3-card");
    const title = el("h3", "p3-title", "Astra Doctor Health & Fail-Closed Repair");
    actionsRow = el("div", "p3-actions");
    const checkBtn = el("button", "quiet", "Run Doctor Check (Read-Only)");
    checkBtn.type = "button";
    checkBtn.dataset["p3DoctorCheck"] = "1";
    summaryEl = el("p", "p3-status");
    summaryEl.setAttribute("role", "status");
    summaryEl.setAttribute("aria-live", "polite");
    listEl = el("ul", "p3-list");

    const targetSummary = summaryEl;
    const targetList = listEl;
    checkBtn.addEventListener("click", () => {
      if (!bridge.getDoctorStatus) {
        targetSummary.textContent = "Read-only doctor check bridge unavailable.";
        return;
      }
      checkBtn.disabled = true;
      targetSummary.textContent = "Running read-only diagnostics…";
      void bridge
        .getDoctorStatus()
        .then((report) => renderDoctorReport(report, targetSummary, targetList))
        .catch((err: unknown) => {
          targetSummary.textContent = errorMessage(err, "Diagnostics unavailable right now.");
        })
        .finally(() => {
          checkBtn.disabled = false;
        });
    });

    actionsRow.append(checkBtn);
    card.append(title, actionsRow, summaryEl, listEl);
    root.replaceChildren(card);
  } else {
    card = existingCard;
    actionsRow = existingActions;
    summaryEl = existingSummary;
    listEl = existingList;
  }

  const fixBtn = el("button", "quiet", "Run Doctor Fix (Safe Repairs)");
  fixBtn.type = "button";
  fixBtn.id = "cc-p3-doctor-fix-btn";
  fixBtn.dataset["p3DoctorFix"] = "1";

  const fixNote = el(
    "p",
    "p3-doctor-fix-note",
    "Fail-closed repair (astra doctor --fix): cleans dead daemon sockets, stale .part downloads, corrupt hardware cache, and POSIX permissions. Never alters mcp-tools.lock.*, exclusions.*, config.enc, keyring slots, or model pins.",
  );

  const renderDoctorReport = (
    report: DoctorReport,
    targetSummary: HTMLElement,
    targetList: HTMLUListElement,
  ): void => {
    const modeLabel = report.fixMode ? "Doctor Fix" : "Doctor Check";
    targetSummary.textContent = `${modeLabel} (${report.ok ? "Healthy" : "Attention needed"}): ${report.summary.ok} ok, ${report.summary.warn} warning(s), ${report.summary.error} error(s), ${report.summary.fixed} fixed, ${report.summary.manualActionRequired} manual action(s).`;
    targetList.replaceChildren();
    for (const f of report.findings) {
      const tag = f.fixed
        ? "FIXED"
        : f.manualAction
          ? "MANUAL ACTION"
          : f.fixable
            ? "FIXABLE"
            : f.severity.toUpperCase();
      const manualSuffix = f.manualAction ? ` — Manual action: ${f.manualAction}` : "";
      const li = el(
        "li",
        `cc-phase1-finding cc-phase1-finding-${f.severity}`,
        `[${tag}] ${f.title}: ${f.summary}${manualSuffix}`,
      );
      targetList.append(li);
    }
  };

  fixBtn.addEventListener("click", () => {
    if (encryptionLocked) {
      summaryEl.textContent =
        "Data vault is locked — refusing automated repairs fail-closed. Unlock your vault first, then retry astra doctor --fix.";
      return;
    }
    fixBtn.disabled = true;
    summaryEl.textContent = "Running fail-closed safe repairs (astra doctor --fix)…";

    if (runFixFn) {
      void runFixFn()
        .then((report) => {
          renderDoctorReport(report, summaryEl, listEl);
        })
        .catch((err: unknown) => {
          summaryEl.textContent = errorMessage(err, "Doctor Fix refused or unavailable.");
        })
        .finally(() => {
          fixBtn.disabled = encryptionLocked;
        });
      return;
    }

    if (bridge.getDoctorStatus) {
      void bridge
        .getDoctorStatus()
        .then((report) => {
          renderDoctorReport(report, summaryEl, listEl);
          const fixableCount = report.findings.filter((f) => f.fixable && !f.fixed).length;
          summaryEl.textContent = `${summaryEl.textContent} (Safe auto-fix is unavailable right now — ${fixableCount} fixable finding(s); run "astra doctor --fix" in terminal.)`;
        })
        .catch((err: unknown) => {
          summaryEl.textContent = errorMessage(err, "Doctor diagnostics unavailable right now.");
        })
        .finally(() => {
          fixBtn.disabled = encryptionLocked;
        });
      return;
    }

    summaryEl.textContent =
      'Safe auto-fix is unavailable right now — run "astra doctor --fix" in terminal.';
    fixBtn.disabled = encryptionLocked;
  });

  actionsRow.append(fixBtn);
  card.append(fixNote);

  return {
    setLocked: (locked: boolean) => {
      encryptionLocked = locked;
      fixBtn.disabled = locked;
    },
    unmount: () => {
      root.dataset["p3DoctorFixWired"] = "";
      if (createdStandalone) {
        root.replaceChildren();
      } else {
        fixBtn.remove();
        fixNote.remove();
      }
    },
  };
}

export function enhanceDoctorStatusPanelById(
  bridge: SettingsBridge,
  options: DoctorFixEnhanceOptions = {},
): DoctorFixHandle | null {
  const root = document.getElementById(DOCTOR_STATUS_ROOT_ID);
  if (!root) return null;
  return enhanceDoctorStatusPanel(root, bridge, options);
}
