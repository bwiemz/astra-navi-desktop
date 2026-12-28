import type { AiReportCategory } from "../../../core/aiReport.ts";
import type { AiReportResult, AiReportSubmission } from "../../../shared/ipc.ts";
import { plainWords } from "../liveMarkdown.ts";

export interface AiReportDeps {
  /** The reply on show. */
  reply: HTMLElement;
  /** "Forget that last message" is under way: nothing of it may be saved now. */
  forgetting(): boolean;
  beforeOpening(): void;
  save(report: AiReportSubmission): Promise<AiReportResult>;
  openLink(url: string): void;
}

/** The dialog that saves a report about a reply on this PC. */
export interface AiReportDialog {
  /** What it held was forgotten: it closes and keeps nothing. */
  reset(): void;
  /** Another reply is on show: a closed dialog lets go of the one before. */
  refreshOnNewReply(): void;
}

/** Wires "Report this reply"; a page without the dialog gets one that does nothing. */
export function wireAiReportDialog(deps: AiReportDeps): AiReportDialog {
  const openBtn = document.getElementById("live-report-output");
  const dialogEl = document.getElementById("ai-report-dialog");
  const categoryEl = document.getElementById("ai-report-category") as HTMLSelectElement | null;
  const detailsEl = document.getElementById("ai-report-details") as HTMLTextAreaElement | null;
  const includeBox = document.getElementById(
    "ai-report-include-excerpt",
  ) as HTMLInputElement | null;
  const saveBtn = document.getElementById("ai-report-save") as HTMLButtonElement | null;
  const githubBtn = document.getElementById("ai-report-github") as HTMLButtonElement | null;
  const closeBtn = document.getElementById("ai-report-close");
  const statusEl = document.getElementById("ai-report-status");
  if (!openBtn || !dialogEl || !categoryEl || !detailsEl || !includeBox || !saveBtn) {
    return { reset: () => undefined, refreshOnNewReply: () => undefined };
  }

  let lastIssueUrl = "";
  let snapshotReply = "";
  let snapshotHeard = "";
  let inFlight = false;
  let lastSavedKey = "";
  let reportGeneration = 0;
  const buildReportKey = (): string =>
    `${categoryEl.value}\0${includeBox.checked ? "1" : "0"}\0${detailsEl.value.trim()}\0${snapshotReply}\0${snapshotHeard}`;
  const markReportDirty = (): void => {
    lastSavedKey = "";
    if (!inFlight && !deps.forgetting()) saveBtn.disabled = false;
  };
  detailsEl.addEventListener("input", markReportDirty);
  categoryEl.addEventListener("change", markReportDirty);
  includeBox.addEventListener("change", markReportDirty);

  const reset = (): void => {
    reportGeneration += 1;
    dialogEl.hidden = true;
    snapshotReply = "";
    snapshotHeard = "";
    lastIssueUrl = "";
    lastSavedKey = "";
    detailsEl.value = "";
    if (statusEl) statusEl.textContent = "";
    if (githubBtn) githubBtn.hidden = true;
    if (!inFlight) saveBtn.disabled = deps.forgetting();
  };
  const refreshOnNewReply = (): void => {
    // Only refresh when the dialog is closed so incoming proactive reminders/events or log-panel
    // idle transitions never close the dialog or wipe a note the user is currently typing. Once
    // closed, also clear any abandoned typed note so it never carries over to the next reply.
    if (!dialogEl.hidden) return;
    snapshotReply = "";
    snapshotHeard = "";
    lastIssueUrl = "";
    lastSavedKey = "";
    detailsEl.value = "";
    if (statusEl) statusEl.textContent = "";
    if (githubBtn) githubBtn.hidden = true;
  };
  openBtn.addEventListener("click", () => {
    deps.beforeOpening();
    if (deps.forgetting()) return;
    dialogEl.hidden = !dialogEl.hidden;
    if (!dialogEl.hidden) {
      // Snapshot the visible reply & prompt when the dialog OPENS so incoming events or
      // new replies arriving while the user types a note never overwrite what they reported.
      snapshotReply = plainWords(deps.reply);
      // His words only: the muted "heard as" note is the window's, not his.
      const heardCopy = document.getElementById("heard")?.cloneNode(true) as
        HTMLElement | undefined;
      heardCopy?.querySelector(".heard-raw")?.remove();
      snapshotHeard = heardCopy?.textContent ?? "";
      lastSavedKey = "";
      if (!inFlight) saveBtn.disabled = false;
      if (statusEl) statusEl.textContent = "";
      if (githubBtn) githubBtn.hidden = true;
      lastIssueUrl = "";
      detailsEl.focus();
    }
  });
  closeBtn?.addEventListener("click", () => {
    dialogEl.hidden = true;
  });
  githubBtn?.addEventListener("click", () => {
    if (lastIssueUrl) deps.openLink(lastIssueUrl);
  });
  saveBtn.addEventListener("click", () => {
    if (inFlight || deps.forgetting()) return;
    const reportKey = buildReportKey();
    if (lastSavedKey && reportKey === lastSavedKey) {
      if (statusEl) statusEl.textContent = "Already saved. Change something to save another one.";
      return;
    }
    const genAtClick = reportGeneration;
    inFlight = true;
    saveBtn.disabled = true;
    if (statusEl) statusEl.textContent = "Saving…";
    void deps
      .save({
        category: categoryEl.value as AiReportCategory,
        note: detailsEl.value.trim(),
        includeExcerpt: includeBox.checked,
        replyExcerpt: snapshotReply,
        userPromptExcerpt: snapshotHeard,
      })
      .then((res) => {
        if (genAtClick !== reportGeneration) return;
        if (res.ok) {
          lastIssueUrl = res.issueUrl;
          lastSavedKey = buildReportKey();
          if (githubBtn) githubBtn.hidden = false;
          if (statusEl) statusEl.textContent = `Saved on this PC: ${res.filePath}`;
          detailsEl.value = "";
          // Update key after clearing textarea so a second immediate Save click cannot write a duplicate.
          lastSavedKey = buildReportKey();
        } else if (statusEl) {
          statusEl.textContent = res.error;
        }
      })
      .catch((error: unknown) => {
        if (genAtClick !== reportGeneration) return;
        if (statusEl) statusEl.textContent = error instanceof Error ? error.message : String(error);
      })
      .finally(() => {
        inFlight = false;
        saveBtn.disabled = deps.forgetting();
      });
  });
  return { reset, refreshOnNewReply };
}
