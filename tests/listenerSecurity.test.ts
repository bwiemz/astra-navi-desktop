import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ALL_LOCAL_API_SCOPES,
  ListenerTokenRegistry,
  PerClientRateLimiter,
  SseClientRegistry,
  applyHardenedHttpServerTimeouts,
  buildHardenedHttpServerOptions,
  disableSocketTimeoutForSse,
  extractBearerToken,
  formatHostForUrl,
  generateListenerToken,
  isMemoryInAccessScope,
  isStrictLoopbackHost,
  normalizeClientIp,
  normalizeHostLiteral,
  normalizeMemoryAccessScope,
  validateHttpHostHeader,
  validateHttpOriginHeader,
  validateListenerBindHost,
} from "../src/core/listenerSecurity.ts";
import { MemoryStore } from "../src/core/memory.ts";

describe("listenerSecurity", () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("host normalization and bind policy", () => {
    it("normalizes IPv6 brackets, zone IDs, trailing dots, and IPv4-mapped loopback literals", () => {
      expect(normalizeHostLiteral(" [::1] ")).toBe("::1");
      expect(normalizeHostLiteral("[fe80::1%eth0].")).toBe("fe80::1");
      expect(normalizeHostLiteral("0:0:0:0:0:0:0:1")).toBe("::1");
      expect(normalizeHostLiteral("::ffff:127.0.0.1")).toBe("127.0.0.1");
      expect(normalizeHostLiteral("::ffff:7f00:1")).toBe("127.0.0.1");
      expect(normalizeHostLiteral("LOCALHOST.")).toBe("localhost");
      expect(formatHostForUrl("::1")).toBe("[::1]");
      expect(formatHostForUrl("127.0.0.1")).toBe("127.0.0.1");
    });

    it("enforces strict loopback detection", () => {
      for (const okHost of [
        "127.0.0.1",
        "127.0.0.42",
        "::1",
        "[::1]",
        "0:0:0:0:0:0:0:1",
        "localhost",
        "localhost.",
        "::ffff:127.0.0.1",
        "::ffff:7f00:1",
      ]) {
        expect(isStrictLoopbackHost(okHost)).toBe(true);
      }

      for (const badHost of [
        "",
        "0.0.0.0",
        "::",
        "[::]",
        "169.254.169.254",
        "fe80::1",
        "192.168.1.50",
        "10.0.0.5",
        "8.8.8.8",
        "evil.com",
        "127.0.0.1@evil.com",
      ]) {
        expect(isStrictLoopbackHost(badHost)).toBe(false);
      }
    });

    it("enforces loopback-only for localApi and mcpServer, and LAN opt-in for a2a and wyoming", () => {
      expect(validateListenerBindHost("localApi", "127.0.0.1")).toEqual({
        ok: true,
        host: "127.0.0.1",
        scope: "loopback",
      });
      expect(validateListenerBindHost("localApi", "192.168.1.10", { lanOptIn: true }).ok).toBe(false);
      expect(validateListenerBindHost("mcpServer", "0.0.0.0", { lanOptIn: true }).ok).toBe(false);

      // a2a & wyoming allow loopback by default
      expect(validateListenerBindHost("a2a", "::1").ok).toBe(true);
      expect(validateListenerBindHost("wyoming", "127.0.0.1").ok).toBe(true);

      // LAN bind fails closed unless lanOptIn === true
      expect(validateListenerBindHost("a2a", "192.168.1.25").ok).toBe(false);
      expect(validateListenerBindHost("wyoming", "10.0.0.12").ok).toBe(false);
      expect(validateListenerBindHost("a2a", "192.168.1.25", { lanOptIn: true })).toEqual({
        ok: true,
        host: "192.168.1.25",
        scope: "lan",
      });
      expect(validateListenerBindHost("wyoming", "10.0.0.12", { lanOptIn: true })).toEqual({
        ok: true,
        host: "10.0.0.12",
        scope: "lan",
      });

      // Unspecified, link-local/metadata, and public hosts remain rejected
      expect(validateListenerBindHost("a2a", "0.0.0.0", { lanOptIn: true, allowPublicHostPolicy: true }).ok).toBe(false);
      expect(validateListenerBindHost("wyoming", "169.254.169.254", { lanOptIn: true, allowPublicHostPolicy: true }).ok).toBe(false);
      expect(validateListenerBindHost("a2a", "8.8.8.8", { lanOptIn: true }).ok).toBe(false);
      expect(validateListenerBindHost("a2a", "8.8.8.8", { lanOptIn: true, allowPublicHostPolicy: true }).ok).toBe(true);
    });
  });

  describe("Host and Origin header validation", () => {
    it("rejects missing, spoofed, multi-header, userinfo, and wrong-port Host headers", () => {
      expect(
        validateHttpHostHeader(
          { headers: { host: "127.0.0.1:47822" } },
          { mode: "loopback", expectedPort: 47822 },
        ).ok,
      ).toBe(true);
      expect(
        validateHttpHostHeader(
          { headers: { host: "[::1]:47822" } },
          { mode: "loopback", expectedPort: 47822 },
        ).ok,
      ).toBe(true);

      for (const badHost of [
        undefined,
        "",
        "evil.com:47822",
        "192.168.1.5:47822",
        "127.0.0.1:9999",
        "127.0.0.1", // missing non-80/443 port
        "127.0.0.1@evil.com:47822",
        "::1:47822", // unbracketed IPv6
      ]) {
        const res = validateHttpHostHeader(
          { headers: { host: badHost } },
          { mode: "loopback", expectedPort: 47822 },
        );
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.status).toBe(403);
      }

      const arrayHost = validateHttpHostHeader(
        { headers: { host: ["127.0.0.1:47822", "evil.com"] as unknown as string } },
        { mode: "loopback", expectedPort: 47822 },
      );
      expect(arrayHost.ok).toBe(false);

      const dupRawHost = validateHttpHostHeader(
        {
          headers: { host: "127.0.0.1:47822" },
          rawHeaders: ["Host", "127.0.0.1:47822", "host", "evil.com:47822"],
        },
        { mode: "loopback", expectedPort: 47822 },
      );
      expect(dupRawHost.ok).toBe(false);
      if (!dupRawHost.ok) expect(dupRawHost.status).toBe(403);
    });

    it("allows absent Origin, allows exact same-port Origin, and blocks cross-origin / null / malformed Origins", () => {
      expect(validateHttpOriginHeader({ headers: {} }, { expectedPort: 47822 }).ok).toBe(true);
      expect(
        validateHttpOriginHeader(
          { headers: { origin: "http://127.0.0.1:47822" } },
          { expectedPort: 47822 },
        ).ok,
      ).toBe(true);
      expect(
        validateHttpOriginHeader(
          { headers: { origin: "http://localhost:47822" } },
          { expectedPort: 47822 },
        ).ok,
      ).toBe(true);

      for (const badOrigin of [
        "null",
        "",
        "not-a-url",
        "file://localhost",
        "https://evil.com",
        "http://localhost:3000",
        "http://user:pass@127.0.0.1:47822",
      ]) {
        const res = validateHttpOriginHeader(
          { headers: { origin: badOrigin } },
          { expectedPort: 47822 },
        );
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.status).toBe(403);
      }

      const dupRawOrigin = validateHttpOriginHeader(
        {
          headers: { origin: "http://127.0.0.1:47822" },
          rawHeaders: [
            "Origin",
            "http://127.0.0.1:47822",
            "origin",
            "https://evil.com",
          ],
        },
        { expectedPort: 47822 },
      );
      expect(dupRawOrigin.ok).toBe(false);
      if (!dupRawOrigin.ok) expect(dupRawOrigin.status).toBe(403);
    });
  });

  describe("ListenerTokenRegistry and MemoryAccessScope", () => {
    it("generates CSPRNG tokens, verifies via SHA-256 constant-time lookup, and hides secrets in summaries", () => {
      const tokA = generateListenerToken();
      const tokB = generateListenerToken();
      expect(tokA).toMatch(/^astra_tok_[A-Za-z0-9_-]{32,}$/);
      expect(tokA).not.toBe(tokB);
      expect(extractBearerToken(`Bearer ${tokA}`)).toBe(tokA);
      expect(extractBearerToken("Basic abc")).toBeNull();

      const registry = new ListenerTokenRegistry([
        {
          id: "reader-default",
          token: tokA,
          scopes: ["read:health", "read:memory"],
        },
        {
          id: "reader-alex-private",
          token: tokB,
          scopes: ALL_LOCAL_API_SCOPES,
          memoryScope: {
            namespaces: ["alex"],
            visibilities: ["public", "shared", "private"],
            kinds: ["fact"],
            allowEpisodes: false,
          },
        },
      ]);

      const verifiedA = registry.verify(tokA);
      expect(verifiedA).not.toBeNull();
      if (!verifiedA) throw new Error("Expected tokA to verify");
      expect(verifiedA.id).toBe("reader-default");
      expect(verifiedA.memoryScope.namespaces).toEqual([""]);
      expect(verifiedA.memoryScope.visibilities).toEqual(["public", "shared"]);
      expect(registry.hasScope(verifiedA, "read:memory")).toBe(true);
      expect(registry.hasScope(verifiedA, "read:tasks")).toBe(false);

      const verifiedB = registry.verify(tokB);
      expect(verifiedB?.id).toBe("reader-alex-private");
      expect(verifiedB?.memoryScope.allowEpisodes).toBe(false);

      expect(registry.verify("wrong-token")).toBeNull();

      const summariesJson = JSON.stringify(registry.summaries());
      expect(summariesJson).not.toContain(tokA);
      expect(summariesJson).not.toContain(tokB);
    });

    it("enforces namespace, visibility, sensitivity, and kind restrictions", () => {
      const defaultScope = normalizeMemoryAccessScope();
      expect(isMemoryInAccessScope({ kind: "fact" }, defaultScope)).toBe(true);
      expect(isMemoryInAccessScope({ kind: "fact", visibility: "public" }, defaultScope)).toBe(true);
      expect(isMemoryInAccessScope({ kind: "fact", visibility: "private" }, defaultScope)).toBe(false);
      expect(isMemoryInAccessScope({ kind: "fact", sensitivity: "sensitive" }, defaultScope)).toBe(false);
      expect(isMemoryInAccessScope({ kind: "fact", tags: ["private"] }, defaultScope)).toBe(false);
      expect(isMemoryInAccessScope({ kind: "fact", namespace: "alex" }, defaultScope)).toBe(false);

      const alexPrivateScope = normalizeMemoryAccessScope({
        namespaces: ["alex"],
        visibilities: ["shared", "private"],
        kinds: ["preference"],
      });
      expect(
        isMemoryInAccessScope(
          { kind: "preference", namespace: "alex", visibility: "private", sensitivity: "sensitive" },
          alexPrivateScope,
        ),
      ).toBe(true);
      expect(
        isMemoryInAccessScope(
          { kind: "fact", namespace: "alex", visibility: "private" },
          alexPrivateScope,
        ),
      ).toBe(false);

      // Monotonic visibility: visibility:public tag must NEVER downgrade explicit private/shared visibility
      const publicOnlyScope = normalizeMemoryAccessScope({ visibilities: ["public"] });
      const sharedOnlyScope = normalizeMemoryAccessScope({ visibilities: ["shared"] });
      const privateOnlyScope = normalizeMemoryAccessScope({ visibilities: ["private"] });

      expect(
        isMemoryInAccessScope(
          { kind: "fact", visibility: "private", tags: ["visibility:public"] },
          publicOnlyScope,
        ),
      ).toBe(false);
      expect(
        isMemoryInAccessScope(
          { kind: "fact", visibility: "private", tags: ["visibility:public"] },
          defaultScope,
        ),
      ).toBe(false);
      expect(
        isMemoryInAccessScope(
          { kind: "fact", visibility: "private", tags: ["visibility:public"] },
          privateOnlyScope,
        ),
      ).toBe(true);

      expect(
        isMemoryInAccessScope(
          { kind: "fact", visibility: "shared", tags: ["visibility:public"] },
          publicOnlyScope,
        ),
      ).toBe(false);
      expect(
        isMemoryInAccessScope(
          { kind: "fact", visibility: "shared", tags: ["visibility:public"] },
          sharedOnlyScope,
        ),
      ).toBe(true);

      // Undefined visibility can still adopt visibility:public unless private/sensitive/shared escalates it
      expect(
        isMemoryInAccessScope(
          { kind: "fact", tags: ["visibility:public"] },
          publicOnlyScope,
        ),
      ).toBe(true);
      expect(
        isMemoryInAccessScope(
          { kind: "fact", visibility: "public", tags: ["visibility:shared"] },
          publicOnlyScope,
        ),
      ).toBe(false);
      expect(
        isMemoryInAccessScope(
          { kind: "fact", visibility: "public", tags: ["Visibility:Shared"] },
          sharedOnlyScope,
        ),
      ).toBe(true);
      expect(
        isMemoryInAccessScope(
          { kind: "fact", tags: ["visibility:public", "visibility:shared"] },
          publicOnlyScope,
        ),
      ).toBe(false);
      expect(
        isMemoryInAccessScope(
          { kind: "fact", visibility: "private", tags: ["visibility:shared"] },
          sharedOnlyScope,
        ),
      ).toBe(false);
      expect(
        isMemoryInAccessScope(
          { kind: "fact", visibility: "public", tags: ["private"] },
          publicOnlyScope,
        ),
      ).toBe(false);
      expect(
        isMemoryInAccessScope(
          { kind: "fact", visibility: "public", sensitivity: "sensitive" },
          defaultScope,
        ),
      ).toBe(false);

      // Episode defaults: enabled only when un-namespaced/wildcard AND shared visibility included
      expect(defaultScope.allowEpisodes).toBe(true);
      expect(normalizeMemoryAccessScope({ namespaces: ["*"], visibilities: ["shared"] }).allowEpisodes).toBe(true);
      expect(normalizeMemoryAccessScope({ namespaces: ["work"] }).allowEpisodes).toBe(false);
      expect(normalizeMemoryAccessScope({ visibilities: ["public"] }).allowEpisodes).toBe(false);
      expect(normalizeMemoryAccessScope({ visibilities: [] }).allowEpisodes).toBe(false);
      expect(
        normalizeMemoryAccessScope({ namespaces: ["work"], allowEpisodes: true }).allowEpisodes,
      ).toBe(true);
    });

    it("persists optional visibility and sensitivity on MemoryStore.save()", async () => {
      const dir = mkdtempSync(join(tmpdir(), "astra-mem-vis-"));
      dirs.push(dir);
      const store = new MemoryStore(join(dir, "memory.json"));
      await store.load();
      const saved = await store.save({
        kind: "fact",
        text: "Private medical appointment note",
        provenanceClass: "owner_direct",
        namespace: "alex",
        visibility: "private",
        sensitivity: "sensitive",
      });
      expect(saved.memory.visibility).toBe("private");
      expect(saved.memory.sensitivity).toBe("sensitive");

      const reloaded = new MemoryStore(join(dir, "memory.json"));
      await reloaded.load();
      const loaded = reloaded.all("alex")[0];
      expect(loaded?.visibility).toBe("private");
      expect(loaded?.sensitivity).toBe("sensitive");
    });
  });

  describe("rate limiting, SSE client caps, and HTTP timeouts", () => {
    it("isolates per-client rate limits and bounds tracked keys", () => {
      let nowMs = 100_000;
      const limiter = new PerClientRateLimiter({
        limit: 2,
        windowMs: 60_000,
        maxKeys: 16,
        now: () => nowMs,
      });

      expect(normalizeClientIp("::ffff:127.0.0.1")).toBe("127.0.0.1");
      expect(limiter.consume("ip:127.0.0.1|tok:a").allowed).toBe(true);
      expect(limiter.consume("ip:127.0.0.1|tok:a").allowed).toBe(true);
      const blocked = limiter.consume("ip:127.0.0.1|tok:a");
      expect(blocked.allowed).toBe(false);
      expect(blocked.retryAfterSeconds).toBe(60);

      // Independent client is unaffected
      expect(limiter.consume("ip:127.0.0.1|tok:b").allowed).toBe(true);

      // Bounded key eviction when maxKeys=16 is exceeded
      for (let i = 0; i < 30; i += 1) {
        limiter.consume(`ip:10.0.0.${i}`);
      }
      expect(limiter.trackedKeyCount).toBeLessThanOrEqual(16);

      nowMs += 61_000;
      expect(limiter.consume("ip:127.0.0.1|tok:a").allowed).toBe(true);
    });

    it("caps SSE clients globally and per client and cleans up on close/backpressure", () => {
      const registry = new SseClientRegistry({
        maxClients: 3,
        maxPerClient: 2,
        heartbeatMs: 5_000,
        maxUnsentBytes: 1024,
      });

      const mkPair = (writableLength = 0) => {
        const req = new EventEmitter() as IncomingMessage;
        const writes: string[] = [];
        const res = new EventEmitter() as unknown as {
          writableLength: number;
          destroyed: boolean;
          writableEnded: boolean;
          writes: string[];
          write: (chunk: string) => boolean;
          end: () => unknown;
          destroy: () => unknown;
        };
        res.writableLength = writableLength;
        res.destroyed = false;
        res.writableEnded = false;
        res.writes = writes;
        res.write = (chunk: string) => {
          writes.push(chunk);
          return true;
        };
        res.end = () => {
          res.writableEnded = true;
          return res;
        };
        res.destroy = () => {
          res.destroyed = true;
          return res;
        };
        return { req, res: res as unknown as ServerResponse & { writableLength: number; destroyed: boolean; writableEnded: boolean; writes: string[] } };
      };

      const c1 = mkPair();
      const c2 = mkPair();
      const c3 = mkPair();
      const c4 = mkPair();

      expect(registry.tryAdd(c1.req, c1.res, "ip:1|tok:a", { id: "a" }).ok).toBe(true);
      expect(registry.tryAdd(c2.req, c2.res, "ip:1|tok:a", { id: "a" }).ok).toBe(true);

      const perClientOver = registry.tryAdd(c3.req, c3.res, "ip:1|tok:a", { id: "a" });
      expect(perClientOver.ok).toBe(false);
      if (!perClientOver.ok) expect(perClientOver.status).toBe(429);

      const otherOk = registry.tryAdd(c3.req, c3.res, "ip:1|tok:b", { id: "b" });
      expect(otherOk.ok).toBe(true);

      const globalOver = registry.tryAdd(c4.req, c4.res, "ip:1|tok:c", { id: "c" });
      expect(globalOver.ok).toBe(false);
      if (!globalOver.ok) expect(globalOver.status).toBe(503);

      c1.res.writableLength = 4096;
      const entryC1 = registry.entries()[0];
      if (!entryC1) throw new Error("Expected entryC1");
      expect(registry.writeFrame(entryC1, "data: hi\n\n")).toBe(false);
      expect(c1.res.destroyed).toBe(true);
      expect(registry.size).toBe(2);

      registry.closeAll();
      expect(registry.size).toBe(0);
    });

    it("applies hardened HTTP server timeouts and disables timeouts for SSE", () => {
      const server = {
        headersTimeout: 0,
        requestTimeout: 0,
        keepAliveTimeout: 0,
        maxHeadersCount: 0,
        maxConnections: 0,
      };
      applyHardenedHttpServerTimeouts(server as never);
      expect(server.headersTimeout).toBe(10_000);
      expect(server.requestTimeout).toBe(15_000);
      expect(server.keepAliveTimeout).toBe(5_000);
      expect(server.maxHeadersCount).toBe(40);
      expect(server.maxConnections).toBe(64);

      const cappedServer = {
        headersTimeout: 0,
        requestTimeout: 0,
        keepAliveTimeout: 0,
        maxHeadersCount: 0,
        maxConnections: 0,
      };
      applyHardenedHttpServerTimeouts(cappedServer as never, { maxConnections: 2 });
      expect(cappedServer.maxConnections).toBe(2);

      const minCappedServer = {
        headersTimeout: 0,
        requestTimeout: 0,
        keepAliveTimeout: 0,
        maxHeadersCount: 0,
        maxConnections: 0,
      };
      applyHardenedHttpServerTimeouts(minCappedServer as never, { maxConnections: 0 });
      expect(minCappedServer.maxConnections).toBe(1);

      const calls: number[] = [];
      disableSocketTimeoutForSse(
        { setTimeout: (ms: number) => calls.push(ms), socket: { setTimeout: (ms: number) => calls.push(ms) } } as never,
        { setTimeout: (ms: number) => calls.push(ms) } as never,
      );
      expect(calls).toEqual([0, 0, 0]);

      expect(buildHardenedHttpServerOptions()).toEqual({
        connectionsCheckingInterval: 1_000,
        headersTimeout: 10_000,
        requestTimeout: 15_000,
        keepAliveTimeout: 5_000,
        maxHeadersCount: 40,
      });
      expect(
        buildHardenedHttpServerOptions({ headersTimeoutMs: 150, requestTimeoutMs: 200 }),
      ).toEqual({
        connectionsCheckingInterval: 150,
        headersTimeout: 150,
        requestTimeout: 200,
        keepAliveTimeout: 5_000,
        maxHeadersCount: 40,
      });
      expect(
        buildHardenedHttpServerOptions({
          headersTimeoutMs: 150,
          requestTimeoutMs: 200,
          connectionsCheckingIntervalMs: 50,
        }).connectionsCheckingInterval,
      ).toBe(50);
    });
  });
});
