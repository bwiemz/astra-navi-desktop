/** Failure signatures: what broke (target) and how (error class). */
import { PinnedDigestMismatchError } from "../pinnedDigest.ts";
import type { TargetId } from "./labels.ts";

export type ErrorClass =
  | "exit"
  | "enoent"
  | "econnrefused"
  | "timeout"
  | "digest"
  | "oom"
  | "load"
  | "programming"
  | "too-slow"
  | "other";

export type FailureSignature = { target: string; errorClass: ErrorClass };

function ownCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const { code } = error as { code?: unknown };
  return typeof code === "string" ? code : undefined;
}

/**
 * The error's own code, else its cause's: Node's fetch fails as `TypeError: fetch failed` and puts
 * the socket's code (`ECONNREFUSED`, `UND_ERR_CONNECT_TIMEOUT`, …) on `cause`, as a managed
 * llama-server that has gone away does.
 */
function errorCode(error: unknown): string | undefined {
  const own = ownCode(error);
  if (own !== undefined || typeof error !== "object" || error === null) return own;
  return ownCode((error as { cause?: unknown }).cause);
}

/** Codes that mean the other side did not answer in time. */
const TIMEOUT_CODES: ReadonlySet<string> = new Set([
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

/** Node's fetch not reaching its server: a TypeError, but never a fault in her code. */
function isFetchFailure(error: unknown): boolean {
  return error instanceof TypeError && error.message === "fetch failed";
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : "";
}

function isProgrammingError(error: unknown): boolean {
  return errorNameOf(error) !== null;
}

export function classifyError(error: unknown): ErrorClass {
  if (error instanceof PinnedDigestMismatchError) return "digest";
  // Its words say "timed out" too, but a server that is only slow is not broken (G25).
  if (brainTooSlow(error)) return "too-slow";
  // The card is busy just now (a game, his editor): like an out-of-memory, not breakage.
  if (brainNeedsGraphicsCard(error) === "gpu-busy") return "oom";
  // node-llama-cpp's InsufficientMemoryError sets no `name`, so read the constructor.
  const ctor = (error as { constructor?: { name?: string } } | null | undefined)?.constructor?.name;
  const message = errorMessage(error);
  if (
    ctor === "InsufficientMemoryError" ||
    message.startsWith("Not enough VRAM to fit the model")
  ) {
    return "oom";
  }
  const code = errorCode(error);
  if (code === "ENOENT") return "enoent";
  if (code === "ECONNREFUSED") return "econnrefused";
  if (code !== undefined && TIMEOUT_CODES.has(code)) return "timeout";
  if (isFetchFailure(error)) return "other";
  if (isProgrammingError(error)) return "programming";
  if (/\(exit \d+\)|\bexited\b|exit code/i.test(message)) return "exit";
  if (/timed out|timeout/i.test(message)) return "timeout";
  if (/failed to load|could not load|unable to load/i.test(message)) return "load";
  return "other";
}

/**
 * True when Hugging Face's offline mode refused a file a part asked for (`OfflineModeIsEnabled`).
 * The part is not broken but barred from the network here, and no rebuild or reload changes that,
 * so it is never repaired (fix wave item 7).
 */
export function isOfflineRefusal(error: unknown): boolean {
  const name = (error as { name?: unknown } | null | undefined)?.name;
  return name === "OfflineModeIsEnabled" || /\bOfflineModeIsEnabled\b/.test(errorMessage(error));
}

/** How a too-slow brain's message begins (`BRAIN_TOO_SLOW_PREFIX` in llamaStreamDeadline.ts). */
const TOO_SLOW_PREFIX = "Her brain reads too slowly on this processor";

/**
 * True when a request to her brain's server reached its firm end while the server was still
 * reading or writing (`BrainTooSlowError`, matched by name so nothing is imported; G25): on the
 * processor alone it reads her request too slowly to answer in time. A restart only passes the
 * short check and leaves the next turn as slow, so it is never repaired. A copy that lost its name
 * (the daemon's socket keeps only the message) is known by how its message begins.
 */
export function brainTooSlow(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { name, message } = error as { name?: unknown; message?: unknown };
  if (name === "BrainTooSlowError") return true;
  return typeof message === "string" && message.startsWith(TOO_SLOW_PREFIX);
}

/** Why her brain's load was refused before it began; see `brainNeedsGraphicsCard`. */
export type GraphicsCardNeed = "no-gpu" | "gpu-busy";

/** How each refusal's message begins: all that is left of one that lost its name and reason. */
const NEEDS_CARD_PREFIXES: readonly (readonly [GraphicsCardNeed, string])[] = [
  ["no-gpu", "Her brain can't run on the processor in this app"],
  ["gpu-busy", "There isn't enough free graphics memory for her brain right now"],
];

/**
 * Why a load of her brain was refused before it began because, in this app, it would have run too
 * much on the processor and crashed it (`BrainNeedsGraphicsCardError`, matched by name so nothing
 * is imported), or null for any other error. "no-gpu": no usable card, so no reload, rehash or
 * smaller brain can help, and it is never repaired. "gpu-busy": the card has too little free
 * memory just now. Its own `reason` is read first; a copy that lost it (a structured clone, the
 * daemon's socket, which keeps only the message) is known by how its message begins.
 */
export function brainNeedsGraphicsCard(error: unknown): GraphicsCardNeed | null {
  if (typeof error !== "object" || error === null) return null;
  const { name, reason, message } = error as {
    name?: unknown;
    reason?: unknown;
    message?: unknown;
  };
  if (name === "BrainNeedsGraphicsCardError" && (reason === "no-gpu" || reason === "gpu-busy")) {
    return reason;
  }
  const text = typeof message === "string" ? message : "";
  return NEEDS_CARD_PREFIXES.find(([, prefix]) => text.startsWith(prefix))?.[0] ?? null;
}

function unescapeUrlPath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/**
 * True when `root` lies inside a packaged build: electron-builder packs the app into `app.asar`
 * (`asar: true` in electron-builder.yml).
 */
export function isPackagedRoot(root: string): boolean {
  return /(?:^|\/)app\.asar(?:\/|$)/i.test(root.replaceAll("\\", "/"));
}

/** The errors that mean a bug in her own code; the code-fix journal's schema is built from this list. */
export const ERROR_NAMES = ["TypeError", "ReferenceError", "RangeError"] as const;
export type ErrorName = (typeof ERROR_NAMES)[number];

/** One stack frame: an absolute path with 1-based line and column. */
export type RawFrame = { path: string; line: number; column: number };

/** How many of her caller frames a fault keeps beside its top frame. */
const MAX_CALLER_FRAMES = 5;

function errorNameOf(error: unknown): ErrorName | null {
  if (error instanceof TypeError) return "TypeError";
  if (error instanceof ReferenceError) return "ReferenceError";
  if (error instanceof RangeError) return "RangeError";
  return null;
}

function parseFrame(raw: string): RawFrame | null {
  const match = /^\s*at\s+(?:.*?\()?(.+?):(\d+):(\d+)\)?\s*$/.exec(raw.replaceAll("\\", "/"));
  if (!match) return null;
  const where = match[1] ?? "";
  // An ES module's frame is a file URL, escaped: a space in the path is `%20` there.
  const path = where.startsWith("file://") ? unescapeUrlPath(where.slice(7)) : where;
  return {
    path: path.replace(/^\/(?=[A-Za-z]:)/, ""),
    line: Number(match[2]),
    column: Number(match[3]),
  };
}

/**
 * The top stack frame, with its column, and up to five further frames, all under `srcRoot`, for
 * a TypeError, ReferenceError or RangeError, with the error's name. Only the top frame counts
 * for whose fault it is: if it is not under `srcRoot`, null. Never in a packaged build (Minor 8):
 * there her code and the dependencies bundled with it share one folder, so a frame cannot be
 * told to be hers, and a false "bug in my own code" would be spoken.
 */
export function ownCodeFrames(
  error: unknown,
  srcRoot: string,
  packaged = isPackagedRoot(srcRoot),
): { errorName: ErrorName; top: RawFrame; callers: RawFrame[] } | null {
  const errorName = errorNameOf(error);
  if (packaged || errorName === null || isFetchFailure(error)) return null;
  const stack = (error as Error).stack;
  if (typeof stack !== "string") return null;
  let root = srcRoot.replaceAll("\\", "/");
  while (root.endsWith("/")) root = root.slice(0, -1);
  const prefix = `${root}/`;
  const frames = stack
    .split("\n")
    .slice(1)
    .map(parseFrame)
    .filter((f): f is RawFrame => f !== null);
  const [top, ...rest] = frames;
  if (top === undefined || !top.path.startsWith(prefix)) return null;
  const callers = rest.filter((f) => f.path.startsWith(prefix)).slice(0, MAX_CALLER_FRAMES);
  return { errorName, top, callers };
}

/**
 * `src/...:line` of the top stack frame when it lies under `srcRoot`, for a TypeError,
 * ReferenceError or RangeError (see `ownCodeFrames`).
 */
export function ownCodeFrame(
  error: unknown,
  srcRoot: string,
  packaged = isPackagedRoot(srcRoot),
): string | null {
  const found = ownCodeFrames(error, srcRoot, packaged);
  return found === null ? null : ownCodeFrameLabel(found.top, srcRoot);
}

/** `rootName/rel:line` for a frame under `srcRoot`, as `ownCodeFrame` gives it. */
export function ownCodeFrameLabel(frame: RawFrame, srcRoot: string): string {
  let root = srcRoot.replaceAll("\\", "/");
  while (root.endsWith("/")) root = root.slice(0, -1);
  const rootName = root.slice(root.lastIndexOf("/") + 1);
  return `${rootName}/${frame.path.slice(root.length + 1)}:${frame.line}`;
}

/**
 * The part a tool depends on, or null. `listen_to_pc` has none on purpose (Minor 2): it hears
 * through Reach's own clip transcriber in the daemon, which no target hosts. `hearing:desktop` is
 * the desktop app's microphone listener, never in the daemon, and `hearing:daemon` is the voice
 * chat's transcriber: a rebuild of either would not touch it. Its failures start no repair; a
 * fault in her own code behind it is still recorded (`own-code`).
 */
export function targetForTool(tool: string): TargetId | null {
  const mcp = /^mcp:([^.]+)\..+/.exec(tool);
  if (mcp) return { kind: "mcp", serverId: mcp[1] ?? "" };
  return null;
}

export function signatureKey(s: FailureSignature): string {
  return `${s.target}|${s.errorClass}`;
}
