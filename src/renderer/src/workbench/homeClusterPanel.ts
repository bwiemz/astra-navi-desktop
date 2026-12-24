import type {
  HomeClusterActionResult,
  HomeClusterNodeView,
  HomeClusterSnapshotView,
  HomeClusterWorkbenchBridge,
} from "../../../shared/v82HomeClusterIpc.ts";
import { el } from "./dom.ts";

/**
 * Pure-DOM Workbench *Home Cluster Topology & Thermal* panel (`src/renderer/src/workbench/homeClusterPanel.ts`).
 *
 * Built strictly with `document.createElement` + `textContent` (zero unsafe DOM HTML sinks).
 * Shows real local host GPU telemetry, honest local-only mode when zero remote peers are
 * configured, real pinned-PQC-TLS LAN peer configuration/probing, circuit-breaker quarantine,
 * and `cluster-failover.enc` checkpoint status — zero fake loopback rings or demo buttons.
 */

export interface HomeClusterUiState {
  lastSelfTestSummary: string | null;
  peerBackend: HomeClusterNodeView["backend"];
  peerLabel: string;
  peerHost: string;
  peerPort: string;
  peerPin: string;
  peerRole: HomeClusterNodeView["role"];
  peerModelId: string;
}

export interface HomeClusterPanelDeps {
  homeCluster: HomeClusterWorkbenchBridge;
  setStatus(msg: string): void;
  refresh(): Promise<void>;
}

