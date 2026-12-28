import { UNOFFICIAL_NOTICE } from "../shared/ipc.ts";
import { ACTION_WORDS, LINK_WORDS, QUESTION_WORDS } from "../shared/plainWords.ts";
import { STATION_SCRIPT } from "./stationPageScript.ts";
import { STATION_STYLE } from "./stationPageStyle.ts";

/**
 * The page her station serves to the user's other devices: a talk with her, made for one
 * hand on a tall phone. The phone apps show this same page. It is one document with
 * nothing fetched from anywhere else, and it holds no picture of the bundled character and
 * no part of its model. Still pictures of the bundled character are asked for by the script
 * from this same PC, only after someone has signed in on a paired device; every other view,
 * and any imported character, shows the drawn portrait.
 *
 * Whatever she or anyone else wrote is put on the page as text, never as markup. The page
 * text holds no address, no inline handler and no inline style: icons are written out as
 * paths, and the script copies its own from the template below.
 *
 * Every sheet is a `<dialog>`: the browser keeps the focus inside, makes the page behind it
 * inert and closes it with Escape.
 */

function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

const ICONS = {
  ask: '<circle cx="12" cy="12" r="8.5"/><path d="M9.6 9.7a2.4 2.4 0 1 1 3.5 2.1c-.7.4-1.1.9-1.1 1.7M12 16.3h.01"/>',
  bell: '<path d="M6 10a6 6 0 0 1 12 0c0 5 2 6.5 2 6.5H4S6 15 6 10z"/><path d="M10 20a2.2 2.2 0 0 0 4 0"/>',
  busy: '<path d="M12 3.8a8.2 8.2 0 1 1-7.6 5.1"/>',
  calendar:
    '<rect x="4" y="5.5" width="16" height="14.5" rx="2.5"/><path d="M4 10h16M8.5 3.5v4M15.5 3.5v4"/>',
  camera:
    '<path d="M4 8.5A1.5 1.5 0 0 1 5.5 7h2.3l1.4-2.2h5.6L16.2 7h2.3A1.5 1.5 0 0 1 20 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5z"/><circle cx="12" cy="13" r="3.4"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  cloud: '<path d="M7 18.5a4 4 0 0 1-.5-8 5.5 5.5 0 0 1 10.7 1.3 3.4 3.4 0 0 1-.2 6.7z"/>',
  copy: '<rect x="8.5" y="8.5" width="11.5" height="11.5" rx="2.5"/><path d="M15.5 8.5V6.5A2.5 2.5 0 0 0 13 4H6.5A2.5 2.5 0 0 0 4 6.5V13a2.5 2.5 0 0 0 2.5 2.5h2"/>',
  dots: '<path d="M6 12h.01M12 12h.01M18 12h.01" stroke-width="3"/>',
  down: '<path d="M5 9l7 7 7-7"/>',
  finger:
    '<path d="M7 19c-1-2-1.5-4.2-1.5-6.5a6.5 6.5 0 0 1 13 0c0 1.5 0 3-.3 4.5M10 20.5c-1-2.5-1.3-5-1.3-8a3.3 3.3 0 0 1 6.6 0c0 3 .2 5-.6 8M12 12.5c0 3 .2 5.5-.2 8"/>',
  folder:
    '<path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h3.4l2.2 2.5h7.4A2.5 2.5 0 0 1 21 10v6.5A2.5 2.5 0 0 1 18.5 19h-13A2.5 2.5 0 0 1 3 16.5z"/>',
  history: '<path d="M4 12a8 8 0 1 0 2.5-5.8L4 8.5M4 4v4.5h4.5M12 8v4.5l3 1.8"/>',
  home: '<path d="M4 11l8-7 8 7v7.5a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5z"/><path d="M10 20v-5.5h4V20"/>',
  info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5M12 8h.01"/>',
  lock: '<rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/>',
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3"/>',
  minus: '<path d="M6 12h12"/>',
  moon: '<path d="M19.5 14.5A8 8 0 0 1 9.5 4.5a8 8 0 1 0 10 10z"/>',
  offline:
    '<path d="M4 4l16 16M8.5 15.5a5 5 0 0 1 6-.8M5 12a10 10 0 0 1 4.5-2.6M13.5 9.1A10 10 0 0 1 19 12"/><path d="M12 19h.01" stroke-width="3"/>',
  out: '<path d="M10 4.5H6.5A2.5 2.5 0 0 0 4 7v10a2.5 2.5 0 0 0 2.5 2.5H10M14.5 8l4 4-4 4M18.5 12H9.5"/>',
  pc: '<rect x="3.5" y="4.5" width="17" height="11.5" rx="2"/><path d="M9 20h6M12 16v4"/>',
  phone: '<rect x="6.5" y="3" width="11" height="18" rx="2.5"/><path d="M11 17.8h2"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  right: '<path d="M9 5l7 7-7 7"/>',
  sliders:
    '<path d="M4 8h9M17 8h3M4 16h3M11 16h9"/><circle cx="15" cy="8" r="2"/><circle cx="9" cy="16" r="2"/>',
  stop: '<rect x="7" y="7" width="10" height="10" rx="2.5" fill="currentColor"/>',
  stopping:
    '<circle cx="12" cy="12" r="8.5"/><rect x="9" y="9" width="6" height="6" rx="1.5" fill="currentColor"/>',
  tasks: '<path d="M4 6.5l1.5 1.5L8 5.5M4 13l1.5 1.5L8 12M11.5 7H20M11.5 13.5H20M11.5 19.5H17"/>',
  undo: '<path d="M8.5 5L4 9.5 8.5 14"/><path d="M4 9.5h10a5.5 5.5 0 0 1 0 11h-3"/>',
  unlink:
    '<path d="M10 7L12 5a4.2 4.2 0 0 1 6 6l-2 2M14 17l-2 2a4.2 4.2 0 0 1-6-6l2-2M4 4l16 16"/>',
  up: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  watch:
    '<rect x="6.5" y="6.5" width="11" height="11" rx="3.5"/><path d="M9 6.5l.6-3h4.8l.6 3M9 17.5l.6 3h4.8l.6-3M12 9.8V12l1.5 1"/>',
  update: '<path d="M12 4v10.5M7.5 10.5L12 15l4.5-4.5"/><path d="M5 19.5h14"/>',
  warn: '<path d="M12 4.5l8.5 15h-17z"/><path d="M12 10.5v4M12 17h.01"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
} as const;

