import type * as NodeFsPromises from "node:fs/promises";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The play log, where there is no store of hers to keep it in, is a file of its own. It was
 * written to a fixed `.tmp` name and renamed over the log: on a busy Windows PC a virus scan held
 * the new file once, the rename was refused (EPERM), and that save was lost; and a link put at
 * the `.tmp` name was written through. It is written as her other durable files are now.
 */

const held = vi.hoisted(() => ({ renames: 0 }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFsPromises>();
  return {
    ...actual,
    // Windows refuses a rename while another program holds the file, for a moment.
    rename: async (...args: Parameters<typeof actual.rename>): Promise<void> => {
      if (held.renames > 0 && String(args[1]).endsWith("play-log.json")) {
        held.renames -= 1;
        throw Object.assign(new Error("EPERM: operation not permitted, rename"), {
          code: "EPERM",
        });
      }
      await actual.rename(...args);
    },
  };
});

const { GameWatch } = await import("../src/core/gameWatch.ts");

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
let dir = "";
let file = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "astra-play-log-"));
  file = join(dir, "play-log.json");
});

afterEach(async () => {
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
  held.renames = 0;
  await rm(dir, { recursive: true, force: true });
});

/** Plays one session of a game and ends it, which saves the log; then waits for the file. */
async function playAndSave(): Promise<{ sessions: unknown[] }> {
  let now = new Date("2026-12-06T10:00:00Z");
  let onCard: string | null = null;
  const games = new GameWatch({
    file,
    look: () => Promise.resolve(onCard),
    now: () => now,
  });
  await games.start();
  for (const [minutes, seen] of [
    [0, "Hades.x86_64"],
    [0.5, "Hades.x86_64"],
    [30, "Hades.x86_64"],
    [0.5, null],
    [0.5, null],
  ] as const) {
    now = new Date(now.getTime() + minutes * 60_000);
    onCard = seen;
    await games.look();
  }
  await games.stop();
  return JSON.parse(await readFile(file, "utf8")) as { sessions: unknown[] };
}

describe("the play log, kept in a file of its own", () => {
  it("is saved though Windows refuses its rename for a moment", async () => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    held.renames = 1;
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const log = await playAndSave();

    // The refused rename was tried again, not given up on: no save was lost along the way.
    expect(held.renames).toBe(0);
    expect(warned.mock.calls.filter(([what]) => String(what).includes("could not save"))).toEqual(
      [],
    );
    expect(log.sessions).toHaveLength(1);
    warned.mockRestore();
  });

  it("is never written through a link at the temporary name it once used", async () => {
    const elsewhere = join(dir, "elsewhere.txt");
    await writeFile(elsewhere, "not hers\n");
    await symlink(elsewhere, `${file}.tmp`);

    const log = await playAndSave();

    expect(log.sessions).toHaveLength(1);
    expect(await readFile(elsewhere, "utf8")).toBe("not hers\n");
  });
});
