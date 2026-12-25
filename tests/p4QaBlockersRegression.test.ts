import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Brain } from "../src/core/brain.ts";
import { CompanionStateStore } from "../src/core/companionState.ts";
import { ConfigStore, SETTINGS_LOCKED_NOTHING_SAVED } from "../src/core/config.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { MemoryStore } from "../src/core/memory.ts";
import {
  buildMissionLeaseRpcHandlers,
  MissionExecutorLeaseManager,
} from "../src/core/missionLease.ts";
import { PeerStateSyncEngine } from "../src/core/peerSync.ts";
import { ResourceGovernor } from "../src/core/resourceGovernor.ts";
import { Station } from "../src/core/station.ts";
import {
  encodeVoiceAudioFrame,
  encodeWsFrame,
  VOICE_WS_CLOSE_HANDS_OFF,
  WsFrameDecoder,
} from "../src/core/stationVoiceStream.ts";
import { HerStore } from "../src/core/store.ts";
import { MemorySyncBridge } from "../src/core/sync/memorySyncBridge.ts";
import { DEFAULT_MODEL_FRAMING, overHerPx } from "../src/shared/spatialStage.ts";
import {
  decodeOpusFramesTo16kMono,
  wrapRawOpusPacketsInOgg,
} from "../src/core/voiceWav.ts";
import {
  applyExpressiveGpuTtsPatch,
  buildExpressiveGpuTtsSettingsView,
  registerVoiceHardwareIpc,
} from "../src/main/settingsHandlers/voiceHardwareIpc.ts";
import { AutoUpdaterController } from "../src/main/signedUpdater.ts";
import { NATIVE_VOICE_IPC_CHANNELS } from "../src/shared/nativeVoiceIpc.ts";
import type { SettingsBridge, SettingsView } from "../src/shared/settings.ts";
import { readModuleTreeSync } from "./helpers/readModuleTree.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const REPO_ROOT = resolve(import.meta.dirname, "..");

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeEd25519Keypair(): { publicKeyPem: string; privateKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

function makeDomWindow(html: string): Window {
  const win = new Window();
  win.document.documentElement.innerHTML = html;
  cleanups.push(async () => {
    await win.happyDOM.close();
  });
  return win;
}

async function importRendererModule<T>(relPath: string): Promise<T> {
  // Computed specifier keeps DOM-typed renderer code out of tsconfig.node.json.
  const specifier = join(REPO_ROOT, relPath);
  return (await import(/* @vite-ignore */ specifier)) as T;
}

function httpsCall(
  port: number,
  method: string,
  path: string,
  opts: { token?: string; session?: string; body?: unknown } = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const bodyStr = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  return new Promise((resolveReq, rejectReq) => {
    const req = httpsRequest(
      {
        hostname: "127.0.0.1",
        port,
        method,
        path,
        rejectUnauthorized: false,
        agent: false,
        headers: {
          Host: `127.0.0.1:${port}`,
          ...(bodyStr
            ? {
                "Content-Type": "application/json",
                "Content-Length": String(Buffer.byteLength(bodyStr)),
              }
            : {}),
          ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
          ...(opts.session ? { "X-Session": opts.session } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: Record<string, unknown>;
          try {
            json = JSON.parse(text) as Record<string, unknown>;
          } catch {
            json = {};
          }
          resolveReq({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on("error", rejectReq);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

function connectVoiceWs(opts: {
  port: number;
  token: string;
  session: string;
}): Promise<{
  socket: TLSSocket;
  frames: Array<{ opcode: number; payload: Buffer }>;
  waitForFrame: (
    predicate: (frame: { opcode: number; payload: Buffer }) => boolean,
    timeoutMs?: number,
  ) => Promise<{ opcode: number; payload: Buffer }>;
  sendText: (obj: Record<string, unknown>) => void;
  sendBinary: (buf: Buffer) => void;
  closeCode: Promise<number | null>;
}> {
  return new Promise((resolveConn, rejectConn) => {
    const wsKey = randomBytes(16).toString("base64");
    const socket = tlsConnect({
      host: "127.0.0.1",
      port: opts.port,
      rejectUnauthorized: false,
    });
    let upgraded = false;
    let headBuf = Buffer.alloc(0);
    const decoder = new WsFrameDecoder({ requireMasked: false });
    const frames: Array<{ opcode: number; payload: Buffer }> = [];
    const waiters: Array<{
      predicate: (frame: { opcode: number; payload: Buffer }) => boolean;
      resolve: (frame: { opcode: number; payload: Buffer }) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }> = [];
    let resolveCloseCode!: (code: number | null) => void;
    const closeCode = new Promise<number | null>((r) => {
      resolveCloseCode = r;
    });
    let observedCloseCode: number | null = null;

    const pushFrame = (frame: { opcode: number; payload: Buffer }): void => {
      if (frame.opcode === 0x8 && frame.payload.length >= 2) {
        observedCloseCode = frame.payload.readUInt16BE(0);
      }
      frames.push(frame);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i];
        if (w && w.predicate(frame)) {
          clearTimeout(w.timer);
          waiters.splice(i, 1);
          w.resolve(frame);
        }
      }
    };

    const sendMasked = (opcode: number, payload: Buffer): void => {
      const mask = randomBytes(4);
      const masked = Buffer.allocUnsafe(payload.length);
      for (let i = 0; i < payload.length; i += 1) {
        masked[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
      }
      const len = payload.length;
      let header: Buffer;
      if (len < 126) {
        header = Buffer.alloc(2);
        header[0] = 0x80 | (opcode & 0x0f);
        header[1] = 0x80 | len;
      } else {
        header = Buffer.alloc(4);
        header[0] = 0x80 | (opcode & 0x0f);
        header[1] = 0x80 | 126;
        header.writeUInt16BE(len, 2);
      }
      socket.write(Buffer.concat([header, mask, masked]));
    };

    socket.on("secureConnect", () => {
      const lines = [
        "GET /api/voice/stream HTTP/1.1",
        `Host: 127.0.0.1:${opts.port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${wsKey}`,
        "Sec-WebSocket-Version: 13",
        `Authorization: Bearer ${opts.token}`,
        `X-Session: ${opts.session}`,
        "",
        "",
      ];
      socket.write(lines.join("\r\n"));
    });

    socket.on("data", (chunk: Buffer) => {
      if (!upgraded) {
        headBuf = Buffer.concat([headBuf, chunk]);
        const idx = headBuf.indexOf("\r\n\r\n");
        if (idx === -1) return;
        const headerText = headBuf.subarray(0, idx).toString("utf8");
        if (!headerText.startsWith("HTTP/1.1 101")) {
          rejectConn(new Error(`WS upgrade failed: ${headerText.split("\r\n")[0]}`));
          socket.destroy();
          return;
        }
        upgraded = true;
        const remainder = headBuf.subarray(idx + 4);
        resolveConn({
          socket,
          frames,
          waitForFrame: (predicate, timeoutMs = 8_000) => {
            const existing = frames.find(predicate);
            if (existing) return Promise.resolve(existing);
            return new Promise((res, rej) => {
              const timer = setTimeout(() => {
                rej(new Error("Timed out waiting for WebSocket frame."));
              }, timeoutMs);
              waiters.push({ predicate, resolve: res, reject: rej, timer });
            });
          },
          sendText: (obj) => sendMasked(0x1, Buffer.from(JSON.stringify(obj), "utf8")),
          sendBinary: (buf) => sendMasked(0x2, buf),
          closeCode,
        });
        if (remainder.length > 0) {
          for (const frame of decoder.push(remainder).messages) pushFrame(frame);
        }
        return;
      }
      for (const frame of decoder.push(chunk).messages) pushFrame(frame);
    });

    socket.on("close", () => {
      resolveCloseCode(observedCloseCode);
    });
    socket.on("error", (err) => {
      if (!upgraded) rejectConn(err);
    });
  });
}

describe("Phase 4 Unified QA Regression Suite (9 P1 Blockers + 7 Minors)", () => {
  // ---------- BLOCKER-1 ----------
  it("[BLOCKER-1] keeps 0 static top-level ML/image runtime imports in source and built out/ bundles, and resolves brain setup without getLlama()", async () => {
    const mlImportRe =
      /^import\s+(?!type\b).*?from\s+["'](onnxruntime-node|@huggingface\/transformers|kokoro-js|node-llama-cpp|sharp)["']/gm;

    const checkedSources = [
      "src/core/household.ts",
      "src/core/helperModelDownload.ts",
      "src/core/voice/daemonVoice.ts",
      "src/core/voice/lightVoice.ts",
      "src/core/voice/listener.ts",
      "src/core/crossDevice.ts",
      "src/core/ocr.ts",
      "src/core/platform/linux.ts",
      "src/core/sight.ts",
      "src/core/som.ts",
      "src/core/visionSidecar.ts",
    ];
    for (const rel of checkedSources) {
      const siblingDir = join(REPO_ROOT, rel.replace(/\.ts$/, ""));
      const files = [
        rel,
        ...(existsSync(siblingDir)
          ? readdirSync(siblingDir)
              .filter((name) => name.endsWith(".ts"))
              .map((name) => `${rel.replace(/\.ts$/, "")}/${name}`)
          : []),
      ];
      for (const fileRel of files) {
        const content = readFileSync(join(REPO_ROOT, fileRel), "utf8");
        expect(content.match(mlImportRe), `${fileRel} must not statically import ML/image runtimes`).toBeNull();
      }
    }

    for (const dirRel of ["out/main", "out/chunks"]) {
      const absDir = join(REPO_ROOT, dirRel);
      if (!existsSync(absDir)) continue;
      for (const entry of readdirSync(absDir)) {
        if (!entry.endsWith(".js")) continue;
        const content = readFileSync(join(absDir, entry), "utf8");
        expect(
          content.match(mlImportRe),
          `${dirRel}/${entry} must have 0 top-level static ML/image imports`,
        ).toBeNull();
      }
    }

    // resolveModelForSetup() must use ResourceGovernor / hardwareProfile and NEVER call getLlama() on cold boot.
    const tmp = await makeTempDir("astra-b1-engine-");
    const hw = {
      totalVramBytes: 16 * 1024 ** 3,
      freeVramBytes: 14 * 1024 ** 3,
      systemRamBytes: 32 * 1024 ** 3,
      unifiedMemory: false,
      gpuName: "Test GPU 16GB",
      cpuThreads: 16,
      activeGameOrRender: false,
    };
    const governor = new ResourceGovernor({
      hardwareProfile: hw,
    });
    const hwProbe = vi.fn(async () => hw);
    const engine = new LocalEngine({
      modelsDir: tmp,
      choice: "auto",
      contextSize: 4096,
      idleUnloadMs: 0,
      onStatus: () => undefined,
      resourceGovernor: governor,
      hardwareProfile: hwProbe,
    });
    const diskCheck = await engine.checkDiskSpaceFor("auto");
    expect(typeof diskCheck.enough).toBe("boolean");
    expect(diskCheck.label.length).toBeGreaterThan(0);
    expect((engine as unknown as { llama: unknown }).llama).toBeNull();
  });

  // ---------- BLOCKER-2 ----------
  it("[BLOCKER-2] keeps .controls-island clear of #mission-hud-pill, which leaves nothing behind when it goes", async () => {
    const win = makeDomWindow(`<body>
      <div id="mission-hud-pill" hidden>
        <button id="mission-hud-toggle" type="button"></button>
        <span id="mission-hud-step"></span>
        <span id="mission-hud-controls">
          <button id="mission-hud-pause" type="button"></button>
          <button id="mission-hud-cancel" type="button"></button>
        </span>
      </div>
    </body>`);
    const doc = win.document;
    const { createMissionHudController } = await importRendererModule<{
      createMissionHudController: (elements: Record<string, unknown>) => {
        update: (ev: Record<string, unknown> | null) => void;
        unmount: () => void;
      };
    }>("src/renderer/src/stageHud.ts");

    const ctrl = createMissionHudController({
      root: doc.getElementById("mission-hud-pill"),
      toggleBtn: doc.getElementById("mission-hud-toggle"),
      stepLabel: doc.getElementById("mission-hud-step"),
      controlsWrap: doc.getElementById("mission-hud-controls"),
      pauseResumeBtn: doc.getElementById("mission-hud-pause"),
      cancelBtn: doc.getElementById("mission-hud-cancel"),
    });
    const root = doc.getElementById("mission-hud-pill") as { hidden: boolean } | null;
    expect(root?.hidden).toBe(true);

    ctrl.update({
      missionId: "m-hud-1",
      status: "running",
      activeStepTitle: "Build project",
      stepIndex: 0,
      totalSteps: 2,
    });
    expect(root?.hidden).toBe(false);

    ctrl.update({ missionId: "m-hud-1", status: "cancelled" });
    expect(root?.hidden).toBe(true);

    ctrl.update({ missionId: "m-hud-2", status: "paused", activeStepTitle: "Paused step" });
    expect(root?.hidden).toBe(false);
    ctrl.unmount();
    expect(root?.hidden).toBe(true);

    // The buttons stand above her head, whatever her size; the pill stands at her feet.
    const css = readFileSync(join(REPO_ROOT, "src/renderer/src/style.css"), "utf8");
    const above = /\n\.controls-island \{[^}]*bottom: calc\(var\(--over-her\) - (\d+)px\)/.exec(css);
    const pill = /\n\.mission-hud-pill \{[^}]*bottom: (\d+)px/.exec(css);
    const smallest = overHerPx({ ...DEFAULT_MODEL_FRAMING, scale: 0.45 });
    const room = smallest - Number(above?.[1]) - Number(pill?.[1]);
    expect(room).toBeGreaterThanOrEqual(120);
  });

  // ---------- BLOCKER-3 ----------
  it("[BLOCKER-3] validates, persists, and seals write-only Expressive GPU Voice settings and preserves unsaved UI drafts on refresh", async () => {
    const tmp = await makeTempDir("astra-b3-voice-");
    const cfg = new ConfigStore(join(tmp, "config.json"));
    await cfg.load();
    const validPin = "a".repeat(64);

    // Rejects missing R-2 consent
    expect(() =>
      applyExpressiveGpuTtsPatch(cfg.value.voice.expressiveGpuTts, {
        mode: "local_gpu",
        userConsented: false,
        endpointUrl: "http://127.0.0.1:9090",
      }),
    ).toThrow(/consent/i);

    // Rejects non-loopback host in local-gpu mode
    expect(() =>
      applyExpressiveGpuTtsPatch(cfg.value.voice.expressiveGpuTts, {
        mode: "local-gpu",
        userConsented: true,
        endpointUrl: "http://192.168.1.50:9090",
      }),
    ).toThrow(/loopback/i);

    // Rejects plaintext HTTP or missing 64-hex pin in lan-pinned mode
    expect(() =>
      applyExpressiveGpuTtsPatch(cfg.value.voice.expressiveGpuTts, {
        mode: "pinned_lan_https",
        userConsented: true,
        endpointUrl: "http://192.168.1.50:8443",
        pinnedCertSha256: validPin,
      }),
    ).toThrow(/https/i);
    expect(() =>
      applyExpressiveGpuTtsPatch(cfg.value.voice.expressiveGpuTts, {
        mode: "lan-pinned",
        userConsented: true,
        endpointUrl: "https://192.168.1.50:8443",
        pinnedCertSha256: "deadbeef",
      }),
    ).toThrow(/64-hex|pin/i);

    // Valid pinned LAN HTTPS with write-only authToken persists & never leaks token in view
    const saved1 = applyExpressiveGpuTtsPatch(cfg.value.voice.expressiveGpuTts, {
      mode: "pinned_lan_https",
      userConsented: true,
      endpointUrl: "https://192.168.1.50:8443",
      pinnedCertSha256: validPin.toUpperCase(),
      authToken: "top-secret-gpu-token-999",
    });
    expect(saved1.mode).toBe("lan-pinned");
    expect(saved1.enabled).toBe(true);
    expect(saved1.authToken).toBe("top-secret-gpu-token-999");

    const view1 = buildExpressiveGpuTtsSettingsView(saved1);
    expect(view1.hasAuthToken).toBe(true);
    expect(JSON.stringify(view1)).not.toContain("top-secret-gpu-token-999");

    // Blank authToken preserves existing secret on same origin
    const saved2 = applyExpressiveGpuTtsPatch(saved1, {
      mode: "lan-pinned",
      userConsented: true,
      endpointUrl: "https://192.168.1.50:8443",
      pinnedCertSha256: validPin,
      authToken: "",
    });
    expect(saved2.authToken).toBe("top-secret-gpu-token-999");

    // Explicit clearAuthToken removes the secret
    const saved3 = applyExpressiveGpuTtsPatch(saved2, {
      clearAuthToken: true,
    });
    expect(saved3.authToken).toBe("");
    expect(buildExpressiveGpuTtsSettingsView(saved3).hasAuthToken).toBe(false);

    // Changing origin clears old secret unless new token is given
    const saved4 = applyExpressiveGpuTtsPatch(saved1, {
      endpointUrl: "https://192.168.1.99:8443",
      pinnedCertSha256: validPin,
    });
    expect(saved4.authToken).toBe("");

    // UI test: refreshing status MUST NOT wipe unsaved form draft; Save button persists via bridge.save
    const win = makeDomWindow(`<body><section id="sec-voice"></section></body>`);
    const prevDoc = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = win.document;
    try {
      const { mountPhase1ControlCenterPanels } = await importRendererModule<{
        mountPhase1ControlCenterPanels: (bridge: SettingsBridge) => unknown;
      }>("src/renderer/src/settings/phase1Panels.ts");

      const savedPatches: unknown[] = [];
      const bridge = {
        save: vi.fn(async (patch: unknown) => {
          savedPatches.push(patch);
          return {
            expressiveGpuTts: {
              enabled: true,
              userConsented: true,
              mode: "lan-pinned",
              engine: "qwen3-tts",
              endpointUrl: "https://192.168.1.50:8443",
              pinnedCertSha256: validPin,
              hasAuthToken: true,
            },
          } as unknown as SettingsView;
        }),
        getExpressiveTtsStatus: vi.fn(async () => ({
          enabled: false,
          userConsented: false,
          mode: "off" as const,
          engine: "qwen3-tts" as const,
          activeBackend: "onnx-kokoro" as const,
          endpointScope: "none" as const,
          tlsPinned: false,
          pinPrefix: null,
          vramTier: "16gb" as const,
          lastFallbackReason: "disabled" as const,
          lastLatencyMs: null,
          lastError: null,
          updatedAtMs: Date.now(),
        })),
      } as unknown as SettingsBridge;

      mountPhase1ControlCenterPanels(bridge);
      await new Promise((r) => setTimeout(r, 20));

      const modeSel = win.document.getElementById("voice-expressive-mode") as unknown as {
        value: string;
        dispatchEvent: (e: Event) => boolean;
      };
      const consent = win.document.getElementById("voice-expressive-consent") as unknown as {
        checked: boolean;
        dispatchEvent: (e: Event) => boolean;
      };
      const endpoint = win.document.getElementById("voice-expressive-endpoint") as unknown as {
        value: string;
        dispatchEvent: (e: Event) => boolean;
      };
      const pin = win.document.getElementById("voice-expressive-pin") as unknown as {
        value: string;
        dispatchEvent: (e: Event) => boolean;
      };
      const token = win.document.getElementById("voice-expressive-token") as unknown as {
        value: string;
        dispatchEvent: (e: Event) => boolean;
      };
      const refreshBtn = win.document.getElementById("voice-expressive-refresh") as unknown as {
        click: () => void;
      };
      const saveBtn = win.document.getElementById("voice-expressive-save") as unknown as {
        click: () => void;
      };

      modeSel.value = "lan-pinned";
      modeSel.dispatchEvent(new win.Event("change") as unknown as Event);
      consent.checked = true;
      consent.dispatchEvent(new win.Event("change") as unknown as Event);
      endpoint.value = "https://192.168.1.50:8443";
      endpoint.dispatchEvent(new win.Event("input") as unknown as Event);
      pin.value = validPin;
      pin.dispatchEvent(new win.Event("input") as unknown as Event);
      token.value = "draft-token-abc";
      token.dispatchEvent(new win.Event("input") as unknown as Event);

      // Clicking Refresh MUST preserve every unsaved field
      refreshBtn.click();
      await new Promise((r) => setTimeout(r, 20));
      expect(modeSel.value).toBe("lan-pinned");
      expect(consent.checked).toBe(true);
      expect(endpoint.value).toBe("https://192.168.1.50:8443");
      expect(pin.value).toBe(validPin);
      expect(token.value).toBe("draft-token-abc");

      // Clicking Save invokes bridge.save with expressiveGpuTts patch and clears write-only token input
      saveBtn.click();
      await vi.waitFor(() => {
        expect(savedPatches).toHaveLength(1);
      });
      expect(savedPatches[0]).toMatchObject({
        expressiveGpuTts: {
          enabled: true,
          userConsented: true,
          mode: "lan-pinned",
          endpointUrl: "https://192.168.1.50:8443",
          pinnedCertSha256: validPin,
          authToken: "draft-token-abc",
        },
      });
      expect(token.value).toBe("");
    } finally {
      (globalThis as { document?: unknown }).document = prevDoc;
    }

    const settingsIpcSrc = readFileSync(join(REPO_ROOT, "src/main/settingsIpc.ts"), "utf8");
    expect(settingsIpcSrc).toContain("SETTINGS_LOCKED_NOTHING_SAVED");
    expect(settingsIpcSrc).toContain("applyExpressiveGpuTtsPatch");
    expect(SETTINGS_LOCKED_NOTHING_SAVED.length).toBeGreaterThan(10);
  });

  // ---------- BLOCKER-4 ----------
  it("[BLOCKER-4] replicates CompanionState with version: 1 so inbound mergeFromPeer succeeds", async () => {
    const tmp = await makeTempDir("astra-b4-sync-");
    const kpA = makeEd25519Keypair();
    const kpB = makeEd25519Keypair();
    const sharedKey = randomBytes(32);

    const encA = new EncryptedStore({ dataDir: join(tmp, "a"), passphrase: "test-passphrase-b4-a" });
    const storeA = new HerStore(join(tmp, "a", "astra.db"), { encryptedStore: encA });
    cleanups.push(async () => storeA.close());
    const memA = new MemoryStore(join(tmp, "a", "memory.json"));
    const engA = new PeerStateSyncEngine({
      nodeId: "node-a",
      privateKeyPem: kpA.privateKeyPem,
      publicKeyPem: kpA.publicKeyPem,
      sharedSecret: sharedKey,
      trustedPeers: { "node-b": kpB.publicKeyPem },
    });
    const bridgeA = new MemorySyncBridge({
      store: storeA,
      memoryStore: memA,
      syncEngine: engA,
      encryptedStore: encA,
    });

    const encB = new EncryptedStore({ dataDir: join(tmp, "b"), passphrase: "test-passphrase-b4-b" });
    const storeB = new HerStore(join(tmp, "b", "astra.db"), { encryptedStore: encB });
    cleanups.push(async () => storeB.close());
    const memB = new MemoryStore(join(tmp, "b", "memory.json"));
    const engB = new PeerStateSyncEngine({
      nodeId: "node-b",
      privateKeyPem: kpB.privateKeyPem,
      publicKeyPem: kpB.publicKeyPem,
      sharedSecret: sharedKey,
      trustedPeers: { "node-a": kpA.publicKeyPem },
    });
    const bridgeB = new MemorySyncBridge({
      store: storeB,
      memoryStore: memB,
      syncEngine: engB,
      encryptedStore: encB,
    });

    const futureIso = new Date(Date.now() + 60_000).toISOString();
    const pub = bridgeA.publishCompanionState({
      mood: "focused",
      energy: "bright",
      trustTier: "trusted",
      recentTopic: "shipping phase 4 cleanly",
      updatedAt: futureIso,
    });
    expect(pub.ok).toBe(true);

    const delta = engA.exportEncryptedEnvelope();
    expect(engB.importEncryptedEnvelope(delta).ok).toBe(true);
    const applied = await bridgeB.applyRemoteChanges();
    expect(applied.applied).toBeGreaterThanOrEqual(1);

    const replicas = bridgeB.getReplicatedCompanionStates();
    expect(replicas).toHaveLength(1);
    const firstReplica = replicas[0];
    expect(firstReplica?.version).toBe(1);

    const compB = new CompanionStateStore(join(tmp, "b", "companion-state.json"));
    await compB.load();
    const merged = await compB.mergeFromPeer(firstReplica, { peerNodeId: "node-a" });
    expect(merged.merged).toBe(true);
    expect(merged.rejectedReason).toBeUndefined();
    expect(merged.state.mood).toBe("focused");
    expect(merged.state.energy).toBe("bright");
    expect(merged.state.trustTier).toBe("trusted");
    expect(merged.state.recentTopic).toBe("shipping phase 4 cleanly");
  });

  // ---------- BLOCKER-5 ----------
  it("[BLOCKER-5] propagates standalone desktop setHandsOff to station.setHandsOff and drops active voice WS immediately", async () => {
    const mainIdxSrc = readFileSync(join(REPO_ROOT, "src/main/index.ts"), "utf8");
    const setHandsOffBlock = mainIdxSrc.slice(
      mainIdxSrc.indexOf("async function setHandsOff("),
      mainIdxSrc.indexOf("async function setHandsOff(") + 1200,
    );
    expect(setHandsOffBlock).toContain("daemon?.getReach()?.station?.setHandsOff(off)");

    const dir = await makeTempDir("astra-b5-station-");
    const station = new Station({
      dir,
      port: 0,
      mdns: false,
      localAddresses: () => ["127.0.0.1"],
      onSay: () => true,
      onStop: () => undefined,
      passwordCost: 1 << 14,
    });
    await station.start();
    cleanups.push(async () => station.stop());
    const port = Number(new URL(station.addresses()[0] ?? "").port);
    expect(port).toBeGreaterThan(0);
    await station.setAccount("owner", "StrongPass!123");
    const code = station.beginPairing().code;
    const paired = await httpsCall(port, "POST", "/pair", { body: { code, name: "Phone" } });
    const token = String(paired.json["token"]);
    const signed = await httpsCall(port, "POST", "/sign-in", {
      token,
      body: { username: "owner", password: "StrongPass!123" },
    });
    const session = String(signed.json["session"]);

    const ws = await connectVoiceWs({ port, token, session });
    ws.sendText({ type: "start", codec: "opus", sampleRate: 48_000, frameMs: 20 });
    await ws.waitForFrame((f) => f.opcode === 0x1 && f.payload.toString("utf8").includes('"started"'));

    station.setHandsOff(true);
    expect(await ws.closeCode).toBe(VOICE_WS_CLOSE_HANDS_OFF);
  });

  // ---------- BLOCKER-6 ----------
  it("[BLOCKER-6] populates #tailscale-mesh-wizard-root Trust Ledger from SettingsView devices & sync peers", async () => {
    const settingsSrc = readFileSync(join(REPO_ROOT, "src/renderer/src/settings.ts"), "utf8");
    expect(settingsSrc).toContain("meshWizardHandle = mountTailscaleMeshWizardById(");
    expect(settingsSrc).toContain("meshWizardHandle?.setTrustLedgerDevices(buildTrustLedgerDevices(view))");

    const win = makeDomWindow(`<body><div id="tailscale-mesh-wizard-root"></div></body>`);
    const prevDoc = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = win.document;
    try {
      const { mountTailscaleMeshWizardById } = await importRendererModule<{
        mountTailscaleMeshWizardById: (
          api: Record<string, unknown>,
          rootId?: string,
          opts?: Record<string, unknown>,
        ) => { setTrustLedgerDevices: (devices: readonly Record<string, unknown>[]) => void } | null;
      }>("src/renderer/src/settings/tailscaleMeshWizard.ts");

      const revoked: string[] = [];
      const handle = mountTailscaleMeshWizardById(
        {
          discoverMesh: async () => ({
            ok: true,
            bestKind: "lan",
            candidates: [],
            stationRunning: true,
            fingerprint: "a".repeat(64),
          }),
          createMeshPairing: async () => ({
            ok: true,
            code: "123456",
            expiresAt: Date.now() + 60_000,
            pairingUri: "astra://pair",
            qrMatrix: { size: 1, modules: [true] },
            address: "https://127.0.0.1:47821",
            fingerprint: "a".repeat(64),
            meshKind: "lan",
          }),
        },
        undefined,
        {
          autoDiscover: false,
          revokeEverywhere: async (id: string) => {
            revoked.push(id);
            return { ok: true, deviceId: id };
          },
        },
      );
      expect(handle).not.toBeNull();
      handle?.setTrustLedgerDevices([
        {
          id: "dev-pixel-9",
          name: "Pixel 9 Pro",
          platform: "android",
          transport: "tailscale",
          certSha256: "b".repeat(64),
          certPinned: true,
        },
        {
          id: "peer-laptop-2",
          name: "Work Laptop",
          platform: "laptop",
          role: "sync-peer",
          transport: "lan",
          certSha256: "c".repeat(64),
          certPinned: true,
        },
      ]);
      const rootText = win.document.getElementById("tailscale-mesh-wizard-root")?.textContent ?? "";
      expect(rootText).toContain("Pixel 9 Pro");
      expect(rootText).toContain("Work Laptop");
      const revokeBtn = win.document.querySelector(
        'button[aria-label="Revoke Pixel 9 Pro everywhere"]',
      ) as unknown as { click: () => void } | null;
      expect(revokeBtn).not.toBeNull();
      revokeBtn?.click();
      expect(revoked).toEqual(["dev-pixel-9"]);
    } finally {
      (globalThis as { document?: unknown }).document = prevDoc;
    }
  });

  // ---------- BLOCKER-7 & MINOR-7 ----------
  it("[BLOCKER-7 & MINOR-7] awaits missionLease.ensureLoaded() across restart and ignores caller-supplied peerPublicKey on applyRemote", async () => {
    const tmp = await makeTempDir("astra-b7-lease-");
    const kpOwner = makeEd25519Keypair();
    const kpAttacker = makeEd25519Keypair();
    const leaseFile = join(tmp, "mission-lease.json");

    const mgr1 = new MissionExecutorLeaseManager({
      nodeId: "pc-alpha",
      privateKeyPem: kpOwner.privateKeyPem,
      publicKeyPem: kpOwner.publicKeyPem,
      filePath: leaseFile,
    });
    const l1 = await mgr1.acquireLease("m-restart-1", 0);
    const l2 = await mgr1.acquireLease("m-restart-1", 1);
    await mgr1.flush();
    expect(l1.epoch).toBe(1);
    expect(l2.epoch).toBe(2);

    // Fresh manager after restart WITHOUT explicit load() — RPC handler MUST ensureLoaded() first!
    const mgr2 = new MissionExecutorLeaseManager({
      nodeId: "pc-alpha",
      privateKeyPem: kpOwner.privateKeyPem,
      publicKeyPem: kpOwner.publicKeyPem,
      filePath: leaseFile,
      peerPublicKeys: {},
    });
    const rpcs = buildMissionLeaseRpcHandlers(() => mgr2);
    const listRpc = rpcs["missionLease.list"];
    const acquireRpc = rpcs["missionLease.acquire"];
    const applyRemoteRpc = rpcs["missionLease.applyRemote"];
    expect(listRpc).toBeDefined();
    expect(acquireRpc).toBeDefined();
    expect(applyRemoteRpc).toBeDefined();

    const listed = (await listRpc?.({})) as { leases: Array<{ epoch: number }> };
    expect(listed.leases).toHaveLength(1);
    expect(listed.leases[0]?.epoch).toBe(2);

    const l3 = (await acquireRpc?.({
      missionId: "m-restart-1",
      checkpointSeq: 2,
    })) as { epoch: number };
    expect(l3.epoch).toBe(3);

    // MINOR-7: Forged remote lease accompanied by caller-supplied peerPublicKey MUST be rejected!
    const attackerMgr = new MissionExecutorLeaseManager({
      nodeId: "pc-attacker",
      privateKeyPem: kpAttacker.privateKeyPem,
      publicKeyPem: kpAttacker.publicKeyPem,
    });
    const forged = await attackerMgr.acquireLease("m-restart-1", 99);
    const applyRes = (await applyRemoteRpc?.({
      lease: { ...forged, epoch: 99 },
      peerPublicKey: kpAttacker.publicKeyPem,
    })) as { ok: boolean; status: number; code: string };
    expect(applyRes.ok).toBe(false);
    expect(applyRes.status).toBe(401);

    const handlersSrc = readFileSync(
      join(REPO_ROOT, "src/daemon/handlers/syncConnectorsHandlers.ts"),
      "utf8",
    );
    expect(handlersSrc).toContain("multiPcMesh.missionLease.ensureLoaded()");
  });

  // ---------- BLOCKER-8 ----------
  it("[BLOCKER-8] clears revocationRecords and persisted sync_meta when re-trusting a revoked peer so restart & gossip do not re-revoke", async () => {
    const tmp = await makeTempDir("astra-b8-retrust-");
    const kpA = makeEd25519Keypair();
    const kpB = makeEd25519Keypair();
    const sharedKey = randomBytes(32);

    const enc = new EncryptedStore({ dataDir: tmp, passphrase: "test-passphrase-b8" });
    const store1 = new HerStore(join(tmp, "astra.db"), { encryptedStore: enc });
    const mem1 = new MemoryStore(join(tmp, "memory.json"));
    const eng1 = new PeerStateSyncEngine({
      nodeId: "node-a",
      privateKeyPem: kpA.privateKeyPem,
      publicKeyPem: kpA.publicKeyPem,
      sharedSecret: sharedKey,
    });
    const bridge1 = new MemorySyncBridge({
      store: store1,
      memoryStore: mem1,
      syncEngine: eng1,
      encryptedStore: enc,
    });

    eng1.trustPeer("peer-b", kpB.publicKeyPem);
    expect(bridge1.revokeDevice("peer-b", "lost device")).toBe(true);
    expect(eng1.isPeerRevoked("peer-b")).toBe(true);
    expect(eng1.gossipRevocations().some((r) => r.revokedNodeId === "peer-b")).toBe(true);

    // Owner explicitly re-pairs peer-b
    eng1.trustPeer("peer-b", kpB.publicKeyPem, { allowReTrustRevoked: true });
    bridge1.clearPeerRevocation("peer-b");
    expect(eng1.isPeerRevoked("peer-b")).toBe(false);
    expect(eng1.gossipRevocations().some((r) => r.revokedNodeId === "peer-b")).toBe(false);
    store1.close();

    // Restart: reopen DB + fresh engine & bridge — peer-b MUST remain NOT revoked!
    const store2 = new HerStore(join(tmp, "astra.db"), { encryptedStore: enc });
    cleanups.push(async () => store2.close());
    const eng2 = new PeerStateSyncEngine({
      nodeId: "node-a",
      privateKeyPem: kpA.privateKeyPem,
      publicKeyPem: kpA.publicKeyPem,
      sharedSecret: sharedKey,
    });
    const bridge2 = new MemorySyncBridge({
      store: store2,
      memoryStore: mem1,
      syncEngine: eng2,
      encryptedStore: enc,
    });
    expect(eng2.isPeerRevoked("peer-b")).toBe(false);
    expect(eng2.gossipRevocations().some((r) => r.revokedNodeId === "peer-b")).toBe(false);
    expect(bridge2).toBeDefined();
  });

  // ---------- BLOCKER-9 ----------
  it("[BLOCKER-9] decodes streamed Opus frames on Station -> onVoice -> onPtt -> reply audio + reply-end, and fixes Android MainActivity end-of-speech lifecycle", async () => {
    const silentOpusPacket = Buffer.from([0xf8, 0xff, 0xfe]);
    const ogg = wrapRawOpusPacketsInOgg([silentOpusPacket, silentOpusPacket, silentOpusPacket], {
      sampleRate: 48_000,
      frameMs: 20,
    });
    expect(ogg.subarray(0, 4).toString("ascii")).toBe("OggS");
    expect(ogg.includes(Buffer.from("OpusHead", "ascii"))).toBe(true);
    expect(ogg.includes(Buffer.from("OpusTags", "ascii"))).toBe(true);

    let hasFfmpeg: boolean;
    try {
      execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
      hasFfmpeg = true;
    } catch {
      hasFfmpeg = false;
    }
    if (hasFfmpeg) {
      const decoded = await decodeOpusFramesTo16kMono([
        silentOpusPacket,
        silentOpusPacket,
        silentOpusPacket,
      ]);
      expect(decoded.length).toBeGreaterThan(0);
    }

    // End-to-end Station /api/voice/stream Opus turn WITHOUT onVoiceStreamTurn override
    const dir = await makeTempDir("astra-b9-opus-");
    let decodedFrameCount = 0;
    const station = new Station({
      dir,
      port: 0,
      mdns: false,
      localAddresses: () => ["127.0.0.1"],
      passwordCost: 1 << 14,
      onSay: () => true,
      onStop: () => undefined,
      decodeOpusFrames: async (packets) => {
        decodedFrameCount = packets.length;
        return new Float32Array(1600);
      },
      onVoice: async (samples) => {
        expect(samples.length).toBe(1600);
        return "status report please";
      },
      onPtt: async ({ transcript }) => ({
        reply: `Acknowledged: ${transcript}`,
      }),
      synthesizeVoiceReply: async () => [Buffer.from([0xaa, 0xbb, 0xcc, 0xdd])],
    });
    await station.start();
    cleanups.push(async () => station.stop());
    const port = Number(new URL(station.addresses()[0] ?? "").port);
    expect(port).toBeGreaterThan(0);
    await station.setAccount("owner", "StrongPass!123");
    const code = station.beginPairing().code;
    const paired = await httpsCall(port, "POST", "/pair", { body: { code, name: "Android" } });
    const token = String(paired.json["token"]);
    const signed = await httpsCall(port, "POST", "/sign-in", {
      token,
      body: { username: "owner", password: "StrongPass!123" },
    });
    const session = String(signed.json["session"]);

    const ws = await connectVoiceWs({ port, token, session });
    // Reply audio is sent to a raw Opus client only when it asks what it will be (the PC sends PCM16).
    ws.sendText({
      type: "start",
      codec: "opus",
      sampleRate: 48_000,
      frameMs: 20,
      replyCodec: "pcm16",
      replySampleRate: 24_000,
    });
    await ws.waitForFrame((f) => f.opcode === 0x1 && f.payload.toString("utf8").includes('"started"'));
    ws.sendBinary(encodeVoiceAudioFrame("opus", 1, silentOpusPacket));
    ws.sendBinary(encodeVoiceAudioFrame("opus", 2, silentOpusPacket));
    ws.sendText({ type: "end" });

    const binaryReply = await ws.waitForFrame((f) => f.opcode === 0x2);
    expect(binaryReply.payload.length).toBeGreaterThan(0);
    const replyEnd = await ws.waitForFrame(
      (f) => f.opcode === 0x1 && f.payload.toString("utf8").includes('"reply-end"'),
    );
    const parsedEnd = JSON.parse(replyEnd.payload.toString("utf8")) as Record<string, unknown>;
    expect(parsedEnd["transcript"]).toBe("status report please");
    expect(parsedEnd["reply"]).toBe("Acknowledged: status report please");
    expect(decodedFrameCount).toBe(2);
    ws.socket.end(encodeWsFrame(0x8, Buffer.alloc(0)));

    // Static checks on the Android talk screen & Reach forwarding
    const talkJava = readFileSync(
      join(REPO_ROOT, "phone-app/java/app/astranavi/station/TalkScreen.java"),
      "utf8",
    );
    const clickStart = talkJava.indexOf("private void talkLive()");
    expect(clickStart).toBeGreaterThan(-1);
    const clickBlock = talkJava.slice(clickStart, talkJava.indexOf("\n    }\n", clickStart));
    expect(clickBlock).toContain("existing.isCapturing()");
    expect(clickBlock).toContain("existing.sendEndOfSpeech()");
    expect(clickBlock).not.toMatch(/existing\.(?:close|disconnect)\(/);
    // Hanging up is a button of its own next to the round one.
    expect(talkJava).toContain("R.string.ptt_stream_disconnect_button");

    const reachSrc = readFileSync(join(REPO_ROOT, "src/core/reach.ts"), "utf8");
    expect(reachSrc).toContain("onVoiceStreamTurn");
    expect(reachSrc).toContain("decodeOpusFrames");
    expect(reachSrc).toContain("synthesizeVoiceReply");
  });

  // ---------- MINOR-1 ----------
  it("[MINOR-1] persists signedUpdater boot-health outside dataDir, wires launchInstallerAndQuit + inhibitor replay, and keeps 0 autoUpdater identifiers", async () => {
    const tmp = await makeTempDir("astra-m1-updater-");
    const stagingDir = join(tmp, "cache-updates");
    const dataPath = join(tmp, "sealed-data");
    await mkdir(stagingDir, { recursive: true });
    await mkdir(dataPath, { recursive: true });

    let clock = 1_700_000_000_000;
    const c1 = new AutoUpdaterController({
      currentVersion: "1.0.1",
      stagingDir,
      dataDir: dataPath,
      nowMs: () => clock,
    });
    expect(c1.recordBootAttempt("1.0.0").rollbackRecommended).toBe(false);
    await c1.flushBootHealth();

    // Rapid restart 3s later -> crash #1
    clock += 3_000;
    const c2 = new AutoUpdaterController({
      currentVersion: "1.0.1",
      stagingDir,
      dataDir: dataPath,
      nowMs: () => clock,
    });
    expect(c2.recordBootAttempt("1.0.0").consecutiveRapidCrashes).toBe(1);
    await c2.flushBootHealth();

    // Rapid restart 4s later -> crash #2 -> rollback recommended!
    clock += 4_000;
    const c3 = new AutoUpdaterController({
      currentVersion: "1.0.1",
      stagingDir,
      dataDir: dataPath,
      nowMs: () => clock,
    });
    const res3 = c3.recordBootAttempt("1.0.0");
    expect(res3.consecutiveRapidCrashes).toBe(2);
    expect(res3.rollbackRecommended).toBe(true);
    c3.markBootHealthy();
    await c3.flushBootHealth();
    expect(c3.shouldOfferRollback().rollbackRecommended).toBe(false);

    const mainSrc = readModuleTreeSync(REPO_ROOT, "src/main/index.ts");
    expect(mainSrc).toContain('stagingDir: join(userCacheDir(), "updates")');
    expect(mainSrc).toContain("launchInstallerAndQuit:");
    expect(mainSrc).toContain("replayUpdaterInhibitors();");
    expect(mainSrc).not.toMatch(/\bautoUpdater\b/);
  });

  // ---------- MINOR-2 ----------
  it("[MINOR-2] enforces assertDataUnlocked fail-closed on selectMicDevice IPC", async () => {
    const tmp = await makeTempDir("astra-m2-mic-");
    const cfg = new ConfigStore(join(tmp, "config.json"));
    await cfg.load();
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const selectSpy = vi.fn();

    const electronMod = await import("electron");
    const origHandle = electronMod.ipcMain.handle;
    (electronMod.ipcMain as unknown as { handle: typeof origHandle }).handle = ((
      channel: string,
      fn: (...args: unknown[]) => unknown,
    ) => {
      handlers.set(channel, fn);
    }) as typeof origHandle;
    try {
      registerVoiceHardwareIpc({
        config: cfg,
        assertSettingsWindow: () => undefined,
        assertDataUnlocked: (label) => {
          throw new Error(`LOCKED:${label}`);
        },
        settingsView: () => ({}) as SettingsView,
        reach: () => null,
        getStationAccountAtRest: () => null,
        rereadStationAccount: async () => undefined,
        clearResetAsked: () => undefined,
        selectMicDevice: selectSpy,
      });
    } finally {
      (electronMod.ipcMain as unknown as { handle: typeof origHandle }).handle = origHandle;
    }

    const micHandler = handlers.get(NATIVE_VOICE_IPC_CHANNELS.micDevicePreference);
    expect(micHandler).toBeDefined();
    await expect(micHandler?.({}, { preferredDeviceId: "usb-mic-1" })).rejects.toThrow(
      /LOCKED:updating microphone preference/,
    );
    expect(selectSpy).not.toHaveBeenCalled();
  });

  // ---------- MINOR-3 ----------
  it("[MINOR-3] skips preference auto-injection in Brain.notesFor() on tainted turns", async () => {
    const tmp = await makeTempDir("astra-m3-tainted-");
    const config = new ConfigStore(join(tmp, "config.json"));
    await config.load();
    const memory = new MemoryStore(join(tmp, "memory.json"));
    await memory.save({
      kind: "preference",
      text: "Captain wants any steps given as a numbered list, never as a paragraph.",
    });
    const environment: EnvironmentFacts = {
      userName: "captain",
      home: tmp,
      workspace: tmp,
      osName: "Linux",
      desktop: "KDE",
      commands: new Set(),
    };
    const brain = new Brain({
      config,
      engine: {
        ready: true,
        prompt: async () => "",
        stop: () => undefined,
        clear: () => undefined,
        getHistory: () => [],
        setHistory: () => undefined,
      } as unknown as LocalEngine,
      environment,
      historyFile: join(tmp, "history.json"),
      memory,
      emit: () => undefined,
    });

    const notesFor = (
      brain as unknown as {
        notesFor: (
          message: string,
          opts: { tainted: boolean; leavesMachine: boolean },
        ) => Promise<{ text: string } | null>;
      }
    ).notesFor.bind(brain);

    const clean = await notesFor("How do I make a cup of tea step by step?", {
      tainted: false,
      leavesMachine: false,
    });
    expect(clean?.text ?? "").toContain("numbered list");

    const tainted = await notesFor("How do I make a cup of tea step by step?", {
      tainted: true,
      leavesMachine: false,
    });
    expect(tainted?.text ?? "").not.toContain("numbered list");
  });

  // ---------- MINOR-4 ----------
  it("[MINOR-4] keeps Quick Jump Esc button compact in CSS and suppresses Ctrl+K while #onboarding-wizard is visible", async () => {
    const css = readFileSync(join(REPO_ROOT, "src/renderer/src/settings.css"), "utf8");
    expect(css).toMatch(/\.cc-quick-jump-head\s+button\s*\{[^}]*width:\s*auto/);

    const win = makeDomWindow(`<body>
      <div id="onboarding-wizard"></div>
      <div id="cc-quick-jump-overlay" hidden>
        <input id="cc-quick-jump-input" type="search" />
        <button id="cc-quick-jump-close" type="button">Esc</button>
        <div id="cc-quick-jump-list"></div>
        <div id="cc-quick-jump-empty"></div>
      </div>
      <nav class="cc-tabs">
        <button data-cc-tab="companion" aria-selected="true"></button>
      </nav>
      <section id="sec-voice" data-cc-panel="companion"></section>
    </body>`);
    const prevDoc = (globalThis as { document?: unknown }).document;
    const prevWin = (globalThis as { window?: unknown }).window;
    (globalThis as { document?: unknown }).document = win.document;
    (globalThis as { window?: unknown }).window = win;
    try {
      const { wireControlCenterTabs } = await importRendererModule<{
        wireControlCenterTabs: () => unknown;
      }>("src/renderer/src/settings/controlCenterTabs.ts");
      wireControlCenterTabs();

      const wizard = win.document.getElementById("onboarding-wizard") as unknown as {
        hidden: boolean;
      };
      const quickJump = win.document.getElementById("cc-quick-jump-overlay") as unknown as {
        hidden: boolean;
      };

      wizard.hidden = false;
      win.document.dispatchEvent(
        new win.KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }),
      );
      expect(quickJump.hidden).toBe(true);

      wizard.hidden = true;
      win.document.dispatchEvent(
        new win.KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }),
      );
      expect(quickJump.hidden).toBe(false);
    } finally {
      (globalThis as { document?: unknown }).document = prevDoc;
      (globalThis as { window?: unknown }).window = prevWin;
    }
  });

  // ---------- MINOR-5 & MINOR-6 ----------
  it("[MINOR-5 & MINOR-6] increments revocation epoch only once when Station onDeviceRevoked already fired and forwards attached-mode revokeDeviceEverywhere via RPC", async () => {
    const dir = await makeTempDir("astra-m5-revoke-");
    const kpA = makeEd25519Keypair();
    const eng = new PeerStateSyncEngine({
      nodeId: "node-a",
      privateKeyPem: kpA.privateKeyPem,
      publicKeyPem: kpA.publicKeyPem,
      sharedSecret: randomBytes(32),
    });
    const station = new Station({
      dir,
      port: 0,
      mdns: false,
      localAddresses: () => ["127.0.0.1"],
      passwordCost: 1 << 14,
      onSay: () => true,
      onStop: () => undefined,
      onDeviceRevoked: (ev) => {
        eng.issueRevocationRecord(ev.deviceId, ev.reason);
      },
    });
    await station.start();
    cleanups.push(async () => station.stop());

    const res = await station.revokeDeviceEverywhere("phone-1", { reason: "lost" });
    expect(res.hookNotified).toBe(true);
    const rev = eng.gossipRevocations().find((r) => r.revokedNodeId === "phone-1");
    expect(rev?.epoch).toBe(1);

    const runtimeSrc = readFileSync(join(REPO_ROOT, "src/daemon/runtime.ts"), "utf8");
    const revokeBlock = runtimeSrc.slice(
      runtimeSrc.indexOf("async revokeDeviceEverywhere("),
      runtimeSrc.indexOf("async revokeDeviceEverywhere(") + 900,
    );
    expect(revokeBlock).toContain("let gossipQueued = stationResult?.hookNotified === true;");
    expect(revokeBlock).toContain("if (!gossipQueued)");

    expect(runtimeSrc).toContain('"devices.revokeEverywhere":');
    const mainSrc = readFileSync(join(REPO_ROOT, "src/main/index.ts"), "utf8");
    const settingsDepsSrc = readFileSync(
      join(REPO_ROOT, "src/main/bootstrap/settingsControllerDeps.ts"),
      "utf8",
    );
    expect(mainSrc).toContain("buildSettingsControllerDeps");
    const revokeIdx = settingsDepsSrc.indexOf("revokeDeviceEverywhere: async (");
    expect(revokeIdx).toBeGreaterThan(-1);
    const mainRevokeBlock = settingsDepsSrc.slice(revokeIdx, revokeIdx + 450);
    expect(mainRevokeBlock).toContain('attachedClient.call("devices.revokeEverywhere"');
  });
});
