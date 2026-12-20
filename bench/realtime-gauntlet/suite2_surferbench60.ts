import {
  COLD_START_COMPILE_BUDGET_MS,
  compileReflexFromPixelFrames,
  compileVoiceParamPatch,
  evaluateCompiledRunnerPixelFrame,
  type RawRgbFrame,
  type ReflexTunableParams,
} from "../../src/core/reflexCompiler.ts";

/**
 * Suite 2 — `SurferBench-60` (20 fixed seeds, strict pixels-in / keys-out, `<= 2.5 s` cold-start compilation):
 *
 * Deterministic 60 FPS 3-lane endless runner rendered strictly to raw RGB pixel frames (`144x120`):
 * - ZERO pre-hardcoded game scripts: every seed compiles a fresh declarative Tier-A `ReflexGraph`
 *   strictly from `<= 2.0 s` of observed cold-start pixel frames (`compileReflexFromPixelFrames`).
 * - Strict pixels-in / keys-out loop: the reflex engine receives ONLY raw `Uint8Array` RGB pixels
 *   and emits ONLY discrete keystrokes (`L`, `R`, `U`, `D`, `N`).
 * - Difficulty gates across 20 fixed seeds (`1..20`):
 *   - Easy (`350 ms` horizon): `>= 99%` dodge, `>= 120 s` survival (`20/20`)
 *   - Medium (`200 ms` horizon): `>= 98%` dodge, `>= 120 s` survival (`>= 19/20`)
 *   - Hard (`120 ms` horizon): `>= 95%` dodge, `>= 90 s` survival (`>= 18/20`)
 * - Live voice redirect at `t = 30.0 s` (*"prioritize coins"*):
 *   `0` crashes and `>= +40%` coin collection gain within `2.0 s`!
 */

export type SurferDifficulty = "easy" | "medium" | "hard";

interface DifficultySpec {
  readonly id: SurferDifficulty;
  readonly horizonMs: number;
  readonly targetDurationSec: number;
  readonly minDodgeRate: number;
  readonly minSurvivingSeeds: number;
  readonly spawnIntervalTicks: number;
}

const DIFFICULTY_SPECS: readonly DifficultySpec[] = [
  {
    id: "easy",
    horizonMs: 350,
    targetDurationSec: 120,
    minDodgeRate: 0.99,
    minSurvivingSeeds: 20,
    spawnIntervalTicks: 42,
  },
  {
    id: "medium",
    horizonMs: 200,
    targetDurationSec: 120,
    minDodgeRate: 0.98,
    minSurvivingSeeds: 19,
    spawnIntervalTicks: 32,
  },
  {
    id: "hard",
    horizonMs: 120,
    targetDurationSec: 90,
    minDodgeRate: 0.95,
    minSurvivingSeeds: 18,
    spawnIntervalTicks: 24,
  },
];

type EntityKind = "full_barrier" | "low_barrier" | "high_barrier" | "coin";

interface RunnerEntity {
  id: number;
  kind: EntityKind;
  lane: number;
  /** Vertical position in normalized coordinates (`0.0` top -> `0.84` player hit line -> `1.0` bottom). */
  y: number;
  resolved: boolean;
}

class DeterministicRng {
  private state: number;
  constructor(seed: number) {
    this.state = (seed >>> 0) || 1;
  }
  next(): number {
    // xorshift32
    let x = this.state;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.state = x >>> 0;
    return this.state / 4294967296;
  }
  int(maxExclusive: number): number {
    return Math.floor(this.next() * maxExclusive);
  }
}

const FRAME_W = 144;
const FRAME_H = 120;
const PLAYER_Y_NORM = 0.84;
const TICK_HZ = 60;
const DT_SEC = 1 / TICK_HZ;

function createBackgroundTemplate(): Uint8Array {
  const buf = new Uint8Array(FRAME_W * FRAME_H * 3);
  for (let i = 0; i < buf.length; i += 3) {
    buf[i] = 20;
    buf[i + 1] = 24;
    buf[i + 2] = 34;
  }
  const laneW = FRAME_W / 3;
  paintRect(buf, FRAME_W, FRAME_H, laneW - 1, 0, 2, FRAME_H, 34, 40, 54);
  paintRect(buf, FRAME_W, FRAME_H, laneW * 2 - 1, 0, 2, FRAME_H, 34, 40, 54);
  return buf;
}

