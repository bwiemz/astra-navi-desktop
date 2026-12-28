import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { computeActiveWindowDirection, type ScreenRect } from "../shared/hologramCamera.ts";
import type { AttentionTarget } from "../shared/sharedAttention.ts";
import { findProtectedGameTarget, type AntiCheatBoundaryGuard } from "./antiCheatGuard.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import {
  isBankingWindowTitle,
  isPrivateAppName,
  isPrivateWindowTitle,
} from "./privacyDefaults.ts";
import { withoutSecrets } from "./secrets.ts";
import { listOfWords, type WordsKept } from "./wordsKept.ts";
import type {
  PriorityTier,
  ResolveTargetQuery,
  ResolveTargetResult,
  TargetBounds,
  TierTraceEntry,
} from "./semanticBridge.ts";

/**
 * Single Unified Target Binding from Show -> Gaze -> Action -> Takeover.
 *
 * Security & correctness invariants:
 * - Preserves one canonical `UnifiedTargetBinding` carrying application, window, control identity,
 *   task/request revision, project/branch/target metadata, last observed bounds, and state across
 *   `"show me"` -> `GuidedCoach` highlight/label -> geometry-only avatar gaze -> `"do that one"`.
 * - `"do that one"` NEVER reuses stale screen coordinates after a window moves or layout shifts:
 *   it MUST re-resolve `controlIdentity` fresh through `SemanticResolver` priority routing
 *   (`os_api -> connector_mcp -> accessibility -> screenshot`), verify window & control identity,
 *   verify task/request revision, enforce permissions & privacy/Game Mode guards, and fail closed
 *   when layout drifted beyond safe re-resolution or permission was declined.
 * - Geometry-only gaze output NEVER leaks window titles, file paths, app names, or secrets.
 */

export type UnifiedTargetBindingStatus =
  | "bound"
  | "highlighted"
  | "re_resolved"
  | "executed"
  | "discarded_takeover"
  | "stale_drift"
  | "permission_declined"
  | "revoked";

export interface UnifiedControlIdentity {
  /** Stable control identity (connector ID, accessibility ID/role+name, DOM/IDE locator). */
  controlId: string;
  role?: string;
  name: string;
  selector?: string;
  automationId?: string;
  password?: boolean;
  file?: string;
  line?: number;
  column?: number;
  symbol?: string;
  diagnosticCode?: string;
}

export interface UnifiedTargetStateSnapshot {
  label: string;
  enabled?: boolean;
  visible?: boolean;
  focused?: boolean;
  valuePreview?: string;
  buildStatus?: "failed" | "running" | "succeeded" | "unknown";
  errorSummary?: string;
}

export interface UnifiedTargetBinding {
  bindingId: string;
  app: string;
  windowId: string;
  windowTitle: string;
  controlIdentity: UnifiedControlIdentity;
  taskRevision: number;
  requestRevision: number;
  projectKey: string;
  branch: string;
  targetName: string;
  lastObservedBounds: TargetBounds;
  lastObservedState: UnifiedTargetStateSnapshot;
  observedAtMs: number;
  status: UnifiedTargetBindingStatus;
  /** Optional last observed containing window frame for moved-window relative drift checks. */
  lastWindowBounds?: TargetBounds;
  /** Semantic routing tier that last verified this control identity. */
  lastResolvedTier?: PriorityTier;
  /** Sanitized short display label for GuidedCoach overlay (never sent over geometry-only gaze). */
  highlightLabel?: string;
}

export interface BindUnifiedTargetInput {
  bindingId?: string;
  app: string;
  windowId: string;
  windowTitle: string;
  controlIdentity: UnifiedControlIdentity;
  taskRevision: number;
  requestRevision: number;
  projectKey?: string;
  branch?: string;
  targetName?: string;
  bounds: TargetBounds;
  windowBounds?: TargetBounds;
  state: UnifiedTargetStateSnapshot;
  status?: "bound" | "highlighted";
  lastResolvedTier?: PriorityTier;
  highlightLabel?: string;
}

export type UnifiedGazeTargetKind =
  | "none"
  | "active_window"
  | "text_caret"
  | "failing_terminal";

/**
 * Strictly geometry-and-enum-only gaze payload emitted from `UnifiedTargetBinding` / `GuidedCoach`
 * to `Stage` so Astra's avatar looks/points at the exact same highlighted control without ever
 * leaking window titles, app names, file paths, or credentials.
 */
export interface UnifiedTargetGazeSignal {
  bindingId: string | null;
  targetKind: UnifiedGazeTargetKind;
  dx: number;
  dy: number;
  confidence: number;
  holdSec?: number;
  taskRevision?: number;
  requestRevision?: number;
}

export interface FreshResolvedControl {
  controlId?: string;
  name?: string;
  role?: string;
  selector?: string;
  password?: boolean;
  windowId?: string;
  windowTitle?: string;
  app?: string;
  bounds: TargetBounds;
  windowBounds?: TargetBounds;
  state?: Partial<UnifiedTargetStateSnapshot>;
  confidence?: number;
  outsideTextTainted?: boolean;
}

export interface UnifiedBindingPermissionResult {
  allowed: boolean;
  reason?: string;
  declinedByUser?: boolean;
}

export interface SemanticResolverLike {
  resolveTarget<T>(query: ResolveTargetQuery<T>): Promise<ResolveTargetResult<T>>;
}

