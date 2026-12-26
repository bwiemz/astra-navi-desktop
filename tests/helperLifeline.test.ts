import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { processIsAlive } from "../src/core/cryptoPrimitives.ts";
import { endLeftHelpers, startWatcher } from "../src/core/helperLifeline.ts";
import { BRAIN_MODELS } from "../src/core/models.ts";
import { recordPinVerified } from "../src/core/pinnedDigest.ts";
import { processProgram, processStartStamp } from "../src/core/processStamp.ts";
import { testLimit } from "./helpers/testLimit.ts";
import { waitFor } from "./helpers/waitFor.ts";

/**
 * Real processes: a stand-in app that is killed by force, and stand-ins for the programs that work
 * for it. On Windows the system itself ends those with the app (a job of libuv's), and there is
 * neither `ps` nor `/bin/sh` to look with.
 */
const POSIX = process.platform !== "win32" && existsSync("/bin/ps");

const src = (file: string): string => JSON.stringify(new URL(`../src/${file}`, import.meta.url).href);
/** Serves nothing, needs nothing, and never ends by itself. */
const IDLE = "setInterval(()=>{},1000);process.stderr.write('up')";

let folder = "";
let notes = "";
const started: ChildProcess[] = [];
/** Whatever a failed test would leave running. */
const strays = new Set<number>();

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "astra-lifeline-"));
  process.env["ASTRA_NAVI_CACHE_DIR"] = folder;
  notes = join(folder, "run", "helpers");
});

afterEach(async () => {
  const left = [...strays, ...started.splice(0).map((child) => child.pid ?? 0)];
  for (const pid of left) {
    if (pid > 0 && processIsAlive(pid)) process.kill(pid, "SIGKILL");
  }
  await waitFor(() => expect(left.filter((pid) => pid > 0 && !isGone(pid))).toEqual([]));
  strays.clear();
  await rm(folder, { recursive: true, force: true });
});

/** Gone, or only still listed until whoever inherited it has taken note of its end. */
function isGone(pid: number): boolean {
  const state = spawnSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
  return state.stdout.trim() === "" || state.stdout.trim().startsWith("Z");
}

/** The watchers that stand beside a program. */
function watchersOf(pid: number): number[] {
  const all = spawnSync("/bin/ps", ["-A", "-ww", "-o", "pid=,args="], { encoding: "utf8" }).stdout;
  return all
    .split("\n")
    .filter((line) => line.includes("astra-helper-watcher") && line.includes(` ${pid} `))
    .map((line) => Number(line.trim().split(/\s+/)[0]));
}

async function stranger(code = IDLE): Promise<number> {
  const child = spawn(process.execPath, ["-e", code], { stdio: ["ignore", "ignore", "pipe"] });
  started.push(child);
  await new Promise((resolvePromise) => child.stderr.once("data", resolvePromise));
  return child.pid ?? 0;
}

interface StandInApp {
  process: ChildProcess;
  /** Process numbers it says it started, by name. */
  pids: Record<string, number>;
  tell(line: string): void;
}

/** An app of its own: `body` fills `pids` with what it starts, and gets later lines in `heard`. */
async function startApp(body: string): Promise<StandInApp> {
  const file = join(folder, `app-${started.length}.mjs`);
  await writeFile(
    file,
    `import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { endsWithTheApp, endLeftHelpers } from ${src("core/helperLifeline.ts")};
const IDLE = ${JSON.stringify(IDLE)};
const pids = {};
let heard = () => {};
const up = (child) => new Promise((done) => child.stderr.once("data", done));
createInterface({ input: process.stdin }).on("line", (line) => heard(line));
${body}
console.log(JSON.stringify(pids));
`,
  );
  const app = spawn(process.execPath, [file], { stdio: ["pipe", "pipe", "inherit"] });
  started.push(app);
  let said = "";
  app.stdout.setEncoding("utf8");
  app.stdout.on("data", (text: string) => (said += text));
  const pids = await waitFor(() => {
    expect(said).toMatch(/\{.*\}\n/);
    return JSON.parse(said) as Record<string, number>;
  }, 20_000);
  for (const pid of Object.values(pids)) strays.add(pid);
  return { process: app, pids, tell: (line) => void app.stdin.write(`${line}\n`) };
}

async function killByForce(app: StandInApp): Promise<void> {
  const gone = new Promise((resolvePromise) => app.process.once("exit", resolvePromise));
  app.process.kill("SIGKILL");
  await gone;
}

