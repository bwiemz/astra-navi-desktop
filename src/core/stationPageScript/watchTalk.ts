/** Letting a watch talk to her: which one asks, its code typed here, and taking it back. */
export const STATION_SCRIPT_WATCH_TALK = String.raw`  // ----- letting a watch talk to her -----
  // The PC says which watches ask and which may. The code is only on the watch's own
  // display, so that the one that is allowed is the one the user is looking at.
  var watches = { waiting: [], allowed: [] };
  var watchTimer = 0;
  var watchForm = byId("watch-form"), watchWhich = byId("watch-which"), watchWhichBox = byId("watch-which-box");
  var watchCode = byId("watch-code"), watchAllow = byId("watch-allow"), watchNote = byId("watch-note");
  var watchList = byId("watch-list"), watchSaid = byId("watch-said");
  // What the line under the list says of one watch: { id, may, seen }.
  var watchTold = null;

  function tellWatch(text, id, may) {
    watchSaid.textContent = text;
    watchTold = id ? { id: id, may: may, seen: mayTalk(id) === may } : null;
  }
  function mayTalk(id) {
    return watches.allowed.some(function (one) { return one.id === id; });
  }
  // The list may come after the answer that is told here. Once it has said the same, the line
  // goes as soon as it says otherwise.
  function checkTold() {
    if (!watchTold) return;
    if (mayTalk(watchTold.id) === watchTold.may) watchTold.seen = true;
    else if (watchTold.seen) tellWatch("");
  }

  function showWatches(message) {
    watches = { waiting: (message && message.waiting) || [], allowed: (message && message.allowed) || [] };
    clearTimeout(watchTimer);
    // Without the PC nobody knows how it stands.
    if (message) checkTold();
    else tellWatch("");
    if (watches.waiting.length > 0) {
      // The PC forgets a question by itself, without a word.
      watchTimer = setTimeout(function () {
        watches.waiting = [];
        drawWatches();
      }, 1000 * Math.max.apply(null, watches.waiting.map(function (one) { return Number(one.seconds) || 0; })));
    }
    drawWatches();
  }

  function drawWatches() {
    var asking = watches.waiting, may = watches.allowed;
    var was = watchWhich.value;
    var kept = asking.some(function (one) { return one.id === was; });
    if (!kept) watchCode.value = "";
    watchWhich.textContent = "";
    asking.forEach(function (one) {
      var choice = piece("option", "", one.name);
      choice.value = one.id;
      watchWhich.appendChild(choice);
    });
    watchWhich.value = kept ? was : asking.length > 0 ? asking[0].id : "";
    watchWhichBox.hidden = asking.length < 2;
    watchForm.hidden = asking.length === 0;
    byId("watch-how").hidden = asking.length > 0 || may.length > 0;
    nameWatch();
    watchList.textContent = "";
    may.forEach(function (one) {
      var row = piece("li", "watch-row", "");
      var words = piece("span", "row-words", one.name);
      words.appendChild(piece("span", "sub", "May talk to her"));
      var end = piece("button", "btn", "End");
      end.type = "button";
      end.setAttribute("aria-label", "End it for " + one.name);
      end.addEventListener("click", function () { endWatch(one, end); });
      row.appendChild(words);
      row.appendChild(end);
      watchList.appendChild(row);
    });
    byId("watch-group").hidden = !(onAndroid || asking.length > 0 || may.length > 0);
    setWords(byId("watch-sub"), asking.length > 0 ? "It is asking now" :
      may.length > 0 ? may.map(function (one) { return one.name; }).join(", ") + " may talk to her" :
      "Not allowed yet");
    syncStrip();
  }

  function watchName() {
    var found = watches.waiting.filter(function (one) { return one.id === watchWhich.value; })[0];
    return found ? found.name : "";
  }
  function nameWatch() {
    setWords(byId("watch-asks"), watchName() ? watchName() + " wants to talk to her" : "");
  }
  watchWhich.addEventListener("change", function () { watchCode.value = ""; nameWatch(); });

  function allowWatch() {
    var name = watchName();
    var given = { device: watchWhich.value, code: digitsIn(watchCode) };
    if (!given.device || watchAllow.disabled) return;
    watchNote.textContent = "";
    tellWatch("");
    if (given.code.length !== 4) {
      watchNote.textContent = "Type the four digits the watch shows.";
      return;
    }
    watchAllow.disabled = true;
    post("/api/watch/talk/allow", given, true)
      .then(function (result) {
        if (result.status === 200) {
          watchCode.value = "";
          tellWatch("Done. " + (result.data.name || name) + " can talk to her now.", given.device, true);
          return;
        }
        if (refused(result.status, result.data, allowWatch)) return;
        watchCode.value = "";
        watchNote.textContent = result.data.error || "That did not work. Try again.";
      })
      .catch(function () { watchNote.textContent = NO_ANSWER; })
      .then(function () { watchAllow.disabled = false; });
  }
  watchForm.addEventListener("submit", function (event) { event.preventDefault(); allowWatch(); });

  function endWatch(one, button) {
    button.disabled = true;
    tellWatch("");
    post("/api/watch/talk/end", { device: one.id }, true)
      .then(function (result) {
        if (result.status === 200) { tellWatch(one.name + " can't talk to her any more.", one.id, false); return; }
        button.disabled = false;
        if (refused(result.status, result.data)) return;
        tellWatch(result.data.error || "That did not work. Try again.");
      })
      .catch(function () { button.disabled = false; tellWatch(NO_ANSWER); });
  }

  ["watch-open", "watch-strip-open"].forEach(function (id) {
    byId(id).addEventListener("click", function () {
      watchNote.textContent = "";
      tellWatch("");
      openSheet(byId("watch-sheet"));
    });
  });
  showWatches(null);
`;
