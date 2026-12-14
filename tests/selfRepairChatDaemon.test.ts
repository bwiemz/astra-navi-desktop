/**
 * G24, in her daemon: what the self-repair host's chat control offers, and that a retry or a stop
 * asked for in chat runs the same body as `astra repair retry|stop` (the RPCs), with the same
 * journal records, and returns before the job ends. Her host runs on a fake clock.
 */
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ResolvedModel } from "../src/core/models.ts";
import { SealedLog } from "../src/core/sealedFile.ts";
import type { RepairChatControl } from "../src/core/selfRepair/chatControl.ts";
import { GIVE_UP_LIFTS_MS } from "../src/core/selfRepair/supervisor.ts";
import type { JournalRecord } from "../src/core/selfRepair/journal.ts";
import type { EngineForRepair } from "../src/daemon/selfRepairSubsystem.ts";
import {
  cleanUpRigs,
  driveUntil,
  makeRig,
  nextEvent,
  settle,
  type Rig,
} from "./helpers/selfRepairHost.ts";

afterEach(async () => {
  await cleanUpRigs();
  vi.restoreAllMocks();
});

const FILES = { id: "files", name: "Files server" };

class FakeEngine implements EngineForRepair {
  restingForGame = false;
  downloadPaused = false;
  needsGraphicsCard = false;
  readonly calls: string[] = [];
  repairReload(): Promise<void> {
    return Promise.resolve();
  }
  repairVerify(): Promise<boolean> {
    return Promise.resolve(true);
  }
  rehashBrainFile(): Promise<"match" | "mismatch-removed" | "no-pin"> {
    return Promise.resolve("no-pin");
  }
  setRepairOverride(): void {
    this.calls.push("set-override");
  }
  smallerOnDisk(): Promise<ResolvedModel | null> {
    return Promise.resolve(null);
  }
  endRepairOverride(): Promise<void> {
    this.calls.push("end-override");
    return Promise.resolve();
  }
}

function controlOf(rig: Rig): RepairChatControl {
  const control = rig.handle.sink.control;
  if (control === undefined) throw new Error("the host hands her brain no chat control");
  return control;
}

async function readRecords(rig: Rig): Promise<JournalRecord[]> {
  await rig.handle.journal.whenSaved();
  const log = new SealedLog(join(rig.dir, "repairs.jsonl"));
  await log.useEncryptedStore(rig.enc, { readOnly: true });
  return (await log.readAll()) as JournalRecord[];
}

/** A rig whose Files server is paused and never reconnects: its job stays at its first attempt. */
async function stuckRig(options: Parameters<typeof makeRig>[0] = {}): Promise<Rig> {
  const rig = await makeRig({ servers: [FILES], ...options });
  rig.hub.pause("files");
  rig.hub.onConnect = () => new Promise(() => undefined);
  return rig;
}

