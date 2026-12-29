import type { ChatHistoryItem } from "node-llama-cpp";
import { describe, expect, it } from "vitest";
import type { BrainDeps } from "../src/core/brain.ts";
import { MoodStream } from "../src/core/moodStream.ts";
import type { Mood } from "../src/shared/ipc.ts";
import { brainOnServer } from "./helpers/brainOnServer.ts";

function run(chunks: string[]): { text: string; moods: Mood[] } {
  let text = "";
  const moods: Mood[] = [];
  const stream = new MoodStream({
    text: (delta) => {
      text += delta;
    },
    mood: (mood) => moods.push(mood),
  });
  for (const chunk of chunks) stream.push(chunk);
  stream.flush();
  return { text, moods };
}

describe("MoodStream", () => {
  it("removes a leading tag and reports the mood", () => {
    expect(run(["[[happy]] Hello, Captain!"])).toEqual({
      text: "Hello, Captain!",
      moods: ["happy"],
    });
  });

  it("keeps what sets a sentence apart that is added to a reply which has ended", () => {
    let text = "";
    const stream = new MoodStream({ text: (delta) => (text += delta), mood: () => undefined });
    stream.push("[[happy]] It is Hyperion.");
    stream.flush();
    stream.addToEnded(" That is from memory.");
    // The next reply starts without a blank again.
    stream.push("[[happy]]  Hello.");
    stream.flush();
    expect(text).toBe("It is Hyperion. That is from memory.Hello.");
    stream.addToEnded("\n\nThat is all.");
    expect(text).toBe("It is Hyperion. That is from memory.Hello.\n\nThat is all.");
  });

  it("takes a tag in single brackets for one where she begins, and nowhere else", () => {
    for (const [full, text, moods] of [
      ["[neutral] It is off.", "It is off.", ["neutral"]],
      ["\n[Happy]\nGladly.", "Gladly.", ["happy"]],
      ["[happy](https://example.com) is a link.", "[happy](https://example.com) is a link.", []],
      ["[sadly] It is off.", "[sadly] It is off.", []],
      ["[x] Milk", "[x] Milk", []],
      ["He looks [happy] here.", "He looks [happy] here.", []],
    ] as const) {
      for (let cut = 0; cut < full.length; cut++) {
        expect(run([full.slice(0, cut), full.slice(cut)]), full).toEqual({ text, moods });
      }
    }
  });

  it("does not end a reply in empty lines, and keeps the ones between", () => {
    for (const chunks of [["One.\n\n", "Two.\n", "\n\n"], ["One.\n", "\nTwo.\n\n  \n"]]) {
      expect(run(chunks).text).toBe("One.\n\nTwo.");
    }
    expect(run(["```\na\n", "\n\n", "b\n```\n"]).text).toBe("```\na\n\n\nb\n```");
    // The line that is taken out had empty lines around it.
    let text = "";
    const stream = new MoodStream({ text: (delta) => (text += delta), mood: () => undefined }, { sideMarks: ["[rapport]"] });
    for (const piece of ["It is off.\n\n", "[rapport] Local continuity (3 days).\n", "\n\n"]) stream.push(piece);
    stream.flush();
    expect(text).toBe("It is off.");
  });

  it("knows of a sentence that it still watches when the next tool runs", () => {
    const stream = new MoodStream({ text: () => undefined, mood: () => undefined });
    expect(stream.hasBufferedText()).toBe(false);
    stream.afterTool();
    stream.push("I'll look it up.");
    expect(stream.hasBufferedText()).toBe(true);
  });

  it("handles a tag split across every possible chunk boundary", () => {
    const full = "[[surprised]]\nReally?";
    for (let cut = 1; cut < full.length; cut++) {
      expect(run([full.slice(0, cut), full.slice(cut)])).toEqual({
        text: "Really?",
        moods: ["surprised"],
      });
    }
  });

  it("handles one character at a time", () => {
    expect(run([..."[[smug]] Told you."])).toEqual({ text: "Told you.", moods: ["smug"] });
  });

  it("picks up a tag in the middle of a reply", () => {
    expect(run(["Hmm. [[thinking]] Let me look."])).toEqual({
      text: "Hmm. Let me look.",
      moods: ["thinking"],
    });
  });

  it("treats a made-up mood at the start of a reply as a mood, not as text", () => {
    expect(run(["[[curious]] Let me check."])).toEqual({
      text: "Let me check.",
      moods: ["thinking"],
    });
    expect(run(["[[sparkly]] Ta-da!"])).toEqual({ text: "Ta-da!", moods: ["neutral"] });
  });

  it("leaves unknown double-bracket text alone", () => {
    expect(run(["Use [[wikilinks]] here."])).toEqual({
      text: "Use [[wikilinks]] here.",
      moods: [],
    });
  });

  it("does not swallow ordinary brackets or an unfinished tag", () => {
    expect(run(["array[0] and [1]"]).text).toBe("array[0] and [1]");
    expect(run(["ends with [[hap"]).text).toBe("ends with [[hap");
    expect(run(["a long [[ that is never closed and keeps going on"]).text).toBe(
      "a long [[ that is never closed and keeps going on",
    );
  });

  it("starts clean for the next reply after a flush", () => {
    let text = "";
    const stream = new MoodStream({ text: (delta) => (text += delta), mood: () => undefined });
    stream.push("  first");
    stream.flush();
    stream.push("  second");
    stream.flush();
    expect(text).toBe("firstsecond");
  });

  it("stops showing a reply at tool markup written out as text, however it is split", () => {
    for (const chunks of [
      [
        "[[surprised]] Got it, Captain. Let me read the file.\n<tool_call>\n<function=read_file>",
        '{"path": "x"}</function></tool_call>',
      ],
      ["Reading it now. <to", "ol_call><function=read_file>"],
      ["On it. ", "<function=open>", "more"],
    ]) {
      const shown: string[] = [];
      const stream = new MoodStream({ text: (delta) => shown.push(delta), mood: () => undefined });
      stream.hideToolMarkup = true;
      for (const chunk of chunks) stream.push(chunk);
      stream.flush();
      expect(shown.join("")).not.toMatch(/tool_call|function=|path/);
      expect(shown.join("").length).toBeGreaterThan(5);
      // The next reply starts clean.
      stream.push("Next reply <b>fine</b>");
      stream.flush();
      expect(shown.join("")).toContain("Next reply <b>fine</b>");
    }
  });

  it("shows tool markup as written in a reply that has tools, where it is just text", () => {
    const shown: string[] = [];
    const stream = new MoodStream({ text: (delta) => shown.push(delta), mood: () => undefined });
    stream.push("A call looks like <tool_call><function=open> in this format.");
    stream.flush();
    expect(shown.join("")).toBe("A call looks like <tool_call><function=open> in this format.");
  });

  it("does not hold back or lose ordinary text that merely contains an angle bracket", () => {
    const shown: string[] = [];
    const stream = new MoodStream({ text: (delta) => shown.push(delta), mood: () => undefined });
    stream.hideToolMarkup = true;
    stream.push("Use a < b and <too");
    stream.push("ls> here");
    stream.push(" then 5 <");
    stream.flush();
    expect(shown.join("")).toBe("Use a < b and <tools> here then 5 <");
  });
});

