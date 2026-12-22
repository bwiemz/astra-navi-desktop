import type { WorkspaceInputEvent } from "./types.ts";

const BROWSER_KEY_TO_X11: Readonly<Record<string, string>> = {
  enter: "Return",
  return: "Return",
  backspace: "BackSpace",
  tab: "Tab",
  escape: "Escape",
  esc: "Escape",
  delete: "Delete",
  del: "Delete",
  insert: "Insert",
  home: "Home",
  end: "End",
  pageup: "Prior",
  pagedown: "Next",
  arrowup: "Up",
  up: "Up",
  arrowdown: "Down",
  down: "Down",
  arrowleft: "Left",
  left: "Left",
  arrowright: "Right",
  right: "Right",
  space: "space",
  spacebar: "space",
  control: "Control_L",
  ctrl: "Control_L",
  shift: "Shift_L",
  alt: "Alt_L",
  meta: "Super_L",
  super: "Super_L",
  capslock: "Caps_Lock",
  contextmenu: "Menu",
  printscreen: "Print",
  pause: "Pause",
  numlock: "Num_Lock",
  scrolllock: "Scroll_Lock",
};

const UNSHIFTED_PUNCTUATION_KEYSYMS: Readonly<Record<string, string>> = {
  "-": "minus",
  "=": "equal",
  "[": "bracketleft",
  "]": "bracketright",
  "\\": "backslash",
  ";": "semicolon",
  "'": "apostrophe",
  ",": "comma",
  ".": "period",
  "/": "slash",
  "`": "grave",
};

const SHIFTED_PUNCTUATION_KEYSYMS: Readonly<Record<string, string>> = {
  "!": "exclam",
  "@": "at",
  "#": "numbersign",
  $: "dollar",
  "%": "percent",
  "^": "asciicircum",
  "&": "ampersand",
  "*": "asterisk",
  "(": "parenleft",
  ")": "parenright",
  _: "underscore",
  "+": "plus",
  "{": "braceleft",
  "}": "braceright",
  "|": "bar",
  ":": "colon",
  '"': "quotedbl",
  "<": "less",
  ">": "greater",
  "?": "question",
  "~": "asciitilde",
};

export function mapBrowserKeyToX11Keysym(key: string): { keysym: string; shift: boolean } {
  if (key === " ") return { keysym: "space", shift: false };
  if (key === "\n") return { keysym: "Return", shift: false };
  if (key === "\t") return { keysym: "Tab", shift: false };

  const unshifted = UNSHIFTED_PUNCTUATION_KEYSYMS[key];
  if (unshifted) return { keysym: unshifted, shift: false };

  const shifted = SHIFTED_PUNCTUATION_KEYSYMS[key];
  if (shifted) return { keysym: shifted, shift: true };

  if (key.length === 1) {
    if (/^[A-Z]$/.test(key)) return { keysym: key, shift: true };
    if (/^[a-z0-9]$/.test(key)) return { keysym: key, shift: false };
    const cp = key.codePointAt(0);
    if (cp !== undefined) {
      return { keysym: `U${cp.toString(16).toUpperCase().padStart(4, "0")}`, shift: false };
    }
  }

  const mapped = BROWSER_KEY_TO_X11[key.toLowerCase()];
  if (mapped) return { keysym: mapped, shift: false };

  return { keysym: key, shift: false };
}

/**
 * A python3 script that sends one input event to the X display named by DISPLAY, through the
 * XTEST extension. Every X call has its argument types declared: without them ctypes passes the
 * display pointer as a 32-bit int and the script crashes before anything is sent. It resolves
 * every key before pressing any, and exits with a reason, having typed nothing, when the
 * display's keyboard has no key for one of them.
 */
