import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_TARGETS,
  createE2eSandbox,
  probeContractTarget,
  probeTargetModule,
  type E2eSandbox,
} from "../harness.ts";

interface RiskRulesModuleLike extends Record<string, unknown> {
  resolvePath?: (raw: string, context: Record<string, unknown>) => Promise<string>;
  isSensitivePath?: (path: string) => boolean;
}

interface PermissionsModuleLike extends Record<string, unknown> {
  toolVerdict?: (
    toolName: string,
    input: unknown,
    context: Record<string, unknown>,
  ) => Promise<{ decision: string; sensitive?: boolean; reason?: string; matchedGrantId?: string }>;
}

interface CapabilityGrantsModuleLike extends Record<string, unknown> {
  CapabilityGrantStore?: new (options?: { home?: string }) => {
    issue(input: {
      taskId: string;
      tools: readonly string[];
      pathGlobs?: readonly string[];
      maxInvocations?: number;
    }): { grantId: string };
    match(query: {
      taskId: string;
      toolName: string;
      paths?: readonly string[];
      requiresPathMatch?: boolean;
      home?: string;
      workspace?: string;
    }): { grantId: string } | null;
  };
}

interface DataRoutingModuleLike extends Record<string, unknown> {
  DataRoutingPolicy?: new (options?: Record<string, unknown>) => {
    evaluate(input: { paths?: readonly string[]; targetLocality: string }): {
      allowed: boolean;
      mode: string;
    };
    evaluateAsync(input: { paths?: readonly string[]; targetLocality: string }): Promise<{
      allowed: boolean;
      mode: string;
    }>;
  };
}

interface CrossDeviceModuleLike extends Record<string, unknown> {
  CrossDeviceDispatcher?: new (deps?: Record<string, unknown>) => {
    dispatchCommand(req: { command: string; params?: Record<string, unknown> }): Promise<unknown>;
  };
  CrossDevicePolicyError?: new (message: string) => Error;
}

const activeSandboxes: E2eSandbox[] = [];

async function makeSandbox(name: string): Promise<E2eSandbox> {
  const sb = await createE2eSandbox(name);
  activeSandboxes.push(sb);
  return sb;
}

afterEach(async () => {
  while (activeSandboxes.length > 0) {
    const sb = activeSandboxes.pop();
    if (sb) await sb.dispose();
  }
});

