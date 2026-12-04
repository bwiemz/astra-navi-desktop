import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MemoryVisibility } from "../src/core/listenerSecurity.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const PRIVATE_TITLE = "Reply to Dana about TITLE_BIOPSY_RESULT";
const PRIVATE_TASK = "Summarise the email from Dana: TASK_EMAIL_DERIVED_FACT";
const PRIVATE_OUTPUT = "Dana wrote that OUTPUT_PRIVATE_DIAGNOSIS is confirmed.";
const API_TOKEN = "astra_tok_task_disclosure_1234567890";

async function enableLocalApi(
  daemon: AstraDaemon,
  scope: { namespaces: string[]; visibilities: MemoryVisibility[] },
): Promise<string> {
  const cfg = daemon.getConfigStore();
  await cfg.update({
    listeners: {
      ...cfg.value.listeners,
      localApi: {
        enabled: true,
        host: "127.0.0.1",
        port: 0,
        bearerToken: API_TOKEN,
        allowedNamespaces: scope.namespaces,
        allowedVisibilities: scope.visibilities,
      },
    },
  });
  await daemon.syncListenersFromConfig();
  const url = daemon.getListenersStatus().localApi.baseUrl;
  if (!url) throw new Error("Local API did not start");
  return url;
}

describe("GET /v1/tasks disclosure through a real AstraDaemon", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  it("returns job metadata only unless the token's memory scope already reaches every namespace and private visibility", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-task-disclosure-"));
    dirs.push(dir);
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    try {
      const queue = daemon.getAgentQueue();
      if (!queue) throw new Error("Expected the daemon's agent queue");
      await queue.enqueue({
        id: "private-mission-1",
        title: PRIVATE_TITLE,
        task: PRIVATE_TASK,
        run: async () => PRIVATE_OUTPUT,
      });
      for (let i = 0; i < 50; i += 1) {
        const job = await queue.get("private-mission-1");
        if (job?.state === "done") break;
        await new Promise((r) => setTimeout(r, 10));
      }
      expect((await queue.get("private-mission-1"))?.output).toBe(PRIVATE_OUTPUT);

      // Default Local API scope: default namespace, public + shared only.
      let url = await enableLocalApi(daemon, {
        namespaces: [""],
        visibilities: ["public", "shared"],
      });
      const scoped = await fetch(`${url}/v1/tasks`, {
        headers: { Authorization: `Bearer ${API_TOKEN}` },
      });
      expect(scoped.status).toBe(200);
      const scopedText = await scoped.text();
      const scopedBody = JSON.parse(scopedText) as {
        tasks: { id: string; state: string; contentWithheld?: boolean; hasOutput?: boolean }[];
      };
      const listed = scopedBody.tasks.find((t) => t.id === "private-mission-1");
      expect(listed?.state).toBe("done");
      expect(listed?.hasOutput).toBe(true);
      expect(listed?.contentWithheld).toBe(true);
      expect(scopedText).not.toContain("TITLE_BIOPSY_RESULT");
      expect(scopedText).not.toContain("TASK_EMAIL_DERIVED_FACT");
      expect(scopedText).not.toContain("OUTPUT_PRIVATE_DIAGNOSIS");

      // Private visibility alone, still limited to one namespace: still metadata only.
      url = await enableLocalApi(daemon, {
        namespaces: [""],
        visibilities: ["public", "shared", "private"],
      });
      const narrowText = await (
        await fetch(`${url}/v1/tasks`, { headers: { Authorization: `Bearer ${API_TOKEN}` } })
      ).text();
      expect(narrowText).toContain("private-mission-1");
      expect(narrowText).not.toContain("OUTPUT_PRIVATE_DIAGNOSIS");

      // A token whose memory scope already reaches everything sees the content.
      url = await enableLocalApi(daemon, {
        namespaces: ["*"],
        visibilities: ["public", "shared", "private"],
      });
      const fullText = await (
        await fetch(`${url}/v1/tasks`, { headers: { Authorization: `Bearer ${API_TOKEN}` } })
      ).text();
      expect(fullText).toContain("TITLE_BIOPSY_RESULT");
      expect(fullText).toContain("TASK_EMAIL_DERIVED_FACT");
      expect(fullText).toContain("OUTPUT_PRIVATE_DIAGNOSIS");
    } finally {
      await daemon.stop();
    }
  });
});
