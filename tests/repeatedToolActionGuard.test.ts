import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import type { ChatSessionModelFunctions } from "node-llama-cpp";
import { OpenAiCompatibleSession } from "../src/core/openaiBackend.ts";
import { ToolLoopGuard } from "../src/core/grammarGuard.ts";
import { extractRequestedRepeatCount, timesAskedForDeed } from "../src/core/repeatRequest.ts";
import { RepeatLimit, sameCallKey } from "../src/core/repeatLimit.ts";
import {
  DEFAULT_MAX_TOOL_STEPS,
  runSharedToolLoop,
  type SharedToolCall,
  type SharedToolExecutionRecord,
} from "../src/core/sharedToolLoop.ts";

function makeFunctions(handler: (params: Record<string, unknown>) => Promise<string> | string): ChatSessionModelFunctions {
  return {
    sound: {
      description: "Control playback and volume",
      params: {
        type: "object",
        properties: {
          action: { type: "string" },
          level: { type: "number" },
        },
        required: ["action"],
      },
      handler: handler as never,
    },
  } as unknown as ChatSessionModelFunctions;
}

type Script = readonly (readonly [tool: string, params: Record<string, unknown>])[];

/** Plays a fixed list of calls, one per step, against tools that answer with `answer`. */
async function play(
  userPrompt: string,
  script: Script,
  answer: (tool: string, params: Record<string, unknown>) => string = () => "Done.",
): Promise<{ ran: string[]; statuses: string[]; results: string[] }> {
  const ran: string[] = [];
  const statuses: string[] = [];
  const results: string[] = [];
  const functions = Object.fromEntries(
    [...new Set(script.map(([tool]) => tool))].map((tool) => [
      tool,
      {
        description: tool,
        params: { type: "object", properties: {} },
        handler: (params: Record<string, unknown>) => {
          ran.push(tool);
          return answer(tool, params);
        },
      },
    ]),
  ) as unknown as ChatSessionModelFunctions;
  let step = 0;
  await runSharedToolLoop({
    functions,
    userPrompt,
    executeStep: async () => {
      const next = script[step++];
      return next
        ? { text: "", toolCalls: [{ id: `c${step}`, wireName: next[0], params: next[1] }] }
        : { text: "All done.", toolCalls: [] };
    },
    appendToolTurn: (_res, execs) => {
      for (const e of execs) {
        statuses.push(e.status);
        results.push(e.resultText);
      }
    },
    appendWrapUpPrompt: () => undefined,
  });
  return { ran, statuses, results };
}

