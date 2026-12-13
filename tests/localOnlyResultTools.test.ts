import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { guarded, type ToolHost } from "../src/core/agentTools.ts";
import { LOCAL_ONLY_RESULT_TOOLS, TOOLS, type PolicyContext } from "../src/core/permissions.ts";

const CORE = join(import.meta.dirname, "..", "src", "core");

/** What in a tool's own source shows that what it returns is local-only data. */
const LOCAL_ONLY_SOURCES: readonly { pattern: RegExp; what: string }[] = [
  { pattern: /\bnoteLocalOnly\b/, what: "calls noteLocalOnly" },
  { pattern: /\bhost\.recall\b/, what: "reads saved memories" },
  { pattern: /\bhost\.archive\b/, what: "reads past conversations" },
  { pattern: /\bhost\.connectors\b/, what: "reads connector records" },
  { pattern: /\bhost\.skillLoader\b/, what: "reads SKILL.md text" },
  { pattern: /\bservices\.ears\b/, what: "reads PC audio" },
];

/** Files every tool of which reads what other people wrote (notifications, calendars). */
const WHOLLY_LOCAL_ONLY_FILES: ReadonlySet<string> = new Set(["noticeTools.ts", "agendaTools.ts"]);

/**
 * Tools that read saved notes yet are deliberately not in LOCAL_ONLY_RESULT_TOOLS, with why.
 * Listing `remember` there would mark every session that saves a note as local-only.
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
  const key = /\[TOOLS\.(\w+)\]:\s*defineChatSessionFunction/g;
  const found: ToolSource[] = [];
  for (const file of files) {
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

    const missing: string[] = [];
    for (const { file, tool, source } of sources) {
      const reasons = LOCAL_ONLY_SOURCES.filter(({ pattern }) => pattern.test(source)).map(
        ({ what }) => what,
      );
      if (WHOLLY_LOCAL_ONLY_FILES.has(file)) reasons.push(`is defined in ${file}`);
      if (
        reasons.length > 0 &&
        !LOCAL_ONLY_RESULT_TOOLS.has(tool) &&
        !READS_NOTES_BUT_SHOWS_NONE.has(tool)
      ) {
        missing.push(`${tool} (${file}): ${reasons.join(", ")}`);
      }
    }
    expect(missing).toEqual([]);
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
