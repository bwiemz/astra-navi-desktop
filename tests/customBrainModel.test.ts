import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import {
  createConfigStoreCustomBrainAdapter,
  CustomBrainChecksumError,
  CustomBrainModelManager,
  parseHuggingFaceGgufSource,
  parseSplitGgufFileName,
  safeHuggingFaceFetch,
  validateEnterpriseEndpointUrl,
  type DnsLookupFn,
} from "../src/core/customBrainModel.ts";
import { resolveBrain, ROLLING_MODEL_CATALOG } from "../src/core/models.ts";
import { GIB } from "../src/core/resourceGovernor.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const PUBLIC_DNS: DnsLookupFn = async () => [{ address: "18.155.10.20", family: 4 }];

function ggufBytes(label: string, padBytes = 64): Buffer {
  return Buffer.concat([Buffer.from("GGUF", "ascii"), Buffer.from(label, "utf8"), Buffer.alloc(padBytes, 0x42)]);
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

describe("CustomBrainModelManager URL parsing, split-GGUF expansion & SSRF protection", () => {
  it("parses hf:// and https://huggingface.co / hf.co URLs and expands multi-part split GGUFs", () => {
    const single = parseHuggingFaceGgufSource("hf://unsloth/MiniMax-M1-GGUF/MiniMax-M1-Q4_K_M.gguf");
    expect(single.repoId).toBe("unsloth/MiniMax-M1-GGUF");
    expect(single.revision).toBe("main");
    expect(single.primaryUrl).toBe(
      "https://huggingface.co/unsloth/MiniMax-M1-GGUF/resolve/main/MiniMax-M1-Q4_K_M.gguf",
    );
    expect(single.split.isSplit).toBe(false);
    expect(single.shards).toHaveLength(1);

    const pinned = parseHuggingFaceGgufSource(
      "hf://amazon/Ergo-120B-GGUF@abcdef123456/Q4_K_M/Amazon-Ergo-Q4_K_M-00003-of-00004.gguf",
    );
    expect(pinned.revision).toBe("abcdef123456");
    expect(pinned.split.isSplit).toBe(true);
    expect(pinned.split.shardCount).toBe(4);
    expect(pinned.primaryFileName).toBe("Amazon-Ergo-Q4_K_M-00001-of-00004.gguf");
    expect(pinned.shards.map((s) => s.fileName)).toEqual([
      "Amazon-Ergo-Q4_K_M-00001-of-00004.gguf",
      "Amazon-Ergo-Q4_K_M-00002-of-00004.gguf",
      "Amazon-Ergo-Q4_K_M-00003-of-00004.gguf",
      "Amazon-Ergo-Q4_K_M-00004-of-00004.gguf",
    ]);

    const blobUrl = parseHuggingFaceGgufSource(
      "https://hf.co/Qwen/Qwen3-235B-GGUF/blob/main/Qwen3-235B-Q4_K_M.gguf?download=true",
    );
    expect(blobUrl.primaryUrl).toBe(
      "https://huggingface.co/Qwen/Qwen3-235B-GGUF/resolve/main/Qwen3-235B-Q4_K_M.gguf",
    );
  });

  it("rejects non-HF hosts, non-HTTPS schemes, credentials, path traversal, and invalid split counts", () => {
    const badInputs = [
      "http://huggingface.co/org/repo/resolve/main/model.gguf",
      "https://evil.example/org/repo/resolve/main/model.gguf",
      "https://huggingface.co.evil.example/org/repo/resolve/main/model.gguf",
      "https://127.0.0.1/org/repo/resolve/main/model.gguf",
      "https://169.254.169.254/latest/meta-data/model.gguf",
      "https://user:pass@huggingface.co/org/repo/resolve/main/model.gguf",
      "https://huggingface.co:8443/org/repo/resolve/main/model.gguf",
      "https://huggingface.co/org/repo/resolve/main/../../etc/passwd.gguf",
      "https://huggingface.co/org/repo/resolve/main/%2e%2e/secret.gguf",
      "hf://org/repo/../escape.gguf",
      "hf://org/repo/not-a-gguf.bin",
      "https://huggingface.co/org/repo/resolve/main/model.gguf?token=secret",
      "file:///tmp/model.gguf",
    ];
    for (const bad of badInputs) {
      expect(() => parseHuggingFaceGgufSource(bad), bad).toThrow();
    }
    expect(() => parseSplitGgufFileName("bad-00005-of-00004.gguf")).toThrow();
    expect(() => parseSplitGgufFileName("bad-00001-of-00099.gguf")).toThrow();
    expect(() => parseSplitGgufFileName("../evil.gguf")).toThrow();
  });

  it("blocks SSRF redirects to non-HF hosts, HTTP downgrades, and private/metadata DNS answers", async () => {
    // 1. Redirect to non-HF host blocked
    const evilRedirectFetch = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://attacker.example/weights.gguf" },
      })) as unknown as typeof fetch;
    await expect(
      safeHuggingFaceFetch("https://huggingface.co/o/r/resolve/main/m.gguf", {
        method: "GET",
        fetchImpl: evilRedirectFetch,
        dnsLookup: PUBLIC_DNS,
      }),
    ).rejects.toThrow(/allowlist/i);

    // 2. Redirect to HTTP downgrade blocked
    const httpDowngradeFetch = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: "http://cdn-lfs.huggingface.co/blob" },
      })) as unknown as typeof fetch;
    await expect(
      safeHuggingFaceFetch("https://huggingface.co/o/r/resolve/main/m.gguf", {
        method: "GET",
        fetchImpl: httpDowngradeFetch,
        dnsLookup: PUBLIC_DNS,
      }),
    ).rejects.toThrow(/non-HTTPS/i);

    // 3. DNS resolving to private / loopback / metadata IPs blocked
    for (const ip of ["127.0.0.1", "10.0.0.5", "192.168.1.10", "169.254.169.254", "::1"]) {
      await expect(
        safeHuggingFaceFetch("https://huggingface.co/o/r/resolve/main/m.gguf", {
          method: "HEAD",
          fetchImpl: (async () => new Response(null, { status: 200 })) as unknown as typeof fetch,
          dnsLookup: async () => [{ address: ip, family: ip.includes(":") ? 6 : 4 }],
        }),
      ).rejects.toThrow(/non-public IP|SSRF/i);
    }

    // 4. Legitimate HF -> *.xethub.hf.co redirect succeeds and strips Authorization/Cookie
    const seenHeaders: Record<string, string>[] = [];
    const okFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenHeaders.push((init?.headers as Record<string, string>) ?? {});
      if (url.startsWith("https://huggingface.co/")) {
        return new Response(null, {
          status: 302,
          headers: {
            location: "https://cas-bridge.xethub.hf.co/blobs/abc",
            "x-linked-size": "1234",
            "x-linked-etag": `"${"a".repeat(64)}"`,
          },
        });
      }
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;

    const ok = await safeHuggingFaceFetch("https://huggingface.co/o/r/resolve/main/m.gguf", {
      method: "GET",
      headers: { Authorization: "Bearer leak", Cookie: "sid=leak", Range: "bytes=0-" },
      fetchImpl: okFetch,
      dnsLookup: PUBLIC_DNS,
    });
    expect(ok.linkedSizeBytes).toBe(1234);
    expect(ok.linkedLfsSha256).toBe("a".repeat(64));
    expect(seenHeaders[0]?.["Authorization"]).toBeUndefined();
    expect(seenHeaders[0]?.["Cookie"]).toBeUndefined();
    expect(seenHeaders[0]?.["Range"]).toBe("bytes=0-");
  });
});

