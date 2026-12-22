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
  candidates: { path: string; includeIfMissing: boolean }[];
  reason?: string;
}

/** A path to keep an undo copy of, and whether to note it when it is not there yet. */
export interface SnapshotTarget {
  path: string;
  includeIfMissing: boolean;
}

/** Targets worked out, or why they cannot be. */
export type TargetsOrReason =
  | { targets: SnapshotTarget[]; reason?: never }
  | { reason: string | undefined };

/** Why a reading's targets cannot be determined; null when they were all added. */
export type NotDetermined = { reason: string | undefined } | null;
