/** The brain's two answers, their JSON schemas, and the check on the test text it writes. */
import { posix } from "node:path";
import { z } from "zod";

export const TestAnswer = z.object({ test: z.string().min(1).max(12_000) });
export const TEST_ANSWER_SCHEMA = z.toJSONSchema(TestAnswer);

export const EditsAnswer = z.object({
  edits: z
    .array(z.object({ path: z.string(), search: z.string().min(1), replace: z.string() }))
    .min(1)
    .max(6),
  why: z.string().min(1).max(600),
});
export const EDITS_ANSWER_SCHEMA = z.toJSONSchema(EditsAnswer);

const MAX_TEST_LINES = 200;
/** Her test lives here, so relative imports resolve from this folder. */
const TEST_DIR = "tests/selfRepairCodeFix";

function importAllowed(spec: string): boolean {
  if (spec === "vitest" || spec.startsWith("node:")) return true;
  if (!spec.startsWith("./") && !spec.startsWith("../")) return false;
  const resolved = posix.normalize(posix.join(TEST_DIR, spec));
  return resolved.startsWith("src/") || resolved.startsWith("tests/helpers/");
}

/** Why the test text is not acceptable; an empty list means it is. */
export function checkTestText(text: string): string[] {
  const reasons: string[] = [];
  if (/\.(?:only|skip|todo|skipIf|runIf|fails)\b/.test(text)) {
    reasons.push("The test uses .only, .skip, .todo, .skipIf, .runIf or .fails.");
  }
  if (!/\b(?:it|test)\s*\(/.test(text)) reasons.push("The test has no it() or test() call.");
  if (text.split("\n").length > MAX_TEST_LINES) {
    reasons.push(`The test is longer than ${MAX_TEST_LINES} lines.`);
  }
  const specs: string[] = [];
  for (const m of text.matchAll(/\bimport\s+(?:[^"'`;()]*?\sfrom\s+)?(["'])([^"']*)\1/g)) {
    specs.push(m[2] ?? "");
  }
  for (const m of text.matchAll(/\b(?:import|require)\s*\(\s*(["'])([^"']*)\1\s*\)/g)) {
    specs.push(m[2] ?? "");
  }
  const dynamicCalls = [...text.matchAll(/\bimport\s*\(/g)].length;
  const literalDynamic = [...text.matchAll(/\bimport\s*\(\s*(["'])[^"']*\1\s*\)/g)].length;
  if (dynamicCalls > literalDynamic) {
    reasons.push("The test has a dynamic import that is not a plain string.");
  }
  for (const spec of specs) {
    if (!importAllowed(spec)) {
      reasons.push(
        `The test imports "${spec.slice(0, 80)}", which is not vitest, node:*, src/ or tests/helpers/.`,
      );
    }
  }
  return reasons;
}
