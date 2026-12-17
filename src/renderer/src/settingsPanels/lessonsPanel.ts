import type { PanelNode } from "./domBuilder.ts";

export const LESSONS_NODES: readonly PanelNode[] = [
  [
    "p",
    {
      "id": "lessons-intro",
      "class": "why"
    },
    [
      "Write down how to do something once, and she will practise it with you. She shows less help each time you get it right. Only you write a lesson here."
    ]
  ],
  [
    "ul",
    {
      "id": "lessons-list",
      "class": "devices"
    }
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
        }
      ],
      " ",
      [
        "button",
        {
          "id": "lessons-new",
          "type": "button"
        },
        [
          "New lesson"
        ]
      ],
      " ",
      [
        "button",
        {
          "id": "lessons-delete-all",
          "type": "button",
          "class": "danger",
          "hidden": ""
        },
        [
          "Delete all lessons"
        ]
      ],
      " ",
      [
        "span",
        {
          "id": "lessons-note",
          "class": "why",
          "role": "status",
          "aria-live": "polite"
        }
      ]
    ]
  ],
  [
    "form",
    {
      "id": "lesson-form",
      "class": "machine-form",
      "autocomplete": "off",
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
              "Name"
            ]
          ],
          " ",
          [
            "input",
            {
              "id": "lesson-name",
              "type": "text",
              "maxlength": "60",
              "placeholder": "Export the hero to FBX"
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
              "App (optional)"
            ]
          ],
          " ",
          [
            "input",
            {
              "id": "lesson-app",
              "type": "text",
              "maxlength": "80",
              "placeholder": "Blender"
            }
          ],
          " ",
          [
            "span",
            {
              "class": "why"
            },
            [
              "The window she should point into."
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
              "Steps"
            ]
          ],
          " ",
          [
            "ol",
            {
              "id": "lesson-steps"
            }
          ],
          " ",
          [
            "button",
            {
              "id": "lesson-step-add",
              "type": "button",
              "class": "quiet"
            },
            [
              "Add a step"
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
              "id": "lesson-check",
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
              "Check for a new file when it is done"
            ]
          ]
        ]
      ],
      " ",
      [
        "div",
        {
          "id": "lesson-check-fields",
          "hidden": ""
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
                  "Look in"
                ]
              ],
              " ",
              [
                "input",
                {
                  "id": "lesson-folder",
                  "type": "text",
                  "placeholder": "Pick a folder"
                }
              ],
              " ",
              [
                "button",
                {
                  "id": "lesson-folder-pick",
                  "type": "button",
                  "class": "quiet"
                },
                [
                  "Choose folder"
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
                  "File name"
                ]
              ],
              " ",
              [
                "input",
                {
                  "id": "lesson-pattern",
                  "type": "text",
                  "maxlength": "64",
                  "placeholder": "*.fbx"
                }
              ],
              " ",
              [
                "span",
                {
                  "class": "why"
                },
                [
                  "A new file whose name matches. * and ? only."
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
              "id": "lesson-review-btn",
              "type": "submit"
            },
            [
              "Save"
            ]
          ],
          " ",
          [
            "button",
            {
              "id": "lesson-cancel",
              "type": "button",
              "class": "quiet"
            },
            [
              "Cancel"
            ]
          ],
          " ",
          [
            "span",
            {
              "id": "lesson-form-note",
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
      "id": "lesson-review",
      "hidden": ""
    },
    [
      [
        "h3",
        null,
        [
          "Here is the lesson as she will run it"
        ]
      ],
      " ",
      [
        "div",
        {
          "id": "lesson-review-text"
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
            }
          ],
          " ",
          [
            "button",
            {
              "id": "lesson-save-confirm",
              "type": "button"
            },
            [
              "Save this lesson"
            ]
          ],
          " ",
          [
            "button",
            {
              "id": "lesson-review-back",
              "type": "button",
              "class": "quiet"
            },
            [
              "Keep editing"
            ]
          ]
        ]
      ]
    ]
  ]
];

