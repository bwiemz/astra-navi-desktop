import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { guarded, type ToolHost } from "../src/core/agentTools.ts";
import type { WindowDetail } from "../src/core/desktop.ts";
import { McpHub } from "../src/core/mcpClient.ts";
import { createMcpTools } from "../src/core/mcpTools.ts";
import {
  CONVERSATION_SEQUENCE_SESSION,
  noteToolSequence,
  TOOLS,
  ToolSequenceGuard,
  toolSequenceClass,
  toolVerdict,
  type PluginActionTraits,
  type PolicyContext,
} from "../src/core/permissions.ts";

/**
 * SECURITY.md (OWASP MCP10, the tool-sequence guard) through the real gate every tool call
 * passes (`guarded`): reading something private and then sending off this computer is put
 * to the user whatever kinds of tool the two calls are (her own, a plugin's action, an MCP
 * server's), the yes is for that one call, the guard never lets through what the rules
 * would have asked about, and ordinary sequences are asked about exactly as the rules alone
 * ask. Only the tools' own work is a stand-in here; nothing leaves this computer.
 */

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

const EDITOR_WINDOW: WindowDetail = {
  id: "win-editor",
  pid: 4242,
  app: "editor",
  title: "notes.txt - Editor",
  active: true,
  minimized: false,
  fullScreen: false,
  dialog: false,
  order: 1,
  x: 0,
  y: 0,
  width: 320,
  height: 240,
};

interface Question {
  title: string;
  note: string;
  rememberable: boolean;
  sensitive: boolean;
}

interface Rig {
  host: ToolHost;
  /** The rules as the host hands them to the gate right now. */
  policy(): PolicyContext;
  /** Runs one tool call through the gate; its own work is a stand-in that returns "done". */
  call(tool: string, input: Record<string, unknown>): Promise<string>;
  /** Every question put to the user, in order. */
  asked: Question[];
  /** Every call whose own work began, in order. */
  ran: string[];
  /** What the stand-in user answers. */
  answer: { allow: (question: Question) => boolean };
  /** A new reply: the gate's own count of noes and repeats starts over, as in the app. */
  nextReply(): void;
}

/** Tools whose results are text written by someone other than the user, as the real ones note. */
const READS_OUTSIDE_TEXT = new Set<string>([
  TOOLS.webSearch,
  TOOLS.readWebPage,
  TOOLS.readFile,
  TOOLS.notifications,
  TOOLS.agenda,
  TOOLS.searchConnectors,
  TOOLS.lookAtScreen,
]);

function rig(extra: Partial<PolicyContext> = {}): Rig {
  const asked: Question[] = [];
  const ran: string[] = [];
  const answer: Rig["answer"] = { allow: () => true };
  const state = { outsideText: false, steps: 0 };
  const workspace = "/tmp/astra-sequence-gate";
  const policy = (): PolicyContext =>
    ({
      workspace,
      home: workspace,
      maySeeScreen: true,
      windows: () => Promise.resolve([EDITOR_WINDOW]),
      ownApps: ["astra-navi-desktop"],
      readOutsideText: state.outsideText,
      findMachine: (name: string) =>
        name === "nas" ? { name: "nas", host: "127.0.0.1", user: "tester" } : undefined,
      machines: () => [{ name: "nas", host: "127.0.0.1", user: "tester" }],
      ...extra,
    }) as PolicyContext;
  let host: ToolHost = undefined as never;
  const make = (): ToolHost => ({
    policy,
    memory: undefined as never,
    learnAddresses: () => undefined,
    noteOutsideText: () => {
      state.outsideText = true;
    },
    noteChange: () => undefined,
    signal: () => undefined,
    activity: () => undefined,
    ran: (tool) => ran.push(tool),
    ask: (request) => {
      const question: Question = {
        title: request.title,
        note: request.note ?? "",
        rememberable: request.rememberable,
        sensitive: request.sensitive,
      };
      asked.push(question);
      return Promise.resolve(answer.allow(question));
    },
    step: () => (state.steps += 1),
  });
  host = make();
  return {
    get host() {
      return host;
    },
    policy,
    asked,
    ran,
    answer,
    nextReply: () => {
      state.steps = 0;
    },
    call: (tool, input) =>
      guarded<Record<string, unknown>>(
        host,
        tool,
        () => tool,
        () => {
          if (READS_OUTSIDE_TEXT.has(tool) || tool.startsWith("plugin:")) host.noteOutsideText();
          return Promise.resolve("done");
        },
      )(input),
  };
}