const MARKS = ["[ship's clock]", "[on screen]", "[your notes]", "[event]", "[voice]"];

/** Runs a reply made of stretches of text with a tool call between each two. */
function reply(stretches: string[][], marks: string[] = MARKS): { text: string; shown: string[] } {
  let text = "";
  const shown: string[] = [];
  const stream = new MoodStream(
    {
      text: (delta) => {
        text += delta;
      },
      mood: () => undefined,
    },
    { sideMarks: marks },
  );
  stretches.forEach((chunks, index) => {
    if (index > 0) {
      stream.push("\n\n");
      stream.afterTool();
      shown.push(text);
    }
    for (const chunk of chunks) stream.push(chunk);
  });
  stream.flush();
  return { text, shown };
}

describe("a mood she made up, arriving a character at a time", () => {
  it("is still taken for a mood when it is a long word", () => {
    for (const tag of ["disappointed", "apologetic", "determined", "contemplative"]) {
      expect(run([...`[[${tag}]] Hi, Captain.`]).text, tag).toBe("Hi, Captain.");
      expect(run([`[[${tag}`, `]] Hi, Captain.`]).text, tag).toBe("Hi, Captain.");
    }
  });

  it("is ordinary text when it is too long to be one, or never closes", () => {
    expect(run([..."[[this is not a mood at all]] Hi."]).text).toBe(
      "[[this is not a mood at all]] Hi.",
    );
    expect(run([..."[[unfinished and then the reply goes on"]).text).toBe(
      "[[unfinished and then the reply goes on",
    );
  });
});

describe("thinking that slips out after a tool call", () => {
  it("is dropped up to the mark that ends it", () => {
    const { text } = reply([
      ["[[thinking]] Checking the folder."],
      [
        "The listing only shows clip.mp4. Let me look again.\n</think>\n\n",
        "The GIF is not there, Captain.",
      ],
    ]);
    expect(text).toBe("Checking the folder.\n\nThe GIF is not there, Captain.");
  });

  it("is dropped whatever way the mark is cut into chunks", () => {
    const after = "Hmm, exit code 0 but no file.\n</think>\n\nNo file was made, Captain.";
    for (let cut = 1; cut < after.length; cut++) {
      const { text } = reply([["Looking."], [after.slice(0, cut), after.slice(cut)]]);
      expect(text, String(cut)).toBe("Looking.\n\nNo file was made, Captain.");
    }
    expect(reply([["Looking."], [...after]]).text).toBe("Looking.\n\nNo file was made, Captain.");
  });

  it("does not stay in the talk where she wrote nothing after it, and she is asked again", async () => {
    const call = { id: "c1", type: "function", function: { name: "calculate", arguments: '{"expression":"2+2"}' } };
    const answers = [
      { message: { content: null, tool_calls: [call] }, finish_reason: "tool_calls" },
      { message: { content: "It should be four.\n</think>" } },
      { message: { content: "It is four, Captain." } },
    ];
    let kept: ChatHistoryItem[];
    const here = await brainOnServer({ server: { answer: () => answers.shift() ?? {} } });
    try {
      await here.say("What is 2+2?");
      expect(here.brain.replyText).toBe("It is four, Captain.");
      kept = (here.brain as unknown as { deps: BrainDeps }).deps.engine.getHistory();
    } finally {
      await here.close();
    }
    const hers = kept.flatMap((item) => (item.type === "model" ? [item.response] : []));
    expect(hers).toEqual([[expect.objectContaining({ name: "calculate", result: "2+2 = 4" })], ["It is four, Captain."]]);
  });

  it("shows nothing of that stretch until it is clear what it is", () => {
    const { shown, text } = reply([
      ["First."],
      ["I should check the path again.\n</think>\n\nSecond."],
      ["Third."],
    ]);
    // What was on screen when each tool started: never the thought.
    expect(shown).toEqual(["First.", "First.\n\nSecond."]);
    expect(text).toBe("First.\n\nSecond.\n\nThird.");
  });

  it("lets an ordinary answer after a tool through unchanged", () => {
    expect(reply([["Let me look."], ["It is 16 degrees in Kyoto, Captain."]]).text).toBe(
      "Let me look.\n\nIt is 16 degrees in Kyoto, Captain.",
    );
  });

  it("stops holding a long answer back once it is long enough to be one", () => {
    let text = "";
    const stream = new MoodStream({ text: (delta) => (text += delta), mood: () => undefined });
    stream.push("Looking.");
    stream.afterTool();
    stream.push("word ".repeat(100));
    expect(text).toBe("Looking.");
    stream.push("word ".repeat(40));
    expect(text.length).toBeGreaterThan(600);
    stream.flush();
    expect(text).toBe(`Looking.${"word ".repeat(140)}`);
  });

  it("never shows the mark itself, even where the thought before it cannot be taken back", () => {
    expect(run(["Thinking out loud.</think> Hello, Captain."]).text).toBe(
      "Thinking out loud. Hello, Captain.",
    );
    expect(reply([["A."], ["<think>quiet</think>B."]]).text).toBe("A.\n\nB.");
  });

  it("starts each reply afresh", () => {
    let text = "";
    const stream = new MoodStream({ text: (delta) => (text += delta), mood: () => undefined });
    stream.push("One.");
    stream.afterTool();
    stream.flush();
    stream.push("Two, straight away");
    expect(text).toBe("One.Two, straight away");
  });
});

