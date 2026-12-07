import { existsSync } from "node:fs";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CompanionSenses } from "../src/core/companionSenses.ts";
import {
  PROACTIVE_CATEGORIES,
  ProactiveTuningEngine,
  type ProactiveEmission,
} from "../src/core/proactiveTuning.ts";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe("ProactiveTuningEngine (4 categories, conversational rules, explicit reasons, durable persistence)", () => {
  it("supports all 4 categories with explicit reasons on every emitted interruption", () => {
    const emitted: ProactiveEmission[] = [];
    const engine = new ProactiveTuningEngine({
      onEmit: (e) => emitted.push(e),
    });

    expect(PROACTIVE_CATEGORIES).toEqual([
      "build_result",
      "missed_backup",
      "reminder",
      "post_activity_recap",
    ]);

    const r1 = engine.evaluateEvent({
      category: "build_result",
      title: "ResonantTest build failed",
      summary: "PlayerHealth.cpp:14 undeclared identifier",
      streakKey: "ResonantTest",
      outcome: "red",
    });
    expect(r1.action).toBe("emit");
    expect(r1.emission?.reason).toMatch(/Build failed/i);

    const r2 = engine.evaluateEvent({
      category: "reminder",
      title: "Standup in 5 minutes",
      summary: "Engineering standup at 10:00",
    });
    expect(r2.action).toBe("emit");
    expect(r2.emission?.reason).toMatch(/Scheduled reminder due/i);
    expect(emitted).toHaveLength(2);
    expect(emitted.every((e) => e.reason.trim().length > 10)).toBe(true);
  });

  it("enforces 'only when it happens twice' streak gating and resets streak on green recovery", () => {
    const emitted: ProactiveEmission[] = [];
    const engine = new ProactiveTuningEngine({ onEmit: (e) => emitted.push(e) });

    const tune = engine.tuneProactivityFromSpeech("only when it happens twice", "build_result");
    expect(tune.matched).toBe(true);
    expect(tune.rules.build_result.minConsecutiveCount).toBe(2);

    // 1st red build -> suppressed
    const first = engine.evaluateEvent({
      category: "build_result",
      title: "ResonantTest build failed",
      summary: "Error at line 14",
      streakKey: "ResonantTest",
      outcome: "red",
    });
    expect(first.action).toBe("suppress_streak");
    expect(first.streakCount).toBe(1);
    expect(first.reason).toMatch(/only when it happens twice/i);
    expect(emitted).toHaveLength(0);

    // 2nd consecutive red build -> emits with explicit reason!
    const second = engine.evaluateEvent({
      category: "build_result",
      title: "ResonantTest build failed",
      summary: "Error at line 14",
      streakKey: "ResonantTest",
      outcome: "red",
    });
    expect(second.action).toBe("emit");
    expect(second.streakCount).toBe(2);
    expect(second.emission?.reason).toMatch(/2nd time in a row/i);
    expect(second.emission?.reason).toMatch(/only when it happens twice/i);
    expect(emitted).toHaveLength(1);

    // Green build recovery resets failure streak and notifies without needing 2 consecutive greens
    const green = engine.evaluateEvent({
      category: "build_result",
      title: "ResonantTest build succeeded",
      summary: "Build is green",
      streakKey: "ResonantTest",
      outcome: "green",
    });
    expect(green.action).toBe("emit");
    expect(green.emission?.reason).toMatch(/recovered to green/i);

    // Next red build after green recovery is back to streak 1 (suppressed again)
    const afterGreenRed = engine.evaluateEvent({
      category: "build_result",
      title: "ResonantTest build failed",
      summary: "New error",
      streakKey: "ResonantTest",
      outcome: "red",
    });
    expect(afterGreenRed.action).toBe("suppress_streak");
    expect(afterGreenRed.streakCount).toBe(1);
  });

  it("holds items during game matches and calls, then emits a single post-activity recap routed to phone", () => {
    const emitted: ProactiveEmission[] = [];
    const phoneAlerts: ProactiveEmission[] = [];
    const engine = new ProactiveTuningEngine({
      onEmit: (e) => emitted.push(e),
      onPhoneAlert: (e) => phoneAlerts.push(e),
    });

    const holdTune = engine.tuneProactivityFromSpeech("hold those until I'm done");
    expect(holdTune.matched).toBe(true);
    expect(holdTune.rules.build_result.holdUntilFree).toBe(true);
    expect(holdTune.rules.missed_backup.holdUntilFree).toBe(true);
    expect(holdTune.rules.reminder.holdUntilFree).toBe(true);

    const phoneTune = engine.tuneProactivityFromSpeech("tell me on my phone");
    expect(phoneTune.matched).toBe(true);
    expect(phoneTune.rules.build_result.delivery).toBe("phone");
    expect(phoneTune.rules.post_activity_recap.delivery).toBe("phone");

    // Sync game state via CompanionSenses
    const senses = new CompanionSenses({ lockDryRun: true });
    senses.setDndState({ gameActive: true, gameName: "Wuthering Waves" });
    engine.syncFromCompanionSenses(senses);
    expect(engine.isBusy()).toBe(true);

    // Events during game match are held
    const b = engine.evaluateEvent({
      category: "build_result",
      title: "ResonantTest build succeeded",
      summary: "Green build",
      streakKey: "ResonantTest",
      outcome: "green",
    });
    expect(b.action).toBe("hold_busy");
    expect(b.heldCount).toBe(1);

    const bk = engine.evaluateEvent({
      category: "missed_backup",
      title: "Nightly Backup overdue",
      summary: "Overdue by 3h",
      streakKey: "nightly",
      outcome: "alert",
    });
    expect(bk.action).toBe("hold_busy");
    expect(bk.heldCount).toBe(2);
    expect(emitted).toHaveLength(0);

    // End game match -> single post-game recap routed to phone with explicit reason!
    senses.setDndState({ gameActive: false });
    const recap = engine.syncFromCompanionSenses(senses);
    expect(recap).not.toBeNull();
    expect(recap?.category).toBe("post_activity_recap");
    expect(recap?.delivery).toBe("phone");
    expect(recap?.items).toHaveLength(2);
    expect(recap?.reason).toMatch(/Held 2 items while you were in a game match/i);
    expect(recap?.reason).toMatch(/Wuthering Waves/);
    expect(recap?.reason).toMatch(/recap now that the match ended/i);
    expect(phoneAlerts).toHaveLength(1);
    expect(phoneAlerts[0]?.id).toBe(recap?.id);

    // Verify call detection via AttentionSignals
    engine.syncFromAttentionSignals({
      gameActive: false,
      voiceActive: false,
      screenLocked: false,
      idleSeconds: 0,
      phoneOnLan: true,
      activeApp: "Zoom",
      inMeeting: true,
    });
    expect(engine.getBusyState().callActive).toBe(true);
    const rem = engine.evaluateEvent({
      category: "reminder",
      title: "Call Mom",
      summary: "Scheduled at 5pm",
    });
    expect(rem.action).toBe("hold_busy");

    const callRecap = engine.syncFromAttentionSignals({
      gameActive: false,
      voiceActive: false,
      screenLocked: false,
      idleSeconds: 0,
      phoneOnLan: true,
      activeApp: "Terminal",
      inMeeting: false,
    });
    expect(callRecap?.category).toBe("post_activity_recap");
    expect(callRecap?.reason).toMatch(/while you were in a call/i);
    expect(callRecap?.reason).toMatch(/call ended/i);
  });

  it("detects overdue and fresh backups via checkBackupFreshness", async () => {
    const dir = await makeTempDir("astra-backup-watch-");
    const fixedNow = new Date("2026-12-07T14:00:00.000Z");
    const engine = new ProactiveTuningEngine({ now: () => fixedNow });

    // Empty directory -> missed backup alert
    const emptyCheck = engine.checkBackupFreshness({
      name: "Project Vault",
      directory: dir,
      maxAgeMs: 24 * 60 * 60 * 1000,
      pattern: ".tar.gz",
    });
    expect(emptyCheck.overdue).toBe(true);
    expect(emptyCheck.evaluation?.action).toBe("emit");
    expect(emptyCheck.evaluation?.emission?.category).toBe("missed_backup");

    // Stale backup (30h old, maxAge 24h) -> overdue
    const staleArchive = join(dir, "vault-old.tar.gz");
    await writeFile(staleArchive, "old-backup-bytes", "utf8");
    const staleTime = new Date(fixedNow.getTime() - 30 * 60 * 60 * 1000);
    await utimes(staleArchive, staleTime, staleTime);
    const staleCheck = engine.checkBackupFreshness({
      name: "Project Vault",
      directory: dir,
      maxAgeMs: 24 * 60 * 60 * 1000,
      pattern: ".tar.gz",
    });
    expect(staleCheck.overdue).toBe(true);
    expect(staleCheck.evaluation?.emission?.summary).toMatch(/overdue by 6h/i);

    // Fresh backup (1h old) -> not overdue
    const freshArchive = join(dir, "vault-fresh.tar.gz");
    await writeFile(freshArchive, "fresh-backup-bytes", "utf8");
    const freshTime = new Date(fixedNow.getTime() - 60 * 60 * 1000);
    await utimes(freshArchive, freshTime, freshTime);
    const freshCheck = engine.checkBackupFreshness({
      name: "Project Vault",
      directory: dir,
      maxAgeMs: 24 * 60 * 60 * 1000,
      pattern: ".tar.gz",
    });
    expect(freshCheck.overdue).toBe(false);
    expect(freshCheck.evaluation).toBeUndefined();
  });

  it("supports mute, tell me right away, list rules, reset rules, and durable writeFileDurably persistence", async () => {
    const dir = await makeTempDir("astra-proactive-persist-");
    const rulesFile = join(dir, "proactive-rules.json");
    const engine = new ProactiveTuningEngine({ rulesFilePath: rulesFile });

    const mute = engine.tuneProactivityFromSpeech("mute reminders");
    expect(mute.matched).toBe(true);
    expect(mute.rules.reminder.enabled).toBe(false);
    expect(
      engine.evaluateEvent({ category: "reminder", title: "Test", summary: "Muted" }).action,
    ).toBe("suppress_muted");

    const buildTune = engine.tuneProactivityFromSpeech(
      "hold builds while I'm in a game or call and tell me on my phone",
    );
    expect(buildTune.rules.build_result.holdUntilFree).toBe(true);
    expect(buildTune.rules.build_result.delivery).toBe("phone");

    await engine.save();
    expect(existsSync(rulesFile)).toBe(true);

    const reloaded = new ProactiveTuningEngine({ rulesFilePath: rulesFile });
    await reloaded.load();
    expect(reloaded.getRule("reminder").enabled).toBe(false);
    expect(reloaded.getRule("build_result").holdUntilFree).toBe(true);
    expect(reloaded.getRule("build_result").delivery).toBe("phone");

    const listed = reloaded.tuneProactivityFromSpeech("list proactive rules");
    expect(listed.action).toBe("listed");
    expect(listed.summary).toContain("reminders: muted");
    expect(listed.summary).toContain("deliver to phone");

    const immediate = reloaded.tuneProactivityFromSpeech("tell me right away about reminders");
    expect(immediate.rules.reminder.enabled).toBe(true);
    expect(immediate.rules.reminder.holdUntilFree).toBe(false);
    expect(immediate.rules.reminder.minConsecutiveCount).toBe(1);

    const reset = reloaded.tuneProactivityFromSpeech("reset rules");
    expect(reset.action).toBe("reset");
    expect(reset.rules.build_result.delivery).toBe("desktop");
    expect(reset.rules.build_result.holdUntilFree).toBe(false);
    await reloaded.save();
  });
});
