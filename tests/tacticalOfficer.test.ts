import { createSocket } from "node:dgram";
import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chunkedPieces, plainSocket, postInPieces } from "./helpers/rawHttpPost.ts";
import {
  createLanGameCopilotPlugin,
  execute as executeLanGameCopilot,
  OFFICIAL_TELEMETRY_HTTP_UNAVAILABLE,
  parseCs2GsiTelemetry,
  parseDota2GsiTelemetry,
  parseEliteDangerousJournal,
  parseEliteDangerousStatus,
  parseSimRacingTelemetry,
} from "../plugins/lan-game-copilot/index.ts";
import { ConfigStore } from "../src/core/config.ts";
import { maskConfigSecrets } from "../src/core/configSecrets.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { Initiative } from "../src/core/initiative.ts";
import { collectConfigRedactionLists } from "../src/core/supportBundle.ts";
import { TacticalOfficerController } from "../src/core/tacticalOfficer.ts";
import {
  decodeEliteStatusFlags,
  decodeEliteStatusFlags2,
  EliteDangerousWatcher,
  isScoopableStarClass,
  parseEliteJournalLines,
  parseEliteStatusJson,
} from "../src/core/tacticalOfficer/eliteDangerous.ts";
import {
  createInitialF1State,
  parseF1UdpPacket,
  parseForzaDataOutPacket,
  parseSimRacingJsonPacket,
  SimRacingUdpReceiver,
} from "../src/core/tacticalOfficer/simRacing.ts";
import {
  constantTimeTokenEquals,
  generateValveGsiConfig,
  isSafeValveGsiToken,
  ValveGsiServer,
} from "../src/core/tacticalOfficer/valveGsi.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import {
  DEFAULT_TACTICAL_OFFICER_CONFIG,
  TACTICAL_GAMES,
  toTacticalOfficerSettingsView,
} from "../src/shared/tacticalOfficer.ts";

interface DeliveredCallout {
  text: string;
  plain: string;
  outsideText: boolean;
}

function buildForzaPacket(options: {
  size?: 232 | 311 | 324 | 331;
  raceOn?: boolean;
  rpm?: number;
  maxRpm?: number;
  accelXMs2?: number;
  speedMs?: number;
  fuelFraction?: number;
  lapIndex?: number;
  position?: number;
  throttle?: number;
  brake?: number;
  gear?: number;
  steer?: number;
  tireWearFraction?: number;
}): Buffer {
  const size = options.size ?? 331;
  const buf = Buffer.alloc(size);
  buf.writeInt32LE(options.raceOn === false ? 0 : 1, 0);
  buf.writeFloatLE(options.maxRpm ?? 8500, 8);
  buf.writeFloatLE(options.rpm ?? 6400, 16);
  buf.writeFloatLE(options.accelXMs2 ?? 0, 20);
  buf.writeFloatLE(options.speedMs ?? 55, 32);

  if (size >= 311) {
    const dashBase = size === 324 ? 244 : 232;
    buf.writeFloatLE(options.speedMs ?? 55, dashBase + 12);
    buf.writeFloatLE(210, dashBase + 24);
    buf.writeFloatLE(options.fuelFraction ?? 0.5, dashBase + 44);
    buf.writeUInt16LE(options.lapIndex ?? 2, dashBase + 68);
    buf.writeUInt8(options.position ?? 3, dashBase + 70);
    buf.writeUInt8(Math.round((options.throttle ?? 0.8) * 255), dashBase + 71);
    buf.writeUInt8(Math.round((options.brake ?? 0) * 255), dashBase + 72);
    buf.writeUInt8(options.gear ?? 5, dashBase + 75);
    buf.writeInt8(Math.round((options.steer ?? 0) * 127), dashBase + 76);

    if (size >= 331 && dashBase === 232 && options.tireWearFraction !== undefined) {
      buf.writeFloatLE(options.tireWearFraction, 315);
      buf.writeFloatLE(options.tireWearFraction, 319);
      buf.writeFloatLE(options.tireWearFraction, 323);
      buf.writeFloatLE(options.tireWearFraction, 327);
    }
  }
  return buf;
}

function buildF1Packet(options: {
  packetFormat?: number;
  packetId: 0 | 2 | 6 | 7 | 10;
  playerCarIndex?: number;
  lateralG?: number;
  speedKmh?: number;
  throttle?: number;
  steer?: number;
  brake?: number;
  gear?: number;
  rpm?: number;
  position?: number;
  lap?: number;
  pitStatus?: number;
  pitLimiter?: number;
  fuelInTank?: number;
  fuelCapacity?: number;
  fuelRemainingLaps?: number;
  fiaFlag?: number;
  tireWearPct?: number;
  damagePct?: number;
}): Buffer {
  const format = options.packetFormat ?? 2024;
  const headerSize = format >= 2023 ? 29 : 24;
  const playerIdx = options.playerCarIndex ?? 0;
  const buf = Buffer.alloc(headerSize + 60 * 2);
  buf.writeUInt16LE(format, 0);
  buf.writeUInt8(options.packetId, format >= 2023 ? 6 : 5);
  buf.writeUInt8(playerIdx, format >= 2023 ? 27 : 22);

  if (options.packetId === 0) {
    const off = headerSize + playerIdx * 60;
    buf.writeFloatLE(options.lateralG ?? 0, off + 36);
  } else if (options.packetId === 2) {
    const stride = format >= 2024 ? 57 : format === 2023 ? 50 : 43;
    const off = headerSize + playerIdx * stride;
    buf.writeUInt8(options.position ?? 4, off + (format >= 2023 ? 32 : 30));
    buf.writeUInt8(options.lap ?? 12, off + (format >= 2023 ? 33 : 31));
    buf.writeUInt8(options.pitStatus ?? 0, off + (format >= 2023 ? 34 : 32));
  } else if (options.packetId === 6) {
    const off = headerSize + playerIdx * 60;
    buf.writeUInt16LE(options.speedKmh ?? 260, off);
    buf.writeFloatLE(options.throttle ?? 1, off + 2);
    buf.writeFloatLE(options.steer ?? 0, off + 6);
    buf.writeFloatLE(options.brake ?? 0, off + 10);
    buf.writeInt8(options.gear ?? 7, off + 15);
    buf.writeUInt16LE(options.rpm ?? 11500, off + 16);
    buf.writeUInt8(98, off + 26);
  } else if (options.packetId === 7) {
    const stride = format >= 2023 ? 55 : 47;
    const off = headerSize + playerIdx * stride;
    buf.writeUInt8(options.pitLimiter ?? 0, off + 4);
    buf.writeFloatLE(options.fuelInTank ?? 4.5, off + 5);
    buf.writeFloatLE(options.fuelCapacity ?? 110, off + 9);
    buf.writeFloatLE(options.fuelRemainingLaps ?? 1.2, off + 13);
    buf.writeUInt16LE(13000, off + 17);
    buf.writeInt8(options.fiaFlag ?? 1, off + 36);
  } else if (options.packetId === 10) {
    const stride = format >= 2023 ? 42 : 39;
    const off = headerSize + playerIdx * stride;
    const wear = options.tireWearPct ?? 82;
    buf.writeFloatLE(wear, off);
    buf.writeFloatLE(wear, off + 4);
    buf.writeFloatLE(wear, off + 8);
    buf.writeFloatLE(wear, off + 12);
    buf.writeUInt8(options.damagePct ?? 45, off + 24);
  }
  return buf;
}

