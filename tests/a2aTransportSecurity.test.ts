import { generateKeyPairSync, randomBytes, sign, X509Certificate } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as tlsConnect } from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import { A2aPolicyEngine } from "../src/core/a2aPolicyEngine.ts";
import { A2aTransport, validateA2aPeerUrl, type A2aSignedEnvelope } from "../src/core/a2aTransport.ts";
import { CapabilityGrantStore } from "../src/core/capabilityGrants.ts";
import { certDerSha256 } from "../src/core/lanOffload.ts";
import { generateListenerToken } from "../src/core/listenerSecurity.ts";
import { canonicalJsonBytes } from "../src/core/pluginSdk.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";
import { collectConfigRedactionLists, buildRedactedSupportBundle } from "../src/core/supportBundle.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { topLevelFilesHolding } from "./helpers/sealedConfig.ts";
import { expectMode } from "./helpers/posixModes.ts";
import { chunkedPieces, filler, postInPieces } from "./helpers/rawHttpPost.ts";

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

function genEd25519() {
  return generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
}

function genCert(cn: string) {
  const { certPem, keyPem } = generateSelfSignedCertPem({
    commonName: cn,
    ipAddresses: ["127.0.0.1"],
    days: 2,
  });
  const sha256 = certDerSha256(new X509Certificate(certPem).raw);
  return { certPem, keyPem, sha256 };
}

function buildSignedEnvelope(
  senderId: string,
  targetPeerId: string,
  privateKeyPem: string,
  issuedAtMs: number,
  nonce = randomBytes(12).toString("hex"),
  payload: Record<string, unknown> = { slot: "14:00Z" },
): A2aSignedEnvelope {
  const unsigned = {
    senderId,
    targetPeerId,
    skillId: "meeting.schedule",
    payload,
    issuedAtMs,
    nonce,
  };
  const sig = sign(null, canonicalJsonBytes(unsigned), privateKeyPem).toString("base64");
  return { ...unsigned, signature: sig };
}

