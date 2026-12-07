import { createSocket, type RemoteInfo, type Socket } from "node:dgram";
import type { TacticalSimRacingFormat } from "../../shared/tacticalOfficer.ts";
import {
  asRecord,
  clampNum,
  cleanTacticalText,
  finiteNum,
  type TacticalCandidateCallout,
  type TacticalNormalizedUpdate,
} from "./sanitize.ts";

/**
 * Sim-racing telemetry UDP receiver & binary/JSON packet decoders.
 *
 * Security invariants:
 * - Fail-closed loopback-only (`127.0.0.1` ONLY — binds exclusively to `127.0.0.1` and
 *   drops every datagram whose `rinfo.address !== "127.0.0.1"`).
 * - Strict packet length limits (<= 16 KiB) and explicit buffer bounds checks before every
 *   binary read (`DataView` / `Buffer.read*LE`), finite-number clamping, and zero throws on
 *   malformed or truncated packets.
 * - Supports standard published formats:
 *   1. Forza Data Out binary UDP (Sled 232B, Car Dash 311B, Horizon 4/5 324B, FM2023 331B)
 *   2. EA / Codemasters F1 UDP (2020–2024 header + Motion/Session/Lap/CarTelemetry/CarStatus/CarDamage)
 *   3. SimHub / Assetto Corsa / iRacing JSON UDP bridge packets
 */

const MAX_UDP_PACKET_BYTES = 16 * 1024;
const GRAVITY_MS2 = 9.80665;
const FORZA_SLED_BYTES = 232;
const FORZA_DASH_BYTES = 311;
const FORZA_HORIZON_BYTES = 324;
const FORZA_FM2023_BYTES = 331;

export type SimRacingFlag = "none" | "green" | "yellow" | "blue" | "red" | "white" | "checkered";

export interface SimRacingSnapshot {
  format: "forza" | "f1" | "json";
  raceOn: boolean;
  speedKmh: number;
  rpm: number;
  maxRpm: number;
  gear: number;
  lap: number;
  totalLaps: number | null;
  position: number;
  fuelPct: number | null;
  fuelLaps: number | null;
  tireWearPct: number | null;
  tireTempC: number | null;
  damagePct: number | null;
  inPit: boolean;
  pitLimiter: boolean;
  flag: SimRacingFlag;
  lateralG: number;
  longitudinalG: number;
  steer: number;
  throttle: number;
  brake: number;
  gapAheadSec: number | null;
  gapBehindSec: number | null;
  trackName: string | null;
  carName: string | null;
}

export interface F1TelemetryState {
  speedKmh: number;
  rpm: number;
  maxRpm: number;
  gear: number;
  lap: number;
  totalLaps: number | null;
  position: number;
  fuelInTank: number | null;
  fuelLaps: number | null;
  tireWearPct: number | null;
  tireTempC: number | null;
  damagePct: number | null;
  inPit: boolean;
  pitLimiter: boolean;
  flag: SimRacingFlag;
  lateralG: number;
  longitudinalG: number;
  steer: number;
  throttle: number;
  brake: number;
  raceOn: boolean;
}

export function createInitialF1State(): F1TelemetryState {
  return {
    speedKmh: 0,
    rpm: 0,
    maxRpm: 13_000,
    gear: 0,
    lap: 1,
    totalLaps: null,
    position: 1,
    fuelInTank: null,
    fuelLaps: null,
    tireWearPct: null,
    tireTempC: null,
    damagePct: null,
    inPit: false,
    pitLimiter: false,
    flag: "green",
    lateralG: 0,
    longitudinalG: 0,
    steer: 0,
    throttle: 0,
    brake: 0,
    raceOn: true,
  };
}

function safeFloatLE(buf: Buffer, offset: number, fallback = 0): number {
  if (offset < 0 || offset + 4 > buf.length) return fallback;
  const val = buf.readFloatLE(offset);
  return Number.isFinite(val) ? val : fallback;
}

function safeInt32LE(buf: Buffer, offset: number, fallback = 0): number {
  if (offset < 0 || offset + 4 > buf.length) return fallback;
  return buf.readInt32LE(offset);
}

