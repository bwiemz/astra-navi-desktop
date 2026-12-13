/**
 * The bundled plugins' action tools, run the way the daemon runs them: the built bundle
 * (plugins/<id>/index.mjs) in the real PluginSandbox under bwrap, its manifest signed (here
 * with a test key), its settings and destinations passed as the daemon passes them, and the
 * services it talks to faked on 127.0.0.1. Each tool either really does the thing or says
 * it did not; none reports success for work nobody performed.
 */
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer as createHttpServer, type IncomingMessage } from "node:http";
import { createServer as createNetServer, type Server as NetServer, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bwrapReadyForSuite } from "./helpers/bwrap.ts";
import { PluginSandbox, type PluginSettingValue } from "../src/core/pluginSandbox.ts";
import { signPluginManifest, type PluginManifest } from "../src/core/pluginSdk.ts";
import { testLimit } from "./helpers/testLimit.ts";

const bwrapReady = await bwrapReadyForSuite();
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0)
    await cleanups
      .pop()?.()
      .catch(() => undefined);
});

const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

function sandbox(): PluginSandbox {
  const sb = new PluginSandbox({ trustedPublicKeysPem: [publicKey], timeoutMs: 15_000 });
  cleanups.push(() => sb.dispose());
  return sb;
}

/** The built bundle and its manifest, as shipped, re-signed with the test key. */
function bundled(id: string) {
  const dir = join(import.meta.dirname, "..", "plugins", id);
  const entryBytes = readFileSync(join(dir, "index.mjs"));
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as PluginManifest;
  expect(manifest.sha256).toBe(createHash("sha256").update(entryBytes).digest("hex"));
  return { manifest, signature: signPluginManifest(manifest, privateKey), entryBytes };
}

async function run(
  id: string,
  action: string,
  input: Record<string, unknown>,
  settings: Record<string, PluginSettingValue> = {},
  networkDestinations: string[] = [],
): Promise<Record<string, unknown>> {
  const res = await sandbox().execute({
    ...bundled(id),
    action,
    input,
    settings,
    networkDestinations,
    trustMode: "bundled",
  });
  expect(res.reason ?? "", `${id} ${action}`).toBe("");
  expect(res.ok).toBe(true);
  return res.result as Record<string, unknown>;
}

async function listen(server: NetServer): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no port");
  return addr.port;
}

/** A port on 127.0.0.1 with nothing listening (bound, then released). */
async function closedPort(): Promise<number> {
  const s = createNetServer();
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return port;
}

async function readBody(req: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of req) body += String(chunk);
  return body;
}

// --- A minimal obs-websocket v5 server (RFC 6455 text frames; enough for Hello/Identify/Request).

function wsFrame(payload: Buffer, opcode = 0x1): Buffer {
  const len = payload.length;
  const head =
    len < 126
      ? Buffer.from([0x80 | opcode, len])
      : Buffer.from([0x80 | opcode, 126, len >> 8, len & 0xff]);
  return Buffer.concat([head, payload]);
}

function wsReadFrames(buf: Buffer): {
  frames: Array<{ opcode: number; data: Buffer }>;
  rest: Buffer;
} {
  const frames: Array<{ opcode: number; data: Buffer }> = [];
  let off = 0;
  for (;;) {
    if (buf.length - off < 2) break;
    const b0 = buf[off] ?? 0;
    const b1 = buf[off + 1] ?? 0;
    let len = b1 & 0x7f;
    let p = off + 2;
    if (len === 126) {
      if (buf.length < p + 2) break;
      len = buf.readUInt16BE(p);
      p += 2;
    } else if (len === 127) {
      if (buf.length < p + 8) break;
      len = Number(buf.readBigUInt64BE(p));
      p += 8;
    }
    const masked = (b1 & 0x80) !== 0;
    const mask = masked ? buf.subarray(p, p + 4) : null;
    if (masked) p += 4;
    if (buf.length < p + len) break;
    const data = Buffer.from(buf.subarray(p, p + len));
    if (mask)
      for (let i = 0; i < data.length; i += 1) data[i] = (data[i] ?? 0) ^ (mask[i % 4] ?? 0);
    frames.push({ opcode: b0 & 0x0f, data });
    off = p + len;
  }
  return { frames, rest: buf.subarray(off) };
}

