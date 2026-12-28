/**
 * `astra repairs [--json]` and `astra repair stop|retry <target>`, against a fake client:
 * no daemon, no wall time.
 */
import { describe, expect, it } from "vitest";
import { REPAIR_STILL_WAITING_LINE, runCli } from "../src/cli/index.ts";
import { FakeRepairClock } from "../src/core/selfRepair/clock.ts";
import {
  REPAIR_CALL_DEADLINE_MS,
  REPAIR_GLANCE_MS,
  REPAIR_RETRY_DEADLINE_MS,
  REPAIR_SLOW_NOTE_MS,
} from "../src/core/selfRepair/deadline.ts";
import type { AstraDaemon } from "../src/daemon/runtime.ts";
import type { DaemonIpcClient } from "../src/daemon/ipcServer.ts";
import type { RepairJob } from "../src/core/selfRepair/journal.ts";
import { summaryRow } from "../src/core/selfRepair/report.ts";

const at = (h: number, m: number): number => new Date(2026, 11, 13, h, m).getTime();
const NOW = at(18, 0);

type ListedJob = RepairJob & { label: string };

function job(over: Partial<ListedJob> = {}): ListedJob {
  const attempt = (n: number): RepairJob["attempts"][number] =>
    ({
      n,
      fix: "rebuild",
      result: "verified",
      startedAt: at(14, 0),
      endedAt: at(14, 1),
      waitMs: 0,
      verify: null,
    }) as unknown as RepairJob["attempts"][number];
  return {
    id: "j1",
    target: "hearing:desktop",
    label: "Hearing (desktop app)",
    signature: { errorClass: "crash" } as unknown as RepairJob["signature"],
    hintKind: "crash",
    host: "desktop",
    startedAt: at(14, 0),
    endedAt: at(14, 2),
    attempts: [attempt(1), attempt(2)],
    outcome: "fixed",
    fixThatWorked: "rebuild",
    ...over,
  } as ListedJob;
}

type ListResult = {
  jobs: ListedJob[];
  enabled: boolean;
  safeMode: boolean;
  maxAttempts: number;
  historyUnreadable?: boolean;
};

function rig(list: Partial<ListResult> = {}, failWith?: string) {
  const calls: { method: string; params: unknown }[] = [];
  const client = {
    connect: async () => undefined,
    close: async () => undefined,
    call: async (method: string, params?: unknown) => {
      calls.push({ method, params });
      if (failWith !== undefined && method !== "repair.list") throw new Error(failWith);
      if (method === "repair.list") {
        return { jobs: [], enabled: true, safeMode: false, maxAttempts: 10, ...list };
      }
      return { ok: true };
    },
  } as unknown as DaemonIpcClient;
  const run = async (args: string[]): Promise<{ code: number; out: string; err: string }> => {
    let out = "";
    let err = "";
    const code = await runCli(args, {
      stdout: { write: (s: string) => void (out += s) },
      stderr: { write: (s: string) => void (err += s) },
      createClient: () => client,
      now: () => NOW,
    });
    return { code, out, err };
  };
  return { calls, run };
}

describe("astra repairs", () => {
  it("prints one summary row per job, in the order the daemon gave (newest first)", async () => {
    const newer = job({ id: "n", label: "Brain", target: "brain", endedAt: at(16, 0) });
    const older = job({
      id: "o",
      outcome: "cancelled",
      fixThatWorked: null,
    });
    const r = rig({ jobs: [newer, older] });
    const { code, out } = await r.run(["repairs"]);
    expect(code).toBe(0);
    expect(out).toBe(
      `${summaryRow(newer, "Brain", NOW, 10)}\n${summaryRow(older, "Hearing (desktop app)", NOW, 10)}\n`,
    );
    expect(out).toContain("Brain: fixed at 16:00, 2 tries");
    expect(out).toContain("Hearing (desktop app): stopped at 14:02 after 2 tries");
  });

  it("uses the daemon's maxAttempts for a running job", async () => {
    const running = job({ outcome: null, endedAt: null });
    const { out } = await rig({ jobs: [running], maxAttempts: 7 }).run(["repairs"]);
    expect(out).toBe("Hearing (desktop app): repairing, try 2 of 7\n");
  });

  it("--json prints what repair.list returned", async () => {
    const result = {
      jobs: [job()],
      enabled: true,
      safeMode: false,
      maxAttempts: 4,
    };
    const { code, out } = await rig(result).run(["repairs", "--json"]);
    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual(JSON.parse(JSON.stringify(result)));
  });

  it("says so when nothing has needed repairing", async () => {
    const { code, out } = await rig().run(["repairs"]);
    expect(code).toBe(0);
    expect(out).toBe("Nothing has needed repairing.\n");
  });

  it("with a log that could not be read, says so instead of nothing needed repairing (Minor 5)", async () => {
    const { out } = await rig({ historyUnreadable: true }).run(["repairs"]);
    expect(out).toBe(
      "Her repair log could not be read, so until she restarts she won't try a fix that uses the graphics card.\n",
    );
  });

  it("when switched off, prints the jobs then the off line", async () => {
    const j = job();
    const { out } = await rig({ jobs: [j], enabled: false }).run(["repairs"]);
    expect(out).toBe(
      `${summaryRow(j, j.label, NOW, 10)}\nSelf-repair is off. Turn it on in Settings.\n`,
    );
  });

  it("in safe mode, adds the paused line", async () => {
    const { out } = await rig({ enabled: false, safeMode: true }).run(["repairs"]);
    expect(out).toBe(
      "Nothing has needed repairing.\nSelf-repair is off. Turn it on in Settings.\nRepairs are paused in safe mode.\n",
    );
    const on = await rig({ safeMode: true }).run(["repairs"]);
    expect(on.out).toBe("Nothing has needed repairing.\nRepairs are paused in safe mode.\n");
  });
});

