import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findImportingTests } from "../src/core/selfRepair/codeFix/importScan.ts";
import {
  reproduces,
  runChecks,
  runVitestJson,
  type CheckResult,
} from "../src/core/selfRepair/codeFix/checks.ts";
import {
  createSandboxRunner,
  readSandboxFile,
  SANDBOX_READ_MAX_BYTES,
  type SandboxResult,
  type SandboxRunner,
} from "../src/core/selfRepair/codeFix/sandbox.ts";
import { probeBwrapAvailable } from "../src/core/microSandbox.ts";

// Code fixes run on Linux only (D11): these drive real git worktrees, the sandbox or a FIFO.
const onLinux = process.platform === "linux";

const cleanups: string[] = [];
afterEach(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "codefix-checks-"));
  cleanups.push(dir);
  return dir;
}

const OK: SandboxResult = { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
const FAIL: SandboxResult = { exitCode: 1, timedOut: false, stdout: "boom", stderr: "" };

type Assertion = { status: string; failureMessages?: string[] };
function vitestJson(assertions: Assertion[], extra: Record<string, unknown> = {}): unknown {
  const count = (s: string): number => assertions.filter((a) => a.status === s).length;
  return {
    numTotalTests: assertions.length,
    numPassedTests: count("passed"),
    numFailedTests: count("failed"),
    numPendingTests: count("skipped") + count("pending"),
    numTodoTests: count("todo"),
    testResults: [
      {
        name: "/work/tests/new.test.ts",
        status: count("failed") > 0 ? "failed" : "passed",
        assertionResults: assertions.map((a) => ({
          status: a.status,
          failureMessages: a.failureMessages ?? [],
        })),
      },
    ],
    ...extra,
  };
}

const FAULT = { errorName: "TypeError" as const, topFrame: "src/core/calc.ts:42" };
const typeErrorAt = (where: string): Assertion => ({
  status: "failed",
  failureMessages: [
    `TypeError: cannot read x\n    at f (${where})\n    at g (/work/tests/new.test.ts:5:1)`,
  ],
});

describe("createSandboxRunner", () => {
  it("mounts node_modules and the CI node read-only and sets PATH", async () => {
    let seen: readonly string[] = [];
    let seenOpts: { scratchDir: string; wallMs: number } | undefined;
    const runner = createSandboxRunner(
      { checkoutRoot: "/repo", nodeBinary: "/opt/node24/bin/node" },
      (args, opts) => {
        seen = args;
        seenOpts = opts;
        return Promise.resolve(OK);
      },
    );
    const wt = scratch();
    await runner(["a.js", "--x"], { worktree: wt, wallMs: 5000 });
    const has = (...seq: string[]): boolean =>
      seen.some((_, i) => seq.every((s, j) => seen[i + j] === s));
    expect(has("--ro-bind", "/repo/node_modules", "/work/node_modules")).toBe(true);
    expect(has("--ro-bind", "/opt/node24/bin/node", "/mounts/node/bin/node")).toBe(true);
    expect(has("--bind", wt, "/work")).toBe(true);
    // The gitfile is read-only, bound after the worktree so it covers the writable copy (R21).
    const at = (...seq: string[]): number =>
      seen.findIndex((_, i) => seq.every((s, j) => seen[i + j] === s));
    expect(at("--ro-bind", `${wt}/.git`, "/work/.git")).toBeGreaterThan(at("--bind", wt, "/work"));
    expect(has("--unshare-net")).toBe(true);
    expect(has("--setenv", "PATH", "/mounts/node/bin:/usr/bin:/bin")).toBe(true);
    expect(seen.slice(-4)).toEqual(["--", "node", "a.js", "--x"]);
    expect(seenOpts).toEqual({ scratchDir: wt, wallMs: 5000 });
  });

  it("sees /work read-only except the scratch folders, bound writable before the remount (R24)", async () => {
    let seen: readonly string[] = [];
    const runner = createSandboxRunner(
      { checkoutRoot: "/repo", nodeBinary: "/opt/node24/bin/node" },
      (args) => {
        seen = args;
        return Promise.resolve(OK);
      },
    );
    const wt = scratch();
    await runner(["a.js"], { worktree: wt, wallMs: 5000 });
    const at = (...seq: string[]): number =>
      seen.findIndex((_, i) => seq.every((s, j) => seen[i + j] === s));
    const remount = at("--remount-ro", "/work");
    expect(remount).toBeGreaterThan(-1);
    expect(remount).toBeLessThan(seen.indexOf("--"));
    // Every mount under /work comes before the remount, which leaves submounts as they are.
    const mounts = seen.flatMap((arg, i) =>
      (arg === "--bind" || arg === "--ro-bind") && (seen[i + 2] ?? "").startsWith("/work")
        ? [{ i, rw: arg === "--bind", dest: seen[i + 2] }]
        : [],
    );
    expect(mounts.every((m) => m.i < remount)).toBe(true);
    // Writable: /work itself, until the remount, and the scratch folders, each bound after it.
    expect(mounts.filter((m) => m.rw).map((m) => m.dest)).toEqual([
      "/work",
      "/work/.codefix",
      "/work/.local",
      "/work/.config",
    ]);
    for (const dir of [".codefix", ".local", ".config"]) {
      expect(at("--bind", `${wt}/${dir}`, `/work/${dir}`)).toBeGreaterThan(
        at("--bind", wt, "/work"),
      );
    }
  });

  it("makes each scratch folder a real folder before the run, never following a symlink (R24)", async () => {
    const wt = scratch();
    const target = scratch();
    writeFileSync(path.join(target, "keep.txt"), "keep");
    symlinkSync(target, path.join(wt, ".codefix"));
    writeFileSync(path.join(wt, ".local"), "a file");
    mkdirSync(path.join(wt, ".config"));
    writeFileSync(path.join(wt, ".config", "inner.txt"), "inner");
    const realAtRun: boolean[] = [];
    const runner = createSandboxRunner(
      { checkoutRoot: "/repo", nodeBinary: "/opt/node24/bin/node" },
      () => {
        for (const dir of [".codefix", ".local", ".config"]) {
          const stat = lstatSync(path.join(wt, dir));
          realAtRun.push(stat.isDirectory() && !stat.isSymbolicLink());
        }
        return Promise.resolve(OK);
      },
    );
    await runner(["a.js"], { worktree: wt, wallMs: 5000 });
    expect(realAtRun).toEqual([true, true, true]);
    expect(readdirSync(path.join(wt, ".codefix"))).toEqual([]);
    expect(readdirSync(target)).toEqual(["keep.txt"]);
    expect(readFileSync(path.join(target, "keep.txt"), "utf8")).toBe("keep");
    expect(readFileSync(path.join(wt, ".config", "inner.txt"), "utf8")).toBe("inner");
  });
});

/** Machines with no bwrap (or none that may make namespaces) skip the real run. */
const HAS_BWRAP = await probeBwrapAvailable();

/** Run inside the real sandbox: tries each write and a connection, then prints what happened. */
const SANDBOX_PROBE = `
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const out = {};
const tryWrite = (file) => {
  try {
    fs.writeFileSync(file, "x");
    return "written";
  } catch (error) {
    return error.code;
  }
};
out.work = tryWrite("/work/outside.txt");
out.src = tryWrite("/work/src/added.ts");
out.usr = tryWrite("/usr/astra-probe.txt");
out.scratch = tryWrite("/work/.codefix/inside.txt");
out.interfaces = Object.keys(os.networkInterfaces());
// A documentation address (TEST-NET-1): never anyone's machine, even if the sandbox leaked.
const socket = net.connect({ host: "192.0.2.1", port: 80 });
const done = (what) => {
  out.net = what;
  socket.destroy();
  process.stdout.write(JSON.stringify(out));
};
socket.setTimeout(3000, () => done("timeout"));
socket.on("connect", () => done("connected"));
socket.on("error", (error) => done(error.code));
`;

describe("the real sandbox (M6)", () => {
  it.skipIf(!HAS_BWRAP)(
    "fails a write outside the scratch folders as read-only, and has no network",
    async () => {
      const root = scratch();
      const checkout = path.join(root, "checkout");
      mkdirSync(path.join(checkout, "node_modules"), { recursive: true });
      const wt = path.join(root, "wt");
      mkdirSync(path.join(wt, "src"), { recursive: true });
      writeFileSync(path.join(wt, ".git"), "gitdir: /nowhere\n");
      writeFileSync(path.join(wt, "probe.cjs"), SANDBOX_PROBE);
      const runner = createSandboxRunner({ checkoutRoot: checkout, nodeBinary: process.execPath });
      const r = await runner(["/work/probe.cjs"], { worktree: wt, wallMs: 30_000 });
      expect(r, r.stderr).toMatchObject({ exitCode: 0, timedOut: false });
      const seen = JSON.parse(r.stdout) as Record<string, unknown>;
      expect(seen).toMatchObject({ work: "EROFS", src: "EROFS", usr: "EROFS", scratch: "written" });
      expect(seen.net).not.toBe("connected");
      expect(seen.net).toBe("ENETUNREACH");
      expect((seen.interfaces as string[]).filter((name) => name !== "lo")).toEqual([]);
      // Nothing reached his side but the scratch folder's file. (bwrap makes the empty
      // node_modules mount point itself, before /work is read-only.)
      expect(readdirSync(wt).sort()).toEqual([
        ".codefix",
        ".config",
        ".git",
        ".local",
        "node_modules",
        "probe.cjs",
        "src",
      ]);
      expect(readdirSync(path.join(wt, "src"))).toEqual([]);
      expect(readFileSync(path.join(wt, ".codefix", "inside.txt"), "utf8")).toBe("x");
    },
    60_000,
  );
});

describe("reproduces", () => {
  it("is ok only for the recorded error name at the recorded file and line", () => {
    expect(reproduces(vitestJson([typeErrorAt("/work/src/core/calc.ts:42:7")]), FAULT)).toEqual({
      ok: true,
    });
    expect(reproduces(vitestJson([typeErrorAt("/work/src/core/calc.ts:43:7")]), FAULT).ok).toBe(
      false,
    );
    expect(
      reproduces(vitestJson([typeErrorAt("/work/src/core/othercalc.ts:42:7")]), FAULT).ok,
    ).toBe(false);
    expect(
      reproduces(vitestJson([typeErrorAt("/work/othersrc/core/calc.ts:42:7")]), FAULT).ok,
    ).toBe(false);
    expect(
      reproduces(
        vitestJson([
          {
            status: "failed",
            failureMessages: [
              "AssertionError: expected 1 to be 2\n    at /work/src/core/calc.ts:42:7",
            ],
          },
        ]),
        FAULT,
      ).ok,
    ).toBe(false);
    expect(reproduces(vitestJson([{ status: "passed" }]), FAULT).ok).toBe(false);
  });

  it("with anyLine, accepts the recorded file at any line, never another file (R22)", () => {
    const moved = vitestJson([typeErrorAt("/work/src/core/calc.ts:57:7")]);
    expect(reproduces(moved, FAULT).ok).toBe(false);
    expect(reproduces(moved, FAULT, { anyLine: true })).toEqual({ ok: true });
    const other = vitestJson([typeErrorAt("/work/src/core/othercalc.ts:42:7")]);
    expect(reproduces(other, FAULT, { anyLine: true }).ok).toBe(false);
    const noLine = vitestJson([typeErrorAt("/work/src/core/calc.ts.bak")]);
    expect(reproduces(noLine, FAULT, { anyLine: true }).ok).toBe(false);
  });

  it("refuses a run whose test file failed to load", () => {
    const json = {
      numFailedTests: 0,
      testResults: [{ name: "/work/tests/new.test.ts", status: "failed", assertionResults: [] }],
    };
    const r = reproduces(json, FAULT);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/did not run|failed to load/i);
    expect(reproduces("nonsense", FAULT).ok).toBe(false);
  });
});

