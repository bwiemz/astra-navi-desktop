/** The talk itself: what was said and when, what waits, what went wrong, and her state. */
export const STATION_SCRIPT_THREAD = String.raw`  // ----- the talk -----
  function nearEnd() {
    return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 90;
  }
  function toEnd() {
    // Before the first word there is nothing further down to go to: she is seen first.
    scroller.scrollTop = start.hidden ? scroller.scrollHeight : 0;
    stick = true;
    jump.hidden = true;
  }
  function arrived() {
    if (stick) toEnd(); else jump.hidden = false;
  }
  scroller.addEventListener("scroll", function () {
    stick = nearEnd();
    if (stick) jump.hidden = true;
    topbar.classList.toggle("scrolled", scroller.scrollTop > 4);
  }, { passive: true });
  jump.addEventListener("click", function () {
    toEnd();
    if (typeof scroller.focus === "function") scroller.focus({ preventScroll: true });
  });

  function two(number) { return number < 10 ? "0" + number : String(number); }
  function clock(date) { return two(date.getHours()) + ":" + two(date.getMinutes()); }
  function dayKey(date) { return date.getFullYear() + "-" + date.getMonth() + "-" + date.getDate(); }
  function dayName(date) {
    var today = new Date();
    var yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
    if (dayKey(date) === dayKey(today)) return "Today";
    if (dayKey(date) === dayKey(yesterday)) return "Yesterday";
    try {
      return date.toLocaleDateString("en", { weekday: "long", day: "numeric", month: "long" });
    } catch (e) { return date.toDateString(); }
  }

  // The time stands between messages, and only when more than a quarter of an hour went by.
  var PAUSE_MS = 15 * 60000;
  var lastSaidAt = 0;
  function sayWhen(date) {
    var newDay = lastSaidAt === 0 || dayKey(date) !== dayKey(new Date(lastSaidAt));
    if (newDay || date.getTime() - lastSaidAt > PAUSE_MS) {
      thread.appendChild(piece("li", "when", (newDay ? dayName(date) + " " : "") + clock(date)));
    }
    lastSaidAt = date.getTime();
  }

  function trim() {
    while (thread.children.length > MAX_ITEMS) thread.removeChild(thread.children[0]);
    start.hidden = thread.children.length > 0 || outboxItems.length > 0;
    talkView.classList.toggle("sky", !start.hidden);
    syncHer();
  }

  // Three dots while she has not said a word yet. What exactly she does is in the header.
  var pending = document.createElement("li");
  pending.className = "hers";
  pending.setAttribute("aria-hidden", "true");
  var dots = piece("div", "pending", "");
  for (var dot = 0; dot < 3; dot += 1) dots.appendChild(document.createElement("i"));
  pending.appendChild(dots);
  function syncPending() {
    var wanted = replying && !bubble && !outOfReach && !waitingForUser();
    var there = pending.parentNode === thread;
    if (wanted === there && (!there || thread.lastChild === pending)) return;
    if (there) thread.removeChild(pending);
    if (wanted) thread.appendChild(pending);
  }

  // kind: "me", "hers" (a reply), "told" (she spoke first) or "trouble".
  function add(kind, text, options) {
    var how = options || {};
    var date = how.when && !isNaN(how.when.getTime()) ? how.when : new Date();
    if (kind === "me" || kind === "told") sayWhen(date);
    var item = document.createElement("li");
    var words;
    if (kind === "me") {
      item.className = "me";
      if (how.from) item.appendChild(piece("span", "from", how.from));
      words = piece("span", "", text);
      item.appendChild(words);
    } else if (kind === "trouble") {
      item.className = "hers trouble";
      words = piece("p", "", text);
      item.appendChild(words);
      if (how.button) {
        var row = piece("div", "actions", "");
        var act = piece("button", "btn", how.button);
        act.type = "button";
        act.addEventListener("click", function () { how.run(item); });
        row.appendChild(act);
        item.appendChild(row);
      }
    } else {
      item.className = kind === "told" ? "hers told" : "hers";
      if (kind === "told") item.appendChild(icon("bell"));
      words = piece("div", "rich", "");
      writeRich(words, text);
      item.appendChild(words);
    }
    thread.appendChild(item);
    trim();
    syncPending();
    arrived();
    return words;
  }

  function trouble(words, button, run) {
    add("trouble", String(words), button ? { button: button, run: run } : null);
  }

  function addSaid(text, from, when) {
    add("me", text, { from: !from || from === myName ? "" : from, when: when });
  }

  // ----- what can be done with her latest reply -----
  var lastReply = "";
  var replyTools = piece("div", "reply-actions", "");
  (function () {
    function tool(name, words, run) {
      var made = document.createElement("button");
      made.type = "button";
      made.className = "icon-btn";
      made.setAttribute("aria-label", words);
      made.appendChild(icon(name));
      made.addEventListener("click", run);
      replyTools.appendChild(made);
      return made;
    }
    var copy = tool("copy", "Copy this reply", function () {
      copyText(lastReply, function (copied) {
        tell(copied ? "Copied" : "Could not copy");
        copy.textContent = "";
        copy.appendChild(icon(copied ? "check" : "warn"));
        setTimeout(function () { copy.textContent = ""; copy.appendChild(icon("copy")); }, 2000);
      });
    });
    tool("dots", "More for this reply", function () { openSheet(byId("more-sheet")); });
  })();
  function offerReplyTools(words, text) {
    lastReply = text;
    if (replyTools.parentNode) replyTools.parentNode.removeChild(replyTools);
    if (words && text.trim()) words.parentNode.appendChild(replyTools);
  }
  byId("more-share-row").hidden = typeof navigator.share !== "function";
  byId("more-share").addEventListener("click", function () {
    closeSheet(byId("more-sheet"));
    navigator.share({ text: lastReply }).catch(function () { /* nothing was chosen */ });
  });
  byId("more-traces").addEventListener("click", function () {
    closeSheet(byId("more-sheet"));
    openSettings();
    byId("advanced").open = true;
    traceDrawer.open = true;
    loadTraces();
    if (typeof traceDrawer.scrollIntoView === "function") traceDrawer.scrollIntoView();
  });

  // ----- her reply, as it is written -----
  var drawing = 0;
  function drawReply() {
    drawing = 0;
    if (!bubble) return;
    writeRich(bubble, written);
    arrived();
  }
  // At most once for each picture of the screen, however fast the words come.
  function drawSoon() {
    if (drawing) return;
    if (document.hidden || typeof window.requestAnimationFrame !== "function") { drawReply(); return; }
    drawing = window.requestAnimationFrame(drawReply);
  }
  function endReply() {
    if (drawing) { window.cancelAnimationFrame(drawing); drawReply(); }
    if (bubble) offerReplyTools(bubble, written);
    bubble = null;
  }

  // ----- what she is doing, and how she is -----
  function setActivity(kind, words) {
    activity.dataset.kind = kind;
    activity.dataset.words = words;
    syncWho();
    syncHerStatus();
  }

  function setThinking(on) {
    replying = on;
    body.classList.toggle("thinking", on);
    thread.setAttribute("aria-busy", on ? "true" : "false");
    avatarState.thinking = Boolean(on);
    syncPending();
    setActivity(on ? "thinking" : "", on ? "Thinking" : "");
    syncComposer();
    if (on) arrived();
  }

  function setMood(name, postureName, postureHint) {
    if (!Object.prototype.hasOwnProperty.call(MOOD_POSTURES, name)) return;
    mood.dataset.mood = name;
    avatarState.mood = name;
    avatarState.expression = name === "neutral" ? "calm" : name;
    var usual = MOOD_POSTURES[name];
    var hint = postureHint && typeof postureHint === "object" ? postureHint : null;
    avatarState.posture = hint && postureName ? String(postureName) : usual.name;
    avatarState.headTiltDeg = hint ? Number(hint.headTiltDeg) || 0 : usual.tilt;
    avatarState.energyScale = hint ? Number(hint.energyScale) || 1 : usual.energy;
    pocketStage.dataset.mood = name;
    pocketStage.dataset.expression = avatarState.expression;
    pocketStage.dataset.posture = avatarState.posture;
    syncWho();
  }

  // One round button: talk to her, send, or stop.
  function syncComposer() {
    var typed = say.value.trim() !== "";
    var rounds = [send, stop, voiceInterrupt, voiceHold];
    var held = rounds.indexOf(document.activeElement) !== -1;
    var which = typed ? "send" : replying ? "stop" : voiceSpeaking ? "interrupt" :
      outOfReach || !canTalk() ? "send" : "talk";
    send.hidden = which !== "send";
    stop.hidden = which !== "stop";
    voiceInterrupt.hidden = which !== "interrupt";
    voiceHold.hidden = which !== "talk";
    send.disabled = sending;
    send.setAttribute("aria-disabled", typed ? "false" : "true");
    // The button that was just pressed is gone: the one in its place takes the focus.
    if (held) rounds.forEach(function (button) { if (!button.hidden) button.focus(); });
    say.setAttribute("placeholder", outOfReach ? "Write now, send later" : "Message Astra");
  }
`;
