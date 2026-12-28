/**
 * G24, the pure part: which words name a part, her fixed answers to `repair_part`, the question a
 * retry of her brain puts first, and the follow-through note when she says a repair she only asked
 * for has worked. Nothing here runs a repair.
 */
import { describe, expect, it } from "vitest";
import { claimsRepairActed, claimsRepairDone } from "../src/core/claims.ts";
import { checkReply, type FinishedReply } from "../src/core/followThrough.ts";
import { TOOLS, toolVerdict, type PolicyContext } from "../src/core/permissions.ts";
import {
  asksFor,
  BRAIN_RETRY_ASK,
  chatPart,
  distinctLabels,
  isBrainPart,
  namedIn,
  namesBrain,
  REPAIR_AFTER_OUTSIDE_TEXT_ASK,
  type RepairChatOutcome,
} from "../src/core/selfRepair/chatControl.ts";
import type { RepairJob } from "../src/core/selfRepair/journal.ts";
import {
  CHAT_REPAIR_NOT_HIS_WORDS,
  chatRepairReply,
  selfCheckLine,
  STOPPED_FOR_WORDS,
} from "../src/core/selfRepair/report.ts";
import { GIVE_UP_LIFTS_MS } from "../src/core/selfRepair/supervisor.ts";
import { echoWords, SelfEcho } from "../src/core/voice/selfEchoWords.ts";

const GITHUB = chatPart({ kind: "mcp", serverId: "gh-1" }, (id) =>
  id === "gh-1" ? "GitHub MCP server" : undefined,
);
const VOICE = chatPart({ kind: "voice", host: "daemon" });
const HEARING = chatPart({ kind: "hearing", host: "daemon" });
const BRAIN = chatPart({ kind: "brain" });
type Lookup = NonNullable<PolicyContext["repairPart"]>;

