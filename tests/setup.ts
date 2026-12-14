// First: every other module, and everything it works out from the home folder, must see the
// test's own home, never the real one (see the file).
import { assertNoRealHomeTouches, removeOwnFolder, removeTestHome } from "./helpers/testHome.ts";
import { testLimit } from "./helpers/testLimit.ts";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { env as hfEnv } from "@huggingface/transformers";
import { afterAll, afterEach, beforeAll, beforeEach, expect } from "vitest";
import { monitorEventLoopDelay } from "node:perf_hooks";
import {
  diagNow,
  flushPipeDiag,
  pipeDiag,
  pipeDiagEnabled,
  takePipeDiagCount,
} from "../src/daemon/pipeDiag.ts";

hfEnv.allowRemoteModels = false;

const rawCallerDataDir = process.env["ASTRA_NAVI_DATA_DIR"];
const hasCallerDataDir = typeof rawCallerDataDir === "string" && rawCallerDataDir.length > 0;
const callerDataDir = hasCallerDataDir ? rawCallerDataDir : undefined;

const rawCallerWorkspace = process.env["ASTRA_NAVI_WORKSPACE"];
const hasCallerWorkspace =
  typeof rawCallerWorkspace === "string" && rawCallerWorkspace.trim().length > 0;
const callerWorkspace = hasCallerWorkspace ? rawCallerWorkspace : undefined;
const hasAnyCallerWorkspace =
  hasCallerWorkspace ||
  (typeof process.env["AI_CHAN_WORKSPACE"] === "string" &&
    process.env["AI_CHAN_WORKSPACE"].trim().length > 0) ||
  (typeof process.env["ASTRA_NAVI_WORKSPACE_DIR"] === "string" &&
    process.env["ASTRA_NAVI_WORKSPACE_DIR"].trim().length > 0) ||
  (typeof process.env["AI_CHAN_WORKSPACE_DIR"] === "string" &&
    process.env["AI_CHAN_WORKSPACE_DIR"].trim().length > 0);

const rawCallerPassphrase = process.env["ASTRA_NAVI_PASSPHRASE"];
const hasCallerPassphrase = typeof rawCallerPassphrase === "string" && rawCallerPassphrase.length > 0;
const ownedPassphrase = hasCallerPassphrase
  ? rawCallerPassphrase
  : randomBytes(32).toString("hex");

if (!hasCallerPassphrase) {
  process.env["ASTRA_NAVI_PASSPHRASE"] = ownedPassphrase;
}

let ownedTempDir: string | null = hasCallerDataDir
  ? null
  : mkdtempSync(join(tmpdir(), "astra-navi-vitest-data-"));

if (ownedTempDir) {
  process.env["ASTRA_NAVI_DATA_DIR"] = ownedTempDir;
}

let ownedWorkspaceTempDir: string | null = hasAnyCallerWorkspace
  ? null
  : mkdtempSync(join(tmpdir(), "astra-navi-vitest-ws-"));

if (ownedWorkspaceTempDir) {
  process.env["ASTRA_NAVI_WORKSPACE"] = ownedWorkspaceTempDir;
}

// Workspaces' working folders go to the user's cache folder: the tests get one of their own,
// so nothing is ever made in the real one.
const rawCallerCacheDir = process.env["ASTRA_NAVI_CACHE_DIR"];
const hasCallerCacheDir =
  typeof rawCallerCacheDir === "string" && rawCallerCacheDir.trim().length > 0;
let ownedCacheTempDir: string | null = hasCallerCacheDir
  ? null
  : mkdtempSync(join(tmpdir(), "astra-navi-vitest-cache-"));

if (ownedCacheTempDir) {
  process.env["ASTRA_NAVI_CACHE_DIR"] = ownedCacheTempDir;
}

function ensureOwnedCacheTempDir(): string {
  if (!ownedCacheTempDir || !existsSync(ownedCacheTempDir)) {
    ownedCacheTempDir = mkdtempSync(join(tmpdir(), "astra-navi-vitest-cache-"));
  }
  return ownedCacheTempDir;
}

// Files of the moment (a screen picture being read, a window-manager script) go to the
// session's runtime folder: the tests get one of their own as well, so nothing is ever made
// in the real one. A test of the real rule unsets this and points XDG_RUNTIME_DIR at a
// temporary folder.
const rawCallerRuntimeDir = process.env["ASTRA_NAVI_RUNTIME_DIR"];
const hasCallerRuntimeDir =
  typeof rawCallerRuntimeDir === "string" && rawCallerRuntimeDir.trim().length > 0;
