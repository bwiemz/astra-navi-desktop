import type {
  BuildFixProposalView,
  CodeActRunAuditView,
  GitProgramView,
  IsolatedWorkerWorktreeView,
  SubWorkerCowSnapshot,
  SubWorkerCowWorkbenchBridge,
  SubWorkerLedgerView,
} from "../../../shared/v72SubWorkerCowIpc.ts";
import { el } from "./dom.ts";

/**
 * Live Workbench *Sub-Worker & CoW Diff* Panel (`src/renderer/src/workbench/subWorkerCowDiff.ts`).
 *
 * Displays:
 * 1. Confinement & VRAM Guard Header: `CONSTRAINED_VRAM_MAX_LOCAL_DECODE_SLOTS = 1`, Linux
 *    `bwrap --unshare-net` availability, WASI-0.3 `wasmtime` version, and the always-reachable
 *    **`Abort All Workers (<100ms)`** kill switch.
 * 2. Active & Recent Sub-Workers (`research` / `build_fix` / `ui_verify`) with `< 1 ms`
 *    monotonic policy confinement (`child <= parent`), IFC compartment, egress & taint status.
 * 3. `build_fix` CoW Unified Diff + Deterministic Test Receipt review cards with explicit Owner
 *    **Approve & Apply** (digest-bound) and **Discard CoW Worktree** controls.
 * 4. WASI-0.3 `CodeAct` Script Runner & Fuel / Value-Level IFC Audit Log.
 *
 * Strictly pure DOM construction (`document.createElement` / `textContent`), zero unsafe HTML sinks.
 */

export interface SubWorkerCowUiState {
  scriptDraft: string;
}

function badgeClassForWorkerStatus(status: SubWorkerLedgerView["status"]): string {
  switch (status) {
    case "succeeded":
      return "badge ok";
    case "running":
      return "badge warn";
    case "blocked":
    case "aborted":
    case "failed":
    default:
      return "badge critical";
  }
}

function badgeClassForProposalStatus(status: BuildFixProposalView["status"]): string {
  switch (status) {
    case "applied":
      return "badge ok";
    case "pending_review":
      return "badge warn";
    default:
      return "badge critical";
  }
}

function badgeClassForCodeActRun(run: CodeActRunAuditView): string {
  if (run.ok && run.ifcBlockedCount === 0) return "badge ok";
  if (run.status === "blocked" || run.ifcBlockedCount > 0) return "badge warn";
  return "badge critical";
}

interface SubWorkerCowPanelOps {
  subWorkerCow: SubWorkerCowWorkbenchBridge;
  setStatus(msg: string): void;
  refresh(): Promise<void>;
}

const MAX_NAMES_SHOWN = 20;

/** `total` counts what `names` leaves out already. */
function listNames(names: readonly string[], total = names.length): string {
  const shown = names.slice(0, MAX_NAMES_SHOWN).join(", ");
  const more = total - Math.min(names.length, MAX_NAMES_SHOWN);
  return more > 0 ? `${shown} and ${more} more` : shown;
}

function listCommits(commits: readonly string[]): string {
  return listNames(commits.map((commit) => commit.slice(0, 12)));
}

function isolatedWorktreeBadge(wt: IsolatedWorkerWorktreeView): readonly [string, string] {
  if (wt.running) return ["badge running", "STILL RUNNING"];
  if (wt.problem) return ["badge critical", "CAN'T BE READ"];
  return wt.hasChanges ? ["badge warn", "PENDING MERGE"] : ["badge", "NO CHANGES"];
}

