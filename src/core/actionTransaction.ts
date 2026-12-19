import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { performance } from "node:perf_hooks";
import {
  findProtectedGameTarget,
  type AntiCheatBoundaryGuard,
} from "./antiCheatGuard.ts";
import {
  computeA11yStateDelta,
  evaluateBbonActionCandidates,
  verifyPostActionHealth,
  type A11yStateDelta,
  type BbonEvaluationResult,
  type CoActActionCandidate,
  type CoActExecutionTier,
  type PostActionHealthReport,
  type PostActionHealthRequest,
} from "./coactRouter.ts";
import {
  createTransactionalCowCheckpoint,
  disposeTransactionalCowCheckpoint,
  rollbackTransactionalCowCheckpoint,
  type TransactionalCowBackend,
  type TransactionalCowCheckpoint,
  type TransactionalCowRollbackReceipt,
} from "./dryRun.ts";
import type { ControlList } from "./hands.ts";
import { isBankingWindowTitle, isPrivateAppName, isPrivateWindowTitle } from "./privacyDefaults.ts";
import {
  evaluateSpatialConsensus,
  type GroundedCoordinate,
  type SpatialConsensusSummary,
} from "./visualGrounder.ts";
import {
  ActionTrajectoryLogStore,
  buildScrubbedTrajectoryRecord,
  type ActionPerturbationKind,
  type ActionTrajectoryRecord,
} from "./worldModelSeam.ts";

/**
 * Phase v7.2 Track 1: Closed-Loop `< 150 ms` `ActionTransaction` & Self-Healing Engine
 * (`Agent S2` [arXiv:2504.00906] Apache-2.0, `CoAct-1` [arXiv:2508.03923]).
 *
 * Every GUI or hybrid action compiles an explicit expected post-condition (`focusWindow`,
 * `a11yDelta`, `roiVisualChange`, `urlChange`, or `fileOrServiceProbe`) and executes:
 *   1. **Pre-Act Guard (`< 20 ms`):** Re-verifies active window PID/title/bounds +
 *      `AntiCheatBoundaryGuard` + UAC/auth/payment/banking modal guard right before HID
 *      injection (eliminates TOCTOU focus-steal clicks).
 *   2. **Optional `bBoN` Spatial Consensus (`<= 16 px`):** Enforces 2–3 sample agreement on
 *      low-confidence (`< 0.75`) or irreversible clicks.
 *   3. **Post-Act Quiescence & Perturbation Detector (`< 150 ms`):** Classifies outcome into
 *      `expected_reached | no_op | unexpected_modal | focus_stolen_or_moved`.
 *   4. **Reactive Replanning + Transactional CoW Rollback:** Auto-zoom Pass-2 retry on single
 *      `no_op`; re-query bounds on `focus_stolen_or_moved`; **fail-closed pause +
 *      `visualTaint = true`** on `unexpected_modal` (UAC/auth/payment/banking); triggers
 *      verified byte-identical `git worktree`/`Btrfs`/`APFS`/`VSS` CoW rollback (`dryRun.ts`)
 *      and logs scrubbed failure trajectories (`worldModelSeam.ts`) on mutating divergence.
 */

export const PRE_ACT_GUARD_BUDGET_MS = 20;
export const POST_ACT_VERIFY_BUDGET_MS = 150;
export const DEFAULT_BBON_CONSENSUS_RADIUS_PX = 16;
export const LOW_CONFIDENCE_CONSENSUS_THRESHOLD = 0.75;

export interface WindowBoundsSnapshot {
  readonly id?: string;
  readonly pid: number;
  readonly app: string;
  readonly title: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly dialog?: boolean;
  readonly url?: string;
}

export type ExpectedPostCondition =
  | {
      readonly kind: "focusWindow";
      readonly expectedPid?: number;
      readonly expectedApp?: string;
      readonly titleContains?: string;
      /**
       * When true, a post-action focus shift to a non-sensitive window (e.g. clicking a
       * button opened a dialog/tab/app) is recorded as a benign focus transition with
       * `focusChangedAfterClick: true` instead of failing or retrying, while sensitive
       * modals (UAC/polkit/sudo/password/banking/payment/CJK) STILL fail closed.
       */
      readonly allowBenignFocusTransition?: boolean;
    }
  | {
      readonly kind: "a11yDelta";
      readonly expectText?: string;
      readonly requireStateChange?: boolean;
      readonly forbidUnexpectedErrors?: boolean;
    }
  | {
      readonly kind: "roiVisualChange";
      /** Minimum normalized mean absolute pixel/luma change ratio in `[0.005, 1.0]` (default `0.03`). */
      readonly minChangeRatio?: number;
    }
  | {
      readonly kind: "urlChange";
      readonly expectedUrlPrefix?: string;
      readonly expectDifferentFrom?: string;
    }
  | {
      readonly kind: "fileOrServiceProbe";
      readonly expectFileExists?: string;
      readonly expectFileMissing?: string;
      readonly healthRequest?: PostActionHealthRequest;
    };

export interface CompiledPostConditionSpec {
  readonly actionName: string;
  readonly tier: CoActExecutionTier;
  readonly conditions: readonly ExpectedPostCondition[];
  readonly compiledAt: string;
}

/**
 * Compiles an explicit expected post-condition set for any GUI or hybrid action so no
 * desktop mutation executes open-loop without a checkable outcome contract.
 */
export function compileExpectedPostCondition(input: {
  actionName: string;
  tier: CoActExecutionTier;
  targetWindow?: WindowBoundsSnapshot | null;
  explicitConditions?: readonly ExpectedPostCondition[];
  expectText?: string;
  expectUrlPrefix?: string;
  expectFileExists?: string;
  healthRequest?: PostActionHealthRequest;
}): CompiledPostConditionSpec {
  const conditions: ExpectedPostCondition[] = [...(input.explicitConditions ?? [])];
  if (input.expectText) {
    conditions.push({
      kind: "a11yDelta",
      expectText: input.expectText,
      requireStateChange: true,
      forbidUnexpectedErrors: true,
    });
  }
  if (input.expectUrlPrefix) {
    conditions.push({
      kind: "urlChange",
      expectedUrlPrefix: input.expectUrlPrefix,
    });
  }
  if (input.expectFileExists || input.healthRequest) {
    conditions.push({
      kind: "fileOrServiceProbe",
      ...(input.expectFileExists ? { expectFileExists: input.expectFileExists } : {}),
      ...(input.healthRequest ? { healthRequest: input.healthRequest } : {}),
    });
  }
  if (conditions.length === 0) {
    if (input.tier === "visual_grounding") {
      conditions.push({ kind: "roiVisualChange", minChangeRatio: 0.03 });
    } else if (input.targetWindow) {
      conditions.push({
        kind: "focusWindow",
        expectedPid: input.targetWindow.pid,
        expectedApp: input.targetWindow.app,
      });
    } else {
      conditions.push({
        kind: "a11yDelta",
        requireStateChange: true,
        forbidUnexpectedErrors: true,
      });
    }
  }
  return {
    actionName: input.actionName,
    tier: input.tier,
    conditions,
    compiledAt: new Date().toISOString(),
  };
}

