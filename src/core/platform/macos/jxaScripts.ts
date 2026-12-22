export const MACOS_WINDOW_ACT_JXA = `
function run(argv) {
  const req = JSON.parse(argv[0]);
  const se = Application("System Events");
  const procs = se.applicationProcesses.whose({ unixId: req.pid })();
  const proc = procs && procs.length > 0 ? procs[0] : null;
  if (!proc) return JSON.stringify(false);
  const wins = proc.windows();
  let targetWin = null;
  if (req.title && wins.length > 0) {
    for (const w of wins) {
      try {
        if (String(w.name() || "") === req.title) { targetWin = w; break; }
      } catch {}
    }
  }
  if (!targetWin && wins.length > 0) targetWin = wins[0];
  if (req.action === "focus") {
    if (targetWin) {
      try {
        const minAttr = targetWin.attributes.byName("AXMinimized");
        if (minAttr && minAttr.value()) minAttr.value = false;
      } catch {}
      try { targetWin.actions.byName("AXRaise").perform(); } catch {}
    }
    proc.frontmost = true;
    return JSON.stringify(true);
  }
  if (req.action === "maximize") {
    if (!targetWin) return JSON.stringify(false);
    try {
      const minAttr = targetWin.attributes.byName("AXMinimized");
      if (minAttr && minAttr.value()) minAttr.value = false;
    } catch {}
    proc.frontmost = true;
    let zoomed = false;
    try {
      const zoomBtn = targetWin.attributes.byName("AXZoomButton").value();
      if (zoomBtn) {
        zoomBtn.actions.byName("AXPress").perform();
        zoomed = true;
      }
    } catch {}
    if (!zoomed) {
      try {
        const finder = Application("Finder");
        const bounds = finder.desktop.window.bounds();
        const x = Number(bounds[0]) || 0;
        const y = Number(bounds[1]) || 0;
        const w = (Number(bounds[2]) || 1728) - x;
        const h = (Number(bounds[3]) || 1117) - y;
        targetWin.position = [x, y];
        targetWin.size = [w, h];
        zoomed = true;
      } catch {}
    }
    return JSON.stringify(zoomed);
  }
  if (req.action === "minimize") {
    if (!targetWin) return JSON.stringify(false);
    targetWin.attributes.byName("AXMinimized").value = true;
    return JSON.stringify(true);
  }
  if (req.action === "close") {
    if (!targetWin) return JSON.stringify(false);
    try {
      const closeBtn = targetWin.attributes.byName("AXCloseButton").value();
      if (closeBtn) {
        closeBtn.actions.byName("AXPress").perform();
        return JSON.stringify(true);
      }
    } catch {}
    try {
      targetWin.actions.byName("AXClose").perform();
      return JSON.stringify(true);
    } catch {
      return JSON.stringify(false);
    }
  }
  return JSON.stringify(false);
}
`.trim();

export const MACOS_CONTROLS_JXA = `
function run(argv) {
  const req = JSON.parse(argv[0]);
  const se = Application("System Events");
  const procs = se.applicationProcesses.whose({ unixId: req.pid })();
  const proc = procs && procs.length > 0 ? procs[0] : null;
  const out = [];
  if (!proc) return JSON.stringify(out);
  const wins = proc.windows();
  if (!wins || wins.length === 0) return JSON.stringify(out);
  let targetWin = null;
  if (req.title) {
    for (const w of wins) {
      try {
        if (String(w.name() || "") === req.title) { targetWin = w; break; }
      } catch {}
    }
  }
  if (!targetWin) targetWin = wins[0];

  const ALLOWED_ROLES = {
    AXButton: true,
    AXTextField: true,
    AXTextArea: true,
    AXComboBox: true,
    AXSearchField: true,
    AXCheckBox: true,
    AXRadioButton: true,
    AXPopUpButton: true,
    AXMenuButton: true,
  };
  const SECURE_RE = /axsecuretextfield|secure[\\s_-]*text|password/i;

  function readRoleAndSubrole(el) {
    let role = "";
    let subrole = "";
    try { role = String(el.role() || ""); } catch {}
    try { subrole = String(el.subrole() || ""); } catch {}
    if (!subrole) {
      try { subrole = String(el.attributes.byName("AXSubrole").value() || ""); } catch {}
    }
    return { role, subrole };
  }

  function readRect(el) {
    try {
      const pos = el.position();
      const sz = el.size();
      if (pos && sz && sz[0] > 0 && sz[1] > 0) {
        return { x: Number(pos[0]), y: Number(pos[1]), width: Number(sz[0]), height: Number(sz[1]) };
      }
    } catch {}
    return undefined;
  }

  function pushIfAllowed(el, axPath, axIndex) {
    const { role, subrole } = readRoleAndSubrole(el);
    // O-2a P0 security invariant: check role & subrole BEFORE ever reading el.value().
    if (role === "AXSecureTextField" || subrole === "AXSecureTextField" || SECURE_RE.test(role) || SECURE_RE.test(subrole)) {
      return;
    }
    if (!ALLOWED_ROLES[role]) return;
    let name = "";
    try { name = String(el.title() || el.description() || el.name() || "").trim(); } catch {}
    if (!name) return;
    let rawVal = "";
    let on = false;
    try {
      const v = el.value();
      on = Boolean(v);
      rawVal = v === null || v === undefined ? "" : String(v);
    } catch {}
    let focused = false;
    try { focused = Boolean(el.focused()); } catch {}
    const rect = readRect(el);
    const entry = {
      n: out.length + 1,
      kind: role.replace(/^AX/, "").toLowerCase(),
      axRole: role,
      axSubrole: subrole,
      name,
      on,
      value: rawVal,
      focused,
    };
    if (rect) entry.rect = rect;
    if (axPath) entry.axPath = axPath;
    if (typeof axIndex === "number") entry.axIndex = axIndex;
    out.push(entry);
  }

  let visited = 0;
  function walk(node, path, depth) {
    if (out.length >= 80 || depth > 24 || visited >= 2000) return;
    let children = [];
    try { children = node.uiElements(); } catch { return; }
    for (let i = 0; i < children.length; i++) {
      if (out.length >= 80 || visited >= 2000) return;
      visited += 1;
      const child = children[i];
      const nextPath = path.concat([i]);
      pushIfAllowed(child, nextPath, undefined);
      walk(child, nextPath, depth + 1);
    }
  }

  walk(targetWin, [], 0);
  if (out.length === 0) {
    let flat = [];
    try { flat = targetWin.entireContents(); } catch { flat = []; }
    for (let i = 0; i < flat.length && out.length < 80; i++) {
      pushIfAllowed(flat[i], undefined, i);
    }
  }
  return JSON.stringify(out);
}
`.trim();