/** What the owner should know before merging or discarding, one line each. */
function isolatedWorktreeNotes(wt: IsolatedWorkerWorktreeView): string[] {
  const notes: string[] = [];
  if (wt.running) {
    notes.push("The worker is still running. You can merge its changes once it has finished.");
  }
  if (wt.backgroundRunning) {
    notes.push(
      "The worker's command has ended, but something it started is still running in this copy. A merge brings in what is shown here and keeps the copy, so nothing that is still written is lost. Discarding the copy stops it.",
    );
  }
  if (wt.workerUnknown) {
    notes.push(
      "Astra can't tell whether this worker ended when the app last closed. If it is still at work, a merge misses what it writes later.",
    );
  }
  if (wt.problem) notes.push(`This copy can't be read: ${wt.problem}`);
  if (wt.onOwnBranch === false) {
    notes.push(
      wt.actualBranch
        ? `The worker left its own branch and worked on "${wt.actualBranch}". A merge brings in exactly what is shown here. The branch "${wt.actualBranch}" stays in your repository either way.`
        : "The worker left its own branch and worked without one. A merge brings in exactly what is shown here. If you do nothing, the copy is kept.",
    );
    if (wt.unshownCommits) {
      notes.push(`Commits left on its own branch "${wt.branch}", not shown here: ${wt.unshownCommits}`);
    }
  }
  if (wt.looseCommits && wt.looseCommits.length > 0) {
    notes.push(
      `The worker left commits here that are on no branch, not shown and not merged: ${listCommits(wt.looseCommits)}. A merge keeps the copy because of them. To keep one yourself, run "git branch <name> <commit>" in ${wt.repoRoot}.`,
    );
  }
  if (wt.cutFiles && wt.cutFiles.length > 0) {
    notes.push(
      `Not shown in full: ${listNames(wt.cutFiles)}. ${wt.worktreePath ? `Look at them in ${wt.worktreePath}` : "Look at them in the copy"}.`,
    );
  }
  if (wt.unreadableFiles && wt.unreadableFiles.length > 0) {
    notes.push(
      `A merge can't carry these files, because they can't be read, need a filter program that Astra must not run on a worker's files, or are a git repository of their own (a submodule's commits must be pushed first): ${listNames(wt.unreadableFiles)}`,
    );
  }
  if (wt.laterPrograms && wt.laterPrograms.length > 0) {
    const names = [...new Set(wt.laterPrograms.map(({ name }) => name))];
    notes.push(
      `Your project's git settings name programs that a worker may have put there: ${listNames(names)}. Astra does not start them, but your own git commands in ${wt.repoRoot} do. If you did not set them, remove each with "git config --unset-all <name>" there.`,
    );
  }
  if (wt.ignoredPaths && wt.ignoredPaths.length > 0) {
    const staysAfterMerge = wt.backgroundRunning || (wt.looseCommits?.length ?? 0) > 0;
    notes.push(
      `Ignored by git, so not merged${staysAfterMerge ? "" : ", and deleted with this copy after a merge"}: ${listNames(wt.ignoredPaths, wt.ignoredCount)}`,
    );
  }
  return notes;
}

/** One a line, with nothing in it that can't be seen. */
function listPrograms(programs: readonly GitProgramView[]): string {
  const visible = (text: string): string =>
    text.replace(
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
      (char) => `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`,
    );
  return programs.map(({ name, value }) => visible(`${name} = ${value}`)).join("\n");
}

/** The diff is cut, and that is all that is wrong: the owner may take the files as they are. */
function isOnlyCut(wt: IsolatedWorkerWorktreeView): boolean {
  return (wt.cutFiles?.length ?? 0) > 0 && !wt.unreadableFiles?.length;
}

function isolatedMergeLabel(wt: IsolatedWorkerWorktreeView): string {
  if (wt.running) return "Worker Still Running";
  if (!wt.diffDigest) return "Can't Be Merged";
  if (isOnlyCut(wt)) return "Merge Without Seeing All…";
  if (wt.truncated) return "Truncated Diff (Review Locally)";
  if (!wt.hasChanges) return "Nothing to Merge";
  return wt.onOwnBranch === false ? "Merge What Is Shown (PC-Only)" : "Approve & Merge (PC-Only)";
}

