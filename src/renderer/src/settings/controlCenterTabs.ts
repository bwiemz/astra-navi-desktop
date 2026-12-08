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
    sections: ["sec-character", "sec-voice", "sec-senses", "sec-watch", "sec-agenda"],
    mountAnchors: ["daily-rituals-root", "anpack-importer-root"],
  },
  {
    id: "brain",
    buttonId: "cc-tab-brain",
    label: "Brain & Performance",
    subtitle: "VRAM budget, BYO HF models & routing",
    advancedOnly: false,
    sections: ["sec-mind", "sec-helper-models"],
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

export interface ControlCenterController {
  getActiveTab(): ControlCenterViewMode;
  selectTab(mode: ControlCenterViewMode, options?: { focusPanel?: boolean }): ControlCenterViewMode;
  syncAdvancedMode(advanced: boolean): void;
  syncSearchState(): void;
  revealSection(sectionId: string): void;
  revealElement(elementId: string): void;
}

let activeController: ControlCenterController | null = null;

/** Returns the active Control Center controller once `wireControlCenterTabs()` has run. */
export function getControlCenterController(): ControlCenterController | null {
  return activeController;
}

function parseInitialTabFromLocation(): ControlCenterViewMode | null {
  if (typeof window === "undefined") return null;
  try {
    const hash = window.location?.hash ?? "";
    const hashMatch = /^#tab=([a-z-]+)$/i.exec(hash);
    if (hashMatch?.[1] && isControlCenterViewMode(hashMatch[1].toLowerCase())) {
      return hashMatch[1].toLowerCase() as ControlCenterViewMode;
    }
    const params = new URLSearchParams(window.location?.search ?? "");
    const param = params.get("tab")?.toLowerCase();
    if (param && isControlCenterViewMode(param)) {
      return param;
    }
  } catch {
    // Ignore restricted/opaque URLs in tests
  }
  return null;
}

/**
 * Wires the Unified 6-Tab Control Center sidebar, section tab metadata, cross-tab live
 * `#settings-search` filtering, Advanced Developer/X-Ray collapse, and quick-jump buttons.
 */
export function wireControlCenterTabs(options?: {
  initialTab?: ControlCenterViewMode;
  onTabChange?: (tab: ControlCenterViewMode) => void;
}): ControlCenterController {
  let currentTab: ControlCenterViewMode =
    options?.initialTab ?? parseInitialTabFromLocation() ?? "all";
  let advancedOn = document.body.dataset["advanced"] === "true";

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
  const sectionAnchors = [...document.querySelectorAll<HTMLAnchorElement>("#sections a")];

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

    for (const anchor of sectionAnchors) {
      const targetId = anchor.getAttribute("href")?.replace(/^#/, "") ?? "";
      const targetTab = resolveTabForSection(targetId);
      const dim =
        !searching && currentTab !== "all" && targetTab !== null && targetTab !== currentTab;
      anchor.classList.toggle("cc-section-other-tab", dim);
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
    selectOpts?: { focusPanel?: boolean },
  ): ControlCenterViewMode => {
    const next: ControlCenterViewMode =
      mode === "developer" && !advancedOn ? "companion" : mode;
    const changed = next !== currentTab;
    currentTab = next;
    applyVisibility();
    if (changed) {
      options?.onTabChange?.(currentTab);
    }
    if (selectOpts?.focusPanel && currentTab !== "all") {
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

  // Clicking a top section anchor automatically switches to that section's tab when focused.
  for (const anchor of sectionAnchors) {
    anchor.addEventListener("click", () => {
      const targetId = anchor.getAttribute("href")?.replace(/^#/, "") ?? "";
      if (targetId) revealSection(targetId);
    });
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
  };

  applyVisibility();
  activeController = controller;
  return controller;
}