type IconName = keyof typeof ICONS;

function icon(name: IconName, extra = ""): string {
  return `<svg class="i${extra}" data-icon="${name}" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${ICONS[name]}</svg>`;
}

/** The icons the script puts on the page itself, copied from a template. */
const SCRIPT_ICONS: readonly IconName[] = [
  "ask",
  "bell",
  "busy",
  "check",
  "clock",
  "copy",
  "dots",
  "down",
  "folder",
  "home",
  "right",
  "tasks",
  "undo",
  "warn",
];

const iconButton = (id: string, name: IconName, label: string): string =>
  `<button type="button" class="icon-btn" id="${id}" aria-label="${label}">${icon(name)}</button>`;

/** The head of a sheet: what it is, and the way out at the top right. */
const sheetHead = (title: string, id: string, close: string): string =>
  `<div class="sheet-head"><h2 id="${id}" tabindex="-1">${title}</h2><button type="button" class="icon-btn" data-close aria-label="${close}">${icon("x")}</button></div>`;

const arrow = icon("right", " i-s");

/** A row that opens something. `rest` are its other attributes, `extra` stands at the end. */
const goRow = (
  id: string,
  name: IconName,
  words: string,
  sub = "",
  extra = "",
  rest = "",
): string =>
  `<button type="button" class="row" id="${id}"${rest}>${icon(name)}<span class="row-words">${words}${sub}</span>${extra}${arrow}</button>`;

const sub = (words: string, id = ""): string =>
  `<span class="sub"${id ? ` id="${id}"` : ""}>${words}</span>`;

const toggleRow = (id: string, name: IconName, words: string, under: string): string =>
  `<label class="row" for="${id}">${icon(name)}<span class="row-words">${words}${under}</span><span class="switch"><input type="checkbox" role="switch" id="${id}"><span></span></span></label>`;

const about = '<button type="button" class="link-btn" data-about>About Astra Navi</button>';

const idea = (name: IconName, words: string, say = words): string =>
  `<li><button type="button" class="row" data-say="${say}">${icon(name)}<span class="row-words">${words}</span></button></li>`;

/** The strip above the message box: at most one is on the screen (`syncStrip` in the script). */
const strip = (
  id: string,
  name: IconName,
  title: string,
  under: string,
  button: string,
  extra = "",
): string =>
  `<div class="strip${extra}" id="${id}" hidden>${icon(name)}<div>${title}${under}</div>${button}</div>`;

const COMMANDS = [
  "status",
  "ping",
  "chat",
  "mission_list",
  "mission_status",
  "mission_steer",
  "mission_stop",
  "workflow_list",
  "workflow_run",
  "queue_list",
  "queue_cancel",
  "export_memory",
  "sync_memory",
  "wake_node",
  "coach_start",
  "coach_next",
  "coach_stop",
  "stop",
  "cancel",
] as const;

