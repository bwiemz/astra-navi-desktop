/**
 * RB38: the folders an IDE says it has open reach her presence, and nothing else.
 *
 * With default bridge settings an IDE's folders are dropped unless they lie inside her own
 * workspace, so file work in his projects never took her to the IDE. The bridge now keeps a second
 * list of what each IDE has open, read only by `listPresenceClients()` to pick the window she flies
 * to. Every permission (allowed roots, test runs, the context snapshot, `listClients`) still uses
 * the filtered list, unchanged.
 */
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AstraBridgeWsClient } from "../ide-bridge/vscode/src/bridgeClient.ts";
import { Brain } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { DesktopLayout } from "../src/core/desktop.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import {
  canonicalizeEachOnce,
  IdeBridgeServer,
  type RemoteWorkspaceMapping,
} from "../src/core/ideBridge.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { TOOLS } from "../src/core/permissions.ts";
import type { PlatformAdapter } from "../src/core/platform/adapter.ts";
import type { Sight } from "../src/core/sight.ts";
import { createToolPresence } from "../src/core/workPresenceHost.ts";
import type { BrainEvent } from "../src/shared/ipc.ts";
import type { WorkPresencePort } from "../src/shared/workPresence.ts";
import { layoutOf, pwin } from "./helpers/presenceWindows.ts";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  return dir;
}

interface BridgeOpts {
  allowedWorkspaces?: readonly string[];
  remoteWorkspaceMap?: readonly RemoteWorkspaceMapping[];
}

async function startBridge(dir: string, opts: BridgeOpts = {}): Promise<IdeBridgeServer> {
  const bridge = new IdeBridgeServer({
    port: 0,
    stateFilePath: join(dir, "bridge.json"),
    // As the app starts it: her own folder is the only allowed root, IDE folders never widen it.
    allowConnectedIdeWorkspaces: false,
    ...(opts.allowedWorkspaces ? { allowedWorkspaces: opts.allowedWorkspaces } : {}),
    ...(opts.remoteWorkspaceMap ? { remoteWorkspaceMap: opts.remoteWorkspaceMap } : {}),
  });
  await bridge.start();
  cleanups.push(() => bridge.stop());
  return bridge;
}

interface Ide {
  client: AstraBridgeWsClient;
  /** Tells the bridge the IDE's folders changed, as the extension does. */
  changeFolders(folders: unknown[]): void;
}

async function connectIde(dir: string, folders: unknown[], ide = "vscode"): Promise<Ide> {
  let welcomed = false;
  const client = new AstraBridgeWsClient({
    getStateFileOverride: () => join(dir, "bridge.json"),
    getReconnectMs: () => 500,
    getHelloPayload: () => ({
      clientId: `ide-${ide}`,
      ide,
      protocolVersion: 1,
      workspaces: folders,
      capabilities: ["diagnostics"],
    }),
    callbacks: {
      onStateChange: () => undefined,
      onWelcome: () => {
        welcomed = true;
      },
      onLog: () => undefined,
      onRpcRequest: async () => ({ ok: true }),
    },
  });
  cleanups.push(async () => client.dispose());
  await client.connect();
  await vi.waitFor(() => expect(welcomed).toBe(true));
  return {
    client,
    changeFolders: (next) =>
      client.sendJson({
        jsonrpc: "2.0",
        method: "ide/workspacesChanged",
        params: { workspaces: next },
      }),
  };
}

function rawPost(port: number, path: string, token: string, body: unknown): Promise<number> {
  return new Promise((done, fail) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      },
      (res) => {
        res.resume();
        res.on("end", () => done(res.statusCode ?? 0));
      },
    );
    req.on("error", fail);
    req.end(JSON.stringify(body));
  });
}

