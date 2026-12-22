import type { ChatSessionModelFunctions } from "node-llama-cpp";
import { defineChatSessionFunction } from "../toolFunction.ts";
import { detailFromDiagnostic, detailFromTestFailure } from "../detailItems.ts";
import { resolvePluginTool, type PluginRegistry } from "../pluginSdk.ts";
import type { DetailItem } from "../../shared/ipc.ts";
import { guardedImpl } from "./gate.ts";
import type { PluginToolExecutor, ToolHost } from "./types.ts";

/**
 * The key a plugin action's executor is kept under: the plugin's id and the tool's name. Tool
 * names come from each plugin's own manifest, so two plugins can declare the same one; keyed
 * by both, each keeps its own executor and neither can be handed the other's calls.
 */
export function pluginExecutorKey(pluginId: string, toolName: string): string {
  return `${pluginId}\u0000${toolName}`;
}

/**
 * The names of approved plugin actions that do not say which plugin they mean, with the
 * plugins they could mean, by `resolvePluginTool`'s rule: such a name is offered by none of
 * them in chat and refused for a workflow step.
 */
export function ambiguousPluginToolNames(
  tools: readonly { pluginId: string; spec: { name: string } }[],
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const { pluginId, spec } of tools) {
    for (const name of [spec.name, `plugin:${pluginId}:${spec.name}`]) {
      const resolved = resolvePluginTool(tools, name);
      if (!resolved.ok && resolved.why === "ambiguous") out.set(name, resolved.pluginIds);
    }
  }
  return out;
}

const CODING_COMPANION_ID = "coding-companion";

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function finiteInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.trunc(v)) : undefined;
}

/**
 * The coding companion's errors and failed tests, for the card. Its result is a JSON string from
 * a plugin, so every field is checked and anything odd is left out; this never throws, and the
 * string the model gets is not touched.
 */
function noteCompanionDetail(host: ToolHost, toolName: string, result: string): void {
  try {
    if (typeof result !== "string" || host.noteDetail === undefined) return;
    // The manifest declares these as "plugin:code.diagnostics" and "plugin:code.run_tests".
    const bare = toolName.replace(/^plugin:/, "");
    if (bare !== "code.diagnostics" && bare !== "code.run_tests") return;
    const parsed: unknown = JSON.parse(result);
    if (!isRecord(parsed)) return;
    const roots = [host.policy().workspace];
    const items: DetailItem[] = [];
    if (bare === "code.diagnostics") {
      if (!Array.isArray(parsed["items"])) return;
      for (const raw of parsed["items"] as unknown[]) {
        if (!isRecord(raw) || raw["severity"] !== "error") continue;
        if (typeof raw["file"] !== "string" || typeof raw["message"] !== "string") continue;
        const line = finiteInt(raw["line"]);
        const column = finiteInt(raw["column"]);
        const item = detailFromDiagnostic(
          {
            file: raw["file"],
            line: line ?? 0,
            column: column ?? 0,
            endLine: 0,
            endColumn: 0,
            severity: "error",
            message: raw["message"],
          },
          roots,
        );
        if (!item) continue;
        // A place the plugin did not give is left out: never shown as "file:0", read as "line 0".
        if (line === undefined) delete item.line;
        if (column === undefined) delete item.column;
        items.push(item);
      }
    } else {
      if (!Array.isArray(parsed["failures"])) return;
      for (const raw of parsed["failures"] as unknown[]) {
        if (!isRecord(raw) || typeof raw["name"] !== "string") continue;
        if (typeof raw["message"] !== "string") continue;
        const line = finiteInt(raw["line"]);
        items.push(
          detailFromTestFailure(
            {
              name: raw["name"],
              message: raw["message"],
              ...(typeof raw["file"] === "string" && raw["file"] !== ""
                ? { file: raw["file"] }
                : {}),
              ...(line !== undefined ? { line } : {}),
            },
            roots,
          ),
        );
      }
    }
    if (items.length > 0) host.noteDetail(items);
  } catch {
    // A card is a courtesy; a plugin's odd answer must never fail the tool.
  }
}

/**
 * Exposes tools declared by verified Ed25519-signed community capability packs under `plugin:`
 * names, enforcing both declared plugin scopes and `core/permissions.ts` via `guarded`. Each
 * tool runs its own plugin's executor, and is offered only under a name that means that one
 * action (`resolvePluginTool`): a name two approved plugins could both answer to is not.
 */
export function createPluginToolsImpl(
  host: ToolHost,
  registry: PluginRegistry,
  executors: ReadonlyMap<string, PluginToolExecutor>,
): ChatSessionModelFunctions {
  if (!registry.enabled) return {};
  const entries: [string, ChatSessionModelFunctions[string]][] = [];
  const seenKeys = new Set<string>();
  const approvedTools = registry.listApprovedDeclaredTools();
  for (const { pluginId, spec } of approvedTools) {
    const toolKey = spec.name.startsWith("plugin:") ? spec.name : `plugin:${pluginId}:${spec.name}`;
    if (!toolKey.startsWith("plugin:") || seenKeys.has(toolKey)) continue;
    // The name she calls it by must lead back to this plugin's action and no other.
    const resolved = resolvePluginTool(approvedTools, toolKey);
    if (!resolved.ok || resolved.tool.pluginId !== pluginId || resolved.tool.spec !== spec) {
      continue;
    }
    const execute = executors.get(pluginExecutorKey(pluginId, spec.name));
    if (!execute) continue;
    seenKeys.add(toolKey);
    const fn = defineChatSessionFunction({
      description: spec.description,
      params: { type: "object", properties: {} },
      handler: guardedImpl<Record<string, unknown>>(
        host,
        toolKey,
        () => `Running ${spec.name}`,
        async (input) => {
          if (!registry.isPluginApproved(pluginId)) {
            throw new Error(`Plugin "${pluginId}" has not been explicitly approved by the user.`);
          }
          if (!registry.hasPermission(pluginId, spec.requiredScope)) {
            throw new Error(
              `Plugin "${pluginId}" lacks required permission scope "${spec.requiredScope}".`,
            );
          }
          const signal = host.signal();
          const result = await execute(spec.name, input, signal ? { signal } : undefined);
          host.noteOutsideText();
          if (pluginId === CODING_COMPANION_ID) noteCompanionDetail(host, spec.name, result);
          return result;
        },
      ),
    });
    entries.push([toolKey, fn as ChatSessionModelFunctions[string]]);
  }
  return Object.fromEntries(entries) as ChatSessionModelFunctions;
}