describe("astra repair stop|retry", () => {
  it.each([
    ["stop", "repair.stop"],
    ["retry", "repair.retry"],
  ])("%s calls %s with the target", async (verb, method) => {
    for (const target of ["brain", "voice:daemon", "hearing:daemon", "mcp:files"]) {
      const r = rig();
      const { code } = await r.run(["repair", verb, target]);
      expect(code).toBe(0);
      expect(r.calls.filter((c) => c.method === method)).toEqual([{ method, params: { target } }]);
    }
  });

  it("refuses an unknown target without any RPC, listing the accepted forms", async () => {
    for (const target of ["nope", "mcp:", "tool:web_search", "voice"]) {
      const r = rig();
      const { code, err } = await r.run(["repair", "stop", target]);
      expect(code).toBe(1);
      expect(err).toContain("brain");
      expect(err).toContain("mcp:<id>");
      expect(r.calls).toEqual([]);
    }
    const r = rig();
    expect((await r.run(["repair", "retry"])).code).toBe(1);
    expect((await r.run(["repair", "fix", "brain"])).code).toBe(1);
    expect(r.calls).toEqual([]);
  });

  it("says plainly that the desktop app repairs its own parts, and how he can stop or retry them", async () => {
    const labels: Record<string, string> = {
      "voice:desktop": "Voice (desktop app)",
      "hearing:desktop": "Hearing (desktop app)",
    };
    for (const verb of ["stop", "retry"]) {
      for (const target of ["voice:desktop", "hearing:desktop"]) {
        const r = rig();
        const { code, err } = await r.run(["repair", verb, target]);
        expect(code).toBe(1);
        // No control "there" exists: the message names only what really works (I4).
        expect(err).toBe(
          `${labels[target]} is repaired by the desktop app. To stop it, turn it off in Settings → Rules & checks → Self-repair (it stops within a minute); to try again, restart the desktop app.\n`,
        );
        expect(err).not.toMatch(/there\.$/m);
        expect(r.calls).toEqual([]);
      }
    }
  });

  it("prints the daemon's own error as is, with a non-zero exit", async () => {
    const r = rig({}, "Self-repair is turned off in settings.");
    const { code, err } = await r.run(["repair", "retry", "brain"]);
    expect(code).toBe(1);
    expect(err).toBe("Self-repair is turned off in settings.\n");
  });
});

