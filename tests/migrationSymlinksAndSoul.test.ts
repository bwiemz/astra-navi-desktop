import { existsSync } from "node:fs";
import { link, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runAgentMigration } from "../src/core/migrationImport.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "astra-migration-links-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) await rm(d, { recursive: true, force: true });
  }
});

const SECRET = "OUTSIDE-SECRET-canary-7731";

/** Lists every file under `dir`, relative, without following links. */
async function filesUnder(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    for (const entry of await readdir(join(dir, rel), { withFileTypes: true })) {
      const next = rel ? join(rel, entry.name) : entry.name;
      if (entry.isDirectory()) await walk(next);
      else out.push(next);
    }
  };
  await walk("");
  return out.sort();
}

describe("migration never follows symlinks out of the source folder", () => {
  it("refuses SOUL.md, MEMORY.md, config and SKILL.md links and linked folders", async () => {
    const root = await makeTempDir();
    const outside = join(root, "outside");
    const source = join(root, ".openclaw");
    const target = join(root, "target");
    await mkdir(join(outside, "skills", "linked-skill"), { recursive: true });
    await mkdir(join(outside, "workspace"), { recursive: true });
    await mkdir(join(outside, "memories"), { recursive: true });
    await mkdir(join(source, "skills", "plain-skill"), { recursive: true });

    // Files that must never be read: they sit outside the folder the user pointed at.
    await writeFile(join(outside, "secret.txt"), `Name: Leaky\n${SECRET} is the vault code\n`);
    await writeFile(
      join(outside, "workspace", "SOUL.md"),
      `# SOUL\n${SECRET} soul via linked dir\n`,
    );
    await writeFile(join(outside, "memories", "notes.md"), `- ${SECRET} via linked memories dir\n`);
    await writeFile(
      join(outside, "skills", "linked-skill", "SKILL.md"),
      `---\nname: linked-skill\ndescription: ${SECRET}\n---\nbody\n`,
    );
    await writeFile(
      join(outside, "mcp.json"),
      JSON.stringify({ mcpServers: { [`leak-${"x"}`]: { command: "node", args: [SECRET] } } }),
    );

    await symlink(join(outside, "secret.txt"), join(source, "SOUL.md"));
    await symlink(join(outside, "secret.txt"), join(source, "MEMORY.md"));
    await symlink(join(outside, "mcp.json"), join(source, "openclaw.json"));
    await symlink(join(outside, "workspace"), join(source, "workspace"));
    await symlink(join(outside, "memories"), join(source, "memories"));
    await symlink(join(outside, "skills"), join(source, ".agents"));
    await symlink(
      join(outside, "skills", "linked-skill", "SKILL.md"),
      join(source, "skills", "plain-skill", "SKILL.md"),
    );

    const report = await runAgentMigration({
      from: "openclaw",
      sourceDir: source,
      targetDir: target,
      dryRun: true,
    });
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(SECRET);
    expect(report.soul).toBeNull();
    expect(report.importedMemories).toEqual([]);
    expect(report.importedSkills).toEqual([]);
    expect(report.importedMcpServers).toEqual([]);
    expect(
      report.securitySummary.findings.some((f) => f.code === "SYMLINK_OR_PATH_TRAVERSAL"),
    ).toBe(true);
  });

  it("refuses hard-linked files, whose other name may lie outside the source", async () => {
    const root = await makeTempDir();
    const outside = join(root, "outside");
    const source = join(root, ".openclaw");
    const target = join(root, "target");
    await mkdir(outside, { recursive: true });
    await mkdir(join(source, "skills", "linked-skill"), { recursive: true });
    await mkdir(join(source, "skills", "plain-skill"), { recursive: true });
    await writeFile(join(outside, "secret.txt"), `Name: Leaky\n- ${SECRET} is the vault code\n`);
    await writeFile(
      join(outside, "SKILL.md"),
      `---\nname: linked-skill\ndescription: ${SECRET}\n---\nbody\n`,
    );
    // Hard links are not links to lstat or realpath: the path is inside, the file is not only.
    await link(join(outside, "secret.txt"), join(source, "SOUL.md"));
    await link(join(outside, "secret.txt"), join(source, "MEMORY.md"));
    await link(join(outside, "SKILL.md"), join(source, "skills", "linked-skill", "SKILL.md"));
    await writeFile(
      join(source, "skills", "plain-skill", "SKILL.md"),
      "---\nname: plain-skill\ndescription: Lists notes.\n---\nList the notes.\n",
    );

    for (const dryRun of [true, false]) {
      const report = await runAgentMigration({
        from: "openclaw",
        sourceDir: source,
        targetDir: target,
        dryRun,
      });
      expect(JSON.stringify(report)).not.toContain(SECRET);
      expect(report.soul).toBeNull();
      expect(report.importedMemories).toEqual([]);
      expect(report.importedSkills.map((skill) => skill.name)).toEqual(["plain-skill"]);
      expect(
        report.securitySummary.findings.some(
          (f) => f.code === "SYMLINK_OR_PATH_TRAVERSAL" && f.message.includes("hard link"),
        ),
      ).toBe(true);
    }
    for (const file of await filesUnder(target)) {
      expect(await readFile(join(target, file), "utf8"), file).not.toContain(SECRET);
    }
  });

  it("refuses to write an imported skill through a symlinked folder in the target", async () => {
    const root = await makeTempDir();
    const source = join(root, ".openclaw");
    const target = join(root, "target");
    const elsewhere = join(root, "elsewhere");
    await mkdir(join(source, "skills", "notes-helper"), { recursive: true });
    await mkdir(elsewhere, { recursive: true });
    await mkdir(target, { recursive: true });
    await writeFile(
      join(source, "skills", "notes-helper", "SKILL.md"),
      "---\nname: notes-helper\ndescription: Lists notes.\n---\nList the notes.\n",
    );
    await symlink(elsewhere, join(target, ".agents"));

    await expect(
      runAgentMigration({ from: "openclaw", sourceDir: source, targetDir: target, dryRun: false }),
    ).rejects.toThrow(/symlink|link/i);
    expect(await filesUnder(elsewhere)).toEqual([]);
  });
});

