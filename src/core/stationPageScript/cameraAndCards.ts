/** Mission approval card primitives and phone camera borrow request flows. */
export const STATION_SCRIPT_CAMERA_AND_CARDS = String.raw`  // ----- a mission's step, waiting for a yes or a no -----
  // Everything on a card is put there as text. Nothing answers one but a tap on one of
  // its two buttons: not Enter in the message box, not signing in, not a tap elsewhere.
  function piece(tag, name, text) {
    var made = document.createElement(tag);
    made.className = name;
    made.textContent = text;
    return made;
  }

  var asksHead = piece("p", "asks-head", "");

  // A card that has only just appeared cannot be answered yet: a finger already on its
  // way to something else (the sign-in button, another card) must not land on "Allow".
  var CARD_WAKES_MS = 800;

  function wakeLater(id, card) {
    clearTimeout(card.wake);
    card.ready = false;
    card.allow.disabled = true;
    card.deny.disabled = true;
    if (card.pcOnly) return;
    card.wake = setTimeout(function () {
      if (cards[id] !== card || card.busy || card.done || card.pcOnly) return;
      card.ready = true;
      card.allow.disabled = false;
      card.deny.disabled = false;
    }, CARD_WAKES_MS);
  }

  function restCards() {
    Object.keys(cards).forEach(function (id) {
      var card = cards[id];
      if (!card.busy && !card.done) wakeLater(id, card);
    });
    restCameraCards();
  }

  function dropCards() {
    Object.keys(cards).forEach(function (id) { clearTimeout(cards[id].wake); });
    cards = {};
    asks.textContent = "";
    asks.hidden = true;
    dropCameraCards();
  }

  // ----- phone camera borrow requests -----
  var cameraHead = piece("p", "asks-head", "");

  function cameraPurposeLabel(purpose) {
    if (purpose === "document_scan") return "Scan a document";
    if (purpose === "two_factor_qr") return "Capture a 2FA QR code";
    return "Take a snapshot";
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

  function dropCameraCards() {
    Object.keys(cameraCards).forEach(function (id) { clearTimeout(cameraCards[id].wake); });
    cameraCards = {};
    activeCameraCaptureId = null;
    if (cameraAsks) {
      cameraAsks.textContent = "";
      cameraAsks.hidden = true;
    }
  }

  function countCameraCards() {
    var many = Object.keys(cameraCards).length;
    if (many === 0) { dropCameraCards(); return; }
    cameraHead.textContent = many === 1
      ? "PC requested your phone camera"
      : many + " camera requests waiting";
  }

  function removeCameraCard(id) {
    var card = cameraCards[id];
    if (!card) return;
    delete cameraCards[id];
    clearTimeout(card.wake);
    if (activeCameraCaptureId === id) activeCameraCaptureId = null;
    if (cameraAsks && card.root.parentNode === cameraAsks) cameraAsks.removeChild(card.root);
    countCameraCards();
  }

  function settleCameraCard(id, words) {
    var card = cameraCards[id];
    if (!card) return;
    card.busy = false;
    card.done = true;
    card.row.hidden = true;
    card.note.textContent = words;
    setTimeout(function () { if (cameraCards[id] === card) removeCameraCard(id); }, 4000);
  }

  function resetCameraCardBusy(id, words) {
    var card = cameraCards[id];
    if (!card || card.done) return;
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
    card.note.textContent = "Uploading frame over TLS…";
    var payload = {
      requestId: id,
      mimeType: mimeType,
      dataBase64: dataBase64
    };
    if (card.nonce) payload.nonce = card.nonce;
    post("/api/camera/upload", payload, true)
      .then(function (result) {
        if (cameraCards[id] !== card) return;
        if (refused(result.status, result.data)) return;
        if (result.status === 200) {
          settleCameraCard(id, "Photo sent to your PC (read in memory only).");
          return;
        }
        resetCameraCardBusy(id, result.data.error || "Photo upload was refused (" + result.status + ").");
      })
      .catch(function () {
        if (cameraCards[id] === card) resetCameraCardBusy(id, NO_ANSWER);
      });
  }

  function readCameraFileFallback(id, file) {
    if (typeof FileReader !== "function") {
      resetCameraCardBusy(id, "This browser cannot read the captured photo.");
      return;
    }
    var mime = String(file.type || "").toLowerCase();
    if (mime !== "image/jpeg" && mime !== "image/png") {
      resetCameraCardBusy(id, "Only JPEG or PNG photos can be uploaded.");
      return;
    }
    var readerObj = new FileReader();
    readerObj.onload = function () {
      var raw = String(readerObj.result || "");
      var comma = raw.indexOf(",");
      if (comma < 0) {
        resetCameraCardBusy(id, "Could not encode photo.");
        return;
      }
      uploadCameraImage(id, mime, raw.slice(comma + 1));
    };
    readerObj.onerror = function () {
      resetCameraCardBusy(id, "Could not read photo.");
    };
    readerObj.readAsDataURL(file);
  }

  function encodeAndUploadCameraFile(id, file) {
    var card = cameraCards[id];
    if (!card || card.done) return;
    card.busy = true;
    card.take.disabled = true;
    card.decline.disabled = true;
    card.note.textContent = "Preparing photo…";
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
      card.note.textContent = "Opening camera…";
      try {
        app.requestCameraFrame(id, card.purpose, token);
      } catch (e) {
        resetCameraCardBusy(id, "Could not open camera.");
      }
      return;
    }
    if (!cameraFile) {
      resetCameraCardBusy(id, "Camera capture is not available on this browser.");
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
          settleCameraCard(id, "Declined. No photo was taken.");
          return;
        }
        resetCameraCardBusy(id, result.data.error || "Could not decline request.");
      })
      .catch(function () {
        if (cameraCards[id] === card) resetCameraCardBusy(id, NO_ANSWER);
      });
  }

  function showCameraCard(given) {
    if (!cameraAsks) return;
    var id = String((given && given.requestId) || "");
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(id) || cameraCards[id]) return;
    if (Object.keys(cameraCards).length === 0) {
      cameraAsks.textContent = "";
      cameraAsks.appendChild(cameraHead);
    }
    var purpose = String((given && given.purpose) || "snapshot");
    var facing = given && (given.facing === "front" || given.facing === "back") ? given.facing : "back";
    var nonce = given && typeof given.nonce === "string" ? given.nonce : "";
    var root = document.createElement("article");
    root.className = "ask";
    root.dataset.id = id;
    root.appendChild(piece("p", "ask-mission", "Camera borrow (" + purpose + ", " + facing + " camera)"));
    root.appendChild(piece("h3", "ask-title", cameraPurposeLabel(purpose)));
    root.appendChild(piece("p", "ask-reason", "One single-use photo is sent over TLS to your PC and read in memory. Nothing is saved on your PC unless you ask."));
    var row = document.createElement("div");
    row.className = "ask-buttons";
    var decline = piece("button", "quiet", "Decline");
    var take = piece("button", "", "Take photo");
    decline.type = "button";
    take.type = "button";
    decline.disabled = true;
    take.disabled = true;
    row.appendChild(decline);
    row.appendChild(take);
    root.appendChild(row);
    var note = piece("p", "ask-note", "");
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
    if (navigator.vibrate) navigator.vibrate([60, 40, 60]);
  }

  function loadPendingCameraRequests() {
    if (!token || !session) return;
    ask("GET", "/api/camera/pending", null, true)
      .then(function (result) {
        if (refused(result.status, result.data)) return;
        if (result.status !== 200 || !Array.isArray(result.data.requests)) return;
        result.data.requests.forEach(function (req) { showCameraCard(req); });
      })
      .catch(function () { /* SSE delivers active requests too */ });
  }

  if (cameraFile) {
    cameraFile.addEventListener("change", function () {
      var id = activeCameraCaptureId;
      activeCameraCaptureId = null;
      var files = cameraFile.files;
      var chosen = files && files[0] ? files[0] : null;
      if (!id || !cameraCards[id] || !chosen) return;
      encodeAndUploadCameraFile(id, chosen);
    });
  }

  window.astraNaviCameraReady = window.aiChanCameraReady = function (reqId, mimeType, base64OrNull) {
    var id = String(reqId || activeCameraCaptureId || "");
    activeCameraCaptureId = null;
    if (!id || !cameraCards[id]) return;
    if (base64OrNull) {
      uploadCameraImage(id, String(mimeType || "image/jpeg"), String(base64OrNull));
      return;
    }
    settleCameraCard(id, "Photo sent to your PC (read in memory only).");
  };

  window.astraNaviCameraError = window.aiChanCameraError = function (msg) {
    var id = activeCameraCaptureId;
    activeCameraCaptureId = null;
    if (id && cameraCards[id]) {
      resetCameraCardBusy(id, String(msg || "Camera capture failed."));
    } else if (msg) {
      add("caution", String(msg), "");
    }
  };
`;