const UNEXPECTED_MODAL_TITLE_RE =
  /\b(?:user[\s-]+account[\s-]+control|uac|authentication[\s-]+required|polkit|pkexec|sudo[\s-]+password|authorize[\s-]+payment|confirm[\s-]+payment|wire[\s-]+transfer|checkout|credit[\s-]+card|enter[\s-]+password|keychain[\s-]+access|kwallet|unlock[\s-]+keyring|two[\s-]+factor|2fa[\s-]+verification|verify[\s-]+your[\s-]+identity|sign[\s-]+in[\s-]+to[\s-]+bank|banking|consent\.exe)\b/i;

const UNEXPECTED_MODAL_CJK_RE =
  /(?:管理者パスワード|パスワード|認証が必要|本人確認|二段階認証|支払い|決済|銀行|振込|送金|クレジットカード|管理员|密码|密碼|支付|付款|银行|銀行|转账|轉帳|身份验证|身份驗證|授权|授權|信用卡)/;

const UNEXPECTED_MODAL_APP_RE =
  /\b(?:polkit|pkexec|kdesu|gksu|pinentry|ssh-askpass|consent\.exe|uac|kwallet|gnome-keyring|keepass|1password|bitwarden|seahorse|credentialuibroker)\b/i;

const INVISIBLE_OR_BIDI_RE = /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

function normalizeModalProbeText(raw: string | null | undefined): string {
  return (raw ?? "").normalize("NFKC").replace(INVISIBLE_OR_BIDI_RE, "").trim();
}

/**
 * Detects unexpected high-risk modal/elevation/auth/payment/banking overlays fail-closed.
 * Normalizes NFKC fullwidth homoglyphs and strips zero-width / bidi characters first so
 * obfuscated spoofed prompts cannot slip past the modal guard, including hyphenated English
 * and JA/ZH CJK elevation/password/payment/banking dialogs.
 */
export function detectUnexpectedSensitiveModal(
  window: Pick<WindowBoundsSnapshot, "app" | "title" | "dialog"> | null | undefined,
  a11yAddedText: readonly string[] = [],
): { detected: boolean; reason: string } {
  if (window) {
    const title = normalizeModalProbeText(window.title);
    const app = normalizeModalProbeText(window.app);
    if (title && isBankingWindowTitle(title)) {
      return {
        detected: true,
        reason: `Unexpected banking/financial window "${title.slice(0, 80)}" intercepted focus.`,
      };
    }
    if (title && isPrivateWindowTitle(title)) {
      return {
        detected: true,
        reason: `Unexpected private/incognito window "${title.slice(0, 80)}" intercepted focus.`,
      };
    }
    if (app && isPrivateAppName(app)) {
      return {
        detected: true,
        reason: `Unexpected password manager / private app "${app.slice(0, 80)}" intercepted focus.`,
      };
    }
    if (
      UNEXPECTED_MODAL_APP_RE.test(app) ||
      UNEXPECTED_MODAL_TITLE_RE.test(title) ||
      UNEXPECTED_MODAL_CJK_RE.test(title) ||
      UNEXPECTED_MODAL_CJK_RE.test(app)
    ) {
      return {
        detected: true,
        reason: `Unexpected UAC/auth/payment modal detected (${app || "modal"}: "${title.slice(0, 80)}").`,
      };
    }
  }
  for (const rawLine of a11yAddedText) {
    const line = normalizeModalProbeText(rawLine);
    if (UNEXPECTED_MODAL_TITLE_RE.test(line) || UNEXPECTED_MODAL_CJK_RE.test(line)) {
      return {
        detected: true,
        reason: `Unexpected UAC/auth/payment prompt appeared in UI text ("${line.slice(0, 80)}").`,
      };
    }
  }
  return { detected: false, reason: "" };
}

/** Computes mean absolute normalized change ratio `[0..1]` between two equal-length ROI pixel/luma buffers. */
export function computeRoiVisualChangeRatio(
  before: Uint8Array | Buffer,
  after: Uint8Array | Buffer,
): number {
  const len = Math.min(before.length, after.length);
  if (len === 0) return 0;
  let sumAbs = 0;
  for (let i = 0; i < len; i += 1) {
    sumAbs += Math.abs((before[i] ?? 0) - (after[i] ?? 0));
  }
  return Number((sumAbs / (len * 255)).toFixed(6));
}

export interface PreActGuardInput {
  readonly expectedWindow: WindowBoundsSnapshot;
  readonly getLiveActiveWindow: () =>
    | Promise<WindowBoundsSnapshot | null>
    | WindowBoundsSnapshot
    | null;
  readonly antiCheatGuard?: AntiCheatBoundaryGuard | null;
  readonly handsOff?: boolean;
  readonly locked?: boolean;
  /** Maximum allowed window drift in px before classifying as moved (default `4`). */
  readonly boundsTolerancePx?: number;
  /**
   * Optional additional pre-act safety hook (e.g. `assertSafeDesktopDispatch` checking
   * `ownApps` / `forbidden` windows) evaluated right before allowing execution.
   */
  readonly preActSafetyCheck?: (
    live: WindowBoundsSnapshot,
  ) => { allowed: boolean; reason: string; visualTaint?: boolean } | null;
}

export interface PreActGuardVerdict {
  readonly allowed: boolean;
  readonly latencyMs: number;
  readonly withinBudget: boolean;
  readonly perturbation: ActionPerturbationKind | "anti_cheat_blocked" | "policy_blocked" | "ok";
  readonly visualTaint: boolean;
  readonly requiresUserConfirmation: boolean;
  readonly liveWindow: WindowBoundsSnapshot | null;
  readonly boundsDeltaPx: number;
  readonly reason: string;
}

function windowBoundsMoved(
  expected: WindowBoundsSnapshot,
  live: WindowBoundsSnapshot,
  tolerancePx: number,
): { moved: boolean; deltaPx: number } {
  if (
    !Number.isFinite(expected.x) ||
    !Number.isFinite(expected.y) ||
    !Number.isFinite(expected.width) ||
    !Number.isFinite(expected.height) ||
    !Number.isFinite(live.x) ||
    !Number.isFinite(live.y) ||
    !Number.isFinite(live.width) ||
    !Number.isFinite(live.height) ||
    live.width <= 0 ||
    live.height <= 0
  ) {
    return { moved: true, deltaPx: Number.MAX_SAFE_INTEGER };
  }
  const dx = Math.abs(expected.x - live.x);
  const dy = Math.abs(expected.y - live.y);
  const dw = Math.abs(expected.width - live.width);
  const dh = Math.abs(expected.height - live.height);
  const deltaPx = Math.max(dx, dy, dw, dh);
  return { moved: deltaPx > tolerancePx, deltaPx };
}

/**
 * Stage 1: `< 20 ms` Pre-Act Guard re-verifying active window PID, title, bounds,
 * `AntiCheatBoundaryGuard`, and UAC/auth/payment/banking modal exclusion immediately
 * before HID injection (eliminates TOCTOU focus-steal clicks).
 */
