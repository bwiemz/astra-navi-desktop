import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateSelfSignedCertPem } from "../../src/core/selfSignedCert.ts";
import { loadOrCreateUserSyncIdentity } from "../../src/core/sync/memorySyncBridge.ts";
import { WorkflowRecorder } from "../../src/core/workflowRecorder.ts";
import { rpc } from "./keysAndCopiesRig.ts";
import type { PlainSwapRow } from "./plainSwapRig.ts";

/**
 * Kinds kept as keys or in folders of their own by an older version: the Station's and A2A's
 * TLS keys, a fleet machine's SSH keys, the A2A nonces, the sync identity, a mission step's
 * output, and recorded workflows. (The model key is read only by the app's main process, not
 * by her daemon: its swap is tested on `sealedModelKeyMaterial` itself, in
 * zpModelKeySealed.test.ts.)
 */

/** A PEM with a line of text before it, which PEM readers pass over: the canary rides there. */
const withCanary = (canary: string, pem: string): string => `Planted ${canary}\n${pem}`;

/**
 * A key file's shape around `body` (not a key). Its armour lines are put together here, so no
 * file holds them whole: secret scanners take those lines for a real private key.
 */
const keyShaped = (body: string): string => {
  const label = ["OPENSSH", "PRIVATE", "KEY"].join(" ");
  return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;
};

/** The certificate made with the planted A2A key, written beside it when she is asked. */
let a2aCertificate = "";

/** A recorded workflow as an older version kept it readable: `workflows/<id>.json`. */
async function plainWorkflow(canary: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-plain-workflow-"));
  try {
    const recorder = new WorkflowRecorder({ dataDir: dir });
    await recorder.startRecording({ name: `Workflow ${canary}` });
    await recorder.recordStep({
      tier: "os_api",
      tool: "calculate",
      args: { expression: "40 + 2" },
      preCheck: { kind: "always_pass" },
    });
    const spec = await recorder.stopRecording();
    return JSON.stringify({ ...spec, id: "planted-workflow" }, null, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export const KEYS_AND_FOLDERS_ROWS: readonly PlainSwapRow[] = [
  {
    kind: "a mission step's output",
    plain: "mission-artifacts/m-abc123/step-1-try-1.txt",
    bytes: (canary) => `Step output ${canary}\n`,
    trigger: async (daemon) => daemon.getMissionBoard()?.load(),
  },
  {
    kind: "the Station's certificate (with its key beside it)",
    plain: "station/cert.pem",
    removeSealed: ["station-tls.enc"],
    before: async (_daemon, rig) => {
      await mkdir(join(rig.dataDir, "station"), { recursive: true, mode: 0o700 });
      await writeFile(
        join(rig.dataDir, "station", "key.pem"),
        generateSelfSignedCertPem({ commonName: "planted" }).keyPem,
        { mode: 0o600 },
      );
    },
    bytes: (canary) =>
      withCanary(canary, generateSelfSignedCertPem({ commonName: "planted" }).certPem),
  },
  {
    kind: "a fleet machine's SSH key",
    plain: "fleet/0123456789abcdef/key",
    bytes: (canary) => keyShaped(canary),
  },
  {
    kind: "the A2A replay nonces",
    plain: "a2a-nonces.json",
    removeSealed: ["a2a-nonces.enc"],
    bytes: (canary) => JSON.stringify({ [canary]: Date.now() }),
  },
  {
    kind: "her A2A TLS key (with its certificate beside it)",
    plain: "a2a/key.pem",
    removeSealed: ["a2a-identity.enc"],
    bytes: (canary) => {
      const pair = generateSelfSignedCertPem({
        commonName: "planted",
        ipAddresses: ["127.0.0.1"],
        dnsNames: ["localhost"],
      });
      a2aCertificate = pair.certPem;
      return withCanary(canary, pair.keyPem);
    },
    // Her A2A identity is made the first time something asks for it.
    trigger: async (daemon, rig) => {
      await writeFile(join(rig.dataDir, "a2a", "cert.pem"), a2aCertificate, { mode: 0o600 });
      await rpc(daemon, "ecosystem.a2a.card", {});
    },
    seen: async (daemon) => rpc(daemon, "ecosystem.a2a.card", {}),
  },
  {
    kind: "this device's sync identity",
    plain: "sync-identity.json",
    removeSealed: ["sync-identity.enc"],
    bytes: (canary) => JSON.stringify(loadOrCreateUserSyncIdentity(`node-${canary}`), null, 2),
    seen: (daemon) => Promise.resolve(daemon.getSyncStatus()),
  },
  {
    kind: "a recorded workflow",
    plain: "workflows/planted-workflow.json",
    bytes: (canary) => plainWorkflow(canary).then((text) => Buffer.from(text)),
    seen: async (daemon) => rpc(daemon, "workflow.list", {}),
  },
];
