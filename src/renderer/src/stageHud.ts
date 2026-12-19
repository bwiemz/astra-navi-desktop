/**
 * Zero-Clutter Stage HUD (`P4-5`):
 * - Active-only collapsible single-line Mission Progress HUD pill anchored cleanly
 *   near `#balloon`/`#status-pill`. Stays completely hidden at idle, appears ONLY while
 *   a mission is active/paused, exposes Pause/Resume/Cancel controls, and auto-collapses
 *   10 seconds after completion.
 * - Calm 1-Click Quick-Undo (`SnapshotUndo`) chips strictly inside `#live-footer`,
 *   reacting to `snapshot-captured` events (`snapshotId`, `tool`, `paths`) and invoking
 *   the existing `undoSnapshot` bridge.
 *
 * Strictly `document.createElement` + `textContent` only (zero raw HTML sinks).
 */

export const MISSION_COMPLETE_AUTOCOLLAPSE_MS = 10_000;
export const MAX_LIVE_UNDO_CHIPS = 3;

export type MissionHudStatus = "idle" | "active" | "running" | "paused" | "completed" | "cancelled";

export interface MissionHudUpdate {
  missionId: string;
  status: MissionHudStatus;
  title?: string;
  activeStepTitle?: string;
  stepIndex?: number;
  totalSteps?: number;
}

export interface MissionHudElements {
  root: HTMLElement;
  toggleBtn: HTMLButtonElement;
  stepLabel: HTMLElement;
  controlsWrap: HTMLElement;
  pauseResumeBtn: HTMLButtonElement;
  cancelBtn: HTMLButtonElement;
}

export interface MissionHudOptions {
  autoCollapseMs?: number;
  onAction?: (action: "pause" | "resume" | "cancel", missionId: string) => void | Promise<void>;
  onMissionPropChange?: (active: boolean) => void;
  onVisibilityChange?: (visible: boolean) => void;
}

export interface MissionHudController {
  update(event: MissionHudUpdate | null): void;
  setCollapsed(collapsed: boolean): void;
  isVisible(): boolean;
  isCollapsed(): boolean;
  getCurrent(): MissionHudUpdate | null;
  unmount(): void;
}

function summarizeMissionStep(event: MissionHudUpdate): string {
  const step = (event.activeStepTitle ?? event.title ?? "").trim() || "Mission";
  const stepNum =
    typeof event.stepIndex === "number" && Number.isFinite(event.stepIndex) && event.stepIndex >= 0
      ? Math.trunc(event.stepIndex) + 1
      : null;
  const total =
    typeof event.totalSteps === "number" && Number.isFinite(event.totalSteps) && event.totalSteps > 0
      ? Math.trunc(event.totalSteps)
      : null;
  const progress = stepNum !== null && total !== null ? ` (${Math.min(stepNum, total)}/${total})` : "";
  if (event.status === "paused") return `Paused · ${step}${progress}`;
  if (event.status === "completed") return `Done · ${step}`;
  return `${step}${progress}`;
}

