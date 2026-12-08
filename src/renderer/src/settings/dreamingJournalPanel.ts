import type {
  DreamingJournalEntryView,
  SettingsBridge,
  SettingsView,
} from "../../../shared/settings.ts";

/**
 * Control Center → Memory "Dreaming Journal" panel (`SA-4`).
 *
 * Displays every local Dreaming 2.0 promotion, structured triple backfill, ACT-R decay
 * archive, merge/supersession, and open-loop closure with 1-click Forget (tombstones so
 * it never re-promotes) and 1-click Restore (reverses archival cleanly).
 *
 * Strictly uses `document.createElement` + `textContent` (zero raw HTML sinks).
 */

export const DREAMING_JOURNAL_ROOT_ID = "dreaming-journal-root";

export type DreamingJournalFilterKind =
  | "all"
  | "triple_backfill"
  | "archive_decay"
  | "merge"
  | "supersede"
  | "loop_closed";

export interface DreamingJournalPanelOptions {
  /** Automatically fetch journal entries on mount (default `false` for zero-fetch boot). */
  autoLoad?: boolean;
  onViewUpdated?: (view: SettingsView) => void;
  initialEntries?: readonly DreamingJournalEntryView[];
}

export interface DreamingJournalPanelHandle {
  syncView(view: SettingsView): void;
  refresh(): Promise<void>;
  setEntries(entries: readonly DreamingJournalEntryView[]): void;
  unmount(): void;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function errorText(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) {
    return (
      err.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "").trim() ||
      fallback
    );
  }
  if (typeof err === "string" && err.trim()) return err.trim();
  return fallback;
}

function kindLabel(kind: DreamingJournalEntryView["kind"]): string {
  switch (kind) {
    case "triple_backfill":
      return "Triple";
    case "promotion":
      return "Promoted";
    case "archive_decay":
      return "ACT-R Archive";
    case "merge":
      return "Merged";
    case "supersede":
      return "Superseded";
    case "loop_closed":
      return "Loop Closed";
  }
}

function formatStamp(iso: string): string {
  const t = iso.indexOf("T");
  if (t > 0) return `${iso.slice(0, t)} ${iso.slice(t + 1, t + 6)}`;
  return iso;
}

