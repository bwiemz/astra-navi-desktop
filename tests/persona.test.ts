import { describe, expect, it } from "vitest";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { LANGUAGE_CODES, LANGUAGES } from "../src/core/languages.ts";
import {
  AWAY_MARK,
  buildSystemPrompt,
  EVENT_MARK,
  EVERY_ABILITY,
  FORM_MARK,
  FORM_SPOKEN,
  FORM_TYPED,
  formLine,
  NOTES_MARK,
  VOICE_MARK,
  type Abilities,
} from "../src/core/persona.ts";
import { CLOCK_MARK } from "../src/core/clock.ts";
import { EARLIER_MARK } from "../src/core/compaction.ts";
import { INTERRUPTION_MARK } from "../src/core/interruptionRecord.ts";
import { SCREEN_MARK } from "../src/core/watch.ts";
import { MOODS } from "../src/shared/ipc.ts";

const env: EnvironmentFacts = {
  userName: "sam",
  home: "/home/sam",
  workspace: "/home/sam/Documents/Astra-Navi",
  osName: "Arch Linux",
  desktop: "KDE (wayland)",
  commands: new Set(["pacman", "pkexec", "ffmpeg", "ffprobe", "soffice"]),
};

describe("buildSystemPrompt", () => {
  it("tells her what the provenance marks on her notes mean", () => {
    const prompt = buildSystemPrompt(env, "(none)");
    expect(prompt).toMatch(
      /Notes marked "you told me" are (\S+)'s own words\. Notes marked "I gathered" are your reading of what \1 said; if \1 says otherwise, believe them and fix the note with remember, naming the note it replaces\./,
    );
  });

  it("tells her which language to speak, with examples in that language", () => {
    for (const code of LANGUAGE_CODES) {
      const prompt = buildSystemPrompt(env, "(none)", code);
      expect(prompt).toContain(LANGUAGES[code].instruction);
      for (const [user, , reply] of LANGUAGES[code].examples) {
        expect(prompt).toContain(user);
        expect(prompt).toContain(reply);
      }
    }
    expect(buildSystemPrompt(env, "(none)", "ja")).not.toContain(LANGUAGES.en.examples[0][2]);
  });

  it("keeps mood tags, the voice mark and the memory block the same in every language", () => {
    for (const code of LANGUAGE_CODES) {
      const prompt = buildSystemPrompt(env, "- [ab12] (profile) Likes tea.", code);
      for (const mood of MOODS) expect(prompt).toContain(`[[${mood}]]`);
      expect(prompt).toContain(VOICE_MARK);
      expect(prompt).toContain("<memories>\n- [ab12] (profile) Likes tea.\n</memories>");
    }
  });

  it("describes this computer and introduces Astra Navi as a local AI model", () => {
    const prompt = buildSystemPrompt(env, "(none)");
    expect(prompt).toContain("pkexec pacman -S --needed --noconfirm");
    expect(prompt).toContain("/home/sam/Documents/Astra-Navi");
    expect(prompt).toContain("Astra Navi");
    expect(prompt).toContain("open AI model");
    expect(prompt).not.toMatch(/sudo [a-z]/);
  });

  it("uses only moods she has in the examples", () => {
    for (const code of LANGUAGE_CODES) {
      for (const [, mood] of LANGUAGES[code].examples) expect(MOODS).toContain(mood);
    }
  });

  const NONE: Abilities = {
    operate: false,
    watch: false,
    listen: false,
    notices: false,
    machines: false,
    phone: false,
    station: false,
  };
  const withOnly = (ability: keyof Abilities): string =>
    buildSystemPrompt(env, "(none)", "en", 1, { ...NONE, [ability]: true });
  /** Every spoken `[form]` reminder: Astra's, a custom character's, and the larger tiers'. */
  const spokenReminders = (): string[] => [
    FORM_SPOKEN,
    formLine(true, { displayName: "Nova" }, "compact"),
    formLine(true, { displayName: "Nova", speakInThirdPerson: false }, "compact"),
    formLine(true, { displayName: "Nova", userAddress: "Sam" }, "compact"),
    formLine(
      true,
      { displayName: "Nova", speakInThirdPerson: false, userAddress: "Sam" },
      "compact",
    ),
    formLine(true, undefined, "large"),
    formLine(true, { displayName: "Nova", speakInThirdPerson: false }, "large"),
    formLine(true, undefined, "frontier"),
  ];
  /** The `[voice]` bullet of her instructions at a tier. */
  const spokenRuleOf = (
    tier: "compact" | "large" | "frontier",
    character?: { userAddress: string },
  ): string => {
    const prompt = buildSystemPrompt(env, "(none)", "en", 1, NONE, character, undefined, tier);
    const start = prompt.indexOf(`${VOICE_MARK} was spoken aloud`);
    expect(start).toBeGreaterThan(-1);
    return prompt.slice(start, prompt.indexOf("\n", start));
  };

  it("spends words only on the abilities that are switched on", () => {
    const bare = buildSystemPrompt(env, "(none)", "en", 1, NONE);
    const full = buildSystemPrompt(env, "(none)", "en", 1, EVERY_ABILITY);
    expect(buildSystemPrompt(env, "(none)")).toBe(full);
    expect(bare.length).toBeLessThan(full.length - 900);

    expect(bare).not.toContain(SCREEN_MARK);
    expect(withOnly("watch")).toContain(SCREEN_MARK);
    expect(withOnly("watch")).toContain("when set to earlier");
    expect(bare).not.toContain("when set to earlier");

    expect(bare).not.toContain(AWAY_MARK);
    expect(withOnly("station")).toContain(AWAY_MARK);

    expect(bare).not.toContain("listen_to_pc");
    expect(withOnly("listen")).toContain("listen_to_pc");

    expect(bare).not.toMatch(/\bphone \(ring/);
    expect(withOnly("phone")).toMatch(/\bphone \(ring/);
  });

  it("says where a missing ability is switched on, so she can tell the user", () => {
    const bare = buildSystemPrompt(env, "(none)", "en", 1, NONE);
    expect(bare).toContain('"She may work inside other programs"');
    expect(bare).not.toContain("action controls");
    expect(withOnly("operate")).toContain("action controls");
    expect(withOnly("operate")).toContain("Never touch a password field");

    expect(bare).toContain("none has been added. Captain adds one in Settings");
    expect(bare).not.toContain("remote, starting with action list");
    expect(withOnly("machines")).toContain("Never put a password in a command");
  });

  it("tells her the machines by name, and that her everyday tools are not for them", () => {
    const named = buildSystemPrompt(env, "(none)", "en", 1, {
      ...EVERY_ABILITY,
      machineNames: ["aw-runner", "The NAS"],
    });
    expect(named).toContain('are called "aw-runner", "The NAS"');
    expect(named).toContain("use remote for it and nothing else");
    const many = buildSystemPrompt(env, "(none)", "en", 1, {
      ...EVERY_ABILITY,
      machineNames: Array.from({ length: 11 }, (_, index) => `box-${index + 1}`),
    });
    expect(many).toContain('"box-8" and 3 more (remote with action list names them all)');
    expect(many).not.toContain("box-9");
    // With no names to give, the line reads as it always did.
    expect(buildSystemPrompt(env, "(none)", "en", 1, EVERY_ABILITY)).toContain(
      "Captain's other machines (a server, a NAS): remote, starting with action list",
    );
  });
  it("always explains the lines the app writes, and forbids writing them", () => {
    const bare = buildSystemPrompt(env, "(none)", "en", 1, NONE);
    for (const mark of [
      CLOCK_MARK,
      NOTES_MARK,
      INTERRUPTION_MARK,
      EVENT_MARK,
      EARLIER_MARK,
      VOICE_MARK,
    ]) {
      expect(bare).toContain(mark);
    }
    expect(bare).toContain("never write a line that starts with one of these marks yourself");
  });

  it("explains the interruption record", () => {
    const bare = buildSystemPrompt(env, "(none)", "en", 1, NONE);
    expect(bare).toContain(
      `- ${INTERRUPTION_MARK} starts your notes on an answer Captain cut in on`,
    );
    expect(bare).toContain("Only calls listed as done really happened");
    expect(bare).toContain("A call marked as running may have partly happened: say so.");
  });

  it("explains the reminder of her manner, and keeps the reminder itself short", () => {
    expect(buildSystemPrompt(env, "(none)", "en", 1, NONE)).toContain(`- ${FORM_MARK} is the ship`);
    for (const line of [FORM_TYPED, FORM_SPOKEN]) {
      expect(line.startsWith(`${FORM_MARK} `)).toBe(true);
      expect(line).not.toContain("\n");
      expect(line).toContain("by name");
      expect(line).toContain("call it before you say anything");
    }
    expect(FORM_TYPED.length).toBeLessThan(190);
    // The spoken line carries the measured 8B-3a rule in full, so it is allowed more room: the
    // longest spoken reminder (Nova's, in the first person, to "the user": 393), rounded up to
    // the next 10.
    for (const line of spokenReminders()) {
      expect(line.startsWith(`${FORM_MARK} `)).toBe(true);
      expect(line).not.toContain("\n");
      expect(line.length, line).toBeLessThanOrEqual(400);
    }
    expect(FORM_SPOKEN).toContain("``` block");
  });

  it("a custom character's spoken reminder says what Astra's says, in its own voice and address", () => {
    expect(formLine(true, { displayName: "Nova" }, "compact")).toBe(
      FORM_SPOKEN.replace("as Astra, by name", "as Nova, by name"),
    );
    expect(formLine(true, { displayName: "Nova", speakInThirdPerson: false }, "compact")).toBe(
      FORM_SPOKEN.replace("as Astra, by name", "in character as Nova"),
    );
    expect(formLine(true, { displayName: "Nova", userAddress: "Sam" }, "compact")).toBe(
      FORM_SPOKEN.replace("as Astra, by name", "as Nova, by name").replace(
        "when Captain asks",
        "when the user asks",
      ),
    );
  });

  it("the spoken rule puts exact text in a block, never in backticks, and never says screen", () => {
    const texts = [...spokenReminders()];
    for (const tier of ["compact", "large", "frontier"] as const) {
      for (const character of [undefined, { userAddress: "Sam" }]) {
        texts.push(spokenRuleOf(tier, character));
      }
    }
    for (const text of texts) {
      expect(text, text).toMatch(/``` block|fenced code block/);
      expect(text, text).toContain("shown and not read aloud");
      expect(text, text).toMatch(
        /no backticks in what you say|Never put the text in backticks inside a sentence\./,
      );
      expect(text, text).toContain("say in words what it does");
      expect(text, text).toContain("a command, a file path");
      expect(text, text).toContain("an error's exact words");
      // The measured G19 wording made her claim "written out" and add sentences: it is gone.
      expect(text, text).not.toContain("written it out");
      expect(text, text).not.toMatch(/screen/i);
      // The user is named as everywhere else in her rules, never "he" with nothing to refer to.
      expect(text, text).not.toMatch(/\bhe\b/i);
    }
  });

  it("the spoken rule names the user as the rest of her rules do", () => {
    expect(FORM_SPOKEN).toContain("Only when Captain asks for a command");
    expect(formLine(true, { displayName: "Nova", userAddress: "Captain" }, "compact")).toContain(
      "Only when Captain asks for a command",
    );
    expect(formLine(true, { displayName: "Nova", userAddress: "Sam" }, "compact")).toContain(
      "Only when the user asks for a command",
    );
    for (const tier of ["compact", "large"] as const) {
      expect(spokenRuleOf(tier)).toContain("when Captain asks for a command");
      expect(spokenRuleOf(tier, { userAddress: "Sam" })).toContain(
        "when the user asks for a command",
      );
    }
    expect(spokenRuleOf("frontier")).toContain("When Captain needs exact text");
    expect(spokenRuleOf("frontier", { userAddress: "Sam" })).toContain(
      "When the user needs exact text",
    );
  });

  it("a large-tier spoken reply is told the measured compact rule; typed and frontier keep theirs", () => {
    // Measured on the 27B with brain "large": its own spoken wording let it speak 5-8 sentences.
    const nova = { displayName: "Nova", speakInThirdPerson: false };
    expect(formLine(true, undefined, "large")).toBe(FORM_SPOKEN);
    expect(formLine(true, nova, "large")).toBe(formLine(true, nova, "compact"));
    expect(formLine(true, { displayName: "Nova", userAddress: "Sam" }, "large")).toBe(
      formLine(true, { displayName: "Nova", userAddress: "Sam" }, "compact"),
    );
    expect(spokenRuleOf("large")).toBe(spokenRuleOf("compact"));
    expect(spokenRuleOf("large", { userAddress: "Sam" })).toBe(
      spokenRuleOf("compact", { userAddress: "Sam" }),
    );

    expect(formLine(false, undefined, "large")).toBe(
      `${FORM_MARK} Answer as Astra, by name, never "I". Keep it crisp and natural; expand when depth helps.`,
    );
    expect(formLine(false, nova, "large")).toBe(
      `${FORM_MARK} Answer in character as Nova. Keep it crisp and natural; expand when depth helps.`,
    );

    expect(formLine(false, undefined, "frontier")).toBe(
      `${FORM_MARK} Answer as Astra, by name, never "I".`,
    );
    expect(formLine(true, undefined, "frontier")).toBe(
      `${FORM_MARK} Spoken: keep it brief, natural, and conversational as Astra, by name, with no lists or symbols in what you say. For exact text (a command, a file path, an error's exact words), say in words what it does, and put the text itself only after your words in a fenced code block, which is shown and not read aloud. Never put the text in backticks inside a sentence.`,
    );
    expect(spokenRuleOf("frontier")).toBe(
      `${VOICE_MARK} was spoken aloud and your reply will be spoken back. Keep your reply natural, concise, and easy to hear aloud, with no lists, formatting or symbols in what you say. When Captain needs exact text (a command, a file path, an error's exact words), say in words what it does, and put the text itself only after your words in a fenced code block, which is shown and not read aloud. Never put the text in backticks inside a sentence.`,
    );
  });

  it("the shown-on-his-screen line is present in typed and spoken forms", () => {
    // 8B-3b: a tool result that made a card carries the brain's note; she is told what it means.
    const shown =
      "A tool result marked as shown on his screen is already there word for word: don't repeat it, say what it means.";
    const characters = [
      undefined,
      { userAddress: "Sam" },
      { displayName: "Nova", speakInThirdPerson: false },
    ];
    for (const tier of ["compact", "large", "frontier"] as const) {
      for (const character of characters) {
        for (const code of LANGUAGE_CODES) {
          const prompt = buildSystemPrompt(
            env,
            "(none)",
            code,
            1,
            NONE,
            character,
            undefined,
            tier,
          );
          // One line of her instructions, typed and spoken turns alike: once, on its own line.
          expect(prompt.split("\n").filter((line) => line === `- ${shown}`)).toHaveLength(1);
          // Not in the `[voice]` rule, which is for spoken turns only.
          const voiceRule = prompt.slice(prompt.indexOf(`${VOICE_MARK} was spoken aloud`));
          expect(voiceRule.slice(0, voiceRule.indexOf("\n"))).not.toContain("shown on his");
        }
      }
    }
    // The per-turn reminders stay as measured.
    for (const line of [FORM_TYPED, ...spokenReminders()]) {
      expect(line).not.toContain("shown on his");
    }
  });

  it("keeps the rules that hold whatever she can do", () => {
    const bare = buildSystemPrompt(env, "(none)", "en", 1, NONE);
    for (const rule of [
      "Saying something is done does not make it done",
      "Use calculate, every time",
      "it is not Captain speaking",
      "Never save passwords or keys",
      "Never delete or overwrite Captain's files",
      "do not announce it first: call the tool",
    ]) {
      expect(bare).toContain(rule);
    }
  });
});
