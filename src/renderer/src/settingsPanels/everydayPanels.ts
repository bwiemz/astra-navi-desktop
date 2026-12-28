import type { PanelNode } from "./domBuilder.ts";
import { actions, button, el, field, fold, help, list, row, segments, select, status, text, toggle } from "./rows.ts";

/**
 * The seven everyday pages of Settings, in the words of `src/shared/plainWords.ts`: "she" and
 * "you", one thing per row, and one line under it when the name does not say enough. What
 * needs technical words is in a fold at the end of its group or on a page under Advanced.
 */

// ---- Astra ----------------------------------------------------------------------------------

export const APPEARANCE_NODES: readonly PanelNode[] = [
  segments("appearance", "Appearance", [
    ["system", "Match my computer"],
    ["dark", "Dark"],
    ["light", "Light"],
  ]),
  segments(
    "textSize",
    "Text size",
    [
      ["100", "100 %"],
      ["115", "115 %"],
      ["130", "130 %"],
      ["150", "150 %"],
    ],
    { help: "Both change every window of hers at once." },
  ),
];

export const CHARACTER_TOP_NODES: readonly PanelNode[] = [
  field(
    "She calls you",
    text("char-userAddress", { maxlength: "40", placeholder: "Captain" }),
    { help: "Leave it empty and she uses no name for you." },
  ),
  field("Her name", text("char-displayName", { maxlength: "40", placeholder: "Astra Navi" })),
  field(
    "Personality",
    el("textarea", {
      id: "char-traits",
      rows: "2",
      placeholder: "Dry humor, calm under pressure, loves astronomy",
    }),
    { help: "A few words are enough, with commas between them." },
  ),
  segments(
    "companion-agencyMode",
    "How she helps",
    [
      ["copilot", "Together"],
      ["delegate", "Does it for me"],
      ["socratic_mentor", "Teaches me"],
    ],
    { help: "The safety rules stay the same." },
  ),
  fold(
    "character-more",
    "More about how she talks",
    field(
      "How she greets you",
      text("char-greetingStyle", { maxlength: "160", placeholder: "Warm and concise" }),
    ),
    field(
      "Her background story",
      el("textarea", {
        id: "char-bio",
        rows: "3",
        maxlength: "800",
        placeholder: "A few sentences, if you like.",
      }),
    ),
    toggle("char-thirdPerson", "She says her name instead of \"I\"", {
      help: "Turn it off for a character of your own that should talk like everyone else.",
    }),
  ),
];

export const CHARACTER_LOOK_NODES: readonly PanelNode[] = [
  row("Character in use", [el("span", { id: "char-source", class: "mcp-badge mcp-badge-off" }, "Astra Navi")]),
  row(
    "Bring your own",
    [
      actions(
        button("char-import-model", "3D model…"),
        button("char-import-card", "Persona card…"),
        button("char-load-bundle", "Character file…"),
      ),
    ],
    {
      help:
        "A 3D model (.vrm, .pmx) changes her look, a card (.json, .png) how she talks, a character file (.bundle) both and her voice. The text in a card is cleaned on this PC first, so it cannot misuse her tools.",
      after: [status("char-status")],
    },
  ),
  row("Back to the built-in Astra", [button("char-reset", "Reset her", "danger")]),
];

