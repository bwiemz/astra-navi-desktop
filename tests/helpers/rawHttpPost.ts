import { connect, type Socket } from "node:net";

/**
 * Sends a request over a raw connection, its body in pieces with a pause before each, so that
 * the server makes up its mind while the body is still arriving. That is when a server that
 * refuses a body by closing the connection resets it, and a reset makes the client's system
 * throw away the refusal it has not read yet (at once on Windows). These tests check that a
 * refused body is read to its end first, so the client gets the 413 and no reset.
 */

export interface RawPostEnd {
  /** The response's status line, or "" if none was read. */
  statusLine: string;
  /** Everything the server sent. */
  received: string;
  /** What the connection ended with, if it was an error (a reset shows as ECONNRESET or EPIPE). */
  error: string | null;
  /** Whether every piece of the body was written before the connection went. */
  sentAll: boolean;
}

/** Opens a plain TCP connection to 127.0.0.1:`port`. */
export function plainSocket(port: number): () => Socket {
  return () => connect(port, "127.0.0.1");
}

/**
 * Writes `head`, then each of `pieces` 10 ms apart, on the socket `open` returns, and resolves
 * once the connection has closed. `open` may return a TLS socket; writing starts once it is
 * ready (`secureConnect` for TLS, `connect` otherwise).
 */
export async function postInPieces(
  open: () => Socket,
  head: string,
  pieces: readonly string[],
): Promise<RawPostEnd> {
  return await new Promise((resolveEnd) => {
    const socket = open();
    let received = "";
    let error: string | null = null;
    let sentAll = false;
    let started = false;
    socket.setEncoding("utf8");
    socket.on("data", (text: string) => {
      received += text;
    });
    socket.on("error", (err: NodeJS.ErrnoException) => {
      error = err.code ?? err.message;
    });
    socket.on("close", () => {
      resolveEnd({ statusLine: received.split("\r\n")[0] ?? "", received, error, sentAll });
    });
    const start = (): void => {
      if (started) return;
      started = true;
      void (async () => {
        socket.write(head);
        for (const piece of pieces) {
          await new Promise((r) => setTimeout(r, 10));
          if (!socket.writable) return;
          socket.write(piece);
        }
        sentAll = true;
      })();
    };
    socket.once("secureConnect", start);
    socket.once("connect", () => {
      // A TLS socket emits `connect` before its handshake ends; wait for `secureConnect`.
      if (!("encrypted" in socket)) start();
    });
  });
}

/** `count` pieces of `size` bytes of `x`, and their total length. */
export function filler(count: number, size: number): { pieces: string[]; length: number } {
  const pieces = Array.from({ length: count }, () => "x".repeat(size));
  return { pieces, length: count * size };
}

/** The same pieces framed as an HTTP/1.1 chunked body, with the closing chunk. */
export function chunkedPieces(pieces: readonly string[]): string[] {
  return [...pieces.map((piece) => `${piece.length.toString(16)}\r\n${piece}\r\n`), "0\r\n\r\n"];
}
