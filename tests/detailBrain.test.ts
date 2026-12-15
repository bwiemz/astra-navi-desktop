/**
 * 8B-3b: what a tool read word for word (a compiler's, an IDE's or a test runner's errors) goes to
 * his screen as one card under her reply, and the model is told it is there, so she says what it
 * means instead of reading it out again.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { guarded, type ToolHost } from "../src/core/agentTools.ts";
import type { Brain } from "../src/core/brain.ts";
import { DETAIL_SHOWN_NOTE } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import { capDetail } from "../src/core/detailItems.ts";
import { Initiative, type InitiativeDeps } from "../src/core/initiative.ts";
import { TOOLS } from "../src/core/permissions.ts";
import type { ChatSessionModelFunctions } from "../src/core/toolFunction.ts";
import { BUDGET_WRAP_UP_PROMPT, DEFAULT_TURN_BUDGETS } from "../src/core/turnBudget.ts";
import { AttachedDaemonClient } from "../src/daemon/attachedClient.ts";
import { parseChatSendParams } from "../src/daemon/handlers/chatHoldHandlers.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import type { BrainEvent, DetailItem } from "../src/shared/ipc.ts";
import { resetElectronBus, type IpcMainHandler } from "./helpers/electronStandIn.ts";
import { testLimit } from "./helpers/testLimit.ts";
import {
  expectNoThrownErrors,
  scriptedBrain,
  type Prompted,
  type ScriptedBrain,
} from "./helpers/scriptedBrain.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

afterEach(() => expectNoThrownErrors());

/** What the build tool said, as the model reads it without the note. */
const WORDS = "Build failed: Source/Inv.cpp(142): error C2065: 'Foo': undeclared identifier";
const ABS = "/abs/proj/Source/Inv.cpp";
const ROOT = "/abs/proj";
/** An item's text with no number in it: a note saved from it needs none the turn never held. */
const NAMELESS = "'Gadget': undeclared identifier";

function item(line: number, extra: Partial<DetailItem> = {}): DetailItem {
  return {
    source: "build",
    file: "Source/Inv.cpp",
    line,
    column: 7,
    text: `error C2065: 'Foo${line}': undeclared identifier`,
    severity: "error",
    ...extra,
  };
}

type Run = (host: ToolHost, input: unknown) => string;

/**
 * Each tool in `runs` does `run` instead, through the same gate and record as any tool
 * (`guarded`). Each in `raw` does it with no gate and no record of its own, so the brain writes
 * #183's record for it. A segment offered no tools (an event, a retry after tools ran) is left be.
 */
function standIns(
  runs: Record<string, Run>,
  raw: Record<string, Run> = {},
): (functions: ChatSessionModelFunctions, host: ToolHost) => ChatSessionModelFunctions {
  return (functions, host) => {
    if (Object.keys(functions).length === 0) return functions;
    const out: Record<string, ChatSessionModelFunctions[string]> = { ...functions };
    for (const [name, run] of Object.entries(runs)) {
      const real = functions[name];
      if (!real) throw new Error(`no ${name} tool to stand in for`);
      out[name] = {
        ...real,
        handler: guarded(
          host,
          name,
          () => "Looking",
          (input: unknown) => Promise.resolve(run(host, input)),
        ),
      };
    }
    for (const [name, run] of Object.entries(raw)) {
      const real = functions[name];
      if (!real) throw new Error(`no ${name} tool to stand in for`);
      out[name] = { ...real, handler: (input: unknown) => Promise.resolve(run(host, input)) };
    }
    return out;
  };
}

/** A build tool that notes `items` and says `words`. */
const noting =
  (items: readonly DetailItem[], words = WORDS): Run =>
  (host) => {
    host.noteDetail?.(items);
    return words;
  };

function tool(prompt: Prompted, name: string): (input: unknown) => Promise<string> {
  const found = prompt.functions[name];
  if (!found) throw new Error(`no ${name} tool`);
  return (input) => found.handler(input);
}

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function whenAborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

type DetailEvent = Extract<BrainEvent, { type: "detail" }>;
type PermissionEvent = Extract<BrainEvent, { type: "permission" }>;

const details = (events: readonly BrainEvent[]): DetailEvent[] =>
  events.filter((event): event is DetailEvent => event.type === "detail");

/** The reply id of each segment, in order, from its `status: thinking`. */
const replyIds = (events: readonly BrainEvent[]): (string | undefined)[] =>
  events.flatMap((event) =>
    event.type === "status" && event.state === "thinking" ? [event.reply] : [],
  );

/** The events of segment `n` (0-based): from its `status: thinking` to the next one. */
function segment(events: readonly BrainEvent[], n: number): BrainEvent[] {
  const starts = events.flatMap((event, at) =>
    event.type === "status" && event.state === "thinking" ? [at] : [],
  );
  const from = starts[n];
  if (from === undefined) return [];
  return events.slice(from, starts[n + 1] ?? events.length);
}

