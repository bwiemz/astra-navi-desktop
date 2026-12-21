import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { testLimit } from "./helpers/testLimit.ts";
import {
  findForbiddenPluginImports,
  listBundledPluginDirs,
} from "../scripts/build-plugins.ts";
import { PluginManifestSchema, runPluginBundledEvals } from "../src/core/pluginSdk.ts";

const EXPECTED_BUNDLED_PLUGINS = [
  "coding-companion",
  "creative-pipeline",
  "home-assistant-mqtt",
  "homelab-ops",
  "lan-game-copilot",
  "local-vault-rag",
  "obs-cohost",
] as const;

describe("Bundled Plugins Decoupling & Build (F16a)", () => {
  it("discovers all 7 bundled plugins", async () => {
    const ids = await listBundledPluginDirs();
    expect(ids).toEqual([...EXPECTED_BUNDLED_PLUGINS]);
  });

  it.each(EXPECTED_BUNDLED_PLUGINS)(
    "builds %s to self-contained index.mjs without ../../src or relative imports and defaultEnabled=false",
    async (id) => {
      const dir = join(process.cwd(), "plugins", id);
      const manifestRaw = await readFile(join(dir, "manifest.json"), "utf8");
      const manifest = PluginManifestSchema.parse(JSON.parse(manifestRaw));

      expect(manifest.defaultEnabled).toBe(false);
      expect(manifest.entry).toBe("index.mjs");

      const entryPath = join(dir, manifest.entry);
      expect(existsSync(entryPath)).toBe(true);

      const entryBytes = await readFile(entryPath);
      const entryCode = entryBytes.toString("utf8");
      const actualSha = createHash("sha256").update(entryBytes).digest("hex");
      expect(manifest.sha256).toBe(actualSha);

      expect(findForbiddenPluginImports(entryCode)).toEqual([]);
      expect(/\.\.\/\.\.\/src\b/.test(entryCode)).toBe(false);

      const mod = (await import(pathToFileURL(entryPath).href)) as {
        execute?: (input?: Record<string, unknown>, ctx?: { action?: string }) => Promise<unknown>;
        default?: unknown;
      };
      expect(typeof mod.execute).toBe("function");
      expect(typeof mod.default).toBe("function");

      if (id === "coding-companion") {
        // coding-companion requires an explicit host context.action and refuses "run" / input.tool fallback
        await expect(mod.execute?.({}, { action: "run" })).rejects.toThrow(/context\.action/i);
        await expect(
          mod.execute?.({ tool: "plugin:code.run_tests" }, { action: "run" }),
        ).rejects.toThrow(/context\.action/i);
        const firstTool = manifest.tools?.[0]?.name;
        expect(firstTool).toBeTruthy();
        const explicitOut = await mod.execute?.({}, { action: firstTool });
        expect(typeof explicitOut).toBe("object");
        expect(explicitOut).not.toBeNull();
      } else {
        const defaultOut = await mod.execute?.({}, { action: "run" });
        expect(typeof defaultOut).toBe("object");
        expect(defaultOut).not.toBeNull();
      }

      const evalRes = await runPluginBundledEvals(manifest, {
        workspace: process.cwd(),
        home: "/home/tester",
      });
      expect(evalRes.ok, evalRes.failures.join("; ")).toBe(true);
      expect(evalRes.passed).toBe(evalRes.total);
    },
    testLimit(20_000),
  );

  it("preserves M3 WyomingBridgeServer security exports in home-assistant-mqtt/wyoming.ts and index.mjs", async () => {
    const builtEntryUrl = pathToFileURL(
      join(process.cwd(), "plugins", "home-assistant-mqtt", "index.mjs"),
    ).href;
    const builtMod = (await import(builtEntryUrl)) as {
      WyomingBridgeServer?: unknown;
      execute?: (input?: Record<string, unknown>, ctx?: { action?: string }) => Promise<unknown>;
    };
    expect(typeof builtMod.WyomingBridgeServer).toBe("function");
    await expect(
      builtMod.execute?.({ host: "8.8.8.8" }, { action: "plugin:ha.list_entities" }),
    ).rejects.toThrow(/non-LAN/i);
  });
});
