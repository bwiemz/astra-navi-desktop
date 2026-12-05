import { generateKeyPairSync, X509Certificate } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { request } from "node:https";
import { createServer } from "node:net";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";
import { expect } from "vitest";
import { A2aTransport } from "../../src/core/a2aTransport.ts";
import { A2A_FREE_BUSY_SKILL } from "../../src/core/a2aTrustStore.ts";
import type { KeyringSecretBackend } from "../../src/core/encryptedStore.ts";
import { Fleet, type Machine } from "../../src/core/fleet.ts";
import { certDerSha256 } from "../../src/core/lanOffload.ts";
import { generateSelfSignedCertPem } from "../../src/core/selfSignedCert.ts";
import { AstraDaemon } from "../../src/daemon/runtime.ts";

/**
 * What the sealed-keys tests share: a real `AstraDaemon` on a temporary data folder, one use
 * of each feature that keeps a key, a token or a small state file there (each with a word
 * that would be found again if it were kept readable), and a search of every file for them.
 */

export const PROBE = {
  platform: "linux" as const,
  safeStorageAvailable: true,
  hasSecretService: true,
};

export const EXCLUDED_APP = "CanaryExcludedAppZebu";
export const EXCLUDED_REASON = "CanaryExclusionReasonAddax";
export const WORKFLOW_NAME = "CanaryWorkflowNameOryx";
export const WORKFLOW_STEP = "CanaryWorkflowStepGecko";
export const DEVICE_NAME = "CanaryDeviceNameIbis";
export const ACCOUNT_NAME = "CanaryAcctUserEland";
export const ACCOUNT_PASSWORD = "canary horse battery staple";
export const HOST_KEY_LINE =
  "[127.0.0.1]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICanaryHostKeyLineQuollCanaryHostKey";
export const NONCE_PEER = "astra-CanaryNoncePeerKiwi";

export const dirs: string[] = [];
export const closers: (() => Promise<void> | void)[] = [];

/** Stops what the tests started and deletes their folders. */
export async function cleanUp(): Promise<void> {
  while (closers.length > 0) {
    const close = closers.pop();
    if (close) await Promise.resolve(close()).catch(() => undefined);
  }
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}

export function memoryKeyring(): KeyringSecretBackend {
  const map = new Map<string, Buffer>();
  return {
    getSecret: (id) => {
      const value = map.get(id);
      return value ? Buffer.from(value) : null;
    },
    setSecret: (id, secret) => {
      map.set(id, Buffer.from(secret));
    },
  };
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

/** Every file under `dir`, sockets and other special files left out. */
export function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out.sort();
}

/** Each needle found anywhere under `dir`, as "file: needle". */
export function findReadable(dir: string, needles: readonly string[]): string[] {
  const hits: string[] = [];
  for (const file of listFiles(dir)) {
    const bytes = readFileSync(file);
    for (const needle of needles) {
      if (bytes.includes(Buffer.from(needle, "utf8"))) {
        hits.push(`${file.slice(dir.length + 1)}: ${needle}`);
      }
    }
  }
  return hits;
}

export function rpc(daemon: AstraDaemon, method: string) {
  const handler = daemon.getRegisteredRpcHandler(method);
  if (!handler) throw new Error(`Missing RPC ${method}`);
  return async (params: Record<string, unknown>): Promise<unknown> =>
    handler(params, { emitEvent: () => undefined });
}

/**
 * One HTTPS request to the Station on this machine. Its certificate is self-signed, so it
 * is checked against the fingerprint the Station shows on the PC, as a paired device does.
 */
export function callStation(
  port: number,
  fingerprint: string,
  path: string,
  body: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const outgoing = request(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path,
        rejectUnauthorized: false,
        agent: false,
        headers: { "Content-Type": "application/json" },
      },
      (response) => {
        const served = (response.socket as TLSSocket).getPeerCertificate().fingerprint256;
        if (served !== fingerprint) {
          reject(new Error(`The Station served another certificate: ${served}`));
          response.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          } catch {
            // not every answer is JSON
          }
          resolve({ status: response.statusCode ?? 0, json });
        });
      },
    );
    outgoing.on("error", reject);
    outgoing.end(payload);
  });
}

export interface Booted {
  daemon: AstraDaemon;
  dataDir: string;
}

export async function boot(
  dataDir: string,
  root: string,
  keyring: KeyringSecretBackend,
  ipc: boolean,
): Promise<Booted> {
  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: join(root, "workspace"),
    startIpcServer: ipc,
    skipBackgroundTimers: true,
    keyring,
    secretBackend: PROBE,
    stationOptions: { mdns: false, localAddresses: () => ["127.0.0.1"], passwordCost: 1 << 14 },
  });
  closers.push(() => daemon.stop());
  await daemon.start();
  return { daemon, dataDir };
}

