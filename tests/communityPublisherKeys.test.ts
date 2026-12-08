import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertPcLocalOrigin,
  COMMUNITY_PUBLISHER_KEYS_FILE,
  CommunityPublisherKeyring,
  CommunityPublisherKeyringError,
  enforceDevUnsignedCapabilityLock,
  redactCommunityKeysForSupportBundle,
  verifyPluginBundleWithTrustTiers,
  verifyPluginWithTrustTiers,
} from "../src/core/communityPublisherKeys.ts";
import {
  EncryptedStore,
  KeyUnavailableError,
  type KeyringSecretBackend,
} from "../src/core/encryptedStore.ts";
import { signPluginManifest, type PluginManifest } from "../src/core/pluginSdk.ts";
import {
  BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM,
  computeBufferSha256Hex,
  FIRST_PARTY_RELEASE_KEY_ID,
  validateAndFingerprintEd25519PublicKey,
  verifySignedPlugin,
} from "../src/core/pluginSigning.ts";
import { assertSupportBundleSafe } from "../src/core/supportBundle.ts";
import {
  COMMUNITY_PUBLISHER_IPC_CHANNELS,
  COMMUNITY_PUBLISHER_RPC_METHODS,
  DEV_UNSIGNED_LOCKED_CAPABILITIES,
  WASM_PLUGIN_TRUST_TIERS,
  type CommunityKeyCallerOrigin,
} from "../src/shared/wasmCommunityIpc.ts";

const ROOT = join(import.meta.dirname, "..");
const EXAMPLE_WASM_PATH = join(ROOT, "examples", "wasm-plugin", "plugin.wasm");
const EXAMPLE_MANIFEST_PATH = join(ROOT, "examples", "wasm-plugin", "manifest.template.json");

const tempDirs: string[] = [];

async function makeTempDir(prefix = "astra-community-keys-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function makeEd25519KeyPair() {
  const kp = generateKeyPairSync("ed25519");
  const publicKeyPem = kp.publicKey.export({ type: "spki", format: "pem" }).toString();
  const privateKeyPem = kp.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const spkiDer = kp.publicKey.export({ type: "spki", format: "der" });
  const fingerprintSha256 = createHash("sha256").update(spkiDer).digest("hex");
  return { publicKeyPem, privateKeyPem, fingerprintSha256 };
}

function makeEncryptedStoreRig(dataDir: string, options: { locked?: boolean } = {}) {
  const secrets = new Map<string, Buffer>();
  let locked = options.locked ?? false;
  const keyring: KeyringSecretBackend = {
    getSecret: (id) => {
      if (locked) throw new Error("OS keyring locked");
      const val = secrets.get(id);
      return val ? Buffer.from(val) : null;
    },
    setSecret: (id, secret) => {
      if (locked) throw new Error("OS keyring locked");
      secrets.set(id, Buffer.from(secret));
    },
  };
  const secretBackend = {
    platform: "linux" as const,
    safeStorageAvailable: true,
    hasSecretService: true,
  };
  const store = new EncryptedStore({ dataDir, keyring, secretBackend });
  return {
    store,
    secrets,
    setLocked: (next: boolean) => {
      locked = next;
    },
    makeFreshStore: () => new EncryptedStore({ dataDir, keyring, secretBackend }),
  };
}

async function writeWasmPluginDir(
  parentDir: string,
  folderName: string,
  options: {
    id?: string;
    privateKeyPem?: string | null;
    permissions?: PluginManifest["permissions"];
    extraManifestFields?: Record<string, unknown>;
    rawManifestOverrides?: Partial<PluginManifest>;
    entryBytes?: Buffer;
  } = {},
): Promise<{
  dir: string;
  manifest: PluginManifest;
  manifestBytes: Buffer;
  entryBytes: Buffer;
  entrySha256: string;
  manifestSha256: string;
  signature: string | null;
}> {
  const dir = join(parentDir, folderName);
  await mkdir(dir, { recursive: true });
  const entryBytes = options.entryBytes ?? readFileSync(EXAMPLE_WASM_PATH);
  const template = JSON.parse(readFileSync(EXAMPLE_MANIFEST_PATH, "utf8")) as PluginManifest;
  const permissions = options.permissions ?? template.permissions;
  const filteredTools = (options.rawManifestOverrides?.tools ?? template.tools ?? []).filter((t) =>
    permissions.includes(t.requiredScope),
  );
  const retainedToolNames = new Set(filteredTools.map((t) => t.name));
  const filteredEvals = (options.rawManifestOverrides?.evalCases ?? template.evalCases ?? []).filter(
    (tc) => retainedToolNames.has(tc.tool),
  );
  const entrySha256 = computeBufferSha256Hex(entryBytes);
  const manifest: PluginManifest = {
    ...template,
    ...options.rawManifestOverrides,
    id: options.id ?? "community-wasm-demo",
    runtime: "wasm",
    entry: "plugin.wasm",
    permissions,
    tools: filteredTools,
    evalCases: filteredEvals,
    sha256: entrySha256,
  };
  const manifestObj = {
    ...manifest,
    ...(options.extraManifestFields ?? {}),
  };
  const manifestText = `${JSON.stringify(manifestObj, null, 2)}\n`;
  const manifestBytes = Buffer.from(manifestText, "utf8");
  const manifestSha256 = computeBufferSha256Hex(manifestBytes);

  await writeFile(join(dir, "plugin.wasm"), entryBytes);
  await writeFile(join(dir, "manifest.json"), manifestBytes);

  let signature: string | null = null;
  if (options.privateKeyPem) {
    signature = signPluginManifest(manifest, options.privateKeyPem);
    await writeFile(join(dir, "manifest.sig"), `${signature}\n`, "utf8");
  }

  return { dir, manifest, manifestBytes, entryBytes, entrySha256, manifestSha256, signature };
}

