import type * as NodeCrypto from "node:crypto";
import type * as NodeFs from "node:fs";
import type * as NodeFsPromises from "node:fs/promises";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KeyringSecretBackend } from "../src/core/encryptedStore.ts";
import type { Station as StationType, StationDeps } from "../src/core/station.ts";
import { plantDecoyLink } from "./helpers/decoyLink.ts";
import { refuseRenamesOnto, renameRefusals, stopRefusingRenames } from "./helpers/refusedRename.ts";

/**
 * Her keys, certificates and undo, where each was saved as a plain file: written to a name
 * beside it and renamed over it once. On a Windows PC that rename is refused for a moment while
 * anything has the file open (a reader, a virus scan, the indexer), and the save was lost; and
 * a fixed temporary name (`.tmp`, `<pid>.new`, openssl's `.new`) was written through a link put
 * there. Each is saved as her other durable files are now: a new name never written through a
 * link, flushed, and a refused rename tried again.
 */

const hooks = vi.hoisted(() => ({
  /** Hard links are refused, as on a drive without them (FAT, some network shares). */
  noHardLinks: false,
  /** While set, every `randomUUID` gives this: a temporary name made from one is known. */
  uuid: null as string | null,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const { withRefusedRenames } = await import("./helpers/refusedRename.ts");
  return withRefusedRenames(await importOriginal<typeof NodeFsPromises>());
});
vi.mock("node:fs", async (importOriginal) => {
  const { withRefusedRenamesSync } = await import("./helpers/refusedRename.ts");
  const actual = await importOriginal<typeof NodeFs>();
  return {
    ...withRefusedRenamesSync(actual),
    linkSync: (...args: Parameters<typeof actual.linkSync>): void => {
      if (hooks.noHardLinks) {
        // What a drive without hard links says: a code of the drive's own on Windows, EPERM on
        // Linux's vfat (as in tests/contentKeyNoHardLinks.test.ts).
        const code = process.platform === "win32" ? "ENOTSUP" : "EPERM";
        throw Object.assign(new Error(`${code}: no hard links on this drive, link`), { code });
      }
      actual.linkSync(...args);
    },
  };
});
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeCrypto>();
  return {
    ...actual,
    randomUUID: (...args: Parameters<typeof actual.randomUUID>): string =>
      hooks.uuid ?? actual.randomUUID(...args),
  };
});

const { WorkflowRecorder } = await import("../src/core/workflowRecorder.ts");
const { WorkflowRunner } = await import("../src/core/workflowRunner.ts");
const { writeSelfSignedCertFiles } = await import("../src/core/selfSignedCert.ts");
const { Station } = await import("../src/core/station.ts");
const { EncryptedStore } = await import("../src/core/encryptedStore.ts");
const { keyedDigest } = await import("../src/core/sealedColumns.ts");
const { SnapshotUndoManager } = await import("../src/core/snapshotUndo.ts");
const { WorkshopSubscriptionStore } = await import("../src/core/workshop.ts");

/** The platform these tests really run on: modes are only read where there are POSIX ones. */
const POSIX_MODES = process.platform !== "win32";
const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
const PROBE = { platform: "linux" as const, safeStorageAvailable: true, hasSecretService: true };

let dir = "";
const stations: StationType[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "astra-plain-keys-"));
});

afterEach(async () => {
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
  stopRefusingRenames();
  hooks.noHardLinks = false;
  hooks.uuid = null;
  for (const station of stations.splice(0)) await station.stop();
  await rm(dir, { recursive: true, force: true });
});

const onWindows = (): void => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
};

async function modeOf(path: string): Promise<number> {
  return (await stat(path)).mode & 0o777;
}

function memoryKeyring(): KeyringSecretBackend {
  const map = new Map<string, Buffer>();
  return {
    getSecret: (id) => {
      const v = map.get(id);
      return v ? Buffer.from(v) : null;
    },
    setSecret: (id, secret) => {
      map.set(id, Buffer.from(secret));
    },
  };
}

// ---------- the workflow signing key (workflowRunner.ts) ----------

