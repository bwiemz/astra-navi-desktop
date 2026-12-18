import type { PanelNode } from "./domBuilder.ts";

/**
 * Modular DOM tree for Phase v7.4 Track 1 Settings *Proactivity & Adaptation*
 * (`src/renderer/src/settingsPanels/proactivityPanel.ts`).
 *
 * Built strictly via `PanelNode` / `document.createElement` and `textContent`.
 */
export const PROACTIVITY_ADAPTATION_NODES: readonly PanelNode[] = [
  [
    "div",
    {
      id: "proactivity-adaptation-root",
      class: "mcp-group",
      "data-panel": "proactivity-adaptation-v74",
    },
    [
      ["h3", null, ["Proactivity & Adaptation — Safe DR-OPE Contextual Bandit (v7.4)"]],
      [
        "p",
        { class: "note" },
        [
          "Learns interruption timing strictly from encrypted zero-PII local telemetry (interruption-log.enc v2). Promotes over v4_heuristic_fallback only when Doubly Robust OPE anytime-valid LCB strictly improves both net utility and false-interruption rate, with automatic rollback on regime shift.",
        ],
      ],
      [
        "div",
        { class: "backup-actions" },
        [
          [
            "span",
            { id: "proactivity-policy-badge", class: "mcp-badge mcp-badge-off" },
            ["Policy: v4_heuristic_fallback"],
          ],
          [
            "span",
            { id: "proactivity-epsilon-badge", class: "mcp-badge mcp-badge-off" },
            ["Exploration ε: 0.05 (≤ 0.05 cap)"],
          ],
          [
            "span",
            { id: "proactivity-propensity-badge", class: "mcp-badge mcp-badge-on" },
            ["Hard-Bound p(a|x)=1.0: 100%"],
          ],
        ],
      ],
      [
        "div",
        { class: "mcp-card" },
        [
          ["h4", null, ["DR-OPE & Anytime-Valid LCB Promotion Gate"]],
          [
            "p",
            { id: "proactivity-drope-bounds", class: "why" },
            ["DR-OPE LCB: awaiting labeled local traces (v4_heuristic_fallback active)."],
          ],
          [
            "p",
            { id: "proactivity-drope-summary", class: "why" },
            ["0 encrypted telemetry events · 0 labeled samples · rolling 7d negative reactions: 0/10."],
          ],
          [
            "label",
            { class: "row", for: "proactivity-epsilon-select" },
            [
              ["span", { class: "what" }, ["Bounded safe exploration (ε ≤ 0.05)"]],
              [
                "select",
                { id: "proactivity-epsilon-select" },
                [
                  ["option", { value: "0.05" }, ["ε = 0.05 (5% safe exploration outside hard bounds)"]],
                  ["option", { value: "0" }, ["ε = 0.00 (Fully deterministic, p = 1.0)"]],
                ],
              ],
              [
                "span",
                { class: "why" },
                [
                  "Strictly disabled inside Game Mode, Deep Focus, Sleep, and post-farewell boundaries where p(a|x) = 1.0 is enforced unconditionally.",
                ],
              ],
            ],
          ],
          [
            "div",
            { class: "backup-actions" },
            [
              [
                "button",
                { id: "proactivity-refresh-btn", type: "button", class: "quiet" },
                ["Refresh Proactivity Status"],
              ],
              [
                "button",
                { id: "proactivity-evaluate-btn", type: "button", class: "quiet" },
                ["Evaluate DR-OPE Bandit"],
              ],
              [
                "button",
                { id: "proactivity-reset-btn", type: "button", class: "danger" },
                ["Reset Learned Proactivity Policy"],
              ],
            ],
          ],
          [
            "p",
            {
              id: "proactivity-status-line",
              class: "why",
              role: "status",
              "aria-live": "polite",
            },
            ["Proactivity & Adaptation ready (v4_heuristic_fallback)."],
          ],
        ],
      ],
      [
        "div",
        { class: "mcp-card" },
        [
          ["h4", null, ["Hard-Blocked Boundaries (Deterministic Defer, p = 1.0)"]],
          [
            "p",
            { id: "proactivity-hard-blocks", class: "why" },
            ["Game Mode: 0 · Deep Focus: 0 · Sleep Boundary: 0 · Post-Farewell: 0 (0 exploration leaks)."],
          ],
        ],
      ],
      [
        "div",
        { class: "mcp-card" },
        [
          ["h4", null, ["Hard Anti-Manipulation Reward Invariants (arXiv:2508.19258)"]],
          [
            "p",
            { id: "proactivity-antimanip-note", class: "why" },
            [
              "Closed reward weights only — turn count, word count, dwell time, and session length are strictly prohibited. AI Chaperone mirrorGain ceiling ≤ 0.35 with EN/JA/ZH farewell dark-pattern blocking.",
            ],
          ],
          [
            "table",
            {
              id: "proactivity-reward-table",
              class: "mcp-table",
              "aria-label": "Anti-manipulation proactivity reward weights",
            },
            [
              [
                "thead",
                null,
                [
                  [
                    "tr",
                    null,
                    [
                      ["th", null, ["Post-Delivery Resolution"]],
                      ["th", null, ["Fixed Reward"]],
                      ["th", null, ["Meaning"]],
                    ],
                  ],
                ],
              ],
              [
                "tbody",
                { id: "proactivity-reward-tbody" },
                [
                  [
                    "tr",
                    null,
                    [
                      ["td", null, ["task_acted"]],
                      ["td", null, ["+1.0"]],
                      ["td", null, ["Owner acted directly on the surfaced update"]],
                    ],
                  ],
                  [
                    "tr",
                    null,
                    [
                      ["td", null, ["acknowledged_brief"]],
                      ["td", null, ["+0.4"]],
                      ["td", null, ["Owner briefly acknowledged a helpful notice"]],
                    ],
                  ],
                  [
                    "tr",
                    null,
                    [
                      ["td", null, ["ignored"]],
                      ["td", null, ["-0.2"]],
                      ["td", null, ["No interaction within reaction window"]],
                    ],
                  ],
                  [
                    "tr",
                    null,
                    [
                      ["td", null, ["dismissed"]],
                      ["td", null, ["-1.0"]],
                      ["td", null, ["Owner dismissed the interruption"]],
                    ],
                  ],
                  [
                    "tr",
                    null,
                    [
                      ["td", null, ["silenced"]],
                      ["td", null, ["-2.0"]],
                      ["td", null, ["Owner silenced or quieted the category"]],
                    ],
                  ],
                ],
              ],
            ],
          ],
        ],
      ],
    ],
  ],
];
