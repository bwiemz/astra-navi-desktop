import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkBootstrapStatus, ocrDownloads, runBootstrapTask } from "../src/core/bootstrap.ts";
import { isWellFormedPin } from "../src/core/pinnedDigest.ts";
import {
  runCleanups,
  serveFiles,
  sha256Hex,
  tempDirFor,
  type Cleanups,
} from "./helpers/pinnedFiles.ts";

/**
 * `npm run setup-ocr` (and Settings' OCR helper) installs the three OCR files only when each
 * matches the digest pinned for it. Custom downloads come from a server on 127.0.0.1; the
 * default addresses are never fetched (a stand-in `fetchBytes` answers for them).
 */

const COMMIT_PINNED = /\/resolve\/[a-f0-9]{40}\//;

const cleanups: Cleanups = [];
afterEach(() => runCleanups(cleanups));
const tempDir = (prefix: string) => tempDirFor(cleanups, prefix);

function bootstrapDirs(root: string) {
  return {
    platform: "linux" as const,
    home: join(root, "home"),
    xdgDataHome: join(root, "home", ".local", "share"),
    xdgConfigHome: join(root, "home", ".config"),
    dataRoot: join(root, "data"),
    modelsRoot: join(root, "models"),
    appRoot: root,
  };
}

describe("OCR setup installs only files that match their pinned digest", () => {
  it("pins each default OCR file to a publisher commit and its digest", () => {
    for (const file of ocrDownloads({})) {
      expect(file.url, file.name).toMatch(COMMIT_PINNED);
      expect(isWellFormedPin(file.pin), file.name).toBe(true);
    }
    // The dictionary is a plain git file: Hugging Face lists only its git blob id.
    expect(ocrDownloads({}).find((f) => f.name === "dict.txt")?.pin).toEqual({
      gitBlobSha1: "7bf3f5fad8abead63f0c271d871bb3961b984cdd",
    });
  });

  it("installs nothing when a default OCR download does not match the digest pinned for it", async () => {
    const root = await tempDir("astra-pin-ocr-default-");
    const fetched: string[] = [];
    const fetchBytes = vi.fn(async (url: string) => {
      fetched.push(url);
      return Buffer.from(`not the pinned file: ${url}`);
    });

    await expect(
      runBootstrapTask("ocr", { ...bootstrapDirs(root), fetchBytes, env: {} }),
    ).rejects.toThrow(
      /^The OCR download det\.onnx does not match the SHA-256 61824840edf6e74581898930b8091b1b2318f4b2705a2e8a40ad3de7ac480133 its publisher lists \(got [a-f0-9]{64}\)\. It was not used\.$/,
    );
    expect(fetched).toEqual([
      "https://huggingface.co/monkt/paddleocr-onnx/resolve/7b02d0a30a07ba2b92ad1ff5a8941ae2c633de65/detection/v5/det.onnx",
    ]);
    expect(existsSync(join(root, "models", "ocr"))).toBe(false);
  });

  it("refuses a custom OCR download address that comes without a SHA-256, before fetching anything", async () => {
    const root = await tempDir("astra-pin-ocr-nosha-");
    const fetchBytes = vi.fn(async () => Buffer.from("x"));
    await expect(
      runBootstrapTask("ocr", {
        ...bootstrapDirs(root),
        fetchBytes,
        env: { ASTRA_NAVI_OCR_REC_URL: "http://127.0.0.1:9/rec.onnx" },
      }),
    ).rejects.toThrow(
      /^OCR setup refused: a custom download address was set for rec\.onnx without a SHA-256/,
    );
    expect(fetchBytes).not.toHaveBeenCalled();
    expect(existsSync(join(root, "models", "ocr"))).toBe(false);
  });

  it("downloads custom OCR files over HTTP and installs them only when every one matches its SHA-256", async () => {
    const det = randomBytes(3000);
    const rec = randomBytes(2000);
    const dict = Buffer.from("a\nb\nc\n");
    const server = await serveFiles(cleanups, {
      "/det.onnx": det,
      "/rec.onnx": rec,
      "/dict.txt": dict,
    });
    const overrides = {
      ASTRA_NAVI_OCR_DET_URL: `${server.base}/det.onnx`,
      ASTRA_NAVI_OCR_DET_SHA256: sha256Hex(det),
      ASTRA_NAVI_OCR_REC_URL: `${server.base}/rec.onnx`,
      ASTRA_NAVI_OCR_REC_SHA256: sha256Hex(rec),
      ASTRA_NAVI_OCR_DICT_URL: `${server.base}/dict.txt`,
      ASTRA_NAVI_OCR_DICT_SHA256: sha256Hex(dict),
    };

    const bad = await tempDir("astra-pin-ocr-bad-");
    await expect(
      runBootstrapTask("ocr", {
        ...bootstrapDirs(bad),
        env: { ...overrides, ASTRA_NAVI_OCR_DICT_SHA256: sha256Hex(Buffer.from("other")) },
      }),
    ).rejects.toThrow(/^The OCR download dict\.txt does not match the SHA-256/);
    // det.onnx and rec.onnx matched, but none is installed when one does not.
    expect(existsSync(join(bad, "models", "ocr"))).toBe(false);

    const good = await tempDir("astra-pin-ocr-good-");
    await runBootstrapTask("ocr", { ...bootstrapDirs(good), env: overrides });
    expect((await readFile(join(good, "models", "ocr", "det.onnx"))).equals(det)).toBe(true);
    expect((await readFile(join(good, "models", "ocr", "rec.onnx"))).equals(rec)).toBe(true);
    expect((await readFile(join(good, "models", "ocr", "dict.txt"))).equals(dict)).toBe(true);
    expect((await checkBootstrapStatus(bootstrapDirs(good))).ocr.ready).toBe(true);
    expect(server.credentials).toEqual([]);
  });
});
