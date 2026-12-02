import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_TARGETS,
  createE2eSandbox,
  probeContractTarget,
  probeTargetModule,
  type E2eSandbox,
} from "../harness.ts";

interface RiskRulesModuleLike extends Record<string, unknown> {
  buildActionPreview?: (
    toolName: string,
    input: unknown,
    verdict?: Record<string, unknown>,
  ) => {
    irreversible: boolean;
    actionType: string;
    blastRadius: string;
  };
  classifyApprovalRisk?: (input: {
    toolName?: string;
    changesSomething: boolean;
    sensitive: boolean;
    detail?: string;
  }) => string;
}

interface PermissionsModuleLike extends Record<string, unknown> {
  TOOLS?: Record<string, string>;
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

describe("Tier 5 Adversarial — RiskRules ActionPreview & ApprovalRisk Alignment", () => {
  it("flags chmod/chown combined & --recursive flags as shell_destructive and aligns SQL DROP/TRUNCATE/DELETE with high-impact risk", async () => {
    await makeSandbox("t5-risk-align");
    const riskMod = await probeTargetModule<RiskRulesModuleLike>(
      "src/core/riskRules.ts",
      "RiskRules",
      ["buildActionPreview", "classifyApprovalRisk"],
    );
    const permsMod = await probeContractTarget<PermissionsModuleLike>(CONTRACT_TARGETS.permissions);
    const runCommandTool = permsMod.TOOLS?.["runCommand"] ?? "run_command";

    if (
      typeof riskMod.buildActionPreview !== "function" ||
      typeof riskMod.classifyApprovalRisk !== "function"
    ) {
      throw new Error("Missing buildActionPreview or classifyApprovalRisk.");
    }

    for (const cmd of [
      "chmod -Rf 777 ./dir",
      "chmod -fR 777 ./dir",
      "chmod --recursive 777 ./dir",
      "chown -Rh root ./dir",
      "chmod -v -Rf 777 ./dir",
    ]) {
      const preview = riskMod.buildActionPreview(runCommandTool, { command: cmd });
      expect(preview.irreversible, cmd).toBe(true);
      expect(preview.actionType, cmd).toBe("shell_destructive");
      expect(preview.blastRadius, cmd).toBe("directory");
      expect(
        riskMod.classifyApprovalRisk({
          toolName: runCommandTool,
          changesSomething: true,
          sensitive: false,
          detail: cmd,
        }),
        cmd,
      ).toBe("high-impact");
    }

    for (const sqlCmd of [
      "sqlite3 app.db 'DROP TABLE users;'",
      "psql -c 'TRUNCATE TABLE users;'",
      "psql -c 'DELETE FROM sessions;'",
      "mysql -e 'DROP DATABASE prod;'",
    ]) {
      const preview = riskMod.buildActionPreview(runCommandTool, { command: sqlCmd });
      expect(preview.irreversible, sqlCmd).toBe(true);
      expect(preview.actionType, sqlCmd).toBe("shell_destructive");
      expect(
        riskMod.classifyApprovalRisk({
          toolName: runCommandTool,
          changesSomething: true,
          sensitive: false,
          detail: sqlCmd,
        }),
        sqlCmd,
      ).toBe("high-impact");
    }

    // Negative control: quoted data in echo remains non-destructive modify
    const echoPreview = riskMod.buildActionPreview(runCommandTool, {
      command: 'echo "DROP TABLE users;"',
    });
    expect(echoPreview.irreversible).toBe(false);
    expect(echoPreview.actionType).toBe("other");
    expect(
      riskMod.classifyApprovalRisk({
        toolName: runCommandTool,
        changesSomething: true,
        sensitive: false,
        detail: 'echo "DROP TABLE users;"',
      }),
    ).toBe("modify");
  });
});
