import type { PanelNode } from "./domBuilder.ts";

export const MIND_VRAM_NODES: readonly PanelNode[] = [
  [
    "div",
    {
      "id": "vram-budget-panel",
      "class": "mcp-group"
    },
    [
      [
        "h3",
        null,
        [
          "VRAM Budget Profile (ResourceGovernor)"
        ]
      ],
      " ",
      [
        "p",
        {
          "class": "note"
        },
        [
          "Arbitrates GPU VRAM and host CPU RAM across the main LLM, vision sidecar, 3D stage, and pooled ONNX helpers (16 GB primary target, with profiles for 8 GB, 12 GB, 24 GB, 32 GB, and Enterprise 48–192 GB+)."
        ]
      ],
      " ",
      [
        "label",
        {
          "class": "row"
        },
        [
          [
            "span",
            {
              "class": "what"
            },
            [
              "VRAM budget tier"
            ]
          ],
          " ",
          [
            "select",
            {
              "id": "vram-budget-profile"
            },
            [
              [
                "option",
                {
                  "value": "auto"
                },
                [
                  "Auto (Recommended)"
                ]
              ],
              " ",
              [
                "option",
                {
                  "value": "8gb"
                },
                [
                  "8 GB (Compact — 4B Q4_K_M + CPU TTS)"
                ]
              ],
              " ",
              [
                "option",
                {
                  "value": "12gb"
                },
                [
                  "12 GB (Balanced — 9B Q4_K_M + 2B Vision)"
                ]
              ],
              " ",
              [
                "option",
                {
                  "value": "16gb"
                },
                [
                  "16 GB (Primary — 9B Q4_K_M + 2B Vision + GPU TTS)"
                ]
              ],
              " ",
              [
                "option",
                {
                  "value": "24gb"
                },
                [
                  "24 GB (High — 27B Q4_K_M + 2B Vision)"
                ]
              ],
              " ",
              [
                "option",
                {
                  "value": "32gb"
                },
                [
                  "32 GB (Workstation — 35B-A3B MoE + GPU TTS)"
                ]
              ],
              " ",
              [
                "option",
                {
                  "value": "enterprise"
                },
                [
                  "Enterprise (48–192 GB+ — 122B MoE / BYO GGUF)"
                ]
              ]
            ]
          ],
          " ",
          [
            "span",
            {
              "id": "vram-budget-badge",
              "class": "mcp-badge mcp-badge-ok"
            },
            [
              "Auto (Recommended)"
            ]
          ],
          " ",
          [
            "span",
            {
              "id": "vram-budget-summary",
              "class": "why",
              "role": "status",
              "aria-live": "polite"
            }
          ]
        ]
      ],
      " ",
      [
        "div",
        {
          "class": "row"
        },
        [
          [
            "span",
            {
              "class": "what"
            },
            [
              "Live governor & CPU RAM cap"
            ]
          ],
          " ",
          [
            "div",
            {
              "class": "backup-actions"
            },
            [
              [
                "button",
                {
                  "id": "vram-budget-refresh",
                  "type": "button",
                  "class": "quiet"
                },
                [
                  "Refresh VRAM Profile"
                ]
              ]
            ]
          ],
          " ",
          [
            "span",
            {
              "id": "vram-budget-ram-cap",
              "class": "why",
              "role": "status",
              "aria-live": "polite"
            }
          ]
        ]
      ],
      " ",
      [
        "ul",
        {
          "id": "vram-budget-warnings",
          "class": "machines",
          "aria-label": "VRAM profile warnings",
          "hidden": ""
        }
      ]
    ]
  ]
];

