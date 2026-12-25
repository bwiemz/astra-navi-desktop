/** The talk brought over from the PC, the one stream from it, and asking it things. */
export const STATION_SCRIPT_HANDOFF_AND_STREAM = String.raw`  // ----- going on with the talk of the PC -----
  var KEPT_AT_PC = "This talk stays on your PC, because something in it must not leave it.";

  function isKeptAtPc(result) {
    return result.status === 403 && Boolean(result.data) &&
      (result.data.blocked === true || result.data.reason === "local-only-or-tainted-session");
  }

  function clearHandoffBlockedNotice() {
    handoffBlockedNotice.textContent = "";
    handoffBlockedNotice.hidden = true;
    updateHandoffLiveBadge(false);
  }

  // Nothing of it is left on the screen when the PC says that it must not leave it.
  function keepAtPc() {
    mirroredTurns = [];
    mirroredTurnIds = {};
    handoffSummaryText.textContent = "";
    handoffSummaryText.hidden = true;
    renderMirroredTurnsList();
    handoffBlockedNotice.textContent = KEPT_AT_PC;
    handoffBlockedNotice.hidden = false;
    updateHandoffLiveBadge(true);
  }

  function showHandoffBanner(ticket) {
    pendingHandoff = ticket && ticket.id ? ticket : null;
    setWords(handoffBannerTitle, pendingHandoff ? "Go on where you left your PC" : "");
    setWords(handoffBannerMeta, pendingHandoff
      ? String(ticket.missionTitle || "Your talk is ready here.") : "");
    handoffClaim.disabled = false;
    syncStrip();
  }

  function clearHandoffState() {
    handoffClaimed = false;
    mirroredTurns = [];
    mirroredTurnIds = {};
    handoffSummaryTitle.textContent = "Your talk on the PC";
    handoffSummaryText.textContent = "";
    handoffSummaryText.hidden = true;
    handoffNote.textContent = "";
    handoffPanel.hidden = true;
    renderMirroredTurnsList();
    clearHandoffBlockedNotice();
    closeSheet(byId("handoff-sheet"));
    showHandoffBanner(null);
  }

  function renderMirroredTurnsList() {
    handoffThread.textContent = "";
    mirroredTurns.forEach(function (turn) {
      var who = turn.role === "assistant" ? "Astra"
        : turn.source === "desktop" ? "You, at the PC" : "You, on the phone";
      handoffThread.appendChild(turnItem(who, String(turn.text || "")));
    });
    setWords(handoffSummaryMeta, mirroredTurns.length === 0 ? "Nothing was said yet."
      : mirroredTurns.length === 1 ? "The last message." : "The last " + mirroredTurns.length + " messages.");
    byId("handoff-open-row").hidden = mirroredTurns.length === 0;
  }

  function appendMirroredTurn(turn) {
    if (!turn || typeof turn !== "object" || !turn.text) return;
    var id = String(turn.id || "");
    if (id && mirroredTurnIds[id]) return;
    if (id) mirroredTurnIds[id] = true;
    mirroredTurns.push(turn);
    while (mirroredTurns.length > 50) {
      var dropped = mirroredTurns.shift();
      if (dropped && dropped.id) delete mirroredTurnIds[String(dropped.id)];
    }
    clearHandoffBlockedNotice();
    renderMirroredTurnsList();
    handoffPanel.hidden = false;
  }

  function showMirroredTurns(list) {
    mirroredTurns = [];
    mirroredTurnIds = {};
    (Array.isArray(list) ? list : []).forEach(appendMirroredTurn);
    renderMirroredTurnsList();
    clearHandoffBlockedNotice();
  }

  function claimHandoffTicket(ticketId) {
    var cleanId = String(ticketId || "").trim();
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(cleanId)) return Promise.resolve(false);
    if (!token || !session) {
      pendingHandoffHash = cleanId;
      return Promise.resolve(false);
    }
    handoffClaim.disabled = true;
    return post("/api/handoff", { action: "claim", ticketId: cleanId, endpoint: "mobile" }, true)
      .then(function (result) {
        if (refused(result.status, result.data, function () { claimHandoffTicket(cleanId); })) return false;
        if (result.status === 200 && result.data && result.data.ticket) {
          var ticket = result.data.ticket;
          mirrorSeen += 1;
          handoffClaimed = true;
          showHandoffBanner(null);
          handoffSummaryTitle.textContent = String(ticket.missionTitle || "Your talk on the PC");
          handoffSummaryText.textContent = String(ticket.summary || "");
          handoffSummaryText.hidden = !handoffSummaryText.textContent;
          if (result.data.pinnedMission) renderPinned(result.data.pinnedMission);
          showMirroredTurns(result.data.thread);
          handoffNote.textContent = "";
          handoffPanel.hidden = false;
          openSheet(byId("handoff-sheet"));
          return true;
        }
        if (isKeptAtPc(result)) { setWords(handoffBannerMeta, KEPT_AT_PC); return false; }
        if (result.status === 409) {
          showHandoffBanner(null);
          trouble("That talk was already taken up somewhere else, or it is too long ago.");
          return false;
        }
        setWords(handoffBannerMeta, (result.data && result.data.error) || "That did not work. Try again.");
        return false;
      })
      .catch(function () {
        setWords(handoffBannerMeta, NO_ANSWER);
        return false;
      })
      .then(function (ok) {
        handoffClaim.disabled = false;
        return ok;
      });
  }

  // The turns that came by while this phone was not listening. What arrives live in the
  // meantime is newer than the answer, which is then asked for once more.
  function refreshHandoffThread(byHand) {
    if (!token || !session) return;
    var seen = mirrorSeen;
    var held = session;
    if (byHand === true) handoffNote.textContent = "Asking your PC";
    ask("GET", "/api/handoff/thread", null, true)
      .then(function (result) {
        if (session !== held) return;
        if (refused(result.status, result.data)) return;
        handoffNote.textContent = "";
        if (isKeptAtPc(result)) { keepAtPc(); return; }
        if (result.status !== 200) {
          if (byHand === true) handoffNote.textContent = result.data.error || "That did not work. Try again.";
          return;
        }
        if (seen !== mirrorSeen) { refreshHandoffThread(byHand); return; }
        lastCatchUpAt = Date.now();
        showMirroredTurns(result.data.turns);
      })
      .catch(function () { if (byHand === true) handoffNote.textContent = NO_ANSWER; });
  }

  handoffClaim.addEventListener("click", function () {
    if (pendingHandoff) claimHandoffTicket(pendingHandoff.id);
  });
  handoffDismiss.addEventListener("click", function () { showHandoffBanner(null); });
  handoffRefresh.addEventListener("click", function () { refreshHandoffThread(true); });
  handoffClose.addEventListener("click", function () { closeSheet(byId("handoff-sheet")); });

  function handle(message) {
    switch (message.type) {
      case "hello":
        // A new stream tells again which questions are open: what was shown before
        // may have been answered elsewhere while this device was not listening.
        dropCards(true);
        renderMissionInbox(null);
        renderPinned(null);
        showHandoffBanner(null);
        showWatches(null);
        myName = String(message.device || "");
        keep(NAME_KEY, myName);
        callsMe = String(message.calls || "").trim();
        syncGreeting();
        appOnOffer = message.app === true;
        if (typeof message.vrmAvailable === "boolean") avatarState.vrmAvailable = message.vrmAvailable;
        // The talk so far follows at once. Only then is it known where she is seen, and so
        // which of her pictures are needed.
        picturesOffered = message.pictures === true;
        if (!picturesOffered) setPictures(false);
        offerApp();
        syncHerStatus();
        pullNativeOutbox();
        drainOutbox();
        if (pendingCameraHash) loadPendingCameraRequests();
        if (pendingHandoffHash) {
          var queuedHandoff = pendingHandoffHash;
          pendingHandoffHash = null;
          claimHandoffTicket(queuedHandoff);
        } else if (handoffClaimed) {
          refreshHandoffThread(false);
        }
        break;
      case "pictures":
        picturesOffered = message.pictures === true;
        setPictures(picturesOffered);
        break;
      case "mood-snapshot":
        applyCompanionSnapshot(message);
        break;
      case "recent":
        // The talk starts again from what the PC remembers of it. What went wrong here
        // since the last word is not known to the PC, and stays at the end.
        endReply();
        if (pending.parentNode === thread) thread.removeChild(pending);
        var unsaid = [];
        while (thread.lastChild && thread.lastChild.classList.contains("trouble")) {
          unsaid.unshift(thread.removeChild(thread.lastChild));
        }
        thread.textContent = "";
        lastSaidAt = 0;
        (message.exchanges || []).forEach(function (exchange) {
          var when = exchange.at ? new Date(String(exchange.at)) : null;
          if (exchange.said) addSaid(String(exchange.said), "", when);
          if (exchange.reply) offerReplyTools(add("hers", String(exchange.reply), { when: when }), String(exchange.reply));
        });
        unsaid.forEach(function (item) { thread.appendChild(item); });
        trim();
        setPictures(picturesOffered);
        syncPending();
        toEnd();
        break;
      case "said":
        addSaid(String(message.text || ""), String(message.from || ""));
        // What was just sent from here is always shown; what another device said does
        // not pull the thread away from someone reading further up.
        if (!message.from || String(message.from) === myName) { turnHeard(); toEnd(); }
        break;
      case "reply-start":
        endReply();
        written = "";
        avatarState.speaking = true;
        break;
      case "text":
        clearAtPc();
        written += String(message.delta || "");
        if (bubble) drawSoon();
        else if (written.trim()) { bubble = add("hers", written); syncPending(); }
        driveVisemeFromText(message.delta);
        // Words are arriving: whatever she was doing or waiting for before them is over.
        if (activity.dataset.kind === "tool" || (replying && activity.dataset.words === "Thinking")) {
          setActivity("thinking", "Answering");
        }
        break;
      case "reply-end":
        avatarState.speaking = false;
        avatarState.viseme = "closed";
        avatarState.visemeUntil = 0;
        endReply();
        syncPending();
        // She has room again for a message she could not take before.
        drainOutbox();
        break;
      case "status":
        clearAtPc();
        setThinking(message.state === "thinking");
        break;
      case "mood":
        setMood(String(message.mood || ""), message.posture, message.postureHint);
        break;
      case "dnd":
        noteQuiet(message);
        syncHerStatus();
        break;
      case "presence":
        if (message.state) avatarState.presenceState = String(message.state);
        syncHerStatus();
        break;
      case "phone-notification":
        avatarState.queuedNotifications = Number(message.queuedNotifications) || 0;
        avatarState.unreadNotifications = Number(message.unreadNotifications) || 0;
        if (message.preview && (message.action === "delivered" || message.action === "flushed")) {
          pocketBrief.textContent = String(message.preview);
          pocketBrief.hidden = false;
        }
        syncHerStatus();
        break;
      case "welcome-back":
        if (message.mood) setMood(String(message.mood));
        if (message.summary) add("told", String(message.summary));
        break;
      case "activity":
        clearAtPc();
        if (message.label) setActivity("tool", String(message.label));
        else if (replying) setActivity("thinking", "Thinking");
        break;
      case "needs-captain":
        atPc = String(message.title || "She asks before she acts.");
        syncStrip();
        break;
      case "caution":
        trouble(message.message || "Something went wrong.");
        break;
      case "event":
        add("told", String(message.text || ""));
        if (navigator.vibrate) navigator.vibrate(80);
        break;
      case "alert": {
        var alertData = message.alert || {};
        var alertTitle = String(alertData.title || "She has something for you");
        var alertBody = String(alertData.body || "");
        add("told", alertBody ? alertTitle + ": " + alertBody : alertTitle);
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
        cameraOver(String(message.requestId || ""));
        break;
      case "command-progress":
        if (message.command) {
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
      case "watch-talk":
        showWatches(message);
        break;
      case "thread-mirror":
        mirrorSeen += 1;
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

  // What she asked at the PC is answered, or she went on without it.
  function clearAtPc() {
    if (atPc === null) return;
    atPc = null;
    syncStrip();
  }

  // ----- a PC that goes quiet -----
  // One that falls asleep ends nothing and refuses nothing: it is only not heard any more.
  // Awake, it says something at least every 25 seconds (HEARTBEAT_MS). Missing that twice is
  // reason enough to ask anew, and no answer to that means it is gone.
  var QUIET_MS = 60000;
  var ANSWER_MS = 10000;
  var heardAt = 0;        // when anything last came from the PC
  var quietTimer = 0;
  function expectHer(withinMs) {
    clearTimeout(quietTimer);
    quietTimer = setTimeout(function () {
      if (eventsState === "live") connect(); else wentQuiet();
    }, withinMs);
  }

  // Whatever still waits for an answer has none to come, and is told so.
  var unanswered = [];
  function wentQuiet() {
    dropStream();
    closeVoiceWs();
    later();
    unanswered.slice().forEach(function (giveUp) { giveUp(); });
  }

  // Asks the PC for something. No answer after a few seconds: to what it answers "at-once",
  // it is gone. Behind an "upload" nothing is asked, which could take as long on a slow
  // connection; the stream tells there. Behind anything else it is asked if it is there.
  function request(path, asked, pace) {
    var askedAt = Date.now();
    var stop = typeof AbortController === "function" ? new AbortController() : null;
    if (stop) asked.signal = stop.signal;
    return new Promise(function (done, fail) {
      function over() {
        clearTimeout(timer);
        var at = unanswered.indexOf(giveUp);
        if (at !== -1) unanswered.splice(at, 1);
      }
      function giveUp() {
        over();
        fail(new Error("no answer"));
        if (stop) stop.abort();
      }
      var timer = setTimeout(function () {
        var heard = heardAt > askedAt;
        if (pace !== "at-once") {
          if (!heard && pace !== "upload") lookForHer().then(function (there) {
            if (!there && heardAt <= askedAt) wentQuiet();
          });
        }
        else if (heard) giveUp();
        else wentQuiet();
      }, ANSWER_MS);
      unanswered.push(giveUp);
      fetch(path, asked)
        .then(function (response) {
          return response.json().catch(function () { return {}; }).then(function (data) {
            heardAt = Date.now();
            over();
            done({ status: response.status, data: data || {} });
          });
        })
        .catch(function (error) { over(); fail(error); });
    });
  }

  function lookForHer() {
    return request("/manifest.webmanifest", { cache: "no-store" }, "at-once")
      .then(function (result) { return result.status === 200; })
      .catch(function () { return false; });
  }

  // ----- the link to the PC: one stream, and never more than one -----
  function dropStream() {
    attempt += 1;
    clearTimeout(quietTimer);
    if (streamStop) { try { streamStop.abort(); } catch (e) { /* nothing left to stop */ } }
    streamStop = null;
    if (reader) reader.cancel().catch(function () { /* already closed */ });
    reader = null;
  }

  // Everything that belongs to whoever is signed in, gone from the page and its memory.
  function clearSignedIn() {
    lastFreshAuthAt = 0;
    try { if (app && typeof app.setApprovalSession === "function") app.setApprovalSession(""); } catch (e) { /* ignore */ }
    exitArMode();
    cancelVoiceCapture();
    dropCards();
    renderMissionInbox(null);
    renderPinned(null);
    clearHandoffState();
    showWatches(null);
    clearMeshStatus();
    clearStepUpState();
    clearTracesView();
    clearCommandState();
    pcFacts.textContent = "";
    thread.textContent = "";
    lastSaidAt = 0;
    bubble = null;
    offerReplyTools(null, "");
    trim();
    setPictures(false);
  }

  function unpaired(words) {
    token = null;
    session = null;
    clearSignedIn();
    // What the app keeps stays, for when this phone is paired with the same PC again.
    outboxItems = [];
    saveOutbox();
    renderOutbox();
    try { if (app && typeof app.setAlertPolling === "function") app.setAlertPolling(false, ""); } catch (e) { /* ignore */ }
    try { if (app && typeof app.setDeviceToken === "function") app.setDeviceToken(""); } catch (e) { /* ignore */ }
    keep(TOKEN_KEY, null);
    quiet();
    show("pair");
    problem.textContent = words || "";
  }

  // What she says while there is no talk yet.
  function syncGreeting() {
    setWords(byId("greeting"), (callsMe ? "Hi " + callsMe + ", " : "Hi, ") +
      (outOfReach ? "I can't hear you right now." : "I'm here!"));
    setWords(byId("greeting-words"), outOfReach
      ? "I live on your PC, and it isn't answering. Write to me anyway: I'll read it once it's back."
      : "I live on your PC. Ask me anything, or start with one of these.");
  }

  function setOutOfReach(on) {
    outOfReach = on;
    syncGreeting();
    // Said once, for a screen reader too, however often it is tried again.
    setWords(offlineWords, on ? "Your PC may be off or asleep" : "");
    if (!on) offlineCount.textContent = "";
    syncComposer();
    syncPending();
    syncStrip();
  }

  // The seconds tick by for the eye only. A screen reader is told once that she is not
  // answering, not once a second.
  function tellOffline() {
    var left = Math.max(0, Math.ceil((retryAt - Date.now()) / 1000));
    offlineCount.textContent = left > 0
      ? "Trying again in " + left + (left === 1 ? " second." : " seconds.")
      : "Trying again now.";
  }

  function later() {
    if (!token || !session) return;
    clearTimeout(quietTimer);
    eventsState = "lost";
    retryFailures += 1;
    setOutOfReach(true);
    syncConnectionBadge();
    setThinking(false);
    endReply();
    clearTimeout(retryTimer);
    clearInterval(countdown);
    var waitMs = nextBackoffDelayMs(retryMs);
    retryAt = Date.now() + waitMs;
    retryTimer = setTimeout(connect, waitMs);
    retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
    tellOffline();
    countdown = setInterval(tellOffline, 1000);
  }

  function connect() {
    if (!token || !session) return;
    clearTimeout(retryTimer);
    clearInterval(countdown);
    if (outOfReach) offlineCount.textContent = "Trying again now.";
    eventsState = "connecting";
    syncConnectionBadge();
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
    expectHer(ANSWER_MS);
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
      heardAt = Date.now();
      expectHer(QUIET_MS);
      setOutOfReach(false);
      syncConnectionBadge();
      var own = response.body.getReader();
      reader = own;
      var decoder = new TextDecoder();
      var buffer = "";
      function pump() {
        return own.read().then(function (part) {
          if (mine !== attempt) return;
          if (part.done) { later(); return; }
          heardAt = Date.now();
          expectHer(QUIET_MS);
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
    }).catch(function () {
      if (!token || !session || mine !== attempt) return;
      // Nothing heard on the old connections, and no new one to be had: no answer comes any more.
      if (Date.now() - heardAt >= ANSWER_MS) wentQuiet(); else later();
    });
  }

  function manualReconnect() {
    if (token && session) {
      retryMs = RETRY_BASE_MS;
      retryFailures = 0;
      connect();
      return;
    }
    if (token) {
      enter("");
      return;
    }
    tellIfAway();
  }

  // Before anyone is signed in, when nothing else would tell that the PC does not answer.
  function tellIfAway() {
    lookForHer().then(function (there) {
      if (session) return;
      if (there) hideOfflineShellBanner(); else showOfflineShellBanner();
    });
  }
  byId("retry").addEventListener("click", manualReconnect);
  byId("offline-shell-retry").addEventListener("click", manualReconnect);
  if (typeof window.addEventListener === "function") {
    window.addEventListener("offline", function () {
      if (!token || !session) { showOfflineShellBanner(); return; }
      eventsState = "lost";
      setOutOfReach(true);
      syncConnectionBadge();
    });
    window.addEventListener("online", function () {
      if (token && session ? eventsState !== "live" : !offlineShellBanner.hidden) manualReconnect();
    });
  }

  function ask(method, path, body, withToken, pace) {
    var headers = {};
    if (method === "POST") headers["Content-Type"] = "application/json";
    if (withToken) headers.Authorization = "Bearer " + token;
    if (withToken && session) headers["X-Session"] = session;
    var asked = { method: method, headers: headers, cache: "no-store" };
    if (method === "POST") asked.body = JSON.stringify(body);
    return request(path, asked, pace);
  }
  function post(path, body, withToken, pace) { return ask("POST", path, body, withToken, pace); }
`;
