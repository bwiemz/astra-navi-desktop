import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { writeExportFile } from "../../core/exportFiles.ts";
import type { ImportedSkillEntry } from "../../core/importedSkillRecord.ts";
import type { ConnectorPurgeResult } from "../../core/memoryConnectors/index.ts";
import {
  requireSingleConnectorKind,
  type ConnectorScopePrompt,
  type ConnectorStatusView,
} from "../../core/memoryConnectors/types.ts";
import {
  formatMigrationReport,
  runAgentMigration,
  type MigrationSourceKind,
} from "../../core/migrationImport.ts";
import { dataDir } from "../../core/paths.ts";
import type { AstraDaemon } from "../../daemon/runtime.ts";
import { withClientOrStandalone } from "./helpers.ts";
import type { CliCommandContext } from "./types.ts";

export async function runExtensionsAndDataCommand(
  ctx: CliCommandContext,
): Promise<number | null> {
  const { positional, flags, multiFlags, asJson, standalone, out, err, deps, cmd, sub } = ctx;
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

  return null;
}
