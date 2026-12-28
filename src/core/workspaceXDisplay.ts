/**
 * The parts of an isolated X display that are not the display server itself: the access cookie,
 * reading the picture, finding and ending every process that belongs to one workspace, and the
 * small watchdog that cleans up when the app is killed before it can.
 */
import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { crc32, deflate } from "node:zlib";
import { promisify } from "node:util";
import { z } from "zod";

const deflateAsync = promisify(deflate);

/**
 * One Xauthority entry that lets whoever holds the cookie onto the display, whatever the host
 * name and display number. The display server is started with `-auth` on this file and without
 * `-ac`, so another user of the computer cannot watch the workspace or type into it.
 */
export function buildXauthorityFile(cookie: Uint8Array): Buffer {
  if (cookie.length !== 16) {
    throw new Error("An MIT-MAGIC-COOKIE-1 cookie is 16 bytes.");
  }
  const field = (bytes: Uint8Array): Buffer => {
    const len = Buffer.alloc(2);
    len.writeUInt16BE(bytes.length, 0);
    return Buffer.concat([len, bytes]);
  };
  const family = Buffer.alloc(2);
  family.writeUInt16BE(0xffff, 0); // FamilyWild: any host
  return Buffer.concat([
    family,
    field(Buffer.alloc(0)), // address: any
    field(Buffer.alloc(0)), // display number: any
    field(Buffer.from("MIT-MAGIC-COOKIE-1", "ascii")),
    field(cookie),
  ]);
}

/**
 * The most pixels a picture of an isolated display may have: twice the largest workspace
 * (3840x2160). A program in the workspace can ask its display to grow; this bounds what is
 * ever read from it.
 */
export const MAX_X_IMAGE_PIXELS = 2 * 3840 * 2160;

/**
 * Reads the whole root window of the display named by DISPLAY and writes its raw pixels to the
 * file given as the first argument (which must not exist yet), then prints one line of JSON
 * saying how to read them. The second argument is the most pixels the display may have: a
 * larger one is refused before any of it is read. Needs python3 and libX11 only.
 */
export const X_CAPTURE_PYTHON_SCRIPT = [
  "import ctypes, json, os, sys",
  "out_path = sys.argv[1]",
  "max_pixels = int(sys.argv[2])",
  "x11 = ctypes.CDLL('libX11.so.6')",
  "class XImage(ctypes.Structure):",
  "  _fields_ = [('width', ctypes.c_int), ('height', ctypes.c_int), ('xoffset', ctypes.c_int),",
  "    ('format', ctypes.c_int), ('data', ctypes.c_void_p), ('byte_order', ctypes.c_int),",
  "    ('bitmap_unit', ctypes.c_int), ('bitmap_bit_order', ctypes.c_int),",
  "    ('bitmap_pad', ctypes.c_int), ('depth', ctypes.c_int), ('bytes_per_line', ctypes.c_int),",
  "    ('bits_per_pixel', ctypes.c_int), ('red_mask', ctypes.c_ulong),",
  "    ('green_mask', ctypes.c_ulong), ('blue_mask', ctypes.c_ulong)]",
  "x11.XOpenDisplay.restype = ctypes.c_void_p",
  "x11.XOpenDisplay.argtypes = [ctypes.c_char_p]",
  "x11.XDefaultRootWindow.restype = ctypes.c_ulong",
  "x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]",
  "x11.XGetGeometry.restype = ctypes.c_int",
  "x11.XGetGeometry.argtypes = [ctypes.c_void_p, ctypes.c_ulong] + [ctypes.c_void_p] * 7",
  "x11.XGetImage.restype = ctypes.POINTER(XImage)",
  "x11.XGetImage.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_int,",
  "  ctypes.c_uint, ctypes.c_uint, ctypes.c_ulong, ctypes.c_int]",
  "x11.XCloseDisplay.restype = ctypes.c_int",
  "x11.XCloseDisplay.argtypes = [ctypes.c_void_p]",
  "dpy = x11.XOpenDisplay(None)",
  "if not dpy:",
  "  sys.stderr.write('cannot open the isolated display\\n')",
  "  sys.exit(2)",
  "root = x11.XDefaultRootWindow(dpy)",
  "root_ret = ctypes.c_ulong()",
  "gx, gy = ctypes.c_int(), ctypes.c_int()",
  "gw, gh, gb, gd = ctypes.c_uint(), ctypes.c_uint(), ctypes.c_uint(), ctypes.c_uint()",
  "if not x11.XGetGeometry(dpy, root, ctypes.byref(root_ret), ctypes.byref(gx), ctypes.byref(gy),",
  "    ctypes.byref(gw), ctypes.byref(gh), ctypes.byref(gb), ctypes.byref(gd)):",
  "  sys.stderr.write('cannot read the size of the isolated display\\n')",
  "  sys.exit(3)",
  "if gw.value * gh.value > max_pixels:",
  "  sys.stderr.write('the isolated display is %dx%d, larger than the picture that may be read\\n'",
  "    % (gw.value, gh.value))",
  "  sys.exit(6)",
  "img = x11.XGetImage(dpy, root, 0, 0, gw.value, gh.value, ctypes.c_ulong(-1).value, 2)",
  "if not img:",
  "  sys.stderr.write('the isolated display returned no picture\\n')",
  "  sys.exit(4)",
  "i = img.contents",
  "data = ctypes.string_at(i.data, i.bytes_per_line * i.height)",
  "fd = os.open(out_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)",
  "with os.fdopen(fd, 'wb') as f:",
  "  f.write(data)",
  "print(json.dumps({'width': i.width, 'height': i.height, 'bytesPerLine': i.bytes_per_line,",
  "  'bitsPerPixel': i.bits_per_pixel, 'lsbFirst': i.byte_order == 0, 'redMask': i.red_mask,",
  "  'greenMask': i.green_mask, 'blueMask': i.blue_mask}))",
  "x11.XCloseDisplay(dpy)",
].join("\n");

