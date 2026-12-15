import { generateKeyPairSync } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  buildMissionLeaseRpcHandlers,
  MISSION_LEASE_FILENAME,
  MissionExecutorLeaseManager,
} from "../src/core/missionLease.ts";
import {
  CompiledSkillStore,
  synthesizeSkillFromTrajectories,
  type CompiledSkill,
  type ObservedTrajectory,
} from "../src/core/skillCompiler.ts";
import {
  generateSkillEvolutionKeyPair,
  SKILL_EVOLUTION_LEDGER_SEALED_FILE,
  SKILL_EVOLUTION_SIGNING_KEY_SEALED_FILE,
  SkillEvolutionAdmissionController,
  SkillEvolutionKeyUnreadableError,
  type AdmissionRequest,
} from "../src/core/skillEvolution.ts";
import { WorkflowRecorder } from "../src/core/workflowRecorder.ts";
import {
  WORKFLOW_SIGNING_KEY_FILE,
  WorkflowRunner,
  WorkflowSigningKeyUnreadableError,
} from "../src/core/workflowRunner.ts";
import {
  createEvolutionSdftController,
  type EvolutionSdftHandlerDeps,
} from "../src/daemon/handlers/evolutionSdftHandlers.ts";
import { asideCopies, expectKeptAsideOnce, sealedRig } from "./helpers/sealedAside.ts";

/**
 * Her signing keys and the mission lease are never started over by themselves. A key that
 * opens but cannot be read is refused, and no new key is made over it: a new one would lose
 * the old one and quietly stop everything it signed from verifying. The mission lease holds
 * the fencing epochs and the record of steps already run, so a lease she cannot read is refused
 * too. The skill-evolution ledger is set aside and starts paused, so a ledger she cannot read
 * never lifts a safety pause.
 */

type Rig = Awaited<ReturnType<typeof sealedRig>>;

let rig: Rig;
let warn: MockInstance<typeof console.warn>;
beforeEach(async () => {
  rig = await sealedRig();
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rig.cleanup();
});

function liveText(name: string): string {
  return rig.enc.readEncryptedSync(name).toString("utf8");
}
function bytesOf(path: string): Buffer {
  return readFileSync(path);
}
async function put(name: string, text: string): Promise<Buffer> {
  await rig.enc.writeEncrypted(name, text);
  return bytesOf(join(rig.dir, name));
}

// ---------- the skill-evolution signing key and ledger (skillEvolution.ts) ----------

const SKILL_KEY = SKILL_EVOLUTION_SIGNING_KEY_SEALED_FILE;
const LEDGER = SKILL_EVOLUTION_LEDGER_SEALED_FILE;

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

function cleanSkill(): CompiledSkill {
  const made = synthesizeSkillFromTrajectories([trajectory(1), trajectory(2), trajectory(3)]);
  if (!made.ok) throw new Error(made.reason);
  return made.skill;
}

/** A skill she read from outside text: refused at once, and the refusal is saved to the ledger. */
function taintedRequest(): AdmissionRequest {
  return {
    skill: { ...cleanSkill(), provenanceClass: "outside_tainted" },
    harness: { cases: [] },
    context: { readOutsideText: true, ownerConfirmed: false },
  };
}

/** A request he did not confirm: while synthesis is paused it is refused, and the refusal saved. */
function unconfirmedRequest(): AdmissionRequest {
  return { skill: cleanSkill(), harness: { cases: [] } };
}

function makeController(enc: Rig["enc"] | null, dir: string): SkillEvolutionAdmissionController {
  return new SkillEvolutionAdmissionController({
    store: new CompiledSkillStore(
      join(dir, "compiled-skills.json"),
      enc ? { encryptedStore: enc } : {},
    ),
    ledgerPath: join(dir, "skill-evolution-ledger.json"),
    signingKeyPath: join(dir, "skill-evolution-signing-key.json"),
    ...(enc ? { encryptedStore: enc } : {}),
  });
}

function ledgerText(version: number, paused: boolean, reason: string | null): string {
  return JSON.stringify({
    version,
    autoSynthesisPaused: paused,
    pauseReason: reason,
    publicKeyPem: "",
    keyId: "",
    generations: [],
    events: [],
  });
}

interface SavedLedger {
  version: number;
  autoSynthesisPaused: boolean;
  pauseReason: string | null;
}
function savedLedger(): SavedLedger {
  return JSON.parse(liveText(LEDGER)) as SavedLedger;
}