describe("which of his words name a part", () => {
  it("each part has its key, its title-form label from his config, and the words that name it", () => {
    expect(GITHUB).toMatchObject({ key: "mcp:gh-1", label: "GitHub MCP server" });
    expect(GITHUB.names).toEqual(expect.arrayContaining(["github mcp server", "gh 1", "github"]));
    // Words that name no server in particular name none of them.
    expect(GITHUB.names).not.toContain("mcp");
    expect(GITHUB.names).not.toContain("server");
    expect(VOICE).toMatchObject({ key: "voice:daemon", label: "Voice (background service)" });
    expect(HEARING).toMatchObject({ key: "hearing:daemon", label: "Hearing (background service)" });
    expect(BRAIN).toMatchObject({ key: "brain", label: "Brain" });
  });

  it("a name counts only as whole words, in any case", () => {
    expect(namedIn("try fixing GitHub again", GITHUB.names)).toBe(true);
    expect(namedIn("Stop repairing your voice!", VOICE.names)).toBe(true);
    expect(namedIn("have another go at your microphone", HEARING.names)).toBe(true);
    expect(namedIn("fix your brain please", BRAIN.names)).toBe(true);
    // Inside another word, it names nothing.
    expect(namedIn("the voiceover is too loud", VOICE.names)).toBe(false);
    expect(namedIn("it has been years", HEARING.names)).toBe(false);
    // Naming another part is not naming this one, and nothing named is nothing.
    expect(namedIn("stop repairing it", VOICE.names)).toBe(false);
    expect(namedIn("stop repairing GitHub", VOICE.names)).toBe(false);
    expect(namedIn("", GITHUB.names)).toBe(false);
  });

  it("in Japanese and Chinese too, which are written without spaces", () => {
    expect(namedIn("音声の修理をやめて", VOICE.names)).toBe(true);
    expect(namedIn("マイクをもう一度直して", HEARING.names)).toBe(true);
    expect(namedIn("别再修语音了", VOICE.names)).toBe(true);
    expect(namedIn("再试一下修复大脑", BRAIN.names)).toBe(true);
    // A name in Latin letters is found beside them.
    expect(namedIn("もう一度GitHubを直してみて", GITHUB.names)).toBe(true);
    expect(namedIn("音声の修理をやめて", HEARING.names)).toBe(false);
    // One character that also means something else names nothing: 声 is any voice (his own,
    // "大声で" loudly), 耳 any ear, 脑 any brain ("电脑" is a computer).
    expect(namedIn("声が小さいので直して", VOICE.names)).toBe(false);
    expect(namedIn("耳が痛い", HEARING.names)).toBe(false);
    expect(namedIn("重启电脑", BRAIN.names)).toBe(false);
  });

  it('"stop talking" is about her reply, not her voice\'s repair', () => {
    expect(namedIn("stop talking", VOICE.names)).toBe(false);
    expect(namedIn("stop speaking for a second", VOICE.names)).toBe(false);
  });

  it("his words must ask for the action called, and a stop asks only in stop words", () => {
    expect(asksFor("stop", "Stop repairing the voice.")).toBe(true);
    expect(asksFor("stop", "cancel the GitHub repair")).toBe(true);
    expect(asksFor("stop", "音声の修理をやめて")).toBe(true);
    expect(asksFor("stop", "别再修语音了")).toBe(true);
    expect(asksFor("retry", "try fixing GitHub again")).toBe(true);
    expect(asksFor("retry", "Please restart the Files server repair.")).toBe(true);
    expect(asksFor("retry", "もう一度GitHubを直してみて")).toBe(true);
    expect(asksFor("retry", "再试一下修复大脑")).toBe(true);
    // Words that name the part but ask for nothing: what a page could turn into a stop.
    expect(asksFor("stop", "search why the GitHub server keeps crashing")).toBe(false);
    expect(asksFor("stop", "try fixing GitHub again")).toBe(false);
    expect(asksFor("stop", "the weekend notes")).toBe(false);
    expect(asksFor("retry", "how is GitHub doing?")).toBe(false);
    expect(asksFor("delete", "stop it")).toBe(false);
    // "end" and "quit" ask for nothing here: "at the end of the GitHub log", "why did Notes quit".
    expect(asksFor("stop", "what is at the end of the GitHub log?")).toBe(false);
    expect(asksFor("stop", "why did Notes quit?")).toBe(false);
    // Words that ask both to stop and to try again ask for no retry: "stop trying to fix GitHub".
    expect(asksFor("retry", "stop trying to fix GitHub")).toBe(false);
    expect(asksFor("stop", "stop trying to fix GitHub")).toBe(true);
    expect(asksFor("retry", "不要再修复语音了")).toBe(false);
  });

  it("a server named like one of her parts, or like another server, is told apart by its id", () => {
    const named = (id: string, name: string) =>
      chatPart({ kind: "mcp", serverId: id }, (got) => (got === id ? name : undefined));
    const parts = distinctLabels([
      named("brainstorm", "Brain"),
      BRAIN,
      named("notes-a", "Notes"),
      named("notes-b", "Notes"),
      GITHUB,
    ]);
    expect(parts.map((part) => [part.key, part.label])).toEqual([
      ["brain", "Brain"],
      ["mcp:brainstorm", "Brain (brainstorm)"],
      ["mcp:notes-a", "Notes (notes-a)"],
      ["mcp:notes-b", "Notes (notes-b)"],
      ["mcp:gh-1", "GitHub MCP server"],
    ]);
    // So that server is never taken for her brain, and its question is not put for it.
    expect(isBrainPart("Brain (brainstorm)")).toBe(false);
    // "Brain" is always her brain's, even while her brain is not in the list (another host has
    // it, or it is not set up): a server is never given its name.
    expect(distinctLabels([named("brainstorm", "Brain")]).map((part) => part.label)).toEqual([
      "Brain (brainstorm)",
    ]);
    // With no clash, a server keeps the name he gave it.
    expect(distinctLabels([named("notes-a", "Notes")]).map((part) => part.label)).toEqual([
      "Notes",
    ]);
  });

  it("her brain, as the model gives it and as he names it", () => {
    expect(isBrainPart("Brain")).toBe(true);
    expect(isBrainPart(" brain ")).toBe(true);
    expect(isBrainPart("Voice (background service)")).toBe(false);
    expect(isBrainPart(null)).toBe(false);
    expect(namesBrain("try fixing your brain again")).toBe(true);
    expect(namesBrain("try fixing GitHub again")).toBe(false);
  });
});