export const XImageHeaderSchema = z
  .object({
    width: z.number().int().min(1).max(16384),
    height: z.number().int().min(1).max(16384),
    bytesPerLine: z.number().int().min(1),
    bitsPerPixel: z.union([z.literal(24), z.literal(32)]),
    lsbFirst: z.boolean(),
    redMask: z.number().int().min(1).max(0xffffffff),
    greenMask: z.number().int().min(1).max(0xffffffff),
    blueMask: z.number().int().min(1).max(0xffffffff),
  })
  .refine((header) => header.width * header.height <= MAX_X_IMAGE_PIXELS, {
    message: "The picture is larger than any isolated display may be.",
  });

export type XImageHeader = z.infer<typeof XImageHeaderSchema>;

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(data, crc32(typeBytes)), 0);
  return Buffer.concat([len, typeBytes, data, crcBuf]);
}

function channelReader(mask: number): (pixel: number) => number {
  let shift = 0;
  while (((mask >>> shift) & 1) === 0) shift += 1;
  const max = mask >>> shift;
  if (max === 0xff) return (pixel) => (pixel >>> shift) & 0xff;
  return (pixel) => Math.round((((pixel & mask) >>> shift) * 255) / max);
}

/** Turns the raw pixels an X server returned into an 8-bit RGB PNG. */
export async function encodeXImageAsPng(header: XImageHeader, data: Uint8Array): Promise<Buffer> {
  const { width, height, bytesPerLine, bitsPerPixel, lsbFirst } = header;
  const bytesPerPixel = bitsPerPixel / 8;
  if (bytesPerLine < width * bytesPerPixel || data.length < bytesPerLine * height) {
    throw new Error("The isolated display returned fewer pixels than it announced.");
  }
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height); // each row starts with filter type 0 (none)
  const usual =
    bitsPerPixel === 32 &&
    lsbFirst &&
    header.redMask === 0xff0000 &&
    header.greenMask === 0xff00 &&
    header.blueMask === 0xff;
  const red = channelReader(header.redMask);
  const green = channelReader(header.greenMask);
  const blue = channelReader(header.blueMask);
  for (let y = 0; y < height; y += 1) {
    let src = y * bytesPerLine;
    let dst = y * stride + 1;
    for (let x = 0; x < width; x += 1) {
      if (usual) {
        raw[dst] = data[src + 2] ?? 0;
        raw[dst + 1] = data[src + 1] ?? 0;
        raw[dst + 2] = data[src] ?? 0;
      } else {
        let pixel = 0;
        for (let b = 0; b < bytesPerPixel; b += 1) {
          const byte = data[src + (lsbFirst ? b : bytesPerPixel - 1 - b)] ?? 0;
          pixel += byte * 2 ** (8 * b);
        }
        raw[dst] = red(pixel);
        raw[dst + 1] = green(pixel);
        raw[dst + 2] = blue(pixel);
      }
      src += bytesPerPixel;
      dst += 3;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", await deflateAsync(raw, { level: 3 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * Waits for the display number an X server started with `-displayfd` writes once it is ready
 * for clients. The server picks a free number itself, so two workspaces starting at once cannot
 * collide on one.
 */
export function readDisplayNumber(
  stream: Readable,
  child: ChildProcess,
  timeoutMs: number,
): Promise<number> {
  return new Promise((resolveNumber, rejectNumber) => {
    let text = "";
    let settled = false;
    const finish = (error: Error | null, value?: number): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.removeAllListeners("data");
      child.removeListener("exit", onExit);
      child.removeListener("error", onError);
      if (error) rejectNumber(error);
      else resolveNumber(value ?? 0);
    };
    const timer = setTimeout(
      () => finish(new Error("The isolated display server did not become ready in time.")),
      timeoutMs,
    );
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void =>
      finish(
        new Error(
          `The isolated display server exited before it was ready (${
            signal ?? `code ${String(code)}`
          }).`,
        ),
      );
    const onError = (error: Error): void => finish(error);
    child.once("exit", onExit);
    child.once("error", onError);
    stream.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
      const line = /^\s*(\d{1,6})\s*\n/.exec(text);
      if (line?.[1] !== undefined) finish(null, Number(line[1]));
    });
  });
}