/** Only the reply's own events: its start, its text, its card and its end. */
const replyShape = (events: readonly BrainEvent[]): string[] =>
  events
    .filter((event) => ["reply-start", "text", "detail", "reply-end"].includes(event.type))
    .map((event) => event.type);

describe("the brain carries a tool's exact words to the screen", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "aichan-detail-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });

  async function rig(tools: ReturnType<typeof standIns>): Promise<ScriptedBrain> {
    return scriptedBrain(dir, { budgets: false, tools });
  }

  it("items noted in a turn make one detail event before reply-end", async () => {
    const first = [item(1), item(2), item(3)];
    const second = [item(4), item(5), item(6), item(7)];
    const r = await rig(
      standIns({
        [TOOLS.calculate]: (host, input) =>
          noting((input as { expression: string }).expression === "1 + 1" ? first : second)(
            host,
            input,
          ),
      }),
    );
    r.script.reply = async (prompt) => {
      await tool(prompt, TOOLS.calculate)({ expression: "1 + 1" });
      await tool(prompt, TOOLS.calculate)({ expression: "2 + 2" });
      prompt.say("[[thinking]] The build stopped on those, Captain.");
    };
    r.brain.send("Build the game.", { showsCards: true });
    await r.brain.whenIdle();

    const cards = details(r.events);
    expect(cards).toHaveLength(1);
    const [card] = cards;
    expect(card).toEqual({
      type: "detail",
      reply: replyIds(r.events)[0],
      items: [...first, ...second].slice(0, 5),
      more: 2,
    });
    expect(capDetail([...first, ...second])).toEqual({ items: card?.items, more: card?.more });
    expect(card?.reply).toEqual(expect.any(String));
    const at = r.events.indexOf(card as BrainEvent);
    expect(r.events.slice(0, at).some((event) => event.type === "reply-end")).toBe(false);
    expect(r.events.slice(at).some((event) => event.type === "reply-end")).toBe(true);
    await r.brain.dispose();
  });

  it("a turn with no items sends none", async () => {
    const r = await rig(standIns({ [TOOLS.calculate]: () => "1 + 1 = 2" }));
    let seen = "";
    r.script.reply = async (prompt) => {
      seen = await tool(prompt, TOOLS.calculate)({ expression: "1 + 1" });
      prompt.say("[[happy]] It comes to two, Captain.");
    };
    r.brain.send("What is one plus one?", { showsCards: true });
    await r.brain.whenIdle();

    expect(details(r.events)).toEqual([]);
    expect(seen).toBe("1 + 1 = 2");
    await r.brain.dispose();
  });

  it("the note follows the tool's words, only on a desktop turn", async () => {
    const r = await rig(
      standIns({
        [TOOLS.calculate]: noting([item(1)]),
        [TOOLS.weather]: () => "Oslo: 4 degrees, light rain.",
      }),
    );
    const seen: string[] = [];
    r.script.reply = async (prompt) => {
      seen.push(await tool(prompt, TOOLS.calculate)({ expression: "1 + 1" }));
      seen.push(await tool(prompt, TOOLS.weather)({ place: "Oslo" }));
      prompt.say("[[thinking]] One error, and rain in Oslo, Captain.");
    };
    // Typed in the window: a surface that draws the card.
    r.brain.send("Build it, and how is Oslo?", { showsCards: true });
    await r.brain.whenIdle();
    // From the CLI (nothing set) and from the phone: no card is drawn there.
    r.brain.send("Build it again, and Oslo?");
    await r.brain.whenIdle();
    r.brain.send("Once more, and Oslo?", { away: true });
    await r.brain.whenIdle();

    expect(seen).toEqual([
      `${WORDS}\n${DETAIL_SHOWN_NOTE}`,
      // A call that noted nothing has no note.
      "Oslo: 4 degrees, light rain.",
      WORDS,
      "Oslo: 4 degrees, light rain.",
      WORDS,
      "Oslo: 4 degrees, light rain.",
    ]);
    // The card goes out whatever the surface: the surface decides whether to draw it.
    expect(details(r.events)).toHaveLength(3);
    await r.brain.dispose();
  });

  it("the note is the plan's fixed copy", () => {
    expect(DETAIL_SHOWN_NOTE).toBe(
      "(Shown on his screen word for word, with the file and line. Don't repeat it; say what it means.)",
    );
  });

  it("a carded failure still traces failed", async () => {
    const failed = "That failed: the build did not finish.";
    const r = await rig(standIns({ [TOOLS.calculate]: noting([item(1)], failed) }));
    let seen = "";
    r.script.reply = async (prompt) => {
      seen = await tool(prompt, TOOLS.calculate)({ expression: "1 + 1" });
      prompt.say("[[worried]] The build did not finish, Captain.");
    };
    r.brain.send("Build it.", { showsCards: true });
    await r.brain.whenIdle();

    // After the tool's words, never before: "That failed:" is read from the start.
    expect(seen).toBe(`${failed}\n${DETAIL_SHOWN_NOTE}`);
    const call = r.traces[0]?.calls.find((c) => c.tool === TOOLS.calculate);
    expect(call?.outcome).toBe("failed");
    expect(call?.result).toBe(failed);
    await r.brain.dispose();
  });

  it("detail adds to outside text", async () => {
    const r = await rig(
      standIns({
        [TOOLS.calculate]: (host) => {
          host.noteOutsideText();
          host.noteDetail?.([item(1, { text: NAMELESS })]);
          return `Build failed: ${NAMELESS}`;
        },
      }),
    );
    r.script.reply = async (prompt, turn) => {
      if (turn > 1) {
        prompt.say("[[happy]] Noted, Captain.");
        return;
      }
      await tool(prompt, TOOLS.calculate)({ expression: "1 + 1" });
      await tool(prompt, TOOLS.remember)({ kind: "fact", text: NAMELESS });
      prompt.say("[[happy]] Noted, Captain.");
    };
    r.brain.send("Build it, and keep a note of what breaks.", { showsCards: true });
    // Still outside text: a note after it is asked about first.
    await vi.waitFor(
      () => expect(r.events.some((event) => event.type === "permission")).toBe(true),
      { timeout: 4_000 },
    );
    const asked = r.events.find((event): event is PermissionEvent => event.type === "permission");
    if (!asked) throw new Error("no question");
    r.brain.answerPermission(asked.request.id, "allow");
    await r.brain.whenIdle();

    expect(r.traces[0]?.outside).toBe(true);
    expect(r.traces[0]?.tainted).toBe(true);
    const saved = r.memory.all();
    expect(saved).toHaveLength(1);
    expect(saved[0]?.text).toBe(NAMELESS);
    expect(saved[0]?.provenanceClass).not.toBe("owner_direct");
    await r.brain.dispose();
  });

  it("items never become his words", async () => {
    const r = await rig(
      standIns({
        [TOOLS.calculate]: noting([item(1, { text: NAMELESS })], `Build failed: ${NAMELESS}`),
      }),
    );
    let his: readonly string[] = [];
    let turnOwner: string | null = null;
    r.script.reply = async (prompt) => {
      if (prompt.text.includes("What does it mean?")) {
        const host = r.hosts.at(-1);
        his = host?.ownerWords?.() ?? [];
        turnOwner = host?.turnOwnerText?.() ?? null;
        prompt.say("[[happy]] A name the compiler does not know, Captain.");
        return;
      }
      await tool(prompt, TOOLS.calculate)({ expression: "1 + 1" });
      prompt.say("[[thinking]] One name it does not know, Captain.");
    };
    r.brain.send("Build it.", { showsCards: true });
    await r.brain.whenIdle();
    r.brain.send("What does it mean?", { showsCards: true });
    await r.brain.whenIdle();

    expect(his.length).toBeGreaterThan(0);
    expect(his.join("\n")).not.toContain("Gadget");
    expect(turnOwner ?? "").not.toContain("Gadget");
    await r.brain.dispose();
  });

  it("the turn trace holds no absolute path", async () => {
    const r = await rig(
      standIns({ [TOOLS.calculate]: noting([item(142, { openPath: ABS, root: ROOT })]) }),
    );
    r.script.reply = async (prompt) => {
      await tool(prompt, TOOLS.calculate)({ expression: "1 + 1" });
      prompt.say("[[thinking]] One error, in the inventory code, Captain.");
    };
    r.brain.send("Build it.", { showsCards: true });
    await r.brain.whenIdle();

    expect(r.traces).toHaveLength(1);
    expect(JSON.stringify(r.traces)).not.toContain(ROOT);
    expect(JSON.stringify(r.brain.getLastTurnReceipts())).not.toContain(ROOT);
    expect(JSON.stringify(r.events.filter((event) => event.type !== "detail"))).not.toContain(ROOT);
    // The card keeps them until desktop main swaps them for a jump id.
    expect(details(r.events)[0]?.items[0]).toMatchObject({ openPath: ABS, root: ROOT });
    await r.brain.dispose();
  });

  it("a build tell's items go on the reply that retells it", async () => {
    const a = item(1, { openPath: ABS, root: ROOT });
    const b = item(2);
    const c = item(3);
    const told: { text: string; options: Parameters<InitiativeDeps["deliver"]>[1] }[] = [];
    const delivered = deferred();
    const initiative = new Initiative({
      deliver: (text, options) => {
        told.push({ text, options });
        delivered.resolve();
      },
      whenFree: () => Promise.resolve(),
      doNotDisturb: () => false,
    });
    initiative.raise({ kind: "alert", text: "A build failed.", requested: true, detail: [a] });
    initiative.raise({ kind: "alert", text: "Another failed.", requested: true, detail: [b, c] });
    await delivered.promise;
    expect(told).toHaveLength(1);
    // Every told event's items, in order, beside the text and never in it.
    expect(told[0]?.options.detail).toEqual([a, b, c]);
    expect(told[0]?.text).not.toContain("undeclared");
    initiative.dispose();

    const r = await rig(standIns({}));
    r.script.reply = (prompt) => prompt.say("[[worried]] Two builds failed, Captain.");
    r.brain.announce(told[0]?.text ?? "", { detail: told[0]?.options.detail ?? [] });
    await r.brain.whenIdle();

    expect(details(r.events)).toEqual([
      { type: "detail", reply: replyIds(r.events)[0], items: [a, b, c], more: 0 },
    ]);
    // An event's turn is no desktop turn: she is not told it is on his screen. The prompt is the
    // text the model reads for it, the event's own words in it (an event's turn calls no tool).
    expect(r.prompts[0]?.text).toContain(told[0]?.text.trim() ?? "");
    expect(r.prompts[0]?.text).not.toContain(DETAIL_SHOWN_NOTE);
    expect(r.prompts[0]?.text).not.toContain("undeclared");
    await r.brain.dispose();
  });

  it("a build tell held for a game keeps its items for when it is told", async () => {
    const a = item(1);
    const told: Parameters<InitiativeDeps["deliver"]>[1][] = [];
    const delivered = deferred();
    const state: { game: string | null } = { game: "Civ" };
    const initiative = new Initiative({
      deliver: (_text, options) => {
        told.push(options);
        delivered.resolve();
      },
      whenFree: () => Promise.resolve(),
      doNotDisturb: () => false,
      inGame: () => state.game,
    });
    initiative.raise({ kind: "alert", text: "A build failed.", requested: false, detail: [a] });
    expect(initiative.heldCount).toBe(1);
    state.game = null;
    initiative.gameEnded("Civ", 30);
    await delivered.promise;
    expect(told[0]?.detail).toEqual([a]);
    initiative.dispose();
  });

  it("chat.send carries showsCards from the wire, and only as true", () => {
    expect(parseChatSendParams({ text: "x", showsCards: "yes" }).showsCards).toBe(false);
    for (const value of ["true", 1, null, false, undefined]) {
      expect(parseChatSendParams({ text: "x", showsCards: value }).showsCards).toBe(false);
    }
    expect(parseChatSendParams({ text: "x" }).showsCards).toBe(false);
    expect(parseChatSendParams({ text: "x", showsCards: true }).showsCards).toBe(true);
  });

  it("the attached desktop puts showsCards on the wire only as true", async () => {
    const client = new AttachedDaemonClient({ createClient: () => ({}) as never });
    const call = vi
      .spyOn(client, "call")
      .mockResolvedValue({ ok: true, taskId: "default", reply: "" });
    await client.sendChat({ text: "hi", showsCards: true });
    await client.sendChat({ text: "hi" });
    expect(call.mock.calls.map(([, params]) => params)).toEqual([
      { text: "hi", showsCards: true },
      { text: "hi" },
    ]);
  });

  it("both window sends say the window draws cards", async () => {
    const bus = resetElectronBus();
    const { registerDesktopIpc } = await import("../src/main/desktopIpc.ts");
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    const typed: { text: string; options: unknown }[] = [];
    const brain = {
      send: (text: string, options: unknown) => {
        typed.push({ text, options });
        return true;
      },
      isDryRunMode: () => false,
    } as unknown as Brain;
    let local: Brain | null = brain;
    const sendChat = vi.fn(() => Promise.resolve({ ok: true, taskId: "default", reply: "" }));
    registerDesktopIpc({
      config,
      fromMainWindow: () => true,
      appState: () => ({}) as never,
      sendPresence: () => undefined,
      resetTyped: () => undefined,
      noteTyped: () => undefined,
      brain: () => local,
      archive: () => null,
      attachedClient: () => ({ sendChat }) as unknown as AttachedDaemonClient,
      voice: {} as never,
      interruptBrain: () => undefined,
      resizeWindow: () => undefined,
      openSettings: () => undefined,
      importModel: async () => undefined,
    });
    const [send] = bus.onHandlers.get("chat:send") ?? [];
    if (!send) throw new Error("chat:send is not registered");
    const fromWindow = { sender: {} } as unknown as Parameters<IpcMainHandler>[0];

    send(fromWindow, "build it");
    expect(typed).toEqual([{ text: "build it", options: { showsCards: true } }]);
    local = null;
    send(fromWindow, "build it");
    expect(sendChat).toHaveBeenCalledWith({ text: "build it", showsCards: true });
  });

  it("the card follows the held text, before reply-end", async () => {
    const r = await rig(standIns({ [TOOLS.calculate]: noting([item(1)]) }));
    r.script.reply = async (prompt) => {
      prompt.say("[[thinking]] Building now. ");
      await tool(prompt, TOOLS.calculate)({ expression: "1 + 1" });
      prompt.say("[[thinking]] One error stopped it, Captain.");
    };
    r.brain.send("Build it.", { showsCards: true });
    await r.brain.whenIdle();

    const first = segment(r.events, 0);
    const shape = replyShape(first);
    expect(shape.filter((type) => type === "detail")).toHaveLength(1);
    // Every word she wrote comes out first, held ones included, then the card, then the end.
    expect(shape.slice(shape.indexOf("detail"))).toEqual(["detail", "reply-end"]);
    const shownBeforeCard = first
      .slice(
        0,
        first.findIndex((event) => event.type === "detail"),
      )
      .flatMap((event) => (event.type === "text" ? [event.delta] : []))
      .join("");
    expect(shownBeforeCard).toContain("One error stopped it");
    await r.brain.dispose();
  });

  it("a cut turn sends no card", async () => {
    const r = await rig(standIns({ [TOOLS.calculate]: noting([item(1)]) }));
    const ready = deferred();
    r.script.reply = async (prompt) => {
      await tool(prompt, TOOLS.calculate)({ expression: "1 + 1" });
      prompt.say("[[thinking]] One error stopped it, Captain.");
      ready.resolve();
      await whenAborted(prompt.signal);
    };
    r.brain.send("Build it.", { showsCards: true });
    await ready.promise;
    r.brain.interrupt();
    await r.brain.whenIdle();

    expect(details(r.events)).toEqual([]);
    await r.brain.dispose();
  });

  it("a correction turn held by #188 and then cut sends no card", async () => {
    const r = await rig(standIns({ [TOOLS.calculate]: noting([item(1)]) }));
    const ready = deferred();
    r.script.reply = async (prompt, turn) => {
      if (turn === 1) {
        // Nothing done behind it, for a plain request: she is sent back in a correction.
        prompt.say("[[happy]] Remembering that now, Captain!");
        return;
      }
      await tool(prompt, TOOLS.calculate)({ expression: "1 + 1" });
      prompt.say("[[thinking]] Saving it now.");
      ready.resolve();
      await whenAborted(prompt.signal);
    };
    r.brain.send("Remember that my sister is called Dana.", { showsCards: true });
    await ready.promise;
    expect(r.prompts[1]?.text).toContain("you did not call the tool for it");
    r.brain.interrupt();
    await r.brain.whenIdle();

    expect(details(r.events)).toEqual([]);
    await r.brain.dispose();
  });

  it("a card-only event turn still opens its reply", async () => {
    const r = await rig(standIns({}));
    // An event gets no empty-reply retry: its card goes out under its own segment.
    r.script.reply = () => undefined;
    r.brain.announce("A build failed.", { detail: [item(1)] });
    await r.brain.whenIdle();

    expect(r.prompts).toHaveLength(1);
    const first = segment(r.events, 0);
    expect(replyShape(first)).toEqual(["reply-start", "detail", "reply-end"]);
    expect(details(first)[0]?.reply).toBe(replyIds(r.events)[0]);
    await r.brain.dispose();
  });

  it("a card-only turn's card goes under her empty-reply retry, the segment the window logs", async () => {
    const r = await rig(standIns({ [TOOLS.calculate]: noting([item(1)]) }));
    r.script.reply = async (prompt, turn) => {
      if (turn === 1) {
        await tool(prompt, TOOLS.calculate)({ expression: "1 + 1" });
        return;
      }
      prompt.say("[[thinking]] One error stopped the build, Captain.");
    };
    r.brain.send("Build it.", { showsCards: true });
    await r.brain.whenIdle();

    // The empty-reply retry still runs after it, in a segment of its own...
    expect(r.prompts).toHaveLength(2);
    expect(r.prompts[1]?.text).toContain("came out empty after running a tool");
    const [first, retry] = replyIds(r.events);
    expect(first).not.toBe(retry);
    // ...and the one card goes out under it, after her words and before its end; none under the first.
    expect(details(segment(r.events, 0))).toEqual([]);
    expect(details(r.events)).toEqual([
      { type: "detail", reply: retry, items: [item(1)], more: 0 },
    ]);
    const shape = replyShape(segment(r.events, 1));
    expect(shape.slice(shape.indexOf("detail"))).toEqual(["detail", "reply-end"]);
    await r.brain.dispose();
  });

  it("a cut empty-reply retry drops the card it carried", async () => {
    const r = await rig(standIns({ [TOOLS.calculate]: noting([item(1)]) }));
    const ready = deferred();
    r.script.reply = async (prompt, turn) => {
      if (turn === 1) {
        await tool(prompt, TOOLS.calculate)({ expression: "1 + 1" });
        return;
      }
      prompt.say("[[thinking]] One error stopped the build");
      ready.resolve();
      await whenAborted(prompt.signal);
    };
    r.brain.send("Build it.", { showsCards: true });
    await ready.promise;
    expect(r.prompts[1]?.text).toContain("came out empty after running a tool");
    r.brain.interrupt();
    await r.brain.whenIdle();

    expect(details(r.events)).toEqual([]);
    await r.brain.dispose();
  });

  it("a message he sends meanwhile never carries the card", async () => {
    const r = await scriptedBrain(dir, {
      tools: standIns({ [TOOLS.calculate]: noting([item(1)]) }),
    });
    r.script.reply = async (prompt, turn) => {
      if (turn === 1) {
        await tool(prompt, TOOLS.calculate)({ expression: "1 + 1" });
        r.brain.send("And how is Oslo?", { showsCards: true });
        // Out of time: the wrap-up goes ahead of his waiting message, and takes the card.
        r.clock.t += DEFAULT_TURN_BUDGETS.typed + 1;
        await tool(prompt, TOOLS.calculate)({ expression: "2 + 2" });
        return;
      }
      if (turn === 4) {
        // A mood tag only: her reply opens with no words in it.
        prompt.say("[[thinking]]");
        await tool(prompt, TOOLS.calculate)({ expression: "1 + 1" });
        r.brain.send("And Bergen?", { showsCards: true });
        return;
      }
      prompt.say(
        turn === 2 ? "[[worried]] The build failed, Captain." : "[[happy]] Mild, Captain.",
      );
    };
    r.brain.send("Build it.", { showsCards: true });
    await r.brain.whenIdle();
    // His message waits behind a card-only segment: no retry is queued, so the card stays on it.
    r.brain.send("Build it again.", { showsCards: true });
    await r.brain.whenIdle();

    expect(r.prompts.map((p) => p.text)).toEqual([
      expect.stringContaining("Build it."),
      expect.stringContaining(BUDGET_WRAP_UP_PROMPT),
      expect.stringContaining("And how is Oslo?"),
      expect.stringContaining("Build it again."),
      expect.stringContaining("And Bergen?"),
    ]);
    const ids = replyIds(r.events);
    expect(details(r.events)).toEqual([
      { type: "detail", reply: ids[1], items: [item(1)], more: 0 },
      { type: "detail", reply: ids[3], items: [item(1)], more: 0 },
    ]);
    await r.brain.dispose();
  });

  it("a correction of a desktop turn keeps showsCards", async () => {
    const r = await rig(standIns({ [TOOLS.calculate]: noting([item(1)]) }));
    const seen: string[] = [];
    r.script.reply = async (prompt, turn) => {
      if (turn === 1) {
        prompt.say("[[happy]] Remembering that now, Captain!");
        return;
      }
      if (turn === 2) {
        seen.push(await tool(prompt, TOOLS.calculate)({ expression: "1 + 1" }));
        await tool(prompt, TOOLS.remember)({ kind: "profile", text: "Captain's sister is Dana." });
        prompt.say("[[happy]] Now it is saved, Captain.");
        return;
      }
      prompt.say("[[worried]] The build failed, Captain.");
    };
    r.brain.send("Remember that my sister is called Dana.", { showsCards: true });
    await r.brain.whenIdle();
    expect(r.prompts[1]?.text).toContain("you did not call the tool for it");
    expect(seen).toEqual([`${WORDS}\n${DETAIL_SHOWN_NOTE}`]);

    // A build tell's turn still has none: not in its prompt, the event's words as the model reads them.
    r.brain.announce("A build failed.", { detail: [item(9)] });
    await r.brain.whenIdle();
    const told = r.prompts.at(-1)?.text ?? "";
    expect(told).toContain("A build failed.");
    expect(told).not.toContain(DETAIL_SHOWN_NOTE);
    expect(told).not.toContain("Shown on his screen");
    await r.brain.dispose();
  });

  it("the note stays out of the receipts and the call record", async () => {
    const own = "Oslo build: error C2065: 'Bar': undeclared identifier";
    const r = await rig(
      standIns(
        { [TOOLS.calculate]: noting([item(1)]) },
        { [TOOLS.weather]: noting([item(2)], own) },
      ),
    );
    const seen: string[] = [];
    r.script.reply = async (prompt) => {
      seen.push(await tool(prompt, TOOLS.calculate)({ expression: "1 + 1" }));
      seen.push(await tool(prompt, TOOLS.weather)({ place: "Oslo" }));
      prompt.say("[[thinking]] Two errors, Captain.");
    };
    r.brain.send("Build both.", { showsCards: true });
    await r.brain.whenIdle();

    // The model reads the note after each tool's words...
    expect(seen).toEqual([`${WORDS}\n${DETAIL_SHOWN_NOTE}`, `${own}\n${DETAIL_SHOWN_NOTE}`]);
    // ...and every record keeps the tool's own words: the gate's, and #183's for a tool with none.
    const calls = r.traces[0]?.calls ?? [];
    expect(calls.find((c) => c.tool === TOOLS.calculate)?.result).toBe(WORDS);
    expect(calls.find((c) => c.tool === TOOLS.weather)?.result).toBe(own);
    const receipts = r.brain.getLastTurnReceipts();
    expect(receipts).toHaveLength(2);
    expect(JSON.stringify(receipts)).not.toContain(DETAIL_SHOWN_NOTE);
    expect(JSON.stringify(r.traces)).not.toContain(DETAIL_SHOWN_NOTE);
    await r.brain.dispose();
  });

  // G37: the window nods as her reply opens when a tool did something, but never beside an error
  // card; the card itself comes at the segment's end, so the reply's opening says so.
  describe("her reply opens saying whether its card holds an error", () => {
    const starts = (events: readonly BrainEvent[]): BrainEvent[] =>
      events.filter((event) => event.type === "reply-start");

    it("an error noted before her words: the flag", async () => {
      const r = await rig(standIns({ [TOOLS.calculate]: noting([item(1)]) }));
      r.script.reply = async (prompt) => {
        await tool(prompt, TOOLS.calculate)({ expression: "1 + 1" });
        prompt.say("[[thinking]] The build stopped on that, Captain.");
      };
      r.brain.send("Build the game.", { showsCards: true });
      await r.brain.whenIdle();

      expect(starts(r.events)).toEqual([{ type: "reply-start", cardError: true }]);
      await r.brain.dispose();
    });

    it("an item that names no severity counts as an error", async () => {
      const unnamed: DetailItem = { ...item(1) };
      delete unnamed.severity;
      const r = await rig(standIns({ [TOOLS.calculate]: noting([unnamed]) }));
      r.script.reply = async (prompt) => {
        await tool(prompt, TOOLS.calculate)({ expression: "1 + 1" });
        prompt.say("[[thinking]] One thing failed, Captain.");
      };
      r.brain.send("Run the tests.", { showsCards: true });
      await r.brain.whenIdle();

      expect(starts(r.events)).toEqual([{ type: "reply-start", cardError: true }]);
      await r.brain.dispose();
    });

    it("warnings only, or no items: the reply opens as before, with no field", async () => {
      const r = await rig(
        standIns({ [TOOLS.calculate]: noting([item(1, { severity: "warning" })]) }),
      );
      r.script.reply = async (prompt) => {
        await tool(prompt, TOOLS.calculate)({ expression: "1 + 1" });
        prompt.say("[[happy]] It built, with one warning, Captain.");
      };
      r.brain.send("Build the game.", { showsCards: true });
      await r.brain.whenIdle();
      r.script.reply = (prompt) => prompt.say("[[happy]] It comes to two, Captain.");
      r.brain.send("What is one plus one?", { showsCards: true });
      await r.brain.whenIdle();

      expect(details(r.events)).toHaveLength(1);
      // Strictly: no `cardError` key at all, not even one set to undefined.
      expect(starts(r.events)).toStrictEqual([{ type: "reply-start" }, { type: "reply-start" }]);
      await r.brain.dispose();
    });

    it("a build tell's reply opens with it, worded or not", async () => {
      const r = await rig(standIns({}));
      r.script.reply = (prompt) => prompt.say("[[worried]] A build failed, Captain.");
      r.brain.announce("A build failed.", { detail: [item(1)] });
      await r.brain.whenIdle();
      // A card-only event turn: the card's own segment opens the reply, its items just taken.
      r.script.reply = () => undefined;
      r.brain.announce("Another build failed.", { detail: [item(2)] });
      await r.brain.whenIdle();

      expect(replyShape(segment(r.events, 1))).toEqual(["reply-start", "detail", "reply-end"]);
      expect(starts(r.events)).toEqual([
        { type: "reply-start", cardError: true },
        { type: "reply-start", cardError: true },
      ]);
      await r.brain.dispose();
    });

    it("a card carried onto her empty-reply retry opens that reply with it", async () => {
      const r = await rig(standIns({ [TOOLS.calculate]: noting([item(1)]) }));
      r.script.reply = async (prompt, turn) => {
        if (turn === 1) {
          await tool(prompt, TOOLS.calculate)({ expression: "1 + 1" });
          return;
        }
        prompt.say("[[thinking]] One error stopped the build, Captain.");
      };
      r.brain.send("Build it.", { showsCards: true });
      await r.brain.whenIdle();

      expect(starts(segment(r.events, 0))).toEqual([]);
      expect(starts(segment(r.events, 1))).toEqual([{ type: "reply-start", cardError: true }]);
      await r.brain.dispose();
    });

    it("an error noted after her first words comes with the card alone", async () => {
      const r = await rig(standIns({ [TOOLS.calculate]: noting([item(1)]) }));
      r.script.reply = async (prompt) => {
        prompt.say("[[thinking]] Let me build it, Captain.");
        await tool(prompt, TOOLS.calculate)({ expression: "1 + 1" });
        prompt.say(" It stopped on one error.");
      };
      r.brain.send("Build the game.", { showsCards: true });
      await r.brain.whenIdle();

      // Too late for the reply's opening. Her words before a tool open it before the tool's step is
      // shown, so the window has no nod there to take back.
      expect(starts(r.events)).toStrictEqual([{ type: "reply-start" }]);
      expect(details(r.events)).toEqual([
        { type: "detail", reply: replyIds(r.events)[0], items: [item(1)], more: 0 },
      ]);
      await r.brain.dispose();
    });
  });
});

