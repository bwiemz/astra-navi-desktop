import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertOptInFaceDetectorPinDownloadAllowed,
  HUB_MODEL_PINS,
  isOptInFaceDetectorPinVerified,
  loadVerifiedByoFaceDetectorOnnx,
  OPT_IN_FACE_DETECTOR_PINS,
  validateByoFaceDetectorOnnxPath,
} from "../src/core/hubModelPins.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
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

describe("Phase 3 Track 3 (A-6): OPT_IN_FACE_DETECTOR_PINS fail-closed & BYO local ONNX verification", () => {
  it("refuses remote download for every unverified placeholder pin without altering HUB_MODEL_PINS", () => {
    expect(Object.keys(HUB_MODEL_PINS)).toHaveLength(6);
    // UltraFace RFB-320 is pinned to its verified MIT upstream release commit + SHA-256
    const ultraface = OPT_IN_FACE_DETECTOR_PINS["ultraface-rfb-320"];
    expect(ultraface.verifiedUpstreamPin).toBe(true);
    expect(ultraface.license).toBe("MIT");
    expect(ultraface.file.sha256).toBe(
      "34cd7e60aeff28744c657de7a3dc64e872d506741de66987f3426f2b79f88017",
    );
    expect(isOptInFaceDetectorPinVerified("ultraface-rfb-320")).toBe(true);
    expect(assertOptInFaceDetectorPinDownloadAllowed("ultraface-rfb-320").id).toBe(
      "ultraface-rfb-320",
    );

    // Unverified placeholder pins still fail closed unconditionally
    for (const [id, pin] of Object.entries(OPT_IN_FACE_DETECTOR_PINS)) {
      expect(pin.defaultEnabled).toBe(false);
      expect(pin.optInOnly).toBe(true);
      expect(pin.rendererWorkerOnly).toBe(true);
      expect(pin.ramOnly).toBe(true);
      if (!pin.verifiedUpstreamPin) {
        expect(isOptInFaceDetectorPinVerified(id as keyof typeof OPT_IN_FACE_DETECTOR_PINS)).toBe(
          false,
        );
        expect(() =>
          assertOptInFaceDetectorPinDownloadAllowed(id as keyof typeof OPT_IN_FACE_DETECTOR_PINS),
        ).toThrow(/verifiedUpstreamPin=false/i);
      }
    }
  });

  it("refuses empty, relative, UNC, extended-device, remote URI, traversal, control-char, non-.onnx, directory, and symlink BYO paths", async () => {
    const root = await makeTempDir("astra-byo-onnx-");
    const allowedDir = join(root, "models");
    const outsideDir = join(root, "outside");
    await mkdir(allowedDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const realModel = join(allowedDir, "detector.onnx");
    const outsideModel = join(outsideDir, "outside.onnx");
    await writeFile(realModel, Buffer.from("synthetic-onnx-bytes-0001"));
    await writeFile(outsideModel, Buffer.from("outside-onnx-bytes-0002"));

    // Symlink file inside allowedDir pointing to real file
    const linkFile = join(allowedDir, "link.onnx");
    await symlink(realModel, linkFile);

    // Symlink ancestor directory inside allowedDir pointing outside
    const linkDir = join(allowedDir, "sublink");
    await symlink(outsideDir, linkDir);

    // Non-ONNX & empty files
    const txtFile = join(allowedDir, "model.bin");
    await writeFile(txtFile, Buffer.from("not-onnx"));
    const emptyFile = join(allowedDir, "empty.onnx");
    await writeFile(emptyFile, Buffer.alloc(0));

    expect((await validateByoFaceDetectorOnnxPath("")).ok).toBe(false);
    expect((await validateByoFaceDetectorOnnxPath("relative/detector.onnx")).ok).toBe(false);
    expect((await validateByoFaceDetectorOnnxPath("\\\\server\\share\\detector.onnx")).ok).toBe(
      false,
    );
    expect((await validateByoFaceDetectorOnnxPath("//server/share/detector.onnx")).ok).toBe(false);
    expect((await validateByoFaceDetectorOnnxPath("\\\\?\\C:\\models\\detector.onnx")).ok).toBe(
      false,
    );
    expect((await validateByoFaceDetectorOnnxPath("file:///tmp/detector.onnx")).ok).toBe(false);
    expect((await validateByoFaceDetectorOnnxPath("https://evil.example/detector.onnx")).ok).toBe(
      false,
    );
    expect((await validateByoFaceDetectorOnnxPath(`${allowedDir}/../outside/outside.onnx`)).ok).toBe(
      false,
    );
    expect((await validateByoFaceDetectorOnnxPath(`${realModel}\0.onnx`)).ok).toBe(false);
    expect((await validateByoFaceDetectorOnnxPath(txtFile)).ok).toBe(false);
    expect((await validateByoFaceDetectorOnnxPath(allowedDir)).ok).toBe(false);
    expect((await validateByoFaceDetectorOnnxPath(emptyFile)).ok).toBe(false);

    const fileLinkRes = await validateByoFaceDetectorOnnxPath(linkFile, { allowedRoot: allowedDir });
    expect(fileLinkRes.ok).toBe(false);
    if (!fileLinkRes.ok) expect(fileLinkRes.code).toBe("symlink-disallowed");

    const ancestorLinkRes = await validateByoFaceDetectorOnnxPath(
      join(linkDir, "outside.onnx"),
      { allowedRoot: allowedDir },
    );
    expect(ancestorLinkRes.ok).toBe(false);
    if (!ancestorLinkRes.ok) expect(ancestorLinkRes.code).toBe("symlink-disallowed");

    const outsideRes = await validateByoFaceDetectorOnnxPath(outsideModel, {
      allowedRoot: allowedDir,
    });
    expect(outsideRes.ok).toBe(false);
    if (!outsideRes.ok) expect(outsideRes.code).toBe("outside-allowed-root");
  });

  it("loads verified BYO local ONNX bytes only with explicit consent and matching SHA-256, refusing unverified placeholder digests and mismatches", async () => {
    const root = await makeTempDir("astra-byo-onnx-load-");
    const modelPath = join(root, "ultraface-local.onnx");
    const payload = Buffer.from("ONNX-BYO-LOCAL-MODEL-WEIGHTS-V1-0123456789abcdef");
    await writeFile(modelPath, payload);
    const actualSha = createHash("sha256").update(payload).digest("hex");

    // 1. Consent required
    const noConsent = await loadVerifiedByoFaceDetectorOnnx({
      path: modelPath,
      expectedSha256: actualSha,
      consentGranted: false,
      allowedRoot: root,
    });
    expect(noConsent.ok).toBe(false);
    if (!noConsent.ok) expect(noConsent.code).toBe("consent-required");

    // 2. Placeholder unverified catalog digest explicitly refused
    const placeholderSha = OPT_IN_FACE_DETECTOR_PINS["blazeface-short-range"].file.sha256;
    const placeholderAttempt = await loadVerifiedByoFaceDetectorOnnx({
      path: modelPath,
      expectedSha256: placeholderSha,
      consentGranted: true,
      allowedRoot: root,
    });
    expect(placeholderAttempt.ok).toBe(false);
    if (!placeholderAttempt.ok) expect(placeholderAttempt.code).toBe("unverified-placeholder-pin");

    // 3. Mismatched SHA-256 refused
    const badSha = await loadVerifiedByoFaceDetectorOnnx({
      path: modelPath,
      expectedSha256: "0".repeat(64),
      consentGranted: true,
      allowedRoot: root,
    });
    expect(badSha.ok).toBe(false);
    if (!badSha.ok) expect(badSha.code).toBe("sha256-mismatch");

    // 4. Oversized file refused
    const tooBig = await loadVerifiedByoFaceDetectorOnnx({
      path: modelPath,
      expectedSha256: actualSha,
      consentGranted: true,
      allowedRoot: root,
      maxBytes: 10,
    });
    expect(tooBig.ok).toBe(false);
    if (!tooBig.ok) expect(tooBig.code).toBe("invalid-size");

    // 5. Valid consented BYO local ONNX with matching SHA-256 succeeds
    const okRes = await loadVerifiedByoFaceDetectorOnnx({
      path: modelPath,
      expectedSha256: actualSha.toUpperCase(),
      consentGranted: true,
      allowedRoot: root,
    });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.sha256).toBe(actualSha);
      expect(okRes.byteLength).toBe(payload.byteLength);
      expect(Buffer.from(okRes.bytes).equals(payload)).toBe(true);
    }
  });
});
