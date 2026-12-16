/**
 * 8B-3b: desktop main keeps each card item's absolute path and approved build root to itself. The
 * window gets an opaque jump id for it, asks by id whether it can be opened now, and opens by id.
 */
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { AstraBridgeWsClient } from "../ide-bridge/vscode/src/bridgeClient.ts";
import { guarded } from "../src/core/agentTools.ts";
import { IdeBridgeServer } from "../src/core/ideBridge.ts";
import { TOOLS } from "../src/core/permissions.ts";
import { toStationEvent } from "../src/core/reach.ts";
import {
  COULD_NOT_OPEN,
  DetailJumps,
  relayBrainEvent,
  shownItem,
  UNKNOWN_JUMP,
} from "../src/main/detailJumps.ts";
import type { BrainEvent, DetailItem } from "../src/shared/ipc.ts";
import { expectNoThrownErrors, scriptedBrain } from "./helpers/scriptedBrain.ts";

const OUTSIDE_ROOTS = "Refused opening file outside the approved workspace.";
const VSCODE = { ide: "vscode" };

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  expectNoThrownErrors();
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function tempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "astra-jumps-")));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeSource(file: string): Promise<void> {
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, "// a source file\n", "utf8");
}

/** A real bridge as the app starts it: her own folder is its only allowed root. */
async function startBridge(dir: string, own: string): Promise<IdeBridgeServer> {
  await mkdir(own, { recursive: true });
  const bridge = new IdeBridgeServer({
    port: 0,
    stateFilePath: join(dir, "ide-bridge.json"),
    allowedWorkspaces: [own],
  });
  await bridge.start();
  cleanups.push(() => bridge.stop());
  return bridge;
}

function nextClientsChange(bridge: IdeBridgeServer): Promise<void> {
  return new Promise((resolve) => {
    const stop = bridge.onClientsChanged(() => {
      stop();
      resolve();
    });
  });
}

interface FakeIde {
  /** Every `ide/openLocation` request it received, exactly as sent. */
  opened: Array<Record<string, unknown>>;
  /** When set, the file its replies name instead of the one it was asked to open. */
  replyFile: { value: string | null };
  /** Disconnects; resolves once the bridge has let the session go. */
  disconnect(): Promise<void>;
}

/** A connected IDE whose hello names these folders; resolves once the bridge has welcomed it. */
async function connectIde(
  bridge: IdeBridgeServer,
  dir: string,
  workspaces: string[],
  capabilities: string[] = ["openLocation"],
): Promise<FakeIde> {
  const opened: Array<Record<string, unknown>> = [];
  const replyFile: { value: string | null } = { value: null };
  let welcomed: () => void = () => undefined;
  const welcome = new Promise<void>((resolve) => {
    welcomed = resolve;
  });
  const client = new AstraBridgeWsClient({
    getStateFileOverride: () => join(dir, "ide-bridge.json"),
    getReconnectMs: () => 200,
    getHelloPayload: () => ({
      clientId: `ide-${capabilities.join("-")}`,
      ide: "vscode",
      protocolVersion: 1,
      workspaces,
      capabilities,
    }),
    callbacks: {
      onStateChange: () => undefined,
      onWelcome: () => welcomed(),
      onLog: () => undefined,
      onRpcRequest: async (method, params) => {
        if (method !== "ide/openLocation") throw new Error(`Unexpected RPC ${method}`);
        opened.push(params);
        return {
          ok: true,
          file: replyFile.value ?? params["file"],
          line: params["line"],
          column: params["column"],
        };
      },
    },
  });
  cleanups.push(() => client.dispose());
  await client.connect();
  await welcome;
  return {
    opened,
    replyFile,
    disconnect: async () => {
      const gone = nextClientsChange(bridge);
      client.dispose();
      await gone;
    },
  };
}

const TEXT = "error C2065: 'Foo': undeclared identifier";

function item(openPath: string | undefined, extra: Partial<DetailItem> = {}): DetailItem {
  return {
    source: "build",
    file: "src/a.cpp",
    line: 12,
    column: 4,
    text: TEXT,
    severity: "error",
    ...(openPath === undefined ? {} : { openPath }),
    ...extra,
  };
}

/** The jump id of each shown item, which must all have one. */
function idsOf(shown: readonly DetailItem[]): string[] {
  return shown.map((one, at) => {
    if (typeof one.jumpId !== "string") throw new Error(`item ${at} has no jump id`);
    return one.jumpId;
  });
}

