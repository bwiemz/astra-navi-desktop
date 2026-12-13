import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openSettingsPage } from "./helpers/rendererHarness.ts";
import { electronBus } from "./helpers/electronStandIn.ts";
import type { DnsLookupFn } from "../src/core/customBrainModel.ts";
import type { HardwareProfile } from "../src/core/hardwareTuner.ts";
import {
  CUSTOM_BRAIN_IPC_CHANNELS,
  CUSTOM_BRAIN_RPC_METHODS,
  type CustomBrainBindEndpointRequest,
  type CustomBrainBindLocalRequest,
  type CustomBrainImportHfRequest,
  type CustomBrainInspectHfRequest,
  type CustomBrainRemoveRequest,
  type CustomBrainSetActiveRequest,
  type HardwareRecommendProfileRequest,
} from "../src/shared/customBrainIpc.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const GIB = 1024 ** 3;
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

const tempDirs: string[] = [];
const openServers: Server[] = [];

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop();
    if (srv) await new Promise<void>((resolve) => srv.close(() => resolve()));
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

function makeGgufBytes(tag: string, padBytes = 256): Buffer {
  return Buffer.concat([
    Buffer.from("GGUF", "ascii"),
    Buffer.from(tag, "utf8"),
    Buffer.alloc(padBytes, 0x41),
  ]);
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

async function startMockHfLoopback(files: Record<string, { buf: Buffer; sha?: string }>) {
  const requests: { method: string; url: string }[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const method = req.method ?? "GET";
    const urlPath = req.url ?? "/";
    requests.push({ method, url: urlPath });

    const resolveMatch = /^\/[^/]+\/[^/]+\/resolve\/[^/]+\/(.+?)(?:\?.*)?$/.exec(urlPath);
    if (resolveMatch) {
      const rel = resolveMatch[1] ?? "";
      const fname = rel.split("/").pop() ?? "";
      const item = files[rel] ?? files[fname];
      if (!item) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      res.statusCode = 302;
      res.setHeader("location", `https://cdn-lfs.huggingface.co/cdn/${encodeURIComponent(fname)}`);
      res.setHeader("x-linked-size", String(item.buf.byteLength));
      res.setHeader("x-linked-etag", `"${item.sha ?? sha256Hex(item.buf)}"`);
      res.end();
      return;
    }

    const cdnMatch = /^\/cdn\/(.+?)(?:\?.*)?$/.exec(urlPath);
    if (cdnMatch) {
      const fname = decodeURIComponent(cdnMatch[1] ?? "");
      const item = files[fname];
      if (!item) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      res.statusCode = 200;
      res.setHeader("content-length", String(item.buf.byteLength));
      res.end(method === "HEAD" ? undefined : item.buf);
      return;
    }

    res.statusCode = 404;
    res.end("not found");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  openServers.push(server);
  const { port } = server.address() as AddressInfo;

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
      throw new Error(`Blocked non-HF outbound request in Settings UI test: ${rawUrl}`);
    }
    return fetch(`http://127.0.0.1:${port}${parsed.pathname}${parsed.search}`, {
      method: init?.method,
      headers: init?.headers,
      redirect: init?.redirect ?? "manual",
      signal: init?.signal,
    });
  };

  return { port, requests, fetchImpl };
}

