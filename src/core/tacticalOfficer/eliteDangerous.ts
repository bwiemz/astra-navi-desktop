import { constants as fsConstants, existsSync, type FSWatcher, watch } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import { openNoFollow } from "../noFollowOpen.ts";
import type { PolicyContext } from "../permissions.ts";
import {
  asRecord,
  cleanTacticalText,
  finiteNum,
  type TacticalCandidateCallout,
  type TacticalNormalizedUpdate,
  validateTacticalTelemetryDir,
  validateTacticalTelemetryFile,
} from "./sanitize.ts";

/**
 * Elite Dangerous ("ship AI") read-only telemetry parser & incremental watcher.
 *
 * Reads ONLY Frontier's documented local JSON/NDJSON files (`Journal.*.log` and
 * `Status.json`) strictly inside the approved Elite Dangerous Saved Games folder — zero
 * memory reads, zero DLL injection, symlink escape blocked via `openNoFollow` and
 * canonical path containment, and all extracted strings marked `outsideText: true`.
 */

const MAX_STATUS_BYTES = 128 * 1024;
const MAX_JOURNAL_CHUNK_BYTES = 512 * 1024;
const ELITE_JOURNAL_RE = /^Journal\.[0-9T._-]+\.log$/i;
const ELITE_STATUS_FILE = "Status.json";
const SCOOPABLE_STAR_CLASSES = new Set(["O", "B", "A", "F", "G", "K", "M"]);
const COMBAT_MUSIC_RE = /combat|dogfight|battle|interdict|thargoid/i;
const CALM_MUSIC_RE = /exploration|supercruise|docking|starport|station|galaxymap|systemmap|notrack/i;
const POST_COMBAT_LULL_MS = 18_000;

export interface EliteStatusFlags {
  docked: boolean;
  landed: boolean;
  landingGearDown: boolean;
  shieldsUp: boolean;
  supercruise: boolean;
  flightAssistOff: boolean;
  hardpointsDeployed: boolean;
  inWing: boolean;
  lightsOn: boolean;
  cargoScoopDeployed: boolean;
  silentRunning: boolean;
  scoopingFuel: boolean;
  srvHandbrake: boolean;
  srvTurret: boolean;
  srvUnderShip: boolean;
  srvDriveAssist: boolean;
  fsdMassLocked: boolean;
  fsdCharging: boolean;
  fsdCooldown: boolean;
  lowFuel: boolean;
  overheating: boolean;
  hasLatLong: boolean;
  isInDanger: boolean;
  beingInterdicted: boolean;
  inMainShip: boolean;
  inFighter: boolean;
  inSRV: boolean;
  hudAnalysisMode: boolean;
  nightVision: boolean;
  altitudeFromAvgRadius: boolean;
  fsdJump: boolean;
  srvHighBeam: boolean;
}

export interface EliteStatusFlags2 {
  onFoot: boolean;
  inTaxi: boolean;
  inMultiCrew: boolean;
  onFootInStation: boolean;
  onFootOnPlanet: boolean;
  aimDownSight: boolean;
  lowOxygen: boolean;
  lowHealth: boolean;
  cold: boolean;
  hot: boolean;
  veryCold: boolean;
  veryHot: boolean;
  glideMode: boolean;
  onFootInHangar: boolean;
  onFootSocialSpace: boolean;
  onFootExterior: boolean;
  breathableAtmosphere: boolean;
}

export interface EliteStatusSnapshot {
  timestamp: string | null;
  flagsMask: number;
  flags2Mask: number;
  flags: EliteStatusFlags;
  flags2: EliteStatusFlags2;
  pips: [number, number, number] | null;
  fireGroup: number | null;
  guiFocus: number | null;
  fuelMain: number | null;
  fuelReservoir: number | null;
  cargo: number | null;
  legalState: string | null;
  latitude: number | null;
  longitude: number | null;
  heading: number | null;
  altitude: number | null;
  bodyName: string | null;
  planetRadius: number | null;
  balance: number | null;
  destinationName: string | null;
}

export interface EliteJournalEvent {
  timestamp: string | null;
  event: string;
  raw: Record<string, unknown>;
}

export interface EliteShipState {
  commander: string | null;
  ship: string | null;
  shipName: string | null;
  system: string | null;
  station: string | null;
  starClass: string | null;
  jumpTarget: string | null;
  jumpStarClass: string | null;
  hullPct: number;
  shieldsUp: boolean;
  fuelMain: number | null;
  fuelCapacity: number | null;
  docked: boolean;
  landed: boolean;
  supercruise: boolean;
  inDanger: boolean;
  beingInterdicted: boolean;
  hardpointsDeployed: boolean;
  lowFuel: boolean;
  overheating: boolean;
  musicTrack: string | null;
  lastCombatEventAt: number;
  lastEventName: string | null;
  status: EliteStatusSnapshot | null;
  bountiesInFight: number;
}

export function createInitialEliteShipState(): EliteShipState {
  return {
    commander: null,
    ship: null,
    shipName: null,
    system: null,
    station: null,
    starClass: null,
    jumpTarget: null,
    jumpStarClass: null,
    hullPct: 100,
    shieldsUp: true,
    fuelMain: null,
    fuelCapacity: null,
    docked: false,
    landed: false,
    supercruise: false,
    inDanger: false,
    beingInterdicted: false,
    hardpointsDeployed: false,
    lowFuel: false,
    overheating: false,
    musicTrack: null,
    lastCombatEventAt: 0,
    lastEventName: null,
    status: null,
    bountiesInFight: 0,
  };
}