function hasEnvEntry(environ: Buffer, entry: Buffer): boolean {
  let from = 0;
  for (;;) {
    const at = environ.indexOf(entry, from);
    if (at === -1) return false;
    const end = at + entry.length;
    if ((at === 0 || environ[at - 1] === 0) && (end === environ.length || environ[end] === 0)) {
      return true;
    }
    from = at + 1;
  }
}

/** The environment entry every process of one workspace carries and no other process does. */
export function workspaceProcessMarker(socketDir: string): string {
  return `XDG_RUNTIME_DIR=${socketDir}`;
}

/**
 * The processes of this user whose environment holds exactly this entry. A workspace gives
 * everything it starts a runtime folder of its own, so this finds what the display server or
 * the session bus started themselves, and nothing that is not the workspace's. Linux only.
 *
 * It does not find everything: the kernel hides the environment of a program installed with
 * file capabilities (KWin, on some distributions) even from its own user. Whatever the
 * workspace started directly is therefore also ended by PID.
 */
export async function findProcessesByEnvEntry(entry: string): Promise<number[]> {
  if (process.platform !== "linux") return [];
  const needle = Buffer.from(entry, "utf8");
  const found: number[] = [];
  let names: string[];
  try {
    names = await readdir("/proc");
  } catch {
    return [];
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    try {
      if (hasEnvEntry(await readFile(`/proc/${name}/environ`), needle)) found.push(pid);
    } catch {
      // gone already, or another user's
    }
  }
  return found;
}

/**
 * Ends every process carrying the entry: asks first, then, for whatever is still there after the
 * grace time, kills. Resolves with the number of processes it had to deal with.
 */
export async function endProcessesByEnvEntry(entry: string, graceMs = 1500): Promise<number> {
  const first = await findProcessesByEnvEntry(entry);
  if (first.length === 0) return 0;
  const signalAll = (pids: readonly number[], signal: NodeJS.Signals): void => {
    for (const pid of pids) {
      try {
        process.kill(pid, signal);
      } catch {
        // already gone
      }
    }
  };
  const waitGone = async (ms: number): Promise<number[]> => {
    const deadline = Date.now() + ms;
    let left = await findProcessesByEnvEntry(entry);
    while (left.length > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
      left = await findProcessesByEnvEntry(entry);
    }
    return left;
  };
  signalAll(first, "SIGTERM");
  const stubborn = await waitGone(graceMs);
  if (stubborn.length > 0) {
    signalAll(stubborn, "SIGKILL");
    await waitGone(1000);
  }
  return first.length;
}

/**
 * Removes the lock file and socket an X server leaves in /tmp when it is killed rather than
 * asked to stop. Only when the process named in the lock file is gone, so a display number that
 * another server has taken since is left alone.
 */
export async function removeStaleXDisplayFiles(
  displayNumber: number,
  tmpRoot = "/tmp",
): Promise<void> {
  if (!Number.isInteger(displayNumber) || displayNumber < 0) return;
  const lock = join(tmpRoot, `.X${displayNumber}-lock`);
  const socket = join(tmpRoot, ".X11-unix", `X${displayNumber}`);
  if (existsSync(lock)) {
    const owner = Number((await readFile(lock, "utf8").catch(() => "")).trim());
    if (Number.isInteger(owner) && owner > 0 && existsSync(`/proc/${owner}`)) return;
    await rm(lock, { force: true }).catch(() => undefined);
  }
  await rm(socket, { force: true }).catch(() => undefined);
}

