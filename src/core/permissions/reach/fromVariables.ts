import type { ShellState } from "./shellState.ts";

/**
 * Variables by which a program is told more than its line says: flags of their own, a file with
 * such flags, or how flags are told from names. What a line leaves out by its name is then not
 * known to be left out. They count whether the line sets them or they were set before (`own`), and
 * so do those that begin like the program's own and are not known here.
 */

/** With one of these set, the first word that is no flag ends the flags of most programs. */
const FOR_ALL = /^(?:POSIXLY_CORRECT|POSIX_ME_HARDER)$/;

/** How the variables of a program begin, and those of them that change only how things look. */
const OF_PROGRAMS: ReadonlyMap<string, RegExp> = new Map([
  ["grep", /^U?GREP_(?!COLORS?$)/],
  ["rg", /^(?:RIPGREP|RG)_/],
  ["ag", /^AG_/],
  ["ack", /^ACK(?:RC$|_(?!COLOR|PAGER))/],
  ["fd", /^FD_/],
  ["tar", /^TAR_/],
  ["du", /^DU_(?!BLOCK_SIZE$)/],
  ["ls", /^LS_(?!COLORS$|BLOCK_SIZE$)/],
  ["tree", /^TREE_(?!COLORS$|CHARSET$)/],
  ["rsync", /^RSYNC_(?!RSH$|PASSWORD$|PROXY$|CONNECT_PROG$)/],
]);

/** Where git keeps what it knows, how it is set up, and what that says of its files. */
const GIT_KEEPS =
  /^GIT_(?:INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|SHALLOW_FILE|GRAFT_FILE|REPLACE_REF_BASE|NO_REPLACE_OBJECTS|REFERENCE_BACKEND|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM|DIFF_OPTS|CONFIG|CONFIG_(?!NOSYSTEM$)\w+)$/;
/** Those that are read here, and that have no say in which files git shows. */
const GIT_KNOWN =
  /^GIT_(?:DIR|WORK_TREE|(?:LITERAL|GLOB|NOGLOB|ICASE)_PATHSPECS|CONFIG_NOSYSTEM|(?:AUTHOR|COMMITTER|TRACE2?|SSH|HTTP|CURL|SSL|PROXY|LFS|PS1|NOTES|PUSH|MERGE|DIFFTOOL|ATTR|DEFAULT)(?:_\w+)?|EXTERNAL_DIFF\w*|DIFF_(?:TOOL|PATH_\w+)|PAGER\w*|EDITOR|SEQUENCE_EDITOR|ASKPASS|TERMINAL_PROMPT|OPTIONAL_LOCKS|PROTOCOL\w*|ALLOW_PROTOCOL|NO_LAZY_FETCH|PROGRESS_DELAY|REFLOG_ACTION|USER_AGENT|ADVICE|FLUSH|EXEC_PATH|PREFIX|TEMPLATE_DIR|MAN_VIEWER)$/;
/** What a line may well call something of its own. */
const LIKE_GIT =
  /^GIT_(?:\w+_)?(?:SHA1?|COMMIT|BRANCH|TAG|REF|HASH|REV|REVISION|VERSION|URL|REPO|ROOT|REMOTE|NAME|EMAIL|USER|TOKEN|MESSAGE|MSG|STATUS|LOG|DIFF)$/;

/** Whether the line gives a variable something to say. */
function isSaid(name: string, values: readonly string[]): boolean {
  return FOR_ALL.test(name) || values.some((value) => value !== "");
}

/** The program by the name its variables go by. */
function familyOf(verb: string): string {
  if (/^(?:[efr]|u)?grep$/.test(verb)) return "grep";
  if (/^(?:g|bsd)?tar$/.test(verb)) return "tar";
  return verb === "fdfind" ? "fd" : verb;
}

/** Whether more is said to a program than its line says of what it is to leave out. */
export function isToldMore(
  verb: string,
  variables: ShellState["variables"],
  own: NodeJS.ProcessEnv,
): boolean {
  const ofProgram = OF_PROGRAMS.get(familyOf(verb));
  const counts = (name: string): boolean => FOR_ALL.test(name) || ofProgram?.test(name) === true;
  for (const [name, values] of variables) if (counts(name) && isSaid(name, values)) return true;
  return Object.keys(own).some((name) => counts(name) && !variables.has(name) && own[name] !== "");
}

/**
 * What variables say to git: `elsewhere` when the line has it look at other files or settings
 * than it does by itself, `unknown` when one of them is not known here.
 */
export function toldToGit(
  variables: ShellState["variables"],
  own: NodeJS.ProcessEnv,
): { elsewhere: boolean; unknown: boolean } {
  const names = [...variables.keys()].filter((name) => name.startsWith("GIT_"));
  const isUnknown = (name: string): boolean =>
    name.startsWith("GIT_") &&
    !GIT_KEEPS.test(name) &&
    !GIT_KNOWN.test(name) &&
    !LIKE_GIT.test(name);
  return {
    elsewhere: names.some((name) => GIT_KEEPS.test(name)),
    // Of her own it is asked with the same ones.
    unknown: names.some(isUnknown) || Object.keys(own).some(isUnknown),
  };
}
