import type {
  StudioToolsBridge,
  TurnInferenceTelemetry,
  TurnXrayItem,
  TurnXraySnapshot,
  TurnXrayTtcKvSummary,
} from "../../../shared/studioTools.ts";
import { el } from "./dom.ts";

function formatPct(ratio: number | null | undefined): string {
  if (typeof ratio !== "number" || !Number.isFinite(ratio)) return "—";
  return `${(ratio * 100).toFixed(1)}%`;
}

function formatMs(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
  return `${Math.round(ms)}ms`;
}

function tierBadgeClass(tier: TurnInferenceTelemetry["ttcTier"]): string {
  if (tier === "no_think") return "badge ok";
  if (tier === "short_think") return "badge";
  return "badge warn";
}

function renderTtcKvSummaryCard(
  host: HTMLElement,
  summary: TurnXrayTtcKvSummary | undefined,
  handlers: {
    studio: StudioToolsBridge;
    setStatus(msg: string): void;
    refresh(): Promise<void>;
  },
): void {
  const card = el("div", "card stack");
  card.id = "xray-ttc-kv-summary";

  const head = el("div", "row-between");
  head.append(el("h2", undefined, "Adaptive TTC, Immutable KV Prefix & Speculative Telemetry"));

  const refreshBtn = el("button", "btn-primary", "Refresh TTC/KV Telemetry");
  refreshBtn.id = "xray-refresh-ttc-kv";
  refreshBtn.type = "button";
  refreshBtn.addEventListener("click", async () => {
    try {
      const snap = await handlers.studio.getTtcKvTelemetry();
      const reuse = formatPct(snap.summary.meanKvReuseRatio);
      handlers.setStatus(
        `TTC/KV refreshed: ${snap.summary.totalTurnsWithTelemetry} turn(s), mean KV reuse ${reuse}, spec=${snap.summary.activeSpecType}.`,
      );
      await handlers.refresh();
    } catch (error) {
      handlers.setStatus(error instanceof Error ? error.message : String(error));
    }
  });
  head.append(refreshBtn);
  card.append(head);

  if (!summary || summary.totalTurnsWithTelemetry === 0) {
    card.append(
      el(
        "div",
        "muted",
        "No live TTC/KV inference telemetry recorded yet. Send a chat or voice turn to populate slot-0 KV reuse, TTC tier, and speculative metrics.",
      ),
    );
    host.append(card);
    return;
  }

  const tierLine = el("div", "mono");
  tierLine.id = "xray-summary-tiers";
  tierLine.textContent =
    `TTC Tiers (${summary.totalTurnsWithTelemetry} turns): ` +
    `no_think=${summary.tierCounts.no_think} · ` +
    `short_think=${summary.tierCounts.short_think} · ` +
    `deep_verify=${summary.tierCounts.deep_verify}`;

  const kvLine = el("div", "mono");
  kvLine.id = "xray-summary-kv";
  kvLine.textContent =
    `KV Prefix Reuse: ${formatPct(summary.meanKvReuseRatio)} ` +
    `(cache_n=${summary.totalCacheTokens}, prompt_n=${summary.totalPromptTokens}) · ` +
    `slot-0 flushes=${summary.slot0FlushCount}`;

  const perfLine = el("div", "mono");
  perfLine.id = "xray-summary-perf";
  perfLine.textContent =
    `Median TTFT: ${formatMs(summary.medianTtftMs)} ` +
    `(voice median: ${formatMs(summary.voiceMedianTtftMs)}) · ` +
    `Speculative: ${summary.activeSpecType} ` +
    `(accept=${formatPct(summary.meanSpecAcceptanceRate)}, auto-disabled=${summary.specAutoDisabledCount})`;

  card.append(tierLine, kvLine, perfLine);
  host.append(card);
}