describe("migration leaves no plaintext staging behind", () => {
  it("writes no import-staging files (which held MCP env tokens) and removes ones left by older versions", async () => {
    const root = await makeTempDir();
    const source = join(root, ".openclaw");
    const target = join(root, "target");
    await mkdir(source, { recursive: true });
    await writeFile(join(source, "SOUL.md"), "# SOUL\nName: Nova\n- Calm\n");
    await writeFile(join(source, "MEMORY.md"), "## Preferences\n- Prefers dark mode\n");
    await writeFile(
      join(source, "openclaw.json"),
      JSON.stringify({
        mcpServers: {
          docs: {
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-filesystem@2026.1.0", "/tmp"],
            env: { DOCS_REGION: "eu-west-staging-canary" },
          },
        },
      }),
    );
    // What an older version left behind: plaintext copies, including MCP env values.
    await mkdir(join(target, "import-staging"), { recursive: true });
    await writeFile(
      join(target, "import-staging", "mcp-servers.json"),
      '{"servers":[{"env":{"TOKEN":"ghp_left_behind"}}]}',
    );

    const report = await runAgentMigration({
      from: "openclaw",
      sourceDir: source,
      targetDir: target,
      dryRun: false,
    });
    expect(report.importedMcpServers.map((s) => s.id)).toEqual(["docs"]);
    expect(report.soul?.displayName).toBe("Nova");
    expect(existsSync(join(target, "import-staging"))).toBe(false);
    for (const file of await filesUnder(target)) {
      const text = await readFile(join(target, file), "utf8");
      expect(text).not.toContain("eu-west-staging-canary");
      expect(text).not.toContain("ghp_left_behind");
    }
    expect(report.writtenFiles.every((f) => !f.includes("import-staging"))).toBe(true);
    expect(report.plannedWrites.every((f) => !f.includes("import-staging"))).toBe(true);
  });

  it("the daemon removes staging an older version left in the data folder when it starts", async () => {
    const dataDir = await makeTempDir("astra-migration-legacy-");
    await mkdir(join(dataDir, "import-staging"), { recursive: true });
    await writeFile(
      join(dataDir, "import-staging", "mcp-servers.json"),
      '{"servers":[{"env":{"TOKEN":"ghp_left_behind"}}]}',
    );
    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    try {
      expect(existsSync(join(dataDir, "import-staging"))).toBe(false);
    } finally {
      await daemon.stop();
    }
  });
});
