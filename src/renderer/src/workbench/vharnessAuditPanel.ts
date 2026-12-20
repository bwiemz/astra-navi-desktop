import type {
  VHarnessActionResult,
  VHarnessSnapshotView,
  VHarnessWorkbenchBridge,
} from "../../../shared/v90VharnessIpc.ts";
import { el } from "./dom.ts";

/**
 * Pure-DOM Workbench *Kernel & Proof Ticket Audit* panel (`src/renderer/src/workbench/vharnessAuditPanel.ts`).
 *
 * Built strictly with `document.createElement` + `textContent` (zero unsafe DOM HTML sinks).
 * Displays live status of the compiled Verus-verified Rust `astra-vharness-kernel` binary,
 * formal proof attestation & pinned Lean 4 `TAP` spec SHA-256, causal epoch/cancel-barrier
 * telemetry, recent issued/rejected `TAP` proof tickets, and recent cancel-race rejections.
 */

export interface VHarnessAuditPanelDeps {
  readonly vharness: VHarnessWorkbenchBridge;
  setStatus(msg: string): void;
  refresh(): Promise<void>;
}

function badge(text: string, ok: boolean | null, id?: string): HTMLSpanElement {
  const cls =
    ok === true
      ? "wb-badge wb-badge-ok"
      : ok === false
        ? "wb-badge wb-badge-warn"
        : "wb-badge";
  const b = el("span", cls, text);
  if (id) b.id = id;
  return b;
}

function button(id: string, text: string, cls = "btn-secondary"): HTMLButtonElement {
  const b = el("button", cls, text);
  b.id = id;
  b.type = "button";
  return b;
}

function formatTime(ms: number): string {
  try {
    return new Date(ms).toLocaleTimeString();
  } catch {
    return String(ms);
  }
}