describe("findImportingTests", () => {
  it("finds direct imports and vi.mock specifiers", () => {
    const wt = scratch();
    mkdirSync(path.join(wt, "tests", "nested"), { recursive: true });
    writeFileSync(
      path.join(wt, "tests", "a.test.ts"),
      `import { x } from "../src/core/calc.ts";\n`,
    );
    writeFileSync(path.join(wt, "tests", "b.test.ts"), `vi.mock("../src/core/calc");\n`);
    writeFileSync(
      path.join(wt, "tests", "c.test.ts"),
      `const m = await import("../src/core/calc.ts");\n`,
    );
    writeFileSync(
      path.join(wt, "tests", "d.test.ts"),
      `import { y } from "../src/core/other.ts";\n`,
    );
    writeFileSync(
      path.join(wt, "tests", "nested", "e.test.ts"),
      `import { x } from "../../src/core/calc.ts";\n`,
    );
    writeFileSync(path.join(wt, "tests", "f.ts"), `import { x } from "../src/core/calc.ts";\n`);
    expect(findImportingTests(wt, ["src/core/calc.ts"])).toEqual([
      "tests/a.test.ts",
      "tests/b.test.ts",
      "tests/c.test.ts",
    ]);
  });
});

function ctxWith(run: SandboxRunner, wt: string, extra: Record<string, unknown> = {}) {
  return {
    run,
    worktree: wt,
    testPath: "tests/new.test.ts",
    changed: ["src/core/calc.ts"],
    changedLines: new Map<string, readonly number[]>([["src/core/calc.ts", [1]]]),
    wallMs: 1000,
    ...extra,
  };
}

