/**
 * The live evening soak (phase 10 slice 2): slice 1's evenings played again and again for hours
 * against the real small brain, on one throwaway profile, to see whether she stays well.
 *
 *   node scripts/evening-soak.ts --out <new folder>              dry run: prints why it will not start
 *   node scripts/evening-soak.ts --out <new folder> --go         the run (needs the owner's go-ahead)
 *
 *   --hours N  --loop-minutes N  --sample-minutes N  --kill-every N  --max-root-gib N
 *   --stop-file <path>  --dreaming  --benchmarks
 *
 * The stop file (default `<out>/STOP`) and `--hours` are looked at between steps, between his
 * turns, during the waits, and every minute inside a step: a stop takes effect within a minute,
 * and the run writes its report as it ends. Each step has 15 minutes and each turn 5; one that
 * passes its limit ends the run as `step-timeout`.
 *
 * The first Ctrl-C (or SIGTERM to this script) writes the stop file and waits for the run to end.
 * A second sends SIGTERM to the sandboxed run, which stops her at once and still writes its
 * report. Closing the terminal, losing the ssh session (SIGHUP) or Ctrl-\ (SIGQUIT) does both at
 * once, and this script stays to wait for her. Killing this script outright (SIGKILL) takes the
 * sandbox with it, but can leave her llama-server running: look for it before starting Unreal.
 * `pkill -f evening-soak` matches bwrap's command line too and can do the same: to stop the
 * run, write the stop file or press Ctrl-C.
 *
 * It starts itself again inside `bwrap` (see evals/evening/soak/sandbox.ts): the whole machine is
 * read-only there, his data, config, cache and runtime folders are empty, only loopback exists,
 * and only the run root and --out are writable (and /dev, which the card needs; /dev/shm in it is
 * the run's own, empty at the start and gone at the end, while /dev/mqueue and /dev/hugepages are
 * left as they are, the machine's and writable). Her profile lives in
 * the run root, `/tmp/astra-evening-soak-*`, which is kept after the run for review: /tmp is in
 * RAM, so the end prints its size and the `rm -r` that removes it. The reports go to `--out`. A
 * write the sandbox refuses ends the run (`read-only`); it is never tried again with less.
 * Self-repair code fixes are switched off. `--out` must be new or empty.
 *
 * Exit codes: 0 the run measured everything; 1 an error; 2 it did not start (this dry run, a
 * preflight reason, a bad argument, a sandbox that could not be set up); 3 read the report before
 * its numbers (a step given up, a refused write, or anything on its not-passed list).
 */
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { getPriority, homedir, networkInterfaces } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseSoakArgs, type SoakArgs } from "../evals/evening/soak/args.ts";
import type { OutsideFault } from "../evals/evening/soak/faults.ts";
import type { GpuState } from "../evals/evening/soak/preflight.ts";
import {
  hiddenDirs,
  innerSetup,
  markInnerStarted,
  ROOT_PREFIX,
  rootAfterRun,
  rootHome,
  sandboxArgs,
  sandboxFacts,
  sandboxSpawnOptions,
  soakChildEnv,
  trappedIn,
} from "../evals/evening/soak/sandbox.ts";
import {
  innerPid,
  installStopRelay,
  quietOnDeadTerminal,
  stopRelay,
} from "../evals/evening/soak/signals.ts";

const run = promisify(execFile);
const thisFile = fileURLToPath(import.meta.url);

/** The git top level of this script's own checkout: the one folder the soak may never write. */
function checkoutRoot(): string {
  try {
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: dirname(thisFile),
      encoding: "utf8",
    }).trim();
    if (top !== "") return top;
  } catch {
    // not a git checkout: the folder above scripts/ is the checkout
  }
  return resolve(dirname(thisFile), "..");
}

/** Writes the stop file; false when it could not be written (the folder is gone). */
function writeStopFile(stopFile: string): boolean {
  try {
    writeFileSync(stopFile, "stop\n");
    return true;
  } catch {
    return false;
  }
}

