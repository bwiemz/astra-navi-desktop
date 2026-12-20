import type { ApprovalBudgetSnapshot } from "../../../core/riskRules.ts";
import type {
  AichanBridge,
  PermissionRequest,
  PermissionRiskLevel,
} from "../../../shared/ipc.ts";
import {
  formatActionImpactCard,
  formatApprovalBudgetPauseCard,
  mayAnswer,
  scrollHint,
} from "../conversation.ts";

const PERMISSION_CLICK_GUARD_MS = 450;

const RISK_LABELS: Record<PermissionRiskLevel, string> = {
  "read-only": "Read-Only",
  modify: "Modify",
  "high-impact": "High-Impact",
};

export interface PermissionControllerDeps {
  bridge: AichanBridge;
  permissionQueue: PermissionRequest[];
  answeredPermissions: Map<string, "allow" | "allow-session" | "deny">;
  permissionCard: HTMLElement;
  permissionTitle: HTMLElement;
  permissionRisk: HTMLElement;
  permissionFlag: HTMLElement;
  permissionDetail: HTMLElement;
  permissionDetailMore: HTMLElement;
  permissionPreview: HTMLDetailsElement;
  permissionPreviewSummary: HTMLElement;
  permissionPreviewBody: HTMLElement;
  permissionNote: HTMLElement;
  permissionNoteMore: HTMLElement;
  permissionGuardHint: HTMLElement;
  permissionAsk: HTMLElement;
  permissionAllow: HTMLElement;
  permissionSession: HTMLButtonElement;
  permissionDeny: HTMLElement;
  permissionImpactCard?: HTMLElement | null;
  permissionImpactActionTarget?: HTMLElement | null;
  permissionImpactReversibility?: HTMLElement | null;
  permissionImpactBlastRadius?: HTMLElement | null;
  permissionTrustOnce?: HTMLButtonElement | null;
  approvalBudgetCard?: HTMLElement | null;
  approvalBudgetTitle?: HTMLElement | null;
  approvalBudgetDetail?: HTMLElement | null;
  approvalBudgetFresh?: HTMLButtonElement | null;
  approvalBudgetDismiss?: HTMLButtonElement | null;
  onStartFreshFromBudget?: () => void;
  liveScroll: HTMLElement;
  logLive: HTMLElement;
  askInput: HTMLTextAreaElement;
  isLogOpen: () => boolean;
  liveHasContent: () => boolean;
  getLastTypedAt: () => number | null;
  showBalloon: () => void;
  updateLayout: () => void;
}

export interface PermissionController {
  updatePermissionHints(): void;
  showNextPermission(): void;
  showApprovalBudgetPaused(summary: ApprovalBudgetSnapshot): void;
  clearApprovalBudgetPaused(): void;
  answerPermission(
    decision: "allow" | "allow-session" | "deny",
    by: "pointer" | "key-on-button" | "escape",
    key?: string,
  ): void;
}

function renderDiffPreview(body: HTMLElement, text: string): void {
  body.replaceChildren(
    ...text.split("\n").map((line) => {
      const div = document.createElement("div");
      div.className =
        line.startsWith("+") && !line.startsWith("+++")
          ? "diff-line diff-add"
          : line.startsWith("-") && !line.startsWith("---")
            ? "diff-line diff-del"
            : line.startsWith("@@")
              ? "diff-line diff-hunk"
              : "diff-line";
      div.textContent = line === "" ? " " : line;
      return div;
    }),
  );
}

