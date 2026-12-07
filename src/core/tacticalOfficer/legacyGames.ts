import {
  asRecord,
  cleanTacticalText,
  finiteNum,
  type TacticalCandidateCallout,
  type TacticalNormalizedUpdate,
} from "./sanitize.ts";

/**
 * Combat/lull classification and tactical callout generation for the four original
 * `lan-game-copilot` games (War Thunder, RimWorld, Minecraft, Factorio) so ALL supported
 * games route callouts consistently through `Initiative` between fights.
 */

export interface LegacyGameState {
  rimworldRaidActive: boolean;
  minecraftLastHealth: number;
  factorioLastAlerts: number;
  factorioLastRockets: number;
}

export function createInitialLegacyGameState(): LegacyGameState {
  return {
    rimworldRaidActive: false,
    minecraftLastHealth: 20,
    factorioLastAlerts: 0,
    factorioLastRockets: 0,
  };
}

export function evaluateWarThunderSnapshot(payload: unknown): TacticalNormalizedUpdate {
  const rec = asRecord(payload) ?? {};
  const valid = rec["valid"] !== false;
  const iasKmh = Math.round(finiteNum(rec["iasKmh"] ?? rec["IAS, km/h"], 0));
  const altM = Math.round(finiteNum(rec["altitudeM"] ?? rec["H, m"], 0));
  const throttlePct = Math.round(finiteNum(rec["throttlePct"] ?? rec["throttle 1, %"], 0));
  const fuelKg = Math.round(finiteNum(rec["fuelKg"] ?? rec["Mfuel, kg"], 0));
  const fuelMaxKg = Math.round(finiteNum(rec["Mfuel0, kg"], 0));
  const fuelPct =
    typeof rec["fuelPct"] === "number" && Number.isFinite(rec["fuelPct"])
      ? Math.round(rec["fuelPct"])
      : fuelMaxKg > 0
        ? Math.round((fuelKg / fuelMaxKg) * 100)
        : 100;
  const oilTempC = Math.round(finiteNum(rec["oilTempC"] ?? rec["oil temp 1, C"], 0));
  const waterTempC = Math.round(finiteNum(rec["waterTempC"] ?? rec["water temp 1, C"], 0));
  const ny = finiteNum(rec["Ny"] ?? rec["gLoad"], 1);
  const aircraft = cleanTacticalText(rec["aircraft"] ?? rec["type"], 64) || "aircraft";
  const inCombatExplicit = rec["inCombat"] === true;

  // High-G dogfighting / WEP maneuvers in active flight suppress chatter; hangar or steady cruise is a lull.
  const inCombat =
    valid && (inCombatExplicit || Math.abs(ny) >= 3.0 || (throttlePct >= 98 && iasKmh >= 350));

  const callouts: TacticalCandidateCallout[] = [];
  if (valid && fuelPct > 0 && fuelPct <= 15) {
    callouts.push({
      game: "war-thunder",
      category: "low-fuel",
      priority: fuelPct <= 8 ? "critical" : "high",
      text: `War Thunder telemetry (${aircraft}): fuel down to ${fuelPct}% — plan RTB when clear.`,
      plain: `War Thunder: Fuel ${fuelPct}% — plan RTB.`,
      ttlMs: 90_000,
      dedupeMs: 60_000,
    });
  }
  if (valid && (oilTempC >= 115 || waterTempC >= 115)) {
    const hot = Math.max(oilTempC, waterTempC);
    callouts.push({
      game: "war-thunder",
      category: "engine-overheat",
      priority: "high",
      text: `War Thunder telemetry (${aircraft}): engine temperatures peaking at ${hot}°C — ease throttle when clear.`,
      plain: `War Thunder: Engine overheat (${hot}°C).`,
      ttlMs: 60_000,
      dedupeMs: 45_000,
    });
  }

  return {
    game: "war-thunder",
    source: "war-thunder:telemetry",
    inCombat,
    combatReason: !valid ? "hangar" : inCombat ? "active-dogfight" : "cruise-lull",
    summary: valid
      ? `War Thunder (${aircraft}): ${iasKmh} km/h, alt ${altM} m, fuel ${fuelPct}%`
      : "War Thunder hangar/menu",
    metrics: { valid, aircraft, iasKmh, altitudeM: altM, throttlePct, fuelPct, oilTempC, waterTempC },
    callouts,
    outsideText: true,
  };
}

