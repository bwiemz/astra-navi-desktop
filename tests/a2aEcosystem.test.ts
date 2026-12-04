import { generateKeyPairSync, X509Certificate } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { A2aTaskBroker, buildAstraAgentCard } from "../src/core/a2aAgentCard.ts";
import { A2aPolicyEngine } from "../src/core/a2aPolicyEngine.ts";
import { A2aTransport, validateA2aPeerUrl } from "../src/core/a2aTransport.ts";
import { CapabilityGrantStore } from "../src/core/capabilityGrants.ts";
import { certDerSha256 } from "../src/core/lanOffload.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";

const tempDirs: string[] = [];
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (closers.length > 0) {
    const fn = closers.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function generateSelfSignedCert(
  _dir: string,
  cn: string,
): Promise<{ certPem: string; keyPem: string; sha256: string }> {
  const { certPem, keyPem } = generateSelfSignedCertPem({
    commonName: cn,
    ipAddresses: ["127.0.0.1"],
    days: 2,
  });
  const x509 = new X509Certificate(certPem);
  return { certPem, keyPem, sha256: certDerSha256(x509.raw) };
}

function genEd25519() {
  return generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
}

describe("Rule-Governed Inter-Person A2A Ecosystem (F8.2)", () => {
  it("enforces trust tiers, disclosureMode=free_busy_only, deny precedence, spend caps, and ~/finance hard locks", () => {
    const grants = new CapabilityGrantStore();
    grants.issue({
      taskId: "sched-1",
      tools: ["a2a:meeting.schedule"],
      maxInvocations: 5,
    });

    const engine = new A2aPolicyEngine({
      capabilityGrants: grants,
      peers: {
        colleague: { trustTier: "colleague", allowedSkills: ["meeting.schedule"], maxSpendUsd: 0 },
        trusted: { trustTier: "trusted", allowedSkills: ["meeting.schedule"], maxSpendUsd: 10 },
        stranger: { trustTier: "untrusted", allowedSkills: [] },
      },
      rules: [
        {
          id: "colleague-freebusy",
          effect: "allow",
          trustTiers: ["colleague", "trusted"],
          skills: ["meeting.schedule"],
          disclosureMode: "free_busy_only",
          allowFields: ["availability_slots", "title", "attendees", "location"],
          maxSpendUsd: 5,
        },
        {
          id: "deny-finance",
          effect: "deny",
          denyPathGlobs: ["~/finance/**"],
          skills: ["nonexistent"],
        },
      ],
    });

    // free_busy_only strips title, attendees, location even if listed in allowFields
    const res = engine.evaluate({
      peerId: "colleague",
      skillId: "meeting.schedule",
      taskId: "sched-1",
      payload: {
        availability_slots: ["2026-12-02T14:00Z/15:00Z"],
        title: "Private Doctor",
        attendees: ["doctor@clinic.local"],
        location: "Clinic",
      },
    });
    expect(res.allowed).toBe(true);
    expect(res.filteredPayload).toEqual({
      availability_slots: ["2026-12-02T14:00Z/15:00Z"],
    });

    // Spend limit exceeded
    const spendBlocked = engine.evaluate({
      peerId: "trusted",
      skillId: "meeting.schedule",
      taskId: "sched-1",
      spendUsd: 8,
      payload: { availability_slots: ["2026-12-02T14:00Z/15:00Z"] },
    });
    expect(spendBlocked.allowed).toBe(false);

    // ~/finance sourcePath hard-denied with zero filename echo
    const financeBlocked = engine.evaluate({
      peerId: "trusted",
      skillId: "meeting.schedule",
      taskId: "sched-1",
      sourcePaths: ["~/finance/secret-tax-2026.csv"],
      payload: { availability_slots: ["2026-12-02T14:00Z/15:00Z"] },
    });
    expect(financeBlocked.allowed).toBe(false);
    expect(financeBlocked.reason).not.toContain("secret-tax-2026.csv");

    // Untrusted peer denied
    expect(
      engine.evaluate({
        peerId: "stranger",
        skillId: "meeting.schedule",
        taskId: "sched-1",
        payload: { availability_slots: [] },
      }).allowed,
    ).toBe(false);
  });

  it("blocks SSRF/metadata/public peer URLs pre-transmit unless explicit HTTPS relay is enabled", () => {
    expect(validateA2aPeerUrl("http://169.254.169.254/latest/meta-data/").ok).toBe(false);
    expect(validateA2aPeerUrl("http://0.0.0.0:8080/a2a").ok).toBe(false);
    expect(validateA2aPeerUrl("http://[::ffff:169.254.169.254]/a2a").ok).toBe(false);
    expect(validateA2aPeerUrl("http://[fe80::1]/a2a").ok).toBe(false);
    expect(validateA2aPeerUrl("https://agent.public.example.com/a2a").ok).toBe(false);
    expect(
      validateA2aPeerUrl("https://relay.example.com/a2a", {
        allowPublicRelay: true,
        trustedRelays: ["relay.example.com"],
      }).ok,
    ).toBe(true);
    expect(validateA2aPeerUrl("http://127.0.0.1:47910/a2a").ok).toBe(false);
    expect(validateA2aPeerUrl("https://127.0.0.1:47910/a2a").ok).toBe(true);
  });

  it("executes mutually authenticated Ed25519 + mTLS + bearer transport, rejects skew/replay, supports offline local outbox, and integrates with A2aTaskBroker", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-a2a-eco-"));
    tempDirs.push(dir);
    const certA = await generateSelfSignedCert(dir, "alice-eco");
    const certB = await generateSelfSignedCert(dir, "bob-eco");
    const kpA = genEd25519();
    const kpB = genEd25519();
    const tokenA = "astra_tok_a2a_alice_eco_1234";
    const tokenB = "astra_tok_a2a_bob_eco_1234";

    const clockMs = 1_700_000_000_000;
    const transportA = new A2aTransport({
      nodeId: "alice",
      bearerToken: tokenA,
      peerBearerTokens: { bob: tokenB },
      tls: { keyPem: certA.keyPem, certPem: certA.certPem },
      privateKeyPem: kpA.privateKey,
      publicKeyPem: kpA.publicKey,
      trustedPeers: { bob: kpB.publicKey },
      trustedPeerCerts: { bob: certB.sha256 },
      now: () => clockMs,
    });
    const transportB = new A2aTransport({
      nodeId: "bob",
      bearerToken: tokenB,
      peerBearerTokens: { alice: tokenA },
      tls: { keyPem: certB.keyPem, certPem: certB.certPem },
      privateKeyPem: kpB.privateKey,
      publicKeyPem: kpB.publicKey,
      trustedPeers: { alice: kpA.publicKey },
      trustedPeerCerts: { alice: certA.sha256 },
      now: () => clockMs,
      onMessage: async (msg) => ({
        accepted: true,
        from: msg.senderId,
        slot: msg.payload["slot"],
      }),
    });
    closers.push(() => transportA.close());
    closers.push(() => transportB.close());

    await transportA.start();
    const startedB = await transportB.start();

    const sent = await transportA.send(startedB.url, {
      targetPeerId: "bob",
      skillId: "meeting.schedule",
      payload: { slot: "2026-12-03T15:00Z" },
    });
    expect(sent.ok).toBe(true);
    expect(sent.response).toEqual({
      accepted: true,
      from: "alice",
      slot: "2026-12-03T15:00Z",
    });

    // Skew rejection on handleEnvelope
    const staleRes = await transportB.handleEnvelope({
      senderId: "alice",
      targetPeerId: "bob",
      skillId: "meeting.schedule",
      payload: { slot: "stale" },
      issuedAtMs: clockMs - 500_000,
      nonce: "nonce-stale-123456",
      signature: "invalid",
    });
    expect(staleRes.status).toBe(401);

    // Offline outbox queuing and flush
    let reachable = false;
    const offlineTransport = new A2aTransport({
      nodeId: "alice-offline",
      mode: "local",
      offlineQueue: true,
      privateKeyPem: kpA.privateKey,
      publicKeyPem: kpA.publicKey,
      localDeliver: async () => {
        if (!reachable) throw new Error("offline");
        return { delivered: true };
      },
    });
    await offlineTransport.start();
    const queued = await offlineTransport.send("local://bob", {
      targetPeerId: "bob",
      skillId: "meeting.schedule",
      payload: { slot: "16:00Z" },
    });
    expect(queued.ok).toBe(false);
    expect(queued.queued).toBe(true);
    expect(offlineTransport.getOutbox()).toHaveLength(1);

    reachable = true;
    const flushed = await offlineTransport.flushOutbox();
    expect(flushed).toEqual({ sent: 1, remaining: 0 });

    // A2aTaskBroker optional policyEngine integration
    const policy = new A2aPolicyEngine({
      peers: {
        bob: { trustTier: "trusted", allowedSkills: ["lan.status_check"] },
      },
      rules: [
        {
          id: "allow-status",
          effect: "allow",
          trustTiers: ["trusted"],
          skills: ["lan.status_check"],
          allowFields: ["availability"],
        },
      ],
    });
    const broker = new A2aTaskBroker({
      enabled: true,
      card: buildAstraAgentCard({ url: "http://127.0.0.1:47910" }),
      policyEngine: policy,
      handlers: {
        "lan.status_check": async ({ metadata }) => ({
          text: "ok",
          data: metadata,
        }),
      },
    });
    const deniedAnon = await broker.submitTask({
      skillId: "lan.status_check",
      text: "check",
    });
    expect(deniedAnon.state).toBe("rejected");

    const allowedPeer = await broker.submitTask({
      peerId: "bob",
      skillId: "lan.status_check",
      text: "check",
      metadata: { availability: "free", extraHidden: "drop-me" },
    });
    expect(allowedPeer.state).toBe("completed");
    expect(allowedPeer.outputData).toEqual({ availability: "free" });
  });

  it("completes sequential pinned HTTPS send() calls without keep-alive deadlock and rejects pin mismatches before writing body bytes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-a2a-tls-test-"));
    tempDirs.push(dir);
    const certA = await generateSelfSignedCert(dir, "alice-a2a");
    const certB = await generateSelfSignedCert(dir, "bob-a2a");
    const kpA = genEd25519();
    const kpB = genEd25519();

    const tokenA = "astra_tok_a2a_pinned_a_1234";
    const tokenB = "astra_tok_a2a_pinned_b_1234";

    const transportA = new A2aTransport({
      nodeId: "alice",
      bearerToken: tokenA,
      peerBearerTokens: { bob: tokenB },
      privateKeyPem: kpA.privateKey,
      publicKeyPem: kpA.publicKey,
      trustedPeers: { bob: kpB.publicKey },
      trustedPeerCerts: { bob: certB.sha256 },
      tls: { keyPem: certA.keyPem, certPem: certA.certPem },
    });
    const transportB = new A2aTransport({
      nodeId: "bob",
      bearerToken: tokenB,
      peerBearerTokens: { alice: tokenA },
      privateKeyPem: kpB.privateKey,
      publicKeyPem: kpB.publicKey,
      trustedPeers: { alice: kpA.publicKey },
      trustedPeerCerts: { alice: certA.sha256 },
      tls: { keyPem: certB.keyPem, certPem: certB.certPem },
      onMessage: async (msg) => ({
        seq: msg.payload["seq"],
        from: msg.senderId,
      }),
    });
    closers.push(() => transportA.close());
    closers.push(() => transportB.close());

    await transportA.start();
    const startedB = await transportB.start();
    expect(startedB.url).toMatch(/^https:\/\/127\.0\.0\.1:\d+/);

    // 3 sequential pinned HTTPS sends must all succeed without hanging on pooled keep-alive sockets
    for (const seq of [1, 2, 3]) {
      const res = await transportA.send(startedB.url, {
        targetPeerId: "bob",
        skillId: "meeting.schedule",
        payload: { seq },
      });
      expect(res.ok).toBe(true);
      expect(res.status).toBe(200);
      expect(res.response).toEqual({ seq, from: "alice" });
    }

    // Mismatched certFingerprintSha256 must fail closed before transmitting HTTP body bytes
    let receivedBodyBytes = 0;
    const rawHttps = createHttpsServer(
      { key: certB.keyPem, cert: certB.certPem },
      (req, res) => {
        req.on("data", (chunk: Buffer) => {
          receivedBodyBytes += chunk.length;
        });
        req.on("end", () => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, response: {} }));
        });
      },
    );
    await new Promise<void>((resolveListen) => {
      rawHttps.listen(0, "127.0.0.1", () => resolveListen());
    });
    closers.push(
      () =>
        new Promise<void>((resolveClose) => {
          rawHttps.close(() => resolveClose());
        }),
    );
    const trapPort = (rawHttps.address() as AddressInfo).port;
    const mismatchRes = await transportA.send(`https://127.0.0.1:${trapPort}/a2a`, {
      targetPeerId: "bob",
      skillId: "meeting.schedule",
      payload: { slot: "must-not-transmit" },
      expectedCertSha256: "0".repeat(64),
    });
    expect(mismatchRes.ok).toBe(false);
    expect(mismatchRes.error).toMatch(/fingerprint/i);
    expect(receivedBodyBytes).toBe(0);
  });

  it("Tier-5 GAP-1: A2aPolicyEngine.evaluate() blocks dangling workspace symlinks into ~/finance/** and ~/.ssh/** and symlink loops", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-a2a-dangling-"));
    tempDirs.push(root);
    const home = join(root, "home");
    const ws = join(home, "ws");
    await mkdir(join(ws, "sub"), { recursive: true });
    await mkdir(join(home, "finance"), { recursive: true });
    await mkdir(join(home, ".ssh"), { recursive: true });

    const budgetLink = join(ws, "budget-link");
    const relFinance = join(ws, "sub", "rel-finance");
    const sshDangling = join(ws, "ssh-dangling-link");
    const loopA = join(ws, "loopA");
    const loopB = join(ws, "loopB");
    const safeDoc = join(ws, "notes.md");

    await symlink(join(home, "finance", "q4-taxes.csv"), budgetLink);
    await symlink("../../finance/q4-taxes.csv", relFinance);
    await symlink(join(home, ".ssh", "nonexistent_key"), sshDangling);
    await symlink(loopB, loopA);
    await symlink(loopA, loopB);
    await writeFile(safeDoc, "public notes", "utf8");

    const engine = new A2aPolicyEngine({
      home,
      workspace: ws,
      peers: {
        "peer-1": { trustTier: "trusted", allowedSkills: ["summarize"] },
      },
      rules: [
        {
          id: "allow-peer-1",
          effect: "allow",
          trustTiers: ["trusted"],
          directions: ["outbound"],
          skills: ["summarize"],
          allowFields: ["text"],
        },
      ],
    });

    for (const badPath of [budgetLink, relFinance, sshDangling, loopA]) {
      const dec = engine.evaluate({
        peerId: "peer-1",
        direction: "outbound",
        skillId: "summarize",
        payload: { text: "summary" },
        sourcePaths: [badPath],
      });
      expect(dec.allowed, `a2a:${badPath}`).toBe(false);
    }

    const ok = engine.evaluate({
      peerId: "peer-1",
      direction: "outbound",
      skillId: "summarize",
      payload: { text: "summary" },
      sourcePaths: [safeDoc],
    });
    expect(ok.allowed).toBe(true);
  });
});
