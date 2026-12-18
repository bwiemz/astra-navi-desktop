import { performance } from "node:perf_hooks";
import { ipcMain } from "electron";
import type { Brain } from "../core/brain.ts";
import type { ConfigStore } from "../core/config.ts";
import {
  DeferredToolCatalog,
  TIER0_CORE_TOOL_NAMES,
  type DeferredToolCategory,
  type DeferredToolDescriptor,
  type IndexedDeferredTool,
} from "../core/deferredToolCatalog.ts";
import type { McpHub } from "../core/mcpClient.ts";
import { createDeferredMcpDescriptors } from "../core/mcpTools.ts";
import { TOOLS } from "../core/permissions.ts";
import { HINTS } from "../core/toolRouter.ts";
import type { A2aFleetController } from "../daemon/handlers/a2aFleetHandlers.ts";
import type { RoomProtocolsController } from "../daemon/handlers/roomProtocolsHandlers.ts";
import {
  TOOL_CATALOG_IPC_CHANNELS,
  type ToolCatalogCategory,
  type ToolCatalogEntryView,
  type ToolCatalogSearchResponse,
  type ToolCatalogSnapshotView,
} from "../shared/v70ToolCatalogIpc.ts";

/**
 * Main-process IPC controller for the Phase v7.0 Workbench *Tool Catalog & Search* tab
 * (`src/main/toolCatalogIpc.ts`).
 *
 * Security Invariants:
 * - Every `ipcMain.handle` validates `assertWorkbenchWindow` (`isAuthorizedSender(event)`).
 * - Mutating `sync` handler enforces `assertDataUnlocked(...)` fail-closed.
 * - Passive `snapshot` and `search` are strictly read-only and never taint clean turns.
 */

export { TOOL_CATALOG_IPC_CHANNELS };

export interface ToolCatalogIpcDeps {
  readonly config: ConfigStore;
  readonly brain?: () => Brain | null;
  readonly mcpHub?: () => McpHub | null;
  readonly roomProtocols?: () => RoomProtocolsController | null;
  readonly a2aFleet?: () => A2aFleetController | null;
  readonly assertDataUnlocked?: (actionLabel: string) => void;
  readonly isAuthorizedSender: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => boolean;
}

export interface ToolCatalogIpcController {
  registerIpc(): void;
  getSnapshot(): Promise<ToolCatalogSnapshotView>;
  search(rawInput: unknown): Promise<ToolCatalogSearchResponse>;
  sync(): Promise<ToolCatalogSnapshotView>;
}

const VALID_CATEGORIES = new Set<string>([
  "all",
  "builtin",
  "mcp",
  "webmcp",
  "matter",
  "a2a",
  "plugin",
  "workflow",
]);

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function toEntryView(t: IndexedDeferredTool): ToolCatalogEntryView {
  return {
    name: t.name,
    category: t.category,
    tier: t.tier,
    description: t.description,
    requiredParams: [...t.requiredParams],
    paramNames: [...t.paramNames],
    paramSummary: t.paramSummary,
    policyBadge: { ...t.policyBadge },
    schemaSha256: t.schemaSha256,
  };
}

/** Builds baseline built-in tool descriptors from `TOOLS` + `HINTS` when Brain hasn't run a turn yet. */
function buildBaselineBuiltinDescriptors(): DeferredToolDescriptor[] {
  const allBuiltins = Object.values(TOOLS);
  const descriptors: DeferredToolDescriptor[] = [];
  for (const name of allBuiltins) {
    const hint = HINTS[name];
    const desc =
      hint?.sayings && hint.sayings.length > 0
        ? `Built-in tool "${name}": ${hint.sayings.slice(0, 2).join("; ")}.`
        : TIER0_CORE_TOOL_NAMES.includes(name)
          ? `Tier-0 core everyday built-in tool "${name}".`
          : `Built-in desktop/OS tool "${name}".`;
    descriptors.push({
      name,
      category: "builtin",
      description: desc,
      paramsSchema: {
        type: "object",
        properties: {
          input: { type: "string", description: `Parameters for ${name}` },
        },
        additionalProperties: false,
      },
      tags: hint?.sayings ? [...hint.sayings.slice(0, 3)] : [name],
    });
  }
  return descriptors;
}

