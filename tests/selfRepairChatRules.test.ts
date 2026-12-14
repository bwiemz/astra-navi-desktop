/**
 * G24, the pure part: which words name a part, her fixed answers to `repair_part`, the question a
 * retry of her brain puts first, and the follow-through note when she says a repair she only asked
 * for has worked. Nothing here runs a repair.
 */
import { describe, expect, it } from "vitest";
import { claimsRepairDone } from "../src/core/claims.ts";
import { checkReply, type FinishedReply } from "../src/core/followThrough.ts";
import { TOOLS, toolVerdict, type PolicyContext } from "../src/core/permissions.ts";
import {
  BRAIN_RETRY_ASK,
  chatPart,
  isBrainPart,
  namedIn,
  namesBrain,
  type RepairChatOutcome,
} from "../src/core/selfRepair/chatControl.ts";
import { CHAT_REPAIR_NOT_HIS_WORDS, chatRepairReply } from "../src/core/selfRepair/report.ts";
import { echoWords, SelfEcho } from "../src/core/voice/selfEcho.ts";

const GITHUB = chatPart({ kind: "mcp", serverId: "gh-1" }, (id) =>
  id === "gh-1" ? "GitHub MCP server" : undefined,
);
const VOICE = chatPart({ kind: "voice", host: "daemon" });
const HEARING = chatPart({ kind: "hearing", host: "daemon" });
const BRAIN = chatPart({ kind: "brain" });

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
    expect(chatRepairReply({ kind: "stopped" }, LABEL)).toBe(
      "I've stopped repairing GitHub MCP server. If it breaks again, I'll start again.",
    );
    expect(chatRepairReply({ kind: "already", attempt: 3, maxAttempts: 10 }, LABEL)).toBe(
      "Nothing was changed: I'm already trying to fix GitHub MCP server (attempt 3 of 10). I'll tell you how it goes.",
    );
    // A job not yet at its first attempt is on it.
    expect(chatRepairReply({ kind: "already", attempt: 0, maxAttempts: 10 }, LABEL)).toContain(
      "(attempt 1 of 10)",
    );
  });

  it("the desktop's parts get the CLI's sentence; off and safe mode say where, and change nothing", () => {
    expect(chatRepairReply({ kind: "desktop" }, "Voice (desktop app)")).toBe(
      "Nothing was changed: Voice (desktop app) is repaired by the desktop app. To stop it, turn off Settings → Self-repair (it stops within a minute); to try again, restart the desktop app.",
    );
    expect(chatRepairReply({ kind: "off" }, LABEL)).toContain("Settings → Self-repair");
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
    ]) {
      expect(claimsRepairDone(said), said).toBe(true);
    }
  });

  it("not her true answers, nor what looks ahead, denies, offers or asks", () => {
    for (const said of [
      "I'm checking GitHub again now. If it's still broken, I'll start fixing it and tell you how it goes.",
      "I've stopped repairing GitHub. If it breaks again, I'll start again.",
      "I'll tell you once it's fixed.",
      "It isn't fixed yet.",
      "My repair is working on it now.",
      "Do you want me to check if it's working again?",
      "I'm already trying to fix GitHub (attempt 3 of 10).",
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
    expect(truthful).toEqual({ followUps: [], falseClaim: false });
    // Some other tool did the work: what it did is not this rule's to judge.
    expect(await checkReply(finished("GitHub is fixed now.", false))).toEqual({
      followUps: [],
      falseClaim: false,
    });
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
