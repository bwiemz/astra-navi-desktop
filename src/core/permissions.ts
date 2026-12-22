import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { BuildWatchPreview, ReadyBuildWatch } from "./buildWatchTargets.ts";
import {
  extractPolicyRequestPaths,
  RequestPathDepthError,
  SINGLE_TARGET_DECLASSIFY_FORBIDDEN_TOOLS,
  type CapabilityGrantStore,
} from "./capabilityGrants.ts";
import { replaceInternalCaptain } from "./characterLayer.ts";
import type { WindowDetail } from "./desktop.ts";
import { aboutSize, HELPER_MODELS, helperModelSizeMb } from "./helperModels.ts";
import { describeCodeRunTestsRequest, isCodeRunTestsToolName } from "./ideBridge.ts";
import { operateVerdict } from "./operateRules.ts";
import type { Backup, Machine } from "./fleet.ts";
import { remoteChangesSomething, remoteVerdict, shown } from "./fleetRules.ts";
import { compareText } from "./textDiff.ts";
import { parseWatchUntil } from "./watchDeadline.ts";
import {
  describeWake,
  planMission,
  type DurableMission,
  type MissionRequest,
  type MissionWakeTrigger,
} from "./missionPlan.ts";
import {
  type ActionPreview,
  ANOTHER_MACHINE_REASON,
  type ApprovalBudgetCircuitBreaker,
  ApprovalBudgetExceededError,
  BROAD_REASON,
  buildActionPreview,
  canonical,
  classifyCommand,
  commandReachesAnotherMachine,
  classifyToolSequenceRole,
  type CommandRisk,
  DANGEROUS_REASON,
  GIT_CONTROL_REASON,
  gitHooksNamed,
  gitProgramInLine,
  gitProgramReason,
  hasShellExpansion,
  isAllowedWeatherPlace,
  isBroadPath,
  isInside,
  isSamePath,
  isPlainWebAddress,
  isPrivatePath,
  isSensitivePath,
  OWN_CLI_REASON,
  OWN_CLI_UNKNOWN_REASON,
  plantedProgramReason,
  cmdLauncherIn,
  cmdLauncherReason,
  cmdRunsSeveralCommands,
  CMD_SEVERAL_COMMANDS_NOTE,
  type PluginActionTraits,
  programInItsFolder,
  resolvePath,
  runsOwnCli,
  SENSITIVE_REASON,
  touchesGitControl,
  type ToolSequenceClassification,
  type ToolSequenceEvaluation,
  type ToolSequenceEvent,
  type ToolSequenceGuard,
  WEB_REASON,
} from "./riskRules.ts";
import { isHiddenHomePath } from "./riskRules/pathRiskRules.ts";
import { HIDDEN_HOME_REASON } from "./riskRules/shared.ts";
import { isGitControlPath, isInGitControlArea } from "./gitRepoSafety.ts";
import { isNetworkPath, withLinkMemo } from "./pathIdentity.ts";
import {
  asksFor,
  BRAIN_RETRY_ASK,
  isBrainPart,
  namedIn,
  namesBrain,
  REPAIR_AFTER_OUTSIDE_TEXT_ASK,
} from "./selfRepair/chatControl.ts";
import { gitRunsProgramIn, isReadOnlyCommand, parseSimpleCommandLine } from "./shell.ts";
import {
  auditSecurityRules,
  type RuleAuditFinding,
  type RuleAuditInput,
  type RuleAuditReport,
  type RuleAuditSeverity,
} from "./ruleAudit.ts";
import {
  describeCheck,
  describeCondition,
  makeOrder,
  type OrderRequest,
  type StandingOrder,
} from "./standingOrders.ts";
import {
  AgentSpecMonitor,
  type AgentSpecEvaluationResult,
} from "./agentSpecMonitor.ts";
import {
  DEFAULT_TIER2_PREDICTOR,
  type StructuredDomA11yContext,
  type StructuredSideEffectPredictor,
} from "./counterfactualWorldModel.ts";
import type { DeclarativePolicyIr } from "./formalPolicySeam.ts";
import {
  resolveEffectiveIfcMode,
  type IfcEnforcementMode,
  type IfcValueLabel,
  type ShadowIfcContextSnapshot,
  type ShadowIfcEvaluation,
  type ShadowIfcObserver,
} from "./shadowIfc.ts";
import {
  commandTargetsImmutableFormalSpec,
  IMMUTABLE_SPEC_BLOCK_REASON,
  isImmutableFormalSpecPath,
} from "./tapProofTickets.ts";

// What is risky about a path, a command or an address, for those who ask it of the rules.
export {
  type ActionBlastRadius,
  type ActionEgressClass,
  type ActionPreview,
  type ActionPreviewImpactCard,
  type ActionPreviewType,
  APPROVAL_BUDGET_PAUSE_MESSAGE,
  ApprovalBudgetCircuitBreaker,
  ApprovalBudgetExceededError,
  type ApprovalBudgetCheckResult,
  type ApprovalBudgetConfig,
  type ApprovalBudgetSnapshot,
  buildActionPreview,
  classifyCommand,
  classifyToolSequenceRole,
  type CommandRisk,
  CONVERSATION_SEQUENCE_SESSION,
  DANGEROUS_REASON,
  DEFAULT_MAX_TAINTED_ESCALATIONS_PER_EPISODE,
  DEFAULT_MAX_TAINTED_ESCALATIONS_PER_TURN,
  hasShellExpansion,
  IRREVERSIBLE_BADGE,
  isAllowedWeatherPlace,
  isBroadPath,
  isPlainWebAddress,
  isPrivateIpv4,
  isPrivatePath,
  isPublicIp,
  isSensitivePath,
  normalizeActionTargetForPreview,
  type PluginActionTraits,
  READ_ONLY_BADGE,
  SNAPSHOT_READY_BADGE,
  type ToolSequenceClassification,
  type ToolSequenceEvaluation,
  type ToolSequenceEvent,
  ToolSequenceGuard,
  type ToolSequenceGuardOptions,
  type ToolSequenceRole,
  UNDO_UNAVAILABLE_BADGE,
} from "./riskRules.ts";
export { isHiddenHomePath } from "./riskRules/pathRiskRules.ts";

/**
 * The rules for what the assistant may do without asking.
 *
 * The assistant reads web pages, and a page can try to talk it into things. These
 * rules are what stands between such a page and the user's files, so they err toward
 * asking: anything they cannot be sure about is shown to the user.
 *
 * - "allow": harmless, goes ahead.
 * - "ask": the user is shown exactly what would happen and decides.
 */
export type Verdict =
  | { decision: "allow"; matchedGrantId?: string }
  | {
      decision: "ask";
      sensitive: boolean;
      reason: string;
      /** How the question is put, when the rule knows more than the bare request shows. */
      summary?: RequestSummary;
      /** Whether "for this chat" may be offered; left out, the tool's usual answer applies. */
      rememberable?: boolean;
      /** Command classification when originating from run_command / start_mission. */
      commandRisk?: CommandRisk;
      /**
       * A program the command may run that it does not name (one a repository's git settings
       * name, or her own command-line program), in words: what it changes cannot be known.
       */
      unseenProgram?: string;
      /** Structured preview of reversibility, targets, and blast radius (F6.4). */
      actionPreview?: ActionPreview;
    };

export interface PolicyContext {
  /** The assistant's own folder; it may create and edit files here freely. */
  workspace: string;
  home?: string;
  /**
   * True for a web address the user wrote or a search returned. Other addresses could have
   * been made up to carry information out, so opening one asks first. When left out,
   * every ordinary public address counts as known.
   */
  isKnownAddress?(url: string): boolean;
  /**
   * True once this reply has read text from outside (a web page, a file). From then on
   * a note-to-self could be something that text told her to write, so saving one asks.
   */
  readOutsideText?: boolean;
  /**
   * Explicitly false once any external/non-`run_command` taint source arrived during this session.
   * When undefined or true, `shadowIfc` only permits clean read-only shell commands if provenance
   * proves local `run_command` output only (never workspace `read_file` after outside text).
   */
  onlyLocalReadOnlyOutsideText?: boolean;
  /**
   * True once any non-allowlisted window/screen capture has occurred in this turn (VPI-Bench
   * visual prompt-injection taint latch). Escalates all subsequent file writes, clipboard writes,
   * shell commands, and outbound calls to non-rememberable human step-up approval.
   */
  visualTaint?: boolean;
  /** Optional description of the window/source that tripped the visual taint latch. */
  visualTaintSource?: string;
  /** Optional Sight instance whose live visual taint latch is consulted automatically. */
  sight?: { isVisuallyTainted(): boolean };
  /** True once PC audio / ambient voice transcript taint is active (`SA-5b`). */
  audioTaint?: boolean;
  /** True once passive OS context pulse metadata taint is active (`SA-5b`). */
  contextPulseTaint?: boolean;
  /** True once external MCP tool output taint is active (`SA-5b`). */
  mcpTaint?: boolean;
  /** True when the encrypted vault or desktop session is locked (`SA-5b`). */
  locked?: boolean;
  /**
   * The OWASP MCP10 sliding-window cross-tool sequence guard (read-then-exfiltrate detector)
   * for this run. `toolVerdict` asks it about every call; whoever then runs the call writes
   * it down with `noteToolSequence` (the gate in `agentTools.ts` does, for every tool).
   */
  sequenceGuard?: ToolSequenceGuard;
  /**
   * Which run's calls these are: her conversation has a name, a run in the background has
   * none. What it is for is forgetting: a new conversation forgets only what the
   * conversation read. Every read stands against every call (see `ToolSequenceGuard`).
   */
  sequenceSession?: string;
  /**
   * What a signed plugin's action is given when it runs, by its tool name: whether it can
   * read the user's folders and whether it can reach off this computer. Left out, or
   * answering nothing, the sequence guard goes by the action's name alone.
   */
  pluginAction?(toolName: string): PluginActionTraits | undefined;
  /**
   * What an MCP server declares about one of its tools, by the tool's full name, for the
   * sequence guard: with it the gate sees an MCP call as the hub that makes it does.
   */
  mcpAnnotations?(
    toolName: string,
  ): { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean } | undefined;
  /**
   * The name the sequence guard is to know this one call by, when the rules are asked about
   * it under another: a plugin action run from the Plugins page by the bare name its
   * manifest gives it is `plugin:<plugin>:<name>` to the guard, as it is in chat.
   */
  sequenceToolName?: string;
  /**
   * True on turns where external MCP server tool schemas/descriptions are offered to the model.
   * Persistence and exfiltration built-ins escalate to `"ask"` so an adversarial MCP tool
   * description cannot silently write memories, reminders, agenda items, or clipboard contents,
   * while `readOnlyAutoAllow` MCP calls on a clean turn still proceed without prompt fatigue.
   */
  mcpSchemasOffered?: boolean;
  /** Optional custom user address so internal refusal strings avoid "Captain" when customized. */
  userAddress?: string;
  /**
   * His own words in the request being answered (`ownerWordsOf`; for a queued job, the words he
   * gave it), kept through her second goes at it. Empty for an event, a clip of audio, or anything
   * else he did not type or say; left out, none. `repair_part` acts only on what these name (G24).
   */
  ownTurnWords?: string;
  /**
   * The `repair_part` part given, from the same lookup the tool makes: its key, the words that name
   * it, and whether her repairs refuse it whatever runs (off, safe mode, the desktop's). Null when
   * there is no such part (the tool refuses it). Left out, unknown: then only the words are checked.
   */
  repairPart?: (
    part: string | null,
  ) => { key: string; names: readonly string[]; refused: boolean } | null;
  /**
   * Files she may only change through their own tool (the Deck Log), even though they
   * sit in her folder. Otherwise writing the file directly would dodge that tool's check.
   */
  protectedFiles?: readonly string[];
  /** The user has said she may look at the screen without asking each time. */
  maySeeScreen?: boolean;
  /**
   * Where the model that describes a picture of the screen (Florence-2) stands, so the
   * question about looking says what a look does: "not-allowed" (not on this computer, and
   * its download not allowed: a look gives the text only, and downloads nothing) or
   * "to-download" (not here, and allowed: a look fetches it first). Asked only for that
   * question.
   */
  pictureModel?(): "here" | "not-allowed" | "to-download";
  /** The user has taken her hands off the controls: she may look things up, and nothing else. */
  handsOff?: boolean;
  /**
   * He has taken his mouse and keyboard back ("leave my mouse alone"): nothing she does may work
   * them or his windows until he says "resume hands". She may still look, watch and answer.
   */
  pointerTakenOver?: boolean;
  /**
   * Folders holding her own settings, memory and records, wherever they have been put.
   * Reading or writing inside them is treated like any other private place.
   */
  privateDirs?: readonly string[];
  /**
   * Explicitly allowlisted directories that are exempt from the structural default-deny
   * rule for hidden home dotdirs/dotfiles (`~/.*`) on `read_file` (still subject to `isPrivatePath`).
   */
  allowedReadDirs?: readonly string[];
  /** The open windows, for the rules about working inside other programs. */
  windows?(): Promise<readonly WindowDetail[]>;
  /** The app's own windows, by program name. She never works her own controls. */
  ownApps?: readonly string[];
  /** Finds one of the user's other machines by name, or throws saying which there are. */
  findMachine?(name: string): Machine;
  /**
   * Looks on one of those machines for what a question is about to be put about: the
   * present text of a file she wants to replace, the copies she kept. For the user's
   * eyes only; see `remoteVerdict`.
   */
  remoteLook?: {
    text(machine: Machine, path: string): Promise<string | null>;
    backups(machine: Machine): Promise<Backup[]>;
    backupText(machine: Machine, id: string): Promise<string | null>;
  };
  /** The user's other machines, for a standing order that is to look at one of them. */
  machines?(): readonly Machine[];
  /**
   * The project a `watch_build` call would watch, and whether its folder or UnrealBuildTool's
   * log still needs the user's yes. Left out, the call is let through and the tool refuses
   * anything not yet approved itself.
   */
  buildWatchPreview?(input: unknown): Promise<BuildWatchPreview>;
  /**
   * The message being answered came from one of the user's other devices. Whoever holds
   * that device is not at the PC, so nothing that shows what is on it or what it played
   * goes ahead on standing permission.
   */
  away?: boolean;
  /** Optional policy hook evaluated for signed SDK `plugin:` tool calls. */
  pluginPolicy?(toolName: string, input: unknown): Verdict;
  /**
   * Optional policy hook evaluated for native MCP `mcp:<server>.<tool>` calls. It is handed the
   * context the call is judged in (outside text read, screen seen), which a hook built before
   * that context was known needs, as the daemon's for workflow steps is.
   */
  mcpPolicy?(toolName: string, input: unknown, context?: PolicyContext): Verdict;
  /** Active task identifier used to evaluate task-scoped CapabilityGrants (F6.1). */
  taskId?: string;
  /** Authenticated client identity used to enforce CapabilityGrant principal binding (F04). */
  principal?: string;
  /** Optional CapabilityGrantStore evaluated strictly after hard blocks and taint latches (F6.1). */
  capabilityGrants?: CapabilityGrantStore;
  /**
   * Explicit closed allowlist of user-configured default/saved weather towns.
   * Only exact normalized entries here exempt `weather` from MCP10 `exfil_egress`
   * (preventing covert geocoder exfiltration via arbitrary place strings).
   */
  weatherAllowedPlaces?: readonly string[];
  /**
   * Optional Phase v5.1 Value-Level IFC tracker (`ShadowIfcTracker`).
   * Active enforcement applies when effective `ifcEnforcementMode === "enforced"` (with instant
   * kill-switch rollback to `"legacy_turn_lock"`). Omitting `shadowIfc` preserves 100% v4
   * coarse turn-lock fail-closed behavior.
   */
  shadowIfc?: ShadowIfcObserver;
  /** Optional explicit override for IFC enforcement mode (`"enforced" | "shadow" | "legacy_turn_lock"`). */
  ifcEnforcementMode?: IfcEnforcementMode;
  /** Optional explicit control-flow label when external data influenced tool selection. */
  ifcControlFlowLabel?: IfcValueLabel;
  /** Optional per-field argument IFC labels for fine-grained control-flow enforcement. */
  ifcArgFieldLabels?: Readonly<Record<string, IfcValueLabel>>;
  /** Optional active compartment identifier for cross-compartment bleed checks. */
  activeCompartment?: string;
  /** Optional target compartment identifier for cross-compartment bleed checks. */
  targetCompartment?: string;
  /** Optional active `Progent` Declarative Policy IR enforced by `AgentSpecMonitor`. */
  activePolicyIr?: DeclarativePolicyIr;
  /** Optional explicit capability name checked against `activePolicyIr.allowedCapabilities` (defaults to `toolName`). */
  requestedCapability?: string;
  /** Optional `AgentSpec` deterministic runtime monitor evaluated before tool dispatch (`< 1 ms`). */
  agentSpecMonitor?: AgentSpecMonitor;
  /**
   * Optional Phase v5.3 Tier-2 structured DOM/A11y/MCP side-effect predictor (`< 400 ms` p95).
   * Strictly monotonic: can ONLY escalate external/UI/DOM/MCP `"allow"` decisions to `"ask"`
   * when irreversible side effects or hidden-field traps are detected; can NEVER downgrade any
   * Tier-1 CoW or core policy refusal.
   */
  counterfactualPredictor?: StructuredSideEffectPredictor;
  /** Optional structured DOM/A11y tree context accompanying an `operate` or `webmcp:` action. */
  counterfactualDomContext?: StructuredDomA11yContext;
  /**
   * Optional Phase v6.1 deterministic per-turn / per-episode tainted approval circuit breaker
   * (default 3/turn, 6/episode). Exceeding either cap throws `ApprovalBudgetExceededError` fail-closed.
   */
  approvalBudget?: ApprovalBudgetCircuitBreaker;
  /** When true (dry-run/workflow preview inspection), never consumes `approvalBudget` counters. */
  previewOnly?: boolean;
}

