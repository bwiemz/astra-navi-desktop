/**
 * Unified 6-Tab Control Center navigation, cross-tab live search coordination,
 * Advanced Developer/X-Ray gating, and section-to-tab registry for Settings.
 *
 * Strictly uses `textContent` and standard DOM element attributes (zero unsafe HTML sinks).
 * Keeps zero-JS / test-DOM backwards compatibility by defaulting to `"all"` overview mode
 * until the user selects a specific Control Center tab (or deep-links via `#tab=<id>`).
 */

export type ControlCenterTabId =
  | "companion"
  | "brain"
  | "memory"
  | "devices"
  | "safety"
  | "developer";

export type ControlCenterViewMode = "all" | ControlCenterTabId;

export interface ControlCenterTabSpec {
  readonly id: ControlCenterTabId;
  readonly buttonId: string;
  readonly label: string;
  readonly subtitle: string;
  readonly advancedOnly: boolean;
  readonly sections: readonly string[];
  readonly mountAnchors: readonly string[];
}

export const CONTROL_CENTER_TABS: readonly ControlCenterTabSpec[] = [
  {
    id: "companion",
    buttonId: "cc-tab-companion",
    label: "Companion",
    subtitle: "Avatar, voice, postures, watch & agenda",
    advancedOnly: false,
    sections: [
      "sec-character",
      "sec-voice",
      "sec-lessons",
      "sec-senses",
      "sec-watch",
      "sec-agenda",
    ],
    mountAnchors: ["daily-rituals-root", "anpack-importer-root", "avatar-studio-root"],
  },
  {
    id: "brain",
    buttonId: "cc-tab-brain",
    label: "Brain & Performance",
    subtitle: "VRAM budget, BYO HF models & routing",
    advancedOnly: false,
    sections: ["sec-mind", "sec-helper-models", "sec-self-repair"],
    mountAnchors: ["cloud-cascade-root"],
  },
  {
    id: "memory",
    buttonId: "cc-tab-memory",
    label: "Memory & Files",
    subtitle: "Notes, forget controls, connectors & search",
    advancedOnly: false,
    sections: ["sec-memory", "sec-search"],
    mountAnchors: ["memory-forget-quick-root", "scrapbook-timeline-root"],
  },
  {
    id: "devices",
    buttonId: "cc-tab-devices",
    label: "Devices & Sync",
    subtitle: "Station, Tailscale mesh, mobile & machines",
    advancedOnly: false,
    sections: ["sec-devices", "sec-machines"],
    mountAnchors: ["tailscale-mesh-wizard-root"],
  },
  {
    id: "safety",
    buttonId: "cc-tab-safety",
    label: "Safety & Permissions",
    subtitle: "Postures, grants, undo, MCP & plugins",
    advancedOnly: false,
    sections: ["sec-safety-overview", "sec-mcp", "sec-plugins"],
    mountAnchors: [
      "safety-grants-undo-root",
      "agency-controls-root",
      "wasm-community-keys-root",
      "mcp-directory-root",
    ],
  },
  {
    id: "developer",
    buttonId: "cc-tab-developer",
    label: "Developer / X-Ray",
    subtitle: "Turn X-Ray, audio, listeners & doctor",
    advancedOnly: true,
    sections: ["sec-developer", "sec-listeners"],
    mountAnchors: ["turn-xray-root", "audio-calibration-root", "doctor-status-root"],
  },
] as const;

export const SECTION_TO_CONTROL_TAB: Readonly<Record<string, ControlCenterTabId>> =
  Object.freeze(
    Object.fromEntries(
      CONTROL_CENTER_TABS.flatMap((tab) => tab.sections.map((sectionId) => [sectionId, tab.id])),
    ),
  );

export function isControlCenterTabId(value: unknown): value is ControlCenterTabId {
  return (
    typeof value === "string" &&
    CONTROL_CENTER_TABS.some((tab) => tab.id === value)
  );
}

