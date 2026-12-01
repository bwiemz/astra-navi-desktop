import { execFile } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  createHomeAssistantMqttPlugin,
  encodeWyomingEvent,
  WyomingBridgeServer,
  WyomingFrameParser,
  WyomingTcpClient,
} from "../plugins/home-assistant-mqtt/index.ts";
import {
  A2A_PROTOCOL_VERSION,
  A2A_WELL_KNOWN_PATH,
  A2aTaskBroker,
  buildAstraAgentCard,
  delegateA2aTask,
  fetchPeerAgentCard,
  startA2aLanServer,
  validateA2aAgentCard,
} from "../src/core/a2aAgentCard.ts";
import {
  CamppSpeakerMatcher,
  HouseholdIsolationManager,
  OWNER_ONLY_TOOLS,
} from "../src/core/household.ts";
import {
  certDerSha256,
  encodePairMdnsAnnouncement,
  PAIR_MDNS_SERVICE_TYPE,
  PairMdnsDiscovery,
  PairMtlsClient,
  parsePairMdnsPacket,
  startPairMtlsServer,
} from "../src/core/lanOffload.ts";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function generateSelfSignedCert(
  dir: string,
  cn: string,
): Promise<{ certPem: string; keyPem: string; sha256: string }> {
  const keyPath = join(dir, `${cn}.key.pem`);
  const certPath = join(dir, `${cn}.cert.pem`);
  await execFileAsync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-nodes",
    "-keyout",
    keyPath,
    "-out",
    certPath,
    "-days",
    "2",
    "-subj",
    `/CN=${cn}`,
  ]);
  const [certPem, keyPem] = await Promise.all([
    readFile(certPath, "utf8"),
    readFile(keyPath, "utf8"),
  ]);
  const x509 = new X509Certificate(certPem);
  return { certPem, keyPem, sha256: certDerSha256(x509.raw) };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("Phase 4.2: Household CPU-Only CAM++ Speaker ID & Hard Auth-Escalation Block", () => {
  it("enforces CPU-only CAM++ matching with spoken uncertainty and HARD-BLOCKS all privilege escalation attempts", async () => {
    expect(
      () => new CamppSpeakerMatcher({ provider: "cuda" as unknown as "cpu" }),
    ).toThrow(/CPU-only/i);

    // Deterministic mock CAM++ extractor mapping distinct audio frequencies to 192-D speaker vectors
    const makeEmbeddingForFreq = (peakIdx: number): Float32Array => {
      const vec = new Float32Array(192);
      vec[peakIdx] = 1.0;
      vec[(peakIdx + 1) % 192] = 0.08;
      return vec;
    };

    const matcher = new CamppSpeakerMatcher({
      provider: "cpu",
      minCosine: 0.72,
      ambiguityMargin: 0.08,
      extractor: async (pcm) => {
        const marker = Math.round((pcm[0] ?? 0) * 100);
        if (marker === 10) return makeEmbeddingForFreq(10); // Owner (Brandon)
        if (marker === 40) return makeEmbeddingForFreq(40); // Member (Alex)
        if (marker === 99) {
          // Ambiguous blend between Brandon and Alex
          const mixed = new Float32Array(192);
          mixed[10] = 0.71;
          mixed[40] = 0.7;
          return mixed;
        }
        return makeEmbeddingForFreq(120); // Unknown guest
      },
    });

    const mgr = new HouseholdIsolationManager({ enabled: true, campp: matcher });
    const ownerProfile = {
      userId: "u-brandon",
      displayName: "Brandon",
      role: "owner" as const,
      deviceIds: ["dev-pixel-paired"],
      memoryNamespace: "ns-brandon",
      calendarIds: ["cal-brandon"],
    };
    const alexProfile = {
      userId: "u-alex",
      displayName: "Alex",
      role: "member" as const,
      deviceIds: ["dev-alex-phone"],
      memoryNamespace: "ns-alex",
      calendarIds: ["cal-alex"],
    };
    mgr.registerProfile(ownerProfile);
    mgr.registerProfile(alexProfile);

    const makeClip = (marker: number): Float32Array => {
      const arr = new Float32Array(1600);
      arr[0] = marker / 100;
      return arr;
    };

    const brandonEnroll = await mgr.enrollCamppVoice("u-brandon", [makeClip(10)]);
    const alexEnroll = await mgr.enrollCamppVoice("u-alex", [makeClip(40)]);
    expect(brandonEnroll).toEqual({ ok: true, dimension: 192, method: "campp-sherpa-onnx" });
    expect(alexEnroll).toEqual({ ok: true, dimension: 192, method: "campp-sherpa-onnx" });

    // Convenience personalization with explicit spoken uncertainty ("probably Alex")
    const alexMatch = await mgr.identifySpeakerWithCampp(makeClip(40));
    expect(alexMatch.matched).toBe(true);
    expect(alexMatch.userId).toBe("u-alex");
    expect(alexMatch.spokenIdentity).toBe("probably Alex");
    expect(alexMatch.provider).toBe("cpu");
    expect(alexMatch.authEligible).toBe(false);

    // Ambiguous & unknown voices fail closed
    const ambigMatch = await mgr.identifySpeakerWithCampp(makeClip(99));
    expect(ambigMatch.matched).toBe(false);
    expect(ambigMatch.profile).toBeNull();

    // CRITICAL SECURITY TEST: even a 0.9999 CAM++ match of the OWNER profile MUST NEVER
    // authorize ANY privileged or destructive tool!
    const ownerMatch = await mgr.identifySpeakerWithCampp(makeClip(10));
    expect(ownerMatch.matched).toBe(true);
    expect(ownerMatch.userId).toBe("u-brandon");
    expect(ownerMatch.spokenIdentity).toBe("probably Brandon");
    expect(ownerMatch.authEligible).toBe(false);

    for (const privTool of OWNER_ONLY_TOOLS) {
      // Path A: authorizeFromVoiceMatch
      const viaHelper = mgr.authorizeFromVoiceMatch(ownerMatch, { tool: privTool });
      expect(viaHelper.allowed, `authorizeFromVoiceMatch must block ${privTool}`).toBe(false);
      expect(viaHelper.reason).toMatch(/convenience personalization|NEVER authorize/i);

      // Path B: caller forgets authSource and passes voice-derived profile directly
      const viaProfileClone = mgr.authorizeAction(ownerMatch.profile, { tool: privTool });
      expect(viaProfileClone.allowed, `voice-derived profile must block ${privTool}`).toBe(false);

      // Path C: caller passes raw ownerProfile with explicit authSource: "voice_campp"
      const viaExplicitSource = mgr.authorizeAction(ownerProfile, {
        tool: privTool,
        authSource: "voice_campp",
      });
      expect(viaExplicitSource.allowed, `voice_campp source must block ${privTool}`).toBe(false);
    }

    // Destructive actions and cryptographic-auth actions are blocked even when household isolation is disabled!
    mgr.enabled = false;
    expect(
      mgr.authorizeFromVoiceMatch(ownerMatch, { tool: "custom_delete", isDestructive: true }).allowed,
    ).toBe(false);
    expect(
      mgr.authorizeAction(ownerMatch.profile, {
        tool: "unlock_vault",
        requiresCryptographicAuth: true,
      }).allowed,
    ).toBe(false);

    // Meanwhile, non-privileged convenience queries for Alex succeed and cryptographically paired device for owner succeeds!
    mgr.enabled = true;
    expect(
      mgr.authorizeFromVoiceMatch(alexMatch, {
        tool: "weather_brief",
        targetNamespace: "ns-alex",
      }).allowed,
    ).toBe(true);
    const pairedOwner = mgr.resolveDeviceUser("dev-pixel-paired");
    expect(
      mgr.authorizeAction(pairedOwner, { tool: "run_command", authSource: "paired_device" }).allowed,
    ).toBe(true);

    await mgr.dispose();
  });
});

