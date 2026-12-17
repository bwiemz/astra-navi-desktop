import type { PanelNode } from "./domBuilder.ts";

export const MCP_BODY_NODES: readonly PanelNode[] = [
  [
    "ul",
    {
      "id": "mcp-servers",
      "class": "machines"
    }
  ],
  [
    "form",
    {
      "id": "mcp-form",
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
              "Server ID"
            ]
          ],
          " ",
          [
            "input",
            {
              "id": "mcp-id",
              "type": "text",
              "maxlength": "64",
              "placeholder": "home-assistant",
              "pattern": "[a-z0-9][a-z0-9_-]{0,63}",
              "required": ""
            }
          ],
          " ",
          [
            "span",
            {
              "class": "why"
            },
            [
              "Short lowercase slug (letters, digits, ",
              [
                "code",
                null,
                [
                  "-"
                ]
              ],
              " or ",
              [
                "code",
                null,
                [
                  "_"
                ]
              ],
              "). Tools appear as ",
              [
                "code",
                null,
                [
                  "mcp:<id>.<tool>"
                ]
              ],
              "."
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
              "Display name"
            ]
          ],
          " ",
          [
            "input",
            {
              "id": "mcp-name",
              "type": "text",
              "maxlength": "80",
              "placeholder": "Home Assistant"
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
              "Transport"
            ]
          ],
          " ",
          [
            "select",
            {
              "id": "mcp-transport"
            },
            [
              [
                "option",
                {
                  "value": "stdio"
                },
                [
                  "Local command (stdio)"
                ]
              ],
              " ",
              [
                "option",
                {
                  "value": "http"
                },
                [
                  "HTTP / SSE (localhost or private LAN)"
                ]
              ]
            ]
          ]
        ]
      ],
      " ",
      [
        "div",
        {
          "id": "mcp-stdio-fields",
          "class": "mcp-group"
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
                  "Command"
                ]
              ],
              " ",
              [
                "input",
                {
                  "id": "mcp-command",
                  "type": "text",
                  "maxlength": "260",
                  "placeholder": "uvx (or npx / node)",
                  "required": ""
                }
              ],
              " ",
              [
                "span",
                {
                  "class": "why"
                },
                [
                  "Executable name or full path (e.g. uvx, node, python, or npx; no shell chaining)."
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
                  "Arguments (one per line)"
                ]
              ],
              " ",
              [
                "textarea",
                {
                  "id": "mcp-args",
                  "rows": "3",
                  "placeholder": "-y&#10;@modelcontextprotocol/server-filesystem&#10;/home/you/notes"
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
                  "Working folder (optional)"
                ]
              ],
              " ",
              [
                "input",
                {
                  "id": "mcp-cwd",
                  "type": "text",
                  "maxlength": "400",
                  "placeholder": "/home/you/project"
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
                  "Environment variables (optional)"
                ]
              ],
              " ",
              [
                "textarea",
                {
                  "id": "mcp-env",
                  "rows": "2",
                  "placeholder": "API_TOKEN=secret-value"
                }
              ],
              " ",
              [
                "span",
                {
                  "class": "why"
                },
                [
                  "One ",
                  [
                    "code",
                    null,
                    [
                      "KEY=VALUE"
                    ]
                  ],
                  " per line. Saved privately in local config."
                ]
              ]
            ]
          ]
        ]
      ],
      " ",
      [
        "div",
        {
          "id": "mcp-http-fields",
          "class": "mcp-group",
          "hidden": ""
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
                  "Server URL"
                ]
              ],
              " ",
              [
                "input",
                {
                  "id": "mcp-url",
                  "type": "url",
                  "maxlength": "512",
                  "placeholder": "http://homeassistant.local:8123/mcp_server/sse"
                }
              ],
              " ",
              [
                "span",
                {
                  "class": "why"
                },
                [
                  [
                    "code",
                    null,
                    [
                      "https://"
                    ]
                  ],
                  " anywhere public, or ",
                  [
                    "code",
                    null,
                    [
                      "http://"
                    ]
                  ],
                  " on localhost / private home LAN only."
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
                  "HTTP headers (optional)"
                ]
              ],
              " ",
              [
                "textarea",
                {
                  "id": "mcp-headers",
                  "rows": "2",
                  "placeholder": "Authorization: Bearer your-long-lived-token"
                }
              ],
              " ",
              [
                "span",
                {
                  "class": "why"
                },
                [
                  "One ",
                  [
                    "code",
                    null,
                    [
                      "Header: value"
                    ]
                  ],
                  " per line. Values are never echoed back."
                ]
              ]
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
              "id": "mcp-readonly-auto",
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
              "Allow read-only tools without asking"
            ]
          ],
          " ",
          [
            "span",
            {
              "class": "why"
            },
            [
              "Off by default. Even when on, tools still ask once any outside text enters the chat."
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
              "id": "mcp-always-offer",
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
              "Always offer this server's tools"
            ]
          ],
          " ",
          [
            "span",
            {
              "class": "why"
            },
            [
              "Off by default. Turn on for filesystem or database servers when semantic routing is unavailable or you don't want to name the server; persistence tools ask and assistant replies are withheld from background learning while active."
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
            }
          ],
          " ",
          [
            "button",
            {
              "id": "mcp-add-btn",
              "type": "submit"
            },
            [
              "Add & connect"
            ]
          ],
          " ",
          [
            "span",
            {
              "id": "mcp-note",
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
      "id": "windowsAgentPlatform-panel"
    },
    [
      [
        "h3",
        null,
        [
          "Windows Agent Platform & Isolated Workspace Backends (Off by default)"
        ]
      ],
      " ",
      [
        "p",
        {
          "class": "note"
        },
        [
          "Opt-in integration with Microsoft&rsquo;s ",
          [
            "strong",
            null,
            [
              "Windows On-Device Registry"
            ]
          ],
          " (",
          [
            "code",
            null,
            [
              "odr.exe"
            ]
          ],
          ", Windows 11 Build 26220+ with Experimental agentic features) and cross-OS Isolated Workspace backends. Register Astra&rsquo;s strictly read-only outbound MCP server (",
          [
            "code",
            null,
            [
              "memory_search"
            ]
          ],
          ", ",
          [
            "code",
            null,
            [
              "memory_get"
            ]
          ],
          ", ",
          [
            "code",
            null,
            [
              "episodic_search"
            ]
          ],
          " — zero secrets in manifests), discover and individually approve Windows built-in Agent Connectors (File Explorer, Windows Settings) routed through Astra&rsquo;s MCP10 dual-gate and lockfile pinning, and inspect real vs. preview Isolated Workspace isolation levels honestly across Linux, Windows, and macOS."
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
              "id": "winAgent-enabled",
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
              "Enable Windows Agent Platform integration"
            ]
          ],
          " ",
          [
            "span",
            {
              "id": "winAgent-status",
              "class": "why",
              "role": "status",
              "aria-live": "polite"
            },
            [
              "Status: Off (opt-in Windows 11 ODR & Agent Workspace integration; zero probes, registrations, or connectors active)."
            ]
          ]
        ]
      ],
      " ",
      [
        "p",
        {
          "id": "winAgent-odr-status",
          "class": "why",
          "role": "status",
          "aria-live": "polite"
        }
      ],
      " ",
      [
        "p",
        {
          "id": "winAgent-workspace-status",
          "class": "why",
          "role": "status",
          "aria-live": "polite"
        }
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
              "Platform probe"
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
                  "id": "winAgent-probe",
                  "type": "button",
                  "class": "quiet"
                },
                [
                  "Probe ODR & Workspace backends"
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
              "Inspects ",
              [
                "code",
                null,
                [
                  "odr.exe"
                ]
              ],
              " (Windows only) and cross-OS Isolated Workspace readiness on demand via fixed-arg ",
              [
                "code",
                null,
                [
                  "execFile"
                ]
              ],
              "."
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
              "id": "winAgent-register-outbound",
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
              "Allow registering Astra&rsquo;s outbound MCP server in Windows ODR"
            ]
          ],
          " ",
          [
            "span",
            {
              "class": "why"
            },
            [
              "Off by default. Exposes only read-only memory/episode search over loopback HTTP; enforces Bearer auth, ExclusionPolicy, and Hands-Off server-side."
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
              "ODR Server ID"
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
                  "id": "winAgent-server-id",
                  "type": "text",
                  "maxlength": "64",
                  "value": "astra-navi-mcp",
                  "autocomplete": "off",
                  "aria-label": "Windows ODR outbound server ID"
                }
              ],
              " ",
              [
                "button",
                {
                  "id": "winAgent-server-id-apply",
                  "type": "button",
                  "class": "quiet"
                },
                [
                  "Apply ID"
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
              "Used in ",
              [
                "code",
                null,
                [
                  "manifest.json"
                ]
              ],
              " and ",
              [
                "code",
                null,
                [
                  "com.microsoft.windows.ai.mcpServer"
                ]
              ],
              " MSIX declarations."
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
              "Outbound ODR manifest & CLI"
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
                  "id": "winAgent-preview-manifest",
                  "type": "button",
                  "class": "quiet"
                },
                [
                  "Preview ODR manifest"
                ]
              ],
              " ",
              [
                "button",
                {
                  "id": "winAgent-export-manifest",
                  "type": "button"
                },
                [
                  "Export manifest.json…"
                ]
              ],
              " ",
              [
                "button",
                {
                  "id": "winAgent-register-btn",
                  "type": "button",
                  "disabled": ""
                },
                [
                  "Register in ODR"
                ]
              ],
              " ",
              [
                "button",
                {
                  "id": "winAgent-verify-btn",
                  "type": "button",
                  "class": "quiet",
                  "disabled": ""
                },
                [
                  "Verify"
                ]
              ],
              " ",
              [
                "button",
                {
                  "id": "winAgent-unregister-btn",
                  "type": "button",
                  "class": "danger",
                  "disabled": ""
                },
                [
                  "Unregister"
                ]
              ]
            ]
          ],
          " ",
          [
            "span",
            {
              "id": "winAgent-outbound-note",
              "class": "why",
              "role": "status",
              "aria-live": "polite"
            },
            [
              "Bearer tokens are never written into ODR manifests or previews."
            ]
          ]
        ]
      ],
      " ",
      [
        "pre",
        {
          "id": "winAgent-manifest-preview",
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
              "id": "winAgent-use-connectors",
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
              "Use approved Windows built-in Agent Connectors"
            ]
          ],
          " ",
          [
            "span",
            {
              "class": "why"
            },
            [
              "Off by default. Each discovered ODR connector requires explicit per-connector approval below and runs through Astra&rsquo;s MCP03 lockfile, MCP10 sequence guard, ExclusionPolicy, and Hands-Off."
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
              "id": "winAgent-prefer-structured",
              "type": "checkbox",
              "checked": ""
            }
          ],
          " ",
          [
            "span",
            {
              "class": "what"
            },
            [
              "Prefer approved ODR connectors over GUI scraping"
            ]
          ],
          " ",
          [
            "span",
            {
              "class": "why"
            },
            [
              "Routes File Explorer and Windows Settings through Tier 2 structured MCP connectors before Accessibility or screenshot fallbacks when approved and connected."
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
              "Built-in ODR connectors"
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
                  "id": "winAgent-discover-connectors",
                  "type": "button",
                  "class": "quiet",
                  "disabled": ""
                },
                [
                  "Discover ODR connectors"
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
              "Queries ",
              [
                "code",
                null,
                [
                  "odr.exe mcp list"
                ]
              ],
              " on Windows 11 and lists File Explorer, Windows Settings, and other registered connectors for per-connector opt-in."
            ]
          ]
        ]
      ],
      " ",
      [
        "ul",
        {
          "id": "winAgent-connectors-list",
          "class": "machines",
          "aria-label": "Discovered Windows ODR connectors"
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
              "id": "winAgent-agent-workspace-optin",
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
              "Detect Windows 11 Agent Workspace preview (detection-only)"
            ]
          ],
          " ",
          [
            "span",
            {
              "class": "why"
            },
            [
              "Off by default. Detection-only probe for Windows 11 Build 26220+ Experimental agentic features: execution fails closed and refuses launching ordinary PowerShell + Win32 Job Object (which provides process-group lifecycle management only, not a restricted identity or filesystem boundary). Use a verified isolation backend such as Windows Sandbox until verified restricted Windows identity and filesystem scope ships."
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
              "id": "winAgent-fallback-constrained",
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
              "Allow constrained directory + Job-Object fallback on Windows"
            ]
          ],
          " ",
          [
            "span",
            {
              "class": "why"
            },
            [
              "Off by default. Honest process-management fallback: confines working directory, scrubs env, and binds Win32 ",
              [
                "code",
                null,
                [
                  "JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE"
                ]
              ],
              " process cleanup, but shares your Windows logon session and user permissions (no restricted identity, AppContainer, filesystem boundary, or separate virtual display)."
            ]
          ]
        ]
      ],
      " ",
      [
        "ul",
        {
          "id": "winAgent-backends-list",
          "class": "machines",
          "aria-label": "Cross-OS Isolated Workspace backends",
          "hidden": ""
        }
      ]
    ]
  ]
];

