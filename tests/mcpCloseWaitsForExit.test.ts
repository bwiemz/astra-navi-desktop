/**
 * Closing her MCP servers waits until each server program has really ended. Closing used to
 * ask the program to stop and return at once: a server still running afterwards kept its
 * files open (on Windows a folder it works in cannot then be removed) and outlived the hub
 * that started it, until a timer forced it.
 */
import { readFile, writeFile } from "node:fs/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { McpHub } from "../src/core/mcpClient.ts";

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A stdio MCP server that writes its process id to `pidFile`; `stubborn` ignores a polite stop. */
function serverScript(pidFile: string, stubborn: boolean): string {
  return `
    require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    ${stubborn ? 'process.on("SIGTERM", () => {});' : ""}
    const rl = require("node:readline").createInterface({ input: process.stdin });
    ${stubborn ? "setInterval(() => {}, 1000);" : ""}
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.id === undefined) return;
      const result =
        msg.method === "initialize"
          ? { protocolVersion: "2025-03-26", capabilities: { tools: {} } }
          : { tools: [{ name: "look", description: "Looks", annotations: { readOnlyHint: true } }] };
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
    });
  `;
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function startHub(stubborn: boolean): Promise<{ hub: McpHub; pid: number }> {
  const dir = await mkdtemp(join(tmpdir(), "astranavi-mcp-close-"));
  made.push(dir);
  const pidFile = join(dir, "pid");
  const script = join(dir, "server.cjs");
  await writeFile(script, serverScript(pidFile, stubborn), "utf8");
  const hub = new McpHub();
  const { connected, errors } = await hub.syncServers([
    { id: "srv", transport: "stdio", enabled: true, command: process.execPath, args: [script] },
  ]);
  expect(errors).toEqual({});
  expect(connected).toEqual(["srv"]);
  const pid = Number(await readFile(pidFile, "utf8"));
  expect(isRunning(pid)).toBe(true);
  return { hub, pid };
}

describe("closing her MCP servers", () => {
  it("returns only once each server program has ended", async () => {
    const { hub, pid } = await startHub(false);
    await hub.closeAll();
    expect(isRunning(pid)).toBe(false);
  });

  it("ends a server that ignores the request to stop before it returns", async () => {
    const { hub, pid } = await startHub(true);
    const started = Date.now();
    await hub.closeAll();
    expect(isRunning(pid)).toBe(false);
    // Forced after the grace period, not left for the test's end.
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