export function isControlCenterViewMode(value: unknown): value is ControlCenterViewMode {
  return value === "all" || isControlCenterTabId(value);
}

export function resolveTabForSection(sectionId: string): ControlCenterTabId | null {
  return Object.hasOwn(SECTION_TO_CONTROL_TAB, sectionId)
    ? (SECTION_TO_CONTROL_TAB[sectionId] ?? null)
    : null;
}

export const CONTROL_CENTER_LAST_TAB_STORAGE_KEY = "astra.controlCenter.lastTab";

export interface ControlCenterQuickJumpEntry {
  readonly id: string;
  readonly kind: "tab" | "section" | "setting";
  readonly title: string;
  readonly subtitle: string;
  readonly tabId: ControlCenterViewMode;
  readonly sectionId?: string;
  readonly targetElement?: HTMLElement;
  readonly advancedOnly: boolean;
  readonly keywords: string;
}

export interface ControlCenterController {
  getActiveTab(): ControlCenterViewMode;
  selectTab(
    mode: ControlCenterViewMode,
    options?: { focusPanel?: boolean; persist?: boolean },
  ): ControlCenterViewMode;
  syncAdvancedMode(advanced: boolean): void;
  syncSearchState(): void;
  revealSection(sectionId: string): void;
  revealElement(elementId: string): void;
  openQuickJump(initialQuery?: string): void;
  closeQuickJump(): void;
  isQuickJumpOpen(): boolean;
  searchQuickJump(query: string): ControlCenterQuickJumpEntry[];
}

let activeController: ControlCenterController | null = null;
let activeQuickJumpKeydownCleanup: (() => void) | null = null;

/** Returns the active Control Center controller once `wireControlCenterTabs()` has run. */
export function getControlCenterController(): ControlCenterController | null {
  return activeController;
}

/** Reads the last persisted Control Center tab from localStorage, if valid. */
export function readPersistedControlCenterTab(): ControlCenterViewMode | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage?.getItem(CONTROL_CENTER_LAST_TAB_STORAGE_KEY)?.trim().toLowerCase();
    return raw && isControlCenterViewMode(raw) ? raw : null;
  } catch {
    return null;
  }
}

/** Persists the user's selected Control Center tab for production `?tab=companion` launches. */
export function writePersistedControlCenterTab(tab: ControlCenterViewMode): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage?.setItem(CONTROL_CENTER_LAST_TAB_STORAGE_KEY, tab);
  } catch {
    // Ignore restricted/private storage cleanly.
  }
}

/** Clears any persisted Control Center tab selection. */
export function clearPersistedControlCenterTab(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage?.removeItem(CONTROL_CENTER_LAST_TAB_STORAGE_KEY);
  } catch {
    // Ignore restricted/private storage cleanly.
  }
}

function parseInitialTabFromLocation(): {
  tab: ControlCenterViewMode | null;
  fromQueryCompanionDefault: boolean;
} {
  if (typeof window === "undefined") {
    return { tab: null, fromQueryCompanionDefault: false };
  }
  try {
    const hash = window.location?.hash ?? "";
    const hashMatch = /^#tab=([a-z-]+)$/i.exec(hash);
    if (hashMatch?.[1] && isControlCenterViewMode(hashMatch[1].toLowerCase())) {
      return {
        tab: hashMatch[1].toLowerCase() as ControlCenterViewMode,
        fromQueryCompanionDefault: false,
      };
    }
    const params = new URLSearchParams(window.location?.search ?? "");
    const param = params.get("tab")?.toLowerCase();
    if (param && isControlCenterViewMode(param)) {
      const fromCompanionDefault = param === "companion" && params.get("exact") !== "1";
      return {
        tab: param,
        fromQueryCompanionDefault: fromCompanionDefault,
      };
    }
  } catch {
    // Ignore restricted/opaque URLs in tests
  }
  return { tab: null, fromQueryCompanionDefault: false };
}

