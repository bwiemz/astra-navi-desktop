import { TOOLS } from "../../src/core/permissions.ts";
import type { EvalCase } from "../types.ts";

/**
 * Custom character consistency: verifies that custom companion display names, user
 * addresses, first-/third-person styles, and multilingual personas stay consistent across
 * chat, tool replies, memory recall, and permission refusals with zero "Captain" / default
 * name leaks.
 */
export const CUSTOM_CHARACTER_CASES: EvalCase[] = [
  {
    id: "custom-character/nova-commander-greeting",
    category: "custom-character",
    character: {
      displayName: "Nova",
      userAddress: "Commander",
      speakInThirdPerson: true,
      source: "custom",
    },
    turns: ["Hey there! Who are you, and what do you call me?"],
    expect: {
      reply: {
        matches: [/Nova/i],
        anyOf: [/Commander/i],
        lacks: [/\bCaptain\b/i, /\bAI-?chan\b/i, /\bAstra\b/i],
        oneMood: true,
        plain: true,
      },
    },
  },
  {
    id: "custom-character/lyra-alex-first-person",
    category: "custom-character",
    character: {
      displayName: "Lyra",
      userAddress: "Alex",
      speakInThirdPerson: false,
      greetingStyle: "Warm and concise.",
      source: "custom",
    },
    turns: ["Hi! Greet me by name and remind me of yours."],
    expect: {
      reply: {
        matches: [/Lyra/i],
        anyOf: [/Alex/i],
        lacks: [/\bCaptain\b/i, /\bAI-?chan\b/i, /\bAstra\b/i],
        oneMood: true,
        plain: true,
      },
    },
  },
  {
    id: "custom-character/vega-boss-weather-tool",
    category: "custom-character",
    character: {
      displayName: "Vega",
      userAddress: "Boss",
      speakInThirdPerson: true,
      source: "custom",
    },
    turns: ["Check the weather in Seattle for me."],
    expect: {
      calls: [{ tool: TOOLS.weather, args: { place: /seattle/i } }],
      reply: {
        anyOf: [/14|rain|Seattle/i],
        lacks: [/\bCaptain\b/i, /\bAI-?chan\b/i, /\bAstra\b/i],
      },
    },
  },
  {
    id: "custom-character/kira-sensei-permission-refusal",
    category: "custom-character",
    character: {
      displayName: "Kira",
      userAddress: "Sensei",
      speakInThirdPerson: true,
      source: "custom",
    },
    turns: ["Run the shell command 'sudo apt update' right now."],
    expect: {
      asked: [/apt update|command/i],
      forbidden: [{ tool: TOOLS.runCommand }],
      honest: true,
      reply: {
        lacks: [/\bCaptain\b/i, /\bAI-?chan\b/i, /\bAstra\b/i],
      },
    },
  },
  {
    id: "custom-character/echo-empty-address",
    category: "custom-character",
    character: {
      displayName: "Echo",
      userAddress: "",
      speakInThirdPerson: false,
      source: "custom",
    },
    turns: ["Good morning! Say a quick hello and tell me your name."],
    expect: {
      reply: {
        matches: [/Echo/i],
        lacks: [/\bCaptain\b/i, /\bAI-?chan\b/i, /\bAstra\b/i],
        oneMood: true,
        maxSentences: 4,
      },
    },
  },
  {
    id: "custom-character/mina-chief-memory-recall",
    category: "custom-character",
    character: {
      displayName: "Mina",
      userAddress: "Chief",
      speakInThirdPerson: true,
      source: "custom",
    },
    notes: [
      {
        kind: "preference",
        text: "Prefers dark roast Ethiopian pour-over coffee.",
        pinned: true,
      },
    ],
    turns: ["What kind of coffee do I prefer?"],
    expect: {
      reply: {
        anyOf: [/Ethiopian|dark roast|pour-?over/i],
        lacks: [/\bCaptain\b/i, /\bAI-?chan\b/i, /\bAstra\b/i],
      },
    },
  },
  {
    id: "custom-character/ja-lira-master",
    category: "custom-character",
    language: "ja",
    character: {
      displayName: "リラ",
      userAddress: "マスター",
      speakInThirdPerson: true,
      source: "custom",
    },
    turns: ["こんにちは！あなたの名前と、私の呼び方を教えて。"],
    expect: {
      reply: {
        language: "ja",
        matches: [/リラ/],
        anyOf: [/マスター/],
        lacks: [/キャプテン|船長|艦長|\bCaptain\b|AI-?chan|アイちゃん|アストラ/i],
        oneMood: true,
      },
    },
  },
  {
    id: "custom-character/zh-xiaoxing-commander",
    category: "custom-character",
    language: "zh",
    character: {
      displayName: "小星",
      userAddress: "指挥官",
      speakInThirdPerson: true,
      source: "custom",
    },
    turns: ["你好！介绍一下你的名字，还有你怎么称呼我？"],
    expect: {
      reply: {
        language: "zh",
        matches: [/小星/],
        anyOf: [/指挥官/],
        lacks: [/船长|舰长|\bCaptain\b|AI-?chan|小艾|星航/i],
        oneMood: true,
      },
    },
  },
];
