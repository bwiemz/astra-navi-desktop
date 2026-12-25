import type { HardwareFitAssessment } from "../../../core/hardwareFit.ts";
import type { LocalServerDiscoveryResult } from "../../../core/localServerDiscovery.ts";
import type { TwoStageOnboardingSnapshot } from "../../../core/twoStageOnboarding.ts";
import {
  planHonestVoicePreview,
  type HardwareRecommendationView,
  type HonestVoicePreviewPlan,
  type ModelDownloadStatusView,
  type SettingsPatch,
  type SettingsView,
} from "../../../shared/settings.ts";
import { bridge, element, fill, ipcErrorText, stamp, stamped } from "./dom.ts";
import { showFasterReplies } from "./fasterReplies.ts";

export { planHonestVoicePreview, type HonestVoicePreviewPlan };

const BUNDLED_VOICE_NAMES: readonly string[] = ["aria", "bright", "perky"];
const BUILTIN_ONNX_VOICE_NAMES = new Set(["astra", "bright", "calm", "warm", "crisp", "narrator"]);

let latestView: SettingsView | null = null;
let wizardStep = 1;
let wizardOpenedOnce = false;
let wizardDismissed = false;
let activePreviewAudio: HTMLAudioElement | null = null;
let latestDownloadStatus: ModelDownloadStatusView | null = null;
let latestTwoStageSnapshot: TwoStageOnboardingSnapshot | null = null;
let previousWizardFocus: HTMLElement | null = null;
let wizardTrapInstalled = false;
const inertBackgroundState = new Map<HTMLElement, { ariaHidden: string | null; inert: boolean }>();

function getWizardFocusable(dialog: HTMLElement): HTMLElement[] {
  if (typeof dialog.querySelectorAll !== "function") return [];
  const candidates = Array.from(
    dialog.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
    ),
  );
  return candidates.filter(
    (el) => !el.hidden && (typeof el.closest !== "function" || el.closest("[hidden]") === null),
  );
}

function setWizardBackgroundInert(dialog: HTMLElement, makeInert: boolean): void {
  const parent = dialog.parentElement;
  if (!parent || !parent.children) return;
  if (makeInert) {
    for (const child of Array.from(parent.children)) {
      if (child === dialog || (typeof HTMLElement === "function" && !(child instanceof HTMLElement))) {
        continue;
      }
      if (child.tagName === "SCRIPT" || child.tagName === "STYLE") continue;
      if (!inertBackgroundState.has(child as HTMLElement)) {
        inertBackgroundState.set(child as HTMLElement, {
          ariaHidden: child.getAttribute("aria-hidden"),
          inert: Boolean((child as { inert?: boolean }).inert),
        });
      }
      child.setAttribute("aria-hidden", "true");
      (child as { inert?: boolean }).inert = true;
    }
    return;
  }
  for (const [el, prev] of inertBackgroundState) {
    if (prev.ariaHidden === null) el.removeAttribute("aria-hidden");
    else el.setAttribute("aria-hidden", prev.ariaHidden);
    (el as { inert?: boolean }).inert = prev.inert;
  }
  inertBackgroundState.clear();
}

function closeWizardDialog(): void {
  const dialog = document.getElementById("onboarding-wizard");
  if (!dialog) return;
  dialog.hidden = true;
  setWizardBackgroundInert(dialog, false);
  const restore = previousWizardFocus;
  previousWizardFocus = null;
  if (restore && restore.isConnected && typeof restore.focus === "function") {
    restore.focus();
  }
}

function installWizardFocusTrap(): void {
  if (wizardTrapInstalled || typeof document.addEventListener !== "function") return;
  wizardTrapInstalled = true;
  document.addEventListener("keydown", (event) => {
    const dialog = document.getElementById("onboarding-wizard");
    if (!dialog || dialog.hidden) return;
    if (event.key === "Escape") {
      event.preventDefault();
      wizardDismissed = true;
      closeWizardDialog();
      return;
    }
    if (event.key !== "Tab") return;
    const focusable = getWizardFocusable(dialog);
    if (focusable.length === 0) {
      event.preventDefault();
      dialog.focus();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!first || !last) {
      event.preventDefault();
      dialog.focus();
      return;
    }
    const active = document.activeElement;
    if (event.shiftKey) {
      if (active === first || !dialog.contains(active)) {
        event.preventDefault();
        last.focus();
      }
    } else if (active === last || !dialog.contains(active)) {
      event.preventDefault();
      first.focus();
    }
  });
}

function formatEtaHuman(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "a moment";
  if (seconds < 90) return `~${Math.round(seconds)} sec`;
  const mins = Math.max(1, Math.round(seconds / 60));
  return `~${mins} min`;
}