export function renderWorkbenchVHarnessAuditPanel(
  container: HTMLElement,
  snapshot: VHarnessSnapshotView,
  deps: VHarnessAuditPanelDeps,
): void {
  container.replaceChildren();
  const root = el("div", "wb-stack");
  root.id = "vharness-audit-root";

  const act = (fn: () => Promise<VHarnessActionResult>) => async () => {
    try {
      const res = await fn();
      deps.setStatus(res.message);
      renderWorkbenchVHarnessAuditPanel(container, res.snapshot, deps);
    } catch (error) {
      deps.setStatus(error instanceof Error ? error.message : String(error));
      await deps.refresh();
    }
  };

  if (snapshot.vaultLocked) {
    const lockedBanner = el(
      "div",
      "wb-card",
      "Encrypted vault is locked. vHarness kernel audit details, proof tickets, and cancel-barrier telemetry are redacted fail-closed until unlocked.",
    );
    lockedBanner.id = "vh-locked-banner";
    root.append(lockedBanner);
  }

  // 1. Microkernel & Formal Verification Attestation Card
  const headerCard = el("div", "wb-card");
  headerCard.id = "vh-kernel-card";
  headerCard.append(el("h2", undefined, "Verus Microkernel & Lean 4 TAP Proof Attestation"));

  const badgeRow = el("div", "wb-row");
  const kernelLabel = snapshot.kernel.running
    ? `Kernel online (v${snapshot.kernel.version ?? "0.1.0"}${snapshot.kernel.pid ? `, pid ${snapshot.kernel.pid}` : ""})`
    : snapshot.kernel.binaryFound
      ? `Kernel ready (lazy standby: ${snapshot.kernel.binaryName ?? "astra-vharness-kernel"})`
      : "Kernel binary missing";
  badgeRow.append(
    badge(kernelLabel, snapshot.kernel.running ? true : snapshot.kernel.binaryFound ? null : false, "vh-kernel-status-badge"),
  );
  badgeRow.append(
    badge(
      snapshot.kernel.signingKeyArmed ? "HMAC-SHA256 key armed (stdin)" : "HMAC key lazy",
      snapshot.kernel.signingKeyArmed ? true : null,
      "vh-signing-key-badge",
    ),
  );
  const verusText = snapshot.formal.verusVersion
    ? `Verus ${snapshot.formal.verusVersion}: ${snapshot.formal.verusVerifiedItems} verified, ${snapshot.formal.verusErrors} errors${snapshot.formal.zeroAdmitAssume ? " (0 admit/assume)" : ""}`
    : "Verus attestation pending";
  badgeRow.append(
    badge(
      verusText,
      snapshot.formal.verusVerifiedItems > 0 && snapshot.formal.verusErrors === 0 && snapshot.formal.zeroAdmitAssume,
      "vh-verus-badge",
    ),
  );
  badgeRow.append(
    badge(
      `Kani FFI bounds: ${snapshot.formal.kaniHarnessCount} #[kani::proof] harnesses`,
      snapshot.formal.kaniHarnessCount >= 5 ? true : null,
      "vh-kani-badge",
    ),
  );
  headerCard.append(badgeRow);

  const specRow = el("div", "wb-row");
  specRow.append(
    badge(
      `Lean 4 TAP Spec (${snapshot.formal.leanSpecRelPath}): ${snapshot.formal.pinnedSpecSha256.slice(0, 16)}… (${snapshot.formal.onDiskSpecMatched ? "SHA-256 verified" : "MISMATCH"})`,
      snapshot.formal.onDiskSpecMatched,
      "vh-spec-badge",
    ),
  );
  if (snapshot.formal.attestationCommitmentPrefix) {
    specRow.append(
      badge(
        `Proof commitment: ${snapshot.formal.attestationCommitmentPrefix}…`,
        true,
        "vh-attestation-hash-badge",
      ),
    );
  }
  const storageText = snapshot.storage.persisted
    ? `${snapshot.storage.sealedFile} (${snapshot.storage.sealedBytes} B sealed)`
    : `${snapshot.storage.sealedFile} (0 cold-boot writes)`;
  specRow.append(badge(storageText, true, "vh-storage-badge"));
  headerCard.append(specRow);

  const controls = el("div", "wb-row");
  const probeBtn = button("vh-probe-btn", "Probe Rust Kernel", "btn-primary");
  const selfTestBtn = button("vh-selftest-btn", "Run Live TAP & Cancel-Barrier Self-Test");
  const cancelBtn = button("vh-cancel-btn", "Latch Cancel Barrier");
  if (snapshot.vaultLocked) {
    probeBtn.disabled = true;
    selfTestBtn.disabled = true;
    cancelBtn.disabled = true;
  }
  probeBtn.addEventListener("click", () => {
    void act(() => deps.vharness.probeKernel())();
  });
  selfTestBtn.addEventListener("click", () => {
    void act(() => deps.vharness.runSelfTest())();
  });
  cancelBtn.addEventListener("click", () => {
    void act(() => deps.vharness.cancelActiveTurn("workbench_manual_barrier"))();
  });
  controls.append(probeBtn, selfTestBtn, cancelBtn);
  headerCard.append(controls);

  const summaryLine = el(
    "p",
    "wb-muted",
    snapshot.lastSelfTestSummary ??
      (snapshot.kernel.lastError
        ? `Kernel error: ${snapshot.kernel.lastError}`
        : "Every live Tier-3 irreversible tool & Durable HTN effect requires a fresh single-use TAP proof ticket verified inside astra-vharness-kernel."),
  );
  summaryLine.id = "vh-selftest-line";
  headerCard.append(summaryLine);
  root.append(headerCard);

  // 2. Causal State & Verification Latency Card
  const metricsCard = el("div", "wb-card");
  metricsCard.id = "vh-metrics-card";
  metricsCard.append(el("h3", undefined, "Causal Epoch Ordering & Verification Latency"));

  const counterLine = el(
    "p",
    undefined,
    `Epoch: ${snapshot.kernel.epoch} · Active Turn: ${snapshot.kernel.activeTurnId} · Cancelled Epoch: ${snapshot.kernel.cancelledEpoch} · Nonces Consumed: ${snapshot.kernel.noncesConsumed} · Tickets OK: ${snapshot.kernel.ticketVerificationsOk} · Tickets Rejected: ${snapshot.kernel.ticketRejections} · Cancel Rejections: ${snapshot.kernel.cancelRejections} · Stale/Reordered Callbacks Rejected: ${snapshot.kernel.staleCallbackRejections}`,
  );
  counterLine.id = "vh-counters-line";
  metricsCard.append(counterLine);

  const latText = snapshot.latency.hasSamples
    ? `Measured (${snapshot.latency.sampleCount} checks): Rust kernel p50=${snapshot.latency.p50KernelMs ?? 0} ms, p95=${snapshot.latency.p95KernelMs ?? 0} ms (<1.5 ms target) · End-to-end TAP gate p50=${snapshot.latency.p50TotalCheckMs ?? 0} ms, p95=${snapshot.latency.p95TotalCheckMs ?? 0} ms (<5 ms target)`
    : "Latency telemetry: no samples yet (kernel starts lazily on first tool turn or probe).";
  const latencyLine = el("p", "wb-muted", latText);
  latencyLine.id = "vh-latency-line";
  metricsCard.append(latencyLine);
  root.append(metricsCard);

  // 3. Recent TAP Proof Tickets Audit Log
  const ticketsCard = el("div", "wb-card");
  ticketsCard.append(
    el("h3", undefined, `Recent TAP Proof Tickets (${snapshot.recentTickets.length})`),
  );
  const ticketsList = el("ul", "wb-list");
  ticketsList.id = "vh-tickets-list";
  if (snapshot.recentTickets.length === 0) {
    ticketsList.append(
      el("li", "wb-muted", "No TAP proof tickets recorded yet. Run a Tier-3 action or the live self-test."),
    );
  } else {
    for (const item of snapshot.recentTickets) {
      const li = el("li", "wb-list-item");
      const top = el("div", "wb-row");
      top.append(
        badge(item.allowed ? "ALLOWED" : "REJECTED", item.allowed),
        el("strong", undefined, `${item.toolName} (Tier ${item.tier})`),
        el("span", "wb-muted", `[${item.code}] · ${item.source} · epoch ${item.epoch}/turn ${item.turnId}`),
      );
      const detail = el(
        "div",
        "wb-muted",
        `Target: ${item.targetPath || "(none)"} · C-Trace: consent=${item.ctrace.consent}, purpose=${item.ctrace.purpose}, erasure=${item.ctrace.erasure}${item.ctrace.tainted ? ", TAINTED" : ""} · Spec SHA-256: ${item.specHashMatched ? "match" : "MISMATCH"} · ${item.kernelLatencyMs !== null ? `${item.kernelLatencyMs} ms kernel / ` : ""}${item.totalCheckMs} ms total · ${formatTime(item.timestampMs)}`,
      );
      const reason = el("div", undefined, item.reason);
      li.append(top, detail, reason);
      ticketsList.append(li);
    }
  }
  ticketsCard.append(ticketsList);
  root.append(ticketsCard);

  // 4. Recent Cancel-Race Rejections
  const cancelCard = el("div", "wb-card");
  cancelCard.append(
    el(
      "h3",
      undefined,
      `Cancel-Barrier & Stale Callback Rejections (${snapshot.recentCancelRejections.length})`,
    ),
  );
  const cancelList = el("ul", "wb-list");
  cancelList.id = "vh-cancel-rejections-list";
  if (snapshot.recentCancelRejections.length === 0) {
    cancelList.append(
      el("li", "wb-muted", "No post-cancellation or stale/reordered callback rejections logged yet."),
    );
  } else {
    for (const rej of snapshot.recentCancelRejections) {
      const li = el("li", "wb-list-item");
      const top = el("div", "wb-row");
      top.append(
        badge(rej.code, false),
        el("strong", undefined, rej.toolName),
        el(
          "span",
          "wb-muted",
          `epoch ${rej.epoch} / turn ${rej.turnId}${rej.callbackSeq !== null ? ` / cb#${rej.callbackSeq}` : ""} · ${formatTime(rej.timestampMs)}`,
        ),
      );
      li.append(top, el("div", undefined, rej.reason));
      cancelList.append(li);
    }
  }
  cancelCard.append(cancelList);
  root.append(cancelCard);

  container.append(root);
}