describe("listPresenceClients: what each IDE has open, for her presence only", () => {
  it("keeps an IDE's folder outside her workspace, while every permission stays as it was", async () => {
    const dir = await tempDir("astra-ide-presence-");
    const own = join(dir, "her-workspace");
    const project = join(dir, "projects", "game");
    await mkdir(own, { recursive: true });
    await mkdir(project, { recursive: true });
    const bridge = await startBridge(dir, { allowedWorkspaces: [own] });

    await connectIde(dir, [project]);

    await vi.waitFor(() =>
      expect(bridge.listPresenceClients().map((c) => c.workspaces)).toEqual([[project]]),
    );
    const [view] = bridge.listPresenceClients();
    // Only what picking a window needs: no session id, client id or capabilities.
    expect(Object.keys(view ?? {}).sort()).toEqual(["ide", "lastSeenAt", "workspaces"]);
    expect(view?.ide).toBe("vscode");

    // Nothing that grants anything has changed.
    expect(bridge.listClients().map((c) => c.workspaces)).toEqual([[]]);
    expect(bridge.listWorkspaces()).toEqual([]);
    expect(bridge.getAllowedWorkspaces()).toEqual([own]);
    expect(JSON.stringify(bridge.getContext())).not.toContain(project);
    const runIn = await rawPost(bridge.port, "/v1/run-tests", bridge.bearerToken, {
      workspace: project,
      command: "node --test",
    });
    expect(runIn).toBe(403);
  });

  it("keeps them with no allowed roots at all, where the filtered list takes none", async () => {
    const dir = await tempDir("astra-ide-presence-none-");
    const project = join(dir, "proj");
    await mkdir(project);
    const bridge = await startBridge(dir);

    await connectIde(dir, [project]);

    await vi.waitFor(() =>
      expect(bridge.listPresenceClients().map((c) => c.workspaces)).toEqual([[project]]),
    );
    expect(bridge.listWorkspaces()).toEqual([]);
    expect(bridge.getAllowedWorkspaces()).toEqual([]);
  });

  it("follows the IDE's folder changes, and forgets them when it disconnects", async () => {
    const dir = await tempDir("astra-ide-presence-change-");
    const a = join(dir, "a");
    const b = join(dir, "b");
    await mkdir(a);
    await mkdir(b);
    const bridge = await startBridge(dir, { allowedWorkspaces: [join(dir, "a")] });
    const ide = await connectIde(dir, [a]);
    await vi.waitFor(() =>
      expect(bridge.listPresenceClients().map((c) => c.workspaces)).toEqual([[a]]),
    );

    ide.changeFolders([b, a]);
    await vi.waitFor(() =>
      expect(bridge.listPresenceClients().map((c) => c.workspaces)).toEqual([[b, a]]),
    );
    // The filtered list still takes only what lies inside the allowed root.
    expect(bridge.listWorkspaces()).toEqual([a]);

    ide.changeFolders([]);
    await vi.waitFor(() =>
      expect(bridge.listPresenceClients().map((c) => c.workspaces)).toEqual([[]]),
    );

    ide.changeFolders([b]);
    await vi.waitFor(() =>
      expect(bridge.listPresenceClients().map((c) => c.workspaces)).toEqual([[b]]),
    );
    ide.client.dispose();
    await vi.waitFor(() => expect(bridge.listPresenceClients()).toEqual([]));
  });

  it("takes only real folders: no root, nothing relative, missing or not a folder, no repeats", async () => {
    const dir = await tempDir("astra-ide-presence-filter-");
    const real = join(dir, "real");
    await mkdir(real);
    const link = join(dir, "link-to-real");
    await symlink(real, link);
    // A link to the root resolves to the root, which would match every path.
    const toRoot = join(dir, "link-to-root");
    await symlink("/", toRoot);
    const file = join(dir, "a-file.txt");
    await writeFile(file, "x");
    const bridge = await startBridge(dir);

    await connectIde(dir, [
      "/",
      toRoot,
      "relative/proj",
      join(dir, "missing"),
      file,
      42,
      null,
      "   ",
      `${real}\0evil`,
      link,
      real,
      ` ${real} `,
    ]);

    await vi.waitFor(() =>
      expect(bridge.listPresenceClients().map((c) => c.workspaces)).toEqual([[real]]),
    );
  });

  it("holds at most 64 folders per IDE", async () => {
    const dir = await tempDir("astra-ide-presence-cap-");
    const folders: string[] = [];
    for (let i = 0; i < 70; i++) {
      const folder = join(dir, `f${String(i).padStart(2, "0")}`);
      await mkdir(folder);
      folders.push(folder);
    }
    const bridge = await startBridge(dir);

    await connectIde(dir, folders);

    await vi.waitFor(() => expect(bridge.listPresenceClients()[0]?.workspaces).toHaveLength(64));
    expect(bridge.listPresenceClients()[0]?.workspaces).toEqual(folders.slice(0, 64));
  });

  it("maps a remote folder through his own remote map to its local copy", async () => {
    const dir = await tempDir("astra-ide-presence-remote-");
    const own = join(dir, "her-workspace");
    const mirror = join(dir, "mirror");
    await mkdir(own);
    await mkdir(join(mirror, "proj"), { recursive: true });
    const bridge = await startBridge(dir, {
      // As in the app: her own folder is the only allowed root, and the mirror is outside it.
      allowedWorkspaces: [own],
      remoteWorkspaceMap: [
        { remoteAuthority: "ssh-remote+box", remoteRoot: "/home/dev", localRoot: mirror },
      ],
    });

    await connectIde(dir, [
      "vscode-remote://ssh-remote+box/home/dev/proj",
      "vscode-remote://ssh-remote+unmapped/home/dev/proj",
    ]);

    await vi.waitFor(() =>
      expect(bridge.listPresenceClients().map((c) => c.workspaces)).toEqual([
        [join(mirror, "proj")],
      ]),
    );
    expect(bridge.listClients().map((c) => c.workspaces)).toEqual([[]]);
  });

  it("hands out copies: changing what it returned changes nothing inside", async () => {
    const dir = await tempDir("astra-ide-presence-copy-");
    const project = join(dir, "proj");
    await mkdir(project);
    const bridge = await startBridge(dir);
    await connectIde(dir, [project]);
    await vi.waitFor(() => expect(bridge.listPresenceClients()).toHaveLength(1));

    const first = bridge.listPresenceClients()[0];
    (first?.workspaces as string[]).push("/somewhere/else");

    expect(bridge.listPresenceClients()[0]?.workspaces).toEqual([project]);
  });
});

