import type { PanelNode } from "./domBuilder.ts";
import { BETA_REPORT_DRAWER_NODES } from "./betaReportDrawerPanel.ts";

/**
 * Modular DOM tree for the Settings *Updates & Diagnostics* panel (Phase v6.0 Track 2 + v6.1).
 * Built strictly via `PanelNode` / `document.createElement`.
 */
export const UPDATES_DIAGNOSTICS_NODES: readonly PanelNode[] = [
  [
    "div",
    {
      id: "updates-diagnostics-panel",
      class: "mcp-group",
      "data-panel": "updates-diagnostics",
    },
    [
      ["h3", null, ["Updates, Rollback & Local-First Diagnostics"]],
      [
        "p",
        { class: "note" },
        [
          "Switch release channels (stable / beta), review 2× <15s automatic rollback Safe Mode notices, inspect local zero-PII Crashpad summaries (zero outbound upload), preview scrubbed crash reports before explicit export, view interruption telemetry JSONL, and check Blackwell/GPU quantization capability.",
        ],
      ],
      [
        "div",
        {
          id: "beta-safe-mode-rollback-banner",
          class: "banner banner-column",
          role: "alert",
          hidden: "",
        },
        [
          [
            "div",
            { class: "mcp-head" },
            [
              ["strong", null, ["Safe Mode — Automatic Rollback Triggered"]],
              [
                "span",
                { id: "beta-safe-mode-rollback-badge", class: "mcp-badge mcp-badge-err" },
                ["Safe Mode"],
              ],
            ],
          ],
          ["p", { id: "beta-safe-mode-rollback-detail", class: "why" }],
          [
            "div",
            { class: "backup-actions" },
            [
              [
                "button",
                {
                  id: "beta-safe-mode-rollback-dismiss",
                  type: "button",
                  class: "quiet",
                },
                ["Acknowledge & Dismiss Notice"],
              ],
            ],
          ],
        ],
      ],
      [
        "div",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Release channel"]],
          [
            "div",
            { class: "backup-actions" },
            [
              [
                "select",
                { id: "beta-updater-channel", "aria-label": "Release channel" },
                [
                  ["option", { value: "stable", selected: "" }, ["Stable (default)"]],
                  ["option", { value: "beta" }, ["Beta (pre-release opt-in)"]],
                ],
              ],
              [
                "button",
                { id: "beta-updater-channel-apply", type: "button", class: "quiet" },
                ["Apply Channel"],
              ],
              [
                "button",
                { id: "beta-updater-rollback-btn", type: "button", class: "danger" },
                ["Roll Back to Previous Version"],
              ],
              [
                "button",
                { id: "beta-updater-refresh-btn", type: "button", class: "quiet" },
                ["Refresh Status"],
              ],
            ],
          ],
          [
            "span",
            {
              id: "beta-updater-status-text",
              class: "why",
              role: "status",
              "aria-live": "polite",
            },
            ["Channel status not loaded yet."],
          ],
        ],
      ],
      [
        "div",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Blackwell / GPU Quantization"]],
          [
            "div",
            { class: "backup-actions" },
            [
              [
                "button",
                { id: "beta-gpu-quant-refresh-btn", type: "button", class: "quiet" },
                ["Probe GPU Quant Support"],
              ],
            ],
          ],
          [
            "span",
            {
              id: "beta-gpu-quant-summary",
              class: "why",
              role: "status",
              "aria-live": "polite",
            },
            ["Default Q4_K_M active until probed."],
          ],
        ],
      ],
      [
        "div",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Local Zero-PII Crashpad Summaries"]],
          [
            "div",
            { class: "backup-actions" },
            [
              [
                "button",
                { id: "beta-crashpad-scan-btn", type: "button", class: "quiet" },
                ["Scan & Purge Raw Dumps"],
              ],
              [
                "button",
                { id: "beta-crashpad-export-btn", type: "button", class: "quiet" },
                ["Export Crashpad JSON"],
              ],
            ],
          ],
          [
            "span",
            {
              id: "beta-crashpad-status",
              class: "why",
              role: "status",
              "aria-live": "polite",
            },
            ["Zero-upload local Crashpad active. Raw .dmp files are purged after extraction (7-day ceiling)."],
          ],
        ],
      ],
      ["ul", { id: "beta-crashpad-summary-list", class: "machines", "aria-label": "Local Crashpad summaries" }],
      [
        "pre",
        {
          id: "beta-crashpad-export-preview",
          class: "why",
          hidden: "",
        },
      ],
      [
        "label",
        { class: "row switch" },
        [
          ["input", { id: "beta-crash-reports-enabled", type: "checkbox" }],
          ["span", { class: "what" }, ["Allow explicit PII-scrubbed crash report export (opt-in)"]],
          [
            "span",
            { id: "beta-crash-health-summary", class: "why", role: "status", "aria-live": "polite" },
            ["Crash reporting off by default (zero automatic uploads)."],
          ],
        ],
      ],
      [
        "div",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Preview & Export Crash Report"]],
          [
            "div",
            { class: "backup-actions" },
            [
              [
                "button",
                { id: "beta-crash-preview-btn", type: "button", class: "quiet" },
                ["Preview Scrubbed Report"],
              ],
              [
                "button",
                { id: "beta-crash-export-btn", type: "button", class: "quiet", disabled: "" },
                ["Approve & Export Previewed Report"],
              ],
            ],
          ],
          [
            "span",
            { id: "beta-crash-export-status", class: "why", role: "status", "aria-live": "polite" },
          ],
        ],
      ],
      [
        "pre",
        {
          id: "beta-crash-preview-json",
          class: "why",
          hidden: "",
        },
      ],
      [
        "div",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Interruption Telemetry Log"]],
          [
            "div",
            { class: "backup-actions" },
            [
              [
                "button",
                { id: "beta-interruption-refresh-btn", type: "button", class: "quiet" },
                ["Refresh Summary"],
              ],
              [
                "button",
                { id: "beta-interruption-jsonl-btn", type: "button", class: "quiet" },
                ["View JSONL Export"],
              ],
            ],
          ],
          [
            "span",
            {
              id: "beta-interruption-summary",
              class: "why",
              role: "status",
              "aria-live": "polite",
            },
            ["Local interruption reaction telemetry summary."],
          ],
        ],
      ],
      [
        "pre",
        {
          id: "beta-interruption-jsonl-view",
          class: "why",
          hidden: "",
        },
      ],
      ...BETA_REPORT_DRAWER_NODES,
    ],
  ],
];
