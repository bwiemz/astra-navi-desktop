/** The shapes of a mark and where it is anchored (these-two spec §3). Nothing here is persisted. */

/** A screen rectangle in pixels. */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FileAnchor {
  kind: "file";
  path: string;
  shownPath: string;
  startLine: number;
  endLine: number;
  linesHash: string;
  branch: string | null;
  commit: string | null;
  uncommitted: boolean;
  unsaved: boolean | null;
  documentVersion: number | null;
  /** A selection of removed diff lines is anchored in HEAD. */
  side: "new" | "removed";
}

export interface LogAnchor {
  kind: "log";
  path: string;
  shownName: string;
  line: number;
  lineHash: string;
  /** How many times the line appears in the logs searched (1 when anchored by the IDE). */
  occurrences: number;
  loggedAt: string | null;
  /** The warning's time in ms, read in the log file's own time base (UTC unless its header says local). */
  loggedAtMs: number | null;
  frame: number | null;
  category: string | null;
  verbosity: "Error" | "Warning" | "Display" | "Log" | null;
}

export type StaleReason =
  | { moved: { from: number; to: number } }
  | { gone: true }
  | { branch: { was: string; now: string } };

export interface Mark {
  label: "A" | "B";
  route: "ide" | "atspi" | "clipboard";
  /** Shown: "VS Code", "Konsole", "Firefox", "Unreal log"... */
  source: string;
  /** Redacted, at most 4,000 characters. */
  text: string;
  takenAt: number;
  windowRect: Rect | null;
  textRect: Rect | null;
  anchor: FileAnchor | LogAnchor | null;
  stale: StaleReason | null;
}

/** One fact worked out before the question goes to the model, and shown on the card whatever it says. */
export interface EvidenceLine {
  tag: "for" | "against" | "neutral";
  text: string;
}
