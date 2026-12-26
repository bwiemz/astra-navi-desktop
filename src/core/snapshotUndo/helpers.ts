import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  constants as fsConstants,
  lstat as lstatCallback,
  readdir as readdirCallback,
  type PathLike,
  type Stats,
} from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  lutimes,
  mkdir,
  open,
  readdir,
  readlink,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { writeFileDurably } from "../durableFile.ts";
import { processIsAlive, readFileNoFollow } from "../encryptedStore.ts";
import { openNoFollow } from "../noFollowOpen.ts";
import type { PolicyContext } from "../permissions.ts";
import {
  canonical,
  decodeFileUriInput,
  isBroadPath,
  isDarwinRootSystemSymlink,
  isInside,
  isPrivatePath,
  isSensitivePath,
  safePercentDecode,
} from "../riskRules.ts";
import { CAPTURE_OWNER_FILE } from "../snapshotVault.ts";
import { errorCode, idOf, lookOf, looksAt, msOf, printOnDisk, type Look } from "./look.ts";
import type {
  DirectoryInventory,
  FileOwner,
  InventoryDefaults,
  MarksAfter,
  OmittedEntry,
  SnapshotDirFileEntry,
  SnapshotDirLink,
  SnapshotExecFn,
  SnapshotExecResult,
  SnapshotRecord,
  SnapshotTargetEntry,
  TargetPolicyDeps,
  TargetRefusal,
} from "./types.ts";

/**
 * A snapshot manager made without a store (and not for a test rig) keeps no copy: copies of
 * the user's files are never written unsealed under her data folder.
 */
export class SnapshotSealingUnavailableError extends Error {
  readonly code = "ESNAPSHOTUNSEALED";
  constructor() {
    super(
      "No undo copy can be kept: the store that seals them is not available, and copies of your files are never kept unsealed.",
    );
    this.name = "SnapshotSealingUnavailableError";
  }
}

/**
 * An older version's plain snapshot that could not be sealed yet (its record could not be
 * read): kept as it is, and not reported as missing.
 */
export class SnapshotAwaitingSealError extends Error {
  readonly code = "ESNAPSHOTAWAITINGSEAL";
  constructor(snapshotId: string, cause: unknown) {
    // A code and never a message: a file system error's message holds the path.
    const why = sealingErrorCode(cause);
    super(
      `Snapshot "${snapshotId}" is from an older version and is waiting to be sealed (${why}). Its copy is kept as it was; the next start tries again.`,
    );
    this.name = "SnapshotAwaitingSealError";
  }
}

/** `assertSafeTarget`'s refusal. Its message is the one capture has always given. */
export class SnapshotTargetRefusedError extends Error {
  readonly refusal: TargetRefusal;
  constructor(message: string, refusal: TargetRefusal) {
    super(message);
    this.name = "SnapshotTargetRefusedError";
    this.refusal = refusal;
  }
}

/**
 * What an undo refused before anything was written says of why: never the path, which may be
 * one someone put in a record to have it written over.
 */
export const UNDO_REFUSAL_REASONS = {
  private:
    "a place it would change is private or sensitive, and this undo copy was not made with leave to change such places",
  broad: "a place it would change is a whole system or home folder",
  form: "a place it would change is not written as she records the places she copies",
  outside: "a file it would put back lies outside the folder it was copied from",
  unchecked: "a place it would change could not be checked",
} as const;

export const SNAPSHOT_ID_RE = /^[A-Za-z0-9_-]{4,80}$/;

/**
 * What a warning says of why an older snapshot was not sealed: an error code (EACCES, EIO,
 * ESNAPSHOTSEALINGBUSY...), never a message, which could name the user's file.
 */
export function sealingErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^E[A-Z0-9_]{1,40}$/.test(code) ? code : "ESNAPSHOTNOTSEALED";
}

export function assertValidSnapshotId(snapshotId: unknown): asserts snapshotId is string {
  if (typeof snapshotId !== "string" || !SNAPSHOT_ID_RE.test(snapshotId)) {
    let label: string;
    try {
      label = String(snapshotId);
    } catch {
      label = typeof snapshotId;
    }
    throw new Error(`Invalid snapshotId "${label}".`);
  }
}
export const DEFAULT_MAX_FILES = 500;
export const DEFAULT_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MAX_TOTAL_SNAPSHOT_BYTES = 256 * 1024 * 1024;
export const DEFAULT_MAX_SNAPSHOT_COUNT = 200;
export const DEFAULT_MAX_TMUTIL_SNAPSHOTS = 3;
export const DEFAULT_TMUTIL_COOLDOWN_MS = 10 * 60_000;
export const MAX_INVENTORY_ENTRIES = 50_000;
export const DEFAULT_IGNORE_DIRS = [".git", "node_modules"];
/**
 * A snapshot folder with no record is one being made, or one a capture cut short left. It is
 * taken for left once nothing in it changed for this long and the program it names as its
 * maker is gone (or it names none). Both are needed: a maker in another sandbox looks gone.
 */
