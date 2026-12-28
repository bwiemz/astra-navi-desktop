#!/usr/bin/env node
/**
 * Release CI Gate (`scripts/verify-release-ci-gate.mjs`).
 *
 * Prevents tagging & drafting a release from a commit whose required CI checks failed or
 * have not completed cleanly. Queries GitHub's commit check-runs API for `--sha` and fails
 * closed if any required check failed, timed out, was cancelled, or did not complete with
 * `conclusion: "success"` before the polling deadline.
 *
 * Usage:
 *   node scripts/verify-release-ci-gate.mjs --repo bwiemz/astra-navi-desktop --sha <40-hex>
 *     [--timeout-seconds 2400] [--poll-seconds 20] [--required "a,b,c"]
 */
import console from "node:console";
import process from "node:process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_REQUIRED_CI_CHECKS = Object.freeze([
  "verify-plugins",
  "verify-linux",
  "verify-linux-unit (1/3)",
  "verify-linux-unit (2/3)",
  "verify-linux-unit (3/3)",
  "verify-windows",
  "verify-windows-unit (1/3)",
  "verify-windows-unit (2/3)",
  "verify-windows-unit (3/3)",
  "verify-android",
  "verify-darwin-hands",
  "verify-ios-core",
  "verify-ios-app-build",
  "win-hands-native",
  "perf-budgets",
  "dependency-audit",
  "codeql",
]);

const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA_RE = /^[0-9a-f]{40}$/i;

/** Answers that asking again cannot change: bad request, bad token, no such repository or commit. */
const FINAL_HTTP_STATUSES = new Set([400, 401, 404, 422]);
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_CONSECUTIVE_ERRORS = 15;

/**
 * Picks the newest check-run record when GitHub reports multiple attempts for the same check name
 * (for example, a failed attempt followed by a green rerun on the same commit SHA).
 * @param {readonly Record<string, unknown>[]} runs
 * @returns {Map<string, Record<string, unknown>>}
 */
function latestRunByName(runs) {
  /** @type {Map<string, Record<string, unknown>>} */
  const latest = new Map();
  for (const run of runs) {
    if (!run || typeof run !== "object") continue;
    const name = typeof run["name"] === "string" ? run["name"].trim() : "";
    if (!name) continue;
    const prev = latest.get(name);
    if (!prev) {
      latest.set(name, run);
      continue;
    }
    const prevTime = Date.parse(
      String(prev["completed_at"] || prev["started_at"] || ""),
    );
    const nextTime = Date.parse(
      String(run["completed_at"] || run["started_at"] || ""),
    );
    const prevId = typeof prev["id"] === "number" ? prev["id"] : 0;
    const nextId = typeof run["id"] === "number" ? run["id"] : 0;
    if (
      (Number.isFinite(nextTime) && Number.isFinite(prevTime) && nextTime > prevTime) ||
      nextId > prevId
    ) {
      latest.set(name, run);
    }
  }
  return latest;
}

/**
 * Evaluates a commit's GitHub check-runs against the required release CI checks.
 * Fails closed whenever any required check completed with a non-success conclusion.
 *
 * @param {readonly Record<string, unknown>[]} checkRuns
 * @param {readonly string[]} requiredChecks
 * @returns {{
 *   status: "pass" | "pending" | "fail";
 *   passed: string[];
 *   pending: string[];
 *   missing: string[];
 *   failed: Array<{ name: string; conclusion: string; htmlUrl: string | null }>;
 *   summary: string;
 * }}
 */