export function evaluateRimWorldSnapshot(
  payload: unknown,
  state: LegacyGameState,
): TacticalNormalizedUpdate {
  const rec = asRecord(payload) ?? {};
  const colony = cleanTacticalText(rec["colonyName"] ?? rec["colony"], 64) || "Colony";
  const colonists = Math.max(0, Math.round(finiteNum(rec["colonists"] ?? rec["colonistCount"], 0)));
  const avgMoodPct = Math.round(finiteNum(rec["avgMoodPct"] ?? rec["averageMoodPct"] ?? rec["moodPct"], 70));
  const foodDays = Number(finiteNum(rec["foodDays"], 5).toFixed(1));
  const powerNetW = Math.round(finiteNum(rec["powerNetW"] ?? rec["powerNet"], 0));
  const raidActive = rec["raidActive"] === true || rec["activeThreat"] === true;
  const wasRaid = state.rimworldRaidActive;
  state.rimworldRaidActive = raidActive;

  const callouts: TacticalCandidateCallout[] = [];
  if (wasRaid && !raidActive) {
    callouts.push({
      game: "rimworld",
      category: "raid-cleared",
      priority: "normal",
      text: `RimWorld (${colony}): raid cleared — ${colonists} colonists, average mood ${avgMoodPct}%.`,
      plain: `RimWorld: Raid cleared (${colonists} colonists, mood ${avgMoodPct}%).`,
      ttlMs: 90_000,
    });
  }
  if (foodDays > 0 && foodDays < 2) {
    callouts.push({
      game: "rimworld",
      category: "low-food",
      priority: "high",
      text: `RimWorld (${colony}): food reserves down to ${foodDays} days.`,
      plain: `RimWorld: Low food (${foodDays}d).`,
      ttlMs: 120_000,
      dedupeMs: 90_000,
    });
  }
  if (powerNetW < -200) {
    callouts.push({
      game: "rimworld",
      category: "power-deficit",
      priority: "normal",
      text: `RimWorld (${colony}): grid running at ${powerNetW}W deficit.`,
      plain: `RimWorld: Power deficit (${powerNetW}W).`,
      ttlMs: 120_000,
      dedupeMs: 90_000,
    });
  }

  return {
    game: "rimworld",
    source: "rimworld:telemetry",
    inCombat: raidActive,
    combatReason: raidActive ? "raid-active" : wasRaid ? "post-raid-lull" : "colony-calm",
    summary: `RimWorld (${colony}): ${colonists} colonists, mood ${avgMoodPct}%, food ${foodDays}d${raidActive ? " [RAID]" : ""}`,
    metrics: { colony, colonists, avgMoodPct, foodDays, powerNetW, raidActive },
    callouts,
    outsideText: true,
  };
}