const SERVER = `
const server = endsWithTheApp(spawn(process.execPath, ["-e", IDLE], { stdio: ["ignore", "ignore", "pipe"] }));
await up(server);
pids.server = server.pid;
`;

describe.skipIf(!POSIX)("a program that works for the app ends with it", () => {
  it("within five seconds of the app being killed, and nothing watches on", async () => {
    // One started after it, as every other child of hers: it must not hold the pipe open.
    const app = await startApp(`${SERVER}
const later = spawn(process.execPath, ["-e", IDLE], { stdio: ["ignore", "ignore", "pipe"], detached: true });
await up(later);
pids.later = later.pid;`);
    const { server = 0, later = 0 } = app.pids;
    const [watcher = 0, ...more] = await waitFor(() => {
      const found = watchersOf(server);
      expect(found).toHaveLength(1);
      return found;
    });
    expect(more).toEqual([]);

    await killByForce(app);
    await waitFor(() => expect(isGone(server)).toBe(true), 5_000);
    await waitFor(() => expect(isGone(watcher)).toBe(true));
    expect(isGone(later)).toBe(false);
  }, testLimit(60_000));

  it("also when it does not end by being asked", async () => {
    const app = await startApp(`
const deaf = endsWithTheApp(spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});" + IDLE], { stdio: ["ignore", "ignore", "pipe"] }));
await up(deaf);
pids.deaf = deaf.pid;`);
    const { deaf = 0 } = app.pids;
    await waitFor(() => expect(watchersOf(deaf)).toHaveLength(1));
    await killByForce(app);
    await waitFor(() => expect(isGone(deaf)).toBe(true), 5_000);
  }, testLimit(60_000));

  it("with all that it started itself, where it leads a group", async () => {
    const app = await startApp(`
const code = "const c=require('child_process').spawn(process.execPath,['-e',\\"setInterval(()=>{},1000)\\"],{stdio:'ignore'});process.stderr.write(String(c.pid));setInterval(()=>{},1000)";
const trainer = endsWithTheApp(spawn(process.execPath, ["-e", code], { detached: true, stdio: ["ignore", "ignore", "pipe"] }), { group: true });
pids.worker = Number(await up(trainer));
pids.trainer = trainer.pid;`);
    const { trainer = 0, worker = 0 } = app.pids;
    expect(isGone(worker)).toBe(false);
    await waitFor(() => expect(watchersOf(trainer)).toHaveLength(1));
    await killByForce(app);
    await waitFor(() => expect([isGone(trainer), isGone(worker)]).toEqual([true, true]), 5_000);
  }, testLimit(60_000));

  it("and when the app stops it, or it ends by itself, neither watcher nor note is left", async () => {
    const app = await startApp(`${SERVER}
const own = endsWithTheApp(spawn(process.execPath, ["-e", IDLE + ";process.once('SIGUSR2',()=>process.exit(3))"], { stdio: ["ignore", "ignore", "pipe"] }));
await up(own);
pids.own = own.pid;
heard = () => server.kill("SIGTERM");`);
    const { server = 0, own = 0 } = app.pids;
    const bystander = await stranger();
    await waitFor(async () => {
      expect((await readdir(notes)).sort()).toEqual([`${server}.json`, `${own}.json`].sort());
    }, 10_000);
    const watchers = [...watchersOf(server), ...watchersOf(own)];
    expect(watchers).toHaveLength(2);

    app.tell("stop the server");
    process.kill(own, "SIGUSR2");
    await waitFor(() => expect([server, own, ...watchers].filter((pid) => !isGone(pid))).toEqual([]));
    expect(await readdir(notes)).toEqual([]);
    expect([isGone(bystander), isGone(app.process.pid ?? 0)]).toEqual([false, false]);
  }, testLimit(60_000));

  // Where there is no /proc the watcher asks `ps`, which every system here has.
  it.each(["linux", "darwin"] as const)(
    "a number that went to another program meanwhile is let be (%s)",
    async (platform) => {
      if (platform === "linux" && process.platform !== "linux") return;
      const pid = await stranger();
      const now = (await processStartStamp(pid, platform)) ?? "";
      const [other, same] = ["an earlier start", now].map((start) => {
        const watcher = startWatcher(platform, pid, start, false);
        started.push(watcher);
        return watcher;
      });
      const ended = (watcher: ChildProcess | undefined): Promise<unknown> =>
        new Promise((resolvePromise) => {
          watcher?.once("exit", resolvePromise);
          // What the end of the app does.
          watcher?.stdin?.end();
        });
      expect(await ended(other)).toBe(0);
      expect(isGone(pid)).toBe(false);
      expect(await ended(same)).toBe(0);
      expect(isGone(pid)).toBe(true);
    },
    testLimit(30_000),
  );
});