/** Decodes Elite Dangerous `Status.json` 32-bit `Flags` bitmask cleanly (unsigned). */
export function decodeEliteStatusFlags(rawMask: number): EliteStatusFlags {
  const m = Number.isFinite(rawMask) ? Math.trunc(rawMask) >>> 0 : 0;
  const bit = (n: number): boolean => ((m >>> n) & 1) === 1;
  return {
    docked: bit(0),
    landed: bit(1),
    landingGearDown: bit(2),
    shieldsUp: bit(3),
    supercruise: bit(4),
    flightAssistOff: bit(5),
    hardpointsDeployed: bit(6),
    inWing: bit(7),
    lightsOn: bit(8),
    cargoScoopDeployed: bit(9),
    silentRunning: bit(10),
    scoopingFuel: bit(11),
    srvHandbrake: bit(12),
    srvTurret: bit(13),
    srvUnderShip: bit(14),
    srvDriveAssist: bit(15),
    fsdMassLocked: bit(16),
    fsdCharging: bit(17),
    fsdCooldown: bit(18),
    lowFuel: bit(19),
    overheating: bit(20),
    hasLatLong: bit(21),
    isInDanger: bit(22),
    beingInterdicted: bit(23),
    inMainShip: bit(24),
    inFighter: bit(25),
    inSRV: bit(26),
    hudAnalysisMode: bit(27),
    nightVision: bit(28),
    altitudeFromAvgRadius: bit(29),
    fsdJump: bit(30),
    srvHighBeam: bit(31),
  };
}

/** Decodes Elite Dangerous Odyssey `Status.json` `Flags2` bitmask. */
export function decodeEliteStatusFlags2(rawMask: number): EliteStatusFlags2 {
  const m = Number.isFinite(rawMask) ? Math.trunc(rawMask) >>> 0 : 0;
  const bit = (n: number): boolean => ((m >>> n) & 1) === 1;
  return {
    onFoot: bit(0),
    inTaxi: bit(1),
    inMultiCrew: bit(2),
    onFootInStation: bit(3),
    onFootOnPlanet: bit(4),
    aimDownSight: bit(5),
    lowOxygen: bit(6),
    lowHealth: bit(7),
    cold: bit(8),
    hot: bit(9),
    veryCold: bit(10),
    veryHot: bit(11),
    glideMode: bit(12),
    onFootInHangar: bit(13),
    onFootSocialSpace: bit(14),
    onFootExterior: bit(15),
    breathableAtmosphere: bit(16),
  };
}

/** Parses Elite Dangerous `Status.json` payload (string or parsed object). */
export function parseEliteStatusJson(input: unknown): EliteStatusSnapshot | null {
  let obj: Record<string, unknown> | null = null;
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) return null;
    try {
      obj = asRecord(JSON.parse(trimmed));
    } catch {
      return null;
    }
  } else {
    obj = asRecord(input);
  }
  if (!obj) return null;

  const flagsMask = finiteNum(obj["Flags"], 0) >>> 0;
  const flags2Mask = finiteNum(obj["Flags2"], 0) >>> 0;
  const fuel = asRecord(obj["Fuel"]);
  const dest = asRecord(obj["Destination"]);
  const rawPips = Array.isArray(obj["Pips"]) ? obj["Pips"] : null;
  const pips: [number, number, number] | null =
    rawPips && rawPips.length >= 3
      ? [
          Math.max(0, Math.min(8, Math.round(finiteNum(rawPips[0], 0)))),
          Math.max(0, Math.min(8, Math.round(finiteNum(rawPips[1], 0)))),
          Math.max(0, Math.min(8, Math.round(finiteNum(rawPips[2], 0)))),
        ]
      : null;

  const optNum = (key: string, source: Record<string, unknown> | null = obj): number | null => {
    if (!source) return null;
    const v = source[key];
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  };

  return {
    timestamp: cleanTacticalText(obj["timestamp"], 40) || null,
    flagsMask,
    flags2Mask,
    flags: decodeEliteStatusFlags(flagsMask),
    flags2: decodeEliteStatusFlags2(flags2Mask),
    pips,
    fireGroup: optNum("FireGroup"),
    guiFocus: optNum("GuiFocus"),
    fuelMain: optNum("FuelMain", fuel),
    fuelReservoir: optNum("FuelReservoir", fuel),
    cargo: optNum("Cargo"),
    legalState: cleanTacticalText(obj["LegalState"], 40) || null,
    latitude: optNum("Latitude"),
    longitude: optNum("Longitude"),
    heading: optNum("Heading"),
    altitude: optNum("Altitude"),
    bodyName: cleanTacticalText(obj["BodyName"], 80) || null,
    planetRadius: optNum("PlanetRadius"),
    balance: optNum("Balance"),
    destinationName: cleanTacticalText(dest?.["Name"], 80) || null,
  };
}

