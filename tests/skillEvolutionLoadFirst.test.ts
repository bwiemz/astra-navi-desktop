import { randomBytes } from "node:crypto";
import { chmodSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  CompiledSkillStore,
  synthesizeSkillFromTrajectories,
  type ObservedTrajectory,
} from "../src/core/skillCompiler.ts";
import {
  generateSkillEvolutionKeyPair,
  SKILL_EVOLUTION_LEDGER_SEALED_FILE,
  SKILL_EVOLUTION_SIGNING_KEY_SEALED_FILE,
  SkillEvolutionAdmissionController,
  SkillEvolutionKeyUnreadableError,
  SkillEvolutionNotLoadedError,
  type AdmissionRequest,
} from "../src/core/skillEvolution.ts";
import { asideCopies, sealedRig } from "./helpers/sealedAside.ts";

/**
 * Her skill evolution starts with a fresh key and an empty ledger that are not hers. Until it
 * has read her files it saves and signs nothing, and a key it cannot read is refused rather
 * than replaced.
 */

const KEY_FILE = SKILL_EVOLUTION_SIGNING_KEY_SEALED_FILE;
const LEDGER_FILE = SKILL_EVOLUTION_LEDGER_SEALED_FILE;
const PLAIN_KEY = "skill-evolution-signing-key.json";
const PLAIN_LEDGER = "skill-evolution-ledger.json";

const pair = generateSkillEvolutionKeyPair("her-real-key");
const keyText = JSON.stringify(pair, null, 2);
const ledgerText = JSON.stringify({
  version: 1,
  autoSynthesisPaused: true,
  pauseReason: "his pause",
  generations: [],
  events: [],
});

function trajectory(run: number): ObservedTrajectory {
  return {
    taskKey: "weekly_report",
    title: "Weekly report",
    at: `2026-12-1${run}T10:00:00.000Z`,
    ownerConfirmed: true,
    provenanceClass: "owner_direct",
    steps: Array.from({ length: 5 }, (_, i) => ({
      tool: "read_file",
      args: { path: i === 0 ? `reports/sprint-${run}.md` : `reports/part-${i}.md` },
      ok: true,
      grantedCapabilities: ["fs.read.workspace"],
    })),
  };
}

function request(): AdmissionRequest {
  const made = synthesizeSkillFromTrajectories([trajectory(1), trajectory(2), trajectory(3)]);
  if (!made.ok) throw new Error(made.reason);
  return { skill: made.skill, harness: { cases: [] } };
}

function build(dir: string, enc?: EncryptedStore): SkillEvolutionAdmissionController {
  return new SkillEvolutionAdmissionController({
    store: new CompiledSkillStore(
      join(dir, "compiled-skills.json"),
      enc ? { encryptedStore: enc } : {},
    ),
    ledgerPath: join(dir, PLAIN_LEDGER),
    signingKeyPath: join(dir, PLAIN_KEY),
    ...(enc ? { encryptedStore: enc } : {}),
  });
}

