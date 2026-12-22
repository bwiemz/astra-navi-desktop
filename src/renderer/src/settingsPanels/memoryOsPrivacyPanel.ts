import type { PanelNode } from "./domBuilder.ts";

/**
 * Modular DOM tree for the Settings *Memory & Privacy* panel (Phase v6.0 Track 2).
 * Built strictly via `PanelNode` / `document.createElement` (zero `innerHTML`).
 *
 * Mounts three live controls directly inside `#sec-memory`:
 * 1. `#memory-os-privacy-root` — 6-Tier Memory OS Inspector, Facts & Bitemporal Timeline Viewer
 * 2. `#erasure-cascade-panel` — 7-Surface Cryptographic Erasure & Verified Receipt Log (`0/7` residual)
 * 3. `#anlife-bundle-panel` — Signed/Encrypted `.anlife` (`astra.companion.v2`) Export & Import
 */
export const MEMORY_OS_PRIVACY_NODES: readonly PanelNode[] = [
  [
    "div",
    {
      id: "memory-os-privacy-root",
      class: "mcp-group",
      "data-panel": "memory-os-privacy",
    },
    [
      ["h3", null, ["Memory OS (6-Tier Inspector) & Privacy Controls"]],
      [
        "p",
        { class: "note" },
        [
          "Inspect all 6 encrypted Memory OS tiers (Core/Working, Episodic Bitemporal, Semantic Notes, Procedural Skills, Resource Artifacts, and HKDF Compartments), run 7-surface cryptographic erasure with verifiable receipts, and export or import portable encrypted .anlife companion archives.",
        ],
      ],
      [
        "div",
        { class: "backup-actions" },
        [
          [
            "button",
            { id: "memos-refresh-btn", type: "button", class: "quiet" },
            ["Refresh 6-Tier Snapshot"],
          ],
          [
            "span",
            { id: "memos-status-text", class: "why", role: "status", "aria-live": "polite" },
            ["Ready"],
          ],
        ],
      ],
      [
        "div",
        { id: "memos-tier-counts", class: "mcp-list" },
        [
          ["p", { class: "why" }, ["Click Refresh to load 6-tier Memory OS counts."]],
        ],
      ],
      [
        "div",
        { class: "mcp-card" },
        [
          ["strong", null, ["Add Fact to Memory OS"]],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Tier"]],
              [
                "select",
                { id: "memos-add-tier", "aria-label": "Memory OS tier" },
                [
                  ["option", { value: "core" }, ["Tier 1 — Core Working Fact"]],
                  ["option", { value: "episodic" }, ["Tier 2 — Episodic Bitemporal Fact"]],
                ],
              ],
            ],
          ],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Key / Entity"]],
              [
                "input",
                {
                  id: "memos-add-key",
                  type: "text",
                  placeholder: "e.g. captain.favorite_editor or project.alpha",
                  autocomplete: "off",
                },
              ],
            ],
          ],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Value"]],
              [
                "input",
                {
                  id: "memos-add-value",
                  type: "text",
                  placeholder: "Fact value to store in encrypted Memory OS",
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
                { id: "memos-add-submit", type: "button", class: "primary" },
                ["Save to Memory OS"],
              ],
              ["span", { id: "memos-add-feedback", class: "why" }],
            ],
          ],
        ],
      ],
      [
        "div",
        { class: "mcp-card" },
        [
          ["strong", null, ["Core Facts & Bitemporal Timeline"]],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Timeline query"]],
              [
                "input",
                {
                  id: "memos-timeline-query",
                  type: "text",
                  placeholder: "Filter episodic timeline by entity or keyword",
                  autocomplete: "off",
                },
              ],
              [
                "button",
                { id: "memos-timeline-search", type: "button", class: "quiet" },
                ["Filter Timeline"],
              ],
            ],
          ],
          ["div", { id: "memos-facts-list", class: "mcp-list" }],
          ["div", { id: "memos-timeline-list", class: "mcp-list" }],
        ],
      ],
    ],
  ],
  [
    "div",
    {
      id: "erasure-cascade-panel",
      class: "mcp-group",
      "data-panel": "erasure-cascade",
    },
    [
      ["h3", null, ["7-Surface Cryptographic Erasure & Receipt Log"]],
      [
        "p",
        { class: "note" },
        [
          "Permanently shred a target memory ID, keyword token, or compartment across all 7 surfaces (SQLite + vectors, HKDF compartment keys, provenance hypergraph, VCR cassettes, telemetry logs, LAN peer tombstones, and CoW snapshot audit) and verify the SHA-256 hash-chained receipt.",
        ],
      ],
      [
        "div",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Target Query / Match Token"]],
          [
            "input",
            {
              id: "erasure-target-query",
              type: "text",
              placeholder: "Token, phrase, or canary to purge across all 7 surfaces",
              autocomplete: "off",
            },
          ],
        ],
      ],
      [
        "div",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Target ID (optional)"]],
          [
            "input",
            {
              id: "erasure-target-id",
              type: "text",
              placeholder: "e.g. core-... or ep-...",
              autocomplete: "off",
            },
          ],
        ],
      ],
      [
        "div",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Compartment ID (optional)"]],
          [
            "input",
            {
              id: "erasure-compartment-id",
              type: "text",
              placeholder: "Optional HKDF compartment to shred",
              autocomplete: "off",
            },
          ],
        ],
      ],
      [
        "div",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Erasure Reason"]],
          [
            "input",
            {
              id: "erasure-reason",
              type: "text",
              value: "Owner requested 7-surface erasure from Settings",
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
            { id: "erasure-run-btn", type: "button", class: "danger" },
            ["Run Verified 7-Surface Erasure"],
          ],
          [
            "button",
            { id: "erasure-refresh-receipts-btn", type: "button", class: "quiet" },
            ["Refresh Receipt Log"],
          ],
        ],
      ],
      [
        "div",
        { id: "erasure-preview-box", class: "mcp-card", hidden: "" },
        [
          ["p", { id: "erasure-preview-summary", class: "why" }],
          ["ul", { id: "erasure-preview-excerpts", class: "why" }],
          [
            "div",
            { class: "backup-actions" },
            [
              [
                "button",
                { id: "erasure-confirm-btn", type: "button", class: "danger" },
                ["Confirm Erase"],
              ],
              [
                "button",
                { id: "erasure-cancel-btn", type: "button", class: "quiet" },
                ["Cancel"],
              ],
            ],
          ],
        ],
      ],
      [
        "p",
        { id: "erasure-status-line", class: "why", role: "status", "aria-live": "polite" },
        ["No erasure executed in this session."],
      ],
      ["div", { id: "erasure-receipt-list", class: "mcp-list" }],
    ],
  ],
  [
    "div",
    {
      id: "anlife-bundle-panel",
      class: "mcp-group",
      "data-panel": "anlife-bundle",
    },
    [
      ["h3", null, ["Portable Encrypted .anlife Archive (astra.companion.v2)"]],
      [
        "p",
        { class: "note" },
        [
          "Export or import your full 6-tier Memory OS, persona state, and anti-resurrection erasure digests as an AES-256-GCM + scrypt encrypted .anlife archive. Machine-bound secrets and crash logs are strictly excluded.",
        ],
      ],
      [
        "div",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Archive Passphrase (8+ chars)"]],
          [
            "input",
            {
              id: "anlife-passphrase",
              type: "password",
              placeholder: "Enter encryption / decryption passphrase",
              autocomplete: "new-password",
            },
          ],
        ],
      ],
      [
        "div",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Archive Path (optional; blank opens file picker)"]],
          [
            "input",
            {
              id: "anlife-file-path",
              type: "text",
              placeholder: "Leave blank to choose via system dialog",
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
            { id: "anlife-export-btn", type: "button", class: "primary" },
            ["Export Encrypted .anlife"],
          ],
          [
            "button",
            { id: "anlife-import-btn", type: "button", class: "quiet" },
            ["Import Encrypted .anlife"],
          ],
        ],
      ],
      [
        "p",
        { id: "anlife-status-line", class: "why", role: "status", "aria-live": "polite" },
        ["Ready for portable .anlife export or import."],
      ],
    ],
  ],
  [
    "div",
    { id: "exclusion-rules-panel", class: "card", "data-panel": "exclusion-rules" },
      [
        ["h3", null, ["Privacy Exclusion Rules"]],
        [
          "p",
          { class: "note" },
          [
            "Block Astra from reading specific folders/files, inspecting specific websites, or interacting with specific apps. Saved sealed in exclusions.enc.",
          ],
        ],
        [
          "div",
          { class: "row" },
          [
            ["span", { class: "what" }, ["App Name"]],
            [
              "input",
              {
                id: "exclusion-app-input",
                type: "text",
                "aria-label": "Excluded app name",
                placeholder: "e.g. KeePassXC or Signal",
                autocomplete: "off",
              },
            ],
          ],
        ],
        [
          "div",
          { class: "row" },
          [
            ["span", { class: "what" }, ["URL / Domain"]],
            [
              "input",
              {
                id: "exclusion-url-input",
                type: "text",
                "aria-label": "Excluded URL or domain",
                placeholder: "e.g. bank.example.com",
                autocomplete: "off",
              },
            ],
          ],
        ],
        [
          "div",
          { class: "row" },
          [
            ["span", { class: "what" }, ["Folder or File Pattern"]],
            [
              "input",
              {
                id: "exclusion-path-input",
                type: "text",
                "aria-label": "Excluded folder or file pattern",
                placeholder: "e.g. ~/Documents/Taxes/**",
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
              { id: "exclusion-add-btn", type: "button", class: "primary" },
              ["Add Exclusion Rule"],
            ],
          ],
        ],
        [
          "p",
          { id: "exclusion-status-line", class: "why", role: "status", "aria-live": "polite" },
          ["No custom exclusion rule changes pending."],
        ],
        ["ul", { id: "exclusion-rules-list", class: "mcp-list" }, []],
      ],
  ],
];
