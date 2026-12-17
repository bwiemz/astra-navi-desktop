import { describe, expect, it } from "vitest";
import { FakeRepairClock } from "../src/core/selfRepair/clock.ts";
import type { JournalRecord } from "../src/core/selfRepair/journal.ts";
import {
  RepairSupervisor,
  type RepairJournalLike,
  type RepairTarget,
} from "../src/core/selfRepair/supervisor.ts";
import { mcpTargets, syncMcpTargets, type McpHubLike } from "../src/core/selfRepair/targets/mcp.ts";

type ConnectResult = Awaited<ReturnType<McpHubLike["connectServer"]>>;
type Status = ReturnType<McpHubLike["statusFor"]>;

const TOOL = { name: "t" } as unknown as Status["tools"][number];
const DRIFT = { ok: false } as unknown as NonNullable<Status["lockfileDrift"]>;

class FakeHub implements McpHubLike {
  servers = new Map<string, { enabled: boolean }>();
  statuses = new Map<string, Status>();
  connectCalls: { id: string; opts: unknown }[] = [];
  onConnect: (id: string) => ConnectResult = () => ({ ok: true, tools: [TOOL] });

  add(id: string, status: Partial<Status> = {}, enabled = true): void {
    this.servers.set(id, { enabled });
    this.statuses.set(id, { id, connected: true, tools: [TOOL], error: null, ...status });
  }
  setStatus(id: string, status: Partial<Status>): void {
    const old = this.statuses.get(id);
    if (old === undefined) throw new Error("no server");
    this.statuses.set(id, { ...old, ...status });
  }
  listServers(): ReturnType<McpHubLike["listServers"]> {
    return [...this.servers].map(
      ([id, s]) =>
        ({ id, enabled: s.enabled }) as unknown as ReturnType<McpHubLike["listServers"]>[number],
    );
  }
  statusFor(id: string): Status {
    return this.statuses.get(id) ?? { id, connected: false, tools: [], error: "unknown" };
  }
  connectServer: McpHubLike["connectServer"] = (id, opts) => {
    this.connectCalls.push({ id, opts });
    return Promise.resolve(this.onConnect(id));
  };
}

class FakeJournal implements RepairJournalLike {
  records: JournalRecord[] = [];
  append(r: JournalRecord): Promise<void> {
    this.records.push(r);
    return Promise.resolve();
  }
  whenSaved(): Promise<void> {
    return Promise.resolve();
  }
  fixStats(): ReturnType<RepairJournalLike["fixStats"]> {
    return Promise.resolve(new Map());
  }
  barred(): ReturnType<RepairJournalLike["barred"]> {
    return Promise.resolve(new Set());
  }
}

function only(targets: RepairTarget[]): RepairTarget {
  const [t] = targets;
  if (targets.length !== 1 || t === undefined) throw new Error("expected one target");
  return t;
}

function fixById(t: RepairTarget, id: string) {
  const f = t.fixes().find((x) => x.id === id);
  if (f === undefined) throw new Error(`no fix ${id}`);
  return f;
}

/** Bounded: advances the fake clock until the promise settles. */
async function settle<T>(clock: FakeRepairClock, p: Promise<T>, steps = 400): Promise<T> {
  let done = false;
  let value: T | undefined;
  let failure: unknown;
  let failed = false;
  p.then(
    (v) => {
      done = true;
      value = v;
    },
    (e: unknown) => {
      done = true;
      failed = true;
      failure = e;
    },
  );
  for (let i = 0; i < steps && !done; i++) await clock.advance(30_000);
  if (!done) throw new Error("did not settle");
  if (failed) throw failure;
  return value as T;
}

