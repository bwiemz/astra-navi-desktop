/** Her drawn portrait, her pictures after signing in, and where she stands. */
export const STATION_SCRIPT_AVATAR_RIG = String.raw`  // ----- her drawn portrait -----
  var MOOD_POSTURES = {
    neutral: { name: "neutral", tilt: 0, energy: 1.0, aura: "#59c8f5", halo: "#ffe27a" },
    happy: { name: "perk", tilt: 5, energy: 1.15, aura: "#ffe27a", halo: "#ff6fa3" },
    excited: { name: "perk", tilt: 7, energy: 1.38, aura: "#ffe27a", halo: "#59c8f5" },
    thinking: { name: "tilt", tilt: -8, energy: 0.9, aura: "#59c8f5", halo: "#9be2ff" },
    surprised: { name: "lean-in", tilt: 3, energy: 1.32, aura: "#ff6fa3", halo: "#ffe27a" },
    smug: { name: "tilt", tilt: 9, energy: 1.05, aura: "#ff6fa3", halo: "#ffe27a" },
    worried: { name: "slump", tilt: -5, energy: 0.8, aura: "#c9cbe0", halo: "#8ea8e8" },
    sad: { name: "slump", tilt: -9, energy: 0.72, aura: "#b8bcd6", halo: "#7f8fb5" }
  };
  var avatarState = {
    mood: "neutral",
    expression: "calm",
    posture: "neutral",
    headTiltDeg: 0,
    energyScale: 1.0,
    viseme: "closed",
    visemeUntil: 0,
    speaking: false,
    thinking: false,
    dndActive: false,
    dndReasons: [],
    gameActive: false,
    gameName: null,
    presenceState: "unknown",
    unreadNotifications: 0,
    queuedNotifications: 0,
    vrmAvailable: false,
    vrmMode: false,
    vrmLoadedInfo: null
  };
  var avatarTimer = 0;

  // Shared MIT sample-2d-rig schema & allowlisted layer compositor (mirrors src/shared/sample2dRig.ts & rig2dSchema.ts).
  var SAMPLE_2D_RIG_PREFIX = "/assets/sample-2d-rig/";
  var SAMPLE_2D_RIG_IDLE_BOB = { amplitudePx: 3.5, periodSec: 3.6, swayDeg: 1.8 };
  var SAMPLE_2D_RIG_MOOD_OVERLAYS = {
    neutral: "layers/expr_neutral.svg",
    happy: "layers/expr_happy.svg",
    thinking: "layers/expr_thinking.svg",
    worried: "layers/expr_worried.svg",
    excited: "layers/expr_excited.svg",
    smug: "layers/expr_smug.svg",
    surprised: "layers/expr_surprised.svg",
    sad: "layers/expr_sad.svg"
  };
  var SAMPLE_2D_RIG_EXPRESSIONS = {
    neutral: "layers/expr_neutral.svg",
    happy: "layers/expr_happy.svg",
    warm: "layers/expr_excited.svg",
    focused: "layers/expr_smug.svg",
    thinking: "layers/expr_thinking.svg",
    surprised: "layers/expr_surprised.svg",
    sleepy: "layers/expr_sad.svg",
    alert: "layers/expr_worried.svg"
  };
  var SAMPLE_2D_RIG_BLUSH_OPACITY = {
    neutral: 0.65,
    happy: 0.85,
    warm: 0.9,
    focused: 0.45,
    thinking: 0.45,
    surprised: 0.75,
    sleepy: 0.4,
    alert: 0.5
  };
  var SAMPLE_2D_RIG_MOUTH_VISEMES = {
    closed: "layers/mouth_closed.svg",
    aa: "layers/mouth_a.svg",
    ih: "layers/mouth_i.svg",
    ou: "layers/mouth_u.svg",
    ee: "layers/mouth_e.svg",
    oh: "layers/mouth_o.svg"
  };
  var SAMPLE_2D_RIG_SVG_ASSETS = [
    "layers/base.svg",
    "layers/blush.svg",
    "layers/body.svg",
    "layers/brows.svg",
    "layers/expr_excited.svg",
    "layers/expr_happy.svg",
    "layers/expr_neutral.svg",
    "layers/expr_sad.svg",
    "layers/expr_smug.svg",
    "layers/expr_surprised.svg",
    "layers/expr_thinking.svg",
    "layers/expr_worried.svg",
    "layers/eyes_blink.svg",
    "layers/eyes_open.svg",
    "layers/mouth_a.svg",
    "layers/mouth_closed.svg",
    "layers/mouth_e.svg",
    "layers/mouth_i.svg",
    "layers/mouth_o.svg",
    "layers/mouth_u.svg"
  ];
  var sampleRigImages = Object.create(null);
  var sampleRigPreloadStarted = false;

  function normalizeSample2dMood(raw) {
    var k = String(raw || "").trim().toLowerCase();
    if (k === "warm") return "excited";
    if (k === "focused") return "smug";
    if (k === "sleepy") return "sad";
    if (k === "alert") return "worried";
    if (SAMPLE_2D_RIG_MOOD_OVERLAYS[k]) return k;
    return "neutral";
  }

  function normalizeSample2dExpression(raw) {
    var k = String(raw || "").trim().toLowerCase();
    if (k === "excited") return "warm";
    if (k === "smug") return "focused";
    if (k === "sad") return "sleepy";
    if (k === "worried") return "alert";
    if (SAMPLE_2D_RIG_EXPRESSIONS[k]) return k;
    return "neutral";
  }

  function normalizeSample2dVisemeKey(raw) {
    var k = String(raw || "").trim().toLowerCase();
    if (k === "a" || k === "aa") return "aa";
    if (k === "i" || k === "ih") return "ih";
    if (k === "u" || k === "ou") return "ou";
    if (k === "e" || k === "ee") return "ee";
    if (k === "o" || k === "oh") return "oh";
    return "closed";
  }

  function resolveSample2dRigFrame(opts) {
    var input = opts || {};
    var mood = normalizeSample2dMood(input.mood);
    var expr = normalizeSample2dExpression(input.mood);
    var blink = typeof input.blink === "number" ? input.blink >= 0.55 : Boolean(input.blink);
    var mouthKey = "closed";
    if (input.speaking !== false) {
      if (input.viseme !== undefined && input.viseme !== null && String(input.viseme).trim() !== "") {
        mouthKey = normalizeSample2dVisemeKey(input.viseme);
      } else if (input.speaking === true) {
        mouthKey = "aa";
      }
    }
    var overlayAsset = SAMPLE_2D_RIG_EXPRESSIONS[expr] || SAMPLE_2D_RIG_MOOD_OVERLAYS[mood] || SAMPLE_2D_RIG_EXPRESSIONS.neutral;
    var blushOpacity = typeof SAMPLE_2D_RIG_BLUSH_OPACITY[expr] === "number" ? SAMPLE_2D_RIG_BLUSH_OPACITY[expr] : 0.65;
    var eyesAsset = blink ? "layers/eyes_blink.svg" : "layers/eyes_open.svg";
    var mouthAsset = SAMPLE_2D_RIG_MOUTH_VISEMES[mouthKey] || "layers/mouth_closed.svg";
    return {
      rigId: "sample-2d-rig",
      schemaVersion: 1,
      mood: mood,
      expression: expr,
      blink: blink,
      mouthViseme: mouthKey,
      layers: [
        { id: "halo-base", role: "base", asset: "layers/base.svg", url: SAMPLE_2D_RIG_PREFIX + "layers/base.svg", zIndex: 0, opacity: 1 },
        { id: "body", role: "body", asset: "layers/body.svg", url: SAMPLE_2D_RIG_PREFIX + "layers/body.svg", zIndex: 10, opacity: 1 },
        { id: "blush", role: "overlay", asset: "layers/blush.svg", url: SAMPLE_2D_RIG_PREFIX + "layers/blush.svg", zIndex: 20, opacity: blushOpacity },
        { id: "eyes", role: "eyes", asset: eyesAsset, url: SAMPLE_2D_RIG_PREFIX + eyesAsset, zIndex: 30, opacity: 1 },
        { id: "brows", role: "brows", asset: "layers/brows.svg", url: SAMPLE_2D_RIG_PREFIX + "layers/brows.svg", zIndex: 40, opacity: 1 },
        { id: "mouth", role: "mouth", asset: mouthAsset, url: SAMPLE_2D_RIG_PREFIX + mouthAsset, zIndex: 50, opacity: 1 },
        { id: "mood-overlay", role: "overlay", asset: overlayAsset, url: SAMPLE_2D_RIG_PREFIX + overlayAsset, zIndex: 60, opacity: 0.95 }
      ]
    };
  }

  function isRigImageReady(img) {
    if (!img) return false;
    if (img.__astraFailed) return false;
    if (img.complete === true && ((img.naturalWidth || 0) > 0 || (img.width || 0) > 0)) return true;
    return img.__astraLoaded === true;
  }

  function ensureSample2dRigPreloaded() {
    if (sampleRigPreloadStarted) return;
    if (typeof window === "undefined" || !window || typeof window.Image !== "function") return;
    sampleRigPreloadStarted = true;
    var ImageCtor = window.Image;
    for (var i = 0; i < SAMPLE_2D_RIG_SVG_ASSETS.length; i += 1) {
      (function (relPath) {
        try {
          var img = new ImageCtor();
          img.decoding = "async";
          img.onload = function () {
            img.__astraLoaded = true;
            renderAvatarOnce();
          };
          img.onerror = function () {
            img.__astraFailed = true;
          };
          sampleRigImages[relPath] = img;
          img.src = SAMPLE_2D_RIG_PREFIX + relPath;
        } catch (e) {
          /* graceful fallback to procedural 2D sprite */
        }
      })(SAMPLE_2D_RIG_SVG_ASSETS[i]);
    }
  }

  function drawSample2dRig(ctx, cx, cy, size, state, tSec) {
    ensureSample2dRigPreloaded();
    if (!sampleRigPreloadStarted || typeof ctx.drawImage !== "function") return false;
    var blinkPhase = tSec % 3.4;
    var blinkActive = state.blink === true || blinkPhase > 3.24;
    var activeViseme = (Date.now() < state.visemeUntil)
      ? state.viseme
      : (state.speaking ? "A" : "closed");
    var frame = resolveSample2dRigFrame({
      mood: state.mood,
      speaking: Boolean(state.speaking || activeViseme !== "closed"),
      viseme: activeViseme,
      blink: blinkActive
    });

    // Require core silhouette, eyes, and mouth SVG layers before switching from procedural fallback.
    var bodyImg = sampleRigImages["layers/body.svg"];
    var eyesLayer = frame.layers[3];
    var mouthLayer = frame.layers[5];
    if (
      !isRigImageReady(bodyImg) ||
      !isRigImageReady(eyesLayer && sampleRigImages[eyesLayer.asset]) ||
      !isRigImageReady(mouthLayer && sampleRigImages[mouthLayer.asset])
    ) {
      return false;
    }

    var scale = size / 220;
    var bobPhase = (tSec / SAMPLE_2D_RIG_IDLE_BOB.periodSec) * Math.PI * 2;
    var bobY = Math.sin(bobPhase) * SAMPLE_2D_RIG_IDLE_BOB.amplitudePx * scale * (state.energyScale || 1);
    var excitedHop = state.mood === "excited" ? Math.abs(Math.sin(tSec * 5.2)) * -5 * scale : 0;
    var tiltRad = (((state.headTiltDeg || 0) * 0.35 + Math.sin(tSec * 1.3) * 1.1) * Math.PI) / 180;
    var half = size * 0.5;

    ctx.save();
    ctx.translate(cx, cy + bobY + excitedHop);
    ctx.rotate(tiltRad);
    for (var i = 0; i < frame.layers.length; i += 1) {
      var layer = frame.layers[i];
      var layerImg = sampleRigImages[layer.asset];
      if (!isRigImageReady(layerImg)) continue;
      ctx.globalAlpha = layer.opacity;
      ctx.drawImage(layerImg, -half, -half, size, size);
    }
    ctx.globalAlpha = 1;
    ctx.restore();
    return true;
  }
  var arState = {
    active: false,
    cameraMode: "idle",
    stream: null,
    xrSession: null,
    placed: true,
    xFrac: 0.5,
    yFrac: 0.62,
    scale: 1.0,
    reticleAt: 0,
    pointers: {},
    dragStart: null,
    pinchStartDist: 0,
    pinchStartScale: 1.0
  };

  // ----- how she is, in words -----
  var MOOD_FACES = {
    happy: "happy", excited: "happy", smug: "happy", surprised: "happy",
    thinking: "thinking", worried: "worried", sad: "worried"
  };
  var FACE_WORDS = {
    neutral: "Astra is here", happy: "Astra is happy", thinking: "Astra is thinking", worried: "Astra is worried"
  };
  function isLost() { return link.dataset.state === "lost"; }
  function faceNow() {
    if (isLost()) return "worried";
    if (activity.dataset.kind) return "thinking";
    return MOOD_FACES[avatarState.mood] || "neutral";
  }

  function syncHerStatus() {
    var running = runningTask();
    setWords(pocketStatus, activity.dataset.words || (running ? running.title : "Nothing right now"));
    var byHand = avatarState.dndReasons.indexOf("manual") !== -1;
    quietSwitch.checked = byHand;
    setWords(pocketDnd,
      avatarState.gameActive ? "On while you play" + (avatarState.gameName ? " " + avatarState.gameName : "")
      : byHand ? "On until you turn it off"
      : avatarState.dndActive ? "On, because your PC asks for quiet"
      : "Off");
    var held = avatarState.queuedNotifications;
    setWords(quietNote, held > 0 ? held + (held === 1 ? " notice waits" : " notices wait") + " until it is over." : "");
    var presence = avatarState.presenceState;
    setWords(pocketPresence, presence === "unknown" ? "" : "At the PC: " + presence);
    pocketPresence.hidden = presence === "unknown";
    vrmToggle.hidden = !avatarState.vrmAvailable;
    herMore.hidden = pocketPresence.hidden && pocketBrief.hidden && vrmToggle.hidden;
  }

  function applyCompanionSnapshot(snap) {
    if (!snap || typeof snap !== "object") return;
    if (snap.mood) setMood(String(snap.mood), snap.posture, snap.postureHint);
    noteQuiet(snap);
    avatarState.unreadNotifications = Number(snap.unreadNotifications) || 0;
    if (snap.presence && snap.presence.state) avatarState.presenceState = String(snap.presence.state);
    if (typeof snap.vrmAvailable === "boolean") avatarState.vrmAvailable = snap.vrmAvailable;
    if (snap.meshStatus !== undefined) renderMeshStatus(snap.meshStatus);
    syncHerStatus();
  }

  function noteQuiet(state) {
    avatarState.dndActive = Boolean(state.dndActive !== undefined ? state.dndActive : state.active);
    var reasons = state.dndReasons || state.reasons;
    avatarState.dndReasons = Array.isArray(reasons) ? reasons : [];
    avatarState.gameActive = Boolean(state.gameActive);
    avatarState.gameName = state.gameName ? String(state.gameName) : null;
    if (state.queuedNotifications !== undefined) {
      avatarState.queuedNotifications = Number(state.queuedNotifications) || 0;
    }
  }

  quietSwitch.addEventListener("change", function () {
    var on = Boolean(quietSwitch.checked);
    quietNote.textContent = "";
    post("/api/companion/dnd", { manualDnd: on }, true)
      .then(function (result) {
        if (refused(result.status, result.data)) return;
        if (result.status === 200) noteQuiet(result.data);
        syncHerStatus();
        if (result.status !== 200) quietNote.textContent = result.data.error || "That did not work. Try again.";
      })
      .catch(function () { syncHerStatus(); quietNote.textContent = NO_ANSWER; });
  });

  // ----- her pictures -----
  // Only the PC has them, and only for the bundled character. They are asked for with the
  // same proof as everything else, held in the memory of this page and nowhere else, and
  // let go when the session ends. Without them the drawing stands in the same place.
  var PICTURES_AT = "/api/avatar/pictures/";
  var picturesOffered = false; // the PC has pictures of the character that is running
  var picturesOn = false;
  var pictureRun = 0;
  var pictureUrls = {};
  function pictureUrl(name) {
    if (!picturesOn || !token || !session) return "";
    if (pictureUrls[name] !== undefined) return pictureUrls[name];
    pictureUrls[name] = "";
    var run = pictureRun;
    fetch(PICTURES_AT + name + ".webp", {
      headers: { Authorization: "Bearer " + token, "X-Session": session },
      cache: "no-store"
    })
      .then(function (response) {
        if (!response.ok) throw new Error("HTTP " + response.status);
        return response.blob();
      })
      .then(function (blob) {
        if (run !== pictureRun) return;
        pictureUrls[name] = URL.createObjectURL(blob);
        syncHer();
      })
      .catch(function () { /* the drawing stays */ });
    return "";
  }

  function setPictures(on) {
    if (!on) {
      Object.keys(pictureUrls).forEach(function (name) {
        if (pictureUrls[name]) URL.revokeObjectURL(pictureUrls[name]);
      });
    } else {
      // What did not arrive the last time is asked for again.
      Object.keys(pictureUrls).forEach(function (name) { if (!pictureUrls[name]) delete pictureUrls[name]; });
    }
    if (!on) { pictureUrls = {}; pictureRun += 1; }
    picturesOn = on;
    syncHer();
  }

  // A picture in place of the drawing. Until the one for a new mood has arrived, the one
  // before it stays.
  function putPicture(host, canvas, name, words) {
    var url = name ? pictureUrl(name) : "";
    var shown = host.herPicture || null;
    if (shown && (!picturesOn || !name)) {
      host.removeChild(shown);
      host.herPicture = shown = null;
    }
    if (url) {
      if (!shown) {
        shown = document.createElement("img");
        shown.alt = words;
        shown.decoding = "async";
        host.appendChild(shown);
        host.herPicture = shown;
      }
      if (shown.herUrl !== url) { shown.herUrl = url; shown.src = url; }
    }
    canvas.hidden = Boolean(shown);
    host.dataset.drawn = shown ? "no" : "yes";
  }

  // Where she stands large: on the way in, at the start of the talk, or on her own page.
  function herPlace() {
    if (openSheets.indexOf(byId("her-sheet")) !== -1) return "her-slot-page";
    if (!pairView.hidden) return "her-slot-pair";
    if (!signView.hidden) return "her-slot-sign";
    return !talkView.hidden && !start.hidden ? "her-slot-start" : "";
  }

  var herDrawn = "";
  function syncHer() {
    var face = faceNow();
    var words = isLost() ? "Astra can't be reached" : FACE_WORDS[face];
    setWords(mood, words);
    setWords(pocketExpression, words);
    setWords(arMoodPill, words);
    setWords(byId("her-where"), isLost() ? "Your PC may be off or asleep." : "She's here, on your PC.");
    var place = herPlace();
    if (place && her.parentNode !== byId(place)) byId(place).appendChild(her);
    putPicture(mark, markDrawn, talkView.hidden ? "" : "face-" + face, "");
    if (shownCard !== null) putPicture(cards[shownCard].face, cards[shownCard].drawn, "face-" + face, "");
    if (place || arState.active) {
      var known = talkView.hidden ? "" : "full-" + face;
      putPicture(her, pocketAvatar, known, "Astra");
    }
    syncAvatarLoop();
    var drawn = [place, face, avatarState.mood, talkView.hidden, markDrawn.hidden, pocketAvatar.hidden, shownCard].join();
    if (drawn !== herDrawn) { herDrawn = drawn; renderAvatarOnce(); }
  }

  function driveVisemeFromText(delta) {
    var s = String(delta || "").toLowerCase();
    var v = "closed";
    for (var i = s.length - 1; i >= 0; i -= 1) {
      var ch = s[i];
      if (ch === "a") { v = "A"; break; }
      if (ch === "i" || ch === "y") { v = "I"; break; }
      if (ch === "u" || ch === "w") { v = "U"; break; }
      if (ch === "e") { v = "E"; break; }
      if (ch === "o") { v = "O"; break; }
    }
    if (v !== "closed") {
      avatarState.viseme = v;
      avatarState.visemeUntil = Date.now() + 260;
    }
  }

  function drawStar(ctx, x, y, outerR, innerR, points, fill, stroke) {
    ctx.beginPath();
    for (var i = 0; i < points * 2; i += 1) {
      var r = i % 2 === 0 ? outerR : innerR;
      var angle = (Math.PI * i) / points - Math.PI / 2;
      var px = x + Math.cos(angle) * r;
      var py = y + Math.sin(angle) * r;
      if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    ctx.closePath();
    if (fill) { ctx.fillStyle = fill; ctx.fill(); }
    if (stroke) { ctx.strokeStyle = stroke; ctx.stroke(); }
  }

  // Draws Astra Navi's layered 2D sprite rig (halo -> back hair -> body -> face -> eyes/blink -> brows -> mouth/viseme -> front bangs/hairpin -> mood overlays).
  function drawAstraSprite(ctx, cx, cy, size, state, tSec) {
    var palette = MOOD_POSTURES[state.mood] || MOOD_POSTURES.neutral;
    var s = size / 220;
    var breathe = Math.sin(tSec * (2.2 * state.energyScale)) * (2.4 * state.energyScale);
    var excitedHop = state.mood === "excited" ? Math.abs(Math.sin(tSec * 5.2)) * -7 : 0;
    var sadDroop = state.mood === "sad" ? 6 : (state.mood === "worried" ? 3 : 0);
    var tiltRad = ((state.headTiltDeg + Math.sin(tSec * 1.3) * 1.4) * Math.PI) / 180;
    // Blink cycle every ~3.4s for 140ms (disabled when happy crescent eyes already curved)
    var blinkPhase = tSec % 3.4;
    var blinkAmt = (blinkPhase > 3.24) ? Math.sin(((blinkPhase - 3.24) / 0.16) * Math.PI) : 0;
    var gazeX = state.mood === "thinking" ? 4.2 : Math.sin(tSec * 0.7) * 1.6;
    var gazeY = state.mood === "thinking" ? -2.4 : (state.mood === "sad" ? 2.2 : Math.cos(tSec * 0.5) * 0.8);
    var activeViseme = (Date.now() < state.visemeUntil) ? state.viseme : "closed";

    ctx.save();
    ctx.translate(cx, cy + breathe * s + excitedHop * s + sadDroop * s);
    ctx.scale(s, s);

    // Layer 0: Radiant halo & cosmic aura ring
    ctx.save();
    var haloGrad = ctx.createRadialGradient(0, -14, 18, 0, -14, 96);
    haloGrad.addColorStop(0, palette.aura + "55");
    haloGrad.addColorStop(1, palette.aura + "00");
    ctx.fillStyle = haloGrad;
    ctx.beginPath();
    ctx.arc(0, -14, 96, 0, Math.PI * 2);
    ctx.fill();
    ctx.rotate(tSec * (state.mood === "thinking" ? 0.9 : 0.25));
    ctx.strokeStyle = palette.halo;
    ctx.lineWidth = 3.2;
    ctx.setLineDash([12, 8]);
    ctx.beginPath();
    ctx.arc(0, -16, 76, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();

    // Layer 1: Back twin-tail hair silhouettes (moves softly with head tilt)
    ctx.save();
    ctx.rotate(tiltRad * 0.45);
    ctx.fillStyle = "#1b1f3b";
    ctx.strokeStyle = "#111428";
    ctx.lineWidth = 3;
    // Left twin-tail
    ctx.beginPath();
    ctx.moveTo(-46, -24);
    ctx.bezierCurveTo(-86, -8, -94, 48, -68, 84);
    ctx.bezierCurveTo(-56, 72, -48, 42, -42, 10);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    // Right twin-tail
    ctx.beginPath();
    ctx.moveTo(46, -24);
    ctx.bezierCurveTo(86, -8, 94, 48, 68, 84);
    ctx.bezierCurveTo(56, 72, 48, 42, 42, 10);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    // Cyan inner hair tips
    ctx.fillStyle = "#59c8f5";
    ctx.beginPath();
    ctx.ellipse(-70, 62, 7, 15, -0.25, 0, Math.PI * 2);
    ctx.ellipse(70, 62, 7, 15, 0.25, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // Layer 2: Shoulders & sailor-star collar
    ctx.save();
    ctx.fillStyle = "#262d59";
    ctx.strokeStyle = "#1b1f3b";
    ctx.lineWidth = 3.2;
    ctx.beginPath();
    ctx.moveTo(-54, 104);
    ctx.quadraticCurveTo(-48, 56, -18, 48);
    ctx.lineTo(18, 48);
    ctx.quadraticCurveTo(48, 56, 54, 104);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    // Crisp white/paper collar trim
    ctx.fillStyle = "#fffdf6";
    ctx.beginPath();
    ctx.moveTo(-34, 54);
    ctx.lineTo(0, 74);
    ctx.lineTo(34, 54);
    ctx.lineTo(24, 46);
    ctx.lineTo(0, 60);
    ctx.lineTo(-24, 46);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    // Blush bow ribbon
    ctx.fillStyle = "#ff6fa3";
    ctx.beginPath();
    ctx.moveTo(0, 72);
    ctx.lineTo(-14, 65);
    ctx.lineTo(-12, 81);
    ctx.closePath();
    ctx.moveTo(0, 72);
    ctx.lineTo(14, 65);
    ctx.lineTo(12, 81);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#ffe27a";
    ctx.beginPath();
    ctx.arc(0, 72, 4.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    // Neck
    ctx.fillStyle = "#ffe7d6";
    ctx.fillRect(-9, 36, 18, 18);
    ctx.restore();

    // Layer 3+: Head group (rotates with posture headTiltDeg)
    ctx.save();
    ctx.rotate(tiltRad);

    // Hair back dome
    ctx.fillStyle = "#1f254a";
    ctx.strokeStyle = "#111428";
    ctx.lineWidth = 3.2;
    ctx.beginPath();
    ctx.arc(0, -16, 58, Math.PI * 0.9, Math.PI * 2.1);
    ctx.quadraticCurveTo(58, 28, 38, 42);
    ctx.lineTo(-38, 42);
    ctx.quadraticCurveTo(-58, 28, -58, -16);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // Face oval
    ctx.fillStyle = "#fff0e5";
    ctx.strokeStyle = "#1b1f3b";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.ellipse(0, -2, 45, 47, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // Cheek blush
    var blushAlpha = (state.mood === "happy" || state.mood === "excited" || state.mood === "smug") ? 0.52 : 0.28;
    ctx.fillStyle = "rgba(255, 111, 163, " + blushAlpha + ")";
    ctx.beginPath();
    ctx.ellipse(-25, 11, 9, 5, -0.1, 0, Math.PI * 2);
    ctx.ellipse(25, 11, 9, 5, 0.1, 0, Math.PI * 2);
    ctx.fill();

    // Layer 4: Expressive Eyes
    function drawEye(ex, side) {
      ctx.save();
      ctx.translate(ex, -2);
      if (state.mood === "happy") {
        // Joyful smiling crescent arcs
        ctx.strokeStyle = "#1b1f3b";
        ctx.lineWidth = 4;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.arc(0, 4, 11, Math.PI * 1.12, Math.PI * 1.88);
        ctx.stroke();
        ctx.restore();
        return;
      }
      if (blinkAmt > 0.65) {
        ctx.strokeStyle = "#1b1f3b";
        ctx.lineWidth = 3.6;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(-11, 2);
        ctx.quadraticCurveTo(0, 6, 11, 2);
        ctx.stroke();
        ctx.restore();
        return;
      }
      var eyeH = state.mood === "surprised" ? 15 : (state.mood === "smug" ? 9 : 13) * (1 - blinkAmt * 0.7);
      // Sclera
      ctx.fillStyle = "#ffffff";
      ctx.strokeStyle = "#1b1f3b";
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      ctx.ellipse(0, 0, 11.5, Math.max(2.5, eyeH), 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // Iris (clipped inside eye)
      ctx.save();
      ctx.beginPath();
      ctx.ellipse(0, 0, 10.5, Math.max(2, eyeH - 1), 0, 0, Math.PI * 2);
      ctx.clip();
      var irisGrad = ctx.createLinearGradient(0, -10, 0, 12);
      irisGrad.addColorStop(0, "#1d2b6c");
      irisGrad.addColorStop(0.6, "#3a8fe8");
      irisGrad.addColorStop(1, "#7ee2ff");
      ctx.fillStyle = irisGrad;
      ctx.beginPath();
      ctx.ellipse(gazeX, gazeY, 8.2, 10.2, 0, 0, Math.PI * 2);
      ctx.fill();
      // Pupil (starry when excited!)
      if (state.mood === "excited") {
        drawStar(ctx, gazeX, gazeY, 6.2, 2.8, 4, "#ffe27a", null);
      } else {
        ctx.fillStyle = "#131736";
        ctx.beginPath();
        ctx.arc(gazeX, gazeY, state.mood === "surprised" ? 3.2 : 4.2, 0, Math.PI * 2);
        ctx.fill();
      }
      // Catchlights
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(gazeX - 3.2, gazeY - 3.8, 2.7, 0, Math.PI * 2);
      ctx.arc(gazeX + 3.4, gazeY + 3.0, 1.4, 0, Math.PI * 2);
      ctx.fill();
      // Half-lid overlay for smug
      if (state.mood === "smug") {
        ctx.fillStyle = "#fff0e5";
        ctx.fillRect(-14, -15, 28, 12);
      }
      ctx.restore();

      // Upper lash line
      ctx.strokeStyle = "#1b1f3b";
      ctx.lineWidth = 3.4;
      ctx.lineCap = "round";
      ctx.beginPath();
      if (state.mood === "smug") {
        ctx.moveTo(-12, -3);
        ctx.lineTo(12, -1);
      } else {
        ctx.moveTo(-12, -eyeH * 0.45);
        ctx.quadraticCurveTo(0, -eyeH - 3.5, 12, -eyeH * 0.35 + (side * 0.5));
      }
      ctx.stroke();
      ctx.restore();
    }
    drawEye(-19, -1);
    drawEye(19, 1);

    // Layer 5: Expressive Brows
    ctx.strokeStyle = "#1b1f3b";
    ctx.lineWidth = 3.0;
    ctx.lineCap = "round";
    function drawBrow(bx, side) {
      ctx.beginPath();
      if (state.mood === "worried" || state.mood === "sad") {
        ctx.moveTo(bx - 9 * side, -21);
        ctx.quadraticCurveTo(bx, -23, bx + 9 * side, -16);
      } else if (state.mood === "surprised" || state.mood === "excited") {
        ctx.moveTo(bx - 10, -23);
        ctx.quadraticCurveTo(bx, -29, bx + 10, -23);
      } else if (state.mood === "smug") {
        ctx.moveTo(bx - 10, side < 0 ? -18 : -23);
        ctx.quadraticCurveTo(bx, side < 0 ? -21 : -26, bx + 10, side < 0 ? -17 : -20);
      } else if (state.mood === "thinking") {
        ctx.moveTo(bx - 10, side < 0 ? -22 : -18);
        ctx.quadraticCurveTo(bx, side < 0 ? -26 : -20, bx + 10, side < 0 ? -21 : -19);
      } else {
        ctx.moveTo(bx - 9, -20);
        ctx.quadraticCurveTo(bx, -23, bx + 9, -20);
      }
      ctx.stroke();
    }
    drawBrow(-19, -1);
    drawBrow(19, 1);

    // Layer 6: Dynamic Mouth & Lip-Sync Visemes (A/I/U/E/O/closed)
    ctx.save();
    ctx.translate(0, 21);
    ctx.strokeStyle = "#1b1f3b";
    ctx.lineWidth = 2.8;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    if (activeViseme !== "closed") {
      ctx.fillStyle = "#e85d87";
      ctx.beginPath();
      if (activeViseme === "A") ctx.ellipse(0, 2, 9, 8.5, 0, 0, Math.PI * 2);
      else if (activeViseme === "O") ctx.ellipse(0, 2, 6.5, 7.5, 0, 0, Math.PI * 2);
      else if (activeViseme === "U") ctx.ellipse(0, 2, 4.5, 5.2, 0, 0, Math.PI * 2);
      else if (activeViseme === "I") ctx.ellipse(0, 1, 9.5, 4.2, 0, 0, Math.PI * 2);
      else ctx.ellipse(0, 1.5, 8.5, 5.8, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    } else if (state.mood === "happy" || state.mood === "excited") {
      ctx.fillStyle = "#ff6fa3";
      ctx.beginPath();
      ctx.moveTo(-10, -2);
      ctx.quadraticCurveTo(0, 11, 10, -2);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else if (state.mood === "surprised") {
      ctx.fillStyle = "#ff6fa3";
      ctx.beginPath();
      ctx.ellipse(0, 2, 5.2, 6.8, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    } else if (state.mood === "smug") {
      ctx.beginPath();
      ctx.moveTo(-8, 1);
      ctx.quadraticCurveTo(2, 5, 11, -3);
      ctx.stroke();
    } else if (state.mood === "worried" || state.mood === "sad") {
      ctx.beginPath();
      ctx.moveTo(-8, 4);
      ctx.quadraticCurveTo(0, -3, 8, 4);
      ctx.stroke();
    } else if (state.mood === "thinking") {
      ctx.beginPath();
      ctx.moveTo(-6, 1);
      ctx.quadraticCurveTo(1, -1, 7, 2);
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.moveTo(-7, 0);
      ctx.quadraticCurveTo(0, 5.5, 7, 0);
      ctx.stroke();
    }
    ctx.restore();

    // Layer 7: Front Bangs + Cyan Rim Sheen + Star Hairpin + Bouncy Ahoge
    ctx.fillStyle = "#1f254a";
    ctx.strokeStyle = "#111428";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(-50, -14);
    ctx.quadraticCurveTo(-48, -64, 0, -68);
    ctx.quadraticCurveTo(48, -64, 50, -14);
    ctx.lineTo(41, -4);
    ctx.lineTo(31, -24);
    ctx.lineTo(18, -8);
    ctx.lineTo(4, -29);
    ctx.lineTo(-10, -9);
    ctx.lineTo(-24, -27);
    ctx.lineTo(-37, -6);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // Hair highlight arc
    ctx.strokeStyle = "#59c8f5";
    ctx.lineWidth = 3.2;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.arc(0, -34, 34, Math.PI * 1.15, Math.PI * 1.48);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(0, -34, 34, Math.PI * 1.62, Math.PI * 1.82);
    ctx.stroke();

    // Bouncy ahoge
    var ahogeWag = Math.sin(tSec * (state.mood === "excited" ? 8 : 2.6)) * 5;
    ctx.strokeStyle = "#1b1f3b";
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(0, -66);
    ctx.quadraticCurveTo(10 + ahogeWag, -92, 24 + ahogeWag, -78);
    ctx.stroke();

    // Signature golden star hairpin
    drawStar(ctx, 32, -34, 11, 5, 4, "#ffe27a", "#1b1f3b");

    // Layer 8: Mood Overlays
    if (state.mood === "happy" || state.mood === "excited") {
      var pulse = 0.85 + Math.sin(tSec * 6) * 0.18;
      drawStar(ctx, -64, -44, 10 * pulse, 4 * pulse, 4, "#ffe27a", "#1b1f3b");
      drawStar(ctx, 64, -48, 8 * pulse, 3.2 * pulse, 4, "#ff6fa3", "#1b1f3b");
    } else if (state.mood === "thinking") {
      for (var d = 0; d < 3; d += 1) {
        var dy = Math.sin(tSec * 4 - d * 0.9) * 3;
        ctx.fillStyle = "#59c8f5";
        ctx.strokeStyle = "#1b1f3b";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(54 + d * 12, -46 - d * 8 + dy, 4 + d * 1.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    } else if (state.mood === "worried") {
      // Comic sweatdrop
      ctx.fillStyle = "#59c8f5";
      ctx.strokeStyle = "#1b1f3b";
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.moveTo(46, -24);
      ctx.quadraticCurveTo(56, -8, 46, -4);
      ctx.quadraticCurveTo(36, -8, 46, -24);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else if (state.mood === "surprised") {
      ctx.fillStyle = "#ff6fa3";
      ctx.strokeStyle = "#1b1f3b";
      ctx.lineWidth = 2.4;
      ctx.fillRect(54, -56, 8, 22);
      ctx.strokeRect(54, -56, 8, 22);
      ctx.beginPath();
      ctx.arc(58, -26, 4.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    } else if (state.mood === "smug") {
      drawStar(ctx, -56, -32, 9, 3, 4, "#ff6fa3", "#1b1f3b");
    }

    ctx.restore(); // head group
    ctx.restore(); // root
  }

  function sameDrawing() {
    var asked = typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
    return Boolean(asked && asked.matches);
  }

  function drawHer(canvas, zoom, tSec) {
    var ctx = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
    if (!ctx) return;
    var w = canvas.width || 440;
    var h = canvas.height || 440;
    var size = Math.min(w, h) * zoom;
    var y = h * (zoom > 1 ? 0.5 + (zoom - 1) * 0.36 : 0.5);
    ctx.clearRect(0, 0, w, h);
    var usedRig = drawSample2dRig(ctx, w * 0.5, y, size * 0.96, avatarState, tSec);
    if (!usedRig) drawAstraSprite(ctx, w * 0.5, y + size * 0.04, size * 0.92, avatarState, tSec);
    if (canvas === pocketAvatar) pocketStage.dataset.rig = usedRig ? "sample-2d-rig" : "procedural";
  }

  // Draws her where a drawing of her is on the screen. A single drawing is made at a moment
  // where her eyes are open and she stands straight.
  function renderAvatarOnce() {
    var tSec = avatarTimer ? Date.now() / 1000 : 0;
    if (!talkView.hidden && !markDrawn.hidden && !avatarTimer) drawHer(markDrawn, 1.5, 0);
    if (shownCard !== null && !cards[shownCard].drawn.hidden && !avatarTimer) drawHer(cards[shownCard].drawn, 1.5, 0);
    if (herPlace() && !pocketAvatar.hidden) drawHer(pocketAvatar, 1, tSec);
    if (arState.active && typeof arCanvas.getContext === "function") renderArFrame(tSec);
  }

  // She moves only on her own page and on the desk, a dozen times a second, and not at all
  // when the phone asks for less motion or nobody is looking.
  var AVATAR_FRAME_MS = 80;
  function syncAvatarLoop() {
    var onPage = herPlace() === "her-slot-page" && !pocketAvatar.hidden;
    var wanted = (onPage || arState.active) && !document.hidden && !sameDrawing();
    if (wanted === Boolean(avatarTimer)) return;
    if (!wanted) {
      clearInterval(avatarTimer);
      avatarTimer = 0;
      return;
    }
    avatarTimer = setInterval(renderAvatarOnce, AVATAR_FRAME_MS);
  }
`;