function idOf(shown: readonly DetailItem[]): string {
  const [id] = idsOf(shown);
  if (id === undefined) throw new Error("nothing was shown");
  return id;
}

/** `console.warn`, silenced and watched for the rest of this test. */
function watchWarn(): MockInstance<typeof console.warn> {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  cleanups.push(() => warn.mockRestore());
  return warn;
}

/** Warned once: the fixed line and the error's name, with no path in either (not `path`). */
function expectWarnedOnce(
  warn: MockInstance<typeof console.warn>,
  line: string,
  path: string,
): void {
  expect(warn.mock.calls).toEqual([[line, "Error"]]);
  expect(JSON.stringify(warn.mock.calls)).not.toContain(path);
  for (const arg of warn.mock.calls.flat()) {
    expect(String(arg)).not.toMatch(/(?:^|[\s"'(])(?:\/|[A-Za-z]:[\\/])/);
  }
}

type DetailEvent = Extract<BrainEvent, { type: "detail" }>;
const isDetail = (event: BrainEvent): event is DetailEvent => event.type === "detail";

describe("desktop main keeps the paths and opens by id (8B-3b)", () => {
  it("the window gets no absolute path", async () => {
    const dir = await tempDir();
    const own = join(dir, "her-workspace");
    const file = join(own, "src", "a.cpp");
    await writeSource(file);
    const bridge = await startBridge(dir, own);
    const jumps = new DetailJumps({ bridge: () => bridge, approvedRoots: () => [own] });

    const shown = await jumps.issue([
      item(file, { root: own }),
      // Nothing to open: no jump id.
      { source: "tests", text: "expected 4, got 5" },
    ]);

    expect(shown).toEqual([
      {
        source: "build",
        file: "src/a.cpp",
        line: 12,
        column: 4,
        text: TEXT,
        severity: "error",
        jumpId: expect.any(String),
      },
      { source: "tests", text: "expected 4, got 5" },
    ]);
    expect(JSON.stringify(shown)).not.toContain(dir);
  });

  it("shownItem passes code, resolved, offerId and storyId, and still drops openPath and root", () => {
    const shown = shownItem({
      source: "build",
      text: "t",
      code: "C2065",
      resolved: true,
      offerId: "o1",
      storyId: "s1",
      openPath: "/abs/a.cpp",
      root: "/abs",
    });
    expect(shown).toEqual({
      source: "build",
      text: "t",
      code: "C2065",
      resolved: true,
      offerId: "o1",
      storyId: "s1",
    });
  });

  it("an unknown id is refused", async () => {
    const dir = await tempDir();
    const own = join(dir, "her-workspace");
    const file = join(own, "src", "a.cpp");
    await writeSource(file);
    const bridge = await startBridge(dir, own);
    const ide = await connectIde(bridge, dir, [own]);
    const jumps = new DetailJumps({ bridge: () => bridge, approvedRoots: () => [] });

    expect(jumps.canOpen(["no-such-id"])).toEqual({ "no-such-id": null });
    expect(await jumps.open("no-such-id")).toEqual({ ok: false, reason: UNKNOWN_JUMP });

    // An id an item arrives with is not one main issued.
    const shown = await jumps.issue([item(file, { jumpId: "forged" })]);
    expect(idOf(shown)).not.toBe("forged");
    expect(jumps.canOpen(["forged"])).toEqual({ forged: null });
    expect(await jumps.open("forged")).toEqual({ ok: false, reason: UNKNOWN_JUMP });
    expect(ide.opened).toEqual([]);
  });

  it("can-open follows the editor", async () => {
    const dir = await tempDir();
    const own = join(dir, "her-workspace");
    const file = join(own, "src", "a.cpp");
    await writeSource(file);
    const bridge = await startBridge(dir, own);
    const jumps = new DetailJumps({ bridge: () => bridge, approvedRoots: () => [] });
    const id = idOf(await jumps.issue([item(file)]));

    expect(jumps.canOpen([id])).toEqual({ [id]: null });
    const ide = await connectIde(bridge, dir, [own]);
    expect(jumps.canOpen([id])).toEqual({ [id]: VSCODE });
    await ide.disconnect();
    expect(jumps.canOpen([id])).toEqual({ [id]: null });
    await connectIde(bridge, dir, [own], ["diagnostics"]);
    expect(jumps.canOpen([id])).toEqual({ [id]: null });
  });

  it("a removed file answers from memory, then the click refuses in plain words", async () => {
    const dir = await tempDir();
    const own = join(dir, "her-workspace");
    const file = join(own, "src", "a.cpp");
    await writeSource(file);
    const bridge = await startBridge(dir, own);
    const ide = await connectIde(bridge, dir, [own]);
    const jumps = new DetailJumps({ bridge: () => bridge, approvedRoots: () => [] });
    const id = idOf(await jumps.issue([item(file)]));
    expect(jumps.canOpen([id])).toEqual({ [id]: VSCODE });

    await rm(file);
    // Can-open never looks at the disk: it answers from what issuing found (C1).
    expect(jumps.canOpen([id])).toEqual({ [id]: VSCODE });
    const refused = await jumps.open(id);
    // The bridge's words, with the file named as the card shows it, and no stack.
    expect(refused).toEqual({
      ok: false,
      reason: 'File does not exist inside the approved workspace: "src/a.cpp".',
    });
    expect(JSON.stringify(refused)).not.toContain(dir);
    expect(ide.opened).toEqual([]);
  });

  it("a policy throw becomes a plain refusal", async () => {
    const dir = await tempDir();
    const own = join(dir, "her-workspace");
    const file = join(own, "src", "a.cpp");
    await writeSource(file);
    const bridge = await startBridge(dir, own);
    const ide = await connectIde(bridge, dir, [own]);
    const jumps = new DetailJumps({ bridge: () => bridge, approvedRoots: () => [] });
    const id = idOf(await jumps.issue([item(file)]));

    // Her editor says it opened a file outside her folders: openLocation throws.
    ide.replyFile.value = join(dir, "outside", "secret.txt");
    expect(await jumps.open(id)).toEqual({
      ok: false,
      reason: "Refused IDE response referencing a file outside the approved workspace.",
    });
    expect(ide.opened).toHaveLength(1);

    const openLocation = vi.spyOn(bridge, "openLocation");
    // A throw whose words name the item's path names the file as the card shows it.
    openLocation.mockRejectedValueOnce(new Error(`Refused opening "${file}".`));
    expect(await jumps.open(id)).toEqual({ ok: false, reason: 'Refused opening "src/a.cpp".' });
    // Words naming any other path, or carrying a stack, give the plain fallback's words only.
    openLocation.mockRejectedValueOnce(
      new Error(`Refused ${join(dir, "elsewhere")}.\n    at openLocation (ideBridge.ts:1:1)`),
    );
    expect(await jumps.open(id)).toEqual({ ok: false, reason: COULD_NOT_OPEN });
    openLocation.mockRejectedValueOnce("not an Error at all");
    expect(await jumps.open(id)).toEqual({ ok: false, reason: "not an Error at all" });
  });

  it("an approved build root opens, a path outside every root does not", async () => {
    const dir = await tempDir();
    const own = join(dir, "her-workspace");
    const game = join(dir, "projects", "game");
    const inGame = join(game, "Source", "Inv.cpp");
    const elsewhere = join(dir, "elsewhere", "x.cpp");
    await writeSource(inGame);
    await writeSource(elsewhere);
    const link = join(dir, "game-link");
    await symlink(game, link);
    const bridge = await startBridge(dir, own);
    // Outside her folder, so it is a presence folder only: the build-root pick (G30) finds it.
    const ide = await connectIde(bridge, dir, [game]);
    // As he approved it, through a link; and two that are no folder at all, which drop out.
    const jumps = new DetailJumps({
      bridge: () => bridge,
      approvedRoots: () => [link, "relative/game", join(dir, "gone")],
    });

    const [inRoot = "", outside = "", claimed = ""] = idsOf(
      await jumps.issue([
        item(inGame, { root: game }),
        item(elsewhere, { root: game }),
        // An item naming its own folder as its root does not make that folder approved.
        item(elsewhere, { root: join(dir, "elsewhere") }),
      ]),
    );

    expect(jumps.canOpen([inRoot, outside, claimed])).toEqual({
      [inRoot]: VSCODE,
      [outside]: null,
      [claimed]: null,
    });
    expect(await jumps.open(inRoot)).toEqual({ ok: true });
    expect(ide.opened).toEqual([expect.objectContaining({ file: inGame, line: 12, column: 4 })]);
    for (const id of [outside, claimed]) {
      expect(await jumps.open(id)).toEqual({ ok: false, reason: OUTSIDE_ROOTS });
    }
    expect(ide.opened).toHaveLength(1);
  });

  it("a root counts only while it is still approved", async () => {
    const dir = await tempDir();
    const own = join(dir, "her-workspace");
    const game = join(dir, "projects", "game");
    const inGame = join(game, "Source", "Inv.cpp");
    await writeSource(inGame);
    const bridge = await startBridge(dir, own);
    const ide = await connectIde(bridge, dir, [game]);
    const roots = [game];
    const jumps = new DetailJumps({ bridge: () => bridge, approvedRoots: () => roots });
    const id = idOf(await jumps.issue([item(inGame, { root: game })]));
    expect(jumps.canOpen([id])).toEqual({ [id]: VSCODE });

    // He withdraws the project's approval.
    roots.length = 0;
    expect(jumps.canOpen([id])).toEqual({ [id]: null });
    expect(await jumps.open(id)).toEqual({ ok: false, reason: OUTSIDE_ROOTS });
    expect(ide.opened).toEqual([]);

    // Read live: approved again, it counts again.
    roots.push(game);
    expect(jumps.canOpen([id])).toEqual({ [id]: VSCODE });
  });

  it("the oldest ids go past 200", async () => {
    const dir = await tempDir();
    const own = join(dir, "her-workspace");
    const file = join(own, "src", "a.cpp");
    await writeSource(file);
    const bridge = await startBridge(dir, own);
    await connectIde(bridge, dir, [own]);
    const jumps = new DetailJumps({ bridge: () => bridge, approvedRoots: () => [] });

    const first = idsOf(
      await jumps.issue(Array.from({ length: 200 }, (_, n) => item(file, { line: n + 1 }))),
    );
    const latest = idOf(await jumps.issue([item(file, { line: 201 })]));
    const [oldest = "", second = ""] = first;

    expect(new Set([...first, latest]).size).toBe(201);
    expect(jumps.canOpen([oldest, second, latest])).toEqual({
      [oldest]: null,
      [second]: VSCODE,
      [latest]: VSCODE,
    });
    expect(await jumps.open(oldest)).toEqual({ ok: false, reason: UNKNOWN_JUMP });
    expect(await jumps.open(latest)).toEqual({ ok: true });
  });

  it("phone and station never get detail", () => {
    const detail: BrainEvent = {
      type: "detail",
      reply: "r1",
      items: [item("/abs/proj/Source/Inv.cpp", { root: "/abs/proj" })],
      more: 2,
    };
    expect(toStationEvent(detail)).toBeNull();
  });

  it("the voice gets the card at once, the window once its ids are issued", async () => {
    const jumps = new DetailJumps({ bridge: () => null, approvedRoots: () => [] });
    const toWindow: BrainEvent[] = [];
    const send = (shown: BrainEvent): void => {
      toWindow.push(shown);
    };

    // Every other event goes to the window as it is, at once.
    const end: BrainEvent = { type: "reply-end" };
    expect(relayBrainEvent(end, jumps, send)).toBe(end);
    expect(toWindow).toEqual([end]);
    toWindow.length = 0;

    const detail: BrainEvent = {
      type: "detail",
      reply: "r1",
      items: [item("/abs/proj/src/a.cpp", { root: "/abs/proj" })],
      more: 1,
    };
    const stripped = { ...detail, items: [item(undefined)] };
    expect(relayBrainEvent(detail, jumps, send)).toEqual(stripped);
    expect(toWindow).toEqual([]);
    await vi.waitFor(() => expect(toWindow).toHaveLength(1));
    expect(toWindow).toEqual([
      { ...stripped, items: [{ ...item(undefined), jumpId: expect.any(String) }] },
    ]);
  });

  it("a failed issue is logged by name only, and the card goes without jumps", async () => {
    const abs = "/abs/proj/src/a.cpp";
    // Reading the approved roots throws inside issue, which then rejects.
    const jumps = new DetailJumps({
      bridge: () => null,
      approvedRoots: () => {
        throw new Error(`no approved roots for ${abs}`);
      },
    });
    const warn = watchWarn();
    const toWindow: BrainEvent[] = [];
    const detail: BrainEvent = {
      type: "detail",
      reply: "r1",
      items: [item(abs, { root: "/abs/proj" })],
      more: 0,
    };
    const stripped = { ...detail, items: [item(undefined)] };

    expect(relayBrainEvent(detail, jumps, (shown) => toWindow.push(shown))).toEqual(stripped);
    await vi.waitFor(() => expect(toWindow).toHaveLength(1));
    expect(toWindow).toEqual([stripped]);
    expectWarnedOnce(warn, "[detail-jumps] issuing failed; the card goes without jumps:", abs);
  });

  it("a malformed card from the daemon is dropped, logged by its tag alone; other events pass", async () => {
    const abs = "/abs/proj/src/a.cpp";
    const jumps = new DetailJumps({ bridge: () => null, approvedRoots: () => [] });
    const warn = watchWarn();
    const toWindow: BrainEvent[] = [];
    const send = (shown: BrainEvent): void => {
      toWindow.push(shown);
    };
    const malformed: unknown[] = [`${abs}: undeclared`, { 0: item(abs) }, null, undefined, [null]];
    for (const items of malformed) {
      const bad = { type: "detail", reply: "r1", items, more: 0 } as unknown as BrainEvent;
      // Never thrown into the attached fan-out: nothing for the voice, nothing for the window.
      expect(relayBrainEvent(bad, jumps, send)).toBeNull();
    }
    const end: BrainEvent = { type: "reply-end" };
    expect(relayBrainEvent(end, jumps, send)).toBe(end);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(toWindow).toEqual([end]);
    expect(warn.mock.calls).toEqual(
      malformed.map(() => ["[detail-jumps] a malformed card was dropped"]),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain(abs);
  });

  it("a window send that throws is logged by name only", async () => {
    const abs = "/abs/proj/src/a.cpp";
    const jumps = new DetailJumps({ bridge: () => null, approvedRoots: () => [] });
    const warn = watchWarn();
    const detail: BrainEvent = { type: "detail", reply: "r1", items: [item(abs)], more: 0 };

    relayBrainEvent(detail, jumps, () => {
      throw new Error(`could not send ${abs}`);
    });
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    expectWarnedOnce(warn, "[detail-jumps] the card could not reach the window:", abs);
  });

  it("a file check that throws is logged by name only, and gives no jump", async () => {
    const dir = await tempDir();
    const own = join(dir, "her-workspace");
    const file = join(own, "src", "a.cpp");
    await writeSource(file);
    const bridge = await startBridge(dir, own);
    await connectIde(bridge, dir, [own]);
    const jumps = new DetailJumps({ bridge: () => bridge, approvedRoots: () => [] });
    const warn = watchWarn();
    vi.spyOn(bridge, "checkOpenFile").mockRejectedValueOnce(new Error(`broken at ${file}`));

    const broken = idOf(await jumps.issue([item(file)]));
    expect(jumps.canOpen([broken])).toEqual({ [broken]: null });
    // Only that check was broken: the next item is checked as usual.
    const fine = idOf(await jumps.issue([item(file)]));
    expect(jumps.canOpen([fine])).toEqual({ [fine]: VSCODE });
    expectWarnedOnce(warn, "[detail-jumps] a card item's file check threw; it gets no jump:", dir);
  });

  it("a session check that throws is logged by name only, and can-open says no", async () => {
    const dir = await tempDir();
    const own = join(dir, "her-workspace");
    const file = join(own, "src", "a.cpp");
    await writeSource(file);
    const bridge = await startBridge(dir, own);
    await connectIde(bridge, dir, [own]);
    const jumps = new DetailJumps({ bridge: () => bridge, approvedRoots: () => [] });
    const id = idOf(await jumps.issue([item(file)]));
    const warn = watchWarn();
    vi.spyOn(bridge, "openSessionFor").mockImplementationOnce(() => {
      throw new Error(`Refused ${file}.`);
    });

    // Can-open never passes a throw's words on: it just says no.
    expect(jumps.canOpen([id])).toEqual({ [id]: null });
    expect(jumps.canOpen([id])).toEqual({ [id]: VSCODE });
    expectWarnedOnce(warn, "[detail-jumps] can-open's session check threw:", dir);
  });

  it("the turn trace, her voice and the window never get the paths", async () => {
    const dir = await tempDir();
    const root = join(dir, "proj");
    const abs = join(root, "Source", "Inv.cpp");
    const words = `Build failed: Source/Inv.cpp(12): ${TEXT}`;
    const jumps = new DetailJumps({ bridge: () => null, approvedRoots: () => [root] });
    const toWindow: BrainEvent[] = [];
    const toVoice: BrainEvent[] = [];
    const r = await scriptedBrain(dir, {
      budgets: false,
      tools: (functions, host) => {
        const real = functions[TOOLS.calculate];
        // A segment offered no tools is left be.
        if (!real) return functions;
        return {
          ...functions,
          [TOOLS.calculate]: {
            ...real,
            handler: guarded(
              host,
              TOOLS.calculate,
              () => "Looking",
              () => {
                host.noteDetail?.([item(abs, { root })]);
                return Promise.resolve(words);
              },
            ),
          },
        };
      },
      // As desktop main passes each event on: the voice gets what the relay hands back.
      onEmit: (event) => {
        const passed = relayBrainEvent(event, jumps, (shown) => {
          toWindow.push(shown);
        });
        if (passed) toVoice.push(passed);
      },
    });
    r.script.reply = async (prompt) => {
      await prompt.functions[TOOLS.calculate]?.handler({ expression: "1 + 1" });
      prompt.say("[[thinking]] One error, in the inventory code, Captain.");
    };

    r.brain.send("Build it.", { showsCards: true });
    await r.brain.whenIdle();
    await vi.waitFor(() => expect(toWindow.filter(isDetail)).toHaveLength(1));

    // Her voice had the card in the same tick, before the reply ended, as the brain sent it.
    expect(
      toVoice
        .map((event) => event.type)
        .filter((type) => type === "detail" || type === "reply-end"),
    ).toEqual(["detail", "reply-end"]);
    expect(toVoice.find(isDetail)?.items).toEqual([{ ...item(undefined) }]);
    expect(toWindow.find(isDetail)?.items).toEqual([
      { ...item(undefined), jumpId: expect.any(String) },
    ]);
    expect(r.traces).toHaveLength(1);
    for (const seen of [r.traces, toVoice, toWindow]) {
      expect(JSON.stringify(seen)).not.toContain(root);
    }
    await r.brain.dispose();
  });
});

describe("desktop main's two brain-event fan-outs (8B-3b)", () => {
  const main = readFileSync(join(import.meta.dirname, "../src/main/index.ts"), "utf8");

  /** A fan-out as written: from where it starts to its first pass to presence. */
  function fanOut(start: string): string {
    const at = main.indexOf(start);
    expect(at, start).toBeGreaterThan(-1);
    return main.slice(at, main.indexOf("noteTurnForPresence(", at));
  }

  // A revert to sending the brain's event on as it came would hand the window and the voice
  // each card item's absolute path and build root.
  it("both pass every brain event through relayBrainEvent, to the window and to the voice", () => {
    // His marks (8A) go to theseTwo, which strips their paths as cards' are stripped here.
    const relayed = (from: string): RegExp =>
      new RegExp(
        `const passed = relayBrainEvent\\(\\s*${from},\\s*detailJumps,\\s*\\(shown\\) =>\\s*sendToWindow\\("brain:event", shown\\),\\s*theseTwo,?\\s*\\);`,
      );
    const embedded = fanOut("onBrainEvent: (event) => {");
    const attached = fanOut('ev.event === "brain:event"');
    expect(embedded).toMatch(relayed("event"));
    expect(attached).toMatch(relayed("brainEv"));
    for (const body of [embedded, attached]) expect(body).toMatch(/voice\.onBrainEvent\(passed\)/);
    expect([...main.matchAll(/\brelayBrainEvent\(/g)]).toHaveLength(2);
    // Nothing else goes on as it came: what the app itself tells the window is written in place.
    const sentAsIs = [...main.matchAll(/sendToWindow\(\s*"brain:event",\s*([^{\s][^,)]*)/g)];
    // Three: the two fan-outs, and his marks' views once theseTwo has stripped them.
    expect(sentAsIs.map((m) => m[1])).toEqual(["shown", "shown", "shown"]);
    expect(main).toMatch(/toWindow: \(shown\) => sendToWindow\("brain:event", shown\)/);
    const toVoice = [...main.matchAll(/voice\.onBrainEvent\(([^)]*)\)/g)];
    expect(toVoice.map((m) => m[1])).toEqual(["passed", "passed"]);
    // And no other way to the window names the channel.
    const named = [...main.matchAll(/(.{0,24})"brain:event"/g)].map((m) => m[1]?.trim());
    expect(named.every((before) => /sendToWindow\($|ev\.event ===$/.test(before ?? ""))).toBe(true);
  });
});
