import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { noteRestoredPlainFiles } from "../src/core/sealedSince.ts";
import type { TracedCall, TurnTrace } from "../src/core/trace.ts";
import type { PreferencePair, SftExample } from "../src/core/trainingExport.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

/**
 * `npm run export-pairs -- --traces` reads her records of replies, which the daemon now keeps
 * sealed in her data folder. Driven as the user runs it: the script in a child process, against
 * a folder a passphrase-mode daemon wrote, with the passphrase in ASTRA_NAVI_PASSPHRASE.
 */
const run = promisify(execFile);
const ROOT = resolve(import.meta.dirname, "..");
const SCRIPT = join(ROOT, "scripts", "export-pairs.ts");
const PASSPHRASE = "export-pairs-passphrase";
const ASKED = "CanaryExportAskedHeron";
const ANSWERED = "CanaryExportAnsweredIbis";
const CORRECTED = "CanaryExportCorrectedEgret";

const tempDirs: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function call(overrides: Partial<TracedCall> = {}): TracedCall {
  return {
    tool: "check_notes",
    input: JSON.stringify({ query: "heron" }),
    outcome: "done",
    result: "the heron note",
    asked: false,
    ms: 12,
    ...overrides,
  };
}

function trace(overrides: Partial<TurnTrace> = {}): TurnTrace {
  return {
    at: "2026-12-04T12:00:00.000Z",
    kind: "user",
    said: ASKED,
    spoken: false,
    brain: "Standard (9B)",
    offered: ["check_notes"],
    calls: [call()],
    reply: ANSWERED,
    checks: [],
    withheld: false,
    ms: { whole: 55, firstWord: 20, llm: 45, tools: 10 },
    tokens: { read: 120, written: 18, held: 138, prompt: 120 },
    ...overrides,
  };
}

/** A teacher turn that went right, and a small-brain claim she had to take back and redo. */
const TURNS: readonly TurnTrace[] = [
  trace(),
  trace({
    brain: "Small (4B)",
    said: "Did I get mail?",
    reply: "Yes, one email.",
    offered: ["check_mail"],
    calls: [],
    checks: [{ found: "claimed", did: "again" }],
  }),
  trace({
    kind: "again",
    brain: "Small (4B)",
    said: "Did I get mail?",
    reply: CORRECTED,
    offered: ["check_mail"],
    calls: [call({ tool: "check_mail", input: "{}", result: "0 emails" })],
  }),
];

/** Her data folder as a passphrase-mode daemon leaves it, holding `TURNS`. */
async function folderWithSealedRecords(): Promise<string> {
  const dataDir = await makeTempDir("astra-export-data-");
  const workspace = await makeTempDir("astra-export-ws-");
  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: workspace,
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: PASSPHRASE,
  });
  await daemon.start();
  try {
    for (const turn of TURNS) {
      daemon.getTraceFile().append(turn);
      daemon.getTrainingSink().record(turn);
    }
    await daemon.getTraceFile().whenWritten();
    await daemon.getTrainingSink().whenWritten();
  } finally {
    await daemon.stop();
  }
  return dataDir;
}

/** Runs the script as `npm run export-pairs` would, away from any real data folder or keyring. */
async function exportPairs(
  args: readonly string[],
  passphrase: string,
): Promise<{ code: number; stderr: string }> {
  const home = await makeTempDir("astra-export-home-");
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, XDG_DATA_HOME: home };
  delete env["ASTRA_NAVI_DATA_DIR"];
  delete env["AI_CHAN_DATA_DIR"];
  // Always a passphrase, so the OS keyring is never asked.
  env["ASTRA_NAVI_PASSPHRASE"] = passphrase;
  try {
    const { stderr } = await run(process.execPath, [SCRIPT, ...args], { cwd: ROOT, env });
    return { code: 0, stderr };
  } catch (error) {
    const failed = error as { code?: number; stderr?: string };
    return { code: failed.code ?? -1, stderr: failed.stderr ?? "" };
  }
}