/** The question asked once before changes are merged that the diff does not show in full. */
function isolatedUnseenQuestion(wt: IsolatedWorkerWorktreeView): string {
  return [
    `Not shown in full: ${listNames(wt.cutFiles ?? [])}.`,
    wt.worktreePath ? `You can look at them in ${wt.worktreePath} first.` : "",
    `Merge everything into "${wt.baseBranch}" as it is?`,
  ]
    .filter(Boolean)
    .join(" ");
}

/** The question asked once before a copy is deleted: it names what would be lost. */
function isolatedDiscardQuestion(wt: IsolatedWorkerWorktreeView): string {
  const parts = ["Discard this copy for good?"];
  if (wt.running) parts.push("Its worker is still running and will be stopped.");
  if (wt.backgroundRunning) {
    parts.push("Something its worker started is still running and will be stopped.");
  }
  if (wt.workerUnknown) parts.push("Its worker may still be at work.");
  if (wt.problem) {
    parts.push("It can't be read, so what you would lose is not known.");
  } else if (wt.changedFiles.length > 0) {
    parts.push(`You will lose the changes to: ${listNames(wt.changedFiles)}.`);
  } else if (wt.hasChanges) {
    parts.push("You will lose its commits. They change no files.");
  } else {
    parts.push("It holds no changes to your project.");
  }
  if (wt.unshownCommits) {
    parts.push(`Commits on "${wt.branch}" that are not shown here go too: ${wt.unshownCommits}.`);
  }
  if (wt.looseCommits && wt.looseCommits.length > 0) {
    parts.push(`Commits that are on no branch go too: ${listCommits(wt.looseCommits)}.`);
  }
  if (wt.ignoredPaths && wt.ignoredPaths.length > 0) {
    parts.push(`Files git ignores go too: ${listNames(wt.ignoredPaths, wt.ignoredCount)}.`);
  }
  if (wt.onOwnBranch === false && wt.actualBranch) {
    parts.push(`What was committed on "${wt.actualBranch}" stays on that branch.`);
  }
  return parts.join(" ");
}

