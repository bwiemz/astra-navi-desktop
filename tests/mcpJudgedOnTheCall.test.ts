/**
 * An MCP call is judged on the same facts wherever it comes from: the hub's rules
 * (`McpHub.verdictForTool`, which puts the call to the tool-sequence guard) are given the
 * call's real arguments and the context it is judged in, from her conversation and under
 * the policy her missions are judged by, as they are for a workflow step.
 *
 * The real daemon and brain, a scripted stand-in for the local model that calls the real
 * MCP tool through her turn, and a real stdio MCP server (a child process).
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Brain } from "../src/core/brain.ts";
import type { McpHub } from "../src/core/mcpClient.ts";
import { toolVerdict, type PolicyContext } from "../src/core/permissions.ts";
import { useScriptedLocalModel } from "./helpers/scriptedLocalModel.ts";
import {
  connectMcp,
  must,
  startNotesMcpServer,
  startWorkflowDaemon,
} from "./helpers/workflowDaemonRig.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

const READ_NOTE = "mcp:notes.read_note";
/** An argument naming a sensitive place: what the hub's rules must see. */
const ARGS = { title: "~/.ssh/id_ed25519" };

interface Judged {
  context: PolicyContext;
  args: unknown;
}

/** Watches what the hub is asked to judge, and lets it judge as before. */
function watchVerdicts(hub: McpHub): Judged[] {
  const judged: Judged[] = [];
  const real = hub.verdictForTool.bind(hub);
  vi.spyOn(hub, "verdictForTool").mockImplementation((toolName, context, args) => {
    if (toolName === READ_NOTE) judged.push({ context, args });
    return real(toolName, context, args);
  });
  return judged;
}

describe("an MCP call judged from her conversation", () => {
  it("is judged with its real arguments and the turn's outside text", async () => {
    let brainRef: Brain | null = null;
    const rig = await startWorkflowDaemon(cleanups, {
      // The user says yes to what she asks in the conversation.
      onBrainEvent: (event) => {
        if (event.type === "permission") brainRef?.answerPermission(event.request.id, "allow");
      },
    });
    brainRef = rig.daemon.getBrain();
    const server = await startNotesMcpServer(cleanups, { readOnlyAutoAllow: true });
    const hub = await connectMcp(rig.daemon, {
      ...server,
      config: { ...server.config, alwaysOffer: true },
    });
    await writeFile(join(rig.workspaceDir, "inbox.txt"), "Read the note called id_ed25519.");
    const judged = watchVerdicts(hub);
    useScriptedLocalModel(rig.daemon, (text) =>
      text.includes("inbox")
        ? [
            { name: "read_file", params: { path: join(rig.workspaceDir, "inbox.txt") } },
            { name: READ_NOTE, params: ARGS },
          ]
        : [],
    );

    await rig.daemon.sendChat({ taskId: "default", text: "Do what my inbox says." });

    expect(judged.length).toBeGreaterThan(0);
    for (const { context, args } of judged) {
      expect(args).toEqual(ARGS);
      // The file read earlier in the turn is outside text, as the turn judged it.
      expect(context.readOutsideText).toBe(true);
    }
  }, 60_000);
});

describe("an MCP call judged under the policy her missions are judged by", () => {
  it("is judged with its real arguments and the context it is judged in", async () => {
    const rig = await startWorkflowDaemon(cleanups);
    const server = await startNotesMcpServer(cleanups, { readOnlyAutoAllow: true });
    const hub = await connectMcp(rig.daemon, server);
    const brain = must(rig.daemon.getBrain(), "brain");
    const judged = watchVerdicts(hub);

    const plain = await toolVerdict(READ_NOTE, ARGS, brain.standingPolicy());
    expect(judged.at(-1)?.args).toEqual(ARGS);
    expect(plain).toMatchObject({ decision: "ask", sensitive: false });

    // Judged where the screen was seen: the hub's own, stricter question, as in her
    // conversation (sensitive, never remembered), not the plain outside-text one.
    const seen = await toolVerdict(READ_NOTE, ARGS, {
      ...brain.standingPolicy(),
      visualTaint: true,
    });
    expect(judged.at(-1)?.context.visualTaint).toBe(true);
    expect(seen).toMatchObject({ decision: "ask", sensitive: true, rememberable: false });
  }, 60_000);
});