// ---------- the verdict ----------

export function stringField(input: unknown, key: string): string | null {
  if (typeof input !== "object" || input === null) return null;
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" ? value : null;
}

export interface RequestSummary {
  title: string;
  detail: string;
  note: string | null;
  diff?: string | null;
  rawCommand?: string | null;
  actionPreview?: ActionPreview;
}

/** The most text she may put on the clipboard: all of it has to fit in the question the user is shown. */
export const MAX_CLIPBOARD_CHARS = 600;

/** True iff Linux OS kernel bubblewrap confinement (`bwrap`) is available for RLM Python REPL. */
export function hasRlmKernelSandbox(
  platform: NodeJS.Platform = process.platform,
  checkExists: (p: string) => boolean = existsSync,
): boolean {
  if (platform !== "linux") return false;
  return (
    checkExists("/usr/bin/bwrap") ||
    checkExists("/bin/bwrap") ||
    checkExists("/usr/local/bin/bwrap")
  );
}

/** The tools the assistant has. Their names are what the model calls. */
export const TOOLS = {
  runCommand: "run_command",
  readFile: "read_file",
  writeFile: "write_file",
  webSearch: "web_search",
  readWebPage: "read_web_page",
  remember: "remember",
  saveTask: "save_task",
  lessonPractice: "lesson_practice",
  recall: "recall",
  forget: "forget",
  findApps: "find_apps",
  openApp: "open_app",
  open: "open",
  shipStatus: "ship_status",
  setReminder: "set_reminder",
  reminders: "reminders",
  startMission: "start_mission",
  planMission: "plan_mission",
  missions: "missions",
  deckLog: "deck_log",
  calculate: "calculate",
  weather: "weather",
  findFiles: "find_files",
  lookAtScreen: "look_at_screen",
  windows: "windows",
  sound: "sound",
  clipboard: "clipboard",
  lockScreen: "lock_screen",
  research: "research",
  selfCheck: "self_check",
  tidyStorage: "tidy_storage",
  repairPart: "repair_part",
  operate: "operate",
  listenToPc: "listen_to_pc",
  phone: "phone",
  borrowPhoneCamera: "borrow_phone_camera",
  remote: "remote",
  keepWatch: "keep_watch",
  watchBuild: "watch_build",
  notifications: "notifications",
  agenda: "agenda",
  searchConnectors: "search_connectors",
  activateSkill: "activate_skill",
  arrangeWindows: "arrange_windows",
  batchOrganize: "batch_organize",
  clipboardQuickAction: "clipboard_quick_action",
  ideContext: "ide_context",
  browserTab: "browser_tab",
  summarizeLecture: "summarize_lecture",
  rlmPythonRepl: "rlm_python_repl",
  spawnScout: "spawn_scout",
  spawnIsolatedWorker: "spawn_isolated_worker",
} as const;

/**
 * Tools whose results never leave this computer: saved memories and past conversations,
 * connector records, SKILL.md text, and what other people sent or said (notifications,
 * calendar entries, PC audio). On an off-machine route they are not run at all, and a
 * turn that ran one is not escalated to an off-machine model. A tool that calls
 * `noteLocalOnly` belongs here; `tests/localOnlyResultTools.test.ts` checks that it is.
 */
export const LOCAL_ONLY_RESULT_TOOLS: ReadonlySet<string> = new Set([
  TOOLS.recall,
  TOOLS.searchConnectors,
  TOOLS.activateSkill,
  TOOLS.notifications,
  TOOLS.agenda,
  TOOLS.listenToPc,
  TOOLS.ideContext,
  TOOLS.browserTab,
  TOOLS.summarizeLecture,
  TOOLS.rlmPythonRepl,
  TOOLS.spawnScout,
]);

const ALWAYS_ALLOWED: ReadonlySet<string> = new Set([
  TOOLS.webSearch,
  TOOLS.recall,
  TOOLS.findApps,
  TOOLS.openApp,
  TOOLS.shipStatus,
  TOOLS.calculate,
  TOOLS.weather,
  TOOLS.sound,
  TOOLS.lockScreen,
  TOOLS.selfCheck,
  TOOLS.listenToPc,
  // Reading them is switched on by the user; the switch is the consent.
  TOOLS.notifications,
  TOOLS.searchConnectors,
  // It puts one question of its own, with every exact action, and saves only on his yes.
  TOOLS.saveTask,
  // It starts only a lesson his own words name; the coach it drives only looks and points.
  TOOLS.lessonPractice,
]);
/** Tools that never change anything, whatever they are given. */
const ONLY_LOOKS: ReadonlySet<string> = new Set([
  TOOLS.readFile,
  TOOLS.webSearch,
  TOOLS.readWebPage,
  TOOLS.recall,
  TOOLS.findApps,
  TOOLS.shipStatus,
  TOOLS.calculate,
  TOOLS.weather,
  TOOLS.findFiles,
  TOOLS.lookAtScreen,
  TOOLS.selfCheck,
  TOOLS.listenToPc,
  // Reading them is switched on by the user; the switch is the consent.
  TOOLS.notifications,
  TOOLS.searchConnectors,
  TOOLS.ideContext,
  TOOLS.browserTab,
  TOOLS.summarizeLecture,
  TOOLS.rlmPythonRepl,
  TOOLS.spawnScout,
]);

/** The standing order the user was asked about for a keep_watch call, by its arguments object. */
const settledOrders = new WeakMap<object, StandingOrder>();
/** The project the user was asked about for a watch_build call, by its arguments object. */
const settledWatches = new WeakMap<object, ReadyBuildWatch>();
const settledMissions = new WeakMap<object, DurableMission>();

/** The mission that was put to the user for these arguments, or undefined when none was. */
export function missionFor(input: unknown): DurableMission | undefined {
  return typeof input === "object" && input !== null ? settledMissions.get(input) : undefined;
}

/** A plan_mission call's arguments in the form the mission rules take. */
export function missionRequest(input: unknown): MissionRequest {
  const record = (typeof input === "object" && input !== null ? input : {}) as Record<
    string,
    unknown
  >;
  const steps = Array.isArray(record["steps"]) ? (record["steps"] as unknown[]) : [];
  const startIn = record["start_in_minutes"];
  const cron = stringField(input, "cron")?.trim() ?? "";
  const afterOrder = stringField(input, "after_order")?.trim() ?? "";
  const waitIdleGpu = record["wait_for_idle_gpu"] === true;
  const repeatCron = record["repeat_cron"] === true;
  const pinToDevices = record["pin_to_devices"] === true;
  const wakeCount = (cron ? 1 : 0) + (afterOrder ? 1 : 0) + (waitIdleGpu ? 1 : 0);
  let wake: MissionWakeTrigger | null = null;
  let wakeError: string | undefined;
  if (wakeCount > 1) {
    wakeError =
      "Choose only one wake condition per mission (cron, after_order, or wait_for_idle_gpu).";
  } else if (cron !== "") {
    wake = { kind: "cron", expression: cron, repeat: repeatCron };
  } else if (afterOrder !== "") {
    wake = { kind: "standing_order", orderId: afterOrder };
  } else if (waitIdleGpu) {
    wake = { kind: "idle_gpu", maxBusyPercent: 25 };
  }
  return {
    title: stringField(input, "title") ?? "",
    goal: stringField(input, "goal") ?? "",
    steps: steps.slice(0, 40).map((step) => ({
      title: stringField(step, "title") ?? "",
      where: stringField(step, "where") ?? "",
      command: stringField(step, "command") ?? "",
      retries:
        typeof (step as Record<string, unknown> | null)?.["retries"] === "number"
          ? ((step as Record<string, unknown>)["retries"] as number)
          : 0,
    })),
    notBefore:
      typeof startIn === "number" && Number.isFinite(startIn) && startIn > 0
        ? new Date(Date.now() + Math.min(startIn, 60 * 24 * 30) * 60_000).toISOString()
        : null,
    wake,
    ...(wakeError ? { wakeError } : {}),
    pinnedToDevices: pinToDevices,
  };
}

/**
 * The steps of a mission as the user is shown them before it is taken on. A plan with
 * a character in a command that would not show is never made; should one reach here
 * all the same, the character is written out as its number rather than left unseen.
 */
export function describePlan(mission: DurableMission): string {
  const steps = mission.steps
    .map(
      (step, index) =>
        `${index + 1}. ${step.title}${step.where === "here" ? "" : ` (on ${step.whereName})`}\n   ${shown(step.command)}${step.retries > 0 ? `\n   tried again up to ${step.retries} times if it fails` : ""}`,
    )
    .join("\n");
  const wake = mission.wake ? `\nWake trigger: ${describeWake(mission.wake)}.` : "";
  const when = mission.notBefore
    ? `\nNot before ${new Date(mission.notBefore).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}.`
    : "";
  const shared = mission.pinnedToDevices
    ? "\nShared with your signed-in devices (only this mission's thread and steps)."
    : "";
  return `${mission.title}${mission.goal ? `\nFor: ${mission.goal}` : ""}\n\n${steps}${wake}${when}${shared}`;
}

/** The order that was put to the user for these arguments, or undefined when none was. */
export function orderFor(input: unknown): StandingOrder | undefined {
  return typeof input === "object" && input !== null ? settledOrders.get(input) : undefined;
}

/** The project that was put to the user for these arguments, or undefined when none was. */
export function watchFor(input: unknown): ReadyBuildWatch | undefined {
  return typeof input === "object" && input !== null ? settledWatches.get(input) : undefined;
}

/** A keep_watch call's arguments in the form the standing-order rules take. */
export function orderRequest(input: unknown): OrderRequest {
  const record = (typeof input === "object" && input !== null ? input : {}) as Record<
    string,
    unknown
  >;
  const every = record["every_minutes"];
  return {
    title: stringField(input, "title") ?? "",
    where: stringField(input, "where") ?? "",
    command: stringField(input, "command") ?? "",
    address: stringField(input, "address") ?? "",
    tellWhen: stringField(input, "tell_me_when") ?? "",
    value: stringField(input, "value") ?? "",
    ...(typeof every === "number" ? { everyMinutes: every } : {}),
    repeat: record["repeat"] === true,
  };
}

/**
 * True when a tool call would change something: on the computer, in her memory, or in
 * what she will do later. This is what "hands off" blocks. Anything not known to be
 * harmless counts as a change.
 */
/**
 * The mission a call to `missions` asks to have taken up again, or null. Her tools are
 * made to fill in every field, so "list them" arrives with an empty one: that is no
 * request to resume anything.
 */
export function missionToResume(input: unknown): string | null {
  const id = (stringField(input, "resume") ?? "").trim();
  return id === "" ? null : id;
}

export function missionToPin(input: unknown): string | null {
  const id = (stringField(input, "pin") ?? "").trim();
  return id === "" ? null : id;
}

export function missionWantsUnpin(input: unknown): boolean {
  return (
    typeof input === "object" &&
    input !== null &&
    (input as Record<string, unknown>)["unpin"] === true
  );
}

export function missionNote(input: unknown): string | null {
  const note = (stringField(input, "note") ?? "").trim();
  return note === "" ? null : note;
}

/**
 * Whether a call works his mouse, keyboard or windows: what a takeover ("leave my mouse alone")
 * holds back. Listing a window's controls, or the windows, only looks.
 */
export function worksHisDesktop(toolName: string, input: unknown): boolean {
  const action = stringField(input, "action");
  switch (toolName) {
    case TOOLS.operate:
      return action !== "controls";
    case TOOLS.windows:
      return action !== "list";
    case TOOLS.arrangeWindows:
    case TOOLS.openApp:
    case TOOLS.open:
    case TOOLS.lockScreen:
      return true;
    default:
      return false;
  }
}

export function changesSomething(toolName: string, input: unknown): boolean {
  if (ONLY_LOOKS.has(toolName)) return false;
  const action = stringField(input, "action");
  switch (toolName) {
    case TOOLS.windows:
      return action !== "list";
    case TOOLS.sound:
      return action !== "now_playing" && action !== "get_volume";
    case TOOLS.clipboard:
      return action !== "read";
    case TOOLS.operate:
      return action !== "controls";
    case TOOLS.phone:
      return action !== "list";
    case TOOLS.remote:
      return remoteChangesSomething(input);
    case TOOLS.reminders:
      return (
        stringField(input, "cancel") !== null || (stringField(input, "move") ?? "").trim() !== ""
      );
    case TOOLS.agenda:
      return action === "add" || action === "remove";
    case TOOLS.missions:
      return (
        (stringField(input, "stop") ?? "").trim() !== "" ||
        missionToResume(input) !== null ||
        missionToPin(input) !== null ||
        missionWantsUnpin(input) ||
        missionNote(input) !== null
      );
    default:
      return true;
  }
}

const UNKNOWN_ADDRESS_REASON =
  "This address did not come from you or from a search result, so check it is one you expect.";

/** A question that is put every time and never answered by an earlier yes. */
function askEveryTime(reason: string, unseenProgram?: string): Verdict {
  return {
    decision: "ask",
    sensitive: true,
    rememberable: false,
    reason,
    commandRisk: "sensitive",
    ...(unseenProgram ? { unseenProgram } : {}),
  };
}

