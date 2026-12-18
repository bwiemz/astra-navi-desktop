import type { PanelNode } from "./domBuilder.ts";

export const SENSES_TOP_NODES: readonly PanelNode[] = [
  [
    "label",
    {
      "class": "row switch"
    },
    [
      [
        "input",
        {
          "id": "lookWithoutAsking",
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
          "She may look at the screen without asking"
        ]
      ],
      " ",
      [
        "span",
        {
          "class": "why"
        },
        [
          "Otherwise she asks each time. The picture never leaves this computer."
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
          "id": "nativeVision",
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
          "Use native vision (llama-server + mmproj)"
        ]
      ],
      " ",
      [
        "span",
        {
          "class": "why"
        },
        [
          "Lets the multimodal brain inspect real screenshots and numbered Set-of-Mark overlays on ",
          [
            "code",
            null,
            [
              "127.0.0.1"
            ]
          ],
          " alongside exact OCR text. Falls back to Florence-2 + OCR when unavailable."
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
          "Native vision status"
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
              "id": "vision-badge",
              "class": "mcp-badge mcp-badge-off"
            },
            [
              "Checking…"
            ]
          ],
          " ",
          [
            "button",
            {
              "id": "vision-download-mmproj",
              "type": "button",
              "class": "quiet",
              "hidden": ""
            },
            [
              "Download vision projector (mmproj)"
            ]
          ]
        ]
      ],
      " ",
      [
        "span",
        {
          "id": "vision-status",
          "class": "why",
          "role": "status",
          "aria-live": "polite"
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
          "Visual grounding tier (4K native-DPI)"
        ]
      ],
      " ",
      [
        "select",
        {
          "id": "groundingTier"
        },
        [
          [
            "option",
            {
              "value": "brain-mmproj-2pass"
            },
            [
              "Default: Active Brain mmproj + 2-Pass Native-DPI Crop (+0 GB VRAM)"
            ]
          ],
          [
            "option",
            {
              "value": "gta1-7b"
            },
            [
              "Opt-in: GTA1-7B GGUF Specialist (Apache-2.0, +4.5 GB VRAM)"
            ]
          ],
          [
            "option",
            {
              "value": "ui-tars-1.5-7b"
            },
            [
              "Opt-in: UI-TARS-1.5-7B GGUF Specialist (Apache-2.0, +4.7 GB VRAM)"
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
          "Pass 1 locates targets at <= 1280px; Pass 2 zooms 1:1 native monitor DPI around small 4K icons with 0 HiDPI drift."
        ]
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
          "llama-server binary path"
        ]
      ],
      " ",
      [
        "input",
        {
          "id": "llamaServerPath",
          "type": "text",
          "placeholder": "Auto-detected from PATH or data/bin",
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
          "Optional explicit path to a local ",
          [
            "code",
            null,
            [
              "llama-server"
            ]
          ],
          " executable."
        ]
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
          "Loopback vision endpoint"
        ]
      ],
      " ",
      [
        "input",
        {
          "id": "visionEndpoint",
          "type": "text",
          "placeholder": "http://127.0.0.1:8081",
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
          "Optional already-running multimodal server. Strictly limited to ",
          [
            "code",
            null,
            [
              "127.0.0.1"
            ]
          ],
          ", ",
          [
            "code",
            null,
            [
              "localhost"
            ]
          ],
          ", or ",
          [
            "code",
            null,
            [
              "[::1]"
            ]
          ],
          "."
        ]
      ]
    ]
  ],
  [
    "label",
    {
      "class": "row switch warn"
    },
    [
      [
        "input",
        {
          "id": "handsOff",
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
          "Hands off the controls"
        ]
      ],
      " ",
      [
        "span",
        {
          "class": "why"
        },
        [
          "She can talk and look things up, and change nothing. Stops what she is doing."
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
          "id": "watch",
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
          "Keep an eye on the screen"
        ]
      ],
      " ",
      [
        "span",
        {
          "class": "why"
        },
        [
          "She always knows which program and window you are in, can say what you were doing earlier, and speaks up when a small window pops up that reads like an error. Password managers, private browsing, sign-in windows, chat and mail are not read."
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
          "Never read these programs"
        ]
      ],
      " ",
      [
        "input",
        {
          "id": "watchSkip",
          "type": "text",
          "placeholder": "signal, thunderbird",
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
          "Program names, separated by commas, on top of the built-in list."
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
          "id": "hearPc",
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
          "Remember what the PC just played"
        ]
      ],
      " ",
      [
        "span",
        {
          "class": "why"
        },
        [
          "She keeps the last minute and a half of sound in memory, so you can ask what was just said. Never saved; calls are heard too."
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
          "id": "liveSubtitles",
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
          "Live subtitles & translation overlay"
        ]
      ],
      " ",
      [
        "span",
        {
          "class": "why"
        },
        [
          "Off by default. Click-through bottom-center captions powered by ShipEars and local multilingual Whisper (Japanese → English for anime, games and streams, plus Calls mode). Processed strictly in volatile RAM (zero audio or captions saved or uploaded). Pauses and clears immediately during Hands-Off or screen lock."
        ]
      ],
      " ",
      [
        "span",
        {
          "id": "liveSubtitles-status",
          "class": "why",
          "role": "status",
          "aria-live": "polite"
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
          "Live subtitles mode"
        ]
      ],
      " ",
      [
        "select",
        {
          "id": "liveSubtitles-mode"
        },
        [
          [
            "option",
            {
              "value": "ja-en"
            },
            [
              "Anime / Games (JP → EN)"
            ]
          ],
          " ",
          [
            "option",
            {
              "value": "auto-en"
            },
            [
              "Any Language → English"
            ]
          ],
          " ",
          [
            "option",
            {
              "value": "transcribe"
            },
            [
              "Same-Language (Auto)"
            ]
          ],
          " ",
          [
            "option",
            {
              "value": "calls"
            },
            [
              "Calls (Remote + Mic)"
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
          "Japanese → English skips language guessing for faster, cleaner anime and game lines. Calls mode tunes cadence for conversation with Remote / You speaker labels."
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
          "id": "liveSubtitles-dualLine",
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
          "Show original line above translation"
        ]
      ],
      " ",
      [
        "span",
        {
          "class": "why"
        },
        [
          "When translating non-English speech (such as Japanese → English), displays the original line cleanly above the English subtitle."
        ]
      ]
    ]
  ],
  [
    "label",
    {
      "class": "row switch",
      "id": "liveSubtitles-callsMic-row"
    },
    [
      [
        "input",
        {
          "id": "liveSubtitles-includeMicInCalls",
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
          "Also caption my microphone in Calls mode"
        ]
      ],
      " ",
      [
        "span",
        {
          "class": "why"
        },
        [
          "Off by default (fail-closed). Only captures your microphone while Live Subtitles is on and set to Calls mode, labeling your speech as \"You\". Stops and wipes RAM immediately when muted, paused, or disabled."
        ]
      ]
    ]
  ],
  [
    "label",
    {
      "class": "row switch",
      "id": "liveSubtitles-callsTranslate-row"
    },
    [
      [
        "input",
        {
          "id": "liveSubtitles-callsTranslate",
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
          "Translate non-English callers to English in Calls mode"
        ]
      ],
      " ",
      [
        "span",
        {
          "class": "why"
        },
        [
          "Off by default (transcribes calls in their spoken language). Enable to translate non-English remote speech into English during multilingual calls."
        ]
      ]
    ]
  ]
];

export const SENSES_BOTTOM_NODES: readonly PanelNode[] = [
  [
    "label",
    {
      "class": "row switch"
    },
    [
      [
        "input",
        {
          "id": "webcamPresence",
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
          "Webcam presence & head parallax"
        ]
      ],
      " ",
      [
        "span",
        {
          "class": "why"
        },
        [
          "Off by default. Gently tracks head movement for stage parallax and wakes her when you return. Processed in volatile RAM only (32×24 grayscale); zero frames are written to disk or sent over the network. Pauses during games, Hands-Off, screen lock, or when hidden."
        ]
      ],
      " ",
      [
        "span",
        {
          "id": "webcamPresence-status",
          "class": "why",
          "role": "status",
          "aria-live": "polite"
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
          "id": "hologramMode",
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
          "Hologram mode (off-axis 3D & eye contact)"
        ]
      ],
      " ",
      [
        "span",
        {
          "class": "why"
        },
        [
          "Off by default. Reuses the RAM-only webcam tracker to shift a true off-axis 3D camera as you move your head so she looks like she is standing behind the glass, makes eye contact, and briefly glances toward the window you are working in (geometry-only; zero window titles or frames are saved or sent). Pauses during games, Hands-Off, screen lock, or when hidden."
        ]
      ],
      " ",
      [
        "span",
        {
          "id": "hologramMode-status",
          "class": "why",
          "role": "status",
          "aria-live": "polite"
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
          "id": "windowPerching",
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
          "Window perching (sit on active window)"
        ]
      ],
      " ",
      [
        "span",
        {
          "class": "why"
        },
        [
          "Off by default. Lets her sit on your active window's title bar, ride along smoothly as you drag or resize it, hop across monitors, and step out of your cursor's way without stealing focus or blocking window buttons. Geometry-only in RAM (zero window titles or app names saved or sent). Pauses and restores her saved corner during Hands-Off, Game Mode, fullscreen, screen lock, or private/excluded windows."
        ]
      ],
      " ",
      [
        "span",
        {
          "id": "windowPerching-status",
          "class": "why",
          "role": "status",
          "aria-live": "polite"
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
          "id": "goWhereSheWorks",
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
          "Go where she works"
        ]
      ],
      " ",
      [
        "span",
        {
          "class": "why"
        },
        [
          "She flies to the window she is working in. Off: she stays put and shows her work where she is."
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
          "id": "workInPrograms",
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
          "She may work inside other programs"
        ]
      ],
      " ",
      [
        "span",
        {
          "id": "hands-note",
          "class": "why"
        }
      ]
    ]
  ],
  [
    "label",
    {
      "id": "keepAccessibilityOn-row",
      "class": "row switch"
    },
    [
      [
        "input",
        {
          "id": "keepAccessibilityOn",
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
          "Keep accessibility on for marking"
        ]
      ],
      " ",
      [
        "span",
        {
          "class": "why"
        },
        [
          "Lets Astra read what you select in Firefox and Konsole when you mark it. Programs use a little more memory and processor while it is on (Firefox: about 35 MB on a long page; no measurable processor time)."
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
          "Everything she has done"
        ]
      ],
      " ",
      [
        "button",
        {
          "type": "button",
          "data-open": "actions"
        },
        [
          "Open the record"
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
          "Her own systems and disk space"
        ]
      ],
      " ",
      [
        "button",
        {
          "type": "button",
          "data-open": "self-check"
        },
        [
          "Run a self-check"
        ]
      ]
    ]
  ]
];

