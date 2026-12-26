import { decomposeNaturalLanguageGoal } from "../../src/core/goalMissionDecomposer.ts";
import { applySurgicalEditToText, type SurgicalFileEdit } from "../../src/core/missionSurgicalEdits.ts";

/** What a goal does to some files: their new texts, or the reason it is refused. */
export function goalResult(goal: string, files: Readonly<Record<string, string>>): Record<string, string> | string {
  const plan = decomposeNaturalLanguageGoal({ goal });
  const texts: Record<string, string> = { ...files };
  let edited = false;
  for (const node of plan.nodes) {
    const inputs = node.scopedInputs ?? {};
    const intent = inputs["editIntent"] as { reason?: string } | undefined;
    if (intent) return `REFUSED ${intent.reason ?? ""}`;
    if (inputs["phase"] === "needs_clearer_goal" || inputs["phase"] === "nothing_to_do") return `REFUSED ${String(inputs["reason"])}`;
    if (node.capability !== "CodeAct") continue;
    for (const edit of inputs["edits"] as SurgicalFileEdit[]) {
      const applied = applySurgicalEditToText(texts[edit.relativePath] ?? null, edit);
      if (!applied.ok) return `REFUSED ${applied.error}`;
      texts[edit.relativePath] = applied.nextContent;
      edited = true;
    }
  }
  return edited ? texts : "NO EDIT";
}

/** The same for a goal about one file. */
export function goalOnFile(goal: string, file: string, before: string): string {
  const after = goalResult(goal, { [file]: before });
  return typeof after === "string" ? after : (after[file] ?? "");
}
