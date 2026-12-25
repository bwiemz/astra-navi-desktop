import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { readSmallFile, type GitSetting } from "./gitRepoSafety.ts";
import { isInside } from "./riskRules.ts";
import type { OwnRepository, WorktreeGit } from "./worktreeGit.ts";
import { splitNul } from "./worktreeListing.ts";

/**
 * Which of a project's git settings are used on a worker's files: those from before the worker
 * started. A worker that nothing confines can change the project's own `.git/config` with a plain
 * `git config` in its copy.
 */

export interface StartSettings {
  /** What decides how git reads and writes the project's files. */
  readonly config: readonly GitSetting[];
  /** The settings that could start a program, as fingerprints; null in copies older than this. */
  readonly programs: readonly string[] | null;
  /** The project's `.git/info/attributes` and `.git/info/exclude`. */
  readonly attributes: string;
  readonly exclude: string;
}

export interface LaterPrograms {
  /** The settings that start one, by name. */
  readonly keys: readonly string[];
  /** The filters whose program is a new one, or another one than before. */
  readonly filters: ReadonlySet<string>;
}

/** Nothing on fetching or showing is here: neither is done with these settings. */
const FILE_SETTING =
  /^(?:core\.(?:autocrlf|eol|safecrlf|checkroundtripencoding|filemode|symlinks|ignorecase|precomposeunicode|protecthfs|protectntfs|trustctime|checkstat|longpaths|excludesfile|attributesfile)|filter\..+|merge\..+|diff\.(?:renames|renamelimit|algorithm)|lfs\..+|commit\.gpgsign|user\.signingkey|gpg\..+|i18n\.commitencoding)$/;

const PROGRAM_SETTING =
  /^(?:core\.(?:fsmonitor|hookspath|pager|editor|sshcommand|askpass|gitproxy|alternaterefscommand)|sequence\.editor|pager\..+|credential\.(?:.+\.)?helper|filter\..+\.(?:clean|smudge|process)|diff\.(?:external|.+\.(?:command|textconv))|merge\..+\.driver|(?:difftool|mergetool|guitool|browser|man|trailer)\..+\.(?:cmd|command|path)|gpg\.(?:.+\.)?(?:program|defaultkeycommand)|remote\..+\.(?:uploadpack|receivepack|vcs)|uploadpack\.packobjectshook|gc\.recentobjectshook|interactive\.difffilter|lfs\.(?:extension|customtransfer)\..+|hook\..+\.command|include(?:if\..+)?\.path)$/i;

function startsProgram({ key, value }: GitSetting): boolean {
  if (!value || /^(?:true|false)$/i.test(value)) return false;
  if (/^(?:alias\..+|submodule\..+\.update)$/i.test(key)) return value.startsWith("!");
  return PROGRAM_SETTING.test(key);
}

function fingerprint({ key, value }: GitSetting): string {
  return createHash("sha256").update(`${key}\0${value}`).digest("hex").slice(0, 32);
}

function lastValue(settings: readonly GitSetting[], key: string): string | null {
  return settings.findLast((setting) => setting.key === key)?.value ?? null;
}

/** The filter that a setting such as `filter.lfs.clean` belongs to. */
function filterOf(key: string): string | null {
  return key.match(/^filter\.(.+)\.[^.]+$/s)?.[1] ?? null;
}

interface ScopedSetting extends GitSetting {
  /** From the repository itself, not from the owner's account or the system. */
  local: boolean;
}

function parseSettings(listed: string, withScope: boolean): ScopedSetting[] {
  const tokens = splitNul(listed);
  const step = withScope ? 2 : 1;
  const out: ScopedSetting[] = [];
  for (let i = 0; i + step <= tokens.length; i += step) {
    const text = tokens[i + step - 1] ?? "";
    const end = text.indexOf("\n");
    out.push({
      key: end < 0 ? text : text.slice(0, end),
      value: end < 0 ? null : text.slice(end + 1),
      local: !withScope || !/^(?:system|global)$/.test(tokens[i] ?? ""),
    });
  }
  return out;
}

async function settingsNow(git: WorktreeGit, repoRoot: string): Promise<ScopedSetting[]> {
  const list = ["config", "--list", "-z"];
  return git.inProject(repoRoot, [...list, "--show-scope"]).then(
    ({ stdout }) => parseSettings(stdout, true),
    // Git before 2.26 doesn't say where a setting is from.
    async () => parseSettings((await git.inProject(repoRoot, list)).stdout, false),
  );
}

async function asStartSettings(
  known: readonly GitSetting[],
  commonDir: string,
  programs: readonly string[] | null,
): Promise<StartSettings> {
  const info = (name: string): Promise<string> =>
    readSmallFile(join(commonDir, "info", name)).then(
      (bytes) => bytes.toString("utf8"),
      () => "",
    );
  // Git LFS takes a relative folder from the git folder it runs in, which is ours here.
  const storage = lastValue(known, "lfs.storage") || "lfs";
  return {
    config: [
      ...known
        .filter(({ key }) => FILE_SETTING.test(key))
        .map(({ key, value }) => ({ key, value })),
      {
        key: "lfs.storage",
        value: isAbsolute(storage) || storage.startsWith("~") ? storage : join(commonDir, storage),
      },
    ],
    programs,
    attributes: await info("attributes"),
    exclude: await info("exclude"),
  };
}