describe("the parts her chat may name", () => {
  it("none before the host starts or after it stops; his parts by his config's names while it runs", async () => {
    const rig = await makeRig({ servers: [FILES], host: "cli" });
    const control = controlOf(rig);
    expect(control.parts()).toEqual([]);
    await rig.start();
    expect(control.parts().map((p) => [p.key, p.label])).toEqual([
      ["voice:daemon", "Voice (background service)"],
      ["hearing:daemon", "Hearing (background service)"],
      ["mcp:files", "Files server"],
    ]);
    // His config is read live: a server he renames is named his new way.
    await rig.config.update({
      mcp: {
        ...rig.config.value.mcp,
        servers: rig.config.value.mcp.servers.map((s) => ({ ...s, name: "Shared files" })),
      },
    });
    expect(control.parts().find((p) => p.key === "mcp:files")?.label).toBe("Shared files");
    await rig.stop();
    expect(control.parts()).toEqual([]);
  });

  it("her brain while it is hers to repair; none at all while self-repair is off", async () => {
    const rig = await makeRig({ engine: new FakeEngine(), host: "cli" });
    await rig.start();
    expect(
      controlOf(rig)
        .parts()
        .map((p) => p.key),
    ).toContain("brain");
    await rig.config.update({ selfRepair: { enabled: false, maxAttempts: 10 } });
    expect(controlOf(rig).parts()).toEqual([]);
  });

  it("a server he named like her brain is told apart by its id, so it is never taken for her brain", async () => {
    const rig = await makeRig({
      engine: new FakeEngine(),
      servers: [{ id: "brainstorm", name: "Brain" }],
      host: "cli",
    });
    await rig.start();
    const labels = controlOf(rig)
      .parts()
      .map((p) => [p.key, p.label]);
    expect(labels).toContainEqual(["brain", "Brain"]);
    expect(labels).toContainEqual(["mcp:brainstorm", "Brain (brainstorm)"]);
  });

  it("the desktop app's voice and hearing too, only where a desktop app is there to repair them", async () => {
    const app = await makeRig({ host: "app" });
    await app.start();
    expect(
      controlOf(app)
        .parts()
        .map((p) => p.key),
    ).toEqual(["voice:daemon", "hearing:daemon", "voice:desktop", "hearing:desktop"]);
    const cli = await makeRig({ host: "cli" });
    await cli.start();
    expect(
      controlOf(cli)
        .parts()
        .map((p) => p.key),
    ).toEqual(["voice:daemon", "hearing:daemon"]);
    // A desktop app attached to the CLI's daemon repairs its own.
    cli.state.desktopAttached = true;
    expect(
      controlOf(cli)
        .parts()
        .map((p) => p.key),
    ).toContain("voice:desktop");
  });
});

describe("a retry asked for in chat", () => {
  it("returns at once, while the job it started is still running", async () => {
    const rig = await stuckRig();
    // Working at first: the poll finds nothing, and no job runs.
    rig.hub.statuses.set("files", { id: "files", connected: true, tools: [], error: null });
    await rig.start();
    await rig.clock.advance(60_000);
    expect(rig.handle.supervisor.isRunning("mcp:files")).toBe(false);
    rig.hub.pause("files");
    const attempt = nextEvent(rig, (e) => e.phase === "attempt");
    expect(await controlOf(rig).retry("mcp:files")).toEqual({ kind: "retrying" });
    await driveUntil(rig, attempt);
    expect(rig.handle.supervisor.isRunning("mcp:files")).toBe(true);
  });

  it("writes the same journal records as astra repair retry", async () => {
    const viaChat = await makeRig({ servers: [FILES] });
    await viaChat.start();
    expect(await controlOf(viaChat).retry("mcp:files")).toEqual({ kind: "retrying" });
    const viaCli = await makeRig({ servers: [FILES] });
    await viaCli.start();
    await viaCli.rpc("repair.retry", { target: "mcp:files" });
    const shape = (records: JournalRecord[]): string[] =>
      records.map((r) => (r.t === "retry" ? `retry ${r.target}` : r.t));
    await viaChat.clock.advance(1_000);
    await viaCli.clock.advance(1_000);
    expect(shape(await readRecords(viaChat))).toEqual(shape(await readRecords(viaCli)));
    expect(shape(await readRecords(viaChat))).toContain("retry mcp:files");
  });

  it("of a part already being repaired says which attempt it is on, and starts nothing", async () => {
    const rig = await stuckRig();
    await rig.start();
    await driveUntil(
      rig,
      nextEvent(rig, (e) => e.phase === "attempt"),
    );
    const retry = vi.spyOn(rig.handle.supervisor, "retry");
    expect(await controlOf(rig).retry("mcp:files")).toEqual({
      kind: "already",
      attempt: 1,
      maxAttempts: 10,
    });
    expect(retry).not.toHaveBeenCalled();
  });

  it("of her brain ends the work-around first, as the RPC does", async () => {
    const engine = new FakeEngine();
    const rig = await makeRig({ engine });
    await rig.start();
    const order: string[] = [];
    vi.spyOn(rig.handle.supervisor, "retry").mockImplementation(() => {
      order.push("retry");
    });
    vi.spyOn(engine, "endRepairOverride").mockImplementation(() => {
      order.push("end-override");
      return Promise.resolve();
    });
    // Her answer says her next reply tries it: the brain's probe reads how her last turn went.
    expect(await controlOf(rig).retry("brain")).toEqual({ kind: "retrying", brain: true });
    expect(order).toEqual(["end-override", "retry"]);
  });

  it("that does not go through says so, and is logged for him", async () => {
    const rig = await makeRig({ engine: new FakeEngine(), engineHold: true });
    await rig.start();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(rig.handle.supervisor, "retry").mockImplementation(() => {
      throw new Error("the switch to server failed");
    });
    expect(await controlOf(rig).retry("brain")).toEqual({ kind: "failed" });
    expect(warn).toHaveBeenCalled();
  });
});