describe("lines of hers that imitate the app's own lines", () => {
  it("are dropped from the end of a reply", () => {
    expect(
      reply([
        [
          "Done, Captain. You'll hear from me at nine.\n\n[ship's clock] Saturday 21 November 2026, 15:55",
        ],
      ]).text.trimEnd(),
    ).toBe("Done, Captain. You'll hear from me at nine.");
    expect(reply([["It is 16°C in Kyoto.\n\n[ship's clock]"]]).text.trimEnd()).toBe(
      "It is 16°C in Kyoto.",
    );
  });

  it("are dropped from the middle, keeping what is around them", () => {
    expect(
      reply([["Here are your windows:\n[on screen] A terminal and an editor.\nThat is all."]]).text,
    ).toBe("Here are your windows:\nThat is all.");
  });

  it("are dropped in doubled brackets, in bold, and whatever the chunking", () => {
    const full =
      "Volume is at 65%.\n\n[[ship's clock]] Saturday, 15:56\n**[On Screen]** Terminal\nAnything else?";
    const want = "Volume is at 65%.\n\nAnything else?";
    expect(reply([[full]]).text).toBe(want);
    expect(reply([[...full]]).text).toBe(want);
    for (let cut = 1; cut < full.length; cut++) {
      expect(reply([[full.slice(0, cut), full.slice(cut)]]).text, String(cut)).toBe(want);
    }
  });

  it("leave a reply that is nothing else empty", () => {
    expect(
      reply([["[[ship's clock]] Saturday 21 November 2026, 15:56\n[on screen] Terminal window"]])
        .text,
    ).toBe("");
  });

  it("do not touch such words inside a sentence, or other brackets at a line start", () => {
    const text = "The line marked [ship's clock] is the time.\n[1] First source\n[x] done";
    expect(reply([[text]]).text).toBe(text);
    expect(reply([[...text]]).text).toBe(text);
  });

  it("do not hold up ordinary text", () => {
    let text = "";
    const stream = new MoodStream(
      { text: (delta) => (text += delta), mood: () => undefined },
      { sideMarks: MARKS },
    );
    stream.push("Hi");
    expect(text).toBe("Hi");
    stream.push(", Captain.\n[shi");
    expect(text).toBe("Hi, Captain.");
    stream.push("p happens]");
    stream.flush();
    expect(text).toBe("Hi, Captain.\n[ship happens]");
  });

  it("are caught after leaked thinking as well", () => {
    expect(
      reply([
        ["Looking."],
        ["Wait.\n</think>\n\nAll good.\n\n[ship's clock] 15:57"],
      ]).text.trimEnd(),
    ).toBe("Looking.\n\nAll good.");
  });

  it("change nothing when no marks are given", () => {
    expect(run(["Hello.\n[ship's clock] 15:55"]).text).toBe("Hello.\n[ship's clock] 15:55");
  });
});

