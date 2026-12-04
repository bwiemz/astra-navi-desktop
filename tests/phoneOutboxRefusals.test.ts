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

/** The body of `static func answer(forStatus status: Int) -> Answer { ... }`, run as JS. */
function answerRule(swift: string): (status: number) => string {
  const body = /static func answer\(forStatus status: Int\) -> Answer \{\n([\s\S]*?)\n {4}\}/.exec(
    swift,
  )?.[1];
  if (!body) throw new Error("OfflineOutboxQueue.swift has no answer(forStatus:)");
  const js = body
    .replace(/\((\d+) \.\.< (\d+)\)\.contains\(status\)/g, "(status >= $1 && status < $2)")
    .replace(
      /if (.+?) \{/g,
      (_whole, condition: string) => `if (${condition.replace(/, /g, " && ")}) {`,
    )
    .replace(/return \.(\w+)/g, 'return "$1"');
  // Anything left that is not plain JS (a Swift construct the rewrite missed) fails here.
  return new Function("status", js) as (status: number) => string;
}

describe("the iOS offline outbox and what the station answers", () => {
  it("drops what is refused for good (4xx but 408 and 429, and 501), and keeps what may go later", async () => {
    const answer = answerRule(await read("OfflineOutboxQueue.swift"));
    const expected: Record<number, string> = {
      200: "sent",
      202: "sent",
      400: "refused",
      401: "refused",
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
    // Only "later" and no answer at all stop the flush, with the item kept.
    expect(flush).toMatch(/case \.later:\s*break sending/);
    expect(flush).toMatch(/catch \{[^}]*break sending/);
    expect(flush.match(/break sending/g)).toHaveLength(3);
    // The old rule (anything but 2xx stops the queue for good) is gone.
    expect(flush).not.toMatch(/\} else \{\s*break\s*\}/);
    // The station's own words are what the user sees.
    expect(swift).toMatch(/object\["error"\] as\? String/);
  });

  it("tells the user what was refused: in the Siri answer and in the app", async () => {
    const intents = await read("AstraAppIntents.swift");
    expect(intents).toMatch(/flushed\.refusalSummary/);
    expect(intents).toMatch(/return \.result\(dialog: "\\\(message\)"\)/);

    const app = await read("AstraStationApp.swift");
    expect(app).toMatch(/let flushed = await outbox\.flush\(/);
    expect(app).toMatch(/outboxRefusals = refused/);
    expect(app).toMatch(/\.alert\(\s*"Not sent"/);
    expect(app).toMatch(/Text\(outboxRefusals \?\? ""\)/);
  });
});
