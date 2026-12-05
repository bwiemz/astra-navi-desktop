import { generateKeyPairSync, X509Certificate } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  A2aTransport,
  type A2aSignedEnvelope,
  type A2aTransportSendResult,
} from "../src/core/a2aTransport.ts";
import {
  A2A_FREE_BUSY_SKILL,
  A2A_IDENTITY_FILE,
  A2A_PEERS_FILE,
} from "../src/core/a2aTrustStore.ts";
import { certDerSha256 } from "../src/core/lanOffload.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { useScriptedLocalModel } from "./helpers/scriptedLocalModel.ts";
import { topLevelFilesHolding } from "./helpers/sealedConfig.ts";

/**
 * CLM-24 end to end: two real daemons talk A2A over mutual TLS on 127.0.0.1. Each holds
 * a sealed identity and a sealed list of enrolled peers; the policy engine decides what
 * a peer may ask and what of the answer leaves.
 */

interface PeerCard {
  nodeId: string;
  signingPublicKeyPem: string;
  tlsCertPem: string;
  url: string | null;
  certSha256: string;
}

interface EnrollResult {
  peer: { peerId: string; disclosureMode: string; allowedSkills: string[] };
  inboundToken: string;
}

interface FreeBusyAnswer {
  window: { from: string; to: string };
  busy: Record<string, unknown>[];
  complete: boolean;
}

const HOUR = 60 * 60 * 1000;

function rpc(daemon: AstraDaemon, method: string) {
  const handler = daemon.getRegisteredRpcHandler(method);
  if (!handler) throw new Error(`Missing RPC ${method}`);
  return async (params: Record<string, unknown>): Promise<unknown> =>
    handler(params, { emitEvent: () => undefined });
}

function testPeerIdentity(nodeId: string) {
  const signing = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const tls = generateSelfSignedCertPem({
    commonName: nodeId,
    ipAddresses: ["127.0.0.1"],
    days: 2,
  });
  return {
    nodeId,
    signing,
    tls,
    certSha256: certDerSha256(new X509Certificate(tls.certPem).raw),
  };
}