/** A level of a voice, drawn once; the script lets it follow the microphone. */
const WAVE = [
  6, 10, 16, 9, 20, 13, 26, 17, 9, 22, 28, 15, 8, 18, 24, 12, 19, 10, 6, 14, 21, 11, 7, 15, 9, 5,
]
  .map((height, at) => `M${(4 + at * 6.9).toFixed(1)} ${16 - height / 2}v${height}`)
  .join("");

/** The way in: pairing, and signing in on a paired device. She is only drawn here. */
function gateViews(): string {
  return `<div class="gate" id="gate">
<div class="strip strip-care" id="offline-shell-banner" hidden>${icon("offline")}<div><b id="offline-shell-text" role="status">Can't reach your PC</b><span class="sub">It may be off or asleep.</span></div><button type="button" class="btn" id="offline-shell-retry">Try now</button></div>
<main id="pair" class="pair sky" hidden>
  <div class="her-slot" id="her-slot-pair"></div>
  <h1>Let's find each other</h1>
  <ol class="steps">
    <li><span>1</span><p>On your PC, open Astra's <strong>Settings</strong></p></li>
    <li><span>2</span><p>Choose <strong>Phone &amp; devices</strong></p></li>
    <li><span>3</span><p>Press <strong>Show a pairing code</strong></p></li>
  </ol>
  <form class="form" id="pair-form">
    <div>
      <label for="code"><span>The six digits from your PC</span></label>
      <span class="code"><input id="code" name="code" inputmode="numeric" pattern="[0-9 ]*" autocomplete="one-time-code" maxlength="7" aria-describedby="code-note pair-problem" required><i aria-hidden="true"></i><i aria-hidden="true"></i><i aria-hidden="true"></i><i aria-hidden="true"></i><i aria-hidden="true"></i><i aria-hidden="true"></i></span>
      <p class="problem" id="pair-problem" role="alert"></p>
    </div>
    <label for="name"><span>Name for this phone</span><input class="input" id="name" name="name" maxlength="40" autocomplete="off" placeholder="Phone"></label>
    <button type="submit" class="btn btn-main btn-wide" id="pair-button">Connect</button>
  </form>
  <p class="about"><span class="meta" id="code-note">The code works for five minutes.</span><br>${about}</p>
</main>
<main id="sign" class="pair sky" hidden>
  <div class="her-slot" id="her-slot-sign"></div>
  <section id="no-account" hidden>
    <h1>Choose a password first</h1>
    <p class="lead">Your phone is connected. Before anyone can talk to her from here, she needs a name and a password from you. On your PC, open Astra's <strong>Settings</strong> and choose <strong>Phone &amp; devices</strong>.</p>
    <button type="button" class="btn btn-main btn-wide" id="account-check">I've set them</button>
    <p class="note" id="account-note" role="status"></p>
  </section>
  <section id="sign-in" hidden>
    <h1>Good to see you</h1>
    <p class="lead">Use the name and password you chose on your PC.</p>
    <div id="unlock-box" hidden><button type="button" class="btn btn-main btn-wide" id="unlock">${icon("finger")}<span id="unlock-words">Open with fingerprint</span></button></div>
    <form class="form" id="sign-form">
      <label for="sign-name"><span>Name</span><input class="input" id="sign-name" name="username" maxlength="32" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required></label>
      <div>
        <label for="sign-password"><span>Password</span><input class="input" id="sign-password" name="password" type="password" maxlength="200" autocomplete="current-password" aria-describedby="sign-problem" required></label>
        <p class="problem" id="sign-problem" role="alert"></p>
      </div>
      <button type="submit" class="btn btn-main btn-wide" id="sign-button">Sign in</button>
    </form>
    <p class="about"><button type="button" class="link-btn" id="reset">Forgot the password?</button></p>
    <p class="note" id="reset-note" role="status"></p>
  </section>
  <p class="about"><span class="meta">She asks again each time this is opened, and after half an hour without use.</span><br>${about}</p>
</main>
</div>`;
}

