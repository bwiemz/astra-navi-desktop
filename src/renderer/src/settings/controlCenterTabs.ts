/**
 * The pages of Settings: which there are, what is on each, and moving between them. Seven are
 * for every day; the rest is under Advanced. A page is built when it is first opened
 * (`onOpen`), and only the open one is shown.
 */

export type ControlCenterTabId =
  | "companion"
  | "voice"
  | "brain"
  | "memory"
  | "devices"
  | "safety"
  | "updates"
  | "engine"
  | "hearing"
  | "stores"
  | "tools"
  | "home"
  | "network"
  | "rules"
  | "developer";

/** "all" is every page below one another: for reading through everything, and for tests. */
export type ControlCenterViewMode = "all" | ControlCenterTabId;

export interface ControlCenterTabSpec {
  readonly id: ControlCenterTabId;
  readonly buttonId: string;
  readonly label: string;
  /** The line under the page's title. */
  readonly intro: string;
  readonly advancedOnly: boolean;
  readonly sections: readonly string[];
}

const tab = (
  id: ControlCenterTabId,
  label: string,
  intro: string,
  sections: readonly string[],
  advancedOnly = false,
): ControlCenterTabSpec => ({
  id,
  buttonId: `cc-tab-${id}`,
  label,
  intro,
  advancedOnly,
  sections,
});

export const CONTROL_CENTER_TABS: readonly ControlCenterTabSpec[] = [
  tab("companion", "Astra", "How she looks, what she calls you, and where she stands.", [
    "sec-her",
    "sec-appearance",
    "sec-character",
    "sec-watch",
    "sec-desktop",
    "sec-look",
  ]),
  tab("voice", "Voice", "How she speaks, and how she hears you.", [
    "sec-voice",
    "sec-words",
    "sec-subtitles",
  ]),
  tab(
    "brain",
    "Brain & speed",
    "She thinks on this PC. What you say goes there and nowhere else, unless you turned on an online service.",
    ["sec-mind", "sec-games", "sec-rest", "sec-helper-models"],
  ),
  tab("memory", "Memory", "What she keeps in mind for you. You can read, change and forget all of it.", [
    "sec-memory",
    "sec-conversations",
    "sec-agenda",
    "sec-lessons",
    "sec-scrapbook",
  ]),
  tab("devices", "Phone & devices", "Talk to her from your phone, at home and on the way.", [
    "sec-devices",
    "sec-signin",
    "sec-more-devices",
  ]),
  tab("safety", "Privacy & safety", "What she may do, see and hear. Everything here can be turned off.", [
    "sec-safety-overview",
    "sec-senses",
    "sec-online",
    "sec-record",
    "sec-presence",
  ]),
  tab("updates", "Updates & backup", "Stay up to date, and keep a copy of her in a safe place.", [
    "sec-updates",
    "sec-backup",
    "sec-recovery",
    "sec-support",
  ]),
  tab(
    "engine",
    "Models & engines",
    "Models of your own, the program that runs them, and online models.",
    ["sec-engine", "sec-custom-models", "sec-routing"],
    true,
  ),
  tab(
    "hearing",
    "Hearing & sight",
    "How she reads the screen, and when she takes her turn.",
    ["sec-vision", "sec-hearing"],
    true,
  ),
  tab(
    "stores",
    "Memory & sync",
    "Where her memories come from, how they are tidied, and other PCs that share them.",
    ["sec-stores", "sec-stores-more"],
    true,
  ),
  tab(
    "tools",
    "Add-ons & connections",
    "Tools and services from outside, and what may connect to her.",
    ["sec-mcp", "sec-plugins", "sec-listeners", "sec-import"],
    true,
  ),
  tab(
    "home",
    "Home, games & robots",
    "Lights and rooms, help in games, robots and VR.",
    ["sec-games-officer", "sec-home", "sec-robots"],
    true,
  ),
  tab(
    "network",
    "Other machines",
    "Computers she may work on, and reaching her away from home.",
    ["sec-machines", "sec-mesh"],
    true,
  ),
  tab(
    "rules",
    "Rules & checks",
    "How she checks herself, and the limits she keeps.",
    ["sec-self-repair", "sec-agency"],
    true,
  ),
  tab("developer", "Developer", "What happened inside, for finding faults.", ["sec-developer"], true),
];

const EVERYTHING = {
  label: "Everything",
  intro: "All settings, one page after another.",
} as const;

export const SECTION_TO_CONTROL_TAB: Readonly<Record<string, ControlCenterTabId>> = Object.freeze(
  Object.fromEntries(
    CONTROL_CENTER_TABS.flatMap((spec) => spec.sections.map((section) => [section, spec.id])),
  ),
);

