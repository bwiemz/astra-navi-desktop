/**
 * Thin compatibility barrel re-exporting all risk-classification primitives from
 * cohesive, acyclic modules under `src/core/riskRules/*`.
 *
 * What makes a thing she might touch risky: a path where passwords, keys or sign-in
 * data are kept, a shell command that reaches such a place or cannot be read, a web
 * address that points back at this computer or network. `permissions.ts` turns these
 * into allow or ask; nothing here decides.
 */

export { isPrivateIpv4, isPublicIp } from "./netAddress.ts";
export {
  decodeFileUriInput,
  isInside,
  isSamePath,
  safePercentDecode,
} from "./pathHelpers.ts";
export { hasShellExpansion } from "./shellSnapshotTargets.ts";

export {
  buildActionPreview,
  type ActionBlastRadius,
  type ActionPreview,
  type ActionPreviewType,
} from "./riskRules/actionPreview.ts";

export {
  canonical,
  expandWindowsEnvPathPrefix,
  globOverlapsStartupPersistence,
  isBroadPath,
  isDarwinRootSystemSymlink,
  isPlainWebAddress,
  isPrivatePath,
  isSensitivePath,
  isStartupPersistencePath,
  resolvePath,
} from "./riskRules/pathRiskRules.ts";

export {
  classifyToolSequenceRole,
  CONVERSATION_SEQUENCE_SESSION,
  DEFAULT_SAFE_WINDOW_ALLOWLIST,
  isAllowedWeatherPlace,
  isWindowAllowlisted,
  sanitizeVisualText,
  ToolSequenceGuard,
  type PluginActionTraits,
  type ToolSequenceClassification,
  type ToolSequenceClassifyOptions,
  type ToolSequenceEvaluation,
  type ToolSequenceEvent,
  type ToolSequenceGuardOptions,
  type ToolSequenceRole,
  type VisualCaptureSource,
  type VisualCaptureTarget,
} from "./riskRules/sequenceGuard.ts";

export {
  ANOTHER_MACHINE_REASON,
  BROAD_REASON,
  CMD_SEVERAL_COMMANDS_NOTE,
  cmdLauncherReason,
  DANGEROUS_REASON,
  GIT_CONTROL_REASON,
  gitProgramReason,
  OWN_CLI_REASON,
  OWN_CLI_UNKNOWN_REASON,
  plantedProgramReason,
  SENSITIVE_REASON,
  WEB_REASON,
} from "./riskRules/shared.ts";

export {
  classifyApprovalRisk,
  classifyCommand,
  cmdLauncherIn,
  cmdRunsSeveralCommands,
  commandReachesAnotherMachine,
  gitHooksNamed,
  gitProgramInLine,
  programInItsFolder,
  runsOwnCli,
  touchesGitControl,
  type CommandRisk,
  type OwnCodeHit,
  type PermissionRiskLevel,
} from "./riskRules/shellRiskRules.ts";
