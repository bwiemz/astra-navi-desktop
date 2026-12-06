import { generateKeyPairSync, randomBytes, X509Certificate } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { A2aTransport } from "../src/core/a2aTransport.ts";
import {
  EncryptedStore,
  KeyUnavailableError,
  type KeyringSecretBackend,
} from "../src/core/encryptedStore.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { Fleet } from "../src/core/fleet.ts";
import { recoverEncryptedStoreAccess } from "../src/core/keyRecovery.ts";
import { exportProfileBackup, importProfileBackup } from "../src/core/profileBackup.ts";
import { SearchBudget } from "../src/core/searchBudget.ts";
import { leftBehindFor } from "../src/core/sealedSince.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";
import { Station } from "../src/core/station.ts";
import { WorkflowRecorder } from "../src/core/workflowRecorder.ts";
import { WorkflowRunner } from "../src/core/workflowRunner.ts";
import { legacyDaemonTokenFile } from "../src/daemon/ipcServer.ts";
import {
  ACCOUNT_NAME,
  ACCOUNT_PASSWORD,
  boot,
  callStation,
  canaryNeedles,
  cleanUp,
  DEVICE_NAME,
  dirs,
  EXCLUDED_APP,
  EXCLUDED_REASON,
  expectEverythingBack,
  findReadable,
  freePort,
  HOST_KEY_LINE,
  LEGACY_NAMES,
  listFiles,
  memoryKeyring,
  NONCE_PEER,
  PROBE,
  sealedNames,
  sealedWorkflowFile,
  useEverything,
  WORKFLOW_NAME,
  WORKFLOW_STEP,
} from "./helpers/sealedKeysRig.ts";

/**
 * What the sealed keys and small state files must live through: an older version's readable
 * files being moved in, a change of key, a backup and its restore, a start without the key,
 * and the recovery key. Each is done through a real `AstraDaemon` on a temporary data folder.
 */

afterEach(cleanUp);

/** Keyring mode, as on a desktop: without this the tests' passphrase opens every data folder. */
function noPassphrase(): void {
  delete process.env["ASTRA_NAVI_PASSPHRASE"]; // tests/setup.ts puts it back before each test
}

async function tempRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(root);
  return root;
}

/** Every file under `dir` with its bytes, to tell whether anything at all was changed. */
function snapshot(dir: string): Map<string, string> {
  return new Map(
    listFiles(dir).map((file) => [file.slice(dir.length + 1), readFileSync(file).toString("hex")]),
  );
}

const LEGACY_MACHINE_ID = "0123456789abcdef";
// Not a key: only shaped like the file `ssh-keygen` writes, so that it would be found again.
const LEGACY_PRIVATE_KEY = [
  "-----BEGIN OPENSSH PRIVATE KEY-----",
  "CanaryLegacyPrivateKeyTapirNotARealKey",
  "-----END OPENSSH PRIVATE KEY-----",
  "",
].join("\n");
const LEGACY_PUBLIC_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICanaryLegacyPublicKeyTapirCanaryLegacyKey legacy@test";
const LEGACY_NONCE = `${NONCE_PEER}:CanaryLegacyNonceWombat`;
const LEGACY_TOKEN = "d".repeat(64);

/**
 * Leaves in `dataDir` what a version before sealing kept there, readable: written by the same
 * classes (which still write these files when given no store) or, where that needs `openssl`
 * or `ssh-keygen`, by hand in the same form.
 */
