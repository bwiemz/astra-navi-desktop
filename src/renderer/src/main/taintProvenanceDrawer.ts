import type { TaintLineageEntry, TaintLineageSnapshot } from "../../../core/shadowIfc.ts";
import type { AichanBridge } from "../../../shared/ipc.ts";

/**
 * Plain-Language IFC & Provenance Chip + Expandable Drawer (`src/renderer/src/main/taintProvenanceDrawer.ts`).
 *
 * Replaces the opaque boolean taint pill with an interactive chip showing why extra confirmation
 * is active (e.g., "Extra confirmation active because this chat read untrusted text from
 * github.com 2 turns ago") backed by live `ShadowIfcTracker` lineage metadata.
 *
 * Pure DOM (`document.createElement` / `textContent` / `replaceChildren`), zero unsafe DOM sinks.
 */

export interface TaintProvenanceDrawerDeps {
  readonly bridge: AichanBridge;
  readonly pill: HTMLElement | null;
  readonly toggleBtn: HTMLButtonElement | null;
  readonly labelEl: HTMLElement | null;
  readonly startFreshBtn: HTMLButtonElement | null;
  readonly drawer: HTMLElement | null;
  readonly summaryEl: HTMLElement | null;
  readonly modeEl: HTMLElement | null;
  readonly listEl: HTMLElement | null;
  readonly onVisibilityChange: (tainted: boolean) => void;
  readonly onClearTaint: (() => Promise<{ cleared: boolean; error?: string }>) | (() => void);
}

export interface TaintProvenanceDrawerController {
  setBooleanTainted(tainted: boolean): void;
  setLineage(snapshot: TaintLineageSnapshot): void;
  getLineage(): TaintLineageSnapshot | null;
  isTainted(): boolean;
  setExpanded(open: boolean): void;
  isExpanded(): boolean;
  refreshFromBridge(): Promise<void>;
}

const KIND_LABELS: Record<TaintLineageEntry["kind"], string> = {
  web: "Web",
  webmcp: "WebMCP",
  mcp: "MCP",
  file: "File",
  visual: "Screen",
  audio: "Audio",
  clipboard: "Clipboard",
  browser: "Browser",
  plugin: "Plugin",
  other: "External",
};

function formatTurnAge(turnsAgo: number): string {
  if (turnsAgo <= 0) return "this turn";
  if (turnsAgo === 1) return "1 turn ago";
  return `${turnsAgo} turns ago`;
}

export function formatProvenanceChipLabel(
  tainted: boolean,
  lineage: TaintLineageSnapshot | null,
): string {
  if (!tainted) return "Using screen info";
  if (!lineage || lineage.entries.length === 0) {
    return "Using screen info";
  }
  const latest = lineage.entries[0];
  if (!latest) return "Using screen info";
  if (latest.kind === "visual") {
    return `Using screen info (${latest.sourceLabel})`;
  }
  if (lineage.chipLabel && lineage.chipLabel.trim()) {
    return lineage.chipLabel;
  }
  return `Extra confirmation · ${latest.sourceLabel} (${formatTurnAge(latest.turnsAgo)})`;
}

/** Invokes `bridge.clearContextTaint`, returning `{ cleared: false }` if unavailable or rejected. */
export async function clearContextTaintSafely(
  bridge: Pick<AichanBridge, "clearContextTaint">,
  onCleared?: () => void,
): Promise<{ cleared: boolean; error?: string }> {
  const clear = bridge.clearContextTaint;
  if (!clear) return { cleared: false, error: "Couldn't start a fresh topic right now." };
  try {
    const res = await clear();
    if (res?.cleared) {
      onCleared?.();
      return { cleared: true };
    }
    return { cleared: false, error: "Couldn't start a fresh topic; extra confirmation remains active." };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { cleared: false, error: `Couldn't start a fresh topic: ${msg}` };
  }
}

