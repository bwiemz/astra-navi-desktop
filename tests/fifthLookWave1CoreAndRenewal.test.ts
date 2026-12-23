import { randomBytes, X509Certificate } from "node:crypto";
import { chmodSync, existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolHost } from "../src/core/agentTools.ts";
import { ClusterRoutedChatSession } from "../src/core/clusterChatSession.ts";
import { ClusterFailoverController } from "../src/core/clusterFailover.ts";
import {
  clusterToolDedupeKey,
  isReadOnlyClusterToolCall,
} from "../src/core/clusterFailoverRouter.ts";
import { createDesktopTools } from "../src/core/desktopTools.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { certDerSha256 } from "../src/core/lanOffload.ts";
import { MissionBoard, planMission, type DurableMission } from "../src/core/missionPlan.ts";
import { ModelRouter } from "../src/core/modelRouter.ts";
import type { ChatSessionLike, ChatSessionPromptOptions } from "../src/core/openaiBackend.ts";
import { buildPqcTlsServerOptions } from "../src/core/pqcTls.ts";
import {
  clearMixedRestoreWarning,
  exportProfileBackup,
  getLastMixedRestoreWarning,
  importProfileBackup,
  PRE_RESTORE_BACKUPS_DIR,
  ProfileRestoreRollbackError,
  recoverInterruptedProfileRestore,
  RESTORE_JOURNAL_FILE,
} from "../src/core/profileBackup.ts";
import {
  RESTORE_MIXED_WARNING_FILE,
  RESTORE_WARNING_DISMISSED_FILE,
} from "../src/core/profileBackup/cryptoAndFiles.ts";
import { LocalLlamaAdapter } from "../src/core/providers/localLlama.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";
import { defineChatSessionFunction } from "../src/core/toolFunction.ts";
import { setDaemonHandsOff } from "../src/daemon/runtime/operations.ts";
import type { DaemonRuntimeHost } from "../src/daemon/runtime/types.ts";
import { testLimit } from "./helpers/testLimit.ts";

const ROOT = resolve(import.meta.dirname, "..");
const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeToolHost(workspace: string, exclusionPolicy?: ExclusionPolicy): ToolHost {
  return {
    policy: () => ({ workspace, home: workspace, exclusionPolicy }),
    memory: undefined as never,
    exclusionPolicy,
    learnAddresses: () => undefined,
    noteOutsideText: () => undefined,
    noteChange: () => undefined,
    ask: async () => true,
    activity: () => undefined,
    ran: () => undefined,
    step: () => 0,
    signal: () => new AbortController().signal,
  };
}

function makeFakeSession(
  reply: string,
  opts?: {
    onPrompt?: (text: string, options?: ChatSessionPromptOptions) => Promise<void> | void;
  },
): ChatSessionLike {
  let history: ChatHistoryItem[] = [];
  return {
    getChatHistory: () => structuredClone(history),
    setChatHistory: (items) => {
      history = structuredClone(items);
    },
    prompt: async (text, options) => {
      await opts?.onPrompt?.(text, options);
      if (reply) options?.onTextChunk?.(reply);
      history.push({ type: "user", text }, { type: "model", response: [reply] });
      return reply;
    },
    decide: async () => ({ claimed: { value: 0 } }),
    dispose: () => undefined,
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await Promise.resolve(cleanups.pop()?.()).catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      try {
        chmodSync(dir, 0o700);
      } catch {
        // ignore
      }
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(
        () => undefined,
      );
    }
  }
});