export function mountDreamingJournalPanel(
  root: HTMLElement,
  bridge: SettingsBridge,
  options: DreamingJournalPanelOptions = {},
): DreamingJournalPanelHandle {
  let entries: DreamingJournalEntryView[] = [...(options.initialEntries ?? [])];
  let filterKind: DreamingJournalFilterKind = "all";
  let encryptionLocked = false;
  let hasLoadedOnce = false;
  let unmounted = false;

  const container = el("div", "p3-panel");
  container.dataset["panel"] = "dreaming-journal";

  const head = el("div", "mcp-head");
  const titleWrap = el("div");
  titleWrap.append(
    el("h4", undefined, "Dreaming Journal"),
    el(
      "p",
      "why",
      "Every local Dreaming 2.0 triple backfill, ACT-R decay archive, and open-loop closure — 1-click Forget (tombstones against re-promotion) or 1-click Restore.",
    ),
  );

  const controls = el("div", "machine-actions");
  const filterSelect = el("select");
  filterSelect.id = "dreaming-journal-filter";
  filterSelect.setAttribute("aria-label", "Filter Dreaming Journal entries");
  for (const [val, label] of [
    ["all", "All entries"],
    ["triple_backfill", "Triples"],
    ["archive_decay", "ACT-R archived"],
    ["merge", "Merged"],
    ["supersede", "Superseded"],
    ["loop_closed", "Loops closed"],
  ] as const) {
    const opt = document.createElement("option");
    opt.value = val;
    opt.textContent = label;
    filterSelect.append(opt);
  }

  const refreshBtn = el("button", "quiet", "Refresh");
  refreshBtn.type = "button";
  refreshBtn.id = "dreaming-journal-refresh";
  controls.append(filterSelect, refreshBtn);
  head.append(titleWrap, controls);

  const statusLine = el("p", "why");
  statusLine.id = "dreaming-journal-status";
  statusLine.setAttribute("role", "status");
  statusLine.setAttribute("aria-live", "polite");

  const list = el("ul", "machines");
  list.id = "dreaming-journal-list";

  container.append(head, statusLine, list);
  root.replaceChildren(container);

  const render = (): void => {
    if (unmounted) return;
    refreshBtn.disabled = encryptionLocked;
    if (encryptionLocked) {
      statusLine.textContent = "Vault is locked. Unlock encrypted storage to inspect Dreaming Journal.";
      list.replaceChildren();
      return;
    }

    const visible =
      filterKind === "all" ? entries : entries.filter((item) => item.kind === filterKind);

    if (visible.length === 0) {
      const empty = el("li");
      empty.append(
        el(
          "span",
          "why",
          entries.length === 0
            ? "No Dreaming 2.0 journal entries yet."
            : "No Dreaming Journal entries match this filter.",
        ),
      );
      list.replaceChildren(empty);
      return;
    }

    list.replaceChildren(
      ...visible.map((entry) => {
        const li = el("li");
        li.dataset["journalId"] = entry.id;
        li.dataset["journalKind"] = entry.kind;
        li.dataset["journalStatus"] = entry.status;

        const rowHead = el("div", "mcp-head");
        const badges = el("div", "backup-actions");

        const kindBadge = el("span", "mcp-badge mcp-badge-off", kindLabel(entry.kind));
        badges.append(kindBadge);

        if (entry.status !== "active") {
          const stBadge = el(
            "span",
            entry.status === "restored" ? "mcp-badge mcp-badge-ok" : "mcp-badge mcp-badge-off",
            entry.status === "restored" ? "Restored" : "Forgotten",
          );
          badges.append(stBadge);
        }

        const metaParts = [formatStamp(entry.at), `[${entry.id}]`];
        if (entry.confidence !== null) {
          metaParts.push(`${Math.round(entry.confidence * 100)}% conf`);
        }
        if (entry.activation !== null) {
          metaParts.push(`ACT-R ${entry.activation.toFixed(2)}`);
        }
        if (entry.episodeId !== null) {
          metaParts.push(`ep#${entry.episodeId}`);
        }
        badges.append(el("span", "why", metaParts.join(" · ")));

        const actions = el("div", "machine-actions");

        if (entry.forgettable && entry.status === "active" && bridge.forgetDreamingJournalEntry) {
          const forgetBtn = el("button", "danger", "Forget");
          forgetBtn.type = "button";
          forgetBtn.dataset["action"] = "forget";
          forgetBtn.setAttribute("aria-label", `Forget Dreaming Journal entry ${entry.id}`);
          forgetBtn.addEventListener("click", () => {
            forgetBtn.disabled = true;
            void bridge
              .forgetDreamingJournalEntry?.(entry.id)
              .then((res) => {
                if (!res || unmounted) return;
                if (res.ok) {
                  entries = entries.map((e) => (e.id === entry.id ? res.entry : e));
                  statusLine.textContent = "Forgotten and tombstoned against future re-promotion.";
                  options.onViewUpdated?.(res.view);
                  render();
                } else {
                  statusLine.textContent = res.error;
                  forgetBtn.disabled = false;
                }
              })
              .catch((err: unknown) => {
                if (unmounted) return;
                statusLine.textContent = errorText(err, "Could not forget entry.");
                forgetBtn.disabled = false;
              });
          });
          actions.append(forgetBtn);
        }

        if (entry.restorable && entry.status === "active" && bridge.restoreDreamingJournalEntry) {
          const restoreBtn = el("button", "quiet", "Restore");
          restoreBtn.type = "button";
          restoreBtn.dataset["action"] = "restore";
          restoreBtn.setAttribute("aria-label", `Restore Dreaming Journal entry ${entry.id}`);
          restoreBtn.addEventListener("click", () => {
            restoreBtn.disabled = true;
            void bridge
              .restoreDreamingJournalEntry?.(entry.id)
              .then((res) => {
                if (!res || unmounted) return;
                if (res.ok) {
                  entries = entries.map((e) => (e.id === entry.id ? res.entry : e));
                  statusLine.textContent = "Restored cleanly.";
                  options.onViewUpdated?.(res.view);
                  render();
                } else {
                  statusLine.textContent = res.error;
                  restoreBtn.disabled = false;
                }
              })
              .catch((err: unknown) => {
                if (unmounted) return;
                statusLine.textContent = errorText(err, "Could not restore entry.");
                restoreBtn.disabled = false;
              });
          });
          actions.append(restoreBtn);
        }

        rowHead.append(badges, actions);
        li.append(rowHead);

        const bodyText =
          entry.status === "forgotten"
            ? entry.summary
            : entry.liveMemoryText && entry.kind === "archive_decay"
              ? `${entry.summary} — "${entry.liveMemoryText}"`
              : entry.summary;
        li.append(el("div", undefined, bodyText));

        if (entry.subject && entry.field && entry.value && entry.status !== "forgotten") {
          li.append(
            el(
              "p",
              "why",
              `Triple: (${entry.subject}, ${entry.field}, ${entry.value})${entry.sourceTurnAt ? ` · turn ${formatStamp(entry.sourceTurnAt)}` : ""}`,
            ),
          );
        }

        return li;
      }),
    );
  };

  const refresh = async (): Promise<void> => {
    if (unmounted || encryptionLocked || !bridge.listDreamingJournal) return;
    refreshBtn.disabled = true;
    try {
      const next = await bridge.listDreamingJournal({ limit: 100 });
      if (unmounted) return;
      entries = Array.isArray(next) ? next : [];
      hasLoadedOnce = true;
      statusLine.textContent =
        entries.length === 0
          ? "No Dreaming 2.0 entries recorded yet."
          : `${entries.length} Dreaming Journal ${entries.length === 1 ? "entry" : "entries"}`;
      render();
    } catch (err) {
      if (unmounted) return;
      statusLine.textContent = errorText(err, "Could not load Dreaming Journal.");
    } finally {
      if (!unmounted) refreshBtn.disabled = encryptionLocked;
    }
  };

  filterSelect.addEventListener("change", () => {
    filterKind = filterSelect.value as DreamingJournalFilterKind;
    render();
  });

  refreshBtn.addEventListener("click", () => {
    void refresh();
  });

  render();
  if (options.autoLoad === true) {
    void refresh();
  }

  return {
    syncView(view: SettingsView): void {
      encryptionLocked = view.encryption?.locked === true;
      render();
      if (!encryptionLocked && !hasLoadedOnce && bridge.listDreamingJournal) {
        void refresh();
      }
    },
    refresh,
    setEntries(next: readonly DreamingJournalEntryView[]): void {
      entries = [...next];
      render();
    },
    unmount(): void {
      unmounted = true;
      root.replaceChildren();
    },
  };
}

export function mountDreamingJournalPanelById(
  bridge: SettingsBridge,
  options: DreamingJournalPanelOptions = {},
  rootId = DREAMING_JOURNAL_ROOT_ID,
): DreamingJournalPanelHandle | null {
  if (typeof document === "undefined") return null;
  const root = document.getElementById(rootId);
  if (!root) return null;
  return mountDreamingJournalPanel(root, bridge, options);
}