/** Exports a workflow with no signing key yet, which makes one and saves it in `dataDir`. */
async function exportMakingTheKey(dataDir: string): Promise<string> {
  const recorder = new WorkflowRecorder({ dataDir });
  await recorder.startRecording({ name: "Morning report" });
  await recorder.recordStep({
    id: "read",
    tier: "os_api",
    tool: "read_file",
    args: { path: join(dir, "report.txt") },
  });
  const spec = await recorder.stopRecording();
  await recorder.save(spec);
  const runner = new WorkflowRunner({ dataDir, workspaceDir: dir, recorder });
  return runner.exportWorkflow(spec.id);
}

describe("the workflow signing key, kept as a plain file", () => {
  it("is saved though Windows refuses its rename for a moment", async () => {
    const dataDir = join(dir, "data");
    const keyPath = join(dataDir, "workflows", ".signing-key.json");
    onWindows();
    refuseRenamesOnto(/\.signing-key\.json$/, 1);

    const bundle = JSON.parse(await exportMakingTheKey(dataDir)) as { signerPublicKeyPem: string };

    expect(renameRefusals().refused).toBe(1);
    const saved = JSON.parse(await readFile(keyPath, "utf8")) as { publicKeyPem: string };
    expect(saved.publicKeyPem).toBe(bundle.signerPublicKeyPem);
    if (POSIX_MODES) expect(await modeOf(keyPath)).toBe(0o600);
  });

  it("is never written through a link at the `.tmp` name it once used", async () => {
    const dataDir = join(dir, "data");
    const keyPath = join(dataDir, "workflows", ".signing-key.json");
    await mkdir(join(dataDir, "workflows"), { recursive: true, mode: 0o700 });
    const { untouched } = await plantDecoyLink(`${keyPath}.tmp`, dir);

    await exportMakingTheKey(dataDir);

    expect(await untouched()).toBe(true);
    expect((await lstat(keyPath)).isFile()).toBe(true);
    const saved = JSON.parse(await readFile(keyPath, "utf8")) as { privateKeyPem: string };
    expect(saved.privateKeyPem).toContain("PRIVATE KEY");
  });
});

// ---------- a self-signed key and certificate (selfSignedCert.ts) ----------

describe("a self-signed key and certificate, written by writeSelfSignedCertFiles", () => {
  it("are saved though Windows refuses each rename for a moment, the key owner-only", async () => {
    const keyFile = join(dir, "key.pem");
    const certFile = join(dir, "cert.pem");
    onWindows();
    refuseRenamesOnto(/[\\/](?:key|cert)\.pem$/, 2);

    const made = await writeSelfSignedCertFiles(keyFile, certFile, { ipAddresses: ["127.0.0.1"] });

    expect(renameRefusals()).toEqual({ left: 0, refused: 2 });
    expect(await readFile(keyFile, "utf8")).toBe(made.keyPem);
    expect(await readFile(certFile, "utf8")).toBe(made.certPem);
    if (POSIX_MODES) {
      expect(await modeOf(keyFile)).toBe(0o600);
      expect(await modeOf(certFile)).toBe(0o644);
    }
  });

  it("are never written through links at the `<file>.<pid>.new` names they once used", async () => {
    const keyFile = join(dir, "key.pem");
    const certFile = join(dir, "cert.pem");
    const key = await plantDecoyLink(`${keyFile}.${process.pid}.new`, dir);
    const cert = await plantDecoyLink(`${certFile}.${process.pid}.new`, dir);

    const made = await writeSelfSignedCertFiles(keyFile, certFile, { ipAddresses: ["127.0.0.1"] });

    expect(await key.untouched()).toBe(true);
    expect(await cert.untouched()).toBe(true);
    expect(await readFile(keyFile, "utf8")).toBe(made.keyPem);
    expect(await readFile(certFile, "utf8")).toBe(made.certPem);
    if (POSIX_MODES) {
      expect(await modeOf(keyFile)).toBe(0o600);
      expect(await modeOf(certFile)).toBe(0o644);
    }
  });
});

// ---------- the station's certificate and paired devices (station.ts) ----------

