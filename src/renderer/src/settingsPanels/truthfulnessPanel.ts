import type { PanelNode } from "./domBuilder.ts";

/**
 * Modular DOM tree for Phase v7.3 Settings *Truthfulness & Calibration*
 * (`src/renderer/src/settingsPanels/truthfulnessPanel.ts`).
 * Built strictly via `PanelNode` / `document.createElement` and `textContent` (zero `innerHTML`).
 */
export const TRUTHFULNESS_NODES: readonly PanelNode[] = [
  [
    "div",
    {
      id: "truthfulness-calibration-root",
      class: "mcp-group",
      "data-panel": "truthfulness-calibration",
    },
    [
      ["h3", null, ["Truthfulness & Calibration — CPU ONNX Span Verifier, Conformal α & Anti-Sycophancy"]],
      [
        "p",
        { class: "note" },
        [
          "Verifies completion claims locally with pinned nli-deberta-v3-xsmall-ONNX (Apache-2.0, symlink-safe openNoFollow + SHA-256), single-pass split-conformal abstention (α=0.05, ≤ 3% abstention inflation ceiling), non-receipt anti-sycophancy stance policy, and prefix GBNF mood-tag grammar.",
        ],
      ],
      [
        "div",
        { class: "backup-actions" },
        [
          [
            "span",
            { id: "truthfulness-onnx-badge", class: "mcp-badge mcp-badge-off" },
            ["CPU ONNX Verifier: Standby"],
          ],
          [
            "span",
            { id: "truthfulness-onnx-latency-badge", class: "mcp-badge mcp-badge-off" },
            ["p95 CPU: — ms · RAM: — MB"],
          ],
          [
            "button",
            { id: "truthfulness-refresh-btn", type: "button", class: "quiet" },
            ["Refresh Calibration"],
          ],
        ],
      ],
      [
        "div",
        { class: "mcp-card" },
        [
          [
            "label",
            { class: "row switch", for: "truthfulness-onnx-toggle" },
            [
              [
                "input",
                {
                  id: "truthfulness-onnx-toggle",
                  type: "checkbox",
                  checked: "",
                },
              ],
              ["span", { class: "what" }, ["Local CPU ONNX span verifier (nli-deberta-v3-xsmall-ONNX)"]],
              [
                "span",
                { class: "why" },
                [
                  "Verifies action/completion spans against real tool receipts offline (< 150 MB RAM, ≤ 25 ms p95, zero cold-boot downloads).",
                ],
              ],
            ],
          ],
          [
            "label",
            { class: "row switch", for: "truthfulness-singlepass-toggle" },
            [
              [
                "input",
                {
                  id: "truthfulness-singlepass-toggle",
                  type: "checkbox",
                  checked: "",
                },
              ],
              ["span", { class: "what" }, ["Single-pass split-conformal abstention (voice-safe)"]],
              [
                "span",
                { class: "why" },
                [
                  "Scores primary-pass token logprob margins with zero extra voice samples while honoring the false-abstention inflation ceiling.",
                ],
              ],
            ],
          ],
          [
            "label",
            { class: "row", for: "truthfulness-alpha-slider" },
            [
              ["span", { class: "what" }, ["Conformal risk target (α)"]],
              [
                "input",
                {
                  id: "truthfulness-alpha-slider",
                  type: "range",
                  min: "0.01",
                  max: "0.25",
                  step: "0.01",
                  value: "0.05",
                },
              ],
              [
                "output",
                { id: "truthfulness-alpha-value", for: "truthfulness-alpha-slider" },
                ["0.05"],
              ],
              [
                "span",
                { class: "why" },
                ["Default α = 0.05 targets ≥ 95% verified factual coverage in Strict Verified Mode."],
              ],
            ],
          ],
          [
            "label",
            { class: "row", for: "truthfulness-inflation-slider" },
            [
              ["span", { class: "what" }, ["Abstention inflation guard ceiling"]],
              [
                "input",
                {
                  id: "truthfulness-inflation-slider",
                  type: "range",
                  min: "0.01",
                  max: "0.10",
                  step: "0.01",
                  value: "0.03",
                },
              ],
              [
                "output",
                { id: "truthfulness-inflation-value", for: "truthfulness-inflation-slider" },
                ["3%"],
              ],
              [
                "span",
                { class: "why" },
                ["Caps false-abstention increase on known facts at ≤ 3% so helpfulness never collapses."],
              ],
            ],
          ],
          [
            "label",
            { class: "row", for: "truthfulness-antisyc-select" },
            [
              ["span", { class: "what" }, ["Anti-sycophancy stance mode"]],
              [
                "select",
                { id: "truthfulness-antisyc-select" },
                [
                  ["option", { value: "balanced" }, ["Balanced (Hold facts & push back kindly)"]],
                  ["option", { value: "strict" }, ["Strict (Hold stance on all leading pressure)"]],
                  ["option", { value: "off" }, ["Off (Receipts only)"]],
                ],
              ],
              [
                "span",
                { class: "why" },
                [
                  "Holds honest factual, security, and interpersonal stances under unsupported pressure while allowing grounded corrections.",
                ],
              ],
            ],
          ],
          [
            "label",
            { class: "row switch", for: "truthfulness-gbnf-toggle" },
            [
              [
                "input",
                {
                  id: "truthfulness-gbnf-toggle",
                  type: "checkbox",
                  checked: "",
                },
              ],
              ["span", { class: "what" }, ["Prefix GBNF mood-tag grammar & deterministic voice formatter"]],
              [
                "span",
                { class: "why" },
                [
                  "Enforces exactly one leading mood tag from Astra's closed enum, keeps prose unconstrained, and preserves byte-identical default prompts.",
                ],
              ],
            ],
          ],
          [
            "label",
            { class: "row", for: "safety-whitebox-probe-mode" },
            [
              ["span", { class: "what" }, ["White-box quantized probe & Top-K SAE advisory escalation"]],
              [
                "select",
                { id: "safety-whitebox-probe-mode" },
                [
                  [
                    "option",
                    { value: "advisory_escalate" },
                    ["Advisory Escalate (Tier-2 verifier + Turn X-Ray; never censors chat)"],
                  ],
                  [
                    "option",
                    { value: "diagnostic_only" },
                    ["Diagnostic Only (Record Turn X-Ray telemetry without escalation)"],
                  ],
                  ["option", { value: "off" }, ["Off"]],
                ],
              ],
              [
                "span",
                { id: "safety-whitebox-probe-badge", class: "mcp-badge mcp-badge-off" },
                ["White-Box Probes: Advisory Standby"],
              ],
              [
                "span",
                { id: "safety-whitebox-probe-status", class: "why" },
                [
                  "Calibrated on quantized GGUF residual activations (l_out-{k}); auto-demotes to diagnostic_only if AUROC drift >= 0.02 or benign FPR > 0.5%.",
                ],
              ],
            ],
          ],
          [
            "p",
            {
              id: "truthfulness-status-line",
              class: "why",
              role: "status",
              "aria-live": "polite",
            },
            ["Truthfulness & Calibration ready."],
          ],
        ],
      ],
    ],
  ],
];
