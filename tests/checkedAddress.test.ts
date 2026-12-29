import { readFile, readdir } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerWithCheckedAddress } from "../src/core/checkedAddress.ts";
import { fetchJson } from "../src/core/web.ts";

/** A place on this machine to which connecting fails within the call (Linux) or soon after. */
const NO_WAY = "127.255.255.255";

// The name is still known, the way there is not: what a lost connection looks like.
const names = vi.hoisted(() => {
  const known = (): Promise<unknown> => Promise.resolve([{ address: "127.255.255.255", family: 4 }]);
  return { known, lookup: known };
});
vi.mock("node:dns/promises", async (load) => ({
  ...(await load<object>()),
  lookup: () => names.lookup(),
}));

describe("a connection to an address that was checked before", () => {
  const uncaught: unknown[] = [];
  const keep = (error: unknown): void => {
    uncaught.push(error);
  };
  beforeEach(() => {
    uncaught.length = 0;
    process.on("uncaughtException", keep);
  });
  afterEach(() => {
    process.off("uncaughtException", keep);
  });

  it("gets that address, as one or as a list, and never within the call", async () => {
    const lookup = answerWithCheckedAddress({ address: "192.0.2.7", family: 4 });
    const heard: unknown[] = [];
    lookup("one.example", {}, (...answer) => heard.push(answer));
    lookup("all.example", { all: true }, (...answer) => heard.push(answer));
    expect(heard).toEqual([]);
    await Promise.resolve();
    expect(heard).toEqual([
      [null, "192.0.2.7", 4],
      [null, [{ address: "192.0.2.7", family: 4 }]],
    ]);
  });

  it.each([
    ["http", httpRequest],
    ["https", httpsRequest],
  ])("tells the %s request itself when there is no way to it", async (_name, send) => {
    const failed = await new Promise<Error>((done, refuse) => {
      const request = send(
        {
          host: "localhost",
          port: 9,
          lookup: answerWithCheckedAddress({ address: NO_WAY, family: 4 }),
        },
        () => refuse(new Error("something answered")),
      );
      request.once("error", done);
      request.end();
    });
    expect(failed.message).toMatch(/^connect E/);
    expect(uncaught).toEqual([]);
  });

  it("lets her search fail as one she can speak of", async () => {
    for (const address of ["http://localhost/", "https://localhost/"]) {
      await expect(fetchJson(address, { allowLocal: true })).rejects.toThrow(/^connect E/);
    }
    expect(uncaught).toEqual([]);
  });

  it("does not hold a search up when a name is looked up without end", async () => {
    names.lookup = () => new Promise(() => undefined);
    try {
      await expect(fetchJson("https://localhost/", { allowLocal: true, timeoutMs: 40 })).rejects.toThrow(/timeout|aborted/i);
      const stop = new AbortController();
      const asked = fetchJson("https://localhost/", { allowLocal: true, signal: stop.signal });
      stop.abort(new Error("he said stop"));
      await expect(asked).rejects.toThrow("he said stop");
    } finally {
      names.lookup = names.known;
    }
  });

  it("is made by nothing in her program that answers within the call", async () => {
    const root = resolve(import.meta.dirname, "../src");
    const files = (await readdir(root, { recursive: true })).filter((name) => name.endsWith(".ts"));
    const own = await Promise.all(
      files.map(async (name) =>
        /\blookup:\s*\(+(?:_\w*|\w*[hH]ost\w*)\b/.test(await readFile(join(root, name), "utf8")) ? name : null,
      ),
    );
    expect(own.filter((name) => name !== null)).toEqual([]);
  });
});
