import { X509Certificate } from "node:crypto";
import { request as httpsRequest } from "node:https";
import type { Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import { A2aTaskBroker, buildAstraAgentCard, startA2aLanServer } from "../src/core/a2aAgentCard.ts";
import { certDerSha256, startPairMtlsServer } from "../src/core/lanOffload.ts";
import { LocalApiServer } from "../src/core/localApiServer.ts";
import { McpServer } from "../src/core/mcpServer.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";
import {
  chunkedPieces,
  filler,
  plainSocket,
  postInPieces,
  type RawPostEnd,
} from "./helpers/rawHttpPost.ts";

// Each of these listeners refused a body over its cap by closing the connection while the
// client was still sending it. Closing then resets the connection, and a reset makes the
// client's system throw away the 413 it has not read yet (at once on Windows). They now read
// the rest, up to a bound, before answering, so the client gets the 413.

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (closers.length > 0) await closers.pop()?.();
});

function expectRefusalRead(end: RawPostEnd): void {
  expect(end.statusLine).toMatch(/^HTTP\/1\.1 413 /);
  expect(end).toMatchObject({ error: null, sentAll: true });
}

/**
 * Posts `pieces` (over the cap, within the bound) declared and chunked, expecting a 413 that
 * arrives whole, then a body declared past the bound, expecting it to be cut off.
 */
async function checkListener(
  open: () => Socket,
  head: string,
  pieces: readonly string[],
  length: number,
): Promise<void> {
  expectRefusalRead(await postInPieces(open, `${head}Content-Length: ${length}\r\n\r\n`, pieces));
  expectRefusalRead(
    await postInPieces(open, `${head}Transfer-Encoding: chunked\r\n\r\n`, chunkedPieces(pieces)),
  );
  // What is read for a refusal is bounded: past the bound the connection is cut.
  const huge = filler(48, 64 * 1024);
  const cut = await postInPieces(
    open,
    `${head}Content-Length: ${huge.length}\r\n\r\n`,
    huge.pieces,
  );
  expect(cut.sentAll).toBe(false);
}

describe("LAN listeners read a refused body to its end before the 413", () => {
  it("the A2A agent card server (128 KiB cap)", async () => {
    const broker = new A2aTaskBroker({
      enabled: true,
      card: buildAstraAgentCard({ url: "http://127.0.0.1:47910" }),
    });
    const server = await startA2aLanServer({ broker, port: 0 });
    closers.push(() => server.close());
    const head = `POST /a2a HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nContent-Type: application/json\r\n`;
    const { pieces, length } = filler(5, 32 * 1024);
    await checkListener(plainSocket(server.port), head, pieces, length);
  });

  it("the PAIR offload server's /v1/chat/completions (4 KiB cap)", async () => {
    const serverCert = generateSelfSignedCertPem({
      commonName: "pair-heard-out-server",
      ipAddresses: ["127.0.0.1"],
      days: 2,
    });
    const clientCert = generateSelfSignedCertPem({
      commonName: "pair-heard-out-client",
      ipAddresses: ["127.0.0.1"],
      days: 2,
    });
    const server = await startPairMtlsServer({
      serverCertPem: serverCert.certPem,
      serverKeyPem: serverCert.keyPem,
      allowedClientCertSha256: [certDerSha256(new X509Certificate(clientCert.certPem).raw)],
      models: ["local"],
      maxBodyBytes: 4096,
      onChatCompletion: async () => "unused",
    });
    closers.push(() => server.close());
    const { port } = server;
    const open = () =>
      tlsConnect({
        host: "127.0.0.1",
        port,
        ca: serverCert.certPem,
        cert: clientCert.certPem,
        key: clientCert.keyPem,
      });
    const head = `POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\n`;
    const { pieces, length } = filler(5, 2 * 1024);
    await checkListener(open, head, pieces, length);
  });
});

/** What goes wrong inside: words with a folder, a file name and a stack in them. */
const insideDetail = "EACCES: permission denied, open '/home/someone/Private/diary.ics'";
const failInside = (): never => {
  throw new Error(insideDetail);
};
const toldOutside = "Something went wrong on this computer.";