function talkView(): string {
  return `<main id="talk" class="app" hidden>
  <h1 class="visually-hidden">Astra Navi</h1>
  <header class="topbar" id="topbar">
    <button type="button" class="who" id="her-open" aria-haspopup="dialog">
      <span class="portrait" id="mark" data-state="here"><canvas id="mark-drawn" width="88" height="88"></canvas></span>
      <span class="who-words"><span class="who-name">Astra</span><span class="who-state"><span id="link">${LINK_WORDS.notConnected}</span><span id="activity"></span></span></span>
      <span class="visually-hidden">. Open her page</span>
    </button>
    <span class="visually-hidden" id="mood" data-mood="neutral">Astra is here</span>
    ${iconButton("menu-open", "menu", "Settings")}
  </header>
  <div class="talk" id="scroll" tabindex="0" role="region" aria-label="Conversation">
    <section class="first" id="start">
      <div class="her-slot" id="her-slot-start"></div>
      <div class="first-words">
        <h2 id="greeting">Hi, I'm here!</h2>
        <p id="greeting-words">I live on your PC. Ask me anything, or start with one of these.</p>
      </div>
      <ul class="rows ideas" id="chips" aria-label="Some places to start">
        ${idea("cloud", "What's the weather tomorrow?")}
        ${idea("bell", "Remind me in 20 minutes to…", "Remind me in 20 minutes to ")}
        ${idea("calendar", "What's on my calendar?")}
        ${idea("pc", "How is my PC doing?")}
      </ul>
      <p class="about">${about}</p>
    </section>
    <ol class="thread" id="thread" aria-live="polite" aria-label="Conversation"></ol>
    <span class="visually-hidden" id="outbox-count" role="status"></span>
    <div class="outbox" id="outbox" hidden>
      <ol class="thread" id="outbox-list" aria-label="${LINK_WORDS.waitingToSend}"></ol>
      <div class="outbox-foot"><button type="button" class="link-btn" id="outbox-clear" hidden>Remove all</button></div>
    </div>
  </div>
  <footer class="foot" id="foot">
    <button type="button" class="jump" id="jump" hidden>${icon("down", " i-s")}<span id="jump-words">New reply</span></button>
    ${strip("ask-strip", "ask", '<b id="ask-strip-title" role="status"></b>', sub("", "ask-strip-sub"), '<button type="button" class="btn btn-ask" id="ask-open">Answer</button>', " strip-ask")}
    ${strip("camera-strip", "camera", '<b role="status">Your PC would like one photo</b>', sub("", "camera-strip-sub"), '<button type="button" class="btn" id="camera-open">Look</button>')}
    ${strip("offline", "offline", '<b id="offline-words" role="status"></b>', '<span class="sub">Messages go out by themselves when it\'s back. <span id="offline-count" aria-hidden="true"></span></span>', '<button type="button" class="btn" id="retry">Try now</button>', " strip-care")}
    ${strip("watch-strip", "watch", '<b id="watch-strip-title" role="status"></b>', sub("Type its code here to allow it."), '<button type="button" class="btn" id="watch-strip-open">Open</button>')}
    ${strip("handoff-banner", "pc", '<b id="handoff-banner-title" role="status"></b>', sub("", "handoff-banner-meta"), `<button type="button" class="btn" id="handoff-claim">Go on</button><button type="button" class="icon-btn" id="handoff-dismiss" aria-label="Not now">${icon("x")}</button>`)}
    ${strip("task-strip", "tasks", '<b id="task-strip-title"></b>', sub("", "task-strip-sub"), '<button type="button" class="btn" id="task-open">Show</button>')}
    ${strip("app-hint", "phone", "<b>There is an app for this phone</b>", sub("It opens straight to her."), `<button type="button" class="btn" id="app-hint-open">Get it</button><button type="button" class="icon-btn" id="app-hint-later" aria-label="Not now">${icon("x")}</button>`)}
    <form class="composer" id="say-form">
      <div class="box"><textarea id="say" rows="1" maxlength="2000" placeholder="Message Astra" aria-label="Message to Astra" enterkeyhint="send"></textarea></div>
      <button type="button" class="round voice-hold" id="voice-hold" aria-label="Talk to her" aria-pressed="false">${icon("mic", " voice-mic-icon")}</button>
      <button type="button" class="round" id="voice-interrupt" aria-label="${ACTION_WORDS.stopReply}" hidden>${icon("stop")}</button>
      <button type="button" class="round" id="stop" aria-label="${ACTION_WORDS.stopReply}" hidden>${icon("stop")}</button>
      <button type="submit" class="round" id="send" aria-label="Send" hidden>${icon("up")}</button>
    </form>
  </footer>
  <footer class="hearing" id="hearing" hidden>
    <div><p class="hearing-words" id="hearing-words" role="status"></p><p class="sub" id="hearing-hint">Tap the arrow when you're done.</p></div>
    <div class="hearing-row">
      <button type="button" class="btn" id="voice-cancel">Cancel</button>
      <svg class="wave" viewBox="0 0 180 32" preserveAspectRatio="xMidYMid meet" aria-hidden="true" focusable="false"><path id="wave" d="${WAVE}"/></svg>
      <time id="hearing-time">0:00</time>
      <button type="button" class="round round-hers" id="voice-send" aria-label="Send what I said">${icon("up")}</button>
    </div>
  </footer>
  <aside class="beside" id="beside" aria-label="Questions and tasks" hidden>
    <div id="beside-ask"></div>
    <section class="group" id="beside-tasks" hidden><h3>${QUESTION_WORDS.runningTasks}</h3><ul class="rows"><li>${goRow("beside-task", "tasks", '<span id="beside-task-title"></span>', sub("", "beside-task-sub"))}</li></ul></section>
  </aside>
</main>`;
}