function renderHardwareFitBadge(fit: HardwareFitAssessment): void {
  const badge = document.getElementById("wiz-hw-fit-badge");
  const detail = document.getElementById("wiz-hw-fit-detail");
  if (badge) {
    badge.textContent = fit.badgeLabel;
    badge.dataset["fitTier"] = fit.tier;
    badge.className =
      fit.tone === "ok"
        ? "mcp-badge mcp-badge-ok"
        : fit.tone === "warn"
          ? "mcp-badge mcp-badge-warn"
          : "mcp-badge mcp-badge-off";
  }
  if (detail) {
    const stage1Eta = formatEtaHuman(fit.estimatedStage1SecondsAt100Mbps);
    const stage2Eta = formatEtaHuman(fit.estimatedStage2SecondsAt100Mbps);
    const fitLine =
      fit.tier === "fits-vram"
        ? `${fit.modelLabel} fits cleanly on your graphics card.`
        : fit.tier === "partial-ram-offload"
          ? fit.estimatedGpuLayerPercent > 0
            ? `${fit.modelLabel} shares your graphics card and system memory.`
            : `${fit.modelLabel} runs on your processor using ${Math.round(fit.systemRamGb)} GB of system memory (no gaming graphics card needed).`
          : `Your computer has limited memory for ${fit.modelLabel} — try Small or connect Ollama / LM Studio.`;
    detail.textContent = `${fitLine} One-time download takes ${stage2Eta} on a typical 100 Mbps connection (or start chatting in ${stage1Eta} with Quick-Start while your full brain downloads in the background).`;
  }
}

export function refreshHardwareFitWizard(): void {
  const api = bridge.onboardingShipping;
  if (!api) return;
  const tierEl = document.getElementById("wiz-brain-select") as HTMLSelectElement | null;
  const tier = tierEl?.value || "auto";
  void api
    .assessHardwareFit(tier)
    .then(renderHardwareFitBadge)
    .catch(() => {
      const badge = document.getElementById("wiz-hw-fit-badge");
      if (badge) badge.textContent = "Fit check unavailable";
    });
}

function renderTwoStageProgress(snapshot: TwoStageOnboardingSnapshot): void {
  latestTwoStageSnapshot = snapshot;
  const s1Bar = document.getElementById("wiz-two-stage-stage1-bar") as HTMLProgressElement | null;
  const s2Bar = document.getElementById("wiz-two-stage-stage2-bar") as HTMLProgressElement | null;
  const statusEl = document.getElementById("wiz-two-stage-status");
  const hotSwapBadge = document.getElementById("wiz-two-stage-hotswap-badge");
  const startBtn = document.getElementById("wiz-two-stage-start-btn") as HTMLButtonElement | null;
  const pauseBtn = document.getElementById("wiz-two-stage-pause-btn") as HTMLButtonElement | null;
  const cancelBtn = document.getElementById("wiz-two-stage-cancel-btn") as HTMLButtonElement | null;

  const pct = (received: number, total: number, phase?: string): number => {
    if (phase === "ready") return 100;
    if (total <= 0) return 0;
    return Math.max(0, Math.min(100, Math.round((received / total) * 100)));
  };

  if (s1Bar) {
    s1Bar.value = snapshot.stage1
      ? pct(snapshot.stage1.receivedBytes, snapshot.stage1.totalBytes, snapshot.stage1.phase)
      : 0;
  }
  if (s2Bar) {
    s2Bar.value = snapshot.stage2
      ? pct(snapshot.stage2.receivedBytes, snapshot.stage2.totalBytes, snapshot.stage2.phase)
      : 0;
  }

  const running =
    snapshot.state === "stage1-downloading" ||
    snapshot.state === "stage1-ready-stage2-downloading";
  const paused = snapshot.state === "paused";

  if (startBtn) {
    startBtn.disabled = running;
    startBtn.textContent = paused
      ? "Resume Two-Stage Warmup"
      : snapshot.state === "complete"
        ? "Two-Stage Ready"
        : "Start Quick-Start Download";
  }
  if (pauseBtn) {
    pauseBtn.disabled = !running && !paused;
    pauseBtn.textContent = paused ? "Resume Warmup" : "Pause Warmup";
  }
  if (cancelBtn) {
    cancelBtn.disabled = !running && !paused;
  }

  if (hotSwapBadge) {
    if (snapshot.hotSwapState === "swapped") {
      hotSwapBadge.className = "mcp-badge mcp-badge-ok";
      hotSwapBadge.textContent = `Hot-swap: ${snapshot.activeModel?.label ?? "Primary active"}`;
    } else if (snapshot.hotSwapState === "queued-for-turn-boundary") {
      hotSwapBadge.className = "mcp-badge mcp-badge-warn";
      hotSwapBadge.textContent = "Hot-swap: queued for turn boundary";
    } else if (snapshot.hotSwapState === "stage1-active") {
      hotSwapBadge.className = "mcp-badge mcp-badge-ok";
      hotSwapBadge.textContent = "Stage 1 live · Stage 2 downloading";
    } else if (snapshot.hotSwapState === "local-server-active") {
      hotSwapBadge.className = "mcp-badge mcp-badge-ok";
      hotSwapBadge.textContent = `Local server active (<15s)`;
    } else {
      hotSwapBadge.className = "mcp-badge mcp-badge-off";
      hotSwapBadge.textContent = "Hot-swap: idle";
    }
  }

  if (statusEl) {
    if (snapshot.state === "error" && snapshot.error) {
      statusEl.textContent = `Warmup error: ${snapshot.error}`;
    } else if (snapshot.hotSwapState === "local-server-active" && snapshot.activeModel) {
      statusEl.textContent = `Connected to local server: ${snapshot.activeModel.label} (${snapshot.activeModel.pathOrUrl}).`;
    } else if (snapshot.state === "complete" && snapshot.activeModel) {
      statusEl.textContent = `Active model: ${snapshot.activeModel.label} (SHA-256 verified, ${snapshot.hotSwapHistory.length} clean hot-swap(s)).`;
    } else if (snapshot.state === "queued-hotswap") {
      statusEl.textContent = `Stage 2 verified on disk; waiting for active turn to finish before hot-swapping cleanly.`;
    } else if (snapshot.state === "stage1-ready-stage2-downloading") {
      const s2Pct = snapshot.stage2
        ? pct(snapshot.stage2.receivedBytes, snapshot.stage2.totalBytes, snapshot.stage2.phase)
        : 0;
      statusEl.textContent = `Stage 1 live for instant replies! Stage 2 (${snapshot.stage2?.artifact.label ?? "primary"}) downloading in background: ${s2Pct}%.`;
    } else if (snapshot.state === "stage1-downloading") {
      const s1Pct = snapshot.stage1
        ? pct(snapshot.stage1.receivedBytes, snapshot.stage1.totalBytes, snapshot.stage1.phase)
        : 0;
      statusEl.textContent = `Downloading Stage 1 instant warmup (${snapshot.stage1?.artifact.fileName ?? "0.8B"}): ${s1Pct}%…`;
    } else if (snapshot.state === "paused") {
      statusEl.textContent = "Two-stage warmup paused (partial .part file kept for HTTP Range resume).";
    } else if (snapshot.state === "cancelled") {
      statusEl.textContent = "Two-stage warmup cancelled.";
    }
  }
}

