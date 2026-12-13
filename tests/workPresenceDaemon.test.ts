import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDaemonWorkPresence,
  daemonWorkPresence,
  type WorkPresenceIpc,
} from "../src/daemon/workPresence.ts";
import type { WorkTarget, WorkTargetRequest } from "../src/shared/workPresence.ts";

const REQ: WorkTargetRequest = {
  kind: "press",
  windowRect: { x: 10, y: 20, width: 800, height: 600 },
};

type CallClient = (
  method: string,
  params: Record<string, unknown>,
  opts: Record<string, unknown>,
) => Promise<unknown>;

interface FakeIpc extends WorkPresenceIpc {
  hasReverseRpcClient: ReturnType<typeof vi.fn<(capability?: string) => boolean>>;
  callMock: ReturnType<typeof vi.fn<CallClient>>;
}

function fakeIpc(has: boolean, reply: unknown = { outcome: "ready" }): FakeIpc {
  const callMock = vi.fn<CallClient>(async () => reply);
  return {
    hasReverseRpcClient: vi.fn(() => has),
    callMock,
    callClient: callMock as unknown as WorkPresenceIpc["callClient"],
  };
}

describe("createDaemonWorkPresence", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("is gated without asking anyone when the setting is off", async () => {
    const onWorkTarget = vi.fn(async () => ({ outcome: "ready" as const }));
    const ipc = fakeIpc(true);
    const port = createDaemonWorkPresence({
      uiBridge: () => ({ onWorkTarget }),
      ipc: () => ipc,
      enabled: () => false,
    });
    await expect(port.show(REQ, { away: false })).resolves.toBe("gated");
    expect(onWorkTarget).not.toHaveBeenCalled();
    expect(ipc.hasReverseRpcClient).not.toHaveBeenCalled();
    expect(ipc.callMock).not.toHaveBeenCalled();
  });

  it("is gated when nobody is at the PC", async () => {
    const onWorkTarget = vi.fn(async () => ({ outcome: "ready" as const }));
    const port = createDaemonWorkPresence({
      uiBridge: () => ({ onWorkTarget }),
      ipc: () => null,
      enabled: () => true,
    });
    await expect(port.show(REQ, { away: true })).resolves.toBe("gated");
    expect(onWorkTarget).not.toHaveBeenCalled();
  });

  it("uses the in-process bridge and passes a fresh id and no extra keys", async () => {
    const seen: WorkTarget[] = [];
    const port = createDaemonWorkPresence({
      uiBridge: () => ({
        onWorkTarget: async (t) => {
          seen.push(t);
          return { outcome: "ready" };
        },
      }),
      ipc: () => null,
      enabled: () => true,
      newId: () => "id-1",
    });
    await expect(port.show(REQ, { away: false })).resolves.toBe("ready");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.targetId).toBe("id-1");
    expect(Object.keys(seen[0] ?? {}).sort()).toEqual(["kind", "targetId", "windowRect"]);
  });

  it("keeps only the known keys of a request carrying extras, and only geometry", async () => {
    const seen: WorkTarget[] = [];
    const port = createDaemonWorkPresence({
      uiBridge: () => ({
        onWorkTarget: async (t) => {
          seen.push(t);
          return { outcome: "ready" };
        },
      }),
      ipc: () => null,
      enabled: () => true,
      newId: () => "id-2",
    });
    const sneaky = { ...REQ, title: "secret" } as WorkTargetRequest;
    await expect(port.show(sneaky, { away: false })).resolves.toBe("ready");
    expect(Object.keys(seen[0] ?? {}).sort()).toEqual(["kind", "targetId", "windowRect"]);
    expect(JSON.stringify(seen[0])).not.toContain("secret");
  });

  it("is gated without asking anyone when the geometry is not finite", async () => {
    const onWorkTarget = vi.fn(async () => ({ outcome: "ready" as const }));
    const ipc = fakeIpc(true);
    const port = createDaemonWorkPresence({
      uiBridge: () => ({ onWorkTarget }),
      ipc: () => ipc,
      enabled: () => true,
    });
    const bad: WorkTargetRequest = {
      kind: "press",
      windowRect: { x: Number.NaN, y: 0, width: 10, height: 10 },
    };
    await expect(port.show(bad, { away: false })).resolves.toBe("gated");
    expect(onWorkTarget).not.toHaveBeenCalled();
    expect(ipc.callMock).not.toHaveBeenCalled();
  });

  it("generates a different id per call by default", async () => {
    const ids: string[] = [];
    const port = createDaemonWorkPresence({
      uiBridge: () => ({
        onWorkTarget: async (t) => {
          ids.push(t.targetId);
          return { outcome: "ready" };
        },
      }),
      ipc: () => null,
      enabled: () => true,
    });
    await port.show(REQ, { away: false });
    await port.show(REQ, { away: false });
    expect(ids[0]).not.toBe(ids[1]);
    expect(ids[0]?.length).toBeGreaterThan(0);
  });

  it("times out after 1,500 ms when the bridge never answers", async () => {
    const port = createDaemonWorkPresence({
      uiBridge: () => ({ onWorkTarget: () => new Promise(() => undefined) }),
      ipc: () => null,
      enabled: () => true,
    });
    let outcome: string | undefined;
    void port.show(REQ, { away: false }).then((o) => (outcome = o));
    await vi.advanceTimersByTimeAsync(1499);
    expect(outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2);
    expect(outcome).toBe("timeout");
  });

  it("I3: Stop ends the wait for the in-process bridge at once", async () => {
    const port = createDaemonWorkPresence({
      uiBridge: () => ({ onWorkTarget: () => new Promise(() => undefined) }),
      ipc: () => null,
      enabled: () => true,
    });
    const stop = new AbortController();
    let outcome: string | undefined;
    void port.show(REQ, { away: false, signal: stop.signal }).then((o) => (outcome = o));
    await vi.advanceTimersByTimeAsync(200);
    expect(outcome).toBeUndefined();
    stop.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome).toBe("timeout");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("I3: Stop ends the wait for an attached client even if its call ignores the signal", async () => {
    const ipc = fakeIpc(true);
    ipc.callMock.mockImplementation(() => new Promise(() => undefined));
    const port = createDaemonWorkPresence({
      uiBridge: () => ({}),
      ipc: () => ipc,
      enabled: () => true,
    });
    const stop = new AbortController();
    let outcome: string | undefined;
    void port.show(REQ, { away: false, signal: stop.signal }).then((o) => (outcome = o));
    await vi.advanceTimersByTimeAsync(100);
    stop.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome).toBe("timeout");
  });

  it("I3: once Stop was pressed nothing is sent", async () => {
    const onWorkTarget = vi.fn(async () => ({ outcome: "ready" as const }));
    const ipc = fakeIpc(true);
    const stop = new AbortController();
    stop.abort();
    for (const uiBridge of [() => ({ onWorkTarget }), () => ({})]) {
      const port = createDaemonWorkPresence({ uiBridge, ipc: () => ipc, enabled: () => true });
      await expect(port.show(REQ, { away: false, signal: stop.signal })).resolves.toBe("gated");
    }
    expect(onWorkTarget).not.toHaveBeenCalled();
    expect(ipc.callMock).not.toHaveBeenCalled();
  });

  it("a rejecting bridge is a timeout, never a throw", async () => {
    const port = createDaemonWorkPresence({
      uiBridge: () => ({ onWorkTarget: async () => Promise.reject(new Error("boom")) }),
      ipc: () => null,
      enabled: () => true,
    });
    await expect(port.show(REQ, { away: false })).resolves.toBe("timeout");
  });

  it("asks an attached client with the capability", async () => {
    const ipc = fakeIpc(true, { outcome: "cannot-move" });
    const controller = new AbortController();
    const port = createDaemonWorkPresence({
      uiBridge: () => ({}),
      ipc: () => ipc,
      enabled: () => true,
      newId: () => "abc",
    });
    await expect(port.show(REQ, { away: false, signal: controller.signal })).resolves.toBe(
      "cannot-move",
    );
    expect(ipc.hasReverseRpcClient).toHaveBeenCalledWith("ui-work-presence");
    expect(ipc.callMock).toHaveBeenCalledTimes(1);
    const [method, params, opts] = ipc.callMock.mock.calls[0] ?? [];
    expect(method).toBe("ui.workTarget");
    expect(Object.keys(params ?? {}).sort()).toEqual(["kind", "targetId", "windowRect"]);
    expect(params?.targetId).toBe("abc");
    expect(opts).toEqual({
      timeoutMs: 1500,
      requiredCapability: "ui-work-presence",
      signal: controller.signal,
    });
  });

  it("treats an unknown reply outcome as a timeout", async () => {
    const ipc = fakeIpc(true, { outcome: "weird" });
    const port = createDaemonWorkPresence({
      uiBridge: () => ({}),
      ipc: () => ipc,
      enabled: () => true,
    });
    await expect(port.show(REQ, { away: false })).resolves.toBe("timeout");
  });

  it("treats a non-object reply as a timeout", async () => {
    const ipc = fakeIpc(true, null);
    const port = createDaemonWorkPresence({
      uiBridge: () => ({}),
      ipc: () => ipc,
      enabled: () => true,
    });
    await expect(port.show(REQ, { away: false })).resolves.toBe("timeout");
  });

  it("treats a rejecting client call as a timeout", async () => {
    const ipc = fakeIpc(true);
    ipc.callMock.mockRejectedValue(new Error("gone"));
    const port = createDaemonWorkPresence({
      uiBridge: () => ({}),
      ipc: () => ipc,
      enabled: () => true,
    });
    await expect(port.show(REQ, { away: false })).resolves.toBe("timeout");
  });

  it("is no-app without a bridge or a capable client", async () => {
    const noClient = createDaemonWorkPresence({
      uiBridge: () => ({}),
      ipc: () => fakeIpc(false),
      enabled: () => true,
    });
    await expect(noClient.show(REQ, { away: false })).resolves.toBe("no-app");
    const noIpc = createDaemonWorkPresence({
      uiBridge: () => ({}),
      ipc: () => null,
      enabled: () => true,
    });
    await expect(noIpc.show(REQ, { away: false })).resolves.toBe("no-app");
  });
});

