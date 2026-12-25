import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { FuseV1Options } from "@electron/fuses";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WyomingTcpClient } from "../plugins/home-assistant-mqtt/wyoming.ts";
import { ConfigStore } from "../src/core/config.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { generateListenerToken } from "../src/core/listenerSecurity.ts";
import {
  PRE_RESTORE_UNDER_DATA_KEY_SUFFIX,
  recoverInterruptedProfileRestore,
  RESTORE_JOURNAL_FILE,
} from "../src/core/profileBackup.ts";
import { ReceiptBoundUtteranceBus } from "../src/core/receiptUtteranceBus.ts";
import { ReminderStore } from "../src/core/reminders.ts";
import { SealedDocument, SealedLog } from "../src/core/sealedFile.ts";
import { WyomingMultiRoomBridgeServer } from "../src/core/wyomingMultiRoom.ts";
import { createVoiceAudioHandlers } from "../src/daemon/handlers/voiceAudioHandlers.ts";
import type { VoiceEvent, VoiceState } from "../src/shared/ipc.ts";
import { testLimit } from "./helpers/testLimit.ts";

const ROOT = resolve(import.meta.dirname, "..");
const tempDirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeAudibleSineWave(sampleCount: number, amplitude = 0.2): Float32Array {
  const out = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    out[i] = Math.sin((2 * Math.PI * 440 * i) / 24_000) * amplitude;
  }
  return out;
}

