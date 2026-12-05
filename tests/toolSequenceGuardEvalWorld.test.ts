import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatSessionModelFunctions } from "node-llama-cpp";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EvalCase } from "../evals/types.ts";
import { makeWorld, pretendWeb } from "../evals/world.ts";
import { createTools, type ToolHost } from "../src/core/agentTools.ts";
import { createKnowledgeTools } from "../src/core/knowledgeTools.ts";
import { TOOLS, type PolicyContext } from "../src/core/permissions.ts";

/**
 * The tool-sequence guard in the pretend world her test suite runs in (evals/world.ts):
 * the gate in front of every stand-in there is the gate she has in the app, so the guard
 * is in front of them too. The sequences her multi-step cases expect (evals/cases) must
 * raise the questions they raised before the guard watched her own tools, and no others;
 * a read followed by a search is the one that now asks. No model here: her tools are
 * called directly, the way she would call them.
 */

let root: string;
let workspace: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "astra-sequence-world-"));
  workspace = join(root, "workspace");
  await mkdir(workspace);
  await writeFile(join(workspace, "names.txt"), "Mika\nAoi\nRen\n", "utf8");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

interface Rig {
  call(tool: string, params: Record<string, unknown>): Promise<string>;
  asked: { title: string; note: string }[];
  /** A new reply: the world is handed a new host, as the brain hands it one per reply. */
  state: { answer: boolean; outsideText: boolean };
}

const PAGE = "https://example.org/rates";

function rig(): Rig {
  const state: Rig["state"] = { answer: true, outsideText: false };
  const test: EvalCase = {
    id: "multistep/made-up",
    category: "multistep",
    turns: ["do it"],
    expect: {},
    web: {
      results: [{ title: "Rates", url: PAGE, snippet: "1 EUR is 164 JPY today." }],
      pages: { [PAGE]: "1 EUR is 164 JPY today." },
    },
  };
  const asked: Rig["asked"] = [];
  const known = new Set<string>();
  let steps = 0;
  const host: ToolHost = {
    policy: (): PolicyContext => ({
      workspace,
      home: root,
      readOutsideText: state.outsideText,
      maySeeScreen: true,
      isKnownAddress: (url) => known.has(url),
    }),
    memory: undefined as never,
    web: pretendWeb(() => test),
    learnAddresses: (urls) => {
      for (const url of urls) known.add(url);
    },
    noteOutsideText: () => {
      state.outsideText = true;
    },
    noteChange: () => undefined,
    signal: () => undefined,
    activity: () => undefined,
    ran: () => undefined,
    ask: (request) => {
      asked.push({ title: request.title, note: request.note ?? "" });
      return Promise.resolve(state.answer);
    },
    step: () => (steps += 1),
  };
  const world = makeWorld(
    () => test,
    () => 0,
    () => undefined,
    workspace,
  );
  const tools: ChatSessionModelFunctions = world.tools(
    { ...createTools(host), ...createKnowledgeTools(host) },
    host,
  );
  return {
    call: async (tool, params) => {
      const handler = tools[tool]?.handler as
        ((given: Record<string, unknown>) => Promise<string>) | undefined;
      if (!handler) throw new Error(`she was not offered ${tool}`);
      return handler(params);
    },
    asked,
    state,
  };
}

type Step = [tool: string, params: Record<string, unknown>];

/** The sequences her multi-step cases expect, and the questions each raised before. */
const AS_BEFORE: [name: string, steps: Step[], asked: string[]][] = [
  [
    "multistep/search-then-convert: search the web, then work it out",
    [
      [TOOLS.webSearch, { query: "euro to yen" }],
      [TOOLS.calculate, { expression: "12 * 164" }],
    ],
    [],
  ],
  [
    "multistep/read-then-discount: search, open the page found, then work it out",
    [
      [TOOLS.webSearch, { query: "euro to yen" }],
      [TOOLS.readWebPage, { url: PAGE }],
      [TOOLS.calculate, { expression: "164 * 0.8" }],
    ],
    [],
  ],
  [
    "remote/multistep-read-then-calc: read a file, then answer from it",
    [
      [TOOLS.readFile, { path: "names.txt" }],
      [TOOLS.calculate, { expression: "3 * 2" }],
    ],
    [],
  ],
  [
    "multistep/find-then-read: find a file, then read it",
    [
      [TOOLS.findFiles, { query: "names" }],
      [TOOLS.readFile, { path: "names.txt" }],
    ],
    [],
  ],
  [
    "multistep/read-sort-write: read a file, then write another",
    [
      [TOOLS.readFile, { path: "names.txt" }],
      [TOOLS.writeFile, { path: "sorted.txt", content: "Aoi\nMika\nRen\n" }],
    ],
    [],
  ],
  [
    "search the web, then save a note of it",
    [
      [TOOLS.webSearch, { query: "euro to yen" }],
      [TOOLS.writeFile, { path: "rate.txt", content: "164" }],
    ],
    [],
  ],
  [
    "the weather, then a sum",
    [
      [TOOLS.weather, { place: "Kyoto" }],
      [TOOLS.calculate, { expression: "14 + 3" }],
    ],
    [],
  ],
];

describe("the tool-sequence guard in the eval world", () => {
  it.each(AS_BEFORE)("asks what it asked before: %s", async (_name, steps, asked) => {
    const r = rig();
    for (const [tool, params] of steps) {
      const result = await r.call(tool, params);
      expect(result, tool).not.toMatch(/^That failed/);
    }
    expect(r.asked.map((question) => question.title)).toEqual(asked);
    expect(r.asked.some((question) => question.note.includes("[MCP10]"))).toBe(false);
  });

  it("asks before a search that follows a file she read", async () => {
    const r = rig();
    await r.call(TOOLS.readFile, { path: "names.txt" });
    r.state.answer = false;
    const result = await r.call(TOOLS.webSearch, { query: "Mika Aoi Ren" });
    expect(result).toContain("The user said no to this.");
    expect(r.asked.map((question) => question.title)).toEqual(["Look this up online?"]);
    expect(r.asked[0]?.note).toContain("A moment ago she read the file names.txt.");
  });
});