/** Uses every feature once. Returns what the later checks need to know. */
export async function useEverything(daemon: AstraDaemon): Promise<{
  workflowId: string;
  machine: Machine;
  publicKey: string;
  bundle: { signerPublicKeyPem: string };
  nonces: { peerUrl: string };
}> {
  const config = daemon.getConfigStore();

  // 1. An exclusion rule of the user's own.
  const exclusions = daemon.getMemoryStore()?.getExclusionPolicy();
  if (!exclusions) throw new Error("The daemon has no exclusion policy.");
  exclusions.addRule({ id: "canary-rule", apps: [EXCLUDED_APP], reason: EXCLUDED_REASON });

  // 2. A recorded workflow, and an export of it (which makes the signing key).
  await rpc(daemon, "workflow.recordStart")({ name: WORKFLOW_NAME });
  await rpc(
    daemon,
    "workflow.recordStep",
  )({
    tier: "os_api",
    tool: "calculate",
    args: { expression: "40 + 2", note: WORKFLOW_STEP },
    preCheck: { kind: "always_pass" },
  });
  const recorded = (await rpc(daemon, "workflow.recordStop")({})) as { id: string };
  const exported = (await rpc(daemon, "workflow.export")({ id: recorded.id })) as {
    bundle: { signerPublicKeyPem: string };
  };

  // 3. The Station: a paired device and the name and password devices sign in with.
  const port = await freePort();
  await config.update({ devices: { ...config.value.devices, stationPort: port } });
  const reach = daemon.getReach();
  if (!reach) throw new Error("The daemon has no reach.");
  await reach.setStation(true);
  const station = reach.station;
  if (!station) throw new Error("The station did not open.");
  const { code } = station.beginPairing();
  const paired = await callStation(port, station.fingerprint() ?? "", "/pair", {
    code,
    name: DEVICE_NAME,
  });
  expect(paired.status).toBe(200);
  await station.setAccount(ACCOUNT_NAME, ACCOUNT_PASSWORD);

  // 4. Another machine: her key for it, and the identity the user confirmed.
  const machine: Machine = {
    id: Fleet.newId(),
    name: "canarybox",
    host: "127.0.0.1",
    port: 2222,
    user: "nobody",
    lookWithoutAsking: false,
  };
  await config.update({ fleet: { ...config.value.fleet, machines: [machine] } });
  const fleet = daemon.getFleet();
  if (!fleet) throw new Error("The daemon has no fleet.");
  const publicKey = await fleet.publicKey(machine.id);
  await fleet.trust(machine.id, {
    fingerprints: ["ED25519 SHA256:canary"],
    lines: [HOST_KEY_LINE],
  });

  // 5. A2A: a message from an enrolled peer, whose nonce is remembered against replay.
  await config.update({
    listeners: {
      ...config.value.listeners,
      a2a: {
        enabled: true,
        lanOptIn: false,
        host: "127.0.0.1",
        port: 0,
        bearerToken: "astra_tok_canary_listener_1234567890",
        allowPublicRelay: false,
      },
    },
  });
  await daemon.syncListenersFromConfig();
  expect(daemon.getListenersStatus().a2a.running).toBe(true);
  const card = (await rpc(daemon, "ecosystem.a2a.card")({})) as {
    nodeId: string;
    url: string;
    certSha256: string;
  };
  const signing = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const tls = generateSelfSignedCertPem({
    commonName: NONCE_PEER,
    ipAddresses: ["127.0.0.1"],
    days: 2,
  });
  const enrolled = (await rpc(
    daemon,
    "ecosystem.a2a.enroll",
  )({
    card: {
      nodeId: NONCE_PEER,
      signingPublicKeyPem: signing.publicKey,
      tlsCertPem: tls.certPem,
      url: "https://127.0.0.1:9",
    },
    label: "nonce peer",
  })) as { inboundToken: string };
  expect(certDerSha256(new X509Certificate(tls.certPem).raw)).toHaveLength(64);
  const peer = new A2aTransport({
    nodeId: NONCE_PEER,
    host: "127.0.0.1",
    mode: "https",
    tls: { keyPem: tls.keyPem, certPem: tls.certPem, requestCert: true },
    pinnedPeersOnly: true,
    trustedPeerCerts: { [card.nodeId]: card.certSha256 },
    peerBearerTokens: { [card.nodeId]: enrolled.inboundToken },
    privateKeyPem: signing.privateKey,
    publicKeyPem: signing.publicKey,
  });
  const from = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const asked = await peer.send(card.url, {
    targetPeerId: card.nodeId,
    skillId: A2A_FREE_BUSY_SKILL,
    payload: {
      from: from.toISOString(),
      to: new Date(from.getTime() + 60 * 60 * 1000).toISOString(),
    },
  });
  expect(asked.error).toBeUndefined();
  expect(asked.ok).toBe(true);
  await peer.close();

  // 6. One search counted against the month's allowance.
  const budget = daemon.getSearchBudget();
  if (!budget) throw new Error("The daemon has no search budget.");
  expect(budget.take()).toBe(true);
  await budget.flush();

  return {
    workflowId: recorded.id,
    machine,
    publicKey,
    bundle: exported.bundle,
    nonces: { peerUrl: card.url },
  };
}