function safeUInt16LE(buf: Buffer, offset: number, fallback = 0): number {
  if (offset < 0 || offset + 2 > buf.length) return fallback;
  return buf.readUInt16LE(offset);
}

function safeUInt8(buf: Buffer, offset: number, fallback = 0): number {
  if (offset < 0 || offset + 1 > buf.length) return fallback;
  return buf.readUInt8(offset);
}

function safeInt8(buf: Buffer, offset: number, fallback = 0): number {
  if (offset < 0 || offset + 1 > buf.length) return fallback;
  return buf.readInt8(offset);
}

/**
 * Decodes Forza Motorsport / Forza Horizon Data Out binary UDP packets
 * (Sled 232B, Car Dash 311B, Horizon 4/5 324B, Motorsport 2023 331B).
 */
export function parseForzaDataOutPacket(buf: Buffer): SimRacingSnapshot | null {
  if (buf.length < FORZA_SLED_BYTES || buf.length > MAX_UDP_PACKET_BYTES) return null;
  const isRaceOnRaw = safeInt32LE(buf, 0, -1);
  if (isRaceOnRaw !== 0 && isRaceOnRaw !== 1) return null;

  const raceOn = isRaceOnRaw === 1;
  const maxRpm = clampNum(safeFloatLE(buf, 8, 8000), 0, 30_000);
  const rpm = clampNum(safeFloatLE(buf, 16, 0), 0, 30_000);
  const accelX = safeFloatLE(buf, 20, 0);
  const accelZ = safeFloatLE(buf, 28, 0);
  const velX = safeFloatLE(buf, 32, 0);
  const velY = safeFloatLE(buf, 36, 0);
  const velZ = safeFloatLE(buf, 40, 0);

  let speedMs = Math.hypot(velX, velY, velZ);
  let fuelPct: number | null = null;
  let tireTempC: number | null = null;
  let tireWearPct: number | null = null;
  let lap = 1;
  let position = 1;
  let throttle = 0;
  let brake = 0;
  let gear = 0;
  let steer = 0;

  // Horizon 4/5 (324B) inserts a 12-byte Horizon-specific header right after the 232B Sled block.
  const hasDash = buf.length >= FORZA_DASH_BYTES;
  const dashBase = buf.length === FORZA_HORIZON_BYTES ? 244 : 232;
  if (hasDash && dashBase + 79 <= buf.length) {
    const dashSpeed = safeFloatLE(buf, dashBase + 12, speedMs);
    if (dashSpeed >= 0 && dashSpeed < 300) speedMs = dashSpeed;

    // Tire temps are in Fahrenheit in Forza Car Dash; convert to Celsius if plausible.
    const tFl = safeFloatLE(buf, dashBase + 24, 0);
    const tFr = safeFloatLE(buf, dashBase + 28, 0);
    const tRl = safeFloatLE(buf, dashBase + 32, 0);
    const tRr = safeFloatLE(buf, dashBase + 36, 0);
    const maxTempF = Math.max(tFl, tFr, tRl, tRr);
    if (maxTempF > 32 && maxTempF < 500) {
      tireTempC = Math.round(((maxTempF - 32) * 5) / 9);
    }

    const rawFuel = safeFloatLE(buf, dashBase + 44, -1);
    if (rawFuel >= 0 && rawFuel <= 1.05) {
      fuelPct = Math.round(clampNum(rawFuel, 0, 1) * 100);
    }

    lap = Math.max(1, safeUInt16LE(buf, dashBase + 68, 0) + 1);
    position = Math.max(1, safeUInt8(buf, dashBase + 70, 1));
    throttle = Number((safeUInt8(buf, dashBase + 71, 0) / 255).toFixed(2));
    brake = Number((safeUInt8(buf, dashBase + 72, 0) / 255).toFixed(2));
    gear = safeUInt8(buf, dashBase + 75, 0);
    steer = Number(clampNum(safeInt8(buf, dashBase + 76, 0) / 127, -1, 1).toFixed(2));

    // Forza Motorsport 2023 (331B) adds normalized tire wear floats [0..1] at bytes 315..327.
    if (buf.length >= FORZA_FM2023_BYTES && dashBase === 232) {
      const wearVals = [
        safeFloatLE(buf, 315, 0),
        safeFloatLE(buf, 319, 0),
        safeFloatLE(buf, 323, 0),
        safeFloatLE(buf, 327, 0),
      ];
      const maxWear = Math.max(...wearVals);
      if (maxWear >= 0 && maxWear <= 1.5) {
        tireWearPct = Math.round(clampNum(maxWear, 0, 1) * 100);
      }
    }
  }

  return {
    format: "forza",
    raceOn,
    speedKmh: Math.round(clampNum(speedMs * 3.6, 0, 600)),
    rpm: Math.round(rpm),
    maxRpm: Math.round(maxRpm),
    gear,
    lap,
    totalLaps: null,
    position,
    fuelPct,
    fuelLaps: null,
    tireWearPct,
    tireTempC,
    damagePct: null,
    inPit: false,
    pitLimiter: false,
    flag: raceOn ? "green" : "none",
    lateralG: Number(clampNum(accelX / GRAVITY_MS2, -10, 10).toFixed(2)),
    longitudinalG: Number(clampNum(accelZ / GRAVITY_MS2, -10, 10).toFixed(2)),
    steer,
    throttle,
    brake,
    gapAheadSec: null,
    gapBehindSec: null,
    trackName: null,
    carName: null,
  };
}