export const RECORDLESS_ABANDONED_MS = 60 * 60_000;
/** ...and whatever program it names, once nothing in it changed for this long (ids are reused). */
export const RECORDLESS_FORGOTTEN_MS = 7 * 24 * 60 * 60_000;

export function extractTmutilDate(nativeRef: string | undefined): string | null {
  if (!nativeRef) return null;
  const match = /\b(\d{4}-\d{2}-\d{2}(?:-\d{6})?)\b/.exec(nativeRef);
  return match?.[1] ?? null;
}

export async function lstatSafe(targetPath: PathLike): Promise<{ stat: Stats | null; error?: string }> {
  try {
    return { stat: await lstat(targetPath) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { stat: null };
    }
    return { stat: null, error: err instanceof Error ? err.message : String(err) };
  }
}

/** The latest modification time of `dirPath` and of everything in it. */
export async function newestChangeMs(dirPath: string): Promise<number> {
  let newest = 0;
  const queue: string[] = [dirPath];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur) continue;
    const st = await lstat(cur).catch(() => null);
    if (!st || st.isSymbolicLink()) continue;
    newest = Math.max(newest, st.mtimeMs);
    if (st.isDirectory()) {
      for (const entry of await readdir(cur).catch(() => [] as string[])) {
        queue.push(join(cur, entry));
      }
    }
  }
  return newest;
}

/** The process a snapshot folder being made names as its maker, when that can be read. */
export async function captureOwnerPid(dir: string): Promise<number | null> {
  try {
    const parsed: unknown = JSON.parse(
      (await readFileNoFollow(join(dir, CAPTURE_OWNER_FILE))).toString("utf8"),
    );
    const pid = (parsed as { pid?: unknown } | null)?.pid;
    return typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    // None, or being written right now: judged by how long nothing in it changed.
    return null;
  }
}

export async function computeDirSizeBytes(dirPath: string): Promise<number> {
  let total = 0;
  const queue: string[] = [dirPath];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur) continue;
    const entries = await readdir(cur, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = join(cur, entry.name);
      if (entry.isDirectory()) {
        queue.push(full);
      } else if (entry.isFile()) {
        const st = await lstat(full).catch(() => null);
        if (st && !st.isSymbolicLink()) total += st.size;
      }
    }
  }
  return total;
}

export function defaultExec(
  program: string,
  args: readonly string[],
  options: { cwd?: string; timeoutMs?: number } = {},
): Promise<SnapshotExecResult> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      program,
      args,
      {
        cwd: options.cwd,
        timeout: options.timeoutMs ?? 8000,
        encoding: "utf8",
        maxBuffer: 2 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolvePromise({ stdout, stderr });
          return;
        }
        reject(error);
      },
    );
  });
}

const HASHED_AT_ONCE = 1024 * 1024;

export async function sha256File(filePath: string): Promise<string> {
  const handle = await open(filePath, "r");
  try {
    const hash = createHash("sha256");
    const { size } = await handle.stat();
    const part = Buffer.allocUnsafe(Math.min(size + 1, HASHED_AT_ONCE));
    for (;;) {
      const { bytesRead } = await handle.read(part, 0, part.length, null);
      if (bytesRead === 0) return hash.digest("hex");
      hash.update(part.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
}

/** Reading more than this of one file takes seconds, and one that is mostly empty may hold far more. */
const READ_WHOLE = 2n * 1024n ** 3n;

/**
 * What tells whether a file is still what it was: the SHA-256 of what is in it, or, where that
 * is too much to read, what the disk notes of its last change.
 */
export async function fingerprint(filePath: string): Promise<string> {
  const look = lookOf(await stat(filePath, { bigint: true }));
  return look.size <= READ_WHOLE ? sha256File(filePath) : printOnDisk(look);
}

/** The names a path is made of. Off Windows a `\` is a sign in a name, and parts nothing. */
export function pathNames(path: string): string[] {
  return path.split(sep === "/" ? "/" : /[/\\]/).filter(Boolean);
}

export async function hasSymlinkComponent(baseDir: string, relPath: string): Promise<boolean> {
  const parts = pathNames(relPath);
  let cur = baseDir;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (!part || part === ".") continue;
    cur = join(cur, part);
    const st = await lstat(cur).catch(() => null);
    if (st?.isSymbolicLink() && !(await isDarwinRootSystemSymlink(cur))) return true;
  }
  return false;
}

export async function hasAncestorSymlink(targetPath: string, workspace?: string): Promise<boolean> {
  const parentDir = dirname(resolve(targetPath));
  if (workspace) {
    const wsNorm = resolve(workspace);
    const rel = relative(wsNorm, parentDir);
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
      const wsStat = await lstat(wsNorm).catch(() => null);
      if (wsStat?.isSymbolicLink()) return true;
      if (rel && rel !== ".") {
        if (await hasSymlinkComponent(wsNorm, rel)) return true;
      }
      return false;
    }
  }
  const fsRoot = parse(parentDir).root;
  const relFromRoot = relative(fsRoot, parentDir);
  if (!relFromRoot || relFromRoot === ".") return false;
  return hasSymlinkComponent(fsRoot, relFromRoot);
}

export async function hasAnySymlinkInDir(dirPath: string): Promise<boolean> {
  const queue: string[] = [dirPath];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur) continue;
    const entries = await readdir(cur, { withFileTypes: true }).catch(() => null);
    if (!entries) return true;
    for (const entry of entries) {
      if (entry.isSymbolicLink()) return true;
      if (entry.isDirectory()) {
        queue.push(join(cur, entry.name));
      }
    }
  }
  return false;
}

