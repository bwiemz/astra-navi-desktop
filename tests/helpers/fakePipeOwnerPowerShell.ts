/**
 * A stand-in for the PowerShell that answers pipe-owner checks (src/daemon/windowsPipeOwner.ts):
 * it reads one base64 pipe path per line on stdin and answers each as the test says, the way the
 * real script does. Nothing is started for real.
 */
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { PipeOwnerChild, PipeOwnerSpawn } from "../../src/daemon/windowsPipeOwner.ts";

/** How the stand-in answers one pipe: its owner, Windows' refusal, a raw line, nothing, or dying. */
export type FakeAnswer =
  | { sid: string }
  | { refuse: string }
  | { raw: string }
  | {
      exit: {
        code: number | null;
        signal?: NodeJS.Signals;
        stderr?: string;
        /** Writes stderr after "exit" and before "close", as a real child may. */
        stderrAfterExit?: boolean;
      };
    }
  | "silent";

export class FakePipeOwnerPowerShell extends EventEmitter implements PipeOwnerChild {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  /** Each pipe path it was asked about, in order. */
  readonly asked: string[] = [];
  killed = false;
  /** Its stdin was closed, as when the helper lets it go. */
  ended = false;
  unrefCalled = false;
  private buf = "";
  private exited = false;
  private readonly answerFor: (pipePath: string) => FakeAnswer;

  constructor(answerFor: (pipePath: string) => FakeAnswer) {
    super();
    this.answerFor = answerFor;
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (chunk: string) => {
      this.buf += chunk;
      let nl = this.buf.indexOf("\n");
      while (nl !== -1) {
        const line = this.buf.slice(0, nl);
        this.buf = this.buf.slice(nl + 1);
        this.ask(Buffer.from(line.trim(), "base64").toString("utf8"));
        nl = this.buf.indexOf("\n");
      }
    });
    this.stdin.on("end", () => {
      this.ended = true;
      this.exit(0, null);
    });
  }

  /** Writes one line to stdout, as the script would. */
  reply(line: string): void {
    this.stdout.write(`${line}\r\n`);
  }

  kill(): boolean {
    this.killed = true;
    this.exit(null, "SIGTERM");
    return true;
  }

  unref(): void {
    this.unrefCalled = true;
  }

  private ask(pipePath: string): void {
    this.asked.push(pipePath);
    const answer = this.answerFor(pipePath);
    if (answer === "silent") return;
    setImmediate(() => {
      if (this.exited) return;
      if ("sid" in answer) this.reply(`ok ${answer.sid}`);
      else if ("refuse" in answer) {
        this.reply(`err ${Buffer.from(answer.refuse, "utf8").toString("base64")}`);
      } else if ("raw" in answer) this.reply(answer.raw);
      else {
        const { code, signal, stderr, stderrAfterExit } = answer.exit;
        if (stderr && !stderrAfterExit) this.stderr.write(stderr);
        setImmediate(() => this.exit(code, signal ?? null, stderrAfterExit ? stderr : undefined));
      }
    });
  }

  /** Ends as a child does: "exit", then (after its streams are done) "close". */
  private exit(code: number | null, signal: NodeJS.Signals | null, lateStderr?: string): void {
    if (this.exited) return;
    this.exited = true;
    setImmediate(() => {
      this.emit("exit", code, signal);
      if (lateStderr) this.stderr.write(lateStderr);
      setImmediate(() => this.emit("close", code, signal));
    });
  }
}

/** A `spawnFn` that starts stand-ins, keeping each one and the program it was started as. */
export function fakePipeOwnerSpawn(answerFor: (pipePath: string) => FakeAnswer): {
  spawnFn: PipeOwnerSpawn;
  children: FakePipeOwnerPowerShell[];
  started: { file: string; args: readonly string[] }[];
} {
  const children: FakePipeOwnerPowerShell[] = [];
  const started: { file: string; args: readonly string[] }[] = [];
  return {
    children,
    started,
    spawnFn: (file, args) => {
      started.push({ file, args });
      const child = new FakePipeOwnerPowerShell(answerFor);
      children.push(child);
      return child;
    },
  };
}
