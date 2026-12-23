import { UNOFFICIAL_NOTICE } from "../shared/ipc.ts";
import { STATION_SCRIPT } from "./stationPageScript.ts";
import { STATION_STYLE } from "./stationPageStyle.ts";

/**
 * The page her station serves to Captain's other devices: a chat with her, made for one
 * hand on a tall phone. The Android app shows this same page. It is one document with
 * nothing fetched from anywhere else, and it holds no character art and no part of the
 * model: only words, and a small abstract mark that moves with her mood.
 *
 * Whatever she or anyone else wrote is put on the page as text, never as markup.
 */

function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/**
 * The whole page. `nonce` is a fresh random value for this one response: the page's own
 * style and script carry it, and the browser is told to run nothing that does not.
 */
export function stationPage(nonce: string): string {
  const safeNonce = nonce.replace(/[^A-Za-z0-9+/=_-]/g, "");
  const notice = escapeHtml(UNOFFICIAL_NOTICE);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">
<meta name="referrer" content="no-referrer">
<meta name="theme-color" content="#1b1f3b">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="Astra Station">
<title>Astra Navi Station</title>
<style nonce="${safeNonce}">${STATION_STYLE}</style>
</head>
<body data-mood="neutral" data-link="off">
<header class="top">
  <div class="mark" id="mark" aria-hidden="true">
    <svg viewBox="0 0 48 48" focusable="false">
      <path fill="#1b1f3b" d="M24 4l5.2 14.8L44 24l-14.8 5.2L24 44l-5.2-14.8L4 24l14.8-5.2z"/>
      <path class="glint" fill="#1b1f3b" d="M41 3l1.7 4.3L47 9l-4.3 1.7L41 15l-1.7-4.3L35 9l4.3-1.7z"/>
    </svg>
  </div>
  <div class="name">
    <h1 class="plate">Astra Navi</h1>
    <p class="fan">Local-first AI companion</p>
  </div>
  <div class="state">
    <div class="link-row">
      <p class="link" id="link" role="status">Not paired</p>
      <button type="button" class="link-reconnect" id="reconnect" hidden>Reconnect</button>
    </div>
    <p class="mood" id="mood" data-mood="neutral" hidden>calm</p>
  </div>
  <button type="button" class="menu" id="menu-open" aria-label="This device and the app" hidden>
    <span></span><span></span><span></span>
  </button>
</header>
<section class="offline-shell-banner" id="offline-shell-banner" role="status" aria-live="polite" hidden>
  <div class="offline-shell-copy">
    <span class="pinned-badge offline-shell-badge">Offline Shell</span>
    <p class="offline-shell-text" id="offline-shell-text">Loaded from offline cache — Station PC is unreachable. Auto catch-up will resume once reconnected.</p>
  </div>
  <button type="button" class="quiet offline-shell-retry" id="offline-shell-retry">Reconnect</button>
</section>
<main id="pair" class="pairing" hidden>
  <section class="panel">
    <h2>Pair this phone with her</h2>
    <ol class="steps-list">
      <li>On the PC, open her Settings and find <strong>Your other devices</strong>.</li>
      <li>Press <strong>Show a pairing code</strong>.</li>
      <li>Type the six digits here. They work for five minutes.</li>
    </ol>
    <form id="pair-form">
      <label for="code">Code from the PC</label>
      <input id="code" name="code" inputmode="numeric" pattern="[0-9 ]*" autocomplete="one-time-code" maxlength="7" placeholder="000 000" required>
      <label for="name">What to call this device</label>
      <input id="name" name="name" maxlength="40" autocomplete="off" placeholder="Phone">
      <button type="submit" id="pair-button">Pair</button>
      <p class="problem" id="pair-problem" role="alert"></p>
    </form>
  </section>
  <p class="notice">${notice}</p>
</main>
<main id="sign" class="pairing" hidden>
  <section class="panel" id="no-account" hidden>
    <h2>Set a name and password on the PC first</h2>
    <p class="lead">This device is paired, but nobody can use her from it until a name and password have been chosen. On the PC, open her Settings, go to <strong>Devices</strong> and set them there. Then come back here and sign in.</p>
    <button type="button" id="account-check">Check again</button>
    <p class="problem" id="account-note" role="status"></p>
  </section>
  <section class="panel" id="sign-in" hidden>
    <h2>Sign in</h2>
    <p class="lead">With the name and password you set on the PC. They are asked for every time this is opened, and again after half an hour without use.</p>
    <div id="unlock-box" hidden>
      <button type="button" id="unlock">Unlock with fingerprint or face</button>
    </div>
    <form id="sign-form">
      <label for="sign-name">Name</label>
      <input id="sign-name" name="username" maxlength="32" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required>
      <label for="sign-password">Password</label>
      <input id="sign-password" name="password" type="password" maxlength="200" autocomplete="current-password" required>
      <button type="submit" id="sign-button">Sign in</button>
      <p class="problem" id="sign-problem" role="alert"></p>
    </form>
    <button type="button" class="quiet" id="reset">Forgot the password?</button>
    <p class="problem" id="reset-note" role="status"></p>
  </section>
  <p class="notice">${notice}</p>
</main>
<main id="talk" class="talk" hidden>
  <div class="hint" id="app-hint" hidden>
    <p>There is an app for this phone.</p>
    <button type="button" id="app-hint-open">Get it</button>
  </div>
  <section class="handoff-banner" id="handoff-banner" aria-live="polite" aria-label="Continue with Astra handoff" hidden>
    <div class="handoff-banner-head">
      <div class="handoff-banner-copy">
        <span class="pinned-badge handoff-badge">PC Handoff</span>
        <strong class="handoff-banner-title" id="handoff-banner-title">Continue with Astra</strong>
        <p class="handoff-banner-meta" id="handoff-banner-meta"></p>
      </div>
      <div class="handoff-banner-actions">
        <button type="button" id="handoff-claim">Continue with Astra</button>
        <button type="button" class="quiet" id="handoff-dismiss">Dismiss</button>
      </div>
    </div>
    <p class="handoff-blocked-notice" id="handoff-banner-blocked" role="alert" hidden></p>
    <p class="note" id="handoff-banner-note" role="status"></p>
  </section>
  <section class="stepup-banner" id="stepup-banner" aria-live="assertive" aria-label="Fresh verification required" hidden>
    <div class="stepup-head">
      <span class="pinned-badge stepup-badge" id="stepup-badge">&lt;= 5m Step-Up</span>
      <p class="stepup-title">Fresh verification required</p>
    </div>
    <p class="stepup-text" id="stepup-text">Verify with fingerprint/face or re-enter your password (within 5 minutes) to automatically complete this action.</p>
    <div class="stepup-actions">
      <button type="button" id="stepup-biometric" hidden>Verify with fingerprint or face</button>
      <button type="button" class="quiet" id="stepup-sign-in">Sign in with password</button>
      <button type="button" class="quiet" id="stepup-dismiss">Dismiss</button>
    </div>
    <p class="note" id="stepup-note" role="status"></p>
  </section>
  <section class="pinned handoff-panel" id="handoff-panel" aria-label="Mirrored desktop handoff" hidden>
    <details id="handoff-details" open>
      <summary>
        <span class="pinned-badge handoff-badge">Mirrored Thread</span>
        <span class="pinned-badge handoff-live-badge" id="handoff-live-badge" data-state="live">Live mirror</span>
        <span class="pinned-title" id="handoff-summary-title"></span>
        <span class="pinned-meta" id="handoff-summary-meta"></span>
      </summary>
      <div class="pinned-body">
        <p class="handoff-blocked-notice" id="handoff-blocked-notice" role="alert" hidden></p>
        <p class="pinned-goal" id="handoff-summary-text" hidden></p>
        <ol class="pinned-thread handoff-thread" id="handoff-thread"></ol>
        <div class="pinned-actions">
          <button type="button" class="quiet" id="handoff-refresh">Refresh thread</button>
          <button type="button" class="quiet" id="handoff-close">Hide</button>
        </div>
        <p class="note" id="handoff-note" role="status"></p>
      </div>
    </details>
  </section>
  <section class="pocket-stage" id="pocket-stage" data-mood="neutral" data-expression="calm" data-posture="neutral" data-mode="2d" aria-label="Pocket Astra live avatar">
    <div class="pocket-avatar-frame" id="pocket-avatar-frame">
      <canvas id="pocket-avatar" width="220" height="220" aria-label="Astra Navi live 2D avatar"></canvas>
      <div class="vrm-preview" id="vrm-preview" hidden>
        <p class="vrm-badge">VRM Preview</p>
        <p class="vrm-status" id="vrm-status">Loading local VRM model…</p>
      </div>
    </div>
    <div class="pocket-meta">
      <div class="pocket-head">
        <span class="pocket-title">Pocket Astra</span>
        <span class="pocket-pill" id="pocket-expression">calm</span>
        <span class="pocket-pill pocket-dnd" id="pocket-dnd" hidden>DND</span>
        <span class="pocket-pill pocket-presence" id="pocket-presence" hidden>home</span>
      </div>
      <p class="pocket-sub" id="pocket-status">Standing by on your local network.</p>
      <p class="pocket-brief" id="pocket-brief" role="status" hidden></p>
      <div class="pocket-actions">
        <button type="button" class="quiet pocket-btn" id="ar-toggle">AR Desk</button>
        <button type="button" class="quiet pocket-btn" id="vrm-toggle" hidden>VRM Preview</button>
        <button type="button" class="quiet pocket-btn" id="stage-collapse" aria-expanded="true">Hide</button>
      </div>
    </div>
  </section>
  <section class="mesh-card" id="mesh-card" data-transport="loopback" aria-label="Private Mesh connection status" hidden>
    <div class="mesh-card-head">
      <span class="pinned-badge mesh-transport-badge" id="mesh-transport" data-transport="loopback">Local LAN</span>
      <span class="pinned-badge mesh-pin-badge" id="mesh-tls-pin" data-verified="no">TLS pin pending</span>
    </div>
    <p class="mesh-fp" id="mesh-fp"></p>
    <p class="mesh-note" id="mesh-note"></p>
  </section>
  <section class="pinned inbox-card" id="mission-inbox" aria-label="Mission Inbox" hidden>
    <details id="inbox-details" open>
      <summary id="inbox-summary-row">
        <span class="pinned-badge inbox-badge">Mission Inbox</span>
        <span class="pinned-title" id="inbox-title"></span>
        <span class="pinned-meta" id="inbox-meta"></span>
      </summary>
      <div class="pinned-body">
        <p class="pinned-goal" id="inbox-summary" hidden></p>
        <div class="inbox-section" id="inbox-verified-box" hidden>
          <p class="inbox-label">What Astra verified</p>
          <ul class="inbox-verified" id="inbox-verified"></ul>
        </div>
        <div class="inbox-recoveries" id="inbox-recovery-box" aria-live="assertive" hidden></div>
        <div class="inbox-decision" id="inbox-decision-box" hidden>
          <p class="inbox-label">Next decision needed</p>
          <p class="inbox-decision-prompt" id="inbox-decision-prompt"></p>
          <div class="inbox-decision-actions" id="inbox-decision-actions"></div>
        </div>
        <div class="inbox-actions">
          <button type="button" class="quiet" id="inbox-where">Where were we?</button>
          <button type="button" class="quiet" id="inbox-stop">Stop that</button>
          <button type="button" class="quiet" id="inbox-undo">Undo that</button>
        </div>
        <p class="note" id="inbox-note" role="status"></p>
      </div>
    </details>
  </section>
  <section class="pinned" id="pinned" aria-label="Pinned mission" hidden>
    <details id="pinned-details">
      <summary id="pinned-summary">
        <span class="pinned-badge">Pinned mission</span>
        <span class="pinned-title" id="pinned-title"></span>
        <span class="pinned-meta" id="pinned-meta"></span>
      </summary>
      <div class="pinned-body">
        <p class="pinned-goal" id="pinned-goal" hidden></p>
        <p class="pinned-wake" id="pinned-wake" hidden></p>
        <p class="pinned-issue" id="pinned-issue" role="status" hidden></p>
        <ol class="pinned-steps" id="pinned-steps"></ol>
        <ol class="pinned-thread" id="pinned-thread"></ol>
        <form class="pinned-steer" id="steer-form" hidden>
          <input id="steer-input" maxlength="600" placeholder="Add a steering note to this mission" aria-label="Steering note">
          <button type="submit" id="steer-send">Note</button>
        </form>
        <div class="pinned-actions">
          <button type="button" class="quiet" id="pinned-stop" hidden>Stop mission</button>
        </div>
        <p class="note" id="pinned-note" role="status"></p>
      </div>
    </details>
  </section>
  <section class="asks camera-asks" id="camera-asks" aria-live="assertive" aria-label="Phone camera requested" hidden></section>
  <input type="file" id="camera-file" accept="image/jpeg,image/png,image/*" capture="environment" hidden>
  <section class="pinned commands-box" id="commands-box" aria-label="PC commands">
    <details id="commands-details">
      <summary>
        <span class="pinned-badge">PC commands</span>
        <span class="pinned-meta" id="commands-meta">Status, workflows, missions &amp; controls</span>
      </summary>
      <div class="pinned-body">
        <div class="command-quick" id="command-quick">
          <button type="button" class="quiet" data-cmd="status">Status</button>
          <button type="button" class="quiet" data-cmd="ping">Ping</button>
          <button type="button" class="quiet" data-cmd="mission_list">Missions</button>
          <button type="button" class="quiet" data-cmd="workflow_list">Workflows</button>
          <button type="button" class="quiet" data-cmd="queue_list">Queue</button>
          <button type="button" class="quiet" data-cmd="export_memory">Export memory</button>
          <button type="button" class="quiet" data-cmd="stop">Stop PC turn</button>
        </div>
        <form class="command-form" id="command-form">
          <select id="command-name" aria-label="Command">
            <option value="status">status</option>
            <option value="ping">ping</option>
            <option value="chat">chat</option>
            <option value="mission_list">mission_list</option>
            <option value="mission_status">mission_status</option>
            <option value="mission_steer">mission_steer</option>
            <option value="mission_stop">mission_stop</option>
            <option value="workflow_list">workflow_list</option>
            <option value="workflow_run">workflow_run</option>
            <option value="queue_list">queue_list</option>
            <option value="queue_cancel">queue_cancel</option>
            <option value="export_memory">export_memory</option>
            <option value="sync_memory">sync_memory</option>
            <option value="wake_node">wake_node</option>
            <option value="coach_start">coach_start</option>
            <option value="coach_next">coach_next</option>
            <option value="coach_stop">coach_stop</option>
            <option value="stop">stop</option>
            <option value="cancel">cancel</option>
          </select>
          <input id="command-args" maxlength="1000" placeholder='Optional JSON args, e.g. {"text":"hi"}' aria-label="Command arguments (JSON)">
          <button type="submit" id="command-run">Run</button>
        </form>
        <div class="ask command-confirm" id="command-confirm" hidden>
          <p class="ask-mission" id="command-confirm-digest"></p>
          <p class="ask-reason" id="command-confirm-text"></p>
          <div class="ask-buttons">
            <button type="button" class="quiet" id="command-confirm-cancel">Cancel</button>
            <button type="button" id="command-confirm-ok" disabled>Confirm action</button>
          </div>
        </div>
        <p class="note" id="command-note" role="status"></p>
        <pre class="pinned-cmd" id="command-output" hidden></pre>
      </div>
    </details>
  </section>
  <section class="asks" id="asks" aria-live="assertive" aria-label="A mission is waiting for your answer" hidden></section>
  <div class="scroll" id="scroll">
    <section class="start" id="start">
      <h2><span class="here">She's on the line.</span><span class="away">She's out of reach right now.</span></h2>
      <p class="lead">Ask her anything you would ask at the PC. Some places to start:</p>
      <ul class="chips" id="chips">
        <li><button type="button" data-say="Remind me in 20 minutes to ">Remind me in 20 minutes to…</button></li>
        <li><button type="button" data-say="How is the ship doing?">How is the ship doing?</button></li>
        <li><button type="button" data-say="What is 18% of 240?">What is 18% of 240?</button></li>
        <li><button type="button" data-say="What's the weather tomorrow?">What's the weather tomorrow?</button></li>
      </ul>
      <p class="limits">What she asks you about in a conversation is asked at the PC only, and from here she will not look at the PC's screen or listen to it. When a mission reaches a step that needs your yes, it is shown here and you can answer it; a step that touches where passwords or keys are kept is asked at the PC only.</p>
      <p class="notice">${notice}</p>
    </section>
    <ol class="thread" id="thread" aria-live="polite" aria-label="Conversation"></ol>
  </div>
  <button type="button" class="jump" id="jump" hidden>New reply</button>
  <section class="outbox" id="outbox" aria-label="Queued messages" hidden>
    <div class="outbox-head">
      <span id="outbox-count"></span>
      <button type="button" class="quiet" id="outbox-clear">Clear</button>
    </div>
    <ol class="outbox-list" id="outbox-list"></ol>
  </section>
  <div class="offline" id="offline" hidden>
    <p><span id="offline-words" role="status"></span> <span id="offline-count" aria-hidden="true"></span></p>
    <button type="button" class="quiet" id="retry">Reconnect</button>
  </div>
  <p class="activity" id="activity" role="status"></p>
  <form class="composer" id="say-form">
    <textarea id="say" rows="1" maxlength="2000" placeholder="Say something to her" aria-label="Message to her" enterkeyhint="send"></textarea>
    <button type="button" class="quiet voice-hold" id="voice-hold" aria-label="Hold to talk" aria-pressed="false" title="Hold to talk">
      <svg class="voice-mic-icon" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">
        <path fill="currentColor" d="M12 14a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v5a3 3 0 0 0 3 3zm5-3a1 1 0 1 0-2 0 3 3 0 0 1-6 0 1 1 0 1 0-2 0 5 5 0 0 0 4 4.9V19H9a1 1 0 1 0 0 2h6a1 1 0 1 0 0-2h-2v-3.1A5 5 0 0 0 17 11z"/>
      </svg>
    </button>
    <button type="button" class="quiet voice-interrupt" id="voice-interrupt" aria-label="Interrupt voice reply" hidden>Interrupt</button>
    <button type="button" id="stop" hidden>Stop</button>
    <button type="submit" id="send">Send</button>
  </form>
</main>
<dialog class="sheet" id="sheet" aria-labelledby="sheet-title">
  <h2 id="sheet-title" tabindex="-1" autofocus>This device</h2>
  <p class="device" id="sheet-device"></p>
  <aside id="get-app" class="get-app" hidden>
    <section>
      <h3>The app for this phone</h3>
      <p>It opens straight to her, with no address to type and no certificate warning.</p>
      <div class="steps">
        <button type="button" id="app-download">1. Download the app</button>
        <button type="button" id="app-open">2. Open it, paired</button>
        <button type="button" id="app-later" class="quiet">Not now</button>
      </div>
      <p class="note" id="app-note" role="status"></p>
    </section>
  </aside>
  <section id="companion-app-section" hidden>
    <h3>Phone companion</h3>
    <p>Configure Home/Away presence, notification forwarding, Private Mesh, offline AI, and Push-to-Talk on this phone.</p>
    <div class="steps">
      <button type="button" id="companion-settings-open" hidden>Senses &amp; Offline Settings</button>
      <button type="button" class="quiet" id="companion-offline-open" hidden>Chat Offline (On-Device AI)</button>
      <button type="button" class="quiet" id="companion-ptt-open" hidden>Native Push-to-Talk</button>
    </div>
  </section>
  <section>
    <h3>Signed in</h3>
    <p>Closing this signs you out, and so does half a day. Signing out here does it now.</p>
    <div id="unlock-setting" hidden>
      <label class="switch" for="unlock-switch"><input type="checkbox" id="unlock-switch"> <span>Unlock with fingerprint or face on this phone</span></label>
      <p class="note" id="unlock-note" role="status"></p>
    </div>
    <div id="alerts-setting" hidden>
      <label class="switch" for="alerts-switch"><input type="checkbox" id="alerts-switch"> <span>Background alerts for standing orders</span></label>
      <p class="note" id="alerts-note" role="status"></p>
    </div>
    <div class="steps"><button type="button" class="quiet" id="sign-out">Sign out</button></div>
  </section>
  <section>
    <h3>Unpair</h3>
    <p>This device stops being able to talk to her. The PC keeps it on its list until you remove it there.</p>
    <div class="steps"><button type="button" class="quiet" id="forget">Forget this pairing</button></div>
  </section>
  <section>
    <details id="trace-drawer" class="trace-drawer">
      <summary>Turn inspector (this device)</summary>
      <p>Prompt tokens, active tool schemas, permission checks, and stage timings for replies sent from paired devices.</p>
      <div class="steps"><button type="button" class="quiet" id="trace-refresh">Refresh traces</button></div>
      <p class="note" id="trace-status" role="status"></p>
      <ol class="trace-list" id="trace-list"></ol>
    </details>
  </section>
  <section>
    <h3>About</h3>
    <p class="notice">${notice}</p>
  </section>
  <button type="button" class="close" id="sheet-close">Close</button>
</dialog>
<section class="ar-overlay" id="ar-overlay" data-active="no" data-camera="idle" aria-label="Pocket Astra AR Desk Mode" hidden>
  <video id="ar-video" class="ar-video" autoplay playsinline muted></video>
  <canvas id="ar-canvas" class="ar-canvas" aria-label="AR Desk Surface with Pocket Astra"></canvas>
  <div class="ar-hud-top">
    <div class="ar-pill-group">
      <span class="ar-badge">AR Desk Mode</span>
      <span class="ar-pill" id="ar-mood-pill">calm</span>
      <span class="ar-pill" id="ar-mode-pill">Tap desk to place</span>
    </div>
    <button type="button" class="ar-exit" id="ar-exit">Exit AR</button>
  </div>
  <div class="ar-hud-bottom">
    <p class="ar-hint" id="ar-hint" role="status">Tap surface to place Astra, drag to move, pinch or use buttons to scale.</p>
    <div class="ar-controls">
      <button type="button" class="quiet ar-btn" id="ar-scale-down" aria-label="Smaller">-</button>
      <button type="button" class="quiet ar-btn" id="ar-reset">Center</button>
      <button type="button" class="quiet ar-btn" id="ar-scale-up" aria-label="Larger">+</button>
    </div>
  </div>
</section>
<script nonce="${safeNonce}">${STATION_SCRIPT}</script>
</body>
</html>
`;
}
