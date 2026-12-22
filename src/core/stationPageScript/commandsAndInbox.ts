/** Structured PC commands, Mission Inbox rendering, pinned missions, traces, and approval cards. */
export const STATION_SCRIPT_COMMANDS_AND_INBOX = String.raw`  // ----- structured PC commands (/api/command) -----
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
    if (commandNote) commandNote.textContent = "Running " + cmd + "…";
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
            commandConfirmDigest.textContent = "Confirm action (digest " + digest.slice(0, 12) + "…)";
          }
          if (commandConfirmText) {
            commandConfirmText.textContent = "Confirm running on your PC: " + summary;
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
          if (commandNote) commandNote.textContent = "Tap Confirm action to run " + cmd + ".";
          return;
        }
        clearCommandConfirm();
        if (result.status === 202 || result.status === 200) {
          if (commandNote) commandNote.textContent = cmd + ": completed.";
          if (commandOutput) {
            var shown = result.data && result.data.result !== undefined ? result.data.result : result.data;
            commandOutput.textContent = JSON.stringify(shown, null, 2);
            commandOutput.hidden = false;
          }
          return;
        }
        if (commandNote) {
          commandNote.textContent = (result.data && result.data.error) || "Command failed (" + result.status + ").";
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
            if (commandNote) commandNote.textContent = "Arguments must be a JSON object.";
            return;
          }
          parsedArgs = parsed;
        } catch (e) {
          if (commandNote) commandNote.textContent = "Arguments must be valid JSON.";
          return;
        }
      }
      dispatchStationCommand(cmd, parsedArgs, null);
    });
  }

  if (commandConfirmCancel) {
    commandConfirmCancel.addEventListener("click", function () {
      clearCommandConfirm();
      if (commandNote) commandNote.textContent = "Command cancelled.";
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

  function renderMissionInbox(inbox) {
    inboxState = inbox && typeof inbox === "object" ? inbox : null;
    if (!inboxBox) return;
    var obj = inboxState && inboxState.activeObjective ? inboxState.activeObjective : null;
    var verified = inboxState && Array.isArray(inboxState.verifiedOutcomes) ? inboxState.verifiedOutcomes : [];
    var decision = inboxState && inboxState.nextDecision ? inboxState.nextDecision : null;
    var recoveries = inboxState && Array.isArray(inboxState.recoveryProposals)
      ? inboxState.recoveryProposals.filter(function (p) {
          return p && typeof p === "object" && (!p.status || p.status === "pending");
        })
      : [];
    var items = inboxState && Array.isArray(inboxState.items) ? inboxState.items : [];
    if (!obj && verified.length === 0 && !decision && recoveries.length === 0 && items.length === 0) {
      inboxBox.hidden = true;
      if (inboxTitle) inboxTitle.textContent = "";
      if (inboxMeta) inboxMeta.textContent = "";
      if (inboxSummary) { inboxSummary.textContent = ""; inboxSummary.hidden = true; }
      if (inboxVerified) inboxVerified.textContent = "";
      if (inboxVerifiedBox) inboxVerifiedBox.hidden = true;
      if (inboxRecoveryBox) { inboxRecoveryBox.textContent = ""; inboxRecoveryBox.hidden = true; }
      if (inboxDecisionPrompt) inboxDecisionPrompt.textContent = "";
      if (inboxDecisionActions) inboxDecisionActions.textContent = "";
      if (inboxDecisionBox) inboxDecisionBox.hidden = true;
      if (inboxNote) inboxNote.textContent = "";
      return;
    }

    if (inboxTitle) inboxTitle.textContent = obj ? String(obj.title || "Current objective") : "Mission Inbox";
    if (inboxMeta) {
      inboxMeta.textContent = obj
        ? String(obj.status || "") + (obj.progress ? " · " + String(obj.progress) : "")
        : String(items.length) + " item" + (items.length === 1 ? "" : "s");
    }
    if (inboxSummary) {
      var sumText = obj && obj.summary ? String(obj.summary) : "";
      inboxSummary.textContent = sumText;
      inboxSummary.hidden = !sumText;
    }

    if (inboxVerified && inboxVerifiedBox) {
      inboxVerified.textContent = "";
      verified.slice(0, 6).forEach(function (v) {
        var li = document.createElement("li");
        var label = String(v.label || "Verified");
        var detail = v.detail ? " — " + String(v.detail) : "";
        li.textContent = label + detail;
        inboxVerified.appendChild(li);
      });
      inboxVerifiedBox.hidden = verified.length === 0;
    }

    var renderedRecoveryIds = {};
    if (inboxRecoveryBox) {
      inboxRecoveryBox.textContent = "";
      recoveries.forEach(function (prop) {
        var propId = String(prop.proposalId || "").trim();
        if (!propId) return;
        renderedRecoveryIds[propId] = true;
        var isPcOnly = Boolean(prop.pcOnly === true || prop.sensitive === true);
        var stepNum = Math.max(1, Number(prop.stepNumber) || 1);
        var attemptNum = Math.max(1, Math.min(2, Number(prop.recoveryAttempt) || 1));
        var maxAtt = Math.max(1, Math.min(2, Number(prop.maxAttempts) || 2));

        var card = document.createElement("article");
        card.className = isPcOnly ? "inbox-recovery-card ask-pc-only" : "inbox-recovery-card";
        card.dataset.proposalId = propId;
        if (isPcOnly) card.dataset.pcOnly = "yes";

        card.appendChild(piece(
          "p",
          "inbox-recovery-head",
          "Step " + stepNum + " failed — Approve revised step? (Attempt " + attemptNum + "/" + maxAtt + ")"
        ));
        if (prop.failedStepTitle) {
          card.appendChild(piece("p", "inbox-recovery-failed", "Failed step: " + String(prop.failedStepTitle)));
        }
        if (prop.failureReason) {
          card.appendChild(piece("p", "inbox-recovery-reason", "Reason: " + String(prop.failureReason)));
        }
        var toolSuffix = prop.proposedToolName ? " (" + String(prop.proposedToolName) + ")" : "";
        card.appendChild(piece(
          "p",
          "inbox-recovery-tool",
          "Revised step: " + String(prop.proposedStepTitle || "Revised step") + toolSuffix
        ));
        if (prop.proposedCommandPreview) {
          card.appendChild(piece("pre", "pinned-cmd inbox-recovery-preview", String(prop.proposedCommandPreview)));
        }

        var actionsRow = document.createElement("div");
        actionsRow.className = "inbox-recovery-actions";
        if (isPcOnly) {
          card.appendChild(piece("p", "ask-pc-only-badge", "Approve on PC only"));
          var pcOnlyBtn = piece("button", "", "Approve on PC only");
          pcOnlyBtn.type = "button";
          pcOnlyBtn.disabled = true;
          actionsRow.appendChild(pcOnlyBtn);
          card.appendChild(actionsRow);
          card.appendChild(piece(
            "p",
            "inbox-recovery-note",
            "Approve on PC only. Sensitive, key, or mission-resume recovery actions must be approved directly on your PC."
          ));
        } else {
          var approveBtn = piece("button", "", "Approve revised step");
          approveBtn.type = "button";
          approveBtn.addEventListener("click", function () {
            actMissionInbox({
              action: "decide_recovery",
              proposalId: propId,
              taskId: prop.taskId || (inboxState && inboxState.lastActionableTaskId) || undefined,
              allow: true
            });
          });
          var denyBtn = piece("button", "quiet", "Deny");
          denyBtn.type = "button";
          denyBtn.addEventListener("click", function () {
            actMissionInbox({
              action: "decide_recovery",
              proposalId: propId,
              taskId: prop.taskId || (inboxState && inboxState.lastActionableTaskId) || undefined,
              allow: false
            });
          });
          actionsRow.appendChild(approveBtn);
          actionsRow.appendChild(denyBtn);
          card.appendChild(actionsRow);
          var freshOk = isFreshAuthActive();
          var stepUpPill = piece(
            "p",
            "inbox-recovery-stepup",
            freshOk
              ? "Biometric step-up active (<= 5m)"
              : "Requires <= 5m biometric or sign-in step-up"
          );
          stepUpPill.dataset.fresh = freshOk ? "yes" : "no";
          card.appendChild(stepUpPill);
        }
        inboxRecoveryBox.appendChild(card);
      });
      inboxRecoveryBox.hidden = recoveries.length === 0;
    }

    if (inboxDecisionBox && inboxDecisionPrompt && inboxDecisionActions) {
      inboxDecisionActions.textContent = "";
      var decisionCoveredByRecovery = Boolean(
        decision && (
          (decision.proposalId && renderedRecoveryIds[String(decision.proposalId)]) ||
          (decision.id && renderedRecoveryIds[String(decision.id)])
        )
      );
      if (decision && decision.prompt && !decisionCoveredByRecovery) {
        inboxDecisionPrompt.textContent = String(decision.prompt);
        if (decision.pcOnly === true || decision.sensitive === true) {
          var disabledPcBtn = piece("button", "", "Approve on PC only");
          disabledPcBtn.type = "button";
          disabledPcBtn.disabled = true;
          inboxDecisionActions.appendChild(disabledPcBtn);
        } else {
          var opts = Array.isArray(decision.options) && decision.options.length > 0
            ? decision.options
            : ["Approve", "Deny"];
          opts.forEach(function (opt, idx) {
            var btn = piece("button", idx === 0 ? "" : "quiet", String(opt));
            btn.type = "button";
            btn.addEventListener("click", function () {
              var isDeny = /^(deny|cancel|no|reject|stop)$/i.test(String(opt).trim());
              actMissionInbox({
                action: "decide",
                taskId: decision.taskId || (inboxState && inboxState.lastActionableTaskId) || undefined,
                decisionId: decision.id,
                allow: !isDeny,
                option: String(opt)
              });
            });
            inboxDecisionActions.appendChild(btn);
          });
        }
        inboxDecisionBox.hidden = false;
      } else {
        inboxDecisionPrompt.textContent = "";
        inboxDecisionBox.hidden = true;
      }
    }

    inboxBox.hidden = false;
  }

  function actMissionInbox(payload) {
    if (!token || !session) return;
    if (inboxNote) inboxNote.textContent = "";
    if (inboxWhere) inboxWhere.disabled = true;
    if (inboxStop) inboxStop.disabled = true;
    if (inboxUndo) inboxUndo.disabled = true;
    post("/api/mission/inbox/act", payload, true)
      .then(function (result) {
        if (refused(result.status, result.data, function () { actMissionInbox(payload); })) return;
        if (result.status === 403 && result.data && result.data.error === "pc-only-approval") {
          if (inboxNote) inboxNote.textContent = String(result.data.reason || "Approve on PC only.");
          return;
        }
        if (result.data && (result.data.inbox || result.data.snapshot)) {
          renderMissionInbox(result.data.inbox || result.data.snapshot);
        }
        var msg = (result.data && (result.data.message || result.data.error))
          || (result.status === 200 ? "Updated." : "Action failed.");
        if (inboxNote) inboxNote.textContent = String(msg);
      })
      .catch(function () {
        if (inboxNote) inboxNote.textContent = NO_ANSWER;
      })
      .then(function () {
        if (inboxWhere) inboxWhere.disabled = false;
        if (inboxStop) inboxStop.disabled = false;
        if (inboxUndo) inboxUndo.disabled = false;
      });
  }

  function renderPinned(mission) {
    if (!mission || !mission.id) {
      pinnedId = null;
      pinnedBox.hidden = true;
      pinnedTitle.textContent = "";
      pinnedMeta.textContent = "";
      pinnedGoal.hidden = true;
      pinnedWake.hidden = true;
      pinnedIssue.hidden = true;
      pinnedSteps.textContent = "";
      pinnedThread.textContent = "";
      steerForm.hidden = true;
      pinnedStop.hidden = true;
      pinnedStop.dataset.sure = "";
      pinnedStop.textContent = "Stop mission";
      pinnedNote.textContent = "";
      return;
    }
    pinnedId = String(mission.id);
    var steps = Array.isArray(mission.steps) ? mission.steps : [];
    var doneCount = 0;
    steps.forEach(function (s) { if (s.state === "done") doneCount += 1; });
    pinnedTitle.textContent = String(mission.title || "Mission");
    pinnedMeta.textContent = String(mission.state || "") + " (" + doneCount + "/" + steps.length + ")";
    if (mission.goal) { pinnedGoal.textContent = "Goal: " + String(mission.goal); pinnedGoal.hidden = false; }
    else { pinnedGoal.hidden = true; }
    if (mission.wake) { pinnedWake.textContent = "Wake: " + String(mission.wake); pinnedWake.hidden = false; }
    else { pinnedWake.hidden = true; }
    if (mission.note) { pinnedIssue.textContent = String(mission.note); pinnedIssue.hidden = false; }
    else { pinnedIssue.hidden = true; }

    pinnedSteps.textContent = "";
    steps.forEach(function (step) {
      var li = document.createElement("li");
      li.appendChild(piece("strong", "", "[" + String(step.state || "") + "] " + String(step.title || "") + " (" + String(step.where || "this PC") + ")"));
      li.appendChild(piece("pre", "pinned-cmd", String(step.command || "")));
      if (step.outputPreview) li.appendChild(piece("p", "", "Output (program text): " + String(step.outputPreview)));
      var arts = Array.isArray(step.artifacts) ? step.artifacts : [];
      if (arts.length > 0) {
        var names = arts.map(function (a) { return String(a.name || "artifact") + " (" + Number(a.bytes || 0) + " B)"; });
        li.appendChild(piece("p", "", "Artifacts: " + names.join(", ")));
      }
      pinnedSteps.appendChild(li);
    });

    pinnedThread.textContent = "";
    var threadList = Array.isArray(mission.thread) ? mission.thread : [];
    threadList.forEach(function (entry) {
      var li = document.createElement("li");
      var who = entry.by && entry.by.from === "pc" ? "PC"
        : entry.by && entry.by.from === "device" ? String(entry.by.name || "device")
        : "Mission";
      li.textContent = "[" + who + "] " + String(entry.text || "");
      pinnedThread.appendChild(li);
    });

    var open = mission.state !== "completed" && mission.state !== "cancelled";
    steerForm.hidden = !open;
    pinnedStop.hidden = !open;
    pinnedStop.dataset.sure = "";
    pinnedStop.textContent = "Stop mission";
    pinnedBox.hidden = false;
  }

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
    traceStatus.textContent = "Loading…";
    ask("GET", "/traces", null, true)
      .then(function (result) {
        if (refused(result.status, result.data)) return;
        if (result.status !== 200) {
          traceStatus.textContent = result.data.error || "Could not load traces.";
          return;
        }
        var items = Array.isArray(result.data.traces) ? result.data.traces : [];
        traceList.textContent = "";
        if (items.length === 0) {
          traceStatus.textContent = "No turns from paired devices recorded yet.";
          return;
        }
        traceStatus.textContent = items.length + (items.length === 1 ? " turn" : " turns") + ", newest first.";
        items.forEach(function (trace) {
          var li = document.createElement("li");
          li.className = "trace-entry";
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

  // How many there are is said above them: the second may be below the edge of the band.
  function countCards() {
    var many = Object.keys(cards).length;
    if (many === 0) { dropCards(); return; }
    asksHead.textContent = many === 1
      ? "Waiting for your answer"
      : many + " steps are waiting for your answer";
  }

  function removeCard(id) {
    var card = cards[id];
    if (!card) return;
    delete cards[id];
    clearTimeout(card.wake);
    asks.removeChild(card.root);
    countCards();
  }

  function showCard(given) {
    var id = String((given && given.id) || "");
    if (!/^[A-Za-z0-9_-]{16,40}$/.test(id) || cards[id]) return;
    if (Object.keys(cards).length === 0) {
      asks.textContent = "";
      asks.appendChild(asksHead);
    }
    var isPcOnly = Boolean(
      given && (given.pcOnly === true || given.sensitive === true || given.missionResume === true)
    );
    var root = document.createElement("article");
    root.className = isPcOnly ? "ask ask-pc-only" : "ask";
    root.dataset.id = id;
    if (isPcOnly) root.dataset.pcOnly = "yes";
    var step = Number(given.step) || 0, steps = Number(given.steps) || 0;
    root.appendChild(piece("p", "ask-mission",
      String(given.mission || "A mission") + (step && steps ? ", step " + step + " of " + steps : "")));
    root.appendChild(piece("h3", "ask-title", String(given.title || "A step")));
    if (isPcOnly) {
      root.appendChild(piece("p", "ask-pc-only-badge", "Approve on PC only"));
    }
    root.appendChild(piece("p", "ask-where", "Runs on " + String(given.where || "this PC") + ":"));
    root.appendChild(piece("pre", "ask-command", String(given.command || "")));
    root.appendChild(piece("p", "ask-reason", String(given.reason || "")));
    var row = document.createElement("div");
    row.className = "ask-buttons";
    var deny = piece("button", "quiet", "Do not allow");
    var allow = piece("button", "", isPcOnly ? "Approve on PC only" : "Allow this step");
    deny.type = "button";
    allow.type = "button";
    deny.disabled = true;
    allow.disabled = true;
    row.appendChild(deny);
    row.appendChild(allow);
    root.appendChild(row);
    var note = piece("p", "ask-note", isPcOnly
      ? "Approve on PC only. Sensitive, key, or mission-resume actions must be approved directly on your PC."
      : "");
    note.setAttribute("role", "status");
    root.appendChild(note);
    var card = {
      root: root,
      row: row,
      allow: allow,
      deny: deny,
      note: note,
      pcOnly: isPcOnly,
      busy: false,
      done: false,
      ready: false,
      wake: 0
    };
    cards[id] = card;
    wakeLater(id, card);
    countCards();
    allow.addEventListener("click", function () { answerCard(id, true); });
    deny.addEventListener("click", function () { answerCard(id, false); });
    asks.appendChild(root);
    asks.hidden = false;
  }

  function answerCard(id, allow) {
    var card = cards[id];
    if (!card || card.pcOnly || !card.ready || card.busy || card.done) return;
    card.busy = true;
    card.allow.disabled = true;
    card.deny.disabled = true;
    card.note.textContent = "";
    // The card may be gone, or the page signed out, by the time the answer comes back.
    function still() { return cards[id] === card; }
    function again(words) {
      card.busy = false;
      if (!card.pcOnly) {
        card.allow.disabled = false;
        card.deny.disabled = false;
      }
      card.note.textContent = words;
    }
    function settled(words) {
      card.busy = false;
      card.done = true;
      // Answered: the buttons go, and what was answered stands in their place.
      card.row.hidden = true;
      card.note.textContent = words;
      setTimeout(function () { if (still()) removeCard(id); }, 4000);
    }
    post("/approve", { id: id, allow: allow }, true)
      .then(function (result) {
        if (!still()) return;
        if (result.status === 200) {
          settled(allow ? "Allowed. She is carrying on." : "Not allowed. The mission stops at this step.");
          return;
        }
        if (result.status === 409) {
          settled(result.data.error || "That was answered somewhere else already.");
          return;
        }
        if (result.status === 403 && result.data && result.data.error === "pc-only-approval") {
          card.pcOnly = true;
          card.busy = false;
          card.allow.disabled = true;
          card.deny.disabled = true;
          card.allow.textContent = "Approve on PC only";
          card.root.dataset.pcOnly = "yes";
          card.note.textContent = String(result.data.reason || "Approve on PC only.");
          return;
        }
        if (result.status === 401 && result.data && result.data.need === "fresh-biometric") {
          card.busy = false;
          card.allow.disabled = false;
          card.deny.disabled = false;
          card.note.textContent = "Fresh biometric or sign-in verification required.";
          refused(result.status, result.data, function () { answerCard(id, allow); });
          return;
        }
        // Signed out in the meantime: the sign-in screen, and the question is asked again
        // after it. Signing in answers nothing; only a tap on a card does.
        if (refused(result.status, result.data)) return;
        again(result.data.error || "That did not work. Try again.");
      })
      .catch(function () { if (still()) again(NO_ANSWER); });
  }
`;