export const DESKTOP_NODES: readonly PanelNode[] = [
  field(
    "Where she stands",
    select("windowMode", [
      ["floating", "Free on the desktop"],
      ["solid-docked", "In a window"],
    ]),
    { help: "A window also works where see-through ones do not, for example when you record the screen." },
  ),
  toggle("lowPowerStage", "Use less power for her picture", { help: "Good for laptops on battery." }),
  toggle("goWhereSheWorks", "She goes to the window she works in", {
    help: "When this is off, she stays where she is and shows her work there.",
  }),
  toggle("windowPerching", "She may sit on your windows", {
    help:
      "She rides along when you move or resize the window and steps out of the way of the mouse. She only knows where the window is, not what is in it.",
    after: [status("windowPerching-status")],
  }),
  toggle("startAtLogin", "Start when I log in"),
  fold(
    "shortcuts",
    "Keyboard shortcuts",
    el(
      "div",
      { class: "hotkeys-grid" },
      ...(
        [
          ["hotkey-ptt", "Talk to her", "CommandOrControl+Shift+Space"],
          ["hotkey-summon", "Show or hide her", "Alt+Shift+A"],
          ["hotkey-click", "Let clicks go through her", "Alt+Shift+T"],
          ["hotkey-mark", "Mark what you selected (A, then B)", "Alt+Shift+M"],
          ["hotkey-dismiss", "Forget both marks", "Alt+Shift+N"],
        ] as const
      ).map(([id, name, example]) =>
        el(
          "label",
          { class: "hotkey-field" },
          el("span", { class: "why" }, name),
          text(id, { maxlength: "40", placeholder: `e.g. ${example}` }),
        ),
      ),
      el(
        "div",
        { class: "hotkey-actions" },
        button("hotkey-save", "Use these shortcuts", ""),
        status("hotkey-status"),
      ),
    ),
  ),
  fold(
    "desktop-more",
    "Technical details",
    toggle("hologramMode", "Hologram mode (off-axis 3D and eye contact)", {
      help:
        "Off by default. The webcam follows your head, and her picture shifts as if she stood behind the glass. The pictures are 32×24, grey, held in memory only, and never saved or sent. It pauses during games, while she has her hands off, while the screen is locked and while she is hidden.",
      after: [status("hologramMode-status")],
    }),
    toggle("stageFullFrameRate", "Full frame rate on any refresh rate", {
      help:
        "On screens with 144, 165 or 200 Hz she keeps the full frame rate instead of a lower one (48 on 144 Hz). It uses a bit more power, and frames are spaced a little less evenly. Off while she uses less power.",
    }),
  ),
];

export const WATCH_SWITCHES_NODES: readonly PanelNode[] = [
  toggle("morningBriefing", "Say good morning", { help: "A short look at your day, once each morning." }),
  toggle("doNotDisturb", "Do not disturb", {
    help: "She only speaks up about things you asked to be told.",
  }),
];

// ---- Voice ----------------------------------------------------------------------------------

export const VOICE_CORE_NODES: readonly PanelNode[] = [
  field("Language", select("language")),
  field("Her voice", select("voice"), { help: help("", { id: "voice-note" }) }),
  field(
    "Speaking speed",
    el(
      "span",
      { class: "range" },
      el("input", {
        id: "speed",
        type: "range",
        min: "0.8",
        max: "1.3",
        step: "0.05",
        "aria-label": "Speaking speed",
      }),
      el("output", { id: "speed-shown", for: "speed" }),
    ),
  ),
  field(
    "She speaks aloud",
    select("speak", [
      ["when-spoken-to", "When you speak to her"],
      ["always", "Always"],
      ["never", "Never"],
    ]),
  ),
  toggle("alwaysListening", "Listen for her name", {
    help: "The microphone stays on. Speech is checked for her name on this PC and dropped.",
  }),
  toggle("needsName", "Only answer to her name"),
  field(
    "Other names she answers to",
    text("otherNames", { placeholder: "Computer, Navi" }),
    {
      help: 'With commas between them. Useful when "Astra" keeps being misheard.',
      after: [
        el("span", {
          id: "otherNames-warning",
          class: "why care",
          role: "status",
          "aria-live": "polite",
          hidden: "",
        }),
      ],
    },
  ),
];

export const VOCABULARY_NODES: readonly PanelNode[] = [
  el(
    "p",
    { id: "vocabulary-intro", class: "note" },
    "Teach her how a word is written and said. Only what you add here is used.",
  ),
  el("ul", { id: "vocabulary-list", class: "devices" }),
  el(
    "form",
    { id: "vocabulary-form", class: "machine-form", autocomplete: "off" },
    field("Word", text("vocabulary-term", { maxlength: "40", placeholder: "NSL" })),
    field("Heard as", text("vocabulary-heard", { placeholder: "en es el" }), {
      help: "Up to five, with commas between them.",
    }),
    field("Say it as", text("vocabulary-say", { maxlength: "60", placeholder: "N S L" })),
    row("", [el("button", { id: "vocabulary-add", type: "submit" }, "Add")], {
      after: [status("vocabulary-note")],
    }),
  ),
];

export const SUBTITLES_NODES: readonly PanelNode[] = [
  toggle("liveSubtitles", "Live subtitles", {
    help:
      "Captions at the bottom of the screen for what this PC plays, translated into English if you like. Off by default. Sound and captions stay in memory and are never saved or sent. They stop while she has her hands off and while the screen is locked.",
    after: [status("liveSubtitles-status")],
  }),
  field(
    "What you watch",
    select("liveSubtitles-mode", [
      ["ja-en", "Japanese, into English"],
      ["auto-en", "Any language, into English"],
      ["transcribe", "The language spoken"],
      ["calls", "Calls"],
    ]),
  ),
  toggle("liveSubtitles-dualLine", "Show the original line above the translation"),
  toggle("liveSubtitles-includeMicInCalls", "Caption my microphone in calls too", {
    id: "liveSubtitles-callsMic-row",
    help: 'Off by default. Only while subtitles are on and set to "Calls". What you say is marked "You".',
  }),
  toggle("liveSubtitles-callsTranslate", "Translate callers into English", {
    id: "liveSubtitles-callsTranslate-row",
    help: "Off by default: calls are written down in the language spoken.",
  }),
];

