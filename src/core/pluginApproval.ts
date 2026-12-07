import { mcpToolsFingerprint, type McpLockfileStore } from "./mcpLockfile.ts";
import {
  classifyPluginNetLocality,
  describePluginNetLocality,
  parsePluginNetDestination,
  type PluginNetDestination,
  type PluginNetLocality,
} from "./pluginNetBroker.ts";
import { describePluginNetDestinations } from "./pluginSandbox.ts";
import type { PluginManifest, PluginPermissionScope } from "./pluginSdk.ts";

/**
 * What a plugin can reach, as shown to the user when they approve it, and the pin that binds
 * the approval to exactly that.
 *
 * A plugin's sandbox has no network of its own. It reaches an address only through the
 * host-side broker, and only the addresses listed here: the server its manifest names
 * (`mcpServer.url`), the connections the user set up for it, and, with `read_web`, public
 * websites. Astra itself never connects to a manifest's server and never starts a manifest's
 * command; both are shown so the user knows what the plugin's author wrote.
 *
 * Approval is pinned the way a changed MCP server's tools are (`astra mcp pending|approve`):
 * what was shown is written to the sealed pin file (`mcp-tools.lock.enc`) under the id
 * `plugin:<id>`, named by a fingerprint, and approving names that fingerprint. A plugin whose
 * reach, permissions or tools no longer match its pin is not approved until the user looks
 * again. Something that only went away (a removed connection) needs no new approval.
 */

export interface PluginReachDestination {
  /** `host:port` (IPv6 hosts in brackets): what the broker is given. */
  destination: string;
  origin: "plugin" | "user";
  locality: PluginNetLocality;
  /** How it was written, when that says more than `host:port` (the manifest's full URL). */
  declaredAs?: string;
  /** Set when the destination will be refused, with the reason. */
  refused?: string;
}

export interface PluginReach {
  pluginId: string;
  name: string;
  permissions: PluginPermissionScope[];
  /** The manifest's `mcpServer`: a full URL, or a whole command line. */
  server: { transport: "http" | "stdio"; target: string } | null;
  destinations: PluginReachDestination[];
  /** `read_web`: public internet addresses on ports 80 and 443. */
  publicWeb: boolean;
  /** Set when the plugin cannot be approved or run as it is. */
  error: string | null;
  /** Names everything in `lines`; empty when `error` is set. */
  fingerprint: string;
  /** What is shown at approval, one sentence a line. */
  lines: string[];
}

export type PluginApprovalState = "approved" | "not-approved" | "changed" | "refused";

export interface PluginApprovalCheck {
  state: PluginApprovalState;
  /** For `changed`: what is new or different since it was approved. */
  changes: string[];
}