/**
 * Decodes EA / Codemasters F1 UDP telemetry packets (2020–2024 formats) into an
 * accumulated `F1TelemetryState` with strict bounds checks.
 */
export function parseF1UdpPacket(
  buf: Buffer,
  state: F1TelemetryState,
): SimRacingSnapshot | null {
  if (buf.length < 24 || buf.length > MAX_UDP_PACKET_BYTES) return null;
  const packetFormat = safeUInt16LE(buf, 0, 0);
  if (packetFormat < 2020 || packetFormat > 2030) return null;

  const is2023Plus = packetFormat >= 2023;
  const headerSize = is2023Plus ? 29 : 24;
  if (buf.length < headerSize) return null;

  const packetId = safeUInt8(buf, is2023Plus ? 6 : 5, 255);
  const playerCarIndex = safeUInt8(buf, is2023Plus ? 27 : 22, 0);
  if (playerCarIndex >= 22) return null;

  if (packetId === 0) {
    // Motion packet: 60 bytes per car; gForceLateral at +36, gForceLongitudinal at +40
    const carOff = headerSize + playerCarIndex * 60;
    if (carOff + 44 <= buf.length) {
      state.lateralG = Number(clampNum(safeFloatLE(buf, carOff + 36, 0), -10, 10).toFixed(2));
      state.longitudinalG = Number(clampNum(safeFloatLE(buf, carOff + 40, 0), -10, 10).toFixed(2));
    }
  } else if (packetId === 1) {
    // Session packet: totalLaps at header+3, safetyCarStatus near end (bounds-checked)
    if (headerSize + 4 <= buf.length) {
      const laps = safeUInt8(buf, headerSize + 3, 0);
      if (laps > 0) state.totalLaps = laps;
    }
  } else if (packetId === 2) {
    // Lap Data packet: F1 2023/2024 uses 50B or 53B/57B strides; compact simplified check
    const stride = packetFormat >= 2024 ? 57 : packetFormat === 2023 ? 50 : 43;
    const carOff = headerSize + playerCarIndex * stride;
    if (carOff + 36 <= buf.length) {
      const posOff = packetFormat >= 2023 ? 32 : 30;
      const lapOff = packetFormat >= 2023 ? 33 : 31;
      const pitOff = packetFormat >= 2023 ? 34 : 32;
      const pos = safeUInt8(buf, carOff + posOff, state.position);
      const lap = safeUInt8(buf, carOff + lapOff, state.lap);
      const pit = safeUInt8(buf, carOff + pitOff, 0);
      if (pos >= 1 && pos <= 22) state.position = pos;
      if (lap >= 1 && lap <= 200) state.lap = lap;
      state.inPit = pit > 0;
    }
  } else if (packetId === 6) {
    // Car Telemetry packet: 60 bytes per car (speed u16 @+0, throttle f32 @+2, steer f32 @+6, brake f32 @+10, gear i8 @+15, rpm u16 @+16, tyreSurfaceTemp[4] u8 @+26..29)
    const carOff = headerSize + playerCarIndex * 60;
    if (carOff + 30 <= buf.length) {
      state.speedKmh = clampNum(safeUInt16LE(buf, carOff, 0), 0, 500);
      state.throttle = Number(clampNum(safeFloatLE(buf, carOff + 2, 0), 0, 1).toFixed(2));
      state.steer = Number(clampNum(safeFloatLE(buf, carOff + 6, 0), -1, 1).toFixed(2));
      state.brake = Number(clampNum(safeFloatLE(buf, carOff + 10, 0), 0, 1).toFixed(2));
      state.gear = safeInt8(buf, carOff + 15, 0);
      state.rpm = safeUInt16LE(buf, carOff + 16, 0);
      const tMax = Math.max(
        safeUInt8(buf, carOff + 26, 0),
        safeUInt8(buf, carOff + 27, 0),
        safeUInt8(buf, carOff + 28, 0),
        safeUInt8(buf, carOff + 29, 0),
      );
      if (tMax > 0) state.tireTempC = tMax;
    }
  } else if (packetId === 7) {
    // Car Status packet: pitLimiterStatus @+4, fuelInTank f32 @+5, fuelCapacity f32 @+9, fuelRemainingLaps f32 @+13, maxRPM u16 @+17, vehicleFiaFlags i8 @+36
    const stride = packetFormat >= 2023 ? 55 : 47;
    const carOff = headerSize + playerCarIndex * stride;
    if (carOff + 37 <= buf.length) {
      state.pitLimiter = safeUInt8(buf, carOff + 4, 0) === 1;
      state.fuelInTank = Number(clampNum(safeFloatLE(buf, carOff + 5, 0), 0, 200).toFixed(2));
      const cap = safeFloatLE(buf, carOff + 9, 110);
      const remLaps = safeFloatLE(buf, carOff + 13, 0);
      if (Number.isFinite(remLaps) && remLaps >= 0 && remLaps < 200) {
        state.fuelLaps = Number(remLaps.toFixed(1));
      }
      if (cap > 0) {
        state.maxRpm = Math.max(1000, safeUInt16LE(buf, carOff + 17, 13_000));
      }
      const fiaFlag = safeInt8(buf, carOff + 36, 0);
      state.flag =
        fiaFlag === 1
          ? "green"
          : fiaFlag === 2
            ? "blue"
            : fiaFlag === 3
              ? "yellow"
              : fiaFlag === 4
                ? "red"
                : "none";
    }
  } else if (packetId === 10) {
    // Car Damage packet: tyresWear[4] f32 @+0..15, frontLeftWingDamage u8 @+24, frontRightWing @+25, rearWing @+26, engine @+32
    const stride = packetFormat >= 2023 ? 42 : 39;
    const carOff = headerSize + playerCarIndex * stride;
    if (carOff + 33 <= buf.length) {
      const wear = Math.max(
        safeFloatLE(buf, carOff, 0),
        safeFloatLE(buf, carOff + 4, 0),
        safeFloatLE(buf, carOff + 8, 0),
        safeFloatLE(buf, carOff + 12, 0),
      );
      state.tireWearPct = Math.round(clampNum(wear, 0, 100));
      state.damagePct = Math.max(
        safeUInt8(buf, carOff + 24, 0),
        safeUInt8(buf, carOff + 25, 0),
        safeUInt8(buf, carOff + 26, 0),
        safeUInt8(buf, carOff + 32, 0),
      );
    }
  } else {
    return null;
  }

  return {
    format: "f1",
    raceOn: state.raceOn,
    speedKmh: state.speedKmh,
    rpm: state.rpm,
    maxRpm: state.maxRpm,
    gear: state.gear,
    lap: state.lap,
    totalLaps: state.totalLaps,
    position: state.position,
    fuelPct: state.fuelInTank !== null ? Math.round(clampNum((state.fuelInTank / 110) * 100, 0, 100)) : null,
    fuelLaps: state.fuelLaps,
    tireWearPct: state.tireWearPct,
    tireTempC: state.tireTempC,
    damagePct: state.damagePct,
    inPit: state.inPit,
    pitLimiter: state.pitLimiter,
    flag: state.flag,
    lateralG: state.lateralG,
    longitudinalG: state.longitudinalG,
    steer: state.steer,
    throttle: state.throttle,
    brake: state.brake,
    gapAheadSec: null,
    gapBehindSec: null,
    trackName: null,
    carName: null,
  };
}

