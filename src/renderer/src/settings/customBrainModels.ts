/**
 * Settings -> Models & engines UI controller for:
 * 1. `ResourceGovernor` VRAM Budget Profile selector & live recommendation / CPU RAM cap display.
 * 2. Enterprise BYO Custom & HuggingFace GGUF Model Importer (strict Inspect-before-Download
 *    consent gate, split-GGUF shard preview, local `.gguf` bind, enterprise OpenAI-compatible
 *    endpoint bind with live locality badge, and installed custom models manager).
 *
 * Security & DOM safety invariants:
 * - Strictly `textContent` and `document.createElement` DOM construction (zero raw HTML strings).
 * - Zero background fetches on page load; `Confirm & Download` is disabled until an explicit
 *   `Inspect on HuggingFace` preflight succeeds and re-locks immediately if inputs change.
 * - Zero plaintext secrets or API keys stored or echoed (endpoints accept an env var name only).
 * - Graceful degradation when daemon/IPC handlers for custom brains are not yet mounted.
 */

import {
  buildHuggingFaceSourceInput,
  classifyEndpointLocality,
  extractQuantizationTag,
  formatByteSize,
  formatHardwareFitLabel,
  isSafeEnvVarName,
  isValidSha256Hex,
  isVramBudgetProfileSetting,
  VRAM_TIER_OPTION_LABELS,
  type CustomBrainDebugTelemetry,
  type CustomBrainDownloadProgressView,
  type CustomBrainInspectHfResponse,
  type CustomBrainIpcEnvelope,
  type CustomBrainListItemView,
  type CustomBrainListResponse,
  type CustomBrainModelKind,
  type CustomModelFitStatusView,
  type HardwareRecommendProfileResponse,
  type VramBudgetProfileSettingView,
  type VramBudgetTierIdView,
} from "../../../shared/customBrainIpc.ts";
import type { SettingsPatch, SettingsView } from "../../../shared/settings.ts";
import { bridge, element, ipcErrorText, stamp } from "./dom.ts";

interface PendingHfPreflight {
  requestKey: string;
  report: CustomBrainInspectHfResponse;
  quantHint?: string;
}

const GIB_BYTES = 1024 ** 3;
const UNAVAILABLE_RPC_MSG =
  "Custom brain & VRAM profile IPC is not mounted yet on this daemon. Update or restart Astra Daemon to enable it.";

let currentOnView: ((fresh: SettingsView) => void) | null = null;
let lastVramData: HardwareRecommendProfileResponse | null = null;
let lastConfiguredProfile: VramBudgetProfileSettingView = "auto";
let lastConfiguredCpuRamCapMb = 0;
let lastCustomList: CustomBrainListResponse = { activeCustomBrainId: null, models: [] };
let pendingPreflight: PendingHfPreflight | null = null;

function isUnmountedHandlerError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /No handler registered/i.test(msg);
}

function setStatusText(id: string, text: string, failed = false): void {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = text;
  el.classList.toggle("failed", failed);
}

function fitBadgeClass(status: CustomModelFitStatusView): string {
  switch (status) {
    case "fits-vram":
      return "mcp-badge mcp-badge-ok";
    case "tight-vram":
      return "mcp-badge mcp-badge-off";
    case "requires-cpu-offload":
    case "exceeds-hardware":
      return "mcp-badge mcp-badge-err";
  }
}

function buildHfFormKey(): string {
  const repo = element<HTMLInputElement>("custom-hf-repo").value.trim();
  const file = element<HTMLInputElement>("custom-hf-file").value.trim();
  const quant = element<HTMLInputElement>("custom-hf-quant").value.trim();
  const sha256 = element<HTMLInputElement>("custom-hf-sha256").value.trim().toLowerCase();
  return `${repo}\0${file}\0${quant}\0${sha256}`;
}

function clearHfPreflightPreview(): void {
  pendingPreflight = null;
  const preview = element("custom-hf-preview");
  preview.hidden = true;
  element("custom-hf-preview-title").textContent = "";
  element("custom-hf-preview-fit-badge").textContent = "";
  element("custom-hf-preview-meta").textContent = "";
  element("custom-hf-preview-shards").replaceChildren();
  const warnList = element("custom-hf-preview-warnings");
  warnList.replaceChildren();
  warnList.hidden = true;
  element("custom-hf-consent-summary").textContent = "";
  element<HTMLButtonElement>("custom-hf-confirm").disabled = true;
  element<HTMLButtonElement>("custom-hf-cancel").hidden = true;
}

