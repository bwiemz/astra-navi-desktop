import { describe, expect, it } from "vitest";
import { checkCatalogSizes, checkHubPins, checkPinnedFiles } from "../scripts/check-model-sizes.ts";
import type { HubPinnedRepo } from "../src/core/hubModelPins.ts";

/**
 * `npm run check:model-sizes` compares every pin with the publisher's public metadata. Here the
 * metadata comes from stand-in `fetch` answers shaped like Hugging Face's; nothing is fetched.
 */

describe("npm run check:model-sizes compares the pins with the publisher's metadata", () => {
  it("fails a catalog file whose publisher SHA-256 differs from its pin, or whose address is not pinned to a commit", async () => {
    const listed = "a".repeat(64);
    const fetchImpl = (async () =>
      new Response(null, {
        status: 302,
        headers: {
          location: "https://cas.example/blob",
          "x-linked-size": "1000",
          "x-linked-etag": `"${listed}"`,
        },
      })) as unknown as typeof fetch;
    const asset = {
      label: "m",
      fileName: "m.gguf",
      url: `https://huggingface.co/o/r/resolve/${"1".repeat(40)}/m.gguf`,
      sizeBytes: 1000,
      sha256: listed,
    };

    const check = await checkCatalogSizes(
      [
        asset,
        { ...asset, label: "wrong digest", sha256: "b".repeat(64) },
        { ...asset, label: "branch", url: "https://huggingface.co/o/r/resolve/main/m.gguf" },
      ],
      { fetchImpl, maxAttempts: 1 },
    );

    expect(check.results.map((r) => [r.asset.label, r.ok, r.digestOk, r.remoteDigest])).toEqual([
      ["m", true, true, listed],
      ["wrong digest", true, false, listed],
      ["branch", true, false, listed],
    ]);
  });

  it("checks the OCR pins against X-Linked-ETag and the transformers.js pins against the publisher's file tree", async () => {
    const blob = "c".repeat(40);
    const commit = "2".repeat(40);
    const ocr = await checkPinnedFiles(
      [
        {
          label: "dict",
          url: `https://huggingface.co/o/r/resolve/${commit}/dict.txt`,
          pin: { gitBlobSha1: blob },
        },
        {
          label: "other",
          url: `https://huggingface.co/o/r/resolve/${commit}/x.txt`,
          pin: { gitBlobSha1: "d".repeat(40) },
        },
      ],
      {
        maxAttempts: 1,
        fetchImpl: (async () =>
          new Response(null, {
            status: 200,
            headers: { "x-linked-size": "6", "x-linked-etag": `"${blob}"` },
          })) as unknown as typeof fetch,
      },
    );
    expect(ocr.results.map((r) => r.ok)).toEqual([true, false]);
    expect(ocr.results[1]?.error).toContain(`but the publisher lists ${blob}`);

    const tree = [
      { type: "file", path: "config.json", size: 10, oid: "e".repeat(40) },
      {
        type: "file",
        path: "onnx/model.onnx",
        size: 99,
        oid: "f".repeat(40),
        lfs: { oid: "1".repeat(64), size: 500 },
      },
    ];
    const treeFetch = (async () =>
      new Response(JSON.stringify(tree), { status: 200 })) as unknown as typeof fetch;
    const matching: Record<string, HubPinnedRepo> = {
      "o/r": {
        revision: "3".repeat(40),
        files: {
          "config.json": { size: 10, gitBlobSha1: "e".repeat(40) },
          "onnx/model.onnx": { size: 500, sha256: "1".repeat(64) },
        },
      },
    };
    expect((await checkHubPins(matching, treeFetch)).ok).toBe(true);

    const drifted: Record<string, HubPinnedRepo> = {
      "o/r": {
        revision: "3".repeat(40),
        files: {
          "config.json": { size: 11, gitBlobSha1: "e".repeat(40) },
          "onnx/model.onnx": { size: 500, sha256: "2".repeat(64) },
          "gone.json": { size: 1, gitBlobSha1: "e".repeat(40) },
        },
      },
    };
    const result = await checkHubPins(drifted, treeFetch);
    expect(result.ok).toBe(false);
    expect(result.results[0]?.problems).toHaveLength(3);
  });
});
