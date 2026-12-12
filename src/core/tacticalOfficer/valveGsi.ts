import { createHash, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import {
  MIN_TACTICAL_GSI_TOKEN_LENGTH,
  type TacticalGsiConfigResult,
} from "../../shared/tacticalOfficer.ts";
import {
  asRecord,
  cleanTacticalText,
  finiteNum,
  type TacticalCandidateCallout,
  type TacticalNormalizedUpdate,
} from "./sanitize.ts";

/**
 * Valve Game State Integration (GSI) receiver & parsers for Counter-Strike 2 (CS2)
 * and Dota 2.
 *
 * Security invariants:
 * - Strictly loopback-only (`127.0.0.1` ONLY — never `0.0.0.0`, `::`, or LAN).
 * - Rejects any non-`127.0.0.1` peer socket address fail-closed.
 * - Mandatory strong auth token (>= 16 chars) verified in constant time via SHA-256 +
 *   `crypto.timingSafeEqual` (zero timing or length leakage).
 * - Strict `POST`-only endpoint with 256 KiB streaming byte cap and safe JSON parsing.
 * - All game-supplied text is scrubbed and tagged `outsideText: true`.
 */

const MAX_GSI_BODY_BYTES = 256 * 1024;
/**
 * The most of a refused body that is read (and dropped) so that the client can read the refusal.
 * A larger one has its connection cut at once.
 */
const MAX_GSI_REFUSED_BODY_BYTES = 1024 * 1024;
const MAX_GSI_JSON_DEPTH = 12;
const DOTA_COMBAT_WINDOW_MS = 10_000;

export interface Cs2GsiState {
  mapName: string;
  mapPhase: string;
  roundNumber: number;
  roundPhase: string;
  ctScore: number;
  tScore: number;
  bombState: string | null;
  winTeam: string | null;
  health: number;
  armor: number;
  helmet: boolean;
  flashed: number;
  smoked: number;
  burning: number;
  money: number;
  roundKills: number;
  roundKillHs: number;
  equipValue: number;
  activeWeapon: string | null;
  activeAmmoClip: number | null;
  kills: number;
  assists: number;
  deaths: number;
  mvps: number;
  activity: string;
}

export interface Dota2GsiState {
  mapName: string;
  gameState: string;
  clockTime: number;
  daytime: boolean;
  roshanState: string;
  radiantScore: number;
  direScore: number;
  paused: boolean;
  wardCooldown: number;
  heroName: string;
  heroLevel: number;
  heroAlive: boolean;
  healthPct: number;
  manaPct: number;
  buybackCost: number;
  buybackCooldown: number;
  respawnSeconds: number;
  stunned: boolean;
  silenced: boolean;
  hexed: boolean;
  disarmed: boolean;
  smoked: boolean;
  kills: number;
  deaths: number;
  assists: number;
  gold: number;
  gpm: number;
  xpm: number;
  killStreak: number;
  lastCombatAt: number;
}

export interface ValveGsiAccumulator {
  cs2: Cs2GsiState | null;
  dota2: Dota2GsiState | null;
}

export function createValveGsiAccumulator(): ValveGsiAccumulator {
  return { cs2: null, dota2: null };
}

/** Constant-time token comparison via SHA-256 digests so token length is never leaked. */
export function constantTimeTokenEquals(expected: string, actual: string): boolean {
  if (!expected || !actual) return false;
  const expectedDigest = createHash("sha256").update(expected, "utf8").digest();
  const actualDigest = createHash("sha256").update(actual, "utf8").digest();
  return timingSafeEqual(expectedDigest, actualDigest);
}

/** Validates token characters so Valve KeyValues `.cfg` files cannot be injected with quotes/newlines. */
export function isSafeValveGsiToken(token: string): boolean {
  const trimmed = token.trim();
  if (trimmed.length < MIN_TACTICAL_GSI_TOKEN_LENGTH || trimmed.length > 256) return false;
  return /^[A-Za-z0-9._~+-]+$/.test(trimmed);
}

/**
 * Generates a drop-in Valve KeyValues `gamestate_integration_astranavi.cfg` file for CS2
 * or Dota 2 targeting `http://127.0.0.1:<port>/gsi`.
 */
export function generateValveGsiConfig(options: {
  game: "cs2" | "dota2";
  port: number;
  token: string;
  serviceName?: string;
}): TacticalGsiConfigResult {
  const port = Math.trunc(options.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`Valve GSI port must be between 1024 and 65535 (got ${options.port}).`);
  }
  const rawToken = options.token.trim();
  const hasRealToken = rawToken.length > 0 && rawToken !== "<YOUR_GSI_TOKEN>";
  if (hasRealToken && !isSafeValveGsiToken(rawToken)) {
    throw new Error(
      `Valve GSI token must be ${MIN_TACTICAL_GSI_TOKEN_LENGTH}–256 safe ASCII characters ([A-Za-z0-9._~+-]).`,
    );
  }
  const tokenLine = hasRealToken ? rawToken : "<YOUR_GSI_TOKEN>";
  const safeName = cleanTacticalText(options.serviceName ?? "Astra Navi Tactical Officer", 60)
    .replace(/["\\]/g, "");

  const dataBlock =
    options.game === "cs2"
      ? [
          '    "provider"            "1"',
          '    "map"                 "1"',
          '    "round"               "1"',
          '    "player_id"           "1"',
          '    "player_state"        "1"',
          '    "player_weapons"      "1"',
          '    "player_match_stats"  "1"',
        ].join("\n")
      : [
          '    "provider"    "1"',
          '    "map"         "1"',
          '    "player"      "1"',
          '    "hero"        "1"',
          '    "abilities"   "1"',
          '    "items"       "1"',
        ].join("\n");

  const content = [
    `"${safeName || "Astra Navi Tactical Officer"}"`,
    "{",
    `  "uri"         "http://127.0.0.1:${port}/gsi"`,
    '  "timeout"     "5.0"',
    '  "buffer"      "0.1"',
    '  "throttle"    "0.2"',
    '  "heartbeat"   "15.0"',
    '  "auth"',
    "  {",
    `    "token"     "${tokenLine}"`,
    "  }",
    '  "data"',
    "  {",
    dataBlock,
    "  }",
    "}",
    "",
  ].join("\n");

  return {
    ok: true,
    game: options.game,
    filename: "gamestate_integration_astranavi.cfg",
    suggestedRelativePath:
      options.game === "cs2"
        ? "Counter-Strike Global Offensive/game/csgo/cfg/gamestate_integration_astranavi.cfg"
        : "dota 2 beta/game/dota/cfg/gamestate_integration/gamestate_integration_astranavi.cfg",
    port,
    content,
    hasRealToken,
  };
}

function checkJsonDepth(value: unknown, depth = 0): boolean {
  if (depth > MAX_GSI_JSON_DEPTH) return false;
  if (Array.isArray(value)) {
    return value.every((item) => checkJsonDepth(item, depth + 1));
  }
  if (typeof value === "object" && value !== null) {
    for (const v of Object.values(value as Record<string, unknown>)) {
      if (!checkJsonDepth(v, depth + 1)) return false;
    }
  }
  return true;
}

/** Detects whether a Valve GSI payload is CS2 (appid 730) or Dota 2 (appid 570). */
export function detectValveGsiGame(payload: Record<string, unknown>): "cs2" | "dota2" | null {
  const provider = asRecord(payload["provider"]);
  const appid = finiteNum(provider?.["appid"], 0);
  const provName = cleanTacticalText(provider?.["name"], 48).toLowerCase();
  if (appid === 730 || provName.includes("counter-strike") || provName.includes("cs2")) {
    return "cs2";
  }
  if (appid === 570 || provName.includes("dota")) {
    return "dota2";
  }
  if (asRecord(payload["hero"]) || asRecord(payload["abilities"])) return "dota2";
  if (asRecord(payload["round"]) || asRecord(asRecord(payload["player"])?.["weapons"])) return "cs2";
  return null;
}

/** Parses a Counter-Strike 2 Valve GSI payload and emits between-fights tactical callouts. */
export function parseCs2GsiPayload(
  raw: Record<string, unknown>,
  prev: Cs2GsiState | null,
): { state: Cs2GsiState; update: TacticalNormalizedUpdate } {
  const map = asRecord(raw["map"]) ?? {};
  const round = asRecord(raw["round"]) ?? {};
  const player = asRecord(raw["player"]) ?? {};
  const pState = asRecord(player["state"]) ?? {};
  const stats = asRecord(player["match_stats"]) ?? {};
  const weapons = asRecord(player["weapons"]) ?? {};
  const teamCt = asRecord(map["team_ct"]) ?? {};
  const teamT = asRecord(map["team_t"]) ?? {};

  let activeWeapon: string | null = null;
  let activeAmmoClip: number | null = null;
  for (const weaponVal of Object.values(weapons)) {
    const w = asRecord(weaponVal);
    if (!w) continue;
    const wState = cleanTacticalText(w["state"], 24).toLowerCase();
    if (wState === "active" || wState === "reloading") {
      activeWeapon = cleanTacticalText(w["name"], 48) || null;
      if (typeof w["ammo_clip"] === "number" && Number.isFinite(w["ammo_clip"])) {
        activeAmmoClip = Math.max(0, Math.round(w["ammo_clip"]));
      }
      break;
    }
  }

  const state: Cs2GsiState = {
    mapName: cleanTacticalText(map["name"], 64) || prev?.mapName || "unknown",
    mapPhase: cleanTacticalText(map["phase"], 32).toLowerCase() || "live",
    roundNumber: Math.max(0, Math.round(finiteNum(map["round"], prev?.roundNumber ?? 0))),
    roundPhase: cleanTacticalText(round["phase"], 32).toLowerCase() || "live",
    ctScore: Math.max(0, Math.round(finiteNum(teamCt["score"], prev?.ctScore ?? 0))),
    tScore: Math.max(0, Math.round(finiteNum(teamT["score"], prev?.tScore ?? 0))),
    bombState: cleanTacticalText(round["bomb"], 24).toLowerCase() || null,
    winTeam: cleanTacticalText(round["win_team"], 16).toUpperCase() || null,
    health: Math.max(0, Math.min(100, Math.round(finiteNum(pState["health"], prev?.health ?? 100)))),
    armor: Math.max(0, Math.min(100, Math.round(finiteNum(pState["armor"], prev?.armor ?? 0)))),
    helmet: pState["helmet"] === true,
    flashed: Math.max(0, Math.min(255, Math.round(finiteNum(pState["flashed"], 0)))),
    smoked: Math.max(0, Math.min(255, Math.round(finiteNum(pState["smoked"], 0)))),
    burning: Math.max(0, Math.min(255, Math.round(finiteNum(pState["burning"], 0)))),
    money: Math.max(0, Math.round(finiteNum(pState["money"], prev?.money ?? 0))),
    roundKills: Math.max(0, Math.round(finiteNum(pState["round_kills"], 0))),
    roundKillHs: Math.max(0, Math.round(finiteNum(pState["round_killhs"], 0))),
    equipValue: Math.max(0, Math.round(finiteNum(pState["equip_value"], 0))),
    activeWeapon,
    activeAmmoClip,
    kills: Math.max(0, Math.round(finiteNum(stats["kills"], prev?.kills ?? 0))),
    assists: Math.max(0, Math.round(finiteNum(stats["assists"], prev?.assists ?? 0))),
    deaths: Math.max(0, Math.round(finiteNum(stats["deaths"], prev?.deaths ?? 0))),
    mvps: Math.max(0, Math.round(finiteNum(stats["mvps"], prev?.mvps ?? 0))),
    activity: cleanTacticalText(player["activity"], 24).toLowerCase() || "playing",
  };

  // Suppress ALL mid-round chatter during live play (including clutch spectating when bomb is down).
  const isLullPhase =
    state.activity === "menu" ||
    state.mapPhase === "warmup" ||
    state.mapPhase === "intermission" ||
    state.mapPhase === "gameover" ||
    state.roundPhase === "freezetime" ||
    state.roundPhase === "over";
  const inCombat = !isLullPhase && state.roundPhase === "live";

  const combatReason = inCombat
    ? state.bombState === "planted"
      ? "bomb-planted-live"
      : state.flashed > 50 || state.burning > 0
        ? "active-gunfight"
        : "live-round"
    : state.roundPhase === "freezetime"
      ? "freezetime"
      : state.roundPhase === "over"
        ? "round-over"
        : state.mapPhase === "gameover"
          ? "match-over"
          : state.activity === "menu"
            ? "menu"
            : "intermission";

  const callouts: TacticalCandidateCallout[] = [];
  const scoreStr = `CT ${state.ctScore}-${state.tScore} T`;

  // Bomb-planted state keeps `inCombat = true` so Astra stays quiet during the live
  // post-plant/retake fight; bomb defusal/detonation is summarized in the `round-over` lull.

  // Round-over recap (genuine lull!).
  if (state.roundPhase === "over" && prev?.roundPhase !== "over") {
    const winPart = state.winTeam ? `${state.winTeam} won round ${state.roundNumber}` : `Round ${state.roundNumber} over`;
    const killPart =
      state.roundKills >= 2
        ? ` — nice ${state.roundKills}K${state.roundKillHs > 0 ? ` (${state.roundKillHs} HS)` : ""}!`
        : "";
    const bombPart =
      state.bombState === "defused"
        ? " (bomb defused)"
        : state.bombState === "exploded"
          ? " (bomb detonated)"
          : "";
    callouts.push({
      game: "cs2",
      category: "round-over",
      priority: state.roundKills >= 3 ? "high" : "normal",
      key: `cs2:round-over:${state.roundNumber}`,
      text: `CS2 (${state.mapName}): ${winPart}${bombPart}, score ${scoreStr}${killPart}`,
      plain: `CS2: ${winPart} (${scoreStr})${killPart}`,
      ttlMs: 25_000,
      dedupeMs: 15_000,
    });
  }

  // Freezetime buy / armor advice (genuine lull!).
  if (state.roundPhase === "freezetime" && prev?.roundPhase !== "freezetime") {
    const buyAdvice =
      state.money >= 4700
        ? "full buy + utility available"
        : state.money >= 3400
          ? "rifle + armor buy possible"
          : state.money >= 2000
            ? "force or half-buy territory"
            : "eco / save round recommended";
    const armorNote = state.armor === 0 && state.money >= 1000 ? " (no armor yet)" : "";
    callouts.push({
      game: "cs2",
      category: "freezetime-economy",
      priority: "normal",
      key: `cs2:freezetime:${state.roundNumber}`,
      text: `CS2 (${state.mapName}) round ${state.roundNumber} freezetime (${scoreStr}): $${state.money} banked — ${buyAdvice}${armorNote}.`,
      plain: `CS2 R${state.roundNumber} freezetime (${scoreStr}): $${state.money} — ${buyAdvice}${armorNote}.`,
      ttlMs: 20_000,
      dedupeMs: 12_000,
    });
  }

  // Match-over summary.
  if (state.mapPhase === "gameover" && prev?.mapPhase !== "gameover") {
    callouts.push({
      game: "cs2",
      category: "match-over",
      priority: "high",
      key: `cs2:gameover:${state.mapName}:${state.ctScore}:${state.tScore}`,
      text: `CS2 match finished on ${state.mapName} (${scoreStr}). Final stats: ${state.kills}K/${state.assists}A/${state.deaths}D, ${state.mvps} MVPs.`,
      plain: `CS2 Match over (${scoreStr}) — ${state.kills}/${state.assists}/${state.deaths}, ${state.mvps} MVPs.`,
      ttlMs: 60_000,
    });
  }

  return {
    state,
    update: {
      game: "cs2",
      source: "valve-gsi:cs2",
      inCombat,
      combatReason,
      summary: `CS2 (${state.mapName} R${state.roundNumber} ${state.roundPhase}, ${scoreStr}): HP ${state.health}, Armor ${state.armor}${state.helmet ? "+H" : ""}, $${state.money}`,
      metrics: {
        map: state.mapName,
        mapPhase: state.mapPhase,
        round: state.roundNumber,
        roundPhase: state.roundPhase,
        ctScore: state.ctScore,
        tScore: state.tScore,
        ...(state.bombState ? { bomb: state.bombState } : {}),
        health: state.health,
        armor: state.armor,
        helmet: state.helmet,
        flashed: state.flashed,
        burning: state.burning,
        money: state.money,
        equipValue: state.equipValue,
        roundKills: state.roundKills,
        ...(state.activeWeapon ? { activeWeapon: state.activeWeapon } : {}),
        kills: state.kills,
        assists: state.assists,
        deaths: state.deaths,
      },
      callouts,
      outsideText: true,
    },
  };
}

/** Parses a Dota 2 Valve GSI payload and emits between-fights tactical callouts. */
export function parseDota2GsiPayload(
  raw: Record<string, unknown>,
  prev: Dota2GsiState | null,
  nowMs: number,
): { state: Dota2GsiState; update: TacticalNormalizedUpdate } {
  const map = asRecord(raw["map"]) ?? {};
  const hero = asRecord(raw["hero"]) ?? {};
  const player = asRecord(raw["player"]) ?? {};

  const healthPct = Math.max(
    0,
    Math.min(100, Math.round(finiteNum(hero["health_percent"], prev?.healthPct ?? 100))),
  );
  const manaPct = Math.max(
    0,
    Math.min(100, Math.round(finiteNum(hero["mana_percent"], prev?.manaPct ?? 100))),
  );
  const heroAlive = hero["alive"] !== false;
  const respawnSeconds = Math.max(0, Math.round(finiteNum(hero["respawn_seconds"], 0)));
  const stunned = hero["stunned"] === true;
  const silenced = hero["silenced"] === true;
  const hexed = hero["hexed"] === true;
  const disarmed = hero["disarmed"] === true;
  const smoked = hero["smoked"] === true;

  const kills = Math.max(0, Math.round(finiteNum(player["kills"], prev?.kills ?? 0)));
  const deaths = Math.max(0, Math.round(finiteNum(player["deaths"], prev?.deaths ?? 0)));
  const assists = Math.max(0, Math.round(finiteNum(player["assists"], prev?.assists ?? 0)));
  const gold = Math.max(0, Math.round(finiteNum(player["gold"], prev?.gold ?? 0)));
  const gpm = Math.max(0, Math.round(finiteNum(player["gpm"], prev?.gpm ?? 0)));
  const xpm = Math.max(0, Math.round(finiteNum(player["xpm"], prev?.xpm ?? 0)));
  const killStreak = Math.max(0, Math.round(finiteNum(player["kill_streak"], 0)));
  const buybackCost = Math.max(0, Math.round(finiteNum(hero["buyback_cost"], 0)));
  const buybackCooldown = Math.max(0, Math.round(finiteNum(hero["buyback_cooldown"], 0)));

  const hpDrop = prev && heroAlive ? prev.healthPct - healthPct : 0;
  const killDelta = prev ? kills - prev.kills : 0;
  const assistDelta = prev ? assists - prev.assists : 0;
  const activeCc = stunned || silenced || hexed || disarmed;

  const inProgress =
    cleanTacticalText(map["game_state"], 64) === "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS";
  const paused = map["paused"] === true;

  let lastCombatAt = prev?.lastCombatAt ?? 0;
  if (
    inProgress &&
    !paused &&
    heroAlive &&
    (activeCc || hpDrop >= 15 || killDelta > 0 || assistDelta > 0 || (healthPct > 0 && healthPct < 35))
  ) {
    lastCombatAt = nowMs;
  }
  if (!heroAlive || paused || !inProgress) {
    lastCombatAt = 0;
  }

  const state: Dota2GsiState = {
    mapName: cleanTacticalText(map["name"], 48) || prev?.mapName || "dota",
    gameState: cleanTacticalText(map["game_state"], 64) || prev?.gameState || "DOTA_GAMERULES_STATE_INIT",
    clockTime: Math.round(finiteNum(map["clock_time"], prev?.clockTime ?? 0)),
    daytime: map["daytime"] !== false,
    roshanState: cleanTacticalText(map["roshan_state"], 32).toLowerCase() || prev?.roshanState || "alive",
    radiantScore: Math.max(0, Math.round(finiteNum(map["radiant_score"], prev?.radiantScore ?? 0))),
    direScore: Math.max(0, Math.round(finiteNum(map["dire_score"], prev?.direScore ?? 0))),
    paused,
    wardCooldown: Math.max(0, Math.round(finiteNum(map["ward_purchase_cooldown"], 0))),
    heroName:
      cleanTacticalText(hero["name"], 64).replace(/^npc_dota_hero_/, "") || prev?.heroName || "hero",
    heroLevel: Math.max(1, Math.round(finiteNum(hero["level"], prev?.heroLevel ?? 1))),
    heroAlive,
    healthPct,
    manaPct,
    buybackCost,
    buybackCooldown,
    respawnSeconds,
    stunned,
    silenced,
    hexed,
    disarmed,
    smoked,
    kills,
    deaths,
    assists,
    gold,
    gpm,
    xpm,
    killStreak,
    lastCombatAt,
  };

  const inCombat =
    inProgress &&
    !paused &&
    heroAlive &&
    (activeCc ||
      (healthPct > 0 && healthPct < 35) ||
      (lastCombatAt > 0 && nowMs - lastCombatAt < DOTA_COMBAT_WINDOW_MS));

  const combatReason = !inProgress
    ? state.gameState.toLowerCase().includes("post_game")
      ? "post-game"
      : "pre-game"
    : paused
      ? "paused"
      : !heroAlive
        ? "respawning"
        : inCombat
          ? activeCc
            ? "crowd-controlled"
            : "active-teamfight"
          : "between-fights";

  const callouts: TacticalCandidateCallout[] = [];

  // Hero died -> respawn / buyback status during death lull!
  if (!heroAlive && prev?.heroAlive !== false) {
    const bbReady = buybackCooldown === 0 && buybackCost > 0 && gold >= buybackCost;
    const bbNote = bbReady
      ? `buyback ready (${gold}g vs ${buybackCost}g cost)`
      : buybackCooldown > 0
        ? `buyback on cooldown (${buybackCooldown}s)`
        : buybackCost > 0
          ? `short ${Math.max(0, buybackCost - gold)}g for buyback`
          : "check respawn timer";
    callouts.push({
      game: "dota2",
      category: "respawn-buyback",
      priority: "high",
      key: `dota2:death:${deaths}`,
      text: `Dota 2 (${state.heroName}): respawning in ${respawnSeconds}s — ${bbNote}.`,
      plain: `Dota 2: Respawn ${respawnSeconds}s — ${bbNote}.`,
      ttlMs: Math.max(20_000, respawnSeconds * 1000),
      dedupeMs: 15_000,
    });
  }

  // Roshan transition
  if (prev && state.roshanState !== prev.roshanState) {
    if (state.roshanState === "alive") {
      callouts.push({
        game: "dota2",
        category: "roshan-alive",
        priority: "high",
        key: `dota2:roshan:alive:${Math.floor(state.clockTime / 60)}`,
        text: `Dota 2: Roshan is back up at ${formatClock(state.clockTime)} — prep vision or smoke.`,
        plain: `Dota 2: Roshan is alive (${formatClock(state.clockTime)}).`,
        ttlMs: 90_000,
        dedupeMs: 60_000,
      });
    } else if (state.roshanState === "respawn_variable") {
      callouts.push({
        game: "dota2",
        category: "roshan-window",
        priority: "normal",
        key: `dota2:roshan:window:${Math.floor(state.clockTime / 60)}`,
        text: `Dota 2: Roshan entered the variable respawn window (${formatClock(state.clockTime)}).`,
        plain: `Dota 2: Roshan respawn window open.`,
        ttlMs: 90_000,
        dedupeMs: 60_000,
      });
    }
  }

  // Post-fight streak callout (held while fighting, released when lull returns).
  if (prev && state.killStreak >= 3 && state.killStreak > prev.killStreak) {
    callouts.push({
      game: "dota2",
      category: "kill-streak",
      priority: "normal",
      key: `dota2:streak:${state.killStreak}`,
      text: `Dota 2 (${state.heroName}): ${state.killStreak} kill streak! KDA ${kills}/${deaths}/${assists}, ${gpm} GPM.`,
      plain: `Dota 2: ${state.killStreak} kill streak (${kills}/${deaths}/${assists}, ${gpm} GPM).`,
      ttlMs: 45_000,
    });
  }

  return {
    state,
    update: {
      game: "dota2",
      source: "valve-gsi:dota2",
      inCombat,
      combatReason,
      summary: `Dota 2 (${state.heroName} Lv${state.heroLevel}, ${formatClock(state.clockTime)}): ${heroAlive ? `HP ${healthPct}% MP ${manaPct}%` : `Dead (${respawnSeconds}s)`}, ${kills}/${deaths}/${assists}, ${gold}g (${gpm} GPM), Roshan ${state.roshanState}`,
      metrics: {
        map: state.mapName,
        gameState: state.gameState,
        clockTime: state.clockTime,
        daytime: state.daytime,
        roshanState: state.roshanState,
        radiantScore: state.radiantScore,
        direScore: state.direScore,
        paused,
        hero: state.heroName,
        level: state.heroLevel,
        alive: heroAlive,
        healthPct,
        manaPct,
        buybackCost,
        buybackCooldown,
        respawnSeconds,
        kills,
        deaths,
        assists,
        gold,
        gpm,
        xpm,
        killStreak,
      },
      callouts,
      outsideText: true,
    },
  };
}

function formatClock(sec: number): string {
  const neg = sec < 0;
  const abs = Math.abs(Math.trunc(sec));
  const m = Math.floor(abs / 60);
  const s = abs % 60;
  return `${neg ? "-" : ""}${m}:${String(s).padStart(2, "0")}`;
}

export interface ValveGsiServerOptions {
  /** Loopback port (0 = ephemeral port for tests; default 47826). */
  port: number;
  /** Mandatory shared secret (>= 16 chars) verified via SHA-256 + timingSafeEqual. */
  authToken: string;
  now?: () => number;
  onUpdate: (update: TacticalNormalizedUpdate) => void;
  onRejected?: (reason: string) => void;
}

export interface ValveGsiServerStatus {
  listening: boolean;
  host: "127.0.0.1";
  port: number | null;
  hasToken: boolean;
  lastGame: "cs2" | "dota2" | null;
  packetsAccepted: number;
  packetsRejected: number;
  error: string | null;
}

export class ValveGsiServer {
  private readonly options: ValveGsiServerOptions;
  private readonly acc = createValveGsiAccumulator();
  private server: Server | null = null;
  private boundPort: number | null = null;
  private lastGame: "cs2" | "dota2" | null = null;
  private packetsAccepted = 0;
  private packetsRejected = 0;
  private lastError: string | null = null;

  constructor(options: ValveGsiServerOptions) {
    this.options = options;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  get port(): number | null {
    return this.boundPort;
  }

  getStatus(): ValveGsiServerStatus {
    return {
      listening: this.server !== null && this.boundPort !== null,
      host: "127.0.0.1",
      port: this.boundPort,
      hasToken: this.options.authToken.trim().length >= MIN_TACTICAL_GSI_TOKEN_LENGTH,
      lastGame: this.lastGame,
      packetsAccepted: this.packetsAccepted,
      packetsRejected: this.packetsRejected,
      error: this.lastError,
    };
  }

  async start(): Promise<{ ok: boolean; port: number | null; error: string | null }> {
    if (this.server && this.boundPort !== null) {
      return { ok: true, port: this.boundPort, error: null };
    }
    const token = this.options.authToken.trim();
    if (!isSafeValveGsiToken(token)) {
      this.lastError = `Valve GSI requires a strong auth token (${MIN_TACTICAL_GSI_TOKEN_LENGTH}+ safe characters) before starting.`;
      return { ok: false, port: null, error: this.lastError };
    }
    const port = Math.trunc(this.options.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      this.lastError = `Invalid Valve GSI port "${this.options.port}".`;
      return { ok: false, port: null, error: this.lastError };
    }

    const srv = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    srv.requestTimeout = 5_000;
    srv.headersTimeout = 5_000;
    srv.keepAliveTimeout = 5_000;

    return await new Promise((resolveStart) => {
      const onError = (err: Error): void => {
        this.lastError = err.message;
        this.server = null;
        this.boundPort = null;
        resolveStart({ ok: false, port: null, error: err.message });
      };
      srv.once("error", onError);
      // Strictly bind to IPv4 loopback ONLY (never 0.0.0.0 or LAN).
      srv.listen(port, "127.0.0.1", () => {
        srv.off("error", onError);
        const addr = srv.address() as AddressInfo | null;
        this.server = srv;
        this.boundPort = addr?.port ?? port;
        this.lastError = null;
        resolveStart({ ok: true, port: this.boundPort, error: null });
      });
    });
  }

  async stop(): Promise<void> {
    const srv = this.server;
    this.server = null;
    this.boundPort = null;
    if (!srv) return;
    srv.closeAllConnections();
    await new Promise<void>((resolveStop) => {
      srv.close(() => resolveStop());
    });
  }

  private reject(res: ServerResponse, statusCode: number, reason: string): void {
    this.packetsRejected += 1;
    this.options.onRejected?.(reason);
    if (!res.headersSent) {
      res.writeHead(statusCode, { "Content-Type": "application/json", Connection: "close" });
    }
    res.end(JSON.stringify({ ok: false, error: reason }));
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const remote = req.socket.remoteAddress ?? "";
    if (remote !== "127.0.0.1" && remote !== "::ffff:127.0.0.1") {
      this.reject(res, 403, "Forbidden: loopback 127.0.0.1 required.");
      return;
    }

    if (req.method !== "POST") {
      this.reject(res, 405, "Method not allowed: POST required.");
      return;
    }

    const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
    if (urlPath !== "/" && urlPath !== "/gsi") {
      this.reject(res, 404, "Not found.");
      return;
    }

    // A body over the cap is refused only once it has all been read (and dropped), up to a
    // bound. Closing the connection while the client is still sending resets it, and a reset
    // makes the client's system throw away a refusal it has not read yet: Windows, where the
    // games posting here mostly run, does so at once (RFC 9112 section 9.6). Past the bound the
    // connection is cut regardless.
    const declaredLen = Number(req.headers["content-length"] ?? "0");
    if (Number.isFinite(declaredLen) && declaredLen > MAX_GSI_REFUSED_BODY_BYTES) {
      this.reject(res, 413, "Payload too large.");
      req.destroy();
      return;
    }
    const declaredTooLarge = Number.isFinite(declaredLen) && declaredLen > MAX_GSI_BODY_BYTES;

    let rawText: string;
    try {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.byteLength;
        if (total > MAX_GSI_REFUSED_BODY_BYTES) {
          this.reject(res, 413, "Payload exceeded 256 KiB cap.");
          req.destroy();
          return;
        }
        if (total <= MAX_GSI_BODY_BYTES) chunks.push(buf);
      }
      if (declaredTooLarge) {
        this.reject(res, 413, "Payload too large.");
        return;
      }
      if (total > MAX_GSI_BODY_BYTES) {
        this.reject(res, 413, "Payload exceeded 256 KiB cap.");
        return;
      }
      rawText = Buffer.concat(chunks).toString("utf8");
    } catch {
      this.reject(res, 400, "Failed to read request body.");
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText) as unknown;
    } catch {
      this.reject(res, 400, "Malformed JSON payload.");
      return;
    }

    if (!checkJsonDepth(parsed)) {
      this.reject(res, 400, "JSON nesting depth exceeded safety cap.");
      return;
    }
    const payload = asRecord(parsed);
    if (!payload) {
      this.reject(res, 400, "Expected JSON object payload.");
      return;
    }

    // Constant-time auth token check: Valve standard `payload.auth.token`, with Bearer header fallback.
    const authRec = asRecord(payload["auth"]);
    const bodyToken = typeof authRec?.["token"] === "string" ? authRec["token"].trim() : "";
    const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization.trim() : "";
    const bearerToken = authHeader.toLowerCase().startsWith("bearer ")
      ? authHeader.slice(7).trim()
      : "";
    const providedToken = bodyToken || bearerToken;

    if (!constantTimeTokenEquals(this.options.authToken.trim(), providedToken)) {
      this.reject(res, 401, "Unauthorized: invalid GSI auth token.");
      return;
    }

    const game = detectValveGsiGame(payload);
    if (!game) {
      this.reject(res, 400, "Unrecognized Valve GSI payload (expected CS2 or Dota 2).");
      return;
    }

    this.packetsAccepted += 1;
    this.lastGame = game;

    let update: TacticalNormalizedUpdate;
    if (game === "cs2") {
      const resCs2 = parseCs2GsiPayload(payload, this.acc.cs2);
      this.acc.cs2 = resCs2.state;
      update = resCs2.update;
    } else {
      const resDota = parseDota2GsiPayload(payload, this.acc.dota2, this.now());
      this.acc.dota2 = resDota.state;
      update = resDota.update;
    }

    try {
      this.options.onUpdate(update);
    } catch {
      // Never leak internal errors to the local game client.
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, game, inCombat: update.inCombat }));
  }
}
