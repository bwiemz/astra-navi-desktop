/** Command-line arguments of the live evening soak (phase 10 slice 2). */
import { join } from "node:path";

export interface SoakArgs {
  go: boolean;
  hours: number;
  loopMinutes: number;
  sampleMinutes: number;
  killEvery: number;
  maxRootGib: number;
  out: string;
  stopFile: string;
  dreaming: boolean;
  benchmarks: boolean;
}

type NumberFlag = "hours" | "loopMinutes" | "sampleMinutes" | "killEvery" | "maxRootGib";
type BooleanFlag = "go" | "dreaming" | "benchmarks";

const NUMBER_FLAGS: Readonly<Record<string, NumberFlag>> = {
  "--hours": "hours",
  "--loop-minutes": "loopMinutes",
  "--sample-minutes": "sampleMinutes",
  "--kill-every": "killEvery",
  "--max-root-gib": "maxRootGib",
};
const BOOLEAN_FLAGS: Readonly<Record<string, BooleanFlag>> = {
  "--go": "go",
  "--dreaming": "dreaming",
  "--benchmarks": "benchmarks",
};

/**
 * The arguments, or the one error to print. Numbers must be finite and above zero, and
 * `--kill-every` a whole number of loops; a value that starts with `--` is a missed value (T2).
 */
export function parseSoakArgs(argv: readonly string[]): SoakArgs | { error: string } {
  const numbers: Record<NumberFlag, number> = {
    hours: 8,
    loopMinutes: 25,
    sampleMinutes: 10,
    killEvery: 4,
    maxRootGib: 4,
  };
  const flags: Record<BooleanFlag, boolean> = { go: false, dreaming: false, benchmarks: false };
  let out: string | undefined;
  let stopFile: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i] ?? "";
    const boolKey = BOOLEAN_FLAGS[flag];
    if (boolKey !== undefined) {
      flags[boolKey] = true;
      continue;
    }
    const numKey = NUMBER_FLAGS[flag];
    const isText = flag === "--out" || flag === "--stop-file";
    if (numKey === undefined && !isText) return { error: `Unknown argument: ${flag}` };
    i += 1;
    const value = argv[i];
    if (value === undefined || value === "") return { error: `${flag} needs a value.` };
    if (value.startsWith("--")) return { error: `${flag} needs a value, not "${value}".` };
    if (numKey !== undefined) {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) {
        return { error: `${flag} must be a number above zero, not "${value}".` };
      }
      if (numKey === "killEvery" && !Number.isInteger(n)) {
        return { error: `${flag} must be a whole number of loops, not "${value}".` };
      }
      numbers[numKey] = n;
    } else if (flag === "--out") out = value;
    else stopFile = value;
  }
  if (out === undefined) return { error: "--out <folder> is required." };
  return { ...flags, ...numbers, out, stopFile: stopFile ?? join(out, "STOP") };
}
