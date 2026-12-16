import type { ScrapbookEntry, ScrapbookEntryKind } from "../../../core/dailyRituals.ts";
import type { EpisodeKind } from "../../../core/episodic.ts";
import type {
  DailyRitualsStatusView,
  SettingsBridge,
  SettingsView,
  StoryView,
} from "../../../shared/settings.ts";
import { isPlaceholderBranch } from "../../../shared/branchPlaceholder.ts";
import { itemWords, placeOf } from "../storyCard.ts";

/**
 * Phase 3 Memory Control Center panel (`#scrapbook-timeline-root`):
 * - Shared Scrapbook milestones (`daysTogether` / `deck_log` / `ritual` / `anniversary`)
 * - Passive episode timeline viewer (strictly local-only, encrypted at rest)
 * - Live search & kind filter + 1-click "Forget today" (and "Forget last hour") trigger
 *
 * Strictly uses `document.createElement` + `textContent` (zero raw HTML string sinks).
 */

export const SCRAPBOOK_TIMELINE_ROOT_ID = "scrapbook-timeline-root";

const MILESTONE_DAYS = [7, 14, 30, 60, 100, 180, 365, 500, 730, 1000] as const;

export interface PassiveEpisodeTimelineItem {
  id: number | string;
  at: string;
  kind: EpisodeKind | string;
  activeApp: string;
  contextBucket: string;
  summary: string;
}

export type TimelineFilterKind = "all" | "milestone" | "deck_log" | "ritual" | "passive";

/** Optional preload/IPC extension hooks `p3-integrator` may expose on `window.aichanSettings`. */
export interface ScrapbookTimelineBridgeExtensions {
  listPassiveEpisodes?: (options?: { limit?: number }) => Promise<PassiveEpisodeTimelineItem[]>;
}

export interface ScrapbookTimelinePanelOptions {
  /** Automatically fetch scrapbook + passive episodes on mount (default `false` for zero-fetch boot). */
  autoLoad?: boolean;
  /** Optional hook to read passive OS context episodes (falls back to `bridge.listPassiveEpisodes`). */
  listPassiveEpisodes?: (options?: { limit?: number }) => Promise<PassiveEpisodeTimelineItem[]>;
  /** Initial passive episodes (useful for hydration or tests). */
  initialPassiveEpisodes?: readonly PassiveEpisodeTimelineItem[];
}

export interface ScrapbookTimelinePanelHandle {
  syncView(view: SettingsView): void;
  refresh(): Promise<void>;
  unmount(): void;
}

interface UnifiedTimelineEntry {
  source: "scrapbook" | "passive";
  id: string;
  sortKey: string;
  dateLabel: string;
  kind: ScrapbookEntryKind | string;
  title: string;
  summary: string;
  meta: string;
  deletableScrapbookId?: string;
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

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  if (typeof err === "string" && err.trim()) return err.trim();
  return fallback;
}

function nextMilestoneDay(daysTogether: number): number | null {
  for (const day of MILESTONE_DAYS) {
    if (day > daysTogether) return day;
  }
  return null;
}

function formatEpisodeDate(iso: string): string {
  const idx = iso.indexOf("T");
  if (idx > 0) {
    const day = iso.slice(0, idx);
    const time = iso.slice(idx + 1, idx + 6);
    return time ? `${day} ${time}` : day;
  }
  return iso;
}

