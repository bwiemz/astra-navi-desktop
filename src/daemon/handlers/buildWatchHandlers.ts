import { homedir } from "node:os";
import {
  BuildWatchSupervisor,
  type BuildWatchSupervisorDeps,
  type WatchSummary,
} from "../../core/buildWatchSupervisor.ts";
import { CommitmentLedger } from "../../core/commitments.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import type { Initiative } from "../../core/initiative.ts";
import type {
  MissionInboxDecision,
  MissionInboxItem,
  MissionInboxStore,
} from "../../core/missionInbox.ts";
import { commitmentsFile } from "../../core/paths.ts";
import type { Reach } from "../../core/reach.ts";
import { ubtLogCandidates } from "../../core/ubtLog.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

export interface BuildWatchOverrides {
  graceMs?: number;
  tickMs?: number;
  pollIntervalMs?: number;
  ubtLogPaths?: string[];
}

export interface BuildWatchHandlerDeps {
  dataPath: string;
  getEncryptedStore: () => EncryptedStore | null;
  getInitiative: () => Initiative | null;
  getMissionInbox: () => MissionInboxStore | null;
  getReach: () => Reach | null;
  overrides?: BuildWatchOverrides;
}

export interface BuildWatchHandlers {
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
}

export function createBuildWatchHandlers(deps: BuildWatchHandlerDeps): BuildWatchHandlers {
  let supervisor: BuildWatchSupervisor | null = null;
  let unsubscribe: (() => void) | null = null;

  const interruptible = (): boolean => {
    const initiative = deps.getInitiative();
    const state = initiative?.attentionArbiter?.currentState() ?? null;
    return (
      initiative !== null &&
      (state === null || state === "idle_at_desk" || state === "conversational") &&
      !initiative.holding
    );
  };

  async function start(): Promise<void> {
    if (supervisor) return;
    const initiative = deps.getInitiative();
    const arbiter = initiative?.attentionArbiter ?? null;
    const inbox = deps.getMissionInbox();
    const encryptedStore = deps.getEncryptedStore();
    const created = new BuildWatchSupervisor({
      ledger: new CommitmentLedger({
        file: commitmentsFile(deps.dataPath),
        encryptedStore,
      }),
      raise: (event) => initiative?.raise(event) ?? false,
      holdInDigest: (item) => arbiter?.holdInDigest(item),
      noteBuildResult: (lineage, id) => arbiter?.noteBuildResult(lineage, id),
      interruptible,
      inbox,
      publishInbox: () => {
        if (inbox) deps.getReach()?.updateMissionInbox(inbox.snapshot());
      },
      ubtLogPaths: () =>
        deps.overrides?.ubtLogPaths ??
        ubtLogCandidates({
          platform: process.platform,
          home: homedir(),
          localAppData: process.env["LOCALAPPDATA"],
        }),
      ...(deps.overrides?.graceMs !== undefined ? { graceMs: deps.overrides.graceMs } : {}),
      ...(deps.overrides?.tickMs !== undefined ? { tickMs: deps.overrides.tickMs } : {}),
      ...(deps.overrides?.pollIntervalMs !== undefined
        ? { pollIntervalMs: deps.overrides.pollIntervalMs }
        : {}),
    } satisfies BuildWatchSupervisorDeps);
    await created.start();
    supervisor = created;
    unsubscribe = arbiter?.onObserved(() => void created.tick()) ?? null;
  }

  async function stop(): Promise<void> {
    // No observation may start a tick once the supervisor is stopping.
    unsubscribe?.();
    unsubscribe = null;
    const current = supervisor;
    supervisor = null;
    await current?.stop();
  }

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
      await supervisor?.handleInboxDecision(decision.taskId, resolution.option);
    },
  };
}
