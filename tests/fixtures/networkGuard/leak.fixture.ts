import { connect } from "node:net";
import { expect, it } from "vitest";

// Not part of the suite: tests/networkGuard.test.ts runs this file and expects it to FAIL.
// The first two tests do what careless code under test would do: try an address off this
// machine (a documentation address, which belongs to nobody) and swallow the error.

it("swallows a refused connection and would otherwise pass", async () => {
  const outcome = await new Promise<string>((resolve) => {
    const socket = connect({ host: "192.0.2.1", port: 9 });
    socket.once("error", () => resolve("swallowed"));
    socket.once("connect", () => resolve("connected"));
  });
  expect(outcome).toBe("swallowed");
});

it("swallows a refused fetch and would otherwise pass", async () => {
  const outcome = await fetch("http://198.51.100.1/").then(
    () => "fetched",
    () => "swallowed",
  );
  expect(outcome).toBe("swallowed");
});

it("stays on this machine and passes", async () => {
  const outcome = await new Promise<string>((resolve) => {
    const socket = connect({ host: "127.0.0.1", port: 9 });
    socket.once("error", () => resolve("refused by this machine"));
    socket.once("connect", () => {
      socket.destroy();
      resolve("connected");
    });
  });
  expect(["refused by this machine", "connected"]).toContain(outcome);
});