function normalizeFlag(raw: unknown): SimRacingFlag {
  const s = cleanTacticalText(raw, 24).toLowerCase();
  if (s === "green" || s === "yellow" || s === "blue" || s === "red" || s === "white" || s === "checkered") {
    return s;
  }
  return "none";
}

/** Decodes SimHub / Assetto Corsa / iRacing JSON UDP telemetry packet. */
export function parseSimRacingJsonPacket(input: Buffer | unknown): SimRacingSnapshot | null {
  let rec: Record<string, unknown> | null = null;
  if (Buffer.isBuffer(input)) {
    if (input.length === 0 || input.length > MAX_UDP_PACKET_BYTES) return null;
    try {
      rec = asRecord(JSON.parse(input.toString("utf8")));
    } catch {
      return null;
    }
  } else {
    rec = asRecord(input);
  }
  if (!rec) return null;

  const optNum = (key: string): number | null => {
    const v = rec?.[key];
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  };

  const totalLapsVal = optNum("totalLaps");
  const fuelPctVal = optNum("fuelPct");
  const fuelLapsVal = optNum("fuelLaps");
  const tireWearPctVal = optNum("tireWearPct");
  const tireTempCVal = optNum("tireTempC");
  const damagePctVal = optNum("damagePct");
  const gapAheadVal = optNum("gapAheadSec");
  const gapBehindVal = optNum("gapBehindSec");

  return {
    format: "json",
    raceOn: rec["paused"] !== true && rec["raceOn"] !== false,
    speedKmh: Math.round(clampNum(finiteNum(rec["speedKmh"] ?? rec["speed"], 0), 0, 600)),
    rpm: Math.round(clampNum(finiteNum(rec["rpm"], 0), 0, 30_000)),
    maxRpm: Math.round(clampNum(finiteNum(rec["maxRpm"], 8000), 1000, 30_000)),
    gear: Math.round(clampNum(finiteNum(rec["gear"], 0), -1, 10)),
    lap: Math.max(1, Math.round(finiteNum(rec["lap"], 1))),
    totalLaps: totalLapsVal !== null ? Math.max(1, Math.round(totalLapsVal)) : null,
    position: Math.max(1, Math.round(finiteNum(rec["position"], 1))),
    fuelPct: fuelPctVal !== null ? Math.round(clampNum(fuelPctVal, 0, 100)) : null,
    fuelLaps: fuelLapsVal !== null ? Number(clampNum(fuelLapsVal, 0, 500).toFixed(1)) : null,
    tireWearPct: tireWearPctVal !== null ? Math.round(clampNum(tireWearPctVal, 0, 100)) : null,
    tireTempC: tireTempCVal !== null ? Math.round(clampNum(tireTempCVal, 0, 300)) : null,
    damagePct: damagePctVal !== null ? Math.round(clampNum(damagePctVal, 0, 100)) : null,
    inPit: rec["inPit"] === true,
    pitLimiter: rec["pitLimiter"] === true,
    flag: normalizeFlag(rec["flag"]),
    lateralG: Number(clampNum(finiteNum(rec["lateralG"], 0), -10, 10).toFixed(2)),
    longitudinalG: Number(clampNum(finiteNum(rec["longitudinalG"], 0), -10, 10).toFixed(2)),
    steer: Number(clampNum(finiteNum(rec["steer"] ?? rec["steerAngle"], 0), -1, 1).toFixed(2)),
    throttle: Number(clampNum(finiteNum(rec["throttle"], 0), 0, 1).toFixed(2)),
    brake: Number(clampNum(finiteNum(rec["brake"], 0), 0, 1).toFixed(2)),
    gapAheadSec: gapAheadVal !== null ? Number(Math.max(0, gapAheadVal).toFixed(2)) : null,
    gapBehindSec: gapBehindVal !== null ? Number(Math.max(0, gapBehindVal).toFixed(2)) : null,
    trackName: cleanTacticalText(rec["trackName"] ?? rec["track"], 64) || null,
    carName: cleanTacticalText(rec["carName"] ?? rec["car"], 64) || null,
  };
}