const bytes = (dir: string, name: string): Buffer => readFileSync(join(dir, name));

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("skill evolution loads before it saves", () => {
  it("nothing is saved before load: resume, admit and rollback refuse and both files keep their bytes", async () => {
    const rig = await sealedRig();
    try {
      await rig.enc.writeEncrypted(KEY_FILE, keyText);
      await rig.enc.writeEncrypted(LEDGER_FILE, ledgerText);
      const keyBefore = bytes(rig.dir, KEY_FILE);
      const ledgerBefore = bytes(rig.dir, LEDGER_FILE);
      const controller = build(rig.dir, rig.enc);

      expect(() => controller.resumeAutoSynthesis()).toThrow(SkillEvolutionNotLoadedError);
      await expect(controller.admit(request())).rejects.toBeInstanceOf(
        SkillEvolutionNotLoadedError,
      );
      await expect(controller.rollback("x")).rejects.toBeInstanceOf(SkillEvolutionNotLoadedError);

      expect(bytes(rig.dir, KEY_FILE).equals(keyBefore)).toBe(true);
      expect(bytes(rig.dir, LEDGER_FILE).equals(ledgerBefore)).toBe(true);
      expect(asideCopies(rig.dir, KEY_FILE)).toEqual([]);
      expect(asideCopies(rig.dir, LEDGER_FILE)).toEqual([]);
    } finally {
      await rig.cleanup();
    }
  });

  it("after load, a save keeps the key she had", async () => {
    const rig = await sealedRig();
    try {
      await rig.enc.writeEncrypted(KEY_FILE, keyText);
      await rig.enc.writeEncrypted(LEDGER_FILE, ledgerText);
      const controller = build(rig.dir, rig.enc);
      await controller.load();
      controller.resumeAutoSynthesis();
      await controller.admit(request()).catch(() => undefined);
      const saved = JSON.parse(rig.enc.readEncryptedSync(KEY_FILE).toString("utf8")) as {
        keyId: string;
      };
      expect(saved.keyId).toBe("her-real-key");
      expect(controller.status().keyId).toBe("her-real-key");
    } finally {
      await rig.cleanup();
    }
  });

  it("loads at once share one read", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-load-first-"));
    try {
      const controller = build(dir);
      const a = controller.load();
      const b = controller.load();
      expect(a).toBe(b);
      await Promise.all([a, b]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a controller with no files saves without loading", () => {
    const controller = new SkillEvolutionAdmissionController({
      store: new CompiledSkillStore("/nonexistent/compiled-skills.json"),
    });
    expect(() => controller.resumeAutoSynthesis()).not.toThrow();
  });
});

describe("skill evolution refuses a key it cannot read", () => {
  const skip = process.platform === "win32" || process.getuid?.() === 0;

  it.skipIf(skip)("a key file it cannot read (EACCES) is refused, not replaced", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-load-first-"));
    const keyPath = join(dir, PLAIN_KEY);
    try {
      await writeFile(keyPath, keyText, { mode: 0o600 });
      chmodSync(keyPath, 0o000);
      const controller = build(dir);
      const refused = controller.load();
      await expect(refused).rejects.toBeInstanceOf(SkillEvolutionKeyUnreadableError);
      await expect(refused).rejects.toThrow(PLAIN_KEY);
      expect(controller.status().pauseReason).toContain(PLAIN_KEY);
      expect(() => controller.resumeAutoSynthesis()).toThrow(SkillEvolutionKeyUnreadableError);
    } finally {
      chmodSync(keyPath, 0o600);
      expect(readFileSync(keyPath, "utf8")).toBe(keyText);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a sealed key that will not decrypt is refused, not replaced", async () => {
    const rig = await sealedRig();
    try {
      const other = new EncryptedStore({ dataDir: rig.dir, key: randomBytes(32) });
      await other.writeEncrypted(KEY_FILE, keyText);
      const before = bytes(rig.dir, KEY_FILE);
      const controller = build(rig.dir, rig.enc);
      await expect(controller.load()).rejects.toBeInstanceOf(SkillEvolutionKeyUnreadableError);
      expect(() => controller.resumeAutoSynthesis()).toThrow(SkillEvolutionKeyUnreadableError);
      expect(bytes(rig.dir, KEY_FILE).equals(before)).toBe(true);
      expect(asideCopies(rig.dir, KEY_FILE)).toEqual([]);
    } finally {
      await rig.cleanup();
    }
  });

  it("when her ledger can't be read either, the pause names the key file", async () => {
    const rig = await sealedRig();
    try {
      const other = new EncryptedStore({ dataDir: rig.dir, key: randomBytes(32) });
      await other.writeEncrypted(KEY_FILE, keyText);
      await other.writeEncrypted(LEDGER_FILE, ledgerText);
      const controller = build(rig.dir, rig.enc);
      await expect(controller.load()).rejects.toBeInstanceOf(SkillEvolutionKeyUnreadableError);
      const status = controller.status();
      expect(status.autoSynthesisPaused).toBe(true);
      expect(status.pauseReason).toContain(KEY_FILE);
    } finally {
      await rig.cleanup();
    }
  });
});
