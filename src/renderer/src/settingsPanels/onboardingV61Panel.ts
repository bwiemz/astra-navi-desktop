import type { PanelNode } from "./domBuilder.ts";

/**
 * Modular DOM tree for Phase v6.1 Zero-Friction `< 90s` Onboarding Step 1 controls:
 *   - Visual Hardware-Fit Badge ("Fits 100% in VRAM" / "Partial RAM offload" / "Use local server")
 *   - Strictly Loopback (`127.0.0.1`) Local Server Auto-Discovery (explicit user-click bind)
 *   - Two-Stage Instant-Warmup Progress + Turn-Boundary Hot-Swap indicator
 *
 * Built strictly via `PanelNode` / `document.createElement`.
 */
export const ONBOARDING_V61_NODES: readonly PanelNode[] = [
  [
    "div",
    {
      id: "wiz-v61-onboarding-panel",
      class: "mcp-group",
      "data-panel": "onboarding-v61",
    },
    [
      [
        "div",
        { class: "mcp-head" },
        [
          ["strong", null, ["Hardware Fit & Instant Warmup (< 90s)"]],
          [
            "span",
            {
              id: "wiz-hw-fit-badge",
              class: "mcp-badge mcp-badge-off",
              role: "status",
              "aria-live": "polite",
            },
            ["Checking hardware fit…"],
          ],
        ],
      ],
      [
        "p",
        {
          id: "wiz-hw-fit-detail",
          class: "why",
          role: "status",
          "aria-live": "polite",
        },
        ["Select a brain tier or probe hardware to inspect VRAM/RAM fit."],
      ],
      [
        "div",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Local servers (127.0.0.1)"]],
          [
            "div",
            { class: "backup-actions" },
            [
              [
                "button",
                {
                  id: "wiz-discover-local-btn",
                  type: "button",
                  class: "quiet",
                },
                ["Scan 127.0.0.1 Local Servers"],
              ],
            ],
          ],
          [
            "span",
            {
              id: "wiz-discover-local-status",
              class: "why",
              role: "status",
              "aria-live": "polite",
            },
            [
              "Read-only loopback scan (Ollama 11434, LM Studio 1234, llama-server 8080). Never auto-binds without your click.",
            ],
          ],
        ],
      ],
      [
        "ul",
        {
          id: "wiz-local-servers-list",
          class: "machines",
          "aria-label": "Discovered local inference servers on 127.0.0.1",
        },
      ],
      [
        "div",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Two-Stage Warmup"]],
          [
            "div",
            { class: "backup-actions" },
            [
              [
                "button",
                {
                  id: "wiz-two-stage-start-btn",
                  type: "button",
                },
                ["Start <90s Two-Stage Warmup"],
              ],
              [
                "button",
                {
                  id: "wiz-two-stage-pause-btn",
                  type: "button",
                  class: "quiet",
                  disabled: "",
                },
                ["Pause Warmup"],
              ],
              [
                "button",
                {
                  id: "wiz-two-stage-cancel-btn",
                  type: "button",
                  class: "quiet",
                  disabled: "",
                },
                ["Cancel"],
              ],
            ],
          ],
          [
            "span",
            {
              id: "wiz-two-stage-hotswap-badge",
              class: "mcp-badge mcp-badge-off",
              role: "status",
              "aria-live": "polite",
            },
            ["Hot-swap: idle"],
          ],
        ],
      ],
      [
        "div",
        { id: "wiz-two-stage-progress-box", class: "wiz-download-box" },
        [
          [
            "div",
            { class: "wiz-dl-top" },
            [
              ["span", { class: "why" }, ["Stage 1 (~500 MB Qwen3.5 0.8B instant reply):"]],
              ["progress", { id: "wiz-two-stage-stage1-bar", max: "100", value: "0" }],
            ],
          ],
          [
            "div",
            { class: "wiz-dl-top" },
            [
              ["span", { class: "why" }, ["Stage 2 (Primary 4B/9B/27B background upgrade):"]],
              ["progress", { id: "wiz-two-stage-stage2-bar", max: "100", value: "0" }],
            ],
          ],
          [
            "p",
            {
              id: "wiz-two-stage-status",
              class: "why",
              role: "status",
              "aria-live": "polite",
            },
            [
              "Ready: Stage 1 downloads ~500 MB 0.8B first (<90s @ 100 Mbps), then Stage 2 upgrades in the background and hot-swaps cleanly at a turn boundary.",
            ],
          ],
        ],
      ],
    ],
  ],
];