/** Parses a single NDJSON line from an Elite Dangerous `Journal.*.log`. */
export function parseEliteJournalLine(line: string): EliteJournalEvent | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith("{")) return null;
  try {
    const rec = asRecord(JSON.parse(trimmed));
    if (!rec) return null;
    const event = cleanTacticalText(rec["event"], 64);
    if (!event) return null;
    return {
      timestamp: cleanTacticalText(rec["timestamp"], 40) || null,
      event,
      raw: rec,
    };
  } catch {
    return null;
  }
}

/** Parses one or more NDJSON lines from an Elite Dangerous journal file. */
export function parseEliteJournalLines(text: string): EliteJournalEvent[] {
  const events: EliteJournalEvent[] = [];
  for (const line of text.split(/\r?\n/)) {
    const parsed = parseEliteJournalLine(line);
    if (parsed) events.push(parsed);
  }
  return events;
}

export function isScoopableStarClass(starClass: string | null | undefined): boolean {
  if (!starClass) return false;
  const first = starClass.trim().toUpperCase().charAt(0);
  return SCOOPABLE_STAR_CLASSES.has(first);
}

/** Determines whether the commander is currently in active combat/interdiction vs a genuine lull. */
export function classifyEliteCombatState(
  state: EliteShipState,
  nowMs: number,
): { inCombat: boolean; reason: string } {
  if (state.docked) return { inCombat: false, reason: "docked" };
  if (state.landed) return { inCombat: false, reason: "landed" };
  if (state.beingInterdicted) return { inCombat: true, reason: "being-interdicted" };
  if (state.inDanger) return { inCombat: true, reason: "in-danger" };
  if (state.supercruise) return { inCombat: false, reason: "supercruise" };
  if (state.musicTrack && COMBAT_MUSIC_RE.test(state.musicTrack)) {
    return { inCombat: true, reason: "combat-music" };
  }
  const recentAttack =
    state.lastCombatEventAt > 0 && nowMs - state.lastCombatEventAt < POST_COMBAT_LULL_MS;
  if (recentAttack) {
    return { inCombat: true, reason: "active-engagement" };
  }
  if (state.hardpointsDeployed && !state.shieldsUp) {
    return { inCombat: true, reason: "hardpoints-shields-down" };
  }
  if (state.musicTrack && CALM_MUSIC_RE.test(state.musicTrack)) {
    return { inCombat: false, reason: "post-combat-lull" };
  }
  return { inCombat: false, reason: "post-combat-lull" };
}

/** Applies a decoded `Status.json` snapshot to ship state and returns any tactical callouts. */
export function applyEliteStatusToState(
  state: EliteShipState,
  snapshot: EliteStatusSnapshot,
  nowMs: number,
): TacticalNormalizedUpdate {
  const prev = { ...state };
  state.status = snapshot;
  state.docked = snapshot.flags.docked;
  state.landed = snapshot.flags.landed;
  state.supercruise = snapshot.flags.supercruise;
  state.shieldsUp = snapshot.flags.shieldsUp;
  state.hardpointsDeployed = snapshot.flags.hardpointsDeployed;
  state.inDanger = snapshot.flags.isInDanger;
  state.beingInterdicted = snapshot.flags.beingInterdicted;
  state.lowFuel = snapshot.flags.lowFuel;
  state.overheating = snapshot.flags.overheating;
  if (snapshot.fuelMain !== null) state.fuelMain = snapshot.fuelMain;

  const callouts: TacticalCandidateCallout[] = [];

  if (snapshot.flags.beingInterdicted && !prev.beingInterdicted) {
    state.lastCombatEventAt = nowMs;
    callouts.push({
      game: "elite-dangerous",
      category: "interdiction",
      priority: "high",
      text: "Interdiction event ended; check shields, hull, and FSD cooldown.",
      plain: "Elite: Interdiction survived — check shields & FSD.",
      ttlMs: 45_000,
    });
  }

  if (snapshot.flags.lowFuel && !prev.lowFuel) {
    const fuelStr =
      snapshot.fuelMain !== null ? `${snapshot.fuelMain.toFixed(1)}t remaining` : "low";
    const scoopHint = isScoopableStarClass(state.jumpStarClass ?? state.starClass)
      ? "Current route star is KGBFOAM scoopable."
      : "Plot a KGBFOAM scoopable star or station soon.";
    callouts.push({
      game: "elite-dangerous",
      category: "low-fuel",
      priority: "critical",
      text: `Elite Dangerous ship telemetry reports low fuel (${fuelStr}). ${scoopHint}`,
      plain: `Elite: Low fuel (${fuelStr}) — ${scoopHint}`,
      ttlMs: 120_000,
      dedupeMs: 90_000,
    });
  }

  if (snapshot.flags.overheating && !prev.overheating) {
    callouts.push({
      game: "elite-dangerous",
      category: "overheating",
      priority: "high",
      text: "Ship thermal alert: ship overheated during the last maneuver; check module integrity when clear.",
      plain: "Elite: Ship overheated — check module health.",
      ttlMs: 45_000,
      dedupeMs: 60_000,
    });
  }

  if (snapshot.flags2.lowOxygen && !prev.status?.flags2.lowOxygen) {
    callouts.push({
      game: "elite-dangerous",
      category: "low-oxygen",
      priority: "critical",
      text: "Suit telemetry reports low oxygen — return to ship or refill immediately.",
      plain: "Elite: Low suit oxygen!",
      ttlMs: 60_000,
    });
  }

  if (!snapshot.flags.shieldsUp && prev.shieldsUp && !snapshot.flags.docked && !snapshot.flags.landed) {
    state.lastCombatEventAt = nowMs;
    callouts.push({
      game: "elite-dangerous",
      category: "shields-down",
      priority: "high",
      text: `Ship shields dropped during engagement (hull ${Math.round(state.hullPct)}%).`,
      plain: `Elite: Shields dropped (hull ${Math.round(state.hullPct)}%).`,
      ttlMs: 60_000,
      dedupeMs: 45_000,
    });
  }

  const combat = classifyEliteCombatState(state, nowMs);
  return {
    game: "elite-dangerous",
    source: "elite-dangerous:Status.json",
    inCombat: combat.inCombat,
    combatReason: combat.reason,
    summary: buildEliteSummary(state),
    metrics: buildEliteMetrics(state),
    callouts,
    outsideText: true,
  };
}

