import { describe, expect, it } from "vitest";
import { SharedStart } from "../src/core/sharedStart.ts";

/** A start that ends when it is told to, and counts how many there are at a time. */
function starts(): {
  start: (signal: AbortSignal) => Promise<string>;
  begun: AbortSignal[];
  mostAtOnce: () => number;
  finish: (how?: Error) => void;
} {
  const begun: AbortSignal[] = [];
  let now = 0;
  let most = 0;
  let end: (how?: Error) => void = () => undefined;
  return {
    begun,
    mostAtOnce: () => most,
    finish: (how) => end(how),
    start: (signal) => {
      begun.push(signal);
      now += 1;
      most = Math.max(most, now);
      const name = `server ${begun.length}`;
      return new Promise((resolve, reject) => {
        end = (how) => {
          now -= 1;
          if (how) reject(how);
          else resolve(name);
        };
      });
    },
  };
}
const soon = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("a start that several wait for", () => {
  it("is one start, and all get its result", async () => {
    const shared = new SharedStart<string>();
    const { start, begun, finish } = starts();
    const both = Promise.all([shared.join(start), shared.join(start)]);
    await soon();
    expect(shared.isRunning).toBe(true);
    finish();
    expect(await both).toEqual(["server 1", "server 1"]);
    expect(begun).toHaveLength(1);
    expect(shared.isRunning).toBe(false);
  });

  it("goes on for the others when one stops waiting, who is let go at once", async () => {
    const shared = new SharedStart<string>();
    const { start, begun, finish } = starts();
    const first = new AbortController();
    const one = shared.join(start, first.signal);
    const other = shared.join(start);
    await soon();
    first.abort();
    expect(await one).toBeNull();
    expect(begun[0]?.aborted).toBe(false);
    finish();
    expect(await other).toBe("server 1");
  });

  it("is given up when nobody waits, and the next one begins only once it is over", async () => {
    const shared = new SharedStart<string>();
    const { start, begun, finish, mostAtOnce } = starts();
    const first = new AbortController();
    const one = shared.join(start, first.signal);
    await soon();
    first.abort();
    expect(await one).toBeNull();
    expect(begun[0]?.aborted).toBe(true);
    const next = shared.join(start);
    await soon();
    expect(begun).toHaveLength(1);
    finish();
    await soon();
    expect(begun).toHaveLength(2);
    finish();
    expect(await next).toBe("server 2");
    expect(mostAtOnce()).toBe(1);
  });

  it("tells everyone when it fails, and can be tried again", async () => {
    const shared = new SharedStart<string>();
    const { start, finish } = starts();
    const both = Promise.allSettled([shared.join(start), shared.join(start)]);
    await soon();
    finish(new Error("no room"));
    expect((await both).map(({ status }) => status)).toEqual(["rejected", "rejected"]);
    const again = shared.join(start);
    await soon();
    finish();
    expect(await again).toBe("server 2");
  });

  it("is not begun for one who has stopped already", async () => {
    const shared = new SharedStart<string>();
    const { start, begun } = starts();
    expect(await shared.join(start, AbortSignal.abort())).toBeNull();
    await soon();
    expect(begun).toHaveLength(0);
  });
});
