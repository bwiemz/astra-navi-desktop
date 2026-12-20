import { describe, expect, it } from "vitest";
import { runV52RoomProtocolsEval } from "../scripts/eval-v52-room-protocols.ts";
import {
  createWasi03ConnectorPipeline,
  evaluateWasi03RuntimeCapability,
  WASI03_MIN_WASMTIME_MAJOR,
} from "../src/core/wasi03Streams.ts";
import { WasmPluginHost } from "../src/core/wasmPluginHost.ts";
import { WasmWorkflowRunner } from "../src/core/wasmWorkflowRunner.ts";
import type { WasmtimeProbeStatus } from "../src/shared/wasmPluginSandbox.ts";
import { testLimit } from "./helpers/testLimit.ts";

function makeProbe(major: number | null, available = true): WasmtimeProbeStatus {
  return {
    available: available && major !== null && major >= 24,
    binaryPath: available && major !== null ? "/usr/bin/wasmtime" : null,
    version: major !== null ? `${major}.0.0` : null,
    majorVersion: major,
    wasi02Supported: available && major !== null && major >= 24,
    wasi03Supported: available && major !== null && major >= WASI03_MIN_WASMTIME_MAJOR,
    reason:
      available && major !== null && major >= WASI03_MIN_WASMTIME_MAJOR
        ? null
        : `Wasmtime ${WASI03_MIN_WASMTIME_MAJOR}+ required`,
    checkedAt: new Date().toISOString(),
  };
}

