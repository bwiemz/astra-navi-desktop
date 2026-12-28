import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { readSmallFile, type GitSetting } from "./gitRepoSafety.ts";
import type { CopyRecord, GitOutput, WorktreeGit } from "./worktreeGit.ts";
import { splitNul } from "./worktreeListing.ts";

/**
 * Which of a project's git settings are used on a worker's files: those from before the worker
 * started. A worker that nothing confines can change the project's own `.git/config` with a plain
 * `git config` in its copy. And where the programs run that those settings name.
 */

export interface StartSettings {
  /** What decides how git reads and writes the project's files. */
  readonly config: readonly GitSetting[];
  /** The settings that could start a program, as fingerprints. */
  readonly programs: readonly string[];
  /** The project's `.git/info/attributes` and `.git/info/exclude`. */
  readonly attributes: string;
  readonly exclude: string;
  /** What is in the attributes file of the owner's account. */
  readonly userAttributes: string;
}

/** A setting that names a program, as the owner is shown it. */
export interface ProgramSetting {
  readonly name: string;
  readonly value: string;
}

export interface LaterSettings {
  /** The settings that start a program, and were not there before. */
  readonly programs: readonly ProgramSetting[];
  /** The filters whose program is a new one, or another one than before. */
  readonly filters: ReadonlySet<string>;
  /** What else changed that decides what a file is turned into on its way to the disk. */
  readonly others: readonly string[];
}

/** Nothing on fetching or showing is here: neither is done with these settings. */
const FILE_SETTING =
  /^(?:core\.(?:autocrlf|eol|safecrlf|checkroundtripencoding|filemode|symlinks|ignorecase|precomposeunicode|protecthfs|protectntfs|trustctime|checkstat|longpaths|excludesfile|sharedrepository)|filter\..+|merge\..+|diff\.(?:renames|renamelimit|algorithm)|lfs\..+|commit\.gpgsign|user\.signingkey|gpg\..+|i18n\.commitencoding)$/;

const FILTER_PARTS: readonly string[] = ["clean", "smudge", "process"];

const PROGRAM_SETTING =
  /^(?:core\.(?:fsmonitor|hookspath|pager|editor|sshcommand|askpass|gitproxy|alternaterefscommand)|sequence\.editor|pager\..+|credential\.(?:.+\.)?helper|filter\..+\.(?:clean|smudge|process)|diff\.(?:external|.+\.(?:command|textconv))|merge\..+\.driver|(?:difftool|mergetool|guitool|browser|man|trailer)\..+\.(?:cmd|command|path)|gpg\.(?:.+\.)?(?:program|defaultkeycommand)|remote\..+\.(?:uploadpack|receivepack|vcs)|uploadpack\.packobjectshook|gc\.recentobjectshook|interactive\.difffilter|lfs\.(?:extension|customtransfer)\..+|hook\..+\.command|include(?:if\..+)?\.path)$/i;

export function startsProgram({ key, value }: GitSetting): boolean {
  if (!value || /^(?:true|false|\/dev\/null)$/i.test(value)) return false;
  if (/^(?:alias\..+|submodule\..+\.update)$/i.test(key)) return value.startsWith("!");
  return PROGRAM_SETTING.test(key);
}

export function fingerprint({ key, value }: GitSetting): string {
  return createHash("sha256").update(`${key}\0${value}`).digest("hex").slice(0, 32);
}

function lastValue(settings: readonly GitSetting[], key: string): string | null {
  return settings.findLast((setting) => setting.key === key)?.value ?? null;
}

/** The filter that a setting such as `filter.lfs.clean` belongs to. */
export function filterOf(key: string): string | null {
  return key.match(/^filter\.(.+)\.[^.]+$/s)?.[1] ?? null;
}

export interface ScopedSetting extends GitSetting {
  /** From the repository itself, or it may be. */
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
      local: !withScope || /^(?:local|worktree)$/.test(tokens[i] ?? ""),
    });
  }
  return out;
}