describe("canShow", () => {
  const bridge = { onWorkTarget: async () => ({ outcome: "ready" as const }) };

  it("is true with the setting on and an in-process bridge or an attached client", () => {
    const viaBridge = createDaemonWorkPresence({
      uiBridge: () => bridge,
      ipc: () => null,
      enabled: () => true,
    });
    expect(viaBridge.canShow?.()).toBe(true);
    const viaIpc = createDaemonWorkPresence({
      uiBridge: () => ({}),
      ipc: () => fakeIpc(true),
      enabled: () => true,
    });
    expect(viaIpc.canShow?.()).toBe(true);
  });

  it("is false when the setting is off, nobody is attached, or the ipc lacks the capability", () => {
    expect(
      createDaemonWorkPresence({
        uiBridge: () => bridge,
        ipc: () => null,
        enabled: () => false,
      }).canShow?.(),
    ).toBe(false);
    expect(
      createDaemonWorkPresence({
        uiBridge: () => ({}),
        ipc: () => null,
        enabled: () => true,
      }).canShow?.(),
    ).toBe(false);
    expect(
      createDaemonWorkPresence({
        uiBridge: () => ({}),
        ipc: () => fakeIpc(false),
        enabled: () => true,
      }).canShow?.(),
    ).toBe(false);
  });
});

describe("daemonWorkPresence", () => {
  it("reads the setting on every call", async () => {
    const onWorkTarget = vi.fn(async () => ({ outcome: "ready" as const }));
    const config: { value: { goWhereSheWorks?: boolean } } = { value: { goWhereSheWorks: true } };
    const port = daemonWorkPresence({ onWorkTarget }, () => null, config);
    await expect(port.show(REQ, { away: false })).resolves.toBe("ready");
    config.value = { goWhereSheWorks: false };
    await expect(port.show(REQ, { away: false })).resolves.toBe("gated");
    config.value = {};
    await expect(port.show(REQ, { away: false })).resolves.toBe("ready");
  });
});
