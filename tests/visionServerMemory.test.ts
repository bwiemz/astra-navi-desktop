import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { clearLlamaServerCapabilityCache } from "../src/core/llamaServerBackend/capabilitiesAndArgs.ts";
import { probeVisionServerFlags } from "../src/core/llamaServerBackend/visionServerFlags.ts";
import { listCatalogDownloadAssets } from "../src/core/models.ts";
import { recordPinVerified } from "../src/core/pinnedDigest.ts";
import {
  buildLlamaVisionServerArgs,
  LlamaVisionSidecar,
  ReflexActionSidecar,
} from "../src/core/visionSidecar.ts";
import { TurnQueue } from "../src/core/visionSidecar/turnQueue.ts";
import type { VisionServerFlags } from "../src/core/visionSidecar/types.ts";

/**
 * The picture reader's servers keep no more memory than one picture at a time needs, and calls
 * that overlap wait in front of the one slot without losing time of their own.
 */

const ALL: VisionServerFlags = { parallel: true, cacheRam: true, ctxCheckpoints: true };
const NONE: VisionServerFlags = { parallel: false, cacheRam: false, ctxCheckpoints: false };

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean().catch(() => undefined);
});

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe("the picture reader's flags", () => {
  const args = (serverFlags?: VisionServerFlags | null): string[] =>
    buildLlamaVisionServerArgs({
      modelPath: "/m.gguf",
      mmprojPath: "/p.gguf",
      port: 1,
      apiKey: "k",
      gpuLayers: "99",
      ...(serverFlags !== undefined ? { serverFlags } : {}),
    });

  it("passes each only when the server lists it", () => {
    const text = (flags?: VisionServerFlags | null): string => args(flags).join(" ");
    expect(text(ALL)).toContain("-np 1 --cache-ram 0 --ctx-checkpoints 2");
    expect(text({ ...NONE, cacheRam: true })).toContain("--cache-ram 0");
    expect(text({ ...NONE, cacheRam: true })).not.toMatch(/-np|--ctx-checkpoints/);
    for (const flags of [undefined, null, NONE]) {
      expect(text(flags)).not.toMatch(/-np|--cache-ram|--ctx-checkpoints/);
    }
  });

  it("keeps the whole 4,096 tokens for the one slot", () => {
    const given = args(ALL);
    expect(given[given.indexOf("--ctx-size") + 1]).toBe("4096");
    expect(given[given.indexOf("-np") + 1]).toBe("1");
  });

  it("knows nothing of a server that did not answer --help", async () => {
    clearLlamaServerCapabilityCache();
    const help = (stdout: string) => () => Promise.resolve({ stdout, stderr: "" });
    expect(
      await probeVisionServerFlags("/bin/a", {
        execFileImpl: help("--host H\n-np, --parallel N\n--cache-ram N\n--ctx-checkpoints N\n"),
      }),
    ).toEqual(ALL);
    expect(
      await probeVisionServerFlags("/bin/b", { execFileImpl: help("--host H\n--parallel N\n") }),
    ).toEqual({ ...NONE, parallel: true });
    expect(await probeVisionServerFlags("/bin/c", { execFileImpl: help("nonsense") })).toBeNull();
    expect(
      await probeVisionServerFlags("/bin/d", {
        execFileImpl: () => Promise.reject(new Error("no such file")),
      }),
    ).toBeNull();
  });
});

describe("TurnQueue", () => {
  it("lets one through at a time, in order, an urgent one ahead of those waiting", async () => {
    const queue = new TurnQueue();
    const order: string[] = [];
    const first = await queue.take(undefined);
    const wait = (name: string, urgent = false): Promise<void> =>
      queue.take(undefined, urgent).then((end) => {
        order.push(name);
        end?.();
      });
    const all = [wait("a"), wait("b"), wait("now", true), wait("now too", true)];
    await pause(5);
    expect(order).toEqual([]);
    first?.();
    first?.(); // Ending twice lets nobody extra through.
    await Promise.all(all);
    expect(order).toEqual(["now", "now too", "a", "b"]);
    expect(await queue.take(undefined)).not.toBeNull();
  });

  it("gives up a wait that is called off, and passes nobody's turn to it", async () => {
    const queue = new TurnQueue();
    const end = await queue.take(undefined);
    const stop = new AbortController();
    const gone = queue.take(stop.signal);
    const next = queue.take(undefined);
    stop.abort();
    expect(await gone).toBeNull();
    end?.();
    const nextEnd = await next;
    expect(nextEnd).not.toBeNull();
    nextEnd?.();
    expect(await queue.take(stop.signal)).toBeNull();
  });
});

/**
 * A stand-in llama-server: answers after `delayMs`, but never what is in `silent`, and logs its
 * arguments and its overlap.
 */
