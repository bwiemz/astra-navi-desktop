import { describe, expect, it } from "vitest";
import { PinnedDigestMismatchError } from "../src/core/pinnedDigest.ts";
import { partLabel, partPhrase, targetKey, toolPhrase } from "../src/core/selfRepair/labels.ts";
import type { TargetId } from "../src/core/selfRepair/labels.ts";
import {
  classifyError,
  isOfflineRefusal,
  isPackagedRoot,
  ownCodeFrame,
  signatureKey,
  targetForTool,
} from "../src/core/selfRepair/signature.ts";
import type { RepairChangedEvent } from "../src/shared/repairEvents.ts";

describe("repair labels", () => {
  it("gives the title form of every part", () => {
    expect(partLabel({ kind: "brain" })).toBe("Brain");
    expect(partLabel({ kind: "voice", host: "desktop" })).toBe("Voice (desktop app)");
    expect(partLabel({ kind: "hearing", host: "desktop" })).toBe("Hearing (desktop app)");
    expect(partLabel({ kind: "voice", host: "daemon" })).toBe("Voice (background service)");
    expect(partLabel({ kind: "hearing", host: "daemon" })).toBe("Hearing (background service)");
  });

  it("gives the sentence form of every part", () => {
    expect(partPhrase({ kind: "brain" })).toBe("my brain");
    expect(partPhrase({ kind: "voice", host: "desktop" })).toBe("my voice in the desktop app");
    expect(partPhrase({ kind: "hearing", host: "desktop" })).toBe("my hearing in the desktop app");
    expect(partPhrase({ kind: "voice", host: "daemon" })).toBe(
      "my voice in the background service",
    );
    expect(partPhrase({ kind: "hearing", host: "daemon" })).toBe(
      "my hearing in the background service",
    );
  });

  it("names an MCP server from his config, falling back to its id", () => {
    const t: TargetId = { kind: "mcp", serverId: "gh1" };
    const names = (id: string): string | undefined => (id === "gh1" ? "github" : undefined);
    expect(partLabel(t, names)).toBe("github");
    expect(partPhrase(t, names)).toBe("the github connection");
    expect(partLabel(t)).toBe("gh1");
    expect(partPhrase(t, () => undefined)).toBe("the gh1 connection");
  });

  it("builds target keys", () => {
    expect(targetKey({ kind: "mcp", serverId: "x" })).toBe("mcp:x");
    expect(targetKey({ kind: "brain" })).toBe("brain");
    expect(targetKey({ kind: "voice", host: "desktop" })).toBe("voice:desktop");
    expect(targetKey({ kind: "hearing", host: "daemon" })).toBe("hearing:daemon");
  });

  it("phrases tools, with a fallback", () => {
    expect(toolPhrase("web_search")).toBe("web search");
    expect(toolPhrase("read_web_page")).toBe("reading a page");
    expect(toolPhrase("find_files")).toBe("finding files");
    expect(toolPhrase("read_file")).toBe("reading a file");
    expect(toolPhrase("run_command")).toBe("running a command");
    expect(toolPhrase("look_at_screen")).toBe("looking at the screen");
    expect(toolPhrase("listen_to_pc")).toBe("listening to the PC");
    expect(toolPhrase("mystery")).toBe("one of my tools");
  });
});

describe("classifyError", () => {
  it("classifies by code and message", () => {
    expect(classifyError(Object.assign(new Error("x"), { code: "ENOENT" }))).toBe("enoent");
    expect(classifyError(Object.assign(new Error("x"), { code: "ECONNREFUSED" }))).toBe(
      "econnrefused",
    );
    expect(classifyError(new Error("The speech server stopped (exit 1)."))).toBe("exit");
    expect(classifyError(new Error("request timed out"))).toBe("timeout");
    expect(classifyError(new Error("Failed to load model"))).toBe("load");
    expect(classifyError("nope")).toBe("other");
  });

  it("classifies a pinned digest mismatch", () => {
    const err = new PinnedDigestMismatchError("model", { sha256: "a".repeat(64) }, "b", false);
    expect(classifyError(err)).toBe("digest");
  });

  it("classifies out-of-memory by constructor name or message", () => {
    class InsufficientMemoryError extends Error {}
    expect(classifyError(new InsufficientMemoryError("x"))).toBe("oom");
    expect(classifyError(new Error("Not enough VRAM to fit the model with the context"))).toBe(
      "oom",
    );
  });

  it("classifies programming errors", () => {
    expect(classifyError(new TypeError("x"))).toBe("programming");
    expect(classifyError(new ReferenceError("x"))).toBe("programming");
    expect(classifyError(new RangeError("x"))).toBe("programming");
  });
});

describe("isOfflineRefusal (item 7)", () => {
  it("knows Hugging Face's offline refusal by its name, in the message or as the name", () => {
    expect(
      isOfflineRefusal(new Error("OfflineModeIsEnabled: Cannot reach https://huggingface.co/x")),
    ).toBe(true);
    const named = Object.assign(new Error("offline mode is enabled"), {
      name: "OfflineModeIsEnabled",
    });
    expect(isOfflineRefusal(named)).toBe(true);
  });

  it("is not fooled by other failures, a lookalike word or no error at all", () => {
    expect(isOfflineRefusal(new Error("the voice engine exited (exit 1)"))).toBe(false);
    expect(isOfflineRefusal(new Error("NotOfflineModeIsEnabledReally"))).toBe(false);
    expect(isOfflineRefusal(null)).toBe(false);
    expect(isOfflineRefusal(undefined)).toBe(false);
  });
});