/**
 * When a process started, as the kernel counts it (field 22 of /proc/<pid>/stat). With the PID
 * it names one process for good: a PID can be handed out again, the pair cannot. Null when the
 * process is gone or this is not Linux.
 */
export function processStartTime(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The second field is the program name in brackets and may itself hold spaces or brackets.
    const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
    const startTime = fields[19];
    return startTime !== undefined && /^\d+$/.test(startTime) ? startTime : null;
  } catch {
    return null;
  }
}

/** `started_at N` in POSIX sh: the same as `processStartTime(N)`, or nothing. */
export const STARTED_AT_SH: readonly string[] = [
  "started_at() {",
  '  stat="$(cat "/proc/$1/stat" 2>/dev/null)" || return 1',
  '  rest="${stat##*) }"',
  "  set -- $rest",
  '  [ "$#" -ge 20 ] || return 1',
  "  shift 19",
  "  printf '%s' \"$1\"",
  "}",
];

/**
 * A shell script that waits until its standard input closes, which happens when the app that
 * started it is gone, however it went, and then ends every process of the workspace and removes
 * its folders. The app does all of this itself on a normal stop and then stops the watchdog;
 * this is for the app being killed or crashing, when nothing else would.
 *
 * Arguments: the workspace's runtime folder, then its profile folder. On standard input, a line
 * `pid=N:T` names a process the workspace started (T as `processStartTime` gives it; the
 * process is only signalled while that still matches, so a reused PID is never touched), and a
 * line `display=N` the X display number to tidy.
 *
 * Processes are found two ways because neither sees everything. The environment sweep finds
 * what the display server and the session bus started on their own, but cannot read the
 * environment of a program installed with file capabilities, as KWin is on some distributions.
 * The named PIDs cover those.
 *
 * Plain POSIX sh: /bin/sh is dash on Debian and Ubuntu.
 */
export const WORKSPACE_WATCHDOG_SCRIPT = [
  'dir="$1"',
  'profile="$2"',
  // Both are removed at the end: never act on anything but two absolute paths.
  'case "$dir" in /?*) ;; *) exit 64 ;; esac',
  'case "$profile" in /?*) ;; *) exit 64 ;; esac',
  'display=""',
  'named=""',
  "while IFS= read -r line; do",
  '  case "$line" in',
  '    display=*) display="${line#display=}" ;;',
  '    pid=*) named="$named ${line#pid=}" ;;',
  "  esac",
  "done",
  ...STARTED_AT_SH,
  "sweep() {",
  "  for entry in $named; do",
  '    case "$entry" in *:*) ;; *) continue ;; esac',
  '    pid="${entry%%:*}"',
  '    start="${entry#*:}"',
  "    case \"$pid\" in '' | *[!0-9]*) continue ;; esac",
  "    case \"$start\" in '' | *[!0-9]*) continue ;; esac",
  '    [ "$(started_at "$pid")" = "$start" ] || continue',
  // Each was started as the leader of its own process group: the group first, then the one.
  '    kill -s "$1" -- "-$pid" 2>/dev/null || kill -s "$1" -- "$pid" 2>/dev/null',
  "  done",
  "  for p in /proc/[0-9]*; do",
  '    if grep -qzxF -- "XDG_RUNTIME_DIR=$dir" "$p/environ" 2>/dev/null; then',
  '      kill -s "$1" -- "${p#/proc/}" 2>/dev/null',
  "    fi",
  "  done",
  "}",
  "sweep TERM",
  "sleep 1",
  "sweep KILL",
  'case "$display" in',
  "  '' | *[!0-9]*) ;;",
  "  *)",
  '    lock="/tmp/.X$display-lock"',
  '    owner=""',
  '    if [ -r "$lock" ]; then owner="$(tr -d " \\n" < "$lock")"; fi',
  // A process that was just killed is still listed for a moment.
  "    tries=0",
  '    while [ -n "$owner" ] && [ -d "/proc/$owner" ] && [ "$tries" -lt 20 ]; do',
  "      sleep 0.1",
  "      tries=$((tries + 1))",
  "    done",
  '    if [ -z "$owner" ] || [ ! -d "/proc/$owner" ]; then',
  '      rm -f "$lock" "/tmp/.X11-unix/X$display"',
  "    fi",
  "    ;;",
  "esac",
  'fusermount3 -u "$dir/doc" 2>/dev/null || fusermount -u "$dir/doc" 2>/dev/null',
  'rm -rf -- "$dir" "$profile"',
].join("\n");