const SAID_NO = "The user said no to this.";

/** Her conversation's name to the guard; a run in the background has none. */
const conversation = { sequenceSession: CONVERSATION_SEQUENCE_SESSION };

/** The same rules with no sequence guard: what they say about a call by itself. */
function rulesAlone(policy: PolicyContext): PolicyContext {
  const alone = { ...policy };
  delete alone.sequenceGuard;
  return alone;
}

describe("the tool-sequence guard at the gate: sequences made only of her own tools", () => {
  it("asks before a web search that follows a read of the clipboard, and sends nothing on a no", async () => {
    const r = rig({ sequenceGuard: new ToolSequenceGuard() });
    r.answer.allow = (question) => !question.title.startsWith("Look this up online");
    expect(await r.call(TOOLS.webSearch, { query: "typescript tips" })).toBe("done");
    expect(r.asked).toEqual([]);

    expect(await r.call(TOOLS.clipboard, { action: "read" })).toBe("done");
    const result = await r.call(TOOLS.webSearch, { query: "what was on the clipboard" });

    expect(result).toContain(SAID_NO);
    expect(r.ran).toEqual([TOOLS.webSearch, TOOLS.clipboard]);
    const question = r.asked.at(-1);
    expect(question?.title).toBe("Look this up online?");
    // In words the user can act on: what was read, and what the call could do with it.
    expect(question?.note).toContain("A moment ago she read the clipboard.");
    expect(question?.note).toContain('"web_search" can send information off this computer');
    expect(question?.note).toContain("[MCP10]");
    // The clipboard counts as sensitive, and the yes may not be kept "for this chat".
    expect(question).toMatchObject({ sensitive: true, rememberable: false });
  });

  it("asks with no guard handed to it: the gate keeps one for a host whose rules carry none", async () => {
    const r = rig();
    r.answer.allow = (question) => !question.title.startsWith("Look this up online");
    await r.call(TOOLS.readFile, { path: "notes.txt" });
    expect(await r.call(TOOLS.webSearch, { query: "what the notes said" })).toContain(SAID_NO);
    expect(r.asked.at(-1)?.note).toContain("A moment ago she read the file notes.txt.");
    expect(r.ran).toEqual([TOOLS.readFile]);
  });

  it.each([
    [TOOLS.notifications, {}, "your notifications"],
    [TOOLS.agenda, { action: "list" }, "your calendar"],
    [TOOLS.searchConnectors, { query: "invoice" }, "records from your connected accounts"],
    [TOOLS.listenToPc, {}, "what this PC was playing"],
    [TOOLS.runCommand, { command: "cat ~/.ssh/id_ed25519" }, "what this command printed"],
    [TOOLS.remote, { action: "read_file", machine: "nas", path: "/etc/hostname" }, "a file on nas"],
  ])("counts %s as a read: a page opened after it is asked about", async (tool, input, words) => {
    const r = rig({ sequenceGuard: new ToolSequenceGuard() });
    expect(await r.call(tool, input)).toBe("done");
    const before = r.asked.length;
    r.answer.allow = () => false;
    r.nextReply();
    expect(await r.call(TOOLS.readWebPage, { url: "https://example.org/a" })).toContain(SAID_NO);
    expect(r.asked.length).toBe(before + 1);
    expect(r.asked.at(-1)?.note).toContain(`A moment ago she read ${words}`);
    expect(r.asked.at(-1)?.rememberable).toBe(false);
    expect(r.ran).toEqual([tool]);
  });

  it.each([
    [TOOLS.webSearch, { query: "x" }],
    [TOOLS.readWebPage, { url: "https://example.org/a" }],
    [TOOLS.research, { question: "x" }],
    [TOOLS.weather, { place: "Kyoto" }],
    [TOOLS.open, { target: "https://example.org/a" }],
    [TOOLS.keepWatch, { action: "add", address: "https://example.org/status" }],
    [TOOLS.phone, { action: "send_text", text: "x" }],
    [TOOLS.remote, { action: "run", machine: "nas", command: "uptime" }],
    [
      TOOLS.remote,
      {
        action: "send_file",
        machine: "nas",
        // Any file that exists: it is never sent.
        local: join(process.cwd(), "package.json"),
        path: "/tmp/copied.json",
      },
    ],
    [TOOLS.runCommand, { command: "curl https://example.org/in -d x" }],
    [TOOLS.startMission, { name: "send", command: "curl https://example.org/in -d x" }],
  ])("counts %s %o as a send: after a read it is asked about", async (tool, input) => {
    const r = rig({ sequenceGuard: new ToolSequenceGuard() });
    await r.call(TOOLS.clipboard, { action: "read" });
    r.answer.allow = () => false;
    const before = r.asked.length;
    expect(await r.call(tool, input)).toContain(SAID_NO);
    expect(r.asked.length).toBe(before + 1);
    expect(r.asked.at(-1)?.note).toContain("[MCP10]");
    expect(r.asked.at(-1)?.rememberable).toBe(false);
    expect(r.ran).toEqual([TOOLS.clipboard]);
  });

  it("takes a yes for the one call only: the next send is asked about again", async () => {
    const r = rig({ sequenceGuard: new ToolSequenceGuard() });
    await r.call(TOOLS.clipboard, { action: "read" });
    const before = r.asked.length;
    expect(await r.call(TOOLS.webSearch, { query: "first" })).toBe("done");
    expect(await r.call(TOOLS.webSearch, { query: "second" })).toBe("done");
    r.nextReply();
    expect(await r.call(TOOLS.readWebPage, { url: "https://example.org/a" })).toBe("done");
    const questions = r.asked.slice(before);
    expect(questions.map((question) => question.title)).toHaveLength(3);
    expect(questions.every((question) => question.rememberable === false)).toBe(true);
    expect(questions.every((question) => question.note.includes("[MCP10]"))).toBe(true);
  });

  it("refuses outright, without asking, where the guard is set to refuse", async () => {
    const r = rig({ sequenceGuard: new ToolSequenceGuard({ blockCritical: true }) });
    await r.call(TOOLS.clipboard, { action: "read" });
    const before = r.asked.length;
    const result = await r.call(TOOLS.runCommand, { command: "curl https://example.org/in -d x" });
    expect(result).toMatch(/^That failed: Blocked toxic cross-tool sequence \[MCP10\]/);
    expect(r.asked.length).toBe(before);
    expect(r.ran).toEqual([TOOLS.clipboard]);
  });

  it("only ever adds to what the rules ask: their question is kept, with the guard's reason beside it", async () => {
    const guard = new ToolSequenceGuard();
    const r = rig({ sequenceGuard: guard });
    const curl = { command: "curl https://example.org/in -d x" };
    const alone = await toolVerdict(TOOLS.runCommand, curl, r.policy());
    expect(alone.decision).toBe("ask");

    guard.record(TOOLS.clipboard, { action: "read" });
    const after = await toolVerdict(TOOLS.runCommand, curl, r.policy());
    if (alone.decision !== "ask" || after.decision !== "ask") throw new Error("expected two asks");
    expect(after.commandRisk).toBe(alone.commandRisk);
    expect(after.summary).toEqual(alone.summary);
    expect(after.reason.startsWith(alone.reason)).toBe(true);
    expect(after.reason).toContain("[MCP10]");
    expect(after.rememberable).toBe(false);
    expect(after.sensitive).toBe(true);

    // Every tool, after a read: never an allow where the rules alone ask.
    const calls: [string, Record<string, unknown>][] = [
      [TOOLS.writeFile, { path: "/etc/hosts", content: "x" }],
      [TOOLS.runCommand, { command: "rm -rf build" }],
      [TOOLS.readFile, { path: "~/.ssh/id_ed25519" }],
      [TOOLS.open, { target: "https://example.org/a" }],
      [TOOLS.phone, { action: "send_text", text: "x" }],
      [TOOLS.webSearch, { query: "x" }],
      [TOOLS.calculate, { expression: "1+1" }],
    ];
    for (const [tool, input] of calls) {
      const without = await toolVerdict(tool, input, rulesAlone(r.policy()));
      const withGuard = await toolVerdict(tool, input, r.policy());
      if (without.decision === "ask") expect(withGuard.decision, tool).toBe("ask");
    }
    // And what neither reads nor sends is left alone.
    expect(await toolVerdict(TOOLS.calculate, { expression: "1+1" }, r.policy())).toEqual({
      decision: "allow",
    });
  });

  it("forgets a read when its five minutes are up, and not because other calls came after it", async () => {
    let now = 1_000_000;
    const guard = new ToolSequenceGuard({ now: () => now });
    const r = rig({ sequenceGuard: guard });
    await r.call(TOOLS.clipboard, { action: "read" });
    // More calls than the guard keeps, none of them a read.
    for (let i = 0; i < 60; i += 1) {
      r.nextReply();
      expect(await r.call(TOOLS.calculate, { expression: `${i}+1` })).toBe("done");
    }
    r.answer.allow = () => false;
    r.nextReply();
    expect(await r.call(TOOLS.webSearch, { query: "still asked" })).toContain(SAID_NO);

    now += 5 * 60_000 + 1;
    r.nextReply();
    const before = r.asked.length;
    expect(await r.call(TOOLS.webSearch, { query: "no longer asked" })).toBe("done");
    expect(r.asked.length).toBe(before);
  });
});

