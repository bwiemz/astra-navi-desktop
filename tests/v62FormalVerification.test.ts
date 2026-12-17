import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveHostWasmtime, smokeWasmPluginsV2 } from "../scripts/build-wasm-plugins-v2.mjs";
import { verifyFormalQuint } from "../scripts/verify-formal-quint.mjs";
import { verifyCommittedFormalAttestation } from "../scripts/verify-verus-plugins.mjs";
import {
  FORMAL_ATTESTATION_REL_PATH,
  generateProofAuthorityKeyPair,
  loadBundledFormalVerificationStatus,
  signProofCarryingWasiBundle,
  verifyProofCarryingWasiBundle,
} from "../src/core/proofCarryingWasi.ts";
import { computeSha256Hex } from "../src/core/signedRuntimeManifest.ts";
import { testLimit } from "./helpers/testLimit.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Phase v6.2 Track 2 — Real Offline Formal Verification (Quint + Verus + Z3 + Wasmtime)", () => {
  it("runs real @informalsystems/quint pure-JS simulator across all 4 security state machines with 0 invariant violations", async () => {
    const report = await verifyFormalQuint({
      repoRoot: REPO_ROOT,
      maxSamplesPerSpec: 250,
      maxSteps: 16,
    });
    expect(report.ok).toBe(true);
    expect(report.jvmRequired).toBe(false);
    expect(report.backend).toBe("typescript");
    expect(report.specsVerified).toBe(4);
    expect(report.totalViolations).toBe(0);
    expect(report.totalSimulationTraces).toBe(1000);
    expect(report.totalUnitTestsPassed).toBeGreaterThanOrEqual(6);
    expect(report.specs.map((s: { id: string }) => s.id)).toEqual([
      "tool_sequence_guard",
      "data_routing_policy",
      "update_floor_store",
      "a2a_trust_transitions",
    ]);
  }, testLimit(30_000));

  it("verifies committed Quint + Verus formal attestations against live on-disk policy_core.rs, plugin.wasm, manifest.json, and .qnt hashes", async () => {
    const scriptCheck = await verifyCommittedFormalAttestation({ repoRoot: REPO_ROOT });
    expect(scriptCheck.ok, JSON.stringify(scriptCheck.failures)).toBe(true);

    const status = await loadBundledFormalVerificationStatus(REPO_ROOT);
    expect(status.ok, JSON.stringify(status.failures)).toBe(true);
    expect(status.scope).toBe("pure_rust_functional_core_only");
    expect(status.z3PolicySeamPresent).toBe(true);
    expect(status.quintSpecsVerified).toBe(4);
    expect(status.quintSimulationTraces).toBeGreaterThanOrEqual(10_000);
    expect(status.quintViolations).toBe(0);
    expect(status.verusTotalVerifiedItems).toBeGreaterThanOrEqual(12);
    expect(status.verusTotalErrors).toBe(0);
    expect(status.plugins.length).toBe(3);

    for (const p of status.plugins) {
      expect(p.verified).toBe(true);
      expect(p.scope).toBe("pure_rust_functional_core_only");
      expect(p.verusErrors).toBe(0);
      expect(p.quintViolations).toBe(0);
      expect(p.ed25519SignedBundledPlugin).toBe(true);
      expect(p.proofCommitmentSha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("fails closed on any policy_core.rs, plugin.wasm, or Quint spec byte tampering", async () => {
    const tmpRoot = await mkdtemp(join(tmpdir(), "astra-v62-formal-tamper-"));
    tempDirs.push(tmpRoot);

    await cp(join(REPO_ROOT, "formal"), join(tmpRoot, "formal"), { recursive: true });
    await cp(join(REPO_ROOT, "wasm-plugins-v2"), join(tmpRoot, "wasm-plugins-v2"), {
      recursive: true,
    });
    await cp(join(REPO_ROOT, "scripts", "verify-formal-policy-z3.py"), join(tmpRoot, "scripts", "verify-formal-policy-z3.py"));

    // Baseline copy passes cleanly
    const clean = await loadBundledFormalVerificationStatus(tmpRoot);
    expect(clean.ok).toBe(true);

    // 1. Tamper 1 byte in homelab-ops policy_core.rs -> fails closed!
    const corePath = join(tmpRoot, "wasm-plugins-v2", "homelab-ops", "src", "policy_core.rs");
    const origCore = await readFile(corePath, "utf8");
    await writeFile(corePath, `${origCore}\n// tampered\n`, "utf8");
    const tamperedCore = await loadBundledFormalVerificationStatus(tmpRoot);
    expect(tamperedCore.ok).toBe(false);
    expect(tamperedCore.plugins.find((p) => p.pluginId === "homelab-ops")?.verified).toBe(false);
    expect(tamperedCore.failures.some((f) => f.includes("policy_core.rs SHA-256 mismatch"))).toBe(true);

    // Restore core, tamper 1 byte in Quint spec -> fails closed!
    await writeFile(corePath, origCore, "utf8");
    const qntPath = join(tmpRoot, "formal", "quint", "tool_sequence_guard.qnt");
    const origQnt = await readFile(qntPath, "utf8");
    await writeFile(qntPath, `${origQnt}\n// tampered\n`, "utf8");
    const tamperedQnt = await loadBundledFormalVerificationStatus(tmpRoot);
    expect(tamperedQnt.ok).toBe(false);
    expect(tamperedQnt.failures.some((f) => f.includes("Quint spec SHA-256 drift"))).toBe(true);

    // Restore Quint spec, tamper commitment digest in attestation JSON -> fails closed!
    await writeFile(qntPath, origQnt, "utf8");
    const attPath = join(tmpRoot, FORMAL_ATTESTATION_REL_PATH);
    const attObj = JSON.parse(await readFile(attPath, "utf8")) as {
      plugins: Array<{ proofCommitmentSha256: string }>;
    };
    const firstPlugin = attObj.plugins[0];
    if (!firstPlugin) throw new Error("Expected at least one attested plugin");
    firstPlugin.proofCommitmentSha256 = "0".repeat(64);
    await writeFile(attPath, JSON.stringify(attObj, null, 2), "utf8");
    const tamperedCommit = await loadBundledFormalVerificationStatus(tmpRoot);
    expect(tamperedCommit.ok).toBe(false);
    expect(tamperedCommit.failures.some((f) => f.includes("Proof commitment SHA-256 mismatch"))).toBe(true);
  });

  it("blocks path traversal, absolute paths, symlinks, symlinked parents, and duplicate/missing targets fail-closed", async () => {
    const outerDir = await mkdtemp(join(tmpdir(), "astra-v62-formal-escape-"));
    tempDirs.push(outerDir);

    const outsideSecret = join(outerDir, "outside-secret.txt");
    const outsideBytes = Buffer.from("OUTSIDE_SECRET_MATERIAL", "utf8");
    await writeFile(outsideSecret, outsideBytes);
    const outsideHash = computeSha256Hex(outsideBytes);

    const outsideLinkDir = join(outerDir, "outside-dir");
    await mkdir(outsideLinkDir, { recursive: true });
    await writeFile(join(outsideLinkDir, "escaped.qnt"), outsideBytes);

    const makeFixtureRoot = async (name: string): Promise<{ root: string; attPath: string }> => {
      const root = join(outerDir, name);
      await mkdir(root, { recursive: true });
      await cp(join(REPO_ROOT, "formal"), join(root, "formal"), { recursive: true });
      await cp(join(REPO_ROOT, "wasm-plugins-v2"), join(root, "wasm-plugins-v2"), {
        recursive: true,
      });
      await cp(
        join(REPO_ROOT, "scripts", "verify-formal-policy-z3.py"),
        join(root, "scripts", "verify-formal-policy-z3.py"),
      );
      return { root, attPath: join(root, FORMAL_ATTESTATION_REL_PATH) };
    };

    type AttShape = {
      quint: { specs: Array<{ id: string; file: string; specSha256: string }> };
      plugins: Array<{
        pluginId: string;
        version: string;
        policyCoreRelPath: string;
        wasmRelPath: string;
        manifestRelPath: string;
        wasmSha256: string;
        manifestSha256: string;
        formalProof: { proofArtifactSha256: string };
        quintProof: { quintSpecSha256: string; quintTraceDigestSha256: string };
        proofCommitmentSha256: string;
      }>;
    };

    const recomputeCommitment = (p: AttShape["plugins"][number]): string =>
      computeSha256Hex(
        Buffer.from(
          JSON.stringify({
            pluginId: p.pluginId,
            version: p.version,
            wasmSha256: p.wasmSha256,
            manifestSha256: p.manifestSha256,
            verusProofArtifactSha256: p.formalProof.proofArtifactSha256,
            quintSpecSha256: p.quintProof.quintSpecSha256,
            quintTraceDigestSha256: p.quintProof.quintTraceDigestSha256,
          }),
          "utf8",
        ),
      );

    // 1. Parent traversal `../outside-secret.txt` in spec.file AND plugin policyCoreRelPath
    {
      const { root, attPath } = await makeFixtureRoot("case-dotdot");
      const att = JSON.parse(await readFile(attPath, "utf8")) as AttShape;
      const spec0 = att.quint.specs[0];
      const plugin0 = att.plugins[0];
      if (!spec0 || !plugin0) throw new Error("Expected spec and plugin");
      spec0.file = "../outside-secret.txt";
      spec0.specSha256 = outsideHash;
      plugin0.policyCoreRelPath = "../outside-secret.txt";
      plugin0.formalProof.proofArtifactSha256 = outsideHash;
      plugin0.proofCommitmentSha256 = recomputeCommitment(plugin0);
      await writeFile(attPath, JSON.stringify(att, null, 2), "utf8");

      const status = await loadBundledFormalVerificationStatus(root);
      expect(status.ok).toBe(false);
      expect(status.failures.some((f) => f.includes("Unsafe Quint spec path"))).toBe(true);
      expect(status.failures.some((f) => f.includes("Unsafe policy_core.rs path"))).toBe(true);

      const scriptCheck = await verifyCommittedFormalAttestation({ repoRoot: root });
      expect(scriptCheck.ok).toBe(false);
      expect(scriptCheck.failures.some((f) => f.includes("unsafe policyCore path"))).toBe(true);
      expect(scriptCheck.failures.some((f) => f.includes("unsafe spec path"))).toBe(true);
    }

    // 2. Absolute path outside repoRoot (POSIX absolute path works on all platforms)
    {
      const { root, attPath } = await makeFixtureRoot("case-abs");
      const att = JSON.parse(await readFile(attPath, "utf8")) as AttShape;
      const plugin0 = att.plugins[0];
      if (!plugin0) throw new Error("Expected plugin");
      plugin0.wasmRelPath = process.platform === "win32" ? "/etc/outside-secret.txt" : outsideSecret;
      plugin0.wasmSha256 = outsideHash;
      plugin0.proofCommitmentSha256 = recomputeCommitment(plugin0);
      await writeFile(attPath, JSON.stringify(att, null, 2), "utf8");

      const status = await loadBundledFormalVerificationStatus(root);
      expect(status.ok).toBe(false);
      expect(status.failures.some((f) => f.includes("absolute path disallowed"))).toBe(true);

      const scriptCheck = await verifyCommittedFormalAttestation({ repoRoot: root });
      expect(scriptCheck.ok).toBe(false);
      expect(scriptCheck.failures.some((f) => f.includes("absolute path disallowed"))).toBe(true);
    }

    // 3. Direct symlink inside repoRoot pointing outside (POSIX; unprivileged Windows disallows file symlinks)
    if (process.platform !== "win32") {
      const { root, attPath } = await makeFixtureRoot("case-symlink");
      const linkPath = join(root, "formal", "quint", "symlinked.qnt");
      await symlink(outsideSecret, linkPath);
      const att = JSON.parse(await readFile(attPath, "utf8")) as AttShape;
      const spec0 = att.quint.specs[0];
      if (!spec0) throw new Error("Expected spec");
      spec0.file = "formal/quint/symlinked.qnt";
      spec0.specSha256 = outsideHash;
      await writeFile(attPath, JSON.stringify(att, null, 2), "utf8");

      const status = await loadBundledFormalVerificationStatus(root);
      expect(status.ok).toBe(false);
      expect(status.failures.some((f) => f.includes("symlink disallowed"))).toBe(true);

      const scriptCheck = await verifyCommittedFormalAttestation({ repoRoot: root });
      expect(scriptCheck.ok).toBe(false);
      expect(scriptCheck.failures.some((f) => f.includes("symlink disallowed"))).toBe(true);
    }

    // 4. Symlinked parent directory escaping repoRoot (junction works even without admin on Windows!)
    {
      const { root, attPath } = await makeFixtureRoot("case-symlink-parent");
      await symlink(
        outsideLinkDir,
        join(root, "formal", "escaped-dir"),
        process.platform === "win32" ? "junction" : "dir",
      );
      const att = JSON.parse(await readFile(attPath, "utf8")) as AttShape;
      const spec0 = att.quint.specs[0];
      if (!spec0) throw new Error("Expected spec");
      spec0.file = "formal/escaped-dir/escaped.qnt";
      spec0.specSha256 = outsideHash;
      await writeFile(attPath, JSON.stringify(att, null, 2), "utf8");

      const status = await loadBundledFormalVerificationStatus(root);
      expect(status.ok).toBe(false);
      expect(status.failures.some((f) => f.includes("escapes repo root"))).toBe(true);

      const scriptCheck = await verifyCommittedFormalAttestation({ repoRoot: root });
      expect(scriptCheck.ok).toBe(false);
      expect(scriptCheck.failures.some((f) => f.includes("escapes repo root"))).toBe(true);
    }

    // 5. Duplicate pluginId masking missing wasm-plugins-v2 targets & missing Quint spec
    {
      const { root, attPath } = await makeFixtureRoot("case-duplicate-plugin");
      const att = JSON.parse(await readFile(attPath, "utf8")) as AttShape;
      const first = att.plugins[0];
      if (!first) throw new Error("Expected plugin");
      att.plugins = [structuredClone(first), structuredClone(first), structuredClone(first)];
      att.quint.specs = att.quint.specs.slice(0, 3);
      await writeFile(attPath, JSON.stringify(att, null, 2), "utf8");

      const status = await loadBundledFormalVerificationStatus(root);
      expect(status.ok).toBe(false);
      expect(status.failures.some((f) => f.includes("Duplicate pluginId"))).toBe(true);
      expect(status.failures.some((f) => f.includes("Missing required wasm-plugins-v2"))).toBe(true);
      expect(status.failures.some((f) => f.includes("Missing required Quint spec"))).toBe(true);

      const scriptCheck = await verifyCommittedFormalAttestation({ repoRoot: root });
      expect(scriptCheck.ok).toBe(false);
      expect(scriptCheck.failures.some((f) => f.includes("duplicate pluginId"))).toBe(true);
      expect(scriptCheck.failures.some((f) => f.includes("missing required wasm-plugins-v2"))).toBe(true);
      expect(scriptCheck.failures.some((f) => f.includes("missing required spec"))).toBe(true);
    }
  });

  it("cryptographically binds real Verus + Quint proof digests to real wasm-plugins-v2 component bytes via Ed25519 and rejects forged bundles", async () => {
    const status = await loadBundledFormalVerificationStatus(REPO_ROOT);
    const homelab = status.plugins.find((p) => p.pluginId === "homelab-ops");
    expect(homelab).toBeDefined();
    if (!homelab) throw new Error("Expected homelab-ops formal badge");

    const wasmBytes = await readFile(join(REPO_ROOT, "wasm-plugins-v2", "homelab-ops", "plugin.wasm"));
    const manifestBytes = await readFile(join(REPO_ROOT, "wasm-plugins-v2", "homelab-ops", "manifest.json"));
    const coreBytes = await readFile(join(REPO_ROOT, "wasm-plugins-v2", "homelab-ops", "src", "policy_core.rs"));
    const auth = generateProofAuthorityKeyPair("v62-ci-authority");

    const now = new Date("2026-12-17T12:00:00Z");
    const signed = signProofCarryingWasiBundle(
      {
        schemaVersion: 1,
        trustTier: "verified-proof-carrying",
        wasiTarget: "wasi-0.3",
        pluginId: "homelab-ops",
        version: homelab.version,
        wasmSha256: computeSha256Hex(wasmBytes),
        manifestSha256: computeSha256Hex(manifestBytes),
        formalProof: {
          proofTool: "verus",
          toolVersion: homelab.verusVersion,
          proofArtifactSha256: computeSha256Hex(coreBytes),
          verifiedProperties: [...homelab.verifiedProperties],
        },
        quintProof: {
          quintVersion: homelab.quintVersion,
          quintSpecSha256: homelab.quintSpecSha256,
          quintTraceDigestSha256: homelab.quintTraceDigestSha256,
          checkedInvariants: ["noUnapprovedTaintedExfil", "secretsNeverLeaveLocal"],
        },
        certificate: {
          certId: "v62-cert-homelab-1",
          authorityKeyId: auth.keyId,
          authorityFingerprintSha256: auth.fingerprintSha256,
          issuedAt: "2026-12-17T00:00:00Z",
          expiresAt: "2027-06-17T00:00:00Z",
        },
      },
      auth.privateKeyPem,
      auth.publicKeyPem,
    );

    const verified = verifyProofCarryingWasiBundle({
      bundle: signed,
      wasmBytes,
      manifestSha256: computeSha256Hex(manifestBytes),
      proofArtifactBytes: coreBytes,
      trustedAuthorityPublicKeysPem: [auth.publicKeyPem],
      nowMs: () => now.getTime(),
    });
    expect(verified.ok).toBe(true);

    // Tampered wasm bytes fail closed with PROOF_CARRYING_WASM_MISMATCH
    const badWasm = Buffer.from(wasmBytes);
    badWasm[badWasm.length - 1] = (badWasm[badWasm.length - 1] ?? 0) ^ 0xff;
    const rejectedWasm = verifyProofCarryingWasiBundle({
      bundle: signed,
      wasmBytes: badWasm,
      manifestSha256: computeSha256Hex(manifestBytes),
      proofArtifactBytes: coreBytes,
      trustedAuthorityPublicKeysPem: [auth.publicKeyPem],
      nowMs: () => now.getTime(),
    });
    expect(rejectedWasm.ok).toBe(false);
    if (!rejectedWasm.ok) {
      expect(rejectedWasm.code).toBe("PROOF_CARRYING_WASM_MISMATCH");
    }

    // Wrong authority key fails closed with PROOF_CARRYING_AUTHORITY_SIGNATURE_FAILED
    const otherAuth = generateProofAuthorityKeyPair("untrusted");
    const rejectedSig = verifyProofCarryingWasiBundle({
      bundle: signed,
      wasmBytes,
      manifestSha256: computeSha256Hex(manifestBytes),
      proofArtifactBytes: coreBytes,
      trustedAuthorityPublicKeysPem: [otherAuth.publicKeyPem],
      nowMs: () => now.getTime(),
    });
    expect(rejectedSig.ok).toBe(false);
    if (!rejectedSig.ok) {
      expect(rejectedSig.code).toBe("PROOF_CARRYING_AUTHORITY_SIGNATURE_FAILED");
    }
  });

  it("executes all 3 Verus-verified wasm-plugins-v2 binaries live under zero-preopen host wasmtime when installed", async () => {
    const wasmtimeBin = resolveHostWasmtime();
    if (!wasmtimeBin) {
      // Skip cleanly on runners without wasmtime installed
      return;
    }
    const outcomes = await smokeWasmPluginsV2({ wasmtimeBin });
    expect(outcomes).toHaveLength(3);
    expect(outcomes.every((o: { ok: boolean }) => o.ok)).toBe(true);
  });
});
