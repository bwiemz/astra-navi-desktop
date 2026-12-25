import type { PanelNode } from "./domBuilder.ts";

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
        [
          ["button", { id: "inf-test", type: "button", class: "quiet" }, ["Test & List Models"]],
        ],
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
        {
          id: "selfRepair-maxAttempts",
          type: "number",
          min: "3",
          max: "20",
          step: "1",
          value: "10",
        },
      ],
      ["span", { class: "why" }, ["From 3 to 20."]],
    ],
  ],
];