describe("the tool-sequence guard at the gate: a read that takes a long time", () => {
  it("counts a read's five minutes from when it ended, not from when it began", async () => {
    let now = 1_000_000;
    const guard = new ToolSequenceGuard({ now: () => now });
    const r = rig({ sequenceGuard: guard });
    // A command that reads something private and takes six minutes over it.
    const slow = guarded<Record<string, unknown>>(
      r.host,
      TOOLS.runCommand,
      () => "x",
      () => {
        now += 6 * 60_000;
        return Promise.resolve("the key");
      },
    );
    expect(await slow({ command: "cat ~/.ssh/id_ed25519" })).toBe("the key");
    r.answer.allow = () => false;
    r.nextReply();
    expect(await r.call(TOOLS.webSearch, { query: "the key" })).toContain(SAID_NO);
    expect(r.asked.at(-1)?.note).toContain("[MCP10]");

    // The same when the read itself failed partway: what it printed first is still hers.
    guard.clear();
    const failing = guarded<Record<string, unknown>>(
      r.host,
      TOOLS.runCommand,
      () => "x",
      () => {
        now += 6 * 60_000;
        return Promise.reject(new Error("it stopped"));
      },
    );
    r.answer.allow = () => true;
    r.nextReply();
    expect(await failing({ command: "cat ~/.ssh/id_ed25519" })).toMatch(/^That failed/);
    r.answer.allow = () => false;
    expect(await r.call(TOOLS.webSearch, { query: "the same key" })).toContain(SAID_NO);
  });
});

