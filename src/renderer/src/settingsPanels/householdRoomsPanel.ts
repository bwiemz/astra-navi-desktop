import type { PanelNode } from "./domBuilder.ts";

/**
 * Modular DOM tree for the Settings *Household & Rooms* panel (Phase v6.3 Track 1).
 * Built strictly via `PanelNode` / `document.createElement` and `textContent`.
 */
export const HOUSEHOLD_ROOMS_NODES: readonly PanelNode[] = [
  [
    "div",
    {
      id: "household-rooms-root",
      class: "mcp-group",
      "data-panel": "household-rooms",
    },
    [
      ["h3", null, ["Household & Rooms (Multi-User Presence & Privacy Vaults)"]],
      [
        "p",
        { class: "note" },
        [
          "Isolate household members across desktop microphones and Wyoming Voice PE room satellites with CPU-only CAM++ / 80-bin log-Mel Fbank embeddings and cryptographic HKDF-SHA256 partitions (guest, household_shared, member:<id>, and owner_vault). Voiceprints are strictly AAL0 routing hints only and NEVER unlock Owner Vault or destructive tools.",
        ],
      ],
      [
        "div",
        { class: "backup-actions" },
        [
          [
            "button",
            { id: "hh-refresh-btn", type: "button", class: "quiet" },
            ["Refresh Household"],
          ],
          [
            "span",
            { id: "hh-mode-badge", class: "mcp-badge mcp-badge-off" },
            ["Single-Owner Mode"],
          ],
          [
            "span",
            { id: "hh-campp-badge", class: "mcp-badge mcp-badge-on" },
            ["CAM++ CPU (0 MiB VRAM) · voice_hint_only (AAL0)"],
          ],
          [
            "span",
            { id: "hh-status-line", class: "why", role: "status", "aria-live": "polite" },
            ["Ready to manage household members, rooms, and cryptographic partitions."],
          ],
        ],
      ],
      [
        "div",
        { class: "mcp-card" },
        [
          ["strong", null, ["Household Isolation & Instant Guest Mode"]],
          [
            "label",
            { class: "row switch" },
            [
              ["input", { id: "hh-isolation-toggle", type: "checkbox" }],
              ["span", { class: "what" }, ["Enable Multi-User Household Isolation"]],
              [
                "span",
                { class: "why" },
                [
                  "Routes each household member to an isolated HKDF-encrypted member:<id> partition while keeping owner_vault cryptographically gated to paired devices and local console.",
                ],
              ],
            ],
          ],
          [
            "label",
            { class: "row switch" },
            [
              ["input", { id: "hh-guest-mode-toggle", type: "checkbox" }],
              ["span", { class: "what" }, ["Instant Guest Mode (Fail-Closed RAM-Only)"]],
              [
                "span",
                { id: "hh-guest-mode-status", class: "why" },
                [
                  "Off. When active, every room and voice turn falls back strictly to ephemeral guest context with 0 persistent memory writes and safe room utilities only.",
                ],
              ],
            ],
          ],
        ],
      ],
      [
        "div",
        { class: "mcp-card" },
        [
          ["strong", null, ["Household Members & Isolated HKDF Partitions"]],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Member ID (lowercase alphanumeric)"]],
              [
                "input",
                {
                  id: "hh-member-id",
                  type: "text",
                  placeholder: "e.g. alice",
                  autocomplete: "off",
                },
              ],
            ],
          ],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Display Name"]],
              [
                "input",
                {
                  id: "hh-member-name",
                  type: "text",
                  placeholder: "e.g. Alice",
                  autocomplete: "off",
                },
              ],
            ],
          ],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Role"]],
              [
                "select",
                { id: "hh-member-role", "aria-label": "Household member role" },
                [
                  ["option", { value: "member" }, ["Household Member (isolated member:<id> + shared)"]],
                  ["option", { value: "owner" }, ["Household Owner (crypto device proof required for vault)"]],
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
                { id: "hh-enroll-member-btn", type: "button", class: "primary" },
                ["Enroll Member"],
              ],
              ["span", { id: "hh-member-feedback", class: "why" }],
            ],
          ],
          [
            "div",
            { id: "hh-members-list", class: "mcp-list" },
            [["p", { class: "why" }, ["No household members enrolled yet."]]],
          ],
        ],
      ],
      [
        "div",
        { class: "mcp-card" },
        [
          ["strong", null, ["Live Speaker Confidence Test (CPU CAM++ / Fbank — AAL0 Hint Only)"]],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Test Room ID"]],
              [
                "input",
                {
                  id: "hh-test-room-id",
                  type: "text",
                  value: "living_room",
                  placeholder: "e.g. living_room",
                  autocomplete: "off",
                },
              ],
            ],
          ],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Calibration Probe Voice"]],
              [
                "select",
                { id: "hh-test-probe-target", "aria-label": "Calibration speaker probe target" },
                [["option", { value: "unknown" }, ["Unknown Visitor (Guest Fallback Test)"]]],
              ],
            ],
          ],
          [
            "div",
            { class: "backup-actions" },
            [
              [
                "button",
                { id: "hh-test-speaker-btn", type: "button", class: "quiet" },
                ["Run Live Confidence Test"],
              ],
              [
                "span",
                {
                  id: "hh-confidence-indicator",
                  class: "why",
                  role: "status",
                  "aria-live": "polite",
                },
                ["No speaker confidence test run yet (authTier: voice_hint_only)."],
              ],
            ],
          ],
        ],
      ],
      [
        "div",
        { class: "mcp-card" },
        [
          ["strong", null, ["Wyoming Voice PE Room Satellites & Room Privacy Rules"]],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Room ID"]],
              [
                "input",
                {
                  id: "hh-room-id",
                  type: "text",
                  placeholder: "e.g. living_room or kitchen",
                  autocomplete: "off",
                },
              ],
            ],
          ],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Room Label"]],
              [
                "input",
                {
                  id: "hh-room-label",
                  type: "text",
                  placeholder: "e.g. Living Room",
                  autocomplete: "off",
                },
              ],
            ],
          ],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Wyoming Satellite ID (optional)"]],
              [
                "input",
                {
                  id: "hh-room-satellite-id",
                  type: "text",
                  placeholder: "e.g. voice-pe-living",
                  autocomplete: "off",
                },
              ],
            ],
          ],
          [
            "label",
            { class: "row switch" },
            [
              ["input", { id: "hh-room-guest-only", type: "checkbox" }],
              ["span", { class: "what" }, ["Guest-Only Room (blocks all persistent member memory)"]],
            ],
          ],
          [
            "label",
            { class: "row switch" },
            [
              ["input", { id: "hh-room-allow-member-mem", type: "checkbox", checked: "checked" }],
              ["span", { class: "what" }, ["Allow Enrolled Member Partitions in Room"]],
            ],
          ],
          [
            "div",
            { class: "backup-actions" },
            [
              [
                "button",
                { id: "hh-save-room-btn", type: "button", class: "primary" },
                ["Save Room Rule"],
              ],
              ["span", { id: "hh-room-feedback", class: "why" }],
            ],
          ],
          [
            "div",
            { id: "hh-rooms-list", class: "mcp-list" },
            [["p", { class: "why" }, ["No Wyoming room rules configured yet."]]],
          ],
        ],
      ],
      [
        "div",
        { class: "mcp-card" },
        [
          ["strong", null, ["Partition Metadata Inspection & 1-Click Wipe Receipts"]],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Partition to Inspect"]],
              [
                "input",
                {
                  id: "hh-inspect-partition-input",
                  type: "text",
                  value: "household_shared",
                  placeholder: "member:alice, household_shared, or owner_vault",
                  autocomplete: "off",
                },
              ],
              [
                "button",
                { id: "hh-inspect-partition-btn", type: "button", class: "quiet" },
                ["Inspect Partition"],
              ],
            ],
          ],
          [
            "p",
            { id: "hh-inspect-output", class: "why", role: "status", "aria-live": "polite" },
            ["Inspects partition epoch and entry count only — zero raw secret bytes exposed."],
          ],
          [
            "div",
            { id: "hh-wipe-receipts-list", class: "mcp-list" },
            [["p", { class: "why" }, ["No member partition wipes recorded yet."]]],
          ],
        ],
      ],
      [
        "div",
        { class: "mcp-card" },
        [
          [
            "strong",
            null,
            ["Opt-In Overlapping Multi-Speaker Diarization (pyannote, CC-BY-4.0)"],
          ],
          [
            "label",
            { class: "row switch" },
            [
              ["input", { id: "hh-diarization-consent", type: "checkbox" }],
              [
                "span",
                { class: "what" },
                [
                  "Accept CC-BY-4.0 attribution terms for pyannote/speaker-diarization-community-1 (pyannote.audio MIT)",
                ],
              ],
              [
                "span",
                { class: "why" },
                [
                  "Required before enabling overlapping speaker detection. CC-BY-NC-* and CC-BY-SA-* weights remain permanently blocked.",
                ],
              ],
            ],
          ],
          [
            "label",
            { class: "row switch" },
            [
              ["input", { id: "hh-diarization-enabled", type: "checkbox" }],
              [
                "span",
                { class: "what" },
                ["Enable Opt-In Overlapping Speaker Diarization (Off by Default)"],
              ],
              [
                "span",
                { id: "hh-diarization-status", class: "why", role: "status", "aria-live": "polite" },
                ["Disabled by default. Requires explicit CC-BY-4.0 license consent first."],
              ],
            ],
          ],
        ],
      ],
    ],
  ],
];
