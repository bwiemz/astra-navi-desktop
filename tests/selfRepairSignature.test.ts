import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { PinnedDigestMismatchError } from "../src/core/pinnedDigest.ts";
import { partLabel, partPhrase, targetKey, toolPhrase } from "../src/core/selfRepair/labels.ts";
import type { TargetId } from "../src/core/selfRepair/labels.ts";
import {
  brainNeedsGraphicsCard,
  brainTooSlow,
  classifyError,
  isOfflineRefusal,
  isPackagedRoot,
  ownCodeFrame,
  ownCodeFrames,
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

  it("a fetch to a server that is gone is a refused connection, not a fault in her code", async () => {
    // A loopback port that was just free: nothing listens there now.
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const refused = await fetch(`http://127.0.0.1:${port}/health`).then(
      () => null,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(TypeError);
    expect(classifyError(refused)).toBe("econnrefused");
  });

  it("reads a fetch failure's code from its cause, and never calls one a programming error", () => {
    const failed = (code: string): TypeError =>
      new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code }) });
    expect(classifyError(failed("ECONNREFUSED"))).toBe("econnrefused");
    expect(classifyError(failed("ETIMEDOUT"))).toBe("timeout");
    expect(classifyError(failed("UND_ERR_CONNECT_TIMEOUT"))).toBe("timeout");
    expect(classifyError(failed("UND_ERR_HEADERS_TIMEOUT"))).toBe("timeout");
    // The server went away mid-answer: no class says more than "other", and it is not her code.
    expect(classifyError(failed("UND_ERR_SOCKET"))).toBe("other");
    expect(classifyError(new TypeError("fetch failed"))).toBe("other");
    // The error's own code still wins over its cause's.
    const both = Object.assign(new Error("x", { cause: { code: "ETIMEDOUT" } }), {
      code: "ENOENT",
    });
    expect(classifyError(both)).toBe("enoent");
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

/** The refusal PR #97 throws before a load that would crash the app, as its class builds it. */
class BrainNeedsGraphicsCardError extends Error {
  override readonly name = "BrainNeedsGraphicsCardError";
  readonly reason: "no-gpu" | "gpu-busy";
  constructor(reason: "no-gpu" | "gpu-busy", message: string) {
    super(message);
    this.reason = reason;
  }
}

const NO_GPU =
  "Her brain can't run on the processor in this app: it would need one block of memory larger than the app can hand out (1 GB), so it was not started. It needs a graphics card.";
const GPU_BUSY =
  "There isn't enough free graphics memory for her brain right now, and in this app it can't move to the processor instead: it would need one block of memory larger than the app can hand out (1 GB). Close the game or other program using the graphics card, then ask again.";

