import type { MissionControlBridge } from "./missionControl.ts";
import type { StudioToolsBridge } from "./studioTools.ts";
import type { WebMcpWorkbenchBridge } from "./v61IfcWebMcpIpc.ts";
import type { ProjectGraphWorkbenchBridge } from "./v64ProjectGraphIpc.ts";
import type { A2aFleetWorkbenchBridge } from "./v64A2aFleetIpc.ts";
import type { ToolCatalogWorkbenchBridge } from "./v70ToolCatalogIpc.ts";
import type { SubWorkerCowWorkbenchBridge } from "./v72SubWorkerCowIpc.ts";
import type { ComputerUseWorkbenchBridge } from "./v72ComputerUseIpc.ts";
import type { VisionVpiWorkbenchBridge } from "./v73VisionVpiIpc.ts";
import type { HardwareAuthSdJwtWorkbenchBridge } from "./v80HardwareAuthSdJwtIpc.ts";
import type { HomeClusterWorkbenchBridge } from "./v82HomeClusterIpc.ts";
import type { DurableHtnWorkbenchBridge } from "./v83DurableHtnIpc.ts";
import type { WhiteBoxProbeWorkbenchBridge } from "./v90WhiteBoxProbesIpc.ts";
import type { VHarnessWorkbenchBridge } from "./v90VharnessIpc.ts";
import type { ProjectLoraDgmWorkbenchBridge } from "./v91ProjectLoraDgmIpc.ts";
import type { CausalGroundWorkbenchBridge } from "./v91CausalGroundIpc.ts";
import type { Sel4EdgeWorkbenchBridge } from "./v92Sel4EdgeIpc.ts";
import type { OmniShadowWorkbenchBridge } from "./v92OmniShadowIpc.ts";
import type { RoomTwinWorkbenchBridge } from "./v93RoomTwinIpc.ts";
import type { RoboticsSafetyWorkbenchBridge } from "./v93RoboticsCbfIpc.ts";
import type { Wave2Bridge } from "./wave2Control.ts";

/**
 * Shared navigation & IPC contract for the unified tabbed Workbench window (`workbench.html`).
 * Replaces four separate secondary Electron windows with one shared Chromium process.
 */

export type WorkbenchTab =
  | "missions"
  | "memory"
  | "policy"
  | "xray"
  | "audio"
  | "avatar"
  | "extensions"
  | "browser"
  | "project-graph"
  | "fleet"
  | "tool-catalog"
  | "subworkers"
  | "computer-use"
  | "vision-vpi"
  | "credentials"
  | "home-cluster"
  | "vharness"
  | "skill-evolution-dgm"
  | "shared-ground"
  | "sel4-edge"
  | "omni-shadow"
  | "room-twin"
  | "robotics-safety";

export interface WorkbenchTabMeta {
  id: WorkbenchTab;
  label: string;
  shortDesc: string;
}