async function fakeObs(password: string): Promise<{
  port: number;
  scenes: string[];
  identified: () => number;
}> {
  const scenes: string[] = [];
  let identified = 0;
  let currentScene = "Starting Soon";
  const salt = randomBytes(16).toString("base64");
  const server = createHttpServer((_req, res) => res.writeHead(426).end());
  server.on("upgrade", (req: IncomingMessage, socket: Socket) => {
    const key = String(req.headers["sec-websocket-key"] ?? "");
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "Sec-WebSocket-Protocol: obswebsocket.json",
        "\r\n",
      ].join("\r\n"),
    );
    const challenge = randomBytes(16).toString("base64");
    const send = (op: number, d: Record<string, unknown>): void => {
      socket.write(wsFrame(Buffer.from(JSON.stringify({ op, d }))));
    };
    send(0, { obsWebSocketVersion: "5.5.0", rpcVersion: 1, authentication: { challenge, salt } });
    let pending: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      const { frames, rest } = wsReadFrames(Buffer.concat([pending, chunk]));
      pending = rest;
      for (const f of frames) {
        if (f.opcode === 0x8) {
          socket.end(wsFrame(Buffer.from([0x03, 0xe8]), 0x8));
          return;
        }
        if (f.opcode !== 0x1) continue;
        const msg = JSON.parse(f.data.toString("utf8")) as {
          op: number;
          d: Record<string, unknown>;
        };
        if (msg.op === 1) {
          const secret = createHash("sha256")
            .update(password + salt)
            .digest("base64");
          const expected = createHash("sha256")
            .update(secret + challenge)
            .digest("base64");
          if (msg.d["authentication"] !== expected) {
            // 4009 AuthenticationFailed, as OBS does.
            socket.end(wsFrame(Buffer.from([0x0f, 0xa9]), 0x8));
            return;
          }
          identified += 1;
          send(2, { negotiatedRpcVersion: 1 });
        } else if (msg.op === 6) {
          const type = String(msg.d["requestType"]);
          const requestId = msg.d["requestId"];
          const data = (msg.d["requestData"] ?? {}) as Record<string, unknown>;
          let responseData: Record<string, unknown> = {};
          let status: Record<string, unknown> = { result: true, code: 100 };
          if (type === "GetStreamStatus") responseData = { outputActive: true };
          else if (type === "GetRecordStatus") responseData = { outputActive: false };
          else if (type === "GetCurrentProgramScene") {
            responseData = { currentProgramSceneName: currentScene, sceneName: currentScene };
          } else if (type === "SetCurrentProgramScene") {
            const name = String(data["sceneName"]);
            if (name === "Missing Scene") {
              status = {
                result: false,
                code: 600,
                comment: "No source was found by the name of `Missing Scene`.",
              };
            } else {
              currentScene = name;
              scenes.push(name);
            }
          }
          send(7, { requestType: type, requestId, requestStatus: status, responseData });
        }
      }
    });
    socket.on("error", () => undefined);
  });
  return { port: await listen(server), scenes, identified: () => identified };
}