/**
 * Evaluates a decoded sim-racing telemetry frame into combat (mid-corner / heavy braking /
 * wheel-to-wheel) vs lull (pit lane / paused / checkered / clean straight) and tactical callouts.
 */
export function evaluateSimRacingSnapshot(
  snap: SimRacingSnapshot,
  prev: SimRacingSnapshot | null,
): TacticalNormalizedUpdate {
  const wheelToWheel =
    (snap.gapAheadSec !== null && snap.gapAheadSec < 0.8) ||
    (snap.gapBehindSec !== null && snap.gapBehindSec < 0.8);
  const highCornerLoad = Math.abs(snap.lateralG) >= 0.75 || Math.abs(snap.steer) >= 0.35;
  const heavyBraking = snap.brake >= 0.45 && snap.speedKmh >= 60;

  const isLull =
    !snap.raceOn ||
    snap.inPit ||
    snap.pitLimiter ||
    snap.flag === "checkered";
  const inCombat = !isLull && (highCornerLoad || heavyBraking || wheelToWheel);

  const combatReason = !snap.raceOn
    ? "paused"
    : snap.inPit || snap.pitLimiter
      ? "pit-lane"
      : snap.flag === "checkered"
        ? "checkered-flag"
        : wheelToWheel
          ? "wheel-to-wheel"
          : highCornerLoad
            ? "mid-corner-high-g"
            : heavyBraking
              ? "braking-zone"
              : "clean-straight";

  const callouts: TacticalCandidateCallout[] = [];

  if (snap.fuelLaps !== null && snap.fuelLaps <= 2.5) {
    callouts.push({
      game: "sim-racing",
      category: "low-fuel",
      priority: snap.fuelLaps <= 1.2 ? "critical" : "high",
      text: `Race engineer alert: only ${snap.fuelLaps} laps of fuel left — box soon.`,
      plain: `Sim-racing: Low fuel (${snap.fuelLaps} laps left).`,
      ttlMs: 90_000,
      dedupeMs: 60_000,
    });
  } else if (snap.fuelPct !== null && snap.fuelPct <= 15 && snap.raceOn) {
    callouts.push({
      game: "sim-racing",
      category: "low-fuel",
      priority: snap.fuelPct <= 8 ? "critical" : "high",
      text: `Race engineer alert: fuel down to ${snap.fuelPct}% — plan your pit window.`,
      plain: `Sim-racing: Low fuel (${snap.fuelPct}%).`,
      ttlMs: 90_000,
      dedupeMs: 60_000,
    });
  }

  if (snap.tireWearPct !== null && snap.tireWearPct >= 75) {
    callouts.push({
      game: "sim-racing",
      category: "tire-wear",
      priority: snap.tireWearPct >= 88 ? "critical" : "high",
      text: `Tires are at ${snap.tireWearPct}% wear — consider pitting on the next straight.`,
      plain: `Sim-racing: Tire wear ${snap.tireWearPct}%.`,
      ttlMs: 90_000,
      dedupeMs: 60_000,
    });
  }

  if (snap.damagePct !== null && snap.damagePct >= 25 && (prev?.damagePct ?? 0) < 25) {
    callouts.push({
      game: "sim-racing",
      category: "car-damage",
      priority: "high",
      text: `Car damage reached ${snap.damagePct}% — balance may shift in fast corners.`,
      plain: `Sim-racing: Car damage ${snap.damagePct}%.`,
      ttlMs: 90_000,
      dedupeMs: 60_000,
    });
  }

  if (snap.flag === "yellow" && prev?.flag !== "yellow") {
    callouts.push({
      game: "sim-racing",
      category: "yellow-flag",
      priority: "high",
      text: "Yellow flag on track — watch for slow cars ahead.",
      plain: "Sim-racing: Yellow flag.",
      ttlMs: 25_000,
      dedupeMs: 20_000,
    });
  } else if (snap.flag === "checkered" && prev?.flag !== "checkered") {
    callouts.push({
      game: "sim-racing",
      category: "checkered-flag",
      priority: "high",
      text: `Checkered flag! Finished P${snap.position} after ${snap.lap} laps.`,
      plain: `Sim-racing: Checkered flag — P${snap.position} (Lap ${snap.lap}).`,
      ttlMs: 60_000,
    });
  }

  if (prev && snap.lap > prev.lap && snap.raceOn) {
    const fuelPart =
      snap.fuelLaps !== null
        ? `, ${snap.fuelLaps} laps fuel`
        : snap.fuelPct !== null
          ? `, fuel ${snap.fuelPct}%`
          : "";
    callouts.push({
      game: "sim-racing",
      category: "lap-complete",
      priority: "low",
      key: `sim:lap:${snap.lap}`,
      text: `Lap ${snap.lap}${snap.totalLaps ? `/${snap.totalLaps}` : ""} started in P${snap.position}${fuelPart}.`,
      plain: `Sim-racing: Lap ${snap.lap} — P${snap.position}${fuelPart}.`,
      ttlMs: 30_000,
      dedupeMs: 15_000,
    });
  }

  return {
    game: "sim-racing",
    source: `sim-racing:${snap.format}`,
    inCombat,
    combatReason,
    summary: `Sim-racing (${snap.format}${snap.trackName ? ` · ${snap.trackName}` : ""}): P${snap.position} L${snap.lap}, ${snap.speedKmh} km/h, G${snap.gear}, ${snap.rpm} RPM, lat ${snap.lateralG}G${snap.inPit ? " [PIT]" : ""}`,
    metrics: {
      format: snap.format,
      raceOn: snap.raceOn,
      speedKmh: snap.speedKmh,
      rpm: snap.rpm,
      gear: snap.gear,
      lap: snap.lap,
      position: snap.position,
      ...(snap.fuelPct !== null ? { fuelPct: snap.fuelPct } : {}),
      ...(snap.fuelLaps !== null ? { fuelLaps: snap.fuelLaps } : {}),
      ...(snap.tireWearPct !== null ? { tireWearPct: snap.tireWearPct } : {}),
      ...(snap.tireTempC !== null ? { tireTempC: snap.tireTempC } : {}),
      ...(snap.damagePct !== null ? { damagePct: snap.damagePct } : {}),
      inPit: snap.inPit,
      pitLimiter: snap.pitLimiter,
      flag: snap.flag,
      lateralG: snap.lateralG,
      steer: snap.steer,
      brake: snap.brake,
    },
    callouts,
    outsideText: true,
  };
}