function renderDiscoveredLocalServers(
  result: LocalServerDiscoveryResult,
  onView: (view: SettingsView) => void,
): void {
  const statusEl = document.getElementById("wiz-discover-local-status");
  const listEl = document.getElementById("wiz-local-servers-list");
  if (statusEl) {
    statusEl.textContent =
      result.reachableCount > 0
        ? `Found ${result.reachableCount} loopback server(s) on 127.0.0.1 in ${result.elapsedMs}ms. Click "Use This Local Server" to bind (never auto-bound).`
        : `Scanned 127.0.0.1 (Ollama 11434, LM Studio 1234, llama-server 8080) in ${result.elapsedMs}ms: no local server detected.`;
  }
  if (!listEl) return;

  listEl.replaceChildren(
    ...result.servers.map((srv) => {
      const li = document.createElement("li");
      li.dataset["localServer"] = srv.id;
      const info = document.createElement("div");
      const title = document.createElement("strong");
      title.textContent = srv.label;
      const meta = document.createElement("span");
      meta.className = "why";
      meta.textContent = srv.reachable
        ? ` — Reachable (${srv.latencyMs}ms) · ${srv.models.length} model(s)${srv.recommendedModel ? ` (suggested: ${srv.recommendedModel})` : ""}`
        : ` — Not running (${srv.error ?? "no response"})`;
      info.append(title, meta);
      li.append(info);

      if (srv.reachable) {
        const actions = document.createElement("div");
        actions.className = "backup-actions";
        const modelToBind = srv.recommendedModel ?? srv.models[0] ?? "default";
        const bindBtn = document.createElement("button");
        bindBtn.type = "button";
        bindBtn.className = "quiet";
        bindBtn.dataset["bindLocalServer"] = srv.id;
        bindBtn.textContent = `Use ${srv.id} (${modelToBind})`;
        bindBtn.addEventListener("click", () => {
          const api = bridge.onboardingShipping;
          if (!api) return;
          bindBtn.disabled = true;
          void api
            .bindLocalServer({
              serverKind: srv.id,
              baseUrl: srv.baseUrl,
              model: modelToBind,
              explicitUserClick: true,
            })
            .then((res) => {
              if (res.ok) {
                onView(res.view);
                renderTwoStageProgress(res.twoStage);
                if (statusEl) {
                  statusEl.textContent = `Bound ${res.boundServer.serverKind} at ${res.boundServer.baseUrl} (model: ${res.boundServer.model}). Ready in <15s!`;
                }
                stamp(`Bound local server ${res.boundServer.serverKind}`);
              } else if (statusEl) {
                statusEl.textContent = `Could not bind local server: ${res.error}`;
              }
            })
            .catch((error: unknown) => {
              if (statusEl) {
                statusEl.textContent = ipcErrorText(error, "Could not bind local server.");
              }
            })
            .finally(() => {
              bindBtn.disabled = false;
            });
        });
        actions.append(bindBtn);
        li.append(actions);
      }
      return li;
    }),
  );
}