function jsonl<T>(text: string): T[] {
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as T);
}

/** Every file in the folder with its bytes, to show the export changed nothing there. */
async function snapshot(dir: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isFile()) {
      files.set(entry.name, (await readFile(join(dir, entry.name))).toString("base64"));
    }
  }
  return files;
}

describe("export-pairs --traces with her sealed records", () => {
  it("reads the records and her own examples the daemon sealed, and changes nothing there", async () => {
    const dataDir = await folderWithSealedRecords();
    const names = await readdir(dataDir);
    expect(names).toContain("traces.enc");
    expect(names).not.toContain("traces.jsonl");
    expect(names).not.toContain("training-sft.jsonl");
    const before = await snapshot(dataDir);
    const out = await makeTempDir("astra-export-out-");

    // The traces.jsonl path the usage line has always shown, though only sealed copies exist.
    const sftOut = join(out, "sft.jsonl");
    const byFile = await exportPairs(
      ["--traces", join(dataDir, "traces.jsonl"), "--format", "sft", "--out", sftOut],
      PASSPHRASE,
    );
    expect(byFile.stderr).toContain("SFT examples");
    expect(byFile.code).toBe(0);
    const fromTraces = jsonl<SftExample>(await readFile(sftOut, "utf8"));
    expect(fromTraces.some((item) => item.text.includes(ANSWERED))).toBe(true);
    expect(fromTraces.some((item) => item.text.includes(CORRECTED))).toBe(true);

    // The folder itself, with the examples she set aside while the records were kept.
    const pairsOut = join(out, "pairs.jsonl");
    const liveSftOut = join(out, "live-sft.jsonl");
    const rawOut = join(out, "raw.jsonl");
    const byFolder = await exportPairs(
      [
        "--live",
        dataDir,
        "--traces",
        dataDir,
        "--pairs-out",
        pairsOut,
        "--sft-out",
        liveSftOut,
        "--out",
        rawOut,
      ],
      PASSPHRASE,
    );
    expect(byFolder.code).toBe(0);
    const pairs = jsonl<PreferencePair>(await readFile(pairsOut, "utf8"));
    // One pair from the records, the same one again as she set it aside live.
    expect(pairs.map((pair) => pair.from).sort()).toEqual([dataDir, "live:claims"].sort());
    expect(pairs.every((pair) => pair.rejected_hallucinated_reply === "Yes, one email.")).toBe(
      true,
    );
    const liveSft = jsonl<SftExample>(await readFile(liveSftOut, "utf8"));
    expect(liveSft.map((item) => item.meta?.from)).toEqual(
      expect.arrayContaining(["live:claims", "live:distill"]),
    );
    const raw = await readFile(rawOut, "utf8");
    expect(raw).toContain(ASKED);
    expect(raw).toContain(CORRECTED);

    expect(await snapshot(dataDir)).toEqual(before);
  }, 60_000);

  it("only reads: a plain copy an older version left beside the sealed records is read where it is, when it is hers", async () => {
    const dataDir = await folderWithSealedRecords();
    // Written by an older version since her records were sealed (after a downgrade): not hers.
    const older = trace({ said: "CanaryExportOlderPlainOtter", reply: ANSWERED });
    const olderBytes = Buffer.from(`${JSON.stringify(older)}\n`);
    await writeFile(join(dataDir, "traces.jsonl"), olderBytes, { mode: 0o600 });
    const before = await snapshot(dataDir);
    const out = await makeTempDir("astra-export-out-");

    const rawOut = join(out, "raw.jsonl");
    const refused = await exportPairs(["--traces", dataDir, "--out", rawOut], PASSPHRASE);
    expect(refused.code).toBe(0);
    expect(await readFile(rawOut, "utf8")).not.toContain("CanaryExportOlderPlainOtter");
    expect(await snapshot(dataDir)).toEqual(before);

    // Left when her data was first sealed (noted as hers then), and not yet sealed by her next
    // start: read where it is.
    noteRestoredPlainFiles(new EncryptedStore({ dataDir, passphrase: PASSPHRASE }), [
      { name: "traces.jsonl", bytes: olderBytes },
    ]);
    const noted = await snapshot(dataDir);
    const result = await exportPairs(["--traces", dataDir, "--out", rawOut], PASSPHRASE);
    expect(result.code).toBe(0);
    const raw = await readFile(rawOut, "utf8");
    expect(raw).toContain("CanaryExportOlderPlainOtter");
    expect(raw).toContain(ASKED);
    // Nothing sealed, numbered or deleted: a daemon running beside it numbers its own segments.
    expect(await snapshot(dataDir)).toEqual(noted);
  }, 60_000);

  it("refuses with a plain message when the passphrase is wrong, and writes nothing", async () => {
    const dataDir = await folderWithSealedRecords();
    const out = await makeTempDir("astra-export-out-");
    const sftOut = join(out, "sft.jsonl");
    const result = await exportPairs(
      ["--traces", dataDir, "--format", "sft", "--out", sftOut],
      "not-her-passphrase",
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Her sealed records in");
    expect(result.stderr).toContain("could not be opened");
    expect(await readdir(out)).toEqual([]);
  }, 60_000);

  it("refuses to write the readable examples into her data folder, and writes none of the files asked for", async () => {
    const dataDir = await folderWithSealedRecords();
    const before = await snapshot(dataDir);
    const out = await makeTempDir("astra-export-out-");

    // Named by --live, by --traces as a folder, and by --traces as the records file in it.
    const attempts: string[][] = [
      ["--live", dataDir, "--format", "sft", "--out", join(dataDir, "sft.jsonl")],
      ["--traces", dataDir, "--out", join(dataDir, "exports", "raw.jsonl")],
      ["--traces", join(dataDir, "traces.jsonl"), "--out", join(dataDir, "raw.jsonl")],
      // One of several outputs inside it: the one outside is not written either.
      [
        "--live",
        dataDir,
        "--pairs-out",
        join(out, "pairs.jsonl"),
        "--sft-out",
        join(dataDir, "sft.jsonl"),
      ],
    ];
    for (const args of attempts) {
      const result = await exportPairs(args, PASSPHRASE);
      expect(result.code, args.join(" ")).not.toBe(0);
      expect(result.stderr).toMatch(/inside Astra Navi's data folder/);
    }
    expect(await snapshot(dataDir)).toEqual(before);
    const names = await readdir(dataDir);
    for (const name of ["sft.jsonl", "raw.jsonl", "exports"]) expect(names).not.toContain(name);
    expect(await readdir(out)).toEqual([]);
  }, 120_000);

  it("still reads a plain file of records outside her data folder, and an older plain folder", async () => {
    const elsewhere = await makeTempDir("astra-export-copy-");
    const copy = join(elsewhere, "copied-records.jsonl");
    await writeFile(copy, `${TURNS.map((turn) => JSON.stringify(turn)).join("\n")}\nnot json\n`);
    const older = await makeTempDir("astra-export-older-");
    await writeFile(join(older, "traces.jsonl"), `${JSON.stringify(TURNS[0])}\n`);
    const beforeOlder = await snapshot(older);
    const out = await makeTempDir("astra-export-out-");

    const rawOut = join(out, "raw.jsonl");
    const result = await exportPairs(["--traces", copy, "--out", rawOut], PASSPHRASE);
    expect(result.code).toBe(0);
    const raw = await readFile(rawOut, "utf8");
    expect(raw).toContain(ASKED);
    expect(raw).toContain(CORRECTED);

    // A folder an older version kept in plain text is read as it is, with no key and no sealing.
    const olderOut = join(out, "older.jsonl");
    const fromOlder = await exportPairs(["--traces", older, "--out", olderOut], PASSPHRASE);
    expect(fromOlder.code).toBe(0);
    expect(await readFile(olderOut, "utf8")).toContain(ASKED);
    expect(await snapshot(older)).toEqual(beforeOlder);
  }, 60_000);
});
