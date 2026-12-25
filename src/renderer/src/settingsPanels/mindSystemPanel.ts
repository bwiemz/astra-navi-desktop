import type { PanelNode } from "./domBuilder.ts";

export const MIND_TACTICAL_SYSTEM_NODES: readonly PanelNode[] = [
  [
    "div",
    {
      "id": "tacticalOfficer-panel"
    },
    [
      [
        "h3",
        null,
        [
          "Tactical Officer (Game Telemetry — Off by default)"
        ]
      ],
      " ",
      [
        "p",
        {
          "class": "note"
        },
        [
          "Anti-cheat safe, strictly read-only telemetry for Elite Dangerous (journal & ",
          [
            "code",
            null,
            [
              "Status.json"
            ]
          ],
          "), Valve GSI for CS2 & Dota 2 (",
          [
            "code",
            null,
            [
              "127.0.0.1"
            ]
          ],
          " HTTP with constant-time token), Sim-racing UDP (",
          [
            "code",
            null,
            [
              "127.0.0.1"
            ]
          ],
          " Forza, F1 & SimHub/AC JSON), plus War Thunder, RimWorld, Minecraft & Factorio. All callouts route through Initiative and wait for genuine lulls between fights — never mid-combat, never during Hands-Off or Do Not Disturb, with zero memory reads or DLL injection."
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
              "id": "tacticalOfficer-enabled",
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
              "Enable Tactical Officer callouts (between fights only)"
            ]
          ],
          " ",
          [
            "span",
            {
              "id": "tacticalOfficer-status",
              "class": "why",
              "role": "status",
              "aria-live": "polite"
            },
            [
              "Off (anti-cheat safe read-only telemetry; zero sockets or file watchers active)."
            ]
          ]
        ]
      ],
      " ",
      [
        "p",
        {
          "id": "tacticalOfficer-combat",
          "class": "why",
          "role": "status",
          "aria-live": "polite",
          "hidden": ""
        }
      ],
      " ",
      [
        "ul",
        {
          "id": "tacticalOfficer-callouts",
          "class": "machines",
          "aria-label": "Recent tactical callouts",
          "hidden": ""
        }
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
              "id": "tactical-ed-enabled",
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
              "Elite Dangerous ship AI (Journal.*.log & Status.json)"
            ]
          ],
          " ",
          [
            "span",
            {
              "id": "tactical-ed-status",
              "class": "why"
            },
            [
              "Off"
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
              "Elite Dangerous journal folder"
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
                  "id": "tactical-ed-dir",
                  "type": "text",
                  "maxlength": "512",
                  "placeholder": "Auto-discover (Windows Saved Games / Proton compatdata 359320)",
                  "autocomplete": "off"
                }
              ],
              " ",
              [
                "button",
                {
                  "id": "tactical-ed-save",
                  "type": "button",
                  "class": "quiet"
                },
                [
                  "Apply folder"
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
              "Leave empty to auto-discover. Read-only canonical containment — symlinks escaping the journal folder are rejected."
            ]
          ]
        ]
      ],
      " ",
      [
        "div",
        {
          "id": "tactical-gsi-token-once",
          "class": "banner",
          "role": "status",
          "hidden": ""
        },
        [
          [
            "p",
            null,
            [
              "Valve GSI token (shown once — copy or use \"Save .cfg\" below):"
            ]
          ],
          " ",
          [
            "code",
            {
              "id": "tactical-gsi-token-value"
            }
          ],
          " ",
          [
            "button",
            {
              "id": "tactical-gsi-token-dismiss",
              "type": "button",
              "class": "quiet"
            },
            [
              "Hide"
            ]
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
              "id": "tactical-gsi-enabled",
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
              "Valve GSI for CS2 & Dota 2 (127.0.0.1 HTTP only)"
            ]
          ],
          " ",
          [
            "span",
            {
              "id": "tactical-gsi-status",
              "class": "why"
            },
            [
              "Off (no token)"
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
              "Valve GSI port & auth token"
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
                  "id": "tactical-gsi-port",
                  "type": "number",
                  "min": "1024",
                  "max": "65535",
                  "value": "47826",
                  "aria-label": "Valve GSI loopback port"
                }
              ],
              " ",
              [
                "button",
                {
                  "id": "tactical-gsi-gen",
                  "type": "button"
                },
                [
                  "Generate GSI token"
                ]
              ],
              " ",
              [
                "button",
                {
                  "id": "tactical-gsi-clear",
                  "type": "button",
                  "class": "danger"
                },
                [
                  "Clear token"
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
              "Requires a 16+ character token sealed in ",
              [
                "code",
                null,
                [
                  "config.enc"
                ]
              ],
              ". Listens on ",
              [
                "code",
                null,
                [
                  "127.0.0.1"
                ]
              ],
              " only and rejects unauthenticated requests."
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
              "Drop-in Valve GSI config"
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
                  "id": "tactical-gsi-save-cs2",
                  "type": "button"
                },
                [
                  "Save CS2 .cfg"
                ]
              ],
              " ",
              [
                "button",
                {
                  "id": "tactical-gsi-save-dota2",
                  "type": "button"
                },
                [
                  "Save Dota 2 .cfg"
                ]
              ],
              " ",
              [
                "button",
                {
                  "id": "tactical-gsi-preview-cs2",
                  "type": "button",
                  "class": "quiet"
                },
                [
                  "Preview CS2 .cfg"
                ]
              ],
              " ",
              [
                "button",
                {
                  "id": "tactical-gsi-preview-dota2",
                  "type": "button",
                  "class": "quiet"
                },
                [
                  "Preview Dota 2 .cfg"
                ]
              ]
            ]
          ],
          " ",
          [
            "span",
            {
              "id": "tactical-gsi-cfg-note",
              "class": "why",
              "role": "status",
              "aria-live": "polite"
            },
            [
              "Saves ",
              [
                "code",
                null,
                [
                  "gamestate_integration_astranavi.cfg"
                ]
              ],
              " with your sealed token directly into your CS2 or Dota 2 ",
              [
                "code",
                null,
                [
                  "cfg/"
                ]
              ],
              " folder. Preview uses a placeholder token."
            ]
          ]
        ]
      ],
      " ",
      [
        "pre",
        {
          "id": "tactical-gsi-preview",
          "class": "note",
          "hidden": ""
        }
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
              "id": "tactical-sim-enabled",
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
              "Sim-racing UDP telemetry (127.0.0.1 only)"
            ]
          ],
          " ",
          [
            "span",
            {
              "id": "tactical-sim-status",
              "class": "why"
            },
            [
              "Off"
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
              "Sim-racing port & format"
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
                  "id": "tactical-sim-port",
                  "type": "number",
                  "min": "1024",
                  "max": "65535",
                  "value": "47827",
                  "aria-label": "Sim-racing UDP loopback port"
                }
              ],
              " ",
              [
                "select",
                {
                  "id": "tactical-sim-format",
                  "aria-label": "Sim-racing telemetry format"
                },
                [
                  [
                    "option",
                    {
                      "value": "auto"
                    },
                    [
                      "Auto-detect (Forza / F1 / SimHub JSON)"
                    ]
                  ],
                  " ",
                  [
                    "option",
                    {
                      "value": "forza"
                    },
                    [
                      "Forza Data Out (Sled / Dash / Horizon / FM)"
                    ]
                  ],
                  " ",
                  [
                    "option",
                    {
                      "value": "f1"
                    },
                    [
                      "EA / Codemasters F1 UDP (2020–2024)"
                    ]
                  ],
                  " ",
                  [
                    "option",
                    {
                      "value": "json"
                    },
                    [
                      "SimHub / Assetto Corsa JSON UDP"
                    ]
                  ]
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
              "Accepts loopback packets from ",
              [
                "code",
                null,
                [
                  "127.0.0.1"
                ]
              ],
              " only and holds callouts during corners, heavy braking, or wheel-to-wheel battles."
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
              "Between-fights pacing"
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
                  "id": "tactical-cooldown",
                  "aria-label": "Callout cooldown between lulls"
                },
                [
                  [
                    "option",
                    {
                      "value": "15"
                    },
                    [
                      "15s minimum gap"
                    ]
                  ],
                  " ",
                  [
                    "option",
                    {
                      "value": "30"
                    },
                    [
                      "30s minimum gap"
                    ]
                  ],
                  " ",
                  [
                    "option",
                    {
                      "value": "45"
                    },
                    [
                      "45s minimum gap (usual)"
                    ]
                  ],
                  " ",
                  [
                    "option",
                    {
                      "value": "60"
                    },
                    [
                      "60s minimum gap"
                    ]
                  ],
                  " ",
                  [
                    "option",
                    {
                      "value": "120"
                    },
                    [
                      "2 minute minimum gap"
                    ]
                  ]
                ]
              ],
              " ",
              [
                "input",
                {
                  "id": "tactical-budget",
                  "type": "number",
                  "min": "1",
                  "max": "30",
                  "value": "6",
                  "aria-label": "Maximum callouts per 5 minutes"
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
              "Minimum cooldown between tactical callouts and maximum non-critical callouts per rolling 5-minute window."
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
          "Appearance"
        ]
      ],
      " ",
      [
        "select",
        {
          "id": "appearance"
        },
        [
          [
            "option",
            {
              "value": "system"
            },
            [
              "Match my computer"
            ]
          ],
          " ",
          [
            "option",
            {
              "value": "dark"
            },
            [
              "Dark"
            ]
          ],
          " ",
          [
            "option",
            {
              "value": "light"
            },
            [
              "Light"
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
          "Dark or light, for every window of hers."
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
          "Text size"
        ]
      ],
      " ",
      [
        "select",
        {
          "id": "textSize"
        },
        [
          [
            "option",
            {
              "value": "100"
            },
            [
              "100 %"
            ]
          ],
          " ",
          [
            "option",
            {
              "value": "115"
            },
            [
              "115 %"
            ]
          ],
          " ",
          [
            "option",
            {
              "value": "130"
            },
            [
              "130 %"
            ]
          ],
          " ",
          [
            "option",
            {
              "value": "150"
            },
            [
              "150 %"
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
          "Makes the words in every window of hers larger."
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
          "Window style"
        ]
      ],
      " ",
      [
        "select",
        {
          "id": "windowMode"
        },
        [
          [
            "option",
            {
              "value": "floating"
            },
            [
              "Floating overlay (transparent, always on top)"
            ]
          ],
          " ",
          [
            "option",
            {
              "value": "solid-docked"
            },
            [
              "Solid docked window (opaque frame, resizable)"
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
          "Solid docked mode helps on compositors or capture setups without transparent overlay windows."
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
          "id": "lowPowerStage",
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
          "Low-power 3D stage (battery saver)"
        ]
      ],
      " ",
      [
        "span",
        {
          "class": "why"
        },
        [
          "Caps 3D rendering to 30/15/4 FPS and scales pixel density for cooler laptops and handhelds."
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
          "id": "stageFullFrameRate",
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
          "Full frame rate on any refresh rate"
        ]
      ],
      " ",
      [
        "span",
        {
          "class": "why"
        },
        [
          "On screens like 144, 165 or 200 Hz, her stage keeps its full frame rate instead of dropping to a lower one (48 FPS on 144 Hz). Frames are spaced a little less evenly there, and it uses a bit more power. Off while Low-power 3D stage is on."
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
          "Global hotkeys"
        ]
      ],
      " ",
      [
        "div",
        {
          "class": "hotkeys-grid"
        },
        [
          [
            "label",
            {
              "class": "hotkey-field"
            },
            [
              [
                "span",
                {
                  "class": "why"
                },
                [
                  "Push-to-talk toggle"
                ]
              ],
              " ",
              [
                "input",
                {
                  "id": "hotkey-ptt",
                  "type": "text",
                  "maxlength": "40",
                  "placeholder": "e.g. CommandOrControl+Shift+Space",
                  "autocomplete": "off"
                }
              ]
            ]
          ],
          " ",
          [
            "label",
            {
              "class": "hotkey-field"
            },
            [
              [
                "span",
                {
                  "class": "why"
                },
                [
                  "Summon / Hide window"
                ]
              ],
              " ",
              [
                "input",
                {
                  "id": "hotkey-summon",
                  "type": "text",
                  "maxlength": "40",
                  "placeholder": "e.g. Alt+Shift+A",
                  "autocomplete": "off"
                }
              ]
            ]
          ],
          " ",
          [
            "label",
            {
              "class": "hotkey-field"
            },
            [
              [
                "span",
                {
                  "class": "why"
                },
                [
                  "Click-through toggle"
                ]
              ],
              " ",
              [
                "input",
                {
                  "id": "hotkey-click",
                  "type": "text",
                  "maxlength": "40",
                  "placeholder": "e.g. Alt+Shift+T",
                  "autocomplete": "off"
                }
              ]
            ]
          ],
          " ",
          [
            "label",
            {
              "class": "hotkey-field"
            },
            [
              [
                "span",
                {
                  "class": "why"
                },
                [
                  "Mark what you selected (A, then B)"
                ]
              ],
              " ",
              [
                "input",
                {
                  "id": "hotkey-mark",
                  "type": "text",
                  "maxlength": "40",
                  "placeholder": "e.g. Alt+Shift+M",
                  "autocomplete": "off"
                }
              ]
            ]
          ],
          " ",
          [
            "label",
            {
              "class": "hotkey-field"
            },
            [
              [
                "span",
                {
                  "class": "why"
                },
                [
                  "Forget both marks"
                ]
              ],
              " ",
              [
                "input",
                {
                  "id": "hotkey-dismiss",
                  "type": "text",
                  "maxlength": "40",
                  "placeholder": "e.g. Alt+Shift+N",
                  "autocomplete": "off"
                }
              ]
            ]
          ],
          " ",
          [
            "div",
            {
              "class": "hotkey-actions"
            },
            [
              [
                "button",
                {
                  "id": "hotkey-save",
                  "type": "button"
                },
                [
                  "Apply shortcuts"
                ]
              ],
              " ",
              [
                "span",
                {
                  "id": "hotkey-status",
                  "class": "why",
                  "role": "status",
                  "aria-live": "polite"
                }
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
          "Updates"
        ]
      ],
      " ",
      [
        "button",
        {
          "id": "check-updates",
          "type": "button"
        },
        [
          "Check for Updates"
        ]
      ],
      " ",
      [
        "span",
        {
          "id": "update-status",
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
      "id": "encryption-panel",
      "class": "row"
    },
    [
      [
        "span",
        {
          "class": "what"
        },
        [
          "Encryption & key recovery"
        ]
      ],
      " ",
      [
        "div",
        {
          "class": "enc-status-wrap"
        },
        [
          [
            "span",
            {
              "id": "enc-status-badge",
              "class": "mcp-badge mcp-badge-ok"
            },
            [
              "AES-256-GCM Active"
            ]
          ],
          " ",
          [
            "button",
            {
              "id": "enc-reveal-key",
              "type": "button",
              "class": "quiet"
            },
            [
              "Make a New Recovery Key…"
            ]
          ]
        ]
      ],
      " ",
      [
        "span",
        {
          "id": "enc-status-note",
          "class": "why"
        },
        [
          "Local memory, conversations, and SQLite records are encrypted at rest with AES-256-GCM via your OS keyring. Back up your recovery key or set a recovery passphrase in case OS keychain access is ever lost."
        ]
      ],
      " ",
      [
        "div",
        {
          "id": "enc-recovery-key-box",
          "class": "enc-key-box",
          "hidden": ""
        },
        [
          [
            "p",
            {
              "class": "why"
            },
            [
              "Your new recovery key. The previous one no longer works. Write this one down or keep it in a password manager; it is not stored anywhere."
            ]
          ],
          " ",
          [
            "code",
            {
              "id": "enc-recovery-key-value",
              "class": "firewall-cmd"
            }
          ],
          " ",
          [
            "button",
            {
              "id": "enc-recovery-key-ack",
              "type": "button"
            },
            [
              "I Have Saved It"
            ]
          ],
          " ",
          [
            "button",
            {
              "id": "enc-hide-key",
              "type": "button",
              "class": "quiet"
            },
            [
              "Hide Key"
            ]
          ]
        ]
      ],
      " ",
      [
        "form",
        {
          "id": "enc-set-passphrase-form",
          "class": "enc-passphrase-form",
          "autocomplete": "off"
        },
        [
          [
            "input",
            {
              "id": "enc-recovery-passphrase",
              "type": "password",
              "maxlength": "512",
              "placeholder": "Set or update recovery passphrase",
              "autocomplete": "off"
            }
          ],
          " ",
          [
            "button",
            {
              "id": "enc-set-passphrase-btn",
              "type": "submit"
            },
            [
              "Save Recovery Passphrase"
            ]
          ],
          " ",
          [
            "span",
            {
              "id": "enc-passphrase-status",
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
      "class": "row"
    },
    [
      [
        "span",
        {
          "class": "what"
        },
        [
          "Profile backup"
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
              "id": "export-profile",
              "type": "button"
            },
            [
              "Export Profile Backup…"
            ]
          ],
          " ",
          [
            "button",
            {
              "id": "import-profile",
              "type": "button",
              "class": "quiet"
            },
            [
              "Restore Profile Backup…"
            ]
          ]
        ]
      ],
      " ",
      [
        "span",
        {
          "id": "profile-status",
          "class": "why",
          "role": "status",
          "aria-live": "polite"
        },
        [
          "Passphrase-encrypted (AES-256-GCM) and SHA-256 verified ",
          [
            "code",
            null,
            [
              ".anprof"
            ]
          ],
          " archive of your settings, memory, standing orders, agenda, missions, and SQLite store."
        ]
      ]
    ]
  ],
  [
    "dialog",
    {
      "id": "profile-passphrase-dialog",
      "class": "passphrase-dialog",
      "aria-labelledby": "passphrase-dialog-title"
    },
    [
      [
        "form",
        {
          "id": "profile-passphrase-form",
          "method": "dialog",
          "autocomplete": "off"
        },
        [
          [
            "h3",
            {
              "id": "passphrase-dialog-title"
            },
            [
              "Profile Backup Passphrase"
            ]
          ],
          " ",
          [
            "p",
            {
              "id": "passphrase-dialog-hint",
              "class": "why"
            }
          ],
          " ",
          [
            "label",
            {
              "class": "hotkey-field"
            },
            [
              [
                "span",
                {
                  "class": "why"
                },
                [
                  "Passphrase"
                ]
              ],
              " ",
              [
                "input",
                {
                  "id": "profile-passphrase-input",
                  "type": "password",
                  "maxlength": "512",
                  "placeholder": "Enter backup passphrase",
                  "autocomplete": "off"
                }
              ]
            ]
          ],
          " ",
          [
            "label",
            {
              "id": "profile-passphrase-confirm-wrap",
              "class": "hotkey-field"
            },
            [
              [
                "span",
                {
                  "class": "why"
                },
                [
                  "Confirm passphrase"
                ]
              ],
              " ",
              [
                "input",
                {
                  "id": "profile-passphrase-confirm",
                  "type": "password",
                  "maxlength": "512",
                  "placeholder": "Re-enter backup passphrase",
                  "autocomplete": "off"
                }
              ]
            ]
          ],
          " ",
          [
            "p",
            {
              "id": "profile-passphrase-error",
              "class": "why disk-warn",
              "role": "alert",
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
                  "id": "profile-passphrase-submit",
                  "type": "submit"
                },
                [
                  "Continue"
                ]
              ],
              " ",
              [
                "button",
                {
                  "id": "profile-passphrase-cancel",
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
          "Support diagnostics"
        ]
      ],
      " ",
      [
        "button",
        {
          "id": "export-support-bundle",
          "type": "button"
        },
        [
          "Export Support Bundle (Redacted)"
        ]
      ],
      " ",
      [
        "span",
        {
          "id": "support-bundle-status",
          "class": "why",
          "role": "status",
          "aria-live": "polite"
        },
        [
          "Exports hardware, self-check, bootstrap status, and recent error lines with keys, SSH hosts and paths scrubbed; it does not collect chat history or memory notes."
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
          "Offline reduced mode"
        ]
      ],
      " ",
      [
        "span",
        {
          "id": "offline-status",
          "class": "mcp-badge mcp-badge-ok"
        },
        [
          "Online · Normal"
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
              "id": "offline-check-btn",
              "type": "button",
              "class": "quiet"
            },
            [
              "Check Connectivity"
            ]
          ],
          " ",
          [
            "button",
            {
              "id": "offline-replay-btn",
              "type": "button",
              "class": "quiet"
            },
            [
              "Replay Outbox"
            ]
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
              "id": "offlineForced",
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
              "Force offline reduced mode (block cloud & remote MCP)"
            ]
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
              "id": "offlineAutoDetect",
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
              "Auto-detect connectivity (passive NIC check + active probe when enabled)"
            ]
          ]
        ]
      ]
    ]
  ]
];

