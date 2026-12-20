import type { AiReportCategory } from "../../../core/aiReport.ts";
import type { UnifiedBetaReportPreview } from "../../../core/betaReport.ts";
import type { SettingsBridge } from "../../../shared/settings.ts";
import { ipcErrorText, stamp } from "./dom.ts";

export interface BetaReportDrawerHandle {
  open(): void;
  close(): void;
  buildPreview(): Promise<UnifiedBetaReportPreview | null>;
}

/**
 * Interactive Settings controller for the Unified "Review & Share Beta Report" Drawer (`Phase v6.1`).
 * Displays the exact scrubbed JSON preview (AI Report + Support Bundle + Zero-PII Crashpad +
 * Replay Summary) in a read-only viewer BEFORE enabling Local Save or Pre-Filled GitHub Issue link.
 * Strictly zero background telemetry and pure DOM text-node rendering.
 */
export function mountBetaReportDrawer(
  bridge: Pick<SettingsBridge, "onboardingShipping">,
): BetaReportDrawerHandle | null {
  const section = document.getElementById("beta-report-drawer-section");
  const api = bridge.onboardingShipping;
  if (!section || !api) return null;

  const openBtn = document.getElementById(
    "beta-report-drawer-open-btn",
  ) as HTMLButtonElement | null;
  const drawer = document.getElementById("beta-report-drawer");
  const closeBtn = document.getElementById(
    "beta-report-drawer-close-btn",
  ) as HTMLButtonElement | null;
  const categorySelect = document.getElementById(
    "beta-report-category",
  ) as HTMLSelectElement | null;
  const noteTextarea = document.getElementById("beta-report-note") as HTMLTextAreaElement | null;
  const includeSupport = document.getElementById(
    "beta-report-include-support",
  ) as HTMLInputElement | null;
  const includeCrashpad = document.getElementById(
    "beta-report-include-crashpad",
  ) as HTMLInputElement | null;
  const includeReplay = document.getElementById(
    "beta-report-include-replay",
  ) as HTMLInputElement | null;
  const includeExcerpt = document.getElementById(
    "beta-report-include-excerpt",
  ) as HTMLInputElement | null;
  const previewBtn = document.getElementById("beta-report-preview-btn") as HTMLButtonElement | null;
  const saveBtn = document.getElementById("beta-report-save-btn") as HTMLButtonElement | null;
  const githubBtn = document.getElementById("beta-report-github-btn") as HTMLButtonElement | null;
  const piiBadge = document.getElementById("beta-report-pii-badge");
  const statusEl = document.getElementById("beta-report-drawer-status");
  const jsonPre = document.getElementById("beta-report-json-preview");

  let activePreview: UnifiedBetaReportPreview | null = null;

  const invalidatePreview = (): void => {
    activePreview = null;
    if (saveBtn) saveBtn.disabled = true;
    if (githubBtn) githubBtn.disabled = true;
    if (piiBadge) {
      piiBadge.className = "mcp-badge mcp-badge-off";
      piiBadge.textContent = "Zero telemetry · Preview required";
    }
  };

  const open = (): void => {
    if (drawer) drawer.hidden = false;
  };

  const close = (): void => {
    if (drawer) drawer.hidden = true;
  };

  const buildPreview = async (): Promise<UnifiedBetaReportPreview | null> => {
    if (previewBtn) previewBtn.disabled = true;
    if (statusEl) statusEl.textContent = "Building scrubbed unified Beta Report preview…";
    try {
      const preview = await api.previewBetaReport({
        category: (categorySelect?.value || "other") as AiReportCategory,
        note: noteTextarea?.value ?? "",
        includeSupportBundle: includeSupport?.checked !== false,
        includeCrashpad: includeCrashpad?.checked !== false,
        includeReplay: includeReplay?.checked !== false,
        includeAiExcerpt: includeExcerpt?.checked === true,
      });
      activePreview = preview;
      if (jsonPre) {
        jsonPre.textContent = preview.serializedJson;
        jsonPre.hidden = false;
      }
      const canAct = preview.piiAudit.passed;
      if (saveBtn) saveBtn.disabled = !canAct;
      if (githubBtn) githubBtn.disabled = !canAct;
      if (piiBadge) {
        piiBadge.className = canAct ? "mcp-badge mcp-badge-ok" : "mcp-badge mcp-badge-err";
        piiBadge.textContent = canAct
          ? `PII Audit PASS · ${preview.redactionsApplied} redaction(s)`
          : `PII Audit BLOCKED (${preview.piiAudit.findings.length})`;
      }
      if (statusEl) {
        statusEl.textContent = canAct
          ? `Preview ready (${preview.bytes} B · SHA-256 ${preview.previewDigest.slice(0, 12)}… · 0 secrets/PII detected). Inspect the JSON below before saving or opening GitHub.`
          : `Export blocked by PII audit: ${preview.piiAudit.findings.join("; ")}`;
      }
      return preview;
    } catch (error) {
      invalidatePreview();
      if (statusEl) {
        statusEl.textContent = ipcErrorText(error, "Could not build Beta Report preview.");
      }
      return null;
    } finally {
      if (previewBtn) previewBtn.disabled = false;
    }
  };

  openBtn?.addEventListener("click", () => {
    open();
  });

  closeBtn?.addEventListener("click", () => {
    close();
  });

  for (const el of [
    categorySelect,
    noteTextarea,
    includeSupport,
    includeCrashpad,
    includeReplay,
    includeExcerpt,
  ]) {
    el?.addEventListener("change", invalidatePreview);
  }
  noteTextarea?.addEventListener("input", invalidatePreview);

  previewBtn?.addEventListener("click", () => {
    void buildPreview();
  });

  saveBtn?.addEventListener("click", () => {
    if (!activePreview) return;
    saveBtn.disabled = true;
    void api
      .saveBetaReport(activePreview.previewDigest)
      .then((res) => {
        if (res.ok) {
          if (statusEl) {
            statusEl.textContent = `Saved scrubbed Beta Report (${res.bytes} B) to ${res.path}`;
          }
          stamp("Beta report saved locally");
        } else if (statusEl) {
          statusEl.textContent = `Save refused: ${res.error}`;
        }
      })
      .catch((error: unknown) => {
        if (statusEl) statusEl.textContent = ipcErrorText(error, "Could not save Beta Report.");
      })
      .finally(() => {
        saveBtn.disabled = !activePreview || !activePreview.piiAudit.passed;
      });
  });

  githubBtn?.addEventListener("click", () => {
    if (!activePreview) return;
    githubBtn.disabled = true;
    void api
      .openBetaReportGithubIssue(activePreview.previewDigest)
      .then((res) => {
        if (res.ok) {
          if (statusEl) {
            statusEl.textContent = `Opened pre-filled GitHub Issue link (${res.url.length} chars${res.truncated ? ", truncated to URL ceiling" : ""}).`;
          }
          stamp("Opened GitHub Issue draft");
        } else if (statusEl) {
          statusEl.textContent = `GitHub link refused: ${res.error}`;
        }
      })
      .catch((error: unknown) => {
        if (statusEl) statusEl.textContent = ipcErrorText(error, "Could not open GitHub Issue.");
      })
      .finally(() => {
        githubBtn.disabled = !activePreview || !activePreview.piiAudit.passed;
      });
  });

  return { open, close, buildPreview };
}