/**
 * The project's settings, to be noted before a worker starts. `others` are the notes of its other
 * copies: a program that the settings name now but did not when one of those was made may be the
 * work of its worker. It is left out, and `safeToFetch` is then false.
 */
export async function readStartSettings(
  git: WorktreeGit,
  repoRoot: string,
  commonDir: string,
  others: readonly StartSettings[],
): Promise<{ settings: StartSettings; safeToFetch: boolean }> {
  const now = await settingsNow(git, repoRoot);
  const known = now.filter(
    (setting) =>
      !startsProgram(setting) ||
      others.every(({ programs }) => programs === null || programs.includes(fingerprint(setting))),
  );
  return {
    settings: await asStartSettings(known, commonDir, known.filter(startsProgram).map(fingerprint)),
    safeToFetch: known.length === now.length,
  };
}

/**
 * For a copy made before its project's settings were noted. A program that only the repository
 * itself names is left out: it may be the worker's.
 */
export async function guessStartSettings(
  git: WorktreeGit,
  repoRoot: string,
  commonDir: string,
): Promise<StartSettings> {
  const now = await settingsNow(git, repoRoot);
  const known = now.filter((setting) => !(setting.local && startsProgram(setting)));
  return asStartSettings(known, commonDir, null);
}

/** Checks settings read back from a file, which something else may have written to. */
export function asSettings(value: unknown): StartSettings | null {
  if (typeof value !== "object" || value === null) return null;
  const { config, programs, attributes, exclude } = value as Record<string, unknown>;
  const isSetting = (one: unknown): one is GitSetting => {
    const { key, value: text } = (one ?? {}) as Record<string, unknown>;
    return (
      typeof key === "string" &&
      FILE_SETTING.test(key) &&
      (text === null || typeof text === "string")
    );
  };
  if (!Array.isArray(config) || !config.every(isSetting)) return null;
  if (programs !== null && !Array.isArray(programs)) return null;
  if (typeof attributes !== "string" || typeof exclude !== "string") return null;
  return { config, programs: programs?.map(String) ?? null, attributes, exclude };
}

/** What the project's settings start now that they did not at `start`. */
export async function laterPrograms(
  git: WorktreeGit,
  repoRoot: string,
  start: StartSettings,
): Promise<LaterPrograms> {
  const now = (await settingsNow(git, repoRoot)).filter(startsProgram);
  const later = now.filter((one) => start.programs?.includes(fingerprint(one)) === false);
  const filters = now
    .filter(({ key, value }) => lastValue(start.config, key) !== value)
    .map(({ key }) => filterOf(key))
    .filter((name) => name !== null);
  return { keys: [...new Set(later.map(({ key }) => key))].sort(), filters: new Set(filters) };
}

/** For a call that writes or compares the owner's files: each filter as it was at `start`. */
export async function laterFiltersOff(
  git: WorktreeGit,
  repoRoot: string,
  start: StartSettings,
): Promise<Record<string, string>> {
  const { filters } = await laterPrograms(git, repoRoot, start);
  const settings = [...filters].flatMap((filter) =>
    ["clean", "smudge", "process", "required"].map((part): [string, string] => {
      const key = `filter.${filter}.${part}`;
      return [key, lastValue(start.config, key) ?? (part === "required" ? "false" : "")];
    }),
  );
  if (settings.length === 0) return {};
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(settings.length) };
  for (const [i, [key, value]] of settings.entries()) {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  }
  return env;
}

