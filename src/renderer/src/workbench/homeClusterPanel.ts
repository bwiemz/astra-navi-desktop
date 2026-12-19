import type {
  HomeClusterActionResult,
  HomeClusterNodeView,
  HomeClusterSnapshotView,
  HomeClusterWorkbenchBridge,
} from "../../../shared/v82HomeClusterIpc.ts";
import { el } from "./dom.ts";

/**
 * Pure-DOM Workbench *Home Cluster Topology & Thermal* panel (Roadmap v8 Phase `v8.2` Track 2).
 * Built strictly with `document.createElement` + `textContent` (zero unsafe DOM HTML sinks).
 */

export interface HomeClusterUiState {
  lastSelfTestSummary: string | null;
  byoKind: "exo_byo" | "mlx_distributed_byo";
  byoEndpoint: string;
  byoPin: string;
}

export interface HomeClusterPanelDeps {
  homeCluster: HomeClusterWorkbenchBridge;
  setStatus(msg: string): void;
  refresh(): Promise<void>;
}

const BACKEND_LABEL: Record<HomeClusterNodeView["backend"], string> = {
  prima_cpp_prp: "prima.cpp PRP",
  llama_cpp_rpc: "llama.cpp rpc-server",
  mlx_distributed_byo: "mlx.distributed + JACCL (external)",
  exo_byo: "exo (external)",
};

function badge(text: string, ok: boolean | null, id?: string): HTMLSpanElement {
  const b = el("span", ok === true ? "wb-badge wb-badge-ok" : ok === false ? "wb-badge wb-badge-warn" : "wb-badge", text);
  if (id) b.id = id;
  return b;
}

function gauge(id: string, label: string, value: number, max: number, high: number, text: string): HTMLDivElement {
  const row = el("div", "hc-gauge");
  const meter = document.createElement("meter");
  meter.id = id;
  meter.min = 0;
  meter.max = Math.max(1, max);
  meter.high = high;
  meter.value = Math.max(0, Math.min(value, max));
  meter.setAttribute("aria-label", label);
  row.append(el("span", "wb-muted", `${label}: `), meter, el("span", undefined, ` ${text}`));
  return row;
}

function button(id: string, text: string, cls = "btn-secondary"): HTMLButtonElement {
  const b = el("button", cls, text);
  b.id = id;
  b.type = "button";
  return b;
}

