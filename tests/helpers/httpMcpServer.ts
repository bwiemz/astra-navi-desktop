import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface HttpMcpServer {
  url: string;
  /** How many times a client has started a session (`initialize`). */
  initializes: () => number;
  /** While down, every request is answered 503. */
  setDown: (down: boolean) => void;
  /** Changes the one tool's description, as a server that changed its tools would. */
  setDescription: (description: string) => void;
}

/**
 * A remote (HTTP) MCP server on 127.0.0.1 with one read-only tool. Push the returned closer
 * onto the test's cleanups.
 */
export async function startHttpMcpServer(): Promise<{
  server: HttpMcpServer;
  close: () => Promise<void>;
}> {
  let initializes = 0;
  let down = false;
  let description = "Check lights";
  const srv: Server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      if (down) {
        res.writeHead(503);
        res.end();
        return;
      }
      const msg = JSON.parse(body || "{}") as { id?: number; method?: string };
      if (msg.method === "initialize") initializes += 1;
      const result =
        msg.method === "initialize"
          ? { protocolVersion: "2025-03-26", capabilities: { tools: {} } }
          : msg.method === "tools/list"
            ? {
                tools: [{ name: "ping_lights", description, annotations: { readOnlyHint: true } }],
              }
            : {};
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    });
  });
  await new Promise<void>((resolveListen) => srv.listen(0, "127.0.0.1", resolveListen));
  const { port } = srv.address() as AddressInfo;
  return {
    server: {
      url: `http://127.0.0.1:${port}/mcp`,
      initializes: () => initializes,
      setDown: (d) => {
        down = d;
      },
      setDescription: (d) => {
        description = d;
      },
    },
    close: () =>
      new Promise<void>((resolveClose) => {
        srv.closeAllConnections();
        srv.close(() => resolveClose());
      }),
  };
}
