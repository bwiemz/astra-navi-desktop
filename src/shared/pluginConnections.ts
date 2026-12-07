import type { PluginRuntimeKind, PluginSandboxPlatformSummary } from "./wasmPluginSandbox.ts";

/**
 * What Settings, the CLI and the daemon's RPC say about plugins and their connections.
 *
 * A connection is an address a plugin may reach (through the network broker) and, for some,
 * a token or password. The token itself is never in any of these views: `secretSet` says
 * whether one is saved, and that is all that leaves the main process.
 */

export type PluginNetLocalityView = "this-machine" | "local-network" | "internet" | "name";

export type PluginApprovalStateView = "approved" | "not-approved" | "changed" | "refused";

/** One connection of a plugin: one it asks for (set or not yet), or an extra address. */
export interface PluginConnectionEntryView {
  /** Which of the plugin's connections this is (for example `home-assistant`, `other`). */
  key: string;
  label: string;
  /** What the plugin uses it for. */
  purpose: string;
  /** True when the plugin can have several of these (each row is one address). */
  many: boolean;
  /** The saved address, or "" when none is saved. */
  address: string;
  /** `host:port` the broker is given for it, or null when none is saved. */
  destination: string | null;
  locality: PluginNetLocalityView | null;
  /** Where the address is, in words ("on your local network"), or null when none is saved. */
  where: string | null;
  takesSecret: boolean;
  secretLabel: string | null;
  /** Whether a token or password is saved. The value itself is never sent. */
  secretSet: boolean;
  /**
   * A token is saved, but for another address than the one this connection points at now (or
   * from before each was kept for one address): no plugin run is given it until it is entered
   * again for this one.
   */
  secretStale: boolean;
  /** True when the plugin works without an address here (it has one of its own). */
  addressOptional: boolean;
  placeholder: string;
  /** Set when the saved address would be refused, with why and what to do. */
  problem: string | null;
}

/** A kind of connection the user can add another of. */
export interface PluginConnectionAddableView {
  key: string;
  label: string;
  purpose: string;
  placeholder: string;
}

export interface PluginConnectionsPluginView {
  id: string;
  name: string;
  description: string;
  version: string;
  /** `"wasm"` for cross-platform WebAssembly (Wasmtime + WASI 0.3), `"node"` for Linux bwrap. */
  runtime?: PluginRuntimeKind;
  /** Set when the plugin cannot run here at all (bad signature, no sandbox), with why. */
  problem: string | null;
  approval: PluginApprovalStateView;
  /** For `changed`: what is new or different since it was approved. */
  approvalChanges: string[];
  /** Everything the plugin can reach, as shown at approval. */
  reachLines: string[];
  /** Names what `reachLines` shows; approving sends it back. Empty when it cannot be approved. */
  fingerprint: string;
  connections: PluginConnectionEntryView[];
  addable: PluginConnectionAddableView[];
}

export interface PluginConnectionsView {
  plugins: PluginConnectionsPluginView[];
  /** True while offline mode is on: addresses away from this computer wait. */
  offline: boolean;
  /** Live non-secret readiness summary for Wasmtime (WASI 0.3) and Linux bwrap sandboxes. */
  sandbox?: PluginSandboxPlatformSummary;
}

export interface PluginConnectionSaveInput {
  pluginId: string;
  key: string;
  address: string;
  /** A new token or password. Left out (or empty), the saved one is kept. */
  secret?: string;
  /** Removes the saved token or password. */
  clearSecret?: boolean;
  /** For a connection the plugin can have several of: the saved address this one replaces. */
  replaces?: string;
  /** With an empty `address`: leaves the saved address as it is, to change only the token. */
  keepAddress?: boolean;
}

export interface PluginConnectionRef {
  pluginId: string;
  key: string;
  /** Which address, for a connection the plugin can have several of. */
  address?: string;
}

export interface PluginConnectionActionResult {
  ok: boolean;
  /** What happened, and when it failed, how to fix it. */
  message: string;
}

/** An action's result with the fresh view, as the Settings window gets it. */
export interface PluginConnectionsReply extends PluginConnectionActionResult {
  view: PluginConnectionsView;
}
