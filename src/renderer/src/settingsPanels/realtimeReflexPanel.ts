import type { PanelNode } from "./domBuilder.ts";

/**
 * Modular DOM tree for Phase v7.5 Track 2 Settings surface:
 *   `Real-Time Reflex & Input`
 *   - Wayland dual-tier physical takeover selector (`zero_priv` default `~6–15 ms` vs
 *     opt-in read-only `evdev_opt_in` `< 2 ms`)
 *   - Active `ExplicitUserIntentLease` badge
 *   - `ANTICHEAT_HID_LOCKED` live indicator (`0` frames, `0` HID syscalls, `0 MiB` VRAM)
 *   - System-0 / System-1 reflex cadence + P2A p50/p95/p99 telemetry & Stage HUD overlay toggle
 *   - Live atomic `TunableParams` steering (`coinBias`, `pauseOnPopup`)
 *   - Fail-safe **Emergency Reflex E-Stop** (works even while encrypted vault is locked)
 *
 * Built strictly via `PanelNode` / `document.createElement` (zero unsafe DOM string sinks).
 */
export const REALTIME_REFLEX_NODES: readonly PanelNode[] = [
  [
    "div",
    {
      id: "realtime-reflex-root",
      class: "mcp-group",
      "data-panel": "realtime-reflex",
    },
    [
      ["h3", null, ["Real-Time Reflex & Input (System-0 / System-1 · 60–120 Hz)"]],
      [
        "p",
        { class: "note" },
        [
          "Controls local zero-copy System-0 reflexes (RF-DETR/D-FINE + NVOF/Kalman + Tier-A ReflexGraph & Tier-B WASI-0.3), System-1 Qwen3.5-0.8B 1–4 token Action DSL + NightWatch-0.8B watcher, Wayland dual-tier physical takeover, ExplicitUserIntentLease status, hard Anti-Cheat lockout, Stage HUD latency telemetry, and fail-safe Emergency Reflex E-Stop.",
        ],
      ],
      [
        "div",
        { class: "backup-actions" },
        [
          [
            "button",
            { id: "reflex-estop-btn", type: "button", class: "danger" },
            ["Emergency Reflex E-Stop"],
          ],
          [
            "button",
            { id: "reflex-clear-estop-btn", type: "button", class: "quiet" },
            ["Reset E-Stop"],
          ],
          [
            "button",
            { id: "reflex-refresh-btn", type: "button", class: "quiet" },
            ["Refresh Reflex Telemetry"],
          ],
        ],
      ],
      [
        "div",
        { class: "backup-actions" },
        [
          [
            "span",
            { id: "reflex-intent-lease-badge", class: "mcp-badge" },
            ["ExplicitUserIntentLease: Idle"],
          ],
          [
            "span",
            { id: "reflex-anticheat-badge", class: "mcp-badge mcp-badge-ok" },
            ["Anti-Cheat Guard: Clear (0 MiB locked)"],
          ],
          [
            "span",
            { id: "reflex-native-engine-badge", class: "mcp-badge" },
            ["Native Engine (astra-reflex): Checking…"],
          ],
          [
            "span",
            {
              id: "reflex-telemetry-line",
              class: "why",
              role: "status",
              "aria-live": "polite",
            },
            ["S0 60 Hz · S1 15 Hz · P2A p50/p95/p99: -- / -- / -- ms"],
          ],
        ],
      ],
      [
        "div",
        { class: "mcp-card" },
        [
          ["strong", null, ["Physical Takeover & HUD Telemetry"]],
          [
            "label",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Wayland physical takeover tier"]],
              [
                "select",
                { id: "reflex-wayland-tier" },
                [
                  [
                    "option",
                    { value: "zero_priv" },
                    ["Zero-privilege Wayland (cursor-divergence + GlobalShortcuts, ~6–15 ms, default)"],
                  ],
                  [
                    "option",
                    { value: "evdev_opt_in" },
                    ["Opt-in read-only evdev (/dev/input/event*, input group, < 2 ms fast path)"],
                  ],
                ],
              ],
              [
                "span",
                { id: "reflex-wayland-note", class: "why" },
                ["Default zero-privilege mode requires no extra Linux group permissions."],
              ],
            ],
          ],
          [
            "label",
            { class: "row switch" },
            [
              ["input", { id: "reflex-hud-overlay-toggle", type: "checkbox", checked: "" }],
              ["span", { class: "what" }, ["Show Real-Time Reflex HUD latency overlay on Stage"]],
              [
                "span",
                { class: "why" },
                ["Displays live S0/S1 cadence, P2A p50/p95/p99 ms, active lease, and 1-click E-Stop."],
              ],
            ],
          ],
          [
            "label",
            { class: "row switch" },
            [
              ["input", { id: "reflex-s0-enabled-toggle", type: "checkbox", checked: "" }],
              ["span", { class: "what" }, ["Enable System-0 Reflex Engine (Tier-A ReflexGraph + Tier-B WASI-0.3)"]],
              [
                "span",
                { class: "why" },
                ["Runs compiled reflexes locally with < 10 µs SHM abort on physical takeover or anti-cheat lock."],
              ],
            ],
          ],
          [
            "label",
            { class: "row switch" },
            [
              ["input", { id: "reflex-s1-enabled-toggle", type: "checkbox", checked: "" }],
              ["span", { class: "what" }, ["Enable System-1 Action DSL (Qwen3.5-0.8B) & NightWatch-0.8B Watcher"]],
              [
                "span",
                { class: "why" },
                ["1–4 token GBNF Action DSL + 10–15 Hz Interrupt/Void/Wake watcher (< 1.65 GiB VRAM cap)."],
              ],
            ],
          ],
        ],
      ],
      [
        "div",
        { class: "mcp-card" },
        [
          ["strong", null, ["Live Atomic TunableParams (1–3 Hz Hot-Swap Without Pausing S0)"]],
          [
            "label",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Collectible / Coin Priority Bias"]],
              [
                "input",
                {
                  id: "reflex-coin-bias",
                  type: "range",
                  min: "0",
                  max: "1",
                  step: "0.05",
                  value: "0.15",
                },
              ],
              ["output", { id: "reflex-coin-bias-out", for: "reflex-coin-bias" }, ["0.15"]],
            ],
          ],
          [
            "label",
            { class: "row switch" },
            [
              ["input", { id: "reflex-pause-popup-toggle", type: "checkbox", checked: "" }],
              ["span", { class: "what" }, ["Fail-closed pause on unexpected UAC / password / modal popups"]],
              [
                "span",
                { id: "reflex-action-feedback", class: "why", role: "status", "aria-live": "polite" },
                [],
              ],
            ],
          ],
        ],
      ],
    ],
  ],
];