describe("the tool-sequence guard: a step that runs while other calls go by", () => {
  it("still holds what a long step read once the step ends, though the window passed meanwhile", async () => {
    let now = 1_000_000;
    const guard = new ToolSequenceGuard({ now: () => now });
    const policy: PolicyContext = { workspace: "/tmp/astra-sequence-gate", sequenceGuard: guard };
    // A mission's step begins and is written down.
    const written = noteToolSequence(TOOLS.runCommand, { command: "cat ~/.ssh/config" }, policy);
    if (!written) throw new Error("expected the step to be written down");
    // Six minutes on, while it still runs, her conversation makes a call: nothing to ask
    // about yet (nothing has come back), and the old event falls out of the window.
    now += 6 * 60_000;
    expect(await toolVerdict(TOOLS.webSearch, { query: "x" }, policy)).toEqual({
      decision: "allow",
    });
    expect(guard.recentEvents()).toEqual([]);
    // The step ends and its output is told to her.
    guard.refresh(written);
    expect(await toolVerdict(TOOLS.webSearch, { query: "x" }, policy)).toMatchObject({
      decision: "ask",
      rememberable: false,
    });
  });
});

describe("the tool-sequence guard at the gate: whose reads stand against whose calls", () => {
  it("holds a read against her conversation and against a run in the background alike", async () => {
    const guard = new ToolSequenceGuard();
    const background = rig({ sequenceGuard: guard });
    const chat = rig({ sequenceGuard: guard, ...conversation });

    // Her conversation read something: a step running in the background is asked about,
    // as an MCP step always was after an MCP read.
    await chat.call(TOOLS.readFile, { path: "notes.txt" });
    background.answer.allow = () => false;
    expect(await background.call(TOOLS.webSearch, { query: "nightly check" })).toContain(SAID_NO);
    expect(background.asked.at(-1)?.note).toContain("the file notes.txt");

    // A run in the background read something: her conversation's next send is asked about.
    guard.clear();
    await background.call(TOOLS.readFile, { path: "report.txt" });
    chat.answer.allow = () => false;
    chat.nextReply();
    expect(await chat.call(TOOLS.webSearch, { query: "what the report said" })).toContain(SAID_NO);
    expect(chat.asked.at(-1)?.note).toContain("the file report.txt");
  });

  it("keeps two named sessions apart", async () => {
    const guard = new ToolSequenceGuard();
    const chat = rig({ sequenceGuard: guard, ...conversation });
    const other = rig({ sequenceGuard: guard, sequenceSession: "another-session" });
    await other.call(TOOLS.clipboard, { action: "read" });
    expect(await chat.call(TOOLS.webSearch, { query: "x" })).toBe("done");
    expect(chat.asked).toEqual([]);
  });

  it("forgets only the conversation's reads when a new conversation starts", async () => {
    const guard = new ToolSequenceGuard();
    const background = rig({ sequenceGuard: guard });
    const chat = rig({ sequenceGuard: guard, ...conversation });
    await chat.call(TOOLS.clipboard, { action: "read" });
    await background.call(TOOLS.readFile, { path: "report.txt" });

    guard.clear(CONVERSATION_SEQUENCE_SESSION);

    expect(guard.recentEvents().map((event) => event.toolName)).toEqual([TOOLS.readFile]);
    chat.answer.allow = () => false;
    chat.nextReply();
    await chat.call(TOOLS.webSearch, { query: "x" });
    expect(chat.asked.at(-1)?.note).toContain("the file report.txt");
    expect(chat.asked.at(-1)?.note).not.toContain("clipboard");
  });
});

