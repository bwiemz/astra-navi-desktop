import type { PanelNode } from "./domBuilder.ts";

/**
 * Modular DOM tree for the Settings *Voice & Latency* Smart Turn v3 ONNX endpointing card
 * (Phase v7.0 Track 2). Built strictly via `PanelNode` / `document.createElement` and `textContent`.
 */
export const SMART_TURN_NODES: readonly PanelNode[] = [
  [
    "div",
    {
      id: "smart-turn-root",
      class: "mcp-group",
      "data-panel": "smart-turn-v3",
    },
    [
      ["h3", null, ["Voice & Latency — Smart Turn v3 Audio Endpointing (BSD-2-Clause)"]],
      [
        "p",
        { class: "note" },
        [
          "Zero-cloud local pipecat-ai/smart-turn-v3 ONNX int8 audio endpointing (16 kHz Whisper 80-mel log-mel, pinned SHA-256). Commits completed turns rapidly while holding mid-thought hesitations with subtle non-interrupting nods and sub-50 ms AEC3 barge-in cancel.",
        ],
      ],
      [
        "div",
        { class: "backup-actions" },
        [
          [
            "span",
            { id: "smart-turn-session-badge", class: "mcp-badge mcp-badge-off" },
            ["Prosody Fallback (Standby)"],
          ],
          [
            "span",
            { id: "smart-turn-p95-ms", class: "mcp-badge mcp-badge-off" },
            ["p95 CPU: — ms"],
          ],
          [
            "button",
            { id: "smart-turn-refresh-btn", type: "button", class: "quiet" },
            ["Refresh Endpointing"],
          ],
        ],
      ],
      [
        "div",
        { class: "mcp-card" },
        [
          [
            "label",
            { class: "row", for: "smart-turn-threshold-slider" },
            [
              ["span", { class: "what" }, ["Turn-completion threshold"]],
              [
                "input",
                {
                  id: "smart-turn-threshold-slider",
                  type: "range",
                  min: "0.35",
                  max: "0.90",
                  step: "0.05",
                  value: "0.65",
                },
              ],
              [
                "output",
                { id: "smart-turn-threshold-value", for: "smart-turn-threshold-slider" },
                ["0.65"],
              ],
              [
                "span",
                { class: "why" },
                [
                  "Higher values wait longer before committing pauses; lower values commit faster after completed clauses.",
                ],
              ],
            ],
          ],
          [
            "label",
            { class: "row switch", for: "smart-turn-hold-nod-toggle" },
            [
              [
                "input",
                {
                  id: "smart-turn-hold-nod-toggle",
                  type: "checkbox",
                  checked: "",
                },
              ],
              ["span", { class: "what" }, ["Subtle hesitation hold nod (> 600 ms)"]],
              [
                "span",
                { class: "why" },
                [
                  "Emits a gentle non-interrupting avatar listening nod during mid-thought hesitations while keeping full-duplex AEC3 barge-in active.",
                ],
              ],
            ],
          ],
          [
            "p",
            {
              id: "smart-turn-status-line",
              class: "why",
              role: "status",
              "aria-live": "polite",
            },
            ["Smart Turn v3 endpointing ready."],
          ],
        ],
      ],
    ],
  ],
];
