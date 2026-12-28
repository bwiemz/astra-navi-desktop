import type {
  CoachBounds,
  CoachGroundingSource,
  CoachPractice,
  CoachWindowTarget,
  GuidedCoachBlockReason,
  GuidedCoachOptions,
  GuidedCoachStep,
  GuidedCoachStepInput,
} from "../guidedCoachCore.ts";
import type { MasteryLevel } from "../lessonFading.ts";
import type { PriorityTier } from "../semanticBridge.ts";
import type { SpatialContext } from "../spatialBinding.ts";

export interface GuidedCoachUnifiedTargetContext {
  bindingId?: string;
  controlId?: string;
  taskRevision?: number;
  requestRevision?: number;
  projectKey?: string;
  branch?: string;
  targetName?: string;
  buildStatus?: "failed" | "running" | "succeeded" | "unknown";
  errorSummary?: string;
}

export interface InternalSession {
  sessionId: string;
  startedAtMs: number;
  task: string;
  active: boolean;
  completed: boolean;
  stepIndex: number;
  templates: GuidedCoachStepInput[];
  steps: GuidedCoachStep[];
  lastAnchorWindow: CoachWindowTarget | null;
  resolveWindow?: (task: string) => Promise<CoachWindowTarget | null>;
  getTargetLabel?: (task: string, stepIndex: number) => Promise<string>;
  unifiedTarget?: GuidedCoachUnifiedTargetContext;
  bindingId?: string;
  practice?: CoachPractice;
  /** Phase v6.4 Contingent Fading-Scaffolding & Anti-Collapse state for Practice Mode. */
  masteryLevel?: MasteryLevel;
  showFullSolutionEnabled: boolean;
  hintRungIndex: number;
  repeatedErrors: number;
  /** Per step index: the newest resolution (or template swap) started, so an older one cannot write. */
  resolveGen: Map<number, number>;
}

export interface VoiceCommandHandlers {
  coachStart?: (task: string) => Promise<unknown> | unknown;
  coachNext?: () => Promise<unknown> | unknown;
  coachPrev?: () => Promise<unknown> | unknown;
  coachRepeat?: () => Promise<unknown> | unknown;
  coachStop?: () => Promise<unknown> | unknown;
  setHandsOff?: (enabled: boolean) => Promise<unknown> | unknown;
  stopListening?: () => Promise<unknown> | unknown;
  openWorkbench?: () => Promise<unknown> | unknown;
  openSettings?: () => Promise<unknown> | unknown;
  forgetLastTurn?: () => Promise<unknown> | unknown;
}

export interface VoiceCommandDispatchResult {
  matched: boolean;
  handled: boolean;
  dryRun?: boolean;
  command?: string;
  detail?: string;
}

export interface VoiceCommandDispatchOptions {
  /** Preview / dry-run mode: returns a preview result without invoking mutating handlers. */
  dryRun?: boolean;
}

export interface WindowResolutionResult {
  win: CoachWindowTarget | null;
  windowMissing: boolean;
  spatialContext: SpatialContext | null;
  blocked?: { reason: GuidedCoachBlockReason; message: string };
}

export interface AccessibilityGroundingResult {
  rect: CoachBounds | null;
  label?: string;
  selector?: string;
  source: CoachGroundingSource;
  tier: PriorityTier | null;
  blockedPassword?: boolean;
}

export type GroundingOptions = Pick<
  GuidedCoachOptions,
  "spatialBinder" | "platformAdapter" | "resolveAccessibilityControls"
>;
