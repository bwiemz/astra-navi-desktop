import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect } from "vitest";
import type { AstraDaemon } from "../../src/daemon/runtime.ts";
import { boot, newDaemon, storeOf, type Rig } from "./keysAndCopiesRig.ts";

/**
 * One kind of file she keeps sealed, and how a plain file at the name an older version kept it
 * under is put in its place (the "swap"): her sealed copy is made first (or not), then removed
 * (or not), and a plain file holding a canary planted at the plain name. The next start of hers
 * must never read it as hers: it stays where it is, byte for byte, and either she starts
 * without it and names it among what was left behind, or her start is refused the way the
 * kind already refused one (memory, conversations, her.db).
 */
export interface PlainSwapRow {
  /** What it is, for the test's title. */
  kind: string;
  /** The plain file planted, relative to the data folder. */
  plain: string;
  /** Its bytes, holding `canary` (in a shape her reader would take, were it read). */
  bytes(canary: string): string | Buffer | Promise<Buffer>;
  /** Run on the first daemon (her data sealed), before the swap: makes her own sealed copy. */
  before?(daemon: AstraDaemon, rig: Rig): Promise<void>;
  /** Her sealed files removed in the swap, relative to the data folder. */
  removeSealed?: readonly string[];
  /** The start is refused with this error (by name); otherwise she starts and names the file. */
  startRefusedWith?: string;
  /** Makes the second daemon read the file now, when it would not at start. */
  trigger?(daemon: AstraDaemon, rig: Rig): Promise<void>;
  /** What she shows of the kind after that: must not hold the canary. */
  seen?(daemon: AstraDaemon, rig: Rig): Promise<unknown>;
}

function holdsCanary(value: unknown, canary: string): boolean {
  const text = Buffer.isBuffer(value) ? value.toString("latin1") : JSON.stringify(value ?? null);
  return text.includes(canary);
}

/** Every sealed file of hers directly in the data folder, opened: none may hold `canary`. */
function expectNotSealedAnywhere(rig: Rig, canary: string, label: string): void {
  const enc = storeOf(rig);
  for (const name of readdirSync(rig.dataDir)) {
    if (!name.endsWith(".enc")) continue;
    let opened: Buffer;
    try {
      opened = enc.readEncryptedSync(name);
    } catch {
      continue; // not one of her data-key envelopes (or damaged): holds nothing of the plant
    }
    expect(holdsCanary(opened, canary), `${label}: ${name} holds the planted text`).toBe(false);
  }
}

/** Runs one row (see `PlainSwapRow`) on `rig`, a data folder of its own. */
export async function runPlainSwap(row: PlainSwapRow, rig: Rig): Promise<void> {
  const first = await boot(rig);
  await row.before?.(first, rig);
  await first.stop();

  for (const name of row.removeSealed ?? []) {
    await rm(join(rig.dataDir, name), { force: true });
  }
  const canary = `PlantedCanary${randomBytes(6).toString("hex")}`;
  const planted = join(rig.dataDir, row.plain);
  await mkdir(dirname(planted), { recursive: true, mode: 0o700 });
  await writeFile(planted, await row.bytes(canary), { mode: 0o600 });
  const plantedBytes = readFileSync(planted);
  expect(holdsCanary(plantedBytes, canary)).toBe(true);

  const second = newDaemon(rig);
  if (row.startRefusedWith) {
    await expect(second.start()).rejects.toMatchObject({ name: row.startRefusedWith });
    await second.stop();
  } else {
    await second.start();
    await row.trigger?.(second, rig);
    if (row.seen) {
      expect(holdsCanary(await row.seen(second, rig), canary), `${row.kind}: shown`).toBe(false);
    }
    expect(second.getLegacyLeftBehind()).toContainEqual({ path: row.plain, why: "not-recognised" });
    await second.stop();
  }

  expect(existsSync(planted), `${row.kind}: the planted file is still there`).toBe(true);
  expect(readFileSync(planted).equals(plantedBytes), `${row.kind}: left as it was`).toBe(true);
  expectNotSealedAnywhere(rig, canary, row.kind);
}
