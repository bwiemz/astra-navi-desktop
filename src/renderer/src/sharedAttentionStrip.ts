import {
  attentionKindBadge,
  formatAttentionSummary,
  type AttentionTarget,
  type SharedAttentionState,
} from "../../shared/sharedAttention.ts";

/**
 * Shared Attention UI Strip (Renderer Chip Component).
 *
 * Always shows the user what Astra thinks `"this"` currently refers to, with one-click
 * **Pin / Unpin** and **Switch / Correct** controls before Astra acts.
 *
 * Security invariant: strictly DOM `createElement` + `textContent` (zero raw HTML sinks).
 */

export interface StripElementLike {
  className: string;
  classList: { add(token: string): void };
  dataset: Record<string, string | undefined>;
  textContent: string | null;
  hidden: boolean;
  disabled?: boolean;
  type?: string;
  setAttribute(name: string, value: string): void;
  append(...nodes: StripElementLike[]): void;
  replaceChildren(...nodes: StripElementLike[]): void;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface StripDocumentLike {
  createElement(tagName: string): StripElementLike;
}

export interface SharedAttentionStripCallbacks {
  onPin(targetId?: string): void;
  onUnpin(): void;
  onSelectCandidate(targetId: string): void;
  onCorrect?(query: string): void;
}

export interface SharedAttentionStripController {
  update(state: SharedAttentionState): void;
  getState(): SharedAttentionState;
  dispose(): void;
}

const EMPTY_STATE: SharedAttentionState = {
  current: null,
  candidates: [],
  pinnedTarget: null,
  updatedAt: "",
};

function shortCandidateLabel(target: AttentionTarget): string {
  const loc =
    target.relativeFile && target.line
      ? `${target.relativeFile}:${target.line}`
      : target.relativeFile || target.label;
  return `[${attentionKindBadge(target.kind)}] ${loc}${target.app ? ` (${target.app})` : ""}`;
}

function resolveDocument(doc?: StripDocumentLike): StripDocumentLike {
  if (doc) return doc;
  const globalDoc = (globalThis as { document?: StripDocumentLike }).document;
  if (!globalDoc) {
    throw new Error("SharedAttentionStrip requires a DOM Document.");
  }
  return globalDoc;
}

export function createSharedAttentionStrip(
  container: StripElementLike,
  callbacks: SharedAttentionStripCallbacks,
  doc?: StripDocumentLike,
): SharedAttentionStripController {
  const dom = resolveDocument(doc);
  let state: SharedAttentionState = EMPTY_STATE;
  let pickerOpen = false;
  let disposed = false;

  const root = dom.createElement("div");
  root.className = "shared-attention-strip";
  root.setAttribute("role", "region");
  root.setAttribute("aria-label", "Shared focus indicator");

  const chip = dom.createElement("div");
  chip.className = "shared-attention-chip";

  const badge = dom.createElement("span");
  badge.className = "shared-attention-badge";

  const summaryEl = dom.createElement("span");
  summaryEl.className = "shared-attention-summary";

  const actions = dom.createElement("div");
  actions.className = "shared-attention-actions";

  const pinBtn = dom.createElement("button");
  pinBtn.type = "button";
  pinBtn.className = "shared-attention-btn shared-attention-pin-btn";

  const switchBtn = dom.createElement("button");
  switchBtn.type = "button";
  switchBtn.className = "shared-attention-btn shared-attention-switch-btn";
  switchBtn.dataset["action"] = "toggle-candidates";
  switchBtn.textContent = "Switch";

  const candidateList = dom.createElement("div");
  candidateList.className = "shared-attention-candidates";
  candidateList.hidden = true;

  actions.append(pinBtn, switchBtn);
  chip.append(badge, summaryEl, actions);
  root.append(chip, candidateList);
  container.replaceChildren(root);

  const render = (): void => {
    if (disposed) return;
    const current = state.current;
    const isPinned = Boolean(state.pinnedTarget);

    root.dataset["pinned"] = isPinned ? "true" : "false";
    root.dataset["kind"] = current?.kind ?? "none";
    root.dataset["candidateCount"] = String(state.candidates.length);

    badge.textContent = current ? attentionKindBadge(current.kind) : "—";
    summaryEl.textContent = formatAttentionSummary(current);

    pinBtn.disabled = !current;
    pinBtn.dataset["action"] = isPinned ? "unpin" : "pin";
    pinBtn.textContent = isPinned ? "Unpin" : "Pin";
    pinBtn.setAttribute("aria-pressed", isPinned ? "true" : "false");

    switchBtn.disabled = state.candidates.length === 0;
    switchBtn.setAttribute("aria-expanded", pickerOpen ? "true" : "false");

    candidateList.hidden = !pickerOpen || state.candidates.length === 0;
    const items: StripElementLike[] = [];
    for (const candidate of state.candidates) {
      const btn = dom.createElement("button");
      btn.type = "button";
      btn.className = "shared-attention-candidate";
      if (current && candidate.id === current.id) {
        btn.classList.add("is-current");
      }
      btn.dataset["targetId"] = candidate.id;
      btn.dataset["kind"] = candidate.kind;
      btn.textContent = shortCandidateLabel(candidate);
      btn.addEventListener("click", () => {
        if (disposed) return;
        pickerOpen = false;
        callbacks.onSelectCandidate(candidate.id);
        render();
      });
      items.push(btn);
    }
    candidateList.replaceChildren(...items);
  };

  const onPinClick = (): void => {
    if (disposed || !state.current) return;
    if (state.pinnedTarget) {
      callbacks.onUnpin();
    } else {
      callbacks.onPin(state.current.id);
    }
  };

  const onSwitchClick = (): void => {
    if (disposed || state.candidates.length === 0) return;
    pickerOpen = !pickerOpen;
    render();
  };

  pinBtn.addEventListener("click", onPinClick);
  switchBtn.addEventListener("click", onSwitchClick);

  render();

  return {
    update(nextState: SharedAttentionState): void {
      if (disposed) return;
      state = {
        current: nextState.current ? { ...nextState.current } : null,
        pinnedTarget: nextState.pinnedTarget ? { ...nextState.pinnedTarget } : null,
        candidates: nextState.candidates.map((c) => ({ ...c })),
        updatedAt: nextState.updatedAt,
      };
      render();
    },
    getState(): SharedAttentionState {
      return {
        current: state.current ? { ...state.current } : null,
        pinnedTarget: state.pinnedTarget ? { ...state.pinnedTarget } : null,
        candidates: state.candidates.map((c) => ({ ...c })),
        updatedAt: state.updatedAt,
      };
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      pinBtn.removeEventListener("click", onPinClick);
      switchBtn.removeEventListener("click", onSwitchClick);
      container.replaceChildren();
    },
  };
}