describe("when her daemon does not answer", () => {
  /** A daemon that takes the connection and never answers a repair call. */
  function silentRig() {
    const clock = new FakeRepairClock(NOW);
    const asked: string[] = [];
    const client = {
      connect: async () => undefined,
      close: async () => undefined,
      call: (method: string) => {
        if (!method.startsWith("repair.")) return Promise.resolve({ ok: true });
        asked.push(method);
        return new Promise(() => undefined);
      },
    } as unknown as DaemonIpcClient;
    let out = "";
    let err = "";
    let code: number | undefined;
    const start = async (args: string[]): Promise<void> => {
      void runCli(args, {
        stdout: { write: (s: string) => void (out += s) },
        stderr: { write: (s: string) => void (err += s) },
        createClient: () => client,
        now: () => NOW,
        repairClock: clock,
      }).then((c) => (code = c));
      // Until the call is out: its deadline is then on the clock.
      for (let turn = 0; asked.length === 0; turn += 1) {
        if (turn > 1_000) throw new Error("the command never asked her daemon");
        await new Promise<void>((done) => setImmediate(done));
      }
    };
    return {
      clock,
      asked,
      start,
      out: () => out,
      err: () => err,
      code: () => code,
    };
  }

  it("astra repairs says it is still waiting, then gives up at its deadline with a non-zero exit", async () => {
    const r = silentRig();
    await r.start(["repairs"]);
    await r.clock.advance(REPAIR_SLOW_NOTE_MS - 1);
    expect(r.err()).toBe("");
    await r.clock.advance(1);
    expect(r.err()).toBe(REPAIR_STILL_WAITING_LINE);
    await r.clock.advance(REPAIR_CALL_DEADLINE_MS - REPAIR_SLOW_NOTE_MS - 1);
    expect(r.code()).toBeUndefined();
    await r.clock.advance(1);
    await new Promise<void>((done) => setImmediate(done));
    expect(r.code()).toBe(1);
    expect(r.out()).toBe("");
    expect(r.err()).toBe(
      `${REPAIR_STILL_WAITING_LINE}Her daemon did not answer within 15 s. Her repair log could not be read. Try again; if this goes on, run astra status.\n`,
    );
    expect(r.asked).toEqual(["repair.list"]);
    expect(r.clock.pendingSleeps()).toBe(0);
  });

  it("astra repair retry waits longer, then says it is not known whether she took it", async () => {
    const r = silentRig();
    await r.start(["repair", "retry", "brain"]);
    await r.clock.advance(REPAIR_RETRY_DEADLINE_MS - 1);
    expect(r.code()).toBeUndefined();
    await r.clock.advance(1);
    await new Promise<void>((done) => setImmediate(done));
    expect(r.code()).toBe(1);
    expect(r.out()).toBe("");
    expect(r.err()).toBe(
      `${REPAIR_STILL_WAITING_LINE}Her daemon did not answer within 60 s. It is not known whether it is trying brain again: run astra repairs to see.\n`,
    );
    expect(r.asked).toEqual(["repair.retry"]);
  });

  it("astra repair stop gives up at the call's deadline", async () => {
    const r = silentRig();
    await r.start(["repair", "stop", "brain"]);
    await r.clock.advance(REPAIR_CALL_DEADLINE_MS);
    await new Promise<void>((done) => setImmediate(done));
    expect(r.code()).toBe(1);
    expect(r.err()).toBe(
      `${REPAIR_STILL_WAITING_LINE}Her daemon did not answer within 15 s. It is not known whether it stopped repairing brain: run astra repairs to see.\n`,
    );
  });

  /** Lets queued work run until `done()` holds; bounded, so a test fails rather than spins. */
  async function until(done: () => boolean, what: string): Promise<void> {
    for (let turn = 0; !done(); turn += 1) {
      if (turn > 1_000) throw new Error(what);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  it("in a terminal, a recovery-key reminder her daemon never answers holds the command up only for a glance", async () => {
    const clock = new FakeRepairClock(NOW);
    const asked: string[] = [];
    const client = {
      connect: async () => undefined,
      close: async () => undefined,
      call: (method: string) => {
        asked.push(method);
        return new Promise(() => undefined);
      },
    } as unknown as DaemonIpcClient;
    let err = "";
    let code: number | undefined;
    void runCli(["repairs"], {
      stdout: { write: () => undefined },
      stderr: { write: (s: string) => void (err += s), isTTY: true },
      createClient: () => client,
      now: () => NOW,
      repairClock: clock,
    }).then((c) => (code = c));
    await until(() => asked.length > 0, "the reminder never asked");
    expect(asked).toEqual(["recoveryKey.status"]);
    await clock.advance(REPAIR_GLANCE_MS);
    await until(() => asked.length > 1, "the repair call never went out");
    expect(asked).toEqual(["recoveryKey.status", "repair.list"]);
    await clock.advance(REPAIR_CALL_DEADLINE_MS);
    await until(() => code !== undefined, "the command never ended");
    expect(code).toBe(1);
    expect(err).toContain("Her daemon did not answer within 15 s.");
  });

  it("run on its own (--standalone), a repair call that never answers gives up at its deadline too", async () => {
    const clock = new FakeRepairClock(NOW);
    let stopped = false;
    const daemon = {
      start: async () => undefined,
      stop: async () => {
        stopped = true;
      },
      hasSavedUserData: () => false,
      getEncryptedStore: () => null,
      getRegisteredRpcHandler: () => () => new Promise(() => undefined),
    } as unknown as AstraDaemon;
    let err = "";
    let code: number | undefined;
    void runCli(["repairs", "--standalone"], {
      stdout: { write: () => undefined },
      stderr: { write: (s: string) => void (err += s) },
      createDaemon: () => daemon,
      now: () => NOW,
      repairClock: clock,
    }).then((c) => (code = c));
    await until(() => clock.pendingSleeps() > 0, "the call never went out");
    await clock.advance(REPAIR_CALL_DEADLINE_MS - 1);
    expect(code).toBeUndefined();
    await clock.advance(1);
    await until(() => code !== undefined, "the command never ended");
    expect(code).toBe(1);
    expect(err).toContain("Her daemon did not answer within 15 s.");
    expect(stopped).toBe(true);
  });

  it("an answer before the slow mark prints no waiting line", async () => {
    const r = rig();
    const { code, err } = await r.run(["repairs"]);
    expect(code).toBe(0);
    expect(err).not.toContain(REPAIR_STILL_WAITING_LINE);
  });
});