/** Applies an Elite Dangerous journal event to ship state and returns any tactical callouts. */
export function applyEliteJournalEventToState(
  state: EliteShipState,
  ev: EliteJournalEvent,
  nowMs: number,
): TacticalNormalizedUpdate {
  const r = ev.raw;
  state.lastEventName = ev.event;
  const callouts: TacticalCandidateCallout[] = [];

  switch (ev.event) {
    case "LoadGame": {
      const cmdr = cleanTacticalText(r["Commander"], 60);
      const ship = cleanTacticalText(r["Ship_Localised"] ?? r["Ship"], 60);
      const shipName = cleanTacticalText(r["ShipName"], 60);
      if (cmdr) state.commander = cmdr;
      if (ship) state.ship = ship;
      if (shipName) state.shipName = shipName;
      if (typeof r["FuelLevel"] === "number" && Number.isFinite(r["FuelLevel"])) {
        state.fuelMain = r["FuelLevel"];
      }
      if (typeof r["FuelCapacity"] === "number" && Number.isFinite(r["FuelCapacity"])) {
        state.fuelCapacity = r["FuelCapacity"];
      }
      state.hullPct = 100;
      break;
    }
    case "Location": {
      const sys = cleanTacticalText(r["StarSystem"], 80);
      const station = cleanTacticalText(r["StationName"], 80);
      if (sys) state.system = sys;
      state.station = station || null;
      state.docked = r["Docked"] === true;
      break;
    }
    case "StartJump": {
      const target = cleanTacticalText(r["StarSystem"], 80);
      const starClass = cleanTacticalText(r["StarClass"], 16);
      if (target) state.jumpTarget = target;
      if (starClass) state.jumpStarClass = starClass;
      if (target && starClass && !isScoopableStarClass(starClass) && state.lowFuel) {
        callouts.push({
          game: "elite-dangerous",
          category: "non-scoopable-jump",
          priority: "critical",
          text: `Heads up: jumping to ${target} (Class ${starClass}, non-scoopable) while fuel is low.`,
          plain: `Elite: ${target} (Class ${starClass}) is NOT scoopable and fuel is low.`,
          ttlMs: 45_000,
        });
      }
      break;
    }
    case "FSDTarget": {
      const target = cleanTacticalText(r["Name"], 80);
      const starClass = cleanTacticalText(r["StarClass"], 16);
      if (target) state.jumpTarget = target;
      if (starClass) state.jumpStarClass = starClass;
      break;
    }
    case "FSDJump": {
      const sys = cleanTacticalText(r["StarSystem"], 80);
      const starClass = cleanTacticalText(r["StarClass"] ?? state.jumpStarClass, 16);
      if (sys) state.system = sys;
      if (starClass) state.starClass = starClass;
      state.station = null;
      state.docked = false;
      state.supercruise = true;
      state.inDanger = false;
      state.beingInterdicted = false;
      if (typeof r["FuelLevel"] === "number" && Number.isFinite(r["FuelLevel"])) {
        state.fuelMain = r["FuelLevel"];
        if (state.fuelCapacity && state.fuelCapacity > 0) {
          state.lowFuel = state.fuelMain / state.fuelCapacity <= 0.2;
        }
      }
      const scoopNote = starClass
        ? isScoopableStarClass(starClass)
          ? `Class ${starClass} scoopable`
          : `Class ${starClass} non-scoopable`
        : "arrived";
      callouts.push({
        game: "elite-dangerous",
        category: "fsd-jump",
        priority: state.lowFuel && !isScoopableStarClass(starClass) ? "high" : "low",
        key: `ed:jump:${sys}`,
        text: `Arrived in ${sys || "target system"} (${scoopNote}).`,
        plain: `Elite: Arrived in ${sys || "system"} (${scoopNote}).`,
        ttlMs: 30_000,
        dedupeMs: 15_000,
      });
      break;
    }
    case "Docked": {
      const station = cleanTacticalText(r["StationName"], 80);
      const sys = cleanTacticalText(r["StarSystem"], 80);
      if (station) state.station = station;
      if (sys) state.system = sys;
      state.docked = true;
      state.supercruise = false;
      state.inDanger = false;
      state.beingInterdicted = false;
      state.lastCombatEventAt = 0;
      const hullNote =
        state.hullPct < 90 ? ` Hull is at ${Math.round(state.hullPct)}% — remember to repair.` : "";
      callouts.push({
        game: "elite-dangerous",
        category: "docked",
        priority: state.hullPct < 80 ? "high" : "normal",
        key: `ed:docked:${station || sys}`,
        text: `Docked at ${station || "station"}${sys ? ` in ${sys}` : ""}.${hullNote}`,
        plain: `Elite: Docked at ${station || "station"}${hullNote}`,
        ttlMs: 60_000,
        dedupeMs: 30_000,
      });
      break;
    }
    case "Undocked": {
      state.docked = false;
      state.station = null;
      break;
    }
    case "SupercruiseEntry": {
      state.supercruise = true;
      state.docked = false;
      state.landed = false;
      state.inDanger = false;
      state.beingInterdicted = false;
      state.lastCombatEventAt = 0;
      if (state.bountiesInFight > 0 || state.hullPct < 75) {
        const parts: string[] = [];
        if (state.bountiesInFight > 0) {
          parts.push(`${state.bountiesInFight} bount${state.bountiesInFight === 1 ? "y" : "ies"} claimed`);
        }
        if (state.hullPct < 75) {
          parts.push(`hull at ${Math.round(state.hullPct)}%`);
        }
        state.bountiesInFight = 0;
        callouts.push({
          game: "elite-dangerous",
          category: "post-combat-supercruise",
          priority: state.hullPct < 50 ? "high" : "normal",
          text: `Back in supercruise: ${parts.join(", ")}.`,
          plain: `Elite: Supercruise clear (${parts.join(", ")}).`,
          ttlMs: 45_000,
        });
      }
      break;
    }
    case "SupercruiseExit": {
      state.supercruise = false;
      break;
    }
    case "UnderAttack": {
      state.inDanger = true;
      state.lastCombatEventAt = nowMs;
      break;
    }
    case "HullDamage": {
      const healthFrac = finiteNum(r["Health"], 1);
      const pct = Math.max(0, Math.min(100, Math.round(healthFrac * 100)));
      state.hullPct = pct;
      state.lastCombatEventAt = nowMs;
      state.inDanger = true;
      if (pct <= 60) {
        callouts.push({
          game: "elite-dangerous",
          category: "hull-damage",
          priority: pct <= 30 ? "critical" : "high",
          text: `Hull integrity dropped to ${pct}% during combat — consider disengaging to repair when safe.`,
          plain: `Elite: Hull integrity ${pct}% — repair advised.`,
          ttlMs: 90_000,
          dedupeMs: 30_000,
        });
      }
      break;
    }
    case "ShieldState": {
      const up = r["ShieldsUp"] === true;
      const wasUp = state.shieldsUp;
      state.shieldsUp = up;
      if (!up && wasUp) {
        state.lastCombatEventAt = nowMs;
        state.inDanger = true;
        callouts.push({
          game: "elite-dangerous",
          category: "shields-down",
          priority: "high",
          text: `Shields went offline (hull ${Math.round(state.hullPct)}%).`,
          plain: `Elite: Shields offline (hull ${Math.round(state.hullPct)}%).`,
          ttlMs: 60_000,
          dedupeMs: 30_000,
        });
      }
      break;
    }
    case "HeatWarning":
    case "HeatDamage": {
      state.overheating = true;
      callouts.push({
        game: "elite-dangerous",
        category: "heat-warning",
        priority: ev.event === "HeatDamage" ? "high" : "normal",
        text:
          ev.event === "HeatDamage"
            ? "Thermal damage recorded — inspect ship modules once clear."
            : "Heat warning recorded — watch thermal load.",
        plain: ev.event === "HeatDamage" ? "Elite: Heat damage taken." : "Elite: Heat warning.",
        ttlMs: 45_000,
        dedupeMs: 45_000,
      });
      break;
    }
    case "FuelScoop": {
      if (typeof r["Total"] === "number" && Number.isFinite(r["Total"])) {
        state.fuelMain = r["Total"];
        if (state.fuelCapacity && state.fuelCapacity > 0 && state.fuelMain / state.fuelCapacity > 0.35) {
          state.lowFuel = false;
        }
      }
      break;
    }
    case "Interdicted": {
      const submitted = r["Submitted"] === true;
      state.beingInterdicted = false;
      state.inDanger = true;
      state.lastCombatEventAt = nowMs;
      const interdictor = cleanTacticalText(r["Interdictor"], 60);
      callouts.push({
        game: "elite-dangerous",
        category: "interdicted",
        priority: "high",
        text: `Interdicted${interdictor ? ` by ${interdictor}` : ""}${submitted ? " (submitted)" : ""}.`,
        plain: `Elite: Interdicted${interdictor ? ` by ${interdictor}` : ""}.`,
        ttlMs: 45_000,
      });
      break;
    }
    case "EscapeInterdiction": {
      state.beingInterdicted = false;
      state.inDanger = false;
      state.lastCombatEventAt = 0;
      callouts.push({
        game: "elite-dangerous",
        category: "escaped-interdiction",
        priority: "normal",
        text: "Evaded interdiction cleanly — supercruise clear.",
        plain: "Elite: Interdiction evaded.",
        ttlMs: 30_000,
      });
      break;
    }
    case "Bounty": {
      state.bountiesInFight += 1;
      break;
    }
    case "Died": {
      state.inDanger = false;
      state.beingInterdicted = false;
      state.lastCombatEventAt = 0;
      state.hullPct = 0;
      const killer = cleanTacticalText(r["KillerName"], 60);
      callouts.push({
        game: "elite-dangerous",
        category: "ship-destroyed",
        priority: "critical",
        text: `Ship destroyed${killer ? ` by ${killer}` : ""} — rebuy screen active.`,
        plain: `Elite: Ship destroyed${killer ? ` by ${killer}` : ""}.`,
        ttlMs: 60_000,
        dedupeMs: 15_000,
      });
      break;
    }
    case "Music": {
      const track = cleanTacticalText(r["MusicTrack"], 60);
      state.musicTrack = track || null;
      if (track && COMBAT_MUSIC_RE.test(track)) {
        state.inDanger = true;
        state.lastCombatEventAt = nowMs;
      } else if (track && CALM_MUSIC_RE.test(track)) {
        state.inDanger = false;
        state.lastCombatEventAt = 0;
      }
      break;
    }
    case "Touchdown": {
      state.landed = true;
      state.inDanger = false;
      state.lastCombatEventAt = 0;
      break;
    }
    case "Liftoff": {
      state.landed = false;
      break;
    }
    case "Shutdown": {
      state.inDanger = false;
      state.beingInterdicted = false;
      state.lastCombatEventAt = 0;
      break;
    }
    default:
      break;
  }

  const combat = classifyEliteCombatState(state, nowMs);
  return {
    game: "elite-dangerous",
    source: `elite-dangerous:Journal:${ev.event}`,
    inCombat: combat.inCombat,
    combatReason: combat.reason,
    summary: buildEliteSummary(state),
    metrics: buildEliteMetrics(state),
    callouts,
    outsideText: true,
  };
}

