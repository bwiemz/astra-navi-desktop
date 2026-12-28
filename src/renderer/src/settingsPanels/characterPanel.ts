import type { PanelNode } from "./domBuilder.ts";

export const CHARACTER_BOTTOM_NODES: readonly PanelNode[] = [
  [
    "div",
    { id: "char-imported", class: "row", hidden: "" },
    [
      ["span", { class: "what" }, ["Imported persona (not in use)"]],
      [
        "div",
        null,
        [
          [
            "span",
            { class: "why" },
            [
              "Read from another agent's SOUL.md. None of it is in use. To use any of it, type it into the fields on the Astra page yourself.",
            ],
          ],
          ["pre", { id: "char-imported-text", class: "why" }],
          ["button", { id: "char-imported-discard", type: "button", class: "quiet" }, ["Discard"]],
        ],
      ],
    ],
  ],
  ["h3", null, ["Import from OpenClaw / Hermes (user-initiated only)"]],
  [
    "p",
    { id: "migration-note", class: "note" },
    [
      "Astra Navi never scans third-party agent folders automatically. Run an explicit preview or import below. The import here brings in skills only, quarantined as untrusted local-only data that never overrides safety rules. A persona or memories come in only when asked for from the command line (",
      ["code", null, ["astra import --apply-soul --apply-memories"]],
      "): the persona is held for you to read and is never put to use, and the memories are kept as untrusted notes.",
    ],
  ],
  [
    "div",
    { class: "row" },
    [
      ["span", { class: "what" }, ["Source ecosystem"]],
      [
        "div",
        { class: "backup-actions" },
        [
          [
            "select",
            { id: "migration-from", "aria-label": "Migration source ecosystem" },
            [
              ["option", { value: "openclaw" }, ["OpenClaw (~/.openclaw)"]],
              ["option", { value: "hermes" }, ["Hermes (~/.hermes)"]],
            ],
          ],
          [
            "input",
            {
              id: "migration-source-dir",
              type: "text",
              placeholder: "Optional custom source folder",
              autocomplete: "off",
            },
          ],
          [
            "button",
            { id: "migration-preview-btn", type: "button", class: "quiet" },
            [
              "Preview (Dry Run)",
            ],
          ],
          ["button", { id: "migration-apply-btn", type: "button" }, ["Import Skills & Stage"]],
        ],
      ],
      ["span", { id: "migration-status", class: "why", role: "status", "aria-live": "polite" }],
    ],
  ],
  [
    "div",
    { class: "row" },
    [
      ["span", { class: "what" }, ["Discovered SKILL.md"]],
      ["ul", { id: "skills-list", class: "machines" }],
    ],
  ],
];
