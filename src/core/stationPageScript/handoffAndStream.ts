/** PC-lock handoff thread, SSE message dispatch, mood stream, catch-up refresh, and HTTP helpers. */
export const STATION_SCRIPT_HANDOFF_AND_STREAM = String.raw`  // ----- PC-lock "Continue with Astra" handoff & live mirrored thread -----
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
    try { if (app && typeof app.setDeviceToken === "function") app.setDeviceToken(""); } catch (e) { /* ignore */ }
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
`;
