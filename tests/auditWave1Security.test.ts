import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createContext, runInContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConversationArchive } from "../src/core/archive.ts";
import { issueBrainSingleTargetDeclassification } from "../src/core/brain/brainTaintAndGrants.ts";
import type { BrainTurnRuntime } from "../src/core/brain/brainTurnRuntime.ts";
import { CapabilityGrantStore } from "../src/core/capabilityGrants.ts";
import { ConfigSchema } from "../src/core/config.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { EpisodicGraph } from "../src/core/episodic.ts";
import { executeCryptographicErasure } from "../src/core/erasureCascade.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { MissionBoard, planMission } from "../src/core/missionPlan.ts";
import { PeerStateSyncEngine, syncWithLanPeer } from "../src/core/peerSync.ts";
import {
  exportProfileBackup,
  importProfileBackup,
  inspectProfileBackup,
  MAX_ARCHIVE_COMPRESSED_BYTES,
} from "../src/core/profileBackup.ts";
import { AnthropicAdapter, anthropicModelSupportsTemperature } from "../src/core/providers/anthropic.ts";
import { findCloudModelSpec } from "../src/core/providers/catalog.ts";
import { ReminderStore } from "../src/core/reminders.ts";
import { BrowserDomBridge } from "../src/core/semanticBridge.ts";
import { isReadOnlyCommand, mayPrintOutsideText } from "../src/core/shell.ts";
import {
  signRuntimeManifest,
  type UnsignedSignedRuntimeManifest,
} from "../src/core/signedRuntimeManifest.ts";
import { SnapshotUndoManager } from "../src/core/snapshotUndo.ts";
import { StandingOrders } from "../src/core/standingOrders.ts";
import { Station } from "../src/core/station.ts";
import {
  authenticateDevice,
  handleSignInRoute,
  type AuthStreamsHost,
} from "../src/core/station/authAndStreams.ts";
import { handleContinuityGesturePostRoute } from "../src/core/station/handoffAndContinuity.ts";
import { hashOf } from "../src/core/station/httpShared.ts";
import { isXrHighImpactCommand, StationContinuityHub } from "../src/core/stationContinuityWs.ts";
import { HerStore } from "../src/core/store.ts";
import { checkGithubReleaseUpdate, checkSignedRuntimeUpdate } from "../src/core/updateCheck.ts";
import type { Erased } from "../src/core/wordsKept.ts";
import { isXrSafeAmbientAllowlistedCommand } from "../src/core/xrAmbientGestureBus.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { createApprovalPreviewController } from "../src/main/approvalPreviewIpc.ts";
import { testLimit } from "./helpers/testLimit.ts";
import { undoTold } from "./helpers/undoTold.ts";

