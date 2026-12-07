import { generateKeyPairSync } from "node:crypto";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  auditWorkshopPackDirectory,
  signWorkshopPackDirectory,
  WORKSHOP_PACK_SIGNATURE_FILE,
} from "../src/core/workshopPack.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "astra-t6a-"): Promise<string> {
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

describe("T-6a: Community .anpack / WorkshopPack hardlink, Ed25519 signature, and persona quarantine hardening", () => {
  it("rejects hard-linked files (st.nlink !== 1) alongside symlinks", async () => {
    const root = await makeTempDir();
    const externalFile = join(root, "outside-secret.txt");
    await writeFile(externalFile, "SECRET-OUTSIDE-CONTENT", "utf8");

    const packDir = join(root, "pack");
    await mkdir(packDir, { recursive: true });
    await writeFile(join(packDir, "avatar.vrm"), Buffer.from("glTF-stub"));
    await writeFile(
      join(packDir, "manifest.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "hardlink-test",
        name: "Hardlink Test",
        kind: "avatar",
        version: "1.0.0",
        author: "Community",
        license: "MIT",
        dataOnly: true,
        entryFile: "avatar.vrm",
      }),
    );

    // Create a hardlink inside the pack pointing to an external file (nlink becomes 2)
    await link(externalFile, join(packDir, "notes.txt"));
    // Also create a symlink
    await symlink(join(packDir, "avatar.vrm"), join(packDir, "alias.vrm"));

    const res = await auditWorkshopPackDirectory(packDir);
    expect(res.ok).toBe(false);
    expect(res.violations.some((v) => /hard-linked.*nlink=2/i.test(v))).toBe(true);
    expect(res.violations.some((v) => /symlink/i.test(v))).toBe(true);
  });

  it("supports optional and mandatory catalog Ed25519 signature verification and rejects tampering or wrong keys", async () => {
    const packDir = await makeTempDir("astra-t6a-sig-");
    await mkdir(join(packDir, "clips"), { recursive: true });
    await writeFile(join(packDir, "clips", "cheer.vrma"), Buffer.from("glTF-emote-data"));
    await writeFile(
      join(packDir, "manifest.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "signed-emotes",
        name: "Signed Emotes",
        kind: "emote-pack",
        version: "1.2.0",
        author: "Catalog",
        license: "CC-BY-4.0",
        dataOnly: true,
        entryFile: "clips/cheer.vrma",
      }),
    );

    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

    const { publicKey: wrongPub } = generateKeyPairSync("ed25519");
    const wrongPubPem = wrongPub.export({ type: "spki", format: "pem" }).toString();

    // 1. Unsigned pack fails when requireSignature: true (catalog mode)
    const unsignedCatalog = await auditWorkshopPackDirectory(packDir, {
      requireSignature: true,
      trustedPublicKeysPem: [pubPem],
    });
    expect(unsignedCatalog.ok).toBe(false);
    expect(unsignedCatalog.signatureStatus).toBe("unsigned");
    expect(unsignedCatalog.violations.some((v) => /missing.*signature/i.test(v))).toBe(true);

    // 2. Sign pack cleanly and write detached manifest.sig
    const signed = await signWorkshopPackDirectory(packDir, privPem);
    await writeFile(join(packDir, WORKSHOP_PACK_SIGNATURE_FILE), `${signed.signatureBase64}\n`, "utf8");

    const verified = await auditWorkshopPackDirectory(packDir, {
      requireSignature: true,
      trustedPublicKeysPem: [pubPem],
    });
    expect(verified.ok).toBe(true);
    expect(verified.signatureStatus).toBe("verified");
    expect(verified.untrusted).toBe(false);
    expect(verified.packDigestSha256).toBe(signed.packDigestSha256);

    // 3. Wrong public key MUST fail verification
    const wrongKeyRes = await auditWorkshopPackDirectory(packDir, {
      trustedPublicKeysPem: [wrongPubPem],
    });
    expect(wrongKeyRes.ok).toBe(false);
    expect(wrongKeyRes.signatureStatus).toBe("invalid");

    // 4. Tampering an asset file after signing MUST fail verification
    await writeFile(join(packDir, "clips", "cheer.vrma"), Buffer.from("TAMPERED-DATA"));
    const tamperedRes = await auditWorkshopPackDirectory(packDir, {
      trustedPublicKeysPem: [pubPem],
    });
    expect(tamperedRes.ok).toBe(false);
    expect(tamperedRes.signatureStatus).toBe("invalid");
  });

  it("enforces mandatory untrusted: true quarantine on kind: 'persona' packs EVEN when Ed25519-signed (PRIVACY.md §4)", async () => {
    const packDir = await makeTempDir("astra-t6a-persona-");
    await writeFile(join(packDir, "SOUL.md"), "# Community Persona\nBe upbeat and helpful.\n", "utf8");
    await writeFile(
      join(packDir, "manifest.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "sunny-persona",
        name: "Sunny Persona",
        kind: "persona",
        version: "1.0.0",
        author: "Community",
        license: "MIT",
        dataOnly: true,
        untrusted: false, // attacker attempt to clear quarantine MUST be ignored
        entryFile: "SOUL.md",
      }),
    );

    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

    const signed = await signWorkshopPackDirectory(packDir, privPem);
    await writeFile(join(packDir, WORKSHOP_PACK_SIGNATURE_FILE), signed.signatureBase64, "utf8");

    const res = await auditWorkshopPackDirectory(packDir, {
      requireSignature: true,
      trustedPublicKeysPem: [pubPem],
    });
    expect(res.ok).toBe(true);
    expect(res.signatureStatus).toBe("verified");
    expect(res.manifest?.kind).toBe("persona");
    // Mandatory persona quarantine regardless of signature validity
    expect(res.untrusted).toBe(true);
    expect(res.quarantine.untrusted).toBe(true);
    expect(res.quarantine.autoApplyAllowed).toBe(false);
    expect(res.quarantine.localOnly).toBe(true);
    expect(res.quarantine.requiresManualReview).toBe(true);
    expect(res.quarantine.reason).toMatch(/PRIVACY\.md|quarantined/i);
  });

  it("rejects prototype-pollution keys in manifest.json and metadata entryFile spoofing", async () => {
    const packDir = await makeTempDir("astra-t6a-proto-");
    await writeFile(join(packDir, "avatar.vrm"), Buffer.from("glTF"));
    await writeFile(
      join(packDir, "manifest.json"),
      '{"__proto__":{"polluted":true},"schemaVersion":1,"id":"proto","name":"Proto","kind":"avatar","version":"1.0.0","author":"A","license":"MIT","dataOnly":true,"entryFile":"avatar.vrm"}',
      "utf8",
    );
    const protoRes = await auditWorkshopPackDirectory(packDir);
    expect(protoRes.ok).toBe(false);
    expect(protoRes.violations.some((v) => /__proto__/i.test(v))).toBe(true);

    const metaEntryDir = await makeTempDir("astra-t6a-meta-");
    await writeFile(
      join(metaEntryDir, "manifest.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "meta-entry",
        name: "Meta",
        kind: "avatar",
        version: "1.0.0",
        author: "A",
        license: "MIT",
        dataOnly: true,
        entryFile: "manifest.json",
      }),
    );
    const metaRes = await auditWorkshopPackDirectory(metaEntryDir);
    expect(metaRes.ok).toBe(false);
    expect(metaRes.violations.some((v) => /manifest metadata/i.test(v))).toBe(true);
  });
});
