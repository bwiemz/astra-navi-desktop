import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildBwrapArgs, runBwrapCommand } from "../src/core/microSandbox.ts";
import { bwrapReadyForSuite } from "./helpers/bwrap.ts";
import {
  isSetuidBwrap,
  NODE_DATA_BASELINE_MB,
  nodeDataBaselineMb,
  PluginSandbox,
} from "../src/core/pluginSandbox.ts";
import { signPluginManifest, type PluginPermissionScope } from "../src/core/pluginSdk.ts";

const bwrapReady = await bwrapReadyForSuite();
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0)
    await cleanups
      .pop()?.()
      .catch(() => undefined);
});

const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

function sandbox(options: ConstructorParameters<typeof PluginSandbox>[0] = {}): PluginSandbox {
  const sb = new PluginSandbox({
    trustedPublicKeysPem: [publicKey],
    timeoutMs: 20_000,
    ...options,
  });
  cleanups.push(() => sb.dispose());
  return sb;
}

function signed(id: string, permissions: PluginPermissionScope[], code: string) {
  const entryBytes = Buffer.from(code, "utf8");
  const manifest = {
    id,
    name: id,
    version: "1.0.0",
    author: "Tester",
    description: id,
    entry: "index.mjs",
    permissions,
    sha256: createHash("sha256").update(entryBytes).digest("hex"),
  };
  return { manifest, signature: signPluginManifest(manifest, privateKey), entryBytes };
}

describe("plugin sandbox RLIMIT_DATA baseline", () => {
  it("sizes the Node writable-data baseline per CPU architecture", () => {
    expect(nodeDataBaselineMb("x64")).toBe(640);
    expect(nodeDataBaselineMb("arm64")).toBe(448);
    expect(NODE_DATA_BASELINE_MB).toBe(nodeDataBaselineMb(process.arch));
  });
});

