import type { PanelNode } from "./domBuilder.ts";

/**
 * Modular DOM tree for the Settings *Voice & Latency* Smart Turn v3 ONNX endpointing card
 * (Phase v7.0 Track 2). Built strictly via `PanelNode` / `document.createElement` and `textContent`.
 */
export const SMART_TURN_NODES: readonly PanelNode[] = [
  [
    "div",
    {
      id: "smart-turn-root",
      class: "mcp-group",
      "data-panel": "smart-turn-v3",
    },
    [
      ["h3", null, ["Voice & Latency — Smart Turn v3 Audio Endpointing (BSD-2-Clause)"]],
      [
        "p",
        { class: "note" },
        [
          "Zero-cloud local pipecat-ai/smart-turn-v3 ONNX int8 audio endpointing (16 kHz Whisper 80-mel log-mel, pinned SHA-256). Commits completed turns rapidly while holding mid-thought hesitations with subtle non-interrupting nods and sub-50 ms AEC3 barge-in cancel.",
        ],
      ],
      [
        "div",
        { class: "backup-actions" },
        [
          [
            "span",
            { id: "smart-turn-session-badge", class: "mcp-badge mcp-badge-off" },
            ["Prosody Fallback (Standby)"],
          ],
          [
            "span",
            { id: "smart-turn-p95-ms", class: "mcp-badge mcp-badge-off" },
            ["p95 CPU: — ms"],
          ],
          [
            "button",
            { id: "smart-turn-refresh-btn", type: "button", class: "quiet" },
            ["Refresh Endpointing"],
          ],
        ],
      ],
      [
        "div",
        { class: "mcp-card" },
        [
          [
            "label",
            { class: "row", for: "smart-turn-threshold-slider" },
            [
              ["span", { class: "what" }, ["Turn-completion threshold"]],
              [
                "input",
                {
                  id: "smart-turn-threshold-slider",
                  type: "range",
                  min: "0.35",
                  max: "0.90",
                  step: "0.05",
                  value: "0.65",
                },
              ],
              [
                "output",
                { id: "smart-turn-threshold-value", for: "smart-turn-threshold-slider" },
                ["0.65"],
              ],
              [
                "span",
                { class: "why" },
                [
                  "Higher values wait longer before committing pauses; lower values commit faster after completed clauses.",
                ],
              ],
            ],
          ],
          [
            "label",
            { class: "row switch", for: "smart-turn-hold-nod-toggle" },
            [
              [
                "input",
                {
                  id: "smart-turn-hold-nod-toggle",
                  type: "checkbox",
                  checked: "",
                },
              ],
              ["span", { class: "what" }, ["Subtle hesitation hold nod (> 600 ms)"]],
              [
                "span",
                { class: "why" },
                [
                  "Emits a gentle non-interrupting avatar listening nod during mid-thought hesitations while keeping full-duplex AEC3 barge-in active.",
                ],
              ],
            ],
          ],
          [
            "p",
            {
              id: "smart-turn-status-line",
              class: "why",
              role: "status",
              "aria-live": "polite",
            },
            ["Smart Turn v3 endpointing ready."],
          ],
        ],
      ],
    ],
  ],
  [
    "div",
    {
      id: "duplex-voice-root",
      class: "mcp-group",
      "data-panel": "thinker-talker-duplex-v81",
    },
    [
      ["h3", null, ["Full-Duplex Thinker-Talker Voice (v8.1 Policy-Split)"]],
      [
        "p",
        { class: "note" },
        [
          "Policy-split discrete text/tool control plane (ShadowIfc acoustic provenance + MCP10 dual-gate + immutable GBNF) feeding policy-cleared prosody streams to a streaming Talker (< 250 ms TTFA target, < 40 ms Realtime-Venus <|turn_eos|> barge-in) with Gander/Sage ShmemControlPlane 60 Hz reflex interop.",
        ],
      ],
      [
        "div",
        { class: "backup-actions" },
        [
          [
            "span",
            { id: "duplex-speech-probe-badge", class: "mcp-badge mcp-badge-off" },
            ["/v1/audio/speech: Not Probed"],
          ],
          [
            "span",
            { id: "duplex-talker-backend-badge", class: "mcp-badge mcp-badge-off" },
            ["Talker: Detecting voice backend…"],
          ],
          [
            "span",
            { id: "duplex-shmem-badge", class: "mcp-badge mcp-badge-off" },
            ["SHM Reflex Duplex: Standby"],
          ],
          [
            "span",
            { id: "duplex-latency-badge", class: "mcp-badge mcp-badge-off" },
            ["TTFA: — ms · Barge-In: — ms"],
          ],
        ],
      ],
      [
        "div",
        { class: "mcp-card" },
        [
          [
            "label",
            { class: "row switch", for: "duplex-enabled-toggle" },
            [
              [
                "input",
                {
                  id: "duplex-enabled-toggle",
                  type: "checkbox",
                  checked: "",
                },
              ],
              ["span", { class: "what" }, ["Enable Full-Duplex Thinker-Talker streaming"]],
              [
                "span",
                { class: "why" },
                [
                  "Streams policy-cleared speech clauses through Astra's real TTS backend (Kokoro ONNX, OS Voice, or probed /v1/audio/speech) with zero synthetic tone fallbacks.",
                ],
              ],
            ],
          ],
          [
            "label",
            { class: "row switch", for: "duplex-bargein-toggle" },
            [
              [
                "input",
                {
                  id: "duplex-bargein-toggle",
                  type: "checkbox",
                  checked: "",
                },
              ],
              ["span", { class: "what" }, ["Instant barge-in & <|turn_eos|> speaker stop (< 40 ms)"]],
              [
                "span",
                { class: "why" },
                [
                  "Halts Speaker playback and drains queued PCM audio buffers immediately on user interruption or Realtime-Venus <|turn_eos|>.",
                ],
              ],
            ],
          ],
          [
            "label",
            { class: "row", for: "duplex-endpoint-input" },
            [
              ["span", { class: "what" }, ["Local /v1/audio/speech endpoint (optional)"]],
              [
                "input",
                {
                  id: "duplex-endpoint-input",
                  type: "text",
                  placeholder: "http://127.0.0.1:8080",
                  autocomplete: "off",
                  spellcheck: "false",
                },
              ],
              [
                "span",
                { class: "why" },
                [
                  "Strictly loopback HTTP or pinned private-LAN HTTPS. When /v1/audio/speech is unavailable, Astra stays on the local Apache-2.0 streaming PCM cascade.",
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
                { id: "duplex-probe-btn", type: "button", class: "quiet" },
                ["Probe /v1/audio/speech"],
              ],
              [
                "button",
                { id: "duplex-resolve-keep-btn", type: "button", class: "quiet" },
                ["Gander: Barge-In (Keep Reflex)"],
              ],
              [
                "button",
                { id: "duplex-resolve-cancel-btn", type: "button", class: "quiet" },
                ["Gander: Cancel Speech & Reflex"],
              ],
            ],
          ],
          [
            "label",
            { class: "row switch", for: "duplex-hibiki-optin-toggle" },
            [
              [
                "input",
                {
                  id: "duplex-hibiki-optin-toggle",
                  type: "checkbox",
                },
              ],
              ["span", { class: "what" }, ["BYO Hibiki/Mimi Talker opt-in (CC-BY-4.0, never bundled)"]],
              [
                "span",
                { class: "why" },
                [
                  "Default OFF. Enables user-supplied Hibiki/Mimi CC-BY-4.0 weights ONLY when a probed local/pinned-LAN endpoint exposes /v1/audio/speech.",
                ],
              ],
            ],
          ],
          [
            "label",
            { class: "row switch", for: "duplex-noisy-fallback-toggle" },
            [
              [
                "input",
                {
                  id: "duplex-noisy-fallback-toggle",
                  type: "checkbox",
                  checked: "",
                },
              ],
              ["span", { class: "what" }, ["Noisy-room auto-fallback kill criterion (> 1.0 pt -> v7 cascade)"]],
              [
                "span",
                { class: "why" },
                [
                  "Automatically keeps or reverts to v7 cascaded smart-turn-v3 STT->LLM->TTS whenever native libmtmd audio-in is absent or noisy-room tool error rate degrades > 1.0 pt.",
                ],
              ],
            ],
          ],
          [
            "p",
            {
              id: "duplex-status-line",
              class: "why",
              role: "status",
              "aria-live": "polite",
            },
            ["Full-Duplex Thinker-Talker Voice ready (Apache-2.0 streaming PCM cascade default)."],
          ],
        ],
      ],
    ],
  ],
];