async function writeLegacyFiles(
  dataDir: string,
  root: string,
): Promise<{ workflowId: string; signerPublicKeyPem: string; fingerprint: string }> {
  // exclusions.json
  new ExclusionPolicy({ home: root, workspace: join(root, "workspace"), dataDir }).addRule({
    id: "canary-rule",
    apps: [EXCLUDED_APP],
    reason: EXCLUDED_REASON,
  });

  // workflows/<id>.json and workflows/.signing-key.json
  const recorder = new WorkflowRecorder({ dataDir });
  const spec = await recorder.recordFromDemoEvents({ name: WORKFLOW_NAME, mode: "agent_run" }, [
    {
      tier: "os_api",
      tool: "calculate",
      args: { expression: "40 + 2", note: WORKFLOW_STEP },
      preCheck: { kind: "always_pass" },
    },
  ]);
  await recorder.save(spec);
  const runner = new WorkflowRunner({ dataDir, recorder, workspaceDir: join(root, "workspace") });
  const bundle = JSON.parse(await runner.exportWorkflow(spec.id)) as {
    signerPublicKeyPem: string;
  };

  // station/cert.pem, key.pem, devices.json, account.json
  const stationFolder = join(dataDir, "station");
  await mkdir(stationFolder, { recursive: true, mode: 0o700 });
  const tls = generateSelfSignedCertPem({
    commonName: "Astra Navi station",
    ipAddresses: ["127.0.0.1"],
    days: 30,
  });
  await writeFile(join(stationFolder, "cert.pem"), tls.certPem, { mode: 0o600 });
  await writeFile(join(stationFolder, "key.pem"), tls.keyPem, { mode: 0o600 });
  // A copy of the key a crash left while an older version was making its certificate.
  await writeFile(join(stationFolder, "key.pem.12345.new"), tls.keyPem, { mode: 0o600 });
  const port = await freePort();
  const station = new Station({
    dir: stationFolder,
    port,
    onSay: () => true,
    onStop: () => undefined,
    mdns: false,
    localAddresses: () => ["127.0.0.1"],
    passwordCost: 1 << 14,
  });
  await station.start();
  try {
    const { code } = station.beginPairing();
    const paired = await callStation(port, station.fingerprint() ?? "", "/pair", {
      code,
      name: DEVICE_NAME,
    });
    expect(paired.status).toBe(200);
    await station.setAccount(ACCOUNT_NAME, ACCOUNT_PASSWORD);
  } finally {
    await station.stop();
  }

  // fleet/<id>/key, key.pub, known_hosts, and the password program beside them
  const machineFolder = join(dataDir, "fleet", LEGACY_MACHINE_ID);
  await mkdir(machineFolder, { recursive: true, mode: 0o700 });
  await writeFile(join(machineFolder, "key"), LEGACY_PRIVATE_KEY, { mode: 0o600 });
  await writeFile(join(machineFolder, "key.pub"), `${LEGACY_PUBLIC_KEY}\n`);
  await writeFile(join(machineFolder, "known_hosts"), `${HOST_KEY_LINE}\n`, { mode: 0o600 });
  await writeFile(join(dataDir, "fleet", "askpass.sh"), "#!/bin/sh\n", { mode: 0o700 });

  // a2a-nonces.json
  await writeFile(
    join(dataDir, "a2a-nonces.json"),
    `${JSON.stringify({ [LEGACY_NONCE]: Date.now() + 60 * 60 * 1000 })}\n`,
    { mode: 0o600 },
  );

  // search-count.json
  const budget = new SearchBudget(join(dataDir, "search-count.json"), () => 100);
  await budget.load();
  expect(budget.take()).toBe(true);
  await budget.flush();

  // daemon.token
  await writeFile(legacyDaemonTokenFile(dataDir), `${LEGACY_TOKEN}\n`, { mode: 0o600 });

  return {
    workflowId: spec.id,
    signerPublicKeyPem: bundle.signerPublicKeyPem,
    fingerprint: new X509Certificate(tls.certPem).fingerprint256,
  };
}