describe("brainNeedsGraphicsCard (BrainNeedsGraphicsCardError, matched without importing it)", () => {
  it("reads the error's own reason", () => {
    expect(brainNeedsGraphicsCard(new BrainNeedsGraphicsCardError("no-gpu", NO_GPU))).toBe(
      "no-gpu",
    );
    expect(brainNeedsGraphicsCard(new BrainNeedsGraphicsCardError("gpu-busy", GPU_BUSY))).toBe(
      "gpu-busy",
    );
  });

  it("the reason wins over the words", () => {
    expect(brainNeedsGraphicsCard(new BrainNeedsGraphicsCardError("gpu-busy", NO_GPU))).toBe(
      "gpu-busy",
    );
  });

  it("with no reason, knows each by how its message begins", () => {
    const noReason = (message: string): Error =>
      Object.assign(new Error(message), { name: "BrainNeedsGraphicsCardError" });
    expect(brainNeedsGraphicsCard(noReason(NO_GPU))).toBe("no-gpu");
    expect(brainNeedsGraphicsCard(noReason(GPU_BUSY))).toBe("gpu-busy");
  });

  it("a structured clone, which keeps neither name nor reason, is known by its words", () => {
    const noGpu: unknown = structuredClone(new BrainNeedsGraphicsCardError("no-gpu", NO_GPU));
    const busy: unknown = structuredClone(new BrainNeedsGraphicsCardError("gpu-busy", GPU_BUSY));
    expect((noGpu as { reason?: unknown }).reason).toBeUndefined();
    expect(brainNeedsGraphicsCard(noGpu)).toBe("no-gpu");
    expect(brainNeedsGraphicsCard(busy)).toBe("gpu-busy");
    // As the daemon's socket carries it: the message alone.
    expect(brainNeedsGraphicsCard(new Error(NO_GPU))).toBe("no-gpu");
  });

  it("is null for any other failure, or none", () => {
    expect(brainNeedsGraphicsCard(new Error("Failed to load model"))).toBeNull();
    expect(
      brainNeedsGraphicsCard(
        Object.assign(new Error("something else"), { name: "BrainNeedsGraphicsCardError" }),
      ),
    ).toBeNull();
    expect(brainNeedsGraphicsCard(`${NO_GPU}`)).toBeNull();
    expect(brainNeedsGraphicsCard(null)).toBeNull();
    expect(brainNeedsGraphicsCard(undefined)).toBeNull();
  });

  it("classifyError: a busy card is oom (busy, no job), with or without its reason", () => {
    expect(classifyError(new BrainNeedsGraphicsCardError("gpu-busy", GPU_BUSY))).toBe("oom");
    expect(classifyError(new Error(GPU_BUSY))).toBe("oom");
    // No card at all is not a busy card.
    expect(classifyError(new BrainNeedsGraphicsCardError("no-gpu", NO_GPU))).not.toBe("oom");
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

  it("ownCodeFrame still returns rootName/rel:line", () => {
    const e = fail("TypeError: x\n    at f (/repo/src/core/x.ts:12:5)");
    expect(ownCodeFrame(e, "/repo/src/")).toBe("src/core/x.ts:12");
    expect(
      ownCodeFrame(fail("TypeError: x\n    at f (/repo/node_modules/z.js:1:1)"), "/repo/src"),
    ).toBeNull();
  });

  it("ownCodeFrames keeps the column and up to five of her caller frames", () => {
    const lines = Array.from(
      { length: 7 },
      (_, i) => `    at f${i} (/repo/src/core/x${i}.ts:${i + 10}:${i + 2})`,
    );
    const found = ownCodeFrames(fail(`TypeError: x\n${lines.join("\n")}`), "/repo/src");
    expect(found?.top).toEqual({ path: "/repo/src/core/x0.ts", line: 10, column: 2 });
    expect(found?.callers).toHaveLength(5);
    expect(found?.callers[0]).toEqual({ path: "/repo/src/core/x1.ts", line: 11, column: 3 });
  });

  it("ownCodeFrames returns null when the top frame is not hers even if a later one is", () => {
    const e = fail(
      "TypeError: x\n    at f (/repo/node_modules/z/i.js:1:1)\n    at g (/repo/src/core/y.ts:3:1)",
    );
    expect(ownCodeFrames(e, "/repo/src")).toBeNull();
  });

  it("callers outside srcRoot are left out", () => {
    const e = fail(
      "TypeError: x\n    at f (/repo/src/core/x.ts:1:1)\n    at g (/repo/node_modules/z/i.js:2:2)\n    at h (/repo/src/core/y.ts:3:4)",
    );
    expect(ownCodeFrames(e, "/repo/src")?.callers).toEqual([
      { path: "/repo/src/core/y.ts", line: 3, column: 4 },
    ]);
  });

  it("ownCodeFrames names the error", () => {
    const e = fail("RangeError: x\n    at f (/repo/src/core/x.ts:1:1)", () => new RangeError("x"));
    expect(ownCodeFrames(e, "/repo/src")?.errorName).toBe("RangeError");
    expect(ownCodeFrames(new Error("x"), "/repo/src")).toBeNull();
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

  it("a fetch that could not reach its server is never a fault in her code, wherever it was thrown", () => {
    const e = fail(
      "TypeError: fetch failed\n    at f (/repo/src/core/llamaServerBackend.ts:40:5)",
      () => new TypeError("fetch failed"),
    );
    expect(ownCodeFrame(e, "/repo/src", false)).toBeNull();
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

/** As `BrainTooSlowError` (llamaStreamDeadline.ts, on main) words it; matched without importing it. */
const TOO_SLOW =
  "Her brain reads too slowly on this processor to answer within 10 minutes, so the request timed out.";

describe("a brain too slow on this processor (G25)", () => {
  it("is its own class, by name or by how its message begins, though its words say timed out", () => {
    const named = Object.assign(new Error(TOO_SLOW), { name: "BrainTooSlowError" });
    expect(brainTooSlow(named)).toBe(true);
    expect(classifyError(named)).toBe("too-slow");
    // As the daemon's socket carries it, or a structured clone: the message alone.
    expect(classifyError(new Error(TOO_SLOW))).toBe("too-slow");
    expect(classifyError(structuredClone(named))).toBe("too-slow");
    // Named so, whatever its words.
    expect(classifyError(Object.assign(new Error("slow"), { name: "BrainTooSlowError" }))).toBe(
      "too-slow",
    );
  });

  it("leaves a stalled server, and every other timeout, a timeout", () => {
    const stalled = Object.assign(
      new Error(
        "Her brain stopped while reading the request: no progress for 60 seconds, so the request timed out.",
      ),
      { name: "BrainStalledError", code: "ETIMEDOUT" },
    );
    expect(brainTooSlow(stalled)).toBe(false);
    expect(classifyError(stalled)).toBe("timeout");
    expect(classifyError(new Error("The operation was aborted due to timeout"))).toBe("timeout");
    // Only at the start: a message that quotes the words further in is not this error.
    expect(classifyError(new Error(`llama-server said: ${TOO_SLOW}`))).toBe("timeout");
    expect(brainTooSlow(null)).toBe(false);
    expect(brainTooSlow(TOO_SLOW)).toBe(false);
  });
});
