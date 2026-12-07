import {
  closeSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach } from "vitest";
import {
  GUARD_LOG_ENV,
  GUARD_OWNER_ENV,
  takeBlockedAttempts,
  type BlockedAttempt,
} from "./helpers/networkGuard.ts";
import { recordTestHome } from "./helpers/testHomeLedger.ts";

// First in `setupFiles` of both Vitest configs, so the guard is in place before any test
// file or anything it imports can open a connection. See tests/helpers/networkGuard.ts for
// what is refused. Here: the test that tried is failed, and Node children are given the
// same guard.

const guardUrl = pathToFileURL(join(import.meta.dirname, "helpers", "networkGuard.ts")).href;
const importFlag = `--import=${guardUrl}`;

// Node children: `NODE_OPTIONS` is read by every Node process started with this
// environment, and by worker threads. A child given an environment of its own (a sandboxed
// tool, an MCP server) does not get it; what stops those is `npm run test:offline`, which
// runs both suites where loopback is the only network device there is.
const inheritedOptions = process.env["NODE_OPTIONS"] ?? "";
if (!inheritedOptions.includes(importFlag)) {
  process.env["NODE_OPTIONS"] = `${inheritedOptions} ${importFlag}`.trim();
}

// What a child refuses it cannot tell this process, so it writes it here.
const logDir = mkdtempSync(join(tmpdir(), "astra-navi-netguard-"));
// Written down for the run's end, as test homes are: a file whose tests all skip runs no
// `afterAll` to remove it (`testHomeLedger.ts`).
recordTestHome(logDir);
const logFile = join(logDir, "blocked.jsonl");
writeFileSync(logFile, "");
process.env[GUARD_LOG_ENV] = logFile;
process.env[GUARD_OWNER_ENV] = String(process.pid);

let logOffset = 0;

function readChildAttempts(): BlockedAttempt[] {
  let size: number;
  try {
    size = statSync(logFile).size;
  } catch {
    return [];
  }
  if (size <= logOffset) return [];
  const chunk = Buffer.alloc(size - logOffset);
  const fd = openSync(logFile, "r");
  try {
    readSync(fd, chunk, 0, chunk.length, logOffset);
  } finally {
    closeSync(fd);
  }
  const text = chunk.toString("utf8");
  // A child may be half way through a line; leave that line for the next look.
  const complete = text.slice(0, text.lastIndexOf("\n") + 1);
  logOffset += Buffer.byteLength(complete, "utf8");
  const attempts: BlockedAttempt[] = [];
  for (const line of complete.split("\n")) {
    if (!line) continue;
    try {
      attempts.push(JSON.parse(line) as BlockedAttempt);
    } catch {
      attempts.push({
        kind: "unreadable entry",
        destination: line,
        stack: "",
        pid: 0,
        program: "",
      });
    }
  }
  return attempts;
}

/**
 * Everything refused since the last call, in this process and in its Node children. A
 * test of the guard itself calls this to take its own entries away before the check.
 */
export function drainBlockedNetworkAttempts(): BlockedAttempt[] {
  return [...takeBlockedAttempts(), ...readChildAttempts()];
}

export function describeBlockedAttempts(attempts: readonly BlockedAttempt[]): string {
  const lines = attempts.map((attempt, index) => {
    const from = attempt.pid === process.pid ? "this test process" : `child ${attempt.program}`;
    return `${index + 1}. ${attempt.kind} to ${attempt.destination} (from ${from})\n${attempt.stack}`;
  });
  return [
    `This test tried to reach something other than this machine, ${attempts.length} time(s).`,
    "Tests may use loopback only: 127.0.0.0/8, ::1, localhost, Unix sockets.",
    "The attempt was refused before anything was sent. Where it was made:",
    "",
    ...lines,
  ].join("\n");
}

/** Throws, naming each destination and where it was called from, if anything was refused. */
export function assertNoBlockedNetworkAttempts(): void {
  const attempts = drainBlockedNetworkAttempts();
  if (attempts.length > 0) throw new Error(describeBlockedAttempts(attempts));
}

// The code under test may swallow the refusal, so the refusal alone proves nothing: the
// test that caused it fails here, whatever the code did with the error.
afterEach(() => {
  assertNoBlockedNetworkAttempts();
});

// And whatever was tried outside a test (while a file loaded, in a beforeAll, by a child
// that outlived its test) fails the file.
afterAll(() => {
  try {
    assertNoBlockedNetworkAttempts();
  } finally {
    rmSync(logDir, { recursive: true, force: true });
  }
});
