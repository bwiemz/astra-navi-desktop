import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { StartupGuard } from "../src/core/safeMode.ts";
import {
  auditDataDir,
  auditDataDirLive,
  base64Cores,
  type AuditOptions,
  type Finding,
  RUN_WINDOW_SECONDS,
  settled,
  textNeedles,
  watchDataDirWrites,
} from "./helpers/zpDataDir.ts";

/**
 * The audit of `helpers/zpDataDir.ts` can fail: each test here plants one thing it must not
 * allow in a data folder that is otherwise clean, and asserts that the audit reports it, under
 * the rule that is meant to catch it. A clean folder reports nothing.
 */

const CANARY = "CanaryZpSelfTestNilgai";

let dataDir = "";
let root = "";
let key = Buffer.alloc(0);
let enc: EncryptedStore;
let options: AuditOptions;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "astra-zp-audit-"));
  dataDir = join(root, "data");
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  key = randomBytes(32);
  enc = new EncryptedStore({ dataDir, key });
  // A clean folder: one of her sealed files.
  await enc.writeEncrypted("config.enc", JSON.stringify({ userAddress: CANARY }));
  options = { dataKeys: [key], needles: textNeedles([CANARY]) };
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A string of `bytes` random bytes, as base64. */
const b64 = (bytes: number): string => randomBytes(bytes).toString("base64");

/** An envelope with the right fields and sizes whose ciphertext is `ciphertext`. */
function envelopeAround(ciphertext: Buffer, context?: string): string {
  return JSON.stringify({
    version: 1,
    alg: "aes-256-gcm",
    kdf: "hkdf",
    salt: b64(32),
    iv: b64(12),
    tag: b64(16),
    ciphertext: ciphertext.toString("base64"),
    ...(context === undefined ? {} : { context }),
  });
}

async function plant(rel: string, bytes: string | Buffer): Promise<void> {
  await mkdir(join(dataDir, rel, ".."), { recursive: true, mode: 0o700 });
  await writeFile(join(dataDir, rel), bytes, { mode: 0o600 });
}

/** The findings of `rule` at `rel`, by their detail. */
function detailsOf(found: readonly Finding[], rel: string, rule: Finding["rule"]): string[] {
  return found.filter((f) => f.rel === rel && f.rule === rule).map((f) => f.detail);
}

