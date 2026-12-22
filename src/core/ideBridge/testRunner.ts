import { spawn, type ChildProcess } from "node:child_process";
import { withoutSecrets } from "../secrets.ts";
import { windowsSystemProgram } from "../windowsPrograms.ts";
import {
  DEFAULT_TEST_TIMEOUT_MS,
  MAX_TEST_OUTPUT_CHARS,
  MAX_TEST_TIMEOUT_MS,
  MIN_TEST_TIMEOUT_MS,
} from "./constants.ts";
import { canonicalizeWorkspaceDir } from "./pathContainment.ts";
import { resolveSafeTestInvocation } from "./testCommand.ts";
import { buildSanitizedTestEnv } from "./testPreview.ts";
import type { IdeRunTestsQuery, IdeTestFailure, IdeTestRunResult } from "./types.ts";

// ---------- Structured Test Output Parser ----------

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
}

export function parseTestRunOutput(
  runner: string,
  stdout: string,
  stderr: string,
  exitCode: number,
): {
  passed: number;
  failed: number;
  skipped: number;
  failures: IdeTestFailure[];
  summary: string;
} {
  const combined = stripAnsi(`${stdout}\n${stderr}`).trim();
  const failures: IdeTestFailure[] = [];
  let passed = 0;
  let failed = 0;
  let skipped = 0;

  // 1. Try JSON payload (Vitest --reporter=json or Jest --json)
  const trimmedOut = stdout.trim();
  if (trimmedOut.startsWith("{") && trimmedOut.endsWith("}")) {
    try {
      const json = JSON.parse(trimmedOut) as Record<string, unknown>;
      if (typeof json["numPassedTests"] === "number" || typeof json["numFailedTests"] === "number") {
        passed = Number(json["numPassedTests"] ?? 0);
        failed = Number(json["numFailedTests"] ?? 0);
        skipped = Number(json["numPendingTests"] ?? json["numTodoTests"] ?? 0);
        const testResults = Array.isArray(json["testResults"]) ? json["testResults"] : [];
        for (const suite of testResults) {
          if (!suite || typeof suite !== "object") continue;
          const s = suite as Record<string, unknown>;
          const file = typeof s["name"] === "string" ? s["name"] : undefined;
          const assertions = Array.isArray(s["assertionResults"]) ? s["assertionResults"] : [];
          for (const a of assertions) {
            if (!a || typeof a !== "object") continue;
            const rec = a as Record<string, unknown>;
            if (rec["status"] === "failed") {
              const msgs = Array.isArray(rec["failureMessages"])
                ? rec["failureMessages"].map(String).join("\n")
                : "Test failed";
              failures.push({
                name: String(rec["fullName"] ?? rec["title"] ?? "unnamed test"),
                ...(file ? { file } : {}),
                message: msgs.slice(0, 800),
              });
            }
          }
        }
        return {
          passed,
          failed,
          skipped,
          failures: failures.slice(0, 50),
          summary: `${runner}: ${passed} passed, ${failed} failed, ${skipped} skipped (exit ${exitCode})`,
        };
      }
    } catch {
      // fall back to text parsing
    }
  }

  // 2. Vitest / Jest summary lines
  const vitestTestsLine = /^\s*Tests\s+(.+)$/im.exec(combined);
  if (vitestTestsLine?.[1]) {
    const line = vitestTestsLine[1];
    const f = /(\d+)\s+failed/i.exec(line);
    const p = /(\d+)\s+passed/i.exec(line);
    const s = /(\d+)\s+(?:skipped|todo)/i.exec(line);
    if (f?.[1]) failed = Number.parseInt(f[1], 10);
    if (p?.[1]) passed = Number.parseInt(p[1], 10);
    if (s?.[1]) skipped = Number.parseInt(s[1], 10);
  }

  // 3. Node built-in test runner (`node --test` spec & TAP)
  if (passed === 0 && failed === 0 && skipped === 0) {
    const nodePass = /^[ℹ#]\s*pass\s+(\d+)\s*$/im.exec(combined);
    const nodeFail = /^[ℹ#]\s*fail\s+(\d+)\s*$/im.exec(combined);
    const nodeSkip = /^[ℹ#]\s*skipped\s+(\d+)\s*$/im.exec(combined);
    if (nodePass?.[1] || nodeFail?.[1] || nodeSkip?.[1]) {
      passed = nodePass?.[1] ? Number.parseInt(nodePass[1], 10) : 0;
      failed = nodeFail?.[1] ? Number.parseInt(nodeFail[1], 10) : 0;
      skipped = nodeSkip?.[1] ? Number.parseInt(nodeSkip[1], 10) : 0;
    }
  }

  // 4. Pytest summary line (`=== 1 failed, 2 passed, 1 skipped in 0.12s ===`)
  if (passed === 0 && failed === 0 && skipped === 0) {
    const pytestSummary = /={2,}\s*(.+?)\s+in\s+[0-9.]+s\s*={2,}/i.exec(combined);
    if (pytestSummary?.[1]) {
      const seg = pytestSummary[1];
      const f = /(\d+)\s+failed/i.exec(seg);
      const p = /(\d+)\s+passed/i.exec(seg);
      const s = /(\d+)\s+skipped/i.exec(seg);
      if (f?.[1]) failed = Number.parseInt(f[1], 10);
      if (p?.[1]) passed = Number.parseInt(p[1], 10);
      if (s?.[1]) skipped = Number.parseInt(s[1], 10);
    }
  }

  // 5. Cargo test summary (`test result: ok. 3 passed; 0 failed; 0 ignored;`)
  if (passed === 0 && failed === 0 && skipped === 0) {
    for (const m of combined.matchAll(
      /test result:\s+\w+\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;\s+(\d+)\s+ignored/gi,
    )) {
      passed += Number.parseInt(m[1] ?? "0", 10);
      failed += Number.parseInt(m[2] ?? "0", 10);
      skipped += Number.parseInt(m[3] ?? "0", 10);
    }
  }

  // 6. Go test (`--- PASS:` / `--- FAIL:` / `--- SKIP:`)
  if (passed === 0 && failed === 0 && skipped === 0) {
    const goPasses = combined.match(/^---\s+PASS:/gm)?.length ?? 0;
    const goFails = combined.match(/^---\s+FAIL:/gm)?.length ?? 0;
    const goSkips = combined.match(/^---\s+SKIP:/gm)?.length ?? 0;
    if (goPasses + goFails + goSkips > 0) {
      passed = goPasses;
      failed = goFails;
      skipped = goSkips;
    }
  }

  // Extract failure details from lines
  const lines = combined.split(/\r?\n/);
  const nodeFailingSectionIdx = lines.findIndex((l) => /^\s*✖\s+failing tests:\s*$/i.test(l));
  if (nodeFailingSectionIdx !== -1) {
    let pendingFile: string | undefined;
    let pendingLine: number | undefined;
    for (let i = nodeFailingSectionIdx + 1; i < lines.length && failures.length < 50; i += 1) {
      const line = lines[i] ?? "";
      const locMatch = /^test at\s+(.+):(\d+):(\d+)\s*$/i.exec(line.trim());
      if (locMatch?.[1] && locMatch[2]) {
        pendingFile = locMatch[1].trim();
        pendingLine = Number.parseInt(locMatch[2], 10);
        continue;
      }
      const failHeader = /^\s*✖\s+(.+)$/.exec(line);
      if (failHeader?.[1]) {
        const name = failHeader[1].replace(/\s*\([0-9.]+m?s\)\s*$/, "").trim();
        const detailLines: string[] = [];
        for (let j = i + 1; j < Math.min(lines.length, i + 10); j += 1) {
          const d = (lines[j] ?? "").trim();
          if (/^(?:test at\s+|✖\s+)/.test(d)) break;
          if (!d || d.startsWith("at ")) continue;
          detailLines.push(d);
          if (detailLines.length >= 3) break;
        }
        failures.push({
          name,
          ...(pendingFile ? { file: pendingFile } : {}),
          ...(pendingLine !== undefined ? { line: pendingLine } : {}),
          message: detailLines.join(" | ").slice(0, 600) || name,
        });
        pendingFile = undefined;
        pendingLine = undefined;
      }
    }
  }

  for (let i = 0; i < lines.length && failures.length < 50 && nodeFailingSectionIdx === -1; i += 1) {
    const line = lines[i] ?? "";
    const vitestFail = /^\s*(?:FAIL|×|✕|✖)\s+(.+)$/.exec(line);
    if (
      vitestFail?.[1] &&
      !/^\d+\s+failed/i.test(vitestFail[1]) &&
      !/^failing tests:?$/i.test(vitestFail[1].trim())
    ) {
      const name = vitestFail[1].trim();
      const next = (lines[i + 1] ?? "").trim();
      const next2 = (lines[i + 2] ?? "").trim();
      const detail = [next, next2].filter(Boolean).join(" | ").slice(0, 600);
      failures.push({ name, message: detail || name });
      continue;
    }
    const pytestFail = /^FAILED\s+(\S+)(?:\s+-\s+(.*))?$/.exec(line);
    if (pytestFail?.[1]) {
      failures.push({
        name: pytestFail[1],
        message: (pytestFail[2] ?? "Test failed").slice(0, 600),
      });
      continue;
    }
    const tapFail = /^not ok\s+\d+\s+-\s+(.+)$/.exec(line);
    if (tapFail?.[1]) {
      const next = (lines[i + 1] ?? "").trim();
      failures.push({
        name: tapFail[1].trim(),
        message: next ? next.slice(0, 600) : tapFail[1].trim(),
      });
      continue;
    }
    const goFail = /^---\s+FAIL:\s+(\S+)/.exec(line);
    if (goFail?.[1]) {
      failures.push({ name: goFail[1], message: line.trim() });
    }
  }

  if (exitCode !== 0 && failures.length === 0 && combined) {
    const tail = lines.slice(-6).join("\n").slice(0, 600);
    failures.push({ name: runner, message: tail || `Exited with status ${exitCode}` });
  }

  const summary =
    passed + failed + skipped > 0
      ? `${runner}: ${passed} passed, ${failed} failed, ${skipped} skipped (exit ${exitCode})`
      : `${runner}: exited with status ${exitCode}`;

  return { passed, failed, skipped, failures, summary };
}

const TASKKILL_WAIT_MS = 5_000;
const POSIX_KILL_GRACE_MS = 400;
const POST_SIGKILL_SETTLE_MS = 300;

function stopWindowsTree(child: ChildProcess): Promise<void> {
  const stopChildOnly = (): void => {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
  };
  if (child.pid === undefined) {
    stopChildOnly();
    return Promise.resolve();
  }
  let taskkillPath: string;
  try {
    taskkillPath = windowsSystemProgram("taskkill.exe", process.env);
  } catch {
    stopChildOnly();
    return Promise.resolve();
  }
  return new Promise<void>((resolveStop) => {
    const bound = setTimeout(() => {
      stopChildOnly();
      resolveStop();
    }, TASKKILL_WAIT_MS);
    bound.unref();
    const done = (): void => {
      clearTimeout(bound);
      resolveStop();
    };
    let killer: ChildProcess;
    try {
      killer = spawn(taskkillPath, ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
    } catch {
      stopChildOnly();
      done();
      return;
    }
    killer.once("error", () => {
      stopChildOnly();
      done();
    });
    killer.once("close", done);
    killer.unref();
  });
}

export async function runDirectWorkspaceTests(
  query: IdeRunTestsQuery,
): Promise<IdeTestRunResult> {
  const canonWorkspace = canonicalizeWorkspaceDir(query.workspace);
  const invocation = resolveSafeTestInvocation(canonWorkspace, {
    ...(query.command ? { command: query.command } : {}),
    ...(query.target ? { target: query.target } : {}),
    ...(query.filter ? { filter: query.filter } : {}),
  });
  if (!invocation) {
    return {
      ok: false,
      runner: "none",
      exitCode: -1,
      passed: 0,
      failed: 0,
      skipped: 0,
      durationMs: 0,
      failures: [],
      output: "",
      summary: "No supported test runner was detected in the workspace.",
      via: "direct",
    };
  }

  const timeoutMs = Math.max(
    MIN_TEST_TIMEOUT_MS,
    Math.min(MAX_TEST_TIMEOUT_MS, Math.round(query.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS)),
  );
  if (query.signal?.aborted) {
    return {
      ok: false,
      runner: invocation.runner,
      exitCode: -1,
      passed: 0,
      failed: 0,
      skipped: 0,
      durationMs: 0,
      failures: [],
      output: "",
      summary: `${invocation.runner}: cancelled`,
      via: "direct",
      cancelled: true,
      command: invocation.displayCommand,
    };
  }
  const started = Date.now();
  const useProcessGroup = process.platform !== "win32";

  return new Promise<IdeTestRunResult>((resolvePromise) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let terminating = false;
    let killTimer: NodeJS.Timeout | undefined;
    let hardSettleTimer: NodeJS.Timeout | undefined;

    const childEnv = invocation.envOverrides
      ? { ...buildSanitizedTestEnv(), ...invocation.envOverrides }
      : buildSanitizedTestEnv();

    const child = spawn(invocation.program, invocation.args, {
      cwd: canonWorkspace,
      shell: false,
      detached: useProcessGroup,
      stdio: ["ignore", "pipe", "pipe"],
      env: childEnv,
    });

    const append = (cur: string, chunk: Buffer): string => {
      if (cur.length >= MAX_TEST_OUTPUT_CHARS * 2) return cur;
      return cur + chunk.toString("utf8");
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = append(stderr, chunk);
    });

    const destroyStreams = (): void => {
      try {
        child.stdout?.destroy();
      } catch {
        // ignore
      }
      try {
        child.stderr?.destroy();
      } catch {
        // ignore
      }
    };

    const killPosixGroup = (sig: NodeJS.Signals): void => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // Fall back to direct child signal if process group already gone or unavailable.
        }
      }
      try {
        child.kill(sig);
      } catch {
        // already gone
      }
    };

    const terminateTree = (): void => {
      if (terminating || settled) return;
      terminating = true;

      if (process.platform === "win32") {
        void stopWindowsTree(child).finally(() => {
          destroyStreams();
          if (!settled) {
            hardSettleTimer = setTimeout(() => {
              destroyStreams();
              finish(-1);
            }, POST_SIGKILL_SETTLE_MS);
            hardSettleTimer.unref();
          }
        });
        return;
      }

      killPosixGroup("SIGTERM");
      killTimer = setTimeout(() => {
        if (settled) return;
        killPosixGroup("SIGKILL");
        hardSettleTimer = setTimeout(() => {
          destroyStreams();
          finish(-1);
        }, POST_SIGKILL_SETTLE_MS);
        hardSettleTimer.unref();
      }, POSIX_KILL_GRACE_MS);
      killTimer.unref();
    };

    const onAbort = (): void => {
      cancelled = true;
      terminateTree();
    };
    if (query.signal) {
      if (query.signal.aborted) {
        onAbort();
      } else {
        query.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const timer = setTimeout(() => {
      timedOut = true;
      terminateTree();
    }, timeoutMs);
    timer.unref();

    const isPosixGroupAlive = (): boolean => {
      if (!useProcessGroup || child.pid === undefined) return false;
      try {
        process.kill(-child.pid, 0);
        return true;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code !== "ESRCH";
      }
    };

    const ensurePosixGroupDead = (): Promise<void> => {
      if (!useProcessGroup || child.pid === undefined || !isPosixGroupAlive()) {
        return Promise.resolve();
      }
      killPosixGroup("SIGKILL");
      return new Promise<void>((resolveDead) => {
        const deadline = Date.now() + POST_SIGKILL_SETTLE_MS;
        const poll = (): void => {
          if (!isPosixGroupAlive() || Date.now() >= deadline) {
            resolveDead();
            return;
          }
          const t = setTimeout(poll, 20);
          t.unref();
        };
        const t = setTimeout(poll, 15);
        t.unref();
      });
    };

    const finish = (exitCode: number, spawnError?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (hardSettleTimer) clearTimeout(hardSettleTimer);
      query.signal?.removeEventListener("abort", onAbort);
      destroyStreams();

      const finalize = (): void => {
        const durationMs = Math.max(0, Date.now() - started);
        const rawOutput = withoutSecrets(
          stripAnsi([stdout, stderr, spawnError].filter(Boolean).join("\n")).trim(),
        ).slice(0, MAX_TEST_OUTPUT_CHARS);
        const parsed = parseTestRunOutput(invocation.runner, stdout, stderr, exitCode);
        const failures = parsed.failures.map((f) => ({
          ...f,
          message: withoutSecrets(f.message),
        }));
        const summary = cancelled
          ? `${invocation.runner}: cancelled`
          : timedOut
            ? `${invocation.runner}: timed out after ${timeoutMs}ms`
            : spawnError
              ? `${invocation.runner}: failed to launch (${withoutSecrets(spawnError)})`
              : withoutSecrets(parsed.summary);
        resolvePromise({
          ok: !cancelled && !timedOut && !spawnError && exitCode === 0 && parsed.failed === 0,
          runner: invocation.runner,
          exitCode,
          passed: parsed.passed,
          failed: parsed.failed,
          skipped: parsed.skipped,
          durationMs,
          failures,
          output: rawOutput,
          summary,
          via: "direct",
          ...(timedOut ? { timedOut: true } : {}),
          ...(cancelled ? { cancelled: true } : {}),
          command: invocation.displayCommand,
        });
      };

      if (terminating && useProcessGroup) {
        void ensurePosixGroupDead().finally(finalize);
      } else {
        finalize();
      }
    };

    child.on("error", (err) => finish(-1, err.message));
    child.on("close", (code) => finish(typeof code === "number" ? code : -1));
  });
}
