import type { DetailItem } from "../../shared/ipc.ts";
import type { AttentionItem, BuildLineage } from "../attention.ts";
import type { BuildResult, TellMoment } from "../buildWatchPolicy.ts";
import type {
  Commitment,
  CommitmentLedger,
  UnresolvedTargetFailure,
  WatchBranchAttribution,
  WatchNotificationDeliveryRecord,
  WatchNotificationDeliveryStatus,
  WatchResultRecord,
} from "../commitments.ts";
import type { ShipEvent } from "../initiative.ts";
import type { SetNextDecisionInput, UpsertInboxTaskInput } from "../missionInbox.ts";
import type {
  BuildNotificationDispatchOutcome,
  BuildNotificationDispatcher,
} from "../projectWatchLedger.ts";
import type { StoriesStore } from "../storiesStore.ts";
import type { Stories, StoryOffers } from "../storyOffers.ts";
import type { UbtRun } from "../ubtLog.ts";
import type { UnrealWatchedBuildEvent } from "../unrealBuildWatch.ts";

export type BuildWatchShowNotice =
  | ((text: string) => void)
  | ((
      text: string,
    ) =>
      | boolean
      | BuildNotificationDispatchOutcome
      | Promise<boolean | BuildNotificationDispatchOutcome>);

export interface BuildWatchSupervisorDeps {
  ledger: CommitmentLedger;
  raise?(
    event: ShipEvent,
  ):
    | boolean
    | BuildNotificationDispatchOutcome
    | Promise<boolean | BuildNotificationDispatchOutcome>;
  holdInDigest(item: AttentionItem): void;
  noteBuildResult(lineage: BuildLineage, id: string): void;
  /**
   * What the person is doing now: "free" (idle at the desk or talking to her), "busy" (on
   * do-not-disturb or in deep focus), "game" or "away". Fails closed to "busy".
   */
  moment(): TellMoment;
  /** Shows a line on screen without speaking. A deadline break-through in a game uses it. */
  showNotice?: BuildWatchShowNotice;
  /** The paired phone on the Station: a standing failure goes there while Captain is away. */
  phone?: {
    reachable(): boolean;
    /** True / confirmed outcome only when the alert was actually delivered/recorded. */
    alert(alert: {
      title: string;
      body: string;
    }):
      | boolean
      | BuildNotificationDispatchOutcome
      | Promise<boolean | BuildNotificationDispatchOutcome>;
  };
  /** Optional external notification hook whose confirmed/rejected result is recorded honestly. */
  notify?: BuildNotificationDispatcher;
  /** True when Hands-Off kill-switch is active (suppresses all live notifications). */
  handsOff?(): boolean;
  /** True when Do-Not-Disturb is active (suppresses non-breakthrough and phone alerts). */
  doNotDisturb?(): boolean;
  /** Optional observer invoked with every honest notification delivery record. */
  onNotificationDelivery?(watchId: string, record: WatchNotificationDeliveryRecord): void;
  /**
   * C1 shared stories, asked afresh at each raised tell and never kept: a green-again card for a
   * told chain offers to save what fixed it, and a failure card that matches a saved story names
   * it. Absent, null or failing, every tell goes out as it would without stories.
   */
  stories?: () => Stories | null;
  /**
   * Whether the paired phone may answer a card with this prompt. The Station refuses a decision
   * whose prompt looks PC-only, so a failure's own words (a "signing key" error) could leave the
   * card unanswerable there. Absent means every prompt is fine.
   */
  phoneCanAnswer?(prompt: string): boolean;
  inbox?: {
    upsertTask(input: UpsertInboxTaskInput): Promise<unknown>;
    setNextDecision(input: SetNextDecisionInput): Promise<unknown>;
    /** Takes down the decision card on this task's item, if it has one. By task id. */
    clearTaskDecision?(taskId: string): Promise<unknown>;
  } | null;
  publishInbox?(): void;
  ubtLogPaths(): readonly string[];
  /** Default: `branchLabel(await readGitBranch(projectDir))`. */
  readBranch?(projectDir: string): Promise<string>;
  /** Default: `watchNextBuild({ projectPath, pollIntervalMs, onBuildDetected })`. */
  watchEditorLogs?(
    projectPath: string,
    onBuild: (event: UnrealWatchedBuildEvent) => void,
  ): Promise<EditorLogWatch>;
  now?(): number;
  platform?: NodeJS.Platform;
  /** Default `GRACE_MS`. */
  graceMs?: number;
  /** Default 20 s. */
  tickMs?: number;
  /** Default 1 s. */
  pollIntervalMs?: number;
}