export const MACOS_ACT_CONTROL_JXA = `
function run(argv) {
  const req = JSON.parse(argv[0]);
  const se = Application("System Events");
  const procs = se.applicationProcesses.whose({ unixId: req.pid })();
  const proc = procs && procs.length > 0 ? procs[0] : null;
  if (!proc) return JSON.stringify({ ok: false, error: "Target macOS process not found." });
  const wins = proc.windows();
  if (!wins || wins.length === 0) return JSON.stringify({ ok: false, error: "Target macOS window not found." });
  let targetWin = null;
  if (req.windowTitle) {
    for (const w of wins) {
      try {
        if (String(w.name() || "") === req.windowTitle) { targetWin = w; break; }
      } catch {}
    }
  }
  if (!targetWin) targetWin = wins[0];

  const SECURE_RE = /axsecuretextfield|secure[\\s_-]*text|password/i;
  const EDITABLE_ROLES = { AXTextField: true, AXTextArea: true, AXComboBox: true, AXSearchField: true };

  function inspect(el) {
    let role = "";
    let subrole = "";
    let name = "";
    try { role = String(el.role() || ""); } catch {}
    try { subrole = String(el.subrole() || ""); } catch {}
    if (!subrole) {
      try { subrole = String(el.attributes.byName("AXSubrole").value() || ""); } catch {}
    }
    try { name = String(el.title() || el.description() || el.name() || "").trim(); } catch {}
    return { role, subrole, name };
  }

  function isSecure(info) {
    return (
      info.role === "AXSecureTextField" ||
      info.subrole === "AXSecureTextField" ||
      SECURE_RE.test(info.role) ||
      SECURE_RE.test(info.subrole)
    );
  }

  function matchesExpected(info) {
    if (isSecure(info)) return false;
    if (req.expectedRole && info.role && info.role !== req.expectedRole) return false;
    if (req.expectedName && info.name.toLowerCase() !== String(req.expectedName).trim().toLowerCase()) return false;
    return true;
  }

  let candidate = null;
  if (Array.isArray(req.axPath) && req.axPath.length > 0) {
    try {
      let cur = targetWin;
      for (const idx of req.axPath) {
        const children = cur.uiElements();
        if (!children || idx < 0 || idx >= children.length) { cur = null; break; }
        cur = children[idx];
      }
      candidate = cur;
    } catch {
      candidate = null;
    }
  } else if (typeof req.axIndex === "number" && req.axIndex >= 0) {
    try {
      const flat = targetWin.entireContents();
      candidate = flat[req.axIndex] || null;
    } catch {
      candidate = null;
    }
  }

  if (candidate) {
    const info = inspect(candidate);
    if (isSecure(info)) {
      return JSON.stringify({ ok: false, error: "Refused AXSecureTextField control." });
    }
    if (!matchesExpected(info)) {
      candidate = null;
    }
  }

  if (!candidate) {
    const matched = [];
    let flat = [];
    try { flat = targetWin.entireContents(); } catch { flat = []; }
    for (const el of flat) {
      const info = inspect(el);
      if (isSecure(info)) {
        if (req.expectedName && info.name.toLowerCase() === String(req.expectedName).trim().toLowerCase()) {
          return JSON.stringify({ ok: false, error: "Refused AXSecureTextField control." });
        }
        continue;
      }
      if (matchesExpected(info)) matched.push(el);
      if (matched.length > 1) break;
    }
    if (matched.length === 1) {
      candidate = matched[0];
    } else if (matched.length > 1) {
      return JSON.stringify({ ok: false, error: "Ambiguous macOS AXUIElement match after verification." });
    } else {
      return JSON.stringify({ ok: false, error: "macOS AXUIElement control no longer matches expected path, role, and title." });
    }
  }

  const finalInfo = inspect(candidate);
  if (isSecure(finalInfo)) {
    return JSON.stringify({ ok: false, error: "Refused AXSecureTextField control." });
  }
  if (req.action === "fill") {
    if (finalInfo.role && !EDITABLE_ROLES[finalInfo.role]) {
      return JSON.stringify({ ok: false, error: "Refused fill on non-text macOS AXUIElement role: " + finalInfo.role });
    }
    candidate.focused = true;
    candidate.value = String(req.text || "");
    return JSON.stringify({ ok: true });
  }
  try {
    candidate.actions.byName("AXPress").perform();
  } catch {
    candidate.click();
  }
  return JSON.stringify({ ok: true });
}
`.trim();