describe("P1.2 pre-execution repeated tool action guard", () => {
  it("deduplicates playback sound actions strictly by action while keeping set_volume keyed by level", () => {
    expect(sameCallKey("sound", { action: "next" })).toBe("sound:next");
    expect(sameCallKey("sound", { action: "next", level: 40 })).toBe("sound:next");
    expect(sameCallKey("sound", { action: "set_volume", level: 40 })).toBe("sound:set_volume:40");
    expect(sameCallKey("sound", { action: "set_volume", level: 60 })).toBe("sound:set_volume:60");
    expect(extractRequestedRepeatCount("Skip to the next song", "sound", { action: "next" })).toBe(1);
    expect(extractRequestedRepeatCount("Skip 3 tracks", "sound", { action: "next" })).toBe(3);
    expect(extractRequestedRepeatCount("Skip two songs please", "sound", { action: "next" })).toBe(2);
    expect(extractRequestedRepeatCount("Do it twice", "sound", { action: "next" })).toBe(2);
  });

  it("executes sound(next) only once for a single-skip request even with extraneous level args", async () => {
    let calls = 0;
    const seenExecutions: SharedToolExecutionRecord[][] = [];
    const scriptedSteps: SharedToolCall[][] = [
      [{ id: "c1", wireName: "sound", params: { action: "next" } }],
      [{ id: "c2", wireName: "sound", params: { action: "next", level: 40 } }],
      [{ id: "c3", wireName: "sound", params: { action: "next" } }],
    ];
    let stepIdx = 0;

    await runSharedToolLoop({
      functions: makeFunctions(() => {
        calls += 1;
        return `Skipped track #${calls}`;
      }),
      userPrompt: "Skip to the next song",
      executeStep: async () => {
        const next = scriptedSteps[stepIdx++];
        if (next) return { text: "", toolCalls: next };
        return { text: "Skipped to the next song.", toolCalls: [] };
      },
      appendToolTurn: (_res, execs) => {
        seenExecutions.push([...execs]);
      },
      appendWrapUpPrompt: () => undefined,
    });

    expect(calls).toBe(1);
    expect(seenExecutions[0]?.[0]?.status).toBe("executed");
    expect(seenExecutions[1]?.[0]?.status).toBe("skipped-duplicate");
    expect(seenExecutions[1]?.[0]?.resultText).toContain("already succeeded 1 time(s)");
    expect(seenExecutions[2]?.[0]?.status).toBe("skipped-duplicate");
  });

  it("allows explicitly requested repeat counts (e.g. Skip 3 tracks) and blocks the 4th", async () => {
    let calls = 0;
    const statuses: string[] = [];
    let stepIdx = 0;

    await runSharedToolLoop({
      functions: makeFunctions(() => {
        calls += 1;
        return `Track skip ${calls}`;
      }),
      userPrompt: "Skip 3 tracks",
      executeStep: async () => {
        stepIdx += 1;
        if (stepIdx <= 4) {
          return { text: "", toolCalls: [{ id: `s${stepIdx}`, wireName: "sound", params: { action: "next" } }] };
        }
        return { text: "Skipped 3 tracks.", toolCalls: [] };
      },
      appendToolTurn: (_res, execs) => {
        for (const e of execs) statuses.push(e.status);
      },
      appendWrapUpPrompt: () => undefined,
    });

    expect(calls).toBe(3);
    expect(statuses).toEqual(["executed", "executed", "executed", "skipped-duplicate"]);
  });

  it("does not lock out retries after failed or declined tool executions", async () => {
    let attempts = 0;
    const statuses: string[] = [];
    let stepIdx = 0;

    await runSharedToolLoop({
      functions: makeFunctions(() => {
        attempts += 1;
        if (attempts === 1) throw new Error("temporary failure");
        if (attempts === 2) return "The user said no — leave it alone for now.";
        return "Skipped successfully.";
      }),
      userPrompt: "Skip to the next song",
      executeStep: async () => {
        stepIdx += 1;
        if (stepIdx <= 4) {
          return { text: "", toolCalls: [{ id: `r${stepIdx}`, wireName: "sound", params: { action: "next" } }] };
        }
        return { text: "Done.", toolCalls: [] };
      },
      appendToolTurn: (_res, execs) => {
        for (const e of execs) statuses.push(e.status);
      },
      appendWrapUpPrompt: () => undefined,
    });

    expect(attempts).toBe(3);
    expect(statuses).toEqual(["error", "executed", "executed", "skipped-duplicate"]);
  });

  it("exempts read-only observational tools and read-only sub-actions from deduplication", async () => {
    const repeats = new RepeatLimit(() => 1);
    expect(repeats.harmless("look_at_screen", {})).toBe("looks");
    expect(repeats.harmless("read_file", { path: "notes.txt" })).toBe("looks");
    expect(repeats.harmless("sound", { action: "get_volume" })).toBe("looks");
    expect(repeats.harmless("windows", { action: "list" })).toBe("looks");

    let screenCalls = 0;
    let readCalls = 0;
    let volCalls = 0;
    let winCalls = 0;
    const statuses: string[] = [];
    let stepIdx = 0;

    const tools = {
      look_at_screen: {
        description: "Look at screen",
        params: { type: "object", properties: {} },
        handler: (() => `screen-${++screenCalls}`) as never,
      },
      read_file: {
        description: "Read file",
        params: { type: "object", properties: { path: { type: "string" } } },
        handler: (() => `read-${++readCalls}`) as never,
      },
      sound: {
        description: "Sound",
        params: { type: "object", properties: { action: { type: "string" } } },
        handler: (() => `vol-${++volCalls}`) as never,
      },
      windows: {
        description: "Windows",
        params: { type: "object", properties: { action: { type: "string" } } },
        handler: (() => `win-${++winCalls}`) as never,
      },
    } as unknown as ChatSessionModelFunctions;

    await runSharedToolLoop({
      functions: tools,
      userPrompt: "Check the screen, file, volume, and windows",
      executeStep: async () => {
        stepIdx += 1;
        if (stepIdx <= 2) {
          return {
            text: "",
            toolCalls: [
              { id: `l${stepIdx}`, wireName: "look_at_screen", params: {} },
              { id: `r${stepIdx}`, wireName: "read_file", params: { path: "notes.txt" } },
              { id: `s${stepIdx}`, wireName: "sound", params: { action: "get_volume" } },
              { id: `w${stepIdx}`, wireName: "windows", params: { action: "list" } },
            ],
          };
        }
        return { text: "Checked.", toolCalls: [] };
      },
      appendToolTurn: (_res, execs) => {
        for (const e of execs) statuses.push(e.status);
      },
      appendWrapUpPrompt: () => undefined,
    });

    expect(screenCalls).toBe(2);
    expect(readCalls).toBe(2);
    expect(volCalls).toBe(2);
    expect(winCalls).toBe(2);
    expect(statuses.every((s) => s === "executed")).toBe(true);
  });

  it("never skips a call that only looks or moves about on a page, even right away", async () => {
    const everyday: Script = [
      ["run_command", { command: "git status --short" }],
      ["remote", { action: "run", machine: "nas", command: "uptime" }],
      ["operate", { action: "key", keys: "Tab" }],
      ["operate", { action: "scroll", amount: 5 }],
      ["operate", { action: "controls" }],
      ["sound", { action: "now_playing" }],
      ["phone", { action: "list" }],
      ["reminders", {}],
      ["mcp:notion.get_page", { id: "p1" }],
      ["mcp:browser.next_page", {}],
    ];
    for (const call of everyday) {
      const { ran, statuses } = await play("do what is needed", [call, call]);
      expect(ran, JSON.stringify(call)).toHaveLength(2);
      expect(statuses).toEqual(["executed", "executed"]);
    }
  });

  it("makes any other call once, also with a look in between, unless its name or its command says more", async () => {
    const calls: Script = [
      ["mcp:browser.click", { text: "Next" }],
      ["mcp:shop.place_order", { sku: "mug" }],
      ["mcp:unheard.of_tool", { a: 1 }],
      ["operate", { action: "click", name: "Pay now" }],
      ["run_command", { command: "./anything.sh" }],
      ["run_command", { command: "git push" }],
      ["remote", { action: "run", machine: "nas", command: "reboot" }],
      ["write_file", { path: "n.txt", content: "A" }],
      ["phone", { action: "ring" }],
      ["sound", { action: "next" }],
      ["sound", { action: "volume_up" }],
    ];
    for (const call of calls) {
      const { statuses } = await play("do what is needed", [call, call]);
      expect(statuses, JSON.stringify(call)).toEqual(["executed", "skipped-duplicate"]);
      const looked = await play("do what is needed", [call, ["look_at_screen", {}], call]);
      expect(looked.statuses, JSON.stringify(call)).toEqual(["executed", "executed", "skipped-duplicate"]);
    }
  });

  it("sets a volume, a window or the music back to how it was", async () => {
    const sequences: Script[] = [
      [
        ["sound", { action: "set_volume", level: 80 }],
        ["sound", { action: "set_volume", level: 30 }],
        ["sound", { action: "set_volume", level: 80 }],
      ],
      [
        ["sound", { action: "pause" }],
        ["sound", { action: "play" }],
        ["sound", { action: "pause" }],
      ],
    ];
    for (const script of sequences) {
      const { statuses } = await play("as agreed", script);
      expect(statuses, JSON.stringify(script)).toEqual(["executed", "executed", "executed"]);
    }
  });

  it("skips the immediate repeat of a ring, a message, a reminder, an entry and a job", async () => {
    const stutters: Script = [
      ["phone", { action: "ring" }],
      ["phone", { action: "send_text", text: "On my way" }],
      ["set_reminder", { text: "tea", in_minutes: 5 }],
      ["start_mission", { goal: "compare electric bikes" }],
      ["research", { question: "electric bikes" }],
      ["keep_watch", { path: "/srv" }],
      ["deck_log", { entry: "The engine is done" }],
      ["agenda", { action: "add", title: "Dentist", start: "2026-03-02 09:00" }],
      ["sound", { action: "pause" }],
    ];
    for (const call of stutters) {
      const { ran, statuses } = await play("please", [call, call]);
      expect(ran, JSON.stringify(call)).toHaveLength(1);
      expect(statuses).toEqual(["executed", "skipped-duplicate"]);
    }
    // The same action with something else to say is another message, not a stutter.
    const { statuses } = await play("text both", [
      ["phone", { action: "send_text", text: "On my way" }],
      ["phone", { action: "send_text", text: "Bring milk" }],
    ]);
    expect(statuses).toEqual(["executed", "executed"]);
  });

  it("tells her that a skipped call did nothing and never hands her the old result", async () => {
    const { results } = await play(
      "ring my phone",
      [
        ["phone", { action: "ring" }],
        ["phone", { action: "ring" }],
      ],
      () => "The Pixel in the kitchen is ringing.",
    );
    expect(results[0]).toBe("The Pixel in the kitchen is ringing.");
    expect(results[1]).toMatch(/^Skipped, this call did nothing/);
    expect(results[1]).not.toContain("Pixel");
  });

  it("reads how often he asked for it, with a number or without one", () => {
    const next = { action: "next" };
    const counted: [string, number][] = [
      ["ring my phone three times", 3],
      ["Skip 3x", 3],
      ["skip ahead four", 4],
      ["go back two songs", 2],
      ["skip a couple of songs", 2],
      ["skip the next couple", 2],
      ["salta 3 canciones, 3 veces", 3],
      ["3曲スキップして", 3],
      ["次の曲を二回スキップ", 2],
      ["skip 12 songs", 12],
      ["skip fifteen songs", 15],
      ["skip half a dozen songs", 6],
      ["skip ahead by 3", 3],
      ["next x3", 3],
      ["next ×2", 2],
      ["skip, skip, skip", 3],
      ["next next next", 3],
      ["weiter, weiter", 2],
      ["skip this and the next two", 3],
      ["пропусти две песни", 2],
      ["pomiń dwie piosenki", 2],
      ["I like this one, but skip three songs", 3],
      ["I have to hear them all, skip two songs", 2],
    ];
    for (const [words, times] of counted) {
      expect(extractRequestedRepeatCount(words, "sound", next), words).toBe(times);
    }
    const timer = { text: "timer", in_minutes: 10 };
    for (const [words, tool, params, times] of [
      ["set three timers of 10 minutes", "set_reminder", timer, 3],
      ["set two 5 minute timers", "set_reminder", { text: "timer", in_minutes: 5 }, 2],
      ["set a 10 minute timer", "set_reminder", timer, 1],
      ["set 10 minute timers", "set_reminder", timer, 1],
      ["set a timer for three minutes", "set_reminder", timer, 1],
      ["set an alarm for 7, I overslept twice this week", "set_reminder", { text: "alarm", at: "7:00" }, 1],
      ["skip twenty songs", "sound", next, 20],
      ["play the song after the next one", "sound", next, 2],
      ["skip some songs", "sound", next, Infinity],
      ["play some other song", "sound", next, 1],
      ["skip three songs", "mcp:spotify.next", {}, 3],
      ["make two test posts in slack", "mcp:slack.post_message", { channel: "#t", text: "test" }, 2],
      ["post hi in #general", "mcp:slack.post_message", { channel: "#general", text: "hi" }, 1],
      ["ring my phone, I lost it twice this week", "phone", { action: "ring" }, 1],
      ["I lost it again, ring my phone twice", "phone", { action: "ring" }, 2],
    ] as const) {
      expect(extractRequestedRepeatCount(words, tool, params), words).toBe(times);
    }
    for (const words of [
      "ring it until I find it",
      "keep skipping, I will say when",
      "skip this one and then skip again",
      "skip a few songs",
      "ring it over and over",
    ]) {
      expect(extractRequestedRepeatCount(words, "sound", next), words).toBe(Infinity);
    }
    for (const words of [
      "skip to the next song",
      "next song, and set the volume to 5",
      "skip 30 seconds of this and then the next song",
      "play that song again",
      "remind me in a few minutes to call back",
      "ring my phone at 5",
    ]) {
      expect(extractRequestedRepeatCount(words, "sound", next), words).toBe(1);
    }
  });

  it("counts only where he speaks of that action, not a time or a number told of something else", async () => {
    type Asked = readonly [request: string, tool: string, params: Record<string, unknown>];
    const next = ["sound", { action: "next" }] as const;
    const ring = ["phone", { action: "ring" }] as const;
    const text = (words: string) => ["phone", { action: "send_text", text: words }] as const;
    const once: Asked[] = [
      ["Text my phone: I'm at work until six", ...text("I'm at work until six")],
      ["text my phone that I'm at work until six", ...text("At work till 6")],
      ["6時までに帰るってスマホに送って", ...text("6時までに帰る")],
      ["read my two messages and text my phone that I saw them", ...text("Saw them")],
      ["remind me about several things at 5", "set_reminder", { text: "several things", at: "17:00" }],
      ["remind me at 8 to take my pills three times a day", "set_reminder", { text: "pills", at: "8:00" }],
      ["skip this song and mute the notifications until lunch", ...next],
      ["read my two messages and skip this song", ...next],
      ["work on the report until lunch and skip this song", ...next],
      ["skip this and don't stop the music", ...next],
      ["that was great, skip it again", ...next],
      ["skip this one, I heard it three times today", ...next],
      ["skip this, I’ve heard it twice already", ...next],
      ["I keep hearing this song, skip it", ...next],
      ["skip it, I don't want to hear it over and over", ...next],
      ["this song is number 2 of ten songs, next", ...next],
      ["skip to the next song on the list of five songs", ...next],
      ["send my phone a note that I called three times", ...text("I called 3 times")],
      ["mute the sound until six", "sound", { action: "mute" }],
      ["pause the music till I'm back", "sound", { action: "pause" }],
    ];
    for (const [request, tool, params] of once) {
      expect(extractRequestedRepeatCount(request, tool, params), request).toBe(1);
      const { ran } = await play(request, [
        [tool, params],
        [tool, params],
      ]);
      expect(ran, request).toHaveLength(1);
    }
    for (const [request, tool, params] of [
      ["ring my phone until I pick up", ...ring],
      ["lass mein Handy klingeln, bis ich es finde", ...ring],
      ["ring my phone, until I pick up", ...ring],
      ["ring my phone and don't stop until I find it", ...ring],
      ["ring my phone, wait, and once more", ...ring],
      ["見つけるまで鳴らして", ...ring],
      ["skip this and then another one", ...next],
    ] satisfies Asked[]) {
      expect(extractRequestedRepeatCount(request, tool, params), request).toBe(Infinity);
    }
  });

  it("knows two of them in the words people use", () => {
    const asked: [request: string, tool: string, action: string, times: number][] = [
      ["skip both of these songs", "sound", "next", 2],
      ["skip these two", "sound", "next", 2],
      ["skip this one and the one after it", "sound", "next", 2],
      ["skip this one and the next one", "sound", "next", 2],
      ["double skip", "sound", "next", 2],
      ["next song, then two more songs", "sound", "next", 3],
      ["salta dos canciones", "sound", "next", 2],
      ["Überspringe zwei Lieder", "sound", "next", 2],
      ["Überspringe zweimal", "sound", "next", 2],
      ["haz sonar mi teléfono dos veces", "phone", "ring", 2],
      ["fais sonner mon téléphone deux fois", "phone", "ring", 2],
      ["전화 두 번 울려줘", "phone", "ring", 2],
      ["text my phone hi three times", "phone", "send_text", 3],
      ["do it three times", "phone", "ring", 3],
    ];
    for (const [request, tool, action, times] of asked) {
      expect(extractRequestedRepeatCount(request, tool, { action, text: "hi" }), request).toBe(times);
    }
    for (const request of [
      "skip to track 5",
      "skip a couple of minutes ahead",
      "skip the song and then the two ads",
      "skip this song and ring both phones",
    ]) {
      expect(extractRequestedRepeatCount(request, "sound", { action: "next" }), request).toBe(1);
    }
  });

  it("reads a very long request quickly", () => {
    const started = performance.now();
    for (const filler of [" ".repeat(60_000), "again and ".repeat(6_000), "a b ".repeat(15_000)]) {
      extractRequestedRepeatCount(`skip ${filler} this`, "sound", { action: "next" });
    }
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("reads the request itself, not the notes and times the prompt carries along", async () => {
    const ring = (id: string): unknown => ({
      choices: [
        {
          message: {
            content: "",
            tool_calls: [
              { id, type: "function", function: { name: "phone", arguments: '{"action":"ring"}' } },
            ],
          },
        },
      ],
    });
    for (const [requestWords, rings] of [
      ["ring my phone", 1],
      ["ring my phone twice", 2],
    ] as const) {
      let request = 0;
      const server = http.createServer((req, res) => {
        req.resume();
        req.on("end", () => {
          request += 1;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify(
              request <= 2 ? ring(`c${request}`) : { choices: [{ message: { content: "Ringing." } }] },
            ),
          );
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      try {
        const session = new OpenAiCompatibleSession(
          {
            provider: "openai-compatible",
            preset: "custom",
            baseUrl: `http://127.0.0.1:${port}/v1`,
            model: "test",
            apiKey: "",
          },
          "You are Astra Navi.",
        );
        let rang = 0;
        await session.prompt(`${requestWords}\n\nNotes: he works until six and swims three times a week.`, {
          requestWords,
          functions: {
            phone: {
              description: "Phone",
              params: { type: "object", properties: { action: { type: "string" } } },
              handler: () => {
                rang += 1;
                return "Ringing.";
              },
            },
          } as unknown as ChatSessionModelFunctions,
        });
        expect(rang, requestWords).toBe(rings);
      } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    }
  });

  it("still ends a model that calls the same tool forever", async () => {
    for (const call of [
      ["run_command", { command: "cat build.status" }],
      ["phone", { action: "ring" }],
    ] as const) {
      const { ran, statuses } = await play(
        "ring until I find it, and watch the build",
        Array.from({ length: 200 }, () => call),
      );
      expect(statuses).toHaveLength(DEFAULT_MAX_TOOL_STEPS);
      expect(ran.length).toBeLessThanOrEqual(DEFAULT_MAX_TOOL_STEPS);
    }
  });
});

describe("a job that was cut off", () => {
  it("is no loop when it is gone through once more, and is one when it goes in circles then", () => {
    const guard = new ToolLoopGuard({ maxExactRepeats: 3 });
    const look = (): boolean => {
      const { allowed } = guard.checkBeforeCall("read_file", { path: "a.ts" });
      if (allowed) guard.recordOutcome("read_file", { path: "a.ts" }, { ok: true, result: "x" });
      return allowed;
    };
    for (let time = 0; time < 3; time += 1) expect(look()).toBe(true);
    expect(look()).toBe(false);
    guard.startOver();
    for (let time = 0; time < 3; time += 1) expect(look()).toBe(true);
    expect(look()).toBe(false);
  });

  it.each([
    ["Pay it twice please", ["pay"], 2],
    ["pay anna three times, and then deploy", ["pay"], 3],
    ["pay anna three times, and then deploy", ["deploy"], 1],
    ["deploy it", ["deploy"], 1],
    ["test it twice", ["deploy"], 1],
  ])("%j asks for %j %i times", (request, named, times) => {
    expect(timesAskedForDeed(request, named)).toBe(times);
  });
});
