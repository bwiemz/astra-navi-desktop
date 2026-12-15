import { homedir } from "node:os";
import { dirname } from "node:path";
import type { TellMoment } from "../../core/buildWatchPolicy.ts";
import {
  BuildWatchSupervisor,
  type BuildWatchShowNotice,
  type BuildWatchSupervisorDeps,
  type WatchSummary,
} from "../../core/buildWatchSupervisor.ts";
import {
  isFullyQualifiedPath,
  previewBuildWatch,
  type BuildWatchPreview,
} from "../../core/buildWatchTargets.ts";
import {
  CommitmentLedger,
  type WatchNotificationDeliveryRecord,
} from "../../core/commitments.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import type { IdeBridgeServer } from "../../core/ideBridge.ts";
import type { Initiative } from "../../core/initiative.ts";
import type {
  MissionInboxDecision,
  MissionInboxItem,
  MissionInboxStore,
} from "../../core/missionInbox.ts";
import { commitmentsFile } from "../../core/paths.ts";
import { stringField } from "../../core/permissions.ts";
import type { BuildNotificationDispatcher } from "../../core/projectWatchLedger.ts";
import type { Reach } from "../../core/reach.ts";
import type { BuildWatchService } from "../../core/shipTools.ts";
import { isPcOnlyApprovalCard } from "../../core/station.ts";
import type { Stories } from "../../core/storyOffers.ts";
import { ubtLogCandidates } from "../../core/ubtLog.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

/** What the phone check reads of Reach: its Station, when there is one. */
export type PhoneReach = {
  readonly station: { readonly running: boolean; devices(): readonly unknown[] } | null;
};

/** The phone can be told something now: a running Station with a paired phone, and no hold. */
export function phoneReachable(
  initiative: { readonly holding: boolean } | null,
  reach: PhoneReach | null,
): boolean {
  // Do-not-disturb sends nothing to the phone.
  if (initiative?.holding === true) return false;
  const station = reach?.station;
  return station?.running === true && station.devices().length > 0;
}

export interface BuildWatchOverrides {
  graceMs?: number;
  tickMs?: number;
  pollIntervalMs?: number;
  ubtLogPaths?: string[];
}

export interface WatchSupervisorHandlerDeps {
  dataPath: string;
  getEncryptedStore: () => EncryptedStore | null;
  getInitiative: () => Initiative | null;
  getMissionInbox: () => MissionInboxStore | null;
  getReach: () => Reach | null;
  /** Her workspace folder: a project inside it is watched without asking. */
  getWorkspace: () => string;
  /** The folders the IDE has open, where "the build" may be. */
  getIdeBridgeServer: () => Pick<IdeBridgeServer, "listWorkspaces"> | null;
  /** Shows a line on screen without speaking, for a deadline break-through in a game. */
  showNotice?: BuildWatchShowNotice;
  /** Optional Hands-Off check; when true all live notifications are suppressed honestly. */
  isHandsOff?: () => boolean;
  /** Optional notification callback/hook whose confirmed/rejected result is recorded honestly. */
  notify?: BuildNotificationDispatcher;
  /** Optional observer invoked with every honest notification delivery record. */
  onNotificationDelivery?: (watchId: string, record: WatchNotificationDeliveryRecord) => void;
  /** The saved stories and their offers (C1): asked at each tell, never kept. */
  getStories?: () => Stories | null;
  overrides?: BuildWatchOverrides;
}

export interface WatchSupervisorHandlers {
  /** Null until `start()` has loaded the record, so nothing can watch before then. */
  supervisor(): BuildWatchSupervisor | null;
  start(): Promise<void>;
  stop(): Promise<void>;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
  /** Acts only on `watch:` ids; throws when the cancel fails, so the stop stays unconfirmed. */
  onInboxStop(task: MissionInboxItem): Promise<void>;
  onDecisionResolved(
    decision: MissionInboxDecision,
    resolution: { allowed?: boolean; option?: string },
  ): Promise<void>;
  /** What the `watch_build` and `reminders` tools work with. Fails closed until started. */
  services(): BuildWatchService;
  /** The project a `watch_build` call names, and what still needs approving: for the rules. */
  preview(input: unknown): Promise<BuildWatchPreview>;
}

