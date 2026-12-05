/**
 * What the tests of a real isolated workspace need: an answer to "is a real backend installed
 * here?", a trivial program to put in the workspace, a way to list the windows of a display,
 * and a reader for the picture.
 *
 * Where no backend is installed the tests are skipped with the reason, so whoever runs them can
 * see why. In CI on Linux they fail instead: the workflow installs Xvfb, so a display that cannot
 * be started there means coverage silently lost, not a different machine.
 */
import { execFile } from "node:child_process";
import { inflateSync } from "node:zlib";
import {
  createWorkspaceHostProbe,
  describeWorkspaceAvailability,
  type WorkspaceAvailability,
} from "../../src/core/workspaceBackendSelect.ts";

/** The part of Vitest's test context these helpers need. */
export interface SkippableContext {
  readonly skip: (note?: string) => never;
}

/** True when a test that needs a real workspace must fail rather than skip: CI on Linux. */
export function realWorkspaceRequired(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const ci = (env["CI"] ?? "").trim().toLowerCase();
  return platform === "linux" && ci !== "" && ci !== "0" && ci !== "false";
}

let cached: Promise<WorkspaceAvailability> | null = null;

/** Asks the real host once per test file. */
export function probeRealWorkspace(): Promise<WorkspaceAvailability> {
  cached ??= describeWorkspaceAvailability(createWorkspaceHostProbe());
  return cached;
}

const warned = new Set<string>();

/**
 * Returns what the host can run when it can run a real workspace; skips the test with the
 * reason when it cannot; throws in CI on Linux.
 */
export async function requireRealWorkspace(ctx: SkippableContext): Promise<WorkspaceAvailability> {
  const status = await probeRealWorkspace();
  if (status.available) return status;
  if (realWorkspaceRequired()) {
    throw new Error(
      `This test needs a real isolated-workspace backend, and CI must provide one (CI=true on Linux): ${status.message}`,
    );
  }
  if (!warned.has(status.message)) {
    warned.add(status.message);
    // Straight to stderr: Vitest's default reporter does not show console output of skipped
    // tests, and a skip nobody sees is how the only real-display test drops out unnoticed.
    process.stderr.write(
      `[workspace] skipping tests that need a real isolated display: ${status.message}\n`,
    );
  }
  return ctx.skip(status.message);
}

/**
 * A trivial X program: one window with a title and one colour at a given place. It writes a
 * line when it is up, saying which display it is on and which display sockets it can see, and
 * then one line for every mouse button or key it receives.
 *
 * Arguments: title, log file, x, y, width, height, colour as rrggbb.
 */
export const X_TEST_CLIENT_PYTHON = [
  "import ctypes, os, sys",
  "title, logpath = sys.argv[1], sys.argv[2]",
  "x, y, w, h = int(sys.argv[3]), int(sys.argv[4]), int(sys.argv[5]), int(sys.argv[6])",
  "colour = int(sys.argv[7], 16)",
  "x11 = ctypes.CDLL('libX11.so.6')",
  "x11.XOpenDisplay.restype = ctypes.c_void_p",
  "x11.XOpenDisplay.argtypes = [ctypes.c_char_p]",
  "x11.XDefaultRootWindow.restype = ctypes.c_ulong",
  "x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]",
  "x11.XCreateSimpleWindow.restype = ctypes.c_ulong",
  "x11.XCreateSimpleWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_int,",
  "  ctypes.c_uint, ctypes.c_uint, ctypes.c_uint, ctypes.c_ulong, ctypes.c_ulong]",
  "x11.XStoreName.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_char_p]",
  "x11.XSelectInput.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_long]",
  "x11.XMapWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong]",
  "x11.XNextEvent.argtypes = [ctypes.c_void_p, ctypes.c_void_p]",
  "x11.XFlush.argtypes = [ctypes.c_void_p]",
  "x11.XLookupKeysym.restype = ctypes.c_ulong",
  "x11.XLookupKeysym.argtypes = [ctypes.c_void_p, ctypes.c_int]",
  "x11.XKeysymToString.restype = ctypes.c_char_p",
  "x11.XKeysymToString.argtypes = [ctypes.c_ulong]",
  "def log(line):",
  "  with open(logpath, 'a') as f:",
  "    f.write(line + '\\n')",
  "dpy = x11.XOpenDisplay(None)",
  "if not dpy:",
  "  log('no-display')",
  "  sys.exit(3)",
  "root = x11.XDefaultRootWindow(dpy)",
  "win = x11.XCreateSimpleWindow(dpy, root, x, y, w, h, 0, 0, colour)",
  "x11.XStoreName(dpy, win, title.encode())",
  "x11.XSelectInput(dpy, win, 1 | 4)", // KeyPressMask | ButtonPressMask
  "x11.XMapWindow(dpy, win)",
  "x11.XFlush(dpy)",
  "class XButtonEvent(ctypes.Structure):",
  "  _fields_ = [('type', ctypes.c_int), ('serial', ctypes.c_ulong), ('send_event', ctypes.c_int),",
  "    ('display', ctypes.c_void_p), ('window', ctypes.c_ulong), ('root', ctypes.c_ulong),",
  "    ('subwindow', ctypes.c_ulong), ('time', ctypes.c_ulong), ('x', ctypes.c_int),",
  "    ('y', ctypes.c_int), ('x_root', ctypes.c_int), ('y_root', ctypes.c_int),",
  "    ('state', ctypes.c_uint), ('button', ctypes.c_uint), ('same_screen', ctypes.c_int)]",
  "try:",
  "  sockets = ','.join(sorted(os.listdir('/tmp/.X11-unix')))",
  "except OSError:",
  "  sockets = 'unreadable'",
  "run = os.environ.get('XDG_RUNTIME_DIR', '')",
  "log('ready display=%s wayland=%s runtime=%s sockets=%s home=%s' % (os.environ.get('DISPLAY', ''),",
  "  os.environ.get('WAYLAND_DISPLAY', ''), run, sockets, os.environ.get('HOME', '')))",
  "buf = ctypes.create_string_buffer(192)",
  "while True:",
  "  x11.XNextEvent(dpy, buf)",
  "  ev = ctypes.cast(buf, ctypes.POINTER(XButtonEvent)).contents",
  "  if ev.type == 4:",
  "    log('button %d %d %d' % (ev.button, ev.x_root, ev.y_root))",
  "  elif ev.type == 2:",
  "    name = x11.XKeysymToString(x11.XLookupKeysym(buf, 0))",
  "    log('key %s' % (name.decode() if name else '?'))",
].join("\n");