export const WORKBENCH_TABS: readonly WorkbenchTabMeta[] = [
  { id: "missions", label: "Missions", shortDesc: "Multi-step DAGs & checkpoints" },
  { id: "memory", label: "Memory Graph", shortDesc: "Semantic notes & episodic thresholds" },
  { id: "policy", label: "Policy Composer", shortDesc: "Standing orders, rules & replay" },
  { id: "xray", label: "Turn X-Ray", shortDesc: "Latency, tokens & conflicts" },
  { id: "audio", label: "Audio & AEC", shortDesc: "Room echo, barge-in & wake gate" },
  { id: "avatar", label: "Avatar Studio", shortDesc: "Stage framing, lighting & props" },
  { id: "extensions", label: "Extensions & Sync", shortDesc: "Vault RAG, LAN peers & plugins" },
  { id: "browser", label: "Browser Tools", shortDesc: "WebMCP origins, schemas & kill-switch" },
  {
    id: "project-graph",
    label: "Project Timeline & Graph",
    shortDesc: "Bi-temporal facts, AST symbols & L0-L3 mastery",
  },
  { id: "fleet", label: "Personal Fleet DAG", shortDesc: "AAIF A2A peers, signed cards & mission DAG" },
  {
    id: "tool-catalog",
    label: "Tool Catalog & Search",
    shortDesc: "2-tier prefix budget, BM25+TDWA & MCP10",
  },
  {
    id: "subworkers",
    label: "Sub-Worker & CoW Diff",
    shortDesc: "Confined workers, CoW diffs & WASI CodeAct",
  },
  {
    id: "computer-use",
    label: "Computer Use & Grounding",
    shortDesc: "2-pass native-DPI, Rust AT-SPI2/EIS & CoW tx",
  },
  {
    id: "vision-vpi",
    label: "Vision Scope & Taint",
    shortDesc: "Delta-Vision, Game-Mode 0 fps & VPI quarantine",
  },
  {
    id: "credentials",
    label: "Credentials & Presence",
    shortDesc: "WebAuthn L3 prf, TPM/FIDO2 & RFC 9901 SD-JWT",
  },
  {
    id: "home-cluster",
    label: "Home Cluster Topology & Thermal",
    shortDesc: "prima.cpp / rpc-server PQC mTLS ring & failover",
  },
  {
    id: "vharness",
    label: "Kernel & Proof Ticket Audit",
    shortDesc: "Verus astra-vharness-kernel, Lean 4 TAP tickets & cancel barrier",
  },
  {
    id: "skill-evolution-dgm",
    label: "Project LoRA & Skill Evolution",
    shortDesc: "Per-project deletable .lora adapters, immutable evaluator SHA & DGM ratification",
  },
  {
    id: "shared-ground",
    label: "Shared Ground & Causality",
    shortDesc: "Selective CMI memory gate, CausalCompose edges, Shared Ground & Agency",
  },
  {
    id: "sel4-edge",
    label: "seL4 Edge Supervisor",
    shortDesc: "Microkit Rust no_std policy PD, <5 ms policy halt & Tier-3 fail-closed gate",
  },
  {
    id: "omni-shadow",
    label: "Omni & Shadow-State",
    shortDesc: "Dual-head <|tool_call|> watermark, AMBIENT_AUDIO_UNTRUSTED & Titans shadow rollback",
  },
  {
    id: "room-twin",
    label: "3D Room Twin & Stereo AR",
    shortDesc: "Clio/SpatialLM-0.5B encrypted 3D twin, MIT L2 relighting & XREAL Aura 6DoF AR",
  },
  {
    id: "robotics-safety",
    label: "Robotics Safety & Bounds",
    shortDesc: "SmolVLA bridge, >=1000 Hz Rust OSCBF, ISO 10218 <10 N clamp & E-STOP",
  },
];

export interface WorkbenchBridge {
  missionControl: MissionControlBridge;
  studioTools: StudioToolsBridge;
  wave2: Wave2Bridge;
  webMcp: WebMcpWorkbenchBridge;
  projectGraph: ProjectGraphWorkbenchBridge;
  a2aFleet: A2aFleetWorkbenchBridge;
  toolCatalog: ToolCatalogWorkbenchBridge;
  subWorkerCow: SubWorkerCowWorkbenchBridge;
  computerUse: ComputerUseWorkbenchBridge;
  visionVpi: VisionVpiWorkbenchBridge;
  credentials: HardwareAuthSdJwtWorkbenchBridge;
  homeCluster: HomeClusterWorkbenchBridge;
  durableHtn: DurableHtnWorkbenchBridge;
  whiteBoxProbes: WhiteBoxProbeWorkbenchBridge;
  vharness: VHarnessWorkbenchBridge;
  projectLoraDgm: ProjectLoraDgmWorkbenchBridge;
  causalGround: CausalGroundWorkbenchBridge;
  sel4Edge: Sel4EdgeWorkbenchBridge;
  omniShadow: OmniShadowWorkbenchBridge;
  roomTwin: RoomTwinWorkbenchBridge;
  roboticsSafety: RoboticsSafetyWorkbenchBridge;
  onSelectTab(cb: (tab: WorkbenchTab) => void): () => void;
  /** Her repair log changed: the Repair log card reads it again. Carries nothing. */
  onRepairsChanged(cb: () => void): () => void;
}