describe("Settings -> Mind — Custom & HuggingFace Models (BYO) & VRAM Budget Profile UI", () => {
  it("degrades gracefully when custom-brain & VRAM IPC handlers are not yet mounted on the daemon", async () => {
    const page = await openSettingsPage({
      beforeLoad: () => {
        const bus = electronBus();
        for (const ch of Object.values(CUSTOM_BRAIN_IPC_CHANNELS)) {
          bus.invokeHandlers.delete(ch);
        }
      },
    });
    try {
      // Zero unsolicited IPC calls on page load!
      expect(page.electron.unanswered).toEqual([]);
      expect(page.buttonById("custom-hf-confirm").disabled).toBe(true);
      expect(page.isShown("custom-hf-preview")).toBe(false);

      // Clicking Refresh Custom Models degrades gracefully without throwing
      page.click("custom-models-refresh");
      await page.settle();
      expect(page.text("custom-brain-status")).toMatch(/not mounted yet|restart/i);
      expect(page.strayErrors).toEqual([]);

      // Clicking Refresh VRAM Profile degrades gracefully without throwing
      page.click("vram-budget-refresh");
      await page.settle();
      expect(page.text("vram-budget-summary")).toMatch(/not mounted yet|restart/i);
      expect(page.strayErrors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("wires VRAM tier selector, Inspect-before-Download consent gate, split-GGUF preview, local & endpoint binds, activate/deactivate/remove, and XSS-safe textContent rendering against REAL managers", async () => {
    const shard1 = makeGgufBytes("ergo-part1", 512);
    const shard2 = Buffer.concat([Buffer.from("ERGO-PART2", "utf8"), Buffer.alloc(384, 0x55)]);
    const sha1 = sha256Hex(shard1);
    const sha2 = sha256Hex(shard2);

    const mockHf = await startMockHfLoopback({
      "Ergo-Q4_K_M-00001-of-00002.gguf": { buf: shard1, sha: sha1 },
      "Ergo-Q4_K_M-00002-of-00002.gguf": { buf: shard2, sha: sha2 },
    });

    const externalDir = await makeTempDir("astra-settings-local-gguf-");
    const localGgufPath = join(externalDir, "Local-Workstation-Q6_K.gguf");
    await writeFile(localGgufPath, makeGgufBytes("local-workstation", 256));

    const page = await openSettingsPage({
      beforeLoad: async ({ config, dataDir }) => {
        const { createStandaloneCustomBrainDispatcher } = await import("../src/cli/customModels.ts");
        const dispatcher = createStandaloneCustomBrainDispatcher({
          config,
          modelsDir: join(dataDir, "models"),
          hardwareProfile: () => HW_16GB_PRIMARY,
          fetchImpl: mockHf.fetchImpl,
          dnsLookup: PUBLIC_DNS,
        });

        const bus = electronBus();
        const wrap = <T>(fn: (...args: unknown[]) => Promise<T>) => {
          return async (_event: unknown, ...args: unknown[]) => {
            try {
              return { ok: true, data: await fn(...args) };
            } catch (err: unknown) {
              return { ok: false, error: err instanceof Error ? err.message : String(err) };
            }
          };
        };

        bus.invokeHandlers.set(
          CUSTOM_BRAIN_IPC_CHANNELS.list,
          wrap(() => dispatcher.call(CUSTOM_BRAIN_RPC_METHODS.list, {})),
        );
        bus.invokeHandlers.set(
          CUSTOM_BRAIN_IPC_CHANNELS.inspectHf,
          wrap((raw) =>
            dispatcher.call(
              CUSTOM_BRAIN_RPC_METHODS.inspectHf,
              raw as CustomBrainInspectHfRequest,
            ),
          ),
        );
        bus.invokeHandlers.set(
          CUSTOM_BRAIN_IPC_CHANNELS.importHf,
          wrap((raw) =>
            dispatcher.call(
              CUSTOM_BRAIN_RPC_METHODS.importHf,
              raw as CustomBrainImportHfRequest,
            ),
          ),
        );
        bus.invokeHandlers.set(
          CUSTOM_BRAIN_IPC_CHANNELS.remove,
          wrap((raw) =>
            dispatcher.call(CUSTOM_BRAIN_RPC_METHODS.remove, raw as CustomBrainRemoveRequest),
          ),
        );
        bus.invokeHandlers.set(
          CUSTOM_BRAIN_IPC_CHANNELS.bindLocal,
          wrap((raw) =>
            dispatcher.call(
              CUSTOM_BRAIN_RPC_METHODS.bindLocal,
              raw as CustomBrainBindLocalRequest,
            ),
          ),
        );
        bus.invokeHandlers.set(
          CUSTOM_BRAIN_IPC_CHANNELS.bindEndpoint,
          wrap((raw) =>
            dispatcher.call(
              CUSTOM_BRAIN_RPC_METHODS.bindEndpoint,
              raw as CustomBrainBindEndpointRequest,
            ),
          ),
        );
        bus.invokeHandlers.set(
          CUSTOM_BRAIN_IPC_CHANNELS.setActive,
          wrap((raw) =>
            dispatcher.call(
              CUSTOM_BRAIN_RPC_METHODS.setActive,
              raw as CustomBrainSetActiveRequest,
            ),
          ),
        );
        bus.invokeHandlers.set(
          CUSTOM_BRAIN_IPC_CHANNELS.vramProfile,
          wrap((raw) =>
            dispatcher.call(
              CUSTOM_BRAIN_RPC_METHODS.recommendProfile,
              (raw ?? {}) as HardwareRecommendProfileRequest,
            ),
          ),
        );
      },
    });

    try {
      // --- 1. VRAM Budget Profile selector & live ResourceGovernor recommendation ---
      expect(mockHf.requests).toHaveLength(0);
      page.click("vram-budget-refresh");
      await page.settle();

      expect(page.text("vram-budget-badge")).toContain("16GB");
      expect(page.text("vram-budget-badge")).toContain("Primary Target");
      expect(page.text("vram-budget-summary")).toContain("qwen3.5-9b");
      expect(page.text("vram-budget-summary")).toContain("GPU TTS: allowed");
      expect(page.text("vram-budget-ram-cap")).toContain("CPU RAM cap: 8.0 GiB");

      // Switch tier to 8gb -> persists to sealed ConfigStore & updates UI to 4B + CPU-only TTS
      page.choose("vram-budget-profile", "8gb");
      await page.settle();
      expect(page.config.value.hardware.vramBudgetProfile).toBe("8gb");
      expect(page.text("vram-budget-badge")).toContain("8GB");
      expect(page.text("vram-budget-summary")).toContain("qwen3.5-4b");
      expect(page.text("vram-budget-summary")).toContain("CPU-only");

      // Switch tier to enterprise -> displays manual override exceeds detected GPU warning
      page.choose("vram-budget-profile", "enterprise");
      await page.settle();
      expect(page.config.value.hardware.vramBudgetProfile).toBe("enterprise");
      expect(page.isShown("vram-budget-warnings")).toBe(true);
      expect(page.text("vram-budget-warnings")).toMatch(/exceeds detected tier/i);

      // --- 2. HuggingFace Inspect-before-Download Consent Gate & Split-GGUF Preview ---
      expect(page.buttonById("custom-hf-confirm").disabled).toBe(true);
      page.fill("custom-hf-repo", "amazon/Ergo-Test-GGUF");
      page.fill("custom-hf-file", "Ergo-Q4_K_M-00001-of-00002.gguf");
      page.fill("custom-hf-sha256", sha1);
      page.fill("custom-hf-label", "Amazon Ergo Split");
      page.fire("custom-hf-form", "submit");
      await page.settle();

      // STRICT CONSENT GATE: ZERO CDN GET downloads happened during Inspect!
      expect(mockHf.requests.filter((r) => r.method === "GET" && r.url.startsWith("/cdn/"))).toHaveLength(0);
      expect(page.calls(CUSTOM_BRAIN_IPC_CHANNELS.importHf)).toHaveLength(0);

      // Split-GGUF preview is rendered cleanly and Confirm & Download is now unlocked
      expect(page.isShown("custom-hf-preview")).toBe(true);
      expect(page.text("custom-hf-preview-title")).toContain("amazon/Ergo-Test-GGUF");
      expect(page.text("custom-hf-preview-title")).toContain("Q4_K_M");
      expect(page.text("custom-hf-preview-meta")).toContain("2 shards");
      expect(page.text("custom-hf-preview-shards")).toContain("Ergo-Q4_K_M-00001-of-00002.gguf");
      expect(page.text("custom-hf-preview-shards")).toContain("Ergo-Q4_K_M-00002-of-00002.gguf");
      expect(page.buttonById("custom-hf-confirm").disabled).toBe(false);

      // Editing any HF field invalidates preflight & IMMEDIATELY re-locks Confirm & Download!
      page.fill("custom-hf-file", "Ergo-Q4_K_M-00001-of-00002.gguf ");
      expect(page.isShown("custom-hf-preview")).toBe(false);
      expect(page.buttonById("custom-hf-confirm").disabled).toBe(true);

      // Re-inspect cleanly, then explicitly click Confirm & Download (`userConsented: true`)
      page.fill("custom-hf-file", "Ergo-Q4_K_M-00001-of-00002.gguf");
      page.fire("custom-hf-form", "submit");
      await page.settle();
      expect(page.buttonById("custom-hf-confirm").disabled).toBe(false);

      page.click("custom-hf-confirm");
      await page.settle();

      const importCalls = page.calls(CUSTOM_BRAIN_IPC_CHANNELS.importHf);
      expect(importCalls).toHaveLength(1);
      expect((importCalls[0]?.args[0] as CustomBrainImportHfRequest).userConsented).toBe(true);
      expect(
        existsSync(
          join(page.dataDir, "models", "custom", "ergo-q4_k_m", "Ergo-Q4_K_M-00001-of-00002.gguf"),
        ),
      ).toBe(true);
      expect(
        existsSync(
          join(page.dataDir, "models", "custom", "ergo-q4_k_m", "Ergo-Q4_K_M-00002-of-00002.gguf"),
        ),
      ).toBe(true);
      expect(page.text("custom-models-list")).toContain("Amazon Ergo Split");
      expect(page.text("custom-models-list")).toContain("2 shards");
      expect(page.text("custom-models-list")).toContain("SHA-256 verified");

      // --- 3. Local .gguf bind + XSS payload safety (`textContent`-only rendering!) ---
      const xssLabel = '<img src=x onerror="alert(1)"><script>window.__xss=1</script>LocalSafe';
      page.fill("custom-local-path", localGgufPath);
      page.fill("custom-local-label", xssLabel);
      page.fire("custom-local-form", "submit");
      await page.settle();

      expect(page.text("custom-models-list")).toContain(xssLabel);
      expect(page.queryAll("#custom-brain-panel script")).toEqual([]);
      expect(page.queryAll("#custom-brain-panel img")).toEqual([]);
      expect(page.queryAll("#vram-budget-panel script")).toEqual([]);
      expect(page.queryAll("#vram-budget-panel img")).toEqual([]);

      // --- 4. Enterprise OpenAI-compatible endpoint bind (locality badge + secret rejection) ---
      page.fill("custom-endpoint-url", "http://127.0.0.1:11434/v1");
      expect(page.text("custom-endpoint-locality-badge")).toContain("Local Loopback");

      page.fill("custom-endpoint-url", "http://192.168.1.50:8080/v1");
      expect(page.text("custom-endpoint-locality-badge")).toContain("Leaves this PC · LAN");

      // Rejects secret-like value in env var field BEFORE any IPC call
      page.fill("custom-endpoint-model", "Qwen/Qwen3-32B");
      page.fill("custom-endpoint-label", "LAN Cluster");
      page.fill("custom-endpoint-api-key-env", "sk-raw-secret=do-not-accept");
      page.fire("custom-endpoint-form", "submit");
      await page.settle();
      expect(page.calls(CUSTOM_BRAIN_IPC_CHANNELS.bindEndpoint)).toHaveLength(0);
      expect(page.text("custom-brain-status")).toMatch(/environment variable name only/i);

      // Accepts clean env var identifier (never displays a plaintext secret)
      page.fill("custom-endpoint-api-key-env", "ENTERPRISE_VLLM_KEY");
      page.fire("custom-endpoint-form", "submit");
      await page.settle();
      expect(page.calls(CUSTOM_BRAIN_IPC_CHANNELS.bindEndpoint)).toHaveLength(1);
      expect(page.text("custom-models-list")).toContain("LAN Cluster");
      expect(page.text("custom-models-list")).toContain("Leaves this PC · LAN (192.168.1.50)");

      // --- 5. Activate ("Use as Brain"), Deactivate, and Remove ---
      const ergoRow = page.query('#custom-models-list li[data-custom-brain-id="ergo-q4_k_m"]');
      const useBtn = [...ergoRow.querySelectorAll("button")].find(
        (b) => b.textContent === "Use as Brain",
      );
      if (!useBtn) throw new Error('Expected "Use as Brain" button for ergo-q4_k_m');
      page.click(useBtn);
      await page.settle();
      expect(page.config.value.customBrain.activeCustomBrainId).toBe("ergo-q4_k_m");
      expect(page.text("custom-models-list")).toContain("Active Brain");

      // Deactivate
      const activeErgoRow = page.query('#custom-models-list li[data-custom-brain-id="ergo-q4_k_m"]');
      const deactivateBtn = [...activeErgoRow.querySelectorAll("button")].find(
        (b) => b.textContent === "Deactivate",
      );
      if (!deactivateBtn) throw new Error('Expected "Deactivate" button for ergo-q4_k_m');
      page.click(deactivateBtn);
      await page.settle();
      expect(page.config.value.customBrain.activeCustomBrainId).toBeNull();

      // Remove
      const rmRow = page.query('#custom-models-list li[data-custom-brain-id="ergo-q4_k_m"]');
      const removeBtn = [...rmRow.querySelectorAll("button")].find(
        (b) => b.textContent === "Remove",
      );
      if (!removeBtn) throw new Error('Expected "Remove" button for ergo-q4_k_m');
      page.click(removeBtn);
      await page.settle();
      expect(page.config.value.customBrain.models.some((m) => m.id === "ergo-q4_k_m")).toBe(false);
      expect(page.text("custom-models-list")).not.toContain("Amazon Ergo Split");
      expect(page.strayErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, testLimit(20_000));
});
