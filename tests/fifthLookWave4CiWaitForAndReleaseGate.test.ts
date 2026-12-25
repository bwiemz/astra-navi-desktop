import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { describe, expect, it, type vi } from "vitest";
import {
  DEFAULT_REQUIRED_CI_CHECKS,
  evaluateCommitCheckRuns,
  waitForCommitCiGate,
} from "../scripts/verify-release-ci-gate.mjs";
import { testLimit } from "./helpers/testLimit.ts";
import {
  DEFAULT_WAIT_FOR_TIMEOUT_MS,
  installDefaultWaitForTimeout,
  waitFor,
  waitForTimeoutOn,
  WINDOWS_WAIT_FOR_TIMEOUT_MS,
} from "./helpers/waitFor.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

describe("Wave 4: shared waitFor timeout helper & release CI gate", () => {
  it("2.9a: enforces generous cross-platform waitFor defaults while preserving explicit short timeouts", async () => {
    expect(DEFAULT_WAIT_FOR_TIMEOUT_MS).toBeGreaterThanOrEqual(5_000);
    expect(WINDOWS_WAIT_FOR_TIMEOUT_MS).toBeGreaterThanOrEqual(15_000);
    expect(waitForTimeoutOn("linux")).toBe(DEFAULT_WAIT_FOR_TIMEOUT_MS);
    expect(waitForTimeoutOn("darwin")).toBe(DEFAULT_WAIT_FOR_TIMEOUT_MS);
    expect(waitForTimeoutOn("win32")).toBe(WINDOWS_WAIT_FOR_TIMEOUT_MS);
    expect(waitForTimeoutOn("win32", 2_000)).toBe(WINDOWS_WAIT_FOR_TIMEOUT_MS);
    expect(waitForTimeoutOn("win32", 30_000)).toBe(30_000);

    // Exercise installDefaultWaitForTimeout on a synthetic target to verify bare calls get
    // upgraded while explicit `{ timeout }` overrides pass through verbatim.
    const recorded: unknown[] = [];
    const fakeVi = {
      waitFor: (async <T>(cb: () => T | Promise<T>, opts?: unknown): Promise<T> => {
        recorded.push(opts);
        return cb();
      }) as typeof vi.waitFor,
    };
    installDefaultWaitForTimeout(fakeVi, "win32");
    await fakeVi.waitFor(() => "bare");
    await fakeVi.waitFor(() => "interval-only", { interval: 25 });
    await fakeVi.waitFor(() => "explicit-short", { timeout: 150 });
    expect(recorded).toEqual([
      { timeout: WINDOWS_WAIT_FOR_TIMEOUT_MS, interval: 50 },
      { interval: 25, timeout: WINDOWS_WAIT_FOR_TIMEOUT_MS },
      { timeout: 150 },
    ]);

    let ready = false;
    setTimeout(() => {
      ready = true;
    }, 20);
    await waitFor(() => expect(ready).toBe(true));

    const setupSrc = await readFile(join(REPO_ROOT, "tests", "setup.ts"), "utf8");
    expect(setupSrc).toContain("installDefaultWaitForTimeout()");
    const heldSrc = await readFile(join(REPO_ROOT, "tests", "heldForLater.test.ts"), "utf8");
    expect(heldSrc).toContain('from "./helpers/waitFor.ts"');
    expect(heldSrc).not.toContain("vi.waitFor(");
  }, testLimit(15_000));

  it("2.9b: release CI gate fails closed on failed/missing checks, accepts green reruns, and gates draft-github-release", async () => {
    const req = ["verify-linux", "verify-windows-unit (1/3)", "codeql"] as const;

    // 1. Fails closed immediately when any required check failed.
    const red = evaluateCommitCheckRuns(
      [
        { id: 1, name: "verify-linux", status: "completed", conclusion: "success" },
        { id: 2, name: "verify-windows-unit (1/3)", status: "completed", conclusion: "failure" },
        { id: 3, name: "codeql", status: "completed", conclusion: "success" },
      ],
      req,
    );
    expect(red.status).toBe("fail");
    expect(red.failed.map((f) => f.name)).toEqual(["verify-windows-unit (1/3)"]);

    // 2. Green rerun on the same SHA supersedes an earlier failure.
    const rerunGreen = evaluateCommitCheckRuns(
      [
        {
          id: 10,
          name: "verify-linux",
          status: "completed",
          conclusion: "success",
          completed_at: "2026-12-23T22:00:00Z",
        },
        {
          id: 11,
          name: "verify-windows-unit (1/3)",
          status: "completed",
          conclusion: "failure",
          completed_at: "2026-12-23T22:05:00Z",
        },
        {
          id: 12,
          name: "verify-windows-unit (1/3)",
          status: "completed",
          conclusion: "success",
          completed_at: "2026-12-23T22:15:00Z",
        },
        {
          id: 13,
          name: "codeql",
          status: "completed",
          conclusion: "success",
          completed_at: "2026-12-23T22:10:00Z",
        },
      ],
      req,
    );
    expect(rerunGreen.status).toBe("pass");
    expect(rerunGreen.passed).toHaveLength(3);

    // 3. Polls through transient HTTP 502 and in-progress check-runs until all pass.
    let call = 0;
    let fakeClock = 0;
    const polled = await waitForCommitCiGate({
      repo: "bwiemz/astra-navi-desktop",
      sha: "a".repeat(40),
      requiredChecks: req,
      timeoutMs: 60_000,
      pollIntervalMs: 1_000,
      nowMs: () => fakeClock,
      sleepImpl: async (ms) => {
        fakeClock += ms;
      },
      fetchImpl: async () => {
        call += 1;
        if (call === 1) {
          return new Response("Bad Gateway", { status: 502 });
        }
        if (call === 2) {
          return new Response(
            JSON.stringify({
              check_runs: [
                { id: 1, name: "verify-linux", status: "completed", conclusion: "success" },
                { id: 2, name: "verify-windows-unit (1/3)", status: "in_progress", conclusion: null },
                { id: 3, name: "codeql", status: "completed", conclusion: "success" },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            check_runs: [
              { id: 1, name: "verify-linux", status: "completed", conclusion: "success" },
              { id: 2, name: "verify-windows-unit (1/3)", status: "completed", conclusion: "success" },
              { id: 3, name: "codeql", status: "completed", conclusion: "success" },
            ],
          }),
          { status: 200 },
        );
      },
    });
    expect(polled.status).toBe("pass");
    expect(call).toBe(3);

    // 4. Missing checks time out fail-closed.
    let clock2 = 0;
    const timedOut = await waitForCommitCiGate({
      repo: "bwiemz/astra-navi-desktop",
      sha: "b".repeat(40),
      requiredChecks: req,
      timeoutMs: 2_000,
      pollIntervalMs: 1_000,
      nowMs: () => clock2,
      sleepImpl: async (ms) => {
        clock2 += ms;
      },
      fetchImpl: async () => new Response(JSON.stringify({ check_runs: [] }), { status: 200 }),
    });
    expect(timedOut.status).toBe("fail");
    expect(timedOut.failed).toHaveLength(3);

    // 4b. Anything that goes wrong on the way to GitHub is asked again, and the gate then passes.
    const green = { check_runs: req.map((name, id) => ({ id, name, status: "completed", conclusion: "success" })) };
    const gate = async (
      answers: readonly (() => Response)[],
    ): Promise<{ outcome: string; calls: number; summary: string }> => {
      let calls = 0;
      let clock = 0;
      try {
        const verdict = await waitForCommitCiGate({
          repo: "bwiemz/astra-navi-desktop",
          sha: "c".repeat(40),
          requiredChecks: req,
          timeoutMs: 60_000,
          pollIntervalMs: 1_000,
          nowMs: () => clock,
          sleepImpl: async (ms) => {
            clock += ms;
          },
          fetchImpl: async (_url, init) => {
            expect(init?.signal).toBeInstanceOf(AbortSignal);
            const answer = answers[Math.min(calls, answers.length - 1)];
            calls += 1;
            if (!answer) throw new Error("no answer scripted");
            return answer();
          },
        });
        return { outcome: verdict.status, calls, summary: verdict.summary };
      } catch (error) {
        return { outcome: "threw", calls, summary: String(error) };
      }
    };
    const ok = (): Response => Response.json(green);
    const status = (code: number) => (): Response => new Response("", { status: code });
    const broken = (error: Error) => (): Response => {
      throw error;
    };
    for (const hiccup of [
      status(500),
      status(503),
      status(429),
      status(408),
      status(403),
      broken(new TypeError("terminated")),
      broken(new TypeError("fetch failed")),
      broken(new Error("getaddrinfo EAI_AGAIN api.github.com")),
      broken(new DOMException("The operation was aborted due to timeout", "TimeoutError")),
      (): Response => new Response('{"check_ru', { status: 200 }),
    ]) {
      expect(await gate([hiccup, ok])).toMatchObject({ outcome: "pass", calls: 2 });
    }

    // 4c. A final answer stops it at once, and trouble that does not end never passes.
    for (const code of [400, 401, 404, 422]) {
      expect(await gate([status(code), ok])).toMatchObject({ outcome: "threw", calls: 1 });
    }
    expect(await gate([status(500)])).toMatchObject({ outcome: "threw", calls: 16 });
    const oneFailed = { check_runs: green.check_runs.map((run, i) => (i === 0 ? { ...run, conclusion: "failure" } : run)) };
    expect(await gate([status(500), (): Response => Response.json(oneFailed)])).toMatchObject({ outcome: "fail", calls: 2 });

    // 5. Default required list covers Linux + Windows unit shards + CodeQL + Android + plugins,
    // and release.yml wires verify-ci-gate into draft-github-release needs.
    expect(DEFAULT_REQUIRED_CI_CHECKS).toContain("verify-windows-unit (1/3)");
    expect(DEFAULT_REQUIRED_CI_CHECKS).toContain("verify-linux-unit (1/3)");
    expect(DEFAULT_REQUIRED_CI_CHECKS).toContain("codeql");
    const releaseYml = await readFile(
      join(REPO_ROOT, ".github", "workflows", "release.yml"),
      "utf8",
    );
    expect(releaseYml).toContain("verify-ci-gate:");
    expect(releaseYml).toContain("scripts/verify-release-ci-gate.mjs");
    expect(releaseYml).toMatch(/draft-github-release:[\s\S]*?needs:\s*\[[^\]]*verify-ci-gate/);
  }, testLimit(15_000));
});
