import type { PanelNode } from "./domBuilder.ts";

export const TACTICAL_NODES: readonly PanelNode[] = [
  [
    "div",
    { id: "tacticalOfficer-panel" },
    [
      ["h3", null, ["Tactical Officer (Game Telemetry — Off by default)"]],
      [
        "p",
        { class: "note" },
        [
          "Anti-cheat safe, strictly read-only telemetry for Elite Dangerous (journal & ",
          ["code", null, ["Status.json"]],
          "), Valve GSI for CS2 & Dota 2 (",
          ["code", null, ["127.0.0.1"]],
          " HTTP with constant-time token), Sim-racing UDP (",
          ["code", null, ["127.0.0.1"]],
          " Forza, F1 & SimHub/AC JSON), plus War Thunder, RimWorld, Minecraft & Factorio. All callouts route through Initiative and wait for genuine lulls between fights — never mid-combat, never during Hands-Off or Do Not Disturb, with zero memory reads or DLL injection.",
        ],
      ],
      [
        "label",
        { class: "row switch" },
        [
          ["input", { id: "tacticalOfficer-enabled", type: "checkbox" }],
          ["span", { class: "what" }, ["Enable Tactical Officer callouts (between fights only)"]],
          [
            "span",
            { id: "tacticalOfficer-status", class: "why", role: "status", "aria-live": "polite" },
            [
              "Off (anti-cheat safe read-only telemetry; zero sockets or file watchers active).",
            ],
          ],
        ],
      ],
      [
        "p",
        {
          id: "tacticalOfficer-combat",
          class: "why",
          role: "status",
          "aria-live": "polite",
          hidden: "",
        },
      ],
      [
        "ul",
        {
          id: "tacticalOfficer-callouts",
          class: "machines",
          "aria-label": "Recent tactical callouts",
          hidden: "",
        },
      ],
      [
        "label",
        { class: "row switch" },
        [
          ["input", { id: "tactical-ed-enabled", type: "checkbox" }],
          ["span", { class: "what" }, ["Elite Dangerous ship AI (Journal.*.log & Status.json)"]],
          ["span", { id: "tactical-ed-status", class: "why" }, ["Off"]],
        ],
      ],
      [
        "div",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Elite Dangerous journal folder"]],
          [
            "div",
            { class: "backup-actions" },
            [
              [
                "input",
                {
                  id: "tactical-ed-dir",
                  type: "text",
                  maxlength: "512",
                  placeholder: "Auto-discover (Windows Saved Games / Proton compatdata 359320)",
                  autocomplete: "off",
                },
              ],
              [
                "button",
                { id: "tactical-ed-save", type: "button", class: "quiet" },
                [
                  "Apply folder",
                ],
              ],
            ],
          ],
          [
            "span",
            { class: "why" },
            [
              "Leave empty to auto-discover. Read-only canonical containment — symlinks escaping the journal folder are rejected.",
            ],
          ],
        ],
      ],
      [
        "div",
        { id: "tactical-gsi-token-once", class: "banner", role: "status", hidden: "" },
        [
          ["p", null, ["Valve GSI token (shown once — copy or use \"Save .cfg\" below):"]],
          ["code", { id: "tactical-gsi-token-value" }],
          ["button", { id: "tactical-gsi-token-dismiss", type: "button", class: "quiet" }, ["Hide"]],
        ],
      ],
      [
        "label",
        { class: "row switch" },
        [
          ["input", { id: "tactical-gsi-enabled", type: "checkbox" }],
          ["span", { class: "what" }, ["Valve GSI for CS2 & Dota 2 (127.0.0.1 HTTP only)"]],
          ["span", { id: "tactical-gsi-status", class: "why" }, ["Off (no token)"]],
        ],
      ],
      [
        "div",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Valve GSI port & auth token"]],
          [
            "div",
            { class: "backup-actions" },
            [
              [
                "input",
                {
                  id: "tactical-gsi-port",
                  type: "number",
                  min: "1024",
                  max: "65535",
                  value: "47826",
                  "aria-label": "Valve GSI loopback port",
                },
              ],
              ["button", { id: "tactical-gsi-gen", type: "button" }, ["Generate GSI token"]],
              [
                "button",
                { id: "tactical-gsi-clear", type: "button", class: "danger" },
                [
                  "Clear token",
                ],
              ],
            ],
          ],
          [
            "span",
            { class: "why" },
            [
              "Requires a 16+ character token sealed in ",
              ["code", null, ["config.enc"]],
              ". Listens on ",
              ["code", null, ["127.0.0.1"]],
              " only and rejects unauthenticated requests.",
            ],
          ],
        ],
      ],
      [
        "div",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Drop-in Valve GSI config"]],
          [
            "div",
            { class: "backup-actions" },
            [
              ["button", { id: "tactical-gsi-save-cs2", type: "button" }, ["Save CS2 .cfg"]],
              ["button", { id: "tactical-gsi-save-dota2", type: "button" }, ["Save Dota 2 .cfg"]],
              [
                "button",
                { id: "tactical-gsi-preview-cs2", type: "button", class: "quiet" },
                [
                  "Preview CS2 .cfg",
                ],
              ],
              [
                "button",
                { id: "tactical-gsi-preview-dota2", type: "button", class: "quiet" },
                [
                  "Preview Dota 2 .cfg",
                ],
              ],
            ],
          ],
          [
            "span",
            { id: "tactical-gsi-cfg-note", class: "why", role: "status", "aria-live": "polite" },
            [
              "Saves ",
              ["code", null, ["gamestate_integration_astranavi.cfg"]],
              " with your sealed token directly into your CS2 or Dota 2 ",
              ["code", null, ["cfg/"]],
              " folder. Preview uses a placeholder token.",
            ],
          ],
        ],
      ],
      ["pre", { id: "tactical-gsi-preview", class: "note", hidden: "" }],
      [
        "label",
        { class: "row switch" },
        [
          ["input", { id: "tactical-sim-enabled", type: "checkbox" }],
          ["span", { class: "what" }, ["Sim-racing UDP telemetry (127.0.0.1 only)"]],
          ["span", { id: "tactical-sim-status", class: "why" }, ["Off"]],
        ],
      ],
      [
        "div",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Sim-racing port & format"]],
          [
            "div",
            { class: "backup-actions" },
            [
              [
                "input",
                {
                  id: "tactical-sim-port",
                  type: "number",
                  min: "1024",
                  max: "65535",
                  value: "47827",
                  "aria-label": "Sim-racing UDP loopback port",
                },
              ],
              [
                "select",
                { id: "tactical-sim-format", "aria-label": "Sim-racing telemetry format" },
                [
                  ["option", { value: "auto" }, ["Auto-detect (Forza / F1 / SimHub JSON)"]],
                  ["option", { value: "forza" }, ["Forza Data Out (Sled / Dash / Horizon / FM)"]],
                  ["option", { value: "f1" }, ["EA / Codemasters F1 UDP (2020–2024)"]],
                  ["option", { value: "json" }, ["SimHub / Assetto Corsa JSON UDP"]],
                ],
              ],
            ],
          ],
          [
            "span",
            { class: "why" },
            [
              "Accepts loopback packets from ",
              ["code", null, ["127.0.0.1"]],
              " only and holds callouts during corners, heavy braking, or wheel-to-wheel battles.",
            ],
          ],
        ],
      ],
      [
        "div",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Between-fights pacing"]],
          [
            "div",
            { class: "backup-actions" },
            [
              [
                "select",
                { id: "tactical-cooldown", "aria-label": "Callout cooldown between lulls" },
                [
                  ["option", { value: "15" }, ["15s minimum gap"]],
                  ["option", { value: "30" }, ["30s minimum gap"]],
                  ["option", { value: "45" }, ["45s minimum gap (usual)"]],
                  ["option", { value: "60" }, ["60s minimum gap"]],
                  ["option", { value: "120" }, ["2 minute minimum gap"]],
                ],
              ],
              [
                "input",
                {
                  id: "tactical-budget",
                  type: "number",
                  min: "1",
                  max: "30",
                  value: "6",
                  "aria-label": "Maximum callouts per 5 minutes",
                },
              ],
            ],
          ],
          [
            "span",
            { class: "why" },
            [
              "Minimum cooldown between tactical callouts and maximum non-critical callouts per rolling 5-minute window.",
            ],
          ],
        ],
      ],
    ],
  ],
];