/** One pinned thing, in the shape the pin file keeps an MCP tool in. */
export interface PluginPinItem {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** The pin file's id for a plugin. MCP server ids cannot hold a colon, so none can collide. */
export function pluginPinId(pluginId: string): string {
  return `plugin:${pluginId}`;
}

function formatHostPort(d: PluginNetDestination): string {
  return `${d.host.includes(":") ? `[${d.host}]` : d.host}:${d.port}`;
}

/** A user-entered address for display: the query and fragment are left out (they may hold a key). */
function displayUserAddress(raw: string): string | undefined {
  const text = raw.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return undefined;
  try {
    const url = new URL(text);
    return `${url.protocol}//${url.host}${url.pathname === "/" ? "" : url.pathname}`;
  } catch {
    return undefined;
  }
}

function where(locality: PluginNetLocality): string {
  return locality === "name"
    ? describePluginNetLocality(locality)
    : `on ${describePluginNetLocality(locality)}`;
}

function destinationSentence(d: PluginReachDestination): string {
  const who =
    d.origin === "plugin"
      ? `declared by the plugin${d.declaredAs ? ` as ${d.declaredAs}` : ""}`
      : `added by you${d.declaredAs ? ` as ${d.declaredAs}` : ""}`;
  const refused = d.refused ? `. Refused: ${d.refused}` : "";
  return `${d.destination}, ${where(d.locality)} (${who})${refused}`;
}

const WEB_SENTENCE = "Public websites on ports 80 and 443, on the internet (read_web)";

function serverSentence(server: NonNullable<PluginReach["server"]>): string {
  return server.transport === "http"
    ? `Server named in its manifest: ${server.target}`
    : `Command named in its manifest: ${server.target} (never started by Astra)`;
}

/** Everything a plugin can reach with these settings, and the words that say so. */
export function describePluginReach(
  manifest: PluginManifest,
  options: { configured?: readonly string[]; reservedLoopbackPorts?: readonly number[] } = {},
): PluginReach {
  const permissions = [...manifest.permissions];
  const allowMcp = permissions.includes("connect_mcp");
  const allowWeb = permissions.includes("read_web");
  const configured = options.configured ?? [];
  const declared = manifest.mcpServer;
  const server: PluginReach["server"] = declared
    ? {
        transport: declared.transport,
        target:
          declared.transport === "http"
            ? (declared.url ?? "")
            : [declared.command ?? "", ...(declared.args ?? [])].join(" ").trim(),
      }
    : null;
  const base = { pluginId: manifest.id, name: manifest.name, permissions, server };
  const network = describePluginNetDestinations(manifest, {
    allowMcp,
    allowWeb,
    configured,
    reservedLoopbackPorts: options.reservedLoopbackPorts ?? [],
  });
  if (!network.ok) {
    return {
      ...base,
      destinations: [],
      publicWeb: allowWeb,
      error: network.reason,
      fingerprint: "",
      lines: [`"${manifest.name}" (${manifest.id}) cannot be approved: ${network.reason}`],
    };
  }

  const userWritten = new Map<string, string>();
  for (const raw of configured) {
    const parsed = parsePluginNetDestination(raw);
    const shown = displayUserAddress(raw);
    if (parsed && shown) userWritten.set(formatHostPort(parsed), shown);
  }
  const destinations = network.views.map((view): PluginReachDestination => {
    const parsed = parsePluginNetDestination(view.destination);
    const declaredAs =
      view.origin === "plugin"
        ? declared?.transport === "http"
          ? declared.url
          : undefined
        : userWritten.get(view.destination);
    return {
      destination: view.destination,
      origin: view.origin,
      locality: parsed ? classifyPluginNetLocality(parsed.host) : "name",
      ...(declaredAs && declaredAs !== view.destination ? { declaredAs } : {}),
      ...(view.refused ? { refused: view.refused } : {}),
    };
  });

  const reach: PluginReach = {
    ...base,
    destinations,
    publicWeb: allowWeb,
    error: null,
    fingerprint: "",
    lines: [],
  };
  const lines = [
    `"${manifest.name}" (${manifest.id}) asks for: ${permissions.join(", ") || "no permissions"}.`,
  ];
  if (manifest.runtime === "wasm") {
    lines.push("Runtime: WebAssembly (Wasmtime + WASI 0.3 sandbox).");
  }
  if (destinations.length === 0 && !allowWeb) {
    lines.push("It cannot connect anywhere: it has no network of its own.");
  } else {
    lines.push("It can connect to:");
    for (const d of destinations) lines.push(`  - ${destinationSentence(d)}`);
    if (allowWeb) lines.push(`  - ${WEB_SENTENCE}`);
  }
  if (server?.transport === "stdio") lines.push(serverSentence(server));
  reach.lines = lines;
  reach.fingerprint = mcpToolsFingerprint(pluginPinItems(manifest, reach));
  return reach;
}

/**
 * What is pinned for a plugin, in the pin file's own shape (one entry a thing): its
 * permissions, its manifest's server, each destination, the public web, and each tool it
 * declares, as an MCP server's tools are pinned.
 */
export function pluginPinItems(manifest: PluginManifest, reach: PluginReach): PluginPinItem[] {
  const items: PluginPinItem[] = [
    {
      name: "reach:permissions",
      description: `Permissions: ${[...reach.permissions].sort().join(", ") || "none"}`,
      inputSchema: { permissions: [...reach.permissions].sort() },
    },
  ];
  if (manifest.runtime === "wasm") {
    items.push({
      name: "reach:runtime",
      description: "Runtime: WebAssembly (Wasmtime + WASI 0.3)",
      inputSchema: { runtime: "wasm" },
    });
  }
  if (reach.server) {
    items.push({
      name: "reach:server",
      description: serverSentence(reach.server),
      inputSchema: { transport: reach.server.transport, target: reach.server.target },
    });
  }
  for (const d of reach.destinations) {
    items.push({
      name: `reach:destination:${d.destination}`,
      description: `Can connect to ${destinationSentence(d)}`,
      inputSchema: {
        origin: d.origin,
        locality: d.locality,
        declaredAs: d.declaredAs ?? null,
        refused: d.refused !== undefined,
      },
    });
  }
  if (reach.publicWeb) {
    items.push({ name: "reach:public-web", description: WEB_SENTENCE, inputSchema: {} });
  }
  for (const tool of manifest.tools ?? []) {
    items.push({
      name: `tool:${tool.name}`,
      description: `Tool ${tool.name} (${tool.readOnly ? "read-only" : "asks first"}, needs ${tool.requiredScope}): ${tool.description}`,
      inputSchema: {
        requiredScope: tool.requiredScope,
        readOnly: tool.readOnly,
        endpointHost: tool.endpointHost ?? null,
      },
    });
  }
  return items;
}

/** Whether the plugin, as it is now, is what the user approved. */
export function checkPluginApproval(
  lockfile: McpLockfileStore,
  manifest: PluginManifest,
  reach: PluginReach,
): PluginApprovalCheck {
  if (reach.error) return { state: "refused", changes: [reach.error] };
  const pinId = pluginPinId(manifest.id);
  if (!lockfile.hasServer(pinId)) return { state: "not-approved", changes: [] };
  const verified = lockfile.verifyServerTools(pinId, pluginPinItems(manifest, reach));
  if (verified.ok) return { state: "approved", changes: [] };
  const changes = verified.diffs.map((diff) => {
    const before = diff.before?.description ?? "";
    const after = diff.after?.description ?? "";
    if (diff.kind === "shadow_added") return `New: ${after}`;
    if (diff.kind === "removed") return `No longer there: ${before}`;
    return `Changed: ${after} (was: ${before})`;
  });
  return { state: "changed", changes };
}

/** Pins what was shown. The caller has checked that `reach.fingerprint` is the one approved. */
export async function pinPluginApproval(
  lockfile: McpLockfileStore,
  manifest: PluginManifest,
  reach: PluginReach,
): Promise<void> {
  if (reach.error) throw new Error(reach.error);
  await lockfile.approveServerTools(pluginPinId(manifest.id), pluginPinItems(manifest, reach));
}

export async function unpinPluginApproval(
  lockfile: McpLockfileStore,
  pluginId: string,
): Promise<void> {
  await lockfile.removeServer(pluginPinId(pluginId));
}

/** What a user reads before approving: the reach, what changed, and how to say yes. */
export function formatPluginApprovalReview(
  reach: PluginReach,
  check: PluginApprovalCheck,
  options: { command?: boolean } = {},
): string {
  const parts: string[] = [];
  if (check.state === "changed") {
    parts.push(
      [
        `What "${reach.name}" (${reach.pluginId}) can do changed since you approved it:`,
        ...check.changes.map((change) => `  - ${change}`),
      ].join("\n"),
    );
  }
  parts.push(reach.lines.join("\n"));
  if (options.command !== false && !reach.error) {
    parts.push(
      `Approve with: astra plugin approve ${reach.pluginId} --fingerprint ${reach.fingerprint}`,
    );
  }
  return parts.join("\n\n");
}