export async function runPreActGuard(input: PreActGuardInput): Promise<PreActGuardVerdict> {
  const t0 = performance.now();
  const finish = (
    verdict: Omit<PreActGuardVerdict, "latencyMs" | "withinBudget">,
  ): PreActGuardVerdict => {
    const latencyMs = Number(Math.max(0, performance.now() - t0).toFixed(3));
    return {
      ...verdict,
      latencyMs,
      withinBudget: latencyMs < PRE_ACT_GUARD_BUDGET_MS,
    };
  };

  if (input.handsOff) {
    return finish({
      allowed: false,
      perturbation: "policy_blocked",
      visualTaint: false,
      requiresUserConfirmation: false,
      liveWindow: null,
      boundsDeltaPx: 0,
      reason: 'Pre-Act Guard blocked HID injection: "Hands off" is active.',
    });
  }
  if (input.locked) {
    return finish({
      allowed: false,
      perturbation: "policy_blocked",
      visualTaint: false,
      requiresUserConfirmation: false,
      liveWindow: null,
      boundsDeltaPx: 0,
      reason: "Pre-Act Guard blocked HID injection: vault is locked.",
    });
  }
  if (input.antiCheatGuard?.isVirtualHidLocked()) {
    return finish({
      allowed: false,
      perturbation: "anti_cheat_blocked",
      visualTaint: false,
      requiresUserConfirmation: false,
      liveWindow: null,
      boundsDeltaPx: 0,
      reason: "Pre-Act Guard blocked HID injection: Anti-Cheat Safe Game Mode virtual-HID lock is active.",
    });
  }

  const live = await input.getLiveActiveWindow();
  if (!live) {
    return finish({
      allowed: false,
      perturbation: "focus_stolen_or_moved",
      visualTaint: false,
      requiresUserConfirmation: false,
      liveWindow: null,
      boundsDeltaPx: 0,
      reason: "Pre-Act Guard aborted: no active foreground window found.",
    });
  }

  if (
    findProtectedGameTarget(
      input.expectedWindow.app,
      input.expectedWindow.title,
      live.app,
      live.title,
    )
  ) {
    return finish({
      allowed: false,
      perturbation: "anti_cheat_blocked",
      visualTaint: false,
      requiresUserConfirmation: false,
      liveWindow: live,
      boundsDeltaPx: 0,
      reason: `Pre-Act Guard blocked HID injection: protected anti-cheat game detected (${live.app}).`,
    });
  }

  // Unexpected UAC / auth / payment / banking modal check MUST run fail-closed!
  const modalCheck = detectUnexpectedSensitiveModal(live);
  if (modalCheck.detected) {
    return finish({
      allowed: false,
      perturbation: "unexpected_modal",
      visualTaint: true,
      requiresUserConfirmation: true,
      liveWindow: live,
      boundsDeltaPx: 0,
      reason: `Pre-Act Guard fail-closed pause: ${modalCheck.reason}`,
    });
  }

  // Verify PID & window identity (eliminates TOCTOU focus steal).
  const pidMismatch =
    input.expectedWindow.pid > 0 && live.pid > 0 && input.expectedWindow.pid !== live.pid;
  const idMismatch =
    Boolean(input.expectedWindow.id && live.id) && input.expectedWindow.id !== live.id;
  const titleMismatch =
    input.expectedWindow.title.trim().length > 0 &&
    live.title.trim().length > 0 &&
    input.expectedWindow.title.trim() !== live.title.trim() &&
    input.expectedWindow.app.trim().toLowerCase() !== live.app.trim().toLowerCase();

  if (pidMismatch || idMismatch || titleMismatch) {
    return finish({
      allowed: false,
      perturbation: "focus_stolen_or_moved",
      visualTaint: false,
      requiresUserConfirmation: false,
      liveWindow: live,
      boundsDeltaPx: 0,
      reason: `Pre-Act Guard blocked TOCTOU focus steal: expected "${input.expectedWindow.app}" (pid ${input.expectedWindow.pid}), live foreground is "${live.app}" (pid ${live.pid}).`,
    });
  }

  const tol = Math.max(0, input.boundsTolerancePx ?? 4);
  const { moved, deltaPx } = windowBoundsMoved(input.expectedWindow, live, tol);
  if (moved) {
    return finish({
      allowed: false,
      perturbation: "focus_stolen_or_moved",
      visualTaint: false,
      requiresUserConfirmation: false,
      liveWindow: live,
      boundsDeltaPx: deltaPx,
      reason: `Pre-Act Guard detected mid-click window movement (${deltaPx}px > ${tol}px tolerance); re-query bounds required.`,
    });
  }

  if (input.preActSafetyCheck) {
    const extra = input.preActSafetyCheck(live);
    if (extra && !extra.allowed) {
      return finish({
        allowed: false,
        perturbation: extra.visualTaint ? "unexpected_modal" : "policy_blocked",
        visualTaint: extra.visualTaint === true,
        requiresUserConfirmation: extra.visualTaint === true,
        liveWindow: live,
        boundsDeltaPx: deltaPx,
        reason: extra.reason,
      });
    }
  }

  return finish({
    allowed: true,
    perturbation: "ok",
    visualTaint: false,
    requiresUserConfirmation: false,
    liveWindow: live,
    boundsDeltaPx: deltaPx,
    reason: `Pre-Act Guard verified "${live.app}" (pid ${live.pid}, bounds delta ${deltaPx}px).`,
  });
}

export interface PostActObservation {
  readonly expectedWindow: WindowBoundsSnapshot;
  readonly liveWindow: WindowBoundsSnapshot | null;
  readonly a11yBefore?: ControlList | null;
  readonly a11yAfter?: ControlList | null;
  readonly roiBefore?: Uint8Array | Buffer | null;
  readonly roiAfter?: Uint8Array | Buffer | null;
  readonly urlBefore?: string;
  readonly urlAfter?: string;
  readonly boundsTolerancePx?: number;
}

export interface PostActPerturbationReport {
  readonly classification: ActionPerturbationKind;
  readonly latencyMs: number;
  readonly withinBudget: boolean;
  readonly visualTaint: boolean;
  readonly requiresUserConfirmation: boolean;
  /** True when foreground focus moved to a different window/dialog/app after the action executed. */
  readonly focusChangedAfterAction: boolean;
  /** Live foreground window observed post-action (when available). */
  readonly postActionFocusWindow?: WindowBoundsSnapshot | null;
  readonly a11yDelta?: A11yStateDelta;
  readonly roiChangeRatio?: number;
  readonly healthReport?: PostActionHealthReport;
  readonly reason: string;
}

/**
 * Stage 2: `< 150 ms` Post-Act Quiescence & Perturbation Detector classifying post-action
 * state into `expected_reached | no_op | unexpected_modal | focus_stolen_or_moved`.
 */