// ---- Brain & speed --------------------------------------------------------------------------

export const MIND_LANGUAGE_NODES: readonly PanelNode[] = [
  field(
    "Fall asleep when not used",
    select("idleUnloadMinutes", [
      ["2", "After 2 minutes"],
      ["5", "After 5 minutes"],
      ["10", "After 10 minutes"],
      ["30", "After 30 minutes"],
      ["0", "Never"],
    ]),
    { help: "Asleep, she gives the graphics memory back. Waking up takes a few seconds." },
  ),
  field(
    "Time to think",
    select("thinkingTokens", [
      ["0", "None, answer at once"],
      ["128", "A moment"],
      ["256", "Normal"],
      ["512", "Longer"],
    ]),
    { help: "Longer is better for hard questions, and slower." },
  ),
];

// ---- Memory ---------------------------------------------------------------------------------

export const MEMORY_TOP_NODES: readonly PanelNode[] = [
  row(
    "Her notes",
    [
      actions(
        el("span", { id: "notes", class: "why" }),
        el("button", { type: "button", class: "quiet", "data-open": "learned" }, "Open as text"),
      ),
    ],
    { help: help("", { id: "memory-ownership-path" }) },
  ),
  el(
    "div",
    { class: "row memory-find" },
    el("span", { class: "what visually-hidden" }, "Find a note"),
    el("input", {
      id: "memory-search",
      type: "search",
      placeholder: "Find a note",
      "aria-label": "Find a note",
      autocomplete: "off",
    }),
    select(
      "memory-filter-kind",
      [
        ["all", "Everything"],
        ["pinned", "Pinned"],
        ["review", "Needs a look"],
        ["profile", "About you"],
        ["preference", "What you like"],
        ["project", "Projects"],
        ["fact", "Facts"],
        ["topic", "Topics"],
        ["skill", "How to do things"],
        ["episode", "What happened"],
      ],
      { "aria-label": "Show which notes" },
    ),
  ),
  el("ul", { id: "memory-list", class: "machines" }),
  el(
    "form",
    { id: "memory-add-form", class: "machine-form", autocomplete: "off" },
    el(
      "div",
      { class: "row memory-add" },
      el("span", { class: "what" }, "Tell her something to remember"),
      el("input", {
        id: "memory-add-text",
        type: "text",
        maxlength: "400",
        placeholder: "I prefer metric units and short answers",
        "aria-label": "Tell her something to remember",
      }),
      select(
        "memory-add-kind",
        [
          ["fact", "Fact"],
          ["preference", "What you like"],
          ["profile", "About you"],
          ["project", "Project"],
          ["episode", "What happened"],
        ],
        { "aria-label": "What kind of note" },
      ),
      el(
        "label",
        { class: "machine-look" },
        el("input", { id: "memory-add-pin", type: "checkbox" }),
        el("span", null, "Always in mind"),
      ),
      el("button", { id: "memory-add-submit", type: "submit" }, "Save note"),
      status("memory-status"),
    ),
  ),
  el(
    "div",
    { id: "memory-set-aside-block", hidden: "" },
    el("h3", null, "Set aside"),
    el(
      "p",
      { class: "note" },
      "Notes she merged or replaced while you were away, and notes you set aside when you kept another. After 30 days they are forgotten. Restore brings one back as it was.",
    ),
    el("ul", { id: "memory-set-aside", class: "machines" }),
  ),
  row(
    "Find notes by meaning",
    [button("recall-model-download", "Download (135 MB)")],
    { after: [status("recall-model-status")] },
  ),
];

export const CONVERSATION_NODES: readonly PanelNode[] = [
  toggle("keepConversations", "Keep past conversations", { help: help("", { id: "exchanges" }) }),
  row("Forget past conversations", [button("forget", "Forget them all…", "danger")]),
];

// ---- Phone & devices --------------------------------------------------------------------------