export interface SimRacingUdpReceiverOptions {
  /** Loopback UDP port (0 = ephemeral port for tests; default 47827). */
  port: number;
  format?: TacticalSimRacingFormat;
  onUpdate: (update: TacticalNormalizedUpdate) => void;
  onRejected?: (reason: string) => void;
}

export interface SimRacingUdpStatus {
  listening: boolean;
  host: "127.0.0.1";
  port: number | null;
  format: TacticalSimRacingFormat;
  detectedFormat: string | null;
  packetsAccepted: number;
  packetsRejected: number;
  error: string | null;
}

export class SimRacingUdpReceiver {
  private readonly options: SimRacingUdpReceiverOptions;
  private readonly f1State = createInitialF1State();
  private socket: Socket | null = null;
  private boundPort: number | null = null;
  private prevSnapshot: SimRacingSnapshot | null = null;
  private detectedFormat: string | null = null;
  private packetsAccepted = 0;
  private packetsRejected = 0;
  private lastError: string | null = null;

  constructor(options: SimRacingUdpReceiverOptions) {
    this.options = options;
  }

  get port(): number | null {
    return this.boundPort;
  }

  getStatus(): SimRacingUdpStatus {
    return {
      listening: this.socket !== null && this.boundPort !== null,
      host: "127.0.0.1",
      port: this.boundPort,
      format: this.options.format ?? "auto",
      detectedFormat: this.detectedFormat,
      packetsAccepted: this.packetsAccepted,
      packetsRejected: this.packetsRejected,
      error: this.lastError,
    };
  }

