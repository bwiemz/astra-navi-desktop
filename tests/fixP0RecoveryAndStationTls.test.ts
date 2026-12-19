import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes, X509Certificate } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { certDerSha256 } from "../src/core/lanOffload.ts";
import { MemoryOsStore } from "../src/core/memoryOs.ts";
import {
  assertPqcTlsHandshake,
  buildPqcTlsClientOptions,
  inspectPqcTlsSocket,
  PQC_TLS_HYBRID_COMPAT_GROUPS,
  PQC_TLS_HYBRID_GROUP,
} from "../src/core/pqcTls.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";
import { generateSlip39Shares } from "../src/core/slip39Recovery.ts";
import { Station } from "../src/core/station.ts";
import { CONTINUITY_STREAM_PATH } from "../src/core/stationContinuityWs.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { testLimit } from "./helpers/testLimit.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 });
  }
});

function makeCert(cn: string): { certPem: string; keyPem: string; sha256: string } {
  const { certPem, keyPem } = generateSelfSignedCertPem({
    commonName: cn,
    ipAddresses: ["127.0.0.1"],
    days: 2,
  });
  return { certPem, keyPem, sha256: certDerSha256(new X509Certificate(certPem).raw) };
}

function hasBinary(cmd: string): boolean {
  try {
    execFileSync(cmd, ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function writeAndroidCompileStubs(stubsRoot: string): Promise<string[]> {
  const contentDir = join(stubsRoot, "android", "content");
  const netDir = join(stubsRoot, "android", "net");
  await Promise.all([mkdir(contentDir, { recursive: true }), mkdir(netDir, { recursive: true })]);
  const files: Array<[string, string]> = [
    [
      join(contentDir, "Context.java"),
      "package android.content;\npublic class Context { public <T> T getSystemService(Class<T> c) { return null; } }\n",
    ],
    [
      join(netDir, "Network.java"),
      "package android.net;\npublic class Network {}\n",
    ],
    [
      join(netDir, "NetworkCapabilities.java"),
      "package android.net;\npublic class NetworkCapabilities { public static final int TRANSPORT_VPN = 4; public boolean hasTransport(int t) { return false; } }\n",
    ],
    [
      join(netDir, "ConnectivityManager.java"),
      "package android.net;\npublic class ConnectivityManager { public Network getActiveNetwork() { return null; } public Network[] getAllNetworks() { return new Network[0]; } public NetworkCapabilities getNetworkCapabilities(Network n) { return null; } }\n",
    ],
    [
      join(netDir, "Uri.java"),
      "package android.net;\npublic class Uri { public static Uri parse(String s) { return new Uri(); } public String getScheme() { return null; } public String getHost() { return null; } public String getUserInfo() { return null; } public int getPort() { return -1; } public String getPath() { return null; } public String getFragment() { return null; } public String getQueryParameter(String k) { return null; } }\n",
    ],
  ];
  await Promise.all(files.map(([p, src]) => writeFile(p, src, "utf8")));
  return files.map(([p]) => p);
}

describe("CLM-202 P0 Live Proofs — Redeemable SLIP-0039 Vault Recovery & Phone-Compatible Station Hybrid PQC TLS 1.3", () => {
  it(
    "1. End-to-end real vault SLIP-0039 recovery: rejects fresh-256bit, splits active vault recovery key, verifies against real key-slots, refuses foreign shards, redeems on locked daemon to recover original secrets & memories, and verifies .anlife v2 SLIP-0039 slot",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "astra-p0-slip39-vault-"));
      tempDirs.push(root);
      const dataDir = join(root, "data");
      const workspaceDir = join(root, "workspace");
      const exportsDir = join(root, "exports");
      await Promise.all([
        mkdir(dataDir, { recursive: true }),
        mkdir(workspaceDir, { recursive: true }),
        mkdir(exportsDir, { recursive: true }),
      ]);

      const noEvents = { emitEvent: () => undefined };
      const CANARY_SECRET = "P0_VAULT_SECRET_CANARY_9821_REAL_RECOVERY";
      const CANARY_MEMORY = "Captain remembers Orion nebula coordinates 42.19";

      // 1. Start real AstraDaemon with a passphrase-backed encrypted vault & seal real user data
      const daemon1 = new AstraDaemon({
        dataDirOverride: dataDir,
        workspaceDirOverride: workspaceDir,
        startIpcServer: false,
        skipBackgroundTimers: true,
        encryptionPassphrase: "initial-vault-passphrase-2026",
        secretBackend: {
          platform: "linux",
          safeStorageAvailable: false,
          hasSecretService: false,
        },
      });
      await daemon1.start();
      cleanups.push(async () => {
        await daemon1.stop().catch(() => undefined);
      });

      const store1 = daemon1.getEncryptedStore();
      if (!store1) throw new Error("Expected unlocked EncryptedStore on daemon1");
      await store1.writeEncrypted(
        "vault-canary.enc",
        Buffer.from(JSON.stringify({ canary: CANARY_SECRET }), "utf8"),
      );
      const mem1 = new MemoryOsStore({ encryptedStore: store1 });
      await mem1.upsertCoreFact({
        id: "p0-core-1",
        key: "orion_coords",
        value: CANARY_MEMORY,
        pinned: true,
      });

      const requireRpc = (d: AstraDaemon, name: string) => {
        const fn = d.getRegisteredRpcHandler(name);
        if (!fn) throw new Error(`Missing registered RPC handler: ${name}`);
        return fn;
      };

      // 2. Random throwaway "fresh-256bit" secretSource MUST be rejected fail-closed!
      const badSourceRes = (await requireRpc(daemon1, "sovereignRecovery.slip39Generate")(
        {
          groupThreshold: 1,
          groups: [{ label: "Primary", memberThreshold: 2, memberCount: 3 }],
          secretSource: "fresh-256bit",
        },
        noEvents,
      )) as { ok: boolean; error?: string };
      expect(badSourceRes.ok).toBe(false);
      expect(badSourceRes.error).toMatch(/Unsupported secretSource/i);

      // 3. Generate real two-level SLIP-0039 shards for the active encrypted vault
      const slipPass = "sovereign-vault-slip-pass";
      const genRes = (await requireRpc(daemon1, "sovereignRecovery.slip39Generate")(
        {
          groupThreshold: 2,
          groups: [
            { label: "Personal Vault", memberThreshold: 1, memberCount: 1 },
            { label: "Trusted Circle", memberThreshold: 2, memberCount: 3 },
          ],
          passphrase: slipPass,
          iterationExponent: 0,
        },
        noEvents,
      )) as {
        ok: boolean;
        secretSource?: string;
        backupMetadata?: {
          fingerprintSha256: string;
          groupThreshold: number;
          groupCount: number;
          hasPassphrase: boolean;
        };
        result?: {
          masterSecretFingerprintSha256: string;
          groups: Array<{ shares: Array<{ mnemonic: string }> }>;
        };
      };
      expect(genRes.ok).toBe(true);
      expect(genRes.secretSource).toBe("current-recovery-key");
      expect(genRes.backupMetadata?.fingerprintSha256).toBe(
        genRes.result?.masterSecretFingerprintSha256,
      );
      expect(genRes.backupMetadata?.groupThreshold).toBe(2);
      expect(genRes.backupMetadata?.groupCount).toBe(2);
      expect(genRes.backupMetadata?.hasPassphrase).toBe(true);

      const genResult = genRes.result;
      if (!genResult) throw new Error("Expected SLIP-0039 generation result");
      const s0 = genResult.groups[0]?.shares[0]?.mnemonic ?? "";
      const s1a = genResult.groups[1]?.shares[0]?.mnemonic ?? "";
      const s1b = genResult.groups[1]?.shares[2]?.mnemonic ?? "";
      expect(s0.length).toBeGreaterThan(0);
      expect(s1a.length).toBeGreaterThan(0);
      expect(s1b.length).toBeGreaterThan(0);
      const realQuorum = [s0, s1a, s1b];

      // Confirm status persists non-secret backup metadata and zero mnemonics leak into config!
      const status1 = (await requireRpc(daemon1, "sovereignRecovery.status")({}, noEvents)) as {
        slip39Backup: { fingerprintSha256: string } | null;
      };
      expect(status1.slip39Backup?.fingerprintSha256).toBe(genResult.masterSecretFingerprintSha256);
      const serializedConfig = JSON.stringify(daemon1.configView({ showSecrets: true }));
      expect(serializedConfig).not.toContain(s0);
      expect(serializedConfig).not.toContain(s1a);

      // 4. Test-restore confirms unlocksRealVault: true against REAL key-slots.json + ciphertext
      const goodRestore = (await requireRpc(daemon1, "sovereignRecovery.slip39TestRestore")(
        {
          mnemonics: realQuorum,
          passphrase: slipPass,
          expectedFingerprintSha256: genResult.masterSecretFingerprintSha256,
        },
        noEvents,
      )) as { ok: boolean; unlocksRealVault: boolean; matchesExpected: boolean | null };
      expect(goodRestore.ok).toBe(true);
      expect(goodRestore.unlocksRealVault).toBe(true);
      expect(goodRestore.matchesExpected).toBe(true);

      // 5. Foreign / unrelated SLIP-0039 shards MUST return unlocksRealVault: false!
      const foreignShards = generateSlip39Shares({
        masterSecret: randomBytes(32),
        groupThreshold: 1,
        groups: [{ label: "Foreign", memberThreshold: 2, memberCount: 3 }],
        passphrase: slipPass,
        iterationExponent: 0,
      });
      const foreignQuorum = [
        foreignShards.groups[0]?.shares[0]?.mnemonic ?? "",
        foreignShards.groups[0]?.shares[1]?.mnemonic ?? "",
      ];
      const foreignRestore = (await requireRpc(daemon1, "sovereignRecovery.slip39TestRestore")(
        {
          mnemonics: foreignQuorum,
          passphrase: slipPass,
        },
        noEvents,
      )) as { ok: boolean; unlocksRealVault: boolean; errorCode?: string; error?: string };
      expect(foreignRestore.ok).toBe(false);
      expect(foreignRestore.unlocksRealVault).toBe(false);
      expect(foreignRestore.errorCode).toBe("VAULT_MISMATCH");
      expect(foreignRestore.error).toContain("do not unlock the current vault recovery envelope");

      // 6. Verify .anlife v2 hybrid backup WITH SLIP-0039 shards decrypts cleanly using ONLY shards!
      const anlifePath = join(exportsDir, "vault-slip39-hybrid.anlife");
      const anlifeExp = (await requireRpc(daemon1, "sovereignRecovery.anlifeExportHybrid")(
        {
          passphrase: "anlife-passphrase-2026",
          outputPath: anlifePath,
          slip39Mnemonics: realQuorum,
          slip39Passphrase: slipPass,
        },
        noEvents,
      )) as { ok: boolean; summary?: { pqcHybrid: boolean; mlKemCiphertextBytes: number } };
      expect(anlifeExp.ok).toBe(true);
      expect(anlifeExp.summary?.pqcHybrid).toBe(true);
      expect(anlifeExp.summary?.mlKemCiphertextBytes).toBe(1088);

      const anlifeVerByShards = (await requireRpc(daemon1, "sovereignRecovery.anlifeVerifyHybrid")(
        {
          inputPath: anlifePath,
          slip39Mnemonics: realQuorum,
          slip39Passphrase: slipPass,
        },
        noEvents,
      )) as { ok: boolean; pqcHybrid?: boolean; counts?: { coreFacts: number } };
      expect(anlifeVerByShards.ok).toBe(true);
      expect(anlifeVerByShards.pqcHybrid).toBe(true);
      expect(anlifeVerByShards.counts?.coreFacts).toBe(1);

      const anlifeVerWrongShards = (await requireRpc(
        daemon1,
        "sovereignRecovery.anlifeVerifyHybrid",
      )(
        {
          inputPath: anlifePath,
          slip39Mnemonics: foreignQuorum,
          slip39Passphrase: slipPass,
        },
        noEvents,
      )) as { ok: boolean };
      expect(anlifeVerWrongShards.ok).toBe(false);

      await daemon1.stop();

      // 7. Wipe primary access: boot a fresh LOCKED daemon on the exact same dataDir (no passphrase, no OS keyring)
      const lockedDaemon = new AstraDaemon({
        dataDirOverride: dataDir,
        workspaceDirOverride: workspaceDir,
        startIpcServer: false,
        skipBackgroundTimers: true,
        secretBackend: {
          platform: "linux",
          safeStorageAvailable: false,
          hasSecretService: false,
        },
      });
      await expect(lockedDaemon.start()).rejects.toThrow();
      cleanups.push(async () => {
        await lockedDaemon.stop().catch(() => undefined);
      });
      expect(lockedDaemon.isLocked()).toBe(true);
      expect(lockedDaemon.getEncryptedStore()).toBeNull();

      // Generating new SLIP-0039 shards while locked MUST fail closed!
      const lockedGen = (await requireRpc(lockedDaemon, "sovereignRecovery.slip39Generate")(
        {
          groupThreshold: 1,
          groups: [{ label: "LockedAttempt", memberThreshold: 2, memberCount: 3 }],
        },
        noEvents,
      )) as { ok: boolean; error?: string };
      expect(lockedGen.ok).toBe(false);
      expect(lockedGen.error).toContain("Unlock your encrypted vault before generating SLIP-0039");

      // 8. Redeem the exact SLIP-0039 shards on the LOCKED daemon to recover & unlock the real vault!
      const recoveredPassphrase = "recovered-via-slip39-passphrase-2026";
      const redeemRes = (await requireRpc(lockedDaemon, "sovereignRecovery.slip39RecoverVault")(
        {
          mnemonics: realQuorum,
          passphrase: slipPass,
          newPassphrase: recoveredPassphrase,
        },
        noEvents,
      )) as {
        ok: boolean;
        method?: string;
        unlocked?: boolean;
        passphraseSet?: boolean;
      };
      expect(redeemRes.ok).toBe(true);
      expect(redeemRes.method).toBe("slip39");
      expect(redeemRes.unlocked).toBe(true);
      expect(redeemRes.passphraseSet).toBe(true);
      expect(lockedDaemon.isLocked()).toBe(false);

      const unlockedStore = lockedDaemon.getEncryptedStore();
      if (!unlockedStore) throw new Error("Expected unlockedStore after SLIP-0039 recovery");

      // Read back the EXACT original sealed secret & memory!
      const recoveredRaw = await unlockedStore.readEncrypted("vault-canary.enc");
      if (!recoveredRaw) throw new Error("Expected vault-canary.enc after SLIP-0039 recovery");
      expect(JSON.parse(recoveredRaw.toString("utf8"))).toEqual({ canary: CANARY_SECRET });

      const memAfter = new MemoryOsStore({ encryptedStore: unlockedStore });
      const snapAfter = await memAfter.getInspectionSnapshot({ limit: 10 });
      expect(snapAfter.tiers.coreFacts.some((f) => f.value === CANARY_MEMORY)).toBe(true);

      // And confirm the newly bound passphrase re-opens EncryptedStore cleanly on next start!
      const nextStartStore = new EncryptedStore({
        dataDir,
        passphrase: recoveredPassphrase,
        secretBackend: {
          platform: "linux",
          safeStorageAvailable: false,
          hasSecretService: false,
        },
      });
      nextStartStore.verifyKeyAccess();
      const nextRaw = await nextStartStore.readEncrypted("vault-canary.enc");
      if (!nextRaw) throw new Error("Expected vault-canary.enc on next start");
      expect(JSON.parse(nextRaw.toString("utf8"))).toEqual({ canary: CANARY_SECRET });
    },
    testLimit(35_000),
  );

  it(
    "2. Live Station multi-client TLS 1.3 compatibility: X25519MLKEM768 + classical X25519 & P-256 phone/browser HTTP/WS + live telemetry + external client + TLSv1.2 & opt-in strictPqcOnly refusal",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "astra-p0-station-tls-"));
      tempDirs.push(root);
      const cert = makeCert("station-compat.local");

      const station = new Station({
        dir: join(root, "station-default"),
        port: 0,
        onSay: () => true,
        onStop: () => undefined,
        passwordCost: 1 << 14,
        localAddresses: () => ["127.0.0.1"],
        makeCertificate: async (targetDir) => {
          await writeFile(join(targetDir, "cert.pem"), cert.certPem, "utf8");
          await writeFile(join(targetDir, "key.pem"), cert.keyPem, "utf8");
        },
      });
      await station.start();
      cleanups.push(() => station.stop());

      const initTelemetry = station.tlsTelemetry();
      expect(initTelemetry.mode).toBe("hybrid-compatible");
      expect(initTelemetry.strictPqcOnly).toBe(false);
      expect(initTelemetry.ecdhCurve).toBe(PQC_TLS_HYBRID_COMPAT_GROUPS);

      const httpsGet = (tlsOpts: Record<string, unknown>, path = "/") =>
        new Promise<{
          status: number;
          protocol: string | null;
          group: string | null;
          peerSha256: string;
        }>((resolveReq, rejectReq) => {
          const req = httpsRequest(
            {
              host: "127.0.0.1",
              port: station.port,
              path,
              method: "GET",
              rejectUnauthorized: false,
              agent: false,
              ...tlsOpts,
            },
            (res) => {
              const tlsSock = res.socket as TLSSocket;
              const info = inspectPqcTlsSocket(tlsSock);
              const peerCert = tlsSock.getPeerCertificate(false);
              const peerSha256 = peerCert?.raw ? certDerSha256(peerCert.raw) : "";
              res.resume();
              res.on("end", () =>
                resolveReq({
                  status: res.statusCode ?? 0,
                  protocol: info.protocol,
                  group: info.groupName,
                  peerSha256,
                }),
              );
            },
          );
          req.on("error", rejectReq);
          req.end();
        });

      // (a) Node 24 X25519MLKEM768 client negotiates X25519MLKEM768 + HTTP 200
      const pqcRes = await httpsGet(buildPqcTlsClientOptions());
      expect(pqcRes.status).toBe(200);
      expect(pqcRes.protocol).toBe("TLSv1.3");
      expect(pqcRes.group).toBe(PQC_TLS_HYBRID_GROUP);
      expect(pqcRes.peerSha256).toBe(cert.sha256);

      // (b) Classical-only X25519 & P-256 TLS 1.3 clients (Android/iOS/browser) connect cleanly!
      const x25519Res = await httpsGet({ minVersion: "TLSv1.3", ecdhCurve: "X25519" });
      expect(x25519Res.status).toBe(200);
      expect(x25519Res.protocol).toBe("TLSv1.3");
      expect(x25519Res.group).toBe("X25519");
      expect(x25519Res.peerSha256).toBe(cert.sha256);

      const p256Res = await httpsGet({ minVersion: "TLSv1.3", ecdhCurve: "P-256" });
      expect(p256Res.status).toBe(200);
      expect(p256Res.protocol).toBe("TLSv1.3");
      expect(p256Res.group).toBe("prime256v1");
      expect(p256Res.peerSha256).toBe(cert.sha256);

      // Continuity WebSocket upgrade over classical X25519 TLS 1.3 reaches Station cleanly!
      // Set account, pair a device, sign in, and open a real authenticated continuity WS connection
      await station.setAccount("captain", "station-p0-pass-2026");
      const pairing = station.beginPairing();
      const postJsonX25519 = (
        path: string,
        payload: Record<string, unknown>,
        extraHeaders: Record<string, string> = {},
      ) =>
        new Promise<{ status: number; body: Record<string, unknown> }>((resolveReq, rejectReq) => {
          const bodyStr = JSON.stringify(payload);
          const req = httpsRequest(
            {
              host: "127.0.0.1",
              port: station.port,
              path,
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(bodyStr),
                ...extraHeaders,
              },
              minVersion: "TLSv1.3",
              ecdhCurve: "X25519",
              rejectUnauthorized: false,
              agent: false,
            },
            (res) => {
              let raw = "";
              res.on("data", (c: Buffer) => {
                raw += c.toString("utf8");
              });
              res.on("end", () =>
                resolveReq({
                  status: res.statusCode ?? 0,
                  body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
                }),
              );
            },
          );
          req.on("error", rejectReq);
          req.end(bodyStr);
        });

      const pairResp = await postJsonX25519("/pair", {
        code: pairing.code,
        name: "Pixel 9 Phone",
      });
      expect(pairResp.status).toBe(200);
      const deviceToken = String(pairResp.body["token"] ?? "");
      expect(deviceToken.length).toBeGreaterThan(10);

      const signInResp = await postJsonX25519(
        "/sign-in",
        { username: "captain", password: "station-p0-pass-2026" },
        { Authorization: `Bearer ${deviceToken}` },
      );
      expect(signInResp.status).toBe(200);
      const sessionToken = String(signInResp.body["session"] ?? "");
      expect(sessionToken.length).toBeGreaterThan(10);

      // Open raw RFC 6455 WebSocket Upgrade to /api/continuity/stream over classical X25519 TLS 1.3
      const wsStatusLine = await new Promise<string>((resolveWs, rejectWs) => {
        const wsKey = randomBytes(16).toString("base64");
        const sock = tlsConnect(
          {
            host: "127.0.0.1",
            port: station.port,
            minVersion: "TLSv1.3",
            ecdhCurve: "X25519",
            rejectUnauthorized: false,
          },
          () => {
            sock.write(
              `GET ${CONTINUITY_STREAM_PATH} HTTP/1.1\r\n` +
                `Host: 127.0.0.1:${station.port}\r\n` +
                `Upgrade: websocket\r\n` +
                `Connection: Upgrade\r\n` +
                `Sec-WebSocket-Key: ${wsKey}\r\n` +
                `Sec-WebSocket-Version: 13\r\n` +
                `Authorization: Bearer ${deviceToken}\r\n` +
                `X-Session: ${sessionToken}\r\n\r\n`,
            );
          },
        );
        let buf = "";
        sock.on("data", (chunk: Buffer) => {
          buf += chunk.toString("latin1");
          const idx = buf.indexOf("\r\n");
          if (idx !== -1) {
            const line = buf.slice(0, idx);
            sock.destroy();
            resolveWs(line);
          }
        });
        sock.once("error", rejectWs);
      });
      expect(wsStatusLine).toContain("HTTP/1.1 101");

      // Verify live Station telemetry recorded PQC AND classical TLS 1.3 connections!
      const liveTelemetry = station.tlsTelemetry();
      expect(liveTelemetry.pqcConnections).toBeGreaterThanOrEqual(1);
      expect(liveTelemetry.classicalTls13Connections).toBeGreaterThanOrEqual(2);
      expect(liveTelemetry.lastNegotiatedGroup).toBe("X25519");

      // (c) Real external client verification:
      //     - Compile & execute REAL JVM station-client-core PinnedTls.probeReachability against live Station!
      //       Compiles cleanly on any JDK 17+ runner (including Linux CI without Android SDK) via
      //       minimal compile-only android.* stubs for PrivateMeshValidator's unused Android-only helpers.
      if (hasBinary("javac") && hasBinary("java")) {
        const javaOutDir = join(root, "java-classes");
        const stubsDir = join(root, "android-stubs");
        await mkdir(javaOutDir, { recursive: true });
        const stubFiles = await writeAndroidCompileStubs(stubsDir);
        const coreDir = join(
          REPO_ROOT,
          "station-client-core/src/main/java/app/astranavi/core",
        );
        const probeMain = join(root, "ProbePinnedStation.java");
        await writeFile(
          probeMain,
          `import app.astranavi.core.PinnedTls;
public class ProbePinnedStation {
  public static void main(String[] args) {
    PinnedTls.ProbeResult ok = PinnedTls.probeReachability(args[0], args[1], null);
    PinnedTls.ProbeResult bad = PinnedTls.probeReachability(args[0], "0".repeat(64), null);
    System.out.println("OK=" + ok.reachable + ":" + ok.tlsPinned + ":" + ok.httpStatus + ":" + ok.detail);
    System.out.println("BAD=" + bad.reachable + ":" + bad.tlsPinned + ":" + bad.httpStatus);
  }
}
`,
          "utf8",
        );
        await execFileAsync(
          "javac",
          [
            "--release",
            "17",
            "-d",
            javaOutDir,
            ...stubFiles,
            join(coreDir, "PrivateMeshValidator.java"),
            join(coreDir, "PinnedTls.java"),
            probeMain,
          ],
          { encoding: "utf8" },
        );
        const { stdout: javaOut } = await execFileAsync(
          "java",
          ["-cp", javaOutDir, "ProbePinnedStation", `127.0.0.1:${station.port}`, cert.sha256],
          { encoding: "utf8" },
        );
        expect(javaOut).toContain("OK=true:true:");
        expect(javaOut).toContain("BAD=false:false:0");
      }
      if (hasBinary("openssl")) {
        const opensslOut = await new Promise<string>((resolveCmd, rejectCmd) => {
          const child = spawn(
            "openssl",
            [
              "s_client",
              "-connect",
              `127.0.0.1:${station.port}`,
              "-tls1_3",
              "-groups",
              "X25519",
              "-ign_eof",
            ],
            { stdio: ["pipe", "pipe", "pipe"] },
          );
          let out = "";
          child.stdout.on("data", (d: Buffer) => {
            out += d.toString("utf8");
          });
          child.stderr.on("data", (d: Buffer) => {
            out += d.toString("utf8");
          });
          child.on("error", rejectCmd);
          child.on("close", () => resolveCmd(out));
          child.stdin.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${station.port}\r\nConnection: close\r\n\r\n`);
          child.stdin.end();
        });
        expect(opensslOut).toContain("TLSv1.3");
        expect(opensslOut).toContain("HTTP/1.1 200");
      }

      // Verify Android/XR Java & iOS Swift client TLS 1.3 + hybrid group preference contracts
      const pinnedTlsJava = await readFile(
        join(REPO_ROOT, "station-client-core/src/main/java/app/astranavi/core/PinnedTls.java"),
        "utf8",
      );
      expect(pinnedTlsJava).toContain("TLSv1.3");
      expect(pinnedTlsJava).toContain("X25519MLKEM768");
      expect(pinnedTlsJava).toContain("setNamedGroups");
      expect(pinnedTlsJava).toContain("Tls13PreferringSocketFactory");

      const iosRequestsSwift = await readFile(
        join(REPO_ROOT, "ios-app/Sources/AstraStationCore/StationRequests.swift"),
        "utf8",
      );
      expect(iosRequestsSwift).toContain("tlsMinimumSupportedProtocolVersion = .TLSv13");

      const iosVoiceSwift = await readFile(
        join(REPO_ROOT, "ios-app/Sources/AstraStationCore/VoiceStreamClient.swift"),
        "utf8",
      );
      expect(iosVoiceSwift).toContain("tlsMinimumSupportedProtocolVersion = .TLSv13");

      // (d) TLSv1.2 client MUST be rejected fail-closed by default Station!
      await expect(
        new Promise<void>((resolveConn, rejectConn) => {
          const s = tlsConnect({
            host: "127.0.0.1",
            port: station.port,
            minVersion: "TLSv1.2",
            maxVersion: "TLSv1.2",
            ecdhCurve: "X25519",
            rejectUnauthorized: false,
          });
          s.once("secureConnect", () => {
            s.destroy();
            resolveConn();
          });
          s.once("error", rejectConn);
        }),
      ).rejects.toThrow();

      // (e) Opt-in strictPqcOnly: true Station accepts X25519MLKEM768 & rejects classical X25519 fail-closed!
      const strictStation = new Station({
        dir: join(root, "station-strict"),
        port: 0,
        strictPqcOnly: true,
        onSay: () => true,
        onStop: () => undefined,
        passwordCost: 1 << 14,
        localAddresses: () => ["127.0.0.1"],
        makeCertificate: async (targetDir) => {
          await writeFile(join(targetDir, "cert.pem"), cert.certPem, "utf8");
          await writeFile(join(targetDir, "key.pem"), cert.keyPem, "utf8");
        },
      });
      await strictStation.start();
      cleanups.push(() => strictStation.stop());

      expect(strictStation.tlsTelemetry().mode).toBe("strict-pqc-only");
      expect(strictStation.tlsTelemetry().ecdhCurve).toBe(PQC_TLS_HYBRID_GROUP);

      // X25519MLKEM768 client succeeds against strict Station
      const strictPqc = await new Promise<{ status: number; group: string | null }>(
        (resolveReq, rejectReq) => {
          const req = httpsRequest(
            {
              host: "127.0.0.1",
              port: strictStation.port,
              path: "/",
              method: "GET",
              rejectUnauthorized: false,
              agent: false,
              ...buildPqcTlsClientOptions(),
            },
            (res) => {
              const info = assertPqcTlsHandshake(res.socket as TLSSocket, {
                role: "client",
                context: "Strict Station test",
              });
              res.resume();
              res.on("end", () => resolveReq({ status: res.statusCode ?? 0, group: info.groupName }));
            },
          );
          req.on("error", rejectReq);
          req.end();
        },
      );
      expect(strictPqc.status).toBe(200);
      expect(strictPqc.group).toBe(PQC_TLS_HYBRID_GROUP);
      expect(strictStation.tlsTelemetry().pqcConnections).toBe(1);

      // Classical X25519 client rejected fail-closed by strict Station!
      await expect(
        new Promise<void>((resolveConn, rejectConn) => {
          const s = tlsConnect({
            host: "127.0.0.1",
            port: strictStation.port,
            minVersion: "TLSv1.3",
            ecdhCurve: "X25519",
            rejectUnauthorized: false,
          });
          s.once("secureConnect", () => {
            s.destroy();
            resolveConn();
          });
          s.once("error", rejectConn);
        }),
      ).rejects.toThrow();
    },
    testLimit(35_000),
  );

  it(
    "3. Enforces locked-vault IPC reachability for slip39RecoverVault vs assertDataUnlocked lock gate for slip39Generate, plus live setStationStrictPqcOnly toggle",
    async () => {
      const ipcSource = await readFile(
        join(REPO_ROOT, "src/main/settingsHandlers/sovereignRecoveryIpc.ts"),
        "utf8",
      );
      // slip39Generate must enforce assertDataUnlocked, while slip39RecoverVault must only enforce assertSettingsWindow
      const genBlockStart = ipcSource.indexOf("SOVEREIGN_RECOVERY_IPC_CHANNELS.slip39Generate");
      const verifyBlockStart = ipcSource.indexOf("SOVEREIGN_RECOVERY_IPC_CHANNELS.slip39VerifyShare");
      const recoverBlockStart = ipcSource.indexOf("SOVEREIGN_RECOVERY_IPC_CHANNELS.slip39RecoverVault");
      const anlifeBlockStart = ipcSource.indexOf("SOVEREIGN_RECOVERY_IPC_CHANNELS.anlifeExportHybrid");
      expect(genBlockStart).toBeGreaterThan(-1);
      expect(recoverBlockStart).toBeGreaterThan(verifyBlockStart);
      const genBlock = ipcSource.slice(genBlockStart, verifyBlockStart);
      const recoverBlock = ipcSource.slice(recoverBlockStart, anlifeBlockStart);
      expect(genBlock).toContain("assertSettingsWindow(event)");
      expect(genBlock).toContain("assertDataUnlocked(");
      expect(genBlock).not.toContain("fresh-256bit");
      expect(recoverBlock).toContain("assertSettingsWindow(event)");
      expect(recoverBlock).not.toContain("assertDataUnlocked(");

      // Verify daemon sovereignRecovery.setStationStrictPqcOnly toggles config + telemetry live
      const root = await mkdtemp(join(tmpdir(), "astra-p0-strict-toggle-"));
      tempDirs.push(root);
      const dataDir = join(root, "data");
      const workspaceDir = join(root, "workspace");
      await Promise.all([mkdir(dataDir, { recursive: true }), mkdir(workspaceDir, { recursive: true })]);
      const daemon = new AstraDaemon({
        dataDirOverride: dataDir,
        workspaceDirOverride: workspaceDir,
        startIpcServer: false,
        skipBackgroundTimers: true,
        encryptionPassphrase: "toggle-test-passphrase-2026",
      });
      await daemon.start();
      cleanups.push(async () => {
        await daemon.stop().catch(() => undefined);
      });
      const noEvents = { emitEvent: () => undefined };
      const setStrict = daemon.getRegisteredRpcHandler("sovereignRecovery.setStationStrictPqcOnly");
      const getStatus = daemon.getRegisteredRpcHandler("sovereignRecovery.status");
      if (!setStrict || !getStatus) {
        throw new Error("Missing sovereignRecovery RPC handlers on daemon");
      }

      const s0 = (await getStatus({}, noEvents)) as {
        stationTls: { strictPqcOnly: boolean; mode: string; ecdhCurve: string };
      };
      expect(s0.stationTls.strictPqcOnly).toBe(false);
      expect(s0.stationTls.mode).toBe("hybrid-compatible");

      const s1 = (await setStrict({ strictPqcOnly: true }, noEvents)) as {
        stationTls: { strictPqcOnly: boolean; mode: string; ecdhCurve: string };
      };
      expect(s1.stationTls.strictPqcOnly).toBe(true);
      expect(s1.stationTls.mode).toBe("strict-pqc-only");
      expect(s1.stationTls.ecdhCurve).toBe(PQC_TLS_HYBRID_GROUP);

      const s2 = (await setStrict({ strictPqcOnly: false }, noEvents)) as {
        stationTls: { strictPqcOnly: boolean; mode: string; ecdhCurve: string };
      };
      expect(s2.stationTls.strictPqcOnly).toBe(false);
      expect(s2.stationTls.mode).toBe("hybrid-compatible");
      expect(s2.stationTls.ecdhCurve).toBe(PQC_TLS_HYBRID_COMPAT_GROUPS);
    },
    testLimit(20_000),
  );
});
