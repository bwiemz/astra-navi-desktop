import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { baseModelForLora } from "../src/core/llamaServerBackend/loraHotSwap.ts";
import * as gates from "../src/core/sdftEpochManager/gatesAndManifest.ts";

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

describe("the base model's hash at the start of the server", () => {
  let dir = "";
  let modelPath = "";
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "astra-lora-base-"));
    modelPath = join(dir, "brain.gguf");
    await writeFile(modelPath, "weights");
    gates.clearVerifiedBaseModelSha256Cache();
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const resolveActiveLora = vi.fn(() => null);

  it("is left out when no adapter is active, and nobody is asked for one", async () => {
    const base = await baseModelForLora(
      { modelPath },
      { resolveActiveLora, hasActiveLora: async () => false },
    );
    expect(base.activeBaseModelSha256).toBeNull();
    expect(base.resolveActiveLora).toBeUndefined();
    expect(base.modelFile).toContain("brain.gguf");
    expect((await baseModelForLora({ modelPath }, {})).activeBaseModelSha256).toBeNull();
  });

  it("is computed when one is, may be, or is set in the config", async () => {
    for (const options of [
      { resolveActiveLora, hasActiveLora: async () => true },
      { resolveActiveLora },
    ]) {
      const base = await baseModelForLora({ modelPath }, options);
      expect(base.activeBaseModelSha256).toBe(sha("weights"));
      expect(base.resolveActiveLora).toBe(resolveActiveLora);
    }
    const configured = await baseModelForLora(
      { modelPath, loraPath: "/adapters/one.gguf" },
      { resolveActiveLora, hasActiveLora: async () => false },
    );
    expect(configured.activeBaseModelSha256).toBe(sha("weights"));
  });

  it("tells a file put in the model's place without reading it", async () => {
    const before = await baseModelForLora({ modelPath }, {});
    expect((await baseModelForLora({ modelPath }, {})).modelFile).toBe(before.modelFile);
    await writeFile(modelPath, "other weights");
    expect((await baseModelForLora({ modelPath }, {})).modelFile).not.toBe(before.modelFile);
    expect((await baseModelForLora({ modelPath: join(dir, "none") }, {})).modelFile).toBeNull();
  });
});