describe.skipIf(!bwrapReady)("plugin sandbox resource limits are enforced", () => {
  it("memory: a plugin cannot allocate past memoryMb (Buffers included, not just the JS heap)", async () => {
    const sb = sandbox({ memoryMb: 128 });
    const small = await sb.execute(
      signed(
        "com.astra.limits.mem-small",
        ["register_tool"],
        `export default () => Buffer.alloc(32 * 1024 * 1024, 1).length;`,
      ),
    );
    expect(small.reason ?? "").toBe("");
    expect(small.result).toBe(32 * 1024 * 1024);

    // 384 MiB of Buffers fitted under the old fixed 1 GiB RLIMIT_DATA floor whatever memoryMb was.
    const big = await sb.execute(
      signed(
        "com.astra.limits.mem-big",
        ["register_tool"],
        `export default () => {
           const keep = [];
           for (let i = 0; i < 12; i += 1) keep.push(Buffer.alloc(32 * 1024 * 1024, 1));
           return keep.length;
         };`,
      ),
    );
    expect(big.ok).toBe(false);
    expect(big.timedOut).toBe(false);
    expect(big.reason).toMatch(/memory|allocation failed|Array buffer/i);
  }, 60_000);

  it("CPU time: a busy plugin is stopped at cpuSeconds, well before its wall-clock timeout", async () => {
    const started = Date.now();
    const res = await sandbox({ cpuSeconds: 1, timeoutMs: 25_000 }).execute(
      signed("com.astra.limits.cpu", ["register_tool"], `export default () => { for (;;) {} };`),
    );
    expect(res.ok).toBe(false);
    expect(res.timedOut).toBe(false);
    expect(res.reason).toMatch(/CPU-time limit|resource limit/);
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 60_000);

  it("file size: a plugin cannot write a file larger than maxFileBytes", async () => {
    const sb = sandbox({ maxFileBytes: 4 * 1024 * 1024 });
    const ok = await sb.execute(
      signed(
        "com.astra.limits.fsize-ok",
        ["register_tool"],
        `import { writeFileSync, statSync } from "node:fs";
         export default () => { writeFileSync("/work/small.bin", Buffer.alloc(1024 * 1024)); return statSync("/work/small.bin").size; };`,
      ),
    );
    expect(ok.reason ?? "").toBe("");
    expect(ok.result).toBe(1024 * 1024);

    const big = await sb.execute(
      signed(
        "com.astra.limits.fsize-big",
        ["register_tool"],
        `import { writeFileSync } from "node:fs";
         export default () => { writeFileSync("/work/big.bin", Buffer.alloc(8 * 1024 * 1024)); return "wrote"; };`,
      ),
    );
    expect(big.ok).toBe(false);
    expect(big.reason).toMatch(/file-size limit|EFBIG|too large/i);
  }, 60_000);

  it("open files: a plugin cannot hold more than maxOpenFiles descriptors", async () => {
    const res = await sandbox({ maxOpenFiles: 128 }).execute(
      signed(
        "com.astra.limits.nofile",
        ["register_tool"],
        `import { closeSync, openSync, writeFileSync } from "node:fs";
         export default () => {
           writeFileSync("/work/f.txt", "x");
           const fds = [];
           let code = null;
           try { for (let i = 0; i < 1000; i += 1) fds.push(openSync("/work/f.txt", "r")); }
           catch (e) { code = e.code; }
           for (const fd of fds) closeSync(fd);
           return { opened: fds.length, code };
         };`,
      ),
    );
    expect(res.reason ?? "").toBe("");
    const out = res.result as { opened: number; code: string | null };
    expect(out.code).toBe("EMFILE");
    expect(out.opened).toBeLessThan(128);
  }, 60_000);

  it.skipIf(isSetuidBwrap())(
    "processes: RLIMIT_NPROC set the way the plugin sandbox sets it caps forks inside the sandbox only",
    async () => {
      // Plugins cannot spawn at all under Node's --permission (no --allow-child-process), so this
      // drives the same bwrap argv builder without --permission to show the limit itself holds.
      const scratch = await mkdtemp(join(tmpdir(), "astra-nproc-"));
      cleanups.push(() => rm(scratch, { recursive: true, force: true }));
      await writeFile(
        join(scratch, "fork.mjs"),
        `import { spawn } from "node:child_process";
         let ok = 0, failed = 0;
         const kids = [];
         for (let i = 0; i < 60; i += 1) {
           try {
             const c = spawn("/usr/bin/sleep", ["3"], { stdio: "ignore" });
             c.on("error", () => { failed += 1; });
             kids.push(c);
           } catch { failed += 1; }
         }
         await new Promise((r) => setTimeout(r, 500));
         ok = kids.filter((c) => typeof c.pid === "number").length;
         for (const c of kids) { try { c.kill("SIGKILL"); } catch {} }
         console.log(JSON.stringify({ ok, failed }));
         process.exit(0);`,
      );
      const args = buildBwrapArgs({
        runtime: "node",
        scratchDir: scratch,
        scriptFilename: "fork.mjs",
        inputMounts: [],
        cpuSeconds: 10,
        memoryMb: 256,
        extraLimits: { nodeDataBytes: 1024 * 1024 * 1024, maxProcesses: 24 },
      });
      expect(args).toContain("--nproc=24");
      const out = await runBwrapCommand(args, { scratchDir: scratch, wallMs: 20_000 });
      const parsed = JSON.parse(out.stdout.trim().split("\n").at(-1) ?? "{}") as {
        ok: number;
        failed: number;
      };
      expect(parsed.ok).toBeGreaterThan(0);
      expect(parsed.ok).toBeLessThan(24);
      expect(parsed.failed).toBeGreaterThan(0);
    },
    60_000,
  );

  it("scratch space: many small files cannot add up past maxScratchBytes", async () => {
    const res = await sandbox({ maxScratchBytes: 16 * 1024 * 1024 }).execute(
      signed(
        "com.astra.limits.scratch",
        ["register_tool"],
        `import { writeFileSync } from "node:fs";
         export default () => {
           const chunk = Buffer.alloc(2 * 1024 * 1024, 1);
           let written = 0, code = null;
           for (let i = 0; i < 40; i += 1) {
             try { writeFileSync("/work/fill-" + i + ".bin", chunk); written += chunk.length; }
             catch (e) { code = e.code; break; }
           }
           return { written, code };
         };`,
      ),
    );
    expect(res.reason ?? "").toBe("");
    const out = res.result as { written: number; code: string | null };
    // 40 files of 2 MiB (each well under the per-file limit) used to land on the host's disk.
    expect(out.code).toBe("ENOSPC");
    expect(out.written).toBeLessThanOrEqual(16 * 1024 * 1024);
  }, 60_000);
});
