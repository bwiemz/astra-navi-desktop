import type {
  RoboticsSafetyActionResult,
  RoboticsSafetySnapshotView,
  RoboticsSafetyWorkbenchBridge,
} from "../../../shared/v93RoboticsCbfIpc.ts";
import { el } from "./dom.ts";

/**
 * Pure-DOM Workbench *Robotics Safety & Workspace Bounds* panel
 * (`src/renderer/src/workbench/roboticsSafetyPanel.ts`).
 *
 * Built strictly with `document.createElement` + `textContent` (zero unsafe raw-HTML DOM sinks).
 * Surfaces live `OSCBF` barrier margin $h(x)$ gauge, `>= 1000 Hz` step latency, `< 10 N`
 * domestic pet-safe force clamp reading, keep-out workspace cube editor, Lean 4 `TAP` + `seL4`
 * mission-envelope gate status, honest `no_hardware_arm_attached` & `SmolVLA` loopback bridge
 * controls, and instant **E-STOP** / **Owner Reset** buttons.
 */

export interface RoboticsSafetyPanelDeps {
  readonly roboticsSafety: RoboticsSafetyWorkbenchBridge;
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

function numField(
  id: string,
  labelText: string,
  value: number,
  step: string,
  disabled: boolean,
): { wrap: HTMLLabelElement; input: HTMLInputElement } {
  const wrap = el("label", "wb-field");
  wrap.append(el("span", "wb-muted", labelText));
  const input = document.createElement("input");
  input.id = id;
  input.type = "number";
  input.setAttribute("aria-label", labelText);
  input.step = step;
  input.value = String(value);
  input.disabled = disabled;
  wrap.append(input);
  return { wrap, input };
}

function formatTime(ms: number): string {
  try {
    return new Date(ms).toLocaleTimeString();
  } catch {
    return String(ms);
  }
}

export function renderWorkbenchRoboticsSafetyPanel(
  container: HTMLElement,
  snapshot: RoboticsSafetySnapshotView,
  deps: RoboticsSafetyPanelDeps,
): void {
  container.replaceChildren();
  const root = el("div", "wb-stack");
  root.id = "robotics-safety-root";

  const act = (fn: () => Promise<RoboticsSafetyActionResult>) => async () => {
    try {
      const res = await fn();
      deps.setStatus(`${res.ok ? "OK" : "Refused"} (${res.code}): ${res.message}`);
      renderWorkbenchRoboticsSafetyPanel(container, res.snapshot, deps);
    } catch (error) {
      deps.setStatus(error instanceof Error ? error.message : String(error));
      await deps.refresh();
    }
  };

  if (snapshot.vaultLocked) {
    const lockedBanner = el(
      "div",
      "wb-card",
      "Encrypted vault is locked. Robotics safety telemetry, workspace bounds, SmolVLA endpoint config, and E-Stop / Owner Reset controls are redacted and refused fail-closed until unlocked.",
    );
    lockedBanner.id = "robotics-locked-banner";
    root.append(lockedBanner);
  }

  // ── 1. Safety Kernel Status, Hardware Honesty & E-STOP Controls ──
  const headCard = el("section", "wb-card");
  headCard.id = "robotics-safety-card";
  headCard.dataset["actuationLocked"] = String(snapshot.runtime.actuationLocked);
  headCard.dataset["hardwareStatus"] = snapshot.hardware.hardwareStatus;
  headCard.dataset["smolvlaStatus"] = snapshot.smolvla.status;
  headCard.append(
    el("h2", undefined, "Safe Desktop Robotics — >=1000 Hz OSCBF & ISO 10218 Safety Kernel (v9.3)"),
  );

  const statusRow = el("div", "wb-row");
  const lockBadge = badge(
    snapshot.runtime.actuationLocked
      ? `ACTUATION LOCKED (${snapshot.runtime.lockCode}) — 0 Actuation`
      : "OSCBF Safety Kernel NOMINAL (fail-closed ready)",
    !snapshot.runtime.actuationLocked,
    "robotics-lock-badge",
  );
  lockBadge.dataset["locked"] = String(snapshot.runtime.actuationLocked);
  statusRow.append(lockBadge);

  const kernelLabel = snapshot.runtime.running
    ? `Rust CBF online (v${snapshot.runtime.version ?? "0.1.0"}, pid ${snapshot.runtime.pid ?? "?"})`
    : snapshot.runtime.binaryFound
      ? `Rust CBF ready (lazy standby: ${snapshot.runtime.binaryName ?? "astra-robotics-cbf"})`
      : "Rust CBF binary missing";
  statusRow.append(
    badge(
      kernelLabel,
      snapshot.runtime.running ? true : snapshot.runtime.binaryFound ? null : false,
      "robotics-kernel-badge",
    ),
  );
  statusRow.append(
    badge(
      `Hardware: ${snapshot.hardware.hardwareStatus}`,
      snapshot.hardware.hardwareStatus === "hardware_arm_attached" ? true : null,
      "robotics-hardware-badge",
    ),
  );
  headCard.append(statusRow);

  const gateRow = el("div", "wb-row");
  const gatesOk =
    snapshot.gates.tapGateWired &&
    snapshot.gates.sel4GateWired &&
    !snapshot.gates.sel4PolicyHalted;
  gateRow.append(
    badge(
      `Gates: Lean 4 TAP=${snapshot.gates.tapGateWired ? "wired" : "off"} · seL4=${snapshot.gates.sel4PolicyHalted ? `HALTED (${snapshot.gates.sel4HaltCode ?? "HALT"})` : snapshot.gates.sel4GateWired ? "nominal" : "off"}`,
      gatesOk,
      "robotics-gates-badge",
    ),
    badge(
      `SmolVLA (${snapshot.smolvla.modelLicense}): ${snapshot.smolvla.status}`,
      snapshot.smolvla.status === "smolvla_sidecar_connected" ? true : null,
      "robotics-smolvla-badge",
    ),
    badge(
      snapshot.storage.persisted
        ? `${snapshot.storage.sealedFile} (${snapshot.storage.sealedBytes} B sealed)`
        : `${snapshot.storage.sealedFile} (0 cold-boot writes)`,
      !snapshot.runtime.diskStateTampered,
      "robotics-storage-badge",
    ),
  );
  headCard.append(gateRow);

  const honestyLine = el("p", "wb-muted", snapshot.hardware.honestyNote);
  honestyLine.id = "robotics-honesty-line";
  headCard.append(honestyLine);

  const controls = el("div", "wb-actions");
  const probeBtn = button("robotics-probe-btn", "Probe Rust CBF Kernel", "btn-primary");
  const selfTestBtn = button(
    "robotics-selftest-btn",
    "Run 1,000-Step Adversarial Strike Self-Test",
  );
  const estopBtn = button("robotics-estop-btn", "E-STOP (Latch Lock)");
  const resetBtn = button("robotics-reset-btn", "Owner Reset");

  if (snapshot.vaultLocked) {
    probeBtn.disabled = true;
    selfTestBtn.disabled = true;
    estopBtn.disabled = true;
    resetBtn.disabled = true;
  } else {
    resetBtn.disabled = !snapshot.runtime.actuationLocked || snapshot.runtime.killLatched;
  }

  probeBtn.addEventListener("click", () => {
    void act(() => deps.roboticsSafety.probeKernel())();
  });
  selfTestBtn.addEventListener("click", () => {
    void act(() => deps.roboticsSafety.runAdversarialSelfTest())();
  });
  estopBtn.addEventListener("click", () => {
    void act(() => deps.roboticsSafety.triggerEstop("workbench_owner_estop"))();
  });
  resetBtn.addEventListener("click", () => {
    void act(() =>
      deps.roboticsSafety.ownerReset({
        ownerConfirmed: true,
        reason: "workbench_owner_verified_reset",
      }),
    )();
  });

  controls.append(probeBtn, selfTestBtn, estopBtn, resetBtn);
  headCard.append(controls);

  const summaryLine = el(
    "p",
    "wb-muted",
    snapshot.lastSelfTestSummary ??
      (snapshot.runtime.lockReason
        ? `Active Lock Reason: ${snapshot.runtime.lockReason}`
        : snapshot.runtime.lastError
          ? `Kernel error: ${snapshot.runtime.lastError}`
          : "All untrusted SmolVLA trajectory intents are vetted by Lean 4 TAP + seL4 before entering the deterministic >=1000 Hz Rust OSCBF + ISO 10218 SSM + <10 N pet-safe force kernel."),
  );
  summaryLine.id = "robotics-summary-line";
  headCard.append(summaryLine);
  root.append(headCard);

  // ── 2. Live OSCBF Barrier Margin h(x) Gauge, >=1000 Hz Latency & <10 N Force Clamp ──
  const gaugeCard = el("section", "wb-card");
  gaugeCard.id = "robotics-telemetry-card";
  gaugeCard.append(
    el("h3", undefined, "Live OSCBF Barrier Margin h(x), >=1000 Hz Latency & <10 N Force Clamp"),
  );

  const barrierMeter = document.createElement("progress");
  barrierMeter.id = "robotics-barrier-gauge";
  barrierMeter.max = 100;
  const barrierPct = Math.max(0, Math.min(100, Math.round(snapshot.runtime.lastBarrierH * 1_000)));
  barrierMeter.value = barrierPct;

  const barrierLine = el(
    "p",
    undefined,
    `OSCBF Barrier h(x) = ${snapshot.runtime.lastBarrierH.toFixed(5)} (safe >= 0) · Clearance: ${snapshot.runtime.lastClearanceM.toFixed(4)} m · ISO 10218 SSM Speed Cap: ${snapshot.runtime.lastSsmCapMps.toFixed(3)} m/s`,
  );
  barrierLine.id = "robotics-barrier-value";

  const forceMeter = document.createElement("progress");
  forceMeter.id = "robotics-force-gauge";
  forceMeter.max = snapshot.hardware.hardForceCeilingNewtons;
  forceMeter.value = Math.max(
    0,
    Math.min(snapshot.hardware.hardForceCeilingNewtons, snapshot.runtime.lastOutputForceN),
  );

  const forceLine = el(
    "p",
    undefined,
    `Pet-Safe Force Output: ${snapshot.runtime.lastOutputForceN.toFixed(3)} N / Configured Cap: ${snapshot.runtime.maxForceNewtons.toFixed(2)} N (Hard Ceiling < ${snapshot.hardware.hardForceCeilingNewtons.toFixed(1)} N) · Watchdog Timeout: ${snapshot.runtime.watchdogTimeoutMs} ms (<= 50 ms)`,
  );
  forceLine.id = "robotics-force-line";

  const latText = snapshot.latency.hasSamples
    ? `Measured (${snapshot.latency.sampleCount} samples): p50=${snapshot.latency.p50StepMs ?? 0} ms · p95=${snapshot.latency.p95StepMs ?? 0} ms · max=${snapshot.latency.maxStepMs ?? 0} ms · ${snapshot.latency.effectiveHz ? `${Math.round(snapshot.latency.effectiveHz).toLocaleString()} Hz` : "n/a"} (${snapshot.latency.within1000HzBudget ? ">=1000 Hz PASS" : "OVER 1 ms"})`
    : "OSCBF step latency telemetry idle (run probe or 1,000-step adversarial self-test).";
  const latLine = el("p", "wb-muted", latText);
  latLine.id = "robotics-latency-line";

  const countersLine = el(
    "p",
    "wb-muted",
    `Steps: ${snapshot.runtime.stepsEvaluated} · CBF Projections: ${snapshot.runtime.cbfInterventions} · SSM Clamps: ${snapshot.runtime.ssmClamps} · Force Clamps: ${snapshot.runtime.forceClamps} · Overruns (>2 ms): ${snapshot.runtime.overrunCount} · Force Violations (>=10 N): ${snapshot.runtime.forceViolationCount} · TAP Denials: ${snapshot.gates.tapDenials} · seL4 Denials: ${snapshot.gates.sel4Denials}`,
  );
  countersLine.id = "robotics-counters-line";

  gaugeCard.append(barrierMeter, barrierLine, forceMeter, forceLine, latLine, countersLine);
  root.append(gaugeCard);

  // ── 3. Keep-Out Workspace Cube & Pet-Safe Limit Editor ──
  const boundsCard = el("section", "wb-card");
  boundsCard.id = "robotics-bounds-card";
  boundsCard.append(el("h3", undefined, "Keep-Out Workspace Cube & Pet-Safe Limit Editor"));

  const b = snapshot.runtime.bounds;
  const grid = el("div", "wb-row");
  const minX = numField("robotics-min-x", "Min X (m)", b.minX, "0.05", snapshot.vaultLocked);
  const maxX = numField("robotics-max-x", "Max X (m)", b.maxX, "0.05", snapshot.vaultLocked);
  const minY = numField("robotics-min-y", "Min Y (m)", b.minY, "0.05", snapshot.vaultLocked);
  const maxY = numField("robotics-max-y", "Max Y (m)", b.maxY, "0.05", snapshot.vaultLocked);
  const minZ = numField("robotics-min-z", "Min Z (m)", b.minZ, "0.02", snapshot.vaultLocked);
  const maxZ = numField("robotics-max-z", "Max Z (m)", b.maxZ, "0.05", snapshot.vaultLocked);
  const maxF = numField(
    "robotics-max-force",
    "Max Force (<10 N)",
    snapshot.runtime.maxForceNewtons,
    "0.5",
    snapshot.vaultLocked,
  );
  grid.append(minX.wrap, maxX.wrap, minY.wrap, maxY.wrap, minZ.wrap, maxZ.wrap, maxF.wrap);

  const saveBoundsBtn = button("robotics-save-bounds-btn", "Save Workspace Bounds", "btn-primary");
  saveBoundsBtn.disabled = snapshot.vaultLocked;
  saveBoundsBtn.addEventListener("click", () => {
    void act(() =>
      deps.roboticsSafety.updateWorkspaceBounds({
        bounds: {
          minX: Number(minX.input.value),
          maxX: Number(maxX.input.value),
          minY: Number(minY.input.value),
          maxY: Number(maxY.input.value),
          minZ: Number(minZ.input.value),
          maxZ: Number(maxZ.input.value),
        },
        maxForceNewtons: Number(maxF.input.value),
      }),
    )();
  });

  const boundsActions = el("div", "wb-actions");
  boundsActions.append(saveBoundsBtn);
  boundsCard.append(grid, boundsActions);

  // SmolVLA Loopback Sidecar Configuration
  const vlaRow = el("div", "wb-row");
  const vlaInput = document.createElement("input");
  vlaInput.id = "robotics-smolvla-url";
  vlaInput.type = "text";
  vlaInput.placeholder = "http://127.0.0.1:8765/v1/act (loopback-only SmolVLA sidecar)";
  vlaInput.setAttribute("aria-label", "SmolVLA loopback sidecar URL");
  vlaInput.value = snapshot.smolvla.endpointUrl ?? "";
  vlaInput.disabled = snapshot.vaultLocked;
  const saveVlaBtn = button("robotics-save-smolvla-btn", "Save SmolVLA Loopback URL");
  saveVlaBtn.disabled = snapshot.vaultLocked;
  saveVlaBtn.addEventListener("click", () => {
    const val = vlaInput.value.trim();
    void act(() =>
      deps.roboticsSafety.configureSmolvla({ endpointUrl: val.length > 0 ? val : null }),
    )();
  });
  vlaRow.append(vlaInput, saveVlaBtn);
  boundsCard.append(vlaRow);
  root.append(boundsCard);

  // ── 4. Recent Adversarial Interventions & Gate Audit Log ──
  const logCard = el("section", "wb-card");
  logCard.append(
    el(
      "h3",
      undefined,
      `Adversarial Interventions & Safety Gate Log (${snapshot.recentEvents.length})`,
    ),
  );
  const list = el("ul", "wb-list");
  list.id = "robotics-events-list";
  if (snapshot.recentEvents.length === 0) {
    list.append(
      el(
        "li",
        "wb-muted",
        "No robotics safety interventions recorded yet. Probe the Rust CBF kernel or run the 1,000-step adversarial strike self-test.",
      ),
    );
  } else {
    for (const ev of snapshot.recentEvents) {
      const li = el("li", "wb-list-item");
      const top = el("div", "wb-row");
      top.append(
        badge(
          ev.actuationLocked ? "LOCKED" : ev.allowed ? "SAFE" : "DENIED",
          ev.allowed && !ev.actuationLocked,
        ),
        el("strong", undefined, `${ev.kind} [${ev.code}]`),
        el(
          "span",
          "wb-muted",
          `${ev.barrierH !== null ? `h=${ev.barrierH.toFixed(5)} · ` : ""}${ev.forceNewtons !== null ? `F=${ev.forceNewtons.toFixed(2)} N · ` : ""}${ev.stepLatencyMs !== null ? `${ev.stepLatencyMs.toFixed(4)} ms · ` : ""}${formatTime(ev.timestampMs)}`,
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
