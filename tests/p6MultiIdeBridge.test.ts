import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  mapLocalPathToRemoteUri as vscodeMapLocalToRemote,
  mapRemoteWorkspaceUri as vscodeMapRemoteUri,
  resolveVscodeUriToLocalPath,
} from "../ide-bridge/vscode/src/remoteWorkspace.ts";
import {
  IdeBridgeServer,
  mapLocalPathToRemoteUri,
  mapRemoteWorkspaceUri,
  type IdeOpenLocationQuery,
  type IdeOpenLocationResponse,
  type RemoteWorkspaceMapping,
} from "../src/core/ideBridge.ts";
import { MissionInboxStore } from "../src/core/missionInbox.ts";
import {
  AsyncLongBuildTracker,
  MAX_DIAGNOSTICS_PER_LONG_BUILD,
  MAX_LONG_BUILD_RAW_LINE_CHARS,
  MAX_TRACKED_LONG_BUILDS,
  type LongBuildCompanionUpdate,
} from "../src/core/unrealBuildWatch.ts";

const ROOT = resolve(import.meta.dirname, "..");
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const LUAJIT_BIN = "/usr/bin/luajit";
const HAS_LUAJIT = existsSync(LUAJIT_BIN);
const CI_ENV = (process.env["CI"] ?? "").trim().toLowerCase();
const LUAJIT_REQUIRED =
  process.platform === "linux" && CI_ENV !== "" && CI_ENV !== "0" && CI_ENV !== "false";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await Promise.resolve(fn()).catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function encodeMaskedFrame(payload: Buffer, opcode = 0x1): Buffer {
  const len = payload.length;
  const mask = randomBytes(4);
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | len;
    mask.copy(header, 2);
  } else {
    header = Buffer.alloc(8);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    mask.copy(header, 4);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) {
    masked[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
  }
  return Buffer.concat([header, masked]);
}

function decodeServerFrames(buf: Buffer): { frames: Array<{ opcode: number; data: Buffer }>; rest: Buffer } {
  const frames: Array<{ opcode: number; data: Buffer }> = [];
  let offset = 0;
  while (buf.length - offset >= 2) {
    const b0 = buf[offset] ?? 0;
    const b1 = buf[offset + 1] ?? 0;
    const opcode = b0 & 0x0f;
    let payloadLen = b1 & 0x7f;
    let pos = offset + 2;
    if (payloadLen === 126) {
      if (buf.length < pos + 2) break;
      payloadLen = buf.readUInt16BE(pos);
      pos += 2;
    } else if (payloadLen === 127) {
      if (buf.length < pos + 8) break;
      payloadLen = Number(buf.readBigUInt64BE(pos));
      pos += 8;
    }
    if (buf.length < pos + payloadLen) break;
    frames.push({ opcode, data: Buffer.from(buf.subarray(pos, pos + payloadLen)) });
    offset = pos + payloadLen;
  }
  return { frames, rest: buf.subarray(offset) };
}

interface RawWsClient {
  sendJson: (payload: Record<string, unknown>) => void;
  close: () => void;
}

async function connectTestWsClient(
  port: number,
  token: string,
  onMessage: (msg: Record<string, unknown>) => void,
): Promise<RawWsClient> {
  const wsKey = randomBytes(16).toString("base64");
  const expectedAccept = createHash("sha1").update(`${wsKey}${WS_GUID}`).digest("base64");

  const socket = await new Promise<Socket>((resolveSock, rejectSock) => {
    const req = httpRequest({
      host: "127.0.0.1",
      port,
      path: "/ws",
      method: "GET",
      headers: {
        Host: `127.0.0.1:${port}`,
        Upgrade: "websocket",
        Connection: "Upgrade",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": wsKey,
        Authorization: `Bearer ${token}`,
      },
    });
    req.on("upgrade", (res, sock, head) => {
      if (res.headers["sec-websocket-accept"] !== expectedAccept) {
        sock.destroy();
        rejectSock(new Error("Sec-WebSocket-Accept mismatch"));
        return;
      }
      let rxBuf: Buffer = Buffer.alloc(0);
      const handleData = (chunk: Buffer): void => {
        rxBuf = Buffer.concat([rxBuf, chunk]);
        const decoded = decodeServerFrames(rxBuf);
        rxBuf = decoded.rest;
        for (const frame of decoded.frames) {
          if (frame.opcode === 0x1) {
            const parsed = JSON.parse(frame.data.toString("utf8")) as Record<string, unknown>;
            onMessage(parsed);
          }
        }
      };
      sock.on("data", handleData);
      if (head.length > 0) handleData(head);
      resolveSock(sock);
    });
    req.on("response", (res) => {
      rejectSock(new Error(`Unexpected HTTP ${res.statusCode ?? 0}`));
    });
    req.on("error", rejectSock);
    req.end();
  });

  const client: RawWsClient = {
    sendJson: (payload) => {
      socket.write(encodeMaskedFrame(Buffer.from(JSON.stringify(payload), "utf8"), 0x1));
    },
    close: () => {
      if (!socket.destroyed) socket.destroy();
    },
  };
  cleanups.push(() => client.close());
  return client;
}