export function isControlCenterTabId(value: unknown): value is ControlCenterTabId {
  return CONTROL_CENTER_TABS.some((spec) => spec.id === value);
}

export function isControlCenterViewMode(value: unknown): value is ControlCenterViewMode {
  return value === "all" || isControlCenterTabId(value);
}

export function resolveTabForSection(sectionId: string): ControlCenterTabId | null {
  return Object.hasOwn(SECTION_TO_CONTROL_TAB, sectionId)
    ? (SECTION_TO_CONTROL_TAB[sectionId] ?? null)
    : null;
}

export const tabSpec = (id: ControlCenterTabId): ControlCenterTabSpec | undefined =>
  CONTROL_CENTER_TABS.find((spec) => spec.id === id);

const isAdvanced = (mode: ControlCenterViewMode): boolean =>
  mode === "all" || tabSpec(mode)?.advancedOnly === true;

export const CONTROL_CENTER_LAST_TAB_STORAGE_KEY = "astra.controlCenter.lastTab";

/** The page that was open last, if it still exists. */
export function readPersistedControlCenterTab(): ControlCenterViewMode | null {
  try {
    const raw = window.localStorage?.getItem(CONTROL_CENTER_LAST_TAB_STORAGE_KEY);
    return isControlCenterViewMode(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function writePersistedControlCenterTab(mode: ControlCenterViewMode): void {
  try {
    window.localStorage?.setItem(CONTROL_CENTER_LAST_TAB_STORAGE_KEY, mode);
  } catch {
    // Without storage the window opens at the first page.
  }
}

export interface ControlCenterController {
  getActiveTab(): ControlCenterViewMode;
  selectTab(mode: ControlCenterViewMode, options?: { toTop?: boolean }): ControlCenterViewMode;
  /** Called with what is saved: a page under Advanced is left when Advanced is turned off. */
  syncAdvancedMode(advanced: boolean): void;
  /** Opens the page a section or an element is on, unfolds what hides it, and goes to it. */
  revealSection(sectionId: string): void;
  revealElement(elementId: string): void;
}

/** What `#tab=…` or `?tab=…` asks for. The app itself opens the window with `?tab=companion`. */
function askedFor(): { mode: ControlCenterViewMode | null; byTheApp: boolean } {
  const { hash = "", search = "" } = window.location ?? {};
  const inHash = /^#tab=([a-z]+)$/.exec(hash)?.[1];
  if (isControlCenterViewMode(inHash)) return { mode: inHash, byTheApp: false };
  const query = new URLSearchParams(search);
  const inQuery = query.get("tab");
  return isControlCenterViewMode(inQuery)
    ? { mode: inQuery, byTheApp: inQuery === "companion" && query.get("exact") !== "1" }
    : { mode: null, byTheApp: false };
}

const CONTROLS = "input, select, textarea, button, summary";

/** Whether the keyboard can go there: it is not switched off, and nothing around it is hidden. */
const canBeUsed = (control: HTMLElement): boolean =>
  !control.matches(":disabled") && control.closest("[hidden]") === null;

/**
 * The control a setting is changed with: the element itself, the one in it, or, for a name, the
 * one beside it in its row. Of several that exclude each other it is the one that is chosen.
 */
function controlOf(target: HTMLElement): HTMLElement | null {
  if (target.matches(CONTROLS)) return canBeUsed(target) ? target : null;
  for (const place of [target, target.closest(".row, .setting, .field")]) {
    const controls = [...(place?.querySelectorAll<HTMLElement>(CONTROLS) ?? [])].filter(canBeUsed);
    const chosen = controls.find((control) => control.matches('input[type="radio"]:checked'));
    if (chosen ?? controls[0]) return chosen ?? controls[0] ?? null;
  }
  return null;
}

/** What names a group, for the keyboard: its own first line, or the part itself without one. */
const headingOf = (part: HTMLElement): HTMLElement =>
  (part.matches(".panel") ? part.querySelector("h2") : null) ?? part;

/** A heading or a text can be given it too, so that the next Tab goes on from there. */
function giveKeyboard(to: HTMLElement): void {
  if (!to.matches(CONTROLS) && !to.hasAttribute("tabindex")) to.tabIndex = -1;
  to.focus?.();
}

export function wireControlCenterTabs(options: {
  /** Builds these pages if they are not built yet. Called before they are shown. */
  readonly onOpen: (tabs: readonly ControlCenterTabId[]) => void;
  /** Turns Advanced on, for something under it that was asked for by name. */
  readonly turnAdvancedOn: () => void;
}): ControlCenterController {
  const asked = askedFor();
  // Opened by the app it goes on where it was left. Without a page in the address, everything
  // is shown, whether Advanced is on or not.
  const remember = asked.mode !== null;
  let current: ControlCenterViewMode = asked.byTheApp
    ? (readPersistedControlCenterTab() ?? "companion")
    : (asked.mode ?? "all");
  /** `null` until the settings were read. */
  let advanced: boolean | null = null;

  const panels = [...document.querySelectorAll<HTMLElement>("main > .panel")];
  const buttons = [
    ...document.querySelectorAll<HTMLButtonElement>("#control-center-sidebar [data-cc-tab]"),
  ];

  const allowed = (mode: ControlCenterViewMode): boolean =>
    advanced !== false || !isAdvanced(mode) || (mode === "all" && !remember);

  const draw = (): void => {
    options.onOpen(
      current === "all" ? CONTROL_CENTER_TABS.map((spec) => spec.id) : [current],
    );
    document.body.dataset["controlTab"] = current;
    if (current === "all") {
      for (const fold of document.querySelectorAll<HTMLDetailsElement>("main details.fold")) {
        fold.open = true;
      }
    }
    const words = current === "all" ? EVERYTHING : (tabSpec(current) ?? EVERYTHING);
    const title = document.getElementById("page-title");
    const intro = document.getElementById("page-intro");
    if (title) title.textContent = words.label;
    if (intro) intro.textContent = words.intro;
    for (const panel of panels) {
      const home = resolveTabForSection(panel.id);
      panel.classList.toggle(
        "cc-tab-hidden",
        current !== "all" && home !== null && home !== current,
      );
    }
    for (const button of buttons) {
      const selected = button.dataset["ccTab"] === current;
      button.setAttribute("aria-selected", String(selected));
      button.classList.toggle("is-active", selected);
      button.tabIndex = selected ? 0 : -1;
      // In a narrow window the pages are a strip that can be longer than the window.
      if (selected) button.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
  };

  const selectTab: ControlCenterController["selectTab"] = (mode, opts) => {
    current = allowed(mode) ? mode : "companion";
    draw();
    if (remember) writePersistedControlCenterTab(current);
    if (opts?.toTop) document.getElementById("control-center-main")?.scrollTo?.({ top: 0 });
    return current;
  };

  const openPageOf = (sectionId: string): void => {
    const home = resolveTabForSection(sectionId);
    if (home === null || current === "all" || current === home) return;
    if (!allowed(home)) {
      options.turnAdvancedOn();
      advanced = true;
    }
    selectTab(home);
  };

  const revealSection = (sectionId: string): void => {
    openPageOf(sectionId);
    const section = document.getElementById(sectionId);
    if (!section) return;
    section.scrollIntoView?.({ block: "start" });
    giveKeyboard(headingOf(section));
  };

  const revealElement = (elementId: string): void => {
    const target = document.getElementById(elementId);
    if (!target) return;
    const panel = target.closest<HTMLElement>("main > .panel");
    if (panel) openPageOf(panel.id);
    for (
      let fold = target.closest<HTMLDetailsElement>("details");
      fold;
      fold = fold.parentElement?.closest<HTMLDetailsElement>("details") ?? null
    ) {
      fold.open = true;
    }
    // What does not apply right now is hidden: the group it belongs to is shown instead.
    const visible = target.closest("[hidden]")
      ? (target.closest("[hidden]")?.parentElement?.closest<HTMLElement>(".panel") ?? target)
      : target;
    visible.scrollIntoView?.({ block: visible === target ? "center" : "start" });
    giveKeyboard(controlOf(target) ?? headingOf(visible));
  };

  for (const button of buttons) {
    button.addEventListener("click", () => {
      const mode = button.dataset["ccTab"];
      if (isControlCenterViewMode(mode)) selectTab(mode, { toTop: true });
    });
    button.addEventListener("keydown", (event) => {
      const reachable = buttons.filter(
        (each) => advanced === true || each.closest(".advanced-only") === null,
      );
      const at = reachable.indexOf(button);
      const next =
        event.key === "ArrowDown" || event.key === "ArrowRight"
          ? reachable[(at + 1) % reachable.length]
          : event.key === "ArrowUp" || event.key === "ArrowLeft"
            ? reachable[(at - 1 + reachable.length) % reachable.length]
            : event.key === "Home"
              ? reachable[0]
              : event.key === "End"
                ? reachable.at(-1)
                : undefined;
      const mode = next?.dataset["ccTab"];
      if (!next || !isControlCenterViewMode(mode)) return;
      event.preventDefault();
      selectTab(mode, { toTop: true });
      next.focus();
    });
  }

  draw();
  return {
    getActiveTab: () => current,
    selectTab,
    syncAdvancedMode: (on) => {
      advanced = on;
      if (!allowed(current)) selectTab("companion");
    },
    revealSection,
    revealElement,
  };
}
