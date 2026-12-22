import { createHash } from "node:crypto";
import { inspectWasmBinary } from "../pluginWasmMeta.ts";
import { computeSkillDigest, type CompiledSkill } from "../skillCompiler.ts";
import type { Wasi03SkillBundle, Wasi03SkillManifest } from "./types.ts";

// ---------- WASI 0.3 Component Model Skill Bundling ----------

function encodeUnsignedLeb128(value: number): number[] {
  const out: number[] = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

function mapCapabilitiesToWasi03Interfaces(capabilities: readonly string[]): string[] {
  const interfaces = new Set<string>(["wasi:cli/stdout@0.3.0", "wasi:clocks/monotonic-clock@0.3.0"]);
  for (const cap of capabilities) {
    if (cap === "fs.read.workspace" || cap === "wasi.fs.readonly") {
      interfaces.add("wasi:filesystem/types@0.3.0:readonly");
    } else if (cap === "fs.write.workspace" || cap === "wasi.fs.workspace") {
      interfaces.add("wasi:filesystem/types@0.3.0:workspace-scoped");
    } else if (cap === "mcp.readonly") {
      interfaces.add("astra:mcp/pinned-readonly@0.3.0");
    } else if (cap === "shell.readonly") {
      interfaces.add("astra:host/readonly-probe@0.3.0");
    } else if (cap === "ide.diagnostics") {
      interfaces.add("astra:ide/diagnostics@0.3.0");
    } else if (cap === "workflow.step") {
      interfaces.add("astra:workflow/deterministic-step@0.3.0");
    }
  }
  return [...interfaces].sort((a, b) => a.localeCompare(b));
}

/**
 * Encodes a verified `CompiledSkill` into a deterministic WebAssembly Component Model
 * (`wasi-0.3`) binary carrying a custom section `"astra.skill.v1"` so `inspectWasmBinary()`
 * recognizes it as `"component"` format and its bytes hash deterministically.
 */
export function buildWasi03SkillComponentBytesImpl(
  skill: CompiledSkill,
  compiledAt = new Date().toISOString(),
): Uint8Array {
  const sectionName = Buffer.from("astra.skill.v1", "utf8");
  const payload = Buffer.from(
    JSON.stringify({
      schema: "astra.wasi03.skill.ir.v1",
      skillId: skill.id,
      slug: skill.slug,
      version: skill.version ?? 1,
      skillDigest: computeSkillDigest(skill),
      semanticTrigger: skill.semanticTrigger ?? skill.sayings[0] ?? skill.name,
      requiredCapabilities: [...skill.requiredCapabilities].sort((a, b) => a.localeCompare(b)),
      wasiInterfaces: mapCapabilitiesToWasi03Interfaces(skill.requiredCapabilities),
      preChecks: skill.preChecks ?? [],
      params: skill.params,
      steps: skill.steps,
      postConditions: skill.postConditions ?? [],
      compiledAt,
    }),
    "utf8",
  );
  const nameLenLeb = encodeUnsignedLeb128(sectionName.length);
  const sectionBodyLen = nameLenLeb.length + sectionName.length + payload.length;
  const sectionLenLeb = encodeUnsignedLeb128(sectionBodyLen);

  // WebAssembly Component Model header: \0asm + version 0x000d + layer 0x0001 (WASI 0.3 component)
  const header = Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x0d, 0x00, 0x01, 0x00]);
  // Custom section id = 0x00
  const customSectionHeader = Uint8Array.from([0x00, ...sectionLenLeb, ...nameLenLeb]);

  const out = new Uint8Array(
    header.length + customSectionHeader.length + sectionName.length + payload.length,
  );
  let offset = 0;
  out.set(header, offset);
  offset += header.length;
  out.set(customSectionHeader, offset);
  offset += customSectionHeader.length;
  out.set(sectionName, offset);
  offset += sectionName.length;
  out.set(payload, offset);
  return out;
}

/** Compiles a clean, EVOMAL-free `CompiledSkill` into a WASI 0.3 component bundle. */
export function compileSkillToWasi03BundleImpl(
  skill: CompiledSkill,
  options: { now?: () => Date } = {},
): Wasi03SkillBundle {
  const compiledAt = (options.now?.() ?? new Date()).toISOString();
  const componentBytes = buildWasi03SkillComponentBytesImpl(skill, compiledAt);
  const inspected = inspectWasmBinary(componentBytes);
  if (!inspected.ok || inspected.format !== "component") {
    throw new Error(
      `WASI 0.3 component compilation failed binary validation: ${inspected.ok ? inspected.format : inspected.reason}`,
    );
  }
  const componentSha256 = createHash("sha256").update(componentBytes).digest("hex");
  const manifest: Wasi03SkillManifest = {
    format: "astra-wasi-0.3-skill",
    wasiTarget: "wasi-0.3",
    runtime: "wasm-wasi",
    skillId: skill.id,
    slug: skill.slug,
    version: skill.version ?? 1,
    skillDigest: computeSkillDigest(skill),
    requiredCapabilities: [...skill.requiredCapabilities].sort((a, b) => a.localeCompare(b)),
    wasiInterfaces: mapCapabilitiesToWasi03Interfaces(skill.requiredCapabilities),
    stepCount: skill.steps.length,
    compiledAt,
  };
  return { manifest, componentBytes, componentSha256 };
}
