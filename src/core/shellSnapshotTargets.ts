import { isAbsolute } from "node:path";
import { isNetworkPath } from "./pathIdentity.ts";
import {
  CMD_OWN_CHANGING_NO_FILE,
  CMD_OWN_COMMAND,
  CMD_OWN_FOLDER_COMMANDS,
  WINDOWS_DEVICE_NAME,
  cmdOwnFolderTargets,
  cmdSegmentsImpl,
  msysArgv,
} from "./shellSnapshotTargets/cmdParsing.ts";
import {
  DD_OPERAND_PREFIXES,
  FILE_MUTATING_SNAPSHOT_BINS,
  extractFileMutatingTargets,
} from "./shellSnapshotTargets/fileMutatingTargets.ts";
import {
  CONTROL_CHAR,
  HARMLESS_REDIRECT_DEVICES,
  SnapshotTargets,
  extractShellCommandCandidatesImpl,
  hasShellExpansionImpl,
} from "./shellSnapshotTargets/posixTokenizer.ts";
import { extractSedInPlaceTargets } from "./shellSnapshotTargets/sedTargets.ts";
import type {
  CmdSegment,
  CommandSnapshotTargetPlan,
  NotDetermined,
  ParsedShellCandidates,
  SnapshotTarget,
  TargetsOrReason,
} from "./shellSnapshotTargets/types.ts";
import {
  READONLY_SNAPSHOT_SAFE_BINS,
  isSafeGitReadOnlyArgs,
  unwrapSegmentForSnapshot,
  validateReadOnlyBinArgs,
} from "./shellSnapshotTargets/wrapperAndReadOnly.ts";

export type {
  CmdSegment,
  CommandSnapshotTargetPlan,
  ParsedShellCandidates,
  ParsedShellSegment,
  SnapshotTarget,
} from "./shellSnapshotTargets/types.ts";

/**
 * True when the shell would build file names or commands at run time: wildcards,
 * variables, command substitution. Quoting is honoured the way the shell honours it,
 * so `find . -name "*.mp4"` (the pattern goes to `find` untouched) is not expansion.
 */
export function hasShellExpansion(
  command: string,
  windows: boolean = process.platform === "win32",
): boolean {
  return hasShellExpansionImpl(command, windows);
}

/**
 * A line's commands as cmd.exe reads it: words split at spaces and tabs, double quotes grouping
 * (and taken off, as the program takes them off), `&`, `&&`, `|` and `||` between commands, and
 * `>`, `>>`, `<` (with a handle number in front) taking the next word as a file; `2>&1` and the
 * like name none. A backslash is kept as written and `'` is an ordinary character, as they are
 * to cmd.exe. Null for what is not followed here: `^`, `%`, `!`, parentheses, a line break,
 * a quote left open, a backslash before a quote or `""` (which the started program reads by its
 * own rules), a handle number run into a word (`a2>b`), and a command or a redirection with
 * nothing after it.
 */
export function cmdSegments(command: string): CmdSegment[] | null {
  return cmdSegmentsImpl(command);
}

/**
 * Quote- and redirection-aware shell command tokenizer used by both dry-run safety
 * analysis and `run_command` pre-mutation snapshot path discovery.
 */
export function extractShellCommandCandidates(command: string): ParsedShellCandidates {
  return extractShellCommandCandidatesImpl(command);
}

/**
 * Analyzes a shell command to determine whether its mutated filesystem targets can
 * be reliably enumerated ahead of time for pre-change snapshotting (F02).
 *
 * Uses a strict explicit allowlist: any segment not recognized as a safe read-only
 * command or an enumerable file-mutating command fails closed (`determinable: false`).
 */