export function buildEliteSummary(state: EliteShipState): string {
  const shipLabel = state.shipName || state.ship || "Ship";
  const loc = state.station
    ? `${state.station} (${state.system || "unknown"})`
    : state.system || "unknown system";
  const mode = state.docked
    ? "Docked"
    : state.landed
      ? "Landed"
      : state.beingInterdicted
        ? "INTERDICTED"
        : state.inDanger
          ? "IN DANGER"
          : state.supercruise
            ? "Supercruise"
            : "Normal space";
  const fuel = state.fuelMain !== null ? `, fuel ${state.fuelMain.toFixed(1)}t` : "";
  return `Elite Dangerous (${shipLabel}): ${loc} [${mode}], hull ${Math.round(state.hullPct)}%, shields ${state.shieldsUp ? "up" : "down"}${fuel}`;
}

export function buildEliteMetrics(state: EliteShipState): Record<string, number | string | boolean> {
  return {
    ...(state.commander ? { commander: state.commander } : {}),
    ...(state.ship ? { ship: state.ship } : {}),
    ...(state.system ? { system: state.system } : {}),
    ...(state.station ? { station: state.station } : {}),
    hullPct: Math.round(state.hullPct),
    shieldsUp: state.shieldsUp,
    docked: state.docked,
    landed: state.landed,
    supercruise: state.supercruise,
    hardpointsDeployed: state.hardpointsDeployed,
    inDanger: state.inDanger,
    beingInterdicted: state.beingInterdicted,
    lowFuel: state.lowFuel,
    overheating: state.overheating,
    ...(state.fuelMain !== null ? { fuelMain: Number(state.fuelMain.toFixed(2)) } : {}),
    ...(state.status?.legalState ? { legalState: state.status.legalState } : {}),
    ...(state.status?.heading !== null && state.status?.heading !== undefined
      ? { heading: state.status.heading }
      : {}),
    ...(state.status?.altitude !== null && state.status?.altitude !== undefined
      ? { altitude: state.status.altitude }
      : {}),
  };
}

