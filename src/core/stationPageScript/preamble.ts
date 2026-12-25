import {
  ACTION_WORDS,
  LINK_WORDS,
  QUESTION_WORDS,
  TASK_STATE_WORDS,
  TASK_STATUS_WORDS,
} from "../../shared/plainWords.ts";

/** The words the page shares with every other screen, as data of the script. */
const WORDS = JSON.stringify({
  link: LINK_WORDS,
  act: ACTION_WORDS,
  ask: QUESTION_WORDS,
  task: { ...TASK_STATUS_WORDS, ...TASK_STATE_WORDS },
});

/** State, the elements of the page, what the phone app can do, and which view is shown. */
export const STATION_SCRIPT_PREAMBLE = String.raw`(function () {
  "use strict";
  if (typeof window !== "undefined" && window && window.__astraStationBooted) return;
  if (typeof window !== "undefined" && window) window.__astraStationBooted = true;
  var WORDS = ${WORDS};
  var TOKEN_KEY = "aichan.station.token";
  var NAME_KEY = "aichan.station.name";
  var APP_KEY = "aichan.station.app";
  var OUTBOX_KEY = "aichan.station.outbox";
  var MAX_OUTBOX = 20;
  var MAX_ITEMS = 200;
  var TICK = String.fromCharCode(96);

  function byId(id) { return document.getElementById(id); }
  var body = document.body;
  var news = byId("news");
  var gate = byId("gate"), pairView = byId("pair"), signView = byId("sign"), talkView = byId("talk");
  var noAccount = byId("no-account"), signBox = byId("sign-in"), accountNote = byId("account-note");
  var signName = byId("sign-name"), signPassword = byId("sign-password"), signButton = byId("sign-button");
  var signProblem = byId("sign-problem"), resetNote = byId("reset-note");
  var unlockBox = byId("unlock-box"), unlockSetting = byId("unlock-setting");
  var unlockSwitch = byId("unlock-switch"), unlockNote = byId("unlock-note");
  var scroller = byId("scroll"), thread = byId("thread"), start = byId("start");
  var link = byId("link"), mood = byId("mood"), mark = byId("mark"), activity = byId("activity");
  var topbar = byId("topbar");
  var foot = byId("foot"), sayForm = byId("say-form");
  var say = byId("say"), send = byId("send"), stop = byId("stop"), jump = byId("jump");
  var voiceHold = byId("voice-hold"), voiceInterrupt = byId("voice-interrupt");
  var hearing = byId("hearing"), hearingWords = byId("hearing-words"), hearingHint = byId("hearing-hint");
  var hearingTime = byId("hearing-time"), voiceSend = byId("voice-send"), voiceCancel = byId("voice-cancel");
  var wave = byId("wave");
  var outbox = byId("outbox"), outboxCount = byId("outbox-count");
  var outboxList = byId("outbox-list"), outboxClear = byId("outbox-clear");
  var alertsSetting = byId("alerts-setting"), alertsSwitch = byId("alerts-switch"), alertsNote = byId("alerts-note");
  var offline = byId("offline"), offlineWords = byId("offline-words"), offlineCount = byId("offline-count");
  var offlineShellBanner = byId("offline-shell-banner"), offlineShellText = byId("offline-shell-text");
  var problem = byId("pair-problem"), pairButton = byId("pair-button"), codeBox = byId("code");
  var sheet = byId("sheet"), menuOpen = byId("menu-open"), forget = byId("forget");
  var forgetWords = byId("forget-words"), forgetNote = byId("forget-note");
  var companionAppSection = byId("companion-app-section");
  var companionSettingsOpen = byId("companion-settings-open");
  var companionOfflineOpen = byId("companion-offline-open");
  var companionPttOpen = byId("companion-ptt-open");
  var getApp = byId("get-app"), appNote = byId("app-note"), appHint = byId("app-hint");
  var handoffBanner = byId("handoff-banner"), handoffBannerTitle = byId("handoff-banner-title");
  var handoffBannerMeta = byId("handoff-banner-meta");
  var handoffClaim = byId("handoff-claim"), handoffDismiss = byId("handoff-dismiss");
  var handoffPanel = byId("handoff-panel"), handoffLiveBadge = byId("handoff-live-badge");
  var handoffBlockedNotice = byId("handoff-blocked-notice");
  var handoffSummaryTitle = byId("handoff-summary-title");
  var handoffSummaryMeta = byId("handoff-summary-meta"), handoffSummaryText = byId("handoff-summary-text");
  var handoffThread = byId("handoff-thread"), handoffRefresh = byId("handoff-refresh");
  var handoffClose = byId("handoff-close"), handoffNote = byId("handoff-note");
  var stepupBanner = byId("stepup-banner");
  var stepupBiometric = byId("stepup-biometric"), stepupSignIn = byId("stepup-sign-in");
  var stepupDismiss = byId("stepup-dismiss"), stepupNote = byId("stepup-note");
  var meshCard = byId("mesh-card"), meshTransport = byId("mesh-transport");
  var meshTlsPin = byId("mesh-tls-pin"), meshFp = byId("mesh-fp"), meshNote = byId("mesh-note");
  var askSheet = byId("ask-sheet"), asks = byId("asks");
  var cameraAsks = byId("camera-asks"), cameraFile = byId("camera-file");
  var commandQuick = byId("command-quick"), commandForm = byId("command-form");
  var commandName = byId("command-name"), commandArgs = byId("command-args"), commandRun = byId("command-run");
  var commandConfirm = byId("command-confirm"), commandConfirmDigest = byId("command-confirm-digest");
  var commandConfirmText = byId("command-confirm-text");
  var commandConfirmCancel = byId("command-confirm-cancel"), commandConfirmOk = byId("command-confirm-ok");
  var commandNote = byId("command-note"), commandOutput = byId("command-output");
  var pinnedBox = byId("pinned"), pinnedTitle = byId("pinned-title"), pinnedMeta = byId("pinned-meta");
  var pinnedGoal = byId("pinned-goal"), pinnedWake = byId("pinned-wake"), pinnedIssue = byId("pinned-issue");
  var pinnedSteps = byId("pinned-steps"), pinnedThread = byId("pinned-thread"), pinnedNotes = byId("pinned-notes");
  var steerForm = byId("steer-form"), steerInput = byId("steer-input"), steerSend = byId("steer-send");
  var pinnedStop = byId("pinned-stop"), pinnedNote = byId("pinned-note");
  var inboxBox = byId("mission-inbox"), inboxTitle = byId("inbox-title"), inboxMeta = byId("inbox-meta");
  var inboxNow = byId("inbox-now"), inboxSummary = byId("inbox-summary");
  var inboxVerifiedBox = byId("inbox-verified-box"), inboxVerified = byId("inbox-verified");
  var inboxMoreBox = byId("inbox-more-box"), inboxMore = byId("inbox-more");
  var inboxDecisionBox = byId("inbox-decision-box");
  var inboxDecisionPrompt = byId("inbox-decision-prompt"), inboxDecisionActions = byId("inbox-decision-actions");
  var inboxWhere = byId("inbox-where"), inboxStop = byId("inbox-stop"), inboxUndo = byId("inbox-undo");
  var inboxNote = byId("inbox-note"), tasksNone = byId("tasks-none"), tasksCount = byId("tasks-count");
  var traceDrawer = byId("trace-drawer"), traceRefresh = byId("trace-refresh");
  var traceStatus = byId("trace-status"), traceList = byId("trace-list");
  var her = byId("her"), pocketStage = byId("pocket-stage"), pocketAvatar = byId("pocket-avatar");
  var markDrawn = byId("mark-drawn");
  var pocketExpression = byId("pocket-expression"), pocketDnd = byId("pocket-dnd");
  var pocketPresence = byId("pocket-presence"), pocketStatus = byId("pocket-status");
  var pocketBrief = byId("pocket-brief"), herMore = byId("her-more");
  var quietSwitch = byId("quiet-switch"), quietNote = byId("quiet-note");
  var arToggle = byId("ar-toggle"), vrmToggle = byId("vrm-toggle");
  var vrmPreview = byId("vrm-preview"), vrmStatus = byId("vrm-status");
  var arOverlay = byId("ar-overlay"), arVideo = byId("ar-video"), arCanvas = byId("ar-canvas");
  var arMoodPill = byId("ar-mood-pill"), arModePill = byId("ar-mode-pill"), arHint = byId("ar-hint");
  var arExit = byId("ar-exit"), arScaleDown = byId("ar-scale-down");
  var arScaleUp = byId("ar-scale-up"), arReset = byId("ar-reset");
  // Inside the app the page says so in how it names itself, and does not offer the app again.
  var inApp = /AstraNaviApp\/|AIChanApp\//.test(navigator.userAgent);
  var onAndroid = /Android/.test(navigator.userAgent);
  var onApple = /iPhone|iPad|Macintosh/.test(navigator.userAgent);
  var appOnOffer = false;

  function stored(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }
  function keep(key, value) {
    try {
      if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value);
    } catch (e) { /* private browsing: the pairing lasts as long as the page */ }
  }

  // A Japanese or Chinese keyboard may write the digits in full width.
  function digitsIn(field) { return field.value.normalize("NFKC").replace(/\D/g, ""); }

  var token = stored(TOKEN_KEY);
  var myName = stored(NAME_KEY) || "";
  // Who is signed in. Held here and nowhere else: never in storage, a cookie or the
  // address, so closing or reloading the page is signing out.
  var session = null;
  // The phone app, when this page is inside it: it can keep a key behind the phone's own
  // fingerprint or face check, and hand it back after that check.
  var app = window.AstraNaviApp || window.AiChanApp || null;
  // Whether what waits for the PC is kept by the app. Its own screens show and take the same
  // messages, and a page's store is another one at each address of the PC.
  var appKeeps = !!app && typeof app.waitingMessages === "function";
  var promptedToUnlock = false; // the phone's check is put up by itself once per opening
  var waitingToUnlock = false;  // the app left the foreground while the sign-in screen was up
  var RETRY_BASE_MS = 1000;
  var RETRY_MAX_MS = 30000;
  var reader = null;      // the open /events stream
  var attempt = 0;        // which try at /events is the current one; older ones are ignored
  var streamStop = null;  // stops the current /events request
  var eventsState = "off"; // "off" | "connecting" | "live" | "lost"
  var outOfReach = false; // the PC did not answer: messages wait here until it does
  var retryMs = RETRY_BASE_MS;
  var retryTimer = 0;
  var retryAt = 0;        // when the next try is due, for the countdown
  var retryFailures = 0;
  var countdown = 0;
  var lastCatchUpAt = 0;
  var lastFreshAuthAt = 0;
  var freshAuthMaxAgeMs = 300000;
  var currentMeshStatus = null;
  var callsMe = "";       // what she calls the user, for the greeting
  var replying = false;   // she is thinking or answering
  var bubble = null;      // her reply being written
  var written = "";
  var stick = true;       // the thread follows the newest message until the user scrolls up
  var sending = false;    // a message of this phone is on its way
  var cards = {};         // the questions that can be answered here, by their id
  var cardOrder = [];     // their ids, oldest first
  var cameraCards = {};   // pending phone camera-borrow requests, by requestId
  var activeCameraCaptureId = null;
  var pendingCameraHash = null; // requestId passed via #camera=<id> (e.g., KDE Connect handoff)
  var atPc = null;              // what she asks at the PC itself, while she waits for it
  var pendingHandoff = null;    // the talk on the PC that can go on here
  var pendingHandoffHash = null; // ticketId passed via #handoff=<id> or AstraStationBridge.claimHandoff
  var handoffClaimed = false;   // the talk of the PC is followed here
  var mirroredTurns = [];       // the last turns of that talk
  var mirroredTurnIds = {};
  var mirrorSeen = 0;           // counts what arrived live, so that an older answer never replaces it
  var stepUpPending = false;
  var stepUpRetryFn = null;
  var pendingCommandConfirm = null; // { command, args, approvalToken, ready, wake }
  var pinned = null;      // the mission pinned to paired devices
  var inboxState = null;  // latest unified Mission Inbox snapshot (owner-only)
  var outboxItems = [];   // messages written while out of reach
  var drainingOutbox = false;
  var voiceRecording = false;
  var webAudio = null;    // active AudioWorkletNode / MediaRecorder capture state when outside the APK
  var voiceWs = null;     // active same-origin wss://.../api/voice/stream WebSocket
  var voiceWsConnecting = false;
  var voiceWsReady = false;
  var voiceWsQueue = [];
  var voiceSpeaking = false;
  var activeVoiceTurnId = "";
  var voiceTurnSeq = 0;
  var voicePlaybackCtx = null;
  var voiceReplyRate = 16000;
  var voicePlaybackNextAt = 0;
  var voicePlaybackSources = [];
  var voiceReplyDropped = false; // he does not want to hear the rest of this one

  function piece(tag, name, text) {
    var made = document.createElement(tag);
    if (name) made.className = name;
    made.textContent = text;
    return made;
  }

  // An icon of the page, copied from the template that holds the ones the script needs.
  var iconBox = byId("icons");
  function icon(name, extra) {
    var from = iconBox && iconBox.content && iconBox.content.querySelector
      ? iconBox.content.querySelector('[data-icon="' + name + '"]')
      : null;
    if (!from) return piece("span", "i", "");
    var made = from.cloneNode(true);
    if (extra) made.classList.add(extra);
    return made;
  }

  // Something only a screen reader needs to be told: it is said once, and takes no room.
  function tell(words) {
    if (news && news.textContent !== words) news.textContent = words;
  }

  function isBrowserOffline() {
    return typeof navigator !== "undefined" && navigator.onLine === false;
  }

  // Before signing in there is no talk that could say it.
  function showOfflineShellBanner() {
    offlineShellBanner.hidden = false;
    offlineShellBanner.dataset.state = "offline";
    if (offlineShellText.textContent !== WORDS.link.unreachable) {
      offlineShellText.textContent = WORDS.link.unreachable;
    }
  }

  function hideOfflineShellBanner() {
    offlineShellBanner.hidden = true;
    offlineShellBanner.dataset.state = "";
  }

  function nextBackoffDelayMs(currentMs) {
    var base = Math.max(RETRY_BASE_MS, Math.min(RETRY_MAX_MS, currentMs || RETRY_BASE_MS));
    var jitterCap = Math.min(1000, Math.max(200, Math.round(base * 0.25)));
    var jitter = Math.floor(Math.random() * jitterCap);
    return Math.min(RETRY_MAX_MS, base + jitter);
  }

  function isFreshAuthActive() {
    return lastFreshAuthAt > 0 && (Date.now() - lastFreshAuthAt) < freshAuthMaxAgeMs;
  }

  function setLink(state, words) {
    link.dataset.state = state;
    if (link.textContent !== words) link.textContent = words;
    body.dataset.link = state;
    syncWho();
  }

  // The one line under her name: what she is doing, or how the PC is reached.
  function syncWho() {
    var lost = link.dataset.state === "lost";
    var words = lost ? "" :
      voiceRecording ? "Listening" :
      waitingForUser() ? "Waiting for you" :
      voiceSpeaking ? "Speaking" :
      activity.dataset.kind ? activity.dataset.words || "" : "";
    if (activity.textContent !== words) {
      activity.textContent = words;
      if (words) tell("Astra: " + words);
    }
    link.classList.toggle("visually-hidden", words !== "");
    mark.dataset.state = lost ? "away" :
      voiceRecording ? "listening" :
      waitingForUser() ? "here" :
      voiceSpeaking ? "speaking" :
      activity.dataset.kind ? "thinking" : "here";
    body.dataset.mood = voiceRecording ? "listening" : avatarState.mood;
    syncHer();
  }

  function updateHandoffLiveBadge(blocked) {
    var live = !blocked && eventsState === "live";
    handoffLiveBadge.dataset.state = blocked ? "blocked" : live ? "live" : "lost";
    handoffLiveBadge.textContent = blocked ? "Stays on your PC" : live ? "Follows your PC" : WORDS.link.notConnected;
  }

  function syncConnectionBadge() {
    if (!token || !session) setLink("off", WORDS.link.notConnected);
    else if (eventsState === "live") setLink("on", WORDS.link.online);
    else if (outOfReach) setLink("lost", WORDS.link.unreachable);
    else setLink("wait", "Connecting");
    if (handoffLiveBadge.dataset.state !== "blocked") updateHandoffLiveBadge(false);
  }

  function clearMeshStatus() {
    currentMeshStatus = null;
    meshCard.hidden = true;
    meshTransport.textContent = "";
    meshTransport.dataset.transport = "";
    meshTlsPin.hidden = true;
    meshTlsPin.dataset.verified = "";
    meshFp.textContent = "";
    meshNote.textContent = "This phone reaches your PC in the same home network.";
  }

  function renderMeshStatus(status) {
    if (!status || typeof status !== "object" || !status.transport) {
      clearMeshStatus();
      return;
    }
    currentMeshStatus = status;
    var way = String(status.transport);
    var away = way === "tailscale" || way === "wireguard";
    var verified = status.tlsPinVerified === true;
    meshCard.dataset.transport = way;
    meshTransport.dataset.transport = way;
    meshTransport.textContent = String(status.transportLabel || way);
    meshTlsPin.dataset.verified = verified ? "yes" : "no";
    // A browser cannot check which certificate it was given; only the apps can say this.
    meshTlsPin.hidden = !(inApp && verified);
    meshTlsPin.textContent = "Connected privately";
    meshFp.textContent = status.pinnedFingerprintDisplay
      ? "Certificate of your PC (SHA-256): " + String(status.pinnedFingerprintDisplay)
      : "The certificate of your PC is not known here.";
    meshNote.textContent = away
      ? "This phone reaches your PC from anywhere, through your own " +
        (way === "tailscale" ? "Tailscale" : "WireGuard") + " network."
      : "This phone reaches your PC in the same home network.";
    meshCard.hidden = false;
  }

  function appWanted() {
    return appOnOffer && onAndroid && !inApp && !!token && talkView.hidden === false;
  }
  function offerApp() {
    getApp.hidden = !appWanted();
    syncStrip();
  }

  function canUnlock() {
    try { return !!app && app.canUnlock() === true; } catch (e) { return false; }
  }
  function hasKey() {
    try { return !!app && app.hasKey() === true; } catch (e) { return false; }
  }
  function forgetKey() {
    try { if (app) app.forgetKey(); } catch (e) { /* nothing kept */ }
  }
  function canPollAlerts() {
    try { return !!app && typeof app.canPollAlerts === "function" && app.canPollAlerts() === true; }
    catch (e) { return false; }
  }
  function canNativeCamera() {
    try {
      return !!app && typeof app.canBorrowCamera === "function" &&
        app.canBorrowCamera() === true && typeof app.requestCameraFrame === "function";
    } catch (e) { return false; }
  }
  function canNativeVoice() {
    try { return !!app && typeof app.canRecordVoice === "function" && app.canRecordVoice() === true; }
    catch (e) { return false; }
  }
  function canWebVoice() {
    if (typeof navigator === "undefined" || !navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
      return false;
    }
    var hasAudioCtx = Boolean(window.AudioContext || window.webkitAudioContext);
    var hasMediaRecorder = typeof window.MediaRecorder === "function";
    return hasAudioCtx || hasMediaRecorder;
  }
  function canTalk() { return canNativeVoice() || canWebVoice(); }

  // What this phone calls its own check.
  var checkName = inApp && onApple ? "Face ID" : "fingerprint";
  byId("unlock-words").textContent = "Open with " + checkName;
  byId("unlock-setting-words").textContent = "Open with " + checkName;
  byId("stepup-words").textContent = checkName === "Face ID" ? "Face ID" : "Fingerprint";

  function show(view) {
    var inside = view === "talk";
    gate.hidden = inside;
    pairView.hidden = view !== "pair";
    signView.hidden = view !== "sign";
    talkView.hidden = !inside;
    if (!inside) {
      closeSheets();
      setLink("off", WORDS.link.notConnected);
    } else {
      hideOfflineShellBanner();
      if (typeof scroller.focus === "function") scroller.focus({ preventScroll: true });
    }
    offerApp();
    syncHer();
    syncComposer();
  }
`;
