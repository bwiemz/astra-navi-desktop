import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  listModuleTreeFilesSync,
  readModuleTree,
  readModuleTreeSync,
} from "./helpers/readModuleTree.ts";

const ROOT = join(import.meta.dirname, "..");

describe("readModuleTree helper for split-facade static guards", () => {
  it("expands standard stem-matched facades and explicit companion folders recursively", async () => {
    const expectedTrees: ReadonlyArray<{ facade: string; expectedMember: string }> = [
      { facade: "src/core/brain.ts", expectedMember: "src/core/brain/brainPromptAssembly.ts" },
      { facade: "src/daemon/runtime.ts", expectedMember: "src/daemon/runtime/operations.ts" },
      { facade: "src/core/engine.ts", expectedMember: "src/core/engine/sessionManager.ts" },
      { facade: "src/core/workflowRunner.ts", expectedMember: "src/core/workflowRunner/daemonSubsystem.ts" },
      { facade: "src/renderer/src/settings.ts", expectedMember: "src/renderer/src/settings/onboarding.ts" },
      { facade: "src/renderer/src/stage.ts", expectedMember: "src/renderer/src/stage/types.ts" },
      { facade: "src/renderer/src/main.ts", expectedMember: "src/renderer/src/main/stageBootstrap.ts" },
      { facade: "src/main/index.ts", expectedMember: "src/main/bootstrap/attachedAndDesktopEvents.ts" },
      { facade: "src/main/settingsIpc.ts", expectedMember: "src/main/settingsHandlers/diagnosticsUpdatesIpc.ts" },
    ];

    for (const { facade, expectedMember } of expectedTrees) {
      const files = listModuleTreeFilesSync(ROOT, facade);
      expect(files, facade).toContain(facade);
      expect(files.length, `${facade} should include extracted submodules`).toBeGreaterThan(1);
      expect(files, facade).toContain(expectedMember);
      const syncContent = readModuleTreeSync(ROOT, facade);
      const asyncContent = await readModuleTree(ROOT, facade);
      expect(asyncContent).toBe(syncContent);
      expect(syncContent.length).toBeGreaterThan(200);
    }
  });
});
