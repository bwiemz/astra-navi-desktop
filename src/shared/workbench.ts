import type { EverydayBridge } from "./everyday.ts";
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
  /** What it is called, in everyday words. */
  name: string;
  /** Its name among experts, as her documents and commands write it. */
  title: string;
  /** What it is for, in one sentence. */
  about: string;
  /** One of the expert tools, folded away under "Lab". */
  lab?: true;
}

/** In the order of the rail: the four everyday pages, then the Lab. */
export const WORKBENCH_TABS: readonly WorkbenchTabMeta[] = [
  {
    id: "missions",
    name: "Tasks",
    title: "Missions",
    about: "Longer jobs, step by step. When she needs your OK, it waits here.",
  },
  {
    id: "memory",
    name: "Memory",
    title: "Memory Graph",
    about: "What she remembers about you. Correct it or make her forget it.",
  },
  {
    id: "policy",
    name: "Automations",
    title: "Policy Composer",
    about: "Reminders, and the things she keeps an eye on for you.",
  },
  {
    id: "xray",
    name: "Activity",
    title: "Turn X-Ray",
    about: "What she did, newest first. Take it back where that is possible.",
  },
  {
    id: "audio",
    name: "Room sound",
    title: "Audio & AEC",
    about: "How well she hears you while she is speaking herself.",
    lab: true,
  },
  {
    id: "avatar",
    name: "Her stage",
    title: "Avatar Studio",
    about: "Camera, light and things around her.",
    lab: true,
  },
  {
    id: "extensions",
    name: "Add-ons and sync",
    title: "Extensions & Sync",
    about: "Extra tools, your notes, and sync with your other devices.",
    lab: true,
  },
  {
    id: "browser",
    name: "Browser tools",
    title: "Browser Tools",
    about: "Which websites may offer her tools, and a switch that stops them all.",
    lab: true,
  },
  {
    id: "project-graph",
    name: "Project history",
    title: "Project Timeline & Graph",
    about: "What she knows about a project, and since when.",
    lab: true,
  },
  {
    id: "fleet",
    name: "Other assistants",
    title: "Personal Fleet DAG",
    about: "Assistants on your other machines that she can share work with.",
    lab: true,
  },
  {
    id: "tool-catalog",
    name: "All her tools",
    title: "Tool Catalog & Search",
    about: "Everything she can use, with search.",
    lab: true,
  },
  {
    id: "subworkers",
    name: "Helpers",
    title: "Sub-Worker & CoW Diff",
    about: "Small helpers that work on a copy, and what they changed there.",
    lab: true,
  },
  {
    id: "computer-use",
    name: "Working in programs",
    title: "Computer Use & Grounding",
    about: "How she finds buttons and types in other programs.",
    lab: true,
  },
  {
    id: "vision-vpi",
    name: "What she sees",
    title: "Vision Scope & Taint",
    about: "What she looks at on the screen, and what she refuses to obey there.",
    lab: true,
  },
  {
    id: "credentials",
    name: "Keys and proof",
    title: "Credentials & Presence",
    about: "How she knows it's you, and what she may show about you.",
    lab: true,
  },
  {
    id: "home-cluster",
    name: "Several PCs, one brain",
    title: "Home Cluster Topology & Thermal",
    about: "Share a big brain between your PCs.",
    lab: true,
  },
  {
    id: "vharness",
    name: "Safety proofs",
    title: "Kernel & Proof Ticket Audit",
    about: "The checked core that decides what may run.",
    lab: true,
  },
  {
    id: "skill-evolution-dgm",
    name: "Learning per project",
    title: "Project LoRA & Skill Evolution",
    about: "What she learned for one project. You can delete it.",
    lab: true,
  },
  {
    id: "shared-ground",
    name: "What we agreed on",
    title: "Shared Ground & Causality",
    about: "Facts and limits you both take as given.",
    lab: true,
  },
  {
    id: "sel4-edge",
    name: "Emergency brake",
    title: "seL4 Edge Supervisor",
    about: "A separate watcher that can halt her.",
    lab: true,
  },
  {
    id: "omni-shadow",
    name: "Trial runs",
    title: "Omni & Shadow-State",
    about: "She tries something in a copy first and can roll it back.",
    lab: true,
  },
  {
    id: "room-twin",
    name: "Room in 3D",
    title: "3D Room Twin & Stereo AR",
    about: "A model of your room, for AR glasses.",
    lab: true,
  },
  {
    id: "robotics-safety",
    name: "Robots",
    title: "Robotics Safety & Bounds",
    about: "Speed and force limits for a connected robot, and the stop button.",
    lab: true,
  },
];

export interface WorkbenchBridge {
  missionControl: MissionControlBridge;
  everyday: EverydayBridge;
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
  /** `opening`: the page the window was opened for, told once it has loaded. */
  onSelectTab(cb: (tab: WorkbenchTab, opening: boolean) => void): () => void;
  /** Her repair log changed: the Repair log card reads it again. Carries nothing. */
  onRepairsChanged(cb: () => void): () => void;
  /** A task, a question, a reminder or a watch changed: the page reads again. Carries nothing. */
  onWorkChanged(cb: () => void): () => void;
}