export function createPermissionController(deps: PermissionControllerDeps): PermissionController {
  const {
    bridge,
    permissionQueue,
    answeredPermissions,
    permissionCard,
    permissionTitle,
    permissionRisk,
    permissionFlag,
    permissionDetail,
    permissionDetailMore,
    permissionPreview,
    permissionPreviewSummary,
    permissionPreviewBody,
    permissionNote,
    permissionNoteMore,
    permissionGuardHint,
    permissionAsk,
    permissionAllow,
    permissionSession,
    permissionDeny,
    permissionImpactCard,
    permissionImpactActionTarget,
    permissionImpactReversibility,
    permissionImpactBlastRadius,
    permissionTrustOnce,
    approvalBudgetCard,
    approvalBudgetTitle,
    approvalBudgetDetail,
    approvalBudgetFresh,
    approvalBudgetDismiss,
    liveScroll,
    logLive,
    askInput,
  } = deps;

  let shownPermissionId: string | null = null;
  let permissionShownAt = 0;
  let permissionButtonFocusedAt: number | null = null;
  let permissionPointerDownAt: number | null = null;
  let lastPermissionKey: string | undefined;
  let permissionLines = { detail: 0, note: 0 };
  let activeDeclassification: { toolName: string; exactTarget: string; ttlMs: 120_000 } | null =
    null;
  let declassifyInFlight = false;

  function updatePermissionHints(): void {
    if (permissionCard.hidden) return;
    const boxes = [
      [permissionDetail, permissionDetailMore, permissionLines.detail],
      [permissionNote, permissionNoteMore, permissionLines.note],
    ] as const;
    for (const [box, more, lines] of boxes) {
      const hint = scrollHint(lines, box);
      more.hidden = hint === null;
      if (hint !== null && more.textContent !== hint) more.textContent = hint;
    }
  }

  permissionDetail.addEventListener("scroll", updatePermissionHints, { passive: true });
  permissionNote.addEventListener("scroll", updatePermissionHints, { passive: true });
  new ResizeObserver(updatePermissionHints).observe(permissionDetail);
  new ResizeObserver(updatePermissionHints).observe(permissionNote);

  function showNextPermission(): void {
    const request = permissionQueue[0];
    permissionCard.hidden = request === undefined;
    const isNew = request !== undefined && request.id !== shownPermissionId;
    if (isNew) permissionShownAt = performance.now();
    shownPermissionId = request?.id ?? null;
    if (isNew || !request) {
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && permissionCard.contains(focused)) focused.blur();
      permissionButtonFocusedAt = null;
      permissionPointerDownAt = null;
      permissionGuardHint.hidden = true;
      permissionGuardHint.textContent = "";
      permissionAsk.textContent = "";
      activeDeclassification = null;
      declassifyInFlight = false;
      if (permissionTrustOnce) {
        permissionTrustOnce.hidden = true;
        permissionTrustOnce.disabled = false;
      }
    }
    if (request && isNew) {
      const risk: PermissionRiskLevel = request.risk ?? (request.sensitive ? "high-impact" : "modify");
      const impact = formatActionImpactCard(request);
      permissionTitle.textContent = request.title;
      permissionRisk.dataset["risk"] = risk;
      permissionRisk.textContent = RISK_LABELS[risk];

      // 4-Row ActionPreview Impact Card (Rows 1–3 structured rows + Row 4 expandable diff)
      if (permissionImpactCard) {
        permissionImpactCard.hidden = false;
      }
      if (permissionImpactActionTarget) {
        permissionImpactActionTarget.textContent = `${impact.actionLabel} → ${impact.exactTarget}`;
      }
      if (permissionImpactReversibility) {
        permissionImpactReversibility.dataset["tone"] = impact.reversibilityTone;
        permissionImpactReversibility.textContent = impact.reversibilityBadge;
        permissionImpactReversibility.title = impact.reversibilityDetail;
      }
      if (permissionImpactBlastRadius) {
        permissionImpactBlastRadius.textContent = impact.blastRadiusSummary;
      }

      permissionDetail.textContent = request.detail;
      permissionDetail.scrollTop = 0;
      permissionNote.textContent = request.note ?? "";
      permissionNote.scrollTop = 0;
      if (impact.counterfactualDiffText) {
        permissionPreviewSummary.textContent = impact.counterfactualTitle;
        renderDiffPreview(permissionPreviewBody, impact.counterfactualDiffText);
        permissionPreview.open = false;
        permissionPreview.hidden = false;
      } else {
        permissionPreviewBody.replaceChildren();
        permissionPreview.open = false;
        permissionPreview.hidden = true;
      }

      if (
        permissionTrustOnce &&
        impact.declassification &&
        impact.declassification.eligible &&
        typeof bridge.approvalPreview?.declassifyTargetOnce === "function"
      ) {
        activeDeclassification = {
          toolName: impact.declassification.toolName,
          exactTarget: impact.declassification.exactTarget,
          ttlMs: impact.declassification.ttlMs,
        };
        permissionTrustOnce.textContent = impact.declassification.buttonLabel;
        permissionTrustOnce.dataset["toolName"] = impact.declassification.toolName;
        permissionTrustOnce.dataset["exactTarget"] = impact.declassification.exactTarget;
        permissionTrustOnce.hidden = false;
        permissionTrustOnce.disabled = false;
      } else if (permissionTrustOnce) {
        permissionTrustOnce.hidden = true;
      }
      permissionLines = {
        detail: request.detail.split("\n").length,
        note: (request.note ?? "").split("\n").length,
      };
      permissionCard.classList.toggle("is-sensitive", request.sensitive);
      permissionFlag.hidden = !request.sensitive;
      permissionSession.hidden = !request.canRemember;
      const firstLine = request.detail.split("\n")[0] ?? "";
      const rest = permissionLines.detail - 1;
      const asking =
        `She is asking before she acts (${RISK_LABELS[risk]}). ${request.title} ${firstLine.slice(0, 300)}` +
        `${rest > 0 ? ` (and ${rest} more ${rest === 1 ? "line" : "lines"})` : ""}. ` +
        "Answer with the buttons in her window, or press Escape for no.";
      window.setTimeout(() => {
        if (shownPermissionId === request.id) permissionAsk.textContent = asking;
      }, 60);
      deps.showBalloon();
      liveScroll.scrollTop = liveScroll.scrollHeight;
    } else if (request) {
      deps.showBalloon();
    } else if (deps.isLogOpen()) {
      logLive.hidden = !deps.liveHasContent();
      if (document.activeElement === document.body) askInput.focus();
    }
    deps.updateLayout();
    updatePermissionHints();
  }

  function answerPermission(
    decision: "allow" | "allow-session" | "deny",
    by: "pointer" | "key-on-button" | "escape",
    key?: string,
  ): void {
    const request = permissionQueue[0];
    if (!request || declassifyInFlight || answeredPermissions.has(request.id)) return;
    const risk: PermissionRiskLevel = request.risk ?? (request.sensitive ? "high-impact" : "modify");
    const counts = mayAnswer({
      now: performance.now(),
      shownAt: permissionShownAt,
      guardMs: PERMISSION_CLICK_GUARD_MS,
      by,
      buttonFocusedAt: permissionButtonFocusedAt,
      pointerDownAt: permissionPointerDownAt,
      risk,
      decision,
      lastTypedAt: deps.getLastTypedAt(),
      inputFocused: document.activeElement === askInput,
      ...(key ? { key } : {}),
    });
    if (!counts) {
      if (by === "key-on-button" && risk === "high-impact" && decision !== "deny") {
        permissionGuardHint.textContent =
          "High-impact action: click the button to confirm, or press Esc to deny.";
        permissionGuardHint.hidden = false;
      }
      return;
    }
    answeredPermissions.set(request.id, decision);
    bridge.answerPermission(request.id, decision);
  }

  permissionCard.addEventListener("focusin", (event) => {
    if (event.target instanceof HTMLButtonElement) permissionButtonFocusedAt = performance.now();
  });
  permissionCard.addEventListener("keydown", (event) => {
    if (event.target instanceof HTMLButtonElement && (event.key === "Enter" || event.key === " ")) {
      lastPermissionKey = event.key;
      window.setTimeout(() => {
        if (lastPermissionKey === event.key) lastPermissionKey = undefined;
      }, 300);
    }
  });
  permissionCard.addEventListener("pointerdown", (event) => {
    if (event.target instanceof Element && event.target.closest("button")) {
      permissionPointerDownAt = performance.now();
    }
  });

  function answerWith(decision: "allow" | "allow-session" | "deny"): (event: MouseEvent) => void {
    return (event) => {
      const key = lastPermissionKey;
      lastPermissionKey = undefined;
      answerPermission(decision, event.detail === 0 ? "key-on-button" : "pointer", key);
    };
  }

  permissionAllow.addEventListener("click", answerWith("allow"));
  permissionSession.addEventListener("click", answerWith("allow-session"));
  permissionDeny.addEventListener("click", answerWith("deny"));

  permissionTrustOnce?.addEventListener("click", (event) => {
    const request = permissionQueue[0];
    const binding = activeDeclassification;
    if (!request || !binding || declassifyInFlight || answeredPermissions.has(request.id)) return;
    const key = lastPermissionKey;
    lastPermissionKey = undefined;
    const by: "pointer" | "key-on-button" = event.detail === 0 ? "key-on-button" : "pointer";
    const risk: PermissionRiskLevel = request.risk ?? (request.sensitive ? "high-impact" : "modify");
    const counts = mayAnswer({
      now: performance.now(),
      shownAt: permissionShownAt,
      guardMs: PERMISSION_CLICK_GUARD_MS,
      by,
      buttonFocusedAt: permissionButtonFocusedAt,
      pointerDownAt: permissionPointerDownAt,
      risk,
      decision: "allow",
      lastTypedAt: deps.getLastTypedAt(),
      inputFocused: document.activeElement === askInput,
      ...(key ? { key } : {}),
    });
    if (!counts) {
      if (by === "key-on-button" && risk === "high-impact") {
        permissionGuardHint.textContent =
          "High-impact action: click the button to confirm, or press Esc to deny.";
        permissionGuardHint.hidden = false;
      }
      return;
    }
    const api = bridge.approvalPreview?.declassifyTargetOnce;
    if (!api) return;
    declassifyInFlight = true;
    permissionTrustOnce.disabled = true;
    void api({
      permissionId: request.id,
      toolName: binding.toolName,
      target: binding.exactTarget,
      ttlMs: binding.ttlMs,
    })
      .then((res) => {
        if (res.ok) {
          answeredPermissions.set(request.id, "allow");
          permissionGuardHint.textContent =
            "Trusted this exact target once (expires in 2m / 1 use). Session taint remains active for all other targets.";
          permissionGuardHint.hidden = false;
        } else {
          permissionGuardHint.textContent =
            res.error ?? "Could not issue single-target trust for this action.";
          permissionGuardHint.hidden = false;
          permissionTrustOnce.disabled = false;
        }
      })
      .catch((error: unknown) => {
        permissionGuardHint.textContent =
          error instanceof Error ? error.message : String(error);
        permissionGuardHint.hidden = false;
        permissionTrustOnce.disabled = false;
      })
      .finally(() => {
        declassifyInFlight = false;
      });
  });

  function showApprovalBudgetPaused(summary: ApprovalBudgetSnapshot): void {
    if (!approvalBudgetCard) return;
    const view = formatApprovalBudgetPauseCard(summary);
    if (approvalBudgetTitle) approvalBudgetTitle.textContent = view.title;
    if (approvalBudgetDetail) approvalBudgetDetail.textContent = view.detail;
    approvalBudgetCard.dataset["turnEscalations"] = String(summary.turnEscalations);
    approvalBudgetCard.dataset["episodeEscalations"] = String(summary.episodeEscalations);
    approvalBudgetCard.hidden = false;
    deps.showBalloon();
    deps.updateLayout();
  }

  function clearApprovalBudgetPaused(): void {
    if (!approvalBudgetCard) return;
    approvalBudgetCard.hidden = true;
    deps.updateLayout();
  }

  approvalBudgetFresh?.addEventListener("click", () => {
    clearApprovalBudgetPaused();
    void Promise.resolve(bridge.approvalPreview?.resetApprovalBudget?.()).catch(() => undefined);
    deps.onStartFreshFromBudget?.();
  });

  approvalBudgetDismiss?.addEventListener("click", () => {
    clearApprovalBudgetPaused();
  });

  return {
    updatePermissionHints,
    showNextPermission,
    showApprovalBudgetPaused,
    clearApprovalBudgetPaused,
    answerPermission,
  };
}