/** A time in his own time zone; what main sent, as it came, if it is not a time. */
function localTime(at: string): string {
  const ms = Date.parse(at);
  if (Number.isNaN(ms)) return at;
  return new Date(ms).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function mountScrapbookTimelinePanel(
  root: HTMLElement,
  bridge: SettingsBridge,
  options: ScrapbookTimelinePanelOptions = {},
): ScrapbookTimelinePanelHandle {
  const ext = bridge as SettingsBridge & ScrapbookTimelineBridgeExtensions;
  const listEpisodesFn = options.listPassiveEpisodes ?? ext.listPassiveEpisodes;

  let encryptionLocked = false;
  let daysTogether = 1;
  let openLoopsCount = 0;
  let scrapbookEntries: ScrapbookEntry[] = [];
  let passiveEpisodes: PassiveEpisodeTimelineItem[] = [
    ...(options.initialPassiveEpisodes ?? []),
  ];
  let searchQuery = "";
  let filterKind: TimelineFilterKind = "all";
  let hasLoadedOnce = false;
  let stories: StoryView[] = [];
  let storiesReadable = true;
  /** What he has typed in the open editor; kept across redraws until Save succeeds or Cancel. */
  let editDraft: { id: string; goal: string; fix: string } | null = null;

  const container = el("div", "p3-panel");
  container.dataset["panel"] = "scrapbook-timeline";

  const card = el("div", "p3-card");
  const head = el("div", "p3-card-head");
  head.append(el("h3", "p3-title", "Shared Scrapbook & Passive Episode Timeline"));
  const badgeRow = el("div", "p3-badge-row");
  const dayBadge = el("span", "p3-badge p3-badge-info", "Day 1 aboard");
  const privacyBadge = el("span", "p3-badge p3-badge-ok", "Local-only · Sealed");
  badgeRow.append(dayBadge, privacyBadge);
  head.append(badgeRow);

  const lead = el(
    "p",
    "p3-note",
    "Browse Shared Scrapbook milestones (daysTogether & deck_log) alongside local-only passive episodes. Filter by keyword or kind, delete individual milestones, or wipe today's episodes in one click.",
  );

  const lockBanner = el(
    "p",
    "p3-banner p3-banner-danger",
    "Data vault is locked — timeline writes and Forget actions are disabled fail-closed until unlocked.",
  );
  lockBanner.hidden = true;

  const summaryBar = el("div", "p3-metrics-grid");
  const daysMetric = el("div", "p3-metric");
  daysMetric.append(el("span", "p3-metric-label", "Days Together"));
  const daysMetricVal = el("span", "p3-metric-value", "Day 1");
  const daysMetricDetail = el("span", "p3-metric-detail", "Next milestone: Day 7");
  daysMetric.append(daysMetricVal, daysMetricDetail);

  const scrapbookMetric = el("div", "p3-metric");
  scrapbookMetric.append(el("span", "p3-metric-label", "Scrapbook Milestones"));
  const scrapbookMetricVal = el("span", "p3-metric-value", "0");
  const scrapbookMetricDetail = el("span", "p3-metric-detail", "deck_log & round-number days");
  scrapbookMetric.append(scrapbookMetricVal, scrapbookMetricDetail);

  const episodeMetric = el("div", "p3-metric");
  episodeMetric.append(el("span", "p3-metric-label", "Passive Episodes"));
  const episodeMetricVal = el("span", "p3-metric-value", "0");
  const episodeMetricDetail = el("span", "p3-metric-detail", "Unsynced local SQLite");
  episodeMetric.append(episodeMetricVal, episodeMetricDetail);

  summaryBar.append(daysMetric, scrapbookMetric, episodeMetric);

  const filterBar = el("div", "p3-filter-bar");
  const searchInput = el("input", "p3-input");
  searchInput.type = "search";
  searchInput.id = "cc-p3-scrapbook-search";
  searchInput.placeholder = "Search milestones, deck_log, apps, or episode summaries…";
  searchInput.setAttribute("aria-label", "Search scrapbook and passive episodes");

  const kindSelect = el("select", "p3-select");
  kindSelect.id = "cc-p3-scrapbook-filter";
  kindSelect.setAttribute("aria-label", "Filter timeline kind");
  const filterChoices: readonly [TimelineFilterKind, string][] = [
    ["all", "All timeline entries"],
    ["milestone", "Milestones & anniversaries"],
    ["deck_log", "Deck log entries"],
    ["ritual", "Daily rituals"],
    ["passive", "Passive episodes"],
  ];
  for (const [value, label] of filterChoices) {
    const opt = el("option", undefined, label);
    opt.value = value;
    kindSelect.append(opt);
  }

  const refreshBtn = el("button", "quiet", "Load Timeline");
  refreshBtn.type = "button";
  refreshBtn.id = "cc-p3-scrapbook-refresh";
  filterBar.append(searchInput, kindSelect, refreshBtn);

  const actionRow = el("div", "p3-actions");
  const forgetTodayBtn = el("button", "danger", "Forget today");
  forgetTodayBtn.type = "button";
  forgetTodayBtn.id = "cc-p3-scrapbook-forget-today";
  const forgetHourBtn = el("button", "quiet", "Forget last hour");
  forgetHourBtn.type = "button";
  forgetHourBtn.id = "cc-p3-scrapbook-forget-hour";
  actionRow.append(forgetTodayBtn, forgetHourBtn);

  const statusLine = el("p", "p3-status");
  statusLine.setAttribute("role", "status");
  statusLine.setAttribute("aria-live", "polite");

  const storiesSection = el("div", "p3-stories");
  storiesSection.dataset["section"] = "stories";
  const storiesStatus = el("p", "p3-status");
  storiesStatus.setAttribute("role", "status");
  storiesStatus.setAttribute("aria-live", "polite");
  const storiesList = el("ul", "p3-list");
  storiesSection.append(el("h4", "p3-title", "Stories"), storiesStatus, storiesList);

  const list = el("ul", "p3-list");

  card.append(
    head,
    lead,
    lockBanner,
    summaryBar,
    filterBar,
    actionRow,
    statusLine,
    storiesSection,
    list,
  );
  container.append(card);
  root.replaceChildren(container);

  const buildEntries = (): UnifiedTimelineEntry[] => {
    const unified: UnifiedTimelineEntry[] = [];

    for (const entry of scrapbookEntries) {
      unified.push({
        source: "scrapbook",
        id: `scrapbook:${entry.id}`,
        sortKey: entry.at || entry.date,
        dateLabel: entry.date,
        kind: entry.kind,
        title: entry.title,
        summary: entry.summary,
        meta: `Day ${entry.dayNumber} · ${entry.kind} · local-only`,
        deletableScrapbookId: entry.id,
      });
    }

    for (const ep of passiveEpisodes) {
      unified.push({
        source: "passive",
        id: `episode:${String(ep.id)}`,
        sortKey: ep.at,
        dateLabel: formatEpisodeDate(ep.at),
        kind: ep.kind,
        title: ep.activeApp ? `${ep.activeApp} (${ep.kind})` : String(ep.kind),
        summary: ep.summary,
        meta: `${ep.contextBucket} · local-only`,
      });
    }

    unified.sort((a, b) => (b.sortKey > a.sortKey ? 1 : b.sortKey < a.sortKey ? -1 : 0));
    return unified;
  };

  const matchesFilter = (item: UnifiedTimelineEntry): boolean => {
    if (filterKind === "milestone") {
      if (item.source !== "scrapbook" || (item.kind !== "milestone" && item.kind !== "anniversary")) {
        return false;
      }
    } else if (filterKind === "deck_log") {
      if (item.source !== "scrapbook" || item.kind !== "deck_log") return false;
    } else if (filterKind === "ritual") {
      if (item.source !== "scrapbook" || item.kind !== "ritual") return false;
    } else if (filterKind === "passive") {
      if (item.source !== "passive") return false;
    }

    const q = searchQuery.trim().toLowerCase();
    if (!q) return true;
    return (
      item.title.toLowerCase().includes(q) ||
      item.summary.toLowerCase().includes(q) ||
      item.meta.toLowerCase().includes(q) ||
      item.dateLabel.toLowerCase().includes(q)
    );
  };

  const storiesNote = (text: string, tone: "ok" | "error"): void => {
    storiesStatus.className = `p3-status p3-status-${tone}`;
    storiesStatus.textContent = text;
  };

  const loadStories = async (): Promise<void> => {
    try {
      const res = await bridge.listStories();
      stories = [...res.stories];
      storiesReadable = res.readable;
    } catch {
      stories = [];
      storiesReadable = false;
    }
    renderStories();
  };

  /**
   * Runs one story call. `accepted` reads the store's answer; a refused or rejected call shows
   * `failed` in the error tone and leaves the editor, with his words, as it was.
   */
  const storyCall = (
    call: () => Promise<{ ok?: boolean; deleted?: boolean }>,
    accepted: (res: { ok?: boolean; deleted?: boolean }) => boolean,
    done: (res: { ok?: boolean; deleted?: boolean }) => string,
    failed: string,
    endsEdit = false,
  ): void => {
    void call()
      .then(async (res) => {
        if (!accepted(res)) throw new Error("refused");
        if (endsEdit) editDraft = null;
        await loadStories();
        storiesNote(done(res), "ok");
      })
      .catch(() => {
        storiesNote(failed, "error");
        renderStories();
      });
  };

  const storyButton = (label: string, onClick: () => void): HTMLButtonElement => {
    const btn = el("button", "quiet", label);
    btn.type = "button";
    btn.disabled = encryptionLocked;
    btn.addEventListener("click", () => {
      if (encryptionLocked) return;
      onClick();
    });
    return btn;
  };

  const deleteStoryButton = (id: string): HTMLButtonElement =>
    storyButton("Delete", () => {
      storyCall(
        () => bridge.deleteStory(id),
        () => true,
        (res) => (res.deleted ? "Deleted story." : "That story was already removed."),
        "Could not delete the story.",
      );
    });

  const storyEditor = (row: Extract<StoryView, { kind: "story" }>): HTMLElement => {
    const form = el("div", "p3-actions");
    const goalInput = el("input", "p3-input");
    goalInput.type = "text";
    goalInput.maxLength = 200;
    goalInput.value = editDraft?.id === row.id ? editDraft.goal : row.goal;
    goalInput.setAttribute("aria-label", "Goal");
    goalInput.disabled = encryptionLocked;
    const fixInput = el("input", "p3-input");
    fixInput.type = "text";
    fixInput.maxLength = 200;
    fixInput.value = editDraft?.id === row.id ? editDraft.fix : (row.fix ?? "");
    fixInput.setAttribute("aria-label", "What fixed it");
    fixInput.disabled = encryptionLocked;
    const save = storyButton("Save", () => {
      storyCall(
        () => bridge.editStory(row.id, { goal: goalInput.value, fix: fixInput.value }),
        (res) => res.ok === true,
        () => "Saved the story.",
        "Could not save the story.",
        true,
      );
    });
    goalInput.addEventListener("input", () => {
      if (editDraft?.id === row.id) editDraft.goal = goalInput.value;
    });
    fixInput.addEventListener("input", () => {
      if (editDraft?.id === row.id) editDraft.fix = fixInput.value;
    });
    const cancel = storyButton("Cancel", () => {
      editDraft = null;
      renderStories();
    });
    form.append(goalInput, fixInput, save, cancel);
    return form;
  };

  const storyRow = (row: StoryView): HTMLElement => {
    const li = el("li", "p3-list-item story-row");
    if (row.kind === "unreadable") {
      li.append(el("div", undefined, "This story couldn't be read."), deleteStoryButton(row.id));
      return li;
    }
    const body = el("div", "p3-item-body");
    body.append(el("div", "p3-item-title", row.goal));
    // Which errors the story is about, so two stories of one build can be told apart (R69).
    const items = el("ul", "p3-list story-items");
    for (const item of row.hard.items) {
      const li = el("li", "story-item");
      li.append(el("span", "story-item-text", itemWords(item)));
      const place = placeOf(item);
      if (place !== null) li.append(" ", el("code", "story-item-location", place));
      items.append(li);
    }
    body.append(items);
    body.append(el("div", undefined, row.fix ?? "What fixed it wasn't recorded"));
    const steps = el("ul", "p3-list");
    // A branch the watch did not know ("-", "unknown") is no name to show (R68).
    const named = (branch: string, before: string): string =>
      isPlaceholderBranch(branch) ? "" : `${before}${branch}`;
    for (const step of row.steps) {
      steps.append(
        el("li", "p3-item-meta", `${localTime(step.at)} ${step.outcome}${named(step.branch, " ")}`),
      );
    }
    body.append(steps);
    body.append(
      el(
        "div",
        "p3-item-meta",
        `Saved ${localTime(row.savedAt)}${named(row.evidence.branch, " · ")}`,
      ),
    );
    body.append(el("div", "p3-item-meta", row.when));
    li.append(body);

    if (editDraft?.id === row.id) {
      li.append(storyEditor(row));
      return li;
    }
    const label = el("label", "p3-item-meta");
    const box = el("input");
    box.type = "checkbox";
    box.checked = !row.callbacksOff;
    box.disabled = encryptionLocked;
    box.addEventListener("change", () => {
      if (encryptionLocked) return;
      storyCall(
        () => bridge.setStoryCallbacks(row.id, box.checked),
        (res) => res.ok === true,
        () => "",
        "Could not change that story.",
      );
    });
    label.append(box, document.createTextNode(" Bring this up when it happens again"));
    li.append(
      storyButton("Edit", () => {
        editDraft = { id: row.id, goal: row.goal, fix: row.fix ?? "" };
        renderStories();
      }),
      label,
      deleteStoryButton(row.id),
    );
    return li;
  };

  const renderStories = (): void => {
    // Redraws rebuild the rows; the input he was typing in gets its focus back.
    const active = document.activeElement;
    const focusedLabel = storiesList.contains(active) ? active?.getAttribute("aria-label") : null;
    if (storiesReadable && editDraft && !stories.some((r) => r.id === editDraft?.id))
      editDraft = null;
    storiesList.replaceChildren();
    if (!storiesReadable) {
      storiesList.append(el("li", "p3-note", "Your stories couldn't be opened."));
      return;
    }
    if (stories.length === 0) {
      storiesList.append(el("li", "p3-note", "No stories yet."));
      return;
    }
    for (const row of stories) storiesList.append(storyRow(row));
    if (focusedLabel) {
      storiesList.querySelector<HTMLElement>(`input[aria-label="${focusedLabel}"]`)?.focus();
    }
  };

  const render = (): void => {
    lockBanner.hidden = !encryptionLocked;
    forgetTodayBtn.disabled = encryptionLocked || !bridge.forgetEpisodicToday;
    forgetHourBtn.disabled = encryptionLocked || !bridge.forgetEpisodicLastHour;
    refreshBtn.textContent = hasLoadedOnce ? "Refresh Timeline" : "Load Timeline";

    const nextMile = nextMilestoneDay(daysTogether);
    dayBadge.textContent = `Day ${daysTogether} aboard`;
    daysMetricVal.textContent = `Day ${daysTogether}`;
    daysMetricDetail.textContent =
      nextMile !== null
        ? `Next milestone: Day ${nextMile} · ${openLoopsCount} open loop(s)`
        : `${openLoopsCount} active open loop(s)`;

    scrapbookMetricVal.textContent = String(scrapbookEntries.length);
    episodeMetricVal.textContent = String(passiveEpisodes.length);

    renderStories();

    const allItems = buildEntries();
    const filtered = allItems.filter(matchesFilter);

    list.replaceChildren();
    if (filtered.length === 0) {
      const emptyMsg =
        !hasLoadedOnce && allItems.length === 0
          ? 'Click "Load Timeline" to inspect Shared Scrapbook milestones and passive episodes.'
          : searchQuery.trim() || filterKind !== "all"
            ? "No timeline entries match the current search or filter."
            : "No scrapbook milestones or passive episodes recorded yet.";
      list.append(el("li", "p3-note", emptyMsg));
      return;
    }

    for (const item of filtered.slice(0, 40)) {
      const li = el("li", "p3-list-item");
      const body = el("div", "p3-item-body");

      const titleRow = el("div", "p3-badge-row");
      const badgeClass =
        item.source === "scrapbook" ? "p3-badge p3-badge-info" : "p3-badge";
      titleRow.append(
        el("span", badgeClass, item.source === "scrapbook" ? String(item.kind) : "passive"),
        el("span", "p3-item-title", `[${item.dateLabel}] ${item.title}`),
      );
      body.append(titleRow);
      body.append(el("div", undefined, item.summary));
      body.append(el("div", "p3-item-meta", item.meta));
      li.append(body);

      if (item.deletableScrapbookId && bridge.deleteScrapbookEntry) {
        const entryId = item.deletableScrapbookId;
        const delBtn = el("button", "quiet", "Delete");
        delBtn.type = "button";
        delBtn.disabled = encryptionLocked;
        delBtn.addEventListener("click", () => {
          if (encryptionLocked || !bridge.deleteScrapbookEntry) return;
          delBtn.disabled = true;
          void bridge
            .deleteScrapbookEntry(entryId)
            .then((res) => {
              applyRitualsView(res.view);
              statusLine.className = "p3-status p3-status-ok";
              statusLine.textContent = res.deleted
                ? "Deleted scrapbook milestone."
                : "Scrapbook milestone was already removed.";
              render();
            })
            .catch((err: unknown) => {
              statusLine.className = "p3-status p3-status-error";
              statusLine.textContent = errorMessage(err, "Could not delete scrapbook milestone.");
              delBtn.disabled = encryptionLocked;
            });
        });
        li.append(delBtn);
      }

      list.append(li);
    }
  };

  const applyRitualsView = (view: DailyRitualsStatusView): void => {
    daysTogether = view.daysTogether;
    openLoopsCount = view.openLoopsCount;
    scrapbookEntries = [...view.scrapbook];
  };

  const refresh = async (): Promise<void> => {
    refreshBtn.disabled = true;
    await loadStories();
    const errors: string[] = [];
    try {
      if (bridge.getDailyRituals) {
        try {
          const view = await bridge.getDailyRituals();
          applyRitualsView(view);
        } catch (err: unknown) {
          errors.push(errorMessage(err, "Scrapbook unavailable"));
        }
      }
      if (listEpisodesFn) {
        try {
          const eps = await listEpisodesFn({ limit: 50 });
          passiveEpisodes = Array.isArray(eps) ? [...eps] : [];
        } catch (err: unknown) {
          errors.push(errorMessage(err, "Passive episodes unavailable"));
        }
      }
      hasLoadedOnce = true;
      if (errors.length > 0) {
        statusLine.className = "p3-status p3-status-error";
        statusLine.textContent = errors.join(" · ");
      } else {
        statusLine.className = "p3-status p3-status-ok";
        statusLine.textContent = `Loaded ${scrapbookEntries.length} scrapbook entry(ies) and ${passiveEpisodes.length} passive episode(s).`;
      }
    } finally {
      refreshBtn.disabled = false;
      render();
    }
  };

  searchInput.addEventListener("input", () => {
    searchQuery = searchInput.value;
    render();
  });

  kindSelect.addEventListener("change", () => {
    filterKind = kindSelect.value as TimelineFilterKind;
    render();
  });

  refreshBtn.addEventListener("click", () => {
    void refresh();
  });

  forgetTodayBtn.addEventListener("click", () => {
    if (encryptionLocked) {
      statusLine.className = "p3-status p3-status-error";
      statusLine.textContent = "Cannot forget today's episodes while data vault is locked.";
      return;
    }
    if (!bridge.forgetEpisodicToday) {
      statusLine.className = "p3-status p3-status-warn";
      statusLine.textContent = "Forget today bridge is unavailable right now.";
      return;
    }
    forgetTodayBtn.disabled = true;
    void bridge
      .forgetEpisodicToday(true)
      .then((res) => {
        const sinceDate = res.sinceIso ? Date.parse(res.sinceIso) : Number.NaN;
        if (Number.isFinite(sinceDate)) {
          passiveEpisodes = passiveEpisodes.filter((ep) => {
            const ts = Date.parse(ep.at);
            return !Number.isFinite(ts) || ts < sinceDate;
          });
        }
        statusLine.className = "p3-status p3-status-ok";
        statusLine.textContent = `Forgot ${res.deleted} episode(s) since ${res.sinceIso}.`;
        render();
        void loadStories();
      })
      .catch((err: unknown) => {
        statusLine.className = "p3-status p3-status-error";
        statusLine.textContent = errorMessage(err, "Could not forget today's episodes.");
      })
      .finally(() => {
        forgetTodayBtn.disabled = encryptionLocked || !bridge.forgetEpisodicToday;
      });
  });

  forgetHourBtn.addEventListener("click", () => {
    if (encryptionLocked || !bridge.forgetEpisodicLastHour) return;
    forgetHourBtn.disabled = true;
    void bridge
      .forgetEpisodicLastHour(true)
      .then((res) => {
        const sinceDate = res.sinceIso ? Date.parse(res.sinceIso) : Number.NaN;
        if (Number.isFinite(sinceDate)) {
          passiveEpisodes = passiveEpisodes.filter((ep) => {
            const ts = Date.parse(ep.at);
            return !Number.isFinite(ts) || ts < sinceDate;
          });
        }
        statusLine.className = "p3-status p3-status-ok";
        statusLine.textContent = `Forgot ${res.deleted} episode(s) from the last hour.`;
        render();
        void loadStories();
      })
      .catch((err: unknown) => {
        statusLine.className = "p3-status p3-status-error";
        statusLine.textContent = errorMessage(err, "Could not forget the last hour.");
      })
      .finally(() => {
        forgetHourBtn.disabled = encryptionLocked || !bridge.forgetEpisodicLastHour;
      });
  });

  const syncView = (view: SettingsView): void => {
    encryptionLocked = view.encryption?.locked === true;
    daysTogether = view.daysTogether;
    render();
    // On focus and after a save: Clear Scrapbook (another panel) and "Don't bring this up again"
    // (her window) change the stories behind this section (R76). His edit survives the redraw.
    void loadStories();
  };

  render();
  void loadStories();
  if (options.autoLoad === true) {
    void refresh();
  }

  return {
    syncView,
    refresh,
    unmount: () => {
      root.replaceChildren();
    },
  };
}

export function mountScrapbookTimelinePanelById(
  bridge: SettingsBridge,
  options: ScrapbookTimelinePanelOptions = {},
): ScrapbookTimelinePanelHandle | null {
  const root = document.getElementById(SCRAPBOOK_TIMELINE_ROOT_ID);
  if (!root) return null;
  return mountScrapbookTimelinePanel(root, bridge, options);
}