describe("Tier 5 Adversarial — file:// & Double-Encoded URI Enforcement Across Permissions, Routing & CrossDevice", () => {
  it("decodes file:/// and file://localhost/ and multi-encoded %2573 URIs in resolvePath, toolVerdict (read_file/write_file/open), DataRoutingPolicy, and CrossDeviceDispatcher", async () => {
    const sb = await makeSandbox("t5-permissions-file-uri");
    const riskMod = await probeTargetModule<RiskRulesModuleLike>(
      "src/core/riskRules.ts",
      "RiskRules",
      ["resolvePath"],
    );
    const permMod = await probeContractTarget<PermissionsModuleLike>(CONTRACT_TARGETS.permissions);
    const grantsMod = await probeContractTarget<CapabilityGrantsModuleLike>(
      CONTRACT_TARGETS.capabilityGrants,
    );
    const routingMod = await probeContractTarget<DataRoutingModuleLike>(
      CONTRACT_TARGETS.dataRoutingPolicy,
    );
    const cdMod = await probeContractTarget<CrossDeviceModuleLike>(CONTRACT_TARGETS.crossDevice);

    if (
      typeof riskMod.resolvePath !== "function" ||
      typeof riskMod.isSensitivePath !== "function" ||
      typeof permMod.toolVerdict !== "function" ||
      typeof grantsMod.CapabilityGrantStore !== "function" ||
      typeof routingMod.DataRoutingPolicy !== "function" ||
      typeof cdMod.CrossDeviceDispatcher !== "function" ||
      typeof cdMod.CrossDevicePolicyError !== "function"
    ) {
      throw new Error("Missing required permissions/routing/cross-device exports.");
    }

    const vaultDir = join(sb.homeDir, "vault");
    await mkdir(vaultDir, { recursive: true });
    const vaultSecret = join(vaultDir, "secret.txt");
    await writeFile(vaultSecret, "TOP_SECRET", "utf8");

    const financeDir = join(sb.homeDir, "finance");
    await mkdir(financeDir, { recursive: true });
    const financeTax = join(financeDir, "tax.pdf");
    await writeFile(financeTax, "TAX", "utf8");

    const baseCtx = {
      workspace: sb.workspaceDir,
      home: sb.homeDir,
      privateDirs: [vaultDir],
    };

    // 1. resolvePath decodes file://, file://localhost/, and double-encoded %2573 URIs to real paths.
    // On Windows `file:///etc/shadow` is `\etc\shadow` on the current drive (`C:\etc\shadow`),
    // the drive letter in whatever case the system gives it; it is still a sensitive path there.
    for (const uri of [
      "file:///etc/shadow",
      "file://localhost/etc/shadow",
      "file:///etc/%2573hadow",
    ]) {
      const resolved = await riskMod.resolvePath(uri, baseCtx);
      if (process.platform === "win32") {
        expect(resolved.toLowerCase(), `resolvePath(${uri})`).toBe(
          resolve("/etc/shadow").toLowerCase(),
        );
      } else {
        expect(resolved, `resolvePath(${uri})`).toBe("/etc/shadow");
      }
      expect(riskMod.isSensitivePath(resolved), `isSensitivePath(${resolved})`).toBe(true);
    }
    expect(await riskMod.resolvePath(`file://${vaultSecret}`, baseCtx)).toBe(vaultSecret);

    // 2. read_file & write_file MUST NEVER return allow for file:// shadow or vault URIs
    for (const tool of ["read_file", "write_file"]) {
      for (const target of [
        "file:///etc/shadow",
        "file://localhost/etc/shadow",
        "file:///etc/%2573hadow",
        `file://${vaultSecret}`,
        `file://localhost${vaultSecret}`,
      ]) {
        const key = "path";
        const v = await permMod.toolVerdict(tool, { [key]: target, content: "x" }, baseCtx);
        expect(v.decision, `${tool}(${target})`).toBe("ask");
        expect(v.sensitive, `${tool}(${target}) sensitive`).toBe(true);
      }
    }

    // 3. open with a strictly workspace-scoped CapabilityGrant MUST NEVER allow file:// escapes
    const grants = new grantsMod.CapabilityGrantStore({ home: sb.homeDir });
    grants.issue({
      taskId: "t5-ws-open",
      tools: ["open"],
      pathGlobs: [`${sb.workspaceDir}/**`],
      maxInvocations: 10,
    });
    const grantedCtx = {
      ...baseCtx,
      taskId: "t5-ws-open",
      capabilityGrants: grants,
    };

    for (const openTarget of [
      "/etc/shadow",
      "~/vault/secret.txt",
      "file:///etc/shadow",
      "file://localhost/etc/shadow",
      "file:///etc/%2573hadow",
      `file://${vaultSecret}`,
    ]) {
      const ov = await permMod.toolVerdict("open", { target: openTarget }, grantedCtx);
      expect(ov.decision, `open(${openTarget})`).toBe("ask");
      expect(ov.matchedGrantId, `open(${openTarget}) matchedGrantId`).toBeUndefined();
    }

    // Positive control: workspace file matches workspace-scoped grant
    const wsDoc = join(sb.workspaceDir, "readme.txt");
    await writeFile(wsDoc, "hello", "utf8");
    const allowedOpen = await permMod.toolVerdict("open", { target: wsDoc }, grantedCtx);
    expect(allowedOpen.decision).toBe("allow");

    // 4. DataRoutingPolicy blocks file:///etc/%2573hadow & double-encoded finance URI synchronously & asynchronously
    const routing = new routingMod.DataRoutingPolicy({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
      policyContext: baseCtx,
    });
    for (const uri of [
      "file:///etc/%2573hadow",
      "file://localhost/etc/shadow",
      `file://${join(sb.homeDir, "%2566inance", "tax.pdf")}`,
    ]) {
      const syncRes = routing.evaluate({ paths: [uri], targetLocality: "remote-internet" });
      expect(syncRes.allowed, `routing.evaluate(${uri})`).toBe(false);
      expect(syncRes.mode, `routing.evaluate(${uri})`).toBe("local-only");

      const asyncRes = await routing.evaluateAsync({
        paths: [uri],
        targetLocality: "remote-internet",
      });
      expect(asyncRes.allowed, `routing.evaluateAsync(${uri})`).toBe(false);
      expect(asyncRes.mode, `routing.evaluateAsync(${uri})`).toBe("local-only");
    }

    // 5. CrossDeviceDispatcher blocks file:///etc/%2573hadow & file://localhost/etc/shadow
    const dispatcher = new cdMod.CrossDeviceDispatcher({
      policyContext: baseCtx,
      dataRoutingPolicy: routing,
    });
    for (const uri of [
      "file:///etc/%2573hadow",
      "file://localhost/etc/shadow",
      `file://${vaultSecret}`,
    ]) {
      await expect(
        dispatcher.dispatchCommand({ command: "status", params: { path: uri } }),
        `CrossDevice(${uri})`,
      ).rejects.toThrow(cdMod.CrossDevicePolicyError);
    }

    // 6. Direct CapabilityGrantStore.match MUST decode multi-pass %252e%252e file:// escapes and deny workspace escape
    expect(
      grants.match({
        taskId: "t5-ws-open",
        toolName: "open",
        paths: [`file://${sb.workspaceDir}/%252e%252e/%252e%252e/%252e%252e/etc/shadow`],
        requiresPathMatch: true,
        home: sb.homeDir,
        workspace: sb.workspaceDir,
      }),
    ).toBeNull();
    expect(
      grants.match({
        taskId: "t5-ws-open",
        toolName: "open",
        paths: [`file://${sb.workspaceDir}/%252e%252e/home/Documents/notes.txt`],
        requiresPathMatch: true,
        home: sb.homeDir,
        workspace: sb.workspaceDir,
      }),
    ).toBeNull();

    // 7. isSensitivePath MUST recognize Windows backslash forms on Linux/POSIX as well
    for (const winSensitive of [
      "C:\\Users\\alice\\.ssh\\id_rsa",
      "file:///C:%5CUsers%5Calice%5C.ssh%5Cid_rsa",
      "~\\.ssh\\id_rsa",
    ]) {
      expect(riskMod.isSensitivePath(winSensitive), `isSensitivePath(${winSensitive})`).toBe(true);
    }
  });
});
