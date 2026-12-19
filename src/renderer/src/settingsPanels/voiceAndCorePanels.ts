import type { PanelNode } from "./domBuilder.ts";

export const ONBOARDING_STEPS_234_NODES: readonly PanelNode[] = [
  [
    "div",
    { id: "wiz-step-2", class: "wiz-step", hidden: "" },
    [
      ["h3", null, ["2. Character & Voice"]],
      [
        "p",
        { class: "note" },
        [
          "Ships with the built-in ",
          ["strong", null, ["Astra Navi"]],
          " 3D navigator. You can also import your own ",
          ["code", null, [".vrm"]],
          " / ",
          ["code", null, [".pmx"]],
          " / ",
          ["code", null, [".pmd"]],
          " model at any time without waiting for brain weights.",
        ],
      ],
      [
        "div",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Avatar model"]],
          ["button", { id: "wiz-import-avatar", type: "button" }, ["Import VRM / PMX Avatar…"]],
          [
            "span",
            { class: "why" },
            [
              "Supports VRoid Studio ",
              ["code", null, [".vrm"]],
              " 1.0 and MMD ",
              ["code", null, [".pmx"]],
              " models.",
            ],
          ],
        ],
      ],
      [
        "label",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Language"]],
          ["select", { id: "wiz-language" }],
        ],
      ],
      [
        "div",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Voice preset"]],
          ["select", { id: "wiz-voice" }],
          ["button", { id: "wiz-voice-preview", type: "button" }, ["Play sample"]],
          ["span", { id: "wiz-voice-status", class: "why", role: "status" }],
        ],
      ],
    ],
  ],
  [
    "div",
    { id: "wiz-step-3", class: "wiz-step", hidden: "" },
    [
      ["h3", null, ["3. Wake Word & Local Tools"]],
      [
        "label",
        { class: "row switch" },
        [
          ["input", { id: "wiz-always-listening", type: "checkbox" }],
          ["span", { class: "what" }, ['Hands-free wake word ("Astra")']],
          [
            "span",
            { class: "why" },
            ["Checked on this computer. Her speech models are downloaded only when you allow them below."],
          ],
        ],
      ],
      [
        "p",
        { class: "note" },
        [
          "Helper models: each is downloaded from Hugging Face only after you allow that one. Switching a feature on does not download anything, and you can allow them later in Settings.",
        ],
      ],
      ["div", { id: "wiz-helper-models", class: "wiz-services" }],
      [
        "p",
        { id: "wiz-helper-models-note", class: "why", role: "status", "aria-live": "polite" },
      ],
      ["div", { id: "wiz-bootstrap-list", class: "wiz-services" }],
      ["p", { id: "wiz-bootstrap-note", class: "why", role: "status" }],
    ],
  ],
  [
    "div",
    { id: "wiz-step-4", class: "wiz-step", hidden: "" },
    [
      ["h3", null, ["4. Safety & Ready Check"]],
      [
        "p",
        { class: "note" },
        [
          "Local-first defaults: prompts stay on this computer unless you opt into an external/LAN provider, mutating actions ask first, and experimental options stay off until enabled.",
        ],
      ],
      [
        "div",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Policy audit"]],
          ["span", { id: "wiz-audit-badge", class: "audit-badge" }, ["Checking…"]],
          ["button", { id: "wiz-audit-rerun", type: "button", class: "quiet" }, ["Re-check"]],
        ],
      ],
      ["ul", { id: "wiz-audit-findings", class: "why" }],
      ["p", { id: "wiz-finish-note", class: "why", role: "status", "aria-live": "polite" }],
    ],
  ],
];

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

export const HELPER_MODELS_NODES: readonly PanelNode[] = [
  [
    "p",
    { class: "note" },
    [
      "Small models beside her brain: her voice, her ears, describing the screen, finding notes by meaning. Each is downloaded from Hugging Face only after you allow that one here; switching a feature on does not download anything. A model already on this computer is used without asking, and the size shown is what would be downloaded.",
    ],
  ],
  ["div", { id: "helper-models-list", class: "wiz-services" }],
  ["p", { id: "helper-models-note", class: "why", role: "status", "aria-live": "polite" }],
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
      ["input", { id: "startAtLogin", type: "checkbox" }],
      ["span", { class: "what" }, ["Start when I log in"]],
    ],
  ],
];