async function writeNativeJsPluginDir(
  parentDir: string,
  folderName: string,
  options: {
    id?: string;
    privateKeyPem?: string | null;
    explicitRuntimeNode?: boolean;
  } = {},
): Promise<{
  dir: string;
  manifest: PluginManifest;
  entryBytes: Buffer;
  entrySha256: string;
  manifestSha256: string;
}> {
  const dir = join(parentDir, folderName);
  await mkdir(dir, { recursive: true });
  const entryBytes = Buffer.from('export default async () => ({ ok: true });\n', "utf8");
  const entrySha256 = computeBufferSha256Hex(entryBytes);
  const manifest: PluginManifest = {
    id: options.id ?? "community-native-attempt",
    name: "Native JS Plugin Attempt",
    version: "1.0.0",
    author: "Third Party",
    description: "Native JS plugin that must never be authorized by community keys or dev pins.",
    ...(options.explicitRuntimeNode ? { runtime: "node" as const } : {}),
    entry: "index.mjs",
    permissions: ["register_tool"],
    tools: [
      {
        name: "plugin:native_attempt.ping",
        description: "Ping",
        requiredScope: "register_tool",
        readOnly: true,
      },
    ],
    sha256: entrySha256,
  };
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  await writeFile(join(dir, "index.mjs"), entryBytes);
  await writeFile(join(dir, "manifest.json"), manifestBytes);
  if (options.privateKeyPem) {
    const sig = signPluginManifest(manifest, options.privateKeyPem);
    await writeFile(join(dir, "manifest.sig"), `${sig}\n`, "utf8");
  }
  return {
    dir,
    manifest,
    entryBytes,
    entrySha256,
    manifestSha256: computeBufferSha256Hex(manifestBytes),
  };
}