describe("ownCodeFrame", () => {
  const fail = (stack: string, make: () => Error = () => new TypeError("x")): Error => {
    const e = make();
    e.stack = stack;
    return e;
  };

  it("returns the top frame under the source root", () => {
    const e = fail(
      "TypeError: x\n    at f (/repo/src/core/x.ts:12:5)\n    at g (/repo/src/core/y.ts:3:1)",
    );
    expect(ownCodeFrame(e, "/repo/src")).toBe("src/core/x.ts:12");
  });

  it("never in a packaged build, given as a flag or told by the app.asar root (Minor 8)", () => {
    const e = fail("TypeError: x\n    at f (/repo/src/core/x.ts:12:5)");
    expect(ownCodeFrame(e, "/repo/src", true)).toBeNull();
    expect(ownCodeFrame(e, "/repo/src", false)).toBe("src/core/x.ts:12");
    // A dependency bundled into the packaged app sits under the same root as her code.
    const packed = "/opt/Astra Navi/resources/app.asar/out";
    const bundled = fail(`TypeError: x\n    at f (${packed}/main/index.js:9000:5)`);
    expect(ownCodeFrame(bundled, packed)).toBeNull();
    const win = "C:\\Program Files\\Astra Navi\\resources\\app.asar\\out\\";
    const winFault = fail(`TypeError: x\n    at f (${win}main\\index.js:12:5)`);
    expect(ownCodeFrame(winFault, win)).toBeNull();
  });

  it("knows a packaged root only by its app.asar", () => {
    expect(isPackagedRoot("/opt/Astra Navi/resources/app.asar/out/")).toBe(true);
    expect(isPackagedRoot("C:\\Program Files\\Astra\\resources\\app.asar\\out")).toBe(true);
    expect(isPackagedRoot("/home/me/AI Chan/src/")).toBe(false);
    expect(isPackagedRoot("/home/me/AI Chan/out/")).toBe(false);
    expect(isPackagedRoot("/home/me/my.app.asar.notes/src")).toBe(false);
  });

  it("handles Windows separators", () => {
    const e = fail("TypeError: x\n    at f (C:\\repo\\src\\core\\x.ts:7:5)");
    expect(ownCodeFrame(e, "C:\\repo\\src")).toBe("src/core/x.ts:7");
  });

  it("handles a space in the root", () => {
    const e = fail("TypeError: x\n    at f (C:\\Users\\Jane Doe\\app\\src\\core\\x.ts:7:5)");
    expect(ownCodeFrame(e, "C:\\Users\\Jane Doe\\app\\src")).toBe("src/core/x.ts:7");
    const p = fail("TypeError: x\n    at f (/home/a b/AI Chan/src/core/x.ts:9:1)");
    expect(ownCodeFrame(p, "/home/a b/AI Chan/src")).toBe("src/core/x.ts:9");
  });

  it("handles file URLs and bare frames", () => {
    const e = fail("TypeError: x\n    at file:///C:/Users/Jane Doe/app/src/core/x.ts:4:2");
    expect(ownCodeFrame(e, "C:\\Users\\Jane Doe\\app\\src")).toBe("src/core/x.ts:4");
    const u = fail("TypeError: x\n    at async f (file:///home/me/src/core/y.ts:5:3)");
    expect(ownCodeFrame(u, "/home/me/src")).toBe("src/core/y.ts:5");
  });

  it("unescapes file URLs, as Node prints an ES module's frames", () => {
    const e = fail(
      "TypeError: x\n    at f (file:///C:/Users/Jane%20Doe/Astra%20Navi/out/c.js:4:2)",
    );
    expect(ownCodeFrame(e, "C:\\Users\\Jane Doe\\Astra Navi\\out\\")).toBe("out/c.js:4");
    const u = fail("TypeError: x\n    at f (file:///home/a%20b/AI%20Chan/src/core/y.ts:5:3)");
    expect(ownCodeFrame(u, "/home/a b/AI Chan/src/")).toBe("src/core/y.ts:5");
  });

  it("is null for node_modules frames and plain errors", () => {
    expect(
      ownCodeFrame(fail("TypeError: x\n    at f (/repo/node_modules/a/i.js:1:1)"), "/repo/src"),
    ).toBeNull();
    expect(
      ownCodeFrame(
        fail("Error: x\n    at f (/repo/src/core/x.ts:12:5)", () => new Error("x")),
        "/repo/src",
      ),
    ).toBeNull();
    expect(ownCodeFrame("str", "/repo/src")).toBeNull();
  });
});

describe("targetForTool and signatures", () => {
  it("maps tools to targets", () => {
    expect(targetForTool("mcp:github.search")).toEqual({ kind: "mcp", serverId: "github" });
    // Reach's own transcriber, which no target hosts (Minor 2).
    expect(targetForTool("listen_to_pc")).toBeNull();
    expect(targetForTool("web_search")).toBeNull();
  });

  it("builds a signature key", () => {
    expect(signatureKey({ target: "mcp:github", errorClass: "exit" })).toBe("mcp:github|exit");
  });
});

describe("RepairChangedEvent", () => {
  it("carries no free text beyond the job id", () => {
    const e = {
      jobId: "j1",
      kind: "mcp",
      phase: "started",
      attempt: 1,
      maxAttempts: 3,
    } satisfies RepairChangedEvent;
    type StringKeys = {
      [K in keyof RepairChangedEvent]: string extends RepairChangedEvent[K] ? K : never;
    }[keyof RepairChangedEvent];
    const only: StringKeys = "jobId";
    expect(only).toBe("jobId");
    expect(e.jobId).toBe("j1");
  });
});