describe("Phase 6 C-8: Multi-IDE Continuity (Neovim LuaJIT, JetBrains, Remote-SSH/WSL, Async Long-Build)", () => {
  it.skipIf(!HAS_LUAJIT && !LUAJIT_REQUIRED)(
    "runs real /usr/bin/luajit Neovim plugin live against IdeBridgeServer (handshake, diagnostics, cursor, openLocation + symlink/traversal rejection)",
    async () => {
      if (!HAS_LUAJIT) {
        throw new Error(
          `Expected ${LUAJIT_BIN} to be installed on Linux CI (install luajit in .github/workflows/ci.yml).`,
        );
      }
    const root = await makeTempDir("astra-p6-luajit-");
    const wsDir = join(root, "workspace");
    const outsideDir = join(root, "outside");
    const stateFile = join(root, "ide-bridge.json");
    await mkdir(join(wsDir, "src"), { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const inFile = join(wsDir, "src", "player.lua");
    const outsideFile = join(outsideDir, "secret.txt");
    const escapeLink = join(wsDir, "src", "escape.lua");
    await writeFile(
      inFile,
      Array.from({ length: 20 }, (_, i) => `local line_${i + 1} = ${i + 1}`).join("\n") + "\n",
      "utf8",
    );
    await writeFile(outsideFile, "TOP_SECRET_OUTSIDE\n", "utf8");
    await symlink(outsideFile, escapeLink);

    const bridge = new IdeBridgeServer({
      port: 0,
      stateFilePath: stateFile,
      allowedWorkspaces: [wsDir],
    });
    await bridge.start();
    cleanups.push(() => bridge.stop());

    const luaDriverScript = join(root, "run_neovim_live.lua");
    const nvimLuaDir = join(ROOT, "ide-bridge", "neovim", "lua");
    const scriptContent = [
      `package.path = ${JSON.stringify(`${nvimLuaDir}/?.lua;${nvimLuaDir}/?/init.lua;`)} .. package.path`,
      `local ws = require("astra_bridge.ws")`,
      `local workspace = require("astra_bridge.workspace")`,
      `local protocol = require("astra_bridge.protocol")`,
      `local json = require("astra_bridge.json")`,
      ``,
      `local state_file = ${JSON.stringify(stateFile)}`,
      `local ws_dir = ${JSON.stringify(wsDir)}`,
      `local in_file = ${JSON.stringify(inFile)}`,
      `local escape_link = ${JSON.stringify(escapeLink)}`,
      `local outside_file = ${JSON.stringify(outsideFile)}`,
      ``,
      `-- Verify strict loopback enforcement on non-127.0.0.1 discovery payloads`,
      `assert(protocol.parse_discovery_json('{"host":"192.168.1.50","port":9999,"token":"0123456789abcdef","pid":10,"protocolVersion":1}', state_file) == nil, "must reject LAN host")`,
      `assert(protocol.parse_discovery_json('{"host":"0.0.0.0","port":9999,"token":"0123456789abcdef","pid":10,"protocolVersion":1}', state_file) == nil, "must reject wildcard host")`,
      ``,
      `-- Verify workspace.validate_open_location rejects symlink escape, .. traversal, outside file, and NUL byte`,
      `local ok_in, err_in = workspace.validate_open_location(in_file, { ws_dir }, ws_dir)`,
      `assert(ok_in ~= nil and err_in == nil, "expected valid in-workspace file: " .. tostring(err_in))`,
      `local ok_sym, err_sym = workspace.validate_open_location(escape_link, { ws_dir }, ws_dir)`,
      `assert(ok_sym == nil and err_sym ~= nil, "must reject symlink escape outside workspace")`,
      `local ok_dd, err_dd = workspace.validate_open_location(ws_dir .. "/../outside/secret.txt", { ws_dir }, ws_dir)`,
      `assert(ok_dd == nil and err_dd ~= nil, "must reject .. traversal")`,
      `local ok_out, err_out = workspace.validate_open_location(outside_file, { ws_dir }, ws_dir)`,
      `assert(ok_out == nil and err_out ~= nil, "must reject outside file")`,
      `local ok_nul, err_nul = workspace.validate_open_location(in_file .. "\\0bad", { ws_dir }, ws_dir)`,
      `assert(ok_nul == nil and err_nul ~= nil, "must reject NUL byte")`,
      ``,
      `local opened_events = {}`,
      `local client = protocol.new({`,
      `  state_file = state_file,`,
      `  ide_version = "0.10.4-luajit",`,
      `  adapter = {`,
      `    get_workspaces = function() return { ws_dir } end,`,
      `    get_diagnostics = function()`,
      `      return {`,
      `        {`,
      `          file = in_file,`,
      `          lnum = 11,`,
      `          col = 6,`,
      `          end_lnum = 11,`,
      `          end_col = 18,`,
      `          severity = 1,`,
      `          message = "undefined global 'MaxShield'",`,
      `          source = "lua_ls",`,
      `          code = "undefined-global",`,
      `        },`,
      `        {`,
      `          file = escape_link,`,
      `          lnum = 0,`,
      `          col = 0,`,
      `          severity = 1,`,
      `          message = "MUST_BE_FILTERED_OUT_SYMLINK_ESCAPE",`,
      `          source = "lua_ls",`,
      `        },`,
      `      }`,
      `    end,`,
      `    get_cursor = function()`,
      `      return {`,
      `        file = in_file,`,
      `        languageId = "lua",`,
      `        line = 12,`,
      `        column = 7,`,
      `        lineText = "local line_12 = 12",`,
      `        selection = "line_12",`,
      `        word = "line_12",`,
      `        symbol = {`,
      `          name = "computeShield",`,
      `          kind = "function",`,
      `          range = { startLine = 1, startColumn = 1, endLine = 20, endColumn = 1 },`,
      `        },`,
      `        active = true,`,
      `      }`,
      `    end,`,
      `    open_location = function(canon_file, line, col)`,
      `      opened_events[#opened_events + 1] = { file = canon_file, line = line, column = col }`,
      `      return { line = line, column = col }`,
      `    end,`,
      `  },`,
      `})`,
      ``,
      `local connected, conn_err = client:connect()`,
      `assert(connected, "LuaJIT WS connect failed: " .. tostring(conn_err))`,
      ``,
      `-- Pump live event loop until we receive welcome + openLocation RPCs + server closes`,
      `local deadline = os.clock() + 8.0`,
      `local signalled = false`,
      `while os.clock() < deadline and client:status().state ~= "disconnected" do`,
      `  client:poll(25)`,
      `  if not signalled and client:is_welcomed() then`,
      `    signalled = true`,
      `    io.stdout:write("LUAJIT_READY\\n")`,
      `    io.stdout:flush()`,
      `  end`,
      `end`,
      ``,
      `io.stdout:write("OPENED_JSON:" .. json.encode(opened_events) .. "\\n")`,
      `io.stdout:flush()`,
    ].join("\n");

    await writeFile(luaDriverScript, scriptContent, "utf8");

    const luaEnv: NodeJS.ProcessEnv = { ...process.env };
    delete luaEnv["XDG_RUNTIME_DIR"];
    delete luaEnv["XDG_CACHE_HOME"];
    delete luaEnv["ASTRA_IDE_BRIDGE_STATE"];
    const proc = spawn("/usr/bin/luajit", [luaDriverScript], {
      stdio: ["ignore", "pipe", "pipe"],
      env: luaEnv,
    });
    const exitPromise = new Promise<number | null>((resolveExit) => {
      proc.once("close", resolveExit);
    });
    cleanups.push(() => {
      if (!proc.killed) proc.kill("SIGKILL");
    });

    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    proc.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    // 1. Wait for real LuaJIT client to complete RFC 6455 handshake + Bearer auth + ide/hello + welcome
    await vi.waitFor(
      () => {
        if (stderr) throw new Error(`LuaJIT stderr: ${stderr}`);
        expect(stdout).toContain("LUAJIT_READY");
      },
      { timeout: 2_500 },
    );

    // 2. Verify live IdeBridgeServer.getContext() populated directly from LuaJIT!
    await vi.waitFor(
      () => {
        if (stderr) throw new Error(`LuaJIT stderr: ${stderr}`);
        const ctx = bridge.getContext({ workspace: wsDir });
        expect(ctx.clients).toHaveLength(1);
        expect(ctx.clients[0]?.ide).toBe("neovim");
        expect(ctx.diagnostics).toHaveLength(1);
        expect(ctx.cursor?.file).toBe(inFile);
      },
      { timeout: 2_500 },
    );

    const liveCtx = bridge.getContext({ workspace: wsDir });
    expect(liveCtx.clients[0]?.ideVersion).toBe("0.10.4-luajit");
    expect(liveCtx.diagnostics[0]).toMatchObject({
      file: inFile,
      line: 12,
      column: 7,
      severity: "error",
      source: "lua_ls",
      code: "undefined-global",
    });
    expect(liveCtx.diagnostics[0]?.message).toContain("MaxShield");
    expect(liveCtx.cursor).toMatchObject({
      file: inFile,
      languageId: "lua",
      line: 12,
      column: 7,
      selection: "line_12",
      word: "line_12",
    });
    expect(liveCtx.cursor?.symbol?.name).toBe("computeShield");

    // 3. Live RPC round-trip: Bridge -> LuaJIT ide/getDiagnostics & ide/getCursorContext
    const diagRes = await bridge.getDiagnostics({ workspace: wsDir });
    expect(diagRes.ok).toBe(true);
    expect(diagRes.errors).toBe(1);
    expect(diagRes.diagnostics[0]?.file).toBe(inFile);

    const curRes = await bridge.getCursorContext({ workspace: wsDir });
    expect(curRes.ok).toBe(true);
    expect(curRes.cursor?.symbol?.name).toBe("computeShield");

    // 4. Live RPC round-trip: Bridge -> LuaJIT ide/openLocation on valid in-workspace file
    const openOk = await bridge.openLocation({
      workspace: wsDir,
      file: inFile,
      line: 15,
      column: 4,
    });
    expect(openOk).toMatchObject({
      ok: true,
      file: inFile,
      line: 15,
      column: 4,
      source: "ide",
    });

    // 5. Symlink escape & outside-workspace attempts MUST be strictly rejected!
    await expect(
      bridge.openLocation({ workspace: wsDir, file: escapeLink, line: 1, column: 1 }),
    ).rejects.toThrow(/outside the (?:approved )?workspace/i);
    await expect(
      bridge.openLocation({ workspace: wsDir, file: outsideFile, line: 1, column: 1 }),
    ).rejects.toThrow(/outside the (?:approved )?workspace/i);

    // Stop server so LuaJIT exits cleanly and reports opened_events
    await bridge.stop();
    const exitCode = await exitPromise;
    expect(exitCode, `LuaJIT stderr: ${stderr}`).toBe(0);

    const openedMatch = /OPENED_JSON:(\[.*\])/.exec(stdout);
    expect(openedMatch?.[1]).toBeDefined();
    const opened = JSON.parse(openedMatch?.[1] ?? "[]") as Array<{
      file: string;
      line: number;
      column: number;
    }>;
    expect(opened).toEqual([{ file: inFile, line: 15, column: 4 }]);

    // 6. Verify LuaJIT protocol.lua ITSELF returns JSON-RPC error -32000 on direct ide/openLocation symlink escape
    // (defense-in-depth even if a server ever forwarded a symlink/traversal path!)
    const defenseCheck = execFileSync(
      "/usr/bin/luajit",
      [
        "-e",
        [
          `package.path = ${JSON.stringify(`${nvimLuaDir}/?.lua;${nvimLuaDir}/?/init.lua;`)} .. package.path`,
          `local protocol = require("astra_bridge.protocol")`,
          `local ws = require("astra_bridge.ws")`,
          `local json = require("astra_bridge.json")`,
          `local sent = {}`,
          `local open_called = false`,
          `local fake_cbs = nil`,
          `local driver = { connect = function(host, port, cbs) fake_cbs = cbs; cbs.on_connect(); return { write = function(data) sent[#sent+1] = data; return true end, close = function() end, poll = function() return false end } end }`,
          `local state_file = ${JSON.stringify(stateFile)}`,
          `local fh = io.open(state_file, "wb"); fh:write('{"host":"127.0.0.1","port":44444,"token":"0123456789abcdef0123456789abcdef","pid":123,"protocolVersion":1}'); fh:close()`,
          `local c = protocol.new({ state_file = state_file, driver = driver, adapter = { get_workspaces = function() return { ${JSON.stringify(wsDir)} } end, get_diagnostics = function() return {} end, get_cursor = function() return nil end, open_location = function() open_called = true; return { line = 1, column = 1 } end } })`,
          `assert(c:connect())`,
          `local req_key = sent[1]:match("Sec%-WebSocket%-Key: ([^\\r\\n]+)")`,
          `assert(req_key)`,
          `local accept = ws.compute_accept_key(req_key)`,
          `fake_cbs.on_data("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " .. accept .. "\\r\\n\\r\\n")`,
          `local payload = json.encode({ jsonrpc = "2.0", id = "rpc-escape-1", method = "ide/openLocation", params = { workspace = ${JSON.stringify(wsDir)}, file = ${JSON.stringify(escapeLink)}, line = 1 } })`,
          `local b1 = #payload < 126 and string.char(#payload) or string.char(126, math.floor(#payload / 256), #payload % 256)`,
          `fake_cbs.on_data(string.char(0x81) .. b1 .. payload)`,
          `assert(not open_called, "adapter.open_location MUST NOT be invoked for symlink escape")`,
          `local frames = ws.decode_server_frames(sent[#sent])`,
          `local resp = json.decode(frames[1].data)`,
          `assert(resp.id == "rpc-escape-1" and resp.error ~= nil and resp.error.code == -32000, "expected JSON-RPC -32000 error")`,
          `io.stdout:write("LUAJIT_DEFENSE_IN_DEPTH_OK")`,
        ].join("\n"),
      ],
      { encoding: "utf8" },
    );
    expect(defenseCheck).toContain("LUAJIT_DEFENSE_IN_DEPTH_OK");

    // 7. Regression: Neovim init.lua M.disconnect() MUST NOT re-arm auto-reconnect timer
    const disconnectCheck = execFileSync(
      "/usr/bin/luajit",
      [
        "-e",
        [
          `package.path = ${JSON.stringify(`${nvimLuaDir}/?.lua;${nvimLuaDir}/?/init.lua;`)} .. package.path`,
          `local timers_started = 0`,
          `local scheduled = {}`,
          `_G.vim = {`,
          `  uv = {`,
          `    new_timer = function()`,
          `      return {`,
          `        start = function() timers_started = timers_started + 1 end,`,
          `        stop = function() end,`,
          `        is_closing = function() return false end,`,
          `        close = function() end,`,
          `      }`,
          `    end,`,
          `  },`,
          `  schedule = function(fn) scheduled[#scheduled + 1] = fn end,`,
          `  schedule_wrap = function(fn) return fn end,`,
          `  version = function() return { major = 0, minor = 10, patch = 4 } end,`,
          `  fn = { getcwd = function() return ${JSON.stringify(wsDir)} end, has = function() return 0 end },`,
          `  api = {`,
          `    nvim_create_augroup = function() return 1 end,`,
          `    nvim_del_augroup_by_id = function() end,`,
          `    nvim_create_autocmd = function() return 1 end,`,
          `  },`,
          `}`,
          `local init = require("astra_bridge.init")`,
          `init.setup({ auto_connect = true, state_file = ${JSON.stringify(join(root, "nonexistent-bridge.json"))} })`,
          `timers_started = 0`,
          `init.disconnect()`,
          `assert(timers_started == 0, "M.disconnect() MUST NOT arm reconnect timer, got " .. tostring(timers_started))`,
          `-- Reconnect clears manual_disconnect and re-enables reconnect scheduling when bridge is absent`,
          `init.reconnect()`,
          `assert(timers_started == 1, "M.reconnect() should re-arm reconnect timer, got " .. tostring(timers_started))`,
          `io.stdout:write("LUAJIT_DISCONNECT_NO_REARM_OK")`,
        ].join("\n"),
      ],
      { encoding: "utf8" },
    );
    expect(disconnectCheck).toContain("LUAJIT_DISCONNECT_NO_REARM_OK");
  });

  it("validates JetBrains plugin.xml, audits Kotlin sources (0 ReSharper DLLs, DocumentMarkupModel, 127.0.0.1, toRealPath), and verifies live Rider protocol conformance", async () => {
    const jbDir = join(ROOT, "ide-bridge", "jetbrains");
    const pluginXmlPath = join(jbDir, "src", "main", "resources", "META-INF", "plugin.xml");
    const ktDir = join(jbDir, "src", "main", "kotlin", "app", "astranavi", "idebridge");

    // 1. Real XML validation via python3 xml.etree.ElementTree
    const xmlSummary = execFileSync(
      "python3",
      [
        "-c",
        [
          "import json, sys, xml.etree.ElementTree as ET",
          "root = ET.parse(sys.argv[1]).getroot()",
          "deps = [e.text.strip() for e in root.findall('depends')]",
          "ext = root.find('extensions')",
          "startup = [e.attrib.get('implementation') for e in ext.findall('postStartupActivity')]",
          "services = [e.attrib.get('serviceImplementation') for e in ext.findall('projectService')]",
          "print(json.dumps({'tag': root.tag, 'id': root.findtext('id'), 'deps': deps, 'startup': startup, 'services': services}))",
        ].join("; "),
        pluginXmlPath,
      ],
      { encoding: "utf8" },
    );
    const parsedXml = JSON.parse(xmlSummary) as {
      tag: string;
      id: string;
      deps: string[];
      startup: string[];
      services: string[];
    };
    expect(parsedXml.tag).toBe("idea-plugin");
    expect(parsedXml.id).toBe("app.astranavi.idebridge");
    // Strictly platform-only (ZERO Rider C# / ReSharper module dependency!)
    expect(parsedXml.deps).toEqual(["com.intellij.modules.platform"]);
    expect(parsedXml.startup).toEqual(["app.astranavi.idebridge.AstraIdeBridgeStartupActivity"]);
    expect(parsedXml.services).toEqual(["app.astranavi.idebridge.AstraIdeBridgeService"]);

    // 2. Zero C# / ReSharper DLL files anywhere under ide-bridge/jetbrains/
    const walkFiles = (dir: string): string[] => {
      const acc: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) acc.push(...walkFiles(full));
        else acc.push(full);
      }
      return acc;
    };
    const allJbFiles = walkFiles(jbDir);
    const forbiddenCSharp = allJbFiles.filter((p) => /\.(?:cs|csproj|dll|sln)$/i.test(p));
    expect(forbiddenCSharp).toEqual([]);

    // 3. Static Kotlin security & API invariants
    const discoveryKt = readFileSync(join(ktDir, "DiscoveryWatcher.kt"), "utf8");
    expect(discoveryKt).toContain("WatchService");
    expect(discoveryKt).toContain('LOOPBACK_HOST = "127.0.0.1"');
    expect(discoveryKt).toContain("validateLoopbackWebSocketUri");
    expect(discoveryKt).toContain("token=[REDACTED]");

    const diagKt = readFileSync(join(ktDir, "DiagnosticsCollector.kt"), "utf8");
    expect(diagKt).toContain("DocumentMarkupModel.forDocument(document, project, false)");
    expect(diagKt).toContain("MarkupModelEx");
    expect(diagKt).toContain("HighlightInfo.fromRangeHighlighter(highlighter)");
    expect(diagKt).toContain("MAX_DIAGNOSTICS_PER_FILE = 200");

    const navKt = readFileSync(join(ktDir, "CursorAndNavigation.kt"), "utf8");
    expect(navKt).toContain(".toRealPath()");
    expect(navKt).toContain("hasDotDotSegment");
    expect(navKt).toContain("FileEditorManager.getInstance(project)");
    expect(navKt).toContain("LanguageStructureViewBuilder");
    expect(navKt).toContain("TreeBasedStructureViewBuilder");
    expect(navKt).toContain("as? TreeBasedStructureViewBuilder");
    expect(navKt).toContain("Disposer.dispose(model)");

    const clientKt = readFileSync(join(ktDir, "IdeBridgeClient.kt"), "utf8");
    expect(clientKt).toContain("java.net.http.HttpClient");
    expect(clientKt).toContain("java.net.http.WebSocket");
    expect(clientKt).toContain('"Authorization", "Bearer ${discovered.token}"');
    expect(clientKt).toContain("INITIAL_BACKOFF_MS");
    expect(clientKt).toContain("sendChain");
    expect(clientKt).toContain("enqueueSend");

    const serviceKt = readFileSync(join(ktDir, "AstraIdeBridgeService.kt"), "utf8");
    expect(serviceKt).toContain('"jetbrains-rider"');
    expect(serviceKt).toContain("ApplicationInfo.getInstance()");

    // 4. Live JetBrains Rider JSON-RPC 2.0 wire protocol conformance against real IdeBridgeServer
    const root = await makeTempDir("astra-p6-jb-live-");
    const wsDir = join(root, "ResonantHorizon");
    const cppFile = join(wsDir, "Source", "ResonantHorizon", "Player.cpp");
    await mkdir(join(wsDir, "Source", "ResonantHorizon"), { recursive: true });
    await writeFile(cppFile, "void APlayer::Tick() {}\n", "utf8");

    const bridge = new IdeBridgeServer({
      port: 0,
      stateFilePath: null,
      allowedWorkspaces: [wsDir],
    });
    const state = await bridge.start();
    cleanups.push(() => bridge.stop());

    let welcomed = false;
    const riderDiagnostics = [
      {
        file: cppFile,
        uri: `file://${cppFile}`,
        line: 1,
        column: 15,
        endLine: 1,
        endColumn: 21,
        severity: "error",
        message: "ReSharper C++: Missing override specifier on APlayer::Tick",
        source: "jetbrains-inspection",
        code: "CppVirtualFunctionWithoutOverride",
      },
    ];
    const riderCursor = {
      file: cppFile,
      uri: `file://${cppFile}`,
      languageId: "cpp",
      line: 1,
      column: 15,
      lineText: "void APlayer::Tick() {}",
      selection: "Tick",
      word: "Tick",
      symbol: {
        name: "Tick",
        kind: "method",
        containerName: "APlayer",
        range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 23 },
      },
      active: true,
    };

    const riderClient = await connectTestWsClient(state.port, state.token, (msg) => {
      const method = typeof msg["method"] === "string" ? msg["method"] : "";
      const id = typeof msg["id"] === "string" ? msg["id"] : null;
      const params = (msg["params"] as Record<string, unknown> | undefined) ?? {};
      if (method === "bridge/welcome") {
        welcomed = true;
        riderClient.sendJson({
          jsonrpc: "2.0",
          method: "ide/diagnosticsChanged",
          params: { fullSync: true, diagnostics: riderDiagnostics },
        });
        riderClient.sendJson({
          jsonrpc: "2.0",
          method: "ide/cursorChanged",
          params: { cursor: riderCursor },
        });
        return;
      }
      if (!id) return;
      if (method === "ide/getDiagnostics") {
        riderClient.sendJson({ jsonrpc: "2.0", id, result: { diagnostics: riderDiagnostics } });
      } else if (method === "ide/getCursorContext") {
        riderClient.sendJson({ jsonrpc: "2.0", id, result: { cursor: riderCursor } });
      } else if (method === "ide/openLocation") {
        riderClient.sendJson({
          jsonrpc: "2.0",
          id,
          result: {
            ok: true,
            file: params["file"],
            line: params["line"],
            column: params["column"] ?? 1,
          },
        });
      }
    });

    riderClient.sendJson({
      jsonrpc: "2.0",
      method: "ide/hello",
      params: {
        clientId: "jetbrains-rider-test",
        ide: "jetbrains-rider",
        clientName: "jetbrains-rider",
        ideDisplayName: "JetBrains Rider",
        ideVersion: "2024.3.2",
        extensionVersion: "0.1.0",
        protocolVersion: 1,
        workspaces: [wsDir],
        capabilities: ["diagnostics", "cursorContext", "openLocation"],
      },
    });

    await vi.waitFor(() => expect(welcomed).toBe(true));
    await vi.waitFor(() => expect(bridge.getContext({ workspace: wsDir }).diagnostics).toHaveLength(1));

    const ctx = bridge.getContext({ workspace: wsDir });
    expect(ctx.clients[0]?.ide).toBe("jetbrains-rider");
    expect(ctx.diagnostics[0]?.code).toBe("CppVirtualFunctionWithoutOverride");
    expect(ctx.cursor?.symbol?.name).toBe("Tick");

    const openRes = await bridge.openLocation({
      workspace: wsDir,
      file: cppFile,
      line: 1,
      column: 15,
    });
    expect(openRes).toMatchObject({ ok: true, file: cppFile, line: 1, column: 15, source: "ide" });
  });

  it("enforces fail-closed VS Code Remote-SSH & WSL remoteWorkspaceMap (mapped allowed; unmapped, .., and symlink escape rejected) and compiles ide-bridge/vscode", async () => {
    const root = await makeTempDir("astra-p6-remote-");
    const sshLocal = join(root, "ssh-mirror");
    const wslLocal = join(root, "wsl-mirror");
    const outsideDir = join(root, "outside");
    await mkdir(join(sshLocal, "src"), { recursive: true });
    await mkdir(join(wslLocal, "src"), { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const sshFile = join(sshLocal, "src", "server.ts");
    const wslFile = join(wslLocal, "src", "wslApp.ts");
    const outsideSecret = join(outsideDir, "secret.env");
    const escapeSymlink = join(sshLocal, "src", "leak.ts");

    await writeFile(sshFile, "export const sshReady = true;\n", "utf8");
    await writeFile(wslFile, "export const wslReady = true;\n", "utf8");
    await writeFile(outsideSecret, "SECRET=1\n", "utf8");
    await symlink(outsideSecret, escapeSymlink);

    const mappings: RemoteWorkspaceMapping[] = [
      { remoteAuthority: "ssh-remote+devbox", remoteRoot: "/home/dev/project", localRoot: sshLocal },
      { remoteAuthority: "wsl+Ubuntu", remoteRoot: "/home/ubuntu/app", localRoot: wslLocal },
    ];

    const sshUri = "vscode-remote://ssh-remote+devbox/home/dev/project/src/server.ts";
    const sshEncodedUri = "vscode-remote://ssh-remote%2Bdevbox/home/dev/project/src/server.ts";
    const wslUri = "vscode-remote://wsl+Ubuntu/home/ubuntu/app/src/wslApp.ts";
    const wslEncodedUri = "vscode-remote://wsl%2BUbuntu/home/ubuntu/app/src/wslApp.ts";

    // 1. Default empty map [] -> strictly fail-closed!
    expect(mapRemoteWorkspaceUri(sshUri, [])).toBeUndefined();
    expect(mapRemoteWorkspaceUri(wslUri, [])).toBeUndefined();
    expect(vscodeMapRemoteUri(sshUri, [])).toBeUndefined();
    expect(vscodeMapRemoteUri(wslUri, [])).toBeUndefined();

    // 2. Mapped SSH & WSL URIs resolve cleanly to canonical local paths intersected with allowedWorkspaces
    expect(mapRemoteWorkspaceUri(sshUri, mappings, [sshLocal, wslLocal])).toBe(sshFile);
    expect(mapRemoteWorkspaceUri(sshEncodedUri, mappings, [sshLocal, wslLocal])).toBe(sshFile);
    expect(mapRemoteWorkspaceUri(wslUri, mappings, [sshLocal, wslLocal])).toBe(wslFile);
    expect(mapRemoteWorkspaceUri(wslEncodedUri, mappings, [sshLocal, wslLocal])).toBe(wslFile);
    expect(vscodeMapRemoteUri(sshUri, mappings, [sshLocal])).toBe(sshFile);
    expect(vscodeMapRemoteUri(wslUri, mappings, [wslLocal])).toBe(wslFile);
    expect(mapLocalPathToRemoteUri(sshFile, mappings)).toBe(sshUri);
    expect(vscodeMapLocalToRemote(wslFile, mappings, "wsl+Ubuntu")).toBe(wslUri);
    expect(
      resolveVscodeUriToLocalPath(
        { scheme: "vscode-remote", fsPath: "/home/dev/project/src/server.ts", toString: () => sshUri },
        mappings,
      ),
    ).toBe(sshFile);

    // 3. Rejections: unmapped authority, outside allowedWorkspaces, .. traversal, sibling prefix, bare /, symlink escape!
    expect(
      mapRemoteWorkspaceUri("vscode-remote://ssh-remote+evil/home/dev/project/src/server.ts", mappings, [sshLocal]),
    ).toBeUndefined();
    expect(
      mapRemoteWorkspaceUri("vscode-remote://wsl+Kali/home/ubuntu/app/src/wslApp.ts", mappings, [wslLocal]),
    ).toBeUndefined();
    // Mapped in remoteWorkspaceMap, but NOT inside allowedWorkspaces -> rejected!
    expect(mapRemoteWorkspaceUri(wslUri, mappings, [sshLocal])).toBeUndefined();
    // Raw & percent-encoded `..` traversals -> rejected!
    expect(
      mapRemoteWorkspaceUri("vscode-remote://ssh-remote+devbox/home/dev/project/../outside/secret.env", mappings, [root]),
    ).toBeUndefined();
    expect(
      mapRemoteWorkspaceUri("vscode-remote://ssh-remote+devbox/home/dev/project/%2e%2e/outside/secret.env", mappings, [root]),
    ).toBeUndefined();
    // Sibling prefix spoof (`/home/dev/project-evil`) -> rejected!
    expect(
      mapRemoteWorkspaceUri("vscode-remote://ssh-remote+devbox/home/dev/project-evil/a.ts", mappings, [root]),
    ).toBeUndefined();
    // Symlink inside localRoot pointing outside localRoot -> rejected!
    expect(
      mapRemoteWorkspaceUri("vscode-remote://ssh-remote+devbox/home/dev/project/src/leak.ts", mappings, [root]),
    ).toBeUndefined();
    expect(
      vscodeMapRemoteUri("vscode-remote://ssh-remote+devbox/home/dev/project/src/leak.ts", mappings, [root]),
    ).toBeUndefined();
    // Bare `/` remoteRoot is refused
    expect(
      mapRemoteWorkspaceUri(
        "vscode-remote://ssh-remote+devbox/etc/passwd",
        [{ remoteAuthority: "ssh-remote+devbox", remoteRoot: "/", localRoot: sshLocal }],
        [sshLocal],
      ),
    ).toBeUndefined();

    // 4. Live IdeBridgeServer end-to-end Remote-SSH + WSL round-trip
    const bridge = new IdeBridgeServer({
      port: 0,
      stateFilePath: null,
      allowedWorkspaces: [sshLocal, wslLocal],
      remoteWorkspaceMap: mappings,
    });
    const state = await bridge.start();
    cleanups.push(() => bridge.stop());

    let welcomed = false;
    const remoteClient = await connectTestWsClient(state.port, state.token, (msg) => {
      const method = typeof msg["method"] === "string" ? msg["method"] : "";
      const id = typeof msg["id"] === "string" ? msg["id"] : null;
      const params = (msg["params"] as Record<string, unknown> | undefined) ?? {};
      if (method === "bridge/welcome") {
        welcomed = true;
        remoteClient.sendJson({
          jsonrpc: "2.0",
          method: "ide/diagnosticsChanged",
          params: {
            fullSync: true,
            diagnostics: [
              {
                file: sshUri,
                uri: sshUri,
                line: 1,
                column: 1,
                endLine: 1,
                endColumn: 10,
                severity: "error",
                message: "SSH TS error",
                source: "ts",
              },
              {
                file: "vscode-remote://ssh-remote+unmapped/home/dev/secret.ts",
                line: 1,
                column: 1,
                severity: "error",
                message: "MUST_BE_DROPPED",
              },
            ],
          },
        });
        remoteClient.sendJson({
          jsonrpc: "2.0",
          method: "ide/cursorChanged",
          params: {
            cursor: {
              file: wslUri,
              uri: wslUri,
              languageId: "typescript",
              line: 1,
              column: 8,
              lineText: "export const wslReady = true;",
              selection: "",
              symbol: null,
            },
          },
        });
        return;
      }
      if (!id) return;
      if (method === "ide/openLocation") {
        remoteClient.sendJson({
          jsonrpc: "2.0",
          id,
          result: {
            ok: true,
            file: sshUri,
            line: params["line"],
            column: params["column"] ?? 1,
          },
        });
      } else if (method === "ide/getDiagnostics") {
        remoteClient.sendJson({
          jsonrpc: "2.0",
          id,
          result: {
            diagnostics: [
              { file: sshUri, line: 1, column: 1, severity: "error", message: "SSH TS error" },
            ],
          },
        });
      } else if (method === "ide/getCursorContext") {
        remoteClient.sendJson({
          jsonrpc: "2.0",
          id,
          result: {
            cursor: {
              file: wslUri,
              languageId: "typescript",
              line: 1,
              column: 8,
              lineText: "export const wslReady = true;",
              selection: "",
              symbol: null,
            },
          },
        });
      }
    });

    remoteClient.sendJson({
      jsonrpc: "2.0",
      method: "ide/hello",
      params: {
        clientId: "vscode-remote-test",
        ide: "vscode",
        protocolVersion: 1,
        workspaces: [
          "vscode-remote://ssh-remote+devbox/home/dev/project",
          "vscode-remote://wsl+Ubuntu/home/ubuntu/app",
          "vscode-remote://ssh-remote+unmapped/home/evil",
        ],
        capabilities: ["diagnostics", "cursorContext", "openLocation"],
      },
    });

    await vi.waitFor(() => expect(welcomed).toBe(true));
    await vi.waitFor(() => expect(bridge.getContext().diagnostics).toHaveLength(1));

    expect(bridge.listWorkspaces().sort()).toEqual([sshLocal, wslLocal].sort());
    const diagRes = await bridge.getDiagnostics({
      workspace: "vscode-remote://ssh-remote+devbox/home/dev/project",
    });
    expect(diagRes.ok).toBe(true);
    expect(diagRes.diagnostics).toHaveLength(1);
    expect(diagRes.diagnostics[0]?.file).toBe(sshFile);

    const curRes = await bridge.getCursorContext({
      workspace: "vscode-remote://wsl+Ubuntu/home/ubuntu/app",
    });
    expect(curRes.ok).toBe(true);
    expect(curRes.cursor?.file).toBe(wslFile);

    const navRes = await bridge.openLocation({
      workspace: "vscode-remote://ssh-remote+devbox/home/dev/project",
      file: sshUri,
      line: 1,
      column: 5,
    });
    expect(navRes).toMatchObject({ ok: true, file: sshFile, line: 1, column: 5 });

    // Unmapped authority & symlink escape MUST fail closed on IdeBridgeServer
    await expect(
      bridge.openLocation({
        file: "vscode-remote://ssh-remote+evil/home/dev/project/src/server.ts",
        line: 1,
      }),
    ).rejects.toThrow(/Refused unmapped or unsafe remote/i);
    await expect(
      bridge.openLocation({
        file: "vscode-remote://ssh-remote+devbox/home/dev/project/src/leak.ts",
        line: 1,
      }),
    ).rejects.toThrow(/Refused unmapped or unsafe remote/i);

    // 5. Verify ide-bridge/vscode compiles cleanly with tsc --noEmit
    const tscBin = join(ROOT, "node_modules", ".bin", process.platform === "win32" ? "tsc.cmd" : "tsc");
    expect(existsSync(tscBin)).toBe(true);
    execFileSync(tscBin, ["--noEmit", "-p", join(ROOT, "ide-bridge", "vscode", "tsconfig.json")], {
      cwd: ROOT,
      stdio: "pipe",
    });
  });

  it("streams > 25 s AsyncLongBuildTracker builds (Unreal/CMake/CTest/Gradle/Maven) to Phone/Watch MissionInboxStore with secret scrubbing, auto jump-to-error, handsOff cancelAll, and bounded memory", async () => {
    const root = await makeTempDir("astra-p6-longbuild-");
    const wsDir = join(root, "ResonantHorizon");
    const srcDir = join(wsDir, "Source", "ResonantHorizon");
    await mkdir(srcDir, { recursive: true });
    const playerCpp = join(srcDir, "Player.cpp");
    await writeFile(playerCpp, "// Player.cpp\n", "utf8");

    let clockMs = 1_700_000_000_000;
    const inboxFile = join(root, "mission-inbox.json");
    const inbox = new MissionInboxStore({ file: inboxFile, now: () => new Date(clockMs) });
    const updates: LongBuildCompanionUpdate[] = [];
    const openCalls: IdeOpenLocationQuery[] = [];
    const fakeBridge = {
      openLocation: async (q: IdeOpenLocationQuery): Promise<IdeOpenLocationResponse> => {
        openCalls.push(q);
        return { ok: true, file: q.file, line: q.line, column: q.column ?? 1, source: "ide" };
      },
    };

    const tracker = new AsyncLongBuildTracker({
      now: () => clockMs,
      ideBridge: fakeBridge,
      onCompanionProgress: (u) => {
        updates.push(u);
      },
    });

    // 1. Long Unreal build (> 25 s / > 30 s sandbox ceiling) with secret scrubbed & 2 errors
    const secretCanary = "sk-proj-ASTRALONGBUILDSECRET1234567890ABCDEF";
    tracker.startBuild({
      buildId: "ue-long-1",
      tool: "unreal",
      projectName: "ResonantHorizon",
      workspace: wsDir,
    });

    clockMs += 18_000;
    tracker.ingestOutputLine("ue-long-1", "[21/50] Compile [x64] Player.cpp");
    tracker.ingestOutputLine(
      "ue-long-1",
      `${playerCpp}:118:9: error: use of undeclared identifier 'MaxShield' (token=${secretCanary})`,
    );
    const midUpdate = tracker.ingestOutputLine(
      "ue-long-1",
      `${playerCpp}:124:3: error: expected ';' after expression`,
    );
    expect(midUpdate).not.toBeNull();
    expect(midUpdate?.progressPct).toBe(42);
    expect(midUpdate?.errorCount).toBe(2);
    expect(midUpdate?.cardTitle).toBe("Unreal Build: 42% (2 errors — Player.cpp:118)");
    expect(midUpdate?.firstError?.message).not.toContain(secretCanary);
    expect(midUpdate?.cardSummary).not.toContain(secretCanary);

    // Advance past 30 s PluginSandbox ceiling (total 42 s) and emit red terminal line
    clockMs += 24_000;
    const failUpdate = tracker.ingestOutputLine("ue-long-1", "Result: Failed (OtherCompilationError)");
    expect(failUpdate).not.toBeNull();
    expect(failUpdate?.status).toBe("failed");
    expect(failUpdate?.elapsedMs).toBe(42_000);
    expect(failUpdate?.jumpToError).toEqual({
      workspace: wsDir,
      file: playerCpp,
      line: 118,
      column: 9,
    });
    expect(openCalls).toHaveLength(1);
    expect(openCalls[0]).toMatchObject({ workspace: wsDir, file: playerCpp, line: 118, column: 9 });

    // Wire directly into MissionInboxStore (Phone/Watch Mission Inbox card)
    if (failUpdate) {
      await inbox.upsertTask({
        taskId: failUpdate.inboxTask.taskId,
        title: failUpdate.inboxTask.title,
        summary: failUpdate.inboxTask.summary,
        status: failUpdate.inboxTask.status,
        progress: failUpdate.inboxTask.progress,
        source: "desktop",
      });
    }
    const snap = inbox.snapshot();
    expect(snap.activeObjective?.taskId).toBe("build:ue-long-1");
    expect(snap.activeObjective?.title).toContain("Player.cpp:118");
    expect(snap.activeObjective?.status).toBe("failed");
    expect(snap.activeObjective?.summary).not.toContain(secretCanary);

    // 2. CMake + Gradle + Maven streaming support
    tracker.startBuild({ buildId: "cmake-1", tool: "cmake", projectName: "CoreLib", workspace: wsDir });
    const cmakeProg = tracker.ingestOutputLine("cmake-1", "[ 60%] Building CXX object engine.cpp.o");
    expect(cmakeProg?.progressPct).toBe(60);
    const cmakeErr = tracker.ingestOutputLine(
      "cmake-1",
      "CMake Error at CMakeLists.txt:42 (target_link_libraries): Missing library Foo",
    );
    expect(cmakeErr?.firstError).toMatchObject({ line: 42, code: "CMAKE" });

    tracker.startBuild({
      buildId: "gradle-1",
      tool: "gradle",
      projectName: "PocketAstra",
      expectedSteps: 4,
    });
    const gradleTask = tracker.ingestOutputLine("gradle-1", "> Task :app:compileKotlin");
    expect(gradleTask?.progressPct).toBe(25);
    const gradleErr = tracker.ingestOutputLine(
      "gradle-1",
      `e: file://${wsDir}/Main.kt:19:5 Unresolved reference: astraClient`,
    );
    expect(gradleErr?.firstError).toMatchObject({ line: 19, column: 5, code: "KOTLIN" });

    tracker.startBuild({ buildId: "mvn-1", tool: "maven", projectName: "BridgeApi" });
    tracker.ingestOutputLine("mvn-1", "[INFO] Building BridgeApi [2/4]");
    const mvnOk = tracker.ingestOutputLine("mvn-1", "[INFO] BUILD SUCCESS");
    expect(mvnOk?.status).toBe("succeeded");
    expect(mvnOk?.progressPct).toBe(100);

    // 3. handsOff cancellation via cancelAll("handsOff")
    const cancelReasons: string[] = [];
    tracker.startBuild({
      buildId: "ctest-active",
      tool: "ctest",
      projectName: "PhysicsSuite",
      onCancel: (reason) => cancelReasons.push(reason),
    });
    tracker.ingestOutputLine("ctest-active", "2/10 Test #2: RigidBody ...........   Passed 0.12 sec");

    const cancelled = tracker.cancelAll("handsOff");
    expect(cancelled.some((u) => u.buildId === "ctest-active" && u.status === "cancelled")).toBe(true);
    expect(cancelReasons).toEqual(["handsOff"]);
    expect(tracker.getBuild("ctest-active")?.status).toBe("cancelled");
    expect(tracker.getBuild("ctest-active")?.cancelReason).toBe("handsOff");

    // 4. Hard memory bounds: <= 8 tracked builds & <= 100 diagnostics/build & zero disk writes from tracker
    const bounded = new AsyncLongBuildTracker({ maxTrackedBuilds: 99, maxDiagnosticsPerBuild: 999 });
    for (let i = 0; i < 12; i += 1) {
      bounded.startBuild({ buildId: `b-${i}`, tool: "unreal", projectName: `Proj-${i}` });
    }
    expect(bounded.listBuilds().length).toBeLessThanOrEqual(MAX_TRACKED_LONG_BUILDS);
    const keptId = bounded.listBuilds()[0]?.buildId ?? "b-11";
    for (let e = 1; e <= 150; e += 1) {
      bounded.ingestOutputLine(keptId, `${playerCpp}:${e}:1: error: boom ${e}`);
    }
    const keptSnap = bounded.getBuild(keptId);
    expect(keptSnap?.errorCount).toBe(150);
    expect(keptSnap?.diagnostics.length).toBe(MAX_DIAGNOSTICS_PER_LONG_BUILD);
    expect(updates.length).toBeGreaterThan(5);

    // 5. Regression: oversized single compiler/linker line (> 200 KB) is bounded <= 8192 chars before regexes
    const hugeTracker = new AsyncLongBuildTracker();
    hugeTracker.startBuild({ buildId: "huge-line", tool: "unreal", projectName: "HugeProj", workspace: wsDir });
    const t0 = Date.now();
    const hugeUpdate = hugeTracker.ingestOutputLine(
      "huge-line",
      `${playerCpp}:99:1: error: ` + "A".repeat(250_000),
    );
    expect(Date.now() - t0).toBeLessThan(250);
    expect(hugeUpdate?.firstError?.line).toBe(99);
    expect(hugeUpdate?.firstError?.message.length).toBeLessThanOrEqual(300);
    expect(MAX_LONG_BUILD_RAW_LINE_CHARS).toBe(8_192);
  });
});
