import type { PanelNode } from "./domBuilder.ts";

/**
 * Pure DOM node tree for Settings -> *Sovereign Recovery & PQC Transport*
 * (`#slot-sovereign-recovery`, Phase v8.0 Track 1).
 *
 * Strictly zero raw HTML string sinks (`document.createElement` / `textContent` only).
 */
export const SOVEREIGN_RECOVERY_NODES: readonly PanelNode[] = [
  [
    "div",
    { id: "sovereign-recovery-root", class: "mcp-group" },
    [
      [
        "div",
        { class: "mcp-head" },
        [
          ["h3", null, ["Sovereign Recovery & Post-Quantum Transport (v8.0)"]],
          [
            "span",
            { id: "sovereign-pqc-badge", class: "mcp-badge mcp-badge-ok" },
            ["X25519MLKEM768 · TLS 1.3"],
          ],
        ],
      ],
      [
        "p",
        { class: "note" },
        [
          "Protects local/LAN links against harvest-now-decrypt-later interception with native ",
          ["code", null, ["X25519MLKEM768"]],
          " TLS 1.3 (fail-closed on classical downgrade), seals ",
          ["code", null, [".anlife"]],
          " v2 companion backups with hybrid ",
          ["code", null, ["X25519 + ML-KEM-768"]],
          ", and generates zero-cloud-escrow two-level ",
          ["code", null, ["SLIP-0039"]],
          " Shamir recovery shards.",
        ],
      ],
      [
        "p",
        {
          id: "sovereign-status-summary",
          class: "why",
          role: "status",
          "aria-live": "polite",
        },
        ["Loading Post-Quantum TLS & Sovereign Recovery status…"],
      ],
      [
        "div",
        { id: "sovereign-station-tls-card", class: "mcp-card" },
        [
          ["strong", null, ["Station Companion TLS 1.3 Compatibility Mode"]],
          [
            "p",
            {
              id: "sovereign-station-tls-status",
              class: "why",
              role: "status",
              "aria-live": "polite",
            },
            ["TLS 1.3 Hybrid PQC Preferred (X25519MLKEM768 + phone-compatible X25519/P-256 fallback)."],
          ],
          [
            "label",
            { class: "row", for: "sovereign-station-strict-pqc" },
            [
              [
                "span",
                { class: "what" },
                [
                  "Strict PQC-only on Station (X25519MLKEM768 exclusively — warning: older phones/watches/browsers without ML-KEM will not connect)",
                ],
              ],
              ["input", { id: "sovereign-station-strict-pqc", type: "checkbox" }],
            ],
          ],
        ],
      ],
      ["div", { id: "sovereign-transports-list", class: "mcp-grid" }],
      [
        "div",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Fragmented ClientHello Diagnostic"]],
          [
            "button",
            { id: "sovereign-pqc-diag-btn", type: "button" },
            ["Run Live X25519MLKEM768 Diagnostic"],
          ],
          [
            "button",
            { id: "sovereign-refresh-btn", type: "button", class: "quiet" },
            ["Refresh Status"],
          ],
        ],
      ],
      [
        "p",
        {
          id: "sovereign-pqc-diag-output",
          class: "why",
          role: "status",
          "aria-live": "polite",
        },
        ["Click Run Live X25519MLKEM768 Diagnostic to verify 1,300–1,500 B fragmented ClientHello traversal and classical downgrade refusal."],
      ],
      [
        "div",
        { id: "sovereign-anlife-hybrid-panel", class: "mcp-card" },
        [
          ["strong", null, ["Hybrid .anlife v2 Backup (X25519 + FIPS 203 ML-KEM-768)"]],
          [
            "p",
            { class: "why" },
            [
              "Wraps the archive DEK with both classical X25519 ECDH and NIST FIPS 203 ML-KEM-768 (1,088 B ciphertext) combined via HKDF-SHA256 + AES-256-GCM AEAD.",
            ],
          ],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Archive passphrase"]],
              [
                "input",
                {
                  id: "sovereign-anlife-passphrase",
                  type: "password",
                  autocomplete: "off",
                  placeholder: "At least 8 characters",
                },
              ],
            ],
          ],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Archive path (optional)"]],
              [
                "input",
                {
                  id: "sovereign-anlife-path",
                  type: "text",
                  autocomplete: "off",
                  placeholder: "Leave blank to open file picker",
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
                { id: "sovereign-anlife-export-btn", type: "button" },
                ["Export Hybrid .anlife v2"],
              ],
              [
                "button",
                { id: "sovereign-anlife-verify-btn", type: "button", class: "quiet" },
                ["Verify .anlife v2"],
              ],
            ],
          ],
          [
            "p",
            {
              id: "sovereign-anlife-status",
              class: "why",
              role: "status",
              "aria-live": "polite",
            },
          ],
        ],
      ],
      [
        "div",
        { id: "sovereign-slip39-panel", class: "mcp-card" },
        [
          ["strong", null, ["Two-Level SLIP-0039 Vault Recovery Shards (Zero Cloud Escrow)"]],
          [
            "p",
            { class: "why" },
            [
              "Splits your real encrypted vault recovery key across independent custody groups (1,024-word SLIP-0039 wordlist + RS1024 checksum). Any t − 1 shards reveal 0 bits.",
            ],
          ],
          [
            "p",
            {
              id: "sovereign-slip39-backup-status",
              class: "why",
              role: "status",
              "aria-live": "polite",
            },
            ["Checking active vault SLIP-0039 recovery backup status…"],
          ],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Recovery topology preset"]],
              [
                "select",
                { id: "sovereign-slip39-preset" },
                [
                  [
                    "option",
                    { value: "2of2-family-friends", selected: "selected" },
                    ["2-of-2 Groups: Personal (1-of-1) + Trusted Circle (2-of-3)"],
                  ],
                  [
                    "option",
                    { value: "2of3-multi-custody" },
                    ["2-of-3 Groups: Home Safe (1-of-1) + Family (2-of-3) + Friends (2-of-3)"],
                  ],
                  [
                    "option",
                    { value: "1of1-single-group-2of3" },
                    ["1-of-1 Group: Standard 2-of-3 Shamir Backup"],
                  ],
                ],
              ],
            ],
          ],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["SLIP-0039 passphrase (optional)"]],
              [
                "input",
                {
                  id: "sovereign-slip39-passphrase",
                  type: "password",
                  autocomplete: "off",
                  placeholder: "Optional printable ASCII passphrase",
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
                { id: "sovereign-slip39-generate-btn", type: "button" },
                ["Generate SLIP-0039 Shards"],
              ],
              [
                "button",
                { id: "sovereign-slip39-load-quorum-btn", type: "button", class: "quiet" },
                ["Copy Threshold Quorum Into Test-Restore"],
              ],
            ],
          ],
          [
            "p",
            {
              id: "sovereign-slip39-gen-status",
              class: "why",
              role: "status",
              "aria-live": "polite",
            },
          ],
          ["div", { id: "sovereign-slip39-shards-list", class: "mcp-grid" }],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Verify / Test-Restore Shards (1 mnemonic per line)"]],
              [
                "textarea",
                {
                  id: "sovereign-slip39-restore-input",
                  rows: "4",
                  placeholder: "Paste one 33-word SLIP-0039 share per line to verify RS1024 checksums and test-restore…",
                },
              ],
            ],
          ],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["New vault passphrase for recovery (optional, required if no OS keyring)"]],
              [
                "input",
                {
                  id: "sovereign-slip39-new-passphrase",
                  type: "password",
                  autocomplete: "off",
                  placeholder: "Optional new passphrase to bind after SLIP-0039 vault unlock",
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
                { id: "sovereign-slip39-verify-btn", type: "button", class: "quiet" },
                ["Verify RS1024 Checksums"],
              ],
              [
                "button",
                { id: "sovereign-slip39-restore-btn", type: "button" },
                ["Test-Restore Against Vault"],
              ],
              [
                "button",
                { id: "sovereign-slip39-redeem-btn", type: "button" },
                ["Redeem SLIP-0039 Shards to Unlock / Recover Vault"],
              ],
            ],
          ],
          [
            "p",
            {
              id: "sovereign-slip39-restore-status",
              class: "why",
              role: "status",
              "aria-live": "polite",
            },
          ],
        ],
      ],
    ],
  ],
];
