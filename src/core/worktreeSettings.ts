import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { readSmallFile, type GitSetting } from "./gitRepoSafety.ts";
import type { CopyRecord, GitOutput, OwnRepository, WorktreeGit } from "./worktreeGit.ts";
import { splitNul } from "./worktreeListing.ts";

/**
 * Which of a project's git settings are used on a worker's files: those from before the worker
 * started. A worker that nothing confines can change the project's own `.git/config` with a plain
 * `git config` in its copy. And where the programs run that those settings name.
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

/** All that git goes by in a folder now, in its order: the last one of a name counts. */
async function settingsNow(git: WorktreeGit, where: string | CopyRecord): Promise<ScopedSetting[]> {
  const list = (...more: string[]): Promise<GitOutput> => {
    const args = ["config", "--list", "-z", ...more];
    return typeof where === "string" ? git.inProject(where, args) : git.onRecord(where, args);
  };
  return list("--show-scope").then(
    ({ stdout }) => parseSettings(stdout, true),
    // Git before 2.26 doesn't say where a setting is from.
    async () => parseSettings((await list()).stdout, false),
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
  const now = await settingsNow(git, repoRoot);
  const later = now
    .filter(startsProgram)
    .filter((one) => start.programs?.includes(fingerprint(one)) === false);
  return {
    keys: [...new Set(later.map(({ key }) => key))].sort(),
    filters: changedFilters(now, start),
  };
}

/** The filters that start another program now than they did at `start`. */
function changedFilters(now: readonly ScopedSetting[], start: StartSettings): Set<string> {
  const names = now
    .filter(startsProgram)
    .filter(({ key, value }) => lastValue(start.config, key) !== value)
    .map(({ key }) => filterOf(key));
  return new Set(names.filter((name) => name !== null));
}

/** Settings for one call, over all that any file says. */
export function asEnvironment(
  settings: ReadonlyArray<readonly [string, string]>,
): Record<string, string> {
  if (settings.length === 0) return {};
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(settings.length) };
  for (const [i, [key, value]] of settings.entries()) {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  }
  return env;
}

/**
 * Each hook that settings name, switched off by its own name: some versions of git take hooks from
 * there, but don't know the switch for all hooks of an event that every call has (`runGit`).
 */
function noHooks(now: readonly GitSetting[]): Array<[string, string]> {
  const names = now.map(({ key }) => key.match(/^hook\.(.+)\.(?:command|event)$/s)?.[1]);
  return [...new Set(names)].flatMap((name): Array<[string, string]> =>
    name === undefined ? [] : [[`hook.${name}.enabled`, "false"]],
  );
}

/** For a call that moves or deletes a branch, and does nothing else that starts a program. */
export async function hooksOff(
  git: WorktreeGit,
  where: string | CopyRecord,
): Promise<Record<string, string>> {
  return asEnvironment(noHooks(await settingsNow(git, where)));
}

/**
 * For a call that writes or compares the owner's files: each filter as it was at `start`, and no
 * hooks.
 */
export async function laterProgramsOff(
  git: WorktreeGit,
  repoRoot: string,
  start: StartSettings,
): Promise<Record<string, string>> {
  const now = await settingsNow(git, repoRoot);
  const settings = [...changedFilters(now, start)].flatMap((filter) =>
    ["clean", "smudge", "process", "required"]
      .map((part) => `filter.${filter}.${part}`)
      // Only what is different: git runs none of the others once there is a `process`, even an
      // empty one.
      .filter((key) => lastValue(now, key) !== lastValue(start.config, key))
      .map((key): [string, string] => [
        key,
        lastValue(start.config, key) ?? (key.endsWith(".required") ? "false" : ""),
      ]),
  );
  return asEnvironment([...settings, ...noHooks(now)]);
}

/** What our own git calls set, which would lead a program of the owner's to the copy. */
const LEADS_TO_COPY = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_ATTR_NOSYSTEM",
  "GIT_PREFIX",
  "OLDPWD",
].join(" ");

/** The start of a command line of git's settings that has the rest run in the owner's folder. */
function inOwnersFolder(repoRoot: string): string {
  const path = process.platform === "win32" ? repoRoot.replaceAll("\\", "/") : repoRoot;
  // Git puts something in place of a single percent sign.
  const quoted = `'${path.replaceAll("'", "'\\''").replaceAll("%", "%%")}'`;
  return `cd ${quoted} || exit 1; unset ${LEADS_TO_COPY};`;
}

