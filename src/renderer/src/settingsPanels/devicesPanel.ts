import type { PanelNode } from "./domBuilder.ts";

export const MACHINES_NODES: readonly PanelNode[] = [
  [
    "p",
    { class: "note" },
    [
      "A server or a NAS she may work on for you over SSH. She gets a key of her own for each one; you let it in once. Every command is shown to you before it runs, except the plain status checks on machines where you tick the box.",
    ],
  ],
  ["ul", { id: "machines", class: "machines" }],
  [
    "form",
    { id: "machine-form", class: "machine-form", autocomplete: "off" },
    [
      [
        "label",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Add a machine"]],
          [
            "input",
            {
              id: "machine-name",
              type: "text",
              maxlength: "40",
              placeholder: "proxmox",
              required: "",
            },
          ],
          ["span", { class: "why" }, ["What you call it. She is told to use it by this name."]],
        ],
      ],
      [
        "label",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Its address"]],
          [
            "input",
            {
              id: "machine-host",
              type: "text",
              maxlength: "253",
              placeholder: "192.168.1.10",
              required: "",
            },
          ],
        ],
      ],
      [
        "label",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Sign in as"]],
          [
            "input",
            {
              id: "machine-user",
              type: "text",
              maxlength: "32",
              placeholder: "root",
              required: "",
            },
          ],
          [
            "span",
            { class: "why" },
            [
              "An account that may sign in over SSH. Port 22 unless you change it below.",
            ],
          ],
        ],
      ],
      [
        "label",
        { class: "row" },
        [
          ["span", { class: "what" }, ["Port"]],
          [
            "input",
            {
              id: "machine-port",
              type: "number",
              min: "1",
              max: "65535",
              value: "22",
              required: "",
            },
          ],
        ],
      ],
      [
        "div",
        { class: "row" },
        [
          ["span", { class: "what" }],
          ["button", { id: "machine-find", type: "submit" }, ["Find it"]],
          ["span", { id: "machine-note", class: "why", role: "status", "aria-live": "polite" }],
        ],
      ],
    ],
  ],
  [
    "div",
    { class: "row", id: "machine-confirm", hidden: "" },
    [
      ["span", { class: "what" }, ["Is this the machine?"]],
      ["span", { id: "machine-prints", class: "why prints" }],
      [
        "span",
        { class: "why" },
        [
          "Compare with the machine's own answer. On it, run: ",
          ["code", null, ["for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf \"$f\"; done"]],
        ],
      ],
      ["button", { id: "machine-yes", type: "button" }, ["Yes, add it"]],
      ["button", { id: "machine-no", type: "button", class: "quiet" }, ["Cancel"]],
    ],
  ],
];