  async start(): Promise<{ ok: boolean; port: number | null; error: string | null }> {
    if (this.socket && this.boundPort !== null) {
      return { ok: true, port: this.boundPort, error: null };
    }
    const port = Math.trunc(this.options.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      this.lastError = `Invalid sim-racing UDP port "${this.options.port}".`;
      return { ok: false, port: null, error: this.lastError };
    }

    const sock = createSocket("udp4");
    sock.on("message", (msg, rinfo) => {
      this.handleDatagram(msg, rinfo);
    });

    return await new Promise((resolveStart) => {
      const onError = (err: Error): void => {
        this.lastError = err.message;
        try {
          sock.close();
        } catch {
          // Ignore close errors after bind failure.
        }
        this.socket = null;
        this.boundPort = null;
        resolveStart({ ok: false, port: null, error: err.message });
      };
      sock.once("error", onError);
      // Strictly loopback 127.0.0.1 ONLY — never 0.0.0.0 or LAN.
      sock.bind(port, "127.0.0.1", () => {
        sock.off("error", onError);
        sock.on("error", (err) => {
          this.lastError = err.message;
        });
        const addr = sock.address();
        this.socket = sock;
        this.boundPort = addr.port;
        this.lastError = null;
        resolveStart({ ok: true, port: this.boundPort, error: null });
      });
    });
  }

