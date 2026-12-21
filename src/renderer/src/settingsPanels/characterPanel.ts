import type { PanelNode } from "./domBuilder.ts";

export const CHARACTER_TOP_NODES: readonly PanelNode[] = [
  [
    "p",
    {
      "class": "note"
    },
    [
      "Customize how your companion addresses you, bind an avatar ",
      [
        "code",
        null,
        [
          ".bundle"
        ]
      ],
      " (model, persona, and voice together), or import a Character Card (",
      [
        "code",
        null,
        [
          ".json"
        ]
      ],
      " or ",
      [
        "code",
        null,
        [
          ".png"
        ]
      ],
      "). All card text is sanitized locally so prompt tags cannot hijack tools."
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
          "Active profile"
        ]
      ],
      " ",
      [
        "span",
        {
          "id": "char-source",
          "class": "mcp-badge mcp-badge-off"
        },
        [
          "Built-in Astra Navi"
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
          "How she calls you"
        ]
      ],
      " ",
      [
        "input",
        {
          "id": "char-userAddress",
          "type": "text",
          "maxlength": "40",
          "placeholder": "Captain (leave blank for no fixed title)",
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
          "Defaults to \"Captain\". Set your name, a nickname, or leave it blank to drop the title."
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
          "Companion name"
        ]
      ],
      " ",
      [
        "input",
        {
          "id": "char-displayName",
          "type": "text",
          "maxlength": "40",
          "placeholder": "Astra Navi",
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
          "Leave blank for built-in Astra Navi."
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
          "id": "char-thirdPerson",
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
          "Refers to herself by name instead of \"I\""
        ]
      ],
      " ",
      [
        "span",
        {
          "class": "why"
        },
        [
          "Turn off for standard first-person speech (\"I\") when using imported persona cards."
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
          "Greeting style"
        ]
      ],
      " ",
      [
        "input",
        {
          "id": "char-greetingStyle",
          "type": "text",
          "maxlength": "160",
          "placeholder": "Warm and concise",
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
          "Short hint for how she opens a conversation."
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
          "Personality traits"
        ]
      ],
      " ",
      [
        "textarea",
        {
          "id": "char-traits",
          "rows": "2",
          "placeholder": "Dry humor, calm under pressure, loves astronomy"
        }
      ],
      " ",
      [
        "span",
        {
          "class": "why"
        },
        [
          "Up to 8 traits, separated by commas or new lines."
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
          "Character background"
        ]
      ],
      " ",
      [
        "textarea",
        {
          "id": "char-bio",
          "rows": "3",
          "maxlength": "800",
          "placeholder": "Optional short bio, role, or backstory (max 800 characters)."
        }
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
          "Agency & collaboration mode"
        ]
      ],
      " ",
      [
        "select",
        {
          "id": "companion-agencyMode"
        },
        [
          [
            "option",
            {
              "value": "delegate"
            },
            [
              "Delegate — execute multi-step work end-to-end"
            ]
          ],
          [
            "option",
            {
              "value": "copilot"
            },
            [
              "Co-Pilot (default) — collaborate and keep you in the loop"
            ]
          ],
          [
            "option",
            {
              "value": "socratic_mentor"
            },
            [
              "Socratic Mentor — guided hints with fading scaffolding"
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
          "Controls how much scaffolding Astra uses. Tracks cognitive-offloading vs. unaided accuracy locally only (0 outbound telemetry)."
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
          "Cards & bundles"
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
              "id": "char-import-card",
              "type": "button"
            },
            [
              "Import Persona Card (.json / .png)"
            ]
          ],
          " ",
          [
            "button",
            {
              "id": "char-load-bundle",
              "type": "button",
              "class": "quiet"
            },
            [
              "Load Character Bundle (.bundle)"
            ]
          ],
          " ",
          [
            "button",
            {
              "id": "char-reset",
              "type": "button",
              "class": "danger"
            },
            [
              "Reset to Default Astra"
            ]
          ]
        ]
      ],
      " ",
      [
        "span",
        {
          "id": "char-status",
          "class": "why",
          "role": "status",
          "aria-live": "polite"
        }
      ]
    ]
  ]
];

export const CHARACTER_BOTTOM_NODES: readonly PanelNode[] = [
  [
    "div",
    {
      "id": "char-imported",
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
          "Imported persona (not in use)"
        ]
      ],
      " ",
      [
        "div",
        null,
        [
          [
            "span",
            {
              "class": "why"
            },
            [
              "Read from another agent's SOUL.md. None of it is in use. To use any of it, type it into the fields above yourself."
            ]
          ],
          " ",
          [
            "pre",
            {
              "id": "char-imported-text",
              "class": "why"
            }
          ],
          " ",
          [
            "button",
            {
              "id": "char-imported-discard",
              "type": "button",
              "class": "quiet"
            },
            [
              "Discard"
            ]
          ]
        ]
      ]
    ]
  ],
  [
    "h3",
    null,
    [
      "Import from OpenClaw / Hermes (user-initiated only)"
    ]
  ],
  [
    "p",
    {
      "id": "migration-note",
      "class": "note"
    },
    [
      "Astra Navi never scans third-party agent folders automatically. Run an explicit preview or import below. The import here brings in skills only, quarantined as untrusted local-only data that never overrides safety rules. A persona or memories come in only when asked for from the command line (",
      [
        "code",
        null,
        [
          "astra import --apply-soul --apply-memories"
        ]
      ],
      "): the persona is held for you to read and is never put to use, and the memories are kept as untrusted notes."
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
          "Source ecosystem"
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
              "id": "migration-from",
              "aria-label": "Migration source ecosystem"
            },
            [
              [
                "option",
                {
                  "value": "openclaw"
                },
                [
                  "OpenClaw (~/.openclaw)"
                ]
              ],
              " ",
              [
                "option",
                {
                  "value": "hermes"
                },
                [
                  "Hermes (~/.hermes)"
                ]
              ]
            ]
          ],
          " ",
          [
            "input",
            {
              "id": "migration-source-dir",
              "type": "text",
              "placeholder": "Optional custom source folder",
              "autocomplete": "off"
            }
          ],
          " ",
          [
            "button",
            {
              "id": "migration-preview-btn",
              "type": "button",
              "class": "quiet"
            },
            [
              "Preview (Dry Run)"
            ]
          ],
          " ",
          [
            "button",
            {
              "id": "migration-apply-btn",
              "type": "button"
            },
            [
              "Import Skills & Stage"
            ]
          ]
        ]
      ],
      " ",
      [
        "span",
        {
          "id": "migration-status",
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
      "class": "row"
    },
    [
      [
        "span",
        {
          "class": "what"
        },
        [
          "Discovered SKILL.md"
        ]
      ],
      " ",
      [
        "ul",
        {
          "id": "skills-list",
          "class": "machines"
        }
      ]
    ]
  ]
];

