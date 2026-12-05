#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import {
  formatMigrationReport,
  runAgentMigration,
  type MigrationSourceKind,
} from "../src/core/migrationImport.ts";

/**
 * CLI entrypoint for OpenClaw & Hermes Migration Wizard:
 *   node scripts/import-agent.ts --from openclaw|hermes --dry-run [--source <dir>] [--target <dir>] [--json] [--strict]
 *   astranavi import --from openclaw|hermes --dry-run
 *
 * Previews only. An import that writes is made with `astra import`, which records each skill,
 * sealed, in her data before writing it (`ImportedSkillRecord`); this script cannot open her
 * data, so it refuses to write rather than import skills nothing records.
 */

export interface ImportCliArgs {
  from?: MigrationSourceKind;
  sourceDir?: string;
  targetDir?: string;
  dryRun: boolean;
  json: boolean;
  strict: boolean;
  help: boolean;
  error?: string;
}

export function parseImportCliArgs(argv: readonly string[]): ImportCliArgs {
  const args = [...argv];
  // Support optional leading `import` subcommand (`astranavi import --from ...`).
  if (args[0] === "import") {
    args.shift();
  }

  const parsed: ImportCliArgs = {
    dryRun: false,
    json: false,
    strict: false,
    help: false,
  };

  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i] ?? "";
    if (tok === "--help" || tok === "-h") {
      parsed.help = true;
      continue;
    }
    if (tok === "--dry-run") {
      parsed.dryRun = true;
      continue;
    }
    if (tok === "--json") {
      parsed.json = true;
      continue;
    }
    if (tok === "--strict") {
      parsed.strict = true;
      continue;
    }
    if (tok === "--from" || tok.startsWith("--from=")) {
      const val = tok.startsWith("--from=") ? tok.slice("--from=".length) : (args[i + 1] ?? "");
      if (!tok.startsWith("--from=")) i += 1;
      const lower = val.trim().toLowerCase();
      if (lower !== "openclaw" && lower !== "hermes") {
        parsed.error = `Unsupported --from source "${val}". Expected "openclaw" or "hermes".`;
        return parsed;
      }
      parsed.from = lower;
      continue;
    }
    if (tok === "--source" || tok.startsWith("--source=")) {
      const val = tok.startsWith("--source=") ? tok.slice("--source=".length) : (args[i + 1] ?? "");
      if (!tok.startsWith("--source=")) i += 1;
      if (!val.trim()) {
        parsed.error = "--source requires a directory path.";
        return parsed;
      }
      parsed.sourceDir = val.trim();
      continue;
    }
    if (tok === "--target" || tok.startsWith("--target=")) {
      const val = tok.startsWith("--target=") ? tok.slice("--target=".length) : (args[i + 1] ?? "");
      if (!tok.startsWith("--target=")) i += 1;
      if (!val.trim()) {
        parsed.error = "--target requires a directory path.";
        return parsed;
      }
      parsed.targetDir = val.trim();
      continue;
    }
    parsed.error = `Unknown argument "${tok}".`;
    return parsed;
  }

  if (!parsed.help && !parsed.from) {
    parsed.error = "Missing required flag --from openclaw|hermes.";
  }
  return parsed;
}

const USAGE = [
  "Usage: astranavi import --from <openclaw|hermes> [options]",
  "       node scripts/import-agent.ts --from <openclaw|hermes> [options]",
  "",
  "Options:",
  "  --from <openclaw|hermes>  Source agent ecosystem to migrate",
  "  --source <dir>            Override source directory (default: ~/.openclaw or ~/.hermes)",
  "  --target <dir>            Override Astra Navi target directory",
  "  --dry-run                 Scan & preview migration without writing any files (required:",
  "                            to import, use `astra import`, which records each skill first)",
  "  --json                    Print structured JSON report",
  "  --strict                  Exit with code 1 if any security findings were blocked",
  "  -h, --help                Show this help",
].join("\n");

export async function runImportCli(
  argv: readonly string[],
  io: { stdout: (line: string) => void; stderr: (line: string) => void } = {
    stdout: (line) => console.log(line),
    stderr: (line) => console.error(line),
  },
): Promise<number> {
  const parsed = parseImportCliArgs(argv);
  if (parsed.help) {
    io.stdout(USAGE);
    return 0;
  }
  if (parsed.error || !parsed.from) {
    io.stderr(`Error: ${parsed.error ?? "Missing --from flag."}\n\n${USAGE}`);
    return 2;
  }
  if (!parsed.dryRun) {
    io.stderr(
      `Error: this script only previews an import (--dry-run). To import, run \`astra import --from ${parsed.from}\`: it records each skill, sealed, in her data before writing it, so a lost note never makes an imported skill trusted. Nothing was written.\n\n${USAGE}`,
    );
    return 2;
  }

  const report = await runAgentMigration({
    from: parsed.from,
    ...(parsed.sourceDir ? { sourceDir: parsed.sourceDir } : {}),
    ...(parsed.targetDir ? { targetDir: parsed.targetDir } : {}),
    dryRun: parsed.dryRun,
  });

  if (parsed.json) {
    io.stdout(JSON.stringify(report, null, 2));
  } else {
    io.stdout(formatMigrationReport(report));
  }

  if (parsed.strict && report.securitySummary.blocked) {
    return 1;
  }
  return 0;
}

const isDirectEntry =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectEntry) {
  const code = await runImportCli(process.argv.slice(2));
  process.exitCode = code;
}
