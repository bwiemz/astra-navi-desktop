import { createHash, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  canonicalJsonBytes,
  signPluginManifest,
  type PluginManifest,
} from "../src/core/pluginSdk.ts";
import {
  validateAndFingerprintEd25519PublicKey,
  verifySignedProofCarryingPlugin,
} from "../src/core/pluginSigning.ts";
import {
  computeProofCarryingCommitmentSha256,
  generateProofAuthorityKeyPair,
  PROOF_CARRYING_WASI_TRUST_TIER,
  signProofCarryingWasiBundle,
  verifyProofCarryingWasiBundle,
  verifyProofCarryingWasiPlugin,
  type ProofCarryingWasiBundleUnsigned,
} from "../src/core/proofCarryingWasi.ts";
import { executeWasmPlugin } from "../src/core/wasmPluginHost.ts";
import {
  computeWasmRegistryEntryProofManifestSha256,
  signWasmRegistryEntry,
  verifyWasmComponentBytes,
} from "../src/core/wasmRegistry.ts";

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function makeWasi03ComponentBytes(label: string): Uint8Array {
  const secName = Buffer.from("astra.test.v1", "utf8");
  const payload = Buffer.from(JSON.stringify({ label, wasi: "0.3" }), "utf8");
  const bodyLen = 1 + secName.length + payload.length;
  return Uint8Array.from([
    0x00,
    0x61,
    0x73,
    0x6d,
    0x0d,
    0x00,
    0x01,
    0x00,
    0x00,
    bodyLen,
    secName.length,
    ...secName,
    ...payload,
  ]);
}

function createSignedPccFixture(tool: "verus" | "dafny") {
  const pluginKp = generateKeyPairSync("ed25519");
  const pluginPubPem = pluginKp.publicKey.export({ type: "spki", format: "pem" }).toString();
  const pluginPrivPem = pluginKp.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const authorityKp = generateProofAuthorityKeyPair(`auth-${tool}`);
  const wasmBytes = makeWasi03ComponentBytes(`comp-${tool}`);
  const wasmSha = sha256(wasmBytes);
  const formalArtifactBytes = Buffer.from(`${tool}-formal-proof-certificate-ok`, "utf8");
  const quintSpecBytes = Buffer.from("module WasiPolicy { val inv_safe = true }", "utf8");
  const quintTraceBytes = Buffer.from("quint-trace-verified-10000-states", "utf8");

  const coreManifest: Omit<PluginManifest, "verificationEnvelope"> = {
    id: `pcc-${tool}-sample`,
    name: `PCC ${tool} Sample`,
    version: "1.2.0",
    author: "Formal Verification Team",
    description: "WASI 0.3 proof-carrying component",
    runtime: "wasm",
    wasiTarget: "wasi-0.3",
    entry: "component.wasm",
    permissions: ["read_workspace"],
    sha256: wasmSha,
  };
  const rawManifestBytes = canonicalJsonBytes(coreManifest);

  const unsignedBundle: ProofCarryingWasiBundleUnsigned = {
    schemaVersion: 1,
    trustTier: PROOF_CARRYING_WASI_TRUST_TIER,
    wasiTarget: "wasi-0.3",
    pluginId: coreManifest.id,
    version: coreManifest.version,
    wasmSha256: wasmSha,
    manifestSha256: sha256(rawManifestBytes),
    formalProof: {
      proofTool: tool,
      toolVersion: tool === "verus" ? "0.2026.11" : "4.9.0",
      proofArtifactSha256: sha256(formalArtifactBytes),
      verifiedProperties: ["memory_safety", "no_ambient_capability", "termination"],
    },
    quintProof: {
      quintVersion: "0.24.0",
      quintSpecSha256: sha256(quintSpecBytes),
      quintTraceDigestSha256: sha256(quintTraceBytes),
      checkedInvariants: ["inv_no_tainted_egress", "inv_monotonic_policy"],
    },
    certificate: {
      certId: `cert-${tool}-2026`,
      authorityKeyId: authorityKp.keyId,
      authorityFingerprintSha256: authorityKp.fingerprintSha256,
      issuedAt: "2026-12-01T00:00:00.000Z",
      expiresAt: "2027-06-01T00:00:00.000Z",
    },
  };

  const manifest: PluginManifest = {
    ...coreManifest,
    verificationEnvelope: {
      schemaVersion: 1,
      proofFormat: tool === "verus" ? "verus-quint-pcc-v1" : "dafny-quint-pcc-v1",
      policyIr: {
        schemaVersion: 1,
        policyId: `policy-${tool}`,
        allowedCapabilities: ["read_workspace"],
        allowedPathPrefixes: [],
        allowedHosts: [],
        allowNetworkEgress: false,
        allowDestructiveOps: false,
        maxSteps: 8,
      },
      proofCommitmentSha256: computeProofCarryingCommitmentSha256(unsignedBundle),
      verifiedCtlFormulas: ["AG(outside_tainted -> !unconfirmed_egress)"],
      requestedTrustTier: PROOF_CARRYING_WASI_TRUST_TIER,
      proofArtifactSha256: sha256(formalArtifactBytes),
      quintSpecSha256: sha256(quintSpecBytes),
      quintTraceDigestSha256: sha256(quintTraceBytes),
    },
  };

  const pluginSignature = signPluginManifest(manifest, pluginPrivPem);
  const bundle = signProofCarryingWasiBundle(
    unsignedBundle,
    authorityKp.privateKeyPem,
    authorityKp.publicKeyPem,
  );

  return {
    pluginPubPem,
    pluginPrivPem,
    authorityKp,
    wasmBytes,
    wasmSha,
    formalArtifactBytes,
    quintSpecBytes,
    quintTraceBytes,
    rawManifestBytes,
    manifest,
    pluginSignature,
    bundle,
  };
}