export async function evaluatePostActPerturbation(
  compiled: CompiledPostConditionSpec,
  obs: PostActObservation,
): Promise<PostActPerturbationReport> {
  const t0 = performance.now();
  const focusCond = compiled.conditions.find(
    (c): c is Extract<ExpectedPostCondition, { kind: "focusWindow" }> => c.kind === "focusWindow",
  );
  const targetPid = focusCond?.expectedPid ?? obs.expectedWindow.pid;
  const expectedApp = (focusCond?.expectedApp ?? obs.expectedWindow.app).trim().toLowerCase();
  const pidChanged = obs.liveWindow
    ? targetPid > 0 && obs.liveWindow.pid > 0 && obs.liveWindow.pid !== targetPid
    : true;
  const appChanged = obs.liveWindow
    ? expectedApp.length > 0 &&
      obs.liveWindow.app.trim().length > 0 &&
      obs.liveWindow.app.trim().toLowerCase() !== expectedApp
    : true;
  const idChanged = obs.liveWindow
    ? Boolean(obs.expectedWindow.id && obs.liveWindow.id && obs.expectedWindow.id !== obs.liveWindow.id)
    : true;
  const focusChanged = !obs.liveWindow || pidChanged || appChanged || idChanged;
  const allowBenignTransition = focusCond?.allowBenignFocusTransition === true;

  const finish = (
    report: Omit<
      PostActPerturbationReport,
      "latencyMs" | "withinBudget" | "focusChangedAfterAction" | "postActionFocusWindow"
    > & {
      focusChangedAfterAction?: boolean;
      postActionFocusWindow?: WindowBoundsSnapshot | null;
    },
  ): PostActPerturbationReport => {
    const latencyMs = Number(Math.max(0, performance.now() - t0).toFixed(3));
    return {
      ...report,
      focusChangedAfterAction: report.focusChangedAfterAction ?? focusChanged,
      postActionFocusWindow:
        report.postActionFocusWindow !== undefined ? report.postActionFocusWindow : obs.liveWindow,
      latencyMs,
      withinBudget: latencyMs < POST_ACT_VERIFY_BUDGET_MS,
    };
  };

  let a11yDelta: A11yStateDelta | undefined;
  if (obs.a11yBefore && obs.a11yAfter) {
    const a11yCond = compiled.conditions.find(
      (c): c is Extract<ExpectedPostCondition, { kind: "a11yDelta" }> => c.kind === "a11yDelta",
    );
    a11yDelta = computeA11yStateDelta(obs.a11yBefore, obs.a11yAfter, {
      ...(a11yCond?.expectText ? { expectText: a11yCond.expectText } : {}),
    });
  }

  // 1. Check for unexpected UAC / auth / payment / banking modals FIRST (fail-closed!).
  const modal = detectUnexpectedSensitiveModal(obs.liveWindow, a11yDelta?.addedTextLines ?? []);
  if (modal.detected) {
    return finish({
      classification: "unexpected_modal",
      visualTaint: true,
      requiresUserConfirmation: true,
      focusChangedAfterAction: focusChanged || Boolean(obs.liveWindow?.dialog),
      ...(a11yDelta ? { a11yDelta } : {}),
      reason: modal.reason,
    });
  }

  // 2. Check for focus steal or mid-action window move (unless focusWindow allows benign focus transitions).
  if (obs.liveWindow) {
    const tol = Math.max(0, obs.boundsTolerancePx ?? 8);
    const moved = !focusCond && windowBoundsMoved(obs.expectedWindow, obs.liveWindow, tol).moved;
    if ((pidChanged || moved) && !allowBenignTransition) {
      return finish({
        classification: "focus_stolen_or_moved",
        visualTaint: false,
        requiresUserConfirmation: false,
        ...(a11yDelta ? { a11yDelta } : {}),
        reason: pidChanged
          ? `Focus moved unexpectedly to "${obs.liveWindow.app}" (pid ${obs.liveWindow.pid}) instead of pid ${targetPid}.`
          : `Target window bounds shifted after action; re-query bounds required.`,
      });
    }
  }

  // 3. Evaluate all compiled expected post-conditions.
  let roiChangeRatio: number | undefined;
  let healthReport: PostActionHealthReport | undefined;

  for (const cond of compiled.conditions) {
    if (cond.kind === "focusWindow") {
      if (cond.allowBenignFocusTransition === true) {
        if (
          !focusChanged &&
          obs.liveWindow &&
          cond.titleContains &&
          !obs.liveWindow.title.toLowerCase().includes(cond.titleContains.toLowerCase())
        ) {
          return finish({
            classification: "no_op",
            visualTaint: false,
            requiresUserConfirmation: false,
            reason: `Window title "${obs.liveWindow.title}" did not transition to include "${cond.titleContains}".`,
          });
        }
        continue;
      }
      if (!obs.liveWindow) {
        return finish({
          classification: "focus_stolen_or_moved",
          visualTaint: false,
          requiresUserConfirmation: false,
          reason: "Expected focused window is no longer foreground.",
        });
      }
      if (
        cond.expectedApp &&
        obs.liveWindow.app.toLowerCase() !== cond.expectedApp.toLowerCase()
      ) {
        return finish({
          classification: "focus_stolen_or_moved",
          visualTaint: false,
          requiresUserConfirmation: false,
          reason: `Expected foreground app "${cond.expectedApp}", got "${obs.liveWindow.app}".`,
        });
      }
      if (
        cond.titleContains &&
        !obs.liveWindow.title.toLowerCase().includes(cond.titleContains.toLowerCase())
      ) {
        return finish({
          classification: "no_op",
          visualTaint: false,
          requiresUserConfirmation: false,
          reason: `Window title "${obs.liveWindow.title}" did not transition to include "${cond.titleContains}".`,
        });
      }
    } else if (cond.kind === "a11yDelta") {
      if (a11yDelta) {
        if (cond.forbidUnexpectedErrors !== false && a11yDelta.unexpectedErrorText.length > 0) {
          return finish({
            classification: "unexpected_modal",
            visualTaint: true,
            requiresUserConfirmation: true,
            a11yDelta,
            reason: `Unexpected UI error detected after action: ${a11yDelta.unexpectedErrorText[0]}`,
          });
        }
        if (cond.requireStateChange !== false && !a11yDelta.stateChanged) {
          return finish({
            classification: "no_op",
            visualTaint: false,
            requiresUserConfirmation: false,
            a11yDelta,
            reason: "No A11y state change detected after action (no_op).",
          });
        }
        if (!a11yDelta.expectedTextSatisfied) {
          return finish({
            classification: "no_op",
            visualTaint: false,
            requiresUserConfirmation: false,
            a11yDelta,
            reason: `Expected UI text "${cond.expectText ?? ""}" did not appear (no_op).`,
          });
        }
      }
    } else if (cond.kind === "roiVisualChange") {
      const minRatio = cond.minChangeRatio ?? 0.03;
      if (obs.roiBefore && obs.roiAfter) {
        roiChangeRatio = computeRoiVisualChangeRatio(obs.roiBefore, obs.roiAfter);
        if (roiChangeRatio < minRatio) {
          return finish({
            classification: "no_op",
            visualTaint: false,
            requiresUserConfirmation: false,
            ...(a11yDelta ? { a11yDelta } : {}),
            roiChangeRatio,
            reason: `ROI visual change ${(roiChangeRatio * 100).toFixed(2)}% < ${(minRatio * 100).toFixed(2)}% threshold (no_op).`,
          });
        }
      }
    } else if (cond.kind === "urlChange") {
      const afterUrl = (obs.urlAfter ?? obs.liveWindow?.url ?? "").trim();
      const beforeUrl = (obs.urlBefore ?? cond.expectDifferentFrom ?? "").trim();
      if (cond.expectedUrlPrefix && !afterUrl.startsWith(cond.expectedUrlPrefix)) {
        return finish({
          classification: "no_op",
          visualTaint: false,
          requiresUserConfirmation: false,
          reason: `URL "${afterUrl}" did not match expected prefix "${cond.expectedUrlPrefix}".`,
        });
      }
      if (beforeUrl && afterUrl === beforeUrl) {
        return finish({
          classification: "no_op",
          visualTaint: false,
          requiresUserConfirmation: false,
          reason: `URL remained unchanged at "${afterUrl}" (no_op).`,
        });
      }
    } else if (cond.kind === "fileOrServiceProbe") {
      if (cond.expectFileExists && !existsSync(cond.expectFileExists)) {
        return finish({
          classification: "no_op",
          visualTaint: false,
          requiresUserConfirmation: false,
          reason: `Expected file "${cond.expectFileExists}" does not exist after action.`,
        });
      }
      if (cond.expectFileMissing && existsSync(cond.expectFileMissing)) {
        return finish({
          classification: "no_op",
          visualTaint: false,
          requiresUserConfirmation: false,
          reason: `Expected file "${cond.expectFileMissing}" is still present after action.`,
        });
      }
      if (cond.healthRequest) {
        healthReport = await verifyPostActionHealth(cond.healthRequest);
        if (!healthReport.healthy) {
          return finish({
            classification: "no_op",
            visualTaint: false,
            requiresUserConfirmation: true,
            ...(a11yDelta ? { a11yDelta } : {}),
            healthReport,
            reason: healthReport.summary,
          });
        }
      }
    }
  }

  const reachedReason =
    focusChanged && allowBenignTransition
      ? obs.liveWindow
        ? `Action executed; focus transitioned to benign window "${obs.liveWindow.title}" (${obs.liveWindow.app}, pid ${obs.liveWindow.pid}).`
        : "Action executed; focus left the original window."
      : `All ${compiled.conditions.length} compiled post-condition(s) verified cleanly.`;

  return finish({
    classification: "expected_reached",
    visualTaint: false,
    requiresUserConfirmation: false,
    ...(a11yDelta ? { a11yDelta } : {}),
    ...(roiChangeRatio !== undefined ? { roiChangeRatio } : {}),
    ...(healthReport ? { healthReport } : {}),
    reason: reachedReason,
  });
}

