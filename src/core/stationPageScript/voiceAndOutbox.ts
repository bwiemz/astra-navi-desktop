/** Messages that wait, talking to her, the message box, the settings, and how the page starts. */
export const STATION_SCRIPT_VOICE_AND_OUTBOX = String.raw`  // ----- messages that wait until the PC answers -----
  function readOutbox(raw) {
    var parsed;
    try { parsed = JSON.parse(raw || "[]"); } catch (e) { return []; }
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(function (entry) {
      return entry && typeof entry.text === "string" && entry.text.trim().length > 0;
    }).map(function (entry) {
      return { id: entry.id || messageId(), text: entry.text };
    });
  }
  function loadOutbox() {
    outboxItems = readOutbox(stored(OUTBOX_KEY));
    if (!appKeeps) return;
    outboxItems.forEach(function (item) { app.keepMessage(item.id, item.text); });
    keep(OUTBOX_KEY, null);
    outboxItems = readOutbox(app.waitingMessages());
  }
  // The app's own screens may have taken one back or added one since.
  function lookAtApp() {
    if (!appKeeps) return;
    var shown = JSON.stringify(outboxItems);
    outboxItems = readOutbox(app.waitingMessages());
    if (JSON.stringify(outboxItems) !== shown) renderOutbox();
  }
  window.astraNaviWaiting = function () { lookAtApp(); drainOutbox(); };
  function saveOutbox() {
    if (!appKeeps) keep(OUTBOX_KEY, outboxItems.length ? JSON.stringify(outboxItems) : null);
  }
  function dropWaiting(item) {
    outboxItems = outboxItems.filter(function (other) { return other.id !== item.id; });
    if (appKeeps) app.dropMessage(item.id);
    saveOutbox();
    renderOutbox();
  }
  function clearOutbox() {
    lookAtApp();
    if (appKeeps) outboxItems.forEach(function (item) { app.dropMessage(item.id); });
    outboxItems = [];
    saveOutbox();
    renderOutbox();
  }
  // They stand in the talk, below everything that was said, each with a way to take it back.
  function renderOutbox() {
    outbox.hidden = outboxItems.length === 0;
    outboxClear.hidden = outboxItems.length < 2;
    setWords(outboxCount, outboxItems.length === 0 ? ""
      : outboxItems.length === 1 ? "1 message waits to be sent"
      : outboxItems.length + " messages wait to be sent");
    outboxList.textContent = "";
    outboxItems.forEach(function (item) {
      var li = piece("li", "waiting", "");
      li.appendChild(piece("div", "me", item.text));
      var under = piece("div", "waiting-foot", "");
      under.appendChild(icon("clock", "i-s"));
      under.appendChild(piece("span", "", WORDS.link.waitingToSend));
      var drop = piece("button", "link-btn", WORDS.act.remove);
      drop.type = "button";
      drop.addEventListener("click", function () {
        dropWaiting(item);
        say.focus();
      });
      under.appendChild(drop);
      li.appendChild(under);
      outboxList.appendChild(li);
    });
    trim();
  }
  // The PC knows by it a message whose answer got lost on the way, and takes it once.
  function messageId() {
    return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
  }
  // MAX_OUTBOX is for what is typed, where the box keeps what does not fit. Whatever comes
  // here is held nowhere else, so it is always taken and nothing is dropped for it.
  function enqueueOutbox(text, id) {
    var clean = String(text || "").trim();
    if (!clean) return;
    var item = { id: id || messageId(), text: clean };
    outboxItems.push(item);
    if (appKeeps) app.keepMessage(item.id, item.text);
    saveOutbox();
    renderOutbox();
    toEnd();
  }
  function pullNativeOutbox() {
    if (appKeeps || !app || typeof app.takeNativeOutbox !== "function") return;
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
  // What the PC did not take now is tried again by itself, after a pause that grows. While
  // the PC is out of reach nothing is tried: the next stream from it starts this anew.
  var DRAIN_BASE_MS = 3000, DRAIN_MAX_MS = 60000;
  var drainWaitMs = DRAIN_BASE_MS, drainTimer = 0;
  function drainLater() {
    clearTimeout(drainTimer);
    drainTimer = setTimeout(drainOutbox, drainWaitMs);
    drainWaitMs = Math.min(drainWaitMs * 2, DRAIN_MAX_MS);
  }
  function drainOutbox() {
    if (drainingOutbox || !token || !session || outOfReach) return;
    clearTimeout(drainTimer);
    drainingOutbox = true;
    function sendNext() {
      lookAtApp();
      if (!token || !session || outboxItems.length === 0) {
        drainingOutbox = false;
        return;
      }
      var item = outboxItems[0];
      post("/say", { text: item.text, id: item.id }, true, "at-once")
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
            drainLater();
            return;
          }
          drainWaitMs = DRAIN_BASE_MS;
          dropWaiting(item);
          if (answer === "refused") {
            // Sending it again would be refused again, and hold up everything behind it.
            var shown = item.text.length > 80 ? item.text.slice(0, 80) + "…" : item.text;
            var why = (result.data && result.data.error) || "She did not take it.";
            trouble("Not sent: “" + shown + "”. " + why, "Write it again", function () { writeAgain(item.text); });
          }
          sendNext();
        })
        .catch(function () {
          drainingOutbox = false;
          drainLater();
        });
    }
    sendNext();
  }
  function writeAgain(text) {
    say.value = say.value.trim() ? say.value + "\n" + text : text;
    grow();
    say.focus();
  }
  outboxClear.addEventListener("click", clearOutbox);
  // ----- talking to her -----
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
  // The app shows on its own widget and watch what is going on here.
  var toldApp = "idle";
  function tellApp() {
    var now = voiceRecording ? "listening" : voiceSpeaking ? "speaking" : "idle";
    if (now === toldApp) return;
    toldApp = now;
    try { if (app && typeof app.notifyPttState === "function") app.notifyPttState(now); } catch (e) { /* only shown */ }
  }
  function setVoiceSpeaking(speaking) {
    if (voiceSpeaking === Boolean(speaking)) return;
    voiceSpeaking = Boolean(speaking);
    tellApp();
    syncComposer();
    syncWho();
  }
  function stopVoicePlayback() {
    for (var i = 0; i < voicePlaybackSources.length; i += 1) {
      try { voicePlaybackSources[i].stop(); } catch (e) { /* ignore */ }
      try { voicePlaybackSources[i].disconnect(); } catch (e) { /* ignore */ }
    }
    voicePlaybackSources = [];
    allWasHeard();
  }
  // She is still speaking as long as something that has come can be heard.
  function noMoreToCome() {
    if (voicePlaybackSources.length === 0) setVoiceSpeaking(false);
  }
  // An audio context that is left open keeps the phone's loudspeaker awake.
  function allWasHeard() {
    var ctx = voicePlaybackCtx;
    voicePlaybackCtx = null;
    voicePlaybackNextAt = 0;
    if (ctx) { try { ctx.close(); } catch (e) { /* ignore */ } }
    setVoiceSpeaking(false);
  }
  var NOT_HEARD = "That could not be heard. Say it again.";
  // What was spoken last is with the PC, and nothing has come of it yet.
  var awaitedTurn = "";
  function awaitTurn(turnId) {
    // A second one ends the first on the PC.
    turnLost();
    awaitedTurn = turnId;
    setActivity("thinking", "Understanding you");
    setTimeout(function () { if (awaitedTurn === turnId) lookForHer(); }, ANSWER_MS);
  }
  // Something has come of it. True when that was still open.
  function turnHeard() {
    if (!awaitedTurn) return false;
    awaitedTurn = "";
    if (!replying) setActivity("", "");
    return true;
  }
  function turnLost() {
    if (turnHeard()) trouble("That did not reach her. Say it again.");
  }
  function playVoiceReplyChunk(arrayBuffer) {
    if (voiceReplyDropped || !arrayBuffer || arrayBuffer.byteLength <= 2) return;
    if (document.hidden) { interruptVoiceReply(); return; }
    turnHeard();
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
        var audioBuf = voicePlaybackCtx.createBuffer(1, sampleCount, voiceReplyRate);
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
          if (idx >= 0 && voicePlaybackSources.length === 0) allWasHeard();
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
    turnLost();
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
    // Some of it may be on its way still.
    voiceReplyDropped = true;
    stopVoicePlayback();
    turnHeard();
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
  voiceInterrupt.addEventListener("click", interruptVoiceReply);
  function voiceStartMessage(turnId, sampleRate) {
    return JSON.stringify({
      type: "start",
      turnId: turnId,
      codec: "pcm16",
      sampleRate: sampleRate,
      frameMs: 20,
      replyCodec: "pcm16",
      replySampleRate: 24000
    });
  }
  function openVoiceStreamSocket(turnId, sampleRate, onFallback) {
    var WsCtor = window.WebSocket;
    if (typeof WsCtor !== "function" || !token || !session) {
      if (onFallback) onFallback();
      return;
    }
    if (voiceWs && voiceWsReady && voiceWs.readyState === 1) {
      sendVoiceWsPayload(voiceStartMessage(turnId, sampleRate));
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
            sock.send(voiceStartMessage(turnId, sampleRate));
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
            if (msg.type === "started") {
              voiceReplyDropped = false;
              if (msg.replySampleRate > 0) voiceReplyRate = msg.replySampleRate;
            } else if (msg.type === "transcript") {
              turnHeard();
            } else if (msg.type === "interrupted") {
              stopVoicePlayback();
              turnHeard();
            } else if (msg.type === "reply-end") {
              // The end of it with no words in between: there were none she could make out.
              if (turnHeard() && !msg.transcript && !msg.reply) trouble(NOT_HEARD);
              noMoreToCome();
            } else if (msg.type === "error" && msg.code === "utterance-too-long") {
              if (msg.turnId === activeVoiceTurnId) minuteIsOver();
            } else if (msg.type === "error") {
              turnHeard();
              noMoreToCome();
              trouble(msg.error || "She could not hear you. Try again.");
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
          if (voiceWs === sock) voiceSocketGone();
        });
        sock.addEventListener("close", function () {
          if (voiceWs !== sock) return;
          noMoreToCome();
          voiceSocketGone();
        });
        // One that never opened: what was said goes another way. One that was open had it.
        function voiceSocketGone() {
          if (!voiceWsReady && onFallback) onFallback();
          closeVoiceWs();
        }
      })
      .catch(function () {
        voiceWsConnecting = false;
        voiceWsQueue = [];
        if (onFallback) onFallback();
      });
  }
  function sendVoiceBytes(bytes, contentType) {
    if (!token || !session || !bytes || !bytes.length) return;
    if (outOfReach) { trouble("That did not reach her. " + NO_ANSWER); return; }
    setActivity("thinking", "Understanding you");
    request("/voice", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "X-Session": session,
        "Content-Type": contentType || "audio/wav"
      },
      cache: "no-store",
      body: bytes
    }, "upload")
      .then(function (result) {
        setActivity("", "");
        if (refused(result.status, result.data)) return;
        if (result.status === 202) {
          toEnd();
        } else {
          trouble((result.data && result.data.error) || "That did not reach her. Say it again.");
        }
      })
      .catch(function () {
        setActivity("", "");
        trouble("That did not reach her. " + NO_ANSWER);
      });
  }
  // While she listens the whole foot is hers: what she hears, how long, and the two ways out.
  // The PC takes one minute of sound at a time (MAX_VOICE_TURN_FRAMES, MAX_VOICE_BYTES).
  var LISTEN_S = 60;
  var LISTEN_WARN_S = 10;
  var recordingSince = 0;
  var recordingClock = 0;
  function tellRecording() {
    var seconds = Math.floor((Date.now() - recordingSince) / 1000);
    hearingTime.textContent = Math.floor(seconds / 60) + ":" + two(seconds % 60);
    if (seconds >= LISTEN_S) minuteIsOver();
    else if (seconds >= LISTEN_S - LISTEN_WARN_S) {
      var left = LISTEN_S - seconds;
      setWords(hearingHint, "She listens for a minute at a time: " + left + (left === 1 ? " second left." : " seconds left."));
    }
  }
  function minuteIsOver() {
    if (!voiceRecording) return;
    var heard = canNativeVoice() || webAudio !== null;
    finishVoice();
    trouble(heard
      ? "She listens for a minute at a time. What you said so far is on its way to her."
      : "The microphone did not open. Tap it again when you want to talk.");
  }
  // Out of sight nobody can tap the arrow any more, so nothing goes on listening there. Nor does
  // she talk on to nobody: her words are in the conversation.
  function leftWhileTalking() {
    if (voiceSpeaking) interruptVoiceReply();
    if (!voiceRecording) return;
    cancelVoiceCapture();
    trouble("She stopped listening when you left this page, and nothing of it was used. Say it again when you like.");
  }
  function showLevel(level) {
    wave.style.transform = "scaleY(" + Math.max(0.18, Math.min(1.1, level * 6)).toFixed(2) + ")";
  }
  function openHearing(held) {
    voiceRecording = true;
    voiceHold.dataset.recording = "yes";
    voiceHold.setAttribute("aria-label", held ? "Let go to send" : "Send what I said");
    voiceHold.setAttribute("aria-pressed", "true");
    hearingWords.textContent = callsMe ? "Go ahead, " + callsMe + "." : "Go ahead.";
    hearingHint.textContent = held ? "Let go when you're done." : "Tap the arrow when you're done.";
    recordingSince = Date.now();
    tellRecording();
    recordingClock = setInterval(tellRecording, 1000);
    wave.style.transform = "";
    hearing.hidden = false;
    foot.hidden = !held;
    if (!held) voiceSend.focus();
    tellApp();
    syncWho();
    if (stick) toEnd();
  }
  // A short tap: she goes on listening until the arrow is tapped.
  function keepHearing() {
    hearingHint.textContent = "Tap the arrow when you're done.";
    voiceHold.setAttribute("aria-label", "Send what I said");
    foot.hidden = true;
    voiceSend.focus();
  }
  function resetVoiceButton() {
    if (!voiceRecording) return;
    voiceRecording = false;
    clearInterval(recordingClock);
    voiceHold.dataset.recording = "";
    voiceHold.setAttribute("aria-label", "Talk to her");
    voiceHold.setAttribute("aria-pressed", "false");
    hearingWords.textContent = "";
    var inside = document.activeElement === voiceSend || document.activeElement === voiceCancel;
    hearing.hidden = true;
    foot.hidden = false;
    syncComposer();
    if (inside && !voiceHold.hidden) voiceHold.focus();
    tellApp();
    syncWho();
    if (stick) toEnd();
    // A question that came while she listened is put up now.
    syncAsks();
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
      awaitTurn(active.turnId);
      sendVoiceWsPayload(JSON.stringify({ type: "end", turnId: active.turnId }));
      return;
    }
    sendRecorded(active);
  }
  // The way without the voice connection: all of it in one piece.
  function sendRecorded(state) {
    if (state.int16Chunks.length === 0) trouble(NOT_HEARD);
    else sendVoiceBytes(encodePcm16Int16Wav(state.int16Chunks, state.sampleRate), "audio/wav");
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
      trouble(NOT_HEARD);
    }
  };
  window.astraNaviVoiceError = window.aiChanVoiceError = function (msg) {
    resetVoiceButton();
    trouble(msg || "The microphone did not work. Try again.");
  };
  function preventHoldDefault(event) {
    if (event && event.preventDefault) event.preventDefault();
  }
  voiceHold.addEventListener("contextmenu", preventHoldDefault);
  voiceHold.addEventListener("selectstart", preventHoldDefault);
  voiceHold.addEventListener("touchstart", preventHoldDefault, { passive: false });

  // Both ways work: tap, speak, tap the arrow; or hold, speak, let go. The microphone opens
  // with the finger's first touch, so that no word is lost while it is still unclear which.
  var TAP_MS = 400;
  var pressedAt = 0;   // when the finger came down; 0 while none is on the button
  var pressSeenAt = 0; // the click that follows a press is not a second one
  voiceHold.addEventListener("pointerdown", function (event) {
    preventHoldDefault(event);
    if (event && event.button) return;
    if (event && event.pointerId != null && typeof voiceHold.setPointerCapture === "function") {
      try { voiceHold.setPointerCapture(event.pointerId); } catch (e) { /* ignore */ }
    }
    pressSeenAt = Date.now();
    if (voiceRecording) return;
    pressedAt = pressSeenAt;
    beginVoice(true);
  });
  voiceHold.addEventListener("pointerup", function () {
    pressSeenAt = Date.now();
    if (!pressedAt) return;
    var held = pressSeenAt - pressedAt;
    pressedAt = 0;
    if (!voiceRecording) return;
    if (held < TAP_MS) keepHearing(); else finishVoice();
  });
  voiceHold.addEventListener("pointercancel", function () {
    pressedAt = 0;
    cancelVoiceCapture();
  });
  // From a keyboard or a screen reader there is only a click.
  voiceHold.addEventListener("click", function () {
    if (Date.now() - pressSeenAt < 1000) return;
    if (voiceRecording) finishVoice(); else beginVoice(false);
  });
  voiceSend.addEventListener("click", finishVoice);
  voiceCancel.addEventListener("click", cancelVoiceCapture);

  function startTalking() {
    if (!token || !session || talkView.hidden || voiceRecording || replying || !canTalk()) return false;
    closeSheets();
    beginVoice(false);
    return voiceRecording;
  }

  function finishVoice() {
    if (!voiceRecording) return;
    resetVoiceButton();
    if (canNativeVoice()) {
      try { app.stopVoice(); } catch (e) { window.aiChanVoiceError("The microphone did not stop. Try again."); }
      return;
    }
    stopWebVoice(true);
  }

  function beginVoice(held) {
    if (voiceRecording || !token || !session) return;
    if (voiceSpeaking) interruptVoiceReply();
    messageComing();
    openHearing(held);
    if (canNativeVoice()) {
      try { app.startVoice(); } catch (e) { window.aiChanVoiceError("The microphone did not start. Try again."); }
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      window.aiChanVoiceError("This browser cannot record. Write to her instead.");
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
            int16Chunks: []
          };
          webAudio = state;
          if (canStreamWs) {
            openVoiceStreamSocket(turnId, targetRate, function () {
              state.useWs = false;
              if (state.endedOnWs && turnHeard()) sendRecorded(state);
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
                showLevel(loudness(int16));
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
        window.aiChanVoiceError("The microphone is not allowed here. You can change that in the settings of your browser or phone.");
      });
  }
  function loudness(samples) {
    var sum = 0;
    for (var at = 0; at < samples.length; at += 4) sum += samples[at] * samples[at];
    return Math.sqrt(sum / Math.max(1, samples.length / 4)) / 32768;
  }
  function startMediaRecorderFallback(stream) {
    var RecorderCtor = window.MediaRecorder;
    if (typeof RecorderCtor !== "function") {
      try { stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) { /* ignore */ }
      window.aiChanVoiceError("This browser cannot record. Write to her instead.");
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
        if (!state.shouldSend) return;
        if (chunks.length === 0) { trouble(NOT_HEARD); return; }
        var mimeType = (chunks[0] && chunks[0].type) || recorder.mimeType || "audio/webm";
        var blob = new Blob(chunks, { type: mimeType });
        if (typeof blob.arrayBuffer === "function") {
          blob.arrayBuffer().then(function (buf) {
            sendVoiceBytes(new Uint8Array(buf), mimeType);
          }).catch(function () {
            trouble(NOT_HEARD);
          });
        }
      };
      recorder.start();
    } catch (e) {
      try { stream.getTracks().forEach(function (t) { t.stop(); }); } catch (err) { /* ignore */ }
      window.aiChanVoiceError("This browser cannot record. Write to her instead.");
    }
  }
  // ----- saying something -----
  // The box grows with the text, up to two fifths of the screen; then it scrolls.
  function grow() {
    say.style.height = "auto";
    say.style.height = say.scrollHeight + "px";
    syncComposer();
    if (stick) toEnd();
  }
  say.addEventListener("input", grow);
  // A message is coming, so the PC can get her brain ready. Said at most once a minute.
  var TYPING_EVERY_MS = 60000;
  var saidTypingAt = 0;
  function messageComing() {
    if (!token || !session || Date.now() - saidTypingAt < TYPING_EVERY_MS) return;
    saidTypingAt = Date.now();
    post("/active", { typing: true }, true)
      .catch(function () { /* the message itself says so when she cannot be reached */ });
  }
  say.addEventListener("input", messageComing);
  say.addEventListener("keydown", function (event) {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      sayForm.requestSubmit();
    }
  });

  function emptyBox(text) {
    // Whatever was typed while it was on its way stays.
    if (say.value.trim() === text) say.value = "";
    grow();
  }
  function keepForLater(text, id) {
    enqueueOutbox(text, id);
    emptyBox(text);
  }
  sayForm.addEventListener("submit", function (event) {
    event.preventDefault();
    var text = say.value.trim();
    if (!text || sending || !token || !session) return;
    // Behind those that still wait: what was written first is said first.
    if (outOfReach || outboxItems.length > 0) {
      if (outboxItems.length >= MAX_OUTBOX) {
        trouble("There is room for " + MAX_OUTBOX + " waiting messages, and it is full. This one stays in the box.");
        return;
      }
      keepForLater(text);
      drainOutbox();
      return;
    }
    sending = true;
    syncComposer();
    var id = messageId();
    post("/say", { text: text, id: id }, true, "at-once")
      .then(function (result) {
        if (refused(result.status, result.data)) {
          // Signed out, unpaired, or nothing set yet: what was typed stays in its box.
        } else if (result.status === 202) {
          emptyBox(text);
          toEnd();
        } else if (result.status >= 500) {
          keepForLater(text, id);
          drainLater();
        } else {
          trouble(result.data.error || "That did not reach her. Try again.");
        }
      })
      .catch(function () { keepForLater(text, id); drainLater(); })
      .then(function () { sending = false; syncComposer(); });
  });

  function stopHer(note) {
    return post("/stop", {}, true)
      .then(function (result) {
        if (refused(result.status, result.data) || !note) return;
        note.textContent = result.status < 300 ? "She stopped." : result.data.error || "That did not work. Try again.";
      })
      .catch(function () { if (note) note.textContent = NO_ANSWER; });
  }
  stop.addEventListener("click", function () { stopHer(null); });
  byId("work-stop").addEventListener("click", function () { stopHer(byId("work-stop-note")); });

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
  function openSettings() {
    byId("sheet-device").textContent = (myName || "This phone") + ", connected to " + location.host + ".";
    appNote.textContent = "";
    byId("work-stop-note").textContent = "";
    calmForget();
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
    companionSettingsOpen.hidden = !(app && typeof app.openCompanionSettings === "function");
    companionAppSection.hidden = companionSettingsOpen.hidden;
    companionOfflineOpen.hidden = !(app && typeof app.openOfflineMode === "function");
    companionPttOpen.hidden = !(app && typeof app.openNativePtt === "function");
    offerApp();
    openSheet(sheet);
    byId("sheet-body").scrollTop = 0;
  }
  menuOpen.addEventListener("click", openSettings);
  companionSettingsOpen.addEventListener("click", function () {
    closeSheet(sheet);
    try { app.openCompanionSettings(); } catch (e) { /* the page goes on as it is */ }
  });
  companionOfflineOpen.addEventListener("click", function () {
    closeSheet(sheet);
    try { app.openOfflineMode(); } catch (e) { /* the page goes on as it is */ }
  });
  companionPttOpen.addEventListener("click", function () {
    closeSheet(sheet);
    try { app.openNativePtt(); } catch (e) { /* the page goes on as it is */ }
  });
  alertsSwitch.addEventListener("change", function () {
    if (!canPollAlerts() || !token) {
      alertsSwitch.checked = false;
      return;
    }
    try {
      app.setAlertPolling(Boolean(alertsSwitch.checked), alertsSwitch.checked ? token : "");
      alertsNote.textContent = alertsSwitch.checked
        ? "On. This phone tells you, also when the app is closed."
        : "Off.";
    } catch (e) {
      alertsSwitch.checked = false;
      alertsNote.textContent = "This phone could not turn it on.";
    }
  });
  byId("sheet-close").addEventListener("click", function () { closeSheet(sheet); });
  byId("app-hint-open").addEventListener("click", openSettings);
  function appLater() {
    appHintAway = true;
    keep(APP_KEY, "later");
    offerApp();
  }
  byId("app-hint-later").addEventListener("click", appLater);
  byId("app-later").addEventListener("click", function () { appLater(); getApp.hidden = true; });

  // Asked twice, because it cannot be taken back from here.
  function calmForget() {
    forget.dataset.sure = "";
    forgetWords.textContent = "Unpair this phone";
    forgetNote.textContent = "";
  }
  forget.addEventListener("click", function () {
    if (forget.dataset.sure !== "yes") {
      forget.dataset.sure = "yes";
      forgetWords.textContent = "Tap again to unpair";
      forgetNote.textContent = "Messages that still wait are deleted with it. Your PC keeps this phone in its list until you remove it there, under Phone & devices.";
      return;
    }
    clearOutbox();
    unpaired("This phone is unpaired. Your PC still lists it until you remove it there.");
  });

  byId("app-download").addEventListener("click", function () {
    appNote.textContent = "";
    post("/app-pass", {}, true)
      .then(function (result) {
        if (refused(result.status, result.data)) return;
        if (result.status !== 200 || !result.data.path) {
          appNote.textContent = result.data.error || "The app could not be fetched. Try again.";
          return;
        }
        appNote.textContent = "Downloading. Open the file when it is done. Your phone asks once whether this browser may install apps.";
        location.href = String(result.data.path);
      })
      .catch(function () { appNote.textContent = NO_ANSWER; });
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
        appNote.textContent = "The app takes over the connection, and this page is not needed any more. Not installed yet? Do step 1 first. ";
        appNote.appendChild(tap);
        location.href = target;
      })
      .catch(function () { appNote.textContent = NO_ANSWER; });
  });

  document.addEventListener("visibilitychange", function () {
    if (document.hidden) leftWhileTalking();
    // A phone puts a sleeping page's connection down; pick it up again when looked at.
    // Nobody noticed that it was gone when the phone slept too: long silence says so.
    if (!document.hidden && token && session && (outOfReach ||
      (eventsState === "live" && Date.now() - heardAt > QUIET_MS))) {
      manualReconnect();
    }
    // Back in front after the app locked: the same as the app saying so itself.
    if (!document.hidden) window.aiChanShown();
    // A question that came while nobody was looking is new to whoever looks now.
    if (!document.hidden) restCards();
    syncAvatarLoop();
  });
  // The keyboard coming up makes the page shorter: keep the newest message in view.
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", function () { if (stick) toEnd(); });
  }

  loadOutbox();
  renderOutbox();
  clearMeshStatus();
  syncComposer();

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
        else { show("pair"); problem.textContent = "This link does not work any more. Connect with a code from your PC."; }
      });
  } else if (token) { enter(""); } else { show("pair"); }

  if (document.head) {
    [
      ["manifest", "/manifest.webmanifest"],
      ["apple-touch-icon", "/apple-touch-icon.png"]
    ].forEach(function (pair) {
      var el = document.createElement("link");
      el.setAttribute("rel", pair[0]);
      el.setAttribute("href", pair[1]);
      document.head.appendChild(el);
    });
  }
  if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1")) {
    if (navigator.serviceWorker && typeof navigator.serviceWorker.addEventListener === "function") {
      navigator.serviceWorker.addEventListener("message", function (ev) {
        var data = ev && ev.data;
        if (data && data.type === "astra-offline-shell") {
          if (talkView.hidden) showOfflineShellBanner();
        }
      });
    }
    if (navigator.serviceWorker && typeof navigator.serviceWorker.register === "function") {
      navigator.serviceWorker.register("/sw.js").catch(function () {});
    }
    // With a service worker the page opens from its store as well when the PC is off.
    if (navigator.serviceWorker && navigator.serviceWorker.controller && !token) tellIfAway();
  }
  if (isBrowserOffline()) {
    showOfflineShellBanner();
  }
})();`;