describe("mcpTargets", () => {
  it("makes a target per enabled server and none for a disabled one", () => {
    const hub = new FakeHub();
    hub.add("a");
    hub.add("b", {}, false);
    const targets = mcpTargets(hub, new FakeRepairClock());
    expect(targets.map((t) => t.id)).toEqual([{ kind: "mcp", serverId: "a" }]);
    const t = only(targets);
    expect(t.fixes().map((f) => [f.id, f.gpu, f.restartType])).toEqual([
      ["reconnect", false, true],
      ["reconnect-later", false, true],
    ]);
    expect(t.verifyUsesGpu).toBe(false);
    expect(t.verifyTimeoutMs).toBe(60_000);
  });

  describe("probe", () => {
    it("is off when the server is gone or disabled", async () => {
      const hub = new FakeHub();
      hub.add("a");
      const t = only(mcpTargets(hub, new FakeRepairClock()));
      hub.servers.set("a", { enabled: false });
      expect(await t.probe()).toEqual({ state: "off" });
      hub.servers.delete("a");
      expect(await t.probe()).toEqual({ state: "off" });
    });

    it("is blocked on lockfile drift, never broken", async () => {
      const hub = new FakeHub();
      hub.add("a", { connected: false, error: "auto-reconnect paused", lockfileDrift: DRIFT });
      const t = only(mcpTargets(hub, new FakeRepairClock()));
      expect(await t.probe()).toEqual({ state: "blocked", why: "its tool pins changed" });
    });

    it("is ok while connected", async () => {
      const hub = new FakeHub();
      hub.add("a");
      expect(await only(mcpTargets(hub, new FakeRepairClock())).probe()).toEqual({ state: "ok" });
    });

    it("is broken when auto-reconnect has paused", async () => {
      const hub = new FakeHub();
      hub.add("a", {
        connected: false,
        error: "spawn ENOENT; auto-reconnect paused after 5 tries",
      });
      const p = await only(mcpTargets(hub, new FakeRepairClock())).probe();
      expect(p.state).toBe("broken");
      if (p.state === "broken") {
        expect(p.detail).toContain("auto-reconnect paused");
      }
    });

    it("is ok under 2 minutes disconnected and broken after, and the timer resets on connect", async () => {
      const hub = new FakeHub();
      hub.add("a", { connected: false, error: "closed" });
      const clock = new FakeRepairClock(1_000);
      const t = only(mcpTargets(hub, clock));
      expect((await t.probe()).state).toBe("ok");
      await clock.advance(119_000);
      expect((await t.probe()).state).toBe("ok");
      await clock.advance(2_000);
      expect((await t.probe()).state).toBe("broken");
      hub.setStatus("a", { connected: true, error: null });
      expect((await t.probe()).state).toBe("ok");
      hub.setStatus("a", { connected: false, error: "closed" });
      await clock.advance(10_000);
      expect((await t.probe()).state).toBe("ok");
      await clock.advance(115_000);
      expect((await t.probe()).state).toBe("ok");
      await clock.advance(10_000);
      expect((await t.probe()).state).toBe("broken");
    });
  });

  describe("fixes", () => {
    it("reconnect calls connectServer with fromAutoReconnect and throws on failure", async () => {
      const hub = new FakeHub();
      hub.add("a", { connected: false });
      const t = only(mcpTargets(hub, new FakeRepairClock()));
      const ctl = new AbortController();
      await fixById(t, "reconnect").run(ctl.signal);
      expect(hub.connectCalls).toEqual([{ id: "a", opts: { fromAutoReconnect: true } }]);
      hub.onConnect = () => ({ ok: false, tools: [], error: "spawn failed" });
      await expect(fixById(t, "reconnect").run(ctl.signal)).rejects.toThrow("spawn failed");
      expect(
        hub.connectCalls.every(
          (c) => (c.opts as { fromAutoReconnect?: boolean }).fromAutoReconnect === true,
        ),
      ).toBe(true);
    });

    it("reconnect-later waits 30 s first, and stops if aborted", async () => {
      const hub = new FakeHub();
      hub.add("a", { connected: false });
      const clock = new FakeRepairClock();
      const t = only(mcpTargets(hub, clock));
      const ctl = new AbortController();
      const run = fixById(t, "reconnect-later").run(ctl.signal);
      await clock.advance(29_000);
      expect(hub.connectCalls).toHaveLength(0);
      await clock.advance(1_000);
      await run;
      expect(hub.connectCalls).toHaveLength(1);

      const ctl2 = new AbortController();
      const run2 = fixById(t, "reconnect-later").run(ctl2.signal);
      ctl2.abort();
      await run2;
      expect(hub.connectCalls).toHaveLength(1);
    });

    it("calls onBlocked and throws when the connect reports drift", async () => {
      const hub = new FakeHub();
      hub.add("a", { connected: false });
      hub.onConnect = () => ({ ok: false, tools: [], error: "pins", lockfileDrift: DRIFT });
      const blocked: string[] = [];
      const t = only(mcpTargets(hub, new FakeRepairClock(), { onBlocked: (k) => blocked.push(k) }));
      await expect(fixById(t, "reconnect").run(new AbortController().signal)).rejects.toThrow();
      expect(blocked).toEqual(["mcp:a"]);
    });
  });

  describe("verify", () => {
    it("passes only when connected with tools and still connected after 30 s", async () => {
      const hub = new FakeHub();
      hub.add("a");
      const clock = new FakeRepairClock();
      const t = only(mcpTargets(hub, clock));
      const r = await settle(clock, t.verify(new AbortController().signal));
      expect(r).toEqual({ ok: true, what: "it reconnected and listed its tools" });
    });

    it("fails at once when disconnected or without tools", async () => {
      const hub = new FakeHub();
      hub.add("a", { connected: false });
      const clock = new FakeRepairClock();
      const t = only(mcpTargets(hub, clock));
      const r1 = await t.verify(new AbortController().signal);
      expect(r1.ok).toBe(false);
      expect(r1.detail).toBeTruthy();
      hub.setStatus("a", { connected: true, tools: [] });
      const r2 = await t.verify(new AbortController().signal);
      expect(r2.ok).toBe(false);
    });

    it("fails when it drops during the 30 s", async () => {
      const hub = new FakeHub();
      hub.add("a");
      const clock = new FakeRepairClock();
      const t = only(mcpTargets(hub, clock));
      const p = t.verify(new AbortController().signal);
      await clock.advance(10_000);
      hub.setStatus("a", { connected: false, error: "closed" });
      const r = await settle(clock, p);
      expect(r.ok).toBe(false);
      expect(r.detail).toBeTruthy();
    });
  });
});