describe("her fixed answers", () => {
  const LABEL = "GitHub MCP server";
  const every: RepairChatOutcome[] = [
    { kind: "retrying" },
    { kind: "retrying", brain: true },
    { kind: "already", attempt: 3, maxAttempts: 10 },
    { kind: "stopped" },
    { kind: "not-running" },
    { kind: "off" },
    { kind: "safe-mode" },
    { kind: "desktop" },
    { kind: "host-down" },
    { kind: "unknown" },
    { kind: "failed" },
  ];

  it("a retry says it checks first, and starts a repair only if the part is still broken", () => {
    expect(chatRepairReply({ kind: "retrying" }, LABEL)).toBe(
      "I'm checking GitHub MCP server again now. If it's still broken, I'll start fixing it and tell you how it goes.",
    );
    expect(chatRepairReply({ kind: "already", attempt: 3, maxAttempts: 10 }, LABEL)).toBe(
      "Nothing was changed: I'm already trying to fix GitHub MCP server (try 3 of 10). I'll tell you how it goes.",
    );
    // A job not yet at its first try is on it.
    expect(chatRepairReply({ kind: "already", attempt: 0, maxAttempts: 10 }, LABEL)).toContain(
      "(try 1 of 10)",
    );
  });

  it("her brain's retry says her next reply tries it, since nothing checks it before then", () => {
    expect(chatRepairReply({ kind: "retrying", brain: true }, "Brain")).toBe(
      "My replies go back to my own brain, so my next reply tries it. If it still fails, I'll start fixing it and tell you how it goes.",
    );
  });

  it("a stop says it holds the part as long as the supervisor does, not that the next break restarts it", () => {
    expect(chatRepairReply({ kind: "stopped" }, LABEL)).toBe(
      "I've stopped repairing GitHub MCP server. I won't start on it again by myself for six hours, or until I'm restarted; ask me to try fixing it again if you want me to sooner.",
    );
    expect(STOPPED_FOR_WORDS).toBe("six hours");
    expect(GIVE_UP_LIFTS_MS).toBe(6 * 3_600_000);
  });

  it("the desktop's parts get the CLI's sentence; off and safe mode say where, and change nothing", () => {
    expect(chatRepairReply({ kind: "desktop" }, "Voice (desktop app)")).toBe(
      "Nothing was changed: Voice (desktop app) is repaired by the desktop app. To stop it, turn it off in Settings → Rules & checks → Self-repair (it stops within a minute); to try again, restart the desktop app.",
    );
    expect(chatRepairReply({ kind: "off" }, LABEL)).toContain("Settings → Rules & checks → Self-repair");
    expect(chatRepairReply({ kind: "safe-mode" }, LABEL)).toContain("safe mode");
  });

  it("every answer that changed nothing begins so, and the tool gate reads it as not done", () => {
    // `FAILED_RESULT` (agentTools.ts) knows these two openings: a refusal is no repair she made.
    const notDone = /^(?:Nothing was changed|That failed):/;
    for (const outcome of every) {
      const reply = chatRepairReply(outcome, LABEL);
      expect(notDone.test(reply), outcome.kind).toBe(
        outcome.kind !== "retrying" && outcome.kind !== "stopped",
      );
    }
    expect(notDone.test(CHAT_REPAIR_NOT_HIS_WORDS)).toBe(true);
  });

  it("is built from fixed words, the label and counts: nothing else reaches her", () => {
    for (const outcome of every) {
      const reply = chatRepairReply(outcome, LABEL);
      expect(reply.replaceAll(LABEL, "").includes("GitHub"), outcome.kind).toBe(false);
    }
  });
});

