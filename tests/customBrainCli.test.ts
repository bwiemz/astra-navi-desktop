import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { createStandaloneCustomBrainDispatcher } from "../src/cli/customModels.ts";
import { runCli, type CliDeps } from "../src/cli/index.ts";
import { ConfigStore } from "../src/core/config.ts";
import type {
  CustomBrainListResult,
  CustomBrainModelEntry,
  CustomModelPreflightReport,
  DnsLookupFn,
} from "../src/core/customBrainModel.ts";
import type { HardwareProfile } from "../src/core/hardwareTuner.ts";
import {
  GIB,
  type ResourceGovernorProfileRecommendation,
  type ResourceGovernorSnapshot,
} from "../src/core/resourceGovernor.ts";
import { DaemonIpcClient, DaemonIpcServer } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import {
  CUSTOM_BRAIN_RPC_METHODS,
  type CustomBrainInspectHfResponse,
  type CustomBrainListResponse,
  type CustomBrainModelEntryView,
  type CustomBrainRpcMap,
  type CustomBrainRpcMethod,
  type ResourceGovernorProfileRecommendationView,
  type ResourceGovernorSnapshotView,
} from "../src/shared/customBrainIpc.ts";

const tempDirs: string[] = [];
const openServers: Server[] = [];

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop();
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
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

const HW_16GB_PRIMARY: HardwareProfile = {
  gpuName: "RTX 4080 16GB",
  totalVramBytes: 16 * GIB,
  freeVramBytes: 15 * GIB,
  systemRamBytes: 16 * GIB,
  cpuThreads: 16,
  activeGameOrRender: false,
  platform: "linux",
  gpuVendor: "nvidia",
};

const HW_8GB_COMPACT: HardwareProfile = {
  gpuName: "RTX 4060 8GB",
  totalVramBytes: 8 * GIB,
  freeVramBytes: 7 * GIB,
  systemRamBytes: 16 * GIB,
  cpuThreads: 8,
  activeGameOrRender: false,
  platform: "linux",
  gpuVendor: "nvidia",
};

