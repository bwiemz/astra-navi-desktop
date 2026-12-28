/** One command of a line as cmd.exe reads it: its words, and the files it redirects to. */
export interface CmdSegment {
  words: string[];
  /** Each redirection's operator as written (`>`, `2>>`, `<` ...) and the file it names. */
  redirects: { op: string; target: string }[];
  /**
   * The command's text without its redirections, as cmd.exe hands it to the program it starts,
   * which splits it into its arguments by its own rules (see `msysArgv`).
   */
  text: string;
}

export interface ParsedShellSegment {
  bin: string;
  args: string[];
  redirectTargets: string[];
  envAssignments: string[];
  redirects: { op: string; target: string }[];
}

export interface ParsedShellCandidates {
  ok: boolean;
  segments: ParsedShellSegment[];
  argTargets: string[];
  redirectTargets: string[];
  hasBackgroundAmp: boolean;
  hasComment: boolean;
  hasEmptyChain: boolean;
}

export interface CommandSnapshotTargetPlan {
  determinable: boolean;
  /** In the order the line changes them. */
  candidates: SnapshotTarget[];
  /** Parts of the line run at the same time (a pipe), so the order is not certain. */
  atOnce?: true;
  /** Every word that may name a file whose contents it puts somewhere. */
  reads?: string[];
  reason?: string;
}

/**
 * How a place is changed; left out, what stands there is written into, through a link too.
 * `itself`: the name is taken away or something new put in its place, whatever it was.
 * `link`: that, and what stands there afterwards is a link or a second name of another file.
 * `move`: that, and what stands there afterwards is what `from` was.
 * `copyLinks`: what `from` was when that is a link (then the link itself is replaced), and
 * otherwise written into.
 */
export type ChangeWay = "itself" | "link" | "move" | "copyLinks";

/** A path to keep an undo copy of, and whether to note it when it is not there yet. */
export interface SnapshotTarget {
  path: string;
  includeIfMissing: boolean;
  way?: ChangeWay;
  /** The files and folders whose contents are put there. */
  from?: readonly string[];
  /** The place it is put at instead when `path` is a folder already: in it, under its own name. */
  inFolder?: string;
  /** A link to a folder does not count as one for `inFolder`: it is replaced itself (`ln -n`). */
  linkIsNoFolder?: true;
  /** Only read (`< file`): named for its copy, and left as it is. */
  reads?: true;
  /** Left as it is when it is there already (`mkdir`). */
  onlyNew?: true;
  /**
   * Afterwards she may not be able to open it any more, nor then to put it back; `folder` when
   * that is so for a folder only.
   */
  locks?: true | "folder";
}

/** Targets worked out, or why they cannot be. */
export type TargetsOrReason =
  | { targets: SnapshotTarget[]; reason?: never }
  | { reason: string | undefined };

/** Why a reading's targets cannot be determined; null when they were all added. */
export type NotDetermined = { reason: string | undefined } | null;