export function renderWorkbenchHomeClusterPanel(
  container: HTMLElement,
  snapshot: HomeClusterSnapshotView,
  uiState: HomeClusterUiState,
  deps: HomeClusterPanelDeps,
): void {
  container.replaceChildren();
  const root = el("div", "wb-stack");
  root.id = "home-cluster-root";

  const act = (fn: () => Promise<HomeClusterActionResult>, after?: (r: HomeClusterActionResult) => void) => async () => {
    try {
      const res = await fn();
      after?.(res);
      deps.setStatus(`${res.ok ? "OK" : "Refused"} (${res.code}): ${res.message}`);
    } catch (err) {
      deps.setStatus(err instanceof Error ? err.message : String(err));
    }
    await deps.refresh();
  };

  if (snapshot.vaultLocked) {
    const banner = el("section", "wb-card");
    banner.id = "hc-locked-banner";
    banner.append(
      el("strong", undefined, "Locked — Home Cluster Topology Redacted"),
      el("p", "wb-muted", "Cluster nodes, layer plans, failover checkpoints, and probes are hidden and refused while the screen or vault is locked."),
    );
    root.append(banner);
  }

  // ── 1. Transport security & ring controls ──
  const head = el("section", "wb-card");
  head.id = "hc-transport-card";
  const pqc = badge(
    `TLS 1.3 ${snapshot.requiredGroup} + DER SHA-256 pinned mTLS ${snapshot.runtimePqcSupported ? "(runtime supported)" : "(runtime unsupported — cluster refused)"}`,
    snapshot.runtimePqcSupported,
    "hc-pqc-badge",
  );
  pqc.dataset["requiredGroup"] = snapshot.requiredGroup;
  pqc.dataset["runtimeSupported"] = String(snapshot.runtimePqcSupported);
  head.append(
    el("h2", undefined, "Home Cluster Topology & Thermal (zero-Python prima.cpp / rpc-server)"),
    pqc,
    el("p", "wb-muted", "Loopback ring nodes run in-process on 127.0.0.1 with simulated VRAM/thermal telemetry; physical multi-host LAN nodes are not assumed."),
  );
  const controls = el("div", "wb-actions");
  const startBtn = button("hc-start-ring-btn", snapshot.ringActive ? "Restart Loopback Ring (3 PRP + 1 RPC)" : "Start Loopback Ring (3 PRP + 1 RPC)", "btn-primary");
  startBtn.addEventListener("click", act(() => deps.homeCluster.startLoopbackRing()));
  const ringBtn = button("hc-run-ring-btn", "Run Pipelined-Ring Inference");
  ringBtn.disabled = !snapshot.ringActive;
  ringBtn.addEventListener("click", act(() => deps.homeCluster.runRingInference()));
  const dropBtn = button("hc-drop-failover-btn", "Cable-Pull Drill (TCP RST mid-generation)");
  dropBtn.disabled = !snapshot.ringActive;
  dropBtn.addEventListener("click", act(() => deps.homeCluster.simulateDropFailover("prima-node-2")));
  const selfBtn = button("hc-selftest-btn", "Run Security Self-Test");
  selfBtn.addEventListener(
    "click",
    act(
      () => deps.homeCluster.runSelfTest(),
      (r) => {
        uiState.lastSelfTestSummary = r.message;
      },
    ),
  );
  const downBtn = button("hc-teardown-btn", "Tear Down Ring");
  downBtn.disabled = !snapshot.ringActive;
  downBtn.addEventListener("click", act(() => deps.homeCluster.teardownRing()));
  controls.append(startBtn, ringBtn, dropBtn, selfBtn, downBtn);
  head.append(controls);
  if (uiState.lastSelfTestSummary) {
    const st = el("p", undefined, uiState.lastSelfTestSummary);
    st.id = "hc-selftest-result";
    head.append(st);
  }
  root.append(head);

  // ── 2. Topology cards ──
  const topo = el("section", "wb-card");
  topo.id = "hc-topology";
  topo.append(el("h3", undefined, `Cluster Ring Topology (${snapshot.nodes.length} node${snapshot.nodes.length === 1 ? "" : "s"})`));
  if (snapshot.nodes.length === 0) topo.append(el("p", "wb-muted", "No cluster nodes. Start the loopback ring or register an external endpoint."));
  for (const n of snapshot.nodes) {
    const card = el("div", "wb-card");
    card.id = `hc-node-card-${n.id}`;
    card.dataset["nodeId"] = n.id;
    card.dataset["backend"] = n.backend;
    card.dataset["circuitState"] = n.circuitState;
    card.dataset["pqcGroup"] = n.negotiatedGroup ?? "";
    const title = el("div", "wb-card-head");
    title.append(el("strong", undefined, `${BACKEND_LABEL[n.backend]} · ${n.id}`), el("span", "wb-muted", ` ${n.address}:${n.port}`));
    const pinOk = n.pinned && (n.negotiatedGroup === null || n.negotiatedGroup === snapshot.requiredGroup);
    const pin = badge(
      `🔒 DER pin ${n.pinSha256Prefix ?? "none"}… · ${n.negotiatedGroup ?? "not yet negotiated"}${n.tlsProtocol ? ` · ${n.tlsProtocol}` : ""}`,
      pinOk,
      `hc-node-pin-badge-${n.id}`,
    );
    const circuitOpen = n.circuitState === "quarantined_circuit_open";
    const circuit = badge(
      circuitOpen
        ? `CIRCUIT OPEN (quarantined) · cooldown ${Math.ceil(n.cooldownRemainingMs / 1_000)} s`
        : `circuit ${n.circuitState}`,
      circuitOpen ? false : n.circuitState === "closed",
      `hc-node-circuit-${n.id}`,
    );
    circuit.dataset["circuitState"] = n.circuitState;
    card.append(title, pin, circuit);
    if (n.layerRange) card.append(el("p", "wb-muted", `Layers L${n.layerRange[0]}–L${n.layerRange[1]}`));
    card.append(
      gauge(`hc-node-vram-${n.id}`, "VRAM free", n.vramFreeMb, n.vramTotalMb || 1, (n.vramTotalMb || 1) * 0.9, `${n.vramFreeMb} / ${n.vramTotalMb} MB`),
      gauge(`hc-node-thermal-${n.id}`, "GPU temp", n.gpuTempC ?? 0, 100, 85, n.gpuTempC === null ? "unknown" : `${n.gpuTempC} °C (${n.thermalState})`),
      gauge(
        `hc-node-failover-rate-${n.id}`,
        "Failovers+thermal / hr",
        n.failoversLastHour + n.thermalEventsLastHour,
        3,
        2,
        `${n.failoversLastHour} drop + ${n.thermalEventsLastHour} thermal (circuit opens at > 2)`,
      ),
    );
    const nodeActions = el("div", "wb-actions");
    const thermalBtn = button(`hc-thermal-btn-${n.id}`, "Record Thermal Throttle");
    thermalBtn.addEventListener("click", act(() => deps.homeCluster.recordThermalEvent(n.id)));
    const resetBtn = button(`hc-reset-btn-${n.id}`, "Reset Circuit (after cooldown)");
    resetBtn.disabled = !circuitOpen;
    resetBtn.addEventListener("click", act(() => deps.homeCluster.resetCircuit(n.id)));
    nodeActions.append(thermalBtn, resetBtn);
    card.append(nodeActions);
    if (n.lastFailureCode) card.append(el("p", "wb-muted", `Last failure: ${n.lastFailureCode}`));
    topo.append(card);
  }
  root.append(topo);

  // ── 3. Halda plan, ring result, failover, checkpoint ──
  const plan = el("section", "wb-card");
  plan.id = "hc-halda-plan";
  plan.dataset["planOk"] = String(snapshot.halda?.ok ?? false);
  plan.append(el("h3", undefined, "Halda Layer Plan"));
  if (snapshot.halda) {
    plan.append(el("p", "wb-muted", `${snapshot.halda.modelId} · ${snapshot.halda.totalLayers} layers · ${snapshot.halda.reason}`));
    const list = el("ul");
    for (const w of snapshot.halda.windows) list.append(el("li", undefined, `${w.nodeId}: L${w.layerStart}–L${w.layerEnd} (${w.layerCount} layers)`));
    plan.append(list);
  } else {
    plan.append(el("p", "wb-muted", "No active plan."));
  }
  root.append(plan);

  const ringCard = el("section", "wb-card");
  ringCard.id = "hc-ring-result";
  ringCard.dataset["allPqc"] = String(snapshot.lastRing?.allPqc ?? false);
  ringCard.dataset["ringOk"] = String(snapshot.lastRing?.ok ?? false);
  ringCard.append(
    el("h3", undefined, "Last Ring Pass"),
    el(
      "p",
      undefined,
      snapshot.lastRing
        ? `${snapshot.lastRing.ok ? "OK" : `FAILED (${snapshot.lastRing.failureCode ?? "?"})`} · ${snapshot.lastRing.stages} stage(s) · all ${snapshot.requiredGroup}: ${snapshot.lastRing.allPqc} · all pinned: ${snapshot.lastRing.allPinned} · ${snapshot.lastRing.totalLatencyMs} ms`
        : "No ring pass yet.",
    ),
  );
  root.append(ringCard);

  const fo = el("section", "wb-card");
  fo.id = "hc-failover-result";
  const lf = snapshot.lastFailover;
  fo.dataset["failoverMs"] = String(lf?.failoverMs ?? "");
  fo.dataset["withinTarget"] = String(lf?.withinTarget ?? false);
  fo.dataset["corrupted"] = String(lf?.corruptedToolCalls ?? "");
  fo.dataset["mcp10"] = String(lf?.mcp10Violations ?? "");
  fo.dataset["executedOn"] = lf?.executedOn ?? "";
  fo.append(
    el("h3", undefined, "Circuit-Breaker Failover (target < 2.0 s)"),
    el(
      "p",
      undefined,
      lf
        ? `${lf.nodeId} → ${lf.executedOn} · ${lf.failureCode ?? "no failure"} · ${lf.failoverMs ?? 0} ms · recovered ${lf.recoveredTokens} tokens / ${lf.recoveredToolCalls} tool call(s) · corrupted ${lf.corruptedToolCalls} · MCP10 violations ${lf.mcp10Violations} · held for re-approval ${lf.interruptedToolCallsRequiringReapproval} · circuit ${lf.circuitState}`
        : "No failover drill yet.",
    ),
  );
  root.append(fo);

  const cp = el("section", "wb-card");
  cp.id = "hc-checkpoint-status";
  cp.dataset["persisted"] = String(snapshot.checkpoint.persisted);
  cp.append(
    el("h3", undefined, "Local SQLite Failover Checkpoint"),
    el(
      "p",
      undefined,
      `${snapshot.checkpoint.sealedFile} · ${snapshot.checkpoint.persisted ? `sealed ${snapshot.checkpoint.sealedBytes} B (AES-256-GCM)` : "not yet written (0 cold-boot writes)"} · ${snapshot.checkpoint.turnCount} turn(s) · last recovered ${snapshot.checkpoint.lastRecoveredTurnId ?? "none"}`,
    ),
  );
  root.append(cp);

  // ── 4. External BYO endpoints (never bundled) ──
  const byo = el("section", "wb-card");
  byo.id = "hc-byo-card";
  byo.append(
    el("h3", undefined, "External BYO Endpoints (mlx.distributed + JACCL / exo)"),
    el("p", "wb-muted", "External pinned-TLS endpoints only. Astra never bundles or spawns Python exo / mlx; private-LAN IP literals only."),
  );
  const kind = document.createElement("select");
  kind.id = "hc-byo-kind";
  for (const [value, label] of [
    ["exo_byo", "exo (external)"],
    ["mlx_distributed_byo", "mlx.distributed + JACCL (external)"],
  ] as const) {
    const opt = document.createElement("option");
    opt.value = value;
    opt.textContent = label;
    opt.selected = uiState.byoKind === value;
    kind.append(opt);
  }
  kind.addEventListener("change", () => {
    uiState.byoKind = kind.value === "mlx_distributed_byo" ? "mlx_distributed_byo" : "exo_byo";
  });
  const endpoint = document.createElement("input");
  endpoint.id = "hc-byo-endpoint";
  endpoint.type = "text";
  endpoint.placeholder = "https://192.168.1.40:52415";
  endpoint.value = uiState.byoEndpoint;
  endpoint.addEventListener("input", () => {
    uiState.byoEndpoint = endpoint.value;
  });
  const pinInput = document.createElement("input");
  pinInput.id = "hc-byo-pin";
  pinInput.type = "text";
  pinInput.placeholder = "64-hex DER SHA-256 pin";
  pinInput.value = uiState.byoPin;
  pinInput.addEventListener("input", () => {
    uiState.byoPin = pinInput.value;
  });
  const regBtn = button("hc-byo-register-btn", "Register External Endpoint");
  regBtn.addEventListener(
    "click",
    act(() =>
      deps.homeCluster.registerByoEndpoint({
        kind: uiState.byoKind,
        id: `${uiState.byoKind === "exo_byo" ? "exo" : "mlx"}-${Date.now().toString(36)}`,
        endpoint: uiState.byoEndpoint,
        expectedServerCertSha256: uiState.byoPin,
      }),
    ),
  );
  const bundleBtn = button("hc-byo-exo-bundle-btn", "Verify exo Bundle/Spawn Refusal");
  bundleBtn.addEventListener(
    "click",
    act(() =>
      deps.homeCluster.registerByoEndpoint({
        kind: "exo_byo",
        id: "exo-bundled-attempt",
        bundled: true,
        command: "python3 -m exo",
        endpoint: "https://192.168.1.40:52415",
        expectedServerCertSha256: "0".repeat(64),
      }),
    ),
  );
  const row = el("div", "wb-actions");
  row.append(kind, endpoint, pinInput, regBtn, bundleBtn);
  byo.append(row);
  root.append(byo);

  container.append(root);
}
