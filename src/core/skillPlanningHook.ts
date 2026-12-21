import type { Embedder } from "./embedder.ts";
import type { ProceduralSkillRecallResult, ProceduralSkillStore } from "./proceduralSkillStore.ts";
import type { CompiledSkillStore } from "./skillCompiler.ts";
import type { SkillOnlyDgmEngine } from "./skillOnlyDgm.ts";
import type { CompiledWorkflowRouteDescriptor } from "./toolRouter.ts";

/**
 * Phase v7.1 Track 2 — `< 15 ms` Semantic Procedural Skill Planning Hook (`src/core/skillPlanningHook.ts`).
 *
 * Keeps `src/core/brain.ts` integration to `<= 6` lines while wiring Memp dual-granularity
 * encrypted SQLite procedural skills directly into `ToolRouter` turn planning without ever
 * mutating `messages[0]` (preserving the Phase v7.0 byte-identical KV prefix).
 */

export interface SkillPlanningRecallInput {
  readonly query: string;
  readonly compiledSkills?: CompiledSkillStore | null;
  readonly proceduralSkills?: ProceduralSkillStore | null;
  readonly skillDgm?: SkillOnlyDgmEngine | null;
  readonly embedder?: Embedder | null;
  readonly includeCompiledFallback: boolean;
  readonly topK?: number;
}

export interface SkillPlanningRecallOutput {
  readonly descriptors: CompiledWorkflowRouteDescriptor[];
  readonly proceduralRecall: ProceduralSkillRecallResult | null;
  readonly dgmBoostedToolNames: readonly string[];
}

/**
 * Recalls active ratified procedural skills in `< 15 ms` for `Brain` / `ToolRouter` planning,
 * merging encrypted SQLite Memp skills (`ProceduralSkillStore`) with legacy `CompiledSkillStore`
 * descriptors while strictly excluding `proposed`, `needs_recalibration`, `revoked`, and tainted skills.
 */
export async function recallProceduralSkillsForPlanning(
  input: SkillPlanningRecallInput,
): Promise<SkillPlanningRecallOutput> {
  const byToolName = new Map<string, CompiledWorkflowRouteDescriptor>();
  let proceduralRecall: ProceduralSkillRecallResult | null = null;

  if (input.proceduralSkills) {
    proceduralRecall = input.proceduralSkills.recallForPlanning(input.query, {
      topK: input.topK ?? 6,
      minScore: 0.12,
    });
    for (const hit of proceduralRecall.hits) {
      const skill = hit.skill;
      const toolName = `skill:${skill.slug}`;
      byToolName.set(toolName, {
        toolName,
        name: skill.name,
        description: `${skill.description} [Memp WASI-0.3 ${skill.componentSha256.slice(0, 8)}]`,
        sayings: [skill.semanticTrigger, ...skill.sayings],
      });
    }
  }

  if (input.compiledSkills && input.includeCompiledFallback) {
    const legacy = await input.compiledSkills.toRouterDescriptors(input.embedder ?? null);
    for (const desc of legacy) {
      if (!byToolName.has(desc.toolName)) {
        byToolName.set(desc.toolName, desc);
      }
    }
  }

  const dgmBoostedToolNames: string[] = [];
  if (input.skillDgm) {
    const ratifiedDescriptors = await input.skillDgm.getRatifiedSkillDescriptors();
    for (const desc of ratifiedDescriptors) {
      if (!byToolName.has(desc.toolName)) {
        byToolName.set(desc.toolName, desc);
      }
    }
    const routingHits = await input.skillDgm.matchRatifiedToolRoutingHeuristics(input.query);
    for (const hit of routingHits) {
      if (!dgmBoostedToolNames.includes(hit.toolName)) {
        dgmBoostedToolNames.push(hit.toolName);
      }
    }
  }

  return {
    descriptors: [...byToolName.values()],
    proceduralRecall,
    dgmBoostedToolNames,
  };
}
