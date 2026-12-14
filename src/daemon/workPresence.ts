/**
 * Daemon side of work presence: lets a tool say "I am about to act here" to the desktop app and
 * wait a bounded time for the answer. It never throws and never waits longer than the cap.
 * Geometry only: nothing here sends titles, names, pids, ids or paths across the process line.
 */
import { randomUUID } from "node:crypto";
import {
  WORK_PRESENCE_CAPABILITY,
  WORK_PRESENCE_DAEMON_CAP_MS,
  parseWorkTarget,
  type WorkPresencePort,
  type WorkTarget,
  type WorkTargetOutcome,
  type WorkTargetReply,
  type WorkTargetRequest,
} from "../shared/workPresence.ts";

/** What the in-process desktop bridge may offer; `DaemonUiBridge` extends it. */
export interface WorkPresenceUiBridge {
  onWorkTarget?: (target: WorkTarget) => Promise<WorkTargetReply>;
}

/** The part of the daemon IPC server this module needs. */
export interface WorkPresenceIpc {
  hasReverseRpcClient(capability?: string): boolean;
  callClient<T>(
    method: string,
    params: Record<string, unknown>,
    opts: { timeoutMs?: number; signal?: AbortSignal; requiredCapability?: string },
  ): Promise<T>;
}

export interface DaemonWorkPresenceDeps {
  uiBridge(): WorkPresenceUiBridge;
  ipc(): WorkPresenceIpc | null;
  enabled(): boolean;
  newId?: () => string;
}

const REPLY_OUTCOMES: readonly string[] = ["ready", "cannot-move", "gated"];

function replyOutcome(raw: unknown): WorkTargetOutcome {
  if (typeof raw === "object" && raw !== null) {
    const { outcome } = raw as { outcome?: unknown };
    if (typeof outcome === "string" && REPLY_OUTCOMES.includes(outcome)) {
      return outcome as WorkTargetOutcome;
    }
  }
  return "timeout";
}

/**
 * Races `work` against the daemon cap and the turn's Stop; a loss or a rejection is "timeout".
 * Stop only ever shortens the wait.
 */
async function withinCap(work: Promise<unknown>, signal?: AbortSignal): Promise<WorkTargetOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const cap = new Promise<WorkTargetOutcome>((resolve) => {
    timer = setTimeout(() => resolve("timeout"), WORK_PRESENCE_DAEMON_CAP_MS);
    onAbort = () => resolve("timeout");
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work.then(replyOutcome, (): WorkTargetOutcome => "timeout"), cap]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

export function createDaemonWorkPresence(deps: DaemonWorkPresenceDeps): WorkPresencePort {
  const newId = deps.newId ?? randomUUID;
  const ipcAttached = (): boolean =>
    deps.ipc()?.hasReverseRpcClient(WORK_PRESENCE_CAPABILITY) === true;
  return {
    canShow(): boolean {
      try {
        return deps.enabled() && (deps.uiBridge().onWorkTarget !== undefined || ipcAttached());
      } catch {
        return false;
      }
    },
    async show(req: WorkTargetRequest, opts): Promise<WorkTargetOutcome> {
      try {
        // Stopped already: she is not sent anywhere.
        if (!deps.enabled() || opts.away || opts.signal?.aborted) return "gated";
        // Rebuilt through the strict parser: only known geometry keys survive, bad geometry stops.
        const target: WorkTarget | null = parseWorkTarget({ ...req, targetId: newId() });
        if (!target) return "gated";
        const onWorkTarget = deps.uiBridge().onWorkTarget;
        if (onWorkTarget) {
          return await withinCap(
            Promise.resolve().then(() => onWorkTarget(target)),
            opts.signal,
          );
        }
        const ipc = deps.ipc();
        if (ipc && ipcAttached()) {
          return await withinCap(
            ipc.callClient<unknown>(
              "ui.workTarget",
              { ...target },
              {
                timeoutMs: WORK_PRESENCE_DAEMON_CAP_MS,
                requiredCapability: WORK_PRESENCE_CAPABILITY,
                ...(opts.signal ? { signal: opts.signal } : {}),
              },
            ),
            opts.signal,
          );
        }
        return "no-app";
      } catch {
        return "timeout";
      }
    },
  };
}

/** Thin adapter for the runtime: reads the setting on every call, since it can change live. */
export function daemonWorkPresence(
  uiBridge: WorkPresenceUiBridge,
  ipc: () => WorkPresenceIpc | null,
  config: { readonly value: { goWhereSheWorks?: boolean } },
): WorkPresencePort {
  return createDaemonWorkPresence({
    uiBridge: () => uiBridge,
    ipc,
    enabled: () => config.value.goWhereSheWorks !== false,
  });
}
