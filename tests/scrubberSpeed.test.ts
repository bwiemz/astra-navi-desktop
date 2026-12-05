import { Worker } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import {
  ADVERSARIAL,
  CALL_SITES,
  withinBound,
  type TimingMessage,
  type TimingRequest,
} from "./helpers/scrubberTiming.worker.ts";

/**
 * Every place text is scrubbed of secrets (the cloud scrubber, support bundles and what uses
 * their text scrubber: cost-audit rows and AI output reports, peer sync payloads, cross-device
 * text) and the sanitizers that frame connector and skill text, on inputs built to make a
 * pattern backtrack, at 200 kB and 800 kB: four times the input must take at most eight
 * times as long (`withinBound`). Each call site runs in a worker, so a pattern that grows with
 * the square of its input fails here at `CASE_BUDGET_MS` instead of holding the test run.
 */

const SIZES = [200_000, 800_000] as const;
const CASE_BUDGET_MS = 20_000;

interface Timing {
  input: string;
  smallMs: number;
  largeMs: number;
}

function timeCallSite(site: string): Promise<Timing[]> {
  return new Promise((resolve, reject) => {
    const request: TimingRequest = { scrubberTiming: true, site, sizes: SIZES };
    const worker = new Worker(new URL("./helpers/scrubberTiming.worker.ts", import.meta.url), {
      workerData: request,
    });
    const timings: Timing[] = [];
    let running = "(loading)";
    let ended = false;
    let timer: NodeJS.Timeout | undefined;
    const arm = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        // Only a worker stuck in a pattern is stopped; one that finished exits by itself.
        void worker.terminate();
        reject(
          new Error(
            `${site}: "${running}" did not finish within ${CASE_BUDGET_MS} ms at ${SIZES[0] / 1000} and ${SIZES[1] / 1000} kB`,
          ),
        );
      }, CASE_BUDGET_MS);
    };
    arm();
    worker.on("message", (message: TimingMessage) => {
      if (message.kind === "start") {
        running = message.input;
        arm();
      } else if (message.kind === "done") {
        timings.push(message);
      } else {
        ended = true;
        running = "(exiting)";
      }
    });
    worker.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    worker.on("exit", (code) => {
      clearTimeout(timer);
      if (ended && code === 0) resolve(timings);
      else reject(new Error(`${site}: the worker exited with ${code} while on "${running}"`));
    });
  });
}

describe("the scrubbers on hostile input", () => {
  it.each(Object.keys(CALL_SITES))(
    "stay linear in %s",
    async (site) => {
      const timings = await timeCallSite(site);
      expect(timings.map((t) => t.input)).toEqual(ADVERSARIAL.map(([input]) => input));
      for (const { input, smallMs, largeMs } of timings) {
        expect(
          withinBound(smallMs, largeMs),
          `${input}: ${smallMs.toFixed(1)} ms at 200 kB, then ${largeMs.toFixed(1)} ms at 800 kB`,
        ).toBe(true);
      }
      const slowest = [...timings].sort((a, b) => b.largeMs - a.largeMs)[0];
      console.info(
        `[scrubber speed] ${site}: slowest at 800 kB ${slowest?.input} ${slowest?.largeMs.toFixed(0)} ms`,
      );
    },
    600_000,
  );
});
