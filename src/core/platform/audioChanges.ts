import { spawn, type ChildProcess, type ChildProcessByStdio } from "node:child_process";
import { Socket } from "node:net";
import type { Readable } from "node:stream";
import { ABSENT_PROGRAM_MS } from "../absentPrograms.ts";

/** A stream of sound: `source-output` when something records, `sink-input` when it plays. */
export type AudioChange = "recording" | "playing";

/** Tells at once when a program starts, changes or ends a recording or a playback. */
export interface AudioChanges {
  /** Whether every change is told right now. While false, whoever needs to know has to look. */
  readonly live: boolean;
  /** `change` is null when `live` has just become true: something may have changed before that. */
  onChange(listener: (change: AudioChange | null) => void): () => void;
  start(): void;
  stop(): void;
}

/** `pactl subscribe` says nothing once it is connected; one still running after this long is. */
const CONNECTED_AFTER_MS = 2_000;
/** Until it is started again after it ended: the sound service restarts, or is not there. */
const RETRY_MS = 60_000;
const MAX_LINE = 4_096;
/** What a shell ends with when the program it was to become is not there. */
const NOT_FOUND = 127;
/**
 * The shell becomes the program, and the system ends that one when she ends, however she does:
 * by itself `pactl` would notice only at the next sound. Where `setpriv` is missing or too old
 * to do so (util-linux before 2.33, busybox) the program runs all the same.
 */
const ENDS_WITH_HER = `if setpriv --pdeathsig TERM true 2>/dev/null
then exec setpriv --pdeathsig TERM "$@"
else exec "$@"
fi`;

export interface PactlAudioChangesOptions {
  /** The program that prints the events; replaced in tests. */
  command?: readonly [program: string, ...args: string[]];
}

/**
 * PulseAudio's and PipeWire's own list of events, from one `pactl subscribe` that stays open, in
 * place of a program started every few seconds to look.
 */
export class PactlAudioChanges implements AudioChanges {
  private readonly command: readonly [string, ...string[]];
  private readonly listeners = new Set<(change: AudioChange | null) => void>();
  private child: ChildProcess | null = null;
  private timer: NodeJS.Timeout | null = null;
  private wanted = false;
  private isLive = false;

  constructor(options: PactlAudioChangesOptions = {}) {
    this.command = options.command ?? ["pactl", "subscribe"];
  }

  get live(): boolean {
    return this.isLive;
  }

  onChange(listener: (change: AudioChange | null) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  start(): void {
    if (this.wanted) return;
    this.wanted = true;
    this.open();
  }

  stop(): void {
    this.wanted = false;
    this.isLive = false;
    this.setTimer(null);
    this.child?.kill();
    this.child = null;
  }

  private setTimer(run: (() => void) | null, ms = 0): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = run === null ? null : setTimeout(run, ms);
    this.timer?.unref();
  }

  private tell(change: AudioChange | null): void {
    for (const listener of this.listeners) listener(change);
  }

  private open(): void {
    let child: ChildProcessByStdio<null, Readable, null>;
    try {
      child = spawn("sh", ["-c", ENDS_WITH_HER, "sh", ...this.command], {
        stdio: ["ignore", "pipe", "ignore"],
        // In the C locale the words are the ones looked for below.
        env: { ...process.env, LC_ALL: "C" },
      });
    } catch {
      this.setTimer(() => this.open(), ABSENT_PROGRAM_MS);
      return;
    }
    this.child = child;
    // Neither it nor its output keeps her running when all else has ended.
    child.unref();
    if (child.stdout instanceof Socket) child.stdout.unref();
    let retryMs = RETRY_MS;
    const ended = (): void => {
      if (this.child !== child) return;
      this.child = null;
      this.isLive = false;
      this.setTimer(() => this.open(), retryMs);
    };
    child.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") retryMs = ABSENT_PROGRAM_MS;
      ended();
    });
    child.on("exit", (code) => {
      if (code === NOT_FOUND) retryMs = ABSENT_PROGRAM_MS;
      ended();
    });
    let rest = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (text: string) => {
      const lines = (rest + text).split("\n");
      rest = lines.pop() ?? "";
      if (rest.length > MAX_LINE) rest = "";
      if (this.child !== child) return;
      if (lines.some((line) => line.includes(" on source-output "))) this.tell("recording");
      if (lines.some((line) => line.includes(" on sink-input "))) this.tell("playing");
    });
    this.setTimer(() => {
      this.isLive = true;
      this.tell(null);
    }, CONNECTED_AFTER_MS);
  }
}
