/**
 * What changes between two versions of a text, line by line, in the form people know
 * from `diff -u`: for showing the user exactly what a write would do to a file before
 * they say yes to it.
 */

/** Past this many lines on either side the comparison is not attempted. */
const MAX_LINES = 2500;

export interface DiffOptions {
  /** Unchanged lines shown around each change. */
  context?: number;
  /** The most lines of comparison to return; the rest is summed up in one last line. */
  maxLines?: number;
}

export interface TextDiff {
  /** Lines only in the new text, and only in the old. */
  added: number;
  removed: number;
  /** The comparison itself. Empty when the two are the same. */
  text: string;
  /** True when the two texts are the same, line for line. */
  same: boolean;
}

type Step = { kind: "same" | "add" | "remove"; line: string };

/** The steps from one list of lines to the other, by the longest run they share. */
function steps(before: readonly string[], after: readonly string[]): Step[] {
  const rows = before.length;
  const columns = after.length;
  // shared[i][j]: how many lines the ends of both, from i and j on, have in common in order.
  const shared: Uint16Array[] = [];
  for (let row = 0; row <= rows; row += 1) shared.push(new Uint16Array(columns + 1));
  for (let row = rows - 1; row >= 0; row -= 1) {
    const here = shared[row];
    const below = shared[row + 1];
    if (!here || !below) continue;
    for (let column = columns - 1; column >= 0; column -= 1) {
      here[column] =
        before[row] === after[column]
          ? (below[column + 1] ?? 0) + 1
          : Math.max(below[column] ?? 0, here[column + 1] ?? 0);
    }
  }
  const made: Step[] = [];
  let row = 0;
  let column = 0;
  while (row < rows && column < columns) {
    if (before[row] === after[column]) {
      made.push({ kind: "same", line: before[row] ?? "" });
      row += 1;
      column += 1;
    } else if ((shared[row + 1]?.[column] ?? 0) >= (shared[row]?.[column + 1] ?? 0)) {
      made.push({ kind: "remove", line: before[row] ?? "" });
      row += 1;
    } else {
      made.push({ kind: "add", line: after[column] ?? "" });
      column += 1;
    }
  }
  for (; row < rows; row += 1) made.push({ kind: "remove", line: before[row] ?? "" });
  for (; column < columns; column += 1) made.push({ kind: "add", line: after[column] ?? "" });
  return made;
}

function linesOf(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  // A text that ends with a line break has no empty last line.
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/**
 * Compares two texts line by line. Lines are marked "-" (only in the old), "+" (only
 * in the new) or " " (in both, shown for a little way around each change), under a
 * "@@" line that says where in each text the piece is.
 */
export function compareText(before: string, after: string, options: DiffOptions = {}): TextDiff {
  const context = Math.max(0, options.context ?? 2);
  const most = Math.max(4, options.maxLines ?? 80);
  const old = linesOf(before);
  const fresh = linesOf(after);
  if (before === after) return { added: 0, removed: 0, text: "", same: true };
  if (old.length > MAX_LINES || fresh.length > MAX_LINES) {
    return {
      added: fresh.length,
      removed: old.length,
      text: `(too long to compare line by line: ${old.length} lines now, ${fresh.length} after)`,
      same: false,
    };
  }
  const made = steps(old, fresh);
  const added = made.filter((step) => step.kind === "add").length;
  const removed = made.filter((step) => step.kind === "remove").length;
  if (added === 0 && removed === 0) {
    // The same lines; only how the text ends differs.
    return {
      added: 0,
      removed: 0,
      text: "(only the line break at the very end differs)",
      same: false,
    };
  }
  // Which steps are shown: every change, and the unchanged lines within reach of one.
  const shown = made.map((step) => step.kind !== "same");
  made.forEach((step, index) => {
    if (step.kind === "same") return;
    for (let near = index - context; near <= index + context; near += 1) {
      if (near >= 0 && near < made.length) shown[near] = true;
    }
  });
  const out: string[] = [];
  let oldLine = 1;
  let newLine = 1;
  let index = 0;
  while (index < made.length) {
    if (!shown[index]) {
      oldLine += 1;
      newLine += 1;
      index += 1;
      continue;
    }
    // One piece: a run of shown steps.
    const piece: string[] = [];
    const [oldStart, newStart] = [oldLine, newLine];
    let [oldCount, newCount] = [0, 0];
    while (index < made.length && shown[index]) {
      const step = made[index];
      if (!step) break;
      piece.push(`${step.kind === "same" ? " " : step.kind === "add" ? "+" : "-"}${step.line}`);
      if (step.kind !== "add") {
        oldLine += 1;
        oldCount += 1;
      }
      if (step.kind !== "remove") {
        newLine += 1;
        newCount += 1;
      }
      index += 1;
    }
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, ...piece);
  }
  const text =
    out.length > most
      ? [...out.slice(0, most), `… (${out.length - most} more lines of changes)`].join("\n")
      : out.join("\n");
  return { added, removed, text, same: false };
}

export interface WorkflowDiffStep {
  index: number;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  changedFields?: string[];
}

