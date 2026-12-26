import { AsyncLocalStorage } from "node:async_hooks";
import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { lstat, readlink, realpath } from "node:fs/promises";
import nodePath from "node:path";
import { memoInPathCheckScope } from "./pathCheckMemo.ts";

/**
 * One place can have several names. A link is the plain case; the rest only the system
 * itself can undo: a Windows short name (`C:\Users\RUNNER~1` for `C:\Users\runneradmin`,
 * which is what `os.tmpdir()` hands out there), a different spelling of upper and lower
 * case on Windows and on an ordinary macOS disk, a drive letter in either case, `/` for `\`.
 *
 * The permission rules compare paths, so both sides of every comparison must be turned into
 * the same name by the same steps. Here: links are followed for as much of the path as
 * exists, then the system is asked for the true name of that part (`realpath.native`), and
 * whatever does not exist yet is added back unchanged. A path that exists and a path that
 * does not therefore agree on every folder they share. Before this, a path that existed was
 * named by the system and one that did not was named as typed, and on Windows the two never
 * met: her own folder looked like someone else's, and a private folder like a public one.
 */

/** What the rules need from the system to name a path. Tests stand in a Windows or macOS one. */
export interface PathHost {
  readonly platform: NodeJS.Platform;
  readonly path: Pick<typeof nodePath, "isAbsolute" | "parse">;
  /** Throws, with the system's error code, when nothing is there. */
  isSymlinkSync(path: string): boolean;
  readlinkSync(path: string): string;
  /** The system's own name for something that exists: long names, true case, links followed. */
  realpathNativeSync(path: string): string;
  /** Which file a name leads to and which disk it is on, or null when nothing is there. */
  identitySync(path: string): { device: string; file: string } | null;
}

export const NODE_PATH_HOST: PathHost = {
  platform: process.platform,
  path: nodePath,
  isSymlinkSync: (path) => lstatSync(path).isSymbolicLink(),
  readlinkSync: (path) => readlinkSync(path),
  realpathNativeSync: (path) => realpathSync.native(path),
  identitySync: (path) => {
    try {
      const info = statSync(path, { bigint: true });
      return { device: String(info.dev), file: String(info.ino) };
    } catch {
      return null;
    }
  },
};

const toSlashes = (path: string): string => path.replace(/\\/g, "/");

/** What one name was found to be, while one judgement looks at it more than once. */
export type LinkAnswer =
  { link: false } | { link: true; target: string | null } | { error: unknown };

/** What one judgement has asked the system so far (see `withLinkMemo`). */
interface JudgementMemo {
  /** Each name's "is it a link, and to where", once known. */
  links: Map<string, LinkAnswer>;
  /** The same, while it is being asked without waiting (`linkAnswerOnce`). */
  linksAsked: Map<string, Promise<LinkAnswer>>;
  /** Each path's `realpath`, or its failure. */
  realpaths: Map<string, Promise<string>>;
  /** Each path's true name (`canonical` in riskRules.ts). */
  trueNames: Map<string, Promise<string>>;
}

const linkMemo = new AsyncLocalStorage<JudgementMemo>();

/**
 * Runs `judge` with every name's "is it a link, and to where", every path's `realpath` and
 * every path's true name asked of the system at most once. One judgement of a command looks at
 * the same folders many times over (every folder on PATH, once to find a program and once for
 * her own launchers, each folder on the way to each; her folder, and the folders on the way to
 * each word of the line, once per rule): on a Windows machine with fifty PATH folders that was
 * thousands of lookups and seconds per verdict. Only within `judge`: nothing is kept from one
 * judgement to the next.
 */
export function withLinkMemo<T>(judge: () => T): T {
  if (linkMemo.getStore() !== undefined) return judge();
  return linkMemo.run(
    { links: new Map(), linksAsked: new Map(), realpaths: new Map(), trueNames: new Map() },
    judge,
  );
}

/** `ask(key)` once per judgement for each key of `table`; outside a judgement, every time. */
function oncePerJudgement<T>(
  table: (memo: JudgementMemo) => Map<string, Promise<T>>,
  key: string,
  ask: (key: string) => Promise<T>,
): Promise<T> {
  const store = linkMemo.getStore();
  if (store === undefined) return ask(key);
  const memo = table(store);
  const known = memo.get(key);
  if (known !== undefined) return known;
  const answer = ask(key);
  memo.set(key, answer);
  return answer;
}