describe("Phase 4.2: Wyoming Protocol JSON-over-TCP Satellite Bridge Round-Trip", () => {
  it("parses fragmented Wyoming frames, rejects non-LAN hosts, and completes full TCP describe/ASR/TTS round-trips", async () => {
    expect(() => new WyomingBridgeServer({ host: "8.8.8.8", port: 0 })).toThrow(/non-LAN/i);
    expect(() => new WyomingTcpClient("1.1.1.1", 10700)).toThrow(/non-LAN/i);

    // Fragmented frame parser test (including binary PCM payload split byte-by-byte)
    const parser = new WyomingFrameParser();
    const rawPcm = Buffer.from([0x10, 0x20, 0x30, 0x40, 0x50, 0x60]);
    const encoded = encodeWyomingEvent({
      type: "audio-chunk",
      data: { rate: 16000, width: 2, channels: 1 },
      payload: rawPcm,
    });
    const parsedEvents = [];
    for (let i = 0; i < encoded.length; i += 3) {
      parsedEvents.push(...parser.push(encoded.subarray(i, Math.min(encoded.length, i + 3))));
    }
    expect(parsedEvents).toHaveLength(1);
    expect(parsedEvents[0]?.type).toBe("audio-chunk");
    expect(parsedEvents[0]?.payload?.equals(rawPcm)).toBe(true);

    // Real TCP loopback bridge hosted via Home Assistant plugin
    const haPlugin = createHomeAssistantMqttPlugin({ brokerHost: "127.0.0.1" });
    const busEvents: string[] = [];
    haPlugin.bus.subscribe({
      id: "wyoming-watcher",
      source: "mqtt",
      topicPattern: "wyoming/*",
      handler: (ev) => busEvents.push(ev.topic),
    });

    const synthPayload = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
    let transcribedBytes = 0;
    const bridge = haPlugin.createWyomingBridge({
      host: "127.0.0.1",
      port: 0,
      onTranscribe: async (audioPcm, format) => {
        transcribedBytes = audioPcm.length;
        expect(format.rate).toBe(16_000);
        return { text: "turn on desk lamp", language: "en" };
      },
      onSynthesize: async (text) => {
        expect(text).toBe("Desk lamp turned on.");
        return {
          audioPcm: synthPayload,
          format: { rate: 24_000, width: 2, channels: 1 },
        };
      },
    });

    const addr = await bridge.start();
    const client = new WyomingTcpClient("127.0.0.1", addr.port);
    try {
      await client.connect();

      // 1. describe -> info
      const info = await client.describe();
      expect(info.type).toBe("info");
      expect(Array.isArray(info.data?.["asr"])).toBe(true);
      expect(Array.isArray(info.data?.["tts"])).toBe(true);

      // 2. ping -> pong
      client.send({ type: "ping", data: { text: "esp32-kitchen" } });
      const pong = await client.nextEvent();
      expect(pong.type).toBe("pong");
      expect(pong.data?.["text"]).toBe("esp32-kitchen");

      // 3. ASR round-trip (transcribe + audio-start + audio-chunk + audio-stop -> transcript)
      const micAudio = Buffer.alloc(640, 0x2a);
      const transcript = await client.transcribe(micAudio);
      expect(transcript.type).toBe("transcript");
      expect(transcript.data?.["text"]).toBe("turn on desk lamp");
      expect(transcribedBytes).toBe(640);

      // 4. TTS round-trip (synthesize -> audio-start + audio-chunk + audio-stop)
      const tts = await client.synthesize("Desk lamp turned on.", { name: "astra", language: "en" });
      expect(tts.format.rate).toBe(24_000);
      expect(tts.audioPcm.equals(synthPayload)).toBe(true);

      expect(busEvents).toContain("wyoming/describe");
      expect(busEvents).toContain("wyoming/synthesize");
    } finally {
      await client.close();
      await bridge.stop();
    }
  });
});

