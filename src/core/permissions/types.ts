import type { AgentSpecMonitor } from "../agentSpecMonitor.ts";
import type { BuildWatchPreview } from "../buildWatchTargets.ts";
import type { CapabilityGrantStore } from "../capabilityGrants.ts";
import type {
  StructuredDomA11yContext,
  StructuredSideEffectPredictor,
} from "../counterfactualWorldModel.ts";
import type { WindowDetail } from "../desktop.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import type { Backup, Machine } from "../fleet.ts";
import type { DeclarativePolicyIr } from "../formalPolicySeam.ts";
import type {
  ActionPreview,
  ApprovalBudgetCircuitBreaker,
  CommandRisk,
  PluginActionTraits,
  runsOwnCli,
  ToolSequenceGuard,
} from "../riskRules.ts";
import type { IfcEnforcementMode, IfcValueLabel, ShadowIfcObserver } from "../shadowIfc.ts";
import type { UsualFolders } from "../usualFolders.ts";

export interface RequestSummary {
  title: string;
  detail: string;
  note: string | null;
  /** The model wrote `note`. Without this it is the app's own. */
  noteIsHers?: boolean;
  diff?: string | null;
  rawCommand?: string | null;
  actionPreview?: ActionPreview;
}

export type Verdict =
  | { decision: "allow"; matchedGrantId?: string }
  | {
      decision: "ask";
      sensitive: boolean;
      reason: string;
      summary?: RequestSummary;
      rememberable?: boolean;
      commandRisk?: CommandRisk;
      unseenProgram?: string;
      actionPreview?: ActionPreview;
    };

export interface PolicyContext {
  workspace: string;
  home?: string;
  /** Where his desktop, documents and downloads really are. */
  folders?: UsualFolders;
  isKnownAddress?(url: string): boolean;
  readOutsideText?: boolean;
  onlyLocalReadOnlyOutsideText?: boolean;
  visualTaint?: boolean;
  visualTaintSource?: string;
  sight?: { isVisuallyTainted(): boolean };
  audioTaint?: boolean;
  contextPulseTaint?: boolean;
  mcpTaint?: boolean;
  locked?: boolean;
  sequenceGuard?: ToolSequenceGuard;
  sequenceSession?: string;
  pluginAction?(toolName: string): PluginActionTraits | undefined;
  mcpAnnotations?(
    toolName: string,
  ): { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean } | undefined;
  sequenceToolName?: string;
  mcpSchemasOffered?: boolean;
  userAddress?: string;
  ownTurnWords?: string;
  repairPart?: (
    part: string | null,
  ) => { key: string; names: readonly string[]; refused: boolean } | null;
  protectedFiles?: readonly string[];
  maySeeScreen?: boolean;
  pictureModel?(): "here" | "not-allowed" | "to-download";
  handsOff?: boolean;
  pointerTakenOver?: boolean;
  privateDirs?: readonly string[];
  allowedReadDirs?: readonly string[];
  exclusionPolicy?: ExclusionPolicy;
  windows?(): Promise<readonly WindowDetail[]>;
  ownApps?: readonly string[];
  findMachine?(name: string): Machine;
  remoteLook?: {
    text(machine: Machine, path: string): Promise<string | null>;
    backups(machine: Machine): Promise<Backup[]>;
    backupText(machine: Machine, id: string): Promise<string | null>;
  };
  machines?(): readonly Machine[];
  buildWatchPreview?(input: unknown): Promise<BuildWatchPreview>;
  away?: boolean;
  pluginPolicy?(toolName: string, input: unknown): Verdict;
  mcpPolicy?(toolName: string, input: unknown, context?: PolicyContext): Verdict;
  taskId?: string;
  principal?: string;
  capabilityGrants?: CapabilityGrantStore;
  weatherAllowedPlaces?: readonly string[];
  shadowIfc?: ShadowIfcObserver;
  ifcEnforcementMode?: IfcEnforcementMode;
  ifcControlFlowLabel?: IfcValueLabel;
  ifcArgFieldLabels?: Readonly<Record<string, IfcValueLabel>>;
  activeCompartment?: string;
  targetCompartment?: string;
  activePolicyIr?: DeclarativePolicyIr;
  requestedCapability?: string;
  agentSpecMonitor?: AgentSpecMonitor;
  counterfactualPredictor?: StructuredSideEffectPredictor;
  counterfactualDomContext?: StructuredDomA11yContext;
  approvalBudget?: ApprovalBudgetCircuitBreaker;
  previewOnly?: boolean;
  /** Set while a call that already ran in this reply is made again: what the user is told. */
  alreadyRan?: string;
}

export interface CommandJudgment {
  own: Awaited<ReturnType<typeof runsOwnCli>>;
  onlyLooks: boolean;
  gitProgram: string | null;
  planted: string | null;
  launcher: string | null;
}

export interface CommandEffect {
  onlyLooks: boolean;
  unseenProgram: string | null;
}