/**
 * `name(path)`, asked once per judgement for each path (see `withLinkMemo`); outside one, every
 * time. For the true name of a path, which one judgement asks again for every rule it applies.
 */
export function trueNameOnce(
  path: string,
  name: (path: string) => Promise<string>,
): Promise<string> {
  return oncePerJudgement((memo) => memo.trueNames, path, name);
}

/** `realpath` (node:fs/promises), asked once per judgement for each path; a failure as well. */
export function realpathOnce(path: string): Promise<string> {
  return oncePerJudgement(
    (memo) => memo.realpaths,
    path,
    (p) => realpath(p),
  );
}

/**
 * Whether a name is a link and to where, by `lstat` and `readlink` without waiting on the
 * system's thread, asked once per judgement (the same answer `linkAnswer` gives and keeps).
 */
export function linkAnswerOnce(candidate: string): Promise<LinkAnswer> {
  const known = linkMemo.getStore()?.links.get(candidate);
  if (known !== undefined) return Promise.resolve(known);
  return oncePerJudgement(
    (memo) => memo.linksAsked,
    candidate,
    async (name): Promise<LinkAnswer> => {
      let answer: LinkAnswer;
      try {
        if (!(await lstat(name)).isSymbolicLink()) {
          answer = { link: false };
        } else {
          answer = await readlink(name).then(
            (target): LinkAnswer => ({ link: true, target }),
            (): LinkAnswer => ({ link: true, target: null }),
          );
        }
      } catch (error) {
        answer = { error };
      }
      linkMemo.getStore()?.links.set(name, answer);
      return answer;
    },
  );
}

/** `host.isSymlinkSync` and `host.readlinkSync` for one name, asked once per judgement. */
function linkAnswer(candidate: string, host: PathHost): LinkAnswer {
  const ask = (): LinkAnswer => {
    try {
      if (!host.isSymlinkSync(candidate)) return { link: false };
    } catch (error) {
      return { error };
    }
    try {
      return { link: true, target: host.readlinkSync(candidate) };
    } catch {
      return { link: true, target: null };
    }
  };
  if (host !== NODE_PATH_HOST) return ask();
  const memo = linkMemo.getStore()?.links;
  if (memo === undefined) return memoInPathCheckScope("link", candidate, ask);
  const known = memo.get(candidate);
  if (known !== undefined) return known;
  const answer = ask();
  memo.set(candidate, answer);
  return answer;
}

/**
 * The drive letter this account's home share is mapped to (`HOMEDRIVE`, when `HOMESHARE`
 * names a share), lower case with its colon, or null. It is the one mapped drive that can be
 * told from a local one without asking the system, which would itself be a lookup.
 */
function mappedHomeShareDrive(): string | null {
  const share = process.env["HOMESHARE"]?.trim() ?? "";
  const drive = process.env["HOMEDRIVE"]?.trim() ?? "";
  if (!/^[\\/]{2}[^\\/]/.test(share) || !/^[A-Za-z]:$/.test(drive)) return null;
  return drive.toLowerCase();
}

/**
 * True for a name that is on another machine, or may be, by its spelling alone: on Windows
 * `\\host\share`, `//host/share`, every `\\?\` and `\\.\` device name (`\\?\UNC\host\share`
 * among them), an NT name (`\??\UNC\host\share`), and the drive the home share is mapped to.
 * Looking one up makes Windows reach out to that machine and offer it the account's
 * sign-in, so nothing that judges a command or a path ever does. On other systems `//` is a
 * local folder and this is always false. Links are not followed here; see
 * `leadsToAnotherMachineSync`.
 */
export function isNetworkPath(path: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "win32") return false;
  const slashed = toSlashes(path).trimStart();
  if (/^\/\//.test(slashed) || /^\/\?\?\//.test(slashed)) return true;
  const drive = mappedHomeShareDrive();
  return drive !== null && slashed.toLowerCase().startsWith(drive);
}

