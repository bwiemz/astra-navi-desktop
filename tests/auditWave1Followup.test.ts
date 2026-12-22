import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { CrashHealthStore } from "../src/core/crashReport.ts";
import { turnFieldContext } from "../src/core/cryptoPrimitives.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  ErasureReceiptStore,
  executeCryptographicErasure,
  previewCryptographicErasure,
} from "../src/core/erasureCascade.ts";
import { InterruptionTelemetryStore } from "../src/core/interruptionTelemetry.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { matchesWholeTerm } from "../src/core/memory/policy.ts";
import { MemoryOsStore } from "../src/core/memoryOs.ts";
import { isReadOnlyCommand } from "../src/core/shell.ts";
import { HerStore } from "../src/core/store.ts";
import {
  checkGithubReleaseUpdate,
  checkSignedRuntimeUpdate,
} from "../src/core/updateCheck.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("Wave 1 follow-up #1: updateCheck release list vs manifest size limits", () => {
  it("accepts a >500 KB GitHub releases list and finds the newest prerelease while capping signed manifests at 256 KB", async () => {
    const releases = Array.from({ length: 6 }, (_, idx) => {
      const n = idx + 1;
      return {
        tag_name: `v1.0.0-beta.${n}`,
        draft: false,
        prerelease: true,
        html_url: `https://github.com/bwiemz/astra-navi-desktop/releases/tag/v1.0.0-beta.${n}`,
        body: `Release ${n} notes ${"x".repeat(90_000)}`,
        assets: [
          {
            name: `astra-navi-v1.0.0-beta.${n}.AppImage`,
            browser_download_url: `https://github.com/bwiemz/astra-navi-desktop/releases/download/v1.0.0-beta.${n}/astra-navi-v1.0.0-beta.${n}.AppImage`,
          },
        ],
      };
    });
    const listBody = JSON.stringify(releases);
    expect(Buffer.byteLength(listBody, "utf8")).toBeGreaterThan(500_000);

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/releases/latest")) {
        return new Response(JSON.stringify({ message: "Not Found" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(listBody, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const beta4 = await checkGithubReleaseUpdate({
      currentVersion: "1.0.0-beta.4",
      includePrereleases: true,
      fetchImpl: mockFetch,
    });
    expect(beta4.status).toBe("update-available");
    expect(beta4.latestVersion).toBe("1.0.0-beta.6");

    const beta5 = await checkGithubReleaseUpdate({
      currentVersion: "1.0.0-beta.5",
      includePrereleases: true,
      fetchImpl: mockFetch,
    });
    expect(beta5.status).toBe("update-available");
    expect(beta5.latestVersion).toBe("1.0.0-beta.6");

    const beta6 = await checkGithubReleaseUpdate({
      currentVersion: "1.0.0-beta.6",
      includePrereleases: true,
      fetchImpl: mockFetch,
    });
    expect(beta6.status).toBe("up-to-date");
    expect(beta6.latestVersion).toBe("1.0.0-beta.6");

    const { publicKey } = generateKeyPairSync("ed25519");
    const oversizedManifest = JSON.stringify({ pad: "m".repeat(300 * 1024) });
    const manifestRes = await checkSignedRuntimeUpdate({
      currentVersion: "1.0.0-beta.4",
      manifestUrl:
        "https://github.com/bwiemz/astra-navi-desktop/releases/download/v1.0.0-beta.6/manifest.json",
      trustedPublicKeysPem: [publicKey.export({ type: "spki", format: "pem" }).toString()],
      fetchImpl: async () =>
        new Response(oversizedManifest, {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    expect(manifestRes.status).toBe("error");
    expect(manifestRes.reason).toMatch(/exceeded 262144 byte limit/i);
  });
});

describe("Wave 1 follow-up #2: one-time Claude 4.5 -> 4.6 migration", () => {
  it("upgrades retired Claude 4.5 IDs once on load and preserves later manual edits", async () => {
    const dir = await makeTemp("astra-claude45-mig-");
    const cfgPath = join(dir, "config.json");
    const legacy = {
      providers: {
        anthropic: {
          baseUrl: "https://api.anthropic.com",
          model: "claude-sonnet-4-5",
          apiKey: "",
        },
      },
      routing: {
        bindings: {
          coding: {
            provider: "anthropic",
            modelId: "claude-opus-4-5-20251101",
          },
          other: {
            provider: "openai",
            modelId: "gpt-4.1",
          },
        },
        cascadeTarget: {
          provider: "anthropic",
          modelId: "claude-sonnet-4-5-20250929",
        },
      },
    };
    await writeFile(cfgPath, JSON.stringify(legacy, null, 2), "utf8");

    const store1 = new ConfigStore(cfgPath);
    await store1.load();
    expect(store1.value.providers.anthropic.model).toBe("claude-sonnet-4-6");
    expect(store1.value.providers.anthropic.claude45Migrated).toBe(true);
    expect(store1.value.routing.bindings["coding"]?.modelId).toBe("claude-opus-4-6");
    expect(store1.value.routing.bindings["other"]?.modelId).toBe("gpt-4.1");
    expect(store1.value.routing.cascadeTarget?.modelId).toBe("claude-sonnet-4-6");

    // Simulate a later explicit user edit back to a pinned ID; reload must preserve it.
    await store1.update({
      providers: {
        ...store1.value.providers,
        anthropic: {
          ...store1.value.providers.anthropic,
          model: "claude-sonnet-4-5-20250929",
        },
      },
    });
    const store2 = new ConfigStore(cfgPath);
    await store2.load();
    expect(store2.value.providers.anthropic.model).toBe("claude-sonnet-4-5-20250929");
    expect(store2.value.providers.anthropic.claude45Migrated).toBe(true);
  });
});

describe("Wave 1 follow-up #3: whole-term erasure matching and preview-before-delete", () => {
  it("matches whole words only for non-CJK, preserves regex literals, and keeps CJK substring matching", () => {
    expect(matchesWholeTerm("Ann called today", "Ann")).toBe(true);
    expect(matchesWholeTerm("Ann's dentist appointment", "Ann")).toBe(true);
    expect(matchesWholeTerm("I cannot attend tomorrow", "Ann")).toBe(false);
    expect(matchesWholeTerm("planning the sprint", "Ann")).toBe(false);
    expect(matchesWholeTerm("annual report", "Ann")).toBe(false);
    expect(matchesWholeTerm("uses c++ templates", "c++")).toBe(true);
    expect(matchesWholeTerm("file foo.bar ready", "foo.bar")).toBe(true);
    expect(matchesWholeTerm("file fooxbar ready", "foo.bar")).toBe(false);
    expect(matchesWholeTerm("これは秘密のメモ", "秘密")).toBe(true);
  });

  it("previews exact whole-term matches without mutating and erases only matching rows across surfaces", async () => {
    const dir = await makeTemp("astra-erasure-wholeterm-");
    const vcrDir = join(dir, "vcr");
    mkdirSync(vcrDir, { recursive: true });
    const evalLog = join(dir, "eval.log");

    const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
    const herStore = await HerStore.open(join(dir, "her.db"), { encryptedStore: enc });
    const memoryStore = new MemoryStore(join(dir, "memory.json"), herStore, {
      encryptedStore: enc,
    });
    await memoryStore.load();
    const memoryOs = new MemoryOsStore({ encryptedStore: enc });
    const receipts = new ErasureReceiptStore({ encryptedStore: enc });
    const interruption = new InterruptionTelemetryStore({ encryptedStore: enc });
    const crashHealth = new CrashHealthStore({ encryptedStore: enc });

    try {
      await memoryStore.save({
        kind: "fact",
        text: "Ann called today with api_key=sk-1234567890abcdef1234567890abcdef",
        provenanceClass: "owner_direct",
      });
      await memoryStore.save({
        kind: "fact",
        text: "I cannot attend tomorrow's planning meeting",
        provenanceClass: "owner_direct",
      });
      await memoryOs.upsertCoreFact({ key: "contact.ann", value: "Ann lives nearby" });
      await memoryOs.upsertCoreFact({ key: "notes.plan", value: "planning cannot wait" });

      herStore.run(
        "INSERT INTO turns (id, said, reply, vector, meta) VALUES (?, ?, ?, NULL, '{}')",
        1,
        enc.sealField("Ann asked about dinner", turnFieldContext(1, "said")),
        enc.sealField("Sure, call Ann", turnFieldContext(1, "reply")),
      );
      herStore.run(
        "INSERT INTO turns (id, said, reply, vector, meta) VALUES (?, ?, ?, NULL, '{}')",
        2,
        enc.sealField("I cannot skip planning", turnFieldContext(2, "said")),
        enc.sealField("Understood", turnFieldContext(2, "reply")),
      );

      herStore.run(
        "INSERT INTO episodes (id, context_bucket, active_app, summary, source_turn_id) VALUES (?, '', '', ?, 1)",
        1,
        enc.sealField("Spoke with Ann on Monday", "ep:1:summary"),
      );
      herStore.run(
        "INSERT INTO episodes (id, context_bucket, active_app, summary, source_turn_id) VALUES (?, '', '', ?, 2)",
        2,
        enc.sealField("Reviewed planning cannot slip", "ep:2:summary"),
      );

      const vcrAnn = join(vcrDir, "hit.vcr.json");
      const vcrKeep = join(vcrDir, "keep.vcr.json");
      await writeFile(vcrAnn, JSON.stringify({ note: "Ann's call transcript" }), "utf8");
      await writeFile(vcrKeep, JSON.stringify({ note: "planning cannot wait" }), "utf8");

      await writeFile(
        evalLog,
        ["turn: Ann called", "turn: cannot skip planning"].join("\n"),
        "utf8",
      );

      // Preview must be read-only and redact secrets
      const preview = await previewCryptographicErasure({
        matchTokens: ["Ann"],
        surfaces: {
          memoryStore,
          herStore,
          memoryOs,
          vcrDir,
          evalLogPaths: [evalLog],
        },
      });
      expect(preview.counts.memoryFacts).toBe(1);
      expect(preview.counts.turns).toBe(1);
      expect(preview.counts.episodes).toBe(1);
      expect(preview.counts.memoryOsNodes).toBe(1);
      expect(preview.counts.vcrCassettes).toBe(1);
      expect(preview.counts.evalLogLines).toBe(1);
      expect(preview.excerpts.some((e) => e.snippet.includes("sk-1234567890"))).toBe(false);
      // Confirm preview did NOT mutate anything
      expect(memoryStore.all().map((m) => m.text)).toHaveLength(2);
      expect(herStore.all<{ id: number }>("SELECT id FROM turns")).toHaveLength(2);

      // Execute erasure and confirm only whole-word "Ann" rows are deleted
      await executeCryptographicErasure({
        matchTokens: ["Ann"],
        reason: "Whole-term verification test",
        requestedBy: "owner",
        surfaces: {
          memoryStore,
          herStore,
          memoryOs,
          vcrDir,
          evalLogPaths: [evalLog],
          interruptionTelemetry: interruption,
          crashHealth,
          receiptStore: receipts,
        },
      });

      expect(memoryStore.all().map((m) => m.text)).toEqual([
        "I cannot attend tomorrow's planning meeting",
      ]);
      const snap = await memoryOs.getInspectionSnapshot({ limit: 20 });
      expect(snap.tiers.coreFacts.map((f) => f.key)).toEqual(["notes.plan"]);
      expect(herStore.all<{ id: number }>("SELECT id FROM turns")).toHaveLength(1);
      expect(herStore.all<{ id: number }>("SELECT id FROM episodes")).toHaveLength(1);
      expect(await readFile(vcrKeep, "utf8")).toContain("planning cannot wait");
      await expect(readFile(vcrAnn, "utf8")).rejects.toThrow();
      expect(await readFile(evalLog, "utf8")).toBe("turn: cannot skip planning");
    } finally {
      herStore.close();
    }
  });
});

describe("Wave 1 follow-up #8 defense-in-depth: brew read-only rule", () => {
  it("rejects local Ruby formula paths, URLs, and traversal while allowing plain formulae/casks", () => {
    for (const bad of [
      "brew info ./evil.rb",
      "brew info /tmp/evil.rb",
      "brew info evil.rb",
      "brew info ../evil",
      "brew info https://evil.example/pkg.rb",
      "brew info user/tap/pkg",
      "brew info 'a\\b'",
    ]) {
      expect(isReadOnlyCommand(bad), bad).toBe(false);
    }

    for (const good of [
      "brew info jq",
      "brew info --json=v2 ripgrep",
      "brew list --cask",
      "brew deps node@22",
      "brew search fd",
      "brew outdated --formula",
    ]) {
      expect(isReadOnlyCommand(good), good).toBe(true);
    }
  });
});