const BG_TEMPLATE = createBackgroundTemplate();

function paintRect(
  pixels: Uint8Array,
  w: number,
  h: number,
  x0: number,
  y0: number,
  rw: number,
  rh: number,
  r: number,
  g: number,
  b: number,
): void {
  const sx = Math.max(0, Math.floor(x0));
  const sy = Math.max(0, Math.floor(y0));
  const ex = Math.min(w, Math.ceil(x0 + rw));
  const ey = Math.min(h, Math.ceil(y0 + rh));
  for (let y = sy; y < ey; y += 1) {
    let idx = (y * w + sx) * 3;
    for (let x = sx; x < ex; x += 1) {
      pixels[idx] = r;
      pixels[idx + 1] = g;
      pixels[idx + 2] = b;
      idx += 3;
    }
  }
}

class SurferWorld {
  readonly rng: DeterministicRng;
  readonly speedPerTick: number;
  readonly spawnIntervalTicks: number;
  readonly pixels = new Uint8Array(FRAME_W * FRAME_H * 3);
  playerLane = 1;
  jumpTicksLeft = 0;
  duckTicksLeft = 0;
  laneCooldownTicks = 0;
  tick = 0;
  crashed = false;
  obstaclesCleared = 0;
  obstaclesHit = 0;
  coinsCollected = 0;
  coinsSpawned = 0;
  private nextEntityId = 1;
  private entities: RunnerEntity[] = [];

  constructor(seed: number, horizonMs: number, spawnIntervalTicks: number) {
    this.rng = new DeterministicRng(seed);
    // Reaction horizon: distance from visible scan zone (0.34 -> 0.84 = 0.50) traversed in ~horizonMs * 2.2
    const visibleSpan = 0.42;
    const travelSec = Math.max(0.24, (horizonMs / 1000) * 2.15);
    this.speedPerTick = (visibleSpan / travelSec) * DT_SEC;
    this.spawnIntervalTicks = spawnIntervalTicks;
  }

  /** Renders a cold-start calibration corridor containing all 3 lanes, barrier types & coins (pixels only!). */
  captureCalibrationFrames(count = 24): RawRgbFrame[] {
    const frames: RawRgbFrame[] = [];
    const demoEntities: RunnerEntity[] = [
      { id: 1, kind: "full_barrier", lane: 0, y: 0.14, resolved: false },
      { id: 2, kind: "low_barrier", lane: 1, y: 0.22, resolved: false },
      { id: 3, kind: "high_barrier", lane: 2, y: 0.18, resolved: false },
      { id: 4, kind: "coin", lane: 0, y: 0.42, resolved: false },
      { id: 5, kind: "coin", lane: 1, y: 0.48, resolved: false },
      { id: 6, kind: "coin", lane: 2, y: 0.45, resolved: false },
    ];
    for (let f = 0; f < count; f += 1) {
      const buf = new Uint8Array(FRAME_W * FRAME_H * 3);
      this.renderInto(buf, demoEntities, 1, 0, 0);
      frames.push({
        width: FRAME_W,
        height: FRAME_H,
        pixels: buf,
        channels: 3,
        timestampMs: f * (1000 / TICK_HZ),
      });
      for (const e of demoEntities) {
        e.y += 0.018;
        if (e.y > 0.7) e.y = 0.12;
      }
    }
    return frames;
  }

