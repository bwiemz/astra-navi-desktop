import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ app: {} }));

const { captureRect } = await import("../src/main/debugAids.ts");

describe("captureRect", () => {
  it("captures the crop the window shows in crop mode", () => {
    expect(captureRect({ mode: "crop", width: 280, height: 430, drawn: "bottom" })).toEqual({
      x: 480,
      y: 390,
      width: 280,
      height: 430,
    });
  });

  it("follows the drawn side", () => {
    const top = captureRect({ mode: "crop", width: 280, height: 700, drawn: "top" });
    const bottom = captureRect({ mode: "crop", width: 280, height: 700, drawn: "bottom" });
    expect(top?.y).toBe(390);
    expect(bottom?.y).toBe(120);
  });

  it("captures the whole page in fill mode or when the stage is gone", () => {
    expect(captureRect({ mode: "fill", width: 280, height: 430, drawn: "bottom" })).toBeUndefined();
    expect(captureRect(null)).toBeUndefined();
  });
});
