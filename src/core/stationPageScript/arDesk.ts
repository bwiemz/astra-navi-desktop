/** AR Desk Mode rear-camera, WebXR hit-test probe, and VRM preview controls. */
export const STATION_SCRIPT_AR_DESK = String.raw`  // ----- AR Desk Mode (getUserMedia rear camera + WebXR hit-test probe + simulated desk fallback) -----
  function syncArCanvasSize() {
    if (!arCanvas) return;
    var w = Math.max(320, window.innerWidth || 390);
    var h = Math.max(320, window.innerHeight || 720);
    if (arCanvas.width !== w || arCanvas.height !== h) {
      arCanvas.width = w;
      arCanvas.height = h;
    }
  }

  function renderArFrame(tSec) {
    syncArCanvasSize();
    var ctx = arCanvas.getContext("2d");
    if (!ctx) return;
    var w = arCanvas.width || 390;
    var h = arCanvas.height || 720;
    ctx.clearRect(0, 0, w, h);

    // Graceful desk surface simulator backdrop when physical camera is unavailable or denied.
    if (arState.cameraMode !== "live") {
      var bg = ctx.createLinearGradient(0, 0, 0, h);
      bg.addColorStop(0, "#151a36");
      bg.addColorStop(0.48, "#202952");
      bg.addColorStop(0.5, "#2b2439");
      bg.addColorStop(1, "#171422");
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, w, h);
      // Perspective desk surface grid
      var horizonY = h * 0.46;
      ctx.strokeStyle = "rgba(89, 200, 245, 0.28)";
      ctx.lineWidth = 1.5;
      for (var row = 1; row <= 8; row += 1) {
        var frac = (row * row) / 64;
        var y = horizonY + frac * (h - horizonY);
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
      }
      for (var col = -5; col <= 5; col += 1) {
        ctx.beginPath();
        ctx.moveTo(w * 0.5 + col * 24, horizonY);
        ctx.lineTo(w * 0.5 + col * (w * 0.24), h);
        ctx.stroke();
      }
    }

    var ax = w * arState.xFrac;
    var ay = h * arState.yFrac;
    var baseSize = Math.min(w, h) * 0.48 * arState.scale;

    // Grounded elliptical desk contact shadow directly below Astra
    var shadowY = ay + baseSize * 0.45;
    var shadowRx = baseSize * 0.34;
    var shadowRy = baseSize * 0.095;
    var shGrad = ctx.createRadialGradient(ax, shadowY, shadowRx * 0.1, ax, shadowY, shadowRx);
    shGrad.addColorStop(0, "rgba(9, 11, 26, 0.58)");
    shGrad.addColorStop(0.65, "rgba(9, 11, 26, 0.24)");
    shGrad.addColorStop(1, "rgba(9, 11, 26, 0)");
    ctx.fillStyle = shGrad;
    ctx.beginPath();
    ctx.ellipse(ax, shadowY, shadowRx, shadowRy, 0, 0, Math.PI * 2);
    ctx.fill();

    // Placement ring pulse when freshly tapped/repositioned
    var sincePlace = Date.now() - arState.reticleAt;
    if (sincePlace >= 0 && sincePlace < 1200) {
      var prog = sincePlace / 1200;
      ctx.strokeStyle = "rgba(255, 226, 122, " + (1 - prog) + ")";
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.ellipse(ax, shadowY, shadowRx * (0.6 + prog * 0.9), shadowRy * (0.6 + prog * 0.9), 0, 0, Math.PI * 2);
      ctx.stroke();
    }

    if (!drawSample2dRig(ctx, ax, ay, baseSize, avatarState, tSec)) {
      drawAstraSprite(ctx, ax, ay, baseSize, avatarState, tSec);
    }
  }

  function enterArMode() {
    if (!arOverlay || arState.active) return;
    arState.active = true;
    arState.reticleAt = Date.now();
    arOverlay.hidden = false;
    arOverlay.dataset.active = "yes";
    arOverlay.dataset.camera = "starting";
    if (arToggle) arToggle.dataset.active = "yes";
    if (arMoodPill) arMoodPill.textContent = avatarState.expression;
    if (arModePill) arModePill.textContent = "Starting camera…";
    if (arHint) arHint.textContent = "Tap desk to place Astra, drag to move, pinch or use -/+ to scale.";
    startAvatarLoop();
    renderAvatarOnce();

    function startCameraPassthrough(xrNote) {
      if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
        arState.cameraMode = "fallback";
        arOverlay.dataset.camera = "fallback";
        if (arModePill) arModePill.textContent = xrNote || "Desk fallback (no camera)";
        renderAvatarOnce();
        return;
      }
      navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false })
        .then(function (stream) {
          if (!arState.active) {
            stream.getTracks().forEach(function (t) { t.stop(); });
            return;
          }
          arState.stream = stream;
          arState.cameraMode = "live";
          arOverlay.dataset.camera = "live";
          if (arVideo) {
            arVideo.srcObject = stream;
            if (typeof arVideo.play === "function") arVideo.play().catch(function () {});
          }
          if (arModePill) arModePill.textContent = xrNote || "Camera passthrough";
          renderAvatarOnce();
        })
        .catch(function () {
          if (!arState.active) return;
          arState.cameraMode = "fallback";
          arOverlay.dataset.camera = "fallback";
          if (arModePill) arModePill.textContent = "Desk fallback (camera off)";
          renderAvatarOnce();
        });
    }

    if (navigator.xr && typeof navigator.xr.isSessionSupported === "function") {
      navigator.xr.isSessionSupported("immersive-ar")
        .then(function (supported) {
          if (!arState.active) return;
          if (supported && typeof navigator.xr.requestSession === "function") {
            return navigator.xr.requestSession("immersive-ar", { optionalFeatures: ["hit-test", "dom-overlay"], domOverlay: { root: arOverlay } })
              .then(function (xrSession) {
                if (!arState.active) { xrSession.end().catch(function () {}); return; }
                arState.xrSession = xrSession;
                arState.cameraMode = "webxr";
                arOverlay.dataset.camera = "webxr";
                if (arModePill) arModePill.textContent = "WebXR Hit-Test AR";
                xrSession.addEventListener("end", function () { arState.xrSession = null; });
              })
              .catch(function () { startCameraPassthrough("Camera passthrough"); });
          }
          startCameraPassthrough("Camera passthrough");
        })
        .catch(function () { startCameraPassthrough("Camera passthrough"); });
    } else {
      startCameraPassthrough("Camera passthrough");
    }
  }

  function exitArMode() {
    if (!arState.active) return;
    arState.active = false;
    arState.cameraMode = "idle";
    arState.pointers = {};
    arState.dragStart = null;
    if (arState.stream) {
      try { arState.stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) { /* ignore */ }
      arState.stream = null;
    }
    if (arVideo) { try { arVideo.srcObject = null; } catch (e) { /* ignore */ } }
    if (arState.xrSession) {
      try { arState.xrSession.end().catch(function () {}); } catch (e) { /* ignore */ }
      arState.xrSession = null;
    }
    if (arOverlay) {
      arOverlay.hidden = true;
      arOverlay.dataset.active = "no";
      arOverlay.dataset.camera = "idle";
    }
    if (arToggle) arToggle.dataset.active = "";
  }

  function toggleVrmPreview() {
    if (!avatarState.vrmAvailable) return;
    avatarState.vrmMode = !avatarState.vrmMode;
    if (pocketStage) pocketStage.dataset.mode = avatarState.vrmMode ? "vrm" : "2d";
    if (vrmPreview) vrmPreview.hidden = !avatarState.vrmMode;
    if (vrmToggle) vrmToggle.dataset.active = avatarState.vrmMode ? "yes" : "";
    if (!avatarState.vrmMode) {
      renderAvatarOnce();
      return;
    }
    if (avatarState.vrmLoadedInfo) {
      if (vrmStatus) vrmStatus.textContent = avatarState.vrmLoadedInfo;
      return;
    }
    if (!token || !session) return;
    if (vrmStatus) vrmStatus.textContent = "Fetching local VRM…";
    fetch("/api/avatar/vrm", {
      headers: { Authorization: "Bearer " + token, "X-Session": session },
      cache: "no-store"
    })
      .then(function (resp) {
        if (!resp.ok) throw new Error("HTTP " + resp.status);
        var modelName = resp.headers.get("x-avatar-name") || "Local VRM";
        return resp.arrayBuffer().then(function (buf) { return { name: modelName, bytes: buf.byteLength }; });
      })
      .then(function (info) {
        var kb = Math.max(1, Math.round(info.bytes / 1024));
        avatarState.vrmLoadedInfo = info.name + " (" + kb + " KB GLB) · " + avatarState.expression;
        if (vrmStatus) vrmStatus.textContent = avatarState.vrmLoadedInfo;
      })
      .catch(function () {
        avatarState.vrmMode = false;
        if (vrmPreview) vrmPreview.hidden = true;
        if (pocketStage) pocketStage.dataset.mode = "2d";
        if (vrmToggle) vrmToggle.dataset.active = "";
      });
  }

  if (arToggle) arToggle.addEventListener("click", enterArMode);
  if (arExit) arExit.addEventListener("click", exitArMode);
  if (vrmToggle) vrmToggle.addEventListener("click", toggleVrmPreview);
  if (stageCollapse) {
    stageCollapse.addEventListener("click", function () {
      if (!pocketStage) return;
      var collapsed = pocketStage.classList.toggle("collapsed");
      stageCollapse.textContent = collapsed ? "Show" : "Hide";
      stageCollapse.setAttribute("aria-expanded", collapsed ? "false" : "true");
    });
  }
  if (arScaleDown) {
    arScaleDown.addEventListener("click", function () {
      arState.scale = Math.max(0.45, Number((arState.scale - 0.15).toFixed(2)));
      renderAvatarOnce();
    });
  }
  if (arScaleUp) {
    arScaleUp.addEventListener("click", function () {
      arState.scale = Math.min(2.2, Number((arState.scale + 0.15).toFixed(2)));
      renderAvatarOnce();
    });
  }
  if (arReset) {
    arReset.addEventListener("click", function () {
      arState.xFrac = 0.5;
      arState.yFrac = 0.62;
      arState.scale = 1.0;
      arState.reticleAt = Date.now();
      renderAvatarOnce();
    });
  }
  if (arCanvas) {
    arCanvas.addEventListener("pointerdown", function (ev) {
      if (!arState.active) return;
      var rect = arCanvas.getBoundingClientRect ? arCanvas.getBoundingClientRect() : { left: 0, top: 0, width: 390, height: 720 };
      var w = rect.width || arCanvas.width || 390;
      var h = rect.height || arCanvas.height || 720;
      var px = (ev.clientX || 0) - rect.left;
      var py = (ev.clientY || 0) - rect.top;
      arState.pointers[ev.pointerId || 1] = { x: px, y: py };
      var keys = Object.keys(arState.pointers);
      if (keys.length === 1) {
        arState.xFrac = Math.max(0.12, Math.min(0.88, px / w));
        arState.yFrac = Math.max(0.22, Math.min(0.82, py / h));
        arState.reticleAt = Date.now();
        arState.dragStart = { x: px, y: py };
        renderAvatarOnce();
      } else if (keys.length === 2) {
        var p1 = arState.pointers[keys[0]];
        var p2 = arState.pointers[keys[1]];
        arState.pinchStartDist = Math.hypot(p2.x - p1.x, p2.y - p1.y) || 1;
        arState.pinchStartScale = arState.scale;
      }
    });
    arCanvas.addEventListener("pointermove", function (ev) {
      if (!arState.active) return;
      var pid = ev.pointerId || 1;
      if (!arState.pointers[pid]) return;
      var rect = arCanvas.getBoundingClientRect ? arCanvas.getBoundingClientRect() : { left: 0, top: 0, width: 390, height: 720 };
      var w = rect.width || arCanvas.width || 390;
      var h = rect.height || arCanvas.height || 720;
      var px = (ev.clientX || 0) - rect.left;
      var py = (ev.clientY || 0) - rect.top;
      arState.pointers[pid] = { x: px, y: py };
      var keys = Object.keys(arState.pointers);
      if (keys.length === 1) {
        arState.xFrac = Math.max(0.12, Math.min(0.88, px / w));
        arState.yFrac = Math.max(0.22, Math.min(0.82, py / h));
        renderAvatarOnce();
      } else if (keys.length >= 2) {
        var p1 = arState.pointers[keys[0]];
        var p2 = arState.pointers[keys[1]];
        var dist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
        if (arState.pinchStartDist > 0 && dist > 0) {
          arState.scale = Math.max(0.45, Math.min(2.2, arState.pinchStartScale * (dist / arState.pinchStartDist)));
          renderAvatarOnce();
        }
      }
    });
    function releaseArPointer(ev) {
      delete arState.pointers[ev.pointerId || 1];
      if (Object.keys(arState.pointers).length < 2) arState.pinchStartDist = 0;
    }
    arCanvas.addEventListener("pointerup", releaseArPointer);
    arCanvas.addEventListener("pointercancel", releaseArPointer);
    arCanvas.addEventListener("wheel", function (ev) {
      if (!arState.active) return;
      if (ev.preventDefault) ev.preventDefault();
      var delta = (ev.deltaY || 0) > 0 ? -0.08 : 0.08;
      arState.scale = Math.max(0.45, Math.min(2.2, arState.scale + delta));
      renderAvatarOnce();
    }, { passive: false });
  }
`;