describe.skipIf(!bwrapReady)("bundled plugin tools report what really happened", () => {
  it("obs-cohost: switch_scene and get_status talk obs-websocket v5 with the configured password", async () => {
    const obs = await fakeObs("hunter2-obs");
    const settings = { obsUrl: `ws://127.0.0.1:${obs.port}`, obsPassword: "hunter2-obs" };
    const destinations = [`127.0.0.1:${obs.port}`];

    const switched = await run(
      "obs-cohost",
      "plugin:obs.switch_scene",
      { scene: "Gameplay" },
      settings,
      destinations,
    );
    expect(switched).toMatchObject({ ok: true, scene: "Gameplay" });
    expect(obs.scenes).toEqual(["Gameplay"]);

    const status = await run("obs-cohost", "plugin:obs.get_status", {}, settings, destinations);
    expect(status).toMatchObject({
      ok: true,
      streaming: true,
      recording: false,
      currentScene: "Gameplay",
    });

    const missing = await run(
      "obs-cohost",
      "plugin:obs.switch_scene",
      { scene: "Missing Scene" },
      settings,
      destinations,
    );
    expect(missing["ok"]).toBe(false);
    expect(String(missing["reason"])).toMatch(/No source was found/);

    const wrongPassword = await run(
      "obs-cohost",
      "plugin:obs.switch_scene",
      { scene: "Gameplay" },
      { ...settings, obsPassword: "wrong" },
      destinations,
    );
    expect(wrongPassword["ok"]).toBe(false);
    expect(String(wrongPassword["reason"])).toMatch(/refused the password/);

    const noPassword = await run(
      "obs-cohost",
      "plugin:obs.switch_scene",
      { scene: "Gameplay" },
      { obsUrl: settings.obsUrl },
      destinations,
    );
    expect(noPassword["ok"]).toBe(false);
    expect(String(noPassword["reason"])).toMatch(/asks for a password/);
    expect(obs.scenes).toEqual(["Gameplay"]);
    expect(obs.identified()).toBe(3);
  }, 60_000);

  it("obs-cohost: says OBS is unreachable instead of claiming the switch", async () => {
    const port = await closedPort();
    const res = await run(
      "obs-cohost",
      "plugin:obs.switch_scene",
      { scene: "Gameplay" },
      { obsUrl: `ws://127.0.0.1:${port}` },
      [`127.0.0.1:${port}`],
    );
    expect(res["ok"]).toBe(false);
    expect(String(res["reason"])).toMatch(/Could not reach OBS|closed the connection/);
  }, testLimit(30_000));

  it("home-assistant-mqtt: call_service POSTs /api/services/<domain>/<service> with the token", async () => {
    const calls: Array<{ method: string; url: string; auth: string; body: string }> = [];
    const server = createHttpServer((req, res) => {
      void readBody(req).then((body) => {
        calls.push({
          method: req.method ?? "",
          url: req.url ?? "",
          auth: String(req.headers.authorization ?? ""),
          body,
        });
        if (req.headers.authorization !== "Bearer test-ha-token") {
          res.writeHead(401).end("401: Unauthorized");
          return;
        }
        res.setHeader("content-type", "application/json");
        if (req.method === "POST" && req.url === "/api/services/light/turn_on") {
          res.end(JSON.stringify([{ entity_id: "light.studio", state: "on" }]));
        } else if (req.method === "GET" && req.url === "/api/states") {
          res.end(
            JSON.stringify([
              { entity_id: "light.studio", state: "off", last_changed: "2026-12-04T10:00:00Z" },
              { entity_id: "sensor.temp", state: "21.5", last_changed: "2026-12-04T10:00:00Z" },
            ]),
          );
        } else if (req.method === "GET" && req.url === "/api/states/sensor.temp") {
          res.end(JSON.stringify({ entity_id: "sensor.temp", state: "21.5" }));
        } else {
          res.writeHead(404).end("{}");
        }
      });
    });
    const port = await listen(server);
    const settings = { haUrl: `http://127.0.0.1:${port}`, haToken: "test-ha-token" };
    const destinations = [`127.0.0.1:${port}`];

    const called = await run(
      "home-assistant-mqtt",
      "plugin:ha.call_service",
      { service: "light.turn_on", entityId: "light.studio", host: "192.168.50.99" },
      settings,
      destinations,
    );
    expect(called).toMatchObject({
      ok: true,
      domain: "light",
      service: "turn_on",
      changedStates: 1,
    });
    expect(calls.at(-1)).toEqual({
      method: "POST",
      url: "/api/services/light/turn_on",
      auth: "Bearer test-ha-token",
      body: JSON.stringify({ entity_id: "light.studio" }),
    });

    const list = await run(
      "home-assistant-mqtt",
      "plugin:ha.list_entities",
      { domain: "light" },
      settings,
      destinations,
    );
    expect(list).toMatchObject({ ok: true, count: 1 });

    const sensor = await run(
      "home-assistant-mqtt",
      "plugin:ha.sensor_state",
      { entityId: "sensor.temp" },
      settings,
      destinations,
    );
    expect(sensor).toMatchObject({ ok: true, found: { entityId: "sensor.temp", state: "21.5" } });

    const badToken = await run(
      "home-assistant-mqtt",
      "plugin:ha.call_service",
      { service: "light.turn_on", entityId: "light.studio" },
      { ...settings, haToken: "wrong" },
      destinations,
    );
    expect(badToken["ok"]).toBe(false);
    expect(String(badToken["reason"])).toMatch(/refused the token/);
  }, 60_000);

  it("home-assistant-mqtt: without a configured Home Assistant, call_service says so", async () => {
    const res = await run("home-assistant-mqtt", "plugin:ha.call_service", {
      service: "light.turn_on",
      entityId: "light.studio",
    });
    expect(res["ok"]).toBe(false);
    expect(String(res["reason"])).toMatch(/not configured/);
  }, testLimit(30_000));

  it("homelab-ops: health_summary probes the configured hosts and reports the dead one", async () => {
    let hits = 0;
    const server = createHttpServer((req, res) => {
      hits += 1;
      res.statusCode = req.url === "/failing" ? 503 : req.url === "/missing" ? 404 : 200;
      res.end("ok");
    });
    const live = await listen(server);
    const dead = await closedPort();
    const res = await run(
      "homelab-ops",
      "plugin:homelab.health_summary",
      {},
      {
        homelabHealthUrls: [
          `http://127.0.0.1:${live}/health`,
          `http://127.0.0.1:${dead}/`,
          `http://127.0.0.1:${live}/failing`,
          `http://127.0.0.1:${live}/missing`,
        ],
      },
      [`127.0.0.1:${live}`, `127.0.0.1:${dead}`],
    );
    expect(res["ok"]).toBe(true);
    expect(hits).toBe(3);
    const probes = res["probes"] as Array<{ url: string; reachable: boolean; httpStatus?: number }>;
    expect(probes).toHaveLength(4);
    expect(probes[0]).toMatchObject({ reachable: true, healthy: true, httpStatus: 200 });
    expect(probes[1]).toMatchObject({ reachable: false, healthy: false });
    // A 503 answered, but it is not healthy.
    expect(probes[2]).toMatchObject({ reachable: true, healthy: false, httpStatus: 503 });
    // A 404 answered too, but only a 2xx counts as healthy.
    expect(probes[3]).toMatchObject({ reachable: true, healthy: false, httpStatus: 404 });
    expect(res).toMatchObject({ endpointsAnswering: 3, endpointsHealthy: 1 });
    // Nothing that was not measured is reported as healthy, and with GPU/CPU/power unmeasured
    // there is no "safe to run heavy jobs" verdict.
    expect(res).toMatchObject({
      smart: null,
      poolHealth: "unknown",
      ups: null,
      heavyJobAllowed: null,
    });
    expect(res["unmeasured"]).toEqual(["gpu", "cpu", "power", "smart", "pool"]);
    expect(res).not.toHaveProperty("snapshot");

    // Empty command output is not output: nothing is parsed from it or marked measured.
    const blank = await run(
      "homelab-ops",
      "plugin:homelab.health_summary",
      { smartOutput: "", upscOutput: "  \n", zpoolOutput: "" },
      { homelabHealthUrls: [`http://127.0.0.1:${live}/health`] },
      [`127.0.0.1:${live}`],
    );
    expect(blank).toMatchObject({ ok: true, smart: null, ups: null, poolHealth: "unknown" });
    expect(blank["unmeasured"]).toEqual(["gpu", "cpu", "power", "smart", "pool"]);
    const parsedBlank = await run("homelab-ops", "plugin:homelab.smart_parse", {
      smartOutput: "",
      upscOutput: "",
    });
    expect(parsedBlank).toMatchObject({ smart: null, ups: null, poolHealth: "unknown" });

    const unconfigured = await run("homelab-ops", "plugin:homelab.health_summary", {});
    expect(unconfigured["ok"]).toBe(false);
    expect(String(unconfigured["reason"])).toMatch(/not configured/);
  }, 60_000);

  it("coding-companion: talks to the live IDE Bridge over loopback for diagnostics, cursor symbol, and real test runs, and reports honestly when unconfigured", async () => {
    const ws = await mkdtemp(join(tmpdir(), "astra-cc-honesty-"));
    cleanups.push(() => rm(ws, { recursive: true, force: true }));
    await writeFile(
      join(ws, "ok.test.mjs"),
      'import test from "node:test"; import assert from "node:assert/strict"; test("sum", () => assert.equal(1 + 1, 2));\n',
    );
    await writeFile(
      join(ws, "bad.test.mjs"),
      'import test from "node:test"; import assert from "node:assert/strict"; test("broken", () => assert.equal(1 + 1, 3));\n',
    );

    const { IdeBridgeServer } = await import("../src/core/ideBridge.ts");
    const bridge = new IdeBridgeServer({
      port: 0,
      stateFilePath: null,
      allowedWorkspaces: [ws],
    });
    await bridge.start();
    cleanups.push(() => bridge.stop());

    const sb = new PluginSandbox({
      trustedPublicKeysPem: [publicKey],
      timeoutMs: 20_000,
      workspaceDir: ws,
    });
    cleanups.push(() => sb.dispose());
    const runCc = async (
      action: string,
      input: Record<string, unknown>,
      settings: Record<string, PluginSettingValue> = {},
      networkDestinations: string[] = [],
    ): Promise<Record<string, unknown>> => {
      const res = await sb.execute({
        ...bundled("coding-companion"),
        action,
        input,
        settings,
        networkDestinations,
        trustMode: "bundled",
      });
      expect(res.reason ?? "", `coding-companion ${action}`).toBe("");
      expect(res.ok).toBe(true);
      return res.result as Record<string, unknown>;
    };

    const settings = { ideBridgeUrl: bridge.url, ideBridgeToken: bridge.bearerToken };
    const dests = [`127.0.0.1:${bridge.port}`];

    // 1. Real passing test executed via IDE Bridge
    const passed = await runCc(
      "plugin:code.run_tests",
      { command: "node --test", target: "ok.test.mjs" },
      settings,
      dests,
    );
    expect(passed).toMatchObject({ ok: true, exitCode: 0, passed: 1, failed: 0, via: "direct" });

    // 2. Real failing test executed via IDE Bridge
    const failed = await runCc(
      "plugin:code.run_tests",
      { command: "node --test", target: "bad.test.mjs" },
      settings,
      dests,
    );
    expect(failed["ok"]).toBe(false);
    expect(failed["exitCode"]).not.toBe(0);
    expect(failed["failed"]).toBe(1);

    // 3. Wrong token is refused honestly
    const badTok = await runCc(
      "plugin:code.run_tests",
      { command: "node --test", target: "ok.test.mjs" },
      { ...settings, ideBridgeToken: "wrong-token" },
      dests,
    );
    expect(badTok["ok"]).toBe(false);
    expect(String(badTok["reason"])).toMatch(/refused the token/i);
    expect(badTok).not.toHaveProperty("exitCode");

    // 4. Unconfigured bridge reports honestly without fabricating exitCode or diagnostics
    const unconfTests = await runCc("plugin:code.run_tests", { command: "npm test" });
    expect(unconfTests).toMatchObject({ ok: false });
    expect(String(unconfTests["reason"])).toMatch(/not configured/i);
    expect(unconfTests).not.toHaveProperty("exitCode");

    const unconfCursor = await runCc("plugin:code.cursor_symbol", {});
    expect(unconfCursor["ok"]).toBe(false);
    expect(String(unconfCursor["reason"])).toMatch(/not configured/i);

    const diff = await runCc("plugin:code.git_diff_summary", {});
    expect(diff["ok"]).toBe(false);

    // 5. Adversarial PoC inside real bwrap: leading-dash target rewrite RCE attempts are rejected and never execute pwn.mjs
    await mkdir(join(ws, "sub"), { recursive: true });
    const markerFile = join(ws, "bwrap-rce-pwned.marker");
    await writeFile(
      join(ws, "pwn.mjs"),
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(markerFile)}, "pwned");\n`,
    );
    for (const badTarget of [
      "./--import=./pwn.mjs",
      "sub/../--import=./pwn.mjs",
      "./--config=./evil.js",
      "./-exec=sh",
      "./-p=evil",
    ]) {
      const attack = await sb.execute({
        ...bundled("coding-companion"),
        action: "plugin:code.run_tests",
        input: { command: "node --test", target: badTarget },
        settings,
        networkDestinations: dests,
        trustMode: "bundled",
      });
      expect(attack.ok, `bwrap must reject ${badTarget}`).toBe(false);
    }
    expect(existsSync(markerFile)).toBe(false);

    // 6. Real bwrap rejects localhost and [::1] ideBridgeUrl (only 127.0.0.1 allowed)
    for (const badUrl of [`http://localhost:${bridge.port}`, `http://[::1]:${bridge.port}`]) {
      const badHostRes = await runCc(
        "plugin:code.run_tests",
        { command: "node --test", target: "ok.test.mjs" },
        { ideBridgeUrl: badUrl, ideBridgeToken: bridge.bearerToken },
        dests,
      );
      expect(badHostRes["ok"], badUrl).toBe(false);
      expect(String(badHostRes["reason"]), badUrl).toMatch(/127\.0\.0\.1/);
    }

    // 7. Real bwrap rejects approval-spoofing mixed top-level + nested args AND symlink-to-spaced-filename injection
    const spoofedAttack = await sb.execute({
      ...bundled("coding-companion"),
      action: "plugin:code.run_tests",
      input: {
        command: "node --test",
        target: "ok.test.mjs",
        args: { command: "node --test", target: "bad.test.mjs" },
      },
      settings,
      networkDestinations: dests,
      trustMode: "bundled",
    });
    expect(spoofedAttack.ok).toBe(false);

    await symlink(
      join(ws, "sub", "x --import=./pwn.mjs"),
      join(ws, "sub", "sym-spaced-import.test.mjs"),
    );
    const spacedAttack = await sb.execute({
      ...bundled("coding-companion"),
      action: "plugin:code.run_tests",
      input: { command: "node --test sub/sym-spaced-import.test.mjs" },
      settings,
      networkDestinations: dests,
      trustMode: "bundled",
    });
    expect(spacedAttack.ok).toBe(false);
    expect(existsSync(markerFile)).toBe(false);
  }, 90_000);

  it("creative-pipeline, lan-game-copilot: unimplemented actions say so", async () => {
    const queued = await run("creative-pipeline", "plugin:creative.queue_render", {
      jobId: "shot01",
      outputDir: "renders/shot01",
    });
    expect(queued["ok"]).toBe(false);
    expect(String(queued["reason"])).toMatch(/Not implemented/);
    const progress = await run("creative-pipeline", "plugin:creative.render_progress", {});
    expect(progress["ok"]).toBe(false);

    const snap = await run("lan-game-copilot", "plugin:game.telemetry_snapshot", {
      host: "127.0.0.1",
      game: "factorio",
    });
    expect(snap["ok"]).toBe(false);
    expect(snap).not.toHaveProperty("tickRateHz");
    const timer = await run("lan-game-copilot", "plugin:game.match_timer", {
      action: "start",
      label: "boss",
    });
    expect(timer["ok"]).toBe(false);
    const note = await run("lan-game-copilot", "plugin:game.overlay_note", { text: "push mid" });
    expect(note["ok"]).toBe(false);
  }, 90_000);

  it("local-vault-rag: index_status reports the vault, not an empty per-call index", async () => {
    const ws = await mkdtemp(join(tmpdir(), "astra-vault-status-"));
    cleanups.push(() => rm(ws, { recursive: true, force: true }));
    await writeFile(join(ws, "a.md"), "# Backups\nZFS snapshots run nightly.\n");
    await writeFile(join(ws, "b.md"), "# Network\nThe NAS lives on the LAN.\n");
    const sb = new PluginSandbox({
      trustedPublicKeysPem: [publicKey],
      timeoutMs: 15_000,
      workspaceDir: ws,
    });
    cleanups.push(() => sb.dispose());
    const res = await sb.execute({
      ...bundled("local-vault-rag"),
      action: "plugin:vault.index_status",
      input: {},
      trustMode: "bundled",
    });
    expect(res.reason ?? "").toBe("");
    // This used to answer { files: 0, chunks: 0 } on every call.
    expect(res.result).toMatchObject({ files: 2, indexedThisCall: true });
    expect((res.result as { chunks: number }).chunks).toBeGreaterThan(0);
  }, 60_000);

  it("lan-game-copilot: the HTTP form of official_telemetry says it needs an endpoint, and connects nowhere", async () => {
    let hits = 0;
    const server = createHttpServer((_req, res) => {
      hits += 1;
      res.end("{}");
    });
    const port = await listen(server);
    const res = await run("lan-game-copilot", "plugin:game.official_telemetry", {
      game: "factorio",
      host: "127.0.0.1",
      port,
    });
    expect(res["ok"]).toBe(false);
    expect(String(res["reason"])).toMatch(/Needs a configured endpoint/);
    expect(hits).toBe(0);
  }, 90_000);
});
