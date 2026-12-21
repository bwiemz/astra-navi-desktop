import type { PanelNode } from "./domBuilder.ts";

/**
 * Modular DOM tree for the Settings *Compute & Sentinel* panel (Phase v6.2 Track 1):
 *   - Active Tier-1 Sentinel backend (`NPU` / `CPU`), strict `0 MiB VRAM` badge & live Kill Switch
 *   - Blackwell `sm_120a` quant profile status (`Q4_K_M` automatic fail-safe vs opt-in `MXFP4`/`NVFP4`)
 *   - 3-Tier Audio Runtime selector + explicit BYO License Consent checkboxes (`CC-BY-4.0` Linux/WSL2 only,
 *     `NVIDIA-Open-Model-License` Audio2Face-3D) + honest retirement of local simulated block-diffusion
 *
 * Built strictly via `PanelNode` / `document.createElement`.
 */
export const COMPUTE_SENTINEL_NODES: readonly PanelNode[] = [
  [
    "div",
    {
      id: "compute-sentinel-panel",
      class: "mcp-group",
      "data-panel": "compute-sentinel",
    },
    [
      ["h3", null, ["Compute & Sentinel (NPU / Blackwell / 3-Tier Audio)"]],
      [
        "p",
        { class: "note" },
        [
          "Always-on Sentinel triage runs strictly on NPU or CPU with 0 MiB GPU VRAM. Default inference holds Q4_K_M fail-safe, and default voice remains 100% Apache-2.0/MIT with zero bundled Python or simulated block-diffusion.",
        ],
      ],

      // ── 1. Tier-1 Zero-VRAM Sentinel Plane ──────────────────────────────
      [
        "div",
        { class: "mcp-head" },
        [
          ["strong", null, ["Tier-1 Sentinel Plane"]],
          [
            "span",
            {
              id: "cs-sentinel-backend-badge",
              class: "mcp-badge mcp-badge-on",
              role: "status",
              "aria-live": "polite",
            },
            ["Backend: CPU (deterministic-cpu)"],
          ],
          [
            "span",
            {
              id: "cs-sentinel-vram-badge",
              class: "mcp-badge mcp-badge-on",
              role: "status",
              "aria-live": "polite",
            },
            ["0 MiB VRAM"],
          ],
        ],
      ],
      [
        "label",
        { class: "row switch" },
        [
          ["input", { id: "cs-sentinel-kill-switch", type: "checkbox" }],
          ["span", { class: "what" }, ["Sentinel Kill Switch (halt Tier-1 NPU/CPU sidecar immediately)"]],
          [
            "span",
            { class: "why" },
            [
              "Engaging the kill switch stops Tier-1 NPU/CPU sentinel triage immediately while preserving 0 MiB VRAM isolation.",
            ],
          ],
        ],
      ],
      [
        "p",
        {
          id: "cs-sentinel-status",
          class: "why",
          role: "status",
          "aria-live": "polite",
        },
        ["Sentinel active on CPU (0 MiB GPU VRAM)."],
      ],
      [
        "ul",
        {
          id: "cs-sentinel-backends-list",
          class: "machines",
          "aria-label": "Signed zero-VRAM NPU and CPU ternary sentinel backends",
        },
      ],

      // ── 2. Blackwell sm_120a Quantization Policy ────────────────────────
      [
        "div",
        { class: "mcp-head" },
        [
          ["strong", null, ["Blackwell sm_120a Quantization (Fail-Safe Q4_K_M)"]],
          [
            "span",
            {
              id: "cs-quant-badge",
              class: "mcp-badge mcp-badge-on",
              role: "status",
              "aria-live": "polite",
            },
            ["Effective: Q4_K_M"],
          ],
        ],
      ],
      [
        "label",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Preferred quant profile"]],
          [
            "select",
            { id: "cs-quant-profile", "aria-label": "Preferred quantization profile" },
            [
              ["option", { value: "Q4_K_M" }, ["Q4_K_M (Automatic Fail-Safe Default)"]],
              ["option", { value: "MXFP4" }, ["MXFP4 (Opt-In Experimental Blackwell sm_120a)"]],
              ["option", { value: "NVFP4" }, ["NVFP4 (Opt-In Experimental Blackwell sm_120a)"]],
            ],
          ],
          [
            "span",
            { class: "why" },
            [
              "Automatically falls back to Q4_K_M unless Blackwell sm_120a, runtime GGUF execution, and N>=3 non-regression gates all pass.",
            ],
          ],
        ],
      ],
      [
        "label",
        { class: "row switch" },
        [
          ["input", { id: "cs-quant-optin", type: "checkbox" }],
          ["span", { class: "what" }, ["Opt in to experimental Blackwell sm_120a FP4 / MXFP4"]],
          [
            "span",
            { class: "why" },
            [
              "Off by default. Requires explicit opt-in plus verified Blackwell sm_120a hardware and eval non-regression before leaving Q4_K_M.",
            ],
          ],
        ],
      ],
      [
        "div",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Hardware inspection"]],
          [
            "div",
            { class: "backup-actions" },
            [
              [
                "button",
                {
                  id: "cs-quant-probe-btn",
                  type: "button",
                  class: "quiet",
                },
                ["Probe GPU & sm_120a"],
              ],
              [
                "button",
                {
                  id: "cs-quant-apply-btn",
                  type: "button",
                },
                ["Apply Quant Policy"],
              ],
            ],
          ],
          [
            "span",
            {
              id: "cs-quant-status",
              class: "why",
              role: "status",
              "aria-live": "polite",
            },
            ["Q4_K_M fail-safe active. Click Probe GPU & sm_120a to inspect local binaries (zero network)."],
          ],
        ],
      ],

      // ── 3. Real 3-Tier Audio Runtime & BYO License Consent ──────────────
      [
        "div",
        { class: "mcp-head" },
        [
          ["strong", null, ["3-Tier Voice & BYO Audio Runtime"]],
          [
            "span",
            {
              id: "cs-audio-active-badge",
              class: "mcp-badge mcp-badge-on",
              role: "status",
              "aria-live": "polite",
            },
            ["Tier 1: Apache-2.0 / MIT Default"],
          ],
        ],
      ],
      [
        "label",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Audio runtime tier"]],
          [
            "select",
            { id: "cs-audio-tier", "aria-label": "Audio runtime tier" },
            [
              [
                "option",
                { value: "apache2_mit_default" },
                ["Tier 1 — Default Cross-OS Duplex (100% Apache-2.0/MIT, Zero-Python)"],
              ],
              [
                "option",
                { value: "kyutai_unmute_moshi" },
                ["Tier 2 — Kyutai Unmute / Moshi Rust Sidecar (Linux/WSL2 only · CC-BY-4.0)"],
              ],
              [
                "option",
                { value: "vllm_omni_lan" },
                ["Tier 3 — BYO Enterprise LAN vLLM-Omni (Qwen3-Omni-30B-A3B · Apache-2.0)"],
              ],
              [
                "option",
                { value: "audio2face_3d_byo" },
                ["Tier 3 — BYO NVIDIA Audio2Face-3D v3.0 ARKit52 (NVIDIA Open Model License)"],
              ],
              [
                "option",
                { value: "sglang_llada_lan" },
                ["Tier 3 — BYO Enterprise LAN SGLang LLaDA 2.0 (Apache-2.0 · Zero local dLLM)"],
              ],
            ],
          ],
          [
            "span",
            { class: "why" },
            [
              "Tier 1 ships by default with zero non-Apache/MIT weights. Tier 2 & Tier 3 BYO sidecars require explicit opt-in, OS checks, and SPDX license consent.",
            ],
          ],
        ],
      ],
      [
        "label",
        { class: "row" },
        [
          ["span", { class: "what" }, ["BYO endpoint URL (loopback / private LAN)"]],
          [
            "input",
            {
              id: "cs-audio-endpoint",
              type: "text",
              maxlength: "300",
              placeholder: "http://127.0.0.1:8088 or http://192.168.1.50:8000",
              autocomplete: "off",
            },
          ],
          [
            "span",
            { class: "why" },
            ["Optional for Tier 2/3 BYO sidecars. Public internet URLs are blocked fail-closed."],
          ],
        ],
      ],
      [
        "label",
        { class: "row switch" },
        [
          ["input", { id: "cs-audio-consent-ccby40", type: "checkbox" }],
          [
            "span",
            { class: "what" },
            ["Accept CC-BY-4.0 weights consent (Kyutai Unmute / Moshi · Linux/WSL2 only)"],
          ],
          [
            "span",
            { class: "why" },
            [
              "Required before enabling Tier 2 Kyutai Unmute/Moshi. Requires Linux or WSL2 (not native Windows); attribution recorded in NOTICE.md.",
            ],
          ],
        ],
      ],
      [
        "label",
        { class: "row switch" },
        [
          ["input", { id: "cs-audio-consent-nvidia", type: "checkbox" }],
          [
            "span",
            { class: "what" },
            ["Accept NVIDIA Open Model License consent (Audio2Face-3D-v3.0 weights)"],
          ],
          [
            "span",
            { class: "why" },
            [
              "Required before enabling Tier 3 BYO Audio2Face-3D (SDK MIT, training Apache-2.0, v3.0 weights NVIDIA Open Model License).",
            ],
          ],
        ],
      ],
      [
        "div",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Apply audio tier"]],
          [
            "div",
            { class: "backup-actions" },
            [
              [
                "button",
                {
                  id: "cs-audio-apply-btn",
                  type: "button",
                },
                ["Apply Audio Runtime"],
              ],
            ],
          ],
          [
            "span",
            {
              id: "cs-audio-status",
              class: "why",
              role: "status",
              "aria-live": "polite",
            },
            ["Tier 1 Default Cross-OS Duplex active (100% Apache-2.0/MIT, zero Python)."],
          ],
        ],
      ],
      [
        "ul",
        {
          id: "cs-audio-catalog-list",
          class: "machines",
          "aria-label": "3-tier audio runtime catalog and license boundaries",
        },
      ],

      // ── 4. v8.2 Execution Engine (Lumine 2 / Second Thought / RWKV-7 / gated block-diffusion) ──
      [
        "div",
        { id: "execution-engine-root", class: "mcp-group", "data-panel": "execution-engine" },
        [
          [
            "div",
            { class: "mcp-head" },
            [
              ["strong", null, ["Execution Engine"]],
              ["span", { id: "ee-active-badge", class: "mcp-badge mcp-badge-on", role: "status", "aria-live": "polite" }, ["Active: Speculative AR (default)"]],
              ["span", { id: "ee-fallback-badge", class: "mcp-badge", role: "status", "aria-live": "polite" }, ["No fallback"]],
            ],
          ],
          [
            "p",
            { class: "note" },
            [
              "Speculative AR stays the default. Lumine 2, RWKV-7 and block-diffusion are opt-in and only activate when the installed llama-server proves the capability; otherwise Astra falls back and shows why.",
            ],
          ],
          [
            "label",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Execution engine profile"]],
              [
                "select",
                { id: "ee-profile-select", "aria-label": "Execution engine profile" },
                [
                  ["option", { value: "speculative-ar-default" }, ["Speculative AR (default)"]],
                  ["option", { value: "lumine2-streaming" }, ["Lumine 2 streaming (opt-in)"]],
                  ["option", { value: "rwkv7-o1-recurrent" }, ["RWKV-7 O(1)-VRAM recurrent (opt-in)"]],
                  ["option", { value: "block-diffusion-optin" }, ["Block-diffusion (gated)"]],
                  ["option", { value: "mamba3-mimo-optin" }, ["Mamba-3 MIMO SSM (opt-in)"]],
                  ["option", { value: "titans-shadow-optin" }, ["Titans / TTT-E2E Shadow-State (opt-in)"]],
                  ["option", { value: "huginn-looped-optin" }, ["Huginn Adaptive Looped Depth (opt-in)"]],
                ],
              ],
              ["span", { class: "why" }, ["A profile whose gate fails is saved as requested but never activated."]],
            ],
          ],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["llama-server capabilities"]],
              [
                "div",
                { class: "backup-actions" },
                [
                  ["button", { id: "ee-probe-btn", type: "button", class: "quiet" }, ["Probe llama-server"]],
                  ["button", { id: "ee-apply-btn", type: "button" }, ["Apply Engine Profile"]],
                ],
              ],
              ["span", { id: "ee-status-line", class: "why", role: "status", "aria-live": "polite" }, ["Not probed yet (zero subprocesses until you click Probe)."]],
            ],
          ],
          ["ul", { id: "ee-caps-list", class: "machines", "aria-label": "Probed llama-server execution capabilities" }],
          ["ul", { id: "ee-gates-list", class: "machines", "aria-label": "Execution engine graduation gates" }],
          ["p", { id: "ee-lumine-line", class: "why", role: "status", "aria-live": "polite" }, ["Lumine 2: AOT warmup idle · 4K action shortlist ready."]],
          [
            "label",
            { class: "row switch" },
            [
              ["input", { id: "ee-second-thought-toggle", type: "checkbox" }],
              ["span", { class: "what" }, ["Second Thought idle-window speculation (opt-in)"]],
              ["span", { class: "why" }, ["Read-only branches only; any write is refused. Aborted on mismatch, barge-in, vault-lock or Game Mode."]],
            ],
          ],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["Second Thought isolation"]],
              ["div", { class: "backup-actions" }, [["button", { id: "ee-second-thought-selftest-btn", type: "button", class: "quiet" }, ["Run Isolation Self-Test"]]]],
              ["span", { id: "ee-second-thought-line", class: "why", role: "status", "aria-live": "polite" }, ["Second Thought off · 0 committed side effects."]],
            ],
          ],
          [
            "div",
            { class: "row" },
            [
              ["span", { class: "what" }, ["RWKV-7 encrypted state snapshots"]],
              ["div", { class: "backup-actions" }, [["button", { id: "ee-rwkv-clear-btn", type: "button", class: "quiet" }, ["Clear Snapshots"]]]],
              ["span", { id: "ee-rwkv-line", class: "why", role: "status", "aria-live": "polite" }, ["0 snapshots · 0 plaintext bytes on disk."]],
            ],
          ],
          ["ul", { id: "ee-rwkv-snapshots-list", class: "machines", "aria-label": "Encrypted RWKV-7 state snapshots" }],
          ["ul", { id: "ee-audit-list", class: "machines", "aria-label": "Next-gen engine weight SPDX audit" }],
        ],
      ],
    ],
  ],
];