/** Prints the title of every top-level window of the display named by DISPLAY, one a line. */
const X_LIST_WINDOWS_PYTHON = [
  "import ctypes, sys",
  "x11 = ctypes.CDLL('libX11.so.6')",
  "x11.XOpenDisplay.restype = ctypes.c_void_p",
  "x11.XOpenDisplay.argtypes = [ctypes.c_char_p]",
  "x11.XDefaultRootWindow.restype = ctypes.c_ulong",
  "x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]",
  "x11.XQueryTree.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_void_p, ctypes.c_void_p,",
  "  ctypes.POINTER(ctypes.POINTER(ctypes.c_ulong)), ctypes.POINTER(ctypes.c_uint)]",
  "x11.XFetchName.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_char_p)]",
  "x11.XCloseDisplay.argtypes = [ctypes.c_void_p]",
  "dpy = x11.XOpenDisplay(None)",
  "if not dpy:",
  "  sys.stderr.write('cannot open display\\n')",
  "  sys.exit(2)",
  "def walk(win, depth):",
  "  name = ctypes.c_char_p()",
  "  if x11.XFetchName(dpy, win, ctypes.byref(name)) and name.value:",
  "    print(name.value.decode('utf-8', 'replace'))",
  "  if depth >= 3: return",
  "  r, p = ctypes.c_ulong(), ctypes.c_ulong()",
  "  kids = ctypes.POINTER(ctypes.c_ulong)()",
  "  n = ctypes.c_uint()",
  "  if x11.XQueryTree(dpy, win, ctypes.byref(r), ctypes.byref(p), ctypes.byref(kids), ctypes.byref(n)):",
  "    for i in range(n.value): walk(kids[i], depth + 1)",
  "walk(x11.XDefaultRootWindow(dpy), 0)",
  "x11.XCloseDisplay(dpy)",
].join("\n");

/**
 * The titles of the windows on the X display the given environment points at. Only reads: it
 * asks the server for its window tree and their names.
 */
export function listXWindowTitles(env: Record<string, string>): Promise<string[]> {
  return new Promise((resolveList, rejectList) => {
    execFile(
      "python3",
      ["-I", "-c", X_LIST_WINDOWS_PYTHON],
      { env, timeout: 8000, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (error) {
          rejectList(new Error(stderr.trim() || error.message));
          return;
        }
        resolveList(stdout.split("\n").filter((line) => line.length > 0));
      },
    );
  });
}

export interface DecodedPng {
  readonly width: number;
  readonly height: number;
  /** The colour at a point as "r,g,b". */
  pixel(x: number, y: number): string;
}

/** Reads an 8-bit RGB PNG whose rows are stored unfiltered, which is what the workspace writes. */
export function decodeRgbPng(base64: string): DecodedPng {
  const png = Buffer.from(base64, "base64");
  if (!png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    throw new Error("Not a PNG.");
  }
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (png[24] !== 8 || png[25] !== 2) throw new Error("Expected an 8-bit RGB PNG.");
  const idat: Buffer[] = [];
  let offset = 8;
  while (offset + 12 <= png.length) {
    const length = png.readUInt32BE(offset);
    if (png.subarray(offset + 4, offset + 8).toString("ascii") === "IDAT") {
      idat.push(png.subarray(offset + 8, offset + 8 + length));
    }
    offset += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = 1 + width * 3;
  if (raw.length !== stride * height) throw new Error("PNG data does not match its size.");
  for (let y = 0; y < height; y += 1) {
    if (raw[y * stride] !== 0) throw new Error("Expected unfiltered PNG rows.");
  }
  return {
    width,
    height,
    pixel: (x, y) => {
      const at = y * stride + 1 + x * 3;
      return `${raw[at]},${raw[at + 1]},${raw[at + 2]}`;
    },
  };
}