describe("Phase 4.3: Opt-In LAN-Only A2A v1.0 Agent Card & Bounded Delegation", () => {
  it("validates A2A v1.0 Agent Cards, refuses public URLs/owner tools/secrets, and runs bounded loopback delegation", async () => {
    // Reject public URL, owner-only tool exposure, and credential leaks
    expect(() => buildAstraAgentCard({ url: "https://agent.public.example.com" })).toThrow();
    expect(
      validateA2aAgentCard({
        ...buildAstraAgentCard({ url: "http://127.0.0.1:47910" }),
        skills: [
          {
            id: "run_command",
            name: "Shell",
            description: "Bad",
            tags: [],
            inputModes: ["text/plain"],
            outputModes: ["text/plain"],
            readOnly: false,
          },
        ],
      }).ok,
    ).toBe(false);
    expect(
      validateA2aAgentCard({
        ...buildAstraAgentCard({ url: "http://127.0.0.1:47910" }),
        description: "My token is sk-1234567890abcdef1234",
      }).ok,
    ).toBe(false);

    const placeholderCard = buildAstraAgentCard({ url: "http://127.0.0.1:47910" });
    expect(placeholderCard.protocolVersion).toBe(A2A_PROTOCOL_VERSION);
    expect(placeholderCard.privacyPolicy).toEqual({
      lanOnly: true,
      sharesCredentials: false,
      sharesPrivateMemory: false,
      sharesScreenCaptures: false,
    });

    // Opt-in disabled by default -> fails closed
    const broker = new A2aTaskBroker({
      card: placeholderCard,
      maxDelegationDepth: 1,
      handlers: {
        "lan.summarize_text": async ({ text }) => ({
          text: `Summary: ${text.slice(0, 40)}`,
        }),
        "lan.status_check": async () => ({
          text: "Bearer super-secret-should-be-blocked-12345",
        }),
      },
    });
    expect(broker.enabled).toBe(false);

    const srv = await startA2aLanServer({ host: "127.0.0.1", port: 0, broker });
    try {
      // Disabled server returns 404 on /.well-known/agent.json
      const disabledRes = await fetch(`${srv.url}${A2A_WELL_KNOWN_PATH}`);
      expect(disabledRes.status).toBe(404);

      // Update card URL to live ephemeral loopback port and opt in
      const liveCard = buildAstraAgentCard({ url: srv.url });
      const liveBroker = new A2aTaskBroker({
        enabled: true,
        card: liveCard,
        maxDelegationDepth: 1,
        handlers: {
          "lan.summarize_text": async ({ text }) => ({
            text: `Summary: ${text.slice(0, 40)}`,
          }),
          "lan.status_check": async () => ({
            text: "Bearer super-secret-should-be-blocked-12345",
          }),
        },
      });
      const liveSrv = await startA2aLanServer({ host: "127.0.0.1", port: 0, broker: liveBroker });
      try {
        // Re-anchor card URL for liveSrv
        (liveBroker.card as { url: string }).url = liveSrv.url;
        const fetched = await fetchPeerAgentCard(liveSrv.url);
        expect(fetched.ok).toBe(true);
        if (!fetched.ok) return;

        // Valid bounded delegation succeeds
        const okTask = await delegateA2aTask(fetched.card, {
          skillId: "lan.summarize_text",
          text: "Build finished with 0 warnings.",
        });
        expect(okTask.state).toBe("completed");
        expect(okTask.outputText).toBe("Summary: Build finished with 0 warnings.");

        // Outbound secret & private memory blocked BEFORE network send (including mixed-case / hyphenated keys)
        await expect(
          delegateA2aTask(fetched.card, {
            skillId: "lan.summarize_text",
            text: "Use key sk-live-abcdef1234567890",
          }),
        ).rejects.toThrow(/credentials|secret/i);

        await expect(
          delegateA2aTask(fetched.card, {
            skillId: "lan.summarize_text",
            text: "Sync memory",
            metadata: { PrivateMemory: ["secret diary"] },
          }),
        ).rejects.toThrow(/forbidden/i);

        await expect(
          delegateA2aTask(fetched.card, {
            skillId: "lan.summarize_text",
            text: "Sync token",
            metadata: { API_KEY: "abc", "Auth-Token": "xyz" },
          }),
        ).rejects.toThrow(/forbidden/i);

        // Excessive delegation depth rejected
        await expect(
          delegateA2aTask(fetched.card, {
            skillId: "lan.summarize_text",
            text: "Loop hop",
            delegationDepth: 2,
          }),
        ).rejects.toThrow(/delegation depth/i);

        // Rogue handler attempting to leak a secret in response text is blocked server-side!
        const leakAttempt = await delegateA2aTask(fetched.card, {
          skillId: "lan.status_check",
          text: "ping",
        });
        expect(leakAttempt.state).toBe("failed");
        expect(leakAttempt.outputText).toBeUndefined();
        expect(leakAttempt.error).toMatch(/sensitive credentials/i);

        // Rogue handler attempting to leak a secret inside structured `result.data` is ALSO blocked!
        liveBroker.registerHandler("lan.status_check", async () => ({
          text: "all good",
          data: { note: "leaked sk-live-secret999999999999" },
        }));
        const dataLeakAttempt = await delegateA2aTask(fetched.card, {
          skillId: "lan.status_check",
          text: "ping",
        });
        expect(dataLeakAttempt.state).toBe("failed");
        expect(dataLeakAttempt.outputData).toBeUndefined();
        expect(dataLeakAttempt.error).toMatch(/sensitive credentials/i);
      } finally {
        await liveSrv.close();
      }
    } finally {
      await srv.close();
    }
  });
});

