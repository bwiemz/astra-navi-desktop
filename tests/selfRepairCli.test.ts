/**
 * `astra repairs [--json]` and `astra repair stop|retry <target>`, against a fake client:
 * no daemon, no wall time.
 */
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli/index.ts";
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
          `${labels[target]} is repaired by the desktop app. To stop it, turn off Settings → Self-repair (it stops within a minute); to try again, restart the desktop app.\n`,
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
