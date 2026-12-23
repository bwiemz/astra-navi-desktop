import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import https from "node:https";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { checkCatalogPins, scanRepoForBannedV93Assets } from "../scripts/check-catalog-pins.mjs";
import {
  AMBIENT_RELIGHTING_BUDGET_MS,
  AmbientRelightingEngine,
  ICT_FACEKIT_RELIGHTING_METADATA,
} from "../src/core/ambientRelighting.ts";
import { Brain } from "../src/core/brain.ts";
import {
  auditV93SpatialAvatarSbom,
  V93_SPATIAL_AVATAR_PINS,
  validateCatalogEntryPin,
} from "../src/core/catalogPinning.ts";
import { ConfigStore } from "../src/core/config.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  auditErasureCanaryResiduals,
  executeCryptographicErasure,
  verifyErasureCascadeReceipt,
} from "../src/core/erasureCascade.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import { MemoryStore } from "../src/core/memory.ts";
import {
  ROOM_TWIN_MAX_RAM_BYTES,
  ROOM_TWIN_MAX_VRAM_BYTES,
  ResourceGovernor,
} from "../src/core/resourceGovernor.ts";
import {
  assertRoomTwinLoopbackUrl,
  euclidean3dMeters,
  parseSpatialLmLayoutOutput,
  ROOM_DIGITAL_TWIN_COMPARTMENT_ID,
  ROOM_DIGITAL_TWIN_SEALED_FILE,
  RoomDigitalTwin,
  RoomDigitalTwinError,
  type RoomTwinObservationInput,
} from "../src/core/roomDigitalTwin.ts";
import { Station } from "../src/core/station.ts";
import {
  StereoArSessionController,
  XREAL_AURA_STEREO_PROFILE,
} from "../src/core/stereoArSession.ts";
import { createRoomTwinHandlers } from "../src/daemon/handlers/roomTwinHandlers.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { readStageEmbodimentConfig } from "../src/main/bootstrap/stageRuntimeHelpers.ts";
import {
  applyAmbientRelightingToggleToBabylonScene,
  applyAmbientRoomProbeToBabylonScene,
} from "../src/renderer/src/stage/lightingAndFx.ts";
import type {
  RoomTwinActionResult,
  RoomTwinSnapshotView,
} from "../src/shared/v93RoomTwinIpc.ts";
import { testLimit } from "./helpers/testLimit.ts";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, "..");

const activeDirs: string[] = [];
const activeDaemons: AstraDaemon[] = [];
const activeStations: Station[] = [];

afterEach(async () => {
  while (activeStations.length > 0) {
    const st = activeStations.pop();
    if (st) await st.stop().catch(() => undefined);
  }
  while (activeDaemons.length > 0) {
    const d = activeDaemons.pop();
    if (d) await d.stop().catch(() => undefined);
  }
  while (activeDirs.length > 0) {
    const dir = activeDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function pickFreePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        rejectPort(new Error("Could not allocate loopback port"));
        return;
      }
      const { port } = addr;
      srv.close(() => resolvePort(port));
    });
  });
}

function pinnedHttpsJson(
  port: number,
  expectedCertSha256: string,
  path: string,
  options: {
    method?: string;
    token?: string;
    session?: string;
    body?: Record<string, unknown>;
  } = {},
): Promise<{ status: number; json: Record<string, unknown>; tlsProtocol: string | null }> {
  return new Promise((resolveReq, rejectReq) => {
    const bodyStr = options.body ? JSON.stringify(options.body) : "";
    const req = https.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: options.method ?? "GET",
        ecdhCurve: "X25519MLKEM768:X25519",
        rejectUnauthorized: false,
        checkServerIdentity: (_host, cert) => {
          const actual = createHash("sha256").update(cert.raw).digest("hex").toUpperCase();
          if (actual !== expectedCertSha256) {
            return new Error(`PRE_TRANSMIT_TLS_PIN_MISMATCH: expected ${expectedCertSha256}, got ${actual}`);
          }
          return undefined;
        },
        headers: {
          ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
          ...(options.session ? { "X-Session": options.session } : {}),
          ...(bodyStr
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(bodyStr, "utf8"),
              }
            : {}),
        },
      },
      (res) => {
        const sock = res.socket as { getProtocol?: () => string | null } | null;
        const tlsProtocol = sock && typeof sock.getProtocol === "function" ? sock.getProtocol() : null;
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let parsed: Record<string, unknown>;
          try {
            parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
          } catch {
            parsed = { raw };
          }
          resolveReq({
            status: res.statusCode ?? 0,
            json: parsed,
            tlsProtocol,
          });
        });
      },
    );
    req.on("error", rejectReq);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

function memoryKeyring() {
  const map = new Map<string, Buffer>();
  return {
    getSecret: (id: string) => {
      const v = map.get(id);
      return v ? Buffer.from(v) : null;
    },
    setSecret: (id: string, secret: Buffer) => {
      map.set(id, Buffer.from(secret));
    },
  };
}

function makePrng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

interface SyntheticRoomItem {
  readonly label: string;
  readonly aliases: readonly string[];
  readonly roomZone: string;
  readonly trueCenter: readonly [number, number, number];
  readonly halfExtent: readonly [number, number, number];
  readonly yawRad: number;
  readonly isRecallTarget: boolean;
  readonly query?: string;
}

function buildCluttered50ObjectRoom(): SyntheticRoomItem[] {
  const targets: SyntheticRoomItem[] = [
    {
      label: "soldering iron",
      aliases: ["iron", "hakko"],
      roomZone: "desk_workbench",
      trueCenter: [1.12, 0.78, -0.42],
      halfExtent: [0.11, 0.03, 0.03],
      yawRad: 0.35,
      isRecallTarget: true,
      query: "Where did I leave my soldering iron?",
    },
    {
      label: "AirPods",
      aliases: ["earbuds", "airpods case"],
      roomZone: "nightstand",
      trueCenter: [-1.85, 0.56, 0.9],
      halfExtent: [0.03, 0.025, 0.015],
      yawRad: 0.1,
      isRecallTarget: true,
      query: "Where are my AirPods?",
    },
    {
      label: "notebook",
      aliases: ["lab journal", "sketchbook"],
      roomZone: "desk_left",
      trueCenter: [-0.45, 0.76, -0.35],
      halfExtent: [0.11, 0.015, 0.15],
      yawRad: -0.2,
      isRecallTarget: true,
      query: "Where did I put my notebook?",
    },
    {
      label: "USB-C hub",
      aliases: ["dock", "dongle"],
      roomZone: "desk_right",
      trueCenter: [0.64, 0.76, -0.52],
      halfExtent: [0.06, 0.012, 0.025],
      yawRad: 0.0,
      isRecallTarget: true,
      query: "Where is my USB-C hub?",
    },
    {
      label: "multimeter",
      aliases: ["fluke meter", "voltmeter"],
      roomZone: "desk_workbench",
      trueCenter: [1.45, 0.8, -0.28],
      halfExtent: [0.05, 0.025, 0.09],
      yawRad: 0.4,
      isRecallTarget: true,
      query: "Where did I leave my multimeter?",
    },
    {
      label: "coffee mug",
      aliases: ["ceramic cup", "mug"],
      roomZone: "desk_right",
      trueCenter: [0.52, 0.81, -0.18],
      halfExtent: [0.045, 0.055, 0.045],
      yawRad: 0.0,
      isRecallTarget: true,
      query: "Where is my coffee mug?",
    },
    {
      label: "house keys",
      aliases: ["keychain", "keys"],
      roomZone: "entry_tray",
      trueCenter: [-2.1, 0.88, -1.65],
      halfExtent: [0.04, 0.01, 0.025],
      yawRad: 0.7,
      isRecallTarget: true,
      query: "Where did I drop my house keys?",
    },
    {
      label: "headphones",
      aliases: ["over-ear headset", "studio cans"],
      roomZone: "bookshelf_top",
      trueCenter: [-1.15, 1.48, -1.2],
      halfExtent: [0.1, 0.11, 0.05],
      yawRad: -0.5,
      isRecallTarget: true,
      query: "Where are my headphones?",
    },
    {
      label: "reading glasses",
      aliases: ["eyeglasses", "spectacles"],
      roomZone: "nightstand",
      trueCenter: [-1.62, 0.57, 1.05],
      halfExtent: [0.075, 0.02, 0.03],
      yawRad: 0.25,
      isRecallTarget: true,
      query: "Where did I leave my reading glasses?",
    },
    {
      label: "precision screwdriver",
      aliases: ["hex driver", "screwdriver"],
      roomZone: "desk_workbench",
      trueCenter: [0.95, 0.76, -0.6],
      halfExtent: [0.08, 0.012, 0.012],
      yawRad: 1.1,
      isRecallTarget: true,
      query: "Where is my precision screwdriver?",
    },
  ];

  const clutterZones = ["desk_left", "desk_right", "desk_workbench", "bookshelf_top", "nightstand"];
  const clutterNames = [
    "oscilloscope probe",
    "breadboard",
    "solder spool",
    "flux syringe",
    "wire stripper",
    "caliper",
    "tweezers",
    "logic analyzer",
    "raspberry pi",
    "power supply",
    "desk lamp",
    "mechanical keyboard",
    "trackball mouse",
    "coaster",
    "water bottle",
    "pen holder",
    "sticky notes",
    "binder clips",
    "stapler",
    "ethernet switch",
    "ssd enclosure",
    "sd card reader",
    "hdmi cable",
    "displayport adapter",
    "power strip",
    "label maker",
    "thermal paste",
    "heat shrink tube",
    "kapton tape",
    "microfiber cloth",
    "lens cleaner",
    "webcam mount",
    "boom arm clamp",
    "audio interface",
    "midi pad",
    "bookend",
    "reference manual",
    "charging brick",
    "bluetooth speaker",
    "humidity sensor",
  ];

  const clutter: SyntheticRoomItem[] = clutterNames.map((name, i) => ({
    label: name,
    aliases: [],
    roomZone: clutterZones[i % clutterZones.length] ?? "desk_left",
    trueCenter: [
      Number((-1.8 + (i % 10) * 0.42).toFixed(3)),
      Number((0.55 + Math.floor(i / 20) * 0.45).toFixed(3)),
      Number((-1.4 + Math.floor((i % 20) / 5) * 0.65).toFixed(3)),
    ],
    halfExtent: [0.06, 0.04, 0.05],
    yawRad: Number((((i % 7) - 3) * 0.2).toFixed(3)),
    isRecallTarget: false,
  }));

  return [...targets, ...clutter];
}