/** What she asks, what the PC asks of the phone's camera, and whether it is really the user. */
function questionSheets(): string {
  return `<dialog class="sheet ask-sheet" id="ask-sheet" aria-label="${QUESTION_WORDS.heading}">
  <section class="asks" id="asks" aria-label="${QUESTION_WORDS.waiting}" hidden></section>
</dialog>
<dialog class="sheet" id="camera-sheet" aria-labelledby="camera-title">
  ${sheetHead("Your PC would like one photo", "camera-title", "Back to the talk")}
  <div class="sheet-body" tabindex="0"><section class="camera-asks" id="camera-asks" aria-label="Photos your PC would like" hidden></section></div>
  <div></div>
</dialog>
<input type="file" id="camera-file" accept="image/jpeg,image/png,image/*" capture="environment" hidden>
<dialog class="sheet" id="stepup-sheet" aria-labelledby="stepup-title">
  <div class="sheet-head"><h2 id="stepup-title" tabindex="-1">Is it you?</h2>${iconButton("stepup-dismiss", "x", "Back to the question")}</div>
  <div class="sheet-body" id="stepup-banner" hidden><p id="stepup-text">For this she wants to be sure. It then counts for five minutes.</p><p class="note" id="stepup-note" role="status"></p></div>
  <div class="sheet-foot"><button type="button" class="btn" id="stepup-sign-in">Use password</button><button type="button" class="btn btn-main" id="stepup-biometric" hidden>${icon("finger")}<span id="stepup-words">Fingerprint</span></button></div>
</dialog>`;
}

/** Her tasks, the talk brought over from the PC, and the rest of a reply. */
function workSheets(): string {
  return `<dialog class="sheet" id="task-sheet" aria-labelledby="task-title">
  ${sheetHead(QUESTION_WORDS.runningTasks, "task-title", "Back to the talk")}
  <div class="sheet-body" tabindex="0">
    <p class="note" id="tasks-none">Nothing is running right now. When she works on something longer, it is listed here.</p>
    <section class="task" id="inbox-decision-box" hidden>
      <h3 class="tone-ask">${QUESTION_WORDS.waiting}</h3>
      <p id="inbox-decision-prompt"></p>
      <div class="actions" id="inbox-decision-actions"></div>
    </section>
    <section class="task" id="pinned" aria-label="The task of this phone" hidden>
      <h3 id="pinned-title"></h3>
      <p class="sub" id="pinned-meta"></p>
      <p class="sub" id="pinned-goal" hidden></p>
      <p class="sub" id="pinned-wake" hidden></p>
      <p class="tone-ask" id="pinned-issue" role="status" hidden></p>
      <ol class="track" id="pinned-steps"></ol>
      <details class="fold fold-small" id="pinned-notes" hidden><summary>What was said about it${arrow}</summary><ol class="turns" id="pinned-thread"></ol></details>
      <form class="steer" id="steer-form" hidden>
        <label for="steer-input" class="visually-hidden">Tell her something about this task</label>
        <input class="input" id="steer-input" maxlength="600" placeholder="Tell her something" enterkeyhint="send">
        <button type="submit" class="btn" id="steer-send">Tell her</button>
      </form>
      <div class="actions"><button type="button" class="btn btn-danger" id="pinned-stop" hidden>${ACTION_WORDS.stopTask}</button></div>
      <p class="note" id="pinned-note" role="status"></p>
    </section>
    <section class="task" id="mission-inbox" aria-label="Her tasks" hidden>
      <div id="inbox-now">
        <h3 id="inbox-title"></h3>
        <p class="sub" id="inbox-meta"></p>
        <p id="inbox-summary" hidden></p>
      </div>
      <div class="actions">
        <button type="button" class="btn" id="inbox-where">Where were we?</button>
        <button type="button" class="btn" id="inbox-undo">${ACTION_WORDS.undo}</button>
        <button type="button" class="btn btn-danger" id="inbox-stop">${ACTION_WORDS.stopTask}</button>
      </div>
      <p class="note" id="inbox-note" role="status"></p>
      <div id="inbox-verified-box" hidden><h3>Done and checked</h3><ul class="track" id="inbox-verified"></ul></div>
      <div id="inbox-more-box" hidden><h3>Her other tasks</h3><ul class="track" id="inbox-more"></ul></div>
    </section>
  </div>
  <div></div>
</dialog>
<dialog class="sheet" id="handoff-sheet" aria-labelledby="handoff-summary-title">
  ${sheetHead("Your talk on the PC", "handoff-summary-title", "Back to the talk")}
  <div class="sheet-body" id="handoff-panel" tabindex="0" hidden>
    <p class="sub"><span id="handoff-summary-meta"></span> <span class="tag" id="handoff-live-badge" data-state="live">Follows your PC</span></p>
    <p class="note" id="handoff-blocked-notice" role="alert" hidden></p>
    <p id="handoff-summary-text" hidden></p>
    <ol class="turns" id="handoff-thread"></ol>
    <p class="note" id="handoff-note" role="status"></p>
  </div>
  <div class="sheet-foot"><button type="button" class="btn" id="handoff-refresh">Look again</button><button type="button" class="btn btn-main" id="handoff-close">Go on talking</button></div>
</dialog>
<dialog class="sheet" id="more-sheet" aria-labelledby="more-title">
  ${sheetHead("This reply", "more-title", "Back to the talk")}
  <div class="sheet-body"><ul class="rows">
    <li id="more-share-row">${goRow("more-share", "up", "Share")}</li>
    <li>${goRow("more-traces", "sliders", "What she did (technical)")}</li>
  </ul></div>
  <div></div>
</dialog>`;
}

