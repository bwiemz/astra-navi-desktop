/** Sheets over the talk, the one strip above the message box, and the column of a wide window. */
export const STATION_SCRIPT_SHEETS = String.raw`  // ----- sheets -----
  // The browser keeps the focus inside an open dialog and closes it with Escape. While at
  // least one is open there is one entry more in the history, so that "back" closes the
  // sheet on top and does not leave the page.
  var openSheets = [];
  var whenClosed = {};     // what else is to be done when a sheet closes, by its id
  var backEntry = false;   // that entry is there
  var leaving = false;     // the page itself is on its way back over that entry
  var canGoBack = typeof history !== "undefined" && typeof history.pushState === "function" &&
    typeof history.back === "function" && typeof window.addEventListener === "function";

  function wantBackEntry() {
    if (!canGoBack || backEntry || leaving) return;
    try { history.pushState({ astra: "sheet" }, ""); backEntry = true; } catch (e) { /* back leaves the page */ }
  }
  function dropBackEntry() {
    if (!backEntry) return;
    setTimeout(function () {
      if (!backEntry || leaving || openSheets.length > 0) return;
      backEntry = false;
      leaving = true;
      history.back();
    }, 0);
  }
  if (canGoBack) {
    window.addEventListener("popstate", function () {
      if (leaving) {
        leaving = false;
        if (openSheets.length > 0) wantBackEntry();
        return;
      }
      if (!backEntry) return;
      backEntry = false;
      if (openSheets.length > 0) closeSheet(openSheets[openSheets.length - 1]);
      if (openSheets.length > 0) wantBackEntry();
    });
  }

  function openSheet(box, first) {
    if (box.open) return;
    if (typeof box.showModal === "function") box.showModal(); else box.setAttribute("open", "");
    // Closed a moment ago by the browser itself, which has not said so yet: still one entry.
    var at = openSheets.indexOf(box);
    if (at !== -1) openSheets.splice(at, 1);
    openSheets.push(box);
    wantBackEntry();
    var focus = first || (box.querySelector ? box.querySelector("h2") : null);
    if (focus && typeof focus.focus === "function") focus.focus({ preventScroll: true });
  }

  function sheetClosed(box) {
    var at = openSheets.indexOf(box);
    if (at === -1) return;
    openSheets.splice(at, 1);
    if (openSheets.length === 0) dropBackEntry();
    if (whenClosed[box.id]) whenClosed[box.id]();
    if (box !== askSheet) {
      placeAsks(false);
      // A question that lay under it can be seen only from now on.
      if (shownCard !== null) { syncAsks(); restAsk(); }
    }
    keepFocus(document.activeElement === body);
  }

  // What had the focus may be gone now: a line that has done its part, a button in it. A
  // keyboard or a screen reader then goes on from the talk, not from the top of the page.
  function keepFocus(lost) {
    if (talkView.hidden || openSheets.length > 0) return;
    var at = document.activeElement;
    if (lost || (at && at.closest && at.closest("[hidden]"))) scroller.focus({ preventScroll: true });
  }

  function closeSheet(box) {
    if (!box.open) return;
    if (typeof box.close === "function") box.close(); else box.removeAttribute("open");
    sheetClosed(box);
  }

  function closeSheets() {
    openSheets.slice().reverse().forEach(closeSheet);
  }

  [
    "sheet", "ask-sheet", "camera-sheet", "stepup-sheet", "task-sheet", "handoff-sheet", "more-sheet",
    "her-sheet", "away-sheet", "pc-sheet", "privacy-sheet", "about-sheet", "watch-sheet", "ar-overlay"
  ].forEach(function (id) {
    var box = byId(id);
    // The browser tells of a closing later than it happens. By then the sheet may be open
    // again, and that one is not closed.
    box.addEventListener("close", function () { if (!box.open) sheetClosed(box); });
    box.addEventListener("click", function (event) {
      var button = event.target && event.target.closest ? event.target.closest("[data-close]") : null;
      if (button) { closeSheet(box); return; }
      // A tap on the dimmed page behind the sheet closes it. One on the sheet's own edge
      // or padding lands on the same element, so where it fell is what tells them apart.
      if (event.target !== box) return;
      var edge = box.getBoundingClientRect();
      var inside = event.clientX >= edge.left && event.clientX <= edge.right &&
        event.clientY >= edge.top && event.clientY <= edge.bottom;
      if (!inside) closeSheet(box);
    });
  });
  document.addEventListener("click", function (event) {
    var button = event.target && event.target.closest ? event.target.closest("[data-about]") : null;
    if (button) openSheet(byId("about-sheet"));
  });
  [
    ["away-open", "away-sheet"], ["privacy-open", "privacy-sheet"], ["tasks-open", "task-sheet"],
    ["her-tasks", "task-sheet"], ["task-open", "task-sheet"], ["beside-task", "task-sheet"],
    ["camera-open", "camera-sheet"], ["handoff-open", "handoff-sheet"], ["her-open", "her-sheet"]
  ].forEach(function (pair) {
    byId(pair[0]).addEventListener("click", function () { openSheet(byId(pair[1])); });
  });
  byId("her-open").addEventListener("click", syncHer);
  whenClosed["her-sheet"] = function () { syncHer(); };

  // ----- the strip above the message box: at most one, the most urgent -----
  var appHintAway = false;
  function syncStrip() {
    var running = runningTask();
    var asking = waitingCards();
    var wanted =
      asking.length > 0 || atPc ? "ask" :
      Object.keys(cameraCards).length > 0 ? "camera" :
      outOfReach ? "offline" :
      watches && watches.waiting.length > 0 ? "watch" :
      pendingHandoff ? "handoff" :
      running ? "task" :
      appWanted() && !appHintAway && stored(APP_KEY) !== "later" ? "app" : "";
    if (wide && (wanted === "task" || (wanted === "ask" && asking.length > 0))) wanted = "";
    var title = byId("ask-strip-title"), under = byId("ask-strip-sub");
    if (wanted === "ask") {
      var card = asking.length > 0 ? cards[asking[0]] : null;
      var here = Boolean(card) && !card.pcOnly;
      setWords(title, here ? WORDS.ask.waiting : WORDS.ask.answerAtPc);
      setWords(under, (card ? card.title : atPc) + (asking.length > 1 ? " (1 of " + asking.length + ")" : ""));
      byId("ask-open").hidden = !card;
      byId("ask-open").textContent = here ? "Answer" : "Show";
    } else {
      setWords(title, "");
    }
    if (running) {
      setWords(byId("task-strip-title"), running.title);
      setWords(byId("task-strip-sub"), running.words);
    }
    if (wanted === "watch") setWords(byId("watch-strip-title"), watches.waiting[0].name + " wants to talk to her");
    byId("watch-strip").hidden = wanted !== "watch";
    byId("ask-strip").hidden = wanted !== "ask";
    byId("camera-strip").hidden = wanted !== "camera";
    offline.hidden = wanted !== "offline";
    handoffBanner.hidden = wanted !== "handoff";
    byId("task-strip").hidden = wanted !== "task";
    appHint.hidden = wanted !== "app";
    syncBeside(running);
    syncWho();
    syncPending();
    if (stick) toEnd();
    keepFocus(false);
  }
  function setWords(element, words) {
    if (element.textContent !== words) element.textContent = words;
  }

  // ----- a wide window: her question and the running tasks stand beside the talk -----
  var wideQuery = typeof window.matchMedia === "function" ? window.matchMedia("(min-width: 900px)") : null;
  var wide = Boolean(wideQuery && wideQuery.matches);
  var beside = byId("beside"), besideTasks = byId("beside-tasks");
  var asksBeside = false;   // her question stands there now, and not in its own sheet
  function syncBeside(running) {
    besideTasks.hidden = !running;
    if (running) {
      setWords(byId("beside-task-title"), running.title);
      setWords(byId("beside-task-sub"), running.words);
    }
    var something = wide && (Boolean(running) || (asksBeside && !asks.hidden));
    beside.hidden = !something;
    talkView.classList.toggle("app-wide", something);
  }
  function covered() {
    return openSheets.some(function (box) { return box !== askSheet; });
  }
  // In a wide window her question stands beside the talk. While another sheet lies over
  // both, a new one comes on top of that as it does on a phone, and moves over afterwards.
  function placeAsks(isNew) {
    if (!wide) asksBeside = false;
    else if (!covered()) asksBeside = true;
    else if (isNew) asksBeside = false;
    var place = asksBeside ? byId("beside-ask") : askSheet;
    if (asks.parentNode !== place) place.appendChild(asks);
    // Beside the talk nothing takes the focus there, so it is read out instead.
    asks.setAttribute("aria-live", asksBeside ? "assertive" : "off");
  }
  if (wideQuery && typeof wideQuery.addEventListener === "function") {
    wideQuery.addEventListener("change", function () {
      wide = wideQuery.matches;
      syncAsks();
      restAsk();
    });
  }
  placeAsks(false);

  // ----- how the PC is doing, in words -----
  var pcFacts = byId("pc-facts"), pcNote = byId("pc-note");
  function pcFact(name, words, tone) {
    var row = piece("div", tone || "", "");
    row.appendChild(icon(tone === "is-care" ? "warn" : "check"));
    row.appendChild(piece("dt", "", name));
    row.appendChild(piece("dd", "", words));
    pcFacts.appendChild(row);
  }
  function forHowLong(ms) {
    var minutes = Math.max(1, Math.round(Number(ms) / 60000));
    if (minutes < 60) return minutes + (minutes === 1 ? " minute" : " minutes");
    var hours = Math.round(minutes / 60);
    if (hours < 48) return hours + (hours === 1 ? " hour" : " hours");
    return Math.round(hours / 24) + " days";
  }
  function showPc(state) {
    pcFacts.textContent = "";
    pcFact("Astra", "She has been awake for " + forHowLong(state.uptimeMs) + ".");
    if (state.safeMode) pcFact("Safe mode", "She started with the basics only, because something went wrong before.", "is-care");
    var brain = state.brain;
    if (brain) {
      pcFact("Her brain", brain.loaded ? "Awake and ready."
        : brain.onDisk ? "Asleep. It wakes up when you write to her."
        : "Not on this PC yet.", brain.loaded || brain.onDisk ? "" : "is-care");
    }
    pcFact("Internet", state.offline === "offline_reduced"
      ? "Not there, or turned off for her. She goes on with what is on your PC."
      : "She can use it when you ask her to.");
    var tasks = Number(state.activeTasks) || 0;
    pcFact(WORDS.ask.runningTasks, tasks === 0 ? "None" : String(tasks));
    if (state.handsOff) pcFact("Paused", "Everything she does by herself is paused on the PC.", "is-care");
  }
  byId("pc-open").addEventListener("click", function () {
    pcFacts.textContent = "";
    pcNote.textContent = "Asking your PC";
    openSheet(byId("pc-sheet"));
    post("/api/command", { command: "status", args: {} }, true)
      .then(function (result) {
        if (refused(result.status, result.data)) return;
        var state = result.data && result.data.result;
        if (result.status !== 200 && result.status !== 202 || !state) {
          pcNote.textContent = (result.data && result.data.error) || NO_ANSWER;
          return;
        }
        pcNote.textContent = "";
        showPc(state);
      })
      .catch(function () { pcNote.textContent = NO_ANSWER; });
  });
`;
