import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  exportAnlifeBundle,
  importAnlifeBundle,
  openAnlifeStoresForDataDir,
  verifyAnlifeBundle,
} from "../../core/anlifeBundle.ts";
import { EncryptedStore } from "../../core/encryptedStore.ts";
import { offMachineConsentKey } from "../../core/openaiBackend.ts";
import { dataDir } from "../../core/paths.ts";
import {
  diffSessionVcr,
  loadSessionVcrCassette,
  purgeSessionVcrCassettes,
  replaySessionVcr,
} from "../../core/replay.ts";
import { createOsKeyringBackend, heldPassphraseForOwnProgram } from "../../core/secrets.ts";
import { HER_COMMAND_ENV } from "../../core/shell.ts";
import { formatChatModelError } from "../../daemon/bootstrap/chatDispatch.ts";
import { DaemonIpcClient, resolveLocalIpcPrincipal } from "../../daemon/ipcServer.ts";
import {
  cannotTellWhetherRunning,
  ChatLines,
  promptOutputFor,
  reachDaemon,
  withClientOrStandalone,
} from "./helpers.ts";
import type { CliCommandContext } from "./types.ts";

export async function runOpsAndSessionCommand(
  ctx: CliCommandContext,
): Promise<number | null> {
  const { positional, flags, asJson, standalone, out, err, deps, cmd, sub } = ctx;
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

  return null;
}