function herSheet(): string {
  return `<dialog class="sheet sheet-full sky" id="her-sheet" aria-labelledby="pocket-expression">
  <div class="sheet-head"><span class="fill"></span><button type="button" class="icon-btn" data-close aria-label="Back to the talk">${icon("x")}</button></div>
  <div class="sheet-body" tabindex="0">
    <section class="her-page" id="pocket-stage" data-mood="neutral" data-expression="calm" data-posture="neutral" data-mode="2d" aria-label="How she is">
      <div class="her-slot" id="her-slot-page"></div>
      <div class="her-name"><h2 id="pocket-expression" tabindex="-1">Astra is here</h2><p id="her-where">She's here, on your PC.</p></div>
      <ul class="rows">
        <li>${goRow("her-tasks", "tasks", "What she's doing", sub("Nothing right now", "pocket-status"))}</li>
        <li>${toggleRow("quiet-switch", "moon", "Quiet time", sub("", "pocket-dnd"))}<p class="note" id="quiet-note" role="status"></p></li>
        <li id="her-more" hidden><details class="fold"><summary class="row">${icon("info")}<span class="row-words">${ACTION_WORDS.technicalDetails}</span>${arrow}</summary>
          <div class="advanced"><section>
            <p class="note" id="pocket-presence" hidden></p>
            <p class="note" id="pocket-brief" hidden></p>
            <button type="button" class="btn" id="vrm-toggle" hidden>Check her 3D model</button>
            <div id="vrm-preview" hidden><p class="note" id="vrm-status" role="status"></p></div>
          </section></div></details></li>
      </ul>
    </section>
  </div>
  <div class="sheet-foot"><button type="button" class="btn btn-main btn-wide" id="ar-toggle">${icon("camera")}See her on your desk</button><p class="meta about btn-wide">Uses your camera. The picture stays on this phone.</p></div>
</dialog>`;
}

function advancedSection(): string {
  const quick = (command: string, words: string): string =>
    `<button type="button" class="btn" data-cmd="${command}">${words}</button>`;
  return `<details class="fold" id="advanced"><summary class="row">${icon("sliders")}<span class="row-words">Advanced${sub("For people who like to look inside")}</span>${arrow}</summary>
  <div class="advanced">
    <section id="commands-box">
      <h4>Commands for the PC</h4>
      <div class="actions" id="command-quick">
        ${quick("status", "Status")}
        ${quick("ping", "Is it there?")}
        ${quick("mission_list", "Tasks")}
        ${quick("workflow_list", "Automations")}
        ${quick("queue_list", "What is next")}
        ${quick("export_memory", "Her memory as a file")}
      </div>
      <form class="choice-form" id="command-form">
        <label for="command-name" class="sub">Command</label>
        <select class="input input-code" id="command-name">${COMMANDS.map((name) => `<option value="${name}">${name}</option>`).join("")}</select>
        <label for="command-args" class="sub">What it needs, as JSON</label>
        <input class="input input-code" id="command-args" maxlength="1000" placeholder='{"text":"hi"}' autocapitalize="none" autocorrect="off" spellcheck="false">
        <button type="submit" class="btn" id="command-run">Run</button>
      </form>
      <div class="card" id="command-confirm" hidden>
        <p id="command-confirm-text"></p>
        <p class="meta" id="command-confirm-digest"></p>
        <div class="actions"><button type="button" class="btn" id="command-confirm-cancel">Cancel</button><button type="button" class="btn btn-main" id="command-confirm-ok" disabled>Run it</button></div>
      </div>
      <p class="note" id="command-note" role="status"></p>
      <pre class="output" id="command-output" tabindex="0" hidden></pre>
    </section>
    <section>
      <details class="fold fold-small" id="trace-drawer"><summary>What she did (technical)${arrow}</summary>
        <p class="note">For replies sent from your devices: what was read and written, which tools were used and which checks were made.</p>
        <button type="button" class="btn" id="trace-refresh">Look again</button>
        <p class="note" id="trace-status" role="status"></p>
        <ol class="trace-list" id="trace-list"></ol>
      </details>
    </section>
    <section>
      <button type="button" class="btn" id="companion-offline-open" hidden>Talk without the PC</button>
      <button type="button" class="btn" id="companion-ptt-open" hidden>The app's own talk button</button>
      <p class="meta" id="sheet-device"></p>
    </section>
  </div></details>`;
}

