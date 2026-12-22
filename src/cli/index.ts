#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface, type Interface as ReadlineInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  exportAnlifeBundle,
  importAnlifeBundle,
  openAnlifeStoresForDataDir,
  verifyAnlifeBundle,
} from "../core/anlifeBundle.ts";
import { SEALED_CONFIG_PATHS } from "../core/configSecrets.ts";
import {
  isLockedDefaultRuleId,
  type DataRoutingRule,
  type RoutingMode,
} from "../core/dataRoutingPolicy.ts";
import { dataDir } from "../core/paths.ts";
import { realClock, type RepairClock } from "../core/selfRepair/clock.ts";
import {
  REPAIR_GLANCE_MS,
  RepairCallLate,
  withRepairDeadline,
} from "../core/selfRepair/deadline.ts";
import type { RepairJob } from "../core/selfRepair/journal.ts";
import { partLabel } from "../core/selfRepair/labels.ts";
import { engineHoldLine, summaryRow, targetOf } from "../core/selfRepair/report.ts";
import {
  diffSessionVcr,
  loadSessionVcrCassette,
  purgeSessionVcrCassettes,
  replaySessionVcr,
} from "../core/replay.ts";
import type { ProviderKind } from "../core/providers/types.ts";
import { floatToPcm16le, wavFromPcm16le } from "../core/voice/pcm16.ts";
import { offMachineConsentKey } from "../core/openaiBackend.ts";
import { EncryptedStore, KeyUnavailableError, RECOVERY_KEY_PENDING_NOTICE } from "../core/encryptedStore.ts";
import { writeExportFile } from "../core/exportFiles.ts";
import {
  requireSingleConnectorKind,
  type ConnectorScopePrompt,
  type ConnectorStatusView,
} from "../core/memoryConnectors/types.ts";
import type { ConnectorPurgeResult } from "../core/memoryConnectors/index.ts";
import type { ImportedSkillEntry } from "../core/importedSkillRecord.ts";
import {
  herRecordsOpenElsewhere,
  recoverEncryptedStoreAccess,
  shouldPromptRecoveryKey,
} from "../core/keyRecovery.ts";
import {
  createOsKeyringBackend,
  heldPassphraseForOwnProgram,
  holdPassphraseOutOfEnvironment,
  type OsKeyringProbeResult,
} from "../core/secrets.ts";
import { HER_COMMAND_ENV } from "../core/shell.ts";
import { withoutSecrets } from "../core/secrets.ts";
import {
  formatMigrationReport,
  runAgentMigration,
  type MigrationSourceKind,
} from "../core/migrationImport.ts";
import {
  DaemonIpcClient,
  DaemonNotRunningError,
  resolveLocalIpcPrincipal,
} from "../daemon/ipcServer.ts";
import {
  aboutSize,
  HELPER_MODEL_KEYS,
  helperModelSizeMb,
  isHelperModelKey,
  type HelperModelStatus,
} from "../core/helperModels.ts";
import { DEFAULT_TURN_BUDGETS } from "../core/turnBudget.ts";
import { formatChatModelError } from "../daemon/bootstrap/chatDispatch.ts";
import { AstraDaemon, type RecallModelStatus } from "../daemon/runtime.ts";
import {
  generateServiceUnit,
  installServiceUnit,
  uninstallServiceUnit,
} from "../daemon/serviceUnits.ts";
import {
  CUSTOM_MODELS_HELP_LINES,
  isCustomModelsSubcommand,
  runCustomModelsCommand,
  type CustomModelsCliOverrides,
} from "./customModels.ts";
import {
  DOCTOR_HELP_LINES,
  runDoctorCommand,
  type DoctorCliOverrides,
} from "./doctor.ts";

export interface CliOutputStream {
  write(chunk: string): void;
  isTTY?: boolean;
}

export interface CliDeps {
  stdout?: CliOutputStream;
  stderr?: CliOutputStream;
  stdin?: NodeJS.ReadableStream;
  createClient?: () => DaemonIpcClient;
  /** The clock `astra repairs` words its times against (tests pin it). */
  now?: () => number;
  /**
   * The clock calls to her daemon give up by: the recovery-key reminder's, and those of
   * `astra repairs` and `astra repair` (tests pin it).
   */
  repairClock?: RepairClock;
  createDaemon?: () => AstraDaemon;
  spawnDetachedDaemon?: (cliPath: string) => number | undefined;
  /** Her data folder, for commands that work on it without a daemon (`dataDir()` if not given). */
  dataDir?: string;
  /** The OS keyring, as `createOsKeyringBackend` finds it (for tests: never the real one). */
  osKeyring?: () => OsKeyringProbeResult;
  /** Optional custom-model / ResourceGovernor overrides for standalone CLI & offline tests. */
  customModels?: CustomModelsCliOverrides;
  /** Optional fail-closed doctor diagnostic overrides for offline tests. */
  doctor?: DoctorCliOverrides;
}

interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | boolean>;
  multiFlags: Record<string, string[]>;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const multiFlags: Record<string, string[]> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        const key = arg.slice(2, eq);
        const val = arg.slice(eq + 1);
        flags[key] = val;
        (multiFlags[key] ??= []).push(val);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (
          next !== undefined &&
          !next.startsWith("-") &&
          key !== "json" &&
          key !== "fix" &&
          key !== "foreground" &&
          key !== "standalone" &&
          key !== "dry-run" &&
          key !== "consent-remote" &&
          key !== "yes-remote" &&
          key !== "confirm-scope" &&
          key !== "apply-soul" &&
          key !== "apply-memories" &&
          key !== "apply-mcp" &&
          key !== "secret-stdin" &&
          key !== "stdin" &&
          key !== "json-stdin" &&
          key !== "clear-secret" &&
          key !== "strict" &&
          key !== "show-secrets" &&
          key !== "passphrase" &&
          key !== "yes" &&
          key !== "activate" &&
          key !== "delete-files" &&
          key !== "verbose" &&
          key !== "help"
        ) {
          flags[key] = next;
          (multiFlags[key] ??= []).push(next);
          i += 1;
        } else {
          flags[key] = true;
        }
      }
      continue;
    }
    if (arg === "-h") {
      flags["help"] = true;
      continue;
    }
    positional.push(arg);
  }
  return { positional, flags, multiFlags };
}

const REPAIR_TARGET_FORMS =
  "Targets: brain, voice:daemon, hearing:daemon, mcp:<id> (voice:desktop and hearing:desktop are repaired by the desktop app).";
/** G23: how to send her replies back to her brain's server, after the hold's line. */
const RETRY_SERVER_LINE = "To try her brain's server again: astra repair retry brain";
/** On stderr, once a self-repair call has gone unanswered for a moment. */
export const REPAIR_STILL_WAITING_LINE = "Still waiting for her daemon to answer…\n";
/** G23: `astra status`, while her built-in engine stands in for her brain's server. */
const BUILT_IN_STANDING_IN_LINE = `Her built-in engine is answering in place of her brain's server, which wouldn't start. ${RETRY_SERVER_LINE}`;

function printHelp(out: CliOutputStream): void {
  out.write(
    [
      "Astra Navi CLI (astra)",
      "",
      "Usage:",
      "  astra health [--json]",
      "  astra status [--json]",
      "  astra repairs [--json]   (what she has repaired in herself, and is repairing)",
      "  astra repair stop|retry <brain|voice:daemon|hearing:daemon|mcp:<id>>",
      ...DOCTOR_HELP_LINES,
      "  astra chat [message] [--task <id>] [--model <provider:model>] [--consent-remote] [--dry-run] [--standalone] [--json]",
      "  astra run <prompt> [--task <id>] [--model <provider:model>] [--consent-remote] [--auto-approve allow|deny] [--dry-run] [--json]",
      "  astra models list [--json]",
      "  astra models bind <taskId> <provider:modelId>",
      "  astra models unbind <taskId>",
      `  astra models recall [status | download] [--json]   (download: ${aboutSize(helperModelSizeMb("recall"))} from Hugging Face)`,
      "  astra say <text> --out <file.wav> [--voice <name>] [--language <code>] [--json]   (her voice, to a sound file)",
      "  astra models helpers [--json]   (the helper models: which are here, which may be downloaded, sizes)",
      `  astra models helpers download <${HELPER_MODEL_KEYS.join("|")}>... [--json]`,
      ...CUSTOM_MODELS_HELP_LINES,
      "  astra routing get [--json]",
      "  astra routing lock-local <glob>",
      "  astra routing allow <glob> <local-only|local-or-lan|cloud-redacted|cloud-allowed>",
      "  astra exclusions list [--json]",
      "  astra exclusions add [--app <name>] [--url <pattern>] [--path <glob>] [--reason <text>] [--json]",
      "  astra exclusions remove <id> [--json]",
      "  astra offline status [--json]",
      "  astra offline on | off | check | auto <on|off> | replay [--json]",
      "  astra vcr replay <cassette.vcr.json[.gz]> [--json]",
      "  astra vcr diff <baseline.vcr.json[.gz]> <candidate.vcr.json[.gz]> [--json]",
      "  astra vcr purge <dir> [--session <id>] [--cassette <id>] --yes [--json]",
      "  astra mcp pending | approve <serverId> --fingerprint <f> | reset-pins --yes [--json]",
      "  astra plugin list | pending | approve <id> [--fingerprint <f>] | revoke <id> [--json]",
      "  astra plugin connections [list] [<id>] [--json]",
      "  astra plugin connections set <id> <connection> [--address <a>] [--secret-stdin | --secret-env <NAME>] [--clear-secret] [--replaces <a>]",
      "  astra plugin connections remove <id> <connection> [<address>]  |  test <id> <connection> [<address>]",
      "  astra connectors list | scope <kind> | enable <kind> [--source <path>...] [--confirm-scope] | disable <kind> | ingest <kind> | search <query> | purge <kind> --yes | forget <item-id> | set-aside [purge --yes] [--json]",
      "  astra dream status | enable | disable | run [--json]",
      "  astra memory review [keep <id> | both <id> | edit <id> <text> | restore <id>] [--json]",
      "  astra memory export [--format jsonld|yaml|markdown] [--out <file>] | import <file> [--json]",
      "  astra sync status | run [--json]",
      "  astra sync pair-code | pair --endpoint <url> --code <code> [--label <name>] | unpair <nodeId>",
      "  astra import --from <openclaw|hermes> [--source <dir>] [--target <dir>] [--dry-run] [--apply-soul] [--apply-memories] [--strict] [--json]",
      "  astra workflow list | diff <id> [vA] [vB] | export <id> [out] | run <id> [--params <json>] [--dry-run] [--approve-steps <ids>] | cancel <id|runId> | ratify <id> | remove <id> | import <path> [--json]",
      "  astra queue list | enqueue <title> [--task <text>] [--workflow <id>] [--priority <n>] [--workspace <id>] [--params <json>] [--dry-run] | pause <id> | resume <id> | cancel <id> [--json]",
      "  astra config show [--show-secrets] | get <path> [--show-secrets] | set <path> <json> | rejected [--show-secrets]",
      "  astra recovery-key new [--ack]   (shows a new recovery key, in a terminal only)",
      "  astra recovery-key use [--passphrase]   (unlocks her data with your recovery key, typed or piped in, never as an argument)",
      "  astra skills own <folder> --yes   (an imported skill loads as yours from her next start; in a terminal only)",
      "  astra daemon start [--foreground] | stop | status [--json]   (status exits 0 running, 1 not running, 2 cannot tell)",
      "  astra daemon unit print [--platform linux|darwin|win32]",
      "  astra daemon unit install [--platform linux|darwin|win32]",
      "  astra daemon unit uninstall [--platform linux|darwin|win32]",
      "",
    ].join("\n"),
  );
}

/**
 * While a recovery key has not been confirmed as saved, every command run in a terminal says
 * so in one line. The line never holds the key, and nothing is written to a pipe, a log or a
 * service journal; `astra recovery-key new` shows a key, in a terminal only.
 */
function remindOfPendingRecoveryKey(pending: boolean, err: CliOutputStream): void {
  if (pending && err.isTTY === true) err.write(`${RECOVERY_KEY_PENDING_NOTICE}\n`);
}

/**
 * Whether her daemon is running, as far as can be told by connecting `client` to it:
 * "connected" (to hers, checked), "none" (certainly nothing there), or "unknown", with why: an
 * endpoint that answered but was not shown to be hers, a check that failed or timed out, a token
 * that could not be read. "unknown" is never taken for "none": what needs her daemon stopped
 * refuses, and no copy of her of its own is started beside one that may be running. The client
 * is closed unless it connected.
 */
async function reachDaemon(
  client: DaemonIpcClient,
): Promise<{ state: "connected" } | { state: "none" } | { state: "unknown"; why: string }> {
  try {
    await client.connect();
    return { state: "connected" };
  } catch (error) {
    await client.close().catch(() => undefined);
    if (error instanceof DaemonNotRunningError) return { state: "none" };
    return { state: "unknown", why: error instanceof Error ? error.message : String(error) };
  }
}

/** The line said when it cannot be told whether her daemon is running. */
function cannotTellWhetherRunning(why: string): string {
  return `Could not tell whether Astra Navi is running (${why}).`;
}

async function remindOfPendingRecoveryKeyVia(
  client: DaemonIpcClient,
  err: CliOutputStream,
  clock: RepairClock,
): Promise<void> {
  if (err.isTTY !== true) return;
  try {
    // A reminder only: a daemon that does not answer it soon must not hold up the command.
    const asked = client.call("recoveryKey.status");
    const status = (await withRepairDeadline("recoveryKey.status", asked, clock, {
      ms: REPAIR_GLANCE_MS,
    })) as {
      pending?: unknown;
      hasSavedUserData?: unknown;
      shouldPrompt?: unknown;
    } | null;
    const shouldRemind =
      typeof status?.shouldPrompt === "boolean"
        ? status.shouldPrompt
        : shouldPromptRecoveryKey(status?.hasSavedUserData === true, {
            recoveryKeyPending: status?.pending === true,
          });
    remindOfPendingRecoveryKey(shouldRemind, err);
  } catch {
    // A daemon from before this call: no reminder.
  }
}

/** Waits for the user to press Enter; false when the input ends first. */
async function waitForEnter(input: NodeJS.ReadableStream): Promise<boolean> {
  const rl = createInterface({ input });
  try {
    return await new Promise<boolean>((resolveAnswer) => {
      rl.once("line", () => resolveAnswer(true));
      rl.once("close", () => resolveAnswer(false));
    });
  } finally {
    rl.close();
  }
}

function recoveryKeyBlock(recoveryKey: string): string {
  return [
    "",
    "========================= NEW RECOVERY KEY =========================",
    recoveryKey,
    "Write this down or keep it in a password manager. If this computer's",
    "keyring or your passphrase is lost, or you move to a new computer,",
    "it is the only way to open your memories. It is not stored anywhere,",
    "and the previous recovery key no longer works.",
    "====================================================================",
    "",
  ].join("\n");
}

/**
 * Secrets read from standard input one line at a time: from a terminal, with nothing echoed;
 * piped in, line after line. One reader for the whole command, so a line piped in ahead of
 * its question is kept for it rather than lost.
 */
class SecretLines {
  private readonly rl: ReadlineInterface;
  private readonly queued: string[] = [];
  private waiter: ((line: string | null) => void) | null = null;
  private ended = false;

  constructor(input: NodeJS.ReadableStream, terminal: boolean) {
    // What is typed is echoed to this, which keeps none of it.
    const muted = new Writable({
      write(_chunk, _encoding, done) {
        done();
      },
    });
    this.rl = createInterface({ input, output: muted, terminal });
    this.rl.on("line", (line: string) => {
      const waiter = this.waiter;
      if (waiter) {
        this.waiter = null;
        waiter(line);
      } else {
        this.queued.push(line);
      }
    });
    this.rl.on("close", () => {
      this.ended = true;
      const waiter = this.waiter;
      this.waiter = null;
      waiter?.(null);
    });
  }