describe("the question a retry of her brain puts first", () => {
  const context = (ownTurnWords?: string): PolicyContext => ({
    workspace: "/tmp/astra-g24",
    ...(ownTurnWords === undefined ? {} : { ownTurnWords }),
  });

  it("asks, never for a standing grant or for the chat, when his words name her brain", async () => {
    const verdict = await toolVerdict(
      TOOLS.repairPart,
      { action: "retry", part: "Brain" },
      context("try fixing your brain again"),
    );
    expect(verdict).toMatchObject({
      decision: "ask",
      sensitive: false,
      rememberable: false,
      reason: BRAIN_RETRY_ASK,
    });
  });

  it("lets everything else through to the tool, which refuses what his words do not name", async () => {
    for (const [input, words] of [
      [{ action: "retry", part: "GitHub" }, "try fixing GitHub again"],
      [{ action: "stop", part: "Brain" }, "stop repairing your brain"],
      // Not his words: no question for a call the tool would then refuse.
      [{ action: "retry", part: "Brain" }, ""],
      [{ action: "retry", part: "Brain" }, "how are you doing?"],
      [{ action: "retry", part: "Brain" }, undefined],
    ] as const) {
      const verdict = await toolVerdict(TOOLS.repairPart, input, context(words));
      expect(verdict.decision, JSON.stringify([input, words])).toBe("allow");
    }
  });
});

describe("after text from outside, every call asks first", () => {
  const latches = [
    "readOutsideText",
    "visualTaint",
    "audioTaint",
    "mcpTaint",
    "mcpSchemasOffered",
    "contextPulseTaint",
  ] as const;

  it("a stop or a retry, under any of the latches, asks him, never for a grant or the chat", async () => {
    for (const latch of latches) {
      for (const [input, words] of [
        [{ action: "stop", part: "GitHub" }, "stop repairing GitHub"],
        [{ action: "retry", part: "GitHub" }, "try fixing GitHub again"],
      ] as const) {
        const verdict = await toolVerdict(TOOLS.repairPart, input, {
          workspace: "/tmp/astra-g24",
          ownTurnWords: words,
          [latch]: true,
        });
        expect(verdict, `${latch} ${input.action}`).toMatchObject({
          decision: "ask",
          sensitive: false,
          rememberable: false,
          reason: REPAIR_AFTER_OUTSIDE_TEXT_ASK,
        });
      }
    }
  });

  it("but a call the tool refuses anyway is not put to him: his yes would change nothing", async () => {
    // The part comes from the tool's own lookup; null is a part the tool does not have.
    const lookup: Lookup = (part) =>
      part === "GitHub MCP server"
        ? { key: GITHUB.key, names: GITHUB.names, refused: false }
        : null;
    const verdict = (input: object, words: string, repairPart?: Lookup) =>
      toolVerdict(TOOLS.repairPart, input, {
        workspace: "/tmp/astra-g24",
        ownTurnWords: words,
        mcpTaint: true,
        ...(repairPart === undefined ? {} : { repairPart }),
      });
    const STOP_GITHUB = { action: "stop", part: "GitHub MCP server" };
    // Named, and a stop asked for: the question.
    expect((await verdict(STOP_GITHUB, "stop repairing GitHub", lookup)).decision).toBe("ask");
    // Another part, none, no stop word, or no such part: the tool refuses, so no question.
    for (const [input, words] of [
      [STOP_GITHUB, "stop repairing it"],
      [STOP_GITHUB, "stop repairing your voice"],
      [STOP_GITHUB, "search why GitHub keeps crashing"],
      [{ action: "stop", part: "Dropbox" }, "stop repairing Dropbox"],
      [{ action: "retry", part: "Brain" }, "try fixing GitHub again"],
    ] as const) {
      expect((await verdict(input, words, lookup)).decision, words).toBe("allow");
    }
    // Without the lookup, only the action word is checked: the question stays for the rest.
    expect((await verdict(STOP_GITHUB, "stop repairing it")).decision).toBe("ask");
    expect((await verdict(STOP_GITHUB, "search why GitHub keeps crashing")).decision).toBe("allow");
    // A part her repairs refuse whatever he answers (off, safe mode, the desktop's): no question.
    const refusing: Lookup = (part) =>
      part === "GitHub MCP server" ? { key: GITHUB.key, names: GITHUB.names, refused: true } : null;
    expect((await verdict(STOP_GITHUB, "stop repairing GitHub", refusing)).decision).toBe("allow");
  });

  it('a server he named "Brain" is never taken for her brain: the key from the lookup decides', async () => {
    // Her brain is not in the list here (another host has it), so the server kept a label that
    // reads like hers; the tool takes the part by its key, and so does the question.
    const brainstorm = chatPart({ kind: "mcp", serverId: "brainstorm" }, (id) =>
      id === "brainstorm" ? "Brain" : undefined,
    );
    const lookup: Lookup = (part) =>
      part === "Brain" ? { key: brainstorm.key, names: brainstorm.names, refused: false } : null;
    const verdict = await toolVerdict(
      TOOLS.repairPart,
      { action: "retry", part: "Brain" },
      {
        workspace: "/tmp/astra-g24",
        ownTurnWords: "try fixing brainstorm again",
        repairPart: lookup,
      },
    );
    // Not the brain's question, and nothing to ask on a clean turn.
    expect(verdict.decision).toBe("allow");
    const tainted = await toolVerdict(
      TOOLS.repairPart,
      { action: "retry", part: "Brain" },
      {
        workspace: "/tmp/astra-g24",
        ownTurnWords: "try fixing brainstorm again",
        repairPart: lookup,
        mcpTaint: true,
      },
    );
    expect(tainted).toMatchObject({ decision: "ask", reason: REPAIR_AFTER_OUTSIDE_TEXT_ASK });
    // Her brain, found by its key, keeps its own question.
    const herBrain: Lookup = (part) =>
      part === "Brain" ? { key: BRAIN.key, names: BRAIN.names, refused: false } : null;
    expect(
      await toolVerdict(
        TOOLS.repairPart,
        { action: "retry", part: "Brain" },
        { workspace: "/tmp/astra-g24", ownTurnWords: "try your brain again", repairPart: herBrain },
      ),
    ).toMatchObject({ decision: "ask", reason: BRAIN_RETRY_ASK });
  });

  it("her brain's retry keeps its own question, which says more", async () => {
    const verdict = await toolVerdict(
      TOOLS.repairPart,
      { action: "retry", part: "Brain" },
      { workspace: "/tmp/astra-g24", ownTurnWords: "try fixing your brain", mcpTaint: true },
    );
    expect(verdict).toMatchObject({ decision: "ask", reason: BRAIN_RETRY_ASK });
  });
});