const BACKEND_LABEL: Record<HomeClusterNodeView["backend"], string> = {
  "llama-server": "llama-server (OpenAI-compat PQC-TLS)",
  "rpc-server": "llama.cpp rpc-server (PQC-mTLS tunnel)",
  "prima.cpp": "prima.cpp PRP (PQC-mTLS)",
  "mlx-distributed-byo": "mlx.distributed + JACCL (external BYO)",
  "exo-external-byo": "exo (external BYO)",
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

function textInput(id: string, value: string, placeholder: string, onInput: (v: string) => void): HTMLInputElement {
  const input = document.createElement("input");
  input.id = id;
  input.type = "text";
  input.placeholder = placeholder;
  input.setAttribute("aria-label", placeholder || id);
  input.value = value;
  input.addEventListener("input", () => onInput(input.value));
  return input;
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
      el("p", "wb-muted", "Cluster peers, local hardware telemetry, failover checkpoints, and probes are hidden and refused while the screen or vault is locked."),
    );
    root.append(banner);
  }

  // ── 1. Transport security, honest mode notice & policy check ──
  const head = el("section", "wb-card");
  head.id = "hc-transport-card";
  const pqc = badge(
    `TLS 1.3 ${snapshot.requiredGroup} + DER SHA-256 pinned TLS ${snapshot.runtimePqcSupported ? "(runtime supported)" : "(runtime unsupported — cluster refused)"}`,
    snapshot.runtimePqcSupported,
    "hc-pqc-badge",
  );
  pqc.dataset["requiredGroup"] = snapshot.requiredGroup;
  pqc.dataset["runtimeSupported"] = String(snapshot.runtimePqcSupported);
  const modeNotice = el("p", "wb-muted", snapshot.modeNotice);
  modeNotice.id = "hc-mode-notice";
  modeNotice.dataset["mode"] = snapshot.mode;
  head.append(
    el("h2", undefined, "Home Cluster Topology & Thermal (Pinned LAN Inference & Local Failover)"),
    pqc,
    modeNotice,
  );
  const controls = el("div", "wb-actions");
  const gpuBtn = button("hc-probe-local-gpu-btn", "Refresh Local GPU Telemetry", "btn-primary");
  gpuBtn.addEventListener("click", act(() => deps.homeCluster.probeLocalGpu()));
  const tb5Btn = button("hc-probe-tb5-btn", "Probe TB5 RDMA / JACCL Host");
  tb5Btn.addEventListener("click", act(() => deps.homeCluster.probeTb5Host()));
  const selfBtn = button("hc-selftest-btn", "Verify Security Policy Guardrails");
  selfBtn.addEventListener(
    "click",
    act(
      () => deps.homeCluster.runSelfTest(),
      (r) => {
        uiState.lastSelfTestSummary = r.message;
      },
    ),
  );
  const bundleBtn = button("hc-byo-exo-bundle-btn", "Verify exo Bundle/Spawn Refusal");
  bundleBtn.addEventListener(
    "click",
    act(() =>
      deps.homeCluster.registerByoEndpoint({
        kind: "exo-external-byo",
        id: "exo-bundled-attempt",
        bundled: true,
        command: "python3 -m exo",
        endpoint: "https://192.168.1.40:52415",
        expectedServerCertSha256: "0".repeat(64),
      }),
    ),
  );
  controls.append(gpuBtn, tb5Btn, selfBtn, bundleBtn);
  head.append(controls);
  if (uiState.lastSelfTestSummary) {
    const st = el("p", undefined, uiState.lastSelfTestSummary);
    st.id = "hc-selftest-result";
    head.append(st);
  }
  root.append(head);

  // ── 2. Real Local Host GPU Telemetry ──
  const localCard = el("section", "wb-card");
  localCard.id = "hc-local-gpu-card";
  const g = snapshot.localGpu;
  localCard.dataset["source"] = g.source;
  localCard.dataset["computeBackend"] = g.computeBackend;
  localCard.append(
    el("h3", undefined, "Local Host GPU (Primary Fallback Executor)"),
    el(
      "p",
      "wb-muted",
      g.probedAtMs === null
        ? "Hardware probe idle on cold boot (click Refresh Local GPU Telemetry to read live VRAM/temp)."
        : `${g.gpuName ?? "No discrete GPU detected"} · backend ${g.computeBackend} · source ${g.source}`,
    ),
  );
  if (g.vramTotalMb > 0) {
    localCard.append(
      gauge("hc-local-gpu-vram", "Local VRAM free", g.vramFreeMb, g.vramTotalMb, g.vramTotalMb * 0.9, `${g.vramFreeMb} / ${g.vramTotalMb} MiB`),
    );
  }
  localCard.append(
    gauge(
      "hc-local-gpu-temp",
      "Local GPU temp",
      g.gpuTempC ?? 0,
      100,
      85,
      g.gpuTempC === null ? "unknown" : `${g.gpuTempC} °C (${g.thermalState})`,
    ),
  );
  root.append(localCard);

  // ── 2b. Zero-Python mlx.distributed / JACCL TB5 RDMA Tensor-Parallel Bridge ──
  const tb5Card = el("section", "wb-card");
  tb5Card.id = "hc-tb5-rdma-card";
  const tb5 = snapshot.tb5Rdma;
  tb5Card.dataset["hostStatus"] = tb5.hostStatus;
  tb5Card.dataset["topology"] = tb5.topology;
  tb5Card.dataset["zeroPython"] = String(tb5.zeroPythonEnforced);
  tb5Card.append(el("h3", undefined, "Zero-Python mlx.distributed / JACCL TB5 RDMA Tensor-Parallel Mesh"));
  const tb5Badges = el("div", "wb-actions");
  tb5Badges.append(
    badge(
      tb5.hostStatus === "rdma_active"
        ? `Host TB5 RDMA active (${tb5.maxTheoreticalBandwidthGbps} Gbps)`
        : `Host TB5 RDMA: ${tb5.hostStatus} (${tb5.platform}/${tb5.arch})`,
      tb5.hostStatus === "rdma_active" ? true : null,
      "hc-tb5-host-badge",
    ),
    badge(
      tb5.zeroPythonEnforced ? "Zero-Python C++/JACCL enforced" : "Python unverified",
      tb5.zeroPythonEnforced,
      "hc-tb5-zero-python-badge",
    ),
    badge(
      `Mesh: ${tb5.topology} (TP=${tb5.tensorParallelDegree}, ${tb5.healthyTb5Peers}/${tb5.configuredTb5Peers} healthy)`,
      tb5.healthyTb5Peers > 0 ? true : null,
      "hc-tb5-mesh-badge",
    ),
  );
  const tb5Reason = el("p", "wb-muted", tb5.hostReason);
  tb5Reason.id = "hc-tb5-host-reason";
  const tb5Telemetry = el(
    "p",
    "wb-muted",
    tb5.hasSamples
      ? `Measured TB5/PQC-mTLS telemetry: last dispatch/all-reduce=${tb5.lastAllReduceLatencyMs ?? "n/a"} ms · connect=${tb5.lastConnectLatencyMs ?? "n/a"} ms · group=${tb5.lastNegotiatedGroup ?? "none"} · dispatches=${tb5.totalDispatches} · failovers=${tb5.totalFailovers} · pin refusals=${tb5.totalPinRefusals} · PQC downgrade refusals=${tb5.totalPqcDowngradeRefusals}`
      : `Ring/all-reduce telemetry idle (no TB5 peer dispatches yet · protocol ${tb5.protocol} · collective ${tb5.collective} · pin refusals=${tb5.totalPinRefusals} · PQC downgrade refusals=${tb5.totalPqcDowngradeRefusals}).`,
  );
  tb5Telemetry.id = "hc-tb5-telemetry-line";
  tb5Card.append(tb5Badges, tb5Reason, tb5Telemetry);
  root.append(tb5Card);

  // ── 3. Configured Remote LAN Cluster Peers ──
  const topo = el("section", "wb-card");
  topo.id = "hc-topology";
  topo.append(el("h3", undefined, `Configured LAN Cluster Peers (${snapshot.nodes.length})`));
  if (snapshot.nodes.length === 0) {
    const empty = el("p", "wb-muted", snapshot.modeNotice);
    empty.id = "hc-empty-peers";
    topo.append(empty);
  }
  for (const n of snapshot.nodes) {
    const card = el("div", "wb-card");
    card.id = `hc-node-card-${n.id}`;
    card.dataset["nodeId"] = n.id;
    card.dataset["backend"] = n.backend;
    card.dataset["circuitState"] = n.circuitState;
    card.dataset["pqcGroup"] = n.negotiatedGroup ?? "";
    const title = el("div", "wb-card-head");
    title.append(
      el("strong", undefined, `${n.label} (${BACKEND_LABEL[n.backend]} · ${n.role})`),
      el("span", "wb-muted", ` ${n.host}:${n.port}${n.modelId ? ` · model ${n.modelId}` : ""}`),
    );
    const pinOk = n.pinned && (n.negotiatedGroup === null || n.negotiatedGroup === snapshot.requiredGroup);
    const pin = badge(
      `DER pin ${n.pinSha256Prefix ?? "none"}… · ${n.negotiatedGroup ?? "not yet probed"}${n.tlsProtocol ? ` · ${n.tlsProtocol}` : ""}`,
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
    const badgeRow = el("div", "wb-actions");
    badgeRow.append(pin, el("span", "wb-muted", " · "), circuit);
    card.append(title, badgeRow);
    if (n.vramTotalMb !== null && n.vramTotalMb > 0) {
      card.append(
        gauge(
          `hc-node-vram-${n.id}`,
          "Peer VRAM free",
          n.vramFreeMb ?? 0,
          n.vramTotalMb,
          n.vramTotalMb * 0.9,
          `${n.vramFreeMb ?? 0} / ${n.vramTotalMb} MiB`,
        ),
      );
    }
    card.append(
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
    const probeBtn = button(`hc-probe-btn-${n.id}`, "Probe Peer (Pinned PQC-TLS)");
    probeBtn.addEventListener("click", act(() => deps.homeCluster.probePeer(n.id)));
    const thermalBtn = button(`hc-thermal-btn-${n.id}`, "Record Thermal Throttle");
    thermalBtn.addEventListener("click", act(() => deps.homeCluster.recordThermalEvent(n.id)));
    const resetBtn = button(`hc-reset-btn-${n.id}`, "Reset Circuit (after cooldown)");
    resetBtn.disabled = !circuitOpen;
    resetBtn.addEventListener("click", act(() => deps.homeCluster.resetCircuit(n.id)));
    const removeBtn = button(`hc-remove-btn-${n.id}`, "Remove Peer");
    removeBtn.addEventListener("click", act(() => deps.homeCluster.removePeer(n.id)));
    nodeActions.append(probeBtn, thermalBtn, resetBtn, removeBtn);
    card.append(nodeActions);
    if (n.lastFailureCode) card.append(el("p", "wb-muted", `Last failure: ${n.lastFailureCode}`));
    topo.append(card);
  }
  root.append(topo);

  // ── 4. Add Pinned LAN Cluster Peer Form ──
  const formCard = el("section", "wb-card");
  formCard.id = "hc-add-peer-form";
  formCard.append(
    el("h3", undefined, "Add Pinned LAN Cluster Peer"),
    el(
      "p",
      "wb-muted",
      "Private-LAN / Tailscale IP literals with an explicit 64-hex DER SHA-256 certificate pin only. Unauthenticated mDNS fp= hints, public/SSRF hosts, classical TLS downgrades, and local exo/mlx spawning are refused fail-closed.",
    ),
  );
  const backendSel = document.createElement("select");
  backendSel.id = "hc-peer-backend";
  backendSel.setAttribute("aria-label", "Cluster peer backend");
  for (const [value, label] of Object.entries(BACKEND_LABEL)) {
    const opt = document.createElement("option");
    opt.value = value;
    opt.textContent = label;
    opt.selected = uiState.peerBackend === value;
    backendSel.append(opt);
  }
  backendSel.addEventListener("change", () => {
    uiState.peerBackend = backendSel.value as HomeClusterNodeView["backend"];
  });

  const roleSel = document.createElement("select");
  roleSel.id = "hc-peer-role";
  roleSel.setAttribute("aria-label", "Cluster peer role");
  for (const role of ["primary", "worker", "standby"] as const) {
    const opt = document.createElement("option");
    opt.value = role;
    opt.textContent = role;
    opt.selected = uiState.peerRole === role;
    roleSel.append(opt);
  }
  roleSel.addEventListener("change", () => {
    uiState.peerRole = roleSel.value as HomeClusterNodeView["role"];
  });

  const labelIn = textInput("hc-peer-label", uiState.peerLabel, "Peer label (e.g. Studio Workstation)", (v) => {
    uiState.peerLabel = v;
  });
  const hostIn = textInput("hc-peer-host", uiState.peerHost, "LAN/Tailscale IP (e.g. 192.168.1.40)", (v) => {
    uiState.peerHost = v;
  });
  const portIn = textInput("hc-peer-port", uiState.peerPort, "Port (e.g. 8443)", (v) => {
    uiState.peerPort = v;
  });
  const pinIn = textInput("hc-peer-pin", uiState.peerPin, "64-hex DER SHA-256 cert pin", (v) => {
    uiState.peerPin = v;
  });
  const modelIn = textInput("hc-peer-model", uiState.peerModelId, "Model ID (optional, e.g. Qwen3.5-9B)", (v) => {
    uiState.peerModelId = v;
  });
  const addBtn = button("hc-add-peer-btn", "Add Pinned Peer", "btn-primary");
  addBtn.addEventListener(
    "click",
    act(() =>
      deps.homeCluster.addPeer({
        backend: uiState.peerBackend,
        label: uiState.peerLabel,
        host: uiState.peerHost,
        port: Number.parseInt(uiState.peerPort, 10),
        certPinSha256: uiState.peerPin,
        role: uiState.peerRole,
        modelId: uiState.peerModelId || undefined,
      }),
    ),
  );
  const row1 = el("div", "wb-actions");
  row1.append(backendSel, roleSel, labelIn);
  const row2 = el("div", "wb-actions");
  row2.append(hostIn, portIn, pinIn, modelIn, addBtn);
  formCard.append(row1, row2);
  root.append(formCard);

  // ── 5. Failover & Encrypted SQLite Checkpoint Status ──
  const fo = el("section", "wb-card");
  fo.id = "hc-failover-result";
  const lf = snapshot.lastFailover;
  fo.dataset["failoverMs"] = String(lf?.failoverMs ?? "");
  fo.dataset["withinTarget"] = String(lf?.withinTarget ?? false);
  fo.dataset["corrupted"] = String(lf?.corruptedToolCalls ?? "");
  fo.dataset["mcp10"] = String(lf?.mcp10Violations ?? "");
  fo.dataset["executedOn"] = lf?.executedOn ?? "";
  fo.append(
    el("h3", undefined, "Production Cluster Failover (target < 2.0 s to Local Model)"),
    el(
      "p",
      undefined,
      lf
        ? `${lf.nodeId} → ${lf.executedOn} · ${lf.failureCode ?? "no failure"} · ${lf.failoverMs ?? 0} ms · recovered ${lf.recoveredTokens} tokens / ${lf.recoveredToolCalls} tool call(s) · corrupted ${lf.corruptedToolCalls} · MCP10 violations ${lf.mcp10Violations} · circuit ${lf.circuitState}`
        : "No failover events recorded.",
    ),
  );
  root.append(fo);

  const cp = el("section", "wb-card");
  cp.id = "hc-checkpoint-status";
  cp.dataset["persisted"] = String(snapshot.checkpoint.persisted);
  cp.append(
    el("h3", undefined, "Encrypted SQLite Failover Checkpoint & Peer Store"),
    el(
      "p",
      undefined,
      `${snapshot.checkpoint.sealedFile} · ${snapshot.checkpoint.persisted ? `sealed ${snapshot.checkpoint.sealedBytes} B (AES-256-GCM)` : "not yet written (0 cold-boot writes)"} · ${snapshot.checkpoint.turnCount} turn(s) · last recovered ${snapshot.checkpoint.lastRecoveredTurnId ?? "none"}`,
    ),
  );
  root.append(cp);

  container.append(root);
}
