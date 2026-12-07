import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { existsSync } from "node:fs";
import type * as NodeFs from "node:fs";
import type * as NodeFsPromises from "node:fs/promises";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HardwareProfile } from "../src/core/hardwareTuner.ts";
import type { ObservedTrajectory } from "../src/core/skillCompiler.ts";
import { plantDecoyLink } from "./helpers/decoyLink.ts";
import { expectMode } from "./helpers/posixModes.ts";
import { refuseRenamesOnto, renameRefusals, stopRefusingRenames } from "./helpers/refusedRename.ts";

/**
 * Her settings and the state she keeps beside them, where there is no store of hers to seal
 * them in, are plain files of their own. Each was written to a temporary file and renamed over
 * the file once: on a Windows PC that rename is refused while anything has the file open (a
 * virus scan, the search indexer, a reader polling it), and the save was lost ("could not save
 * the conversation: EPERM ... rename history.json.<hex>.tmp -> history.json"). Some wrote to a
 * fixed `.tmp` name, through a link planted there. Each is written as her other durable files
 * are now: the refused rename is tried again, and the temporary name is new and never a link.
 */

vi.mock("node:fs/promises", async (importOriginal) => {
  const { withRefusedRenames } = await import("./helpers/refusedRename.ts");
  return withRefusedRenames(await importOriginal<typeof NodeFsPromises>());
});
vi.mock("node:fs", async (importOriginal) => {
  const { withRefusedRenamesSync } = await import("./helpers/refusedRename.ts");
  return withRefusedRenamesSync(await importOriginal<typeof NodeFs>());
});

const { A2aTransport, readSealedNoncesSync } = await import("../src/core/a2aTransport.ts");
const { ConfigStore } = await import("../src/core/config.ts");
const { EncryptedStore } = await import("../src/core/encryptedStore.ts");
const { ExclusionPolicy } = await import("../src/core/exclusionPolicy.ts");
const { benchmarkFirstLaunchHardware } = await import("../src/core/hardwareTuner.ts");
const { McpLockfileStore } = await import("../src/core/mcpLockfile.ts");
const { OfflineCoordinator } = await import("../src/core/offlineCoordinator.ts");
const { TOOLS } = await import("../src/core/permissions.ts");
const { canonicalJsonBytes } = await import("../src/core/pluginSdk.ts");
const { StartupGuard } = await import("../src/core/safeMode.ts");
const { SealedDocument } = await import("../src/core/sealedFile.ts");
const { generateSelfSignedCertPem } = await import("../src/core/selfSignedCert.ts");
const { CompiledSkillStore, synthesizeSkillFromTrajectories } =
  await import("../src/core/skillCompiler.ts");
const { loadOrCreateUserSyncIdentity, saveUserSyncIdentity } =
  await import("../src/core/sync/memorySyncBridge.ts");

const GIB = 1024 ** 3;
const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "astra-plain-settings-"));
});