/** A station on loopback only, its files plain in `stationDir`; not advertised on the network. */
async function startStation(
  stationDir: string,
  overrides: Partial<StationDeps> = {},
): Promise<StationType> {
  const station = new Station({
    dir: stationDir,
    port: 0,
    onSay: () => true,
    onStop: () => undefined,
    passwordCost: 1 << 14,
    localAddresses: () => ["127.0.0.1"],
    mdns: false,
    ...overrides,
  });
  stations.push(station);
  await station.start();
  return station;
}

/** The station's own way of making its certificate, with openssl (or without it, in Node). */
describe("the station's certificate and key, made by makeWithOpenssl", () => {
  it("are saved though Windows refuses each rename for a moment", async () => {
    const stationDir = join(dir, "station");
    onWindows();
    refuseRenamesOnto(/[\\/](?:key|cert)\.pem$/, 2);

    const station = await startStation(stationDir);

    expect(station.running).toBe(true);
    expect(renameRefusals()).toEqual({ left: 0, refused: 2 });
    expect(await readFile(join(stationDir, "cert.pem"), "utf8")).toContain("BEGIN CERTIFICATE");
    expect(await readFile(join(stationDir, "key.pem"), "utf8")).toContain("PRIVATE KEY");
  });

  it("are never written through links at the fixed names they were once written to", async () => {
    const stationDir = join(dir, "station");
    await mkdir(stationDir, { recursive: true, mode: 0o700 });
    // The `.new` names openssl was given, and the `<pid>.new` names of the pair made without it
    // (where openssl is not installed): whichever way the pair is made, links wait at its names.
    const decoys = await Promise.all(
      [
        "key.pem.new",
        "cert.pem.new",
        `key.pem.${process.pid}.new`,
        `cert.pem.${process.pid}.new`,
      ].map((name) => plantDecoyLink(join(stationDir, name), dir)),
    );

    const station = await startStation(stationDir);

    expect(station.running).toBe(true);
    for (const decoy of decoys) expect(await decoy.untouched()).toBe(true);
    expect((await lstat(join(stationDir, "key.pem"))).isFile()).toBe(true);
    expect((await lstat(join(stationDir, "cert.pem"))).isFile()).toBe(true);
    if (POSIX_MODES) expect(await modeOf(join(stationDir, "key.pem"))).toBe(0o600);
  });
});

describe("the station's list of paired devices, saved by saveDevices", () => {
  const DEVICE_ID = "a1b2c3d4-0000-4000-8000-000000000001";

  /** A station that already knows one paired device, its certificate made by the test. */
  async function stationWithOneDevice(stationDir: string): Promise<StationType> {
    await mkdir(stationDir, { recursive: true, mode: 0o700 });
    const device = {
      id: DEVICE_ID,
      name: "Phone",
      pairedAt: "2026-12-01T10:00:00.000Z",
      lastSeenAt: null,
      tokenHash: createHash("sha256").update("a token").digest("hex"),
    };
    await writeFile(join(stationDir, "devices.json"), JSON.stringify({ devices: [device] }), {
      mode: 0o600,
    });
    return startStation(stationDir, {
      makeCertificate: async (target) => {
        await writeSelfSignedCertFiles(join(target, "key.pem"), join(target, "cert.pem"), {
          ipAddresses: ["127.0.0.1"],
          days: 2,
        });
      },
    });
  }

  async function savedRole(stationDir: string): Promise<unknown> {
    const saved = JSON.parse(await readFile(join(stationDir, "devices.json"), "utf8")) as {
      devices: { role?: unknown }[];
    };
    return saved.devices[0]?.role;
  }

  it("is saved though Windows refuses its rename for a moment", async () => {
    const stationDir = join(dir, "station");
    const station = await stationWithOneDevice(stationDir);
    onWindows();
    refuseRenamesOnto(/[\\/]devices\.json$/, 1);

    expect(await station.setDeviceIdentity(DEVICE_ID, { role: "member" })).toBe(true);

    expect(renameRefusals().refused).toBe(1);
    expect(await savedRole(stationDir)).toBe("member");
    if (POSIX_MODES) expect(await modeOf(join(stationDir, "devices.json"))).toBe(0o600);
  });

  it("is never written through a link at the `.tmp` name it once used", async () => {
    const stationDir = join(dir, "station");
    const station = await stationWithOneDevice(stationDir);
    const { untouched } = await plantDecoyLink(join(stationDir, "devices.json.tmp"), dir);

    expect(await station.setDeviceIdentity(DEVICE_ID, { role: "member" })).toBe(true);

    expect(await untouched()).toBe(true);
    expect((await lstat(join(stationDir, "devices.json"))).isFile()).toBe(true);
    expect(await savedRole(stationDir)).toBe("member");
  });
});

