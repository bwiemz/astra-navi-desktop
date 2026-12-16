/**
 * The soak's kill (phase 10 slice 2): this run's own llama-server killed before a loop's chat,
 * waited out until it is gone, and the chat after it played turn by turn (R22). Her backend reuses
 * its server until it sees it exit, and a turn has no retry on a refused connection, so the first
 * turn after a kill can fail; that is part of what the kill measures, not the end of the run.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { EveningRig } from "../rig.ts";
import { readOnlyPath } from "./faults.ts";
import { killOwnLlama } from "./ownPids.ts";
import { STEP_CHAT } from "./probes.ts";
import type { SoakReport } from "./report.ts";
import { RunStop, untilGone, type TurnRunner, type WaitDeps } from "./waits.ts";

export type Kill = SoakReport["kills"][number];

/** How long a killed server may take to be gone before the chat goes on anyway. */
export const GONE_LIMIT_MS = 30_000;

/** What a kill needs of `SoakDeps`: the proc tree, this run's pid, the kill and the clock. */
export interface KillDeps extends Pick<WaitDeps, "now" | "until"> {
  procDir: string;
  selfPid: number;
  kill?: (pid: number) => void;
}

/**
 * Kills this run's own brain server (`brainModel` tells it from a vision sidecar, M10) and waits
 * until its /proc entry is gone: reaped, so her backend has seen it exit and starts a new one for
 * the next turn instead of reusing it.
 */
export async function killAndWait(
  loop: number,
  deps: KillDeps,
  brainModel: string | null,
): Promise<{ kill: Kill; killedAt: number }> {
  const { pid, why } = await killOwnLlama(
    deps.procDir,
    deps.selfPid,
    deps.kill ?? ((target) => process.kill(target, "SIGKILL")),
    brainModel,
  );
  const killedAt = deps.now();
  const gone = (): boolean => !existsSync(join(deps.procDir, String(pid)));
  const goneMs = pid === null ? null : await untilGone(gone, deps, GONE_LIMIT_MS);
  return {
    kill: { loop, pid, skipped: why, goneMs, recoveredMs: null, failedTurns: [] },
    killedAt,
  };
}

/**
 * The chat step after a kill, turn by turn, in `runStep`'s own order (the step has no waits), each
 * turn through the loop's runner. A turn that fails (it reached the server going down) is counted
 * on the kill and closed in the ledger with no reply, so the score reads the turns after it as
 * their own; the next turn goes on. Recovered at the first turn that completes. A cut, a pause or
 * the run's end is the loop's own stop, and a write the sandbox refused ends the run: neither is a
 * turn lost to the kill, so both pass up.
 */
export async function chatAfterKill(
  running: Pick<EveningRig, "ledger" | "perform" | "snapshot">,
  kill: Kill,
  sinceKill: () => number,
  runTurn: TurnRunner,
): Promise<void> {
  const { ledger } = running;
  ledger.step(STEP_CHAT.id);
  for (const [turn, action] of STEP_CHAT.actions.entries()) {
    const since = ledger.mark();
    try {
      await runTurn(`chat turn ${turn} after the kill`, () => running.perform(action));
      kill.recoveredMs ??= sinceKill();
    } catch (error) {
      // A write the sandbox refused is no turn lost to the kill: it ends the run (R32, R35 N4).
      if (error instanceof RunStop || readOnlyPath(error) !== null) throw error;
      kill.failedTurns.push({
        turn,
        error: error instanceof Error ? error.message : String(error),
      });
      const start = ledger.events.slice(since).find((event) => event.type === "turn-start");
      if (start?.type === "turn-start") {
        ledger.record({ type: "turn-end", turnId: start.turnId, reply: "" });
      }
      await running.snapshot();
    }
  }
  await running.snapshot();
}