async function outer(argv: string[]): Promise<number> {
  // A closed terminal must not end this step before the run it waits for (R35).
  quietOnDeadTerminal([process.stdout, process.stderr]);
  const args = parseSoakArgs(argv);
  if ("error" in args) {
    console.error(args.error);
    return 2;
  }
  const { modelsDir } = await import("../src/core/paths.ts");
  const models = modelsDir();
  const hide = await hiddenDirs(process.env, homedir());
  const out = resolve(args.out);
  const missing = ["bwrap", "nice", "ionice"].filter(
    (name) => spawnSync(name, ["--version"], { stdio: "ignore" }).error !== undefined,
  );
  if (missing.length > 0) {
    console.error(`Cannot sandbox the soak: ${missing.join(", ")} not found.`);
    return 2;
  }
  const stopFile = resolve(args.stopFile);
  // By real paths (T5 (2)). A stop file in a hidden folder would never be seen from inside.
  const trapped =
    (await trappedIn(out, [...hide, models])) ?? (await trappedIn(stopFile, hide)) ?? null;
  if (trapped !== null) {
    console.error(
      `--out or --stop-file is inside ${trapped}, which the sandbox hides or makes read-only.`,
    );
    return 2;
  }
  await mkdir(out, { recursive: true });
  if ((await readdir(out)).length > 0) {
    console.error(`${out} is not empty; give a new --out.`);
    return 2;
  }
  // R31: her profile on /tmp (RAM), literally, never under --out on his disk.
  const root = await mkdtemp(ROOT_PREFIX);
  const rootTrapped = await trappedIn(root, [...hide, models]);
  if (rootTrapped !== null) {
    await rm(root, { recursive: true, force: true });
    console.error(`The run root ${root} is inside ${rootTrapped}; it cannot be written there.`);
    return 2;
  }
  const repo = checkoutRoot();
  const command = [process.execPath, thisFile, ...argv];
  const child = spawn(
    "nice",
    sandboxArgs({ models, hide, readOnly: [repo], writable: [root, out], command }),
    sandboxSpawnOptions(soakChildEnv(process.env, models, hide, root)),
  );
  const relay = stopRelay({
    writeStop: () => {
      if (!writeStopFile(stopFile)) console.error(`Could not write the stop file ${stopFile}.`);
    },
    // nice and ionice exec, so the child's pid is bwrap's; the run is node under it.
    findInner: () =>
      child.pid === undefined ? Promise.resolve(null) : innerPid("/proc", child.pid, thisFile),
    terminate: (pid) => {
      process.kill(pid, "SIGTERM");
    },
    say: (line) => {
      try {
        console.error(line);
      } catch {
        // the terminal is gone: the stop goes on without its line
      }
    },
  });
  // SIGINT and SIGTERM ask; SIGHUP (the terminal closed) and SIGQUIT stop her at once (R35).
  installStopRelay(process, relay);
  const exit = await new Promise<number>((done) => {
    child.on("error", (error) => {
      console.error(`Could not start the sandbox: ${error.message}`);
      done(2);
    });
    child.on("close", (status) => done(status ?? 1));
  });
  const { remove, code } = rootAfterRun(root, exit);
  if (remove) {
    // It never started (a refusal, or a sandbox that could not be set up): nothing to keep.
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    if (exit !== 2) console.error(`The sandboxed run did not start (exit ${exit}).`);
    return code;
  }
  const { treeBytes } = await import("../evals/evening/soak/sample.ts");
  const gib = (await treeBytes(root)) / 2 ** 30;
  console.error(`Her profile is kept at ${root} (${gib.toFixed(2)} GiB, in RAM). When done:`);
  console.error(`rm -r ${root}`);
  return code;
}

/** One column of `nvidia-smi --query-gpu`, or null when the card cannot be asked. */
async function smi(field: string): Promise<number[] | null> {
  try {
    const { stdout } = await run(
      "nvidia-smi",
      [`--query-gpu=${field}`, "--format=csv,noheader,nounits"],
      { timeout: 5000 },
    );
    const numbers = stdout
      .split("\n")
      .map((line) => Number(line.trim()))
      .filter((n) => Number.isFinite(n));
    return numbers.length > 0 ? numbers : null;
  } catch {
    return null;
  }
}