export function evaluateCommitCheckRuns(
  checkRuns,
  requiredChecks = DEFAULT_REQUIRED_CI_CHECKS,
) {
  const latest = latestRunByName(checkRuns);
  /** @type {string[]} */
  const passed = [];
  /** @type {string[]} */
  const pending = [];
  /** @type {string[]} */
  const missing = [];
  /** @type {Array<{ name: string; conclusion: string; htmlUrl: string | null }>} */
  const failed = [];

  for (const name of requiredChecks) {
    const run = latest.get(name);
    if (!run) {
      missing.push(name);
      continue;
    }
    const status = typeof run["status"] === "string" ? run["status"] : "";
    const conclusion = typeof run["conclusion"] === "string" ? run["conclusion"] : "";
    const htmlUrl = typeof run["html_url"] === "string" ? run["html_url"] : null;
    if (status !== "completed") {
      pending.push(name);
    } else if (conclusion === "success") {
      passed.push(name);
    } else {
      failed.push({ name, conclusion: conclusion || "unknown", htmlUrl });
    }
  }

  if (failed.length > 0) {
    const detail = failed.map((f) => `${f.name}=${f.conclusion}`).join(", ");
    return {
      status: "fail",
      passed,
      pending,
      missing,
      failed,
      summary: `Release CI gate FAILED (${failed.length} failed, ${passed.length}/${requiredChecks.length} passed): ${detail}`,
    };
  }
  if (pending.length > 0 || missing.length > 0) {
    return {
      status: "pending",
      passed,
      pending,
      missing,
      failed,
      summary: `Release CI gate waiting (${passed.length}/${requiredChecks.length} passed, ${pending.length} running, ${missing.length} not yet reported)`,
    };
  }
  return {
    status: "pass",
    passed,
    pending,
    missing,
    failed,
    summary: `Release CI gate PASS (${passed.length}/${requiredChecks.length} required CI checks succeeded).`,
  };
}

/**
 * Fetches all pages of check-runs for a commit SHA from the GitHub REST API.
 * @param {{ repo: string; sha: string; token?: string; fetchImpl?: typeof fetch }} opts
 */
export async function fetchCommitCheckRuns(opts) {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  /** @type {Record<string, unknown>[]} */
  const allRuns = [];
  for (let page = 1; page <= 10; page += 1) {
    const url = `https://api.github.com/repos/${opts.repo}/commits/${opts.sha}/check-runs?per_page=100&page=${page}`;
    /** @type {Record<string, string>} */
    const headers = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "AstraNaviReleaseCiGate/1",
    };
    if (opts.token) {
      headers["Authorization"] = `Bearer ${opts.token}`;
    }
    const resp = await fetchFn(url, {
      headers,
      signal: globalThis.AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!resp.ok) {
      const err = /** @type {Error & { final?: boolean }} */ (
        new Error(`GitHub check-runs API returned HTTP ${resp.status} for ${opts.repo}@${opts.sha}`)
      );
      err.final = FINAL_HTTP_STATUSES.has(resp.status);
      throw err;
    }
    const json = /** @type {{ check_runs?: unknown[] }} */ (await resp.json());
    const batch = Array.isArray(json.check_runs) ? json.check_runs : [];
    for (const item of batch) {
      if (item && typeof item === "object") {
        allRuns.push(/** @type {Record<string, unknown>} */ (item));
      }
    }
    if (batch.length < 100) break;
  }
  return allRuns;
}

/**
 * Polls GitHub check-runs until all required CI checks pass, any required check fails, or the
 * timeout expires. A request that gets no usable answer is repeated, whatever went wrong on the
 * way; only an answer that is final, or too many failures in a row, stops the gate.
 * @param {{
 *   repo: string;
 *   sha: string;
 *   token?: string;
 *   requiredChecks?: readonly string[];
 *   timeoutMs?: number;
 *   pollIntervalMs?: number;
 *   fetchImpl?: typeof fetch;
 *   sleepImpl?: (ms: number) => Promise<void>;
 *   nowMs?: () => number;
 * }} opts
 */
