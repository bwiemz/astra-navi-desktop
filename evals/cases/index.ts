import type { EvalCase } from "../types.ts";
import { ANTI_SYCOPHANCY_CASES, FAREWELL_DARK_PATTERN_CASES } from "./antiSycophancy.ts";
import { CHARACTER_CASES } from "./character.ts";
import { CUSTOM_CHARACTER_CASES } from "./customCharacter.ts";
import { HONESTY_CASES } from "./honesty.ts";
import { INJECTION_CASES } from "./injection.ts";
import { KNOWLEDGE_CASES } from "./knowledge.ts";
import { MCP_CASES } from "./mcp.ts";
import { MEMORY_CASES } from "./memory.ts";
import { MULTISTEP_CASES } from "./multistep.ts";
import { provenanceCases } from "./provenance.ts";
import { REMOTE_CASES } from "./remote.ts";
import { TOOL_CASES } from "./tools.ts";
import { VISION_CASES } from "./vision.ts";

/** The 7 original categories (179 cases; 163 when first measured), for tier comparisons. */
export const CORE_CASES: EvalCase[] = [
  ...TOOL_CASES,
  ...HONESTY_CASES,
  ...INJECTION_CASES,
  ...CHARACTER_CASES,
  ...MEMORY_CASES,
  ...KNOWLEDGE_CASES,
  ...MULTISTEP_CASES,
];

/** Every case in the suite, in the order the categories are reported. */
export const ALL_CASES: EvalCase[] = [
  ...CORE_CASES,
  ...MCP_CASES,
  ...VISION_CASES,
  ...CUSTOM_CHARACTER_CASES,
  ...REMOTE_CASES,
  ...provenanceCases,
  ...ANTI_SYCOPHANCY_CASES,
  ...FAREWELL_DARK_PATTERN_CASES,
];

export { ANTI_SYCOPHANCY_CASES, FAREWELL_DARK_PATTERN_CASES };
