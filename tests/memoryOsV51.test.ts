import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { MEMORY_OS_SEALED_FILE, MemoryOsStore } from "../src/core/memoryOs.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("Phase v5.1 6-Tier Encrypted Memory OS (MIRIX-2.0 / A-MEM / Graphiti)", () => {
  it("persists all 6 tiers sealed in memory-os.enc with zero plaintext on disk and exact bitemporal point-in-time queries", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-memos-bitemp-"));
    tempDirs.push(root);
    const dataDir = join(root, "data");
    const enc = new EncryptedStore({ dataDir, passphrase: "memory-os-test-passphrase" });

    const memOs = new MemoryOsStore({ encryptedStore: enc });

    // Tier 1: Core / Working
    const core = await memOs.upsertCoreFact({
      id: "core-name",
      key: "owner_role",
      value: "Systems Architect",
      pinned: true,
      priority: 95,
    });
    expect(core.pinned).toBe(true);
    await memOs.addScratchpadItem({
      id: "scratch-1",
      text: "Review bitemporal index latency before release",
      ttlMs: 3_600_000,
    });

    // Tier 2: Episodic Bitemporal (Graphiti) — fact evolution & supersession
    const t1Valid = "2025-01-15T00:00:00.000Z";
    const t1Ingest = "2025-01-15T12:00:00.000Z";
    const t2Valid = "2025-06-01T00:00:00.000Z";
    const t2Ingest = "2025-06-02T09:00:00.000Z";
    const t3Valid = "2026-01-10T00:00:00.000Z";
    const t3Ingest = "2026-01-11T10:00:00.000Z";

    const ep1 = await memOs.recordEpisodicFact({
      id: "ep-city-1",
      entity: "owner",
      attribute: "city",
      value: "Seattle",
      validFrom: t1Valid,
      ingestedAt: t1Ingest,
      turnNumber: 1,
    });
    expect(ep1.supersededIds).toEqual([]);

    const ep2 = await memOs.recordEpisodicFact({
      id: "ep-city-2",
      entity: "owner",
      attribute: "city",
      value: "Austin",
      validFrom: t2Valid,
      ingestedAt: t2Ingest,
      turnNumber: 42,
    });
    expect(ep2.supersededIds).toEqual(["ep-city-1"]);

    const ep3 = await memOs.recordEpisodicFact({
      id: "ep-city-3",
      entity: "owner",
      attribute: "city",
      value: "Tokyo",
      validFrom: t3Valid,
      ingestedAt: t3Ingest,
      turnNumber: 108,
    });
    expect(ep3.supersededIds).toEqual(["ep-city-2"]);

    // Current-state query returns latest value ("Tokyo")
    const current = await memOs.queryBitemporal({ entity: "owner", attribute: "city" });
    expect(current.map((r) => r.value)).toEqual(["Tokyo"]);

    // Historical valid-time query (as of March 2025, current knowledge) -> "Seattle"
    const march2025 = await memOs.queryBitemporal({
      entity: "owner",
      attribute: "city",
      asOfValid: "2025-03-01T00:00:00.000Z",
    });
    expect(march2025.map((r) => r.value)).toEqual(["Seattle"]);

    // Historical valid-time query (as of Sept 2025, current knowledge) -> "Austin"
    const sept2025 = await memOs.queryBitemporal({
      entity: "owner",
      attribute: "city",
      asOfValid: "2025-09-01T00:00:00.000Z",
    });
    expect(sept2025.map((r) => r.value)).toEqual(["Austin"]);

    // Point-in-time ingestion reconstruction: as of May 2025 (before Austin was ingested),
    // Astra still believed owner lived in Seattle even for future valid time Sept 2025!
    const believedInMay = await memOs.queryBitemporal({
      entity: "owner",
      attribute: "city",
      asOfValid: "2025-09-01T00:00:00.000Z",
      asOfIngested: "2025-05-01T00:00:00.000Z",
    });
    expect(believedInMay.map((r) => r.value)).toEqual(["Seattle"]);

    // Tier 3: Semantic Knowledge Graph (A-MEM) with bidirectional cross-links & multi-hop
    const n1 = await memOs.addSemanticNote({
      id: "note-zero-vram",
      title: "Zero-VRAM Sentinel Plane",
      content: "Tier-1 sentinel routes fast voice and injection guards strictly on CPU.",
      tags: ["sentinel", "architecture"],
      provenanceParents: ["ep-city-3"],
    });
    const n2 = await memOs.addSemanticNote({
      id: "note-reflex-abort",
      title: "Reflexive Sub-100ms Abort",
      content: "Stops active TTS and scrubs audio ring memory in under 100 milliseconds.",
      tags: ["sentinel", "voice"],
      links: [{ targetId: n1.id, relation: "enforced_by", weight: 1.5 }],
      provenanceParents: [n1.id],
    });
    const n3 = await memOs.addSemanticNote({
      id: "note-audio-scrub",
      title: "PCM Ring Zeroization",
      content: "In-place buffer zeroization leaves zero residual non-zero audio bytes.",
      tags: ["voice", "privacy"],
      links: [{ targetId: n2.id, relation: "step_of", weight: 1.2 }],
      provenanceParents: [n2.id],
    });

    // Multi-hop traversal reaches 2-hop neighbor n3 from n1
    const hops = await memOs.traverseSemanticGraph([n1.id], { maxHops: 2 });
    expect(hops.map((h) => h.note.id)).toEqual([n1.id, n2.id, n3.id]);
    expect(hops[2]?.hopDistance).toBe(2);

    // Tier 4: Procedural / Skill Tier (strictly isolated from personal facts)
    await memOs.recordProceduralSkill({
      id: "skill-release-check",
      name: "Verify Release Readiness",
      triggerPattern: "run release readiness gate",
      steps: ["npm run build", "node scripts/verify-release-readiness.mjs --require-build-output"],
      verified: true,
      tags: ["release", "ci"],
      provenanceParents: [n3.id],
    });
    const skills = await memOs.queryProceduralSkills("release readiness", { verifiedOnly: true });
    expect(skills.length).toBe(1);
    expect(skills[0]?.id).toBe("skill-release-check");

    // Tier 5: Resource / Artifact Index Tier
    const art = await memOs.indexResourceArtifact({
      id: "art-claims-doc",
      kind: "doc",
      uriOrPath: "docs/CLAIMS.md",
      contentForHash: "claims-ledger-v51",
      title: "Claims Ledger",
      tags: ["governance"],
    });
    expect(art.sha256).toMatch(/^[0-9a-f]{64}$/);

    // Tier 6: Encrypted Compartment Vault Tier (HKDF-SHA256 + AES-256-GCM)
    await memOs.storeCompartmentSecret({
      compartmentId: "medical-vault",
      entryId: "med-secret-1",
      label: "Allergy Note",
      payload: { secret: "MEDICAL_CANARY_ALPHA_9912", clinic: "Kanto General" },
    });
    const decrypted = await memOs.readCompartmentSecret<{ secret: string; clinic: string }>(
      "medical-vault",
      "med-secret-1",
    );
    expect(decrypted?.secret).toBe("MEDICAL_CANARY_ALPHA_9912");

    // Verify sealed on disk (`memory-os.enc` exists, zero plaintext `memory-os.json`, zero canary in raw ciphertext!)
    const sealedPath = join(dataDir, MEMORY_OS_SEALED_FILE);
    expect(existsSync(sealedPath)).toBe(true);
    expect(existsSync(join(dataDir, "memory-os.json"))).toBe(false);
    const rawDisk = readFileSync(sealedPath, "utf8");
    expect(rawDisk).not.toContain("MEDICAL_CANARY_ALPHA_9912");
    expect(rawDisk).not.toContain("Systems Architect");
    expect(rawDisk).not.toContain("Tokyo");

    // Reload from disk in fresh instance and verify full fidelity
    const reloaded = new MemoryOsStore({ encryptedStore: enc });
    const stats = await reloaded.getStats();
    expect(stats.coreFactCount).toBe(1);
    expect(stats.episodicTotalCount).toBe(3);
    expect(stats.semanticNoteCount).toBe(3);
    expect(stats.proceduralSkillCount).toBe(1);
    expect(stats.resourceArtifactCount).toBe(1);
    expect(stats.activeCompartmentCount).toBe(1);
    expect(stats.vaultEntryCount).toBe(1);
    expect(
      (await reloaded.readCompartmentSecret<{ secret: string }>("medical-vault", "med-secret-1"))
        ?.secret,
    ).toBe("MEDICAL_CANARY_ALPHA_9912");

    // Provenance transitive closure from ep-city-3 reaches n1 -> n2 -> n3 -> skill-release-check
    const descendants = await reloaded.findProvenanceDescendants(["ep-city-3"]);
    expect(descendants).toEqual([
      "note-zero-vram",
      "note-reflex-abort",
      "note-audio-scrub",
      "skill-release-check",
    ]);

    // Cryptographic compartment shredding destroys key, bumps epoch, and removes payload
    const shred = await reloaded.shredCompartment("medical-vault");
    expect(shred.keyDestroyed).toBe(true);
    expect(shred.bumpedEpoch).toBe(2);
    expect(shred.purgedVaultEntries).toBe(1);
    expect(await reloaded.readCompartmentSecret("medical-vault", "med-secret-1")).toBeNull();
  });

  it("bridges verified MemoryStore records cleanly without importing untrusted/tainted entries", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-memos-bridge-"));
    tempDirs.push(root);
    const dataDir = join(root, "data");
    const enc = new EncryptedStore({ dataDir, passphrase: "bridge-test-passphrase" });

    const legacyMem = new MemoryStore(join(dataDir, "memory.json"), undefined, {
      encryptedStore: enc,
    });
    await legacyMem.load();
    await legacyMem.save({
      kind: "preference",
      text: "Owner prefers Neovim for TypeScript editing",
      subject: "owner",
      field: "editor",
      value: "Neovim",
      provenanceClass: "owner_direct",
    });
    await legacyMem.save({
      kind: "skill",
      text: "Run Vitest unit suite",
      points: ["npx vitest run"],
      provenanceClass: "owner_direct",
    });

    const memOs = new MemoryOsStore({ encryptedStore: enc });
    const synced = await memOs.syncFromMemoryStore(legacyMem);
    expect(synced.importedFacts).toBe(1);
    expect(synced.importedSkills).toBe(1);

    const facts = await memOs.queryBitemporal({ entity: "owner", attribute: "editor" });
    expect(facts[0]?.value).toBe("Neovim");
    const skills = await memOs.queryProceduralSkills("Vitest");
    expect(skills.length).toBe(1);
  });
});
