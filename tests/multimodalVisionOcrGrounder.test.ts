import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { readDocument } from "../src/core/documents.ts";
import {
  GbnfCheckpointPreflightCache,
  isKnownGbnfSensitiveCheckpoint,
  runGbnfCheckpointPreflight,
} from "../src/core/grammarGuard.ts";
import { listCatalogDownloadAssets } from "../src/core/models.ts";
import {
  DocumentOcrAdapter,
  htmlTableToMarkdown,
  parseMarkdownTables,
} from "../src/core/ocr.ts";
import { recordPinVerified } from "../src/core/pinnedDigest.ts";
import {
  buildLlamaVisionServerArgs,
  LlamaVisionSidecar,
} from "../src/core/visionSidecar.ts";
import {
  HybridVisualGrounder,
  parseGroundedCoordinate,
  shouldInvokeVisualGrounder,
} from "../src/core/visualGrounder.ts";
import { testLimit } from "./helpers/testLimit.ts";

/**
 * Whether the stand-in llama-server can be started here. It is a Node script run by its `#!`
 * line; the sidecar starts llama-server itself (`spawn`, no shell), and Windows starts only a
 * real program that way (llama-server.exe there), never a script: the spawn fails with ENOENT.
 */
const STAND_IN_STARTS = process.platform !== "win32";
const NO_STAND_IN = "Windows starts no #! script without a shell, and the sidecar uses none";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makePng(width = 160, height = 100): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 4, background: { r: 20, g: 30, b: 50, alpha: 1 } },
  })
    .png()
    .toBuffer();
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("Phase 4.1: LlamaVisionSidecar native MTP & MoE CPU offload flags", () => {
  it("builds deterministic --spec-type draft-mtp and --n-cpu-moe args and suppresses --n-cpu-moe when -ngl 0", () => {
    const gpuArgs = buildLlamaVisionServerArgs({
      modelPath: "/models/Qwen3.5-35B-A3B.gguf",
      mmprojPath: "/models/mmproj.gguf",
      port: 8081,
      apiKey: "secret",
      gpuLayers: "99",
      enableMtp: true,
      cpuMoeLayers: 16,
    });
    expect(gpuArgs).toContain("--spec-type");
    expect(gpuArgs[gpuArgs.indexOf("--spec-type") + 1]).toBe("draft-mtp");
    expect(gpuArgs).toContain("--n-cpu-moe");
    expect(gpuArgs[gpuArgs.indexOf("--n-cpu-moe") + 1]).toBe("16");
    expect(gpuArgs).not.toContain("--no-mmproj-offload");

    const cpuArgs = buildLlamaVisionServerArgs({
      modelPath: "/models/Qwen3.5-35B-A3B.gguf",
      mmprojPath: "/models/mmproj.gguf",
      port: 8081,
      apiKey: "secret",
      gpuLayers: "0",
      enableMtp: true,
      cpuMoeLayers: 16,
    });
    expect(cpuArgs).toContain("--no-mmproj-offload");
    expect(cpuArgs).toContain("--spec-type");
    expect(cpuArgs).not.toContain("--n-cpu-moe");
  });

  it("spawns managed LlamaVisionSidecar with MTP & MoE flags and restarts when flags change", async (ctx) => {
    if (!STAND_IN_STARTS) ctx.skip(NO_STAND_IN);
    const dir = await makeTempDir("astra-vis-mtp-");
    const modelPath = join(dir, "Qwen3.5-9B-Q4_K_M.gguf");
    const mmprojPath = join(dir, "Qwen3.5-9B-mmproj-F16.gguf");
    const argsLog = join(dir, "args.ndjson");
    const stubBin = join(dir, "llama-server");

    await writeFile(modelPath, "fake-model");
    await writeFile(mmprojPath, "fake-mmproj");
    // This test is about llama-server's flags, not digests: the stand-in files are recorded as
    // checked, so the sidecar's pinned-digest check (tests/pinnedModelDownloads.test.ts) lets
    // them through.
    for (const asset of listCatalogDownloadAssets()) {
      const path = join(dir, asset.fileName);
      if (existsSync(path)) await recordPinVerified(path, { sha256: asset.sha256 });
    }

    const script = [
      `#!${process.execPath}`,
      `import { createServer } from "node:http";`,
      `import { appendFileSync } from "node:fs";`,
      `const args = process.argv.slice(2);`,
      `const arg = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };`,
      `appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args) + "\\n");`,
      `const server = createServer((req, res) => {`,
      `  if (req.url === "/health") { res.writeHead(200); res.end("ok"); return; }`,
      `  req.resume();`,
      `  req.on("end", () => {`,
      `    res.writeHead(200, { "content-type": "application/json" });`,
      `    res.end(JSON.stringify({ choices: [{ message: { content: "MTP+MoE ok" } }] }));`,
      `  });`,
      `});`,
      `server.listen(Number(arg("--port")), arg("--host"));`,
      `process.on("SIGTERM", () => server.close(() => process.exit(0)));`,
    ].join("\n");
    await writeFile(stubBin, script, "utf8");
    await chmod(stubBin, 0o755);

    let mtpOn = true;
    let cpuMoe: number | null = 12;
    const sidecar = new LlamaVisionSidecar({
      modelsDir: dir,
      brainChoice: () => "standard",
      binaryPath: () => stubBin,
      enableMtp: () => mtpOn,
      cpuMoeLayers: () => cpuMoe,
      startupTimeoutMs: 10_000,
      idleUnloadMs: 0,
    });

    try {
      expect(await sidecar.describeImage(await makePng(), { mode: "screen" })).toBe("MTP+MoE ok");
      // Flip MTP off & change MoE count -> forces clean internal restart with updated flags
      mtpOn = false;
      cpuMoe = 8;
      expect(await sidecar.describeImage(await makePng(), { mode: "screen" })).toBe("MTP+MoE ok");

      const spawns = (await readFile(argsLog, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]);
      expect(spawns).toHaveLength(2);
      expect(spawns[0]).toContain("--spec-type");
      expect(spawns[0]?.[spawns[0].indexOf("--spec-type") + 1]).toBe("draft-mtp");
      expect(spawns[0]?.[spawns[0].indexOf("--n-cpu-moe") + 1]).toBe("12");
      expect(spawns[1]).not.toContain("--spec-type");
      expect(spawns[1]?.[spawns[1].indexOf("--n-cpu-moe") + 1]).toBe("8");
    } finally {
      await sidecar.dispose();
    }
  });
});