/** Renders the Turn X-Ray waterfall, TTC/KV/Speculative telemetry, token meter, and conflict resolver panel. */
export function renderWorkbenchXrayPanel(
  container: HTMLElement,
  xray: TurnXraySnapshot,
  state: { selectedTurnId: string | null },
  handlers: {
    studio: StudioToolsBridge;
    setStatus(msg: string): void;
    refresh(): Promise<void>;
  },
): void {
  container.replaceChildren();

  const layout = el("div", "xray-layout");
  const listCard = el("div", "card turn-list");
  listCard.append(el("h2", undefined, `Recent Turns (${xray.turns.length})`));
  const detailHost = el("div", "stack");

  renderTtcKvSummaryCard(detailHost, xray.ttcKvSummary, handlers);

  if (xray.turns.length === 0) {
    listCard.append(el("p", "muted", "No non-withheld turns recorded yet."));
  } else {
    const chosen = xray.turns.find((t) => t.id === state.selectedTurnId) ?? xray.turns[0];
    if (chosen) state.selectedTurnId = chosen.id;

    for (const t of xray.turns) {
      const btn = el("button", `turn-item${t.id === state.selectedTurnId ? " active" : ""}`);
      btn.type = "button";
      const line1 = el("div", "row-between");
      line1.append(
        el("strong", undefined, `${t.at.slice(11, 19)} · ${t.kind}`),
        el("span", "badge", `${t.wholeMs}ms · ${t.calls.length} calls`),
      );
      btn.append(line1);
      if (t.inferenceTelemetry) {
        const tel = t.inferenceTelemetry;
        const metaRow = el("div", "row-between mono");
        metaRow.append(
          el("span", tierBadgeClass(tel.ttcTier), `${tel.ttcTier} · slot ${tel.slotId}`),
          el("span", "badge", `KV ${formatPct(tel.kvReuseRatio)} · TTFT ${formatMs(tel.ttftMs)}`),
        );
        btn.append(metaRow);
      }
      btn.append(el("div", "mono", t.said.slice(0, 68) || "(empty)"));
      btn.addEventListener("click", () => {
        state.selectedTurnId = t.id;
        renderWorkbenchXrayPanel(container, xray, state, handlers);
      });
      listCard.append(btn);
    }

    if (chosen) renderTurnDetailCard(detailHost, chosen);
  }

  // Conflict & duplicate memory auditor
  const auditCard = el("div", "card stack");
  auditCard.append(
    el(
      "h2",
      undefined,
      `Contradictions (${xray.contradictions.length}) & Near-Duplicates (${xray.nearDuplicates.length})`,
    ),
  );
  if (xray.contradictions.length === 0 && xray.nearDuplicates.length === 0) {
    auditCard.append(el("div", "muted", "No conflicting or duplicate memories detected."));
  }
  for (const c of xray.contradictions) {
    const row = el("div", "list-row row-between");
    row.append(el("span", undefined, c.prompt));
    const keepId = c.memoryIds[0];
    const dropIds = c.memoryIds.slice(1);
    if (keepId && dropIds.length > 0) {
      const btn = el("button", "btn-primary", "Keep First & Drop Stale");
      btn.type = "button";
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        try {
          const res = await handlers.studio.resolveMemoryConflict(keepId, dropIds);
          handlers.setStatus(res.message);
          await handlers.refresh();
        } catch (err) {
          handlers.setStatus(err instanceof Error ? err.message : String(err));
        } finally {
          btn.disabled = false;
        }
      });
      row.append(btn);
    }
    auditCard.append(row);
  }
  for (const pair of xray.nearDuplicates.slice(0, 12)) {
    const row = el("div", "list-row row-between mono");
    row.append(el("span", undefined, `[${Math.round(pair.jaccard * 100)}%] "${pair.aText}" vs "${pair.bText}"`));
    const btn = el("button", undefined, "Keep A, Remove B");
    btn.type = "button";
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      try {
        const res = await handlers.studio.resolveMemoryConflict(pair.aId, [pair.bId]);
        handlers.setStatus(res.message);
        await handlers.refresh();
      } catch (err) {
        handlers.setStatus(err instanceof Error ? err.message : String(err));
      } finally {
        btn.disabled = false;
      }
    });
    row.append(btn);
    auditCard.append(row);
  }
  detailHost.append(auditCard);

  layout.append(listCard, detailHost);
  container.append(layout);
}

