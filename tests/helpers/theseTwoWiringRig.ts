import type { WindowDetail } from "../../src/core/desktop";
import type { ExclusionTarget } from "../../src/core/exclusionPolicy";
import type { IdeConnectedClientView, IdeCursorContext } from "../../src/core/ideBridge";
import type {
  SelectionExtents,
  SelectionRead,
  SelectionSpan,
} from "../../src/core/platform/adapter";
import type { AnchorDeps, Rechecked } from "../../src/core/theseTwo/anchor";
import type { Mark } from "../../src/core/theseTwo/types";
import {
  TheseTwoWiring,
  type TheseTwoSettings,
  type TheseTwoWiringDeps,
} from "../../src/daemon/theseTwoWiring";
import type { BrainEvent, MarksView } from "../../src/shared/ipc";

/**
 * "These two" in the daemon with every outside thing stood in for: the window list, the bus's
 * selection, the switch, the IDE bridge, the exclusions, the clipboard and git. Nothing here
 * reaches the desktop, the accessibility bus, Klipper or a real repository.
 */

export const T0 = Date.UTC(2026, 11, 15, 20, 0, 0);

export function windowOf(app: string, title: string, pid: number): WindowDetail {
  return {
    id: `{${app}}`,
    app,
    title,
    active: true,
    minimized: false,
    pid,
    fullScreen: false,
    dialog: false,
    x: 100,
    y: 50,
    width: 1200,
    height: 800,
    clientX: 100,
    clientY: 80,
  };
}

/** Anchoring that finds nothing and reads nothing. */
export const NO_ANCHOR: AnchorDeps = {
  repos: async () => [],
  unrealProject: () => null,
  readBranch: async () => null,
  readFile: async () => {
    throw new Error("no files here");
  },
  readLogLine: async () => null,
  git: {
    root: async () => null,
    head: async () => null,
    grep: async () => [],
    uncommitted: async () => false,
    showHead: async () => null,
  },
};

type BridgeView = NonNullable<ReturnType<TheseTwoWiringDeps["ideBridge"]>>;

export interface WiringRig {
  wiring: TheseTwoWiring;
  events: BrainEvent[];
  /** The `marks` views sent, in order. */
  views(): MarksView[];
  settings: TheseTwoSettings;
  /** What was handed to the config's update. */
  updates: unknown[];
  /** The window in front, and any others the window manager lists with it. */
  front: { window: WindowDetail | null; others?: WindowDetail[] };
  selection: { next: SelectionRead; reads: number };
  /**
   * What reading a mark's range again answers (an Error: the helper failed), and each ask;
   * `onRead` runs while it is being read.
   */
  extents: {
    next: SelectionExtents | Error;
    calls: { pid: number; spans: readonly SelectionSpan[] }[];
    onRead?: () => void;
  };
  holds: string[];
  released: string[];
  /** `onRead` runs while Klipper is being read (a lock landing mid-read, say). */
  clip: { current: string | null; reads: number; onRead?: () => void };
  clock: { now: number };
  lock: { locked: boolean };
  exclude: { test: (target: ExclusionTarget) => boolean; policy: boolean };
  /** `onQuery` runs while the bridge is being asked; `asked` is each query's workspace. */
  ide: {
    clients: IdeConnectedClientView[];
    cursor: IdeCursorContext | null;
    calls: number;
    asked: (string | undefined)[];
    onQuery?: () => void;
  };
  logged: string[];
  /** Labels re-checked, in order, and what re-checking answers. */
  rechecked: string[];
  recheckAnswer: Partial<Record<"A" | "B", Rechecked>>;
  platform: "linux" | "win32";
}