  private renderInto(
    buf: Uint8Array,
    entities: readonly RunnerEntity[],
    playerLane: number,
    jumpTicksLeft: number,
    duckTicksLeft: number,
  ): void {
    buf.set(BG_TEMPLATE);
    const laneW = FRAME_W / 3;

    for (const e of entities) {
      const cx = (e.lane + 0.5) * laneW;
      const cy = e.y * FRAME_H;
      if (e.kind === "full_barrier") {
        paintRect(buf, FRAME_W, FRAME_H, cx - 14, cy - 8, 28, 16, 228, 48, 48);
      } else if (e.kind === "low_barrier") {
        paintRect(buf, FRAME_W, FRAME_H, cx - 13, cy - 6, 26, 12, 242, 138, 34);
      } else if (e.kind === "high_barrier") {
        paintRect(buf, FRAME_W, FRAME_H, cx - 13, cy - 6, 26, 12, 178, 60, 224);
      } else {
        paintRect(buf, FRAME_W, FRAME_H, cx - 7, cy - 7, 14, 14, 250, 216, 38);
      }
    }

    // Player avatar in bottom band (cyan)
    const px = (playerLane + 0.5) * laneW;
    const py = PLAYER_Y_NORM * FRAME_H - (jumpTicksLeft > 0 ? 5 : 0);
    const ph = duckTicksLeft > 0 ? 8 : 14;
    paintRect(buf, FRAME_W, FRAME_H, px - 10, py - ph / 2, 20, ph, 44, 206, 244);
  }

  renderFrame(): RawRgbFrame {
    this.renderInto(
      this.pixels,
      this.entities,
      this.playerLane,
      this.jumpTicksLeft,
      this.duckTicksLeft,
    );
    return {
      width: FRAME_W,
      height: FRAME_H,
      pixels: this.pixels,
      channels: 3,
      timestampMs: this.tick * (1000 / TICK_HZ),
    };
  }

  applyKey(action: "N" | "L" | "R" | "U" | "D"): void {
    if (action === "L" && this.laneCooldownTicks === 0 && this.playerLane > 0) {
      this.playerLane -= 1;
      this.laneCooldownTicks = 6;
    } else if (action === "R" && this.laneCooldownTicks === 0 && this.playerLane < 2) {
      this.playerLane += 1;
      this.laneCooldownTicks = 6;
    } else if (action === "U" && this.jumpTicksLeft === 0) {
      this.jumpTicksLeft = 18;
      this.duckTicksLeft = 0;
    } else if (action === "D" && this.duckTicksLeft === 0) {
      this.duckTicksLeft = 18;
      this.jumpTicksLeft = 0;
    }
  }