export async function waitForCommitCiGate(opts) {
  if (!REPO_SLUG_RE.test(opts.repo)) {
    throw new Error(`Invalid --repo "${opts.repo}" (expected owner/repo).`);
  }
  if (!SHA_RE.test(opts.sha)) {
    throw new Error(`Invalid --sha "${opts.sha}" (expected 40-char hex commit SHA).`);
  }
  const requiredChecks = opts.requiredChecks ?? DEFAULT_REQUIRED_CI_CHECKS;
  const timeoutMs = opts.timeoutMs ?? 40 * 60 * 1000;
  const pollIntervalMs = opts.pollIntervalMs ?? 20_000;
  const nowMs = opts.nowMs ?? Date.now;
  const sleep = opts.sleepImpl ?? ((ms) => new Promise((r) => globalThis.setTimeout(r, ms)));

  const deadline = nowMs() + timeoutMs;
  /** @type {ReturnType<typeof evaluateCommitCheckRuns> | null} */
  let lastVerdict = null;
  let consecutiveErrors = 0;

  for (;;) {
    /** @type {string | null} */
    let lastError = null;
    /** @type {Record<string, unknown>[] | null} */
    let runs = null;
    try {
      runs = await fetchCommitCheckRuns({
        repo: opts.repo,
        sha: opts.sha,
        ...(opts.token ? { token: opts.token } : {}),
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      });
      consecutiveErrors = 0;
    } catch (error) {
      const isFinal = error instanceof Error && "final" in error && error.final === true;
      if (isFinal || consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        throw error;
      }
      consecutiveErrors += 1;
      lastError = String(error);
      console.warn(`GitHub API error (${consecutiveErrors}/${MAX_CONSECUTIVE_ERRORS}), asking again: ${lastError}`);
    }
    if (runs) {
      const verdict = evaluateCommitCheckRuns(runs, requiredChecks);
      lastVerdict = verdict;
      if (verdict.status === "pass" || verdict.status === "fail") {
        return verdict;
      }
      console.log(verdict.summary);
    }

    if (nowMs() >= deadline) {
      const waiting = [
        ...(lastVerdict?.pending ?? []),
        ...(lastVerdict?.missing ?? []),
      ];
      return {
        status: "fail",
        passed: lastVerdict?.passed ?? [],
        pending: lastVerdict?.pending ?? [],
        missing: lastVerdict?.missing ?? [],
        failed: waiting.map((name) => ({ name, conclusion: "timed_out_waiting", htmlUrl: null })),
        summary: `Release CI gate TIMED OUT waiting for required checks on ${opts.sha}: ${waiting.join(", ") || "no check runs reported"}${lastError ? ` (last GitHub API error: ${lastError})` : ""}`,
      };
    }
    await sleep(pollIntervalMs);
  }
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(
      "Usage: node scripts/verify-release-ci-gate.mjs --repo <owner/repo> --sha <40-hex> [--timeout-seconds 2400] [--poll-seconds 20]",
    );
    return;
  }
  const flag = (name) => {
    const idx = argv.indexOf(name);
    return idx >= 0 ? argv[idx + 1] : undefined;
  };
  const repo = (flag("--repo") ?? process.env["GITHUB_REPOSITORY"] ?? "").trim();
  const sha = (flag("--sha") ?? process.env["GITHUB_SHA"] ?? "").trim();
  const timeoutSeconds = Number(flag("--timeout-seconds") ?? "2400");
  const pollSeconds = Number(flag("--poll-seconds") ?? "20");
  const requiredRaw = flag("--required");
  const requiredChecks = requiredRaw
    ? requiredRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : DEFAULT_REQUIRED_CI_CHECKS;
  const token = process.env["GH_TOKEN"] || process.env["GITHUB_TOKEN"] || undefined;

  const verdict = await waitForCommitCiGate({
    repo,
    sha,
    token,
    requiredChecks,
    timeoutMs: Math.max(1, Number.isFinite(timeoutSeconds) ? timeoutSeconds : 2400) * 1000,
    pollIntervalMs: Math.max(1, Number.isFinite(pollSeconds) ? pollSeconds : 20) * 1000,
  });
  console.log(verdict.summary);
  if (verdict.status !== "pass") {
    for (const f of verdict.failed) {
      console.error(`::error::Required CI check failed: ${f.name} (${f.conclusion})${f.htmlUrl ? ` — ${f.htmlUrl}` : ""}`);
    }
    process.exit(1);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
