/**
 * The model behind her voice is shared by every voice of the same kind, so letting one voice go
 * (a changed setting builds a new one) keeps it. It must still go after a quiet while.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_ONNX_IDLE_EVICT_MS,
  OnnxRuntimePool,
  type ResourceGovernor,
} from "../src/core/resourceGovernor.ts";
import { OnnxVoice } from "../src/core/voice/onnxVoice.ts";
import { standInVoice, type StandInVoice } from "./helpers/standInVoice.ts";

const KOKORO = "voice:tts:kokoro";

afterEach(() => OnnxVoice.disposeSharedEngines());

function quietRoom(): {
  pool: OnnxRuntimePool;
  stand: StandInVoice;
  voice: (options?: { speed?: number; shareSession?: boolean }) => OnnxVoice;
  quietFor: (ms: number) => Promise<string[]>;
} {
  let clock = 1_800_000_000_000;
  const pool = new OnnxRuntimePool({ now: () => clock });
  const stand = standInVoice();
  return {
    pool,
    stand,
    voice: (options = {}) =>
      new OnnxVoice({
        cacheDir: "/nowhere",
        voice: "af_heart",
        speed: options.speed ?? 1,
        loadEngine: stand.loadEngine,
        shareSession: options.shareSession ?? true,
        resourceGovernor: { onnxPool: pool } as ResourceGovernor,
      }),
    quietFor: (ms) => {
      clock += ms;
      return pool.evictIdle();
    },
  };
}

const listed = (pool: OnnxRuntimePool): string[] => pool.list().map((session) => session.id);

describe("her voice after a quiet while", () => {
  it("goes although its settings were changed after she last spoke", async () => {
    const { pool, stand, voice, quietFor } = quietRoom();
    const before = voice();
    await before.synthesize("Hello there.", "en");
    await before.dispose();
    const after = voice({ speed: 1.2 });
    expect(after.isWarm()).toBe(true);
    expect(await quietFor(DEFAULT_ONNX_IDLE_EVICT_MS - 1)).toEqual([]);
    expect(stand.disposed).toBe(0);
    expect(await quietFor(1)).toEqual([KOKORO]);
    expect(stand.disposed).toBe(1);
    expect(after.isWarm()).toBe(false);
    expect(listed(pool)).toEqual([]);
    await after.synthesize("Hello again.", "en");
    expect(stand.loads).toBe(2);
  });

  it("stays for the new voice when that has spoken since", async () => {
    const { stand, voice, quietFor } = quietRoom();
    const before = voice();
    await before.synthesize("Hello there.", "en");
    await before.dispose();
    await quietFor(DEFAULT_ONNX_IDLE_EVICT_MS - 1);
    await voice({ speed: 1.2 }).synthesize("Hello again.", "en");
    expect(await quietFor(DEFAULT_ONNX_IDLE_EVICT_MS - 1)).toEqual([]);
    expect(stand.loads).toBe(1);
    expect(stand.disposed).toBe(0);
  });

  it("no longer counts once it has been put away otherwise", async () => {
    const { pool, stand, voice } = quietRoom();
    await voice().synthesize("Hello there.", "en");
    expect(listed(pool)).toEqual([KOKORO]);
    await OnnxVoice.disposeSharedEngines();
    expect(stand.disposed).toBe(1);
    expect(listed(pool)).toEqual([]);

    const own = voice({ shareSession: false });
    await own.synthesize("Hello there.", "en");
    expect(listed(pool)).toEqual([KOKORO]);
    await own.rest();
    expect(stand.disposed).toBe(2);
    expect(listed(pool)).toEqual([]);
  });
});
