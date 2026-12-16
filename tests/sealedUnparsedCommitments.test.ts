import { readFileSync } from "node:fs";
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
});
