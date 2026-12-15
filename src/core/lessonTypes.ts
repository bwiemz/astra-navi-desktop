export interface Lesson {
  id: string; // stable; stamped by the store's add
  name: string; // 1-60 chars; unique after normalizing (trim, collapse spaces, lower case)
  app?: string; // optional window/app hint for the coach's window lookup, ≤80 chars
  steps: LessonStep[]; // 1-20
  outcome: LessonOutcome | null;
  addedBy: "settings"; // E1's only source (G48 (1), (3))
  addedAt: number; // ms, stamped by the store
  editedAt?: number; // ms, stamped by the store on an edit
  attempts: LessonAttempt[]; // newest last; the last 20 `done` and the last 5 `stopped` are kept (older ones dropped on write)
}

export interface LessonStep {
  id: string; // stable across edits of other steps; stamped by the store
  title: string; // 1-80 chars: the small hint
  instruction: string; // 1-280 chars: the full help
  control?: string; // ≤80 chars: the name to look for when highlighting (full help only)
  editedAt?: number; // set when title, instruction or control changes (resets the step's fading)
}

export interface LessonOutcome {
  kind: "file";
  folder: string; // absolute, real path at save (symlinks resolved), checked at save and at each check
  pattern: string; // base-name glob: `*` and `?` only, no `/` or `\`, ≤64 chars, at least one literal character
}

export interface LessonAttempt {
  startedAt: number; // ms
  endedAt: number; // ms
  ended: "done" | "stopped"; // "stopped" covers stop, a new lesson, hands-off, the coach being torn down, and a restart
  check: "passed" | "failed" | "none" | "said-yes" | "said-no";
  helpAsked: string[]; // step ids where he said "hint" or "show me that part again" (ids only, never words)
  shownAgain: string[]; // the subset of helpAsked where he said "show me that part again"
}
