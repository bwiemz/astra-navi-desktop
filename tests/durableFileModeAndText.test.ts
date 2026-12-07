import type * as NodeFs from "node:fs";
import type * as NodeFsPromises from "node:fs/promises";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { plantDecoyLink } from "./helpers/decoyLink.ts";
import { refuseRenamesOnto, renameRefusals, stopRefusingRenames } from "./helpers/refusedRename.ts";

/**
 * Her durable writer, as her plain files use it: text as UTF-8, a mode other than 0600 where a
 * file is meant for others to read (a certificate), and a rename Windows refuses for a moment,
 * waited out, whether she waits for the save or not.
 */

vi.mock("node:fs/promises", async (importOriginal) => {
  const { withRefusedRenames } = await import("./helpers/refusedRename.ts");
  return withRefusedRenames(await importOriginal<typeof NodeFsPromises>());
});
vi.mock("node:fs", async (importOriginal) => {
  const { withRefusedRenamesSync } = await import("./helpers/refusedRename.ts");
  return withRefusedRenamesSync(await importOriginal<typeof NodeFs>());
});

const { removeSaveLeftovers, writeFileDurably, writeFileDurablySync, writeFileReplacing } =
  await import("../src/core/durableFile.ts");

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "astra-durable-mode-"));
});

afterEach(async () => {
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
  stopRefusingRenames();
  await rm(dir, { recursive: true, force: true });
});

const onWindows = (): void => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
};

describe("her durable writer", () => {
  it("writes text as UTF-8, owner-only unless asked otherwise", async () => {
    const file = join(dir, "notes.json");
    await writeFileDurably(file, '{"name":"Zoë"}\n');
    expect(await readFile(file, "utf8")).toBe('{"name":"Zoë"}\n');
    const cert = join(dir, "station.crt");
    writeFileDurablySync(cert, "-----BEGIN CERTIFICATE-----\n", 0o644);
    expect(await readFile(cert, "utf8")).toBe("-----BEGIN CERTIFICATE-----\n");
    if (process.platform !== "win32") {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect((await stat(cert)).mode & 0o777).toBe(0o644);
    }
  });

  it.each([
    ["waiting for the save", (file: string) => writeFileDurably(file, "saved\n")],
    ["not waiting for it", async (file: string) => writeFileDurablySync(file, "saved\n")],
    ["not flushing it", (file: string) => writeFileReplacing(file, "saved\n")],
  ])("waits out a rename Windows refuses for a moment, %s", async (_, save) => {
    const file = join(dir, "plan.json");
    onWindows();
    refuseRenamesOnto(/plan\.json$/, 2);
    await save(file);
    expect(renameRefusals()).toEqual({ left: 0, refused: 2 });
    expect(await readFile(file, "utf8")).toBe("saved\n");
  });

  it.each([
    ["flushed", (file: string) => writeFileDurably(file, "saved\n")],
    ["not flushed", (file: string) => writeFileReplacing(file, "saved\n")],
  ])(
    "replaces a link at the target's name, leaving what it led to as it was, %s",
    async (_, save) => {
      const file = join(dir, "plan.json");
      const { untouched } = await plantDecoyLink(file, dir);
      await save(file);
      expect(await untouched()).toBe(true);
      expect(await readFile(file, "utf8")).toBe("saved\n");
      if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
    },
  );

  it("removes only a cut-short save's leftovers, and only files", async () => {
    const file = join(dir, "notes.json");
    await writeFile(file, "{}\n");
    for (const name of ["0123456789abcdef.tmp", "tmp", "89abcdef.tmp", "kept.tmp", "0123.tmp"]) {
      await writeFile(`${file}.${name}`, "a copy\n");
    }
    await writeFile(join(dir, "other.json.0123456789abcdef.tmp"), "not this file's\n");
    await mkdir(`${file}.fedcba9876543210.tmp`);
    const { untouched } = await plantDecoyLink(`${file}.76543210.tmp`, dir);

    await removeSaveLeftovers(file);

    const left = (await readdir(dir)).filter((name) => !name.startsWith("decoy-")).sort();
    expect(left).toEqual([
      "notes.json",
      "notes.json.0123.tmp",
      "notes.json.76543210.tmp",
      "notes.json.fedcba9876543210.tmp",
      "notes.json.kept.tmp",
      "other.json.0123456789abcdef.tmp",
    ]);
    expect(await untouched()).toBe(true);
  });
});
