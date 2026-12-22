import type { PanelNode } from "./domBuilder.ts";

export const VOICE_CORE_NODES: readonly PanelNode[] = [
  [
    "label",
    { class: "row" },
    [
      ["span", { class: "what" }, ["Voice"]],
      ["select", { id: "voice" }],
      ["span", { id: "voice-note", class: "why" }],
    ],
  ],
  [
    "label",
    { class: "row" },
    [
      ["span", { class: "what" }, ["Speaking speed"]],
      ["input", { id: "speed", type: "range", min: "0.8", max: "1.3", step: "0.05" }],
      ["output", { id: "speed-shown", for: "speed" }],
    ],
  ],
  [
    "label",
    { class: "row" },
    [
      ["span", { class: "what" }, ["She speaks aloud"]],
      [
        "select",
        { id: "speak" },
        [
          ["option", { value: "when-spoken-to" }, ["When you speak to her"]],
          ["option", { value: "always" }, ["Always"]],
          ["option", { value: "never" }, ["Never"]],
        ],
      ],
    ],
  ],
  [
    "label",
    { class: "row switch" },
    [
      ["input", { id: "alwaysListening", type: "checkbox" }],
      ["span", { class: "what" }, ["Listen for her name"]],
      [
        "span",
        { class: "why" },
        ["The microphone stays on. Speech is checked for her name on this computer and dropped."],
      ],
    ],
  ],
  [
    "label",
    { class: "row switch" },
    [
      ["input", { id: "needsName", type: "checkbox" }],
      ["span", { class: "what" }, ["Only answer to her name"]],
    ],
  ],
  [
    "label",
    { class: "row" },
    [
      ["span", { class: "what" }, ["Other names she answers to"]],
      ["input", { id: "otherNames", type: "text", placeholder: "Computer, Navi", autocomplete: "off" }],
      [
        "span",
        { class: "why" },
        ['Separate with commas. Useful when "Astra" keeps being misheard.'],
      ],
      [
        "span",
        { id: "otherNames-warning", class: "why", role: "status", "aria-live": "polite", hidden: "" },
      ],
    ],
  ],
  ["h3", { id: "vocabulary-title" }, ["Words she knows"]],
  [
    "p",
    { id: "vocabulary-intro", class: "why" },
    ["Teach her how a word is spelled and said. Only what you add here is used."],
  ],
  ["ul", { id: "vocabulary-list", class: "devices" }],
  [
    "form",
    { id: "vocabulary-form", class: "machine-form", autocomplete: "off" },
    [
      [
        "label",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Term"]],
          ["input", { id: "vocabulary-term", type: "text", maxlength: "40", placeholder: "NSL" }],
        ],
      ],
      [
        "label",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Heard as"]],
          ["input", { id: "vocabulary-heard", type: "text", placeholder: "en es el" }],
          ["span", { class: "why" }, ["(comma-separated, up to 5)"]],
        ],
      ],
      [
        "label",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Say as"]],
          ["input", { id: "vocabulary-say", type: "text", maxlength: "60", placeholder: "N S L" }],
        ],
      ],
      [
        "div",
        { class: "row" },
        [
          ["span", { class: "what" }],
          ["button", { id: "vocabulary-add", type: "submit" }, ["Add"]],
          [
            "span",
            { id: "vocabulary-note", class: "why", role: "status", "aria-live": "polite" },
          ],
        ],
      ],
    ],
  ],
];

export const MIND_REMOTE_FIELDS_NODES: readonly PanelNode[] = [
  [
    "label",
    { class: "row" },
    [
      ["span", { class: "what" }, ["Server URL"]],
      [
        "input",
        {
          id: "inf-baseUrl",
          type: "url",
          maxlength: "300",
          placeholder: "http://127.0.0.1:11434/v1 or http://192.168.1.50:11434/v1",
          autocomplete: "off",
        },
      ],
      [
        "span",
        { class: "why" },
        [
          "Point at Ollama, LM Studio, or llama-server locally or on a more powerful PC on your LAN. If prompts leave this machine, a badge is shown in the companion window.",
        ],
      ],
    ],
  ],
  [
    "label",
    { class: "row" },
    [
      ["span", { class: "what" }, ["Model name"]],
      [
        "input",
        {
          id: "inf-model",
          type: "text",
          maxlength: "200",
          placeholder: "qwen3.5:9b",
          autocomplete: "off",
        },
      ],
      ["select", { id: "inf-discovered-models", hidden: "", "aria-label": "Discovered models" }],
    ],
  ],
  [
    "label",
    { class: "row" },
    [
      ["span", { class: "what" }, ["API key (optional)"]],
      [
        "input",
        {
          id: "inf-apiKey",
          type: "password",
          maxlength: "400",
          placeholder: "Leave blank for local Ollama / LM Studio",
          autocomplete: "off",
        },
      ],
      ["span", { id: "inf-apiKey-note", class: "why" }],
    ],
  ],
  [
    "div",
    { class: "row" },
    [
      ["span", { class: "what" }, ["Connection"]],
      [
        "div",
        { class: "backup-actions" },
        [["button", { id: "inf-test", type: "button", class: "quiet" }, ["Test & List Models"]]],
      ],
      ["span", { id: "inf-test-status", class: "why", role: "status", "aria-live": "polite" }],
    ],
  ],
];

export const SELF_REPAIR_NODES: readonly PanelNode[] = [
  [
    "label",
    { class: "row switch" },
    [
      ["input", { id: "selfRepair", type: "checkbox" }],
      ["span", { class: "what" }, ["Repair her own parts when they break"]],
      [
        "span",
        { class: "why" },
        [
          "When her voice, hearing, brain or a tool stops working, she tries to fix it herself and tells you only if she cannot.",
        ],
      ],
    ],
  ],
  [
    "label",
    { class: "row" },
    [
      ["span", { class: "what" }, ["Tries before she tells you"]],
      [
        "input",
        { id: "selfRepair-maxAttempts", type: "number", min: "3", max: "20", step: "1", value: "10" },
      ],
      ["span", { class: "why" }, ["From 3 to 20."]],
    ],
  ],
];

export const WATCH_SWITCHES_NODES: readonly PanelNode[] = [
  [
    "label",
    { class: "row switch" },
    [
      ["input", { id: "doNotDisturb", type: "checkbox" }],
      ["span", { class: "what" }, ["Do not disturb"]],
      ["span", { class: "why" }, ["She only speaks first about things you asked to be told."]],
    ],
  ],
  [
    "label",
    { class: "row switch" },
    [
      ["input", { id: "morningBriefing", type: "checkbox" }],
      ["span", { class: "what" }, ["Morning briefing"]],
    ],
  ],
  [
    "label",
    { class: "row switch" },
    [
      ["input", { id: "presenceLockOnAway", type: "checkbox" }],
      ["span", { class: "what" }, ["Lock PC when phone leaves"]],
      ["span", { class: "why" }, ["Off by default. Locks your screen when paired phone presence reports away."]],
    ],
  ],
  [
    "label",
    { class: "row switch" },
    [
      ["input", { id: "startAtLogin", type: "checkbox" }],
      ["span", { class: "what" }, ["Start when I log in"]],
    ],
  ],
];
