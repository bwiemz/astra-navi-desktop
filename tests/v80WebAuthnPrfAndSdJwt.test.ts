import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { ExternalConcierge } from "../src/core/externalConcierge.ts";
import {
  AUTH_DATA_FLAG_AT,
  AUTH_DATA_FLAG_UP,
  AUTH_DATA_FLAG_UV,
  COSE_ALG_EDDSA,
  COSE_ALG_ES256,
  COSE_ALG_RS256,
  HARDWARE_PRESENCE_AUTH_SEALED_FILE,
  HardwarePresenceAuthManager,
  probeHardwarePresenceCapabilities,
} from "../src/core/hardwarePresenceAuth.ts";
import { isPatternStateFile, keptAcrossRestore } from "../src/core/profileBackup.ts";
import {
  auditSdJwtWireLeakage,
  buildRfc9901Presentation,
  CONCIERGE_SDJWT_VAULT_SEALED_FILE,
  generateRfc9901KeyPair,
  issueRfc9901SdJwt,
  Rfc9901ReplayRegistry,
  SdJwtCredentialVault,
  verifyRfc9901SdJwt,
} from "../src/core/sdJwtConcierge.ts";
import { createHardwareAuthConciergeHandlers } from "../src/daemon/handlers/hardwareAuthConciergeHandlers.ts";
import { testLimit } from "./helpers/testLimit.ts";
import { VirtualCtap2Authenticator } from "./helpers/virtualCtap2TestHelper.ts";
import { SEALED_NAME } from "./helpers/zpDataDir.ts";