function renderHfPreflightPreview(report: CustomBrainInspectHfResponse, quantHint?: string): void {
  const quant = extractQuantizationTag(report.source.primaryFileName) ?? quantHint ?? "auto";
  element("custom-hf-preview-title").textContent =
    `${report.suggestedLabel} · huggingface.co/${report.source.repoId} @ ${report.source.revision} (${quant})`;

  const fitBadge = element("custom-hf-preview-fit-badge");
  fitBadge.className = fitBadgeClass(report.hardwareFit.status);
  fitBadge.textContent = formatHardwareFitLabel(report.hardwareFit.status);

  const splitText = report.source.split.isSplit
    ? `Multi-part split GGUF (${report.shardCount} shards)`
    : "Single GGUF file (1 shard)";
  const diskText = report.disk.enough
    ? `Disk OK (${formatByteSize(report.disk.availableBytes)} free)`
    : `Insufficient disk space (need ${formatByteSize(report.disk.requiredBytes)}, ${formatByteSize(report.disk.availableBytes)} free)`;
  const digestText = report.hasExpectedDigests
    ? "SHA-256 verification pinned"
    : "SHA-256 will be computed locally";

  element("custom-hf-preview-meta").textContent = [
    splitText,
    `Total size: ${formatByteSize(report.totalSizeBytes)}`,
    `Est. VRAM: ~${report.hardwareFit.estimatedVramGb.toFixed(1)} GiB (GPU: ${report.hardwareFit.availableVramGb.toFixed(1)} GiB, tier: ${report.hardwareFit.detectedTier})`,
    diskText,
    digestText,
  ].join(" · ");

  const shardList = element("custom-hf-preview-shards");
  shardList.replaceChildren(
    ...report.shards.map((shard) => {
      const li = document.createElement("li");
      const name = document.createElement("strong");
      name.textContent = `[${shard.shardIndex}/${shard.shardCount}] ${shard.fileName}`;
      const detail = document.createElement("span");
      detail.className = "why";
      detail.textContent = `${formatByteSize(shard.sizeBytes)} · ${
        shard.lfsSha256 ? `LFS SHA-256: ${shard.lfsSha256.slice(0, 16)}…` : "No LFS SHA-256 header"
      }`;
      li.append(name, detail);
      return li;
    }),
  );

  const warnList = element("custom-hf-preview-warnings");
  if (report.warnings.length > 0) {
    warnList.replaceChildren(
      ...report.warnings.map((w) => {
        const li = document.createElement("li");
        const txt = document.createElement("span");
        txt.className = "why failed";
        txt.textContent = w;
        li.append(txt);
        return li;
      }),
    );
    warnList.hidden = false;
  } else {
    warnList.replaceChildren();
    warnList.hidden = true;
  }

  element("custom-hf-consent-summary").textContent = report.consentSummary;
  element("custom-hf-preview").hidden = false;
  element<HTMLButtonElement>("custom-hf-confirm").disabled = false;
  element<HTMLButtonElement>("custom-hf-cancel").hidden = false;
}

function renderVramProfile(data: HardwareRecommendProfileResponse | null): void {
  const select = element<HTMLSelectElement>("vram-budget-profile");
  const badge = element("vram-budget-badge");
  const summary = element("vram-budget-summary");
  const ramCap = element("vram-budget-ram-cap");
  const warnList = element("vram-budget-warnings");

  if (!data) {
    select.value = lastConfiguredProfile;
    badge.className = "mcp-badge mcp-badge-ok";
    badge.textContent = VRAM_TIER_OPTION_LABELS[lastConfiguredProfile];
    summary.textContent =
      'Click "Refresh VRAM Profile" to read the live ResourceGovernor recommendation and host CPU RAM cap.';
    ramCap.textContent =
      lastConfiguredCpuRamCapMb > 0
        ? `Configured CPU RAM cap: ${(lastConfiguredCpuRamCapMb / 1024).toFixed(1)} GiB.`
        : "Automatic host CPU RAM cap (<= 8.0 GiB RSS on 16 GB systems, 5-min idle ONNX eviction).";
    warnList.replaceChildren();
    warnList.hidden = true;
    return;
  }

  lastVramData = data;
  lastConfiguredProfile = data.configuredProfile;
  lastConfiguredCpuRamCapMb = data.configuredCpuRamCapMb;
  select.value = data.configuredProfile;

  const { recommendation: rec, snapshot: snap } = data;
  const primarySuffix = rec.profile.primaryTarget ? " · Primary Target" : "";
  badge.className = rec.warnings.length > 0 && rec.tier === "8gb"
    ? "mcp-badge mcp-badge-off"
    : "mcp-badge mcp-badge-ok";
  badge.textContent = `${rec.tier.toUpperCase()}${primarySuffix} (${rec.source === "override" ? "Manual" : "Auto-detected"})`;

  summary.textContent =
    `${rec.profile.label} — Recommended brain: ${rec.recommendedBrainPresetId} (${rec.recommendedBrainTier}), ` +
    `Vision: ${rec.recommendedVisionModelId}, GPU TTS: ${rec.allowGpuTts ? "allowed" : "CPU-only"}. ${rec.profile.summary}`;

  const totalVramGb = (snap.totalVramBytes / GIB_BYTES).toFixed(1);
  const allocVramGb = (snap.allocatedVramBytes / GIB_BYTES).toFixed(1);
  const ramTotalGb = (snap.systemRamBytes / GIB_BYTES).toFixed(1);
  const ramCapGb = (snap.cpuRamCapBytes / GIB_BYTES).toFixed(1);
  const rssGb = (snap.currentRssBytes / GIB_BYTES).toFixed(2);
  ramCap.textContent =
    `GPU VRAM: ${totalVramGb} GiB total (${allocVramGb} GiB allocated) · ` +
    `CPU RAM cap: ${ramCapGb} GiB of ${ramTotalGb} GiB host RAM (current RSS: ${rssGb} GiB) · ` +
    `Stage yield: ${snap.stageYieldMode} · ONNX sessions: ${snap.onnxSessions.length}`;

  if (rec.warnings.length > 0) {
    warnList.replaceChildren(
      ...rec.warnings.map((w) => {
        const li = document.createElement("li");
        const span = document.createElement("span");
        span.className = "why";
        span.textContent = w;
        li.append(span);
        return li;
      }),
    );
    warnList.hidden = false;
  } else {
    warnList.replaceChildren();
    warnList.hidden = true;
  }
}

