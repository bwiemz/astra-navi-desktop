import { describe, expect, it } from "vitest";
import { looksLikeFailedResult } from "../src/core/agentTools.ts";
import { isFailedToolResult } from "../src/core/sharedToolLoop.ts";

describe("how a tool says that nothing happened", () => {
  it("counts a missing id, a refused move and an unavailable feature as failed", () => {
    for (const answer of [
      "No reminder has the id r7.",
      "No memory has the id 12.",
      "That one can't be moved; cancel it and set a new one.",
      "Nothing was moved: the change could not be saved, so reminder [r7] keeps its old time.",
      "Nothing was resumed: no stopped mission has the id m1.",
      "Nothing was pinned: no open or completed mission has the id m1.",
      "Nothing was planned: missions are not available.",
      "Nothing is watched: build watches are not available.",
      "There is no phone paired with this computer yet.",
      "No player is open, so there is nothing to control.",
      "That window is excluded by your privacy exclusion rules.",
    ]) {
      expect(looksLikeFailedResult(answer), answer).toBe(true);
      expect(isFailedToolResult(answer), answer).toBe(true);
    }
  });

  it("leaves answers alone that report a real result, an empty one included", () => {
    for (const answer of [
      "Cancelled reminder r7.",
      "Moved reminder [r7] to 18:00.",
      "Nothing is playing and no player is open.",
      "Nothing has been started.",
      "No reminders are set.",
      "Nothing saved matches that.",
      "Volume is at 40%.",
      "No, the shop closes at six.",
    ]) {
      expect(looksLikeFailedResult(answer), answer).toBe(false);
      expect(isFailedToolResult(answer), answer).toBe(false);
    }
  });
});