describe("CustomBrainModelManager preflight, resumable multi-part import, local bind & sealed config", () => {
  it("inspects large enterprise split GGUF with hardware fit warnings and zero downloads, and refuses import without explicit consent", async () => {
    const dir = await makeTempDir("astra-custom-preflight-");
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();

    const shardBytes = 25 * GIB; // 4 shards = 100 GiB enterprise model
    const fakeLfs = "f".repeat(64);
    const fetchImpl = (async () =>
      new Response(null, {
        status: 302,
        headers: {
          location: "https://cdn-lfs.huggingface.co/shard",
          "x-linked-size": String(shardBytes),
          "x-linked-etag": `"${fakeLfs}"`,
        },
      })) as unknown as typeof fetch;

    const mgr = new CustomBrainModelManager({
      modelsDir: join(dir, "models"),
      config: createConfigStoreCustomBrainAdapter(config),
      hardwareProfile: () => ({
        gpuName: "RTX 4080 16GB",
        totalVramBytes: 16 * GIB,
        freeVramBytes: 15 * GIB,
        systemRamBytes: 32 * GIB,
        cpuThreads: 16,
        activeGameOrRender: false,
      }),
      fetchImpl,
      dnsLookup: PUBLIC_DNS,
    });

    // Zero network calls on list()
    expect(mgr.list()).toEqual({ activeCustomBrainId: null, models: [] });

    const report = await mgr.inspectHf({
      source: "hf://amazon/Ergo-160B-GGUF/Amazon-Ergo-Q4_K_M-00001-of-00004.gguf",
    });
    expect(report.shardCount).toBe(4);
    expect(report.totalSizeBytes).toBe(100 * GIB);
    expect(report.requiresUserConsent).toBe(true);
    expect(report.hardwareFit.status).toBe("exceeds-hardware");
    expect(report.hardwareFit.requiresEnterpriseHardware).toBe(true);
    expect(report.hasExpectedDigests).toBe(true);
    expect(report.warnings.some((w) => /Enterprise hardware required/i.test(w))).toBe(true);

    // Refuses import without userConsented: true
    await expect(
      mgr.importHf({
        source: "hf://amazon/Ergo-160B-GGUF/Amazon-Ergo-Q4_K_M-00001-of-00004.gguf",
        userConsented: false,
      }),
    ).rejects.toThrow(/Explicit user consent/i);
  });

  it("downloads multi-part split GGUFs with HTTP 206 resume, LFS/user SHA-256 verification, checksum tamper cleanup, and sealed config persistence", async () => {
    const dir = await makeTempDir("astra-custom-split-");
    const modelsDir = join(dir, "models");
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();

    const shard1 = ggufBytes("part1-weights", 128);
    const shard2 = Buffer.concat([Buffer.from("PART2-DATA", "utf8"), Buffer.alloc(96, 0x55)]);
    const sha1 = sha256Hex(shard1);
    const sha2 = sha256Hex(shard2);
    const payloads: Record<string, { buf: Buffer; sha: string }> = {
      "MiniMax-Q4_K_M-00001-of-00002.gguf": { buf: shard1, sha: sha1 },
      "MiniMax-Q4_K_M-00002-of-00002.gguf": { buf: shard2, sha: sha2 },
    };

    const rangesSeen: (string | null)[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const fname = url.split("/").pop() ?? "";
      const item = payloads[fname];
      if (!item) return new Response(null, { status: 404 });
      if ((init?.method ?? "GET").toUpperCase() === "HEAD") {
        return new Response(null, {
          status: 302,
          headers: {
            location: `https://cdn-lfs.huggingface.co/blobs/${fname}`,
            "x-linked-size": String(item.buf.length),
            "x-linked-etag": `"${item.sha}"`,
          },
        });
      }
      const headers = (init?.headers as Record<string, string> | undefined) ?? {};
      const range = headers["Range"] ?? null;
      rangesSeen.push(range);
      const offset = Number(/^bytes=(\d+)-$/.exec(range ?? "")?.[1] ?? 0);
      if (offset > 0 && offset < item.buf.length) {
        const slice = item.buf.subarray(offset);
        return new Response(new Uint8Array(slice), {
          status: 206,
          headers: {
            "content-length": String(slice.length),
            "content-range": `bytes ${offset}-${item.buf.length - 1}/${item.buf.length}`,
          },
        });
      }
      return new Response(new Uint8Array(item.buf), {
        status: 200,
        headers: {
          "content-length": String(item.buf.length),
          "x-linked-etag": `"${item.sha}"`,
        },
      });
    }) as unknown as typeof fetch;

    const mgr = new CustomBrainModelManager({
      modelsDir,
      config: createConfigStoreCustomBrainAdapter(config),
      fetchImpl,
      dnsLookup: PUBLIC_DNS,
    });

    // Seed partial `.part` file for shard 1 to verify HTTP 206 resumable append!
    const customDir = join(modelsDir, "custom", "minimax-q4_k_m");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(customDir, { recursive: true });
    await writeFile(join(customDir, "MiniMax-Q4_K_M-00001-of-00002.gguf.part"), shard1.subarray(0, 32));

    const catalogBefore = JSON.stringify(ROLLING_MODEL_CATALOG);
    const entry = await mgr.importHf({
      source: "hf://MiniMaxAI/MiniMax-GGUF/MiniMax-Q4_K_M-00001-of-00002.gguf",
      userConsented: true,
      expectedSha256: sha1,
      activate: true,
      skipDiskCheck: true,
    });

    expect(rangesSeen[0]).toBe("bytes=32-");
    expect(entry.id).toBe("minimax-q4_k_m");
    expect(entry.shardCount).toBe(2);
    expect(entry.sizeBytes).toBe(shard1.length + shard2.length);
    expect(entry.sha256).toBe(sha1);
    expect(entry.shardSha256s).toEqual([sha1, sha2]);
    expect(entry.userVerifiedSha256).toBe(true);
    expect(entry.localPath).toBeTruthy();
    expect(existsSync(entry.localPath ?? "")).toBe(true);
    expect(existsSync(join(customDir, "MiniMax-Q4_K_M-00002-of-00002.gguf"))).toBe(true);
    expect(existsSync(join(customDir, "MiniMax-Q4_K_M-00001-of-00002.gguf.part"))).toBe(false);

    // Persisted in config & resolvable via `resolveBrain("custom:<id>")`
    expect(config.value.customBrain.activeCustomBrainId).toBe("minimax-q4_k_m");
    const resolved = resolveBrain(
      "custom:minimax-q4_k_m",
      modelsDir,
      null,
      config.value.customBrain.models,
    );
    expect(resolved.path).toBe(entry.localPath);
    expect(resolved.download).toBeNull();

    // Zero mutation of ROLLING_MODEL_CATALOG
    expect(JSON.stringify(ROLLING_MODEL_CATALOG)).toBe(catalogBefore);

    // Checksum mismatch removes `.part` and throws CustomBrainChecksumError
    await expect(
      mgr.importHf({
        source: "hf://MiniMaxAI/MiniMax-GGUF/MiniMax-Q4_K_M-00001-of-00002.gguf",
        id: "tampered-test",
        userConsented: true,
        expectedSha256: "0".repeat(64),
        skipDiskCheck: true,
      }),
    ).rejects.toThrow(CustomBrainChecksumError);
    expect(
      existsSync(join(modelsDir, "custom", "tampered-test", "MiniMax-Q4_K_M-00001-of-00002.gguf.part")),
    ).toBe(false);

    // Remove with deleteFiles cleans managed directory cleanly
    const removed = await mgr.remove("minimax-q4_k_m", { deleteFiles: true });
    expect(removed).toEqual({ removed: true, deletedFiles: true });
    expect(existsSync(customDir)).toBe(false);
    expect(config.value.customBrain.activeCustomBrainId).toBeNull();
  });

  it("binds local GGUF via openNoFollow (refusing symlinks & non-GGUF) and validates enterprise LAN/HTTPS endpoints", async () => {
    const dir = await makeTempDir("astra-custom-local-");
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();

    const mgr = new CustomBrainModelManager({
      modelsDir: join(dir, "models"),
      config: createConfigStoreCustomBrainAdapter(config),
    });

    const realFile = join(dir, "MyCustom-70B-Q4_K_M.gguf");
    const data = ggufBytes("local-70b", 64);
    await writeFile(realFile, data);

    // Symlink at local path must be refused via openNoFollow!
    const linkFile = join(dir, "Symlink-70B.gguf");
    await symlink(realFile, linkFile);
    await expect(mgr.bindLocalGguf({ filePath: linkFile })).rejects.toThrow(/ELOOP|Refused/i);

    // Non-GGUF magic header refused
    const badFile = join(dir, "Fake-Model.gguf");
    await writeFile(badFile, Buffer.from("NOT_A_GGUF_FILE"));
    await expect(mgr.bindLocalGguf({ filePath: badFile })).rejects.toThrow(/GGUF magic/i);

    // Valid local file binds & records SHA-256
    const bound = await mgr.bindLocalGguf({
      filePath: realFile,
      expectedSha256: sha256Hex(data),
      activate: true,
    });
    expect(bound.kind).toBe("local-gguf");
    expect(bound.sha256).toBe(sha256Hex(data));
    expect(bound.userVerifiedSha256).toBe(true);

    // Removing a local-gguf entry NEVER deletes user's external file on disk!
    await mgr.remove(bound.id, { deleteFiles: true });
    expect(existsSync(realFile)).toBe(true);
    expect((await readFile(realFile)).equals(data)).toBe(true);

    // Enterprise endpoint validation
    expect(validateEnterpriseEndpointUrl("http://192.168.1.50:8080/v1").ok).toBe(true);
    expect(validateEnterpriseEndpointUrl("http://dgx-box.tailnet.ts.net:8000/v1").ok).toBe(true);
    expect(validateEnterpriseEndpointUrl("https://llm.corp.example/v1").ok).toBe(true);
    expect(validateEnterpriseEndpointUrl("http://public.example.com/v1").ok).toBe(false);
    expect(validateEnterpriseEndpointUrl("http://169.254.169.254/v1").ok).toBe(false);
    expect(validateEnterpriseEndpointUrl("http://user:pass@192.168.1.50:8080/v1").ok).toBe(false);

    const lan = await mgr.bindEnterpriseEndpoint({
      baseUrl: "http://192.168.1.50:8080/v1",
      modelId: "amazon-ergo-160b",
      activate: true,
    });
    expect(lan.kind).toBe("enterprise-openai");
    expect(lan.baseUrl).toBe("http://192.168.1.50:8080/v1");
    expect(mgr.list().activeCustomBrainId).toBe(lan.id);
  });
});
