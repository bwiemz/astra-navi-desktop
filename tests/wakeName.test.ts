import { describe, expect, it } from "vitest";
import {
  afterWakeName,
  extractSafeLegacyFirstWordAlias,
  isValidWakeAlias,
  sanitizeLegacyWakeAliases,
  wakeAliasWarnings,
  wakeAliasesWithCharacter,
} from "../src/core/wakeName.ts";

describe("Wake-Name Aliases, Safety Validation & Utterance Stripping (F08b)", () => {
  it("validates Latin, multi-char, and 1-char CJK aliases while rejecting single Latin chars and empty strings", () => {
    expect(isValidWakeAlias("Astra")).toBe(true);
    expect(isValidWakeAlias("Navi-2")).toBe(true);
    expect(isValidWakeAlias("星見")).toBe(true);
    expect(isValidWakeAlias("アストラ")).toBe(true);
    expect(isValidWakeAlias("星")).toBe(true);

    // Single Latin/numeric character too short
    expect(isValidWakeAlias("a")).toBe(false);
    expect(isValidWakeAlias("1")).toBe(false);
    expect(isValidWakeAlias("")).toBe(false);
    expect(isValidWakeAlias("   ")).toBe(false);
  });

  it("extracts safe legacy first-word alias while skipping defaults, short titles, and stop-words", () => {
    expect(extractSafeLegacyFirstWordAlias("Miko Vance")).toBe("Miko");
    expect(extractSafeLegacyFirstWordAlias("Astra Navi")).toBeNull();
    expect(extractSafeLegacyFirstWordAlias("Mr. Smith")).toBeNull();
    expect(extractSafeLegacyFirstWordAlias("The Navigator")).toBeNull();
    expect(extractSafeLegacyFirstWordAlias("星 見")).toBeNull();
    expect(extractSafeLegacyFirstWordAlias("")).toBeNull();
  });

  it("deduplicates character aliases, keeps built-in Astra forms canonical, and strips leading wake phrase cleanly", () => {
    const aliases = wakeAliasesWithCharacter(["astra", "Nova", "Nova"], "Miko");
    expect(aliases).toContain("Miko");
    expect(aliases).toContain("Nova");
    expect(aliases).not.toContain("astra");

    expect(afterWakeName("Hey Astra, open my terminal", aliases)).toBe("open my terminal");
    expect(afterWakeName("Miko: check status", aliases)).toBe("check status");
    expect(afterWakeName("normal sentence", aliases)).toBeNull();

    // 1-char CJK ordinary word 星期天 rejected, while punctuation pause accepted
    expect(afterWakeName("星期天去公园", ["星"])).toBeNull();
    expect(afterWakeName("星，打开笔记", ["星"])).toBe("打开笔记");

    const sanitized = sanitizeLegacyWakeAliases(["ValidName", "a", "星"]);
    expect(sanitized).toEqual(["ValidName", "星"]);

    const warnings = wakeAliasWarnings(["you", "my", "Astra"]);
    expect(warnings.length).toBeGreaterThan(0);
  });
});
