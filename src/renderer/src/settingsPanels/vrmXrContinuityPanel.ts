import type { PanelNode } from "./domBuilder.ts";

/**
 * Modular DOM tree for Phase v7.4 Track 2 Settings surface:
 *   `Embodiment & XR Continuity`
 *   - 0-VRAM Prosody-Coupled Co-Speech VRM Choreography controls + 1-frame Game-Mode fallback
 *     + `|Δ_AV| <= 30 ms` & `0 Hz` idle telemetry + opt-in BYO GestureLSM/BEAT2 gate
 *   - 5-Endpoint Android XR Glimmer HUD continuity status (`desktop | phone | watch | room_voice_pe | xr_hud`)
 *     + fail-closed `pcOnly` high-impact guard indicator
 *
 * Built strictly via `PanelNode` / `document.createElement` (zero unsafe DOM string sinks).
 */
export const VRM_XR_CONTINUITY_NODES: readonly PanelNode[] = [
  [
    "div",
    {
      id: "vrm-xr-continuity-root",
      class: "mcp-group",
      "data-panel": "vrm-xr-continuity",
    },
    [
      ["h3", null, ["Embodiment & XR Continuity (VRM Prosody + Android XR Glimmer HUD)"]],
      [
        "p",
        { class: "note" },
        [
          "Drives default 0-VRAM VRM 1.0 co-speech beat/emphasis gestures and shared-attention pointing (|Δ_AV| <= 30 ms, 0 Hz idle settle, 1-frame Game-Mode fallback, 0 wrist/torso clipping), plus 5-endpoint Android XR Glimmer HUD continuity via zero-XR station-client-core with strict pcOnly refusal on shell, file-write, credential, and payment approvals.",
        ],
      ],
      [
        "div",
        { class: "backup-actions" },
        [
          [
            "button",
            { id: "xr-hud-refresh-btn", type: "button", class: "quiet" },
            ["Refresh Embodiment & XR"],
          ],
          [
            "span",
            { id: "vrm-gamemode-fallback-badge", class: "mcp-badge mcp-badge-ok" },
            ["0-VRAM Prosody Active · 1-Frame Game-Mode Fallback Ready"],
          ],
          [
            "span",
            {
              id: "vrm-avsync-telemetry",
              class: "why",
              role: "status",
              "aria-live": "polite",
            },
            ["|Δ_AV| <= 30 ms · 0 Hz idle settle · 0 clips"],
          ],
        ],
      ],
      [
        "div",
        { class: "mcp-card" },
        [
          ["strong", null, ["VRM 1.0 Co-Speech Choreography & BYO Neural Seam"]],
          [
            "label",
            { class: "row switch" },
            [
              ["input", { id: "vrm-choreography-toggle", type: "checkbox", checked: "" }],
              ["span", { class: "what" }, ["Enable 0-VRAM prosody-coupled VRM choreography"]],
              [
                "span",
                { class: "why" },
                ["Beat/emphasis & shared-attention pointing with 0 Hz idle settle and 0 mesh clipping."],
              ],
            ],
          ],
          [
            "label",
            { class: "row switch" },
            [
              ["input", { id: "vrm-byo-neural-toggle", type: "checkbox" }],
              ["span", { class: "what" }, ["Opt-in BYO GestureLSM local neural gesture worker"]],
              [
                "span",
                { class: "why" },
                ["Off by default. Requires >= 16 GB GPU, <= 40 W power cap, and BYO BEAT2 audit acknowledgement."],
              ],
            ],
          ],
          [
            "label",
            { class: "row switch" },
            [
              ["input", { id: "vrm-byo-beat2-ack", type: "checkbox" }],
              ["span", { class: "what" }, ["Acknowledge BYO GestureLSM / BEAT2 non-bundled checkpoint license"]],
              [
                "span",
                { id: "vrm-byo-status-line", class: "why" },
                ["Opt-in BYO GestureLSM/BEAT2 worker off (using 0-VRAM prosody choreography)."],
              ],
            ],
          ],
        ],
      ],
      [
        "div",
        { class: "mcp-card" },
        [
          ["strong", null, ["Android XR Glimmer HUD (5-Endpoint Arbitration & pcOnly Guard)"]],
          [
            "label",
            { class: "row switch" },
            [
              ["input", { id: "xr-hud-enabled-toggle", type: "checkbox", checked: "" }],
              ["span", { class: "what" }, ["Enable 5-endpoint XR HUD continuity (desktop / phone / watch / room / xr_hud)"]],
              [
                "span",
                { id: "xr-pconly-guard-badge", class: "mcp-badge mcp-badge-ok" },
                ["pcOnly Guard: ACTIVE (shell / file-write / credential / payment refused on XR)"],
              ],
            ],
          ],
          [
            "div",
            { id: "xr-endpoints-summary", class: "mcp-list" },
            [["p", { class: "why" }, ["Loading 5-endpoint continuity & XR HUD status..."]]],
          ],
          [
            "div",
            { class: "backup-actions" },
            [
              [
                "button",
                { id: "xr-hud-test-pconly-btn", type: "button", class: "quiet" },
                ["Verify XR pcOnly Refusal Guard"],
              ],
              [
                "span",
                { id: "xr-hud-action-feedback", class: "why", role: "status", "aria-live": "polite" },
                [],
              ],
            ],
          ],
        ],
      ],
    ],
  ],
];