function makeNoisyObs(
  item: SyntheticRoomItem,
  rng: () => number,
  ts: number,
  engineSource: "clio" | "spatiallm-qwen-0.5b" = "clio",
): RoomTwinObservationInput {
  // +/- 5 cm per-frame RGB-D noise -> multi-frame confidence fusion converges tightly well under 15 cm
  const nx = (rng() - 0.5) * 0.1;
  const ny = (rng() - 0.5) * 0.08;
  const nz = (rng() - 0.5) * 0.1;
  const cx = item.trueCenter[0] + nx;
  const cy = item.trueCenter[1] + ny;
  const cz = item.trueCenter[2] + nz;
  const [hx, hy, hz] = item.halfExtent;
  return {
    objectLabel: item.label,
    aliases: item.aliases,
    roomZone: item.roomZone,
    bbox: {
      minX: Number((cx - hx).toFixed(4)),
      minY: Number((cy - hy).toFixed(4)),
      minZ: Number((cz - hz).toFixed(4)),
      maxX: Number((cx + hx).toFixed(4)),
      maxY: Number((cy + hy).toFixed(4)),
      maxZ: Number((cz + hz).toFixed(4)),
      yawRad: item.yawRad,
    },
    lastSeenTs: ts,
    confidence: Number((0.82 + rng() * 0.15).toFixed(3)),
    engineSource,
  };
}