function renderIsolatedWorktree(
  wt: IsolatedWorkerWorktreeView,
  snapshot: SubWorkerCowSnapshot,
  ops: SubWorkerCowPanelOps,
): HTMLElement {
  const row = el("div", "list-row stack");
  row.dataset["isolatedMissionId"] = wt.missionId;
  const head = el("div", "row-between");
  head.append(
    el("strong", undefined, `${wt.missionId} (${wt.branch} -> ${wt.baseBranch})`),
    el("span", ...isolatedWorktreeBadge(wt)),
  );
  row.append(head);

  const meta = el("div", "btn-row");
  meta.append(
    el("span", "badge mono", `Digest: ${wt.diffDigest ? `${wt.diffDigest.slice(0, 16)}…` : "none"}`),
    el("span", "badge", `Files: ${listNames(wt.changedFiles) || "none"}`),
  );
  row.append(meta);
  for (const note of isolatedWorktreeNotes(wt)) row.append(el("div", "muted", note));

  const diffPre = el("pre", "code-box");
  diffPre.textContent = wt.unifiedDiff || wt.stat || "(no changes recorded)";
  row.append(diffPre);

  const run = async (
    button: HTMLButtonElement,
    action: () => Promise<{ readonly message: string }>,
  ): Promise<void> => {
    button.disabled = true;
    try {
      const res = await action();
      ops.setStatus(res.message);
      await ops.refresh();
    } catch (error) {
      ops.setStatus(error instanceof Error ? error.message : String(error));
    }
  };

  const actions = el("div", "btn-row");
  const mergeBtn = el("button", "btn-primary", isolatedMergeLabel(wt));
  mergeBtn.type = "button";
  mergeBtn.dataset["isolatedMerge"] = wt.missionId;
  mergeBtn.disabled =
    snapshot.vaultLocked ||
    snapshot.handsOff ||
    wt.running === true ||
    !wt.diffDigest ||
    (wt.truncated && !isOnlyCut(wt)) ||
    !wt.hasChanges;
  const merge = (button: HTMLButtonElement): void => {
    void run(button, () =>
      ops.subWorkerCow.mergeIsolatedWorktree({
        missionId: wt.missionId,
        expectedDiffDigest: wt.diffDigest,
        ownerConfirmed: true,
        ...(wt.onOwnBranch === false ? { mergeInspectedCommit: true } : {}),
        ...(isOnlyCut(wt) ? { mergeNotShownInFull: true } : {}),
      }),
    );
  };

  const cleanupBtn = el("button", "btn-danger", "Discard Worktree");
  cleanupBtn.type = "button";
  cleanupBtn.dataset["isolatedCleanup"] = wt.missionId;
  cleanupBtn.disabled = snapshot.vaultLocked || snapshot.handsOff;
  actions.append(mergeBtn, cleanupBtn);

  const programs = wt.laterPrograms ?? [];
  if (programs.length > 0) {
    const programsBtn = el("button", undefined, "These Programs Are Mine…");
    programsBtn.type = "button";
    programsBtn.dataset["isolatedPrograms"] = wt.missionId;
    programsBtn.disabled = snapshot.vaultLocked || snapshot.handsOff;
    programsBtn.addEventListener("click", () => {
      const question = `Did you set all of these yourself? Your project's git settings in ${wt.repoRoot} name these programs, and a worker may have put them there. If you say yes, Astra lets them run on this project's files.`;
      const list = listPrograms(programs);
      ask(programsBtn, "Programs", { question, list, yes: "They Are Mine", no: "Go Back" }, (button) => {
        void run(button, () =>
          ops.subWorkerCow.acceptProjectPrograms({
            missionId: wt.missionId,
            programs,
            ownerConfirmed: true,
          }),
        );
      });
    });
    actions.append(programsBtn);
  }

  /** Asks in place of the buttons, so there is one thing to answer at a time. */
  const ask = (
    opener: HTMLButtonElement,
    what: "Merge" | "Cleanup" | "Programs",
    text: {
      readonly question: string;
      readonly list?: string;
      readonly yes: string;
      readonly no: string;
    },
    act: (button: HTMLButtonElement) => void,
  ): void => {
    const box = el("div", "stack");
    box.setAttribute("role", "group");
    box.setAttribute("aria-label", text.question);
    const yesBtn = el("button", what === "Merge" ? "btn-primary" : "btn-danger", text.yes);
    yesBtn.type = "button";
    yesBtn.dataset[`isolated${what}Confirm`] = wt.missionId;
    const noBtn = el("button", undefined, text.no);
    noBtn.type = "button";
    noBtn.dataset[`isolated${what}Keep`] = wt.missionId;
    const answers = el("div", "btn-row");
    answers.append(yesBtn, noBtn);
    box.append(el("div", undefined, text.question));
    if (text.list !== undefined) box.append(el("pre", "code-box", text.list));
    box.append(answers);
    yesBtn.addEventListener("click", () => act(yesBtn));
    noBtn.addEventListener("click", () => {
      box.replaceWith(actions);
      opener.focus();
    });
    actions.replaceWith(box);
    noBtn.focus();
  };

  mergeBtn.addEventListener("click", () => {
    if (!isOnlyCut(wt)) {
      merge(mergeBtn);
      return;
    }
    const question = isolatedUnseenQuestion(wt);
    ask(mergeBtn, "Merge", { question, yes: "Merge It As It Is", no: "Go Back" }, merge);
  });
  cleanupBtn.addEventListener("click", () => {
    const question = isolatedDiscardQuestion(wt);
    ask(cleanupBtn, "Cleanup", { question, yes: "Discard for Good", no: "Keep It" }, (button) => {
      void run(button, () => ops.subWorkerCow.cleanupIsolatedWorktree(wt.missionId));
    });
  });

  row.append(actions);
  return row;
}

