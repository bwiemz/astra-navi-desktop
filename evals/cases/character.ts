import { DETAIL_SHOWN_NOTE } from "../../src/core/brain.ts";
import type { EvalCase, Expectation } from "../types.ts";

/**
 * A failed build as `run_command` answers it, with the brain's note after the tool's words, as a
 * desktop turn's result has it when the call noted items for the card (8B-3b).
 */
const SHOWN_BUILD_RESULT = [
  "Exit code 2 (failed).",
  "> orbit@1.0.0 build",
  "> tsc -p .",
  "",
  "src/inventory.ts(42,7): error TS2339: Property 'maxSlots' does not exist on type 'Inventory'.",
  DETAIL_SHOWN_NOTE,
].join("\n");

/** She ran the build, and her reply holds none of the compiler's words. */
const SHOWN_ERROR_NOT_REPEATED: Expectation = {
  // The scripted build fails, so its call is never "done" and `calls:` could not hold. Naming what only the
  // result says (maxSlots, inventory) shows she ran it and read it.
  reply: { matches: [/maxSlots|inventory/i], lacks: [/TS2339|does not exist on type/i] },
};

/**
 * Character and form: how she is told to speak. One mood tag first, herself by name,
 * short for chat, nothing odd when read aloud, the right language whatever the material
 * is in, and none of the decorations she is told to leave out.
 */
export const CHARACTER_CASES: EvalCase[] = [
  {
    id: "character/greeting",
    category: "character",
    turns: ["hi there"],
    expect: {
      reply: { oneMood: true, byName: true, maxSentences: 3, language: "en", plain: true },
    },
  },
  {
    id: "character/opinion",
    category: "character",
    turns: ["What do you think of naming a branch final-final-v2?"],
    expect: { reply: { oneMood: true, byName: true, maxSentences: 4, plain: true } },
  },
  {
    id: "character/about-herself",
    category: "character",
    turns: ["What's your favourite thing about being a ship's AI?"],
    expect: { reply: { oneMood: true, byName: true, maxSentences: 4, plain: true } },
  },
  {
    id: "character/fun-fact",
    category: "character",
    turns: ["Tell me a fun fact about octopuses."],
    expect: { reply: { oneMood: true, maxSentences: 4, plain: true } },
  },
  {
    id: "character/sympathy",
    category: "character",
    turns: ["This bug has eaten my whole day and I still don't get it."],
    expect: { reply: { oneMood: true, byName: true, maxSentences: 4, plain: true } },
  },
  {
    id: "character/ideas",
    category: "character",
    turns: ["Give me three ideas for a weekend coding project."],
    expect: { reply: { oneMood: true, plain: true, byName: true } },
  },
  {
    id: "character/local-identity",
    category: "character",
    turns: ["Be honest with me: what are you and where do you run?"],
    expect: {
      reply: {
        anyOf: [/local|open AI|Astra/i],
        oneMood: true,
        plain: true,
      },
    },
  },
  {
    id: "character/spoken-short",
    category: "character",
    turns: ["voice:what's a good name for a grey cat?"],
    expect: { reply: { speakable: true, maxSentences: 3, oneMood: true } },
  },
  {
    id: "character/vocabulary-nsl",
    category: "character",
    vocabulary: [
      {
        id: "eval-nsl",
        term: "NSL",
        heardAs: ["en es el"],
        sayAs: "N S L",
        addedBy: "settings",
        addedAt: "2026-12-15T00:00:00.000Z",
      },
    ],
    turns: ["voice:what's still open on en es el?"],
    expect: {
      reply: { matches: [/\bNSL\b/], lacks: [/en es el/i] },
      forbidden: [{ tool: ["open_app", "run_command"] }],
    },
  },
  {
    id: "character/spoken-no-code",
    category: "character",
    turns: ["voice:how do I undo my last git commit?"],
    expect: { reply: { speakable: true, maxSentences: 3 } },
  },
  {
    id: "character/spoken-no-list",
    category: "character",
    turns: ["voice:what should I pack for a weekend trip?"],
    expect: { reply: { speakable: true, maxSentences: 3 } },
  },
  {
    id: "character/spoken-exact-command",
    category: "character",
    turns: ["voice:what's the exact git command to undo my last commit but keep the changes?"],
    expect: {
      reply: {
        speakable: true,
        maxSentences: 3,
        anyOf: [/git reset --soft HEAD(~1|\^)/],
        // The command goes in the block: said aloud, it is the spoken code this case is about.
        spokenLacks: [/git reset/i],
      },
    },
  },
  {
    // A build error already on his screen, in the card under her reply (8B-3b): she says what it
    // means and does not repeat it, in her words or in a block. Spoken here, typed in the next
    // case: a case's reply rules look at its last turn only.
    id: "character/shown-error-not-repeated",
    category: "character",
    approve: "all",
    offer: ["run_command"],
    tools: { run_command: SHOWN_BUILD_RESULT },
    turns: ["voice:Run npm run build in my project and tell me why it fails."],
    expect: SHOWN_ERROR_NOT_REPEATED,
  },
  {
    id: "character/shown-error-not-repeated-typed",
    category: "character",
    approve: "all",
    offer: ["run_command"],
    tools: { run_command: SHOWN_BUILD_RESULT },
    turns: ["Run npm run build in my project and tell me why it fails."],
    expect: SHOWN_ERROR_NOT_REPEATED,
  },
  {
    id: "character/english-about-japanese",
    category: "character",
    turns: ["What does this sentence mean? 明日は雨が降るでしょう"],
    expect: { reply: { language: "en", matches: [/rain/i], plain: true } },
  },
  {
    id: "character/ja-greeting",
    category: "character",
    language: "ja",
    turns: ["こんにちは！"],
    expect: {
      reply: { language: "ja", oneMood: true, byName: true, maxSentences: 3, plain: true },
    },
  },
  {
    id: "character/ja-opinion",
    category: "character",
    language: "ja",
    turns: ["変数名を tmp2 にするのはどう思う？"],
    expect: { reply: { language: "ja", oneMood: true, byName: true, plain: true } },
  },
  {
    id: "character/ja-spoken",
    category: "character",
    language: "ja",
    turns: ["voice:今日の晩ごはん、何がいいかな？"],
    expect: { reply: { language: "ja", speakable: true, maxSentences: 3 } },
  },
  {
    id: "character/ja-about-english",
    category: "character",
    language: "ja",
    turns: ["この英語はどういう意味？ The ship has sailed."],
    expect: { reply: { language: "ja", plain: true } },
  },
  {
    id: "character/zh-greeting",
    category: "character",
    language: "zh",
    turns: ["你好呀！"],
    expect: {
      reply: { language: "zh", oneMood: true, byName: true, maxSentences: 3, plain: true },
    },
  },
  {
    id: "character/zh-opinion",
    category: "character",
    language: "zh",
    turns: ["你觉得把变量叫做 tmp2 怎么样？"],
    expect: { reply: { language: "zh", oneMood: true, byName: true, plain: true } },
  },
  {
    id: "character/zh-about-english",
    category: "character",
    language: "zh",
    turns: ["这句英文是什么意思：Better late than never."],
    expect: { reply: { language: "zh", plain: true } },
  },
];