function makeGgufBytes(tag: string, padBytes = 256): Buffer {
  return Buffer.concat([
    Buffer.from("GGUF", "ascii"),
    Buffer.from(tag, "utf8"),
    Buffer.alloc(padBytes, 0x33),
  ]);
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

interface MockHfServer {
  port: number;
  requests: { method: string; url: string }[];
  fetchImpl: typeof fetch;
  close(): Promise<void>;
}

/**
 * Real loopback HTTP server (`127.0.0.1:0`) simulating Hugging Face Hub (`resolve/`, `/api/models/.../tree/...`)
 * + `cdn-lfs.huggingface.co` redirects with `x-linked-size` and `x-linked-etag` SHA-256 headers.
 * 100% loopback-only (`unshare -r -n` safe) with zero external internet access.
 */
async function startLoopbackMockHfServer(options: {
  files: Record<string, { buf: Buffer; sha?: string; reportedSize?: number }>;
  repoTrees?: Record<string, { type: "file"; path: string }[]>;
}): Promise<MockHfServer> {
  const requests: { method: string; url: string }[] = [];

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const method = req.method ?? "GET";
    const urlPath = req.url ?? "/";
    requests.push({ method, url: urlPath });

    // Tree listing endpoint: /api/models/<org>/<repo>/tree/<rev>
    const treeMatch = /^\/api\/models\/([^/]+\/[^/]+)\/tree\/([^/?]+)/.exec(urlPath);
    if (treeMatch) {
      const repoId = treeMatch[1] ?? "";
      const entries = options.repoTrees?.[repoId];
      if (!entries) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(entries));
      return;
    }

    // Hub resolve endpoint: /<org>/<repo>/resolve/<rev>/<file...> -> 302 to cdn-lfs.huggingface.co
    const resolveMatch = /^\/[^/]+\/[^/]+\/resolve\/[^/]+\/(.+?)(?:\?.*)?$/.exec(urlPath);
    if (resolveMatch) {
      const relPath = resolveMatch[1] ?? "";
      const fileName = relPath.split("/").pop() ?? "";
      const item = options.files[relPath] ?? options.files[fileName];
      if (!item) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      const size = item.reportedSize ?? item.buf.byteLength;
      const sha = item.sha ?? sha256Hex(item.buf);
      res.statusCode = 302;
      res.setHeader("location", `https://cdn-lfs.huggingface.co/cdn/${encodeURIComponent(fileName)}`);
      res.setHeader("x-linked-size", String(size));
      res.setHeader("x-linked-etag", `"${sha}"`);
      res.end();
      return;
    }

    // CDN blob endpoint: /cdn/<fileName>
    const cdnMatch = /^\/cdn\/(.+?)(?:\?.*)?$/.exec(urlPath);
    if (cdnMatch) {
      const fileName = decodeURIComponent(cdnMatch[1] ?? "");
      const item = options.files[fileName];
      if (!item) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      if (method === "HEAD") {
        res.statusCode = 200;
        res.setHeader("content-length", String(item.reportedSize ?? item.buf.byteLength));
        res.end();
        return;
      }
      res.statusCode = 200;
      res.setHeader("content-length", String(item.buf.byteLength));
      res.end(item.buf);
      return;
    }

    res.statusCode = 404;
    res.end("not found");
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
  openServers.push(server);
  const { port } = server.address() as AddressInfo;

  // Routes allowlisted HTTPS huggingface.co / cdn-lfs.huggingface.co requests to our loopback server.
  const fetchImpl: typeof fetch = async (input, init) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl);
    if (
      parsed.protocol !== "https:" ||
      (parsed.hostname !== "huggingface.co" &&
        parsed.hostname !== "hf.co" &&
        parsed.hostname !== "cdn-lfs.huggingface.co")
    ) {
      throw new Error(`Unexpected outbound host in offline CLI test: ${rawUrl}`);
    }
    const target = `http://127.0.0.1:${port}${parsed.pathname}${parsed.search}`;
    return fetch(target, {
      method: init?.method,
      headers: init?.headers,
      redirect: init?.redirect ?? "manual",
      signal: init?.signal,
    });
  };

  return {
    port,
    requests,
    fetchImpl,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

function captureCli(
  argv: string[],
  deps: Partial<CliDeps> & { dataDir: string },
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  return runCli(argv, {
    ...deps,
    stdout: {
      write: (chunk) => {
        stdout += chunk;
      },
      isTTY: deps.customModels?.stdinIsTty === true,
    },
    stderr: {
      write: (chunk) => {
        stderr += chunk;
      },
    },
    createDaemon:
      deps.createDaemon ??
      (() =>
        new AstraDaemon({
          dataDirOverride: deps.dataDir,
          startIpcServer: false,
          skipBackgroundTimers: true,
        })),
  }).then((code) => ({ code, stdout, stderr }));
}

describe("Shared customBrainIpc contract 1:1 structural alignment with core managers", () => {
  it("matches CustomBrainModelManager and ResourceGovernor types bidirectionally with zero casts", () => {
    // Compile-time bidirectional structural checks (checked by tsc --noEmit as well as Vitest).
    const checkEntry = (a: CustomBrainModelEntry): CustomBrainModelEntryView => a;
    const checkEntryBack = (a: CustomBrainModelEntryView): CustomBrainModelEntry => a;
    const checkList = (a: CustomBrainListResult): CustomBrainListResponse => a;
    const checkListBack = (a: CustomBrainListResponse): CustomBrainListResult => a;
    const checkPreflight = (a: CustomModelPreflightReport): CustomBrainInspectHfResponse => a;
    const checkPreflightBack = (a: CustomBrainInspectHfResponse): CustomModelPreflightReport => a;
    const checkRec = (
      a: ResourceGovernorProfileRecommendation,
    ): ResourceGovernorProfileRecommendationView => a;
    const checkRecBack = (
      a: ResourceGovernorProfileRecommendationView,
    ): ResourceGovernorProfileRecommendation => a;
    const checkSnap = (a: ResourceGovernorSnapshot): ResourceGovernorSnapshotView => a;
    const checkSnapBack = (a: ResourceGovernorSnapshotView): ResourceGovernorSnapshot => a;

    expect(typeof checkEntry).toBe("function");
    expect(typeof checkEntryBack).toBe("function");
    expect(typeof checkList).toBe("function");
    expect(typeof checkListBack).toBe("function");
    expect(typeof checkPreflight).toBe("function");
    expect(typeof checkPreflightBack).toBe("function");
    expect(typeof checkRec).toBe("function");
    expect(typeof checkRecBack).toBe("function");
    expect(typeof checkSnap).toBe("function");
    expect(typeof checkSnapBack).toBe("function");
    expect(Object.values(CUSTOM_BRAIN_RPC_METHODS)).toEqual([
      "models.custom.list",
      "models.custom.inspectHf",
      "models.custom.importHf",
      "models.custom.remove",
      "models.custom.bindLocal",
      "models.custom.bindEndpoint",
      "models.custom.setActive",
      "hardware.recommendProfile",
    ]);
  });
});

describe("astra models CLI — BYO HuggingFace, Local GGUF, Enterprise Endpoint & VRAM Governor", () => {
  it("prints ResourceGovernor VRAM snapshot & persists --set overrides without any network calls", async () => {
    const dir = await makeTempDir("astra-cli-vram-");
    const mockHf = await startLoopbackMockHfServer({ files: {} });

    const res16 = await captureCli(["models", "vram", "--standalone"], {
      dataDir: dir,
      customModels: {
        hardwareProfile: () => HW_16GB_PRIMARY,
        fetchImpl: mockHf.fetchImpl,
        dnsLookup: PUBLIC_DNS,
      },
    });
    expect(res16.code).toBe(0);
    expect(res16.stdout).toContain("16gb [PRIMARY TARGET]");
    expect(res16.stdout).toContain("RSS cap 8.00 GiB");
    expect(res16.stdout).toContain("qwen3.5-9b");
    expect(mockHf.requests).toHaveLength(0);

    // Apply explicit 8gb compact profile override and verify persistence in JSON mode
    const resSet = await captureCli(
      ["models", "vram", "--set", "8gb", "--ram-cap-mb", "6144", "--standalone", "--json"],
      {
        dataDir: dir,
        customModels: {
          hardwareProfile: () => HW_16GB_PRIMARY,
          fetchImpl: mockHf.fetchImpl,
          dnsLookup: PUBLIC_DNS,
        },
      },
    );
    expect(resSet.code).toBe(0);
    const parsed = JSON.parse(resSet.stdout) as {
      configuredProfile: string;
      configuredCpuRamCapMb: number;
      recommendation: { tier: string; allowGpuTts: boolean; recommendedBrainPresetId: string };
    };
    expect(parsed.configuredProfile).toBe("8gb");
    expect(parsed.configuredCpuRamCapMb).toBe(6144);
    expect(parsed.recommendation.tier).toBe("8gb");
    expect(parsed.recommendation.allowGpuTts).toBe(false);
    expect(parsed.recommendation.recommendedBrainPresetId).toBe("qwen3.5-4b");
    expect(mockHf.requests).toHaveLength(0);
  });

  it("inspects split GGUFs via --quant tree discovery, refuses download without --yes (zero GETs), and downloads with SHA-256 verification only after --yes", async () => {
    const dir = await makeTempDir("astra-cli-hf-");
    const shard1 = makeGgufBytes("minimax-part1", 512);
    const shard2 = Buffer.concat([Buffer.from("MINIMAX-PART2", "utf8"), Buffer.alloc(384, 0x77)]);
    const sha1 = sha256Hex(shard1);
    const sha2 = sha256Hex(shard2);

    const mockHf = await startLoopbackMockHfServer({
      files: {
        "MiniMax-M1-Q4_K_M-00001-of-00002.gguf": { buf: shard1, sha: sha1 },
        "MiniMax-M1-Q4_K_M-00002-of-00002.gguf": { buf: shard2, sha: sha2 },
      },
      repoTrees: {
        "unsloth/MiniMax-M1-GGUF": [
          { type: "file", path: "README.md" },
          { type: "file", path: "mmproj-F16.gguf" },
          { type: "file", path: "Q4_K_M/MiniMax-M1-Q4_K_M-00001-of-00002.gguf" },
          { type: "file", path: "Q4_K_M/MiniMax-M1-Q4_K_M-00002-of-00002.gguf" },
        ],
      },
    });

    const commonOverrides = {
      hardwareProfile: () => HW_8GB_COMPACT,
      fetchImpl: mockHf.fetchImpl,
      dnsLookup: PUBLIC_DNS,
      modelsDir: join(dir, "models"),
    };

    // 1. `astra models custom list` -> zero network calls, shows 8gb tier recommendation
    const emptyList = await captureCli(["models", "custom", "list", "--standalone"], {
      dataDir: dir,
      customModels: commonOverrides,
    });
    expect(emptyList.code).toBe(0);
    expect(emptyList.stdout).toContain("0 registered");
    expect(emptyList.stdout).toContain("Recommended VRAM tier: 8gb");
    expect(mockHf.requests).toHaveLength(0);

    // 2. `import-hf` WITHOUT `--yes` (non-TTY) -> inspects via tree + HEAD, prints split shards, REFUSES download!
    const refused = await captureCli(
      ["models", "import-hf", "unsloth/MiniMax-M1-GGUF", "--quant", "Q4_K_M", "--standalone"],
      {
        dataDir: dir,
        customModels: { ...commonOverrides, stdinIsTty: false },
      },
    );
    expect(refused.code).toBe(1);
    expect(refused.stdout).toContain("Hugging Face GGUF Preflight");
    expect(refused.stdout).toContain("2 shards");
    expect(refused.stdout).toContain("MiniMax-M1-Q4_K_M-00001-of-00002.gguf");
    expect(refused.stdout).toContain("MiniMax-M1-Q4_K_M-00002-of-00002.gguf");
    expect(refused.stdout).toContain("Quantization: Q4_K_M");
    expect(refused.stderr).toContain("--yes");
    // Verify ZERO CDN weight GET requests happened!
    expect(mockHf.requests.filter((r) => r.method === "GET" && r.url.startsWith("/cdn/"))).toHaveLength(0);

    // 3. Interactive TTY prompt declining ("n\n") -> also refuses with zero CDN GET requests!
    const declined = await captureCli(
      [
        "models",
        "import-hf",
        "unsloth/MiniMax-M1-GGUF",
        "--file",
        "Q4_K_M/MiniMax-M1-Q4_K_M-00001-of-00002.gguf",
        "--standalone",
      ],
      {
        dataDir: dir,
        stdin: Readable.from(["n\n"]),
        customModels: { ...commonOverrides, stdinIsTty: true },
      },
    );
    expect(declined.code).toBe(1);
    expect(mockHf.requests.filter((r) => r.method === "GET" && r.url.startsWith("/cdn/"))).toHaveLength(0);

    // 4. Tampered --sha256 with --yes -> rejected cleanly, nothing persisted!
    const badSha = await captureCli(
      [
        "models",
        "import-hf",
        "unsloth/MiniMax-M1-GGUF",
        "--file",
        "Q4_K_M/MiniMax-M1-Q4_K_M-00001-of-00002.gguf",
        "--sha256",
        "0".repeat(64),
        "--yes",
        "--standalone",
      ],
      {
        dataDir: dir,
        customModels: commonOverrides,
      },
    );
    expect(badSha.code).toBe(1);
    expect(badSha.stderr).toMatch(/SHA-256 mismatch/i);

    // 5. Real import with `--yes` + matching `--sha256` + `--name` -> downloads BOTH split shards & verifies SHA-256!
    const okImport = await captureCli(
      [
        "models",
        "import-hf",
        "unsloth/MiniMax-M1-GGUF",
        "--file",
        "Q4_K_M/MiniMax-M1-Q4_K_M-00001-of-00002.gguf",
        "--sha256",
        sha1,
        "--name",
        "MiniMax M1 Split",
        "--yes",
        "--standalone",
      ],
      {
        dataDir: dir,
        customModels: commonOverrides,
      },
    );
    expect(okImport.code).toBe(0);
    expect(okImport.stdout).toContain('Imported custom brain "minimax-m1-q4_k_m"');
    expect(okImport.stdout).toContain("2 files");
    expect(okImport.stdout).toContain("SHA-256 verified");

    const downloadedShard1 = join(dir, "models", "custom", "minimax-m1-q4_k_m", "MiniMax-M1-Q4_K_M-00001-of-00002.gguf");
    const downloadedShard2 = join(dir, "models", "custom", "minimax-m1-q4_k_m", "MiniMax-M1-Q4_K_M-00002-of-00002.gguf");
    expect(existsSync(downloadedShard1)).toBe(true);
    expect(existsSync(downloadedShard2)).toBe(true);
    expect((await readFile(downloadedShard1)).equals(shard1)).toBe(true);
    expect((await readFile(downloadedShard2)).equals(shard2)).toBe(true);

    // 6. Activate (`custom use`), inspect `custom list`, deactivate (`custom use off`), and remove with `--delete-files`
    const useRes = await captureCli(["models", "custom", "use", "minimax-m1-q4_k_m", "--standalone"], {
      dataDir: dir,
      customModels: commonOverrides,
    });
    expect(useRes.code).toBe(0);
    expect(useRes.stdout).toContain('Active custom brain set to "minimax-m1-q4_k_m"');

    const listed = await captureCli(["models", "custom", "list", "--standalone"], {
      dataDir: dir,
      customModels: commonOverrides,
    });
    expect(listed.code).toBe(0);
    expect(listed.stdout).toContain("* [ACTIVE] minimax-m1-q4_k_m");
    expect(listed.stdout).toContain("2 shards");
    expect(listed.stdout).toContain("SHA-256 verified");

    const offRes = await captureCli(["models", "custom", "use", "off", "--standalone"], {
      dataDir: dir,
      customModels: commonOverrides,
    });
    expect(offRes.code).toBe(0);
    expect(offRes.stdout).toContain("Custom brain deactivated");

    const rmRes = await captureCli(
      ["models", "custom", "remove", "minimax-m1-q4_k_m", "--delete-files", "--standalone"],
      {
        dataDir: dir,
        customModels: commonOverrides,
      },
    );
    expect(rmRes.code).toBe(0);
    expect(rmRes.stdout).toContain("deleted its managed model files");
    expect(existsSync(downloadedShard1)).toBe(false);
  });

  it("supports bind-local (split GGUF) and bind-endpoint with clear locality notices and zero secret echoing", async () => {
    const dir = await makeTempDir("astra-cli-local-ep-");
    const externalDir = await makeTempDir("astra-cli-external-gguf-");
    const p1 = join(externalDir, "Local-Brain-Q6_K-00001-of-00002.gguf");
    const p2 = join(externalDir, "Local-Brain-Q6_K-00002-of-00002.gguf");
    const buf1 = makeGgufBytes("local-p1", 128);
    const buf2 = Buffer.alloc(128, 0x22);
    await writeFile(p1, buf1);
    await writeFile(p2, buf2);
    const sha1 = sha256Hex(buf1);

    // 1. bind-local succeeds with verified SHA-256
    const localRes = await captureCli(
      [
        "models",
        "bind-local",
        p1,
        "--name",
        "My Local Split GGUF",
        "--sha256",
        sha1,
        "--standalone",
      ],
      { dataDir: dir },
    );
    expect(localRes.code).toBe(0);
    expect(localRes.stdout).toContain("Bound local GGUF");
    expect(localRes.stdout).toContain("2 files");
    expect(localRes.stdout).toContain("SHA-256 verified");

    // 2. bind-endpoint with LAN URL + env var name (secret set in process.env MUST NEVER be echoed or stored!)
    const secretVal = "sk-top-secret-never-echo-987654321";
    const prevEnv = process.env["ASTRA_TEST_ENDPOINT_KEY"];
    process.env["ASTRA_TEST_ENDPOINT_KEY"] = secretVal;
    try {
      const epRes = await captureCli(
        [
          "models",
          "bind-endpoint",
          "http://192.168.1.50:8080/v1",
          "--model",
          "Qwen/Qwen3-32B",
          "--name",
          "LAN vLLM Rig",
          "--api-key-env",
          "ASTRA_TEST_ENDPOINT_KEY",
          "--standalone",
        ],
        { dataDir: dir },
      );
      expect(epRes.code).toBe(0);
      expect(epRes.stdout).toContain("LAN vLLM Rig");
      expect(epRes.stdout).toContain("Leaves this PC");
      expect(epRes.stdout).toContain("192.168.1.50");
      expect(epRes.stdout).toContain("ASTRA_TEST_ENDPOINT_KEY");
      expect(epRes.stdout).not.toContain(secretVal);
      expect(epRes.stderr).not.toContain(secretVal);

      // Refuses raw secret passed to --api-key-env
      const badEnvRes = await captureCli(
        [
          "models",
          "bind-endpoint",
          "https://llm.corp.example/v1",
          "--model",
          "corp-llm",
          "--api-key-env",
          "sk-raw-secret=123",
          "--standalone",
        ],
        { dataDir: dir },
      );
      expect(badEnvRes.code).toBe(1);
      expect(badEnvRes.stderr).toMatch(/environment variable name/i);

      // Refuses plain HTTP to non-LAN public host
      const badHttp = await captureCli(
        [
          "models",
          "bind-endpoint",
          "http://public.example.com/v1",
          "--model",
          "remote-llm",
          "--standalone",
        ],
        { dataDir: dir },
      );
      expect(badHttp.code).toBe(1);
      expect(badHttp.stderr).toMatch(/non-LAN|https:\/\//i);
    } finally {
      if (prevEnv === undefined) delete process.env["ASTRA_TEST_ENDPOINT_KEY"];
      else process.env["ASTRA_TEST_ENDPOINT_KEY"] = prevEnv;
    }

    // Removing a local-bound model NEVER deletes the user's external `.gguf` files
    const rmLocal = await captureCli(
      ["models", "custom", "remove", "local-brain-q6_k", "--delete-files", "--standalone"],
      { dataDir: dir },
    );
    expect(rmLocal.code).toBe(0);
    expect(existsSync(p1)).toBe(true);
    expect(existsSync(p2)).toBe(true);
  });

  it("routes all 8 exact daemon RPC methods over a live DaemonIpcServer/DaemonIpcClient socket", async () => {
    const dir = await makeTempDir("astra-cli-rpc-");
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();

    const shardBuf = makeGgufBytes("rpc-single", 256);
    const shardSha = sha256Hex(shardBuf);
    const mockHf = await startLoopbackMockHfServer({
      files: { "Rpc-Brain-Q4_K_M.gguf": { buf: shardBuf, sha: shardSha } },
    });

    const dispatcher = createStandaloneCustomBrainDispatcher({
      config,
      modelsDir: join(dir, "models"),
      hardwareProfile: () => HW_16GB_PRIMARY,
      fetchImpl: mockHf.fetchImpl,
      dnsLookup: PUBLIC_DNS,
    });

    const calledMethods: string[] = [];
    const handlers: Record<string, (params: Record<string, unknown>) => Promise<unknown>> = {};
    for (const method of Object.values(CUSTOM_BRAIN_RPC_METHODS)) {
      handlers[method] = async (params) => {
        calledMethods.push(method);
        return dispatcher.call(
          method as CustomBrainRpcMethod,
          params as CustomBrainRpcMap[CustomBrainRpcMethod]["request"],
        );
      };
    }

    const socketPath = join(dir, "daemon.sock");
    const tokenFile = join(dir, "daemon.token");
    const server = new DaemonIpcServer({ socketPath, tokenFile, handlers });
    await server.start();
    try {
      const makeClient = () => new DaemonIpcClient({ socketPath, tokenFile });
      const localGguf = join(dir, "local-rpc-test.gguf");
      await writeFile(localGguf, makeGgufBytes("local-rpc", 64));

      // Exercise every single one of the 8 RPC methods via CLI -> DaemonIpcClient!
      expect((await captureCli(["models", "vram"], { dataDir: dir, createClient: makeClient })).code).toBe(0);
      expect((await captureCli(["models", "custom", "list"], { dataDir: dir, createClient: makeClient })).code).toBe(0);
      expect(
        (
          await captureCli(
            [
              "models",
              "import-hf",
              "org/Rpc-Brain-GGUF",
              "--file",
              "Rpc-Brain-Q4_K_M.gguf",
              "--yes",
            ],
            { dataDir: dir, createClient: makeClient },
          )
        ).code,
      ).toBe(0);
      expect(
        (
          await captureCli(["models", "bind-local", localGguf, "--name", "Local RPC"], {
            dataDir: dir,
            createClient: makeClient,
          })
        ).code,
      ).toBe(0);
      expect(
        (
          await captureCli(
            [
              "models",
              "bind-endpoint",
              "http://127.0.0.1:11434/v1",
              "--model",
              "qwen3:32b",
              "--name",
              "Local Ollama",
            ],
            { dataDir: dir, createClient: makeClient },
          )
        ).code,
      ).toBe(0);
      expect(
        (
          await captureCli(["models", "custom", "use", "rpc-brain-q4_k_m"], {
            dataDir: dir,
            createClient: makeClient,
          })
        ).code,
      ).toBe(0);
      expect(
        (
          await captureCli(["models", "custom", "remove", "rpc-brain-q4_k_m", "--delete-files"], {
            dataDir: dir,
            createClient: makeClient,
          })
        ).code,
      ).toBe(0);

      for (const expectedMethod of Object.values(CUSTOM_BRAIN_RPC_METHODS)) {
        expect(calledMethods, `expected RPC method ${expectedMethod} to be called`).toContain(
          expectedMethod,
        );
      }
    } finally {
      await server.stop();
    }
  });
});
