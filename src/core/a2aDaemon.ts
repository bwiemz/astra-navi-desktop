import { join } from "node:path";
import type { Agenda } from "./agenda.ts";
import { A2aPolicyEngine } from "./a2aPolicyEngine.ts";
import {
  DEFAULT_EXTERNAL_CONCIERGE_ENABLED,
  ExternalConcierge,
  type ExternalConciergeDispatchResult,
} from "./externalConcierge.ts";
import {
  A2aTransport,
  LEGACY_NONCES_FILE,
  type A2aTransportIncomingContext,
  type A2aTransportSendResult,
} from "./a2aTransport.ts";
import {
  A2A_FREE_BUSY_SKILL,
  A2aTrustStore,
  type A2aEnrolledPeer,
  type A2aPeerCard,
  type A2aPeerSummary,
} from "./a2aTrustStore.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import type { PolicyContext } from "./permissions.ts";

/** The longest window one free/busy question may cover. */
const MAX_FREE_BUSY_SPAN_MS = 31 * 24 * 60 * 60 * 1000;

export interface A2aListenerSettings {
  host: string;
  port: number;
  lanOptIn: boolean;
  allowPublicRelay: boolean;
  caPem?: string;
  allowedClientCertSha256?: readonly string[];
}

export interface A2aDaemonWiringOptions {
  dataDir: string;
  encryptedStore: EncryptedStore;
  policyContext: () => PolicyContext;
  agenda: () => Agenda | null;
  /** A policy engine supplied by the caller (tests); enrolled peers are added to it too. */
  policyEngine?: A2aPolicyEngine;
  /** Phase v5.3 Opt-In External A2A/WebMCP Concierge (`false` by default — zero external contact unless Captain opts in). */
  externalConciergeEnabled?: boolean;
  home?: string;
  workspace?: string;
}

function enrolledRuleId(peerId: string): string {
  return `enrolled:${peerId}`;
}

function parseInstant(raw: unknown): Date | null {
  if (typeof raw !== "string" || raw.length > 64) return null;
  const at = new Date(raw);
  return Number.isNaN(at.getTime()) ? null : at;
}

/**
 * Wires A2A into the daemon: the sealed trust store of enrolled peers, a policy engine
 * that holds one allow rule per peer (its skills and disclosure mode), the transport built
 * on this node's sealed identity with pinned peers, and the one skill a peer may use:
 * free/busy for a time window, filtered by that peer's disclosure rule.
 */
export class A2aDaemonWiring {
  readonly trust: A2aTrustStore;
  readonly policy: A2aPolicyEngine;
  readonly externalConcierge: ExternalConcierge;
  private readonly options: A2aDaemonWiringOptions;
  private transport: A2aTransport | null = null;

  constructor(options: A2aDaemonWiringOptions) {
    this.options = options;
    this.trust = new A2aTrustStore({
      encryptedStore: options.encryptedStore,
      dataDir: options.dataDir,
    });
    this.policy =
      options.policyEngine ??
      new A2aPolicyEngine({
        policyContext: options.policyContext,
        ...(options.home ? { home: options.home } : {}),
        ...(options.workspace ? { workspace: options.workspace } : {}),
      });
    this.externalConcierge = new ExternalConcierge({
      externalConciergeEnabled: options.externalConciergeEnabled ?? DEFAULT_EXTERNAL_CONCIERGE_ENABLED,
      policyEngine: this.policy,
      policyContext: options.policyContext,
    });
    for (const peer of this.trust.listPeers()) this.applyPeerToPolicy(peer);
  }

  /** Enables or disables the opt-in External A2A/WebMCP Concierge (`captainOptIn: true` required to enable). */
  setExternalConciergeEnabled(enabled: boolean, options: { captainOptIn?: boolean } = {}): boolean {
    return this.externalConcierge.setEnabled(enabled, options);
  }

  /** Prepares a privacy-minimized (`AirGapAgent`) + selective-disclosure (`SD-JWT`) payload for an external A2A peer. */
  prepareConciergeDisclosure(input: {
    audience: string;
    purpose: string;
    taskDescription: string;
    userProfile: Readonly<Record<string, unknown>>;
    requestedFields?: readonly string[];
    revealFields?: readonly string[];
    nonce?: string;
  }): ExternalConciergeDispatchResult {
    return this.externalConcierge.prepareExternalPresentation({
      ...input,
      policyContext: this.options.policyContext(),
    });
  }

  /** Builds the listener transport from the sealed identity and the enrolled peers. */
  buildTransport(listener: A2aListenerSettings): A2aTransport {
    const identity = this.trust.loadIdentity([listener.host]);
    const peers = this.trust.listPeers();
    const caPem = listener.caPem?.trim();
    return new A2aTransport({
      nodeId: identity.nodeId,
      host: listener.host,
      port: listener.port,
      lanOptIn: listener.lanOptIn,
      allowPublicRelay: listener.allowPublicRelay,
      mode: "https",
      // Only the token each enrolled peer was issued signs it in. The listener-wide token
      // from Settings is not accepted: any enrolled peer could present it as any sender.
      peerTokensOnly: true,
      // The replay nonces name who wrote and when: sealed like the peers they come from.
      nonceStorePath: join(this.options.dataDir, LEGACY_NONCES_FILE),
      nonceVault: this.options.encryptedStore,
      ...(listener.allowedClientCertSha256?.length
        ? { allowedClientCertSha256: listener.allowedClientCertSha256 }
        : {}),
      tls: {
        keyPem: identity.tlsKeyPem,
        certPem: identity.tlsCertPem,
        ...(caPem ? { caPem } : {}),
        requestCert: true,
      },
      // Without a CA the user configured, only enrolled peers' pinned certificates count.
      pinnedPeersOnly: !caPem,
      trustedPeers: Object.fromEntries(peers.map((p) => [p.peerId, p.signingPublicKeyPem])),
      trustedPeerCerts: Object.fromEntries(peers.map((p) => [p.peerId, p.certSha256])),
      peerInboundTokens: Object.fromEntries(peers.map((p) => [p.peerId, p.inboundToken])),
      peerBearerTokens: Object.fromEntries(
        peers.flatMap((p) => (p.outboundToken ? [[p.peerId, p.outboundToken]] : [])),
      ),
      privateKeyPem: identity.signingPrivateKeyPem,
      publicKeyPem: identity.signingPublicKeyPem,
      policyContext: this.options.policyContext,
      policyEngine: this.policy,
      filterResponsesWithPolicy: true,
      onMessage: (msg) => this.handleMessage(msg),
    });
  }

