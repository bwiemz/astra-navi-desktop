import {
  MCP_DIRECTORY_ROOT_ID,
  type McpDirectoryApi,
  type McpDirectoryInspectSchemaDiffResponse,
  type McpDirectoryPreset,
  type McpPinResolveResult,
  type McpPresetCategory,
  type McpPresetConfigInputs,
  type McpSchemaDiffReport,
  type RedactedMcpServerConfigPreview,
} from "../../../shared/mcpDirectoryIpc.ts";

/**
 * Standalone, strictly text-only DOM (`createElement` + `textContent`, zero raw HTML sinks)
 * Control Center panel targeting `#mcp-directory-root` for:
 * 1. Curated 1-Click MCP Directory with search/category filtering & masked secret env inputs.
 * 2. Paste `npx` / `uvx` Command Auto-Pinner (OWASP MCP04).
 * 3. Pre-Run OWASP MCP03 Tool-Schema Diff & Explicit Human Approval Gate (never auto-runs).
 */

export interface McpDirectoryElementLike {
  className: string;
  textContent: string | null;
  hidden: boolean;
  disabled?: boolean;
  checked?: boolean;
  type?: string;
  value?: string;
  placeholder?: string;
  rows?: number;
  dataset: Record<string, string | undefined>;
  ownerDocument?: McpDirectoryDocumentLike | null;
  setAttribute(name: string, value: string): void;
  appendChild(node: McpDirectoryElementLike): unknown;
  replaceChildren(...nodes: McpDirectoryElementLike[]): void;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface McpDirectoryDocumentLike {
  createElement(tagName: string): McpDirectoryElementLike;
  getElementById?(id: string): McpDirectoryElementLike | null;
}

export interface McpDirectoryPanelHandle {
  refresh(): Promise<void>;
  unmount(): void;
}

export interface MountMcpDirectoryPanelOptions {
  /** Automatically fetch the curated preset catalog on mount (default: `true`). */
  autoLoad?: boolean;
}

const CATEGORY_LABELS: Readonly<Record<"all" | McpPresetCategory, string>> = {
  all: "All categories",
  "local-files": "Local files",
  developer: "Developer",
  knowledge: "Knowledge",
  "smart-home": "Smart home",
  data: "Data",
  web: "Web",
};

const RISK_LABELS: Readonly<Record<McpDirectoryPreset["riskBadge"], string>> = {
  "read-only-default": "Read-only default",
  "approval-gated": "Approval-gated",
  network: "Network access",
};

function getGlobalDoc(): McpDirectoryDocumentLike | null {
  const doc = (globalThis as { document?: McpDirectoryDocumentLike }).document;
  return doc ?? null;
}

function el(
  doc: McpDirectoryDocumentLike,
  tag: string,
  className?: string,
  text?: string,
): McpDirectoryElementLike {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function appendAll(
  parent: McpDirectoryElementLike,
  children: readonly McpDirectoryElementLike[],
): void {
  for (const child of children) parent.appendChild(child);
}

function deriveServerIdFromPin(resolved: Extract<McpPinResolveResult, { ok: true }>): string {
  const firstPkg = resolved.resolutions[0]?.packageName ?? "";
  const rawBase = firstPkg
    ? (firstPkg.split("/").pop() ?? firstPkg).replace(/^server-|^mcp-server-|^mcp-/, "")
    : (resolved.pinnedCommand.split(/[\\/]/).pop() ?? "mcp-server");
  const cleaned = rawBase
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return /^[a-z0-9]/.test(cleaned) ? cleaned : `mcp-${cleaned || "server"}`;
}

function formatErrorMessage(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback;
  return error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "") || fallback;
}

function renderRedactedSummary(preview: RedactedMcpServerConfigPreview): string {
  const args = preview.args.length > 0 ? ` ${preview.args.join(" ")}` : "";
  const envNote =
    preview.envKeys.length > 0
      ? ` · Env: ${preview.envKeys
          .map((k) => (preview.secretEnvKeys.includes(k) ? `${k}=[redacted]` : `${k}=${preview.redactedEnv[k] ?? ""}`))
          .join(", ")}`
      : "";
  return `${preview.command}${args}${envNote}`;
}

interface PendingReviewState {
  serverId: string;
  approvalNonce: string;
  expiresAt: number;
  preview: RedactedMcpServerConfigPreview;
  diff: McpSchemaDiffReport;
}

/**
 * Mounts the standalone Curated 1-Click MCP Directory & Auto-Pinner Control Center panel
 * inside `container` (targeting `#mcp-directory-root`).
 */
export function mountMcpDirectoryPanel(
  container: McpDirectoryElementLike | null,
  api: McpDirectoryApi,
  docOverride?: McpDirectoryDocumentLike,
  options?: MountMcpDirectoryPanelOptions,
): McpDirectoryPanelHandle {
  const doc = docOverride ?? container?.ownerDocument ?? getGlobalDoc();
  if (!container || !doc) {
    return {
      refresh: async () => undefined,
      unmount: () => undefined,
    };
  }
  const autoLoad = options?.autoLoad !== false;

  let disposed = false;
  let allPresets: McpDirectoryPreset[] = [];
  let selectedPreset: McpDirectoryPreset | null = null;
  let lastResolvedPin: Extract<McpPinResolveResult, { ok: true }> | null = null;
  let pendingReview: PendingReviewState | null = null;

  // Dynamic input maps for the active preset configuration form.
  let presetServerIdInput: McpDirectoryElementLike | null = null;
  const presetArgInputs = new Map<string, McpDirectoryElementLike>();
  const presetEnvInputs = new Map<string, McpDirectoryElementLike>();

  const root = el(doc, "section", "mcp-dir-panel");
  root.setAttribute("aria-label", "MCP Directory & Auto-Pinner");

  const header = el(doc, "div", "mcp-dir-header");
  const title = el(doc, "h3", "mcp-dir-title", "MCP Directory & Auto-Pinner");
  const lead = el(
    doc,
    "p",
    "mcp-dir-lead",
    "Install version-pinned curated MCP servers or auto-pin pasted npx/uvx commands. Every server undergoes OWASP MCP03 tool-schema SHA-256 inspection and requires explicit human approval before installation.",
  );
  appendAll(header, [title, lead]);

  const globalStatus = el(
    doc,
    "p",
    "mcp-dir-status",
    autoLoad
      ? ""
      : 'Click "Load Presets" to browse curated version-pinned MCP servers, or paste an npx/uvx command below.',
  );
  globalStatus.setAttribute("role", "status");
  globalStatus.setAttribute("aria-live", "polite");
  globalStatus.dataset["role"] = "directory-status";

  // --- Section 1: Curated 1-Click MCP Directory ---
  const catalogSection = el(doc, "section", "mcp-dir-section");
  const catalogTitle = el(doc, "h4", "mcp-dir-section-title", "Curated Pinned MCP Presets");

  const filterBar = el(doc, "div", "mcp-dir-filters");
  const searchInput = el(doc, "input", "mcp-dir-search");
  searchInput.type = "search";
  searchInput.value = "";
  searchInput.placeholder = "Search presets (filesystem, github, git, sqlite, obsidian…)";
  searchInput.setAttribute("aria-label", "Search curated MCP presets");
  searchInput.dataset["role"] = "preset-search";

  const categorySelect = el(doc, "select", "mcp-dir-select");
  categorySelect.setAttribute("aria-label", "Filter presets by category");
  categorySelect.dataset["role"] = "preset-category";
  for (const [val, label] of Object.entries(CATEGORY_LABELS)) {
    const opt = el(doc, "option", undefined, label);
    opt.value = val;
    categorySelect.appendChild(opt);
  }
  categorySelect.value = "all";
  const loadPresetsBtn = el(
    doc,
    "button",
    "quiet",
    autoLoad ? "Refresh Presets" : "Load Presets",
  );
  loadPresetsBtn.type = "button";
  loadPresetsBtn.dataset["action"] = "refresh-presets";
  appendAll(filterBar, [searchInput, categorySelect, loadPresetsBtn]);

  const presetGrid = el(doc, "div", "mcp-dir-grid");
  presetGrid.dataset["role"] = "preset-grid";

  // Preset Configure & Pin drawer
  const configDrawer = el(doc, "section", "mcp-dir-drawer");
  configDrawer.hidden = true;
  configDrawer.dataset["role"] = "preset-config-drawer";
  const drawerHeading = el(doc, "h4", "mcp-dir-drawer-title", "");
  const drawerNotes = el(doc, "p", "mcp-dir-notes", "");
  const drawerPinCode = el(doc, "code", "mcp-dir-pin-code", "");
  const drawerFields = el(doc, "div", "mcp-dir-form-fields");
  const drawerActions = el(doc, "div", "mcp-dir-actions");
  const previewPresetBtn = el(doc, "button", "quiet", "Preview Pinned Config");
  previewPresetBtn.type = "button";
  previewPresetBtn.dataset["action"] = "preview-preset";
  const inspectPresetBtn = el(doc, "button", "primary", "Inspect Tools (MCP03)");
  inspectPresetBtn.type = "button";
  inspectPresetBtn.dataset["action"] = "inspect-preset";
  const closePresetBtn = el(doc, "button", "quiet", "Close");
  closePresetBtn.type = "button";
  closePresetBtn.dataset["action"] = "close-preset";
  appendAll(drawerActions, [previewPresetBtn, inspectPresetBtn, closePresetBtn]);
  const drawerFeedback = el(doc, "p", "mcp-dir-feedback", "");
  drawerFeedback.setAttribute("role", "status");
  drawerFeedback.dataset["role"] = "preset-feedback";
  const drawerPreviewPre = el(doc, "pre", "mcp-dir-code-preview", "");
  drawerPreviewPre.hidden = true;
  drawerPreviewPre.dataset["role"] = "preset-preview-output";
  appendAll(configDrawer, [
    drawerHeading,
    drawerNotes,
    drawerPinCode,
    drawerFields,
    drawerActions,
    drawerFeedback,
    drawerPreviewPre,
  ]);

  appendAll(catalogSection, [catalogTitle, filterBar, presetGrid, configDrawer]);

  // --- Section 2: Paste npx / uvx Command Auto-Pinner ---
  const pinnerSection = el(doc, "section", "mcp-dir-section mcp-dir-pinner");
  const pinnerTitle = el(doc, "h4", "mcp-dir-section-title", "Paste npx / uvx Command (Auto-Pinner)");
  const pinnerHint = el(
    doc,
    "p",
    "mcp-dir-notes",
    "Paste an npx, pnpx, bunx, uvx, or direct local binary command. Unpinned registry packages are resolved to exact immutable versions via registry metadata without executing package code.",
  );

  const pasteLabel = el(doc, "label", "mcp-dir-label", "MCP launch command");
  const pasteInput = el(doc, "input", "mcp-dir-input");
  pasteInput.type = "text";
  pasteInput.value = "";
  pasteInput.placeholder = "npx -y @modelcontextprotocol/server-github  or  uvx mcp-server-git --repository /path";
  pasteInput.setAttribute("aria-label", "Paste npx or uvx MCP command");
  pasteInput.dataset["role"] = "paste-command-input";
  pasteLabel.appendChild(pasteInput);

  const pasteIdLabel = el(doc, "label", "mcp-dir-label", "Server ID");
  const pasteIdInput = el(doc, "input", "mcp-dir-input");
  pasteIdInput.type = "text";
  pasteIdInput.value = "";
  pasteIdInput.placeholder = "e.g. github-pinned (lowercase letters, digits, - or _)";
  pasteIdInput.setAttribute("aria-label", "Pinned MCP server ID");
  pasteIdInput.dataset["role"] = "paste-server-id";
  pasteIdLabel.appendChild(pasteIdInput);

  const pinnerActions = el(doc, "div", "mcp-dir-actions");
  const resolvePinBtn = el(doc, "button", "quiet", "Resolve Exact Pin");
  resolvePinBtn.type = "button";
  resolvePinBtn.dataset["action"] = "resolve-pin";
  const inspectPastedBtn = el(doc, "button", "primary", "Inspect Tools (MCP03)");
  inspectPastedBtn.type = "button";
  inspectPastedBtn.disabled = true;
  inspectPastedBtn.dataset["action"] = "inspect-pasted";
  appendAll(pinnerActions, [resolvePinBtn, inspectPastedBtn]);

  const pinStatus = el(doc, "p", "mcp-dir-feedback", "");
  pinStatus.setAttribute("role", "status");
  pinStatus.dataset["role"] = "pin-status";

  const pinResultBox = el(doc, "div", "mcp-dir-pin-result");
  pinResultBox.hidden = true;
  pinResultBox.dataset["role"] = "pin-result-box";
  const pinDiffList = el(doc, "ul", "mcp-dir-pin-diff-list");
  pinDiffList.dataset["role"] = "pin-diff-list";
  const pinnedCmdPre = el(doc, "pre", "mcp-dir-code-preview", "");
  pinnedCmdPre.dataset["role"] = "pinned-command-preview";
  appendAll(pinResultBox, [pinDiffList, pinnedCmdPre]);

  appendAll(pinnerSection, [
    pinnerTitle,
    pinnerHint,
    pasteLabel,
    pasteIdLabel,
    pinnerActions,
    pinStatus,
    pinResultBox,
  ]);

  // --- Section 3: Pre-Run OWASP MCP03 Tool-Schema Diff & Explicit Human Approval ---
  const reviewSection = el(doc, "section", "mcp-dir-section mcp-dir-approval");
  reviewSection.hidden = true;
  reviewSection.dataset["role"] = "mcp03-review";

  const reviewHeader = el(doc, "div", "mcp-dir-review-head");
  const reviewTitle = el(doc, "h4", "mcp-dir-section-title", "OWASP MCP03 Tool-Schema Diff & Approval");
  const reviewStatusBadge = el(doc, "span", "mcp-dir-badge", "");
  reviewStatusBadge.dataset["role"] = "mcp03-status-badge";
  appendAll(reviewHeader, [reviewTitle, reviewStatusBadge]);

  const reviewMeta = el(doc, "p", "mcp-dir-notes", "");
  reviewMeta.dataset["role"] = "mcp03-meta";
  const reviewDigest = el(doc, "code", "mcp-dir-digest", "");
  reviewDigest.dataset["role"] = "mcp03-digest";
  const reviewWarnings = el(doc, "ul", "mcp-dir-warnings");
  const reviewToolsList = el(doc, "ul", "mcp-dir-diff-list");
  reviewToolsList.dataset["role"] = "mcp03-tool-list";

  const confirmRow = el(doc, "label", "mcp-dir-confirm-row");
  const confirmCheckbox = el(doc, "input", "mcp-dir-confirm-box");
  confirmCheckbox.type = "checkbox";
  confirmCheckbox.checked = false;
  confirmCheckbox.dataset["role"] = "confirm-mcp03";
  const confirmText = el(
    doc,
    "span",
    undefined,
    "I reviewed the pinned command version, canonical SHA-256 tool hashes, and risk flags above and explicitly approve installing this MCP server.",
  );
  appendAll(confirmRow, [confirmCheckbox, confirmText]);

  const reviewActions = el(doc, "div", "mcp-dir-actions");
  const approveInstallBtn = el(doc, "button", "primary", "Approve & Install");
  approveInstallBtn.type = "button";
  approveInstallBtn.disabled = true;
  approveInstallBtn.dataset["action"] = "approve-install";
  const cancelReviewBtn = el(doc, "button", "quiet", "Cancel");
  cancelReviewBtn.type = "button";
  cancelReviewBtn.dataset["action"] = "cancel-review";
  appendAll(reviewActions, [approveInstallBtn, cancelReviewBtn]);

  const reviewFeedback = el(doc, "p", "mcp-dir-feedback", "");
  reviewFeedback.setAttribute("role", "status");
  reviewFeedback.dataset["role"] = "mcp03-feedback";

  appendAll(reviewSection, [
    reviewHeader,
    reviewMeta,
    reviewDigest,
    reviewWarnings,
    reviewToolsList,
    confirmRow,
    reviewActions,
    reviewFeedback,
  ]);

  appendAll(root, [header, globalStatus, catalogSection, pinnerSection, reviewSection]);
  container.replaceChildren(root);

  // --- Rendering & State Helpers ---

  const clearReview = (): void => {
    pendingReview = null;
    confirmCheckbox.checked = false;
    approveInstallBtn.disabled = true;
    reviewSection.hidden = true;
    reviewWarnings.replaceChildren();
    reviewToolsList.replaceChildren();
    reviewFeedback.textContent = "";
  };

  const renderReview = (resp: Extract<McpDirectoryInspectSchemaDiffResponse, { ok: true }>): void => {
    if (disposed) return;
    pendingReview = {
      serverId: resp.serverId,
      approvalNonce: resp.approvalNonce,
      expiresAt: resp.expiresAt,
      preview: resp.preview,
      diff: resp.diff,
    };
    confirmCheckbox.checked = false;
    approveInstallBtn.disabled = true;

    const statusLabel =
      resp.diff.status === "first-connect"
        ? "FIRST CONNECT"
        : resp.diff.status === "drifted"
          ? "DRIFTED"
          : "UNCHANGED";
    reviewStatusBadge.textContent = statusLabel;
    reviewStatusBadge.className = `mcp-dir-badge mcp-dir-badge-${resp.diff.status}`;
    reviewMeta.textContent = `Server "${resp.serverId}" · ${renderRedactedSummary(resp.preview)} · ${resp.diff.discoveredCount} tool(s) (added ${resp.diff.counts.added}, modified ${resp.diff.counts.modified}, removed ${resp.diff.counts.removed}, unchanged ${resp.diff.counts.unchanged})`;
    reviewDigest.textContent = `Manifest SHA-256: ${resp.diff.toolHashesSha256}`;

    reviewWarnings.replaceChildren();
    for (const warn of resp.diff.warnings) {
      reviewWarnings.appendChild(el(doc, "li", "mcp-dir-warning-item", warn));
    }

    reviewToolsList.replaceChildren();
    if (resp.diff.tools.length === 0) {
      reviewToolsList.appendChild(
        el(doc, "li", "mcp-dir-diff-empty", "Server reported 0 tools during inspection."),
      );
    } else {
      for (const tool of resp.diff.tools) {
        const li = el(doc, "li", `mcp-dir-diff-item mcp-dir-change-${tool.change}`);
        li.dataset["toolName"] = tool.toolName;
        li.dataset["change"] = tool.change;

        const topRow = el(doc, "div", "mcp-dir-diff-top");
        const nameCode = el(doc, "code", "mcp-dir-tool-name", tool.prefixedName);
        const changeTag = el(doc, "span", `mcp-dir-pill mcp-dir-pill-${tool.change}`, tool.change.toUpperCase());
        appendAll(topRow, [nameCode, changeTag]);

        const hashText =
          tool.change === "modified"
            ? `SHA-256: ${tool.previousSha256?.slice(0, 12) ?? "?"} -> ${tool.canonicalSha256.slice(0, 12)}`
            : tool.change === "removed"
              ? `Removed (was ${tool.previousSha256?.slice(0, 12) ?? "?"})`
              : `SHA-256: ${tool.canonicalSha256.slice(0, 16)}…`;
        const hashLine = el(
          doc,
          "p",
          "mcp-dir-diff-meta",
          `${hashText} · Schema: ${tool.schemaBytes} B${tool.requiredArgs.length > 0 ? ` · Required args: ${tool.requiredArgs.join(", ")}` : ""}`,
        );

        const descLine = el(
          doc,
          "p",
          "mcp-dir-diff-desc",
          tool.descriptionPreview || "(no description provided)",
        );

        appendAll(li, [topRow, hashLine, descLine]);

        if (tool.descriptionDiff) {
          const diffPre = el(
            doc,
            "pre",
            "mcp-dir-diff-pre",
            `BEFORE: ${tool.descriptionDiff.before}\nAFTER : ${tool.descriptionDiff.after}`,
          );
          li.appendChild(diffPre);
        }

        if (tool.fieldChanges && tool.fieldChanges.length > 0) {
          const changesPre = el(
            doc,
            "pre",
            "mcp-dir-diff-pre",
            tool.fieldChanges
              .map((c) => `${c.path} [${c.kind}]: ${c.beforePreview} -> ${c.afterPreview}`)
              .join("\n"),
          );
          li.appendChild(changesPre);
        }

        if (tool.riskFlags.length > 0) {
          const flagsRow = el(doc, "div", "mcp-dir-flags");
          for (const flag of tool.riskFlags) {
            flagsRow.appendChild(el(doc, "span", `mcp-dir-flag mcp-dir-flag-${flag}`, flag));
          }
          li.appendChild(flagsRow);
        }

        reviewToolsList.appendChild(li);
      }
    }

    reviewFeedback.textContent = "Review complete. Check the confirmation box and click Approve & Install to pin and save.";
    reviewSection.hidden = false;
  };

  const collectPresetInputs = (): McpPresetConfigInputs => {
    const args: Record<string, string> = {};
    for (const [slotId, input] of presetArgInputs) {
      args[slotId] = input.value ?? "";
    }
    const env: Record<string, string> = {};
    for (const [envKey, input] of presetEnvInputs) {
      const val = input.value ?? "";
      if (val.trim()) env[envKey] = val;
    }
    const customId = (presetServerIdInput?.value ?? "").trim();
    return {
      ...(customId ? { serverId: customId } : {}),
      args,
      env,
    };
  };

  const openPresetDrawer = (preset: McpDirectoryPreset): void => {
    selectedPreset = preset;
    presetArgInputs.clear();
    presetEnvInputs.clear();
    drawerFields.replaceChildren();
    drawerHeading.textContent = `Configure & Pin: ${preset.name}`;
    drawerNotes.textContent = preset.setupNotes;
    drawerPinCode.textContent = `Pinned: ${preset.command} ${preset.baseArgs.join(" ")}`;
    drawerFeedback.textContent = "";
    drawerPreviewPre.hidden = true;
    drawerPreviewPre.textContent = "";

    // Server ID field
    const idLabel = el(doc, "label", "mcp-dir-label", "Server ID");
    const idInput = el(doc, "input", "mcp-dir-input");
    idInput.type = "text";
    idInput.value = preset.id;
    idInput.setAttribute("aria-label", "Preset server ID");
    idInput.dataset["role"] = "preset-server-id";
    idLabel.appendChild(idInput);
    presetServerIdInput = idInput;
    drawerFields.appendChild(idLabel);

    for (const slot of preset.argSlots) {
      const labelText = `${slot.label}${slot.required ? " *" : " (optional)"}`;
      const fieldLabel = el(doc, "label", "mcp-dir-label", labelText);
      const help = el(doc, "span", "mcp-dir-field-help", slot.description);
      const input = slot.multiple
        ? el(doc, "textarea", "mcp-dir-textarea")
        : el(doc, "input", "mcp-dir-input");
      if (slot.multiple) {
        input.rows = 3;
      } else {
        input.type = slot.kind === "url" ? "url" : "text";
      }
      input.value = slot.defaultValue ?? "";
      if (slot.placeholder) input.placeholder = slot.placeholder;
      input.setAttribute("aria-label", slot.label);
      input.dataset["argSlot"] = slot.id;
      appendAll(fieldLabel, [help, input]);
      drawerFields.appendChild(fieldLabel);
      presetArgInputs.set(slot.id, input);
    }

    for (const slot of preset.envSlots) {
      const secretTag = slot.secret ? " (secret · masked)" : "";
      const reqTag = slot.required ? " *" : " (optional)";
      const fieldLabel = el(doc, "label", "mcp-dir-label", `${slot.label}${secretTag}${reqTag}`);
      const help = el(doc, "span", "mcp-dir-field-help", `${slot.key}: ${slot.description}`);
      const input = el(doc, "input", "mcp-dir-input");
      input.type = slot.secret ? "password" : slot.format === "url" ? "url" : "text";
      input.value = slot.defaultValue ?? "";
      if (slot.placeholder) input.placeholder = slot.placeholder;
      input.setAttribute("autocomplete", "off");
      input.setAttribute("aria-label", slot.label);
      input.dataset["envSlot"] = slot.key;
      if (slot.secret) input.dataset["envSecret"] = "true";
      appendAll(fieldLabel, [help, input]);
      drawerFields.appendChild(fieldLabel);
      presetEnvInputs.set(slot.key, input);
    }

    configDrawer.hidden = false;
  };

  const renderPresetGrid = (): void => {
    const query = (searchInput.value ?? "").trim().toLowerCase();
    const cat = categorySelect.value ?? "all";
    const filtered = allPresets.filter((preset) => {
      if (cat !== "all" && preset.category !== cat) return false;
      if (!query) return true;
      return `${preset.id} ${preset.name} ${preset.tagline} ${preset.description} ${preset.packageSpec}`
        .toLowerCase()
        .includes(query);
    });

    presetGrid.replaceChildren();
    if (filtered.length === 0) {
      presetGrid.appendChild(
        el(doc, "p", "mcp-dir-empty", "No curated presets match your current filter."),
      );
      return;
    }

    for (const preset of filtered) {
      const card = el(doc, "article", "mcp-dir-card");
      card.dataset["presetId"] = preset.id;

      const cardHead = el(doc, "div", "mcp-dir-card-head");
      const nameEl = el(doc, "strong", "mcp-dir-card-title", preset.name);
      const riskEl = el(
        doc,
        "span",
        `mcp-dir-badge mcp-dir-risk-${preset.riskBadge}`,
        RISK_LABELS[preset.riskBadge],
      );
      appendAll(cardHead, [nameEl, riskEl]);

      const metaRow = el(
        doc,
        "p",
        "mcp-dir-card-meta",
        `${CATEGORY_LABELS[preset.category]} · Policy: ${preset.defaultToolPolicy}`,
      );
      const tagline = el(doc, "p", "mcp-dir-card-desc", preset.tagline);
      const specCode = el(doc, "code", "mcp-dir-card-spec", preset.packageSpec);

      const configureBtn = el(doc, "button", "quiet", "Configure & Pin");
      configureBtn.type = "button";
      configureBtn.dataset["action"] = "configure-preset";
      configureBtn.dataset["presetId"] = preset.id;
      configureBtn.addEventListener("click", () => {
        openPresetDrawer(preset);
      });

      appendAll(card, [cardHead, metaRow, tagline, specCode, configureBtn]);
      presetGrid.appendChild(card);
    }
  };

  const refresh = async (): Promise<void> => {
    if (disposed) return;
    globalStatus.textContent = "Loading curated MCP presets…";
    try {
      const res = await api.listPresets();
      if (disposed) return;
      allPresets = [...res.presets];
      renderPresetGrid();
      globalStatus.textContent = `${allPresets.length} curated version-pinned MCP presets available.`;
    } catch (error) {
      if (!disposed) {
        globalStatus.textContent = formatErrorMessage(error, "Could not load curated MCP presets.");
      }
    }
  };

  // --- Event Handlers ---

  const onFilterChange = (): void => {
    renderPresetGrid();
  };

  const onClosePreset = (): void => {
    selectedPreset = null;
    configDrawer.hidden = true;
    drawerFeedback.textContent = "";
    drawerPreviewPre.hidden = true;
  };

  const onPreviewPreset = (): void => {
    if (!selectedPreset) return;
    const presetId = selectedPreset.id;
    previewPresetBtn.disabled = true;
    drawerFeedback.textContent = "Validating preset inputs…";
    void api
      .previewPreset({ presetId, inputs: collectPresetInputs() })
      .then((res) => {
        if (disposed) return;
        if (!res.ok) {
          drawerFeedback.textContent = `Validation failed: ${res.reason}`;
          drawerPreviewPre.hidden = true;
          return;
        }
        drawerFeedback.textContent = `Pinned config valid (OWASP MCP04). Secrets are redacted below.`;
        drawerPreviewPre.textContent = renderRedactedSummary(res.preview);
        drawerPreviewPre.hidden = false;
      })
      .catch((error: unknown) => {
        if (!disposed) {
          drawerFeedback.textContent = formatErrorMessage(error, "Preset preview failed.");
        }
      })
      .finally(() => {
        if (!disposed) previewPresetBtn.disabled = false;
      });
  };

  const onInspectPreset = (): void => {
    if (!selectedPreset) return;
    const presetId = selectedPreset.id;
    inspectPresetBtn.disabled = true;
    clearReview();
    drawerFeedback.textContent = "Probing MCP server tools for OWASP MCP03 schema diff…";
    void api
      .inspectSchemaDiff({
        source: "preset",
        presetId,
        inputs: collectPresetInputs(),
      })
      .then((res) => {
        if (disposed) return;
        if (!res.ok) {
          drawerFeedback.textContent = `Inspection blocked (${res.code}): ${res.reason}`;
          return;
        }
        drawerFeedback.textContent = `Inspected ${res.diff.discoveredCount} tool(s). Review MCP03 diff below to approve.`;
        renderReview(res);
      })
      .catch((error: unknown) => {
        if (!disposed) {
          drawerFeedback.textContent = formatErrorMessage(error, "Tool inspection failed.");
        }
      })
      .finally(() => {
        if (!disposed) inspectPresetBtn.disabled = false;
      });
  };

  const onRefreshPresets = (): void => {
    void refresh();
  };

  const onPasteCommandEdit = (): void => {
    lastResolvedPin = null;
    inspectPastedBtn.disabled = true;
    pinResultBox.hidden = true;
    pinStatus.textContent = "";
    clearReview();
  };

  const onPasteServerIdEdit = (): void => {
    if (pendingReview && pendingReview.serverId !== (pasteIdInput.value ?? "").trim().toLowerCase()) {
      clearReview();
    }
  };

  const onResolvePin = (): void => {
    const rawCommand = pasteInput.value ?? "";
    resolvePinBtn.disabled = true;
    inspectPastedBtn.disabled = true;
    lastResolvedPin = null;
    pinResultBox.hidden = true;
    clearReview();
    pinStatus.textContent = "Resolving exact immutable package version via registry metadata…";
    void api
      .resolvePin({ rawCommand })
      .then((res) => {
        if (disposed) return;
        if (!res.ok) {
          pinStatus.textContent = `Blocked (${res.code}): ${res.reason}`;
          return;
        }
        lastResolvedPin = res;
        pinDiffList.replaceChildren();
        if (res.resolutions.length === 0) {
          pinDiffList.appendChild(
            el(doc, "li", "mcp-dir-pin-diff-item", "Direct local binary launcher (no registry package to pin)."),
          );
        } else {
          for (const item of res.resolutions) {
            const label = item.wasAlreadyPinned
              ? `${item.pinnedSpec} (already pinned)`
              : `${item.requestedSpec} -> ${item.pinnedSpec} (pinned via ${item.source})`;
            pinDiffList.appendChild(el(doc, "li", "mcp-dir-pin-diff-item", label));
          }
        }
        for (const warn of res.warnings) {
          pinDiffList.appendChild(el(doc, "li", "mcp-dir-warning-item", warn));
        }
        pinnedCmdPre.textContent = res.renderedCommand;
        pinResultBox.hidden = false;
        if (!(pasteIdInput.value ?? "").trim()) {
          pasteIdInput.value = deriveServerIdFromPin(res);
        }
        inspectPastedBtn.disabled = false;
        pinStatus.textContent =
          "Exact pin verified (OWASP MCP04). Click Inspect Tools (MCP03) to inspect schemas before installing.";
      })
      .catch((error: unknown) => {
        if (!disposed) {
          pinStatus.textContent = formatErrorMessage(error, "Pin resolution failed.");
        }
      })
      .finally(() => {
        if (!disposed) resolvePinBtn.disabled = false;
      });
  };

  const onInspectPasted = (): void => {
    if (!lastResolvedPin) return;
    const serverId = (pasteIdInput.value ?? "").trim().toLowerCase() || deriveServerIdFromPin(lastResolvedPin);
    pasteIdInput.value = serverId;
    inspectPastedBtn.disabled = true;
    clearReview();
    pinStatus.textContent = "Probing pinned MCP server tools (MCP03 read-only discovery)…";
    void api
      .inspectSchemaDiff({
        source: "custom",
        serverId,
        command: lastResolvedPin.pinnedCommand,
        args: lastResolvedPin.pinnedArgs,
      })
      .then((res) => {
        if (disposed) return;
        if (!res.ok) {
          pinStatus.textContent = `Inspection blocked (${res.code}): ${res.reason}`;
          return;
        }
        pinStatus.textContent = `Inspected ${res.diff.discoveredCount} tool(s). Review MCP03 diff below before approving.`;
        renderReview(res);
      })
      .catch((error: unknown) => {
        if (!disposed) {
          pinStatus.textContent = formatErrorMessage(error, "MCP03 tool inspection failed.");
        }
      })
      .finally(() => {
        if (!disposed) inspectPastedBtn.disabled = !lastResolvedPin;
      });
  };

  const onConfirmToggle = (): void => {
    approveInstallBtn.disabled = !pendingReview || confirmCheckbox.checked !== true;
  };

  const onApproveInstall = (): void => {
    if (!pendingReview || confirmCheckbox.checked !== true) return;
    const active = pendingReview;
    approveInstallBtn.disabled = true;
    reviewFeedback.textContent = "Pinning tool hashes and saving MCP server…";
    void api
      .approveAndInstall({
        serverId: active.serverId,
        approvalNonce: active.approvalNonce,
        humanConfirmed: true,
        toolHashesSha256: active.diff.toolHashesSha256,
      })
      .then((res) => {
        if (disposed) return;
        if (!res.ok) {
          reviewFeedback.textContent = `Install refused (${res.code}): ${res.reason}`;
          approveInstallBtn.disabled = !pendingReview || confirmCheckbox.checked !== true;
          return;
        }
        pendingReview = null;
        confirmCheckbox.checked = false;
        approveInstallBtn.disabled = true;
        const warnSuffix = res.warning ? ` Warning: ${res.warning}` : "";
        const msg = `Approved & installed "${res.serverId}" (${res.pinnedToolCount} pinned tool(s), sha256=${res.toolHashesSha256.slice(0, 12)}…).${warnSuffix}`;
        reviewFeedback.textContent = msg;
        globalStatus.textContent = msg;
      })
      .catch((error: unknown) => {
        if (!disposed) {
          reviewFeedback.textContent = formatErrorMessage(error, "Could not approve and install server.");
          approveInstallBtn.disabled = !pendingReview || confirmCheckbox.checked !== true;
        }
      });
  };

  const onCancelReview = (): void => {
    clearReview();
    globalStatus.textContent = "MCP03 review canceled. Nothing was pinned or installed.";
  };

  searchInput.addEventListener("input", onFilterChange);
  categorySelect.addEventListener("change", onFilterChange);
  loadPresetsBtn.addEventListener("click", onRefreshPresets);
  closePresetBtn.addEventListener("click", onClosePreset);
  previewPresetBtn.addEventListener("click", onPreviewPreset);
  inspectPresetBtn.addEventListener("click", onInspectPreset);
  pasteInput.addEventListener("input", onPasteCommandEdit);
  pasteIdInput.addEventListener("input", onPasteServerIdEdit);
  resolvePinBtn.addEventListener("click", onResolvePin);
  inspectPastedBtn.addEventListener("click", onInspectPasted);
  confirmCheckbox.addEventListener("change", onConfirmToggle);
  approveInstallBtn.addEventListener("click", onApproveInstall);
  cancelReviewBtn.addEventListener("click", onCancelReview);

  if (autoLoad) {
    void refresh();
  }

  return {
    refresh,
    unmount: () => {
      if (disposed) return;
      disposed = true;
      searchInput.removeEventListener("input", onFilterChange);
      categorySelect.removeEventListener("change", onFilterChange);
      loadPresetsBtn.removeEventListener("click", onRefreshPresets);
      closePresetBtn.removeEventListener("click", onClosePreset);
      previewPresetBtn.removeEventListener("click", onPreviewPreset);
      inspectPresetBtn.removeEventListener("click", onInspectPreset);
      pasteInput.removeEventListener("input", onPasteCommandEdit);
      pasteIdInput.removeEventListener("input", onPasteServerIdEdit);
      resolvePinBtn.removeEventListener("click", onResolvePin);
      inspectPastedBtn.removeEventListener("click", onInspectPasted);
      confirmCheckbox.removeEventListener("change", onConfirmToggle);
      approveInstallBtn.removeEventListener("click", onApproveInstall);
      cancelReviewBtn.removeEventListener("click", onCancelReview);
      container.replaceChildren();
    },
  };
}

/** Convenience helper targeting `#mcp-directory-root` by default. */
export function mountMcpDirectoryPanelById(
  api: McpDirectoryApi,
  rootId = MCP_DIRECTORY_ROOT_ID,
  options?: MountMcpDirectoryPanelOptions,
): McpDirectoryPanelHandle {
  const doc = getGlobalDoc();
  const container = doc?.getElementById ? doc.getElementById(rootId) : null;
  return mountMcpDirectoryPanel(container, api, doc ?? undefined, options);
}
