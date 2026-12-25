/** Core state, DOM bindings, connection badge helpers, safe text rendering, and thread list helpers. */
export const STATION_SCRIPT_PREAMBLE = String.raw`(function () {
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
  var companionAppSection = byId("companion-app-section");
  var companionSettingsOpen = byId("companion-settings-open");
  var companionOfflineOpen = byId("companion-offline-open");
  var companionPttOpen = byId("companion-ptt-open");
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
  var voiceReplyRate = 16000;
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
`;
