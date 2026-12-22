#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface, type Interface as ReadlineInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { KeyUnavailableError } from "../core/encryptedStore.ts";
import { aboutSize, HELPER_MODEL_KEYS, helperModelSizeMb } from "../core/helperModels.ts";
import type { HelperModelStatus } from "../core/helperModels.ts";
import {
  herRecordsOpenElsewhere,
  recoverEncryptedStoreAccess,
  shouldPromptRecoveryKey,
} from "../core/keyRecovery.ts";
import { dataDir } from "../core/paths.ts";
import {
  createOsKeyringBackend,
  heldPassphraseForOwnProgram,
  holdPassphraseOutOfEnvironment,
  withoutSecrets,
} from "../core/secrets.ts";
import { realClock } from "../core/selfRepair/clock.ts";
import { DEFAULT_TURN_BUDGETS } from "../core/turnBudget.ts";
import { floatToPcm16le, wavFromPcm16le } from "../core/voice/pcm16.ts";
import { DaemonIpcClient } from "../daemon/ipcServer.ts";
import { AstraDaemon, type RecallModelStatus } from "../daemon/runtime.ts";
import {
  generateServiceUnit,
  installServiceUnit,
  uninstallServiceUnit,
} from "../daemon/serviceUnits.ts";
import { CUSTOM_MODELS_HELP_LINES } from "./customModels.ts";
import { DOCTOR_HELP_LINES, runDoctorCommand } from "./doctor.ts";
import { runConfigAndCoreCommand } from "./index/configAndCoreCommands.ts";
import { runExtensionsAndDataCommand } from "./index/extensionsAndDataCommands.ts";
import {
  BUILT_IN_STANDING_IN_LINE,
  cannotTellWhetherRunning,
  reachDaemon,
  remindOfPendingRecoveryKey,
  remindOfPendingRecoveryKeyVia,
  withClientOrStandalone,
} from "./index/helpers.ts";
import { runOpsAndSessionCommand } from "./index/opsAndSessionCommands.ts";
import type { CliCommandContext, CliDeps, CliOutputStream, ParsedArgs } from "./index/types.ts";

export type { CliDeps, CliOutputStream };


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

/** On stderr, once a self-repair call has gone unanswered for a moment. */
export const REPAIR_STILL_WAITING_LINE = "Still waiting for her daemon to answer…\n";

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
  const ctx: CliCommandContext = {
    positional,
    flags,
    multiFlags,
    asJson,
    standalone,
    out,
    err,
    deps,
    cmd,
    sub,
  };

  try {
    const configCoreResult = await runConfigAndCoreCommand(ctx, REPAIR_STILL_WAITING_LINE);
    if (configCoreResult !== null) return configCoreResult;
    const extDataResult = await runExtensionsAndDataCommand(ctx);
    if (extDataResult !== null) return extDataResult;
    const opsSessionResult = await runOpsAndSessionCommand(ctx);
    if (opsSessionResult !== null) return opsSessionResult;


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