/**
 * The name a network path is compared under, from its spelling alone (nothing is looked up):
 * slash-separated, `\\?\UNC\` and `\??\UNC\` written as `//`, `.` and `..` taken out the way
 * Windows does (never above the share).
 */
function networkName(path: string): string {
  let slashed = toSlashes(path).trimStart();
  if (/^\/\/[?.]\/UNC\//i.test(slashed) || /^\/\?\?\/UNC\//i.test(slashed)) {
    slashed = `//${slashed.slice(8)}`;
  } else if (/^\/\?\?\//.test(slashed)) {
    slashed = `//?/${slashed.slice(4)}`;
  }
  const tidied = toSlashes(nodePath.win32.normalize(slashed));
  // `\\host` alone is tidied into `\host`, which is no longer a network name: kept as written.
  return isNetworkPath(tidied, "win32") ? tidied : slashed;
}

/**
 * Whether names on this host can lead to another machine. The real host goes by the platform
 * as it is now, so a test that stands in Windows for this process is judged as Windows.
 */
function mayReachAnotherMachine(host: PathHost): boolean {
  return host.platform === "win32" || (host === NODE_PATH_HOST && process.platform === "win32");
}

/** The folder a slash-separated absolute path sits in; the path itself once it is a root. */
function parentOf(path: string, host: PathHost): string {
  const root = toSlashes(host.path.parse(path).root || "/");
  const trimmed = path.length > root.length ? path.replace(/(?<!\/)\/+$/, "") : path;
  if (trimmed.length <= root.length) return trimmed;
  const cut = trimmed.lastIndexOf("/");
  return cut < root.length ? root : trimmed.slice(0, cut);
}

function lastSegment(path: string): string {
  const trimmed = path.replace(/(?<!\/)\/+$/, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1);
}

/** The deepest part of a slash-separated absolute path that exists, and the names below it. */
function splitAtExisting(
  path: string,
  host: PathHost,
  nameOf: (existing: string) => string | null,
): { real: string; rest: string[] } | null {
  let current = path;
  const rest: string[] = [];
  for (;;) {
    const real = nameOf(current);
    if (real !== null) return { real: toSlashes(real), rest };
    const parent = parentOf(current, host);
    if (parent === current) return null;
    rest.unshift(lastSegment(current));
    current = parent;
  }
}

function joinRest(real: string, rest: readonly string[]): string {
  if (rest.length === 0) return real;
  return `${real.replace(/(?<!\/)\/+$/, "")}/${rest.join("/")}`;
}

/**
 * The system's name for the part of `path` that exists, with the rest added back. `path`
 * is absolute, slash-separated and already free of links. When the system cannot name
 * any of it (some RAM disks refuse), the path comes back as it was, for both sides alike.
 */
export function nativeNameSync(path: string, host: PathHost = NODE_PATH_HOST): string {
  // Asked of a name on another machine, or one a link turns into one, this asks nothing.
  if (leadsToAnotherMachineSync(path, host)) return canonicalNameSync(path, host);
  return nameOfExistingPartSync(path, host);
}

/** `nativeNameSync` for a name already known to be local and free of links. */
function nameOfExistingPartSync(path: string, host: PathHost): string {
  const found = splitAtExisting(path, host, (existing) => {
    try {
      return host.realpathNativeSync(existing);
    } catch {
      return null;
    }
  });
  return found === null ? path : joinRest(found.real, found.rest);
}

/** As `nativeNameSync`, without holding up the thread. Always the real system. */
export async function nativeName(path: string): Promise<string> {
  if (leadsToAnotherMachineSync(path)) return canonicalNameSync(toSlashes(path));
  let current = toSlashes(path);
  const rest: string[] = [];
  for (;;) {
    try {
      return joinRest(toSlashes(await realpathOnce(current)), rest);
    } catch {
      const parent = parentOf(current, NODE_PATH_HOST);
      if (parent === current) return toSlashes(path);
      rest.unshift(lastSegment(current));
      current = parent;
    }
  }
}

/**
 * Follows links for as much of an absolute path as exists, a dangling link included, so a
 * link cannot dodge the rules; `..` is applied after the links before it, as the system
 * does. Slash-separated in and out. A relative path is returned untouched.
 *
 * A network name is never looked up: given one, or led to one by a link, this stops there
 * and gives the network name with the rest of the path put after it, by spelling alone.
 */
