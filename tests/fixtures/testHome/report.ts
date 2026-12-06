import { appendFileSync } from "node:fs";

/** What a fixture tells tests/testHomeRemoval.test.ts it left behind, one JSON line each. */
export interface LeftBehind {
  file: string;
  home: string;
  pid?: number;
  held?: string;
}

export const LEFT_BEHIND_REPORT_ENV = "ASTRA_TEST_LEFT_BEHIND_REPORT";

export function reportLeftBehind(entry: LeftBehind): void {
  const report = process.env[LEFT_BEHIND_REPORT_ENV];
  if (!report)
    throw new Error(
      `${LEFT_BEHIND_REPORT_ENV} is not set: run through tests/testHomeRemoval.test.ts`,
    );
  appendFileSync(report, `${JSON.stringify(entry)}\n`);
}
