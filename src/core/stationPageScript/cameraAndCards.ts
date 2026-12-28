/** Her questions with their lock and guard, and the photos the PC asks this phone for. */
export const STATION_SCRIPT_CAMERA_AND_CARDS = String.raw`  // ----- her questions -----
  // Everything on a question is put there as text. Nothing answers one but its two buttons:
  // not Enter in the message box, not signing in, not a tap elsewhere, not "back".

  // A question that has only just appeared cannot be answered yet: a finger already on its
  // way to something else (the arrow, the question before) must not land on "Allow once".
  // For "Allow once" the same time counts again from the moment its end could be read.
  var CARD_WAKES_MS = 800;
  var shownCard = null;   // the id of the one on the screen; there is only ever one
  var askAway = false;    // put away with "Later": the strip stays, nothing is answered

  // The questions still waiting for the user, oldest first. One that only the PC may
  // answer has done its part once it was read.
  function waitingCards() {
    return cardOrder.filter(function (id) { return !cards[id].done && !cards[id].known; });
  }
  function waitingForUser() { return Boolean(atPc) || waitingCards().length > 0; }

  // Another sheet over it is as good as another page over it.
  function asksOnScreen() {
    if (shownCard === null || document.hidden || talkView.hidden) return false;
    return asksBeside ? openSheets.length === 0
      : askSheet.open && openSheets[openSheets.length - 1] === askSheet;
  }

  // Starts the time a question cannot be answered in. Reading it to the end is not undone.
  function restCard(card) {
    card.shownAt = Date.now();
    if (card.read) card.readAt = card.shownAt;
    lookAt(card);
  }

  function restAsk() { if (asksOnScreen()) restCard(cards[shownCard]); }

  function restCards() {
    restAsk();
    restCameraCards();
  }

  // "Allow once" works only after the end of the command has been on the screen.
  function lookAt(card) {
    if (card.pcOnly || cards[shownCard] !== card || !asksOnScreen()) return;
    var view = asksBeside ? beside : card.view;
    card.root.dataset.scrolled = view.scrollTop > 0 ? "yes" : "no";
    if (card.read || !(view.clientHeight > 0)) return;
    var seen = window.visualViewport;
    var edge = Math.min(
      view.getBoundingClientRect().bottom,
      window.innerHeight || Infinity,
      seen ? seen.offsetTop + seen.height : Infinity
    );
    if (card.end.getBoundingClientRect().bottom > edge + 1) return;
    card.read = true;
    card.readAt = Date.now();
    card.root.dataset.read = "yes";
    card.allow.setAttribute("aria-disabled", "false");
  }
  function lookAgain() { if (shownCard !== null) lookAt(cards[shownCard]); }
  beside.addEventListener("scroll", lookAgain, { passive: true });
  askSheet.addEventListener("animationend", lookAgain);
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", lookAgain);
    window.visualViewport.addEventListener("scroll", lookAgain);
  }
  var askWatch = typeof window.ResizeObserver === "function" ? new window.ResizeObserver(lookAgain) : null;

  // Puts the question that is next in front of the user, or takes the last one away.
  function syncAsks() {
    var waiting = waitingCards();
    if (waiting.length === 0) askAway = false;
    var next = shownCard !== null && cards[shownCard] ? shownCard : waiting.length > 0 ? waiting[0] : null;
    var changed = next !== shownCard;
    placeAsks(changed);
    if (changed || next === null) {
      asks.textContent = "";
      shownCard = next;
      if (next !== null) asks.appendChild(cards[next].root);
      asks.hidden = next === null;
      syncHer();
    }
    if (next !== null) setWords(cards[next].many, waiting.length > 1 ? "1 of " + waiting.length : "");
    if (asksBeside || next === null) { closeSheet(askSheet); askAway = false; }
    // Never over someone who is talking to her: it comes when they are done.
    else if (!askSheet.open && !askAway && !voiceRecording && !talkView.hidden) {
      openSheet(askSheet, cards[next].heading);
      changed = true;
    }
    syncStrip();
    if (next !== null && asksOnScreen() && (changed || !cards[next].shownAt)) greetCard(cards[next]);
  }

  function greetCard(card) {
    restCard(card);
    if (askWatch) askWatch.observe(card.view);
    if (!asksBeside && typeof card.heading.focus === "function") card.heading.focus({ preventScroll: true });
    if (navigator.vibrate) navigator.vibrate(60);
  }

  function showAsks() {
    askAway = false;
    openSheet(askSheet, cards[shownCard].heading);
    greetCard(cards[shownCard]);
  }

  whenClosed["ask-sheet"] = function () {
    if (waitingCards().length > 0) askAway = true;
    syncStrip();
  };
  byId("ask-open").addEventListener("click", function () { if (shownCard !== null) showAsks(); });

  // A new stream tells again which questions are open. One that was put away stays so, and
  // one that stood beside the talk does not come up over the sheet opened since.
  var awayBefore = {};
  function dropCards(again) {
    awayBefore = {};
    if (again && (askAway || (asksBeside && covered()))) waitingCards().forEach(function (id) { awayBefore[id] = true; });
    cards = {};
    cardOrder = [];
    atPc = null;
    syncAsks();
    dropCameraCards(again);
  }

  function removeCard(id) {
    if (!cards[id]) return;
    delete cards[id];
    cardOrder.splice(cardOrder.indexOf(id), 1);
    syncAsks();
  }

  // How much of what is written may be believed: the lines come from the PC's checker,
  // never from her.
  var FACT_ICONS = { touches: "folder", undo: "undo", sent: "home" };
  function factsList(facts) {
    var list = piece("dl", "facts", "");
    [["touches", WORDS.ask.touches], ["undo", WORDS.ask.undo], ["sent", WORDS.ask.sent]].forEach(function (one) {
      var fact = facts[one[0]];
      if (!fact) return;
      var row = piece("div", fact.tone && fact.tone !== "plain" ? "is-" + fact.tone : "", "");
      row.appendChild(icon(FACT_ICONS[one[0]]));
      row.appendChild(piece("dt", "", one[1]));
      row.appendChild(piece("dd", "", String(fact.text || "")));
      list.appendChild(row);
    });
    return list;
  }

  function button(name, words) {
    var made = piece("button", name, words);
    made.type = "button";
    return made;
  }

  // given: { id, under, title, facts, command, pcOnly, reason, send(allow), done: {yes, no} }
  function addCard(given) {
    var id = given.id;
    if (cards[id]) return;
    var facts = given.facts || {};
    var exact = facts.exact && facts.exact.text ? facts.exact : { label: WORDS.ask.exactCommand, text: given.command };
    var root = piece("article", "ask", "");
    root.dataset.id = id;
    var top = piece("header", given.pcOnly ? "ask-top no-later" : "ask-top", "");
    var face = piece("span", "portrait", "");
    face.dataset.state = "here";
    var drawn = document.createElement("canvas");
    drawn.width = drawn.height = 88;
    face.appendChild(drawn);
    top.appendChild(face);
    var label = piece("p", "", given.pcOnly ? WORDS.ask.waiting : WORDS.ask.heading);
    var many = piece("span", "meta many", "");
    label.appendChild(document.createTextNode(" "));
    label.appendChild(many);
    top.appendChild(label);
    var later = button("btn btn-plain", WORDS.act.later);
    if (!given.pcOnly) top.appendChild(later);
    root.appendChild(top);

    var view = piece("div", "ask-body", "");
    view.setAttribute("tabindex", "0");
    if (given.under) view.appendChild(piece("p", "sub", given.under));
    var heading = piece("h2", "", given.pcOnly ? WORDS.ask.answerAtPc : given.title);
    heading.setAttribute("tabindex", "-1");
    heading.id = "ask-title";
    root.setAttribute("aria-labelledby", "ask-title");
    view.appendChild(heading);
    if (given.pcOnly) {
      view.appendChild(piece("p", "ask-asked", given.title));
      view.appendChild(piece("p", "sub ask-why", given.reason));
    }
    if (given.facts) view.appendChild(factsList(facts));
    var box = piece("div", "exact", "");
    box.appendChild(piece("span", "exact-label", String(exact.label)));
    var pre = document.createElement("pre");
    wordsInto(pre, String(exact.text));
    // What the app has to say about it comes before it, as in every other window.
    (Array.isArray(facts.warnings) ? facts.warnings : []).forEach(function (words) {
      view.appendChild(piece("p", "ask-warnings", String(words)));
    });
    // What the app's own rules said stands apart from what she wrote.
    (Array.isArray(facts.reasons) ? facts.reasons : []).forEach(function (words) {
      view.appendChild(piece("p", "ask-reason", String(words)));
    });
    box.appendChild(pre);
    view.appendChild(box);
    var end = pre;
    if (facts.herWords) {
      end = piece("p", "her-words", "She says: " + String(facts.herWords));
      view.appendChild(end);
    }
    end.setAttribute("data-end", "");
    root.appendChild(view);

    var answers = piece("footer", "ask-foot", "");
    var more = button("ask-more", "");
    more.appendChild(icon("down", "i-s"));
    more.appendChild(document.createTextNode(WORDS.ask.scrollToRead));
    var deny = button("btn", WORDS.act.dontAllow);
    var final = facts.undo && facts.undo.tone === "final";
    var allow = button(final ? "btn btn-final" : "btn btn-main", WORDS.act.allowOnce);
    allow.setAttribute("aria-disabled", "true");
    var known = button("btn btn-main wide", "All right");
    var note = piece("p", "sub wide ask-note", "");
    note.setAttribute("role", "status");
    if (given.pcOnly) {
      answers.appendChild(known);
    } else {
      root.dataset.read = "no";
      answers.appendChild(more);
      answers.appendChild(deny);
      answers.appendChild(allow);
      answers.appendChild(piece("p", "meta wide", WORDS.ask.nothingRuns));
    }
    answers.appendChild(note);
    root.appendChild(answers);

    var card = {
      root: root, face: face, drawn: drawn, heading: heading, view: view, end: end, many: many, note: note,
      allow: allow, deny: deny, answers: answers, later: later,
      title: given.title, pcOnly: Boolean(given.pcOnly), send: given.send, words: given.done,
      read: false, readAt: 0, shownAt: 0, busy: false, done: false, known: false
    };
    cards[id] = card;
    cardOrder.push(id);
    if (awayBefore[id]) askAway = true;
    view.addEventListener("scroll", lookAgain, { passive: true });
    more.addEventListener("click", function () {
      var by = view.clientHeight * 0.8;
      var on = asksBeside ? beside : view;
      if (typeof on.scrollBy === "function") on.scrollBy({ top: by, behavior: "smooth" });
    });
    later.addEventListener("click", function () { closeSheet(askSheet); });
    known.addEventListener("click", function () {
      if (Date.now() - card.shownAt < CARD_WAKES_MS) return;
      card.known = true;
      nextCard(id);
    });
    allow.addEventListener("click", function () {
      if (!card.read || Date.now() - card.readAt < CARD_WAKES_MS) return;
      answerCard(id, true);
    });
    deny.addEventListener("click", function () {
      if (Date.now() - card.shownAt < CARD_WAKES_MS) return;
      answerCard(id, false);
    });
    syncAsks();
  }

  // The question is dealt with: the next one takes its place, with its own time to wait.
  function nextCard(id) {
    if (shownCard === id) shownCard = null;
    if (cards[id] && cards[id].done) { removeCard(id); return; }
    syncAsks();
  }

  function answerCard(id, allow) {
    var card = cards[id];
    if (!card || card.pcOnly || card.busy || card.done || !card.shownAt) return;
    card.busy = true;
    card.note.textContent = "";
    card.allow.disabled = true;
    card.deny.disabled = true;
    // The question may be gone, or the page signed out, by the time the answer comes back.
    function still() { return cards[id] === card; }
    function again(words) {
      card.busy = false;
      card.allow.disabled = false;
      card.deny.disabled = false;
      card.note.textContent = words;
    }
    // Answered: the buttons go, and what was answered stands in their place for a moment.
    function settled(words, ms) {
      card.busy = false;
      card.done = true;
      card.answers.textContent = "";
      card.answers.appendChild(card.note);
      card.later.hidden = true;
      card.note.textContent = words;
      if (!asksBeside) card.heading.focus({ preventScroll: true });
      syncStrip();
      setTimeout(function () { if (still()) nextCard(id); }, ms);
    }
    card.send(allow)
      .then(function (result) {
        if (!still()) return;
        var data = result.data || {};
        if (result.status === 200) { settled(allow ? card.words.yes : card.words.no, 1600); return; }
        if (result.status === 409) { settled(data.error || "This was answered somewhere else already.", 4000); return; }
        if (result.status === 403 && data.error === "pc-only-approval") {
          card.known = true;
          settled(String(data.reason || WORDS.ask.onlyAtPc), 4000);
          return;
        }
        if (result.status === 401 && data.need === "fresh-biometric") {
          again("");
          refused(result.status, data, function () { answerCard(id, allow); });
          return;
        }
        // Signed out in the meantime: the sign-in screen, and the question is asked again
        // after it. Signing in answers nothing; only a tap on a button does.
        if (refused(result.status, data)) return;
        again(data.error || "That did not work. Try again.");
      })
      .catch(function () { if (still()) again(NO_ANSWER); });
  }

  // A mission's step that waits for a yes or a no.
  function showCard(given) {
    var id = String((given && given.id) || "");
    if (!/^[A-Za-z0-9_-]{16,40}$/.test(id)) return;
    var step = Number(given.step) || 0, steps = Number(given.steps) || 0;
    var facts = given.facts && typeof given.facts === "object" ? given.facts : null;
    var where = String(given.where || "this PC");
    addCard({
      id: id,
      under: String(given.mission || "A task") + (step && steps ? ", step " + step + " of " + steps : "") +
        (where === "this PC" || where === "here" ? "" : ", on " + where),
      title: String((facts && facts.title) || given.title || "A step"),
      facts: facts,
      command: String(given.command || ""),
      pcOnly: given.pcOnly === true || given.sensitive === true || given.missionResume === true ||
        Boolean(facts && facts.pcOnly),
      reason: String((facts && facts.pcOnlyReason) || WORDS.ask.onlyAtPc),
      send: function (allow) { return post("/approve", { id: id, allow: allow }, true); },
      done: { yes: "Allowed. She is carrying on.", no: "Not allowed. She stops at this step." }
    });
  }

  // A step went wrong, and she would like to try it another way.
  function showRecovery(given) {
    var id = String((given && given.proposalId) || "").trim();
    if (!id) return;
    var facts = given.facts && typeof given.facts === "object" ? given.facts : null;
    addCard({
      id: "recovery-" + id,
      under: (given.failedStepTitle ? "“" + String(given.failedStepTitle) + "”" : "A step") +
        " didn't work. She would like to try this instead:",
      title: String((facts && facts.title) || given.proposedStepTitle || "Another way"),
      facts: facts,
      command: String(given.proposedCommandPreview || ""),
      pcOnly: given.pcOnly === true || given.sensitive === true || Boolean(facts && facts.pcOnly),
      reason: String((facts && facts.pcOnlyReason) || WORDS.ask.onlyAtPc),
      send: function (allow) {
        return post("/api/mission/inbox/act", {
          action: "decide_recovery", proposalId: id, taskId: given.taskId || lastTaskId(), allow: allow
        }, true).then(function (result) {
          if (result.status === 200 && session && result.data.inbox) renderMissionInbox(result.data.inbox);
          return result;
        });
      },
      done: { yes: "Allowed. She tries it again.", no: "Not allowed. The task stays stopped." }
    });
  }

  // ----- a photo the PC would like -----
  var NOT_WANTED = "Your PC no longer waits for this photo.";
  function cameraPurposeLabel(purpose) {
    if (purpose === "document_scan") return "A photo of a document";
    if (purpose === "two_factor_qr") return "A photo of a QR code for signing in";
    return "One photo";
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

  // A new stream tells again which photos are wanted. One that is being taken or sent here
  // stays until the PC has said whether it still waits for it.
  function dropCameraCards(again) {
    var held = {};
    Object.keys(cameraCards).forEach(function (id) {
      var card = cameraCards[id];
      if (again && (card.busy || card.done || id === activeCameraCaptureId)) { held[id] = card; return; }
      clearTimeout(card.wake);
      if (card.root.parentNode === cameraAsks) cameraAsks.removeChild(card.root);
    });
    cameraCards = held;
    if (Object.keys(held).length > 0) {
      countCameraCards();
      loadPendingCameraRequests();
      return;
    }
    activeCameraCaptureId = null;
    cameraAsks.textContent = "";
    cameraAsks.hidden = true;
    closeSheet(byId("camera-sheet"));
    syncStrip();
  }

  // The photos that can still be taken. One that is settled only shows what became of it.
  function openPhotos() {
    return Object.keys(cameraCards).filter(function (id) { return !cameraCards[id].done; });
  }

  function countCameraCards() {
    if (Object.keys(cameraCards).length === 0) { dropCameraCards(); return; }
    var ids = openPhotos();
    if (ids.length > 0) setWords(byId("camera-strip-sub"), ids.length === 1
      ? cameraPurposeLabel(cameraCards[ids[0]].purpose)
      : ids.length + " photos");
    syncStrip();
  }

  function removeCameraCard(id) {
    var card = cameraCards[id];
    if (!card) return;
    delete cameraCards[id];
    clearTimeout(card.wake);
    if (activeCameraCaptureId === id) activeCameraCaptureId = null;
    if (card.root.parentNode === cameraAsks) cameraAsks.removeChild(card.root);
    countCameraCards();
  }

  // The PC waits for this photo no more. While this phone is still busy with it, what
  // became of it here is said first.
  function cameraOver(id) {
    var card = cameraCards[id];
    if (!card || card.done) return;
    if (card.busy) card.over = true; else removeCameraCard(id);
  }

  function settleCameraCard(id, words) {
    var card = cameraCards[id];
    if (!card || card.done) return;
    card.busy = false;
    card.done = true;
    card.row.hidden = true;
    card.note.textContent = words;
    countCameraCards();
    setTimeout(function () { if (cameraCards[id] === card) removeCameraCard(id); }, 4000);
  }

  function resetCameraCardBusy(id, words) {
    var card = cameraCards[id];
    if (!card || card.done) return;
    if (card.over) { settleCameraCard(id, NOT_WANTED); return; }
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
    card.note.textContent = "Sending it to your PC";
    var payload = {
      requestId: id,
      mimeType: mimeType,
      dataBase64: dataBase64
    };
    if (card.nonce) payload.nonce = card.nonce;
    post("/api/camera/upload", payload, true, "upload")
      .then(function (result) {
        if (cameraCards[id] !== card) return;
        if (refused(result.status, result.data)) return;
        if (result.status === 200) {
          settleCameraCard(id, "Sent. Your PC looks at it and keeps no copy.");
          return;
        }
        resetCameraCardBusy(id, result.data.error || "Your PC did not take the photo. Try again.");
      })
      .catch(function () {
        if (cameraCards[id] === card) resetCameraCardBusy(id, NO_ANSWER);
      });
  }

  function readCameraFileFallback(id, file) {
    if (typeof FileReader !== "function") {
      resetCameraCardBusy(id, "This browser cannot read the photo.");
      return;
    }
    var mime = String(file.type || "").toLowerCase();
    if (mime !== "image/jpeg" && mime !== "image/png") {
      resetCameraCardBusy(id, "Only JPEG or PNG photos can be sent.");
      return;
    }
    var readerObj = new FileReader();
    readerObj.onload = function () {
      var raw = String(readerObj.result || "");
      var comma = raw.indexOf(",");
      if (comma < 0) {
        resetCameraCardBusy(id, "The photo could not be read. Take it again.");
        return;
      }
      uploadCameraImage(id, mime, raw.slice(comma + 1));
    };
    readerObj.onerror = function () {
      resetCameraCardBusy(id, "The photo could not be read. Take it again.");
    };
    readerObj.readAsDataURL(file);
  }

  function encodeAndUploadCameraFile(id, file) {
    var card = cameraCards[id];
    if (!card || card.done) return;
    card.busy = true;
    card.take.disabled = true;
    card.decline.disabled = true;
    card.note.textContent = "Making it ready";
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
      card.note.textContent = "Opening the camera";
      try {
        app.requestCameraFrame(id, card.purpose, token);
      } catch (e) {
        resetCameraCardBusy(id, "The camera did not open. Try again.");
      }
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
          settleCameraCard(id, "All right. No photo was taken.");
          return;
        }
        resetCameraCardBusy(id, result.data.error || "That did not work. Try again.");
      })
      .catch(function () {
        if (cameraCards[id] === card) resetCameraCardBusy(id, NO_ANSWER);
      });
  }

  function showCameraCard(given) {
    var id = String((given && given.requestId) || "");
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(id) || cameraCards[id]) return;
    var purpose = String((given && given.purpose) || "snapshot");
    var facing = given && (given.facing === "front" || given.facing === "back") ? given.facing : "back";
    var nonce = given && typeof given.nonce === "string" ? given.nonce : "";
    var root = piece("article", "camera-ask", "");
    root.dataset.id = id;
    root.appendChild(piece("h3", "", cameraPurposeLabel(purpose)));
    root.appendChild(piece("p", "sub", "With the camera on the " + facing + ". It goes to your PC and nowhere else, and is not saved there unless you ask for it."));
    var row = piece("div", "actions", "");
    var decline = button("btn", "Not now");
    var take = button("btn btn-main", "Take the photo");
    decline.disabled = true;
    take.disabled = true;
    row.appendChild(decline);
    row.appendChild(take);
    root.appendChild(row);
    var note = piece("p", "note", "");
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
      over: false,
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
    // Whoever came here through the camera link of the PC wants exactly this.
    if (pendingCameraHash === id) {
      pendingCameraHash = null;
      openSheet(byId("camera-sheet"));
    }
    if (navigator.vibrate) navigator.vibrate([60, 40, 60]);
  }

  function loadPendingCameraRequests() {
    if (!token || !session) return;
    var asking = session;
    var before = Object.keys(cameraCards);
    ask("GET", "/api/camera/pending", null, true)
      .then(function (result) {
        if (session !== asking || refused(result.status, result.data)) return;
        if (result.status !== 200 || !Array.isArray(result.data.requests)) return;
        var open = result.data.requests.map(function (req) { return String((req && req.requestId) || ""); });
        before.forEach(function (id) { if (open.indexOf(id) === -1) cameraOver(id); });
        result.data.requests.forEach(function (req) { showCameraCard(req); });
      })
      .catch(function () { /* SSE delivers active requests too */ });
  }

  cameraFile.addEventListener("change", function () {
    var id = activeCameraCaptureId;
    activeCameraCaptureId = null;
    var files = cameraFile.files;
    var chosen = files && files[0] ? files[0] : null;
    if (!chosen || !session) return;
    if (!id || !cameraCards[id]) { trouble(NOT_WANTED); return; }
    encodeAndUploadCameraFile(id, chosen);
  });

  window.astraNaviCameraReady = window.aiChanCameraReady = function (reqId, mimeType, base64OrNull) {
    var id = String(reqId || activeCameraCaptureId || "");
    activeCameraCaptureId = null;
    if (!id || !cameraCards[id]) return;
    if (base64OrNull) {
      uploadCameraImage(id, String(mimeType || "image/jpeg"), String(base64OrNull));
      return;
    }
    settleCameraCard(id, "Sent. Your PC looks at it and keeps no copy.");
  };

  window.astraNaviCameraError = window.aiChanCameraError = function (msg) {
    var id = activeCameraCaptureId;
    activeCameraCaptureId = null;
    if (id && cameraCards[id]) {
      resetCameraCardBusy(id, String(msg || "The camera did not work. Try again."));
    } else if (msg) {
      trouble(msg);
    }
  };
`;