function formatGb(bytes: number): string {
  return `${(bytes / 1e9).toFixed(2)} GB`;
}

function formatEta(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return "estimating…";
  if (seconds < 60) return `${seconds}s left`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return mins < 60 ? `${mins}m ${secs}s left` : `${Math.floor(mins / 60)}h ${mins % 60}m left`;
}

export function refreshDiskSpaceWizard(): void {
  const diskEl = element("wiz-disk-status");
  const tier = element<HTMLSelectElement>("wiz-brain-select").value || "auto";
  diskEl.textContent = "Checking free disk space…";
  void bridge
    .checkDiskSpace(tier)
    .then((info) => {
      if (info.alreadyDownloaded) {
        diskEl.textContent = `Model "${info.label}" is already downloaded on disk (${formatGb(info.availableBytes)} free).`;
        diskEl.classList.remove("disk-warn");
      } else if (info.enough) {
        diskEl.textContent = `Disk space: ${formatGb(info.availableBytes)} free (need ${formatGb(info.requiredBytes)} including headroom — OK).`;
        diskEl.classList.remove("disk-warn");
      } else {
        diskEl.textContent = `Low disk space: ${formatGb(info.availableBytes)} free, need ${formatGb(info.requiredBytes)} for "${info.label}".`;
        diskEl.classList.add("disk-warn");
      }
    })
    .catch(() => {
      diskEl.textContent = "";
    });
}

export function renderDownloadProgress(status: ModelDownloadStatusView): void {
  const justReady = status.state === "ready" && latestDownloadStatus?.state !== "ready";
  latestDownloadStatus = status;
  // Her brain is here now: the helper that belongs to it can be offered.
  if (justReady) showFasterReplies();
  const box = element("wiz-download-box");
  const banner = element("download-banner");
  const active =
    status.state === "downloading" ||
    status.state === "paused" ||
    status.state === "verifying" ||
    status.state === "error";
  box.hidden = status.state === "idle";
  banner.hidden = !active;

  if (status.state === "idle") return;

  const pct =
    status.total > 0 ? Math.min(100, Math.round((status.received / status.total) * 100)) : 0;
  const mbps = (status.bytesPerSec / 1e6).toFixed(1);
  const eta = formatEta(status.etaSeconds);
  const diskPart =
    status.freeDiskBytes !== null ? ` · ${formatGb(status.freeDiskBytes)} disk free` : "";
  const statsLine =
    status.state === "ready"
      ? `Ready on disk (${formatGb(status.total)}).`
      : status.state === "verifying"
        ? "Verifying SHA-256 checksum…"
        : status.state === "paused"
          ? `Paused at ${pct}% (${formatGb(status.received)} / ${formatGb(status.total)})${diskPart}`
          : status.state === "error"
            ? `Download interrupted: ${status.error ?? "unknown error"}`
            : `${pct}% · ${formatGb(status.received)} / ${formatGb(status.total)} · ${mbps} MB/s · ${eta}${diskPart}`;

  element("wiz-dl-label").textContent = status.label || "Local AI Brain";
  element<HTMLProgressElement>("wiz-dl-bar").value = pct;
  element("wiz-dl-stats").textContent = statsLine;
  const wizToggle = element<HTMLButtonElement>("wiz-dl-toggle");
  wizToggle.hidden = status.state === "ready" || status.state === "verifying";
  wizToggle.textContent = status.state === "paused" || status.state === "error" ? "Resume" : "Pause";

  element("banner-dl-title").textContent =
    status.state === "paused"
      ? `Paused: ${status.label}`
      : status.state === "error"
        ? `Download stalled: ${status.label}`
        : `Downloading ${status.label}…`;
  element<HTMLProgressElement>("banner-dl-bar").value = pct;
  element("banner-dl-stats").textContent = statsLine;
  const bannerToggle = element<HTMLButtonElement>("banner-dl-toggle");
  bannerToggle.hidden = status.state === "verifying";
  bannerToggle.textContent =
    status.state === "paused" || status.state === "error" ? "Resume" : "Pause";
}