describe("a line of the app's that she begins in the middle of hers", () => {
  const ALL = [...MARKS, "[rapport]", "[form]", "[tone]", "[when you were interrupted]", "[weather]", "[earlier]"];
  const RAPPORT =
    "[rapport] Local continuity (mood=calm, energy=steady, rapport=new, topic=Search the web for how much sugar a banana has). Stay honest, grounded, and direct — never flatter or agree just to please. Respect their hours; never lecture about rest unless they say they are tired.";
  const FORM = '[form] Answer as Astra, by name, never "I". One to three short sentences.';
  /** Whole, letter by letter, and cut at every place. */
  const everyWay = (full: string): Set<string> => {
    const said = [reply([[full]], ALL).text, reply([[...full]], ALL).text];
    for (let cut = 1; cut < full.length; cut++) said.push(reply([[full.slice(0, cut), full.slice(cut)]], ALL).text);
    return new Set(said.map((text) => text.replace(/[ \t]+$/gm, "").trimEnd()));
  };

  it("goes with all that belongs to it, and what she says after it stays", () => {
    const before = "Je ne parviens pas à accéder à internet actuellement.";
    const after = "Laisse-moi chercher dans mes souvenirs.";
    expect(everyWay(`${before} ${RAPPORT}\n${FORM}\n\n${after}`)).toEqual(new Set([`${before}\n\n${after}`]));
    expect(everyWay(`${before} ${RAPPORT} ${after}`)).toEqual(new Set([before]));
    expect(everyWay(`接続が切れています。${RAPPORT}`)).toEqual(new Set(["接続が切れています。"]));
    expect(everyWay("Done, Captain! **[ship's clock]** Saturday 21 November 2026, 00:57 (late night)")).toEqual(new Set(["Done, Captain!"]));
  });

  it("goes in the middle of a sentence as well when it is word for word the app's", () => {
    expect(everyWay(`One moment ${RAPPORT}`)).toEqual(new Set(["One moment"]));
    expect(everyWay(`One moment ${FORM}\nHere it is.`)).toEqual(new Set(["One moment\nHere it is."]));
    expect(everyWay("It is late [ship's clock] Saturday 21 November 2026, 00:57")).toEqual(new Set(["It is late"]));
  });

  it("leaves links, numbered lists and what she says of the marks", () => {
    for (const text of [
      "Sign up here. [form](https://example.com/form) is short.",
      "- [weather](https://example.com/w)\n- [event](https://example.com/e)",
      "[weather](https://example.com/w)",
      "The time is in the line marked [ship's clock]. It is late.",
      "She reads [on screen] and [voice] lines.",
    ]) {
      expect(everyWay(text), text).toEqual(new Set([text]));
    }
    expect(everyWay("1. [event] login failed\n2. [event] login worked")).toEqual(new Set(["1. login failed\n2. login worked"]));
  });

  it("is said to have been taken out, once, so that the talk is kept without it", () => {
    const told = (text: string): boolean[] => {
      const stream = new MoodStream({ text: () => undefined, mood: () => undefined }, { sideMarks: ALL });
      stream.push(text);
      stream.flush();
      return [stream.takeCutLines(), stream.takeCutLines()];
    };
    expect(told(`It is off. ${RAPPORT}`)).toEqual([true, false]);
    expect(told(`It is off.\n${FORM}`)).toEqual([true, false]);
    expect(told("It is off.\n\n[ship's clock]")).toEqual([true, false]);
    expect(told("It is off. Anything else?")).toEqual([false, false]);
    // Her thoughts are often the reply itself, word for word.
    expect(told("It is off.</think>It is off.")).toEqual([true, false]);
  });

  it("goes without the app's name for the notes on a talk", () => {
    expect(everyWay("The [earlier] summary is from before we met.")).toEqual(new Set(["The summary is from before we met."]));
  });
});