export function createMissionHudController(
  elements: MissionHudElements,
  options: MissionHudOptions = {},
): MissionHudController {
  const autoCollapseMs = Math.max(
    250,
    Number.isFinite(options.autoCollapseMs)
      ? Number(options.autoCollapseMs)
      : MISSION_COMPLETE_AUTOCOLLAPSE_MS,
  );
  let current: MissionHudUpdate | null = null;
  let collapsed = false;
  let visible = false;
  let propActive = false;
  let busyAction: "pause" | "resume" | "cancel" | null = null;
  let actionError: string | null = null;
  let autoCollapseTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = (): void => {
    if (autoCollapseTimer !== null) {
      clearTimeout(autoCollapseTimer);
      autoCollapseTimer = null;
    }
  };

  const syncBodyMissionHudFlag = (next: boolean): void => {
    const body =
      elements.root.ownerDocument?.body ?? (typeof document !== "undefined" ? document.body : null);
    if (!body) return;
    if (next) {
      body.dataset["missionHudVisible"] = "true";
    } else {
      delete body.dataset["missionHudVisible"];
    }
  };

  const emitPropActive = (next: boolean): void => {
    if (next === propActive) return;
    propActive = next;
    options.onMissionPropChange?.(next);
  };

  const emitVisible = (next: boolean): void => {
    syncBodyMissionHudFlag(next);
    if (next === visible) return;
    visible = next;
    options.onVisibilityChange?.(next);
  };

  const render = (): void => {
    if (!current || current.status === "idle" || current.status === "cancelled") {
      elements.root.hidden = true;
      elements.root.dataset["status"] = "idle";
      elements.root.dataset["collapsed"] = "false";
      elements.stepLabel.textContent = "";
      elements.pauseResumeBtn.hidden = true;
      elements.cancelBtn.hidden = true;
      emitPropActive(false);
      emitVisible(false);
      return;
    }

    const isCompleted = current.status === "completed";
    const isPaused = current.status === "paused";
    const isActiveWork = current.status === "active" || current.status === "running";

    elements.root.hidden = false;
    elements.root.dataset["status"] = current.status;
    elements.root.dataset["collapsed"] = String(collapsed);
    elements.toggleBtn.setAttribute("aria-expanded", String(!collapsed));
    elements.toggleBtn.textContent = collapsed ? "▸" : "▾";
    elements.toggleBtn.title = collapsed ? "Expand mission controls" : "Collapse mission controls";
    elements.stepLabel.textContent = actionError ?? summarizeMissionStep(current);

    const isBusy = busyAction !== null;
    elements.controlsWrap.hidden = collapsed || isCompleted;
    elements.pauseResumeBtn.hidden = isCompleted;
    elements.pauseResumeBtn.disabled = isBusy;
    elements.pauseResumeBtn.textContent =
      busyAction === "pause" || busyAction === "resume"
        ? "Working…"
        : isPaused
          ? "Resume"
          : "Pause";
    elements.pauseResumeBtn.setAttribute(
      "aria-label",
      isPaused ? "Resume active mission" : "Pause active mission",
    );
    elements.cancelBtn.hidden = isCompleted;
    elements.cancelBtn.disabled = isBusy;
    elements.cancelBtn.textContent = busyAction === "cancel" ? "Working…" : "Cancel";
    elements.cancelBtn.setAttribute("aria-label", "Cancel active mission");

    emitPropActive(isActiveWork);
    emitVisible(true);
  };

  const onToggleClick = (): void => {
    collapsed = !collapsed;
    render();
  };

  const onPauseResumeClick = (): void => {
    if (
      busyAction !== null ||
      !current ||
      current.status === "completed" ||
      current.status === "idle" ||
      current.status === "cancelled"
    ) {
      return;
    }
    const action = current.status === "paused" ? "resume" : "pause";
    const maybePromise = options.onAction?.(action, current.missionId);
    if (maybePromise && typeof (maybePromise as PromiseLike<unknown>).then === "function") {
      busyAction = action;
      actionError = null;
      render();
      void Promise.resolve(maybePromise)
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          actionError = `Could not ${action}: ${msg}`;
        })
        .finally(() => {
          busyAction = null;
          render();
        });
    }
  };

  const onCancelClick = (): void => {
    if (
      busyAction !== null ||
      !current ||
      current.status === "idle" ||
      current.status === "cancelled"
    ) {
      return;
    }
    const missionId = current.missionId;
    const maybePromise = options.onAction?.("cancel", missionId);
    if (maybePromise && typeof (maybePromise as PromiseLike<unknown>).then === "function") {
      busyAction = "cancel";
      actionError = null;
      render();
      void Promise.resolve(maybePromise)
        .then(() => {
          clearTimer();
          if (current?.missionId === missionId) {
            current = null;
            collapsed = false;
          }
        })
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          actionError = `Could not cancel: ${msg}`;
        })
        .finally(() => {
          busyAction = null;
          render();
        });
      return;
    }
    clearTimer();
    current = null;
    collapsed = false;
    actionError = null;
    render();
  };

  elements.toggleBtn.addEventListener("click", onToggleClick);
  elements.pauseResumeBtn.addEventListener("click", onPauseResumeClick);
  elements.cancelBtn.addEventListener("click", onCancelClick);

  // Strictly hidden at startup (zero permanent cockpit chrome).
  render();

  return {
    update(event: MissionHudUpdate | null): void {
      clearTimer();
      if (!event || event.status === "idle" || event.status === "cancelled") {
        current = null;
        collapsed = false;
        actionError = null;
        render();
        return;
      }
      if (!current || current.missionId !== event.missionId) {
        collapsed = false;
      }
      current = { ...event };
      actionError = null;
      render();
      if (event.status === "completed") {
        autoCollapseTimer = setTimeout(() => {
          autoCollapseTimer = null;
          if (current?.status === "completed") {
            current = null;
            collapsed = false;
            render();
          }
        }, autoCollapseMs);
      }
    },
    setCollapsed(nextCollapsed: boolean): void {
      collapsed = Boolean(nextCollapsed);
      render();
    },
    isVisible: () => visible,
    isCollapsed: () => collapsed,
    getCurrent: () => (current ? { ...current } : null),
    unmount(): void {
      clearTimer();
      elements.toggleBtn.removeEventListener("click", onToggleClick);
      elements.pauseResumeBtn.removeEventListener("click", onPauseResumeClick);
      elements.cancelBtn.removeEventListener("click", onCancelClick);
      current = null;
      emitPropActive(false);
      emitVisible(false);
    },
  };
}