describe.skipIf(!POSIX)("what an earlier run left behind", () => {
  /** An app whose server outlives it: the watcher is taken away first, as if there had been none. */
  async function crashLeaving(): Promise<number> {
    const app = await startApp(SERVER);
    const { server = 0 } = app.pids;
    await waitFor(() => expect(existsSync(join(notes, `${server}.json`))).toBe(true), 10_000);
    for (const watcher of watchersOf(server)) process.kill(watcher, "SIGKILL");
    await killByForce(app);
    return server;
  }

  it("is ended at the next start; a stranger's and an open app's are not", async () => {
    const left = await crashLeaving();
    const open = await startApp(SERVER);
    const { server: working = 0 } = open.pids;
    await waitFor(() => expect(existsSync(join(notes, `${working}.json`))).toBe(true), 10_000);
    const bystander = await stranger();
    expect(isGone(left)).toBe(false);

    expect(await endLeftHelpers()).toBe(1);
    expect(isGone(left)).toBe(true);
    expect([isGone(working), isGone(bystander)]).toEqual([false, false]);
    expect(await readdir(notes)).toEqual([`${working}.json`]);
    expect(await endLeftHelpers()).toBe(0);
  }, testLimit(60_000));

  it("is let be unless number, start and program all agree", async () => {
    const pid = await stranger();
    const real = { pid, started: await processStartStamp(pid), program: await processProgram(pid) };
    const app = { pid: 999_999_999, started: "long ago" };
    const file = join(notes, `${pid}.json`);
    await mkdir(notes, { recursive: true });
    for (const wrong of [
      { ...real, started: "another start", app },
      { ...real, program: "/usr/bin/another-program", app },
      { ...real, program: undefined, app },
      { ...real },
      "not a note",
    ]) {
      await writeFile(file, JSON.stringify(wrong));
      expect(await endLeftHelpers()).toBe(0);
      expect(isGone(pid)).toBe(false);
      expect(await readdir(notes)).toEqual([]);
    }
    await writeFile(file, JSON.stringify({ ...real, app }));
    expect(await endLeftHelpers()).toBe(1);
    expect(isGone(pid)).toBe(true);
  }, testLimit(60_000));

  it("is only noted for its owner to read, with nothing of his in it", async () => {
    const app = await startApp(SERVER);
    const { server = 0 } = app.pids;
    const file = join(notes, `${server}.json`);
    const note = await waitFor(
      () => JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>,
      10_000,
    );
    expect(Object.keys(note).sort()).toEqual(["app", "group", "pid", "program", "started"]);
    const modes = spawnSync("ls", ["-ld", notes, file], { encoding: "utf8" }).stdout;
    expect(modes).toMatch(/^-rw------- /m);
    expect(modes).toMatch(/^drwx------ /m);
  }, testLimit(60_000));
});