/** What in a command names the folder that git runs a filter in, or finds it. */
const FINDS_PROJECT =
  /show-(?:toplevel|cdup)|\bpwd\b|\bGIT_(?:DIR|WORK_TREE|PREFIX)\b|(?:^|[\s"'=])\.\.?[\\/]/i;

/**
 * The filters whose program is a file of the project itself (`clean = python tools/strip.py`).
 * Git runs a filter among the files it reads, and in a copy that program is the worker's: such a
 * filter can't be used there.
 */
export function filtersOfProject(
  start: StartSettings,
  worktreePath: string,
  repoRoot: string,
): Set<string> {
  const names = new Set<string>();
  for (const { key, value } of start.config) {
    const extension = key.startsWith("lfs.extension.");
    const filter = extension ? "lfs" : filterOf(key);
    if (filter === null || !value) continue;
    // Its other words are options, which a file of the project could be named like.
    if (!extension && /^git-lfs(?:\.exe)?\s/.test(value)) continue;
    const words = value.split(/[\s"'`;|&<>()=]+/).filter(Boolean);
    // A program without a folder is looked up on the owner's PATH.
    if (!/[\\/]/.test(words[0] ?? "")) words.shift();
    const isProjectFile = words.some((word) =>
      isAbsolute(word)
        ? isInside(resolve(word), dirname(worktreePath))
        : [worktreePath, repoRoot].some((folder) => existsSync(join(folder, word))),
    );
    if (isProjectFile || FINDS_PROJECT.test(value)) names.add(filter);
  }
  return names;
}

/** Settings as a git config file. A section may come more than once. */
function configText(settings: readonly GitSetting[]): string {
  const quoted = (text: string): string =>
    `"${text.replace(/[\\"]/g, "\\$&").replaceAll("\n", "\\n").replaceAll("\t", "\\t")}"`;
  return settings
    .map(({ key, value }) => {
      const first = key.indexOf(".");
      const last = key.lastIndexOf(".");
      const subsection = first === last ? "" : ` ${quoted(key.slice(first + 1, last))}`;
      const given = value === null ? "" : ` = ${quoted(value)}`;
      return `[${key.slice(0, first)}${subsection}]\n\t${key.slice(last + 1)}${given}\n`;
    })
    .join("");
}

export interface OwnRepositoryOptions {
  /** The folder new objects go to. */
  objects: string;
  head?: string;
  /** Without them git shows and compares content as it is, whatever attributes say. */
  settings?: StartSettings;
  /** Filters among `settings` that must not run here. */
  withoutFilters?: ReadonlySet<string> | "all";
  workTree?: string;
  index?: string;
  /** Only files of this name are put into the work tree; the others count as left out. */
  onlyFiles?: string;
  /** What is stored is thrown away again: packing it tightly would only cost time. */
  throwaway?: boolean;
}

/** Makes a git folder of our own that only borrows a repository's objects. */
export async function makeOwnRepository(
  dir: string,
  options: OwnRepositoryOptions,
): Promise<OwnRepository> {
  const { settings, withoutFilters } = options;
  await mkdir(join(dir, "refs"), { recursive: true });
  await mkdir(join(dir, "info"), { recursive: true });
  const isLeftOut = (key: string): boolean => {
    const filter = filterOf(key);
    return filter !== null && (withoutFilters === "all" || withoutFilters?.has(filter) === true);
  };
  const ours: Record<string, string> = {
    "core.repositoryformatversion": "0",
    "core.bare": "false",
    // Makes git look past "skip" marks on files that are there after all.
    "core.sparseCheckout": "true",
    "core.sparseCheckoutCone": "false",
    "core.splitIndex": "false",
    "core.untrackedCache": "false",
    ...(options.throwaway
      ? {
          "core.compression": "0",
          "core.looseCompression": "0",
          "pack.compression": "0",
          // Files past this are not read into memory, and git then calls them binary unread.
          "core.bigFileThreshold": "32m",
          "lfs.storage": join(dir, "lfs"),
        }
      : {}),
    ...(settings ? {} : { "core.attributesFile": join(dir, "no-attributes") }),
  };
  const config = [
    ...(settings?.config ?? []).filter(({ key }) => !isLeftOut(key)),
    ...Object.entries(ours).map(([key, value]) => ({ key, value })),
  ];
  await Promise.all([
    writeFile(join(dir, "HEAD"), options.head ? `${options.head}\n` : "ref: refs/heads/none\n"),
    writeFile(join(dir, "config"), configText(config)),
    writeFile(join(dir, "info", "attributes"), settings?.attributes ?? ""),
    writeFile(join(dir, "info", "exclude"), settings?.exclude ?? ""),
    ...(options.onlyFiles
      ? [writeFile(join(dir, "info", "sparse-checkout"), `${options.onlyFiles}\n`)]
      : []),
  ]);
  return {
    dir,
    env: {
      GIT_DIR: dir,
      GIT_OBJECT_DIRECTORY: options.objects,
      // There is no such file, so the owner's account has no say either.
      GIT_CONFIG_GLOBAL: join(dir, "no-config"),
      GIT_CONFIG_NOSYSTEM: "1",
      ...(settings ? {} : { GIT_ATTR_NOSYSTEM: "1" }),
      ...(options.workTree ? { GIT_WORK_TREE: options.workTree } : {}),
      ...(options.index ? { GIT_INDEX_FILE: options.index } : {}),
    },
  };
}

/** Makes a folder for new objects that also has every object of `lender`. */
export async function makeObjectStore(store: string, lender: string): Promise<string> {
  await mkdir(join(store, "info"), { recursive: true });
  const line = process.platform === "win32" ? lender.replaceAll("\\", "/") : lender;
  await writeFile(join(store, "info", "alternates"), `${line}\n`);
  return store;
}

/** An index may keep most of its entries in a second file, which git looks for in its own folder. */
export async function lendSharedIndexes(gitDir: string, own: OwnRepository): Promise<void> {
  for (const name of await readdir(gitDir)) {
    if (/^sharedindex\.[0-9a-f]+$/.test(name))
      await copyFile(join(gitDir, name), join(own.dir, name));
  }
}

/** The name of a folder that holds what a look at a copy needs for a moment. */
export const VIEW_DIR_PREFIX = ".view-";

/** Runs `use` with a folder of its own on the copies' disk, removed again afterwards. */
export async function withViewDir<T>(
  worktreePath: string,
  use: (dir: string) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(dirname(worktreePath), VIEW_DIR_PREFIX));
  try {
    return await use(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