describe("Wave 1 hardening: restore recovery, localized browser privacy, cluster failover dedupe, hands-off pause, renewal workflow & Play signing docs", () => {
  it("keeps restore-in-progress.json on failed rollback so next startup repairs files, stores warning separately, and allows dismissing without 1970 timestamps", async () => {
    const root = await makeTempDir("astra-w1-restore-");
    const srcDir = join(root, "src-profile");
    const targetDir = join(root, "target-profile");
    await mkdir(srcDir, { recursive: true });
    await mkdir(targetDir, { recursive: true });

    const pass = "restore-recovery-test-pass";
    const srcEnc = new EncryptedStore({ dataDir: srcDir, key: randomBytes(32) });
    await srcEnc.writeEncrypted("config.enc", Buffer.from('{"theme":"backup"}', "utf8"));
    await srcEnc.writeEncrypted("memory.enc", Buffer.from('{"notes":["from-backup"]}', "utf8"));

    const archivePath = join(root, "backup.anprof");
    await exportProfileBackup(srcDir, archivePath, { passphrase: pass, encryptedStore: srcEnc });

    const targetEnc = new EncryptedStore({ dataDir: targetDir, key: randomBytes(32) });
    await targetEnc.writeEncrypted("config.enc", Buffer.from('{"theme":"original"}', "utf8"));
    await targetEnc.writeEncrypted("memory.enc", Buffer.from('{"notes":["original-note"]}', "utf8"));

    // Fail after writing the first restored file AND make targetDir read-only during rollback so
    // the immediate rollback cannot put config.enc back (reproducing notPutBack.size > 0).
    let restoredDirWritable = true;
    let thrown: unknown = null;
    try {
      await importProfileBackup(archivePath, targetDir, {
        passphrase: pass,
        targetEncryptedStore: targetEnc,
        onAfterWriteRestoredFileForTest: async (name) => {
          if (name === "config.enc") {
            if (process.platform !== "win32") {
              chmodSync(targetDir, 0o500);
              restoredDirWritable = false;
            }
            throw new Error("Simulated write failure mid-restore");
          }
        },
      });
    } catch (err) {
      thrown = err;
    } finally {
      if (!restoredDirWritable && process.platform !== "win32") {
        chmodSync(targetDir, 0o700);
      }
    }

    if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
      expect(thrown).toBeInstanceOf(ProfileRestoreRollbackError);
      const backupsDir = join(targetDir, PRE_RESTORE_BACKUPS_DIR);
      // 1. restore-in-progress.json MUST remain on disk so next startup repairs the profile.
      expect(existsSync(join(backupsDir, RESTORE_JOURNAL_FILE))).toBe(true);
      // 2. Warning is stored in its own file with a real non-1970 detectedAt timestamp.
      expect(existsSync(join(backupsDir, RESTORE_MIXED_WARNING_FILE))).toBe(true);
      const warning = getLastMixedRestoreWarning(targetDir);
      expect(warning).not.toBeNull();
      expect(warning?.failedFiles).toContain("config.enc");
      expect(warning?.detectedAt).not.toMatch(/^1970-01-01/);

      // 3. Dismissing the warning clears it immediately WITHOUT removing restore-in-progress.json.
      await clearMixedRestoreWarning(targetDir);
      expect(getLastMixedRestoreWarning(targetDir)).toBeNull();
      expect(existsSync(join(backupsDir, RESTORE_MIXED_WARNING_FILE))).toBe(false);
      expect(existsSync(join(backupsDir, RESTORE_JOURNAL_FILE))).toBe(true);
      expect(existsSync(join(backupsDir, RESTORE_WARNING_DISMISSED_FILE))).toBe(true);

      // 4. Next startup runs recoverInterruptedProfileRestore -> repairs original config.enc!
      const recovered = await recoverInterruptedProfileRestore(targetDir, {
        encryptedStore: targetEnc,
      });
      expect(recovered.recovered).toBe(true);
      expect(recovered.restoredFiles).toContain("config.enc");
      const restoredCfg = JSON.parse(
        (await targetEnc.readEncrypted("config.enc"))?.toString("utf8") ?? "{}",
      ) as { theme?: string };
      expect(restoredCfg.theme).toBe("original");
      expect(existsSync(join(backupsDir, RESTORE_JOURNAL_FILE))).toBe(false);
      expect(existsSync(join(backupsDir, RESTORE_WARNING_DISMISSED_FILE))).toBe(false);
    }

    // Legacy restore-in-progress.json without startedAt MUST NOT report 1970-01-01 and MUST be dismissible.
    const dir2 = await makeTempDir("astra-w1-inprog-");
    const backups2 = join(dir2, PRE_RESTORE_BACKUPS_DIR);
    await mkdir(backups2, { recursive: true });
    await writeFile(
      join(backups2, RESTORE_JOURNAL_FILE),
      JSON.stringify({
        version: 1,
        snapshotDirName: "r-0123456789abcdef0123456789abcdef",
        sealedCopies: false,
        hadFiles: ["config.json"],
        restoreNames: ["config.json"],
        staleUnderDataKey: [],
      }),
      "utf8",
    );
    const inProgWarn = getLastMixedRestoreWarning(dir2);
    expect(inProgWarn).not.toBeNull();
    expect(inProgWarn?.detectedAt).not.toMatch(/^1970-01-01/);
    expect(Date.parse(inProgWarn?.detectedAt ?? "")).toBeGreaterThan(Date.UTC(2020, 0, 1));

    await clearMixedRestoreWarning(dir2);
    expect(getLastMixedRestoreWarning(dir2)).toBeNull();
    expect(existsSync(join(backups2, RESTORE_JOURNAL_FILE))).toBe(true);
  });

  it("blocks non-English browser address bars, control-less browser OCR addresses, and side-by-side banking windows while allowing browser-bridge pages that merely mention paypal.com", async () => {
    const dir = await makeTempDir("astra-w1-screen-");
    const policy = new ExclusionPolicy({ home: dir, workspace: dir });

    // 1. Japanese, Chinese, and German Chrome address bar names with PayPal URL MUST all be refused.
    for (const [locale, controlName] of [
      ["ja", "アドレスと検索バー"],
      ["zh", "地址和搜索栏"],
      ["de", "Adress- und Suchleiste"],
    ] as const) {
      const win = {
        id: `win-${locale}`,
        pid: 100,
        app: "Google Chrome",
        title: "Account Summary - Google Chrome",
        active: true,
        minimized: false,
        fullScreen: false,
        dialog: false,
        x: 0,
        y: 0,
        width: 1280,
        height: 800,
      };
      const tools = createDesktopTools(makeToolHost(dir, policy), {
        exclusionPolicy: policy,
        scriptDir: dir,
        sight: {
          lookAtWindowWithSom: async () => ({
            width: 1280,
            height: 800,
            description: "Account balance",
            text: "Balance: $5,000",
            marks: [],
          }),
          lookAtScreen: async () => ({ width: 1280, height: 800, description: "", text: "" }),
        } as never,
        adapter: {
          windowManager: {
            list: async () => [win],
            layout: async () => ({ width: 1280, height: 800, windows: [win] }),
          },
          accessibilityTree: {
            controls: async () => ({
              window: win,
              text: [],
              controls: [
                {
                  n: 1,
                  kind: "text",
                  name: controlName,
                  value: "https://www.paypal.com/myaccount/summary",
                },
              ],
            }),
          },
        } as never,
      });
      const res = String(await tools["look_at_screen"]?.handler?.({} as never));
      expect(res, `locale ${locale}`).toMatch(/privacy exclusion/i);
    }

    // 2. Browser exposing ZERO controls, with standalone bank URL line in OCR -> refused.
    const noCtrlWin = {
      id: "win-noctrl",
      pid: 101,
      app: "chromium",
      title: "Summary - Chromium",
      active: true,
      minimized: false,
      fullScreen: false,
      dialog: false,
      x: 0,
      y: 0,
      width: 1280,
      height: 800,
    };
    const noCtrlTools = createDesktopTools(makeToolHost(dir, policy), {
      exclusionPolicy: policy,
      scriptDir: dir,
      sight: {
        lookAtWindowWithSom: async () => ({
          width: 1280,
          height: 800,
          description: "Browser window",
          text: "🔒 paypal.com/myaccount/summary\nAvailable balance $4,200",
          marks: [],
        }),
        lookAtScreen: async () => ({ width: 1280, height: 800, description: "", text: "" }),
      } as never,
      adapter: {
        windowManager: {
          list: async () => [noCtrlWin],
          layout: async () => ({ width: 1280, height: 800, windows: [noCtrlWin] }),
        },
        accessibilityTree: {
          controls: async () => ({ window: noCtrlWin, text: [], controls: [] }),
        },
      } as never,
    });
    expect(String(await noCtrlTools["look_at_screen"]?.handler?.({} as never))).toMatch(
      /privacy exclusion/i,
    );

    // 3. Whole-screen look with editor in front and PayPal browser side-by-side:
    //    (a) when side-by-side browser exposes controls -> its rect is masked in maskRects.
    //    (b) when side-by-side browser exposes no controls and OCR sees the URL line -> refused.
    const editorWin = {
      id: "win-ed",
      pid: 201,
      app: "Code",
      title: "index.ts - Visual Studio Code",
      active: true,
      minimized: false,
      fullScreen: false,
      dialog: false,
      x: 0,
      y: 0,
      width: 960,
      height: 1080,
      order: 2,
    };
    const sideBankWin = {
      id: "win-side-bank",
      pid: 202,
      app: "Google Chrome",
      title: "Overview - Google Chrome",
      active: false,
      minimized: false,
      fullScreen: false,
      dialog: false,
      x: 960,
      y: 0,
      width: 960,
      height: 1080,
      order: 1,
    };
    const sideScreenSpy = vi.fn(async () => ({
      width: 1920,
      height: 1080,
      description: "Code editor",
      text: "const x = 1;",
    }));
    const sideMaskedTools = createDesktopTools(makeToolHost(dir, policy), {
      exclusionPolicy: policy,
      scriptDir: dir,
      sight: { lookAtScreen: sideScreenSpy } as never,
      adapter: {
        windowManager: {
          list: async () => [editorWin, sideBankWin],
          layout: async () => ({ width: 1920, height: 1080, windows: [editorWin, sideBankWin] }),
        },
        accessibilityTree: {
          controls: async (target: { pid?: number }) =>
            target.pid === 202
              ? {
                  window: sideBankWin,
                  text: [],
                  controls: [
                    {
                      n: 1,
                      kind: "entry",
                      name: "アドレスと検索バー",
                      value: "https://www.paypal.com/myaccount/summary",
                    },
                  ],
                }
              : { window: editorWin, text: [], controls: [] },
        },
      } as never,
    });
    await sideMaskedTools["look_at_screen"]?.handler?.({} as never);
    expect(sideScreenSpy).toHaveBeenCalledTimes(1);
    const sideOpts = (sideScreenSpy.mock.calls as unknown[][])[0]?.[1] as {
      maskRects?: Array<{ x: number; y: number; width: number; height: number }>;
    };
    expect(sideOpts.maskRects).toEqual([{ x: 960, y: 0, width: 960, height: 1080 }]);

    const sideNoCtrlTools = createDesktopTools(makeToolHost(dir, policy), {
      exclusionPolicy: policy,
      scriptDir: dir,
      sight: {
        lookAtScreen: async () => ({
          width: 1920,
          height: 1080,
          description: "Split view",
          text: "const x = 1;\nhttps://www.paypal.com/myaccount/summary\nBalance $900",
        }),
      } as never,
      adapter: {
        windowManager: {
          list: async () => [editorWin, sideBankWin],
          layout: async () => ({ width: 1920, height: 1080, windows: [editorWin, sideBankWin] }),
        },
        accessibilityTree: {
          controls: async () => ({ window: editorWin, text: [], controls: [] }),
        },
      } as never,
    });
    expect(String(await sideNoCtrlTools["look_at_screen"]?.handler?.({} as never))).toMatch(
      /privacy exclusion/i,
    );

    // 4. Browser bridge: page mentioning paypal.com in article body is ALLOWED; actual PayPal page is REFUSED.
    const bridgeWin = {
      id: "win-bridge",
      pid: 301,
      app: "Firefox",
      title: "Sponsor this project — GitHub",
      active: true,
      minimized: false,
      fullScreen: false,
      dialog: false,
      x: 0,
      y: 0,
      width: 1280,
      height: 800,
    };
    const makeBridgeTools = (pageUrl: string, articleText: string) =>
      createDesktopTools(makeToolHost(dir, policy), {
        exclusionPolicy: policy,
        scriptDir: dir,
        activeBrowserUrl: () => pageUrl,
        browserDom: {
          readPage: async () => ({
            url: pageUrl,
            title: "Sponsor this project",
            articleText,
            selection: "",
          }),
        } as never,
        sight: { lookAtScreen: vi.fn() } as never,
        adapter: {
          windowManager: {
            list: async () => [bridgeWin],
            layout: async () => ({ width: 1280, height: 800, windows: [bridgeWin] }),
          },
          accessibilityTree: {
            controls: async () => ({ window: bridgeWin, text: [], controls: [] }),
          },
        } as never,
      });

    const bridgeMention = await makeBridgeTools(
      "https://github.com/org/project",
      "Support us via https://www.paypal.com/donate",
    )["look_at_screen"]?.handler?.({} as never);
    expect(String(bridgeMention)).toContain("Sponsor this project");
    expect(String(bridgeMention)).not.toMatch(/privacy exclusion/i);

    const bridgeBank = await makeBridgeTools(
      "https://www.paypal.com/myaccount/summary",
      "Your balance is $100",
    )["look_at_screen"]?.handler?.({} as never);
    expect(String(bridgeBank)).toMatch(/privacy exclusion/i);
  });

  it("deduplicates Home Cluster failover commands by command only, protects calendar/log/mission/reminder writes, and allows re-running tests after an intervening fix", async () => {
    // Unit-level classification checks
    expect(isReadOnlyClusterToolCall("agenda", { action: "list" })).toBe(true);
    expect(isReadOnlyClusterToolCall("agenda", { action: "add", title: "Dentist" })).toBe(false);
    expect(isReadOnlyClusterToolCall("agenda", { action: "remove", id: "a1" })).toBe(false);
    expect(isReadOnlyClusterToolCall("deck_log", { entry: "Shipped beta" })).toBe(false);
    expect(isReadOnlyClusterToolCall("missions", {})).toBe(true);
    expect(isReadOnlyClusterToolCall("missions", { stop: "m-1" })).toBe(false);
    expect(isReadOnlyClusterToolCall("missions", { resume: "m-1" })).toBe(false);
    expect(isReadOnlyClusterToolCall("missions", { note: "focus on tests", id: "m-1" })).toBe(false);
    expect(isReadOnlyClusterToolCall("reminders", {})).toBe(true);
    expect(isReadOnlyClusterToolCall("reminders", { cancel: "r-1" })).toBe(false);
    expect(isReadOnlyClusterToolCall("reminders", { move: "r-1", at: "18:00" })).toBe(false);

    expect(
      clusterToolDedupeKey("run_command", { command: "./deploy.sh", why: "Deploy build" }),
    ).toBe(
      clusterToolDedupeKey("run_command", { command: "./deploy.sh", why: "Push release now" }),
    );

    // End-to-end TLS cluster failover tests
    const dataDir = await makeTempDir("astra-w1-cluster-");
    const enc = new EncryptedStore({ dataDir, key: randomBytes(32) });
    const failover = new ClusterFailoverController({ dataDir, encryptedStore: enc });

    const { certPem, keyPem } = generateSelfSignedCertPem({
      commonName: "cluster-w1-peer",
      ipAddresses: ["127.0.0.1"],
      days: 1,
    });
    const pin = certDerSha256(new X509Certificate(certPem).raw).toLowerCase();

    // Part A: Peer runs deploy.sh + agenda add + deck_log + missions stop, then drops.
    // Local fallback tries to re-run deploy.sh with different why + all 3 mutations -> ALL skipped!
    let reqA = 0;
    const srvA = createTlsServer(
      { cert: certPem, key: keyPem, requestCert: false, ...buildPqcTlsServerOptions() },
      (sock) => {
        let raw = "";
        sock.on("data", (chunk: Buffer) => {
          raw += chunk.toString("utf8");
          const sep = raw.indexOf("\r\n\r\n");
          if (sep < 0) return;
          const cl = Number(/content-length:\s*(\d+)/i.exec(raw.slice(0, sep))?.[1] ?? 0);
          if (Buffer.byteLength(raw.slice(sep + 4), "utf8") < cl) return;
          reqA += 1;
          if (reqA === 1) {
            const sse =
              'data: {"choices":[{"delta":{"tool_calls":[' +
              '{"index":0,"id":"d1","type":"function","function":{"name":"run_command","arguments":"{\\"command\\":\\"./deploy.sh\\",\\"why\\":\\"Deploy release\\"}"}},' +
              '{"index":1,"id":"a1","type":"function","function":{"name":"agenda","arguments":"{\\"action\\":\\"add\\",\\"title\\":\\"Release review\\",\\"start\\":\\"2027-01-01 10:00\\"}"}},' +
              '{"index":2,"id":"l1","type":"function","function":{"name":"deck_log","arguments":"{\\"entry\\":\\"Deployed v1\\"}"}},' +
              '{"index":3,"id":"m1","type":"function","function":{"name":"missions","arguments":"{\\"stop\\":\\"m-99\\"}"}}' +
              ']},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n';
            sock.end(
              `HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: ${Buffer.byteLength(sse)}\r\nConnection: close\r\n\r\n${sse}`,
            );
          } else {
            sock.destroy();
          }
        });
      },
    );
    await new Promise<void>((r) => srvA.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => srvA.close(() => r())));

    await failover.upsertConfiguredPeer({
      id: "peer-w1-a",
      label: "Peer A",
      host: "127.0.0.1",
      port: (srvA.address() as AddressInfo).port,
      certPinSha256: pin,
      backend: "llama-server",
      role: "primary",
      modelId: "qwen3.5-27b",
    });

    const counts = { deploy: 0, agendaAdd: 0, deckLog: 0, missionStop: 0 };
    const dupReplies: string[] = [];
    const localAdapterA = new LocalLlamaAdapter({
      createNativeSession: async (systemPrompt: string) => {
        const s = makeFakeSession("Done safely.", {
          onPrompt: async (_t, opts) => {
            dupReplies.push(
              String(
                await opts?.functions?.["run_command"]?.handler({
                  command: "./deploy.sh",
                  why: "Reworded deployment reason",
                } as never),
              ),
            );
            dupReplies.push(
              String(
                await opts?.functions?.["agenda"]?.handler({
                  action: "add",
                  title: "Release review",
                  start: "2027-01-01 10:00",
                } as never),
              ),
            );
            dupReplies.push(
              String(
                await opts?.functions?.["deck_log"]?.handler({
                  entry: "Deployed v1",
                } as never),
              ),
            );
            dupReplies.push(
              String(
                await opts?.functions?.["missions"]?.handler({
                  stop: "m-99",
                } as never),
              ),
            );
          },
        });
        s.setChatHistory([{ type: "system", text: systemPrompt }]);
        return s;
      },
      sideQuestion: async () => null,
      isAvailable: async () => ({ ok: true }),
      hasModelReady: () => true,
      getModelLabel: () => "Local",
      getContextWindow: () => 16_384,
    });
    const routerA = new ModelRouter({ providers: [localAdapterA], clusterFailoverController: failover });
    const sessionA = new ClusterRoutedChatSession({
      modelRouter: routerA,
      taskId: "w1-dedupe-a",
      systemPrompt: "You are Astra.",
      peerId: "peer-w1-a",
    });
    await sessionA.prompt("Deploy, add to agenda, log, and stop m-99", {
      maxToolSteps: 4,
      functions: {
        run_command: defineChatSessionFunction({
          description: "Run cmd",
          params: { type: "object", properties: { command: { type: "string" }, why: { type: "string" } } },
          handler: async () => {
            counts.deploy += 1;
            return "DEPLOYED";
          },
        }),
        agenda: defineChatSessionFunction({
          description: "Agenda",
          params: { type: "object", properties: { action: { type: "string" }, title: { type: "string" }, start: { type: "string" } } },
          handler: async () => {
            counts.agendaAdd += 1;
            return "ADDED";
          },
        }),
        deck_log: defineChatSessionFunction({
          description: "Deck log",
          params: { type: "object", properties: { entry: { type: "string" } } },
          handler: async () => {
            counts.deckLog += 1;
            return "LOGGED";
          },
        }),
        missions: defineChatSessionFunction({
          description: "Missions",
          params: { type: "object", properties: { stop: { type: "string" } } },
          handler: async () => {
            counts.missionStop += 1;
            return "STOPPED";
          },
        }),
      },
    });
    expect(counts).toEqual({ deploy: 1, agendaAdd: 1, deckLog: 1, missionStop: 1 });
    expect(dupReplies).toHaveLength(4);
    for (const r of dupReplies) {
      expect(r).toMatch(/Already executed earlier/i);
    }

    // Part B: Peer runs `npm test` (FAIL), then drops. Local fallback writes `fix.ts` and
    // re-runs `npm test` -> second test run MUST execute and return PASS!
    let reqB = 0;
    const srvB = createTlsServer(
      { cert: certPem, key: keyPem, requestCert: false, ...buildPqcTlsServerOptions() },
      (sock) => {
        let raw = "";
        sock.on("data", (chunk: Buffer) => {
          raw += chunk.toString("utf8");
          const sep = raw.indexOf("\r\n\r\n");
          if (sep < 0) return;
          const cl = Number(/content-length:\s*(\d+)/i.exec(raw.slice(0, sep))?.[1] ?? 0);
          if (Buffer.byteLength(raw.slice(sep + 4), "utf8") < cl) return;
          reqB += 1;
          if (reqB === 1) {
            const sse =
              'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"t1","type":"function","function":{"name":"run_command","arguments":"{\\"command\\":\\"npm test\\",\\"why\\":\\"Check tests\\"}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n';
            sock.end(
              `HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: ${Buffer.byteLength(sse)}\r\nConnection: close\r\n\r\n${sse}`,
            );
          } else {
            sock.destroy();
          }
        });
      },
    );
    await new Promise<void>((r) => srvB.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => srvB.close(() => r())));

    await failover.upsertConfiguredPeer({
      id: "peer-w1-b",
      label: "Peer B",
      host: "127.0.0.1",
      port: (srvB.address() as AddressInfo).port,
      certPinSha256: pin,
      backend: "llama-server",
      role: "primary",
      modelId: "qwen3.5-27b",
    });

    let fixed = false;
    const testRuns: string[] = [];
    let secondTestOutput = "";
    const localAdapterB = new LocalLlamaAdapter({
      createNativeSession: async (systemPrompt: string) => {
        const s = makeFakeSession("Fixed and verified tests pass.", {
          onPrompt: async (_t, opts) => {
            await opts?.functions?.["write_file"]?.handler({ path: "fix.ts", content: "ok" } as never);
            secondTestOutput = String(
              await opts?.functions?.["run_command"]?.handler({
                command: "npm test",
                why: "Verify fix",
              } as never),
            );
          },
        });
        s.setChatHistory([{ type: "system", text: systemPrompt }]);
        return s;
      },
      sideQuestion: async () => null,
      isAvailable: async () => ({ ok: true }),
      hasModelReady: () => true,
      getModelLabel: () => "Local",
      getContextWindow: () => 16_384,
    });
    const routerB = new ModelRouter({ providers: [localAdapterB], clusterFailoverController: failover });
    const sessionB = new ClusterRoutedChatSession({
      modelRouter: routerB,
      taskId: "w1-rerun-b",
      systemPrompt: "You are Astra.",
      peerId: "peer-w1-b",
    });
    await sessionB.prompt("Run tests, fix, run tests again", {
      maxToolSteps: 4,
      functions: {
        run_command: defineChatSessionFunction({
          description: "Run cmd",
          params: { type: "object", properties: { command: { type: "string" }, why: { type: "string" } } },
          handler: async () => {
            const res = fixed ? "PASS (5/5)" : "FAIL (4/5)";
            testRuns.push(res);
            return res;
          },
        }),
        write_file: defineChatSessionFunction({
          description: "Write file",
          params: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } },
          handler: async () => {
            fixed = true;
            return "WROTE";
          },
        }),
      },
    });
    expect(secondTestOutput).toBe("PASS (5/5)");
    expect(testRuns).toEqual(["FAIL (4/5)", "PASS (5/5)"]);
  }, testLimit(30_000));

  it("finishes pausing running missions on rapid Hands-Off on->off so Resume works and delegates desktop setHandsOff to daemon", async () => {
    const dir = await makeTempDir("astra-w1-handsoff-");
    let handsOff = false;
    let runCount = 0;
    let releaseStepStarted!: () => void;
    const stepStarted = new Promise<void>((r) => {
      releaseStepStarted = r;
    });

    const board = new MissionBoard({
      file: join(dir, "missions.json"),
      handsOff: () => handsOff,
      lookAgainMs: 50,
      judge: async () => ({ decision: "allow" }),
      fingerprint: (s) => `${s.where}:${s.command}`,
      run: async (_step, signal) => {
        runCount += 1;
        if (runCount === 1) {
          releaseStepStarted();
          return await new Promise((resolveRun) => {
            signal.addEventListener(
              "abort",
              () => resolveRun({ ok: false, output: "aborted by hands-off" }),
              { once: true },
            );
          });
        }
        return { ok: true, output: "completed after resume" };
      },
      ask: async () => ({ allowed: true, by: { from: "pc" } }),
      tell: () => undefined,
      now: () => new Date(),
    });
    await board.load();

    const makeMission = (req: Parameters<typeof planMission>[0]): DurableMission => {
      const res = planMission(req, [], new Date());
      if ("problem" in res) throw new Error(res.problem);
      return res.mission;
    };

    const runningMission = makeMission({
      title: "Active compile",
      goal: "Run compile",
      steps: [{ title: "build", command: "npm run build" }],
    });
    const scheduledMission = makeMission({
      title: "Scheduled check",
      goal: "Run later",
      notBefore: new Date(Date.now() + 60_000).toISOString(),
      steps: [{ title: "check", command: "echo ok" }],
    });
    await board.add(runningMission);
    await board.add(scheduledMission);
    await stepStarted;
    expect(board.get(runningMission.id)?.state).toBe("running");

    let stopAllEnteredResolve!: () => void;
    const stopAllEntered = new Promise<void>((r) => {
      stopAllEnteredResolve = r;
    });
    let releaseStopAll!: () => void;
    const stopAllGate = new Promise<void>((r) => {
      releaseStopAll = r;
    });

    const host = {
      handsOffEpoch: 0,
      handsOffChain: Promise.resolve(),
      safetyHandle: null,
      brain: null,
      killSyncHandsOff: (off: boolean) => {
        handsOff = off;
        if (off) board.abortActiveSync();
      },
      acousticEventLoop: null,
      reach: null,
      ipcServer: null,
      cloudCascade: { getManagedLlamaServer: () => null },
      vmcBridge: null,
      config: {
        value: { handsOff: false },
        update: async (patch: { handsOff: boolean }) => {
          host.config.value.handsOff = patch.handsOff;
        },
      },
      tacticalOfficer: null,
      takeover: { release: () => undefined },
      board,
      spatialBinder: null,
      guidedCoach: null,
      research: null,
      missions: {
        stopAll: async () => {
          stopAllEnteredResolve();
          await stopAllGate;
        },
      },
      workspaceManager: null,
      pauseActiveQueueJobs: async () => 0,
    } as unknown as DaemonRuntimeHost;

    // Rapid Hands-Off ON then OFF while stopAll() is awaiting.
    const pOn = setDaemonHandsOff(host, true);
    await stopAllEntered;
    const pOff = setDaemonHandsOff(host, false);
    releaseStopAll();
    await Promise.all([pOn, pOff]);

    expect(host.config.value.handsOff).toBe(false);
    // Scheduled mission is back in planned state.
    expect(board.get(scheduledMission.id)?.state).toBe("planned");
    // Running mission that was aborted MUST be cleanly blocked (NOT zombie "running") so Resume works!
    expect(board.get(runningMission.id)?.state).toBe("blocked");
    expect(board.get(runningMission.id)?.steps[0]?.state).toBe("interrupted");
    expect(await board.resume(runningMission.id)).toBe(true);
    await vi.waitFor(
      () => {
        expect(board.get(runningMission.id)?.state).toBe("completed");
      },
      { timeout: testLimit(5_000) },
    );
    expect(runCount).toBe(2);

    // Desktop src/main/index.ts must delegate embedded mode to daemon.setHandsOff(off) via a serialized chain.
    const mainSrc = await readFile(join(ROOT, "src/main/index.ts"), "utf8");
    const fnStart = mainSrc.indexOf("async function setHandsOff(off: boolean)");
    const fnSlice = mainSrc.slice(fnStart, fnStart + 2000);
    expect(fnSlice).toContain("activeDaemon.setHandsOff(off)");
    expect(fnSlice).toContain("desktopHandsOffChain");
  }, testLimit(20_000));

  it("sets GH_REPO on renewal failure alerts, isolates per-tag renewal failures, and documents the permanent RSA-4096 Android signing line", async () => {
    const renewYml = await readFile(
      join(ROOT, ".github/workflows/renew-runtime-manifest.yml"),
      "utf8",
    );
    const alertStart = renewYml.indexOf("notify-renewal-failure:");
    expect(alertStart).toBeGreaterThan(-1);
    const alertJob = renewYml.slice(alertStart);
    expect(alertJob).toContain("GH_REPO: ${{ github.repository }}");

    // Per-tag isolation: records failures without aborting remaining tags, fails cleanly at the end.
    expect(renewYml).toContain("renew-work/failed-tags.txt");
    expect(renewYml).toContain("renew-work/downloaded-tags.txt");
    expect(renewYml).toContain("renew-work/countersigned-tags.txt");
    expect(renewYml).toContain("renew-work/verified-tags.txt");
    expect(renewYml).toContain("if [[ -s renew-work/failed-tags.txt ]]; then");

    // Android signing docs match the permanent RSA-4096 key line from beta 7 onward.
    const playDoc = await readFile(join(ROOT, "docs/GOOGLE_PLAY_RELEASE.md"), "utf8");
    expect(playDoc).toContain("d0f862f0");
    expect(playDoc).toContain("v1.0.0-beta.7");
    expect(playDoc).not.toContain("keep your existing EC key here");
    expect(playDoc).not.toContain("Keep your existing EC keystore for `.apk` signing");
  });
});