export interface SnapshotCapturedEvent {
  snapshotId: string;
  tool: string;
  paths: readonly string[];
  createdAtMs?: number;
}

export interface SnapshotUndoResult {
  ok: boolean;
  message?: string;
  restored?: readonly string[];
}

export interface LiveUndoChipsOptions {
  maxChips?: number;
  dismissDoneMs?: number;
  onUndo: (snapshotId: string) => Promise<SnapshotUndoResult>;
  onChange?: (count: number) => void;
}

export interface LiveUndoChipsController {
  pushSnapshot(event: SnapshotCapturedEvent): boolean;
  undo(snapshotId: string): Promise<SnapshotUndoResult>;
  clear(): void;
  count(): number;
  listIds(): string[];
  unmount(): void;
}

function formatUndoChipLabel(event: SnapshotCapturedEvent): string {
  const firstPath = event.paths.find((p) => typeof p === "string" && p.trim().length > 0)?.trim();
  const base = firstPath
    ? firstPath.split(/[\\/]/).filter(Boolean).pop() ?? firstPath
    : event.tool.trim() || "change";
  const extraCount = Math.max(0, event.paths.filter((p) => p.trim().length > 0).length - 1);
  const shortBase = base.length > 22 ? `${base.slice(0, 19)}…` : base;
  return extraCount > 0 ? `Undo ${shortBase} (+${extraCount})` : `Undo ${shortBase}`;
}

export function createLiveUndoChipsController(
  container: HTMLElement,
  options: LiveUndoChipsOptions,
): LiveUndoChipsController {
  const maxChips = Math.max(1, Math.min(6, options.maxChips ?? MAX_LIVE_UNDO_CHIPS));
  const dismissDoneMs = Math.max(100, options.dismissDoneMs ?? 3200);
  const chips = new Map<
    string,
    {
      event: SnapshotCapturedEvent;
      button: HTMLButtonElement;
      busy: boolean;
      undone: boolean;
      dismissTimer: ReturnType<typeof setTimeout> | null;
    }
  >();

  const syncContainer = (): void => {
    container.hidden = chips.size === 0;
    options.onChange?.(chips.size);
  };

  const removeChip = (snapshotId: string): void => {
    const entry = chips.get(snapshotId);
    if (!entry) return;
    if (entry.dismissTimer !== null) {
      clearTimeout(entry.dismissTimer);
      entry.dismissTimer = null;
    }
    entry.button.remove();
    chips.delete(snapshotId);
    syncContainer();
  };

  const undo = async (snapshotId: string): Promise<SnapshotUndoResult> => {
    const entry = chips.get(snapshotId);
    if (!entry) {
      return { ok: false, message: "Undo snapshot is no longer available." };
    }
    if (entry.busy || entry.undone) {
      return { ok: entry.undone, message: entry.undone ? "Already undone." : "Undo in progress." };
    }
    entry.busy = true;
    entry.button.disabled = true;
    entry.button.dataset["state"] = "undoing";
    entry.button.textContent = "Undoing…";
    try {
      const result = await options.onUndo(snapshotId);
      if (result.ok) {
        entry.busy = false;
        entry.undone = true;
        entry.button.dataset["state"] = "done";
        entry.button.textContent = "Undone";
        entry.dismissTimer = setTimeout(() => {
          removeChip(snapshotId);
        }, dismissDoneMs);
      } else {
        entry.busy = false;
        entry.button.disabled = false;
        entry.button.dataset["state"] = "error";
        entry.button.textContent = "Undo failed";
        entry.button.title = result.message?.trim() || "Could not restore snapshot.";
      }
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      entry.busy = false;
      entry.button.disabled = false;
      entry.button.dataset["state"] = "error";
      entry.button.textContent = "Undo failed";
      entry.button.title = message;
      return { ok: false, message };
    }
  };

  const pushSnapshot = (event: SnapshotCapturedEvent): boolean => {
    const snapshotId = typeof event.snapshotId === "string" ? event.snapshotId.trim() : "";
    if (!snapshotId) return false;
    if (chips.has(snapshotId)) {
      removeChip(snapshotId);
    }
    while (chips.size >= maxChips) {
      const oldest = chips.keys().next().value;
      if (typeof oldest === "string") removeChip(oldest);
      else break;
    }

    const cleanPaths = Array.isArray(event.paths)
      ? event.paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
      : [];
    const normalized: SnapshotCapturedEvent = {
      snapshotId,
      tool: typeof event.tool === "string" && event.tool.trim() ? event.tool.trim() : "tool",
      paths: cleanPaths,
      createdAtMs: event.createdAtMs ?? Date.now(),
    };

    const button = document.createElement("button");
    button.type = "button";
    button.className = "copy live-undo-chip";
    button.dataset["snapshotId"] = snapshotId;
    button.dataset["state"] = "ready";
    button.textContent = formatUndoChipLabel(normalized);
    const pathPreview = cleanPaths.slice(0, 3).join(", ");
    button.title = pathPreview
      ? `Restore snapshot before ${normalized.tool}: ${pathPreview}`
      : `Restore snapshot before ${normalized.tool}`;
    button.setAttribute("aria-label", button.title);
    button.addEventListener("click", () => {
      void undo(snapshotId);
    });

    container.append(button);
    chips.set(snapshotId, {
      event: normalized,
      button,
      busy: false,
      undone: false,
      dismissTimer: null,
    });
    syncContainer();
    return true;
  };

  syncContainer();

  return {
    pushSnapshot,
    undo,
    clear(): void {
      for (const id of [...chips.keys()]) {
        removeChip(id);
      }
    },
    count: () => chips.size,
    listIds: () => [...chips.keys()],
    unmount(): void {
      for (const id of [...chips.keys()]) {
        removeChip(id);
      }
    },
  };
}

