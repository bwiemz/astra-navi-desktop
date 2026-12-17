import type {
  AichanBridge,
  PermissionRequest,
  PermissionRiskLevel,
} from "../../../shared/ipc.ts";
import { mayAnswer, scrollHint } from "../conversation.ts";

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
    }
    if (request && isNew) {
      const risk: PermissionRiskLevel = request.risk ?? (request.sensitive ? "high-impact" : "modify");
      permissionTitle.textContent = request.title;
      permissionRisk.dataset["risk"] = risk;
      permissionRisk.textContent = RISK_LABELS[risk];
      permissionDetail.textContent = request.detail;
      permissionDetail.scrollTop = 0;
      permissionNote.textContent = request.note ?? "";
      permissionNote.scrollTop = 0;
      if (request.diff) {
        permissionPreviewSummary.textContent = "View file diff";
        renderDiffPreview(permissionPreviewBody, request.diff);
        permissionPreview.open = false;
        permissionPreview.hidden = false;
      } else if (request.rawCommand) {
        permissionPreviewSummary.textContent = "View raw command";
        renderDiffPreview(permissionPreviewBody, request.rawCommand);
        permissionPreview.open = false;
        permissionPreview.hidden = false;
      } else {
        permissionPreviewBody.replaceChildren();
        permissionPreview.open = false;
        permissionPreview.hidden = true;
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
    if (!request || answeredPermissions.has(request.id)) return;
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

  return {
    updatePermissionHints,
    showNextPermission,
    answerPermission,
  };
}