/**
 * Roadmap v8 Phase `v8.0` Track 2 — Live `node:crypto` Proof Suite
 * (`tests/v80WebAuthnPrfAndSdJwt.test.ts`):
 * - W3C WebAuthn Level 3 (`prf` + CBOR/COSE ES256/Ed25519/RS256 + `authenticatorData`/`clientDataJSON`)
 * - Adversarial replay / relay / wrong origin / wrong `rpIdHash` / `UV=0` / `signCount` clone / hardware-lock bypass matrix (`0` bypasses)
 * - Real OS hardware probing (Linux `/dev/tpmrm0` / `tpm2_getcap` / `fido2-token`, Windows Hello, macOS Secure Enclave)
 * - Live IETF RFC 9901 SD-JWT (`dc+sd-jwt` + `kb+jwt`, ES256 & EdDSA) selective disclosure with `0` undisclosed wire leaks
 * - Encrypted persistence (`hardware-presence-auth.enc` & `concierge-sdjwt-vault.enc`) with `0` plaintext canary bytes on disk
 */

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Phase v8.0 Track 2: W3C WebAuthn L3 prf + Hardware Presence Auth & RFC 9901 SD-JWT", () => {
  it(
    "1. verifies live WebAuthn L3 prf enrollment (ES256, Ed25519, RS256), deterministic HKDF KEK derivation, and real OS hardware probing",
    async () => {
      const mgr = new HardwarePresenceAuthManager();

      // Enroll all three real COSE algorithms (ES256, Ed25519, RS256) via real CBOR COSE_Key
      const authEs256 = new VirtualCtap2Authenticator({
        alg: COSE_ALG_ES256,
        label: "YubiKey-Virtual-ES256",
        prfSupported: true,
      });
      const authEd25519 = new VirtualCtap2Authenticator({
        alg: COSE_ALG_EDDSA,
        label: "Platform-Virtual-Ed25519",
        prfSupported: true,
      });
      const authRs256 = new VirtualCtap2Authenticator({
        alg: COSE_ALG_RS256,
        label: "TPM-Virtual-RS256",
        prfSupported: true,
      });

      for (const vAuth of [authEs256, authEd25519, authRs256]) {
        const regCh = mgr.issueRegistrationChallenge();
        const regRes = await mgr.verifyAndEnrollRegistration(
          vAuth.createRegistration({ challenge: regCh }),
        );
        expect(regRes.ok, regRes.reason).toBe(true);
        expect(regRes.authenticator?.coseAlg).toBe(vAuth.alg);
        expect(regRes.authenticator?.prfEnabled).toBe(true);
      }

      // Live assertion + deterministic WebAuthn L3 prf HKDF-SHA256 KEK derivation
      const chA1 = mgr.issueAssertionChallenge({
        purpose: "vault-unlock",
        contextId: "owner-vault-main",
      });
      const resA1 = await mgr.verifyAssertion(authEs256.createAssertion({ challenge: chA1 }), {
        requirePrf: true,
      });
      expect(resA1.ok).toBe(true);
      expect(resA1.derivedKey?.length).toBe(32);

      const chA2 = mgr.issueAssertionChallenge({
        purpose: "vault-unlock",
        contextId: "owner-vault-main",
      });
      const resA2 = await mgr.verifyAssertion(authEs256.createAssertion({ challenge: chA2 }), {
        requirePrf: true,
      });
      expect(resA2.ok).toBe(true);
      const keyA1 = resA1.derivedKey;
      const keyA2 = resA2.derivedKey;
      expect(keyA1?.length).toBe(32);
      expect(keyA2?.length).toBe(32);
      if (!keyA1 || !keyA2) throw new Error("Expected 32-byte derived KEK");
      expect(keyA2.equals(keyA1)).toBe(true);
      expect(resA2.receipt?.prfDerivedKeyFingerprintSha256).toBe(
        resA1.receipt?.prfDerivedKeyFingerprintSha256,
      );

      // Domain separation: voice-elevation yields a distinct 256-bit key!
      const chVoice = mgr.issueAssertionChallenge({
        purpose: "voice-elevation",
        contextId: "living-room-satellite",
      });
      const resVoice = await mgr.verifyAssertion(
        authEs256.createAssertion({ challenge: chVoice }),
        { requirePrf: true },
      );
      expect(resVoice.ok).toBe(true);
      expect(resVoice.derivedKey?.equals(keyA1)).toBe(false);

      // Verify Ed25519 & RS256 live assertions too
      const chEd = mgr.issueAssertionChallenge({
        purpose: "approval-elevation",
        contextId: "deploy-action",
      });
      const resEd = await mgr.verifyAssertion(authEd25519.createAssertion({ challenge: chEd }), {
        requirePrf: true,
      });
      expect(resEd.ok).toBe(true);
      expect(resEd.derivedKey?.length).toBe(32);

      const chRsa = mgr.issueAssertionChallenge({
        purpose: "approval-elevation",
        contextId: "deploy-action",
      });
      const resRsa = await mgr.verifyAssertion(authRs256.createAssertion({ challenge: chRsa }), {
        requirePrf: true,
      });
      expect(resRsa.ok).toBe(true);
      expect(resRsa.derivedKey?.length).toBe(32);

      // Explicitly zeroize derived KEKs after verification
      resA1.derivedKey?.fill(0);
      resA2.derivedKey?.fill(0);
      resVoice.derivedKey?.fill(0);
      resEd.derivedKey?.fill(0);
      resRsa.derivedKey?.fill(0);

      // Real host OS hardware probe (must run live without crashing and report honest status!)
      const liveProbe = await probeHardwarePresenceCapabilities();
      expect(liveProbe.platform).toBe(process.platform);
      expect(liveProbe.passphraseFallbackAvailable).toBe(true);
      expect(liveProbe.capabilities.length).toBeGreaterThanOrEqual(1);
      for (const cap of liveProbe.capabilities) {
        expect(["available", "permission_denied", "not_present"]).toContain(cap.availability);
        expect(cap.detail.length).toBeGreaterThan(5);
      }

      // Cross-OS probe contract verification (Linux EACCES TPM2, Windows Hello, macOS Secure Enclave)
      const linuxEaccesProbe = await probeHardwarePresenceCapabilities({
        platform: "linux",
        accessPath: () => {
          const err = new Error("EACCES") as NodeJS.ErrnoException;
          err.code = "EACCES";
          throw err;
        },
        readTextFile: () => "2\n",
        readLinkPath: () => "../../../MSFT0101:00",
        runCommand: async () => ({ ok: false, stdout: "", stderr: "not found", code: "ENOENT" }),
      });
      expect(linuxEaccesProbe.primaryMode).toBe("permission_restricted_hardware");
      expect(linuxEaccesProbe.capabilities[0]?.availability).toBe("permission_denied");
      expect(linuxEaccesProbe.capabilities[0]?.detail).toContain("MSFT0101:00");

      let winCmd = "";
      const winProbe = await probeHardwarePresenceCapabilities({
        platform: "win32",
        processEnv: { SystemRoot: "C:\\Windows" },
        runCommand: async (cmd) => {
          winCmd = cmd;
          return { ok: true, stdout: "TPM_READY\r\n", stderr: "", code: 0 };
        },
      });
      expect(winCmd).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
      expect(winProbe.primaryMode).toBe("hardware_tpm_or_enclave");
      expect(winProbe.hardwareReady).toBe(true);

      const macProbe = await probeHardwarePresenceCapabilities({
        platform: "darwin",
        runCommand: async () => ({
          ok: true,
          stdout: "User biometrics (Touch ID) enabled: 1\n",
          stderr: "",
          code: 0,
        }),
      });
      expect(macProbe.primaryMode).toBe("hardware_tpm_or_enclave");
      expect(macProbe.hardwareReady).toBe(true);
    },
    testLimit(30_000),
  );

  it(
    "2. defeats 100% of WebAuthn L3 adversarial attacks (replay, relay, wrong origin, rpIdHash, UV=0, signCount rollback, hardware-lock bypass)",
    async () => {
      let currentTimeMs = Date.parse("2026-12-19T12:00:00.000Z");
      const mgr = new HardwarePresenceAuthManager({
        now: () => new Date(currentTimeMs),
      });

      // Before hardware enrollment: local passphrase fallback works cleanly
      const preEnrollFallback = await mgr.evaluateAuthPolicy({
        action: "vault-unlock",
        method: "passphrase_fallback",
        passphraseVerified: true,
      });
      expect(preEnrollFallback.allowed).toBe(true);
      expect(preEnrollFallback.code).toBe("ALLOWED_PASSPHRASE_FALLBACK");

      // Cannot enable hardware lock with 0 authenticators
      const lockTooEarly = await mgr.setHardwareLockRequired(true);
      expect(lockTooEarly.ok).toBe(false);

      // Registration with UV=0 MUST fail closed
      const vAuth = new VirtualCtap2Authenticator({
        alg: COSE_ALG_ES256,
        initialSignCount: 5,
        prfSupported: true,
      });
      const badRegCh = mgr.issueRegistrationChallenge();
      const badReg = await mgr.verifyAndEnrollRegistration(
        vAuth.createRegistration({
          challenge: badRegCh,
          overrideFlags: AUTH_DATA_FLAG_UP | AUTH_DATA_FLAG_AT, // UV=0!
        }),
      );
      expect(badReg.ok).toBe(false);
      expect(badReg.errorCode).toBe("WEBAUTHN_UV_REQUIRED");

      // Valid enrollment + engage fail-closed hardware lock
      const regCh = mgr.issueRegistrationChallenge();
      const regOk = await mgr.verifyAndEnrollRegistration(
        vAuth.createRegistration({ challenge: regCh }),
      );
      expect(regOk.ok).toBe(true);
      const lockOn = await mgr.setHardwareLockRequired(true);
      expect(lockOn.ok).toBe(true);
      expect(lockOn.hardwareLockRequired).toBe(true);

      // Valid assertion #1 (signCount=6)
      const ch1 = mgr.issueAssertionChallenge({ purpose: "vault-unlock", contextId: "vault" });
      const sub1 = vAuth.createAssertion({ challenge: ch1 });
      const ok1 = await mgr.verifyAssertion(sub1, { requirePrf: true });
      expect(ok1.ok).toBe(true);
      expect(ok1.authenticator?.signCount).toBe(6);
      ok1.derivedKey?.fill(0);

      // Attack 1: Replay exact same valid assertion -> WEBAUTHN_CHALLENGE_REPLAYED
      const replay = await mgr.verifyAssertion(sub1, { requirePrf: true });
      expect(replay.ok).toBe(false);
      expect(replay.errorCode).toBe("WEBAUTHN_CHALLENGE_REPLAYED");

      // Attack 2: Wrong origin / phishing relay -> WEBAUTHN_ORIGIN_MISMATCH
      const chOrigin = mgr.issueAssertionChallenge({ purpose: "vault-unlock", contextId: "vault" });
      const wrongOrigin = await mgr.verifyAssertion(
        vAuth.createAssertion({
          challenge: chOrigin,
          overrideOrigin: "https://phishing-relay.invalid",
        }),
      );
      expect(wrongOrigin.ok).toBe(false);
      expect(wrongOrigin.errorCode).toBe("WEBAUTHN_ORIGIN_MISMATCH");

      // Attack 3: crossOrigin=true iframe relay -> WEBAUTHN_RELAY_CROSS_ORIGIN
      const chCross = mgr.issueAssertionChallenge({ purpose: "vault-unlock", contextId: "vault" });
      const crossOrigin = await mgr.verifyAssertion(
        vAuth.createAssertion({ challenge: chCross, crossOrigin: true }),
      );
      expect(crossOrigin.ok).toBe(false);
      expect(crossOrigin.errorCode).toBe("WEBAUTHN_RELAY_CROSS_ORIGIN");

      // Attack 4: Wrong rpIdHash -> WEBAUTHN_RP_ID_MISMATCH
      const chRp = mgr.issueAssertionChallenge({ purpose: "vault-unlock", contextId: "vault" });
      const wrongRp = await mgr.verifyAssertion(
        vAuth.createAssertion({ challenge: chRp, overrideRpId: "attacker.local" }),
      );
      expect(wrongRp.ok).toBe(false);
      expect(wrongRp.errorCode).toBe("WEBAUTHN_RP_ID_MISMATCH");

      // Attack 5: UV=0 (User Present only, no biometric/PIN verification) -> WEBAUTHN_UV_REQUIRED
      const chUv0 = mgr.issueAssertionChallenge({ purpose: "vault-unlock", contextId: "vault" });
      const uvZero = await mgr.verifyAssertion(
        vAuth.createAssertion({ challenge: chUv0, overrideFlags: AUTH_DATA_FLAG_UP }),
      );
      expect(uvZero.ok).toBe(false);
      expect(uvZero.errorCode).toBe("WEBAUTHN_UV_REQUIRED");

      // Attack 6: UP=0 -> WEBAUTHN_UP_REQUIRED
      const chUp0 = mgr.issueAssertionChallenge({ purpose: "vault-unlock", contextId: "vault" });
      const upZero = await mgr.verifyAssertion(
        vAuth.createAssertion({ challenge: chUp0, overrideFlags: AUTH_DATA_FLAG_UV }),
      );
      expect(upZero.ok).toBe(false);
      expect(upZero.errorCode).toBe("WEBAUTHN_UP_REQUIRED");

      // Attack 7: signCount rollback & equal-counter clone -> WEBAUTHN_SIGN_COUNT_ROLLBACK
      const chCloneEq = mgr.issueAssertionChallenge({ purpose: "vault-unlock", contextId: "vault" });
      const cloneEq = await mgr.verifyAssertion(
        vAuth.createAssertion({ challenge: chCloneEq, overrideSignCount: 6 }),
      );
      expect(cloneEq.ok).toBe(false);
      expect(cloneEq.errorCode).toBe("WEBAUTHN_SIGN_COUNT_ROLLBACK");

      const chRollback = mgr.issueAssertionChallenge({ purpose: "vault-unlock", contextId: "vault" });
      const rollback = await mgr.verifyAssertion(
        vAuth.createAssertion({ challenge: chRollback, overrideSignCount: 3 }),
      );
      expect(rollback.ok).toBe(false);
      expect(rollback.errorCode).toBe("WEBAUTHN_SIGN_COUNT_ROLLBACK");

      // Attack 8: Tampered signature byte -> WEBAUTHN_INVALID_SIGNATURE
      const chTamper = mgr.issueAssertionChallenge({ purpose: "vault-unlock", contextId: "vault" });
      const validSub = vAuth.createAssertion({ challenge: chTamper });
      const sigBytes = Buffer.from(validSub.signatureB64u, "base64url");
      sigBytes[sigBytes.length - 1] = (sigBytes[sigBytes.length - 1] ?? 0) ^ 0xff;
      const tampered = await mgr.verifyAssertion({
        ...validSub,
        signatureB64u: sigBytes.toString("base64url"),
      });
      expect(tampered.ok).toBe(false);
      expect(tampered.errorCode).toBe("WEBAUTHN_INVALID_SIGNATURE");

      // Attack 9: Expired challenge -> WEBAUTHN_CHALLENGE_EXPIRED
      const chExp = mgr.issueAssertionChallenge({
        purpose: "vault-unlock",
        contextId: "vault",
        ttlMs: 10_000,
      });
      currentTimeMs += 15_000;
      const expired = await mgr.verifyAssertion(vAuth.createAssertion({ challenge: chExp }));
      expect(expired.ok).toBe(false);
      expect(expired.errorCode).toBe("WEBAUTHN_CHALLENGE_EXPIRED");

      // Attack 10 (Kill Criterion): Hardware lock bypass via passphrase OR raw software prompt MUST be refused!
      const bypassPass = await mgr.evaluateAuthPolicy({
        action: "vault-unlock",
        method: "passphrase_fallback",
        passphraseVerified: true,
      });
      expect(bypassPass.allowed).toBe(false);
      expect(bypassPass.code).toBe("HARDWARE_LOCK_BYPASS_REFUSED");

      const bypassPrompt = await mgr.evaluateAuthPolicy({
        action: "approval-elevation",
        method: "software_prompt",
      });
      expect(bypassPrompt.allowed).toBe(false);
      expect(bypassPrompt.code).toBe("HARDWARE_LOCK_BYPASS_REFUSED");

      // Legitimate UV=1 receipt from assertion #1 IS allowed (for matching purpose + contextId)!
      const allowedUv = await mgr.evaluateAuthPolicy({
        action: "vault-unlock",
        method: "webauthn_uv_proof",
        receiptId: ok1.receipt?.receiptId,
        expectedContextId: "vault",
      });
      expect(allowedUv.allowed).toBe(true);
      expect(allowedUv.code).toBe("ALLOWED_WEBAUTHN_UV");

      // Wrong purpose on receipt is refused!
      const wrongPurpose = await mgr.evaluateAuthPolicy({
        action: "approval-elevation",
        method: "webauthn_uv_proof",
        receiptId: ok1.receipt?.receiptId,
      });
      expect(wrongPurpose.allowed).toBe(false);
      expect(wrongPurpose.code).toBe("WEBAUTHN_UV_REQUIRED");
    },
    testLimit(30_000),
  );

  it(
    "3. proves live IETF RFC 9901 SD-JWT (ES256 & EdDSA) 6-claim minimal disclosure with 0 undisclosed wire leaks and fail-closed kb+jwt checks",
    async () => {
      const fixedNow = new Date("2026-12-19T14:00:00.000Z");
      const sixSensitiveClaims: Record<string, unknown> = {
        name: "Morgan Sterling",
        email: "morgan.sterling.private@example.invalid",
        dob: "1989-11-23",
        ssn_last4: "7391",
        address: "1600 Private Meadow Way, Redmond, WA 98052",
        membership_tier: "obsidian_founder",
      };

      for (const alg of ["ES256", "EdDSA"] as const) {
        const issuerKeys = generateRfc9901KeyPair(alg);
        const attackerKeys = generateRfc9901KeyPair(alg);
        const replayRegistry = new Rfc9901ReplayRegistry();

        const cred = issueRfc9901SdJwt({
          label: `Owner 6-Claim Identity (${alg})`,
          vct: "https://credentials.astra-navi.local/vct/identity-v1",
          typ: "dc+sd-jwt",
          claims: sixSensitiveClaims,
          issuerKeyPair: issuerKeys,
          decoyDigestCount: 4,
          ttlSeconds: 600,
          now: () => fixedNow,
        });

        const audience = "https://lounge-concierge.example";
        const nonce = `nonce-${alg}-8f29c1ab4e01`;

        // Selectively disclose STRICTLY `membership_tier` (1 of 6 claims)
        const built = buildRfc9901Presentation({
          credential: cred,
          revealClaimNames: ["membership_tier"],
          audience,
          nonce,
          now: () => fixedNow,
        });
        expect(built.ok, built.reason).toBe(true);
        expect(built.revealedClaimNames).toEqual(["membership_tier"]);
        expect(built.withheldClaimNames).toEqual(
          expect.arrayContaining(["name", "email", "dob", "ssn_last4", "address"]),
        );
        expect(built.wireLeakAudit?.clean).toBe(true);

        const wire = built.presentation ?? "";
        expect(wire.length).toBeGreaterThan(32);
        // Explicitly assert ZERO withheld claim names or values appear anywhere in raw wire OR decoded segments!
        const leakAudit = auditSdJwtWireLeakage(wire, sixSensitiveClaims, ["membership_tier"]);
        expect(leakAudit.clean).toBe(true);
        expect(leakAudit.leakedClaimNames).toEqual([]);
        expect(leakAudit.leakedValues).toEqual([]);
        for (const forbidden of [
          "Morgan Sterling",
          "morgan.sterling.private@example.invalid",
          "1989-11-23",
          "7391",
          "1600 Private Meadow Way",
          '"ssn_last4"',
          '"address"',
          '"dob"',
          '"email"',
        ]) {
          expect(wire).not.toContain(forbidden);
        }

        // Digits that a digest, a key, a time, a salt or a signature has by chance are not his.
        const [issued = "", shown = "", binding = ""] = wire.split("~");
        const read = (part: string): Record<string, unknown> =>
          JSON.parse(
            Buffer.from(part.split(".")[1] ?? part, "base64url").toString("utf8"),
          ) as Record<string, unknown>;
        const { _sd: digests, cnf, iat, exp, sub } = read(issued);
        const { x } = (cnf as { jwk: { x: string } }).jwk;
        const { sd_hash: hash, nonce: once } = read(binding);
        const byChance = {
          digest: (digests as string[])[3]?.slice(7, 11),
          key: x.slice(20, 24),
          from: String(iat).slice(2, 6),
          until: String(exp).slice(5, 9),
          subject: String(sub).slice(-7, -3),
          salt: String(read(shown)[0]).slice(4, 8),
          hash: String(hash).slice(-4),
          once: String(once).slice(0, 4),
          signature: issued.slice(-30, -26),
          signed: binding.slice(-4),
          encoded: issued.slice(60, 64),
        };
        expect(auditSdJwtWireLeakage(wire, byChance, [])).toEqual({
          clean: true,
          leakedClaimNames: [],
          leakedValues: [],
        });
        // The same digits are, wherever words of his can be.
        const b64 = (value: unknown): string =>
          Buffer.from(JSON.stringify(value)).toString("base64url");
        const [head = "", , signature = ""] = issued.split(".");
        const payload = read(issued);
        for (const [where, leaking] of Object.entries({
          "a disclosure": `${issued}~${b64(["c2FsdHNhbHRzYWx0c2FsdA", "pin", "7391"])}~${binding}`,
          "beside the salt": `${issued}~${b64(["7391", "tier", "gold"])}~${binding}`,
          "the issuer's part": `${head}.${b64({ ...payload, note: "of 7391" })}.${signature}~~${binding}`,
          "a field that has a time": `${head}.${b64({ ...payload, iat: "7391" })}.${signature}~~${binding}`,
          "a field that has a digest": `${head}.${b64({ ...payload, _sd: ["7391"] })}.${signature}~~${binding}`,
          "the subject": `${head}.${b64({ ...payload, sub: "did:key:7391" })}.${signature}~~${binding}`,
          "the header": `${b64({ alg: "ES256", kid: "7391" })}.${b64(payload)}.${signature}~~${binding}`,
          "a part as it stands": `${issued}~7391~${binding}`,
          "the place of a signature": `${head}.${b64(payload)}.7391~~${binding}`,
        })) {
          const audit = auditSdJwtWireLeakage(leaking, { ssn_last4: "7391" }, []);
          expect(audit.leakedValues, where).toEqual(["ssn_last4"]);
        }

        // Valid RFC 9901 verification passes
        const ok = verifyRfc9901SdJwt({
          presentation: wire,
          issuerPublicKeyPem: issuerKeys.publicKeyPem,
          expectedAudience: audience,
          expectedNonce: nonce,
          expectedVct: "https://credentials.astra-navi.local/vct/identity-v1",
          replayRegistry,
          now: () => fixedNow,
        });
        expect(ok.valid, ok.reason).toBe(true);
        expect(ok.claims).toEqual({ membership_tier: "obsidian_founder" });
        expect(ok.hiddenDigestCount).toBe(9); // 5 withheld + 4 decoys

        // Replay same presentation -> SDJWT_NONCE_REPLAYED
        const replayed = verifyRfc9901SdJwt({
          presentation: wire,
          issuerPublicKeyPem: issuerKeys.publicKeyPem,
          expectedAudience: audience,
          expectedNonce: nonce,
          replayRegistry,
          now: () => fixedNow,
        });
        expect(replayed.valid).toBe(false);
        expect(replayed.errorCode).toBe("SDJWT_NONCE_REPLAYED");

        const parts = wire.split("~");
        // Missing kb+jwt -> SDJWT_MISSING_KEY_BINDING
        const missingKb = verifyRfc9901SdJwt({
          presentation: `${parts[0]}~${parts[1]}~`,
          issuerPublicKeyPem: issuerKeys.publicKeyPem,
          expectedAudience: audience,
          expectedNonce: nonce,
          now: () => fixedNow,
        });
        expect(missingKb.valid).toBe(false);
        expect(missingKb.errorCode).toBe("SDJWT_MISSING_KEY_BINDING");

        // Tampered disclosure -> SDJWT_DISCLOSURE_DIGEST_MISMATCH
        const forgedDisc = Buffer.from(
          JSON.stringify(["fakesalt1234567890", "membership_tier", "admin_superuser"]),
          "utf8",
        ).toString("base64url");
        const tamperedDisc = verifyRfc9901SdJwt({
          presentation: `${parts[0]}~${forgedDisc}~${parts[2]}`,
          issuerPublicKeyPem: issuerKeys.publicKeyPem,
          expectedAudience: audience,
          expectedNonce: nonce,
          now: () => fixedNow,
        });
        expect(tamperedDisc.valid).toBe(false);
        expect(tamperedDisc.errorCode).toBe("SDJWT_DISCLOSURE_DIGEST_MISMATCH");

        // Wrong audience -> SDJWT_KB_AUDIENCE_MISMATCH
        const wrongAud = verifyRfc9901SdJwt({
          presentation: wire,
          issuerPublicKeyPem: issuerKeys.publicKeyPem,
          expectedAudience: "https://wrong-service.example",
          expectedNonce: nonce,
          now: () => fixedNow,
        });
        expect(wrongAud.valid).toBe(false);
        expect(wrongAud.errorCode).toBe("SDJWT_KB_AUDIENCE_MISMATCH");

        // Wrong nonce -> SDJWT_KB_NONCE_MISMATCH
        const wrongNonce = verifyRfc9901SdJwt({
          presentation: wire,
          issuerPublicKeyPem: issuerKeys.publicKeyPem,
          expectedAudience: audience,
          expectedNonce: "nonce-different-99999999",
          now: () => fixedNow,
        });
        expect(wrongNonce.valid).toBe(false);
        expect(wrongNonce.errorCode).toBe("SDJWT_KB_NONCE_MISMATCH");

        // Tampered sd_hash (stripping the disclosure without re-signing kb+jwt) -> SDJWT_SD_HASH_MISMATCH
        const strippedDisclosure = verifyRfc9901SdJwt({
          presentation: `${parts[0]}~${parts[2]}`,
          issuerPublicKeyPem: issuerKeys.publicKeyPem,
          expectedAudience: audience,
          expectedNonce: nonce,
          now: () => fixedNow,
        });
        expect(strippedDisclosure.valid).toBe(false);
        expect(strippedDisclosure.errorCode).toBe("SDJWT_SD_HASH_MISMATCH");

        // Forged kb+jwt signed by attacker key -> SDJWT_INVALID_KB_SIGNATURE
        const forgedKb = buildRfc9901Presentation({
          credential: { ...cred, holderPrivateKeyPem: attackerKeys.privateKeyPem },
          revealClaimNames: ["membership_tier"],
          audience,
          nonce: "nonce-forged-12345678",
          now: () => fixedNow,
        });
        const forgedKbCheck = verifyRfc9901SdJwt({
          presentation: forgedKb.presentation ?? "",
          issuerPublicKeyPem: issuerKeys.publicKeyPem,
          expectedAudience: audience,
          expectedNonce: "nonce-forged-12345678",
          now: () => fixedNow,
        });
        expect(forgedKbCheck.valid).toBe(false);
        expect(forgedKbCheck.errorCode).toBe("SDJWT_INVALID_KB_SIGNATURE");

        // Expired credential -> SDJWT_EXPIRED
        const expiredCheck = verifyRfc9901SdJwt({
          presentation: wire,
          issuerPublicKeyPem: issuerKeys.publicKeyPem,
          expectedAudience: audience,
          expectedNonce: nonce,
          now: () => new Date(fixedNow.getTime() + 605_000),
        });
        expect(expiredCheck.valid).toBe(false);
        expect(expiredCheck.errorCode).toBe("SDJWT_EXPIRED");
      }

      // Hardware-bound SD-JWT kb+jwt gating + ExternalConcierge live wiring
      const hwMgr = new HardwarePresenceAuthManager();
      const vAuth = new VirtualCtap2Authenticator({ alg: COSE_ALG_ES256, prfSupported: true });
      await hwMgr.verifyAndEnrollRegistration(
        vAuth.createRegistration({ challenge: hwMgr.issueRegistrationChallenge() }),
      );
      const vault = new SdJwtCredentialVault({ hardwareAuth: () => hwMgr });
      const { summary } = await vault.issueAndStoreCredential({
        label: "Hardware-Bound Credential",
        vct: "https://credentials.astra-navi.local/vct/hw-bound",
        alg: "ES256",
        claims: sixSensitiveClaims,
        hardwareBound: true,
      });

      // Presenting without WebAuthn UV=1 proof MUST fail closed!
      const noProof = await vault.approveAndPresent({
        credentialId: summary.id,
        revealClaimNames: ["membership_tier"],
        audience: "https://partner.example",
        nonce: "nonce-hw-proof-123456",
      });
      expect(noProof.ok).toBe(false);
      expect(noProof.errorCode).toBe("SDJWT_HARDWARE_PRESENCE_REQUIRED");

      // Obtain real UV=1 WebAuthn receipt bound to this credential ID
      const elevCh = hwMgr.issueAssertionChallenge({
        purpose: "sdjwt-holder-binding",
        contextId: summary.id,
      });
      const elevRes = await hwMgr.verifyAssertion(vAuth.createAssertion({ challenge: elevCh }));
      expect(elevRes.ok).toBe(true);
      elevRes.derivedKey?.fill(0);

      // ExternalConcierge enforces opt-in default=false even with valid receipt
      const concierge = new ExternalConcierge({
        sdJwtVault: vault,
        hardwarePresenceAuth: hwMgr,
      });
      const disabledRes = await concierge.presentRfc9901VaultCredential({
        credentialId: summary.id,
        revealClaimNames: ["membership_tier"],
        audience: "https://partner.example",
        nonce: "nonce-hw-proof-123456",
        hardwarePresenceReceiptId: elevRes.receipt?.receiptId,
      });
      expect(disabledRes.ok).toBe(false);
      expect(disabledRes.conciergeErrorCode).toBe("EXTERNAL_CONCIERGE_DISABLED");

      // Opt-in enabled -> succeeds with verified UV=1 proof & 0 undisclosed leaks!
      concierge.setEnabled(true, { captainOptIn: true });
      const okConcierge = await concierge.presentRfc9901VaultCredential({
        credentialId: summary.id,
        revealClaimNames: ["membership_tier"],
        audience: "https://partner.example",
        nonce: "nonce-hw-proof-123456",
        hardwarePresenceReceiptId: elevRes.receipt?.receiptId,
      });
      expect(okConcierge.ok, okConcierge.reason).toBe(true);
      expect(okConcierge.wireLeakAudit?.clean).toBe(true);
      const verifiedConcierge = concierge.verifyRfc9901Presentation({
        presentation: okConcierge.presentation ?? "",
        issuerPublicKeyPem: okConcierge.issuerPublicKeyPem ?? "",
        expectedAudience: "https://partner.example",
        expectedNonce: "nonce-hw-proof-123456",
      });
      expect(verifiedConcierge.valid).toBe(true);
      expect(verifiedConcierge.claims).toEqual({ membership_tier: "obsidian_founder" });
    },
    testLimit(30_000),
  );

  it(
    "4. seals hardware-presence-auth.enc and concierge-sdjwt-vault.enc with 0 plaintext canary bytes and enforces IPC window & vault-lock guards",
    async () => {
      // Registry parity: both .enc files must be recognized by zpDataDir AND profileBackup!
      expect(SEALED_NAME.test(HARDWARE_PRESENCE_AUTH_SEALED_FILE)).toBe(true);
      expect(SEALED_NAME.test(CONCIERGE_SDJWT_VAULT_SEALED_FILE)).toBe(true);
      expect(keptAcrossRestore(HARDWARE_PRESENCE_AUTH_SEALED_FILE)).toBe(true);
      expect(isPatternStateFile(CONCIERGE_SDJWT_VAULT_SEALED_FILE)).toBe(true);

      const dir = await makeTempDir("astra-v80-sealed-");
      const encStore = new EncryptedStore({
        dataDir: dir,
        passphrase: "v80-test-vault-passphrase",
      });

      const canaryAuthLabel = "CANARY_HW_AUTH_YUBI_98421";
      const canarySsn = "999-88-7766";
      const canaryEmail = "canary.secret.holder@private.invalid";
      const canaryAddress = "404 Hidden Vault Blvd, Olympia, WA";

      // Cold-boot lazy invariant (CLM-60): instantiating managers writes ZERO files
      const hwMgr = new HardwarePresenceAuthManager({ dataDir: dir, encryptedStore: encStore });
      const vault = new SdJwtCredentialVault({
        dataDir: dir,
        encryptedStore: encStore,
        hardwareAuth: () => hwMgr,
      });
      expect(existsSync(join(dir, HARDWARE_PRESENCE_AUTH_SEALED_FILE))).toBe(false);
      expect(existsSync(join(dir, CONCIERGE_SDJWT_VAULT_SEALED_FILE))).toBe(false);

      // Mutate both stores -> sealed files written
      const vAuth = new VirtualCtap2Authenticator({
        alg: COSE_ALG_ES256,
        label: canaryAuthLabel,
        prfSupported: true,
      });
      await hwMgr.verifyAndEnrollRegistration(
        vAuth.createRegistration({ challenge: hwMgr.issueRegistrationChallenge(), label: canaryAuthLabel }),
      );
      await hwMgr.setHardwareLockRequired(true);

      await vault.issueAndStoreCredential({
        label: "Canary Secret Credential",
        vct: "https://credentials.astra-navi.local/vct/canary",
        claims: {
          name: "Canary Holder",
          email: canaryEmail,
          dob: "1990-01-02",
          ssn_last4: "7766",
          ssn_full: canarySsn,
          address: canaryAddress,
          membership_tier: "silver",
        },
      });

      const hwEncPath = join(dir, HARDWARE_PRESENCE_AUTH_SEALED_FILE);
      const sdEncPath = join(dir, CONCIERGE_SDJWT_VAULT_SEALED_FILE);
      expect(existsSync(hwEncPath)).toBe(true);
      expect(existsSync(sdEncPath)).toBe(true);
      // Zero plaintext JSON siblings!
      expect(existsSync(join(dir, "hardware-presence-auth.json"))).toBe(false);
      expect(existsSync(join(dir, "concierge-sdjwt-vault.json"))).toBe(false);

      const hwRaw = await readFile(hwEncPath, "utf8");
      const sdRaw = await readFile(sdEncPath, "utf8");
      for (const canary of [
        canaryAuthLabel,
        canarySsn,
        canaryEmail,
        canaryAddress,
        "Canary Holder",
        "BEGIN PRIVATE KEY",
      ]) {
        expect(hwRaw).not.toContain(canary);
        expect(sdRaw).not.toContain(canary);
        expect(hwRaw).not.toContain(Buffer.from(canary).toString("base64"));
        expect(sdRaw).not.toContain(Buffer.from(canary).toString("base64"));
      }

      // Fresh instances reload cleanly from encrypted storage
      const hwMgr2 = new HardwarePresenceAuthManager({ dataDir: dir, encryptedStore: encStore });
      const snap2 = await hwMgr2.getSnapshot();
      expect(snap2.enrolledCount).toBe(1);
      expect(snap2.hardwareLockRequired).toBe(true);
      expect(snap2.authenticators[0]?.label).toBe(canaryAuthLabel);

      const vault2 = new SdJwtCredentialVault({ dataDir: dir, encryptedStore: encStore });
      const creds2 = await vault2.listCredentials();
      expect(creds2).toHaveLength(1);
      expect(creds2[0]?.claims.map((c) => c.name)).toContain("membership_tier");

      // Daemon handler + vault-lock redaction check
      const config = new ConfigStore(join(dir, "config.json"));
      let locked = false;
      const ctrl = createHardwareAuthConciergeHandlers({
        config,
        dataPath: dir,
        getEncryptedStore: () => encStore,
        isLocked: () => locked,
      });
      const unlockedSnap = await ctrl.getSnapshot();
      expect(unlockedSnap.vaultLocked).toBe(false);
      expect(unlockedSnap.enrolledCount).toBe(1);
      expect(unlockedSnap.credentials).toHaveLength(1);

      // Lock vault -> 0 authenticators/credentials leaked & mutating calls refused fail-closed!
      locked = true;
      ctrl.releaseLockedCaches();
      const lockedSnap = await ctrl.getSnapshot();
      expect(lockedSnap.vaultLocked).toBe(true);
      expect(lockedSnap.enrolledCount).toBe(0);
      expect(lockedSnap.authenticators).toEqual([]);
      expect(lockedSnap.credentials).toEqual([]);

      const lockedEnroll = await ctrl.enrollAuthenticator({ label: "Blocked" });
      expect(lockedEnroll.ok).toBe(false);
      expect(lockedEnroll.code).toBe("VAULT_LOCKED");

      // Electron main IPC sender guard rejects unauthorized webContents!
      vi.doMock("electron", async () =>
        (await import("./helpers/electronStandIn.ts")).electronStandIn(),
      );
      try {
        const { resetElectronBus } = await import("./helpers/electronStandIn.ts");
        const bus = resetElectronBus();
        const { createHardwareAuthConciergeIpc, HARDWARE_AUTH_SDJWT_IPC_CHANNELS } = await import(
          "../src/main/hardwareAuthConciergeIpc.ts"
        );
        const authorizedSender = { id: 42 };
        const ipcCtrl = createHardwareAuthConciergeIpc({
          config,
          hardwareAuthConcierge: () => ctrl,
          isLocked: () => locked,
          assertDataUnlocked: (label) => {
            if (locked) throw new Error(`Locked before ${label}`);
          },
          isAuthorizedSender: (ev) => (ev.sender as unknown) === authorizedSender,
        });
        ipcCtrl.registerIpc();
        const snapHandler = bus.invokeHandlers.get(HARDWARE_AUTH_SDJWT_IPC_CHANNELS.snapshot);
        expect(snapHandler).toBeDefined();
        if (!snapHandler) throw new Error("Expected snapshot handler");
        expect(() => snapHandler({ sender: { id: 999 } } as never)).toThrow(/Not allowed/);
        const okSnap = (await snapHandler({ sender: authorizedSender } as never)) as {
          vaultLocked: boolean;
        };
        expect(okSnap.vaultLocked).toBe(true);
        // Mutating handler refuses when vault is locked even from authorized workbench window
        const enrollHandler = bus.invokeHandlers.get(
          HARDWARE_AUTH_SDJWT_IPC_CHANNELS.enrollAuthenticator,
        );
        expect(enrollHandler).toBeDefined();
        if (!enrollHandler) throw new Error("Expected enroll handler");
        await expect(
          enrollHandler({ sender: authorizedSender } as never, { label: "Blocked" }),
        ).rejects.toThrow(/Locked/);
      } finally {
        vi.doUnmock("electron");
      }
    },
    testLimit(30_000),
  );
});