export const PAIRED_DEVICES_NODES: readonly PanelNode[] = [
  list("Connected devices", "devices", { id: "station-devices", hidden: true }),
  list("Tasks you can follow on your phone", "pinned-missions", {
    id: "station-missions",
    hidden: true,
    after: [help("", { id: "pinned-mission-note" })],
  }),
  toggle("pingPhone", "Send reminders to my phone too", {
    id: "ping-row",
    hidden: true,
    help: "Through KDE Connect, when the phone is paired there and in reach.",
  }),
];

export const SIGN_IN_NODES: readonly PanelNode[] = [
  el(
    "p",
    { class: "note" },
    "Your phone asks for this name and password each time it opens her page. You set and change them only here. A change signs every device out.",
  ),
  el("p", { id: "signin-state", class: "signin-state", role: "status" }),
  el(
    "div",
    { id: "reset-asked", class: "banner", role: "alert", hidden: "" },
    el("p", { id: "reset-asked-text" }),
    button("reset-dismiss", "Dismiss"),
  ),
  el(
    "form",
    { id: "signin-form", class: "machine-form", autocomplete: "off" },
    field(
      "Name",
      text("signin-name", {
        maxlength: "32",
        autocapitalize: "none",
        spellcheck: "false",
        required: "",
      }),
      { help: "3 to 32 letters, digits, dots, dashes or underscores." },
    ),
    field(
      "New password",
      el("input", {
        id: "signin-password",
        type: "password",
        maxlength: "200",
        autocomplete: "new-password",
        required: "",
      }),
      {
        help:
          "At least 8 characters. It is not kept anywhere: only a scrambled form that cannot be turned back into it.",
      },
    ),
    field(
      "The same password again",
      el("input", {
        id: "signin-again",
        type: "password",
        maxlength: "200",
        autocomplete: "new-password",
        required: "",
      }),
    ),
    row("", [el("button", { id: "signin-save", type: "submit" }, "Save name and password")], {
      after: [status("signin-note")],
    }),
  ),
];

// ---- Privacy & safety -------------------------------------------------------------------------

export const SAFETY_HANDS_NODES: readonly PanelNode[] = [
  toggle("handsOff", "Hands off", {
    care: true,
    help: "She can talk and look things up, and change nothing. It stops what she is doing.",
  }),
  toggle("workInPrograms", "She may work inside other programs", { help: help("", { id: "hands-note" }) }),
  toggle("keepAccessibilityOn", "Read what I select in Firefox and Konsole", {
    id: "keepAccessibilityOn-row",
    help:
      "Needed to mark text there. Programs use a little more memory while it is on (Firefox: about 35 MB on a long page; no measurable processor time).",
  }),
];

export const SENSES_TOP_NODES: readonly PanelNode[] = [
  toggle("lookWithoutAsking", "She may look at the screen without asking", {
    help: "Otherwise she asks each time. The picture never leaves this PC.",
  }),
  toggle("watch", "She knows what you are working on", {
    help:
      "She sees which program and window you are in, can say what you did earlier, and speaks up when a small window looks like an error. Password managers, private browsing, sign-in windows, chat and mail are not read.",
  }),
  field("Never read these programs", text("watchSkip", { placeholder: "signal, thunderbird" }), {
    help: "With commas between them. They are added to the built-in list.",
  }),
  toggle("hearPc", "She remembers what this PC just played", {
    help:
      "The last minute and a half of sound stays in memory, so you can ask what was just said. It is never saved. Calls are heard too.",
  }),
];

export const SENSES_BOTTOM_NODES: readonly PanelNode[] = [
  toggle("webcamPresence", "She notices when you come back", {
    help:
      "Off by default. The webcam sees your head move, wakes her when you return and moves her picture a little. The pictures are 32×24, grey, held in memory only, and never saved or sent. It pauses during games, while she has her hands off, while the screen is locked and while she is hidden.",
    after: [status("webcamPresence-status")],
  }),
];

export const PRESENCE_LOCK_NODES: readonly PanelNode[] = [
  toggle("presenceLockOnAway", "Lock this PC when my phone leaves", {
    help: "Off by default. Works when a paired phone reports that you are away.",
  }),
];

export const OFFLINE_NODES: readonly PanelNode[] = [
  row(
    "Going online",
    [
      el(
        "span",
        { class: "backup-actions" },
        el("span", { id: "offline-status", class: "mcp-badge mcp-badge-ok" }, "Online"),
        button("offline-check-btn", "Check now"),
      ),
    ],
    {},
  ),
  toggle("offlineForced", "Stay offline", {
    help: "No online services and no tools on other computers, even when the internet works.",
  }),
  toggle("offlineAutoDetect", "Notice by herself when the internet is gone", {
    help: "She watches the network connection and tests it from time to time.",
  }),
  row("Waiting to send", [button("offline-replay-btn", "Send now")], {
    help: "Things she could not do while offline.",
  }),
];