export function analyzeCommandSnapshotTargets(
  command: string,
  windows: boolean = process.platform === "win32",
): CommandSnapshotTargetPlan {
  const trimmed = command.trim();
  if (!trimmed || trimmed.includes("\0")) {
    return { determinable: false, candidates: [], reason: "empty or invalid shell command" };
  }
  if (hasShellExpansion(command, windows)) {
    return {
      determinable: false,
      candidates: [],
      reason: "shell expansion, variables, or globs prevent determining target paths ahead of time",
    };
  }
  // Quoted, it is a folder of that name; the words read below no longer show which it was.
  if (!windows && /["'\\]~/.test(command)) {
    return { determinable: false, candidates: [], reason: "a quoted ~ is not the home folder" };
  }
  const found = new SnapshotTargets();
  const reads: string[] = [];
  const posixUnknown = addPosixReadingTargets(command, found, reads, windows);
  if (posixUnknown !== null) {
    return { determinable: false, candidates: [], reason: posixUnknown.reason };
  }
  if (windows) {
    // cmd.exe runs the line on Windows. The POSIX reading's files are kept as well: a copy of a
    // file the line does not change costs only the copy, and so whichever reading a program
    // follows, every file it changes has one.
    const cmdUnknown = addCmdReadingTargets(command, found);
    if (cmdUnknown !== null) {
      return {
        determinable: false,
        candidates: [],
        reason: `cmd.exe, which runs commands on Windows, reads this line in a way not followed here (${cmdUnknown.reason ?? "unknown"}), so its target paths cannot be determined ahead of time`,
      };
    }
    for (const { path } of found.candidates) {
      // Looking one up reaches out to that machine (see `isNetworkPath`).
      if (isNetworkPath(path, "win32")) {
        return {
          determinable: false,
          candidates: [],
          reason: "a target is on another machine, and is not copied for undo",
        };
      }
      // Git's own programs read a path from / through a mount table of their own (/c/ is C:\,
      // /tmp a folder of theirs), not as the folder at the top of this drive it names here.
      if (path.startsWith("/")) {
        return {
          determinable: false,
          candidates: [],
          reason: "a target is a path from /, which Git's own programs read by their own mounts",
        };
      }
      if (WINDOWS_DEVICE_NAME.test(path)) {
        return {
          determinable: false,
          candidates: [],
          reason: "a target is a Windows device name (CON, NUL, COM1 and the like), not a file",
        };
      }
    }
  }
  if (found.candidates.length === 0) {
    return {
      determinable: false,
      candidates: [],
      reason: "no target paths could be determined ahead of time",
    };
  }
  return {
    determinable: true,
    candidates: found.candidates,
    reads,
    // A `|` inside quotes counts too: then the order is only taken as less certain than it is.
    ...(/(?<!\|)\|(?!\|)/.test(command) ? { atOnce: true } : {}),
  };
}

/**
 * Adds to `found` the files a line changes as a POSIX shell reads it (where her commands run,
 * except on Windows), and to `reads` its words that may name one it reads. On Windows
 * (`windows`) `NUL` is the device that swallows output, never a file a redirection makes.
 */
function addPosixReadingTargets(
  command: string,
  found: SnapshotTargets,
  reads: string[],
  windows: boolean,
): NotDetermined {
  const parsed = extractShellCommandCandidates(command);
  if (!parsed.ok || parsed.hasBackgroundAmp || parsed.hasComment || parsed.hasEmptyChain) {
    return {
      reason: "complex or unparseable shell syntax prevents determining target paths ahead of time",
    };
  }
  const replaced = replacedProgram(parsed.segments);
  if (replaced !== null) return replaced;
  for (const seg of parsed.segments) {
    // Its redirections are opened before it runs.
    for (const { op, target } of seg.redirects) {
      if (HARMLESS_REDIRECT_DEVICES.has(target)) continue;
      if (/^~[^/\\]/.test(target)) {
        return { reason: "other-user home redirection cannot be deterministically snapshotted" };
      }
      if (windows && /^nul$/i.test(target)) continue;
      const file = redirected(op, target);
      if (file.reads) reads.push(target);
      if (!found.add(file)) return CONTROL_CHAR;
    }
    if (seg.args.some((a) => /^~[^/\\]/.test(a))) {
      return { reason: "other-user home argument cannot be deterministically snapshotted" };
    }
    if (!seg.bin) {
      if (seg.redirects.length === 0) return { reason: "no target command or redirection" };
      if (seg.envAssignments.length > 0) {
        return { reason: "a variable set on its own (HOME, PATH) changes how the rest is read" };
      }
      continue;
    }
    const plan = commandTargets(seg.bin, seg.args, windows, false);
    if (!("targets" in plan)) return plan;
    if (!FILE_MUTATING_SNAPSHOT_BINS.has(programName(seg.bin))) {
      reads.push(...seg.args.flatMap(namedBy));
    }
    for (const target of plan.targets) {
      reads.push(...(target.from ?? []));
      if (!found.add(target)) return CONTROL_CHAR;
    }
  }
  return null;
}

/**
 * Adds to `found` the files a line changes as cmd.exe reads it, which runs her commands on
 * Windows (`cmdSegments`): the files it redirects to, what its own commands change, and what
 * each program it starts changes by the words it splits its text into. That split is the
 * Windows one (CommandLineToArgvW, as `cmdSegments` gives the words) or, for Git's own tools,
 * `msysArgv`'s, and a program may be either, so the files of both are added.
 */
function addCmdReadingTargets(command: string, found: SnapshotTargets): NotDetermined {
  const segments = cmdSegments(command);
  if (segments === null) {
    return { reason: "^ % ! ( ), a line break, a quote left open or a backslash before a quote" };
  }
  const replaced = replacedProgram(
    segments.map(({ words: [bin = "", ...args], redirects }) => ({
      bin,
      args,
      redirectTargets: redirects.map(({ target }) => target),
    })),
  );
  if (replaced !== null) return replaced;
  for (const { words, redirects, text } of segments) {
    // Every file it names, a file read with `<` among them: copying one changes nothing.
    for (const { op, target } of redirects) {
      if (/^nul$/i.test(target)) continue;
      if (HARMLESS_REDIRECT_DEVICES.has(target)) {
        return { reason: `${target} is a file at the top of the drive there` };
      }
      if (target.startsWith("~")) return { reason: "it expands no ~" };
      if (!found.add(redirected(op, target))) return CONTROL_CHAR;
    }
    const [bin = "", ...args] = words;
    // A path, or a name with signs cmd.exe reads by rules of its own (`@rm`, `;copy\..\rm`).
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/.test(bin)) {
      return { reason: `the program "${bin}" is looked up by rules not followed here` };
    }
    const own = bin.toLowerCase();
    if (CMD_OWN_CHANGING_NO_FILE.has(own)) continue;
    // Nothing expands `~` in cmd.exe; Git's programs expand it themselves.
    if (args.some((arg) => arg.startsWith("~"))) return { reason: "it expands no ~" };
    if (CMD_OWN_FOLDER_COMMANDS.has(own)) {
      const plan = cmdOwnFolderTargets(own, args);
      if (!("targets" in plan)) return plan;
      for (const target of plan.targets) {
        if (!found.add(target)) return CONTROL_CHAR;
      }
      continue;
    }
    if (CMD_OWN_COMMAND.test(bin)) return { reason: `it runs its own command for "${bin}"` };
    const msys = msysArgv(text);
    if (msys === null) {
      return {
        reason: "Git's own programs read a quote left open, a glob, ~ or @file in their words",
      };
    }
    for (const variant of [args, msys.slice(1)]) {
      const plan = commandTargets(bin, variant, true, true);
      if (!("targets" in plan)) return plan;
      for (const target of plan.targets) {
        if (!found.add(target)) return CONTROL_CHAR;
      }
    }
  }
  return null;
}