export type ReplanOutcomeKind =
  | "none"
  | "auto_zoom_pass2_retry"
  | "requeried_bounds_retry"
  | "fail_closed_pause_modal"
  | "cow_rollback_triggered"
  | "bbon_consensus_rejected"
  | "pre_act_blocked";

export interface ActionTransactionRequest {
  readonly actionName: string;
  readonly tier: CoActExecutionTier;
  readonly targetWindow: WindowBoundsSnapshot;
  readonly expectedConditions?: readonly ExpectedPostCondition[];
  readonly expectText?: string;
  readonly expectUrlPrefix?: string;
  readonly expectFileExists?: string;
  readonly healthRequest?: PostActionHealthRequest;
  /** Mutating workspace directory guarded by transactional CoW checkpoint & rollback on divergence. */
  readonly mutatingWorkspaceDir?: string;
  readonly preferredCowBackend?: TransactionalCowBackend;
  readonly irreversible?: boolean;
  readonly groundingConfidence?: number;
  /** Optional 2–3 spatial grounding candidates checked via `<= 16 px` bBoN consensus when low-confidence or irreversible. */
  readonly groundingCandidates?: readonly GroundedCoordinate[];
  /** Optional CoAct action candidates checked via `evaluateBbonActionCandidates` (`<= 16 px`). */
  readonly actionCandidates?: readonly CoActActionCandidate[];
  readonly consensusRadiusPx?: number;
  readonly antiCheatGuard?: AntiCheatBoundaryGuard | null;
  readonly handsOff?: boolean;
  readonly locked?: boolean;
  readonly boundsTolerancePx?: number;
  /** Optional extra safety check (e.g. `assertSafeDesktopDispatch`) run in Pre-Act Guard. */
  readonly preActSafetyCheck?: (
    live: WindowBoundsSnapshot,
  ) => { allowed: boolean; reason: string; visualTaint?: boolean } | null;
  /** Pointer clicks executed per `executeAction` invocation (defaults to `1` for click/visual actions, `0` otherwise). */
  readonly clicksPerExecution?: number;
  /** Live active-window probe run right before HID injection (`< 20 ms`). */
  readonly getLiveActiveWindow: () =>
    | Promise<WindowBoundsSnapshot | null>
    | WindowBoundsSnapshot
    | null;
  /** Executes the underlying HID / A11y / hybrid action (called ONLY after Pre-Act Guard passes). */
  readonly executeAction: (ctx: {
    attempt: number;
    replanReason: "initial" | "auto_zoom_pass2" | "requery_bounds";
    activeWindow: WindowBoundsSnapshot;
  }) => Promise<void>;
  /** Captures post-action state (`< 150 ms`) for perturbation classification. */
  readonly observePostAction: (ctx: {
    attempt: number;
    activeWindow: WindowBoundsSnapshot;
  }) => Promise<Omit<PostActObservation, "expectedWindow">>;
  /** Optional callback invoked before retrying a single `no_op` via Pass-2 native-DPI auto-zoom. */
  readonly onAutoZoomRetry?: () => Promise<void> | void;
  /** Optional callback invoked to re-query fresh window bounds after `focus_stolen_or_moved`. */
  readonly onRequeryBounds?: () =>
    | Promise<WindowBoundsSnapshot | null>
    | WindowBoundsSnapshot
    | null;
  /** Optional host visual-taint latch callback invoked on `unexpected_modal` or visual grounding. */
  readonly onVisualTaint?: (reason: string) => void;
}

export interface ActionTransactionReceipt {
  readonly id: string;
  readonly at: string;
  readonly actionName: string;
  readonly tier: CoActExecutionTier;
  readonly ok: boolean;
  readonly attempts: number;
  /** True iff the underlying action actually executed (false when blocked pre-act). */
  readonly actionExecuted: boolean;
  /** Exact number of pointer clicks executed (0 when blocked pre-act or non-click action). */
  readonly executedClicks: number;
  readonly hidInjectionsExecuted: number;
  /** True when foreground focus moved to a different window/dialog/app after the action executed. */
  readonly focusChangedAfterClick: boolean;
  /** Live foreground window observed after action execution (when post-act observation ran). */
  readonly postActionFocusWindow?: WindowBoundsSnapshot | null;
  readonly classification: ActionPerturbationKind | "pre_act_blocked" | "bbon_disagreed";
  readonly replanAction: ReplanOutcomeKind;
  readonly preActLatencyMs: number;
  readonly postActLatencyMs: number;
  readonly visualTaintLatched: boolean;
  readonly requiresUserConfirmation: boolean;
  readonly preActVerdict: PreActGuardVerdict;
  readonly postActReport?: PostActPerturbationReport;
  readonly spatialConsensus?: SpatialConsensusSummary;
  readonly bbonResult?: BbonEvaluationResult;
  readonly cowRollback?: TransactionalCowRollbackReceipt;
  readonly trajectoryRecord?: ActionTrajectoryRecord;
  readonly summary: string;
}