function followLinksSync(clean: string, host: PathHost): string {
  const windows = mayReachAnotherMachine(host);
  if (windows && isNetworkPath(clean, "win32")) return networkName(clean);
  // A name from a root without a drive (`\x`) is on the current folder's drive: when that
  // folder is on a share, the name is on the share, and named by spelling alone.
  if (windows && /^[\\/](?![\\/])/.test(clean)) {
    const cwd = process.cwd();
    if (isNetworkPath(cwd, "win32")) {
      const shareRoot = toSlashes(nodePath.win32.parse(networkName(cwd)).root).replace(/(?<!\/)\/+$/, "");
      return networkName(`${shareRoot}${toSlashes(clean)}`);
    }
  }
  if (!host.path.isAbsolute(clean)) return clean;
  let currentRoot = toSlashes(host.path.parse(clean).root || "/");
  let currentRootPrefix = currentRoot.endsWith("/") ? currentRoot : `${currentRoot}/`;
  const buildPath = (segs: readonly string[]): string =>
    segs.length === 0 ? currentRoot : `${currentRootPrefix}${segs.join("/")}`;

  const queue = clean
    .slice(currentRoot.length)
    .split(/\/+/)
    .filter((s) => s.length > 0 && s !== ".");
  let dotDotCount = 0;
  for (const s of queue) {
    if (s === "..") dotDotCount += 1;
  }

  const resolvedSegs: string[] = [];
  let missingDepth = 0;
  let hops = 0;

  while (queue.length > 0) {
    const seg = queue.shift();
    if (seg === undefined || seg === ".") continue;
    if (seg === "..") {
      dotDotCount -= 1;
      if (missingDepth > 0) missingDepth -= 1;
      if (resolvedSegs.length > 0) resolvedSegs.pop();
      continue;
    }
    if (missingDepth > 0) {
      if (dotDotCount === 0) {
        resolvedSegs.push(seg, ...queue);
        break;
      }
      resolvedSegs.push(seg);
      missingDepth += 1;
      continue;
    }
    resolvedSegs.push(seg);
    const candidate = buildPath(resolvedSegs);
    const answer = linkAnswer(candidate, host);
    if ("error" in answer) {
      const code = (answer.error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        missingDepth = 1;
        if (dotDotCount === 0 && queue.length > 0) {
          resolvedSegs.push(...queue);
          break;
        }
      }
      continue;
    }
    if (answer.link) {
      hops += 1;
      if (hops > 64) {
        return candidate;
      }
      if (answer.target === null) return candidate;
      const rawTarget = answer.target;
      let targetNorm = toSlashes(rawTarget);
      if (/^\/\/\?\/UNC\//i.test(targetNorm)) {
        targetNorm = `//${targetNorm.slice(8)}`;
      } else if (/^\/\/[?.]\//.test(targetNorm)) {
        targetNorm = targetNorm.slice(4);
      }
      if (windows && isNetworkPath(targetNorm, "win32")) {
        return networkName([targetNorm, ...queue].join("/"));
      }
      const targetRoot = host.path.parse(targetNorm).root;
      if (targetRoot) {
        currentRoot = toSlashes(targetRoot);
        currentRootPrefix = currentRoot.endsWith("/") ? currentRoot : `${currentRoot}/`;
        resolvedSegs.length = 0;
        missingDepth = 0;
        const targetSegs = targetNorm
          .slice(targetRoot.length)
          .split(/\/+/)
          .filter((s) => s.length > 0 && s !== ".");
        for (const ts of targetSegs) {
          if (ts === "..") dotDotCount += 1;
        }
        queue.unshift(...targetSegs);
      } else if (targetNorm.startsWith("/")) {
        resolvedSegs.length = 0;
        missingDepth = 0;
        const targetSegs = targetNorm.split(/\/+/).filter((s) => s.length > 0 && s !== ".");
        for (const ts of targetSegs) {
          if (ts === "..") dotDotCount += 1;
        }
        queue.unshift(...targetSegs);
      } else {
        resolvedSegs.pop();
        missingDepth = 0;
        const targetSegs = targetNorm.split(/\/+/).filter((s) => s.length > 0 && s !== ".");
        for (const ts of targetSegs) {
          if (ts === "..") dotDotCount += 1;
        }
        queue.unshift(...targetSegs);
      }
    }
  }

  return buildPath(resolvedSegs);
}

