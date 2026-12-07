import { describe, expect, it, vi } from "vitest";
import {
  CompanionSenses,
  formatNotificationLine,
  platformLockCommand,
} from "../src/core/companionSenses.ts";
import { LocalEventBus } from "../src/core/eventBus.ts";

describe("CompanionSenses", () => {
  it("delivers phone notifications immediately when DND and Game Mode are inactive", () => {
    const delivered: { summary: string; count: number; reason: string }[] = [];
    const bus = new LocalEventBus({ enabled: true });
    const busTopics: string[] = [];
    bus.subscribeAll("test", (ev) => busTopics.push(ev.topic));

    const senses = new CompanionSenses({
      eventBus: bus,
      onDeliverNotifications: (items, summary, reason) => {
        delivered.push({ summary, count: items.length, reason });
      },
    });

    const res = senses.receiveNotification(
      {
        id: "msg-1",
        app: "Messages",
        packageName: "com.google.android.apps.messaging",
        title: "Mom",
        text: "Dinner at 7?",
        category: "msg",
        priority: "default",
      },
      { id: "dev-1", name: "Pixel 9" },
    );

    expect(res.status).toBe("delivered");
    expect(res.dndActive).toBe(false);
    expect(res.queueSize).toBe(0);
    expect(res.unreadCount).toBe(1);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.summary).toContain("Mom: Dinner at 7?");
    expect(delivered[0]?.reason).toBe("immediate");
    expect(busTopics).toContain("companion/notification/delivered");

    // Duplicate notification ID is cleanly deduplicated
    const dup = senses.receiveNotification(
      {
        id: "msg-1",
        app: "Messages",
        title: "Mom",
        text: "Dinner at 7?",
      },
      { id: "dev-1", name: "Pixel 9" },
    );
    expect(dup.status).toBe("duplicate");
    expect(delivered).toHaveLength(1);
  });

  it("queues notifications during Game Mode or DND and flushes them when match/DND ends", () => {
    let activeGame: string | null = "Valorant";
    const delivered: { summary: string; count: number; reason: string }[] = [];
    const bus = new LocalEventBus({ enabled: true });
    const busTopics: string[] = [];
    bus.subscribeAll("test", (ev) => busTopics.push(ev.topic));

    const senses = new CompanionSenses({
      inGame: () => activeGame,
      eventBus: bus,
      onDeliverNotifications: (items, summary, reason) => {
        delivered.push({ summary, count: items.length, reason });
      },
    });

    const queued = senses.receiveNotification(
      {
        id: "mom-dinner",
        app: "Messages",
        packageName: "com.google.android.apps.messaging",
        title: "Mom",
        text: "Dinner at 7?",
        category: "msg",
      },
      { id: "dev-1", name: "Pixel 9" },
    );

    expect(queued.status).toBe("queued");
    expect(queued.dndActive).toBe(true);
    expect(queued.dndReasons).toEqual(["game"]);
    expect(queued.queueSize).toBe(1);
    expect(delivered).toHaveLength(0);
    expect(busTopics).toContain("companion/notification/queued");

    // End the match -> flushes cleanly to Astra + event bus
    activeGame = null;
    const flushed = senses.onGameEnded("Valorant", 32);
    expect(flushed.flushedCount).toBe(1);
    expect(flushed.dndActive).toBe(false);
    expect(flushed.summary).toContain("Valorant");
    expect(flushed.summary).toContain("Mom: Dinner at 7?");
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.reason).toBe("game-ended");
    expect(busTopics).toContain("companion/notification/flushed");
    expect(senses.queuedNotifications()).toHaveLength(0);
    expect(senses.unreadCount()).toBe(1);

    // Ack clears unread badge
    expect(senses.ackNotifications({ ids: ["mom-dinner"] })).toBe(0);
  });

  it("respects quiet hours and focus mode DND rules", () => {
    // 23:30 local time inside 23..7 quiet hours window
    const lateNight = new Date(2026, 5, 1, 23, 30, 0).getTime();
    const senses = new CompanionSenses({
      quietHours: { startHour: 23, endHour: 7 },
      now: () => lateNight,
    });

    expect(senses.dndState().dndActive).toBe(true);
    expect(senses.dndState().reasons).toContain("quiet-hours");

    const queued = senses.receiveNotification(
      { id: "late-1", app: "Slack", title: "Build", text: "Nightly finished" },
      { id: "dev-1", name: "Phone" },
    );
    expect(queued.status).toBe("queued");

    // Turning off quiet hours override releases queue
    const released = senses.setDndState({ quietHoursActive: false });
    expect(released.flushedCount).toBe(1);
    expect(released.dndActive).toBe(false);
  });

  it("redacts sensitive apps (2FA/password managers/banking) and scrubs inline secrets", () => {
    const senses = new CompanionSenses();

    const otp = senses.receiveNotification(
      {
        id: "otp-1",
        app: "Google Authenticator",
        packageName: "com.google.android.apps.authenticator2",
        title: "2FA Code",
        text: "Your verification code is 849201",
      },
      { id: "dev-1", name: "Phone" },
    );
    expect(otp.notification?.notRead).toBe(true);
    expect(otp.notification?.title).toBe("");
    expect(otp.notification?.text).toBe("");
    if (!otp.notification) throw new Error("Expected notification record");
    expect(formatNotificationLine(otp.notification)).toContain("redacted");

    const withToken = senses.receiveNotification(
      {
        id: "sec-1",
        app: "Notes",
        title: "API",
        text: "Bearer sk-1234567890abcdefghijklmnop",
      },
      { id: "dev-1", name: "Phone" },
    );
    expect(withToken.notification?.text).not.toContain("sk-1234567890abcdefghijklmnop");
  });

  it("enforces presence hysteresis, deduplication, away PC lock (dry-run & live hook), and home welcome-back routine", async () => {
    let clock = 1_733_520_000_000;
    const lockSpy = vi.fn(async () => undefined);
    const moods: string[] = [];
    const welcomes: string[] = [];

    const senses = new CompanionSenses({
      awayHysteresisMs: 15_000,
      lockCooldownMs: 30_000,
      lockOnAway: true,
      lockDryRun: false,
      lockScreen: lockSpy,
      now: () => clock,
      getMissionsSummary: () => ({
        completed: ["Nightly Backup"],
        waiting: ["Deploy Staging"],
        running: [],
        pinned: null,
      }),
      getPendingApprovals: () => [
        {
          id: "approval_card_12345678",
          mission: "Deploy Staging",
          missionId: "m-123456",
          step: 2,
          steps: 3,
          title: "Run smoke suite",
          where: "this PC",
          command: "npm test",
          reason: "Verify staging build",
          askedAt: new Date(clock).toISOString(),
        },
      ],
      onMood: (m) => moods.push(m),
      onWelcomeBack: (b) => welcomes.push(b.summary),
    });

    // Establish initial home state
    const firstHome = await senses.updatePresence({
      state: "home",
      source: "wifi",
      deviceName: "Pixel 9",
    });
    expect(firstHome.changed).toBe(true);
    expect(firstHome.state).toBe("home");

    // Duplicate home beacon is deduplicated
    const dupHome = await senses.updatePresence({
      state: "home",
      source: "wifi",
      deviceName: "Pixel 9",
    });
    expect(dupHome.changed).toBe(false);
    expect(dupHome.deduplicated).toBe(true);

    // Single brief Wi-Fi drop is held by hysteresis (no false lock!)
    const drop1 = await senses.updatePresence({
      state: "away",
      source: "wifi",
      deviceName: "Pixel 9",
    });
    expect(drop1.changed).toBe(false);
    expect(drop1.pendingTransition).toBe(true);
    expect(lockSpy).not.toHaveBeenCalled();

    // Wi-Fi recovers after 5s -> cancels pending away transition
    clock += 5_000;
    const bounceHome = await senses.updatePresence({
      state: "home",
      source: "wifi",
      deviceName: "Pixel 9",
    });
    expect(bounceHome.deduplicated).toBe(true);
    expect(senses.presenceSnapshot().pendingTransition).toBeNull();
    expect(lockSpy).not.toHaveBeenCalled();

    // Now genuinely walk away: first beacon + confirm after 16s -> triggers lock!
    clock += 2_000;
    await senses.updatePresence({ state: "away", source: "wifi", deviceName: "Pixel 9" });
    clock += 16_000;
    const confirmedAway = await senses.updatePresence({
      state: "away",
      source: "wifi",
      deviceName: "Pixel 9",
    });
    expect(confirmedAway.changed).toBe(true);
    expect(confirmedAway.state).toBe("away");
    expect(confirmedAway.action).toBe("locked");
    expect(confirmedAway.locked).toBe(true);
    expect(lockSpy).toHaveBeenCalledTimes(1);
    expect(confirmedAway.lockAudit?.command).toBe(platformLockCommand().command);

    // Queue a notification while away in DND, then arrive home -> welcome-back routine!
    senses.setDndState({ manualDnd: true });
    senses.receiveNotification(
      { id: "away-n1", app: "Messages", title: "Mom", text: "Dinner at 7?" },
      { id: "dev-1", name: "Pixel 9" },
    );
    senses.setDndState({ manualDnd: false, flush: false }); // note: manualDnd false auto-flushes

    clock += 60_000;
    const arriveHome = await senses.updatePresence({
      state: "home",
      source: "combined",
      deviceName: "Pixel 9",
    });
    expect(arriveHome.changed).toBe(true);
    expect(arriveHome.action).toBe("welcome-back");
    expect(arriveHome.welcomeBack).not.toBeNull();
    expect(arriveHome.welcomeBack?.mood).toBe("happy");
    expect(arriveHome.welcomeBack?.completedMissions).toContain("Nightly Backup");
    expect(arriveHome.welcomeBack?.waitingApprovals).toHaveLength(1);
    expect(arriveHome.welcomeBack?.summary).toContain("Welcome back");
    expect(moods).toContain("happy");
    expect(welcomes.length).toBeGreaterThanOrEqual(1);
  });

  it("supports safe dry-run lock audit logging without invoking OS session lock", async () => {
    const lockSpy = vi.fn(async () => undefined);
    const senses = new CompanionSenses({
      lockOnAway: true,
      lockDryRun: true,
      lockScreen: lockSpy,
      platform: "linux",
    });

    const res = await senses.updatePresence({
      state: "away",
      source: "combined",
      deviceName: "iPhone 16",
    });

    expect(res.action).toBe("lock-dry-run");
    expect(res.locked).toBe(true);
    expect(lockSpy).not.toHaveBeenCalled();
    expect(res.lockAudit).toMatchObject({
      command: "loginctl",
      args: ["lock-session"],
      dryRun: true,
      invoked: false,
      ok: true,
    });
    expect(senses.lockAudit()).toHaveLength(1);
  });
});