export interface ReResolveUnifiedBindingOptions {
  /** Action being requested (e.g. `"click"`, `"press"`, `"inspect"`). */
  action: ResolveTargetQuery["action"];
  /** Production `SemanticResolver` executing strict `os_api -> connector_mcp -> accessibility -> screenshot` order. */
  resolver: SemanticResolverLike;
  /** Tier handlers passed to `SemanticResolver.resolveTarget`. */
  osApi?: () => Promise<FreshResolvedControl | null>;
  connectorMcp?: () => Promise<FreshResolvedControl | null>;
  accessibility?: () => Promise<FreshResolvedControl | null>;
  screenshot?: () => Promise<FreshResolvedControl | null>;
  allowedTiers?: readonly PriorityTier[];
  /** Explicit permission gate evaluated BEFORE acting; fails closed if declined. */
  checkPermission?: (
    binding: UnifiedTargetBinding,
    action: ResolveTargetQuery["action"],
  ) => Promise<UnifiedBindingPermissionResult | boolean> | UnifiedBindingPermissionResult | boolean;
  /** Expected task revision (mismatch fails closed). */
  expectedTaskRevision?: number;
  /** Expected request revision (mismatch fails closed). */
  expectedRequestRevision?: number;
  /** Safety guards. */
  handsOff?: boolean;
  takeoverActive?: boolean;
  protectedGameActive?: boolean;
  antiCheatGuard?: AntiCheatBoundaryGuard | null;
  exclusionPolicy?: ExclusionPolicy | null;
  /** Maximum allowed shift in control position relative to its window origin (default `240` px). */
  maxRelativeDriftPx?: number;
  /** Maximum width/height scale ratio change before treating layout as drifted (default `2.5`). */
  maxSizeRatio?: number;
  /** Require live window containment check when `windowBounds` is returned (default `true`). */
  requireWindowContainment?: boolean;
  nowMs?: () => number;
}

export type ReResolveFailureReason =
  | "binding_not_found"
  | "binding_discarded_takeover"
  | "binding_revoked"
  | "binding_permission_declined"
  | "takeover_active"
  | "hands_off"
  | "protected_game"
  | "excluded_window"
  | "password_field"
  | "revision_mismatch"
  | "permission_declined"
  | "resolution_failed"
  | "invalid_bounds"
  | "window_identity_mismatch"
  | "control_identity_mismatch"
  | "stale_coordinates_outside_window"
  | "layout_drift_unsafe";

export interface ReResolveUnifiedBindingResult {
  ok: boolean;
  binding: UnifiedTargetBinding | null;
  previousBounds: TargetBounds | null;
  resolvedBounds: TargetBounds | null;
  tier: PriorityTier | null;
  movedFromPreviousBounds: boolean;
  usedStaleCoordinates: false;
  permissionDeclined: boolean;
  reason?: ReResolveFailureReason;
  detail?: string;
  trace: TierTraceEntry[];
}

export interface ExecuteBoundActionResult<T = unknown> {
  ok: boolean;
  executed: boolean;
  binding: UnifiedTargetBinding | null;
  resolvedBounds: TargetBounds | null;
  tier: PriorityTier | null;
  usedStaleCoordinates: false;
  permissionDeclined: boolean;
  reason?: ReResolveFailureReason | "action_failed";
  detail?: string;
  output?: T;
  trace: TierTraceEntry[];
}

export interface UnifiedTargetBindingRegistryOptions {
  exclusionPolicy?: () => ExclusionPolicy | null | undefined;
  antiCheatGuard?: () => AntiCheatBoundaryGuard | null | undefined;
  nowMs?: () => number;
  maxBindings?: number;
}

const PASSWORD_ROLE_RE = /\b(?:password|passphrase|pin|secret|secure\s*text|axsecuretextfield)\b/i;
const TERMINAL_OR_BUILD_APP_RE =
  /\b(?:terminal|konsole|alacritty|kitty|wezterm|iterm|powershell|cmd|wt|unreal|ubt|rider|vscode|code)\b/i;
const MUTATING_TARGET_ACTIONS: ReadonlySet<ResolveTargetQuery["action"]> = new Set([
  "press",
  "click",
  "fill",
  "type",
  "key",
  "scroll",
]);

function sanitizeShort(value: string | undefined, maxChars = 160): string {
  if (!value) return "";
  return withoutSecrets(value).replace(/\s+/g, " ").trim().slice(0, maxChars);
}

export function isValidTargetBounds(bounds: TargetBounds | null | undefined): bounds is TargetBounds {
  return Boolean(
    bounds &&
      Number.isFinite(bounds.x) &&
      Number.isFinite(bounds.y) &&
      Number.isFinite(bounds.width) &&
      Number.isFinite(bounds.height) &&
      bounds.width > 0 &&
      bounds.height > 0,
  );
}

function cloneBounds(bounds: TargetBounds): TargetBounds {
  return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
}

function cloneBinding(binding: UnifiedTargetBinding): UnifiedTargetBinding {
  return {
    ...binding,
    controlIdentity: { ...binding.controlIdentity },
    lastObservedBounds: cloneBounds(binding.lastObservedBounds),
    lastObservedState: { ...binding.lastObservedState },
    ...(binding.lastWindowBounds ? { lastWindowBounds: cloneBounds(binding.lastWindowBounds) } : {}),
  };
}

function isPasswordIdentity(identity: {
  role?: string;
  name?: string;
  selector?: string;
  password?: boolean;
}): boolean {
  if (identity.password === true) return true;
  return (
    PASSWORD_ROLE_RE.test(identity.role ?? "") ||
    PASSWORD_ROLE_RE.test(identity.name ?? "") ||
    PASSWORD_ROLE_RE.test(identity.selector ?? "")
  );
}

function boundsEqual(a: TargetBounds, b: TargetBounds): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function isBoundsContainedInWindow(control: TargetBounds, win: TargetBounds, marginPx = 12): boolean {
  const cx = control.x + control.width / 2;
  const cy = control.y + control.height / 2;
  return (
    cx >= win.x - marginPx &&
    cy >= win.y - marginPx &&
    cx <= win.x + win.width + marginPx &&
    cy <= win.y + win.height + marginPx &&
    control.x >= win.x - marginPx * 2 &&
    control.y >= win.y - marginPx * 2 &&
    control.x + control.width <= win.x + win.width + marginPx * 2 &&
    control.y + control.height <= win.y + win.height + marginPx * 2
  );
}