/** What `useEverything` made, for the checks that follow. */
export type Used = Awaited<ReturnType<typeof useEverything>>;

/** What is kept of it across a restart: enough to find each thing again. */
export interface Kept {
  workflowId: string;
  machine: Pick<Machine, "id">;
  publicKey: string;
  bundle: { signerPublicKeyPem: string };
}

/** The one recorded workflow's sealed file in `dataDir`: its name is random. */
export function sealedWorkflowFile(dataDir: string): string {
  const found = readdirSync(dataDir).filter((name) => /^workflow-[0-9a-f]{16}\.enc$/.test(name));
  expect(found, "one sealed workflow file, under a random name").toHaveLength(1);
  return found[0] ?? "";
}

/** The sealed files `useEverything` leaves in `dataDir`, each at its top level. */
export function sealedNames(used: Pick<Kept, "machine">, dataDir: string): string[] {
  return [
    "exclusions.enc",
    sealedWorkflowFile(dataDir),
    "workflows-signing-key.enc",
    "station-tls.enc",
    "station-devices.enc",
    "station-account.enc",
    `fleet-${used.machine.id}.enc`,
    "a2a-nonces.enc",
    "search-count.enc",
  ];
}

/** The readable files and folders an older version kept the same things in. */
export const LEGACY_NAMES = [
  "exclusions.json",
  "workflows",
  "station",
  "fleet",
  "a2a-nonces.json",
  "search-count.json",
  "daemon.token",
] as const;

/** A daemon started on the same data has all of what `useEverything` made. */
export async function expectEverythingBack(daemon: AstraDaemon, used: Kept): Promise<void> {
  const rules = daemon.getMemoryStore()?.getExclusionPolicy()?.listRules() ?? [];
  expect(rules.find((rule) => rule.id === "canary-rule")).toMatchObject({
    apps: [EXCLUDED_APP],
    reason: EXCLUDED_REASON,
  });
  const workflows = (await rpc(daemon, "workflow.list")({})) as {
    workflows: { id: string; name: string }[];
  };
  expect(workflows.workflows.map((w) => [w.id, w.name])).toEqual([
    [used.workflowId, WORKFLOW_NAME],
  ]);
  // The same signing key: another export carries the same public half.
  const again = (await rpc(daemon, "workflow.export")({ id: used.workflowId })) as {
    bundle: { signerPublicKeyPem: string };
  };
  expect(again.bundle.signerPublicKeyPem).toBe(used.bundle.signerPublicKeyPem);

  const reach = daemon.getReach();
  await reach?.setStation(true);
  expect(reach?.station?.devices().map((device) => device.name)).toEqual([DEVICE_NAME]);
  expect(reach?.station?.account.username).toBe(ACCOUNT_NAME);

  const fleet = daemon.getFleet();
  expect(await fleet?.isTrusted(used.machine.id)).toBe(true);
  expect(await fleet?.publicKey(used.machine.id)).toBe(used.publicKey);
  expect(daemon.getSearchBudget()?.status().used).toBe(1);
}

/**
 * What must not be found readable anywhere under the data folder after `useEverything`:
 * every word put in, her SSH public key's own text (its private half must not be findable
 * beside it), any key or certificate in PEM or OpenSSH form, and the search count's field.
 */
export function canaryNeedles(used: Pick<Used, "publicKey">): string[] {
  const publicBlob = used.publicKey.split(" ")[1] ?? "";
  expect(publicBlob.length).toBeGreaterThan(40);
  return [
    EXCLUDED_APP,
    EXCLUDED_REASON,
    WORKFLOW_NAME,
    WORKFLOW_STEP,
    DEVICE_NAME,
    ACCOUNT_NAME,
    HOST_KEY_LINE,
    "CanaryHostKeyLineQuoll",
    publicBlob,
    NONCE_PEER,
    "-----BEGIN",
    "PRIVATE KEY",
    '"used"',
  ];
}