async function sendUdp(port: number, payload: Buffer): Promise<void> {
  const client = createSocket("udp4");
  try {
    await new Promise<void>((resolve, reject) => {
      client.send(payload, port, "127.0.0.1", (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  } finally {
    client.close();
  }
}

async function waitForCondition(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition.");
}

async function invokeDaemonRpc(
  daemon: AstraDaemon,
  method: string,
  params: Record<string, unknown> = {},
): Promise<unknown> {
  const fn = daemon.getRegisteredRpcHandler(method);
  if (!fn) throw new Error(`RPC handler "${method}" not registered.`);
  return fn(params, { emitEvent: () => undefined, signal: new AbortController().signal });
}

describe("Tactical Officer — Multi-Game Telemetry & Between-Fights Initiative", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "astra-tactical-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("suppresses mid-fight tactical callouts across all 8 games, coalesces by priority, expires stale items, and releases only during lulls", async () => {
    let clock = 1_000_000;
    let dnd = false;
    let handsOff = false;
    let activeGame: string | null = "EliteDangerous64.exe";
    const spoken: DeliveredCallout[] = [];
    const actions: string[] = [];

    const initiative = new Initiative({
      deliver: (text, opts) => {
        spoken.push({ text, plain: opts.plain, outsideText: opts.outsideText });
      },
      whenFree: async () => undefined,
      doNotDisturb: () => dnd,
      handsOff: () => handsOff,
      inGame: () => activeGame,
      now: () => clock,
      tacticalCooldownMs: 10_000,
      tacticalBudgetMax: 6,
      tacticalBudgetWindowMs: 300_000,
      onTacticalDecision: (rec) => actions.push(`${rec.action}:${rec.game}:${rec.category}`),
    });

    // 1. Mid-combat callouts are held, coalesced by priority, and stale TTL ones expire.
    initiative.setCombatState({ inCombat: true, game: "elite-dangerous", reason: "elite-under-attack" });
    initiative.raiseTacticalCallout({
      text: "Low fuel — scoop at next KGBFOAM star.",
      plain: "Low fuel — scoop at next KGBFOAM star.",
      tactical: {
        game: "elite-dangerous",
        category: "low-fuel",
        priority: "high",
        expiresAt: clock + 120_000,
      },
    });
    initiative.raiseTacticalCallout({
      text: "Ephemeral warning that expires mid-fight.",
      plain: "Ephemeral warning that expires mid-fight.",
      tactical: {
        game: "elite-dangerous",
        category: "ephemeral",
        priority: "low",
        expiresAt: clock + 5_000,
      },
    });
    initiative.raiseTacticalCallout({
      text: "Hull at 24% — repair once clear.",
      plain: "Hull at 24% — repair once clear.",
      tactical: {
        game: "elite-dangerous",
        category: "hull-critical",
        priority: "critical",
        expiresAt: clock + 120_000,
      },
    });

    // Non-tactical ship alert is still held while game is running (`inGame() !== null`).
    initiative.raise({
      kind: "alert",
      requested: false,
      text: "Root disk is at 95%.",
      plain: "Root disk is at 95%.",
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(spoken).toHaveLength(0);
    expect(initiative.tacticalQueuedCount).toBe(3);

    // Advance 10s so the 5s ephemeral callout expires before the lull arrives.
    clock += 10_000;
    initiative.setCombatState({ inCombat: false, game: "elite-dangerous", reason: "elite-supercruise" });
    await waitForCondition(() => spoken.length === 1);

    expect(spoken[0]?.outsideText).toBe(true);
    expect(spoken[0]?.plain).toContain("Hull at 24%");
    expect(spoken[0]?.plain).toContain("Low fuel");
    expect(spoken[0]?.plain).not.toContain("Ephemeral warning");
    expect(spoken[0]?.plain).not.toContain("Root disk");
    expect(actions.some((a) => a.startsWith("dropped-expired:elite-dangerous:ephemeral"))).toBe(true);

    // 2. Hands-Off and Do-Not-Disturb both suppress tactical callouts cleanly.
    clock += 20_000;
    handsOff = true;
    initiative.raiseTacticalCallout({
      text: "Should not speak in Hands-Off.",
      plain: "Should not speak in Hands-Off.",
      tactical: { game: "cs2", category: "economy", priority: "normal", expiresAt: clock + 30_000 },
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(spoken).toHaveLength(1);
    expect(actions.some((a) => a.startsWith("suppressed-hands-off:cs2:economy"))).toBe(true);
    handsOff = false;

    dnd = true;
    initiative.raiseTacticalCallout({
      text: "Should not speak in DND.",
      plain: "Should not speak in DND.",
      tactical: { game: "dota2", category: "roshan", priority: "high", expiresAt: clock + 30_000 },
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(spoken).toHaveLength(1);
    expect(actions.some((a) => a.startsWith("suppressed-dnd:dota2:roshan"))).toBe(true);
    dnd = false;

    // 3. Re-checking combat after `whenFree()` resolves holds callout if a fight starts while waiting.
    let busy = true;
    let releaseBusy: (() => void) | null = null;
    const delayedSpoken: DeliveredCallout[] = [];
    const raceInit = new Initiative({
      deliver: (text, opts) => {
        delayedSpoken.push({ text, plain: opts.plain, outsideText: opts.outsideText });
      },
      whenFree: () =>
        busy
          ? new Promise<void>((resolve) => {
              releaseBusy = () => {
                busy = false;
                resolve();
              };
            })
          : Promise.resolve(),
      doNotDisturb: () => false,
      handsOff: () => false,
      now: () => clock,
      tacticalCooldownMs: 1_000,
    });
    raceInit.setCombatState({ inCombat: false, game: "cs2", reason: "cs2-freezetime" });
    raceInit.raiseTacticalCallout({
      text: "Full buy ready.",
      plain: "Full buy ready.",
      tactical: { game: "cs2", category: "buy", priority: "normal", expiresAt: clock + 60_000 },
    });
    await waitForCondition(() => releaseBusy !== null);
    // Fight starts before `whenFree` resolves!
    raceInit.setCombatState({ inCombat: true, game: "cs2", reason: "cs2-live-round" });
    (releaseBusy as unknown as () => void)();
    await new Promise((r) => setTimeout(r, 20));
    expect(delayedSpoken).toHaveLength(0);
    expect(raceInit.tacticalQueuedCount).toBe(1);
    raceInit.setCombatState({ inCombat: false, game: "cs2", reason: "cs2-round-over" });
    await waitForCondition(() => delayedSpoken.length === 1);
    expect(delayedSpoken[0]?.plain).toBe("Full buy ready.");
    raceInit.dispose();

    // 4. Verify combat->lull gating across EVERY ONE of the 8 supported games via TacticalOfficerController.
    const allGameSpoken: DeliveredCallout[] = [];
    const deliveredGames: string[] = [];
    let allClock = 5_000_000;
    const allInit = new Initiative({
      deliver: (text, opts) => {
        allGameSpoken.push({ text, plain: opts.plain, outsideText: opts.outsideText });
      },
      whenFree: async () => undefined,
      doNotDisturb: () => false,
      handsOff: () => false,
      now: () => allClock,
      tacticalCooldownMs: 5_000,
      tacticalBudgetMax: 30,
      onTacticalDecision: (rec) => {
        if (rec.action === "delivered" || rec.action === "released-lull") {
          deliveredGames.push(rec.game);
        }
      },
    });
    const controller = new TacticalOfficerController({
      initiative: allInit,
      handsOff: () => false,
      doNotDisturb: () => false,
      now: () => allClock,
    });
    await controller.applyConfig({
      ...DEFAULT_TACTICAL_OFFICER_CONFIG,
      enabled: true,
      eliteDangerous: { enabled: false, journalDir: "", pollMs: 1000 },
      valveGsi: { enabled: false, port: 0, authToken: "" },
      simRacing: { enabled: false, port: 0, format: "auto" },
      calloutCooldownSeconds: 5,
      maxCalloutsPerFiveMinutes: 30,
    });

    const gameScenarios: Record<
      (typeof TACTICAL_GAMES)[number],
      { combat: Record<string, unknown>; lull: Record<string, unknown> }
    > = {
      "war-thunder": {
        combat: {
          valid: true,
          "IAS, km/h": 580,
          "H, m": 2400,
          "throttle 1, %": 108,
          "Mfuel, kg": 45,
          "Mfuel0, kg": 500,
          "oil temp 1, C": 135,
          Ny: 5.5,
        },
        lull: {
          valid: true,
          "IAS, km/h": 320,
          "H, m": 2500,
          "throttle 1, %": 70,
          "Mfuel, kg": 45,
          "Mfuel0, kg": 500,
          "oil temp 1, C": 90,
          Ny: 1.0,
        },
      },
      rimworld: {
        combat: {
          colonyName: "Fort Nova",
          colonists: 8,
          averageMoodPct: 32,
          foodDays: 1.5,
          powerNetW: -600,
          raidActive: true,
        },
        lull: {
          colonyName: "Fort Nova",
          colonists: 8,
          averageMoodPct: 32,
          foodDays: 1.5,
          powerNetW: -600,
          raidActive: false,
        },
      },
      minecraft: {
        combat: {
          dimension: "nether",
          biome: "nether_wastes",
          day: 14,
          health: 4,
          tps: 14.5,
          inCombat: true,
        },
        lull: {
          dimension: "overworld",
          biome: "plains",
          day: 14,
          health: 18,
          tps: 14.5,
          inCombat: false,
        },
      },
      factorio: {
        combat: {
          ups: 58,
          powerSatisfactionPct: 55,
          alerts: 4,
          rocketsLaunched: 1,
        },
        lull: {
          ups: 58,
          powerSatisfactionPct: 55,
          alerts: 0,
          rocketsLaunched: 2,
        },
      },
      "elite-dangerous": {
        combat: {
          Flags: (1 << 22) | (1 << 19) | (1 << 20),
          Fuel: { FuelMain: 1.2, FuelReservoir: 0.2 },
        },
        lull: {
          Flags: (1 << 4) | (1 << 19),
          Fuel: { FuelMain: 1.2, FuelReservoir: 0.2 },
        },
      },
      cs2: {
        combat: {
          provider: { appid: 730, name: "Counter-Strike 2" },
          map: { name: "de_mirage", phase: "live", team_ct: { score: 8 }, team_t: { score: 7 } },
          round: { phase: "live", bomb: "planted" },
          player: { state: { health: 18, armor: 50, money: 5200, equip_value: 4400 } },
        },
        lull: {
          provider: { appid: 730, name: "Counter-Strike 2" },
          map: { name: "de_mirage", phase: "live", team_ct: { score: 9 }, team_t: { score: 7 } },
          round: { phase: "freezetime" },
          player: { state: { health: 100, armor: 100, money: 5400, equip_value: 4400 } },
        },
      },
      dota2: {
        combat: {
          provider: { appid: 570, name: "Dota 2" },
          map: { game_state: "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS", clock_time: 1800, roshan_state: "alive" },
          hero: { name: "npc_dota_hero_juggernaut", alive: true, health_percent: 25, mana_percent: 50, stunned: true, buyback_cost: 1200 },
          player: { gold: 2400, kills: 7, deaths: 2, assists: 5, gpm: 610 },
        },
        lull: {
          provider: { appid: 570, name: "Dota 2" },
          map: { game_state: "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS", clock_time: 1810, roshan_state: "alive" },
          hero: { name: "npc_dota_hero_juggernaut", alive: false, health_percent: 0, respawn_seconds: 40, buyback_cost: 1200 },
          player: { gold: 2400, kills: 7, deaths: 3, assists: 5, gpm: 605 },
        },
      },
      "sim-racing": {
        combat: {
          raceOn: true,
          speedKmh: 165,
          rpm: 7600,
          gear: 3,
          lap: 8,
          position: 2,
          fuelPct: 9,
          tireWearPct: 86,
          lateralG: 1.85,
          steer: 0.65,
          brake: 0.7,
          inPit: false,
        },
        lull: {
          raceOn: true,
          speedKmh: 260,
          rpm: 7800,
          gear: 6,
          lap: 8,
          position: 2,
          fuelPct: 9,
          tireWearPct: 86,
          lateralG: 0.05,
          steer: 0.01,
          brake: 0,
          inPit: false,
        },
      },
    };

    for (const game of TACTICAL_GAMES) {
      allClock += 15_000;
      const before = allGameSpoken.length;
      controller.ingestGameSnapshot(game, gameScenarios[game].combat);
      await new Promise((r) => setTimeout(r, 15));
      expect(allGameSpoken.length, `${game} must stay silent mid-combat`).toBe(before);

      allClock += 1_000;
      controller.ingestGameSnapshot(game, gameScenarios[game].lull);
      await waitForCondition(() => allGameSpoken.length > before);
      expect(controller.getStatus().lastCallout?.game).toBe(game);
    }

    // Ending the game flushes the held non-tactical alert and clears stale tactical queue.
    activeGame = null;
    clock += 30_000;
    initiative.gameEnded("EliteDangerous64.exe", 12);
    await waitForCondition(() => spoken.some((e) => e.plain.includes("Root disk")));
    expect(initiative.tacticalQueuedCount).toBe(0);

    await controller.stop();
    allInit.dispose();
    initiative.dispose();
  });

  it.each([
    ["while her brain sleeps", true, "told-asleep"],
    ["when she tells it herself", false, "voice-deliver"],
  ])("records a callout as delivered %s", async (_when, asleep, reason) => {
    const told: string[] = [];
    const spoken: string[] = [];
    const initiative = new Initiative({
      deliver: (_text, opts) => {
        spoken.push(opts.plain ?? "");
      },
      tellAsleep: (plain) => {
        if (asleep) told.push(plain);
        return asleep;
      },
      whenFree: async () => undefined,
      doNotDisturb: () => false,
    });
    const controller = new TacticalOfficerController({
      initiative,
      handsOff: () => false,
      doNotDisturb: () => false,
    });
    try {
      await controller.applyConfig({ ...DEFAULT_TACTICAL_OFFICER_CONFIG, enabled: true });
      const plain = "The build is green.";
      initiative.raise({ kind: "alert", text: plain, plain, requested: false });
      initiative.raiseTacticalCallout({
        text: "Fuel is low.",
        plain: "Fuel is low.",
        tactical: { game: "elite-dangerous", category: "fuel", priority: "normal" },
      });
      await waitForCondition(() => told.length + spoken.length > 0);
      expect((asleep ? told : spoken).join("\n")).toContain("Fuel is low.");
      await waitForCondition(() => controller.getStatus().deliveredCalloutsCount > 0);
      // The other notice is no callout, however it was told.
      expect(controller.getStatus()).toMatchObject({
        deliveredCalloutsCount: 1,
        recentCallouts: [{ plain: "Fuel is low.", action: "delivered", reason }],
      });
    } finally {
      await controller.stop();
      initiative.dispose();
    }
  });

  it("watches real Elite Dangerous Status.json and rotating Journal.*.log files, decodes Flags/Flags2, suppresses combat chatter, and blocks symlink/memory escapes", async () => {
    const journalDir = join(tempDir, "elite-journals");
    await mkdir(journalDir, { recursive: true });

    const flags = decodeEliteStatusFlags(
      (1 << 0) | (1 << 3) | (1 << 4) | (1 << 6) | (1 << 19) | (1 << 20) | (1 << 22) | (1 << 23),
    );
    expect(flags.docked).toBe(true);
    expect(flags.shieldsUp).toBe(true);
    expect(flags.supercruise).toBe(true);
    expect(flags.hardpointsDeployed).toBe(true);
    expect(flags.lowFuel).toBe(true);
    expect(flags.overheating).toBe(true);
    expect(flags.isInDanger).toBe(true);
    expect(flags.beingInterdicted).toBe(true);
    expect(decodeEliteStatusFlags2((1 << 0) | (1 << 6)).onFoot).toBe(true);
    expect(decodeEliteStatusFlags2((1 << 0) | (1 << 6)).lowOxygen).toBe(true);
    expect(isScoopableStarClass("K")).toBe(true);
    expect(isScoopableStarClass("T")).toBe(false);

    const parsedStatus = parseEliteStatusJson({
      timestamp: "2026-12-06T23:00:00Z",
      Flags: (1 << 4) | (1 << 3),
      Flags2: 0,
      Pips: [4, 4, 4],
      Fuel: { FuelMain: 16.5, FuelReservoir: 0.42 },
      LegalState: "Clean",
      Heading: 182,
      Altitude: 450,
    });
    expect(parsedStatus?.flags.supercruise).toBe(true);
    expect(parsedStatus?.pips).toEqual([4, 4, 4]);
    expect(parsedStatus?.fuelMain).toBe(16.5);
    expect(parsedStatus?.heading).toBe(182);

    expect(
      parseEliteJournalLines(
        '{"event":"LoadGame","Commander":"CMDR Astra","Ship":"Krait_MkII"}\n{"truncated_partial',
      ),
    ).toHaveLength(1);

    const journal1 = join(journalDir, "Journal.2026-12-06T220000.01.log");
    const statusPath = join(journalDir, "Status.json");
    await writeFile(
      journal1,
      [
        JSON.stringify({ event: "LoadGame", Commander: "CMDR Astra", Ship: "Krait_MkII" }),
        JSON.stringify({ event: "Location", StarSystem: "Shinrarta Dezhra" }),
      ].join("\n") + "\n",
      "utf8",
    );
    await writeFile(
      statusPath,
      JSON.stringify({
        timestamp: "2026-12-06T22:00:05Z",
        Flags: (1 << 3) | (1 << 22) | (1 << 23) | (1 << 19),
        Flags2: 0,
        Fuel: { FuelMain: 1.5, FuelReservoir: 0.2 },
        LegalState: "Clean",
      }),
      "utf8",
    );

    let clock = 2_000_000;
    const spoken: DeliveredCallout[] = [];
    const initiative = new Initiative({
      deliver: (text, opts) => {
        spoken.push({ text, plain: opts.plain, outsideText: opts.outsideText });
      },
      whenFree: async () => undefined,
      doNotDisturb: () => false,
      handsOff: () => false,
      now: () => clock,
      tacticalCooldownMs: 5_000,
    });
    const controller = new TacticalOfficerController({
      initiative,
      handsOff: () => false,
      doNotDisturb: () => false,
      now: () => clock,
    });
    await controller.applyConfig({
      ...DEFAULT_TACTICAL_OFFICER_CONFIG,
      enabled: true,
      eliteDangerous: { enabled: true, journalDir, pollMs: 5_000 },
      valveGsi: { enabled: false, port: 0, authToken: "" },
      simRacing: { enabled: false, port: 0, format: "auto" },
      calloutCooldownSeconds: 5,
      maxCalloutsPerFiveMinutes: 10,
    });

    await appendFile(
      journal1,
      JSON.stringify({ event: "UnderAttack", Target: "You" }) +
        "\n" +
        JSON.stringify({ event: "HullDamage", Health: 0.35, PlayerPilot: true }) +
        "\n" +
        '{"event":"HeatWarn',
      "utf8",
    );
    await controller.pollEliteNow();
    expect(controller.getStatus().combat.inCombat).toBe(true);
    expect(spoken).toHaveLength(0);

    await appendFile(journal1, 'ing"}\n', "utf8");
    const journal2 = join(journalDir, "Journal.2026-12-06T221500.01.log");
    await writeFile(
      journal2,
      [
        JSON.stringify({ event: "SupercruiseEntry", StarSystem: "Sol" }),
        JSON.stringify({ event: "FSDJump", StarSystem: "Sol", StarClass: "G", FuelLevel: 2.1 }),
        JSON.stringify({ event: "Music", MusicTrack: "Exploration" }),
      ].join("\n") + "\n",
      "utf8",
    );
    await writeFile(
      statusPath,
      JSON.stringify({
        timestamp: "2026-12-06T22:15:05Z",
        Flags: (1 << 3) | (1 << 4) | (1 << 19),
        Flags2: 0,
        Fuel: { FuelMain: 2.1, FuelReservoir: 0.3 },
        LegalState: "Clean",
      }),
      "utf8",
    );

    clock += 30_000;
    await controller.pollEliteNow();
    await waitForCondition(() => spoken.length === 1);
    expect(controller.getStatus().combat.inCombat).toBe(false);
    expect(controller.getStatus().sources.eliteDangerous.journalFile).toBe(
      "Journal.2026-12-06T221500.01.log",
    );
    expect(controller.getStatus().sources.eliteDangerous.system).toBe("Sol");
    expect(spoken[0]?.plain).toMatch(/hull|fuel|scoopable/i);

    await controller.stop();
    initiative.dispose();

    // Security containment: symlink escaping folder & excluded folder must be rejected
    const outsideSecret = join(tempDir, "outside.json");
    await writeFile(outsideSecret, '{"secret":"nope"}', "utf8");
    const evilDir = join(tempDir, "elite-symlink");
    await mkdir(evilDir, { recursive: true });
    await symlink(outsideSecret, join(evilDir, "Status.json"));

    const errors: string[] = [];
    const symlinkWatcher = new EliteDangerousWatcher({
      overrideDir: evilDir,
      pollMs: 60_000,
      onUpdate: () => undefined,
      onError: (msg) => errors.push(msg),
    });
    await symlinkWatcher.start();
    await symlinkWatcher.pollOnce();
    expect(symlinkWatcher.getStatus().statusRead).toBe(false);
    expect(errors.length).toBeGreaterThan(0);
    await symlinkWatcher.stop();

    const excludedWatcher = new EliteDangerousWatcher({
      overrideDir: journalDir,
      exclusionPolicy: new ExclusionPolicy({ paths: [journalDir] }),
      onUpdate: () => undefined,
    });
    const excludedRes = await excludedWatcher.start();
    expect(excludedRes.ok).toBe(false);
    expect(excludedRes.error ?? "").toMatch(/excluded|refused/i);

    const procWatcher = new EliteDangerousWatcher({
      overrideDir: "/proc/self",
      onUpdate: () => undefined,
    });
    const procRes = await procWatcher.start();
    expect(procRes.ok).toBe(false);
    expect(procRes.error ?? "").toMatch(/refused|memory|sensitive/i);
  });

  it("receives live 127.0.0.1 Valve GSI HTTP POSTs for CS2 and Dota 2, enforces constant-time token auth and caps, generates safe .cfg files, and gates callouts to lulls", async () => {
    const token = "astra-gsi-strong-secret-token-0123456789";
    expect(isSafeValveGsiToken("short")).toBe(false);
    expect(isSafeValveGsiToken(token)).toBe(true);
    expect(constantTimeTokenEquals(token, token)).toBe(true);
    expect(constantTimeTokenEquals(token, "wrong-token-same-length-0000000000000000")).toBe(false);

    // Refuses weak token fail-closed
    const weakServer = new ValveGsiServer({
      port: 0,
      authToken: "too-short",
      onUpdate: () => undefined,
    });
    const weakRes = await weakServer.start();
    expect(weakRes.ok).toBe(false);
    expect(weakRes.error ?? "").toMatch(/strong auth token/i);

    // Safe KeyValues .cfg generator rejects KeyValues-injection tokens fail-closed and generates clean config
    expect(() =>
      generateValveGsiConfig({
        game: "cs2",
        port: 47826,
        token: 'good-token-12345678"\n"injected" "1',
      }),
    ).toThrow(/safe ASCII/i);
    const cfg = generateValveGsiConfig({
      game: "cs2",
      port: 47826,
      token,
    });
    expect(cfg.filename).toBe("gamestate_integration_astranavi.cfg");
    expect(cfg.content).toContain('"uri"         "http://127.0.0.1:47826/gsi"');
    expect(cfg.content).toContain(`"token"     "${token}"`);

    // Live 127.0.0.1 HTTP server wired to TacticalOfficerController + Initiative
    let clock = 3_000_000;
    const spoken: DeliveredCallout[] = [];
    const initiative = new Initiative({
      deliver: (text, opts) => {
        spoken.push({ text, plain: opts.plain, outsideText: opts.outsideText });
      },
      whenFree: async () => undefined,
      doNotDisturb: () => false,
      handsOff: () => false,
      now: () => clock,
      tacticalCooldownMs: 5_000,
    });
    const controller = new TacticalOfficerController({
      initiative,
      handsOff: () => false,
      doNotDisturb: () => false,
      now: () => clock,
    });
    await controller.applyConfig({
      ...DEFAULT_TACTICAL_OFFICER_CONFIG,
      enabled: true,
      eliteDangerous: { enabled: false, journalDir: "", pollMs: 1000 },
      valveGsi: { enabled: true, port: 0, authToken: token },
      simRacing: { enabled: false, port: 0, format: "auto" },
      calloutCooldownSeconds: 5,
      maxCalloutsPerFiveMinutes: 12,
    });

    const port = controller.getStatus().sources.valveGsi.port;
    expect(port).toBeGreaterThan(0);
    const url = `http://127.0.0.1:${port}/gsi`;

    expect((await fetch(url, { method: "GET" })).status).toBe(405);
    expect((await fetch(`http://127.0.0.1:${port}/wrong`, { method: "POST", body: "{}" })).status).toBe(404);
    expect(
      (
        await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ auth: { token: "wrong-token-value-123456" }, map: { name: "de_dust2" } }),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{not-json",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "x".repeat(260 * 1024),
        })
      ).status,
    ).toBe(413);

    // Live CS2: mid-round bomb planted + low HP -> suppressed; freezetime -> released!
    const cs2Live = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        auth: { token },
        provider: { appid: 730, name: "Counter-Strike 2" },
        map: { name: "de_inferno", phase: "live", team_ct: { score: 11 }, team_t: { score: 10 } },
        round: { phase: "live", bomb: "planted" },
        player: { state: { health: 22, armor: 80, money: 4800, equip_value: 4500 } },
      }),
    });
    expect(cs2Live.status).toBe(200);
    expect(controller.getStatus().combat.inCombat).toBe(true);
    expect(spoken).toHaveLength(0);

    clock += 10_000;
    const cs2Freeze = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        auth: { token },
        provider: { appid: 730, name: "Counter-Strike 2" },
        map: { name: "de_inferno", phase: "live", team_ct: { score: 12 }, team_t: { score: 10 } },
        round: { phase: "freezetime" },
        player: { state: { health: 100, armor: 100, money: 5100, equip_value: 4500 } },
      }),
    });
    expect(cs2Freeze.status).toBe(200);
    await waitForCondition(() => spoken.length === 1);
    expect(spoken[0]?.plain).toMatch(/full buy|CT 12|12-10/i);

    // Live Dota 2 via Bearer header: stunned teamfight -> suppressed; respawn lull -> buyback/Roshan released!
    clock += 20_000;
    const dotaFight = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        provider: { appid: 570, name: "Dota 2" },
        map: {
          game_state: "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS",
          clock_time: 2100,
          radiant_score: 25,
          dire_score: 24,
          roshan_state: "alive",
        },
        hero: {
          name: "npc_dota_hero_invoker",
          alive: true,
          health_percent: 28,
          mana_percent: 45,
          level: 19,
          stunned: true,
          buyback_cost: 1600,
        },
        player: { gold: 2800, kills: 9, deaths: 3, assists: 11, gpm: 630, xpm: 720 },
      }),
    });
    expect(dotaFight.status).toBe(200);
    expect(controller.getStatus().combat.inCombat).toBe(true);
    expect(spoken).toHaveLength(1);

    clock += 2_000;
    const dotaRespawn = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        provider: { appid: 570, name: "Dota 2" },
        map: {
          game_state: "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS",
          clock_time: 2105,
          radiant_score: 25,
          dire_score: 25,
          roshan_state: "alive",
        },
        hero: {
          name: "npc_dota_hero_invoker",
          alive: false,
          health_percent: 0,
          mana_percent: 0,
          level: 19,
          respawn_seconds: 55,
          buyback_cost: 1600,
        },
        player: { gold: 2600, kills: 9, deaths: 4, assists: 11, gpm: 625, xpm: 715 },
      }),
    });
    expect(dotaRespawn.status).toBe(200);
    await waitForCondition(() => spoken.length === 2);
    expect(spoken[1]?.plain).toMatch(/buyback|roshan/i);
    expect(controller.getStatus().sources.valveGsi.packetsAccepted).toBe(4);
    expect(controller.getStatus().sources.valveGsi.packetsRejected).toBeGreaterThanOrEqual(4);

    await controller.stop();
    initiative.dispose();
  });

  it("reads an oversized Valve GSI body to its end before refusing it, so the client gets the 413 rather than a reset", async () => {
    // Cutting the connection while the client still sends resets it, and on Windows a reset
    // throws away the 413 the client has not read yet ("fetch failed" on the PC).
    const server = new ValveGsiServer({
      port: 0,
      authToken: "astra-gsi-strong-secret-token-0123456789",
      onUpdate: () => undefined,
    });
    expect((await server.start()).ok).toBe(true);
    const { port } = server;
    if (port === null) throw new Error("The GSI server did not report its port.");
    try {
      // 320 KiB: over the 256 KiB cap, within what is read so that the refusal can be read.
      const pieces = Array.from({ length: 5 }, () => "x".repeat(64 * 1024));
      const bodyLength = pieces.reduce((sum, piece) => sum + piece.length, 0);
      const head = "POST /gsi HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n";

      const declared = await postInPieces(
        plainSocket(port),
        `${head}Content-Length: ${bodyLength}\r\n\r\n`,
        pieces,
      );
      expect(declared.statusLine).toMatch(/^HTTP\/1\.1 413 /);
      expect(declared).toMatchObject({ error: null, sentAll: true });

      const chunked = await postInPieces(
        plainSocket(port),
        `${head}Transfer-Encoding: chunked\r\n\r\n`,
        chunkedPieces(pieces),
      );
      expect(chunked.statusLine).toMatch(/^HTTP\/1\.1 413 /);
      expect(chunked).toMatchObject({ error: null, sentAll: true });

      // What is read for a refusal is bounded: a body declared past the bound is cut off at once.
      const huge = Array.from({ length: 40 }, () => "x".repeat(64 * 1024));
      const cut = await postInPieces(
        plainSocket(port),
        `${head}Content-Length: ${40 * 64 * 1024}\r\n\r\n`,
        huge,
      );
      expect(cut.sentAll).toBe(false);
      expect(server.getStatus().packetsRejected).toBe(3);
    } finally {
      await server.stop();
    }
  });

  it("receives live 127.0.0.1 Sim-racing UDP packets (Forza Data Out, F1 UDP, SimHub JSON), rejects malformed frames, and holds callouts mid-corner until clean straights", async () => {
    expect(parseForzaDataOutPacket(Buffer.alloc(64))).toBeNull();
    const sled = parseForzaDataOutPacket(buildForzaPacket({ size: 232, speedMs: 50, accelXMs2: 14 }));
    expect(sled?.speedKmh).toBe(180);
    expect(sled?.lateralG).toBeGreaterThan(1.3);

    const horizon = parseForzaDataOutPacket(
      buildForzaPacket({ size: 324, speedMs: 60, fuelFraction: 0.11, lapIndex: 4, position: 2 }),
    );
    expect(horizon?.fuelPct).toBe(11);
    expect(horizon?.lap).toBe(5);
    expect(horizon?.position).toBe(2);

    const fm23 = parseForzaDataOutPacket(
      buildForzaPacket({ size: 331, speedMs: 70, fuelFraction: 0.08, tireWearFraction: 0.87 }),
    );
    expect(fm23?.tireWearPct).toBe(87);
    expect(fm23?.fuelPct).toBe(8);

    const f1State = createInitialF1State();
    parseF1UdpPacket(buildF1Packet({ packetId: 0, lateralG: 2.2 }), f1State);
    parseF1UdpPacket(buildF1Packet({ packetId: 6, speedKmh: 245, gear: 6, rpm: 11800, steer: 0.55 }), f1State);
    parseF1UdpPacket(buildF1Packet({ packetId: 7, fuelInTank: 3.1, fuelRemainingLaps: 1.1, fiaFlag: 3 }), f1State);
    const f1Snap = parseF1UdpPacket(buildF1Packet({ packetId: 10, tireWearPct: 84, damagePct: 48 }), f1State);
    expect(f1Snap?.speedKmh).toBe(245);
    expect(f1Snap?.fuelLaps).toBe(1.1);
    expect(f1Snap?.tireWearPct).toBe(84);
    expect(f1Snap?.damagePct).toBe(48);
    expect(f1Snap?.flag).toBe("yellow");
    expect(parseF1UdpPacket(Buffer.alloc(10), f1State)).toBeNull();
    expect(parseSimRacingJsonPacket(Buffer.from("{bad json"))).toBeNull();

    // Live 127.0.0.1 UDP test wired into TacticalOfficerController + Initiative
    let clock = 4_000_000;
    const spoken: DeliveredCallout[] = [];
    const initiative = new Initiative({
      deliver: (text, opts) => {
        spoken.push({ text, plain: opts.plain, outsideText: opts.outsideText });
      },
      whenFree: async () => undefined,
      doNotDisturb: () => false,
      handsOff: () => false,
      now: () => clock,
      tacticalCooldownMs: 5_000,
    });
    const controller = new TacticalOfficerController({
      initiative,
      handsOff: () => false,
      doNotDisturb: () => false,
      now: () => clock,
    });
    await controller.applyConfig({
      ...DEFAULT_TACTICAL_OFFICER_CONFIG,
      enabled: true,
      eliteDangerous: { enabled: false, journalDir: "", pollMs: 1000 },
      valveGsi: { enabled: false, port: 0, authToken: "" },
      simRacing: { enabled: true, port: 0, format: "auto" },
      calloutCooldownSeconds: 5,
      maxCalloutsPerFiveMinutes: 12,
    });

    const port = controller.getStatus().sources.simRacing.port ?? 0;
    expect(port).toBeGreaterThan(0);

    await sendUdp(port, Buffer.from("garbage-non-telemetry"));
    await waitForCondition(() => controller.getStatus().sources.simRacing.packetsRejected >= 1);

    // Mid-corner Forza FM2023 packet (high lateral G + low fuel + worn tires) -> held!
    await sendUdp(
      port,
      buildForzaPacket({
        size: 331,
        speedMs: 52,
        accelXMs2: 18,
        steer: 0.6,
        fuelFraction: 0.08,
        tireWearFraction: 0.88,
      }),
    );
    await waitForCondition(() => controller.getStatus().sources.simRacing.packetsAccepted >= 1);
    expect(controller.getStatus().combat.inCombat).toBe(true);
    expect(spoken).toHaveLength(0);

    // Clean straight Forza packet -> releases coalesced pit/fuel/tire callout!
    clock += 10_000;
    await sendUdp(
      port,
      buildForzaPacket({
        size: 331,
        speedMs: 75,
        accelXMs2: 0.3,
        steer: 0.02,
        brake: 0,
        fuelFraction: 0.08,
        tireWearFraction: 0.88,
      }),
    );
    await waitForCondition(() => spoken.length === 1);
    expect(spoken[0]?.plain).toMatch(/fuel|tire/i);

    // Live SimHub JSON UDP packet (pit lane lull with damage)
    clock += 20_000;
    await sendUdp(
      port,
      Buffer.from(
        JSON.stringify({
          raceOn: true,
          speedKmh: 60,
          rpm: 4000,
          gear: 1,
          lap: 15,
          position: 4,
          fuelPct: 50,
          tireWearPct: 40,
          damagePct: 55,
          inPit: true,
          flag: "green",
        }),
      ),
    );
    await waitForCondition(() => spoken.length === 2);
    expect(spoken[1]?.plain).toMatch(/damage/i);

    const directReceiver = new SimRacingUdpReceiver({
      port: 0,
      format: "auto",
      onUpdate: () => undefined,
    });
    await directReceiver.start();
    expect(directReceiver.getStatus().host).toBe("127.0.0.1");
    expect(directReceiver.getStatus().listening).toBe(true);
    await directReceiver.stop();

    await controller.stop();
    initiative.dispose();
  });

  it("keeps Tactical Officer off on default AstraDaemon boot, seals and scrubs Valve GSI tokens, and serves tactical.* daemon RPCs", async () => {
    const dataDir = join(tempDir, "daemon-data");
    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      encryptionPassphrase: "tactical-daemon-test-passphrase",
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    try {
      const initial = daemon.getTacticalOfficerStatus();
      expect(initial.enabled).toBe(false);
      expect(initial.state).toBe("off");
      expect(initial.sources.eliteDangerous.active).toBe(false);
      expect(initial.sources.valveGsi.listening).toBe(false);
      expect(initial.sources.simRacing.listening).toBe(false);

      const gen = (await invokeDaemonRpc(daemon, "tactical.generateGsiToken")) as {
        ok: boolean;
        token: string;
      };
      expect(gen.ok).toBe(true);
      expect(gen.token.length).toBeGreaterThanOrEqual(32);

      const statusAfterToken = (await invokeDaemonRpc(daemon, "tactical.status")) as Record<string, unknown>;
      expect(JSON.stringify(statusAfterToken)).not.toContain(gen.token);

      const cfg = daemon.getConfigStore().value;
      const settingsView = toTacticalOfficerSettingsView(cfg.tacticalOfficer);
      expect(settingsView.valveGsi.hasAuthToken).toBe(true);
      expect(JSON.stringify(settingsView)).not.toContain(gen.token);

      const masked = maskConfigSecrets(cfg);
      expect(JSON.stringify(masked)).not.toContain(gen.token);

      const redactions = collectConfigRedactionLists(cfg);
      expect(redactions.credentials).toContain(gen.token);

      const preview = (await invokeDaemonRpc(daemon, "tactical.generateGsiConfig", {
        game: "dota2",
        includeRealToken: false,
      })) as { ok: boolean; hasRealToken: boolean; content: string };
      expect(preview.ok).toBe(true);
      expect(preview.hasRealToken).toBe(false);
      expect(preview.content).toContain("<YOUR_GSI_TOKEN>");
      expect(preview.content).not.toContain(gen.token);

      await invokeDaemonRpc(daemon, "tactical.configure", {
        enabled: true,
        eliteDangerous: { enabled: false },
        valveGsi: { enabled: false },
        simRacing: { enabled: false },
      });
      await invokeDaemonRpc(daemon, "tactical.ingestSnapshot", {
        game: "war-thunder",
        payload: {
          valid: true,
          "IAS, km/h": 540,
          "throttle 1, %": 105,
          "Mfuel, kg": 35,
          "Mfuel0, kg": 400,
          "oil temp 1, C": 132,
          Ny: 4.8,
        },
      });
      expect(daemon.getTacticalOfficerStatus().combat.inCombat).toBe(true);
      expect(daemon.getTacticalOfficerStatus().queuedCallouts).toBeGreaterThanOrEqual(1);

      await invokeDaemonRpc(daemon, "tactical.clearGsiToken");
      expect(daemon.getConfigStore().value.tacticalOfficer.valveGsi.authToken).toBe("");
      expect(daemon.getConfigStore().value.tacticalOfficer.valveGsi.enabled).toBe(false);
    } finally {
      await daemon.stop();
    }

    const freshCfg = new ConfigStore(join(tempDir, "fresh-config.json"));
    await freshCfg.load();
    expect(freshCfg.value.tacticalOfficer.enabled).toBe(false);
    expect(freshCfg.value.tacticalOfficer.valveGsi.enabled).toBe(false);
    expect(freshCfg.value.tacticalOfficer.simRacing.enabled).toBe(false);
  });

  it("expands lan-game-copilot plugin with read-only Elite Dangerous, CS2, Dota 2, and Sim-racing parsers while keeping network-free honesty and path containment", async () => {
    const telemetryDir = join(tempDir, "approved-telemetry");
    await mkdir(telemetryDir, { recursive: true });

    const edStatus = join(telemetryDir, "Status.json");
    const edJournal = join(telemetryDir, "Journal.2026-12-06T230000.01.log");
    const cs2Json = join(telemetryDir, "cs2.json");
    const dotaJson = join(telemetryDir, "dota2.json");
    const simJson = join(telemetryDir, "sim.json");

    await writeFile(
      edStatus,
      JSON.stringify({
        Flags: (1 << 4) | (1 << 3) | (1 << 19),
        Flags2: 0,
        Pips: [2, 4, 6],
        Fuel: { FuelMain: 3.5, FuelReservoir: 0.4 },
        LegalState: "Clean",
      }),
      "utf8",
    );
    await writeFile(
      edJournal,
      [
        JSON.stringify({ event: "LoadGame", Commander: "CMDR Test", Ship: "Anaconda" }),
        JSON.stringify({ event: "UnderAttack", Target: "You" }),
      ].join("\n") + "\n",
      "utf8",
    );
    await writeFile(
      cs2Json,
      JSON.stringify({
        map: { name: "de_ancient", phase: "live", team_ct: { score: 5 }, team_t: { score: 6 } },
        round: { phase: "freezetime" },
        player: { state: { health: 100, armor: 100, money: 4900, equip_value: 3900 } },
      }),
      "utf8",
    );
    await writeFile(
      dotaJson,
      JSON.stringify({
        map: { game_state: "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS", clock_time: 1200, radiant_score: 14, dire_score: 11, roshan_state: "alive" },
        hero: { name: "npc_dota_hero_axe", alive: true, health_percent: 40, mana_percent: 60, level: 13, stunned: true },
        player: { kills: 5, deaths: 1, assists: 7, gold: 1850, gpm: 520, xpm: 610 },
      }),
      "utf8",
    );
    await writeFile(
      simJson,
      JSON.stringify({
        speedKmh: 210,
        rpm: 7200,
        gear: 5,
        lap: 9,
        position: 3,
        fuelPct: 24,
        tireWearPct: 68,
        lateralG: 1.45,
        inPit: false,
      }),
      "utf8",
    );

    const plugin = createLanGameCopilotPlugin({
      approvedTelemetryDirs: [telemetryDir],
      httpAvailable: false,
    });

    const edRes = await plugin.handleTool("plugin:game.official_telemetry", {
      game: "elite-dangerous",
      filePath: edStatus,
    });
    expect(edRes["readOnly"]).toBe(true);
    expect(edRes["outsideText"]).toBe(true);
    expect((edRes["combatState"] as { inCombat: boolean }).inCombat).toBe(false);

    const edJournalRes = await plugin.handleTool("plugin:game.official_telemetry", {
      game: "elite",
      filePath: edJournal,
    });
    expect((edJournalRes["combatState"] as { inCombat: boolean }).inCombat).toBe(true);

    const cs2Res = await plugin.handleTool("plugin:game.official_telemetry", {
      game: "cs2",
      filePath: cs2Json,
    });
    expect((cs2Res["combatState"] as { inCombat: boolean }).inCombat).toBe(false);

    const dotaRes = await plugin.handleTool("plugin:game.official_telemetry", {
      game: "dota2",
      filePath: dotaJson,
    });
    expect((dotaRes["combatState"] as { inCombat: boolean }).inCombat).toBe(true);

    const simRes = await plugin.handleTool("plugin:game.official_telemetry", {
      game: "sim-racing",
      filePath: simJson,
    });
    expect((simRes["combatState"] as { inCombat: boolean }).inCombat).toBe(true);

    const httpUnavail = await executeLanGameCopilot(
      { tool: "plugin:game.official_telemetry", args: { game: "cs2", host: "127.0.0.1" } },
      { approvedTelemetryDirs: [telemetryDir] },
    );
    expect(httpUnavail).toMatchObject({
      ok: false,
      game: "cs2",
      reason: OFFICIAL_TELEMETRY_HTTP_UNAVAILABLE,
    });

    await expect(
      plugin.handleTool("plugin:game.official_telemetry", {
        game: "elite-dangerous",
        filePath: "/proc/self/mem",
      }),
    ).rejects.toThrow(/forbidden|memory|refused/i);

    expect(parseEliteDangerousStatus({ Flags: 1 << 23 }).combatState.inCombat).toBe(true);
    expect(parseEliteDangerousJournal('{"event":"Docked","StationName":"Jameson Memorial"}').combatState.inCombat).toBe(false);
    expect(parseCs2GsiTelemetry({ map: { phase: "live" }, round: { phase: "live" }, player: { state: { health: 90 } } }).combatState.inCombat).toBe(true);
    expect(parseDota2GsiTelemetry({ map: { game_state: "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS" }, hero: { alive: false } }).combatState.inCombat).toBe(false);
    expect(parseSimRacingTelemetry({ speedKmh: 240, lateralG: 0.1, inPit: false }).combatState.inCombat).toBe(false);
  });
});
