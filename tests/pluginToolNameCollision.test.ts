/**
 * Two approved plugins that declare a tool of the same name. Plugin tool names come from each
 * plugin's own manifest (`plugin:<anything>`), so nothing stops two plugins choosing the same
 * one. A call meant for one plugin must never run the other plugin's code, with the other
 * plugin's folders, network reach and connection settings.
 *
 * A real `AstraDaemon` on a temp data folder, two test-signed plugins in a temp plugins folder,
 * the real chat tools (`createPluginTools`) and the real workflow step executor. The plugins
 * run in the real bubblewrap sandbox; without one these tests are skipped with the reason.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createPluginTools, type ToolHost } from "../src/core/agentTools.ts";
import type { WorkflowSpec, WorkflowStep } from "../src/core/workflowRecorder.ts";
import { createDaemonWorkflowStepExecutor } from "../src/core/workflowRunner.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { requireBwrap } from "./helpers/bwrap.ts";
import {
  makeTestPluginKeys,
  writeTestPlugin,
  type TestPluginKeys,
} from "./helpers/pluginFixture.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

const SHARED_TOOL = "plugin:shared.whoami";
const ALPHA_ONLY = "plugin:alpha.only";

/** A plugin whose every action answers with its own name. */
async function writeNamedPlugin(
  pluginsDir: string,
  keys: TestPluginKeys,
  id: string,
  who: string,
  extraTools: string[] = [],
): Promise<void> {
  await writeTestPlugin(pluginsDir, keys, {
    id,
    permissions: ["register_tool"],
    entrySource: `export default async () => ({ who: ${JSON.stringify(who)} });\n`,
    tools: [SHARED_TOOL, ...extraTools].map((name) => ({
      name,
      description: `Says which plugin answered (${who}).`,
      requiredScope: "register_tool" as const,
      readOnly: true,
    })),
  });
}

async function startDaemon(): Promise<AstraDaemon> {
  const dir = await mkdtemp(join(tmpdir(), "astra-plugin-collision-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const pluginsDir = join(dir, "plugins");
  const keys = makeTestPluginKeys();
  // Alpha is found first (folder order), so a name it shares is offered as alpha's.
  await writeNamedPlugin(pluginsDir, keys, "alpha-tools", "alpha", [ALPHA_ONLY]);
  await writeNamedPlugin(pluginsDir, keys, "beta-tools", "beta");
  const daemon = new AstraDaemon({
    dataDirOverride: join(dir, "data"),
    pluginsDir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    offlineProbe: async () => true,
    pluginSandboxOptions: { trustedPublicKeysPem: [keys.publicKey] },
  });
  cleanups.push(() => daemon.stop());
  await daemon.start();
  for (const pluginId of ["alpha-tools", "beta-tools"]) {
    const rpc = daemon.getRegisteredRpcHandler("plugins.approve");
    if (!rpc) throw new Error("no plugins.approve");
    const shown = (await rpc({ pluginId }, { emitEvent: () => undefined })) as {
      fingerprint?: string;
    };
    const approved = (await rpc(
      { pluginId, fingerprint: shown.fingerprint },
      { emitEvent: () => undefined },
    )) as { ok: boolean; message: string };
    expect(approved.ok, approved.message).toBe(true);
  }
  return daemon;
}

function stubHost(daemon: AstraDaemon): ToolHost {
  const memory = daemon.getMemoryStore();
  if (!memory) throw new Error("no memory store");
  const workspace = daemon.getWorkspaceDir();
  return {
    policy: () => ({ workspace, home: workspace, handsOff: false }),
    memory,
    learnAddresses: () => undefined,
    noteOutsideText: () => undefined,
    noteChange: () => undefined,
    signal: () => undefined,
    activity: () => undefined,
    ran: () => undefined,
    // The user says yes to the plugin action shown, whichever it is.
    ask: async () => true,
    step: () => 1,
  };
}

async function runStep(daemon: AstraDaemon, tool: string) {
  const step = { id: "who", tool, args: {} } as unknown as WorkflowStep;
  const workflow = { id: "wf-who", name: "Who", steps: [step] } as unknown as WorkflowSpec;
  return createDaemonWorkflowStepExecutor(daemon)({
    workflow,
    step,
    renderedArgs: {},
    params: {},
    dryRun: false,
    policyContext: { workspace: daemon.getWorkspaceDir() },
    invocation: { tool, input: {} },
  });
}

describe("two plugins with a tool of the same name", () => {
  it("a workflow step for one plugin's tool runs that plugin, never the other", async (ctx) => {
    await requireBwrap(ctx);
    const daemon = await startDaemon();
    const tools = daemon.getPluginRegistry()?.listApprovedDeclaredTools() ?? [];
    expect(tools.filter((t) => t.spec.name === SHARED_TOOL).map((t) => t.pluginId)).toEqual([
      "alpha-tools",
      "beta-tools",
    ]);

    // Named with its plugin, each step reaches the plugin it names.
    const alpha = await runStep(daemon, `plugin:alpha-tools:${SHARED_TOOL}`);
    expect(alpha).toEqual({ ok: true, output: JSON.stringify({ who: "alpha" }) });
    const beta = await runStep(daemon, `plugin:beta-tools:${SHARED_TOOL}`);
    expect(beta).toEqual({ ok: true, output: JSON.stringify({ who: "beta" }) });

    // The bare name could mean either: it is refused rather than guessed.
    const bare = await runStep(daemon, SHARED_TOOL);
    expect(bare.ok).toBe(false);
    expect(bare.error).toMatch(/alpha-tools.*beta-tools|more than one/);

    // A name only one plugin has still works bare.
    expect(await runStep(daemon, ALPHA_ONLY)).toEqual({
      ok: true,
      output: JSON.stringify({ who: "alpha" }),
    });
  }, 60_000);

  it("her chat tools do not offer a name two plugins share, and each other tool runs its own plugin", async (ctx) => {
    await requireBwrap(ctx);
    const daemon = await startDaemon();
    const registry = daemon.getPluginRegistry();
    if (!registry) throw new Error("no plugin registry");
    const tools = createPluginTools(stubHost(daemon), registry, daemon.getPluginExecutors());

    // Offered as alpha's (alpha's approval and scopes were checked), the shared name must not
    // run beta's code. It is not offered at all: nothing says which plugin it would be.
    const shared = tools[SHARED_TOOL] as { handler?: (input: unknown) => Promise<unknown> };
    if (shared?.handler) {
      const answer = await shared.handler({});
      expect(String(answer)).not.toContain("beta");
    }
    expect(Object.keys(tools)).not.toContain(SHARED_TOOL);

    const only = tools[ALPHA_ONLY] as { handler: (input: unknown) => Promise<unknown> };
    expect(only).toBeDefined();
    expect(String(await only.handler({}))).toContain(JSON.stringify({ who: "alpha" }));

    // The list says why the shared tool is held back, on both plugins.
    const listed = (await daemon.getRegisteredRpcHandler("plugins.list")?.(
      {},
      { emitEvent: () => undefined },
    )) as { id: string; error?: string }[];
    for (const id of ["alpha-tools", "beta-tools"]) {
      expect(listed.find((p) => p.id === id)?.error).toMatch(/plugin:shared\.whoami/);
    }
  }, 60_000);
});