const ROOT = join(import.meta.dirname, "..");
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeEd25519Pair(): { publicKeyPem: string; privateKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

describe("Wave A #1 & #3: shell read-only hardening", () => {
  it("allows only fixed XDG directory names for xdg-user-dir and blocks injection", () => {
    expect(isReadOnlyCommand("xdg-user-dir")).toBe(true);
    expect(isReadOnlyCommand("xdg-user-dir DOWNLOAD")).toBe(true);
    expect(isReadOnlyCommand("xdg-user-dir DOCUMENTS")).toBe(true);
    expect(isReadOnlyCommand("xdg-user-dir 'A}; echo owned > MARKER; #'")).toBe(false);
    expect(isReadOnlyCommand("xdg-user-dir --help")).toBe(false);
    expect(isReadOnlyCommand("xdg-user-dir OTHER")).toBe(false);
  });

  it("blocks project-loading --version/--help, hostname writes, lspci file writes, and ffprobe schemes", () => {
    for (const cmd of [
      "yarn --version",
      "yarn --help",
      "mvn --version",
      "gradle --version",
      "npm --version",
      "npx --help",
      "direnv --version",
      "nix --version",
      "lspci -F /etc/hosts -O net.cache_name=/tmp/out",
      "lspci -O net.cache_name=/tmp/out",
      "hostname newname",
      "ffprobe -i http://evil.example/a.mp4",
      "ffprobe -i http:evil.example/a.mp4",
      "ffprobe -i concat:a|b",
      "ffprobe -i pipe:0",
      "ffprobe -i file:/etc/passwd",
      "ffprobe -i 'subfile,,start,0,,:pipe:0'",
      "rustc --version",
      "mediainfo https://evil.example/a.mp4",
      "mediainfo http:evil.example/a.mp4",
      "grep -f /etc/passwd foo",
      "wc --files0-from=/etc/passwd",
      "du --files0-from=/tmp/list",
      "uname extra-arg",
      "pwd extra-arg",
      "uptime extra-arg",
      "nproc extra-arg",
    ]) {
      expect(isReadOnlyCommand(cmd), cmd).toBe(false);
    }

    for (const safe of [
      "hostname -f",
      "hostname -I",
      "lspci -nnk",
      "lspci -s 01:00.0 -vv",
      "uname -a",
      "pwd -P",
      "uptime -p",
      "nproc --all",
      "ffmpeg --version",
      "kdenlive --version",
      "ffprobe -v error -show_format clip.mp4",
      "ffprobe -v error -select_streams v:0 -show_entries stream=codec_name:format=duration clip.mp4",
    ]) {
      expect(isReadOnlyCommand(safe), safe).toBe(true);
    }

    expect(mayPrintOutsideText("yarn --version")).toBe(true);
    expect(mayPrintOutsideText("mvn --help")).toBe(true);
    expect(mayPrintOutsideText("ffmpeg --version")).toBe(false);
  });
});

describe("Wave A #2: lazy-loading prevents CLI/early-startup overwrites", () => {
  it("preserves existing reminders, standing orders, and missions without start()/load() first", async () => {
    const dir = await makeTemp("astra-wavea-lazy-");
    const remFile = join(dir, "reminders.json");
    const ordFile = join(dir, "standing-orders.json");
    const misFile = join(dir, "missions.json");

    // Seed Session 1
    const r1 = new ReminderStore(remFile, () => undefined);
    await r1.add("pay rent", new Date(Date.now() + 60 * 60_000));
    await r1.flush();

    const o1 = new StandingOrders(ordFile, {
      read: async () => ({ ok: true, text: "idle" }),
      onNews: () => undefined,
    });
    await o1.add({
      id: "w-111111",
      title: "watch build",
      check: { kind: "command", where: "here", whereName: "this PC", target: "", command: "uptime" },
      tellWhen: "contains",
      value: "done",
      everyMinutes: 5,
      repeat: false,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      baseline: null,
      held: false,
      lastCheckedAt: null,
      paused: false,
    });

    const b1 = new MissionBoard({
      file: misFile,
      judge: async () => ({ decision: "ask", reason: "confirm", sensitive: false }),
      fingerprint: (s) => s.command,
      run: async () => ({ ok: true, output: "ok" }),
      ask: async () => ({ allowed: false, by: { from: "pc" } }),
      tell: () => undefined,
    });
    const m1 = planMission(
      { title: "nightly backup", steps: [{ title: "s1", command: "echo one" }] },
      [],
      new Date(),
    );
    if ("problem" in m1) throw new Error(m1.problem);
    await b1.add(m1.mission);
    await b1.dispose();

    // Session 2: NEVER call start() or load() before add() (mirrors CLI skipBackgroundTimers & desktop 0-5s)
    const r2 = new ReminderStore(remFile, () => undefined);
    await r2.add("call mum", new Date(Date.now() + 120 * 60_000));
    // Desktop 5s timer firing start() AFTER early add() must not clobber either item
    await r2.start();
    r2.stop();
    expect(r2.list().map((r) => r.text).sort()).toEqual(["call mum", "pay rent"]);

    const o2 = new StandingOrders(ordFile, {
      read: async () => ({ ok: true, text: "idle" }),
      onNews: () => undefined,
    });
    await o2.add({
      id: "w-222222",
      title: "watch disk",
      check: { kind: "command", where: "here", whereName: "this PC", target: "", command: "df -h" },
      tellWhen: "contains",
      value: "99%",
      everyMinutes: 5,
      repeat: false,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      baseline: null,
      held: false,
      lastCheckedAt: null,
      paused: false,
    });
    await o2.start();
    o2.dispose();
    expect(o2.list().map((o) => o.title).sort()).toEqual(["watch build", "watch disk"]);

    const b2 = new MissionBoard({
      file: misFile,
      judge: async () => ({ decision: "ask", reason: "confirm", sensitive: false }),
      fingerprint: (s) => s.command,
      run: async () => ({ ok: true, output: "ok" }),
      ask: async () => ({ allowed: false, by: { from: "pc" } }),
      tell: () => undefined,
    });
    const m2 = planMission(
      { title: "morning check", steps: [{ title: "s1", command: "echo two" }] },
      [],
      new Date(),
    );
    if ("problem" in m2) throw new Error(m2.problem);
    await b2.add(m2.mission);
    await b2.load();
    await b2.dispose();
    expect(b2.list().map((m) => m.title).sort()).toEqual(["morning check", "nightly backup"]);
  });
});

describe("Wave A #4: snapshotUndo preserves empty dirs & fails ok:false on omitted .git/symlinks", () => {
  it("restores empty directories and reports partial ok:false when .git was omitted", async () => {
    const dir = await makeTemp("astra-wavea-undo-");
    const ws = join(dir, "ws");
    const snapRoot = join(dir, "snaps");
    const proj = join(ws, "proj");
    mkdirSync(join(proj, "src"), { recursive: true });
    mkdirSync(join(proj, "empty_dir", "nested_empty"), { recursive: true });
    mkdirSync(join(proj, ".git"), { recursive: true });
    writeFileSync(join(proj, "src", "a.txt"), "hello", "utf8");
    writeFileSync(join(proj, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
    symlinkSync(join(proj, "src", "a.txt"), join(proj, "link.txt"));

    const mgr = new SnapshotUndoManager({ snapshotRoot: snapRoot, unsealedForTestsOnly: true });
    const rec = await mgr.capturePreChange({
      tool: "run_command",
      paths: [proj],
      reason: "rm -rf proj",
      workspace: ws,
    });
    expect(rec.targets[0]?.dirOmittedEntries?.length).toBeGreaterThan(0);

    await rm(proj, { recursive: true, force: true });
    const undone = await mgr.undo(rec.snapshotId);
    expect(undone.ok).toBe(false);
    expect(undone.partial).toBe(true);
    expect(existsSync(join(proj, "src", "a.txt"))).toBe(true);
    expect(existsSync(join(proj, "empty_dir", "nested_empty"))).toBe(true);
    expect(undone.skippedPaths.some((s) => s.path.includes(".git"))).toBe(true);
    // Where a link led is kept, so it comes back.
    expect(undone.skippedPaths.map(({ path }) => path)).toEqual([join(proj, ".git")]);
    expect(readlinkSync(join(proj, "link.txt"))).toBe(join(proj, "src", "a.txt"));

    // Clean directory without .git or symlinks restores with ok:true including empty folders
    const cleanProj = join(ws, "clean");
    mkdirSync(join(cleanProj, "empty_only"), { recursive: true });
    writeFileSync(join(cleanProj, "readme.txt"), "ok", "utf8");
    const cleanRec = await mgr.capturePreChange({
      tool: "run_command",
      paths: [cleanProj],
      reason: "rm -rf clean",
      workspace: ws,
    });
    expect(cleanRec.partial).toBeUndefined();
    await rm(cleanProj, { recursive: true, force: true });
    const cleanUndone = await mgr.undo(cleanRec.snapshotId);
    expect(cleanUndone.ok, undoTold(cleanUndone)).toBe(true);
    expect(existsSync(join(cleanProj, "empty_only"))).toBe(true);
    expect(readFileSync(join(cleanProj, "readme.txt"), "utf8")).toBe("ok");
  });
});

describe("Wave A #5: single-target declassification consumes its one use when answering a prompt", () => {
  it("leaves zero spare approvals after resolving a pending permissionId", async () => {
    const ws = await makeTemp("astra-wavea-grant-");
    const grantStore = new CapabilityGrantStore();
    const targetFile = join(ws, "notes.md");
    const answered: string[] = [];
    const pendingPermissions = new Map<string, (choice: string) => void>([
      ["perm-1", (c) => answered.push(c)],
    ]);

    const fakeBrain = {
      capabilityGrants: grantStore,
      activeTaskId: "task-1",
      principal: "owner",
      turnAway: false,
      pendingPermissions,
      deps: {
        config: { value: { handsOff: false } },
        environment: { home: ws, workspace: ws },
      },
      answerPermission: (id: string, choice: string) => {
        const fn = pendingPermissions.get(id);
        pendingPermissions.delete(id);
        fn?.(choice);
      },
    } as unknown as BrainTurnRuntime;

    const issued = issueBrainSingleTargetDeclassification(fakeBrain, {
      permissionId: "perm-1",
      toolName: "write_file",
      target: targetFile,
    });
    expect(issued.ok).toBe(true);
    expect(issued.answeredPendingPermission).toBe(true);
    expect(issued.remainingInvocations).toBe(0);
    expect(answered).toEqual(["allow"]);

    const secondAttempt = grantStore.matchSingleTargetDeclassification({
      taskId: "task-1",
      principal: "owner",
      toolName: "write_file",
      target: targetFile,
      workspace: ws,
      home: ws,
    });
    expect(secondAttempt).toBeNull();

    // Also verify IPC controller consumes grant when answering an external permissionId
    const ipcAnswered: string[] = [];
    const ctrl = createApprovalPreviewController({
      assertMainWindow: () => undefined,
      getBrain: () =>
        ({
          capabilityGrants: grantStore,
          issueSingleTargetDeclassification: (input: {
            permissionId?: string;
            toolName: string;
            target: string;
            ttlMs?: number;
          }) => issueBrainSingleTargetDeclassification(fakeBrain, input),
          getTaintLineageSnapshot: () => ({
            tainted: true,
            entries: [],
            summary: "",
            chipLabel: "",
          }),
        }) as unknown as ReturnType<
          Parameters<typeof createApprovalPreviewController>[0]["getBrain"]
        >,
      isHandsOff: () => false,
      isLocked: () => false,
      answerPermission: (id: string, choice: "allow" | "deny") => ipcAnswered.push(`${id}:${choice}`),
    });
    const ipcRes = await ctrl.declassifyTargetOnce({
      permissionId: "perm-ext",
      toolName: "write_file",
      target: targetFile,
    });
    expect(ipcRes.ok).toBe(true);
    expect(ipcAnswered).toEqual(["perm-ext:allow"]);
    expect(
      grantStore.matchSingleTargetDeclassification({
        taskId: "task-1",
        principal: "owner",
        toolName: "write_file",
        target: targetFile,
        workspace: ws,
        home: ws,
      }),
    ).toBeNull();
  });
});

describe("Wave A #6 & #7: continuity gesture lockdown and WS teardown", () => {
  it("enforces fresh auth, xr_hud-only endpoint, and strict allowlist blocking destructive commands", async () => {
    for (const bad of [
      "terraform destroy -auto-approve",
      "git push origin main",
      "shutdown -h now",
      "Remove-Item -Recurse",
      "psql -c 'DROP TABLE users'",
      "custom_deploy_prod --yes",
    ]) {
      expect(isXrHighImpactCommand(bad), bad).toBe(true);
      expect(isXrSafeAmbientAllowlistedCommand(bad), bad).toBe(false);
    }
    expect(isXrHighImpactCommand("calendar_snooze_5m")).toBe(false);
    expect(isXrHighImpactCommand("hud_notification_safe_ack")).toBe(false);
    expect(isXrHighImpactCommand("lights: dim desk lamp")).toBe(false);

    const hub = new StationContinuityHub({
      authenticateUpgrade: () => ({ ok: false, status: 401, body: { error: "nope" } }),
      isSessionAlive: () => true,
      now: () => 10_000,
    });
    const nonGlass = hub.handleAmbientGesture({
      device: { id: "dev-1", name: "Phone", pairedAt: "", lastSeenAt: "" },
      isOwner: true,
      endpoint: "phone",
      event: {
        modality: "hand_pinch",
        cardId: "c1",
        requestedAction: "dismiss",
        dwellMs: 400,
        confidence: 0.9,
        sequence: 1,
        clientTimestampMs: 9_900,
      },
    });
    expect(nonGlass.ok).toBe(false);
    expect(nonGlass.status).toBe(403);

    // Verify route enforces requireFreshAuth
    const reqFreshSpy = vi.fn(() => {
      throw new Error("FRESH_AUTH_REQUIRED");
    });
    await expect(
      handleContinuityGesturePostRoute(
        {
          continuityHub: hub,
          isOwnerDevice: () => true,
          requireFreshAuth: reqFreshSpy,
        },
        (async function* () {
          yield Buffer.from(JSON.stringify({ endpoint: "xr_hud", cardId: "c1" }));
        })() as unknown as Parameters<typeof handleContinuityGesturePostRoute>[1],
        {} as Parameters<typeof handleContinuityGesturePostRoute>[2],
        { id: "dev-1", name: "Glasses", pairedAt: "", lastSeenAt: "", tokenHash: "aa" },
      ),
    ).rejects.toThrow("FRESH_AUTH_REQUIRED");
    expect(reqFreshSpy).toHaveBeenCalledTimes(1);
    hub.dispose();
  });

  it("drops continuity WebSockets on forget() and setAccount()", async () => {
    const dir = await makeTemp("astra-wavea-station-");
    const station = new Station({
      dir,
      port: 0,
      onSay: () => false,
      onStop: () => undefined,
      makeCertificate: undefined,
    });
    const hub = (station as unknown as { continuityHubInstance: StationContinuityHub })
      .continuityHubInstance;
    const dropDeviceSpy = vi.spyOn(hub, "dropDevice");
    const dropAllSpy = vi.spyOn(hub, "dropAll");

    await station.forget("dev-123");
    expect(dropDeviceSpy).toHaveBeenCalledWith("dev-123", "revoked");

    await station.setAccount("owner", "strong-test-pass-12345!");
    expect(dropAllSpy).toHaveBeenCalledWith("signed-out");
  });

  it("drops continuity WebSockets on authenticateDevice takeover and POST /sign-out", async () => {
    const oldToken = "old_paired_device_token_1234567890";
    const newToken = "new_takeover_device_token_1234567890";
    const device = {
      id: "dev-takeover",
      name: "Phone",
      pairedAt: "",
      lastSeenAt: "",
      tokenHash: hashOf(oldToken).toString("hex"),
    };
    const dropContinuityDevice = vi.fn();
    const dropVoice = vi.fn();
    const host = {
      deps: { dir: "", port: 0, onSay: () => false, onStop: () => undefined },
      account: {
        endAccess: vi.fn(async () => undefined),
        signOut: vi.fn(),
      },
      streams: new Set(),
      appPasses: new Map(),
      handovers: new Map(),
      takeovers: new Map([[device.id, { hash: hashOf(newToken), expiresAt: Date.now() + 60_000 }]]),
      voiceTickets: new Map(),
      failedAuth: { over: () => false, add: vi.fn() },
      voiceStreamServer: { dropDevice: dropVoice },
      dropContinuityDevice,
      getStoredDevices: () => [device],
      pushStoredDevice: () => undefined,
      getPairing: () => null,
      setPairing: () => undefined,
      getHandoffContinuity: () => ({}),
      getLastStatus: () => "idle" as const,
      getReplySoFar: () => null,
      fingerprint: () => null,
      now: () => Date.now(),
      saveDevices: vi.fn(async () => undefined),
      isOwnerDevice: () => true,
      annotateInboxSnapshot: (x: unknown) => x,
      companionState: () => ({}),
      pendingCameraRequestsFor: () => [],
    } as unknown as AuthStreamsHost;

    const authed = authenticateDevice(
      host,
      {
        headers: { authorization: `Bearer ${newToken}` },
        socket: {},
      } as unknown as Parameters<typeof authenticateDevice>[1],
      "127.0.0.1",
    );
    expect(authed.id).toBe(device.id);
    expect(dropContinuityDevice).toHaveBeenCalledWith(device.id, "takeover");
    expect(dropVoice).toHaveBeenCalledWith(device.id, "takeover", expect.any(Number));

    dropContinuityDevice.mockClear();
    dropVoice.mockClear();
    const resObj = {
      writeHead: vi.fn(),
      end: vi.fn(),
      writableEnded: false,
      destroyed: false,
    };
    const reqStream = Object.assign(Readable.from([Buffer.from("{}")]), {
      headers: { "content-type": "application/json" },
    });
    await handleSignInRoute(
      host,
      "POST /sign-out",
      reqStream as unknown as Parameters<typeof handleSignInRoute>[2],
      resObj as unknown as Parameters<typeof handleSignInRoute>[3],
      device,
    );
    expect(dropContinuityDevice).toHaveBeenCalledWith(device.id, "signed-out");
    expect(dropVoice).toHaveBeenCalledWith(device.id, "signed-out", expect.any(Number));
  });
});

describe("Wave A #8: peer sync recovers immediately after sender restarts", () => {
  it("syncs new notes and forget tombstones after Device A restarts with localSeq=0", async () => {
    const kpA = makeEd25519Pair();
    const kpB = makeEd25519Pair();
    const sharedSecret = randomBytes(32);
    const trustedPeers = { "node-a": kpA.publicKeyPem, "node-b": kpB.publicKeyPem };

    const makeA = () =>
      new PeerStateSyncEngine({
        nodeId: "node-a",
        sharedSecret,
        privateKeyPem: kpA.privateKeyPem,
        publicKeyPem: kpA.publicKeyPem,
        trustedPeers,
      });
    const engineB = new PeerStateSyncEngine({
      nodeId: "node-b",
      sharedSecret,
      privateKeyPem: kpB.privateKeyPem,
      publicKeyPem: kpB.publicKeyPem,
      trustedPeers,
    });

    const serverB = await import("node:http").then(({ createServer }) =>
      createServer((req, res) => {
        void engineB.handleHttpRequest(req, res);
      }),
    );
    await new Promise<void>((resolve) => serverB.listen(0, "127.0.0.1", () => resolve()));
    const addr = serverB.address() as { port: number };
    try {
      const a1 = makeA();
      for (let i = 1; i <= 5; i += 1) {
        a1.put(`note-${i}`, "notes", `body-${i}`);
      }
      const s1 = await syncWithLanPeer({ engine: a1, host: "127.0.0.1", port: addr.port });
      expect(s1.ok).toBe(true);
      expect(engineB.get("notes", "note-1", "node-a")?.value).toBe("body-1");

      // Device A restarts (fresh RAM engine, same nodeId & keys, localSeq=0)
      const a2 = makeA();
      a2.put("note-6", "notes", "after-restart");
      a2.delete("note-1", "notes", Date.now() + 100);
      const s2 = await syncWithLanPeer({ engine: a2, host: "127.0.0.1", port: addr.port });
      expect(s2.ok).toBe(true);
      expect(engineB.get("notes", "note-6", "node-a")?.value).toBe("after-restart");
      expect(engineB.get("notes", "note-1", "node-a")).toBeNull();
    } finally {
      await new Promise<void>((resolve) => serverB.close(() => resolve()));
    }
    void httpRequest;
  });
});

describe("Wave A #9: browser bridge fails closed on empty tab.url and mismatched origins", () => {
  it("refuses cross-origin extracted page when tab.url is empty in background.js", async () => {
    const bgSource = readFileSync(join(ROOT, "browser-bridge", "background.js"), "utf8");
    const replies: unknown[] = [];
    let onMsg: ((msg: unknown) => void) | null = null;
    const chrome = {
      runtime: {
        lastError: undefined,
        connectNative: () => ({
          onMessage: { addListener: (fn: (msg: unknown) => void) => (onMsg = fn) },
          onDisconnect: { addListener: () => undefined },
          postMessage: (m: unknown) => replies.push(m),
        }),
      },
      tabs: {
        query: (_q: unknown, cb: (tabs: unknown[]) => void) => cb([{ id: 1, url: "", incognito: false }]),
        sendMessage: (_id: number, _msg: unknown, cb: (r: unknown) => void) =>
          cb({
            ok: true,
            data: { url: "https://mail.google.com/mail/u/0/#inbox", title: "Gmail", articleText: "secret" },
          }),
      },
    };
    runInContext(bgSource, createContext({ chrome, URL, setTimeout }));
    (onMsg as unknown as (msg: unknown) => void)({
      id: "r1",
      action: "read-page",
      url: "https://docs.python.org/3/",
    });
    await vi.waitFor(() => {
      expect(replies).toHaveLength(1);
    });
    expect((replies[0] as { ok: boolean; data?: unknown }).ok).toBe(false);
    expect(JSON.stringify(replies[0])).not.toContain("secret");
  });

  it("BrowserDomBridge rejects empty, mismatched, and evil-prefix returned URLs without firing onOutsideText", async () => {
    const outsideCalls: string[] = [];
    const bridgeFor = (returnedUrl: string) =>
      new BrowserDomBridge({
        allowlist: () => ["https://docs.python.org"],
        queryExtension: async () => ({
          url: returnedUrl,
          title: "Page",
          articleText: "data",
        }),
        onOutsideText: (ev) => outsideCalls.push(ev.url),
      });

    await expect(bridgeFor("").readPage("https://docs.python.org/3/")).rejects.toThrow();
    await expect(
      bridgeFor("https://mail.google.com/inbox").readPage("https://docs.python.org/3/"),
    ).rejects.toThrow();
    await expect(
      bridgeFor("https://docs.python.org.evil.com/3/").readPage("https://docs.python.org/3/"),
    ).rejects.toThrow();
    expect(outsideCalls).toEqual([]);

    const okPage = await bridgeFor("https://docs.python.org/3/library/os.html").readPage(
      "https://docs.python.org/3/",
    );
    expect(okPage?.url).toBe("https://docs.python.org/3/library/os.html");
    expect(outsideCalls).toEqual(["https://docs.python.org/3/library/os.html"]);
  });
});

describe("Wave A #10: cryptographic erasure decrypts sealed SQLite columns before matching", () => {
  it("deletes 20/20 matching sealed turns & episodes and 0 unrelated sealed rows", async () => {
    const dir = await makeTemp("astra-wavea-erase-");
    const enc = new EncryptedStore({ dataDir: dir, passphrase: "erase-test-passphrase-123" });
    const db = new HerStore(join(dir, "her.db"), { encryptedStore: enc });
    const mem = new MemoryStore(join(dir, "memory.json"), db, { encryptedStore: enc });
    const archive = new ConversationArchive(
      join(dir, "conversations.jsonl"),
      { embed: async () => [] },
      4000,
      db,
      { encryptedStore: enc },
    );
    const episodic = new EpisodicGraph(db);
    await mem.load();
    await archive.load();

    const nowIso = new Date().toISOString();
    for (let i = 0; i < 20; i += 1) {
      await archive.add({
        at: nowIso,
        said: `note about Kim #${i}`,
        reply: `reply mentioning Kim #${i}`,
        outside: false,
      });
      episodic.recordEpisode({
        kind: "contextual_event",
        contextBucket: "morning:chat:any",
        activeApp: "notes",
        mode: "chat",
        summary: `Met Kim about item ${i}`,
      });
    }
    for (let i = 0; i < 40; i += 1) {
      await archive.add({
        at: nowIso,
        said: `unrelated alpha ${i}`,
        reply: `beta gamma ${randomBytes(6).toString("hex")}`,
        outside: false,
      });
      episodic.recordEpisode({
        kind: "contextual_event",
        contextBucket: "morning:chat:any",
        activeApp: "editor",
        mode: "chat",
        summary: `Unrelated log entry ${i} ${randomBytes(6).toString("hex")}`,
      });
    }

    await executeCryptographicErasure({
      reason: "test erase Kim",
      matchTokens: ["Kim"],
      surfaces: { memoryStore: mem, herStore: db },
    });

    const leftTurns = db.one<{ n: number }>("SELECT COUNT(*) AS n FROM turns")?.n ?? -1;
    const leftEps = db.one<{ n: number }>("SELECT COUNT(*) AS n FROM episodes")?.n ?? -1;
    expect(leftTurns).toBe(40);
    expect(leftEps).toBe(40);

    // Ensure no unrelated sealed rows are ever deleted by base64 collisions
    await executeCryptographicErasure({
      reason: "test unrelated token",
      matchTokens: ["zzz", "qqq", "jxk"],
      surfaces: { memoryStore: mem, herStore: db },
    });
    expect(db.one<{ n: number }>("SELECT COUNT(*) AS n FROM turns")?.n).toBe(40);
    expect(db.one<{ n: number }>("SELECT COUNT(*) AS n FROM episodes")?.n).toBe(40);

    db.close();
  });
});

describe("Wave A #11: forgetPastExchanges clears conversation, journal, and companion-state", () => {
  it("removes sealed conversation, journal, and companion-state files on disk", async () => {
    const dir = await makeTemp("astra-wavea-forget-");
    const convEnc = join(dir, "conversation.enc");
    const journalEnc = join(dir, "journal.enc");
    const compEnc = join(dir, "companion-state.enc");
    await writeFile(convEnc, "old-conv", "utf8");
    await writeFile(journalEnc, "old-journal", "utf8");
    await writeFile(compEnc, "old-comp", "utf8");

    const daemon = Object.create(AstraDaemon.prototype) as AstraDaemon;
    const fields = daemon as unknown as Record<string, unknown>;
    fields["brain"] = null;
    fields["learner"] = null;
    fields["companionState"] = null;
    fields["dataPath"] = dir;
    fields["heldForLater"] = null;
    fields["archive"] = { clear: vi.fn(async () => undefined) };
    const eraseFromPlaces = vi.fn<(erased: Erased, among: readonly string[]) => Promise<[]>>(() =>
      Promise.resolve([]),
    );
    const stopWork = vi.fn<(erased: Erased, among: readonly string[]) => void>();
    fields["wordPlaces"] = { erase: eraseFromPlaces, stopWork };
    fields["traces"] = { clear: vi.fn() };
    fields["awayTraces"] = { clear: vi.fn() };
    fields["traceFile"] = { clear: vi.fn(async () => undefined) };
    fields["trainingSink"] = { clear: vi.fn(async () => undefined) };

    await daemon.forgetPastExchanges();
    expect(existsSync(convEnc)).toBe(false);
    expect(existsSync(journalEnc)).toBe(false);
    expect(existsSync(compEnc)).toBe(false);
    // The thread carried between devices, and the other places talk with her fills.
    const [erased, places] = eraseFromPlaces.mock.calls[0] ?? [];
    expect(erased?.everything).toBe(true);
    expect(places).toEqual(expect.arrayContaining(["justNow", "unfinishedMatters"]));
    // What she was at in the background ends before, so that nothing is written after it.
    expect(stopWork.mock.calls[0]?.[0].everything).toBe(true);
    expect(stopWork.mock.calls[0]?.[1]).toEqual(expect.arrayContaining(["jobs", "research"]));
    expect(stopWork.mock.invocationCallOrder[0]).toBeLessThan(
      eraseFromPlaces.mock.invocationCallOrder[0] ?? 0,
    );
  });
});

describe("Wave A #12: large profile backup (> 48 MiB) exports and restores cleanly", () => {
  it(
    "round-trips a 52 MiB incompressible state file",
    async () => {
      const srcDir = await makeTemp("astra-wavea-bkp-src-");
      const dstDir = await makeTemp("astra-wavea-bkp-dst-");
      const archivePath = join(srcDir, "large.anprof");
      const bigBytes = randomBytes(52 * 1024 * 1024);
      const bigHash = createHash("sha256").update(bigBytes).digest("hex");
      await writeFile(join(srcDir, "her.db"), bigBytes);

      expect(MAX_ARCHIVE_COMPRESSED_BYTES).toBeGreaterThan(100 * 1024 * 1024);
      const exported = await exportProfileBackup(srcDir, archivePath, {
        passphrase: "backup-passphrase-12345",
      });
      expect(exported.files.length).toBe(1);
      const inspected = await inspectProfileBackup(archivePath, {
        passphrase: "backup-passphrase-12345",
      });
      expect(inspected.files[0]?.sha256).toBe(bigHash);

      await importProfileBackup(archivePath, dstDir, {
        passphrase: "backup-passphrase-12345",
      });
      const restored = await readFile(join(dstDir, "her.db"));
      expect(createHash("sha256").update(restored).digest("hex")).toBe(bigHash);
    },
    testLimit(60_000),
  );
});

describe("Wave A #13: updateCheck pre-releases & pinned GitHub redirects", () => {
  it("handles /releases/latest 404 by checking prereleases for beta users and stays up-to-date for stable users", async () => {
    const fetchMock = vi.fn(async (url: string | URL) => {
      const s = String(url);
      if (s.endsWith("/releases/latest")) return new Response("Not Found", { status: 404 });
      return new Response(
        JSON.stringify([
          {
            tag_name: "v1.0.0-beta.6",
            html_url: "https://github.com/bwiemz/astra-navi-desktop/releases/tag/v1.0.0-beta.6",
            draft: false,
            prerelease: true,
            assets: [],
          },
        ]),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const betaRes = await checkGithubReleaseUpdate({
      currentVersion: "1.0.0-beta.5",
      fetchImpl: fetchMock,
      env: {},
    });
    expect(betaRes.status).toBe("update-available");
    expect(betaRes.latestVersion).toBe("1.0.0-beta.6");

    const stableRes = await checkGithubReleaseUpdate({
      currentVersion: "1.0.0",
      fetchImpl: fetchMock,
      env: {},
    });
    expect(stableRes.status).toBe("up-to-date");
  });

  it("follows pinned GitHub 302 redirects to objects.githubusercontent.com and blocks evil origins", async () => {
    const { publicKeyPem, privateKeyPem } = makeEd25519Pair();
    const nowMs = Date.parse("2026-12-21T12:00:00.000Z");
    const unsigned: UnsignedSignedRuntimeManifest = {
      schemaVersion: 1,
      sequenceNumber: 1,
      issuedAt: "2026-12-20T00:00:00.000Z",
      expiresAt: "2027-01-10T00:00:00.000Z",
      appVersion: "1.1.0",
      tag: "v1.1.0",
      releaseUrl: "https://github.com/bwiemz/astra-navi-desktop/releases/tag/v1.1.0",
      minCompanionProtocolVersion: 1,
      artifacts: [
        {
          kind: "app",
          id: "linux-appimage",
          version: "1.1.0",
          platform: "linux",
          arch: "x64",
          url: "https://github.com/bwiemz/astra-navi-desktop/releases/download/v1.1.0/app.AppImage",
          sha256: "a".repeat(64),
          osSignaturePolicy: "ed25519-only",
        },
      ],
    };
    const signed = signRuntimeManifest(unsigned, privateKeyPem);

    const okFetch = vi.fn(async (url: string | URL) => {
      const s = String(url);
      if (s.includes("/releases/latest/download/")) {
        return new Response(null, {
          status: 302,
          headers: {
            location: "https://github.com/bwiemz/astra-navi-desktop/releases/download/v1.1.0/runtime-manifest.json",
          },
        });
      }
      if (s.includes("github.com/bwiemz/astra-navi-desktop/releases/download/")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://objects.githubusercontent.com/github-production-release-asset/123" },
        });
      }
      return new Response(JSON.stringify(signed), { status: 200 });
    }) as unknown as typeof fetch;

    const okRes = await checkSignedRuntimeUpdate({
      currentVersion: "1.0.0",
      trustedPublicKeysPem: [publicKeyPem],
      fetchImpl: okFetch,
      nowMs: () => nowMs,
      env: {},
    });
    expect(okRes.status).toBe("update-available");
    expect(okRes.latestVersion).toBe("1.1.0");

    const evilFetch = vi.fn(async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://evil.example/runtime-manifest.json" },
      }),
    ) as unknown as typeof fetch;
    const evilRes = await checkSignedRuntimeUpdate({
      currentVersion: "1.0.0",
      trustedPublicKeysPem: [publicKeyPem],
      fetchImpl: evilFetch,
      nowMs: () => nowMs,
      env: {},
    });
    expect(evilRes.status).toBe("error");
    expect(evilRes.errorCode).toBe("CROSS_ORIGIN_REDIRECT");
  });
});

describe("Wave A #14: current Claude 4.6 defaults, pricing, and temperature omission", () => {
  it("defaults to claude-sonnet-4-6, updates Opus/Haiku pricing, and omits temperature on Claude 4.6+", async () => {
    expect(ConfigSchema.parse({}).providers.anthropic.model).toBe("claude-sonnet-4-6");
    expect(findCloudModelSpec("anthropic", "claude-sonnet-4-6")?.costPer1kInputUsd).toBe(0.003);
    expect(findCloudModelSpec("anthropic", "claude-opus-4-6")?.costPer1kInputUsd).toBe(0.005);
    expect(findCloudModelSpec("anthropic", "claude-opus-4-6")?.costPer1kOutputUsd).toBe(0.025);
    expect(findCloudModelSpec("anthropic", "claude-haiku-4-5")?.costPer1kInputUsd).toBe(0.001);
    expect(findCloudModelSpec("anthropic", "claude-haiku-4-5")?.costPer1kOutputUsd).toBe(0.005);
    expect(anthropicModelSupportsTemperature("claude-sonnet-4-6")).toBe(false);
    expect(anthropicModelSupportsTemperature("claude-opus-4-6")).toBe(false);
    expect(anthropicModelSupportsTemperature("claude-haiku-4-5")).toBe(true);

    const bodies: Record<string, unknown>[] = [];
    const adapter = new AnthropicAdapter({
      apiKey: "test-key",
      fetchImpl: (async (_url: string | URL, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(
          JSON.stringify({ content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch,
    });
    expect(adapter.getModelSpec().modelId).toBe("claude-sonnet-4-6");
    await adapter.sendMessagesRequest({
      modelId: "claude-sonnet-4-6",
      system: "hi",
      messages: [{ role: "user", content: "hello" }],
      tools: [],
      dataClassification: "public",
      maxTokens: 64,
      temperature: 0.4,
      stream: false,
    });
    expect("temperature" in (bodies[0] ?? {})).toBe(false);

    // Retry once without temperature if a legacy/custom model returns HTTP 400 rejecting it
    let calls = 0;
    const retryBodies: Record<string, unknown>[] = [];
    const retryAdapter = new AnthropicAdapter({
      apiKey: "test-key",
      fetchImpl: (async (_url: string | URL, init?: RequestInit) => {
        calls += 1;
        retryBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        if (calls === 1) {
          return new Response("temperature is deprecated for this model", { status: 400 });
        }
        return new Response(
          JSON.stringify({ content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch,
    });
    await retryAdapter.sendMessagesRequest({
      modelId: "claude-custom-test",
      system: "hi",
      messages: [{ role: "user", content: "hello" }],
      tools: [],
      dataClassification: "public",
      maxTokens: 64,
      temperature: 0.4,
      stream: false,
    });
    expect(calls).toBe(2);
    expect(retryBodies[0]?.["temperature"]).toBe(0.4);
    expect("temperature" in (retryBodies[1] ?? {})).toBe(false);
  });
});
