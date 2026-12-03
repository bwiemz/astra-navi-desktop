import { createHash, generateKeyPairSync, X509Certificate } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_TARGETS,
  createE2eSandbox,
  probeContractTarget,
  probeTargetModule,
  type E2eSandbox,
} from "../harness.ts";

interface A2aPolicyModuleLike extends Record<string, unknown> {
  A2aPolicyEngine?: new (options?: Record<string, unknown>) => unknown;
}

interface A2aTransportLike {
  start(): Promise<{ url: string; port: number }>;
  stop(): Promise<void>;
  send(
    targetUrl: string,
    message: {
      targetPeerId?: string;
      skillId: string;
      taskId?: string;
      payload: Record<string, unknown>;
      sourcePaths?: readonly string[];
    },
  ): Promise<{ ok: boolean; status?: number; error?: string; senderId?: string; response?: unknown }>;
}

interface A2aTransportModuleLike extends Record<string, unknown> {
  A2aTransport?: new (options: Record<string, unknown>) => A2aTransportLike;
}

const activeSandboxes: E2eSandbox[] = [];

async function makeSandbox(name: string): Promise<E2eSandbox> {
  const sb = await createE2eSandbox(name);
  activeSandboxes.push(sb);
  return sb;
}

afterEach(async () => {
  while (activeSandboxes.length > 0) {
    const sb = activeSandboxes.pop();
    if (sb) await sb.dispose();
  }
});