describe("skill evolution signing key that won't parse", () => {
  it.each([
    ["bad json", "{not json"],
    ["a field missing", JSON.stringify({ keyId: "k", publicKeyPem: "p", privateKeyPem: "q" })],
  ])(
    "skill evolution key: a key that opens but won't parse is refused, and no new key is made over it (%s)",
    async (_label, text) => {
      const original = await put(SKILL_KEY, text);
      const controller = makeController(rig.enc, rig.dir);

      const refused = controller.load();
      await expect(refused).rejects.toBeInstanceOf(SkillEvolutionKeyUnreadableError);
      await expect(refused).rejects.toThrow(`"${SKILL_KEY}"`);
      expect(bytesOf(join(rig.dir, SKILL_KEY)).equals(original)).toBe(true);

      // Each call that would save the ledger (and the key with it) or sign is refused the same way.
      await expect(controller.admit(taintedRequest())).rejects.toBeInstanceOf(
        SkillEvolutionKeyUnreadableError,
      );
      expect(() => controller.resumeAutoSynthesis()).toThrow(SkillEvolutionKeyUnreadableError);
      await expect(controller.rollback("weekly_report")).rejects.toBeInstanceOf(
        SkillEvolutionKeyUnreadableError,
      );

      expect(bytesOf(join(rig.dir, SKILL_KEY)).equals(original)).toBe(true);
      expect(asideCopies(rig.dir, SKILL_KEY)).toEqual([]);
      expect(existsSync(join(rig.dir, LEDGER))).toBe(false);
    },
  );

  it("skill evolution key: a refused key shows no key as hers", async () => {
    await put(SKILL_KEY, "{not json");
    const controller = makeController(rig.enc, rig.dir);
    await expect(controller.load()).rejects.toBeInstanceOf(SkillEvolutionKeyUnreadableError);
    // The fresh key made when the controller was built was never saved: it is not hers.
    expect(controller.status()).toMatchObject({ keyId: null, publicKeyFingerprintSha256: null });
    expect(controller.publicKeyPem).toBeNull();
  });

  it("skill evolution key: a refused key turns skill evolution off, and status says why", async () => {
    await put(SKILL_KEY, "{not json");
    const controller = makeController(rig.enc, rig.dir);
    await expect(controller.load()).rejects.toBeInstanceOf(SkillEvolutionKeyUnreadableError);
    expect(controller.isAutoSynthesisPaused).toBe(true);
    expect(controller.status().autoSynthesisPaused).toBe(true);
    expect(controller.status().pauseReason).toContain(SKILL_KEY);
    expect(existsSync(join(rig.dir, LEDGER))).toBe(false);
  });

  it("skill evolution key: an unreadable ledger beside a refused key is not said to be kept aside", async () => {
    await put(SKILL_KEY, "{not json");
    await put(LEDGER, "{not json");
    const controller = makeController(rig.enc, rig.dir);
    await expect(controller.load()).rejects.toBeInstanceOf(SkillEvolutionKeyUnreadableError);
    expect(controller.isAutoSynthesisPaused).toBe(true);
    expect(controller.currentPauseReason).not.toContain("kept aside");
    expect(asideCopies(rig.dir, LEDGER)).toEqual([]);
  });

  it("skill evolution key: a ledger beside a refused key is still read, so its pause holds", async () => {
    await put(SKILL_KEY, "{not json");
    await put(LEDGER, ledgerText(1, true, "Canary regression (earlier)"));
    const controller = makeController(rig.enc, rig.dir);
    await expect(controller.load()).rejects.toBeInstanceOf(SkillEvolutionKeyUnreadableError);
    expect(controller.isAutoSynthesisPaused).toBe(true);
    expect(controller.currentPauseReason).toBe("Canary regression (earlier)");
  });

  it("skill evolution key: a plain key file that won't parse is refused by its path", async () => {
    const dir = join(rig.dir, "plain");
    await mkdir(dir, { recursive: true });
    const keyPath = join(dir, "skill-evolution-signing-key.json");
    await writeFile(keyPath, "{not json");
    const original = bytesOf(keyPath);
    const controller = makeController(null, dir);

    await expect(controller.load()).rejects.toThrow(`"${keyPath}"`);
    expect(() => controller.resumeAutoSynthesis()).toThrow(SkillEvolutionKeyUnreadableError);
    expect(bytesOf(keyPath).equals(original)).toBe(true);
  });

  it("skill evolution key: an empty key file has nothing to lose, and a key is made as before", async () => {
    await put(SKILL_KEY, "");
    const controller = makeController(rig.enc, rig.dir);
    await controller.load();
    await controller.admit(taintedRequest());
    const saved = JSON.parse(liveText(SKILL_KEY)) as { publicKeyPem: string };
    expect(saved.publicKeyPem).toBe(controller.publicKeyPem);
  });

  it("skill evolution key: a key that parses is kept, never written over or set aside", async () => {
    const pair = generateSkillEvolutionKeyPair("kept-key");
    const original = await put(SKILL_KEY, JSON.stringify(pair, null, 2));
    const controller = makeController(rig.enc, rig.dir);
    await controller.load();
    expect(controller.publicKeyPem).toBe(pair.publicKeyPem);
    await controller.admit(taintedRequest());
    expect(bytesOf(join(rig.dir, SKILL_KEY)).equals(original)).toBe(true);
    expect(asideCopies(rig.dir, SKILL_KEY)).toEqual([]);
    expect((JSON.parse(liveText(LEDGER)) as { keyId: string }).keyId).toBe("kept-key");
  });
});