describe("the data folder audit reports what it must not allow", () => {
  it("reports nothing on a clean folder", async () => {
    expect(await auditDataDir(dataDir, options)).toEqual([]);
  });

  it("an envelope-shaped file whose ciphertext is base64 of readable text", async () => {
    await plant("memory.enc", envelopeAround(Buffer.from(`{"note":"${CANARY}"}`), "memory.enc"));
    const found = await auditDataDir(dataDir, options);
    expect(detailsOf(found, "memory.enc", "does-not-open")).toEqual([
      "does not open with the test's keys as memory.enc",
    ]);
    // Readable through base64 as well: the canary rule finds it without opening anything.
    expect(detailsOf(found, "memory.enc", "canary")).toContain(`${CANARY} (base64@0)`);
  });

  it("an envelope that opens, with readable text in its context", async () => {
    const sealed = enc.seal("fine", "memory.enc");
    await plant("memory.enc", JSON.stringify({ ...sealed, context: `memory.enc ${CANARY}` }));
    // And one sealed under a context of its own choosing, which opens under that context.
    await plant("agenda.enc", JSON.stringify(enc.seal("fine", `agenda:${CANARY}`)));
    const found = await auditDataDir(dataDir, { dataKeys: [key] });
    expect(detailsOf(found, "memory.enc", "context")).toHaveLength(1);
    expect(detailsOf(found, "agenda.enc", "context")).toHaveLength(1);
  });

  it("an empty ciphertext, and a context that is not text", async () => {
    await plant("memory.enc", envelopeAround(Buffer.alloc(0), "memory.enc"));
    const sealed = enc.seal("fine", "agenda.enc");
    await plant("agenda.enc", JSON.stringify({ ...sealed, context: { said: CANARY } }));
    const found = await auditDataDir(dataDir, { dataKeys: [key] });
    expect(detailsOf(found, "memory.enc", "not-sealed")).toEqual(["ciphertext is empty"]);
    expect(detailsOf(found, "agenda.enc", "not-sealed")).toEqual(["context is not text"]);
  });

  it("a file or a sealed file under a name the closed list does not have", async () => {
    await plant("notes.txt", "hello");
    await enc.writeEncrypted("zp-notes.enc", "sealed, but not one of her files");
    const found = await auditDataDir(dataDir, { dataKeys: [key] });
    expect(detailsOf(found, "notes.txt", "unexpected-entry")).toHaveLength(1);
    expect(detailsOf(found, "zp-notes.enc", "unexpected-entry")).toHaveLength(1);
  });

  it("an empty folder, and a folder of a name the closed list does not have", async () => {
    await mkdir(join(dataDir, "snapshots"), { mode: 0o700 });
    await mkdir(join(dataDir, "workspaces", "w1"), { recursive: true, mode: 0o700 });
    const found = await auditDataDir(dataDir, { dataKeys: [key] });
    expect(detailsOf(found, "snapshots", "empty-folder")).toHaveLength(1);
    expect(detailsOf(found, "workspaces", "unexpected-entry")).toHaveLength(1);
    expect(detailsOf(found, "workspaces/w1", "unexpected-entry")).toHaveLength(1);
  });

  it("a readable file under models/", async () => {
    await plant("models/zp-model.gguf", "GGUF and some bytes");
    const found = await auditDataDir(dataDir, { dataKeys: [key] });
    expect(detailsOf(found, "models/zp-model.gguf", "public-folder")).toHaveLength(1);
    // An empty public folder is allowed: it is what a download leaves before it starts.
    await rm(join(dataDir, "models", "zp-model.gguf"));
    expect(await auditDataDir(dataDir, { dataKeys: [key] })).toEqual([]);
  });

  it("free text in startup-state.json, and a key it does not have", async () => {
    await plant(
      "startup-state.json",
      JSON.stringify({
        consecutiveCrashes: 0,
        safeMode: true,
        manualReason: "Asked for after the user's game crashed",
        note: 1,
        // A key named like what every object has is a key like any other.
        constructor: 1,
      }),
    );
    const found = await auditDataDir(dataDir, { dataKeys: [key] });
    expect(detailsOf(found, "startup-state.json", "readable-field")).toEqual([
      '.manualReason: is "Asked for after the user\'s game crashed", which is free text or not one of the values allowed here',
      ".note: a key that is not allowed here",
      ".constructor: a key that is not allowed here",
    ]);
  });

  it("a canary in base64 at the second and the third alignment", async () => {
    // Only the alignment it starts at gives the canary away: each is found by its own needle.
    const at = (alignment: number): Buffer =>
      Buffer.concat([randomBytes(alignment), Buffer.from(CANARY), randomBytes(5)]);
    await plant("memory.enc", envelopeAround(at(1), "memory.enc"));
    await plant("agenda.enc", envelopeAround(at(2), "agenda.enc"));
    const cores = base64Cores(Buffer.from(CANARY));
    expect(at(1).toString("base64")).not.toContain(cores[0]);
    const found = await auditDataDir(dataDir, options);
    expect(detailsOf(found, "memory.enc", "canary")).toEqual([`${CANARY} (base64@1)`]);
    expect(detailsOf(found, "agenda.enc", "canary")).toEqual([`${CANARY} (base64@2)`]);
  });

  it("a canary in a folder name", async () => {
    await mkdir(join(dataDir, "quarantined-locked", `q-${CANARY}`), {
      recursive: true,
      mode: 0o700,
    });
    const inside = join(dataDir, "quarantined-locked", `q-${CANARY}`);
    await new EncryptedStore({ dataDir: inside, key }).writeEncrypted("memory.enc", "fine");
    const found = await auditDataDir(dataDir, options);
    expect(detailsOf(found, `quarantined-locked/q-${CANARY}`, "canary-in-name")).toEqual([CANARY]);
  });

  it("a clock time in epoch seconds in a file name the closed list would allow", async () => {
    // What a mission step printed is named by the step's number: a time is not one.
    const seconds = String(Math.floor(Date.now() / 1000));
    expect(Number(seconds)).toBeGreaterThanOrEqual(RUN_WINDOW_SECONDS.from);
    const named = `mission-artifact.m-c0ffee.step-${seconds}-try-1.txt.enc`;
    await enc.writeEncrypted(named, "what the step printed");
    await enc.writeEncrypted("mission-artifact.m-c0ffee.step-2-try-1.txt.enc", "and the next");
    // A closed segment of her record of replies is numbered from one, in ten digits.
    await enc.writeEncrypted("traces-0000000001.enc", "a segment");
    await enc.writeEncrypted(`traces-${seconds}.enc`, "a segment");
    const found = await auditDataDir(dataDir, options);
    // A name not on the list is not taken for sealed, so the time in its envelope's readable
    // context (its name) is found as well.
    expect(found).toEqual([
      { rel: named, rule: "clock-time-in-name", detail: seconds },
      { rel: `traces-${seconds}.enc`, rule: "clock-time-in-name", detail: seconds },
      { rel: `traces-${seconds}.enc`, rule: "unexpected-entry", detail: expect.any(String) },
      { rel: `traces-${seconds}.enc`, rule: "clock-time", detail: seconds },
    ]);
  });

  it("takes no run of digits in a random hex name for a time", async () => {
    // Thirteen digits that look like milliseconds, inside the random hex of a name.
    await enc.writeEncrypted("workflow-a1793611872123bc.enc", "a workflow");
    expect(await auditDataDir(dataDir, options)).toEqual([]);
  });

  it("a clock time in epoch seconds in a readable file", async () => {
    const seconds = Math.floor(Date.now() / 1000);
    await plant("key-upgrade.lock", JSON.stringify({ pid: seconds, token: "0".repeat(32) }));
    const found = await auditDataDir(dataDir, options);
    expect(detailsOf(found, "key-upgrade.lock", "clock-time")).toEqual([String(seconds)]);
  });

  it("a real table of her.db named like an FTS5 shadow table, holding plain text", async () => {
    const db = new DatabaseSync(join(dataDir, "her.db"));
    // Made as FTS5 makes it, but by hand, with no FTS5 table beside it.
    db.exec("CREATE TABLE 'episode_words_data'(id INTEGER PRIMARY KEY, block BLOB)");
    db.prepare("INSERT INTO episode_words_data (id, block) VALUES (?, ?)").run(
      10,
      Buffer.from(`the user said ${CANARY}`),
    );
    db.close();
    const found = await auditDataDir(dataDir, { dataKeys: [key] });
    expect(detailsOf(found, "her.db", "database")).toEqual([
      "episode_words_data: a table named as FTS5's own, beside no FTS5 table",
    ]);
  });

  it("a word in an FTS5 index, and a table made otherwise than FTS5 makes it", async () => {
    const db = new DatabaseSync(join(dataDir, "her.db"));
    db.exec(
      `CREATE VIRTUAL TABLE turn_words USING fts5( words, tokenize = "unicode61 remove_diacritics 0" )`,
    );
    db.prepare("INSERT INTO turn_words (words) VALUES (?)").run(`bt_${"a".repeat(24)} kestrel`);
    db.close();
    const found = await auditDataDir(dataDir, { dataKeys: [key] });
    expect(detailsOf(found, "her.db", "database")).toEqual([
      "turn_words.words: is not blinded tokens (bt_aaaaaaaaaaaaaaaaaaaaaaaa kestrel)",
      "turn_words_content.c0: is not blinded tokens (bt_aaaaaaaaaaaaaaaaaaaaaaaa kestrel)",
      'turn_words: its index holds the term "kestrel"',
    ]);
  });

  it("a file kept aside as not opening that holds bytes the test did not plant", async () => {
    await plant("memory.enc.unopened-0123456789abcdef", "what she wrote");
    await plant("zp-notes.enc.unopened-0123456789abcdef", "planted");
    const found = await auditDataDir(dataDir, {
      dataKeys: [key],
      planted: [Buffer.from("planted")],
    });
    expect(detailsOf(found, "memory.enc.unopened-0123456789abcdef", "not-planted")).toHaveLength(1);
    // Only a file of hers is kept aside so: another name is not on the list at all.
    expect(
      detailsOf(found, "zp-notes.enc.unopened-0123456789abcdef", "unexpected-entry"),
    ).toHaveLength(1);
  });
});

