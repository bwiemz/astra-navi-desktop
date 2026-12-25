/** Offline outbox queue, voice capture/streaming, composer events, device wiring, and service worker bootstrap. */
export const STATION_SCRIPT_VOICE_AND_OUTBOX = String.raw`  // ----- offline queue & voice notes -----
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
              if (msg.replySampleRate > 0) voiceReplyRate = msg.replySampleRate;
            } else if (msg.type === "lane" && msg.lane === "cpu_fast") {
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
    if (typeof voiceHold.setAttribute === "function") {
      voiceHold.setAttribute("aria-label", "Hold to talk");
      voiceHold.setAttribute("aria-pressed", "false");
    }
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
    if (typeof voiceHold.setAttribute === "function") {
      voiceHold.setAttribute("aria-label", "Release to send");
      voiceHold.setAttribute("aria-pressed", "true");
    }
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
  voiceHold.addEventListener("pointerdown", messageComing);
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
    var hasCompanionSettings = Boolean(app && typeof app.openCompanionSettings === "function");
    var hasCompanionOffline = Boolean(app && typeof app.openOfflineMode === "function");
    var hasCompanionPtt = Boolean(app && typeof app.openNativePtt === "function");
    if (companionSettingsOpen) companionSettingsOpen.hidden = !hasCompanionSettings;
    if (companionOfflineOpen) companionOfflineOpen.hidden = !hasCompanionOffline;
    if (companionPttOpen) companionPttOpen.hidden = !hasCompanionPtt;
    if (companionAppSection) {
      companionAppSection.hidden = !(hasCompanionSettings || hasCompanionOffline || hasCompanionPtt);
    }
    offerApp();
    if (sheet.showModal) sheet.showModal(); else sheet.setAttribute("open", "");
  });
  if (companionSettingsOpen) {
    companionSettingsOpen.addEventListener("click", function () {
      if (sheet && typeof sheet.close === "function") sheet.close();
      try { if (app && typeof app.openCompanionSettings === "function") app.openCompanionSettings(); } catch (e) { /* ignore */ }
    });
  }
  if (companionOfflineOpen) {
    companionOfflineOpen.addEventListener("click", function () {
      if (sheet && typeof sheet.close === "function") sheet.close();
      try { if (app && typeof app.openOfflineMode === "function") app.openOfflineMode(); } catch (e) { /* ignore */ }
    });
  }
  if (companionPttOpen) {
    companionPttOpen.addEventListener("click", function () {
      if (sheet && typeof sheet.close === "function") sheet.close();
      try { if (app && typeof app.openNativePtt === "function") app.openNativePtt(); } catch (e) { /* ignore */ }
    });
  }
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
})();`;