describe("skill evolution at her daemon's start, with a key that won't parse", () => {
  it("skill evolution key: her start goes on with skill evolution off, and one warning names the file", async () => {
    const original = await put(SKILL_KEY, "{not json");
    const store = new CompiledSkillStore(join(rig.dir, "compiled-skills.json"), {
      encryptedStore: rig.enc,
    });
    const deps = {
      dataPath: rig.dir,
      getEncryptedStore: () => rig.enc,
      getCompiledSkills: () => store,
    } as unknown as EvolutionSdftHandlerDeps;
    const evolution = createEvolutionSdftController(deps);

    await expect(evolution.initSkillEvolution()).resolves.toBeDefined();
    const named = warn.mock.calls.filter((args) =>
      args.some((arg) => typeof arg === "string" && arg.includes(`"${SKILL_KEY}"`)),
    );
    expect(named).toHaveLength(1);

    const controller = evolution.getSkillEvolutionController();
    expect(controller).not.toBeNull();
    expect(() => controller?.resumeAutoSynthesis()).toThrow(SkillEvolutionKeyUnreadableError);
    expect(bytesOf(join(rig.dir, SKILL_KEY)).equals(original)).toBe(true);
  });
});

describe("skill evolution ledger that won't parse", () => {
  it.each([
    ["bad json", "{not json"],
    ["generations not a list", '{"version":1,"generations":{}}'],
  ])(
    "skill evolution ledger: a ledger that opens but won't parse is kept aside, and synthesis starts paused (%s)",
    async (_label, text) => {
      const original = await put(LEDGER, text);
      const controller = makeController(rig.enc, rig.dir);
      await controller.load();
      expect(controller.isAutoSynthesisPaused).toBe(true);
      expect(controller.currentPauseReason).toMatch(/could not be read, so it was kept aside/);

      await controller.admit(unconfirmedRequest());
      expectKeptAsideOnce(rig.dir, LEDGER, original);
      expect(savedLedger().autoSynthesisPaused).toBe(true);
      await controller.admit(unconfirmedRequest());
      expectKeptAsideOnce(rig.dir, LEDGER, original);
      expect(savedLedger().autoSynthesisPaused).toBe(true);
      expect(controller.isAutoSynthesisPaused).toBe(true);
    },
  );

  it("skill evolution ledger: bad json keeps its warning", async () => {
    await put(LEDGER, "{not json");
    const controller = makeController(rig.enc, rig.dir);
    await controller.load();
    expect(controller.isAutoSynthesisPaused).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      "[skillEvolution] could not load evolution ledger:",
      expect.any(SyntaxError),
    );
  });

  it("skill evolution ledger: a newer version is kept aside, not read as hers, and synthesis starts paused", async () => {
    const original = await put(LEDGER, ledgerText(2, false, null));
    const controller = makeController(rig.enc, rig.dir);
    await controller.load();
    expect(controller.isAutoSynthesisPaused).toBe(true);

    await controller.admit(unconfirmedRequest());
    expectKeptAsideOnce(rig.dir, LEDGER, original);
    expect(savedLedger()).toMatchObject({ version: 1, autoSynthesisPaused: true });
    await controller.admit(unconfirmedRequest());
    expectKeptAsideOnce(rig.dir, LEDGER, original);
  });

  it("skill evolution ledger: a ledger that won't open starts paused, and is kept aside at the next save", async () => {
    await put(LEDGER, ledgerText(1, false, null));
    const damaged = bytesOf(join(rig.dir, LEDGER));
    damaged[damaged.length - 1] = (damaged[damaged.length - 1] ?? 0) ^ 0xff;
    await writeFile(join(rig.dir, LEDGER), damaged);

    const controller = makeController(rig.enc, rig.dir);
    await controller.load();
    expect(controller.isAutoSynthesisPaused).toBe(true);
    expect(controller.currentPauseReason).toMatch(/could not be read, so it was kept aside/);

    await controller.admit(unconfirmedRequest());
    expectKeptAsideOnce(rig.dir, LEDGER, damaged);
    expect(savedLedger().autoSynthesisPaused).toBe(true);
    await controller.admit(unconfirmedRequest());
    expectKeptAsideOnce(rig.dir, LEDGER, damaged);
  });

  it("skill evolution ledger: a missing ledger starts unpaused, as before", async () => {
    const controller = makeController(rig.enc, rig.dir);
    await controller.load();
    expect(controller.isAutoSynthesisPaused).toBe(false);
    expect(controller.currentPauseReason).toBeNull();
  });

  it("skill evolution ledger: a plain ledger that won't parse starts paused too, and is not said to be kept aside", async () => {
    const dir = join(rig.dir, "plain");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "skill-evolution-ledger.json"), "{not json");
    const controller = makeController(null, dir);
    await controller.load();
    expect(controller.isAutoSynthesisPaused).toBe(true);
    expect(controller.currentPauseReason).toMatch(/could not be read/);
    expect(controller.currentPauseReason).not.toMatch(/kept aside/);
  });

  it("skill evolution ledger: a plain ledger that cannot be read starts paused", async () => {
    const dir = join(rig.dir, "plain");
    // A folder where the ledger file should be: reading it fails, and not because it is missing.
    await mkdir(join(dir, "skill-evolution-ledger.json"), { recursive: true });
    const controller = makeController(null, dir);
    await controller.load();
    expect(controller.isAutoSynthesisPaused).toBe(true);
    expect(controller.currentPauseReason).not.toMatch(/kept aside/);
  });

  it("skill evolution ledger: a ledger that parses is never set aside, and its pause reads as saved", async () => {
    await put(LEDGER, ledgerText(1, true, "Canary regression (earlier)"));
    const controller = makeController(rig.enc, rig.dir);
    await controller.load();
    expect(controller.isAutoSynthesisPaused).toBe(true);
    expect(controller.currentPauseReason).toBe("Canary regression (earlier)");

    await controller.admit(unconfirmedRequest());
    expect(asideCopies(rig.dir, LEDGER)).toEqual([]);
    expect(savedLedger()).toMatchObject({
      version: 1,
      autoSynthesisPaused: true,
      pauseReason: "Canary regression (earlier)",
    });
    const warned = warn.mock.calls.filter((args) =>
      args.some((arg) => typeof arg === "string" && arg.includes("skillEvolution")),
    );
    expect(warned).toEqual([]);
  });

  it("skill evolution ledger: an unpaused ledger that parses stays unpaused", async () => {
    await put(LEDGER, ledgerText(1, false, null));
    const controller = makeController(rig.enc, rig.dir);
    await controller.load();
    expect(controller.isAutoSynthesisPaused).toBe(false);
    expect(controller.currentPauseReason).toBeNull();
  });
});

