import { X509Certificate } from "node:crypto";
import type { Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import { A2aTaskBroker, buildAstraAgentCard, startA2aLanServer } from "../src/core/a2aAgentCard.ts";
import { certDerSha256, startPairMtlsServer } from "../src/core/lanOffload.ts";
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
