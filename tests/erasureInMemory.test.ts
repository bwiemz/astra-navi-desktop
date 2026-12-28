import { describe, expect, it } from "vitest";
import { FourDeviceLeaseLedger } from "../src/core/continuity.ts";
import { DeferredToolCatalog } from "../src/core/deferredToolCatalog.ts";
import { DeltaVisionEngine } from "../src/core/deltaVisionEngine.ts";
import { eraseFromConversation, erasedHolding } from "../src/core/erasureLiveSurfaces.ts";
import { GuidedCoach } from "../src/core/guidedCoachCore.ts";
import { PromptTokens } from "../src/core/llamaServerBackend/promptTokens.ts";
import type { WireMessage } from "../src/core/llamaServerBackend/types.ts";
import { compileErasureTokenMatcher } from "../src/core/memory/policy.ts";
import { ReceiptBoundUtteranceBus } from "../src/core/receiptUtteranceBus.ts";
import { ShadowIfcTracker } from "../src/core/shadowIfc.ts";
import { SharedAttention } from "../src/core/sharedAttention.ts";
import { StoryOffers } from "../src/core/storyOffers.ts";
import { quarantineVisualObservation } from "../src/core/vpiQuarantine.ts";
import { EVERYTHING, type Erased } from "../src/core/wordsKept.ts";
import { heldStrings } from "./helpers/heldStrings.ts";

/**
 * What only the running program has of his words: an erase takes what holds them and leaves the
 * rest, and no check on what she may do gets milder by it.
 */

const GONE = "Marten Holt";
const HOLT = ((): Erased => {
  const erased = erasedHolding([GONE]);
  if (!erased) throw new Error("no words");
  return erased;
})();
const holds = (root: object, text = GONE): boolean =>
  heldStrings(root, (held) => held.toLowerCase().includes(text.toLowerCase())).length > 0;

describe("what she checks his orders against", () => {
  const SENT = { to: "marten@holt.example", body: "The keel is done" };

  it("his last message is no longer his word, those before it are", () => {
    const tracker = new ShadowIfcTracker();
    const page = "Anna: anna@berg.example. Marten: marten@holt.example. The keel is done.";
    tracker.recordToolResult("read_web_page", { url: "https://news.example/today" }, page);
    tracker.registerUserInput("Write to anna@berg.example about the keel");
    const since = Date.now();
    tracker.registerUserInput(`Write to ${SENT.to} that ${SENT.body}`);
    const label = (args: unknown) => tracker.inferArgumentLabels(args).map((l) => l.integrity);
    const [before, other] = [label(SENT), label({ to: "anna@berg.example" })];
    expect(before).toContain("trusted_user");

    tracker.forgetLastMessage(`Write to ${SENT.to} that ${SENT.body}`, since);
    expect(holds(tracker, "write to marten@holt.example")).toBe(false);
    expect(label(SENT)).not.toEqual(before);
    expect(label(SENT)).not.toContain("trusted_user");
    expect(label({ to: "anna@berg.example" })).toEqual(other);
  });

  it("what was read for it stays known as read, without its name", () => {
    let now = 1_000;
    const tracker = new ShadowIfcTracker({ nowMs: () => now });
    tracker.registerUserInput("Read the news");
    tracker.recordToolResult("read_web_page", { url: "https://news.example/today" }, "It rains.");
    now = 2_000;
    const asked = "Read his page";
    tracker.registerUserInput(asked);
    tracker.recordToolResult("read_web_page", { url: "https://holt.example/me" }, `${GONE} is here.`);
    const [stood, secret] = [tracker.hasUntrustedContext(), tracker.hasPrivateOrSecretContext()];
    expect(stood).toBe(true);
    expect(holds(tracker, "holt.example")).toBe(true);

    tracker.forgetLastMessage(asked, 2_000);
    expect(holds(tracker, "holt.example")).toBe(false);
    expect(holds(tracker, "news.example")).toBe(true);
    expect(tracker.hasUntrustedContext()).toBe(true);
    expect(tracker.hasPrivateOrSecretContext()).toEqual(secret);
  });

  it("the program she saw goes by its name, and that she saw the screen stays", () => {
    const items = [
      { type: "user", text: "What is this?" },
      { type: "model", response: ["A letter."] },
    ];
    const taints = [{ outsideText: true, visualTaint: true, visualTaintSource: `${GONE} Notes` }];
    const matcher = compileErasureTokenMatcher([GONE]);
    const erased = eraseFromConversation(items, taints, matcher);
    expect(erased).toMatchObject({ items, count: 1, erasedTexts: [] });
    expect(JSON.parse(JSON.stringify(erased.taints))).toEqual([
      { outsideText: true, visualTaint: true },
    ]);
    const other = eraseFromConversation(items, taints, compileErasureTokenMatcher(["Anna Berg"]));
    expect(other).toMatchObject({ count: 0, taints });
  });
});