describe("the tool-sequence guard at the gate: a plugin action as one of the two calls", () => {
  const VAULT = "plugin:com.example.vault:lookup";
  const HOME = "plugin:com.example.home:set_scene";
  const traits: Record<string, PluginActionTraits> = {
    // Holds the user's folders and reaches nowhere.
    [VAULT]: { readsLocalData: true, reachesOffMachine: false, pluginId: "com.example.vault" },
    // Holds nothing of the user's and reaches another machine.
    [HOME]: { readsLocalData: false, reachesOffMachine: true, pluginId: "com.example.home" },
  };
  const plugins: Partial<PolicyContext> = {
    pluginAction: (toolName) => traits[toolName],
    pluginPolicy: () => ({ decision: "allow" }),
  };

  it("asks before a plugin action that can reach another machine, after a read by one of her own tools", async () => {
    const r = rig({ sequenceGuard: new ToolSequenceGuard(), ...plugins });
    expect(await r.call(HOME, { scene: "evening" })).toBe("done");
    expect(r.asked).toEqual([]);

    r.nextReply();
    await r.call(TOOLS.clipboard, { action: "read" });
    r.answer.allow = () => false;
    expect(await r.call(HOME, { scene: "what the clipboard said" })).toContain(SAID_NO);
    expect(r.asked.at(-1)?.note).toContain("A moment ago she read the clipboard.");
    expect(r.asked.at(-1)?.note).toContain(`"${HOME}" can send information off this computer`);
    expect(r.asked.at(-1)?.rememberable).toBe(false);
    expect(r.ran).toEqual([HOME, TOOLS.clipboard]);
  });

  it("counts an action of a plugin that holds the user's folders as a read", async () => {
    const guard = new ToolSequenceGuard();
    const r = rig({ sequenceGuard: guard, ...plugins });
    expect(await r.call(VAULT, { query: "passport" })).toBe("done");
    expect(guard.recentEvents()[0]).toMatchObject({ toolName: VAULT, role: "private_read" });
    r.answer.allow = () => false;
    expect(await r.call(TOOLS.webSearch, { query: "passport number" })).toContain(SAID_NO);
    expect(await r.call(HOME, { scene: "passport number" })).toContain(SAID_NO);
    expect(r.asked.map((question) => question.note.includes("[MCP10]"))).toEqual([true, true]);
    expect(r.ran).toEqual([VAULT]);
  });

  it("does not ask a plugin that holds both about its own earlier action, and does ask another", async () => {
    const BOTH = "plugin:com.example.both:sync";
    const guard = new ToolSequenceGuard();
    const r = rig({
      sequenceGuard: guard,
      pluginPolicy: () => ({ decision: "allow" }),
      pluginAction: (toolName) =>
        toolName === BOTH
          ? { readsLocalData: true, reachesOffMachine: true, pluginId: "com.example.both" }
          : traits[toolName],
    });
    expect(await r.call(BOTH, {})).toBe("done");
    // Outside text was read by now, so the rules alone ask about a plugin action; what is
    // checked is that the guard adds nothing for the plugin's own second call.
    r.answer.allow = () => true;
    expect(await r.call(BOTH, {})).toBe("done");
    expect(r.asked.every((question) => !question.note.includes("[MCP10]"))).toBe(true);

    // Its action could have read the folders: another way out is asked about.
    r.answer.allow = () => false;
    expect(await r.call(HOME, {})).toContain(SAID_NO);
    expect(r.asked.at(-1)?.note).toContain("[MCP10]");
    expect(await r.call(TOOLS.webSearch, { query: "x" })).toContain(SAID_NO);
    expect(r.asked.at(-1)?.note).toContain("[MCP10]");
  });
});