describe("PC-Only Sealed WASM-Only Community Publisher Keys & Dev-Unsigned Quarantine (T-6b)", () => {
  it("exports clean browser-safe IPC/RPC contracts and trust tier constants", () => {
    expect(WASM_PLUGIN_TRUST_TIERS).toEqual(["first-party", "community-publisher", "dev-unsigned"]);
    expect(DEV_UNSIGNED_LOCKED_CAPABILITIES).toEqual([
      "network",
      "secrets",
      "host_http",
      "host_ws",
    ]);
    expect(COMMUNITY_PUBLISHER_KEYS_FILE).toBe("community-publisher-keys.enc");
    expect(Object.values(COMMUNITY_PUBLISHER_RPC_METHODS).every((m) => m.startsWith("plugins."))).toBe(
      true,
    );
    expect(
      Object.values(COMMUNITY_PUBLISHER_IPC_CHANNELS).every((c) => c.startsWith("settings:")),
    ).toBe(true);
  });

  it("enforces PC-only origin on every mutating method, rejecting station/phone/remote/plugin/mcp/a2a/missing", async () => {
    const root = await makeTempDir();
    const rig = makeEncryptedStoreRig(join(root, "data"));
    const keyring = new CommunityPublisherKeyring({ encryptedStore: rig.store });
    await keyring.load();

    const kp = makeEd25519KeyPair();
    const added = await keyring.addPublisherKey({
      callerOrigin: "pc-local",
      label: "Trusted Dev",
      publicKeyPem: kp.publicKeyPem,
    });
    const fakeHash = "a".repeat(64);
    await keyring.pinDevUnsignedWasm({
      callerOrigin: "pc-local",
      pluginId: "local-dev-wasm",
      entrySha256: fakeHash,
      manifestSha256: fakeHash,
    });

    const forbiddenOrigins: unknown[] = [
      "station",
      "phone",
      "remote",
      "plugin",
      "mcp",
      "a2a",
      "unknown",
      "",
      undefined,
      null,
    ];

    for (const origin of forbiddenOrigins) {
      expect(() => assertPcLocalOrigin(origin, "test")).toThrow(CommunityPublisherKeyringError);
      await expect(
        keyring.addPublisherKey({
          callerOrigin: origin as CommunityKeyCallerOrigin,
          label: "Remote Attack",
          publicKeyPem: makeEd25519KeyPair().publicKeyPem,
        }),
      ).rejects.toMatchObject({ code: "PC_LOCAL_ONLY" });

      await expect(
        keyring.revokePublisherKey({
          callerOrigin: origin as CommunityKeyCallerOrigin,
          keyId: added.id,
        }),
      ).rejects.toMatchObject({ code: "PC_LOCAL_ONLY" });

      await expect(
        keyring.removePublisherKey({
          callerOrigin: origin as CommunityKeyCallerOrigin,
          keyId: added.id,
        }),
      ).rejects.toMatchObject({ code: "PC_LOCAL_ONLY" });

      await expect(
        keyring.pinDevUnsignedWasm({
          callerOrigin: origin as CommunityKeyCallerOrigin,
          pluginId: "remote-pin-attempt",
          entrySha256: fakeHash,
          manifestSha256: fakeHash,
        }),
      ).rejects.toMatchObject({ code: "PC_LOCAL_ONLY" });

      await expect(
        keyring.unpinDevUnsignedWasm({
          callerOrigin: origin as CommunityKeyCallerOrigin,
          pluginId: "local-dev-wasm",
        }),
      ).rejects.toMatchObject({ code: "PC_LOCAL_ONLY" });
    }

    // Keyring state remains completely unchanged after all rejected remote attempts.
    expect(keyring.listPublisherKeys()).toHaveLength(1);
    expect(keyring.listPublisherKeys()[0]?.revokedAt).toBeUndefined();
    expect(keyring.listDevUnsignedPins()).toHaveLength(1);
  });

  it("strictly validates Ed25519 SPKI public keys, rejecting private keys, RSA/EC/X25519 keys, malformed PEM, and duplicates without echoing key bytes", async () => {
    const root = await makeTempDir();
    const rig = makeEncryptedStoreRig(join(root, "data"));
    let nowMs = Date.parse("2026-12-07T12:00:00.000Z");
    const keyring = new CommunityPublisherKeyring({
      encryptedStore: rig.store,
      now: () => new Date(nowMs),
    });
    await keyring.load();

    const ed = makeEd25519KeyPair();
    const edPrivateBody = ed.privateKeyPem
      .split("\n")
      .filter((line) => line && !line.startsWith("-----"))
      .join("");

    // Private Ed25519 key MUST be explicitly rejected (Node createPublicKey alone would accept it!)
    try {
      await keyring.addPublisherKey({
        callerOrigin: "pc-local",
        label: "Accidental Private Key",
        publicKeyPem: ed.privateKeyPem,
      });
      throw new Error("Expected private key rejection");
    } catch (err) {
      expect(err).toBeInstanceOf(CommunityPublisherKeyringError);
      expect((err as CommunityPublisherKeyringError).code).toBe("INVALID_KEY");
      expect((err as Error).message).toMatch(/private key/i);
      expect((err as Error).message).not.toContain(edPrivateBody.slice(0, 24));
    }

    // RSA public key rejected
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const rsaPubPem = rsa.publicKey.export({ type: "spki", format: "pem" }).toString();
    await expect(
      keyring.addPublisherKey({
        callerOrigin: "pc-local",
        label: "RSA Key",
        publicKeyPem: rsaPubPem,
      }),
    ).rejects.toMatchObject({ code: "INVALID_KEY" });

    // EC P-256 public key rejected
    const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const ecPubPem = ec.publicKey.export({ type: "spki", format: "pem" }).toString();
    await expect(
      keyring.addPublisherKey({
        callerOrigin: "pc-local",
        label: "EC Key",
        publicKeyPem: ecPubPem,
      }),
    ).rejects.toMatchObject({ code: "INVALID_KEY" });

    // X25519 public key rejected
    const x25519 = generateKeyPairSync("x25519");
    const x25519PubPem = x25519.publicKey.export({ type: "spki", format: "pem" }).toString();
    await expect(
      keyring.addPublisherKey({
        callerOrigin: "pc-local",
        label: "X25519 Key",
        publicKeyPem: x25519PubPem,
      }),
    ).rejects.toMatchObject({ code: "INVALID_KEY" });

    // Malformed / multi-block PEM rejected
    for (const badPem of [
      "",
      "not-a-pem",
      "-----BEGIN PUBLIC KEY-----\nnot*valid*base64!\n-----END PUBLIC KEY-----",
      `${ed.publicKeyPem}\n${ed.privateKeyPem}`,
      `${ed.publicKeyPem}\0`,
    ]) {
      expect(() => validateAndFingerprintEd25519PublicKey(badPem)).toThrow();
    }

    // Already-expired key rejected on add
    await expect(
      keyring.addPublisherKey({
        callerOrigin: "pc-local",
        label: "Past Expiry",
        publicKeyPem: ed.publicKeyPem,
        expiresAt: "2026-12-07T11:59:59.000Z",
      }),
    ).rejects.toMatchObject({ code: "INVALID_EXPIRY" });

    // Empty allowedPluginIds rejected fail-closed
    await expect(
      keyring.addPublisherKey({
        callerOrigin: "pc-local",
        label: "Empty Allowlist",
        publicKeyPem: ed.publicKeyPem,
        allowedPluginIds: [],
      }),
    ).rejects.toMatchObject({ code: "INVALID_PLUGIN_ID" });

    // Valid Ed25519 public key succeeds with canonical lowercase 64-hex DER SHA-256 fingerprint
    const view = await keyring.addPublisherKey({
      callerOrigin: "pc-local",
      label: "Alice WASM Studio",
      publicKeyPem: ed.publicKeyPem.replace(/\n/g, "\r\n"),
      expiresAt: "2026-12-08T12:00:00.000Z",
      allowedPluginIds: ["wasm-alpha", "wasm-beta"],
    });
    expect(view.fingerprintSha256).toBe(ed.fingerprintSha256);
    expect(view.fingerprintSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(view.scope).toBe("wasm-only");
    expect(view.origin).toBe("pc-local");
    expect(view.allowedPluginIds).toEqual(["wasm-alpha", "wasm-beta"]);
    expect("publicKeyPem" in view).toBe(false);

    // Duplicate fingerprint rejected even with different label
    await expect(
      keyring.addPublisherKey({
        callerOrigin: "pc-local",
        label: "Duplicate Key",
        publicKeyPem: ed.publicKeyPem,
      }),
    ).rejects.toMatchObject({ code: "DUPLICATE_KEY" });

    // Revoking does NOT allow re-adding duplicate to un-revoke
    const revoked = await keyring.revokePublisherKey({ callerOrigin: "pc-local", keyId: view.id });
    expect(revoked.revokedAt).toBe("2026-12-07T12:00:00.000Z");
    await expect(
      keyring.addPublisherKey({
        callerOrigin: "pc-local",
        label: "Sneaky Unrevoke",
        publicKeyPem: ed.publicKeyPem,
      }),
    ).rejects.toMatchObject({ code: "DUPLICATE_KEY" });

    // Explicit removal allows re-adding cleanly
    expect(await keyring.removePublisherKey({ callerOrigin: "pc-local", keyId: view.id })).toBe(true);
    expect(await keyring.removePublisherKey({ callerOrigin: "pc-local", keyId: view.id })).toBe(false);
    nowMs += 1000;
    const readded = await keyring.addPublisherKey({
      callerOrigin: "pc-local",
      label: "Re-added Studio",
      publicKeyPem: ed.publicKeyPem,
    });
    expect(readded.id).not.toBe(view.id);
    expect(readded.fingerprintSha256).toBe(ed.fingerprintSha256);
  });

  it("enforces WASM-only invariant: community key verifies signed WASM plugins, respects scope/expiry/revocation, and FAILS CLOSED on native JS plugins", async () => {
    const root = await makeTempDir();
    const rig = makeEncryptedStoreRig(join(root, "data"));
    let nowMs = Date.parse("2026-12-07T12:00:00.000Z");
    const keyring = new CommunityPublisherKeyring({
      encryptedStore: rig.store,
      now: () => new Date(nowMs),
    });
    await keyring.load();

    const communityKp = makeEd25519KeyPair();
    const scopedKp = makeEd25519KeyPair();

    const activeKey = await keyring.addPublisherKey({
      callerOrigin: "pc-local",
      label: "Community WASM Publisher",
      publicKeyPem: communityKp.publicKeyPem,
      expiresAt: "2026-12-07T13:00:00.000Z",
    });

    await keyring.addPublisherKey({
      callerOrigin: "pc-local",
      label: "Scoped WASM Publisher",
      publicKeyPem: scopedKp.publicKeyPem,
      allowedPluginIds: ["allowed-wasm-only"],
    });

    // 1. Signed WASM plugin verifies cleanly as trustTier: "community-publisher"
    const wasmPlugin = await writeWasmPluginDir(root, "wasm-signed", {
      id: "community-wasm-demo",
      privateKeyPem: communityKp.privateKeyPem,
    });
    const okRes = await verifyPluginWithTrustTiers(wasmPlugin.dir, {
      keyring,
      evalContext: { workspace: root, home: root },
      now: new Date(nowMs),
    });
    expect(okRes.ok, okRes.ok ? "" : okRes.reason).toBe(true);
    if (okRes.ok) {
      expect(okRes.trustTier).toBe("community-publisher");
      if (okRes.trustTier === "community-publisher") {
        expect(okRes.publisherKeyId).toBe(activeKey.id);
        expect(okRes.publisherFingerprintSha256).toBe(communityKp.fingerprintSha256);
      }
      expect(okRes.entrySha256).toBe(wasmPlugin.entrySha256);
      expect(okRes.manifestSha256).toBe(wasmPlugin.manifestSha256);
    }

    // 2. CRITICAL WASM-ONLY INVARIANT: Native JS plugin signed by the EXACT SAME active community key FAILS CLOSED!
    const nativeImplicit = await writeNativeJsPluginDir(root, "native-implicit", {
      id: "native-implicit-js",
      privateKeyPem: communityKp.privateKeyPem,
      explicitRuntimeNode: false,
    });
    const nativeExplicit = await writeNativeJsPluginDir(root, "native-explicit", {
      id: "native-explicit-js",
      privateKeyPem: communityKp.privateKeyPem,
      explicitRuntimeNode: true,
    });

    for (const nativeDir of [nativeImplicit.dir, nativeExplicit.dir]) {
      const denied = await verifyPluginWithTrustTiers(nativeDir, {
        keyring,
        now: new Date(nowMs),
      });
      expect(denied.ok).toBe(false);
      if (!denied.ok) {
        expect(denied.code).toBe("NATIVE_REQUIRES_FIRST_PARTY");
        expect(denied.reason).toMatch(/WASM-only|first-party/i);
      }
    }

    // 3. allowedPluginIds scoping: matches allowed ID, fails closed for out-of-scope ID
    const allowedWasm = await writeWasmPluginDir(root, "wasm-allowed", {
      id: "allowed-wasm-only",
      privateKeyPem: scopedKp.privateKeyPem,
    });
    const scopedOk = await verifyPluginWithTrustTiers(allowedWasm.dir, {
      keyring,
      now: new Date(nowMs),
    });
    expect(scopedOk.ok).toBe(true);
    if (scopedOk.ok) expect(scopedOk.trustTier).toBe("community-publisher");

    const outOfScopeWasm = await writeWasmPluginDir(root, "wasm-out-of-scope", {
      id: "forbidden-wasm-id",
      privateKeyPem: scopedKp.privateKeyPem,
    });
    const scopedDenied = await verifyPluginWithTrustTiers(outOfScopeWasm.dir, {
      keyring,
      now: new Date(nowMs),
    });
    expect(scopedDenied.ok).toBe(false);
    if (!scopedDenied.ok) expect(scopedDenied.code).toBe("PUBLISHER_KEY_SCOPE_MISMATCH");

    // 4. Expiry enforcement: advancing clock past expiresAt fails closed
    const expiredRes = await verifyPluginWithTrustTiers(wasmPlugin.dir, {
      keyring,
      now: new Date(Date.parse("2026-12-07T13:00:01.000Z")),
    });
    expect(expiredRes.ok).toBe(false);
    if (!expiredRes.ok) expect(expiredRes.code).toBe("PUBLISHER_KEY_EXPIRED");

    // 5. Immediate revocation fails closed even before expiresAt
    await keyring.revokePublisherKey({ callerOrigin: "pc-local", keyId: activeKey.id });
    const revokedRes = await verifyPluginWithTrustTiers(wasmPlugin.dir, {
      keyring,
      now: new Date(nowMs),
    });
    expect(revokedRes.ok).toBe(false);
    if (!revokedRes.ok) expect(revokedRes.code).toBe("PUBLISHER_KEY_REVOKED");

    // 6. First-party bundled plugins still verify as trustTier: "first-party"
    const bundled = await verifyPluginWithTrustTiers(join(ROOT, "plugins", "obs-cohost"), {
      keyring,
      evalContext: { workspace: ROOT, home: root },
    });
    expect(bundled.ok, bundled.ok ? "" : bundled.reason).toBe(true);
    if (bundled.ok) {
      expect(bundled.trustTier).toBe("first-party");
      if (bundled.trustTier === "first-party") {
        expect(bundled.publisherKeyId).toBe(FIRST_PARTY_RELEASE_KEY_ID);
      }
    }

    nowMs += 1000;
  });

  it("enforces dev-unsigned WASM quarantine: exact entry + manifest SHA-256 pinning, 1-byte drift refusal, and hard capability lock", async () => {
    const root = await makeTempDir();
    const rig = makeEncryptedStoreRig(join(root, "data"));
    const keyring = new CommunityPublisherKeyring({ encryptedStore: rig.store });
    await keyring.load();

    // Pure + RO-VFS + KV unsigned dev .wasm plugin
    const safeDev = await writeWasmPluginDir(root, "dev-safe", {
      id: "dev-local-ro-kv",
      privateKeyPem: null,
      permissions: ["register_tool", "read_workspace"],
      extraManifestFields: { capabilities: { kv: true, ro_vfs: true } },
    });

    // Unpinned unsigned dev .wasm MUST fail closed
    const unpinned = await verifyPluginWithTrustTiers(safeDev.dir, { keyring });
    expect(unpinned.ok).toBe(false);
    if (!unpinned.ok) expect(unpinned.code).toBe("UNSIGNED_NOT_PINNED");

    // Pin exact entrySha256 AND manifestSha256 from PC-local
    const pin = await keyring.pinDevUnsignedWasmDirectory({
      callerOrigin: "pc-local",
      pluginDir: safeDev.dir,
    });
    expect(pin.pluginId).toBe("dev-local-ro-kv");
    expect(pin.entrySha256).toBe(safeDev.entrySha256);
    expect(pin.manifestSha256).toBe(safeDev.manifestSha256);
    expect(pin.origin).toBe("pc-local");
    expect(pin.lockedCapabilities).toEqual(["network", "secrets", "host_http", "host_ws"]);

    // Exact match passes with trustTier: "dev-unsigned"
    const verified = await verifyPluginWithTrustTiers(safeDev.dir, {
      keyring,
      evalContext: { workspace: root, home: root },
    });
    expect(verified.ok, verified.ok ? "" : verified.reason).toBe(true);
    if (verified.ok) {
      expect(verified.trustTier).toBe("dev-unsigned");
      if (verified.trustTier === "dev-unsigned") {
        expect(verified.lockedCapabilities).toEqual(["network", "secrets", "host_http", "host_ws"]);
        expect(verified.signature).toBeNull();
      }
    }

    // In-memory bundle verifier also succeeds when exact manifestBytes + entryBytes match
    const bundleOk = await verifyPluginBundleWithTrustTiers(
      {
        manifest: JSON.parse(safeDev.manifestBytes.toString("utf8")),
        manifestBytes: safeDev.manifestBytes,
        entryBytes: safeDev.entryBytes,
        signature: null,
        evalContext: { workspace: root, home: root },
      },
      { keyring },
    );
    expect(bundleOk.ok, bundleOk.ok ? "" : bundleOk.reason).toBe(true);
    if (bundleOk.ok) expect(bundleOk.trustTier).toBe("dev-unsigned");

    // 1-byte .wasm drift MUST fail closed
    const driftedWasmDir = join(root, "dev-wasm-drift");
    await cp(safeDev.dir, driftedWasmDir, { recursive: true });
    const mutatedWasm = Buffer.from(safeDev.entryBytes);
    mutatedWasm[mutatedWasm.length - 1] = (mutatedWasm[mutatedWasm.length - 1] ?? 0) ^ 0x01;
    await writeFile(join(driftedWasmDir, "plugin.wasm"), mutatedWasm);
    const wasmDriftRes = await verifyPluginWithTrustTiers(driftedWasmDir, { keyring });
    expect(wasmDriftRes.ok).toBe(false);
    if (!wasmDriftRes.ok) expect(wasmDriftRes.code).toBe("DEV_PIN_ENTRY_MISMATCH");

    // 1-byte manifest.json drift (even single trailing space) MUST fail closed
    const driftedManifestDir = join(root, "dev-manifest-drift");
    await cp(safeDev.dir, driftedManifestDir, { recursive: true });
    await writeFile(
      join(driftedManifestDir, "manifest.json"),
      Buffer.concat([safeDev.manifestBytes, Buffer.from(" ")]),
    );
    const manifestDriftRes = await verifyPluginWithTrustTiers(driftedManifestDir, { keyring });
    expect(manifestDriftRes.ok).toBe(false);
    if (!manifestDriftRes.ok) expect(manifestDriftRes.code).toBe("DEV_PIN_MANIFEST_MISMATCH");

    // A plugin carrying a BAD manifest.sig MUST NOT silently fall back to dev-unsigned even when hashes are pinned
    const badSigDir = join(root, "dev-bad-sig");
    await cp(safeDev.dir, badSigDir, { recursive: true });
    await writeFile(join(badSigDir, "manifest.sig"), `${signPluginManifest(safeDev.manifest, makeEd25519KeyPair().privateKeyPem)}\n`);
    const badSigRes = await verifyPluginWithTrustTiers(badSigDir, { keyring });
    expect(badSigRes.ok).toBe(false);
    if (!badSigRes.ok) expect(badSigRes.code).toBe("SIGNATURE_FAILED");

    // Even if a dev pin was somehow inserted for a native JS plugin, native JS MUST FAIL CLOSED!
    const nativeUnsigned = await writeNativeJsPluginDir(root, "native-unsigned", {
      id: "native-dev-attempt",
      privateKeyPem: null,
    });
    await keyring.pinDevUnsignedWasm({
      callerOrigin: "pc-local",
      pluginId: nativeUnsigned.manifest.id,
      entrySha256: nativeUnsigned.entrySha256,
      manifestSha256: nativeUnsigned.manifestSha256,
    });
    const nativePinnedRes = await verifyPluginWithTrustTiers(nativeUnsigned.dir, { keyring });
    expect(nativePinnedRes.ok).toBe(false);
    if (!nativePinnedRes.ok) expect(nativePinnedRes.code).toBe("NATIVE_REQUIRES_FIRST_PARTY");

    // Hard capability lock: ANY network / hosts / HTTP / WS / MCP / env / secrets request FAILS CLOSED!
    const forbiddenCases: Array<{
      label: string;
      permissions?: PluginManifest["permissions"];
      extraManifestFields?: Record<string, unknown>;
      rawManifestOverrides?: Partial<PluginManifest>;
    }> = [
      { label: "read_web permission", permissions: ["register_tool", "read_web"] },
      { label: "connect_mcp permission", permissions: ["register_tool", "connect_mcp"] },
      { label: "write_workspace permission", permissions: ["register_tool", "write_workspace"] },
      {
        label: "mcpServer http bridge",
        permissions: ["register_tool", "connect_mcp"],
        rawManifestOverrides: {
          mcpServer: { transport: "http", url: "http://127.0.0.1:8787", readOnlyAutoAllow: false },
        },
      },
      {
        label: "tool endpointHost",
        permissions: ["register_tool"],
        rawManifestOverrides: {
          tools: [
            {
              name: "plugin:dev_net.fetch",
              description: "Fetch",
              requiredScope: "register_tool",
              readOnly: true,
              endpointHost: "127.0.0.1",
            },
          ],
          evalCases: [],
        },
      },
      { label: "top-level network true", extraManifestFields: { network: true } },
      { label: "top-level hosts list", extraManifestFields: { hosts: ["api.example.com"] } },
      { label: "top-level secrets", extraManifestFields: { secrets: ["OPENAI_API_KEY"] } },
      { label: "top-level env", extraManifestFields: { env: ["HOME"] } },
      { label: "top-level host_http", extraManifestFields: { host_http: true } },
      { label: "top-level host_ws", extraManifestFields: { host_ws: true } },
      {
        label: "nested capabilities.ws",
        extraManifestFields: { capabilities: { kv: true, ws: ["wss://127.0.0.1:9000"] } },
      },
      {
        label: "nested capabilities.secrets",
        extraManifestFields: { capabilities: { secrets: ["MY_TOKEN"] } },
      },
      {
        label: "mixed-case NETWORK field",
        extraManifestFields: { NETWORK: { hosts: ["127.0.0.1"] } },
      },
    ];

    for (const [i, tc] of forbiddenCases.entries()) {
      const pluginId = `dev-forbidden-${i}`;
      const dirInfo = await writeWasmPluginDir(root, pluginId, {
        id: pluginId,
        privateKeyPem: null,
        permissions: tc.permissions ?? ["register_tool"],
        extraManifestFields: tc.extraManifestFields,
        rawManifestOverrides: tc.rawManifestOverrides,
      });

      const rawJson = JSON.parse(dirInfo.manifestBytes.toString("utf8")) as Record<string, unknown>;
      expect(() => enforceDevUnsignedCapabilityLock(rawJson), tc.label).toThrow(
        CommunityPublisherKeyringError,
      );

      // Even if hashes were pinned directly without passing manifest to pinDevUnsignedWasm,
      // verifyPluginWithTrustTiers MUST still fail closed with DEV_UNSIGNED_CAPABILITY_LOCKED!
      await keyring.pinDevUnsignedWasm({
        callerOrigin: "pc-local",
        pluginId,
        entrySha256: dirInfo.entrySha256,
        manifestSha256: dirInfo.manifestSha256,
      });
      const refused = await verifyPluginWithTrustTiers(dirInfo.dir, { keyring });
      expect(refused.ok, tc.label).toBe(false);
      if (!refused.ok) {
        expect(refused.code, tc.label).toBe("DEV_UNSIGNED_CAPABILITY_LOCKED");
      }
    }

    // Direct enforceDevUnsignedCapabilityLock rejects explicit "network" / "secrets" / "http" / "ws" permissions too
    for (const badScope of ["network", "hosts", "secrets", "env", "http", "host_http", "ws", "host_ws"]) {
      expect(() =>
        enforceDevUnsignedCapabilityLock({
          id: "dev-direct",
          runtime: "wasm",
          permissions: ["register_tool", badScope],
        }),
      ).toThrow(CommunityPublisherKeyringError);
    }

    // Unpin removes dev-unsigned authorization immediately
    expect(
      await keyring.unpinDevUnsignedWasm({ callerOrigin: "pc-local", pluginId: "dev-local-ro-kv" }),
    ).toBe(true);
    const afterUnpin = await verifyPluginWithTrustTiers(safeDev.dir, { keyring });
    expect(afterUnpin.ok).toBe(false);
    if (!afterUnpin.ok) expect(afterUnpin.code).toBe("UNSIGNED_NOT_PINNED");
  });

  it("seals state at rest via EncryptedStore with zero plaintext on disk, fails closed when locked or tampered, and redacts safely for support bundles", async () => {
    const root = await makeTempDir();
    const dataDir = join(root, "data");
    const rig = makeEncryptedStoreRig(dataDir);
    const keyring = new CommunityPublisherKeyring({ encryptedStore: rig.store });
    await keyring.load();

    const canaryLabel = "CanaryPublisherStudioZebra99";
    const canaryPluginId = "canary-wasm-plugin-okapi";
    const kp = makeEd25519KeyPair();
    const pemSnippet = kp.publicKeyPem
      .split("\n")
      .filter((l) => l && !l.startsWith("-----"))
      .join("")
      .slice(0, 24);

    const added = await keyring.addPublisherKey({
      callerOrigin: "pc-local",
      label: canaryLabel,
      publicKeyPem: kp.publicKeyPem,
      allowedPluginIds: [canaryPluginId],
    });
    const fakeEntryHash = "b".repeat(64);
    const fakeManifestHash = "c".repeat(64);
    await keyring.pinDevUnsignedWasm({
      callerOrigin: "pc-local",
      pluginId: canaryPluginId,
      entrySha256: fakeEntryHash,
      manifestSha256: fakeManifestHash,
    });

    // Sealed file exists with owner-only mode; ZERO plaintext .json or .tmp files exist.
    const files = readdirSync(dataDir);
    expect(files).toContain(COMMUNITY_PUBLISHER_KEYS_FILE);
    expect(files.some((f) => f.endsWith(".tmp"))).toBe(false);
    expect(existsSync(join(dataDir, "community-publisher-keys.json"))).toBe(false);

    const encPath = join(dataDir, COMMUNITY_PUBLISHER_KEYS_FILE);
    if (process.platform !== "win32") {
      expect(lstatSync(encPath).mode & 0o077).toBe(0);
    }

    // ZERO plaintext labels, PEMs, fingerprints, plugin IDs, or hashes anywhere under dataDir!
    for (const fileName of files) {
      const fullPath = join(dataDir, fileName);
      if (!lstatSync(fullPath).isFile()) continue;
      const rawBytes = readFileSync(fullPath, "utf8");
      expect(rawBytes).not.toContain(canaryLabel);
      expect(rawBytes).not.toContain(canaryPluginId);
      expect(rawBytes).not.toContain(pemSnippet);
      expect(rawBytes).not.toContain(kp.fingerprintSha256);
      expect(rawBytes).not.toContain(fakeEntryHash);
      expect(rawBytes).not.toContain(fakeManifestHash);
    }

    // Fresh keyring instance reloads persisted keys & dev pins cleanly
    const reloaded = new CommunityPublisherKeyring({ encryptedStore: rig.makeFreshStore() });
    const summary = await reloaded.load();
    expect(summary.sealed).toBe(true);
    expect(summary.activeKeyCount).toBe(1);
    expect(summary.devPinCount).toBe(1);
    expect(summary.keys[0]?.id).toBe(added.id);
    expect(summary.keys[0]?.fingerprintSha256).toBe(kp.fingerprintSha256);
    expect(summary.devPins[0]?.pluginId).toBe(canaryPluginId);

    // Support bundle redaction strips labels, PEMs, plugin IDs, full fingerprints, and passes assertSupportBundleSafe!
    const redacted = redactCommunityKeysForSupportBundle(reloaded);
    const redactedJson = JSON.stringify(redacted);
    expect(() => assertSupportBundleSafe(redactedJson)).not.toThrow();
    expect(redactedJson).not.toContain(canaryLabel);
    expect(redactedJson).not.toContain(canaryPluginId);
    expect(redactedJson).not.toContain(pemSnippet);
    expect(redactedJson).not.toContain(kp.fingerprintSha256);
    expect(redacted).toEqual({
      sealed: true,
      scope: "wasm-only",
      activeCount: 1,
      revokedCount: 0,
      expiredCount: 0,
      scopedKeyCount: 1,
      devUnsignedPinCount: 1,
      activeFingerprintPrefixes: [kp.fingerprintSha256.slice(0, 8)],
    });

    // Locked OS keyring FAILS CLOSED on load, add, verify (community), while first-party bundled still verifies!
    rig.setLocked(true);
    const lockedKeyring = new CommunityPublisherKeyring({ encryptedStore: rig.makeFreshStore() });
    await expect(lockedKeyring.load()).rejects.toThrow(KeyUnavailableError);
    await expect(
      lockedKeyring.addPublisherKey({
        callerOrigin: "pc-local",
        label: "Should Fail Locked",
        publicKeyPem: makeEd25519KeyPair().publicKeyPem,
      }),
    ).rejects.toThrow(KeyUnavailableError);

    const wasmPlugin = await writeWasmPluginDir(root, "wasm-while-locked", {
      id: canaryPluginId,
      privateKeyPem: kp.privateKeyPem,
    });
    const lockedVerify = await verifyPluginWithTrustTiers(wasmPlugin.dir, {
      keyring: lockedKeyring,
    });
    expect(lockedVerify.ok).toBe(false);
    if (!lockedVerify.ok) expect(lockedVerify.code).toBe("KEYRING_LOCKED");

    // First-party bundled plugin still passes even while community keyring is locked!
    const bundledWhileLocked = await verifyPluginWithTrustTiers(join(ROOT, "plugins", "obs-cohost"), {
      keyring: lockedKeyring,
      evalContext: { workspace: ROOT, home: root },
    });
    expect(bundledWhileLocked.ok).toBe(true);
    if (bundledWhileLocked.ok) expect(bundledWhileLocked.trustTier).toBe("first-party");

    // Null encryptedStore & external isLocked() also fail closed with zero plaintext writes
    const noStoreKeyring = new CommunityPublisherKeyring({ encryptedStore: null });
    expect(noStoreKeyring.sealed).toBe(false);
    expect(noStoreKeyring.isLocked()).toBe(true);
    await expect(noStoreKeyring.load()).rejects.toMatchObject({ code: "KEYRING_LOCKED" });
    await expect(
      noStoreKeyring.addPublisherKey({
        callerOrigin: "pc-local",
        label: "No Store",
        publicKeyPem: kp.publicKeyPem,
      }),
    ).rejects.toMatchObject({ code: "KEYRING_LOCKED" });

    // Tampered ciphertext on disk fails closed on load!
    rig.setLocked(false);
    const envelope = JSON.parse(await readFile(encPath, "utf8")) as { ciphertext: string };
    const cipherBytes = Buffer.from(envelope.ciphertext, "base64");
    cipherBytes[0] = (cipherBytes[0] ?? 0) ^ 0xff;
    await writeFile(
      encPath,
      JSON.stringify({ ...envelope, ciphertext: cipherBytes.toString("base64") }),
    );
    const tamperedKeyring = new CommunityPublisherKeyring({ encryptedStore: rig.makeFreshStore() });
    await expect(tamperedKeyring.load()).rejects.toThrow();
  });

  it("blocks symlink escape on manifest.json/manifest.sig and verifies multi-key verifySignedPlugin() hook", async () => {
    const root = await makeTempDir();
    const kp1 = makeEd25519KeyPair();
    const kp2 = makeEd25519KeyPair();

    const wasm = await writeWasmPluginDir(root, "multi-key-wasm", {
      id: "multi-key-wasm",
      privateKeyPem: kp2.privateKeyPem,
    });

    const verified = await verifySignedPlugin({
      manifest: wasm.manifest,
      signature: wasm.signature ?? "",
      entryBytes: wasm.entryBytes,
      trustedKeys: [
        { id: "key-1", publicKeyPem: kp1.publicKeyPem, fingerprintSha256: kp1.fingerprintSha256 },
        { id: "key-2", publicKeyPem: kp2.publicKeyPem, fingerprintSha256: kp2.fingerprintSha256 },
      ],
      evalContext: { workspace: root, home: root },
    });
    expect(verified.ok, verified.ok ? "" : verified.reason).toBe(true);
    if (verified.ok) {
      expect(verified.matchedKeyId).toBe("key-2");
      expect(verified.matchedFingerprintSha256).toBe(kp2.fingerprintSha256);
    }

    // Default verifySignedPlugin pins to the bundled first-party key
    const releaseFp = validateAndFingerprintEd25519PublicKey(
      BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM,
    ).fingerprintSha256;
    expect(releaseFp).toMatch(/^[0-9a-f]{64}$/);
    const wrongDefault = await verifySignedPlugin({
      manifest: wasm.manifest,
      signature: wasm.signature ?? "",
      entryBytes: wasm.entryBytes,
    });
    expect(wrongDefault.ok).toBe(false);

    // Symlink escape on manifest.json fails closed
    if (process.platform !== "win32") {
      const outside = join(root, "outside-manifest.json");
      await writeFile(outside, wasm.manifestBytes);
      const escapeDir = join(root, "escape-plugin");
      await mkdir(escapeDir, { recursive: true });
      await writeFile(join(escapeDir, "plugin.wasm"), wasm.entryBytes);
      await symlink(outside, join(escapeDir, "manifest.json"));
      const escapeRes = await verifyPluginWithTrustTiers(escapeDir);
      expect(escapeRes.ok).toBe(false);
      if (!escapeRes.ok) expect(escapeRes.reason).toMatch(/escapes/i);
    }
  });
});
