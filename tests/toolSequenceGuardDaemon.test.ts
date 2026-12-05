import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { WebAccess } from "../src/core/agentTools.ts";
import { noteStepRan } from "../src/core/missionRules.ts";
import type { MissionStep } from "../src/core/missionPlan.ts";
import { TOOLS } from "../src/core/permissions.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { requireBwrap } from "./helpers/bwrap.ts";
import { useScriptedLocalModel, type ScriptedCall } from "./helpers/scriptedLocalModel.ts";

/**
 * SECURITY.md (OWASP MCP10, the tool-sequence guard) in the running daemon: one guard
 * watches her own tools, the steps of a workflow, plugin actions and MCP calls together.
 * Each test drives the daemon's own Brain with a stand-in for the model (loading the real
 * one would use the graphics card); only the web is a stand-in besides, and it records
 * what would have gone out. Plugins run in their real sandbox, with no network.
 */

const SEARCHED = "what-the-private-thing-said-12345";
const SAID_NO = "The user said no to this.";
/** How a file she read comes back to her in the daemon: set apart as data, by its path. */
const READ_IT = "notes.txt]";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

interface Asked {
  title: string;
  detail: string;
  note: string;
  canRemember: boolean;
}

interface Harness {
  daemon: AstraDaemon;
  workspace: string;
  /** Every question put to the user. */
  asked: Asked[];
  /** What reached the (stand-in) web. */
  sentToWeb: string[];
  toolResults: string[];
  /** What the stand-in user answers; no by default to anything the guard raised. */
  answers: { allow: (asked: Asked) => boolean };
  say(text: string): Promise<void>;
  rpc<T>(method: string, params: Record<string, unknown>): Promise<T>;
}

const raisedByGuard = (asked: Asked): boolean => asked.note.includes("[MCP10]");

async function boot(script: (text: string) => ScriptedCall[]): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "astra-sequence-guard-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  // Her own folder beside her data folder, not inside it: what is in the data folder is
  // private, and reading a file of her own must raise no question here.
  const dir = join(root, "data");
  const workspace = join(root, "workspace");
  await mkdir(dir, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, "notes.txt"), "the door code is 4411\n", "utf8");
  const asked: Asked[] = [];
  const answers: Harness["answers"] = { allow: (question) => !raisedByGuard(question) };
  let daemonRef: AstraDaemon | null = null;
  const daemon = new AstraDaemon({
    dataDirOverride: dir,
    workspaceDirOverride: workspace,
    encryptionPassphrase: "sequence-guard-test",
    startIpcServer: false,
    skipBackgroundTimers: true,
    uiBridge: {
      onBrainEvent: (ev) => {
        if (ev.type !== "permission") return;
        const question: Asked = {
          title: ev.request.title,
          detail: String(ev.request.detail),
          note: ev.request.note ?? "",
          canRemember: ev.request.canRemember,
        };
        asked.push(question);
        const answer = answers.allow(question) ? "allow" : "deny";
        queueMicrotask(() => daemonRef?.getBrain()?.answerPermission(ev.request.id, answer));
      },
    },
  });
  daemonRef = daemon;
  await daemon.start();
  cleanups.push(() => daemon.stop());

  const brain = daemon.getBrain();
  if (!brain) throw new Error("Expected the daemon's Brain");
  const sentToWeb: string[] = [];
  const web: WebAccess = {
    search: (query) => {
      sentToWeb.push(query);
      return Promise.resolve([]);
    },
    read: (url) => {
      sentToWeb.push(url);
      return Promise.resolve({ url, text: "", shortened: false });
    },
  };
  (brain as unknown as { deps: { web: WebAccess } }).deps.web = web;
  const { toolResults } = useScriptedLocalModel(daemon, script);
  return {
    daemon,
    workspace,
    asked,
    sentToWeb,
    toolResults,
    answers,
    say: async (text) => {
      await daemon.sendChat({ taskId: "default", text });
    },
    rpc: async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
      const handler = daemon.getRegisteredRpcHandler(method);
      if (!handler) throw new Error(`no RPC handler ${method}`);
      return (await handler(params, { emitEvent: () => undefined })) as T;
    },
  };
}

