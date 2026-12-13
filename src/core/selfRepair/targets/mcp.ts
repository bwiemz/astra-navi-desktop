/** Repair target for her MCP tool servers: reconnect one that stays down, then prove it came back. */

import type { McpHub } from "../../mcpClient.ts";
import type { RepairClock } from "../clock.ts";
import { targetKey } from "../labels.ts";
import { classifyError } from "../signature.ts";
import type { ProbeResult, RepairFix, RepairSupervisor, RepairTarget } from "../supervisor.ts";

export type McpHubLike = Pick<McpHub, "listServers" | "statusFor" | "connectServer">;

export type McpTargetOptions = {
  /** Called with the target key when a reconnect finds the tool pins changed. */
  onBlocked?: (key: string) => void;
};

/** The hub is still auto-reconnecting on its own for this long; after it, the repair steps in. */
const DISCONNECTED_GRACE_MS = 120_000;
const RECONNECT_LATER_WAIT_MS = 30_000;
const VERIFY_HOLD_MS = 30_000;
const VERIFY_TIMEOUT_MS = 60_000;
const VERIFIED_WHAT = "it reconnected and listed its tools";

function enabledIds(hub: McpHubLike): string[] {
  return hub
    .listServers()
    .filter((s) => s.enabled !== false)
    .map((s) => s.id);
}

function mcpTarget(
  hub: McpHubLike,
  clock: RepairClock,
  id: string,
  opts: McpTargetOptions,
): RepairTarget {
  const key = targetKey({ kind: "mcp", serverId: id });
  /** When the probe first saw this server disconnected, or null while it is connected. */
  let disconnectedSince: number | null = null;

  const isEnabled = (): boolean =>
    hub.listServers().some((s) => s.id === id && s.enabled !== false);

  const connect = async (): Promise<void> => {
    // Never without fromAutoReconnect: a plain connect would reset the hub's own retry counter.
    const result = await hub.connectServer(id, { fromAutoReconnect: true });
    if (result.lockfileDrift) {
      opts.onBlocked?.(key);
      throw new Error("its tool pins changed");
    }
    if (!result.ok) throw new Error(result.error ?? "the server did not connect");
  };

  const fixes: readonly RepairFix[] = [
    { id: "reconnect", gpu: false, restartType: true, run: () => connect() },
    {
      id: "reconnect-later",
      gpu: false,
      restartType: true,
      run: async (signal) => {
        await clock.sleep(RECONNECT_LATER_WAIT_MS, signal);
        if (signal.aborted) return;
        await connect();
      },
    },
  ];

  return {
    id: { kind: "mcp", serverId: id },
    probe(): Promise<ProbeResult> {
      if (!isEnabled()) return Promise.resolve({ state: "off" });
      const status = hub.statusFor(id);
      if (status.lockfileDrift) {
        return Promise.resolve({ state: "blocked", why: "its tool pins changed" });
      }
      if (status.connected) {
        disconnectedSince = null;
        return Promise.resolve({ state: "ok" });
      }
      const now = clock.now();
      disconnectedSince ??= now;
      const paused = (status.error ?? "").includes("auto-reconnect paused");
      if (!paused && now - disconnectedSince <= DISCONNECTED_GRACE_MS) {
        return Promise.resolve({ state: "ok" });
      }
      return Promise.resolve({
        state: "broken",
        errorClass: classifyError(new Error(status.error ?? "")),
        detail: status.error ?? undefined,
      });
    },
    fixes: () => fixes,
    async verify(signal) {
      const first = hub.statusFor(id);
      if (!first.connected || first.tools.length === 0) {
        return {
          ok: false,
          what: VERIFIED_WHAT,
          detail: first.connected ? "it connected but listed no tools" : "it is not connected",
        };
      }
      await clock.sleep(VERIFY_HOLD_MS, signal);
      if (signal.aborted)
        return { ok: false, what: VERIFIED_WHAT, detail: "the check was stopped" };
      if (!hub.statusFor(id).connected) {
        return { ok: false, what: VERIFIED_WHAT, detail: "it dropped again within 30 seconds" };
      }
      return { ok: true, what: VERIFIED_WHAT };
    },
    verifyUsesGpu: false,
    verifyTimeoutMs: VERIFY_TIMEOUT_MS,
  };
}

/** One target per enabled server. */
export function mcpTargets(
  hub: McpHubLike,
  clock: RepairClock,
  opts: McpTargetOptions = {},
): RepairTarget[] {
  return enabledIds(hub).map((id) => mcpTarget(hub, clock, id, opts));
}

type Registry = Pick<RepairSupervisor, "addTarget" | "removeTarget">;

/**
 * The MCP keys each supervisor has been given, kept here so callers just call `syncMcpTargets`
 * on every config change. Keyed weakly by the supervisor so nothing leaks.
 */
const registered = new WeakMap<Registry, Set<string>>();

/**
 * Adds a target for each enabled server not yet registered and removes those whose server is gone
 * or disabled. Removing a target aborts its running job, which ends `cancelled`.
 */
export function syncMcpTargets(
  supervisor: Registry,
  hub: McpHubLike,
  clock: RepairClock,
  opts: McpTargetOptions = {},
): void {
  let keys = registered.get(supervisor);
  if (keys === undefined) {
    keys = new Set<string>();
    registered.set(supervisor, keys);
  }
  const wanted = new Set(enabledIds(hub).map((id) => targetKey({ kind: "mcp", serverId: id })));
  for (const key of [...keys]) {
    if (wanted.has(key)) continue;
    keys.delete(key);
    supervisor.removeTarget(key);
  }
  for (const target of mcpTargets(hub, clock, opts)) {
    const key = targetKey(target.id);
    if (keys.has(key)) continue;
    keys.add(key);
    supervisor.addTarget(target);
  }
}