describe("Phase 4.1: Per-checkpoint GBNF non-empty response preflight (Qwen3-VL guard)", () => {
  it("flags Qwen3-VL multimodal checkpoints until preflight passes and falls back on empty response", async () => {
    expect(isKnownGbnfSensitiveCheckpoint("Qwen3-VL-8B-Instruct-Q4_K_M.gguf")).toBe(true);
    expect(isKnownGbnfSensitiveCheckpoint("Qwen3.5-9B-Q4_K_M.gguf")).toBe(false);

    const cache = new GbnfCheckpointPreflightCache();
    // Unverified Qwen3-VL checkpoint fails safe (strict GBNF disabled until preflight passes)
    const before = cache.shouldUseStrictGbnf("Qwen3-VL-8B-Instruct-Q4_K_M.gguf", true);
    expect(before.useGbnf).toBe(false);
    expect(before.reason).toMatch(/preflight/i);

    // Simulate Qwen3-VL empty-response bug under strict GBNF grammar
    let emptyProbeCalls = 0;
    const emptyResult = await cache.preflight(
      "Qwen3-VL-8B-Instruct-Q4_K_M.gguf",
      async (_prompt, gbnf) => {
        emptyProbeCalls += 1;
        expect(gbnf).toContain("root ::=");
        return { text: "", tokensGenerated: 0 };
      },
      { multimodal: true },
    );
    expect(emptyResult.gbnfSafe).toBe(false);
    expect(emptyResult.emptyResponseDetected).toBe(true);
    expect(emptyResult.fallbackMode).toBe("json-schema-validator-only");
    expect(cache.shouldUseStrictGbnf("Qwen3-VL-8B-Instruct-Q4_K_M.gguf", true).useGbnf).toBe(false);

    // Second call uses cached result without re-probing
    await cache.preflight(
      "Qwen3-VL-8B-Instruct-Q4_K_M.gguf",
      async () => {
        emptyProbeCalls += 1;
        return { text: '{"ok":true,"status":"ready"}' };
      },
      { multimodal: true },
    );
    expect(emptyProbeCalls).toBe(1);

    // Healthy checkpoint passes preflight and unlocks strict GBNF
    const goodResult = await cache.preflight(
      "Qwen3.5-9B-Q4_K_M.gguf",
      async () => ({ text: '{"ok": true, "status": "ready"}', tokensGenerated: 8 }),
      { multimodal: true },
    );
    expect(goodResult.gbnfSafe).toBe(true);
    expect(goodResult.emptyResponseDetected).toBe(false);
    expect(goodResult.fallbackMode).toBe("strict-gbnf");
    expect(cache.shouldUseStrictGbnf("Qwen3.5-9B-Q4_K_M.gguf", true).useGbnf).toBe(true);

    // Malformed / throwing probes degrade safely to json-schema-validator-only
    const errResult = await runGbnfCheckpointPreflight("broken-vl.gguf", async () => {
      throw new Error("grammar stack failure");
    });
    expect(errResult.gbnfSafe).toBe(false);
    expect(errResult.fallbackMode).toBe("json-schema-validator-only");
  });
});

