import { SEALED_CONFIG_PATHS } from "../../core/configSecrets.ts";
import {
  isLockedDefaultRuleId,
  type DataRoutingRule,
  type RoutingMode,
} from "../../core/dataRoutingPolicy.ts";
import type { ExclusionRule } from "../../core/exclusionPolicy.ts";
import {
  aboutSize,
  HELPER_MODEL_KEYS,
  isHelperModelKey,
  type HelperModelStatus,
} from "../../core/helperModels.ts";
import { realClock } from "../../core/selfRepair/clock.ts";
import { RepairCallLate, withRepairDeadline } from "../../core/selfRepair/deadline.ts";
import type { RepairJob } from "../../core/selfRepair/journal.ts";
import { partLabel } from "../../core/selfRepair/labels.ts";
import { engineHoldLine, summaryRow, targetOf } from "../../core/selfRepair/report.ts";
import { HER_COMMAND_ENV } from "../../core/shell.ts";
import { resolveLocalIpcPrincipal } from "../../daemon/ipcServer.ts";
import type { RecallModelStatus } from "../../daemon/runtime.ts";
import { summarizeExclusionRule } from "../../shared/exclusionRuleSummary.ts";
import { runBrainDownloadCommand } from "../brainDownloadCommand.ts";
import { isCustomModelsSubcommand, runCustomModelsCommand } from "../customModels.ts";
import {
  parseProviderModelSpec,
  REPAIR_TARGET_FORMS,
  RETRY_SERVER_LINE,
  withClientOrStandalone,
  withStandaloneDaemon,
} from "./helpers.ts";
import type { CliCommandContext } from "./types.ts";

interface ExclusionsAnswer {
  ok: boolean;
  error?: string;
  rules?: ExclusionRule[];
  rule?: ExclusionRule;
  removed?: boolean;
}

function settled(answer: ExclusionsAnswer): ExclusionsAnswer {
  if (!answer.ok && answer.error) throw new Error(answer.error);
  return answer;
}

function exclusionRuleLine(rule: ExclusionRule | undefined): string {
  return rule ? `  ${rule.id}  ${summarizeExclusionRule(rule)}\n` : "";
}

/** The user's own rules first: the built-in ones hold hundreds of names. */
function exclusionRulesText(rules: readonly ExclusionRule[]): string {
  const own = rules.filter((rule) => !rule.locked);
  const builtIn = rules.filter((rule) => rule.locked);
  return [
    "Your rules:\n",
    ...(own.length > 0 ? own.map(exclusionRuleLine) : ["  none\n"]),
    "Built in, always on (--json lists every name):\n",
    ...builtIn.map(exclusionRuleLine),
  ].join("");
}

export async function runConfigAndCoreCommand(
  ctx: CliCommandContext,
  repairStillWaitingLine: string,
): Promise<number | null> {
  const { positional, flags, multiFlags, asJson, standalone, out, err, deps, cmd, sub } = ctx;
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
            onSlow: () => err.write(repairStillWaitingLine),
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
          `${partLabel(parsed)} is repaired by the desktop app. To stop it, turn it off in Settings → Rules & checks → Self-repair (it stops within a minute); to try again, restart the desktop app.\n`,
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

      if (sub === "brain") return runBrainDownloadCommand(ctx);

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
        out.write(
          asJson
            ? `${JSON.stringify(result, null, 2)}\n`
            : exclusionRulesText(settled(result as ExclusionsAnswer).rules ?? []),
        );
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
        out.write(
          asJson
            ? `${JSON.stringify(result, null, 2)}\n`
            : `Added:\n${exclusionRuleLine(settled(result as ExclusionsAnswer).rule)}`,
        );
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
        if (!asJson && !settled(result as ExclusionsAnswer).removed) {
          throw new Error(`Exclusion rule "${id}" not found.`);
        }
        out.write(asJson ? `${JSON.stringify(result, null, 2)}\n` : `Removed "${id}".\n`);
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

  return null;
}
