/**
 * Tool side of work presence: what a tool calls to say where it is about to act. The answer
 * never changes what the tool does, so every failure is swallowed here.
 */
import type {
  PresenceRect,
  WorkPresencePort,
  WorkTargetOutcome,
  WorkTargetRequest,
} from "../shared/workPresence.ts";
import type { DesktopLayout, WindowDetail } from "./desktop.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import { findIdeWindow, hasIdeCandidate } from "./ideWindowMatch.ts";
import type { IdeConnectedClientView } from "./ideBridge.ts";
import { isBankingWindowTitle, isPrivateWindowTitle } from "./privacyDefaults.ts";
import { watchForNewWindow } from "./workPresenceWatch.ts";

/** How long a window list is reused; looking at files in a row asks the desktop once. */
const LAYOUT_CACHE_MS = 2000;

const BROWSER_CLASSES: ReadonlySet<string> = new Set([
  "firefox",
  "chromium",
  "google-chrome",
  "brave-browser",
  "microsoft-edge",
  "vivaldi",
  "opera",
]);

function isBrowserClass(appClass: string): boolean {
  const lower = appClass.trim().toLowerCase();
  const tail = lower.slice(lower.lastIndexOf(".") + 1);
  return BROWSER_CLASSES.has(lower) || BROWSER_CLASSES.has(tail);
}

export type WorkSubject = { kind: "path"; path: string } | { kind: "ide" } | { kind: "browser" };

export interface ToolPresence {
  /** Cheap, no waiting: false when nothing a tool says could move her (away, setting, no app). */
  canShow(): boolean;
  /**
   * The port's answer, or null when nothing was sent or it failed. `signal` is the turn's Stop:
   * aborting it ends the wait early, and nothing is sent once it has been aborted.
   */
  target(
    req: WorkTargetRequest,
    opts?: { signal?: AbortSignal },
  ): Promise<WorkTargetOutcome | null>;
  subject(s: WorkSubject): Promise<void>;
  launch<T>(hint: { appId?: string }, run: () => Promise<T>): Promise<T>;
}

export interface ToolPresenceDeps {
  port: WorkPresencePort;
  /** Read at call time: the reply being written may be from another device. */
  away: () => boolean;
  /** The desktop's windows; without it subjects and launches say nothing. */
  getLayout?: () => Promise<DesktopLayout>;
  ideClients?: () => readonly Pick<IdeConnectedClientView, "ide" | "workspaces" | "lastSeenAt">[];
  /** Windows she must not go to: her own, minimized-private, excluded by the user's rules. */
  isExcluded?: (w: WindowDetail) => boolean;
  /** Aborted when the turn starts or ends; stops a late-window watch. */
  turnSignal?: () => AbortSignal;
  now?: () => number;
}

