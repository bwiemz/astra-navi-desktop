import type { PanelNode } from "./domBuilder.ts";

/**
 * Modular DOM tree for the Settings *Smart Home (Matter 1.4 + Experimental 1.5.1 Cameras)* panel.
 * Built strictly via `PanelNode` / `document.createElement` (zero unsafe DOM string sinks).
 */
export const SMART_HOME_MATTER_NODES: readonly PanelNode[] = [
  [
    "div",
    {
      id: "smart-home-matter-root",
      class: "mcp-group",
      "data-panel": "smart-home-matter",
    },
    [
      ["h3", null, ["Smart Home (Matter 1.4 Controller)"]],
      [
        "p",
        { class: "note" },
        [
          "Commission and control local Matter 1.4 smart-home devices (lights, plugs, thermostats, and sensors) over pure-Node PASE/CASE with zero cloud relay. Fabric state stays sealed in your encrypted data folder, and lazy startup keeps cold boot at zero sockets and zero disk writes.",
        ],
      ],
      [
        "div",
        { class: "backup-actions" },
        [
          [
            "button",
            { id: "matter-refresh-btn", type: "button", class: "quiet" },
            ["Refresh Matter Fabric"],
          ],
          [
            "span",
            { id: "matter-runtime-badge", class: "mcp-badge mcp-badge-off" },
            ["Matter 1.4 Idle (Lazy)"],
          ],
          [
            "span",
            { id: "matter-status-line", class: "why", role: "status", "aria-live": "polite" },
            ["Ready to commission local Matter 1.4 devices."],
          ],
        ],
      ],
      [
        "div",
        { class: "mcp-card" },
        [
          ["strong", null, ["Commission Matter 1.4 Device (PASE / CASE)"]],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Pairing Code (11/21-digit or MT: QR)"]],
              [
                "input",
                {
                  id: "matter-pairing-code",
                  type: "text",
                  placeholder: "e.g. 34970112332 or MT:Y.K9042C00KA0648G00",
                  autocomplete: "off",
                },
              ],
            ],
          ],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Device Name"]],
              [
                "input",
                {
                  id: "matter-device-name",
                  type: "text",
                  placeholder: "e.g. Desk Lamp or Studio Thermostat",
                  autocomplete: "off",
                },
              ],
            ],
          ],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["LAN Host (Loopback / Private LAN only)"]],
              [
                "input",
                {
                  id: "matter-device-host",
                  type: "text",
                  placeholder: "127.0.0.1 or 192.168.1.42",
                  autocomplete: "off",
                },
              ],
            ],
          ],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["UDP Port"]],
              [
                "input",
                {
                  id: "matter-device-port",
                  type: "number",
                  min: "1",
                  max: "65535",
                  value: "5540",
                },
              ],
            ],
          ],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Capability Scope"]],
              [
                "select",
                { id: "matter-device-scope", "aria-label": "Matter device capability scope" },
                [
                  ["option", { value: "read,actuate" }, ["Read + Owner-Confirmed Actuate"]],
                  ["option", { value: "read" }, ["Read-Only Sensors"]],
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
                { id: "matter-commission-btn", type: "button", class: "primary" },
                ["Commission Device"],
              ],
              ["span", { id: "matter-commission-feedback", class: "why" }],
            ],
          ],
        ],
      ],
      [
        "div",
        { class: "mcp-card" },
        [
          ["strong", null, ["Paired Matter Devices"]],
          [
            "div",
            { id: "matter-devices-list", class: "mcp-list" },
            [["p", { class: "why" }, ["No Matter 1.4 devices commissioned yet."]]],
          ],
        ],
      ],
      [
        "div",
        { class: "mcp-card" },
        [
          ["strong", null, ["Experimental Matter 1.5.1 Cameras (Off by Default)"]],
          [
            "label",
            { class: "row switch" },
            [
              ["input", { id: "matter-experimental-cameras", type: "checkbox" }],
              [
                "span",
                { class: "what" },
                ["Enable experimental Matter 1.5.1 camera WebRTC signaling (RAM-only)"],
              ],
              [
                "span",
                { id: "matter-cameras-status", class: "why" },
                [
                  "Off by default. Frames stay strictly RAM-only (zero disk writes). Physical Matter 1.5.1 camera hardware is not yet proven in lab.",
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
          ["strong", null, ["Matter Action Audit Log"]],
          [
            "div",
            { id: "matter-audit-log-list", class: "mcp-list" },
            [["p", { class: "why" }, ["No Matter actions recorded yet."]]],
          ],
        ],
      ],
    ],
  ],
];
