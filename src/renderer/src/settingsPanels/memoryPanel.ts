import type { PanelNode } from "./domBuilder.ts";

export const MEMORY_TOP_NODES: readonly PanelNode[] = [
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
          "Stored notes"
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
            "span",
            {
              "id": "notes",
              "class": "why"
            }
          ],
          " ",
          [
            "button",
            {
              "type": "button",
              "class": "quiet",
              "data-open": "learned"
            },
            [
              "Export Markdown"
            ]
          ]
        ]
      ],
      " ",
      [
        "span",
        {
          "id": "memory-ownership-path",
          "class": "why mcp-target"
        }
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
          "Recall model"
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
            "span",
            {
              "id": "recall-model-status",
              "class": "why",
              "role": "status",
              "aria-live": "polite"
            }
          ],
          " ",
          [
            "button",
            {
              "id": "recall-model-download",
              "type": "button",
              "class": "quiet",
              "hidden": ""
            },
            [
              "Download recall model (about 135 MB from Hugging Face)"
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
          "Filter & search"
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
            "input",
            {
              "id": "memory-search",
              "type": "search",
              "placeholder": "Search memories, topics, skills, or IDs…",
              "autocomplete": "off"
            }
          ],
          " ",
          [
            "select",
            {
              "id": "memory-filter-kind",
              "aria-label": "Filter memories by kind"
            },
            [
              [
                "option",
                {
                  "value": "all"
                },
                [
                  "All kinds"
                ]
              ],
              " ",
              [
                "option",
                {
                  "value": "pinned"
                },
                [
                  "Pinned only"
                ]
              ],
              " ",
              [
                "option",
                {
                  "value": "review"
                },
                [
                  "Needs your review"
                ]
              ],
              " ",
              [
                "option",
                {
                  "value": "profile"
                },
                [
                  "Profile"
                ]
              ],
              " ",
              [
                "option",
                {
                  "value": "preference"
                },
                [
                  "Preference"
                ]
              ],
              " ",
              [
                "option",
                {
                  "value": "project"
                },
                [
                  "Project"
                ]
              ],
              " ",
              [
                "option",
                {
                  "value": "fact"
                },
                [
                  "Fact"
                ]
              ],
              " ",
              [
                "option",
                {
                  "value": "topic"
                },
                [
                  "Topic"
                ]
              ],
              " ",
              [
                "option",
                {
                  "value": "skill"
                },
                [
                  "Skill"
                ]
              ],
              " ",
              [
                "option",
                {
                  "value": "episode"
                },
                [
                  "Episode"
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
      "id": "memory-add-form",
      "class": "machine-form",
      "autocomplete": "off"
    },
    [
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
              "Add a note directly"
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
                "select",
                {
                  "id": "memory-add-kind",
                  "aria-label": "New memory kind"
                },
                [
                  [
                    "option",
                    {
                      "value": "fact"
                    },
                    [
                      "Fact"
                    ]
                  ],
                  " ",
                  [
                    "option",
                    {
                      "value": "preference"
                    },
                    [
                      "Preference"
                    ]
                  ],
                  " ",
                  [
                    "option",
                    {
                      "value": "profile"
                    },
                    [
                      "Profile"
                    ]
                  ],
                  " ",
                  [
                    "option",
                    {
                      "value": "project"
                    },
                    [
                      "Project"
                    ]
                  ],
                  " ",
                  [
                    "option",
                    {
                      "value": "episode"
                    },
                    [
                      "Episode"
                    ]
                  ]
                ]
              ],
              " ",
              [
                "input",
                {
                  "id": "memory-add-text",
                  "type": "text",
                  "maxlength": "400",
                  "placeholder": "e.g. I prefer metric units and concise bullet points"
                }
              ],
              " ",
              [
                "label",
                {
                  "class": "machine-look"
                },
                [
                  [
                    "input",
                    {
                      "id": "memory-add-pin",
                      "type": "checkbox"
                    }
                  ],
                  " ",
                  [
                    "span",
                    null,
                    [
                      "Pin"
                    ]
                  ]
                ]
              ],
              " ",
              [
                "button",
                {
                  "id": "memory-add-submit",
                  "type": "submit"
                },
                [
                  "Save note"
                ]
              ]
            ]
          ],
          " ",
          [
            "span",
            {
              "id": "memory-status",
              "class": "why",
              "role": "status",
              "aria-live": "polite"
            }
          ]
        ]
      ]
    ]
  ],
  [
    "ul",
    {
      "id": "memory-list",
      "class": "machines"
    }
  ],
  [
    "div",
    {
      "id": "memory-set-aside-block",
      "hidden": ""
    },
    [
      [
        "h3",
        null,
        [
          "Set aside"
        ]
      ],
      " ",
      [
        "p",
        {
          "class": "note"
        },
        [
          "Notes idle dreaming merged or replaced, and notes you set aside when you kept another. They are kept for 30 days, then forgotten. Restore brings one back as it was."
        ]
      ],
      " ",
      [
        "ul",
        {
          "id": "memory-set-aside",
          "class": "machines"
        }
      ]
    ]
  ],
  [
    "label",
    {
      "class": "row switch"
    },
    [
      [
        "input",
        {
          "id": "keepConversations",
          "type": "checkbox"
        }
      ],
      " ",
      [
        "span",
        {
          "class": "what"
        },
        [
          "Keep past conversations"
        ]
      ],
      " ",
      [
        "span",
        {
          "id": "exchanges",
          "class": "why"
        }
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
          "Past conversations"
        ]
      ],
      " ",
      [
        "button",
        {
          "id": "forget",
          "type": "button",
          "class": "danger"
        },
        [
          "Forget them all…"
        ]
      ]
    ]
  ]
];