export function createToolPresence(deps: ToolPresenceDeps): ToolPresence {
  const now = deps.now ?? Date.now;
  const isExcluded = deps.isExcluded ?? (() => false);
  let cached: { at: number; layout: DesktopLayout } | null = null;

  /** No layout query unless a tool's answer could change anything: setting, app, away. */
  const mayShow = (): boolean => !deps.away() && deps.port.canShow?.() !== false;

  async function cachedLayout(): Promise<DesktopLayout | null> {
    if (!deps.getLayout) return null;
    if (cached && now() - cached.at <= LAYOUT_CACHE_MS) return cached.layout;
    const layout = await deps.getLayout();
    cached = { at: now(), layout };
    return layout;
  }

  async function target(
    req: WorkTargetRequest,
    opts: { signal?: AbortSignal } = {},
  ): Promise<WorkTargetOutcome | null> {
    const { signal } = opts;
    if (signal?.aborted) return null;
    try {
      return await deps.port.show(req, { away: deps.away(), ...(signal ? { signal } : {}) });
    } catch {
      // Presence is decoration; a failure must never reach the tool.
      return null;
    }
  }

  function findSubjectWindow(
    layout: DesktopLayout,
    s: WorkSubject,
    clients: readonly Pick<IdeConnectedClientView, "ide" | "workspaces" | "lastSeenAt">[],
  ): WindowDetail | null {
    if (s.kind === "browser") {
      const browsers = layout.windows.filter(
        (w) => !w.minimized && !isExcluded(w) && isBrowserClass(w.app),
      );
      return browsers.length === 1 ? (browsers[0] ?? null) : null;
    }
    return findIdeWindow(layout, clients, s.kind === "path" ? s.path : null, isExcluded);
  }

  return {
    canShow: mayShow,
    target,
    async subject(s) {
      try {
        if (!mayShow()) return;
        const clients = s.kind === "browser" ? [] : (deps.ideClients?.() ?? []);
        // I5: no IDE could hold it, so there is no window to find and no layout to ask for.
        if (s.kind !== "browser" && !hasIdeCandidate(clients, s.kind === "path" ? s.path : null)) {
          return;
        }
        const layout = await cachedLayout();
        if (!layout) return;
        const found = findSubjectWindow(layout, s, clients);
        if (found) await target({ kind: "datapad", windowRect: windowRectOf(found) });
      } catch {
        // Looking for the window is part of the decoration too.
      }
    },
    async launch(hint, run) {
      const getLayout = mayShow() ? deps.getLayout : undefined;
      let before: Set<string> | null = null;
      if (getLayout) {
        try {
          const layout = await getLayout();
          cached = { at: now(), layout };
          before = new Set(layout.windows.map((w) => w.id));
        } catch {
          before = null;
        }
      }
      const result = await run();
      if (getLayout && before) {
        const signal = deps.turnSignal?.() ?? new AbortController().signal;
        watchForNewWindow({
          getLayout,
          before,
          ...(hint.appId ? { appId: hint.appId } : {}),
          isExcluded,
          // Not awaited: she goes to the window while the tool carries on.
          onWindow: (w) => void target({ kind: "window", windowRect: windowRectOf(w) }),
          signal,
        }).catch(() => undefined);
      }
      return result;
    },
  };
}

/**
 * Windows she never goes to: her own, private or banking ones, and any the user's rules exclude.
 * Titles are read here to decide and go no further.
 */
export function presenceWindowExcluded(
  w: Pick<WindowDetail, "app" | "title">,
  ownApps: readonly string[],
  policy: ExclusionPolicy | null,
): boolean {
  const app = w.app.toLowerCase();
  if (ownApps.some((own) => own.toLowerCase() === app)) return true;
  if (isPrivateWindowTitle(w.title) || isBankingWindowTitle(w.title)) return true;
  return policy?.isExcluded({ app: w.app, title: w.title }) === true;
}

/** The four numbers of a window's box and nothing else: never spread a window, it has a title. */
export function windowRectOf(w: PresenceRect): PresenceRect {
  return { x: w.x, y: w.y, width: w.width, height: w.height };
}

/** True when a look announcement may have moved her, so her place must be read afresh. */
export function mayHaveMoved(outcome: WorkTargetOutcome | null): boolean {
  return outcome === "ready" || outcome === "timeout";
}

/**
 * The boxes of her own windows (matched by app, as everywhere): geometry only, no titles.
 * A minimized one covers nothing, and one that holds the whole target window cannot be her
 * avatar (a click-through overlay, say): neither masks.
 */
export function ownWindowRects(
  windows: readonly WindowDetail[],
  ownApps: readonly string[],
  target?: PresenceRect,
): PresenceRect[] {
  return windows
    .filter(
      (w) =>
        !w.minimized &&
        ownApps.some((own) => own.toLowerCase() === w.app.toLowerCase()) &&
        !(
          target &&
          w.x <= target.x &&
          w.y <= target.y &&
          w.x + w.width >= target.x + target.width &&
          w.y + w.height >= target.y + target.height
        ),
    )
    .map(windowRectOf);
}

/**
 * A control's box, but only when it has an area and its centre lies inside the window. Some
 * toolkits still report boxes relative to the window; such a box would send her to the wrong
 * place, so it is dropped.
 */
export function rectInsideWindow(
  rect: PresenceRect | undefined,
  window: PresenceRect,
): PresenceRect | undefined {
  // A box with no area says nothing about where the control is, and a target carrying one would
  // be refused whole.
  if (!rect || !(rect.width > 0) || !(rect.height > 0)) return undefined;
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  const inside =
    cx >= window.x &&
    cx <= window.x + window.width &&
    cy >= window.y &&
    cy <= window.y + window.height;
  return inside ? windowRectOf(rect) : undefined;
}