/** Git LFS itself. It takes no program from the folder it runs in, but needs the file there. */
const GIT_LFS =
  /^(?:git-lfs(?:\.exe)?|git lfs|(?:[a-z]:)?\/[\w./+-]+\/git-lfs(?:\.exe)?|"(?:[a-z]:)?\/[^"$`\\]+\/git-lfs(?:\.exe)?") (?:clean|filter-process)(?: --skip)?(?: (?:-- )?%f)?$/i;

/** Filters to run on a worker's files, and those that can't be. */
export interface CopyFilters {
  config: GitSetting[];
  unusable: Set<string>;
}

/**
 * Git runs a filter among the files it reads. In a copy those are the worker's, and many a
 * program takes code or settings from the folder it is started in: a Python module, `npx`,
 * `make`, a script of the project. So the project's filters run in the owner's folder, where
 * they find what they would find there anyway. The file itself they get as input.
 *
 * One that is also told the file's name (by `%f`, or as a `process` for many files) may open it,
 * or look beside it for settings, and would then either take the owner's file for the worker's
 * or run what the worker wrote. That one can't be used, nor can Git LFS when it has programs of
 * its own to start.
 */
export function filtersForCopy(
  config: readonly GitSetting[],
  repoRoot: string,
  copies: string,
): CopyFilters {
  const hasExtension = config.some(({ key, value }) => /^lfs\.extension\./.test(key) && value);
  // As a setting on Windows may have it, too.
  const asWritten = (text: string): string => text.replaceAll("\\", "/").toLowerCase();
  const unusable = new Set<string>();
  const ours = config.map((setting): GitSetting => {
    const { key, value } = setting;
    const [, filter, part] = key.match(/^filter\.(.+)\.(clean|process)$/s) ?? [];
    if (filter === undefined || !value || lastValue(config, key) !== value) return setting;
    const command = value.trim();
    const isLfs = GIT_LFS.test(command);
    if (isLfs ? hasExtension : part === "process" || command.includes("%f")) unusable.add(filter);
    if (asWritten(command).includes(asWritten(copies))) unusable.add(filter);
    if (isLfs) return setting;
    return { key, value: `${inOwnersFolder(repoRoot)} ${command}` };
  });
  return { config: ours, unusable };
}

/** As `filtersForCopy`, for calls in a copy that go by the project's settings as they are now. */
export async function filtersInCopy(
  git: WorktreeGit,
  copy: string,
  repoRoot: string,
): Promise<{ env: Record<string, string>; unusable: ReadonlySet<string> }> {
  const now = await settingsNow(git, copy);
  const { config, unusable } = filtersForCopy(now, repoRoot, dirname(copy));
  const changed = config.filter((setting, i) => setting !== now[i]);
  const env = asEnvironment([
    ...changed.map(({ key, value }): [string, string] => [key, value ?? ""]),
    ...[...unusable].flatMap((filter): Array<[string, string]> => [
      [`filter.${filter}.clean`, ""],
      [`filter.${filter}.process`, ""],
      [`filter.${filter}.required`, "false"],
    ]),
  ]);
  return { env, unusable };
}

/**
 * The project's own programs for merging a kind of file, to run in the owner's folder as they do
 * when he merges there himself. A program that is part of the project is found there, and not
 * where the merge is made. Git hands it three files by name; they go along, and the result back.
 *
 * Some also write the result to the file itself (`%P`), as npm-merge-driver does, since git is
 * about to do that anyway. Here it is not yet: the file is then put back as it was, and taken
 * away again where there was none.
 */
export function mergeDriversFor(config: readonly GitSetting[], repoRoot: string): GitSetting[] {
  return config.map((setting) => {
    const { key, value } = setting;
    if (!/^merge\..+\.driver$/s.test(key) || !value) return setting;
    const command = [
      `astra_from=$PWD; ${inOwnersFolder(repoRoot)}`,
      `astra_own=$astra_from/.astra-own; astra_was=1`,
      `if [ -f ./%P ]; then cp -p ./%P "$astra_own" || exit 1; fi`,
      `[ -e ./%P ] || [ -L ./%P ] || astra_was=`,
      `cp "$astra_from"/%O "$astra_from"/%A "$astra_from"/%B . || exit 1`,
      "(",
      value,
      ")",
      'astra_result=$?; cp %A "$astra_from"/%A; rm -f %O %A %B',
      `if [ -f "$astra_own" ]; then cmp -s "$astra_own" ./%P || cp -p "$astra_own" ./%P; fi`,
      `[ -n "$astra_was" ] || rm -f ./%P`,
      'rm -f "$astra_own"; exit $astra_result',
    ];
    return { key, value: command.join("\n") };
  });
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
  /** The repository whose history is walked: where it ends in a shallow clone is noted there. */
  shallowAs?: string;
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
  const shallow = options.shallowAs
    ? await readSmallFile(join(options.shallowAs, "shallow"), 1 << 24).catch(() => null)
    : null;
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
    ...(shallow ? [writeFile(join(dir, "shallow"), shallow)] : []),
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