/** What a word names, if it is a file: an option has it after its `=`, as `if=` has. */
function namedBy(word: string): string[] {
  return /^(?:-|if=)/.test(word) ? (/=(.+)$/.exec(word)?.slice(1) ?? []) : [word];
}

const redirected = (op: string, path: string): SnapshotTarget => ({
  path,
  includeIfMissing: true,
  ...(/^\d?<$/.test(op) ? { reads: true } : {}),
});

/** The name a program is found by, of a word that may be its file. */
const programName = (word: string): string =>
  word
    .replace(/^of=/, "")
    .replace(/^.*[\\/]/, "")
    .replace(/\.(?:exe|com|bat|cmd)$/i, "")
    .toLowerCase();

/**
 * Why the line's targets are not known when a part of it writes a file named like the program
 * of a later part: in a folder on the search path, that file is what runs there, and it can
 * change anything (`cp x ~/.local/bin/cat && cat a.txt`). Null when no part does.
 */
function replacedProgram(
  segments: readonly { bin: string; args: readonly string[]; redirectTargets: readonly string[] }[],
): NotDetermined {
  const placed = new Set<string>();
  for (const { bin, args, redirectTargets } of segments) {
    const program = unwrapSegmentForSnapshot(bin, args).bin;
    if (bin !== "" && (placed.has(programName(bin)) || placed.has(programName(program)))) {
      return { reason: `"${bin}" may be a file that an earlier part of the line puts there` };
    }
    const writes =
      FILE_MUTATING_SNAPSHOT_BINS.has(program) || program === "sed" || program === "dd";
    for (const word of writes ? [...args, ...redirectTargets] : redirectTargets) {
      placed.add(programName(word));
    }
  }
  return null;
}