afterEach(async () => {
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
  stopRefusingRenames();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

/** From here on she runs on Windows, and refuses the next rename onto `target` once. */
function windowsHoldsOnce(target: RegExp): void {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  refuseRenamesOnto(target, 1);
}

/** The refused rename was tried again, not given up on. */
function refusedOnceAndWaitedOut(): void {
  expect(renameRefusals()).toEqual({ left: 0, refused: 1 });
}

async function readJson<T>(file: string): Promise<T> {
  return JSON.parse(await readFile(file, "utf8")) as T;
}

/** A tool approved for an MCP server: what its lockfile pins. */
const READ_FILE_TOOL = { name: "read_file", description: "Reads a file." };

/** The hardware a probe reports, so that nothing is measured on this machine. */
function probedHardware(): Promise<HardwareProfile> {
  return Promise.resolve({
    gpuName: "RTX 4070",
    totalVramBytes: 12 * GIB,
    freeVramBytes: 11 * GIB,
    systemRamBytes: 32 * GIB,
    cpuThreads: 16,
    activeGameOrRender: false,
    memoryBandwidthGbps: 504,
    pcieBandwidthGbps: 31.5,
  });
}

/** Three verified runs of the same task: enough for a skill to be proposed. */
function threeRuns(): ObservedTrajectory[] {
  return ["2026-11-20", "2026-11-21", "2026-11-22"].map((day, i): ObservedTrajectory => ({
    taskKey: "list_notes",
    title: "List the notes folder",
    at: `${day}T10:00:00.000Z`,
    steps: [
      {
        tool: TOOLS.readFile,
        args: { path: `notes/day${i + 1}.txt` },
        ok: true,
        grantedCapabilities: ["fs.read.workspace"],
      },
      {
        tool: TOOLS.runCommand,
        args: { command: "ls -la notes" },
        ok: true,
        grantedCapabilities: ["shell.readonly"],
      },
    ],
  }));
}

/** Proposes one skill to a store kept in `file`; resolves once it is saved. */
async function proposeOneSkill(file: string): Promise<void> {
  const out = synthesizeSkillFromTrajectories(threeRuns());
  if (!out.ok) throw new Error("No skill was synthesized from the runs.");
  const store = new CompiledSkillStore(file, { now: () => new Date("2026-11-22T12:00:00Z") });
  await store.propose(out.skill);
}

/** Has a peer's transport take one signed message, which keeps its nonce; then closes it. */
async function takeOneMessage(nonceStorePath: string): Promise<void> {
  const keys = (): { publicKey: string; privateKey: string } =>
    generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
  const alice = keys();
  const bob = keys();
  const cert = generateSelfSignedCertPem({
    commonName: "bob-nonce",
    ipAddresses: ["127.0.0.1"],
    days: 2,
  });
  const at = 1_700_000_000_000;
  const transport = new A2aTransport({
    nodeId: "bob",
    bearerToken: "astra_tok_nonce_bob_1234",
    tls: { keyPem: cert.keyPem, certPem: cert.certPem, caPem: cert.certPem },
    trustedPeers: { alice: alice.publicKey },
    privateKeyPem: bob.privateKey,
    publicKeyPem: bob.publicKey,
    nonceStorePath,
    maxSkewMs: 10_000,
    now: () => at,
  });
  const unsigned = {
    senderId: "alice",
    targetPeerId: "bob",
    skillId: "meeting.schedule",
    payload: { slot: "14:00Z" },
    issuedAtMs: at,
    nonce: "kept-nonce-001",
  };
  const signature = sign(null, canonicalJsonBytes(unsigned), alice.privateKey).toString("base64");
  expect((await transport.handleEnvelope({ ...unsigned, signature })).status).toBe(200);
  // Waits for the nonces to be written.
  await transport.close();
}

describe("her settings and state, kept in plain files of their own", () => {
  describe("are saved though Windows refuses the rename for a moment", () => {
    it("ConfigStore.update: the settings (config.json)", async () => {
      const file = join(dir, "config.json");
      const store = new ConfigStore(file);
      await store.load();
      windowsHoldsOnce(/config\.json$/);

      await store.update({ handsOff: true });

      refusedOnceAndWaitedOut();
      expect((await readJson<{ handsOff: boolean }>(file)).handsOff).toBe(true);
      await expectMode(file, 0o600);
    });

    it("StartupGuard.recordBootStart: the startup state (startup-state.json)", async () => {
      const guard = new StartupGuard(dir);
      windowsHoldsOnce(/startup-state\.json$/);

      await guard.recordBootStart();

      refusedOnceAndWaitedOut();
      const saved = await readJson<{ consecutiveCrashes: number }>(guard.file);
      expect(saved.consecutiveCrashes).toBe(1);
      await expectMode(guard.file, 0o600);
    });

    it("OfflineCoordinator: the outbox of deferred jobs", async () => {
      const file = join(dir, "offline-outbox.json");
      const offline = new OfflineCoordinator({ outboxFile: file });
      windowsHoldsOnce(/offline-outbox\.json$/);

      await offline.enqueueDeferredJob({ kind: "web_request", payload: { query: "weather" } });

      refusedOnceAndWaitedOut();
      expect(await readJson<unknown[]>(file)).toHaveLength(1);
      await expectMode(file, 0o600);
    });

    it("CompiledSkillStore: the compiled skills", async () => {
      const file = join(dir, "compiled-skills.json");
      const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      windowsHoldsOnce(/compiled-skills\.json$/);

      await proposeOneSkill(file);

      refusedOnceAndWaitedOut();
      expect(warned).not.toHaveBeenCalledWith(
        "[skillCompiler] failed to save skills:",
        expect.anything(),
      );
      expect((await readJson<{ skills: unknown[] }>(file)).skills).toHaveLength(1);
      await expectMode(file, 0o600);
    });

    it("benchmarkFirstLaunchHardware: the hardware cache", async () => {
      const file = join(dir, "hardware-profile.json");
      windowsHoldsOnce(/hardware-profile\.json$/);

      await benchmarkFirstLaunchHardware(file, { force: true, probe: probedHardware });

      refusedOnceAndWaitedOut();
      expect((await readJson<{ version: number }>(file)).version).toBe(1);
      await expectMode(file, 0o600);
    });

    it("McpLockfileStore.save: the MCP tools lockfile", async () => {
      const file = join(dir, "mcp-tools.lock.json");
      const store = new McpLockfileStore({ filePath: file });
      windowsHoldsOnce(/mcp-tools\.lock\.json$/);

      await store.approveServerTools("files", [READ_FILE_TOOL]);

      refusedOnceAndWaitedOut();
      const saved = await readJson<{ servers: Record<string, unknown> }>(file);
      expect(Object.keys(saved.servers)).toEqual(["files"]);
      await expectMode(file, 0o600);
    });

    it("SealedDocument.write without a store: the conversation (history.json)", async () => {
      const file = join(dir, "history.json");
      const doc = new SealedDocument(file);
      windowsHoldsOnce(/history\.json$/);

      await doc.write('[{"said":"Good morning."}]\n');

      refusedOnceAndWaitedOut();
      expect(await readFile(file, "utf8")).toBe('[{"said":"Good morning."}]\n');
      await expectMode(file, 0o600);
    });

    it("A2aTransport: the replay nonces (a2a-nonces.json)", async () => {
      const file = join(dir, "a2a-nonces.json");
      windowsHoldsOnce(/a2a-nonces\.json$/);

      await takeOneMessage(file);

      refusedOnceAndWaitedOut();
      expect(Object.keys(await readJson<Record<string, number>>(file))).toEqual([
        "alice:kept-nonce-001",
      ]);
      await expectMode(file, 0o600);
    });

    it("ExclusionPolicy.addRule, saving without waiting: the exclusions (exclusions.json)", async () => {
      const policy = new ExclusionPolicy({ dataDir: dir, home: dir, workspace: dir });
      windowsHoldsOnce(/exclusions\.json$/);

      policy.addRule({ id: "excl-vault", apps: ["keepassxc"] });

      refusedOnceAndWaitedOut();
      const file = join(dir, "exclusions.json");
      const saved = await readJson<{ rules: { id: string }[] }>(file);
      expect(saved.rules.map((r) => r.id)).toEqual(["excl-vault"]);
      await expectMode(file, 0o600);
    });

    it("loadOrCreateUserSyncIdentity and saveUserSyncIdentity, saving without waiting: the sync identity", async () => {
      const file = join(dir, "sync-identity.json");
      windowsHoldsOnce(/sync-identity\.json$/);

      const identity = loadOrCreateUserSyncIdentity(undefined, dir);

      refusedOnceAndWaitedOut();
      expect((await readJson<{ nodeId: string }>(file)).nodeId).toBe(identity.nodeId);
      await expectMode(file, 0o600);

      refuseRenamesOnto(/sync-identity\.json$/, 1);
      saveUserSyncIdentity({ ...identity, createdAt: "2026-12-06T10:00:00.000Z" }, dir);

      refusedOnceAndWaitedOut();
      expect((await readJson<{ createdAt: string }>(file)).createdAt).toBe(
        "2026-12-06T10:00:00.000Z",
      );
    });
  });

  describe("are never written through a link at the fixed temporary name they once used", () => {
    it("OfflineCoordinator: the outbox of deferred jobs", async () => {
      const file = join(dir, "offline-outbox.json");
      const { untouched } = await plantDecoyLink(`${file}.tmp`, dir);

      const offline = new OfflineCoordinator({ outboxFile: file });
      await offline.enqueueDeferredJob({ kind: "web_request", payload: { query: "weather" } });

      expect(await untouched()).toBe(true);
      expect(await readJson<unknown[]>(file)).toHaveLength(1);
    });

    it("CompiledSkillStore: the compiled skills", async () => {
      const file = join(dir, "compiled-skills.json");
      const { untouched } = await plantDecoyLink(`${file}.tmp`, dir);

      await proposeOneSkill(file);

      expect(await untouched()).toBe(true);
      expect((await readJson<{ skills: unknown[] }>(file)).skills).toHaveLength(1);
    });

    it("benchmarkFirstLaunchHardware: the hardware cache", async () => {
      const file = join(dir, "hardware-profile.json");
      const { untouched } = await plantDecoyLink(`${file}.tmp`, dir);

      await benchmarkFirstLaunchHardware(file, { force: true, probe: probedHardware });

      expect(await untouched()).toBe(true);
      expect((await readJson<{ version: number }>(file)).version).toBe(1);
    });

    it("McpLockfileStore.save: the MCP tools lockfile", async () => {
      const file = join(dir, "mcp-tools.lock.json");
      const { untouched } = await plantDecoyLink(`${file}.tmp`, dir);

      const store = new McpLockfileStore({ filePath: file });
      await store.approveServerTools("files", [READ_FILE_TOOL]);

      expect(await untouched()).toBe(true);
      const saved = await readJson<{ servers: Record<string, unknown> }>(file);
      expect(Object.keys(saved.servers)).toEqual(["files"]);
    });
  });

  describe("leave no copy a crash cut short in the middle of a save, once her data is sealed", () => {
    /** What a crash between writing and renaming now leaves beside a file: `<file>.<16 hex>.tmp`. */
    async function cutShortBeside(file: string): Promise<string> {
      const left = `${file}.0123456789abcdef.tmp`;
      await writeFile(left, "CanaryCutShort", { mode: 0o600 });
      return left;
    }

    const sealedHere = (): InstanceType<typeof EncryptedStore> =>
      new EncryptedStore({ dataDir: dir, key: randomBytes(32) });

    it("SealedDocument: the conversation (history.json)", async () => {
      const file = join(dir, "history.json");
      const left = await cutShortBeside(file);

      await new SealedDocument(file, sealedHere()).write("[]\n");

      expect(existsSync(left)).toBe(false);
    });

    it("ExclusionPolicy: the exclusions (exclusions.json)", async () => {
      const left = await cutShortBeside(join(dir, "exclusions.json"));

      const policy = new ExclusionPolicy({
        dataDir: dir,
        home: dir,
        workspace: dir,
        encryptedStore: sealedHere(),
      });
      policy.addRule({ id: "excl-vault", apps: ["keepassxc"] });

      expect(existsSync(left)).toBe(false);
    });

    it("readSealedNoncesSync: the replay nonces (a2a-nonces.json)", async () => {
      const file = join(dir, "a2a-nonces.json");
      const left = await cutShortBeside(file);

      readSealedNoncesSync(sealedHere(), file);

      expect(existsSync(left)).toBe(false);
    });
  });
});