describe("sealed keys and small state files, over time (through AstraDaemon)", () => {
  it("seals what an older version left readable at the next start, before any feature is used, and deletes the readable files", async () => {
    const root = await tempRoot("astra-sealed-keys-legacy-");
    const dataDir = join(root, "data");
    const keyring = memoryKeyring();
    // A data folder as a version before sealing left it: nothing in it sealed yet.
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const legacy = await writeLegacyFiles(dataDir, root);
    const needles = [
      ...canaryNeedles({ publicKey: LEGACY_PUBLIC_KEY }),
      "CanaryLegacyPrivateKeyTapir",
      "CanaryLegacyNonceWombat",
      LEGACY_TOKEN,
    ];
    // The fixture is what the claim is about: each of these files really is readable.
    const readableBefore = new Set(findReadable(dataDir, needles).map((hit) => hit.split(": ")[0]));
    for (const file of [
      "exclusions.json",
      join("workflows", `${legacy.workflowId}.json`),
      join("workflows", ".signing-key.json"),
      join("station", "key.pem"),
      join("station", "key.pem.12345.new"),
      join("station", "cert.pem"),
      join("station", "devices.json"),
      join("station", "account.json"),
      join("fleet", LEGACY_MACHINE_ID, "key"),
      join("fleet", LEGACY_MACHINE_ID, "key.pub"),
      join("fleet", LEGACY_MACHINE_ID, "known_hosts"),
      "a2a-nonces.json",
      "search-count.json",
      "daemon.token",
    ]) {
      expect(readableBefore.has(file), `${file} is readable before the start`).toBe(true);
    }

    // The next start alone, with no feature used: the station is off, no machine is on her
    // list, no workflow is asked for, and she does not listen for peers.
    const { daemon } = await boot(dataDir, root, keyring, true);
    expect(findReadable(dataDir, needles), "readable after the start").toEqual([]);
    for (const name of LEGACY_NAMES) expect(existsSync(join(dataDir, name)), name).toBe(false);
    const used = {
      workflowId: legacy.workflowId,
      machine: { id: LEGACY_MACHINE_ID },
      publicKey: LEGACY_PUBLIC_KEY,
      bundle: { signerPublicKeyPem: legacy.signerPublicKeyPem },
    };
    for (const name of sealedNames(used, dataDir)) {
      expect(existsSync(join(dataDir, name)), name).toBe(true);
    }

    // And it is all still hers: the same rule, workflow, signing key, paired device, sign-in,
    // SSH key, confirmed identity and count.
    await expectEverythingBack(daemon, used);
    // The station kept its certificate, so a device paired before still knows her.
    expect(daemon.getReach()?.station?.fingerprint()).toBe(legacy.fingerprint);
    const enc = daemon.getEncryptedStore();
    const nonces = JSON.parse(
      (await enc?.readEncrypted("a2a-nonces.enc"))?.toString("utf8") ?? "{}",
    ) as Record<string, number>;
    expect(Object.keys(nonces)).toContain(LEGACY_NONCE);
    await daemon.stop();

    // A readable file that turns up again once her data is sealed is not hers: it is never
    // read, nor deleted, but left where it is and named among what was left behind.
    new ExclusionPolicy({ home: root, workspace: join(root, "workspace"), dataDir }).addRule({
      id: "planted-rule",
      apps: ["PlantedAppNumbat"],
    });
    await mkdir(join(dataDir, "station"), { recursive: true, mode: 0o700 });
    const planted = generateSelfSignedCertPem({
      commonName: "planted",
      ipAddresses: ["127.0.0.1"],
      days: 2,
    });
    await writeFile(join(dataDir, "station", "cert.pem"), planted.certPem);
    await writeFile(join(dataDir, "station", "key.pem"), planted.keyPem);
    const plantedFiles = ["exclusions.json", "station/cert.pem", "station/key.pem"];
    const plantedBytes = plantedFiles.map((name) => readFileSync(join(dataDir, name)));
    const again = await boot(dataDir, root, keyring, false);
    // Nothing of hers is readable; the planted files are what they were (PEM-shaped).
    // `findReadable` names a file with the system's own separator (`station\cert.pem` on
    // Windows); what was left behind is named with "/" everywhere.
    const plantedAsFound = plantedFiles.map((name) => normalize(name));
    const readableOfHers = findReadable(dataDir, needles).filter(
      (hit) => !plantedAsFound.some((name) => hit.startsWith(`${name}: `)),
    );
    expect(readableOfHers).toEqual([]);
    for (const name of LEGACY_NAMES.filter((name) => name !== "exclusions.json")) {
      if (name !== "station") expect(existsSync(join(dataDir, name)), name).toBe(false);
    }
    plantedFiles.forEach((name, i) => {
      expect(readFileSync(join(dataDir, name)).equals(plantedBytes[i] ?? Buffer.alloc(0))).toBe(
        true,
      );
      expect(again.daemon.getLegacyLeftBehind()).toContainEqual({
        path: name,
        why: "not-recognised",
      });
    });
    const rules = again.daemon.getMemoryStore()?.getExclusionPolicy()?.listRules() ?? [];
    expect(rules.map((rule) => rule.id)).not.toContain("planted-rule");
    await expectEverythingBack(again.daemon, used);
    expect(again.daemon.getReach()?.station?.fingerprint()).toBe(legacy.fingerprint);
  }, 120_000);

  it("a change of key re-seals every one of them, and they open with the new key", async () => {
    noPassphrase();
    const root = await tempRoot("astra-sealed-keys-rotate-");
    const dataDir = join(root, "data");
    const keyring = memoryKeyring();
    const first = await boot(dataDir, root, keyring, false);
    const used = await useEverything(first.daemon);
    await first.daemon.stop();

    const before = new Map(
      sealedNames(used, dataDir).map((name) => [name, readFileSync(join(dataDir, name), "utf8")]),
    );
    const store = new EncryptedStore({ dataDir, keyring, secretBackend: PROBE });
    const rotated = await store.rotateKey(randomBytes(32));
    expect(rotated.rotatedFiles).toBeGreaterThanOrEqual(before.size);
    for (const [name, sealed] of before) {
      expect(readFileSync(join(dataDir, name), "utf8"), `${name} was re-sealed`).not.toBe(sealed);
    }
    expect(findReadable(dataDir, canaryNeedles(used))).toEqual([]);

    const second = await boot(dataDir, root, keyring, false);
    await expectEverythingBack(second.daemon, used);
  }, 120_000);

  it("a copy of the data folder without its key does not start and is not written to; the recovery key opens it", async () => {
    noPassphrase();
    const root = await tempRoot("astra-sealed-keys-locked-");
    const dataDir = join(root, "laptop");
    const copied = join(root, "desktop");
    const first = await boot(dataDir, root, memoryKeyring(), false);
    const used = await useEverything(first.daemon);
    const enc = first.daemon.getEncryptedStore();
    const recoveryKey = enc?.takePendingRecoveryKey() ?? "";
    expect(recoveryKey).toMatch(/^ANRK1-/);
    expect(enc?.acknowledgeRecoveryKey(recoveryKey)).toBe(true);
    await first.daemon.stop();

    await cp(dataDir, copied, { recursive: true });
    const untouched = snapshot(copied);
    const otherKeyring: KeyringSecretBackend = memoryKeyring();
    const locked = await boot(copied, root, otherKeyring, true).then(
      () => null,
      (error: unknown) => error,
    );
    expect(locked).toBeInstanceOf(KeyUnavailableError);
    // Locked, nothing is written: no defaults over the sealed files, and nothing readable.
    expect(snapshot(copied)).toEqual(untouched);
    expect(findReadable(copied, canaryNeedles(used))).toEqual([]);

    const recovered = await recoverEncryptedStoreAccess({
      dataDir: copied,
      recoveryKey,
      keyring: otherKeyring,
      secretBackend: PROBE,
    });
    expect(recovered.method).toBe("recovery-key");
    const reopened = await boot(copied, root, otherKeyring, false);
    await expectEverythingBack(reopened.daemon, used);
    expect(findReadable(copied, canaryNeedles(used))).toEqual([]);
  }, 120_000);

  it("a profile backup carries the sealed exclusion rules to another machine's key, and still leaves out workflows, Station and fleet keys", async () => {
    noPassphrase();
    const root = await tempRoot("astra-sealed-keys-backup-");
    const dirA = join(root, "machine-a");
    const dirB = join(root, "machine-b");
    const keyringA = memoryKeyring();
    const keyringB = memoryKeyring();
    const a = await boot(dirA, root, keyringA, false);
    const used = await useEverything(a.daemon);
    await a.daemon.stop();

    const archive = join(root, "profile.anprof");
    const summary = await exportProfileBackup(dirA, archive, {
      passphrase: "sealed-keys-backup-pass",
      encryptedStore: new EncryptedStore({
        dataDir: dirA,
        keyring: keyringA,
        secretBackend: PROBE,
      }),
    });
    const packed = summary.files.map((file) => file.name);
    expect(packed).toContain("exclusions.enc");
    expect(packed).not.toContain("exclusions.json");
    // What a backup has always left out stays out under its new names.
    expect(
      packed.filter((name) => /^(workflow|station-|fleet-|a2a-nonces|search-count)/.test(name)),
    ).toEqual([]);
    expect(findReadable(root, [EXCLUDED_APP, EXCLUDED_REASON])).toEqual([]);

    await mkdir(dirB, { recursive: true, mode: 0o700 });
    const encB = new EncryptedStore({ dataDir: dirB, keyring: keyringB, secretBackend: PROBE });
    encB.verifyKeyAccess();
    await importProfileBackup(archive, dirB, {
      passphrase: "sealed-keys-backup-pass",
      targetEncryptedStore: encB,
    });
    const b = await boot(dirB, root, keyringB, false);
    const rules = b.daemon.getMemoryStore()?.getExclusionPolicy()?.listRules() ?? [];
    expect(rules.find((rule) => rule.id === "canary-rule")).toMatchObject({
      apps: [EXCLUDED_APP],
      reason: EXCLUDED_REASON,
    });
    expect(existsSync(join(dirB, "exclusions.json"))).toBe(false);
    expect(findReadable(dirB, [EXCLUDED_APP, EXCLUDED_REASON])).toEqual([]);
    const carried = (await readdir(dirB)).filter((name) =>
      /^(workflow|station-|fleet-)/.test(name),
    );
    expect(carried).toEqual([]);
    expect(used.workflowId).toMatch(/^wf-/);
  }, 120_000);

  it("a backup made by an older version restores its readable exclusion rules over the sealed ones, and they are sealed at the next start", async () => {
    noPassphrase();
    const root = await tempRoot("astra-sealed-keys-old-backup-");
    const oldDir = join(root, "old-version");
    const dataDir = join(root, "data");
    const keyring = memoryKeyring();

    // The older version's data folder: its rules readable, and a backup made of it.
    await mkdir(oldDir, { recursive: true, mode: 0o700 });
    new ExclusionPolicy({
      home: root,
      workspace: join(root, "workspace"),
      dataDir: oldDir,
    }).addRule({
      id: "old-backup-rule",
      apps: ["OldBackupAppQuokka"],
      reason: "from the old backup",
    });
    const archive = join(root, "old.anprof");
    const summary = await exportProfileBackup(oldDir, archive, { passphrase: "old-backup-pass" });
    expect(summary.files.map((file) => file.name)).toEqual(["exclusions.json"]);

    // This machine has sealed rules of its own.
    const first = await boot(dataDir, root, keyring, false);
    first.daemon
      .getMemoryStore()
      ?.getExclusionPolicy()
      ?.addRule({ id: "canary-rule", apps: [EXCLUDED_APP], reason: EXCLUDED_REASON });
    await first.daemon.stop();
    expect(existsSync(join(dataDir, "exclusions.enc"))).toBe(true);

    const store = new EncryptedStore({ dataDir, keyring, secretBackend: PROBE });
    store.verifyKeyAccess();
    const restored = await importProfileBackup(archive, dataDir, {
      passphrase: "old-backup-pass",
      targetEncryptedStore: store,
    });
    expect(restored.restoredFiles).toEqual(["exclusions.json"]);
    // What was there before is in the pre-restore snapshot, not beside the restored file.
    expect(existsSync(join(dataDir, "exclusions.enc"))).toBe(false);
    expect(restored.backupSnapshotDir).not.toBeNull();
    // (As a copy sealed with this computer's key for such copies, like all it keeps.)
    expect(await readdir(restored.backupSnapshotDir ?? "")).toContain("exclusions.enc.copy.enc");

    const second = await boot(dataDir, root, keyring, false);
    const ids = (second.daemon.getMemoryStore()?.getExclusionPolicy()?.listRules() ?? [])
      .filter((rule) => !rule.locked)
      .map((rule) => rule.id);
    expect(ids).toEqual(["old-backup-rule"]);
    expect(existsSync(join(dataDir, "exclusions.json"))).toBe(false);
    expect(existsSync(join(dataDir, "exclusions.enc"))).toBe(true);
    expect(
      findReadable(dataDir, ["OldBackupAppQuokka"]).filter(
        (hit) => !hit.startsWith("pre-restore-backups"),
      ),
    ).toEqual([]);
  }, 120_000);
});