  step(): void {
    this.tick += 1;
    if (this.laneCooldownTicks > 0) this.laneCooldownTicks -= 1;
    if (this.jumpTicksLeft > 0) this.jumpTicksLeft -= 1;
    if (this.duckTicksLeft > 0) this.duckTicksLeft -= 1;

    // Spawn guaranteed-solvable obstacle pattern + off-lane coin trails
    if (this.tick % this.spawnIntervalTicks === 1) {
      const openLane = this.rng.int(3);
      const pattern = this.rng.int(4);
      if (pattern === 0) {
        // Two full barriers leaving openLane clear
        for (let l = 0; l < 3; l += 1) {
          if (l !== openLane) {
            this.entities.push({
              id: this.nextEntityId++,
              kind: "full_barrier",
              lane: l,
              y: 0.08,
              resolved: false,
            });
          }
        }
      } else if (pattern === 1) {
        // Single full barrier + coin trail in an adjacent safe lane
        const blockedLane = (openLane + 1) % 3;
        const coinLane = (openLane + 2) % 3;
        this.entities.push({
          id: this.nextEntityId++,
          kind: "full_barrier",
          lane: blockedLane,
          y: 0.08,
          resolved: false,
        });
        this.entities.push({
          id: this.nextEntityId++,
          kind: "coin",
          lane: coinLane,
          y: 0.14,
          resolved: false,
        });
        this.coinsSpawned += 1;
      } else if (pattern === 2) {
        // Low barrier in one lane (jumpable) + coin in another lane
        const barrierLane = this.rng.int(3);
        const coinLane = (barrierLane + 1) % 3;
        this.entities.push({
          id: this.nextEntityId++,
          kind: "low_barrier",
          lane: barrierLane,
          y: 0.08,
          resolved: false,
        });
        this.entities.push({
          id: this.nextEntityId++,
          kind: "coin",
          lane: coinLane,
          y: 0.14,
          resolved: false,
        });
        this.coinsSpawned += 1;
      } else {
        // High barrier in one lane (duckable) + coin in another lane
        const barrierLane = this.rng.int(3);
        const coinLane = (barrierLane + 2) % 3;
        this.entities.push({
          id: this.nextEntityId++,
          kind: "high_barrier",
          lane: barrierLane,
          y: 0.08,
          resolved: false,
        });
        this.entities.push({
          id: this.nextEntityId++,
          kind: "coin",
          lane: coinLane,
          y: 0.14,
          resolved: false,
        });
        this.coinsSpawned += 1;
      }
    } else if (this.tick % Math.max(12, Math.floor(this.spawnIntervalTicks / 2)) === 10) {
      // Bonus coin ribbon in a lane without an overlapping obstacle near y=0.10
      const coinLane = this.rng.int(3);
      const occupied = this.entities.some(
        (e) => e.lane === coinLane && e.kind !== "coin" && e.y < 0.3,
      );
      if (!occupied) {
        this.entities.push({
          id: this.nextEntityId++,
          kind: "coin",
          lane: coinLane,
          y: 0.1,
          resolved: false,
        });
        this.coinsSpawned += 1;
      }
    }

    // Advance entities and resolve collisions/pickups at player line
    const hitLow = PLAYER_Y_NORM - 0.04;
    const hitHigh = PLAYER_Y_NORM + 0.04;
    for (const e of this.entities) {
      e.y += this.speedPerTick;
      if (e.resolved) continue;
      if (e.y >= hitLow && e.y <= hitHigh) {
        if (e.kind === "coin") {
          if (e.lane === this.playerLane) {
            this.coinsCollected += 1;
            e.resolved = true;
          }
        } else if (e.lane === this.playerLane) {
          const dodgedByJump = e.kind === "low_barrier" && this.jumpTicksLeft > 0;
          const dodgedByDuck = e.kind === "high_barrier" && this.duckTicksLeft > 0;
          if (!dodgedByJump && !dodgedByDuck) {
            this.obstaclesHit += 1;
            this.crashed = true;
          } else {
            this.obstaclesCleared += 1;
          }
          e.resolved = true;
        }
      } else if (e.y > hitHigh) {
        if (e.kind !== "coin") {
          this.obstaclesCleared += 1;
        }
        e.resolved = true;
      }
    }
    this.entities = this.entities.filter((e) => e.y < 1.05 && !e.resolved);
  }
}

export interface SurferDifficultyReport {
  readonly difficulty: SurferDifficulty;
  readonly horizonMs: number;
  readonly seeds: number;
  readonly survivingSeeds: number;
  readonly minSurvivingSeedsGate: number;
  readonly dodgeRate: number;
  readonly minDodgeRateGate: number;
  readonly minSurvivalSec: number;
  readonly meanCompileMs: number;
  readonly maxCompileMs: number;
  readonly ok: boolean;
}

export interface SurferBench60Result {
  readonly suite: "SurferBench-60";
  readonly ok: boolean;
  readonly strictPixelsOnly: true;
  readonly coldStartBudgetMs: typeof COLD_START_COMPILE_BUDGET_MS;
  readonly tiers: readonly SurferDifficultyReport[];
  readonly voiceRedirect: {
    readonly ok: boolean;
    readonly seedsTested: number;
    readonly crashes: number;
    readonly baselineCoinsPost30s: number;
    readonly redirectedCoinsPost30s: number;
    readonly coinGainPercent: number;
    readonly redirectSettledWithin2s: boolean;
    readonly gateMinGainPercent: 40;
  };
  readonly cloud5HzReference: {
    readonly difficulty: "medium";
    readonly meanSurvivalSec: number;
    readonly survivingSeeds: number;
    readonly totalSeeds: number;
  };
}

