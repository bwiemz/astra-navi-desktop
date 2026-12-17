/**
 * The daemon's side of the fix brain: spawn the child that runs the model, speak JSON lines to it,
 * and stop it. Also the fallback brain for when she runs on the managed server.
 */
import { spawn, type ChildProcess } from "node:child_process";
import type { ProviderCompletionRequest } from "../../providers/types.ts";
import type { FixBrainCandidate } from "./brainPick.ts";
import type { FixBrain } from "./types.ts";

/**
 * The child's entry, repo-relative. It is spawned by path and run from source, not bundled, so
 * `tests/helpers/moduleGraph.ts` reads this constant to count it as a production entrypoint.
 */
export const BRAIN_CHILD_ENTRY = "src/core/selfRepair/codeFix/brainChild.ts";

const MAX_REPLY_LINE_BYTES = 1024 * 1024;
const STDERR_TAIL_CHARS = 2000;
const KILL_AFTER_MS = 3000;

type Ask = Parameters<FixBrain["ask"]>[0];
type Pending = { resolve(text: string): void; reject(err: Error): void };

function abortError(): Error {
  const err = new Error("The fix brain request was aborted.");
  err.name = "AbortError";
  return err;
}

export async function startChildBrain(opts: {
  nodeBinary: string;
  checkoutRoot: string;
  candidate: FixBrainCandidate;
  spawnImpl?: typeof spawn;
}): Promise<FixBrain> {
  const child: ChildProcess = (opts.spawnImpl ?? spawn)(
    opts.nodeBinary,
    [BRAIN_CHILD_ENTRY, opts.candidate.path],
    { cwd: opts.checkoutRoot, stdio: ["pipe", "pipe", "pipe"] },
  );
  const pending = new Map<string, Pending>();
  let nextId = 0;
  let deadReason: string | null = null;
  let stderrTail = "";
  let stdoutBuf = "";
  let discarding = false;

  const failAll = (message: string): void => {
    for (const p of [...pending.values()]) p.reject(new Error(message));
    pending.clear();
  };

  // Decode as UTF-8 across chunk boundaries: a character split between two chunks must not break.
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  // Stderr is always drained, so a chatty child can never fill the pipe and block.
  child.stderr?.on("data", (d: Buffer | string) => {
    stderrTail = (stderrTail + d.toString()).slice(-STDERR_TAIL_CHARS);
  });
  // A write to a child that has gone is reported through its exit; do not crash on EPIPE.
  child.stdin?.on("error", () => undefined);

  child.stdout?.on("data", (d: Buffer | string) => {
    stdoutBuf += d.toString();
    for (;;) {
      const nl = stdoutBuf.indexOf("\n");
      if (nl < 0) break;
      const line = stdoutBuf.slice(0, nl);
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (discarding) {
        discarding = false;
        continue;
      }
      if (line.length > MAX_REPLY_LINE_BYTES) {
        failAll("The fix brain sent a reply that was too large.");
        continue;
      }
      handleLine(line);
    }
    if (stdoutBuf.length > MAX_REPLY_LINE_BYTES) {
      // No newline within the cap: drop what we have and skip to the end of that line.
      stdoutBuf = "";
      discarding = true;
      failAll("The fix brain sent a reply that was too large.");
    }
  });

  function handleLine(line: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof msg !== "object" || msg === null) return;
    const { id, text, error } = msg as { id?: unknown; text?: unknown; error?: unknown };
    if (typeof id !== "string") return;
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    if (typeof text === "string") p.resolve(text);
    else
      p.reject(
        new Error(`The fix brain failed: ${typeof error === "string" ? error : "no answer"}`),
      );
  }

  const exited = new Promise<void>((resolve) => {
    let done = false;
    const finish = (code: number | null, signal: string | null, err?: Error): void => {
      if (done) return;
      done = true;
      const tail = stderrTail.trim();
      deadReason ??= `The fix brain process exited (${err ? err.message : (signal ?? `code ${code}`)})${tail ? `: ${tail}` : ""}`;
      failAll(deadReason);
      resolve();
    };
    child.once("exit", (code, signal) => finish(code, signal));
    child.once("error", (err) => finish(null, null, err));
  });

  return {
    label: opts.candidate.label,
    ask(req: Ask): Promise<string> {
      if (deadReason !== null) return Promise.reject(new Error(deadReason));
      if (req.signal.aborted) return Promise.reject(abortError());
      const id = String(++nextId);
      return new Promise<string>((resolve, reject) => {
        const onAbort = (): void => {
          if (!pending.delete(id)) return;
          child.stdin?.write(`${JSON.stringify({ id, cancel: true })}\n`);
          reject(abortError());
        };
        pending.set(id, {
          resolve: (text) => {
            req.signal.removeEventListener("abort", onAbort);
            resolve(text);
          },
          reject: (err) => {
            req.signal.removeEventListener("abort", onAbort);
            reject(err);
          },
        });
        req.signal.addEventListener("abort", onAbort, { once: true });
        // A temperature or seed left out stays out of the line; the child then uses 0 and its own.
        const { system, user, schema, maxTokens, temperature, seed } = req;
        child.stdin?.write(
          `${JSON.stringify({ id, system, user, schema, maxTokens, temperature, seed })}\n`,
        );
      });
    },
    async stop(): Promise<void> {
      if (deadReason === null) {
        deadReason = "The fix brain was stopped.";
        failAll(deadReason);
        child.kill("SIGTERM");
        const timer = setTimeout(() => child.kill("SIGKILL"), KILL_AFTER_MS);
        timer.unref();
        await exited;
        clearTimeout(timer);
      } else {
        await exited;
      }
    },
  };
}

/** The fallback when she runs on the managed server: it answers under the schema, and is not ours to stop. */
export function managedServerBrain(
  server: { complete(req: ProviderCompletionRequest): Promise<{ text: string }> },
  label: string,
): FixBrain {
  return {
    label,
    async ask(req: Ask): Promise<string> {
      if (req.signal.aborted) throw abortError();
      const answer = server.complete({
        taskId: "self-repair-code-fix",
        systemPrompt: req.system,
        messages: [{ role: "user", content: req.user }],
        responseSchema: req.schema,
        // Her own source never leaves this machine.
        dataClassification: "local-only",
        maxTokens: req.maxTokens,
        temperature: req.temperature ?? 0,
        ...(req.seed === undefined ? {} : { seed: req.seed }),
        signal: req.signal,
      });
      let onAbort: (() => void) | undefined;
      const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(abortError());
        req.signal.addEventListener("abort", onAbort, { once: true });
      });
      try {
        return (await Promise.race([answer, aborted])).text;
      } finally {
        if (onAbort) req.signal.removeEventListener("abort", onAbort);
        answer.catch(() => undefined);
      }
    },
    async stop(): Promise<void> {},
  };
}