describe.skipIf(!POSIX)("every program that keeps the card's memory or much RAM", () => {
  const STAND_IN = `#!${process.execPath}
const { appendFileSync } = require("node:fs");
const at = (name) => process.argv[process.argv.indexOf(name) + 1];
if (process.argv.includes("--help")) {
  console.log("usage: llama-server [options] --host --port --ctx-size --cache-ram");
  process.exit(0);
}
let others = "";
for (const pid of (process.env.EARLIER || "").split(",").filter(Boolean)) {
  try { process.kill(Number(pid), 0); others += pid; } catch {}
}
appendFileSync(process.env.STARTS, "others:" + others + "\\n");
require("node:http").createServer((req, res) => res.end("{}")).listen(Number(at("--port")), "127.0.0.1");
setInterval(() => {}, 1000);
`;

  async function standIn(): Promise<{ program: string; model: string; starts: string }> {
    const program = join(folder, "llama-server");
    const model = join(folder, "brain.gguf");
    await writeFile(program, STAND_IN);
    chmodSync(program, 0o755);
    await writeFile(model, "GGUF");
    return { program, model, starts: join(folder, "starts") };
  }

  const withServer = ({ program, model, starts }: Awaited<ReturnType<typeof standIn>>): string => `
import { ManagedLlamaServerBackend } from ${src("core/llamaServerBackend.ts")};
process.env.STARTS = ${JSON.stringify(starts)};
const program = ${JSON.stringify(program)}, model = ${JSON.stringify(model)};
const backend = new ManagedLlamaServerBackend({ config: { enabled: true, binaryPath: program, modelPath: model } });
await backend.ensureStarted();
pids.chat = backend.child.pid;
`;

  it("ends with the app, however it is started", async () => {
    const files = await standIn();
    // A server with a timer of its own: it does not end with its input.
    const mcpServer = join(folder, "mcp.mjs");
    await writeFile(mcpServer, "setInterval(() => {}, 1000);");
    const { standard } = BRAIN_MODELS;
    for (const model of [standard, standard.mmproj]) {
      const file = join(folder, model?.fileName ?? "");
      await writeFile(file, "GGUF");
      await recordPinVerified(file, { sha256: model?.sha256 ?? "" });
    }
    const app = await startApp(`${withServer(files)}
import { LlamaCpuTernarySentinelClient, NpuSentinelNdjsonClient } from ${src("core/npuSentinelSidecar.ts")};
import { LlamaVisionSidecar, ReflexActionSidecar } from ${src("core/visionSidecar.ts")};
import { FullVoice } from ${src("core/voice/fullVoice.ts")};
import { StdioMcpTransportImpl } from ${src("core/mcpClient/stdioTransport.ts")};
import { spawnTrainerWithAbort } from ${src("daemon/handlers/sdftTrainerProcess.ts")};
const sentinel = new LlamaCpuTernarySentinelClient({ llamaServerPath: program, modelPath: model });
await sentinel.start();
pids.sentinel = sentinel.getPid();
const npu = new NpuSentinelNdjsonClient({ backend: "openvino-genai", binaryPath: process.execPath, args: ["-e", "setInterval(()=>{},1000)"] });
await npu.start();
pids.npu = npu.child.pid;
const reflex = new ReflexActionSidecar({ binaryPath: program, modelPath: model, gpuLayers: "0" });
await reflex.ensureStarted();
pids.reflex = reflex.childPid();
const mcp = new StdioMcpTransportImpl({ name: "stand-in", command: process.execPath, args: [${JSON.stringify(mcpServer)}] });
await mcp.connect();
pids.mcp = mcp.child.pid;
const folder = ${JSON.stringify(folder)};
const vision = new LlamaVisionSidecar({ modelsDir: folder, brainChoice: () => "standard", binaryPath: () => program, gpuBusy: () => true });
await vision.ensureReady();
pids.vision = vision.childPid();
const voice = new FullVoice({
  python: process.execPath, serverScript: ${JSON.stringify(mcpServer)}, referenceAudio: "", referenceText: "", modelCache: folder, mayDownload: () => true,
});
voice.warm().catch(() => {});
pids.voice = voice.server.child.pid;
spawnTrainerWithAbort(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
  cwd: "/", env: process.env, timeoutMs: 60000, maxBufferBytes: 1000, signal: new AbortController().signal,
  onChild: (child) => { if (child) pids.trainer = child.pid; },
}).catch(() => {});
`);
    const all = Object.entries(app.pids);
    expect(all.map(([name]) => name).sort()).toEqual(
      ["chat", "mcp", "npu", "reflex", "sentinel", "trainer", "vision", "voice"],
    );
    await waitFor(() => {
      expect(all.filter(([, pid]) => watchersOf(pid).length !== 1)).toEqual([]);
    });
    expect(all.filter(([, pid]) => isGone(pid))).toEqual([]);
    await killByForce(app);
    await waitFor(() => expect(all.filter(([, pid]) => !isGone(pid))).toEqual([]), 5_000);
  }, testLimit(90_000));

  it("one left by a crash is gone before the next model server starts", async () => {
    const files = await standIn();
    const first = await startApp(withServer(files));
    const { chat: left = 0 } = first.pids;
    await waitFor(() => expect(existsSync(join(notes, `${left}.json`))).toBe(true), 10_000);
    for (const watcher of watchersOf(left)) process.kill(watcher, "SIGKILL");
    await killByForce(first);
    expect(isGone(left)).toBe(false);

    const second = await startApp(`process.env.EARLIER = "${left}";${withServer(files)}`);
    expect(second.pids["chat"]).not.toBe(left);
    expect(readFileSync(files.starts, "utf8")).toBe("others:\nothers:\n");
  }, testLimit(90_000));
});