const FIXED_NOW = Date.parse("2026-12-16T12:00:00.000Z");

describe("Phase v5.4 verified-proof-carrying WASI 0.3 Trust Tier", () => {
  it("admits valid Ed25519 + Verus + Quint and Ed25519 + Dafny + Quint WASI 0.3 plugins", async () => {
    for (const tool of ["verus", "dafny"] as const) {
      const fx = createSignedPccFixture(tool);
      const res = await verifyProofCarryingWasiPlugin({
        manifest: fx.manifest,
        manifestBytes: fx.rawManifestBytes,
        pluginSignature: fx.pluginSignature,
        wasmBytes: fx.wasmBytes,
        trustedPluginPublicKeysPem: [fx.pluginPubPem],
        proofBundle: fx.bundle,
        trustedProofAuthorityPublicKeysPem: [fx.authorityKp.publicKeyPem],
        proofArtifactBytes: fx.formalArtifactBytes,
        quintSpecBytes: fx.quintSpecBytes,
        quintTraceBytes: fx.quintTraceBytes,
        nowMs: () => FIXED_NOW,
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.trustTier).toBe("verified-proof-carrying");
        expect(res.formalTool).toBe(tool);
      }

      const signingRes = await verifySignedProofCarryingPlugin({
        manifest: fx.manifest,
        manifestBytes: fx.rawManifestBytes,
        signature: fx.pluginSignature,
        entryBytes: fx.wasmBytes,
        trustedPublicKeysPem: [fx.pluginPubPem],
        proofBundle: fx.bundle,
        trustedProofAuthorityPublicKeysPem: [fx.authorityKp.publicKeyPem],
        proofArtifactBytes: fx.formalArtifactBytes,
        quintSpecBytes: fx.quintSpecBytes,
        quintTraceBytes: fx.quintTraceBytes,
        nowMs: () => FIXED_NOW,
      });
      expect(signingRes.ok).toBe(true);
      if (signingRes.ok) {
        expect(signingRes.trustTier).toBe("verified-proof-carrying");
      }
    }
  });

  it("never weakens Ed25519 plugin signature verification and fails closed on every tamper/expiry/revocation case", async () => {
    const fx = createSignedPccFixture("verus");

    // 1. Missing Ed25519 plugin signature MUST fail closed even with valid Verus+Quint bundle
    const missingSig = await verifyProofCarryingWasiPlugin({
      manifest: fx.manifest,
      manifestBytes: fx.rawManifestBytes,
      pluginSignature: "",
      wasmBytes: fx.wasmBytes,
      trustedPluginPublicKeysPem: [fx.pluginPubPem],
      proofBundle: fx.bundle,
      trustedProofAuthorityPublicKeysPem: [fx.authorityKp.publicKeyPem],
      nowMs: () => FIXED_NOW,
    });
    expect(missingSig.ok).toBe(false);
    if (!missingSig.ok) expect(missingSig.code).toBe("PROOF_CARRYING_PLUGIN_SIGNATURE_MISSING");

    // 2. Tampered Wasm bytecode fails closed
    const badWasm = new Uint8Array(fx.wasmBytes);
    badWasm[badWasm.length - 1] = (badWasm[badWasm.length - 1] ?? 0) ^ 0x55;
    const wasmTamper = verifyProofCarryingWasiBundle({
      bundle: fx.bundle,
      wasmBytes: badWasm,
      manifestSha256: sha256(fx.rawManifestBytes),
      trustedAuthorityPublicKeysPem: [fx.authorityKp.publicKeyPem],
      nowMs: () => FIXED_NOW,
    });
    expect(wasmTamper.ok).toBe(false);
    if (!wasmTamper.ok) expect(wasmTamper.code).toBe("PROOF_CARRYING_WASM_MISMATCH");

    // 3. Tampered Verus proof artifact fails closed
    const formalTamper = verifyProofCarryingWasiBundle({
      bundle: fx.bundle,
      wasmBytes: fx.wasmBytes,
      manifestSha256: sha256(fx.rawManifestBytes),
      trustedAuthorityPublicKeysPem: [fx.authorityKp.publicKeyPem],
      proofArtifactBytes: Buffer.from("tampered-verus-artifact", "utf8"),
      nowMs: () => FIXED_NOW,
    });
    expect(formalTamper.ok).toBe(false);
    if (!formalTamper.ok) expect(formalTamper.code).toBe("PROOF_CARRYING_FORMAL_PROOF_MISMATCH");

    // 4. Tampered Quint spec or trace fails closed
    const quintTamper = verifyProofCarryingWasiBundle({
      bundle: fx.bundle,
      wasmBytes: fx.wasmBytes,
      manifestSha256: sha256(fx.rawManifestBytes),
      trustedAuthorityPublicKeysPem: [fx.authorityKp.publicKeyPem],
      quintSpecBytes: Buffer.from("tampered-quint-spec", "utf8"),
      nowMs: () => FIXED_NOW,
    });
    expect(quintTamper.ok).toBe(false);
    if (!quintTamper.ok) expect(quintTamper.code).toBe("PROOF_CARRYING_QUINT_PROOF_MISMATCH");

    // 5. Expired certificate fails closed
    const expired = verifyProofCarryingWasiBundle({
      bundle: fx.bundle,
      wasmBytes: fx.wasmBytes,
      manifestSha256: sha256(fx.rawManifestBytes),
      trustedAuthorityPublicKeysPem: [fx.authorityKp.publicKeyPem],
      nowMs: () => Date.parse("2028-01-01T00:00:00.000Z"),
    });
    expect(expired.ok).toBe(false);
    if (!expired.ok) expect(expired.code).toBe("PROOF_CARRYING_CERT_EXPIRED");

    // 6. Revoked certificate ID or authority fingerprint fails closed
    const revokedCert = verifyProofCarryingWasiBundle({
      bundle: fx.bundle,
      wasmBytes: fx.wasmBytes,
      manifestSha256: sha256(fx.rawManifestBytes),
      trustedAuthorityPublicKeysPem: [fx.authorityKp.publicKeyPem],
      revokedCertIds: [fx.bundle.certificate.certId],
      nowMs: () => FIXED_NOW,
    });
    expect(revokedCert.ok).toBe(false);
    if (!revokedCert.ok) expect(revokedCert.code).toBe("PROOF_CARRYING_CERT_REVOKED");

    // 7. Malformed / NaN timestamps fail closed
    const malformedTs = verifyProofCarryingWasiBundle({
      bundle: {
        ...fx.bundle,
        certificate: { ...fx.bundle.certificate, issuedAt: "NaN-date" },
      },
      wasmBytes: fx.wasmBytes,
      manifestSha256: sha256(fx.rawManifestBytes),
      trustedAuthorityPublicKeysPem: [fx.authorityKp.publicKeyPem],
      nowMs: () => FIXED_NOW,
    });
    expect(malformedTs.ok).toBe(false);
    if (!malformedTs.ok) expect(malformedTs.code).toBe("PROOF_CARRYING_INVALID_TIMESTAMP");

    // 8. Non-finite clock value fails closed
    const nanClock = verifyProofCarryingWasiBundle({
      bundle: fx.bundle,
      wasmBytes: fx.wasmBytes,
      manifestSha256: sha256(fx.rawManifestBytes),
      trustedAuthorityPublicKeysPem: [fx.authorityKp.publicKeyPem],
      nowMs: () => Number.NaN,
    });
    expect(nanClock.ok).toBe(false);
    if (!nanClock.ok) expect(nanClock.code).toBe("PROOF_CARRYING_INVALID_TIMESTAMP");

    // 9. Calendar overflow dates ("2026-02-30" / "2026-04-31" on BOTH Z and ±HH:MM offsets) and NaN maxClockSkewMs fail closed
    for (const badTs of [
      "2026-02-30T00:00:00.000Z",
      "2026-02-30T00:00:00+00:00",
      "2026-04-31T00:00:00+00:00",
      "2026-02-29T12:00:00-05:00",
    ]) {
      const calOverflow = verifyProofCarryingWasiBundle({
        bundle: {
          ...fx.bundle,
          certificate: { ...fx.bundle.certificate, issuedAt: badTs },
        },
        wasmBytes: fx.wasmBytes,
        manifestSha256: sha256(fx.rawManifestBytes),
        trustedAuthorityPublicKeysPem: [fx.authorityKp.publicKeyPem],
        nowMs: () => FIXED_NOW,
      });
      expect(calOverflow.ok, `expected rejection for ${badTs}`).toBe(false);
      if (!calOverflow.ok) expect(calOverflow.code).toBe("PROOF_CARRYING_INVALID_TIMESTAMP");

      const { authoritySignatureBase64: _sig, ...unsignedCopy } = fx.bundle;
      void _sig;
      expect(() =>
        signProofCarryingWasiBundle(
          { ...unsignedCopy, certificate: { ...unsignedCopy.certificate, issuedAt: badTs } },
          fx.authorityKp.privateKeyPem,
          fx.authorityKp.publicKeyPem,
        ),
      ).toThrow(/ISO-8601/);
    }

    const nanSkew = verifyProofCarryingWasiBundle({
      bundle: fx.bundle,
      wasmBytes: fx.wasmBytes,
      manifestSha256: sha256(fx.rawManifestBytes),
      trustedAuthorityPublicKeysPem: [fx.authorityKp.publicKeyPem],
      nowMs: () => FIXED_NOW,
      maxClockSkewMs: Number.NaN,
    });
    expect(nanSkew.ok).toBe(false);
    if (!nanSkew.ok) expect(nanSkew.code).toBe("PROOF_CARRYING_INVALID_TIMESTAMP");

    // 10. Confused-deputy manifestBytes swap (escalated manifest paired with old benign manifestBytes) fails closed
    const escalatedManifest: PluginManifest = {
      ...fx.manifest,
      permissions: ["read_workspace", "write_workspace"],
    };
    const escalatedSig = signPluginManifest(escalatedManifest, fx.pluginPrivPem);
    const swapAttack = await verifyProofCarryingWasiPlugin({
      manifest: escalatedManifest,
      manifestBytes: fx.rawManifestBytes,
      pluginSignature: escalatedSig,
      wasmBytes: fx.wasmBytes,
      trustedPluginPublicKeysPem: [fx.pluginPubPem],
      proofBundle: fx.bundle,
      trustedProofAuthorityPublicKeysPem: [fx.authorityKp.publicKeyPem],
      nowMs: () => FIXED_NOW,
    });
    expect(swapAttack.ok).toBe(false);
    if (!swapAttack.ok) expect(swapAttack.code).toBe("PROOF_CARRYING_MANIFEST_MISMATCH");
  });

  it("blocks wasmPluginHost execution and wasmRegistry component admission fail-closed when proof bundle is missing or tampered", async () => {
    const fx = createSignedPccFixture("dafny");

    // wasmPluginHost refuses before touching Wasmtime when proof-carrying bundle or signature is missing
    const hostBlocked = await executeWasmPlugin({
      platform: "linux",
      manifest: fx.manifest,
      entryBytes: fx.wasmBytes,
      action: "plugin:pcc-dafny-sample:run",
      input: {},
      settings: {},
      workspaceDir: "/tmp",
      policyContext: { workspace: "/tmp", home: "/tmp" },
      declaresNetwork: false,
      allowPublicWeb: false,
      destinations: [],
      holdRemote: null,
      reservedLoopbackPorts: [],
      timeoutMs: 5_000,
      memoryMb: 32,
      fuel: 1_000_000,
      trustTier: PROOF_CARRYING_WASI_TRUST_TIER,
      proofCarryingBundle: null,
      proofAuthorityPublicKeysPem: [fx.authorityKp.publicKeyPem],
      pluginSignature: fx.pluginSignature,
      pluginTrustedPublicKeysPem: [fx.pluginPubPem],
    });
    expect(hostBlocked.ok).toBe(false);
    expect(hostBlocked.blocked).toBe(true);
    expect(hostBlocked.reason).toContain("PROOF_CARRYING_MISSING_BUNDLE");

    // wasmRegistry enforces BOTH publisher Ed25519 signature AND proof-carrying bundle
    const pubFp = validateAndFingerprintEd25519PublicKey(fx.pluginPubPem).fingerprintSha256;
    const regCore = {
      pluginId: "reg-pcc-tool",
      name: "Registry PCC Tool",
      version: "1.0.0",
      description: "Verified WASI 0.3 registry component",
      runtime: "wasm-component" as const,
      wasiTarget: "wasm32-wasip3" as const,
      componentPath: "plugins/reg-pcc-tool.wasm",
      sha256: fx.wasmSha,
      publisherKeyId: "pub-key-1",
      publisherPublicKeyPem: fx.pluginPubPem,
      publisherFingerprintSha256: pubFp,
      permissions: ["read_workspace" as const],
      allowedHosts: [],
      tools: [],
      trustTier: PROOF_CARRYING_WASI_TRUST_TIER,
    };
    const regManifestSha = computeWasmRegistryEntryProofManifestSha256(regCore);
    const regBundle = signProofCarryingWasiBundle(
      {
        schemaVersion: 1,
        trustTier: PROOF_CARRYING_WASI_TRUST_TIER,
        wasiTarget: "wasm32-wasip3",
        pluginId: regCore.pluginId,
        version: regCore.version,
        wasmSha256: fx.wasmSha,
        manifestSha256: regManifestSha,
        formalProof: {
          proofTool: "dafny",
          toolVersion: "4.9.0",
          proofArtifactSha256: sha256(fx.formalArtifactBytes),
          verifiedProperties: ["no_ambient_capability"],
        },
        quintProof: {
          quintVersion: "0.24.0",
          quintSpecSha256: sha256(fx.quintSpecBytes),
          quintTraceDigestSha256: sha256(fx.quintTraceBytes),
          checkedInvariants: ["inv_monotonic_policy"],
        },
        certificate: {
          certId: "cert-reg-dafny-1",
          authorityKeyId: fx.authorityKp.keyId,
          authorityFingerprintSha256: fx.authorityKp.fingerprintSha256,
          issuedAt: "2026-12-01T00:00:00.000Z",
          expiresAt: "2027-06-01T00:00:00.000Z",
        },
      },
      fx.authorityKp.privateKeyPem,
      fx.authorityKp.publicKeyPem,
    );

    const signedEntry = signWasmRegistryEntry(
      { ...regCore, proofCarryingBundle: regBundle },
      fx.pluginPrivPem,
    );
    const okReg = verifyWasmComponentBytes(signedEntry, fx.wasmBytes, {
      trustedProofAuthorityPublicKeysPem: [fx.authorityKp.publicKeyPem],
      nowMs: () => FIXED_NOW,
    });
    expect(okReg.ok).toBe(true);
    if (okReg.ok) expect(okReg.trustTier).toBe("verified-proof-carrying");

    // Missing authority key fails closed
    const noAuthReg = verifyWasmComponentBytes(signedEntry, fx.wasmBytes, {
      trustedProofAuthorityPublicKeysPem: [],
      nowMs: () => FIXED_NOW,
    });
    expect(noAuthReg.ok).toBe(false);
    if (!noAuthReg.ok) expect(noAuthReg.code).toBe("PROOF_CARRYING_NO_TRUSTED_AUTHORITIES");
  });
});