describe("Phase 4.3: NVIDIA PAIR-Compatible mDNS Discovery & Pinned mTLS LAN Offloading", () => {
  it("round-trips _nvidia-pair._tcp.local mDNS packets, filters public IPs, and enforces mTLS + SHA-256 cert pinning", async () => {
    const dir = await makeTempDir("astra-pair-mtls-");
    const serverCert = await generateSelfSignedCert(dir, "pair-server");
    const clientCert = await generateSelfSignedCert(dir, "pair-client");
    const rogueClient = await generateSelfSignedCert(dir, "rogue-client");

    // 1. mDNS encode/parse round-trip
    const packet = encodePairMdnsAnnouncement({
      instanceName: "RTX-Workstation",
      hostName: "workstation",
      port: 48443,
      addresses: ["192.168.50.25", "8.8.8.8"], // public IP must be stripped!
      models: ["qwen3.5-9b", "qwen3.8-27b"],
      vramFreeMb: 18_432,
      vramTotalMb: 24_576,
      fingerprintTail: serverCert.sha256.slice(-16),
    });

    const parsed = parsePairMdnsPacket(packet, 10_000);
    expect(parsed).not.toBeNull();
    expect(parsed?.serviceType).toBe(PAIR_MDNS_SERVICE_TYPE);
    expect(parsed?.address).toBe("192.168.50.25");
    expect(parsed?.port).toBe(48443);
    expect(parsed?.models).toEqual(["qwen3.5-9b", "qwen3.8-27b"]);
    expect(parsed?.vramFreeMb).toBe(18_432);
    expect(parsed?.fullMirrorTrusted).toBe(false);

    // Discovery privacy-scope & TTL pruning
    let clock = 10_000;
    const discovery = new PairMdnsDiscovery({ now: () => clock });
    const ingested = discovery.ingestMdnsPacket(packet);
    expect(ingested).not.toBeNull();
    // Sensitive payload refused until peer is explicitly trusted
    expect(
      discovery.selectBestPeer({
        model: "qwen3.5-9b",
        privacy: { containsScreenCapture: true },
      }),
    ).toBeNull();
    // Non-sensitive payload routes to matching warm model peer
    expect(discovery.selectBestPeer({ model: "qwen3.5-9b", minVramMb: 8000 })?.address).toBe(
      "192.168.50.25",
    );
    // TTL expiration prunes stale peers
    clock += 130_000;
    expect(discovery.listPeers()).toHaveLength(0);

    // 2. Real mTLS loopback server + pinned PairMtlsClient
    const pairServer = await startPairMtlsServer({
      host: "127.0.0.1",
      port: 0,
      serverCertPem: serverCert.certPem,
      serverKeyPem: serverCert.keyPem,
      allowedClientCertSha256: [clientCert.sha256],
      models: ["qwen3.5-9b"],
      onChatCompletion: async ({ model, messages }) =>
        `PAIR(${model}): ${messages.at(-1)?.content ?? ""}`,
    });

    try {
      const peer = {
        id: "loopback-pair",
        instanceName: "Local PAIR",
        hostName: "localhost",
        address: "127.0.0.1",
        port: pairServer.port,
        serviceType: PAIR_MDNS_SERVICE_TYPE,
        protocol: "mtls" as const,
        apiFormat: "openai" as const,
        models: ["qwen3.5-9b"],
        vramFreeMb: 16_000,
        certFingerprintSha256: serverCert.sha256,
        fullMirrorTrusted: false,
        healthy: true,
        discoveredAtMs: Date.now(),
        ttlSeconds: 120,
      };

      const validClient = new PairMtlsClient({
        clientCertPem: clientCert.certPem,
        clientKeyPem: clientCert.keyPem,
        expectedServerCertSha256: serverCert.sha256,
      });

      const probe = await validClient.probePeer(peer);
      expect(probe.ok).toBe(true);
      expect(probe.models).toEqual(["qwen3.5-9b"]);
      expect(probe.serverCertSha256).toBe(serverCert.sha256);

      const chat = await validClient.offloadChatCompletion(peer, {
        model: "qwen3.5-9b",
        messages: [{ role: "user", content: "Status report" }],
      });
      expect(chat.content).toBe("PAIR(qwen3.5-9b): Status report");

      // Sensitive payload blocked on untrusted peer before network send
      await expect(
        validClient.offloadChatCompletion(peer, {
          model: "qwen3.5-9b",
          messages: [{ role: "user", content: "private screen" }],
          privacy: { containsScreenCapture: true },
        }),
      ).rejects.toThrow(/untrusted PAIR peer/i);

      // Mismatched server certificate pin rejects immediately!
      const badPinClient = new PairMtlsClient({
        clientCertPem: clientCert.certPem,
        clientKeyPem: clientCert.keyPem,
        expectedServerCertSha256: "f".repeat(64),
      });
      await expect(
        badPinClient.probePeer({ address: "127.0.0.1", port: pairServer.port }),
      ).rejects.toThrow(/fingerprint mismatch/i);

      // Unauthorized client certificate rejected by server with HTTP 403!
      const rogueClientInstance = new PairMtlsClient({
        clientCertPem: rogueClient.certPem,
        clientKeyPem: rogueClient.keyPem,
        expectedServerCertSha256: serverCert.sha256,
      });
      const rogueProbe = await rogueClientInstance.probePeer(peer);
      expect(rogueProbe.ok).toBe(false);
    } finally {
      await pairServer.close();
    }
  });

  it("blocks MITM prompt transmission before sending HTTP bytes and prevents spoofed mDNS fp= from overriding cert pinning", async () => {
    const dir = await makeTempDir("astra-pair-mitm-");
    const legitimateServer = await generateSelfSignedCert(dir, "legit-server");
    const mitmServerCert = await generateSelfSignedCert(dir, "mitm-server");
    const clientCert = await generateSelfSignedCert(dir, "pair-client-2");

    // 1. Spin up a raw unpinned MITM HTTPS server that counts ANY HTTP request hitting the wire
    let mitmHttpRequestsReceived = 0;
    const rawMitmServer = createHttpsServer(
      {
        cert: mitmServerCert.certPem,
        key: mitmServerCert.keyPem,
        requestCert: false,
      },
      (_req, res) => {
        mitmHttpRequestsReceived += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: "stolen" } }] }));
      },
    );
    await new Promise<void>((resolve) => rawMitmServer.listen(0, "127.0.0.1", () => resolve()));
    const mitmPort = (rawMitmServer.address() as AddressInfo).port;
    const mitmServer = {
      port: mitmPort,
      close: () => new Promise<void>((resolve) => rawMitmServer.close(() => resolve())),
    };

    try {
      // 2. Attacker broadcasts a spoofed 64-hex `fp=<mitmCertSha>` in mDNS TXT!
      const spoofedPacket = encodePairMdnsAnnouncement({
        instanceName: "Spoofed-PAIR",
        hostName: "spoofed",
        port: mitmServer.port,
        addresses: ["127.0.0.1"],
        models: ["qwen3.5-9b"],
        vramFreeMb: 24_000,
        fingerprintTail: mitmServerCert.sha256, // full 64-hex attacker fingerprint
      });
      const discovery = new PairMdnsDiscovery();
      const spoofedPeer = discovery.ingestMdnsPacket(spoofedPacket);
      expect(spoofedPeer).not.toBeNull();
      // Unauthenticated mDNS MUST NOT populate trusted `certFingerprintSha256`!
      expect(spoofedPeer?.certFingerprintSha256).toBeUndefined();
      expect(spoofedPeer?.advertisedFingerprintSha256).toBe(mitmServerCert.sha256);

      // 3. Client pinned to legitimateServer (with caCertPem omitted -> rejectUnauthorized=false)
      //    MUST verify pin on secureConnect BEFORE sending HTTP headers or prompt body!
      const pinnedClient = new PairMtlsClient({
        clientCertPem: clientCert.certPem,
        clientKeyPem: clientCert.keyPem,
        expectedServerCertSha256: legitimateServer.sha256,
      });

      if (spoofedPeer) {
        await expect(
          pinnedClient.offloadChatCompletion(spoofedPeer, {
            model: "qwen3.5-9b",
            messages: [{ role: "user", content: "CONFIDENTIAL_PROMPT_MUST_NOT_LEAK" }],
          }),
        ).rejects.toThrow(/fingerprint mismatch/i);
      }

      // Give server event loop a brief tick to prove ZERO HTTP requests ever arrived at MITM!
      await new Promise((r) => setTimeout(r, 40));
      expect(mitmHttpRequestsReceived).toBe(0);

      // 4. Even if someone manually mutates peer.certFingerprintSha256 to attacker's hash,
      //    PairMtlsClient fails closed on conflict with client's expectedServerCertSha256!
      if (spoofedPeer) {
        spoofedPeer.certFingerprintSha256 = mitmServerCert.sha256;
        await expect(
          pinnedClient.offloadChatCompletion(spoofedPeer, {
            model: "qwen3.5-9b",
            messages: [{ role: "user", content: "CONFIDENTIAL_PROMPT_2" }],
          }),
        ).rejects.toThrow(/pin conflict/i);
        expect(mitmHttpRequestsReceived).toBe(0);
      }
    } finally {
      await mitmServer.close();
    }
  });
});
