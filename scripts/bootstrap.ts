#!/usr/bin/env node
/**
 * Cross-platform zero-terminal setup helper for Astra Navi Desktop.
 *
 *   npm run setup -- all
 *   npm run setup -- electron
 *   npm run setup -- ocr
 *   npm run setup -- voice
 *   npm run setup -- launcher
 *   npm run setup -- browser-bridge
 *   npm run setup -- --status
 */
import {
  checkBootstrapStatus,
  runBootstrapTask,
  type BootstrapTask,
} from "../src/core/bootstrap.ts";
import { ensureElectronBinary, inspectElectronBinary } from "./ensure-electron.ts";

type CliBootstrapTask = BootstrapTask | "electron";
const VALID_TASKS = new Set<CliBootstrapTask>([
  "electron",
  "voice",
  "ocr",
  "launcher",
  "browser-bridge",
  "all",
]);
const args = process.argv.slice(2);

if (args.includes("--status")) {
  const status = await checkBootstrapStatus();
  const electron = inspectElectronBinary();
  console.log(
    JSON.stringify(
      {
        electron: {
          ready: electron.installed && electron.executable,
          detail:
            electron.installed && electron.executable
              ? `Electron runtime ready (${electron.binaryPath})`
              : (electron.reason ?? `Electron runtime missing (${electron.binaryPath})`),
        },
        ...status,
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

const dryRun = args.includes("--dry-run");
const rawTask = args.find((arg) => !arg.startsWith("-")) ?? "all";
if (!VALID_TASKS.has(rawTask as CliBootstrapTask)) {
  console.error(
    `Unknown setup task "${rawTask}". Choose one of: electron, voice, ocr, launcher, browser-bridge, all.`,
  );
  process.exit(2);
}

if (rawTask === "electron" || rawTask === "all") {
  console.log(
    `[electron] 10% — Checking Electron binary (${dryRun ? "dry-run" : "auto-provision if missing"})...`,
  );
  const electronRes = ensureElectronBinary({ checkOnly: dryRun });
  if (!electronRes.ok && !dryRun) {
    console.error(`[electron] FAILED — ${electronRes.message}`);
    process.exit(1);
  }
  console.log(
    `[electron] 100% — ${
      dryRun && !electronRes.ok ? `Dry run: would provision Electron (${electronRes.message})` : electronRes.message
    }`,
  );
  if (rawTask === "electron") {
    console.log(electronRes.message);
    process.exit(0);
  }
}

const result = await runBootstrapTask(rawTask as BootstrapTask, {
  dryRun,
  onProgress: (p) => console.log(`[${p.task}] ${p.percent}% — ${p.detail}`),
});

for (const line of result.summary) {
  console.log(line);
}