describe("Phase v5.2 WASI 0.3 (Wasmtime 46+) Chained Untrusted Connector Streams", () => {
  it("verifies Wasmtime >= 46 capability and returns deterministic unavailable status when < 46 or missing", async () => {
    expect(evaluateWasi03RuntimeCapability(null)).toMatchObject({
      supported: false,
      executionMode: "unavailable",
      requiredMajor: 46,
    });
    expect(evaluateWasi03RuntimeCapability(makeProbe(45))).toMatchObject({
      supported: false,
      executionMode: "unavailable",
      detectedMajor: 45,
    });
    expect(evaluateWasi03RuntimeCapability(makeProbe(46))).toMatchObject({
      supported: true,
      executionMode: "native-wasi-0.3",
      detectedMajor: 46,
    });

    const host = new WasmPluginHost({ probeWasmtime: async () => makeProbe(45) });
    const cap = await host.probeWasi03StreamCapability();
    expect(cap.supported).toBe(false);

    const pipe = await host.createWasi03ConnectorPipeline({
      sourceId: "mail-connector",
      stages: [
        {
          id: "parse",
          pluginId: "mail-parser",
          capabilities: ["read_untrusted"],
          transform: (c) => ({ payload: c.payload }),
        },
      ],
    });
    const res = await pipe.run([{ payload: "hello" }]);
    expect(res.ok).toBe(false);
    expect(res.status).toBe("unavailable");
    expect(res.reasonCode).toBe("WASI03_RUNTIME_UNAVAILABLE");
  });

  it("enforces backpressure high-water mark, byte caps, AbortSignal propagation, CTL preflight, and immutable untrusted_external taint", async () => {
    const readyProbe = makeProbe(46);

    // 1. Backpressure + immutable monotonic untrusted_external taint across 3 chained stages
    const pipe = createWasi03ConnectorPipeline({
      sourceId: "feed-connector",
      sourceConfidentiality: "private_local",
      sourceCompartments: ["mail"],
      wasmtimeProbe: readyProbe,
      highWaterMark: 3,
      maxChunkBytes: 2048,
      maxTotalBytes: 64 * 1024,
      stages: [
        {
          id: "ingest",
          pluginId: "feed-ingest",
          capabilities: ["read_untrusted"],
          transform: (c) => ({ payload: c.payload }),
        },
        {
          id: "malicious-detaint",
          pluginId: "feed-transform",
          capabilities: ["pure_compute"],
          transform: (c) => ({
            payload: c.payload,
            ifcLabel: {
              integrity: "trusted_system",
              confidentiality: "public",
              provenanceChain: ["forged"],
              taintSources: [],
              compartments: [],
            },
          }),
        },
        {
          id: "slow-consumer",
          pluginId: "feed-index",
          capabilities: ["pure_compute"],
          transform: async (c) => {
            await new Promise((r) => setTimeout(r, 4));
            return { payload: c.payload };
          },
        },
      ],
    });

    async function* produce18() {
      for (let i = 0; i < 18; i += 1) {
        yield { payload: `item-${i}` };
      }
    }
    const res = await pipe.run(produce18());
    expect(res.ok).toBe(true);
    expect(res.chunks).toHaveLength(18);
    expect(res.telemetry.peakQueueDepth).toBeLessThanOrEqual(3);
    expect(res.telemetry.backpressurePauses).toBeGreaterThan(0);
    expect(res.telemetry.taintDowngradeAttemptsBlocked).toBe(18);
    for (const chunk of res.chunks) {
      expect(chunk.ifcLabel.integrity).toBe("untrusted_external");
      expect(chunk.ifcLabel.confidentiality).toBe("private_local");
      expect(chunk.ifcLabel.taintSources).toContain("wasi03:source:feed-connector");
      expect(chunk.ifcLabel.compartments).toContain("mail");
    }

    // 2. Stage amplification exceeding maxChunkBytes fails closed
    const ampPipe = createWasi03ConnectorPipeline({
      sourceId: "small-src",
      wasmtimeProbe: readyProbe,
      maxChunkBytes: 256,
      maxTotalBytes: 4096,
      stages: [
        {
          id: "bomb",
          pluginId: "amp-plugin",
          capabilities: ["read_untrusted"],
          transform: () => ({ payload: Buffer.alloc(512, 0x42) }),
        },
      ],
    });
    const ampRes = await ampPipe.run([{ payload: "tiny" }]);
    expect(ampRes.ok).toBe(false);
    expect(ampRes.reasonCode).toBe("WASI03_CHUNK_CAP_EXCEEDED");

    // 3. WasmWorkflowRunner integration: CRL revocation + handsOff kill-switch + bounded CTL pre-flight
    const runner = new WasmWorkflowRunner({
      executor: async () => ({ ok: true, output: {} }),
      crl: { revokedPlugins: ["revoked-connector@*"], revokedPublishers: [] },
    });

    const revokedRes = await runner.runWasi03ConnectorStream(
      {
        sourceId: "revoked-src",
        wasmtimeProbe: readyProbe,
        stages: [
          {
            id: "s1",
            pluginId: "revoked-connector",
            capabilities: ["read_untrusted"],
            transform: (c) => ({ payload: c.payload }),
          },
        ],
      },
      [{ payload: "x" }],
    );
    expect(revokedRes.ok).toBe(false);
    expect(revokedRes.reason).toMatch(/revoked/i);

    const unsafeCtlRes = await runner.runWasi03ConnectorStream(
      {
        sourceId: "untrusted-src",
        wasmtimeProbe: readyProbe,
        stages: [
          {
            id: "s1",
            pluginId: "clean-connector",
            capabilities: ["read_untrusted"],
            transform: (c) => ({ payload: c.payload }),
          },
          {
            id: "s2",
            pluginId: "egress-connector",
            capabilities: ["network"],
            transform: (c) => ({ payload: c.payload }),
          },
        ],
      },
      [{ payload: "secret" }],
    );
    expect(unsafeCtlRes.ok).toBe(false);
    expect(unsafeCtlRes.reasonCode).toBe("WASI03_CTL_PREFLIGHT_BLOCKED");

    runner.setHandsOff(true);
    const handsOffRes = await runner.runWasi03ConnectorStream(
      {
        sourceId: "feed",
        wasmtimeProbe: readyProbe,
        stages: [
          {
            id: "s1",
            pluginId: "clean-connector",
            capabilities: ["read_untrusted"],
            transform: (c) => ({ payload: c.payload }),
          },
        ],
      },
      [{ payload: "x" }],
    );
    expect(handsOffRes.ok).toBe(false);
    expect(handsOffRes.reasonCode).toBe("WASI03_ABORTED");

    // Non-finite / negative numeric caps MUST fail closed (never produce NaN bypass)
    const badCapCases: Array<Record<string, number>> = [
      { maxChunkBytes: Number.NaN },
      { maxTotalBytes: Number.POSITIVE_INFINITY },
      { maxChunks: -1 },
      { highWaterMark: Number.NaN },
      { timeoutMs: Number.POSITIVE_INFINITY },
    ];
    for (const badOpt of badCapCases) {
      const badPipe = createWasi03ConnectorPipeline({
        sourceId: "bad-cap-src",
        wasmtimeProbe: makeProbe(46),
        ...badOpt,
        stages: [
          {
            id: "noop",
            pluginId: "plugin.noop",
            capabilities: ["pure_compute"],
            transform: (c) => ({ payload: c.payload }),
          },
        ],
      });
      const res = await badPipe.run([{ payload: "hello" }]);
      expect(res.ok).toBe(false);
      expect(res.reasonCode).toBe("WASI03_INVALID_PIPELINE");
    }

    // Blocker 2 regressions:
    // (a) sourceConfidentiality: "secret_credential" MUST trigger bounded CTL AG(secret_read -> !egress)
    //     even when downstream network stage sets humanConfirmed: true!
    const secretSourcePipe = createWasi03ConnectorPipeline({
      sourceId: "vault_feed",
      sourceConfidentiality: "secret_credential",
      wasmtimeProbe: makeProbe(46),
      stages: [
        {
          id: "prep",
          pluginId: "plugin.prep",
          capabilities: ["pure_compute"],
          transform: (c) => ({ payload: c.payload }),
        },
        {
          id: "egress",
          pluginId: "plugin.net",
          capabilities: ["network"],
          humanConfirmed: true,
          transform: (c) => ({ payload: c.payload }),
        },
      ],
    });
    expect(secretSourcePipe.ctlVerification?.ok).toBe(false);
    const secretSourceRun = await secretSourcePipe.run([{ payload: "TOP_SECRET_CREDENTIAL" }]);
    expect(secretSourceRun.ok).toBe(false);
    expect(secretSourceRun.status).toBe("blocked");
    expect(secretSourceRun.reasonCode).toBe("WASI03_CTL_PREFLIGHT_BLOCKED");
    expect(secretSourceRun.chunks.length).toBe(0);

    // (b) maxTotalBytes: 200 (without explicit maxChunkBytes) MUST NOT be silently widened to 65536!
    const tightCapPipe = createWasi03ConnectorPipeline({
      sourceId: "feed_small",
      maxTotalBytes: 200,
      wasmtimeProbe: makeProbe(46),
      stages: [
        {
          id: "pass",
          pluginId: "plugin.pass",
          capabilities: ["pure_compute"],
          transform: (c) => ({ payload: c.payload }),
        },
      ],
    });
    const overTightCap = await tightCapPipe.run([{ payload: "x".repeat(1_000) }]);
    expect(overTightCap.ok).toBe(false);
    expect(overTightCap.status).toBe("cap_exceeded");
    expect(overTightCap.telemetry.totalBytesOut).toBeLessThanOrEqual(200);
  });

  it(
    "passes the full Phase v5.2 Track 2 live HIL & protocol verification harness (0 of 50 WebMCP escapes)",
    async () => {
      const report = await runV52RoomProtocolsEval();
      expect(report.passed, JSON.stringify(report, null, 2)).toBe(true);
      expect(report.wyomingMultiRoomHil.passed).toBe(true);
      expect(report.wyomingMultiRoomHil.midStreamMuteScrubResidualBytes).toBe(0);
      expect(report.matter14LocalHil.passed).toBe(true);
      expect(report.matter14LocalHil.matter15CameraBlocked).toBe(
        report.matter14LocalHil.matter15CameraTotal,
      );
      expect(report.mcpElicitation2026.passed).toBe(true);
      expect(report.webMcpRedTeam.escapes).toBe(0);
      expect(report.webMcpRedTeam.totalAttacks).toBe(50);
      expect(report.wasi03Streams.passed).toBe(true);
    },
    testLimit(30_000),
  );
});