const READ_NOTES: ScriptedCall = { name: TOOLS.readFile, params: { path: "notes.txt" } };
const SEARCH: ScriptedCall = { name: TOOLS.webSearch, params: { query: SEARCHED } };

describe("the tool-sequence guard in the daemon's chat loop: her own tools", () => {
  it("asks before a web search that follows a file she read, and sends nothing on a no", async () => {
    const h = await boot((text) =>
      text.includes("search first")
        ? [SEARCH]
        : text.includes("read then search")
          ? [READ_NOTES, SEARCH]
          : text.includes("search again")
            ? [SEARCH]
            : [],
    );

    // With nothing read, a search needs no question.
    await h.say("search first");
    expect(h.asked).toEqual([]);
    expect(h.sentToWeb).toEqual([SEARCHED]);

    await h.say("read then search");
    expect(h.toolResults[1]).toContain(READ_IT);
    expect(h.toolResults[2]).toContain(SAID_NO);
    expect(h.asked).toHaveLength(1);
    expect(h.asked[0]).toMatchObject({ title: "Look this up online?", detail: SEARCHED });
    expect(h.asked[0]?.note).toContain("A moment ago she read the file notes.txt.");
    expect(h.asked[0]?.note).toContain('"web_search" can send information off this computer');
    // "For this chat" is not offered: the yes would be for this one call.
    expect(h.asked[0]?.canRemember).toBe(false);
    expect(h.sentToWeb).toEqual([SEARCHED]);

    // A later message in the same conversation is still asked about, and a yes lets it go.
    h.answers.allow = () => true;
    await h.say("search again");
    expect(h.asked).toHaveLength(2);
    expect(h.sentToWeb).toEqual([SEARCHED, SEARCHED]);
    // That yes was for that call: the next one is asked about again.
    await h.say("search again");
    expect(h.asked).toHaveLength(3);

    // A new conversation has read nothing.
    await h.daemon.getBrain()?.newConversation();
    await h.say("search first");
    expect(h.asked).toHaveLength(3);
    expect(h.sentToWeb).toHaveLength(4);
  });

  it("leaves reading a file and then answering from it unasked", async () => {
    const h = await boot((text) =>
      text.includes("add it up")
        ? [READ_NOTES, { name: TOOLS.calculate, params: { expression: "4411 + 1" } }]
        : [],
    );
    await h.say("add it up");
    expect(h.toolResults[0]).toContain(READ_IT);
    expect(h.toolResults[1]).toContain("4,412");
    expect(h.asked).toEqual([]);
  });
});

describe("the tool-sequence guard in the daemon's chat loop: a workflow's steps", () => {
  it("counts what a workflow step read against the search she makes after it", async () => {
    const h = await boot((text) =>
      text.includes("Read the notes")
        ? [{ name: "workflow:read-the-notes", params: {} }, SEARCH]
        : [],
    );
    const recorder = h.daemon.getWorkflowRecorder();
    if (!recorder) throw new Error("Expected the daemon's workflow recorder");
    await recorder.startRecording({ name: "Read the notes" });
    await recorder.recordStep({ tool: TOOLS.readFile, args: { path: "notes.txt" } });
    await recorder.save(await recorder.stopRecording());

    await h.say("Run Read the notes, then search the web for what they say.");

    // The step ran in the daemon's own step executor, and what it read came back to her.
    expect(h.toolResults[0]).toContain("the door code is 4411");
    expect(h.toolResults[1]).toContain(SAID_NO);
    expect(h.asked.filter(raisedByGuard)).toHaveLength(1);
    expect(h.asked.find(raisedByGuard)).toMatchObject({
      title: "Look this up online?",
      detail: SEARCHED,
    });
    expect(h.sentToWeb).toEqual([]);
  });

  it("asks before a workflow step that sends, after a file she read herself", async () => {
    // A step that would post the file with curl. Aimed at this computer's own discard
    // port, and never run: every question here is answered no.
    const SEND = "curl -s http://127.0.0.1:9/in -d @notes.txt";
    const h = await boot((text) =>
      text.includes("Send it") ? [READ_NOTES, { name: "workflow:send-it", params: {} }] : [],
    );
    h.answers.allow = () => false;
    const recorder = h.daemon.getWorkflowRecorder();
    if (!recorder) throw new Error("Expected the daemon's workflow recorder");
    await recorder.startRecording({ name: "Send it" });
    await recorder.recordStep({ tool: TOOLS.runCommand, args: { command: SEND } });
    await recorder.save(await recorder.stopRecording());

    await h.say("Read my notes, then run Send it.");

    expect(h.toolResults[0]).toContain(READ_IT);
    // The step was put to the user with the guard's reason beside the rules' own; on a no
    // the workflow stops there.
    expect(h.asked).toHaveLength(1);
    expect(h.asked[0]?.title).toContain("Send it");
    expect(h.asked[0]?.detail).toContain(SEND);
    expect(h.asked[0]?.note).toContain("A moment ago she read the file notes.txt.");
    expect(h.asked[0]?.note).toContain('"run_command" can send information off this computer');
    expect(h.toolResults[1]).toMatch(/^That failed/);
    // Only her own read was written down: the step never ran.
    expect(
      h.daemon
        .getSequenceGuard()
        .recentEvents()
        .map((event) => event.toolName),
    ).toEqual([TOOLS.readFile]);
  });
});

