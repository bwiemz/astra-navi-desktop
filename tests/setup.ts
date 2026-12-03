import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env as hfEnv } from "@huggingface/transformers";
import { afterAll, beforeAll, beforeEach } from "vitest";

hfEnv.allowRemoteModels = false;

const rawCallerDataDir = process.env["ASTRA_NAVI_DATA_DIR"];
const hasCallerDataDir = typeof rawCallerDataDir === "string" && rawCallerDataDir.length > 0;
const callerDataDir = hasCallerDataDir ? rawCallerDataDir : undefined;

let ownedTempDir: string | null = hasCallerDataDir
  ? null
  : mkdtempSync(join(tmpdir(), "astra-navi-vitest-data-"));

if (ownedTempDir) {
  process.env["ASTRA_NAVI_DATA_DIR"] = ownedTempDir;
}

function ensureOwnedTempDir(): string {
  if (!ownedTempDir || !existsSync(ownedTempDir)) {
    ownedTempDir = mkdtempSync(join(tmpdir(), "astra-navi-vitest-data-"));
  }
  return ownedTempDir;
}

function applyIsolatedDataDir(): void {
  hfEnv.allowRemoteModels = false;
  if (callerDataDir !== undefined) {
    process.env["ASTRA_NAVI_DATA_DIR"] = callerDataDir;
  } else {
    process.env["ASTRA_NAVI_DATA_DIR"] = ensureOwnedTempDir();
  }
}

beforeAll(() => {
  applyIsolatedDataDir();
});

beforeEach(() => {
  applyIsolatedDataDir();
});

afterAll(() => {
  if (ownedTempDir) {
    const dirToRemove = ownedTempDir;
    ownedTempDir = null;
    rmSync(dirToRemove, { recursive: true, force: true });
  }
  if (callerDataDir !== undefined) {
    process.env["ASTRA_NAVI_DATA_DIR"] = callerDataDir;
  } else if (rawCallerDataDir === undefined) {
    delete process.env["ASTRA_NAVI_DATA_DIR"];
  } else {
    process.env["ASTRA_NAVI_DATA_DIR"] = rawCallerDataDir;
  }
});