/** Candidate standard Elite Dangerous Saved Games journal paths across Windows, Linux Steam/Proton, and macOS. */
export function candidateEliteJournalDirs(options: {
  platform?: NodeJS.Platform;
  home?: string;
  env?: NodeJS.ProcessEnv;
} = {}): string[] {
  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  const out: string[] = [];

  if (platform === "win32") {
    const profile = env["USERPROFILE"] || home;
    out.push(join(profile, "Saved Games", "Frontier Developments", "Elite Dangerous"));
  } else if (platform === "darwin") {
    out.push(
      join(
        home,
        "Library",
        "Application Support",
        "Frontier Developments",
        "Elite Dangerous",
      ),
    );
  } else {
    // Linux Steam / Proton (AppID 359320) standard & Flatpak locations
    const protonSub = join(
      "steamapps",
      "compatdata",
      "359320",
      "pfx",
      "drive_c",
      "users",
      "steamuser",
      "Saved Games",
      "Frontier Developments",
      "Elite Dangerous",
    );
    out.push(
      join(home, ".local", "share", "Steam", protonSub),
      join(home, ".steam", "steam", protonSub),
      join(home, ".steam", "debian-installation", protonSub),
      join(
        home,
        ".var",
        "app",
        "com.valvesoftware.Steam",
        ".local",
        "share",
        "Steam",
        protonSub,
      ),
    );
  }
  return out;
}