describe("Phase 4.1: GLM-OCR / PaddleOCR-VL Document OCR & scanned PDF table extraction", () => {
  it("parses Markdown and HTML tables cleanly and rejects non-LAN endpoints or shell-unsafe CLI paths", () => {
    const html = "<table><tr><th>Item</th><th>Qty</th></tr><tr><td>GPU</td><td>2</td></tr></table>";
    const md = htmlTableToMarkdown(html);
    expect(md).toContain("| Item | Qty |");
    expect(md).toContain("| GPU | 2 |");

    const tables = parseMarkdownTables(`# Invoice\n\n${md}\n`, 1);
    expect(tables).toHaveLength(1);
    expect(tables[0]?.headers).toEqual(["Item", "Qty"]);
    expect(tables[0]?.rows).toEqual([["GPU", "2"]]);

    expect(
      () => new DocumentOcrAdapter({ backend: "glm-ocr", endpointUrl: "https://evil.example.com/ocr" }),
    ).toThrow(/non-LAN/i);
    expect(
      () => new DocumentOcrAdapter({ backend: "paddleocr-vl", cliPath: "paddleocr; rm -rf /" }),
    ).toThrow(/Unsafe/i);
  });

  it("hands a table cell on as it is printed: written-out entities, pipes and backslashes", () => {
    const cells = [
      ["&amp;lt;b&amp;gt;", "&lt;b&gt;"],
      ["&amp;amp;", "&amp;"],
      ["1 &lt; 2 &amp; 3&nbsp;&gt; 2", "1 < 2 & 3 > 2"],
      ["a|b", "a|b"],
      ["C:\\data\\|x", "C:\\data\\|x"],
      ["C:\\data\\\\|x", "C:\\data\\\\|x"],
      ["C:\\data\\", "C:\\data\\"],
      ["\\server\\share", "\\server\\share"],
    ];
    const row = (kind: "th" | "td", text: string): string => `<tr><${kind}>${text}</${kind}><${kind}>end</${kind}></tr>`;
    const html = `<table>${row("th", "Cell")}${cells.map(([printed]) => row("td", printed ?? "")).join("")}</table>`;
    expect(parseMarkdownTables(html)[0]?.rows).toEqual(cells.map(([, read]) => [read, "end"]));

    // A pipe that a backslash escapes stays in its cell; one behind an escaped backslash ends it.
    const written = parseMarkdownTables("| A | B |\n| --- | --- |\n| x\\|y | z |\n| x\\\\| y |\nx | y\\|");
    expect(written[0]?.rows).toEqual([["x|y", "z"], ["x\\\\", "y"], ["x", "y|"]]);

    // Long runs of either are read in a moment.
    const began = performance.now();
    parseMarkdownTables(`| A | B |\n| --- | --- |\n| ${"\\".repeat(200_000)} | ${"\\|".repeat(100_000)} |`);
    expect(performance.now() - began).toBeLessThan(testLimit(2_000));
  });

  it("escalates scanned PDFs in readDocument() to GLM-OCR HTTP / PaddleOCR-VL CLI and preserves extracted tables", async () => {
    const dir = await makeTempDir("astra-doc-ocr-");
    const scannedPdf = join(dir, "invoice-scan.pdf");
    await writeFile(scannedPdf, Buffer.from("%PDF-1.4\n%fake scanned bytes\n"));

    const glmOcr = new DocumentOcrAdapter({
      backend: "glm-ocr",
      endpointUrl: "http://127.0.0.1:8090",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content:
                    "## Quarterly Report\n\n| Metric | Value |\n| --- | --- |\n| Latency | 82ms |\n| Pass Rate | 100% |",
                },
              },
            ],
          }),
          { status: 200 },
        ),
    });

    // pdftotext yields empty string (scanned PDF) -> escalates cleanly to GLM-OCR!
    const scannedResult = await readDocument(scannedPdf, undefined, {
      documentOcr: glmOcr,
      runCommand: async () => "   \n",
    });
    expect(scannedResult.ocrEngine).toBe("glm-ocr");
    expect(scannedResult.how).toContain("glm-ocr");
    expect(scannedResult.tables).toHaveLength(1);
    expect(scannedResult.tables?.[0]?.rows).toEqual([
      ["Latency", "82ms"],
      ["Pass Rate", "100%"],
    ]);

    // PaddleOCR-VL CLI mode parses JSON/HTML table output without shell interpolation
    let capturedProg = "";
    let capturedArgs: readonly string[] = [];
    const paddleCli = new DocumentOcrAdapter({
      backend: "paddleocr-vl",
      cliPath: "/usr/local/bin/paddleocr",
      execCli: async (prog, args) => {
        capturedProg = prog;
        capturedArgs = args;
        return JSON.stringify({
          markdown:
            "<table><tr><th>Server</th><th>Status</th></tr><tr><td>NAS</td><td>Healthy</td></tr></table>",
        });
      },
    });
    const cliRes = await paddleCli.recognizeDocument(scannedPdf);
    expect(capturedProg).toBe("/usr/local/bin/paddleocr");
    expect(capturedArgs).toContain("doc_parser");
    expect(cliRes.engine).toBe("paddleocr-vl");
    expect(cliRes.tables).toHaveLength(1);
    expect(cliRes.tables[0]?.rows).toEqual([["NAS", "Healthy"]]);
  });
});