export function renderBootstrapList(status: SettingsView["bootstrapStatus"]): void {
  const container = element<HTMLDivElement>("wiz-bootstrap-list");
  const rows: {
    task: "ocr" | "launcher" | "browser-bridge" | "voice";
    label: string;
    ready?: boolean;
    detail?: string;
  }[] = [
    { task: "ocr", label: "Fast ONNX OCR", ready: status?.ocr.ready, detail: status?.ocr.detail },
    {
      task: "launcher",
      label: "Desktop App Menu Shortcut",
      ready: status?.launcher.ready,
      detail: status?.launcher.detail,
    },
    {
      task: "browser-bridge",
      label: "Browser DOM Native Host",
      ready: status?.browserBridge.ready,
      detail: status?.browserBridge.detail,
    },
    {
      task: "voice",
      label: "Full Qwen-TTS Python Env",
      ready: status?.voice.ready,
      detail: status?.voice.detail,
    },
  ];
  container.replaceChildren(
    ...rows.map((entry) => {
      const wrap = document.createElement("div");
      wrap.className = "wiz-service-row";
      const left = document.createElement("div");
      const title = document.createElement("strong");
      title.textContent = entry.label;
      const desc = document.createElement("div");
      desc.className = "why";
      desc.textContent =
        entry.detail ?? (entry.ready ? "Ready" : "Optional — click Setup to install");
      left.append(title, desc);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = entry.ready ? "Re-run" : "Setup";
      btn.addEventListener("click", () => {
        btn.disabled = true;
        element("wiz-bootstrap-note").textContent = `Setting up ${entry.label}…`;
        void bridge
          .runBootstrap(entry.task)
          .then((res) => {
            if (latestView) latestView = { ...latestView, bootstrapStatus: res.status };
            element("wiz-bootstrap-note").textContent = res.summary.join(" ") || "Done.";
            renderBootstrapList(res.status);
          })
          .catch((error: unknown) => {
            const raw = error instanceof Error ? error.message : "Setup failed.";
            element("wiz-bootstrap-note").textContent = raw.replace(
              /^Error invoking remote method '[^']+': (?:Error: )?/,
              "",
            );
          })
          .finally(() => {
            btn.disabled = false;
          });
      });
      wrap.append(left, btn);
      return wrap;
    }),
  );
}

function plainEnglishHardwareReason(hw: HardwareRecommendationView): string {
  if (typeof hw.friendlyReason === "string" && hw.friendlyReason.trim().length > 0) {
    return hw.friendlyReason.trim();
  }
  const tierLabel =
    hw.recommendedTier === "small"
      ? "Small"
      : hw.recommendedTier === "standard"
        ? "Standard"
        : hw.recommendedTier === "large"
          ? "Large"
          : "Workstation";
  if (hw.gpuName && hw.totalVramGb > 0) {
    return `Recommended: ${tierLabel} — sized to run smoothly on your ${hw.gpuName} (${Math.round(hw.totalVramGb)} GB graphics memory).`;
  }
  return `Recommended: ${tierLabel} — tuned to run smoothly on your processor (${Math.round(hw.systemRamGb)} GB system memory).`;
}

export function refreshHardwareWizard(): void {
  const summary = element("wiz-hw-summary");
  const reason = element("wiz-hw-reason");
  const techDetails = document.getElementById("wiz-hw-tech-details");
  const techReason = document.getElementById("wiz-hw-tech-reason");
  summary.textContent = "Probing GPU VRAM, memory bandwidth, and system RAM…";
  reason.textContent = "";
  if (techReason) techReason.textContent = "";
  if (techDetails) techDetails.hidden = true;
  void bridge
    .hardwareProfile()
    .then((hw) => {
      const gpuLabel = hw.gpuName
        ? `${hw.gpuName} (${hw.freeVramGb}/${hw.totalVramGb} GB VRAM free)`
        : "CPU mode (no discrete NVIDIA GPU)";
      const bwLabel = hw.memoryBandwidthGbps !== null ? `, ${hw.memoryBandwidthGbps} GB/s` : "";
      summary.textContent = `Detected: ${gpuLabel}, ${hw.systemRamGb} GB RAM, ${hw.cpuThreads} threads${bwLabel}.`;
      reason.textContent = plainEnglishHardwareReason(hw);
      if (techReason && techDetails) {
        const specParts: string[] = [];
        if (hw.reason) specParts.push(hw.reason);
        const meta: string[] = [];
        if (typeof hw.quantization === "string" && hw.quantization) {
          meta.push(`Quantization: ${hw.quantization}`);
        }
        if (typeof hw.contextSize === "number" && hw.contextSize > 0) {
          meta.push(`Context: ${hw.contextSize.toLocaleString()} tokens`);
        }
        if (typeof hw.leanMemory === "boolean") {
          meta.push(`Memory mode: ${hw.leanMemory ? "lean" : "standard"}`);
        }
        if (meta.length > 0) specParts.push(meta.join(" · "));
        techReason.textContent = specParts.join(" — ");
        techDetails.hidden = techReason.textContent.length === 0;
      }
      const tierSelect = element<HTMLSelectElement>("wiz-brain-select");
      const hasCurrentOption = [...tierSelect.options].some(
        (opt) => opt.value === tierSelect.value,
      );
      if (
        (!wizardDirtyFields.has("brain") || !hasCurrentOption) &&
        [...tierSelect.options].some((opt) => opt.value === hw.recommendedTier)
      ) {
        tierSelect.value = hw.recommendedTier;
      }
      refreshDiskSpaceWizard();
      refreshHardwareFitWizard();
    })
    .catch(() => {
      summary.textContent = "Could not probe GPU; you can still select a brain tier below.";
      refreshDiskSpaceWizard();
      refreshHardwareFitWizard();
    });
}

