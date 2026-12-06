import { spawn, type ChildProcess } from "node:child_process";
import { cp, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { KEY_SLOTS_FILE, PAUSE_AT_ENV } from "../src/core/encryptedStore.ts";
import { recoverEncryptedStoreAccess } from "../src/core/keyRecovery.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { fileKeyring } from "./helpers/fileKeyring.ts";

/**
 * One key change at a time. Two of her programs can meet on one data folder: the app and her
 * background service, or either and an `astra` command. A start that finds a key change under
 * way (its journal in the key slots) must wait for the program making it rather than finish it
 * alongside, and a second key change while one runs is refused at once, with nothing changed.
 *
 * Each program is a process of its own (`helpers/keyChangeCrashHost.ts`). The one making the
 * change is held, by the product's own pause point, just after it wrote its journal: the
 * moment another program would find it.
 */

const HOST = fileURLToPath(new URL("./helpers/keyChangeCrashHost.ts", import.meta.url));
const FACTS = ["Lock canary one", "Lock canary two"];

const dirs: string[] = [];
const daemons: AstraDaemon[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill("SIGKILL");
  for (const daemon of daemons.splice(0)) await daemon.stop().catch(() => undefined);
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

interface Host {
  child: ChildProcess;
  /** Resolves with the first line of output that `match` accepts. */
  line(match: (value: Record<string, unknown>) => boolean): Promise<Record<string, unknown>>;
  /** Resolves when it has exited: its exit code and its last line of output. */
  exited: Promise<{ code: number | null; last: Record<string, unknown> }>;
  /** Whether it has exited yet. */
  hasExited(): boolean;
}

function startHost(
  mode: "rotate-keyring" | "finish",
  dataDir: string,
  keystore: string,
  pauseAt?: string,
): Host {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env["ASTRA_NAVI_PASSPHRASE"];
  if (pauseAt) env[PAUSE_AT_ENV] = pauseAt;
  const child = spawn(process.execPath, [HOST, mode, dataDir, keystore], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.push(child);
  const lines: Record<string, unknown>[] = [];
  const waiting: {
    match: (v: Record<string, unknown>) => boolean;
    resolve: (v: Record<string, unknown>) => void;
  }[] = [];
  let buffered = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    buffered += chunk.toString("utf8");
    let newline = buffered.indexOf("\n");
    while (newline >= 0) {
      const text = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      newline = buffered.indexOf("\n");
      let value: Record<string, unknown>;
      try {
        value = JSON.parse(text) as Record<string, unknown>;
      } catch {
        continue;
      }
      lines.push(value);
      for (const wait of waiting.splice(0)) {
        if (wait.match(value)) wait.resolve(value);
        else waiting.push(wait);
      }
    }
  });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
  let done = false;
  const exited = new Promise<{ code: number | null; last: Record<string, unknown> }>((resolve) => {
    child.on("exit", (code) => {
      done = true;
      resolve({ code, last: lines.at(-1) ?? { stderr } });
    });
  });
  return {
    child,
    line: (match) =>
      new Promise((resolve, reject) => {
        const seen = lines.find(match);
        if (seen) return resolve(seen);
        waiting.push({ match, resolve });
        void exited.then(({ last }) =>
          reject(new Error(`exited before the line was seen: ${JSON.stringify(last)}`)),
        );
      }),
    exited,
    hasExited: () => done,
  };
}

/** Keyring-held data with notes in her.db and in memory.enc. */
async function keyringData(): Promise<{ dataDir: string; workspace: string; keystore: string }> {
  delete process.env["ASTRA_NAVI_PASSPHRASE"];
  const dataDir = await tempDir("astra-keylock-data-");
  const workspace = await tempDir("astra-keylock-ws-");
  const keystore = await tempDir("astra-keylock-keystore-");
  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: workspace,
    startIpcServer: false,
    skipBackgroundTimers: true,
    ...fileKeyring(keystore),
  });
  daemons.push(daemon);
  await daemon.start();
  for (const text of FACTS) await daemon.getMemoryStore()?.save({ kind: "fact", text });
  await daemon.stop();
  return { dataDir, workspace, keystore };
}

