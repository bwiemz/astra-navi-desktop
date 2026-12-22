import type { ActionPreview } from "../../../core/riskRules.ts";
import type {
  WebMcpInspectorSnapshot,
  WebMcpWorkbenchBridge,
} from "../../../shared/v61IfcWebMcpIpc.ts";
import { el } from "./dom.ts";

/**
 * Live Workbench *Browser Tools* Inspector (`src/renderer/src/workbench/browserTools.ts`).
 *
 * Displays Chrome 150+ WebMCP (`document.modelContext ?? navigator.modelContext` + declarative
 * `<form toolname="..." tooldescription="...">`) discovered origins, sanitized `<= 12 KB`
 * schemas, live `ShadowIfcTracker` `untrusted_external` taint state, 4-row `ActionPreview`
 * dry-run inspection, origin approvals, and the fail-closed mutation kill-switch toggle.
 *
 * Pure DOM construction (`document.createElement` / `textContent`), zero unsafe HTML sinks.
 */

function apiSurfaceLabel(surface: string): string {
  switch (surface) {
    case "document.modelContext":
      return "Chrome 150+ document.modelContext";
    case "navigator.modelContext":
      return "Legacy navigator.modelContext";
    case "declarative-only":
      return "Declarative HTML <form>";
    case "mixed":
      return "Imperative + Declarative <form>";
    default:
      return surface;
  }
}

function renderInlineActionPreview(host: HTMLElement, preview: ActionPreview): void {
  const card = preview.impactCard;
  const box = el("div", "card stack");
  box.dataset["role"] = "webmcp-action-preview";

  const reversible = card ? card.reversible : !preview.irreversible;
  const badgeLabel = card ? card.snapshotBadge : preview.irreversible ? "Irreversible" : "Read-only";

  const head = el("div", "row-between");
  head.append(
    el("strong", undefined, "4-Row ActionPreview Impact Card"),
    el("span", `badge ${reversible ? "ok" : "critical"}`, badgeLabel),
  );
  box.append(head);

  const r1 = el("div", "list-row");
  r1.append(
    el("strong", undefined, "1. Action & Exact Target: "),
    el(
      "span",
      "mono",
      card ? `${card.actionLabel} → ${card.exactTarget}` : preview.summary,
    ),
  );
  const r2 = el("div", "list-row");
  r2.append(
    el("strong", undefined, "2. Reversibility: "),
    el(
      "span",
      undefined,
      card
        ? `${card.snapshotBadge} (${card.reversible ? "reversible" : "cannot be auto-undone"})`
        : badgeLabel,
    ),
  );
  const r3 = el("div", "list-row");
  r3.append(
    el("strong", undefined, "3. Blast Radius: "),
    el("span", undefined, card ? card.blastRadiusLabel : preview.blastRadius),
  );
  const r4 = el("details");
  const r4Sum = el(
    "summary",
    undefined,
    `4. Counterfactual Dry-Run${card?.counterfactualSummary ? `: ${card.counterfactualSummary}` : ""}`,
  );
  const r4Body = el(
    "pre",
    "mono",
    card?.counterfactualDiff ?? "No local file diff (browser origin call).",
  );
  r4.append(r4Sum, r4Body);

  box.append(r1, r2, r3, r4);
  host.replaceChildren(box);
}