/**
 * The name a path is compared under: links followed, then the system's own name for the
 * part that exists. Slash-separated in and out; a relative path is returned untouched.
 */
export function canonicalNameSync(clean: string, host: PathHost = NODE_PATH_HOST): string {
  const followed = followLinksSync(clean, host);
  if (mayReachAnotherMachine(host) && isNetworkPath(followed, "win32")) return followed;
  if (!host.path.isAbsolute(followed)) return followed;
  return nameOfExistingPartSync(followed, host);
}

/**
 * True when looking `path` up would reach another machine: it is a network name
 * (`isNetworkPath`), or a link on the way leads to one (followed with `lstat` and
 * `readlink`, which read a link itself and go no further), or it is relative and the
 * current folder is on one. Anything that judges a command or a path asks this before it
 * looks a name up, and treats a yes as not known. Always false off Windows.
 */
export function leadsToAnotherMachineSync(path: string, host: PathHost = NODE_PATH_HOST): boolean {
  if (!mayReachAnotherMachine(host)) return false;
  if (isNetworkPath(path, "win32")) return true;
  let absolute = toSlashes(path);
  // A name without a drive (`notes.txt`, `\\notes.txt`) is on the current folder's drive, or
  // in it: where that folder is a share, so is the name.
  const driveless = !/^[A-Za-z]:/.test(absolute);
  if (driveless && isNetworkPath(process.cwd(), "win32")) return true;
  if (driveless && !host.path.isAbsolute(absolute)) {
    absolute = `${toSlashes(process.cwd()).replace(/(?<!\/)\/+$/, "")}/${absolute}`;
  }
  return isNetworkPath(followLinksSync(absolute, host), "win32");
}

/**
 * "Network path: do not look", for everything that is worked out for a question while the user
 * has not said yes: what is touched, the undo, whether anything is sent, the preview and its
 * comparison, whether a step stays in its folder. Each entrance to such work asks this before
 * the disk is asked about `path`, and then says that it can't tell. She may have been talked
 * into the path, and looking it up offers the account's sign-in to whoever answers there.
 * Once the user has said yes, the tool itself looks where it has to.
 *
 * `platform`: the system `path` is a name of. The drive the home share is mapped to counts as
 * well (see `isNetworkPath`); any other mapped drive looks like a local one, and only asking
 * for it would tell.
 */
export function networkPathDoNotLook(
  path: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return isNetworkPath(path, platform) || leadsToAnotherMachineSync(path);
}

/**
 * The name `path` is compared under when looking it up would reach another machine
 * (`leadsToAnotherMachineSync`): made from its spelling alone, links up to the share followed
 * with `lstat` and `readlink` only, slash-separated. Null for a local path, which may be
 * looked up. For every canonicalizer that resolves names on disk: it asks this first.
 */
export function nameOnAnotherMachineSync(
  path: string,
  host: PathHost = NODE_PATH_HOST,
): string | null {
  if (!leadsToAnotherMachineSync(path, host)) return null;
  let absolute = toSlashes(path);
  if (!isNetworkPath(absolute, "win32") && !host.path.isAbsolute(absolute)) {
    absolute = `${toSlashes(process.cwd()).replace(/(?<!\/)\/+$/, "")}/${absolute}`;
  }
  return canonicalNameSync(absolute, host);
}

const withoutTrailingSlash = (name: string): string => name.replace(/(?<!\/)\/+$/, "") || "/";

/**
 * Upper and lower case made one, and on macOS the two ways of writing an accented letter.
 * For a rule that refuses or asks only: this makes one name of more spellings than any disk
 * does (see `foldForAllow`), which there is the safe way to be wrong.
 */
function fold(name: string, host: PathHost): string {
  return host.platform === "darwin" ? name.normalize("NFC").toLowerCase() : name.toLowerCase();
}

