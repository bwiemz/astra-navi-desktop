import type { PanelNode } from "./domBuilder.ts";

export const DEVICES_BOTTOM_NODES: readonly PanelNode[] = [
  [
    "div",
    {
      "class": "row",
      "id": "station-devices",
      "hidden": ""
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
        "ul",
        {
          "id": "devices",
          "class": "devices"
        }
      ]
    ]
  ],
  [
    "div",
    {
      "class": "row",
      "id": "station-missions",
      "hidden": ""
    },
    [
      [
        "span",
        {
          "class": "what"
        },
        [
          "Pinned mission bridge"
        ]
      ],
      " ",
      [
        "span",
        {
          "id": "pinned-mission-note",
          "class": "why"
        }
      ],
      " ",
      [
        "ul",
        {
          "id": "pinned-missions",
          "class": "devices"
        }
      ]
    ]
  ],
  [
    "div",
    {
      "id": "signin",
      "class": "signin"
    },
    [
      [
        "h3",
        null,
        [
          "Signing in on your devices"
        ]
      ],
      " ",
      [
        "p",
        {
          "class": "note"
        },
        [
          "Every time the phone app or her page is opened, it asks for this name and password. They are set and changed only here, on this PC. Changing them signs every device out."
        ]
      ],
      " ",
      [
        "p",
        {
          "id": "signin-state",
          "class": "signin-state",
          "role": "status"
        }
      ],
      " ",
      [
        "div",
        {
          "id": "reset-asked",
          "class": "banner",
          "role": "alert",
          "hidden": ""
        },
        [
          [
            "p",
            {
              "id": "reset-asked-text"
            }
          ],
          " ",
          [
            "button",
            {
              "id": "reset-dismiss",
              "type": "button"
            },
            [
              "Dismiss"
            ]
          ]
        ]
      ],
      " ",
      [
        "form",
        {
          "id": "signin-form",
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
                  "Name"
                ]
              ],
              " ",
              [
                "input",
                {
                  "id": "signin-name",
                  "type": "text",
                  "maxlength": "32",
                  "autocomplete": "off",
                  "autocapitalize": "none",
                  "spellcheck": "false",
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
                  "3 to 32 letters, digits, dots, dashes or underscores. Capitals do not matter when signing in."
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
                  "New password"
                ]
              ],
              " ",
              [
                "input",
                {
                  "id": "signin-password",
                  "type": "password",
                  "maxlength": "200",
                  "autocomplete": "new-password",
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
                  "At least 8 characters. It is not kept anywhere: only a scrambled form that cannot be turned back into it."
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
                  "The same password again"
                ]
              ],
              " ",
              [
                "input",
                {
                  "id": "signin-again",
                  "type": "password",
                  "maxlength": "200",
                  "autocomplete": "new-password",
                  "required": ""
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
                  "id": "signin-save",
                  "type": "submit"
                },
                [
                  "Save name and password"
                ]
              ],
              " ",
              [
                "span",
                {
                  "id": "signin-note",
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
    "label",
    {
      "class": "row switch",
      "id": "ping-row",
      "hidden": ""
    },
    [
      [
        "input",
        {
          "id": "pingPhone",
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
          "Send reminders to my phone too"
        ]
      ],
      " ",
      [
        "span",
        {
          "class": "why"
        },
        [
          "Through KDE Connect, when the phone is paired and in reach."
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
          "Encrypted LAN & Tailscale Sync"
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
              "id": "cc-jump-lan-sync",
              "type": "button",
              "class": "quiet"
            },
            [
              "Open Encrypted LAN Sync"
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
          "Manage end-to-end encrypted peer pairing and Tailscale mesh setup."
        ]
      ]
    ]
  ]
];

export const MACHINES_NODES: readonly PanelNode[] = [
  [
    "p",
    {
      "class": "note"
    },
    [
      "A server or a NAS she may work on for you over SSH. She gets a key of her own for each one; you let it in once. Every command is shown to you before it runs, except the plain status checks on machines where you tick the box."
    ]
  ],
  [
    "ul",
    {
      "id": "machines",
      "class": "machines"
    }
  ],
  [
    "form",
    {
      "id": "machine-form",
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
              "Add a machine"
            ]
          ],
          " ",
          [
            "input",
            {
              "id": "machine-name",
              "type": "text",
              "maxlength": "40",
              "placeholder": "proxmox",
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
              "What you call it. She is told to use it by this name."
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
              "Its address"
            ]
          ],
          " ",
          [
            "input",
            {
              "id": "machine-host",
              "type": "text",
              "maxlength": "253",
              "placeholder": "192.168.1.10",
              "required": ""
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
              "Sign in as"
            ]
          ],
          " ",
          [
            "input",
            {
              "id": "machine-user",
              "type": "text",
              "maxlength": "32",
              "placeholder": "root",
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
              "An account that may sign in over SSH. Port 22 unless you change it below."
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
              "Port"
            ]
          ],
          " ",
          [
            "input",
            {
              "id": "machine-port",
              "type": "number",
              "min": "1",
              "max": "65535",
              "value": "22",
              "required": ""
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
              "id": "machine-find",
              "type": "submit"
            },
            [
              "Find it"
            ]
          ],
          " ",
          [
            "span",
            {
              "id": "machine-note",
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
      "class": "row",
      "id": "machine-confirm",
      "hidden": ""
    },
    [
      [
        "span",
        {
          "class": "what"
        },
        [
          "Is this the machine?"
        ]
      ],
      " ",
      [
        "span",
        {
          "id": "machine-prints",
          "class": "why prints"
        }
      ],
      " ",
      [
        "span",
        {
          "class": "why"
        },
        [
          "Compare with the machine's own answer. On it, run: ",
          [
            "code",
            null,
            [
              "for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf \"$f\"; done"
            ]
          ]
        ]
      ],
      " ",
      [
        "button",
        {
          "id": "machine-yes",
          "type": "button"
        },
        [
          "Yes, add it"
        ]
      ],
      " ",
      [
        "button",
        {
          "id": "machine-no",
          "type": "button",
          "class": "quiet"
        },
        [
          "Cancel"
        ]
      ]
    ]
  ]
];

