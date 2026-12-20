/**
 * What the station's page does: the one script of `stationPage.ts`, carried in the page
 * itself and run in the visitor's browser or in the Android app's window, never here.
 * It is plain JavaScript in a string for that reason, and is tested by running it
 * against a pretend page (`tests/stationPageScript.test.ts`).
 *
 * Whatever she or anyone else wrote is put on the page as text, never as markup. What
 * says who is signed in is held in a variable of this script only, so that closing the
 * page ends it.
 */

export const STATION_SCRIPT = String.raw`
(function () {
  "use strict";
  if (typeof window !== "undefined" && window && window.__astraStationBooted) return;
  if (typeof window !== "undefined" && window) window.__astraStationBooted = true;
  var TOKEN_KEY = "aichan.station.token";
  var NAME_KEY = "aichan.station.name";
  var APP_KEY = "aichan.station.app";
  var OUTBOX_KEY = "aichan.station.outbox";
  var MAX_OUTBOX = 20;
  var MOODS = ["neutral", "happy", "excited", "thinking", "surprised", "worried", "smug", "sad"];
  var MAX_ITEMS = 200;
  var TICK = String.fromCharCode(96);

  function byId(id) { return document.getElementById(id); }
  var body = document.body;
  var pairView = byId("pair"), signView = byId("sign"), talkView = byId("talk");
  var noAccount = byId("no-account"), signBox = byId("sign-in"), accountNote = byId("account-note");
  var signName = byId("sign-name"), signPassword = byId("sign-password"), signButton = byId("sign-button");
  var signProblem = byId("sign-problem"), resetNote = byId("reset-note");
  var unlockBox = byId("unlock-box"), unlockSetting = byId("unlock-setting");
  var unlockSwitch = byId("unlock-switch"), unlockNote = byId("unlock-note");
  var scroller = byId("scroll"), thread = byId("thread"), start = byId("start");
  var link = byId("link"), reconnectBtn = byId("reconnect"), mood = byId("mood"), mark = byId("mark"), activity = byId("activity");
  var say = byId("say"), send = byId("send"), stop = byId("stop"), jump = byId("jump");
  var voiceHold = byId("voice-hold");
  var voiceInterrupt = byId("voice-interrupt");
  var outbox = byId("outbox"), outboxCount = byId("outbox-count");
  var outboxList = byId("outbox-list"), outboxClear = byId("outbox-clear");
  var alertsSetting = byId("alerts-setting"), alertsSwitch = byId("alerts-switch"), alertsNote = byId("alerts-note");
  var offline = byId("offline"), offlineWords = byId("offline-words"), offlineCount = byId("offline-count");
  var offlineShellBanner = byId("offline-shell-banner");
  var offlineShellText = byId("offline-shell-text");
  var offlineShellRetry = byId("offline-shell-retry");
  var problem = byId("pair-problem"), pairButton = byId("pair-button"), codeBox = byId("code");
  var sheet = byId("sheet"), menuOpen = byId("menu-open"), forget = byId("forget");
  var getApp = byId("get-app"), appNote = byId("app-note"), appHint = byId("app-hint");
  var handoffBanner = byId("handoff-banner"), handoffBannerTitle = byId("handoff-banner-title");
  var handoffBannerMeta = byId("handoff-banner-meta"), handoffBannerNote = byId("handoff-banner-note");
  var handoffBannerBlocked = byId("handoff-banner-blocked");
  var handoffClaim = byId("handoff-claim"), handoffDismiss = byId("handoff-dismiss");
  var handoffPanel = byId("handoff-panel"), handoffLiveBadge = byId("handoff-live-badge");
  var handoffBlockedNotice = byId("handoff-blocked-notice");
  var handoffSummaryTitle = byId("handoff-summary-title");
  var handoffSummaryMeta = byId("handoff-summary-meta"), handoffSummaryText = byId("handoff-summary-text");
  var handoffThread = byId("handoff-thread"), handoffRefresh = byId("handoff-refresh");
  var handoffClose = byId("handoff-close"), handoffNote = byId("handoff-note");
  var stepupBanner = byId("stepup-banner"), stepupText = byId("stepup-text");
  var stepupBiometric = byId("stepup-biometric"), stepupSignIn = byId("stepup-sign-in");
  var stepupDismiss = byId("stepup-dismiss"), stepupNote = byId("stepup-note");
  var meshCard = byId("mesh-card"), meshTransport = byId("mesh-transport");
  var meshTlsPin = byId("mesh-tls-pin"), meshFp = byId("mesh-fp"), meshNote = byId("mesh-note");
  var asks = byId("asks");
  var cameraAsks = byId("camera-asks"), cameraFile = byId("camera-file");
  var commandQuick = byId("command-quick"), commandForm = byId("command-form");
  var commandName = byId("command-name"), commandArgs = byId("command-args"), commandRun = byId("command-run");
  var commandConfirm = byId("command-confirm"), commandConfirmDigest = byId("command-confirm-digest");
  var commandConfirmText = byId("command-confirm-text");
  var commandConfirmCancel = byId("command-confirm-cancel"), commandConfirmOk = byId("command-confirm-ok");
  var commandNote = byId("command-note"), commandOutput = byId("command-output");
  var pinnedBox = byId("pinned"), pinnedDetails = byId("pinned-details");
  var pinnedTitle = byId("pinned-title"), pinnedMeta = byId("pinned-meta");
  var pinnedGoal = byId("pinned-goal"), pinnedWake = byId("pinned-wake"), pinnedIssue = byId("pinned-issue");
  var pinnedSteps = byId("pinned-steps"), pinnedThread = byId("pinned-thread");
  var steerForm = byId("steer-form"), steerInput = byId("steer-input"), steerSend = byId("steer-send");
  var pinnedStop = byId("pinned-stop"), pinnedNote = byId("pinned-note");
  var inboxBox = byId("mission-inbox"), inboxTitle = byId("inbox-title"), inboxMeta = byId("inbox-meta");
  var inboxSummary = byId("inbox-summary"), inboxVerifiedBox = byId("inbox-verified-box");
  var inboxVerified = byId("inbox-verified"), inboxRecoveryBox = byId("inbox-recovery-box");
  var inboxDecisionBox = byId("inbox-decision-box");
  var inboxDecisionPrompt = byId("inbox-decision-prompt"), inboxDecisionActions = byId("inbox-decision-actions");
  var inboxWhere = byId("inbox-where"), inboxStop = byId("inbox-stop"), inboxUndo = byId("inbox-undo");
  var inboxNote = byId("inbox-note");
  var traceDrawer = byId("trace-drawer"), traceRefresh = byId("trace-refresh");
  var traceStatus = byId("trace-status"), traceList = byId("trace-list");
  var pocketStage = byId("pocket-stage"), pocketAvatar = byId("pocket-avatar");
  var pocketExpression = byId("pocket-expression"), pocketDnd = byId("pocket-dnd");
  var pocketPresence = byId("pocket-presence"), pocketStatus = byId("pocket-status");
  var pocketBrief = byId("pocket-brief");
  var arToggle = byId("ar-toggle"), vrmToggle = byId("vrm-toggle");
  var vrmPreview = byId("vrm-preview"), vrmStatus = byId("vrm-status");
  var stageCollapse = byId("stage-collapse");
  var arOverlay = byId("ar-overlay"), arVideo = byId("ar-video"), arCanvas = byId("ar-canvas");
  var arMoodPill = byId("ar-mood-pill"), arModePill = byId("ar-mode-pill"), arHint = byId("ar-hint");
  var arExit = byId("ar-exit"), arScaleDown = byId("ar-scale-down");
  var arScaleUp = byId("ar-scale-up"), arReset = byId("ar-reset");
  // Inside the app the page says so in how it names itself, and does not offer the app again.
  var inApp = /AstraNaviApp\/|AIChanApp\//.test(navigator.userAgent);
  var onAndroid = /Android/.test(navigator.userAgent);
  var appOnOffer = false;

  function stored(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }
  function keep(key, value) {
    try {
      if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value);
    } catch (e) { /* private browsing: the pairing lasts as long as the page */ }
  }

  var token = stored(TOKEN_KEY);
  var myName = stored(NAME_KEY) || "";
  // Who is signed in. Held here and nowhere else: never in storage, a cookie or the
  // address, so closing or reloading the page is signing out.
  var session = null;
  // The phone app, when this page is inside it: it can keep a key behind the phone's own
  // fingerprint or face check, and hand it back after that check.
  var app = window.AstraNaviApp || window.AiChanApp || null;
  var promptedToUnlock = false; // the phone's check is put up by itself once per opening
  var waitingToUnlock = false;  // the app left the foreground while the sign-in screen was up
  var RETRY_BASE_MS = 1000;
  var RETRY_MAX_MS = 30000;
  var reader = null;      // the open /events stream
  var attempt = 0;        // which try at /events is the current one; older ones are ignored
  var streamStop = null;  // stops the current /events request
  var eventsState = "off"; // "off" | "connecting" | "live" | "lost"
  var retryMs = RETRY_BASE_MS;
  var retryTimer = 0;
  var retryAt = 0;        // when the next try is due, for the countdown
  var retryFailures = 0;
  var countdown = 0;
  var moodReader = null;      // companion /api/mood/stream reader
  var moodAttempt = 0;        // attempt generation for /api/mood/stream
  var moodStreamStop = null;  // abort controller for /api/mood/stream
  var moodStreamState = "off"; // "off" | "connecting" | "live" | "lost"
  var moodRetryMs = RETRY_BASE_MS;
  var moodRetryTimer = 0;
  var hadMoodConnect = false;
  var hadMoodLoss = false;
  var catchUpSeq = 0;
  var lastCatchUpAt = 0;
  var lastFreshAuthAt = 0;
  var freshAuthMaxAgeMs = 300000;
  var currentMeshStatus = null;
  var bubble = null;      // her reply being written
  var written = "";
  var lastDay = "";       // the day of the newest message, for the separators
  var stick = true;       // the thread follows the newest message until the user scrolls up
  var cards = {};         // the mission steps waiting for a yes or no here, by the question's id
  var cameraCards = {};   // pending phone camera-borrow requests, by requestId
  var activeCameraCaptureId = null;
  var pendingCameraHash = null; // requestId passed via #camera=<id> (e.g., KDE Connect handoff)
  var pendingHandoff = null;    // latest pending PC-lock handoff card shown in the 1-tap banner
  var pendingHandoffHash = null; // ticketId passed via #handoff=<id> or AstraStationBridge.claimHandoff
  var mirroredTurns = [];       // recent scrubbed desktop<->phone mirrored thread turns
  var mirroredTurnIds = {};
  var stepUpPending = false;
  var stepUpRetryFn = null;
  var pendingCommandConfirm = null; // { command, args, approvalToken, ready, wake }
  var pinnedId = null;    // the id of the single mission pinned to paired devices
  var inboxState = null;  // latest unified Mission Inbox snapshot (owner-only)
  var outboxItems = [];   // queued messages saved while out of range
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
  var voicePlaybackNextAt = 0;
  var voicePlaybackSources = [];

  function isBrowserOffline() {
    return typeof navigator !== "undefined" && navigator.onLine === false;
  }

  function showOfflineShellBanner(message) {
    if (!offlineShellBanner) return;
    offlineShellBanner.hidden = false;
    offlineShellBanner.dataset.state = "offline";
    if (offlineShellText) {
      offlineShellText.textContent = message ||
        "Loaded from offline cache — Station PC is unreachable. Auto catch-up will resume once reconnected.";
    }
  }

  function hideOfflineShellBanner() {
    if (!offlineShellBanner) return;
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
    link.textContent = words;
    body.dataset.link = state;
  }

  function updateHandoffLiveBadge(blocked) {
    if (!handoffLiveBadge) return;
    if (blocked) {
      handoffLiveBadge.dataset.state = "blocked";
      handoffLiveBadge.textContent = "Blocked (local-only)";
      return;
    }
    if (eventsState === "live" && (!hadMoodConnect || moodStreamState === "live")) {
      handoffLiveBadge.dataset.state = "live";
      handoffLiveBadge.textContent = "Live mirror";
    } else if (isBrowserOffline() || (eventsState === "lost" && retryFailures >= 2)) {
      handoffLiveBadge.dataset.state = "reconnecting";
      handoffLiveBadge.textContent = "Offline";
    } else {
      handoffLiveBadge.dataset.state = "reconnecting";
      handoffLiveBadge.textContent = "Reconnecting…";
    }
  }

  function syncConnectionBadge() {
    if (!token) {
      setLink("off", "Not paired");
      if (reconnectBtn) reconnectBtn.hidden = true;
      return;
    }
    if (!session) {
      setLink("off", "Signed out");
      if (reconnectBtn) reconnectBtn.hidden = true;
      return;
    }
    if (eventsState === "live" && (!hadMoodConnect || moodStreamState === "live")) {
      setLink("on", "Live");
      if (reconnectBtn) reconnectBtn.hidden = true;
    } else if (isBrowserOffline() || (eventsState === "lost" && retryFailures >= 2)) {
      setLink("lost", "Offline");
      if (reconnectBtn) reconnectBtn.hidden = false;
    } else if (eventsState === "lost") {
      setLink("lost", "Reconnecting…");
      if (reconnectBtn) reconnectBtn.hidden = false;
    } else {
      setLink("wait", "Reconnecting…");
      if (reconnectBtn) reconnectBtn.hidden = false;
    }
    if (handoffLiveBadge && handoffLiveBadge.dataset.state !== "blocked") {
      updateHandoffLiveBadge(false);
    }
  }

  function clearMeshStatus() {
    currentMeshStatus = null;
    if (meshCard) meshCard.hidden = true;
    if (meshTransport) { meshTransport.textContent = ""; meshTransport.dataset.transport = ""; }
    if (meshTlsPin) { meshTlsPin.textContent = ""; meshTlsPin.dataset.verified = ""; }
    if (meshFp) meshFp.textContent = "";
    if (meshNote) meshNote.textContent = "";
  }

  function renderMeshStatus(status) {
    if (!status || typeof status !== "object" || !status.transport) {
      clearMeshStatus();
      return;
    }
    currentMeshStatus = status;
    if (!meshCard) return;
    var tr = String(status.transport || "loopback");
    var label = String(status.transportLabel || (
      tr === "tailscale" ? "Pinned Tailscale Mesh"
      : tr === "wireguard" ? "Pinned WireGuard Tunnel"
      : tr === "lan" ? "Pinned Local LAN"
      : "Local Loopback (TLS)"
    ));
    var verified = status.tlsPinVerified === true;
    var fpDisplay = status.pinnedFingerprintDisplay ? String(status.pinnedFingerprintDisplay) : "Unavailable";
    meshCard.dataset.transport = tr;
    if (meshTransport) {
      meshTransport.dataset.transport = tr;
      meshTransport.textContent = label;
    }
    if (meshTlsPin) {
      meshTlsPin.dataset.verified = verified ? "yes" : "no";
      meshTlsPin.textContent = verified ? "TLS pin verified" : "TLS pin unverified";
    }
    if (meshFp) {
      meshFp.textContent = "SHA-256 pin (64-hex): " + fpDisplay;
    }
    if (meshNote) {
      if (tr === "tailscale" || tr === "wireguard") {
        meshNote.textContent = "Connected over pinned private mesh (" + tr + ") · zero raw-subnet trust.";
      } else if (tr === "lan") {
        meshNote.textContent = "Connected over pinned local LAN · use PC Settings → Devices for Tailscale/WireGuard remote pairing.";
      } else {
        meshNote.textContent = "Connected over local TLS loopback · pair over LAN or Private Mesh for mobile access.";
      }
    }
    meshCard.hidden = false;
  }

  function appWanted() {
    return appOnOffer && onAndroid && !inApp && !!token && talkView.hidden === false;
  }
  function offerApp() {
    getApp.hidden = !appWanted();
    appHint.hidden = !(appWanted() && stored(APP_KEY) !== "later");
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
  if (voiceHold) voiceHold.hidden = !(canNativeVoice() || canWebVoice());

  function show(view) {
    pairView.hidden = view !== "pair";
    signView.hidden = view !== "sign";
    talkView.hidden = view !== "talk";
    mood.hidden = view !== "talk";
    menuOpen.hidden = view !== "talk";
    offerApp();
    if (view === "pair") {
      setLink("off", "Not paired");
      if (reconnectBtn) reconnectBtn.hidden = true;
      if (sheet.open) sheet.close();
    }
    if (view === "sign") {
      setLink("off", "Signed out");
      if (reconnectBtn) reconnectBtn.hidden = true;
      if (sheet.open) sheet.close();
    }
    if (view === "talk") {
      renderAvatarOnce();
    }
  }

  // ----- her text: only ever placed as text -----
  // Bold and code are the two marks she uses, and each becomes a real element holding
  // plain text.
  function write(element, text) {
    var plain = "";
    function flush() {
      if (plain) { element.appendChild(document.createTextNode(plain)); plain = ""; }
    }
    var i = 0;
    while (i < text.length) {
      if (text.startsWith("**", i)) {
        var end = text.indexOf("**", i + 2);
        if (end > i + 2) {
          flush();
          var strong = document.createElement("strong");
          strong.textContent = text.slice(i + 2, end);
          element.appendChild(strong);
          i = end + 2;
          continue;
        }
      }
      if (text[i] === TICK) {
        var close = text.indexOf(TICK, i + 1);
        if (close > i + 1) {
          flush();
          var code = document.createElement("code");
          code.textContent = text.slice(i + 1, close);
          element.appendChild(code);
          i = close + 1;
          continue;
        }
      }
      plain += text[i];
      i += 1;
    }
    flush();
  }

  // Her replies as paragraphs and lists: a blank line starts a new paragraph, and lines
  // that begin with a dash or a number become a list. Still nothing but text nodes.
  function writeRich(element, text) {
    element.textContent = "";
    var lines = text.split("\n");
    var para = [];
    var list = null;
    function endPara() {
      if (!para.length) return;
      var p = document.createElement("p");
      write(p, para.join("\n"));
      element.appendChild(p);
      para = [];
    }
    function endList() { list = null; }
    for (var n = 0; n < lines.length; n += 1) {
      var line = lines[n];
      var bullet = /^\s*[-*]\s+(.*)$/.exec(line);
      var numbered = bullet ? null : /^\s*\d{1,2}[.)]\s+(.*)$/.exec(line);
      if (bullet || numbered) {
        endPara();
        var kind = bullet ? "UL" : "OL";
        if (!list || list.tagName !== kind) {
          list = document.createElement(kind === "UL" ? "ul" : "ol");
          element.appendChild(list);
        }
        var item = document.createElement("li");
        write(item, (bullet || numbered)[1]);
        list.appendChild(item);
      } else if (line.trim() === "") {
        endPara();
        endList();
      } else {
        endList();
        para.push(line);
      }
    }
    endPara();
  }

  // ----- the thread -----
  function nearEnd() {
    return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 90;
  }
  function toEnd() {
    scroller.scrollTop = scroller.scrollHeight;
    stick = true;
    jump.hidden = true;
  }
  function arrived() {
    if (stick) toEnd(); else jump.hidden = false;
  }
  scroller.addEventListener("scroll", function () {
    stick = nearEnd();
    if (stick) jump.hidden = true;
  }, { passive: true });
  jump.addEventListener("click", toEnd);

  function two(number) { return number < 10 ? "0" + number : String(number); }
  function clock(date) { return two(date.getHours()) + ":" + two(date.getMinutes()); }
  function dayKey(date) { return date.getFullYear() + "-" + date.getMonth() + "-" + date.getDate(); }
  function dayName(date) {
    var today = new Date();
    var yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
    if (dayKey(date) === dayKey(today)) return "Today";
    if (dayKey(date) === dayKey(yesterday)) return "Yesterday";
    try {
      return date.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });
    } catch (e) { return date.toDateString(); }
  }

  function trim() {
    while (thread.children.length > MAX_ITEMS) thread.removeChild(thread.firstChild);
    start.hidden = thread.children.length > 0;
  }

  function add(kind, text, who, when) {
    var date = when && !isNaN(when.getTime()) ? when : new Date();
    if (dayKey(date) !== lastDay) {
      lastDay = dayKey(date);
      var day = document.createElement("li");
      day.className = "day";
      day.textContent = dayName(date);
      thread.appendChild(day);
    }
    var item = document.createElement("li");
    item.className = kind;
    var box = document.createElement("div");
    box.className = "bubble";
    if (who) {
      var label = document.createElement("span");
      label.className = "who";
      label.textContent = who;
      box.appendChild(label);
    }
    var words = document.createElement("div");
    if (kind === "hers") writeRich(words, text); else words.textContent = text;
    box.appendChild(words);
    item.appendChild(box);
    if (kind === "hers" || kind.indexOf("said") === 0) {
      var time = document.createElement("time");
      time.className = "when";
      time.textContent = clock(date);
      item.appendChild(time);
    }
    thread.appendChild(item);
    trim();
    arrived();
    return words;
  }

  function addSaid(text, from, when) {
    var mine = !from || from === myName;
    add(mine ? "said" : "said other", text, mine ? "" : from, when);
  }

  function setActivity(kind, words) {
    activity.dataset.kind = kind;
    activity.textContent = words;
  }

  function setThinking(on) {
    body.classList.toggle("thinking", on);
    stop.hidden = !on;
    send.hidden = on;
    thread.setAttribute("aria-busy", on ? "true" : "false");
    setActivity(on ? "thinking" : "", on ? "She is thinking" : "");
    avatarState.thinking = Boolean(on);
    updatePocketStatusLine();
  }

  function setMood(name, postureName, postureHint) {
    if (MOODS.indexOf(name) === -1) return;
    var changed = body.dataset.mood !== name;
    var expr = name === "neutral" ? "calm" : name;
    body.dataset.mood = name;
    mood.dataset.mood = name;
    mood.textContent = expr;
    avatarState.mood = name;
    avatarState.expression = expr;
    if (postureName) avatarState.posture = String(postureName);
    if (postureHint && typeof postureHint === "object") {
      avatarState.headTiltDeg = Number(postureHint.headTiltDeg) || 0;
      avatarState.energyScale = Number(postureHint.energyScale) || 1;
    } else {
      var defaults = MOOD_POSTURES[name] || MOOD_POSTURES.neutral;
      avatarState.posture = defaults.name;
      avatarState.headTiltDeg = defaults.tilt;
      avatarState.energyScale = defaults.energy;
    }
    if (pocketStage) {
      pocketStage.dataset.mood = name;
      pocketStage.dataset.expression = expr;
      pocketStage.dataset.posture = avatarState.posture;
    }
    if (pocketExpression) pocketExpression.textContent = expr;
    if (arMoodPill) arMoodPill.textContent = expr;
    updatePocketStatusLine();
    if (changed) {
      mark.classList.remove("pop");
      void mark.offsetWidth; // lets the same little jump play again
      mark.classList.add("pop");
      renderAvatarOnce();
    }
  }

  // ----- Pocket Astra live 2D sprite rig & AR Desk Mode -----
  var MOOD_POSTURES = {
    neutral: { name: "neutral", tilt: 0, energy: 1.0, aura: "#59c8f5", halo: "#ffe27a" },
    happy: { name: "perk", tilt: 5, energy: 1.15, aura: "#ffe27a", halo: "#ff6fa3" },
    excited: { name: "perk", tilt: 7, energy: 1.38, aura: "#ffe27a", halo: "#59c8f5" },
    thinking: { name: "tilt", tilt: -8, energy: 0.9, aura: "#59c8f5", halo: "#9be2ff" },
    surprised: { name: "lean-in", tilt: 3, energy: 1.32, aura: "#ff6fa3", halo: "#ffe27a" },
    smug: { name: "tilt", tilt: 9, energy: 1.05, aura: "#ff6fa3", halo: "#ffe27a" },
    worried: { name: "slump", tilt: -5, energy: 0.8, aura: "#c9cbe0", halo: "#8ea8e8" },
    sad: { name: "slump", tilt: -9, energy: 0.72, aura: "#b8bcd6", halo: "#7f8fb5" }
  };
  var avatarState = {
    mood: "neutral",
    expression: "calm",
    posture: "neutral",
    headTiltDeg: 0,
    energyScale: 1.0,
    viseme: "closed",
    visemeUntil: 0,
    speaking: false,
    thinking: false,
    dndActive: false,
    dndReasons: [],
    gameActive: false,
    gameName: null,
    presenceState: "unknown",
    unreadNotifications: 0,
    queuedNotifications: 0,
    vrmAvailable: false,
    vrmMode: false,
    vrmLoadedInfo: null
  };
  var avatarRaf = 0;
  var avatarLoopRunning = false;

  // Shared MIT sample-2d-rig schema & allowlisted layer compositor (mirrors src/shared/sample2dRig.ts & rig2dSchema.ts).
  var SAMPLE_2D_RIG_PREFIX = "/assets/sample-2d-rig/";
  var SAMPLE_2D_RIG_IDLE_BOB = { amplitudePx: 3.5, periodSec: 3.6, swayDeg: 1.8 };
  var SAMPLE_2D_RIG_MOOD_OVERLAYS = {
    neutral: "layers/expr_neutral.svg",
    happy: "layers/expr_happy.svg",
    thinking: "layers/expr_thinking.svg",
    worried: "layers/expr_worried.svg",
    excited: "layers/expr_excited.svg",
    smug: "layers/expr_smug.svg",
    surprised: "layers/expr_surprised.svg",
    sad: "layers/expr_sad.svg"
  };
  var SAMPLE_2D_RIG_EXPRESSIONS = {
    neutral: "layers/expr_neutral.svg",
    happy: "layers/expr_happy.svg",
    warm: "layers/expr_excited.svg",
    focused: "layers/expr_smug.svg",
    thinking: "layers/expr_thinking.svg",
    surprised: "layers/expr_surprised.svg",
    sleepy: "layers/expr_sad.svg",
    alert: "layers/expr_worried.svg"
  };
  var SAMPLE_2D_RIG_BLUSH_OPACITY = {
    neutral: 0.65,
    happy: 0.85,
    warm: 0.9,
    focused: 0.45,
    thinking: 0.45,
    surprised: 0.75,
    sleepy: 0.4,
    alert: 0.5
  };
  var SAMPLE_2D_RIG_MOUTH_VISEMES = {
    closed: "layers/mouth_closed.svg",
    aa: "layers/mouth_a.svg",
    ih: "layers/mouth_i.svg",
    ou: "layers/mouth_u.svg",
    ee: "layers/mouth_e.svg",
    oh: "layers/mouth_o.svg"
  };
  var SAMPLE_2D_RIG_SVG_ASSETS = [
    "layers/base.svg",
    "layers/blush.svg",
    "layers/body.svg",
    "layers/brows.svg",
    "layers/expr_excited.svg",
    "layers/expr_happy.svg",
    "layers/expr_neutral.svg",
    "layers/expr_sad.svg",
    "layers/expr_smug.svg",
    "layers/expr_surprised.svg",
    "layers/expr_thinking.svg",
    "layers/expr_worried.svg",
    "layers/eyes_blink.svg",
    "layers/eyes_open.svg",
    "layers/mouth_a.svg",
    "layers/mouth_closed.svg",
    "layers/mouth_e.svg",
    "layers/mouth_i.svg",
    "layers/mouth_o.svg",
    "layers/mouth_u.svg"
  ];
  var sampleRigImages = Object.create(null);
  var sampleRigPreloadStarted = false;

  function normalizeSample2dMood(raw) {
    var k = String(raw || "").trim().toLowerCase();
    if (k === "warm") return "excited";
    if (k === "focused") return "smug";
    if (k === "sleepy") return "sad";
    if (k === "alert") return "worried";
    if (SAMPLE_2D_RIG_MOOD_OVERLAYS[k]) return k;
    return "neutral";
  }

  function normalizeSample2dExpression(raw) {
    var k = String(raw || "").trim().toLowerCase();
    if (k === "excited") return "warm";
    if (k === "smug") return "focused";
    if (k === "sad") return "sleepy";
    if (k === "worried") return "alert";
    if (SAMPLE_2D_RIG_EXPRESSIONS[k]) return k;
    return "neutral";
  }

  function normalizeSample2dVisemeKey(raw) {
    var k = String(raw || "").trim().toLowerCase();
    if (k === "a" || k === "aa") return "aa";
    if (k === "i" || k === "ih") return "ih";
    if (k === "u" || k === "ou") return "ou";
    if (k === "e" || k === "ee") return "ee";
    if (k === "o" || k === "oh") return "oh";
    return "closed";
  }

  function resolveSample2dRigFrame(opts) {
    var input = opts || {};
    var mood = normalizeSample2dMood(input.mood);
    var expr = normalizeSample2dExpression(input.mood);
    var blink = typeof input.blink === "number" ? input.blink >= 0.55 : Boolean(input.blink);
    var mouthKey = "closed";
    if (input.speaking !== false) {
      if (input.viseme !== undefined && input.viseme !== null && String(input.viseme).trim() !== "") {
        mouthKey = normalizeSample2dVisemeKey(input.viseme);
      } else if (input.speaking === true) {
        mouthKey = "aa";
      }
    }
    var overlayAsset = SAMPLE_2D_RIG_EXPRESSIONS[expr] || SAMPLE_2D_RIG_MOOD_OVERLAYS[mood] || SAMPLE_2D_RIG_EXPRESSIONS.neutral;
    var blushOpacity = typeof SAMPLE_2D_RIG_BLUSH_OPACITY[expr] === "number" ? SAMPLE_2D_RIG_BLUSH_OPACITY[expr] : 0.65;
    var eyesAsset = blink ? "layers/eyes_blink.svg" : "layers/eyes_open.svg";
    var mouthAsset = SAMPLE_2D_RIG_MOUTH_VISEMES[mouthKey] || "layers/mouth_closed.svg";
    return {
      rigId: "sample-2d-rig",
      schemaVersion: 1,
      mood: mood,
      expression: expr,
      blink: blink,
      mouthViseme: mouthKey,
      layers: [
        { id: "halo-base", role: "base", asset: "layers/base.svg", url: SAMPLE_2D_RIG_PREFIX + "layers/base.svg", zIndex: 0, opacity: 1 },
        { id: "body", role: "body", asset: "layers/body.svg", url: SAMPLE_2D_RIG_PREFIX + "layers/body.svg", zIndex: 10, opacity: 1 },
        { id: "blush", role: "overlay", asset: "layers/blush.svg", url: SAMPLE_2D_RIG_PREFIX + "layers/blush.svg", zIndex: 20, opacity: blushOpacity },
        { id: "eyes", role: "eyes", asset: eyesAsset, url: SAMPLE_2D_RIG_PREFIX + eyesAsset, zIndex: 30, opacity: 1 },
        { id: "brows", role: "brows", asset: "layers/brows.svg", url: SAMPLE_2D_RIG_PREFIX + "layers/brows.svg", zIndex: 40, opacity: 1 },
        { id: "mouth", role: "mouth", asset: mouthAsset, url: SAMPLE_2D_RIG_PREFIX + mouthAsset, zIndex: 50, opacity: 1 },
        { id: "mood-overlay", role: "overlay", asset: overlayAsset, url: SAMPLE_2D_RIG_PREFIX + overlayAsset, zIndex: 60, opacity: 0.95 }
      ]
    };
  }

  function isRigImageReady(img) {
    if (!img) return false;
    if (img.__astraFailed) return false;
    if (img.complete === true && ((img.naturalWidth || 0) > 0 || (img.width || 0) > 0)) return true;
    return img.__astraLoaded === true;
  }

  function ensureSample2dRigPreloaded() {
    if (sampleRigPreloadStarted) return;
    if (typeof window === "undefined" || !window || typeof window.Image !== "function") return;
    sampleRigPreloadStarted = true;
    var ImageCtor = window.Image;
    for (var i = 0; i < SAMPLE_2D_RIG_SVG_ASSETS.length; i += 1) {
      (function (relPath) {
        try {
          var img = new ImageCtor();
          img.decoding = "async";
          img.onload = function () {
            img.__astraLoaded = true;
            renderAvatarOnce();
          };
          img.onerror = function () {
            img.__astraFailed = true;
          };
          sampleRigImages[relPath] = img;
          img.src = SAMPLE_2D_RIG_PREFIX + relPath;
        } catch (e) {
          /* graceful fallback to procedural 2D sprite */
        }
      })(SAMPLE_2D_RIG_SVG_ASSETS[i]);
    }
  }

  function drawSample2dRig(ctx, cx, cy, size, state, tSec) {
    ensureSample2dRigPreloaded();
    if (!sampleRigPreloadStarted || typeof ctx.drawImage !== "function") return false;
    var blinkPhase = tSec % 3.4;
    var blinkActive = state.blink === true || blinkPhase > 3.24;
    var activeViseme = (Date.now() < state.visemeUntil)
      ? state.viseme
      : (state.speaking ? "A" : "closed");
    var frame = resolveSample2dRigFrame({
      mood: state.mood,
      speaking: Boolean(state.speaking || activeViseme !== "closed"),
      viseme: activeViseme,
      blink: blinkActive
    });

    // Require core silhouette, eyes, and mouth SVG layers before switching from procedural fallback.
    var bodyImg = sampleRigImages["layers/body.svg"];
    var eyesLayer = frame.layers[3];
    var mouthLayer = frame.layers[5];
    if (
      !isRigImageReady(bodyImg) ||
      !isRigImageReady(eyesLayer && sampleRigImages[eyesLayer.asset]) ||
      !isRigImageReady(mouthLayer && sampleRigImages[mouthLayer.asset])
    ) {
      return false;
    }

    var scale = size / 220;
    var bobPhase = (tSec / SAMPLE_2D_RIG_IDLE_BOB.periodSec) * Math.PI * 2;
    var bobY = Math.sin(bobPhase) * SAMPLE_2D_RIG_IDLE_BOB.amplitudePx * scale * (state.energyScale || 1);
    var excitedHop = state.mood === "excited" ? Math.abs(Math.sin(tSec * 5.2)) * -5 * scale : 0;
    var tiltRad = (((state.headTiltDeg || 0) * 0.35 + Math.sin(tSec * 1.3) * 1.1) * Math.PI) / 180;
    var half = size * 0.5;

    ctx.save();
    ctx.translate(cx, cy + bobY + excitedHop);
    ctx.rotate(tiltRad);
    for (var i = 0; i < frame.layers.length; i += 1) {
      var layer = frame.layers[i];
      var layerImg = sampleRigImages[layer.asset];
      if (!isRigImageReady(layerImg)) continue;
      ctx.globalAlpha = layer.opacity;
      ctx.drawImage(layerImg, -half, -half, size, size);
    }
    ctx.globalAlpha = 1;
    ctx.restore();
    return true;
  }
  var arState = {
    active: false,
    cameraMode: "idle",
    stream: null,
    xrSession: null,
    placed: true,
    xFrac: 0.5,
    yFrac: 0.62,
    scale: 1.0,
    reticleAt: 0,
    pointers: {},
    dragStart: null,
    pinchStartDist: 0,
    pinchStartScale: 1.0
  };

  function updatePocketStatusLine() {
    if (!pocketStatus) return;
    var bits = [];
    if (avatarState.thinking) bits.push("Thinking…");
    else if (avatarState.speaking) bits.push("Replying live");
    else bits.push("Live mood: " + avatarState.expression);
    if (avatarState.gameActive) bits.push("Game Mode" + (avatarState.gameName ? " (" + avatarState.gameName + ")" : ""));
    else if (avatarState.dndActive) bits.push("Do Not Disturb");
    if (avatarState.queuedNotifications > 0) bits.push(avatarState.queuedNotifications + " queued");
    if (avatarState.unreadNotifications > 0) bits.push(avatarState.unreadNotifications + " phone notice" + (avatarState.unreadNotifications === 1 ? "" : "s"));
    var pendingCount = Object.keys(cards).length;
    if (pendingCount > 0) bits.push(pendingCount + " approval" + (pendingCount === 1 ? "" : "s") + " waiting");
    pocketStatus.textContent = bits.join(" · ");
    if (pocketDnd) {
      pocketDnd.hidden = !avatarState.dndActive && !avatarState.gameActive;
      pocketDnd.textContent = avatarState.gameActive
        ? ("Game" + (avatarState.queuedNotifications > 0 ? " (" + avatarState.queuedNotifications + ")" : ""))
        : ("DND" + (avatarState.queuedNotifications > 0 ? " (" + avatarState.queuedNotifications + ")" : ""));
    }
    if (pocketPresence) {
      pocketPresence.hidden = avatarState.presenceState === "unknown";
      pocketPresence.textContent = avatarState.presenceState;
    }
    if (vrmToggle) {
      vrmToggle.hidden = !avatarState.vrmAvailable;
      vrmToggle.dataset.active = avatarState.vrmMode ? "yes" : "";
    }
  }

  function applyCompanionSnapshot(snap) {
    if (!snap || typeof snap !== "object") return;
    if (snap.mood) setMood(String(snap.mood), snap.posture, snap.postureHint);
    avatarState.dndActive = Boolean(snap.dndActive);
    avatarState.dndReasons = Array.isArray(snap.dndReasons) ? snap.dndReasons : [];
    avatarState.gameActive = Boolean(snap.gameActive);
    avatarState.gameName = snap.gameName ? String(snap.gameName) : null;
    avatarState.unreadNotifications = Number(snap.unreadNotifications) || 0;
    avatarState.queuedNotifications = Number(snap.queuedNotifications) || 0;
    if (snap.presence && snap.presence.state) avatarState.presenceState = String(snap.presence.state);
    if (typeof snap.vrmAvailable === "boolean") avatarState.vrmAvailable = snap.vrmAvailable;
    if (snap.meshStatus !== undefined) renderMeshStatus(snap.meshStatus);
    updatePocketStatusLine();
    renderAvatarOnce();
  }

  function driveVisemeFromText(delta) {
    var s = String(delta || "").toLowerCase();
    var v = "closed";
    for (var i = s.length - 1; i >= 0; i -= 1) {
      var ch = s[i];
      if (ch === "a") { v = "A"; break; }
      if (ch === "i" || ch === "y") { v = "I"; break; }
      if (ch === "u" || ch === "w") { v = "U"; break; }
      if (ch === "e") { v = "E"; break; }
      if (ch === "o") { v = "O"; break; }
    }
    if (v !== "closed") {
      avatarState.viseme = v;
      avatarState.visemeUntil = Date.now() + 260;
      renderAvatarOnce();
    }
  }

  function drawStar(ctx, x, y, outerR, innerR, points, fill, stroke) {
    ctx.beginPath();
    for (var i = 0; i < points * 2; i += 1) {
      var r = i % 2 === 0 ? outerR : innerR;
      var angle = (Math.PI * i) / points - Math.PI / 2;
      var px = x + Math.cos(angle) * r;
      var py = y + Math.sin(angle) * r;
      if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    ctx.closePath();
    if (fill) { ctx.fillStyle = fill; ctx.fill(); }
    if (stroke) { ctx.strokeStyle = stroke; ctx.stroke(); }
  }

  // Draws Astra Navi's layered 2D sprite rig (halo -> back hair -> body -> face -> eyes/blink -> brows -> mouth/viseme -> front bangs/hairpin -> mood overlays).
  function drawAstraSprite(ctx, cx, cy, size, state, tSec) {
    var palette = MOOD_POSTURES[state.mood] || MOOD_POSTURES.neutral;
    var s = size / 220;
    var breathe = Math.sin(tSec * (2.2 * state.energyScale)) * (2.4 * state.energyScale);
    var excitedHop = state.mood === "excited" ? Math.abs(Math.sin(tSec * 5.2)) * -7 : 0;
    var sadDroop = state.mood === "sad" ? 6 : (state.mood === "worried" ? 3 : 0);
    var tiltRad = ((state.headTiltDeg + Math.sin(tSec * 1.3) * 1.4) * Math.PI) / 180;
    // Blink cycle every ~3.4s for 140ms (disabled when happy crescent eyes already curved)
    var blinkPhase = tSec % 3.4;
    var blinkAmt = (blinkPhase > 3.24) ? Math.sin(((blinkPhase - 3.24) / 0.16) * Math.PI) : 0;
    var gazeX = state.mood === "thinking" ? 4.2 : Math.sin(tSec * 0.7) * 1.6;
    var gazeY = state.mood === "thinking" ? -2.4 : (state.mood === "sad" ? 2.2 : Math.cos(tSec * 0.5) * 0.8);
    var activeViseme = (Date.now() < state.visemeUntil) ? state.viseme : "closed";

    ctx.save();
    ctx.translate(cx, cy + breathe * s + excitedHop * s + sadDroop * s);
    ctx.scale(s, s);

    // Layer 0: Radiant halo & cosmic aura ring
    ctx.save();
    var haloGrad = ctx.createRadialGradient(0, -14, 18, 0, -14, 96);
    haloGrad.addColorStop(0, palette.aura + "55");
    haloGrad.addColorStop(1, palette.aura + "00");
    ctx.fillStyle = haloGrad;
    ctx.beginPath();
    ctx.arc(0, -14, 96, 0, Math.PI * 2);
    ctx.fill();
    ctx.rotate(tSec * (state.mood === "thinking" ? 0.9 : 0.25));
    ctx.strokeStyle = palette.halo;
    ctx.lineWidth = 3.2;
    ctx.setLineDash([12, 8]);
    ctx.beginPath();
    ctx.arc(0, -16, 76, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();

    // Layer 1: Back twin-tail hair silhouettes (moves softly with head tilt)
    ctx.save();
    ctx.rotate(tiltRad * 0.45);
    ctx.fillStyle = "#1b1f3b";
    ctx.strokeStyle = "#111428";
    ctx.lineWidth = 3;
    // Left twin-tail
    ctx.beginPath();
    ctx.moveTo(-46, -24);
    ctx.bezierCurveTo(-86, -8, -94, 48, -68, 84);
    ctx.bezierCurveTo(-56, 72, -48, 42, -42, 10);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    // Right twin-tail
    ctx.beginPath();
    ctx.moveTo(46, -24);
    ctx.bezierCurveTo(86, -8, 94, 48, 68, 84);
    ctx.bezierCurveTo(56, 72, 48, 42, 42, 10);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    // Cyan inner hair tips
    ctx.fillStyle = "#59c8f5";
    ctx.beginPath();
    ctx.ellipse(-70, 62, 7, 15, -0.25, 0, Math.PI * 2);
    ctx.ellipse(70, 62, 7, 15, 0.25, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // Layer 2: Shoulders & sailor-star collar
    ctx.save();
    ctx.fillStyle = "#262d59";
    ctx.strokeStyle = "#1b1f3b";
    ctx.lineWidth = 3.2;
    ctx.beginPath();
    ctx.moveTo(-54, 104);
    ctx.quadraticCurveTo(-48, 56, -18, 48);
    ctx.lineTo(18, 48);
    ctx.quadraticCurveTo(48, 56, 54, 104);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    // Crisp white/paper collar trim
    ctx.fillStyle = "#fffdf6";
    ctx.beginPath();
    ctx.moveTo(-34, 54);
    ctx.lineTo(0, 74);
    ctx.lineTo(34, 54);
    ctx.lineTo(24, 46);
    ctx.lineTo(0, 60);
    ctx.lineTo(-24, 46);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    // Blush bow ribbon
    ctx.fillStyle = "#ff6fa3";
    ctx.beginPath();
    ctx.moveTo(0, 72);
    ctx.lineTo(-14, 65);
    ctx.lineTo(-12, 81);
    ctx.closePath();
    ctx.moveTo(0, 72);
    ctx.lineTo(14, 65);
    ctx.lineTo(12, 81);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#ffe27a";
    ctx.beginPath();
    ctx.arc(0, 72, 4.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    // Neck
    ctx.fillStyle = "#ffe7d6";
    ctx.fillRect(-9, 36, 18, 18);
    ctx.restore();

    // Layer 3+: Head group (rotates with posture headTiltDeg)
    ctx.save();
    ctx.rotate(tiltRad);

    // Hair back dome
    ctx.fillStyle = "#1f254a";
    ctx.strokeStyle = "#111428";
    ctx.lineWidth = 3.2;
    ctx.beginPath();
    ctx.arc(0, -16, 58, Math.PI * 0.9, Math.PI * 2.1);
    ctx.quadraticCurveTo(58, 28, 38, 42);
    ctx.lineTo(-38, 42);
    ctx.quadraticCurveTo(-58, 28, -58, -16);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // Face oval
    ctx.fillStyle = "#fff0e5";
    ctx.strokeStyle = "#1b1f3b";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.ellipse(0, -2, 45, 47, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // Cheek blush
    var blushAlpha = (state.mood === "happy" || state.mood === "excited" || state.mood === "smug") ? 0.52 : 0.28;
    ctx.fillStyle = "rgba(255, 111, 163, " + blushAlpha + ")";
    ctx.beginPath();
    ctx.ellipse(-25, 11, 9, 5, -0.1, 0, Math.PI * 2);
    ctx.ellipse(25, 11, 9, 5, 0.1, 0, Math.PI * 2);
    ctx.fill();

    // Layer 4: Expressive Eyes
    function drawEye(ex, side) {
      ctx.save();
      ctx.translate(ex, -2);
      if (state.mood === "happy") {
        // Joyful smiling crescent arcs
        ctx.strokeStyle = "#1b1f3b";
        ctx.lineWidth = 4;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.arc(0, 4, 11, Math.PI * 1.12, Math.PI * 1.88);
        ctx.stroke();
        ctx.restore();
        return;
      }
      if (blinkAmt > 0.65) {
        ctx.strokeStyle = "#1b1f3b";
        ctx.lineWidth = 3.6;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(-11, 2);
        ctx.quadraticCurveTo(0, 6, 11, 2);
        ctx.stroke();
        ctx.restore();
        return;
      }
      var eyeH = state.mood === "surprised" ? 15 : (state.mood === "smug" ? 9 : 13) * (1 - blinkAmt * 0.7);
      // Sclera
      ctx.fillStyle = "#ffffff";
      ctx.strokeStyle = "#1b1f3b";
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      ctx.ellipse(0, 0, 11.5, Math.max(2.5, eyeH), 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // Iris (clipped inside eye)
      ctx.save();
      ctx.beginPath();
      ctx.ellipse(0, 0, 10.5, Math.max(2, eyeH - 1), 0, 0, Math.PI * 2);
      ctx.clip();
      var irisGrad = ctx.createLinearGradient(0, -10, 0, 12);
      irisGrad.addColorStop(0, "#1d2b6c");
      irisGrad.addColorStop(0.6, "#3a8fe8");
      irisGrad.addColorStop(1, "#7ee2ff");
      ctx.fillStyle = irisGrad;
      ctx.beginPath();
      ctx.ellipse(gazeX, gazeY, 8.2, 10.2, 0, 0, Math.PI * 2);
      ctx.fill();
      // Pupil (starry when excited!)
      if (state.mood === "excited") {
        drawStar(ctx, gazeX, gazeY, 6.2, 2.8, 4, "#ffe27a", null);
      } else {
        ctx.fillStyle = "#131736";
        ctx.beginPath();
        ctx.arc(gazeX, gazeY, state.mood === "surprised" ? 3.2 : 4.2, 0, Math.PI * 2);
        ctx.fill();
      }
      // Catchlights
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(gazeX - 3.2, gazeY - 3.8, 2.7, 0, Math.PI * 2);
      ctx.arc(gazeX + 3.4, gazeY + 3.0, 1.4, 0, Math.PI * 2);
      ctx.fill();
      // Half-lid overlay for smug
      if (state.mood === "smug") {
        ctx.fillStyle = "#fff0e5";
        ctx.fillRect(-14, -15, 28, 12);
      }
      ctx.restore();

      // Upper lash line
      ctx.strokeStyle = "#1b1f3b";
      ctx.lineWidth = 3.4;
      ctx.lineCap = "round";
      ctx.beginPath();
      if (state.mood === "smug") {
        ctx.moveTo(-12, -3);
        ctx.lineTo(12, -1);
      } else {
        ctx.moveTo(-12, -eyeH * 0.45);
        ctx.quadraticCurveTo(0, -eyeH - 3.5, 12, -eyeH * 0.35 + (side * 0.5));
      }
      ctx.stroke();
      ctx.restore();
    }
    drawEye(-19, -1);
    drawEye(19, 1);

    // Layer 5: Expressive Brows
    ctx.strokeStyle = "#1b1f3b";
    ctx.lineWidth = 3.0;
    ctx.lineCap = "round";
    function drawBrow(bx, side) {
      ctx.beginPath();
      if (state.mood === "worried" || state.mood === "sad") {
        ctx.moveTo(bx - 9 * side, -21);
        ctx.quadraticCurveTo(bx, -23, bx + 9 * side, -16);
      } else if (state.mood === "surprised" || state.mood === "excited") {
        ctx.moveTo(bx - 10, -23);
        ctx.quadraticCurveTo(bx, -29, bx + 10, -23);
      } else if (state.mood === "smug") {
        ctx.moveTo(bx - 10, side < 0 ? -18 : -23);
        ctx.quadraticCurveTo(bx, side < 0 ? -21 : -26, bx + 10, side < 0 ? -17 : -20);
      } else if (state.mood === "thinking") {
        ctx.moveTo(bx - 10, side < 0 ? -22 : -18);
        ctx.quadraticCurveTo(bx, side < 0 ? -26 : -20, bx + 10, side < 0 ? -21 : -19);
      } else {
        ctx.moveTo(bx - 9, -20);
        ctx.quadraticCurveTo(bx, -23, bx + 9, -20);
      }
      ctx.stroke();
    }
    drawBrow(-19, -1);
    drawBrow(19, 1);

    // Layer 6: Dynamic Mouth & Lip-Sync Visemes (A/I/U/E/O/closed)
    ctx.save();
    ctx.translate(0, 21);
    ctx.strokeStyle = "#1b1f3b";
    ctx.lineWidth = 2.8;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    if (activeViseme !== "closed") {
      ctx.fillStyle = "#e85d87";
      ctx.beginPath();
      if (activeViseme === "A") ctx.ellipse(0, 2, 9, 8.5, 0, 0, Math.PI * 2);
      else if (activeViseme === "O") ctx.ellipse(0, 2, 6.5, 7.5, 0, 0, Math.PI * 2);
      else if (activeViseme === "U") ctx.ellipse(0, 2, 4.5, 5.2, 0, 0, Math.PI * 2);
      else if (activeViseme === "I") ctx.ellipse(0, 1, 9.5, 4.2, 0, 0, Math.PI * 2);
      else ctx.ellipse(0, 1.5, 8.5, 5.8, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    } else if (state.mood === "happy" || state.mood === "excited") {
      ctx.fillStyle = "#ff6fa3";
      ctx.beginPath();
      ctx.moveTo(-10, -2);
      ctx.quadraticCurveTo(0, 11, 10, -2);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else if (state.mood === "surprised") {
      ctx.fillStyle = "#ff6fa3";
      ctx.beginPath();
      ctx.ellipse(0, 2, 5.2, 6.8, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    } else if (state.mood === "smug") {
      ctx.beginPath();
      ctx.moveTo(-8, 1);
      ctx.quadraticCurveTo(2, 5, 11, -3);
      ctx.stroke();
    } else if (state.mood === "worried" || state.mood === "sad") {
      ctx.beginPath();
      ctx.moveTo(-8, 4);
      ctx.quadraticCurveTo(0, -3, 8, 4);
      ctx.stroke();
    } else if (state.mood === "thinking") {
      ctx.beginPath();
      ctx.moveTo(-6, 1);
      ctx.quadraticCurveTo(1, -1, 7, 2);
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.moveTo(-7, 0);
      ctx.quadraticCurveTo(0, 5.5, 7, 0);
      ctx.stroke();
    }
    ctx.restore();

    // Layer 7: Front Bangs + Cyan Rim Sheen + Star Hairpin + Bouncy Ahoge
    ctx.fillStyle = "#1f254a";
    ctx.strokeStyle = "#111428";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(-50, -14);
    ctx.quadraticCurveTo(-48, -64, 0, -68);
    ctx.quadraticCurveTo(48, -64, 50, -14);
    ctx.lineTo(41, -4);
    ctx.lineTo(31, -24);
    ctx.lineTo(18, -8);
    ctx.lineTo(4, -29);
    ctx.lineTo(-10, -9);
    ctx.lineTo(-24, -27);
    ctx.lineTo(-37, -6);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // Hair highlight arc
    ctx.strokeStyle = "#59c8f5";
    ctx.lineWidth = 3.2;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.arc(0, -34, 34, Math.PI * 1.15, Math.PI * 1.48);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(0, -34, 34, Math.PI * 1.62, Math.PI * 1.82);
    ctx.stroke();

    // Bouncy ahoge
    var ahogeWag = Math.sin(tSec * (state.mood === "excited" ? 8 : 2.6)) * 5;
    ctx.strokeStyle = "#1b1f3b";
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(0, -66);
    ctx.quadraticCurveTo(10 + ahogeWag, -92, 24 + ahogeWag, -78);
    ctx.stroke();

    // Signature golden star hairpin
    drawStar(ctx, 32, -34, 11, 5, 4, "#ffe27a", "#1b1f3b");

    // Layer 8: Mood Overlays
    if (state.mood === "happy" || state.mood === "excited") {
      var pulse = 0.85 + Math.sin(tSec * 6) * 0.18;
      drawStar(ctx, -64, -44, 10 * pulse, 4 * pulse, 4, "#ffe27a", "#1b1f3b");
      drawStar(ctx, 64, -48, 8 * pulse, 3.2 * pulse, 4, "#ff6fa3", "#1b1f3b");
    } else if (state.mood === "thinking") {
      for (var d = 0; d < 3; d += 1) {
        var dy = Math.sin(tSec * 4 - d * 0.9) * 3;
        ctx.fillStyle = "#59c8f5";
        ctx.strokeStyle = "#1b1f3b";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(54 + d * 12, -46 - d * 8 + dy, 4 + d * 1.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    } else if (state.mood === "worried") {
      // Comic sweatdrop
      ctx.fillStyle = "#59c8f5";
      ctx.strokeStyle = "#1b1f3b";
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.moveTo(46, -24);
      ctx.quadraticCurveTo(56, -8, 46, -4);
      ctx.quadraticCurveTo(36, -8, 46, -24);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else if (state.mood === "surprised") {
      ctx.fillStyle = "#ff6fa3";
      ctx.strokeStyle = "#1b1f3b";
      ctx.lineWidth = 2.4;
      ctx.fillRect(54, -56, 8, 22);
      ctx.strokeRect(54, -56, 8, 22);
      ctx.beginPath();
      ctx.arc(58, -26, 4.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    } else if (state.mood === "smug") {
      drawStar(ctx, -56, -32, 9, 3, 4, "#ff6fa3", "#1b1f3b");
    }

    ctx.restore(); // head group
    ctx.restore(); // root
  }

  function renderAvatarOnce() {
    var tSec = Date.now() / 1000;
    if (pocketAvatar && typeof pocketAvatar.getContext === "function" && !avatarState.vrmMode) {
      var ctx = pocketAvatar.getContext("2d");
      if (ctx) {
        var w = pocketAvatar.width || 220;
        var h = pocketAvatar.height || 220;
        ctx.clearRect(0, 0, w, h);
        var usedRig = drawSample2dRig(ctx, w * 0.5, h * 0.5, Math.min(w, h) * 0.96, avatarState, tSec);
        if (!usedRig) {
          drawAstraSprite(ctx, w * 0.5, h * 0.54, Math.min(w, h) * 0.92, avatarState, tSec);
        }
        if (pocketStage) {
          pocketStage.dataset.rig = usedRig ? "sample-2d-rig" : "procedural";
        }
      }
    }
    if (arState.active && arCanvas && typeof arCanvas.getContext === "function") {
      renderArFrame(tSec);
    }
  }

  function startAvatarLoop() {
    if (avatarLoopRunning) return;
    if (typeof window.requestAnimationFrame !== "function") return;
    if (!pocketAvatar || typeof pocketAvatar.getContext !== "function") return;
    avatarLoopRunning = true;
    function tick() {
      if (!avatarLoopRunning) return;
      renderAvatarOnce();
      avatarRaf = window.requestAnimationFrame(tick);
    }
    avatarRaf = window.requestAnimationFrame(tick);
  }

  function stopAvatarLoop() {
    avatarLoopRunning = false;
    if (avatarRaf && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(avatarRaf);
    }
    avatarRaf = 0;
  }

  // ----- AR Desk Mode (getUserMedia rear camera + WebXR hit-test probe + simulated desk fallback) -----
  function syncArCanvasSize() {
    if (!arCanvas) return;
    var w = Math.max(320, window.innerWidth || 390);
    var h = Math.max(320, window.innerHeight || 720);
    if (arCanvas.width !== w || arCanvas.height !== h) {
      arCanvas.width = w;
      arCanvas.height = h;
    }
  }

  function renderArFrame(tSec) {
    syncArCanvasSize();
    var ctx = arCanvas.getContext("2d");
    if (!ctx) return;
    var w = arCanvas.width || 390;
    var h = arCanvas.height || 720;
    ctx.clearRect(0, 0, w, h);

    // Graceful desk surface simulator backdrop when physical camera is unavailable or denied.
    if (arState.cameraMode !== "live") {
      var bg = ctx.createLinearGradient(0, 0, 0, h);
      bg.addColorStop(0, "#151a36");
      bg.addColorStop(0.48, "#202952");
      bg.addColorStop(0.5, "#2b2439");
      bg.addColorStop(1, "#171422");
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, w, h);
      // Perspective desk surface grid
      var horizonY = h * 0.46;
      ctx.strokeStyle = "rgba(89, 200, 245, 0.28)";
      ctx.lineWidth = 1.5;
      for (var row = 1; row <= 8; row += 1) {
        var frac = (row * row) / 64;
        var y = horizonY + frac * (h - horizonY);
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
      }
      for (var col = -5; col <= 5; col += 1) {
        ctx.beginPath();
        ctx.moveTo(w * 0.5 + col * 24, horizonY);
        ctx.lineTo(w * 0.5 + col * (w * 0.24), h);
        ctx.stroke();
      }
    }

    var ax = w * arState.xFrac;
    var ay = h * arState.yFrac;
    var baseSize = Math.min(w, h) * 0.48 * arState.scale;

    // Grounded elliptical desk contact shadow directly below Astra
    var shadowY = ay + baseSize * 0.45;
    var shadowRx = baseSize * 0.34;
    var shadowRy = baseSize * 0.095;
    var shGrad = ctx.createRadialGradient(ax, shadowY, shadowRx * 0.1, ax, shadowY, shadowRx);
    shGrad.addColorStop(0, "rgba(9, 11, 26, 0.58)");
    shGrad.addColorStop(0.65, "rgba(9, 11, 26, 0.24)");
    shGrad.addColorStop(1, "rgba(9, 11, 26, 0)");
    ctx.fillStyle = shGrad;
    ctx.beginPath();
    ctx.ellipse(ax, shadowY, shadowRx, shadowRy, 0, 0, Math.PI * 2);
    ctx.fill();

    // Placement ring pulse when freshly tapped/repositioned
    var sincePlace = Date.now() - arState.reticleAt;
    if (sincePlace >= 0 && sincePlace < 1200) {
      var prog = sincePlace / 1200;
      ctx.strokeStyle = "rgba(255, 226, 122, " + (1 - prog) + ")";
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.ellipse(ax, shadowY, shadowRx * (0.6 + prog * 0.9), shadowRy * (0.6 + prog * 0.9), 0, 0, Math.PI * 2);
      ctx.stroke();
    }

    if (!drawSample2dRig(ctx, ax, ay, baseSize, avatarState, tSec)) {
      drawAstraSprite(ctx, ax, ay, baseSize, avatarState, tSec);
    }
  }

  function enterArMode() {
    if (!arOverlay || arState.active) return;
    arState.active = true;
    arState.reticleAt = Date.now();
    arOverlay.hidden = false;
    arOverlay.dataset.active = "yes";
    arOverlay.dataset.camera = "starting";
    if (arToggle) arToggle.dataset.active = "yes";
    if (arMoodPill) arMoodPill.textContent = avatarState.expression;
    if (arModePill) arModePill.textContent = "Starting camera…";
    if (arHint) arHint.textContent = "Tap desk to place Astra, drag to move, pinch or use -/+ to scale.";
    startAvatarLoop();
    renderAvatarOnce();

    function startCameraPassthrough(xrNote) {
      if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
        arState.cameraMode = "fallback";
        arOverlay.dataset.camera = "fallback";
        if (arModePill) arModePill.textContent = xrNote || "Desk fallback (no camera)";
        renderAvatarOnce();
        return;
      }
      navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false })
        .then(function (stream) {
          if (!arState.active) {
            stream.getTracks().forEach(function (t) { t.stop(); });
            return;
          }
          arState.stream = stream;
          arState.cameraMode = "live";
          arOverlay.dataset.camera = "live";
          if (arVideo) {
            arVideo.srcObject = stream;
            if (typeof arVideo.play === "function") arVideo.play().catch(function () {});
          }
          if (arModePill) arModePill.textContent = xrNote || "Camera passthrough";
          renderAvatarOnce();
        })
        .catch(function () {
          if (!arState.active) return;
          arState.cameraMode = "fallback";
          arOverlay.dataset.camera = "fallback";
          if (arModePill) arModePill.textContent = "Desk fallback (camera off)";
          renderAvatarOnce();
        });
    }

    if (navigator.xr && typeof navigator.xr.isSessionSupported === "function") {
      navigator.xr.isSessionSupported("immersive-ar")
        .then(function (supported) {
          if (!arState.active) return;
          if (supported && typeof navigator.xr.requestSession === "function") {
            return navigator.xr.requestSession("immersive-ar", { optionalFeatures: ["hit-test", "dom-overlay"], domOverlay: { root: arOverlay } })
              .then(function (xrSession) {
                if (!arState.active) { xrSession.end().catch(function () {}); return; }
                arState.xrSession = xrSession;
                arState.cameraMode = "webxr";
                arOverlay.dataset.camera = "webxr";
                if (arModePill) arModePill.textContent = "WebXR Hit-Test AR";
                xrSession.addEventListener("end", function () { arState.xrSession = null; });
              })
              .catch(function () { startCameraPassthrough("Camera passthrough"); });
          }
          startCameraPassthrough("Camera passthrough");
        })
        .catch(function () { startCameraPassthrough("Camera passthrough"); });
    } else {
      startCameraPassthrough("Camera passthrough");
    }
  }

  function exitArMode() {
    if (!arState.active) return;
    arState.active = false;
    arState.cameraMode = "idle";
    arState.pointers = {};
    arState.dragStart = null;
    if (arState.stream) {
      try { arState.stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) { /* ignore */ }
      arState.stream = null;
    }
    if (arVideo) { try { arVideo.srcObject = null; } catch (e) { /* ignore */ } }
    if (arState.xrSession) {
      try { arState.xrSession.end().catch(function () {}); } catch (e) { /* ignore */ }
      arState.xrSession = null;
    }
    if (arOverlay) {
      arOverlay.hidden = true;
      arOverlay.dataset.active = "no";
      arOverlay.dataset.camera = "idle";
    }
    if (arToggle) arToggle.dataset.active = "";
  }

  function toggleVrmPreview() {
    if (!avatarState.vrmAvailable) return;
    avatarState.vrmMode = !avatarState.vrmMode;
    if (pocketStage) pocketStage.dataset.mode = avatarState.vrmMode ? "vrm" : "2d";
    if (vrmPreview) vrmPreview.hidden = !avatarState.vrmMode;
    if (vrmToggle) vrmToggle.dataset.active = avatarState.vrmMode ? "yes" : "";
    if (!avatarState.vrmMode) {
      renderAvatarOnce();
      return;
    }
    if (avatarState.vrmLoadedInfo) {
      if (vrmStatus) vrmStatus.textContent = avatarState.vrmLoadedInfo;
      return;
    }
    if (!token || !session) return;
    if (vrmStatus) vrmStatus.textContent = "Fetching local VRM…";
    fetch("/api/avatar/vrm", {
      headers: { Authorization: "Bearer " + token, "X-Session": session },
      cache: "no-store"
    })
      .then(function (resp) {
        if (!resp.ok) throw new Error("HTTP " + resp.status);
        var modelName = resp.headers.get("x-avatar-name") || "Local VRM";
        return resp.arrayBuffer().then(function (buf) { return { name: modelName, bytes: buf.byteLength }; });
      })
      .then(function (info) {
        var kb = Math.max(1, Math.round(info.bytes / 1024));
        avatarState.vrmLoadedInfo = info.name + " (" + kb + " KB GLB) · " + avatarState.expression;
        if (vrmStatus) vrmStatus.textContent = avatarState.vrmLoadedInfo;
      })
      .catch(function () {
        avatarState.vrmMode = false;
        if (vrmPreview) vrmPreview.hidden = true;
        if (pocketStage) pocketStage.dataset.mode = "2d";
        if (vrmToggle) vrmToggle.dataset.active = "";
      });
  }

  if (arToggle) arToggle.addEventListener("click", enterArMode);
  if (arExit) arExit.addEventListener("click", exitArMode);
  if (vrmToggle) vrmToggle.addEventListener("click", toggleVrmPreview);
  if (stageCollapse) {
    stageCollapse.addEventListener("click", function () {
      if (!pocketStage) return;
      var collapsed = pocketStage.classList.toggle("collapsed");
      stageCollapse.textContent = collapsed ? "Show" : "Hide";
      stageCollapse.setAttribute("aria-expanded", collapsed ? "false" : "true");
    });
  }
  if (arScaleDown) {
    arScaleDown.addEventListener("click", function () {
      arState.scale = Math.max(0.45, Number((arState.scale - 0.15).toFixed(2)));
      renderAvatarOnce();
    });
  }
  if (arScaleUp) {
    arScaleUp.addEventListener("click", function () {
      arState.scale = Math.min(2.2, Number((arState.scale + 0.15).toFixed(2)));
      renderAvatarOnce();
    });
  }
  if (arReset) {
    arReset.addEventListener("click", function () {
      arState.xFrac = 0.5;
      arState.yFrac = 0.62;
      arState.scale = 1.0;
      arState.reticleAt = Date.now();
      renderAvatarOnce();
    });
  }
  if (arCanvas) {
    arCanvas.addEventListener("pointerdown", function (ev) {
      if (!arState.active) return;
      var rect = arCanvas.getBoundingClientRect ? arCanvas.getBoundingClientRect() : { left: 0, top: 0, width: 390, height: 720 };
      var w = rect.width || arCanvas.width || 390;
      var h = rect.height || arCanvas.height || 720;
      var px = (ev.clientX || 0) - rect.left;
      var py = (ev.clientY || 0) - rect.top;
      arState.pointers[ev.pointerId || 1] = { x: px, y: py };
      var keys = Object.keys(arState.pointers);
      if (keys.length === 1) {
        arState.xFrac = Math.max(0.12, Math.min(0.88, px / w));
        arState.yFrac = Math.max(0.22, Math.min(0.82, py / h));
        arState.reticleAt = Date.now();
        arState.dragStart = { x: px, y: py };
        renderAvatarOnce();
      } else if (keys.length === 2) {
        var p1 = arState.pointers[keys[0]];
        var p2 = arState.pointers[keys[1]];
        arState.pinchStartDist = Math.hypot(p2.x - p1.x, p2.y - p1.y) || 1;
        arState.pinchStartScale = arState.scale;
      }
    });
    arCanvas.addEventListener("pointermove", function (ev) {
      if (!arState.active) return;
      var pid = ev.pointerId || 1;
      if (!arState.pointers[pid]) return;
      var rect = arCanvas.getBoundingClientRect ? arCanvas.getBoundingClientRect() : { left: 0, top: 0, width: 390, height: 720 };
      var w = rect.width || arCanvas.width || 390;
      var h = rect.height || arCanvas.height || 720;
      var px = (ev.clientX || 0) - rect.left;
      var py = (ev.clientY || 0) - rect.top;
      arState.pointers[pid] = { x: px, y: py };
      var keys = Object.keys(arState.pointers);
      if (keys.length === 1) {
        arState.xFrac = Math.max(0.12, Math.min(0.88, px / w));
        arState.yFrac = Math.max(0.22, Math.min(0.82, py / h));
        renderAvatarOnce();
      } else if (keys.length >= 2) {
        var p1 = arState.pointers[keys[0]];
        var p2 = arState.pointers[keys[1]];
        var dist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
        if (arState.pinchStartDist > 0 && dist > 0) {
          arState.scale = Math.max(0.45, Math.min(2.2, arState.pinchStartScale * (dist / arState.pinchStartDist)));
          renderAvatarOnce();
        }
      }
    });
    function releaseArPointer(ev) {
      delete arState.pointers[ev.pointerId || 1];
      if (Object.keys(arState.pointers).length < 2) arState.pinchStartDist = 0;
    }
    arCanvas.addEventListener("pointerup", releaseArPointer);
    arCanvas.addEventListener("pointercancel", releaseArPointer);
    arCanvas.addEventListener("wheel", function (ev) {
      if (!arState.active) return;
      if (ev.preventDefault) ev.preventDefault();
      var delta = (ev.deltaY || 0) > 0 ? -0.08 : 0.08;
      arState.scale = Math.max(0.45, Math.min(2.2, arState.scale + delta));
      renderAvatarOnce();
    }, { passive: false });
  }

  // ----- a mission's step, waiting for a yes or a no -----
  // Everything on a card is put there as text. Nothing answers one but a tap on one of
  // its two buttons: not Enter in the message box, not signing in, not a tap elsewhere.
  function piece(tag, name, text) {
    var made = document.createElement(tag);
    made.className = name;
    made.textContent = text;
    return made;
  }

  var asksHead = piece("p", "asks-head", "");

  // A card that has only just appeared cannot be answered yet: a finger already on its
  // way to something else (the sign-in button, another card) must not land on "Allow".
  var CARD_WAKES_MS = 800;

  function wakeLater(id, card) {
    clearTimeout(card.wake);
    card.ready = false;
    card.allow.disabled = true;
    card.deny.disabled = true;
    if (card.pcOnly) return;
    card.wake = setTimeout(function () {
      if (cards[id] !== card || card.busy || card.done || card.pcOnly) return;
      card.ready = true;
      card.allow.disabled = false;
      card.deny.disabled = false;
    }, CARD_WAKES_MS);
  }

  function restCards() {
    Object.keys(cards).forEach(function (id) {
      var card = cards[id];
      if (!card.busy && !card.done) wakeLater(id, card);
    });
    restCameraCards();
  }

  function dropCards() {
    Object.keys(cards).forEach(function (id) { clearTimeout(cards[id].wake); });
    cards = {};
    asks.textContent = "";
    asks.hidden = true;
    dropCameraCards();
  }

  // ----- phone camera borrow requests -----
  var cameraHead = piece("p", "asks-head", "");

  function cameraPurposeLabel(purpose) {
    if (purpose === "document_scan") return "Scan a document";
    if (purpose === "two_factor_qr") return "Capture a 2FA QR code";
    return "Take a snapshot";
  }

  function wakeCameraLater(id, card) {
    clearTimeout(card.wake);
    card.ready = false;
    card.take.disabled = true;
    card.decline.disabled = true;
    card.wake = setTimeout(function () {
      if (cameraCards[id] !== card || card.busy || card.done) return;
      card.ready = true;
      card.take.disabled = false;
      card.decline.disabled = false;
    }, CARD_WAKES_MS);
  }

  function restCameraCards() {
    Object.keys(cameraCards).forEach(function (id) {
      var card = cameraCards[id];
      if (!card.busy && !card.done) wakeCameraLater(id, card);
    });
  }

  function dropCameraCards() {
    Object.keys(cameraCards).forEach(function (id) { clearTimeout(cameraCards[id].wake); });
    cameraCards = {};
    activeCameraCaptureId = null;
    if (cameraAsks) {
      cameraAsks.textContent = "";
      cameraAsks.hidden = true;
    }
  }

  function countCameraCards() {
    var many = Object.keys(cameraCards).length;
    if (many === 0) { dropCameraCards(); return; }
    cameraHead.textContent = many === 1
      ? "PC requested your phone camera"
      : many + " camera requests waiting";
  }

  function removeCameraCard(id) {
    var card = cameraCards[id];
    if (!card) return;
    delete cameraCards[id];
    clearTimeout(card.wake);
    if (activeCameraCaptureId === id) activeCameraCaptureId = null;
    if (cameraAsks && card.root.parentNode === cameraAsks) cameraAsks.removeChild(card.root);
    countCameraCards();
  }

  function settleCameraCard(id, words) {
    var card = cameraCards[id];
    if (!card) return;
    card.busy = false;
    card.done = true;
    card.row.hidden = true;
    card.note.textContent = words;
    setTimeout(function () { if (cameraCards[id] === card) removeCameraCard(id); }, 4000);
  }

  function resetCameraCardBusy(id, words) {
    var card = cameraCards[id];
    if (!card || card.done) return;
    card.busy = false;
    card.take.disabled = false;
    card.decline.disabled = false;
    card.note.textContent = words;
  }

  function uploadCameraImage(id, mimeType, dataBase64) {
    var card = cameraCards[id];
    if (!card || card.done || !token || !session) return;
    card.busy = true;
    card.take.disabled = true;
    card.decline.disabled = true;
    card.note.textContent = "Uploading frame over TLS…";
    var payload = {
      requestId: id,
      mimeType: mimeType,
      dataBase64: dataBase64
    };
    if (card.nonce) payload.nonce = card.nonce;
    post("/api/camera/upload", payload, true)
      .then(function (result) {
        if (cameraCards[id] !== card) return;
        if (refused(result.status, result.data)) return;
        if (result.status === 200) {
          settleCameraCard(id, "Photo sent to your PC (read in memory only).");
          return;
        }
        resetCameraCardBusy(id, result.data.error || "Photo upload was refused (" + result.status + ").");
      })
      .catch(function () {
        if (cameraCards[id] === card) resetCameraCardBusy(id, NO_ANSWER);
      });
  }

  function readCameraFileFallback(id, file) {
    if (typeof FileReader !== "function") {
      resetCameraCardBusy(id, "This browser cannot read the captured photo.");
      return;
    }
    var mime = String(file.type || "").toLowerCase();
    if (mime !== "image/jpeg" && mime !== "image/png") {
      resetCameraCardBusy(id, "Only JPEG or PNG photos can be uploaded.");
      return;
    }
    var readerObj = new FileReader();
    readerObj.onload = function () {
      var raw = String(readerObj.result || "");
      var comma = raw.indexOf(",");
      if (comma < 0) {
        resetCameraCardBusy(id, "Could not encode photo.");
        return;
      }
      uploadCameraImage(id, mime, raw.slice(comma + 1));
    };
    readerObj.onerror = function () {
      resetCameraCardBusy(id, "Could not read photo.");
    };
    readerObj.readAsDataURL(file);
  }

  function encodeAndUploadCameraFile(id, file) {
    var card = cameraCards[id];
    if (!card || card.done) return;
    card.busy = true;
    card.take.disabled = true;
    card.decline.disabled = true;
    card.note.textContent = "Preparing photo…";
    if (typeof createImageBitmap === "function" && typeof document.createElement === "function") {
      createImageBitmap(file)
        .then(function (bitmap) {
          try {
            var maxSide = 1600;
            var w = bitmap.width || 1;
            var h = bitmap.height || 1;
            var scale = Math.min(1, maxSide / Math.max(w, h));
            var outW = Math.max(1, Math.round(w * scale));
            var outH = Math.max(1, Math.round(h * scale));
            var canvas = document.createElement("canvas");
            canvas.width = outW;
            canvas.height = outH;
            var ctx = canvas.getContext && canvas.getContext("2d");
            if (!ctx || typeof canvas.toDataURL !== "function") {
              if (bitmap.close) bitmap.close();
              readCameraFileFallback(id, file);
              return;
            }
            ctx.drawImage(bitmap, 0, 0, outW, outH);
            if (bitmap.close) bitmap.close();
            var dataUrl = canvas.toDataURL("image/jpeg", 0.85);
            var comma = dataUrl.indexOf(",");
            if (comma < 0) {
              readCameraFileFallback(id, file);
              return;
            }
            uploadCameraImage(id, "image/jpeg", dataUrl.slice(comma + 1));
          } catch (e) {
            readCameraFileFallback(id, file);
          }
        })
        .catch(function () {
          readCameraFileFallback(id, file);
        });
      return;
    }
    readCameraFileFallback(id, file);
  }

  function captureCameraCard(id) {
    var card = cameraCards[id];
    if (!card || !card.ready || card.busy || card.done || !token || !session) return;
    exitArMode();
    activeCameraCaptureId = id;
    if (canNativeCamera()) {
      card.busy = true;
      card.take.disabled = true;
      card.decline.disabled = true;
      card.note.textContent = "Opening camera…";
      try {
        app.requestCameraFrame(id, card.purpose, token);
      } catch (e) {
        resetCameraCardBusy(id, "Could not open camera.");
      }
      return;
    }
    if (!cameraFile) {
      resetCameraCardBusy(id, "Camera capture is not available on this browser.");
      return;
    }
    cameraFile.setAttribute("capture", card.facing === "front" ? "user" : "environment");
    cameraFile.value = "";
    cameraFile.click();
  }

  function declineCameraCard(id) {
    var card = cameraCards[id];
    if (!card || !card.ready || card.busy || card.done) return;
    card.busy = true;
    card.take.disabled = true;
    card.decline.disabled = true;
    card.note.textContent = "";
    post("/api/camera/cancel", { requestId: id, reason: "Declined on phone." }, true)
      .then(function (result) {
        if (cameraCards[id] !== card) return;
        if (refused(result.status, result.data)) return;
        if (result.status === 200 || result.status === 404) {
          settleCameraCard(id, "Declined. No photo was taken.");
          return;
        }
        resetCameraCardBusy(id, result.data.error || "Could not decline request.");
      })
      .catch(function () {
        if (cameraCards[id] === card) resetCameraCardBusy(id, NO_ANSWER);
      });
  }

  function showCameraCard(given) {
    if (!cameraAsks) return;
    var id = String((given && given.requestId) || "");
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(id) || cameraCards[id]) return;
    if (Object.keys(cameraCards).length === 0) {
      cameraAsks.textContent = "";
      cameraAsks.appendChild(cameraHead);
    }
    var purpose = String((given && given.purpose) || "snapshot");
    var facing = given && (given.facing === "front" || given.facing === "back") ? given.facing : "back";
    var nonce = given && typeof given.nonce === "string" ? given.nonce : "";
    var root = document.createElement("article");
    root.className = "ask";
    root.dataset.id = id;
    root.appendChild(piece("p", "ask-mission", "Camera borrow (" + purpose + ", " + facing + " camera)"));
    root.appendChild(piece("h3", "ask-title", cameraPurposeLabel(purpose)));
    root.appendChild(piece("p", "ask-reason", "One single-use photo is sent over TLS to your PC and read in memory. Nothing is saved on your PC unless you ask."));
    var row = document.createElement("div");
    row.className = "ask-buttons";
    var decline = piece("button", "quiet", "Decline");
    var take = piece("button", "", "Take photo");
    decline.type = "button";
    take.type = "button";
    decline.disabled = true;
    take.disabled = true;
    row.appendChild(decline);
    row.appendChild(take);
    root.appendChild(row);
    var note = piece("p", "ask-note", "");
    note.setAttribute("role", "status");
    root.appendChild(note);
    var card = {
      root: root,
      row: row,
      take: take,
      decline: decline,
      note: note,
      purpose: purpose,
      facing: facing,
      nonce: nonce,
      busy: false,
      done: false,
      ready: false,
      wake: 0
    };
    cameraCards[id] = card;
    wakeCameraLater(id, card);
    countCameraCards();
    take.addEventListener("click", function () { captureCameraCard(id); });
    decline.addEventListener("click", function () { declineCameraCard(id); });
    cameraAsks.appendChild(root);
    cameraAsks.hidden = false;
    if (navigator.vibrate) navigator.vibrate([60, 40, 60]);
  }

  function loadPendingCameraRequests() {
    if (!token || !session) return;
    ask("GET", "/api/camera/pending", null, true)
      .then(function (result) {
        if (refused(result.status, result.data)) return;
        if (result.status !== 200 || !Array.isArray(result.data.requests)) return;
        result.data.requests.forEach(function (req) { showCameraCard(req); });
      })
      .catch(function () { /* SSE delivers active requests too */ });
  }

  if (cameraFile) {
    cameraFile.addEventListener("change", function () {
      var id = activeCameraCaptureId;
      activeCameraCaptureId = null;
      var files = cameraFile.files;
      var chosen = files && files[0] ? files[0] : null;
      if (!id || !cameraCards[id] || !chosen) return;
      encodeAndUploadCameraFile(id, chosen);
    });
  }

  window.astraNaviCameraReady = window.aiChanCameraReady = function (reqId, mimeType, base64OrNull) {
    var id = String(reqId || activeCameraCaptureId || "");
    activeCameraCaptureId = null;
    if (!id || !cameraCards[id]) return;
    if (base64OrNull) {
      uploadCameraImage(id, String(mimeType || "image/jpeg"), String(base64OrNull));
      return;
    }
    settleCameraCard(id, "Photo sent to your PC (read in memory only).");
  };

  window.astraNaviCameraError = window.aiChanCameraError = function (msg) {
    var id = activeCameraCaptureId;
    activeCameraCaptureId = null;
    if (id && cameraCards[id]) {
      resetCameraCardBusy(id, String(msg || "Camera capture failed."));
    } else if (msg) {
      add("caution", String(msg), "");
    }
  };

  // ----- structured PC commands (/api/command) -----
  function clearCommandConfirm() {
    if (pendingCommandConfirm) clearTimeout(pendingCommandConfirm.wake);
    pendingCommandConfirm = null;
    if (commandConfirm) commandConfirm.hidden = true;
    if (commandConfirmDigest) commandConfirmDigest.textContent = "";
    if (commandConfirmText) commandConfirmText.textContent = "";
    if (commandConfirmOk) commandConfirmOk.disabled = true;
  }

  function clearCommandState() {
    clearCommandConfirm();
    if (commandNote) commandNote.textContent = "";
    if (commandOutput) {
      commandOutput.textContent = "";
      commandOutput.hidden = true;
    }
  }

  function dispatchStationCommand(cmd, args, approvalToken) {
    if (!token || !session) return;
    if (commandRun) commandRun.disabled = true;
    if (commandNote) commandNote.textContent = "Running " + cmd + "…";
    var bodyPayload = { command: cmd, args: args || {} };
    if (approvalToken) bodyPayload.approvalToken = approvalToken;
    post("/api/command", bodyPayload, true)
      .then(function (result) {
        if (refused(result.status, result.data, function () { dispatchStationCommand(cmd, args, approvalToken); })) return;
        if (result.status === 409 && result.data && result.data.confirmationRequired && result.data.approvalToken) {
          clearCommandConfirm();
          var digest = String(result.data.actionDigest || "");
          var summary = String(result.data.summary || cmd);
          if (commandConfirmDigest) {
            commandConfirmDigest.textContent = "Confirm action (digest " + digest.slice(0, 12) + "…)";
          }
          if (commandConfirmText) {
            commandConfirmText.textContent = "Confirm running on your PC: " + summary;
          }
          if (commandConfirm) commandConfirm.hidden = false;
          if (commandConfirmOk) commandConfirmOk.disabled = true;
          var confirmEntry = {
            command: cmd,
            args: args || {},
            approvalToken: result.data.approvalToken,
            ready: false,
            wake: 0
          };
          pendingCommandConfirm = confirmEntry;
          confirmEntry.wake = setTimeout(function () {
            if (pendingCommandConfirm !== confirmEntry) return;
            confirmEntry.ready = true;
            if (commandConfirmOk) commandConfirmOk.disabled = false;
          }, CARD_WAKES_MS);
          if (commandNote) commandNote.textContent = "Tap Confirm action to run " + cmd + ".";
          return;
        }
        clearCommandConfirm();
        if (result.status === 202 || result.status === 200) {
          if (commandNote) commandNote.textContent = cmd + ": completed.";
          if (commandOutput) {
            var shown = result.data && result.data.result !== undefined ? result.data.result : result.data;
            commandOutput.textContent = JSON.stringify(shown, null, 2);
            commandOutput.hidden = false;
          }
          return;
        }
        if (commandNote) {
          commandNote.textContent = (result.data && result.data.error) || "Command failed (" + result.status + ").";
        }
      })
      .catch(function () {
        if (commandNote) commandNote.textContent = NO_ANSWER;
      })
      .then(function () {
        if (commandRun) commandRun.disabled = false;
      });
  }

  if (commandQuick) {
    commandQuick.addEventListener("click", function (event) {
      var btn = event.target && event.target.closest ? event.target.closest("button") : null;
      if (!btn) return;
      var cmd = btn.dataset && btn.dataset.cmd ? String(btn.dataset.cmd) : "";
      if (!cmd) return;
      dispatchStationCommand(cmd, {}, null);
    });
  }

  if (commandForm) {
    commandForm.addEventListener("submit", function (event) {
      event.preventDefault();
      var cmd = commandName ? String(commandName.value || "").trim() : "";
      if (!cmd) return;
      var rawArgs = commandArgs ? String(commandArgs.value || "").trim() : "";
      var parsedArgs = {};
      if (rawArgs) {
        try {
          var parsed = JSON.parse(rawArgs);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            if (commandNote) commandNote.textContent = "Arguments must be a JSON object.";
            return;
          }
          parsedArgs = parsed;
        } catch (e) {
          if (commandNote) commandNote.textContent = "Arguments must be valid JSON.";
          return;
        }
      }
      dispatchStationCommand(cmd, parsedArgs, null);
    });
  }

  if (commandConfirmCancel) {
    commandConfirmCancel.addEventListener("click", function () {
      clearCommandConfirm();
      if (commandNote) commandNote.textContent = "Command cancelled.";
    });
  }

  if (commandConfirmOk) {
    commandConfirmOk.addEventListener("click", function () {
      var pending = pendingCommandConfirm;
      if (!pending || !pending.ready) return;
      clearCommandConfirm();
      dispatchStationCommand(pending.command, pending.args, pending.approvalToken);
    });
  }

  function renderMissionInbox(inbox) {
    inboxState = inbox && typeof inbox === "object" ? inbox : null;
    if (!inboxBox) return;
    var obj = inboxState && inboxState.activeObjective ? inboxState.activeObjective : null;
    var verified = inboxState && Array.isArray(inboxState.verifiedOutcomes) ? inboxState.verifiedOutcomes : [];
    var decision = inboxState && inboxState.nextDecision ? inboxState.nextDecision : null;
    var recoveries = inboxState && Array.isArray(inboxState.recoveryProposals)
      ? inboxState.recoveryProposals.filter(function (p) {
          return p && typeof p === "object" && (!p.status || p.status === "pending");
        })
      : [];
    var items = inboxState && Array.isArray(inboxState.items) ? inboxState.items : [];
    if (!obj && verified.length === 0 && !decision && recoveries.length === 0 && items.length === 0) {
      inboxBox.hidden = true;
      if (inboxTitle) inboxTitle.textContent = "";
      if (inboxMeta) inboxMeta.textContent = "";
      if (inboxSummary) { inboxSummary.textContent = ""; inboxSummary.hidden = true; }
      if (inboxVerified) inboxVerified.textContent = "";
      if (inboxVerifiedBox) inboxVerifiedBox.hidden = true;
      if (inboxRecoveryBox) { inboxRecoveryBox.textContent = ""; inboxRecoveryBox.hidden = true; }
      if (inboxDecisionPrompt) inboxDecisionPrompt.textContent = "";
      if (inboxDecisionActions) inboxDecisionActions.textContent = "";
      if (inboxDecisionBox) inboxDecisionBox.hidden = true;
      if (inboxNote) inboxNote.textContent = "";
      return;
    }

    if (inboxTitle) inboxTitle.textContent = obj ? String(obj.title || "Current objective") : "Mission Inbox";
    if (inboxMeta) {
      inboxMeta.textContent = obj
        ? String(obj.status || "") + (obj.progress ? " · " + String(obj.progress) : "")
        : String(items.length) + " item" + (items.length === 1 ? "" : "s");
    }
    if (inboxSummary) {
      var sumText = obj && obj.summary ? String(obj.summary) : "";
      inboxSummary.textContent = sumText;
      inboxSummary.hidden = !sumText;
    }

    if (inboxVerified && inboxVerifiedBox) {
      inboxVerified.textContent = "";
      verified.slice(0, 6).forEach(function (v) {
        var li = document.createElement("li");
        var label = String(v.label || "Verified");
        var detail = v.detail ? " — " + String(v.detail) : "";
        li.textContent = label + detail;
        inboxVerified.appendChild(li);
      });
      inboxVerifiedBox.hidden = verified.length === 0;
    }

    var renderedRecoveryIds = {};
    if (inboxRecoveryBox) {
      inboxRecoveryBox.textContent = "";
      recoveries.forEach(function (prop) {
        var propId = String(prop.proposalId || "").trim();
        if (!propId) return;
        renderedRecoveryIds[propId] = true;
        var isPcOnly = Boolean(prop.pcOnly === true || prop.sensitive === true);
        var stepNum = Math.max(1, Number(prop.stepNumber) || 1);
        var attemptNum = Math.max(1, Math.min(2, Number(prop.recoveryAttempt) || 1));
        var maxAtt = Math.max(1, Math.min(2, Number(prop.maxAttempts) || 2));

        var card = document.createElement("article");
        card.className = isPcOnly ? "inbox-recovery-card ask-pc-only" : "inbox-recovery-card";
        card.dataset.proposalId = propId;
        if (isPcOnly) card.dataset.pcOnly = "yes";

        card.appendChild(piece(
          "p",
          "inbox-recovery-head",
          "Step " + stepNum + " failed — Approve revised step? (Attempt " + attemptNum + "/" + maxAtt + ")"
        ));
        if (prop.failedStepTitle) {
          card.appendChild(piece("p", "inbox-recovery-failed", "Failed step: " + String(prop.failedStepTitle)));
        }
        if (prop.failureReason) {
          card.appendChild(piece("p", "inbox-recovery-reason", "Reason: " + String(prop.failureReason)));
        }
        var toolSuffix = prop.proposedToolName ? " (" + String(prop.proposedToolName) + ")" : "";
        card.appendChild(piece(
          "p",
          "inbox-recovery-tool",
          "Revised step: " + String(prop.proposedStepTitle || "Revised step") + toolSuffix
        ));
        if (prop.proposedCommandPreview) {
          card.appendChild(piece("pre", "pinned-cmd inbox-recovery-preview", String(prop.proposedCommandPreview)));
        }

        var actionsRow = document.createElement("div");
        actionsRow.className = "inbox-recovery-actions";
        if (isPcOnly) {
          card.appendChild(piece("p", "ask-pc-only-badge", "Approve on PC only"));
          var pcOnlyBtn = piece("button", "", "Approve on PC only");
          pcOnlyBtn.type = "button";
          pcOnlyBtn.disabled = true;
          actionsRow.appendChild(pcOnlyBtn);
          card.appendChild(actionsRow);
          card.appendChild(piece(
            "p",
            "inbox-recovery-note",
            "Approve on PC only. Sensitive, key, or mission-resume recovery actions must be approved directly on your PC."
          ));
        } else {
          var approveBtn = piece("button", "", "Approve revised step");
          approveBtn.type = "button";
          approveBtn.addEventListener("click", function () {
            actMissionInbox({
              action: "decide_recovery",
              proposalId: propId,
              taskId: prop.taskId || (inboxState && inboxState.lastActionableTaskId) || undefined,
              allow: true
            });
          });
          var denyBtn = piece("button", "quiet", "Deny");
          denyBtn.type = "button";
          denyBtn.addEventListener("click", function () {
            actMissionInbox({
              action: "decide_recovery",
              proposalId: propId,
              taskId: prop.taskId || (inboxState && inboxState.lastActionableTaskId) || undefined,
              allow: false
            });
          });
          actionsRow.appendChild(approveBtn);
          actionsRow.appendChild(denyBtn);
          card.appendChild(actionsRow);
          var freshOk = isFreshAuthActive();
          var stepUpPill = piece(
            "p",
            "inbox-recovery-stepup",
            freshOk
              ? "Biometric step-up active (<= 5m)"
              : "Requires <= 5m biometric or sign-in step-up"
          );
          stepUpPill.dataset.fresh = freshOk ? "yes" : "no";
          card.appendChild(stepUpPill);
        }
        inboxRecoveryBox.appendChild(card);
      });
      inboxRecoveryBox.hidden = recoveries.length === 0;
    }

    if (inboxDecisionBox && inboxDecisionPrompt && inboxDecisionActions) {
      inboxDecisionActions.textContent = "";
      var decisionCoveredByRecovery = Boolean(
        decision && (
          (decision.proposalId && renderedRecoveryIds[String(decision.proposalId)]) ||
          (decision.id && renderedRecoveryIds[String(decision.id)])
        )
      );
      if (decision && decision.prompt && !decisionCoveredByRecovery) {
        inboxDecisionPrompt.textContent = String(decision.prompt);
        if (decision.pcOnly === true || decision.sensitive === true) {
          var disabledPcBtn = piece("button", "", "Approve on PC only");
          disabledPcBtn.type = "button";
          disabledPcBtn.disabled = true;
          inboxDecisionActions.appendChild(disabledPcBtn);
        } else {
          var opts = Array.isArray(decision.options) && decision.options.length > 0
            ? decision.options
            : ["Approve", "Deny"];
          opts.forEach(function (opt, idx) {
            var btn = piece("button", idx === 0 ? "" : "quiet", String(opt));
            btn.type = "button";
            btn.addEventListener("click", function () {
              var isDeny = /^(deny|cancel|no|reject|stop)$/i.test(String(opt).trim());
              actMissionInbox({
                action: "decide",
                taskId: decision.taskId || (inboxState && inboxState.lastActionableTaskId) || undefined,
                decisionId: decision.id,
                allow: !isDeny,
                option: String(opt)
              });
            });
            inboxDecisionActions.appendChild(btn);
          });
        }
        inboxDecisionBox.hidden = false;
      } else {
        inboxDecisionPrompt.textContent = "";
        inboxDecisionBox.hidden = true;
      }
    }

    inboxBox.hidden = false;
  }

  function actMissionInbox(payload) {
    if (!token || !session) return;
    if (inboxNote) inboxNote.textContent = "";
    if (inboxWhere) inboxWhere.disabled = true;
    if (inboxStop) inboxStop.disabled = true;
    if (inboxUndo) inboxUndo.disabled = true;
    post("/api/mission/inbox/act", payload, true)
      .then(function (result) {
        if (refused(result.status, result.data, function () { actMissionInbox(payload); })) return;
        if (result.status === 403 && result.data && result.data.error === "pc-only-approval") {
          if (inboxNote) inboxNote.textContent = String(result.data.reason || "Approve on PC only.");
          return;
        }
        if (result.data && (result.data.inbox || result.data.snapshot)) {
          renderMissionInbox(result.data.inbox || result.data.snapshot);
        }
        var msg = (result.data && (result.data.message || result.data.error))
          || (result.status === 200 ? "Updated." : "Action failed.");
        if (inboxNote) inboxNote.textContent = String(msg);
      })
      .catch(function () {
        if (inboxNote) inboxNote.textContent = NO_ANSWER;
      })
      .then(function () {
        if (inboxWhere) inboxWhere.disabled = false;
        if (inboxStop) inboxStop.disabled = false;
        if (inboxUndo) inboxUndo.disabled = false;
      });
  }

  function renderPinned(mission) {
    if (!mission || !mission.id) {
      pinnedId = null;
      pinnedBox.hidden = true;
      pinnedTitle.textContent = "";
      pinnedMeta.textContent = "";
      pinnedGoal.hidden = true;
      pinnedWake.hidden = true;
      pinnedIssue.hidden = true;
      pinnedSteps.textContent = "";
      pinnedThread.textContent = "";
      steerForm.hidden = true;
      pinnedStop.hidden = true;
      pinnedStop.dataset.sure = "";
      pinnedStop.textContent = "Stop mission";
      pinnedNote.textContent = "";
      return;
    }
    pinnedId = String(mission.id);
    var steps = Array.isArray(mission.steps) ? mission.steps : [];
    var doneCount = 0;
    steps.forEach(function (s) { if (s.state === "done") doneCount += 1; });
    pinnedTitle.textContent = String(mission.title || "Mission");
    pinnedMeta.textContent = String(mission.state || "") + " (" + doneCount + "/" + steps.length + ")";
    if (mission.goal) { pinnedGoal.textContent = "Goal: " + String(mission.goal); pinnedGoal.hidden = false; }
    else { pinnedGoal.hidden = true; }
    if (mission.wake) { pinnedWake.textContent = "Wake: " + String(mission.wake); pinnedWake.hidden = false; }
    else { pinnedWake.hidden = true; }
    if (mission.note) { pinnedIssue.textContent = String(mission.note); pinnedIssue.hidden = false; }
    else { pinnedIssue.hidden = true; }

    pinnedSteps.textContent = "";
    steps.forEach(function (step) {
      var li = document.createElement("li");
      li.appendChild(piece("strong", "", "[" + String(step.state || "") + "] " + String(step.title || "") + " (" + String(step.where || "this PC") + ")"));
      li.appendChild(piece("pre", "pinned-cmd", String(step.command || "")));
      if (step.outputPreview) li.appendChild(piece("p", "", "Output (program text): " + String(step.outputPreview)));
      var arts = Array.isArray(step.artifacts) ? step.artifacts : [];
      if (arts.length > 0) {
        var names = arts.map(function (a) { return String(a.name || "artifact") + " (" + Number(a.bytes || 0) + " B)"; });
        li.appendChild(piece("p", "", "Artifacts: " + names.join(", ")));
      }
      pinnedSteps.appendChild(li);
    });

    pinnedThread.textContent = "";
    var threadList = Array.isArray(mission.thread) ? mission.thread : [];
    threadList.forEach(function (entry) {
      var li = document.createElement("li");
      var who = entry.by && entry.by.from === "pc" ? "PC"
        : entry.by && entry.by.from === "device" ? String(entry.by.name || "device")
        : "Mission";
      li.textContent = "[" + who + "] " + String(entry.text || "");
      pinnedThread.appendChild(li);
    });

    var open = mission.state !== "completed" && mission.state !== "cancelled";
    steerForm.hidden = !open;
    pinnedStop.hidden = !open;
    pinnedStop.dataset.sure = "";
    pinnedStop.textContent = "Stop mission";
    pinnedBox.hidden = false;
  }

  function clearTracesView() {
    traceStatus.textContent = "";
    traceList.textContent = "";
    traceDrawer.open = false;
  }

  function fmtMs(value) {
    return typeof value === "number" ? Math.round(value) + " ms" : "n/a";
  }

  function loadTraces() {
    if (!token || !session) return;
    traceStatus.textContent = "Loading…";
    ask("GET", "/traces", null, true)
      .then(function (result) {
        if (refused(result.status, result.data)) return;
        if (result.status !== 200) {
          traceStatus.textContent = result.data.error || "Could not load traces.";
          return;
        }
        var items = Array.isArray(result.data.traces) ? result.data.traces : [];
        traceList.textContent = "";
        if (items.length === 0) {
          traceStatus.textContent = "No turns from paired devices recorded yet.";
          return;
        }
        traceStatus.textContent = items.length + (items.length === 1 ? " turn" : " turns") + ", newest first.";
        items.forEach(function (trace) {
          var li = document.createElement("li");
          li.className = "trace-entry";
          li.appendChild(piece("strong", "", String(trace.said || "") + " — " + String(trace.summary || "")));
          var toks = trace.tokens || {};
          li.appendChild(piece("p", "", "Tokens: prompt " + (toks.prompt != null ? toks.prompt : "?") + ", read " + (toks.read != null ? toks.read : "?") + ", written " + (toks.written != null ? toks.written : "?") + ", held " + (toks.held != null ? toks.held : "?")));
          var tools = Array.isArray(trace.offeredTools) ? trace.offeredTools : [];
          li.appendChild(piece("p", "", "Active tools (" + tools.length + "): " + (tools.length > 0 ? tools.join(", ") : "none")));
          var ms = trace.ms || {};
          li.appendChild(piece("p", "", "Timings: total " + fmtMs(ms.whole) + ", first word " + fmtMs(ms.firstWord) + ", STT " + fmtMs(ms.stt) + ", LLM " + fmtMs(ms.llm) + ", tools " + fmtMs(ms.tools) + ", TTS " + fmtMs(ms.tts)));
          var calls = Array.isArray(trace.calls) ? trace.calls : [];
          calls.forEach(function (c) {
            var gate = c.gate ? String(c.gate) + (c.gateReason ? " (" + String(c.gateReason) + ")" : "") : (c.asked ? "asked" : "auto");
            li.appendChild(piece("p", "", "Call " + String(c.tool || "") + ": " + String(c.ended || "") + " — " + gate + ", " + fmtMs(c.ms)));
          });
          var checks = Array.isArray(trace.checks) ? trace.checks : [];
          checks.forEach(function (chk) { li.appendChild(piece("p", "", "Check: " + String(chk))); });
          traceList.appendChild(li);
        });
      })
      .catch(function () { traceStatus.textContent = NO_ANSWER; });
  }

  // How many there are is said above them: the second may be below the edge of the band.
  function countCards() {
    var many = Object.keys(cards).length;
    if (many === 0) { dropCards(); return; }
    asksHead.textContent = many === 1
      ? "Waiting for your answer"
      : many + " steps are waiting for your answer";
  }

  function removeCard(id) {
    var card = cards[id];
    if (!card) return;
    delete cards[id];
    clearTimeout(card.wake);
    asks.removeChild(card.root);
    countCards();
  }

  function showCard(given) {
    var id = String((given && given.id) || "");
    if (!/^[A-Za-z0-9_-]{16,40}$/.test(id) || cards[id]) return;
    if (Object.keys(cards).length === 0) {
      asks.textContent = "";
      asks.appendChild(asksHead);
    }
    var isPcOnly = Boolean(
      given && (given.pcOnly === true || given.sensitive === true || given.missionResume === true)
    );
    var root = document.createElement("article");
    root.className = isPcOnly ? "ask ask-pc-only" : "ask";
    root.dataset.id = id;
    if (isPcOnly) root.dataset.pcOnly = "yes";
    var step = Number(given.step) || 0, steps = Number(given.steps) || 0;
    root.appendChild(piece("p", "ask-mission",
      String(given.mission || "A mission") + (step && steps ? ", step " + step + " of " + steps : "")));
    root.appendChild(piece("h3", "ask-title", String(given.title || "A step")));
    if (isPcOnly) {
      root.appendChild(piece("p", "ask-pc-only-badge", "Approve on PC only"));
    }
    root.appendChild(piece("p", "ask-where", "Runs on " + String(given.where || "this PC") + ":"));
    root.appendChild(piece("pre", "ask-command", String(given.command || "")));
    root.appendChild(piece("p", "ask-reason", String(given.reason || "")));
    var row = document.createElement("div");
    row.className = "ask-buttons";
    var deny = piece("button", "quiet", "Do not allow");
    var allow = piece("button", "", isPcOnly ? "Approve on PC only" : "Allow this step");
    deny.type = "button";
    allow.type = "button";
    deny.disabled = true;
    allow.disabled = true;
    row.appendChild(deny);
    row.appendChild(allow);
    root.appendChild(row);
    var note = piece("p", "ask-note", isPcOnly
      ? "Approve on PC only. Sensitive, key, or mission-resume actions must be approved directly on your PC."
      : "");
    note.setAttribute("role", "status");
    root.appendChild(note);
    var card = {
      root: root,
      row: row,
      allow: allow,
      deny: deny,
      note: note,
      pcOnly: isPcOnly,
      busy: false,
      done: false,
      ready: false,
      wake: 0
    };
    cards[id] = card;
    wakeLater(id, card);
    countCards();
    allow.addEventListener("click", function () { answerCard(id, true); });
    deny.addEventListener("click", function () { answerCard(id, false); });
    asks.appendChild(root);
    asks.hidden = false;
  }

  function answerCard(id, allow) {
    var card = cards[id];
    if (!card || card.pcOnly || !card.ready || card.busy || card.done) return;
    card.busy = true;
    card.allow.disabled = true;
    card.deny.disabled = true;
    card.note.textContent = "";
    // The card may be gone, or the page signed out, by the time the answer comes back.
    function still() { return cards[id] === card; }
    function again(words) {
      card.busy = false;
      if (!card.pcOnly) {
        card.allow.disabled = false;
        card.deny.disabled = false;
      }
      card.note.textContent = words;
    }
    function settled(words) {
      card.busy = false;
      card.done = true;
      // Answered: the buttons go, and what was answered stands in their place.
      card.row.hidden = true;
      card.note.textContent = words;
      setTimeout(function () { if (still()) removeCard(id); }, 4000);
    }
    post("/approve", { id: id, allow: allow }, true)
      .then(function (result) {
        if (!still()) return;
        if (result.status === 200) {
          settled(allow ? "Allowed. She is carrying on." : "Not allowed. The mission stops at this step.");
          return;
        }
        if (result.status === 409) {
          settled(result.data.error || "That was answered somewhere else already.");
          return;
        }
        if (result.status === 403 && result.data && result.data.error === "pc-only-approval") {
          card.pcOnly = true;
          card.busy = false;
          card.allow.disabled = true;
          card.deny.disabled = true;
          card.allow.textContent = "Approve on PC only";
          card.root.dataset.pcOnly = "yes";
          card.note.textContent = String(result.data.reason || "Approve on PC only.");
          return;
        }
        if (result.status === 401 && result.data && result.data.need === "fresh-biometric") {
          card.busy = false;
          card.allow.disabled = false;
          card.deny.disabled = false;
          card.note.textContent = "Fresh biometric or sign-in verification required.";
          refused(result.status, result.data, function () { answerCard(id, allow); });
          return;
        }
        // Signed out in the meantime: the sign-in screen, and the question is asked again
        // after it. Signing in answers nothing; only a tap on a card does.
        if (refused(result.status, result.data)) return;
        again(result.data.error || "That did not work. Try again.");
      })
      .catch(function () { if (still()) again(NO_ANSWER); });
  }

  // ----- PC-lock "Continue with Astra" handoff & live mirrored thread -----
  function clearHandoffBlockedNotice() {
    if (handoffBannerBlocked) {
      handoffBannerBlocked.textContent = "";
      handoffBannerBlocked.hidden = true;
    }
    if (handoffBlockedNotice) {
      handoffBlockedNotice.textContent = "";
      handoffBlockedNotice.hidden = true;
    }
    updateHandoffLiveBadge(false);
  }

  function showHandoffBlockedNotice(message, onBannerOnly) {
    var text = String(
      message || "Blocked (local-only-or-tainted-session): desktop session contains local-only or tainted context."
    );
    updateHandoffLiveBadge(true);
    if (onBannerOnly) {
      if (handoffBannerBlocked) {
        handoffBannerBlocked.textContent = text;
        handoffBannerBlocked.hidden = false;
      }
      if (handoffBannerNote) handoffBannerNote.textContent = text;
      return;
    }
    mirroredTurns = [];
    mirroredTurnIds = {};
    renderMirroredTurnsList();
    if (handoffBlockedNotice) {
      handoffBlockedNotice.textContent = text;
      handoffBlockedNotice.hidden = false;
    }
    if (handoffNote) handoffNote.textContent = text;
  }

  function clearHandoffState() {
    pendingHandoff = null;
    mirroredTurns = [];
    mirroredTurnIds = {};
    if (handoffBanner) handoffBanner.hidden = true;
    if (handoffBannerMeta) handoffBannerMeta.textContent = "";
    if (handoffBannerNote) handoffBannerNote.textContent = "";
    if (handoffBannerBlocked) { handoffBannerBlocked.textContent = ""; handoffBannerBlocked.hidden = true; }
    if (handoffClaim) handoffClaim.disabled = false;
    if (handoffPanel) handoffPanel.hidden = true;
    if (handoffBlockedNotice) { handoffBlockedNotice.textContent = ""; handoffBlockedNotice.hidden = true; }
    if (handoffSummaryTitle) handoffSummaryTitle.textContent = "";
    if (handoffSummaryMeta) handoffSummaryMeta.textContent = "";
    if (handoffSummaryText) { handoffSummaryText.textContent = ""; handoffSummaryText.hidden = true; }
    if (handoffThread) handoffThread.textContent = "";
    if (handoffNote) handoffNote.textContent = "";
    updateHandoffLiveBadge(false);
  }

  function showHandoffBanner(ticket) {
    if (!handoffBanner || !ticket || !ticket.id) return;
    pendingHandoff = ticket;
    if (handoffBannerTitle) handoffBannerTitle.textContent = String(ticket.title || "Continue with Astra");
    if (handoffBannerMeta) {
      var parts = [];
      if (ticket.missionTitle) parts.push("Pinned mission: " + String(ticket.missionTitle));
      if (ticket.expiresAt) {
        var leftMin = Math.max(1, Math.ceil((Number(ticket.expiresAt) - Date.now()) / 60000));
        parts.push("Valid ~" + leftMin + "m");
      }
      handoffBannerMeta.textContent = parts.join(" · ") || "PC locked — tap to continue on your phone.";
    }
    if (handoffBannerBlocked) { handoffBannerBlocked.textContent = ""; handoffBannerBlocked.hidden = true; }
    if (handoffBannerNote) handoffBannerNote.textContent = "";
    if (handoffClaim) handoffClaim.disabled = false;
    handoffBanner.hidden = false;
  }

  function renderMirroredTurnsList() {
    if (!handoffThread) return;
    handoffThread.textContent = "";
    mirroredTurns.forEach(function (turn) {
      var li = document.createElement("li");
      var originLabel = turn.source === "desktop" ? "PC" : "Phone";
      var who = String(turn.from || (turn.role === "assistant" ? "Astra" : "Captain"));
      li.textContent = "[" + originLabel + " · " + who + "] " + String(turn.text || "");
      handoffThread.appendChild(li);
    });
    if (handoffSummaryMeta) {
      handoffSummaryMeta.textContent = mirroredTurns.length === 1
        ? "1 mirrored turn"
        : String(mirroredTurns.length) + " mirrored turns";
    }
  }

  function appendMirroredTurn(turn) {
    if (!turn || typeof turn !== "object" || !turn.text) return;
    clearHandoffBlockedNotice();
    var tid = String(turn.id || "");
    if (tid && mirroredTurnIds[tid]) return;
    if (tid) mirroredTurnIds[tid] = true;
    mirroredTurns.push(turn);
    while (mirroredTurns.length > 50) {
      var dropped = mirroredTurns.shift();
      if (dropped && dropped.id) delete mirroredTurnIds[String(dropped.id)];
    }
    renderMirroredTurnsList();
    if (handoffSummaryTitle && !handoffSummaryTitle.textContent) {
      handoffSummaryTitle.textContent = "Desktop ↔ Phone live thread";
    }
    if (handoffPanel) handoffPanel.hidden = false;
  }

  function claimHandoffTicket(ticketId) {
    var cleanId = String(ticketId || "").trim();
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(cleanId)) return Promise.resolve(false);
    if (!token || !session) {
      pendingHandoffHash = cleanId;
      return Promise.resolve(false);
    }
    if (handoffClaim) handoffClaim.disabled = true;
    if (handoffBannerBlocked) { handoffBannerBlocked.textContent = ""; handoffBannerBlocked.hidden = true; }
    if (handoffBannerNote) handoffBannerNote.textContent = "Continuing from your PC…";
    return post("/api/handoff", { action: "claim", ticketId: cleanId, endpoint: "mobile" }, true)
      .then(function (result) {
        if (refused(result.status, result.data, function () { claimHandoffTicket(cleanId); })) return false;
        if (result.status === 200 && result.data && result.data.ticket) {
          var t = result.data.ticket;
          pendingHandoff = null;
          clearHandoffBlockedNotice();
          if (handoffBanner) handoffBanner.hidden = true;
          if (handoffSummaryTitle) {
            handoffSummaryTitle.textContent = String(t.missionTitle || t.title || "Continued from PC");
          }
          if (handoffSummaryText) {
            var sum = String(t.summary || "");
            handoffSummaryText.textContent = sum;
            handoffSummaryText.hidden = !sum;
          }
          if (result.data.pinnedMission) renderPinned(result.data.pinnedMission);
          mirroredTurns = [];
          mirroredTurnIds = {};
          var list = Array.isArray(result.data.thread) ? result.data.thread : [];
          list.forEach(function (entry) { appendMirroredTurn(entry); });
          renderMirroredTurnsList();
          if (handoffNote) handoffNote.textContent = "Continued from your PC.";
          if (handoffPanel) handoffPanel.hidden = false;
          return true;
        }
        if (result.status === 403 && result.data && (result.data.blocked === true || result.data.reason === "local-only-or-tainted-session")) {
          showHandoffBlockedNotice(
            "Handoff blocked (local-only-or-tainted-session): desktop session contains local-only or tainted context and stays on your PC.",
            true
          );
          return false;
        }
        if (result.status === 409) {
          pendingHandoff = null;
          if (handoffBanner) handoffBanner.hidden = true;
          if (handoffNote) handoffNote.textContent = "Handoff ticket expired or was already claimed.";
          return false;
        }
        if (handoffBannerNote) {
          handoffBannerNote.textContent = (result.data && result.data.error) || "Could not claim handoff.";
        }
        return false;
      })
      .catch(function () {
        if (handoffBannerNote) handoffBannerNote.textContent = NO_ANSWER;
        return false;
      })
      .then(function (ok) {
        if (handoffClaim) handoffClaim.disabled = false;
        return ok;
      });
  }

  function refreshHandoffThread() {
    if (!token || !session) return;
    if (handoffNote) handoffNote.textContent = "Refreshing mirrored thread…";
    ask("GET", "/api/handoff/thread", null, true)
      .then(function (result) {
        if (refused(result.status, result.data)) return;
        if (result.status === 403 && result.data && (result.data.blocked === true || result.data.reason === "local-only-or-tainted-session")) {
          showHandoffBlockedNotice(
            "Mirrored thread unavailable (local-only-or-tainted-session): desktop session contains local-only or tainted context.",
            false
          );
          if (handoffPanel) handoffPanel.hidden = false;
          return;
        }
        if (result.status === 200 && result.data) {
          clearHandoffBlockedNotice();
          mirroredTurns = [];
          mirroredTurnIds = {};
          var list = Array.isArray(result.data.turns) ? result.data.turns : [];
          list.forEach(function (entry) { appendMirroredTurn(entry); });
          renderMirroredTurnsList();
          if (result.data.pinnedMission) renderPinned(result.data.pinnedMission);
          if (result.data.pendingHandoff) showHandoffBanner(result.data.pendingHandoff);
          if (handoffNote) handoffNote.textContent = "Mirrored thread updated.";
          return;
        }
        if (handoffNote) {
          handoffNote.textContent = (result.data && result.data.error) || "Could not refresh mirrored thread.";
        }
      })
      .catch(function () {
        if (handoffNote) handoffNote.textContent = NO_ANSWER;
      });
  }

  if (handoffClaim) {
    handoffClaim.addEventListener("click", function () {
      if (pendingHandoff && pendingHandoff.id) claimHandoffTicket(pendingHandoff.id);
    });
  }
  if (handoffDismiss) {
    handoffDismiss.addEventListener("click", function () {
      pendingHandoff = null;
      if (handoffBanner) handoffBanner.hidden = true;
    });
  }
  if (handoffRefresh) handoffRefresh.addEventListener("click", refreshHandoffThread);
  if (handoffClose) {
    handoffClose.addEventListener("click", function () {
      if (handoffPanel) handoffPanel.hidden = true;
    });
  }

  function handle(message) {
    switch (message.type) {
      case "hello":
        // A new stream tells again which questions are open: what was shown before
        // may have been answered elsewhere while this device was not listening.
        dropCards();
        renderPinned(null);
        renderMissionInbox(null);
        pendingHandoff = null;
        if (handoffBanner) handoffBanner.hidden = true;
        myName = String(message.device || "");
        keep(NAME_KEY, myName);
        appOnOffer = message.app === true;
        if (typeof message.vrmAvailable === "boolean") avatarState.vrmAvailable = message.vrmAvailable;
        offerApp();
        updatePocketStatusLine();
        startAvatarLoop();
        renderAvatarOnce();
        pullNativeOutbox();
        drainOutbox();
        if (pendingCameraHash) {
          pendingCameraHash = null;
          loadPendingCameraRequests();
        }
        if (pendingHandoffHash) {
          var queuedHandoff = pendingHandoffHash;
          pendingHandoffHash = null;
          claimHandoffTicket(queuedHandoff);
        }
        break;
      case "mood-snapshot":
        applyCompanionSnapshot(message);
        break;
      case "recent":
        thread.textContent = "";
        lastDay = "";
        bubble = null;
        (message.exchanges || []).forEach(function (exchange) {
          var when = exchange.at ? new Date(String(exchange.at)) : null;
          if (exchange.said) add("said", String(exchange.said), "", when);
          if (exchange.reply) add("hers", String(exchange.reply), "", when);
        });
        trim();
        toEnd();
        break;
      case "said":
        addSaid(String(message.text || ""), String(message.from || ""));
        // What was just sent from here is always shown; what another device said does
        // not pull the thread away from someone reading further up.
        if (!message.from || String(message.from) === myName) toEnd();
        break;
      case "reply-start":
        written = "";
        avatarState.speaking = true;
        updatePocketStatusLine();
        bubble = add("hers", "", "");
        break;
      case "text":
        if (!bubble) { written = ""; bubble = add("hers", "", ""); }
        written += String(message.delta || "");
        writeRich(bubble, written);
        driveVisemeFromText(message.delta);
        // Words are arriving: whatever she was doing or waiting for before them is over.
        if (activity.dataset.kind === "tool" || activity.dataset.kind === "waiting") {
          setActivity("thinking", "She is answering");
        }
        arrived();
        break;
      case "reply-end":
        avatarState.speaking = false;
        avatarState.viseme = "closed";
        avatarState.visemeUntil = 0;
        updatePocketStatusLine();
        renderAvatarOnce();
        if (bubble && !written.trim()) {
          thread.removeChild(bubble.parentNode.parentNode);
          trim();
        }
        bubble = null;
        break;
      case "status":
        setThinking(message.state === "thinking");
        break;
      case "mood":
        setMood(String(message.mood || ""), message.posture, message.postureHint);
        break;
      case "dnd":
        avatarState.dndActive = Boolean(message.active);
        avatarState.dndReasons = Array.isArray(message.reasons) ? message.reasons : [];
        avatarState.gameActive = Boolean(message.gameActive);
        avatarState.gameName = message.gameName ? String(message.gameName) : null;
        avatarState.queuedNotifications = Number(message.queuedNotifications) || 0;
        updatePocketStatusLine();
        break;
      case "presence":
        if (message.state) avatarState.presenceState = String(message.state);
        updatePocketStatusLine();
        break;
      case "phone-notification":
        avatarState.queuedNotifications = Number(message.queuedNotifications) || 0;
        avatarState.unreadNotifications = Number(message.unreadNotifications) || 0;
        if (message.preview && (message.action === "delivered" || message.action === "flushed")) {
          if (pocketBrief) {
            pocketBrief.textContent = String(message.preview);
            pocketBrief.hidden = false;
          }
        }
        updatePocketStatusLine();
        break;
      case "welcome-back":
        if (message.mood) setMood(String(message.mood), "perk");
        if (message.summary && pocketBrief) {
          pocketBrief.textContent = String(message.summary);
          pocketBrief.hidden = false;
        }
        if (message.summary) add("note", String(message.summary), "");
        updatePocketStatusLine();
        break;
      case "activity":
        if (message.label) setActivity("tool", String(message.label));
        else if (body.classList.contains("thinking")) setActivity("thinking", "She is thinking");
        break;
      case "needs-captain":
        setActivity("waiting",
          "Waiting for you at the PC: " + String(message.title || "she is asking before she acts"));
        break;
      case "caution":
        add("caution", String(message.message || ""), "");
        break;
      case "event":
        add("note", String(message.text || ""), "");
        if (navigator.vibrate) navigator.vibrate(80);
        break;
      case "alert": {
        var alertData = message.alert || {};
        var alertTitle = String(alertData.title || "Alert");
        var alertBody = String(alertData.body || "");
        add("note", alertBody ? alertTitle + ": " + alertBody : alertTitle, "");
        if (navigator.vibrate) navigator.vibrate([80, 40, 80]);
        break;
      }
      case "approval":
        showCard(message.card);
        break;
      case "approval-gone":
        removeCard(String(message.id || ""));
        break;
      case "camera-request":
        showCameraCard(message);
        break;
      case "camera-gone":
      case "camera-ready":
        removeCameraCard(String(message.requestId || ""));
        break;
      case "command-progress":
        if (commandNote && message.command) {
          commandNote.textContent = String(message.command) + ": " + String(message.status || "");
        }
        break;
      case "pinned-mission":
        renderPinned(message.mission || null);
        break;
      case "mission-inbox":
        renderMissionInbox(message.inbox || null);
        break;
      case "handoff-ready":
        showHandoffBanner(message.ticket || null);
        break;
      case "thread-mirror":
        if (message.pinnedMission) renderPinned(message.pinnedMission);
        appendMirroredTurn(message.turn || null);
        break;
      case "signed-out":
        // The session this page was opened under is over: nobody used it for half an
        // hour, half a day has passed, or the password was changed on the PC.
        signedOut("You were signed out. Sign in again.");
        break;
    }
  }

  // ----- the link to the PC (/events + /api/mood/stream + catch-up refresh) -----
  function dropMoodStream() {
    moodAttempt += 1;
    clearTimeout(moodRetryTimer);
    if (moodStreamStop) { try { moodStreamStop.abort(); } catch (e) { /* nothing left to stop */ } }
    moodStreamStop = null;
    if (moodReader) moodReader.cancel().catch(function () { /* already closed */ });
    moodReader = null;
    moodStreamState = "off";
  }

  // Ends whatever stream is open or on its way, so that there is never more than one.
  function dropStream() {
    attempt += 1;
    if (streamStop) { try { streamStop.abort(); } catch (e) { /* nothing left to stop */ } }
    streamStop = null;
    if (reader) reader.cancel().catch(function () { /* already closed */ });
    reader = null;
    dropMoodStream();
  }

  function runCatchUpRefresh(expectedAttempt) {
    if (!token || !session) return;
    var seq = ++catchUpSeq;
    var activeSession = session;
    function stillValid() {
      return Boolean(
        token &&
        session === activeSession &&
        seq === catchUpSeq &&
        (expectedAttempt == null || expectedAttempt === attempt)
      );
    }
    lastCatchUpAt = Date.now();

    ask("GET", "/api/companion/state", null, true)
      .then(function (result) {
        if (!stillValid()) return;
        if (result.status === 401 && refused(result.status, result.data)) return;
        if (result.status === 200 && result.data) {
          applyCompanionSnapshot(result.data);
          if (Array.isArray(result.data.pendingApprovals)) {
            result.data.pendingApprovals.forEach(function (cardItem) { showCard(cardItem); });
          }
        }
      })
      .catch(function () { /* non-fatal during catch-up */ });

    ask("GET", "/api/handoff/pending", null, true)
      .then(function (result) {
        if (!stillValid()) return;
        if (result.status === 401 && refused(result.status, result.data)) return;
        if (result.status === 200 && result.data) {
          if (result.data.pending) {
            showHandoffBanner(result.data.pending);
          } else {
            pendingHandoff = null;
            if (handoffBanner) handoffBanner.hidden = true;
          }
        }
      })
      .catch(function () { /* non-fatal during catch-up */ });

    ask("GET", "/api/mission/inbox", null, true)
      .then(function (result) {
        if (!stillValid()) return;
        if (result.status === 401 && refused(result.status, result.data)) return;
        if (result.status === 403) {
          renderMissionInbox(null);
          return;
        }
        if (result.status === 200 && result.data && result.data.inbox) {
          renderMissionInbox(result.data.inbox);
        }
      })
      .catch(function () { /* non-fatal during catch-up */ });

    ask("GET", "/api/handoff/thread", null, true)
      .then(function (result) {
        if (!stillValid()) return;
        if (result.status === 401 && refused(result.status, result.data)) return;
        if (result.status === 403 && result.data && (result.data.blocked === true || result.data.reason === "local-only-or-tainted-session")) {
          showHandoffBlockedNotice(
            "Mirrored thread paused (local-only-or-tainted-session): desktop session contains local-only or tainted context.",
            false
          );
          return;
        }
        if (result.status === 200 && result.data) {
          clearHandoffBlockedNotice();
          var list = Array.isArray(result.data.turns) ? result.data.turns : [];
          if (list.length > 0 || (handoffPanel && !handoffPanel.hidden)) {
            mirroredTurns = [];
            mirroredTurnIds = {};
            list.forEach(function (entry) { appendMirroredTurn(entry); });
            renderMirroredTurnsList();
          }
          if (result.data.pinnedMission) renderPinned(result.data.pinnedMission);
          if (result.data.pendingHandoff) showHandoffBanner(result.data.pendingHandoff);
        }
      })
      .catch(function () { /* non-fatal during catch-up */ });
  }

  function handleMoodStreamMessage(message) {
    if (!message || typeof message !== "object") return;
    switch (message.type) {
      case "mood-snapshot":
        applyCompanionSnapshot(message);
        break;
      case "mood":
        setMood(String(message.mood || ""), message.posture, message.postureHint);
        break;
      case "status":
        setThinking(message.state === "thinking");
        break;
      case "dnd":
      case "presence":
      case "phone-notification":
      case "approval":
      case "approval-gone":
      case "pinned-mission":
      case "mission-inbox":
      case "handoff-ready":
      case "thread-mirror":
      case "signed-out":
        handle(message);
        break;
      case "welcome-back":
        if (message.mood) setMood(String(message.mood), "perk");
        if (message.summary && pocketBrief) {
          pocketBrief.textContent = String(message.summary);
          pocketBrief.hidden = false;
        }
        updatePocketStatusLine();
        break;
    }
  }

  function laterMood() {
    if (!token || !session) return;
    moodStreamState = "lost";
    clearTimeout(moodRetryTimer);
    var delay = nextBackoffDelayMs(moodRetryMs);
    moodRetryMs = Math.min(moodRetryMs * 2, RETRY_MAX_MS);
    moodRetryTimer = setTimeout(connectMoodStream, delay);
    syncConnectionBadge();
  }

  function connectMoodStream() {
    if (!token || !session) return;
    clearTimeout(moodRetryTimer);
    dropMoodStream();
    moodStreamState = "connecting";
    var mine = moodAttempt;
    var wasLost = hadMoodLoss;
    moodStreamStop = typeof AbortController === "function" ? new AbortController() : null;
    var asked = {
      headers: { Authorization: "Bearer " + token, "X-Session": session, Accept: "text/event-stream" },
      cache: "no-store",
    };
    if (moodStreamStop) asked.signal = moodStreamStop.signal;
    fetch("/api/mood/stream", asked).then(function (response) {
      if (mine !== moodAttempt) {
        if (response.body) response.body.cancel().catch(function () {});
        return;
      }
      if (response.status === 401 || response.status === 403) {
        return response.json().catch(function () { return {}; }).then(function (data) {
          if (mine === moodAttempt && !refused(response.status, data)) {
            hadMoodLoss = true;
            laterMood();
          }
        });
      }
      if (response.status === 404 || response.status === 405) {
        moodStreamState = "off";
        syncConnectionBadge();
        return;
      }
      if (!response.ok || !response.body) { hadMoodLoss = true; laterMood(); return; }
      moodRetryMs = RETRY_BASE_MS;
      moodStreamState = "live";
      hadMoodConnect = true;
      syncConnectionBadge();
      if (wasLost) {
        hadMoodLoss = false;
        runCatchUpRefresh(attempt);
      }
      var own = response.body.getReader();
      moodReader = own;
      var decoder = new TextDecoder();
      var buffer = "";
      function pumpMood() {
        return own.read().then(function (part) {
          if (mine !== moodAttempt) return;
          if (part.done) { hadMoodLoss = true; laterMood(); return; }
          buffer += decoder.decode(part.value, { stream: true });
          var cut;
          while ((cut = buffer.indexOf("\n\n")) !== -1) {
            var block = buffer.slice(0, cut);
            buffer = buffer.slice(cut + 2);
            block.split("\n").forEach(function (line) {
              if (mine !== moodAttempt || !session) return;
              if (line.indexOf("data: ") !== 0) return;
              try { handleMoodStreamMessage(JSON.parse(line.slice(6))); } catch (e) { /* partial */ }
            });
            if (mine !== moodAttempt) return;
          }
          return pumpMood();
        });
      }
      return pumpMood();
    }).catch(function () {
      if (!token || !session || mine !== moodAttempt) return;
      if (hadMoodConnect || eventsState !== "live") {
        hadMoodLoss = true;
        laterMood();
      } else {
        moodStreamState = "off";
        syncConnectionBadge();
      }
    });
  }

  function unpaired(words) {
    token = null;
    session = null;
    lastFreshAuthAt = 0;
    eventsState = "off";
    retryFailures = 0;
    hadMoodConnect = false;
    hadMoodLoss = false;
    exitArMode();
    stopAvatarLoop();
    cancelVoiceCapture();
    dropCards();
    renderPinned(null);
    renderMissionInbox(null);
    clearHandoffState();
    clearMeshStatus();
    clearStepUpState();
    clearTracesView();
    clearCommandState();
    outboxItems = [];
    keep(OUTBOX_KEY, null);
    renderOutbox();
    try { if (app && typeof app.setAlertPolling === "function") app.setAlertPolling(false, ""); } catch (e) { /* ignore */ }
    try { if (app && typeof app.setApprovalSession === "function") app.setApprovalSession(""); } catch (e) { /* ignore */ }
    keep(TOKEN_KEY, null);
    dropStream();
    clearTimeout(retryTimer);
    clearInterval(countdown);
    offline.hidden = true;
    offlineWords.textContent = "";
    setThinking(false);
    show("pair");
    problem.textContent = words || "";
  }

  // The seconds tick by for the eye only. A screen reader is told once that she is not
  // answering, not once a second.
  function tellOffline() {
    var left = Math.max(0, Math.ceil((retryAt - Date.now()) / 1000));
    offlineCount.textContent = left > 0 ? "Trying again in " + left + " s." : "Trying again now.";
  }

  function later() {
    if (!token || !session) return;
    eventsState = "lost";
    retryFailures += 1;
    syncConnectionBadge();
    setThinking(false);
    clearTimeout(retryTimer);
    clearInterval(countdown);
    var waitMs = nextBackoffDelayMs(retryMs);
    retryAt = Date.now() + waitMs;
    retryTimer = setTimeout(connect, waitMs);
    retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
    if (offline.hidden) {
      offline.hidden = false;
      offlineWords.textContent = "She is not answering. The PC may be off or asleep.";
    }
    showOfflineShellBanner("Station PC is unreachable — offline shell active. Auto catch-up will resume once reconnected.");
    tellOffline();
    countdown = setInterval(tellOffline, 1000);
  }

  function connect() {
    if (!token || !session) return;
    clearTimeout(retryTimer);
    clearInterval(countdown);
    if (!offline.hidden) offlineCount.textContent = "Trying again now.";
    eventsState = "connecting";
    if (link.dataset.state !== "lost") {
      syncConnectionBadge();
    } else {
      link.textContent = "Reconnecting…";
      if (reconnectBtn) reconnectBtn.hidden = false;
    }
    // One stream at a time: a try still on its way, or a stream still open, is ended
    // first, and anything that comes back from it afterwards is ignored.
    dropStream();
    var mine = attempt;
    streamStop = typeof AbortController === "function" ? new AbortController() : null;
    var asked = {
      headers: { Authorization: "Bearer " + token, "X-Session": session, Accept: "text/event-stream" },
      cache: "no-store",
    };
    if (streamStop) asked.signal = streamStop.signal;
    fetch("/events", asked).then(function (response) {
      if (mine !== attempt) {
        if (response.body) response.body.cancel().catch(function () { /* already closed */ });
        return;
      }
      if (response.status === 401 || response.status === 403) {
        // Not paired any more, not signed in any more, or no name and password set:
        // the answer says which.
        return response.json().catch(function () { return {}; }).then(function (data) {
          if (mine === attempt && !refused(response.status, data)) later();
        });
      }
      if (!response.ok || !response.body) { later(); return; }
      retryMs = RETRY_BASE_MS;
      retryFailures = 0;
      eventsState = "live";
      offline.hidden = true;
      offlineWords.textContent = "";
      hideOfflineShellBanner();
      syncConnectionBadge();
      runCatchUpRefresh(mine);
      connectMoodStream();
      var own = response.body.getReader();
      reader = own;
      var decoder = new TextDecoder();
      var buffer = "";
      function pump() {
        return own.read().then(function (part) {
          if (mine !== attempt) return;
          if (part.done) { later(); return; }
          buffer += decoder.decode(part.value, { stream: true });
          var cut;
          while ((cut = buffer.indexOf("\n\n")) !== -1) {
            var block = buffer.slice(0, cut);
            buffer = buffer.slice(cut + 2);
            block.split("\n").forEach(function (line) {
              // One of the lines before may have ended it: signed out, unpaired.
              if (mine !== attempt || !session) return;
              if (line.indexOf("data: ") !== 0) return;
              try { handle(JSON.parse(line.slice(6))); } catch (e) { /* a line cut short */ }
            });
            if (mine !== attempt) return;
          }
          return pump();
        });
      }
      return pump();
    }).catch(function () { if (token && session && mine === attempt) later(); });
  }

  function manualReconnect() {
    if (token && session) {
      retryMs = RETRY_BASE_MS;
      moodRetryMs = RETRY_BASE_MS;
      retryFailures = 0;
      connect();
      return;
    }
    if (token) {
      enter("");
      return;
    }
    fetch("/manifest.webmanifest", { cache: "no-store" })
      .then(function (res) {
        if (res && res.ok) hideOfflineShellBanner();
      })
      .catch(function () {
        showOfflineShellBanner("Station PC is still unreachable — offline shell active.");
      });
  }
  byId("retry").addEventListener("click", manualReconnect);
  if (reconnectBtn) reconnectBtn.addEventListener("click", manualReconnect);
  if (offlineShellRetry) offlineShellRetry.addEventListener("click", manualReconnect);
  if (window && typeof window.addEventListener === "function") {
    window.addEventListener("offline", function () {
      showOfflineShellBanner("Offline shell active — waiting for your network or Station PC to return.");
      if (!token || !session) return;
      eventsState = "lost";
      retryFailures = Math.max(retryFailures, 2);
      syncConnectionBadge();
      if (offline.hidden) {
        offline.hidden = false;
        offlineWords.textContent = "She is not answering. The PC may be off or asleep.";
      }
    });
    window.addEventListener("online", function () {
      if (token && session) {
        if (eventsState !== "live" || (hadMoodConnect && moodStreamState !== "live")) {
          manualReconnect();
        }
      } else if (offlineShellBanner && !offlineShellBanner.hidden) {
        manualReconnect();
      }
    });
  }

  function ask(method, path, body, withToken) {
    var headers = {};
    if (method === "POST") headers["Content-Type"] = "application/json";
    if (withToken) headers.Authorization = "Bearer " + token;
    if (withToken && session) headers["X-Session"] = session;
    var asked = { method: method, headers: headers, cache: "no-store" };
    if (method === "POST") asked.body = JSON.stringify(body);
    return fetch(path, asked)
      .then(function (response) {
        return response.json().catch(function () { return {}; }).then(function (data) {
          return { status: response.status, data: data || {} };
        });
      });
  }
  function post(path, body, withToken) { return ask("POST", path, body, withToken); }

  // ----- signing in -----
  // Being paired says this device is one of Captain's. It does not say who is holding
  // it, so every opening of the page asks for the name and password set on the PC.
  var NOT_PAIRED = "This device is no longer paired. Pair it again from the PC.";
  var NO_ANSWER = "She could not be reached. Is the PC on?";

  function quiet() {
    eventsState = "off";
    retryFailures = 0;
    hadMoodConnect = false;
    hadMoodLoss = false;
    dropStream();
    clearTimeout(retryTimer);
    clearInterval(countdown);
    offline.hidden = true;
    offlineWords.textContent = "";
    setThinking(false);
  }

  function showNoAccount(words) {
    session = null;
    dropCards();
    quiet();
    show("sign");
    signBox.hidden = true;
    noAccount.hidden = false;
    accountNote.textContent = words || "";
  }

  function showSignIn(state, words) {
    show("sign");
    noAccount.hidden = true;
    signBox.hidden = false;
    signPassword.value = "";
    resetNote.textContent = "";
    var wait = Number(state && state.wait) || 0;
    signProblem.textContent = wait > 0
      ? "Too many wrong tries. Wait " + Math.ceil(wait / 60) + " minutes, or ask for a reset below and change the password on the PC."
      : (words || "");
    // The phone's own check, when this phone has been let in that way before.
    var byCheck = !!(state && state.unlock) && canUnlock() && hasKey();
    unlockBox.hidden = !byCheck;
    if (byCheck && wait === 0 && !promptedToUnlock) unlockNow();
  }

  function unlockNow() {
    promptedToUnlock = true;
    try { app.unlock(); } catch (e) { /* the form is there */ }
  }

  // Asks the PC how things stand for this device and shows the screen that fits.
  function enter(words) {
    if (!token) { show("pair"); return; }
    show("sign");
    noAccount.hidden = true;
    signBox.hidden = false;
    unlockBox.hidden = true;
    signProblem.textContent = words || "";
    ask("GET", "/account", null, true)
      .then(function (result) {
        hideOfflineShellBanner();
        // Someone signed in, or the app locked, while the answer was on its way.
        if (session || !token) return;
        if (result.status === 401) { unpaired(NOT_PAIRED); return; }
        if (result.status !== 200) { showSignIn(null, result.data.error || NO_ANSWER); return; }
        if (!result.data.set) { showNoAccount(""); return; }
        showSignIn(result.data, words);
      })
      .catch(function () {
        if (!session && token) {
          showOfflineShellBanner("Loaded from offline cache — Station PC is unreachable. Tap Reconnect once your PC is online.");
          showSignIn(null, NO_ANSWER);
        }
      });
  }

  // ----- still here -----
  // The PC ends a session nobody has used for half an hour, and an open page does not
  // count as use. Reading and scrolling do, so a touch, a key or the wheel says so, at
  // most once a minute. Nothing says it for a page that is merely lying open.
  var ACTIVE_EVERY_MS = 60000;
  var saidActiveAt = 0;
  function stillHere() {
    if (!token || !session) return;
    var now = Date.now();
    if (now - saidActiveAt < ACTIVE_EVERY_MS) return;
    saidActiveAt = now;
    var held = session;
    post("/active", {}, true)
      .then(function (result) {
        if (session === held && result.status !== 200) refused(result.status, result.data);
      })
      .catch(function () { /* the stream says so when she cannot be reached */ });
  }
  ["pointerdown", "keydown", "wheel"].forEach(function (type) {
    document.addEventListener(type, stillHere, { capture: true, passive: true });
  });

  function signedIn(given, authMeta) {
    session = String(given);
    lastFreshAuthAt = (authMeta && Number(authMeta.freshAuthAt)) || Date.now();
    freshAuthMaxAgeMs = (authMeta && Number(authMeta.freshAuthMaxAgeMs)) || 300000;
    try { if (app && typeof app.setApprovalSession === "function") app.setApprovalSession(session); } catch (e) { /* ignore */ }
    saidActiveAt = Date.now();
    signPassword.value = "";
    signProblem.textContent = "";
    waitingToUnlock = false;
    show("talk");
    retryMs = RETRY_BASE_MS;
    moodRetryMs = RETRY_BASE_MS;
    retryFailures = 0;
    connect();
  }

  // The session is over. What was being typed stays in its box for after signing in again.
  // The questions go with it: they are for whoever is signed in, and are sent again then.
  function signedOut(words) {
    session = null;
    lastFreshAuthAt = 0;
    try { if (app && typeof app.setApprovalSession === "function") app.setApprovalSession(""); } catch (e) { /* ignore */ }
    exitArMode();
    stopAvatarLoop();
    cancelVoiceCapture();
    dropCards();
    renderPinned(null);
    renderMissionInbox(null);
    clearHandoffState();
    clearMeshStatus();
    clearStepUpState();
    clearTracesView();
    clearCommandState();
    quiet();
    enter(words);
  }

  // ----- fresh biometric step-up (<= 5m) -----
  function clearStepUpState() {
    stepUpPending = false;
    stepUpRetryFn = null;
    if (stepupBanner) stepupBanner.hidden = true;
    if (stepupNote) stepupNote.textContent = "";
  }

  function hasNativeStepUpBridge() {
    try {
      return Boolean(
        (window.AstraAndroid && typeof window.AstraAndroid.requestBiometricStepUp === "function") ||
        (app && typeof app.requestBiometricStepUp === "function")
      );
    } catch (e) {
      return false;
    }
  }

  function invokeNativeBiometricStepUp() {
    try {
      if (window.AstraAndroid && typeof window.AstraAndroid.requestBiometricStepUp === "function") {
        window.AstraAndroid.requestBiometricStepUp();
        return true;
      }
      if (app && typeof app.requestBiometricStepUp === "function") {
        app.requestBiometricStepUp();
        return true;
      }
      if (canUnlock() && hasKey()) {
        app.unlock();
        return true;
      }
    } catch (e) { /* fall back to inline re-auth prompt */ }
    return false;
  }

  function triggerBiometricStepUp(retryFn, reasonText) {
    stepUpPending = true;
    lastFreshAuthAt = 0;
    stepUpRetryFn = typeof retryFn === "function" ? retryFn : null;
    if (inboxState) renderMissionInbox(inboxState);
    if (stepupText) {
      stepupText.textContent = String(
        reasonText || "Fresh verification required (<= 5m window expired). Verify to automatically retry this action."
      );
    }
    if (stepupNote) stepupNote.textContent = "";
    var canBio = hasNativeStepUpBridge() || (canUnlock() && hasKey());
    if (stepupBiometric) stepupBiometric.hidden = !canBio;
    if (stepupBanner) stepupBanner.hidden = false;
    if (canBio) {
      invokeNativeBiometricStepUp();
    }
  }

  function completeBiometricStepUp(key) {
    if (!token) return;
    if (stepupNote) stepupNote.textContent = "Verifying…";
    post("/unlock", { key: String(key) }, true)
      .then(function (result) {
        if (result.status === 200 && result.data && result.data.session) {
          session = String(result.data.session);
          lastFreshAuthAt = Number(result.data.freshAuthAt) || Date.now();
          freshAuthMaxAgeMs = Number(result.data.freshAuthMaxAgeMs) || 300000;
          try {
            if (app && typeof app.setApprovalSession === "function") app.setApprovalSession(session);
          } catch (e) { /* ignore */ }
          saidActiveAt = Date.now();
          var retry = stepUpRetryFn;
          clearStepUpState();
          if (inboxState) renderMissionInbox(inboxState);
          if (typeof retry === "function") retry();
          return;
        }
        if (result.status === 401 && (!result.data || !result.data.need)) {
          clearStepUpState();
          unpaired(NOT_PAIRED);
          return;
        }
        if (result.status === 401) {
          forgetKey();
          if (stepupBiometric) stepupBiometric.hidden = true;
        }
        stepUpPending = false;
        if (stepupNote) {
          stepupNote.textContent =
            (result.data && result.data.error) || "Biometric check was not accepted. Sign in with password.";
        }
      })
      .catch(function () {
        stepUpPending = false;
        if (stepupNote) stepupNote.textContent = NO_ANSWER;
      });
  }

  function failBiometricStepUp(reason) {
    stepUpPending = false;
    if (stepupNote) {
      stepupNote.textContent = String(
        reason || "Biometric verification was cancelled. Try again or sign in with your password."
      );
    }
  }

  if (stepupBiometric) {
    stepupBiometric.addEventListener("click", function () {
      stepUpPending = true;
      if (stepupNote) stepupNote.textContent = "";
      if (!invokeNativeBiometricStepUp()) {
        failBiometricStepUp("Biometric unlock is not available on this device.");
      }
    });
  }
  if (stepupSignIn) {
    stepupSignIn.addEventListener("click", function () {
      clearStepUpState();
      signedOut("Sign in again to refresh verification.");
    });
  }
  if (stepupDismiss) {
    stepupDismiss.addEventListener("click", function () {
      clearStepUpState();
    });
  }

  // What to do about an answer that refuses. True when it was one of the refusals that
  // change the screen or trigger biometric step-up: not paired, not signed in, fresh-biometric, or no account.
  function refused(status, data, retryFn) {
    if (status === 403 && data && data.need === "account") { showNoAccount(""); return true; }
    if (status === 401 && data && data.need === "fresh-biometric") {
      triggerBiometricStepUp(retryFn, data.error);
      return true;
    }
    if (status === 401 && data && data.need === "sign-in") { signedOut("Sign in again to carry on."); return true; }
    if (status === 401) { unpaired(NOT_PAIRED); return true; }
    return false;
  }

  byId("sign-form").addEventListener("submit", function (event) {
    event.preventDefault();
    if (signButton.disabled) return;
    var typed = { username: signName.value, password: signPassword.value };
    // Whatever comes of it, the password does not stay in its box.
    signPassword.value = "";
    signProblem.textContent = "";
    resetNote.textContent = "";
    signButton.disabled = true;
    post("/sign-in", typed, true)
      .then(function (result) {
        if (result.status === 200 && result.data.session) { signedIn(result.data.session, result.data); return; }
        if (result.status === 403 && result.data.need === "account") { showNoAccount(""); return; }
        if (result.status === 401 && !result.data.need) { unpaired(NOT_PAIRED); return; }
        signProblem.textContent = result.data.error || "That did not work. Try again.";
      })
      .catch(function () { signProblem.textContent = NO_ANSWER; })
      .then(function () { signButton.disabled = false; });
  });

  // Asking changes nothing by itself: the person at the PC is told, and the password is
  // changed there.
  byId("reset").addEventListener("click", function () {
    resetNote.textContent = "";
    post("/reset", {}, true)
      .then(function (result) {
        if (result.status === 401 && !result.data.need) { unpaired(NOT_PAIRED); return; }
        resetNote.textContent = result.status === 202
          ? "Asked. The PC now shows that a reset was asked for from this device. Change the password there, in her Settings under Devices, then sign in here with the new one."
          : (result.data.error || "That did not work. Try again.");
      })
      .catch(function () { resetNote.textContent = NO_ANSWER; });
  });

  byId("account-check").addEventListener("click", function () {
    accountNote.textContent = "";
    ask("GET", "/account", null, true)
      .then(function (result) {
        if (result.status === 401) { unpaired(NOT_PAIRED); return; }
        if (result.status === 200 && result.data.set) { showSignIn(result.data, ""); return; }
        accountNote.textContent = result.status === 200
          ? "Not yet. Set them on the PC, then check again."
          : (result.data.error || NO_ANSWER);
      })
      .catch(function () { accountNote.textContent = NO_ANSWER; });
  });

  byId("sign-out").addEventListener("click", function () {
    // Sent while the session is still held, so the PC ends it too.
    post("/sign-out", {}, true).catch(function () { /* it ends here all the same */ });
    promptedToUnlock = true; // signing out by hand is not answered with the phone's check
    sheet.close();
    signedOut("");
  });

  // ----- the phone's own check, in the app -----
  byId("unlock").addEventListener("click", function () { signProblem.textContent = ""; unlockNow(); });

  // The app calls these. The key is only ever passed on to the PC, never kept by the page.
  window.astraNaviUnlocked = window.aiChanUnlocked = function (key) {
    if (!token) return;
    if (session) {
      if (stepUpPending) completeBiometricStepUp(key);
      return;
    }
    post("/unlock", { key: String(key) }, true)
      .then(function (result) {
        if (result.status === 200 && result.data.session) { signedIn(result.data.session, result.data); return; }
        if (result.status === 401 && !result.data.need) { unpaired(NOT_PAIRED); return; }
        if (result.status === 401) {
          // The PC no longer takes this key (the password was changed, or it was
          // switched off): the phone forgets it, and the password is asked for.
          forgetKey();
          unlockBox.hidden = true;
        }
        signProblem.textContent = result.data.error || "That did not work. Sign in with the password.";
      })
      .catch(function () { signProblem.textContent = NO_ANSWER; });
  };
  window.astraNaviUnlockFailed = window.aiChanUnlockFailed = function () {
    // Cancelled, or not recognised: handle active step-up or leave password form ready.
    if (stepUpPending) {
      failBiometricStepUp();
      return;
    }
    if (!hasKey()) unlockBox.hidden = true;
  };
  window.AstraStationBridge = {
    claimHandoff: function (ticketId) { return claimHandoffTicket(ticketId); },
    onBiometricStepUpKey: function (key) { completeBiometricStepUp(key); },
    onBiometricStepUpFailed: function (reason) { failBiometricStepUp(reason); },
    reconnect: function () { manualReconnect(); },
    getSessionState: function () {
      return {
        signedIn: Boolean(token && session),
        hasPendingHandoff: Boolean(pendingHandoff),
        freshAuthActive: isFreshAuthActive(),
        meshTransport: currentMeshStatus ? currentMeshStatus.transport : null
      };
    },
    getConnectionState: function () {
      return {
        state: link.dataset.state || "off",
        label: link.textContent || "",
        eventsState: eventsState,
        moodStreamState: moodStreamState,
        retryMs: retryMs,
        retryFailures: retryFailures,
        lastCatchUpAt: lastCatchUpAt
      };
    }
  };
  // The app has left the foreground: whoever opens it next is asked again.
  window.astraNaviLock = window.aiChanLock = function () {
    if (!token) return;
    exitArMode();
    stopAvatarLoop();
    cancelVoiceCapture();
    if (session) post("/sign-out", {}, true).catch(function () { /* it ends here all the same */ });
    session = null;
    lastFreshAuthAt = 0;
    dropCards();
    renderPinned(null);
    renderMissionInbox(null);
    clearHandoffState();
    clearMeshStatus();
    clearStepUpState();
    clearTracesView();
    clearCommandState();
    quiet();
    promptedToUnlock = false;
    waitingToUnlock = true;
    show("sign");
    noAccount.hidden = true;
    signBox.hidden = false;
    unlockBox.hidden = true;
    signPassword.value = "";
    signProblem.textContent = "";
  };
  // The app is in front again: find out how things stand, and put up the phone's check.
  window.astraNaviShown = window.aiChanShown = function () {
    if (!waitingToUnlock || session) return;
    waitingToUnlock = false;
    enter("");
  };

  var keyOnItsWay = false;
  window.astraNaviKeyKept = window.aiChanKeyKept = function (kept) {
    if (!keyOnItsWay) return;
    keyOnItsWay = false;
    unlockSwitch.disabled = false;
    if (kept === true) {
      unlockSwitch.checked = true;
      unlockNote.textContent = "On. Next time, your fingerprint or face opens her on this phone.";
      return;
    }
    // The phone could not keep it: the PC throws its half away too.
    post("/unlock-key/forget", {}, true).catch(function () { /* the key is no use without the phone's half */ });
    unlockSwitch.checked = false;
    unlockNote.textContent = "It could not be switched on. This phone goes on asking for the name and password.";
  };

  unlockSwitch.addEventListener("change", function () {
    unlockNote.textContent = "";
    if (!unlockSwitch.checked) {
      post("/unlock-key/forget", {}, true)
        .then(function (result) { if (result.status !== 200) refused(result.status, result.data); })
        .catch(function () { /* the phone's half is thrown away below, which is enough */ });
      forgetKey();
      unlockNote.textContent = "Off. This phone asks for the name and password.";
      return;
    }
    unlockSwitch.disabled = true;
    post("/unlock-key", {}, true)
      .then(function (result) {
        if (result.status === 200 && result.data.key) {
          keyOnItsWay = true;
          try { app.keepKey(String(result.data.key)); }
          catch (e) { window.aiChanKeyKept(false); }
          return;
        }
        unlockSwitch.disabled = false;
        unlockSwitch.checked = false;
        if (result.status === 403 && result.data.need === "password") {
          // Only just after the password was typed can this be switched on: a session
          // opened by the phone's check, or a while ago, cannot make a key. Still signed in.
          unlockNote.textContent = result.data.error
            || "Sign out, sign in with the password, then switch this on straight away.";
          return;
        }
        if (refused(result.status, result.data)) return;
        unlockNote.textContent = result.data.error || "That did not work. Try again.";
      })
      .catch(function () {
        unlockSwitch.disabled = false;
        unlockSwitch.checked = false;
        unlockNote.textContent = NO_ANSWER;
      });
  });

  // ----- pairing -----
  // The six digits are shown in two groups of three, the way the PC shows them.
  codeBox.addEventListener("input", function () {
    var digits = codeBox.value.replace(/\D/g, "").slice(0, 6);
    codeBox.value = digits.length > 3 ? digits.slice(0, 3) + " " + digits.slice(3) : digits;
  });

  byId("pair-form").addEventListener("submit", function (event) {
    event.preventDefault();
    problem.textContent = "";
    pairButton.disabled = true;
    post("/pair", { code: codeBox.value, name: byId("name").value }, false)
      .then(function (result) {
        if (result.status !== 200 || !result.data.token) {
          problem.textContent = result.data.error || "That did not work. Try again.";
          return;
        }
        token = String(result.data.token);
        keep(TOKEN_KEY, token);
        myName = String((result.data.device && result.data.device.name) || "");
        keep(NAME_KEY, myName);
        codeBox.value = "";
        enter("");
      })
      .catch(function () { problem.textContent = "She could not be reached. Is the PC on?"; })
      .then(function () { pairButton.disabled = false; });
  });

  // ----- offline queue & voice notes -----
  function loadOutbox() {
    try {
      var raw = stored(OUTBOX_KEY);
      var parsed = raw ? JSON.parse(raw) : [];
      if (Array.isArray(parsed)) {
        outboxItems = parsed.filter(function (entry) {
          return entry && typeof entry.text === "string" && entry.text.trim().length > 0;
        }).slice(0, MAX_OUTBOX);
      } else {
        outboxItems = [];
      }
    } catch (e) {
      outboxItems = [];
    }
  }
  function saveOutbox() {
    keep(OUTBOX_KEY, outboxItems.length ? JSON.stringify(outboxItems) : null);
  }
  function renderOutbox() {
    outbox.hidden = outboxItems.length === 0;
    outboxCount.textContent = outboxItems.length === 1
      ? "1 queued message"
      : String(outboxItems.length) + " queued messages";
    outboxList.textContent = "";
    outboxItems.forEach(function (item, idx) {
      var li = document.createElement("li");
      li.className = "outbox-item";
      var label = document.createElement("span");
      label.textContent = item.text;
      var dropBtn = document.createElement("button");
      dropBtn.type = "button";
      dropBtn.className = "quiet";
      dropBtn.textContent = "Remove";
      dropBtn.addEventListener("click", function () {
        outboxItems.splice(idx, 1);
        saveOutbox();
        renderOutbox();
      });
      li.appendChild(label);
      li.appendChild(dropBtn);
      outboxList.appendChild(li);
    });
  }
  function enqueueOutbox(text) {
    var clean = String(text || "").trim();
    if (!clean) return;
    while (outboxItems.length >= MAX_OUTBOX) outboxItems.shift();
    outboxItems.push({ id: String(Date.now()) + "-" + String(outboxItems.length), text: clean });
    saveOutbox();
    renderOutbox();
  }
  function pullNativeOutbox() {
    if (!app || typeof app.takeNativeOutbox !== "function") return;
    try {
      var raw = app.takeNativeOutbox();
      if (!raw) return;
      var parsed = JSON.parse(String(raw));
      if (Array.isArray(parsed)) {
        parsed.forEach(function (entry) {
          if (typeof entry === "string" && entry.trim()) enqueueOutbox(entry);
        });
      }
    } catch (e) { /* ignore malformed native queue */ }
  }
  // What the PC's answer means for one queued message: "sent"; "later" (busy, timed out, or a
  // fault that may pass), so it waits for the next try; or "refused" for good.
  function outboxAnswer(status) {
    if (status >= 200 && status < 300) return "sent";
    if (status === 408 || status === 429 || (status >= 500 && status !== 501)) return "later";
    return "refused";
  }
  function drainOutbox() {
    if (drainingOutbox || !token || !session || outboxItems.length === 0) return;
    drainingOutbox = true;
    function sendNext() {
      if (!token || !session || outboxItems.length === 0) {
        drainingOutbox = false;
        return;
      }
      var item = outboxItems[0];
      post("/say", { text: item.text }, true)
        .then(function (result) {
          // Signed out, no longer paired, or no account: about this device, not the message,
          // which waits until it is signed in again.
          if (refused(result.status, result.data)) {
            drainingOutbox = false;
            return;
          }
          var answer = outboxAnswer(result.status);
          if (answer === "later") {
            drainingOutbox = false;
            return;
          }
          var at = outboxItems.indexOf(item);
          if (at >= 0) outboxItems.splice(at, 1);
          saveOutbox();
          renderOutbox();
          if (answer === "refused") {
            // Sending it again would be refused again, and hold up everything behind it.
            var shown = item.text.length > 80 ? item.text.slice(0, 80) + "…" : item.text;
            var why = (result.data && result.data.error) || "She refused it (" + result.status + ").";
            add("caution", "Not sent: “" + shown + "”. " + why, "");
          }
          sendNext();
        })
        .catch(function () {
          drainingOutbox = false;
        });
    }
    sendNext();
  }
  outboxClear.addEventListener("click", function () {
    outboxItems = [];
    saveOutbox();
    renderOutbox();
  });
  loadOutbox();
  renderOutbox();

  function encodePcm16Int16Wav(int16Chunks, sampleRate) {
    var totalSamples = 0;
    for (var i = 0; i < int16Chunks.length; i += 1) totalSamples += int16Chunks[i].length;
    var rate = sampleRate || 16000;
    var buf = new ArrayBuffer(44 + totalSamples * 2);
    var view = new DataView(buf);
    function writeStr(pos, s) {
      for (var k = 0; k < s.length; k += 1) view.setUint8(pos + k, s.charCodeAt(k));
    }
    writeStr(0, "RIFF");
    view.setUint32(4, 36 + totalSamples * 2, true);
    writeStr(8, "WAVE");
    writeStr(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, rate, true);
    view.setUint32(28, rate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, "data");
    view.setUint32(40, totalSamples * 2, true);
    var offset = 44;
    for (var j = 0; j < int16Chunks.length; j += 1) {
      var chunk = int16Chunks[j];
      for (var n = 0; n < chunk.length; n += 1) {
        view.setInt16(offset, chunk[n], true);
        offset += 2;
      }
    }
    return new Uint8Array(buf);
  }
  function packVoiceStreamFrame(codecId, seq, payloadBytes) {
    var out = new Uint8Array(2 + payloadBytes.byteLength);
    out[0] = codecId & 0xff;
    out[1] = seq & 0xff;
    out.set(payloadBytes, 2);
    return out;
  }
  function setVoiceSpeaking(speaking) {
    voiceSpeaking = Boolean(speaking);
    if (voiceInterrupt) voiceInterrupt.hidden = !voiceSpeaking;
  }
  function stopVoicePlayback() {
    for (var i = 0; i < voicePlaybackSources.length; i += 1) {
      try { voicePlaybackSources[i].stop(); } catch (e) { /* ignore */ }
      try { voicePlaybackSources[i].disconnect(); } catch (e) { /* ignore */ }
    }
    voicePlaybackSources = [];
    voicePlaybackNextAt = 0;
    setVoiceSpeaking(false);
  }
  function playVoiceReplyChunk(arrayBuffer) {
    if (!arrayBuffer || arrayBuffer.byteLength <= 2) return;
    setVoiceSpeaking(true);
    var AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    try {
      if (!voicePlaybackCtx) voicePlaybackCtx = new AudioCtx();
      var bytes = new Uint8Array(arrayBuffer);
      var codecId = bytes[0];
      // PCM16 framed chunks (codecId === 0x02) play directly with zero decoder latency.
      if (codecId === 0x02 && bytes.byteLength > 2) {
        var pcmView = new DataView(bytes.buffer, bytes.byteOffset + 2, bytes.byteLength - 2);
        var sampleCount = Math.floor(pcmView.byteLength / 2);
        if (sampleCount <= 0) return;
        var audioBuf = voicePlaybackCtx.createBuffer(1, sampleCount, 16000);
        var ch = audioBuf.getChannelData(0);
        for (var i = 0; i < sampleCount; i += 1) {
          ch[i] = pcmView.getInt16(i * 2, true) / 32768;
        }
        var bufferSource = voicePlaybackCtx.createBufferSource();
        bufferSource.buffer = audioBuf;
        bufferSource.connect(voicePlaybackCtx.destination);
        var startAt = Math.max(voicePlaybackCtx.currentTime, voicePlaybackNextAt);
        voicePlaybackNextAt = startAt + audioBuf.duration;
        voicePlaybackSources.push(bufferSource);
        bufferSource.onended = function () {
          var idx = voicePlaybackSources.indexOf(bufferSource);
          if (idx >= 0) voicePlaybackSources.splice(idx, 1);
          if (voicePlaybackSources.length === 0) setVoiceSpeaking(false);
        };
        bufferSource.start(startAt);
      }
    } catch (e) { /* ignore headless playback errors */ }
  }
  function closeVoiceWs() {
    var sock = voiceWs;
    voiceWs = null;
    voiceWsConnecting = false;
    voiceWsReady = false;
    voiceWsQueue = [];
    if (sock) {
      try { sock.close(1000, "client-close"); } catch (e) { /* ignore */ }
    }
  }
  function sendVoiceWsPayload(payload) {
    if (voiceWs && voiceWsReady && voiceWs.readyState === 1) {
      try { voiceWs.send(payload); return true; } catch (e) { return false; }
    }
    if ((voiceWs || voiceWsConnecting) && voiceWsQueue.length < 256) {
      voiceWsQueue.push(payload);
      return true;
    }
    return false;
  }
  function flushVoiceWsQueue() {
    if (!voiceWs || !voiceWsReady || voiceWs.readyState !== 1) return;
    while (voiceWsQueue.length > 0) {
      var item = voiceWsQueue.shift();
      try { voiceWs.send(item); } catch (e) { break; }
    }
  }
  function interruptVoiceReply() {
    stopVoicePlayback();
    setActivity("", "");
    if (voiceWs && voiceWs.readyState === 1) {
      try {
        voiceWs.send(JSON.stringify({
          type: "interrupt",
          turnId: activeVoiceTurnId || "",
          reason: "user-barge-in"
        }));
      } catch (e) { /* ignore */ }
    }
  }
  if (voiceInterrupt) {
    voiceInterrupt.addEventListener("click", function () {
      interruptVoiceReply();
    });
  }
  function openVoiceStreamSocket(turnId, sampleRate, onFallback) {
    var WsCtor = window.WebSocket;
    if (typeof WsCtor !== "function" || !token || !session) {
      if (onFallback) onFallback();
      return;
    }
    if (voiceWs && voiceWsReady && voiceWs.readyState === 1) {
      sendVoiceWsPayload(JSON.stringify({
        type: "start",
        turnId: turnId,
        codec: "pcm16",
        sampleRate: sampleRate,
        frameMs: 20
      }));
      return;
    }
    closeVoiceWs();
    voiceWsConnecting = true;
    post("/api/voice/ticket", {}, true)
      .then(function (result) {
        if (!voiceRecording && activeVoiceTurnId !== turnId) {
          voiceWsConnecting = false;
          voiceWsQueue = [];
          return;
        }
        if (refused(result.status, result.data)) {
          voiceWsConnecting = false;
          cancelVoiceCapture();
          return;
        }
        if (result.status !== 200 || !result.data || !result.data.ticket) {
          voiceWsConnecting = false;
          voiceWsQueue = [];
          if (onFallback) onFallback();
          return;
        }
        var scheme = location.protocol === "http:" ? "ws:" : "wss:";
        var wsUrl = scheme + "//" + location.host + "/api/voice/stream";
        var sock;
        try {
          sock = new WsCtor(wsUrl, ["astra-voice-v1", "astra-ticket." + String(result.data.ticket)]);
          sock.binaryType = "arraybuffer";
        } catch (e) {
          voiceWsConnecting = false;
          voiceWsQueue = [];
          if (onFallback) onFallback();
          return;
        }
        voiceWs = sock;
        voiceWsReady = false;
        sock.addEventListener("open", function () {
          if (voiceWs !== sock) return;
          voiceWsConnecting = false;
          voiceWsReady = true;
          try {
            sock.send(JSON.stringify({
              type: "start",
              turnId: turnId,
              codec: "pcm16",
              sampleRate: sampleRate,
              frameMs: 20
            }));
          } catch (e) { /* ignore */ }
          flushVoiceWsQueue();
        });
        sock.addEventListener("message", function (ev) {
          if (voiceWs !== sock) return;
          var data = ev && ev.data;
          if (typeof data === "string") {
            var msg = null;
            try { msg = JSON.parse(data); } catch (e) { return; }
            if (!msg || typeof msg !== "object") return;
            if (msg.type === "lane" && msg.lane === "cpu_fast") {
              setActivity("thinking", "Voice (0-VRAM Game Mode)");
            } else if (msg.type === "interrupted") {
              stopVoicePlayback();
              setActivity("", "");
            } else if (msg.type === "reply-end") {
              setActivity("", "");
              if (voicePlaybackSources.length === 0) setVoiceSpeaking(false);
            } else if (msg.type === "error") {
              setActivity("", "");
              setVoiceSpeaking(false);
              add("caution", String(msg.error || "Voice stream error."), "");
            }
            return;
          }
          if (data instanceof ArrayBuffer) {
            playVoiceReplyChunk(data);
          } else if (data && typeof data.arrayBuffer === "function") {
            data.arrayBuffer().then(playVoiceReplyChunk).catch(function () {});
          }
        });
        sock.addEventListener("error", function () {
          if (voiceWs !== sock) return;
          var hadReady = voiceWsReady;
          closeVoiceWs();
          if (!hadReady && onFallback) onFallback();
        });
        sock.addEventListener("close", function () {
          if (voiceWs !== sock) return;
          var hadReady = voiceWsReady;
          voiceWs = null;
          voiceWsConnecting = false;
          voiceWsReady = false;
          voiceWsQueue = [];
          setVoiceSpeaking(false);
          if (!hadReady && onFallback) onFallback();
        });
      })
      .catch(function () {
        voiceWsConnecting = false;
        voiceWsQueue = [];
        if (onFallback) onFallback();
      });
  }
  function sendVoiceBytes(bytes, contentType) {
    if (!token || !session || !bytes || !bytes.length) return;
    setActivity("thinking", "Transcribing voice note");
    fetch("/voice", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "X-Session": session,
        "Content-Type": contentType || "audio/wav"
      },
      cache: "no-store",
      body: bytes
    })
      .then(function (response) {
        return response.json().catch(function () { return {}; }).then(function (data) {
          return { status: response.status, data: data || {} };
        });
      })
      .then(function (result) {
        setActivity("", "");
        if (refused(result.status, result.data)) return;
        if (result.status === 202) {
          toEnd();
        } else {
          add("caution", (result.data && result.data.error) || "Voice note could not be sent.", "");
        }
      })
      .catch(function () {
        setActivity("", "");
        add("caution", "Could not send voice note. Check the connection.", "");
      });
  }
  function resetVoiceButton() {
    voiceRecording = false;
    voiceHold.dataset.recording = "";
    voiceHold.textContent = "Hold";
  }
  function stopWebVoice(shouldSend) {
    var active = webAudio;
    webAudio = null;
    if (!active) return;
    if (active.mode === "recorder") {
      try {
        active.shouldSend = Boolean(shouldSend);
        if (active.recorder && active.recorder.state !== "inactive") {
          active.recorder.stop();
        }
      } catch (e) { /* ignore */ }
      try { active.stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) { /* ignore */ }
      return;
    }
    try {
      if (active.node && active.node.port && typeof active.node.port.postMessage === "function") {
        active.node.port.postMessage({ type: "stop" });
      }
    } catch (e) { /* ignore */ }
    try { if (active.node) active.node.disconnect(); } catch (e) { /* ignore */ }
    try { if (active.source) active.source.disconnect(); } catch (e) { /* ignore */ }
    try { active.stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) { /* ignore */ }
    try { if (active.ctx && active.ctx.close) active.ctx.close(); } catch (e) { /* ignore */ }
    if (!shouldSend) {
      if (active.useWs && voiceWs && voiceWs.readyState === 1) {
        sendVoiceWsPayload(JSON.stringify({ type: "interrupt", turnId: active.turnId, reason: "cancelled" }));
      }
      return;
    }
    if (active.useWs && (voiceWs || voiceWsConnecting)) {
      active.endedOnWs = true;
      setActivity("thinking", "Listening…");
      sendVoiceWsPayload(JSON.stringify({ type: "end", turnId: active.turnId }));
      return;
    }
    if (active.int16Chunks && active.int16Chunks.length > 0 && !active.fallbackSent) {
      active.fallbackSent = true;
      sendVoiceBytes(encodePcm16Int16Wav(active.int16Chunks, active.sampleRate), "audio/wav");
    }
  }
  function cancelVoiceCapture() {
    stopVoicePlayback();
    closeVoiceWs();
    if (!voiceRecording && !webAudio) return;
    resetVoiceButton();
    if (webAudio) stopWebVoice(false);
    try { if (app && typeof app.cancelVoice === "function") app.cancelVoice(); } catch (e) { /* ignore */ }
  }
  window.astraNaviVoiceReady = window.aiChanVoiceReady = function (base64Wav) {
    resetVoiceButton();
    if (!base64Wav) return;
    try {
      var bin = atob(String(base64Wav));
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      sendVoiceBytes(bytes, "audio/wav");
    } catch (e) {
      add("caution", "Voice note could not be decoded.", "");
    }
  };
  window.astraNaviVoiceError = window.aiChanVoiceError = function (msg) {
    resetVoiceButton();
    add("caution", String(msg || "Voice recording failed."), "");
  };
  function preventHoldDefault(event) {
    if (event && event.preventDefault) event.preventDefault();
  }
  voiceHold.addEventListener("contextmenu", preventHoldDefault);
  voiceHold.addEventListener("selectstart", preventHoldDefault);
  voiceHold.addEventListener("touchstart", preventHoldDefault, { passive: false });
  voiceHold.addEventListener("pointerdown", function (event) {
    if (event && event.preventDefault) event.preventDefault();
    if (event && event.pointerId != null && typeof voiceHold.setPointerCapture === "function") {
      try { voiceHold.setPointerCapture(event.pointerId); } catch (e) { /* ignore */ }
    }
    if (voiceRecording || !token || !session) return;
    if (voiceSpeaking) interruptVoiceReply();
    voiceRecording = true;
    voiceHold.dataset.recording = "yes";
    voiceHold.textContent = "Release";
    if (canNativeVoice()) {
      try { app.startVoice(); } catch (e) { window.aiChanVoiceError("Could not start voice recording."); }
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      window.aiChanVoiceError("Voice recording is not available on this browser.");
      return;
    }
    navigator.mediaDevices.getUserMedia({ audio: true })
      .then(function (stream) {
        if (!voiceRecording) {
          stream.getTracks().forEach(function (t) { t.stop(); });
          return;
        }
        var AudioCtx = window.AudioContext || window.webkitAudioContext;
        var WorkletNodeCtor = window.AudioWorkletNode;
        var ctx = AudioCtx ? new AudioCtx() : null;
        if (ctx && ctx.audioWorklet && typeof ctx.audioWorklet.addModule === "function" && typeof WorkletNodeCtor === "function") {
          voiceTurnSeq += 1;
          var turnId = "pwa-" + String(Date.now()) + "-" + String(voiceTurnSeq);
          activeVoiceTurnId = turnId;
          var targetRate = 16000;
          var canStreamWs = typeof window.WebSocket === "function";
          var state = {
            mode: "worklet",
            ctx: ctx,
            stream: stream,
            source: null,
            node: null,
            turnId: turnId,
            sampleRate: targetRate,
            useWs: canStreamWs,
            endedOnWs: false,
            fallbackSent: false,
            int16Chunks: []
          };
          webAudio = state;
          if (canStreamWs) {
            openVoiceStreamSocket(turnId, targetRate, function () {
              state.useWs = false;
              if (state.endedOnWs && !state.fallbackSent && state.int16Chunks.length > 0) {
                state.fallbackSent = true;
                sendVoiceBytes(encodePcm16Int16Wav(state.int16Chunks, state.sampleRate), "audio/wav");
              }
            });
          }
          ctx.audioWorklet.addModule("/audio-worklet.js")
            .then(function () {
              if (webAudio !== state || !voiceRecording) {
                try { stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) { /* ignore */ }
                try { if (ctx.close) ctx.close(); } catch (e) { /* ignore */ }
                return;
              }
              var source = ctx.createMediaStreamSource(stream);
              var node = new WorkletNodeCtor(ctx, "astra-pcm16-processor", {
                processorOptions: { targetSampleRate: targetRate, frameMs: 20 }
              });
              state.source = source;
              state.node = node;
              node.port.onmessage = function (ev) {
                var data = ev && ev.data;
                if (!data || data.type !== "pcm16-frame" || !data.buffer) return;
                var pcmBytes = new Uint8Array(data.buffer);
                var int16 = new Int16Array(data.buffer);
                if (state.int16Chunks.length < 3000) state.int16Chunks.push(int16);
                if (state.useWs && (voiceWs || voiceWsConnecting)) {
                  var framed = packVoiceStreamFrame(0x02, Number(data.seq || 0), pcmBytes);
                  sendVoiceWsPayload(framed.buffer);
                }
              };
              source.connect(node);
              node.connect(ctx.destination);
            })
            .catch(function () {
              try { if (ctx.close) ctx.close(); } catch (e) { /* ignore */ }
              if (webAudio === state) {
                webAudio = null;
                startMediaRecorderFallback(stream);
              }
            });
          return;
        }
        if (ctx && ctx.close) {
          try { ctx.close(); } catch (e) { /* ignore */ }
        }
        startMediaRecorderFallback(stream);
      })
      .catch(function () {
        window.aiChanVoiceError("Microphone access was not allowed.");
      });
  });
  function startMediaRecorderFallback(stream) {
    var RecorderCtor = window.MediaRecorder;
    if (typeof RecorderCtor !== "function") {
      try { stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) { /* ignore */ }
      window.aiChanVoiceError("Voice recording is not available on this browser.");
      return;
    }
    try {
      var recorder = new RecorderCtor(stream);
      var chunks = [];
      var state = { mode: "recorder", stream: stream, recorder: recorder, chunks: chunks, shouldSend: false };
      webAudio = state;
      recorder.ondataavailable = function (ev) {
        if (ev && ev.data && ev.data.size > 0) chunks.push(ev.data);
      };
      recorder.onstop = function () {
        if (!state.shouldSend || chunks.length === 0) return;
        var mimeType = (chunks[0] && chunks[0].type) || recorder.mimeType || "audio/webm";
        var blob = new Blob(chunks, { type: mimeType });
        if (typeof blob.arrayBuffer === "function") {
          blob.arrayBuffer().then(function (buf) {
            sendVoiceBytes(new Uint8Array(buf), mimeType);
          }).catch(function () {
            add("caution", "Voice note could not be read.", "");
          });
        }
      };
      recorder.start();
    } catch (e) {
      try { stream.getTracks().forEach(function (t) { t.stop(); }); } catch (err) { /* ignore */ }
      window.aiChanVoiceError("Voice recording is not available on this browser.");
    }
  }
  voiceHold.addEventListener("pointerup", function () {
    if (!voiceRecording) return;
    resetVoiceButton();
    if (canNativeVoice()) {
      try { app.stopVoice(); } catch (e) { window.aiChanVoiceError("Could not stop voice recording."); }
      return;
    }
    stopWebVoice(true);
  });
  voiceHold.addEventListener("pointercancel", cancelVoiceCapture);

  // ----- saying something -----
  function grow() {
    say.style.height = "auto";
    var nextHeight = say.scrollHeight + 5;
    say.style.height = Math.min(nextHeight, 160) + "px";
    say.style.overflowY = nextHeight > 160 ? "auto" : "hidden";
  }
  say.addEventListener("input", grow);
  say.addEventListener("keydown", function (event) {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      byId("say-form").requestSubmit();
    }
  });

  byId("say-form").addEventListener("submit", function (event) {
    event.preventDefault();
    var text = say.value.trim();
    if (!text || send.disabled) return;
    if (!offline.hidden) {
      enqueueOutbox(text);
      say.value = "";
      grow();
      add("note", "Saved to outbox. Will send automatically when back in range.", "");
      return;
    }
    send.disabled = true;
    post("/say", { text: text }, true)
      .then(function (result) {
        if (refused(result.status, result.data)) {
          // Signed out, unpaired, or nothing set yet: what was typed stays in its box.
        } else if (result.status === 202) {
          say.value = "";
          grow();
          toEnd();
        } else if (result.status >= 500) {
          enqueueOutbox(text);
          say.value = "";
          grow();
          add("note", "Saved to outbox. Will send automatically when back in range.", "");
        } else {
          add("caution", result.data.error || "That did not reach her. Try again.", "");
        }
      })
      .catch(function () {
        enqueueOutbox(text);
        say.value = "";
        grow();
        add("note", "She is out of reach right now. Saved to outbox and will send automatically when reconnected.", "");
      })
      .then(function () { send.disabled = false; });
  });

  stop.addEventListener("click", function () {
    post("/stop", {}, true)
      .then(function (result) { refused(result.status, result.data); })
      .catch(function () { /* the stream will say if she is gone */ });
  });

  // A suggestion is put in the box, not sent: most of them want finishing first.
  byId("chips").addEventListener("click", function (event) {
    var chip = event.target && event.target.closest ? event.target.closest("button") : null;
    if (!chip) return;
    say.value = chip.dataset.say || chip.textContent;
    grow();
    say.focus();
    try { say.setSelectionRange(say.value.length, say.value.length); } catch (e) { /* not a text box */ }
  });

  // ----- this device -----
  menuOpen.addEventListener("click", function () {
    byId("sheet-device").textContent = (myName || "This device") + ", paired with the PC at " + location.host + ".";
    appNote.textContent = "";
    forget.dataset.sure = "";
    forget.textContent = "Forget this pairing";
    unlockSetting.hidden = !canUnlock();
    unlockSwitch.checked = hasKey();
    unlockSwitch.disabled = false;
    unlockNote.textContent = "";
    alertsSetting.hidden = !canPollAlerts();
    try {
      alertsSwitch.checked = Boolean(
        canPollAlerts() && typeof app.isAlertPollingOn === "function" && app.isAlertPollingOn() === true
      );
    } catch (e) { alertsSwitch.checked = false; }
    alertsNote.textContent = "";
    offerApp();
    if (sheet.showModal) sheet.showModal(); else sheet.setAttribute("open", "");
  });
  alertsSwitch.addEventListener("change", function () {
    if (!canPollAlerts() || !token) {
      alertsSwitch.checked = false;
      return;
    }
    try {
      app.setAlertPolling(Boolean(alertsSwitch.checked), alertsSwitch.checked ? token : "");
      alertsNote.textContent = alertsSwitch.checked
        ? "On. Standing-order alerts will notify this phone in the background."
        : "Off.";
    } catch (e) {
      alertsSwitch.checked = false;
      alertsNote.textContent = "Could not update background alert polling.";
    }
  });
  byId("sheet-close").addEventListener("click", function () { sheet.close(); });
  sheet.addEventListener("click", function (event) {
    // A tap on the dimmed page behind the sheet closes it. One on the sheet's own edge
    // or padding lands on the same element, so where it fell is what tells them apart.
    if (event.target !== sheet) return;
    var box = sheet.getBoundingClientRect();
    var inside = event.clientX >= box.left && event.clientX <= box.right &&
      event.clientY >= box.top && event.clientY <= box.bottom;
    if (!inside) sheet.close();
  });
  byId("app-hint-open").addEventListener("click", function () { menuOpen.click(); });

  // Asked twice, because it cannot be taken back from here.
  forget.addEventListener("click", function () {
    if (forget.dataset.sure !== "yes") {
      forget.dataset.sure = "yes";
      forget.textContent = "Tap again to forget it";
      return;
    }
    sheet.close();
    unpaired("This device has forgotten its pairing. The PC still lists it until you remove it in her Settings.");
  });

  byId("app-download").addEventListener("click", function () {
    appNote.textContent = "";
    post("/app-pass", {}, true)
      .then(function (result) {
        if (refused(result.status, result.data)) return;
        if (result.status !== 200 || !result.data.path) {
          appNote.textContent = result.data.error || "The app could not be fetched just now.";
          return;
        }
        appNote.textContent = "Downloading. Open the file when it is done; the phone will ask once whether this browser may install apps.";
        location.href = String(result.data.path);
      })
      .catch(function () { appNote.textContent = "She could not be reached. Is the PC on?"; });
  });

  byId("app-open").addEventListener("click", function () {
    appNote.textContent = "";
    post("/handover", {}, true)
      .then(function (result) {
        var data = result.data;
        if (refused(result.status, data)) return;
        if (result.status !== 200 || !data.code || !data.at || !data.fingerprint) {
          appNote.textContent = data.error || "That did not work. Try again.";
          return;
        }
        var target = "astranavi://station?at=" + encodeURIComponent(String(data.at)) +
          "&fp=" + encodeURIComponent(String(data.fingerprint)) +
          "&code=" + encodeURIComponent(String(data.code));
        // Some browsers only follow a link to another app when it is tapped directly, so
        // the link is also put on the page. It works once, for two minutes.
        var tap = document.createElement("a");
        tap.href = target;
        tap.textContent = "Tap here if the app did not open.";
        appNote.textContent = "Once the app opens it has taken over this pairing, and this browser page is no longer needed. If the app is not installed yet, do step 1 first. ";
        appNote.appendChild(tap);
        location.href = target;
      })
      .catch(function () { appNote.textContent = "She could not be reached. Is the PC on?"; });
  });

  byId("app-later").addEventListener("click", function () {
    keep(APP_KEY, "later");
    offerApp();
    sheet.close();
  });

  if (inboxWhere) {
    inboxWhere.addEventListener("click", function () {
      var taskId = inboxState && inboxState.lastActionableTaskId ? String(inboxState.lastActionableTaskId) : undefined;
      actMissionInbox({ action: "where_were_we", taskId: taskId });
    });
  }
  if (inboxStop) {
    inboxStop.addEventListener("click", function () {
      var taskId = inboxState && inboxState.lastActionableTaskId ? String(inboxState.lastActionableTaskId) : undefined;
      actMissionInbox({ action: "stop", taskId: taskId });
    });
  }
  if (inboxUndo) {
    inboxUndo.addEventListener("click", function () {
      var taskId = inboxState && inboxState.lastActionableTaskId ? String(inboxState.lastActionableTaskId) : undefined;
      actMissionInbox({ action: "undo", taskId: taskId });
    });
  }

  steerForm.addEventListener("submit", function (event) {
    event.preventDefault();
    var text = steerInput.value.trim();
    if (!text || !pinnedId || steerSend.disabled) return;
    steerSend.disabled = true;
    pinnedNote.textContent = "";
    post("/mission/steer", { missionId: pinnedId, note: text }, true)
      .then(function (result) {
        if (refused(result.status, result.data)) return;
        if (result.status === 200 && result.data.mission) {
          steerInput.value = "";
          renderPinned(result.data.mission);
          pinnedNote.textContent = "Note added.";
        } else {
          pinnedNote.textContent = result.data.error || "Could not add note.";
        }
      })
      .catch(function () { pinnedNote.textContent = NO_ANSWER; })
      .then(function () { steerSend.disabled = false; });
  });

  pinnedStop.addEventListener("click", function () {
    if (!pinnedId) return;
    if (pinnedStop.dataset.sure !== "yes") {
      pinnedStop.dataset.sure = "yes";
      pinnedStop.textContent = "Tap again to stop mission";
      return;
    }
    pinnedStop.disabled = true;
    pinnedNote.textContent = "";
    post("/mission/stop", { missionId: pinnedId }, true)
      .then(function (result) {
        if (refused(result.status, result.data)) return;
        pinnedNote.textContent = result.status === 200
          ? "Mission stopped."
          : (result.data.error || "Could not stop mission.");
      })
      .catch(function () { pinnedNote.textContent = NO_ANSWER; })
      .then(function () {
        pinnedStop.disabled = false;
        pinnedStop.dataset.sure = "";
        pinnedStop.textContent = "Stop mission";
      });
  });

  traceDrawer.addEventListener("toggle", function () {
    if (traceDrawer.open) loadTraces();
  });
  traceRefresh.addEventListener("click", loadTraces);

  document.addEventListener("visibilitychange", function () {
    // A phone puts a sleeping page's connection down; pick it up again when looked at.
    if (!document.hidden && token && session && (link.dataset.state === "lost" || (hadMoodConnect && moodStreamState === "lost"))) {
      manualReconnect();
    }
    // Back in front after the app locked: the same as the app saying so itself.
    if (!document.hidden) window.aiChanShown();
    // A card that came while nobody was looking is new to whoever looks now.
    if (!document.hidden) restCards();
  });
  // The keyboard coming up makes the page shorter: keep the newest message in view.
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", function () { if (stick) toEnd(); });
  }

  // Opened by KDE Connect or a direct Station camera link: remember the requested id,
  // clear the hash immediately, and show the camera prompt right after sign-in.
  var camHash = /^#camera=([A-Za-z0-9_-]{16,64})$/.exec(location.hash);
  if (camHash) {
    pendingCameraHash = camHash[1];
    try { history.replaceState(null, "", "/"); } catch (e) { location.hash = ""; }
  }
  var handoffHash = /^#handoff=([A-Za-z0-9_-]{8,80})$/.exec(location.hash);
  if (handoffHash) {
    pendingHandoffHash = handoffHash[1];
    try { history.replaceState(null, "", "/"); } catch (e) { location.hash = ""; }
  }

  // Opened by the app from a handover link or QR pairing code: the code in the
  // address is traded for a token of the device's own, and is not left in the address.
  var carried = /^#pair=([A-Za-z0-9_-]{6,64})$/.exec(location.hash);
  if (carried) {
    try { history.replaceState(null, "", "/"); } catch (e) { location.hash = ""; }
    var deviceHint = /Android/i.test(navigator.userAgent || "") ? "Android Phone" : "Phone";
    post("/pair", { code: carried[1], name: deviceHint }, false)
      .then(function (result) {
        if (result.status === 200 && result.data.token) {
          token = String(result.data.token);
          keep(TOKEN_KEY, token);
        }
      })
      .catch(function () { /* falls through to whatever this device already has */ })
      .then(function () {
        if (token) enter("");
        else { show("pair"); problem.textContent = "The pairing could not be carried over. Pair with a code from the PC instead."; }
      });
  } else if (token) { enter(""); } else { show("pair"); }

  if (document.head) {
    [
      ["manifest", "/manifest.webmanifest"],
      ["apple-touch-icon", "/apple-touch-icon.png"],
      ["stylesheet", "/station-app.css"],
      ["preload", "/station-app.js", "script"]
    ].forEach(function (pair) {
      var el = document.createElement("link");
      el.setAttribute("rel", pair[0]);
      el.setAttribute("href", pair[1]);
      if (pair[2]) el.setAttribute("as", pair[2]);
      document.head.appendChild(el);
    });
  }
  if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1")) {
    if (navigator.serviceWorker && typeof navigator.serviceWorker.addEventListener === "function") {
      navigator.serviceWorker.addEventListener("message", function (ev) {
        var data = ev && ev.data;
        if (data && data.type === "astra-offline-shell") {
          showOfflineShellBanner("Loaded from offline Service Worker cache — Station PC is unreachable. Tap Reconnect when back on LAN/mesh.");
        }
      });
    }
    if (navigator.serviceWorker && typeof navigator.serviceWorker.register === "function") {
      navigator.serviceWorker.register("/sw.js").catch(function () {});
    }
  }
  if (isBrowserOffline()) {
    showOfflineShellBanner("Offline shell active — waiting for your network or Station PC to return.");
  }
})();
`;
