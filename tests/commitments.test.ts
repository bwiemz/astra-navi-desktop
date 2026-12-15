import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CommitmentLedger,
  ENDED_RETENTION_MS,
  MAX_ACTIVE_WATCHES,
  type CommitmentSubject,
} from "../src/core/commitments.ts";
import type * as DurableFileModule from "../src/core/durableFile.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";

// The first save is made slow, so only a chain keeps a later, fuller save from being overwritten.
const slowFirstSave = vi.hoisted(() => ({ armed: false }));
vi.mock("../src/core/durableFile.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof DurableFileModule>();
  return {
    ...actual,
    writeFileDurably: async (...args: Parameters<typeof actual.writeFileDurably>) => {
      if (slowFirstSave.armed) {
        slowFirstSave.armed = false;
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
      return actual.writeFileDurably(...args);
    },
  };
});

const roots: string[] = [];
async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-commitments-"));
  roots.push(dir);
  return dir;
}
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

function subject(projectPath: string): CommitmentSubject {
  return { projectName: "Orbit", projectPath, projectDir: "/w/p", logsDir: "/w/p/Saved/Logs" };
}

async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await filesUnder(full)));
    else out.push(full);
  }
  return out;
}

describe("CommitmentLedger", () => {
  it("keeps watches across a restart, sealed", async () => {
    const dataDir = await tempRoot();
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const encryptedStore = new EncryptedStore({ dataDir, key: randomBytes(32) });
    const file = join(dataDir, "commitments.json");
    const canary = "/w/CanaryOrbitQuokka/Orbit.uproject";
    const a = new CommitmentLedger({ file, encryptedStore });
    await a.load();
    const r = await a.startWatch({ subject: subject(canary), promise: "Watching", policy: {} });
    expect(r.ok).toBe(true);
    await a.flush();

    const b = new CommitmentLedger({ file, encryptedStore });
    await b.load();
    expect(b.list().map((c) => c.subject.projectPath)).toEqual([canary]);
    for (const f of await filesUnder(dataDir)) {
      expect((await readFile(f)).toString("latin1")).not.toContain("CanaryOrbitQuokka");
    }
  });

  it("keeps watches across a restart without an encrypted store", async () => {
    const file = join(await tempRoot(), "commitments.json");
    const a = new CommitmentLedger({ file });
    await a.startWatch({ subject: subject("/w/a/A.uproject"), promise: "p", policy: { x: 1 } });
    await a.flush();
    const b = new CommitmentLedger({ file });
    await b.load();
    expect(b.list()).toHaveLength(1);
    expect(b.list()[0]?.policy).toEqual({ x: 1 });
  });

  it("refuses a ninth active watch", async () => {
    const ledger = new CommitmentLedger({ file: join(await tempRoot(), "c.json") });
    for (let i = 0; i < MAX_ACTIVE_WATCHES; i += 1) {
      const r = await ledger.startWatch({
        subject: subject(`/w/p${i}/P.uproject`),
        promise: "p",
        policy: {},
      });
      expect(r.ok).toBe(true);
    }
    const ninth = await ledger.startWatch({
      subject: subject("/w/p9/P.uproject"),
      promise: "p",
      policy: {},
    });
    expect(ninth).toEqual({ ok: false, reason: "cap" });
    expect(ledger.list()).toHaveLength(MAX_ACTIVE_WATCHES);
  });

  it("updates the watch of a project already watched", async () => {
    const ledger = new CommitmentLedger({
      file: join(await tempRoot(), "c.json"),
      platform: "win32",
    });
    const first = await ledger.startWatch({
      subject: subject("C:\\Work\\Orbit\\Orbit.uproject"),
      promise: "old",
      endsAt: new Date("2026-12-11T10:00:00Z"),
      policy: {},
    });
    const later = new Date("2026-12-11T18:00:00Z");
    const second = await ledger.startWatch({
      subject: subject("c:\\work\\orbit\\ORBIT.uproject"),
      promise: "new",
      endsAt: later,
      policy: {},
    });
    expect(first.ok && second.ok && second.updated).toBe(true);
    expect(ledger.list()).toHaveLength(1);
    expect(ledger.list()[0]?.endsAt).toBe(later.toISOString());
    expect(ledger.list()[0]?.promise).toBe("new");
    expect(ledger.findActiveByProject("C:\\WORK\\ORBIT\\orbit.uproject", "win32")).toBeDefined();
  });

  it("stores a given deadline as the watch's end", async () => {
    const ledger = new CommitmentLedger({ file: join(await tempRoot(), "c.json") });
    const deadline = new Date("2026-12-11T18:00:00Z");
    const r = await ledger.startWatch({
      subject: subject("/w/a/A.uproject"),
      promise: "p",
      deadline,
      policy: {},
    });
    expect(r.ok && r.commitment.deadline).toBe(deadline.toISOString());
    expect(r.ok && r.commitment.endsAt).toBe(deadline.toISOString());
  });

  it("replaces or clears the deadline when the same project is watched again", async () => {
    const now = new Date("2026-12-11T08:00:00Z");
    const ledger = new CommitmentLedger({ file: join(await tempRoot(), "c.json"), now: () => now });
    const a = new Date("2026-12-11T12:00:00Z");
    const b = new Date("2026-12-11T15:00:00Z");
    const watch = (extra: { deadline?: Date }): ReturnType<typeof ledger.startWatch> =>
      ledger.startWatch({
        subject: subject("/w/a/A.uproject"),
        promise: "p",
        ...extra,
        policy: {},
      });
    await watch({ deadline: a });
    await watch({ deadline: b });
    expect(ledger.list()[0]).toMatchObject({
      deadline: b.toISOString(),
      endsAt: b.toISOString(),
    });
    await watch({});
    const [only] = ledger.list();
    expect(ledger.list()).toHaveLength(1);
    expect(only?.deadline).toBeUndefined();
    expect(only?.endsAt).toBe(new Date(now.getTime() + 12 * 3_600_000).toISOString());
  });

  it("forgets ended watches after a day", async () => {
    let now = new Date("2026-12-11T08:00:00Z");
    const ledger = new CommitmentLedger({
      file: join(await tempRoot(), "c.json"),
      now: () => now,
    });
    const r = await ledger.startWatch({
      subject: subject("/w/a/A.uproject"),
      promise: "p",
      policy: {},
    });
    if (!r.ok) throw new Error("expected a watch");
    await ledger.end(r.commitment.id, "cancelled");
    now = new Date(now.getTime() + 23 * 3_600_000);
    await ledger.startWatch({ subject: subject("/w/b/B.uproject"), promise: "p", policy: {} });
    expect(ledger.list({ active: false })).toHaveLength(1);
    expect(ledger.list({ active: true })).toHaveLength(1);
    now = new Date(now.getTime() + (ENDED_RETENTION_MS - 23 * 3_600_000) + 1);
    await ledger.startWatch({ subject: subject("/w/c/C.uproject"), promise: "p", policy: {} });
    expect(ledger.list({ active: false })).toHaveLength(0);
  });

  it("starts empty on a damaged file", async () => {
    const file = join(await tempRoot(), "c.json");
    await writeFile(file, "{");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const ledger = new CommitmentLedger({ file });
    await expect(ledger.load()).resolves.toBeUndefined();
    expect(ledger.list()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("starts empty on another version", async () => {
    const file = join(await tempRoot(), "c.json");
    await writeFile(file, JSON.stringify({ version: 2, commitments: [] }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const ledger = new CommitmentLedger({ file });
    await ledger.load();
    expect(ledger.list()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("serialises concurrent writes", async () => {
    const file = join(await tempRoot(), "c.json");
    const a = new CommitmentLedger({ file });
    slowFirstSave.armed = true;
    await Promise.all([
      a.startWatch({ subject: subject("/w/a/A.uproject"), promise: "p", policy: {} }),
      a.startWatch({ subject: subject("/w/b/B.uproject"), promise: "p", policy: {} }),
    ]);
    const b = new CommitmentLedger({ file });
    await b.load();
    expect(b.list()).toHaveLength(2);
  });

  it("remembers approved folders and the build tool log", async () => {
    const file = join(await tempRoot(), "c.json");
    const a = new CommitmentLedger({ file });
    await a.approveRoot("/w/projects");
    await a.approveUbtLog();
    const b = new CommitmentLedger({ file });
    await b.load();
    expect(b.approvedRoots()).toEqual(["/w/projects"]);
    expect(b.ubtLogApproved()).toBe(true);
  });

  it("ends a watch once, keeps only the last 20 results, and hands out copies", async () => {
    const ledger = new CommitmentLedger({ file: join(await tempRoot(), "c.json") });
    const r = await ledger.startWatch({
      subject: subject("/w/a/A.uproject"),
      promise: "p",
      policy: {},
    });
    if (!r.ok) throw new Error("expected a watch");
    const id = r.commitment.id;
    await ledger.update(id, (c) => {
      for (let i = 0; i < 25; i += 1) {
        c.history.push({ at: "t", outcome: "passed", branch: "main", run: `r${i}`, source: "ubt" });
      }
    });
    expect(ledger.get(id)?.history).toHaveLength(20);
    expect(ledger.get(id)?.history[0]?.run).toBe("r5");
    const copy = ledger.get(id);
    if (copy) copy.promise = "tampered";
    expect(ledger.get(id)?.promise).toBe("p");
    await ledger.end(id, "deadline");
    const again = await ledger.end(id, "cancelled");
    expect(again?.endReason).toBe("deadline");
  });

  it("enforces monotonic buildRevision and logTimestampMs per (branch, target) across sealed restarts", async () => {
    const dataDir = await tempRoot();
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const encryptedStore = new EncryptedStore({ dataDir, key: randomBytes(32) });
    const file = join(dataDir, "commitments.json");
    const ledger = new CommitmentLedger({ file, encryptedStore });
    await ledger.load();
    const started = await ledger.startWatch({
      subject: subject("/w/Orbit/Orbit.uproject"),
      promise: "Watching",
      policy: {},
    });
    if (!started.ok) throw new Error("expected a watch");
    const id = started.commitment.id;

    const passAt = Date.parse("2026-12-11T09:10:00Z");
    const accepted = await ledger.recordBuildResult(id, {
      at: new Date(passAt).toISOString(),
      outcome: "passed",
      branch: "main",
      target: "OrbitEditor",
      run: "rev-4",
      source: "ubt",
      buildRevision: 4,
      logTimestampMs: passAt,
    });
    expect(accepted.accepted).toBe(true);

    // Older buildRevision is rejected even with a newer timestamp.
    const olderRev = await ledger.recordBuildResult(id, {
      at: new Date(passAt + 60_000).toISOString(),
      outcome: "failed",
      branch: "main",
      target: "OrbitEditor",
      run: "rev-3",
      source: "ubt",
      buildRevision: 3,
      logTimestampMs: passAt + 60_000,
      firstError: { file: "Foo.cpp", line: 12, message: "old error" },
    });
    expect(olderRev).toMatchObject({ accepted: false, reason: "stale_build_revision" });

    // Older logTimestampMs is rejected.
    const olderTs = await ledger.recordBuildResult(id, {
      at: new Date(passAt - 60_000).toISOString(),
      outcome: "failed",
      branch: "main",
      target: "OrbitEditor",
      run: "old-ts",
      source: "editor",
      logTimestampMs: passAt - 60_000,
      firstError: { file: "Foo.cpp", line: 12, message: "old error" },
    });
    expect(olderTs).toMatchObject({ accepted: false, reason: "stale_log_timestamp" });

    // Different target on the same branch is still accepted independently.
    const serverFail = await ledger.recordBuildResult(id, {
      at: new Date(passAt - 30_000).toISOString(),
      outcome: "failed",
      branch: "main",
      target: "OrbitServer",
      run: "srv-1",
      source: "ubt",
      logTimestampMs: passAt - 30_000,
      firstError: { file: "Server.cpp", line: 42, message: "server error" },
    });
    expect(serverFail.accepted).toBe(true);
    await ledger.flush();

    // Reload from sealed storage: stale failure for OrbitEditor is STILL rejected after restart.
    const reloaded = new CommitmentLedger({ file, encryptedStore });
    await reloaded.load();
    const afterRestart = await reloaded.recordBuildResult(id, {
      at: new Date(passAt - 120_000).toISOString(),
      outcome: "failed",
      branch: "main",
      target: "OrbitEditor",
      run: "late-after-restart",
      source: "ubt",
      buildRevision: 2,
      logTimestampMs: passAt - 120_000,
      firstError: { file: "Foo.cpp", line: 9, message: "stale" },
    });
    expect(afterRestart).toMatchObject({ accepted: false, reason: "stale_build_revision" });
    expect(reloaded.get(id)?.targetWatermarks?.["main\u0000OrbitEditor"]?.outcome).toBe("passed");
  });

  it("persists honest notification delivery status and never marks rejected/suppressed/unattempted as delivered", async () => {
    const dataDir = await tempRoot();
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const encryptedStore = new EncryptedStore({ dataDir, key: randomBytes(32) });
    const file = join(dataDir, "commitments.json");
    const ledger = new CommitmentLedger({ file, encryptedStore });
    await ledger.load();
    const started = await ledger.startWatch({
      subject: subject("/w/Orbit/Orbit.uproject"),
      promise: "Watching",
      policy: {},
    });
    if (!started.ok) throw new Error("expected a watch");
    const id = started.commitment.id;

    // Even if a caller passes a contradictory { status: "rejected", delivered: true }, sanitize to false.
    await ledger.recordNotificationDelivery(id, {
      status: "rejected",
      delivered: true,
      channel: "desktop",
      reason: "Permission denied",
      recordedAt: "2026-12-11T09:15:00.000Z",
    });
    expect(ledger.get(id)).toMatchObject({
      notificationDeliveryStatus: "rejected",
      notificationDelivered: false,
      notificationDeliveryReason: "Permission denied",
      lastNotification: { status: "rejected", delivered: false, channel: "desktop" },
    });
    await ledger.flush();

    const reloaded = new CommitmentLedger({ file, encryptedStore });
    await reloaded.load();
    expect(reloaded.get(id)).toMatchObject({
      notificationDeliveryStatus: "rejected",
      notificationDelivered: false,
      notificationDeliveryReason: "Permission denied",
      lastNotification: { status: "rejected", delivered: false, channel: "desktop" },
    });

    // Contradictory { status: "delivered", delivered: false } downgrades to rejected.
    await reloaded.recordNotificationDelivery(id, {
      status: "delivered",
      delivered: false,
      channel: "phone",
      recordedAt: "2026-12-11T09:16:00.000Z",
    });
    expect(reloaded.get(id)).toMatchObject({
      notificationDeliveryStatus: "rejected",
      notificationDelivered: false,
    });
  });
});
