import type {
  Sel4EdgeActionResult,
  Sel4EdgeSnapshotView,
  Sel4EdgeWorkbenchBridge,
} from "../../../shared/v92Sel4EdgeIpc.ts";
import { el } from "./dom.ts";

/**
 * Pure-DOM Workbench *seL4 Edge Safety Supervisor* panel (`src/renderer/src/workbench/sel4EdgePanel.ts`).
 *
 * Built strictly with `document.createElement` + `textContent` (zero unsafe raw-HTML DOM sinks).
 * Surfaces live status of the compiled pure-Rust `no_std`-core `astra-sel4-supervisor` host bridge,
 * authentic `seL4` Microkit SDF/PD artifacts & honest `hardware_board_not_attached` scope, live
 * heartbeat & monotonic sequence telemetry, `< 5 ms` policy halt latency, forged/stale/replay/
 * escalation rejection audit log, and Owner **Trigger Policy Halt / Clear Halt** controls.
 */

export interface Sel4EdgePanelDeps {
  readonly sel4Edge: Sel4EdgeWorkbenchBridge;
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

export function renderWorkbenchSel4EdgePanel(
  container: HTMLElement,
  snapshot: Sel4EdgeSnapshotView,
  deps: Sel4EdgePanelDeps,
): void {
  container.replaceChildren();
  const root = el("div", "wb-stack");
  root.id = "sel4-edge-root";

  const act = (fn: () => Promise<Sel4EdgeActionResult>) => async () => {
    try {
      const res = await fn();
      deps.setStatus(`${res.ok ? "OK" : "Refused"} (${res.code}): ${res.message}`);
      renderWorkbenchSel4EdgePanel(container, res.snapshot, deps);
    } catch (error) {
      deps.setStatus(error instanceof Error ? error.message : String(error));
      await deps.refresh();
    }
  };

  if (snapshot.vaultLocked) {
    const lockedBanner = el(
      "div",
      "wb-card",
      "Encrypted vault is locked. seL4 edge supervisor telemetry, rejection logs, and Owner halt controls are redacted and refused fail-closed until unlocked.",
    );
    lockedBanner.id = "sel4-locked-banner";
    root.append(lockedBanner);
  }

  // ── 1. Supervisor Status, Policy Halt State & Hardware Honesty ──
  const headCard = el("section", "wb-card");
  headCard.id = "sel4-supervisor-card";
  headCard.dataset["halted"] = String(snapshot.runtime.halted);
  headCard.dataset["hostBridgeStatus"] = snapshot.hardware.hostBridgeStatus;
  headCard.dataset["hardwareBoardStatus"] = snapshot.hardware.hardwareBoardStatus;
  headCard.append(el("h2", undefined, "seL4 Microkit Rust Edge Safety Supervisor (v9.2)"));

  const statusRow = el("div", "wb-row");
  const haltBadge = badge(
    snapshot.runtime.halted
      ? `POLICY HALT LATCHED (${snapshot.runtime.haltCode} · epoch ${snapshot.runtime.haltEpoch}) — Tier-3/Edge Blocked`
      : "Policy Supervisor NOMINAL (fail-closed ready)",
    !snapshot.runtime.halted,
    "sel4-halt-badge",
  );
  haltBadge.dataset["halted"] = String(snapshot.runtime.halted);
  statusRow.append(haltBadge);

  const bridgeLabel = snapshot.runtime.running
    ? `Host bridge online (${snapshot.hardware.hostBridgeStatus}, v${snapshot.runtime.version ?? "0.1.0"}, pid ${snapshot.runtime.pid ?? "?"})`
    : snapshot.runtime.binaryFound
      ? `Host bridge ready (lazy standby: ${snapshot.runtime.binaryName ?? "astra-sel4-supervisor"})`
      : "Supervisor binary missing";
  statusRow.append(
    badge(
      bridgeLabel,
      snapshot.runtime.running ? true : snapshot.runtime.binaryFound ? null : false,
      "sel4-bridge-badge",
    ),
  );
  statusRow.append(
    badge(
      `Hardware board: ${snapshot.hardware.hardwareBoardStatus}`,
      snapshot.hardware.hardwareBoardStatus === "hardware_board_attached" ? true : null,
      "sel4-hardware-badge",
    ),
  );
  headCard.append(statusRow);

  const archRow = el("div", "wb-row");
  archRow.append(
    badge(
      `Core: no_std=${snapshot.hardware.noStdCore} · zero_unsafe=${snapshot.hardware.zeroUnsafe} · ${snapshot.hardware.gplFreeLicense} (0 GPL)`,
      snapshot.hardware.noStdCore && snapshot.hardware.zeroUnsafe,
      "sel4-core-badge",
    ),
    badge(
      `Microkit SDF (${snapshot.hardware.microkitSdfPresent ? "present" : "missing"}) + PD (${snapshot.hardware.microkitPdPresent ? "present" : "missing"})`,
      snapshot.hardware.microkitSdfPresent && snapshot.hardware.microkitPdPresent,
      "sel4-microkit-badge",
    ),
    badge(
      snapshot.storage.persisted
        ? `${snapshot.storage.sealedFile} (${snapshot.storage.sealedBytes} B sealed)`
        : `${snapshot.storage.sealedFile} (0 cold-boot writes)`,
      true,
      "sel4-storage-badge",
    ),
  );
  headCard.append(archRow);

  const honestyLine = el("p", "wb-muted", snapshot.hardware.honestyNote);
  honestyLine.id = "sel4-honesty-line";
  headCard.append(honestyLine);

  // Owner Controls
  const controls = el("div", "wb-actions");
  const probeBtn = button("sel4-probe-btn", "Probe Rust Supervisor", "btn-primary");
  const hbBtn = button("sel4-heartbeat-btn", "Send Signed Heartbeat");
  const haltBtn = button("sel4-halt-btn", "Trigger Policy Halt (E-Stop)");
  const clearBtn = button("sel4-clear-halt-btn", "Clear Policy Halt (Owner)");
  const selfTestBtn = button("sel4-selftest-btn", "Run Live <5 ms Halt Self-Test");

  if (snapshot.vaultLocked) {
    probeBtn.disabled = true;
    hbBtn.disabled = true;
    haltBtn.disabled = true;
    clearBtn.disabled = true;
    selfTestBtn.disabled = true;
  } else {
    clearBtn.disabled = !snapshot.runtime.halted;
  }

  probeBtn.addEventListener("click", () => {
    void act(() => deps.sel4Edge.probeSupervisor())();
  });
  hbBtn.addEventListener("click", () => {
    void act(() => deps.sel4Edge.sendHeartbeat())();
  });
  haltBtn.addEventListener("click", () => {
    void act(() => deps.sel4Edge.triggerPolicyHalt("workbench_owner_emergency_halt"))();
  });
  clearBtn.addEventListener("click", () => {
    void act(() =>
      deps.sel4Edge.clearPolicyHalt({
        ownerConfirmed: true,
        reason: "workbench_owner_verified_clear",
      }),
    )();
  });
  selfTestBtn.addEventListener("click", () => {
    void act(() => deps.sel4Edge.runSelfTest())();
  });

  controls.append(probeBtn, hbBtn, haltBtn, clearBtn, selfTestBtn);
  headCard.append(controls);

  const summaryLine = el(
    "p",
    "wb-muted",
    snapshot.lastSelfTestSummary ??
      (snapshot.runtime.haltReason
        ? `Active Halt Reason: ${snapshot.runtime.haltReason}`
        : snapshot.runtime.lastError
          ? `Supervisor error: ${snapshot.runtime.lastError}`
          : "Any forged HMAC signature, replayed seq/nonce, stale host frame, capability escalation, or manual E-halt latches Policy Halt in < 5 ms and blocks Tier-3/edge actions fail-closed."),
  );
  summaryLine.id = "sel4-summary-line";
  headCard.append(summaryLine);
  root.append(headCard);

  // ── 2. Heartbeat Watchdog, Capability Envelope & <5 ms Latency Telemetry ──
  const metricsCard = el("section", "wb-card");
  metricsCard.id = "sel4-metrics-card";
  metricsCard.append(el("h3", undefined, "Watchdog Heartbeat, Capability Envelope & Halt Latency"));

  const hbText =
    snapshot.runtime.lastHeartbeatAtMs !== null
      ? `Last verified heartbeat: ${formatTime(snapshot.runtime.lastHeartbeatAtMs)}`
      : "No signed heartbeat sent yet (lazy standby)";
  const counters = el(
    "p",
    undefined,
    `${hbText} · Seq: ${snapshot.runtime.lastSeq} · Max Frame Age: ${snapshot.runtime.maxFrameAgeMs} ms · Watchdog Timeout: ${snapshot.runtime.heartbeatTimeoutMs} ms · Cap Mask: 0x${snapshot.runtime.capabilityMask.toString(16)} · Max Force: ${snapshot.runtime.maxForceMilliN} mN`,
  );
  counters.id = "sel4-counters-line";

  const rejLine = el(
    "p",
    "wb-muted",
    `Accepted: ${snapshot.runtime.framesAccepted} · Rejected: ${snapshot.runtime.framesRejected} (forged=${snapshot.runtime.forgedRejections}, replay=${snapshot.runtime.replayRejections}, stale=${snapshot.runtime.staleRejections}, cap/force=${snapshot.runtime.capabilityRejections}, manualHalts=${snapshot.runtime.manualHalts}, ownerClears=${snapshot.runtime.haltClears})`,
  );
  rejLine.id = "sel4-rejections-summary";

  const latText = snapshot.latency.hasSamples
    ? `Measured (${snapshot.latency.sampleCount} checks): p50=${snapshot.latency.p50HaltMs ?? 0} ms · p95=${snapshot.latency.p95HaltMs ?? 0} ms · max=${snapshot.latency.maxHaltMs ?? 0} ms (${snapshot.latency.within5msBudget ? "< 5 ms PASS" : "OVER 5 ms"})`
    : "Halt latency telemetry idle (no supervisor frames evaluated yet).";
  const latLine = el("p", "wb-muted", latText);
  latLine.id = "sel4-latency-line";
  metricsCard.append(counters, rejLine, latLine);
  root.append(metricsCard);

  // ── 3. Forged / Stale / Replay / Halt Audit Log ──
  const logCard = el("section", "wb-card");
  logCard.append(
    el("h3", undefined, `Supervisor Frame & Policy-Halt Audit Log (${snapshot.recentEvents.length})`),
  );
  const list = el("ul", "wb-list");
  list.id = "sel4-events-list";
  if (snapshot.recentEvents.length === 0) {
    list.append(
      el(
        "li",
        "wb-muted",
        "No supervisor frames or policy-halt events recorded yet. Send a signed heartbeat or run the < 5 ms halt self-test.",
      ),
    );
  } else {
    for (const ev of snapshot.recentEvents) {
      const li = el("li", "wb-list-item");
      const top = el("div", "wb-row");
      top.append(
        badge(ev.halted ? "HALTED" : ev.allowed ? "ALLOWED" : "REJECTED", ev.allowed && !ev.halted),
        el("strong", undefined, `${ev.kind} [${ev.code}]`),
        el(
          "span",
          "wb-muted",
          `seq ${ev.seq} · tag=${ev.actionTag} · ${ev.kernelLatencyMs !== null ? `${ev.kernelLatencyMs} ms core / ` : ""}${ev.totalCheckMs} ms total · ${formatTime(ev.timestampMs)}`,
        ),
      );
      li.append(top, el("div", undefined, ev.reason));
      list.append(li);
    }
  }
  logCard.append(list);
  root.append(logCard);

  container.append(root);
}