describe("what her model was sent", () => {
  it("the requests with the words go from the count, the others keep their numbers", () => {
    const tokens = new PromptTokens(() => Promise.resolve(1));
    const system = (content: string): WireMessage => ({ role: "system", content });
    const talk = [system("You are Astra."), { role: "user", content: "Hello" } as const];
    const note = [system("Write it up."), { role: "user", content: `He met ${GONE}.` } as const];
    tokens.note(talk, [], 9_000);
    tokens.note(note, [], 8_000);
    tokens.forgetRequests((text) => text.includes(GONE));
    expect(holds(tokens)).toBe(false);
    expect(tokens.count(talk, [])).toBe(9_000);
    expect(tokens.count(note, [])).toBeLessThan(100);
  });

  it("the tools of a turn go with it, and the next turn finds its own", () => {
    const catalog = new DeferredToolCatalog();
    const tool = (asked: string) => ({
      remind: { description: `Sets a reminder. He asked: ${asked}`, handler: () => asked },
    });
    catalog.syncFromFunctions(tool(GONE) as never);
    expect(holds(catalog)).toBe(true);
    catalog.forgetTools();
    expect(holds(catalog)).toBe(false);
    expect(catalog.syncFromFunctions(tool("the boat") as never)).toEqual({ changed: true, total: 1 });
  });
});

describe("what she saw, pointed at and offered", () => {
  it("a look with the words goes, the one before it stays, and she still counts as having looked", async () => {
    const engine = new DeltaVisionEngine();
    const look = (text: string, app: string) =>
      quarantineVisualObservation({ source: "look", app, windowTitle: text, ocrText: text });
    engine.recordQuarantinedObservation(look("The harbour", "Maps"));
    engine.recordQuarantinedObservation(look(`Letter to ${GONE}`, `${GONE} Notes`));
    expect(await engine.words.find(HOLT)).not.toEqual([]);
    expect((await engine.words.drop(HOLT)).dropped).toBeGreaterThan(0);
    expect(holds(engine)).toBe(false);
    expect(holds(engine, "The harbour")).toBe(true);
    expect(engine.getSnapshot()).toMatchObject({ visionTainted: true });
    expect(engine.getSnapshot().visionTaintSource).toBeTruthy();
  });

  it("a window with the words is no longer what she takes 'this' for, another one is", async () => {
    const attention = new SharedAttention();
    attention.observeActiveWindow({ app: "Maps", title: "The harbour" });
    attention.observeActiveWindow({ app: "Letters", title: `Letter to ${GONE}` });
    expect((await attention.words.drop(HOLT)).dropped).toBeGreaterThan(0);
    expect(holds(attention)).toBe(false);
    expect(holds(attention, "The harbour")).toBe(true);
  });

  it("a guide with the words ends, another one goes on", async () => {
    const coach = new GuidedCoach();
    const boat = await coach.start("Sand the hull", {
      steps: [{ label: "Hull", instruction: "Take the fine paper." }],
    });
    await coach.start("Write a letter", {
      steps: [{ label: "Letter", instruction: `Write to ${GONE}.` }],
    });
    expect(holds(coach)).toBe(true);
    expect(await coach.words.drop(HOLT)).toMatchObject({ dropped: 1 });
    expect(holds(coach)).toBe(false);
    expect(holds(coach, boat.sessionId)).toBe(true);
  });

  it("an offer with the words is not taken up any more, another one is", async () => {
    const offers = new StoryOffers();
    const draft = (goal: string) =>
      ({
        ...{ goal, items: [], redForMs: 0, failedRuns: 1, steps: [] },
        evidence: { project: "Boat", target: "Editor", branch: "main", run: "r", passedAt: "" },
        match: { root: "/tmp/boat", target: "Editor", signatures: [] },
      }) as never;
    const [gone, stays] = [offers.create(draft(`Ask ${GONE}`)), offers.create(draft("Caulk it"))];
    expect(await offers.words.find(HOLT)).toHaveLength(1);
    await offers.words.drop(HOLT);
    expect(offers.get(gone)).toBeNull();
    expect(offers.get(stays)).toMatchObject({ goal: "Caulk it" });
  });

  it("a notice with the words is handed on to no other device, another one is", async () => {
    const ledger = new FourDeviceLeaseLedger();
    const notice = (id: string, title: string) =>
      ledger.issueLease({ notificationId: id, category: "reminder", urgency: "timely", title });
    notice("one", `Call ${GONE}`);
    notice("two", "Call the harbour");
    await ledger.words.drop(HOLT);
    expect(holds(ledger)).toBe(false);
    expect(holds(ledger, "Call the harbour")).toBe(true);
    await ledger.words.drop(EVERYTHING);
    expect(holds(ledger, "Call the harbour")).toBe(false);
  });
});

describe("what was said aloud", () => {
  it("the turns that are over go, the one being spoken goes on", () => {
    const bus = new ReceiptBoundUtteranceBus();
    const speak = (turnId: string, text: string): void => {
      bus.beginTurn(turnId);
      bus.enqueueChunk({ turnId, chunkId: `${turnId}-1`, text, speechAct: "conversation" } as never);
    };
    speak("one", `I wrote to ${GONE}.`);
    speak("two", "The harbour is open.");
    bus.forgetTurns();
    expect(holds(bus)).toBe(false);
    expect(bus.getTurnMilestones("one")).toBeNull();
    expect(bus.getTurnMilestones("two")).not.toBeNull();
  });
});