// ---------- a key made once, where there are no hard links (encryptedStore.ts) ----------

describe("a key made once on a drive without hard links (renameIntoPlaceOnceSync)", () => {
  it("is put in place though Windows refuses its rename for a moment", async () => {
    const dataDir = join(dir, "data");
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const keyring = memoryKeyring();
    const open = (): InstanceType<typeof EncryptedStore> =>
      new EncryptedStore({ dataDir, keyring, secretBackend: PROBE });
    // Her data key first: under test is the content key made with it, under `.creating`.
    open().verifyKeyAccess();
    onWindows();
    hooks.noHardLinks = true;
    refuseRenamesOnto(/[\\/]content-key\.enc$/, 1);

    const digest = keyedDigest(open(), "plain-writers", "a value");

    expect(renameRefusals().refused).toBe(1);
    expect(existsSync(join(dataDir, "content-key.enc"))).toBe(true);
    expect(existsSync(join(dataDir, "content-key.enc.creating"))).toBe(false);
    // The key that was put in place is the one the next start opens.
    expect(keyedDigest(open(), "plain-writers", "a value")).toBe(digest);
  });
});

// ---------- undo copies and their records (snapshotUndo.ts, snapshotVault.ts) ----------

function unsealedManager(): InstanceType<typeof SnapshotUndoManager> {
  return new SnapshotUndoManager({
    unsealedForTestsOnly: true,
    snapshotRoot: join(dir, "snapshots"),
    home: dir,
    enableNativeSnapshots: false,
  });
}

describe("a snapshot's plain record, saved by writeJsonAtomic", () => {
  it("is saved though Windows refuses its rename for a moment", async () => {
    const workspace = join(dir, "workspace");
    await mkdir(workspace, { recursive: true });
    const file = join(workspace, "notes.txt");
    await writeFile(file, "before\n");
    const manager = unsealedManager();
    onWindows();
    refuseRenamesOnto(/[\\/]manifest\.json$/, 1);

    const record = await manager.capturePreChange({
      tool: "write_file",
      paths: [file],
      workspace,
      reason: "plain writers",
    });

    expect(renameRefusals().refused).toBe(1);
    const manifest = join(dir, "snapshots", record.snapshotId, "manifest.json");
    const saved = JSON.parse(await readFile(manifest, "utf8")) as { snapshotId: string };
    expect(saved.snapshotId).toBe(record.snapshotId);
    if (POSIX_MODES) expect(await modeOf(manifest)).toBe(0o600);
  });
});