export function evaluateMinecraftSnapshot(
  payload: unknown,
  state: LegacyGameState,
): TacticalNormalizedUpdate {
  const rec = asRecord(payload) ?? {};
  const dimension = cleanTacticalText(rec["dimension"], 48) || "overworld";
  const tps = Number(Math.max(0, Math.min(20, finiteNum(rec["tps"] ?? rec["tickRateHz"], 20))).toFixed(1));
  const health = Number(finiteNum(rec["health"], 20).toFixed(1));
  const healthDrop = state.minecraftLastHealth - health;
  state.minecraftLastHealth = health;
  const inCombat = rec["inCombat"] === true || healthDrop >= 4 || (health > 0 && health <= 6);

  const callouts: TacticalCandidateCallout[] = [];
  if (health > 0 && health <= 8) {
    callouts.push({
      game: "minecraft",
      category: "low-health",
      priority: "high",
      text: `Minecraft (${dimension}): health is at ${health}/20 — eat or shelter once clear.`,
      plain: `Minecraft: Low health (${health}/20).`,
      ttlMs: 45_000,
      dedupeMs: 45_000,
    });
  }
  if (tps < 15) {
    callouts.push({
      game: "minecraft",
      category: "low-tps",
      priority: "normal",
      text: `Minecraft server tick rate dipped to ${tps} TPS.`,
      plain: `Minecraft: Low TPS (${tps}).`,
      ttlMs: 90_000,
      dedupeMs: 90_000,
    });
  }

  return {
    game: "minecraft",
    source: "minecraft:telemetry",
    inCombat,
    combatReason: inCombat ? "active-damage" : "safe-lull",
    summary: `Minecraft (${dimension}): HP ${health}/20, ${tps} TPS`,
    metrics: { dimension, health, tickRateHz: tps },
    callouts,
    outsideText: true,
  };
}

export function evaluateFactorioSnapshot(
  payload: unknown,
  state: LegacyGameState,
): TacticalNormalizedUpdate {
  const rec = asRecord(payload) ?? {};
  const ups = Number(Math.max(0, Math.min(60, finiteNum(rec["ups"] ?? rec["tickRateHz"], 60))).toFixed(1));
  const powerPct = Math.round(
    Math.max(0, Math.min(100, finiteNum(rec["powerSatisfactionPct"] ?? rec["powerPct"], 100))),
  );
  const alerts = Math.max(0, Math.round(finiteNum(rec["alerts"] ?? rec["alertCount"], 0)));
  const rockets = Math.max(0, Math.round(finiteNum(rec["rocketsLaunched"] ?? rec["rockets"], 0)));
  const prevAlerts = state.factorioLastAlerts;
  const prevRockets = state.factorioLastRockets;
  state.factorioLastAlerts = alerts;
  state.factorioLastRockets = rockets;

  const inCombat = alerts > 0;
  const callouts: TacticalCandidateCallout[] = [];
  if (powerPct < 80) {
    callouts.push({
      game: "factorio",
      category: "power-brownout",
      priority: powerPct < 50 ? "high" : "normal",
      text: `Factorio grid satisfaction dropped to ${powerPct}%.`,
      plain: `Factorio: Power brownout (${powerPct}%).`,
      ttlMs: 120_000,
      dedupeMs: 90_000,
    });
  }
  if (prevAlerts > 0 && alerts === 0) {
    callouts.push({
      game: "factorio",
      category: "alerts-cleared",
      priority: "normal",
      text: `Factorio perimeter alerts cleared (${powerPct}% power, ${ups} UPS).`,
      plain: `Factorio: Perimeter alerts cleared.`,
      ttlMs: 60_000,
    });
  }
  if (rockets > prevRockets && prevRockets > 0) {
    callouts.push({
      game: "factorio",
      category: "rocket-launched",
      priority: "low",
      text: `Factorio rocket #${rockets} launched cleanly.`,
      plain: `Factorio: Rocket #${rockets} launched.`,
      ttlMs: 60_000,
    });
  }

  return {
    game: "factorio",
    source: "factorio:telemetry",
    inCombat,
    combatReason: inCombat ? "perimeter-attack" : prevAlerts > 0 ? "post-attack-lull" : "factory-calm",
    summary: `Factorio: ${ups} UPS, power ${powerPct}%, rockets ${rockets}, alerts ${alerts}`,
    metrics: { tickRateHz: ups, powerSatisfactionPct: powerPct, alerts, rocketsLaunched: rockets },
    callouts,
    outsideText: true,
  };
}