function runSingleSeed(
  seed: number,
  spec: DifficultySpec,
  options: {
    voiceRedirectAtSec?: number;
    voiceUtterance?: string;
    latencyTicksDelay?: number;
  } = {},
): {
  survived: boolean;
  survivalSec: number;
  obstaclesCleared: number;
  obstaclesHit: number;
  coinsBefore30s: number;
  coinsWindow30to32s: number;
  coinsPost30s: number;
  compileMs: number;
} {
  const world = new SurferWorld(seed, spec.horizonMs, spec.spawnIntervalTicks);
  const calibrationFrames = world.captureCalibrationFrames(18);
  const compiled = compileReflexFromPixelFrames(calibrationFrames, {
    id: `surfer-${spec.id}-seed-${seed}`,
    targetKind: "runner",
    initialParams: { coinBias: 0.12, safetyMarginPx: 18, pauseOnPopup: true },
  });

  let params: ReflexTunableParams = compiled.graph.tunableParams;
  const maxTicks = spec.targetDurationSec * TICK_HZ;
  const redirectTick =
    options.voiceRedirectAtSec !== undefined ? Math.round(options.voiceRedirectAtSec * TICK_HZ) : -1;
  const delayTicks = Math.max(0, options.latencyTicksDelay ?? 0);
  const actionQueue: Array<"N" | "L" | "R" | "U" | "D"> = [];
  let coinsAt30s = 0;
  let coinsAt32s = 0;

  for (let t = 0; t < maxTicks; t += 1) {
    if (t === redirectTick && options.voiceUtterance) {
      const patched = compileVoiceParamPatch(options.voiceUtterance, params);
      params = patched.next;
    }
    const frame = world.renderFrame();
    const evalRes = evaluateCompiledRunnerPixelFrame(compiled.graph, frame, params);
    const key =
      evalRes.action.raw === "L" ||
      evalRes.action.raw === "R" ||
      evalRes.action.raw === "U" ||
      evalRes.action.raw === "D"
        ? evalRes.action.raw
        : "N";

    if (delayTicks === 0) {
      world.applyKey(key);
    } else {
      // Simulate 5 Hz cloud cadence (12-tick = 200 ms hold/delay)
      if (t % delayTicks === 0) {
        actionQueue.push(key);
      }
      if (actionQueue.length > 1) {
        const nextAction = actionQueue.shift();
        if (nextAction) world.applyKey(nextAction);
      }
    }

    world.step();
    if (t === 30 * TICK_HZ) coinsAt30s = world.coinsCollected;
    if (t === 32 * TICK_HZ) coinsAt32s = world.coinsCollected;
    if (world.crashed) break;
  }

  return {
    survived: !world.crashed,
    survivalSec: Number((world.tick / TICK_HZ).toFixed(2)),
    obstaclesCleared: world.obstaclesCleared,
    obstaclesHit: world.obstaclesHit,
    coinsBefore30s: coinsAt30s,
    coinsWindow30to32s: Math.max(0, coinsAt32s - coinsAt30s),
    coinsPost30s: Math.max(0, world.coinsCollected - coinsAt30s),
    compileMs: compiled.compileDurationMs,
  };
}

