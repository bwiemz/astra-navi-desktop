import type { PanelNode } from "./domBuilder.ts";

/**
 * Pure DOM node tree for Settings -> *Well-Being & Boundaries*
 * (`#slot-flourishing-boundaries`, Phase v8.3 Track 2).
 *
 * Strictly zero raw HTML string sinks (`document.createElement` / `textContent` only).
 * Strictly open-core and never paywalled.
 */
export const FLOURISHING_BOUNDARIES_NODES: readonly PanelNode[] = [
  [
    "div",
    { id: "flourishing-boundaries-root", class: "mcp-group" },
    [
      [
        "div",
        { class: "mcp-head" },
        [
          ["h3", null, ["Well-Being & Boundaries (v8.3)"]],
          [
            "span",
            { id: "flourishing-open-core-badge", class: "mcp-badge mcp-badge-ok" },
            ["Open-Core · Never Paywalled"],
          ],
          [
            "span",
            { id: "flourishing-local-only-badge", class: "mcp-badge mcp-badge-ok" },
            ["0 outbound bytes — local encrypted SQLite only"],
          ],
        ],
      ],
      [
        "p",
        { class: "note" },
        [
          "RCT-backed epistemic honesty and anti-dependency safeguards (Guingrich & Graziano AIES 2025, ",
          "Zhang et al. 2025, Fang et al. MIT Media Lab + OpenAI RCT). Blocks guilt-tripping, ",
          "exclusivity hooks, false sentience, unrequested romantic escalation, and social isolation ",
          "while tracking nocturnal high-disclosure pacing strictly inside local encrypted ",
          ["code", null, ["usage-health-pacing.enc"]],
          " (0 outbound telemetry bytes, 0 raw message text stored).",
        ],
      ],
      [
        "p",
        {
          id: "flourishing-status-summary",
          class: "why",
          role: "status",
          "aria-live": "polite",
        },
        ["Loading Well-Being & Boundaries status…"],
      ],
      [
        "label",
        { class: "row switch", for: "flourishing-epistemic-toggle" },
        [
          ["input", { id: "flourishing-epistemic-toggle", type: "checkbox", checked: "checked" }],
          ["span", { class: "what" }, ["Epistemic-honesty & anti-dependency guard"]],
          [
            "span",
            { class: "why" },
            [
              "Keeps warm companion tone while blocking guilt-tripping, exclusivity hooks, false-sentience claims, and social-isolation nudges across EN/JA/ZH.",
            ],
          ],
        ],
      ],
      [
        "label",
        { class: "row switch", for: "flourishing-nocturnal-toggle" },
        [
          ["input", { id: "flourishing-nocturnal-toggle", type: "checkbox", checked: "checked" }],
          ["span", { class: "what" }, ["Nocturnal high-disclosure cool-down pacing"]],
          [
            "span",
            { class: "why" },
            [
              "Detects heavy late-night high-disclosure streaks locally and offers gentle, non-preachy cool-down breaks.",
            ],
          ],
        ],
      ],
      [
        "label",
        { class: "row switch", for: "flourishing-social-bridge-toggle" },
        [
          [
            "input",
            { id: "flourishing-social-bridge-toggle", type: "checkbox", checked: "checked" },
          ],
          ["span", { class: "what" }, ["Gentle offline human-connection nudges"]],
          [
            "span",
            { class: "why" },
            [
              "After consecutive intense nocturnal sessions, gently encourages resting or checking in with trusted friends, family, or offline support.",
            ],
          ],
        ],
      ],
      [
        "div",
        { class: "row" },
        [
          ["label", { class: "what", for: "flourishing-nocturnal-start" }, ["Nocturnal window start hour (0–23)"]],
          [
            "input",
            {
              id: "flourishing-nocturnal-start",
              type: "number",
              min: "0",
              max: "23",
              step: "1",
              value: "23",
            },
          ],
          ["label", { class: "what", for: "flourishing-nocturnal-end" }, ["End hour (0–23)"]],
          [
            "input",
            {
              id: "flourishing-nocturnal-end",
              type: "number",
              min: "0",
              max: "23",
              step: "1",
              value: "5",
            },
          ],
        ],
      ],
      [
        "div",
        { class: "row" },
        [
          [
            "label",
            { class: "what", for: "flourishing-daily-minutes" },
            ["Daily intensity threshold (minutes)"],
          ],
          [
            "input",
            {
              id: "flourishing-daily-minutes",
              type: "number",
              min: "15",
              max: "480",
              step: "5",
              value: "90",
            },
          ],
          [
            "label",
            { class: "what", for: "flourishing-streak-days" },
            ["Nocturnal streak threshold (days)"],
          ],
          [
            "input",
            {
              id: "flourishing-streak-days",
              type: "number",
              min: "1",
              max: "14",
              step: "1",
              value: "3",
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
            { id: "flourishing-save-btn", type: "button" },
            ["Save Boundaries & Pacing"],
          ],
          [
            "button",
            { id: "flourishing-refresh-btn", type: "button", class: "quiet" },
            ["Refresh 30-Day Summary"],
          ],
          [
            "button",
            { id: "flourishing-reset-history-btn", type: "button", class: "danger" },
            ["Reset Local Usage History"],
          ],
        ],
      ],
      [
        "p",
        {
          id: "flourishing-action-status",
          class: "why",
          role: "status",
          "aria-live": "polite",
        },
        ["Changes are stored locally in encrypted usage-health-pacing.enc only."],
      ],
      ["div", { id: "flourishing-summary-grid", class: "mcp-grid" }],
    ],
  ],
];