describe("A2aTransport & A2aPolicyEngine Security Hardening (F14d)", () => {
  it("rejects plain http: URLs, mode='http', and missing mTLS or bearer credentials", () => {
    expect(validateA2aPeerUrl("http://127.0.0.1:47824/a2a").ok).toBe(false);
    expect(validateA2aPeerUrl("http://192.168.1.50:47824/a2a").ok).toBe(false);
    expect(
      validateA2aPeerUrl("http://relay.example.com/a2a", { allowPublicRelay: true }).ok,
    ).toBe(false);
    expect(validateA2aPeerUrl("https://127.0.0.1:47824/a2a").ok).toBe(true);
    expect(validateA2aPeerUrl("https://192.168.1.50:47824/a2a").ok).toBe(true);

    const kp = genEd25519();
    const cert = genCert("a2a-cfg");

    expect(
      () =>
        new A2aTransport({
          nodeId: "n1",
          mode: "http" as never,
          bearerToken: "tok",
          tls: { keyPem: cert.keyPem, certPem: cert.certPem, caPem: cert.certPem },
          privateKeyPem: kp.privateKey,
          publicKeyPem: kp.publicKey,
        }),
    ).toThrow(/http/i);

    expect(
      () =>
        new A2aTransport({
          nodeId: "n1",
          bearerToken: "tok",
          privateKeyPem: kp.privateKey,
          publicKeyPem: kp.publicKey,
        }),
    ).toThrow(/mTLS|tls/i);

    expect(
      () =>
        new A2aTransport({
          nodeId: "n1",
          bearerToken: "tok",
          tls: { keyPem: cert.keyPem, certPem: cert.certPem },
          privateKeyPem: kp.privateKey,
          publicKeyPem: kp.publicKey,
        }),
    ).toThrow(/caPem|pinned/i);

    expect(
      () =>
        new A2aTransport({
          nodeId: "n1",
          tls: { keyPem: cert.keyPem, certPem: cert.certPem, caPem: cert.certPem },
          privateKeyPem: kp.privateKey,
          publicKeyPem: kp.publicKey,
        }),
    ).toThrow(/bearerToken/i);
  });

  it("enforces mandatory mTLS (CA and pinned client cert), senderId cert binding, and bearer token auth", async () => {
    const kpAlice = genEd25519();
    const kpBob = genEd25519();
    const kpServer = genEd25519();
    const certServer = genCert("server-a2a");
    const certAlice = genCert("alice-a2a");
    const certBob = genCert("bob-a2a");
    const certRogue = genCert("rogue-a2a");

    const tokAlice = "astra_tok_a2a_alice_sec_1234";
    const tokWrong = "astra_tok_a2a_wrong_guess_9999";

    const server = new A2aTransport({
      nodeId: "srv",
      bearerToken: tokAlice,
      tls: {
        keyPem: certServer.keyPem,
        certPem: certServer.certPem,
      },
      trustedPeers: {
        alice: kpAlice.publicKey,
        bob: kpBob.publicKey,
      },
      trustedPeerCerts: {
        alice: certAlice.sha256,
        bob: certBob.sha256,
      },
      privateKeyPem: kpServer.privateKey,
      publicKeyPem: kpServer.publicKey,
      onMessage: async (msg) => ({ okFrom: msg.senderId }),
    });
    closers.push(() => server.close());
    const started = await server.start();
    const targetUrl = new URL(started.url);

    const postRawHttps = (opts: {
      clientCert?: { certPem: string; keyPem: string };
      authHeader?: string;
      body: string;
    }): Promise<{ status: number; body: string }> =>
      new Promise((resolveReq, rejectReq) => {
        const req = httpsRequest(
          {
            hostname: "127.0.0.1",
            port: Number(targetUrl.port),
            path: "/a2a",
            method: "POST",
            ca: certServer.certPem,
            rejectUnauthorized: true,
            ...(opts.clientCert
              ? { cert: opts.clientCert.certPem, key: opts.clientCert.keyPem }
              : {}),
            headers: {
              "Content-Type": "application/json",
              "Content-Length": String(Buffer.byteLength(opts.body)),
              ...(opts.authHeader ? { Authorization: opts.authHeader } : {}),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => {
              resolveReq({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString("utf8"),
              });
            });
          },
        );
        req.on("error", rejectReq);
        req.write(opts.body);
        req.end();
      });

    const nowMs = Date.now();
    const aliceEnv = buildSignedEnvelope("alice", "srv", kpAlice.privateKey, nowMs);
    const bobEnv = buildSignedEnvelope("bob", "srv", kpBob.privateKey, nowMs);

    // 1. No client cert -> 401
    const noCert = await postRawHttps({
      authHeader: `Bearer ${tokAlice}`,
      body: JSON.stringify(aliceEnv),
    });
    expect(noCert.status).toBe(401);

    // 2. Rogue unpinned client cert -> 403
    const rogueCert = await postRawHttps({
      clientCert: certRogue,
      authHeader: `Bearer ${tokAlice}`,
      body: JSON.stringify(aliceEnv),
    });
    expect(rogueCert.status).toBe(403);

    // 3. Valid mTLS + valid Ed25519, but missing or wrong Bearer token -> 401 (no secret echo)
    const missingBearer = await postRawHttps({
      clientCert: certAlice,
      body: JSON.stringify(aliceEnv),
    });
    expect(missingBearer.status).toBe(401);

    const wrongBearer = await postRawHttps({
      clientCert: certAlice,
      authHeader: `Bearer ${tokWrong}`,
      body: JSON.stringify(aliceEnv),
    });
    expect(wrongBearer.status).toBe(401);
    expect(wrongBearer.body).not.toContain(tokAlice);
    expect(wrongBearer.body).not.toContain(tokWrong);

    // 4. Alice's valid mTLS cert attempting to send envelope claiming senderId: "bob" -> 403
    const spoofSender = await postRawHttps({
      clientCert: certAlice,
      authHeader: `Bearer ${tokAlice}`,
      body: JSON.stringify(bobEnv),
    });
    expect(spoofSender.status).toBe(403);
    expect(spoofSender.body).toMatch(/certificate does not match/i);

    // 5. Alice with matching cert + bearer + signature -> 200
    const okRes = await postRawHttps({
      clientCert: certAlice,
      authHeader: `Bearer ${tokAlice}`,
      body: JSON.stringify(aliceEnv),
    });
    expect(okRes.status).toBe(200);
    expect(JSON.parse(okRes.body)).toMatchObject({ ok: true, response: { okFrom: "alice" } });

    // 6. Server configured with caPem (CA-enforced TLS) rejects client without trusted CA cert at TLS layer
    const caServer = new A2aTransport({
      nodeId: "ca-srv",
      bearerToken: tokAlice,
      tls: {
        keyPem: certServer.keyPem,
        certPem: certServer.certPem,
        caPem: certAlice.certPem,
      },
      trustedPeers: { alice: kpAlice.publicKey },
      privateKeyPem: kpServer.privateKey,
      publicKeyPem: kpServer.publicKey,
    });
    closers.push(() => caServer.close());
    const caStarted = await caServer.start();
    const caPort = Number(new URL(caStarted.url).port);

    await expect(
      new Promise<number>((resolveRes, rejectRes) => {
        const req = httpsRequest(
          {
            hostname: "127.0.0.1",
            port: caPort,
            path: "/a2a",
            method: "POST",
            ca: certServer.certPem,
            cert: certRogue.certPem,
            key: certRogue.keyPem,
            headers: {
              "Content-Type": "application/json",
              "Content-Length": "2",
              Authorization: `Bearer ${tokAlice}`,
            },
          },
          (res) => {
            res.resume();
            if ((res.statusCode ?? 0) >= 400) {
              rejectRes(new Error(`Rejected with HTTP ${res.statusCode}`));
              return;
            }
            resolveRes(res.statusCode ?? 0);
          },
        );
        req.on("error", rejectRes);
        req.write("{}");
        req.end();
      }),
    ).rejects.toThrow();
  });

  it("persists replay nonces across transport restarts with 0600 permissions and prunes expired nonces", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-a2a-nonces-"));
    tempDirs.push(dir);
    const nonceStorePath = join(dir, "a2a-nonces.json");
    const kpAlice = genEd25519();
    const kpBob = genEd25519();
    const certBob = genCert("bob-nonce");
    const certAlice = genCert("alice-nonce");

    let clockMs = 1_700_000_000_000;
    const mkBob = () =>
      new A2aTransport({
        nodeId: "bob",
        bearerToken: "astra_tok_nonce_bob_1234",
        tls: { keyPem: certBob.keyPem, certPem: certBob.certPem, caPem: certAlice.certPem },
        trustedPeers: { alice: kpAlice.publicKey },
        privateKeyPem: kpBob.privateKey,
        publicKeyPem: kpBob.publicKey,
        nonceStorePath,
        maxSkewMs: 10_000,
        now: () => clockMs,
      });

    const bob1 = mkBob();
    const env = buildSignedEnvelope("alice", "bob", kpAlice.privateKey, clockMs, "durable-nonce-001");
    expect((await bob1.handleEnvelope(env)).status).toBe(200);
    expect((await bob1.handleEnvelope(env)).status).toBe(409);
    await bob1.close();

    // Verify 0o600 permissions on persisted nonce store
    await expectMode(nonceStorePath, 0o600);

    // Recreated A2aTransport rejects the same nonce within skew window
    const bob2 = mkBob();
    expect((await bob2.handleEnvelope(env)).status).toBe(409);
    await bob2.close();

    // Advance clock beyond 2 * maxSkewMs -> expired nonce pruned on load
    clockMs += 25_000;
    const bob3 = mkBob();
    const freshEnv = buildSignedEnvelope("alice", "bob", kpAlice.privateKey, clockMs, "durable-nonce-002");
    expect((await bob3.handleEnvelope(freshEnv)).status).toBe(200);
    await bob3.close();
    const stored = JSON.parse(await readFile(nonceStorePath, "utf8")) as Record<string, number>;
    expect(stored["alice:durable-nonce-001"]).toBeUndefined();
    expect(stored["alice:durable-nonce-002"]).toBeDefined();
  });

  it("enforces Slow-POST 408, oversized body 413, rate limits 429, outbound response-size caps, and timeouts", async () => {
    const kpA = genEd25519();
    const kpB = genEd25519();
    const certA = genCert("a2a-lim-a");
    const certB = genCert("a2a-lim-b");
    const tokB = generateListenerToken();
    // A second, weak token Bob also accepts (as if typed by hand).
    const weakTokB = "astra_tok_a2a_limits_b_1234";
    let nowMs = 5_000_000;

    const srvB = new A2aTransport({
      nodeId: "bob",
      bearerToken: tokB,
      tokens: [{ id: "weak", token: weakTokB, scopes: ["a2a:exchange"] }],
      tls: { keyPem: certB.keyPem, certPem: certB.certPem },
      trustedPeers: { alice: kpA.publicKey },
      trustedPeerCerts: { alice: certA.sha256 },
      privateKeyPem: kpB.privateKey,
      publicKeyPem: kpB.publicKey,
      maxPayloadBytes: 2048,
      maxResponseBytes: 2048,
      rateLimitPerMinute: 2,
      rateLimitNow: () => nowMs,
      headersTimeoutMs: 150,
      requestTimeoutMs: 200,
      onMessage: async () => ({ echo: "ok" }),
    });
    closers.push(() => srvB.close());
    const startedB = await srvB.start();
    const bPort = Number(new URL(startedB.url).port);

    // 1. Slow-POST over TLS returns 408 promptly
    const slowPost = await new Promise<{ elapsedMs: number; data: string }>((resolveTest, rejectTest) => {
      const startMs = Date.now();
      const chunks: Buffer[] = [];
      const sock = tlsConnect(
        {
          host: "127.0.0.1",
          port: bPort,
          ca: certB.certPem,
          cert: certA.certPem,
          key: certA.keyPem,
        },
        () => {
          sock.write(
            `POST /a2a HTTP/1.1\r\nHost: 127.0.0.1:${bPort}\r\nAuthorization: Bearer ${tokB}\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{"senderId":`,
          );
        },
      );
      const failTimer = setTimeout(() => {
        sock.destroy();
        rejectTest(new Error("A2A Slow-POST socket stayed open beyond 1500ms"));
      }, 1500);
      sock.on("data", (c: Buffer | string) =>
        chunks.push(typeof c === "string" ? Buffer.from(c) : c),
      );
      sock.on("close", () => {
        clearTimeout(failTimer);
        resolveTest({
          elapsedMs: Date.now() - startMs,
          data: Buffer.concat(chunks).toString("utf8"),
        });
      });
      sock.on("error", () => undefined);
    });
    expect(slowPost.elapsedMs).toBeLessThan(1500);
    expect(slowPost.data).toMatch(/^HTTP\/1\.1 408\b/);

    // 2. Oversized request body returns 413
    nowMs += 61_000;
    const hugeRes = await new Promise<number>((resolveRes, rejectRes) => {
      const bigBody = JSON.stringify({ pad: "x".repeat(3000) });
      const req = httpsRequest(
        {
          hostname: "127.0.0.1",
          port: bPort,
          path: "/a2a",
          method: "POST",
          ca: certB.certPem,
          cert: certA.certPem,
          key: certA.keyPem,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(Buffer.byteLength(bigBody)),
            Authorization: `Bearer ${tokB}`,
          },
        },
        (res) => {
          res.resume();
          resolveRes(res.statusCode ?? 0);
        },
      );
      req.on("error", rejectRes);
      req.write(bigBody);
      req.end();
    });
    expect(hugeRes).toBe(413);

    // 3. Rate limit returns 429 + Retry-After
    nowMs += 61_000;
    const clientA = new A2aTransport({
      nodeId: "alice",
      bearerToken: "astra_tok_a_unused_1234",
      peerBearerTokens: { bob: tokB },
      tls: { keyPem: certA.keyPem, certPem: certA.certPem },
      trustedPeers: { bob: kpB.publicKey },
      trustedPeerCerts: { bob: certB.sha256 },
      privateKeyPem: kpA.privateKey,
      publicKeyPem: kpA.publicKey,
      maxResponseBytes: 1024,
      requestTimeoutMs: 250,
    });
    for (let i = 0; i < 2; i += 1) {
      const ok = await clientA.send(startedB.url, {
        targetPeerId: "bob",
        skillId: "meeting.schedule",
        payload: { seq: i },
      });
      expect(ok.ok).toBe(true);
    }
    const limited = await clientA.send(startedB.url, {
      targetPeerId: "bob",
      skillId: "meeting.schedule",
      payload: { seq: 3 },
    });
    expect(limited.ok).toBe(false);
    expect(limited.status).toBe(429);

    // 3b. Failed sign-ins run out the per-address budget, but a peer that signs in is
    // never locked out by them (both come from 127.0.0.1 here).
    nowMs += 61_000;
    const guesser = new A2aTransport({
      nodeId: "alice",
      bearerToken: "astra_tok_a_unused_1234",
      peerBearerTokens: { bob: "astra_tok_wrong_guess_for_bob_1234" },
      tls: { keyPem: certA.keyPem, certPem: certA.certPem },
      trustedPeers: { bob: kpB.publicKey },
      trustedPeerCerts: { bob: certB.sha256 },
      privateKeyPem: kpA.privateKey,
      publicKeyPem: kpA.publicKey,
      requestTimeoutMs: 1000,
    });
    const guessStatuses: (number | undefined)[] = [];
    for (let i = 0; i < 61; i += 1) {
      const res = await guesser.send(startedB.url, {
        targetPeerId: "bob",
        skillId: "meeting.schedule",
        payload: { guess: i },
      });
      guessStatuses.push(res.status);
    }
    expect(guessStatuses[0]).toBe(401);
    expect(guessStatuses.at(-1)).toBe(429);
    // Over the budget, guessing the weak token right gets the same 429 as guessing wrong.
    const weakClient = new A2aTransport({
      nodeId: "alice",
      bearerToken: "astra_tok_a_unused_1234",
      peerBearerTokens: { bob: weakTokB },
      tls: { keyPem: certA.keyPem, certPem: certA.certPem },
      trustedPeers: { bob: kpB.publicKey },
      trustedPeerCerts: { bob: certB.sha256 },
      privateKeyPem: kpA.privateKey,
      publicKeyPem: kpA.publicKey,
      requestTimeoutMs: 1000,
    });
    const weakOverBudget = await weakClient.send(startedB.url, {
      targetPeerId: "bob",
      skillId: "meeting.schedule",
      payload: { weak: true },
    });
    expect(weakOverBudget.status).toBe(429);
    const signedIn = await clientA.send(startedB.url, {
      targetPeerId: "bob",
      skillId: "meeting.schedule",
      payload: { afterGuesses: true },
    });
    expect(signedIn.ok).toBe(true);

    // 4. Outbound response-size cap & requestTimeoutMs against misbehaving peer
    const bloatedHttps = createHttpsServer({ key: certB.keyPem, cert: certB.certPem }, (_req, res) => {
      const big = JSON.stringify({ ok: true, response: { blob: "B".repeat(4096) } });
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": String(big.length) });
      res.end(big);
    });
    await new Promise<void>((r) => bloatedHttps.listen(0, "127.0.0.1", () => r()));
    closers.push(() => new Promise<void>((r) => bloatedHttps.close(() => r())));
    const bloatPort = (bloatedHttps.address() as AddressInfo).port;
    const bloatedRes = await clientA.send(`https://127.0.0.1:${bloatPort}/a2a`, {
      targetPeerId: "bob",
      skillId: "meeting.schedule",
      payload: { check: "size" },
    });
    expect(bloatedRes.ok).toBe(false);
    expect(bloatedRes.error).toMatch(/exceeded maximum allowed size/i);

    const stalledHttps = createHttpsServer({ key: certB.keyPem, cert: certB.certPem }, () => {
      // Intentionally never respond
    });
    await new Promise<void>((r) => stalledHttps.listen(0, "127.0.0.1", () => r()));
    closers.push(() => new Promise<void>((r) => stalledHttps.close(() => r())));
    const stallPort = (stalledHttps.address() as AddressInfo).port;
    const stallRes = await clientA.send(`https://127.0.0.1:${stallPort}/a2a`, {
      targetPeerId: "bob",
      skillId: "meeting.schedule",
      payload: { check: "timeout" },
    });
    expect(stallRes.ok).toBe(false);
    expect(stallRes.error).toMatch(/timed out/i);
  });

  it("reads a refused body to its end before the 413, so the peer gets the 413 rather than a reset", async () => {
    // Answering while the peer is still sending, then closing, resets the connection, and a
    // reset makes the peer's system throw away the 413 it has not read yet (at once on Windows).
    const kpA = genEd25519();
    const kpB = genEd25519();
    const certA = genCert("a2a-heard-out-a");
    const certB = genCert("a2a-heard-out-b");
    const tokB = generateListenerToken();
    const srvB = new A2aTransport({
      nodeId: "bob",
      bearerToken: tokB,
      tls: { keyPem: certB.keyPem, certPem: certB.certPem },
      trustedPeers: { alice: kpA.publicKey },
      trustedPeerCerts: { alice: certA.sha256 },
      privateKeyPem: kpB.privateKey,
      publicKeyPem: kpB.publicKey,
      maxPayloadBytes: 2048,
      onMessage: async () => ({ echo: "ok" }),
    });
    closers.push(() => srvB.close());
    const bPort = Number(new URL((await srvB.start()).url).port);
    const asAlice = () =>
      tlsConnect({
        host: "127.0.0.1",
        port: bPort,
        ca: certB.certPem,
        cert: certA.certPem,
        key: certA.keyPem,
      });
    const head =
      `POST /a2a HTTP/1.1\r\nHost: 127.0.0.1:${bPort}\r\n` +
      `Authorization: Bearer ${tokB}\r\nContent-Type: application/json\r\n`;

    // 5 KiB: over the 2 KiB cap, well within what is read so that the refusal can be read.
    const { pieces, length } = filler(5, 1024);
    const declared = await postInPieces(
      asAlice,
      `${head}Content-Length: ${length}\r\n\r\n`,
      pieces,
    );
    expect(declared.statusLine).toMatch(/^HTTP\/1\.1 413 /);
    expect(declared.received).toMatch(/\r\nconnection: close\r\n/i);
    expect(declared).toMatchObject({ error: null, sentAll: true });

    const chunked = await postInPieces(
      asAlice,
      `${head}Transfer-Encoding: chunked\r\n\r\n`,
      chunkedPieces(pieces),
    );
    expect(chunked.statusLine).toMatch(/^HTTP\/1\.1 413 /);
    expect(chunked).toMatchObject({ error: null, sentAll: true });

    // What is read for a refusal is bounded: a body declared past the bound is cut off.
    const huge = filler(40, 64 * 1024);
    const cut = await postInPieces(
      asAlice,
      `${head}Content-Length: ${huge.length}\r\n\r\n`,
      huge.pieces,
    );
    // Its 413 may be lost to the reset (on Windows it is), so only the cut itself is checked.
    expect(cut.sentAll).toBe(false);
  });

  it("withholds an answer holding a credential even with no policy engine in front (A2aTransport alone)", async () => {
    const kpPeer = genEd25519();
    const kpServer = genEd25519();
    const certServer = genCert("a2a-answer-guard-srv");
    const certPeer = genCert("a2a-answer-guard-peer");
    const tok = "astra_tok_a2a_answer_guard_1234";
    let answer: Record<string, unknown> = { slot: "14:00Z" };
    const server = new A2aTransport({
      nodeId: "srv",
      bearerToken: tok,
      tls: { keyPem: certServer.keyPem, certPem: certServer.certPem },
      trustedPeers: { peer: kpPeer.publicKey },
      trustedPeerCerts: { peer: certPeer.sha256 },
      privateKeyPem: kpServer.privateKey,
      publicKeyPem: kpServer.publicKey,
      onMessage: async () => answer,
    });
    closers.push(() => server.close());
    const { url } = await server.start();
    const target = new URL(url);
    const ask = (): Promise<{ status: number; body: string }> =>
      new Promise((resolveReq, rejectReq) => {
        const body = JSON.stringify(
          buildSignedEnvelope("peer", "srv", kpPeer.privateKey, Date.now()),
        );
        const req = httpsRequest(
          {
            hostname: "127.0.0.1",
            port: Number(target.port),
            path: "/a2a",
            method: "POST",
            ca: certServer.certPem,
            cert: certPeer.certPem,
            key: certPeer.keyPem,
            headers: {
              "Content-Type": "application/json",
              "Content-Length": String(Buffer.byteLength(body)),
              Authorization: `Bearer ${tok}`,
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () =>
              resolveReq({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }),
            );
          },
        );
        req.on("error", rejectReq);
        req.end(body);
      });

    expect((await ask()).status).toBe(200);
    const blocked = {
      status: 500,
      body: JSON.stringify({
        ok: false,
        error: "Blocked outbound A2A response containing sensitive data.",
      }),
    };
    // A credential by its value, and a private field by its name.
    answer = { slot: "14:00Z", note: "the router password: Hunter2-Blue-Sky" };
    expect(await ask()).toEqual(blocked);
    answer = { slot: "14:00Z", apiKey: "not-even-a-real-one" };
    expect(await ask()).toEqual(blocked);

    // An answer that cannot be made: the peer hears that, and only the log says why.
    const logged = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    answer = Object.defineProperty({}, "slot", {
      enumerable: true,
      get: () => {
        throw new Error("EACCES: permission denied, open '/home/someone/Private/diary.ics'");
      },
    });
    expect(await ask()).toEqual({
      status: 500,
      body: JSON.stringify({
        ok: false,
        code: "internal_error",
        error: "Something went wrong on this computer.",
      }),
    });
    expect(logged.mock.calls.join("\n")).toContain("diary.ics");
    logged.mockRestore();
  });

  it("blocks A2aPolicyEngine and A2aTransport under handsOff and visualTaint latches", async () => {
    const grants = new CapabilityGrantStore();
    grants.issue({
      taskId: "t-a2a-taint",
      tools: ["a2a:meeting.schedule"],
      maxInvocations: 5,
      allowUnderReadOutsideText: true,
    });
    let handsOff = false;
    let visualTaint = true;

    const engine = new A2aPolicyEngine({
      capabilityGrants: grants,
      policyContext: () => ({ workspace: process.cwd(), handsOff, visualTaint }),
      peers: { bob: { trustTier: "trusted", allowedSkills: ["meeting.schedule"] } },
      rules: [{ id: "allow-bob", effect: "allow", trustTiers: ["trusted"], skills: ["meeting.schedule"] }],
    });

    const visBlocked = engine.evaluate({
      peerId: "bob",
      skillId: "meeting.schedule",
      taskId: "t-a2a-taint",
      payload: { slot: "10:00Z" },
    });
    expect(visBlocked.allowed).toBe(false);
    expect(visBlocked.reason).toMatch(/visual taint/i);

    visualTaint = false;
    handsOff = true;
    const hoBlocked = engine.evaluate({
      peerId: "bob",
      skillId: "meeting.schedule",
      taskId: "t-a2a-taint",
      payload: { slot: "10:00Z" },
    });
    expect(hoBlocked.allowed).toBe(false);
    expect(hoBlocked.reason).toMatch(/hands-off/i);

    const kp = genEd25519();
    const cert = genCert("a2a-taint-tx");
    const tx = new A2aTransport({
      nodeId: "n1",
      bearerToken: "tok",
      tls: { keyPem: cert.keyPem, certPem: cert.certPem, caPem: cert.certPem },
      privateKeyPem: kp.privateKey,
      publicKeyPem: kp.publicKey,
      policyContext: { workspace: process.cwd(), visualTaint: true },
    });
    const sendBlocked = await tx.send("https://127.0.0.1:47824/a2a", {
      skillId: "meeting.schedule",
      payload: { slot: "10:00Z" },
    });
    expect(sendBlocked.ok).toBe(false);
    expect(sendBlocked.status).toBe(403);
  });

  it("wires HTTPS + mTLS + bearer token through AstraDaemon and scrubs keyPem in support bundles", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-daemon-a2a-mtls-"));
    tempDirs.push(dir);

    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    try {
      const bearer = "astra_tok_daemon_a2a_mtls_123456";
      await daemon.getConfigStore().update({
        listeners: {
          ...daemon.getConfigStore().value.listeners,
          a2a: {
            enabled: true,
            lanOptIn: false,
            host: "127.0.0.1",
            port: 0,
            bearerToken: bearer,
            allowPublicRelay: false,
          },
        },
      });
      await daemon.syncListenersFromConfig();

      const status = daemon.getListenersStatus().a2a;
      expect(status.running).toBe(true);
      expect(status.baseUrl).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/);
      if (!status.baseUrl) throw new Error("Missing A2A baseUrl");

      // The TLS key lives only in the sealed A2A identity: never as a plaintext file.
      expect(existsSync(join(dir, "a2a", "key.pem"))).toBe(false);
      // Her settings are sealed whole: there is no config.json, and no file holds the key.
      expect(existsSync(join(dir, "config.json"))).toBe(false);
      expect(topLevelFilesHolding(dir, "PRIVATE KEY")).toEqual([]);
      const rpc = (method: string) => {
        const handler = daemon.getRegisteredRpcHandler(method);
        if (!handler) throw new Error(`Missing RPC ${method}`);
        return async (params: Record<string, unknown>): Promise<unknown> =>
          handler(params, { emitEvent: () => undefined });
      };
      const card = (await rpc("ecosystem.a2a.card")({})) as { tlsCertPem: string };
      const daemonCertPem = card.tlsCertPem;
      // Only an enrolled peer's pinned certificate gets past mTLS.
      const peerTls = genCert("enrolled-test-peer");
      const peerSigning = genEd25519();
      await rpc("ecosystem.a2a.enroll")({
        card: {
          nodeId: "enrolled-test-peer",
          signingPublicKeyPem: peerSigning.publicKey,
          tlsCertPem: peerTls.certPem,
          url: "https://127.0.0.1:9",
        },
        label: "Test peer",
      });
      const target = new URL(status.baseUrl);

      // Unauthenticated (no client cert) fails mTLS handshake/auth
      await expect(
        new Promise<number>((resolveRes, rejectRes) => {
          const req = httpsRequest(
            {
              hostname: "127.0.0.1",
              port: Number(target.port),
              path: "/a2a",
              method: "POST",
              ca: daemonCertPem,
              headers: {
                "Content-Type": "application/json",
                "Content-Length": "2",
                Authorization: `Bearer ${bearer}`,
              },
            },
            (res) => {
              res.resume();
              if ((res.statusCode ?? 0) >= 400) {
                rejectRes(new Error(`Rejected with HTTP ${res.statusCode}`));
                return;
              }
              resolveRes(res.statusCode ?? 0);
            },
          );
          req.on("error", rejectRes);
          req.write("{}");
          req.end();
        }),
      ).rejects.toThrow();

      const postWithCert = (clientCert: { certPem: string; keyPem: string }) =>
        new Promise<number>((resolveStatus, rejectStatus) => {
          const req = httpsRequest(
            {
              hostname: "127.0.0.1",
              port: Number(target.port),
              path: "/a2a",
              method: "POST",
              ca: daemonCertPem,
              cert: clientCert.certPem,
              key: clientCert.keyPem,
              headers: { "Content-Type": "application/json", "Content-Length": "2" },
            },
            (res) => {
              res.resume();
              resolveStatus(res.statusCode ?? 0);
            },
          );
          req.on("error", rejectStatus);
          req.write("{}");
          req.end();
        });
      // An enrolled peer's pinned client cert without a bearer token returns 401
      expect(await postWithCert(peerTls)).toBe(401);
      // A certificate nobody enrolled is refused before the token is even looked at
      expect(await postWithCert(genCert("stranger"))).toBe(403);

      // Support bundle scrubbing catches A2A bearerToken, privateKeyPem, and keyPem
      const redactions = collectConfigRedactionLists({
        listeners: {
          a2a: {
            bearerToken: bearer,
            privateKeyPem: "ED25519-PRIV-SECRET-999",
            keyPem: "EC-TLS-KEY-SECRET-888",
          },
        },
      });
      const bundle = buildRedactedSupportBundle({
        appVersion: "1.0.0-rc.1",
        edition: "test",
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        credentialLiterals: redactions.credentials,
        recentErrors: [
          `A2A leak bearer=${bearer}`,
          "A2A leak priv=ED25519-PRIV-SECRET-999",
          "A2A leak tls=EC-TLS-KEY-SECRET-888",
        ],
      });
      const rawBundle = JSON.stringify(bundle);
      expect(rawBundle).not.toContain(bearer);
      expect(rawBundle).not.toContain("ED25519-PRIV-SECRET-999");
      expect(rawBundle).not.toContain("EC-TLS-KEY-SECRET-888");
    } finally {
      await daemon.stop();
    }
  });

  it("honors explicit maxConnections: 2 (rejecting a 3rd concurrent socket) and defaults to 64 when omitted", async () => {
    const kpServer = genEd25519();
    const certServer = genCert("a2a-conn-srv");
    const certClient = genCert("a2a-conn-cli");
    const tok = "astra_tok_a2a_conn_cap_1234";

    const defaultServer = new A2aTransport({
      nodeId: "srv-default-cap",
      bearerToken: tok,
      tls: {
        keyPem: certServer.keyPem,
        certPem: certServer.certPem,
        caPem: certClient.certPem,
      },
      privateKeyPem: kpServer.privateKey,
      publicKeyPem: kpServer.publicKey,
    });
    closers.push(() => defaultServer.close());
    await defaultServer.start();
    const defaultHttpsServer = (defaultServer as unknown as { server: { maxConnections: number } }).server;
    expect(defaultHttpsServer.maxConnections).toBe(64);

    const cappedServer = new A2aTransport({
      nodeId: "srv-capped-2",
      bearerToken: tok,
      maxConnections: 2,
      tls: {
        keyPem: certServer.keyPem,
        certPem: certServer.certPem,
        caPem: certClient.certPem,
      },
      privateKeyPem: kpServer.privateKey,
      publicKeyPem: kpServer.publicKey,
    });
    closers.push(() => cappedServer.close());
    const started = await cappedServer.start();
    const cappedHttpsServer = (cappedServer as unknown as { server: { maxConnections: number } }).server;
    expect(cappedHttpsServer.maxConnections).toBe(2);

    const target = new URL(started.url);
    const heldSockets: ReturnType<typeof tlsConnect>[] = [];
    closers.push(async () => {
      for (const s of heldSockets) s.destroy();
      heldSockets.length = 0;
    });

    const openHeldTls = () =>
      new Promise<ReturnType<typeof tlsConnect>>((resolveSock, rejectSock) => {
        const sock = tlsConnect({
          host: "127.0.0.1",
          port: Number(target.port),
          ca: certServer.certPem,
          cert: certClient.certPem,
          key: certClient.keyPem,
          rejectUnauthorized: true,
        });
        sock.once("secureConnect", () => resolveSock(sock));
        sock.once("error", rejectSock);
      });

    heldSockets.push(await openHeldTls());
    heldSockets.push(await openHeldTls());

    let thirdRejected = false;
    try {
      const status = await new Promise<number>((resolveRes, rejectRes) => {
        const req = httpsRequest(
          {
            hostname: "127.0.0.1",
            port: Number(target.port),
            path: "/a2a",
            method: "POST",
            ca: certServer.certPem,
            cert: certClient.certPem,
            key: certClient.keyPem,
            headers: {
              "Content-Type": "application/json",
              "Content-Length": "2",
              Authorization: `Bearer ${tok}`,
            },
          },
          (res) => {
            res.resume();
            resolveRes(res.statusCode ?? 0);
          },
        );
        req.setTimeout(800, () => {
          req.destroy(new Error("Timed out waiting on 3rd connection"));
        });
        req.on("error", rejectRes);
        req.write("{}");
        req.end();
      });
      if (status === 429 || status === 503) {
        thirdRejected = true;
      }
    } catch {
      thirdRejected = true;
    }
    expect(thirdRejected).toBe(true);
  });
});