export async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  // Owner-only, flushed, at a temporary name never written through a link, and put in place by
  // a rename tried again while Windows refuses it for a moment.
  await writeFileDurably(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

/** What a file or a folder has besides its contents. */
export interface FileMarks {
  mode: number | null;
  /** Left out in an older record. */
  owner?: FileOwner | undefined;
  mtimeMs?: number | undefined;
}

export const modeOf = (info: Stats): number => info.mode & 0o7777;

/** What a record keeps of a file; `inode` only where the same file has another name as well. */
export function marksIn(look: Look): {
  mode: number;
  owner: FileOwner;
  mtimeMs: number;
  id: string;
  inode?: number;
} {
  return {
    mode: look.mode,
    owner: [look.uid, look.gid],
    mtimeMs: msOf(look.mtimeNs),
    id: idOf(look),
    ...(look.kind === "file" && look.nlink > 1 ? { inode: Number(look.ino) } : {}),
  };
}

/** Whether someone gave it another mode or owner after the action, as far as a record says. */
export function marksSetSince(
  now: { mode: number; uid: number; gid: number },
  { modeAfter, ownerAfter }: MarksAfter,
): boolean {
  return (
    (modeAfter !== undefined && (now.mode & 0o7777) !== modeAfter) ||
    (ownerAfter !== undefined && (now.uid !== ownerAfter[0] || now.gid !== ownerAfter[1]))
  );
}

/** Whether `info` still has the mode and the owner in `marks`, as far as a record holds them. */
export function sameMarks(
  info: { mode: number; uid: number; gid: number },
  { mode, owner }: FileMarks,
): boolean {
  // An older record holds the last three digits of the mode only.
  const kept = owner === undefined ? 0o777 : 0o7777;
  return (
    (mode === null || (info.mode & kept) === (mode & kept)) &&
    (owner === undefined || (info.uid === owner[0] && info.gid === owner[1]))
  );
}

/** What the disk keeps of a mode: Windows only knows whether a thing may be written. */
export const keptOf = (mode: number, platform: NodeJS.Platform): number =>
  platform === "win32" ? mode & 0o200 : mode & 0o7777;

/**
 * Gives what stands at `path` the marks it had, through a handle opened without following a
 * link at its name: set by name, they would go to what a link leads to. A copy an undo has
 * just written (`written`) is flushed to the disk as well. False when it could not be given
 * back to the one it belonged to; it then never gets the mode bits that act as its owner.
 */
export async function setMarks(
  path: string,
  marks: FileMarks,
  written: boolean,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  const { mode, owner, mtimeMs } = marks;
  if (platform === "win32" && !written) {
    const now = await lstat(path);
    if (now.isDirectory()) {
      await setFolderMarksOnWindows(path, marks, now);
      return true;
    }
  }
  // Windows sets a date only on a file that is open for writing.
  const writes = written || (mtimeMs !== undefined && platform === "win32");
  const handle = await openNoFollow(path, writes ? fsConstants.O_WRONLY : fsConstants.O_RDONLY);
  try {
    const info = await handle.stat();
    let given = true;
    const moves = owner !== undefined && (info.uid !== owner[0] || info.gid !== owner[1]);
    if (moves) {
      given = await handle.chown(owner[0], owner[1]).then(
        () => true,
        () => false,
      );
    }
    if (mode !== null) {
      const wanted = given ? mode : mode & 0o777;
      // A change of the owner may have taken bits of it away.
      const same = keptOf(info.mode, platform) === keptOf(wanted, platform);
      if (moves || !same || (written && (info.mode & 0o7777) !== wanted)) {
        const setting = handle.chmod(wanted);
        await (written ? setting.catch(() => undefined) : setting);
      }
    }
    if (mtimeMs !== undefined) {
      const setting = handle.utimes(new Date(), mtimeMs / 1000);
      await (written ? setting.catch(() => undefined) : setting);
    }
    if (written) await handle.sync();
    return given;
  } finally {
    await handle.close();
  }
}

/**
 * A folder's marks on Windows. There a handle to a folder takes neither a mode nor a date
 * (EPERM: it is opened again for that, and a folder only opens by a flag that is not given
 * then), so they are set by its name, once it is seen to be a folder and no link; a date never
 * through a link. Of its mode only the read-only sign is kept, and Windows itself sets that on
 * a folder with a picture of its own: it is left alone where it already is as it was.
 */
async function setFolderMarksOnWindows(
  path: string,
  { mode, mtimeMs }: FileMarks,
  now: Stats,
): Promise<void> {
  if (mode !== null && keptOf(now.mode, "win32") !== keptOf(mode, "win32")) await chmod(path, mode);
  if (mtimeMs !== undefined) await lutimes(path, new Date(), mtimeMs / 1000);
}

function policyContext(deps: TargetPolicyDeps, workspace?: string): PolicyContext {
  return {
    workspace: workspace ?? deps.snapshotRoot,
    home: deps.home,
    privateDirs: deps.privateDirs,
  };
}

export async function assertSafeTarget(
  rawPath: string,
  deps: TargetPolicyDeps,
  workspace?: string,
  allowPrivate = false,
): Promise<string> {
  // A path is taken letter for letter: `%20` and a space at its end are part of a name. Only a
  // `file:` address is decoded. The refusals below judge every way it could be read all the same.
  const trimmed = rawPath.trim();
  const uriDecoded = decodeFileUriInput(trimmed);
  const reDecoded = decodeFileUriInput(safePercentDecode(uriDecoded));
  const named = isAbsolute(rawPath) || uriDecoded === trimmed ? rawPath : uriDecoded;
  let slashNorm = named
    .replace(/\\/g, "/")
    .replace(/^\/([a-zA-Z]:\/)/, "$1")
    .replace(/^\/+(?=~(?:\/|$))/, "");
  if (deps.platform !== "win32") {
    slashNorm = slashNorm.replace(/^[a-zA-Z]:(?=~(?:\/|$))/, "");
  }
  const expanded = isAbsolute(rawPath)
    ? rawPath
    : slashNorm === "~"
      ? deps.home
      : slashNorm.startsWith("~/")
        ? join(deps.home, slashNorm.slice(2))
        : named;
  const ctx = policyContext(deps, workspace);
  if (
    !allowPrivate &&
    (isSensitivePath(rawPath) ||
      isPrivatePath(rawPath, ctx) ||
      isSensitivePath(trimmed) ||
      isPrivatePath(trimmed, ctx) ||
      isSensitivePath(reDecoded) ||
      isPrivatePath(reDecoded, ctx))
  ) {
    throw new SnapshotTargetRefusedError(
      `Snapshot refused: "${rawPath}" is a private or sensitive path.`,
      "private",
    );
  }
  const wsRaw = resolve(workspace ?? process.cwd());
  const wsCanon = await canonical(wsRaw);
  let candidatePath: string;
  if (isAbsolute(expanded)) {
    candidatePath = expanded;
  } else {
    const base = wsCanon === "/" ? "" : wsCanon.replace(/(?<![/\\])[/\\]+$/, "");
    candidatePath = `${base}/${expanded}`;
  }
  const absRaw = resolve(candidatePath);
  const rawLstat = await lstat(absRaw).catch(() => null);
  if (rawLstat?.isSymbolicLink()) {
    throw new SnapshotTargetRefusedError(
      `Snapshot refused: target "${absRaw}" is a symbolic link.`,
      "link",
    );
  }

  if (!isAbsolute(expanded)) {
    let cur = wsCanon;
    for (const part of expanded.split(/[/\\]+/).filter(Boolean)) {
      if (part === ".") continue;
      if (part === "..") {
        cur = dirname(cur);
        continue;
      }
      cur = join(cur, part);
      const st = await lstat(cur).catch(() => null);
      if (st?.isSymbolicLink() && !(await isDarwinRootSystemSymlink(cur))) {
        throw new SnapshotTargetRefusedError(
          `Snapshot refused: target "${absRaw}" traverses a symbolic link.`,
          "link",
        );
      }
    }
  }

  // Reject any symlink component from workspace (resolved once) down to absRaw, or from
  // filesystem root down to absRaw if target lies outside workspace.
  const relFromWsRaw = relative(wsRaw, absRaw);
  const relFromWsCanon = relative(wsCanon, absRaw);
  const insideWsRaw =
    relFromWsRaw === "" || (!relFromWsRaw.startsWith("..") && !isAbsolute(relFromWsRaw));
  const insideWsCanon =
    relFromWsCanon === "" || (!relFromWsCanon.startsWith("..") && !isAbsolute(relFromWsCanon));
  if (insideWsRaw && relFromWsRaw !== "") {
    if (await hasSymlinkComponent(wsCanon, relFromWsRaw)) {
      throw new SnapshotTargetRefusedError(
        `Snapshot refused: target "${absRaw}" traverses a symbolic link.`,
        "link",
      );
    }
  } else if (insideWsCanon && relFromWsCanon !== "") {
    if (await hasSymlinkComponent(wsCanon, relFromWsCanon)) {
      throw new SnapshotTargetRefusedError(
        `Snapshot refused: target "${absRaw}" traverses a symbolic link.`,
        "link",
      );
    }
  } else if (!insideWsRaw && !insideWsCanon) {
    const fsRoot = parse(absRaw).root;
    const relFromRoot = relative(fsRoot, absRaw);
    if (relFromRoot && relFromRoot !== "." && (await hasSymlinkComponent(fsRoot, relFromRoot))) {
      throw new SnapshotTargetRefusedError(
        `Snapshot refused: target "${absRaw}" traverses a symbolic link.`,
        "link",
      );
    }
  }

  const resolved = await canonical(candidatePath);
  if (isBroadPath(absRaw, deps.home) || isBroadPath(resolved, deps.home)) {
    throw new SnapshotTargetRefusedError(
      `Snapshot refused: "${resolved}" is a broad system or home directory.`,
      "broad",
    );
  }
  if (
    !allowPrivate &&
    (isSensitivePath(absRaw) ||
      isSensitivePath(resolved) ||
      isPrivatePath(absRaw, ctx) ||
      isPrivatePath(resolved, ctx))
  ) {
    throw new SnapshotTargetRefusedError(
      `Snapshot refused: "${resolved}" is a private or sensitive path.`,
      "private",
    );
  }
  if (isAbsolute(expanded)) return absRaw;
  const wsRoot = parse(wsRaw).root;
  const wsRelFromRoot = relative(wsRoot, wsRaw);
  const wsHasUserSymlink =
    Boolean(wsRelFromRoot) &&
    wsRelFromRoot !== "." &&
    (await hasSymlinkComponent(wsRoot, wsRelFromRoot));
  return wsHasUserSymlink ? resolved : resolve(wsRaw, expanded);
}

/**
 * Why an undo of `record` must not run at all, or null. Each place it names is checked as a
 * capture checks a place (`assertSafeTarget`), under the record's own leave to change private
 * places: a record without it was not made with it. No capture, of this version or an older
 * one, ever asked for that leave; only the copy an undo makes of what it is about to change
 * has it (see the pre-undo snapshot below), and its places lie inside the ones it was made
 * for; one sealed from an older version's plain record never has it (`sealLegacyInto`). A
 * place must be written as a capture records it (absolute, already resolved), and each
 * file of a copied folder must lie inside that folder. A folder that is to go again must lie on
 * the way to a place it names. A link found on the way now is not a refusal here: the plan below
 * skips that one place, and says so.
 */
export async function undoRefusal(
  record: SnapshotRecord,
  deps: TargetPolicyDeps,
): Promise<string | null> {
  const allowPrivate = record.allowPrivate === true;
  const workspace = typeof record.workspace === "string" ? record.workspace : undefined;
  const targets: unknown = record.targets;
  if (!Array.isArray(targets)) return UNDO_REFUSAL_REASONS.form;
  for (const target of targets as SnapshotTargetEntry[]) {
    const path: unknown = target?.path;
    // Only the copy an undo makes first notes links, as only it has leave for private places.
    const isLink = allowPrivate && target?.kind === "symlink";
    if (
      typeof path !== "string" ||
      !isAbsolute(path) ||
      resolve(path) !== path ||
      !(isLink ? target.linkBefore : ["file", "directory", "missing"].includes(target.kind))
    ) {
      return UNDO_REFUSAL_REASONS.form;
    }
    try {
      if ((await assertSafeTarget(path, deps, workspace, allowPrivate)) !== path) {
        return UNDO_REFUSAL_REASONS.form;
      }
    } catch (error) {
      if (!(error instanceof SnapshotTargetRefusedError)) return UNDO_REFUSAL_REASONS.unchecked;
      if (error.refusal !== "link") return UNDO_REFUSAL_REASONS[error.refusal];
      if (isBroadPath(path, deps.home)) return UNDO_REFUSAL_REASONS.broad;
    }
    const items: unknown = target.dirManifest ?? [];
    const links: unknown = target.dirLinks ?? [];
    if (!Array.isArray(items) || !Array.isArray(links)) return UNDO_REFUSAL_REASONS.form;
    for (const item of [...items, ...links] as (SnapshotDirFileEntry | SnapshotDirLink)[]) {
      const rel: unknown = item?.relPath;
      if (
        typeof rel !== "string" ||
        rel === "" ||
        rel.includes("\0") ||
        isAbsolute(rel) ||
        rel.split(/[/\\]/).some((part) => part === "..")
      ) {
        return UNDO_REFUSAL_REASONS.outside;
      }
      // By name only: a link met inside the folder now is the plan's to skip, as above.
      if (!isBelow(path, resolve(path, rel))) return UNDO_REFUSAL_REASONS.outside;
    }
  }
  const folders: unknown = record.newFolders ?? [];
  if (!Array.isArray(folders)) return UNDO_REFUSAL_REASONS.form;
  for (const folder of folders as unknown[]) {
    if (
      typeof folder !== "string" ||
      !isAbsolute(folder) ||
      resolve(folder) !== folder ||
      !(targets as SnapshotTargetEntry[]).some(({ path }) => isBelow(folder, path))
    ) {
      return UNDO_REFUSAL_REASONS.form;
    }
    if (isBroadPath(folder, deps.home)) return UNDO_REFUSAL_REASONS.broad;
  }
  return null;
}

/** Whether `path` is written as a place in `folder`, and is not that folder itself. */
export function isBelow(folder: string, path: string): boolean {
  const steps = relative(folder, path);
  return steps !== "" && steps !== ".." && !/^\.\.[\\/]/.test(steps) && !isAbsolute(steps);
}

/** The folders on the way to `path` that are not there, the outermost last. */
export async function missingFoldersTo(path: string): Promise<string[]> {
  const missing: string[] = [];
  for (let at = dirname(path); dirname(at) !== at; at = dirname(at)) {
    const { stat, error } = await lstatSafe(at);
    if (stat !== null || error !== undefined) break;
    missing.push(at);
  }
  return missing;
}

export async function copyWithCow(
  src: string,
  dst: string,
  platform: NodeJS.Platform,
  exec: SnapshotExecFn,
): Promise<{ usedReflink: boolean; usedApfsClone: boolean }> {
  await mkdir(dirname(dst), { recursive: true, mode: 0o700 });
  if (platform === "darwin") {
    try {
      await exec("cp", ["-c", src, dst], { timeoutMs: 5000 });
      return { usedReflink: false, usedApfsClone: true };
    } catch {
      // Fallback to standard copyFile below.
    }
  }
  if (platform === "linux") {
    try {
      await copyFile(src, dst, fsConstants.COPYFILE_FICLONE_FORCE);
      return { usedReflink: true, usedApfsClone: false };
    } catch {
      // Not on Btrfs/XFS or cross-filesystem; fall back cleanly.
    }
  }
  await copyFile(src, dst);
  return { usedReflink: false, usedApfsClone: false };
}

/** Where the link at `path` leads, as it is written; null when none is there or it is not text. */
export async function linkTextAt(path: string): Promise<string | null> {
  const bytes = await readlink(path, { encoding: "buffer" }).catch(() => null);
  const text = bytes?.toString("utf8") ?? null;
  return text !== null && bytes?.equals(Buffer.from(text)) === true ? text : null;
}

/**
 * What stands at a place no copy is kept of, as one line, to see later whether the very same
 * stands there again; undefined where that can't be told: a folder, or a link that leads to one.
 */
export async function standsAt(path: string): Promise<string | undefined> {
  const [look] = await looksAt([path]);
  if (look instanceof Error || look?.kind === "folder" || look?.kind === "other") return undefined;
  if (!look) return "nothing";
  if (look.kind === "file") return `file ${idOf(look)}`;
  const behind = await stat(path, { bigint: true }).then(
    (info) => (info.isFile() ? idOf(lookOf(info)) : undefined),
    (error: unknown) => (errorCode(error) === "ENOENT" ? "nothing" : undefined),
  );
  return behind === undefined ? undefined : `link ${(await linkTextAt(path)) ?? ""} to ${behind}`;
}

/** Off Windows a name is any bytes. One that is not text is not found by the text it reads as. */
const NOT_TEXT = "\ufffd";

/** The path to look up on the disk. */
export const onDisk = ({ path, bytes }: OmittedEntry): string | Buffer =>
  bytes === undefined ? path : Buffer.from(bytes, "base64");

/**
 * The names in `folder` that are not text, each as an entry that is left out of a copy; with
 * them a name that is what one of them reads as, since the two are not told apart by a string.
 */
async function entriesNotText(folder: string): Promise<OmittedEntry[]> {
  const names = await readdir(folder, { encoding: "buffer" });
  const isText = (name: Buffer): boolean => name.equals(Buffer.from(name.toString("utf8")));
  const read = new Set(names.filter((name) => !isText(name)).map((name) => name.toString("utf8")));
  return names
    .filter((name) => read.has(name.toString("utf8")))
    .map((name) => ({
      path: join(folder, name.toString("utf8")),
      reason: "Its name is not text; it was omitted.",
      bytes: Buffer.concat([Buffer.from(folder + sep), name]).toString("base64"),
    }));
}

/**
 * The time now by the clock of the disk that `folder` is on, which gives what is changed its
 * date: that clock may lag behind this program's, or be another PC's.
 */
export async function diskTime(folder: string): Promise<number> {
  const mark = join(folder, `.time-${randomUUID()}`);
  try {
    await writeFile(mark, "", { flag: "wx", mode: 0o600 });
    return (await lstat(mark)).mtimeMs;
  } catch {
    return Date.now();
  } finally {
    await rm(mark, { force: true }).catch(() => undefined);
  }
}

/** Looked through right after a change at most, at about 10 µs each. */
export const LOOKED_AT_ONCE = 5_000;

/**
 * Whether anything of what is at `place`, and in it, was changed since a time (`diskTime`), by
 * the dates the disk keeps: no file is opened. Null once more than `room` would have to be
 * looked at.
 */
export async function changedSince(
  place: string | Buffer,
  from: number,
  room: { left: number },
): Promise<boolean | null> {
  // Names are taken byte for byte. Windows has none that are not text, and finds a long path
  // only by a string.
  const byBytes = sep === "/";
  const encoding = byBytes ? "latin1" : "utf8";
  const found = (path: string): PathLike => (byBytes ? Buffer.from(path, encoding) : path);
  const lookAt = (paths: readonly string[]): Promise<(Stats | null)[]> =>
    new Promise((resolvePromise) => {
      const infos: (Stats | null)[] = paths.map(() => null);
      let waiting = paths.length;
      if (waiting === 0) resolvePromise(infos);
      paths.forEach((path, index) => {
        lstatCallback(found(path), (error, info) => {
          if (!error) infos[index] = info;
          waiting -= 1;
          if (waiting === 0) resolvePromise(infos);
        });
      });
    });
  // One that is closed to her holds nothing that her command could change.
  const namesIn = (folder: string): Promise<string[]> =>
    new Promise((resolvePromise) => {
      readdirCallback(found(folder), { encoding }, (error, names) => {
        resolvePromise(error ? [] : names);
      });
    });

  const folders: string[] = [];
  /** Whether one of them was changed. */
  const oneOf = async (paths: readonly string[]): Promise<boolean> => {
    for (const [index, info] of (await lookAt(paths)).entries()) {
      if (!info) continue;
      // Some disks keep whole seconds only, or every other one, and some hundredths.
      const at = info.ctimeMs + (info.ctimeMs % 1000 === 0 ? 2000 : 20);
      if (at >= from) return true;
      if (info.isDirectory()) folders.push(paths[index] ?? "");
    }
    return false;
  };
  room.left -= 1;
  if (room.left < 0) return null;
  if (await oneOf([Buffer.from(place).toString(encoding)])) return true;
  for (let at = 0; at < folders.length; at += 1) {
    const folder = folders[at] ?? "";
    const paths = (await namesIn(folder)).map((name) => folder + sep + name);
    room.left -= paths.length;
    if (room.left < 0) return null;
    if (await oneOf(paths)) return true;
  }
  return false;
}

/**
 * What a folder holds, all the way down, by name; each file and folder is looked at, and none is
 * opened. `files` are those a copy may hold, within the limits.
 */
export async function collectDirectoryInventory(
  dirPath: string,
  snapshotRootCanonical: string,
  defaults: InventoryDefaults,
  options: {
    copyLimit?: number;
    byteLimit?: number;
    maxInventory?: number;
    /** Files that are named, and are not among those to copy. */
    without?: ReadonlySet<string>;
  } = {},
): Promise<DirectoryInventory> {
  const copyLimit = options.copyLimit ?? defaults.maxFilesPerDir;
  const byteLimit = options.byteLimit ?? defaults.maxTotalBytesPerDir;
  const maxInventory = options.maxInventory ?? MAX_INVENTORY_ENTRIES;
  // `canonical` reads a `\` as a `/`, which it is not off Windows.
  const rootCanon =
    sep === "/" && dirPath.includes("\\")
      ? await realpath(dirPath).catch(() => dirPath)
      : await canonical(dirPath);
  const files: DirectoryInventory["files"] = [];
  const links: SnapshotDirLink[] = [];
  const allRelPaths: string[] = [];
  const allLooks: (Look | null)[] = [];
  const allDirRelPaths: string[] = [];
  const allDirLooks: (Look | null)[] = [];
  const captureErrors: { path: string; reason: string }[] = [];
  const omittedEntries: OmittedEntry[] = [];
  const queue: string[] = [""];
  let totalBytes = 0;
  let truncated = false;
  let inventoryTruncated = false;
  const isHers = (folder: string): boolean => isInside(folder, snapshotRootCanonical);
  if (isHers(rootCanon)) queue.length = 0;
  // Her own copies are never looked into, and only on the way to them is each folder asked.
  const holdsHers = queue.length > 0 && isInside(snapshotRootCanonical, rootCanon);

  for (let at = 0; at < queue.length && !inventoryTruncated; at += 1) {
    const relDir = queue[at] ?? "";
    // Named as the folder was: behind a link on the way (macOS has some) it is written otherwise.
    const absDir = relDir === "" ? dirPath : join(dirPath, relDir);
    let entries;
    try {
      entries = await readdir(absDir, { withFileTypes: true });
      if (entries.some((entry) => entry.name.includes(NOT_TEXT))) {
        const left = await entriesNotText(absDir);
        omittedEntries.push(...left);
        const paths = new Set(left.map((entry) => entry.path));
        entries = entries.filter((entry) => !paths.has(join(absDir, entry.name)));
      }
    } catch (err) {
      captureErrors.push({
        path: absDir,
        reason: err instanceof Error ? err.message : String(err),
      });
      truncated = true;
      inventoryTruncated = true;
      break;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const paths = entries.map((entry) => absDir + (absDir.endsWith(sep) ? "" : sep) + entry.name);
    const looks = await looksAt(paths);
    for (const [index, entry] of entries.entries()) {
      const abs = paths[index] ?? "";
      const rel = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
      const found = looks[index] ?? null;
      const look = found instanceof Error ? null : found;
      if (entry.isSymbolicLink()) {
        const text = await linkTextAt(abs);
        if (text !== null) links.push({ relPath: rel, text });
        else omittedEntries.push({ path: abs, reason: "Symbolic link could not be read." });
        continue;
      }
      if (entry.isDirectory()) {
        if (holdsHers && isHers(join(rootCanon, rel))) continue;
        if (defaults.ignoreDirNames.has(entry.name)) {
          omittedEntries.push({
            path: abs,
            reason: `Ignored directory "${entry.name}" was omitted from directory snapshot.`,
            ...(look ? { id: idOf(look) } : {}),
          });
          continue;
        }
        if (allDirRelPaths.length >= maxInventory) {
          inventoryTruncated = true;
          truncated = true;
          break;
        }
        allDirRelPaths.push(rel);
        allDirLooks.push(look);
        queue.push(rel);
      } else if (entry.isFile()) {
        if (allRelPaths.length >= maxInventory) {
          inventoryTruncated = true;
          truncated = true;
          break;
        }
        allRelPaths.push(rel);
        allLooks.push(look);
        if (copyLimit <= 0 || options.without?.has(abs)) continue;
        if (files.length >= copyLimit) {
          truncated = true;
          continue;
        }
        if (found instanceof Error) {
          captureErrors.push({ path: abs, reason: found.message });
          truncated = true;
          continue;
        }
        if (look?.kind !== "file") continue;
        const sizeBytes = Number(look.size);
        if (totalBytes + sizeBytes > byteLimit) {
          truncated = true;
          continue;
        }
        totalBytes += sizeBytes;
        files.push({ relPath: rel, absPath: abs, sizeBytes, ...marksIn(look) });
      } else {
        omittedEntries.push({ path: abs, reason: "Neither a file nor a folder; it was omitted." });
      }
    }
  }
  return {
    files,
    allRelPaths,
    allLooks,
    allDirRelPaths,
    allDirLooks,
    links,
    truncated,
    inventoryTruncated,
    captureErrors,
    omittedEntries,
  };
}

/**
 * Whether a snapshot folder with no record was left by a capture that will never finish:
 * nothing in it changed for an hour and the program it names is gone, or nothing in it
 * changed for a week. Otherwise it may be one being made now and is kept: keeping one too
 * long costs room, taking one away loses the only copy of a file as it was.
 */
export async function recordlessAbandoned(dir: string): Promise<boolean> {
  const idleMs = Date.now() - (await newestChangeMs(dir));
  if (idleMs > RECORDLESS_FORGOTTEN_MS) return true;
  if (idleMs <= RECORDLESS_ABANDONED_MS) return false;
  const owner = await captureOwnerPid(dir);
  return owner === null || !processIsAlive(owner);
}