describe("the write watch judges each file the moment it is written", () => {
  it("sees a readable file that is gone again before any reading, through the calls the product makes", async () => {
    const watch = watchDataDirWrites(dataDir, () => options);
    try {
      // Written and removed by the test, by name and by descriptor.
      await writeFile(join(dataDir, "brief.txt"), `${CANARY} for a moment`);
      await unlink(join(dataDir, "brief.txt"));
      const { openSync, closeSync, writeSync } = await import("node:fs");
      const fd = openSync(join(dataDir, "brief-fd.txt"), "w");
      writeSync(fd, "by descriptor");
      closeSync(fd);
      await unlink(join(dataDir, "brief-fd.txt"));
      writeFileSync(join(dataDir, "brief-sync.txt"), "synchronously");
      await unlink(join(dataDir, "brief-sync.txt"));
      // A temporary file renamed into place: judged as what it becomes.
      await writeFile(join(dataDir, "memory.enc.0123456789abcdef.tmp"), "not sealed");
      await rename(join(dataDir, "memory.enc.0123456789abcdef.tmp"), join(dataDir, "memory.enc"));
      await unlink(join(dataDir, "memory.enc"));
      // The product writing startup-state.json through its own imports of node:fs.
      await new StartupGuard(dataDir).requestSafeModeNextBoot("Asked for by a self-test");
      await settled(watch);
    } finally {
      watch.stop();
    }
    const found = watch.findings();
    expect(detailsOf(found, "brief.txt", "unexpected-entry")).toHaveLength(1);
    expect(detailsOf(found, "brief.txt", "canary")).toEqual([CANARY]);
    expect(detailsOf(found, "brief-fd.txt", "unexpected-entry")).toHaveLength(1);
    expect(detailsOf(found, "brief-sync.txt", "unexpected-entry")).toHaveLength(1);
    expect(detailsOf(found, "memory.enc.0123456789abcdef.tmp", "not-sealed")).toEqual(["not JSON"]);
    expect(detailsOf(found, "memory.enc", "not-sealed")).toEqual(["not JSON"]);
    expect(
      found.some(
        (f) =>
          /^startup-state\.json(?:\.\d+\.[0-9a-f-]{36}\.tmp)?$/.test(f.rel) &&
          f.rule === "readable-field",
      ),
    ).toBe(true);
    // None of it is there any longer for a reading of the whole folder to find.
    expect(
      (await auditDataDir(dataDir, options)).filter((f) => f.rel !== "startup-state.json"),
    ).toEqual([]);
  });

  it("leaves the product's own node:fs as it was once stopped", async () => {
    const watch = watchDataDirWrites(dataDir, () => options);
    watch.stop();
    await writeFile(join(dataDir, "after.txt"), "not watched");
    await settled(watch);
    expect(watch.findings()).toEqual([]);
  });

  it("drops a temporary file a live reading saw half-written once it is renamed into place", async () => {
    await writeFile(join(dataDir, "agenda.enc.0123456789abcdef.tmp"), "{");
    const reading = auditDataDirLive(dataDir, options);
    await new Promise((resolveWait) => setTimeout(resolveWait, 5));
    await rename(join(dataDir, "agenda.enc.0123456789abcdef.tmp"), join(dataDir, "agenda.enc"));
    // What it became is judged, and is judged as what it is.
    const found = await reading;
    expect(found.filter((f) => f.rel.endsWith(".tmp"))).toEqual([]);
    expect(detailsOf(await auditDataDir(dataDir, options), "agenda.enc", "not-sealed")).toEqual([
      "not JSON",
    ]);
  });
});
