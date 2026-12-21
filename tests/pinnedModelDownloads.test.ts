import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { downloadModelResumable } from "../src/core/modelBundle.ts";
import {
  BRAIN_MODELS,
  listCatalogDownloadAssets,
  MOE_WORKSTATION_MODELS,
  ROLLING_MODEL_CATALOG,
  VISION_SIDECAR_MODELS,
} from "../src/core/models.ts";
import {
  digestOfFile,
  ensureFileMatchesPin,
  PinnedDigestMismatchError,
  verifiedMarkerPath,
} from "../src/core/pinnedDigest.ts";
import {
  gitBlobSha1Hex,
  runCleanups,
  serveFiles,
  sha256Hex,
  tempDirFor,
  type Cleanups,
} from "./helpers/pinnedFiles.ts";

/**
 * Every catalog model file (brains, MoE, vision model and projector) is pinned to a commit of
 * its publisher's repository and to the SHA-256 the publisher lists for it, and is used only
 * when its bytes match. Downloads here come from a server on 127.0.0.1 serving known bytes;
 * nothing reaches Hugging Face, and no test writes outside its own temporary folder.
 */

const HEX64 = /^[a-f0-9]{64}$/;
const COMMIT_PINNED =
  /^https:\/\/huggingface\.co\/[^/]+\/[^/]+\/resolve\/[a-f0-9]{40}\/(?:[^/]+\/)*[^/]+$/;

const cleanups: Cleanups = [];
afterEach(() => runCleanups(cleanups));
const tempDir = (prefix: string) => tempDirFor(cleanups, prefix);
const serve = (files: Record<string, Buffer>, stall?: readonly string[]) =>
  serveFiles(cleanups, files, stall);

describe("pinned digests for the catalog model files", () => {
  it("pins every catalog model file (brains, MoE, vision model and projector) to a publisher commit and a SHA-256", () => {
    const assets = listCatalogDownloadAssets();
    const names = new Set(assets.map((a) => a.fileName));
    for (const model of Object.values(BRAIN_MODELS)) expect(names).toContain(model.fileName);
    for (const model of Object.values(MOE_WORKSTATION_MODELS)) {
      expect(names).toContain(model.fileName);
    }
    for (const vis of Object.values(VISION_SIDECAR_MODELS)) {
      expect(names).toContain(vis.modelFileName);
      expect(names).toContain(vis.mmproj.fileName);
    }
    for (const asset of assets) {
      expect(asset.url, asset.fileName).toMatch(COMMIT_PINNED);
      expect(asset.sha256, asset.fileName).toMatch(HEX64);
    }
    // A file listed twice (one GGUF in two presets) carries one digest everywhere.
    const shaByUrl = new Map<string, string>();
    const everyEntry = [
      ...Object.values(BRAIN_MODELS),
      ...Object.values(MOE_WORKSTATION_MODELS),
      ...ROLLING_MODEL_CATALOG.map((entry) => entry.model),
    ];
    for (const model of everyEntry) {
      const files: [string, string][] = [[model.url, model.sha256]];
      if (model.mmproj) files.push([model.mmproj.url, model.mmproj.sha256]);
      for (const [url, sha] of files) {
        expect(sha).toMatch(HEX64);
        expect(shaByUrl.get(url) ?? sha).toBe(sha);
        shaByUrl.set(url, sha);
      }
    }
  });

  it("checks small plain-git files against the git blob id exactly as git computes it", async () => {
    const dir = await tempDir("astra-pin-blob-");
    const path = join(dir, "dict.txt");
    const bytes = Buffer.from("a\nb\nc\né\n");
    await writeFile(path, bytes);
    const fromGit = execFileSync("git", ["hash-object", path], { encoding: "utf8" }).trim();
    expect(await digestOfFile(path, { gitBlobSha1: fromGit })).toBe(fromGit);
    expect(gitBlobSha1Hex(bytes)).toBe(fromGit);
  });
});