// ---------- the workflow signing key (workflowRunner.ts) ----------

const WORKFLOW_KEY = WORKFLOW_SIGNING_KEY_FILE;

/** A runner over a recorder holding one saved workflow, and that workflow's id. */
async function runnerWithWorkflow(
  dataDir: string,
  enc: Rig["enc"] | null,
): Promise<{ runner: WorkflowRunner; id: string }> {
  const recorder = new WorkflowRecorder({ dataDir, encryptedStore: enc });
  await recorder.startRecording({ name: "Morning report" });
  await recorder.recordStep({
    id: "read",
    tier: "os_api",
    tool: "read_file",
    args: { path: join(rig.dir, "report.txt") },
  });
  const spec = await recorder.stopRecording();
  await recorder.save(spec);
  const runner = new WorkflowRunner({
    dataDir,
    encryptedStore: enc,
    workspaceDir: join(rig.dir, "workspace"),
    recorder,
  });
  return { runner, id: spec.id };
}

describe("workflow signing key that won't parse", () => {
  it.each([
    ["bad json", "{not json"],
    ["the private key missing", JSON.stringify({ publicKeyPem: "p" })],
    ["a key that is not text", JSON.stringify({ publicKeyPem: "p", privateKeyPem: 7 })],
  ])(
    "workflow key: a key that opens but won't parse is refused, and no new key is made over it (%s)",
    async (_label, text) => {
      const original = await put(WORKFLOW_KEY, text);
      const { runner, id } = await runnerWithWorkflow(rig.dir, rig.enc);

      const refused = runner.exportWorkflow(id);
      await expect(refused).rejects.toBeInstanceOf(WorkflowSigningKeyUnreadableError);
      await expect(refused).rejects.toThrow(`"${WORKFLOW_KEY}"`);
      expect(bytesOf(join(rig.dir, WORKFLOW_KEY)).equals(original)).toBe(true);

      // Nothing was kept from the refusal: the next export reads the file again and is refused again.
      await expect(runner.exportWorkflow(id)).rejects.toBeInstanceOf(
        WorkflowSigningKeyUnreadableError,
      );
      expect(bytesOf(join(rig.dir, WORKFLOW_KEY)).equals(original)).toBe(true);
      expect(asideCopies(rig.dir, WORKFLOW_KEY)).toEqual([]);
    },
  );

  it("workflow key: a plain key file that won't parse is refused by its path", async () => {
    const dataDir = join(rig.dir, "plain");
    const keyPath = join(dataDir, "workflows", ".signing-key.json");
    await mkdir(join(dataDir, "workflows"), { recursive: true });
    await writeFile(keyPath, "{not json");
    const original = bytesOf(keyPath);
    const { runner, id } = await runnerWithWorkflow(dataDir, null);

    await expect(runner.exportWorkflow(id)).rejects.toThrow(`"${keyPath}"`);
    await expect(runner.exportWorkflow(id)).rejects.toBeInstanceOf(
      WorkflowSigningKeyUnreadableError,
    );
    expect(bytesOf(keyPath).equals(original)).toBe(true);
  });

  it("workflow key: a key that parses signs the export, and is never written over or set aside", async () => {
    const pair = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const original = await put(
      WORKFLOW_KEY,
      JSON.stringify({ publicKeyPem: pair.publicKey, privateKeyPem: pair.privateKey }),
    );
    const { runner, id } = await runnerWithWorkflow(rig.dir, rig.enc);
    const bundle = JSON.parse(await runner.exportWorkflow(id)) as { signerPublicKeyPem: string };
    expect(bundle.signerPublicKeyPem).toBe(pair.publicKey);
    expect(bytesOf(join(rig.dir, WORKFLOW_KEY)).equals(original)).toBe(true);
    expect(asideCopies(rig.dir, WORKFLOW_KEY)).toEqual([]);
  });

  it("workflow key: an empty key file has nothing to lose, and a key is made as before", async () => {
    await put(WORKFLOW_KEY, "");
    const { runner, id } = await runnerWithWorkflow(rig.dir, rig.enc);
    const bundle = JSON.parse(await runner.exportWorkflow(id)) as { signerPublicKeyPem: string };
    const saved = JSON.parse(liveText(WORKFLOW_KEY)) as { publicKeyPem: string };
    expect(saved.publicKeyPem).toBe(bundle.signerPublicKeyPem);
  });

  it("workflow key: with no key yet, one is made and saved as before", async () => {
    const { runner, id } = await runnerWithWorkflow(rig.dir, rig.enc);
    const bundle = JSON.parse(await runner.exportWorkflow(id)) as { signerPublicKeyPem: string };
    const saved = JSON.parse(liveText(WORKFLOW_KEY)) as { publicKeyPem: string };
    expect(saved.publicKeyPem).toBe(bundle.signerPublicKeyPem);
  });
});

