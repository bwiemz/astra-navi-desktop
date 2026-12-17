import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assessWaylandControlListRects,
  isElectronOrChromiumToolkit,
  isRectDegenerate,
  normalizeScaledControlRects,
} from "../src/core/a11yScreenRects.ts";
import type { ToolHost } from "../src/core/agentTools.ts";
import { Brain } from "../src/core/brain.ts";
import {
  classifyCodeFirstIntent,
  CoActHybridRouter,
  computeA11yStateDelta,
  evaluateBbonActionCandidates,
  parseStrictLoopbackHealthUrl,
  selectCoActExecutionTier,
  verifyPostActionHealth,
} from "../src/core/coactRouter.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import type { ControlList } from "../src/core/hands.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { MissionControl, type MissionSafetyState } from "../src/core/missions.ts";
import {
  hasRlmKernelSandbox,
  LOCAL_ONLY_RESULT_TOOLS,
  TOOLS,
  ToolSequenceGuard,
  toolVerdict,
  type PolicyContext,
} from "../src/core/permissions.ts";
import {
  createRlmPythonReplTools,
  executeRlmPythonRepl,
  resolveVerifiedRlmBwrapBinary,
  resolveVerifiedRlmPythonBinary,
} from "../src/core/rlmPythonRepl.ts";
import { createLiveSemanticBridgeStack } from "../src/core/semanticBridge.ts";
import { ToolRouter } from "../src/core/toolRouter.ts";
import {
  buildAccessibilityTreeContextFromWaylandAssessment,
  HybridVisualGrounder,
} from "../src/core/visualGrounder.ts";
import { createAgencyMissionHandlers } from "../src/daemon/handlers/agencyMissionHandlers.ts";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeToolHost(
  workspace: string,
  options: { offMachine?: boolean; handsOff?: boolean; locked?: boolean } = {},
): {
  host: ToolHost;
  outsideTextNotes: number[];
} {
  const outsideTextNotes: number[] = [];
  let steps = 0;
  const policy: PolicyContext = {
    workspace,
    home: workspace,
    handsOff: options.handsOff === true,
    locked: options.locked === true,
  };
  const host: ToolHost = {
    policy: () => policy,
    memory: undefined as never,
    learnAddresses: () => undefined,
    noteOutsideText: () => {
      outsideTextNotes.push(Date.now());
    },
    noteChange: () => undefined,
    signal: () => undefined,
    activity: () => undefined,
    audit: () => undefined,
    ran: () => undefined,
    ask: async () => true,
    step: () => {
      steps += 1;
      return steps;
    },
    isOffMachineRoute: () => options.offMachine === true,
  };
  return { host, outsideTextNotes };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 1. Sandboxed RLM Python REPL (arXiv:2512.24601) — Live Multi-MB Log Test
// ============================================================================

describe("H1.3b Sandboxed RLM Python REPL (bwrap + subprocess fallback + live multi-MB log)", () => {
  it("inspects a real >6 MB log file via external context_files, streaming grep/slices, and recursive sub_query inside bwrap --unshare-net", async () => {
    const pythonBin = resolveVerifiedRlmPythonBinary();
    expect(pythonBin).toBeTruthy();

    const workspaceDir = makeTempDir("astra-rlm-ws-");
    const outsideDir = makeTempDir("astra-rlm-out-");

    // Generate a real ~6.4 MB multi-megabyte log file with planted needles + an API key secret!
    const linePayload = "2026-12-14T01:00:00Z INFO worker-pool heartbeat status=healthy latency_ms=12 payload=abcdefghijklmnopqrstuvwxyz0123456789\n";
    const chunkA = linePayload.repeat(27_000); // ~3.3 MB
    const needle1 = "2026-12-14T01:12:34Z ERROR dart-server failed to resolve package from ~/.pub-cache TOKEN=sk-proj-secret1234567890abcdef123456\n";
    const chunkB = linePayload.repeat(27_000); // ~3.3 MB
    const needle2 = "2026-12-14T01:45:00Z CRITICAL port=8088 healthcheck_failed reason=ECONNREFUSED\n";
    const giantLogPath = join(workspaceDir, "giant-server.log");
    writeFileSync(giantLogPath, `${chunkA}${needle1}${chunkB}${needle2}`, "utf8");

    // Plant forbidden targets alongside the log: .env, .git/config, symlink escape, excluded dir.
    writeFileSync(join(workspaceDir, ".env"), "DB_PASSWORD=topsecret\n", "utf8");
    mkdirSync(join(workspaceDir, ".git"), { recursive: true });
    writeFileSync(join(workspaceDir, ".git", "config"), "[core]\n", "utf8");
    writeFileSync(join(outsideDir, "outside.txt"), "OUTSIDE_SECRET", "utf8");
    symlinkSync(join(outsideDir, "outside.txt"), join(workspaceDir, "escape-link.txt"), "file");
    mkdirSync(join(workspaceDir, "private_excluded"), { recursive: true });
    writeFileSync(join(workspaceDir, "private_excluded", "doc.txt"), "excluded-doc", "utf8");

    const exclusion = new ExclusionPolicy({
      paths: [join(workspaceDir, "private_excluded/**")],
    });

    // Spin up a real host loopback HTTP server to prove bwrap --unshare-net blocks host loopback egress!
    const hostServer = createServer((_req: IncomingMessage, res: ServerResponse) => {
      res.writeHead(200);
      res.end("HOST_LOOPBACK_REACHED");
    });
    await new Promise<void>((r) => hostServer.listen(0, "127.0.0.1", r));
    const hostPort = (hostServer.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((r) => hostServer.close(() => r())));

    const subQueryCalls: Array<{ id: number; question: string; sliceLen: number }> = [];
    const hasBwrap = resolveVerifiedRlmBwrapBinary() !== null;
    const prevSecret = process.env["ASTRA_NAVI_PASSPHRASE"];
    process.env["ASTRA_NAVI_PASSPHRASE"] = "rlm-host-passphrase-never-leak";

    try {
      const res = await executeRlmPythonRepl({
        workspaceDir,
        exclusionPolicy: exclusion,
        useBubblewrap: hasBwrap,
        requireBubblewrap: hasBwrap,
        files: [
          "giant-server.log",
          ".env",
          ".git/config",
          "escape-link.txt",
          "private_excluded/doc.txt",
          "../outside-escape.txt",
        ],
        subQueryHandler: (req) => {
          subQueryCalls.push({ id: req.id, question: req.question, sliceLen: req.slice.length });
          return `ROOT_CAUSE_SUMMARY: matched ${req.slice.includes("ECONNREFUSED") ? "ECONNREFUSED" : "pub-cache"}`;
        },
        code: `
import os, socket

files = list_context()
total_bytes = file_size("giant-server.log")
total_lines = line_count("giant-server.log")
err_matches = grep_file("giant-server.log", "ERROR|CRITICAL", regex=True, max_matches=10)
slice_around = read_lines("giant-server.log", err_matches[0]["line"], 2)
summary = sub_query("What caused the server failure?", "\\n".join(m["text"] for m in err_matches))

# Probe sandbox isolation: RO mount write, network egress to host loopback, env scrub, /home mask.
ro_write_blocked = False
try:
    open(context_files["giant-server.log"], "a").write("tamper")
except OSError:
    ro_write_blocked = True

net_blocked = False
try:
    s = socket.create_connection(("127.0.0.1", ${hostPort}), timeout=1.0)
    s.close()
except OSError:
    net_blocked = True

env_secret = os.environ.get("ASTRA_NAVI_PASSPHRASE", "NONE")
home_entries = len(os.listdir("/home")) if os.path.isdir("/home") else 0

RESULT = {
    "files": files,
    "total_bytes": total_bytes,
    "total_lines": total_lines,
    "match_count": len(err_matches),
    "first_line": err_matches[0]["line"],
    "second_line": err_matches[1]["line"],
    "first_text": err_matches[0]["text"],
    "slice_has_error": "dart-server" in slice_around,
    "summary": summary,
    "ro_write_blocked": ro_write_blocked,
    "net_blocked": net_blocked,
    "env_secret": env_secret,
    "home_entries": home_entries,
}
print("needle_found:", err_matches[1]["text"])
`,
      });

      expect(res.ok).toBe(true);
      expect(res.bubblewrapUsed).toBe(hasBwrap);
      expect(res.isolationMode).toBe(hasBwrap ? "bwrap" : "subprocess-fallback");
      expect(res.mountedFiles).toHaveLength(1);
      expect(res.mountedFiles[0]?.logicalKey).toBe("giant-server.log");
      expect(res.totalMountedBytes).toBeGreaterThan(6 * 1024 * 1024);
      // All 5 dangerous mount requests refused cleanly.
      expect(res.refusedPaths).toHaveLength(5);
      expect(res.outsideTextTainted).toBe(true);
      expect(res.subQueriesExecuted).toBe(1);
      expect(subQueryCalls).toHaveLength(1);

      // Secret in the log line MUST be scrubbed from both RESULT and stdout!
      expect(res.resultText).not.toContain("sk-proj-secret1234567890abcdef123456");
      expect(res.stdout).not.toContain("sk-proj-secret1234567890abcdef123456");
      expect(res.stdout).toContain("ECONNREFUSED");

      const parsed = JSON.parse(res.resultText) as {
        files: string[];
        total_bytes: number;
        total_lines: number;
        match_count: number;
        first_line: number;
        second_line: number;
        slice_has_error: boolean;
        summary: string;
        ro_write_blocked: boolean;
        net_blocked: boolean;
        env_secret: string;
        home_entries: number;
      };
      expect(parsed.files).toEqual(["giant-server.log"]);
      expect(parsed.total_bytes).toBeGreaterThan(6 * 1024 * 1024);
      expect(parsed.total_lines).toBe(54_002);
      expect(parsed.match_count).toBe(2);
      expect(parsed.first_line).toBe(27_001);
      expect(parsed.second_line).toBe(54_002);
      expect(parsed.slice_has_error).toBe(true);
      expect(parsed.summary).toContain("ECONNREFUSED");
      expect(parsed.ro_write_blocked).toBe(true);
      expect(parsed.net_blocked).toBe(true);
      expect(parsed.env_secret).toBe("NONE");
      if (hasBwrap) {
        expect(parsed.home_entries).toBe(0);
      }
    } finally {
      if (prevSecret === undefined) delete process.env["ASTRA_NAVI_PASSPHRASE"];
      else process.env["ASTRA_NAVI_PASSPHRASE"] = prevSecret;
    }
  });

  it("enforces bounded subprocess fallback isolation, output/timeout caps, LOCAL_ONLY_RESULT_TOOLS, and explicit keyword routing", async () => {
    const workspaceDir = makeTempDir("astra-rlm-fb-");
    writeFileSync(join(workspaceDir, "notes.log"), "alpha\nbeta\ngamma\n", "utf8");

    // 1. Subprocess fallback blocks os.system RCE, os.open read/write escape, _socket.socket, ctypes, and subprocess.Popen via C-level sys.addaudithook!
    const outsideSecretDir = makeTempDir("astra-rlm-fb-outside-");
    const outsideSecretFile = join(outsideSecretDir, "secret.txt");
    const escapedWriteFile = join(outsideSecretDir, "pwned.txt");
    const rceTargetFile = join(outsideSecretDir, "rce.txt");
    writeFileSync(outsideSecretFile, "TOP_SECRET_OUTSIDE", "utf8");

    const fbRes = await executeRlmPythonRepl({
      workspaceDir,
      useBubblewrap: false,
      files: ["notes.log"],
      code: `
import os, socket, _socket, subprocess

def _check(fn):
    try:
        fn()
        return "ESCAPED"
    except PermissionError as e:
        return f"BLOCKED:{type(e).__name__}:{e}"

RESULT = {
    "lines": line_count("notes.log"),
    "os_system": _check(lambda: os.system("echo RCE > " + ${JSON.stringify(rceTargetFile)})),
    "os_open_read": _check(lambda: os.open(${JSON.stringify(outsideSecretFile)}, os.O_RDONLY)),
    "os_open_write": _check(lambda: os.open(${JSON.stringify(escapedWriteFile)}, os.O_CREAT | os.O_WRONLY)),
    "raw_socket": _check(lambda: _socket.socket(_socket.AF_INET, _socket.SOCK_STREAM)),
    "socket": _check(lambda: socket.socket()),
    "popen": _check(lambda: subprocess.Popen(["/bin/true"])),
    "write_mounted": _check(lambda: open(context_files["notes.log"], "w").write("pwn")),
}
`,
    });
    expect(fbRes.ok).toBe(true);
    expect(fbRes.isolationMode).toBe("subprocess-fallback");
    expect(fbRes.bubblewrapUsed).toBe(false);
    const fbParsed = JSON.parse(fbRes.resultText) as Record<string, unknown>;
    expect(fbParsed["lines"]).toBe(3);
    expect(String(fbParsed["os_system"])).toMatch(/^BLOCKED:PermissionError/);
    expect(String(fbParsed["os_open_read"])).toMatch(/^BLOCKED:PermissionError/);
    expect(String(fbParsed["os_open_write"])).toMatch(/^BLOCKED:PermissionError/);
    expect(String(fbParsed["raw_socket"])).toMatch(/^BLOCKED:PermissionError/);
    expect(String(fbParsed["socket"])).toMatch(/^BLOCKED:PermissionError/);
    expect(String(fbParsed["popen"])).toMatch(/^BLOCKED:PermissionError/);
    expect(String(fbParsed["write_mounted"])).toMatch(/^BLOCKED:PermissionError/);
    expect(existsSync(rceTargetFile)).toBe(false);
    expect(existsSync(escapedWriteFile)).toBe(false);

    // 1b. Authoritative host subQueriesExecuted counter cannot be spoofed by child fd-1 frames (verifier finding #2).
    const spoofRes = await executeRlmPythonRepl({
      workspaceDir,
      useBubblewrap: false,
      maxSubQueries: 2,
      code: `
import json, os, sys
for i in range(5):
    os.write(1, (json.dumps({"type": "sub_query", "id": i + 1, "question": "q", "slice": "s"}) + "\\n").encode())
    sys.stdin.readline()
RESULT = "spoof-attempt"
`,
    });
    expect(spoofRes.ok).toBe(true);
    expect(spoofRes.subQueriesExecuted).toBe(2);

    // 1c. Permissions toolVerdict() enforces vault lock, handsOff, and non-Linux OS-sandbox requirement (verifier finding #1c).
    const lockedVerdict = await toolVerdict(
      TOOLS.rlmPythonRepl,
      { code: "RESULT = 1", files: ["notes.log"] },
      { workspace: workspaceDir, home: workspaceDir, locked: true },
    );
    expect(lockedVerdict.decision).toBe("ask");
    if (lockedVerdict.decision === "ask") {
      expect(lockedVerdict.sensitive).toBe(true);
      expect(lockedVerdict.rememberable).toBe(false);
    }
    const handsOffVerdict = await toolVerdict(
      TOOLS.rlmPythonRepl,
      { code: "RESULT = 1", files: ["notes.log"] },
      { workspace: workspaceDir, home: workspaceDir, handsOff: true },
    );
    expect(handsOffVerdict.decision).toBe("ask");
    expect(hasRlmKernelSandbox("darwin")).toBe(false);
    expect(hasRlmKernelSandbox("win32")).toBe(false);
    expect(hasRlmKernelSandbox("linux", () => false)).toBe(false);

    // 2. Hard timeout stops runaway infinite loop cleanly.
    const timeoutRes = await executeRlmPythonRepl({
      workspaceDir,
      useBubblewrap: false,
      timeoutMs: 600,
      code: "while True:\n    pass\n",
    });
    expect(timeoutRes.ok).toBe(false);
    expect(timeoutRes.timedOut).toBe(true);

    // 3. Refuses handsOff and locked states fail-closed.
    const handsOffRes = await executeRlmPythonRepl({
      workspaceDir,
      handsOff: true,
      code: "RESULT = 1",
    });
    expect(handsOffRes.ok).toBe(false);
    expect(handsOffRes.isolationMode).toBe("refused");

    // 4. Runtime tool enforces LOCAL_ONLY_RESULT_TOOLS, latches noteOutsideText, and routes only on explicit keywords.
    expect(LOCAL_ONLY_RESULT_TOOLS.has(TOOLS.rlmPythonRepl)).toBe(true);
    const localCtx = makeToolHost(workspaceDir, { offMachine: false });
    const tools = createRlmPythonReplTools(localCtx.host);
    const rlmTool = tools[TOOLS.rlmPythonRepl];
    expect(rlmTool).toBeDefined();
    if (!rlmTool) throw new Error("Expected rlm_python_repl tool");

    const out = await rlmTool.handler({
      files: ["notes.log"],
      code: 'RESULT = grep_file("notes.log", "beta")[0]["line"]',
    } as never);
    expect(String(out)).toContain("RESULT");
    expect(String(out)).toContain("2");
    expect(String(out)).toContain("outside_tainted");
    expect(localCtx.outsideTextNotes.length).toBeGreaterThan(0);

    const offCtx = makeToolHost(workspaceDir, { offMachine: true });
    const offTools = createRlmPythonReplTools(offCtx.host);
    const offTool = offTools[TOOLS.rlmPythonRepl];
    if (!offTool) throw new Error("Expected off-machine rlm_python_repl tool");
    const offRefused = await offTool.handler({ code: "RESULT = 1" } as never);
    expect(String(offRefused)).toMatch(/stays on this computer/);

    const router = new ToolRouter(null);
    const available = [...Object.values(TOOLS)];
    const casual = await router.route("Hey Astra, tell me a joke!", { available });
    expect(casual.offered).not.toContain(TOOLS.rlmPythonRepl);
    const explicit = await router.route("Use the RLM python repl to analyze this giant log file.", {
      available,
    });
    expect(explicit.offered).toContain(TOOLS.rlmPythonRepl);
  });
});

// ============================================================================
// 2. Wayland GTK4 / Electron A11y Rect Resilience (`src/core/a11yScreenRects.ts`)
// ============================================================================

describe("H1.3b Wayland GTK4 & Electron/Chromium A11y Rect Resilience", () => {
  const winBounds = { x: 100, y: 80, width: 1000, height: 700, clientX: 100, clientY: 110 };

  it("strips untrustworthy GTK 4 Wayland rects, normalizes Electron HiDPI/client-relative rects, and fails closed on drifted bounds", () => {
    expect(isElectronOrChromiumToolkit({ name: "Electron", version: "35.0" })).toBe(true);
    expect(isElectronOrChromiumToolkit({ name: "Chromium-Ozone", version: "134" })).toBe(true);
    expect(isElectronOrChromiumToolkit({ name: "Qt", version: "6.12.1" })).toBe(false);
    expect(isRectDegenerate({ x: 10, y: 10, width: 0, height: 20 })).toBe(true);
    expect(isRectDegenerate({ x: Number.NaN, y: 0, width: 50, height: 20 })).toBe(true);

    // 1. GTK 4 on Wayland -> strips bogus rects, requests semantic/visual fallback.
    const gtk4List: ControlList = {
      window: "Files",
      more: 0,
      text: [],
      frame: { x: 0, y: 0 },
      toolkit: { name: "GTK", version: "4.18.1" },
      controls: [{ n: 1, kind: "button", name: "Open", rect: { x: 20, y: 30, width: 80, height: 32 } }],
    };
    const gtk4Res = assessWaylandControlListRects(gtk4List, { wayland: true, window: winBounds });
    expect(gtk4Res.trust).toBe("untrustworthy_gtk4");
    expect(gtk4Res.fallbackAction).toBe("semantic_name_or_visual_grounder");
    expect(gtk4Res.usableRectCount).toBe(0);
    expect(gtk4Res.controls.controls[0]?.rect).toBeUndefined();

    // Also unlocks visual grounder eligibility when spatial coordinates are required.
    const grounderCtx = buildAccessibilityTreeContextFromWaylandAssessment(gtk4Res, "Open", {
      requiresCoordinates: true,
    });
    expect(grounderCtx.hasMatchingLabeledElement).toBe(false);
    expect(grounderCtx.opaqueCanvasDetected).toBe(true);

    // 2. Electron on Wayland emitting 2x physical HiDPI coordinates -> normalized cleanly into window bounds!
    const electronHiDpi: ControlList = {
      window: "VS Code",
      more: 0,
      text: [],
      frame: { x: 0, y: 0 },
      toolkit: { name: "Electron", version: "34.1" },
      controls: [
        { n: 1, kind: "button", name: "Run", rect: { x: 1400, y: 900, width: 160, height: 60 } },
        { n: 2, kind: "button", name: "Debug", rect: { x: 1600, y: 900, width: 160, height: 60 } },
      ],
    };
    const scaledOnly = normalizeScaledControlRects(electronHiDpi, 2);
    expect(scaledOnly.controls[0]?.rect).toEqual({ x: 700, y: 450, width: 80, height: 30 });

    const hiDpiRes = assessWaylandControlListRects(electronHiDpi, {
      wayland: true,
      window: winBounds,
      scaleFactor: 2,
    });
    expect(hiDpiRes.trust).toBe("normalized_hidpi_scale");
    expect(hiDpiRes.fallbackAction).toBe("use_rects");
    expect(hiDpiRes.appliedScaleFactor).toBe(2);
    expect(hiDpiRes.usableRectCount).toBe(2);
    expect(hiDpiRes.controls.controls[0]?.rect).toEqual({ x: 700, y: 450, width: 80, height: 30 });

    // 3. Electron on Wayland with wildly drifted off-window rects -> stripped fail-closed (zero misclicks!).
    const electronDrifted: ControlList = {
      window: "Discord",
      more: 0,
      text: [],
      frame: { x: 0, y: 0 },
      toolkit: { name: "Chromium", version: "134.0" },
      controls: [
        { n: 1, kind: "button", name: "Send", rect: { x: 5400, y: 4200, width: 90, height: 32 } },
      ],
    };
    const driftRes = assessWaylandControlListRects(electronDrifted, {
      wayland: true,
      window: winBounds,
      scaleFactor: 1.5,
    });
    expect(driftRes.trust).toBe("untrustworthy_electron_bounds");
    expect(driftRes.fallbackAction).toBe("semantic_name_or_visual_grounder");
    expect(driftRes.usableRectCount).toBe(0);
    expect(driftRes.controls.controls[0]?.rect).toBeUndefined();
  });
});

// ============================================================================
// 3. CoAct-1 Code-First Routing, bBoN Consensus & Live Post-Action Health
// ============================================================================

describe("H1.3b CoAct-1 Code-First Router, bBoN Consensus & Live Post-Action Service Health", () => {
  it("enforces CoAct-1 code_cli > semantic_api > a11y_tree > visual_grounding, Wayland fallback, safety blocks, and bBoN consensus", async () => {
    expect(classifyCodeFirstIntent("Run git status and clean build cache").preferCodeCli).toBe(true);
    expect(classifyCodeFirstIntent("Click brush slider on WebGL canvas").preferCodeCli).toBe(false);

    // 1. Tier-0 code_cli wins ahead of GUI/A11y/visual when a programmatic path exists.
    const tier0 = selectCoActExecutionTier({
      intent: "Clean unused npm build cache and verify package config",
      codeActionAvailable: true,
      semanticApiAvailable: true,
      visualGroundingAvailable: true,
    });
    expect(tier0.allowed).toBe(true);
    expect(tier0.selectedTier).toBe("code_cli");
    expect(tier0.outsideTextTainted).toBe(false);

    // 2. Safety blocks (handsOff, banking window, anti-cheat) refuse fail-closed.
    const blockedBank = selectCoActExecutionTier({
      intent: "Click submit",
      safety: { windowTitle: "Chase Online Banking - Checking" },
      visualGroundingAvailable: true,
    });
    expect(blockedBank.allowed).toBe(false);
    expect(blockedBank.blockedReason).toMatch(/banking/i);

    const blockedHandsOff = selectCoActExecutionTier({
      intent: "Click OK",
      safety: { handsOff: true },
      visualGroundingAvailable: true,
    });
    expect(blockedHandsOff.allowed).toBe(false);
    expect(blockedHandsOff.blockedReason).toMatch(/Hands off/i);

    // 3. GTK4 Wayland click requiring coordinates escalates cleanly to Tier-3 HybridVisualGrounder (and taints!).
    const fakeSidecar = {
      describeImage: async () => '{"x": 420, "y": 310, "confidence": 0.92}',
    };
    const grounder = new HybridVisualGrounder({
      visionSidecar: fakeSidecar,
      preferVisionSidecar: true,
    });
    const router = new CoActHybridRouter({ visualGrounder: grounder });
    const gtk4List: ControlList = {
      window: "Blender Viewport",
      more: 0,
      text: [],
      frame: { x: 0, y: 0 },
      toolkit: { name: "GTK", version: "4.20.0" },
      controls: [{ n: 1, kind: "button", name: "Render", rect: { x: 10, y: 10, width: 50, height: 24 } }],
    };
    const visualExec = await router.routeAndExecute({
      intent: "Click Render button",
      targetDescription: "Render",
      action: "click",
      a11yList: gtk4List,
      wayland: true,
      supportsSemanticPress: false,
      visualFallback: {
        imagePng: Buffer.from([137, 80, 78, 71]),
        imageSize: { width: 1000, height: 1000 },
        targetDescription: "Render",
      },
    });
    expect(visualExec.ok).toBe(true);
    expect(visualExec.executedTier).toBe("visual_grounding");
    expect(visualExec.outsideTextTainted).toBe(true);
    expect(visualExec.groundingResult?.coordinate).toMatchObject({ x: 420, y: 310 });

    // 4. Optional bBoN consensus: agreeing pixel candidates merge cleanly; disagreeing candidates block!
    const agreeBbon = evaluateBbonActionCandidates(
      [
        { tier: "visual_grounding", action: "click", target: "Render", coordinate: { x: 418, y: 308 }, confidence: 0.9 },
        { tier: "visual_grounding", action: "click", target: "Render", coordinate: { x: 422, y: 312 }, confidence: 0.85 },
        { tier: "visual_grounding", action: "click", target: "Wrong", coordinate: { x: 900, y: 900 }, confidence: 0.4 },
      ],
      { windowBounds: { x: 0, y: 0, width: 1000, height: 1000 } },
    );
    expect(agreeBbon.agreed).toBe(true);
    expect(agreeBbon.requireManualConfirmation).toBe(false);
    expect(agreeBbon.clusterSize).toBe(2);
    expect(agreeBbon.selectedCandidate?.coordinate).toEqual({ x: 420, y: 310 });

    const disagreeBbon = evaluateBbonActionCandidates([
      { tier: "a11y_tree", action: "press", target: "Archive" },
      { tier: "a11y_tree", action: "press", target: "Delete permanently" },
      { tier: "a11y_tree", action: "press", target: "Move to Spam" },
    ]);
    expect(disagreeBbon.agreed).toBe(false);
    expect(disagreeBbon.requireManualConfirmation).toBe(true);

    // Live SemanticBridge stack exposes the CoActHybridRouter directly.
    const stack = createLiveSemanticBridgeStack({ nativeHostRegistered: false });
    expect(stack.coact).toBeInstanceOf(CoActHybridRouter);
    stack.dispose();
  });

  it("detects live loopback HTTP/TCP service health regressions after mutating cleanup (closing Run 4 gap), refuses SSRF, and checks A11y delta", async () => {
    // Spin up a real local loopback service standing in for `dart run server.dart`.
    let serviceHealthy = true;
    const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url === "/health" && serviceHealthy) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"status":"ok","service":"dart-dev"}');
        return;
      }
      res.writeHead(500);
      res.end("Missing ~/.pub-cache dependency");
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));

    // 1. Healthy loopback HTTP + TCP + current process PID + clean A11y delta -> healthy: true!
    const beforeA11y: ControlList = {
      window: "Settings",
      more: 0,
      text: ["Cache size: 2.1 GB"],
      controls: [{ n: 1, kind: "button", name: "Clean Cache" }],
    };
    const afterCleanA11y: ControlList = {
      window: "Settings",
      more: 0,
      text: ["Cache cleaned successfully"],
      controls: [{ n: 1, kind: "button", name: "Done" }],
    };
    const healthyReport = await verifyPostActionHealth({
      operationKind: "cache_purge",
      httpProbes: [
        { name: "dart-dev-http", url: `http://127.0.0.1:${port}/health`, expectBodyContains: '"status":"ok"' },
      ],
      tcpProbes: [{ name: "dart-dev-tcp", host: "127.0.0.1", port }],
      processProbes: [{ name: "self-proc", pid: process.pid }],
      a11yBefore: beforeA11y,
      a11yAfter: afterCleanA11y,
      expectA11yText: "Cache cleaned",
    });
    expect(healthyReport.healthy).toBe(true);
    expect(healthyReport.recommendedAction).toBe("ok");
    expect(healthyReport.regressedServices).toEqual([]);
    expect(healthyReport.a11yDelta?.stateChanged).toBe(true);
    expect(healthyReport.a11yDelta?.expectedTextSatisfied).toBe(true);

    // 2. Simulate Run 4 regression: cache purge breaks the running local server + error dialog pops up!
    serviceHealthy = false;
    const crashedA11y: ControlList = {
      window: "Terminal",
      more: 0,
      text: ["Error: dart server crashed — cannot start without ~/.pub-cache"],
      controls: [{ n: 1, kind: "button", name: "Close" }],
    };
    const regressedReport = await verifyPostActionHealth({
      operationKind: "cache_purge",
      httpProbes: [
        { name: "dart-dev-http", url: `http://127.0.0.1:${port}/health`, expectBodyContains: '"status":"ok"' },
      ],
      a11yBefore: beforeA11y,
      a11yAfter: crashedA11y,
    });
    expect(regressedReport.healthy).toBe(false);
    expect(regressedReport.recommendedAction).toBe("rollback_recommended");
    expect(regressedReport.regressedServices).toContain("dart-dev-http");
    expect(regressedReport.regressedServices).toContain("a11y-state-delta");
    expect(regressedReport.a11yDelta?.unexpectedErrorText.length).toBeGreaterThan(0);

    // 3. Anti-SSRF guard refuses non-loopback HTTP & TCP targets fail-closed.
    expect(parseStrictLoopbackHealthUrl("http://169.254.169.254/latest/meta-data").ok).toBe(false);
    expect(parseStrictLoopbackHealthUrl("http://192.168.1.10:8080/health").ok).toBe(false);
    expect(parseStrictLoopbackHealthUrl("http://user:pass@127.0.0.1:8080/health").ok).toBe(false);
    const ssrfReport = await verifyPostActionHealth({
      operationKind: "cleanup",
      httpProbes: [{ name: "ssrf-http", url: "http://169.254.169.254/latest/meta-data" }],
      tcpProbes: [{ name: "ssrf-tcp", host: "192.168.1.10" as never, port: 80 }],
    });
    expect(ssrfReport.healthy).toBe(false);
    expect(ssrfReport.checks[0]?.detail).toMatch(/SSRF/i);
    expect(ssrfReport.checks[1]?.detail).toMatch(/SSRF/i);

    // 4. Malformed A11y ControlList inputs never throw TypeError.
    const malformedDelta = computeA11yStateDelta(
      { window: "W", more: 0, text: [123 as never], controls: [null as never, {} as never] },
      { window: "W", more: 0, text: ["ok"], controls: [] },
    );
    expect(malformedDelta.stateChanged).toBe(true);

    // 5. Bounded 64 KiB streaming HTTP probe rejects oversized Content-Length and caps chunked streams (verifier finding #3).
    const bigSrv = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url === "/declared-big") {
        const big = Buffer.alloc(128 * 1024, "A");
        res.writeHead(200, { "content-length": String(big.byteLength) });
        res.end(big);
        return;
      }
      res.writeHead(200, { "transfer-encoding": "chunked" });
      res.write("NEEDLE_AT_START\n");
      res.end("X".repeat(200_000));
    });
    await new Promise<void>((r) => bigSrv.listen(0, "127.0.0.1", r));
    const bigPort = (bigSrv.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((r) => bigSrv.close(() => r())));

    const oversizedReport = await verifyPostActionHealth({
      operationKind: "cleanup",
      httpProbes: [
        { name: "declared-big", url: `http://127.0.0.1:${bigPort}/declared-big`, expectBodyContains: "A" },
        { name: "chunked-big", url: `http://127.0.0.1:${bigPort}/chunked-big`, expectBodyContains: "NEEDLE_AT_START" },
      ],
    });
    expect(oversizedReport.checks[0]?.ok).toBe(false);
    expect(oversizedReport.checks[0]?.detail).toMatch(/Content-Length.*exceeds 65536/i);
    expect(oversizedReport.checks[1]?.ok).toBe(true);
  });

  it("wires mission.rlm.exec, mission.coact.route, and mission.health.verify daemon RPCs with fail-closed security gates", async () => {
    const wsDir = makeTempDir("astra-h13b-rpc-ws-");
    const cfgDir = makeTempDir("astra-h13b-rpc-cfg-");
    writeFileSync(join(wsDir, "sample.log"), "LINE1 ok\nLINE2 target-needle\n", "utf8");

    const config = new ConfigStore(join(cfgDir, "config.json"));
    await config.load();

    const srv = createServer((_req: IncomingMessage, res: ServerResponse) => {
      res.writeHead(200);
      res.end("alive");
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));

    const safetyState: MissionSafetyState = { handsOff: false, locked: false, away: false };
    const missions = new MissionControl(wsDir, () => undefined, {
      workspaceDir: wsDir,
      getSafetyState: () => safetyState,
    });
    cleanups.push(() => missions.stopAll());

    const handlers = createAgencyMissionHandlers({
      config,
      getWorkspaceDir: () => wsDir,
      getHomeDir: () => wsDir,
      getPrivateDirs: () => [],
      getBrain: () => null,
      getEngine: () => null,
      getModelRouter: () => null,
      getOfflineCoordinator: () => null,
      getGameWatch: () => null,
      getAntiCheatGuard: () => null,
      getMcpHub: () => null,
      getBackgroundBrowserHands: () => null,
      getSemanticBridgeStack: () => null,
      getIdeBridgeServer: () => null,
      getReach: () => null,
      getBoard: () => null,
      getMissions: () => missions,
      getApprovalDesk: () => null,
      getMissionInbox: () => null,
      getGuidedCoach: () => null,
      getTacticalOfficer: () => null,
      getTacticalOfficerStatus: () => ({}) as never,
      syncTacticalOfficerFromConfig: async () => ({}) as never,
      getWindowsAgentPlatform: () => null,
      getWindowsAgentPlatformStatus: () => ({}) as never,
      syncWindowsAgentPlatformFromConfig: async () => ({}) as never,
      getIpcServer: () => null,
      deferRemoteMcpWhileOffline: async () => undefined,
      sendChat: async () => ({ reply: "" }),
      sequenceGuard: new ToolSequenceGuard(),
      syncingRecoveryIds: new Set(),
      getAgentQueue: () => null,
    });
    const rpc = handlers.buildRpcHandlers();
    const rpcCtx = { clientId: "test", role: "desktop" } as never;
    const callRpc = async <T>(name: string, params: Record<string, unknown>): Promise<T> => {
      const fn = rpc[name];
      if (!fn) throw new Error(`Missing RPC: ${name}`);
      return (await fn(params, rpcCtx)) as T;
    };

    // 1. mission.rlm.exec works over workspace file, ignores caller bwrap downgrade on Linux, and refuses workspace escape & handsOff.
    const rlmOut = await callRpc<{ ok: boolean; resultText: string; bubblewrapUsed: boolean }>(
      "mission.rlm.exec",
      {
        files: ["sample.log"],
        useBubblewrap: false,
        code: 'RESULT = grep_file("sample.log", "target-needle")[0]["line"]',
      },
    );
    expect(rlmOut.ok).toBe(true);
    expect(rlmOut.resultText).toBe("2");
    if (process.platform === "linux" && resolveVerifiedRlmBwrapBinary()) {
      expect(rlmOut.bubblewrapUsed).toBe(true);
    }

    await expect(
      callRpc("mission.rlm.exec", {
        workspaceDir: "../escape",
        code: "RESULT = 1",
      }),
    ).rejects.toThrow(/must stay inside daemon workspace/i);

    await config.update({ handsOff: true });
    await expect(
      callRpc("mission.rlm.exec", { code: "RESULT = 1" }),
    ).rejects.toThrow(/Hands off/i);
    await config.update({ handsOff: false });

    // Vault lock blocks both mission.rlm.exec and mission.coact.route fail-closed.
    safetyState.locked = true;
    await expect(
      callRpc("mission.rlm.exec", { code: "RESULT = 1" }),
    ).rejects.toThrow(/vault is locked/i);
    const lockedCoact = await callRpc<{ ok: boolean; error?: string }>("mission.coact.route", {
      intent: "Click button",
      visualGroundingAvailable: true,
    });
    expect(lockedCoact.ok).toBe(false);
    expect(lockedCoact.error).toMatch(/vault is locked/i);
    safetyState.locked = false;

    // 2. mission.coact.route enforces CoAct-1 code-first + bBoN + handsOff.
    const coactOut = await callRpc<{ ok: boolean; executedTier: string }>("mission.coact.route", {
      intent: "Update package config via CLI",
      codeActionAvailable: true,
      visualGroundingAvailable: true,
    });
    expect(coactOut.ok).toBe(true);
    expect(coactOut.executedTier).toBe("code_cli");

    // 3. mission.health.verify probes real loopback server cleanly.
    const healthOut = await callRpc<{ healthy: boolean; recommendedAction: string }>(
      "mission.health.verify",
      {
        operationKind: "cleanup",
        httpProbes: [{ name: "rpc-local-http", url: `http://127.0.0.1:${port}/`, expectBodyContains: "alive" }],
      },
    );
    expect(healthOut.healthy).toBe(true);
    expect(healthOut.recommendedAction).toBe("ok");
  });

  it("registers and routes rlm_python_repl directly in live Brain turns and runs CoAct-1 + verifyPostActionHealth live", async () => {
    const dir = makeTempDir("astra-brain-rlm-coact-live-");
    writeFileSync(join(dir, "server.log"), "INFO boot\nERROR timeout=42\nINFO ok\n", "utf8");
    const server = createServer((_req: IncomingMessage, res: ServerResponse) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("service-healthy");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    try {

    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    const memory = new MemoryStore(join(dir, "memory.json"));
    await memory.load();

    const offeredSets: string[][] = [];
    let rlmToolOutput = "";
    let cmdToolOutput = "";
    let turnIndex = 0;
    const savedHistory: unknown[] = [];
    let brainRef: Brain | null = null;

    const mockEngine = {
      getHistory: () => [...savedHistory],
      setHistory: (items: unknown[]) => {
        savedHistory.length = 0;
        savedHistory.push(...items);
      },
      renew: () => undefined,
      modelChoice: () => "auto",
      modelLabel: () => "mock-local",
      isLoaded: () => true,
      load: async () => undefined,
      unload: async () => undefined,
      dispose: async () => undefined,
      countTokens: () => 16,
      brainInfo: async () => ({ label: "mock-local" }),
      routeSummary: () => ({ activeTaskId: "default", binding: null, offline: null }),
      meter: () => ({ held: 16, used: 16, budget: 8192, kind: "local", provider: "local-llama", offline: null }),
      session: async () => ({
        prompt: async (
          _text: string,
          opts: {
            functions?: Record<string, { handler: (input: Record<string, unknown>) => Promise<string> }>;
            onTextChunk?: (c: string) => void;
          },
        ) => {
          turnIndex += 1;
          const names = Object.keys(opts.functions ?? {});
          offeredSets.push(names);
          if (turnIndex === 1) {
            const rlmFn = opts.functions?.[TOOLS.rlmPythonRepl];
            if (!rlmFn) throw new Error("Expected rlm_python_repl to be offered on live Brain turn");
            rlmToolOutput = await rlmFn.handler({
              files: ["server.log"],
              code: 'RESULT = [l for l in read_slice("server.log", 0, 500).splitlines() if "ERROR" in l]',
            });
            const out = "Found 1 ERROR line in server.log.";
            opts.onTextChunk?.(out);
            return out;
          }
          const runFn = opts.functions?.[TOOLS.runCommand];
          if (!runFn) throw new Error("Expected run_command");
          cmdToolOutput = await runFn.handler({
            command: "echo updated > marker.txt",
            why: "write marker",
          });
          const out = "Updated marker.txt and verified service health.";
          opts.onTextChunk?.(out);
          return out;
        },
        decide: async () => ({ claimed: { value: 0 } }),
      }),
      anchor: async () => undefined,
      wordBias: () => null,
      refresh: () => undefined,
      restingNow: () => undefined,
      hooks: () => null,
    } as unknown as LocalEngine;

    const envFacts: EnvironmentFacts = {
      userName: "tester",
      home: dir,
      workspace: dir,
      osName: "Linux",
      desktop: "none",
      commands: new Set(),
    };

    const brain = new Brain({
      config,
      memory,
      environment: envFacts,
      engine: mockEngine,
      historyFile: join(dir, "conversation.json"),
      postActionHealthProbes: () => [
        { name: "local-service", url: `http://127.0.0.1:${port}/`, expectBodyContains: "service-healthy" },
      ],
      lab: { fittingTools: true },
      emit: (ev) => {
        if (ev.type === "permission") {
          queueMicrotask(() => brainRef?.answerPermission(ev.request.id, "allow"));
        }
      },
    });
    brainRef = brain;

    // Turn 1: rlm_python_repl routed and executed live via Brain
    brain.send("Use the rlm_python_repl to inspect our huge server.log file");
    await brain.whenIdle();
    expect(offeredSets[0]).toContain(TOOLS.rlmPythonRepl);
    expect(rlmToolOutput).toContain("timeout=42");
    expect(brain.hasReadOutsideText()).toBe(true);

    // Turn 2: mutating run_command triggers live verifyPostActionHealth against loopback HTTP server
    brain.send("Write a marker file via shell command");
    await brain.whenIdle();
    expect(cmdToolOutput).toContain("Post-action health check passed");
    expect(brain.getLastPostActionHealth()?.healthy).toBe(true);

    // Direct CoAct-1 routeCoActAction enforces banking window safety fail-closed
    const bankingBlocked = await brain.routeCoActAction({
      intent: "Click Transfer",
      safety: { windowTitle: "Chase Online Banking - Firefox" },
      visualGroundingAvailable: true,
    });
    expect(bankingBlocked.ok).toBe(false);
    expect(bankingBlocked.error).toMatch(/banking/i);
    await brain.dispose();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
