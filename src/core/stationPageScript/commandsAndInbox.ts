/** Commands for the PC, her tasks, and what she did for a reply. */
export const STATION_SCRIPT_COMMANDS_AND_INBOX = String.raw`  // ----- commands for the PC (/api/command) -----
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
    if (commandNote) commandNote.textContent = "Running " + cmd;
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
            commandConfirmDigest.textContent = "Its mark: " + digest.slice(0, 12);
          }
          if (commandConfirmText) {
            commandConfirmText.textContent = "This runs on your PC: " + summary;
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
          if (commandNote) commandNote.textContent = "Nothing runs until you say so.";
          return;
        }
        clearCommandConfirm();
        if (result.status === 202 || result.status === 200) {
          if (commandNote) commandNote.textContent = cmd + ": done.";
          if (commandOutput) {
            var shown = result.data && result.data.result !== undefined ? result.data.result : result.data;
            commandOutput.textContent = JSON.stringify(shown, null, 2);
            commandOutput.hidden = false;
          }
          return;
        }
        if (commandNote) {
          commandNote.textContent = (result.data && result.data.error) || "That did not work. Try again.";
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
            if (commandNote) commandNote.textContent = "What it needs must be written as a JSON object.";
            return;
          }
          parsedArgs = parsed;
        } catch (e) {
          if (commandNote) commandNote.textContent = "What it needs is not valid JSON.";
          return;
        }
      }
      dispatchStationCommand(cmd, parsedArgs, null);
    });
  }

  if (commandConfirmCancel) {
    commandConfirmCancel.addEventListener("click", function () {
      clearCommandConfirm();
      if (commandNote) commandNote.textContent = "Not run.";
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

  // ----- her tasks -----
  function taskWords(state) {
    var known = WORDS.task[String(state || "")];
    return known ? known.name : "";
  }
  function lastTaskId() {
    return inboxState && inboxState.lastActionableTaskId ? String(inboxState.lastActionableTaskId) : undefined;
  }
  function isOpenState(state) { return state === "running" || state === "waiting_decision"; }
  function pinnedOpen() {
    return Boolean(pinned) && pinned.state !== "completed" && pinned.state !== "cancelled";
  }

  // The one task worth a line above the message box: the one of this phone, else the one
  // she is working on.
  function runningTask() {
    if (pinnedOpen()) return { title: String(pinned.title || "A task"), words: stepWords(pinned) };
    var now = inboxState && inboxState.activeObjective;
    if (!now || !isOpenState(now.status)) return null;
    return { title: String(now.title || "A task"), words: String(now.progress || "") || taskWords(now.status) };
  }

  function syncTasks() {
    var items = inboxState && Array.isArray(inboxState.items) ? inboxState.items : [];
    var open = items.filter(function (item) { return isOpenState(item.status); }).length;
    var counted = pinnedOpen() && !items.some(function (item) { return sameTask(item); }) ? open + 1 : open;
    setWords(tasksCount, counted > 0 ? String(counted) : "None");
    tasksNone.hidden = !pinnedBox.hidden || !inboxBox.hidden || !inboxDecisionBox.hidden;
    syncHerStatus();
    syncStrip();
  }

  // The pinned mission is in the inbox too; it is shown once.
  function sameTask(item) {
    return Boolean(pinned) && Boolean(item) && String(item.missionId || "") === String(pinned.id);
  }

  function trackItem(state, title, under) {
    var li = document.createElement("li");
    var kind = state === "done" ? "done" : state === "running" ? "busy" : state === "asking" ? "now"
      : state === "failed" ? "bad" : "later";
    li.className = kind;
    var spot = piece("span", "mark", "");
    if (kind !== "later") {
      spot.appendChild(icon({ done: "check", busy: "busy", now: "ask", bad: "warn" }[kind], "i-s"));
    }
    li.appendChild(spot);
    li.appendChild(piece("b", "", title));
    if (under) li.appendChild(piece("span", "sub", under));
    return li;
  }

  function renderMissionInbox(inbox) {
    inboxState = inbox && typeof inbox === "object" ? inbox : null;
    var now = inboxState && inboxState.activeObjective ? inboxState.activeObjective : null;
    var verified = inboxState && Array.isArray(inboxState.verifiedOutcomes) ? inboxState.verifiedOutcomes : [];
    var items = inboxState && Array.isArray(inboxState.items) ? inboxState.items : [];
    var proposals = inboxState && Array.isArray(inboxState.recoveryProposals)
      ? inboxState.recoveryProposals.filter(function (one) {
          return one && typeof one === "object" && (!one.status || one.status === "pending");
        })
      : [];

    // What she would like to try after a step went wrong is a question like any other.
    var asked = {};
    proposals.forEach(function (one) {
      asked["recovery-" + String(one.proposalId || "").trim()] = true;
      showRecovery(one);
    });
    cardOrder.slice().forEach(function (id) {
      if (id.indexOf("recovery-") === 0 && !asked[id] && !cards[id].busy && !cards[id].done) removeCard(id);
    });
    renderDecision(inboxState && inboxState.nextDecision ? inboxState.nextDecision : null);

    var showNow = Boolean(now) && !sameTask(now);
    inboxNow.hidden = !showNow;
    setWords(inboxTitle, showNow ? String(now.title || "A task") : "");
    setWords(inboxMeta, showNow
      ? taskWords(now.status) + (now.progress ? ", " + String(now.progress) : "") : "");
    setWords(inboxSummary, showNow && now.summary ? String(now.summary) : "");
    inboxSummary.hidden = !inboxSummary.textContent;

    inboxVerified.textContent = "";
    verified.slice(0, 6).forEach(function (one) {
      inboxVerified.appendChild(trackItem("done", String(one.label || "Done"), one.detail ? String(one.detail) : ""));
    });
    inboxVerifiedBox.hidden = verified.length === 0;

    var others = items.filter(function (item) {
      return item && !sameTask(item) && !(now && item.taskId === now.taskId);
    }).slice(0, 8);
    inboxMore.textContent = "";
    others.forEach(function (item) {
      var state = item.status === "completed" ? "done" : item.status === "running" ? "running"
        : item.status === "waiting_decision" ? "asking" : item.status === "failed" ? "failed" : "later";
      inboxMore.appendChild(trackItem(state, String(item.title || "A task"),
        taskWords(item.status) + (item.progress ? ", " + String(item.progress) : "")));
    });
    inboxMoreBox.hidden = others.length === 0;

    var anything = Boolean(now) || verified.length > 0 || items.length > 0;
    if (!anything) inboxNote.textContent = "";
    inboxBox.hidden = !anything;
    inboxStop.hidden = !(now && isOpenState(now.status)) || sameTask(now);
    inboxUndo.hidden = !lastTaskId();
    syncTasks();
  }

  // Something she wants to know about a task that is no step to allow. One that is asked as
  // a question already is not asked twice.
  function renderDecision(decision) {
    var asked = decision && [decision.id, decision.approvalId, decision.proposalId ? "recovery-" + decision.proposalId : ""]
      .some(function (id) { return Boolean(id && cards[String(id)]); });
    var shown = decision && decision.prompt && !decision.proposalId && !asked ? decision : null;
    var key = shown ? String(shown.id) + String(shown.prompt) : "";
    if (inboxDecisionBox.dataset.key === key) return;
    inboxDecisionBox.dataset.key = key;
    inboxDecisionActions.textContent = "";
    inboxDecisionPrompt.textContent = shown ? String(shown.prompt) : "";
    inboxDecisionBox.hidden = !shown;
    if (!shown) return;
    if (shown.pcOnly === true || shown.sensitive === true) {
      inboxDecisionActions.appendChild(piece("p", "sub", WORDS.ask.answerAtPc + ". " + WORDS.ask.onlyAtPc));
      return;
    }
    var options = Array.isArray(shown.options) && shown.options.length > 0 ? shown.options : ["Yes", "No"];
    var shownAt = Date.now();
    function no(option) { return /^(deny|cancel|no|reject|stop)$/i.test(String(option).trim()); }
    // The answers stand in the order of every other question: no on the left.
    options.slice().sort(function (a, b) { return Number(no(b)) - Number(no(a)); }).forEach(function (option) {
      var choice = button("btn", String(option));
      choice.addEventListener("click", function () {
        if (Date.now() - shownAt < CARD_WAKES_MS) return;
        actMissionInbox({
          action: "decide",
          taskId: shown.taskId || lastTaskId(),
          decisionId: shown.id,
          allow: !no(option),
          option: String(option)
        });
      });
      inboxDecisionActions.appendChild(choice);
    });
  }

  function actMissionInbox(payload) {
    if (!token || !session) return;
    inboxNote.textContent = "";
    inboxWhere.disabled = inboxStop.disabled = inboxUndo.disabled = true;
    post("/api/mission/inbox/act", payload, true)
      .then(function (result) {
        if (refused(result.status, result.data, function () { actMissionInbox(payload); })) return;
        if (result.status === 403 && result.data && result.data.error === "pc-only-approval") {
          inboxNote.textContent = String(result.data.reason || WORDS.ask.onlyAtPc);
          return;
        }
        if (result.data && (result.data.inbox || result.data.snapshot)) {
          renderMissionInbox(result.data.inbox || result.data.snapshot);
        }
        var msg = (result.data && (result.data.message || result.data.error))
          || (result.status === 200 ? "Done." : "That did not work. Try again.");
        inboxNote.textContent = String(msg);
      })
      .catch(function () { inboxNote.textContent = NO_ANSWER; })
      .then(function () { inboxWhere.disabled = inboxStop.disabled = inboxUndo.disabled = false; });
  }
  inboxWhere.addEventListener("click", function () {
    actMissionInbox({ action: "where_were_we", taskId: lastTaskId() });
  });
  inboxStop.addEventListener("click", function () {
    actMissionInbox({ action: "stop", taskId: lastTaskId() });
  });
  inboxUndo.addEventListener("click", function () {
    actMissionInbox({ action: "undo", taskId: lastTaskId() });
  });

  function stepWords(mission) {
    var steps = Array.isArray(mission.steps) ? mission.steps : [];
    var done = steps.filter(function (step) { return step.state === "done" || step.state === "skipped"; }).length;
    var words = taskWords(mission.state);
    return steps.length > 0 ? words + ", " + done + " of " + steps.length + " steps done" : words;
  }

  var STEP_WORDS = {
    asking: WORDS.task.awaiting_approval.name, running: WORDS.task.running.name,
    failed: WORDS.task.failed.name, skipped: "Left out"
  };

  function calmPinnedStop() {
    pinnedStop.dataset.sure = "";
    pinnedStop.textContent = WORDS.act.stopTask;
  }

  function renderPinned(mission) {
    pinned = mission && mission.id ? mission : null;
    pinnedBox.hidden = !pinned;
    var steps = pinned && Array.isArray(pinned.steps) ? pinned.steps : [];
    setWords(pinnedTitle, pinned ? String(pinned.title || "A task") : "");
    setWords(pinnedMeta, pinned ? stepWords(pinned) : "");
    setWords(pinnedGoal, pinned && pinned.goal ? String(pinned.goal) : "");
    pinnedGoal.hidden = !pinnedGoal.textContent;
    setWords(pinnedWake, pinned && pinned.wake ? "Starts: " + String(pinned.wake) : "");
    pinnedWake.hidden = !pinnedWake.textContent;
    setWords(pinnedIssue, pinned && pinned.note ? String(pinned.note) : "");
    pinnedIssue.hidden = !pinnedIssue.textContent;

    pinnedSteps.textContent = "";
    steps.forEach(function (step) {
      var where = String(step.where || "this PC");
      var under = [STEP_WORDS[step.state] || "", where === "this PC" || where === "here" ? "" : "on " + where]
        .filter(Boolean).join(", ");
      var li = trackItem(String(step.state || ""), String(step.title || "A step"), under);
      var files = Array.isArray(step.artifacts) ? step.artifacts : [];
      if (step.command || step.outputPreview || files.length > 0) {
        var more = document.createElement("details");
        more.className = "fold fold-small";
        var summary = piece("summary", "", WORDS.act.technicalDetails);
        summary.appendChild(icon("right", "i-s"));
        more.appendChild(summary);
        more.appendChild(piece("pre", "output", String(step.command || "")));
        if (step.outputPreview) {
          more.appendChild(piece("p", "sub", "What the program wrote"));
          more.appendChild(piece("pre", "output", String(step.outputPreview)));
        }
        if (files.length > 0) {
          more.appendChild(piece("p", "sub", "Files: " + files.map(function (file) {
            return String(file.name || "a file") + " (" + Number(file.bytes || 0) + " bytes)";
          }).join(", ")));
        }
        li.appendChild(more);
      }
      pinnedSteps.appendChild(li);
    });

    pinnedThread.textContent = "";
    var notes = pinned && Array.isArray(pinned.thread) ? pinned.thread : [];
    notes.forEach(function (entry) {
      var by = entry.by && entry.by.from === "pc" ? "You, at the PC"
        : entry.by && entry.by.from === "device" ? String(entry.by.name || "Another device")
        : "Astra";
      pinnedThread.appendChild(turnItem(by, String(entry.text || "")));
    });
    pinnedNotes.hidden = notes.length === 0;

    steerForm.hidden = !pinnedOpen();
    pinnedStop.hidden = !pinnedOpen();
    calmPinnedStop();
    if (!pinned) pinnedNote.textContent = "";
    // The inbox leaves out what is shown here.
    renderMissionInbox(inboxState);
  }

  function turnItem(who, words) {
    var li = piece("li", "turn", "");
    li.appendChild(piece("span", "meta", who));
    li.appendChild(piece("p", "", words));
    return li;
  }

  steerForm.addEventListener("submit", function (event) {
    event.preventDefault();
    var text = steerInput.value.trim();
    if (!text || !pinned || steerSend.disabled) return;
    steerSend.disabled = true;
    pinnedNote.textContent = "";
    post("/mission/steer", { missionId: String(pinned.id), note: text }, true)
      .then(function (result) {
        if (refused(result.status, result.data)) return;
        if (result.status === 200 && result.data.mission) {
          steerInput.value = "";
          renderPinned(result.data.mission);
          pinnedNote.textContent = "She knows.";
        } else {
          pinnedNote.textContent = result.data.error || "That did not reach her. Try again.";
        }
      })
      .catch(function () { pinnedNote.textContent = NO_ANSWER; })
      .then(function () { steerSend.disabled = false; });
  });

  pinnedStop.addEventListener("click", function () {
    if (!pinned) return;
    if (pinnedStop.dataset.sure !== "yes") {
      pinnedStop.dataset.sure = "yes";
      pinnedStop.textContent = "Tap again to stop it";
      return;
    }
    pinnedStop.disabled = true;
    pinnedNote.textContent = "";
    post("/mission/stop", { missionId: String(pinned.id) }, true)
      .then(function (result) {
        if (refused(result.status, result.data)) return;
        pinnedNote.textContent = result.status === 200
          ? "Stopped."
          : (result.data.error || "It could not be stopped. Try again.");
      })
      .catch(function () { pinnedNote.textContent = NO_ANSWER; })
      .then(function () {
        pinnedStop.disabled = false;
        calmPinnedStop();
      });
  });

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
    traceStatus.textContent = "Asking your PC";
    ask("GET", "/traces", null, true)
      .then(function (result) {
        if (refused(result.status, result.data)) return;
        if (result.status !== 200) {
          traceStatus.textContent = result.data.error || NO_ANSWER;
          return;
        }
        var items = Array.isArray(result.data.traces) ? result.data.traces : [];
        traceList.textContent = "";
        if (items.length === 0) {
          traceStatus.textContent = "Nothing yet. It fills up when you write to her from here.";
          return;
        }
        traceStatus.textContent = items.length + (items.length === 1 ? " reply" : " replies") + ", newest first.";
        items.forEach(function (trace) {
          var li = document.createElement("li");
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

  traceDrawer.addEventListener("toggle", function () {
    if (traceDrawer.open) loadTraces();
  });
  traceRefresh.addEventListener("click", loadTraces);
`;
