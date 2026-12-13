import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isReadOnlyCommand } from "../src/core/shell.ts";
import {
  buildPreviewWorkflow,
  deriveStepPreview,
  formatPreviewSummary,
  summarizeListing,
} from "../src/core/savedTaskPreview.ts";
import {
  WORKFLOW_ID_RE,
  WorkflowSpecSchema,
  WorkflowStepSchema,
} from "../src/core/workflowRecorder.ts";

const posix = { windows: false };
const step = (over: Record<string, unknown>) => WorkflowStepSchema.parse({ id: "s1", ...over });
const cmd = (c: string) => step({ tool: "run_command", args: { command: c } });
const remote = (machine: string, c: string, why: string) =>
  step({ tool: "remote", args: { action: "run", machine, command: c, why } });
const derive = (s: ReturnType<typeof step>) => deriveStepPreview(s, posix);

describe("deriveStepPreview", () => {
  it("turns find … -delete into the same find … -print", () => {
    expect(derive(cmd("find '/data/My Files' -type f -name '*.tmp' -mtime +30 -delete"))).toEqual({
      kind: "listing",
      tool: "run_command",
      args: { command: "find '/data/My Files' -type f -name '*.tmp' -mtime +30 -print" },
    });
  });
  it.each([
    "find /x -name '*.log' -exec rm {} \\;",
    "find /x -delete -print",
    "find /x -name a -delete; rm y",
    "find /x -printf '%p' -delete",
    "find /x -name a -delete | cat",
    'find /x -name "a;b" -delete && echo hi',
    "find /x -prune -o -name a -delete",
    "find /x -empty -delete",
    "find /x -name -delete",
    "find 'unterminated -delete",
  ])("refuses to guess a preview for %s", (c) => expect(derive(cmd(c))?.kind).toBe("none"));
  it("rm of explicit paths becomes du -sb of the same paths", () => {
    expect(derive(cmd("rm -rf /data/old '/data/a b'"))).toEqual({
      kind: "listing",
      tool: "run_command",
      args: { command: "du -sb -- /data/old '/data/a b'" },
    });
  });
  it("rm with an unquoted wildcard has no preview", () => {
    expect(derive(cmd("rm -f /data/*.part"))?.kind).toBe("none");
  });
  it("rm with a flag after a path has no preview", () => {
    expect(derive(cmd("rm /data/a -rf"))?.kind).toBe("none");
  });
  it("remote find on a machine keeps the machine", () => {
    expect(
      derive(
        remote("pve", "find /var/lib/vz/dump -name '*.zst' -mtime +14 -delete", "old backups"),
      ),
    ).toEqual({
      kind: "listing",
      tool: "remote",
      args: {
        action: "run",
        machine: "pve",
        command: "find /var/lib/vz/dump -name '*.zst' -mtime +14 -print",
        why: "Preview: old backups",
      },
    });
  });
  it("qm stop has no preview; ls changes nothing", () => {
    expect(derive(remote("pve", "qm stop 104", "stop VM"))?.kind).toBe("none");
    expect(derive(cmd("ls -la /data"))).toBeNull();
  });
  it("keeps a non-ASCII root byte-identical", () => {
    expect(derive(cmd("find '/data/写真 2024' -name '*.heic' -delete"))).toMatchObject({
      args: { command: "find '/data/写真 2024' -name '*.heic' -print" },
    });
  });
  it("keeps a '{{folder}}' blank in place", () => {
    expect(derive(cmd("find '{{folder}}' -name '*.iso' -delete"))).toMatchObject({
      args: { command: "find '{{folder}}' -name '*.iso' -print" },
    });
  });
  it("changes only the final -delete token, never other bytes", () => {
    expect(derive(cmd("find  /x   -name '*.a' -delete"))).toMatchObject({
      args: { command: "find  /x   -name '*.a' -print" },
    });
  });
  it("batch_organize with dryRun false previews as dryRun true", () => {
    const s = step({ tool: "batch_organize", args: { folder: "/d", dryRun: false } });
    expect(derive(s)).toEqual({
      kind: "listing",
      tool: "batch_organize",
      args: { folder: "/d", dryRun: true },
    });
    expect(derive(step({ tool: "batch_organize", args: { dryRun: true } }))).toBeNull();
  });
  it("a changing step with no known preview is none", () => {
    expect(derive(step({ tool: "write_file", args: { path: "/a", content: "x" } }))?.kind).toBe(
      "none",
    );
  });
  it("reads the command the way the runner does", () => {
    // Only step.command, no args.command: runs as run_command.
    expect(derive(step({ command: "find /x -name a -delete" }))).toMatchObject({
      kind: "listing",
      tool: "run_command",
      args: { command: "find /x -name a -print" },
    });
    expect(derive(step({ tool: "run_command", command: "find /x -name a -delete" }))).toMatchObject(
      { args: { command: "find /x -name a -print" } },
    );
    // args.command wins over step.command.
    expect(
      derive(step({ tool: "run_command", command: "rm /old", args: { command: "ls /x" } })),
    ).toBeNull();
    // remote reads step.action when args has none.
    expect(
      derive(
        step({ tool: "remote", action: "run", args: { machine: "pve", command: "qm stop 1" } }),
      )?.kind,
    ).toBe("none");
  });
  it("every derived listing is read-only by the shell's own rule", () => {
    for (const c of [
      "find '/data/My Files' -type f -name '*.tmp' -mtime +30 -delete",
      "find '/data/写真 2024' -name '*.heic' -delete",
      "find '{{folder}}' -name '*.iso' -delete",
      "rm -rf /data/old '/data/a b'",
    ]) {
      const p = derive(cmd(c));
      expect(p?.kind).toBe("listing");
      if (p?.kind === "listing")
        expect(isReadOnlyCommand(String(p.args["command"]), false)).toBe(true);
    }
  });
  it("reads run_command by the local rules, remote always by POSIX rules", () => {
    // Single quotes group words on a POSIX shell but are ordinary characters in cmd.exe.
    const c = "find '/data/a b' -name '*.tmp' -delete";
    expect(deriveStepPreview(cmd(c), { windows: true })?.kind).toBe("none");
    expect(deriveStepPreview(remote("pve", c, "w"), { windows: true })?.kind).toBe("listing");
  });
});

