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
  | "other";

export type FailureSignature = { target: string; errorClass: ErrorClass };

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const { code } = error as { code?: unknown };
  return typeof code === "string" ? code : undefined;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : "";
}

function isProgrammingError(error: unknown): boolean {
  return (
    error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError
  );
}

export function classifyError(error: unknown): ErrorClass {
  if (error instanceof PinnedDigestMismatchError) return "digest";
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
  if (code === "ETIMEDOUT") return "timeout";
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

/**
 * `src/...:line` of the top stack frame when it lies under `srcRoot`, for a TypeError,
 * ReferenceError or RangeError. Never in a packaged build (Minor 8): there her code and the
 * dependencies bundled with it share one folder, so a frame cannot be told to be hers, and a
 * false "bug in my own code" would be spoken.
 */
export function ownCodeFrame(
  error: unknown,
  srcRoot: string,
  packaged = isPackagedRoot(srcRoot),
): string | null {
  if (packaged || !isProgrammingError(error)) return null;
  const stack = (error as Error).stack;
  if (typeof stack !== "string") return null;
  let root = srcRoot.replaceAll("\\", "/");
  while (root.endsWith("/")) root = root.slice(0, -1);
  const rootName = root.slice(root.lastIndexOf("/") + 1);
  for (const raw of stack.split("\n").slice(1)) {
    const match = /^\s*at\s+(?:.*?\()?(.+?):(\d+):\d+\)?\s*$/.exec(raw.replaceAll("\\", "/"));
    if (!match) continue;
    // Only the top frame counts: if it is not ours, the fault is not ours.
    const where = match[1] ?? "";
    // An ES module's frame is a file URL, escaped: a space in the path is `%20` there.
    const path = where.startsWith("file://") ? unescapeUrlPath(where.slice(7)) : where;
    const full = path.replace(/^\/(?=[A-Za-z]:)/, "");
    const prefix = `${root}/`;
    if (!full.startsWith(prefix)) return null;
    return `${rootName}/${full.slice(prefix.length)}:${match[2]}`;
  }
  return null;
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