describe("a stop asked for in chat", () => {
  it("ends the running job, latched like his own stop and never reported", async () => {
    const rig = await stuckRig();
    await rig.start();
    await driveUntil(
      rig,
      nextEvent(rig, (e) => e.phase === "attempt"),
    );
    const cancelled = nextEvent(rig, (e) => e.phase === "cancelled");
    expect(controlOf(rig).stop("mcp:files")).toEqual({ kind: "stopped" });
    await settle(rig, cancelled);
    await rig.handle.whenReported();
    expect(rig.notices).toEqual([]);
    expect(rig.handle.supervisor.isRunning("mcp:files")).toBe(false);
    // Latched: the next poll does not start it again...
    const connects = rig.hub.connects.length;
    await rig.clock.advance(5 * 60_000);
    expect(rig.hub.connects.length).toBe(connects);
    // ...for the six hours her answer names; then a poll that finds it broken repairs it again.
    await rig.clock.advance(GIVE_UP_LIFTS_MS - 5 * 60_000 - 60_000);
    expect(rig.hub.connects.length).toBe(connects);
    const again = nextEvent(rig, (e) => e.phase === "attempt");
    await rig.clock.advance(2 * 60_000);
    await driveUntil(rig, again);
    expect(rig.handle.supervisor.isRunning("mcp:files")).toBe(true);
  });

  it("with nothing running stops nothing", async () => {
    const rig = await makeRig({ servers: [FILES] });
    await rig.start();
    const cancel = vi.spyOn(rig.handle.supervisor, "cancel");
    expect(controlOf(rig).stop("mcp:files")).toEqual({ kind: "not-running" });
    expect(cancel).not.toHaveBeenCalled();
  });
});

describe("what her chat may not do", () => {
  it("anything while self-repair is off or in safe mode, or before her host runs", async () => {
    const rig = await stuckRig();
    expect(await controlOf(rig).retry("mcp:files")).toEqual({ kind: "host-down" });
    await rig.start();
    rig.state.safeMode = true;
    expect(await controlOf(rig).retry("mcp:files")).toEqual({ kind: "safe-mode" });
    expect(controlOf(rig).stop("mcp:files")).toEqual({ kind: "safe-mode" });
    rig.state.safeMode = false;
    await rig.config.update({ selfRepair: { enabled: false, maxAttempts: 10 } });
    expect(await controlOf(rig).retry("mcp:files")).toEqual({ kind: "off" });
    expect(controlOf(rig).stop("mcp:files")).toEqual({ kind: "off" });
    // His settings are never changed from chat.
    expect(rig.config.value.selfRepair.enabled).toBe(false);
  });

  it("the desktop app's voice or hearing, a tool of hers, or a part she does not have", async () => {
    const rig = await makeRig({ servers: [FILES] });
    await rig.start();
    const retry = vi.spyOn(rig.handle.supervisor, "retry");
    const cancel = vi.spyOn(rig.handle.supervisor, "cancel");
    const control = controlOf(rig);
    expect(await control.retry("voice:desktop")).toEqual({ kind: "desktop" });
    expect(control.stop("hearing:desktop")).toEqual({ kind: "desktop" });
    expect(await control.retry("tool:web_search")).toEqual({ kind: "unknown" });
    expect(await control.retry("mcp:not-his")).toEqual({ kind: "unknown" });
    expect(await control.retry("brain")).toEqual({ kind: "unknown" });
    expect(control.stop("../../etc")).toEqual({ kind: "unknown" });
    expect(retry).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  });
});
