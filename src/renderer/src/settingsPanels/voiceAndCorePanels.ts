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

export const LISTENERS_BODY_NODES: readonly PanelNode[] = [
  [
    "div",
    { id: "listener-token-once", class: "banner", role: "status", hidden: "" },
    [
      ["p", { id: "listener-token-once-label" }],
      ["code", { id: "listener-token-once-value" }],
      ["button", { id: "listener-token-once-dismiss", type: "button", class: "quiet" }, ["Hide"]],
    ],
  ],
  [
    "label",
    { class: "row switch" },
    [
      ["input", { id: "listener-localapi-enabled", type: "checkbox" }],
      ["span", { class: "what" }, ["Local API (strictly read-only, loopback-only)"]],
      ["span", { id: "listener-localapi-status", class: "why" }, ["Off"]],
    ],
  ],
  [
    "div",
    { class: "row" },
    [
      ["span", { class: "what" }, ["Local API bind"]],
      ["input", { id: "listener-localapi-host", type: "text", maxlength: "120", value: "127.0.0.1" }],
      ["input", { id: "listener-localapi-port", type: "number", min: "0", max: "65535", value: "47822" }],
      ["button", { id: "listener-localapi-gen", type: "button" }, ["Generate token"]],
      ["button", { id: "listener-localapi-clear", type: "button", class: "danger" }, ["Clear token"]],
    ],
  ],
  [
    "label",
    { class: "row switch" },
    [
      ["input", { id: "listener-mcp-enabled", type: "checkbox" }],
      ["span", { class: "what" }, ["MCP Server (read-only, loopback-only)"]],
      ["span", { id: "listener-mcp-status", class: "why" }, ["Off"]],
    ],
  ],
  [
    "div",
    { class: "row" },
    [
      ["span", { class: "what" }, ["MCP bind"]],
      ["input", { id: "listener-mcp-host", type: "text", maxlength: "120", value: "127.0.0.1" }],
      ["input", { id: "listener-mcp-port", type: "number", min: "0", max: "65535", value: "47823" }],
      ["button", { id: "listener-mcp-gen", type: "button" }, ["Generate token"]],
      ["button", { id: "listener-mcp-clear", type: "button", class: "danger" }, ["Clear token"]],
    ],
  ],
  [
    "label",
    { class: "row switch" },
    [
      ["input", { id: "listener-a2a-enabled", type: "checkbox" }],
      ["span", { class: "what" }, ["A2A Agent Transport (HTTPS / mTLS)"]],
      ["span", { id: "listener-a2a-status", class: "why" }, ["Off"]],
    ],
  ],
  [
    "label",
    { class: "row switch" },
    [
      ["input", { id: "listener-a2a-lan", type: "checkbox" }],
      ["span", { class: "what" }, ["Allow private LAN connections for A2A"]],
      ["span", { class: "why" }, ["Required before binding A2A to a private LAN IP."]],
    ],
  ],
  [
    "div",
    { class: "row" },
    [
      ["span", { class: "what" }, ["A2A bind"]],
      ["input", { id: "listener-a2a-host", type: "text", maxlength: "120", value: "127.0.0.1" }],
      ["input", { id: "listener-a2a-port", type: "number", min: "0", max: "65535", value: "47824" }],
      ["button", { id: "listener-a2a-gen", type: "button" }, ["Generate token"]],
      ["button", { id: "listener-a2a-clear", type: "button", class: "danger" }, ["Clear token"]],
    ],
  ],
  [
    "label",
    { class: "row switch" },
    [
      ["input", { id: "listener-wyoming-enabled", type: "checkbox" }],
      ["span", { class: "what" }, ["Wyoming Voice Bridge (authenticated TCP)"]],
      ["span", { id: "listener-wyoming-status", class: "why" }, ["Off"]],
    ],
  ],
  [
    "label",
    { class: "row switch" },
    [
      ["input", { id: "listener-wyoming-lan", type: "checkbox" }],
      ["span", { class: "what" }, ["Allow private LAN connections for Wyoming"]],
      ["span", { class: "why" }, ["Required before binding Wyoming to a private LAN IP."]],
    ],
  ],
  [
    "div",
    { class: "row" },
    [
      ["span", { class: "what" }, ["Wyoming bind"]],
      ["input", { id: "listener-wyoming-host", type: "text", maxlength: "120", value: "127.0.0.1" }],
      ["input", { id: "listener-wyoming-port", type: "number", min: "0", max: "65535", value: "10700" }],
      ["button", { id: "listener-wyoming-gen", type: "button" }, ["Generate token"]],
      ["button", { id: "listener-wyoming-clear", type: "button", class: "danger" }, ["Clear token"]],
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
      ["input", { id: "startAtLogin", type: "checkbox" }],
      ["span", { class: "what" }, ["Start when I log in"]],
    ],
  ],
];