export type WatchStartOutcome =
  | {
      ok: true;
      commitment: Commitment;
      updated: boolean;
      sources: ReadonlyArray<"editor" | "ubt">;
      editorOpen: boolean;
      branch: string;
      /** The newest build already in the logs; told in the confirmation, never to the policy. */
      lastBuild?: WatchResultRecord;
      promise: string;
    }
  | { ok: false; reason: "cap" | "no_source" | "deadline"; message: string };

/** `names`: the matching watches when ambiguous; for `none`, the watches there are. */
export type WatchCancelOutcome =
  | { ok: true; commitment: Commitment }
  | { ok: false; reason: "none" | "ambiguous"; names: string[] };

/** One project's editor log watcher. */
export interface EditorLogWatch {
  stop(): void;
  /**
   * Looks at the logs now and delivers any build found before it settles. A re-check asks first,
   * so a fix logged while the computer slept is applied before a failure is told.
   */
  checkNow?(): Promise<unknown>;
}

export interface WatchSummary {
  id: string;
  projectName: string;
  branch: string;
  status: Commitment["status"];
  endsAt: string;
  /** The end Captain gave, if any (ISO). */
  deadline?: string;
  promise: string;
  last?: WatchResultRecord;
  unresolvedTargets?: UnresolvedTargetFailure[];
  lastNotification?: WatchNotificationDeliveryRecord;
  notificationDeliveryStatus?: WatchNotificationDeliveryStatus;
  notificationDelivered?: boolean;
  notificationDeliveryReason?: string;
}

/** What one watch needs while it runs; kept in memory only. */
export interface WatchRuntime {
  /** Run keys already taken, from either source. */
  seen: Set<string>;
  /** Editor segments whose header has no timestamp, told apart by content and position. */
  seenSegments: Set<string>;
  /** Numbers the runs that have no key of their own. */
  counter: number;
  branch: string | null;
  /** The latest time one of its sources could be read. */
  sourceSeenAt: number | null;
  editor: EditorLogWatch | null;
  editorStarting: Promise<void> | null;
  /** The UnrealBuildTool runs already in the log when it began are marked seen. */
  ubtBaselined: boolean;
  ended: boolean;
  /** The promise last written to the Mission Inbox as its summary, while that is the summary. */
  promiseShown?: string;
}

/** The story part of a raised card (C1): its items, and what is settled once the raise is known. */
export interface StoryCard {
  detail?: DetailItem[];
  /** The saved story a failure card names: its callback is noted only once the card is told. */
  callback?: { store: StoriesStore; storyId: string; run: string };
  /** A green-again card's offer: taken back when the card is not told. */
  offer?: { offers: StoryOffers; offerId: string };
}

export interface ResultInput {
  at: number;
  outcome: BuildResult["outcome"];
  runKey: string;
  source: BuildResult["source"];
  target: string | null;
  firstError: WatchResultRecord["firstError"];
  detail?: DetailItem;
  buildRevision?: number;
  logTimestampMs?: number;
  completedAtMs?: number;
  logText?: string;
  explicitBranch?: string;
}

export interface ResolvedBuildBranch {
  branch: string;
  currentHead: string;
  branchAttribution: WatchBranchAttribution;
  mismatchedWithHead: boolean;
  headMtimeMs: number | null;
}

export interface UbtRunOnDisk {
  path: string;
  run: UbtRun;
  size: number;
  mtimeMs: number;
}

export interface InboxChange {
  changed: boolean;
  summary?: string;
  decision?: string;
  /** The card she put up is out of date: the build is green again, or the watch ended. */
  clearDecision?: boolean;
}

export interface TimedRecord {
  atMs: number;
  record: WatchResultRecord;
  /** The failure's card item, kept beside the record so the record's words stay as they were. */
  detail?: DetailItem;
  /** Bounded head+tail sample used for branch/revision provenance. */
  logText?: string;
}

export interface ParsedCheckoutReflogEntry {
  oldSha: string;
  newSha: string;
  timestampSec: number;
  checkoutFrom: string;
  checkoutTo: string;
}

export interface BuildWatchNotificationHost {
  readonly deps: BuildWatchSupervisorDeps;
  readonly ledger: CommitmentLedger;
  readonly warned: Set<string>;
  now(): number;
  isHandsOff(): boolean;
  safely(what: string, act: () => void): void;
  warnOnce(key: string, what: string, error: unknown): void;
}