export interface ActionTransactionMetricsSnapshot {
  readonly totalTransactions: number;
  readonly succeededCount: number;
  readonly blockedPreActCount: number;
  readonly unexpectedModalPauses: number;
  readonly autoZoomRecoveries: number;
  readonly boundsRequeryRecoveries: number;
  readonly cowRollbacksTriggered: number;
  readonly cowRollbacksVerifiedByteIdentical: number;
  readonly bbonDisagreementsBlocked: number;
  readonly p95PreActLatencyMs: number;
  readonly p95PostActLatencyMs: number;
  readonly recentReceipts: readonly ActionTransactionReceipt[];
}

function percentile95(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
  return Number((sorted[idx] ?? 0).toFixed(3));
}

/**
 * Closed-loop `< 150 ms` `ActionTransaction` runner + telemetry ledger with CoW rollback
 * and failure trajectory logging (`worldModelSeam.ts`).
 */
export class ActionTransactionRunner {
  private readonly trajectoryStore: ActionTrajectoryLogStore | null;
  private readonly receipts: ActionTransactionReceipt[] = [];
  private readonly maxReceipts: number;

  constructor(
    options: {
      trajectoryStore?: ActionTrajectoryLogStore | null;
      trajectoryLogPath?: string | null;
      maxReceipts?: number;
    } = {},
  ) {
    this.trajectoryStore =
      options.trajectoryStore ??
      (options.trajectoryLogPath
        ? new ActionTrajectoryLogStore({ filePath: options.trajectoryLogPath })
        : null);
    this.maxReceipts = Math.max(16, Math.min(500, options.maxReceipts ?? 100));
  }

  private recordReceipt(receipt: ActionTransactionReceipt): ActionTransactionReceipt {
    this.receipts.push(receipt);
    while (this.receipts.length > this.maxReceipts) {
      this.receipts.shift();
    }
    return receipt;
  }

  getMetricsSnapshot(): ActionTransactionMetricsSnapshot {
    const preLatencies = this.receipts.map((r) => r.preActLatencyMs);
    const postLatencies = this.receipts
      .filter((r) => r.postActLatencyMs > 0)
      .map((r) => r.postActLatencyMs);
    return {
      totalTransactions: this.receipts.length,
      succeededCount: this.receipts.filter((r) => r.ok).length,
      blockedPreActCount: this.receipts.filter((r) => r.replanAction === "pre_act_blocked").length,
      unexpectedModalPauses: this.receipts.filter(
        (r) => r.classification === "unexpected_modal",
      ).length,
      autoZoomRecoveries: this.receipts.filter(
        (r) => r.ok && r.replanAction === "auto_zoom_pass2_retry",
      ).length,
      boundsRequeryRecoveries: this.receipts.filter(
        (r) => r.ok && r.replanAction === "requeried_bounds_retry",
      ).length,
      cowRollbacksTriggered: this.receipts.filter((r) => Boolean(r.cowRollback)).length,
      cowRollbacksVerifiedByteIdentical: this.receipts.filter(
        (r) => r.cowRollback?.verifiedByteIdentical === true,
      ).length,
      bbonDisagreementsBlocked: this.receipts.filter(
        (r) => r.classification === "bbon_disagreed",
      ).length,
      p95PreActLatencyMs: percentile95(preLatencies),
      p95PostActLatencyMs: percentile95(postLatencies),
      recentReceipts: [...this.receipts].slice(-25).reverse(),
    };
  }