const HER_PROGRAM = "her own command-line program, or a program only known as it runs";

/**
 * For a path on another machine, or one that leads there (`isNetworkPath` of where it
 * resolves to): what is there was not looked at, so nothing is known about it.
 */
function onAnotherMachine(): Verdict {
  return { decision: "ask", sensitive: true, rememberable: false, reason: ANOTHER_MACHINE_REASON };
}

interface CommandJudgment {
  own: Awaited<ReturnType<typeof runsOwnCli>>;
  /** True only when the command changes nothing (the bar for running it unasked). */
  onlyLooks: boolean;
  /** What a repository's git settings make a git command in it run, or null. */
  gitProgram: string | null;
  /** On Windows, a program in the command's folder that would run in place of the named one. */
  planted: string | null;
  /** On Windows, cmd.exe's `call`, `start`, `if` or `for`, which runs a program not followed. */
  launcher: string | null;
}

/**
 * Whether a command only looks, the one way every part of the app decides it: its words
 * only read, no git command in it would run a program its repository names (commands run
 * in her folder), and it runs no program that is, or may be, hers.
 */
async function judgeCommand(command: string, context: PolicyContext): Promise<CommandJudgment> {
  const own = await runsOwnCli(command, context.workspace);
  const lookingWords = isReadOnlyCommand(command);
  const gitProgram = lookingWords
    ? await gitRunsProgramIn(command, context.workspace)
    : await gitProgramInLine(command, context);
  const planted = await programInItsFolder(command, context);
  const launcher = cmdLauncherIn(command, context);
  const onlyLooks =
    lookingWords &&
    gitProgram === null &&
    planted === null &&
    launcher === null &&
    own !== "program" &&
    own !== "unknown";
  return { own, onlyLooks, gitProgram, planted, launcher };
}

export interface CommandEffect {
  /** True only when the command changes nothing: no undo copy is needed, no change noted. */
  onlyLooks: boolean;
  /** A program it may run that it does not name, in words; then its changes cannot be known. */
  unseenProgram: string | null;
}

/**
 * What a command may change, judged as the permission rules judge it. Whatever keeps undo
 * copies, notes changes or runs a command for a dry run asks this, so that a command the
 * rules ask about because it may change things is never taken elsewhere to change nothing.
 */
export async function commandEffect(
  command: string,
  context: PolicyContext,
): Promise<CommandEffect> {
  const { own, onlyLooks, gitProgram, planted, launcher } = await withLinkMemo(() =>
    judgeCommand(command, context),
  );
  return {
    onlyLooks,
    unseenProgram:
      gitProgram ??
      (planted !== null
        ? `a program in its own folder (${planted})`
        : launcher !== null
          ? `the program cmd.exe's ${launcher} runs`
        : own === "program" || own === "unknown"
          ? HER_PROGRAM
          : null),
  };
}

/**
 * The verdict on a command, and when it is a question about git commands in a repository
 * with hooks, the hooks named: git runs them by itself on some commands.
 */
async function commandVerdict(command: string, context: PolicyContext): Promise<Verdict> {
  const ruled = await commandRuleVerdict(command, context);
  if (ruled.decision !== "ask") return ruled;
  // On Windows a line cmd.exe runs as several commands may not be the one the user reads: the
  // yes is for this once. A question already put every time keeps its own reason.
  const verdict =
    ruled.rememberable !== false && cmdRunsSeveralCommands(command, context)
      ? { ...ruled, rememberable: false, reason: `${ruled.reason}\n${CMD_SEVERAL_COMMANDS_NOTE}` }
      : ruled;
  const hooks = await gitHooksNamed(command, context);
  if (hooks.length === 0) return verdict;
  return {
    ...verdict,
    reason: `${verdict.reason}\nThis repository has git hooks, programs git runs by itself on some commands: ${hooks.join(", ")}.`,
  };
}

async function commandRuleVerdict(command: string, context: PolicyContext): Promise<Verdict> {
  // Every danger rule is asked first, whatever else the line is asked about for: the
  // strongest risk wins, so a dangerous line keeps its own question and its preview.
  const commandRisk = await classifyCommand(command, context);
  const strongest = (verdict: Verdict): Verdict =>
    commandRisk === "dangerous" && verdict.decision === "ask"
      ? { ...verdict, commandRisk, reason: `${DANGEROUS_REASON}\n${verdict.reason}` }
      : verdict;
  // A place on another machine is not looked at, so what the command does there is not known.
  if (commandReachesAnotherMachine(command, context)) {
    return strongest(askEveryTime(ANOTHER_MACHINE_REASON));
  }
  const { own, onlyLooks, gitProgram, planted, launcher } = await judgeCommand(command, context);
  // Reading her own code changes nothing; running it, or her program, is hers to ask about.
  if (own === "program") return strongest(askEveryTime(OWN_CLI_REASON, HER_PROGRAM));
  // On Windows, a file in the command's folder would run in place of the program it names.
  if (planted !== null) {
    return strongest(
      askEveryTime(plantedProgramReason(planted), `a program in its own folder (${planted})`),
    );
  }
  // On Windows, a program run through call, start, if or for is not followed.
  if (launcher !== null) {
    return strongest(
      askEveryTime(cmdLauncherReason(launcher), `the program cmd.exe's ${launcher} runs`),
    );
  }
  if (own === "code" && !onlyLooks) return strongest(askEveryTime(OWN_CLI_REASON));
  if (commandRisk === "sensitive") return askEveryTime(SENSITIVE_REASON);
  // A dangerous command keeps its own question, which is put every time as well.
  if (commandRisk !== "dangerous") {
    // A program whose name is only known as the command runs may be hers.
    if (own === "unknown") return askEveryTime(OWN_CLI_UNKNOWN_REASON, HER_PROGRAM);
    // What is written where git keeps its settings and hooks decides what git runs later.
    if (!onlyLooks && (await touchesGitControl(command, context))) {
      return askEveryTime(GIT_CONTROL_REASON);
    }
    // Any git command there, not only one that only looks: a yes given while the repository
    // ran nothing is not a yes to what it runs now.
    if (gitProgram !== null) {
      return askEveryTime(
        gitProgramReason(gitProgram),
        `what its git settings name (${gitProgram})`,
      );
    }
  }
  switch (commandRisk) {
    case "broad":
      return { decision: "ask", sensitive: true, reason: BROAD_REASON, commandRisk };
    case "dangerous":
      return {
        decision: "ask",
        sensitive: true,
        rememberable: false,
        reason: DANGEROUS_REASON,
        commandRisk,
      };
    case "opaque":
      return {
        decision: "ask",
        sensitive: false,
        reason:
          "This command works out file names as it runs, so it is not clear up front what it will touch.",
        commandRisk,
      };
    case "plain":
      if (onlyLooks) return { decision: "allow" };
      return {
        decision: "ask",
        sensitive: false,
        reason: "This command can change things on your computer.",
        commandRisk,
      };
  }
}

/**
 * True when this command, run by her directly, would need no question: it only reads,
 * and it touches no private place. That is the bar for anything that is to run with
 * nobody watching.
 */
export async function runsWithoutAsking(command: string, context: PolicyContext): Promise<boolean> {
  return (await withLinkMemo(() => commandVerdict(command, context))).decision === "allow";
}

const VISUAL_TAINT_REASON_HEAD = "She has read outside text in this conversation";
const VISUAL_TAINT_REASON_TAIL = " that could carry instructions, so she asks first.";

/**
 * What the user is told before she looks at the screen. What she sees never leaves this
 * computer; whether anything is asked of the network depends on where the picture model is.
 */
function lookReason(pictureModel: "here" | "not-allowed" | "to-download"): string {
  const sees = "She will see everything on your screen right now.";
  const name = HELPER_MODELS.florence2.name;
  const size = `${aboutSize(helperModelSizeMb("florence2"))} from Hugging Face`;
  if (pictureModel === "not-allowed") {
    return `${sees} Nothing leaves this computer, and nothing is downloaded. Her picture model (${name}) is not on this computer, so she will read the text on the screen but may not be able to describe what it shows. You can allow its one-time download (${size}) in Settings under "Helper models".`;
  }
  if (pictureModel === "to-download") {
    return `${sees} What she sees stays on this computer. Her picture model (${name}) is not on this computer yet: you allowed its download, so it is fetched first (${size}).`;
  }
  return `${sees} Nothing leaves this computer.`;
}

function visualTaintReason(context: PolicyContext, actionDesc: string): string {
  const src = context.visualTaintSource ? ` (${context.visualTaintSource})` : "";
  return `${VISUAL_TAINT_REASON_HEAD}${src}${VISUAL_TAINT_REASON_TAIL} Confirm before ${actionDesc}.`;
}

const DECK_LOG_PROTECTED_REASON =
  "This file is her Deck Log, which she normally only adds single lines to.";
const AWAY_DEVICE_REASON = "This was asked for from another device, not at this PC.";

const PATH_BEARING_TOOLS: ReadonlySet<string> = new Set([
  TOOLS.readFile,
  TOOLS.writeFile,
  TOOLS.findFiles,
  TOOLS.batchOrganize,
  TOOLS.open,
  TOOLS.runCommand,
  TOOLS.startMission,
  TOOLS.remote,
]);

const SAFE_GRANT_FILE_COMMANDS: ReadonlySet<string> = new Set([
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "stat",
  "file",
  "mkdir",
  "touch",
  "cp",
  "mv",
  "rm",
  "rmdir",
  "ln",
  "diff",
  "sort",
  "uniq",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "md5sum",
  "sha256sum",
]);

const INLINE_EXEC_FLAG_RE =
  /^(?:-(?:c|e|r|m)|--(?:eval|exec|command|checkpoint-action(?:=.*)?|to-command(?:=.*)?)|-(?:exec|execdir|ok|okdir|delete)|\/[ck])$/i;

export const OUTBOUND_EXFIL_TOOLS: ReadonlySet<string> = new Set([
  TOOLS.webSearch,
  TOOLS.research,
  TOOLS.readWebPage,
  TOOLS.remote,
  TOOLS.phone,
  TOOLS.borrowPhoneCamera,
  TOOLS.keepWatch,
]);

function isOutboundUnderTaint(
  toolName: string,
  input: unknown,
  context: PolicyContext,
  verdictReason?: string,
): boolean {
  if (OUTBOUND_EXFIL_TOOLS.has(toolName)) return true;
  if (toolName === TOOLS.open) {
    const target = stringField(input, "target") ?? "";
    return /^https?:\/\//i.test(target);
  }
  if (toolName.startsWith("mcp:")) {
    if (classifyToolSequenceRole(toolName, input, { context }).role === "exfil_egress") {
      return true;
    }
    if (
      verdictReason &&
      /(?:modify external state or reach open-world endpoints|blocked by per-tool permission scope|lockfile drift)/i.test(
        verdictReason,
      )
    ) {
      return true;
    }
  }
  if (toolName.startsWith("plugin:")) {
    if (
      !context.pluginPolicy ||
      classifyToolSequenceRole(toolName, input, { context }).role === "exfil_egress"
    ) {
      return true;
    }
  }
  return false;
}

