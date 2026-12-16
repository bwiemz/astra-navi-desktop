import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommitmentLedger } from "../src/core/commitments.ts";
import { asideCopies, expectKeptAsideOnce, sealedRig } from "./helpers/sealedAside.ts";

type Rig = Awaited<ReturnType<typeof sealedRig>>;

const NAME = "commitments.enc";

let rig: Rig;
let warn: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  rig = await sealedRig();
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rig.cleanup();
});

function make(): CommitmentLedger {
  return new CommitmentLedger({ file: join(rig.dir, "commitments.json"), encryptedStore: rig.enc });
}
function liveRoots(): unknown {
  return (
    JSON.parse(rig.enc.readEncryptedSync(NAME).toString("utf8")) as { approvedWatchRoots: unknown }
  ).approvedWatchRoots;
}
async function put(text: string): Promise<Buffer> {
  await rig.enc.writeEncrypted(NAME, text);
  return readFileSync(join(rig.dir, NAME));
}
function ledgerText(version: number): string {
  return JSON.stringify({
    version,
    commitments: [],
    approvedWatchRoots: ["/w/his"],
    ubtLogApproved: true,
  });
}

/** Loads `text` as her saved watches; she starts empty, and two saves leave exactly one copy aside. */
async function expectKeptAsideAndStartedEmpty(text: string): Promise<void> {
  const original = await put(text);
  const ledger = make();
  await ledger.load();
  expect(ledger.list()).toEqual([]);
  expect(ledger.approvedRoots()).toEqual([]);
  expect(ledger.ubtLogApproved()).toBe(false);
  await ledger.approveRoot("/w/one");
  expectKeptAsideOnce(rig.dir, NAME, original);
  expect(liveRoots()).toEqual(["/w/one"]);
  await ledger.approveRoot("/w/two");
  expectKeptAsideOnce(rig.dir, NAME, original);
  expect(liveRoots()).toEqual(["/w/one", "/w/two"]);
}

describe("build watch record sealed file that won't parse", () => {
  it.each([
    ["bad JSON", "{not json"],
    ["the wrong shape", '{"version":1,"commitments":{}}'],
  ])(
    "build watch record: a file that opens but won't parse is kept aside, and she starts empty (%s)",
    async (_label, text) => {
      await expectKeptAsideAndStartedEmpty(text);
    },
  );

  it("build watch record: a newer version is kept aside, not read as hers", async () => {
    await expectKeptAsideAndStartedEmpty(ledgerText(2));
  });

  it("build watch record: a file that parses is never set aside", async () => {
    await put(ledgerText(1));
    const ledger = make();
    await ledger.load();
    expect(ledger.approvedRoots()).toEqual(["/w/his"]);
    expect(ledger.ubtLogApproved()).toBe(true);
    await ledger.approveRoot("/w/more");
    expect(asideCopies(rig.dir, NAME)).toEqual([]);
    expect(liveRoots()).toEqual(["/w/his", "/w/more"]);
    expect(warn).not.toHaveBeenCalled();
  });

  // C1 added `storyId` to a watch's delivery record. Fails if NotificationDeliveryRecordSchema in
  // commitments.ts lost `storyId` (zod would strip it, so the loaded records would have none), or
  // if the ledger's parse refused a record carrying it (the file would be set aside, not loaded).
  it("a ledger whose delivery records carry storyId (C1) loads and is not set aside", async () => {
    const watch = (id: string, storyId: string): Record<string, unknown> => ({
      id,
      kind: "build_watch",
      status: "needs_you",
      createdAt: "2026-12-15T10:00:00.000Z",
      endsAt: "2026-12-15T22:00:00.000Z",
      promise: `Watching the ${id} build`,
      subject: {
        projectName: id,
        projectPath: `/w/his/${id}/${id}.uproject`,
        projectDir: `/w/his/${id}`,
        logsDir: `/w/his/${id}/Saved/Logs`,
      },
      history: [],
      policy: {},
      lastNotification: {
        status: "delivered",
        delivered: true,
        channel: "desktop",
        tellKey: `${id}-failure-1`,
        tellReason: "failure",
        storyId,
        recordedAt: "2026-12-15T11:00:00.000Z",
      },
    });
    const text = JSON.stringify({
      version: 1,
      commitments: [watch("Orbit", "story-0a1b2c3d4e5f"), watch("Comet", "story-6a7b8c9d0e1f")],
      approvedWatchRoots: ["/w/his"],
      ubtLogApproved: true,
    });
    const setAside = (): string[] =>
      readdirSync(rig.dir).filter((name) => /\.(?:unparsed|unopened)-/.test(name));
    const original = await put(text);

    const ledger = make();
    await ledger.load();
    expect(ledger.list().map((c) => [c.id, c.lastNotification?.storyId])).toEqual([
      ["Orbit", "story-0a1b2c3d4e5f"],
      ["Comet", "story-6a7b8c9d0e1f"],
    ]);
    expect(ledger.get("Orbit")?.lastNotification).toEqual({
      status: "delivered",
      delivered: true,
      channel: "desktop",
      tellKey: "Orbit-failure-1",
      tellReason: "failure",
      storyId: "story-0a1b2c3d4e5f",
      recordedAt: "2026-12-15T11:00:00.000Z",
    });
    expect(ledger.approvedRoots()).toEqual(["/w/his"]);
    expect(ledger.ubtLogApproved()).toBe(true);
    expect(setAside()).toEqual([]);

    // A write replaces the file in place: nothing is kept aside, and the records keep storyId.
    await ledger.approveRoot("/w/more");
    expect(setAside()).toEqual([]);
    expect(readFileSync(join(rig.dir, NAME)).equals(original)).toBe(false);
    expect(liveRoots()).toEqual(["/w/his", "/w/more"]);
    const live = JSON.parse(rig.enc.readEncryptedSync(NAME).toString("utf8")) as {
      commitments: { lastNotification?: { storyId?: string } }[];
    };
    expect(live.commitments.map((c) => c.lastNotification?.storyId)).toEqual([
      "story-0a1b2c3d4e5f",
      "story-6a7b8c9d0e1f",
    ]);
    expect(warn).not.toHaveBeenCalled();
  });
});