describe("a sealed copy that does not open is never taken for none", () => {
  it("each store refuses it, writes nothing over it, and keeps a readable file beside it", async () => {
    const root = await tempRoot("astra-sealed-keys-unopened-");
    const dataDir = join(root, "data");
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    // The same folder with the key its files were sealed with, and with another.
    const right = new EncryptedStore({ dataDir, key: randomBytes(32) });
    const wrong = new EncryptedStore({ dataDir, key: randomBytes(32) });
    const place = { home: root, workspace: join(root, "workspace"), dataDir };
    const stationFolder = join(dataDir, "station");
    const stationOptions = {
      dir: stationFolder,
      port: await freePort(),
      onSay: () => true,
      onStop: () => undefined,
      mdns: false,
      localAddresses: () => ["127.0.0.1"],
      passwordCost: 1 << 14,
    };
    const fleetOptions = { dir: join(dataDir, "fleet"), machines: () => [] };

    // Sealed with the right key: a rule, a workflow, the station's certificate and sign-in,
    // a machine's confirmed identity, and a remembered nonce.
    new ExclusionPolicy({ ...place, encryptedStore: right }).addRule({
      id: "canary-rule",
      apps: [EXCLUDED_APP],
    });
    const recorder = new WorkflowRecorder({ dataDir, encryptedStore: right });
    const spec = await recorder.recordFromDemoEvents({ name: WORKFLOW_NAME, mode: "agent_run" }, [
      {
        tier: "os_api",
        tool: "calculate",
        args: { expression: "40 + 2" },
        preCheck: { kind: "always_pass" },
      },
    ]);
    await recorder.save(spec);
    const station = new Station({ ...stationOptions, encryptedStore: right });
    await station.start();
    await station.setAccount(ACCOUNT_NAME, ACCOUNT_PASSWORD);
    await station.stop();
    await new Fleet({ ...fleetOptions, encryptedStore: right }).trust(LEGACY_MACHINE_ID, {
      fingerprints: ["ED25519 SHA256:canary"],
      lines: [HOST_KEY_LINE],
    });
    right.writeEncryptedSync(
      "a2a-nonces.enc",
      `${JSON.stringify({ [LEGACY_NONCE]: Date.now() + 60 * 60 * 1000 })}\n`,
    );
    // A readable workflow file of the same id turns up beside the sealed one.
    await mkdir(join(dataDir, "workflows"), { recursive: true, mode: 0o700 });
    const readable = join(dataDir, "workflows", `${spec.id}.json`);
    await writeFile(readable, JSON.stringify(spec), { mode: 0o600 });
    const sealed = snapshot(dataDir);
    expect([...sealed.keys()].sort()).toEqual(
      [
        "a2a-nonces.enc",
        "exclusions.enc",
        `fleet-${LEGACY_MACHINE_ID}.enc`,
        "station-account.enc",
        "station-tls.enc",
        sealedWorkflowFile(dataDir),
        join("workflows", `${spec.id}.json`),
      ].sort(),
    );

    // With the wrong key, each refuses, and nothing in the folder changes.
    expect(() => new ExclusionPolicy({ ...place, encryptedStore: wrong })).toThrow();
    const locked = new WorkflowRecorder({ dataDir, encryptedStore: wrong });
    await expect(locked.load(spec.id)).rejects.toThrow();
    locked.moveInLegacySync();
    expect(existsSync(readable), "the readable workflow is the only copy that opens").toBe(true);
    const lockedStation = new Station({ ...stationOptions, encryptedStore: wrong });
    await expect(lockedStation.start()).rejects.toThrow();
    expect(lockedStation.running).toBe(false);
    const lockedFleet = new Fleet({ ...fleetOptions, encryptedStore: wrong });
    await expect(lockedFleet.isTrusted(LEGACY_MACHINE_ID)).rejects.toThrow();
    await expect(lockedFleet.publicKey(LEGACY_MACHINE_ID)).rejects.toThrow();
    await expect(
      lockedFleet.trust(LEGACY_MACHINE_ID, { fingerprints: ["x"], lines: ["other line"] }),
    ).rejects.toThrow();
    const signing = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const tls = generateSelfSignedCertPem({
      commonName: "astra-unopened-test",
      ipAddresses: ["127.0.0.1"],
      days: 2,
    });
    const transport = (vault: EncryptedStore): A2aTransport =>
      new A2aTransport({
        nodeId: "astra-unopened-test",
        host: "127.0.0.1",
        mode: "https",
        tls: { keyPem: tls.keyPem, certPem: tls.certPem, requestCert: true },
        pinnedPeersOnly: true,
        trustedPeerCerts: {},
        privateKeyPem: signing.privateKey,
        publicKeyPem: signing.publicKey,
        nonceStorePath: join(dataDir, "a2a-nonces.json"),
        nonceVault: vault,
      });
    expect(() => transport(wrong)).toThrow();
    expect(snapshot(dataDir)).toEqual(sealed);

    // With the right key they all open again.
    await transport(right).close();
    expect(
      new ExclusionPolicy({ ...place, encryptedStore: right }).listRules().map((rule) => rule.id),
    ).toContain("canary-rule");
    expect(
      await new Fleet({ ...fleetOptions, encryptedStore: right }).isTrusted(LEGACY_MACHINE_ID),
    ).toBe(true);
  }, 60_000);

  it("her SSH keys: a readable key that cannot be read is not deleted with its folder, and a name that is not a machine's deletes nothing", async () => {
    const root = await tempRoot("astra-sealed-keys-fleet-edges-");
    const dataDir = join(root, "data");
    const machineFolder = join(dataDir, "fleet", LEGACY_MACHINE_ID);
    // What an older version left, with a key that cannot be read as a file.
    await mkdir(join(machineFolder, "key"), { recursive: true, mode: 0o700 });
    await writeFile(join(machineFolder, "known_hosts"), `${HOST_KEY_LINE}\n`, { mode: 0o600 });
    const enc = new EncryptedStore({ dataDir, key: randomBytes(32) });
    const fleet = new Fleet({
      dir: join(dataDir, "fleet"),
      encryptedStore: enc,
      machines: () => [],
    });
    // Not a file that can be read, so not one of hers: nothing of the folder is taken in (the
    // known identity beside it waits for it to be dealt with), it is named, and kept.
    await expect(fleet.isTrusted(LEGACY_MACHINE_ID)).resolves.toBe(false);
    expect(existsSync(join(machineFolder, "key"))).toBe(true);
    expect(existsSync(join(machineFolder, "known_hosts"))).toBe(true);
    expect(existsSync(join(dataDir, `fleet-${LEGACY_MACHINE_ID}.enc`))).toBe(false);
    expect(leftBehindFor(enc)).toContainEqual({
      path: `fleet/${LEGACY_MACHINE_ID}/key`,
      why: "not-recognised",
    });

    // A machine whose id would name a file outside the data folder.
    const outside = join(root, "victim.enc");
    await writeFile(outside, "not hers to delete");
    const odd = {
      id: "a/../../victim",
      name: "odd",
      host: "127.0.0.1",
      port: 9,
      user: "nobody",
      lookWithoutAsking: false,
    };
    await expect(fleet.forget(odd)).rejects.toThrow("not a machine she knows");
    expect(readFileSync(outside, "utf8")).toBe("not hers to delete");
  });
});