export const MACOS_POINTER_JXA = `
function run(argv) {
  const req = JSON.parse(argv[0]);
  ObjC.import("ApplicationServices");
  let px = req.x;
  let py = req.y;
  if (
    (typeof px !== "number" || !Number.isFinite(px) || typeof py !== "number" || !Number.isFinite(py)) &&
    typeof req.normX === "number" &&
    typeof req.normY === "number"
  ) {
    try {
      const bounds = $.CGDisplayBounds($.CGMainDisplayID());
      const bw = Number(bounds.size.width);
      const bh = Number(bounds.size.height);
      const ox = Number(bounds.origin.x) || 0;
      const oy = Number(bounds.origin.y) || 0;
      if (bw > 0 && bh > 0) {
        px = Math.round(ox + req.normX * bw);
        py = Math.round(oy + req.normY * bh);
      }
    } catch {}
  }
  const pt = { x: px, y: py };
  const move = $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, pt, $.kCGMouseButtonLeft);
  $.CGEventPost($.kCGHIDEventTap, move);
  if (req.button && req.clicks > 0) {
    const downType =
      req.button === "right"
        ? $.kCGEventRightMouseDown
        : req.button === "middle"
          ? $.kCGEventOtherMouseDown
          : $.kCGEventLeftMouseDown;
    const upType =
      req.button === "right"
        ? $.kCGEventRightMouseUp
        : req.button === "middle"
          ? $.kCGEventOtherMouseUp
          : $.kCGEventLeftMouseUp;
    const btn =
      req.button === "right"
        ? $.kCGMouseButtonRight
        : req.button === "middle"
          ? $.kCGMouseButtonCenter
          : $.kCGMouseButtonLeft;
    for (let i = 0; i < req.clicks; i++) {
      const down = $.CGEventCreateMouseEvent(null, downType, pt, btn);
      const up = $.CGEventCreateMouseEvent(null, upType, pt, btn);
      $.CGEventSetIntegerValueField(down, $.kCGMouseEventClickState, i + 1);
      $.CGEventSetIntegerValueField(up, $.kCGMouseEventClickState, i + 1);
      $.CGEventPost($.kCGHIDEventTap, down);
      $.CGEventPost($.kCGHIDEventTap, up);
    }
  }
  return JSON.stringify({ ok: true, x: px, y: py });
}
`.trim();

export const MACOS_KEYS_JXA = `
function run(argv) {
  const req = JSON.parse(argv[0]);
  const se = Application("System Events");
  const opts = Array.isArray(req.modifiers) && req.modifiers.length > 0 ? { using: req.modifiers } : undefined;
  for (let i = 0; i < req.repeat; i++) {
    if (req.kind === "keyCode") {
      if (opts) se.keyCode(req.keyCode, opts);
      else se.keyCode(req.keyCode);
    } else {
      if (opts) se.keystroke(req.key, opts);
      else se.keystroke(req.key);
    }
  }
  return JSON.stringify({ ok: true });
}
`.trim();

export const MACOS_TYPE_JXA = `
function run(argv) {
  const req = JSON.parse(argv[0]);
  Application("System Events").keystroke(String(req.text || ""));
  return JSON.stringify({ ok: true });
}
`.trim();

export const MACOS_CLIPBOARD_WRITE_JXA = `
function run(argv) {
  const req = JSON.parse(argv[0]);
  const app = Application.currentApplication();
  app.includeStandardAdditions = true;
  app.setTheClipboardTo(String(req.text || ""));
  return JSON.stringify({ ok: true });
}
`.trim();