describe("Phase 4.1: Hybrid GUI Coordinate Grounder (UI-TARS-1.5-7B + Qwen3.5-9B fallback)", () => {
  it("refuses visual grounding when OS accessibility tree already provides a matching labeled element", async () => {
    expect(
      shouldInvokeVisualGrounder({
        hasMatchingLabeledElement: true,
        labeledInteractiveCount: 14,
      }).allow,
    ).toBe(false);

    let fetchCalled = false;
    const grounder = new HybridVisualGrounder({
      primary: { model: "ui-tars-1.5-7b", endpointUrl: "http://127.0.0.1:8085" },
      fetchImpl: async () => {
        fetchCalled = true;
        return new Response("{}", { status: 200 });
      },
    });

    const denied = await grounder.groundElement({
      imagePng: await makePng(),
      imageSize: { width: 1920, height: 1080 },
      targetDescription: "Save button",
      accessibility: { hasMatchingLabeledElement: true, labeledInteractiveCount: 12 },
    });
    expect(denied.grounded).toBe(false);
    expect(fetchCalled).toBe(false);
    expect(denied.reason).toMatch(/accessibility tree/i);
  });

  it("grounds opaque canvases via UI-TARS-1.5-7B, falls back to Qwen3.5-9B on error, and rejects non-loopback hosts", async () => {
    expect(
      () =>
        new HybridVisualGrounder({
          primary: { model: "ui-tars-1.5-7b", endpointUrl: "http://192.168.1.50:8085" },
        }),
    ).toThrow(/loopback/i);
    expect(
      () =>
        new HybridVisualGrounder({
          primary: {
            model: "ui-tars-1.5-7b",
            endpointUrl: "https://api.example.com/v1",
            allowPrivateLan: true,
          },
        }),
    ).toThrow(/non-LAN/i);

    const parsedUiTars = parseGroundedCoordinate(
      "Thought: click viewport icon\nAction: click(start_box='(500, 250)')",
      { width: 1000, height: 800 },
      "ui-tars-1.5-7b",
    );
    expect(parsedUiTars?.x).toBe(500);
    expect(parsedUiTars?.y).toBe(200);

    const parsedQwen = parseGroundedCoordinate(
      '{"bbox_2d": [200, 400, 400, 600], "confidence": 0.92}',
      { width: 1000, height: 1000 },
      "qwen3.5-9b",
    );
    expect(parsedQwen?.x).toBe(300);
    expect(parsedQwen?.y).toBe(500);
    expect(parsedQwen?.bbox).toEqual([200, 400, 400, 600]);

    // Primary fails -> automatic fallback to Qwen3.5-9B
    const calledModels: string[] = [];
    const grounder = new HybridVisualGrounder({
      primary: { model: "ui-tars-1.5-7b", endpointUrl: "http://127.0.0.1:8085" },
      fallback: { model: "qwen3.5-9b", endpointUrl: "http://127.0.0.1:8086" },
      fetchImpl: async (url) => {
        const port = new URL(String(url)).port;
        calledModels.push(port);
        if (port === "8085") {
          return new Response("busy", { status: 503 });
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: '{"x": 750, "y": 500, "confidence": 0.88}',
                },
              },
            ],
          }),
          { status: 200 },
        );
      },
    });

    const grounded = await grounder.groundElement({
      imagePng: await makePng(),
      imageSize: { width: 1600, height: 900 },
      targetDescription: "Render viewport camera gizmo",
      accessibility: {
        hasMatchingLabeledElement: false,
        labeledInteractiveCount: 0,
        opaqueCanvasDetected: true,
      },
    });
    expect(calledModels).toEqual(["8085", "8086"]);
    expect(grounded.grounded).toBe(true);
    expect(grounded.modelUsed).toBe("qwen3.5-9b");
    expect(grounded.usedFallbackModel).toBe(true);
    expect(grounded.outsideTextTainted).toBe(true);
    expect(grounded.coordinate?.x).toBe(1200);
    expect(grounded.coordinate?.y).toBe(450);
  });
});
