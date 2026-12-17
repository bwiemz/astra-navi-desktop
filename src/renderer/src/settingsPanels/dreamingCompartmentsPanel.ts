import type { PanelNode } from "./domBuilder.ts";

/**
 * Modular DOM tree for the Settings *Dreaming 3.0 & Compartments (DurableUn)* panel.
 * Strictly opt-in (off by default) and strictly skills/style ONLY (zero personal facts).
 */
export const DREAMING3_COMPARTMENTS_NODES: readonly PanelNode[] = [
  [
    "div",
    {
      id: "dreaming3-compartments-root",
      class: "mcp-group",
      "data-panel": "dreaming3-compartments",
    },
    [
      ["h3", null, ["Dreaming 3.0 & Isolated Compartments (Skills & Style Only)"]],
      [
        "p",
        { class: "note" },
        [
          "Optional local QLoRA / SMF weight adaptation restricted strictly to isolated skill and style compartments (personal facts stay symbolic in Memory OS). Every compartment trains strictly from the frozen base model so wiping a compartment yields exact 0% recovery across BF16 and INT4.",
        ],
      ],
      [
        "label",
        { class: "row switch" },
        [
          ["input", { id: "dreaming3-enabled-toggle", type: "checkbox" }],
          [
            "span",
            { class: "what" },
            ["Enable Dreaming 3.0 local skill/style compartments (opt-in, off by default)"],
          ],
          [
            "span",
            { id: "dreaming3-status-line", class: "why", role: "status", "aria-live": "polite" },
            ["Disabled by default (zero background training or disk writes)."],
          ],
        ],
      ],
      [
        "div",
        { class: "backup-actions" },
        [
          [
            "button",
            { id: "dreaming3-refresh-btn", type: "button", class: "quiet" },
            ["Refresh Compartments"],
          ],
          [
            "span",
            { id: "dreaming3-audit-badge", class: "mcp-badge mcp-badge-off" },
            ["BF16->INT4 DurableUn Audit: Pending"],
          ],
          [
            "span",
            { id: "dreaming3-vram-budget-badge", class: "mcp-badge mcp-badge-ok" },
            ["VRAM Budget < 16.0 GB"],
          ],
        ],
      ],
      [
        "p",
        { id: "dreaming3-audit-detail", class: "why" },
        ["Kill-criterion: auto-disables on >0% post-wipe canary recovery or >=16 GB VRAM."],
      ],
      [
        "div",
        { class: "mcp-card" },
        [
          ["strong", null, ["Admit Skill / Style Record (Personal Facts Blocked)"]],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Compartment ID"]],
              [
                "input",
                {
                  id: "dreaming3-comp-id",
                  type: "text",
                  placeholder: "e.g. style-concise-exec or skill-code-review",
                  autocomplete: "off",
                },
              ],
            ],
          ],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Domain (Skills / Style ONLY)"]],
              [
                "select",
                { id: "dreaming3-domain", "aria-label": "Dreaming 3.0 compartment domain" },
                [
                  ["option", { value: "style" }, ["style (response formatting & tone)"]],
                  ["option", { value: "skill" }, ["skill (repeatable workflow pattern)"]],
                ],
              ],
            ],
          ],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Title"]],
              [
                "input",
                {
                  id: "dreaming3-record-title",
                  type: "text",
                  placeholder: "e.g. Concise bullet summary format",
                  autocomplete: "off",
                },
              ],
            ],
          ],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Prompt Example"]],
              [
                "input",
                {
                  id: "dreaming3-record-prompt",
                  type: "text",
                  placeholder: "Summarize local test health cleanly.",
                  autocomplete: "off",
                },
              ],
            ],
          ],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Target Style / Skill Output"]],
              [
                "input",
                {
                  id: "dreaming3-record-response",
                  type: "text",
                  placeholder: "[STATUS] Green - 0 failures - Next: ship PR",
                  autocomplete: "off",
                },
              ],
            ],
          ],
          [
            "div",
            { class: "backup-actions" },
            [
              [
                "button",
                { id: "dreaming3-admit-btn", type: "button", class: "primary" },
                ["Admit to Compartment"],
              ],
              ["span", { id: "dreaming3-admit-feedback", class: "why" }],
            ],
          ],
        ],
      ],
      [
        "div",
        { class: "mcp-card" },
        [
          ["strong", null, ["Active Skill & Style Compartments"]],
          [
            "p",
            { id: "dreaming3-wipe-receipt-status", class: "why", role: "status", "aria-live": "polite" },
            ["No compartment wipe executed in this session."],
          ],
          [
            "div",
            { id: "dreaming3-compartments-list", class: "mcp-list" },
            [["p", { class: "why" }, ["No skill/style compartments created yet."]]],
          ],
        ],
      ],
    ],
  ],
];
