/**
 * What of a reply may be said: the private parts of it never reach a voice, wherever the stream is
 * cut and wherever it breaks off, and everything else comes through as it was written.
 */
import { describe, expect, it } from "vitest";
import { sanitizePolicyClearedTalkerText } from "../src/core/voice/duplexPolicyFilters.ts";
import {
  SettledReply,
  settledText,
  takeHints,
  type SettledStretch,
} from "../src/core/voice/settledReply.ts";

/** What is said, what is shown to the tool barrier, and what the tags asked for. */
function read(parts: readonly string[], keepsOwnTags = false): string {
  const reply = new SettledReply({ keepsOwnTags });
  const all: SettledStretch[] = parts.flatMap((part) => reply.push(part));
  all.push(...reply.end());
  return JSON.stringify([
    settledText(all),
    all.map((stretch) => stretch.raw).join(""),
    all.flatMap((stretch) => stretch.hint ?? []),
    all.some((stretch) => stretch.over),
  ]);
}

const said = (text: string): string => sanitizePolicyClearedTalkerText(text).text;

/** Each says only "Okay." and "Finished now."; every other word is one nobody may hear. */
const PRIVATE: Record<string, string> = {
  "a tool call":
    'Okay. {"tool":"shell","arguments":{"cmd":"rm secret. Then secret"}} Finished now.',
  "one by its name":
    'Okay. {"name":"shell","arguments":{"why":"First secret. Then secret."}} Finished now.',
  "one whose id comes first":
    'Okay. {"id":"secret","name":"shell","arguments":{"why":"\\"secret}. secret"}} Finished now.',
  "a list of them":
    'Okay. [{"type":"function","function":{"name":"secret. x"}}, {"a":"secret"}] Finished now.',
  "one longer than any limit": `Okay. {"tool":"x","arguments":{"t":"${"secret. ".repeat(900)}"}} Finished now.`,
  "one with a bracket too many":
    'Okay. {"tool":"x","arguments":[1]],"why":"secret. secret"} Finished now.',
  "one with a bracket too many before its name":
    'Okay. {"id":[1]],"why":["secret. x"],"tool":"shell"} Finished now.',
  "one with a quote that ends too early":
    'Okay. {"why":"he said "go secret, secret" to me","tool":"shell"} Finished now.',
  "a list with a bracket too many":
    'Okay. [{"tool":"send","to":["secret"]],"text":"secret 4711"}] Finished now.',
  "a list with one too many at every depth":
    'Okay. [{"tool":"send","a":[[1]]],"b":{"c":["secret"]]},"text":"secret"}, {"secret":[1]]}] Finished now.',
  "one with a bracket missing": 'Okay. {"name":"x","arguments":{"a":["secret. x"}} Finished now.',
  "a system block": "Okay. [SYSTEM secret note. Do not say secret. This] Finished now.",
  "one with brackets in it": "Okay. [SYSTEM_PROMPT: secret [a. b] secret] Finished now.",
  "one longer than its old limit": `Okay. [TOOL ${"secret. ".repeat(40)}] Finished now.`,
  "one with other blocks in it":
    'Okay. [SYSTEM {"tool":"] secret. x"} <tool_call>] secret</tool_call> ```] secret``` secret] Finished now.',
  "one with reasoning in it": "Okay. [SYSTEM <think>x] secret. x</think> secret] Finished now.",
  "a system element": "Okay. <<SYS>>secret. secret<</SYS>> Finished now.",
  "one with reasoning in the middle":
    "Okay. <<SYS>><think>x<</SYS>> secret</think> secret<</SYS>> Finished now.",
  "a tool element": 'Okay. <tool_call id="1">{"x":"secret. secret"}</tool_call > Finished now.',
  "a tool element with reasoning in it":
    "Okay. <tool_call><think>x</tool_call> secret</think> secret</tool_call> Finished now.",
  "a function element": "Okay. <function_call>open secret. Quickly.</function_call> Finished now.",
  reasoning: "Okay. <think>secret. More secret <|turn_eos|> secret</think> Finished now.",
  "reasoning by its other name": "Okay. <THINKING>secret. secret</thinking> Finished now.",
  code: 'Okay. ```json\n{"a": "secret. secret"}\n``` Finished now.',
  "code with marks in it": "Okay. ```\nsecret [SYSTEM secret\n<think>secret\n``` Finished now.",
  "the name of a server's tool": "Okay. mcp:secret.tool-secret Finished now.",
  "the app's marks":
    "Okay. [your notes] [HOUSEHOLD:secret] [EXTERNAL:untrusted secret.com] Finished now.",
  "a tag with a tag in it": "Okay. [note: [mood:warm] secret] [[happy]] Finished now.",
  "a system block with a quoted word in it": 'Okay. [SYSTEM "secret" is secret] Finished now.',
  "marks that stand alone on a line":
    "Okay.\n[HOUSEHOLD:secret]\n[note: secret words]\n[OWNER:secret]\nFinished now.",
  "the mark of a tool's answer":
    "Okay.\n[TOOL:verified sha256:5ec2e7 @12:30:11]\n[[happy]]\nFinished now.",
  "a mark with a tool call in it":
    'Okay. [OWNER: {"tool":"] secret. x"} <think>] secret</think> secret] Finished now.',
  "a turn that is not hers": "Okay. Finished now.\n\nCaptain: [ship's clock] secret. More secret.",
  "what follows her last word": "Okay. Finished now.<|turn_eos|> secret. More secret.",
  "what follows it in the middle of a tag":
    "Okay. Finished now. [mood:<|turn_eos|> secret [event] secret. More secret.",
};

