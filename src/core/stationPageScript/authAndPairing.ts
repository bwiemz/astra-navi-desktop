/** Sign-in, session keepalive, fresh biometric step-up, native phone verification, and pairing. */
export const STATION_SCRIPT_AUTH_AND_PAIRING = String.raw`  // ----- signing in -----
  // Being paired says this device is one of Captain's. It does not say who is holding
  // it, so every opening of the page asks for the name and password set on the PC.
  var NOT_PAIRED = "This device is no longer paired. Pair it again from the PC.";
  var NO_ANSWER = "She could not be reached. Is the PC on?";

  function quiet() {
    eventsState = "off";
    retryFailures = 0;
    hadMoodConnect = false;
    hadMoodLoss = false;
    dropStream();
    clearTimeout(retryTimer);
    clearInterval(countdown);
    offline.hidden = true;
    offlineWords.textContent = "";
    setThinking(false);
  }

  function showNoAccount(words) {
    session = null;
    dropCards();
    quiet();
    show("sign");
    signBox.hidden = true;
    noAccount.hidden = false;
    accountNote.textContent = words || "";
  }

  function showSignIn(state, words) {
    show("sign");
    noAccount.hidden = true;
    signBox.hidden = false;
    signPassword.value = "";
    resetNote.textContent = "";
    var wait = Number(state && state.wait) || 0;
    signProblem.textContent = wait > 0
      ? "Too many wrong tries. Wait " + Math.ceil(wait / 60) + " minutes, or ask for a reset below and change the password on the PC."
      : (words || "");
    // The phone's own check, when this phone has been let in that way before.
    var byCheck = !!(state && state.unlock) && canUnlock() && hasKey();
    unlockBox.hidden = !byCheck;
    if (byCheck && wait === 0 && !promptedToUnlock) unlockNow();
  }

  function unlockNow() {
    promptedToUnlock = true;
    try { app.unlock(); } catch (e) { /* the form is there */ }
  }

  function syncDeviceToken(tok) {
    try {
      if (app && typeof app.setDeviceToken === "function") {
        app.setDeviceToken(tok ? String(tok) : "");
      }
    } catch (e) { /* ignore */ }
  }

  // Asks the PC how things stand for this device and shows the screen that fits.
  function enter(words) {
    if (!token) { show("pair"); return; }
    syncDeviceToken(token);
    show("sign");
    noAccount.hidden = true;
    signBox.hidden = false;
    unlockBox.hidden = true;
    signProblem.textContent = words || "";
    ask("GET", "/account", null, true)
      .then(function (result) {
        hideOfflineShellBanner();
        // Someone signed in, or the app locked, while the answer was on its way.
        if (session || !token) return;
        if (result.status === 401) { unpaired(NOT_PAIRED); return; }
        if (result.status !== 200) { showSignIn(null, result.data.error || NO_ANSWER); return; }
        if (!result.data.set) { showNoAccount(""); return; }
        showSignIn(result.data, words);
      })
      .catch(function () {
        if (!session && token) {
          showOfflineShellBanner("Loaded from offline cache — Station PC is unreachable. Tap Reconnect once your PC is online.");
          showSignIn(null, NO_ANSWER);
        }
      });
  }

  // ----- still here -----
  // The PC ends a session nobody has used for half an hour, and an open page does not
  // count as use. Reading and scrolling do, so a touch, a key or the wheel says so, at
  // most once a minute. Nothing says it for a page that is merely lying open.
  var ACTIVE_EVERY_MS = 60000;
  var saidActiveAt = 0;
  function stillHere() {
    if (!token || !session) return;
    var now = Date.now();
    if (now - saidActiveAt < ACTIVE_EVERY_MS) return;
    saidActiveAt = now;
    var held = session;
    post("/active", {}, true)
      .then(function (result) {
        if (session === held && result.status !== 200) refused(result.status, result.data);
      })
      .catch(function () { /* the stream says so when she cannot be reached */ });
  }
  ["pointerdown", "keydown", "wheel"].forEach(function (type) {
    document.addEventListener(type, stillHere, { capture: true, passive: true });
  });

  function signedIn(given, authMeta) {
    session = String(given);
    lastFreshAuthAt = (authMeta && Number(authMeta.freshAuthAt)) || Date.now();
    freshAuthMaxAgeMs = (authMeta && Number(authMeta.freshAuthMaxAgeMs)) || 300000;
    try { if (app && typeof app.setApprovalSession === "function") app.setApprovalSession(session); } catch (e) { /* ignore */ }
    syncDeviceToken(token);
    saidActiveAt = Date.now();
    signPassword.value = "";
    signProblem.textContent = "";
    waitingToUnlock = false;
    show("talk");
    retryMs = RETRY_BASE_MS;
    moodRetryMs = RETRY_BASE_MS;
    retryFailures = 0;
    connect();
  }

  // The session is over. What was being typed stays in its box for after signing in again.
  // The questions go with it: they are for whoever is signed in, and are sent again then.
  function signedOut(words) {
    session = null;
    lastFreshAuthAt = 0;
    try { if (app && typeof app.setApprovalSession === "function") app.setApprovalSession(""); } catch (e) { /* ignore */ }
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
    quiet();
    enter(words);
  }

  // ----- fresh biometric step-up (<= 5m) -----
  function clearStepUpState() {
    stepUpPending = false;
    stepUpRetryFn = null;
    if (stepupBanner) stepupBanner.hidden = true;
    if (stepupNote) stepupNote.textContent = "";
  }

  function hasNativeStepUpBridge() {
    try {
      return Boolean(
        (window.AstraAndroid && typeof window.AstraAndroid.requestBiometricStepUp === "function") ||
        (app && typeof app.requestBiometricStepUp === "function")
      );
    } catch (e) {
      return false;
    }
  }

  function invokeNativeBiometricStepUp() {
    try {
      if (window.AstraAndroid && typeof window.AstraAndroid.requestBiometricStepUp === "function") {
        window.AstraAndroid.requestBiometricStepUp();
        return true;
      }
      if (app && typeof app.requestBiometricStepUp === "function") {
        app.requestBiometricStepUp();
        return true;
      }
      if (canUnlock() && hasKey()) {
        app.unlock();
        return true;
      }
    } catch (e) { /* fall back to inline re-auth prompt */ }
    return false;
  }

  function triggerBiometricStepUp(retryFn, reasonText) {
    stepUpPending = true;
    lastFreshAuthAt = 0;
    stepUpRetryFn = typeof retryFn === "function" ? retryFn : null;
    if (inboxState) renderMissionInbox(inboxState);
    if (stepupText) {
      stepupText.textContent = String(
        reasonText || "Fresh verification required (<= 5m window expired). Verify to automatically retry this action."
      );
    }
    if (stepupNote) stepupNote.textContent = "";
    var canBio = hasNativeStepUpBridge() || (canUnlock() && hasKey());
    if (stepupBiometric) stepupBiometric.hidden = !canBio;
    if (stepupBanner) stepupBanner.hidden = false;
    if (canBio) {
      invokeNativeBiometricStepUp();
    }
  }

  function completeBiometricStepUp(key) {
    if (!token) return;
    if (stepupNote) stepupNote.textContent = "Verifying…";
    post("/unlock", { key: String(key) }, true)
      .then(function (result) {
        if (result.status === 200 && result.data && result.data.session) {
          session = String(result.data.session);
          lastFreshAuthAt = Number(result.data.freshAuthAt) || Date.now();
          freshAuthMaxAgeMs = Number(result.data.freshAuthMaxAgeMs) || 300000;
          try {
            if (app && typeof app.setApprovalSession === "function") app.setApprovalSession(session);
          } catch (e) { /* ignore */ }
          saidActiveAt = Date.now();
          var retry = stepUpRetryFn;
          clearStepUpState();
          if (inboxState) renderMissionInbox(inboxState);
          if (typeof retry === "function") retry();
          return;
        }
        if (result.status === 401 && (!result.data || !result.data.need)) {
          clearStepUpState();
          unpaired(NOT_PAIRED);
          return;
        }
        if (result.status === 401) {
          forgetKey();
          if (stepupBiometric) stepupBiometric.hidden = true;
        }
        stepUpPending = false;
        if (stepupNote) {
          stepupNote.textContent =
            (result.data && result.data.error) || "Biometric check was not accepted. Sign in with password.";
        }
      })
      .catch(function () {
        stepUpPending = false;
        if (stepupNote) stepupNote.textContent = NO_ANSWER;
      });
  }

  function failBiometricStepUp(reason) {
    stepUpPending = false;
    if (stepupNote) {
      stepupNote.textContent = String(
        reason || "Biometric verification was cancelled. Try again or sign in with your password."
      );
    }
  }

  if (stepupBiometric) {
    stepupBiometric.addEventListener("click", function () {
      stepUpPending = true;
      if (stepupNote) stepupNote.textContent = "";
      if (!invokeNativeBiometricStepUp()) {
        failBiometricStepUp("Biometric unlock is not available on this device.");
      }
    });
  }
  if (stepupSignIn) {
    stepupSignIn.addEventListener("click", function () {
      clearStepUpState();
      signedOut("Sign in again to refresh verification.");
    });
  }
  if (stepupDismiss) {
    stepupDismiss.addEventListener("click", function () {
      clearStepUpState();
    });
  }

  // What to do about an answer that refuses. True when it was one of the refusals that
  // change the screen or trigger biometric step-up: not paired, not signed in, fresh-biometric, or no account.
  function refused(status, data, retryFn) {
    if (status === 403 && data && data.need === "account") { showNoAccount(""); return true; }
    if (status === 401 && data && data.need === "fresh-biometric") {
      triggerBiometricStepUp(retryFn, data.error);
      return true;
    }
    if (status === 401 && data && data.need === "sign-in") { signedOut("Sign in again to carry on."); return true; }
    if (status === 401) { unpaired(NOT_PAIRED); return true; }
    return false;
  }

  byId("sign-form").addEventListener("submit", function (event) {
    event.preventDefault();
    if (signButton.disabled) return;
    var typed = { username: signName.value, password: signPassword.value };
    // Whatever comes of it, the password does not stay in its box.
    signPassword.value = "";
    signProblem.textContent = "";
    resetNote.textContent = "";
    signButton.disabled = true;
    post("/sign-in", typed, true)
      .then(function (result) {
        if (result.status === 200 && result.data.session) { signedIn(result.data.session, result.data); return; }
        if (result.status === 403 && result.data.need === "account") { showNoAccount(""); return; }
        if (result.status === 401 && !result.data.need) { unpaired(NOT_PAIRED); return; }
        signProblem.textContent = result.data.error || "That did not work. Try again.";
      })
      .catch(function () { signProblem.textContent = NO_ANSWER; })
      .then(function () { signButton.disabled = false; });
  });

  // Asking changes nothing by itself: the person at the PC is told, and the password is
  // changed there.
  byId("reset").addEventListener("click", function () {
    resetNote.textContent = "";
    post("/reset", {}, true)
      .then(function (result) {
        if (result.status === 401 && !result.data.need) { unpaired(NOT_PAIRED); return; }
        resetNote.textContent = result.status === 202
          ? "Asked. The PC now shows that a reset was asked for from this device. Change the password there, in her Settings under Devices, then sign in here with the new one."
          : (result.data.error || "That did not work. Try again.");
      })
      .catch(function () { resetNote.textContent = NO_ANSWER; });
  });

  byId("account-check").addEventListener("click", function () {
    accountNote.textContent = "";
    ask("GET", "/account", null, true)
      .then(function (result) {
        if (result.status === 401) { unpaired(NOT_PAIRED); return; }
        if (result.status === 200 && result.data.set) { showSignIn(result.data, ""); return; }
        accountNote.textContent = result.status === 200
          ? "Not yet. Set them on the PC, then check again."
          : (result.data.error || NO_ANSWER);
      })
      .catch(function () { accountNote.textContent = NO_ANSWER; });
  });

  byId("sign-out").addEventListener("click", function () {
    // Sent while the session is still held, so the PC ends it too.
    post("/sign-out", {}, true).catch(function () { /* it ends here all the same */ });
    promptedToUnlock = true; // signing out by hand is not answered with the phone's check
    sheet.close();
    signedOut("");
  });

  // ----- the phone's own check, in the app -----
  byId("unlock").addEventListener("click", function () { signProblem.textContent = ""; unlockNow(); });

  // The app calls these. The key is only ever passed on to the PC, never kept by the page.
  window.astraNaviUnlocked = window.aiChanUnlocked = function (key) {
    if (!token) return;
    if (session) {
      if (stepUpPending) completeBiometricStepUp(key);
      return;
    }
    post("/unlock", { key: String(key) }, true)
      .then(function (result) {
        if (result.status === 200 && result.data.session) { signedIn(result.data.session, result.data); return; }
        if (result.status === 401 && !result.data.need) { unpaired(NOT_PAIRED); return; }
        if (result.status === 401) {
          // The PC no longer takes this key (the password was changed, or it was
          // switched off): the phone forgets it, and the password is asked for.
          forgetKey();
          unlockBox.hidden = true;
        }
        signProblem.textContent = result.data.error || "That did not work. Sign in with the password.";
      })
      .catch(function () { signProblem.textContent = NO_ANSWER; });
  };
  window.astraNaviUnlockFailed = window.aiChanUnlockFailed = function () {
    // Cancelled, or not recognised: handle active step-up or leave password form ready.
    if (stepUpPending) {
      failBiometricStepUp();
      return;
    }
    if (!hasKey()) unlockBox.hidden = true;
  };
  window.AstraStationBridge = {
    claimHandoff: function (ticketId) { return claimHandoffTicket(ticketId); },
    onBiometricStepUpKey: function (key) { completeBiometricStepUp(key); },
    onBiometricStepUpFailed: function (reason) { failBiometricStepUp(reason); },
    reconnect: function () { manualReconnect(); },
    getSessionState: function () {
      return {
        signedIn: Boolean(token && session),
        hasPendingHandoff: Boolean(pendingHandoff),
        freshAuthActive: isFreshAuthActive(),
        meshTransport: currentMeshStatus ? currentMeshStatus.transport : null
      };
    },
    getConnectionState: function () {
      return {
        state: link.dataset.state || "off",
        label: link.textContent || "",
        eventsState: eventsState,
        moodStreamState: moodStreamState,
        retryMs: retryMs,
        retryFailures: retryFailures,
        lastCatchUpAt: lastCatchUpAt
      };
    }
  };
  // The app has left the foreground: whoever opens it next is asked again.
  window.astraNaviLock = window.aiChanLock = function () {
    if (!token) return;
    exitArMode();
    stopAvatarLoop();
    cancelVoiceCapture();
    if (session) post("/sign-out", {}, true).catch(function () { /* it ends here all the same */ });
    session = null;
    lastFreshAuthAt = 0;
    dropCards();
    renderPinned(null);
    renderMissionInbox(null);
    clearHandoffState();
    clearMeshStatus();
    clearStepUpState();
    clearTracesView();
    clearCommandState();
    quiet();
    promptedToUnlock = false;
    waitingToUnlock = true;
    show("sign");
    noAccount.hidden = true;
    signBox.hidden = false;
    unlockBox.hidden = true;
    signPassword.value = "";
    signProblem.textContent = "";
  };
  // The app is in front again: find out how things stand, and put up the phone's check.
  window.astraNaviShown = window.aiChanShown = function () {
    if (!waitingToUnlock || session) return;
    waitingToUnlock = false;
    enter("");
  };

  var keyOnItsWay = false;
  window.astraNaviKeyKept = window.aiChanKeyKept = function (kept) {
    if (!keyOnItsWay) return;
    keyOnItsWay = false;
    unlockSwitch.disabled = false;
    if (kept === true) {
      unlockSwitch.checked = true;
      unlockNote.textContent = "On. Next time, your fingerprint or face opens her on this phone.";
      return;
    }
    // The phone could not keep it: the PC throws its half away too.
    post("/unlock-key/forget", {}, true).catch(function () { /* the key is no use without the phone's half */ });
    unlockSwitch.checked = false;
    unlockNote.textContent = "It could not be switched on. This phone goes on asking for the name and password.";
  };

  unlockSwitch.addEventListener("change", function () {
    unlockNote.textContent = "";
    if (!unlockSwitch.checked) {
      post("/unlock-key/forget", {}, true)
        .then(function (result) { if (result.status !== 200) refused(result.status, result.data); })
        .catch(function () { /* the phone's half is thrown away below, which is enough */ });
      forgetKey();
      unlockNote.textContent = "Off. This phone asks for the name and password.";
      return;
    }
    unlockSwitch.disabled = true;
    post("/unlock-key", {}, true)
      .then(function (result) {
        if (result.status === 200 && result.data.key) {
          keyOnItsWay = true;
          try { app.keepKey(String(result.data.key)); }
          catch (e) { window.aiChanKeyKept(false); }
          return;
        }
        unlockSwitch.disabled = false;
        unlockSwitch.checked = false;
        if (result.status === 403 && result.data.need === "password") {
          // Only just after the password was typed can this be switched on: a session
          // opened by the phone's check, or a while ago, cannot make a key. Still signed in.
          unlockNote.textContent = result.data.error
            || "Sign out, sign in with the password, then switch this on straight away.";
          return;
        }
        if (refused(result.status, result.data)) return;
        unlockNote.textContent = result.data.error || "That did not work. Try again.";
      })
      .catch(function () {
        unlockSwitch.disabled = false;
        unlockSwitch.checked = false;
        unlockNote.textContent = NO_ANSWER;
      });
  });

  // ----- pairing -----
  // The six digits are shown in two groups of three, the way the PC shows them.
  codeBox.addEventListener("input", function () {
    var digits = codeBox.value.replace(/\D/g, "").slice(0, 6);
    codeBox.value = digits.length > 3 ? digits.slice(0, 3) + " " + digits.slice(3) : digits;
  });

  byId("pair-form").addEventListener("submit", function (event) {
    event.preventDefault();
    problem.textContent = "";
    pairButton.disabled = true;
    post("/pair", { code: codeBox.value, name: byId("name").value }, false)
      .then(function (result) {
        if (result.status !== 200 || !result.data.token) {
          problem.textContent = result.data.error || "That did not work. Try again.";
          return;
        }
        token = String(result.data.token);
        keep(TOKEN_KEY, token);
        syncDeviceToken(token);
        myName = String((result.data.device && result.data.device.name) || "");
        keep(NAME_KEY, myName);
        codeBox.value = "";
        enter("");
      })
      .catch(function () { problem.textContent = "She could not be reached. Is the PC on?"; })
      .then(function () { pairButton.disabled = false; });
  });
`;