let ownedRuntimeTempDir: string | null = hasCallerRuntimeDir
  ? null
  : mkdtempSync(join(tmpdir(), "astra-navi-vitest-runtime-"));

if (ownedRuntimeTempDir) {
  process.env["ASTRA_NAVI_RUNTIME_DIR"] = ownedRuntimeTempDir;
}

// The user's session bus, and the accessibility bus found through it, are never reached from
// a test: through them her code would read, and could act on, the windows of the real desktop
// (a run that did so once put window titles in the user's journal). Both point at a socket
// that does not exist, once per test file, so a file that needs a bus starts one of its own
// (tests/helpers/privateBus.ts) and points these at it.
const noBus = `unix:path=${join(tmpdir(), `astra-navi-vitest-no-bus-${randomBytes(6).toString("hex")}`, "socket")}`;
process.env["DBUS_SESSION_BUS_ADDRESS"] = noBus;
process.env["AT_SPI_BUS_ADDRESS"] = noBus;

function ensureOwnedRuntimeTempDir(): string {
  if (!ownedRuntimeTempDir || !existsSync(ownedRuntimeTempDir)) {
    ownedRuntimeTempDir = mkdtempSync(join(tmpdir(), "astra-navi-vitest-runtime-"));
  }
  return ownedRuntimeTempDir;
}

function ensureOwnedTempDir(): string {
  if (!ownedTempDir || !existsSync(ownedTempDir)) {
    ownedTempDir = mkdtempSync(join(tmpdir(), "astra-navi-vitest-data-"));
  }
  return ownedTempDir;
}

function ensureOwnedWorkspaceTempDir(): string {
  if (!ownedWorkspaceTempDir || !existsSync(ownedWorkspaceTempDir)) {
    ownedWorkspaceTempDir = mkdtempSync(join(tmpdir(), "astra-navi-vitest-ws-"));
  }
  return ownedWorkspaceTempDir;
}

function applyIsolatedDataDir(): void {
  hfEnv.allowRemoteModels = false;
  if (callerDataDir !== undefined) {
    process.env["ASTRA_NAVI_DATA_DIR"] = callerDataDir;
  } else {
    process.env["ASTRA_NAVI_DATA_DIR"] = ensureOwnedTempDir();
  }
  if (callerWorkspace !== undefined) {
    process.env["ASTRA_NAVI_WORKSPACE"] = callerWorkspace;
  } else if (!hasAnyCallerWorkspace) {
    process.env["ASTRA_NAVI_WORKSPACE"] = ensureOwnedWorkspaceTempDir();
  }
  process.env["ASTRA_NAVI_PASSPHRASE"] = ownedPassphrase;
  // A test that clears the passphrase must find no key, not this computer's keyring: the OS
  // keyring is never asked in a test run. Tests of the keyring code pass their own stand-ins.
  process.env["ASTRA_NAVI_NO_OS_KEYRING"] = "1";
  process.env["ASTRA_NAVI_CACHE_DIR"] = hasCallerCacheDir
    ? rawCallerCacheDir
    : ensureOwnedCacheTempDir();
  process.env["ASTRA_NAVI_RUNTIME_DIR"] = hasCallerRuntimeDir
    ? rawCallerRuntimeDir
    : ensureOwnedRuntimeTempDir();
}

beforeAll(() => {
  applyIsolatedDataDir();
});

beforeEach(() => {
  applyIsolatedDataDir();
});

// DIAG (throwaway branch, never merged): name each test for the pipe timings, and record how
// long the event loop stalled in each test that touched a pipe.
interface PipeDiagGlobals {
  __pipeDiagTest?: string;
  __pipeDiagFile?: string;
}
const diagLoop = pipeDiagEnabled() ? monitorEventLoopDelay({ resolution: 10 }) : null;
diagLoop?.enable();
let diagTestStart = 0;
beforeAll(() => {
  if (!pipeDiagEnabled()) return;
  const path = expect.getState().testPath;
  const g = globalThis as PipeDiagGlobals;
  g.__pipeDiagFile = path ? relative(process.cwd(), path) : "";
  g.__pipeDiagTest = "(beforeAll)";
});
beforeEach(() => {
  if (!pipeDiagEnabled()) return;
  const g = globalThis as PipeDiagGlobals;
  g.__pipeDiagTest = expect.getState().currentTestName ?? "";
  takePipeDiagCount();
  diagLoop?.reset();
  diagTestStart = diagNow();
});
afterEach(() => {
  if (!pipeDiagEnabled()) return;
  if (takePipeDiagCount() > 0 && diagLoop) {
    pipeDiag("test-end", {
      ms: Math.round(diagNow() - diagTestStart),
      loopMaxMs: Math.round(diagLoop.max / 1e6),
      loopP99Ms: Math.round(diagLoop.percentile(99) / 1e6),
      loopMeanMs: Math.round(diagLoop.mean / 1e6),
    });
  }
  (globalThis as PipeDiagGlobals).__pipeDiagTest = "(afterEach/afterAll)";
});