describe("canonicalizeEachOnce: one disk lookup per folder for both lists", () => {
  it("answers a folder from its first lookup, even after the disk changed", async () => {
    const dir = await tempDir("astra-ide-presence-once-");
    const folder = join(dir, "proj");
    await mkdir(folder);
    const canonicalize = canonicalizeEachOnce();
    expect(canonicalize(folder)).toBe(folder);
    await rm(folder, { recursive: true });
    // Looked up again it would throw: the answer comes from the first lookup.
    expect(canonicalize(folder)).toBe(folder);
    expect(() => canonicalizeEachOnce()(folder)).toThrow();
  });

  it("fails a folder again the way it failed first, without looking a second time", async () => {
    const dir = await tempDir("astra-ide-presence-once-fail-");
    const folder = join(dir, "later");
    const canonicalize = canonicalizeEachOnce();
    let first: unknown;
    try {
      canonicalize(folder);
    } catch (error) {
      first = error;
    }
    expect(first).toBeInstanceOf(Error);
    await mkdir(folder);
    expect(() => canonicalize(folder)).toThrow(first as Error);
    expect(canonicalizeEachOnce()(folder)).toBe(folder);
  });
});

describe("file work in his project takes her to the IDE (RB38)", () => {
  it("a real bridge's presence list leads her datapad to the IDE window that has the folder open", async () => {
    const dir = await tempDir("astra-ide-presence-host-");
    const own = join(dir, "her-workspace");
    const project = join(dir, "projects", "game");
    await mkdir(own, { recursive: true });
    await mkdir(project, { recursive: true });
    const bridge = await startBridge(dir, { allowedWorkspaces: [own] });
    await connectIde(dir, [project]);
    await vi.waitFor(() => expect(bridge.listPresenceClients()).toHaveLength(1));

    const ide = pwin({ id: "i", app: "code", title: "game - Code", x: 40, y: 50, width: 900 });
    const show = vi.fn<WorkPresencePort["show"]>(async () => "ready");
    const presence = createToolPresence({
      port: { show },
      away: () => false,
      getLayout: async () => layoutOf(ide),
      ideClients: () => bridge.listPresenceClients(),
    });

    await presence.subject({ kind: "path", path: join(project, "src", "main.ts") });

    expect(show).toHaveBeenCalledTimes(1);
    expect(show.mock.calls[0]?.[0]).toEqual({
      kind: "datapad",
      windowRect: { x: ide.x, y: ide.y, width: ide.width, height: ide.height },
    });

    // A file in no folder an IDE has open sends her nowhere.
    show.mockClear();
    await presence.subject({ kind: "path", path: join(dir, "elsewhere", "notes.txt") });
    expect(show).not.toHaveBeenCalled();
  });

  it("her read_file on a file in his project flies her to the IDE, through the brain's own wiring", async () => {
    const dir = await tempDir("astra-ide-presence-brain-");
    const own = join(dir, "her-workspace");
    const project = join(dir, "projects", "game");
    await mkdir(own, { recursive: true });
    await mkdir(project, { recursive: true });
    const file = join(project, "README.md");
    await writeFile(file, "hello from the game");
    const bridge = await startBridge(dir, { allowedWorkspaces: [own] });
    await connectIde(dir, [project]);
    await vi.waitFor(() => expect(bridge.listPresenceClients()).toHaveLength(1));

    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    type Handler = { handler(input: unknown): Promise<string> };
    let onPrompt: (functions: Record<string, Handler>) => Promise<void> = async () => undefined;
    const session = {
      prompt: async (_text: string, options: { functions: Record<string, Handler> }) => {
        await onPrompt(options.functions);
        return "";
      },
      decide: () => Promise.resolve({ claimed: { value: 0 } }),
    };
    const engine = new Proxy(
      { getHistory: () => [], session: () => Promise.resolve(session) } as Record<string, unknown>,
      {
        get: (target, key: string) =>
          key === "then" ? undefined : (target[key] ?? ((): undefined => undefined)),
      },
    );
    const environment: EnvironmentFacts = {
      userName: "tester",
      home: dir,
      workspace: own,
      osName: "Linux",
      desktop: "KDE Plasma",
      commands: new Set(),
    };
    const ideWindow = pwin({ id: "w1", app: "code", title: "game - Code", x: 10, y: 20 });
    const layoutResult: DesktopLayout = layoutOf(ideWindow);
    const show = vi.fn(() => Promise.resolve("ready" as const));
    const events: BrainEvent[] = [];
    const brain = new Brain({
      config,
      memory: new MemoryStore(join(dir, "memory.json")),
      environment,
      engine: engine as unknown as LocalEngine,
      historyFile: join(dir, "conversation.json"),
      desktop: {
        sight: { lookAtScreen: vi.fn() } as unknown as Sight,
        scriptDir: join(dir, "scratch"),
        adapter: {
          windowManager: { layout: () => Promise.resolve(layoutResult) },
        } as unknown as PlatformAdapter,
      },
      directHands: { ide: { ideBridge: bridge, workspace: own } } as never,
      presence: { canShow: () => true, show } as unknown as WorkPresencePort,
      emit: (event) => events.push(event),
    });
    cleanups.push(() => brain.dispose());

    let result = "";
    onPrompt = async (functions) => {
      const read = functions[TOOLS.readFile];
      if (!read) throw new Error("her tools were not handed over");
      result = await read.handler({ path: file });
    };
    brain.send("read the game's readme");
    await brain.whenIdle();

    expect(result).toContain("hello from the game");
    expect(show).toHaveBeenCalledTimes(1);
    expect(show.mock.calls[0]).toEqual([
      {
        kind: "datapad",
        windowRect: {
          x: ideWindow.x,
          y: ideWindow.y,
          width: ideWindow.width,
          height: ideWindow.height,
        },
      },
      expect.objectContaining({ away: false }),
    ]);
  });
});
