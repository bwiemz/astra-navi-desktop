import { describe, expect, it } from "vitest";
import { calmGcForModel, type GcSettings } from "../src/core/engine/externalMemoryGc.ts";

const GB = 1e9;

function fakeGc(v8Version = "15.6.75.63-electron.0"): GcSettings & { flags: string[] } {
  const flags: string[] = [];
  return { v8Version, heapLimitBytes: 4192 * 1024 * 1024, setFlag: (flag) => flags.push(flag), flags };
}

describe("garbage collection beside a large built-in model", () => {
  it("is calmed while the model is loaded and put back once it is gone", () => {
    const gc = fakeGc();
    const release = calmGcForModel(16.5 * GB, gc);
    expect(gc.flags).toEqual(["--no-incremental-marking"]);
    release();
    release();
    expect(gc.flags).toEqual(["--no-incremental-marking", "--incremental-marking"]);
  });

  it("stays calmed until the last of two models is gone", () => {
    const gc = fakeGc();
    const first = calmGcForModel(16.5 * GB, gc);
    const second = calmGcForModel(9 * GB, gc);
    first();
    expect(gc.flags).toEqual(["--no-incremental-marking"]);
    second();
    expect(gc.flags).toEqual(["--no-incremental-marking", "--incremental-marking"]);
  });

  it("is left alone for a model that cannot reach the limit, and in a V8 that does not count it", () => {
    const small = fakeGc();
    calmGcForModel(2.7 * GB, small)();
    expect(small.flags).toEqual([]);
    const node24 = fakeGc("13.6.233.17-node.66");
    calmGcForModel(16.5 * GB, node24)();
    expect(node24.flags).toEqual([]);
  });
});