export const MIND_CUSTOM_HF_FORM_NODES: readonly PanelNode[] = [
  [
    "form",
    {
      "id": "custom-hf-form",
      "autocomplete": "off"
    },
    [
      [
        "label",
        {
          "class": "row"
        },
        [
          [
            "span",
            {
              "class": "what"
            },
            [
              "HuggingFace repo or URL"
            ]
          ],
          " ",
          [
            "input",
            {
              "id": "custom-hf-repo",
              "type": "text",
              "maxlength": "400",
              "placeholder": "org/model-GGUF or hf://org/repo/model-Q4_K_M.gguf",
              "autocomplete": "off"
            }
          ],
          " ",
          [
            "span",
            {
              "class": "why"
            },
            [
              "Accepts ",
              [
                "code",
                null,
                [
                  "org/repo-GGUF"
                ]
              ],
              ", ",
              [
                "code",
                null,
                [
                  "hf://org/repo/file.gguf"
                ]
              ],
              ", or ",
              [
                "code",
                null,
                [
                  "https://huggingface.co/.../resolve/main/file.gguf"
                ]
              ],
              " (strict HTTPS allowlist)."
            ]
          ]
        ]
      ],
      " ",
      [
        "label",
        {
          "class": "row"
        },
        [
          [
            "span",
            {
              "class": "what"
            },
            [
              "GGUF filename (optional)"
            ]
          ],
          " ",
          [
            "input",
            {
              "id": "custom-hf-file",
              "type": "text",
              "maxlength": "240",
              "placeholder": "model-Q4_K_M-00001-of-00004.gguf",
              "autocomplete": "off"
            }
          ]
        ]
      ],
      " ",
      [
        "label",
        {
          "class": "row"
        },
        [
          [
            "span",
            {
              "class": "what"
            },
            [
              "Quantization hint (optional)"
            ]
          ],
          " ",
          [
            "input",
            {
              "id": "custom-hf-quant",
              "type": "text",
              "maxlength": "40",
              "placeholder": "Q4_K_M",
              "autocomplete": "off"
            }
          ]
        ]
      ],
      " ",
      [
        "label",
        {
          "class": "row"
        },
        [
          [
            "span",
            {
              "class": "what"
            },
            [
              "Expected SHA-256 (optional)"
            ]
          ],
          " ",
          [
            "input",
            {
              "id": "custom-hf-sha256",
              "type": "text",
              "maxlength": "64",
              "placeholder": "64-character hex digest for primary file / shard 1",
              "autocomplete": "off"
            }
          ]
        ]
      ],
      " ",
      [
        "label",
        {
          "class": "row"
        },
        [
          [
            "span",
            {
              "class": "what"
            },
            [
              "Display label (optional)"
            ]
          ],
          " ",
          [
            "input",
            {
              "id": "custom-hf-label",
              "type": "text",
              "maxlength": "120",
              "placeholder": "My Workstation Model",
              "autocomplete": "off"
            }
          ]
        ]
      ],
      " ",
      [
        "div",
        {
          "class": "row"
        },
        [
          [
            "span",
            {
              "class": "what"
            },
            [
              "HuggingFace import"
            ]
          ],
          " ",
          [
            "div",
            {
              "class": "backup-actions"
            },
            [
              [
                "button",
                {
                  "id": "custom-hf-inspect",
                  "type": "submit",
                  "class": "quiet"
                },
                [
                  "Inspect on HuggingFace"
                ]
              ],
              " ",
              [
                "button",
                {
                  "id": "custom-hf-confirm",
                  "type": "button",
                  "disabled": ""
                },
                [
                  "Confirm & Download"
                ]
              ],
              " ",
              [
                "button",
                {
                  "id": "custom-hf-cancel",
                  "type": "button",
                  "class": "quiet",
                  "hidden": ""
                },
                [
                  "Clear Preview"
                ]
              ]
            ]
          ]
        ]
      ]
    ]
  ]
];