/** All that git goes by in a folder now, in its order: the last one of a name counts. */
export async function settingsNow(
  git: WorktreeGit,
  where: string | CopyRecord,
): Promise<ScopedSetting[]> {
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

const fileText = (file: string): Promise<string> =>
  readSmallFile(file).then(
    (bytes) => bytes.toString("utf8"),
    () => "",
  );

/** What a project has beside its settings that decides how git reads and writes its files. */
async function filesNow(
  git: WorktreeGit,
  repoRoot: string,
  commonDir: string,
): Promise<Pick<StartSettings, "attributes" | "exclude" | "userAttributes">> {
  const named = await git
    .inProject(repoRoot, ["config", "--type=path", "--get", "core.attributesFile"])
    .then(({ stdout }) => stdout.replace(/\r?\n$/, ""))
    .catch(() => null);
  const home = process.env["HOME"] || homedir();
  const usual = join(process.env["XDG_CONFIG_HOME"] || join(home, ".config"), "git", "attributes");
  const [attributes, exclude, userAttributes] = await Promise.all([
    fileText(join(commonDir, "info", "attributes")),
    fileText(join(commonDir, "info", "exclude")),
    named === "" ? "" : fileText(named === null ? usual : resolve(repoRoot, named)),
  ]);
  return { attributes, exclude, userAttributes };
}

/** Where Git LFS keeps its files. It takes a relative folder from the git folder it runs in. */
function lfsStorage(settings: readonly GitSetting[], commonDir: string): string {
  const storage = lastValue(settings, "lfs.storage") || "lfs";
  return isAbsolute(storage) || storage.startsWith("~") ? storage : join(commonDir, storage);
}

/** The settings of a project to be used on a worker's files. `known` are those not in doubt. */
export async function startSettings(
  git: WorktreeGit,
  repoRoot: string,
  commonDir: string,
  known: readonly GitSetting[],
): Promise<StartSettings> {
  return {
    config: [
      ...known
        .filter(({ key }) => FILE_SETTING.test(key))
        .map(({ key, value }) => ({ key, value })),
      { key: "lfs.storage", value: lfsStorage(known, commonDir) },
    ],
    programs: known.filter(startsProgram).map(fingerprint),
    ...(await filesNow(git, repoRoot, commonDir)),
  };
}

/** Checks settings read back from the app's notes, which another version may have written. */
export function asSettings(value: unknown): StartSettings | null {
  if (typeof value !== "object" || value === null) return null;
  const { config, programs, attributes, exclude, userAttributes } = value as Record<
    string,
    unknown
  >;
  const isSetting = (one: unknown): one is GitSetting => {
    const { key, value: text } = (one ?? {}) as Record<string, unknown>;
    return (
      typeof key === "string" &&
      FILE_SETTING.test(key) &&
      (text === null || typeof text === "string")
    );
  };
  const isText = (one: unknown): one is string => typeof one === "string";
  if (!Array.isArray(config) || !config.every(isSetting)) return null;
  if (!Array.isArray(programs) || !programs.every(isText)) return null;
  if (!isText(attributes) || !isText(exclude) || !isText(userAttributes)) return null;
  return { config, programs, attributes, exclude, userAttributes };
}

/**
 * The project's settings as they are now, for a look at the owner's own folder: his git goes by
 * these. Only the programs that `start` does not know are left out, and with them their filters,
 * and Git LFS keeps nothing in a place that somebody named since.
 */
export async function presentSettings(
  git: WorktreeGit,
  repoRoot: string,
  commonDir: string,
  start: StartSettings,
): Promise<{ settings: StartSettings; withoutFilters: ReadonlySet<string> }> {
  const now = await settingsNow(git, repoRoot);
  const later = programsNotIn(now, start);
  const withoutFilters = filtersOf(later);
  const known: GitSetting[] = now.filter(
    ({ key, value }) =>
      key !== "lfs.storage" &&
      !withoutFilters.has(filterOf(key) ?? "") &&
      !later.some((one) => one.name === key && one.value === value),
  );
  known.push(...start.config.filter(({ key }) => key === "lfs.storage"));
  return { settings: await startSettings(git, repoRoot, commonDir, known), withoutFilters };
}

/** What the project's settings say now that they did not at `start`. */
export async function laterSettings(
  git: WorktreeGit,
  repoRoot: string,
  commonDir: string,
  start: StartSettings,
): Promise<LaterSettings> {
  const [now, files] = await Promise.all([
    settingsNow(git, repoRoot),
    filesNow(git, repoRoot, commonDir),
  ]);
  const programs = programsNotIn(now, start);
  return {
    programs,
    filters: filtersOf(programs),
    others: [
      files.attributes === start.attributes ? "" : ".git/info/attributes",
      files.userAttributes === start.userAttributes ? "" : "the attributes file of your account",
      lfsStorage(now, commonDir) === lastValue(start.config, "lfs.storage") ? "" : "lfs.storage",
    ].filter(Boolean),
  };
}

/**
 * The programs that `now` names and `start` did not, and those that a filter starts now in place
 * of others, even if they were known then: his account may name one, and the project another.
 */
export function programsNotIn(now: readonly GitSetting[], start: StartSettings): ProgramSetting[] {
  const known = new Set(start.programs);
  const isAnother = ({ key, value }: GitSetting): boolean =>
    filterOf(key) !== null &&
    value === lastValue(now, key) &&
    value !== lastValue(start.config, key);
  const others = now.filter(
    (one) => startsProgram(one) && (!known.has(fingerprint(one)) || isAnother(one)),
  );
  const named = new Map(others.map((one) => [fingerprint(one), one]));
  return [...named.values()]
    .map(({ key, value }) => ({ name: key, value: value ?? "" }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function filtersOf(programs: readonly ProgramSetting[]): Set<string> {
  return new Set(programs.map(({ name }) => filterOf(name)).filter((name) => name !== null));
}

/** `start`, and with it those of the project's programs that the owner has said are his. */
export function withAccepted(
  start: StartSettings,
  now: readonly GitSetting[],
  accepted: ReadonlySet<string>,
): StartSettings {
  const added = now.filter((one) => startsProgram(one) && accepted.has(fingerprint(one)));
  if (added.length === 0) return start;
  // What else a filter's settings say, such as that git can't do without it, goes with it.
  const filters = filtersOf(added.map(({ key }) => ({ name: key, value: "" })));
  const config = now
    .filter((one) => added.includes(one) || filters.has(filterOf(one.key) ?? ""))
    .filter((one) => FILE_SETTING.test(one.key) && (!startsProgram(one) || added.includes(one)))
    .map(({ key, value }) => ({ key, value }));
  return {
    ...start,
    config: [...start.config.filter(({ key }) => !filters.has(filterOf(key) ?? "")), ...config],
    programs: [...new Set([...start.programs, ...added.map(fingerprint)])],
  };
}

/**
 * The settings without those that call a filter required which has no program among them: git
 * fails on each file of such a one, in every command. Its files are named to the owner instead.
 */
export function withoutVainFilters(config: readonly GitSetting[]): GitSetting[] {
  return config.filter(({ key }) => {
    const filter = key.match(/^filter\.(.+)\.required$/s)?.[1];
    return (
      filter === undefined ||
      startsFilter(config, filter)
    );
  });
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
 * Each hook that settings name, switched off by its own name. Every call has the switch for all
 * hooks of an event as well (`runGit`), but git before 2.56 doesn't know that one, and no version
 * goes by it once a hook is named like the event.
 */
function noHooks(now: readonly GitSetting[]): Array<[string, string]> {
  const names = now.map(({ key }) => key.match(/^hook\.(.+)\.(?:command|event)$/s)?.[1]);
  return [...new Set(names)].flatMap((name): Array<[string, string]> => {
    if (name === undefined) return [];
    // Git compares names byte for byte, and those of this one are lost: it would not be switched off.
    if (name.includes("\ufffd"))
      throw new Error(
        `The git settings of this project have a hook whose name is not readable text (hook "${name}"), so it can't be switched off here. If you did not set it, a worker may have. Take its lines out of the file ".git/config" of the project, then try again.`,
      );
    return [[`hook.${name}.enabled`, "false"]];
  });
}

/** For a call that moves or deletes a branch, and does nothing else that starts a program. */
export async function hooksOff(
  git: WorktreeGit,
  where: string | CopyRecord,
): Promise<Record<string, string>> {
  return asEnvironment(noHooks(await settingsNow(git, where)));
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

/** Text for a shell. Git puts something in place of a percent sign in `filled` commands. */
function quoted(text: string, filled: boolean): string {
  const whole = `'${text.replaceAll("'", "'\\''")}'`;
  return filled ? whole.replaceAll("%", "%%") : whole;
}

/**
 * The start of a command line of git's settings, for a program that may start git itself. It
 * finds the owner's repository, as it would without us, but none of the programs in `later`.
 */
function inOwnersRepository(later: readonly ProgramSetting[], filled = true): string {
  // Git has read included files by now, and takes no empty name of one.
  const off = later.filter(({ name }) => !/^include(?:if\..+)?\.path$/is.test(name));
  if (off.length === 0) return `unset ${LEADS_TO_COPY};`;
  const set = Object.entries(
    asEnvironment([
      ...off.map(({ name }) => [name, ""] as const),
      // Or git fails on each file of theirs.
      ...[...filtersOf(off)].map((filter) => [`filter.${filter}.required`, "false"] as const),
    ]),
  );
  const values = set.map(([name, value]) => `${name}=${quoted(value, filled)}`).join(" ");
  return `unset ${LEADS_TO_COPY}; ${values}; export ${set.map(([name]) => name).join(" ")};`;
}

/** As that, for one that is not started in the owner's folder. */
function inOwnersFolder(repoRoot: string, later: readonly ProgramSetting[]): string {
  const path = process.platform === "win32" ? repoRoot.replaceAll("\\", "/") : repoRoot;
  return `cd ${quoted(path, true)} || exit 1; ${inOwnersRepository(later)}`;
}

/**
 * Git LFS itself. It takes no program from the folder it runs in, but needs the file there. It
 * takes others from git's settings, so it must get to see ours and not the repository's.
 */
const GIT_LFS =
  /^(?:git-lfs(?:\.exe)?|git lfs|(?:[a-z]:)?\/[\w./+-]+\/git-lfs(?:\.exe)?|"(?:[a-z]:)?\/[^"$`\\]+\/git-lfs(?:\.exe)?") (?:clean|smudge|filter-process)(?: --skip)?(?: (?:-- )?%f)?$/i;

/** The programs of a filter that do something. */
function programsOf(config: readonly GitSetting[], filter: string, parts = FILTER_PARTS): string[] {
  return parts
    .map((part) => lastValue(config, `filter.${filter}.${part}`)?.trim() ?? "")
    .filter(Boolean);
}

export function startsFilter(config: readonly GitSetting[], filter: string): boolean {
  return programsOf(config, filter).length > 0;
}

/** Whether a filter makes something else of what git keeps, on its way to the disk. */
export function fillsFilesIn(config: readonly GitSetting[], filter: string): boolean {
  return programsOf(config, filter, ["smudge", "process"]).some((program) => program !== "cat");
}

/** Whether a filter is Git LFS itself, which makes the same file again of what it made of one. */
export function isGitLfs(config: readonly GitSetting[], filter: string): boolean {
  const programs = programsOf(config, filter);
  return programs.length > 0 && programs.every((program) => GIT_LFS.test(program));
}

/** The programs that those of `start` must not have git start: see `inOwnersRepository`. */
export async function laterPrograms(
  git: WorktreeGit,
  repoRoot: string,
  start: StartSettings,
): Promise<ProgramSetting[]> {
  const mayStartGit = start.config.some(
    ({ key, value }) =>
      /^(?:filter\..+\.(?:clean|smudge|process)|merge\..+\.driver)$/s.test(key) &&
      value &&
      !GIT_LFS.test(value.trim()),
  );
  if (!mayStartGit) return [];
  return programsNotIn(await settingsNow(git, repoRoot), start);
}

/** The project's filters for its own files, for a git folder of ours. */
export function filtersInPlace(
  config: readonly GitSetting[],
  later: readonly ProgramSetting[],
): GitSetting[] {
  return config.map(({ key, value }) => {
    const [, part] = key.match(/^filter\..+\.(clean|smudge|process)$/s) ?? [];
    if (part === undefined || !value || GIT_LFS.test(value.trim())) return { key, value };
    return { key, value: `${inOwnersRepository(later, part !== "process")} ${value}` };
  });
}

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
  later: readonly ProgramSetting[] = [],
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
    return { key, value: `${inOwnersFolder(repoRoot, later)} ${command}` };
  });
  return { config: ours, unusable };
}

/**
 * Filters that make of what git keeps of a worker's file what will be on the owner's disk, for
 * him to be shown that. They run in his folder too. Not one that is told the file's name, nor Git
 * LFS, which makes the file again that it made its stand-in of.
 */
export function filtersForLanding(
  config: readonly GitSetting[],
  repoRoot: string,
  later: readonly ProgramSetting[],
): CopyFilters {
  const unusable = new Set<string>();
  const ours = config.map((setting): GitSetting => {
    const { key, value } = setting;
    const [, filter, part] = key.match(/^filter\.(.+)\.(smudge|process)$/s) ?? [];
    if (filter === undefined || !value || lastValue(config, key) !== value) return setting;
    if (part === "process" || value.includes("%f") || GIT_LFS.test(value.trim())) {
      unusable.add(filter);
      return setting;
    }
    return { key, value: `${inOwnersFolder(repoRoot, later)} ${value.trim()}` };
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
export function mergeDriversFor(
  config: readonly GitSetting[],
  repoRoot: string,
  later: readonly ProgramSetting[],
): GitSetting[] {
  return config.map((setting) => {
    const { key, value } = setting;
    if (!/^merge\..+\.driver$/s.test(key) || !value) return setting;
    const command = [
      `astra_from=$PWD; ${inOwnersFolder(repoRoot, later)}`,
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