/** Her notes after a start with the keyring. */
async function notesByKeyring(
  dataDir: string,
  workspace: string,
  keystore: string,
): Promise<string[]> {
  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: workspace,
    startIpcServer: false,
    skipBackgroundTimers: true,
    ...fileKeyring(keystore),
  });
  daemons.push(daemon);
  await daemon.start();
  const notes = (daemon.getMemoryStore()?.all() ?? []).map((m) => m.text);
  await daemon.stop();
  return notes;
}

/** Whether `recoveryKey` opens a copy of the folder on a computer that has never seen it. */
async function opensWithRecoveryKey(dataDir: string, recoveryKey: string): Promise<boolean> {
  const copy = join(await tempDir("astra-keylock-copy-"), "data");
  await cp(dataDir, copy, { recursive: true });
  try {
    const recovered = await recoverEncryptedStoreAccess({
      dataDir: copy,
      recoveryKey,
      ...fileKeyring(await tempDir("astra-keylock-copy-ks-")),
    });
    recovered.store.verifyKeyAccess();
    return true;
  } catch {
    return false;
  }
}

async function snapshot(dir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const name of (await readdir(dir)).sort()) {
    try {
      out.set(name, (await readFile(join(dir, name))).toString("base64"));
    } catch {
      out.set(name, "<folder>");
    }
  }
  return out;
}

const settle = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("one key change at a time", () => {
  it("a start that finds a key change under way waits for it, and every key opens the data after", async () => {
    const { dataDir, workspace, keystore } = await keyringData();
    const changing = startHost("rotate-keyring", dataDir, keystore, "key-change:after-journal");
    await changing.line((v) => v["paused"] === "key-change:after-journal");

    // A start in another process, in that moment.
    const starting = startHost("finish", dataDir, keystore);
    await settle(1500);
    expect(starting.hasExited(), "the start finished a key change another program was making").toBe(
      false,
    );

    changing.child.stdin?.write("go\n");
    const changed = await changing.exited;
    expect(changed.code).toBe(0);
    const started = await starting.exited;
    expect(started.code).toBe(0);
    expect(started.last["finished"]).toBe(false);

    // One change, done once: the keyring and the recovery key it ended with open everything.
    const slots = JSON.parse(await readFile(join(dataDir, KEY_SLOTS_FILE), "utf8")) as Record<
      string,
      unknown
    >;
    expect(slots["keyChange"]).toBeUndefined();
    expect(await notesByKeyring(dataDir, workspace, keystore)).toEqual(
      expect.arrayContaining(FACTS),
    );
    for (const shown of [changed.last["recoveryKey"], started.last["recoveryKey"]]) {
      if (typeof shown === "string") expect(await opensWithRecoveryKey(dataDir, shown)).toBe(true);
    }
  }, 60_000);

  it("a second key change while one runs is refused at once, and changes nothing", async () => {
    const { dataDir, workspace, keystore } = await keyringData();
    const changing = startHost("rotate-keyring", dataDir, keystore, "key-change:after-journal");
    await changing.line((v) => v["paused"] === "key-change:after-journal");
    const before = await snapshot(dataDir);

    const second = startHost("rotate-keyring", dataDir, keystore);
    const refused = await second.exited;
    expect(refused.code).toBe(1);
    expect(String(refused.last["error"])).toMatch(/changing her key right now/);
    expect(await snapshot(dataDir)).toEqual(before);

    changing.child.stdin?.write("go\n");
    const changed = await changing.exited;
    expect(changed.code).toBe(0);
    expect(await notesByKeyring(dataDir, workspace, keystore)).toEqual(
      expect.arrayContaining(FACTS),
    );
    expect(await opensWithRecoveryKey(dataDir, String(changed.last["recoveryKey"]))).toBe(true);
  }, 60_000);
});