export function buildIsolatedInputPythonScript(
  event: WorkspaceInputEvent,
  width: number,
  height: number,
): string {
  const keySpec = event.key ? mapBrowserKeyToX11Keysym(event.key) : null;
  const keysSpecs = Array.isArray(event.keys)
    ? event.keys.slice(0, 16).map(mapBrowserKeyToX11Keysym)
    : [];
  const typeSpecs =
    event.kind === "type" && typeof event.text === "string"
      ? Array.from(event.text.slice(0, 4096)).map(mapBrowserKeyToX11Keysym)
      : [];
  const payload = JSON.stringify({
    kind: event.kind,
    x: typeof event.x === "number" ? Math.max(0, Math.min(width - 1, Math.round(event.x))) : 0,
    y: typeof event.y === "number" ? Math.max(0, Math.min(height - 1, Math.round(event.y))) : 0,
    button: event.button === "right" ? 3 : event.button === "middle" ? 2 : 1,
    clicks: Math.max(1, Math.min(3, Math.round(event.clicks ?? 1))),
    deltaY: typeof event.deltaY === "number" ? Math.round(event.deltaY) : 0,
    keySpec,
    keysSpecs,
    typeSpecs,
  });
  return [
    "import ctypes, json, sys",
    `ev = json.loads(${JSON.stringify(payload)})`,
    "x11 = ctypes.CDLL('libX11.so.6')",
    "xtst = ctypes.CDLL('libXtst.so.6')",
    "x11.XOpenDisplay.restype = ctypes.c_void_p",
    "x11.XOpenDisplay.argtypes = [ctypes.c_char_p]",
    "x11.XStringToKeysym.restype = ctypes.c_ulong",
    "x11.XStringToKeysym.argtypes = [ctypes.c_char_p]",
    "x11.XKeysymToKeycode.restype = ctypes.c_ubyte",
    "x11.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]",
    "x11.XSync.restype = ctypes.c_int",
    "x11.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]",
    "x11.XCloseDisplay.restype = ctypes.c_int",
    "x11.XCloseDisplay.argtypes = [ctypes.c_void_p]",
    "xtst.XTestQueryExtension.restype = ctypes.c_int",
    "xtst.XTestQueryExtension.argtypes = [ctypes.c_void_p] + [ctypes.c_void_p] * 4",
    "xtst.XTestFakeMotionEvent.restype = ctypes.c_int",
    "xtst.XTestFakeMotionEvent.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]",
    "xtst.XTestFakeButtonEvent.restype = ctypes.c_int",
    "xtst.XTestFakeButtonEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]",
    "xtst.XTestFakeKeyEvent.restype = ctypes.c_int",
    "xtst.XTestFakeKeyEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]",
    "dpy = x11.XOpenDisplay(None)",
    "if not dpy:",
    "  sys.stderr.write('cannot open the isolated display\\n')",
    "  sys.exit(2)",
    "q = [ctypes.c_int() for _ in range(4)]",
    "if not xtst.XTestQueryExtension(dpy, *[ctypes.byref(v) for v in q]):",
    "  sys.stderr.write('the isolated display has no XTEST extension, so input cannot be sent\\n')",
    "  sys.exit(3)",
    "def resolve_kc(ksym):",
    "  ks = x11.XStringToKeysym(ksym.encode('utf-8'))",
    "  return x11.XKeysymToKeycode(dpy, ks) if ks else 0",
    "kind = ev['kind']",
    "wanted = []",
    "if kind == 'key':",
    "  wanted = ev['keysSpecs'] if ev['keysSpecs'] else ([ev['keySpec']] if ev['keySpec'] else [])",
    "elif kind == 'type':",
    "  wanted = ev['typeSpecs']",
    "needed = set(s['keysym'] for s in wanted)",
    "if any(s.get('shift') for s in wanted):",
    "  needed.add('Shift_L')",
    "missing = sorted(k for k in needed if not resolve_kc(k))",
    "if missing:",
    "  sys.stderr.write('the isolated display has no key for: ' + ', '.join(missing[:8]) + '\\n')",
    "  sys.exit(5)",
    "def press_spec(spec):",
    "  kc = resolve_kc(spec['keysym'])",
    "  shift_kc = resolve_kc('Shift_L') if spec.get('shift') else 0",
    "  if shift_kc: xtst.XTestFakeKeyEvent(dpy, shift_kc, 1, 0)",
    "  xtst.XTestFakeKeyEvent(dpy, kc, 1, 0)",
    "  xtst.XTestFakeKeyEvent(dpy, kc, 0, 0)",
    "  if shift_kc: xtst.XTestFakeKeyEvent(dpy, shift_kc, 0, 0)",
    "if kind in ('pointer_move', 'pointer_click', 'pointer_down', 'pointer_up'):",
    "  xtst.XTestFakeMotionEvent(dpy, -1, ev['x'], ev['y'], 0)",
    "if kind == 'pointer_down':",
    "  xtst.XTestFakeButtonEvent(dpy, ev['button'], 1, 0)",
    "elif kind == 'pointer_up':",
    "  xtst.XTestFakeButtonEvent(dpy, ev['button'], 0, 0)",
    "elif kind == 'pointer_click':",
    "  for _ in range(ev['clicks']):",
    "    xtst.XTestFakeButtonEvent(dpy, ev['button'], 1, 0)",
    "    xtst.XTestFakeButtonEvent(dpy, ev['button'], 0, 0)",
    "elif kind == 'scroll':",
    "  btn = 5 if ev['deltaY'] >= 0 else 4",
    "  xtst.XTestFakeButtonEvent(dpy, btn, 1, 0)",
    "  xtst.XTestFakeButtonEvent(dpy, btn, 0, 0)",
    "elif kind == 'key':",
    "  if ev['keysSpecs']:",
    "    pressed = []",
    "    for spec in ev['keysSpecs']:",
    "      if spec.get('shift'):",
    "        skc = resolve_kc('Shift_L')",
    "        if skc and skc not in pressed:",
    "          xtst.XTestFakeKeyEvent(dpy, skc, 1, 0)",
    "          pressed.append(skc)",
    "      kc = resolve_kc(spec['keysym'])",
    "      xtst.XTestFakeKeyEvent(dpy, kc, 1, 0)",
    "      pressed.append(kc)",
    "    for kc in reversed(pressed):",
    "      xtst.XTestFakeKeyEvent(dpy, kc, 0, 0)",
    "  elif ev['keySpec']:",
    "    press_spec(ev['keySpec'])",
    "elif kind == 'type':",
    "  for spec in ev['typeSpecs']:",
    "    press_spec(spec)",
    "x11.XSync(dpy, 0)",
    "x11.XCloseDisplay(dpy)",
  ].join("\n");
}