function renderEndpointLocalityPreview(): void {
  const url = element<HTMLInputElement>("custom-endpoint-url").value.trim();
  const badge = element("custom-endpoint-locality-badge");
  const note = element("custom-endpoint-locality-note");

  if (!url) {
    badge.className = "mcp-badge mcp-badge-off";
    badge.textContent = "Locality preview";
    note.textContent =
      "Loopback (127.0.0.1) stays on this PC; LAN/HTTPS endpoints send prompts off-machine and display a badge.";
    return;
  }

  const info = classifyEndpointLocality(url);
  badge.textContent = info.label;
  badge.className =
    info.scope === "local-loopback"
      ? "mcp-badge mcp-badge-ok"
      : info.scope === "invalid"
        ? "mcp-badge mcp-badge-err"
        : "mcp-badge mcp-badge-err";
  note.textContent = info.notice;
}

function renderCustomModelItem(item: CustomBrainListItemView): HTMLLIElement {
  const { entry } = item;
  const li = document.createElement("li");
  li.dataset["customBrainId"] = entry.id;
  li.dataset["customBrainKind"] = entry.kind;

  const head = document.createElement("div");
  head.className = "mcp-head";

  const title = document.createElement("strong");
  title.textContent = `${entry.label} (${entry.id})`;
  head.append(title);

  const kindBadge = document.createElement("span");
  kindBadge.className = item.active ? "mcp-badge mcp-badge-ok" : "mcp-badge mcp-badge-off";
  const kindLabel =
    entry.kind === "huggingface-gguf"
      ? "HuggingFace GGUF"
      : entry.kind === "local-gguf"
        ? "Local GGUF"
        : "Enterprise Endpoint";
  kindBadge.textContent = item.active ? `Active Brain · ${kindLabel}` : kindLabel;
  head.append(kindBadge);

  if (entry.kind === "enterprise-openai" && entry.baseUrl) {
    const loc = classifyEndpointLocality(entry.baseUrl);
    const locBadge = document.createElement("span");
    locBadge.className =
      loc.scope === "local-loopback" ? "mcp-badge mcp-badge-ok" : "mcp-badge mcp-badge-err";
    locBadge.textContent = loc.label;
    head.append(locBadge);
  }

  const meta = document.createElement("span");
  meta.className = "why";
  const parts: string[] = [];
  if (entry.kind === "enterprise-openai") {
    parts.push(`Endpoint: ${entry.baseUrl ?? ""}`);
    parts.push(`Model: ${entry.modelId ?? ""}`);
    if (entry.notes) parts.push(entry.notes);
  } else {
    parts.push(entry.shardCount > 1 ? `${entry.shardCount} shards` : "1 file");
    parts.push(formatByteSize(entry.sizeBytes));
    const quant = entry.fileName ? extractQuantizationTag(entry.fileName) : null;
    if (quant) parts.push(`Quant: ${quant}`);
    parts.push(
      entry.userVerifiedSha256
        ? `SHA-256 verified (${entry.sha256?.slice(0, 12) ?? ""}…)`
        : entry.sha256
          ? `SHA-256 recorded (${entry.sha256.slice(0, 12)}…)`
          : "Unverified",
    );
    if (entry.recommendedMinVramGb) {
      parts.push(`Min VRAM: ~${entry.recommendedMinVramGb} GiB`);
    }
    if (!item.onDisk) {
      parts.push(
        item.missingShards.length > 0
          ? `Missing shards: ${item.missingShards.join(", ")}`
          : "Missing on disk",
      );
    }
  }
  meta.textContent = parts.join(" · ");

  const actions = document.createElement("div");
  actions.className = "machine-actions";

  const activateBtn = document.createElement("button");
  activateBtn.type = "button";
  activateBtn.className = item.active ? "quiet" : "";
  activateBtn.textContent = item.active ? "Deactivate" : "Use as Brain";
  activateBtn.addEventListener("click", () => {
    void handleSetActive(item.active ? null : entry.id, activateBtn);
  });

  const removeBtn = document.createElement("button");
  removeBtn.type = "button";
  removeBtn.className = "danger";
  removeBtn.textContent = "Remove";
  removeBtn.addEventListener("click", () => {
    void handleRemoveModel(entry.id, entry.kind === "huggingface-gguf", removeBtn);
  });

  actions.append(activateBtn, removeBtn);
  li.append(head, meta, actions);
  return li;
}