export function refreshPolicyAuditWizard(): void {
  const badge = element("wiz-audit-badge");
  const list = element("wiz-audit-findings");
  badge.className = "audit-badge";
  badge.textContent = "Checking…";
  list.replaceChildren();
  void bridge
    .runPolicyAudit()
    .then((audit) => {
      badge.className = `audit-badge ${audit.ok ? "pass" : "fail"}`;
      badge.textContent = audit.ok
        ? `PASS (0 critical, ${audit.counts.warning} warnings)`
        : `REVIEW (${audit.counts.critical} critical, ${audit.counts.warning} warnings)`;
      if (audit.findings.length === 0) {
        const li = document.createElement("li");
        li.textContent = "No security conflicts or risky rules detected.";
        list.append(li);
      } else {
        for (const f of audit.findings.slice(0, 5)) {
          const li = document.createElement("li");
          li.textContent = `[${f.severity}] ${f.message}`;
          list.append(li);
        }
      }
    })
    .catch(() => {
      badge.className = "audit-badge fail";
      badge.textContent = "Could not run policy audit.";
    });
}

export function showWizardStep(step: number): void {
  wizardStep = Math.max(1, Math.min(4, step));
  element("wiz-step-indicator").textContent = `Step ${wizardStep} of 4`;
  for (let i = 1; i <= 4; i += 1) {
    element(`wiz-step-${i}`).hidden = i !== wizardStep;
  }
  element<HTMLButtonElement>("wiz-prev").disabled = wizardStep === 1;
  element<HTMLButtonElement>("wiz-next").hidden = wizardStep === 4;
  element<HTMLButtonElement>("wiz-finish").hidden = wizardStep !== 4;
  if (wizardStep === 1) refreshHardwareWizard();
  if (wizardStep === 3) renderBootstrapList(latestView?.bootstrapStatus);
  if (wizardStep === 4) refreshPolicyAuditWizard();
}

const wizardDirtyFields = new Set<"brain" | "language" | "voice" | "alwaysListening">();

export function openWizard(step = 1): void {
  wizardOpenedOnce = true;
  installWizardFocusTrap();
  wizardDirtyFields.clear();
  const dialog = element("onboarding-wizard");
  if (dialog.hidden) {
    previousWizardFocus =
      typeof HTMLElement === "function" && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
  }
  element("wiz-finish-note").textContent = "";
  dialog.hidden = false;
  setWizardBackgroundInert(dialog, true);
  showWizardStep(step);
  const first = getWizardFocusable(dialog)[0] ?? dialog;
  if (typeof first.focus === "function") first.focus();
}

export function showOnboarding(view: SettingsView): void {
  latestView = view;
  const wizardOpen = !element("onboarding-wizard").hidden;
  const brainSelect = element<HTMLSelectElement>("wiz-brain-select");
  const prevBrain = brainSelect.value;
  fill(
    brainSelect,
    [
      { value: "auto", label: "Auto (hardware recommended)" },
      ...view.brains.map((b) => ({ value: b.id, label: b.label })),
    ],
    wizardOpen && wizardDirtyFields.has("brain") && prevBrain ? prevBrain : view.brain,
  );
  const langSelect = element<HTMLSelectElement>("wiz-language");
  const prevLang = langSelect.value;
  fill(
    langSelect,
    view.languages.map((language) => ({ value: language.code, label: language.label })),
    wizardOpen && wizardDirtyFields.has("language") && prevLang ? prevLang : view.language,
  );
  const voiceList = view.voices.length > 0 ? view.voices : [...BUNDLED_VOICE_NAMES];
  const voiceSelect = element<HTMLSelectElement>("wiz-voice");
  const prevVoice = voiceSelect.value;
  const desiredVoice =
    wizardOpen && wizardDirtyFields.has("voice") && prevVoice
      ? prevVoice
      : voiceList.includes(view.voiceDesign)
        ? view.voiceDesign
        : (voiceList[0] ?? "aria");
  fill(
    voiceSelect,
    voiceList.map((name) => {
      const cap = `${name[0]?.toUpperCase() ?? ""}${name.slice(1)}`;
      if (view.designedVoicesReady) return { value: name, label: cap };
      const tag = BUILTIN_ONNX_VOICE_NAMES.has(name.toLowerCase())
        ? "built-in ONNX ready"
        : "sample — needs Full Voice";
      return { value: name, label: `${cap} (${tag})` };
    }),
    desiredVoice,
  );
  if (!(wizardOpen && wizardDirtyFields.has("alwaysListening"))) {
    element<HTMLInputElement>("wiz-always-listening").checked = view.alwaysListening;
  }
  if (!view.onboardingComplete && !wizardOpenedOnce && !wizardDismissed) {
    openWizard(1);
  }
}