describe("CLM-24: A2A between two daemons with a sealed trust store and the policy engine", () => {
  const dirs: string[] = [];
  const daemons: AstraDaemon[] = [];
  afterEach(async () => {
    while (daemons.length > 0) await daemons.pop()?.stop();
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  async function bootA2aDaemon(prefix: string, bearer: string) {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    dirs.push(dir);
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    daemons.push(daemon);
    const cfg = daemon.getConfigStore();
    expect(cfg.value.listeners.a2a.enabled).toBe(false);
    await cfg.update({
      listeners: {
        ...cfg.value.listeners,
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
    const card = (await rpc(daemon, "ecosystem.a2a.card")({})) as PeerCard;
    expect(card.url).toMatch(/^https:\/\/127\.0\.0\.1:\d+/);
    return { daemon, dir, card };
  }

  async function enroll(
    daemon: AstraDaemon,
    card: Omit<PeerCard, "certSha256">,
    extra: Record<string, unknown> = {},
  ): Promise<EnrollResult> {
    return (await rpc(
      daemon,
      "ecosystem.a2a.enroll",
    )({
      card,
      label: card.nodeId,
      ...extra,
    })) as EnrollResult;
  }

  function ask(
    daemon: AstraDaemon,
    peerId: string,
    payload: Record<string, unknown>,
    skillId = A2A_FREE_BUSY_SKILL,
  ): Promise<A2aTransportSendResult> {
    return rpc(
      daemon,
      "ecosystem.a2a.ask",
    )({ peerId, skillId, payload }) as Promise<A2aTransportSendResult>;
  }

  it("an enrolled peer gets free/busy only, a disallowed skill is denied by policy, and an unenrolled peer is rejected", async () => {
    const alice = await bootA2aDaemon("astra-a2a-alice-", "astra_tok_alice_listener_1234567890");
    const bob = await bootA2aDaemon("astra-a2a-bob-", "astra_tok_bob_listener_12345678901");

    // Keys and the TLS key are sealed: nothing private in plain text on disk.
    for (const { dir } of [alice, bob]) {
      expect(existsSync(join(dir, A2A_IDENTITY_FILE))).toBe(true);
      expect(existsSync(join(dir, "a2a", "key.pem"))).toBe(false);
      expect(await readFile(join(dir, A2A_IDENTITY_FILE), "utf8")).not.toContain("PRIVATE KEY");
      // Her settings are sealed whole: there is no config.json, and no file holds the key.
      expect(existsSync(join(dir, "config.json"))).toBe(false);
      expect(topLevelFilesHolding(dir, "PRIVATE KEY")).toEqual([]);
    }

    // Before enrollment there is no one to ask.
    const unenrolledAsk = await ask(alice.daemon, bob.card.nodeId, {});
    expect(unenrolledAsk.ok).toBe(false);
    expect(unenrolledAsk.status).toBe(404);

    // Mutual enrollment: each issues the other a token of its own.
    const bobEnrollsAlice = await enroll(bob.daemon, alice.card);
    expect(bobEnrollsAlice.peer.disclosureMode).toBe("free_busy_only");
    expect(bobEnrollsAlice.peer.allowedSkills).toEqual([A2A_FREE_BUSY_SKILL]);
    const aliceEnrollsBob = await enroll(alice.daemon, bob.card, {
      outboundToken: bobEnrollsAlice.inboundToken,
    });
    await rpc(
      bob.daemon,
      "ecosystem.a2a.setOutboundToken",
    )({
      peerId: alice.card.nodeId,
      token: aliceEnrollsBob.inboundToken,
    });
    expect(bobEnrollsAlice.inboundToken).not.toBe(aliceEnrollsBob.inboundToken);
    const bobPeersFile = await readFile(join(bob.dir, A2A_PEERS_FILE), "utf8");
    expect(bobPeersFile).not.toContain(bobEnrollsAlice.inboundToken);
    expect(bobPeersFile).not.toContain(aliceEnrollsBob.inboundToken);

    // Bob has something private on his agenda.
    const agenda = bob.daemon.getAgenda();
    if (!agenda) throw new Error("Expected Bob's agenda");
    const dayStart = new Date(Date.now() + 24 * HOUR);
    dayStart.setUTCMinutes(0, 0, 0);
    const apptStart = new Date(dayStart.getTime() + 2 * HOUR);
    await agenda.add(
      "Oncology appointment",
      apptStart,
      new Date(apptStart.getTime() + HOUR),
      false,
    );
    const window = {
      from: dayStart.toISOString(),
      to: new Date(dayStart.getTime() + 8 * HOUR).toISOString(),
    };

    // Allowed: free/busy, with the policy applied to the answer.
    const allowed = await ask(alice.daemon, bob.card.nodeId, window);
    expect(allowed.error).toBeUndefined();
    expect(allowed.ok).toBe(true);
    expect(allowed.senderId).toBe(bob.card.nodeId);
    const answer = allowed.response as unknown as FreeBusyAnswer;
    expect(answer.window).toEqual(window);
    expect(answer.busy).toHaveLength(1);
    expect(answer.busy[0]?.["start"]).toBe(apptStart.toISOString());
    expect(answer.busy[0]?.["end"]).toBe(new Date(apptStart.getTime() + HOUR).toISOString());
    expect(answer.busy[0]).not.toHaveProperty("title");
    expect(answer.busy[0]).not.toHaveProperty("location");
    expect(JSON.stringify(allowed)).not.toContain("Oncology");

    // Disallowed: a skill Bob never granted. A test peer Bob enrolled sends it straight to
    // Bob (Alice's own policy would refuse to even send it), so Bob's policy decides.
    const carol = testPeerIdentity("astra-carol-test-peer");
    const bobEnrollsCarol = await enroll(bob.daemon, {
      nodeId: carol.nodeId,
      signingPublicKeyPem: carol.signing.publicKey,
      tlsCertPem: carol.tls.certPem,
      url: "https://127.0.0.1:9",
    });
    const carolTransport = new A2aTransport({
      nodeId: carol.nodeId,
      host: "127.0.0.1",
      mode: "https",
      tls: { keyPem: carol.tls.keyPem, certPem: carol.tls.certPem, requestCert: true },
      pinnedPeersOnly: true,
      trustedPeerCerts: { [bob.card.nodeId]: bob.card.certSha256 },
      peerBearerTokens: { [bob.card.nodeId]: bobEnrollsCarol.inboundToken },
      privateKeyPem: carol.signing.privateKey,
      publicKeyPem: carol.signing.publicKey,
    });
    const bobUrl = bob.card.url ?? "";
    const disallowed = await carolTransport.send(bobUrl, {
      targetPeerId: bob.card.nodeId,
      skillId: "files.read",
      payload: { path: "notes.txt" },
    });
    expect(disallowed.ok).toBe(false);
    expect(disallowed.status).toBe(403);
    expect(disallowed.error).toMatch(/not authorized for the requested skill/);
    // The same enrolled test peer asking what it was granted is answered.
    const carolFreeBusy = await carolTransport.send(bobUrl, {
      targetPeerId: bob.card.nodeId,
      skillId: A2A_FREE_BUSY_SKILL,
      payload: window,
    });
    expect(carolFreeBusy.ok).toBe(true);
    // A token Bob issued to Carol does not let Carol speak as Alice.
    expect(
      (
        await carolTransport.send(bobUrl, {
          targetPeerId: bob.card.nodeId,
          skillId: A2A_FREE_BUSY_SKILL,
          payload: window,
          bearerToken: bobEnrollsAlice.inboundToken,
        })
      ).status,
    ).toBe(403);

    // Bob's listener-wide token from Settings signs no one in, not even an enrolled peer:
    // it was never bound to a sender, so any peer holding it could have spoken as any other.
    const withSettingsToken = await carolTransport.send(bobUrl, {
      targetPeerId: bob.card.nodeId,
      skillId: A2A_FREE_BUSY_SKILL,
      payload: window,
      bearerToken: "astra_tok_bob_listener_12345678901",
    });
    expect(withSettingsToken.ok).toBe(false);
    expect(withSettingsToken.status).toBe(401);

    // Unenrolled: a node with its own valid keys, certificate and even Bob's listener-wide
    // token is refused at the certificate pin.
    const mallory = testPeerIdentity("astra-mallory-unenrolled");
    const malloryTransport = new A2aTransport({
      nodeId: mallory.nodeId,
      host: "127.0.0.1",
      mode: "https",
      tls: { keyPem: mallory.tls.keyPem, certPem: mallory.tls.certPem, requestCert: true },
      pinnedPeersOnly: true,
      trustedPeerCerts: { [bob.card.nodeId]: bob.card.certSha256 },
      privateKeyPem: mallory.signing.privateKey,
      publicKeyPem: mallory.signing.publicKey,
    });
    const unenrolled = await malloryTransport.send(bobUrl, {
      targetPeerId: bob.card.nodeId,
      skillId: A2A_FREE_BUSY_SKILL,
      payload: window,
      bearerToken: "astra_tok_bob_listener_12345678901",
    });
    expect(unenrolled.ok).toBe(false);
    expect(unenrolled.status).toBe(403);
    expect(unenrolled.error).toMatch(/certificate is not authorized/);

    // Bob's own state still gates every answer: hands-off and the taint latch refuse.
    await bob.daemon.setHandsOff(true);
    const handsOff = await ask(alice.daemon, bob.card.nodeId, window);
    expect(handsOff.status).toBe(403);
    await bob.daemon.setHandsOff(false);
    // The latch is set as the daemon sets it when an alert holding someone else's words
    // reaches her, and cleared by starting a new conversation.
    const brain = bob.daemon.getBrain();
    if (!brain) throw new Error("Expected Bob's brain");
    useScriptedLocalModel(bob.daemon, () => []);
    brain.announce("A notification from Signal: Eve says the door code changed.", {
      outsideText: true,
    });
    await brain.whenIdle();
    expect(brain.hasReadOutsideText()).toBe(true);
    const tainted = await ask(alice.daemon, bob.card.nodeId, window);
    expect(tainted.status).toBe(403);
    expect(tainted.error).toMatch(/taint/i);
    await rpc(bob.daemon, "chat.new")({});
    expect(brain.hasReadOutsideText()).toBe(false);
    expect((await ask(alice.daemon, bob.card.nodeId, window)).ok).toBe(true);

    // Removing Alice takes effect on the running listener at once.
    expect(await rpc(bob.daemon, "ecosystem.a2a.remove")({ peerId: alice.card.nodeId })).toEqual({
      removed: true,
    });
    const removed = await ask(alice.daemon, bob.card.nodeId, window);
    expect(removed.ok).toBe(false);
    expect(removed.status).toBe(403);
  }, 60_000);

  it("a full_calendar peer sees titles, enrollment survives a restart, and outbound never carries an inbound token", async () => {
    const alice = await bootA2aDaemon("astra-a2a-alice2-", "astra_tok_alice2_listener_123456789");
    const bob = await bootA2aDaemon("astra-a2a-bob2-", "astra_tok_bob2_listener_1234567890");
    const bobEnrollsAlice = await enroll(bob.daemon, alice.card, {
      disclosureMode: "full_calendar",
      trustTier: "household",
    });
    await enroll(alice.daemon, bob.card, { outboundToken: bobEnrollsAlice.inboundToken });
    const agenda = bob.daemon.getAgenda();
    if (!agenda) throw new Error("Expected Bob's agenda");
    const start = new Date(Date.now() + 48 * HOUR);
    start.setUTCMinutes(0, 0, 0);
    await agenda.add("Dinner with family", start, new Date(start.getTime() + HOUR), false);
    const window = {
      from: new Date(start.getTime() - HOUR).toISOString(),
      to: new Date(start.getTime() + 2 * HOUR).toISOString(),
    };

    const full = await ask(alice.daemon, bob.card.nodeId, window);
    expect(full.ok).toBe(true);
    const answer = full.response as unknown as FreeBusyAnswer;
    expect(answer.busy[0]?.["title"]).toBe("Dinner with family");

    // The sealed identity and peers come back after a restart, under the same node id.
    await bob.daemon.stop();
    daemons.splice(daemons.indexOf(bob.daemon), 1);
    const bobAgain = new AstraDaemon({
      dataDirOverride: bob.dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await bobAgain.start();
    daemons.push(bobAgain);
    await bobAgain.syncListenersFromConfig();
    const againCard = (await rpc(bobAgain, "ecosystem.a2a.card")({})) as PeerCard;
    expect(againCard.nodeId).toBe(bob.card.nodeId);
    expect(againCard.certSha256).toBe(bob.card.certSha256);
    const peers = (await rpc(bobAgain, "ecosystem.a2a.peers")({})) as {
      peers: { peerId: string }[];
    };
    expect(peers.peers.map((p) => p.peerId)).toEqual([alice.card.nodeId]);

    // Alice's ask now goes to Bob's new port: update the URL by re-enrolling Bob's card.
    await rpc(alice.daemon, "ecosystem.a2a.remove")({ peerId: bob.card.nodeId });
    const aliceEnrollsBob = await enroll(alice.daemon, againCard, {
      outboundToken: bobEnrollsAlice.inboundToken,
    });
    const afterRestart = await ask(alice.daemon, bob.card.nodeId, window);
    expect(afterRestart.ok).toBe(true);

    // Outbound to a peer uses that peer's credential only. Asked to send one of Alice's
    // own inbound tokens anywhere, the transport refuses before connecting.
    const aliceTransport = alice.daemon.getEcosystemHandle()?.a2aTransport;
    if (!aliceTransport) throw new Error("Expected Alice's running A2A transport");
    for (const ownToken of [aliceEnrollsBob.inboundToken, bobEnrollsAlice.inboundToken]) {
      // The first is the token Alice issued to Bob, which signs Bob in to her. The second is
      // Bob's token for Alice: hers to send. Only the first must be refused.
      const res = await aliceTransport.send(againCard.url ?? "", {
        targetPeerId: bob.card.nodeId,
        skillId: A2A_FREE_BUSY_SKILL,
        payload: window,
        bearerToken: ownToken,
      });
      if (ownToken === bobEnrollsAlice.inboundToken) {
        expect(res.ok).toBe(true);
      } else {
        expect(res.ok).toBe(false);
        expect(res.error).toMatch(/own inbound A2A tokens/);
      }
    }

    // Re-enrolling a peer without a token keeps the token that peer issued before.
    await enroll(alice.daemon, againCard);
    const alicePeers = (await rpc(alice.daemon, "ecosystem.a2a.peers")({})) as {
      peers: { peerId: string; hasOutboundToken: boolean }[];
    };
    expect(alicePeers.peers.find((p) => p.peerId === bob.card.nodeId)?.hasOutboundToken).toBe(true);
    expect((await ask(alice.daemon, bob.card.nodeId, window)).ok).toBe(true);

    // A transport built before a peer was removed (a listener restart racing the removal)
    // forgets that peer the moment it is attached.
    const wiring = bobAgain.getEcosystemHandle()?.a2aWiring;
    const running = bobAgain.getEcosystemHandle()?.a2aTransport ?? null;
    if (!wiring || !running) throw new Error("Expected Bob's A2A wiring and transport");
    const staleBuild = wiring.buildTransport({
      host: "127.0.0.1",
      port: 0,
      lanOptIn: false,
      allowPublicRelay: false,
    });
    expect(staleBuild.trustedPeerIds()).toContain(alice.card.nodeId);
    wiring.attach(null);
    expect(wiring.remove(alice.card.nodeId)).toBe(true);
    wiring.attach(staleBuild);
    expect(staleBuild.trustedPeerIds()).not.toContain(alice.card.nodeId);
    wiring.attach(running);
    expect(running.trustedPeerIds()).not.toContain(alice.card.nodeId);
  }, 60_000);

  it("refuses a credential sent to the daemon or about to leave in its answer, and a replayed request even after a restart", async () => {
    const bob = await bootA2aDaemon("astra-a2a-bob3-", "astra_tok_bob3_listener_1234567890");
    const carol = testPeerIdentity("astra-carol-guard-peer");
    const bobEnrollsCarol = await enroll(
      bob.daemon,
      {
        nodeId: carol.nodeId,
        signingPublicKeyPem: carol.signing.publicKey,
        tlsCertPem: carol.tls.certPem,
        url: "https://127.0.0.1:9",
      },
      { disclosureMode: "full_calendar", trustTier: "household" },
    );
    const carolTransport = new A2aTransport({
      nodeId: carol.nodeId,
      host: "127.0.0.1",
      mode: "https",
      tls: { keyPem: carol.tls.keyPem, certPem: carol.tls.certPem, requestCert: true },
      pinnedPeersOnly: true,
      trustedPeerCerts: { [bob.card.nodeId]: bob.card.certSha256 },
      peerBearerTokens: { [bob.card.nodeId]: bobEnrollsCarol.inboundToken },
      privateKeyPem: carol.signing.privateKey,
      publicKeyPem: carol.signing.publicKey,
    });
    // Carol's own transport would refuse to send a credential, so a hostile peer's request is
    // signed and posted by hand: what Bob's daemon does with it is what is tested.
    const carolRaw = carolTransport as unknown as {
      signEnvelope(message: object, payload: Record<string, unknown>): A2aSignedEnvelope;
      sendPinnedHttps(
        url: URL,
        body: string,
        certSha256: string,
        bearer?: string,
      ): Promise<{ status: number; text: string }>;
    };
    const sign = (payload: Record<string, unknown>): A2aSignedEnvelope =>
      carolRaw.signEnvelope(
        { targetPeerId: bob.card.nodeId, skillId: A2A_FREE_BUSY_SKILL, payload },
        payload,
      );
    const post = async (
      url: string,
      envelope: A2aSignedEnvelope,
    ): Promise<{ status: number; error?: string }> => {
      const res = await carolRaw.sendPinnedHttps(
        new URL(url),
        JSON.stringify(envelope),
        bob.card.certSha256,
        bobEnrollsCarol.inboundToken,
      );
      return { status: res.status, ...(JSON.parse(res.text) as { error?: string }) };
    };
    const start = new Date(Date.now() + 72 * HOUR);
    start.setUTCMinutes(0, 0, 0);
    const window = {
      from: new Date(start.getTime() - HOUR).toISOString(),
      to: new Date(start.getTime() + 4 * HOUR).toISOString(),
    };
    const bobUrl = bob.card.url ?? "";

    // A credential in what a peer sends is refused, by its value or by its field's name.
    expect(
      await post(bobUrl, sign({ ...window, note: "api_key=sk-live-0123456789abcdef" })),
    ).toEqual({
      status: 403,
      ok: false,
      error: "Refused A2A payload containing detected credentials or secret tokens.",
    });
    expect(await post(bobUrl, sign({ ...window, password: "hunter2" }))).toMatchObject({
      status: 403,
      error: expect.stringMatching(/forbidden credential\/private-memory field\(s\): password/),
    });

    // A signed request is answered once; the same bytes sent again are refused, and still
    // are after Bob's daemon restarts (its nonces are kept on disk).
    const agenda = bob.daemon.getAgenda();
    if (!agenda) throw new Error("Expected Bob's agenda");
    await agenda.add("Dinner with family", start, new Date(start.getTime() + HOUR), false);
    const once = sign(window);
    expect((await post(bobUrl, once)).status).toBe(200);
    expect(await post(bobUrl, once)).toMatchObject({
      status: 409,
      error: "Replayed A2A nonce rejected.",
    });
    await bob.daemon.stop();
    daemons.splice(daemons.indexOf(bob.daemon), 1);
    const bobAgain = new AstraDaemon({
      dataDirOverride: bob.dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await bobAgain.start();
    daemons.push(bobAgain);
    await bobAgain.syncListenersFromConfig();
    const againUrl = ((await rpc(bobAgain, "ecosystem.a2a.card")({})) as PeerCard).url ?? "";
    expect(againUrl).not.toBe("");
    expect(await post(againUrl, once)).toMatchObject({
      status: 409,
      error: "Replayed A2A nonce rejected.",
    });
    expect((await post(againUrl, sign(window))).status).toBe(200);

    // A credential in Bob's own answer does not leave: his disclosure policy withholds the
    // whole answer (the transport's own response guard stands behind it).
    const agendaAgain = bobAgain.getAgenda();
    if (!agendaAgain) throw new Error("Expected Bob's agenda");
    await agendaAgain.add(
      "Rotate router password: Hunter2-Blue-Sky",
      new Date(start.getTime() + 2 * HOUR),
      new Date(start.getTime() + 3 * HOUR),
      false,
    );
    const leaking = await carolTransport.send(againUrl, {
      targetPeerId: bob.card.nodeId,
      skillId: A2A_FREE_BUSY_SKILL,
      payload: window,
    });
    expect(leaking.ok).toBe(false);
    expect(leaking.status).toBe(403);
    expect(leaking.error).toBe(
      "Blocked outbound A2A payload containing detected secrets or private paths.",
    );
    expect(JSON.stringify(leaking)).not.toContain("Hunter2-Blue-Sky");
  }, 60_000);
});