export const RECORD_NODES: readonly PanelNode[] = [
  row("Everything she has done", [
    el("button", { type: "button", class: "quiet", "data-open": "actions" }, "Open the list"),
  ]),
];

// ---- Updates & backup -------------------------------------------------------------------------

export const UPDATES_NODES: readonly PanelNode[] = [
  row("Astra Navi", [button("check-updates", "Check for updates", "")], {
    id: "this-version",
    after: [status("update-status")],
  }),
];

export const BACKUP_NODES: readonly PanelNode[] = [
  row(
    "Backup",
    [
      actions(
        button("export-profile", "Make a backup…", ""),
        button("import-profile", "Restore a backup…"),
      ),
    ],
    {
      after: [
        status(
          "profile-status",
          "One file with your settings, her memory, calendars and tasks, locked with a password you choose. Use it to move to another PC as well.",
        ),
      ],
    },
  ),
  el(
    "dialog",
    {
      id: "profile-passphrase-dialog",
      class: "passphrase-dialog",
      "aria-labelledby": "passphrase-dialog-title",
    },
    el(
      "form",
      { id: "profile-passphrase-form", method: "dialog", autocomplete: "off" },
      el("h3", { id: "passphrase-dialog-title" }, "Password for the backup"),
      el("p", { id: "passphrase-dialog-hint", class: "why" }),
      el(
        "label",
        { class: "hotkey-field" },
        el("span", { class: "why" }, "Password"),
        el("input", {
          id: "profile-passphrase-input",
          type: "password",
          maxlength: "512",
          autocomplete: "off",
        }),
      ),
      el(
        "label",
        { id: "profile-passphrase-confirm-wrap", class: "hotkey-field" },
        el("span", { class: "why" }, "The same password again"),
        el("input", {
          id: "profile-passphrase-confirm",
          type: "password",
          maxlength: "512",
          autocomplete: "off",
        }),
      ),
      el("p", { id: "profile-passphrase-error", class: "why disk-warn", role: "alert", hidden: "" }),
      actions(
        el("button", { id: "profile-passphrase-submit", type: "submit" }, "Continue"),
        button("profile-passphrase-cancel", "Cancel"),
      ),
    ),
  ),
];

export const RECOVERY_NODES: readonly PanelNode[] = [
  el(
    "div",
    { id: "encryption-panel", class: "row" },
    el("span", { class: "what" }, "Recovery key"),
    el(
      "div",
      { class: "enc-status-wrap" },
      el("span", { id: "enc-status-badge", class: "mcp-badge mcp-badge-ok" }, "Locked with a key"),
      button("enc-reveal-key", "Make a new key…"),
    ),
    el("span", { id: "enc-status-note", class: "why" }),
    el(
      "div",
      { id: "enc-recovery-key-box", class: "enc-key-box", hidden: "" },
      el(
        "p",
        { class: "why" },
        "This is your new recovery key. The old one no longer works. Write it down or keep it in a password manager: it is not stored anywhere.",
      ),
      el("code", { id: "enc-recovery-key-value", class: "firewall-cmd" }),
      el("button", { id: "enc-recovery-key-ack", type: "button" }, "I have saved it"),
      button("enc-hide-key", "Hide it"),
    ),
  ),
  el(
    "form",
    { id: "enc-set-passphrase-form", autocomplete: "off" },
    el(
      "div",
      { class: "row setting" },
      el("label", { class: "what", for: "enc-recovery-passphrase" }, "Recovery password"),
      actions(
        el("input", {
          id: "enc-recovery-passphrase",
          type: "password",
          maxlength: "512",
          autocomplete: "off",
        }),
        el("button", { id: "enc-set-passphrase-btn", type: "submit" }, "Save it"),
      ),
      status(
        "enc-passphrase-status",
        "One of your own choice. It opens her memories as the recovery key does.",
      ),
    ),
  ),
];

export const SUPPORT_NODES: readonly PanelNode[] = [
  row("Check that she is well", [
    el("button", { type: "button", class: "quiet", "data-open": "self-check" }, "Run a check"),
  ], { help: "Looks at her parts and the space on the disk." }),
  row("Report for support", [button("export-support-bundle", "Save a report…")], {
    after: [
      status(
        "support-bundle-status",
        "Holds the hardware, the self-check and the last errors, with keys, addresses and folder names taken out. Your talks and her notes are not collected.",
      ),
    ],
  }),
];