// The code under test may swallow the refusal, so the test that looked in the real home
// folder fails here, naming the path, whatever the code did with the error.
afterEach(() => {
  assertNoRealHomeTouches();
});

// Registered before the cleanup below, so it runs after it (Vitest runs these in reverse):
// whatever was looked at outside a test fails the file, and the home folder goes last. It
// stops what the file left running and waits for files to be let go (on Windows a folder
// cannot be removed before), so it is given longer than a hook's default.
afterAll(async () => {
  const file = expect.getState().testPath;
  try {
    assertNoRealHomeTouches();
  } finally {
    await removeTestHome(file === undefined ? undefined : relative(process.cwd(), file));
  }
}, testLimit(30_000));

// Never throws: Vitest runs no further cleanup once one throws, and the one above is the
// home's. The folders made in the home go with it, after what holds them is stopped.
afterAll(async () => {
  if (ownedTempDir) {
    const dirToRemove = ownedTempDir;
    ownedTempDir = null;
    await removeOwnFolder(dirToRemove);
  }
  if (ownedWorkspaceTempDir) {
    const wsToRemove = ownedWorkspaceTempDir;
    ownedWorkspaceTempDir = null;
    await removeOwnFolder(wsToRemove);
  }
  if (ownedCacheTempDir) {
    const cacheToRemove = ownedCacheTempDir;
    ownedCacheTempDir = null;
    await removeOwnFolder(cacheToRemove);
  }
  if (rawCallerCacheDir === undefined) delete process.env["ASTRA_NAVI_CACHE_DIR"];
  else process.env["ASTRA_NAVI_CACHE_DIR"] = rawCallerCacheDir;
  if (ownedRuntimeTempDir) {
    const runtimeToRemove = ownedRuntimeTempDir;
    ownedRuntimeTempDir = null;
    await removeOwnFolder(runtimeToRemove);
  }
  if (rawCallerRuntimeDir === undefined) delete process.env["ASTRA_NAVI_RUNTIME_DIR"];
  else process.env["ASTRA_NAVI_RUNTIME_DIR"] = rawCallerRuntimeDir;
  if (callerDataDir !== undefined) {
    process.env["ASTRA_NAVI_DATA_DIR"] = callerDataDir;
  } else if (rawCallerDataDir === undefined) {
    delete process.env["ASTRA_NAVI_DATA_DIR"];
  } else {
    process.env["ASTRA_NAVI_DATA_DIR"] = rawCallerDataDir;
  }
  if (callerWorkspace !== undefined) {
    process.env["ASTRA_NAVI_WORKSPACE"] = callerWorkspace;
  } else if (rawCallerWorkspace === undefined) {
    delete process.env["ASTRA_NAVI_WORKSPACE"];
  } else {
    process.env["ASTRA_NAVI_WORKSPACE"] = rawCallerWorkspace;
  }
  if (hasCallerPassphrase) {
    process.env["ASTRA_NAVI_PASSPHRASE"] = rawCallerPassphrase;
  } else if (rawCallerPassphrase === undefined) {
    delete process.env["ASTRA_NAVI_PASSPHRASE"];
  } else {
    process.env["ASTRA_NAVI_PASSPHRASE"] = rawCallerPassphrase;
  }
}, testLimit(30_000));

// DIAG: written after the pipe-owner PowerShell is let go (the hook below runs first).
afterAll(() => {
  flushPipeDiag();
});

// Registered last, so it runs first. Connecting to the daemon on Windows keeps one PowerShell for
// pipe-owner checks for a while after the last (src/daemon/windowsPipeOwner.ts); it is let go
// here, and waited for, before the home's cleanup above would stop it as something left running.
afterAll(async () => {
  if (process.platform !== "win32") return;
  try {
    const { resetWindowsPipeOwnerHelperForTest } =
      await import("../src/daemon/windowsPipeOwner.ts");
    await resetWindowsPipeOwnerHelperForTest();
  } catch (error) {
    // Never throws, for the cleanups after it; the home's cleanup stops what is left and says so.
    process.stderr.write(`\nThe pipe-owner PowerShell was not let go: ${String(error)}\n`);
  }
}, testLimit(30_000));