function renderCustomModelsList(data: CustomBrainListResponse): void {
  lastCustomList = data;
  const list = element("custom-models-list");
  if (data.models.length === 0) {
    const empty = document.createElement("li");
    const note = document.createElement("span");
    note.className = "why";
    note.textContent =
      "No custom brain models registered yet. Inspect a Hugging Face GGUF, bind a local .gguf, or add an enterprise endpoint above.";
    empty.append(note);
    list.replaceChildren(empty);
    return;
  }
  list.replaceChildren(...data.models.map((item) => renderCustomModelItem(item)));
}

function applyEnvelopeView(
  env: CustomBrainIpcEnvelope<unknown, SettingsView>,
  fallbackRefresh?: () => void,
): void {
  if (env.ok && env.view && currentOnView) {
    currentOnView(env.view);
    return;
  }
  fallbackRefresh?.();
}

async function refreshCustomModelsFromBridge(silent = false): Promise<void> {
  const api = bridge;
  if (typeof api.listCustomBrainModels !== "function") {
    if (!silent) setStatusText("custom-brain-status", UNAVAILABLE_RPC_MSG, false);
    return;
  }
  try {
    const res = await api.listCustomBrainModels();
    if (!res.ok) {
      setStatusText("custom-brain-status", res.error, true);
      if (!silent) stamp(res.error, true);
      return;
    }
    renderCustomModelsList(res.data);
    setStatusText(
      "custom-brain-status",
      `${res.data.models.length} custom model${res.data.models.length === 1 ? "" : "s"} registered` +
        (res.data.activeCustomBrainId ? ` · active: ${res.data.activeCustomBrainId}` : ""),
      false,
    );
    applyEnvelopeView(res);
  } catch (error: unknown) {
    const msg = isUnmountedHandlerError(error)
      ? UNAVAILABLE_RPC_MSG
      : ipcErrorText(error, "Could not list custom brain models.");
    setStatusText("custom-brain-status", msg, !isUnmountedHandlerError(error));
    if (!silent) stamp(msg, !isUnmountedHandlerError(error));
  }
}

async function handleSetActive(id: string | null, button: HTMLButtonElement): Promise<void> {
  const api = bridge;
  if (typeof api.setActiveCustomBrainModel !== "function") {
    setStatusText("custom-brain-status", UNAVAILABLE_RPC_MSG, false);
    stamp("Custom brain IPC unavailable", true);
    return;
  }
  button.disabled = true;
  try {
    const res = await api.setActiveCustomBrainModel({ id });
    if (!res.ok) {
      setStatusText("custom-brain-status", res.error, true);
      stamp(res.error, true);
      return;
    }
    const nextActive = res.data.activeCustomBrainId;
    renderCustomModelsList({
      activeCustomBrainId: nextActive,
      models: lastCustomList.models.map((m) => ({ ...m, active: m.entry.id === nextActive })),
    });
    const note = nextActive
      ? `Active custom brain set to "${nextActive}".`
      : "Custom brain deactivated (reverted to standard brain).";
    setStatusText("custom-brain-status", note, false);
    stamp(nextActive ? "Custom brain activated" : "Custom brain deactivated");
    applyEnvelopeView(res);
  } catch (error: unknown) {
    const msg = isUnmountedHandlerError(error)
      ? UNAVAILABLE_RPC_MSG
      : ipcErrorText(error, "Could not update active custom brain.");
    setStatusText("custom-brain-status", msg, true);
    stamp(msg, true);
  } finally {
    button.disabled = false;
  }
}

async function handleRemoveModel(
  id: string,
  deleteFiles: boolean,
  button: HTMLButtonElement,
): Promise<void> {
  const api = bridge;
  if (typeof api.removeCustomBrainModel !== "function") {
    setStatusText("custom-brain-status", UNAVAILABLE_RPC_MSG, false);
    stamp("Custom brain IPC unavailable", true);
    return;
  }
  button.disabled = true;
  try {
    const res = await api.removeCustomBrainModel({ id, deleteFiles });
    if (!res.ok) {
      setStatusText("custom-brain-status", res.error, true);
      stamp(res.error, true);
      return;
    }
    const nextActive =
      lastCustomList.activeCustomBrainId === id ? null : lastCustomList.activeCustomBrainId;
    renderCustomModelsList({
      activeCustomBrainId: nextActive,
      models: lastCustomList.models.filter((m) => m.entry.id !== id),
    });
    setStatusText(
      "custom-brain-status",
      `Removed custom model "${id}"${res.data.deletedFiles ? " and deleted managed files" : ""}.`,
      false,
    );
    stamp("Custom model removed");
    applyEnvelopeView(res);
  } catch (error: unknown) {
    const msg = isUnmountedHandlerError(error)
      ? UNAVAILABLE_RPC_MSG
      : ipcErrorText(error, "Could not remove custom model.");
    setStatusText("custom-brain-status", msg, true);
    stamp(msg, true);
  } finally {
    button.disabled = false;
  }
}

