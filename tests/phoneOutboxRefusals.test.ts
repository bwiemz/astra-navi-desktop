import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The iOS app's offline outbox, read as source: there is no Swift toolchain here, so nothing
 * of it is compiled. Its rule for what the station's answer means is lifted out of the Swift
 * and run, and the flush and its callers are checked for using it. (The Android app hands
 * what it queued to the station page, whose drain is run in stationPageScript.test.ts.)
 */

const IOS_SOURCES = join(process.cwd(), "ios-app", "Sources");
const read = (file: string): Promise<string> => readFile(join(IOS_SOURCES, file), "utf8");

/** The body of `static func answer(forStatus:need:) -> Answer { ... }`, run as JS. */
function answerRule(swift: string): (status: number, need?: string | null) => string {
  const signature =
    /static func answer\(forStatus status: Int, need: String\? = nil\) -> Answer \{/;
  const body = new RegExp(`${signature.source}\\n([\\s\\S]*?)\\n {4}\\}`).exec(swift)?.[1];
  if (!body) throw new Error("OfflineOutboxQueue.swift has no answer(forStatus:)");
  const js = body
    .replace(/\((\d+) \.\.< (\d+)\)\.contains\(status\)/g, "(status >= $1 && status < $2)")
    .replace(
      /if (.+?) \{/g,
      (_whole, condition: string) => `if (${condition.replace(/, /g, " && ")}) {`,
    )
    .replace(/return \.(\w+)/g, 'return "$1"')
    .replace(/\bnil\b/g, "null");
  // Anything left that is not plain JS (a Swift construct the rewrite missed) fails here.
  const rule = new Function("status", "need", js) as (
    status: number,
    need: string | null,
  ) => string;
  return (status, need = null) => rule(status, need);
}

describe("the iOS offline outbox and what the station answers", () => {
  it("drops what is refused for good (4xx but 401, 408 and 429, and 501), and keeps what may go later", async () => {
    const answer = answerRule(await read("OfflineOutboxQueue.swift"));
    const expected: Record<number, string> = {
      200: "sent",
      202: "sent",
      400: "refused",
      // Not signed in, or no longer paired: about the device, so the whole queue waits.
      401: "later",
      // A 403 that names nothing the device needs is about the item (e.g. not allowed for it).
      403: "refused",
      404: "refused",
      408: "later",
      409: "refused",
      413: "refused",
      429: "later",
      500: "later",
      501: "refused",
      502: "later",
      503: "later",
      504: "later",
      302: "refused",
    };
    for (const [status, meaning] of Object.entries(expected)) {
      expect(answer(Number(status)), `HTTP ${status}`).toBe(meaning);
    }
    // A 403 saying the device needs an account set up on the PC keeps the item.
    expect(answer(403, "account")).toBe("later");
    expect(answer(401, "sign-in")).toBe("later");
  });

  it("goes on past a refused item, saying which and why, and stops only for one that may go later", async () => {
    const swift = await read("OfflineOutboxQueue.swift");
    const flush = /public func flush\([\s\S]*?\n {4}\}\n/.exec(swift)?.[0] ?? "";
    expect(flush).toContain("-> FlushResult");
    expect(flush).toMatch(/sending: for item in items/);
    // A refusal removes the item, keeps the station's reason, and the loop carries on.
    expect(flush).toMatch(
      /case \.refused:\s*remove\(id: item\.id\)[\s\S]*?refusalReason\(from: data[\s\S]*?result\.refused\.append/,
    );
    // Only "later" and no answer at all stop the flush, with the item kept; when the station
    // turned the device away, its reason is kept to be shown.
    expect(flush).toMatch(/answer\(forStatus: http\.statusCode, need: need\)/);
    expect(flush).toMatch(/case \.later:[^]*?result\.heldBack = [^]*?break sending/);
    expect(flush).toMatch(/catch \{[^}]*break sending/);
    expect(flush.match(/break sending/g)).toHaveLength(3);
    // The old rule (anything but 2xx stops the queue for good) is gone.
    expect(flush).not.toMatch(/\} else \{\s*break\s*\}/);
    // The station's own words are what the user sees.
    expect(swift).toMatch(/object\["error"\] as\? String/);
  });

  it("tells the user what was refused, and why the rest waits: in the Siri answer and in the app", async () => {
    const swift = await read("OfflineOutboxQueue.swift");
    expect(swift).toMatch(/\[refusalSummary, heldBack\.map \{ "Still queued: /);
    const intents = await read("AstraAppIntents.swift");
    expect(intents).toMatch(/flushed\.notice/);
    expect(intents).toMatch(/return \.result\(dialog: "\\\(message\)"\)/);

    const app = await read("AstraStationApp.swift");
    expect(app).toMatch(/let flushed = await outbox\.flush\(/);
    expect(app).toMatch(/outboxRefusals = notice/);
    expect(app).toMatch(/\.alert\(\s*"Outbox"/);
    expect(app).toMatch(/Text\(outboxRefusals \?\? ""\)/);
  });
});