describe("a file an undo puts back (restore-file)", () => {
  it("is put back with its own mode though Windows refuses the rename for a moment", async () => {
    const workspace = join(dir, "workspace");
    await mkdir(workspace, { recursive: true });
    const file = join(workspace, "notes.txt");
    await writeFile(file, "before\n");
    await chmod(file, 0o640);
    const manager = unsealedManager();
    const record = await manager.capturePreChange({
      tool: "write_file",
      paths: [file],
      workspace,
      reason: "plain writers",
    });
    await writeFile(file, "after\n");
    await chmod(file, 0o600);
    onWindows();
    refuseRenamesOnto(/[\\/]notes\.txt$/, 1);

    const undone = await manager.undo(record.snapshotId);

    expect(undone.ok).toBe(true);
    expect(renameRefusals().refused).toBe(1);
    expect(await readFile(file, "utf8")).toBe("before\n");
    if (POSIX_MODES) expect(await modeOf(file)).toBe(0o640);
  });

  it("is never written through a link at its temporary name", async () => {
    const workspace = join(dir, "workspace");
    await mkdir(workspace, { recursive: true });
    const file = join(workspace, "notes.txt");
    await writeFile(file, "before\n");
    const manager = unsealedManager();
    const record = await manager.capturePreChange({
      tool: "write_file",
      paths: [file],
      workspace,
      reason: "plain writers",
    });
    await writeFile(file, "after\n");
    // The temporary name is made from a random id: here that id is known, and a link waits at
    // the name made from it, as one would where the name could be guessed.
    hooks.uuid = "0f0e0d0c-0b0a-4908-8706-050403020100";
    const { untouched } = await plantDecoyLink(
      `${file}.astra-undo-${process.pid}.${hooks.uuid}.tmp`,
      dir,
    );

    const outcome = await manager.undo(record.snapshotId).then(
      () => null,
      (error: unknown) => error,
    );

    expect(await untouched()).toBe(true);
    // The name is taken, so this undo cannot put the file back: it stops, and says so, and
    // the file is left as it was, never made a link.
    expect(outcome).toMatchObject({ code: "EEXIST" });
    expect((await lstat(file)).isFile()).toBe(true);
    expect(await readFile(file, "utf8")).toBe("after\n");
  });
});

describe("a file in a folder an undo puts back (restore-dir-item)", () => {
  it("is put back with its own mode though Windows refuses the rename for a moment", async () => {
    const workspace = join(dir, "workspace");
    const folder = join(workspace, "drafts");
    await mkdir(folder, { recursive: true });
    const file = join(folder, "chapter.txt");
    await writeFile(file, "before\n");
    await chmod(file, 0o640);
    const manager = unsealedManager();
    const record = await manager.capturePreChange({
      tool: "run_command",
      paths: [folder],
      workspace,
      reason: "plain writers",
    });
    await writeFile(file, "after\n");
    await chmod(file, 0o600);
    onWindows();
    refuseRenamesOnto(/[\\/]chapter\.txt$/, 1);

    const undone = await manager.undo(record.snapshotId);

    expect(undone.ok).toBe(true);
    expect(renameRefusals().refused).toBe(1);
    expect(await readFile(file, "utf8")).toBe("before\n");
    if (POSIX_MODES) expect(await modeOf(file)).toBe(0o640);
  });
});

describe("a sealed undo copy's record, saved by the vault's writePrivateAtomic", () => {
  it("is saved though Windows refuses its rename for a moment", async () => {
    const dataDir = join(dir, "data");
    const workspace = join(dir, "workspace");
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await mkdir(workspace, { recursive: true });
    const file = join(workspace, "notes.txt");
    await writeFile(file, "before\n");
    const enc = new EncryptedStore({ dataDir, keyring: memoryKeyring(), secretBackend: PROBE });
    const manager = new SnapshotUndoManager({
      snapshotRoot: join(dataDir, "snapshots"),
      encryptedStore: enc,
      home: dir,
      enableNativeSnapshots: false,
    });
    onWindows();
    refuseRenamesOnto(/[\\/]manifest\.enc$/, 1);

    const record = await manager.capturePreChange({
      tool: "write_file",
      paths: [file],
      workspace,
      reason: "plain writers",
    });

    expect(renameRefusals().refused).toBe(1);
    expect((await manager.getSnapshot(record.snapshotId))?.snapshotId).toBe(record.snapshotId);
  });
});

// ---------- workshop subscriptions (workshop.ts) ----------

describe("the workshop's subscriptions, saved by writeAtomicExclusive", () => {
  it("are saved though Windows refuses the rename for a moment", async () => {
    const file = join(dir, "workshop", "subscriptions.json");
    const store = new WorkshopSubscriptionStore(file);
    onWindows();
    refuseRenamesOnto(/[\\/]subscriptions\.json$/, 1);

    await store.save();

    expect(renameRefusals().refused).toBe(1);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual([]);
    if (POSIX_MODES) expect(await modeOf(file)).toBe(0o600);
  });
});