export interface WorkflowDiffResult {
  same: boolean;
  addedSteps: WorkflowDiffStep[];
  removedSteps: WorkflowDiffStep[];
  modifiedSteps: WorkflowDiffStep[];
  addedPreChecks: Record<string, unknown>[];
  removedPreChecks: Record<string, unknown>[];
  capabilityChanges: { added: string[]; removed: string[] };
  changes: string[];
  added: number;
  removed: number;
  text: string;
  textDiff: TextDiff;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stableSortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableSortJson);
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort((a, b) => a.localeCompare(b))) {
      const entry = value[key];
      if (entry !== undefined) out[key] = stableSortJson(entry);
    }
    return out;
  }
  return value;
}

function stableString(value: unknown): string {
  return JSON.stringify(stableSortJson(value));
}

/**
 * Produces both a structural change-by-change comparison and a unified text diff
 * between two workflow specifications or revisions. Throws if either input is invalid.
 */
export function diffWorkflows(
  vA: unknown,
  vB: unknown,
  options: DiffOptions = {},
): WorkflowDiffResult {
  if (!isPlainRecord(vA) || !isPlainRecord(vB)) {
    throw new Error("diffWorkflows requires two non-null workflow objects or revisions.");
  }
  if (!Array.isArray(vA["steps"]) || !Array.isArray(vB["steps"])) {
    throw new Error("diffWorkflows requires both workflow revisions to include a steps array.");
  }

  const stepsA = vA["steps"].filter(isPlainRecord);
  const stepsB = vB["steps"].filter(isPlainRecord);
  const addedSteps: WorkflowDiffStep[] = [];
  const removedSteps: WorkflowDiffStep[] = [];
  const modifiedSteps: WorkflowDiffStep[] = [];
  const changes: string[] = [];

  const maxLen = Math.max(stepsA.length, stepsB.length);
  for (let i = 0; i < maxLen; i += 1) {
    const a = stepsA[i];
    const b = stepsB[i];
    if (!a && b) {
      addedSteps.push({ index: i, after: b });
      changes.push(`+ Step ${i + 1}: added (${String(b["tool"] ?? b["action"] ?? b["selector"] ?? "step")})`);
    } else if (a && !b) {
      removedSteps.push({ index: i, before: a });
      changes.push(`- Step ${i + 1}: removed (${String(a["tool"] ?? a["action"] ?? a["selector"] ?? "step")})`);
    } else if (a && b && stableString(a) !== stableString(b)) {
      const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
      const changedFields: string[] = [];
      for (const key of keys) {
        if (stableString(a[key]) !== stableString(b[key])) {
          changedFields.push(key);
        }
      }
      modifiedSteps.push({ index: i, before: a, after: b, changedFields });
      changes.push(`~ Step ${i + 1}: changed [${changedFields.join(", ")}]`);
    }
  }

  const preA = Array.isArray(vA["preChecks"]) ? vA["preChecks"].filter(isPlainRecord) : [];
  const preB = Array.isArray(vB["preChecks"]) ? vB["preChecks"].filter(isPlainRecord) : [];
  const preASet = new Set(preA.map(stableString));
  const preBSet = new Set(preB.map(stableString));
  const addedPreChecks = preB.filter((item) => !preASet.has(stableString(item)));
  const removedPreChecks = preA.filter((item) => !preBSet.has(stableString(item)));
  for (const item of addedPreChecks) {
    changes.push(`+ PreCheck added: ${stableString(item)}`);
  }
  for (const item of removedPreChecks) {
    changes.push(`- PreCheck removed: ${stableString(item)}`);
  }

  const capsA = Array.isArray(vA["requiredCapabilities"])
    ? vA["requiredCapabilities"].filter((c): c is string => typeof c === "string")
    : [];
  const capsB = Array.isArray(vB["requiredCapabilities"])
    ? vB["requiredCapabilities"].filter((c): c is string => typeof c === "string")
    : [];
  const capASet = new Set(capsA);
  const capBSet = new Set(capsB);
  const addedCaps = capsB.filter((c) => !capASet.has(c));
  const removedCaps = capsA.filter((c) => !capBSet.has(c));
  for (const c of addedCaps) changes.push(`+ Capability added: ${c}`);
  for (const c of removedCaps) changes.push(`- Capability removed: ${c}`);

  const jsonA = JSON.stringify(stableSortJson(vA), null, 2);
  const jsonB = JSON.stringify(stableSortJson(vB), null, 2);
  const textDiff = compareText(jsonA, jsonB, {
    context: options.context ?? 2,
    maxLines: options.maxLines ?? 160,
  });

  const same =
    textDiff.same &&
    addedSteps.length === 0 &&
    removedSteps.length === 0 &&
    modifiedSteps.length === 0 &&
    addedPreChecks.length === 0 &&
    removedPreChecks.length === 0 &&
    addedCaps.length === 0 &&
    removedCaps.length === 0;

  return {
    same,
    addedSteps,
    removedSteps,
    modifiedSteps,
    addedPreChecks,
    removedPreChecks,
    capabilityChanges: { added: addedCaps, removed: removedCaps },
    changes,
    added: textDiff.added,
    removed: textDiff.removed,
    text: textDiff.text,
    textDiff,
  };
}