/**
 * The files one command changes (after `env`, `nice` and the like), by the rules of the GNU
 * tools, git, sed and dd; none for a command that only looks. As cmd.exe looks a program up
 * (`byCmd`), the `sort` found first is Windows' own, which writes the file after `/o`.
 */
function commandTargets(
  rawBin: string,
  rawArgs: readonly string[],
  windows: boolean,
  byCmd: boolean,
): TargetsOrReason {
  const unwrapped = unwrapSegmentForSnapshot(rawBin, rawArgs);
  if (!unwrapped.ok) return { reason: unwrapped.reason };
  const { bin, args } = unwrapped;
  if (bin === "git") {
    if (!isSafeGitReadOnlyArgs(args)) {
      return { reason: "git command modifies repository internals or uses unsupported options" };
    }
    return { targets: [] };
  }
  if (bin === "sed") {
    const sedPlan = extractSedInPlaceTargets(args);
    if (!sedPlan.determinable) {
      return { reason: sedPlan.reason ?? "sed -i target files could not be determined" };
    }
    return { targets: sedPlan.targets };
  }
  if (bin === "dd") {
    let ofPath = "";
    for (const a of args) {
      if (!DD_OPERAND_PREFIXES.some((p) => a.startsWith(p))) {
        return { reason: `dd operand "${a}" is unsupported for snapshotting` };
      }
      if (a.startsWith("of=")) {
        if (ofPath) return { reason: "dd has multiple of= operands" };
        ofPath = a.slice(3);
      }
    }
    if (
      !ofPath ||
      ofPath.startsWith("/dev/") ||
      (isAbsolute(ofPath) && ofPath.startsWith("/dev/"))
    ) {
      return { reason: "dd destination path is missing or targets a device" };
    }
    return { targets: [{ path: ofPath, includeIfMissing: true }] };
  }
  if (FILE_MUTATING_SNAPSHOT_BINS.has(bin)) {
    const plan = extractFileMutatingTargets(bin, args, windows);
    if (!plan.determinable) {
      return { reason: plan.reason ?? `${bin} targets could not be determined` };
    }
    return { targets: plan.targets };
  }
  if (READONLY_SNAPSHOT_SAFE_BINS.has(bin) && validateReadOnlyBinArgs(bin, args)) {
    if (byCmd && bin === "sort" && args.some((arg) => arg.startsWith("/"))) {
      return { reason: "Windows' own sort, found first, writes the file after /o" };
    }
    return { targets: [] };
  }
  return { reason: `command "${bin}" is not in the deterministic snapshot allowlist` };
}
