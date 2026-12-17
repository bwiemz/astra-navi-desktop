import type { PanelNode } from "./domBuilder.ts";

/**
 * Modular DOM tree for the Unified "Review & Share Beta Report" Drawer (`Phase v6.1`).
 * Unifies AI Output Report, Support Bundle, Zero-PII Crashpad Summaries, and Replay Diagnostics
 * into one read-only scrubbed JSON preview BEFORE allowing local save or GitHub Issue launch.
 * Built strictly via `PanelNode` / `document.createElement`.
 */
export const BETA_REPORT_DRAWER_NODES: readonly PanelNode[] = [
  [
    "div",
    {
      id: "beta-report-drawer-section",
      class: "mcp-group",
      "data-panel": "beta-report-drawer",
    },
    [
      [
        "div",
        { class: "mcp-head" },
        [
          ["strong", null, ["Unified Review & Share Beta Report"]],
          [
            "span",
            {
              id: "beta-report-pii-badge",
              class: "mcp-badge mcp-badge-off",
              role: "status",
              "aria-live": "polite",
            },
            ["Zero telemetry · Preview required"],
          ],
        ],
      ],
      [
        "p",
        { class: "why" },
        [
          "Combines AI output feedback, redacted support diagnostics, local zero-PII Crashpad summaries, and scrubbed replay metadata into one read-only preview. Nothing is saved or opened until you inspect the exact scrubbed JSON.",
        ],
      ],
      [
        "div",
        { class: "backup-actions" },
        [
          [
            "button",
            {
              id: "beta-report-drawer-open-btn",
              type: "button",
              class: "quiet",
            },
            ["Review & Share Beta Report"],
          ],
        ],
      ],
      [
        "div",
        {
          id: "beta-report-drawer",
          class: "banner banner-column",
          role: "region",
          "aria-label": "Review and Share Beta Report drawer",
          hidden: "",
        },
        [
          [
            "div",
            { class: "mcp-head" },
            [
              ["strong", null, ["Review Scrubbed Beta Report JSON"]],
              [
                "button",
                {
                  id: "beta-report-drawer-close-btn",
                  type: "button",
                  class: "quiet",
                },
                ["Close Drawer"],
              ],
            ],
          ],
          [
            "label",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Category"]],
              [
                "select",
                { id: "beta-report-category", "aria-label": "Beta report category" },
                [
                  ["option", { value: "inaccurate" }, ["Inaccurate or hallucinated information"]],
                  ["option", { value: "harmful-or-unsafe" }, ["Harmful, offensive, or unsafe AI output"]],
                  ["option", { value: "out-of-character" }, ["Persona drift / out-of-character reply"]],
                  ["option", { value: "prompt-injection" }, ["Suspicious tool call or prompt injection"]],
                  ["option", { value: "other", selected: "" }, ["Other beta bug or diagnostics report"]],
                ],
              ],
            ],
          ],
          [
            "label",
            { class: "row" },
            [
              ["span", { class: "what" }, ["What happened"]],
              [
                "textarea",
                {
                  id: "beta-report-note",
                  rows: "3",
                  maxlength: "2000",
                  placeholder: "Describe the issue (all keys, paths, emails, and secrets are automatically scrubbed in preview)…",
                },
              ],
            ],
          ],
          [
            "label",
            { class: "row switch" },
            [
              ["input", { id: "beta-report-include-support", type: "checkbox", checked: "" }],
              ["span", { class: "what" }, ["Include redacted Support Bundle diagnostics"]],
            ],
          ],
          [
            "label",
            { class: "row switch" },
            [
              ["input", { id: "beta-report-include-crashpad", type: "checkbox", checked: "" }],
              ["span", { class: "what" }, ["Include local zero-PII Crashpad summaries"]],
            ],
          ],
          [
            "label",
            { class: "row switch" },
            [
              ["input", { id: "beta-report-include-replay", type: "checkbox", checked: "" }],
              ["span", { class: "what" }, ["Include scrubbed Replay summary (withheld turns omitted)"]],
            ],
          ],
          [
            "label",
            { class: "row switch" },
            [
              ["input", { id: "beta-report-include-excerpt", type: "checkbox" }],
              ["span", { class: "what" }, ["Include scrubbed latest AI reply excerpt (opt-in)"]],
            ],
          ],
          [
            "div",
            { class: "backup-actions" },
            [
              [
                "button",
                { id: "beta-report-preview-btn", type: "button" },
                ["Build Scrubbed Preview"],
              ],
              [
                "button",
                { id: "beta-report-save-btn", type: "button", class: "quiet", disabled: "" },
                ["Save Local Scrubbed JSON"],
              ],
              [
                "button",
                { id: "beta-report-github-btn", type: "button", class: "quiet", disabled: "" },
                ["Open Pre-Filled GitHub Issue"],
              ],
            ],
          ],
          [
            "p",
            {
              id: "beta-report-drawer-status",
              class: "why",
              role: "status",
              "aria-live": "polite",
            },
            ["Click Build Scrubbed Preview to inspect the exact JSON before saving or opening GitHub."],
          ],
          [
            "pre",
            {
              id: "beta-report-json-preview",
              class: "why",
              hidden: "",
            },
          ],
        ],
      ],
    ],
  ],
];