async function inner(argv: string[]): Promise<number> {
  // The terminal may close under the run (the outer then stops her): a log line must not end it.
  quietOnDeadTerminal([process.stdout, process.stderr]);
  // Before anything else, so a stop during the preflight is not lost: a signal writes the stop
  // file, and once she runs it stops her at once (the outer sends one on a second Ctrl-C, R27).
  const early = parseSoakArgs(argv);
  const signalledStop = "error" in early ? null : resolve(early.stopFile);
  let stopNow: ((fault?: OutsideFault) => Promise<void>) | null = null;
  const onSignal = (): void => {
    if (signalledStop !== null) writeStopFile(signalledStop);
    void stopNow?.().catch((error: unknown) => {
      console.error(
        `Stopping her failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  };
  // SIGHUP and SIGQUIT too: sent to it directly, their default would end it without a stop.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const) {
    process.on(signal, onSignal);
  }

  // The outer's own answer, before the environment below changes it; the env's copy is checked.
  const { modelsDir } = await import("../src/core/paths.ts");
  const realHome = homedir();
  const {
    models,
    hidden,
    root,
    reasons: envReasons,
  } = await innerSetup(process.env, realHome, modelsDir());
  if (envReasons.length > 0) {
    // Not started by its outer step, so not in the sandbox: no probe is written anywhere.
    console.error("The soak will not start:");
    for (const reason of envReasons) console.error(`- ${reason}`);
    return 2;
  }
  // From here the root is the run's: the outer keeps it after the run (R35, N7).
  markInnerStarted(root);
  // R32: her home, caches and temp files in the root; anything still aimed at his fails EROFS.
  Object.assign(process.env, await rootHome(root));
  process.env["ASTRA_NAVI_MODELS_DIR"] = models;
  process.env["ASTRA_NAVI_NO_OS_KEYRING"] = "1";
  process.env["ASTRA_NAVI_NO_CODE_FIXES"] = "1";
  const parsed = parseSoakArgs(argv);
  if ("error" in parsed) {
    console.error(parsed.error);
    return 2;
  }
  const args: SoakArgs = {
    ...parsed,
    out: resolve(parsed.out),
    stopFile: resolve(parsed.stopFile),
  };

  // Everything below imports the daemon, so only after the environment above is set.
  const { idleScheduledIn, preflight, UNREAL_HOLDER } =
    await import("../evals/evening/soak/preflight.ts");
  const { cardHolders, runningCommands } = await import("../evals/guard.ts");
  const { helperModelOnDisk } = await import("../src/core/helperModels.ts");

  /** The card. Busy percent only before the run: once she runs, the load is her own. */
  async function gpuState(measureBusy: boolean): Promise<GpuState> {
    const [holders, commands] = await Promise.all([cardHolders(), runningCommands()]);
    let utilisation: number | null = 0;
    if (measureBusy) {
      const looks: number[] = [];
      for (let i = 0; i < 3; i += 1) {
        const busy = await smi("utilization.gpu");
        if (busy !== null) looks.push(Math.max(...busy));
        await new Promise((r) => setTimeout(r, 700));
      }
      looks.sort((a, b) => a - b);
      utilisation = looks.length > 0 ? (looks[Math.floor(looks.length / 2)] ?? null) : null;
    } else if (holders === null) utilisation = null;
    const used = await smi("memory.used");
    const total = await smi("memory.total");
    const apps = await appsMemory();
    // A graphics program the card lists as no compute app is still told by what is running.
    const programs = commands
      .map((line) => line.split(/\s+/)[0] ?? "")
      .filter((program) => UNREAL_HOLDER.test(program));
    return {
      card: { utilisation, holders, commands },
      unreal: {
        holders: holders === null ? null : [...holders, ...programs],
        usedMiB: used === null ? null : used.reduce((a, b) => a + b, 0),
        totalMiB: total === null ? null : total.reduce((a, b) => a + b, 0),
        appsMiB: apps,
      },
    };
  }

  async function appsMemory(): Promise<{ name: string; usedMiB: number | null }[]> {
    try {
      const { stdout } = await run(
        "nvidia-smi",
        ["--query-compute-apps=process_name,used_memory", "--format=csv,noheader,nounits"],
        { timeout: 5000 },
      );
      return stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "")
        .map((line) => {
          const at = line.lastIndexOf(",");
          const mib = Number(line.slice(at + 1).trim());
          return { name: line.slice(0, at).trim(), usedMiB: Number.isFinite(mib) ? mib : null };
        });
    } catch {
      return [];
    }
  }

  const reasons = preflight({
    interfaces: Object.keys(networkInterfaces()),
    priority: getPriority(),
    idleScheduled: idleScheduledIn(readFileSync("/proc/self/stat", "utf8")),
    gpu: await gpuState(true),
    env: process.env,
    go: args.go,
    // His home and /tmp outside the root must refuse a write in here (R32).
    sandbox: await sandboxFacts(models, hidden, [realHome, dirname(root)]),
    recallModelOnDisk: helperModelOnDisk("recall", join(models, "speech")),
  });
  if (reasons.length > 0) {
    console.error("The soak will not start:");
    for (const reason of reasons) console.error(`- ${reason}`);
    return 2;
  }

  const { runSoak } = await import("../evals/evening/soak/loop.ts");
  const { exitCodeOf } = await import("../evals/evening/soak/report.ts");
  const { faultHandlers } = await import("../evals/evening/soak/faults.ts");
  const { killEach, ownLlamaPids } = await import("../evals/evening/soak/ownPids.ts");
  const stopFile = args.stopFile;

  /** The run itself, once started: the exception handler waits for its report. */
  let runDone: Promise<unknown> = Promise.resolve();
  // I6: a rejection nothing caught is logged and counted, and the run goes on, as her desktop
  // host would; an uncaught exception stops her and kills what is left before exiting.
  const faults = faultHandlers({
    now: () => Date.now(),
    log: (entry) => {
      appendFileSync(join(args.out, "soak.jsonl"), `${JSON.stringify(entry)}\n`);
    },
    // Her rig stopped, then the run's own report written, before the process exits.
    stopNow: () => {
      const stop = stopNow;
      if (stop === null) return null;
      return async (fault) => {
        await stop(fault);
        await runDone.catch(() => undefined);
      };
    },
    killLeftovers: async () =>
      // One already gone (ESRCH) never skips the rest (R35, N5).
      killEach(await ownLlamaPids("/proc", process.pid), (pid) => {
        process.kill(pid, "SIGKILL");
      }),
    wait: (ms) =>
      new Promise<void>((done) => {
        setTimeout(done, ms);
      }),
    exit: (code) => process.exit(code),
  });
  process.on("unhandledRejection", (reason) => {
    faults.onRejection(reason);
  });
  process.on("uncaughtException", (error) => {
    void faults.onException(error);
  });

  let report: Awaited<ReturnType<typeof runSoak>>;
  try {
    const run = runSoak(
      args,
      {
        now: () => Date.now(),
        gpuState: () => gpuState(false),
        stopRequested: () => existsSync(stopFile),
        until: (ms) =>
          new Promise<void>((done) => {
            setTimeout(done, Math.max(0, ms - Date.now()));
          }),
        selfPid: process.pid,
        procDir: "/proc",
        exposeStop: (stop) => {
          stopNow = stop;
        },
        unhandledRejections: () => faults.faults(),
      },
      () => ({
        root,
        passphrase: `evening-soak-${process.pid}`,
        principal: "evening-soak",
        // The product always passes one; the live soak has no phone.
        selfRepair: {},
        async configure(daemon): Promise<void> {
          const store = daemon.getConfigStore();
          await store.update({
            brain: "small",
            inference: { ...store.value.inference, localEngine: "llama-server" },
          });
        },
      }),
    );
    runDone = run;
    report = await run;
  } catch (error) {
    // runSoak has written report.json and stopped her before it throws.
    console.error(`Soak ended (error): ${error instanceof Error ? error.message : String(error)}`);
    console.error(`Report: ${join(args.out, "report.json")}`);
    return 1;
  }
  const failed = report.loops.filter((loop) => !loop.gate.passed);
  console.log(
    `Soak ended (${report.stoppedBy}): ${report.loops.length} loops, ${failed.length} failed the gate.`,
  );
  if (report.error !== null) console.log(report.error);
  if (report.stoppedBy === "read-only") {
    console.log("The sandbox refused a write: the run was not tried again with a weaker one.");
  }
  for (const loop of failed) {
    console.log(`- loop ${loop.index}: ${loop.gate.reasons.join("; ")}`);
  }
  // R30: what it did not measure, so a pass is never read into a run that measured too little.
  if (report.notPassed.length > 0) {
    console.log(`Not passed (${report.notPassed.length}), read these before the numbers:`);
    for (const item of report.notPassed) console.log(`- ${item}`);
  }
  console.log(`Report: ${join(args.out, "report.json")}`);
  return exitCodeOf(report);
}

const argv = process.argv.slice(2);
process.exit(await (process.env["EVENING_SOAK_INNER"] === "1" ? inner(argv) : outer(argv)));