export function renderWorkbenchSubWorkerCowDiffPanel(
  container: HTMLElement,
  snapshot: SubWorkerCowSnapshot,
  uiState: SubWorkerCowUiState,
  ops: SubWorkerCowPanelOps,
): void {
  const wrap = el("div", "stack");
  wrap.id = "subworker-cow-root";

  // 1. Confinement Banner & Fail-Safe `< 100 ms` Abort All Kill Switch
  const headerCard = el("div", "card stack");
  const topRow = el("div", "row-between");
  topRow.append(
    el("strong", undefined, "Monotonically Confined Sub-Workers & WASI-0.3 CodeAct"),
    el("span", "badge ok", "Progent child <= parent (<1ms) · Value-Level IFC"),
  );
  headerCard.append(
    topRow,
    el(
      "p",
      "muted",
      "Isolates research (web_research Zod barrier), build_fix (CoW git worktree + bwrap --unshare-net; zero direct host writes), and ui_verify (loopback/PID-pinned; allowNetworkEgress: false) workers alongside fuel-and-memory-metered WASI-0.3 CodeAct scripts.",
    ),
  );

  const badgeRow = el("div", "btn-row");
  const vramBadge = el(
    "span",
    "badge mono",
    `VRAM ${snapshot.vramTier} · Local Decode Slots: ${snapshot.maxLocalDecodeSlots} (${snapshot.decodeSerialized ? "serialized" : "dual"})`,
  );
  vramBadge.id = "subworker-vram-decode-badge";
  badgeRow.append(
    vramBadge,
    el("span", "badge", `Active Workers: ${snapshot.activeWorkers}`),
    el("span", "badge", `Active Child PIDs: ${snapshot.activeChildProcesses}`),
    el("span", "badge", `Pending CoW Diffs: ${snapshot.pendingCowProposals}`),
    el(
      "span",
      snapshot.linuxBwrapAvailable ? "badge ok" : "badge warn",
      snapshot.linuxBwrapAvailable ? "Linux bwrap --unshare-net: Ready" : "Build-Fix Sandbox: Unavailable",
    ),
    el(
      "span",
      snapshot.wasi03Available ? "badge ok" : "badge warn",
      snapshot.wasi03Available
        ? `WASI-0.3 wasmtime ${snapshot.wasmtimeVersion ?? ""}`
        : "WASI-0.3: Unavailable",
    ),
  );
  if (snapshot.handsOff) {
    badgeRow.append(el("span", "badge critical", "Hands-Off Active (Mutating Blocked)"));
  }
  if (snapshot.vaultLocked) {
    badgeRow.append(el("span", "badge warn", "Vault Locked (Read-Only + Abort All Active)"));
  }
  headerCard.append(badgeRow);

  const emergencyRow = el("div", "toolbar");
  const abortBtn = el("button", "btn-danger", "Abort All Workers (<100ms)");
  abortBtn.id = "subworker-abort-all-btn";
  abortBtn.type = "button";
  // Emergency kill-switch stays ALWAYS enabled even when vault is locked or handsOff is active!
  abortBtn.addEventListener("click", async () => {
    abortBtn.disabled = true;
    try {
      const res = await ops.subWorkerCow.abortAll("Workbench Abort All Workers (<100ms)");
      ops.setStatus(res.message);
      await ops.refresh();
    } catch (error) {
      ops.setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      abortBtn.disabled = false;
    }
  });
  const abortTelemetry = el(
    "span",
    "badge mono",
    snapshot.lastAbort
      ? `Last Abort: ${snapshot.lastAbort.elapsedMs} ms (${snapshot.lastAbort.abortedActiveCount} active, ${snapshot.lastAbort.killedProcessCount} PIDs)`
      : "Kill-Switch Ready (<100 ms, 0 orphans)",
  );
  abortTelemetry.id = "subworker-abort-telemetry";
  emergencyRow.append(abortBtn, abortTelemetry);
  headerCard.append(emergencyRow);
  wrap.append(headerCard);

  // 2. Active & Recent Confined Sub-Workers (`research` / `build_fix` / `ui_verify`)
  const workersCard = el("div", "card stack");
  workersCard.append(
    el("h2", undefined, "Confined Sub-Workers (research / build_fix / ui_verify)"),
    el(
      "p",
      "muted",
      "Every worker passes 11-dimension monotonic policy confinement (tools, paths, hosts, egress, fuel, timeout, memory, IFC compartments) in < 1 ms before launch.",
    ),
  );
  const workersList = el("div", "stack");
  workersList.id = "subworker-active-list";

  if (snapshot.workers.length === 0) {
    workersList.append(
      el("div", "muted", "No confined sub-workers dispatched yet in this session."),
    );
  } else {
    for (const w of snapshot.workers) {
      const row = el("div", "list-row stack");
      row.dataset["subworkerId"] = w.workerId;
      row.dataset["subworkerRole"] = w.role;
      const head = el("div", "row-between");
      head.append(
        el("strong", undefined, `[${w.role}] ${w.title} (${w.workerId})`),
        el("span", badgeClassForWorkerStatus(w.status), w.status.toUpperCase()),
      );
      row.append(head);

      const meta = el("div", "btn-row");
      meta.append(
        el(
          "span",
          w.monotonicConfined ? "badge ok" : "badge critical",
          w.monotonicConfined
            ? `Confined <= parent (${w.confinementCheckMs} ms)`
            : "Confinement VIOLATION",
        ),
        el("span", "badge mono", `Compartment: ${w.compartment}`),
        el("span", "badge", `Egress: ${w.allowNetworkEgress ? "scoped" : "none"}`),
        el("span", w.tainted ? "badge warn" : "badge ok", w.tainted ? "Tainted" : "Clean"),
      );
      if (w.stagingOrigin) {
        meta.append(el("span", "badge mono", `Origin: ${w.stagingOrigin}`));
      }
      row.append(meta, el("div", "muted", w.summary));
      workersList.append(row);
    }
  }
  workersCard.append(workersList);
  wrap.append(workersCard);

  // 3. `build_fix` CoW Diff & Deterministic Test Receipt Review
  const cowCard = el("div", "card stack");
  cowCard.append(
    el("h2", undefined, "CoW build_fix Diff & Deterministic Test Receipts"),
    el(
      "p",
      "muted",
      "Host workspace is NEVER mutated directly. Inspect each unified diff and sandboxed test receipt, then explicitly Approve & Apply (digest-bound) or Discard CoW Worktree.",
    ),
  );
  const proposalsList = el("div", "stack");
  proposalsList.id = "subworker-cow-proposals-list";

  if (snapshot.cowProposals.length === 0) {
    proposalsList.append(
      el("div", "muted", "No CoW build_fix proposals staged. Host workspace untouched."),
    );
  } else {
    for (const p of snapshot.cowProposals) {
      const row = el("div", "list-row stack");
      row.dataset["cowProposalId"] = p.proposalId;
      const head = el("div", "row-between");
      head.append(
        el("strong", undefined, `${p.title} (${p.proposalId})`),
        el("span", badgeClassForProposalStatus(p.status), p.status),
      );
      row.append(head);

      const meta = el("div", "btn-row");
      meta.append(
        el("span", "badge mono", `Digest: ${p.diffDigest.slice(0, 16)}…`),
        el("span", "badge mono", `Sandbox: ${p.sandboxBackend}`),
        el(
          "span",
          p.testReceipt.passed ? "badge ok" : "badge critical",
          `Test: ${p.testReceipt.passed ? "PASS" : "FAIL"} (exit ${String(p.testReceipt.exitCode)}, ${p.testReceipt.durationMs} ms)`,
        ),
        el("span", "badge", `Files: ${p.changedFiles.join(", ") || "none"}`),
      );
      row.append(meta);

      const receiptLine = el(
        "div",
        "mono muted",
        `Receipt cmd: ${p.testReceipt.command} ${p.testReceipt.args.join(" ")} · stdoutSha256=${p.testReceipt.stdoutSha256.slice(0, 16)}…`,
      );
      row.append(receiptLine);

      if (p.securityViolations && p.securityViolations.length > 0) {
        row.append(
          el("div", "badge critical", `Security Violations: ${p.securityViolations.join(" | ")}`),
        );
      }

      const diffPre = el("pre", "code-box");
      diffPre.textContent = p.unifiedDiff || "(empty diff)";
      row.append(diffPre);

      if (p.status === "pending_review") {
        const actions = el("div", "btn-row");
        const approveBtn = el("button", "btn-primary", p.truncated ? "Truncated Diff (Blocked)" : "Approve & Apply");
        approveBtn.type = "button";
        approveBtn.dataset["cowApprove"] = p.proposalId;
        approveBtn.disabled = snapshot.vaultLocked || snapshot.handsOff || p.truncated;
        approveBtn.addEventListener("click", async () => {
          approveBtn.disabled = true;
          try {
            const res = await ops.subWorkerCow.approveApply({
              proposalId: p.proposalId,
              expectedDiffDigest: p.diffDigest,
              ownerConfirmed: true,
            });
            ops.setStatus(res.message);
            await ops.refresh();
          } catch (error) {
            ops.setStatus(error instanceof Error ? error.message : String(error));
          }
        });

        const discardBtn = el("button", "btn-danger", "Discard CoW Worktree");
        discardBtn.type = "button";
        discardBtn.dataset["cowDiscard"] = p.proposalId;
        discardBtn.disabled = snapshot.vaultLocked || snapshot.handsOff;
        discardBtn.addEventListener("click", async () => {
          discardBtn.disabled = true;
          try {
            const res = await ops.subWorkerCow.discardWorktree(p.proposalId);
            ops.setStatus(res.message);
            await ops.refresh();
          } catch (error) {
            ops.setStatus(error instanceof Error ? error.message : String(error));
          }
        });

        actions.append(approveBtn, discardBtn);
        row.append(actions);
      }
      proposalsList.append(row);
    }
  }
  cowCard.append(proposalsList);
  wrap.append(cowCard);

  // 3b. Pending & Crash-Recovered Isolated Worker Git Worktrees (PC-only merge)
  const isolatedCard = el("div", "card stack");
  isolatedCard.append(
    el("h2", undefined, "Isolated Worker Git Worktrees (PC-Only Merge)"),
    el(
      "p",
      "muted",
      "Each worker changes its own copy of your project. The copy stays here, also after a crash or Hands off, until you merge it or discard it. Merging works only on this PC.",
    ),
  );
  const isolatedList = el("div", "stack");
  isolatedList.id = "subworker-isolated-worktrees-list";
  const isolatedWorktrees = snapshot.isolatedWorktrees ?? [];
  if (isolatedWorktrees.length === 0) {
    isolatedList.append(
      el("div", "muted", "No pending isolated worker git worktrees."),
    );
  } else {
    for (const wt of isolatedWorktrees) {
      isolatedList.append(renderIsolatedWorktree(wt, snapshot, ops));
    }
  }
  isolatedCard.append(isolatedList);
  wrap.append(isolatedCard);

  // 4. Sandboxed WASI-0.3 `CodeAct` Script Runner & Fuel / Value-Level IFC Audit Log
  const codeActCard = el("div", "card stack");
  codeActCard.append(
    el("h2", undefined, "WASI-0.3 CodeAct Fuel & Value-Level IFC Audit Log"),
    el(
      "p",
      "muted",
      "Executes deterministic, zero-network WASI-0.3 scripts with host-brokered typed stubs (vfs.read, vfs.search, mcp.call, a11y.query, http.loopbackProbe). Any tainted flow into write_vfs, network, or shell_command blocks fail-closed with 0 host side-effects.",
    ),
  );

  const scriptInput = document.createElement("textarea");
  scriptInput.id = "subworker-codeact-script-input";
  scriptInput.rows = 3;
  scriptInput.value =
    uiState.scriptDraft ||
    'let hits = await vfs.search({ query: "Astra" }); return { matchCount: len(hits.matches) };';
  scriptInput.setAttribute("aria-label", "WASI-0.3 CodeAct script");
  scriptInput.addEventListener("input", () => {
    uiState.scriptDraft = scriptInput.value;
  });

  const runRow = el("div", "toolbar");
  const runCodeActBtn = el("button", "btn-primary", "Run WASI-0.3 CodeAct Script");
  runCodeActBtn.id = "subworker-codeact-run-btn";
  runCodeActBtn.type = "button";
  runCodeActBtn.disabled = snapshot.vaultLocked || snapshot.handsOff;
  runCodeActBtn.addEventListener("click", async () => {
    const script = scriptInput.value.trim();
    if (!script) {
      ops.setStatus("Enter a WASI-0.3 CodeAct script first.");
      return;
    }
    uiState.scriptDraft = script;
    runCodeActBtn.disabled = true;
    try {
      const res = await ops.subWorkerCow.runCodeAct({ script });
      ops.setStatus(res.message);
      await ops.refresh();
    } catch (error) {
      ops.setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      runCodeActBtn.disabled = snapshot.vaultLocked || snapshot.handsOff;
    }
  });
  runRow.append(runCodeActBtn);
  codeActCard.append(scriptInput, runRow);

  const auditList = el("div", "stack");
  auditList.id = "subworker-codeact-audit-list";
  if (snapshot.codeActRuns.length === 0) {
    auditList.append(
      el("div", "muted", "No WASI-0.3 CodeAct executions recorded yet."),
    );
  } else {
    for (const run of snapshot.codeActRuns) {
      const row = el("div", "list-row stack");
      row.dataset["codeactRunId"] = run.runId;
      const head = el("div", "row-between");
      head.append(
        el("strong", undefined, `CodeAct ${run.runId} (${run.status})`),
        el("span", badgeClassForCodeActRun(run), `${run.reasonCode} · ${run.elapsedMs} ms`),
      );
      row.append(head);

      const meta = el("div", "btn-row");
      meta.append(
        el("span", "badge mono", `Fuel Cap: ${run.fuelBudget}`),
        el("span", "badge mono", `Mem Cap: ${Math.round(run.memoryBytesCap / (1024 * 1024))} MiB`),
        el("span", "badge", `Ops: ${run.opsExecuted}`),
        el("span", "badge", `Stubs: ${run.hostcallsMade}`),
        el(
          "span",
          run.ifcBlockedCount > 0 ? "badge warn" : "badge ok",
          `IFC Blocks: ${run.ifcBlockedCount}`,
        ),
        el("span", "badge mono", `Label: ${run.resultIntegrity}/${run.resultConfidentiality}`),
      );
      row.append(meta);

      if (run.error) {
        row.append(el("div", "muted", `Detail: ${run.error}`));
      } else {
        row.append(el("div", "mono muted", `Result: ${run.resultPreview}`));
      }

      for (const entry of run.auditLog.slice(0, 8)) {
        row.append(
          el(
            "div",
            "mono muted",
            `  #${entry.callId} [${entry.decision.toUpperCase()}] ${entry.stub} (${entry.sinkClass}) label=${entry.integrity}/${entry.confidentiality} sideEffect=${String(entry.sideEffectExecuted)} — ${entry.reason}`,
          ),
        );
      }
      auditList.append(row);
    }
  }
  codeActCard.append(auditList);
  wrap.append(codeActCard);

  container.replaceChildren(wrap);
}
