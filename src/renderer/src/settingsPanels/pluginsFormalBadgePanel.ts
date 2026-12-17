import type { PanelNode } from "./domBuilder.ts";

/**
 * Modular DOM tree for the Settings *Plugins -> Formal Verification Badges* panel.
 * Displays live SHA-256 verified Quint + Verus + Z3 + Ed25519 proof attestations per Wasm plugin.
 */
export const PLUGINS_FORMAL_BADGES_NODES: readonly PanelNode[] = [
  [
    "div",
    {
      id: "plugins-formal-badges-root",
      class: "mcp-group",
      "data-panel": "plugins-formal-badges",
    },
    [
      ["h3", null, ["Offline Formal Verification Badges (Quint + Verus + Z3 + Ed25519)"]],
      [
        "p",
        { class: "note" },
        [
          "Each bundled WASI 0.3 plugin's pure-Rust policy core is statically checked in CI by pinned Verus alongside Quint state-machine model checks (10,000 traces, 0 violations) and Z3 policy proofs. Scope is honestly limited to the pure-Rust functional core (WASI 0.3 async host glue is outside Verus scope).",
        ],
      ],
      [
        "div",
        { class: "backup-actions" },
        [
          [
            "button",
            { id: "plugins-formal-refresh-btn", type: "button", class: "quiet" },
            ["Verify Attestations Now"],
          ],
          [
            "span",
            { id: "plugins-formal-summary-badge", class: "mcp-badge mcp-badge-off" },
            ["Checking formal attestations..."],
          ],
          [
            "span",
            {
              id: "plugins-formal-status-line",
              class: "why",
              role: "status",
              "aria-live": "polite",
            },
            ["Ready"],
          ],
        ],
      ],
      [
        "div",
        { id: "plugins-formal-list", class: "mcp-list" },
        [["p", { class: "why" }, ["Loading plugin formal verification badges..."]]],
      ],
    ],
  ],
];