export function createToolCatalogIpc(deps: ToolCatalogIpcDeps): ToolCatalogIpcController {
  let registered = false;
  const fallbackCatalog = new DeferredToolCatalog();
  fallbackCatalog.registerMany(buildBaselineBuiltinDescriptors());

  const assertWorkbenchWindow = (event: Electron.IpcMainInvokeEvent): void => {
    if (!deps.isAuthorizedSender(event)) {
      throw new Error("Not allowed from here.");
    }
  };

  const assertDataUnlocked = (actionLabel: string): void => {
    deps.assertDataUnlocked?.(actionLabel);
  };

  const resolveAndSyncCatalog = async (): Promise<DeferredToolCatalog> => {
    const brainCatalog = deps.brain?.()?.getDeferredToolCatalog() ?? null;
    const catalog = brainCatalog ?? fallbackCatalog;

    if (catalog.size === 0) {
      catalog.registerMany(buildBaselineBuiltinDescriptors());
    }

    // 1. Live MCP Hub dynamic sync
    const hub = deps.mcpHub?.() ?? null;
    if (hub) {
      catalog.syncFromMcpHub(hub);
      for (const desc of createDeferredMcpDescriptors(hub)) {
        if (!catalog.get(desc.name)) {
          catalog.registerTool({
            name: desc.name,
            category: "mcp",
            description: desc.description,
            paramsSchema: desc.paramsSchema as unknown as Record<string, unknown>,
            tags: desc.tags,
            readOnly: desc.readOnly,
            schemaSha256: desc.schemaSha256,
          });
        }
      }
    }

    // 2. Live WebMCP + Matter tools from RoomProtocolsController (if active)
    const room = deps.roomProtocols?.() ?? null;
    if (room) {
      try {
        const webMcpSnap = room.getWebMcpBridge().getInspectorSnapshot();
        for (const wt of webMcpSnap.registeredTools ?? []) {
          const fullName = wt.fullName.startsWith("webmcp:") ? wt.fullName : `webmcp:${wt.fullName}`;
          const origin = wt.binding.exactOrigin;
          catalog.registerTool({
            name: fullName,
            category: "webmcp",
            description: wt.description || `WebMCP browser tool on ${origin}`,
            paramsSchema: {
              type: "object",
              properties: wt.sanitizedSchema.properties as Record<string, unknown>,
              ...(wt.sanitizedSchema.required ? { required: [...wt.sanitizedSchema.required] } : {}),
              additionalProperties: false,
            },
            tags: [origin, wt.rawName],
            readOnly: wt.readOnly === true,
            requiresApproval: wt.readOnly !== true,
          });
        }
      } catch {
        // Non-fatal if WebMCP bridge has not been initialized yet.
      }
      try {
        const matterDevices = room.getMatterController().listDevices();
        for (const dev of matterDevices) {
          const devId = dev.nodeId || dev.name || "device";
          const slug = devId.toLowerCase().replace(/[^a-z0-9]+/g, "_");
          const clusterSummary =
            dev.clusters.map((c) => c.name).join(", ") || dev.matterVersion;
          catalog.registerTool({
            name: `matter:${slug}.actuate`,
            category: "matter",
            description: `Control Matter ${dev.matterVersion} local device "${dev.name}" (${clusterSummary}).`,
            paramsSchema: {
              type: "object",
              required: ["action"],
              properties: {
                action: { type: "string", description: "Device command (on/off/level/set)" },
                value: {
                  type: ["number", "string", "boolean", "null"],
                  description: "Optional parameter value",
                },
              },
              additionalProperties: false,
            },
            tags: ["matter", dev.name, ...dev.clusters.map((c) => c.name)],
            readOnly: false,
            requiresApproval: true,
          });
        }
      } catch {
        // Non-fatal if Matter controller is offline.
      }
    }

    // 3. Live AAIF A2A Fleet peer skills (if enrolled)
    const fleet = deps.a2aFleet?.() ?? null;
    if (fleet) {
      try {
        const fleetSnap = fleet.getSnapshot();
        for (const node of fleetSnap.nodes) {
          if (node.revoked) continue;
          for (const skill of node.skills ?? []) {
            const skillSlug = skill.id.toLowerCase().replace(/[^a-z0-9]+/g, "_");
            const isMutating = skill.accessClass === "write_or_destructive";
            catalog.registerTool({
              name: `a2a:${node.nodeId}.${skillSlug}`,
              category: "a2a",
              description:
                skill.description || `AAIF A2A peer "${node.displayName}" skill: ${skill.name}.`,
              paramsSchema: {
                type: "object",
                required: ["task"],
                properties: {
                  task: { type: "string", description: "Task payload for A2A peer skill" },
                },
                additionalProperties: false,
              },
              tags: ["a2a", node.nodeId, node.displayName, skill.name],
              readOnly: !isMutating,
              requiresApproval: isMutating,
            });
          }
        }
      } catch {
        // Non-fatal if A2A fleet is standby.
      }
    }

    return catalog;
  };

  const getSnapshot = async (): Promise<ToolCatalogSnapshotView> => {
    const catalog = await resolveAndSyncCatalog();
    const snap = catalog.getSnapshot();
    return {
      revision: snap.revision,
      tier0Count: snap.tier0Count,
      deferredCount: snap.deferredCount,
      totalIndexedCount: snap.totalIndexedCount,
      tier0PrefixTokensEstimate: snap.tier0PrefixTokensEstimate,
      tier0PrefixTokenBudget: snap.tier0PrefixTokenBudget,
      withinPrefixBudget: snap.withinPrefixBudget,
      tier0PrefixSha256: snap.tier0PrefixSha256,
      messages0Mutations: 0,
      mcpSyncFingerprint: snap.mcpSyncFingerprint,
      categoryCounts: { ...snap.categoryCounts },
      tier0Tools: [...snap.tier0Tools],
      tools: snap.tools.map(toEntryView),
      lastUpdatedAtMs: Date.now(),
    };
  };

  const search = async (rawInput: unknown): Promise<ToolCatalogSearchResponse> => {
    const rec = isPlainRecord(rawInput) ? rawInput : {};
    const query = typeof rec["query"] === "string" ? rec["query"].trim().slice(0, 240) : "";
    const rawCat = typeof rec["category"] === "string" ? rec["category"].trim() : "all";
    const category = (VALID_CATEGORIES.has(rawCat) ? rawCat : "all") as ToolCatalogCategory | "all";
    const topK =
      typeof rec["topK"] === "number" && Number.isFinite(rec["topK"])
        ? Math.max(1, Math.min(10, Math.trunc(rec["topK"])))
        : 6;
    const includeTier0 = rec["includeTier0"] === true;

    const catalog = await resolveAndSyncCatalog();
    const t0 = performance.now();
    const hits = query
      ? catalog.search(query, {
          category: category as DeferredToolCategory | "all",
          topK,
          includeTier0,
        })
      : [];
    const latencyMs = Number(Math.max(0, performance.now() - t0).toFixed(3));

    return {
      query,
      category,
      totalIndexedCount: catalog.size,
      latencyMs,
      hits: hits.map((h) => ({
        name: h.name,
        category: h.category,
        tier: h.tier,
        description: h.description,
        requiredParams: [...h.requiredParams],
        paramNames: [...h.paramNames],
        paramSummary: h.paramSummary,
        policyBadge: { ...h.policyBadge },
        schemaSha256: catalog.get(h.name)?.schemaSha256 ?? "",
        bm25Score: h.bm25Score,
        tdwaScore: h.tdwaScore,
        combinedScore: h.combinedScore,
      })),
    };
  };

  const sync = async (): Promise<ToolCatalogSnapshotView> => {
    return getSnapshot();
  };

  const registerIpc = (): void => {
    if (registered) return;
    registered = true;

    ipcMain.handle(TOOL_CATALOG_IPC_CHANNELS.snapshot, async (event) => {
      assertWorkbenchWindow(event);
      return getSnapshot();
    });
    ipcMain.handle(TOOL_CATALOG_IPC_CHANNELS.search, async (event, rawInput: unknown) => {
      assertWorkbenchWindow(event);
      return search(rawInput);
    });
    ipcMain.handle(TOOL_CATALOG_IPC_CHANNELS.sync, async (event) => {
      assertWorkbenchWindow(event);
      assertDataUnlocked("syncing deferred tool catalog");
      return sync();
    });
  };

  return {
    registerIpc,
    getSnapshot,
    search,
    sync,
  };
}