  /** The next line, or null once the input has ended. */
  next(): Promise<string | null> {
    const line = this.queued.shift();
    if (line !== undefined) return Promise.resolve(line);
    if (this.ended) return Promise.resolve(null);
    return new Promise((resolveLine) => {
      this.waiter = resolveLine;
    });
  }

  close(): void {
    this.rl.close();
  }
}

/**
 * `astra recovery-key use`: unlocks her data with the recovery key, typed in a terminal (not
 * shown) or piped in, never taken from the command line, and leaves it opening by the usual
 * means: the data key goes into this computer's OS keyring, or, where there is no usable one
 * (or with `--passphrase`), it is wrapped by a new passphrase the user chooses. Both are on the
 * disk before this says it is done. Refused while her data is open in another of her programs,
 * since those keep using the key they opened it with.
 */
async function runRecoveryKeyUse(
  deps: CliDeps,
  positional: readonly string[],
  flags: Record<string, string | boolean>,
): Promise<number> {
  const err = deps.stderr ?? process.stderr;
  const out = deps.stdout ?? process.stdout;
  const nothingChanged = "Nothing was changed.";
  if (
    positional.length > 2 ||
    flags["key"] !== undefined ||
    flags["recovery-key"] !== undefined ||
    // `--passphrase` is a switch: `--passphrase=<text>` puts a passphrase on the command line.
    typeof flags["passphrase"] === "string"
  ) {
    err.write(
      `A recovery key given on the command line can be read by other programs and stays in the shell's history. Run astra recovery-key use and type it when asked, or pipe it in. ${nothingChanged}\n`,
    );
    return 1;
  }
  const dir = deps.dataDir ?? dataDir();

  // Another of her programs on this data keeps sealing with the key it has: it must be stopped,
  // and known to be. One that cannot be told about counts as running.
  const client = deps.createClient ? deps.createClient() : new DaemonIpcClient();
  const reached = await reachDaemon(client);
  await client.close().catch(() => undefined);
  if (reached.state === "connected") {
    err.write(
      `Astra Navi is running (the app or her background service). Quit the app or run astra daemon stop, then run astra recovery-key use again. ${nothingChanged}\n`,
    );
    return 1;
  }
  if (reached.state === "unknown") {
    err.write(
      `${cannotTellWhetherRunning(reached.why)} Quit the app or run astra daemon stop, then run astra recovery-key use again. ${nothingChanged}\n`,
    );
    return 1;
  }
  if (herRecordsOpenElsewhere(dir)) {
    err.write(
      `Her records (her.db) are open in another of her programs (the app, her background service, or another astra command). Close it, then run astra recovery-key use again. ${nothingChanged}\n`,
    );
    return 1;
  }

  const osKeyring = deps.osKeyring ? deps.osKeyring() : createOsKeyringBackend();
  const keyring = osKeyring.available && osKeyring.keyring ? osKeyring.keyring : null;
  const askPassphrase = keyring === null || flags["passphrase"] === true;

  const stdinStream = deps.stdin ?? process.stdin;
  const terminal = (stdinStream as { isTTY?: boolean }).isTTY === true;
  const lines = new SecretLines(stdinStream, terminal);
  let recoveryKey: string;
  let newPassphrase: string | undefined;
  try {
    if (terminal) err.write("Recovery key (ANRK1-…; not shown as you type): ");
    const typed = await lines.next();
    if (terminal) err.write("\n");
    if (typed === null || typed.trim() === "") {
      err.write(`No recovery key was given. ${nothingChanged}\n`);
      return 1;
    }
    recoveryKey = typed.trim();
    if (askPassphrase) {
      if (keyring === null) {
        if (osKeyring.reason !== undefined) err.write(`${osKeyring.reason}\n`);
        err.write(
          "This computer has no usable OS keyring to keep her data key in, so it will be protected by a new passphrase of your choosing.\n",
        );
      }
      if (terminal) err.write("New passphrase for her data (not shown): ");
      const first = await lines.next();
      if (terminal) err.write("\n");
      if (first === null || first.trim() === "") {
        err.write(`No new passphrase was given. ${nothingChanged}\n`);
        return 1;
      }
      if (terminal) {
        err.write("The same passphrase again: ");
        const again = await lines.next();
        err.write("\n");
        if (again !== first) {
          err.write(`The two passphrases are not the same. ${nothingChanged}\n`);
          return 1;
        }
      }
      newPassphrase = first;
    }
  } finally {
    lines.close();
  }

  let recovered: Awaited<ReturnType<typeof recoverEncryptedStoreAccess>>;
  try {
    recovered = await recoverEncryptedStoreAccess({
      dataDir: dir,
      recoveryKey,
      ...(keyring !== null
        ? { keyring, secretBackend: osKeyring.probe }
        : { secretBackend: osKeyring.probe }),
      ...(newPassphrase !== undefined ? { newPassphrase } : {}),
    });
  } catch (error) {
    // The message never holds the key: it says what did not match, or what is needed.
    err.write(
      `The recovery key did not unlock her data: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
  out.write("Her data is unlocked with your recovery key.\n");
  if (recovered.reboundToKeyring) {
    out.write("Its key is kept in this computer's OS keyring again: she starts as usual.\n");
  }
  if (recovered.passphraseSet) {
    out.write(
      "It is now protected by the passphrase you chose as well: start her with ASTRA_NAVI_PASSPHRASE set to it.\n",
    );
  }
  remindOfPendingRecoveryKey(recovered.store.isRecoveryKeyPending(), err);
  return 0;
}

async function withClientOrStandalone<T>(
  deps: CliDeps,
  standaloneOnly: boolean,
  onClient: (client: DaemonIpcClient) => Promise<T>,
  onDaemon: (daemon: AstraDaemon) => Promise<T>,
  remind = true,
): Promise<{ via: "daemon" | "standalone"; result: T }> {
  const err = deps.stderr ?? process.stderr;
  if (!standaloneOnly) {
    const client = deps.createClient ? deps.createClient() : new DaemonIpcClient();
    const reached = await reachDaemon(client);
    if (reached.state === "unknown") {
      // Her own copy beside a daemon that may be running would work on her data alongside it.
      throw new Error(
        `${cannotTellWhetherRunning(reached.why)} Nothing was done: no copy of her of its own is started beside one that may be running. Try again; if this goes on, quit the app or run astra daemon stop first.`,
      );
    }
    if (reached.state === "connected") {
      try {
        if (remind) await remindOfPendingRecoveryKeyVia(client, err, deps.repairClock ?? realClock);
        const result = await onClient(client);
        return { via: "daemon", result };
      } finally {
        await client.close().catch(() => undefined);
      }
    }
    // Certainly no daemon. Another of her programs may still have her records open (the app,
    // or another astra command running her on its own): a second of her started here would work
    // on the same data beside it, unseen by it. Stop instead.
    if (herRecordsOpenElsewhere(deps.dataDir ?? dataDir())) {
      throw new Error(
        "Her records are open in another of her programs (the app, her background service, or another astra command), and no daemon of hers answered. Nothing was done. Try again, or close that program and run the command again.",
      );
    }
  }

  return { via: "standalone", result: await withStandaloneDaemon(deps, onDaemon, remind) };
}

/** Runs `onDaemon` with a daemon of this process's own, never one reached over its socket. */
async function withStandaloneDaemon<T>(
  deps: CliDeps,
  onDaemon: (daemon: AstraDaemon) => Promise<T>,
  remind = true,
): Promise<T> {
  const err = deps.stderr ?? process.stderr;
  const daemon = deps.createDaemon
    ? deps.createDaemon()
    : new AstraDaemon({ startIpcServer: false, skipBackgroundTimers: true });
  await daemon.start();
  if (remind) {
    remindOfPendingRecoveryKey(
      shouldPromptRecoveryKey(daemon.hasSavedUserData(), {
        recoveryKeyPending: daemon.getEncryptedStore()?.isRecoveryKeyPending() === true,
      }),
      err,
    );
  }
  try {
    return await onDaemon(daemon);
  } finally {
    await daemon.stop();
  }
}

function parseProviderModelSpec(spec: string): { provider: ProviderKind; modelId: string } {
  const colon = spec.indexOf(":");
  if (colon <= 0) {
    throw new Error(`Model spec must be <provider:modelId> (got "${spec}").`);
  }
  const provider = spec.slice(0, colon).trim() as ProviderKind;
  const modelId = spec.slice(colon + 1).trim();
  const valid: readonly ProviderKind[] = ["local-llama", "mlx", "openai", "anthropic", "gemini"];
  if (!valid.includes(provider) || !modelId) {
    throw new Error(`Invalid provider or model in "${spec}".`);
  }
  return { provider, modelId };
}

/**
 * Where readline shows its prompts: the CLI's own output, so that they go wherever everything
 * else it prints goes (a terminal, or the stream a caller passed in).
 */
function promptOutputFor(out: CliOutputStream): NodeJS.WritableStream {
  if (out === process.stdout) return process.stdout;
  return new Writable({
    write(chunk: Buffer | string, _encoding, done) {
      out.write(chunk.toString());
      done();
    },
  });
}

/**
 * The lines typed into the interactive chat, none of them lost.
 *
 * readline hands a line to `question()` only while one is waiting. A line that arrives at any
 * other moment, such as the next message typed while a reply is still coming in, is emitted as
 * "line" and, with nobody listening, dropped. So every line is kept here as it arrives.
 */
class ChatLines {
  private readonly rl: ReadlineInterface;
  private readonly queued: string[] = [];
  private waiter: ((line: string | null) => void) | null = null;
  private ended = false;

  constructor(rl: ReadlineInterface) {
    this.rl = rl;
    rl.on("line", (line: string) => {
      const waiter = this.waiter;
      if (waiter) {
        this.waiter = null;
        waiter(line);
      } else {
        this.queued.push(line);
      }
    });
    rl.on("close", () => {
      this.ended = true;
      const waiter = this.waiter;
      this.waiter = null;
      waiter?.(null);
    });
  }

  /** Shows `prompt` and gives the oldest line not yet read; null once input has ended. */
  next(prompt: string): Promise<string | null> {
    const line = this.queued.shift();
    if (line !== undefined) {
      this.show(prompt);
      return Promise.resolve(line);
    }
    return this.wait(prompt);
  }

  /**
   * Shows `question` and gives the first line typed after it; null once input has ended.
   * Lines typed before the question was shown stay queued for `next()`: an answer counts only
   * when it was given to a question that had been seen.
   */
  answer(question: string): Promise<string | null> {
    return this.wait(question);
  }

  private wait(prompt: string): Promise<string | null> {
    if (this.ended) return Promise.resolve(null);
    return new Promise((resolve) => {
      this.waiter = resolve;
      this.show(prompt);
    });
  }

  private show(prompt: string): void {
    this.rl.setPrompt(prompt);
    this.rl.prompt();
  }
}

export async function runCli(
  argv: readonly string[],
  deps: CliDeps = {},
): Promise<number> {
  const out = deps.stdout ?? process.stdout;
  const err = deps.stderr ?? process.stderr;
  const { positional, flags, multiFlags } = parseArgs(argv);
  const asJson = flags["json"] === true;
  const standalone = flags["standalone"] === true;

  if (flags["help"] === true || positional.length === 0 || positional[0] === "help") {
    printHelp(out);
    return 0;
  }

  const cmd = positional[0];
  const sub = positional[1];

  try {
    if (cmd === "doctor") {
      return await runDoctorCommand({
        positional,
        flags,
        asJson,
        out,
        err,
        ...(deps.dataDir !== undefined ? { dataDir: deps.dataDir } : {}),
        ...(deps.osKeyring !== undefined ? { osKeyring: deps.osKeyring } : {}),
        ...(deps.doctor !== undefined ? { overrides: deps.doctor } : {}),
      });
    }

    // Her settings are sealed on disk (config.enc), so no editor can open them: this reads
    // and changes them. Keys, tokens and passwords are hidden unless --show-secrets is given.
    if (cmd === "config") {
      const showSecrets = flags["show-secrets"] === true;
      if (sub === "show" || sub === undefined) {
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("config.show", { showSecrets }),
          (d) => Promise.resolve(d.configView({ showSecrets })),
        );
        out.write(`${JSON.stringify(result, null, 2)}\n`);
        return 0;
      }
      if (sub === "get") {
        const path = positional[2] ?? "";
        if (!path) throw new Error("Usage: astra config get <path> [--show-secrets]");
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("config.get", { path, showSecrets }),
          (d) => Promise.resolve({ path, value: d.configGet(path, { showSecrets }) }),
        );
        const value = (result as { value?: unknown } | null)?.value;
        out.write(`${JSON.stringify(asJson ? { path, value } : value, null, 2)}\n`);
        return 0;
      }
      if (sub === "set") {
        const path = positional[2] ?? "";
        const given = positional[3];
        const fromStdin = flags["stdin"] === true;
        const jsonFromStdin = flags["json-stdin"] === true;
        const ways = [given !== undefined, fromStdin, jsonFromStdin].filter(Boolean).length;
        if (!path || ways !== 1 || positional.length > 4) {
          throw new Error(
            [
              'Usage: astra config set <path> <json>   (the value is JSON: \'"text"\', 42, true, null, \'["a","b"]\')',
              "       astra config set <path> --stdin        (a text, typed or piped in: for keys and tokens)",
              "       astra config set <path> --json-stdin   (JSON, piped in: for a value with tokens inside it)",
            ].join("\n"),
          );
        }
        let value: unknown;
        if (given === undefined) {
          const chunks: Buffer[] = [];
          for await (const chunk of deps.stdin ?? process.stdin) {
            chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer));
          }
          const typed = Buffer.concat(chunks)
            .toString("utf8")
            .replace(/\r?\n$/, "");
          if (!typed) {
            throw new Error(
              "Nothing arrived on standard input. Type or pipe the value in, then try again. Nothing was saved.",
            );
          }
          if (fromStdin) {
            value = typed;
          } else {
            try {
              value = JSON.parse(typed);
            } catch {
              throw new Error("The value must be JSON, and that is not. Nothing was saved.");
            }
          }
        } else {
          try {
            value = JSON.parse(given);
          } catch {
            throw new Error(
              `The value must be JSON, and that is not. For a text, quote it twice: astra config set ${path} '"..."'. Nothing was saved.`,
            );
          }
          // A key on the command line is shown to other programs and kept in the shell's
          // history. Clearing one (null or an empty text) says nothing, so that is taken.
          if (path in SEALED_CONFIG_PATHS && typeof value === "string" && value !== "") {
            throw new Error(
              `A key or token given as an argument is visible to other programs and stays in the shell's history. Use: astra config set ${path} --stdin (then type or pipe it in). Nothing was saved.`,
            );
          }
        }
        const { via, result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("config.set", { path, value }),
          (d) => d.configSet(path, value),
        );
        const saved = (result as { value?: unknown } | null)?.value;
        if (asJson) {
          out.write(`${JSON.stringify({ via, path, value: saved }, null, 2)}\n`);
        } else {
          out.write(`Saved ${path} = ${JSON.stringify(saved)}\n`);
          out.write(
            via === "daemon"
              ? "Routing, listeners and connectors follow at once; anything else takes it at the next start.\n"
              : "It takes effect the next time Astra Navi or her daemon starts.\n",
          );
        }
        return 0;
      }
      if (sub === "rejected") {
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("config.rejected", { showSecrets }),
          (d) => d.rejectedConfig({ showText: showSecrets }),
        );
        const rejected = (Array.isArray(result) ? result : []) as {
          at: string;
          from: string;
          why: string;
          text?: string;
        }[];
        if (asJson) {
          out.write(`${JSON.stringify(rejected, null, 2)}\n`);
        } else if (rejected.length === 0) {
          out.write("No settings file has been set aside.\n");
        } else {
          for (const entry of rejected) {
            out.write(`--- ${entry.from}, set aside ${entry.at}\nWhy: ${entry.why}\n`);
            if (entry.text !== undefined) out.write(`${entry.text}\n`);
          }
          if (!showSecrets) {
            out.write(
              "The text of each file is kept sealed, as it can hold keys and tokens. Add --show-secrets to print it.\n",
            );
          }
        }
        return 0;
      }
      throw new Error(
        "Usage: astra config show [--show-secrets] | get <path> [--show-secrets] | set <path> <json> | rejected [--show-secrets]",
      );
    }

    if (cmd === "recovery-key") {
      if (sub === "use") return await runRecoveryKeyUse(deps, positional, flags);
      if (sub !== "new") {
        throw new Error("Usage: astra recovery-key new [--ack] | use [--passphrase]");
      }
      // The key is a secret: written to a terminal only, never to a pipe, log or journal.
      if (err.isTTY !== true) {
        err.write(
          "astra recovery-key new shows a secret, so it only writes to a terminal, and stderr is not one here. Nothing was changed.\n",
        );
        return 1;
      }
      const stdinStream = deps.stdin ?? process.stdin;
      const showAndConfirm = async (
        make: () => Promise<string>,
        acknowledge: (recoveryKey: string) => Promise<boolean>,
      ): Promise<number> => {
        const recoveryKey = await make();
        err.write(recoveryKeyBlock(recoveryKey));
        let confirmed = flags["ack"] === true;
        if (!confirmed && (stdinStream as { isTTY?: boolean }).isTTY === true) {
          err.write("Press Enter once it is saved (Ctrl+C leaves it unconfirmed): ");
          confirmed = await waitForEnter(stdinStream);
          err.write("\n");
        }
        if (!confirmed) {
          err.write(
            "Not confirmed as saved, so Astra Navi will keep reminding you. Run `astra recovery-key new` again once you can save it.\n",
          );
          return 1;
        }
        if (!(await acknowledge(recoveryKey))) {
          err.write(
            "That recovery key was replaced in the meantime, so it was not recorded as saved. Run `astra recovery-key new` again.\n",
          );
          return 1;
        }
        err.write("Recovery key recorded as saved.\n");
        return 0;
      };
      const { result } = await withClientOrStandalone(
        deps,
        standalone,
        (c) =>
          showAndConfirm(
            async () => {
              const made = (await c.call("recoveryKey.new")) as { recoveryKey?: unknown } | null;
              if (typeof made?.recoveryKey !== "string") {
                throw new Error("The running daemon did not return a recovery key.");
              }
              return made.recoveryKey;
            },
            async (recoveryKey) => {
              const res = (await c.call("recoveryKey.ack", { recoveryKey })) as {
                acknowledged?: unknown;
              } | null;
              return res?.acknowledged === true;
            },
          ),
        (d) => {
          const enc = d.getEncryptedStore();
          if (!enc) throw new Error("Encrypted storage is not available.");
          return showAndConfirm(
            () => Promise.resolve(enc.createNewRecoveryKey()),
            (recoveryKey) => Promise.resolve(enc.acknowledgeRecoveryKey(recoveryKey)),
          );
        },
        false,
      );
      return result;
    }

    // A skill recorded as imported stays untrusted for good; this gives one back to the user.
    // It runs only in this process: there is no RPC, local API route, tool or plugin entry for
    // it, and a command of hers that would start it is shown to the user first. The terminal,
    // ASTRA_NAVI_HER_COMMAND, --yes and import-note checks below guard against running it by
    // accident or from a script; a program running as the user's account can get past them.
    if (cmd === "skills") {
      const folder = positional[2];
      if (sub !== "own" || folder === undefined || positional.length > 3) {
        throw new Error("Usage: astra skills own <folder> --yes");
      }
      const stdinStream = deps.stdin ?? process.stdin;
      if ((stdinStream as { isTTY?: boolean }).isTTY !== true || out.isTTY !== true) {
        err.write(
          "astra skills own runs only in a terminal you type in (its input and output both a terminal). Nothing was changed.\n",
        );
        return 1;
      }
      if (process.env[HER_COMMAND_ENV] !== undefined) {
        err.write("astra skills own does not run in a command she started. Nothing was changed.\n");
        return 1;
      }
      if (flags["yes"] !== true) {
        err.write(
          `astra skills own makes the skill in "${folder}" load as yours from her next start: she then follows it as your own instructions, no longer as another program's. If you are sure, run it again with --yes. Nothing was changed.\n`,
        );
        return 1;
      }
      const changed = await withStandaloneDaemon(deps, (d) => d.disownImportedSkill(folder));
      out.write(
        changed > 0
          ? `"${folder}" is no longer recorded as imported: it loads as your own skill from her next start (restart Astra Navi if it is running).\n`
          : `"${folder}" was not recorded as imported. Nothing was changed.\n`,
      );
      return 0;
    }

    if (cmd === "repairs" || cmd === "repair") {
      const clock = deps.repairClock ?? realClock;
      // Her daemon may never answer (a stalled journal, a hung daemon): each call gives up at its
      // deadline, and says it is still waiting before then. `late` says what is then not known.
      const callRepair = async (
        method: string,
        rpcParams: Record<string, unknown>,
        late: string,
      ): Promise<unknown> => {
        const timed = (work: Promise<unknown>): Promise<unknown> =>
          withRepairDeadline(method, work, clock, {
            onSlow: () => err.write(REPAIR_STILL_WAITING_LINE),
          });
        try {
          const { result } = await withClientOrStandalone(
            deps,
            standalone,
            (c) => timed(c.call(method, rpcParams)),
            (d) => {
              const handler = d.getRegisteredRpcHandler(method);
              if (!handler) throw new Error(`Self-repair is not available (${method}).`);
              return timed(
                Promise.resolve(
                  handler(rpcParams, {
                    emitEvent: () => undefined,
                    principal: resolveLocalIpcPrincipal(),
                  }),
                ),
              );
            },
          );
          return result;
        } catch (error) {
          if (!(error instanceof RepairCallLate)) throw error;
          throw new Error(
            `Her daemon did not answer within ${Math.round(error.afterMs / 1000)} s. ${late}`,
            { cause: error },
          );
        }
      };

      if (cmd === "repairs") {
        const list = (await callRepair(
          "repair.list",
          {},
          "Her repair log could not be read. Try again; if this goes on, run astra status.",
        )) as {
          jobs: (RepairJob & { label: string })[];
          enabled: boolean;
          safeMode: boolean;
          maxAttempts: number;
          historyUnreadable?: boolean;
          engineHold?: { since: number };
        };
        if (asJson) {
          out.write(`${JSON.stringify(list, null, 2)}\n`);
          return 0;
        }
        const now = (deps.now ?? Date.now)();
        // The daemon sends the newest job first, with the label from its live config.
        const rows = list.jobs.map((j) => summaryRow(j, j.label, now, list.maxAttempts));
        // An empty list from a log that could not be read is unknown, not empty (Minor 5).
        const none =
          list.historyUnreadable === true
            ? "Her repair log could not be read, so until she restarts she won't try a fix that uses the graphics card."
            : "Nothing has needed repairing.";
        out.write(`${rows.length > 0 ? rows.join("\n") : none}\n`);
        if (list.engineHold !== undefined) {
          out.write(`${engineHoldLine(list.engineHold.since)} ${RETRY_SERVER_LINE}\n`);
        }
        if (!list.enabled) out.write("Self-repair is off. Turn it on in Settings.\n");
        if (list.safeMode) out.write("Repairs are paused in safe mode.\n");
        return 0;
      }

      const target = positional[2];
      if ((sub !== "stop" && sub !== "retry") || target === undefined || positional.length > 3) {
        err.write(`Usage: astra repair stop|retry <target>\n${REPAIR_TARGET_FORMS}\n`);
        return 1;
      }
      const parsed = targetOf(target);
      if (parsed === null || parsed.kind === "tool") {
        err.write(`"${target}" is not a part she repairs.\n${REPAIR_TARGET_FORMS}\n`);
        return 1;
      }
      if ((parsed.kind === "voice" || parsed.kind === "hearing") && parsed.host === "desktop") {
        // The daemon refuses these too: the desktop app runs its own repairs of them, and it has
        // no stop or retry control. What does work: the off switch, which its host reads at its
        // next 60 s match to the settings, and a restart, which lifts a give-up (I4).
        err.write(
          `${partLabel(parsed)} is repaired by the desktop app. To stop it, turn off Settings → Self-repair (it stops within a minute); to try again, restart the desktop app.\n`,
        );
        return 1;
      }
      await callRepair(
        sub === "stop" ? "repair.stop" : "repair.retry",
        { target },
        sub === "stop"
          ? `It is not known whether it stopped repairing ${target}: run astra repairs to see.`
          : `It is not known whether it is trying ${target} again: run astra repairs to see.`,
      );
      out.write(sub === "stop" ? `Stopped repairing ${target}.\n` : `Trying ${target} again.\n`);
      return 0;
    }

    if (cmd === "health") {
      const { via, result } = await withClientOrStandalone(
        deps,
        standalone,
        (c) => c.call("health"),
        (d) => d.health(),
      );
      if (asJson) {
        out.write(`${JSON.stringify({ via, ...(result as Record<string, unknown>) }, null, 2)}\n`);
      } else {
        const h = result as { ok: boolean; pid: number; safeMode: boolean; offline?: { mode: string } | null };
        out.write(
          `ok=${h.ok} via=${via} pid=${h.pid} safeMode=${h.safeMode} offline=${h.offline?.mode ?? "normal"}\n`,
        );
      }
      return 0;
    }

    if (cmd === "status") {
      const { via, result } = await withClientOrStandalone(
        deps,
        standalone,
        (c) => c.call("status"),
        (d) => d.status(),
      );
      if (asJson) {
        out.write(`${JSON.stringify({ via, ...(result as Record<string, unknown>) }, null, 2)}\n`);
      } else {
        const s = result as {
          brain?: { label?: string } | null;
          activeTasks?: number;
          memoryCount?: number;
          recall?: RecallModelStatus | null;
          helperModels?: HelperModelStatus[];
          workspaceDir?: string;
          localEngine?: { answering: string; standingIn: boolean } | null;
        };
        // The engine that answers is named, so a stand-in is never taken for her server (G23).
        const engine = s.localEngine ? ` engine=${s.localEngine.answering}` : "";
        out.write(
          `via=${via} brain="${s.brain?.label ?? "unknown"}"${engine} activeTasks=${s.activeTasks ?? 0} memories=${s.memoryCount ?? 0} workspace=${s.workspaceDir ?? ""}\n`,
        );
        if (s.localEngine?.standingIn === true) {
          out.write(`${BUILT_IN_STANDING_IN_LINE}\n`);
        }
        if (s.recall) {
          out.write(`recall=${s.recall.matching} (${s.recall.state}): ${s.recall.detail}\n`);
        }
        if (s.helperModels && s.helperModels.length > 0) {
          const each = s.helperModels.map((model) => `${model.key}=${model.state}`).join(" ");
          out.write(`helperModels: ${each} (details: astra models helpers)\n`);
        }
      }
      return 0;
    }

    if (cmd === "say") {
      const text = positional.slice(1).join(" ").trim();
      const outFlag = flags["out"];
      if (!text || typeof outFlag !== "string" || !outFlag.trim()) {
        throw new Error(
          "Usage: astra say <text> --out <file.wav> [--voice <name>] [--language <code>] [--json]",
        );
      }
      const voice = typeof flags["voice"] === "string" ? flags["voice"] : undefined;
      const language = typeof flags["language"] === "string" ? flags["language"] : undefined;
      const target = resolve(outFlag);
      // Said before she speaks, so the wait is not for nothing; the write below refuses too.
      if (existsSync(target)) {
        throw new Error(`${target} already exists, and it is not written over. Name another file.`);
      }
      const { via, result } = await withClientOrStandalone(
        deps,
        standalone,
        async (c) => {
          const pieces: Buffer[] = [];
          const said = (await c.call(
            "voice.say",
            { text, ...(voice ? { voice } : {}), ...(language ? { language } : {}) },
            (ev) => {
              if (ev.event !== "voice.audio") return;
              const piece = (ev.params as { pcm16le?: unknown } | null)?.pcm16le;
              if (typeof piece === "string") pieces.push(Buffer.from(piece, "base64"));
            },
          )) as { sampleRate?: unknown; voice?: unknown } | null;
          if (typeof said?.sampleRate !== "number") {
            throw new Error("The running daemon did not return any speech.");
          }
          return {
            pcm: Buffer.concat(pieces),
            sampleRate: said.sampleRate,
            voice: typeof said.voice === "string" ? said.voice : "",
          };
        },
        async (d) => {
          const spoken = await d.speak({ text, voice, language });
          return {
            pcm: floatToPcm16le(spoken.samples),
            sampleRate: spoken.sampleRate,
            voice: spoken.voice,
          };
        },
      );
      // Readable by you only, and never written over another file.
      await writeFile(target, wavFromPcm16le(result.pcm, result.sampleRate), {
        mode: 0o600,
        flag: "wx",
      });
      const seconds = result.pcm.length / 2 / result.sampleRate;
      out.write(
        asJson
          ? `${JSON.stringify({ via, path: target, voice: result.voice, sampleRate: result.sampleRate, channels: 1, bitsPerSample: 16, seconds }, null, 2)}\n`
          : `Spoke ${seconds.toFixed(1)} s in the voice "${result.voice}" to ${target}\n`,
      );
      return 0;
    }

    if (cmd === "models") {
      if (sub === "list" || sub === undefined) {
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("model.list"),
          (d) => Promise.resolve(d.getModelRouter()?.listCatalog() ?? { cloud: [], registeredProviders: [], bindings: [] }),
        );
        if (asJson) {
          out.write(`${JSON.stringify(result, null, 2)}\n`);
        } else {
          const catalog = result as {
            registeredProviders: string[];
            bindings: { taskId: string; provider: string; modelId: string }[];
            cloud: { provider: string; modelId: string; label: string }[];
          };
          out.write(`Registered providers: ${catalog.registeredProviders.join(", ") || "none"}\n`);
          out.write(`Task bindings:\n`);
          for (const b of catalog.bindings) {
            out.write(`  - ${b.taskId}: ${b.provider}:${b.modelId}\n`);
          }
          out.write(`Cloud catalog models:\n`);
          for (const m of catalog.cloud) {
            out.write(`  - ${m.provider}:${m.modelId} (${m.label})\n`);
          }
        }
        return 0;
      }

      if (sub === "bind") {
        const taskId = positional[2] ?? "default";
        const spec = positional[3] ?? "";
        const { provider, modelId } = parseProviderModelSpec(spec);
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("model.bindTask", { taskId, provider, modelId }),
          async (d) => {
            const router = d.getModelRouter();
            if (!router) throw new Error("ModelRouter unavailable.");
            const binding = router.bindTask({ taskId, provider, modelId });
            const cfg = d.getConfigStore();
            await cfg.update({
              routing: {
                ...cfg.value.routing,
                bindings: {
                  ...cfg.value.routing.bindings,
                  [taskId]: { provider, modelId },
                },
              },
            });
            return binding;
          },
        );
        out.write(
          asJson
            ? `${JSON.stringify(result, null, 2)}\n`
            : `Bound task "${taskId}" -> ${provider}:${modelId}\n`,
        );
        return 0;
      }

      if (sub === "unbind") {
        const taskId = positional[2] ?? "";
        if (!taskId) throw new Error("Usage: astra models unbind <taskId>");
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("model.unbindTask", { taskId }),
          async (d) => {
            const removed = d.getModelRouter()?.unbindTask(taskId) ?? false;
            const cfg = d.getConfigStore();
            const copy = Object.fromEntries(
              Object.entries(cfg.value.routing.bindings).filter(([k]) => k !== taskId),
            );
            await cfg.update({ routing: { ...cfg.value.routing, bindings: copy } });
            return { removed };
          },
        );
        out.write(
          asJson
            ? `${JSON.stringify(result, null, 2)}\n`
            : `Unbound "${taskId}": ${(result as { removed: boolean }).removed}\n`,
        );
        return 0;
      }

      if (sub === "recall") {
        const action = positional[2] ?? "status";
        if (action !== "status" && action !== "download") {
          throw new Error("Usage: astra models recall [status | download] [--json]");
        }
        const { via, result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call(action === "download" ? "model.recall.allow" : "model.recall.status"),
          // Run here, the download is waited for: this process ends when the command does.
          (d) =>
            Promise.resolve(
              action === "download"
                ? d.allowRecallModelDownload({ wait: true })
                : d.recallModelStatus(),
            ),
        );
        const status = result as RecallModelStatus;
        if (asJson) {
          out.write(`${JSON.stringify({ via, ...status }, null, 2)}\n`);
        } else {
          out.write(
            `Recall model ${status.model}: ${status.state}, notes found by ${status.matching}` +
              ` (download ${status.downloadAllowed ? "allowed" : "not allowed"})\n${status.detail}\n`,
          );
        }
        return 0;
      }

      if (sub === "helpers") {
        const action = positional[2] ?? "status";
        const usage =
          `Usage: astra models helpers [status] [--json]\n` +
          `       astra models helpers download <${HELPER_MODEL_KEYS.join("|")}>... [--json]`;
        if (action !== "status" && action !== "download") throw new Error(usage);
        const asked = action === "download" ? positional.slice(3) : [];
        const keys = asked.filter(isHelperModelKey);
        // Each model is named: there is no "all", so nothing is downloaded by a slip.
        if (action === "download" && (keys.length === 0 || keys.length !== asked.length)) {
          throw new Error(usage);
        }
        const { via, result } = await withClientOrStandalone(
          deps,
          standalone,
          async (c) =>
            (
              (await (action === "download"
                ? c.call("model.helper.allow", { models: keys })
                : c.call("model.helper.status"))) as { models: HelperModelStatus[] }
            ).models,
          // Run here, the downloads are waited for: this process ends when the command does.
          (d) =>
            action === "download"
              ? d.allowHelperModelDownload(keys, { wait: true })
              : Promise.resolve(d.helperModelStatus()),
        );
        if (asJson) {
          out.write(`${JSON.stringify({ via, models: result }, null, 2)}\n`);
        } else {
          for (const model of result) {
            if (action === "download" && !keys.includes(model.key)) continue;
            out.write(
              `${model.key}: ${model.state} (${aboutSize(model.sizeMb)}, download ` +
                `${model.downloadAllowed ? "allowed" : "not allowed"})\n  ${model.detail}\n`,
            );
          }
        }
        return 0;
      }

      if (isCustomModelsSubcommand(sub)) {
        return await runCustomModelsCommand({
          positional,
          flags,
          asJson,
          standalone,
          out,
          err,
          stdin: deps.stdin ?? process.stdin,
          dataDir: deps.dataDir,
          overrides: deps.customModels,
          withClientOrStandalone: (onClient, onDaemon) =>
            withClientOrStandalone(deps, standalone, onClient, onDaemon),
        });
      }

      throw new Error(`Unknown models subcommand: ${sub}`);
    }

    if (cmd === "routing") {
      if (sub === "get" || sub === undefined) {
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("routing.getPolicy"),
          (d) => Promise.resolve({ rules: d.getDataRoutingPolicy()?.getRules() ?? [] }),
        );
        if (asJson) {
          out.write(`${JSON.stringify(result, null, 2)}\n`);
        } else {
          const rules = (result as { rules: DataRoutingRule[] }).rules;
          for (const r of rules) {
            out.write(
              `- [${r.mode}] ${r.id} (priority ${r.priority}): ${r.pathGlobs?.join(", ") ?? r.appNames?.join(", ") ?? r.dataKinds?.join(", ") ?? "rule"}\n`,
            );
          }
        }
        return 0;
      }

      if (sub === "lock-local" || sub === "allow") {
        const glob = positional[2] ?? "";
        if (!glob) throw new Error(`Usage: astra routing ${sub} <glob>`);
        const mode: RoutingMode =
          sub === "lock-local" ? "local-only" : ((positional[3] ?? "cloud-redacted") as RoutingMode);
        const validModes: readonly RoutingMode[] = [
          "local-only",
          "local-or-lan",
          "cloud-redacted",
          "cloud-allowed",
        ];
        if (!validModes.includes(mode)) {
          throw new Error(`Invalid routing mode "${mode}".`);
        }
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          async (c) => {
            const cur = (await c.call("routing.getPolicy")) as { rules: DataRoutingRule[] };
            const newRule: DataRoutingRule = {
              id: `cli-${Date.now()}`,
              priority: mode === "local-only" ? 1000 : 200,
              pathGlobs: [glob],
              mode,
              reason: `Configured via CLI (${mode})`,
            };
            return c.call("routing.setPolicy", { rules: [...cur.rules, newRule] });
          },
          async (d) => {
            const policy = d.getDataRoutingPolicy();
            if (!policy) throw new Error("DataRoutingPolicy unavailable.");
            const newRule: DataRoutingRule = {
              id: `cli-${Date.now()}`,
              priority: mode === "local-only" ? 1000 : 200,
              pathGlobs: [glob],
              mode,
              reason: `Configured via CLI (${mode})`,
            };
            policy.addRule(newRule);
            const cfg = d.getConfigStore();
            await cfg.update({
              routing: {
                ...cfg.value.routing,
                rules: policy
                  .getRules()
                  .filter((r) => !isLockedDefaultRuleId(r.id))
                  .map((r) => ({
                    id: r.id,
                    priority: r.priority,
                    ...(r.pathGlobs ? { pathGlobs: r.pathGlobs } : {}),
                    ...(r.appNames ? { appNames: r.appNames } : {}),
                    ...(r.dataKinds ? { dataKinds: r.dataKinds } : {}),
                    mode: r.mode,
                    ...(r.reason ? { reason: r.reason } : {}),
                  })),
              },
            });
            return { rules: policy.getRules() };
          },
        );
        out.write(
          asJson
            ? `${JSON.stringify(result, null, 2)}\n`
            : `Updated routing rule for "${glob}" -> ${mode}\n`,
        );
        return 0;
      }

      throw new Error(`Unknown routing subcommand: ${sub}`);
    }

    if (cmd === "exclusions") {
      if (sub === "list" || sub === undefined) {
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("exclusions.list"),
          (d) => {
            const p = d.getMemoryStore()?.getExclusionPolicy();
            if (!p) throw new Error("Memory store is locked or unavailable.");
            return Promise.resolve({ ok: true, rules: p.listRules() });
          },
        );
        out.write(`${JSON.stringify(result, null, 2)}\n`);
        return 0;
      }
      if (sub === "add") {
        const apps = (multiFlags["app"] ?? []).map((v) => v.trim()).filter(Boolean);
        const urls = (multiFlags["url"] ?? []).map((v) => v.trim()).filter(Boolean);
        const paths = (multiFlags["path"] ?? []).map((v) => v.trim()).filter(Boolean);
        const rawReason = flags["reason"];
        const reason = typeof rawReason === "string" && rawReason.trim() ? rawReason.trim() : undefined;
        if (apps.length === 0 && urls.length === 0 && paths.length === 0) {
          throw new Error("Usage: astra exclusions add [--app <name>] [--url <pattern>] [--path <glob>]");
        }
        const payload = {
          ...(apps.length > 0 ? { apps } : {}),
          ...(urls.length > 0 ? { urls } : {}),
          ...(paths.length > 0 ? { paths } : {}),
          ...(reason ? { reason } : {}),
        };
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("exclusions.add", payload),
          (d) => {
            const p = d.getMemoryStore()?.getExclusionPolicy();
            if (!p) throw new Error("Memory store is locked or unavailable.");
            const rule = p.addRule(payload);
            return Promise.resolve({ ok: true, rule, rules: p.listRules() });
          },
        );
        out.write(`${JSON.stringify(result, null, 2)}\n`);
        return 0;
      }
      if (sub === "remove") {
        const id = positional[2]?.trim() ?? "";
        if (!id) throw new Error("Usage: astra exclusions remove <id>");
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("exclusions.remove", { id }),
          (d) => {
            const p = d.getMemoryStore()?.getExclusionPolicy();
            if (!p) throw new Error("Memory store is locked or unavailable.");
            const target = p.listRules().find((r) => r.id === id);
            if (target?.locked) throw new Error("Locked default exclusion rules cannot be removed.");
            const removed = p.removeRule(id);
            return Promise.resolve({ ok: removed, removed, rules: p.listRules() });
          },
        );
        out.write(`${JSON.stringify(result, null, 2)}\n`);
        return 0;
      }
      throw new Error(`Unknown exclusions subcommand: ${sub}`);
    }

    if (cmd === "offline") {
      if (sub === "status" || sub === undefined) {
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("offline.getState"),
          (d) => Promise.resolve(d.getOfflineCoordinator()?.getState() ?? null),
        );
        out.write(
          asJson
            ? `${JSON.stringify(result, null, 2)}\n`
            : `mode=${(result as { mode?: string } | null)?.mode ?? "normal"} queued=${(result as { queuedJobs?: number } | null)?.queuedJobs ?? 0}\n`,
        );
        return 0;
      }

      if (sub === "on" || sub === "off") {
        const forced = sub === "on";
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("offline.setForced", { forced }),
          (d) => d.setForcedOffline(forced),
        );
        out.write(
          asJson
            ? `${JSON.stringify(result, null, 2)}\n`
            : `Offline reduced mode: ${forced ? "ON" : "OFF"}\n`,
        );
        return 0;
      }

      if (sub === "replay") {
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("offline.replayOutbox"),
          async (d) =>
            (await d.getOfflineCoordinator()?.replayOutbox()) ?? {
              replayed: 0,
              failed: 0,
              remaining: 0,
              skippedOffline: false,
            },
        );
        out.write(`${JSON.stringify(result, null, 2)}\n`);
        return 0;
      }

      if (sub === "check") {
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("offline.check"),
          async (d) =>
            (await d.getOfflineCoordinator()?.checkConnectivity({ forceProbe: true })) ?? null,
        );
        const st = result as {
          online?: boolean;
          mode?: string;
          autoDetect?: boolean;
          reachable?: boolean | null;
        } | null;
        out.write(
          asJson
            ? `${JSON.stringify(result, null, 2)}\n`
            : `reachable=${st?.reachable ?? "unknown"} online=${st?.online ?? true} mode=${st?.mode ?? "normal"} autoDetect=${st?.autoDetect ?? false}\n`,
        );
        return 0;
      }

      if (sub === "auto") {
        const arg = positional[2]?.toLowerCase();
        if (arg !== "on" && arg !== "off") {
          throw new Error("Usage: astra offline auto <on|off>");
        }
        const autoDetect = arg === "on";
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("offline.setAutoDetect", { autoDetect }),
          async (d) => {
            const state = d.getOfflineCoordinator()?.setAutoDetect(autoDetect) ?? null;
            const cfg = d.getConfigStore();
            await cfg.update({ offline: { ...cfg.value.offline, autoDetect } });
            return state;
          },
        );
        out.write(
          asJson
            ? `${JSON.stringify(result, null, 2)}\n`
            : `Offline auto-detection: ${autoDetect ? "ON" : "OFF"}\n`,
        );
        return 0;
      }

      throw new Error(`Unknown offline subcommand: ${sub}`);
    }

    if (cmd === "mcp") {
      if (sub === "pending" || sub === undefined) {
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("mcp.drift.list", { refresh: true }),
          (d) => d.mcpPendingDrift({ refresh: true }),
        );
        const res = result as Awaited<ReturnType<AstraDaemon["mcpPendingDrift"]>>;
        if (asJson) {
          out.write(`${JSON.stringify(res, null, 2)}\n`);
          return 0;
        }
        if (res.pending.length === 0) {
          out.write("No MCP server is waiting for its changed tools to be approved.\n");
        }
        for (const review of res.pending) {
          out.write(`${review.summary}\n\n`);
          out.write(
            `Approve with: astra mcp approve ${review.serverId} --fingerprint ${review.fingerprint}\n\n`,
          );
        }
        for (const [id, message] of Object.entries(res.errors)) {
          out.write(`${id}: ${message}\n`);
        }
        return 0;
      }

      if (sub === "approve") {
        const serverId = positional[2] ?? "";
        const fingerprint = typeof flags["fingerprint"] === "string" ? flags["fingerprint"] : "";
        if (!serverId || !fingerprint) {
          throw new Error(
            "Usage: astra mcp approve <serverId> --fingerprint <fingerprint>   (shown by astra mcp pending)",
          );
        }
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("mcp.drift.approve", { serverId, fingerprint }),
          (d) => d.approveMcpDrift(serverId, fingerprint),
        );
        const res = result as Awaited<ReturnType<AstraDaemon["approveMcpDrift"]>>;
        out.write(
          asJson
            ? `${JSON.stringify(res, null, 2)}\n`
            : `Pinned the tools "${serverId}" offers now.` +
                (res.connected
                  ? ` Connected: ${res.tools.join(", ") || "no tools"}.\n`
                  : ` Not connected: ${res.error ?? "unknown error"}.\n`),
        );
        return 0;
      }

      if (sub === "reset-pins") {
        if (flags["yes"] !== true) {
          throw new Error(
            "Usage: astra mcp reset-pins --yes   (only when the MCP tool pins do not open; each server is then pinned afresh)",
          );
        }
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("mcp.pins.reset"),
          (d) => d.resetMcpPins(),
        );
        const res = result as Awaited<ReturnType<AstraDaemon["resetMcpPins"]>>;
        out.write(asJson ? `${JSON.stringify(res, null, 2)}\n` : `${res.detail}\n`);
        return res.reset ? 0 : 1;
      }

      throw new Error(`Unknown mcp subcommand: ${sub}`);
    }

    if (cmd === "plugin" || cmd === "plugins") {
      if (sub === "list" || sub === "status" || sub === undefined) {
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("plugins.list"),
          (d) => d.listPlugins(),
        );
        const plugins = result as Awaited<ReturnType<AstraDaemon["listPlugins"]>>;
        if (asJson) {
          out.write(`${JSON.stringify({ plugins }, null, 2)}\n`);
        } else if (plugins.length === 0) {
          out.write("No bundled plugins discovered.\n");
        } else {
          for (const p of plugins) {
            const state = p.approved
              ? "approved"
              : p.approval === "changed"
                ? "waiting for approval (changed)"
                : "off";
            const sig = p.verifiedSignature ? "signed" : "INVALID_SIG";
            const sbox = p.platformSupported && p.bwrapAvailable ? "bwrap" : "unsupported";
            out.write(
              `- ${p.id} v${p.version} [${state} · ${sig} · ${sbox}] scopes=${p.permissions.join(",") || "none"}${p.error ? ` (${p.error})` : ""}\n`,
            );
            // Where it can connect, so a network permission never hides the address.
            for (const line of p.reach?.lines.slice(1) ?? []) out.write(`    ${line.trim()}\n`);
          }
        }
        return 0;
      }

      if (sub === "pending") {
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("plugins.pending"),
          (d) => d.pendingPluginApprovals(),
        );
        const res = result as Awaited<ReturnType<AstraDaemon["pendingPluginApprovals"]>>;
        if (asJson) {
          out.write(`${JSON.stringify(res, null, 2)}\n`);
          return 0;
        }
        if (res.pending.length === 0) out.write("No plugin is waiting to be approved.\n");
        for (const review of res.pending) out.write(`${review.summary}\n\n`);
        for (const [id, message] of Object.entries(res.errors)) out.write(`${id}: ${message}\n`);
        return 0;
      }

      if (sub === "approve") {
        const pluginId = positional[2] ?? "";
        if (!pluginId) {
          throw new Error(
            "Usage: astra plugin approve <pluginId> [--fingerprint <fingerprint>]   (without it, what the plugin can reach is shown)",
          );
        }
        const fingerprint =
          typeof flags["fingerprint"] === "string" ? flags["fingerprint"] : undefined;
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("plugins.approve", { pluginId, ...(fingerprint ? { fingerprint } : {}) }),
          (d) => d.approvePlugin(pluginId, fingerprint),
        );
        const res = result as Awaited<ReturnType<AstraDaemon["approvePlugin"]>>;
        if (!res.ok) {
          if (asJson) out.write(`${JSON.stringify(res, null, 2)}\n`);
          else err.write(`${res.message}\n`);
          return 1;
        }
        out.write(asJson ? `${JSON.stringify(res, null, 2)}\n` : `${res.message}\n`);
        return 0;
      }

      if (sub === "revoke") {
        const pluginId = positional[2] ?? "";
        if (!pluginId) throw new Error("Usage: astra plugin revoke <pluginId>");
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("plugins.revoke", { pluginId }),
          (d) => d.revokePlugin(pluginId),
        );
        const res = result as { ok: boolean; message: string };
        out.write(asJson ? `${JSON.stringify(res, null, 2)}\n` : `${res.message}\n`);
        return 0;
      }

      if (sub === "connections" || sub === "connection") {
        const action = positional[2];
        const isAction = action === "set" || action === "remove" || action === "test";
        if (!isAction) {
          // `astra plugin connections`, `... list`, `... <id>` and `... list <id>`.
          const only = action === "list" ? positional[3] : action;
          const { result } = await withClientOrStandalone(
            deps,
            standalone,
            (c) => c.call("plugins.connections.list"),
            (d) => d.pluginConnectionsView(),
          );
          const view = result as Awaited<ReturnType<AstraDaemon["pluginConnectionsView"]>>;
          const shown = only ? view.plugins.filter((p) => p.id === only) : view.plugins;
          if (only && shown.length === 0) {
            throw new Error(`No plugin called "${only}". Run astra plugin list to see them.`);
          }
          if (asJson) {
            out.write(`${JSON.stringify({ ...view, plugins: shown }, null, 2)}\n`);
            return 0;
          }
          for (const p of shown) {
            const state =
              p.approval === "approved"
                ? "approved"
                : p.approval === "changed"
                  ? "waiting for approval (changed)"
                  : p.approval === "refused"
                    ? "cannot be approved"
                    : "not approved";
            out.write(`${p.name} (${p.id}) [${state}]\n`);
            if (p.problem) out.write(`  ${p.problem}\n`);
            if (p.connections.length === 0 && p.addable.length === 0) {
              out.write("  It asks for no connections.\n");
            }
            for (const c of p.connections) {
              const address = c.address
                ? `${c.address} (${c.where ?? "address not usable"})`
                : c.addressOptional
                  ? "no address set (it uses its own)"
                  : "not set";
              const secret = c.takesSecret
                ? `; ${c.secretLabel ?? "token"}: ${c.secretSet ? (c.secretStale ? "saved for another address, not used" : "set") : "not set"}`
                : "";
              out.write(`  ${c.key}: ${address}${secret}\n    ${c.purpose}\n`);
              if (c.problem) out.write(`    ${c.problem}\n`);
            }
            for (const a of p.addable) {
              out.write(
                `  Add with: astra plugin connections set ${p.id} ${a.key} --address <address>   (${a.label})\n`,
              );
            }
          }
          if (view.offline) {
            out.write("Offline mode is on: addresses away from this computer wait.\n");
          }
          return 0;
        }

        const pluginId = positional[3] ?? "";
        const key = positional[4] ?? "";
        if (!pluginId || !key) {
          throw new Error(
            `Usage: astra plugin connections ${action} <pluginId> <connection>   (astra plugin connections lists each plugin's connections)`,
          );
        }
        const report = (res: { ok: boolean; message: string }): number => {
          if (asJson) out.write(`${JSON.stringify(res, null, 2)}\n`);
          else (res.ok ? out : err).write(`${res.message}\n`);
          return res.ok ? 0 : 1;
        };

        if (action === "set") {
          // A token is read from standard input or an environment variable, never from an
          // argument: arguments are visible to other programs and stay in the shell history.
          if (typeof flags["secret"] === "string" || typeof flags["token"] === "string") {
            throw new Error(
              "A token given as an argument is visible to other programs. Use --secret-stdin (and pipe or type it) or --secret-env <NAME> instead.",
            );
          }
          let secret: string | undefined;
          if (flags["secret-stdin"] === true) {
            const chunks: Buffer[] = [];
            for await (const chunk of deps.stdin ?? process.stdin) {
              chunks.push(
                typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer),
              );
            }
            secret = Buffer.concat(chunks)
              .toString("utf8")
              .replace(/\r?\n$/, "");
            if (!secret)
              throw new Error("No token arrived on standard input. Pipe it in, then try again.");
          } else if (typeof flags["secret-env"] === "string") {
            secret = process.env[flags["secret-env"]] ?? "";
            if (!secret) {
              throw new Error(
                `The environment variable ${flags["secret-env"]} is empty or not set. Set it, then try again.`,
              );
            }
          }
          const input = {
            pluginId,
            key,
            address: typeof flags["address"] === "string" ? flags["address"] : "",
            // With no --address, the saved address stays and only the token changes.
            ...(typeof flags["address"] !== "string" ? { keepAddress: true } : {}),
            ...(secret !== undefined ? { secret } : {}),
            ...(flags["clear-secret"] === true ? { clearSecret: true } : {}),
            ...(typeof flags["replaces"] === "string" ? { replaces: flags["replaces"] } : {}),
          };
          const { result } = await withClientOrStandalone(
            deps,
            standalone,
            (c) => c.call("plugins.connections.set", input),
            (d) => d.savePluginConnection(input),
          );
          return report(result as { ok: boolean; message: string });
        }

        const ref = { pluginId, key, ...(positional[5] ? { address: positional[5] } : {}) };
        if (action === "remove") {
          const { result } = await withClientOrStandalone(
            deps,
            standalone,
            (c) => c.call("plugins.connections.remove", ref),
            (d) => d.removePluginConnection(ref),
          );
          return report(result as { ok: boolean; message: string });
        }
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("plugins.connections.test", ref),
          (d) => d.testPluginConnection(ref),
        );
        return report(result as { ok: boolean; message: string });
      }

      throw new Error(`Unknown plugin subcommand: ${sub}`);
    }

    if (cmd === "connectors") {
      const formatScopePrompt = (prompt: ConnectorScopePrompt): string => {
        const lines = [
          `Connector: ${prompt.kind} (${prompt.title})`,
          `Scope: ${prompt.scopeSummary}`,
          `Inputs: ${prompt.inputsAccessed}`,
          `Local-only: ${prompt.localOnly} | Untrusted input: ${prompt.untrustedInput}`,
        ];
        if (prompt.thirdPartyDataNotice) {
          lines.push("Notice: Contains third-party communications/data from other people.");
        }
        if (prompt.ramOnly) {
          lines.push("Notice: Kept in volatile RAM only; zero titles/URLs written to disk.");
        }
        return lines.join("\n");
      };

      if (sub === "list" || sub === undefined) {
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("connectors.list"),
          (d) => Promise.resolve(d.getConnectorManager()?.listConnectors() ?? []),
        );
        const connectors = result as ConnectorStatusView[];
        if (asJson) {
          out.write(`${JSON.stringify({ connectors }, null, 2)}\n`);
        } else {
          for (const c of connectors) {
            out.write(
              `- ${c.kind}: ${c.enabled ? "enabled" : "off"} (scopeConfirmed=${c.scopeConfirmed}, sources=${c.sources.length}${c.ramOnly ? ", ram-only" : ""})\n`,
            );
          }
        }
        return 0;
      }

      if (sub === "scope") {
        const kind = requireSingleConnectorKind(positional[2]);
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("connectors.scope", { kind }),
          (d) => {
            const mgr = d.getConnectorManager();
            if (!mgr) throw new Error("MemoryConnectorManager is not initialized.");
            return Promise.resolve(mgr.getScopePrompt(kind));
          },
        );
        const prompt = result as ConnectorScopePrompt;
        if (asJson) {
          out.write(`${JSON.stringify(prompt, null, 2)}\n`);
        } else {
          out.write(`${formatScopePrompt(prompt)}\n`);
        }
        return 0;
      }

      if (sub === "enable") {
        const kind = requireSingleConnectorKind(positional[2]);
        const { result: scopeRes } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("connectors.scope", { kind }),
          (d) => {
            const mgr = d.getConnectorManager();
            if (!mgr) throw new Error("MemoryConnectorManager is not initialized.");
            return Promise.resolve(mgr.getScopePrompt(kind));
          },
        );
        const scopePrompt = scopeRes as ConnectorScopePrompt;
        let confirmed = flags["confirm-scope"] === true;
        if (!confirmed) {
          const stdinStream = deps.stdin ?? process.stdin;
          const isTty = (stdinStream as { isTTY?: boolean }).isTTY === true;
          if (!isTty || asJson) {
            throw new Error(
              `Scope prompt confirmation required to enable connector "${kind}". Review with "astra connectors scope ${kind}" and pass --confirm-scope.`,
            );
          }
          out.write(`${formatScopePrompt(scopePrompt)}\n`);
          out.write(`Enable connector "${kind}" with this scope? [y/N] `);
          const rl = createInterface({ input: stdinStream });
          try {
            const answer = await rl.question("");
            confirmed = /^(?:y|yes)$/i.test(answer.trim());
          } finally {
            rl.close();
          }
          if (!confirmed) {
            throw new Error(`Connector "${kind}" enable aborted: scope confirmation declined.`);
          }
        }
        const sourceArgs = [
          ...(multiFlags["source"] ?? []),
          ...(multiFlags["sources"] ?? []).flatMap((s) => s.split(",")),
        ]
          .map((s) => s.trim())
          .filter(Boolean);
        const rootArgs = (multiFlags["root"] ?? []).map((r) => r.trim()).filter(Boolean);
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) =>
            c.call("connectors.enable", {
              kind,
              scopePromptConfirmed: true,
              ...(sourceArgs.length > 0 ? { sources: sourceArgs } : {}),
              ...(rootArgs.length > 0 ? { approvedRoots: rootArgs } : {}),
            }),
          (d) => {
            const mgr = d.getConnectorManager();
            if (!mgr) throw new Error("MemoryConnectorManager is not initialized.");
            return mgr.enableConnector(kind, {
              scopePromptConfirmed: true,
              ...(sourceArgs.length > 0 ? { sources: sourceArgs } : {}),
              ...(rootArgs.length > 0 ? { approvedRoots: rootArgs } : {}),
            });
          },
        );
        const view = result as ConnectorStatusView;
        if (asJson) {
          out.write(`${JSON.stringify(view, null, 2)}\n`);
        } else {
          out.write(`Enabled connector "${view.kind}" (${view.title}).\n`);
        }
        return 0;
      }

      if (sub === "disable") {
        const kind = requireSingleConnectorKind(positional[2]);
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("connectors.disable", { kind }),
          (d) => {
            const mgr = d.getConnectorManager();
            if (!mgr) throw new Error("MemoryConnectorManager is not initialized.");
            return mgr.disableConnector(kind);
          },
        );
        const view = result as ConnectorStatusView;
        if (asJson) {
          out.write(`${JSON.stringify(view, null, 2)}\n`);
        } else {
          out.write(`Disabled connector "${view.kind}".\n`);
        }
        return 0;
      }

      if (sub === "ingest") {
        const kind = requireSingleConnectorKind(positional[2]);
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("connectors.ingest", { kind }),
          (d) => {
            const mgr = d.getConnectorManager();
            if (!mgr) throw new Error("MemoryConnectorManager is not initialized.");
            return mgr.ingestConnector(kind);
          },
        );
        if (asJson) {
          out.write(`${JSON.stringify(result, null, 2)}\n`);
        } else {
          const r = result as {
            ingested: number;
            skipped: number;
            errors: string[];
            notices?: string[];
          };
          out.write(`Ingested ${r.ingested} record(s) from "${kind}" (skipped ${r.skipped}).\n`);
          for (const notice of r.notices ?? []) out.write(`${notice}\n`);
        }
        return 0;
      }

      if (sub === "search") {
        const query = positional.slice(2).join(" ").trim();
        if (!query) throw new Error("Usage: astra connectors search <query> [--limit <n>]");
        const rawLimit = typeof flags["limit"] === "string" ? Number(flags["limit"]) : 10;
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.round(rawLimit) : 10;
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("connectors.search", { query, limit }),
          (d) => {
            const mgr = d.getConnectorManager();
            if (!mgr) throw new Error("MemoryConnectorManager is not initialized.");
            return Promise.resolve({ results: mgr.search(query, limit) });
          },
        );
        if (asJson) {
          out.write(`${JSON.stringify(result, null, 2)}\n`);
        } else {
          const r = result as { results: { id: string; sourceKind: string; text: string }[] };
          if (r.results.length === 0) {
            out.write("No matching connector records.\n");
          } else {
            for (const item of r.results) {
              out.write(`- [${item.sourceKind}] ${item.id}: ${item.text.slice(0, 120)}\n`);
            }
          }
        }
        return 0;
      }

      // Deletes data from every store and index; one connector, or one item, at a time.
      if (sub === "purge" || sub === "forget") {
        const target =
          sub === "purge"
            ? { kind: requireSingleConnectorKind(positional[2]) }
            : { item: (positional[2] ?? "").trim() };
        if ("item" in target && !target.item) {
          throw new Error("Usage: astra connectors forget <item-id>");
        }
        if ("kind" in target && flags["yes"] !== true) {
          throw new Error(
            `This deletes everything the "${target.kind}" connector brought in, notes saved from it, and any item set aside whose connector cannot be told. Run again with --yes to go ahead.`,
          );
        }
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) =>
            "kind" in target
              ? c.call("connectors.purge", { kind: target.kind })
              : c.call("connectors.purgeItem", { id: target.item }),
          (d) => d.purgeConnectorData(target),
        );
        const r = result as ConnectorPurgeResult;
        if (asJson) {
          out.write(`${JSON.stringify(r, null, 2)}\n`);
        } else if ("item" in target && r.itemIds.length === 0) {
          out.write(`No connector item has the id ${target.item}.\n`);
        } else {
          out.write(
            `Deleted ${r.itemIds.length} connector item(s), ${r.memoryIds.length} note(s) and ${r.ramEntries} screen timeline entr${r.ramEntries === 1 ? "y" : "ies"}.\n`,
          );
        }
        return 0;
      }

      // Items set aside, sealed, when connector ids changed (they did not open then): how many,
      // or, with `purge --yes`, deleting all of them and nothing else.
      if (sub === "set-aside") {
        const action = positional[2] ?? "status";
        if (action === "status") {
          const { result } = await withClientOrStandalone(
            deps,
            standalone,
            (c) => c.call("connectors.setAside.status"),
            (d) => {
              const mgr = d.getConnectorManager();
              if (!mgr) throw new Error("MemoryConnectorManager is not initialized.");
              return Promise.resolve({ count: mgr.setAsideCount() });
            },
          );
          const { count } = result as { count: number };
          out.write(
            asJson
              ? `${JSON.stringify({ count }, null, 2)}\n`
              : `${count} connector item(s) set aside, sealed: they did not open when connector ids changed.${count > 0 ? ' "astra connectors set-aside purge --yes" deletes them.' : ""}\n`,
          );
          return 0;
        }
        if (action !== "purge") {
          throw new Error("Usage: astra connectors set-aside [purge --yes] [--json]");
        }
        if (flags["yes"] !== true) {
          throw new Error(
            "This deletes every connector item that was set aside when connector ids changed. Run again with --yes to go ahead.",
          );
        }
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("connectors.setAside.purge"),
          (d) => d.purgeConnectorData({ setAside: true }),
        );
        const r = result as ConnectorPurgeResult;
        out.write(
          asJson
            ? `${JSON.stringify(r, null, 2)}\n`
            : `Deleted ${r.itemIds.length} set-aside connector item(s).\n`,
        );
        return 0;
      }

      throw new Error(`Unknown connectors subcommand: ${sub}`);
    }

    if (cmd === "dream" || cmd === "dreaming") {
      if (sub === "status" || sub === undefined) {
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("dreaming.status"),
          (d) => Promise.resolve(d.getDreamingStatus()),
        );
        const st = result as { enabled: boolean; localOnly: boolean; running: boolean; lastCheckedAt: string | null };
        out.write(
          asJson
            ? `${JSON.stringify(st, null, 2)}\n`
            : `enabled=${st.enabled} localOnly=${st.localOnly} running=${st.running} lastCheckedAt=${st.lastCheckedAt ?? "never"}\n`,
        );
        return 0;
      }

      if (sub === "enable" || sub === "disable") {
        const enabled = sub === "enable";
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("dreaming.setEnabled", { enabled }),
          (d) => d.setDreamingEnabled(enabled),
        );
        out.write(
          asJson
            ? `${JSON.stringify(result, null, 2)}\n`
            : `Idle dreaming: ${enabled ? "ENABLED" : "DISABLED"} (local-only)\n`,
        );
        return 0;
      }

      if (sub === "run") {
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("dreaming.run", {}),
          (d) => d.runDreamingNow(),
        );
        const report = result as { ran: boolean; reason: string; localOnly?: boolean };
        out.write(
          asJson
            ? `${JSON.stringify(report, null, 2)}\n`
            : `ran=${report.ran} localOnly=${report.localOnly ?? true} reason="${report.reason}"\n`,
        );
        return 0;
      }

      throw new Error(`Unknown dream subcommand: ${sub}`);
    }

    if (cmd === "import") {
      const rawFrom = typeof flags["from"] === "string" ? flags["from"].trim().toLowerCase() : "";
      if (rawFrom !== "openclaw" && rawFrom !== "hermes") {
        throw new Error('Usage: astra import --from <openclaw|hermes> [--source <dir>] [--target <dir>] [--dry-run] [--apply-soul] [--apply-memories] [--strict] [--json]');
      }
      const from = rawFrom as MigrationSourceKind;
      const sourceDir = typeof flags["source"] === "string" ? flags["source"].trim() : undefined;
      const targetDir = typeof flags["target"] === "string" ? flags["target"].trim() : undefined;
      const dryRun = flags["dry-run"] === true;
      const applySoul = flags["apply-soul"] === true;
      const applyMemories = flags["apply-memories"] === true;
      const applyMcpServers = flags["apply-mcp"] === true;

      let report: Awaited<ReturnType<typeof runAgentMigration>>;
      if (targetDir && dryRun) {
        report = await runAgentMigration({
          from,
          ...(sourceDir ? { sourceDir } : {}),
          targetDir,
          dryRun,
        });
      } else if (targetDir) {
        // Written from here, into the folder named, but each skill is recorded first, sealed,
        // in her record of imported skills, through her daemon (the running one, or one
        // started here, which needs her data unlocked). If it cannot be recorded, nothing is
        // written.
        const importTo = (
          record: (skills: readonly ImportedSkillEntry[]) => Promise<void>,
        ): ReturnType<typeof runAgentMigration> =>
          runAgentMigration({
            from,
            ...(sourceDir ? { sourceDir } : {}),
            targetDir,
            dryRun: false,
            beforeWrite: record,
          });
        ({ result: report } = await withClientOrStandalone(
          deps,
          standalone,
          (c) =>
            importTo(async (skills) => {
              await c.call("skills.recordImported", { skills });
            }),
          (d) => importTo((skills) => d.recordImportedSkills(skills)),
        ));
      } else if (dryRun) {
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call("migration.preview", { from, ...(sourceDir ? { sourceDir } : {}) }),
          (d) => d.previewMigration({ from, ...(sourceDir ? { sourceDir } : {}) }),
        );
        report = result as Awaited<ReturnType<typeof runAgentMigration>>;
      } else {
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) =>
            c.call("migration.apply", {
              from,
              ...(sourceDir ? { sourceDir } : {}),
              applySoul,
              applyMemories,
              applyMcpServers,
            }),
          (d) =>
            d.applyMigration({
              from,
              ...(sourceDir ? { sourceDir } : {}),
              applySoul,
              applyMemories,
              applyMcpServers,
            }),
        );
        report = result as Awaited<ReturnType<typeof runAgentMigration>>;
      }

      if (asJson) {
        out.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        out.write(`${formatMigrationReport(report)}\n`);
      }
      if (flags["strict"] === true && report.securitySummary.blocked) {
        return 1;
      }
      return 0;
    }

    if (cmd === "memory") {
      const callMemoryRpc = async (
        method: string,
        rpcParams: Record<string, unknown> = {},
      ): Promise<unknown> => {
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call(method, rpcParams),
          (d) => {
            const handler = d.getRegisteredRpcHandler(method);
            if (!handler) throw new Error(`Memory handler "${method}" unavailable.`);
            return Promise.resolve(handler(rpcParams, { emitEvent: () => undefined }));
          },
        );
        return result;
      };

      if (sub === "export") {
        const formatFlag = flags["format"] === undefined ? "jsonld" : flags["format"];
        if (formatFlag !== "jsonld" && formatFlag !== "yaml" && formatFlag !== "markdown") {
          throw new Error(
            "Usage: astra memory export [--format jsonld|yaml|markdown] [--out <file>]",
          );
        }
        const bundle = (await callMemoryRpc("memory.export", { format: formatFlag })) as Record<
          string,
          unknown
        >;
        const body =
          formatFlag === "yaml"
            ? String(bundle["yaml"] ?? "")
            : formatFlag === "markdown"
              ? String(bundle["markdown"] ?? "")
              : `${JSON.stringify(bundle, null, 2)}\n`;
        const outFlag = flags["out"];
        if (typeof outFlag === "string" && outFlag.trim()) {
          // Your notes in the clear: readable by you only, and never written over another file.
          // And never under the data folder, where only sealed files are kept.
          const target = resolve(outFlag);
          await writeExportFile(target, body, { dataDir: dataDir(), exclusive: true });
          const count = Array.isArray(bundle["memories"])
            ? bundle["memories"].length
            : Number(bundle["memoryCount"] ?? 0);
          out.write(
            asJson
              ? `${JSON.stringify({ ok: true, path: target, format: formatFlag, memories: count }, null, 2)}\n`
              : `Exported ${count} notes to ${target}\n`,
          );
        } else {
          out.write(body);
        }
        return 0;
      }

      if (sub === "import") {
        const fileArg = positional[2]?.trim() ?? "";
        if (!fileArg) throw new Error("Usage: astra memory import <file>");
        const result = (await callMemoryRpc("memory.import", { path: resolve(fileArg) })) as {
          format: string;
          importedMemories: number;
          importedEdges: number;
          importedEpisodes: number;
          skippedMemories: number;
          skippedEdges: number;
          skippedEpisodes: number;
          ownerRulesNotImported: number;
        };
        if (asJson) {
          out.write(`${JSON.stringify(result, null, 2)}\n`);
        } else {
          const lines = [
            `Imported ${result.importedMemories} notes, ${result.importedEdges} links and ${result.importedEpisodes} episodes (${result.format}), marked as imported and unpinned.`,
          ];
          if (result.skippedMemories + result.skippedEdges + result.skippedEpisodes > 0) {
            lines.push(
              `Left as they are here: ${result.skippedMemories} notes, ${result.skippedEdges} links and ${result.skippedEpisodes} episodes (already here, excluded, or on the same subject as a note you pinned or wrote).`,
            );
          }
          if (result.ownerRulesNotImported > 0) {
            lines.push(
              `${result.ownerRulesNotImported} owner rules in the file were not imported; add the ones you want again yourself.`,
            );
          }
          out.write(`${lines.join("\n")}\n`);
        }
        return 0;
      }

      if (sub === "review") {
        const action = positional[2];
        const settleUsage =
          "Settle it with: astra memory review keep <id> (this note stands, the others are set aside) | both <id> (all stand, not asked again) | edit <id> <corrected text>";
        if (action === "resolve") {
          // Clearing the mark alone only had the next dreaming pass ask again.
          out.write(`${settleUsage}\n`);
          return 0;
        }
        if (action === "keep" || action === "both" || action === "edit") {
          const id = positional[3]?.trim() ?? "";
          const text = positional.slice(4).join(" ").trim();
          if (!id || (action === "edit" && !text)) throw new Error(settleUsage);
          const result = (await callMemoryRpc("memory.review.resolve", {
            id,
            choice: action,
            ...(action === "edit" ? { text } : {}),
          })) as { resolved: boolean; setAside: string[] };
          let said: string;
          if (!result.resolved) said = `${id} was not waiting for review.`;
          else if (action === "keep") {
            said = `Kept ${id}; set aside ${result.setAside.join(", ") || "nothing"}.`;
          } else if (action === "both") {
            said = `Kept ${id} and the notes it disagreed with; you won't be asked about them again unless one is edited.`;
          } else said = `Corrected ${id}; it will be checked again on the next pass.`;
          out.write(asJson ? `${JSON.stringify(result, null, 2)}\n` : `${said}\n`);
          return 0;
        }
        if (action === "restore") {
          const id = positional[3]?.trim() ?? "";
          if (!id) throw new Error("Usage: astra memory review restore <id>");
          const result = (await callMemoryRpc("memory.review.restore", { id })) as {
            restored: boolean;
            causeId: string | null;
          };
          const said = !result.restored
            ? `${id} is not set aside (or was kept for its 30 days and is forgotten).`
            : result.causeId
              ? `Restored ${id} as it was; it and ${result.causeId} both stand, and neither is set aside for the other again unless one is edited.`
              : `Restored ${id} as it was.`;
          out.write(asJson ? `${JSON.stringify(result, null, 2)}\n` : `${said}\n`);
          return 0;
        }
        if (action !== undefined) throw new Error(`Unknown memory review action: ${action}`);
        const result = (await callMemoryRpc("memory.review.list")) as {
          items: {
            id: string;
            text: string;
            question: string;
            conflictsWith: { id: string; text: string }[];
          }[];
          setAside?: {
            id: string;
            text: string;
            by: string;
            how: string;
            causeId: string;
            causeText: string | null;
            setAsideAt: string;
            keptUntil: string;
          }[];
          keptDays?: number;
        };
        if (asJson) {
          out.write(`${JSON.stringify(result, null, 2)}\n`);
          return 0;
        }
        if (result.items.length === 0) {
          out.write("Nothing is waiting for your review.\n");
        } else {
          for (const item of result.items) {
            out.write(`- [${item.id}] ${item.text}\n    ${item.question}\n`);
            for (const other of item.conflictsWith) {
              out.write(`    disagrees with [${other.id}] ${other.text}\n`);
            }
          }
        }
        const setAside = result.setAside ?? [];
        if (setAside.length > 0) {
          const why: Record<string, string> = {
            merged: "merged by dreaming into the same note",
            superseded: "replaced by dreaming with a newer note saying the same",
            replaced_by_owner: "a guess dreaming replaced with what you said",
            owner_kept_other: "set aside when you chose to keep",
          };
          out.write(
            `\nSet aside (kept ${result.keptDays ?? 30} days, then forgotten; bring one back with: astra memory review restore <id>):\n`,
          );
          for (const note of setAside) {
            const cause = note.causeText
              ? `[${note.causeId}] ${note.causeText}`
              : `[${note.causeId}]`;
            out.write(
              `- [${note.id}] ${note.text}\n    ${why[note.how] ?? note.how}: ${cause}\n    until ${note.keptUntil}\n`,
            );
          }
        }
        return 0;
      }

      throw new Error(`Unknown memory subcommand: ${sub ?? ""}`);
    }

    if (cmd === "sync") {
      const action = sub ?? "status";
      const callSyncRpc = async (method: string, rpcParams: Record<string, unknown> = {}) => {
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call(method, rpcParams),
          (d) => {
            const handler = d.getRegisteredRpcHandler(method);
            if (!handler) throw new Error(`Sync handler "${method}" unavailable.`);
            return Promise.resolve(handler(rpcParams, { emitEvent: () => undefined }));
          },
        );
        return result;
      };

      if (action === "status") {
        const result = (await callSyncRpc("sync.status")) as Record<string, unknown>;
        if (asJson) {
          out.write(`${JSON.stringify(result, null, 2)}\n`);
        } else {
          out.write(
            `Sync initialized=${String(result["initialized"])} node=${String(result["nodeId"] ?? "uninitialized")} peers=${String(result["pairedPeers"] ?? 0)} listener=${result["listenerRunning"] ? String(result["listenerUrl"] ?? "on") : "off"}\n`,
          );
        }
        return 0;
      }

      if (action === "run") {
        const pushed = await callSyncRpc("sync.push");
        const peers = await callSyncRpc("sync.syncPeers");
        const pulled = await callSyncRpc("sync.pull");
        const summary = { ok: true, push: pushed, peers, pull: pulled };
        out.write(`${JSON.stringify(summary, null, 2)}\n`);
        return 0;
      }

      if (action === "pair-code") {
        // The code is only good while the daemon that issued it keeps running, so a
        // throwaway standalone daemon could never answer the other device.
        const needsDaemon =
          "Showing a pairing code needs the running daemon (astra daemon start) with its /sync listener on.";
        if (standalone) throw new Error(needsDaemon);
        const client = deps.createClient ? deps.createClient() : new DaemonIpcClient();
        const reached = await reachDaemon(client);
        if (reached.state === "unknown") {
          throw new Error(`${cannotTellWhetherRunning(reached.why)} ${needsDaemon}`);
        }
        if (reached.state === "none") throw new Error(needsDaemon);
        let result: unknown;
        try {
          result = await client.call("sync.pairBegin", {});
        } finally {
          await client.close().catch(() => undefined);
        }
        const info = result as {
          code: string;
          endpoint: string;
          fingerprint: string;
          expiresAt: string;
        };
        out.write(
          asJson
            ? `${JSON.stringify(info, null, 2)}\n`
            : `Pairing code ${info.code} (until ${info.expiresAt}). On the other device run:\n  astra sync pair --endpoint ${info.endpoint} --code ${info.code}\nThis device's key fingerprint: ${info.fingerprint}\n`,
        );
        return 0;
      }

      if (action === "pair") {
        const endpoint = typeof flags["endpoint"] === "string" ? flags["endpoint"] : "";
        const code = typeof flags["code"] === "string" ? flags["code"] : "";
        if (!endpoint || !code)
          throw new Error("Usage: astra sync pair --endpoint <url> --code <code>");
        const label = typeof flags["label"] === "string" ? flags["label"] : undefined;
        const result = (await callSyncRpc("sync.pairJoin", {
          endpoint,
          code,
          ...(label ? { label } : {}),
        })) as { nodeId: string; fingerprint: string };
        out.write(
          asJson
            ? `${JSON.stringify(result, null, 2)}\n`
            : `Paired with ${result.nodeId} (key fingerprint ${result.fingerprint}). Check it matches the other screen.\n`,
        );
        return 0;
      }

      if (action === "unpair") {
        const peerId = positional[2] ?? "";
        if (!peerId) throw new Error("Usage: astra sync unpair <nodeId>");
        const result = await callSyncRpc("sync.revokePeer", { peerId });
        out.write(`${JSON.stringify(result, null, 2)}\n`);
        return 0;
      }

      if (action === "export-key") {
        // Sync keys are now made per paired device; the old root key recovered nothing.
        throw new Error(
          "astra sync export-key was removed: sync keys are made per paired device, so there is no sync key to back up. Pair a restored device again with astra sync pair-code / pair.",
        );
      }

      throw new Error(`Unknown sync subcommand: ${action}`);
    }

    if (cmd === "workflow") {
      const invokeWorkflow = async (
        method: string,
        rpcParams: Record<string, unknown>,
      ): Promise<unknown> => {
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call(method, rpcParams),
          (d) => {
            const handler = d.getRegisteredRpcHandler(method);
            if (!handler) throw new Error(`Workflow handler "${method}" unavailable.`);
            return Promise.resolve(
              handler(rpcParams, {
                emitEvent: () => undefined,
                principal: resolveLocalIpcPrincipal(),
              }),
            );
          },
        );
        return result;
      };

      if (sub === "list" || sub === undefined) {
        const result = (await invokeWorkflow("workflow.list", {})) as {
          workflows?: { id: string; name: string; version?: number; status?: string }[];
        };
        if (asJson) {
          out.write(`${JSON.stringify(result, null, 2)}\n`);
        } else {
          for (const wf of result.workflows ?? []) {
            out.write(`- ${wf.id} v${wf.version ?? 1} [${wf.status ?? "active"}] ${wf.name}\n`);
          }
        }
        return 0;
      }

      if (sub === "diff") {
        const workflowId = positional[2] ?? "";
        if (!workflowId) throw new Error("Usage: astra workflow diff <workflowId> [vA] [vB]");
        const fromVersion = Number(positional[3] ?? 1);
        const toVersion = Number(positional[4] ?? 2);
        const result = await invokeWorkflow("workflow.diff", {
          workflowId,
          fromVersion,
          toVersion,
        });
        out.write(`${JSON.stringify(result, null, 2)}\n`);
        return 0;
      }

      if (sub === "export") {
        const workflowId = positional[2] ?? "";
        if (!workflowId) throw new Error("Usage: astra workflow export <workflowId> [outputPath]");
        const outputPath = positional[3];
        const result = (await invokeWorkflow("workflow.export", {
          workflowId,
          ...(outputPath ? { outputPath } : {}),
        })) as { bundleJson?: string };
        out.write(asJson ? `${JSON.stringify(result, null, 2)}\n` : `${result.bundleJson ?? ""}\n`);
        return 0;
      }

      if (sub === "run") {
        const workflowId = positional[2] ?? "";
        if (!workflowId) {
          throw new Error(
            "Usage: astra workflow run <workflowId> [--params <json>] [--dry-run] [--approve-steps <id1,id2>]",
          );
        }
        let paramsObj: Record<string, unknown> = {};
        if (typeof flags["params"] === "string") {
          const parsed = JSON.parse(flags["params"]) as unknown;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("--params must be a JSON object.");
          }
          paramsObj = parsed as Record<string, unknown>;
        }
        const rawApprove =
          typeof flags["approve-steps"] === "string"
            ? flags["approve-steps"]
            : typeof flags["approve-step"] === "string"
              ? flags["approve-step"]
              : typeof flags["approve"] === "string"
                ? flags["approve"]
                : undefined;
        if (flags["approve"] === true) {
          throw new Error(
            "Per-step approval requires explicit step IDs: pass --approve-steps <id1,id2>.",
          );
        }
        const approvedStepIds = rawApprove
          ? rawApprove
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
        const result = (await invokeWorkflow("workflow.run", {
          workflowId,
          params: paramsObj,
          ...(flags["dry-run"] === true ? { dryRun: true } : {}),
          ...(approvedStepIds && approvedStepIds.length > 0 ? { approvedStepIds } : {}),
        })) as { ok?: boolean };
        out.write(`${JSON.stringify(result, null, 2)}\n`);
        return result?.ok === false ? 1 : 0;
      }

      if (sub === "cancel") {
        // Stopping `astra workflow run` with Ctrl-C cancels its run too; this is for a run
        // started elsewhere (another terminal, Mission Control).
        const id = positional[2] ?? "";
        if (!id) throw new Error("Usage: astra workflow cancel <workflowId|runId>");
        const result = (await invokeWorkflow("workflow.cancel", { id })) as {
          cancelled?: string[];
        };
        const cancelled = result.cancelled ?? [];
        if (asJson) out.write(`${JSON.stringify(result, null, 2)}\n`);
        else if (cancelled.length > 0) out.write(`Cancelled: ${cancelled.join(", ")}\n`);
        else out.write(`Nothing running matches "${id}".\n`);
        return cancelled.length > 0 ? 0 : 1;
      }

      if (sub === "ratify") {
        const workflowId = positional[2] ?? "";
        if (!workflowId) throw new Error("Usage: astra workflow ratify <workflowId>");
        const result = await invokeWorkflow("workflow.ratify", { workflowId });
        out.write(`${JSON.stringify(result, null, 2)}\n`);
        return 0;
      }

      if (sub === "remove") {
        // Explicit, so it does not ask again; it deletes the saved task (it does not revoke it).
        const workflowId = positional[2] ?? "";
        if (!workflowId) throw new Error("Usage: astra workflow remove <workflowId>");
        const result = (await invokeWorkflow("workflow.remove", { workflowId })) as {
          removed?: boolean;
        };
        const removed = result.removed === true;
        if (asJson) out.write(`${JSON.stringify(result, null, 2)}\n`);
        else
          out.write(removed ? `Removed workflow ${workflowId}.\n` : `No workflow ${workflowId}.\n`);
        return removed ? 0 : 1;
      }

      if (sub === "import") {
        const pathArg = positional[2] ?? "";
        if (!pathArg) throw new Error("Usage: astra workflow import <path>");
        const result = await invokeWorkflow("workflow.import", { path: pathArg });
        out.write(`${JSON.stringify(result, null, 2)}\n`);
        return 0;
      }

      throw new Error(`Unknown workflow subcommand: ${sub}`);
    }

    if (cmd === "queue") {
      const invokeQueue = async (
        method: string,
        rpcParams: Record<string, unknown>,
      ): Promise<unknown> => {
        const { result } = await withClientOrStandalone(
          deps,
          standalone,
          (c) => c.call(method, rpcParams),
          (d) => {
            const handler = d.getRegisteredRpcHandler(method);
            if (!handler) throw new Error(`Queue handler "${method}" unavailable.`);
            return Promise.resolve(
              handler(rpcParams, {
                emitEvent: () => undefined,
                principal: resolveLocalIpcPrincipal(),
              }),
            );
          },
        );
        return result;
      };

      if (sub === "list" || sub === undefined) {
        const result = (await invokeQueue("queue.list", {})) as {
          jobs?: { id: string; title: string; state: string; priority: number }[];
        };
        if (asJson) {
          out.write(`${JSON.stringify(result, null, 2)}\n`);
        } else {
          for (const job of result.jobs ?? []) {
            out.write(`- ${job.id} [${job.state}] P${job.priority} ${job.title}\n`);
          }
        }
        return 0;
      }

      if (sub === "enqueue") {
        const title =
          (typeof flags["title"] === "string" ? flags["title"] : positional[2]) ?? "";
        if (!title.trim()) {
          throw new Error(
            "Usage: astra queue enqueue <title> [--task <text>] [--workflow <id>] [--priority <n>] [--workspace <id>] [--params <json>] [--dry-run]",
          );
        }
        let paramsObj: Record<string, unknown> | undefined;
        if (typeof flags["params"] === "string") {
          const parsed = JSON.parse(flags["params"]) as unknown;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("--params must be a JSON object.");
          }
          paramsObj = parsed as Record<string, unknown>;
        }
        const priority =
          typeof flags["priority"] === "string" ? Number(flags["priority"]) : undefined;
        const workflowId =
          typeof flags["workflow"] === "string"
            ? flags["workflow"]
            : typeof flags["workflowId"] === "string"
              ? flags["workflowId"]
              : undefined;
        const rawApprove =
          typeof flags["approve-steps"] === "string"
            ? flags["approve-steps"]
            : typeof flags["approve-step"] === "string"
              ? flags["approve-step"]
              : undefined;
        const approvedStepIds = rawApprove
          ? rawApprove
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
        const result = await invokeQueue("queue.enqueue", {
          title,
          ...(typeof flags["id"] === "string" ? { id: flags["id"] } : {}),
          ...(typeof flags["task"] === "string" ? { task: flags["task"] } : {}),
          ...(workflowId ? { workflowId } : {}),
          ...(typeof flags["workspace"] === "string" ? { workspaceId: flags["workspace"] } : {}),
          ...(priority !== undefined && Number.isFinite(priority) ? { priority } : {}),
          ...(paramsObj ? { params: paramsObj } : {}),
          ...(flags["dry-run"] === true ? { dryRun: true } : {}),
          ...(approvedStepIds && approvedStepIds.length > 0 ? { approvedStepIds } : {}),
          // Run by her own shell, the text is hers even once he lets the command run.
          ...(process.env[HER_COMMAND_ENV] !== undefined ? { notHis: true } : {}),
        });
        out.write(`${JSON.stringify(result, null, 2)}\n`);
        return 0;
      }

      if (sub === "pause" || sub === "resume" || sub === "cancel") {
        const jobId = positional[2] ?? "";
        if (!jobId) throw new Error(`Usage: astra queue ${sub} <jobId>`);
        const result = await invokeQueue(`queue.${sub}`, { id: jobId });
        out.write(`${JSON.stringify(result, null, 2)}\n`);
        return 0;
      }

      throw new Error(`Unknown queue subcommand: ${sub}`);
    }

    if (cmd === "daemon") {
      if (sub === "unit") {
        const action = positional[2] ?? "print";
        const platform = (
          typeof flags["platform"] === "string" ? flags["platform"] : process.platform
        ) as NodeJS.Platform;

        if (action === "print") {
          const unit = generateServiceUnit({ platform });
          if (asJson) {
            out.write(`${JSON.stringify(unit, null, 2)}\n`);
          } else {
            out.write(`# Target: ${unit.targetPath}\n${unit.content}`);
          }
          return 0;
        }
        if (action === "install") {
          const res = await installServiceUnit({ platform, runSystemCommands: true });
          // Without the system's own command the unit file is written but nothing starts it.
          out.write(
            asJson
              ? `${JSON.stringify(res, null, 2)}\n`
              : res.systemCommandProblem
                ? `Wrote ${res.unitName} to ${res.targetPath}, but it is not installed.\n`
                : `Installed ${res.unitName} at ${res.targetPath}\n`,
          );
          if (res.systemCommandProblem) {
            if (!asJson) err.write(`${res.systemCommandProblem}\n`);
            return 1;
          }
          return 0;
        }
        if (action === "uninstall") {
          const res = await uninstallServiceUnit({ platform, runSystemCommands: true });
          // Without the system's own command the file is gone but the task may still start her.
          out.write(
            asJson
              ? `${JSON.stringify(res, null, 2)}\n`
              : res.systemCommandProblem
                ? `Removed the service unit file at ${res.targetPath}, but the service may still be registered.\n`
                : `Uninstalled service unit at ${res.targetPath}\n`,
          );
          if (res.systemCommandProblem) {
            if (!asJson) err.write(`${res.systemCommandProblem}\n`);
            return 1;
          }
          return 0;
        }
        throw new Error(`Unknown daemon unit action: ${action}`);
      }

      if (sub === "status") {
        const client = deps.createClient ? deps.createClient() : new DaemonIpcClient();
        let reached = await reachDaemon(client);
        if (reached.state === "connected") {
          try {
            const health = await client.call("health");
            await remindOfPendingRecoveryKeyVia(client, err, deps.repairClock ?? realClock);
            await client.close();
            out.write(
              asJson
                ? `${JSON.stringify({ running: true, health }, null, 2)}\n`
                : `AstraDaemon is running (pid=${(health as { pid?: number }).pid ?? "?"})\n`,
            );
            return 0;
          } catch (error) {
            // Hers, but it did not answer (stopping, say, or its token refused): not "stopped".
            await client.close().catch(() => undefined);
            reached = {
              state: "unknown",
              why: `it did not answer: ${error instanceof Error ? error.message : String(error)}`,
            };
          }
        }
        if (reached.state === "unknown") {
          // Neither "running" nor "not running": exit code 2, and why.
          out.write(
            asJson
              ? `${JSON.stringify({ running: null, reason: reached.why }, null, 2)}\n`
              : `Could not tell whether AstraDaemon is running: ${reached.why}\n`,
          );
          return 2;
        }
        out.write(
          asJson
            ? `${JSON.stringify({ running: false }, null, 2)}\n`
            : "AstraDaemon is not running.\n",
        );
        return 1;
      }

      if (sub === "stop") {
        const client = deps.createClient ? deps.createClient() : new DaemonIpcClient();
        await client.connect();
        await client.call("shutdown");
        await client.close();
        out.write("AstraDaemon shutdown requested.\n");
        return 0;
      }

      if (sub === "start") {
        if (flags["foreground"] === true) {
          const removeGuards = installHeadlessDaemonProcessGuards({ stderr: err });
          try {
            const daemon = deps.createDaemon
              ? deps.createDaemon()
              : new AstraDaemon({
                  serveIpcWhileLocked: true,
                  turnBudgets: DEFAULT_TURN_BUDGETS,
                  // No desktop of its own: with none attached, a repair report goes to his phone.
                  selfRepair: { phoneWhenNoDesktop: true },
                });
            await daemon.start();
            remindOfPendingRecoveryKey(
              shouldPromptRecoveryKey(daemon.hasSavedUserData(), {
                recoveryKeyPending: daemon.getEncryptedStore()?.isRecoveryKeyPending() === true,
              }),
              err,
            );
            const lockedNote = daemon.isLocked()
              ? " (locked — unlock via auth.unlockWithPassphrase)"
              : "";
            out.write(
              `AstraDaemon listening on ${daemon.getIpcServer()?.socketPath ?? "in-process"}${lockedNote}\n`,
            );
            await new Promise<void>((resolveStop) => {
              const onSig = (): void => {
                process.off("SIGINT", onSig);
                process.off("SIGTERM", onSig);
                void daemon.stop().finally(resolveStop);
              };
              process.on("SIGINT", onSig);
              process.on("SIGTERM", onSig);
            });
            return 0;
          } finally {
            removeGuards();
          }
        }

        const cliPath = resolve(import.meta.dirname, "index.ts");
        const pid = deps.spawnDetachedDaemon
          ? deps.spawnDetachedDaemon(cliPath)
          : (() => {
              const child = spawn(
                process.execPath,
                [cliPath, "daemon", "start", "--foreground"],
                // It opens her data, so it is the one program handed the passphrase back.
                {
                  detached: true,
                  stdio: "ignore",
                  env: { ...process.env, ...heldPassphraseForOwnProgram() },
                },
              );
              child.unref();
              return child.pid;
            })();
        out.write(
          asJson
            ? `${JSON.stringify({ started: true, pid: pid ?? null }, null, 2)}\n`
            : `Started AstraDaemon in background (pid=${pid ?? "unknown"}).\n`,
        );
        return 0;
      }

      throw new Error(`Unknown daemon subcommand: ${sub}`);
    }

    if (cmd === "chat" || cmd === "run") {
      const taskId = typeof flags["task"] === "string" ? flags["task"] : "default";
      const modelOverride = typeof flags["model"] === "string" ? flags["model"] : undefined;
      const dryRun = flags["dry-run"] === true;
      const explicitRemoteFlag = flags["consent-remote"] === true || flags["yes-remote"] === true;
      const consentedTargets = new Set<string>();
      const messageText = positional.slice(1).join(" ").trim();
      const stdinStream = deps.stdin ?? process.stdin;
      const canPromptConsent =
        !asJson &&
        Boolean((stdinStream as NodeJS.ReadStream & { isTTY?: boolean }).isTTY);

      if (cmd === "run" && !messageText) {
        throw new Error("Usage: astra run <prompt>");
      }

      const promptConfirm = async (question: string, chatLines?: ChatLines): Promise<string> => {
        if (chatLines) {
          return ((await chatLines.answer(question)) ?? "").trim();
        }
        const promptRl = createInterface({
          input: stdinStream,
          output: promptOutputFor(out),
        });
        try {
          return (await promptRl.question(question)).trim();
        } finally {
          promptRl.close();
        }
      };

      const sendWithConsent = async (
        textToSend: string,
        chatLines?: ChatLines,
      ): Promise<unknown> => {
        let lastTargetKey = "";
        /**
         * The consent this message carries, if any, and the model it is for. Consent goes
         * with the model it was given for (`cloudConsentTarget`): if the task is bound to
         * another model by the time the turn runs, the daemon refuses it instead of sending.
         */
        const resolveConsent = (
          state: {
            activeTarget?: {
              provider?: string;
              scope?: string;
              host?: string | null;
              leavesMachine?: boolean;
            };
          } | null,
          consentFor: string | undefined,
        ): { cloudConsent?: true; cloudConsentTarget?: string } => {
          const t = state?.activeTarget;
          if (t?.leavesMachine && t.provider && t.scope) {
            lastTargetKey = offMachineConsentKey({
              provider: t.provider,
              scope: t.scope,
              host: t.host ?? null,
            });
          } else if (t && t.leavesMachine === false) {
            lastTargetKey = "";
          }
          const target =
            consentFor !== undefined
              ? consentFor
              : explicitRemoteFlag || (lastTargetKey && consentedTargets.has(lastTargetKey))
                ? lastTargetKey
                : undefined;
          if (target === undefined) return {};
          // Without a known target (a client that cannot say where the turn goes) the daemon
          // fixes it to where the message goes as it is received.
          return target
            ? { cloudConsent: true, cloudConsentTarget: target }
            : { cloudConsent: true };
        };

        const runOnce = async (consentFor?: string): Promise<unknown> => {
          // Her words go to stdout as they come. A long read of her brain's (one on the processor
          // alone takes a minute or more) is said once, on stderr, so stdout stays her reply.
          let toldStillThinking = false;
          let midLine = false;
          const showBrainEvent = (be: { type?: string; delta?: string; label?: unknown }): void => {
            if (be.type === "text" && typeof be.delta === "string") {
              out.write(be.delta);
              if (be.delta.length > 0) midLine = !be.delta.endsWith("\n");
            } else if (
              be.type === "waiting" &&
              typeof be.label === "string" &&
              !toldStillThinking
            ) {
              toldStillThinking = true;
              err.write(`${midLine ? "\n" : ""}Still thinking…\n`);
              midLine = false;
            }
          };
          const { result } = await withClientOrStandalone(
            deps,
            standalone,
            async (c) => {
              let state: {
                activeTarget?: {
                  provider?: string;
                  scope?: string;
                  host?: string | null;
                  leavesMachine?: boolean;
                };
              } | null = null;
              try {
                state = (await c.call("routing.getSessionConsent", {
                  taskId,
                  ...(modelOverride ? { modelOverride } : {}),
                })) as typeof state;
              } catch {
                // Minimal mock clients may only implement chat.send.
              }
              const consent = resolveConsent(state, consentFor);
              return await c.call(
                "chat.send",
                {
                  taskId,
                  text: textToSend,
                  ...(modelOverride ? { modelOverride } : {}),
                  ...(dryRun ? { dryRun: true } : {}),
                  ...consent,
                },
                (ev) => {
                  if (!asJson && ev.event === "brain:event") {
                    showBrainEvent(ev.params as { type?: string; delta?: string; label?: unknown });
                  }
                },
              );
            },
            async (d) => {
              const state = d.getOffMachineConsentState(taskId, modelOverride);
              const consent = resolveConsent(state, consentFor);
              return await d.sendChat(
                {
                  taskId,
                  text: textToSend,
                  ...(modelOverride ? { modelOverride } : {}),
                  ...(dryRun ? { dryRun: true } : {}),
                  ...consent,
                },
                (ev, evParams) => {
                  if (!asJson && ev === "brain:event") {
                    showBrainEvent(evParams as { type?: string; delta?: string; label?: unknown });
                  }
                },
              );
            },
          );
          return result;
        };

        try {
          return await runOnce();
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          if (!/Off-machine inference consent required/i.test(msg) || !canPromptConsent) {
            const formatted = formatChatModelError(msg, {
              hasConfiguredModel: Boolean(modelOverride),
              ...(modelOverride ? { modelOverride } : {}),
            });
            if (formatted !== msg) {
              throw new Error(formatted, { cause: error });
            }
            throw error;
          }
          // The model the question is about, as it stood when the message was sent. The
          // answer is consent for that model only, even if the task is moved meanwhile.
          const asked = lastTargetKey;
          const answer = await promptConfirm(
            `${msg}\nSend prompts for this session to this off-machine model? [y/N] `,
            chatLines,
          );
          if (!/^(?:y|yes)$/i.test(answer)) {
            throw new Error("Off-machine inference aborted: consent not granted.", {
              cause: error,
            });
          }
          if (asked) consentedTargets.add(asked);
          return await runOnce(asked);
        }
      };

      if (messageText) {
        const result = await sendWithConsent(messageText);
        if (asJson) {
          out.write(`${JSON.stringify(result, null, 2)}\n`);
        } else {
          out.write("\n");
        }
        return 0;
      }

      // Interactive REPL mode for `astra chat` without positional prompt.
      const rl = createInterface({
        input: stdinStream,
        output: promptOutputFor(out),
      });
      const chatLines = new ChatLines(rl);
      try {
        out.write("Astra Navi CLI chat (type /exit to quit, /new to reset)\n");
        for (;;) {
          const typed = await chatLines.next("you> ");
          if (typed === null) break;
          const line = typed.trim();
          if (!line) continue;
          if (line === "/exit" || line === "/quit") break;
          if (line === "/new") {
            consentedTargets.clear();
            await withClientOrStandalone(
              deps,
              standalone,
              (c) => c.call("chat.new"),
              async (d) => {
                d.clearOffMachineSessionConsent();
                await d.getBrain()?.newConversation();
                return { ok: true };
              },
            );
            out.write("[new conversation]\n");
            continue;
          }
          await sendWithConsent(line, chatLines);
          out.write("\n");
        }
      } finally {
        rl.close();
      }
      return 0;
    }

    if (cmd === "vcr") {
      const sub = positional[1];
      if (sub === "replay") {
        const filePath = positional[2];
        if (!filePath) {
          throw new Error("Usage: astra vcr replay <cassette.vcr.json[.gz]> [--json]");
        }
        const cassette = await loadSessionVcrCassette(resolve(filePath));
        const report = await replaySessionVcr(cassette, {
          workspace: process.cwd(),
          home: process.env["HOME"] ?? "/home/user",
        });
        if (asJson) {
          out.write(`${JSON.stringify(report, null, 2)}\n`);
        } else {
          out.write(
            `Session VCR Replay (${report.cassetteId}): ${report.totalTurns} turns, ` +
              `${report.totalToolEvents} tool events, turnLock=${report.turnLockMatched}/${report.totalToolEvents} matched, ` +
              `shadowIfc=${report.shadowIfcMatched}/${report.shadowIfcEvaluated} matched, ` +
              `benignBlockCandidates=${report.shadowIfcBenignBlockCandidates}, ` +
              `propagationBugs=${report.shadowIfcPropagationBugs}\n`,
          );
        }
        return report.turnLockDrifted === 0 && report.shadowIfcPropagationBugs === 0 ? 0 : 1;
      }
      if (sub === "diff") {
        const baselinePath = positional[2];
        const candidatePath = positional[3];
        if (!baselinePath || !candidatePath) {
          throw new Error(
            "Usage: astra vcr diff <baseline.vcr.json[.gz]> <candidate.vcr.json[.gz]> [--json]",
          );
        }
        const baseline = await loadSessionVcrCassette(resolve(baselinePath));
        const candidate = await loadSessionVcrCassette(resolve(candidatePath));
        const diff = diffSessionVcr(baseline, candidate);
        if (asJson) {
          out.write(`${JSON.stringify(diff, null, 2)}\n`);
        } else {
          out.write(
            `Session VCR Diff: ${diff.identical ? "IDENTICAL" : `DRIFT (${diff.eventDiffs.length} event diffs, turnCountDelta=${diff.turnCountDelta})`}\n`,
          );
        }
        return diff.identical ? 0 : 1;
      }
      if (sub === "purge") {
        const targetDir = positional[2];
        if (!targetDir || flags["yes"] !== true) {
          throw new Error(
            "Usage: astra vcr purge <dir> [--session <id>] [--cassette <id>] --yes [--json]",
          );
        }
        const sessionId = typeof flags["session"] === "string" ? flags["session"] : undefined;
        const cassetteId = typeof flags["cassette"] === "string" ? flags["cassette"] : undefined;
        const res = await purgeSessionVcrCassettes(resolve(targetDir), {
          ...(sessionId ? { sessionId } : {}),
          ...(cassetteId ? { cassetteId } : {}),
        });
        if (asJson) {
          out.write(`${JSON.stringify(res, null, 2)}\n`);
        } else {
          out.write(
            `Purged ${res.purgedCount} Session VCR cassette(s) (skipped ${res.skippedCount}).\n`,
          );
        }
        return 0;
      }
      throw new Error("Usage: astra vcr replay | diff | purge ...");
    }

    if (cmd === "life") {
      const sub = positional[1];
      const heldEnv = heldPassphraseForOwnProgram();
      const heldPass =
        typeof heldEnv["ASTRA_NAVI_PASSPHRASE"] === "string"
          ? heldEnv["ASTRA_NAVI_PASSPHRASE"]
          : undefined;
      const passphrase =
        (typeof flags["bundle-passphrase"] === "string"
          ? flags["bundle-passphrase"]
          : typeof flags["passphrase"] === "string"
            ? flags["passphrase"]
            : undefined) ??
        heldPass ??
        process.env["ASTRA_LIFE_PASSPHRASE"];
      const targetDataDir = resolve(
        typeof flags["data-dir"] === "string" ? flags["data-dir"] : (deps.dataDir ?? dataDir()),
      );
      const openSealedStore = (fallbackPassphrase?: string): EncryptedStore => {
        const storePassphrase =
          (typeof flags["store-passphrase"] === "string" ? flags["store-passphrase"] : undefined) ??
          heldPass ??
          fallbackPassphrase;
        const osProbe = deps.osKeyring ? deps.osKeyring() : createOsKeyringBackend();
        const keyring = osProbe.available && osProbe.keyring ? osProbe.keyring : null;
        return new EncryptedStore({
          dataDir: targetDataDir,
          ...(storePassphrase ? { passphrase: storePassphrase } : {}),
          ...(keyring ? { keyring } : {}),
          secretBackend: osProbe.probe,
        });
      };

      if (sub === "export") {
        const outputPath = positional[2];
        if (!outputPath || !passphrase) {
          throw new Error(
            "Usage: astra life export <output.anlife> --bundle-passphrase <passphrase> [--store-passphrase <passphrase>] [--data-dir <dir>] [--json]",
          );
        }
        const enc = openSealedStore(passphrase);
        const { memoryOs, receiptStore } = openAnlifeStoresForDataDir({
          dataDir: targetDataDir,
          encryptedStore: enc,
        });
        const summary = await exportAnlifeBundle({
          outputPath: resolve(outputPath),
          passphrase,
          memoryOs,
          receiptStore,
          dataDir: targetDataDir,
        });
        if (asJson) {
          out.write(`${JSON.stringify(summary, null, 2)}\n`);
        } else {
          out.write(
            `Exported portable .anlife (${summary.schema}) bundle "${summary.bundleId}" -> ${summary.outputPath} ` +
              `(${summary.compressedBytes} bytes, sha256=${summary.manifestSha256.slice(0, 12)}…, ` +
              `episodic=${summary.counts.episodicEvents}, semantic=${summary.counts.semanticNotes}, ` +
              `skills=${summary.counts.proceduralSkills}, compartments=${summary.counts.activeCompartments})\n`,
          );
        }
        return 0;
      }

      if (sub === "verify") {
        const inputPath = positional[2];
        if (!inputPath || !passphrase) {
          throw new Error(
            "Usage: astra life verify <input.anlife> --bundle-passphrase <passphrase> [--json]",
          );
        }
        const verified = await verifyAnlifeBundle(resolve(inputPath), passphrase);
        if (asJson) {
          out.write(
            `${JSON.stringify(
              {
                ok: verified.ok,
                schema: verified.schema,
                bundleId: verified.bundleId,
                exportedAt: verified.exportedAt,
                manifestSha256: verified.manifestSha256,
                counts: verified.counts,
                exclusionsAudit: verified.exclusionsAudit,
              },
              null,
              2,
            )}\n`,
          );
        } else {
          out.write(
            `Verified .anlife (${verified.schema}) bundle "${verified.bundleId}": PASS ` +
              `(sha256=${verified.manifestSha256.slice(0, 12)}…, episodic=${verified.counts.episodicEvents}, ` +
              `semantic=${verified.counts.semanticNotes}, compartments=${verified.counts.activeCompartments})\n`,
          );
        }
        return 0;
      }

      if (sub === "import") {
        const inputPath = positional[2];
        if (!inputPath || !passphrase) {
          throw new Error(
            "Usage: astra life import <input.anlife> --bundle-passphrase <passphrase> [--store-passphrase <passphrase>] [--data-dir <dir>] [--json]",
          );
        }
        const enc = openSealedStore(passphrase);
        const { memoryOs } = openAnlifeStoresForDataDir({
          dataDir: targetDataDir,
          encryptedStore: enc,
        });
        const imported = await importAnlifeBundle({
          inputPath: resolve(inputPath),
          passphrase,
          targetMemoryOs: memoryOs,
        });
        if (asJson) {
          out.write(`${JSON.stringify(imported, null, 2)}\n`);
        } else {
          out.write(
            `Imported .anlife (${imported.schema}) bundle "${imported.bundleId}" into ${targetDataDir}: ` +
              `episodic=${imported.importedStats.episodicTotalCount}, semantic=${imported.importedStats.semanticNoteCount}, ` +
              `skills=${imported.importedStats.proceduralSkillCount}, compartments=${imported.importedStats.activeCompartmentCount}, ` +
              `antiResurrectionDigests=${imported.antiResurrectionDigestsCount}\n`,
          );
        }
        return 0;
      }

      throw new Error(
        "Usage: astra life export | verify | import ... (--bundle-passphrase <passphrase> or ASTRA_LIFE_PASSPHRASE)",
      );
    }

    throw new Error(`Unknown command: ${cmd}`);
  } catch (error) {
    if (
      error instanceof KeyUnavailableError ||
      (error instanceof Error && (error as { code?: unknown }).code === "KEY_UNAVAILABLE")
    ) {
      err.write(
        `${error.message}\n` +
          "Recovery options:\n" +
          "  - Set ASTRA_NAVI_PASSPHRASE and retry, OR\n" +
          "  - Run astra recovery-key use and type your recovery key (ANRK1-...), OR\n" +
          "  - Open Astra Navi Desktop Settings to unlock with your OS keyring, recovery key (ANRK1-...), recovery passphrase, or .anprof backup.\n",
      );
      return 1;
    }
    err.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

export interface HeadlessDaemonGuardOptions {
  stderr?: CliOutputStream;
  onUnhandledRejection?: (reason: unknown) => void;
}

/**
 * Installs an `unhandledRejection` guard for the headless daemon process so an unexpected
 * background rejection logs a secret-scrubbed diagnostic instead of crashing the daemon.
 * Returns a disposer that removes the installed listener.
 */
export function installHeadlessDaemonProcessGuards(
  options: HeadlessDaemonGuardOptions = {},
): () => void {
  const errOut = options.stderr ?? process.stderr;
  const onRejection = (reason: unknown): void => {
    const raw =
      reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
    const safe = withoutSecrets(raw);
    try {
      errOut.write(`[astra-daemon] unhandledRejection: ${safe}\n`);
    } catch {
      // Ignore stderr write errors while exiting or under broken pipes.
    }
    options.onUnhandledRejection?.(reason);
  };
  process.on("unhandledRejection", onRejection);
  return () => {
    process.off("unhandledRejection", onRejection);
  };
}

function isExecutedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    // The URL's own path keeps `%20` for a space and, on Windows, a `/` before the drive:
    // as a file name it is not there, and a run through a link to this file did nothing.
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return import.meta.url === pathToFileURL(entry).href;
  }
}

if (isExecutedDirectly()) {
  // Before anything starts: no command, model server or other program it starts gets her key.
  holdPassphraseOutOfEnvironment();
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