export function createWatchSupervisorHandlers(
  deps: WatchSupervisorHandlerDeps,
): WatchSupervisorHandlers {
  let supervisor: BuildWatchSupervisor | null = null;
  let ledger: CommitmentLedger | null = null;
  let unsubscribe: (() => void) | null = null;

  const ubtLogPaths = (): readonly string[] =>
    deps.overrides?.ubtLogPaths ??
    ubtLogCandidates({
      platform: process.platform,
      home: homedir(),
      localAppData: process.env["LOCALAPPDATA"],
    });

  const moment = (): TellMoment => {
    const initiative = deps.getInitiative();
    if (initiative === null) return "busy";
    const state = initiative.attentionArbiter?.currentState() ?? null;
    if (state === "gaming") return "game";
    // Away comes before do-not-disturb: an empty desk is not spoken to, and do-not-disturb while
    // away sends nothing to the phone either (see `reachable`), so the failure waits for you.
    if (state === "away_from_desk") return "away";
    if (initiative.holding) return "busy";
    if (state === "deep_focus") return "busy";
    return "free";
  };

  async function start(): Promise<void> {
    if (supervisor) return;
    const initiative = deps.getInitiative();
    const arbiter = initiative?.attentionArbiter ?? null;
    const inbox = deps.getMissionInbox();
    const encryptedStore = deps.getEncryptedStore();
    const record = new CommitmentLedger({ file: commitmentsFile(deps.dataPath), encryptedStore });
    const created = new BuildWatchSupervisor({
      ledger: record,
      raise: (event) => {
        if (deps.isHandsOff?.() === true) {
          return { status: "suppressed", delivered: false, reason: "Hands-Off mode active." };
        }
        const currentInitiative = deps.getInitiative();
        if (!currentInitiative) {
          return {
            status: "rejected",
            delivered: false,
            reason: "No Initiative notification transport available.",
          };
        }
        const accepted = currentInitiative.raise(event);
        return accepted
          ? { status: "delivered", delivered: true }
          : {
              status: "rejected",
              delivered: false,
              reason: "Initiative declined or quieted the notification.",
            };
      },
      holdInDigest: (item) => deps.getInitiative()?.attentionArbiter?.holdInDigest(item),
      noteBuildResult: (lineage, id) =>
        deps.getInitiative()?.attentionArbiter?.noteBuildResult(lineage, id),
      moment,
      // The Station's own test, so a card the phone is shown is one it may answer.
      phoneCanAnswer: (prompt) => !isPcOnlyApprovalCard({ reason: prompt, title: prompt }),
      ...(deps.showNotice ? { showNotice: deps.showNotice } : {}),
      ...(deps.isHandsOff ? { handsOff: deps.isHandsOff } : {}),
      ...(deps.notify ? { notify: deps.notify } : {}),
      ...(deps.onNotificationDelivery
        ? { onNotificationDelivery: deps.onNotificationDelivery }
        : {}),
      ...(deps.getStories ? { stories: deps.getStories } : {}),
      // Reach is made after the build watch starts, so it is read at each call.
      phone: {
        reachable: () => {
          if (deps.isHandsOff?.() === true) return false;
          return phoneReachable(deps.getInitiative(), deps.getReach());
        },
        alert: (alert) => {
          if (deps.isHandsOff?.() === true) {
            return { status: "suppressed", delivered: false, reason: "Hands-Off mode active." };
          }
          const reach = deps.getReach();
          if (!reach || !phoneReachable(deps.getInitiative(), reach)) {
            return {
              status: "rejected",
              delivered: false,
              reason: "Phone Station is unreachable or suppressed by Do-Not-Disturb.",
            };
          }
          reach.recordAlert({ ...alert, kind: "order" });
          return { status: "delivered", delivered: true };
        },
      },
      inbox: inbox && {
        upsertTask: (input) => inbox.upsertTask(input),
        setNextDecision: (input) => inbox.setNextDecision(input),
        // The store clears a card by its own id; the watch knows only its task.
        clearTaskDecision: async (taskId) => {
          const card = inbox.snapshot().items.find((t) => t.taskId === taskId)?.nextDecision;
          return card ? inbox.clearDecision(card.id) : false;
        },
      },
      publishInbox: () => {
        if (inbox) deps.getReach()?.updateMissionInbox(inbox.snapshot());
      },
      ubtLogPaths,
      ...(deps.overrides?.graceMs !== undefined ? { graceMs: deps.overrides.graceMs } : {}),
      ...(deps.overrides?.tickMs !== undefined ? { tickMs: deps.overrides.tickMs } : {}),
      ...(deps.overrides?.pollIntervalMs !== undefined
        ? { pollIntervalMs: deps.overrides.pollIntervalMs }
        : {}),
    } satisfies BuildWatchSupervisorDeps);
    try {
      await created.start();
    } catch (error) {
      // A fault here must not stop the daemon starting. Without a supervisor the tools and
      // voice say watching is not running, so nothing claims a watch it can't keep.
      console.warn("[build-watch] build watches could not start:", error);
      await created.stop().catch(() => undefined);
      return;
    }
    supervisor = created;
    ledger = record;
    unsubscribe = arbiter?.onObserved(() => void created.tick()) ?? null;
  }

  async function stop(): Promise<void> {
    // No observation may start a tick once the supervisor is stopping.
    unsubscribe?.();
    unsubscribe = null;
    const current = supervisor;
    supervisor = null;
    ledger = null;
    await current?.stop();
  }

  /** The loaded record, or a refusal: approving before it has loaded would overwrite it. */
  const running = (): { supervisor: BuildWatchSupervisor; ledger: CommitmentLedger } => {
    if (!supervisor || !ledger) throw new Error("Build watches are not running yet.");
    return { supervisor, ledger };
  };

  async function preview(input: unknown): Promise<BuildWatchPreview> {
    const { ledger: record } = running();
    return previewBuildWatch({
      project: stringField(input, "project"),
      workspace: deps.getWorkspace(),
      approvedRoots: record.approvedRoots(),
      ideWorkspaces: deps.getIdeBridgeServer()?.listWorkspaces() ?? [],
      ubtLogDirs: ubtLogPaths().map((path) => dirname(path)),
      ubtLogApproved: record.ubtLogApproved(),
    });
  }

  const service: BuildWatchService = {
    preview: (input) => preview(input),
    approve: async (projectDir) => {
      const { ledger: record } = running();
      // A folder without its own root or drive would be approved wherever it resolved later.
      if (!isFullyQualifiedPath(projectDir)) {
        throw new Error("Only a full folder path can be approved for watching.");
      }
      await record.approveRoot(projectDir);
      await record.approveUbtLog();
    },
    watch: (subject, until) =>
      running().supervisor.watch({ subject, ...(until === undefined ? {} : { until }) }),
    list: () => supervisor?.list() ?? [],
    cancel: async (idOrName) =>
      supervisor ? supervisor.cancel(idOrName) : { ok: false, reason: "none", names: [] },
  };

  const rpc = (): Record<string, DaemonRpcHandler> => ({
    "watches.list": () => ({ ok: true, watches: supervisor?.list() ?? [] }),
    "watches.cancel": async (params) => {
      const id = params["id"];
      if (typeof id !== "string" || id.trim() === "") {
        throw new Error("watches.cancel needs an id");
      }
      if (!supervisor) return { ok: false, reason: "none", names: [] };
      const outcome = await supervisor.cancel(id);
      if (!outcome.ok) return outcome;
      const watch: WatchSummary | undefined = supervisor
        .list()
        .find((w) => w.id === outcome.commitment.id);
      return { ok: true, watch };
    },
  });

  return {
    supervisor: () => supervisor,
    start,
    stop,
    buildRpcHandlers: rpc,
    onInboxStop: async (task) => {
      await supervisor?.handleInboxStop(task.taskId);
    },
    onDecisionResolved: async (decision, resolution) => {
      await supervisor?.handleInboxDecision(decision.taskId, resolution);
    },
    services: () => service,
    preview: (input) => preview(input),
  };
}
