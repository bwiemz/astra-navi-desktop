import type { PanelNode } from "./domBuilder.ts";

/**
 * Modular DOM tree for the Phase v7.1 Settings *Memory, Skills & Visual History* panel
 * (`src/renderer/src/settingsPanels/memoryV7Panel.ts`).
 *
 * Constructed strictly through `PanelNode` / `document.createElement` and `textContent`.
 * Includes `#memory-v7-provenance-section` where Track 1 mounts 6-Class Provenance Badges
 * and the STALE Owner Conflict Review Diff.
 */
export const MEMORY_V7_NODES: readonly PanelNode[] = [
  [
    "div",
    {
      id: "memory-v7-root",
      class: "mcp-group",
      "data-panel": "memory-v7-skills-visual",
    },
    [
      ["h3", null, ["Memory, Skills & Visual History (v7.1)"]],
      [
        "p",
        { class: "note" },
        [
          "Manage zero-forgetting Memp procedural skills (WASI-0.3 IR with explicit owner ratification and automatic drift recalibration) and opt-in local-only Visual Episodic Memory (default off, zero raw screenshots by default, dual on-device PII scrubbing, and 7-surface cryptographic erasure).",
        ],
      ],
      [
        "div",
        { class: "backup-actions" },
        [
          [
            "button",
            { id: "memory-v7-refresh-btn", type: "button", class: "quiet" },
            ["Refresh Memory v7"],
          ],
          [
            "span",
            { id: "memory-v7-skills-summary", class: "mcp-badge mcp-badge-off" },
            ["0 skills"],
          ],
        ],
      ],
      [
        "p",
        {
          id: "memory-v7-status",
          class: "why",
          role: "status",
          "aria-live": "polite",
        },
        ["Loading procedural skills & visual episodic status…"],
      ],
      // Procedural Skills (Memp / WASI-0.3)
      [
        "div",
        { id: "memory-v7-skills-section", class: "mcp-card" },
        [
          ["h4", null, ["Compiled Procedural Skills (Memp / WASI-0.3)"]],
          [
            "p",
            { class: "why" },
            [
              "Induced strictly from zero-taint trajectories during idle compute. Every proposed skill requires explicit owner ratification before entering planning recall; 2 post-condition failures on a digest automatically mark it needs_recalibration.",
            ],
          ],
          ["div", { id: "memory-v7-skills-list", class: "mcp-list" }],
        ],
      ],
      // Opt-In Privacy-Safe Visual Episodic Memory (Default OFF)
      [
        "div",
        { id: "memory-v7-visual-section", class: "mcp-card" },
        [
          ["h4", null, ["Opt-In Visual Episodic Memory (Local-Only, Default Off)"]],
          [
            "p",
            { class: "why" },
            [
              "Banking, private/incognito, password-manager, excluded, and active-game windows are blocked before capture. Unchanged screens (64-bit dHash hamming <= 6) are dropped in RAM, and all captured text is dual-scrubbed for PII before encrypted storage under visual_episodic.",
            ],
          ],
          [
            "label",
            { class: "row switch", for: "memory-v7-visual-enabled" },
            [
              ["input", { id: "memory-v7-visual-enabled", type: "checkbox" }],
              ["span", { class: "what" }, ["Enable Visual Episodic Memory (redacted text + vector only)"]],
              [
                "span",
                { class: "why" },
                [
                  "Default OFF. Stores zero raw screenshots and tags every record visualTaint + localOnly so it never enters dreaming, skill compilation, or LAN sync.",
                ],
              ],
            ],
          ],
          [
            "label",
            { class: "row switch", for: "memory-v7-visual-thumbs-enabled" },
            [
              ["input", { id: "memory-v7-visual-thumbs-enabled", type: "checkbox" }],
              [
                "span",
                { class: "what" },
                ["Encrypted Thumbnail Ring-Buffer (AES-256-GCM, <= 256 MiB FIFO)"],
              ],
              [
                "span",
                { class: "why" },
                [
                  "Explicit second opt-in (default OFF). Stores bounded downscaled thumbnails sealed under the visual_episodic HKDF key with automatic FIFO cap and 7-30 day TTL.",
                ],
              ],
            ],
          ],
          [
            "label",
            { class: "row", for: "memory-v7-visual-retention-days" },
            [
              ["span", { class: "what" }, ["Visual memory retention (days)"]],
              [
                "select",
                { id: "memory-v7-visual-retention-days" },
                [
                  ["option", { value: "7" }, ["7 days"]],
                  ["option", { value: "14" }, ["14 days"]],
                  ["option", { value: "21" }, ["21 days"]],
                  ["option", { value: "30" }, ["30 days"]],
                ],
              ],
              ["span", { class: "why" }, ["Expired episodes and thumbnails are pruned automatically."]],
            ],
          ],
          [
            "p",
            {
              id: "memory-v7-visual-status",
              class: "why",
              role: "status",
              "aria-live": "polite",
            },
            ["Visual Episodic Memory is off (0 episodes, 0 B thumbnails)."],
          ],
          [
            "div",
            { class: "backup-actions" },
            [
              [
                "button",
                { id: "memory-v7-forget-15m-btn", type: "button", class: "quiet" },
                ["Forget last 15m"],
              ],
              [
                "input",
                {
                  id: "memory-v7-forget-app-input",
                  type: "text",
                  placeholder: "App name (e.g. firefox)",
                  "aria-label": "App name to forget from visual history",
                },
              ],
              [
                "button",
                { id: "memory-v7-forget-app-btn", type: "button", class: "quiet" },
                ["Forget App"],
              ],
              [
                "button",
                { id: "memory-v7-shred-visual-btn", type: "button", class: "danger" },
                ["Shred Visual Memory"],
              ],
            ],
          ],
          [
            "div",
            {
              id: "memory-v7-erasure-receipt",
              class: "why",
              role: "status",
              "aria-live": "polite",
            },
            ["No visual erasure receipt recorded in this session."],
          ],
        ],
      ],
      // Track 1: 6-Class Provenance Inspector & STALE Owner Conflict Review Diff
      [
        "div",
        {
          id: "memory-v7-provenance-section",
          class: "mcp-card",
          "data-mount-owner": "v7-1-t1-prov-hipporag",
        },
        [
          ["h4", null, ["6-Class Provenance Inspector & Owner Conflict Review"]],
          [
            "p",
            { class: "why" },
            [
              "Out-of-band provenance badges cap untrusted external and quoted records at 0.0 write authority over [OWNER:told] slots. Implicit contradictions flagged during idle dreaming never silently overwrite owner notes.",
            ],
          ],
          [
            "p",
            {
              id: "memory-v7-provenance-summary",
              class: "why",
              role: "status",
              "aria-live": "polite",
            },
            ["Loading provenance distribution…"],
          ],
          [
            "div",
            { class: "backup-actions" },
            [
              [
                "span",
                {
                  id: "memory-v7-stale-conflicts-summary",
                  class: "mcp-badge mcp-badge-off",
                },
                ["0 STALE conflicts"],
              ],
            ],
          ],
          ["div", { id: "memory-v7-stale-conflicts-list", class: "mcp-list" }],
          ["h5", null, ["Active Notes by Provenance Class"]],
          ["div", { id: "memory-v7-provenance-badges-list", class: "mcp-list" }],
        ],
      ],
    ],
  ],
];