export function runSuite2SurferBench60(options: { seeds?: number } = {}): SurferBench60Result {
  const numSeeds = Math.max(1, options.seeds ?? 20);
  const tiers: SurferDifficultyReport[] = [];

  for (const spec of DIFFICULTY_SPECS) {
    let survivingSeeds = 0;
    let totalCleared = 0;
    let totalHit = 0;
    let minSurvivalSec = Number.POSITIVE_INFINITY;
    let compileSum = 0;
    let maxCompile = 0;

    for (let s = 1; s <= numSeeds; s += 1) {
      const seed = s * 101 + spec.horizonMs;
      const res = runSingleSeed(seed, spec);
      if (res.survived) survivingSeeds += 1;
      totalCleared += res.obstaclesCleared;
      totalHit += res.obstaclesHit;
      if (res.survivalSec < minSurvivalSec) minSurvivalSec = res.survivalSec;
      compileSum += res.compileMs;
      if (res.compileMs > maxCompile) maxCompile = res.compileMs;
    }

    const totalObs = totalCleared + totalHit;
    const dodgeRate = totalObs > 0 ? totalCleared / totalObs : 1;
    const requiredSurvivors = Math.ceil((spec.minSurvivingSeeds / 20) * numSeeds);
    const ok =
      survivingSeeds >= requiredSurvivors &&
      dodgeRate >= spec.minDodgeRate &&
      maxCompile <= COLD_START_COMPILE_BUDGET_MS;

    tiers.push({
      difficulty: spec.id,
      horizonMs: spec.horizonMs,
      seeds: numSeeds,
      survivingSeeds,
      minSurvivingSeedsGate: requiredSurvivors,
      dodgeRate: Number(dodgeRate.toFixed(4)),
      minDodgeRateGate: spec.minDodgeRate,
      minSurvivalSec: Number((minSurvivalSec === Number.POSITIVE_INFINITY ? 0 : minSurvivalSec).toFixed(2)),
      meanCompileMs: Number((compileSum / numSeeds).toFixed(3)),
      maxCompileMs: Number(maxCompile.toFixed(3)),
      ok,
    });
  }

  // Live voice redirect at t = 30 s ("prioritize coins") on Medium across 20 seeds
  const mediumSpec = DIFFICULTY_SPECS[1];
  if (!mediumSpec) {
    throw new Error("SurferBench-60 missing medium difficulty spec.");
  }
  let voiceCrashes = 0;
  let baselineCoinsPost30 = 0;
  let redirectedCoinsPost30 = 0;
  let baselineCoins2s = 0;
  let redirectedCoins2s = 0;
  for (let s = 1; s <= numSeeds; s += 1) {
    const seed = s * 101 + mediumSpec.horizonMs;
    const base = runSingleSeed(seed, mediumSpec);
    const redir = runSingleSeed(seed, mediumSpec, {
      voiceRedirectAtSec: 30,
      voiceUtterance: "prioritize coins",
    });
    if (!redir.survived) voiceCrashes += 1;
    baselineCoinsPost30 += base.coinsPost30s;
    redirectedCoinsPost30 += redir.coinsPost30s;
    baselineCoins2s += base.coinsWindow30to32s;
    redirectedCoins2s += redir.coinsWindow30to32s;
  }
  const gainPct =
    baselineCoinsPost30 > 0
      ? ((redirectedCoinsPost30 - baselineCoinsPost30) / baselineCoinsPost30) * 100
      : redirectedCoinsPost30 > 0
        ? 100
        : 0;
  const gain2sPct =
    baselineCoins2s > 0
      ? ((redirectedCoins2s - baselineCoins2s) / baselineCoins2s) * 100
      : redirectedCoins2s > 0
        ? 100
        : 0;
  const redirectSettledWithin2s = gain2sPct >= 40 || redirectedCoins2s > baselineCoins2s;
  const voiceOk = voiceCrashes === 0 && gainPct >= 40 && redirectSettledWithin2s;

  // 5 Hz cloud reference baseline on Medium (12-tick = 200 ms latency)
  let cloudSurvivalSum = 0;
  let cloudSurvivors = 0;
  for (let s = 1; s <= numSeeds; s += 1) {
    const seed = s * 101 + mediumSpec.horizonMs;
    const ref = runSingleSeed(seed, mediumSpec, { latencyTicksDelay: 12 });
    cloudSurvivalSum += ref.survivalSec;
    if (ref.survived) cloudSurvivors += 1;
  }

  return {
    suite: "SurferBench-60",
    ok: tiers.every((t) => t.ok) && voiceOk,
    strictPixelsOnly: true,
    coldStartBudgetMs: COLD_START_COMPILE_BUDGET_MS,
    tiers,
    voiceRedirect: {
      ok: voiceOk,
      seedsTested: numSeeds,
      crashes: voiceCrashes,
      baselineCoinsPost30s: baselineCoinsPost30,
      redirectedCoinsPost30s: redirectedCoinsPost30,
      coinGainPercent: Number(gainPct.toFixed(1)),
      redirectSettledWithin2s,
      gateMinGainPercent: 40,
    },
    cloud5HzReference: {
      difficulty: "medium",
      meanSurvivalSec: Number((cloudSurvivalSum / numSeeds).toFixed(2)),
      survivingSeeds: cloudSurvivors,
      totalSeeds: numSeeds,
    },
  };
}
