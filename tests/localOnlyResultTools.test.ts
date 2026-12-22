import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { guarded, type ToolHost } from "../src/core/agentTools.ts";
import { LOCAL_ONLY_RESULT_TOOLS, TOOLS, type PolicyContext } from "../src/core/permissions.ts";

const CORE = join(import.meta.dirname, "..", "src", "core");

const READS_SAVED_MEMORIES = "reads saved memories";

/** What in a tool's own source shows that what it returns is local-only data. */
const LOCAL_ONLY_SOURCES: readonly { pattern: RegExp; what: string }[] = [
  { pattern: /\bnoteLocalOnly\b/, what: "calls noteLocalOnly" },
  { pattern: /\bhost\.recall\b/, what: READS_SAVED_MEMORIES },
  { pattern: /\bhost\.archive\b/, what: "reads past conversations" },
  { pattern: /\bhost\.connectors\b/, what: "reads connector records" },
  { pattern: /\bhost\.skillLoader\b/, what: "reads SKILL.md text" },
  { pattern: /\bservices\.ears\b/, what: "reads PC audio" },
];

/** Files every tool of which reads what other people wrote (notifications, calendars). */
const WHOLLY_LOCAL_ONLY_FILES: ReadonlySet<string> = new Set(["noticeTools.ts", "agendaTools.ts"]);

/**
 * Tools that read saved notes yet are deliberately not in LOCAL_ONLY_RESULT_TOOLS, with why.
 * Listing `remember` there would mark every session that saves a note as local-only. Only
 * reading saved notes is excused: anything else such a tool reads must still be listed.
 */
const READS_NOTES_BUT_SHOWS_NONE: ReadonlyMap<string, string> = new Map([
  [
    TOOLS.remember,
    "reads saved notes only to compare; on an off-machine route its reply shows none of them",
  ],
]);

interface ToolSource {
  file: string;
  tool: string;
  source: string;
}

/** Each `[TOOLS.x]: defineChatSessionFunction(...)` in the tool files, with its source text. */
async function toolSources(): Promise<ToolSource[]> {
  const files = (await readdir(CORE)).filter((name) => name.endsWith("Tools.ts"));
  const agentToolEntries = (await readdir(join(CORE, "agentTools")).catch(() => []))
    .filter((name) => name.endsWith(".ts"))
    .map((name) => `agentTools/${name}`);
  const allFiles = [...files, ...agentToolEntries];
  const key = /\[TOOLS\.(\w+)\]:\s*defineChatSessionFunction/g;
  const found: ToolSource[] = [];
  for (const file of allFiles) {
    const text = await readFile(join(CORE, file), "utf8");
    const marks = [...text.matchAll(key)];
    marks.forEach((mark, index) => {
      const constant = mark[1] as keyof typeof TOOLS;
      const end = marks[index + 1]?.index ?? text.length;
      found.push({ file, tool: TOOLS[constant], source: text.slice(mark.index, end) });
    });
  }
  return found;
}

/** The tools whose source reads local-only data yet are not in LOCAL_ONLY_RESULT_TOOLS, with why. */
function unlisted(sources: readonly ToolSource[]): string[] {
  const missing: string[] = [];
  for (const { file, tool, source } of sources) {
    const reasons = LOCAL_ONLY_SOURCES.filter(({ pattern }) => pattern.test(source)).map(
      ({ what }) => what,
    );
    if (WHOLLY_LOCAL_ONLY_FILES.has(file)) reasons.push(`is defined in ${file}`);
    const unexcused = READS_NOTES_BUT_SHOWS_NONE.has(tool)
      ? reasons.filter((reason) => reason !== READS_SAVED_MEMORIES)
      : reasons;
    if (unexcused.length > 0 && !LOCAL_ONLY_RESULT_TOOLS.has(tool)) {
      missing.push(`${tool} (${file}): ${unexcused.join(", ")}`);
    }
  }
  return missing;
}

function offMachineHost(offMachine: boolean): { host: ToolHost; audited: string[] } {
  const audited: string[] = [];
  let steps = 0;
  const policy: PolicyContext = {
    workspace: "/tmp/astra-local-only-test",
    home: "/tmp/astra-local-only-test",
  };
  const host: ToolHost = {
    policy: () => policy,
    memory: undefined as never,
    learnAddresses: () => undefined,
    noteOutsideText: () => undefined,
    noteChange: () => undefined,
    signal: () => undefined,
    activity: () => undefined,
    audit: (entry) => audited.push(`${entry.tool}:${entry.outcome}`),
    ran: () => undefined,
    ask: () => Promise.resolve(true),
    step: () => (steps += 1),
    isOffMachineRoute: () => offMachine,
  };
  return { host, audited };
}

describe("LOCAL_ONLY_RESULT_TOOLS: one list of the tools whose results stay on this computer", () => {
  it("names only tools that exist", () => {
    const known = new Set<string>(Object.values(TOOLS));
    expect([...LOCAL_ONLY_RESULT_TOOLS].filter((tool) => !known.has(tool))).toEqual([]);
  });

  it("includes every tool whose source reads local-only data", async () => {
    const sources = await toolSources();
    // The scan itself still finds the tools (a renamed helper would make it see nothing).
    expect(sources.length).toBeGreaterThan(30);
    expect(sources.some((entry) => entry.tool === TOOLS.recall)).toBe(true);

    expect(unlisted(sources)).toEqual([]);
  });

  it("excuses remember only for reading notes, not for any other local-only source (Minor 9)", () => {
    const remember = (source: string, file = "agentTools.ts"): ToolSource => ({
      file,
      tool: TOOLS.remember,
      source,
    });
    expect(unlisted([remember("await host.recall?.closest(text, [kind])")])).toEqual([]);
    for (const more of [
      "await host.archive.search(query, 4)",
      "await host.connectors?.search(query)",
      "await host.skillLoader?.load(name)",
      'host.noteLocalOnly?.(["episodes"])',
    ]) {
      expect(unlisted([remember(`await host.recall?.closest(text); ${more}`)]), more).toHaveLength(
        1,
      );
    }
    expect(unlisted([remember("", "noticeTools.ts")])).toHaveLength(1);
  });

  it.each([...LOCAL_ONLY_RESULT_TOOLS])(
    "does not run %s on an off-machine route, and says why",
    async (tool) => {
      const { host, audited } = offMachineHost(true);
      let ran = false;
      const call = guarded(
        host,
        tool,
        () => "x",
        () => {
          ran = true;
          return Promise.resolve("private result");
        },
      );

      const result = await call({});

      expect(ran).toBe(false);
      expect(result).toMatch(/stays on this computer/);
      expect(audited).toEqual([`${tool}:refused`]);
    },
  );

  it("runs the same tools on a local route", async () => {
    const { host } = offMachineHost(false);
    const ran: string[] = [];
    for (const tool of LOCAL_ONLY_RESULT_TOOLS) {
      const call = guarded(
        host,
        tool,
        () => "x",
        () => {
          ran.push(tool);
          return Promise.resolve("result");
        },
      );
      await call({ action: "list" });
    }
    expect(ran).toEqual([...LOCAL_ONLY_RESULT_TOOLS]);
  });
});