function writeReport(wt: string, name: string, json: unknown): void {
  mkdirSync(path.join(wt, ".codefix"), { recursive: true });
  writeFileSync(path.join(wt, ".codefix", `${name}.json`), JSON.stringify(json));
}

/** Does what the real `node -e` command does: writes the formatted text whole to the named file. */
function writeFormatted(wt: string, argv: readonly string[], formatted: string): SandboxResult {
  const out = path.join(wt, (argv[3] ?? "").replace(/^\/work\//, ""));
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, formatted);
  return OK;
}

describe("host reads of what a sandbox run wrote (I4)", () => {
  /** What a run left at `file`: a FIFO, a symlink to /dev/zero, or a file one byte too big. */
  const plant = (file: string, kind: "fifo" | "zero" | "big"): void => {
    mkdirSync(path.dirname(file), { recursive: true });
    if (kind === "fifo") execFileSync("mkfifo", [file]);
    else if (kind === "zero") symlinkSync("/dev/zero", file);
    else writeFileSync(file, Buffer.alloc(SANDBOX_READ_MAX_BYTES + 1, 0x20));
  };

  it("reads a plain file, and gives no text for a FIFO, a symlink or one too big, without hanging", () => {
    const wt = scratch();
    const plain = path.join(wt, "plain.json");
    writeFileSync(plain, '{"a":1}');
    expect(readSandboxFile(plain)).toBe('{"a":1}');
    const atMax = path.join(wt, "max.txt");
    writeFileSync(atMax, Buffer.alloc(SANDBOX_READ_MAX_BYTES, 0x20));
    expect(readSandboxFile(atMax)?.length).toBe(SANDBOX_READ_MAX_BYTES);
    for (const kind of ["fifo", "zero", "big"] as const) {
      const file = path.join(wt, `${kind}.json`);
      plant(file, kind);
      expect(readSandboxFile(file), kind).toBeNull();
    }
    expect(readSandboxFile(path.join(wt, "missing.json"))).toBeNull();
  });

  it.skipIf(!onLinux)(
    "a report the run replaced reads as no report, so the check fails",
    async () => {
      for (const kind of ["fifo", "zero", "big"] as const) {
        const wt = scratch();
        const run: SandboxRunner = () => {
          plant(path.join(wt, ".codefix", "new-test.json"), kind);
          return Promise.resolve(OK);
        };
        const { json } = await runVitestJson(run, "new-test", ["tests/new.test.ts"], {
          worktree: wt,
          wallMs: 1000,
        });
        expect(json, kind).toBeUndefined();
        const results = await runChecks(ctxWith(run, wt));
        expect(
          results.map((r) => [r.name, r.ok]),
          kind,
        ).toEqual([["new test", false]]);
      }
    },
  );

  it("formatted text the run replaced fails the prettier check plainly", async () => {
    for (const kind of ["fifo", "zero", "big"] as const) {
      const wt = scratch();
      mkdirSync(path.join(wt, "src", "core"), { recursive: true });
      writeFileSync(path.join(wt, "src", "core", "calc.ts"), "const a = 1;\n");
      const run: SandboxRunner = (argv) => {
        if (argv.some((a) => a.includes("vitest"))) {
          writeReport(wt, "new-test", vitestJson([{ status: "passed" }]));
        }
        if (argv[0] === "-e") plant(path.join(wt, ".codefix", "prettier-0.txt"), kind);
        return Promise.resolve(OK);
      };
      const results = await runChecks(ctxWith(run, wt));
      const last = results[results.length - 1];
      expect(last, kind).toMatchObject({ name: "prettier", ok: false });
      expect(last?.output, kind).toMatch(/could not be read in full/);
    }
  });
});

describe("runChecks", () => {
  it("holds every run to one deadline for the checks as a whole (M1)", async () => {
    const wt = scratch();
    mkdirSync(path.join(wt, "src", "core"), { recursive: true });
    writeFileSync(path.join(wt, "src", "core", "calc.ts"), "const a = 1;\n");
    let clock = 0;
    const given: number[] = [];
    const run: SandboxRunner = (argv, opts) => {
      given.push(opts.wallMs);
      clock += 4 * 60_000;
      if (argv.some((a) => a.includes("vitest"))) {
        writeReport(wt, "new-test", vitestJson([{ status: "passed" }]));
      }
      return Promise.resolve(OK);
    };
    const results = await runChecks(ctxWith(run, wt, { wallMs: 10 * 60_000, now: () => clock }));
    // The new test, then both typechecks: each run gets only what is left of the ten minutes.
    expect(given).toEqual([10 * 60_000, 6 * 60_000, 2 * 60_000]);
    expect(results.map((r: CheckResult) => [r.name, r.ok])).toEqual([
      ["new test", true],
      ["typecheck", true],
      ["eslint", false],
    ]);
    expect(results[2]?.output).toMatch(/^\[timed out\]/);
  });

  it("stops at the first failing check", async () => {
    const wt = scratch();
    writeFileSync(path.join(wt, "x"), "");
    const calls: string[][] = [];
    const run: SandboxRunner = (argv) => {
      calls.push([...argv]);
      const isTsc = argv.some((a) => a.endsWith("tsc.js"));
      if (isTsc) return Promise.resolve({ ...FAIL, stdout: "error TS2322" });
      if (argv.some((a) => a.includes("vitest"))) {
        writeReport(wt, "new-test", vitestJson([{ status: "passed" }]));
      }
      return Promise.resolve(OK);
    };
    const results = await runChecks(ctxWith(run, wt));
    expect(results.map((r: CheckResult) => [r.name, r.ok])).toEqual([
      ["new test", true],
      ["typecheck", false],
    ]);
    expect(results[1]?.output).toContain("TS2322");
    expect(calls.some((c) => c.some((a) => a.includes("eslint")))).toBe(false);
    expect(calls.filter((c) => c.some((a) => a.endsWith("tsc.js")))).toHaveLength(1);
  });

  it("eslint and prettier cover the new test, the importing-tests scan does not (R21)", async () => {
    const wt = scratch();
    mkdirSync(path.join(wt, "src", "core"), { recursive: true });
    mkdirSync(path.join(wt, "tests"), { recursive: true });
    writeFileSync(path.join(wt, "src", "core", "calc.ts"), "export const a = 1;\n");
    writeFileSync(
      path.join(wt, "tests", "new.test.ts"),
      `import { a } from "../src/core/calc.ts";\n`,
    );
    writeFileSync(
      path.join(wt, "tests", "a.test.ts"),
      `import { a } from "../src/core/calc.ts";\n`,
    );
    const calls: string[][] = [];
    const run: SandboxRunner = (argv) => {
      calls.push([...argv]);
      if (argv.some((a) => a.includes("new-test.json"))) {
        writeReport(wt, "new-test", vitestJson([{ status: "passed" }]));
      }
      // Prettier would reformat the new test's line 1, and nothing in calc.ts.
      if (argv[0] === "-e") {
        return Promise.resolve(
          writeFormatted(
            wt,
            argv,
            argv[2] === "tests/new.test.ts" ? "x\n" : "export const a = 1;\n",
          ),
        );
      }
      return Promise.resolve(OK);
    };
    const results = await runChecks(
      ctxWith(run, wt, {
        changedLines: new Map([
          ["src/core/calc.ts", [1]],
          ["tests/new.test.ts", [1]],
        ]),
      }),
    );
    const importing = calls.find((c) => c.some((a) => a.includes("importing.json")));
    expect(importing).toContain("tests/a.test.ts");
    expect(importing).not.toContain("tests/new.test.ts");
    const eslint = calls.find((c) => c.some((a) => a.includes("eslint")));
    expect(eslint?.slice(-2)).toEqual(["src/core/calc.ts", "tests/new.test.ts"]);
    expect(calls.filter((c) => c[0] === "-e").map((c) => c[2])).toEqual([
      "src/core/calc.ts",
      "tests/new.test.ts",
    ]);
    const last = results[results.length - 1];
    expect(last).toMatchObject({ name: "prettier", ok: false });
    expect(last?.output).toContain("tests/new.test.ts: prettier would reformat line(s) 1");
  });

  it("fails the new-test check when any test in the file was skipped", async () => {
    const wt = scratch();
    const run: SandboxRunner = () => {
      writeReport(wt, "new-test", vitestJson([{ status: "passed" }, { status: "skipped" }]));
      return Promise.resolve(OK);
    };
    const results = await runChecks(ctxWith(run, wt));
    expect(results).toHaveLength(1);
    expect(results[0]?.ok).toBe(false);
    expect(results[0]?.output).toMatch(/skipped|did not run/i);
  });

  it("fails the new-test check when no report was written", async () => {
    const wt = scratch();
    const results = await runChecks(ctxWith(() => Promise.resolve(OK), wt));
    expect(results[0]).toMatchObject({ name: "new test", ok: false });
  });

  it("cuts output to the last 4000 characters", async () => {
    const wt = scratch();
    const run: SandboxRunner = (argv) => {
      if (argv.some((a) => a.includes("vitest"))) {
        writeReport(wt, "new-test", vitestJson([{ status: "passed" }]));
        return Promise.resolve(OK);
      }
      return Promise.resolve({ ...FAIL, stdout: `${"x".repeat(9000)}TAIL` });
    };
    const results = await runChecks(ctxWith(run, wt));
    const last = results[results.length - 1];
    expect(last?.output.length).toBe(4000);
    expect(last?.output.endsWith("TAIL")).toBe(true);
  });

  it("the prettier check ignores lines the patch did not touch", async () => {
    const wt = scratch();
    mkdirSync(path.join(wt, "src", "core"), { recursive: true });
    // Line 1 is badly formatted but untouched; line 3 is badly formatted and was changed.
    const patched = "const a  =  1;\nconst b = 2;\nconst c  =  3;\n";
    const formatted = "const a = 1;\nconst b = 2;\nconst c = 3;\n";
    writeFileSync(path.join(wt, "src", "core", "calc.ts"), patched);
    const make =
      (touched: number[]): SandboxRunner =>
      (argv) => {
        if (argv.some((a) => a.includes("vitest"))) {
          writeReport(wt, "new-test", vitestJson([{ status: "passed" }]));
        }
        if (argv[0] === "-e") return Promise.resolve(writeFormatted(wt, argv, formatted));
        void touched;
        return Promise.resolve(OK);
      };
    const untouched = await runChecks(
      ctxWith(make([2]), wt, {
        changedLines: new Map([["src/core/calc.ts", [2]]]),
      }),
    );
    expect(untouched.map((r) => [r.name, r.ok])).toEqual([
      ["new test", true],
      ["typecheck", true],
      ["eslint", true],
      ["prettier", true],
    ]);
    const touched = await runChecks(
      ctxWith(make([3]), wt, {
        changedLines: new Map([["src/core/calc.ts", [3]]]),
      }),
    );
    const last = touched[touched.length - 1];
    expect(last).toMatchObject({ name: "prettier", ok: false });
    expect(last?.output).toContain("src/core/calc.ts");
  });

  it("the prettier check passes a well formatted file over 70,000 characters", async () => {
    const wt = scratch();
    mkdirSync(path.join(wt, "src", "core"), { recursive: true });
    const lines = Array.from({ length: 4000 }, (_, i) => `export const v${i} = ${i};`);
    const text = `${lines.join("\n")}\n`;
    expect(text.length).toBeGreaterThan(70_000);
    writeFileSync(path.join(wt, "src", "core", "calc.ts"), text);
    const run: SandboxRunner = (argv) => {
      if (argv.some((a) => a.includes("vitest"))) {
        writeReport(wt, "new-test", vitestJson([{ status: "passed" }]));
      }
      if (argv[0] === "-e") return Promise.resolve(writeFormatted(wt, argv, text));
      return Promise.resolve(OK);
    };
    const results = await runChecks(
      ctxWith(run, wt, { changedLines: new Map([["src/core/calc.ts", [3998, 3999]]]) }),
    );
    expect(results[results.length - 1]).toMatchObject({ name: "prettier", ok: true });
  });

  it("the prettier check fails plainly when the formatted text was not written", async () => {
    const wt = scratch();
    mkdirSync(path.join(wt, "src", "core"), { recursive: true });
    writeFileSync(path.join(wt, "src", "core", "calc.ts"), "const a = 1;\n");
    const run: SandboxRunner = (argv) => {
      if (argv.some((a) => a.includes("vitest"))) {
        writeReport(wt, "new-test", vitestJson([{ status: "passed" }]));
      }
      return Promise.resolve(OK);
    };
    const results = await runChecks(ctxWith(run, wt));
    const last = results[results.length - 1];
    expect(last).toMatchObject({ name: "prettier", ok: false });
    expect(last?.output).toMatch(/could not be read in full/);
  });

  it("the prettier check tells touched from untouched lines in a large file with far apart changes", async () => {
    const wt = scratch();
    mkdirSync(path.join(wt, "src", "core"), { recursive: true });
    const good = Array.from({ length: 4000 }, (_, i) => `export const v${i} = ${i};`);
    const bad = [...good];
    bad[499] = "export const v499  =  499;";
    bad[2999] = "export const v2999  =  2999;";
    writeFileSync(path.join(wt, "src", "core", "calc.ts"), `${bad.join("\n")}\n`);
    const run: SandboxRunner = (argv) => {
      if (argv.some((a) => a.includes("vitest"))) {
        writeReport(wt, "new-test", vitestJson([{ status: "passed" }]));
      }
      if (argv[0] === "-e") {
        return Promise.resolve(writeFormatted(wt, argv, `${good.join("\n")}\n`));
      }
      return Promise.resolve(OK);
    };
    const lastFor = async (line: number): Promise<CheckResult | undefined> => {
      const results = await runChecks(
        ctxWith(run, wt, { changedLines: new Map([["src/core/calc.ts", [line]]]) }),
      );
      return results[results.length - 1];
    };
    expect(await lastFor(2000)).toMatchObject({ name: "prettier", ok: true });
    expect(await lastFor(3000)).toMatchObject({ name: "prettier", ok: false });
  });
});