function supervisorSetup(hub: FakeHub) {
  const clock = new FakeRepairClock();
  const journal = new FakeJournal();
  const sup = new RepairSupervisor({
    host: "daemon",
    journal,
    clock,
    maxAttempts: () => 10,
    gpuFree: () => true,
  });
  return { clock, journal, sup, hub };
}

describe("MCP targets under a supervisor", () => {
  it("a 10-attempt job calls connectServer at most 10 times", async () => {
    const hub = new FakeHub();
    hub.add("a", { connected: false, error: "auto-reconnect paused" });
    hub.onConnect = () => ({ ok: false, tools: [], error: "still down" });
    const { clock, sup } = supervisorSetup(hub);
    sup.addTarget(only(mcpTargets(hub, clock)));
    const outcome = await settle(
      clock,
      sup.runJob("mcp:a", { target: "mcp:a", errorClass: "exit" }, "tool-failed"),
    );
    expect(outcome).toBe("gave_up");
    expect(hub.connectCalls.length).toBeGreaterThan(0);
    expect(hub.connectCalls.length).toBeLessThanOrEqual(10);
  });

  it("disabling the server mid-job ends it cancelled after a sync", async () => {
    const hub = new FakeHub();
    hub.add("a", { connected: false, error: "auto-reconnect paused" });
    hub.onConnect = () => ({ ok: false, tools: [], error: "still down" });
    const { clock, sup } = supervisorSetup(hub);
    syncMcpTargets(sup, hub, clock);
    const job = sup.runJob("mcp:a", { target: "mcp:a", errorClass: "exit" }, "tool-failed");
    await clock.advance(0);
    hub.servers.set("a", { enabled: false });
    syncMcpTargets(sup, hub, clock);
    expect(await settle(clock, job)).toBe("cancelled");
  });
});

describe("syncMcpTargets", () => {
  function fakeSup() {
    const added: string[] = [];
    const removed: string[] = [];
    return {
      added,
      removed,
      sup: {
        addTarget: (t: RepairTarget): void => {
          added.push(`${t.id.kind === "mcp" ? t.id.serverId : t.id.kind}`);
        },
        removeTarget: (k: string): void => {
          removed.push(k);
        },
      },
    };
  }

  it("adds new enabled servers once and removes gone or disabled ones", () => {
    const hub = new FakeHub();
    hub.add("a");
    hub.add("b");
    const clock = new FakeRepairClock();
    const { sup, added, removed } = fakeSup();
    syncMcpTargets(sup, hub, clock);
    syncMcpTargets(sup, hub, clock);
    expect(added).toEqual(["a", "b"]);
    hub.servers.set("a", { enabled: false });
    hub.servers.delete("b");
    hub.add("c");
    syncMcpTargets(sup, hub, clock);
    expect(removed.sort()).toEqual(["mcp:a", "mcp:b"]);
    expect(added).toEqual(["a", "b", "c"]);
    hub.servers.set("a", { enabled: true });
    syncMcpTargets(sup, hub, clock);
    expect(added).toEqual(["a", "b", "c", "a"]);
  });
});