  async execute(request: ActionTransactionRequest): Promise<ActionTransactionReceipt> {
    const txId = `actx-${randomUUID().slice(0, 12)}`;
    const at = new Date().toISOString();
    const compiled = compileExpectedPostCondition({
      actionName: request.actionName,
      tier: request.tier,
      targetWindow: request.targetWindow,
      explicitConditions: request.expectedConditions,
      expectText: request.expectText,
      expectUrlPrefix: request.expectUrlPrefix,
      expectFileExists: request.expectFileExists,
      healthRequest: request.healthRequest,
    });

    const radiusPx = request.consensusRadiusPx ?? DEFAULT_BBON_CONSENSUS_RADIUS_PX;
    let spatialConsensus: SpatialConsensusSummary | undefined;
    let bbonResult: BbonEvaluationResult | undefined;

    // 0. Optional bBoN spatial consensus gate (<= 16 px) on low-confidence (< 0.75) or irreversible clicks
    const needsConsensus =
      request.irreversible === true ||
      (typeof request.groundingConfidence === "number" &&
        request.groundingConfidence < LOW_CONFIDENCE_CONSENSUS_THRESHOLD);

    if (needsConsensus && request.groundingCandidates && request.groundingCandidates.length >= 2) {
      const check = evaluateSpatialConsensus(request.groundingCandidates, radiusPx);
      spatialConsensus = check.summary;
      if (!check.agreed) {
        const preDummy = await runPreActGuard({
          expectedWindow: request.targetWindow,
          getLiveActiveWindow: request.getLiveActiveWindow,
          antiCheatGuard: request.antiCheatGuard,
          handsOff: request.handsOff,
          locked: request.locked,
          boundsTolerancePx: request.boundsTolerancePx,
          preActSafetyCheck: request.preActSafetyCheck,
        });
        return this.recordReceipt({
          id: txId,
          at,
          actionName: request.actionName,
          tier: request.tier,
          ok: false,
          attempts: 0,
          actionExecuted: false,
          executedClicks: 0,
          hidInjectionsExecuted: 0,
          focusChangedAfterClick: false,
          classification: "bbon_disagreed",
          replanAction: "bbon_consensus_rejected",
          preActLatencyMs: preDummy.latencyMs,
          postActLatencyMs: 0,
          visualTaintLatched: true,
          requiresUserConfirmation: true,
          preActVerdict: preDummy,
          spatialConsensus,
          summary: `bBoN spatial consensus rejected (${check.summary.agreedCount}/${check.summary.samplesAttempted} within <=${radiusPx}px); 0 HID injections executed.`,
        });
      }
    }

    if (needsConsensus && request.actionCandidates && request.actionCandidates.length >= 2) {
      bbonResult = evaluateBbonActionCandidates(request.actionCandidates, {
        coordinateTolerancePx: radiusPx,
        windowBounds: request.targetWindow,
        safety: {
          handsOff: request.handsOff,
          locked: request.locked,
          antiCheatLocked: request.antiCheatGuard?.isVirtualHidLocked() === true,
          windowTitle: request.targetWindow.title,
          windowApp: request.targetWindow.app,
        },
      });
      if (!bbonResult.agreed) {
        const preDummy = await runPreActGuard({
          expectedWindow: request.targetWindow,
          getLiveActiveWindow: request.getLiveActiveWindow,
          antiCheatGuard: request.antiCheatGuard,
          handsOff: request.handsOff,
          locked: request.locked,
          boundsTolerancePx: request.boundsTolerancePx,
          preActSafetyCheck: request.preActSafetyCheck,
        });
        return this.recordReceipt({
          id: txId,
          at,
          actionName: request.actionName,
          tier: request.tier,
          ok: false,
          attempts: 0,
          actionExecuted: false,
          executedClicks: 0,
          hidInjectionsExecuted: 0,
          focusChangedAfterClick: false,
          classification: "bbon_disagreed",
          replanAction: "bbon_consensus_rejected",
          preActLatencyMs: preDummy.latencyMs,
          postActLatencyMs: 0,
          visualTaintLatched: true,
          requiresUserConfirmation: true,
          preActVerdict: preDummy,
          bbonResult,
          summary: bbonResult.reason,
        });
      }
    }

    // 1. Optional CoW checkpoint before mutating workspace actions
    let cowCheckpoint: TransactionalCowCheckpoint | null = null;
    if (request.mutatingWorkspaceDir) {
      cowCheckpoint = await createTransactionalCowCheckpoint(request.mutatingWorkspaceDir, {
        ...(request.preferredCowBackend ? { preferredBackend: request.preferredCowBackend } : {}),
      });
    }

    const clicksPerExecution =
      typeof request.clicksPerExecution === "number" && Number.isFinite(request.clicksPerExecution)
        ? Math.max(0, Math.trunc(request.clicksPerExecution))
        : request.actionName.toLowerCase().includes("click") ||
            request.tier === "visual_grounding"
          ? 1
          : 0;

    let currentTarget = request.targetWindow;
    let attempts = 0;
    let hidInjections = 0;
    let actionExecuted = false;
    let executedClicks = 0;
    let usedAutoZoom = false;
    let usedBoundsRequery = false;
    let lastPre: PreActGuardVerdict | null = null;
    let lastPost: PostActPerturbationReport | null = null;
    let replanAction: ReplanOutcomeKind = "none";

    try {
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        attempts = attempt;
        const pre = await runPreActGuard({
          expectedWindow: currentTarget,
          getLiveActiveWindow: request.getLiveActiveWindow,
          antiCheatGuard: request.antiCheatGuard,
          handsOff: request.handsOff,
          locked: request.locked,
          boundsTolerancePx: request.boundsTolerancePx,
          preActSafetyCheck: request.preActSafetyCheck,
        });
        lastPre = pre;

        if (!pre.allowed) {
          if (pre.perturbation === "unexpected_modal") {
            request.onVisualTaint?.(pre.reason);
            replanAction = "fail_closed_pause_modal";
            break;
          }
          // Mid-click window movement (same PID/app, bounds moved): re-query bounds once before giving up!
          if (
            pre.perturbation === "focus_stolen_or_moved" &&
            pre.boundsDeltaPx > 0 &&
            !usedBoundsRequery &&
            request.onRequeryBounds
          ) {
            const refreshed = await request.onRequeryBounds();
            if (refreshed && refreshed.pid === currentTarget.pid) {
              currentTarget = refreshed;
              usedBoundsRequery = true;
              replanAction = "requeried_bounds_retry";
              continue;
            }
          }
          replanAction = "pre_act_blocked";
          break;
        }

        // Pre-Act Guard PASSED (< 20 ms) -> execute HID / hybrid action
        const replanMode: "initial" | "auto_zoom_pass2" | "requery_bounds" =
          attempt === 1
            ? "initial"
            : replanAction === "auto_zoom_pass2_retry"
              ? "auto_zoom_pass2"
              : "requery_bounds";
        hidInjections += 1;
        await request.executeAction({
          attempt,
          replanReason: replanMode,
          activeWindow: pre.liveWindow ?? currentTarget,
        });
        actionExecuted = true;
        executedClicks += clicksPerExecution;

        // Stage 2: Post-Act Quiescence & Perturbation Detector (< 150 ms)
        const obs = await request.observePostAction({
          attempt,
          activeWindow: pre.liveWindow ?? currentTarget,
        });
        const post = await evaluatePostActPerturbation(compiled, {
          ...obs,
          expectedWindow: currentTarget,
          boundsTolerancePx: request.boundsTolerancePx,
        });
        lastPost = post;

        if (post.classification === "expected_reached") {
          if (cowCheckpoint) {
            await disposeTransactionalCowCheckpoint(cowCheckpoint);
            cowCheckpoint = null;
          }
          const focusNote = post.focusChangedAfterAction
            ? post.postActionFocusWindow
              ? `; focus moved to "${post.postActionFocusWindow.title}" (${post.postActionFocusWindow.app})`
              : "; focus left original window"
            : "";
          return this.recordReceipt({
            id: txId,
            at,
            actionName: request.actionName,
            tier: request.tier,
            ok: true,
            attempts,
            actionExecuted,
            executedClicks,
            hidInjectionsExecuted: hidInjections,
            focusChangedAfterClick: post.focusChangedAfterAction,
            ...(post.postActionFocusWindow !== undefined
              ? { postActionFocusWindow: post.postActionFocusWindow }
              : {}),
            classification: "expected_reached",
            replanAction,
            preActLatencyMs: pre.latencyMs,
            postActLatencyMs: post.latencyMs,
            visualTaintLatched: request.tier === "visual_grounding",
            requiresUserConfirmation: false,
            preActVerdict: pre,
            postActReport: post,
            ...(spatialConsensus ? { spatialConsensus } : {}),
            ...(bbonResult ? { bbonResult } : {}),
            summary: `ActionTransaction "${request.actionName}" succeeded (${attempts} attempt(s), executedClicks=${executedClicks}, pre=${pre.latencyMs}ms, post=${post.latencyMs}ms${focusNote}).`,
          });
        }

        if (post.classification === "unexpected_modal") {
          request.onVisualTaint?.(post.reason);
          replanAction = "fail_closed_pause_modal";
          break;
        }

        if (post.classification === "no_op" && !usedAutoZoom && request.onAutoZoomRetry) {
          usedAutoZoom = true;
          replanAction = "auto_zoom_pass2_retry";
          await request.onAutoZoomRetry();
          continue;
        }

        // Never blindly re-execute/duplicate-click after an action already executed and
        // focus shifted; pre-act bounds requery already handles window movement safely
        // before any HID injection lands.
        break;
      }

      // Transaction did NOT reach expected post-condition -> trigger CoW rollback if mutating!
      let cowRollback: TransactionalCowRollbackReceipt | undefined;
      if (cowCheckpoint) {
        cowRollback = await rollbackTransactionalCowCheckpoint(cowCheckpoint);
        cowCheckpoint = null;
        if (replanAction !== "fail_closed_pause_modal") {
          replanAction = "cow_rollback_triggered";
        }
      }

      const finalClassification: ActionTransactionReceipt["classification"] =
        lastPost?.classification ??
        (lastPre?.perturbation === "unexpected_modal"
          ? "unexpected_modal"
          : lastPre?.perturbation === "focus_stolen_or_moved"
            ? "focus_stolen_or_moved"
            : "pre_act_blocked");

      const visualTaintLatched =
        lastPre?.visualTaint === true ||
        lastPost?.visualTaint === true ||
        request.tier === "visual_grounding";
      const requiresUserConfirmation =
        lastPre?.requiresUserConfirmation === true ||
        lastPost?.requiresUserConfirmation === true ||
        finalClassification === "unexpected_modal";

      // Log secret-scrubbed failure trajectory to worldModelSeam.ts!
      const trajectoryRecord = buildScrubbedTrajectoryRecord({
        preState: {
          actionName: request.actionName,
          tier: request.tier,
          windowApp: currentTarget.app,
          windowPid: currentTarget.pid,
        },
        actionAst: {
          kind: request.tier === "a11y_tree" ? "a11y" : "gui",
          operation: request.actionName,
          target: currentTarget.app || "desktop",
          argKeys: compiled.conditions.map((c) => c.kind),
          stepCount: attempts,
        },
        postDelta: {
          ok: false,
          filesAdded: 0,
          filesModified: cowRollback?.filesRestored ?? 0,
          filesRemoved: cowRollback?.filesRemoved ?? 0,
          affectedPaths: request.mutatingWorkspaceDir ? [request.mutatingWorkspaceDir] : [],
          postConditionsPassed: 0,
          postConditionsTotal: compiled.conditions.length,
          summary: lastPost?.reason ?? lastPre?.reason ?? "ActionTransaction diverged.",
        },
        reversible: Boolean(cowRollback?.verifiedByteIdentical),
        ...(finalClassification === "expected_reached" ||
        finalClassification === "no_op" ||
        finalClassification === "unexpected_modal" ||
        finalClassification === "focus_stolen_or_moved"
          ? { perturbation: finalClassification }
          : {}),
        ...(cowRollback
          ? {
              cowRollback: {
                backend: cowRollback.backend,
                verifiedByteIdentical: cowRollback.verifiedByteIdentical,
                filesRestored: cowRollback.filesRestored,
                filesRemoved: cowRollback.filesRemoved,
                treeSha256: cowRollback.postTreeSha256,
              },
            }
          : {}),
      });
      await this.trajectoryStore?.append(trajectoryRecord);

      const baseFailureReason =
        lastPost?.reason ?? lastPre?.reason ?? "ActionTransaction blocked fail-closed.";
      const executedPrefix = actionExecuted
        ? executedClicks > 0
          ? `${executedClicks} click(s) already executed before post-action halt: `
          : "Action already executed before post-action halt: "
        : "";
      const summaryText = cowRollback
        ? `${executedPrefix}${baseFailureReason} ${cowRollback.summary}`
        : `${executedPrefix}${baseFailureReason}`;

      return this.recordReceipt({
        id: txId,
        at,
        actionName: request.actionName,
        tier: request.tier,
        ok: false,
        attempts,
        actionExecuted,
        executedClicks,
        hidInjectionsExecuted: hidInjections,
        focusChangedAfterClick: lastPost?.focusChangedAfterAction === true,
        ...(lastPost && lastPost.postActionFocusWindow !== undefined
          ? { postActionFocusWindow: lastPost.postActionFocusWindow }
          : {}),
        classification: finalClassification,
        replanAction,
        preActLatencyMs: lastPre?.latencyMs ?? 0,
        postActLatencyMs: lastPost?.latencyMs ?? 0,
        visualTaintLatched,
        requiresUserConfirmation,
        preActVerdict:
          lastPre ?? {
            allowed: false,
            latencyMs: 0,
            withinBudget: true,
            perturbation: "policy_blocked",
            visualTaint: false,
            requiresUserConfirmation: false,
            liveWindow: null,
            boundsDeltaPx: 0,
            reason: "Pre-Act Guard did not complete.",
          },
        ...(lastPost ? { postActReport: lastPost } : {}),
        ...(spatialConsensus ? { spatialConsensus } : {}),
        ...(bbonResult ? { bbonResult } : {}),
        ...(cowRollback ? { cowRollback } : {}),
        trajectoryRecord,
        summary: summaryText,
      });
    } catch (err) {
      // Mid-mutation exception in executeAction / observePostAction / replan hooks:
      // ALWAYS roll back the transactional CoW checkpoint before rethrowing so host workspace
      // is NEVER left corrupted!
      if (cowCheckpoint) {
        const cp = cowCheckpoint;
        cowCheckpoint = null;
        const cowRollback = await rollbackTransactionalCowCheckpoint(cp);
        const errMsg = err instanceof Error ? err.message : String(err);
        const trajectoryRecord = buildScrubbedTrajectoryRecord({
          preState: {
            actionName: request.actionName,
            tier: request.tier,
            windowApp: currentTarget.app,
            windowPid: currentTarget.pid,
          },
          actionAst: {
            kind: request.tier === "a11y_tree" ? "a11y" : "gui",
            operation: request.actionName,
            target: currentTarget.app || "desktop",
            argKeys: compiled.conditions.map((c) => c.kind),
            stepCount: Math.max(1, attempts),
          },
          postDelta: {
            ok: false,
            filesAdded: 0,
            filesModified: cowRollback.filesRestored,
            filesRemoved: cowRollback.filesRemoved,
            affectedPaths: request.mutatingWorkspaceDir ? [request.mutatingWorkspaceDir] : [],
            postConditionsPassed: 0,
            postConditionsTotal: compiled.conditions.length,
            summary: `ActionTransaction threw mid-mutation (${errMsg.slice(0, 120)}); ${cowRollback.summary}`,
          },
          reversible: cowRollback.verifiedByteIdentical,
          cowRollback: {
            backend: cowRollback.backend,
            verifiedByteIdentical: cowRollback.verifiedByteIdentical,
            filesRestored: cowRollback.filesRestored,
            filesRemoved: cowRollback.filesRemoved,
            treeSha256: cowRollback.postTreeSha256,
          },
        });
        await this.trajectoryStore?.append(trajectoryRecord);
        this.recordReceipt({
          id: txId,
          at,
          actionName: request.actionName,
          tier: request.tier,
          ok: false,
          attempts: Math.max(1, attempts),
          actionExecuted,
          executedClicks,
          hidInjectionsExecuted: hidInjections,
          focusChangedAfterClick: lastPost?.focusChangedAfterAction === true,
          ...(lastPost && lastPost.postActionFocusWindow !== undefined
            ? { postActionFocusWindow: lastPost.postActionFocusWindow }
            : {}),
          classification: "pre_act_blocked",
          replanAction: "cow_rollback_triggered",
          preActLatencyMs: lastPre?.latencyMs ?? 0,
          postActLatencyMs: lastPost?.latencyMs ?? 0,
          visualTaintLatched: request.tier === "visual_grounding",
          requiresUserConfirmation: false,
          preActVerdict:
            lastPre ?? {
              allowed: false,
              latencyMs: 0,
              withinBudget: true,
              perturbation: "policy_blocked",
              visualTaint: false,
              requiresUserConfirmation: false,
              liveWindow: null,
              boundsDeltaPx: 0,
              reason: `ActionTransaction threw mid-mutation: ${errMsg.slice(0, 120)}`,
            },
          ...(lastPost ? { postActReport: lastPost } : {}),
          ...(spatialConsensus ? { spatialConsensus } : {}),
          ...(bbonResult ? { bbonResult } : {}),
          cowRollback,
          trajectoryRecord,
          summary: `ActionTransaction threw mid-mutation (${errMsg.slice(0, 120)}); ${cowRollback.summary}`,
        });
      }
      throw err;
    } finally {
      if (cowCheckpoint) {
        await disposeTransactionalCowCheckpoint(cowCheckpoint);
      }
    }
  }
}