function showDownloadProgress(progress: CustomBrainDownloadProgressView): void {
  const el = document.getElementById("custom-hf-progress");
  if (!el) return;
  const pct =
    progress.overallTotalBytes > 0
      ? Math.min(100, Math.round((progress.overallReceivedBytes / progress.overallTotalBytes) * 100))
      : 0;
  el.hidden = false;
  el.textContent =
    `Downloading shard ${progress.shardIndex}/${progress.shardCount} (${progress.fileName}): ` +
    `${formatByteSize(progress.overallReceivedBytes)} / ${formatByteSize(progress.overallTotalBytes)} (${pct}%)`;
}

/** Non-secret diagnostic snapshot compatible with `window.aichanDebug()`. */
export function getCustomBrainDebugSnapshot(): CustomBrainDebugTelemetry {
  const kinds: Record<CustomBrainModelKind, number> = {
    "huggingface-gguf": 0,
    "local-gguf": 0,
    "enterprise-openai": 0,
  };
  for (const item of lastCustomList.models) {
    kinds[item.entry.kind] += 1;
  }
  const resolvedTier: VramBudgetTierIdView =
    lastVramData?.recommendation.tier ??
    (lastConfiguredProfile === "auto" ? "16gb" : lastConfiguredProfile);
  return {
    configuredVramProfile: lastConfiguredProfile,
    resolvedVramTier: resolvedTier,
    cpuRamCapMb: lastConfiguredCpuRamCapMb,
    activeCustomBrainId: lastCustomList.activeCustomBrainId,
    customModelCount: lastCustomList.models.length,
    kinds,
  };
}

/** Renders the VRAM Budget Profile & Custom Models card strictly from `SettingsView` (zero IPC on boot). */
export function showCustomBrainModels(
  view: SettingsView,
  onView: (fresh: SettingsView) => void,
): void {
  currentOnView = onView;
  if (view.hardware) {
    lastConfiguredProfile = view.hardware.vramBudgetProfile;
    lastConfiguredCpuRamCapMb = view.hardware.cpuRamCapMb;
  }
  renderVramProfile(view.vramRecommendation ?? lastVramData);
  renderCustomModelsList(view.customBrain ?? lastCustomList);
  renderEndpointLocalityPreview();
}

