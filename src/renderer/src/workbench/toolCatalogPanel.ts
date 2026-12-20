import type {
  ToolCatalogCategory,
  ToolCatalogEntryView,
  ToolCatalogSearchHitView,
  ToolCatalogSearchResponse,
  ToolCatalogSnapshotView,
  ToolCatalogWorkbenchBridge,
} from "../../../shared/v70ToolCatalogIpc.ts";

export interface ToolCatalogPanelDeps {
  toolCatalog: ToolCatalogWorkbenchBridge;
  setStatus(msg: string): void;
  refresh(): Promise<void>;
}

export interface ToolCatalogUiState {
  query: string;
  category: ToolCatalogCategory | "all";
  lastSearch: ToolCatalogSearchResponse | null;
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

function renderPolicyBadge(badge: ToolCatalogEntryView["policyBadge"]): HTMLElement {
  const pill = el(
    "span",
    badge.taintsOnOutput ? "wb-badge wb-badge-warn" : "wb-badge wb-badge-ok",
    badge.label,
  );
  pill.dataset["trustLevel"] = badge.trustLevel;
  pill.dataset["mcp10DualGate"] = String(badge.mcp10DualGate);
  pill.dataset["taintsOnOutput"] = String(badge.taintsOnOutput);
  return pill;
}

function renderHitCard(hit: ToolCatalogSearchHitView): HTMLElement {
  const card = el("div", "wb-card");
  card.dataset["toolName"] = hit.name;

  const head = el("div", "wb-card-head");
  head.append(
    el("strong", undefined, hit.name),
    el("span", "wb-badge", `${hit.category} · Tier ${hit.tier}`),
    renderPolicyBadge(hit.policyBadge),
  );

  const desc = el("p", "wb-muted", hit.description);
  const scores = el(
    "p",
    "wb-muted",
    `Combined: ${hit.combinedScore.toFixed(3)} · BM25: ${hit.bm25Score.toFixed(3)} · TDWA: ${hit.tdwaScore.toFixed(3)} · Params: ${hit.paramSummary}`,
  );
  card.append(head, desc, scores);
  return card;
}

/**
 * Pure DOM Workbench *Tool Catalog & Search* inspector (Phase v7.0 Track 2).
 * Built strictly via `document.createElement` and `textContent`.
 */
export function renderWorkbenchToolCatalogPanel(
  container: HTMLElement,
  snapshot: ToolCatalogSnapshotView,
  uiState: ToolCatalogUiState,
  deps: ToolCatalogPanelDeps,
): void {
  container.replaceChildren();

  // 1. Header & Tier-0 Prefix Budget Card
  const summaryCard = el("section", "wb-card");
  summaryCard.id = "tool-catalog-summary";
  const head = el("div", "wb-card-head");
  const title = el("h2", undefined, "2-Tier Immutable Deferred Tool Catalog");
  const budgetPill = el(
    "span",
    snapshot.withinPrefixBudget ? "wb-badge wb-badge-ok" : "wb-badge wb-badge-warn",
    `Tier-0 Prefix: ${snapshot.tier0PrefixTokensEstimate} / ${snapshot.tier0PrefixTokenBudget} tokens`,
  );
  budgetPill.id = "tool-catalog-prefix-budget";
  const mutPill = el(
    "span",
    "wb-badge wb-badge-ok",
    `messages[0] mutations: ${snapshot.messages0Mutations}`,
  );
  mutPill.id = "tool-catalog-messages0-badge";
  head.append(title, budgetPill, mutPill);

  const metricsRow = el("div", "wb-metrics");
  const mTotal = el("div", "wb-metric");
  mTotal.id = "tool-catalog-total-indexed";
  mTotal.append(
    el("span", "wb-muted", "Total Indexed Tools"),
    el(
      "strong",
      undefined,
      `${snapshot.totalIndexedCount} (+2 meta) (${snapshot.tier0Count} Tier-0 · ${snapshot.deferredCount} Deferred)`,
    ),
  );
  const mPrefixHash = el("div", "wb-metric");
  mPrefixHash.id = "tool-catalog-prefix-hash";
  mPrefixHash.append(
    el("span", "wb-muted", "Immutable Prefix SHA-256"),
    el("strong", undefined, snapshot.tier0PrefixSha256.slice(0, 16)),
  );
  const mBreakdown = el("div", "wb-metric");
  mBreakdown.id = "tool-catalog-category-breakdown";
  const cats = Object.entries(snapshot.categoryCounts)
    .filter(([, count]) => count > 0)
    .map(([cat, count]) => `${cat}: ${count}`)
    .join(" · ");
  mBreakdown.append(
    el("span", "wb-muted", "Indexed Categories"),
    el("strong", undefined, cats || "builtin: 0"),
  );
  metricsRow.append(mTotal, mPrefixHash, mBreakdown);

  const tier0List = el(
    "p",
    "wb-muted",
    `Pinned Tier-0 Prefix Tools: ${snapshot.tier0Tools.join(", ")}`,
  );
  tier0List.id = "tool-catalog-tier0-list";

  summaryCard.append(head, metricsRow, tier0List);

  // 2. Interactive Live BM25 + ScaleMCP TDWA Search Card
  const searchCard = el("section", "wb-card");
  searchCard.id = "tool-catalog-search-card";
  searchCard.append(
    el("h3", undefined, "Interactive BM25 + ScaleMCP TDWA Search Preview"),
    el(
      "p",
      "wb-muted",
      "Passive tool_search returns compact sanitized schemas in role: \"tool\" without tainting clean turns. Every invoke_tool call enforces grammarGuard + guarded() + MCP10 dual-gate + ToolSequenceGuard + ShadowIfcTracker.",
    ),
  );

  const controls = el("div", "wb-actions");
  const queryInput = el("input");
  queryInput.id = "tool-catalog-search-input";
  queryInput.type = "text";
  queryInput.placeholder = "Search 200+ tools by intent (e.g. dim bedroom light, list github issues, calendar)...";
  queryInput.value = uiState.query;
  queryInput.setAttribute("aria-label", "Search deferred tool catalog");

  const catSelect = el("select");
  catSelect.id = "tool-catalog-category-select";
  catSelect.setAttribute("aria-label", "Tool category filter");
  const categoryOptions: readonly { value: ToolCatalogCategory | "all"; label: string }[] = [
    { value: "all", label: "All Categories" },
    { value: "builtin", label: "Built-in OS" },
    { value: "mcp", label: "MCP Servers" },
    { value: "webmcp", label: "WebMCP Browser" },
    { value: "matter", label: "Matter 1.4 Local" },
    { value: "a2a", label: "AAIF A2A Fleet" },
    { value: "plugin", label: "Sandboxed Plugins" },
    { value: "workflow", label: "Ratified Workflows" },
  ];
  for (const optDef of categoryOptions) {
    const opt = el("option", undefined, optDef.label);
    opt.value = optDef.value;
    if (optDef.value === uiState.category) opt.selected = true;
    catSelect.append(opt);
  }

  const searchBtn = el("button", "btn-primary", "Search Catalog");
  searchBtn.id = "tool-catalog-search-btn";
  searchBtn.type = "button";

  const syncBtn = el("button", "btn-secondary", "Sync MCP & Peers");
  syncBtn.id = "tool-catalog-sync-btn";
  syncBtn.type = "button";

  controls.append(queryInput, catSelect, searchBtn, syncBtn);
  searchCard.append(controls);

  const resultsBox = el("div", "wb-stack");
  resultsBox.id = "tool-catalog-search-results";

  const renderSearchResults = (res: ToolCatalogSearchResponse | null): void => {
    resultsBox.replaceChildren();
    if (!res) {
      resultsBox.append(
        el("p", "wb-muted", "Enter a query and click Search Catalog to preview BM25 + TDWA ranking."),
      );
      return;
    }
    const meta = el(
      "p",
      "wb-muted",
      `Query "${res.query}" (${res.category}) -> ${res.hits.length} match(es) from ${res.totalIndexedCount} indexed tools in ${res.latencyMs.toFixed(2)} ms`,
    );
    meta.id = "tool-catalog-search-meta";
    resultsBox.append(meta);
    if (res.hits.length === 0) {
      resultsBox.append(el("p", "wb-muted", "No tools matched this query."));
      return;
    }
    for (const hit of res.hits) {
      resultsBox.append(renderHitCard(hit));
    }
  };

  renderSearchResults(uiState.lastSearch);
  searchCard.append(resultsBox);

  const runSearch = async (): Promise<void> => {
    uiState.query = queryInput.value.trim();
    uiState.category = (catSelect.value as ToolCatalogCategory | "all") || "all";
    if (!uiState.query) {
      uiState.lastSearch = null;
      renderSearchResults(null);
      return;
    }
    searchBtn.disabled = true;
    try {
      const res = await deps.toolCatalog.search({
        query: uiState.query,
        category: uiState.category,
        topK: 6,
      });
      uiState.lastSearch = res;
      renderSearchResults(res);
      deps.setStatus(`Tool catalog search: ${res.hits.length} match(es) in ${res.latencyMs.toFixed(2)} ms.`);
    } catch (error) {
      deps.setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      searchBtn.disabled = false;
    }
  };

  searchBtn.addEventListener("click", () => {
    void runSearch();
  });
  queryInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void runSearch();
    }
  });
  catSelect.addEventListener("change", () => {
    uiState.category = (catSelect.value as ToolCatalogCategory | "all") || "all";
    if (queryInput.value.trim()) void runSearch();
  });
  syncBtn.addEventListener("click", () => {
    void (async () => {
      syncBtn.disabled = true;
      try {
        await deps.toolCatalog.sync();
        deps.setStatus("Synced deferred tool catalog.");
        await deps.refresh();
      } catch (error) {
        deps.setStatus(error instanceof Error ? error.message : String(error));
      } finally {
        syncBtn.disabled = false;
      }
    })();
  });

  // 3. Indexed Tool Inventory Preview (with MCP10 / Taint Policy Badges)
  const inventoryCard = el("section", "wb-card");
  inventoryCard.id = "tool-catalog-inventory";
  inventoryCard.append(
    el(
      "h3",
      undefined,
      `Indexed Tools & MCP10/Taint Policies (showing ${Math.min(24, snapshot.tools.length)} of ${snapshot.tools.length})`,
    ),
  );
  const table = el("table", "wb-table");
  const thead = el("thead");
  const headRow = el("tr");
  for (const col of ["Tool", "Category / Tier", "Params", "MCP10 & Taint Policy"]) {
    headRow.append(el("th", undefined, col));
  }
  thead.append(headRow);
  const tbody = el("tbody");
  for (const tool of snapshot.tools.slice(0, 24)) {
    const tr = el("tr");
    tr.append(
      el("td", undefined, tool.name),
      el("td", undefined, `${tool.category} · T${tool.tier}`),
      el("td", undefined, tool.paramSummary),
    );
    const policyCell = el("td");
    policyCell.append(renderPolicyBadge(tool.policyBadge));
    tr.append(policyCell);
    tbody.append(tr);
  }
  table.append(thead, tbody);
  inventoryCard.append(table);

  container.append(summaryCard, searchCard, inventoryCard);
}