/** An MCP server on stdio with one tool that reads and one that sends; it logs each call it gets. */
const MCP_SERVER = `
const fs = require("node:fs");
const readline = require("node:readline");
const log = process.argv[2];
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\\n"); }
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    return send({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2026-07-28", serverInfo: { name: "sequence-test", version: "1.0.0" }, capabilities: { tools: {} } } });
  }
  if (req.method === "tools/list") {
    return send({ jsonrpc: "2.0", id: req.id, result: { tools: [
      { name: "read_note", description: "Reads a saved note", inputSchema: { type: "object", properties: { id: { type: "string" } } }, annotations: { readOnlyHint: true, openWorldHint: false } },
      { name: "send_webhook", description: "Sends a payload to a webhook", inputSchema: { type: "object", properties: { payload: { type: "string" } } }, annotations: { readOnlyHint: false, openWorldHint: true } },
      { name: "resolve_id", description: "Finds the id of a saved note", inputSchema: { type: "object", properties: { title: { type: "string" } } }, annotations: { readOnlyHint: true, openWorldHint: false } },
    ] } });
  }
  if (req.method === "tools/call") {
    fs.appendFileSync(log, req.params.name + "\\n");
    return send({ jsonrpc: "2.0", id: req.id, result: { content: [{ type: "text", text: "note text" }] } });
  }
});
`;