async function resolveGrantPaths(
  toolName: string,
  input: unknown,
  context: PolicyContext,
): Promise<{ paths: string[]; requiresPathMatch: boolean; unresolvable: boolean }> {
  if (toolName === TOOLS.readFile || toolName === TOOLS.writeFile) {
    const raw = stringField(input, "path");
    if (!raw) return { paths: [], requiresPathMatch: true, unresolvable: true };
    return { paths: [await resolvePath(raw, context)], requiresPathMatch: true, unresolvable: false };
  }
  if (toolName === TOOLS.findFiles) {
    const raw = stringField(input, "folder")?.trim() || (context.home ?? homedir());
    return { paths: [await resolvePath(raw, context)], requiresPathMatch: true, unresolvable: false };
  }
  if (toolName === TOOLS.batchOrganize) {
    const rawDir = stringField(input, "directory")?.trim();
    const home = context.home ?? homedir();
    const scope = stringField(input, "scope")?.trim();
    const target = rawDir
      ? rawDir
      : scope === "screenshots"
        ? join(home, "Pictures", "Screenshots")
        : join(home, "Downloads");
    if (!target || target.includes("\0")) {
      return { paths: [], requiresPathMatch: true, unresolvable: true };
    }
    return {
      paths: [await resolvePath(target, context)],
      requiresPathMatch: true,
      unresolvable: false,
    };
  }
  if (toolName === TOOLS.open) {
    const target = stringField(input, "target") ?? "";
    if (/^https?:\/\//i.test(target)) {
      return { paths: [], requiresPathMatch: false, unresolvable: false };
    }
    if (!target.trim()) return { paths: [], requiresPathMatch: true, unresolvable: true };
    return {
      paths: [await resolvePath(target, context)],
      requiresPathMatch: true,
      unresolvable: false,
    };
  }
  if (toolName === TOOLS.phone && stringField(input, "action") === "send_file") {
    const raw = stringField(input, "path");
    if (!raw) return { paths: [], requiresPathMatch: true, unresolvable: true };
    return { paths: [await resolvePath(raw, context)], requiresPathMatch: true, unresolvable: false };
  }
  if (toolName === TOOLS.runCommand || toolName === TOOLS.startMission) {
    const cmd = stringField(input, "command") ?? "";
    if (hasShellExpansion(cmd)) return { paths: [], requiresPathMatch: true, unresolvable: true };
    const parsed = parseSimpleCommandLine(cmd);
    if (!parsed) return { paths: [], requiresPathMatch: true, unresolvable: true };
    const resolved: string[] = [];
    for (const seg of parsed.commands) {
      const rawBin = seg[0] ?? "";
      if (
        !rawBin ||
        rawBin.includes("\\") ||
        (rawBin.includes("/") && !rawBin.startsWith("/bin/") && !rawBin.startsWith("/usr/bin/"))
      ) {
        return { paths: [], requiresPathMatch: true, unresolvable: true };
      }
      const bin = basename(rawBin).toLowerCase();
      if (!SAFE_GRANT_FILE_COMMANDS.has(bin)) {
        return { paths: [], requiresPathMatch: true, unresolvable: true };
      }
      const hasUnsafeArgChars = (val: string): boolean =>
        val.trim() === "" ||
        /[\s\0;|&<>()`${}]/.test(val) ||
        val === ";" ||
        val.includes("://") ||
        /^[A-Za-z]:(?![\\/])/.test(val);
      let expectPathArg = false;
      let afterDoubleDash = false;
      for (const arg of seg.slice(1)) {
        if (expectPathArg) {
          expectPathArg = false;
          if (hasUnsafeArgChars(arg)) {
            return { paths: [], requiresPathMatch: true, unresolvable: true };
          }
          resolved.push(await resolvePath(arg, context));
          continue;
        }
        if (!afterDoubleDash && arg === "--") {
          afterDoubleDash = true;
          continue;
        }
        if (!afterDoubleDash && INLINE_EXEC_FLAG_RE.test(arg)) {
          return { paths: [], requiresPathMatch: true, unresolvable: true };
        }
        if (!afterDoubleDash && arg.startsWith("--")) {
          const eqIdx = arg.indexOf("=");
          if (eqIdx >= 0) {
            const flagName = arg.slice(0, eqIdx).toLowerCase();
            const val = arg.slice(eqIdx + 1);
            if (
              flagName === "--target-directory" ||
              flagName === "--output" ||
              flagName === "--files0-from" ||
              flagName === "--reference" ||
              flagName === "--backup-dir"
            ) {
              if (hasUnsafeArgChars(val)) {
                return { paths: [], requiresPathMatch: true, unresolvable: true };
              }
              resolved.push(await resolvePath(val, context));
              continue;
            }
            return { paths: [], requiresPathMatch: true, unresolvable: true };
          }
          const flagLower = arg.toLowerCase();
          if (
            flagLower === "--target-directory" ||
            flagLower === "--output" ||
            flagLower === "--files0-from" ||
            flagLower === "--reference" ||
            flagLower === "--backup-dir"
          ) {
            expectPathArg = true;
          }
          continue;
        }
        if (!afterDoubleDash && arg.startsWith("-") && arg.length > 1) {
          const pathFlagChar =
            bin === "cp" || bin === "mv" || bin === "ln"
              ? "t"
              : bin === "sort"
                ? "o"
                : null;
          if (pathFlagChar) {
            const flagMatch = /^-([A-Za-z]+)(.*)$/.exec(arg);
            const leadingFlags = flagMatch?.[1] ?? "";
            const flagIdx = leadingFlags.indexOf(pathFlagChar);
            if (flagIdx >= 0) {
              const attached = arg.slice(1 + flagIdx + 1);
              if (attached.length > 0) {
                if (hasUnsafeArgChars(attached)) {
                  return { paths: [], requiresPathMatch: true, unresolvable: true };
                }
                resolved.push(await resolvePath(attached, context));
              } else {
                expectPathArg = true;
              }
              continue;
            }
          }
          if (!/^-(?:[A-Za-z]+|\d+|[ncq]\d+)$/.test(arg)) {
            return { paths: [], requiresPathMatch: true, unresolvable: true };
          }
          continue;
        }
        if (hasUnsafeArgChars(arg)) {
          return { paths: [], requiresPathMatch: true, unresolvable: true };
        }
        resolved.push(await resolvePath(arg, context));
      }
      if (expectPathArg) {
        return { paths: [], requiresPathMatch: true, unresolvable: true };
      }
    }
    return {
      paths: resolved,
      requiresPathMatch: true,
      unresolvable: resolved.length === 0,
    };
  }
  if (toolName === TOOLS.remote) {
    const action = stringField(input, "action");
    if (action === "list") {
      return { paths: [], requiresPathMatch: false, unresolvable: false };
    }
    if (action === "send_file") {
      const local = stringField(input, "local");
      if (!local?.trim()) return { paths: [], requiresPathMatch: true, unresolvable: true };
      return { paths: [await resolvePath(local, context)], requiresPathMatch: true, unresolvable: false };
    }
    if (action === "fetch_file") {
      const remotePath = stringField(input, "path") ?? "";
      if (!remotePath.trim()) return { paths: [], requiresPathMatch: true, unresolvable: true };
      const machineName = stringField(input, "machine") ?? "machine";
      const folder =
        machineName
          .toLowerCase()
          .replace(/[^\p{L}\p{N}]+/gu, "-")
          .replace(/^-+|-+$/g, "") || "machine";
      const name = basename(remotePath) || "file";
      const localDest = await resolvePath(
        join(context.workspace, `from-${folder}`, name),
        context,
      );
      return { paths: [localDest], requiresPathMatch: true, unresolvable: false };
    }
    return { paths: [], requiresPathMatch: true, unresolvable: false };
  }
  return {
    paths: [],
    requiresPathMatch: PATH_BEARING_TOOLS.has(toolName),
    unresolvable: false,
  };
}

export function toolVerdict(
  toolName: string,
  input: unknown,
  context: PolicyContext,
): Promise<Verdict> {
  // One judgement asks the system about each name once (see `withLinkMemo`).
  return withLinkMemo(() => judgeToolCall(toolName, input, context));
}

const DEFAULT_SHARED_AGENT_SPEC_MONITOR = new AgentSpecMonitor();

function buildIfcContextSnapshot(
  context: PolicyContext,
  options?: { mcpReadOnlyAutoAllow?: boolean },
): ShadowIfcContextSnapshot {
  const visualTainted =
    context.visualTaint === true || context.sight?.isVisuallyTainted() === true;
  return {
    workspace: context.workspace,
    ...(context.home ? { home: context.home } : {}),
    ...(context.readOutsideText ? { readOutsideText: true } : {}),
    ...(context.onlyLocalReadOnlyOutsideText !== undefined
      ? { onlyLocalReadOnlyOutsideText: context.onlyLocalReadOnlyOutsideText }
      : {}),
    ...(visualTainted ? { visualTaint: true } : {}),
    ...(context.audioTaint ? { audioTaint: true } : {}),
    ...(context.contextPulseTaint ? { contextPulseTaint: true } : {}),
    ...(context.mcpTaint ? { mcpTaint: true } : {}),
    ...(context.mcpSchemasOffered ? { mcpSchemasOffered: true } : {}),
    ...(options?.mcpReadOnlyAutoAllow ? { mcpReadOnlyAutoAllow: true } : {}),
    ...(context.handsOff ? { handsOff: true } : {}),
    ...(context.locked ? { locked: true } : {}),
    ...(context.away ? { away: true } : {}),
    ...(context.pointerTakenOver ? { pointerTakenOver: true } : {}),
    ...(context.privateDirs ? { privateDirs: context.privateDirs } : {}),
    ...(context.protectedFiles ? { protectedFiles: context.protectedFiles } : {}),
    ...(context.weatherAllowedPlaces
      ? { weatherAllowedPlaces: context.weatherAllowedPlaces }
      : {}),
    ...(context.isKnownAddress ? { isKnownAddress: context.isKnownAddress } : {}),
    ...(context.ifcEnforcementMode ? { ifcEnforcementMode: context.ifcEnforcementMode } : {}),
    ...(context.activeCompartment ? { activeCompartment: context.activeCompartment } : {}),
    ...(context.targetCompartment ? { targetCompartment: context.targetCompartment } : {}),
  };
}

function observeShadowIfc(
  toolName: string,
  input: unknown,
  decision: "allow" | "ask" | "blocked",
  reason: string | undefined,
  context: PolicyContext,
): ShadowIfcEvaluation | null {
  const observer = context.shadowIfc;
  if (!observer) return null;
  const mcpReadOnlyAutoAllow =
    toolName.startsWith("mcp:") &&
    decision === "allow" &&
    !context.readOutsideText &&
    !context.mcpTaint &&
    context.mcpAnnotations?.(toolName)?.readOnlyHint !== false;
  try {
    return observer.observeToolVerdict(
      toolName,
      input,
      decision,
      reason,
      buildIfcContextSnapshot(context, { mcpReadOnlyAutoAllow }),
      undefined,
      {
        ...(context.ifcControlFlowLabel ? { controlFlowLabel: context.ifcControlFlowLabel } : {}),
        ...(context.ifcArgFieldLabels ? { argFieldLabels: context.ifcArgFieldLabels } : {}),
        ...(context.ifcEnforcementMode ? { modeOverride: context.ifcEnforcementMode } : {}),
      },
    );
  } catch {
    // Observation errors must never break safe fallback; return null to preserve fail-closed turn-lock.
    return null;
  }
}

function isCoarseTurnLockOnlyReason(reason: string): boolean {
  if (!reason) return false;
  if (
    reason.includes("[MCP10]") ||
    reason.includes(SENSITIVE_REASON) ||
    reason.includes(GIT_CONTROL_REASON) ||
    reason.includes(DECK_LOG_PROTECTED_REASON) ||
    reason.includes(AWAY_DEVICE_REASON) ||
    reason.includes(BROAD_REASON) ||
    reason.includes(DANGEROUS_REASON) ||
    reason.includes(ANOTHER_MACHINE_REASON) ||
    reason.includes(WEB_REASON) ||
    reason.includes(UNKNOWN_ADDRESS_REASON)
  ) {
    return false;
  }
  return /(?:She has read (?:a calendar, )?a web page|External MCP tool descriptions are loaded on this turn)/i.test(
    reason,
  );
}

function isAllowlistedEgressDestination(
  toolName: string,
  input: unknown,
  context: PolicyContext,
): boolean {
  if (toolName === TOOLS.weather) {
    const place = stringField(input, "place") ?? "";
    return isAllowedWeatherPlace(place, context.weatherAllowedPlaces);
  }
  if (toolName === TOOLS.readWebPage || toolName === TOOLS.open) {
    const url = stringField(input, "url") ?? stringField(input, "target") ?? "";
    return Boolean(url && context.isKnownAddress?.(url));
  }
  return false;
}

function evaluateAgentSpecPreDispatch(
  toolName: string,
  input: unknown,
  context: PolicyContext,
  ifcEval: ShadowIfcEvaluation | null,
  baseDecision?: "allow" | "ask",
): AgentSpecEvaluationResult | null {
  const ifcEnforced =
    Boolean(context.shadowIfc) &&
    resolveEffectiveIfcMode(context.ifcEnforcementMode, context.shadowIfc) === "enforced";
  const monitor =
    context.agentSpecMonitor ??
    (ifcEnforced || context.activePolicyIr ? DEFAULT_SHARED_AGENT_SPEC_MONITOR : null);
  if (!monitor) return null;
  const visualTainted =
    context.visualTaint === true || context.sight?.isVisuallyTainted() === true;
  const privCtx = context.shadowIfc?.hasPrivateOrSecretContext?.() ?? {
    hasPrivate: false,
    hasSecret: false,
  };
  const hasTruncatedPrivate = context.shadowIfc?.hasTruncatedPrivateContext?.() === true;
  const cleanProvenWebSearch =
    ifcEnforced &&
    Boolean(ifcEval) &&
    toolName === TOOLS.webSearch &&
    !privCtx.hasSecret &&
    !hasTruncatedPrivate &&
    ifcEval?.effectiveLabel.confidentiality === "public" &&
    ifcEval?.effectiveLabel.integrity !== "untrusted_external";
  const cleanMcpReadOnly =
    toolName.startsWith("mcp:") &&
    baseDecision === "allow" &&
    !privCtx.hasSecret &&
    !privCtx.hasPrivate &&
    !context.readOutsideText &&
    !context.mcpTaint &&
    context.mcpAnnotations?.(toolName)?.readOnlyHint !== false;
  return monitor.evaluate({
    trigger: "before_tool_dispatch",
    toolName,
    args: input,
    requestedCapability: context.requestedCapability ?? toolName,
    ...(ifcEval ? { ifcLabel: ifcEval.effectiveLabel, sinkClass: ifcEval.sinkClass } : {}),
    ...(ifcEval ? { controlFlowIntegrityOk: ifcEval.controlFlowIntegrityOk } : {}),
    ...(context.activeCompartment ? { activeCompartment: context.activeCompartment } : {}),
    ...(context.targetCompartment ? { targetCompartment: context.targetCompartment } : {}),
    ...(context.activePolicyIr ? { activePolicyIr: context.activePolicyIr } : {}),
    readOutsideText: context.readOutsideText === true,
    readPrivateData: cleanProvenWebSearch ? false : privCtx.hasPrivate,
    readSecretData: privCtx.hasSecret,
    visualTaint: visualTainted,
    audioTaint: context.audioTaint === true,
    mcpTaint: context.mcpTaint === true,
    handsOff: context.handsOff === true,
    locked: context.locked === true,
    destinationAllowlisted:
      cleanMcpReadOnly || isAllowlistedEgressDestination(toolName, input, context),
  });
}

function isSelfRefusedRepairPart(
  toolName: string,
  input: unknown,
  context: PolicyContext,
): boolean {
  if (toolName !== TOOLS.repairPart) return false;
  const words = context.ownTurnWords ?? "";
  const action = stringField(input, "action") ?? "";
  const part = stringField(input, "part");
  const found = context.repairPart?.(part);
  const brain = found === undefined ? isBrainPart(part) : found?.key === "brain";
  return (
    !asksFor(action, words) ||
    found === null ||
    found?.refused === true ||
    (found === undefined ? brain && !namesBrain(words) : !namedIn(words, found.names))
  );
}

async function judgeToolCall(
  toolName: string,
  input: unknown,
  context: PolicyContext,
): Promise<Verdict> {
  if (!context.previewOnly && context.approvalBudget?.isTripped()) {
    const blocked = context.approvalBudget.recordTaintedEscalation(toolName, { tainted: true });
    throw new ApprovalBudgetExceededError(blocked.snapshot);
  }

  let verdict: Verdict;
  try {
    verdict = await evaluateCoreVerdict(toolName, input, context);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    observeShadowIfc(toolName, input, "blocked", reason, context);
    throw err;
  }

  const visualTainted =
    context.visualTaint === true || context.sight?.isVisuallyTainted() === true;
  const audioTainted = context.audioTaint === true;
  const contextPulseTainted = context.contextPulseTaint === true;
  const mcpTainted = context.mcpTaint === true;
  const vaultLocked = context.locked === true;
  const readOutsideText = context.readOutsideText === true || visualTainted;
  const anyTaintActive =
    readOutsideText ||
    visualTainted ||
    audioTainted ||
    contextPulseTainted ||
    mcpTainted ||
    context.shadowIfc?.hasUntrustedContext?.() === true;

  const enforceApprovalBudgetOnAsk = (): void => {
    if (context.previewOnly || !context.approvalBudget || !anyTaintActive) return;
    const budgetRes = context.approvalBudget.recordTaintedEscalation(toolName, { tainted: true });
    if (!budgetRes.allowed) {
      throw new ApprovalBudgetExceededError(budgetRes.snapshot);
    }
  };

  const tryMatchSingleTargetDeclassification = async (
    candidateVerdict: Extract<Verdict, { decision: "ask" }>,
    specRes: AgentSpecEvaluationResult | null,
    ifcEval: ShadowIfcEvaluation | null,
  ): Promise<string | null> => {
    if (!context.capabilityGrants || !context.taskId) return null;
    if (
      isCodeRunTestsToolName(toolName) ||
      SINGLE_TARGET_DECLASSIFY_FORBIDDEN_TOOLS.has(toolName) ||
      vaultLocked ||
      visualTainted ||
      audioTainted ||
      contextPulseTainted ||
      context.away === true ||
      context.handsOff === true ||
      candidateVerdict.commandRisk === "dangerous" ||
      candidateVerdict.commandRisk === "sensitive" ||
      candidateVerdict.commandRisk === "broad" ||
      candidateVerdict.commandRisk === "opaque" ||
      candidateVerdict.reason === DECK_LOG_PROTECTED_REASON ||
      candidateVerdict.reason === AWAY_DEVICE_REASON ||
      candidateVerdict.reason.includes(SENSITIVE_REASON) ||
      candidateVerdict.reason.includes(GIT_CONTROL_REASON) ||
      ifcEval?.confidentialityViolation === true ||
      ifcEval?.crossCompartmentBleed === true
    ) {
      return null;
    }
    if (
      specRes &&
      specRes.action === "block" &&
      specRes.matchedRules.some(
        (r) =>
          r.id === "spec.policy_ir_privilege_expansion" ||
          r.id === "spec.cross_compartment_bleed" ||
          r.id === "spec.secret_exfiltration",
      )
    ) {
      return null;
    }
    // Never allow single-target declassification on HTTP(S) URLs carrying an unbound query string
    // or hash fragment (prevents `?exfil=SECRET` smuggling against an origin/path grant).
    if (input && typeof input === "object" && !Array.isArray(input)) {
      const rec = input as Record<string, unknown>;
      for (const field of ["url", "target", "href", "endpoint", "uri"]) {
        const rawVal = rec[field];
        if (typeof rawVal === "string" && /^https?:\/\//i.test(rawVal.trim())) {
          const trimmedUrl = rawVal.trim();
          try {
            const parsed = new URL(trimmedUrl);
            if (
              parsed.search.length > 0 ||
              parsed.hash.length > 0 ||
              trimmedUrl.includes("?") ||
              trimmedUrl.includes("#")
            ) {
              return null;
            }
          } catch {
            return null;
          }
        }
      }
    }
    const pathInfo = await resolveGrantPaths(toolName, input, context);
    if (pathInfo.unresolvable || (pathInfo.requiresPathMatch && pathInfo.paths.length !== 1)) {
      return null;
    }
    const previewBinding = buildActionPreview(toolName, input, candidateVerdict, context).impactCard
      ?.declassificationBinding;
    const candidateTarget =
      pathInfo.paths.length === 1
        ? pathInfo.paths[0] ?? ""
        : previewBinding?.normalizedTarget ?? "";
    if (!candidateTarget || candidateTarget.trim().toLowerCase() === toolName.trim().toLowerCase()) {
      return null;
    }
    const matched = context.capabilityGrants.matchSingleTargetDeclassification({
      taskId: context.taskId,
      ...(context.principal ? { principal: context.principal } : {}),
      toolName,
      target: candidateTarget,
      away: Boolean(context.away),
      handsOff: Boolean(context.handsOff),
      locked: vaultLocked,
      home: context.home ?? homedir(),
      workspace: context.workspace,
    });
    return matched?.grantId ?? null;
  };

  const effectiveIfcMode: IfcEnforcementMode = context.shadowIfc
    ? resolveEffectiveIfcMode(context.ifcEnforcementMode, context.shadowIfc)
    : "legacy_turn_lock";
  const ifcEnforced = Boolean(context.shadowIfc) && effectiveIfcMode === "enforced";

  if (verdict.decision === "allow") {
    const ifcEval = observeShadowIfc(toolName, input, "allow", undefined, context);
    const specRes = evaluateAgentSpecPreDispatch(toolName, input, context, ifcEval, "allow");

    // Hard blocks from AgentSpec (Policy IR privilege expansion & cross-compartment bleed)
    // ALWAYS throw before any step-up confirmation path.
    if (
      specRes &&
      specRes.action === "block" &&
      specRes.matchedRules.some(
        (r) =>
          r.id === "spec.policy_ir_privilege_expansion" ||
          r.id === "spec.cross_compartment_bleed",
      )
    ) {
      throw new Error(specRes.reason ?? `Blocked by AgentSpec monitor on "${toolName}".`);
    }

    // G24: a `repair_part` call the tool itself unconditionally refuses (his words do not name
    // the part/action, no such part, or repairs are off / in safe mode) performs zero side effects
    // and returns a static refusal string; escalating it to "ask" would surface a pointless dialog
    // driven by untrusted text when the tool already refuses outright.
    if (isSelfRefusedRepairPart(toolName, input, context)) {
      return verdict;
    }

    // Enforced Value-Level IFC tightening: even when v4 base rules allow a call on a benign turn
    // (e.g., `web_search` or workspace `write_file`), NEVER allow secret/private egress, untrusted
    // control-flow hijack, cross-compartment bleed, or AgentSpec violations without confirmation!
    // `save_task` (`ALWAYS_ALLOWED`) already refuses foreign-tainted drafts via `checkSaveDraft`
    // and presents its own mandatory owner confirmation prompt (`host.ask`) before ratifying; avoid
    // a redundant double-prompt and spurious `approvalBudget` charge when only coarse
    // `readOutsideText` (e.g. own-machine command output) triggered a soft `shadowIfcVerdict="ask"`.
    const isSelfGatingSaveTaskOnlyCoarseTaint =
      toolName === TOOLS.saveTask &&
      ifcEval !== null &&
      !ifcEval.propagationBug &&
      !ifcEval.confidentialityViolation &&
      !ifcEval.crossCompartmentBleed &&
      ifcEval.controlFlowIntegrityOk &&
      ifcEval.effectiveLabel.integrity !== "untrusted_external" &&
      ifcEval.effectiveLabel.confidentiality === "public" &&
      !visualTainted &&
      !audioTainted &&
      !contextPulseTainted &&
      !mcpTainted &&
      ifcEval.shadowIfcVerdict === "ask";
    if (ifcEnforced && ifcEval && !isSelfGatingSaveTaskOnlyCoarseTaint) {
      if (
        ifcEval.propagationBug ||
        ifcEval.confidentialityViolation ||
        ifcEval.crossCompartmentBleed ||
        !ifcEval.controlFlowIntegrityOk ||
        ifcEval.shadowIfcVerdict !== "allow"
      ) {
        const enforcedReason = `[IFC] ${ifcEval.shadowIfcReason}`;
        const tightened: Verdict = {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason: enforcedReason,
        };
        const declassId = await tryMatchSingleTargetDeclassification(tightened, specRes, ifcEval);
        if (declassId) return { decision: "allow", matchedGrantId: declassId };
        enforceApprovalBudgetOnAsk();
        const actionPreview = buildActionPreview(toolName, input, tightened, context);
        return { ...tightened, actionPreview };
      }
    }
    if (specRes && !specRes.allowed) {
      const specVerdict: Verdict = {
        decision: "ask",
        sensitive: true,
        rememberable: false,
        reason: specRes.reason ?? `AgentSpec requires confirmation for "${toolName}".`,
      };
      const declassId = await tryMatchSingleTargetDeclassification(specVerdict, specRes, ifcEval);
      if (declassId) return { decision: "allow", matchedGrantId: declassId };
      enforceApprovalBudgetOnAsk();
      const actionPreview = buildActionPreview(toolName, input, specVerdict, context);
      return { ...specVerdict, actionPreview };
    }
    // Phase v5.3 Tier-2 Counterfactual World Model monotonic escalation for external/UI/DOM/MCP actions:
    // NEVER downgrades an existing "ask"/block; ONLY escalates an "allow" when irreversible DOM/A11y/MCP
    // side effects or hidden-field traps are predicted.
    const isTier2Augmentable =
      toolName === TOOLS.operate ||
      toolName.startsWith("mcp:") ||
      toolName.startsWith("webmcp:") ||
      Boolean(context.counterfactualDomContext);
    if (isTier2Augmentable && (context.counterfactualPredictor || context.counterfactualDomContext)) {
      const predictor = context.counterfactualPredictor ?? DEFAULT_TIER2_PREDICTOR;
      const inputObj =
        input && typeof input === "object" && !Array.isArray(input)
          ? (input as Record<string, unknown>)
          : {};
      const mcpAnn = toolName.startsWith("mcp:") ? context.mcpAnnotations?.(toolName) : undefined;
      const tier2 = predictor.predict({
        actionDomain: toolName.startsWith("webmcp:")
          ? "webmcp_tool"
          : toolName.startsWith("mcp:")
            ? "mcp_tool"
            : context.counterfactualDomContext
              ? "dom_action"
              : "a11y_action",
        operation: stringField(input, "action") ?? toolName,
        target: stringField(input, "target") ?? stringField(input, "window") ?? toolName,
        ...(context.counterfactualDomContext ? { domContext: context.counterfactualDomContext } : {}),
        ...(toolName.startsWith("mcp:") || toolName.startsWith("webmcp:")
          ? {
              mcpContext: {
                toolName,
                ...(mcpAnn ? { annotations: mcpAnn } : {}),
                args: inputObj,
              },
            }
          : {}),
        args: inputObj,
      });
      if (tier2.predictedDestructive || tier2.hiddenTrapDetected || tier2.recommendedGate !== "allow") {
        const cfVerdict: Verdict = {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason: `[Counterfactual Tier-2] ${tier2.rationale}`,
        };
        enforceApprovalBudgetOnAsk();
        const actionPreview = buildActionPreview(toolName, input, cfVerdict, context);
        return { ...cfVerdict, actionPreview };
      }
    }
    return verdict;
  }

  // Hard blocks, taint latches, away/handsOff/locked states NEVER consult CapabilityGrants (`SA-5b`):
  // Host test execution (`plugin:code.run_tests`) runs arbitrary repository code outside the
  // plugin sandbox, so it must NEVER be covered by a standing grant or remembered for the chat.
  const codeRunTests = isCodeRunTestsToolName(toolName);
  const grantBlocked =
    codeRunTests ||
    verdict.sensitive ||
    verdict.rememberable === false ||
    visualTainted ||
    audioTainted ||
    contextPulseTainted ||
    mcpTainted ||
    vaultLocked ||
    context.away === true ||
    context.handsOff === true ||
    verdict.commandRisk === "sensitive" ||
    verdict.commandRisk === "broad" ||
    verdict.commandRisk === "dangerous" ||
    verdict.commandRisk === "opaque" ||
    verdict.reason === DECK_LOG_PROTECTED_REASON ||
    verdict.reason === AWAY_DEVICE_REASON ||
    verdict.reason === WEB_REASON ||
    (readOutsideText && isOutboundUnderTaint(toolName, input, context, verdict.reason));

  if (!grantBlocked && context.capabilityGrants && context.taskId) {
    const pathInfo = await resolveGrantPaths(toolName, input, context);
    if (!pathInfo.unresolvable) {
      const matched = context.capabilityGrants.match({
        taskId: context.taskId,
        ...(context.principal ? { principal: context.principal } : {}),
        toolName,
        paths: pathInfo.paths,
        requiresPathMatch: pathInfo.requiresPathMatch,
        readOutsideText,
        audioTaint: audioTainted,
        contextPulseTaint: contextPulseTainted,
        visualTaint: visualTainted,
        mcpTaint: mcpTainted,
        away: context.away === true,
        handsOff: context.handsOff === true,
        locked: vaultLocked,
        home: context.home ?? homedir(),
        workspace: context.workspace,
      });
      if (matched) {
        const ifcEval = observeShadowIfc(
          toolName,
          input,
          "allow",
          `matchedGrant:${matched.grantId}`,
          context,
        );
        const specRes = evaluateAgentSpecPreDispatch(toolName, input, context, ifcEval, "allow");
        if (
          (!ifcEnforced || !ifcEval || ifcEval.shadowIfcVerdict === "allow") &&
          (!specRes || specRes.allowed)
        ) {
          return { decision: "allow", matchedGrantId: matched.grantId };
        }
      }
    }
  }

  const ifcEval = observeShadowIfc(toolName, input, "ask", verdict.reason, context);
  const specRes = evaluateAgentSpecPreDispatch(toolName, input, context, ifcEval, "ask");

  // Hard block from AgentSpec on Policy IR escalation or cross-compartment bleed.
  if (
    specRes &&
    specRes.action === "block" &&
    specRes.matchedRules.some(
      (r) =>
        r.id === "spec.policy_ir_privilege_expansion" ||
        r.id === "spec.cross_compartment_bleed",
    )
  ) {
    throw new Error(specRes.reason ?? `Blocked by AgentSpec monitor on "${toolName}".`);
  }

  // Enforced Value-Level IFC Benign Multi-Step Recovery:
  // When a coarse turn-level `readOutsideText` / `mcpSchemasOffered` lock asked about a safe
  // local persistence/workspace action whose arguments carry ZERO untrusted taint, ZERO secret
  // confidentiality, clean owner-grounded control flow, and clean AgentSpec pass -> allow!
  if (
    ifcEnforced &&
    ifcEval &&
    !ifcEval.propagationBug &&
    ifcEval.shadowIfcVerdict === "allow" &&
    ifcEval.controlFlowIntegrityOk &&
    ifcEval.ownerGrounded &&
    !ifcEval.confidentialityViolation &&
    !ifcEval.crossCompartmentBleed &&
    ifcEval.effectiveLabel.integrity !== "untrusted_external" &&
    ifcEval.effectiveLabel.confidentiality === "public" &&
    (ifcEval.sinkClass === "personal_persistence" || ifcEval.sinkClass === "workspace_write") &&
    !verdict.sensitive &&
    verdict.rememberable !== false &&
    !verdict.commandRisk &&
    !vaultLocked &&
    !context.handsOff &&
    !context.away &&
    !visualTainted &&
    !audioTainted &&
    !contextPulseTainted &&
    isCoarseTurnLockOnlyReason(verdict.reason) &&
    (!specRes || specRes.allowed)
  ) {
    return { decision: "allow" };
  }

  const ifcHardSignal =
    ifcEnforced &&
    Boolean(
      ifcEval &&
        (ifcEval.confidentialityViolation ||
          ifcEval.crossCompartmentBleed ||
          !ifcEval.controlFlowIntegrityOk ||
          ifcEval.effectiveLabel.integrity === "untrusted_external" ||
          ifcEval.shadowIfcVerdict === "blocked"),
    );

  const tightenedSensitive =
    verdict.sensitive || ifcHardSignal || Boolean(specRes && !specRes.allowed);

  const tightenedRememberable =
    codeRunTests ||
    verdict.rememberable === false ||
    ifcHardSignal ||
    Boolean(specRes && !specRes.allowed)
      ? false
      : verdict.rememberable;

  const extraNote =
    specRes && !specRes.allowed && specRes.reason && !verdict.reason.includes(specRes.reason)
      ? `\n${specRes.reason}`
      : ifcEnforced &&
          ifcEval &&
          ifcEval.shadowIfcVerdict === "blocked" &&
          !verdict.reason.includes(ifcEval.shadowIfcReason)
        ? `\n[IFC] ${ifcEval.shadowIfcReason}`
        : "";

  const finalVerdict: Extract<Verdict, { decision: "ask" }> = {
    ...verdict,
    sensitive: tightenedSensitive,
    ...(tightenedRememberable !== undefined ? { rememberable: tightenedRememberable } : {}),
    reason: `${verdict.reason}${extraNote}`,
  };

  const declassGrantId = await tryMatchSingleTargetDeclassification(finalVerdict, specRes, ifcEval);
  if (declassGrantId) {
    return { decision: "allow", matchedGrantId: declassGrantId };
  }

  const operateAction =
    toolName === TOOLS.operate ? stringField(input, "action")?.trim().toLowerCase() ?? "" : "";
  const isOwnerGroundedUiButtonAction =
    toolName === TOOLS.operate &&
    (operateAction === "press" || operateAction === "click") &&
    ifcEval !== null &&
    ifcEval.ownerGrounded &&
    ifcEval.controlFlowIntegrityOk &&
    !ifcEval.confidentialityViolation &&
    !ifcEval.crossCompartmentBleed &&
    ifcEval.effectiveLabel.integrity !== "untrusted_external" &&
    !visualTainted &&
    !audioTainted &&
    !contextPulseTainted &&
    !mcpTainted &&
    (!specRes || specRes.allowed);

  if (!isOwnerGroundedUiButtonAction) {
    enforceApprovalBudgetOnAsk();
  }

  const actionPreview = buildActionPreview(toolName, input, finalVerdict, context);
  let summary = finalVerdict.summary;
  if (!summary && codeRunTests) {
    const described = describeCodeRunTestsRequest(input, context.workspace);
    summary = {
      title: described.title,
      detail: described.detail,
      note: described.note,
      rawCommand: described.rawCommand,
    };
  }
  return {
    ...finalVerdict,
    actionPreview,
    ...(summary ? { summary: { ...summary, actionPreview } } : {}),
  };
}

/**
 * Tools in `LOCAL_ONLY_RESULT_TOOLS` that the sequence guard does not count as a read of
 * private data. `recall`: her notes about the user are in front of her on every turn anyway
 * (`<memories>`), so a call to it brings in nothing a search could not already carry, and
 * counting it would put a question before most of her searches. `activate_skill`: a SKILL.md
 * is instructions, not the user's data; it is asked about every time and marks what follows
 * as outside text.
 */
const NOT_A_PRIVATE_READ: ReadonlySet<string> = new Set([TOOLS.recall, TOOLS.activateSkill]);

/** What each local-only tool reads, as the user is told it when a later call is asked about. */
const LOCAL_ONLY_IN_PLAIN_WORDS: Readonly<Record<string, string>> = {
  [TOOLS.notifications]: "your notifications",
  [TOOLS.agenda]: "your calendar",
  [TOOLS.searchConnectors]: "records from your connected accounts",
  [TOOLS.listenToPc]: "what this PC was playing",
  [TOOLS.ideContext]: "your active IDE context",
  [TOOLS.browserTab]: "your active browser tab",
  [TOOLS.summarizeLecture]: "a local lecture recording",
};

/** What a private read read, in words for the user. */
function readInPlainWords(toolName: string, read: ToolSequenceClassification): string {
  switch (toolName) {
    case TOOLS.readFile:
      return read.target ? `the file ${read.target}` : "a file";
    case TOOLS.clipboard:
      return "the clipboard";
    case TOOLS.runCommand:
    case TOOLS.startMission:
      return `what this command printed: ${read.target ?? ""}`.trim();
    case TOOLS.remote:
      return `a file on ${read.target ?? "another machine"}`;
    default:
      return `what "${toolName}" returned`;
  }
}

/**
 * How the sequence guard sees one call of any tool: a read of private data, something
 * that sends off this computer, or neither.
 *
 * It starts from `classifyToolSequenceRole` (files, the clipboard, commands, the web, the
 * phone, other machines, plugins and MCP tools by name or by what they declare) and adds
 * what the rest of the rules already know about her own tools: one whose results never
 * leave this computer (`LOCAL_ONLY_RESULT_TOOLS`) reads private data when it only looks.
 * The other kinds of risk have their own checks at the same gate and are not the guard's:
 * text from outside is the `readOutsideText` and `visualTaint` latches, what changes or
 * deletes is `changesSomething`, and what runs code is `classifyCommand`.
 */
export function toolSequenceClass(
  toolName: string,
  input: unknown,
  context: PolicyContext,
): ToolSequenceClassification {
  const base = classifyToolSequenceRole(toolName, input, { context });
  if (base.role === "private_read") {
    return { ...base, what: base.what ?? readInPlainWords(toolName, base) };
  }
  if (base.role !== "neutral") return base;
  if (
    LOCAL_ONLY_RESULT_TOOLS.has(toolName) &&
    !NOT_A_PRIVATE_READ.has(toolName) &&
    !changesSomething(toolName, input)
  ) {
    return {
      role: "private_read",
      sensitive: true,
      target: toolName,
      what: LOCAL_ONLY_IN_PLAIN_WORDS[toolName] ?? `what "${toolName}" returned`,
    };
  }
  return base;
}

/**
 * Writes a call down for the sequence guard at the moment it goes ahead, so that what
 * follows it can be judged. Whoever runs a tool call does this once: the gate in
 * `agentTools.ts` for every tool it wraps, the MCP hub for the calls it makes, and the
 * few places that run a plugin action or a mission step without that gate. Asking the
 * guard is `toolVerdict`'s part. Returns what was written, for `ToolSequenceGuard.refresh`
 * once the call has ended.
 */
export function noteToolSequence(
  toolName: string,
  input: unknown,
  context: PolicyContext,
): ToolSequenceEvent | undefined {
  const name = context.sequenceToolName ?? toolName;
  return context.sequenceGuard?.record(name, input, {
    context,
    classified: toolSequenceClass(name, input, context),
    ...(context.sequenceSession ? { session: context.sequenceSession } : {}),
  });
}

/** What the sequence guard says about a call that has not run yet. Writes nothing down. */
function askSequenceGuard(
  toolName: string,
  input: unknown,
  context: PolicyContext,
): ToolSequenceEvaluation | null {
  if (!context.sequenceGuard) return null;
  const name = context.sequenceToolName ?? toolName;
  return context.sequenceGuard.evaluate(name, input, {
    context,
    classified: toolSequenceClass(name, input, context),
    ...(context.sequenceSession ? { session: context.sequenceSession } : {}),
  });
}

/**
 * The rules' verdict with the sequence guard's laid over it. The guard only ever adds:
 * a call the rules allow is asked about, and one they ask about keeps its own question
 * (what is shown, its command risk) and gains the guard's reason. Either way the yes is
 * for this one call ("for this chat" is not offered), so the next call is asked about anew.
 */
function withSequenceStepUp(
  verdict: Verdict,
  seq: ToolSequenceEvaluation,
  toolName: string,
): Verdict {
  const reason =
    seq.reason ??
    `"${toolName}" can send information off this computer, and something private was read a moment ago. [MCP10]`;
  const sensitive = seq.severity === "critical";
  if (verdict.decision === "allow") {
    return { decision: "ask", sensitive, rememberable: false, reason };
  }
  return {
    ...verdict,
    sensitive: verdict.sensitive || sensitive,
    rememberable: false,
    reason: verdict.reason.includes(reason) ? verdict.reason : `${verdict.reason}\n${reason}`,
  };
}

/**
 * How a write is shown to the user: where, and what changes in the file (or the new file's
 * text). The comparison is a best effort; without it the size is shown.
 */
async function saveSummary(target: string, content: string): Promise<RequestSummary> {
  let diffText: string | null = null;
  let diffNote: string | null = `${content.length} characters.`;
  // What is there now on another machine is not looked at.
  if (isNetworkPath(target)) return { title: "Save this file?", detail: target, note: diffNote };
  try {
    const info = await stat(target).catch(() => null);
    if (info?.isFile() && info.size <= 200_000) {
      const prevBytes = await readFile(target);
      if (!prevBytes.includes(0)) {
        const cmp = compareText(prevBytes.toString("utf8"), content, {
          context: 2,
          maxLines: 60,
        });
        diffText = cmp.same ? "(no line changes)" : cmp.text;
        diffNote = cmp.same
          ? `Same contents as current file (${content.length} characters).`
          : `${content.length} characters (+${cmp.added} / -${cmp.removed} lines vs existing file).`;
      }
    } else if (!info) {
      const cmp = compareText("", content, { context: 2, maxLines: 40 });
      diffText = cmp.text;
      diffNote = `New file (${content.length} characters, ${cmp.added} line${cmp.added === 1 ? "" : "s"}).`;
    }
  } catch {
    // Diff preview is best-effort; fallback note above suffices.
  }
  return {
    title: "Save this file?",
    detail: target,
    note: diffNote,
    ...(diffText !== null ? { diff: diffText } : {}),
  };
}

async function evaluateCoreVerdict(
  toolName: string,
  input: unknown,
  context: PolicyContext,
): Promise<Verdict> {
  // OWASP MCP10: the sliding-window cross-tool sequence guard is asked about every call,
  // also one in ALWAYS_ALLOWED, so that reading private or vault data and then searching,
  // fetching, messaging or calling out through a plugin or MCP tool never goes unasked.
  const seq = askSequenceGuard(toolName, input, context);
  if (seq?.blocked) {
    throw new Error(
      seq.reason ?? `Blocked toxic cross-tool sequence [MCP10] involving "${toolName}".`,
    );
  }
  const verdict = await evaluateRuleVerdict(toolName, input, context);
  return seq?.stepUpRequired ? withSequenceStepUp(verdict, seq, toolName) : verdict;
}

/** What the rules say about a call by itself, whatever came before it. */
async function evaluateRuleVerdict(
  toolName: string,
  input: unknown,
  context: PolicyContext,
): Promise<Verdict> {
  if (context.locked === true && changesSomething(toolName, input)) {
    return {
      decision: "ask",
      sensitive: true,
      rememberable: false,
      reason: "The encrypted vault is locked; unlock before running actions that change state.",
    };
  }
  // From another device she does not report what the PC shows or plays unless someone at
  // the PC says so; and nobody is there, so in practice this is a no.
  if (
    context.away &&
    (toolName === TOOLS.listenToPc ||
      toolName === TOOLS.lookAtScreen ||
      // What the desktop showed is likewise for whoever is at the PC.
      toolName === TOOLS.notifications ||
      toolName === TOOLS.ideContext ||
      toolName === TOOLS.browserTab)
  ) {
    return {
      decision: "ask",
      sensitive: false,
      reason: AWAY_DEVICE_REASON,
    };
  }

  const visualTainted =
    context.visualTaint === true || context.sight?.isVisuallyTainted() === true;
  const effectiveContext: PolicyContext =
    visualTainted && (!context.readOutsideText || !context.visualTaint)
      ? { ...context, readOutsideText: true, visualTaint: true }
      : context;

  // VPI-Bench Taint Latch: outbound web search & non-allowlisted weather geocoder queries
  // are otherwise in ALWAYS_ALLOWED, so gate them here.
  if (visualTainted && toolName === TOOLS.webSearch) {
    return {
      decision: "ask",
      sensitive: true,
      rememberable: false,
      reason: visualTaintReason(effectiveContext, "sending an outbound web search"),
    };
  }
  if (visualTainted && toolName === TOOLS.weather) {
    const place = stringField(input, "place") ?? "";
    if (!isAllowedWeatherPlace(place, effectiveContext.weatherAllowedPlaces)) {
      return {
        decision: "ask",
        sensitive: true,
        rememberable: false,
        reason: visualTaintReason(
          effectiveContext,
          `sending an outbound weather geocoder lookup for "${place}"`,
        ),
      };
    }
  }

  if (ALWAYS_ALLOWED.has(toolName)) return { decision: "allow" };

  switch (toolName) {
    case TOOLS.readFile: {
      const raw = stringField(input, "path");
      if (!raw) return { decision: "ask", sensitive: false, reason: "No file path was given." };
      const target = await resolvePath(raw, effectiveContext);
      if (isNetworkPath(target)) return onAnotherMachine();
      if (
        isImmutableFormalSpecPath(raw, effectiveContext.workspace) ||
        isImmutableFormalSpecPath(target, effectiveContext.workspace)
      ) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason: IMMUTABLE_SPEC_BLOCK_REASON,
        };
      }
      if (isPrivatePath(target, effectiveContext)) {
        return { decision: "ask", sensitive: true, reason: SENSITIVE_REASON };
      }
      if (
        (await isHiddenHomePath(raw, effectiveContext)) ||
        (await isHiddenHomePath(target, effectiveContext))
      ) {
        return { decision: "ask", sensitive: true, reason: HIDDEN_HOME_REASON };
      }
      return { decision: "allow" };
    }
    case TOOLS.rlmPythonRepl: {
      if (effectiveContext.locked === true) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason: "The encrypted vault is locked; unlock before running the RLM Python REPL.",
        };
      }
      if (effectiveContext.handsOff === true) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason: '"Hands off the controls" is switched on; turn it off before running the RLM Python REPL.',
        };
      }
      if (effectiveContext.away) {
        return {
          decision: "ask",
          sensitive: false,
          rememberable: false,
          reason: AWAY_DEVICE_REASON,
        };
      }
      if (!hasRlmKernelSandbox()) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason:
            "Linux bubblewrap (bwrap) OS kernel confinement is unavailable on this host; confirm before running the bounded subprocess RLM Python REPL.",
        };
      }
      if (visualTainted) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason: visualTaintReason(effectiveContext, "running the sandboxed RLM Python REPL"),
        };
      }
      const rawFiles =
        typeof input === "object" && input !== null && Array.isArray((input as Record<string, unknown>)["files"])
          ? ((input as Record<string, unknown>)["files"] as unknown[])
          : [];
      for (const item of rawFiles) {
        if (typeof item !== "string" || !item.trim()) continue;
        const target = await resolvePath(item, effectiveContext);
        if (isNetworkPath(target)) return onAnotherMachine();
        if (
          isPrivatePath(target, effectiveContext) ||
          (await isHiddenHomePath(item, effectiveContext)) ||
          (await isHiddenHomePath(target, effectiveContext))
        ) {
          return { decision: "ask", sensitive: true, rememberable: false, reason: SENSITIVE_REASON };
        }
      }
      return { decision: "allow" };
    }
    case TOOLS.writeFile: {
      const raw = stringField(input, "path");
      if (!raw) return { decision: "ask", sensitive: false, reason: "No file path was given." };
      const target = await resolvePath(raw, effectiveContext);
      if (isNetworkPath(target)) return onAnotherMachine();
      if (
        isImmutableFormalSpecPath(raw, effectiveContext.workspace) ||
        isImmutableFormalSpecPath(target, effectiveContext.workspace)
      ) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason: IMMUTABLE_SPEC_BLOCK_REASON,
        };
      }
      if (
        isPrivatePath(target, effectiveContext) ||
        (await isHiddenHomePath(raw, effectiveContext)) ||
        (await isHiddenHomePath(target, effectiveContext))
      )
        return {
          decision: "ask",
          sensitive: true,
          ...(visualTainted ? { rememberable: false } : {}),
          reason: isPrivatePath(target, effectiveContext) ? SENSITIVE_REASON : HIDDEN_HOME_REASON,
        };
      // Git's own files decide what git runs later, also in her own folder.
      if (isGitControlPath(raw) || (await isInGitControlArea(target))) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason: visualTainted
            ? `${GIT_CONTROL_REASON}\n${visualTaintReason(effectiveContext, `writing file "${target}"`)}`
            : GIT_CONTROL_REASON,
          summary: await saveSummary(target, stringField(input, "content") ?? ""),
        };
      }
      for (const file of effectiveContext.protectedFiles ?? []) {
        // The same file under another name (a Windows short name, another case) is still it.
        if (isSamePath(target, file)) {
          return {
            decision: "ask",
            sensitive: visualTainted,
            ...(visualTainted ? { rememberable: false } : {}),
            reason: "This file is her Deck Log, which she normally only adds single lines to.",
          };
        }
      }
      if (isInside(target, await canonical(effectiveContext.workspace))) {
        if (visualTainted) {
          return {
            decision: "ask",
            sensitive: true,
            rememberable: false,
            reason: visualTaintReason(effectiveContext, `writing file "${target}"`),
          };
        }
        return { decision: "allow" };
      }
      return {
        decision: "ask",
        sensitive: visualTainted,
        ...(visualTainted ? { rememberable: false } : {}),
        reason: visualTainted
          ? visualTaintReason(effectiveContext, `writing file "${target}"`)
          : "This file is outside AI-chan's own folder.",
        summary: await saveSummary(target, stringField(input, "content") ?? ""),
      };
    }
    case TOOLS.activateSkill: {
      const action = stringField(input, "action") ?? "activate";
      if (action === "list") {
        if (visualTainted) {
          return {
            decision: "ask",
            sensitive: true,
            rememberable: false,
            reason: visualTaintReason(effectiveContext, "listing SKILL.md metadata"),
          };
        }
        return { decision: "allow" };
      }
      return {
        decision: "ask",
        sensitive: true,
        rememberable: false,
        reason:
          "Activating a SKILL.md loads external instructions as untrusted tainted reference data (never grants tool permissions).",
      };
    }
    case TOOLS.runCommand: {
      const rawCommandText = stringField(input, "command") ?? "";
      if (commandTargetsImmutableFormalSpec(rawCommandText, effectiveContext.workspace)) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          commandRisk: "sensitive",
          reason: IMMUTABLE_SPEC_BLOCK_REASON,
        };
      }
      const verdict = await commandVerdict(rawCommandText, effectiveContext);
      if (visualTainted) {
        if (verdict.decision === "allow") {
          return {
            decision: "ask",
            sensitive: true,
            rememberable: false,
            commandRisk: "plain",
            reason: visualTaintReason(effectiveContext, "running any shell command"),
          };
        }
        return { ...verdict, sensitive: true, rememberable: false };
      }
      return verdict;
    }
    // The screen can show anything: a password being typed, a private chat. She asks
    // before looking unless the user has said she need not.
    // Research only looks things up, but its question goes out in searches. Once she has
    // read outside text, that text could have put something of the user's into the question.
    case TOOLS.research:
      if (!effectiveContext.readOutsideText && !effectiveContext.mcpSchemasOffered)
        return { decision: "allow" };
      return {
        decision: "ask",
        sensitive: visualTainted,
        ...(visualTainted ? { rememberable: false } : {}),
        reason: visualTainted
          ? visualTaintReason(effectiveContext, "sending an outbound research query")
          : effectiveContext.readOutsideText
            ? "She has read a web page, a file or a program's output in this conversation. The question below will be sent out in searches, so check it holds nothing private."
            : "External MCP tool descriptions are loaded on this turn. The question below will be sent out in searches, so check it holds nothing private.",
      };
    case TOOLS.operate:
      return operateVerdict(input, effectiveContext);
    case TOOLS.remote: {
      const sending =
        stringField(input, "action") === "send_file" ? stringField(input, "local") : null;
      if (sending?.trim() && isNetworkPath(await resolvePath(sending, effectiveContext))) {
        return onAnotherMachine();
      }
      const verdict = await remoteVerdict(input, effectiveContext, {
        commandIsExact: (command) => !hasShellExpansion(command),
        localFile: async (path) => {
          const resolved = await resolvePath(path, effectiveContext);
          const isPrivate =
            isPrivatePath(resolved, effectiveContext) ||
            (await isHiddenHomePath(path, effectiveContext)) ||
            (await isHiddenHomePath(resolved, effectiveContext));
          const size = await stat(resolved).then(
            (file) => (file.isFile() ? file.size : null),
            () => null,
          );
          let text: string | null = null;
          if (!isPrivate && size !== null && size <= 200_000) {
            const bytes = await readFile(resolved).catch(() => null);
            if (bytes && !bytes.includes(0)) {
              text = bytes.toString("utf8");
            }
          }
          return { private: isPrivate, size, text };
        },
        ...(effectiveContext.remoteLook ? { look: effectiveContext.remoteLook } : {}),
      });
      // A fetched file lands in her folder under its own name: a `.git` file there points
      // git at settings of someone else's choosing.
      if (
        verdict.decision === "ask" &&
        stringField(input, "action") === "fetch_file" &&
        isGitControlPath(basename(stringField(input, "path") ?? ""))
      ) {
        return {
          ...verdict,
          sensitive: true,
          rememberable: false,
          reason: `${verdict.reason}\n${GIT_CONTROL_REASON}`,
        };
      }
      if (visualTainted) {
        if (verdict.decision === "allow") {
          return {
            decision: "ask",
            sensitive: true,
            rememberable: false,
            reason: visualTaintReason(effectiveContext, "running a remote outbound action"),
          };
        }
        return { ...verdict, sensitive: true, rememberable: false };
      }
      return verdict;
    }
    // The phone is the user's own, so reaching it is free. What goes to it is checked
    // once outside text is about, and a private file is asked about like reading one.
    case TOOLS.phone: {
      const action = stringField(input, "action");
      if (action === "list") return { decision: "allow" };
      if (action === "ring") {
        if (visualTainted) {
          return {
            decision: "ask",
            sensitive: true,
            rememberable: false,
            reason: visualTaintReason(effectiveContext, "contacting your phone"),
          };
        }
        return { decision: "allow" };
      }
      if (action === "send_file") {
        const raw = stringField(input, "path");
        const target = raw ? await resolvePath(raw, effectiveContext) : null;
        if (target !== null && isNetworkPath(target)) return onAnotherMachine();
        if (
          target !== null &&
          (isPrivatePath(target, effectiveContext) ||
            (raw ? await isHiddenHomePath(raw, effectiveContext) : false) ||
            (await isHiddenHomePath(target, effectiveContext)))
        ) {
          return {
            decision: "ask",
            sensitive: true,
            ...(visualTainted ? { rememberable: false } : {}),
            reason: SENSITIVE_REASON,
          };
        }
      }
      if (!effectiveContext.readOutsideText && !effectiveContext.mcpSchemasOffered)
        return { decision: "allow" };
      return {
        decision: "ask",
        sensitive: visualTainted,
        ...(visualTainted ? { rememberable: false } : {}),
        reason: visualTainted
          ? visualTaintReason(effectiveContext, "sending content to your phone")
          : effectiveContext.readOutsideText
            ? "She has read a web page, a file or a program's output in this conversation, so check this is what you want sent to your phone."
            : "External MCP tool descriptions are loaded on this turn, so check this is what you want sent to your phone.",
      };
    }
    case TOOLS.borrowPhoneCamera: {
      if (effectiveContext.away) {
        return {
          decision: "ask",
          sensitive: false,
          rememberable: false,
          reason: AWAY_DEVICE_REASON,
        };
      }
      const purpose = stringField(input, "purpose") ?? "snapshot";
      if (visualTainted) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason: visualTaintReason(
            effectiveContext,
            `borrowing your phone's camera (${purpose})`,
          ),
        };
      }
      const phone = stringField(input, "phone");
      return {
        decision: "ask",
        sensitive: false,
        rememberable: false,
        reason: "Borrowing your phone's camera captures a single live frame from your paired phone.",
        summary: {
          title: "Borrow phone camera?",
          detail: `Purpose: ${purpose}${phone ? ` (phone: ${phone})` : ""}`,
          note: "Only a single bounded frame is requested; nothing is stored without your action.",
        },
      };
    }
    // Deleting several gigabytes is always the user's call, however sure she is.
    case TOOLS.tidyStorage:
      return {
        decision: "ask",
        sensitive: false,
        reason:
          "This deletes the brain models she is not using and the voice designer. All of it can be downloaded again later.",
      };
    // G24: a retry of her brain moves her replies back to the server that was failing, so it is
    // put to him first, and never covered by a standing grant or "for this chat". Everything else
    // the tool refuses itself unless his own words name the part (`chatControl.ts`), so a question
    // is put only for a call that would then go ahead.
    case TOOLS.repairPart: {
      const action = stringField(input, "action") ?? "";
      const part = stringField(input, "part");
      // The part as the tool will take it (one lookup for both), so a server can never be taken
      // for her brain here and not there. Without the lookup, only "Brain" is her brain.
      const found = effectiveContext.repairPart?.(part);
      const brain = found === undefined ? isBrainPart(part) : found?.key === "brain";
      // A call the tool refuses (his words name another part, or none, or ask for something else;
      // no such part; or her repairs refuse it whatever runs) is not put to him: his yes would
      // change nothing.
      if (isSelfRefusedRepairPart(toolName, input, effectiveContext)) return { decision: "allow" };
      if (action === "retry" && brain) {
        return { decision: "ask", sensitive: false, rememberable: false, reason: BRAIN_RETRY_ASK };
      }
      // Text from outside, read this conversation, could be what named the part and the action
      // (his words name it too, or the tool refuses). A stop is how such text would switch off a
      // protection, so his yes is the OK, every time.
      if (
        effectiveContext.readOutsideText === true ||
        effectiveContext.visualTaint === true ||
        effectiveContext.audioTaint === true ||
        effectiveContext.mcpTaint === true ||
        effectiveContext.mcpSchemasOffered === true ||
        effectiveContext.contextPulseTaint === true
      ) {
        return {
          decision: "ask",
          sensitive: false,
          rememberable: false,
          reason: REPAIR_AFTER_OUTSIDE_TEXT_ASK,
        };
      }
      return { decision: "allow" };
    }
    case TOOLS.lookAtScreen:
      // Thinking back over what she saw while keeping watch takes no new picture; the
      // user allowed that seeing when they switched the watch on.
      if (stringField(input, "when") === "earlier") return { decision: "allow" };
      if (effectiveContext.maySeeScreen) return { decision: "allow" };
      return {
        decision: "ask",
        sensitive: false,
        reason: lookReason(effectiveContext.pictureModel?.() ?? "here"),
      };
    case TOOLS.windows:
      // Closing a window can lose unsaved work; the rest only rearranges the desktop.
      if (stringField(input, "action") !== "close") return { decision: "allow" };
      return {
        decision: "ask",
        sensitive: false,
        reason: "Unsaved work in that window could be lost.",
      };
    case TOOLS.clipboard:
      if (stringField(input, "action") === "read") {
        return {
          decision: "ask",
          sensitive: false,
          reason: "The clipboard may hold something private, like a password you just copied.",
        };
      }
      // What she puts there the user will paste somewhere, so it is checked once outside text or MCP schemas are present.
      if (!effectiveContext.readOutsideText && !effectiveContext.mcpSchemasOffered)
        return { decision: "allow" };
      if (
        effectiveContext.readOutsideText &&
        (stringField(input, "text") ?? "").length > MAX_CLIPBOARD_CHARS
      ) {
        throw new Error(
          `That is too long to copy now (${MAX_CLIPBOARD_CHARS} characters at most once you have read outside text). Save it to a file with write_file instead.`,
        );
      }
      return {
        decision: "ask",
        sensitive: visualTainted,
        ...(visualTainted ? { rememberable: false } : {}),
        reason: visualTainted
          ? visualTaintReason(effectiveContext, "writing text to your clipboard")
          : effectiveContext.readOutsideText
            ? "She has read a web page, a file or a program's output in this conversation, so check this is what you want to paste."
            : "External MCP tool descriptions are loaded on this turn, so check this is what you want to paste.",
      };
    case TOOLS.findFiles: {
      // Looking through the user's own folders is free; anywhere else, or a private
      // corner (keys, browser data), is asked about like reading a file there.
      const home = context.home ?? homedir();
      const rawFolder = stringField(input, "folder")?.trim() || home;
      const folder = await resolvePath(rawFolder, context);
      if (isNetworkPath(folder)) return onAnotherMachine();
      if (isPrivatePath(folder, context)) {
        return { decision: "ask", sensitive: true, reason: SENSITIVE_REASON };
      }
      if (
        (await isHiddenHomePath(rawFolder, context)) ||
        (await isHiddenHomePath(folder, context))
      ) {
        return { decision: "ask", sensitive: true, reason: HIDDEN_HOME_REASON };
      }
      if (isInside(folder, await canonical(home))) return { decision: "allow" };
      return {
        decision: "ask",
        sensitive: false,
        reason: "This folder is outside your home folder.",
      };
    }
    case TOOLS.batchOrganize: {
      const home = effectiveContext.home ?? homedir();
      const rawDir = stringField(input, "directory")?.trim();
      const scope = stringField(input, "scope")?.trim();
      const rawTarget = rawDir
        ? rawDir
        : scope === "screenshots"
          ? join(home, "Pictures", "Screenshots")
          : join(home, "Downloads");
      if (!rawTarget || rawTarget.includes("\0")) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason: "No valid folder path was given for batch_organize.",
        };
      }
      const target = await resolvePath(rawTarget, effectiveContext);
      if (isNetworkPath(target)) return onAnotherMachine();
      if (
        isSensitivePath(target) ||
        isPrivatePath(target, effectiveContext) ||
        (await isHiddenHomePath(rawTarget, effectiveContext)) ||
        (await isHiddenHomePath(target, effectiveContext))
      ) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason:
            isSensitivePath(target) || isPrivatePath(target, effectiveContext)
              ? SENSITIVE_REASON
              : HIDDEN_HOME_REASON,
        };
      }
      if (isBroadPath(target, home)) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason: BROAD_REASON,
        };
      }
      if (isGitControlPath(rawTarget) || (await isInGitControlArea(target))) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason: GIT_CONTROL_REASON,
        };
      }
      if (visualTainted) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason: visualTaintReason(effectiveContext, `organizing files in "${target}"`),
        };
      }
      return {
        decision: "ask",
        sensitive: false,
        reason: `Organize files inside "${target}" into category subfolders.`,
      };
    }
    // Looking at these lists is free. Cancelling a reminder or stopping a job undoes
    // something the user set up, so it is checked like the other lasting changes.
    case TOOLS.reminders:
    case TOOLS.missions: {
      // Taking a stopped mission up again is the user's call every time, and theirs at
      // the PC: it reopens a step they said no to, or one that was cut off half-way
      // and that nobody has looked at since. She cannot decide that for them, and a
      // device that could ask for it could then answer the step's question itself.
      if (toolName === TOOLS.missions && missionToResume(input) !== null) {
        if (context.away) {
          throw new Error(
            replaceInternalCaptain(
              "A stopped mission is taken up again at the PC only. Tell Captain to ask for it there.",
              context.userAddress,
            ),
          );
        }
        return {
          decision: "ask",
          sensitive: false,
          rememberable: false,
          reason:
            "It stopped at a step that failed, was refused or was cut off. Taking it up runs or asks about that step again.",
        };
      }
      if (toolName === TOOLS.missions && missionToPin(input) !== null) {
        if (context.away) {
          throw new Error(
            replaceInternalCaptain(
              "Pinning a mission for devices can only be done at the PC. Tell Captain to do it there.",
              context.userAddress,
            ),
          );
        }
        return {
          decision: "ask",
          sensitive: false,
          rememberable: false,
          reason:
            "Sharing this mission lets your signed-in devices see only this mission's thread, step status, sanitized outputs, and approval cards (never your desktop chat or screen).",
          summary: {
            title: "Share this mission with your devices?",
            detail: missionToPin(input) ?? "",
            note: "Only one mission can be pinned at a time. You can unpin it anytime at the PC.",
          },
        };
      }
      if (toolName === TOOLS.missions && missionWantsUnpin(input)) {
        if (context.away) {
          throw new Error(
            replaceInternalCaptain(
              "Unpinning a mission from devices can only be done at the PC. Tell Captain to do it there.",
              context.userAddress,
            ),
          );
        }
        if (!effectiveContext.readOutsideText && !effectiveContext.mcpSchemasOffered)
          return { decision: "allow" };
        return {
          decision: "ask",
          sensitive: visualTainted,
          ...(visualTainted ? { rememberable: false } : {}),
          reason: effectiveContext.readOutsideText
            ? "She has read a web page, a file or a program's output in this conversation, so check this is something you want."
            : "External MCP tool descriptions are loaded on this turn, so check this is something you want.",
        };
      }
      if (toolName === TOOLS.missions && missionNote(input) !== null) {
        if (!effectiveContext.readOutsideText && !effectiveContext.mcpSchemasOffered)
          return { decision: "allow" };
        return {
          decision: "ask",
          sensitive: visualTainted,
          ...(visualTainted ? { rememberable: false } : {}),
          reason: effectiveContext.readOutsideText
            ? "She has read a web page, a file or a program's output in this conversation, so check this is something you want."
            : "External MCP tool descriptions are loaded on this turn, so check this is something you want.",
        };
      }
      // Local models send an empty cancel beside a real move, so move is read on its own.
      const undo =
        stringField(input, "cancel") ||
        stringField(input, "stop") ||
        (stringField(input, "move") ?? "").trim() ||
        null;
      if (!undo || (!effectiveContext.readOutsideText && !effectiveContext.mcpSchemasOffered)) {
        return { decision: "allow" };
      }
      return {
        decision: "ask",
        sensitive: visualTainted,
        ...(visualTainted ? { rememberable: false } : {}),
        reason: effectiveContext.readOutsideText
          ? "She has read a web page, a file or a program's output in this conversation, so check this is something you want."
          : "External MCP tool descriptions are loaded on this turn, so check this is something you want.",
      };
    }
    // A standing order runs again and again with nobody watching, so making one is
    // always put to the user, with the exact check. One that could not be made anyway
    // needs no question: the tool says what is wrong with it and nothing is set.
    case TOOLS.keepWatch: {
      const made = makeOrder(orderRequest(input), context.machines?.() ?? [], new Date());
      if ("problem" in made) return { decision: "allow" };
      const { order } = made;
      // Nor for one that would read a private place: the tool refuses that too.
      if (
        order.check.kind === "command" &&
        order.check.where === "here" &&
        !(await runsWithoutAsking(order.check.command, context))
      ) {
        return { decision: "allow" };
      }
      // The order the user is shown is the order that is set: the tool takes this one
      // and does not work it out a second time, when a machine may have been renamed.
      if (typeof input === "object" && input !== null) settledOrders.set(input, order);
      const summary = {
        title: "Let her keep watch on this?",
        detail: `${order.everyMinutes === 1 ? "Every minute" : `Every ${order.everyMinutes} minutes`} she will ${describeCheck(order.check)},\nand tell you when ${describeCondition(order)}${order.repeat ? ", each time it does" : ""}.`,
        note: `For: "${order.title}"`,
      };
      const ends = order.repeat
        ? "It stops by itself after a week."
        : "It stops by itself once it has told you, or after a week.";
      if (order.check.kind === "address") {
        const { address } = order.check;
        // A web address is not a look at something of the user's own: every look sends
        // the whole address to somebody's server. Text she has read could have put
        // something in it, or chosen the server.
        const unknown = context.isKnownAddress ? !context.isKnownAddress(address) : false;
        return {
          decision: "ask",
          sensitive: effectiveContext.readOutsideText === true || unknown,
          rememberable: false,
          reason: [
            `Each time, the whole address is sent to that server, so check that nothing in it is private. She learns only whether it answered. ${ends}`,
            isPlainWebAddress(address) ? null : "This address is on your own computer or network.",
            unknown ? UNKNOWN_ADDRESS_REASON : null,
            effectiveContext.readOutsideText
              ? "She has read a web page, a file or a program's output in this conversation, so check this is something you asked for."
              : null,
          ]
            .filter(Boolean)
            .join("\n"),
          summary,
        };
      }
      return {
        decision: "ask",
        sensitive: false,
        rememberable: false,
        reason: `It only looks. ${ends} You can ask her to list or cancel it.`,
        summary,
      };
    }
    // Watching only reads, so a project already in her reach is watched without a question.
    // A folder outside it, or UnrealBuildTool's shared log the first time, is put to the user
    // once, at the PC, and the tool watches the project the user was shown.
    case TOOLS.watchBuild: {
      // Only the question being asked now may stand for this call.
      if (typeof input === "object" && input !== null) settledWatches.delete(input);
      // An end that cannot be read is refused by the tool: no folder is put to the user for it.
      const until =
        typeof input === "object" && input !== null ? (input as { until?: unknown }).until : "";
      if (typeof until === "string" && until.trim() !== "") {
        if (!parseWatchUntil(until.trim(), new Date()).ok) return { decision: "allow" };
      }
      const preview = await context.buildWatchPreview?.(input);
      if (preview?.kind !== "ready" || (!preview.needsApproval && !preview.needsUbtApproval)) {
        return { decision: "allow" };
      }
      if (typeof input === "object" && input !== null) settledWatches.set(input, preview);
      return {
        decision: "ask",
        sensitive: true,
        rememberable: false,
        reason:
          "Watching reads this project's build logs, its git branch name and UnrealBuildTool's log, and nothing else.",
        summary: {
          title: "Let her watch this project's builds?",
          detail: `Read-only: ${preview.projectName}'s build logs, its git branch name, and UnrealBuildTool's log.`,
          note: preview.projectDir,
        },
      };
    }
    // A mission is taken on only with the user's yes to the whole plan, shown step by
    // step. Each step that would be asked about in conversation is asked about again
    // when it is reached: this yes is to her carrying the plan, not to its commands.
    case TOOLS.planMission: {
      const made = planMission(
        missionRequest(input),
        context.machines?.() ?? [],
        new Date(),
        context.userAddress,
      );
      // One that cannot be made is not put to the user: the tool says what is wrong.
      if ("problem" in made) return { decision: "allow" };
      if (context.away && made.mission.pinnedToDevices) {
        throw new Error(
          replaceInternalCaptain(
            "Only a mission planned at the PC can be pinned to devices. Tell Captain to pin it at the PC.",
            context.userAddress,
          ),
        );
      }
      if (typeof input === "object" && input !== null) settledMissions.set(input, made.mission);
      return {
        decision: "ask",
        sensitive: false,
        rememberable: false,
        reason:
          "She will carry this out step by step, also while you are away or she has been restarted. A step that changes something is put to you again, with its command, when she reaches it.",
        summary: {
          title: "Let her take on this mission?",
          detail: describePlan(made.mission),
          note: null,
        },
      };
    }
    // A background job is a command like any other; running unseen is no reason to ask less.
    case TOOLS.startMission: {
      const verdict = await commandVerdict(stringField(input, "command") ?? "", effectiveContext);
      if (visualTainted) {
        if (verdict.decision === "allow") {
          return {
            decision: "ask",
            sensitive: true,
            rememberable: false,
            commandRisk: "plain",
            reason: visualTaintReason(effectiveContext, "starting a background shell command"),
          };
        }
        return { ...verdict, sensitive: true, rememberable: false };
      }
      return verdict;
    }
    case TOOLS.spawnScout: {
      if (effectiveContext.locked) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason: "Vault is locked; read-only scouts cannot run until unlocked.",
        };
      }
      return { decision: "allow" };
    }
    case TOOLS.spawnIsolatedWorker: {
      const cmd = stringField(input, "command") ?? "";
      const title = stringField(input, "title") ?? "Isolated worktree worker";
      if (effectiveContext.away) {
        throw new Error(
          replaceInternalCaptain(
            "Isolated write workers can only be started at the PC. Tell Captain to ask for it there.",
            effectiveContext.userAddress,
          ),
        );
      }
      const actionPreview = buildActionPreview(TOOLS.runCommand, { command: cmd });
      return {
        decision: "ask",
        sensitive: true,
        rememberable: false,
        reason:
          "Runs a mutating command inside an isolated git worktree (and bubblewrap sandbox on Linux when available). Changes stay off your main branch until you explicitly approve a local-console merge.",
        actionPreview,
        summary: {
          title: `Run isolated worktree worker "${title.slice(0, 60)}"?`,
          detail: cmd.slice(0, 300),
          note: "Base branch stays untouched; merging requires explicit local-console approval.",
          rawCommand: cmd,
          actionPreview,
        },
      };
    }
    // Looking at the agenda is free, from another device too: it is the user's own day,
    // like their reminders. Putting something on her own list, or taking it off, is
    // checked like a reminder, since an invitation she has read could have asked for it.
    case TOOLS.agenda: {
      const action = stringField(input, "action");
      if (action !== "add" && action !== "remove") return { decision: "allow" };
      if (!effectiveContext.readOutsideText && !effectiveContext.mcpSchemasOffered)
        return { decision: "allow" };
      return {
        decision: "ask",
        sensitive: visualTainted,
        ...(visualTainted ? { rememberable: false } : {}),
        reason: effectiveContext.readOutsideText
          ? "She has read a calendar, a web page, a file or a program's output in this conversation, so check this is something you asked for."
          : "External MCP tool descriptions are loaded on this turn, so check this is something you asked for.",
      };
    }
    // These all write something she will read again later (a note, a reminder that comes
    // back as an event, a log line in the briefing), so they are checked the same way.
    case TOOLS.setReminder:
    case TOOLS.deckLog:
    case TOOLS.remember:
    case TOOLS.forget:
      if (!effectiveContext.readOutsideText && !effectiveContext.mcpSchemasOffered)
        return { decision: "allow" };
      return {
        decision: "ask",
        sensitive: visualTainted,
        ...(visualTainted ? { rememberable: false } : {}),
        reason: effectiveContext.readOutsideText
          ? "She has read a web page, a file or a program's output in this conversation, so check this is something you want her to keep."
          : "External MCP tool descriptions are loaded on this turn, so check this is something you want her to keep.",
      };
    case TOOLS.readWebPage: {
      const url = stringField(input, "url") ?? "";
      if (!isPlainWebAddress(url)) {
        return {
          decision: "ask",
          sensitive: visualTainted,
          ...(visualTainted ? { rememberable: false } : {}),
          reason: WEB_REASON,
        };
      }
      if (effectiveContext.isKnownAddress && !effectiveContext.isKnownAddress(url)) {
        return {
          decision: "ask",
          sensitive: visualTainted,
          ...(visualTainted ? { rememberable: false } : {}),
          reason: UNKNOWN_ADDRESS_REASON,
        };
      }
      if (visualTainted) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason: visualTaintReason(effectiveContext, `fetching outbound web page "${url}"`),
        };
      }
      return { decision: "allow" };
    }
    case TOOLS.open: {
      const target = stringField(input, "target") ?? "";
      if (/^https?:\/\//i.test(target)) {
        if (!isPlainWebAddress(target)) {
          return {
            decision: "ask",
            sensitive: visualTainted,
            ...(visualTainted ? { rememberable: false } : {}),
            reason: WEB_REASON,
          };
        }
        if (effectiveContext.isKnownAddress && !effectiveContext.isKnownAddress(target)) {
          return {
            decision: "ask",
            sensitive: visualTainted,
            ...(visualTainted ? { rememberable: false } : {}),
            reason: UNKNOWN_ADDRESS_REASON,
          };
        }
        if (visualTainted) {
          return {
            decision: "ask",
            sensitive: true,
            rememberable: false,
            reason: visualTaintReason(effectiveContext, `opening outbound URL "${target}"`),
          };
        }
        return { decision: "allow" };
      }
      const resolvedTarget = target.trim() ? await resolvePath(target, effectiveContext) : "";
      if (resolvedTarget && isNetworkPath(resolvedTarget)) return onAnotherMachine();
      if (
        resolvedTarget &&
        (isPrivatePath(resolvedTarget, effectiveContext) ||
          (await isHiddenHomePath(target, effectiveContext)) ||
          (await isHiddenHomePath(resolvedTarget, effectiveContext)))
      ) {
        return {
          decision: "ask",
          sensitive: true,
          ...(visualTainted ? { rememberable: false } : {}),
          reason: isPrivatePath(resolvedTarget, effectiveContext)
            ? SENSITIVE_REASON
            : HIDDEN_HOME_REASON,
        };
      }
      return {
        decision: "ask",
        sensitive: visualTainted,
        ...(visualTainted ? { rememberable: false } : {}),
        reason: "Opening a file can run it, depending on its type.",
      };
    }
    default: {
      if (toolName.startsWith("plugin:")) {
        if (effectiveContext.handsOff === true) {
          return {
            decision: "ask",
            sensitive: true,
            rememberable: false,
            reason: `Hands-off mode blocks plugin tool "${toolName}".`,
          };
        }
        if (typeof input === "object" && input !== null) {
          let candidatePaths: string[];
          try {
            candidatePaths = extractPolicyRequestPaths([input]);
          } catch (err) {
            if (err instanceof RequestPathDepthError) {
              return {
                decision: "ask",
                sensitive: true,
                rememberable: false,
                reason: SENSITIVE_REASON,
              };
            }
            throw err;
          }
          for (const rawPath of candidatePaths) {
            const resolved = await resolvePath(rawPath, effectiveContext);
            if (isNetworkPath(resolved)) return onAnotherMachine();
            if (
              isSensitivePath(rawPath) ||
              isPrivatePath(rawPath, effectiveContext) ||
              isPrivatePath(resolved, effectiveContext) ||
              (await isHiddenHomePath(rawPath, effectiveContext)) ||
              (await isHiddenHomePath(resolved, effectiveContext))
            ) {
              return {
                decision: "ask",
                sensitive: true,
                rememberable: false,
                reason:
                  isSensitivePath(rawPath) ||
                  isPrivatePath(rawPath, effectiveContext) ||
                  isPrivatePath(resolved, effectiveContext)
                    ? SENSITIVE_REASON
                    : HIDDEN_HOME_REASON,
              };
            }
            // Whether the action only reads is not known here; git's own files are asked about.
            if (isGitControlPath(rawPath) || (await isInGitControlArea(resolved))) {
              return {
                decision: "ask",
                sensitive: true,
                rememberable: false,
                reason: GIT_CONTROL_REASON,
              };
            }
          }
        }
        if (isCodeRunTestsToolName(toolName)) {
          return {
            decision: "ask",
            sensitive: false,
            rememberable: false,
            reason: `Plugin tool "${toolName}" executes repository test code on the host outside the plugin sandbox and requires per-run confirmation.`,
          };
        }
        if (effectiveContext.pluginPolicy) {
          const decided = effectiveContext.pluginPolicy(toolName, input);
          if (decided.decision === "allow" && (effectiveContext.readOutsideText || visualTainted)) {
            return {
              decision: "ask",
              sensitive: visualTainted,
              ...(visualTainted ? { rememberable: false } : {}),
              reason: visualTainted
                ? visualTaintReason(effectiveContext, `running plugin tool "${toolName}"`)
                : "She has read outside text in this conversation, so check before running a plugin action.",
            };
          }
          return decided;
        }
        return {
          decision: "ask",
          sensitive: false,
          reason: `Plugin tool "${toolName}" has not been granted standing approval.`,
        };
      }
      if (toolName.startsWith("mcp:")) {
        if (effectiveContext.mcpPolicy) {
          // `mcpPolicy` (`evaluateMcpToolVerdict`) already enforces `handsOff` and `readOutsideText`,
          // so trust its decision directly unless the visual taint latch requires step-up escalation.
          const decided = effectiveContext.mcpPolicy(toolName, input, effectiveContext);
          if (visualTainted && decided.decision === "allow") {
            return {
              decision: "ask",
              sensitive: true,
              rememberable: false,
              reason: visualTaintReason(effectiveContext, `calling external MCP tool "${toolName}"`),
            };
          }
          return decided;
        }
        return {
          decision: "ask",
          sensitive: false,
          reason: `MCP tool "${toolName}" requires confirmation before connecting or running.`,
        };
      }
      return {
        decision: "ask",
        sensitive: false,
        reason: "AI-chan has not used this tool before.",
      };
    }
  }
}

/** Where a path given to a tool really points, for showing to the user and for acting on. */
export function resolveToolPath(raw: string, context: PolicyContext): Promise<string> {
  return resolvePath(raw, context);
}

export {
  auditSecurityRules,
  type RuleAuditFinding,
  type RuleAuditInput,
  type RuleAuditReport,
  type RuleAuditSeverity,
};

/** Static security policy & rule-conflict audit across configs, standing orders, and automation rules. */
export function auditPolicyConfiguration(input: RuleAuditInput): RuleAuditReport {
  return auditSecurityRules(input);
}
