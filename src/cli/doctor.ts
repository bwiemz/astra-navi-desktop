import {
  detectExistingCiphertextSync,
  EncryptedStore,
} from "../core/encryptedStore.ts";
import {
  runDoctor,
  type DoctorFinding,
  type DoctorOptions,
  type DoctorReport,
} from "../core/doctorFix.ts";
import { dataDir as defaultDataDir } from "../core/paths.ts";
import {
  createOsKeyringBackend,
  heldPassphraseForOwnProgram,
  PASSPHRASE_ENV,
  type OsKeyringProbeResult,
} from "../core/secrets.ts";

export interface DoctorCliStream {
  write(chunk: string): void;
  isTTY?: boolean;
}

export type DoctorCliOverrides = Omit<DoctorOptions, "fix" | "dataDir"> & {
  /** Override OS keyring probing for deterministic offline CLI tests. */
  osKeyring?: () => OsKeyringProbeResult;
};

export interface DoctorCliContext {
  positional: readonly string[];
  flags: Readonly<Record<string, string | boolean>>;
  asJson: boolean;
  out: DoctorCliStream;
  err: DoctorCliStream;
  dataDir?: string;
  osKeyring?: () => OsKeyringProbeResult;
  overrides?: DoctorCliOverrides;
}

export const DOCTOR_HELP_LINES: readonly string[] = [
  "  astra doctor [--fix] [--json]   (check sockets, downloads, service units, sealed config & pins; --fix applies safe repairs only)",
];

function badgeFor(finding: DoctorFinding): string {
  if (finding.fixed) return "[FIXED]";
  if (finding.severity === "ok") return "[OK]";
  if (finding.severity === "warn") return "[WARN]";
  return "[ERR]";
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [];
  lines.push(
    `Astra Navi Doctor (${report.fixMode ? "fix mode" : "audit mode"}) — ${report.ok ? "HEALTHY" : "ACTION REQUIRED"}`,
  );
  lines.push(`Data dir: ${report.dataDir}`);
  lines.push(`Models dir: ${report.modelsDir}`);
  lines.push("");

  for (const finding of report.findings) {
    lines.push(`${badgeFor(finding)} ${finding.title} (${finding.id})`);
    lines.push(`    ${finding.summary}`);
    if (finding.fixAction) {
      lines.push(`    Fix: ${finding.fixAction}`);
    }
    if (finding.manualAction) {
      lines.push(`    Manual action: ${finding.manualAction}`);
    }
    if (finding.details && finding.details.length > 0) {
      for (const detail of finding.details) {
        lines.push(`    - ${detail}`);
      }
    }
  }

  lines.push("");
  lines.push(
    `Summary: ${report.summary.ok} ok, ${report.summary.warn} warn, ${report.summary.error} error, ` +
      `${report.summary.fixed} fixed, ${report.summary.manualActionRequired} manual action.`,
  );
  return `${lines.join("\n")}\n`;
}

function tryOpenExistingEncryptedStore(
  targetDataDir: string,
  osKeyringProbe?: () => OsKeyringProbeResult,
): { store?: EncryptedStore; error?: unknown } {
  // Never initialize a new encrypted store or write key slots during `astra doctor`!
  const ciphertext = detectExistingCiphertextSync(targetDataDir);
  if (ciphertext.length === 0) return {};

  const held = heldPassphraseForOwnProgram()[PASSPHRASE_ENV] ?? process.env[PASSPHRASE_ENV];
  const passphrase = typeof held === "string" && held.trim().length > 0 ? held : undefined;
  const osProbe = osKeyringProbe ? osKeyringProbe() : createOsKeyringBackend();
  const keyring = osProbe.available && osProbe.keyring ? osProbe.keyring : undefined;

  if (!passphrase && !keyring) {
    // Ciphertext exists, but no unlock credential was provided in this shell.
    return {};
  }

  try {
    const store = new EncryptedStore({
      dataDir: targetDataDir,
      ...(passphrase ? { passphrase } : {}),
      ...(keyring ? { keyring } : {}),
      secretBackend: osProbe.probe,
    });
    return { store };
  } catch (error) {
    return { error };
  }
}

export async function runDoctorCommand(ctx: DoctorCliContext): Promise<number> {
  if (ctx.positional.length > 1) {
    throw new Error("Usage: astra doctor [--fix] [--json]");
  }

  const fix = ctx.flags["fix"] === true;
  const targetDataDir = ctx.dataDir ?? defaultDataDir();
  const overrides = ctx.overrides ?? {};

  let encryptedStore = overrides.encryptedStore;
  let encryptedStoreError = overrides.encryptedStoreError;

  if (encryptedStore === undefined && encryptedStoreError === undefined) {
    const opened = tryOpenExistingEncryptedStore(
      targetDataDir,
      overrides.osKeyring ?? ctx.osKeyring,
    );
    encryptedStore = opened.store;
    encryptedStoreError = opened.error;
  }

  const report = await runDoctor({
    ...overrides,
    fix,
    dataDir: targetDataDir,
    ...(encryptedStore !== undefined ? { encryptedStore } : {}),
    ...(encryptedStoreError !== undefined ? { encryptedStoreError } : {}),
  });

  if (ctx.asJson) {
    ctx.out.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    ctx.out.write(formatDoctorReport(report));
  }

  return report.ok ? 0 : 1;
}