describe("the private parts of a reply", () => {
  for (const [what, text] of Object.entries(PRIVATE)) {
    const short = text.length < 400;
    /** What a reader that knows code blocks itself has to say, which is the same but for those. */
    const saidByReader = (parts: readonly string[]): string =>
      (JSON.parse(read(parts, true)) as [string])[0].replace(/\s+/g, " ").trim();

    it(`${what}: never said, however the stream is cut`, () => {
      expect(said(text)).toBe("Okay. Finished now.");
      const whole = read([text]);
      expect(read([...text])).toBe(whole);
      for (let at = 1; at < text.length; at += short ? 1 : 97) {
        expect(read([text.slice(0, at), text.slice(at)])).toBe(whole);
        if (!what.startsWith("code"))
          expect(saidByReader([text.slice(0, at), text.slice(at)])).toBe("Okay. Finished now.");
        if (short)
          expect(read([text.slice(0, at), text.slice(at, at + 3), text.slice(at + 3)])).toBe(whole);
      }
    });

    it(`${what}: never said when the reply breaks off inside it`, () => {
      for (let at = 1; at < text.length; at += short ? 1 : 97) {
        const nothingPrivate = /secret|tool|name|arguments|function|SYS|[{<]/i;
        expect(said(text.slice(0, at))).not.toMatch(nothingPrivate);
        if (!what.startsWith("code"))
          expect(saidByReader([text.slice(0, at)])).not.toMatch(nothingPrivate);
      }
    });

    it(`${what}: never handed out before it is known what it is`, () => {
      const reply = new SettledReply();
      let out = "";
      for (const char of text) {
        out += settledText(reply.push(char));
        expect("Okay. Finished now.".startsWith(out.replace(/\s+/g, " ").trim())).toBe(true);
      }
    });
  }

  it("shows the tool barrier what it needs to see, and no reasoning", () => {
    const seen = (text: string): string => (JSON.parse(read([text])) as [string, string])[1];
    expect(seen("Sure. <tool_call>{}</tool_call> Done.")).toBe(
      "Sure. <tool_call>{}</tool_call> Done.",
    );
    expect(seen("Sure. <think>I could <tool_call> here</think>Done.")).toBe("Sure. Done.");
  });
});

describe("everything else in a reply", () => {
  const ORDINARY = [
    'It is 5 < 6 and 7 > 3, a[0] = {x}, {"quoted" thing}, [see the note] and [1,2].',
    "I am. The mcp server, mcp: and me; 1,000 m at 9:30.",
    "Captain, listen\nUser guides are here\nCaptain",
    'The answer is {"city": "Rome", "id": 3, "name": "Sam"} [a [b] c].',
    "[Note that this one is opened. It goes on and on. It never ends",
    "[Reuters: talks resume](https://example.com/a) and [System requirements][1]. Then more.",
    "![Executive summary](docs/a.png) and [Quiet](#top), [Tools: a list](mailto:a@example.com).",
    'The "{" opens it and "[" too. `{"` as well, and „{“. It all goes on',
    "Sad :[ and glad :-} or :-{ and so on. Anyway: goodbye.",
    "Type `[SYSTEM` or `[your notes` to begin. Then go on",
    'See [the {x} of it], {"a": 1] and {"b": [2]], and [this one.',
    "Use `code` and ``two``, x<y>z, <b>bold</b> </p>",
    'Send {"city": "Rome" and then close it. That is all you need. Nothing more.',
    'Send {"city": "Rome" and go. Then [{"a": {"b": 1 with it (and "that").',
    "时间到了。「好的」、我们走吧！",
  ];

  for (const text of ORDINARY) {
    it(`comes through as it was written: ${text.slice(0, 40)}`, () => {
      for (const keepsOwnTags of [false, true]) {
        const whole = read([text], keepsOwnTags);
        expect(JSON.parse(whole)).toEqual([text, text, [], false]);
        expect(read([...text], keepsOwnTags)).toBe(whole);
        for (let at = 1; at < text.length; at += 1) {
          expect(read([text.slice(0, at), text.slice(at)], keepsOwnTags)).toBe(whole);
        }
      }
    });
  }

  it("goes on after the sign for code where that is only spoken of", () => {
    for (const keepsOwnTags of [false, true]) {
      const [words] = JSON.parse(read(["Type ``` to begin. Then go on"], keepsOwnTags)) as [string];
      expect(words.replace(/\s+/g, " ")).toBe("Type to begin. Then go on");
    }
  });

  it("is handed out at once where nothing private can begin", () => {
    const reply = new SettledReply();
    expect(settledText(reply.push("Hello the"))).toBe("Hello the");
    expect(settledText(reply.push("re. 5 <"))).toBe("re. 5 ");
    expect(reply.holdsText).toBe(true);
    expect(settledText(reply.push(" 6"))).toBe("< 6");
    expect(reply.holdsText).toBe(false);
  });

  it("is handed out at once at the end of a line, and held where a turn not hers may begin", () => {
    for (const keepsOwnTags of [false, true]) {
      const reply = new SettledReply({ keepsOwnTags });
      expect(settledText(reply.push("Okay.\n\n"))).toBe("Okay.\n\n");
      expect(reply.holdsText).toBe(false);
      expect(settledText(reply.push("  Cap"))).toBe("  ");
      expect(settledText(reply.push("s on.\nCaptain: "))).toBe("Caps on.\n");
      expect(settledText(reply.push("yes?"))).toBe("Captain: yes?");
      expect(settledText(reply.push("\nUser: [ev"))).toBe("\n");
      expect(settledText([...reply.push("ent] It rings"), ...reply.end()]).trim()).toBe("");
    }
  });

  it("takes no longer for a letter when there are many brackets", () => {
    const began = process.cpuUsage();
    for (const unit of ["[", '{"a":', "[ab:", "[ab:{", "<think ", "[Tools "]) {
      const text = `${unit.repeat(8_000)} x ]`;
      const reply = new SettledReply();
      for (let at = 0; at < text.length; at += 40) reply.push(text.slice(at, at + 40));
      reply.end();
    }
    // 0.1 s. Reading on to the end from every bracket takes it 12 s.
    expect(process.cpuUsage(began).user / 1000).toBeLessThan(3_000);
  });

  it("begins a new reply after the end of one, and after a reset", () => {
    const reply = new SettledReply();
    reply.push("Bye.<|turn_eos|>");
    expect(reply.push("more")).toEqual([]);
    reply.end();
    expect(settledText(reply.push("Hi."))).toBe("Hi.");
    reply.push("<think>");
    reply.reset();
    expect(settledText(reply.push("Hi."))).toBe("Hi.");
  });
});

describe("the tags for her delivery", () => {
  const TAGGED = "[[happy]] [mood:warm] [tempo: 1.1] [sigh] [pause 300ms] Well. [energy:loud] Yes.";

  it("are taken out, and handed on where they are hints", () => {
    const result = sanitizePolicyClearedTalkerText(TAGGED);
    expect(result.text).toBe("Well. Yes.");
    expect(result.prosody).toEqual({ mood: "warm", tempo: 1.1, energy: 0.65, readOnly: true });
    // Neither "[sigh]" nor the pause is a hint, and "loud" is no number.
    expect(result.strippedControlArtifacts).toBe(3);
  });

  it("stay for a reader that knows them, and so does code, but no other tag does", () => {
    const text = `${TAGGED} \`\`\`\n[SYSTEM x] {"tool":1}\n\`\`\` Done.`;
    for (const parts of [[text], [...text]]) {
      expect(JSON.parse(read(parts, true))).toEqual([
        text.replace("[[happy]]", " ").replace("[tempo: 1.1]", "[tempo:1.1]"),
        text,
        [{ key: "mood", value: "happy" }],
        false,
      ]);
    }
    for (const half of ["[sig", "[pause 3", "[[hap", "[mood:wa", "[OWNER:to", "[your no"]) {
      expect(JSON.parse(read([`Well. ${half}`], true))).toEqual([
        "Well.  ",
        `Well. ${half}`,
        [],
        false,
      ]);
    }
  });

  it("are read by the one that says the sentence they stand in", () => {
    expect(takeHints("[mood:warm] Well.[energy:0.5] Yes [sigh].")).toEqual({
      text: "  Well.  Yes [sigh].",
      hints: [
        { key: "mood", value: "warm" },
        { key: "energy", value: "0.5" },
      ],
    });
  });

  it("are not those of a reply in two languages", () => {
    const text =
      "[VOICE]おはよう。[/VOICE][SUB]Morning.[/SUB]\n[VOICE]はい。[/VOICE][SUB]Yes.[/SUB]";
    const reply = new SettledReply({ keepsOwnTags: true, inTwoLanguages: true });
    expect(settledText([...reply.push(text), ...reply.end()])).toBe(text);
    expect(settledText([...reply.push("Hi.\n[event] x"), ...reply.end()]).trim()).toBe("Hi.");
    expect(said(text)).toBe("おはよう。[/VOICE][SUB]Morning.[/SUB]");
  });
});