describe("buildPreviewWorkflow", () => {
  const wf = WorkflowSpecSchema.parse({
    id: "wf-1",
    slug: "cleanup",
    name: "Cleanup",
    version: 1,
    revisions: [
      {
        version: 1,
        createdAt: "2026-01-01T00:00:00Z",
        digest: "a".repeat(64),
        reason: "x",
        preChecks: [],
        steps: [{ id: "k", command: "rm /x" }],
        requiredCapabilities: [],
      },
    ],
    preChecks: [],
    steps: [
      { id: "look", tool: "run_command", args: { command: "ls /data" } },
      {
        id: "del",
        tool: "run_command",
        command: "find /d -name a -delete",
        args: { command: "find /d -name a -delete" },
      },
      { id: "stop", tool: "remote", action: "run", args: { machine: "pve", command: "qm stop 1" } },
    ],
    requiredCapabilities: [],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ratifiedAt: "2026-01-01T00:00:00Z",
    savedTask: {
      ownMachineOutsideText: false,
      approvedAt: "2026-01-01T00:00:00Z",
      approvedDigest: "b".repeat(64),
    },
  });
  it("keeps only listings, never a field that could fall back to the deleting text", () => {
    const { spec, previewOf } = buildPreviewWorkflow(wf, posix);
    expect(spec.status).toBe("active");
    expect(spec.savedTask).toBeUndefined();
    expect(spec.steps).toHaveLength(1);
    for (const s of spec.steps) {
      for (const k of [
        "command",
        "action",
        "selector",
        "preCheck",
        "postCheck",
        "expectedOutputPattern",
      ]) {
        expect(s).not.toHaveProperty(k);
      }
      expect(previewOf.get(s.id)).toBe("del");
    }
    expect(spec.steps[0]?.args).toEqual({ command: "find /d -name a -print" });
  });
  it("is a distinct, trusted spec whose only revision is the listing that cannot stand in for the task", () => {
    const { spec } = buildPreviewWorkflow(wf, posix);
    expect(spec.id).toBe("wf-1-preview");
    expect(spec.revisions).toHaveLength(1);
    expect(spec.revisions[0]?.steps).toEqual(spec.steps);
    expect(JSON.stringify(spec.revisions)).not.toContain("-delete");
    expect(spec.untrusted).toBe(false);
    expect(spec.imported).toBe(false);
    const long = buildPreviewWorkflow({ ...wf, id: "w".repeat(120) }, posix).spec.id;
    expect(long).toMatch(WORKFLOW_ID_RE);
    expect(long.endsWith("-preview")).toBe(true);
  });
});

describe("summarizeListing", () => {
  it("sums du output", async () => {
    expect(await summarizeListing("100\t/a\n250\t/b\n")).toEqual({
      lines: 2,
      firstLines: ["100\t/a", "250\t/b"],
      totalBytes: 350,
    });
  });
  it("clips lines and counts only non-empty ones", async () => {
    const s = await summarizeListing(`${"x".repeat(500)}\n\n/b\r\n`, { maxLines: 1 });
    expect(s.lines).toBe(2);
    expect(s.firstLines).toEqual(["x".repeat(200)]);
  });
  it("handles 100,000 lines quickly and boundedly", async () => {
    const out = Array.from({ length: 100_000 }, (_, i) => `/data/f${i}`).join("\n");
    const t = Date.now();
    const s = await summarizeListing(out, { localSizes: true });
    expect([s.lines, s.firstLines.length, s.totalBytes]).toEqual([100_000, 20, null]);
    expect(Date.now() - t).toBeLessThan(1000);
  });
  it("stats local paths for a total, skipping missing ones and links", async () => {
    const dir = await mkdtemp(join(tmpdir(), "preview-"));
    try {
      await writeFile(join(dir, "a"), "12345");
      await writeFile(join(dir, "b"), "1234567890");
      await symlink(join(dir, "b"), join(dir, "link"));
      const out = [join(dir, "a"), join(dir, "b"), join(dir, "link"), join(dir, "missing")].join(
        "\n",
      );
      expect((await summarizeListing(out, { localSizes: true })).totalBytes).toBe(15);
      expect((await summarizeListing(out)).totalBytes).toBeNull();
      expect((await summarizeListing(out, { localSizes: true, statCap: 3 })).totalBytes).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("formatPreviewSummary", () => {
  it("names each action, its count and size, or says no preview is possible", () => {
    const text = formatPreviewSummary("Cleanup", [
      {
        stepId: "del",
        exactAction: "find /d -name a -delete",
        preview: { lines: 25, firstLines: ["/d/a1", "/d/a2"], totalBytes: 2048 },
      },
      { stepId: "stop", exactAction: "qm stop 1 on pve", preview: "none" },
    ]);
    expect(text).toContain("Cleanup");
    expect(text).toContain("find /d -name a -delete");
    expect(text).toContain("25");
    expect(text).toContain("2.0 KB");
    expect(text).toContain("/d/a1");
    expect(text).toContain("qm stop 1 on pve");
    expect(text).toContain("no preview possible");
  });
});