export function wiringRig(
  over: Partial<Omit<TheseTwoWiringDeps, "config" | "emit">> & {
    settings?: Partial<TheseTwoSettings>;
  } = {},
): WiringRig {
  const { settings: givenSettings, ...deps } = over;
  const rig: WiringRig = {
    wiring: undefined as unknown as TheseTwoWiring,
    events: [],
    views: () => rig.events.flatMap((e) => (e.type === "marks" ? [e.view] : [])),
    settings: { keepAccessibilityOn: false, chromeNoteShown: false, ...givenSettings },
    updates: [],
    front: { window: windowOf("org.kde.konsole", "~/work : bash — Konsole", 4100) },
    selection: { next: { none: "no-selection" }, reads: 0 },
    extents: { next: { none: "gone" }, calls: [] },
    holds: [],
    released: [],
    clip: { current: "on the clipboard before", reads: 0 },
    clock: { now: T0 },
    lock: { locked: false },
    exclude: { test: () => false, policy: true },
    ide: { clients: [], cursor: null, calls: 0, asked: [] },
    logged: [],
    rechecked: [],
    recheckAnswer: {},
    platform: "linux",
  };
  const bridge = {
    isRunning: () => true,
    listClients: () => rig.ide.clients,
    getAllowedWorkspaces: () => [],
    listWorkspaces: () => [],
    getCursorContext: async (query: { workspace?: string }) => {
      rig.ide.calls += 1;
      rig.ide.asked.push(query.workspace);
      await Promise.resolve();
      rig.ide.onQuery?.();
      const client = rig.ide.clients.find(
        (c) => query.workspace === undefined || c.workspaces.includes(query.workspace),
      );
      return {
        ok: true,
        cursor: rig.ide.cursor,
        source: "ide" as const,
        clientId: client?.clientId,
      };
    },
  } as unknown as BridgeView;
  const adapter = {
    get platform() {
      return rig.platform;
    },
    windowManager: {
      layout: async () => ({
        windows: [...(rig.front.window ? [rig.front.window] : []), ...(rig.front.others ?? [])],
        width: 2560,
        height: 1440,
      }),
    },
    accessibilityTree: {
      readSelection: async () => {
        rig.selection.reads += 1;
        return rig.selection.next;
      },
      selectionExtents: async (target: { pid: number; spans: readonly SelectionSpan[] }) => {
        rig.extents.calls.push({ pid: target.pid, spans: target.spans });
        const answer = rig.extents.next;
        rig.extents.onRead?.();
        if (answer instanceof Error) throw answer;
        return answer;
      },
    },
  } as unknown as NonNullable<ReturnType<TheseTwoWiringDeps["adapter"]>>;
  rig.wiring = new TheseTwoWiring({
    config: {
      get value() {
        return { theseTwo: rig.settings };
      },
      update: async (patch) => {
        rig.updates.push(patch);
        rig.settings = { ...patch.theseTwo };
      },
    },
    emit: (event) => void rig.events.push(event),
    locked: () => rig.lock.locked,
    adapter: () => adapter,
    accessibilitySwitch: () => ({
      hold: async (holder: string) => {
        rig.holds.push(holder);
        return () => void rig.released.push(holder);
      },
    }),
    ideBridge: () => bridge,
    exclusionPolicy: () => (rig.exclude.policy ? { isExcluded: (t) => rig.exclude.test(t) } : null),
    approvedRoots: () => [],
    clipboardSource: {
      readCurrent: async () => {
        rig.clip.reads += 1;
        const current = rig.clip.current;
        await Promise.resolve();
        rig.clip.onRead?.();
        return current;
      },
    },
    anchor: NO_ANCHOR,
    recheck: async (mark: Mark) => {
      rig.rechecked.push(mark.label);
      return rig.recheckAnswer[mark.label] ?? { stale: null };
    },
    linesChanged: async () => ({ newestCommitAt: null, uncommitted: false }),
    latestBuildAt: () => async () => null,
    now: () => rig.clock.now,
    log: (line) => void rig.logged.push(line),
    ...deps,
  });
  return rig;
}

export function selectedText(text: string, pid = 4100): SelectionRead {
  return { text, toolkit: "konsole", app: "konsole", pid, start: 0, end: text.length, cut: false };
}
