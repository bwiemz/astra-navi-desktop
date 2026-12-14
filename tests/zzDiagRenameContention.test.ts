/**
 * DIAGNOSTIC ONLY, never merged: how long Windows refuses a rename over config.enc, with and
 * without a reader polling it the way tests/companionPagePointing.test.ts:274 does, and with a
 * busy event loop. Prints one "RENAME-DIAG" line per phase.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { readFileNoFollow } from "../src/core/cryptoPrimitives.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { SealedConfigFile } from "../src/core/sealedConfigFile.ts";

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const HELD = new Set(["EPERM", "EACCES", "EBUSY"]);

interface Held {
  ms: number;
  refusals: number;
}

async function renameWhenFree(from: string, to: string): Promise<Held> {
  const start = performance.now();
  let refusals = 0;
  for (;;) {
    try {
      await rename(from, to);
      return { ms: performance.now() - start, refusals };
    } catch (error) {
      if (!HELD.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
      refusals += 1;
      if (performance.now() - start > 10_000) return { ms: Number.POSITIVE_INFINITY, refusals };
      await sleep(5);
    }
  }
}

function summary(phase: string, results: Held[]): string {
  const refused = results.filter((r) => r.refusals > 0);
  const held = refused.map((r) => r.ms).sort((a, b) => a - b);
  const at = (q: number) =>
    held.length === 0 ? 0 : Math.round(held[Math.floor(q * (held.length - 1))] ?? 0);
  return `RENAME-DIAG ${JSON.stringify({
    phase,
    writes: results.length,
    refused: refused.length,
    over310ms: refused.filter((r) => r.ms > 310).length,
    over1s: refused.filter((r) => r.ms > 1000).length,
    p50: at(0.5),
    p95: at(0.95),
    max: at(1),
    maxRefusals: Math.max(0, ...results.map((r) => r.refusals)),
  })}`;
}

/** Blocks the event loop 4 ms of every 5, like a busy page and daemon in the same process. */
function busyLoop(): () => void {
  const timer = setInterval(() => {
    const until = performance.now() + 4;
    while (performance.now() < until) {
      // spin
    }
  }, 5);
  return () => clearInterval(timer);
}

async function phase(
  name: string,
  target: string,
  bytes: Buffer,
  reader: (() => Promise<unknown>) | null,
  busy: boolean,
): Promise<void> {
  let stop = false;
  const reading = (async () => {
    if (!reader) return;
    while (!stop) {
      try {
        await reader();
      } catch {
        // a read during the swap may miss the file: the test's poll would just try again
      }
      await sleep(10);
    }
  })();
  const unbusy = busy ? busyLoop() : () => undefined;
  const results: Held[] = [];
  try {
    for (let i = 0; i < 150; i += 1) {
      const tmp = `${target}.${i}.tmp`;
      await writeFile(tmp, bytes);
      results.push(await renameWhenFree(tmp, target));
      await sleep(30);
    }
  } finally {
    stop = true;
    unbusy();
    await reading;
  }
  console.log(summary(name, results));
}

describe("rename contention on Windows (diagnostic)", () => {
  it.skipIf(process.platform !== "win32")(
    "measures how long config.enc is held",
    async () => {
      try {
        const rtp = execFileSync(
          "powershell.exe",
          ["-NoProfile", "-Command", "(Get-MpComputerStatus).RealTimeProtectionEnabled"],
          { encoding: "utf8", timeout: 30_000 },
        ).trim();
        console.log(`RENAME-DIAG defender-realtime=${rtp}`);
      } catch (error) {
        console.log(`RENAME-DIAG defender-realtime=unknown (${String(error).slice(0, 80)})`);
      }
      const dir = mkdtempSync(join(tmpdir(), "astra-rename-diag-"));
      try {
        const store = new EncryptedStore({ dataDir: dir, passphrase: "rename-diag-passphrase" });
        const settings = new SealedConfigFile(store);
        await settings.write(JSON.stringify({ language: "en", pad: "x".repeat(3000) }));
        const target = join(dir, "config.enc");
        const bytes = readFileSync(target);
        const plainRead = () => readFileNoFollow(target);
        const sealedRead = () => settings.read();

        await phase("A no reader", target, bytes, null, false);
        await phase("B plain reader every 10 ms", target, bytes, plainRead, false);
        await phase("C plain reader, busy loop", target, bytes, plainRead, true);
        await phase("D sealed reader every 10 ms (as the test)", target, bytes, sealedRead, false);
        await phase("E sealed reader, busy loop", target, bytes, sealedRead, true);
        expect(true).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    180_000,
  );
});
