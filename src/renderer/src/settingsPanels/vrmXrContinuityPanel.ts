import type { PanelNode } from "./domBuilder.ts";

/**
 * Modular DOM tree for Phase v7.4 Track 2 + Phase v8.1 Track 2 Settings surface:
 *   `Embodiment, Spatial Memory & XR Continuity`
 *   - 0-VRAM Prosody-Coupled Co-Speech VRM Choreography controls + 1-frame Game-Mode fallback
 *     + `|Δ_AV| <= 30 ms` & `0 Hz` idle telemetry + opt-in BYO GestureLSM/BEAT2 gate
 *   - 5-Endpoint Android XR Glimmer HUD continuity status (`desktop | phone | watch | room_voice_pe | xr_hud`)
 *     + fail-closed `pcOnly` high-impact guard indicator
 *   - OpenXR Gaze/Pinch Ambient Micro-Gesture Bus controls (`< 300 ms` silent dismiss/safe-confirm,
 *     live latency & `pcOnly` block counters, reserved wrist-sEMG modality tags)
 *   - Local-Only Encrypted 3D Semantic Object-Memory SQLite store (`spatial-object-memory.enc`,
 *     Default OFF, Zero-Raw-Video-Retention, Game-Mode Hard Pause, room-zone inspection & 7-surface erasure)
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
      ["h3", null, ["Embodiment, Spatial Memory & XR Continuity (VRM + OpenXR Gaze/Pinch + 3D Schema)"]],
      [
        "p",
        { class: "note" },
        [
          "Drives 0-VRAM VRM 1.0 co-speech choreography, 5-endpoint Android XR Glimmer HUD continuity over pinned X25519MLKEM768 TLS, silent OpenXR gaze+pinch micro-gestures (< 300 ms, pcOnly fail-closed), and opt-in local-only encrypted 3D semantic object memory (Default OFF, Zero-Raw-Video-Retention, Game-Mode Hard Pause, 7-surface erasure).",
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
                "span",
                { id: "xr-connection-status-line", class: "why", role: "status", "aria-live": "polite" },
                ["No XR headset connected — listening on Station continuity WebSocket"],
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
      [
        "div",
        { id: "spatial-memory-xr-gestures-root", class: "mcp-card" },
        [
          ["strong", null, ["Spatial Memory & XR Ambient Gestures (OpenXR Gaze+Pinch + Encrypted 3D SQLite)"]],
          [
            "div",
            { class: "backup-actions" },
            [
              [
                "span",
                { id: "spatial-zero-raw-video-badge", class: "mcp-badge mcp-badge-ok" },
                ["Zero-Raw-Video-Retention: ENFORCED (RAM keyframe zeroized, 0 media blobs)"],
              ],
              [
                "span",
                { id: "spatial-gamemode-pause-badge", class: "mcp-badge mcp-badge-ok" },
                ["Game-Mode Hard Pause: ARMED"],
              ],
            ],
          ],
          [
            "label",
            { class: "row switch" },
            [
              ["input", { id: "spatial-memory-enabled-toggle", type: "checkbox" }],
              ["span", { class: "what" }, ["Enable Local-Only Encrypted 3D Semantic Object Memory (Default OFF)"]],
              [
                "span",
                { id: "spatial-memory-summary-line", class: "why" },
                ["Default OFF · 0 objects stored · spatial-object-memory.enc (0 plaintext bytes on disk)."],
              ],
            ],
          ],
          [
            "div",
            { class: "backup-actions" },
            [
              [
                "input",
                {
                  id: "spatial-zone-input",
                  type: "text",
                  placeholder: "Room zone filter / erase target (e.g. studio_desk)",
                  "aria-label": "Spatial room zone",
                },
                [],
              ],
              [
                "button",
                { id: "spatial-erase-zone-btn", type: "button", class: "quiet" },
                ["Erase Room Zone"],
              ],
              [
                "button",
                { id: "spatial-wipe-all-btn", type: "button", class: "quiet" },
                ["Wipe All (7-Surface Erasure)"],
              ],
            ],
          ],
          [
            "div",
            { id: "spatial-objects-list", class: "mcp-list" },
            [["p", { class: "why" }, ["Spatial 3D Object Memory is OFF (0 stored objects)."]]],
          ],
          [
            "label",
            { class: "row switch" },
            [
              ["input", { id: "xr-ambient-gestures-toggle", type: "checkbox", checked: "" }],
              ["span", { class: "what" }, ["Enable OpenXR Gaze-Dwell + Hand-Pinch Silent HUD Gestures (< 300 ms)"]],
              [
                "span",
                { class: "why" },
                ["Maps gaze_dwell (>= 250 ms) + hand_pinch / double_pinch / head_nod_dismiss (+ reserved emg_pinch / emg_flick) to dismiss, snooze, or confirm_safe only."],
              ],
            ],
          ],
          [
            "div",
            { class: "backup-actions" },
            [
              [
                "span",
                { id: "xr-ambient-latency-badge", class: "mcp-badge mcp-badge-ok" },
                ["Gesture Latency: ready (< 300 ms SLA)"],
              ],
              [
                "span",
                { id: "xr-ambient-pconly-blocks", class: "mcp-badge mcp-badge-ok" },
                ["pcOnly Blocked: 0 · Replays Blocked: 0"],
              ],
            ],
          ],
          [
            "div",
            { class: "backup-actions" },
            [
              [
                "label",
                { class: "why", for: "xr-ambient-min-dwell-input" },
                ["Min Gaze Dwell (ms, >= 250):"],
              ],
              [
                "input",
                {
                  id: "xr-ambient-min-dwell-input",
                  type: "number",
                  min: "250",
                  max: "5000",
                  step: "10",
                  value: "250",
                  "aria-label": "Minimum XR gaze dwell milliseconds",
                },
                [],
              ],
              [
                "label",
                { class: "why", for: "xr-ambient-min-confidence-input" },
                ["Min Confidence (0.50–0.99):"],
              ],
              [
                "input",
                {
                  id: "xr-ambient-min-confidence-input",
                  type: "number",
                  min: "0.50",
                  max: "0.99",
                  step: "0.01",
                  value: "0.75",
                  "aria-label": "Minimum XR gesture confidence",
                },
                [],
              ],
            ],
          ],
          [
            "div",
            { class: "backup-actions" },
            [
              [
                "span",
                { id: "xr-ambient-last-gesture-line", class: "why", role: "status", "aria-live": "polite" },
                ["No XR gestures received yet — listening on Station continuity WebSocket."],
              ],
              [
                "span",
                {
                  id: "spatial-xr-feedback",
                  class: "why",
                  role: "status",
                  "aria-live": "polite",
                },
                [],
              ],
            ],
          ],
        ],
      ],
      [
        "div",
        { id: "room-twin-erasure-root", class: "mcp-card" },
        [
          ["strong", null, ["Room Twin & Erasure (Clio BSD-2-Clause + SpatialLM-0.5B + MIT L2 Relighting + Stereo AR)"]],
          [
            "div",
            { class: "backup-actions" },
            [
              [
                "span",
                { id: "room-twin-vram-ram-badge", class: "mcp-badge mcp-badge-ok" },
                ["Resource Cap: < 1.5 GB VRAM / < 2 GB RAM (Game-Mode Auto-Pause Armed)"],
              ],
              [
                "span",
                { id: "room-twin-sbom-badge", class: "mcp-badge mcp-badge-ok" },
                ["SBOM Gate: 0 FLAME / HOV-SG / MonoGS / RTG-SLAM / InsightFace"],
              ],
            ],
          ],
          [
            "label",
            { class: "row switch" },
            [
              ["input", { id: "room-twin-enabled-toggle", type: "checkbox" }],
              ["span", { class: "what" }, ["Enable Local Encrypted 3D Room Digital Twin (Clio, Default OFF)"]],
              [
                "span",
                { class: "why" },
                ["Indexes oriented 3D room/desk bboxes in room-digital-twin.enc with volatile RAM zeroization and 0 outbound network traffic."],
              ],
            ],
          ],
          [
            "label",
            { class: "row switch" },
            [
              ["input", { id: "room-twin-spatiallm-toggle", type: "checkbox" }],
              ["span", { class: "what" }, ["Enable Opt-In SpatialLM-Qwen-0.5B (CC-BY-4.0) 3D Layout Engine"]],
              [
                "span",
                { class: "why" },
                ["Strictly opt-in local loopback 3D layout parser for higher cluttered-desk bbox precision."],
              ],
            ],
          ],
          [
            "label",
            { class: "row switch" },
            [
              ["input", { id: "room-twin-relighting-toggle", type: "checkbox", checked: "" }],
              ["span", { class: "what" }, ["Enable FLAME-Free ICT-FaceKit (MIT) L2 Ambient Room-Probe Relighting"]],
              [
                "span",
                { class: "why" },
                ["9-band spherical harmonic relighting (< 2 ms @ 60 FPS, 100% custom-mod compatible, 0 FLAME hashes)."],
              ],
            ],
          ],
          [
            "label",
            { class: "row switch" },
            [
              ["input", { id: "room-twin-stereo-ar-toggle", type: "checkbox" }],
              ["span", { class: "what" }, ["Enable Tethered OpenXR Stereo AR (XREAL Aura ~70° FoV)"]],
              [
                "span",
                { class: "why" },
                ["6DoF room-locked avatar & 3D spatial object pin overlays over pinned X25519MLKEM768 TLS (< 3 cm anchor drift)."],
              ],
            ],
          ],
          [
            "div",
            { class: "backup-actions" },
            [
              [
                "button",
                { id: "room-twin-erase-btn", type: "button", class: "quiet" },
                ["Erase Room Twin (7-Surface Erasure)"],
              ],
              [
                "span",
                { id: "room-twin-status-line", class: "why", role: "status", "aria-live": "polite" },
                ["Room Twin OFF · 0 objects · room-digital-twin.enc (0 cold-boot writes)."],
              ],
            ],
          ],
        ],
      ],
    ],
  ],
];