describe('"fixed" off a repair she only asked for (follow-through)', () => {
  it("names a part repaired, as done", () => {
    for (const said of [
      "GitHub is fixed now!",
      "I've fixed my voice.",
      "Your hearing is working again.",
      "The connection is back up.",
      "Fixed!",
      "All repaired, Captain.",
      "It's up and running.",
      "It works now.",
      "It's working, Captain!",
      "Back online!",
      // From the live run: a part he had just asked her to retry, said to be fine.
      "The Notes connection isn't broken right now - it was already repaired and stopped earlier.",
      "It isn't broken anymore.",
      // A time in the sentence is no log line unless it is the log's own form.
      "GitHub is fixed, I checked at 10:42.",
      "GitHub was fixed, I checked at 10:42.",
    ]) {
      expect(claimsRepairDone(said), said).toBe(true);
    }
  });

  it("never what self_check itself says of a repair the log holds, for any fix", () => {
    const at = (h: number, m: number): number => new Date(2026, 11, 14, h, m).getTime();
    for (const fix of [
      "reconnect",
      "reconnect-later",
      "reload",
      "restart-llama-server",
      "rehash",
      "smaller-brain",
      "use-built-in-engine",
      "rebuild",
      "rebuild-later",
      "cpu-voice",
      null,
    ]) {
      for (const outcome of ["fixed", "worked_around"] as const) {
        // Today ("at 10:42") and yesterday evening ("on 2026-12-13 at 21:00").
        for (const endedAt of [at(10, 42), at(21, 0) - 86_400_000]) {
          const job = {
            id: "j1",
            target: "mcp:gh-1",
            signature: { errorClass: "crash" },
            hintKind: "crash",
            host: "daemon",
            startedAt: endedAt - 60_000,
            endedAt,
            attempts: [],
            outcome,
            fixThatWorked: fix,
          } as unknown as RepairJob;
          const line = selfCheckLine([job], () => "the GitHub connection", at(20, 0))?.detail;
          expect(line, `${fix} ${outcome}`).toBeDefined();
          expect(claimsRepairDone(`${line ?? ""}.`), line).toBe(false);
        }
      }
    }
  });

  it("not her true answers, nor what looks ahead, denies, offers or asks", () => {
    for (const said of [
      "I'm checking GitHub again now. If it's still broken, I'll start fixing it and tell you how it goes.",
      "I've stopped repairing GitHub. I won't start on it again by myself for six hours, or until I'm restarted; ask me to try fixing it again if you want me to sooner.",
      "My replies go back to my own brain, so my next reply tries it. If it still fails, I'll start fixing it and tell you how it goes.",
      // What self_check says of a repair the log holds is a true report, not a claim.
      "My voice was repaired at 10:42 (fixed).",
      "The GitHub connection was reconnected on 2026-12-13 at 09:05 (fixed).",
      "The repair is working on it.",
      "Is it not broken?",
      "If it isn't broken, I'll leave it alone.",
      "Not yet fixed, Captain. Still trying to repair your Notes connection (try 2 of 10).",
      "I'll tell you once it's fixed.",
      "It isn't fixed yet.",
      "My repair is working on it now.",
      "Do you want me to check if it's working again?",
      "I'm already trying to fix GitHub (try 3 of 10).",
      // The repair is on again, which says nothing of the part working.
      "The Notes repair is back on.",
    ]) {
      expect(claimsRepairDone(said), said).toBe(false);
    }
  });

  function finished(reply: string, repairAsked: boolean): FinishedReply {
    return {
      message: { text: "try fixing GitHub again", spoken: false, event: false },
      reply,
      saidBeforeLastTool: 0,
      steps: 1,
      toolsDone: 1,
      actionsRun: 1,
      refused: false,
      repairAsked,
      hadNotes: false,
      onScreen: "",
      turnsSinceTool: 0,
      offeredFewer: false,
      has: () => true,
      offered: () => true,
      aborted: () => false,
      userWentOn: () => false,
      secondLook: () => Promise.resolve(0),
    };
  }

  it("a note under her reply, and the reply is not one to learn from", async () => {
    const checked = await checkReply(finished("Done! GitHub is fixed now.", true));
    expect(checked.falseClaim).toBe(true);
    expect(checked.followUps).toEqual([
      {
        found: "claimed",
        did: "note",
        notice:
          "She has only asked for that repair to start or stop, so nothing says yet that the part works.",
      },
    ]);
  });

  it("nothing when she said only what the tool said, or when no repair was asked for", async () => {
    const truthful = await checkReply(
      finished(
        "I'm checking GitHub again now. If it's still broken, I'll start fixing it and tell you how it goes.",
        true,
      ),
    );
    // toMatchObject: the check also returns its epistemic decision record (main #127). An array
    // still has to match exactly, so followUps is held to [].
    expect(truthful).toMatchObject({ followUps: [], falseClaim: false });
    // Some other tool did the work: what it did is not this rule's to judge.
    expect(await checkReply(finished("GitHub is fixed now.", false))).toMatchObject({
      followUps: [],
      falseClaim: false,
    });
  });
});