function settingsSheet(): string {
  const act = (id: string, name: IconName, words: string, extra = ""): string =>
    `<button type="button" class="row${extra}" id="${id}">${icon(name)}<span class="row-words">${words}</span></button>`;
  return `<dialog class="sheet sheet-full" id="sheet" aria-labelledby="sheet-title">
  <div class="sheet-head"><h2 id="sheet-title" tabindex="-1">Settings</h2>${iconButton("sheet-close", "x", "Close settings")}</div>
  <div class="sheet-body" id="sheet-body" tabindex="0">
    <aside id="get-app" class="card" hidden>
      <h3>The app for this phone</h3>
      <p class="sub">It opens straight to her: no address to type, and no warning about the certificate.</p>
      <div class="actions"><button type="button" class="btn" id="app-download">1. Download the app</button><button type="button" class="btn" id="app-open">2. Open it, connected</button><button type="button" class="btn btn-plain" id="app-later">Not now</button></div>
      <p class="note" id="app-note" role="status"></p>
    </aside>
    <div class="group"><h3>This phone</h3><ul class="rows">
      <li id="unlock-setting" hidden>${toggleRow("unlock-switch", "finger", '<span id="unlock-setting-words">Open with fingerprint</span>', sub("Instead of typing your password"))}<p class="note" id="unlock-note" role="status"></p></li>
      <li id="alerts-setting" hidden>${toggleRow("alerts-switch", "bell", "Tell me when she needs me", sub("Also when the app is closed"))}<p class="note" id="alerts-note" role="status"></p></li>
      <li>${goRow("away-open", "home", "Use her away from home")}</li>
      <li id="companion-app-section" hidden>${goRow("companion-settings-open", "phone", "This phone", sub("What she may notice here, and the app itself"), "", " hidden")}</li>
    </ul></div>
    <div class="group" id="watch-group" hidden><h3>Your watch</h3><ul class="rows">
      <li>${goRow("watch-open", "watch", "Let my watch talk to her", sub("", "watch-sub"))}</li>
    </ul></div>
    <div class="group"><h3>Your PC</h3><ul class="rows">
      <li>${goRow("pc-open", "pc", "How is my PC?")}</li>
      <li>${goRow("tasks-open", "tasks", QUESTION_WORDS.runningTasks, "", '<span class="row-value" id="tasks-count"></span>')}</li>
      <li id="handoff-open-row" hidden>${goRow("handoff-open", "history", "Your talk on the PC")}</li>
      <li>${act("work-stop", "stopping", ACTION_WORDS.stopWork)}<p class="note" id="work-stop-note" role="status"></p></li>
    </ul></div>
    <div class="group"><h3>Good to know</h3><ul class="rows">
      <li>${goRow("privacy-open", "lock", "What stays private")}</li>
      <li>${goRow("about-open", "info", "About Astra Navi", "", "", " data-about")}</li>
      <li>${advancedSection()}</li>
    </ul></div>
    <div class="group"><ul class="rows">
      <li>${act("sign-out", "out", "Sign out")}</li>
      <li>${act("forget", "unlink", '<span id="forget-words">Unpair this phone</span>', " tone-danger")}<p class="note" id="forget-note" role="status"></p></li>
    </ul></div>
  </div>
  <div></div>
</dialog>`;
}

