import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SettingsPatchSchema } from "../src/main/settingsSchema.ts";
import { buildPolicyComposerSnapshot } from "../src/main/studioToolsIpc.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { sealedConfigJsonOnDisk } from "./helpers/sealedConfig.ts";

/**
 * `tier10.semanticBridges` ("Cross-Source Memory Bridges" in the Workbench) only switched the
 * first rung of `SemanticResolver.resolve()`, a ladder nothing in the app calls; the ladder
 * her tools use (`resolveTarget`) never read it. The switch is gone: an older config that
 * turned it on still loads, the switch is dropped, and nothing offers it any more.
 */

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

describe("the tier10.semanticBridges switch, which changed nothing, is gone", () => {
  it("boots from an older config that turned it on, drops it, keeps the rest, and no longer offers it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-semantic-bridges-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    // config.json as an older version wrote it, with the switch on beside another one.
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({ tier10: { semanticBridges: true, phonemeVisemes: true } }),
      { mode: 0o600 },
    );
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      encryptionPassphrase: "semantic-bridges-test",
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const config = daemon.getConfigStore();
    // The old file was read, not thrown away as invalid: the other switch is still on.
    expect(config.value.tier10.phonemeVisemes).toBe(true);
    expect(Object.keys(config.value.tier10)).not.toContain("semanticBridges");

    // The Workbench lists its experimental switches from the daemon's config.
    const policy = buildPolicyComposerSnapshot({
      config,
      orders: () => null,
      skills: () => null,
    });
    expect(policy.experimentalOptions.length).toBeGreaterThan(0);
    expect(policy.experimentalOptions.map((option) => option.key)).not.toContain("semanticBridges");
    expect(policy.experimentalOptions.map((option) => option.title)).not.toContain(
      "Cross-Source Memory Bridges",
    );

    // Settings refuses it as it refuses any switch it does not know.
    expect(SettingsPatchSchema.safeParse({ tier10: { semanticBridges: true } }).success).toBe(
      false,
    );

    // What was saved (her sealed settings, as written) leaves it out.
    await config.update({});
    const saved = await sealedConfigJsonOnDisk(dir, { passphrase: "semantic-bridges-test" });
    const savedTier10 = saved["tier10"] as Record<string, unknown>;
    expect(savedTier10["phonemeVisemes"]).toBe(true);
    expect(savedTier10).not.toHaveProperty("semanticBridges");
    expect(existsSync(join(dir, "config.json"))).toBe(false);

    // The ladder that read it is gone too; the daemon's resolver has only the one her tools use.
    const resolver = daemon.getSemanticResolver() as unknown as Record<string, unknown> | null;
    expect(resolver).not.toBeNull();
    expect(typeof resolver?.["resolveTarget"]).toBe("function");
    expect(resolver?.["resolve"]).toBeUndefined();
  });
});