// ---------- the mission lease (missionLease.ts) ----------

describe("mission lease that won't parse", () => {
  const NAME = MISSION_LEASE_FILENAME;
  const keys = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const make = (options: { filePath?: string } = {}): MissionExecutorLeaseManager =>
    new MissionExecutorLeaseManager({
      nodeId: "pc-1",
      privateKeyPem: keys.privateKey,
      publicKeyPem: keys.publicKey,
      ...(options.filePath ? { filePath: options.filePath } : { encryptedStore: rig.enc }),
    });
  /** Acquires through the RPC wrapper, which loads the lease state first. */
  const acquireThroughRpc = async (
    manager: MissionExecutorLeaseManager,
    missionId: string,
  ): Promise<unknown> => {
    const acquire = buildMissionLeaseRpcHandlers(() => manager)["missionLease.acquire"];
    if (!acquire) throw new Error("missionLease.acquire is not offered");
    return await acquire({ missionId, checkpointSeq: 0 });
  };
  /** A lease file as the manager wrote it, with its version changed. */
  const written = async (version: number): Promise<string> => {
    const first = make();
    await first.ensureLoaded();
    await first.acquireLease("mission-1", 0);
    await first.flush();
    const doc = JSON.parse(liveText(NAME)) as { version: number };
    doc.version = version;
    return JSON.stringify(doc);
  };

  it.each([
    ["leases not a list", '{"version":1,"leases":"nope"}'],
    ["a fencing epoch below zero", '{"version":1,"maxSeenEpochs":{"mission-1":-1}}'],
  ])(
    "mission lease: a lease file that opens but won't parse is refused, and never written over (%s)",
    async (_label, text) => {
      const original = await put(NAME, text);
      const manager = make();
      await expect(manager.ensureLoaded()).rejects.toThrow(`"${NAME}"`);
      expect(bytesOf(join(rig.dir, NAME)).equals(original)).toBe(true);

      await expect(acquireThroughRpc(manager, "mission-2")).rejects.toThrow(`"${NAME}"`);
      await manager.flush();
      expect(bytesOf(join(rig.dir, NAME)).equals(original)).toBe(true);
      expect(asideCopies(rig.dir, NAME)).toEqual([]);
    },
  );

  it("mission lease: a newer version is refused, not read as empty", async () => {
    const original = await put(NAME, await written(2));
    const manager = make();
    await expect(manager.ensureLoaded()).rejects.toThrow(`"${NAME}"`);
    await expect(acquireThroughRpc(manager, "mission-1")).rejects.toThrow(`"${NAME}"`);
    await manager.flush();
    expect(bytesOf(join(rig.dir, NAME)).equals(original)).toBe(true);
  });

  it("mission lease: a plain lease file that won't parse is refused by its path", async () => {
    const filePath = join(rig.dir, "plain", "mission-lease.json");
    await mkdir(join(rig.dir, "plain"), { recursive: true });
    await writeFile(filePath, '{"version":1,"leases":"nope"}');
    const original = bytesOf(filePath);
    const manager = make({ filePath });
    await expect(manager.ensureLoaded()).rejects.toThrow(`"${filePath}"`);
    await expect(acquireThroughRpc(manager, "mission-2")).rejects.toThrow(`"${filePath}"`);
    await manager.flush();
    expect(bytesOf(filePath).equals(original)).toBe(true);
  });

  it("mission lease: bad json is refused as before", async () => {
    const original = await put(NAME, "{not json");
    const manager = make();
    await expect(manager.ensureLoaded()).rejects.toThrow();
    await expect(acquireThroughRpc(manager, "mission-2")).rejects.toThrow();
    await manager.flush();
    expect(bytesOf(join(rig.dir, NAME)).equals(original)).toBe(true);
  });

  it("mission lease: a lease file that parses is read, and its fencing epoch goes on from where it was", async () => {
    await put(NAME, await written(1));
    const manager = make();
    await manager.ensureLoaded();
    expect(manager.getLease("mission-1")?.epoch).toBe(1);
    await acquireThroughRpc(manager, "mission-1");
    await manager.flush();
    expect(manager.getLease("mission-1")?.epoch).toBe(2);
    expect(asideCopies(rig.dir, NAME)).toEqual([]);
    const saved = JSON.parse(liveText(NAME)) as { maxSeenEpochs: Record<string, number> };
    expect(saved.maxSeenEpochs["mission-1"]).toBe(2);
  });
});