  /**
   * The running transport, so enrollment changes apply without restarting the listener.
   * Peers enrolled or removed while it was starting are brought up to date here.
   */
  attach(transport: A2aTransport | null): void {
    this.transport = transport;
    if (!transport) return;
    const peers = this.trust.listPeers();
    const enrolled = new Set(peers.map((p) => p.peerId));
    for (const peerId of transport.trustedPeerIds()) {
      if (!enrolled.has(peerId)) transport.untrustPeer(peerId);
    }
    for (const peer of peers) this.applyPeer(peer);
  }

  card(): A2aPeerCard & { certSha256: string } {
    return { ...this.trust.card(this.transport?.url || null), certSha256: this.trust.certSha256() };
  }

  enroll(request: Record<string, unknown>): { peer: A2aPeerSummary; inboundToken: string } {
    const { peer, inboundToken } = this.trust.enroll({
      card: request["card"],
      label: request["label"],
      trustTier: request["trustTier"],
      allowedSkills: request["allowedSkills"],
      disclosureMode: request["disclosureMode"],
      outboundToken: request["outboundToken"],
    });
    this.applyPeer(peer);
    const summary = this.trust.summaries().find((s) => s.peerId === peer.peerId);
    if (!summary) throw new Error("Enrolled peer vanished from the trust store.");
    return { peer: summary, inboundToken };
  }

  setOutboundToken(peerId: string, token: unknown): A2aPeerSummary {
    const peer = this.trust.setOutboundToken(peerId, token);
    this.applyPeer(peer);
    const summary = this.trust.summaries().find((s) => s.peerId === peerId);
    if (!summary) throw new Error(`No enrolled A2A peer "${peerId}".`);
    return summary;
  }

  remove(peerId: string): boolean {
    const removed = this.trust.remove(peerId);
    this.policy.removePeer(peerId);
    this.policy.removeRule(enrolledRuleId(peerId));
    this.transport?.untrustPeer(peerId);
    return removed;
  }

  /** Asks an enrolled peer something it allows, over the running listener's identity. */
  async ask(
    peerId: string,
    skillId: string,
    payload: Record<string, unknown>,
  ): Promise<A2aTransportSendResult> {
    const peer = this.trust.getPeer(peerId);
    if (!peer) return { ok: false, status: 404, error: `No enrolled A2A peer "${peerId}".` };
    if (!peer.url) return { ok: false, status: 400, error: `Peer "${peerId}" has no URL.` };
    if (!this.transport) {
      return { ok: false, status: 409, error: "Turn on the A2A listener before asking a peer." };
    }
    return this.transport.send(peer.url, { targetPeerId: peerId, skillId, payload });
  }

  /**
   * Answers an enrolled peer. Policy has already allowed the skill for this peer; the reply
   * goes back through the same policy as an outbound disclosure, which strips whatever the
   * peer's disclosure mode does not allow (titles and places under `free_busy_only`).
   */
  async handleMessage(msg: A2aTransportIncomingContext): Promise<Record<string, unknown>> {
    if (msg.skillId !== A2A_FREE_BUSY_SKILL) {
      return { error: `Unsupported A2A skill "${msg.skillId}".` };
    }
    const from = parseInstant(msg.payload["from"]);
    const to = parseInstant(msg.payload["to"]);
    if (!from || !to || to <= from || to.getTime() - from.getTime() > MAX_FREE_BUSY_SPAN_MS) {
      return { error: "free_busy needs ISO from/to times, at most 31 days apart." };
    }
    const window = { from: from.toISOString(), to: to.toISOString() };
    const agenda = this.options.agenda();
    if (!agenda) return { window, busy: [], complete: false };
    const { items, unread } = await agenda.between(from, to);
    return {
      window,
      busy: items.map((item) => ({
        start: item.start.toISOString(),
        end: (item.end ?? item.start).toISOString(),
        allDay: item.allDay,
        title: item.title,
        location: item.location,
      })),
      complete: unread.length === 0,
    };
  }

  private applyPeer(peer: A2aEnrolledPeer): void {
    this.applyPeerToPolicy(peer);
    this.transport?.trustPeer({
      peerId: peer.peerId,
      publicKeyPem: peer.signingPublicKeyPem,
      certSha256: peer.certSha256,
      inboundToken: peer.inboundToken,
      outboundToken: peer.outboundToken,
    });
  }

  private applyPeerToPolicy(peer: A2aEnrolledPeer): void {
    this.policy.setPeer(peer.peerId, {
      trustTier: peer.trustTier,
      allowedSkills: peer.allowedSkills,
      label: peer.label,
    });
    this.policy.addRule({
      id: enrolledRuleId(peer.peerId),
      effect: "allow",
      peerIds: [peer.peerId],
      skills: peer.allowedSkills,
      disclosureMode: peer.disclosureMode,
      reason: `Enrolled peer ${peer.label}`,
    });
  }
}