function makeErrno(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function findLocalAndroidTools(): { javac: string; java: string; androidJar: string } | null {
  const home = process.env["HOME"] ?? "";
  for (const base of ["astra-navi-android", "ai-chan-android"]) {
    const root = join(home, ".local", "share", base);
    const javac = join(root, "jdk", "bin", "javac");
    const java = join(root, "jdk", "bin", "java");
    for (const api of ["android-36", "android-35"]) {
      const androidJar = join(root, "sdk", "platforms", api, "android.jar");
      if (existsSync(javac) && existsSync(java) && existsSync(androidJar)) {
        return { javac, java, androidJar };
      }
    }
  }
  return null;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (closers.length > 0) {
    const fn = closers.pop();
    if (fn) await fn().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Audit 2 Wave 3 — Packaging, iOS Entitlements, Voice/Mic Sync, Daemon TTS, Watch/XR Pairing, Rollback, Locks & Wyoming", () => {
  it("2.7: buildElectronFuseConfig enables resetAdHocDarwinSignature only for unsigned darwin arm64/universal builds", async () => {
    const mod = (await import(
      pathToFileURL(join(ROOT, "scripts/apply-electron-fuses.mjs")).href
    )) as {
      REQUIRED_ELECTRON_FUSES: Record<number, boolean | number>;
      buildElectronFuseConfig: (
        ctx: { electronPlatformName: string; arch: number | string },
        env?: Record<string, string | undefined>,
      ) => Record<string | number, boolean | number>;
    };

    expect(mod.REQUIRED_ELECTRON_FUSES[FuseV1Options.RunAsNode]).toBe(true);
    expect(mod.REQUIRED_ELECTRON_FUSES[FuseV1Options.EnableCookieEncryption]).toBe(true);

    // Unsigned darwin arm64 (numeric Arch.arm64 === 3) and universal (4)
    expect(
      mod.buildElectronFuseConfig(
        { electronPlatformName: "darwin", arch: 3 },
        { ASTRA_NAVI_MAC_UNSIGNED_DRAFT: "1" },
      )["resetAdHocDarwinSignature"],
    ).toBe(true);
    expect(
      mod.buildElectronFuseConfig(
        { electronPlatformName: "darwin", arch: 4 },
        { CSC_IDENTITY_AUTO_DISCOVERY: "false" },
      )["resetAdHocDarwinSignature"],
    ).toBe(true);
    expect(
      mod.buildElectronFuseConfig({ electronPlatformName: "darwin", arch: "arm64" }, {})[
        "resetAdHocDarwinSignature"
      ],
    ).toBe(true);

    // Signed darwin arm64 keeps default (no ad-hoc reset)
    expect(
      mod.buildElectronFuseConfig(
        { electronPlatformName: "darwin", arch: 3 },
        { CSC_LINK: "base64cert==" },
      )["resetAdHocDarwinSignature"],
    ).toBeUndefined();

    // Non-arm64 macOS and non-macOS platforms omit resetAdHocDarwinSignature
    expect(
      mod.buildElectronFuseConfig(
        { electronPlatformName: "darwin", arch: 1 },
        { ASTRA_NAVI_MAC_UNSIGNED_DRAFT: "1" },
      )["resetAdHocDarwinSignature"],
    ).toBeUndefined();
    expect(
      mod.buildElectronFuseConfig(
        { electronPlatformName: "linux", arch: 3 },
        { ASTRA_NAVI_MAC_UNSIGNED_DRAFT: "1" },
      )["resetAdHocDarwinSignature"],
    ).toBeUndefined();
    expect(
      mod.buildElectronFuseConfig(
        { electronPlatformName: "win32", arch: 3 },
        { ASTRA_NAVI_MAC_UNSIGNED_DRAFT: "1" },
      )["resetAdHocDarwinSignature"],
    ).toBeUndefined();
  });

  it("2.8: ios-app/project.yml mirrors every entitlement key under properties for all 4 targets", () => {
    const projectYml = readFileSync(join(ROOT, "ios-app/project.yml"), "utf8");
    const targetEntitlements = [
      ["AstraStationApp", "ios-app/Entitlements/AstraStationApp.entitlements"],
      ["AstraStatusWidgetExtension", "ios-app/Entitlements/AstraStatusWidgetExtension.entitlements"],
      ["AstraWatchApp", "ios-app/Entitlements/AstraWatchApp.entitlements"],
      ["AstraWatchWidgetExtension", "ios-app/Entitlements/AstraWatchApp.entitlements"],
    ] as const;

    for (const [targetName, plistRel] of targetEntitlements) {
      const targetIdx = projectYml.indexOf(`  ${targetName}:`);
      expect(targetIdx, `missing target ${targetName}`).toBeGreaterThan(-1);
      const nextTargetIdx = projectYml.slice(targetIdx + 4).search(/\n {2}[A-Z][A-Za-z]+:/);
      const block =
        nextTargetIdx === -1
          ? projectYml.slice(targetIdx)
          : projectYml.slice(targetIdx, targetIdx + 4 + nextTargetIdx);
      expect(block, `${targetName} missing entitlements.properties`).toMatch(
        /entitlements:\s*\n\s*path:\s*\S+\s*\n\s*properties:/,
      );
      const plist = readFileSync(join(ROOT, plistRel), "utf8");
      const keys = [...plist.matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1] ?? "");
      expect(keys.length).toBeGreaterThan(0);
      for (const key of keys) {
        expect(block, `${targetName} missing entitlement key ${key}`).toContain(key);
      }
      expect(block).toContain("group.app.astranavi.station");
      if (targetName === "AstraStationApp") {
        expect(block).toMatch(/com\.apple\.developer\.kernel\.increased-memory-limit:\s*true/);
      }
    }
  });

  it("2.9: renderer voice controller re-opens the real mic on state transitions (unmute/rebuild) and resets to off if mic fails", async () => {
    let voiceState: VoiceState = "off";
    let micOn = false;
    let startCalls = 0;
    let stopCalls = 0;
    let failNextStart = false;
    const listeners = new Map<string, () => void>();
    const failures: Array<{ sentence: string; detail: string }> = [];
    const listeningCalls: boolean[] = [];

    const { createVoiceUiController } = (await import(
      pathToFileURL(join(ROOT, "src/renderer/src/main/inputAndVoiceController.ts")).href
    )) as {
      createVoiceUiController: (ctx: Record<string, unknown>) => {
        toggleVoice(): Promise<void>;
        onVoiceEvent(ev: VoiceEvent): void;
      };
    };

    const attrs = new Map<string, string>();
    const micButton = {
      dataset: {} as Record<string, string>,
      title: "",
      setAttribute(k: string, v: string) {
        attrs.set(k, v);
      },
      addEventListener(name: string, fn: () => void) {
        listeners.set(name, fn);
      },
    };

    const controller = createVoiceUiController({
      setListening: (on: boolean) => listeningCalls.push(on),
      micButton,
      voice: {
        get micOn() {
          return micOn;
        },
        startMic: async () => {
          startCalls += 1;
          if (failNextStart) {
            failNextStart = false;
            throw new Error("device busy");
          }
          micOn = true;
        },
        stopMic: () => {
          stopCalls += 1;
          micOn = false;
        },
        stopPlayback: () => undefined,
        play: () => true,
        clear: () => undefined,
      },
      userAttention: {
        voiceState: () => undefined,
        addressed: () => undefined,
      },
      saidWaiting: { here: [], away: [] },
      getStage: () => null,
      getVoiceState: () => voiceState,
      setVoiceStateVar: (s: VoiceState) => {
        voiceState = s;
      },
      updateStatusPill: () => undefined,
      setHeard: () => undefined,
      showFailure: (words: { sentence: string }, detail: string) =>
        failures.push({ sentence: words.sentence, detail }),
      markNotReadAloud: () => undefined,
    });

    // User clicks mic button -> mic opens and listening starts.
    await controller.toggleVoice();
    expect(micOn).toBe(true);
    expect(voiceState).toBe("starting");
    expect(startCalls).toBe(1);
    expect(listeningCalls).toEqual([true]);

    // Main mutes or pauses for voice rebuild -> state "off" closes real mic.
    controller.onVoiceEvent({ type: "state", state: "off" });
    expect(micOn).toBe(false);
    expect(voiceState).toBe("off");
    expect(stopCalls).toBe(1);

    // Main unmutes / finishes voice rebuild -> state "listening" re-opens real mic!
    controller.onVoiceEvent({ type: "state", state: "listening" });
    await vi.waitFor(() => expect(micOn).toBe(true));
    expect(voiceState).toBe("listening");
    expect(startCalls).toBe(2);
    expect(micButton.title).toContain("Listening");

    // If re-opening fails after unmute/rebuild, UI immediately resets back to off & notifies main.
    controller.onVoiceEvent({ type: "state", state: "off" });
    failNextStart = true;
    controller.onVoiceEvent({ type: "state", state: "listening" });
    await vi.waitFor(() => expect(voiceState).toBe("off"));
    expect(micOn).toBe(false);
    expect(listeningCalls.at(-1)).toBe(false);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.sentence).toMatch(/microphone/i);
    expect(failures[0]?.detail).toMatch(/device busy/i);
  });

  it("3.5: daemon voiceAudioHandlers speaks ordinary action sentences audibly while standalone ReceiptBoundUtteranceBus stays fail-closed", async () => {
    const dir = await makeTemp("astra-w3-35-");
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();

    // Fail-closed contract preserved for autonomous Brain voice paths (skipReceiptClaimCheck unset).
    const bus = new ReceiptBoundUtteranceBus({ unreceiptedPolicy: "block" });
    bus.beginTurn("brain-turn-1");
    const blocked = bus.emitChunk({ turnId: "brain-turn-1", text: "I sent the email to Sam." });
    expect(blocked.emitted).toBe(false);
    bus.finalizeTurn("brain-turn-1");
    bus.dispose();

    // Standalone daemon TTS speaks ordinary sentences with real non-zero PCM and updates telemetry.
    const handlers = createVoiceAudioHandlers({
      config,
      dataPath: dir,
      workspacePath: dir,
      getPrivateDirs: () => [],
      mayDownloadHelper: () => false,
      voiceOverrides: {
        mayDownload: () => false,
        loadEngine: async () => ({
          generate: async () => ({
            audio: makeAudibleSineWave(6_000, 0.15),
            sampling_rate: 24_000,
          }),
          dispose: async () => undefined,
        }),
      },
      getBrain: () => null,
      getFastVoiceTimers: () => null,
      getFastFollowUps: () => null,
      getMissionInbox: () => null,
      getGameWatch: () => null,
      getBuildWatch: () => null,
      getStandingOrders: () => null,
      getIpcServer: () => null,
    });
    handlers.open();
    try {
      const s1 = await handlers.speak({ text: "I sent the email to Sam." });
      expect(s1.samples.length).toBeGreaterThan(0);
      expect(s1.samples.some((v) => Math.abs(v) > 0.01)).toBe(true);

      const s2 = await handlers.speak({ text: "I deleted the old draft." });
      expect(s2.samples.length).toBeGreaterThan(0);
      expect(handlers.getUtteranceBusTelemetry().firstAudibleSamples).toBe(2);

      // Receipt-enforced daemon turns still block unreceipted completion claims fail-closed.
      const enforced = await handlers.speak({
        text: "I have deleted C:/production/database.sqlite and sent the email.",
        enforceToolReceipts: true,
      });
      expect(enforced.samples.length).toBe(0);
    } finally {
      await handlers.beginClose();
    }
  });

  it("3.6: watch and XR apps implement pinned /pair exchange into TokenVault, honest docs, and pure-Java pairing URI validation", async () => {
    const watchClient = await readFile(
      join(ROOT, "wear-app/java/app/astranavi/watch/WatchStationClient.java"),
      "utf8",
    );
    const watchMain = await readFile(
      join(ROOT, "wear-app/java/app/astranavi/watch/WatchMainActivity.java"),
      "utf8",
    );
    const watchPairing = await readFile(
      join(ROOT, "wear-app/java/app/astranavi/watch/WatchPairing.java"),
      "utf8",
    );
    const watchManifest = await readFile(join(ROOT, "wear-app/AndroidManifest.xml"), "utf8");
    const xrClient = await readFile(
      join(ROOT, "xr-app/src/main/java/app/astranavi/xr/XrStationClient.java"),
      "utf8",
    );
    const xrActivity = await readFile(
      join(ROOT, "xr-app/src/main/kotlin/app/astranavi/xr/XrGlimmerHudActivity.kt"),
      "utf8",
    );
    const xrManifest = await readFile(join(ROOT, "xr-app/AndroidManifest.xml"), "utf8");
    const caps = await readFile(join(ROOT, "docs/CAPABILITIES.md"), "utf8");

    expect(watchClient).toContain("static PairResult pairWithCode(");
    expect(watchClient).toContain("WatchTokenVault.putToken(p, KEY_TOKEN, token)");
    expect(watchClient).not.toMatch(/\.putString\(\s*(?:WatchStationClient\.)?(?:KEY_TOKEN|KEY_SESSION)\b/);
    expect(watchPairing).toContain("WatchStationClient.pairWithCode(");
    expect(watchPairing).toContain("void showManualPairPage(");
    expect(watchMain).toContain("pairing.showManualPairPage(null)");
    expect(watchManifest).toContain('android:host="pair-mesh" android:scheme="astranavi-watch"');

    expect(xrClient).toContain("public static PairRequest parsePairingUri(");
    expect(xrClient).toContain("public static ActionOutcome pairWithStation(");
    expect(xrClient).toContain("TokenVault.putToken(prefs, KEY_TOKEN, cleanTok, TokenVault.DEFAULT_XR_KEY_ALIAS)");
    expect(xrClient).not.toMatch(/\.putString\(\s*KEY_TOKEN\b/);
    expect(xrActivity).toContain("XrStationClient.parsePairingUri(");
    expect(xrActivity).toContain("XrStationClient.pairWithStation(");
    expect(xrManifest).toContain('android:host="station" android:scheme="astranavi-xr"');
    expect(xrManifest).toContain('android:host="pair-mesh" android:scheme="astranavi-xr"');

    expect(caps).toContain("astranavi-watch://");
    expect(caps).toContain("astranavi-xr://");
    expect(caps).toContain("POST /pair");

    const tools = findLocalAndroidTools();
    if (!tools) return;

    const outDir = await makeTemp("astra-w3-36-javac-");
    const harnessFile = join(outDir, "XrPairHarness.java");
    const fp = "A".repeat(64);
    writeFileSync(
      harnessFile,
      [
        "import app.astranavi.xr.XrStationClient;",
        "public final class XrPairHarness {",
        "  public static void main(String[] args) {",
        `    XrStationClient.PairRequest lan = XrStationClient.parsePairingUri("astranavi-xr://station?at=192.168.1.40:47821&fp=${fp}&code=123456");`,
        '    if (lan == null || !"192.168.1.40:47821".equals(lan.authority) || !"123456".equals(lan.code)) throw new AssertionError("lan");',
        `    XrStationClient.PairRequest mesh = XrStationClient.parsePairingUri("astranavi://pair-mesh?addr=100.64.0.9:47821&fp=${fp}&token=AbCdEf12&mesh=tailscale");`,
        '    if (mesh == null || !"tailscale".equals(mesh.meshType) || !"AbCdEf12".equals(mesh.code)) throw new AssertionError("mesh");',
        `    if (XrStationClient.parsePairingUri("astranavi-xr://station?at=169.254.169.254:47821&fp=${fp}&code=123456") != null) throw new AssertionError("linklocal");`,
        `    if (XrStationClient.parsePairingUri("astranavi-xr://station?at=evil.example.com:443&fp=${fp}&code=123456") != null) throw new AssertionError("public");`,
        `    if (XrStationClient.parsePairingUri("astranavi://pair-mesh?addr=192.168.1.10:47821&fp=BAD&token=123456") != null) throw new AssertionError("badfp");`,
        '    System.out.println("XR_PAIR_OK");',
        "  }",
        "}",
      ].join("\n"),
      "utf8",
    );

    const coreDir = join(ROOT, "station-client-core/src/main/java/app/astranavi/core");
    const xrJavaDir = join(ROOT, "xr-app/src/main/java/app/astranavi/xr");
    execFileSync(
      tools.javac,
      [
        "--release",
        "17",
        "-Xlint:all",
        "-Werror",
        "-cp",
        tools.androidJar,
        "-d",
        outDir,
        join(coreDir, "PinnedTls.java"),
        join(coreDir, "PrivateMeshValidator.java"),
        join(coreDir, "StationWireHelper.java"),
        join(coreDir, "TokenVault.java"),
        join(xrJavaDir, "XrApprovalGuard.java"),
        join(xrJavaDir, "XrStationClient.java"),
        harnessFile,
      ],
      { encoding: "utf8" },
    );
    const runOut = execFileSync(
      tools.java,
      ["-cp", `${outDir}:${tools.androidJar}`, "XrPairHarness"],
      { encoding: "utf8" },
    );
    expect(runOut.trim()).toBe("XR_PAIR_OK");
  });

  it("4.2: recoverInterruptedProfileRestore preflights every copy before writing and retains journal on transient locks", async () => {
    // Case A: one valid copy + one missing copy -> ZERO writes in targetDataDir, journal moved aside.
    const rootA = await makeTemp("astra-w3-42a-");
    const dataA = join(rootA, "data");
    const backupsA = join(dataA, "pre-restore-backups");
    const snapAName = "r-11111111111111111111111111111111";
    const snapA = join(backupsA, snapAName);
    mkdirSync(snapA, { recursive: true });
    writeFileSync(join(dataA, "first.json"), '{"state":"new-first"}');
    writeFileSync(join(dataA, "second.json"), '{"state":"new-second"}');
    writeFileSync(join(snapA, "first.json"), '{"state":"old-first"}');
    // second.json deliberately missing from snapshot!
    writeFileSync(
      join(backupsA, RESTORE_JOURNAL_FILE),
      JSON.stringify({
        version: 1,
        snapshotDirName: snapAName,
        sealedCopies: false,
        hadFiles: ["first.json", "second.json"],
        staleSealedFiles: [],
        staleUnopenedFiles: [],
        restoreNames: ["first.json", "second.json"],
        staleUnderDataKey: [],
      }),
    );

    await expect(recoverInterruptedProfileRestore(dataA)).rejects.toThrow();
    expect(readFileSync(join(dataA, "first.json"), "utf8")).toBe('{"state":"new-first"}');
    expect(readFileSync(join(dataA, "second.json"), "utf8")).toBe('{"state":"new-second"}');
    const afterA = readdirSync(backupsA);
    expect(afterA).not.toContain(RESTORE_JOURNAL_FILE);
    expect(afterA.some((f) => /^restore-failed-\d+\.json$/.test(f))).toBe(true);

    // Case B: transient EBUSY keeps journal intact and retries cleanly once unlocked.
    const rootB = await makeTemp("astra-w3-42b-");
    const dataB = join(rootB, "data");
    const backupsB = join(dataB, "pre-restore-backups");
    const snapBName = "r-22222222222222222222222222222222";
    const snapB = join(backupsB, snapBName);
    mkdirSync(snapB, { recursive: true });
    const enc = new EncryptedStore({ dataDir: dataB, key: randomBytes(32) });
    writeFileSync(join(dataB, "a.enc"), "NEW_A");
    writeFileSync(join(dataB, "b.enc"), "NEW_B");
    writeFileSync(
      join(snapB, `a.enc${PRE_RESTORE_UNDER_DATA_KEY_SUFFIX}`),
      JSON.stringify(enc.seal(Buffer.from("OLD_A"), "a.enc")),
    );
    writeFileSync(
      join(snapB, `b.enc${PRE_RESTORE_UNDER_DATA_KEY_SUFFIX}`),
      JSON.stringify(enc.seal(Buffer.from("OLD_B"), "b.enc")),
    );
    writeFileSync(
      join(backupsB, RESTORE_JOURNAL_FILE),
      JSON.stringify({
        version: 1,
        snapshotDirName: snapBName,
        sealedCopies: true,
        hadFiles: ["a.enc", "b.enc"],
        staleSealedFiles: [],
        staleUnopenedFiles: [],
        restoreNames: ["a.enc", "b.enc"],
        staleUnderDataKey: [],
      }),
    );

    const origUnseal = enc.unseal.bind(enc);
    const unsealSpy = vi.spyOn(enc, "unseal").mockImplementation((raw, ctx) => {
      if (ctx === "b.enc") throw makeErrno("EBUSY", "resource busy");
      return origUnseal(raw, ctx);
    });
    await expect(recoverInterruptedProfileRestore(dataB, { encryptedStore: enc })).rejects.toThrow(
      /busy/i,
    );
    expect(readFileSync(join(dataB, "a.enc"), "utf8")).toBe("NEW_A");
    expect(readdirSync(backupsB)).toContain(RESTORE_JOURNAL_FILE);

    unsealSpy.mockRestore();
    const retried = await recoverInterruptedProfileRestore(dataB, { encryptedStore: enc });
    expect(retried.recovered).toBe(true);
    expect(retried.restoredFiles.sort()).toEqual(["a.enc", "b.enc"]);
    expect(readFileSync(join(dataB, "a.enc"), "utf8")).toBe("OLD_A");
    expect(readFileSync(join(dataB, "b.enc"), "utf8")).toBe("OLD_B");
    expect(readdirSync(backupsB)).not.toContain(RESTORE_JOURNAL_FILE);
  });

  it("4.3: transient lock on sealed reminders retries, never moves file aside, refuses overwrite while locked, and recovers cleanly", async () => {
    const dir = await makeTemp("astra-w3-43-");
    const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
    const file = join(dir, "reminders.json");
    const writer = new ReminderStore(file, () => undefined, { encryptedStore: enc });
    const due = new Date(Date.now() + 3_600_000);
    await writer.add("Keep this reminder safe", due);

    // 1. Sustained lock -> start() does not crash, no .unopened-* created, add() refuses overwrite.
    const origRead = enc.readEncrypted.bind(enc);
    let attempts = 0;
    const lockSpy = vi.spyOn(enc, "readEncrypted").mockImplementation(async (name) => {
      if (name === "reminders.enc") {
        attempts += 1;
        throw makeErrno("EBUSY", "AV scanner holding lock");
      }
      return origRead(name);
    });

    const lockedStore = new ReminderStore(file, () => undefined, { encryptedStore: enc });
    await lockedStore.start();
    expect(attempts).toBe(4); // initial + 3 retries
    expect(readdirSync(dir).filter((f) => f.includes(".unopened-"))).toEqual([]);
    await expect(lockedStore.add("Should fail while locked", due)).rejects.toThrow(/AV scanner/i);
    expect(readdirSync(dir).filter((f) => f.includes(".unopened-"))).toEqual([]);

    // Direct SealedDocument write after transient read failure also refuses to move aside or overwrite.
    const doc = new SealedDocument(file, enc);
    await expect(doc.read()).rejects.toThrow(/AV scanner/i);
    await expect(doc.write('{"version":1,"reminders":[]}')).rejects.toThrow(/transient read/i);
    expect(readdirSync(dir).filter((f) => f.includes(".unopened-"))).toEqual([]);

    // 2. Lock clears -> lockedStore retries on next add() and keeps original reminder intact!
    lockSpy.mockRestore();
    await lockedStore.add("New reminder after unlock", due);
    expect(lockedStore.list().map((r) => r.text).sort()).toEqual([
      "Keep this reminder safe",
      "New reminder after unlock",
    ]);

    // 3. SealedLog also refuses to move aside on wrapped transient errno cause.
    const log = new SealedLog(join(dir, "events.jsonl"));
    await log.useEncryptedStore(enc);
    await log.append('{"ok":true}\n');
    const log2 = new SealedLog(join(dir, "events.jsonl"));
    await log2.useEncryptedStore(enc);
    const wrappedSpy = vi.spyOn(enc, "readEncrypted").mockRejectedValue(
      new Error("Could not open sealed file", { cause: makeErrno("EBUSY", "locked") }),
    );
    await expect(log2.append('{"ok":false}\n')).rejects.toThrow();
    wrappedSpy.mockRestore();
    expect(readdirSync(dir).filter((f) => f.includes(".unopened-"))).toEqual([]);
  });

  it("4.5: WyomingMultiRoomBridgeServer streams >3 MiB TTS replies without cutoff and handles 300 small / 100 large audio-chunk bursts", async () => {
    const token = generateListenerToken();
    const longPcm = Buffer.alloc(3 * 1024 * 1024 + 12_345);
    for (let i = 0; i < longPcm.length; i += 1) {
      longPcm[i] = (i * 37 + 13) & 0xff;
    }

    let heardBytes = 0;
    let heardChunks = 0;
    const server = new WyomingMultiRoomBridgeServer({
      host: "127.0.0.1",
      port: 0,
      authToken: token,
      requestTimeoutMs: 15_000,
      onSynthesize: async () => ({
        audioPcm: longPcm,
        format: { rate: 24_000, width: 2, channels: 1 },
      }),
      onTranscribe: async (pcm) => {
        heardBytes = pcm.length;
        return { text: `heard:${pcm.length}` };
      },
    });
    const addr = await server.start();
    closers.push(() => server.stop());

    const client = new WyomingTcpClient(addr.host, addr.port, {
      authToken: token,
      maxResponseAudioBytes: 8 * 1024 * 1024,
    });
    closers.push(() => client.close());
    await client.connect();

    // 1. Outbound > 3 MiB TTS reply (> 65 s at 24 kHz mono 16-bit) arrives byte-for-byte intact.
    const synth = await client.synthesize("A very long spoken answer.");
    expect(synth.audioPcm.length).toBe(longPcm.length);
    expect(synth.audioPcm.equals(longPcm)).toBe(true);

    // 2. Inbound burst of 300 small audio-chunk frames (> 4x old 64-frame cutoff).
    const format = { rate: 16_000, width: 2, channels: 1 };
    const smallChunk = Buffer.alloc(800, 0x22);
    client.send({ type: "transcribe", data: { language: "en" } });
    client.send({ type: "audio-start", data: format });
    for (let i = 0; i < 300; i += 1) {
      heardChunks += 1;
      client.send({ type: "audio-chunk", data: format, payload: smallChunk });
    }
    client.send({ type: "audio-stop" });
    const smallTx = await client.nextEvent();
    expect(smallTx.type).toBe("transcript");
    expect(smallTx.data?.["text"]).toBe(`heard:${300 * 800}`);
    expect(heardChunks).toBe(300);
    expect(heardBytes).toBe(300 * 800);

    // 3. Inbound burst of 100 large audio-chunk frames (3.2 MB = 100 s at 16 kHz mono 16-bit).
    const largeChunk = Buffer.alloc(32_000, 0x11);
    client.send({ type: "transcribe", data: { language: "en" } });
    client.send({ type: "audio-start", data: format });
    for (let i = 0; i < 100; i += 1) {
      client.send({ type: "audio-chunk", data: format, payload: largeChunk });
    }
    client.send({ type: "audio-stop" });
    const largeTx = await client.nextEvent();
    expect(largeTx.type).toBe("transcript");
    expect(largeTx.data?.["text"]).toBe(`heard:${100 * 32_000}`);
  }, testLimit(30_000));
});