async function standIn(delayMs: number, silent: string[] = []): Promise<{
  dir: string;
  bin: string;
  read(): Promise<{ args: string[]; most: number; asked: string[] }>;
}> {
  const dir = await mkdtemp(join(tmpdir(), "astra-vis-mem-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const log = join(dir, "log.json");
  const bin = join(dir, "llama-server");
  const settings = join(dir, "stand-in.json");
  await writeFile(settings, JSON.stringify({ log, silent, delayMs }));
  await writeFile(
    bin,
    [
      `#!${process.execPath}`,
      `import { createServer } from "node:http";`,
      `import { readFileSync, writeFileSync } from "node:fs";`,
      `const { log, silent, delayMs } = JSON.parse(readFileSync(import.meta.dirname + "/stand-in.json", "utf8"));`,
      `const args = process.argv.slice(2);`,
      `const arg = (flag) => args[args.indexOf(flag) + 1];`,
      `const state = { args, most: 0, asked: [] };`,
      `const save = () => writeFileSync(log, JSON.stringify(state));`,
      `save();`,
      `let now = 0;`,
      `const server = createServer((req, res) => {`,
      `  if (req.url === "/health") { res.writeHead(200); res.end("ok"); return; }`,
      `  let body = "";`,
      `  req.on("data", (part) => { body += part; });`,
      `  req.on("end", () => {`,
      `    now += 1; state.most = Math.max(state.most, now);`,
      `    const text = JSON.stringify(JSON.parse(body).messages);`,
      `    state.asked.push((text.match(/Q[0-9]/) ?? ["?"])[0]); save();`,
      `    if (silent.includes(state.asked.at(-1))) { now -= 1; return; }`,
      `    setTimeout(() => {`,
      `      now -= 1;`,
      `      res.writeHead(200, { "content-type": "application/json" });`,
      `      res.end(JSON.stringify({ choices: [{ message: { content: "seen" } }] }));`,
      `    }, delayMs);`,
      `  });`,
      `});`,
      `server.listen(Number(arg("--port")), "127.0.0.1");`,
      `process.on("SIGTERM", () => process.exit(0));`,
    ].join("\n"),
    "utf8",
  );
  await chmod(bin, 0o755);
  await writeFile(join(dir, "Qwen3.5-9B-Q4_K_M.gguf"), "model");
  await writeFile(join(dir, "Qwen3.5-9B-mmproj-F16.gguf"), "projector");
  for (const asset of listCatalogDownloadAssets()) {
    const path = join(dir, asset.fileName);
    if (existsSync(path)) await recordPinVerified(path, { sha256: asset.sha256 });
  }
  return {
    dir,
    bin,
    read: async () =>
      JSON.parse(await readFile(log, "utf8")) as { args: string[]; most: number; asked: string[] },
  };
}

const picture = (): Promise<Buffer> =>
  sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 9, g: 9, b: 9 } } })
    .png()
    .toBuffer();