function renderTurnDetailCard(host: HTMLElement, turn: TurnXrayItem): void {
  const card = el("div", "card stack");
  const head = el("div", "row-between");
  head.append(
    el("h2", undefined, `Turn ${turn.at.slice(11, 19)} (${turn.brain})`),
    el("span", "badge", `${turn.wholeMs}ms total · first word ${turn.firstWordMs ?? "—"}ms`),
  );
  card.append(
    head,
    el("div", "mono", `Prompt: ${turn.said}`),
    el("div", "mono", `Reply: ${turn.replyPreview || "(empty)"}`),
  );

  if (turn.inferenceTelemetry) {
    const tel = turn.inferenceTelemetry;
    const ttcSection = el("div", "stack");
    ttcSection.id = "xray-turn-ttc-kv-detail";

    const badgeRow = el("div", "row-between");
    const tierBadge = el("span", tierBadgeClass(tel.ttcTier), `TTC: ${tel.ttcTier}`);
    tierBadge.id = "xray-turn-ttc-tier";
    const slotBadge = el(
      "span",
      tel.slot0Flushed ? "badge warn" : "badge ok",
      `Slot ${tel.slotId}${tel.slot0Flushed ? " (flushed)" : " (warm)"}`,
    );
    slotBadge.id = "xray-turn-slot-id";
    badgeRow.append(tierBadge, slotBadge);

    const kvReuseEl = el("div", "mono");
    kvReuseEl.id = "xray-turn-kv-reuse";
    kvReuseEl.textContent =
      `KV Reuse: ${formatPct(tel.kvReuseRatio)} ` +
      `(timings.cache_n=${tel.cacheN ?? "—"}, prompt_n=${tel.promptN ?? "—"}) · ` +
      `TTFT: ${formatMs(tel.ttftMs)} · ` +
      `Decode: ${tel.predictedPerSecond !== null ? `${tel.predictedPerSecond.toFixed(1)} tok/s` : "—"} · ` +
      `Thought tokens: ${tel.thoughtTokens}`;

    const specEl = el("div", "mono");
    specEl.id = "xray-turn-spec-status";
    specEl.textContent =
      `Speculative: ${tel.specType} ` +
      `(acceptance: ${formatPct(tel.specAcceptanceRate)}${tel.specAutoDisabled ? ", auto-fallback DISABLED" : ""})` +
      (tel.verifierRan
        ? ` · Slot-${tel.verifierSlotId ?? 1} Verifier: ${tel.verifierPassed ? "PASS" : "FLAGGED"}`
        : "");

    const kvBar = el("div", "budget-meter");
    const kvFill = el("div", "budget-fill");
    const clampedReuse =
      typeof tel.kvReuseRatio === "number" && Number.isFinite(tel.kvReuseRatio)
        ? Math.max(0, Math.min(1, tel.kvReuseRatio))
        : 0;
    kvFill.style.width = `${Math.round(clampedReuse * 100)}%`;
    kvBar.append(kvFill);

    ttcSection.append(
      el("strong", undefined, "TTC Router, KV Cache & Speculative Telemetry"),
      badgeRow,
      kvBar,
      kvReuseEl,
      specEl,
    );
    if (tel.ttcReasons && tel.ttcReasons.length > 0) {
      ttcSection.append(
        el(
          "div",
          "muted mono",
          `Route (${tel.routingMs !== undefined ? `${tel.routingMs}ms` : "<1ms"}): ${tel.ttcReasons.join(", ")}`,
        ),
      );
    }
    card.append(ttcSection);
  }

  const bar = el("div", "waterfall-bar");
  const totalPct = Math.max(1, turn.waterfall.reduce((s, x) => s + x.percent, 0));
  for (const st of turn.waterfall) {
    const seg = el("div", `seg-${st.stage}`);
    seg.style.width = `${Math.max(4, (st.percent / totalPct) * 100)}%`;
    seg.title = `${st.label}: ${st.ms}ms (${st.percent}%)`;
    bar.append(seg);
  }
  card.append(el("strong", undefined, "Latency Waterfall"), bar);
  for (const st of turn.waterfall) {
    card.append(el("div", "mono", `• ${st.label}: ${st.ms}ms (${st.percent}%)`));
  }

  const budget = turn.tokenBudget;
  const meter = el("div", "budget-meter");
  const fill = el("div", "budget-fill");
  fill.style.width = `${Math.round(budget.utilizationRatio * 100)}%`;
  meter.append(fill);
  card.append(
    el("strong", undefined, "Context Token Budget"),
    meter,
    el(
      "div",
      "mono",
      `Held ${budget.heldTokens} / ${budget.contextLimit} tokens (Prompt ${budget.promptTokens}, Output ${budget.completionTokens})`,
    ),
  );

  for (const c of turn.calls) {
    const row = el("div", "row-between mono");
    row.append(
      el("span", undefined, `${c.tool} (${c.ms}ms) ${c.inputPreview}`),
      el("span", `badge ${c.outcome === "done" ? "ok" : "warn"}`, c.outcome),
    );
    card.append(row);
  }

  host.append(card);
}