export const MIND_CUSTOM_AFTER_NODES: readonly PanelNode[] = [
  [
    "p",
    {
      "id": "custom-hf-progress",
      "class": "why",
      "role": "status",
      "aria-live": "polite",
      "hidden": ""
    }
  ],
  [
    "form",
    {
      "id": "custom-local-form",
      "autocomplete": "off"
    },
    [
      [
        "label",
        {
          "class": "row"
        },
        [
          [
            "span",
            {
              "class": "what"
            },
            [
              "Local .gguf file path"
            ]
          ],
          " ",
          [
            "input",
            {
              "id": "custom-local-path",
              "type": "text",
              "maxlength": "500",
              "placeholder": "/models/my-model-Q4_K_M.gguf (or shard 1 of a split GGUF)",
              "autocomplete": "off"
            }
          ]
        ]
      ],
      " ",
      [
        "label",
        {
          "class": "row"
        },
        [
          [
            "span",
            {
              "class": "what"
            },
            [
              "Local model label (optional)"
            ]
          ],
          " ",
          [
            "input",
            {
              "id": "custom-local-label",
              "type": "text",
              "maxlength": "120",
              "placeholder": "Local GGUF Brain",
              "autocomplete": "off"
            }
          ]
        ]
      ],
      " ",
      [
        "label",
        {
          "class": "row"
        },
        [
          [
            "span",
            {
              "class": "what"
            },
            [
              "Local SHA-256 (optional)"
            ]
          ],
          " ",
          [
            "input",
            {
              "id": "custom-local-sha256",
              "type": "text",
              "maxlength": "64",
              "placeholder": "Optional 64-character SHA-256 to verify before binding",
              "autocomplete": "off"
            }
          ]
        ]
      ],
      " ",
      [
        "div",
        {
          "class": "row"
        },
        [
          [
            "span",
            {
              "class": "what"
            },
            [
              "Bind local GGUF"
            ]
          ],
          " ",
          [
            "div",
            {
              "class": "backup-actions"
            },
            [
              [
                "button",
                {
                  "id": "custom-local-bind",
                  "type": "submit",
                  "class": "quiet"
                },
                [
                  "Bind Local GGUF"
                ]
              ]
            ]
          ]
        ]
      ]
    ]
  ],
  [
    "form",
    {
      "id": "custom-endpoint-form",
      "autocomplete": "off"
    },
    [
      [
        "label",
        {
          "class": "row"
        },
        [
          [
            "span",
            {
              "class": "what"
            },
            [
              "Enterprise endpoint URL"
            ]
          ],
          " ",
          [
            "input",
            {
              "id": "custom-endpoint-url",
              "type": "url",
              "maxlength": "300",
              "placeholder": "http://192.168.1.50:8080/v1 or https://llm.corp.example/v1",
              "autocomplete": "off"
            }
          ],
          " ",
          [
            "span",
            {
              "id": "custom-endpoint-locality-badge",
              "class": "mcp-badge mcp-badge-off"
            },
            [
              "Locality preview"
            ]
          ],
          " ",
          [
            "span",
            {
              "id": "custom-endpoint-locality-note",
              "class": "why"
            }
          ]
        ]
      ],
      " ",
      [
        "label",
        {
          "class": "row"
        },
        [
          [
            "span",
            {
              "class": "what"
            },
            [
              "Remote model name"
            ]
          ],
          " ",
          [
            "input",
            {
              "id": "custom-endpoint-model",
              "type": "text",
              "maxlength": "200",
              "placeholder": "Qwen/Qwen3-32B",
              "autocomplete": "off"
            }
          ]
        ]
      ],
      " ",
      [
        "label",
        {
          "class": "row"
        },
        [
          [
            "span",
            {
              "class": "what"
            },
            [
              "Endpoint label (optional)"
            ]
          ],
          " ",
          [
            "input",
            {
              "id": "custom-endpoint-label",
              "type": "text",
              "maxlength": "120",
              "placeholder": "Workstation vLLM Server",
              "autocomplete": "off"
            }
          ]
        ]
      ],
      " ",
      [
        "label",
        {
          "class": "row"
        },
        [
          [
            "span",
            {
              "class": "what"
            },
            [
              "API key env var name (optional)"
            ]
          ],
          " ",
          [
            "input",
            {
              "id": "custom-endpoint-api-key-env",
              "type": "text",
              "maxlength": "64",
              "placeholder": "VLLM_API_KEY (env var name only — never a raw secret)",
              "autocomplete": "off"
            }
          ],
          " ",
          [
            "span",
            {
              "class": "why"
            },
            [
              "Only the environment variable name is recorded; secret values are never stored or displayed in Settings."
            ]
          ]
        ]
      ],
      " ",
      [
        "div",
        {
          "class": "row"
        },
        [
          [
            "span",
            {
              "class": "what"
            },
            [
              "Bind enterprise endpoint"
            ]
          ],
          " ",
          [
            "div",
            {
              "class": "backup-actions"
            },
            [
              [
                "button",
                {
                  "id": "custom-endpoint-bind",
                  "type": "submit",
                  "class": "quiet"
                },
                [
                  "Bind Enterprise Endpoint"
                ]
              ]
            ]
          ]
        ]
      ]
    ]
  ],
  [
    "div",
    {
      "class": "row"
    },
    [
      [
        "span",
        {
          "class": "what"
        },
        [
          "Installed custom models"
        ]
      ],
      " ",
      [
        "div",
        {
          "class": "backup-actions"
        },
        [
          [
            "button",
            {
              "id": "custom-models-refresh",
              "type": "button",
              "class": "quiet"
            },
            [
              "Refresh Custom Models"
            ]
          ]
        ]
      ]
    ]
  ],
  [
    "ul",
    {
      "id": "custom-models-list",
      "class": "machines",
      "aria-label": "Installed custom brain models"
    }
  ]
];