describe("attached to her daemon", () => {
  const cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await Promise.resolve(fn()).catch(() => undefined);
    }
  });

  /** Her daemon on its real socket, on a temp home, asking a fake loopback model. */
  async function startDaemon(): Promise<{ daemon: AstraDaemon; attached: AttachedDaemonClient }> {
    const root = await mkdtemp(join(tmpdir(), "aichan-detail-daemon-"));
    const prevKeyring = process.env["ASTRA_NAVI_NO_OS_KEYRING"];
    const prevDataDir = process.env["ASTRA_NAVI_DATA_DIR"];
    process.env["ASTRA_NAVI_NO_OS_KEYRING"] = "1";
    process.env["ASTRA_NAVI_DATA_DIR"] = join(root, "data");
    cleanups.push(() => {
      for (const [key, prev] of [
        ["ASTRA_NAVI_NO_OS_KEYRING", prevKeyring],
        ["ASTRA_NAVI_DATA_DIR", prevDataDir],
      ] as const) {
        if (prev === undefined) Reflect.deleteProperty(process.env, key);
        else process.env[key] = prev;
      }
      return rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
    });
    const socketPath = join(root, "daemon.sock");
    const tokenFile = join(root, "daemon.token");
    const sse = JSON.stringify({ choices: [{ delta: { content: "[[neutral]] Building it." } }] });
    const daemon = new AstraDaemon({
      dataDirOverride: join(root, "data"),
      workspaceDirOverride: join(root, "workspace"),
      cacheDirOverride: join(root, "cache"),
      socketPath,
      tokenFile,
      // Given so that no `whoami.exe` runs on Windows.
      principal: "test",
      skipBackgroundTimers: true,
      encryptionPassphrase: "detail-daemon-test-passphrase",
      fetchImpl: async (_input, init) => {
        const body = typeof init?.body === "string" ? init.body : "";
        if (body.includes('"stream":false')) {
          return new Response(
            JSON.stringify({ choices: [{ message: { content: '{"claimed":0.0}' } }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(`data: ${sse}\n\ndata: [DONE]\n\n`, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    cleanups.push(() => daemon.stop());
    await daemon.start();
    await daemon.getConfigStore().update({
      inference: {
        provider: "openai-compatible",
        preset: "ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "test-model",
        apiKey: "",
      },
    });
    await daemon.getEngine()?.setInferenceBackend(daemon.getConfigStore().value.inference);
    daemon.syncRoutingAndOfflineFromConfig();
    // The desktop's own client, as index.ts attaches it.
    const attached = new AttachedDaemonClient({ socketPath, tokenFile });
    cleanups.push(() => attached.detach());
    await attached.connectAndVerify();
    return { daemon, attached };
  }

  it(
    "a chat.send that is not held keeps showsCards on the way to her brain",
    async () => {
      const { daemon, attached } = await startDaemon();
      const brain = daemon.getBrain();
      if (!brain) throw new Error("no brain");
      expect(brain.isHeldForWords()).toBe(false);
      const send = vi.spyOn(brain, "send");

      await attached.sendChat({ text: "Build the game.", showsCards: true });
      await attached.sendChat({ text: "Build it from the CLI." });

      // The queued path: chat.send, then the daemon's sendChat, then her brain.
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[0]?.[1]).toMatchObject({ showsCards: true });
      expect(send.mock.calls[1]?.[1]).not.toHaveProperty("showsCards");
    },
    testLimit(30_000),
  );
});