describe("a failure inside is named in the log only", () => {
  const logged = vi.spyOn(console, "warn");
  afterEach(() => logged.mockReset());

  function expectToldNothing(answer: unknown, where: string): void {
    const text = JSON.stringify(answer);
    expect(text).toContain(toldOutside);
    expect(text).not.toMatch(/EACCES|someone|diary|\bat |\.ts\b/);
    const lines = logged.mock.calls.map((call) => call.join(" ")).filter((line) => line.startsWith(`[${where}] `));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(insideDetail);
  }

  it("by the A2A task server, which still says what it refuses", async () => {
    logged.mockImplementation(() => undefined);
    const card = buildAstraAgentCard({ url: "http://127.0.0.1:47910" });
    const skillId = card.skills[0]?.id ?? "";
    const broker = new A2aTaskBroker({ enabled: true, card, handlers: { [skillId]: async () => failInside() } });
    const server = await startA2aLanServer({ broker, port: 0 });
    closers.push(() => server.close());
    const call = async (method: string, params: Record<string, unknown>): Promise<unknown> =>
      (
        await fetch(`${server.url}/a2a`, {
          method: "POST",
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        })
      ).json();
    expectToldNothing(await call("tasks/send", { id: "t1", skillId, text: "hello" }), "a2a");
    // Kept with the task too, for whoever asks about it later.
    const kept = JSON.stringify(await call("tasks/get", { id: "t1" }));
    expect(kept).toContain(toldOutside);
    expect(kept).not.toContain("diary");
    expect(JSON.stringify(await call("tasks/send", { skillId: "shell.run", text: "ls" }))).toContain(
      "is not an allowed bounded LAN A2A skill",
    );
  });

  it("by the PAIR offload server", async () => {
    logged.mockImplementation(() => undefined);
    const made = (commonName: string) =>
      generateSelfSignedCertPem({ commonName, ipAddresses: ["127.0.0.1"], days: 2 });
    const serverCert = made("pair-failure-server");
    const clientCert = made("pair-failure-client");
    const server = await startPairMtlsServer({
      serverCertPem: serverCert.certPem,
      serverKeyPem: serverCert.keyPem,
      allowedClientCertSha256: [certDerSha256(new X509Certificate(clientCert.certPem).raw)],
      models: ["local"],
      onChatCompletion: async () => failInside(),
    });
    closers.push(() => server.close());
    const answer = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpsRequest(
        {
          host: "127.0.0.1",
          port: server.port,
          path: "/v1/chat/completions",
          method: "POST",
          ca: serverCert.certPem,
          cert: clientCert.certPem,
          key: clientCert.keyPem,
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8").on("data", (part: string) => (body += part));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify({ messages: [] }));
    });
    expect(answer).toMatchObject({ status: 500, body: expect.stringContaining('"code":"internal_error"') });
    expectToldNothing(answer, "pair");
  });

  it("by the local API and the MCP server", async () => {
    logged.mockImplementation(() => undefined);
    const bearerToken = "astra_tok_failure_inside_8c1f3a9e7b2d";
    const headers = { Authorization: `Bearer ${bearerToken}`, "Content-Type": "application/json" };
    const api = new LocalApiServer({ bearerToken, policyContext: failInside });
    await api.start();
    closers.push(() => api.stop());
    const refused = await fetch(`${api.baseUrl}/v1/memory`, { headers });
    expect(refused.status).toBe(500);
    expectToldNothing(await refused.json(), "local-api");

    const mcp = new McpServer({ transport: "http", bearerToken, policyContext: failInside });
    await mcp.start();
    closers.push(() => mcp.close());
    const rpc = (method: string, params: Record<string, unknown>, session?: string): Promise<Response> =>
      fetch(mcp.baseUrl, {
        method: "POST",
        headers: { ...headers, ...(session ? { "Mcp-Session-Id": session } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
      });
    const opened = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    const session = opened.headers.get("mcp-session-id") ?? undefined;
    const failed = await rpc("resources/list", {}, session);
    expect(failed.status).toBe(500);
    const body = await failed.json();
    expect(body).toMatchObject({ jsonrpc: "2.0", id: 7, error: { code: -32603 } });
    expectToldNothing(body, "mcp-server");
    expect(await (await rpc("no/such", {}, session)).json()).toMatchObject({
      error: { message: 'Method "no/such" not found.' },
    });
  });
});
