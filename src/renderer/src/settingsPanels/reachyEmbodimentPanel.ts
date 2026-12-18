import type { PanelNode } from "./domBuilder.ts";

/**
 * Modular DOM tree for Phase v6.3 Track 2 Settings surfaces:
 *   1. 4-Device Continuity Presence & Notification Lease Ledger (`desktop`/`phone`/`watch`/`room_voice_pe`)
 *   2. Embodiment (Reachy Mini 9-DoF): transport selector, torque/pose clamp limits, live gaze-follow,
 *      and fail-safe Physical E-Stop (usable even while vault is locked).
 *
 * Built strictly via `PanelNode` / `document.createElement` (zero unsafe DOM string sinks).
 */
export const REACHY_EMBODIMENT_NODES: readonly PanelNode[] = [
  [
    "div",
    {
      id: "continuity-4device-root",
      class: "mcp-group",
      "data-panel": "continuity-4device",
    },
    [
      ["h3", null, ["4-Device Continuity & Notification Lease Ledger"]],
      [
        "p",
        { class: "note" },
        [
          "Arbitrates alerts across Desktop, unlocked Phone, wrist-on Wear OS Watch, and Wyoming Room Voice PE satellites with a single exclusive delivery lease (zero duplicate alerts) and instant cross-device dismissal revocation. Watch and Room Voice PE strictly receive non-prose minimal cards/tones only.",
        ],
      ],
      [
        "div",
        { class: "backup-actions" },
        [
          [
            "button",
            { id: "continuity-refresh-btn", type: "button", class: "quiet" },
            ["Refresh Continuity"],
          ],
          [
            "span",
            { id: "continuity-active-endpoint-badge", class: "mcp-badge mcp-badge-ok" },
            ["Active: desktop"],
          ],
          [
            "span",
            {
              id: "continuity-status-line",
              class: "why",
              role: "status",
              "aria-live": "polite",
            },
            ["Epoch 0 · 0 active lease(s) · 0 WS client(s)."],
          ],
        ],
      ],
      [
        "div",
        { class: "mcp-card" },
        [
          ["strong", null, ["4-Endpoint Presence & Active Lease Table"]],
          [
            "div",
            { id: "continuity-endpoints-list", class: "mcp-list" },
            [["p", { class: "why" }, ["Loading 4-device endpoint presence..."]]],
          ],
        ],
      ],
      [
        "div",
        { class: "mcp-card" },
        [
          ["strong", null, ["Active Leases & Manual Cross-Device Dismissal Test"]],
          [
            "div",
            { id: "continuity-leases-list", class: "mcp-list" },
            [["p", { class: "why" }, ["No active notification leases."]]],
          ],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Notification ID"]],
              [
                "input",
                {
                  id: "continuity-dismiss-id",
                  type: "text",
                  placeholder: "e.g. alert_test_01",
                  autocomplete: "off",
                },
              ],
            ],
          ],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Dismissed From Endpoint"]],
              [
                "select",
                { id: "continuity-dismiss-endpoint", "aria-label": "Dismissing endpoint" },
                [
                  ["option", { value: "watch" }, ["Wear OS Watch (watch)"]],
                  ["option", { value: "xr_hud" }, ["Android XR Glasses HUD (xr_hud)"]],
                  ["option", { value: "phone" }, ["Android Phone (phone)"]],
                  ["option", { value: "desktop" }, ["Desktop (desktop)"]],
                  ["option", { value: "room_voice_pe" }, ["Room Voice PE (room_voice_pe)"]],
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
                { id: "continuity-test-alert-btn", type: "button", class: "quiet" },
                ["Dispatch Test Lease"],
              ],
              [
                "button",
                { id: "continuity-dismiss-btn", type: "button", class: "primary" },
                ["Test Cross-Device Dismiss"],
              ],
              ["span", { id: "continuity-dismiss-feedback", class: "why" }],
            ],
          ],
        ],
      ],
    ],
  ],
  [
    "div",
    {
      id: "reachy-embodiment-root",
      class: "mcp-group",
      "data-panel": "reachy-embodiment",
    },
    [
      ["h3", null, ["Embodiment (Reachy Mini 9-DoF Desk Companion)"]],
      [
        "p",
        { class: "note" },
        [
          "Local-only Apache-2.0 / MIT 9-DoF companion control (offline_sim, USB-C serial, or pinned-mTLS private LAN). Zero cold-boot USB or network probes. Hard kinematics and torque clamps (<= 0.65) plus fail-safe Physical E-Stop remain enforced at all times — E-Stop works even while the vault is locked.",
        ],
      ],
      [
        "div",
        { class: "backup-actions" },
        [
          [
            "button",
            {
              id: "reachy-estop-btn",
              type: "button",
              class: "danger",
              "data-safety-control": "physical-estop",
            },
            ["PHYSICAL E-STOP (HALT MOTORS)"],
          ],
          [
            "span",
            { id: "reachy-status-badge", class: "mcp-badge mcp-badge-off" },
            ["Dormant (0 cold-boot probes)"],
          ],
          [
            "span",
            {
              id: "reachy-status-line",
              class: "why",
              role: "status",
              "aria-live": "polite",
            },
            ["Not connected. Select a transport and click Connect."],
          ],
        ],
      ],
      [
        "div",
        { class: "mcp-card" },
        [
          ["strong", null, ["Transport & Connection"]],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Transport Mode"]],
              [
                "select",
                { id: "reachy-transport", "aria-label": "Reachy Mini transport" },
                [
                  ["option", { value: "offline_sim" }, ["Offline 9-DoF Simulator (CI-safe)"]],
                  ["option", { value: "usb_serial" }, ["USB-C Serial (/dev/ttyACM* / COM*)"]],
                  ["option", { value: "pinned_mtls_lan" }, ["Pinned mTLS Private LAN"]],
                ],
              ],
            ],
          ],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["USB Device Path / LAN Host"]],
              [
                "input",
                {
                  id: "reachy-endpoint-input",
                  type: "text",
                  placeholder: "/dev/ttyACM0 or 192.168.1.55 (unused for offline_sim)",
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
                { id: "reachy-connect-btn", type: "button", class: "primary" },
                ["Connect Reachy Mini"],
              ],
              [
                "button",
                { id: "reachy-disconnect-btn", type: "button", class: "quiet" },
                ["Disconnect"],
              ],
              [
                "button",
                { id: "reachy-reset-latch-btn", type: "button", class: "quiet" },
                ["Reset Safety Latch (Captain + Physical)"],
              ],
              ["span", { id: "reachy-action-feedback", class: "why" }],
            ],
          ],
        ],
      ],
      [
        "div",
        { class: "mcp-card" },
        [
          ["strong", null, ["Torque / Pose Clamp Limits & Live Gaze-Follow"]],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Max Torque Ratio (hard cap <= 0.65)"]],
              [
                "input",
                {
                  id: "reachy-max-torque",
                  type: "number",
                  min: "0.05",
                  max: "0.65",
                  step: "0.05",
                  value: "0.65",
                },
              ],
            ],
          ],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Max Joint Velocity (deg/s, cap <= 140)"]],
              [
                "input",
                {
                  id: "reachy-max-joint-vel",
                  type: "number",
                  min: "10",
                  max: "140",
                  step: "5",
                  value: "90",
                },
              ],
            ],
          ],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Safe Pose Target (Pitch / Yaw deg)"]],
              [
                "input",
                {
                  id: "reachy-pose-pitch",
                  type: "number",
                  min: "-25",
                  max: "35",
                  step: "1",
                  value: "0",
                  "aria-label": "Reachy head pitch degrees",
                },
              ],
              [
                "input",
                {
                  id: "reachy-pose-yaw",
                  type: "number",
                  min: "-45",
                  max: "45",
                  step: "1",
                  value: "0",
                  "aria-label": "Reachy head yaw degrees",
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
                { id: "reachy-apply-limits-btn", type: "button", class: "quiet" },
                ["Apply Clamp Limits"],
              ],
              [
                "button",
                { id: "reachy-apply-pose-btn", type: "button", class: "quiet" },
                ["Move to Bounded Pose"],
              ],
            ],
          ],
          [
            "label",
            { class: "row switch" },
            [
              ["input", { id: "reachy-gaze-follow-toggle", type: "checkbox" }],
              ["span", { class: "what" }, ["Enable live gaze-follow (off on E-Stop / Game Mode / Privacy)"]],
              [
                "span",
                { id: "reachy-gaze-follow-status", class: "why" },
                ["Off by default. Requires connected transport and unlocked vault."],
              ],
            ],
          ],
        ],
      ],
    ],
  ],
];
