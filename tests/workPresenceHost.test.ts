import { describe, expect, it, vi } from "vitest";
import { createToolPresence } from "../src/core/workPresenceHost.ts";
import type { WorkPresencePort, WorkTargetRequest } from "../src/shared/workPresence.ts";

const REQ: WorkTargetRequest = {
  kind: "type",
  windowRect: { x: 0, y: 0, width: 640, height: 480 },
};

describe("createToolPresence", () => {
  it("reads away at call time", async () => {
    const show = vi.fn<WorkPresencePort["show"]>(async () => "ready");
    let away = false;
    const presence = createToolPresence({ port: { show }, away: () => away });
    await presence.target(REQ);
    away = true;
    await presence.target(REQ);
    expect(show.mock.calls.map((c) => c[1].away)).toEqual([false, true]);
    expect(show.mock.calls[0]?.[0]).toBe(REQ);
  });

  it("swallows a rejecting port", async () => {
    const show = vi.fn<WorkPresencePort["show"]>(async () => Promise.reject(new Error("x")));
    const presence = createToolPresence({ port: { show }, away: () => false });
    await expect(presence.target(REQ)).resolves.toBeUndefined();
  });

  it("swallows a port that throws synchronously", async () => {
    const presence = createToolPresence({
      port: {
        show: () => {
          throw new Error("sync");
        },
      },
      away: () => false,
    });
    await expect(presence.target(REQ)).resolves.toBeUndefined();
  });

  it("subject resolves and launch just runs", async () => {
    const presence = createToolPresence({ port: { show: async () => "ready" }, away: () => false });
    await expect(presence.subject({ kind: "ide" })).resolves.toBeUndefined();
    await expect(presence.launch({}, async () => 7)).resolves.toBe(7);
  });
});
