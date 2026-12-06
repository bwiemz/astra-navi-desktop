import type * as NodeFsPromises from "node:fs/promises";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Her station's account, where there is no store of hers to seal it in, is a file of its own.
 * It was written to a fixed `.tmp` name and renamed over `account.json` once: on a Windows PC
 * that rename is refused while anything has the file open for reading (a test polling it was
 * enough, a third of the time), and the password raised to today's cost at a sign-in was not
 * kept. And a link put at the `.tmp` name was written through. It is written as her other
 * durable files are now.
 */

const held = vi.hoisted(() => ({ renames: 0 }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFsPromises>();
  return {
    ...actual,
    // Windows refuses a rename over a file another program has open, for a moment.
    rename: async (...args: Parameters<typeof actual.rename>): Promise<void> => {
      if (held.renames > 0 && String(args[1]).endsWith("account.json")) {
        held.renames -= 1;
        throw Object.assign(new Error("EPERM: operation not permitted, rename"), {
          code: "EPERM",
        });
      }
      await actual.rename(...args);
    },
  };
});

const { StationAccount } = await import("../src/core/stationAccount.ts");

const PASSWORD = "correct horse battery";
/** The least cost the account takes, so that these tests do not take a third of a second a try. */
const CHEAP = 1 << 14;
const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
let dir = "";
let file = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "astra-account-saved-"));
  file = join(dir, "account.json");
});

afterEach(async () => {
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
  held.renames = 0;
  await rm(dir, { recursive: true, force: true });
});

describe("her station's account, kept in a file of its own", () => {
  it("is saved though Windows refuses its rename for a moment", async () => {
    const account = new StationAccount({ dir, cost: CHEAP });
    await account.load();
    await account.set("captain", PASSWORD);
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    held.renames = 1;

    await account.set("navigator", PASSWORD);

    // The refused rename was tried again, not given up on.
    expect(held.renames).toBe(0);
    const saved = JSON.parse(await readFile(file, "utf8")) as { username: string };
    expect(saved.username).toBe("navigator");
  });

  it("is never written through a link at the temporary name it once used", async () => {
    const elsewhere = join(dir, "elsewhere.txt");
    await writeFile(elsewhere, "not hers\n");
    await symlink(elsewhere, `${file}.tmp`);

    const account = new StationAccount({ dir, cost: CHEAP });
    await account.load();
    await account.set("captain", PASSWORD);

    expect(await readFile(elsewhere, "utf8")).toBe("not hers\n");
    const again = new StationAccount({ dir, cost: CHEAP });
    await again.load();
    expect(again.username).toBe("captain");
  });
});