describe("Phase v9.3 Track 1: Encrypted 3D Room Digital Twin, FLAME-Free Relighting, SBOM Gate & Tethered Stereo AR", () => {
  it(
    "(a) 50-object cluttered room sweep recalls 10 everyday items >= 85% with <= 15 cm 3D bbox error within < 1.5 GB VRAM / < 2 GB RAM, zeroizes volatile RAM frames, blocks non-loopback network, and auto-pauses in Game Mode",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "astra-v93-sweep-"));
      activeDirs.push(dir);
      const enc = new EncryptedStore({
        dataDir: dir,
        keyring: memoryKeyring(),
        secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      });
      const governor = new ResourceGovernor({
        vramBudgetProfile: "16gb",
      });

      let gamingActive = false;
      const twin = new RoomDigitalTwin({
        dataDir: dir,
        encryptedStore: enc,
        resourceGovernor: governor,
        enabled: false, // Default OFF!
        isGameModeActive: () => gamingActive,
      });

      // Default OFF refuses ingestion AND zeroizes volatile RAM frame in finally
      const disabledBuf = new Uint8Array(4_096).fill(0xab);
      await expect(
        twin.ingestVolatileObservationFrame(disabledBuf, () => []),
      ).rejects.toMatchObject({ code: "ROOM_TWIN_DISABLED" });
      expect(disabledBuf.every((b) => b === 0)).toBe(true);
      expect(existsSync(join(dir, ROOM_DIGITAL_TWIN_SEALED_FILE))).toBe(false);

      twin.setEnabled(true);

      // SpatialLM-Qwen-0.5B (CC-BY-4.0) is strictly opt-in
      const optInBuf = new Uint8Array(1_024).fill(0xcd);
      await expect(
        twin.ingestVolatileObservationFrame(optInBuf, () => [], {
          engineSource: "spatiallm-qwen-0.5b",
        }),
      ).rejects.toMatchObject({ code: "ROOM_TWIN_SPATIALLM_NOT_OPTED_IN" });
      expect(optInBuf.every((b) => b === 0)).toBe(true);

      // Hard budget cap rejection (>= 1.5 GB VRAM or >= 2.0 GB RAM)
      const overCapBuf = new Uint8Array(512).fill(0xef);
      await expect(
        twin.ingestVolatileObservationFrame(overCapBuf, () => [], {
          requestedVramBytes: ROOM_TWIN_MAX_VRAM_BYTES + 100_000_000,
          requestedRamBytes: 512_000_000,
        }),
      ).rejects.toMatchObject({ code: "ROOM_TWIN_BUDGET_EXCEEDED" });
      expect(overCapBuf.every((b) => b === 0)).toBe(true);

      const overRamBuf = new Uint8Array(512).fill(0xee);
      await expect(
        twin.ingestVolatileObservationFrame(overRamBuf, () => [], {
          requestedVramBytes: 400_000_000,
          requestedRamBytes: ROOM_TWIN_MAX_RAM_BYTES + 100_000_000,
        }),
      ).rejects.toMatchObject({ code: "ROOM_TWIN_BUDGET_EXCEEDED" });
      expect(overRamBuf.every((b) => b === 0)).toBe(true);

      // Non-finite / negative VRAM & RAM budgets fail closed (NaN/Infinity/-1 must never bypass caps)
      for (const badReq of [
        { requestedVramBytes: Number.NaN, requestedRamBytes: 100_000_000 },
        { requestedVramBytes: Number.POSITIVE_INFINITY, requestedRamBytes: 100_000_000 },
        { requestedVramBytes: -1, requestedRamBytes: 100_000_000 },
        { requestedVramBytes: 100_000_000, requestedRamBytes: Number.NaN },
      ]) {
        const nanBuf = new Uint8Array(256).fill(0xaa);
        await expect(
          twin.ingestVolatileObservationFrame(nanBuf, () => [], badReq),
        ).rejects.toMatchObject({ code: "ROOM_TWIN_BUDGET_EXCEEDED" });
        expect(nanBuf.every((b) => b === 0)).toBe(true);
      }

      // Extractor failure still zeroizes raw volatile RAM frame buffer in finally!
      const crashBuf = new Uint8Array(2_048).fill(0x77);
      await expect(
        twin.ingestVolatileObservationFrame(crashBuf, () => {
          throw new Error("simulated local depth extractor fault");
        }),
      ).rejects.toThrow("simulated local depth extractor fault");
      expect(crashBuf.every((b) => b === 0)).toBe(true);

      // Raw media payloads inside observation records fail closed
      await expect(
        twin.upsertObservation({
          objectLabel: "camera test",
          roomZone: "desk",
          bbox: { minX: 0, minY: 0, minZ: 0, maxX: 0.1, maxY: 0.1, maxZ: 0.1 },
          confidence: 0.9,
          imageBase64: "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
        } as unknown as RoomTwinObservationInput),
      ).rejects.toMatchObject({ code: "ROOM_TWIN_RAW_MEDIA_FORBIDDEN" });

      // Strict loopback-only network isolation (0 outbound traffic)
      expect(assertRoomTwinLoopbackUrl("http://127.0.0.1:8765/clio")).toBe("http://127.0.0.1:8765/clio");
      expect(assertRoomTwinLoopbackUrl("http://localhost:8765")).toBe("http://localhost:8765");
      expect(assertRoomTwinLoopbackUrl("http://[::1]:8765")).toBe("http://[::1]:8765");
      for (const badUrl of [
        "https://evil.example/upload",
        "http://192.168.1.44:8765/clio",
        "http://127.0.0.1.evil.com:8765/clio",
        "http://user:pass@127.0.0.1:8765/clio",
      ]) {
        expect(() => twin.setEndpointUrl(badUrl)).toThrow(RoomDigitalTwinError);
      }

      // Run 5-frame volatile-RAM RGB-D sweep over 50 cluttered desk/room objects (Clio + opt-in SpatialLM)
      const roomItems = buildCluttered50ObjectRoom();
      expect(roomItems).toHaveLength(50);
      const rng = makePrng(0x9301_cafe);
      const baseTs = Date.now() - 60_000;

      for (let frameIdx = 0; frameIdx < 5; frameIdx += 1) {
        const frameBuf = new Uint8Array(64 * 48 * 3).fill(0x5a + frameIdx);
        const res = await twin.ingestVolatileObservationFrame(
          frameBuf,
          (volatileFrame) => {
            expect(volatileFrame.byteLength).toBe(64 * 48 * 3);
            expect(volatileFrame[0]).toBe(0x5a + frameIdx);
            return roomItems.map((item) => makeNoisyObs(item, rng, baseTs + frameIdx * 1_000, "clio"));
          },
          { engineSource: "clio" },
        );
        expect(res.ok).toBe(true);
        expect(res.paused).toBe(false);
        expect(res.fusedObjects).toHaveLength(50);
        expect(res.allocatedVramBytes).toBeLessThan(ROOM_TWIN_MAX_VRAM_BYTES);
        expect(res.allocatedRamBytes).toBeLessThan(ROOM_TWIN_MAX_RAM_BYTES);
        // Frame buffer MUST be 100% zeroized immediately after return
        expect(frameBuf.every((b) => b === 0)).toBe(true);
      }

      // Enable opt-in SpatialLM-Qwen-0.5B and parse a real layout output block
      twin.setSpatialLmOptIn(true);
      const spatialLmRaw = [
        "bbox(soldering iron, 1.13, 0.78, -0.41, 0.34, 0.22, 0.06, 0.06, desk_workbench, 0.94)",
        "bbox(AirPods, -1.84, 0.56, 0.91, 0.10, 0.06, 0.05, 0.03, nightstand, 0.95)",
      ].join("\n");
      const parsedLm = parseSpatialLmLayoutOutput(spatialLmRaw);
      expect(parsedLm).toHaveLength(2);
      const lmFrame = new Uint8Array(2_048).fill(0x33);
      const lmRes = await twin.ingestVolatileObservationFrame(lmFrame, () => parsedLm, {
        engineSource: "spatiallm-qwen-0.5b",
      });
      expect(lmRes.ok).toBe(true);
      expect(lmRes.allocatedVramBytes).toBeLessThan(ROOM_TWIN_MAX_VRAM_BYTES);
      expect(lmRes.allocatedRamBytes).toBeLessThan(ROOM_TWIN_MAX_RAM_BYTES);
      expect(lmFrame.every((b) => b === 0)).toBe(true);

      // Evaluate 10 everyday recall queries: >= 85% recall AND <= 15 cm (0.15 m) 3D bbox error
      const recallTargets = roomItems.filter((i) => i.isRecallTarget);
      expect(recallTargets).toHaveLength(10);
      let hits = 0;
      const errorsMeters: number[] = [];
      for (const target of recallTargets) {
        const qRes = await twin.querySpatialRecall(target.query ?? "", { limit: 3, requireIntent: true });
        expect(qRes.isSpatialQuery).toBe(true);
        const top = qRes.matches[0];
        if (top && top.object.objectLabel.toLowerCase() === target.label.toLowerCase()) {
          hits += 1;
          errorsMeters.push(euclidean3dMeters(top.object.center, target.trueCenter));
        }
      }
      const recallRate = hits / recallTargets.length;
      const maxErrM = Math.max(...errorsMeters);
      expect(recallRate).toBeGreaterThanOrEqual(0.85);
      expect(hits).toBe(10);
      expect(maxErrM).toBeLessThanOrEqual(0.15);

      // Zero raw video/image files on disk
      const diskFiles = await readdir(dir);
      const rawMediaFiles = diskFiles.filter((f) =>
        /\.(mp4|mkv|webm|avi|mov|jpg|jpeg|png|webp|bmp|raw|rgb|yuv)$/i.test(f),
      );
      expect(rawMediaFiles).toEqual([]);
      expect(diskFiles).toContain(ROOM_DIGITAL_TWIN_SEALED_FILE);

      // Game-Mode Hard Auto-Pause immediately drops frames, writes 0 DB updates, evicts GPU/RAM to 0 B, and still zeroizes RAM buffer!
      gamingActive = true;
      twin.setGameModeActive(true);
      const gmStatus = await twin.status();
      expect(gmStatus.gameModePaused).toBe(true);
      expect(gmStatus.allocatedVramBytes).toBe(0);
      expect(gmStatus.allocatedRamBytes).toBe(0);

      const gmBuf = new Uint8Array(4_096).fill(0x99);
      let extractorCalledDuringGameMode = false;
      const gmRes = await twin.ingestVolatileObservationFrame(gmBuf, () => {
        extractorCalledDuringGameMode = true;
        return [];
      });
      expect(gmRes.ok).toBe(false);
      expect(gmRes.paused).toBe(true);
      expect(gmRes.allocatedVramBytes).toBe(0);
      expect(gmRes.allocatedRamBytes).toBe(0);
      expect(extractorCalledDuringGameMode).toBe(false);
      expect(gmBuf.every((b) => b === 0)).toBe(true);

      const firstRecallTarget = recallTargets[0];
      expect(firstRecallTarget).toBeDefined();
      await expect(
        twin.upsertObservation(makeNoisyObs(firstRecallTarget ?? roomItems[0] as SyntheticRoomItem, rng, baseTs + 99_000)),
      ).rejects.toMatchObject({ code: "ROOM_TWIN_GAME_MODE_PAUSED" });

      const finalStatus = await twin.status();
      expect(finalStatus.objectCount).toBe(50);
      expect(finalStatus.outboundNetworkBlocks).toBe(4);
      expect(finalStatus.rawMediaRejections).toBe(1);
      expect(finalStatus.gameModePausedDrops).toBe(2);
    },
    testLimit(60_000),
  );

  it(
    "(b) Hard License SBOM Gate enforces 0 banned hits across repo and explicitly rejects HOV-SG, MonoGS, in-process RTG-SLAM (GPL-3.0), MPI FLAME (generic_model.pkl), and InsightFace",
    async () => {
      // 1. Real repository check-catalog-pins gate must pass cleanly with 0 banned hits
      const repoAudit = await checkCatalogPins();
      expect(repoAudit.ok).toBe(true);
      expect(repoAudit.v93SpatialSbomAudit.ok).toBe(true);
      expect(repoAudit.v93SpatialSbomAudit.violations).toEqual([]);
      expect(repoAudit.v93RepoAssetScan.ok).toBe(true);
      expect(repoAudit.v93RepoAssetScan.violations).toEqual([]);

      // 2. Clean v9.3 spatial/avatar pins pass
      const cleanSbom = auditV93SpatialAvatarSbom(V93_SPATIAL_AVATAR_PINS);
      expect(cleanSbom.ok).toBe(true);
      expect(cleanSbom.pinnedCount).toBeGreaterThanOrEqual(4);

      // 3. All 5 banned assets are explicitly rejected by BOTH auditV93SpatialAvatarSbom and validateCatalogEntryPin
      const bannedCases = [
        {
          id: "hov-sg-scene-graph",
          name: "HOV-SG Open-Vocabulary Scene Graph",
          license: "MIT",
          upstreamRepo: "hovsg/HOV-SG",
          sourceUrl: "https://github.com/hovsg/HOV-SG",
        },
        {
          id: "monogs-slam",
          name: "MonoGS Gaussian Splatting SLAM",
          license: "CC-BY-NC-4.0",
          upstreamRepo: "muskie82/MonoGS",
          sourceUrl: "https://github.com/muskie82/MonoGS",
        },
        {
          id: "rtg-slam-inproc",
          name: "RTG-SLAM In-Process Backend",
          license: "GPL-3.0",
          upstreamRepo: "MisEty/RTG-SLAM",
          sourceUrl: "https://github.com/MisEty/RTG-SLAM",
        },
        {
          id: "mpi-flame-head",
          name: "MPI FLAME Head Model (generic_model.pkl)",
          license: "FLAME-NonCommercial",
          upstreamRepo: "mpi-is/generic_model.pkl",
          sourceUrl: "https://flame.is.tue.mpg.de/generic_model.pkl",
        },
        {
          id: "insightface-detector",
          name: "InsightFace Face Analysis Detector",
          license: "Non-Commercial",
          upstreamRepo: "deepinsight/insightface",
          sourceUrl: "https://github.com/deepinsight/insightface",
        },
      ] as const;

      for (const bad of bannedCases) {
        const sbomRes = auditV93SpatialAvatarSbom([
          {
            id: bad.id,
            role: "room-twin-scene-graph",
            name: bad.name,
            spdxLicense: bad.license,
            upstreamRepo: bad.upstreamRepo,
            optInOnly: true,
            flameFree: !bad.id.includes("flame"),
            inProcessAllowed: true,
          },
        ]);
        expect(sbomRes.ok, `auditV93SpatialAvatarSbom must reject ${bad.id}`).toBe(false);
        expect(sbomRes.violations.length).toBeGreaterThanOrEqual(1);

        const pinViolations = validateCatalogEntryPin({
          presetId: bad.id,
          family: bad.name,
          recommended: false,
          upstreamRevision: "0123456789abcdef0123456789abcdef01234567",
          spdxLicense: bad.license,
          model: {
            label: bad.name,
            fileName: `${bad.id}.gguf`,
            url: `https://huggingface.co/${bad.upstreamRepo}/resolve/0123456789abcdef0123456789abcdef01234567/${bad.id}.gguf`,
            sha256: "a".repeat(64),
          },
        });
        expect(pinViolations.length, `validateCatalogEntryPin must reject ${bad.id}`).toBeGreaterThanOrEqual(1);
      }

      // 4. Repository filesystem & manifest SBOM scanner catches planted banned files/dependencies
      const fakeRepo = await mkdtemp(join(tmpdir(), "astra-v93-sbom-trap-"));
      activeDirs.push(fakeRepo);
      await mkdir(join(fakeRepo, "assets/avatar"), { recursive: true });
      await writeFile(join(fakeRepo, "assets/avatar/generic_model.pkl"), "fake-flame", "utf8");
      await writeFile(
        join(fakeRepo, "package.json"),
        JSON.stringify({
          name: "trap",
          dependencies: {
            "hov-sg": "1.0.0",
            monogs: "1.0.0",
            "rtg-slam": "1.0.0",
            insightface: "0.7.3",
          },
        }),
        "utf8",
      );
      const trapScan = scanRepoForBannedV93Assets(fakeRepo);
      expect(trapScan.ok).toBe(false);
      expect(trapScan.violations.length).toBeGreaterThanOrEqual(5);
    },
    testLimit(60_000),
  );

  it(
    "(c) FLAME-free ICT-FaceKit (MIT) L2 9-band SH ambient room-probe relighting runs < 2 ms @ 60 FPS, zeroizes volatile probes, and drives Babylon VRM 1.0 / MMD stage lights",
    () => {
      const engine = new AmbientRelightingEngine({ enabled: true, emaAlpha: 0.35 });
      const width = 32;
      const height = 16;

      // Warm up 1 frame before measuring 120 steady-state frames so cold V8 JIT under parallel CI workers never causes flake
      engine.stepFromVolatileRoomProbe({
        pixels: new Uint8Array(width * height * 3).fill(128),
        width,
        height,
        channels: 3,
      });
      engine.reset();

      for (let i = 0; i < 120; i += 1) {
        const pixels = new Uint8Array(width * height * 3);
        const phase = (i / 120) * Math.PI * 2;
        const warmR = Math.round(180 + 60 * Math.sin(phase));
        const coolB = Math.round(140 + 80 * Math.cos(phase));
        for (let p = 0; p < pixels.length; p += 3) {
          pixels[p] = warmR;
          pixels[p + 1] = 175;
          pixels[p + 2] = coolB;
        }
        const frame = engine.stepFromVolatileRoomProbe({
          pixels,
          width,
          height,
          channels: 3,
          zeroizeAfterProject: true,
        });
        expect(frame.shCoefficientsRgb).toHaveLength(9);
        expect(frame.computeMs).toBeGreaterThanOrEqual(0);
        expect(frame.metadata).toEqual(ICT_FACEKIT_RELIGHTING_METADATA);
        expect(frame.metadata.flameFree).toBe(true);
        expect(frame.metadata.flameHashCount).toBe(0);
        expect(frame.metadata.spdxLicense).toBe("MIT");
        expect(frame.metadata.customModCompatible).toBe(true);
        // Zero-Raw-Video-Retention on ambient probe pixels too
        expect(pixels.every((b) => b === 0)).toBe(true);
      }

      const telemetry = engine.getTelemetry();
      expect(telemetry.framesComputed).toBe(120);
      expect(telemetry.flameFree).toBe(true);
      expect(telemetry.flameHashCount).toBe(0);
      expect(telemetry.p95FrameMs ?? 99).toBeLessThan(AMBIENT_RELIGHTING_BUDGET_MS);
      expect(telemetry.withinBudgetRate ?? 0).toBeGreaterThanOrEqual(0.95);
      expect(telemetry.volatileProbeBytesZeroized).toBe(120 * width * height * 3);

      // Verify VRM 1.0 / MMD stage Babylon scene wiring helper mutates lights & shaders cleanly
      const envFrame = engine.stepFromRoomEnvironment({ ceilingKelvin: 3_600, windowIntensity: 0.7 });
      let mmdUpdateCalls = 0;
      let vrmUpdateCalls = 0;
      const fakeScene = { ambientColor: null as unknown };
      const fakeSkyLight = { diffuse: null as unknown, groundColor: null as unknown, intensity: 0 };
      const fakeSunLight = { diffuse: null as unknown, direction: null as unknown, intensity: 0 };
      const baseLighting = applyAmbientRoomProbeToBabylonScene({
        scene: fakeScene as never,
        skyLight: fakeSkyLight as never,
        sunLight: fakeSunLight as never,
        probeFrame: envFrame,
        rimLight: 1.0,
        rig: {
          vrmRig: {
            updateLighting: () => {
              vrmUpdateCalls += 1;
            },
          },
        } as never,
        mmdAnimeShader: {
          updateLighting: () => {
            mmdUpdateCalls += 1;
          },
        } as never,
      });
      expect(vrmUpdateCalls).toBe(1);
      expect(mmdUpdateCalls).toBe(1);
      expect(baseLighting.skyIntensity).toBeGreaterThan(0);
      expect(baseLighting.sunIntensity).toBeGreaterThan(0);
      expect(fakeSkyLight.intensity).toBeGreaterThan(0);
      expect(fakeSunLight.intensity).toBeGreaterThan(0);
    },
    testLimit(60_000),
  );

  it(
    "(d) Tethered OpenXR Stereo AR (XREAL Aura ~70 deg FoV) keeps 6DoF anchor drift < 3 cm over 10-min walk, projects stereo pins, enforces X25519MLKEM768 TLS, and matches live JDK 17 XrStereoArAnchorController parity",
    async () => {
      const ar = new StereoArSessionController({ enabled: true });
      expect(ar.status().hardwareAttached).toBe(false);
      expect(ar.status().deviceStatus).toBe("no_xreal_aura_attached");
      expect(ar.status().transportTlsGroup).toBe("X25519MLKEM768");
      expect(ar.status().profile.diagonalFovDeg).toBe(70);

      const t0 = 1_790_000_000_000;
      ar.lockRoomAnchor("desk_room_anchor_01", {
        x: 0,
        y: 1.55,
        z: 0,
        qx: 0,
        qy: 0,
        qz: 0,
        qw: 1,
        timestampMs: t0,
      });

      // Simulate 10-minute (600 s) walk-around trajectory (600 1-Hz pose updates with realistic VIO drift)
      for (let sec = 1; sec <= 600; sec += 1) {
        const theta = (sec / 60) * Math.PI * 2;
        const px = Math.cos(theta) * 1.4;
        const pz = Math.sin(theta) * 1.1;
        ar.ingestPoseSample({
          trueOrReferencePose: {
            x: px,
            y: 1.55 + Math.sin(theta * 2) * 0.03,
            z: pz,
            qx: 0,
            qy: 0,
            qz: 0,
            qw: 1,
            timestampMs: t0 + sec * 1_000,
          },
          rawSensorDriftDeltaMeters: [0.0018, 0.0005, -0.0014],
          frameTimeMs: 16.4, // > 60 Hz stereo
        });
      }

      const anchor = ar.getAnchorState();
      const stereo = ar.getStereoProjectionState();
      expect(anchor.locked).toBe(true);
      expect(anchor.walkElapsedSec).toBe(600);
      expect(anchor.maxObservedDriftMeters).toBeLessThan(XREAL_AURA_STEREO_PROFILE.maxAnchorDriftMeters);
      expect(anchor.driftWithin3Cm).toBe(true);
      expect(anchor.relocalizationCount).toBeGreaterThan(20);
      expect(stereo.meets60HzTarget).toBe(true);
      expect(stereo.stereoRenderHz).toBeGreaterThanOrEqual(60);

      // Non-finite 6DoF poses, drift vectors, gain, and frameTimeMs fail closed!
      expect(() =>
        ar.ingestPoseSample({
          trueOrReferencePose: { x: Number.NaN, y: 1.55, z: 0, qx: 0, qy: 0, qz: 0, qw: 1, timestampMs: t0 },
        }),
      ).toThrow(RangeError);
      expect(() =>
        ar.ingestPoseSample({
          trueOrReferencePose: { x: 0, y: 1.55, z: 0, qx: 0, qy: 0, qz: 0, qw: 1, timestampMs: t0 },
          rawSensorDriftDeltaMeters: [Number.POSITIVE_INFINITY, 0, 0],
        }),
      ).toThrow(RangeError);
      expect(() =>
        ar.ingestPoseSample({
          trueOrReferencePose: { x: 0, y: 1.55, z: 0, qx: 0, qy: 0, qz: 0, qw: 1, timestampMs: t0 },
          frameTimeMs: Number.NaN,
        }),
      ).toThrow(RangeError);

      // Project a Room Digital Twin object directly in front of the user (-Z in OpenXR camera frame)
      ar.lockRoomAnchor("desk_room_anchor_01", {
        x: 0,
        y: 1.55,
        z: 0,
        qx: 0,
        qy: 0,
        qz: 0,
        qw: 1,
        timestampMs: t0,
      });
      const pins = ar.projectSpatialObjectPins([
        {
          id: "rt_iron",
          objectLabel: "soldering iron",
          canonicalLabel: "soldering iron",
          aliases: ["iron"],
          category: "tool",
          bbox: {
            minX: -0.1,
            minY: 1.45,
            minZ: -1.6,
            maxX: 0.1,
            maxY: 1.65,
            maxZ: -1.4,
            yawRad: 0,
          },
          center: [0, 1.55, -1.5],
          extent: [0.2, 0.2, 0.2],
          roomZone: "desk_workbench",
          lastSeenTs: t0,
          firstSeenTs: t0,
          observationCount: 3,
          confidence: 0.94,
          engineSource: "clio",
          provenanceClass: "passive_os_event",
        },
      ]);
      expect(pins).toHaveLength(1);
      const firstPin = pins[0];
      expect(firstPin).toBeDefined();
      expect(firstPin?.visibleInFov).toBe(true);
      // Stereo parallax: left eye is at -IPD/2 so object at X=0 shifts slightly right (+NDC) in left eye and left (-NDC) in right eye
      expect(firstPin?.leftEyeNdc[0]).toBeGreaterThan(0);
      expect(firstPin?.rightEyeNdc[0]).toBeLessThan(0);

      // Live JDK 17 compilation + execution parity check of XrStereoArAnchorController.java + XrStationClient.java
      const xdgData = process.env["XDG_DATA_HOME"] || join(homedir(), ".local", "share");
      const toolDirs = [
        process.env["ASTRA_NAVI_ANDROID_TOOLS"],
        process.env["AI_CHAN_ANDROID_TOOLS"],
        join(xdgData, "astra-navi-android"),
        join(xdgData, "ai-chan-android"),
      ].filter((d): d is string => Boolean(d));
      const resolveAndroidJar = (d: string): string | null => {
        for (const api of ["android-36", "android-35"]) {
          const jar = join(d, "sdk", "platforms", api, "android.jar");
          if (existsSync(jar)) return jar;
        }
        return null;
      };
      const foundTools = toolDirs.find(
        (d) => existsSync(join(d, "jdk", "bin", "javac")) && resolveAndroidJar(d) !== null,
      );
      const androidJar = foundTools ? resolveAndroidJar(foundTools) : null;
      if (foundTools && androidJar) {
        const outDir = await mkdtemp(join(tmpdir(), "astra-v93-javac-"));
        activeDirs.push(outDir);
        const javac = join(foundTools, "jdk", "bin", "javac");
        const javaBin = join(foundTools, "jdk", "bin", "java");
        const coreDir = join(REPO_ROOT, "station-client-core");
        const xrDir = join(REPO_ROOT, "xr-app");

        await execFileAsync(javac, [
          "--release",
          "17",
          "-Xlint:all",
          "-Werror",
          "-classpath",
          androidJar,
          "-d",
          outDir,
          join(coreDir, "src/main/java/app/astranavi/core/PrivateMeshValidator.java"),
          join(coreDir, "src/main/java/app/astranavi/core/PinnedTls.java"),
          join(coreDir, "src/main/java/app/astranavi/core/TokenVault.java"),
          join(coreDir, "src/main/java/app/astranavi/core/StationWireHelper.java"),
          join(xrDir, "src/main/java/app/astranavi/xr/XrApprovalGuard.java"),
          join(xrDir, "src/main/java/app/astranavi/xr/XrStereoArAnchorController.java"),
          join(xrDir, "src/main/java/app/astranavi/xr/XrStationClient.java"),
        ]);

        const probeJava = join(outDir, "V93StereoParityProbe.java");
        await writeFile(
          probeJava,
          [
            "import app.astranavi.xr.XrStereoArAnchorController;",
            "import java.util.Collections;",
            "import java.util.List;",
            "public class V93StereoParityProbe {",
            "  public static void main(String[] args) {",
            "    XrStereoArAnchorController ctrl = new XrStereoArAnchorController();",
            "    long t0 = 1790000000000L;",
            '    ctrl.lockRoomAnchor("desk_room_anchor_01", new XrStereoArAnchorController.Pose6DoF(0, 1.55, 0, 0, 0, 0, 1, t0));',
            "    for (int sec = 1; sec <= 600; sec++) {",
            "      double theta = (sec / 60.0) * Math.PI * 2.0;",
            "      double px = Math.cos(theta) * 1.4;",
            "      double pz = Math.sin(theta) * 1.1;",
            "      ctrl.updatePoseWithRelocalization(",
            "        new XrStereoArAnchorController.Pose6DoF(px, 1.55 + Math.sin(theta * 2.0) * 0.03, pz, 0, 0, 0, 1, t0 + sec * 1000L),",
            "        0.0018, 0.0005, -0.0014, -1.0, 16.4);",
            "    }",
            "    XrStereoArAnchorController.RoomAnchorState st = ctrl.getAnchorState();",
            "    XrStereoArAnchorController.StereoProjectionState sp = ctrl.getStereoProjectionState();",
            '    ctrl.lockRoomAnchor("desk_room_anchor_01", new XrStereoArAnchorController.Pose6DoF(0, 1.55, 0, 0, 0, 0, 1, t0));',
            "    List<XrStereoArAnchorController.ProjectedStereoPin> projected = ctrl.projectSpatialPins(",
            '      Collections.singletonList(new XrStereoArAnchorController.SpatialObjectPin("rt_iron", "soldering iron", "desk_workbench", 0, 1.55, -1.5, 0.94)));',
            "    XrStereoArAnchorController.ProjectedStereoPin p0 = projected.get(0);",
            "    String telemetryJson = XrStereoArAnchorController.buildAnchorTelemetryJson(st, sp);",
            '    System.out.println(st.maxObservedDriftMeters + "|" + st.relocalizationCount + "|" + st.driftWithin3Cm + "|" + p0.leftNdcX + "|" + p0.rightNdcX + "|" + p0.visibleInFov + "|" + telemetryJson);',
            "  }",
            "}",
          ].join("\n"),
          "utf8",
        );

        await execFileAsync(javac, [
          "--release",
          "17",
          "-Xlint:all",
          "-Werror",
          "-classpath",
          `${outDir}:${androidJar}`,
          "-d",
          outDir,
          probeJava,
        ]);
        const { stdout } = await execFileAsync(javaBin, [
          "-cp",
          `${outDir}:${androidJar}`,
          "V93StereoParityProbe",
        ]);
        const parts = stdout.trim().split("|");
        const javaMaxDrift = Number(parts[0]);
        const javaRelocs = Number(parts[1]);
        const javaWithin3Cm = parts[2] === "true";
        const javaLeftNdcX = Number(parts[3]);
        const javaRightNdcX = Number(parts[4]);
        const javaVisible = parts[5] === "true";
        const javaJson = parts.slice(6).join("|");

        expect(javaWithin3Cm).toBe(true);
        expect(Math.abs(javaMaxDrift - anchor.maxObservedDriftMeters)).toBeLessThan(1e-4);
        expect(javaRelocs).toBe(anchor.relocalizationCount);
        expect(Math.abs(javaLeftNdcX - (firstPin?.leftEyeNdc[0] ?? 0))).toBeLessThan(1e-4);
        expect(Math.abs(javaRightNdcX - (firstPin?.rightEyeNdc[0] ?? 0))).toBeLessThan(1e-4);
        expect(javaVisible).toBe(true);
        expect(javaJson).toContain('"tlsGroup":"X25519MLKEM768"');
        expect(javaJson).toContain('"diagonalFovDeg":70.0');
      }
    },
    testLimit(60_000),
  );

  it(
    "(e) live Brain spatial recall injects encrypted local 3D Room Digital Twin location for 'where did I leave my soldering iron?' while adding 0 bytes to non-spatial prompts",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "astra-v93-brain-"));
      activeDirs.push(dir);
      const enc = new EncryptedStore({
        dataDir: dir,
        keyring: memoryKeyring(),
        secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      });
      const config = new ConfigStore(join(dir, "config.json"));
      await config.load();
      const mem = new MemoryStore(join(dir, "memory.db"), undefined, { encryptedStore: enc });
      await mem.load();

      const roomTwin = new RoomDigitalTwin({
        dataDir: dir,
        encryptedStore: enc,
        enabled: true,
      });
      await roomTwin.upsertObservation({
        objectLabel: "soldering iron",
        aliases: ["hakko iron"],
        roomZone: "desk_workbench",
        bbox: {
          minX: 1.02,
          minY: 0.75,
          minZ: -0.46,
          maxX: 1.22,
          maxY: 0.81,
          maxZ: -0.38,
          yawRad: 0.2,
        },
        confidence: 0.95,
        engineSource: "clio",
      });

      const observedPrompts: string[] = [];
      const stubHistory: Array<Record<string, unknown>> = [];
      const stubEngine = {
        state: "warm",
        anchor: async () => undefined,
        refresh: () => undefined,
        wordBias: () => undefined,
        busyNow: () => undefined,
        restingNow: () => undefined,
        dispose: async () => undefined,
        getHistory: () => stubHistory.slice(),
        setHistory: (items: Array<{ type?: string }>) => {
          stubHistory.length = 0;
          stubHistory.push(...items.filter((i) => i.type !== "system"));
        },
        countTokens: (t: string) => Math.ceil(t.length / 4),
        meter: () => ({ input: 100, output: 20, held: 120, size: 8_192 }),
        inferenceLocality: () => ({
          provider: "local" as const,
          scope: "local-gguf" as const,
          host: null,
          leavesMachine: false,
          label: "Local GGUF",
        }),
        brainInfo: async () => ({
          label: "Standard 9B",
          fileName: null,
          onDisk: true,
          loaded: true,
        }),
        session: async () => ({
          getChatHistory: () => stubHistory.slice(),
          setChatHistory: () => undefined,
          prompt: async (promptText: string) => {
            observedPrompts.push(promptText);
            return promptText.includes("soldering iron")
              ? "Your soldering iron is on desk_workbench at (1.12m, 0.78m, -0.42m)."
              : "Doing great!";
          },
          decide: async () => ({ claimed: { value: "no" } }),
        }),
      } as unknown as LocalEngine;

      const brain = new Brain({
        config,
        memory: mem,
        environment: {
          os: "Linux",
          osName: "Linux",
          platform: "linux",
          arch: "x64",
          userName: "owner",
          home: dir,
          workspace: dir,
          hostname: "localhost",
          shell: "/bin/sh",
          desktop: "KDE (wayland)",
          commands: new Set(["sh"]),
          hardwareSummary: "test",
        } as never,
        engine: stubEngine,
        roomTwin,
        historyFile: join(dir, "conversation.json"),
        encryptedStore: enc,
        emit: () => undefined,
      });

      // 1. Non-spatial turn -> 0 Room Twin bytes injected
      brain.send("Hello Astra, how are you today?");
      await brain.whenIdle();
      expect(observedPrompts).toHaveLength(1);
      expect(observedPrompts[0]).not.toContain("(3D room twin)");
      expect(observedPrompts[0]).not.toContain("desk_workbench");

      // 2. Spatial recall turn -> live encrypted 3D scene-graph location injected cleanly!
      brain.send("Where did I leave my soldering iron?");
      await brain.whenIdle();
      expect(observedPrompts).toHaveLength(2);
      expect(observedPrompts[1]).toContain("(3D room twin)");
      expect(observedPrompts[1]).toContain('soldering iron in zone "desk_workbench"');
      expect(observedPrompts[1]).toContain("(1.12m, 0.78m, -0.42m)");

      await brain.dispose();
    },
    testLimit(60_000),
  );

  it(
    "(f) guarantees 0 cold-boot writes, 0 plaintext, 1-bit GCM tamper fail-closed without overwriting evidence, vault-lock cacheGeneration race safety, AstraDaemon restart recovery, and 7-surface cryptographic erasure",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "astra-v93-security-"));
      activeDirs.push(dir);
      const enc = new EncryptedStore({
        dataDir: dir,
        keyring: memoryKeyring(),
        secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      });

      const sealedPath = join(dir, ROOM_DIGITAL_TWIN_SEALED_FILE);
      const twin = new RoomDigitalTwin({
        dataDir: dir,
        encryptedStore: enc,
        enabled: true,
      });

      // 1. 0 cold-boot writes
      await twin.hydrateIfPersisted();
      expect(existsSync(sealedPath)).toBe(false);

      // 2. Encrypted persistence with 0 plaintext bytes on disk
      const canaryLabel = "V93_CANARY_SOLDERING_STATION_9941";
      const canaryZone = "V93_SECRET_WORKBENCH_ZONE_9941";
      await twin.upsertObservation({
        objectLabel: canaryLabel,
        roomZone: canaryZone,
        bbox: { minX: 0.1, minY: 0.7, minZ: -0.5, maxX: 0.3, maxY: 0.9, maxZ: -0.3 },
        confidence: 0.93,
      });
      expect(existsSync(sealedPath)).toBe(true);
      const rawDisk = await readFile(sealedPath);
      expect(rawDisk.toString("utf8")).not.toContain(canaryLabel);
      expect(rawDisk.toString("utf8")).not.toContain(canaryZone);

      // 3. Vault-lock cacheGeneration race safety: queued mutation aborts fail-closed without re-hydrating RAM
      let releaseFirstFrame!: () => void;
      const firstFrameGate = new Promise<void>((r) => {
        releaseFirstFrame = r;
      });
      const dummyFrame = new Uint8Array(64).fill(0x11);
      const inFlight = twin.ingestVolatileObservationFrame(dummyFrame, async () => {
        await firstFrameGate;
        return [
          {
            objectLabel: "late object",
            roomZone: "desk",
            bbox: { minX: 0, minY: 0, minZ: 0, maxX: 0.1, maxY: 0.1, maxZ: 0.1 },
            confidence: 0.9,
          },
        ];
      });
      // Queue a second mutation synchronously while first is in-flight
      const queuedMutation = twin.upsertObservation({
        objectLabel: "queued after lock",
        roomZone: "desk",
        bbox: { minX: 0.2, minY: 0.2, minZ: 0.2, maxX: 0.3, maxY: 0.3, maxZ: 0.3 },
        confidence: 0.9,
      });
      // Lock vault BEFORE either finishes
      twin.releaseLockedCaches();
      releaseFirstFrame();

      await expect(inFlight).rejects.toMatchObject({ code: "ROOM_TWIN_LOCKED" });
      await expect(queuedMutation).rejects.toMatchObject({ code: "ROOM_TWIN_LOCKED" });
      expect(dummyFrame.every((b) => b === 0)).toBe(true);
      // Confirm RAM stayed locked/unhydrated after race
      const lockedSnap = await twin.status({ redactSensitive: true });
      expect(lockedSnap.objectCount).toBe(0);
      expect(lockedSnap.measuredWorkingSetBytes).toBe(0);

      // 4. 1-Bit GCM Ciphertext Tamper fails closed WITHOUT silently overwriting tamper evidence on disk
      const tamperedBytes = Buffer.from(rawDisk);
      const flipIdx = Math.max(0, tamperedBytes.length - 8);
      tamperedBytes[flipIdx] = (tamperedBytes[flipIdx] ?? 0) ^ 0x01;
      await writeFile(sealedPath, tamperedBytes);
      const tamperedShaBefore = createHash("sha256").update(tamperedBytes).digest("hex");

      const tamperTwin = new RoomDigitalTwin({
        dataDir: dir,
        encryptedStore: enc,
        enabled: true,
      });
      await expect(tamperTwin.hydrateIfPersisted()).rejects.toMatchObject({
        code: "ROOM_TWIN_STORE_TAMPERED",
      });
      expect(tamperTwin.isTamperLatched).toBe(true);
      await expect(
        tamperTwin.upsertObservation({
          objectLabel: "should not overwrite tamper",
          roomZone: "desk",
          bbox: { minX: 0, minY: 0, minZ: 0, maxX: 0.1, maxY: 0.1, maxZ: 0.1 },
          confidence: 0.9,
        }),
      ).rejects.toMatchObject({ code: "ROOM_TWIN_STORE_TAMPERED" });
      const tamperedShaAfter = createHash("sha256").update(await readFile(sealedPath)).digest("hex");
      expect(tamperedShaAfter).toBe(tamperedShaBefore);

      // Restore valid sealed file and run full 7-surface cryptographic erasure + canary audit
      await writeFile(sealedPath, rawDisk);
      const eraseTwin = new RoomDigitalTwin({
        dataDir: dir,
        encryptedStore: enc,
        enabled: true,
      });
      expect((await eraseTwin.listObjects()).length).toBe(1);

      const cascade = await executeCryptographicErasure({
        compartmentId: ROOM_DIGITAL_TWIN_COMPARTMENT_ID,
        wipeRoomDigitalTwin: true,
        matchTokens: [canaryLabel, canaryZone],
        reason: "v9.3 Track 1 7-surface cryptographic erasure test",
        requestedBy: "owner",
        surfaces: {
          roomDigitalTwin: eraseTwin,
          dataDir: dir,
        },
      });
      expect(verifyErasureCascadeReceipt(cascade.receipt)).toBe(true);
      expect(cascade.receipt.surfaces.roomDigitalTwin?.purgedRows).toBe(1);
      expect(cascade.receipt.surfaces.roomDigitalTwin?.residualRows).toBe(0);
      expect(cascade.receipt.surfaces.roomDigitalTwin?.vacuumed).toBe(true);

      const canaryAudit = await auditErasureCanaryResiduals({
        canaries: [
          { id: "v93-label", token: canaryLabel },
          { id: "v93-zone", token: canaryZone },
        ],
        rawFilesToScan: [{ surface: "roomDigitalTwinDisk", path: sealedPath }],
        roomDigitalTwin: eraseTwin,
      });
      expect(canaryAudit.leakedCanaries).toBe(0);
      expect(canaryAudit.passed).toBe(true);

      // 5. AstraDaemon lifecycle: 0 cold-boot writes -> persist -> vault-lock redaction -> restart recovery
      const daemonDir = await mkdtemp(join(tmpdir(), "astra-v93-daemon-"));
      activeDirs.push(daemonDir);
      const cfg = new ConfigStore(join(daemonDir, "config.json"));
      await cfg.load();
      const d1 = new AstraDaemon({
        dataDirOverride: daemonDir,
        config: cfg,
        startIpcServer: false,
        skipBackgroundTimers: true,
        encryptionPassphrase: "v93-daemon-passphrase",
      });
      activeDaemons.push(d1);
      await d1.start();

      expect(existsSync(join(daemonDir, ROOM_DIGITAL_TWIN_SEALED_FILE))).toBe(false);
      const cfgRes = (await d1.invokeRpc("roomTwin.configure", {
        enabled: true,
      })) as RoomTwinActionResult;
      expect(cfgRes.ok).toBe(true);

      const upRes = (await d1.invokeRpc("roomTwin.upsertObservation", {
        objectLabel: "AirPods",
        roomZone: "nightstand",
        bbox: { minX: -1.9, minY: 0.54, minZ: 0.88, maxX: -1.8, maxY: 0.58, maxZ: 0.92 },
        confidence: 0.92,
      })) as RoomTwinActionResult;
      expect(upRes.ok).toBe(true);

      // Vault-lock redacts ALL surfaces (twin, objects, relighting telemetry, stereoAr poses) & fails closed
      await d1.invokeRpc("roomTwin.runDiagnostic", {});
      d1.setP6Locked(true);
      const lockedView = (await d1.invokeRpc("roomTwin.snapshot", {})) as RoomTwinSnapshotView;
      expect(lockedView.vaultLocked).toBe(true);
      expect(lockedView.objects).toEqual([]);
      expect(lockedView.twin.objectCount).toBe(0);
      expect(lockedView.twin.endpointUrl).toBe("");
      expect(lockedView.relighting.hasSamples).toBe(false);
      expect(lockedView.relighting.framesComputed).toBe(0);
      expect(lockedView.relighting.lastFrameMs).toBeNull();
      expect(lockedView.relighting.p95FrameMs).toBeNull();
      expect(lockedView.relighting.lastDominantDir).toBeNull();
      expect(lockedView.stereoAr.anchor.anchorId).toBe("redacted");
      expect(lockedView.stereoAr.anchor.sampleCount).toBe(0);
      expect(lockedView.lastDiagnosticSummary).toBeNull();
      const lockedErase = (await d1.invokeRpc("roomTwin.erase", {
        wipeAll: true,
      })) as RoomTwinActionResult;
      expect(lockedErase.ok).toBe(false);
      expect(lockedErase.code).toBe("VAULT_LOCKED");

      await d1.stop();
      activeDaemons.pop();

      // Restart recovery
      const d2 = new AstraDaemon({
        dataDirOverride: daemonDir,
        startIpcServer: false,
        skipBackgroundTimers: true,
        encryptionPassphrase: "v93-daemon-passphrase",
      });
      activeDaemons.push(d2);
      await d2.start();
      const recovered = (await d2.invokeRpc("roomTwin.snapshot", {})) as RoomTwinSnapshotView;
      expect(recovered.twin.enabled).toBe(true);
      expect(recovered.twin.objectCount).toBe(1);
      expect(recovered.objects[0]?.objectLabel).toBe("AirPods");
    },
    testLimit(60_000),
  );

  it(
    "(g) proves live pinned X25519MLKEM768 Station /api/room-twin/pins & /api/room-twin/anchor routes, live Stage ambientRelightingEnabled lighting wiring, in-flight writeEncrypted/extractor cacheGeneration lock safety, and pre-extract/unhydrated tamper fail-closed",
    async () => {
      // ── 1. Live pinned X25519MLKEM768 HTTPS Station routes (/api/room-twin/pins & /api/room-twin/anchor) ──
      const stationDir = await mkdtemp(join(tmpdir(), "astra-v93-station-ar-"));
      activeDirs.push(stationDir);
      const enc = new EncryptedStore({
        dataDir: stationDir,
        keyring: memoryKeyring(),
        secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      });
      const cfg = new ConfigStore(join(stationDir, "config.json"));
      await cfg.load();
      let vaultLocked = false;
      const roomTwinCtrl = createRoomTwinHandlers({
        config: cfg,
        dataPath: stationDir,
        getEncryptedStore: () => (vaultLocked ? null : enc),
        isLocked: () => vaultLocked,
        getResourceGovernor: () => null,
        getGameWatch: () => null,
      });

      const port = await pickFreePort();
      const station = new Station({
        dir: stationDir,
        port,
        mdns: false,
        onSay: () => true,
        onStop: () => undefined,
        roomTwinAr: {
          getSpatialObjectPins: async () => {
            if (vaultLocked) return [];
            const twin = roomTwinCtrl.getTwin();
            if (!twin.isEnabled || twin.isTamperLatched) return [];
            const objs = await twin.listObjects({ limit: 64 }).catch(() => []);
            roomTwinCtrl.getStereoArSession().projectSpatialObjectPins(objs);
            return objs.map((obj) => ({
              objectId: obj.id,
              label: obj.objectLabel,
              roomZone: obj.roomZone,
              worldCenter: obj.center,
              confidence: obj.confidence,
            }));
          },
          ingestAnchorTelemetry: async (input) => {
            if (vaultLocked) {
              return { ok: false, status: 423, code: "VAULT_LOCKED", message: "Vault locked" };
            }
            const updated = roomTwinCtrl.getStereoArSession().ingestExternalAnchorTelemetry(input);
            return { ok: true, anchor: updated.anchor, stereo: updated.stereo };
          },
        },
      });
      await station.start();
      activeStations.push(station);
      const certSha256 = (station.fingerprint() ?? "").replace(/:/g, "").toUpperCase();
      expect(certSha256).toMatch(/^[0-9A-F]{64}$/);

      await station.setAccount("captain", "v93-station-owner-pass-987");
      const { code } = station.beginPairing();
      const pairRes = await pinnedHttpsJson(port, certSha256, "/pair", {
        method: "POST",
        body: { code, name: "XREAL Aura Owner" },
      });
      expect(pairRes.status).toBe(200);
      const token = String(pairRes.json["token"] ?? "");
      const signInRes = await pinnedHttpsJson(port, certSha256, "/sign-in", {
        method: "POST",
        token,
        body: { username: "captain", password: "v93-station-owner-pass-987" },
      });
      expect(signInRes.status).toBe(200);
      const session = String(signInRes.json["session"] ?? "");

      // Unauthenticated requests refused fail-closed
      const unauthPins = await pinnedHttpsJson(port, certSha256, "/api/room-twin/pins");
      expect(unauthPins.status).toBe(401);

      // Room Twin OFF by default -> empty pins
      const pinsOff = await pinnedHttpsJson(port, certSha256, "/api/room-twin/pins", { token, session });
      expect(pinsOff.status).toBe(200);
      expect(pinsOff.tlsProtocol).toBe("TLSv1.3");
      expect(pinsOff.json["pins"]).toEqual([]);

      // Enable Room Twin + upsert soldering iron -> GET /api/room-twin/pins serves live 3D pin!
      await roomTwinCtrl.configure({ enabled: true });
      await roomTwinCtrl.getTwin().upsertObservation({
        objectLabel: "soldering iron",
        roomZone: "desk_workbench",
        bbox: { minX: 1.0, minY: 0.75, minZ: -0.45, maxX: 1.24, maxY: 0.81, maxZ: -0.39 },
        confidence: 0.96,
      });
      const pinsOn = await pinnedHttpsJson(port, certSha256, "/api/room-twin/pins", { token, session });
      expect(pinsOn.status).toBe(200);
      const pinArr = pinsOn.json["pins"] as Array<{ label: string; roomZone: string }>;
      expect(pinArr).toHaveLength(1);
      expect(pinArr[0]?.label).toBe("soldering iron");
      expect(pinArr[0]?.roomZone).toBe("desk_workbench");

      // POST /api/room-twin/anchor with valid X25519MLKEM768 telemetry updates live StereoArSessionController!
      const anchorOk = await pinnedHttpsJson(port, certSha256, "/api/room-twin/anchor", {
        method: "POST",
        token,
        session,
        body: {
          endpoint: "xr_hud",
          device: "XREAL Aura",
          tlsGroup: "X25519MLKEM768",
          diagonalFovDeg: 70.0,
          stereoRenderHz: 61.0,
          anchorId: "desk_anchor_live_01",
          locked: true,
          currentDriftMeters: 0.0085,
          maxObservedDriftMeters: 0.0117,
          relocalizationCount: 14,
        },
      });
      expect(anchorOk.status).toBe(200);
      expect(anchorOk.json["ok"]).toBe(true);
      const arSnap = roomTwinCtrl.getStereoArSession().status();
      expect(arSnap.hardwareAttached).toBe(true);
      expect(arSnap.deviceStatus).toBe("attached_tethered_openxr");
      expect(arSnap.anchor.anchorId).toBe("desk_anchor_live_01");
      expect(arSnap.anchor.maxObservedDriftMeters).toBe(0.0117);
      expect(arSnap.stereo.stereoRenderHz).toBe(61);

      // Non-finite / malformed / classical TLS downgrade rejected fail-closed with 400
      for (const badBody of [
        { anchorId: "a", locked: true, currentDriftMeters: null, maxObservedDriftMeters: 0.01, relocalizationCount: 1, stereoRenderHz: 60 },
        { anchorId: "a", locked: true, currentDriftMeters: 0.01, maxObservedDriftMeters: 0.01, relocalizationCount: 1, stereoRenderHz: 60, tlsGroup: "X25519" },
        { anchorId: "a", locked: true, currentDriftMeters: -0.05, maxObservedDriftMeters: 0.01, relocalizationCount: 1, stereoRenderHz: 60 },
      ]) {
        const badRes = await pinnedHttpsJson(port, certSha256, "/api/room-twin/anchor", {
          method: "POST",
          token,
          session,
          body: badBody,
        });
        expect(badRes.status).toBe(400);
        expect(badRes.json["code"]).toBe("INVALID_ANCHOR_TELEMETRY");
      }

      // Vault lock redacts GET /api/room-twin/pins to [] and rejects POST /api/room-twin/anchor with 423
      vaultLocked = true;
      roomTwinCtrl.releaseLockedCaches();
      const pinsLocked = await pinnedHttpsJson(port, certSha256, "/api/room-twin/pins", { token, session });
      expect(pinsLocked.status).toBe(200);
      expect(pinsLocked.json["pins"]).toEqual([]);
      const anchorLocked = await pinnedHttpsJson(port, certSha256, "/api/room-twin/anchor", {
        method: "POST",
        token,
        session,
        body: {
          anchorId: "desk_anchor_live_01",
          locked: true,
          currentDriftMeters: 0.005,
          maxObservedDriftMeters: 0.005,
          relocalizationCount: 1,
          stereoRenderHz: 60,
          tlsGroup: "X25519MLKEM768",
        },
      });
      expect(anchorLocked.status).toBe(423);
      expect(anchorLocked.json["code"]).toBe("VAULT_LOCKED");

      // ── 2. Live Stage ambientRelightingEnabled config + Stage.setAmbientRelightingEnabled wiring ──
      const embDefault = readStageEmbodimentConfig({
        config: cfg,
        getDaemon: () => null,
        state: { cached: null, probePromise: null, latestNeural: null },
        ensureProbed: () => undefined,
      });
      expect(embDefault.ambientRelightingEnabled).toBe(true);
      await cfg.update({ stage: { ...cfg.value.stage, ambientRelightingEnabled: false } });
      const embDisabled = readStageEmbodimentConfig({
        config: cfg,
        getDaemon: () => null,
        state: { cached: null, probePromise: null, latestNeural: null },
        ensureProbed: () => undefined,
      });
      expect(embDisabled.ambientRelightingEnabled).toBe(false);

      let vrmLightingCalls = 0;
      let mmdLightingCalls = 0;
      const stageEngine = new AmbientRelightingEngine({ enabled: false });
      const fakeScene = { ambientColor: null as unknown };
      const fakeSky = { diffuse: null as unknown, groundColor: null as unknown, intensity: 0 };
      const fakeSun = { diffuse: null as unknown, direction: null as unknown, intensity: 0 };
      const fakeRig = { vrmRig: { updateLighting: () => { vrmLightingCalls += 1; } } };
      const fakeMmd = { updateLighting: () => { mmdLightingCalls += 1; } };

      const enabledRes = applyAmbientRelightingToggleToBabylonScene({
        engine: stageEngine,
        enabled: true,
        scene: fakeScene as never,
        skyLight: fakeSky as never,
        sunLight: fakeSun as never,
        rimLight: 1.0,
        rig: fakeRig as never,
        mmdAnimeShader: fakeMmd as never,
      });
      expect(enabledRes.telemetry.enabled).toBe(true);
      expect(enabledRes.telemetry.framesComputed).toBe(1);
      expect(enabledRes.telemetry.flameFree).toBe(true);
      expect(enabledRes.telemetry.flameHashCount).toBe(0);
      expect(vrmLightingCalls).toBe(1);
      expect(mmdLightingCalls).toBe(1);

      // Screen ambient lighting routes through L2 SH relighting while enabled
      const monRes = applyAmbientRelightingToggleToBabylonScene({
        engine: stageEngine,
        enabled: true,
        scene: fakeScene as never,
        skyLight: fakeSky as never,
        sunLight: fakeSun as never,
        rimLight: 1.0,
        rig: fakeRig as never,
        mmdAnimeShader: fakeMmd as never,
        monitorRgb: [0.2, 0.5, 0.9],
      });
      expect(monRes.telemetry.framesComputed).toBe(2);

      // Disabling ambientRelightingEnabled reverts cleanly to default Babylon lighting
      const disabledRes = applyAmbientRelightingToggleToBabylonScene({
        engine: stageEngine,
        enabled: false,
        scene: fakeScene as never,
        skyLight: fakeSky as never,
        sunLight: fakeSun as never,
        rimLight: 1.0,
        rig: fakeRig as never,
        mmdAnimeShader: fakeMmd as never,
      });
      expect(disabledRes.telemetry.enabled).toBe(false);
      expect(vrmLightingCalls).toBe(3);

      // Verify live Stage + renderer bootstrap + main.ts call sites are wired end-to-end
      const [stageSrc, stageBootSrc, rendererMainSrc] = await Promise.all([
        readFile(join(REPO_ROOT, "src/renderer/src/stage.ts"), "utf8"),
        readFile(join(REPO_ROOT, "src/renderer/src/main/stageBootstrap.ts"), "utf8"),
        readFile(join(REPO_ROOT, "src/renderer/src/main.ts"), "utf8"),
      ]);
      expect(stageSrc).toContain("setAmbientRelightingEnabled(");
      expect(stageSrc).toContain("this.applyAmbientRoomProbe()");
      expect(stageBootSrc).toContain("setAmbientRelightingEnabled");
      expect(rendererMainSrc).toContain("setAmbientRelightingEnabled");

      // ── 3. In-flight writeEncrypted & empty-extractor cacheGeneration vault-lock safety ──
      const raceDir = await mkdtemp(join(tmpdir(), "astra-v93-race-"));
      activeDirs.push(raceDir);
      const baseEnc = new EncryptedStore({
        dataDir: raceDir,
        keyring: memoryKeyring(),
        secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      });
      let holdWrite = false;
      let releaseWrite!: () => void;
      const writeStarted = new Promise<void>((resolveStarted) => {
        const origWrite = baseEnc.writeEncrypted.bind(baseEnc);
        baseEnc.writeEncrypted = async (fileName: string, data: Buffer) => {
          if (holdWrite) {
            resolveStarted();
            await new Promise<void>((r) => {
              releaseWrite = r;
            });
          }
          return origWrite(fileName, data);
        };
      });

      const raceTwin = new RoomDigitalTwin({
        dataDir: raceDir,
        encryptedStore: baseEnc,
        enabled: true,
      });

      // Repro A: lock vault while writeEncrypted() is in-flight -> ROOM_TWIN_LOCKED (NEVER ERR_INVALID_STATE!)
      holdWrite = true;
      const pendingUpsert = raceTwin.upsertObservation({
        objectLabel: "in-flight write object",
        roomZone: "desk",
        bbox: { minX: 0, minY: 0, minZ: 0, maxX: 0.1, maxY: 0.1, maxZ: 0.1 },
        confidence: 0.9,
      });
      await writeStarted;
      raceTwin.releaseLockedCaches();
      releaseWrite();
      await expect(pendingUpsert).rejects.toMatchObject({ code: "ROOM_TWIN_LOCKED" });
      holdWrite = false;

      // Repro B: lock vault while extractor() returning [] is in-flight -> ROOM_TWIN_LOCKED + 0 counter repopulation!
      let releaseEmptyExt!: () => void;
      const emptyExtGate = new Promise<void>((r) => {
        releaseEmptyExt = r;
      });
      const raceBuf = new Uint8Array(512).fill(0x55);
      const pendingEmpty = raceTwin.ingestVolatileObservationFrame(raceBuf, async () => {
        await emptyExtGate;
        return [];
      });
      // Let hydrateIfPersisted finish and enter extractor, then lock before extractor resolves
      await new Promise((r) => setTimeout(r, 15));
      raceTwin.releaseLockedCaches();
      releaseEmptyExt();
      await expect(pendingEmpty).rejects.toMatchObject({ code: "ROOM_TWIN_LOCKED" });
      expect(raceBuf.every((b) => b === 0)).toBe(true);
      const afterEmptyLock = await raceTwin.status({ redactSensitive: false });
      expect(afterEmptyLock.volatileFramesProcessed).toBe(0);
      expect(afterEmptyLock.volatileBytesZeroized).toBe(0);
      expect(afterEmptyLock.allocatedVramBytes).toBe(0);
      expect(afterEmptyLock.allocatedRamBytes).toBe(0);

      // ── 4. 1-bit GCM tamper fail-closed on empty-extractor ingest AND unhydrated configure() ──
      const tamperDir = await mkdtemp(join(tmpdir(), "astra-v93-tamper-unhydrated-"));
      activeDirs.push(tamperDir);
      const tamperEnc = new EncryptedStore({
        dataDir: tamperDir,
        keyring: memoryKeyring(),
        secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      });
      const seedTwin = new RoomDigitalTwin({
        dataDir: tamperDir,
        encryptedStore: tamperEnc,
        enabled: true,
      });
      await seedTwin.upsertObservation({
        objectLabel: "seed item",
        roomZone: "desk",
        bbox: { minX: 0, minY: 0, minZ: 0, maxX: 0.1, maxY: 0.1, maxZ: 0.1 },
        confidence: 0.95,
      });
      const sealedFile = join(tamperDir, ROOM_DIGITAL_TWIN_SEALED_FILE);
      const tampered = Buffer.from(await readFile(sealedFile));
      tampered[tampered.length - 6] = (tampered[tampered.length - 6] ?? 0) ^ 0x01;
      await writeFile(sealedFile, tampered);

      // Repro A: fresh RoomDigitalTwin calling ingestVolatileObservationFrame(buf, () => []) detects tamper BEFORE extraction!
      const freshTamperTwin = new RoomDigitalTwin({
        dataDir: tamperDir,
        encryptedStore: tamperEnc,
        enabled: true,
      });
      let extractorRanOnTampered = false;
      const tBuf = new Uint8Array(256).fill(0x7e);
      await expect(
        freshTamperTwin.ingestVolatileObservationFrame(tBuf, () => {
          extractorRanOnTampered = true;
          return [];
        }),
      ).rejects.toMatchObject({ code: "ROOM_TWIN_STORE_TAMPERED" });
      expect(extractorRanOnTampered).toBe(false);
      expect(freshTamperTwin.isTamperLatched).toBe(true);
      expect(tBuf.every((b) => b === 0)).toBe(true);

      // Repro B: fresh createRoomTwinHandlers calling configure() BEFORE getSnapshot() refuses tamper WITHOUT mutating config!
      const tamperCfg = new ConfigStore(join(tamperDir, "config.json"));
      await tamperCfg.load();
      expect(tamperCfg.value.stage.spatialLmOptIn).toBe(false);
      const freshHandlers = createRoomTwinHandlers({
        config: tamperCfg,
        dataPath: tamperDir,
        getEncryptedStore: () => tamperEnc,
        isLocked: () => false,
        getResourceGovernor: () => null,
        getGameWatch: () => null,
      });
      const cfgRefused = await freshHandlers.configure({ spatialLmOptIn: true });
      expect(cfgRefused.ok).toBe(false);
      expect(cfgRefused.code).toBe("ROOM_TWIN_STORE_TAMPERED");
      expect(tamperCfg.value.stage.spatialLmOptIn).toBe(false);
    },
    testLimit(60_000),
  );
});