export function createTaintProvenanceDrawer(
  deps: TaintProvenanceDrawerDeps,
): TaintProvenanceDrawerController {
  let tainted = false;
  let expanded = false;
  let clearing = false;
  let clearError: string | null = null;
  let latestLineage: TaintLineageSnapshot | null = null;

  function renderDrawerBody(): void {
    if (!deps.drawer) return;
    deps.drawer.hidden = !tainted || !expanded;
    deps.toggleBtn?.setAttribute("aria-expanded", String(tainted && expanded));

    if (!tainted) {
      if (deps.listEl) deps.listEl.replaceChildren();
      return;
    }

    if (deps.summaryEl) {
      deps.summaryEl.textContent =
        clearError ??
        (latestLineage?.summary ||
          "Extra confirmation is active because this chat read untrusted screen or external content.");
    }
    if (deps.modeEl) {
      deps.modeEl.textContent =
        "Session-wide IFC taint stays active across single-target grants. Only starting a fresh topic clears it.";
    }
    if (deps.listEl) {
      const entries = latestLineage?.entries ?? [];
      if (entries.length === 0) {
        const empty = document.createElement("li");
        empty.className = "taint-provenance-item taint-provenance-empty";
        empty.textContent =
          "Untrusted screen or outside content was recorded in this conversation.";
        deps.listEl.replaceChildren(empty);
      } else {
        deps.listEl.replaceChildren(
          ...entries.map((entry) => {
            const li = document.createElement("li");
            li.className = "taint-provenance-item";

            const badge = document.createElement("span");
            badge.className = "taint-provenance-kind";
            badge.dataset["kind"] = entry.kind;
            badge.textContent = KIND_LABELS[entry.kind] ?? "External";

            const source = document.createElement("strong");
            source.className = "taint-provenance-source";
            source.textContent = entry.sourceLabel;

            const meta = document.createElement("span");
            meta.className = "taint-provenance-meta";
            meta.textContent = `${entry.tool} · ${formatTurnAge(entry.turnsAgo)}`;

            li.append(badge, source, meta);
            return li;
          }),
        );
      }
    }
  }

  function syncPill(): void {
    document.body.dataset["contextTainted"] = String(tainted);
    if (deps.pill) {
      deps.pill.hidden = !tainted;
    }
    if (deps.labelEl) {
      deps.labelEl.textContent = formatProvenanceChipLabel(tainted, latestLineage);
    }
    if (!tainted) {
      expanded = false;
    }
    renderDrawerBody();
    deps.onVisibilityChange(tainted);
  }

  function setBooleanTainted(next: boolean): void {
    tainted = next;
    clearError = null;
    if (!next) {
      latestLineage = null;
      expanded = false;
    }
    syncPill();
  }

  function setLineage(snapshot: TaintLineageSnapshot): void {
    latestLineage = snapshot;
    tainted = snapshot.tainted === true;
    clearError = null;
    syncPill();
  }

  async function refreshFromBridge(): Promise<void> {
    const fetcher = deps.bridge.approvalPreview?.getTaintLineage;
    if (!fetcher) return;
    try {
      const snap = await fetcher();
      if (snap && typeof snap === "object") {
        setLineage(snap);
      }
    } catch {
      // Retain existing lineage state if IPC call is unavailable.
    }
  }

  function setExpanded(open: boolean): void {
    expanded = tainted && open;
    renderDrawerBody();
    if (expanded) {
      void refreshFromBridge();
    }
  }

  deps.toggleBtn?.addEventListener("click", () => {
    setExpanded(!expanded);
  });

  deps.startFreshBtn?.addEventListener("click", () => {
    if (clearing) return;
    const maybePromise = deps.onClearTaint();
    setBooleanTainted(false);
    if (maybePromise && typeof (maybePromise as PromiseLike<unknown>).then === "function") {
      clearing = true;
      if (deps.startFreshBtn) deps.startFreshBtn.disabled = true;
      void Promise.resolve(maybePromise)
        .then((res) => {
          if (res && typeof res === "object" && res.cleared !== true) {
            const detail =
              typeof res.error === "string" && res.error.trim().length > 0 ? res.error.trim() : null;
            clearError =
              detail ?? "Could not start a fresh topic; extra confirmation remains active.";
            tainted = true;
            expanded = true;
            syncPill();
          }
        })
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          clearError = `Could not start a fresh topic: ${msg}`;
          tainted = true;
          expanded = true;
          syncPill();
        })
        .finally(() => {
          clearing = false;
          if (deps.startFreshBtn) deps.startFreshBtn.disabled = false;
        });
    }
  });

  return {
    setBooleanTainted,
    setLineage,
    getLineage: () => latestLineage,
    isTainted: () => tainted,
    setExpanded,
    isExpanded: () => expanded,
    refreshFromBridge,
  };
}