/** Discovers or validates the Elite Dangerous journal directory strictly read-only. */
export async function resolveEliteJournalDir(options: {
  overrideDir?: string;
  platform?: NodeJS.Platform;
  home?: string;
  env?: NodeJS.ProcessEnv;
  policyContext?: PolicyContext;
  exclusionPolicy?: ExclusionPolicy;
} = {}): Promise<{ ok: true; dir: string } | { ok: false; reason: string }> {
  const override = options.overrideDir?.trim() ?? "";
  if (override) {
    const check = await validateTacticalTelemetryDir(override, {
      policyContext: options.policyContext,
      exclusionPolicy: options.exclusionPolicy,
    });
    if (!check.ok) return check;
    if (!existsSync(check.realDir)) {
      return { ok: false, reason: `Elite Dangerous journal directory "${override}" does not exist.` };
    }
    return { ok: true, dir: check.realDir };
  }

  for (const candidate of candidateEliteJournalDirs(options)) {
    if (!existsSync(candidate)) continue;
    const check = await validateTacticalTelemetryDir(candidate, {
      policyContext: options.policyContext,
      exclusionPolicy: options.exclusionPolicy,
    });
    if (check.ok) return { ok: true, dir: check.realDir };
  }
  return {
    ok: false,
    reason:
      "Elite Dangerous journal folder not auto-detected yet (set a journal folder path in Settings to watch it).",
  };
}

