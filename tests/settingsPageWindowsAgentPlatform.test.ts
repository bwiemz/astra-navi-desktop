import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { testLimit } from "./helpers/testLimit.ts";
import { openSettingsPage } from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const MOCK_WIN_ENV: NodeJS.ProcessEnv = {
  SystemRoot: "C:\\Windows",
  LOCALAPPDATA: "C:\\Users\\Captain\\AppData\\Local",
  COMSPEC: "C:\\Windows\\System32\\cmd.exe",
};

const SYSTEM32_ODR = "C:\\Windows\\System32\\odr.exe";
const SYSTEM32_PS = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

const MOCK_ODR_JSON = JSON.stringify({
  servers: [
    {
      id: "windows-file-explorer-mcp",
      name: "File Explorer MCP",
      description: "Structured Windows File Explorer connector",
      version: "1.0.0",
      transport: "stdio",
      command: "C:\\Windows\\System32\\FileExplorerMcp.exe",
      args: [],
      packageIdentity: "MicrosoftWindows.Client.Core_cw5n1h2txyewy",
    },
    {
      id: "windows-settings-mcp",
      name: "Windows Settings MCP",
      description: "Structured Windows Settings connector",
      version: "1.0.0",
      transport: "stdio",
      command: "C:\\Windows\\System32\\SettingsMcp.exe",
      args: [],
      packageIdentity: "windows.immersivecontrolpanel_cw5n1h2txyewy",
    },
  ],
});

describe("Settings page — Windows Agent Platform & cross-OS Isolated Workspace panel", () => {
  it("defaults off in Settings, previews non-secret ODR manifest + MSIX snippet, durably exports outside dataDir, probes honest status, and toggles per-connector approvals", async () => {
    const page = await openSettingsPage({
      daemon: {
        windowsAgentPlatformOverride: {
          platform: "win32",
          env: MOCK_WIN_ENV,
          exists: (p) => p === SYSTEM32_ODR,
          skipMsixProbe: true,
          exec: async (program, args) => {
            if (program === SYSTEM32_PS) {
              return {
                stdout: JSON.stringify({
                  build: 26220,
                  policyDisabled: false,
                  policyAllowed: true,
                  agentAccountDetected: true,
                  featureKeysPresent: true,
                }),
                stderr: "",
              };
            }
            if (args[0] === "--version") return { stdout: "1.0.26220", stderr: "" };
            if (args[0] === "mcp" && args[1] === "list") return { stdout: MOCK_ODR_JSON, stderr: "" };
            return { stdout: "ok", stderr: "" };
          },
        },
      },
    });
    try {
      // Strictly default-off
      expect(page.input("winAgent-enabled").checked).toBe(false);
      expect(page.input("winAgent-register-outbound").checked).toBe(false);
      expect(page.input("winAgent-use-connectors").checked).toBe(false);
      expect(page.input("winAgent-agent-workspace-optin").checked).toBe(false);
      expect(page.input("winAgent-fallback-constrained").checked).toBe(false);
      expect(page.isShown("winAgent-manifest-preview")).toBe(false);

      // Preview ODR manifest & MSIX snippet (never leaks secrets)
      page.click("winAgent-preview-manifest");
      await page.settle();
      expect(page.isShown("winAgent-manifest-preview")).toBe(true);
      const previewText = page.text("winAgent-manifest-preview");
      expect(previewText).toContain("astra-navi-mcp");
      expect(previewText).toContain("memory_search");
      expect(previewText).toContain("com.microsoft.windows.ai.mcpServer");
      expect(previewText).toContain("odr.exe mcp add --uri http://127.0.0.1:47823/mcp");

      // Refuses exporting ODR manifest inside dataDir()
      page.electron.dialog.save.push({
        canceled: false,
        filePath: join(page.dataDir, "manifest.json"),
      });
      page.click("winAgent-export-manifest");
      await page.settle();
      expect(page.stamp().failed).toBe(true);

      // Durably exports ODR manifest outside dataDir()
      const exportPath = join(page.dataDir, "..", "astra-navi-mcp.odr-manifest.json");
      page.electron.dialog.save.push({ canceled: false, filePath: exportPath });
      page.click("winAgent-export-manifest");
      await page.settle();
      expect(page.stamp().failed).toBe(false);
      const exported = JSON.parse(await readFile(exportPath, "utf8")) as {
        name: string;
        _meta: Record<string, unknown>;
      };
      expect(exported.name).toBe("astra-navi-mcp");
      expect(exported._meta["com.microsoft.windows"]).toBeDefined();

      // Probe ODR & Workspace backends -> shows Windows 11 ODR ready, 2 connectors, and backend capability list
      page.click("winAgent-probe");
      await page.settle();
      expect(page.text("winAgent-odr-status")).toContain("Ready");
      expect(page.text("winAgent-connectors-list")).toContain("File Explorer MCP");
      expect(page.text("winAgent-connectors-list")).toContain("Windows Settings MCP");
      expect(page.isShown("winAgent-backends-list")).toBe(true);
      expect(page.text("winAgent-backends-list")).toContain("windows-agent-workspace");
      expect(page.text("winAgent-backends-list")).toContain("windows-constrained");

      // Enable master switch & approve File Explorer connector individually
      page.setChecked("winAgent-enabled", true);
      await page.settle();
      expect(page.config.value.windowsAgentPlatform.enabled).toBe(true);

      const approveBtns = [
        ...page.document.querySelectorAll("#winAgent-connectors-list button"),
      ] as unknown as Array<{ click(): void }>;
      expect(approveBtns.length).toBe(2);
      const firstApproveBtn = approveBtns[0];
      if (!firstApproveBtn) throw new Error("Expected approve button for File Explorer connector");
      firstApproveBtn.click();
      await page.settle();
      expect(page.config.value.windowsAgentPlatform.approvedConnectorIds).toEqual([
        "windows-file-explorer-mcp",
      ]);

      // Companion posture preset switches Windows Agent Platform back off cleanly
      const companionBtn = page.document.querySelector(
        '.posture-btn[data-posture="companion"]',
      ) as unknown as { click(): void } | null;
      companionBtn?.click();
      await page.settle();
      expect(page.config.value.windowsAgentPlatform.enabled).toBe(false);
      expect(page.config.value.windowsAgentPlatform.registerOutboundMcp).toBe(false);
      expect(page.config.value.windowsAgentPlatform.useBuiltinConnectors).toBe(false);
    } finally {
      await page.close();
    }
  }, testLimit(25_000));
});