export const MEMORY_BOTTOM_NODES: readonly PanelNode[] = [
  [
    "h3",
    null,
    [
      "Memory connectors (Off by default)"
    ]
  ],
  [
    "p",
    {
      "class": "note"
    },
    [
      "Every connector starts disabled and requires your explicit per-connector scope confirmation. Connector data is treated as untrusted, stays local-only (never uploaded to cloud models or added automatically to the system prompt), and Screen Timeline stays in RAM only."
    ]
  ],
  [
    "div",
    {
      "id": "connector-scope-prompt",
      "class": "banner",
      "role": "dialog",
      "aria-label": "Connector scope confirmation",
      "hidden": ""
    },
    [
      [
        "strong",
        {
          "id": "connector-scope-title"
        }
      ],
      " ",
      [
        "p",
        {
          "id": "connector-scope-summary",
          "class": "why"
        }
      ],
      " ",
      [
        "p",
        {
          "id": "connector-scope-inputs",
          "class": "why"
        }
      ],
      " ",
      [
        "p",
        {
          "id": "connector-scope-notice",
          "class": "why"
        }
      ],
      " ",
      [
        "div",
        {
          "id": "connector-scope-sources-row",
          "class": "row"
        },
        [
          [
            "span",
            {
              "class": "what"
            },
            [
              "Local export paths (comma or newline separated)"
            ]
          ],
          " ",
          [
            "textarea",
            {
              "id": "connector-scope-sources",
              "rows": "2",
              "placeholder": "/path/to/export.eml"
            }
          ]
        ]
      ],
      " ",
      [
        "label",
        {
          "class": "row switch"
        },
        [
          [
            "input",
            {
              "id": "connector-scope-confirm-check",
              "type": "checkbox"
            }
          ],
          " ",
          [
            "span",
            {
              "class": "what"
            },
            [
              "I understand this scope and want to enable this connector"
            ]
          ]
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
              "id": "connector-scope-confirm-btn",
              "type": "button"
            },
            [
              "Confirm & Enable"
            ]
          ],
          " ",
          [
            "button",
            {
              "id": "connector-scope-cancel-btn",
              "type": "button",
              "class": "quiet"
            },
            [
              "Cancel"
            ]
          ]
        ]
      ]
    ]
  ],
  [
    "p",
    {
      "id": "connectors-status",
      "class": "why",
      "role": "status",
      "aria-live": "polite"
    }
  ],
  [
    "ul",
    {
      "id": "connectors-list",
      "class": "machines"
    }
  ],
  [
    "h3",
    null,
    [
      "Idle dreaming (Off by default)"
    ]
  ],
  [
    "p",
    {
      "class": "note"
    },
    [
      "Consolidates verified local notes while you are away using local embeddings only — never cloud models. Automatically defers when a game is running, GPU VRAM is yielded, GPU temperature exceeds 72°C, or the PC is on battery power."
    ]
  ],
  [
    "label",
    {
      "class": "row switch"
    },
    [
      [
        "input",
        {
          "id": "nightlyHygiene",
          "type": "checkbox"
        }
      ],
      " ",
      [
        "span",
        {
          "class": "what"
        },
        [
          "Enable idle memory dreaming"
        ]
      ],
      " ",
      [
        "span",
        {
          "id": "dreaming-status",
          "class": "why",
          "role": "status",
          "aria-live": "polite"
        },
        [
          "Off · local-only"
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
          "Manual dreaming check"
        ]
      ],
      " ",
      [
        "button",
        {
          "id": "dreaming-run-btn",
          "type": "button",
          "class": "quiet"
        },
        [
          "Run Dreaming Check"
        ]
      ]
    ]
  ],
  [
    "div",
    {
      "id": "dreaming-journal-root",
      "class": "cc-mount-anchor",
      "data-mount-owner": "p5-dreaming-trust"
    }
  ],
  [
    "div",
    {
      "id": "autobiographical-memory-root",
      "class": "cc-mount-anchor",
      "data-mount-owner": "roadmap-v3-memory"
    }
  ],
  [
    "h3",
    null,
    [
      "Encrypted LAN Sync (Off by default)"
    ]
  ],
  [
    "p",
    {
      "class": "note"
    },
    [
      "End-to-end encrypted memory sync directly between devices on your local network or Tailscale (per-pair X25519 keys, Ed25519-signed device IDs, no relay). Sync stays uninitialized until you turn on the ",
      [
        "code",
        null,
        [
          "/sync"
        ]
      ],
      " listener or pair a device."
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
          "Peer sync status"
        ]
      ],
      " ",
      [
        "span",
        {
          "id": "sync-summary-status",
          "class": "why",
          "role": "status",
          "aria-live": "polite"
        },
        [
          "Lazy (not initialized) · 0 paired peer(s) · /sync listener off by default"
        ]
      ]
    ]
  ],
  [
    "div",
    {
      "id": "sync-local-identity-row",
      "class": "row",
      "hidden": ""
    },
    [
      [
        "span",
        {
          "class": "what"
        },
        [
          "This device's sync identity"
        ]
      ],
      " ",
      [
        "span",
        {
          "class": "why"
        },
        [
          "Device ID: ",
          [
            "code",
            {
              "id": "sync-local-node-id"
            }
          ],
          " · Ed25519 fingerprint: ",
          [
            "code",
            {
              "id": "sync-local-fingerprint",
              "class": "sync-fingerprint"
            }
          ]
        ]
      ]
    ]
  ],
  [
    "label",
    {
      "class": "row switch"
    },
    [
      [
        "input",
        {
          "id": "sync-listener-enabled",
          "type": "checkbox"
        }
      ],
      " ",
      [
        "span",
        {
          "class": "what"
        },
        [
          "Enable inbound /sync listener"
        ]
      ],
      " ",
      [
        "span",
        {
          "id": "sync-listener-status",
          "class": "why",
          "role": "status",
          "aria-live": "polite"
        },
        [
          "Off by default"
        ]
      ]
    ]
  ],
  [
    "label",
    {
      "class": "row switch"
    },
    [
      [
        "input",
        {
          "id": "sync-listener-lan",
          "type": "checkbox"
        }
      ],
      " ",
      [
        "span",
        {
          "class": "what"
        },
        [
          "Allow private LAN / Tailscale connections for /sync"
        ]
      ],
      " ",
      [
        "span",
        {
          "class": "why"
        },
        [
          "Required before binding ",
          [
            "code",
            null,
            [
              "/sync"
            ]
          ],
          " to a private LAN or Tailscale IP (loopback ",
          [
            "code",
            null,
            [
              "127.0.0.1"
            ]
          ],
          " is used by default)."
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
          "Sync listener bind"
        ]
      ],
      " ",
      [
        "div",
        {
          "class": "sync-bind-inputs"
        },
        [
          [
            "input",
            {
              "id": "sync-listener-host",
              "type": "text",
              "maxlength": "120",
              "value": "127.0.0.1",
              "aria-label": "Sync listener bind host"
            }
          ],
          " ",
          [
            "input",
            {
              "id": "sync-listener-port",
              "type": "number",
              "min": "0",
              "max": "65535",
              "value": "47825",
              "aria-label": "Sync listener bind port"
            }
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
          "Pairing & manual sync"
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
              "id": "sync-pair-begin-btn",
              "type": "button"
            },
            [
              "Generate pairing code"
            ]
          ],
          " ",
          [
            "button",
            {
              "id": "sync-run-now-btn",
              "type": "button",
              "class": "quiet",
              "disabled": ""
            },
            [
              "Sync now"
            ]
          ],
          " ",
          [
            "button",
            {
              "id": "sync-pair-refresh-btn",
              "type": "button",
              "class": "quiet"
            },
            [
              "Refresh"
            ]
          ]
        ]
      ],
      " ",
      [
        "span",
        {
          "id": "sync-action-status",
          "class": "why",
          "role": "status",
          "aria-live": "polite"
        }
      ]
    ]
  ],
  [
    "div",
    {
      "id": "sync-pair-code-banner",
      "class": "sync-banner",
      "role": "status",
      "hidden": ""
    },
    [
      [
        "strong",
        null,
        [
          "One-time pairing code (show on this device, enter on the other)"
        ]
      ],
      " ",
      [
        "div",
        null,
        [
          [
            "code",
            {
              "id": "sync-pair-code-value",
              "class": "sync-code-display"
            }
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
          "URL: ",
          [
            "code",
            {
              "id": "sync-pair-code-endpoint"
            }
          ],
          " · This device's Ed25519 fingerprint: ",
          [
            "code",
            {
              "id": "sync-pair-code-fingerprint",
              "class": "sync-fingerprint"
            }
          ]
        ]
      ],
      " ",
      [
        "span",
        {
          "id": "sync-pair-code-expires",
          "class": "why"
        }
      ],
      " ",
      [
        "span",
        {
          "id": "sync-pair-code-attempts",
          "class": "why",
          "hidden": ""
        }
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
              "id": "sync-pair-code-copy",
              "type": "button",
              "class": "quiet"
            },
            [
              "Copy URL & code"
            ]
          ],
          " ",
          [
            "button",
            {
              "id": "sync-pair-cancel-btn",
              "type": "button",
              "class": "quiet"
            },
            [
              "Cancel code"
            ]
          ]
        ]
      ]
    ]
  ],
  [
    "div",
    {
      "id": "sync-pending-incoming-banner",
      "class": "sync-banner sync-banner-confirm",
      "role": "dialog",
      "aria-label": "Confirm incoming sync device",
      "hidden": ""
    },
    [
      [
        "strong",
        null,
        [
          "Incoming device wants to pair"
        ]
      ],
      " ",
      [
        "span",
        {
          "class": "why"
        },
        [
          "Device: ",
          [
            "strong",
            {
              "id": "sync-incoming-peer"
            }
          ],
          " · Ed25519 fingerprint: ",
          [
            "code",
            {
              "id": "sync-incoming-fingerprint",
              "class": "sync-fingerprint"
            }
          ]
        ]
      ],
      " ",
      [
        "span",
        {
          "id": "sync-incoming-note",
          "class": "why"
        }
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
              "id": "sync-incoming-confirm-btn",
              "type": "button"
            },
            [
              "Confirm pairing"
            ]
          ],
          " ",
          [
            "button",
            {
              "id": "sync-incoming-reject-btn",
              "type": "button",
              "class": "danger"
            },
            [
              "Reject"
            ]
          ]
        ]
      ]
    ]
  ],
  [
    "form",
    {
      "id": "sync-pair-join-form",
      "class": "machine-form",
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
              "Pair with another device's /sync URL"
            ]
          ],
          " ",
          [
            "input",
            {
              "id": "sync-join-endpoint",
              "type": "text",
              "maxlength": "240",
              "placeholder": "http://192.168.1.20:47825"
            }
          ],
          " ",
          [
            "span",
            {
              "class": "why"
            },
            [
              "Loopback, private LAN, or Tailscale ",
              [
                "code",
                null,
                [
                  "http://"
                ]
              ],
              " / ",
              [
                "code",
                null,
                [
                  "https://"
                ]
              ],
              " address shown on the other device."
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
              "One-time pairing code"
            ]
          ],
          " ",
          [
            "input",
            {
              "id": "sync-join-code",
              "type": "text",
              "maxlength": "24",
              "placeholder": "XXXX-XXXX-XXXX"
            }
          ],
          " ",
          [
            "span",
            {
              "class": "why"
            },
            [
              "12-character code shown on the other device (dashes and letter case are optional)."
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
              "Name for this device (optional)"
            ]
          ],
          " ",
          [
            "input",
            {
              "id": "sync-join-label",
              "type": "text",
              "maxlength": "80",
              "placeholder": "Laptop"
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
            }
          ],
          " ",
          [
            "button",
            {
              "id": "sync-join-submit-btn",
              "type": "submit"
            },
            [
              "Connect & verify"
            ]
          ],
          " ",
          [
            "span",
            {
              "id": "sync-join-status",
              "class": "why",
              "role": "status",
              "aria-live": "polite"
            }
          ]
        ]
      ]
    ]
  ],
  [
    "div",
    {
      "id": "sync-pending-outgoing-banner",
      "class": "sync-banner sync-banner-confirm",
      "role": "dialog",
      "aria-label": "Confirm remote sync device fingerprint",
      "hidden": ""
    },
    [
      [
        "strong",
        null,
        [
          "Verify the other device before pairing"
        ]
      ],
      " ",
      [
        "span",
        {
          "class": "why"
        },
        [
          "Device: ",
          [
            "strong",
            {
              "id": "sync-outgoing-peer"
            }
          ],
          " (",
          [
            "code",
            {
              "id": "sync-outgoing-endpoint"
            }
          ],
          ") · Ed25519 fingerprint: ",
          [
            "code",
            {
              "id": "sync-outgoing-fingerprint",
              "class": "sync-fingerprint"
            }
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
          "Confirm only if this Ed25519 fingerprint matches what is shown on the other device."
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
              "id": "sync-outgoing-confirm-btn",
              "type": "button"
            },
            [
              "Confirm & pair"
            ]
          ],
          " ",
          [
            "button",
            {
              "id": "sync-outgoing-cancel-btn",
              "type": "button",
              "class": "danger"
            },
            [
              "Reject / Cancel"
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
          "Paired devices"
        ]
      ],
      " ",
      [
        "span",
        {
          "class": "why"
        },
        [
          "Paired devices exchange encrypted memory & episode updates directly. Unpairing revokes the device's pinned keys immediately."
        ]
      ]
    ]
  ],
  [
    "ul",
    {
      "id": "sync-peers-list",
      "class": "machines"
    }
  ],
  [
    "p",
    {
      "class": "note"
    },
    [
      "You can also pair from a terminal with ",
      [
        "code",
        null,
        [
          "astra sync pair-code"
        ]
      ],
      " and ",
      [
        "code",
        null,
        [
          "astra sync pair"
        ]
      ],
      "."
    ]
  ]
];