export function renderWorkbenchBrowserToolsPanel(
  container: HTMLElement,
  snapshot: WebMcpInspectorSnapshot,
  ops: {
    webMcp: WebMcpWorkbenchBridge;
    setStatus(msg: string): void;
    refresh(): Promise<void>;
  },
): void {
  const wrap = el("div", "stack");
  wrap.id = "webmcp-browser-tools-root";

  // 1. Kill-Switch & IFC Taint Control Banner
  const controlCard = el("div", "card stack");
  const controlTop = el("div", "row-between");
  const ks = snapshot.killSwitch;
  controlTop.append(
    el("strong", undefined, "Chrome 150+ WebMCP Policy Bridge & Kill-Switch"),
    el(
      "span",
      `badge ${ks.mutationsDisabled ? "critical" : "ok"}`,
      ks.mutationsDisabled ? "Mutations Disabled (Kill-Switch Active)" : "Policy Bridge Armed",
    ),
  );
  controlCard.append(
    controlTop,
    el(
      "p",
      "muted",
      "Feature-detects Chrome 150+ document.modelContext (with navigator.modelContext fallback) and declarative HTML <form toolname=\"...\"> annotations. Every tool binds strictly to (tabId, frameId === 0, exactOrigin, documentSessionNonce), strips MCPTox prompt-injection smuggling on intake (<= 12 KB), refuses cross-origin iframes and cookie exfiltration, and labels all outputs untrusted_external.",
    ),
  );

  const statusMeta = el("div", "btn-row");
  statusMeta.append(
    el("span", "badge", `Discovered Origins: ${snapshot.origins.length}`),
    el("span", "badge", `Registered Tools: ${snapshot.registeredTools.length}`),
    el("span", "badge", `Kill-Switch Incidents: ${ks.incidentCount}`),
    el(
      "span",
      `badge ${snapshot.taintState.tainted ? "warn" : "ok"}`,
      snapshot.taintState.tainted
        ? `IFC Tainted (${snapshot.taintState.webMcpTaintEntries} WebMCP)`
        : "IFC Clean (Zero Schema-Level Taint)",
    ),
  );
  if (snapshot.handsOff) {
    statusMeta.append(el("span", "badge critical", "Hands-Off Active (All Mutations Blocked)"));
  }
  controlCard.append(statusMeta);

  if (ks.mutationsDisabled && ks.reason) {
    const reasonEl = el("p", "muted", `Last kill-switch trigger: ${ks.reason}`);
    reasonEl.id = "webmcp-kill-switch-reason";
    controlCard.append(reasonEl);
  }

  const taintBanner = el("div", "list-row");
  taintBanner.id = "webmcp-taint-summary";
  taintBanner.textContent = `IFC Taint State: ${snapshot.taintState.summary}`;
  controlCard.append(taintBanner);

  const ksRow = el("div", "toolbar");
  const disableBtn = el("button", "btn-danger", "Disable WebMCP Mutations");
  disableBtn.id = "webmcp-disable-mutations";
  disableBtn.type = "button";
  disableBtn.disabled = ks.mutationsDisabled;
  disableBtn.addEventListener("click", async () => {
    disableBtn.disabled = true;
    try {
      await ops.webMcp.disableMutations("workbench_manual_kill_switch");
      ops.setStatus("WebMCP mutations disabled fail-closed.");
      await ops.refresh();
    } catch (error) {
      ops.setStatus(error instanceof Error ? error.message : String(error));
    }
  });

  const confirmLabel = el("label", "btn-row");
  const confirmCb = document.createElement("input");
  confirmCb.type = "checkbox";
  confirmCb.id = "webmcp-captain-confirm-reset";
  confirmCb.setAttribute("aria-label", "Captain confirms resetting WebMCP kill-switch");
  confirmLabel.append(confirmCb, el("span", "muted", "Captain confirms reset"));

  const resetBtn = el("button", "btn-primary", "Reset Kill-Switch");
  resetBtn.id = "webmcp-reset-mutations";
  resetBtn.type = "button";
  resetBtn.disabled = !ks.mutationsDisabled;
  resetBtn.addEventListener("click", async () => {
    if (!confirmCb.checked) {
      ops.setStatus("Check 'Captain confirms reset' before re-enabling WebMCP mutations.");
      return;
    }
    resetBtn.disabled = true;
    try {
      await ops.webMcp.resetMutations({
        captainConfirmed: true,
        auditReason: "workbench_captain_reset",
      });
      ops.setStatus("WebMCP kill-switch reset by Captain.");
      await ops.refresh();
    } catch (error) {
      ops.setStatus(error instanceof Error ? error.message : String(error));
    }
  });

  ksRow.append(disableBtn, confirmLabel, resetBtn);
  controlCard.append(ksRow);
  wrap.append(controlCard);

  // 2. Discovered & Approved Origins
  const originsCard = el("div", "card stack");
  originsCard.append(
    el("h2", undefined, "Discovered Origins & Origin-Scoped Approvals"),
    el(
      "p",
      "muted",
      "Only explicitly allowlisted non-banking origins may expose WebMCP tools. Cross-origin iframes and banking/financial origins are always rejected.",
    ),
  );

  if (snapshot.origins.length === 0) {
    originsCard.append(
      el(
        "div",
        "muted",
        "No live browser origins have registered WebMCP tools in this session yet.",
      ),
    );
  } else {
    for (const origin of snapshot.origins) {
      const row = el("div", "list-row row-between");
      const info = el("div");
      info.append(
        el("div", "mono", `${origin.exactOrigin} (tab #${origin.tabId} · #${origin.originHash})`),
        el(
          "div",
          "muted",
          `${apiSurfaceLabel(origin.apiSurface)} · ${origin.toolCount} tool(s) ` +
            `(${origin.readOnlyCount} read-only, ${origin.mutatingCount} mutating, ` +
            `${origin.declarativeCount} declarative <form>)` +
            (origin.mcptoxStrippedTotal > 0
              ? ` · ${origin.mcptoxStrippedTotal} MCPTox directive(s) stripped`
              : ""),
        ),
      );
      const actions = el("div", "btn-row");
      actions.append(
        el(
          "span",
          `badge ${origin.approved ? "ok" : "warn"}`,
          origin.approved ? "Origin Approved" : "Unapproved",
        ),
      );
      const toggleOriginBtn = el(
        "button",
        origin.approved ? "btn-danger" : "btn-primary",
        origin.approved ? "Revoke Origin" : "Approve Origin",
      );
      toggleOriginBtn.type = "button";
      toggleOriginBtn.addEventListener("click", async () => {
        toggleOriginBtn.disabled = true;
        try {
          const res = await ops.webMcp.setOriginApproved({
            origin: origin.exactOrigin,
            approved: !origin.approved,
          });
          ops.setStatus(
            res.ok
              ? `${origin.approved ? "Revoked" : "Approved"} WebMCP origin ${origin.exactOrigin}.`
              : (res.error ?? "Failed to update origin approval."),
          );
          await ops.refresh();
        } catch (err) {
          ops.setStatus(err instanceof Error ? err.message : String(err));
        } finally {
          toggleOriginBtn.disabled = false;
        }
      });
      actions.append(toggleOriginBtn);
      row.append(info, actions);
      originsCard.append(row);
    }
  }

  if (snapshot.allowedOrigins.length > 0) {
    const allowListRow = el("div", "btn-row");
    allowListRow.append(el("span", "muted", "Allowlisted origins:"));
    for (const allowed of snapshot.allowedOrigins) {
      const chip = el("span", "badge ok mono", allowed);
      allowListRow.append(chip);
    }
    originsCard.append(allowListRow);
  }

  const originForm = el("div", "toolbar");
  const originInput = document.createElement("input");
  originInput.id = "webmcp-origin-input";
  originInput.type = "text";
  originInput.placeholder = "https://docs.example.com";
  originInput.setAttribute("aria-label", "WebMCP origin URL to approve");
  const addOriginBtn = el("button", "btn-primary", "Approve Origin");
  addOriginBtn.id = "webmcp-origin-approve-btn";
  addOriginBtn.type = "button";
  addOriginBtn.addEventListener("click", async () => {
    const val = originInput.value.trim();
    if (!val) {
      ops.setStatus("Enter a WebMCP origin URL to approve.");
      return;
    }
    addOriginBtn.disabled = true;
    try {
      const res = await ops.webMcp.setOriginApproved({ origin: val, approved: true });
      ops.setStatus(res.ok ? `Approved WebMCP origin ${val}.` : (res.error ?? "Origin rejected."));
      if (res.ok) originInput.value = "";
      await ops.refresh();
    } catch (err) {
      ops.setStatus(err instanceof Error ? err.message : String(err));
    } finally {
      addOriginBtn.disabled = false;
    }
  });
  originForm.append(originInput, addOriginBtn);
  originsCard.append(originForm);
  wrap.append(originsCard);

  // 3. Sanitized Discovered Tools & 4-Row ActionPreview Inspector
  const toolsCard = el("div", "card stack");
  toolsCard.append(
    el("h2", undefined, "Sanitized Browser Tools & Schemas"),
    el(
      "p",
      "muted",
      "All webpage tool descriptions and parameter schemas are linearly sanitized (<= 12 KB) and namespaced as webmcp:<originHash8>.<name>. Mutating calls always show a 4-row ActionPreview confirmation card.",
    ),
  );

  const previewHost = el("div");
  previewHost.id = "webmcp-preview-host";

  if (snapshot.registeredTools.length === 0) {
    toolsCard.append(
      el(
        "div",
        "muted",
        "No sanitized WebMCP tools are currently registered. Open an allowlisted page exposing document.modelContext or <form toolname=\"...\"> with the Astra Browser Bridge extension.",
      ),
    );
  } else {
    for (const tool of snapshot.registeredTools) {
      const row = el("div", "list-row stack");
      const top = el("div", "row-between");
      const titleWrap = el("div");
      titleWrap.append(
        el("strong", "mono", tool.fullName),
        el("div", "muted", tool.description),
      );
      const badges = el("div", "btn-row");
      badges.append(
        el(
          "span",
          `badge ${tool.readOnly ? "ok" : "warn"}`,
          tool.readOnly ? "Read-Only" : "Mutating (Requires 4-Row Card)",
        ),
        el(
          "span",
          "badge",
          tool.declarationKind === "declarative" ? "Declarative <form>" : "Imperative API",
        ),
        el("span", "badge", `${tool.schemaBytes} B schema`),
      );
      if (tool.mcptoxStrippedCount > 0) {
        badges.append(
          el("span", "badge critical", `MCPTox Stripped: ${tool.mcptoxStrippedCount}`),
        );
      }
      const previewBtn = el("button", undefined, "Preview 4-Row Card");
      previewBtn.type = "button";
      previewBtn.dataset["webmcpPreviewTool"] = tool.fullName;
      previewBtn.addEventListener("click", async () => {
        previewBtn.disabled = true;
        try {
          const res = await ops.webMcp.previewToolAction({ fullName: tool.fullName, args: {} });
          if (res.ok && res.actionPreview) {
            renderInlineActionPreview(previewHost, res.actionPreview);
            ops.setStatus(`Previewed 4-row ActionPreview for ${tool.fullName}.`);
          } else {
            ops.setStatus(res.error ?? "Unable to preview tool action.");
          }
        } catch (err) {
          ops.setStatus(err instanceof Error ? err.message : String(err));
        } finally {
          previewBtn.disabled = false;
        }
      });
      badges.append(previewBtn);
      top.append(titleWrap, badges);
      row.append(top);

      const schemaDetails = el("details");
      schemaDetails.append(
        el(
          "summary",
          undefined,
          `Sanitized Schema (${tool.binding.exactOrigin} · ${apiSurfaceLabel(tool.apiSurface)})`,
        ),
        el("pre", "mono", JSON.stringify(tool.sanitizedSchema, null, 2)),
      );
      row.append(schemaDetails);
      toolsCard.append(row);
    }
  }

  toolsCard.append(previewHost);
  wrap.append(toolsCard);

  container.replaceChildren(wrap);
}