function checkPrivacyAndGameGuards(input: {
  app: string;
  windowTitle: string;
  file?: string;
  projectKey?: string;
  controlIdentity?: { role?: string; name?: string; selector?: string; password?: boolean };
  exclusionPolicy?: ExclusionPolicy | null;
  antiCheatGuard?: AntiCheatBoundaryGuard | null;
  protectedGameActive?: boolean;
}): { blocked: false } | { blocked: true; reason: ReResolveFailureReason; detail: string } {
  if (
    input.protectedGameActive === true ||
    input.antiCheatGuard?.isVirtualHidLocked() ||
    findProtectedGameTarget(input.app, input.windowTitle)
  ) {
    return {
      blocked: true,
      reason: "protected_game",
      detail: "Unified target binding refused over a protected or fullscreen game surface.",
    };
  }
  if (
    isPrivateAppName(input.app) ||
    isPrivateWindowTitle(input.windowTitle) ||
    isBankingWindowTitle(input.windowTitle)
  ) {
    return {
      blocked: true,
      reason: "excluded_window",
      detail: "Unified target binding refused for a private or banking window.",
    };
  }
  if (input.exclusionPolicy) {
    const excluded = input.exclusionPolicy.isExcluded({
      app: input.app,
      title: input.windowTitle,
      path: input.file ?? input.projectKey,
    });
    if (excluded) {
      return {
        blocked: true,
        reason: "excluded_window",
        detail: "Unified target binding excluded by ExclusionPolicy.",
      };
    }
  }
  if (input.controlIdentity && isPasswordIdentity(input.controlIdentity)) {
    return {
      blocked: true,
      reason: "password_field",
      detail: "Unified target binding refused over a password or secure input control.",
    };
  }
  return { blocked: false };
}

function normalizeAppKey(value: string): string {
  return value.trim().toLowerCase().replace(/[\s._-]+/g, "");
}