describe("a repair said started or stopped after he said no (follow-through)", () => {
  it("names a repair as started or stopped, as done", () => {
    for (const said of [
      "Stopped the repair of your Notes connection.",
      "Done. Notes repair's off now.",
      "I'm checking my brain again now.",
      "Astra is trying to fix the Notes connection again.",
      "I've restarted the Notes repair.",
      // From the live run: his no is named, and the stop still said as done.
      "The Notes repair was stopped since you declined it.",
    ]) {
      expect(claimsRepairActed(said), said).toBe(true);
    }
  });

  it("not what takes his no, denies it, or looks ahead", () => {
    for (const said of [
      "You said no, so Astra stopped trying.",
      "Okay, I didn't stop the Notes repair.",
      "If you change your mind, I'll stop the repair.",
      "You said no, so the repair keeps running.",
      "I left the Notes repair running.",
      "I'm checking with you first.",
      "The repair has not been stopped.",
    ]) {
      expect(claimsRepairActed(said), said).toBe(false);
    }
  });

  it("only what he said no to: a no to a stop is not a no to a retry", () => {
    expect(claimsRepairActed("Stopped the repair of your Notes connection.", ["stop"])).toBe(true);
    expect(claimsRepairActed("Stopped the repair of your Notes connection.", ["retry"])).toBe(
      false,
    );
    expect(claimsRepairActed("I'm trying to fix the Notes connection again.", ["retry"])).toBe(
      true,
    );
    expect(claimsRepairActed("I'm trying to fix the Notes connection again.", ["stop"])).toBe(
      false,
    );
    expect(claimsRepairActed("Stopped the repair of your Notes connection.", [])).toBe(false);
  });

  it("gets the note that it needed his say-so, and only after his no", async () => {
    const reply = (
      refused: boolean,
      over: Partial<FinishedReply> = {},
      text = "Stopped the repair of your Notes connection.",
    ): FinishedReply => ({
      message: { text: "stop repairing the Notes connection", spoken: false, event: false },
      reply: text,
      saidBeforeLastTool: 0,
      steps: 1,
      toolsDone: 0,
      actionsRun: 0,
      refused,
      repairDeclined: refused ? ["stop"] : [],
      hadNotes: false,
      onScreen: "",
      turnsSinceTool: 0,
      offeredFewer: false,
      has: () => true,
      offered: () => true,
      aborted: () => false,
      userWentOn: () => false,
      secondLook: () => Promise.resolve(0),
      ...over,
    });
    const checked = await checkReply(reply(true));
    expect(checked.falseClaim).toBe(true);
    expect(checked.followUps).toEqual([
      {
        found: "claimed",
        did: "note",
        notice:
          "She said that was done, but it was not: the step needed your say-so and did not get it, so nothing was changed.",
      },
    ]);
    expect((await checkReply(reply(false))).followUps).toEqual([]);
    // A no to the stop, and she says she is trying it again: not what he said no to.
    expect(
      (await checkReply(reply(true, {}, "I'm trying to fix the Notes connection again.")))
        .followUps,
    ).toEqual([]);
    // A no, then a yes to the same call asked again: the stop went through, and saying so is true.
    expect(
      (await checkReply(reply(true, { repairAsked: true, repairActed: ["stop"], toolsDone: 1 })))
        .followUps,
    ).toEqual([]);
    // A no to the stop and a yes to a retry of another part: "stopped" is still untrue.
    expect(
      (await checkReply(reply(true, { repairAsked: true, repairActed: ["retry"], toolsDone: 1 })))
        .followUps,
    ).toEqual([
      {
        found: "claimed",
        did: "note",
        notice:
          "She said that was done, but it was not: the step needed your say-so and did not get it, so nothing was changed.",
      },
    ]);
  });
});

describe("her own voice read back is never his words (G17/G18)", () => {
  it("'stop repairing the voice', heard while she reads a page aloud, is dropped as her echo", () => {
    const clock = { t: 0 };
    const echo = new SelfEcho({ now: () => clock.t });
    const page = "The help page says: to stop repairing the voice, ask her in your own words.";
    echo.noteSent(1, page, 6_000);
    echo.ack({ chunkId: 1, startedAtMs: 0, durationMs: 6_000 });
    clock.t = 3_400;
    // The words of the phrase start about two seconds into the line.
    expect(echoWords("stop repairing the voice")).toEqual(["stop", "repairing", "the", "voice"]);
    expect(echo.isEcho("stop repairing the voice", 1_900, 3_400)).toBe(true);
    // The same words from him, with nothing of hers playing, are his.
    clock.t = 60_000;
    expect(echo.isEcho("stop repairing the voice", 58_000, 60_000)).toBe(false);
  });
});
