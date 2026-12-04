import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env as hfEnv } from "@huggingface/transformers";
import { afterAll, beforeAll, beforeEach } from "vitest";

hfEnv.allowRemoteModels = false;

const rawCallerDataDir = process.env["ASTRA_NAVI_DATA_DIR"];
const hasCallerDataDir = typeof rawCallerDataDir === "string" && rawCallerDataDir.length > 0;
const callerDataDir = hasCallerDataDir ? rawCallerDataDir : undefined;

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
  process.env["ASTRA_NAVI_PASSPHRASE"] = ownedPassphrase;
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
  if (hasCallerPassphrase) {
    process.env["ASTRA_NAVI_PASSPHRASE"] = rawCallerPassphrase;
  } else if (rawCallerPassphrase === undefined) {
    delete process.env["ASTRA_NAVI_PASSPHRASE"];
  } else {
    process.env["ASTRA_NAVI_PASSPHRASE"] = rawCallerPassphrase;
  }
});