async function readSmallNoFollowUtf8(
  absPath: string,
  maxBytes: number,
): Promise<{ text: string; size: number } | null> {
  let handle;
  try {
    handle = await openNoFollow(absPath, fsConstants.O_RDONLY);
  } catch {
    return null;
  }
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size > maxBytes) return null;
    if (st.size === 0) return { text: "", size: 0 };
    const buf = Buffer.alloc(st.size);
    const { bytesRead } = await handle.read(buf, 0, st.size, 0);
    return { text: buf.subarray(0, bytesRead).toString("utf8"), size: st.size };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function readChunkNoFollowUtf8(
  absPath: string,
  offset: number,
  maxBytes: number,
): Promise<{ text: string; nextOffset: number } | null> {
  let handle;
  try {
    handle = await openNoFollow(absPath, fsConstants.O_RDONLY);
  } catch {
    return null;
  }
  try {
    const st = await handle.stat();
    if (!st.isFile()) return null;
    const start = st.size < offset ? 0 : offset;
    const remaining = st.size - start;
    if (remaining <= 0) return { text: "", nextOffset: start };
    const toRead = Math.min(remaining, maxBytes);
    const buf = Buffer.alloc(toRead);
    const { bytesRead } = await handle.read(buf, 0, toRead, start);
    return {
      text: buf.subarray(0, bytesRead).toString("utf8"),
      nextOffset: start + bytesRead,
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export interface EliteDangerousWatcherOptions {
  overrideDir?: string;
  pollMs?: number;
  policyContext?: PolicyContext;
  exclusionPolicy?: ExclusionPolicy;
  now?: () => number;
  onUpdate: (update: TacticalNormalizedUpdate) => void;
  onError?: (message: string) => void;
}

export interface EliteWatcherStatus {
  active: boolean;
  dir: string | null;
  journalFile: string | null;
  statusRead: boolean;
  system: string | null;
  ship: string | null;
  error: string | null;
}

export class EliteDangerousWatcher {
  private readonly options: EliteDangerousWatcherOptions;
  private readonly state = createInitialEliteShipState();
  private approvedDir: string | null = null;
  private activeJournalFile: string | null = null;
  private journalOffset = 0;
  private journalPartial = "";
  private lastStatusRaw = "";
  private statusRead = false;
  private lastError: string | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private fsWatcher: FSWatcher | null = null;
  private pollPromise: Promise<void> | null = null;
  private repollRequested = false;
  private running = false;

  constructor(options: EliteDangerousWatcherOptions) {
    this.options = options;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  getShipState(): Readonly<EliteShipState> {
    return { ...this.state };
  }

  getStatus(): EliteWatcherStatus {
    return {
      active: this.running && this.approvedDir !== null,
      dir: this.approvedDir,
      journalFile: this.activeJournalFile ? basename(this.activeJournalFile) : null,
      statusRead: this.statusRead,
      system: this.state.system,
      ship: this.state.shipName || this.state.ship,
      error: this.lastError,
    };
  }

  async start(): Promise<{ ok: boolean; dir: string | null; error: string | null }> {
    if (this.running) {
      return { ok: this.approvedDir !== null, dir: this.approvedDir, error: this.lastError };
    }
    this.running = true;
    const resolved = await resolveEliteJournalDir({
      overrideDir: this.options.overrideDir,
      policyContext: this.options.policyContext,
      exclusionPolicy: this.options.exclusionPolicy,
    });
    if (!resolved.ok) {
      this.approvedDir = null;
      this.lastError = resolved.reason;
      this.options.onError?.(resolved.reason);
      return { ok: false, dir: null, error: resolved.reason };
    }
    this.approvedDir = resolved.dir;
    this.lastError = null;

    await this.pollOnce();

    const pollMs = Math.max(200, Math.min(10_000, Math.trunc(this.options.pollMs ?? 1000)));
    this.pollTimer = setInterval(() => {
      void this.pollOnce();
    }, pollMs);
    this.pollTimer.unref();

    try {
      this.fsWatcher = watch(this.approvedDir, { persistent: false }, (_eventType, filename) => {
        if (
          !filename ||
          filename === ELITE_STATUS_FILE ||
          ELITE_JOURNAL_RE.test(String(filename))
        ) {
          void this.pollOnce();
        }
      });
      this.fsWatcher.on("error", () => {
        // Polling remains active as resilient fallback.
      });
    } catch {
      this.fsWatcher = null;
    }

    return { ok: true, dir: this.approvedDir, error: null };
  }

  stop(): void {
    this.running = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.fsWatcher) {
      this.fsWatcher.close();
      this.fsWatcher = null;
    }
  }

  /** Performs one read-only scan of the latest `Journal.*.log` and `Status.json`. */
  async pollOnce(): Promise<void> {
    if (!this.approvedDir) return;
    if (this.pollPromise) {
      this.repollRequested = true;
      await this.pollPromise;
      return;
    }
    this.pollPromise = (async () => {
      do {
        this.repollRequested = false;
        try {
          await this.pollJournal();
          await this.pollStatusJson();
          this.checkPostCombatLull();
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          this.lastError = msg;
          this.options.onError?.(msg);
        }
      } while (this.repollRequested && this.approvedDir);
    })();
    try {
      await this.pollPromise;
    } finally {
      this.pollPromise = null;
    }
  }

  private async pollJournal(): Promise<void> {
    if (!this.approvedDir) return;
    let names: string[];
    try {
      names = await readdir(this.approvedDir);
    } catch {
      return;
    }
    const candidates: { name: string; full: string; mtimeMs: number }[] = [];
    for (const name of names) {
      if (!ELITE_JOURNAL_RE.test(name)) continue;
      const full = join(this.approvedDir, name);
      const st = await stat(full).catch(() => null);
      if (st?.isFile()) {
        candidates.push({ name, full, mtimeMs: st.mtimeMs });
      }
    }
    if (candidates.length === 0) return;
    candidates.sort((a, b) => b.name.localeCompare(a.name) || b.mtimeMs - a.mtimeMs);
    const newest = candidates[0];
    if (!newest) return;

    const check = await validateTacticalTelemetryFile(newest.full, [this.approvedDir], {
      policyContext: this.options.policyContext,
      exclusionPolicy: this.options.exclusionPolicy,
    });
    if (!check.ok) {
      this.lastError = check.reason;
      this.options.onError?.(check.reason);
      return;
    }

    if (this.activeJournalFile !== check.realPath) {
      this.activeJournalFile = check.realPath;
      this.journalOffset = 0;
      this.journalPartial = "";
    }

    const chunk = await readChunkNoFollowUtf8(
      check.realPath,
      this.journalOffset,
      MAX_JOURNAL_CHUNK_BYTES,
    );
    if (!chunk || chunk.text.length === 0) return;

    this.journalOffset = chunk.nextOffset;
    const combined = this.journalPartial + chunk.text;
    const endsWithNewline = combined.endsWith("\n");
    const lines = combined.split(/\r?\n/);
    this.journalPartial = endsWithNewline ? "" : (lines.pop() ?? "");

    const nowMs = this.now();
    for (const line of lines) {
      const ev = parseEliteJournalLine(line);
      if (!ev) continue;
      const update = applyEliteJournalEventToState(this.state, ev, nowMs);
      this.options.onUpdate(update);
    }
  }

  private async pollStatusJson(): Promise<void> {
    if (!this.approvedDir) return;
    const statusPath = join(this.approvedDir, ELITE_STATUS_FILE);
    if (!existsSync(statusPath)) return;

    const check = await validateTacticalTelemetryFile(statusPath, [this.approvedDir], {
      policyContext: this.options.policyContext,
      exclusionPolicy: this.options.exclusionPolicy,
    });
    if (!check.ok) {
      this.lastError = check.reason;
      this.options.onError?.(check.reason);
      return;
    }

    const read = await readSmallNoFollowUtf8(check.realPath, MAX_STATUS_BYTES);
    if (!read || !read.text.trim() || read.text === this.lastStatusRaw) return;

    const snapshot = parseEliteStatusJson(read.text);
    if (!snapshot) return; // Ignore transient partial write while Elite rewrites Status.json
    this.lastStatusRaw = read.text;
    this.statusRead = true;
    const update = applyEliteStatusToState(this.state, snapshot, this.now());
    this.options.onUpdate(update);
  }

  private checkPostCombatLull(): void {
    if (this.state.lastCombatEventAt === 0) return;
    const nowMs = this.now();
    const combat = classifyEliteCombatState(this.state, nowMs);
    if (!combat.inCombat) {
      this.state.lastCombatEventAt = 0;
      this.options.onUpdate({
        game: "elite-dangerous",
        source: "elite-dangerous:lull-check",
        inCombat: false,
        combatReason: combat.reason,
        summary: buildEliteSummary(this.state),
        metrics: buildEliteMetrics(this.state),
        callouts: [],
        outsideText: true,
      });
    }
  }
}
