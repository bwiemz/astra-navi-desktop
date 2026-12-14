import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { EngineHoldStore } from "../src/core/selfRepair/engineHold.ts";
import type { ServerFingerprint } from "../src/core/selfRepair/serverFingerprint.ts";

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() ?? "", { recursive: true, force: true });
});

async function folder(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "repair-engine-hold-"));
  dirs.push(dir);
  return dir;
}

const BIN = "/opt/llama/llama-server";
/** The digest of his brain and engine settings the hold was made under. */
const SETTINGS = "settings-digest-a";

function print(version: string): ServerFingerprint {
  return {
    version,
    files: [{ name: "llama-server", realPath: BIN, size: 15_096, mtimeMs: 1_000 }],
  };
}

/** A reader that says what the server reads as now, and counts how often it was asked. */
function reads(now: ServerFingerprint | null): {
  read: (path: string) => Promise<ServerFingerprint | null>;
  asked: string[];
  set: (next: ServerFingerprint | null) => void;
} {
  let current = now;
  const asked: string[] = [];
  return {
    read: async (path) => {
      asked.push(path);
      return current;
    },
    asked,
    set: (next) => {
      current = next;
    },
  };
}

describe("EngineHoldStore", () => {
  it("holds in memory and remembers it, with the server's fingerprint, for the next start", async () => {
    const dir = await folder();
    const server = reads(print("version: 1"));
    const store = new EngineHoldStore(join(dir, "engine-hold.json"), server.read);
    expect(store.current()).toBeNull();
    const hold = await store.hold(BIN, 5_000, SETTINGS);
    expect(hold).toMatchObject({ since: 5_000, binaryPath: BIN, remembered: true });
    expect(store.current()?.since).toBe(5_000);

    const next = new EngineHoldStore(join(dir, "engine-hold.json"), server.read);
    expect(await next.loadAtStart(BIN, SETTINGS)).toBe("held");
    expect(next.current()).toMatchObject({ since: 5_000, binaryPath: BIN });
  });

  it("sealed, keeps no path or fingerprint in plain text, and holds again from the sealed copy", async () => {
    const dir = await folder();
    const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
    const server = reads(print("version: 1"));
    const store = new EngineHoldStore(join(dir, "engine-hold.json"), server.read);
    store.useEncryptedStore(enc);
    await store.hold(BIN, 5_000, SETTINGS);
    const names = await readdir(dir);
    expect(names).not.toContain("engine-hold.json");
    for (const name of names) {
      const bytes = await readFile(join(dir, name));
      expect(bytes.includes(Buffer.from("llama-server"))).toBe(false);
      expect(bytes.includes(Buffer.from("version: 1"))).toBe(false);
    }

    const next = new EngineHoldStore(join(dir, "engine-hold.json"), server.read);
    next.useEncryptedStore(enc);
    expect(await next.loadAtStart(BIN, SETTINGS)).toBe("held");
  });

  it("at start, a server whose fingerprint changed is tried again, and the hold is forgotten", async () => {
    const dir = await folder();
    const server = reads(print("version: 1"));
    await new EngineHoldStore(join(dir, "engine-hold.json"), server.read).hold(
      BIN,
      5_000,
      SETTINGS,
    );

    server.set(print("version: 2"));
    const next = new EngineHoldStore(join(dir, "engine-hold.json"), server.read);
    expect(await next.loadAtStart(BIN, SETTINGS)).toBe("changed");
    expect(next.current()).toBeNull();
    expect(await readdir(dir)).toEqual([]);
  });

  it("at start, a server it can't read now counts as changed, never as the same (T2)", async () => {
    const dir = await folder();
    const server = reads(print("version: 1"));
    await new EngineHoldStore(join(dir, "engine-hold.json"), server.read).hold(
      BIN,
      5_000,
      SETTINGS,
    );
    server.set(null);
    const next = new EngineHoldStore(join(dir, "engine-hold.json"), server.read);
    expect(await next.loadAtStart(BIN, SETTINGS)).toBe("changed");
    expect(next.current()).toBeNull();
  });

  it("at start, a different server, or none found, is not the one held against", async () => {
    const dir = await folder();
    const server = reads(print("version: 1"));
    await new EngineHoldStore(join(dir, "engine-hold.json"), server.read).hold(
      BIN,
      5_000,
      SETTINGS,
    );
    const other = new EngineHoldStore(join(dir, "engine-hold.json"), server.read);
    expect(await other.loadAtStart("/usr/bin/llama-server", SETTINGS)).toBe("changed");

    await new EngineHoldStore(join(dir, "engine-hold.json"), server.read).hold(
      BIN,
      6_000,
      SETTINGS,
    );
    const none = new EngineHoldStore(join(dir, "engine-hold.json"), server.read);
    expect(await none.loadAtStart(null, SETTINGS)).toBe("changed");
    expect(none.current()).toBeNull();
  });

  it("with no hold kept, is none at start and reads no server", async () => {
    const dir = await folder();
    const server = reads(print("version: 1"));
    const store = new EngineHoldStore(join(dir, "engine-hold.json"), server.read);
    expect(await store.loadAtStart(BIN, SETTINGS)).toBe("none");
    expect(server.asked).toEqual([]);
  });

  it("a server it can't read when the hold begins is held for this run only", async () => {
    const dir = await folder();
    const server = reads(null);
    const store = new EngineHoldStore(join(dir, "engine-hold.json"), server.read);
    const hold = await store.hold(BIN, 5_000, SETTINGS);
    expect(hold.remembered).toBe(false);
    expect(store.current()).not.toBeNull();
    expect(await readdir(dir)).toEqual([]);
    expect(
      await new EngineHoldStore(join(dir, "engine-hold.json"), server.read).loadAtStart(
        BIN,
        SETTINGS,
      ),
    ).toBe("none");
  });

  it("end lets it go, in memory and on disk", async () => {
    const dir = await folder();
    const server = reads(print("version: 1"));
    const store = new EngineHoldStore(join(dir, "engine-hold.json"), server.read);
    await store.hold(BIN, 5_000, SETTINGS);
    await store.end();
    expect(store.current()).toBeNull();
    expect(await readdir(dir)).toEqual([]);
    expect(
      await new EngineHoldStore(join(dir, "engine-hold.json"), server.read).loadAtStart(
        BIN,
        SETTINGS,
      ),
    ).toBe("none");
  });

  it("a kept hold that doesn't read as one is no hold, and is cleared", async () => {
    const dir = await folder();
    const file = join(dir, "engine-hold.json");
    await writeFile(file, JSON.stringify({ since: "yesterday", binaryPath: BIN }));
    const server = reads(print("version: 1"));
    const store = new EngineHoldStore(file, server.read);
    expect(await store.loadAtStart(BIN, SETTINGS)).toBe("none");
    expect(store.current()).toBeNull();
    expect(await readdir(dir)).toEqual([]);

    await writeFile(file, "{ not json");
    expect(await new EngineHoldStore(file, server.read).loadAtStart(BIN, SETTINGS)).toBe("none");
  });

  it("a start under other brain or engine settings forgets the hold, even if the server is the same", async () => {
    const dir = await folder();
    const server = reads(print("version: 1"));
    await new EngineHoldStore(join(dir, "engine-hold.json"), server.read).hold(
      BIN,
      5_000,
      SETTINGS,
    );
    const next = new EngineHoldStore(join(dir, "engine-hold.json"), server.read);
    expect(await next.loadAtStart(BIN, "settings-digest-b")).toBe("changed");
    expect(next.current()).toBeNull();
    expect(await readdir(dir)).toEqual([]);
  });

  it("keeps only a digest of his settings, never the settings", async () => {
    const dir = await folder();
    const file = join(dir, "engine-hold.json");
    await new EngineHoldStore(file, reads(print("version: 1")).read).hold(BIN, 5_000, SETTINGS);
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ settings: SETTINGS });
  });

  it("with no server binary found, holds for this run only and keeps nothing", async () => {
    const dir = await folder();
    const server = reads(print("version: 1"));
    const store = new EngineHoldStore(join(dir, "engine-hold.json"), server.read);
    const hold = await store.hold(null, 5_000, SETTINGS);
    expect(hold).toEqual({ since: 5_000, binaryPath: null, remembered: false });
    expect(server.asked).toEqual([]);
    expect(await readdir(dir)).toEqual([]);
    expect(
      await new EngineHoldStore(join(dir, "engine-hold.json"), server.read).loadAtStart(
        null,
        SETTINGS,
      ),
    ).toBe("none");
  });
});