export const MIND_LANGUAGE_NODES: readonly PanelNode[] = [
  [
    "label",
    {
      "class": "row"
    },
    [
      [
        "span",
        {
          "class": "what"
        },
        [
          "Language"
        ]
      ],
      " ",
      [
        "select",
        {
          "id": "language"
        }
      ]
    ]
  ],
  [
    "label",
    {
      "class": "row advanced-only"
    },
    [
      [
        "span",
        {
          "class": "what"
        },
        [
          "Thinking before she answers"
        ]
      ],
      " ",
      [
        "select",
        {
          "id": "thinkingTokens"
        },
        [
          [
            "option",
            {
              "value": "0"
            },
            [
              "None: answer at once"
            ]
          ],
          " ",
          [
            "option",
            {
              "value": "128"
            },
            [
              "A moment"
            ]
          ],
          " ",
          [
            "option",
            {
              "value": "256"
            },
            [
              "A while (usual)"
            ]
          ],
          " ",
          [
            "option",
            {
              "value": "512"
            },
            [
              "Longer, for hard questions"
            ]
          ]
        ]
      ]
    ]
  ],
  [
    "label",
    {
      "class": "row"
    },
    [
      [
        "span",
        {
          "class": "what"
        },
        [
          "Falls asleep after"
        ]
      ],
      " ",
      [
        "select",
        {
          "id": "idleUnloadMinutes"
        },
        [
          [
            "option",
            {
              "value": "2"
            },
            [
              "2 quiet minutes"
            ]
          ],
          " ",
          [
            "option",
            {
              "value": "5"
            },
            [
              "5 quiet minutes"
            ]
          ],
          " ",
          [
            "option",
            {
              "value": "10"
            },
            [
              "10 quiet minutes (usual)"
            ]
          ],
          " ",
          [
            "option",
            {
              "value": "30"
            },
            [
              "30 quiet minutes"
            ]
          ],
          " ",
          [
            "option",
            {
              "value": "0"
            },
            [
              "Never: keep the graphics memory"
            ]
          ]
        ]
      ],
      " ",
      [
        "span",
        {
          "class": "why"
        },
        [
          "Asleep, she hands her graphics memory back. She wakes in a few seconds."
        ]
      ]
    ]
  ]
];