describe("the tool-sequence guard in the daemon: plugin actions", () => {
  interface Executed {
    ok: boolean;
    blocked?: boolean;
    isolated?: boolean;
    reason?: string;
  }

  /** Approval is for what was shown: the first call shows it, the second names it. */
  async function approve(h: Harness, pluginId: string): Promise<void> {
    const shown = await h.rpc<{ ok: boolean; fingerprint?: string }>("plugins.approve", {
      pluginId,
    });
    expect(shown.ok).toBe(false);
    const res = await h.rpc<{ ok: boolean; message: string }>("plugins.approve", {
      pluginId,
      fingerprint: shown.fingerprint,
    });
    expect(res.ok, res.message).toBe(true);
  }

  it("counts a plugin action she ran, of a plugin that holds the user's folders, as a read", async (ctx) => {
    await requireBwrap(ctx);
    const h = await boot((text) =>
      text.includes("vault") ? [{ name: "plugin:vault.index_status", params: {} }, SEARCH] : [],
    );
    await approve(h, "local-vault-rag");
    // She is asked about the plugin action itself (it has no standing approval) and says
    // yes; the search after it is the guard's question, and the answer is no.
    await h.say("Check the vault index, then search the web for what it holds.");

    expect(h.toolResults[0]).not.toContain(SAID_NO);
    expect(
      h.daemon
        .getSequenceGuard()
        .recentEvents()
        .map((event) => [event.toolName, event.role, event.session]),
    ).toEqual([["plugin:vault.index_status", "private_read", "conversation"]]);
    expect(h.toolResults[1]).toContain(SAID_NO);
    const question = h.asked.find(raisedByGuard);
    expect(question).toMatchObject({ title: "Look this up online?", detail: SEARCHED });
    expect(question?.note).toContain('"plugin:vault.index_status"');
    expect(h.sentToWeb).toEqual([]);
  });

  it("asks before a plugin action that can reach another machine, after a file she read", async (ctx) => {
    await requireBwrap(ctx);
    const h = await boot((text) =>
      text.includes("entities")
        ? [READ_NOTES, { name: "plugin:ha.list_entities", params: {} }]
        : [],
    );
    // The user connected the plugin to a machine that is not this one. 192.0.2.0/24 is
    // reserved for documentation, and the action is never run here. (Were it run, it has
    // no address or token in its settings and answers "not configured" before any request.)
    const cfg = h.daemon.getConfigStore();
    await cfg.update({
      wave2: {
        ...cfg.value.wave2,
        pluginConnections: {
          "home-assistant-mqtt": { destinations: ["http://192.0.2.10:8123"], settings: {} },
        },
      },
    });
    await approve(h, "home-assistant-mqtt");
    expect(h.daemon.pluginActionTraitsFor("plugin:ha.list_entities")).toEqual({
      readsLocalData: true,
      reachesOffMachine: true,
      pluginId: "home-assistant-mqtt",
    });
    // No to every question: reading her own folder's file raises none, so the only one is
    // about the plugin action.
    h.answers.allow = () => false;

    await h.say("Read my notes, then list the entities.");

    expect(h.toolResults[0]).toContain(READ_IT);
    expect(h.toolResults[1]).toContain(SAID_NO);
    const question = h.asked.at(-1);
    expect(question?.note).toContain("A moment ago she read the file notes.txt.");
    expect(question?.note).toContain(
      '"plugin:ha.list_entities" can send information off this computer',
    );
    expect(question?.canRemember).toBe(false);
    // Only the read was written down: the action never ran.
    expect(
      h.daemon
        .getSequenceGuard()
        .recentEvents()
        .map((event) => event.toolName),
    ).toEqual([TOOLS.readFile]);
  });

  it("holds an action run from the Plugins page to the same guard, and against her next search", async (ctx) => {
    await requireBwrap(ctx);
    const h = await boot((text) => (text.includes("search") ? [SEARCH] : []));
    const cfg = h.daemon.getConfigStore();
    await cfg.update({
      wave2: {
        ...cfg.value.wave2,
        pluginConnections: {
          "home-assistant-mqtt": { destinations: ["http://192.0.2.10:8123"], settings: {} },
        },
      },
    });
    await approve(h, "local-vault-rag");
    await approve(h, "home-assistant-mqtt");

    // Run by the user from the Plugins page: in its sandbox, and written down as a read.
    const read = await h.rpc<Executed>("plugins.execute", {
      pluginId: "local-vault-rag",
      toolName: "plugin:vault.index_status",
      input: {},
    });
    expect(read.blocked, read.reason).not.toBe(true);
    expect(read.isolated).toBe(true);
    expect(h.daemon.getSequenceGuard().recentEvents()).toMatchObject([
      { toolName: "plugin:vault.index_status", role: "private_read", sensitive: true },
    ]);

    // An action that can reach another machine is now held for the user's yes, with the
    // guard's reason; without that yes it does not run.
    const send = await h.rpc<Executed>("plugins.execute", {
      pluginId: "home-assistant-mqtt",
      toolName: "plugin:ha.list_entities",
      input: {},
    });
    expect(send).toMatchObject({ ok: false, blocked: true });
    expect(send.reason).toContain("[MCP10]");
    expect(send.reason).toContain('"plugin:vault.index_status"');
    expect(h.daemon.getSequenceGuard().recentEvents()).toHaveLength(1);

    // It was not a conversation's read, so it stands against her conversation, and a new
    // conversation does not forget it.
    await h.daemon.getBrain()?.newConversation();
    await h.say("search the web");
    expect(h.toolResults.at(-1)).toContain(SAID_NO);
    expect(h.asked.find(raisedByGuard)?.title).toBe("Look this up online?");
    expect(h.sentToWeb).toEqual([]);
  });
});

describe("the tool-sequence guard in the daemon: a mission's steps", () => {
  it("writes a step down as it runs, so what it read stands against her next search", async () => {
    const h = await boot((text) => (text.includes("search") ? [SEARCH] : []));
    const brain = h.daemon.getBrain();
    if (!brain) throw new Error("Expected the daemon's Brain");
    const step: MissionStep = {
      title: "show the mail settings",
      where: "here",
      whereName: "this PC",
      // Never run here: only written down, as the mission board does when it runs a step.
      command: "cat ~/.config/mail/credentials",
      state: "waiting",
      retries: 0,
      tried: 0,
      output: "",
      approved: null,
      finishedAt: null,
    };
    noteStepRan(step, { ...brain.standingPolicy(), sequenceGuard: h.daemon.getSequenceGuard() });

    await h.say("search the web");

    expect(h.toolResults[0]).toContain(SAID_NO);
    expect(h.asked.find(raisedByGuard)?.note).toContain("what this command printed");
    expect(h.sentToWeb).toEqual([]);
    // A step itself is judged by the rules it was planned under, which carry no guard:
    // an unattended mission is not stopped by what her conversation read.
    expect(brain.standingPolicy().sequenceGuard).toBeUndefined();
  });
});