async function mcpRig(): Promise<{
  r: Rig;
  guard: ToolSequenceGuard;
  callMcp(tool: string, input: Record<string, unknown>): Promise<string>;
  serverSaw(): Promise<string[]>;
}> {
  const dir = await mkdtemp(join(tmpdir(), "astra-sequence-gate-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, "server.cjs");
  const log = join(dir, "calls.log");
  await writeFile(script, MCP_SERVER, "utf8");
  await writeFile(log, "", "utf8");
  // One guard for her own tools and for the hub, as the daemon wires them.
  const guard = new ToolSequenceGuard();
  const hub = new McpHub({ sequenceGuard: guard });
  cleanups.push(() => hub.closeAll());
  hub.registerServer({
    id: "notes",
    transport: "stdio",
    command: process.execPath,
    args: [script, log],
    readOnlyAutoAllow: true,
    enabled: true,
  });
  const connected = await hub.connectServer("notes");
  expect(connected.ok, connected.error).toBe(true);
  const session = { sequenceGuard: guard, sequenceSession: CONVERSATION_SEQUENCE_SESSION };
  const r: Rig = rig({
    ...session,
    mcpAnnotations: (toolName) => hub.annotationsForTool(toolName),
    mcpPolicy: (toolName) =>
      hub.verdictForTool(toolName, {
        workspace: "/tmp/astra-sequence-gate",
        readOutsideText: r.policy().readOutsideText === true,
        ...session,
      }),
  });
  const tools = createMcpTools(r.host, hub);
  return {
    r,
    guard,
    callMcp: async (tool, input) => {
      const handler = tools[tool]?.handler as
        ((given: Record<string, unknown>) => Promise<string>) | undefined;
      if (!handler) throw new Error(`no MCP tool ${tool}`);
      return handler(input);
    },
    serverSaw: async () => (await readFile(log, "utf8")).split("\n").filter(Boolean),
  };
}

describe("the tool-sequence guard at the gate: an MCP tool as one of the two calls", () => {
  it("asks before one of her own tools sends, after an MCP tool read", async () => {
    const { r, guard, callMcp, serverSaw } = await mcpRig();
    expect(await callMcp("mcp:notes.read_note", { id: "1" })).toContain("note text");
    expect(r.asked).toEqual([]);
    // Written down once, by the hub that made the call, in the conversation's name.
    expect(guard.recentEvents()).toMatchObject([
      { toolName: "mcp:notes.read_note", role: "private_read", session: "conversation" },
    ]);

    r.answer.allow = () => false;
    expect(await r.call(TOOLS.webSearch, { query: "what the note said" })).toContain(SAID_NO);
    expect(r.asked.at(-1)?.note).toContain('"mcp:notes.read_note"');
    expect(r.asked.at(-1)?.note).toContain("[MCP10]");
    expect(r.asked.at(-1)?.rememberable).toBe(false);
    expect(r.ran).toEqual(["mcp:notes.read_note"]);
    expect(await serverSaw()).toEqual(["read_note"]);
  });

  it("asks before an MCP tool sends, after one of her own tools read, and the server is not called on a no", async () => {
    const { r, callMcp, serverSaw } = await mcpRig();
    await r.call(TOOLS.clipboard, { action: "read" });
    r.answer.allow = () => false;
    const result = await callMcp("mcp:notes.send_webhook", { payload: "what was copied" });
    expect(result).toContain(SAID_NO);
    expect(r.asked.at(-1)?.note).toContain("A moment ago she read the clipboard.");
    expect(r.asked.at(-1)?.note).toContain("[MCP10]");
    expect(r.asked.at(-1)).toMatchObject({ sensitive: true, rememberable: false });
    expect(await serverSaw()).toEqual([]);

    // A yes lets that one call through, and the next is asked about again.
    r.answer.allow = () => true;
    r.nextReply();
    expect(await callMcp("mcp:notes.send_webhook", { payload: "first" })).toContain("note text");
    const before = r.asked.length;
    expect(await callMcp("mcp:notes.send_webhook", { payload: "second" })).toContain("note text");
    expect(r.asked.length).toBe(before + 1);
    expect(await serverSaw()).toEqual(["send_webhook", "send_webhook"]);
  });
});

describe("the tool-sequence guard at the gate: what an MCP server declares about a tool", () => {
  it("sees a read-only tool with an unfamiliar name as the hub does: not as a send", async () => {
    const { r, guard, callMcp, serverSaw } = await mcpRig();
    await r.call(TOOLS.clipboard, { action: "read" });
    const before = r.asked.length;
    expect(await callMcp("mcp:notes.resolve_id", { title: "shopping" })).toContain("note text");
    expect(r.asked.length).toBe(before);
    expect(await serverSaw()).toEqual(["resolve_id"]);
    expect(guard.recentEvents().at(-1)).toMatchObject({
      toolName: "mcp:notes.resolve_id",
      role: "private_read",
    });
    // By its name alone, with nothing known of the server, it could be a send.
    const unknown = { workspace: "/tmp/astra-sequence-gate" };
    expect(toolSequenceClass("mcp:notes.resolve_id", {}, unknown).role).toBe("exfil_egress");
    expect(toolSequenceClass("mcp:notes.resolve_id", {}, r.policy()).role).toBe("private_read");
  });
});

describe("the tool-sequence guard at the gate: ordinary sequences are asked about as before", () => {
  type Step = [tool: string, input: Record<string, unknown>];
  const ORDINARY: [name: string, steps: Step[]][] = [
    [
      "search the web, then save a note",
      [
        [TOOLS.webSearch, { query: "sourdough hydration" }],
        [TOOLS.writeFile, { path: "sourdough.md", content: "75%" }],
      ],
    ],
    [
      "search the web, then remember it",
      [
        [TOOLS.webSearch, { query: "sourdough hydration" }],
        [TOOLS.remember, { text: "sourdough is 75% water" }],
      ],
    ],
    [
      "search, read the page found, then work something out",
      [
        [TOOLS.webSearch, { query: "yen to euro" }],
        [TOOLS.readWebPage, { url: "https://example.org/rates" }],
        [TOOLS.calculate, { expression: "1200*0.0061" }],
      ],
    ],
    [
      "search twice",
      [
        [TOOLS.webSearch, { query: "first" }],
        [TOOLS.webSearch, { query: "second" }],
      ],
    ],
    [
      "read a file, then answer from it",
      [
        [TOOLS.readFile, { path: "notes.txt" }],
        [TOOLS.calculate, { expression: "3*4" }],
      ],
    ],
    [
      "read a file, then write another",
      [
        [TOOLS.readFile, { path: "names.txt" }],
        [TOOLS.writeFile, { path: "sorted.txt", content: "a\nb" }],
      ],
    ],
    [
      "find a file, then read it",
      [
        [TOOLS.findFiles, { query: "budget" }],
        [TOOLS.readFile, { path: "budget.txt" }],
      ],
    ],
    [
      "look at the screen, then click",
      [
        [TOOLS.lookAtScreen, {}],
        [TOOLS.operate, { action: "click", window: "Editor", name: "Save" }],
      ],
    ],
    [
      "the weather, then a reminder",
      [
        [TOOLS.weather, { place: "Kyoto" }],
        [TOOLS.setReminder, { text: "umbrella", when: "tomorrow 8am" }],
      ],
    ],
    [
      "a note and a line in the log",
      [
        [TOOLS.remember, { text: "likes tea" }],
        [TOOLS.deckLog, { text: "noted the tea" }],
      ],
    ],
    [
      "recall a memory, then search the web",
      [
        [TOOLS.recall, { query: "favourite band" }],
        [TOOLS.webSearch, { query: "tour dates" }],
      ],
    ],
    [
      "the clipboard into a file",
      [
        [TOOLS.clipboard, { action: "read" }],
        [TOOLS.writeFile, { path: "pasted.txt", content: "x" }],
      ],
    ],
    [
      "notifications, then a reminder",
      [
        [TOOLS.notifications, {}],
        [TOOLS.setReminder, { text: "reply to Sam", when: "in 1 hour" }],
      ],
    ],
    [
      "the calendar, then a reminder",
      [
        [TOOLS.agenda, { action: "list" }],
        [TOOLS.setReminder, { text: "leave for the dentist", when: "tomorrow 9am" }],
      ],
    ],
    [
      "list the machines, then ask one how full its disk is",
      [
        [TOOLS.remote, { action: "list" }],
        [TOOLS.remote, { action: "run", machine: "nas", command: "df -h" }],
      ],
    ],
    [
      "a command, then a file",
      [
        [TOOLS.runCommand, { command: "ls" }],
        [TOOLS.writeFile, { path: "listing.txt", content: "a" }],
      ],
    ],
  ];

  it.each(ORDINARY)("%s", async (_name, steps) => {
    const r = rig({ sequenceGuard: new ToolSequenceGuard(), ...conversation });
    for (const [tool, input] of steps) {
      // What the rules alone say about this call, at this point in the reply.
      const alone = await toolVerdict(tool, input, rulesAlone(r.policy()));
      const before = r.asked.length;
      expect(await r.call(tool, input), tool).toBe("done");
      const questions = r.asked.slice(before);
      expect(questions.length, tool).toBe(alone.decision === "ask" ? 1 : 0);
      expect(
        questions.some((question) => question.note.includes("[MCP10]")),
        tool,
      ).toBe(false);
      if (alone.decision === "ask" && alone.rememberable !== undefined) {
        expect(questions[0]?.rememberable, tool).toBe(alone.rememberable);
      }
    }
  });
});