// Windows starts no `#!` script without a shell, and the sidecar uses none.
describe.skipIf(process.platform === "win32")("overlapping pictures", () => {
  function reader(
    server: { dir: string; bin: string },
    flags: VisionServerFlags | null,
    requestTimeoutMs: number,
    gpuBusy: () => boolean = () => false,
  ): LlamaVisionSidecar {
    const sidecar = new LlamaVisionSidecar({
      modelsDir: server.dir,
      brainChoice: () => "standard",
      binaryPath: () => server.bin,
      probeServerFlags: () => Promise.resolve(flags),
      gpuBusy,
      requestTimeoutMs,
      startupTimeoutMs: 20_000,
      idleUnloadMs: 0,
    });
    cleanups.push(() => sidecar.dispose());
    return sidecar;
  }

  it("are sent one after the other, and none loses its own time to the wait", async () => {
    const server = await standIn(400);
    // Four in a row take four times as long as one may.
    const sidecar = reader(server, ALL, 1_200);
    const png = await picture();
    const answers = await Promise.all(
      [1, 2, 3, 4].map((n) => sidecar.describeImage(png, { mode: "screen", question: `Q${n}` })),
    );
    expect(answers).toEqual(["seen", "seen", "seen", "seen"]);
    const { args, most, asked } = await server.read();
    expect(args.join(" ")).toContain("-np 1 --cache-ram 0 --ctx-checkpoints 2");
    expect(most).toBe(1);
    expect(asked).toHaveLength(4);
  });

  it("still go out together to a server that was given no slot count", async () => {
    const server = await standIn(400);
    const sidecar = reader(server, null, 5_000);
    const png = await picture();
    await sidecar.describeImage(png, { mode: "screen", question: "Q0" });
    await Promise.all(
      [1, 2, 3].map((n) => sidecar.describeImage(png, { mode: "screen", question: `Q${n}` })),
    );
    const { args, most } = await server.read();
    expect(args).not.toContain("-np");
    expect(most).toBeGreaterThan(1);
  });

  it("does not send one that was called off, or put away, during its wait", async () => {
    const server = await standIn(500);
    const sidecar = reader(server, ALL, 5_000);
    const png = await picture();
    const first = sidecar.describeImage(png, { mode: "screen", question: "Q1" });
    const stop = new AbortController();
    const off = sidecar.describeImage(png, { mode: "screen", question: "Q2", signal: stop.signal });
    while (!(await server.read().catch(() => null))?.asked.length) await pause(20);
    await pause(100);
    stop.abort();
    expect(await off).toBeNull();
    expect(await first).toBe("seen");
    const running = sidecar.describeImage(png, { mode: "screen", question: "Q3" });
    const waiting = sidecar.describeImage(png, { mode: "screen", question: "Q4" });
    await pause(150);
    await sidecar.dispose();
    expect(await running).toBeNull();
    expect(await waiting).toBeNull();
    expect((await server.read()).asked).not.toContain("Q2");
    expect((await server.read()).asked).not.toContain("Q4");
    expect(sidecar.status().backoffActive).toBe(false);
  });

  it("answers those that waited behind one the server never answered", async () => {
    const server = await standIn(1, ["Q1"]);
    const sidecar = reader(server, ALL, 1_500);
    const png = await picture();
    const ask = (question: string): Promise<string | null> =>
      sidecar.describeImage(png, { mode: "screen", question });
    await ask("Q0");
    const [first, ...others] = await Promise.allSettled(["Q1", "Q2", "Q3", "Q4"].map(ask));
    expect(first?.status).toBe("rejected");
    expect(others).toEqual(others.map(() => ({ status: "fulfilled", value: "seen" })));
    expect(sidecar.status().backoffActive).toBe(false);
  });

  it("lets the others go when a second one in a row is not answered", async () => {
    const server = await standIn(1, ["Q1", "Q2"]);
    const sidecar = reader(server, ALL, 1_500);
    const png = await picture();
    const ask = (question: string): Promise<string | null> =>
      sidecar.describeImage(png, { mode: "screen", question });
    await ask("Q0");
    const [first, second, ...others] = await Promise.allSettled(
      ["Q1", "Q2", "Q3", "Q4"].map(ask),
    );
    expect([first?.status, second?.status]).toEqual(["rejected", "rejected"]);
    expect(others).toEqual(others.map(() => ({ status: "fulfilled", value: null })));
    expect((await server.read()).asked).toEqual(["Q0", "Q1", "Q2"]);
    expect(sidecar.status().backoffActive).toBe(true);
    // A new one is not sent either until the back-off is over.
    expect(await ask("Q5")).toBeNull();
  });

  it("never sends an ambient look once a game began during its wait", async () => {
    const server = await standIn(500);
    let game = false;
    const sidecar = reader(server, ALL, 5_000, () => game);
    const png = await picture();
    const first = sidecar.describeImage(png, { mode: "screen", question: "Q1" });
    const ambient = sidecar.describeFrameWindow([{ imagePng: png, timestampMs: 1 }], {
      mode: "ambient",
      question: "Q2",
    });
    while (!(await server.read().catch(() => null))?.asked.length) await pause(20);
    await pause(100);
    game = true;
    await first;
    expect(await ambient).toBeNull();
    expect((await server.read()).asked).toEqual(["Q1"]);
    expect(sidecar.isRunning()).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")("the reflex server", () => {
  it("keeps no old prompts in RAM, when the server knows how", async () => {
    for (const [flags, expected] of [
      [ALL, true],
      [NONE, false],
      [null, false],
    ] as const) {
      const server = await standIn(1);
      const reflex = new ReflexActionSidecar({
        modelPath: join(server.dir, "Qwen3.5-9B-Q4_K_M.gguf"),
        binaryPath: server.bin,
        gpuLayers: "0",
        probeServerFlags: () => Promise.resolve(flags),
      });
      cleanups.push(() => reflex.dispose());
      expect(await reflex.ensureStarted()).not.toBeNull();
      const { args } = await server.read();
      expect(args.join(" ").includes("--cache-ram 0")).toBe(expected);
      expect(args.join(" ")).toContain("--parallel 1");
      await reflex.dispose();
    }
  });

  it("is started once for two that ask at the same time, and goes on when one of them stops", async () => {
    const server = await standIn(1);
    let asked = 0;
    const reflex = new ReflexActionSidecar({
      modelPath: join(server.dir, "Qwen3.5-9B-Q4_K_M.gguf"),
      binaryPath: server.bin,
      gpuLayers: "0",
      probeServerFlags: async () => {
        asked += 1;
        await pause(50);
        return ALL;
      },
    });
    cleanups.push(() => reflex.dispose());
    const first = new AbortController();
    const one = reflex.ensureStarted(first.signal);
    const other = reflex.ensureStarted();
    first.abort();
    expect(await one).toBeNull();
    const started = await other;
    expect(started).not.toBeNull();
    expect(await reflex.ensureStarted()).toEqual(started);
    expect(asked).toBe(1);
  });

  it("does not come up after it was put away", async () => {
    const server = await standIn(1);
    const reflex = new ReflexActionSidecar({
      modelPath: join(server.dir, "Qwen3.5-9B-Q4_K_M.gguf"),
      binaryPath: server.bin,
      gpuLayers: "0",
      probeServerFlags: async () => {
        await pause(50);
        return ALL;
      },
    });
    cleanups.push(() => reflex.dispose());
    const starting = reflex.ensureStarted();
    await pause(10);
    await reflex.dispose();
    expect(await starting).toBeNull();
    expect(reflex.childPid()).toBeNull();
  });
});