/**
 * The same for a rule that lets a thing through, where taking two folders for one is the
 * unsafe way to be wrong. Only A-Z are made lower case. A disk has a case table of its own
 * for every other letter, and it is not this language's: to NTFS the Kelvin sign (U+212A)
 * and `k` are two names, and here they would be one. So a spelling that differs in the
 * case of any other letter counts as another place, and is asked about.
 */
function foldForAllow(name: string, host: PathHost): string {
  const written = host.platform === "darwin" ? name.normalize("NFC") : name;
  return written.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
}

/**
 * The key for a rule that refuses or asks: where the system may treat two spellings as one
 * place (Windows, macOS), they are one place here. On a macOS disk that does tell case
 * apart this asks about a folder that merely looks like a private one, which is the safe
 * way to be wrong.
 */
export function refusalKey(name: string, host: PathHost = NODE_PATH_HOST): string {
  const trimmed = withoutTrailingSlash(toSlashes(name));
  return host.platform === "win32" || host.platform === "darwin" ? fold(trimmed, host) : trimmed;
}

const caseProbeCache = new Map<string, boolean | null>();
const CASE_PROBE_CACHE_LIMIT = 512;

function swapCase(text: string): string {
  let out = "";
  for (const ch of text) {
    const lower = ch.toLowerCase();
    out += ch === lower ? ch.toUpperCase() : lower;
  }
  return out;
}

/**
 * Whether the disk under an existing folder treats `Notes` and `notes` as one name: true,
 * false, or null when it cannot be told. Asked by spelling the folder's own path in the
 * other case and seeing whether that leads to the same folder.
 */
function diskFoldsCase(existing: string, host: PathHost): boolean | null {
  const cached = host === NODE_PATH_HOST ? caseProbeCache.get(existing) : undefined;
  if (cached !== undefined) return cached;
  const answer = ((): boolean | null => {
    const swapped = swapCase(existing);
    if (swapped === existing) return null;
    const here = host.identitySync(existing);
    if (here === null) return null;
    const there = host.identitySync(swapped);
    if (there === null || there.device !== here.device || there.file !== here.file) return false;
    // The folder's own name is kept by the disk above it. Where that is another disk (the
    // folder is where a disk is attached), this has said nothing about the disk inside.
    const parent = parentOf(existing, host);
    const above = parent === existing ? null : host.identitySync(parent);
    if (above === null || above.device !== here.device) return null;
    return true;
  })();
  if (host === NODE_PATH_HOST) {
    if (caseProbeCache.size >= CASE_PROBE_CACHE_LIMIT) caseProbeCache.clear();
    caseProbeCache.set(existing, answer);
  }
  return answer;
}

/**
 * Whether two spellings that differ only in case are certainly the same place under
 * `folderName`. Windows: yes. macOS: only when the disk holding the folder is seen to work
 * that way. Anywhere else, and whenever it cannot be told: no.
 */
function certainlyFoldsCase(folderName: string, host: PathHost): boolean {
  if (host.platform === "win32") return true;
  if (host.platform !== "darwin") return false;
  const found = splitAtExisting(folderName, host, (existing) =>
    host.identitySync(existing) === null ? null : existing,
  );
  return found !== null && diskFoldsCase(withoutTrailingSlash(found.real), host) === true;
}

function sameOrBelow(path: string, folder: string): boolean {
  return path === folder || path.startsWith(folder.endsWith("/") ? folder : `${folder}/`);
}

/**
 * True only when `pathName` is certainly `folderName` or inside it. This is what lets a
 * thing through unasked (her own folder) and what keeps a file inside a root, so a doubt
 * counts as outside. Both names come from `canonicalNameSync`.
 */
export function isSameOrInsideName(
  pathName: string,
  folderName: string,
  host: PathHost = NODE_PATH_HOST,
): boolean {
  const path = withoutTrailingSlash(toSlashes(pathName));
  const folder = withoutTrailingSlash(toSlashes(folderName));
  if (sameOrBelow(path, folder)) return true;
  if (!certainlyFoldsCase(folder, host)) return false;
  return sameOrBelow(foldForAllow(path, host), foldForAllow(folder, host));
}