export interface StatusPillGrantShieldOptions {
  onRevokeAll: () =>
    | Promise<{ ok?: boolean; activeCount?: number; error?: string } | undefined>
    | { ok?: boolean; activeCount?: number; error?: string }
    | undefined;
  onError?: (message: string) => void;
}

export interface StatusPillGrantShieldController {
  setActiveCount(count: number): void;
  getActiveCount(): number;
  isVisible(): boolean;
  unmount(): void;
}

/**
 * Subtle `#status-pill` tiny shield dot indicator + 1-click revoke button (`SA-5b`).
 * Strictly hidden at idle (0 active grants — zero permanent chrome clutter).
 * Uses `textContent` / attributes only (zero raw HTML sinks).
 */
export function createStatusPillGrantShield(
  button: HTMLButtonElement,
  options: StatusPillGrantShieldOptions,
): StatusPillGrantShieldController {
  let activeCount = 0;
  let busy = false;
  let lastError: string | null = null;

  const render = (): void => {
    const visible = activeCount > 0;
    button.hidden = !visible;
    button.disabled = busy;
    button.dataset["count"] = String(activeCount);
    const label = lastError
      ? `Grant revoke failed (${lastError}) — click to retry`
      : activeCount === 1
        ? "1 active scoped permission — click to revoke"
        : `${activeCount} active scoped permissions — click to revoke all`;
    button.title = visible ? label : "No active scoped permissions";
    button.setAttribute("aria-label", visible ? label : "No active scoped permissions");
  };

  const onClick = (): void => {
    if (busy || activeCount <= 0) return;
    busy = true;
    lastError = null;
    render();
    void Promise.resolve(options.onRevokeAll())
      .then((res) => {
        if (res && typeof res === "object" && res.ok === false) {
          lastError = res.error ?? "unavailable";
          options.onError?.(`Couldn't revoke active permissions: ${lastError}`);
          return;
        }
        if (res && typeof res === "object" && typeof res.activeCount === "number") {
          activeCount = Math.max(0, Math.trunc(res.activeCount));
        } else {
          activeCount = 0;
        }
      })
      .catch((err: unknown) => {
        lastError = err instanceof Error ? err.message : String(err);
        options.onError?.(`Couldn't revoke active permissions: ${lastError}`);
      })
      .finally(() => {
        busy = false;
        render();
      });
  };

  button.addEventListener("click", onClick);
  render();

  return {
    setActiveCount(count: number): void {
      activeCount = Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0;
      lastError = null;
      render();
    },
    getActiveCount: () => activeCount,
    isVisible: () => activeCount > 0,
    unmount(): void {
      button.removeEventListener("click", onClick);
      activeCount = 0;
      busy = false;
      render();
    },
  };
}