  async stop(): Promise<void> {
    const sock = this.socket;
    this.socket = null;
    this.boundPort = null;
    if (!sock) return;
    await new Promise<void>((resolveStop) => {
      try {
        sock.close(() => resolveStop());
      } catch {
        resolveStop();
      }
    });
  }

  private decodePacket(msg: Buffer): SimRacingSnapshot | null {
    const fmt = this.options.format ?? "auto";
    if (fmt === "json") return parseSimRacingJsonPacket(msg);
    if (fmt === "forza") return parseForzaDataOutPacket(msg);
    if (fmt === "f1") return parseF1UdpPacket(msg, this.f1State);

    // Auto-detect safely
    if (msg.length > 0 && msg[0] === 0x7b) {
      const jsonSnap = parseSimRacingJsonPacket(msg);
      if (jsonSnap) return jsonSnap;
    }
    if (msg.length >= 24) {
      const maybeYear = msg.readUInt16LE(0);
      if (maybeYear >= 2020 && maybeYear <= 2030) {
        const f1Snap = parseF1UdpPacket(msg, this.f1State);
        if (f1Snap) return f1Snap;
      }
    }
    if (msg.length >= FORZA_SLED_BYTES) {
      const forzaSnap = parseForzaDataOutPacket(msg);
      if (forzaSnap) return forzaSnap;
    }
    return null;
  }

  private handleDatagram(msg: Buffer, rinfo: RemoteInfo): void {
    if (rinfo.address !== "127.0.0.1") {
      this.packetsRejected += 1;
      this.options.onRejected?.(`Refused non-loopback UDP packet from ${rinfo.address}`);
      return;
    }
    if (msg.length === 0 || msg.length > MAX_UDP_PACKET_BYTES) {
      this.packetsRejected += 1;
      this.options.onRejected?.("Dropped empty or oversized UDP telemetry packet.");
      return;
    }
    const snap = this.decodePacket(msg);
    if (!snap) {
      this.packetsRejected += 1;
      this.options.onRejected?.("Dropped malformed or unrecognized sim-racing UDP packet.");
      return;
    }
    this.packetsAccepted += 1;
    this.detectedFormat = snap.format;
    const update = evaluateSimRacingSnapshot(snap, this.prevSnapshot);
    this.prevSnapshot = snap;
    try {
      this.options.onUpdate(update);
    } catch {
      // Never crash UDP listener on consumer errors.
    }
  }
}
