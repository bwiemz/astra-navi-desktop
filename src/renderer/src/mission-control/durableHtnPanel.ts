import type {
  DurableHtnActionResult,
  DurableHtnSnapshotView,
  DurableHtnWorkbenchBridge,
} from "../../../shared/v83DurableHtnIpc.ts";

/**
 * Mission Control panel for Roadmap v8 Phase `v8.3` Track 1:
 * *Durable HTN Missions & Lookahead* (`src/renderer/src/mission-control/durableHtnPanel.ts`).
 *
 * Strictly zero unsafe DOM HTML sinks (`document.createElement` + `textContent` only).
 * Surfaces:
 * - Ed25519-signed Verifiable Mission Envelopes & CoW write roots
 * - Verifiable `<= 15 min` HTN DAG leaf nodes & fresh-context capabilities
 * - `AWAITING_USER_APPROVAL` irreversibility suspend gates (Approve / Reject)
 * - `side_effect_ledger`, `idempotency_keys`, and loop-breaker audit counts
 * - `< 800 ms` `WebDreamer`/`WMA` lookahead preview & rolling Brier calibration status
 */

export interface DurableHtnPanelActions {
  readonly bridge: DurableHtnWorkbenchBridge;
  readonly setStatus: (text: string) => void;
  readonly refresh: () => Promise<void>;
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

function formatDurationHours(ms: number): string {
  const mins = Math.round(ms / 60_000);
  if (mins >= 60) {
    const hrs = (mins / 60).toFixed(1).replace(/\.0$/, "");
    return `${hrs}h`;
  }
  return `${mins}m`;
}

export function renderDurableHtnPanel(
  container: HTMLElement,
  snapshot: DurableHtnSnapshotView | null | undefined,
  actions?: DurableHtnPanelActions,
): void {
  container.replaceChildren();

  const root = el("section", "card");
  root.id = "durable-htn-root";

  const header = el("div", "card-header");
  const titleWrap = el("div");
  titleWrap.appendChild(el("h2", "card-title", "Durable HTN Missions & WebDreamer Lookahead"));
  titleWrap.appendChild(
    el(
      "p",
      "muted",
      "SQLite-WAL multi-hour HTN DAGs (durable-htn-missions.enc) · Ed25519 Mission Envelopes · < 800 ms advisory WebDreamer/WMA lookahead",
    ),
  );
  header.appendChild(titleWrap);

  const btnRow = el("div", "btn-row");
  const runAction = async (
    btn: HTMLButtonElement,
    fn: () => Promise<DurableHtnActionResult>,
  ): Promise<void> => {
    btn.disabled = true;
    try {
      const res = await fn();
      actions?.setStatus(res.message);
      await actions?.refresh();
    } catch (err) {
      actions?.setStatus(err instanceof Error ? err.message : String(err));
    } finally {
      btn.disabled = false;
    }
  };

  const createBtn = el("button", "btn-primary", "Sign & Start 4h HTN Mission");
  createBtn.id = "dhtn-create-mission-btn";
  createBtn.type = "button";
  if (actions) {
    createBtn.addEventListener("click", () => {
      void runAction(createBtn, () => actions.bridge.createMission({ approvedByUser: true }));
    });
  } else {
    createBtn.disabled = true;
  }

  const lookaheadBtn = el("button", "", "Test <800ms Lookahead");
  lookaheadBtn.id = "dhtn-lookahead-btn";
  lookaheadBtn.type = "button";
  if (actions) {
    lookaheadBtn.addEventListener("click", () => {
      void runAction(lookaheadBtn, () => actions.bridge.runLookaheadPreview());
    });
  } else {
    lookaheadBtn.disabled = true;
  }

  const selfTestBtn = el("button", "", "Run Durable Self-Test");
  selfTestBtn.id = "dhtn-selftest-btn";
  selfTestBtn.type = "button";
  if (actions) {
    selfTestBtn.addEventListener("click", () => {
      void runAction(selfTestBtn, () => actions.bridge.runChaosSelfTest());
    });
  } else {
    selfTestBtn.disabled = true;
  }

  btnRow.append(createBtn, lookaheadBtn, selfTestBtn);
  header.appendChild(btnRow);
  root.appendChild(header);

  if (!snapshot) {
    root.appendChild(el("p", "muted", "Durable HTN controller snapshot not loaded yet."));
    container.appendChild(root);
    return;
  }

  if (snapshot.vaultLocked) {
    const lockNote = el(
      "p",
      "muted",
      "Encrypted vault is locked — durable mission envelopes, DAG checkpoints, and lookahead previews are redacted.",
    );
    lockNote.id = "dhtn-locked-notice";
    root.appendChild(lockNote);
    container.appendChild(root);
    return;
  }

  // Storage & Audit Summary Strip
  const summaryBar = el("div", "list-row-top");
  summaryBar.id = "dhtn-ledger-summary";
  summaryBar.appendChild(
    el(
      "span",
      "muted",
      `Store: ${snapshot.storage.sealedFile} (${snapshot.storage.persisted ? `${snapshot.storage.sealedBytes} B sealed` : "0 cold-boot writes"}) · ` +
        `Missions: ${snapshot.storage.missionCount} · Side-Effect Ledger: ${snapshot.storage.totalSideEffectsLogged} · Idempotency Keys: ${snapshot.storage.totalIdempotencyKeys}`,
    ),
  );

  const cal = snapshot.lookaheadCalibration;
  const brierBadge = el(
    "span",
    `badge ${cal.pruningAutoDisabled ? "failed" : "done"}`,
    cal.pruningAutoDisabled
      ? `WebDreamer Brier ${cal.rollingBrierScore ?? "n/a"} > ${cal.threshold} · PRUNING AUTO-DISABLED`
      : `WebDreamer Brier ${cal.rollingBrierScore !== null ? cal.rollingBrierScore : "calibrating"} (n=${cal.sampleCount}) · Pruning Active`,
  );
  brierBadge.id = "dhtn-brier-badge";
  summaryBar.appendChild(brierBadge);
  root.appendChild(summaryBar);

  if (cal.pruningAutoDisabled && actions) {
    const resetCalBtn = el("button", "", "Reset Brier Calibration");
    resetCalBtn.id = "dhtn-reset-brier-btn";
    resetCalBtn.type = "button";
    resetCalBtn.addEventListener("click", () => {
      void runAction(resetCalBtn, () => actions.bridge.resetLookaheadCalibration());
    });
    root.appendChild(resetCalBtn);
  }

  if (snapshot.lastSelfTestSummary) {
    const st = el("p", "muted", snapshot.lastSelfTestSummary);
    st.id = "dhtn-selftest-summary";
    root.appendChild(st);
  }

  // Last Advisory WebDreamer/WMA Lookahead Preview Card
  if (snapshot.lastLookaheadPreview) {
    const lp = snapshot.lastLookaheadPreview;
    const lpBox = el("div", "step-item");
    lpBox.id = "dhtn-lookahead-card";
    const lpTop = el("div", "list-row-top");
    lpTop.appendChild(
      el(
        "strong",
        "",
        `WebDreamer/WMA Lookahead (${lp.elapsedMs} ms) — ${lp.toolName} -> ${lp.target}`,
      ),
    );
    lpTop.appendChild(
      el(
        "span",
        `badge ${lp.riskLevel === "critical" || lp.riskLevel === "high" ? "failed" : "done"}`,
        `${lp.riskLevel.toUpperCase()} · p=${lp.hazardProbability} · ${lp.recommendation}`,
      ),
    );
    lpBox.appendChild(lpTop);
    lpBox.appendChild(el("div", "muted", lp.predictedStateDelta));
    for (const c of lp.predictedConsequences) {
      lpBox.appendChild(el("div", "muted", `• ${c}`));
    }
    root.appendChild(lpBox);
  }

  // Durable HTN Missions List
  const listWrap = el("div", "step-list");
  listWrap.id = "dhtn-missions-list";
  if (snapshot.missions.length === 0) {
    listWrap.appendChild(
      el(
        "p",
        "muted",
        "No signed multi-hour durable HTN missions yet. Click 'Sign & Start 4h HTN Mission' or 'Run Durable Self-Test' to create an Ed25519-signed envelope.",
      ),
    );
  } else {
    for (const m of snapshot.missions) {
      const mCard = el("div", "step-item");
      mCard.id = `dhtn-mission-${m.missionId}`;

      const top = el("div", "list-row-top");
      top.appendChild(el("strong", "", `${m.title} (${m.missionId})`));
      const stateBadge = el(
        "span",
        `badge ${m.state === "COMPLETED" ? "done" : m.state === "AWAITING_USER_APPROVAL" ? "asking" : m.state.includes("VIOLATION") || m.state.includes("HALTED") ? "failed" : ""}`,
        m.state,
      );
      stateBadge.id = `dhtn-mission-state-${m.missionId}`;
      top.appendChild(stateBadge);
      mCard.appendChild(top);

      mCard.appendChild(
        el(
          "div",
          "muted",
          `Ed25519 Envelope ${m.envelope.signatureVerified ? "VERIFIED" : "INVALID"} (key ${m.envelope.keyId}, sha ${m.envelope.canonicalSha256Prefix}) · ` +
            `Cap: ${formatDurationHours(m.envelope.maxDurationMs)} / ${m.envelope.maxTokens.toLocaleString()} tok / ${m.envelope.maxRetriesPerNode} retries · ` +
            `Ledger: ${m.sideEffectLedgerCount} effects, ${m.idempotencyKeyCount} idemp keys, ${m.loopBreakerTriggerCount} loop-breakers`,
        ),
      );

      if (m.haltReason || m.violationDetail) {
        mCard.appendChild(
          el("div", "muted", `Watchdog: ${m.haltReason ?? ""} ${m.violationDetail ?? ""}`.trim()),
        );
      }

      if (m.state === "AWAITING_USER_APPROVAL" && m.pendingApprovalPreview) {
        const preview = m.pendingApprovalPreview;
        const previewBox = el("div", "step-item");
        previewBox.id = `dhtn-approval-preview-${m.missionId}`;
        previewBox.appendChild(
          el(
            "strong",
            "",
            preview.kind === "command"
              ? "Proposed command before execution"
              : preview.kind === "file_edit"
                ? "Proposed file changes before execution"
                : "Proposed command and file changes before execution",
          ),
        );
        if (preview.targetPaths.length > 0) {
          previewBox.appendChild(
            el("div", "muted", `Targets: ${preview.targetPaths.join(", ")}`),
          );
        }
        if (preview.cwd) {
          previewBox.appendChild(el("div", "muted", `Working directory: ${preview.cwd}`));
        }
        if (preview.exactCommandLine) {
          const cmdPre = el("pre", "muted", preview.exactCommandLine);
          cmdPre.id = `dhtn-approval-cmd-${m.missionId}`;
          previewBox.appendChild(cmdPre);
        }
        if (preview.diffSummary) {
          previewBox.appendChild(el("div", "muted", preview.diffSummary));
        }
        if (preview.unifiedDiff) {
          const diffWrap = el("pre", "muted");
          diffWrap.id = `dhtn-approval-diff-${m.missionId}`;
          for (const line of preview.unifiedDiff.split("\n")) {
            const lineDiv = el(
              "div",
              line.startsWith("+") && !line.startsWith("+++")
                ? "diff-line diff-add"
                : line.startsWith("-") && !line.startsWith("---")
                  ? "diff-line diff-del"
                  : line.startsWith("@@")
                    ? "diff-line diff-hunk"
                    : "diff-line",
              line === "" ? " " : line,
            );
            diffWrap.appendChild(lineDiv);
          }
          previewBox.appendChild(diffWrap);
        }
        if (preview.warning) {
          previewBox.appendChild(el("div", "muted", preview.warning));
        }
        mCard.appendChild(previewBox);
      }

      const mBtns = el("div", "btn-row");
      if (actions && (m.state === "READY" || m.state === "RUNNING")) {
        const stepBtn = el("button", "btn-primary", "Step Next Leaf Node");
        stepBtn.id = `dhtn-step-${m.missionId}`;
        stepBtn.type = "button";
        stepBtn.addEventListener("click", () => {
          void runAction(stepBtn, () => actions.bridge.stepMission(m.missionId));
        });
        mBtns.appendChild(stepBtn);
      }
      if (actions && m.state === "AWAITING_USER_APPROVAL" && m.pendingApprovalNodeId) {
        const gateNodeId = m.pendingApprovalNodeId;
        const approveBtn = el("button", "btn-ok", `Approve Irreversible Gate (${gateNodeId})`);
        approveBtn.id = `dhtn-approve-gate-${m.missionId}`;
        approveBtn.type = "button";
        approveBtn.addEventListener("click", () => {
          void runAction(approveBtn, () =>
            actions.bridge.resolveApproval({
              missionId: m.missionId,
              nodeId: gateNodeId,
              decision: "approve",
            }),
          );
        });
        const rejectBtn = el("button", "btn-danger", "Reject Gate");
        rejectBtn.id = `dhtn-reject-gate-${m.missionId}`;
        rejectBtn.type = "button";
        rejectBtn.addEventListener("click", () => {
          void runAction(rejectBtn, () =>
            actions.bridge.resolveApproval({
              missionId: m.missionId,
              nodeId: gateNodeId,
              decision: "reject",
            }),
          );
        });
        mBtns.append(approveBtn, rejectBtn);
      }
      if (actions) {
        const recBtn = el("button", "", "Reconcile CoW Bounds");
        recBtn.id = `dhtn-reconcile-${m.missionId}`;
        recBtn.type = "button";
        recBtn.addEventListener("click", () => {
          void runAction(recBtn, () => actions.bridge.reconcileMission(m.missionId));
        });
        mBtns.appendChild(recBtn);
      }
      if (mBtns.childElementCount > 0) mCard.appendChild(mBtns);

      for (const n of m.nodes) {
        mCard.appendChild(
          el(
            "div",
            "muted",
            `  ${n.seq + 1}. [${n.state}] ${n.title} (${n.capability}, <=${Math.round(n.estimatedDurationMs / 60_000)}m${n.irreversibleGate ? `, gate:${n.approvalStatus}` : ""})`,
          ),
        );
      }

      listWrap.appendChild(mCard);
    }
  }
  root.appendChild(listWrap);
  container.appendChild(root);
}