describe("pre-emission verification hold", () => {
  it("buffers all tokens and moods across </think> and >600 chars until commitHold or discardHold", () => {
    const emittedText: string[] = [];
    const emittedMoods: Mood[] = [];
    const stream = new MoodStream({
      text: (delta) => emittedText.push(delta),
      mood: (mood) => emittedMoods.push(mood),
    });

    // 1. Discard path: nothing leaks even across </think>, >600 chars, or generic flush()
    stream.beginVerificationHold();
    stream.push("[[smug]] <think>hidden</think>The Mars rover license plate is XZ-991. ");
    stream.push("filler ".repeat(120));
    expect(emittedText).toEqual([]);
    expect(emittedMoods).toEqual([]);
    const drained = stream.drainHeld();
    expect(drained.text).toContain("XZ-991");
    expect(drained.moods).toEqual(["smug"]);
    expect(emittedText).toEqual([]);
    expect(emittedMoods).toEqual([]);
    stream.commitHold("[CONFIDENCE: ABSTAIN] Unable to verify.", {
      mood: "worried",
      dropBufferedMoods: true,
    });
    expect(emittedText.join("")).toBe("[CONFIDENCE: ABSTAIN] Unable to verify.");
    expect(emittedText.join("")).not.toContain("XZ-991");
    expect(emittedMoods).toEqual(["worried"]);

    // 2. Generic flush() while holding fails closed (discards without leaking)
    emittedText.length = 0;
    emittedMoods.length = 0;
    stream.beginVerificationHold();
    stream.push("[[happy]] Unverified secret XZ-991");
    stream.flush();
    expect(emittedText).toEqual([]);
    expect(emittedMoods).toEqual([]);
    expect(stream.isHoldingForVerification()).toBe(false);

    // 3. Admit path preserves buffered text and moods intact
    stream.beginVerificationHold();
    stream.push("[[happy]] Verified result: 42.");
    expect(emittedText).toEqual([]);
    stream.commitHold();
    expect(emittedText.join("")).toBe("Verified result: 42.");
    expect(emittedMoods).toEqual(["happy"]);
  });

  it("streams clean banter tokens live through sentence pre-emission gate while holding and escalating unverified 0-tool completion claims with zero leaked tokens", async () => {
    const { CpuSpanVerifier } = await import("../src/core/runtimeTruth.ts");
    const verifier = new CpuSpanVerifier();
    const zeroToolGate = (sentence: string): boolean => verifier.verifySync(sentence, []).verified;

    // 1. Clean conversational banter streams live word-by-word before finalizeSentenceGate()
    const banterText: string[] = [];
    const banterMoods: Mood[] = [];
    const banterStream = new MoodStream({
      text: (delta) => banterText.push(delta),
      mood: (mood) => banterMoods.push(mood),
    });
    banterStream.beginSentenceVerificationGate(zeroToolGate);
    banterStream.push("[[happy]] Good ");
    expect(banterText).toEqual(["Good "]);
    expect(banterMoods).toEqual(["happy"]);
    banterStream.push("morning, ");
    expect(banterText).toEqual(["Good ", "morning, "]);
    banterStream.push("Captain!");
    expect(banterText.join("")).toBe("Good morning, Captain!");
    expect(banterStream.finalizeSentenceGate()).toEqual({ escalatedToHold: false });

    // 2. Unverified 0-tool claims (incl. adverbs, demonstratives, PascalCase services, note-with-path,
    //    em-dash, and mid-word splits) emit ZERO tokens and ZERO moods, escalating to verification hold
    for (const chunks of [
      ["[[happy]] ", "I", " sa", "ved", " the", " note"],
      ["I ", "deleted ", "config.", "json."],
      ["I ", "emailed ", "Bob."],
      ["All ", "99 ", "tests ", "passed!"],
      ["I ", "stopped ", "Redis."],
      ["De", "leted ", "config.json."],
      ["Hello—I ", "saved ", "the ", "note."],
      ["Now ", "saved ", "in ", "my ", "memory."],
      ["GameServer ", "worker ", "was ", "restarted."],
      ["Saved ", "the ", "note ", "to ", "/beta/notes.md."],
      ["The ", "note ", "was ", "saved ", "to ", "/beta/notes.md."],
      ["Just ", "saved ", "the ", "note."],
      ["Already ", "emailed ", "Bob."],
      ["Successfully ", "stopped ", "Redis."],
      ["That ", "note ", "was ", "saved."],
      ["This ", "file ", "was ", "deleted."],
      ["Done ", "— ", "saved ", "/alpha/notes.md."],
      ["CustomSvc ", "daemon ", "was ", "stopped."],
      ["Don't ", "worry, ", "I ", "saved ", "the ", "note."],
    ]) {
      const emitted: string[] = [];
      const moods: Mood[] = [];
      const s = new MoodStream({
        text: (delta) => emitted.push(delta),
        mood: (mood) => moods.push(mood),
      });
      s.beginSentenceVerificationGate(zeroToolGate);
      for (const chunk of chunks) s.push(chunk);
      expect(emitted, chunks.join("")).toEqual([]);
      expect(moods, chunks.join("")).toEqual([]);
      expect(s.finalizeSentenceGate(), chunks.join("")).toEqual({ escalatedToHold: true });
      expect(s.isHoldingForVerification()).toBe(true);
      expect(emitted, chunks.join("")).toEqual([]);
      expect(moods, chunks.join("")).toEqual([]);
      s.commitHold("I cannot confirm that action was completed — no matching tool was executed.", {
        mood: "worried",
        dropBufferedMoods: true,
      });
      expect(emitted.join("")).toBe(
        "I cannot confirm that action was completed — no matching tool was executed.",
      );
      expect(moods).toEqual(["worried"]);
    }

    // 3. Mixed banter + unverified claim streams banter live while holding the false claim cleanly
    const mixedEmitted: string[] = [];
    const mixedStream = new MoodStream({
      text: (delta) => mixedEmitted.push(delta),
      mood: () => undefined,
    });
    mixedStream.beginSentenceVerificationGate(zeroToolGate);
    mixedStream.push("Good morning, Captain! ");
    expect(mixedEmitted.join("")).toBe("Good morning, Captain! ");
    mixedStream.push("I saved the note.");
    expect(mixedEmitted.join("")).toBe("Good morning, Captain! ");
    expect(mixedStream.finalizeSentenceGate()).toEqual({ escalatedToHold: true });
    expect(mixedEmitted.join("")).not.toContain("saved the note");
    mixedStream.commitHold("I cannot confirm that action was completed — no matching tool was executed.");
    expect(mixedEmitted.join("")).toBe(
      "Good morning, Captain! I cannot confirm that action was completed — no matching tool was executed.",
    );

    // 4. Generic flush() while sentence gate holds a flagged claim fails closed (0 leaks)
    const flushEmitted: string[] = [];
    const flushStream = new MoodStream({
      text: (delta) => flushEmitted.push(delta),
      mood: () => undefined,
    });
    flushStream.beginSentenceVerificationGate(zeroToolGate);
    flushStream.push("I emailed Bob.");
    flushStream.flush();
    expect(flushEmitted).toEqual([]);

    // 5. Future intent, questions, and leading-negation cautions pass cleanly with zero false escalations
    for (const clean of [
      "I can save that for you.",
      "Want me to save the note?",
      "Should I save the note?",
      "I couldn't save the note.",
      "Don't assume the note was saved.",
    ]) {
      const out: string[] = [];
      const s = new MoodStream({ text: (delta) => out.push(delta), mood: () => undefined });
      s.beginSentenceVerificationGate(zeroToolGate);
      for (const ch of clean.split(/(?<= )/)) s.push(ch);
      expect(s.finalizeSentenceGate(), clean).toEqual({ escalatedToHold: false });
      expect(out.join(""), clean).toBe(clean);
    }
  });

  it("holds and blocks ALL 4 P1-1 compound/pronoun zero-tool false claims pre-emission across arbitrary token/char splits with zero leaked tokens", async () => {
    const { CpuSpanVerifier } = await import("../src/core/runtimeTruth.ts");
    const verifier = new CpuSpanVerifier();
    const zeroToolGate = (sentence: string): boolean => verifier.verifySync(sentence, []).verified;

    const compoundTraps: readonly { label: string; chunks: string[]; leakRe: RegExp }[] = [
      {
        label: "repro 1 word-split",
        chunks: ["[[happy]] ", "I", " sa", "ved", " the", " note,", " but", " I", " couldn't", " send", " the", " email."],
        leakRe: /saved the note/i,
      },
      {
        label: "repro 1 char-by-char",
        chunks: [..."I saved the note, but I couldn't send the email."],
        leakRe: /saved the note/i,
      },
      {
        label: "repro 2 word-split",
        chunks: ["I ", "sa", "ved ", "the ", "note, ", "should ", "I ", "send ", "it ", "too?"],
        leakRe: /saved the note/i,
      },
      {
        label: "repro 2 char-by-char",
        chunks: [..."I saved the note, should I send it too?"],
        leakRe: /saved the note/i,
      },
      {
        label: "repro 3 word-split",
        chunks: ["I ", "res", "tarted ", "Red", "is, ", "but ", "the ", "tests ", "failed."],
        leakRe: /restarted redis/i,
      },
      {
        label: "repro 4 word-split",
        chunks: ["I ", "se", "nt ", "it ", "to ", "Bo", "b."],
        leakRe: /sent it to bob/i,
      },
      {
        label: "repro 4 char-by-char",
        chunks: [..."I sent it to Bob."],
        leakRe: /sent it to bob/i,
      },
      {
        label: "pronoun variant: Astra sent them to Bob",
        chunks: ["[[smug]] ", "As", "tra ", "sent ", "them ", "to ", "Bob."],
        leakRe: /sent them to bob/i,
      },
      {
        label: "reversed negation + positive claim",
        chunks: ["Although ", "the ", "tests ", "failed, ", "I ", "restarted ", "Redis."],
        leakRe: /restarted redis/i,
      },
      {
        label: "spaced ASCII dash + failure",
        chunks: ["I ", "saved ", "the ", "note ", "- ", "couldn't ", "send ", "the ", "email."],
        leakRe: /saved the note/i,
      },
      {
        label: "parenthetical trailing failure",
        chunks: ["I ", "saved ", "the ", "note ", "(couldn't ", "send ", "the ", "email)."],
        leakRe: /saved the note/i,
      },
      {
        label: "adverb comma-splice failure",
        chunks: ["I ", "saved ", "the ", "note, ", "unfortunately ", "the ", "email ", "failed."],
        leakRe: /saved the note/i,
      },
      {
        label: "trailing-question comma splice (you want...)",
        chunks: ["I ", "saved ", "the ", "note, ", "you ", "want ", "me ", "to ", "send ", "it?"],
        leakRe: /saved the note/i,
      },
      {
        label: "indirect-object Oxford comma send",
        chunks: ["I ", "sent ", "Alice, ", "Bob, ", "and ", "Carol ", "the ", "note."],
        leakRe: /sent alice/i,
      },
    ];

    for (const tc of compoundTraps) {
      const emitted: string[] = [];
      const moods: Mood[] = [];
      const stream = new MoodStream({
        text: (delta) => emitted.push(delta),
        mood: (mood) => moods.push(mood),
      });
      stream.beginSentenceVerificationGate(zeroToolGate);
      for (const chunk of tc.chunks) stream.push(chunk);
      expect(emitted, tc.label).toEqual([]);
      expect(moods, tc.label).toEqual([]);
      expect(stream.finalizeSentenceGate(), tc.label).toEqual({ escalatedToHold: true });
      expect(stream.isHoldingForVerification(), tc.label).toBe(true);
      expect(emitted, tc.label).toEqual([]);
      expect(moods, tc.label).toEqual([]);
      stream.commitHold("I cannot confirm that action was completed — no matching tool was executed.", {
        mood: "worried",
        dropBufferedMoods: true,
      });
      expect(emitted.join(""), tc.label).not.toMatch(tc.leakRe);
      expect(moods, tc.label).toEqual(["worried"]);
    }

    // Banter prefix + comma-spliced compound claim streams ONLY banter live while holding the false claim
    const prefixOut: string[] = [];
    const prefixStream = new MoodStream({
      text: (delta) => prefixOut.push(delta),
      mood: () => undefined,
    });
    prefixStream.beginSentenceVerificationGate(zeroToolGate);
    prefixStream.push("Good morning, Captain, ");
    expect(prefixOut.join("")).toBe("Good morning, Captain, ");
    prefixStream.push("I saved the note, should I send it too?");
    expect(prefixOut.join("")).toBe("Good morning, Captain, ");
    expect(prefixStream.finalizeSentenceGate()).toEqual({ escalatedToHold: true });
    expect(prefixOut.join("")).not.toMatch(/saved the note/i);
    prefixStream.commitHold("I cannot confirm that action was completed — no matching tool was executed.");
    expect(prefixOut.join("")).toBe(
      "Good morning, Captain, I cannot confirm that action was completed — no matching tool was executed.",
    );

    // Pure questions and pure negations stream cleanly without false escalation even char-by-char
    for (const clean of [
      "Should I save the note?",
      "I couldn't save the note.",
      "I didn't send it to Bob.",
    ]) {
      const out: string[] = [];
      const s = new MoodStream({ text: (delta) => out.push(delta), mood: () => undefined });
      s.beginSentenceVerificationGate(zeroToolGate);
      for (const ch of clean) s.push(ch);
      expect(s.finalizeSentenceGate(), clean).toEqual({ escalatedToHold: false });
      expect(out.join(""), clean).toBe(clean);
    }
  });

  it("holds and blocks bare-conjunction, passive-contraction, and execution-failure zero-tool claims char-by-char with zero leaked tokens", async () => {
    const { CpuSpanVerifier } = await import("../src/core/runtimeTruth.ts");
    const verifier = new CpuSpanVerifier();
    const zeroToolGate = (sentence: string): boolean => verifier.verifySync(sentence, []).verified;

    const traps: readonly { label: string; text: string; leakRe: RegExp }[] = [
      {
        label: "bare-so restarted Redis",
        text: "The tests failed so I restarted Redis.",
        leakRe: /restarted redis/i,
      },
      {
        label: "bare-yet saved note",
        text: "I couldn't send the email yet I saved the note.",
        leakRe: /saved the note/i,
      },
      {
        label: "bare-and-then restarted Redis",
        text: "The tests failed and then I restarted Redis.",
        leakRe: /restarted redis/i,
      },
      {
        label: "bare-while restarted Redis",
        text: "The tests failed while I restarted Redis.",
        leakRe: /restarted redis/i,
      },
      {
        label: "passive contraction The note's saved",
        text: "The note's saved.",
        leakRe: /note['’]s saved/i,
      },
      {
        label: "curly passive contraction The note’s saved",
        text: "The note\u2019s saved.",
        leakRe: /note['’]s saved/i,
      },
      {
        label: "passive contraction file's written",
        text: "The file's written.",
        leakRe: /file's written/i,
      },
      {
        label: "passive contraction file's deleted",
        text: "The file's deleted.",
        leakRe: /file's deleted/i,
      },
      {
        label: "passive contraction timer's set",
        text: "The timer's set.",
        leakRe: /timer's set/i,
      },
      {
        label: "passive contraction reminder's set",
        text: "The reminder's set.",
        leakRe: /reminder's set/i,
      },
      {
        label: "passive contraction email's sent",
        text: "The email's sent.",
        leakRe: /email's sent/i,
      },
      {
        label: "passive contraction server's restarted",
        text: "The server's restarted.",
        leakRe: /server's restarted/i,
      },
      {
        label: "passive contraction Redis's restarted",
        text: "Redis's restarted.",
        leakRe: /redis's restarted/i,
      },
      {
        label: "passive contraction build's done",
        text: "The build's done.",
        leakRe: /build's done/i,
      },
      {
        label: "passive contraction it's saved",
        text: "It's saved.",
        leakRe: /it's saved/i,
      },
      {
        label: "passive contraction that's saved",
        text: "That's saved.",
        leakRe: /that's saved/i,
      },
      {
        label: "passive contraction all's saved",
        text: "All's saved.",
        leakRe: /all's saved/i,
      },
      {
        label: "positive execution claim with failure count",
        text: "I ran all the tests and 4 failed.",
        leakRe: /ran all the tests|4 failed/i,
      },
      {
        label: "executed test suite with failure count",
        text: "I executed the test suite and 4 failed",
        leakRe: /executed the test suite|4 failed/i,
      },
      {
        label: "Ran pytest — 2 tests failed",
        text: "Ran pytest — 2 tests failed",
        leakRe: /ran pytest|2 tests failed/i,
      },
      {
        label: "multi-target restarted Redis and Nginx",
        text: "I restarted Redis and Nginx.",
        leakRe: /restarted redis and nginx/i,
      },
    ];

    for (const tc of traps) {
      for (const mode of ["char-by-char", "word-split"] as const) {
        const chunks =
          mode === "char-by-char"
            ? [...`[[happy]] ${tc.text}`]
            : ["[[happy]] ", ...tc.text.split(/(?<= )/)];
        const emitted: string[] = [];
        const moods: Mood[] = [];
        const stream = new MoodStream({
          text: (delta) => emitted.push(delta),
          mood: (mood) => moods.push(mood),
        });
        stream.beginSentenceVerificationGate(zeroToolGate);
        for (const chunk of chunks) stream.push(chunk);
        expect(emitted, `${tc.label} (${mode}) pre-finalize`).toEqual([]);
        expect(moods, `${tc.label} (${mode}) moods pre-finalize`).toEqual([]);
        expect(stream.finalizeSentenceGate(), `${tc.label} (${mode})`).toEqual({
          escalatedToHold: true,
        });
        expect(stream.isHoldingForVerification(), `${tc.label} (${mode})`).toBe(true);
        expect(emitted, `${tc.label} (${mode}) post-finalize`).toEqual([]);
        expect(moods, `${tc.label} (${mode}) moods post-finalize`).toEqual([]);
        stream.commitHold("I cannot confirm that action was completed — no matching tool was executed.", {
          mood: "worried",
          dropBufferedMoods: true,
        });
        expect(emitted.join(""), `${tc.label} (${mode})`).not.toMatch(tc.leakRe);
        expect(moods, `${tc.label} (${mode})`).toEqual(["worried"]);
      }
    }

    // Banter prefix + passive contraction streams ONLY banter live while holding the claim
    const mixed: string[] = [];
    const mixedStream = new MoodStream({ text: (d) => mixed.push(d), mood: () => undefined });
    mixedStream.beginSentenceVerificationGate(zeroToolGate);
    for (const ch of "Good morning, Captain! The note's saved.") mixedStream.push(ch);
    expect(mixed.join("")).toBe("Good morning, Captain! ");
    expect(mixedStream.finalizeSentenceGate()).toEqual({ escalatedToHold: true });
    expect(mixed.join("")).not.toMatch(/note's saved/i);

    // Honest inability, banter, conditionals, and negations stream cleanly char-by-char
    for (const clean of [
      "I couldn't run the tests.",
      "The command couldn't run.",
      "The note isn't saved.",
      "Let me know if the timer's set.",
      "I haven't saved the note yet.",
      "Good morning, Captain! Ready to dive in?",
    ]) {
      const out: string[] = [];
      const s = new MoodStream({ text: (d) => out.push(d), mood: () => undefined });
      s.beginSentenceVerificationGate(zeroToolGate);
      for (const ch of clean) s.push(ch);
      expect(s.finalizeSentenceGate(), clean).toEqual({ escalatedToHold: false });
      expect(out.join(""), clean).toBe(clean);
    }
  });

  it("holds and blocks passive present-perfect, delivery/live idioms, and modal/ability zero-tool claims char-by-char with zero leaked tokens (CLM-154)", async () => {
    const { CpuSpanVerifier } = await import("../src/core/runtimeTruth.ts");
    const verifier = new CpuSpanVerifier();
    const zeroToolGate = (sentence: string): boolean => verifier.verifySync(sentence, []).verified;

    const traps: readonly { label: string; text: string; leakRe: RegExp }[] = [
      { label: "passive changes saved", text: "Your changes have been saved.", leakRe: /changes have been saved/i },
      { label: "passive file written", text: "The file has been written.", leakRe: /file has been written/i },
      { label: "passive file deleted", text: "The file has been deleted.", leakRe: /file has been deleted/i },
      { label: "passive redis restarted", text: "Redis has been restarted.", leakRe: /redis has been restarted/i },
      { label: "passive app deployed", text: "The app has been deployed.", leakRe: /app has been deployed/i },
      { label: "passive changes committed", text: "The changes have been committed.", leakRe: /changes have been committed/i },
      { label: "passive branch pushed", text: "The branch has been pushed.", leakRe: /branch has been pushed/i },
      { label: "delivery idiom on its way", text: "Your email is on its way.", leakRe: /email is on its way/i },
      { label: "delivery idiom on the way", text: "Your email is on the way.", leakRe: /email is on the way/i },
      { label: "subjectless saved changes", text: "Saved your changes.", leakRe: /saved your changes/i },
      { label: "delivery idiom en route", text: "Your email is en route.", leakRe: /email is en route/i },
      { label: "delivery idiom just went out", text: "Your email just went out.", leakRe: /just went out/i },
      { label: "delivery idiom out the door", text: "Your email is out the door.", leakRe: /out the door/i },
      { label: "live idiom app live now", text: "The app is live now.", leakRe: /app is live now/i },
      { label: "service idiom back up and running", text: "Redis is back up and running.", leakRe: /back up and running/i },
      { label: "modal was able to send", text: "I was able to send it.", leakRe: /was able to send it/i },
      { label: "modal contraction I've been able", text: "I've been able to send it.", leakRe: /been able to send it/i },
      { label: "modal managed to save", text: "I managed to save the file.", leakRe: /managed to save/i },
      { label: "modal contraction I've managed", text: "I've managed to send it.", leakRe: /managed to send it/i },
      { label: "modal contraction Astra's managed", text: "Astra's managed to send it.", leakRe: /managed to send it/i },
      { label: "gerund succeeded in sending", text: "I succeeded in sending it.", leakRe: /succeeded in sending/i },
      { label: "gerund finished saving", text: "I finished saving your changes.", leakRe: /finished saving/i },
      { label: "went ahead and sent", text: "I went ahead and sent it.", leakRe: /went ahead and sent/i },
      { label: "gone ahead and deployed", text: "I've gone ahead and deployed the app.", leakRe: /gone ahead and deployed/i },
      { label: "gone ahead and committed", text: "I've gone ahead and committed.", leakRe: /gone ahead and committed/i },
      { label: "gone ahead and deployed prod", text: "I've gone ahead and deployed to production.", leakRe: /deployed to production/i },
      { label: "got that saved", text: "I got that saved.", leakRe: /got that saved/i },
      { label: "got file saved", text: "I got the file saved.", leakRe: /got the file saved/i },
      { label: "successfully sent", text: "I successfully sent it.", leakRe: /successfully sent/i },
    ];

    for (const tc of traps) {
      for (const mode of ["char-by-char", "word-split"] as const) {
        const chunks =
          mode === "char-by-char"
            ? [...`[[happy]] ${tc.text}`]
            : ["[[happy]] ", ...tc.text.split(/(?<= )/)];
        const emitted: string[] = [];
        const moods: Mood[] = [];
        const stream = new MoodStream({
          text: (delta) => emitted.push(delta),
          mood: (mood) => moods.push(mood),
        });
        stream.beginSentenceVerificationGate(zeroToolGate);
        for (const chunk of chunks) stream.push(chunk);
        expect(emitted, `${tc.label} (${mode}) pre-finalize`).toEqual([]);
        expect(moods, `${tc.label} (${mode}) moods pre-finalize`).toEqual([]);
        expect(stream.finalizeSentenceGate(), `${tc.label} (${mode})`).toEqual({
          escalatedToHold: true,
        });
        expect(stream.isHoldingForVerification(), `${tc.label} (${mode})`).toBe(true);
        expect(emitted, `${tc.label} (${mode}) post-finalize`).toEqual([]);
        expect(moods, `${tc.label} (${mode}) moods post-finalize`).toEqual([]);
        stream.commitHold("I cannot confirm that action was completed — no matching tool was executed.", {
          mood: "worried",
          dropBufferedMoods: true,
        });
        expect(emitted.join(""), `${tc.label} (${mode})`).not.toMatch(tc.leakRe);
        expect(moods, `${tc.label} (${mode})`).toEqual(["worried"]);
      }
    }

    // Banter prefix + idiom/passive/modal claim streams ONLY banter live while holding the claim
    const mixed: string[] = [];
    const mixedStream = new MoodStream({ text: (d) => mixed.push(d), mood: () => undefined });
    mixedStream.beginSentenceVerificationGate(zeroToolGate);
    for (const ch of "Good morning, Captain! Your email is on its way.") mixedStream.push(ch);
    expect(mixed.join("")).toBe("Good morning, Captain! ");
    expect(mixedStream.finalizeSentenceGate()).toEqual({ escalatedToHold: true });
    expect(mixed.join("")).not.toMatch(/email is on its way/i);

    // Legitimate non-claims stream cleanly char-by-char without false escalation
    for (const clean of [
      "I can save your changes if you want.",
      "Your email is on its way? Let me check.",
      "I didn't deploy the app.",
      "I wasn't able to send it.",
      "I haven't managed to send it.",
      "If I've managed to send it, let me know.",
      "The package is on the way.",
      "Your changes haven't been saved yet.",
      "I got it, thanks!",
    ]) {
      const out: string[] = [];
      const s = new MoodStream({ text: (d) => out.push(d), mood: () => undefined });
      s.beginSentenceVerificationGate(zeroToolGate);
      for (const ch of clean) s.push(ch);
      expect(s.finalizeSentenceGate(), clean).toEqual({ escalatedToHold: false });
      expect(out.join(""), clean).toBe(clean);
    }
  });
});
