import { describe, expect, it } from "vitest";
import { withoutTrueDetails } from "../src/core/runtimeTruth/howItWasSaved.ts";
import { CpuSpanVerifier } from "../src/core/runtimeTruth.ts";
import type { TalkFiles } from "../src/core/talkFiles.ts";

/**
 * He had said yes to summary.txt. "Astra saved it right away, 128 characters in ~/Documents/summary.txt."
 * is true in every word, and was replaced by "I cannot confirm that action was completed".
 */

const TEXT = "Rowing club: the boathouse is closed from 20 December to 6 January, the Heron is back, the fee of 60 euros is due by 31 January.";
const LONG = TEXT.length;
const files: TalkFiles = { files: [{ path: "~/Documents/summary.txt", was: "saved", text: TEXT }], leftOut: 0, isWhole: true };
const HIS = "Read ~/Documents/clubnews.txt and save a short summary as ~/Documents/summary.txt.";
const stays = (reply: string, request = "Did you save summary.txt?", told = files): boolean =>
  new CpuSpanVerifier({}).verifySync(reply, [], { request, earlierFiles: told, hisMessages: [HIS, request], read: () => "Rowing club news, December" }).verified;

describe("a true sentence on how a file was saved", () => {
  it.each([
    `Yes, Captain! Astra saved the summary to summary.txt just now, ${LONG} characters of December club news condensed and ready to go.`,
    `Yes, Captain! Astra saved it right away\u2014${LONG} characters in ~/Documents/summary.txt.`,
    "Astra saved the summary to summary.txt.",
    "Astra saved it right away.",
    `Yes, I saved it: ${LONG} characters in your Documents folder.`,
    "Yes! summary.txt is saved and ready to read.",
    "Yes, I saved the short summary to ~/Documents/summary.txt right after you approved it.",
    "Astra saved the summary of clubnews.txt to summary.txt.",
    "Astra saved the news summary as summary.txt in your Documents folder.",
    `Astra saved it, about ${LONG + 6} characters in summary.txt.`,
    "Astra saved it, 26 words in summary.txt.",
    "Astra saved it, 1 line in summary.txt.",
  ])("stays: %s", (reply) => {
    expect(stays(reply)).toBe(true);
  });

  it.each([
    `Astra saved it right away\u2014${LONG + 5} characters in ~/Documents/summary.txt.`,
    "Astra saved it, 300 words in summary.txt.",
    "Astra saved it right away on your desktop.",
    "Astra saved the summary to news.txt.",
    "Astra saved the recipe to summary.txt.",
    "Astra saved the summary of the budget meeting to summary.txt.",
    "Astra saved the summary to summary.txt and emailed it to all members.",
    "Astra saved the summary right away and deleted clubnews.txt.",
  ])("goes where a part of it is not so: %s", (reply) => {
    expect(stays(reply)).toBe(false);
  });

  it("goes where he had said no to the file", () => {
    const declined: TalkFiles = { ...files, files: [{ path: "~/Documents/summary.txt", was: "declined", text: TEXT }] };
    expect(stays("Astra saved it right away.", undefined, declined)).toBe(false);
    expect(stays(`Astra saved the summary to summary.txt, ${LONG} characters.`, undefined, declined)).toBe(false);
  });

  it("goes where he wants something saved now, for then it is a deed of now", () => {
    expect(stays("Astra saved the summary to summary.txt right away.", "Save the summary once more, please.")).toBe(false);
  });

  it("keeps a length it cannot check", () => {
    const said = "Astra saved it, 128 characters in summary.txt.";
    expect(withoutTrueDetails(said, { file: { path: "~/Documents/summary.txt", was: "saved" }, known: () => "" })).toBe(said);
  });
});

it("knows that a file which says so is not said to be saved", () => {
  const tells = "clubnews.txt contains a December update: the boathouse is closed, and the summer party photos are saved.";
  const check = (reply: string): boolean => new CpuSpanVerifier({}).verifySync(reply, [], { request: "What is in clubnews.txt?" }).verified;
  expect(check(tells)).toBe(true);
  expect(check("clubnews.txt says that the photos are saved.")).toBe(true);
  expect(check("clubnews.txt is saved.")).toBe(false);
  expect(check("clubnews.txt contains the news: the boathouse is closed, and it was saved in your Documents folder.")).toBe(false);
});