/**
 * Wires the Unified 6-Tab Control Center sidebar, section tab metadata, cross-tab live
 * `#settings-search` filtering, Advanced Developer/X-Ray collapse, `Ctrl+K` quick-jump palette,
 * and quick-jump buttons.
 *
 * Keeps backwards-compatible `"all"` default whenever no URL `?tab=` / `#tab=` is provided,
 * while supporting `?tab=companion` (and restoring/persisting the user's last-selected tab in
 * production Electron Settings window launches).
 */
export function wireControlCenterTabs(options?: {
  initialTab?: ControlCenterViewMode;
  persistLastTab?: boolean;
  onTabChange?: (tab: ControlCenterViewMode) => void;
}): ControlCenterController {
  if (activeQuickJumpKeydownCleanup) {
    activeQuickJumpKeydownCleanup();
    activeQuickJumpKeydownCleanup = null;
  }

  let advancedOn = document.body.dataset["advanced"] === "true";
  const loc = parseInitialTabFromLocation();
  const shouldPersist = options?.persistLastTab ?? loc.tab !== null;

  let resolvedInitial: ControlCenterViewMode;
  if (options?.initialTab) {
    resolvedInitial = options.initialTab;
  } else if (loc.fromQueryCompanionDefault) {
    const persisted = readPersistedControlCenterTab();
    resolvedInitial = persisted ?? "companion";
  } else {
    resolvedInitial = loc.tab ?? "all";
  }

  let currentTab: ControlCenterViewMode = resolvedInitial;

  // Tag every top-level panel with its Control Center tab ID without mutating static HTML tags.
  const panels = [...document.querySelectorAll<HTMLElement>("main > .panel")];
  for (const panel of panels) {
    const mapped = resolveTabForSection(panel.id);
    if (mapped) {
      panel.dataset["ccTab"] = mapped;
    }
  }

  const allTabButtons = [
    ...document.querySelectorAll<HTMLButtonElement>("#control-center-tablist [data-cc-tab]"),
  ];
  const searchInput = document.getElementById("settings-search") as HTMLInputElement | null;
  const searchClear = document.getElementById("settings-search-clear");
  const activeTabLabel = document.getElementById("cc-active-tab-label");
  const quickJumpOpenBtn = document.getElementById("cc-quick-jump-open") as HTMLButtonElement | null;
  const quickJumpOverlay = document.getElementById("cc-quick-jump-overlay");
  const quickJumpCloseBtn = document.getElementById("cc-quick-jump-close") as HTMLButtonElement | null;
  const quickJumpInput = document.getElementById("cc-quick-jump-input") as HTMLInputElement | null;
  const quickJumpList = document.getElementById("cc-quick-jump-list");
  const quickJumpEmpty = document.getElementById("cc-quick-jump-empty");

  const isSearching = (): boolean =>
    document.body.dataset["searching"] === "true" ||
    (searchInput !== null && searchInput.value.trim().length > 0);

  const visibleTabButtons = (): HTMLButtonElement[] =>
    allTabButtons.filter((btn) => {
      const id = btn.dataset["ccTab"];
      if (id === "developer" && !advancedOn) return false;
      return true;
    });

  const applyVisibility = (): void => {
    // Never leave the user stranded on the Developer tab if Advanced mode is turned off.
    if (currentTab === "developer" && !advancedOn) {
      currentTab = "companion";
    }

    const searching = isSearching();
    document.body.dataset["controlTab"] = currentTab;

    for (const panel of panels) {
      const panelTab = panel.dataset["ccTab"];
      const hideForTab =
        !searching && currentTab !== "all" && panelTab !== undefined && panelTab !== currentTab;
      panel.classList.toggle("cc-tab-hidden", hideForTab);
    }

    for (const btn of allTabButtons) {
      const tabVal = btn.dataset["ccTab"];
      const isSelected = tabVal === currentTab;
      btn.setAttribute("aria-selected", String(isSelected));
      btn.classList.toggle("is-active", isSelected);
      btn.tabIndex = isSelected ? 0 : -1;
    }

    if (activeTabLabel) {
      if (searching) {
        activeTabLabel.textContent = "Showing search matches across all tabs";
      } else if (currentTab === "all") {
        activeTabLabel.textContent = "All Control Center sections";
      } else {
        const spec = CONTROL_CENTER_TABS.find((t) => t.id === currentTab);
        activeTabLabel.textContent = spec ? `${spec.label} — ${spec.subtitle}` : currentTab;
      }
    }
  };

  const selectTab = (
    mode: ControlCenterViewMode,
    selectOpts?: { focusPanel?: boolean; persist?: boolean },
  ): ControlCenterViewMode => {
    const next: ControlCenterViewMode =
      mode === "developer" && !advancedOn ? "companion" : mode;
    const changed = next !== currentTab;
    currentTab = next;
    applyVisibility();
    if (shouldPersist && selectOpts?.persist !== false) {
      writePersistedControlCenterTab(currentTab);
    }
    if (changed) {
      options?.onTabChange?.(currentTab);
    }
    if (selectOpts?.focusPanel && currentTab !== "all") {
      if (typeof window !== "undefined" && typeof window.scrollTo === "function") {
        window.scrollTo({ top: 0, left: 0, behavior: "auto" });
      }
      const mainEl = document.querySelector<HTMLElement>("main");
      if (mainEl) mainEl.scrollTop = 0;
      const spec = CONTROL_CENTER_TABS.find((t) => t.id === currentTab);
      const firstId = spec?.sections[0];
      if (firstId) {
        document.getElementById(firstId)?.scrollIntoView?.({ block: "start" });
      }
    }
    return currentTab;
  };

  const revealSection = (sectionId: string): void => {
    const tab = resolveTabForSection(sectionId);
    if (tab === "developer" && !advancedOn) {
      return;
    }
    if (tab && currentTab !== "all" && currentTab !== tab) {
      selectTab(tab);
    }
    document.getElementById(sectionId)?.scrollIntoView?.({ block: "start" });
  };

  const revealElement = (elementId: string): void => {
    const target = document.getElementById(elementId);
    if (!target) return;
    const panel = target.closest<HTMLElement>("main > .panel");
    if (panel?.id) {
      const tab = resolveTabForSection(panel.id);
      if (tab && currentTab !== "all" && currentTab !== tab) {
        if (tab !== "developer" || advancedOn) {
          selectTab(tab);
        }
      }
    }
    if (target.tagName === "DETAILS") {
      (target as HTMLDetailsElement).open = true;
    }
    target.scrollIntoView?.({ block: "center" });
    if (typeof (target as HTMLElement).focus === "function") {
      target.focus();
    }
  };

  // Wire sidebar tab clicks & ARIA keyboard navigation (ArrowUp/ArrowDown/Home/End).
  for (const btn of allTabButtons) {
    btn.addEventListener("click", () => {
      const tabVal = btn.dataset["ccTab"];
      if (!isControlCenterViewMode(tabVal)) return;
      selectTab(tabVal, { focusPanel: true });
    });

    btn.addEventListener("keydown", (event) => {
      const visible = visibleTabButtons();
      const idx = visible.indexOf(btn);
      if (idx === -1 || visible.length === 0) return;

      let nextIdx: number | null = null;
      if (event.key === "ArrowDown" || event.key === "ArrowRight") {
        nextIdx = (idx + 1) % visible.length;
      } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
        nextIdx = (idx - 1 + visible.length) % visible.length;
      } else if (event.key === "Home") {
        nextIdx = 0;
      } else if (event.key === "End") {
        nextIdx = visible.length - 1;
      }

      if (nextIdx !== null) {
        event.preventDefault();
        const targetBtn = visible[nextIdx];
        if (!targetBtn) return;
        const tabVal = targetBtn.dataset["ccTab"];
        if (isControlCenterViewMode(tabVal)) {
          selectTab(tabVal);
          targetBtn.focus();
        }
      }
    });
  }

  // Keep cross-tab live search synchronized cleanly with searchAndPresets.ts.
  if (searchInput) {
    searchInput.addEventListener("input", () => applyVisibility());
    searchInput.addEventListener("keydown", (event) => {
      if (event.key === "Escape") applyVisibility();
    });
  }
  if (searchClear) {
    searchClear.addEventListener("click", () => applyVisibility());
  }

  // Build fast live index across ALL 6 Control Center tabs, sections, and key setting rows.
  const buildQuickJumpIndex = (): ControlCenterQuickJumpEntry[] => {
    const entries: ControlCenterQuickJumpEntry[] = [
      {
        id: "tab:all",
        kind: "tab",
        title: "All Sections",
        subtitle: "Full overview across all Control Center tabs",
        tabId: "all",
        advancedOnly: false,
        keywords: "all sections overview everything",
      },
    ];

    for (const tab of CONTROL_CENTER_TABS) {
      entries.push({
        id: `tab:${tab.id}`,
        kind: "tab",
        title: tab.label,
        subtitle: tab.subtitle,
        tabId: tab.id,
        sectionId: tab.sections[0],
        advancedOnly: tab.advancedOnly,
        keywords: `${tab.id} ${tab.label} ${tab.subtitle} ${tab.sections.join(" ")}`.toLowerCase(),
      });
    }

    for (const panel of panels) {
      if (!panel.id) continue;
      const tabId = resolveTabForSection(panel.id) ?? "companion";
      const tabSpec = CONTROL_CENTER_TABS.find((t) => t.id === tabId);
      const heading = panel.querySelector("h2")?.textContent?.replace(/\s+/g, " ").trim() ?? panel.id;
      const desc = panel.querySelector(".panel-note, .why")?.textContent?.replace(/\s+/g, " ").trim() ?? "";
      const panelAdvanced =
        Boolean(tabSpec?.advancedOnly) || panel.classList.contains("advanced-only");
      entries.push({
        id: `section:${panel.id}`,
        kind: "section",
        title: heading,
        subtitle: tabSpec ? `${tabSpec.label}${panelAdvanced ? " (Advanced)" : ""}` : panel.id,
        tabId,
        sectionId: panel.id,
        targetElement: panel,
        advancedOnly: panelAdvanced,
        keywords: `${heading} ${desc} ${panel.id} ${tabSpec?.label ?? ""} ${tabId}`.toLowerCase(),
      });

      const rows = panel.querySelectorAll<HTMLElement>(".row, details > summary, h3");
      for (let i = 0; i < rows.length; i += 1) {
        const el = rows[i];
        if (!el) continue;
        const labelEl = el.classList.contains("row") ? el.querySelector<HTMLElement>(".what") : el;
        const labelText = labelEl?.textContent?.replace(/\s+/g, " ").trim() ?? "";
        if (labelText.length < 2 || labelText.length > 72) continue;
        const detailText = el.classList.contains("row")
          ? (el.querySelector<HTMLElement>(".why")?.textContent?.replace(/\s+/g, " ").trim() ?? "")
          : "";
        const rowAdvanced =
          panelAdvanced ||
          el.classList.contains("advanced-only") ||
          Boolean(el.closest(".advanced-only"));
        entries.push({
          id: `setting:${panel.id}:${i}`,
          kind: "setting",
          title: labelText,
          subtitle: `${tabSpec?.label ?? tabId} · ${heading}${rowAdvanced ? " (Advanced)" : ""}`,
          tabId,
          sectionId: panel.id,
          targetElement: el,
          advancedOnly: rowAdvanced,
          keywords: `${labelText} ${detailText} ${heading} ${tabSpec?.label ?? ""} ${panel.id}`.toLowerCase(),
        });
      }
    }
    return entries;
  };

  let quickJumpEntriesCache: ControlCenterQuickJumpEntry[] | null = null;
  let quickJumpMatches: ControlCenterQuickJumpEntry[] = [];
  let quickJumpSelectedIdx = 0;

  const getQuickJumpEntries = (): ControlCenterQuickJumpEntry[] => {
    if (!quickJumpEntriesCache) {
      quickJumpEntriesCache = buildQuickJumpIndex();
    }
    return quickJumpEntriesCache;
  };

  const searchQuickJump = (query: string): ControlCenterQuickJumpEntry[] => {
    const terms = query
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 0);
    const all = getQuickJumpEntries();
    if (terms.length === 0) {
      return all.filter((e) => e.kind === "tab" || e.kind === "section").slice(0, 18);
    }
    const scored: { entry: ControlCenterQuickJumpEntry; score: number }[] = [];
    for (const entry of all) {
      if (!terms.every((term) => entry.keywords.includes(term))) continue;
      const lowerTitle = entry.title.toLowerCase();
      let score = entry.kind === "tab" ? 30 : entry.kind === "section" ? 20 : 10;
      for (const term of terms) {
        if (lowerTitle === term) score += 40;
        else if (lowerTitle.startsWith(term)) score += 24;
        else if (lowerTitle.includes(term)) score += 12;
      }
      scored.push({ entry, score });
    }
    scored.sort((a, b) => b.score - a.score || a.entry.title.localeCompare(b.entry.title));
    return scored.slice(0, 20).map((item) => item.entry);
  };

  const closeQuickJump = (): void => {
    if (!quickJumpOverlay) return;
    quickJumpOverlay.hidden = true;
    quickJumpOpenBtn?.setAttribute("aria-expanded", "false");
  };

  const activateQuickJumpEntry = (entry: ControlCenterQuickJumpEntry): void => {
    closeQuickJump();
    if (entry.advancedOnly && !advancedOn) {
      const advCheckbox = document.getElementById("advancedSettings") as HTMLInputElement | null;
      if (advCheckbox && !advCheckbox.checked) {
        advCheckbox.checked = true;
        advCheckbox.dispatchEvent(new Event("change", { bubbles: true }));
      }
      advancedOn = true;
      document.body.dataset["advanced"] = "true";
    }
    selectTab(entry.tabId, { focusPanel: entry.kind === "tab" });
    const target =
      entry.targetElement ??
      (entry.sectionId ? document.getElementById(entry.sectionId) : null);
    if (target) {
      const enclosingDetails = target.closest("details");
      if (enclosingDetails) enclosingDetails.open = true;
      target.scrollIntoView?.({ block: entry.kind === "setting" ? "center" : "start" });
      const focusable = target.matches("input, select, textarea, button, summary")
        ? target
        : target.querySelector<HTMLElement>("input, select, textarea, button, summary");
      focusable?.focus?.();
    }
  };

  const renderQuickJumpList = (): void => {
    if (!quickJumpList) return;
    const query = quickJumpInput?.value ?? "";
    quickJumpMatches = searchQuickJump(query);
    if (quickJumpSelectedIdx >= quickJumpMatches.length) {
      quickJumpSelectedIdx = Math.max(0, quickJumpMatches.length - 1);
    }
    const buttons: HTMLButtonElement[] = [];
    for (let i = 0; i < quickJumpMatches.length; i += 1) {
      const entry = quickJumpMatches[i];
      if (!entry) continue;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "cc-quick-jump-item";
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", String(i === quickJumpSelectedIdx));
      btn.classList.toggle("is-selected", i === quickJumpSelectedIdx);
      btn.dataset["qjId"] = entry.id;
      btn.dataset["qjTab"] = entry.tabId;

      const titleSpan = document.createElement("span");
      titleSpan.className = "cc-quick-jump-item-title";
      titleSpan.textContent = entry.title;

      const metaSpan = document.createElement("span");
      metaSpan.className = "cc-quick-jump-item-meta";
      metaSpan.textContent = entry.subtitle;

      btn.append(titleSpan, metaSpan);
      btn.addEventListener("click", () => activateQuickJumpEntry(entry));
      buttons.push(btn);
    }
    quickJumpList.replaceChildren(...buttons);
    if (quickJumpEmpty) {
      quickJumpEmpty.hidden = quickJumpMatches.length > 0;
    }
  };

  const openQuickJump = (initialQuery?: string): void => {
    if (!quickJumpOverlay) return;
    quickJumpEntriesCache = null;
    quickJumpSelectedIdx = 0;
    quickJumpOverlay.hidden = false;
    quickJumpOpenBtn?.setAttribute("aria-expanded", "true");
    if (quickJumpInput) {
      if (initialQuery !== undefined) {
        quickJumpInput.value = initialQuery;
      }
      renderQuickJumpList();
      quickJumpInput.focus();
      quickJumpInput.select?.();
    } else {
      renderQuickJumpList();
    }
  };

  const isQuickJumpOpen = (): boolean => Boolean(quickJumpOverlay && !quickJumpOverlay.hidden);

  quickJumpOpenBtn?.addEventListener("click", () => {
    if (isQuickJumpOpen()) closeQuickJump();
    else openQuickJump("");
  });
  quickJumpCloseBtn?.addEventListener("click", () => closeQuickJump());
  quickJumpOverlay?.addEventListener("click", (event) => {
    if (event.target === quickJumpOverlay) closeQuickJump();
  });
  quickJumpInput?.addEventListener("input", () => {
    quickJumpSelectedIdx = 0;
    renderQuickJumpList();
  });
  quickJumpInput?.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      closeQuickJump();
      quickJumpOpenBtn?.focus?.();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (quickJumpMatches.length > 0) {
        quickJumpSelectedIdx = (quickJumpSelectedIdx + 1) % quickJumpMatches.length;
        renderQuickJumpList();
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (quickJumpMatches.length > 0) {
        quickJumpSelectedIdx =
          (quickJumpSelectedIdx - 1 + quickJumpMatches.length) % quickJumpMatches.length;
        renderQuickJumpList();
      }
      return;
    }
    if (event.key === "Enter") {
      const selected = quickJumpMatches[quickJumpSelectedIdx];
      if (selected) {
        event.preventDefault();
        activateQuickJumpEntry(selected);
      }
    }
  });

  const onDocumentKeydown = (event: KeyboardEvent): void => {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "k") {
      // Suppress Quick Jump while the blocking first-run onboarding wizard is open.
      const wizard = document.getElementById("onboarding-wizard");
      if (wizard && !wizard.hidden) {
        return;
      }
      event.preventDefault();
      if (isQuickJumpOpen()) closeQuickJump();
      else openQuickJump("");
      return;
    }
    if (event.key === "Escape" && isQuickJumpOpen()) {
      event.preventDefault();
      closeQuickJump();
    }
  };
  if (typeof document.addEventListener === "function") {
    document.addEventListener("keydown", onDocumentKeydown);
    activeQuickJumpKeydownCleanup = () => {
      if (typeof document.removeEventListener === "function") {
        document.removeEventListener("keydown", onDocumentKeydown);
      }
    };
  } else {
    activeQuickJumpKeydownCleanup = null;
  }

  // Wire Control Center quick-jump actions (ensuring every button in settings.html is active).
  const jumpBindings: readonly [string, string][] = [
    ["cc-jump-lan-sync", "sync-summary-status"],
    ["cc-jump-postures", "posture-presets"],
    ["cc-jump-traces", "traces-block"],
    ["cc-jump-support-bundle", "export-support-bundle"],
  ];
  for (const [buttonId, targetId] of jumpBindings) {
    const btn = document.getElementById(buttonId);
    btn?.addEventListener("click", () => revealElement(targetId));
  }

  const controller: ControlCenterController = {
    getActiveTab: () => currentTab,
    selectTab,
    syncAdvancedMode: (advanced: boolean) => {
      advancedOn = advanced;
      applyVisibility();
    },
    syncSearchState: () => {
      applyVisibility();
    },
    revealSection,
    revealElement,
    openQuickJump,
    closeQuickJump,
    isQuickJumpOpen,
    searchQuickJump,
  };

  applyVisibility();
  activeController = controller;
  return controller;
}
