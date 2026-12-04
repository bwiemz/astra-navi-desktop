import { describe, expect, it } from "vitest";
import { bwrapRequired } from "./helpers/bwrap.ts";
import { nodeTooOldMessage } from "./requireNode.ts";

describe("Node version guard for the test suites", () => {
  it("stops on a Node older than the engines floor, saying what to do", () => {
    const message = nodeTooOldMessage("22.12.0", ">=24");
    expect(message).toContain("These tests need Node >=24");
    expect(message).toContain("this is Node 22.12.0");
    expect(message).toContain("Switch to Node 24 or later (for example `nvm use 24`");
    expect(nodeTooOldMessage("24.1.0", ">=v24.2")).toContain(
      "Switch to Node 24.2 or later (for example `nvm use 24`",
    );
  });

  it("compares minor and patch parts, not only the major", () => {
    expect(nodeTooOldMessage("24.1.9", ">=24.2")).not.toBeNull();
    expect(nodeTooOldMessage("24.2.0", ">=24.2")).toBeNull();
    expect(nodeTooOldMessage("24.2.0", ">=24.2.1")).not.toBeNull();
    expect(nodeTooOldMessage("v24.2.1", ">=24.2.1")).toBeNull();
  });

  it("lets a Node at or above the floor through", () => {
    expect(nodeTooOldMessage("24.0.0", ">=24")).toBeNull();
    expect(nodeTooOldMessage("24.19.0", ">=24")).toBeNull();
    expect(nodeTooOldMessage("26.1.0", " >= 24 ")).toBeNull();
  });

  it("stops nothing when the engines range is not a plain >= floor", () => {
    expect(nodeTooOldMessage("18.0.0", "")).toBeNull();
    expect(nodeTooOldMessage("18.0.0", "^24 || ^26")).toBeNull();
    expect(nodeTooOldMessage("18.0.0", ">=24 <27")).toBeNull();
  });
});

describe("When a missing bubblewrap sandbox fails tests instead of skipping them", () => {
  it("fails them in CI on Linux", () => {
    expect(bwrapRequired({ CI: "true" }, "linux")).toBe(true);
    expect(bwrapRequired({ CI: "1" }, "linux")).toBe(true);
    expect(bwrapRequired({ CI: " TRUE " }, "linux")).toBe(true);
  });

  it("skips them outside CI, and on other platforms", () => {
    expect(bwrapRequired({}, "linux")).toBe(false);
    expect(bwrapRequired({ CI: "" }, "linux")).toBe(false);
    expect(bwrapRequired({ CI: "0" }, "linux")).toBe(false);
    expect(bwrapRequired({ CI: "false" }, "linux")).toBe(false);
    expect(bwrapRequired({ CI: "true" }, "darwin")).toBe(false);
    expect(bwrapRequired({ CI: "true" }, "win32")).toBe(false);
  });
});