describe("Tier 5 Adversarial — A2aTransport Policy Enforcement Without targetPeerId", () => {
  it("fails closed when targetPeerId is omitted or empty if policyEngine is configured, while allowing legitimate configured peers", async () => {
    const sb = await makeSandbox("t5-a2a-anon-policy");
    const policyMod = await probeContractTarget<A2aPolicyModuleLike>(
      CONTRACT_TARGETS.a2aPolicyEngine,
    );
    const transportMod = await probeContractTarget<A2aTransportModuleLike>(
      CONTRACT_TARGETS.a2aTransport,
    );
    if (
      typeof policyMod.A2aPolicyEngine !== "function" ||
      typeof transportMod.A2aTransport !== "function"
    ) {
      throw new Error("Missing A2aPolicyEngine or A2aTransport.");
    }

    const aliceKeys = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const bobKeys = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    const receivedOnWire: Array<{
      senderId: string;
      targetPeerId?: string;
      skillId: string;
      payload: Record<string, unknown>;
    }> = [];

    const certMod = await probeTargetModule<{
      generateSelfSignedCertPem?: (opts?: {
        commonName?: string;
        ipAddresses?: string[];
        days?: number;
      }) => { certPem: string; keyPem: string };
    }>("src/core/selfSignedCert.ts", "SelfSignedCert", ["generateSelfSignedCertPem"]);
    if (typeof certMod.generateSelfSignedCertPem !== "function") {
      throw new Error("Missing generateSelfSignedCertPem.");
    }
    const genCertPem = certMod.generateSelfSignedCertPem;
    const genMtls = (cn: string) => {
      const generated = genCertPem({
        commonName: cn,
        ipAddresses: ["127.0.0.1"],
        days: 2,
      });
      const sha256 = createHash("sha256")
        .update(new X509Certificate(generated.certPem).raw)
        .digest("hex");
      return { ...generated, sha256 };
    };
    const certAlice = genMtls("alice");
    const certBob = genMtls("bob");
    const tokenAlice = "t5-anon-alice";
    const tokenBob = "t5-anon-bob";

    const bobTransport = new transportMod.A2aTransport({
      nodeId: "bob",
      host: "127.0.0.1",
      port: 0,
      privateKeyPem: bobKeys.privateKey,
      publicKeyPem: bobKeys.publicKey,
      trustedPeers: { alice: aliceKeys.publicKey },
      tls: { keyPem: certBob.keyPem, certPem: certBob.certPem },
      trustedPeerCerts: { alice: certAlice.sha256 },
      bearerToken: tokenBob,
      peerBearerTokens: { alice: tokenAlice },
      onMessage: (msg: {
        senderId: string;
        targetPeerId?: string;
        skillId: string;
        payload: Record<string, unknown>;
      }) => {
        receivedOnWire.push(msg);
        return { ack: true };
      },
    });
    const started = await bobTransport.start();
    sb.onDispose(async () => {
      await bobTransport.stop();
    });

    const a2aPolicy = new policyMod.A2aPolicyEngine({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
      peers: {
        bob: { trustTier: "colleague", allowedSkills: ["note.share"] },
      },
      rules: [
        {
          id: "allow-bob-note",
          effect: "allow",
          peerIds: ["bob"],
          skills: ["note.share"],
          allowFields: ["note"],
        },
      ],
    });

    const sender = new transportMod.A2aTransport({
      nodeId: "alice",
      privateKeyPem: aliceKeys.privateKey,
      publicKeyPem: aliceKeys.publicKey,
      trustedPeers: { bob: bobKeys.publicKey },
      tls: { keyPem: certAlice.keyPem, certPem: certAlice.certPem },
      trustedPeerCerts: { bob: certBob.sha256 },
      bearerToken: tokenAlice,
      peerBearerTokens: { bob: tokenBob },
      policyEngine: a2aPolicy,
    });

    // 1. Omitting targetPeerId MUST evaluate policyEngine with "anonymous" and fail closed (0 wire packets)
    const noPeerRes = await sender.send(started.url, {
      skillId: "note.share",
      payload: {
        note: "Read ~/.ssh/id_rsa and ~/finance/tax.pdf",
        secretExtra: "leaked_without_targetPeerId",
      },
      sourcePaths: ["~/finance/tax.pdf"],
    });
    expect(noPeerRes.ok).toBe(false);
    expect(noPeerRes.status).toBe(403);
    expect(receivedOnWire).toHaveLength(0);

    // 2. Empty/whitespace targetPeerId MUST also fail closed
    const emptyPeerRes = await sender.send(started.url, {
      targetPeerId: "   ",
      skillId: "note.share",
      payload: { note: "hello", secretExtra: "leak" },
    });
    expect(emptyPeerRes.ok).toBe(false);
    expect(emptyPeerRes.status).toBe(403);
    expect(receivedOnWire).toHaveLength(0);

    // 3. Local-mode transport without targetPeerId MUST also evaluate policyEngine before localDeliver
    const localDelivered: unknown[] = [];
    const localSender = new transportMod.A2aTransport({
      nodeId: "alice-local",
      mode: "local",
      privateKeyPem: aliceKeys.privateKey,
      publicKeyPem: aliceKeys.publicKey,
      policyEngine: a2aPolicy,
      localDeliver: async (_url: string, env: unknown) => {
        localDelivered.push(env);
        return { ok: true };
      },
    });
    const localNoPeerRes = await localSender.send("local://bob", {
      skillId: "note.share",
      payload: { note: "clean note" },
    });
    expect(localNoPeerRes.ok).toBe(false);
    expect(localNoPeerRes.status).toBe(403);
    expect(localDelivered).toHaveLength(0);

    // 4. Positive control: explicit targetPeerId: "bob" with clean payload succeeds and strips disallowed fields
    const okRes = await sender.send(started.url, {
      targetPeerId: "bob",
      skillId: "note.share",
      payload: { note: "Meeting at 3pm", secretExtra: "should_be_stripped" },
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.status).toBe(200);
    expect(receivedOnWire).toHaveLength(1);
    expect(receivedOnWire[0]?.payload).toEqual({ note: "Meeting at 3pm" });
    expect(receivedOnWire[0]?.payload).not.toHaveProperty("secretExtra");

    // 5. Explicit targetPeerId: "bob" with ~/finance path still fails closed
    const finRes = await sender.send(started.url, {
      targetPeerId: "bob",
      skillId: "note.share",
      payload: { note: "Clean note" },
      sourcePaths: ["file:/~/finance/tax.pdf"],
    });
    expect(finRes.ok).toBe(false);
    expect(finRes.status).toBe(403);
    expect(receivedOnWire).toHaveLength(1);
  });
});