/** Wires all event listeners for the VRAM Budget Profile and Custom Models cards under `Settings -> Models & engines`. */
export function wireCustomBrainModels(
  onView: (fresh: SettingsView) => void,
  save: (patch: SettingsPatch) => Promise<boolean>,
): void {
  currentOnView = onView;
  const api = bridge;

  // --- VRAM Budget Profile Tier Selector & Refresh -----------------------
  const vramSelect = element<HTMLSelectElement>("vram-budget-profile");
  vramSelect.addEventListener("change", () => {
    const chosen = vramSelect.value;
    if (!isVramBudgetProfileSetting(chosen)) return;
    lastConfiguredProfile = chosen;

    if (typeof api.vramBudgetProfile === "function") {
      vramSelect.disabled = true;
      void api
        .vramBudgetProfile({ vramBudgetProfile: chosen, apply: true })
        .then((res) => {
          if (!res.ok) {
            stamp(res.error, true);
            return;
          }
          renderVramProfile(res.data);
          stamp("VRAM profile saved");
          applyEnvelopeView(res);
        })
        .catch(async (error: unknown) => {
          if (isUnmountedHandlerError(error)) {
            await save({ hardware: { vramBudgetProfile: chosen } });
            renderVramProfile(null);
            return;
          }
          stamp(ipcErrorText(error, "Could not update VRAM profile."), true);
        })
        .finally(() => {
          vramSelect.disabled = false;
        });
      return;
    }

    void save({ hardware: { vramBudgetProfile: chosen } });
    renderVramProfile(null);
  });

  const vramRefreshBtn = element<HTMLButtonElement>("vram-budget-refresh");
  vramRefreshBtn.addEventListener("click", () => {
    if (typeof api.vramBudgetProfile !== "function") {
      setStatusText("vram-budget-summary", UNAVAILABLE_RPC_MSG, false);
      return;
    }
    vramRefreshBtn.disabled = true;
    void api
      .vramBudgetProfile({})
      .then((res) => {
        if (!res.ok) {
          setStatusText("vram-budget-summary", res.error, true);
          stamp(res.error, true);
          return;
        }
        renderVramProfile(res.data);
        stamp("VRAM profile refreshed");
        applyEnvelopeView(res);
      })
      .catch((error: unknown) => {
        const msg = isUnmountedHandlerError(error)
          ? UNAVAILABLE_RPC_MSG
          : ipcErrorText(error, "Could not read VRAM profile.");
        setStatusText("vram-budget-summary", msg, !isUnmountedHandlerError(error));
        stamp(msg, !isUnmountedHandlerError(error));
      })
      .finally(() => {
        vramRefreshBtn.disabled = false;
      });
  });

  // --- HuggingFace Inspect-before-Download Consent Gate ------------------
  const hfRepoInput = element<HTMLInputElement>("custom-hf-repo");
  const hfFileInput = element<HTMLInputElement>("custom-hf-file");
  const hfQuantInput = element<HTMLInputElement>("custom-hf-quant");
  const hfShaInput = element<HTMLInputElement>("custom-hf-sha256");
  const hfLabelInput = element<HTMLInputElement>("custom-hf-label");
  const hfInspectBtn = element<HTMLButtonElement>("custom-hf-inspect");
  const hfConfirmBtn = element<HTMLButtonElement>("custom-hf-confirm");
  const hfCancelBtn = element<HTMLButtonElement>("custom-hf-cancel");
  const hfProgressEl = element("custom-hf-progress");

  // Any edit invalidates a prior preflight so Confirm & Download can never download an uninspected target.
  for (const input of [hfRepoInput, hfFileInput, hfQuantInput, hfShaInput]) {
    input.addEventListener("input", () => {
      if (pendingPreflight) {
        clearHfPreflightPreview();
      }
    });
  }

  hfCancelBtn.addEventListener("click", () => {
    clearHfPreflightPreview();
    hfProgressEl.hidden = true;
    hfProgressEl.textContent = "";
    setStatusText("custom-brain-status", "Hugging Face preflight cleared. Nothing was downloaded.", false);
  });

  element<HTMLFormElement>("custom-hf-form").addEventListener("submit", (event) => {
    event.preventDefault();
    clearHfPreflightPreview();
    hfProgressEl.hidden = true;
    hfProgressEl.textContent = "";

    const repoOrUrl = hfRepoInput.value.trim();
    const file = hfFileInput.value.trim() || undefined;
    const quant = hfQuantInput.value.trim() || undefined;
    const expectedSha256 = hfShaInput.value.trim() || undefined;

    if (!repoOrUrl) {
      setStatusText("custom-brain-status", "Enter a Hugging Face repo ID (org/model-GGUF) or URL first.", true);
      return;
    }
    if (expectedSha256 !== undefined && !isValidSha256Hex(expectedSha256)) {
      setStatusText("custom-brain-status", "Expected SHA-256 must be a 64-character hex string.", true);
      return;
    }
    let spec;
    try {
      spec = buildHuggingFaceSourceInput({ sourceOrRepo: repoOrUrl, file, quant });
    } catch (err: unknown) {
      setStatusText(
        "custom-brain-status",
        err instanceof Error ? err.message : "Invalid Hugging Face repository specifier.",
        true,
      );
      return;
    }

    if (typeof api.inspectHfCustomBrainModel !== "function") {
      setStatusText("custom-brain-status", UNAVAILABLE_RPC_MSG, false);
      return;
    }

    const requestKey = buildHfFormKey();
    hfInspectBtn.disabled = true;
    setStatusText("custom-brain-status", "Inspecting Hugging Face metadata (no weights downloaded)…", false);

    void api
      .inspectHfCustomBrainModel({
        source: spec.source ?? repoOrUrl,
        ...(spec.repoId ? { repoId: spec.repoId } : {}),
        ...(spec.revision ? { revision: spec.revision } : {}),
        ...(spec.file ? { file: spec.file } : {}),
        ...(spec.quant ? { quant: spec.quant } : {}),
        ...(expectedSha256 ? { expectedSha256 } : {}),
      })
      .then((res) => {
        if (!res.ok) {
          setStatusText("custom-brain-status", res.error, true);
          stamp(res.error, true);
          return;
        }
        if (buildHfFormKey() !== requestKey) {
          // User edited the form while preflight was in flight; keep Confirm locked!
          clearHfPreflightPreview();
          return;
        }
        pendingPreflight = { requestKey, report: res.data, quantHint: quant };
        renderHfPreflightPreview(res.data, quant);
        setStatusText(
          "custom-brain-status",
          `Preflight ready (${res.data.shardCount} file${res.data.shardCount === 1 ? "" : "s"}, ${formatByteSize(res.data.totalSizeBytes)}). Review above and click "Confirm & Download" to proceed.`,
          false,
        );
      })
      .catch((error: unknown) => {
        const msg = isUnmountedHandlerError(error)
          ? UNAVAILABLE_RPC_MSG
          : ipcErrorText(error, "Hugging Face preflight inspection failed.");
        setStatusText("custom-brain-status", msg, !isUnmountedHandlerError(error));
        stamp(msg, !isUnmountedHandlerError(error));
      })
      .finally(() => {
        hfInspectBtn.disabled = false;
      });
  });

  hfConfirmBtn.addEventListener("click", () => {
    if (!pendingPreflight || pendingPreflight.requestKey !== buildHfFormKey()) {
      clearHfPreflightPreview();
      setStatusText(
        "custom-brain-status",
        'Inspect the Hugging Face model first before clicking "Confirm & Download".',
        true,
      );
      return;
    }
    if (typeof api.importHfCustomBrainModel !== "function") {
      setStatusText("custom-brain-status", UNAVAILABLE_RPC_MSG, false);
      return;
    }

    const report = pendingPreflight.report;
    const label = hfLabelInput.value.trim() || undefined;
    const expectedSha256 = hfShaInput.value.trim() || undefined;

    hfConfirmBtn.disabled = true;
    hfInspectBtn.disabled = true;
    hfProgressEl.hidden = false;
    hfProgressEl.textContent = `Downloading ${report.suggestedLabel} (${report.shardCount} file${report.shardCount === 1 ? "" : "s"})…`;
    setStatusText("custom-brain-status", "User consented — downloading verified GGUF from Hugging Face…", false);

    void api
      .importHfCustomBrainModel({
        source: report.source.primaryUrl,
        userConsented: true,
        ...(label ? { label } : {}),
        ...(expectedSha256 ? { expectedSha256 } : {}),
      })
      .then((res) => {
        if (!res.ok) {
          setStatusText("custom-brain-status", res.error, true);
          stamp(res.error, true);
          hfConfirmBtn.disabled = false;
          return;
        }
        const entry = res.data.entry;
        clearHfPreflightPreview();
        hfProgressEl.hidden = true;
        hfProgressEl.textContent = "";
        hfRepoInput.value = "";
        hfFileInput.value = "";
        hfQuantInput.value = "";
        hfShaInput.value = "";
        hfLabelInput.value = "";

        const nextModels = [
          ...lastCustomList.models.filter((m) => m.entry.id !== entry.id),
          {
            entry,
            active: lastCustomList.activeCustomBrainId === entry.id,
            onDisk: true,
            missingShards: [],
          },
        ];
        renderCustomModelsList({
          activeCustomBrainId: lastCustomList.activeCustomBrainId,
          models: nextModels,
        });
        setStatusText(
          "custom-brain-status",
          `Imported "${entry.label}" (${entry.shardCount} file${entry.shardCount === 1 ? "" : "s"}, ${formatByteSize(entry.sizeBytes)}).`,
          false,
        );
        stamp("Custom model imported");
        applyEnvelopeView(res);
      })
      .catch((error: unknown) => {
        const msg = isUnmountedHandlerError(error)
          ? UNAVAILABLE_RPC_MSG
          : ipcErrorText(error, "Custom model download failed.");
        setStatusText("custom-brain-status", msg, true);
        stamp(msg, true);
        hfConfirmBtn.disabled = false;
      })
      .finally(() => {
        hfInspectBtn.disabled = false;
      });
  });

  // --- Bind Local `.gguf` Form -------------------------------------------
  const localPathInput = element<HTMLInputElement>("custom-local-path");
  const localLabelInput = element<HTMLInputElement>("custom-local-label");
  const localShaInput = element<HTMLInputElement>("custom-local-sha256");
  const localBindBtn = element<HTMLButtonElement>("custom-local-bind");

  element<HTMLFormElement>("custom-local-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const filePath = localPathInput.value.trim();
    const label = localLabelInput.value.trim() || undefined;
    const expectedSha256 = localShaInput.value.trim() || undefined;

    if (!filePath) {
      setStatusText("custom-brain-status", "Enter an absolute path to a local .gguf file.", true);
      return;
    }
    if (expectedSha256 !== undefined && !isValidSha256Hex(expectedSha256)) {
      setStatusText("custom-brain-status", "Expected SHA-256 must be a 64-character hex string.", true);
      return;
    }
    if (typeof api.bindLocalCustomBrainModel !== "function") {
      setStatusText("custom-brain-status", UNAVAILABLE_RPC_MSG, false);
      return;
    }

    localBindBtn.disabled = true;
    void api
      .bindLocalCustomBrainModel({
        filePath,
        ...(label ? { label } : {}),
        ...(expectedSha256 ? { expectedSha256 } : {}),
      })
      .then((res) => {
        if (!res.ok) {
          setStatusText("custom-brain-status", res.error, true);
          stamp(res.error, true);
          return;
        }
        const entry = res.data.entry;
        localPathInput.value = "";
        localLabelInput.value = "";
        localShaInput.value = "";
        const nextModels = [
          ...lastCustomList.models.filter((m) => m.entry.id !== entry.id),
          {
            entry,
            active: lastCustomList.activeCustomBrainId === entry.id,
            onDisk: true,
            missingShards: [],
          },
        ];
        renderCustomModelsList({
          activeCustomBrainId: lastCustomList.activeCustomBrainId,
          models: nextModels,
        });
        setStatusText(
          "custom-brain-status",
          `Bound local GGUF "${entry.label}" (${entry.shardCount} file${entry.shardCount === 1 ? "" : "s"}, ${formatByteSize(entry.sizeBytes)}).`,
          false,
        );
        stamp("Local GGUF bound");
        applyEnvelopeView(res);
      })
      .catch((error: unknown) => {
        const msg = isUnmountedHandlerError(error)
          ? UNAVAILABLE_RPC_MSG
          : ipcErrorText(error, "Could not bind local GGUF.");
        setStatusText("custom-brain-status", msg, true);
        stamp(msg, true);
      })
      .finally(() => {
        localBindBtn.disabled = false;
      });
  });

  // --- Bind Enterprise OpenAI-Compatible Endpoint Form -------------------
  const endpointUrlInput = element<HTMLInputElement>("custom-endpoint-url");
  const endpointModelInput = element<HTMLInputElement>("custom-endpoint-model");
  const endpointLabelInput = element<HTMLInputElement>("custom-endpoint-label");
  const endpointApiKeyEnvInput = element<HTMLInputElement>("custom-endpoint-api-key-env");
  const endpointBindBtn = element<HTMLButtonElement>("custom-endpoint-bind");

  endpointUrlInput.addEventListener("input", renderEndpointLocalityPreview);

  element<HTMLFormElement>("custom-endpoint-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const baseUrl = endpointUrlInput.value.trim();
    const modelId = endpointModelInput.value.trim();
    const label = endpointLabelInput.value.trim() || undefined;
    const apiKeyEnv = endpointApiKeyEnvInput.value.trim() || undefined;

    if (!baseUrl || !modelId) {
      setStatusText(
        "custom-brain-status",
        "Enter both an enterprise endpoint base URL and a model name.",
        true,
      );
      return;
    }
    const loc = classifyEndpointLocality(baseUrl);
    if (loc.scope === "invalid") {
      setStatusText("custom-brain-status", loc.notice, true);
      return;
    }
    if (apiKeyEnv !== undefined && !isSafeEnvVarName(apiKeyEnv)) {
      setStatusText(
        "custom-brain-status",
        "API key field accepts an environment variable name only (e.g. VLLM_API_KEY) — never paste a raw secret key.",
        true,
      );
      return;
    }
    if (typeof api.bindEndpointCustomBrainModel !== "function") {
      setStatusText("custom-brain-status", UNAVAILABLE_RPC_MSG, false);
      return;
    }

    endpointBindBtn.disabled = true;
    void api
      .bindEndpointCustomBrainModel({
        baseUrl,
        modelId,
        ...(label ? { label } : {}),
        ...(apiKeyEnv ? { apiKeyEnv } : {}),
      })
      .then((res) => {
        if (!res.ok) {
          setStatusText("custom-brain-status", res.error, true);
          stamp(res.error, true);
          return;
        }
        const entry = res.data.entry;
        endpointUrlInput.value = "";
        endpointModelInput.value = "";
        endpointLabelInput.value = "";
        endpointApiKeyEnvInput.value = "";
        renderEndpointLocalityPreview();
        const nextModels = [
          ...lastCustomList.models.filter((m) => m.entry.id !== entry.id),
          {
            entry,
            active: lastCustomList.activeCustomBrainId === entry.id,
            onDisk: true,
            missingShards: [],
          },
        ];
        renderCustomModelsList({
          activeCustomBrainId: lastCustomList.activeCustomBrainId,
          models: nextModels,
        });
        setStatusText(
          "custom-brain-status",
          `Bound enterprise endpoint "${entry.label}" (${loc.label}).`,
          false,
        );
        stamp("Enterprise endpoint bound");
        applyEnvelopeView(res);
      })
      .catch((error: unknown) => {
        const msg = isUnmountedHandlerError(error)
          ? UNAVAILABLE_RPC_MSG
          : ipcErrorText(error, "Could not bind enterprise endpoint.");
        setStatusText("custom-brain-status", msg, true);
        stamp(msg, true);
      })
      .finally(() => {
        endpointBindBtn.disabled = false;
      });
  });

  // --- Refresh Custom Models List ----------------------------------------
  const refreshModelsBtn = element<HTMLButtonElement>("custom-models-refresh");
  refreshModelsBtn.addEventListener("click", () => {
    refreshModelsBtn.disabled = true;
    void refreshCustomModelsFromBridge(false).finally(() => {
      refreshModelsBtn.disabled = false;
    });
  });

  if (typeof api.onCustomBrainDownloadProgress === "function") {
    api.onCustomBrainDownloadProgress(showDownloadProgress);
  }
}