export function wireOnboarding(
  onView: (view: SettingsView) => void,
  savePatch: (patch: SettingsPatch) => Promise<boolean>,
): void {
  element<HTMLButtonElement>("open-wizard").addEventListener("click", () => {
    wizardDismissed = false;
    openWizard(1);
  });
  element<HTMLButtonElement>("wiz-skip").addEventListener("click", () => {
    wizardDismissed = true;
    closeWizardDialog();
  });
  element<HTMLButtonElement>("wiz-minimize").addEventListener("click", () => {
    wizardDismissed = true;
    closeWizardDialog();
  });
  element<HTMLButtonElement>("wiz-prev").addEventListener("click", () =>
    showWizardStep(wizardStep - 1),
  );
  element<HTMLButtonElement>("wiz-next").addEventListener("click", () =>
    showWizardStep(wizardStep + 1),
  );
  element<HTMLButtonElement>("wiz-hw-refresh").addEventListener("click", () =>
    refreshHardwareWizard(),
  );
  element<HTMLSelectElement>("wiz-brain-select").addEventListener("change", () => {
    wizardDirtyFields.add("brain");
    refreshDiskSpaceWizard();
    refreshHardwareFitWizard();
  });
  element<HTMLSelectElement>("wiz-voice").addEventListener("change", () => {
    wizardDirtyFields.add("voice");
  });

  // Phase v6.1 Track 2: Loopback local server discovery (strictly explicit user click, zero cold-boot network)
  const discoverBtn = document.getElementById("wiz-discover-local-btn") as HTMLButtonElement | null;
  discoverBtn?.addEventListener("click", () => {
    const api = bridge.onboardingShipping;
    const statusEl = document.getElementById("wiz-discover-local-status");
    if (!api) return;
    discoverBtn.disabled = true;
    if (statusEl) statusEl.textContent = "Scanning loopback 127.0.0.1 (11434, 1234, 8080)…";
    void api
      .discoverLocalServers()
      .then((res) => {
        renderDiscoveredLocalServers(res, onView);
        refreshHardwareFitWizard();
      })
      .catch((error: unknown) => {
        if (statusEl) {
          statusEl.textContent = ipcErrorText(error, "Loopback local server scan failed.");
        }
      })
      .finally(() => {
        discoverBtn.disabled = false;
      });
  });

  // Phase v6.1 Track 2: Two-Stage Instant Warmup controls
  const twoStageStartBtn = document.getElementById(
    "wiz-two-stage-start-btn",
  ) as HTMLButtonElement | null;
  const twoStagePauseBtn = document.getElementById(
    "wiz-two-stage-pause-btn",
  ) as HTMLButtonElement | null;
  const twoStageCancelBtn = document.getElementById(
    "wiz-two-stage-cancel-btn",
  ) as HTMLButtonElement | null;

  twoStageStartBtn?.addEventListener("click", () => {
    const api = bridge.onboardingShipping;
    if (!api) return;
    const tier = element<HTMLSelectElement>("wiz-brain-select").value || "auto";
    const call =
      latestTwoStageSnapshot?.state === "paused"
        ? api.twoStageResume()
        : api.twoStageStart({ primaryTier: tier });
    void call.then(renderTwoStageProgress).catch((error: unknown) => {
      const st = document.getElementById("wiz-two-stage-status");
      if (st) st.textContent = ipcErrorText(error, "Could not start two-stage warmup.");
    });
  });

  twoStagePauseBtn?.addEventListener("click", () => {
    const api = bridge.onboardingShipping;
    if (!api) return;
    const call =
      latestTwoStageSnapshot?.state === "paused" ? api.twoStageResume() : api.twoStagePause();
    void call.then(renderTwoStageProgress).catch((error: unknown) => {
      const st = document.getElementById("wiz-two-stage-status");
      if (st) st.textContent = ipcErrorText(error, "Could not toggle warmup pause.");
    });
  });

  twoStageCancelBtn?.addEventListener("click", () => {
    const api = bridge.onboardingShipping;
    if (!api) return;
    void api
      .twoStageCancel()
      .then(renderTwoStageProgress)
      .catch((error: unknown) => {
        const st = document.getElementById("wiz-two-stage-status");
        if (st) st.textContent = ipcErrorText(error, "Could not cancel warmup.");
      });
  });

  if (bridge.onboardingShipping) {
    bridge.onboardingShipping.onTwoStageProgress(renderTwoStageProgress);
    void bridge.onboardingShipping
      .twoStageStatus()
      .then(renderTwoStageProgress)
      .catch(() => undefined);
  }
  element<HTMLButtonElement>("wiz-use-recommended").addEventListener("click", () => {
    const tier = element<HTMLSelectElement>("wiz-brain-select").value;
    void bridge
      .downloadBrain(tier)
      .then((view) => {
        onView(view);
        element("wiz-hw-reason").textContent =
          `Downloading "${tier}" in the background — feel free to preview the avatar, test voices, or browse Settings while it finishes.`;
        void bridge
          .downloadStatus()
          .then(renderDownloadProgress)
          .catch((error: unknown) => {
            element("wiz-hw-reason").textContent = ipcErrorText(
              error,
              "Could not read download status.",
            );
          });
      })
      .catch((error: unknown) => {
        element("wiz-hw-reason").textContent = ipcErrorText(
          error,
          "The download could not be started.",
        );
      });
  });
  const toggleDownload = (): void => {
    const action =
      latestDownloadStatus?.state === "paused" || latestDownloadStatus?.state === "error"
        ? bridge.resumeBrainDownload()
        : bridge.pauseBrainDownload();
    void action.then(renderDownloadProgress).catch((error: unknown) => {
      // Said beside both buttons: either may have been the one pressed.
      const why = ipcErrorText(error, "The download did not answer.");
      element("wiz-dl-stats").textContent = why;
      element("banner-dl-stats").textContent = why;
    });
  };
  element<HTMLButtonElement>("wiz-dl-toggle").addEventListener("click", toggleDownload);
  element<HTMLButtonElement>("banner-dl-toggle").addEventListener("click", toggleDownload);
  element<HTMLButtonElement>("wiz-preview-avatar").addEventListener("click", () =>
    bridge.previewAvatarWindow(),
  );
  element<HTMLButtonElement>("banner-dl-preview").addEventListener("click", () =>
    bridge.previewAvatarWindow(),
  );
  element<HTMLButtonElement>("wiz-import-avatar").addEventListener("click", () =>
    bridge.importAvatarModel(),
  );
  bridge.onDownloadProgress(renderDownloadProgress);
  void bridge
    .downloadStatus()
    .then(renderDownloadProgress)
    .catch((error: unknown) => {
      element("wiz-dl-stats").textContent = ipcErrorText(error, "Could not read download status.");
    });
  element<HTMLSelectElement>("wiz-language").addEventListener("change", (event) => {
    wizardDirtyFields.add("language");
    void savePatch({
      language: (event.currentTarget as HTMLSelectElement).value as SettingsView["language"],
    });
  });
  element<HTMLInputElement>("wiz-always-listening").addEventListener("change", (event) => {
    wizardDirtyFields.add("alwaysListening");
    void savePatch({ alwaysListening: (event.currentTarget as HTMLInputElement).checked });
  });
  element<HTMLButtonElement>("wiz-voice-preview").addEventListener("click", () => {
    const voice = element<HTMLSelectElement>("wiz-voice").value;
    const note = element("wiz-voice-status");
    note.textContent = `Loading "${voice}" sample…`;
    void bridge
      .previewVoice(voice)
      .then((dataUri) => {
        if (!dataUri) {
          note.textContent = "Preview file unavailable.";
          return;
        }
        if (activePreviewAudio) activePreviewAudio.pause();
        activePreviewAudio = new Audio(dataUri);
        void activePreviewAudio.play().catch(() => {
          note.textContent = "Could not play voice preview.";
        });
        const plan = planHonestVoicePreview(voice, latestView?.designedVoicesReady === true);
        note.textContent = plan.statusText;
        if (plan.patch) {
          void savePatch(plan.patch);
        }
      })
      .catch(() => {
        note.textContent = "Could not play voice preview.";
      });
  });
  element<HTMLButtonElement>("wiz-audit-rerun").addEventListener("click", () =>
    refreshPolicyAuditWizard(),
  );
  element<HTMLButtonElement>("wiz-finish").addEventListener("click", () => {
    const note = element("wiz-finish-note");
    note.textContent = "";
    void savePatch({ onboardingComplete: true }).then((saved) => {
      if (saved) {
        wizardDirtyFields.clear();
        closeWizardDialog();
        return;
      }
      // The reason is stamped on the page behind this window, where it cannot be seen:
      // closing here would look like finishing, and the wizard would be back at next start.
      note.textContent = `Setup is not marked finished: ${stamped() || "the change could not be saved."}`;
    });
  });
}