function normalizeIdentityText(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

function controlIdentityMatches(
  expected: UnifiedControlIdentity,
  fresh: FreshResolvedControl,
): boolean {
  // Reject explicit role mismatches whenever both expected and freshly resolved roles are present.
  if (
    expected.role &&
    fresh.role &&
    normalizeIdentityText(expected.role) !== normalizeIdentityText(fresh.role)
  ) {
    return false;
  }
  if (fresh.controlId && expected.controlId) {
    return normalizeIdentityText(fresh.controlId) === normalizeIdentityText(expected.controlId);
  }
  if (fresh.selector && expected.selector) {
    return normalizeIdentityText(fresh.selector) === normalizeIdentityText(expected.selector);
  }
  if (fresh.name && expected.name) {
    return normalizeIdentityText(fresh.name) === normalizeIdentityText(expected.name);
  }
  return false;
}

/**
 * Projects a `UnifiedTargetBinding` (or raw verified control bounds) into a strictly
 * geometry-and-enum-only gaze signal so Astra's avatar looks/points at the exact same highlighted
 * control without leaking window titles, app names, or file paths.
 */
export function computeUnifiedTargetGazeSignal(input: {
  binding?: UnifiedTargetBinding | null;
  targetRect?: TargetBounds | null;
  stageRect: ScreenRect | null;
  handsOff?: boolean;
  buildFailing?: boolean;
  isCodeTarget?: boolean;
  holdSec?: number;
}): UnifiedTargetGazeSignal {
  if (input.handsOff === true || !input.stageRect) {
    return { bindingId: null, targetKind: "none", dx: 0, dy: 0, confidence: 0 };
  }

  const binding = input.binding ?? null;
  if (
    binding &&
    (binding.status === "discarded_takeover" ||
      binding.status === "revoked" ||
      binding.status === "permission_declined" ||
      binding.status === "stale_drift")
  ) {
    return { bindingId: binding.bindingId, targetKind: "none", dx: 0, dy: 0, confidence: 0 };
  }

  const rect = input.targetRect ?? binding?.lastObservedBounds ?? null;
  if (!isValidTargetBounds(rect)) {
    return {
      bindingId: binding?.bindingId ?? null,
      targetKind: "none",
      dx: 0,
      dy: 0,
      confidence: 0,
    };
  }

  const dir = computeActiveWindowDirection({
    stageBounds: input.stageRect,
    activeWindowBounds: rect,
  });
  if (!dir) {
    return {
      bindingId: binding?.bindingId ?? null,
      targetKind: "none",
      dx: 0,
      dy: 0,
      confidence: 0,
    };
  }

  const failing =
    input.buildFailing === true ||
    binding?.lastObservedState.buildStatus === "failed" ||
    Boolean(
      binding &&
        TERMINAL_OR_BUILD_APP_RE.test(binding.app) &&
        /\b(?:error|fail)/i.test(binding.lastObservedState.label),
    );
  const codeTarget =
    input.isCodeTarget === true ||
    Boolean(binding?.controlIdentity.file || binding?.controlIdentity.line);

  const targetKind: UnifiedGazeTargetKind = failing
    ? "failing_terminal"
    : codeTarget
      ? "text_caret"
      : "active_window";

  return {
    bindingId: binding?.bindingId ?? null,
    targetKind,
    dx: dir.dx,
    dy: dir.dy,
    confidence: failing ? 0.96 : 0.9,
    holdSec: Math.max(0.35, Math.min(3.0, input.holdSec ?? 1.8)),
    ...(binding ? { taskRevision: binding.taskRevision, requestRevision: binding.requestRevision } : {}),
  };
}

/**
 * Re-resolves a `UnifiedTargetBinding` fresh through `SemanticResolver` priority routing
 * (`os_api -> connector_mcp -> accessibility -> screenshot`), checking permissions, revisions,
 * window/control identity, and layout drift.
 *
 * NEVER reuses `binding.lastObservedBounds` as action coordinates.
 */
export async function reResolveUnifiedTargetBinding(
  binding: UnifiedTargetBinding,
  options: ReResolveUnifiedBindingOptions,
): Promise<ReResolveUnifiedBindingResult> {
  const nowMs = options.nowMs ?? (() => performance.now());
  const prevBounds = cloneBounds(binding.lastObservedBounds);

  if (options.handsOff === true) {
    return {
      ok: false,
      binding: cloneBinding(binding),
      previousBounds: prevBounds,
      resolvedBounds: null,
      tier: null,
      movedFromPreviousBounds: false,
      usedStaleCoordinates: false,
      permissionDeclined: false,
      reason: "hands_off",
      detail: "Blocked action re-resolution because Hands-Off is active.",
      trace: [],
    };
  }

  if (options.takeoverActive === true) {
    return {
      ok: false,
      binding: cloneBinding({ ...binding, status: "discarded_takeover" }),
      previousBounds: prevBounds,
      resolvedBounds: null,
      tier: null,
      movedFromPreviousBounds: false,
      usedStaleCoordinates: false,
      permissionDeclined: false,
      reason: "takeover_active",
      detail: "User pointer takeover is active; pending bound action discarded.",
      trace: [],
    };
  }

  if (binding.status === "discarded_takeover") {
    return {
      ok: false,
      binding: cloneBinding(binding),
      previousBounds: prevBounds,
      resolvedBounds: null,
      tier: null,
      movedFromPreviousBounds: false,
      usedStaleCoordinates: false,
      permissionDeclined: false,
      reason: "binding_discarded_takeover",
      detail: "Bound target was already discarded by pointer takeover.",
      trace: [],
    };
  }
  if (binding.status === "revoked") {
    return {
      ok: false,
      binding: cloneBinding(binding),
      previousBounds: prevBounds,
      resolvedBounds: null,
      tier: null,
      movedFromPreviousBounds: false,
      usedStaleCoordinates: false,
      permissionDeclined: false,
      reason: "binding_revoked",
      detail: "Bound target was revoked.",
      trace: [],
    };
  }
  if (binding.status === "permission_declined") {
    return {
      ok: false,
      binding: cloneBinding(binding),
      previousBounds: prevBounds,
      resolvedBounds: null,
      tier: null,
      movedFromPreviousBounds: false,
      usedStaleCoordinates: false,
      permissionDeclined: true,
      reason: "binding_permission_declined",
      detail: "Permission was previously declined for this bound target.",
      trace: [],
    };
  }

  const guard = checkPrivacyAndGameGuards({
    app: binding.app,
    windowTitle: binding.windowTitle,
    file: binding.controlIdentity.file,
    projectKey: binding.projectKey,
    controlIdentity: binding.controlIdentity,
    exclusionPolicy: options.exclusionPolicy,
    antiCheatGuard: options.antiCheatGuard,
    protectedGameActive: options.protectedGameActive,
  });
  if (guard.blocked) {
    return {
      ok: false,
      binding: cloneBinding(binding),
      previousBounds: prevBounds,
      resolvedBounds: null,
      tier: null,
      movedFromPreviousBounds: false,
      usedStaleCoordinates: false,
      permissionDeclined: false,
      reason: guard.reason,
      detail: guard.detail,
      trace: [],
    };
  }

  if (
    (options.expectedTaskRevision !== undefined &&
      binding.taskRevision !== options.expectedTaskRevision) ||
    (options.expectedRequestRevision !== undefined &&
      binding.requestRevision !== options.expectedRequestRevision)
  ) {
    return {
      ok: false,
      binding: cloneBinding({ ...binding, status: "stale_drift" }),
      previousBounds: prevBounds,
      resolvedBounds: null,
      tier: null,
      movedFromPreviousBounds: false,
      usedStaleCoordinates: false,
      permissionDeclined: false,
      reason: "revision_mismatch",
      detail: `Binding revision (task=${binding.taskRevision}, req=${binding.requestRevision}) does not match expected revision.`,
      trace: [],
    };
  }

  // Permission check runs BEFORE dispatching or trusting mutating resolution.
  // Mutating UI actions fail closed if no permission gate is supplied.
  if (MUTATING_TARGET_ACTIONS.has(options.action) && !options.checkPermission) {
    return {
      ok: false,
      binding: cloneBinding({ ...binding, status: "permission_declined" }),
      previousBounds: prevBounds,
      resolvedBounds: null,
      tier: null,
      movedFromPreviousBounds: false,
      usedStaleCoordinates: false,
      permissionDeclined: true,
      reason: "permission_declined",
      detail: `Mutating action "${options.action}" requires an explicit permission check.`,
      trace: [],
    };
  }
  if (options.checkPermission) {
    const rawPerm = await options.checkPermission(cloneBinding(binding), options.action);
    const allowed = typeof rawPerm === "boolean" ? rawPerm : rawPerm.allowed === true;
    if (!allowed) {
      const detail =
        typeof rawPerm === "object" && rawPerm.reason
          ? rawPerm.reason
          : "Permission declined for bound control action.";
      return {
        ok: false,
        binding: cloneBinding({ ...binding, status: "permission_declined" }),
        previousBounds: prevBounds,
        resolvedBounds: null,
        tier: null,
        movedFromPreviousBounds: false,
        usedStaleCoordinates: false,
        permissionDeclined: true,
        reason: "permission_declined",
        detail,
        trace: [],
      };
    }
  }

  const resolved = await options.resolver.resolveTarget<FreshResolvedControl>({
    action: options.action,
    target: binding.controlIdentity.controlId,
    window: {
      id: binding.windowId,
      app: binding.app,
      title: binding.windowTitle,
    },
    osApi: options.osApi,
    connectorMcp: options.connectorMcp,
    accessibility: options.accessibility,
    screenshot: options.screenshot,
    ...(options.allowedTiers ? { allowedTiers: options.allowedTiers } : {}),
  });

  if (!resolved.ok || !resolved.target || !resolved.tier) {
    return {
      ok: false,
      binding: cloneBinding({ ...binding, status: "stale_drift" }),
      previousBounds: prevBounds,
      resolvedBounds: null,
      tier: null,
      movedFromPreviousBounds: false,
      usedStaleCoordinates: false,
      permissionDeclined: false,
      reason: "resolution_failed",
      detail: resolved.reason ?? "Could not re-resolve control identity through SemanticResolver.",
      trace: resolved.trace,
    };
  }

  const fresh = resolved.target;

  // Re-check privacy, password, and game guards on the freshly resolved live window/control.
  const freshGuard = checkPrivacyAndGameGuards({
    app: fresh.app ?? binding.app,
    windowTitle: fresh.windowTitle ?? binding.windowTitle,
    file: binding.controlIdentity.file,
    projectKey: binding.projectKey,
    controlIdentity: {
      role: fresh.role ?? binding.controlIdentity.role,
      name: fresh.name ?? binding.controlIdentity.name,
      selector: fresh.selector ?? binding.controlIdentity.selector,
      password: fresh.password ?? binding.controlIdentity.password,
    },
    exclusionPolicy: options.exclusionPolicy,
    antiCheatGuard: options.antiCheatGuard,
    protectedGameActive: options.protectedGameActive,
  });
  if (freshGuard.blocked) {
    return {
      ok: false,
      binding: cloneBinding({ ...binding, status: "revoked" }),
      previousBounds: prevBounds,
      resolvedBounds: null,
      tier: resolved.tier,
      movedFromPreviousBounds: false,
      usedStaleCoordinates: false,
      permissionDeclined: false,
      reason: freshGuard.reason,
      detail: freshGuard.detail,
      trace: resolved.trace,
    };
  }

  if (!isValidTargetBounds(fresh.bounds)) {
    return {
      ok: false,
      binding: cloneBinding({ ...binding, status: "stale_drift" }),
      previousBounds: prevBounds,
      resolvedBounds: null,
      tier: resolved.tier,
      movedFromPreviousBounds: false,
      usedStaleCoordinates: false,
      permissionDeclined: false,
      reason: "invalid_bounds",
      detail: "Freshly resolved control returned invalid bounds.",
      trace: resolved.trace,
    };
  }

  // Verify window identity match.
  if (fresh.windowId && binding.windowId && fresh.windowId !== binding.windowId) {
    return {
      ok: false,
      binding: cloneBinding({ ...binding, status: "stale_drift" }),
      previousBounds: prevBounds,
      resolvedBounds: null,
      tier: resolved.tier,
      movedFromPreviousBounds: false,
      usedStaleCoordinates: false,
      permissionDeclined: false,
      reason: "window_identity_mismatch",
      detail: `Window identity changed (${binding.windowId} -> ${fresh.windowId}); refusing action.`,
      trace: resolved.trace,
    };
  }
  if (
    fresh.app &&
    binding.app &&
    normalizeAppKey(fresh.app) !== normalizeAppKey(binding.app)
  ) {
    return {
      ok: false,
      binding: cloneBinding({ ...binding, status: "stale_drift" }),
      previousBounds: prevBounds,
      resolvedBounds: null,
      tier: resolved.tier,
      movedFromPreviousBounds: false,
      usedStaleCoordinates: false,
      permissionDeclined: false,
      reason: "window_identity_mismatch",
      detail: `Window app changed (${binding.app} -> ${fresh.app}); refusing action.`,
      trace: resolved.trace,
    };
  }

  // Verify control identity match.
  if (!controlIdentityMatches(binding.controlIdentity, fresh)) {
    return {
      ok: false,
      binding: cloneBinding({ ...binding, status: "stale_drift" }),
      previousBounds: prevBounds,
      resolvedBounds: null,
      tier: resolved.tier,
      movedFromPreviousBounds: false,
      usedStaleCoordinates: false,
      permissionDeclined: false,
      reason: "control_identity_mismatch",
      detail: `Freshly resolved control does not match bound control "${binding.controlIdentity.controlId}".`,
      trace: resolved.trace,
    };
  }

  // Verify freshly resolved bounds lie inside the live window (catches stale pre-move coordinates!).
  const requireContainment = options.requireWindowContainment ?? true;
  if (requireContainment && fresh.windowBounds && isValidTargetBounds(fresh.windowBounds)) {
    if (!isBoundsContainedInWindow(fresh.bounds, fresh.windowBounds)) {
      return {
        ok: false,
        binding: cloneBinding({ ...binding, status: "stale_drift" }),
        previousBounds: prevBounds,
        resolvedBounds: null,
        tier: resolved.tier,
        movedFromPreviousBounds: false,
        usedStaleCoordinates: false,
        permissionDeclined: false,
        reason: "stale_coordinates_outside_window",
        detail: "Resolved control coordinates lie outside the live window frame; refusing stale coordinates.",
        trace: resolved.trace,
      };
    }
  }

  // Check relative layout drift safety (window moves preserve relative offset; massive layout reshape fails closed).
  const maxSizeRatio = Math.max(1.1, options.maxSizeRatio ?? 2.5);
  const widthRatio = Math.max(
    fresh.bounds.width / prevBounds.width,
    prevBounds.width / fresh.bounds.width,
  );
  const heightRatio = Math.max(
    fresh.bounds.height / prevBounds.height,
    prevBounds.height / fresh.bounds.height,
  );
  if (widthRatio > maxSizeRatio || heightRatio > maxSizeRatio) {
    return {
      ok: false,
      binding: cloneBinding({ ...binding, status: "stale_drift" }),
      previousBounds: prevBounds,
      resolvedBounds: null,
      tier: resolved.tier,
      movedFromPreviousBounds: false,
      usedStaleCoordinates: false,
      permissionDeclined: false,
      reason: "layout_drift_unsafe",
      detail: `Control geometry scaled beyond safe tolerance (${widthRatio.toFixed(2)}x / ${heightRatio.toFixed(2)}x).`,
      trace: resolved.trace,
    };
  }

  if (
    binding.lastWindowBounds &&
    isValidTargetBounds(binding.lastWindowBounds) &&
    fresh.windowBounds &&
    isValidTargetBounds(fresh.windowBounds)
  ) {
    const prevRelX = prevBounds.x - binding.lastWindowBounds.x;
    const prevRelY = prevBounds.y - binding.lastWindowBounds.y;
    const nextRelX = fresh.bounds.x - fresh.windowBounds.x;
    const nextRelY = fresh.bounds.y - fresh.windowBounds.y;
    const relDrift = Math.hypot(nextRelX - prevRelX, nextRelY - prevRelY);
    const maxRelDrift = Math.max(1, options.maxRelativeDriftPx ?? 240);
    if (relDrift > maxRelDrift) {
      return {
        ok: false,
        binding: cloneBinding({ ...binding, status: "stale_drift" }),
        previousBounds: prevBounds,
        resolvedBounds: null,
        tier: resolved.tier,
        movedFromPreviousBounds: false,
        usedStaleCoordinates: false,
        permissionDeclined: false,
        reason: "layout_drift_unsafe",
        detail: `Control shifted ${Math.round(relDrift)} px inside its window (limit ${maxRelDrift} px); refusing blind click.`,
        trace: resolved.trace,
      };
    }
  }

  const updated: UnifiedTargetBinding = cloneBinding({
    ...binding,
    windowTitle: sanitizeShort(fresh.windowTitle ?? binding.windowTitle, 180) || binding.windowTitle,
    lastObservedBounds: cloneBounds(fresh.bounds),
    ...(fresh.windowBounds && isValidTargetBounds(fresh.windowBounds)
      ? { lastWindowBounds: cloneBounds(fresh.windowBounds) }
      : {}),
    lastObservedState: {
      ...binding.lastObservedState,
      ...(fresh.state ?? {}),
      label: sanitizeShort(fresh.state?.label ?? binding.lastObservedState.label, 160) || binding.lastObservedState.label,
    },
    observedAtMs: nowMs(),
    lastResolvedTier: resolved.tier,
    status: "re_resolved",
  });

  return {
    ok: true,
    binding: updated,
    previousBounds: prevBounds,
    resolvedBounds: cloneBounds(fresh.bounds),
    tier: resolved.tier,
    movedFromPreviousBounds: !boundsEqual(prevBounds, fresh.bounds),
    usedStaleCoordinates: false,
    permissionDeclined: false,
    trace: resolved.trace,
  };
}

/**
 * Tracks canonical `UnifiedTargetBinding` instances across `"show me"` -> `GuidedCoach` ->
 * geometry-only avatar gaze -> `"do that one"` re-resolution -> takeover invalidation.
 */
export class UnifiedTargetBindingRegistry {
  private readonly exclusionPolicy?: () => ExclusionPolicy | null | undefined;
  private readonly antiCheatGuard?: () => AntiCheatBoundaryGuard | null | undefined;
  private readonly nowMs: () => number;
  private readonly maxBindings: number;
  private readonly bindings = new Map<string, UnifiedTargetBinding>();
  private activeBindingId: string | null = null;

  /** What the windows and controls he pointed at are called. */
  readonly words: WordsKept = listOfWords<UnifiedTargetBinding>({
    all: () => [...this.bindings.values()],
    words: ({ controlIdentity: control, ...at }) => [
      ...[at.windowId, at.windowTitle, at.projectKey, at.branch, at.targetName, at.highlightLabel],
      ...[control.controlId, control.name, control.file, control.symbol],
    ],
    // `observedAtMs` is of a clock that starts with the program.
    at: () => null,
    remove: (gone) => {
      for (const { bindingId } of gone) {
        this.revoke(bindingId);
        this.bindings.delete(bindingId);
      }
    },
  });

  constructor(options: UnifiedTargetBindingRegistryOptions = {}) {
    this.exclusionPolicy = options.exclusionPolicy;
    this.antiCheatGuard = options.antiCheatGuard;
    this.nowMs = options.nowMs ?? (() => performance.now());
    this.maxBindings = Math.max(4, Math.min(64, Math.trunc(options.maxBindings ?? 24)));
  }

  bindTarget(input: BindUnifiedTargetInput): UnifiedTargetBinding {
    if (!isValidTargetBounds(input.bounds)) {
      throw new Error("UnifiedTargetBinding requires finite positive target bounds.");
    }
    const controlId = sanitizeShort(input.controlIdentity.controlId, 180);
    if (!controlId) {
      throw new Error("UnifiedTargetBinding requires a non-empty controlIdentity.controlId.");
    }

    const app = sanitizeShort(input.app, 120) || "unknown";
    const windowId = sanitizeShort(input.windowId, 120) || "unknown-window";
    const windowTitle = sanitizeShort(input.windowTitle, 180) || app;
    const projectKey = sanitizeShort(input.projectKey, 260);
    const branch = sanitizeShort(input.branch, 120);
    const targetName = sanitizeShort(input.targetName, 120);

    const guard = checkPrivacyAndGameGuards({
      app,
      windowTitle,
      file: input.controlIdentity.file,
      projectKey,
      controlIdentity: input.controlIdentity,
      exclusionPolicy: this.exclusionPolicy?.() ?? null,
      antiCheatGuard: this.antiCheatGuard?.() ?? null,
    });
    if (guard.blocked) {
      throw new Error(guard.detail);
    }

    const bindingId = sanitizeShort(input.bindingId, 120) || `utb_${randomUUID()}`;
    const binding: UnifiedTargetBinding = {
      bindingId,
      app,
      windowId,
      windowTitle,
      controlIdentity: {
        ...input.controlIdentity,
        controlId,
        name: sanitizeShort(input.controlIdentity.name, 160) || controlId,
        ...(input.controlIdentity.role
          ? { role: sanitizeShort(input.controlIdentity.role, 80) }
          : {}),
        ...(input.controlIdentity.selector
          ? { selector: sanitizeShort(input.controlIdentity.selector, 160) }
          : {}),
      },
      taskRevision: Math.max(0, Math.trunc(input.taskRevision)),
      requestRevision: Math.max(0, Math.trunc(input.requestRevision)),
      projectKey,
      branch,
      targetName,
      lastObservedBounds: cloneBounds(input.bounds),
      lastObservedState: {
        ...input.state,
        label: sanitizeShort(input.state.label, 160) || sanitizeShort(input.controlIdentity.name, 160) || controlId,
      },
      observedAtMs: this.nowMs(),
      status: input.status ?? "bound",
      ...(input.windowBounds && isValidTargetBounds(input.windowBounds)
        ? { lastWindowBounds: cloneBounds(input.windowBounds) }
        : {}),
      ...(input.lastResolvedTier ? { lastResolvedTier: input.lastResolvedTier } : {}),
      ...(input.highlightLabel ? { highlightLabel: sanitizeShort(input.highlightLabel, 120) } : {}),
    };

    this.bindings.set(bindingId, binding);
    this.activeBindingId = bindingId;
    while (this.bindings.size > this.maxBindings) {
      const oldest = this.bindings.keys().next().value;
      if (!oldest || oldest === this.activeBindingId) break;
      this.bindings.delete(oldest);
    }
    return cloneBinding(binding);
  }

  /** Helper bridging a `SharedAttention` `AttentionTarget` into a canonical `UnifiedTargetBinding`. */
  bindFromAttentionTarget(input: {
    attention: AttentionTarget;
    controlIdentity: UnifiedControlIdentity;
    bounds: TargetBounds;
    windowBounds?: TargetBounds;
    taskRevision: number;
    requestRevision: number;
    branch?: string;
    targetName?: string;
    buildStatus?: UnifiedTargetStateSnapshot["buildStatus"];
    errorSummary?: string;
    status?: "bound" | "highlighted";
  }): UnifiedTargetBinding {
    return this.bindTarget({
      app: input.attention.app,
      windowId: input.attention.windowId ?? `att:${input.attention.id}`,
      windowTitle: input.attention.windowTitle ?? input.attention.label,
      controlIdentity: {
        ...input.controlIdentity,
        ...(input.attention.file && !input.controlIdentity.file ? { file: input.attention.file } : {}),
        ...(input.attention.line && !input.controlIdentity.line ? { line: input.attention.line } : {}),
        ...(input.attention.symbol && !input.controlIdentity.symbol
          ? { symbol: input.attention.symbol }
          : {}),
      },
      taskRevision: input.taskRevision,
      requestRevision: input.requestRevision,
      projectKey: input.attention.projectPath ?? input.attention.projectName ?? "",
      branch: input.branch ?? "",
      targetName: input.targetName ?? input.attention.projectName ?? input.attention.label,
      bounds: input.bounds,
      windowBounds: input.windowBounds,
      state: {
        label: input.attention.label,
        visible: true,
        ...(input.buildStatus ? { buildStatus: input.buildStatus } : {}),
        ...(input.errorSummary ? { errorSummary: input.errorSummary } : {}),
      },
      status: input.status ?? "bound",
      highlightLabel: input.attention.label,
    });
  }

  markHighlighted(
    bindingId: string,
    updates: {
      bounds?: TargetBounds;
      windowBounds?: TargetBounds;
      highlightLabel?: string;
    } = {},
  ): UnifiedTargetBinding | null {
    const existing = this.bindings.get(bindingId);
    if (!existing) return null;
    if (existing.status === "discarded_takeover" || existing.status === "revoked") {
      return cloneBinding(existing);
    }
    if (updates.bounds && isValidTargetBounds(updates.bounds)) {
      existing.lastObservedBounds = cloneBounds(updates.bounds);
    }
    if (updates.windowBounds && isValidTargetBounds(updates.windowBounds)) {
      existing.lastWindowBounds = cloneBounds(updates.windowBounds);
    }
    if (updates.highlightLabel) {
      existing.highlightLabel = sanitizeShort(updates.highlightLabel, 120);
    }
    existing.status = "highlighted";
    existing.observedAtMs = this.nowMs();
    this.activeBindingId = existing.bindingId;
    return cloneBinding(existing);
  }

  get(bindingId: string): UnifiedTargetBinding | null {
    const found = this.bindings.get(bindingId);
    return found ? cloneBinding(found) : null;
  }

  getActive(): UnifiedTargetBinding | null {
    if (!this.activeBindingId) return null;
    return this.get(this.activeBindingId);
  }

  list(): UnifiedTargetBinding[] {
    return [...this.bindings.values()].map(cloneBinding);
  }

  /**
   * Immediately marks ALL active pending bindings as `"discarded_takeover"` so a pending
   * `"do that one"` click can never execute after user mouse/keyboard takeover.
   */
  invalidateForTakeover(): string[] {
    const discarded: string[] = [];
    for (const binding of this.bindings.values()) {
      if (
        binding.status === "bound" ||
        binding.status === "highlighted" ||
        binding.status === "re_resolved"
      ) {
        binding.status = "discarded_takeover";
        discarded.push(binding.bindingId);
      }
    }
    return discarded;
  }

  revoke(bindingId: string): boolean {
    const binding = this.bindings.get(bindingId);
    if (!binding) return false;
    binding.status = "revoked";
    if (this.activeBindingId === bindingId) {
      this.activeBindingId = null;
    }
    return true;
  }

  /** Revokes all active non-terminal bindings (used on full `cancel_task`). */
  revokeAllActive(): string[] {
    const revoked: string[] = [];
    for (const binding of this.bindings.values()) {
      if (
        binding.status === "bound" ||
        binding.status === "highlighted" ||
        binding.status === "re_resolved"
      ) {
        binding.status = "revoked";
        revoked.push(binding.bindingId);
      }
    }
    this.activeBindingId = null;
    return revoked;
  }

  toGeometryOnlyGazeSignal(
    stageRect: ScreenRect | null,
    options: { bindingId?: string; handsOff?: boolean; holdSec?: number } = {},
  ): UnifiedTargetGazeSignal {
    const binding = options.bindingId
      ? this.get(options.bindingId)
      : this.getActive();
    return computeUnifiedTargetGazeSignal({
      binding,
      stageRect,
      handsOff: options.handsOff,
      holdSec: options.holdSec,
    });
  }

  /**
   * Re-resolves a bound target fresh through `SemanticResolver` for `"do that one"` and updates
   * the registry record with the live state or fail-closed status.
   */
  async reResolve(
    bindingId: string | undefined,
    options: ReResolveUnifiedBindingOptions,
  ): Promise<ReResolveUnifiedBindingResult> {
    const id = bindingId ?? this.activeBindingId;
    const existing = id ? this.bindings.get(id) : undefined;
    if (!existing) {
      return {
        ok: false,
        binding: null,
        previousBounds: null,
        resolvedBounds: null,
        tier: null,
        movedFromPreviousBounds: false,
        usedStaleCoordinates: false,
        permissionDeclined: false,
        reason: "binding_not_found",
        detail: "No active UnifiedTargetBinding found.",
        trace: [],
      };
    }

    const prevBounds = cloneBounds(existing.lastObservedBounds);
    const result = await reResolveUnifiedTargetBinding(existing, {
      ...options,
      exclusionPolicy: options.exclusionPolicy ?? this.exclusionPolicy?.() ?? null,
      antiCheatGuard: options.antiCheatGuard ?? this.antiCheatGuard?.() ?? null,
      nowMs: options.nowMs ?? this.nowMs,
    });

    // Re-read the live entry AFTER the async re-resolution so a concurrent invalidateForTakeover()
    // or revoke() during permission/resolver await can NEVER be overwritten back to "re_resolved".
    const liveAfter = this.bindings.get(existing.bindingId);
    if (!liveAfter) {
      return {
        ok: false,
        binding: null,
        previousBounds: prevBounds,
        resolvedBounds: null,
        tier: null,
        movedFromPreviousBounds: false,
        usedStaleCoordinates: false,
        permissionDeclined: false,
        reason: "binding_not_found",
        detail: "Bound target was removed while re-resolution was in flight.",
        trace: result.trace,
      };
    }
    if (liveAfter.status === "discarded_takeover") {
      return {
        ok: false,
        binding: cloneBinding(liveAfter),
        previousBounds: prevBounds,
        resolvedBounds: null,
        tier: null,
        movedFromPreviousBounds: false,
        usedStaleCoordinates: false,
        permissionDeclined: false,
        reason: "binding_discarded_takeover",
        detail: "Bound target was discarded by pointer takeover while re-resolution was in flight.",
        trace: result.trace,
      };
    }
    if (liveAfter.status === "revoked") {
      return {
        ok: false,
        binding: cloneBinding(liveAfter),
        previousBounds: prevBounds,
        resolvedBounds: null,
        tier: null,
        movedFromPreviousBounds: false,
        usedStaleCoordinates: false,
        permissionDeclined: false,
        reason: "binding_revoked",
        detail: "Bound target was revoked while re-resolution was in flight.",
        trace: result.trace,
      };
    }

    if (result.binding) {
      this.bindings.set(existing.bindingId, cloneBinding(result.binding));
    }
    return result;
  }

  /**
   * Executes `"do that one"` ONLY after fresh re-resolution, permission verification, and
   * final synchronous takeover/Hands-Off/Game-Mode checks succeed. Passes ONLY freshly resolved
   * bounds to `performAction`.
   */
  async executeBoundAction<T>(
    bindingId: string | undefined,
    options: ReResolveUnifiedBindingOptions & {
      isTakeoverActive?: () => boolean;
      isHandsOff?: () => boolean;
      isProtectedGameActive?: () => boolean;
      performAction: (ctx: {
        binding: UnifiedTargetBinding;
        bounds: TargetBounds;
        tier: PriorityTier;
      }) => Promise<T> | T;
    },
  ): Promise<ExecuteBoundActionResult<T>> {
    const reResolved = await this.reResolve(bindingId, {
      ...options,
      handsOff: options.handsOff || options.isHandsOff?.() === true,
      protectedGameActive:
        options.protectedGameActive || options.isProtectedGameActive?.() === true,
      takeoverActive: options.takeoverActive || options.isTakeoverActive?.() === true,
    });

    if (!reResolved.ok || !reResolved.binding || !reResolved.resolvedBounds || !reResolved.tier) {
      return {
        ok: false,
        executed: false,
        binding: reResolved.binding,
        resolvedBounds: null,
        tier: reResolved.tier,
        usedStaleCoordinates: false,
        permissionDeclined: reResolved.permissionDeclined,
        reason: reResolved.reason ?? "resolution_failed",
        detail: reResolved.detail,
        trace: reResolved.trace,
      };
    }

    // Final synchronous checks right before dispatching UI input (prevents takeover/Hands-Off/Game-Mode races).
    const liveEntry = this.bindings.get(reResolved.binding.bindingId);
    if (options.handsOff === true || options.isHandsOff?.() === true) {
      return {
        ok: false,
        executed: false,
        binding: liveEntry ? cloneBinding(liveEntry) : reResolved.binding,
        resolvedBounds: null,
        tier: reResolved.tier,
        usedStaleCoordinates: false,
        permissionDeclined: false,
        reason: "hands_off",
        detail: "Hands-Off became active before UI dispatch; action blocked.",
        trace: reResolved.trace,
      };
    }

    const activeGuard = options.antiCheatGuard ?? this.antiCheatGuard?.() ?? null;
    if (
      options.protectedGameActive === true ||
      options.isProtectedGameActive?.() === true ||
      activeGuard?.isVirtualHidLocked() === true ||
      findProtectedGameTarget(reResolved.binding.app, reResolved.binding.windowTitle)
    ) {
      return {
        ok: false,
        executed: false,
        binding: liveEntry ? cloneBinding(liveEntry) : reResolved.binding,
        resolvedBounds: null,
        tier: reResolved.tier,
        usedStaleCoordinates: false,
        permissionDeclined: false,
        reason: "protected_game",
        detail: "Protected Game Mode became active before UI dispatch; action blocked.",
        trace: reResolved.trace,
      };
    }

    if (
      options.isTakeoverActive?.() === true ||
      !liveEntry ||
      liveEntry.status === "discarded_takeover" ||
      liveEntry.status === "revoked"
    ) {
      const wasRevoked = liveEntry?.status === "revoked";
      if (liveEntry && !wasRevoked) liveEntry.status = "discarded_takeover";
      return {
        ok: false,
        executed: false,
        binding: liveEntry ? cloneBinding(liveEntry) : reResolved.binding,
        resolvedBounds: null,
        tier: reResolved.tier,
        usedStaleCoordinates: false,
        permissionDeclined: false,
        reason: wasRevoked ? "binding_revoked" : "takeover_active",
        detail: wasRevoked
          ? "Bound target was revoked before UI dispatch; action discarded."
          : "Pointer takeover occurred before UI dispatch; action discarded.",
        trace: reResolved.trace,
      };
    }

    try {
      const output = await options.performAction({
        binding: cloneBinding(reResolved.binding),
        bounds: cloneBounds(reResolved.resolvedBounds),
        tier: reResolved.tier,
      });
      if (liveEntry) {
        liveEntry.status = "executed";
        liveEntry.observedAtMs = this.nowMs();
      }
      return {
        ok: true,
        executed: true,
        binding: liveEntry ? cloneBinding(liveEntry) : cloneBinding({ ...reResolved.binding, status: "executed" }),
        resolvedBounds: cloneBounds(reResolved.resolvedBounds),
        tier: reResolved.tier,
        usedStaleCoordinates: false,
        permissionDeclined: false,
        output,
        trace: reResolved.trace,
      };
    } catch (error) {
      return {
        ok: false,
        executed: false,
        binding: liveEntry ? cloneBinding(liveEntry) : reResolved.binding,
        resolvedBounds: cloneBounds(reResolved.resolvedBounds),
        tier: reResolved.tier,
        usedStaleCoordinates: false,
        permissionDeclined: false,
        reason: "action_failed",
        detail: error instanceof Error ? error.message : String(error),
        trace: reResolved.trace,
      };
    }
  }
}