function wordsSheets(): string {
  const notice = escapeHtml(UNOFFICIAL_NOTICE);
  return `<dialog class="sheet" id="away-sheet" aria-labelledby="away-title">
  ${sheetHead("Use her away from home", "away-title", "Back to settings")}
  <div class="sheet-body" tabindex="0">
    <p id="mesh-note">This phone reaches your PC in the same home network.</p>
    <p>To take her along, install Tailscale or WireGuard on your PC and on this phone. Then unpair this phone and connect it once more: your PC shows the code for the way through it.</p>
    <section class="mesh-card" id="mesh-card" data-transport="loopback" aria-label="The connection right now" hidden>
      <p><b id="mesh-tls-pin" data-verified="no" hidden></b></p>
      <details class="fold fold-small"><summary>${ACTION_WORDS.technicalDetails}${arrow}</summary><p class="note" id="mesh-transport" data-transport="loopback"></p><p class="output" id="mesh-fp"></p></details>
    </section>
  </div>
  <div></div>
</dialog>
<dialog class="sheet" id="pc-sheet" aria-labelledby="pc-title">
  ${sheetHead("How is my PC?", "pc-title", "Back to settings")}
  <div class="sheet-body" tabindex="0"><p class="note" id="pc-note" role="status"></p><dl class="facts" id="pc-facts"></dl></div>
  <div></div>
</dialog>
<dialog class="sheet" id="watch-sheet" aria-labelledby="watch-title">
  ${sheetHead("Let my watch talk to her", "watch-title", "Back")}
  <div class="sheet-body" tabindex="0">
    <p id="watch-how">On your watch, open Astra and tap <b>Show the code</b>. You can type it here then.</p>
    <form class="choice-form" id="watch-form" hidden>
      <h3 id="watch-asks"></h3>
      <label id="watch-which-box" hidden><span class="sub">Which one?</span><select class="input" id="watch-which"></select></label>
      <label for="watch-code"><span class="sub">The four digits on the watch</span></label>
      <input class="input watch-code" id="watch-code" inputmode="numeric" autocomplete="off" maxlength="6" aria-describedby="watch-note" enterkeyhint="go">
      <p class="problem" id="watch-note" role="alert"></p>
      <button type="submit" class="btn btn-main btn-wide" id="watch-allow">Allow talking</button>
      <p class="note">The watch can then send her what you say and show her answer, and nothing else. It ends by itself after 12 hours without a word, or after a week.</p>
    </form>
    <ul class="rows" id="watch-list"></ul>
    <p class="note" id="watch-said" role="status"></p>
  </div>
  <div></div>
</dialog>
<dialog class="sheet" id="privacy-sheet" aria-labelledby="privacy-title">
  ${sheetHead("What stays private", "privacy-title", "Back to settings")}
  <div class="sheet-body" tabindex="0">
    <p>What you write here goes to your own PC, and nowhere else on the way. This page keeps no copy of the talk; only a message that waits to be sent stays on the phone until it is out.</p>
    <p>What she asks you about in a conversation is asked at the PC only, and from here she will not look at the PC's screen or listen to it. When a task reaches a step that needs your yes, it is shown here and you can answer it; a step that touches where passwords or keys are kept is asked at the PC only.</p>
    <p>Your microphone and your camera are used only after you tap their button.</p>
  </div>
  <div></div>
</dialog>
<dialog class="sheet" id="about-sheet" aria-labelledby="about-title">
  ${sheetHead("About Astra Navi", "about-title", "Back")}
  <div class="sheet-body" tabindex="0"><p><b>Local-first AI companion</b></p><p class="notice">${notice}</p></div>
  <div></div>
</dialog>`;
}

function deskView(): string {
  return `<dialog class="ar-overlay" id="ar-overlay" data-active="no" data-camera="idle" aria-label="Astra on your desk" hidden>
  <video id="ar-video" class="ar-video" autoplay playsinline muted></video>
  <canvas id="ar-canvas" class="ar-canvas" role="img" aria-label="Your desk with Astra on it"></canvas>
  <div class="ar-top"><p class="ar-words"><b id="ar-mood-pill">Astra is here</b> <span id="ar-mode-pill"></span></p>${iconButton("ar-exit", "x", "Back to her page")}</div>
  <div class="ar-foot"><p class="ar-words" id="ar-hint" role="status"></p>${iconButton("ar-scale-down", "minus", "Smaller")}<button type="button" class="btn" id="ar-reset">Middle</button>${iconButton("ar-scale-up", "plus", "Larger")}</div>
</dialog>`;
}

/**
 * The whole page. `nonce` is a fresh random value for this one response: the page's own
 * style and script carry it, and the browser is told to run nothing that does not.
 */
export function stationPage(nonce: string): string {
  const safeNonce = nonce.replace(/[^A-Za-z0-9+/=_-]/g, "");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="dark light">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#081427">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#eaf1f9">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="Astra">
<title>Astra</title>
<style nonce="${safeNonce}">${STATION_STYLE}</style>
</head>
<body data-mood="neutral" data-link="off">
<template id="icons">${SCRIPT_ICONS.map((name) => icon(name)).join("")}</template>
<p class="visually-hidden" id="news" role="status"></p>
<div class="her" id="her" data-drawn="yes"><span class="orbit"></span><canvas id="pocket-avatar" width="440" height="440" role="img" aria-label="Astra"></canvas></div>
${gateViews()}
${talkView()}
${questionSheets()}
${workSheets()}
${herSheet()}
${settingsSheet()}
${wordsSheets()}
${deskView()}
<script nonce="${safeNonce}">${STATION_SCRIPT}</script>
</body>
</html>
`;
}
