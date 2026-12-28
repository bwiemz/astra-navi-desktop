import type { PanelNode } from "./domBuilder.ts";

/** How she reads the screen: the picture model beside her brain, and where it runs. */
export const VISION_NODES: readonly PanelNode[] = [
  [
    "label",
    { class: "row switch" },
    [
      ["input", { id: "nativeVision", type: "checkbox" }],
      ["span", { class: "what" }, ["Use native vision (llama-server + mmproj)"]],
      [
        "span",
        { class: "why" },
        [
          "Lets the multimodal brain inspect real screenshots and numbered Set-of-Mark overlays on ",
          ["code", null, ["127.0.0.1"]],
          " alongside exact OCR text. Falls back to Florence-2 + OCR when unavailable.",
        ],
      ],
    ],
  ],
  [
    "div",
    { class: "row" },
    [
      ["span", { class: "what" }, ["Native vision status"]],
      [
        "div",
        { class: "backup-actions" },
        [
          ["span", { id: "vision-badge", class: "mcp-badge mcp-badge-off" }, ["Checking…"]],
          [
            "button",
            { id: "vision-download-mmproj", type: "button", class: "quiet", hidden: "" },
            [
              "Download vision projector (mmproj)",
            ],
          ],
        ],
      ],
      ["span", { id: "vision-status", class: "why", role: "status", "aria-live": "polite" }],
    ],
  ],
  [
    "label",
    { class: "row" },
    [
      ["span", { class: "what" }, ["Visual grounding tier (4K native-DPI)"]],
      [
        "select",
        { id: "groundingTier" },
        [
          [
            "option",
            { value: "brain-mmproj-2pass" },
            [
              "Default: Active Brain mmproj + 2-Pass Native-DPI Crop (+0 GB VRAM)",
            ],
          ],
          [
            "option",
            { value: "gta1-7b" },
            [
              "Opt-in: GTA1-7B GGUF Specialist (Apache-2.0, +4.5 GB VRAM)",
            ],
          ],
          [
            "option",
            { value: "ui-tars-1.5-7b" },
            [
              "Opt-in: UI-TARS-1.5-7B GGUF Specialist (Apache-2.0, +4.7 GB VRAM)",
            ],
          ],
        ],
      ],
      [
        "span",
        { class: "why" },
        [
          "Pass 1 locates targets at <= 1280px; Pass 2 zooms 1:1 native monitor DPI around small 4K icons with 0 HiDPI drift.",
        ],
      ],
    ],
  ],
  [
    "label",
    { class: "row" },
    [
      ["span", { class: "what" }, ["llama-server binary path"]],
      [
        "input",
        {
          id: "llamaServerPath",
          type: "text",
          placeholder: "Auto-detected from PATH or data/bin",
          autocomplete: "off",
        },
      ],
      [
        "span",
        { class: "why" },
        [
          "Optional explicit path to a local ",
          ["code", null, ["llama-server"]],
          " executable.",
        ],
      ],
    ],
  ],
  [
    "label",
    { class: "row" },
    [
      ["span", { class: "what" }, ["Loopback vision endpoint"]],
      [
        "input",
        {
          id: "visionEndpoint",
          type: "text",
          placeholder: "http://127.0.0.1:8081",
          autocomplete: "off",
        },
      ],
      [
        "span",
        { class: "why" },
        [
          "Optional already-running multimodal server. Strictly limited to ",
          ["code", null, ["127.0.0.1"]],
          ", ",
          ["code", null, ["localhost"]],
          ", or ",
          ["code", null, ["[::1]"]],
          ".",
        ],
      ],
    ],
  ],
];