describe("downloadModelResumable checks the pinned SHA-256 before a model is used", () => {
  it("refuses a model download with no pinned SHA-256 before asking the server for anything", async () => {
    const payload = randomBytes(4096);
    const server = await serve({ "/m.gguf": payload });
    const dir = await tempDir("astra-pin-nopin-");
    await expect(
      downloadModelResumable({
        url: `${server.base}/m.gguf`,
        destPath: join(dir, "m.gguf"),
        expectedSha256: "",
        skipDiskCheck: true,
      }),
    ).rejects.toThrow(/Refusing to download m\.gguf: it has no pinned SHA-256/);
    expect(server.requests).toHaveLength(0);
    expect(existsSync(join(dir, "m.gguf"))).toBe(false);
  });

  it("resumes a stopped download from its .part file and keeps the file only once the whole of it matches its pin", async () => {
    const payload = randomBytes(200_000);
    const server = await serve({ "/m.gguf": payload });
    const dir = await tempDir("astra-pin-resume-");
    const dest = join(dir, "m.gguf");
    await writeFile(`${dest}.part`, payload.subarray(0, 80_000));

    const result = await downloadModelResumable({
      url: `${server.base}/m.gguf`,
      destPath: dest,
      expectedSizeBytes: payload.length,
      expectedSha256: sha256Hex(payload),
      cleanupPartialOnAbort: false,
    });

    expect(server.requests).toEqual([{ path: "/m.gguf", range: "bytes=80000-" }]);
    expect(server.credentials).toEqual([]);
    expect(result.resumed).toBe(true);
    expect((await readFile(dest)).equals(payload)).toBe(true);
    expect(existsSync(`${dest}.part`)).toBe(false);
    expect(existsSync(verifiedMarkerPath(dest))).toBe(true);
  });

  it("deletes a resumed download whose bytes do not match its pin, and says so", async () => {
    const payload = randomBytes(200_000);
    const server = await serve({ "/m.gguf": payload });
    const dir = await tempDir("astra-pin-badresume-");
    const dest = join(dir, "m.gguf");
    // What an earlier run left behind is not the start of the pinned file.
    await writeFile(`${dest}.part`, randomBytes(80_000));
    const pin = sha256Hex(payload);

    const failure = downloadModelResumable({
      url: `${server.base}/m.gguf`,
      destPath: dest,
      expectedSizeBytes: payload.length,
      expectedSha256: pin,
      cleanupPartialOnAbort: false,
    });

    await expect(failure).rejects.toThrow(PinnedDigestMismatchError);
    await expect(failure).rejects.toThrow(
      new RegExp(
        `^The download of m\\.gguf does not match the SHA-256 ${pin} its publisher lists ` +
          "\\(got [a-f0-9]{64}\\)\\. The file was removed; download it again\\.$",
      ),
    );
    expect(server.requests[0]?.range).toBe("bytes=80000-");
    expect(existsSync(dest)).toBe(false);
    expect(existsSync(`${dest}.part`)).toBe(false);
  });

  it("checks a finished .part the server has nothing more of (HTTP 416) before using it", async () => {
    const payload = randomBytes(100_000);
    const server = await serve({ "/m.gguf": payload });
    const dir = await tempDir("astra-pin-416-");
    const dest = join(dir, "m.gguf");
    const options = {
      url: `${server.base}/m.gguf`,
      destPath: dest,
      expectedSizeBytes: payload.length,
      expectedSha256: sha256Hex(payload),
      cleanupPartialOnAbort: false,
    };

    await writeFile(`${dest}.part`, randomBytes(payload.length));
    await expect(downloadModelResumable(options)).rejects.toThrow(/does not match the SHA-256/);
    expect(existsSync(`${dest}.part`)).toBe(false);
    expect(existsSync(dest)).toBe(false);

    await writeFile(`${dest}.part`, payload);
    await expect(downloadModelResumable(options)).resolves.toMatchObject({ resumed: true });
    expect((await readFile(dest)).equals(payload)).toBe(true);
    expect(server.requests.map((r) => r.range)).toEqual(["bytes=100000-", "bytes=100000-"]);
  });

  it("keeps the .part file of a download stopped part way, so it can resume", async () => {
    const payload = randomBytes(300_000);
    const server = await serve({ "/m.gguf": payload }, ["/m.gguf"]);
    const dir = await tempDir("astra-pin-abort-");
    const dest = join(dir, "m.gguf");
    const controller = new AbortController();

    await expect(
      downloadModelResumable({
        url: `${server.base}/m.gguf`,
        destPath: dest,
        expectedSizeBytes: payload.length,
        expectedSha256: sha256Hex(payload),
        cleanupPartialOnAbort: false,
        signal: controller.signal,
        onProgress: ({ received }) => {
          if (received > 0) controller.abort();
        },
      }),
    ).rejects.toThrow();

    expect(existsSync(`${dest}.part`)).toBe(true);
    expect(existsSync(dest)).toBe(false);
  });

  it("checks a model file already on disk once before it is used, and removes one that does not match", async () => {
    const dir = await tempDir("astra-pin-ondisk-");
    const good = join(dir, "good.gguf");
    const bad = join(dir, "bad.gguf");
    const payload = randomBytes(50_000);
    const pin = { sha256: sha256Hex(payload) };
    await writeFile(good, payload);
    await writeFile(bad, randomBytes(50_000));

    await ensureFileMatchesPin(good, pin, "Good model");
    expect(existsSync(verifiedMarkerPath(good))).toBe(true);
    // Unchanged since it was checked: passes again.
    await ensureFileMatchesPin(good, pin, "Good model");

    await expect(ensureFileMatchesPin(bad, pin, "Bad model")).rejects.toThrow(
      /^Bad model does not match the SHA-256 [a-f0-9]{64} its publisher lists \(got [a-f0-9]{64}\)\. The file was removed; download it again\.$/,
    );
    expect(existsSync(bad)).toBe(false);

    // Changed after it was checked (another size): checked again, and removed.
    await writeFile(good, randomBytes(50_001));
    await expect(ensureFileMatchesPin(good, pin, "Good model")).rejects.toThrow(
      PinnedDigestMismatchError,
    );
    expect(existsSync(good)).toBe(false);
    expect(existsSync(verifiedMarkerPath(good))).toBe(false);
  });
});
