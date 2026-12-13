import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { CausalDryRunner } from "../src/core/dryRun.ts";
import { TOOLS } from "../src/core/permissions.ts";
import {
  compileSafeRegex,
  MAX_SAFE_REGEX_BACKTRACKING_INPUT_LENGTH,
  MAX_SAFE_REGEX_INPUT_LENGTH,
  testSafeRegex,
  testSafeRegexSync,
} from "../src/core/safeRegex.ts";
import {
  type CompiledSkill,
  CompiledSkillStore,
  dryRunValidateSkill,
  renderSkillSteps,
  synthesizeSkillFromTrajectories,
} from "../src/core/skillCompiler.ts";
import { WorkflowRecorder } from "../src/core/workflowRecorder.ts";
import { WorkflowRunner } from "../src/core/workflowRunner.ts";
import { measureGrowth, superLinear, type Growth } from "./helpers/growth.ts";
import { fastestRunMs } from "./helpers/fastestRun.ts";

/**
 * How long refusing `pattern` takes at best (`fastestRunMs`): a pause on a busy machine is not the
 * analysis's own cost. That it is refused is checked apart.
 */
function refusalMs(pattern: string, label: string, budgetMs = 50): number {
  return fastestRunMs(() => {
    try {
      compileSafeRegex(pattern, label);
    } catch {
      // Refused, as each caller checks first: the time it took to say so is what is measured.
    }
  }, budgetMs);
}

const tempDirs: string[] = [];

async function makeTempDir(prefix = "astra-safe-regex-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * RegExp modifiers (`(?i:...)`) are new in V8 12.5 (Node 23+). The project needs Node 24
 * (package.json engines), but the cases that compile and RUN such a pattern can only pass on
 * an engine that has them, so they say so and are skipped elsewhere. Cases that expect a
 * modifier pattern to be REJECTED do not depend on the engine: compileSafeRegex judges
 * safety on its own parse before the engine sees the pattern.
 */
const engineHasRegexModifiers = ((): boolean => {
  try {
    new RegExp("(?i:a)");
    return true;
  } catch {
    return false;
  }
})();

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) out[key] = sortJson(entry);
    }
    return out;
  }
  return value;
}

describe("compileSafeRegex UTF-16 interval AST hardening (F17e)", () => {
  it("rejects character class, escape, inline-modifier, and quantified-anchor ReDoS bypasses in < 50ms", () => {
    const bypassVectors = [
      "[](a+)+$",
      "[^](a+)+$",
      "[](a|a)+$",
      "[^](a|a)+$",
      "\\c(a+)+$",
      "[\\c](a+)+$",
      "\\p{(a+)+}$",
      "\\P{(a+)+}$",
      "\\u{(a+)+}$",
      "(?i:a|A)+$",
      "(?i:(a|A))+$",
      "(?i:[a-z]|[A-Z])+$",
      "(?i:\\u00e9|\\u00c9)+$",
      "(?i:\\u03b1|\\u0391)+$",
      "(?i:\\u0430|\\u0410)+$",
      "(?i:[\\u00e8-\\u00ea]|\\u00c9)+$",
      "(?i:[^\\u00e9]|\\u00e8)+$",
      "(?i:[^\\u00e9]|[^\\u00c9])+$",
    ];

    for (const pattern of bypassVectors) {
      expect(() => compileSafeRegex(pattern, "bypass"), pattern).toThrow(/Unsafe regular expression/i);
      expect(refusalMs(pattern, "bypass"), pattern).toBeLessThan(50);
    }

    // Quantified anchors & unknown (?...) syntax must also never be accepted
    for (const pattern of ["(\\b+)+$", "(\\^+)+$", "(?#comment)(a+)+$"]) {
      expect(() => compileSafeRegex(pattern, "rejected"), pattern).toThrow(
        /(Unsafe|Invalid) regular expression/i,
      );
    }
  });

  it("rejects wrapped, prefixed, bounded, and multi-level ambiguous alternations in < 50ms", () => {
    const wrappedVectors = [
      "((a|a))+$",
      "(([a-z]|[a-z]))+$",
      "(?:(a|aa))+$",
      "((\\w|\\d))+$",
      "((a|ab))+$",
      "(x(a|a))+$",
      "((a|a)){1,5}$",
      "((a|a)?)+$",
      "(x|(a|a))+$",
      "((a|b)|(a|c))+$",
      "((|a))+$",
      "(?:a?b|b)+$",
    ];

    for (const pattern of wrappedVectors) {
      expect(() => compileSafeRegex(pattern, "wrapped"), pattern).toThrow(/Unsafe regular expression/i);
      expect(refusalMs(pattern, "wrapped"), pattern).toBeLessThan(50);
    }
  });

  it("rejects separated, group-wrapped, and nullable-bridge polynomial wildcards in < 50ms", () => {
    const polynomialVectors = [
      ".*a.*a.*=",
      ".*a.*=",
      "\\w+a\\w+=",
      "(?:.*a)(?:.*a)(?:.*a)=",
      "(.*a)(.*a)=",
      "(?:\\w+)(?:\\w+)=",
      "([a-z]+)([a-z]+)=",
      "\\s*[A-Za-z0-9_]*\\s*=",
      "a+(b|a)a+=",
      "(?s:.*)a.*=",
      ".{0,10000}.{0,10000}.{0,10000}=",
      ".{1,10000}.{1,10000}.{1,10000}=",
      "a{0,10000}a{0,10000}a{0,10000}=",
      "a{1,10000}a{1,10000}a{1,10000}=",
      ".*.{0,10000}=",
      ".*.{1,10000}=",
      "\\w{1,10000}a\\w{1,10000}=",
      "(?:a|b){1,10000}(?:a|b){1,10000}(?:a|b){1,10000}=",
      "a{0,100}a{0,100}a{0,100}a{0,100}=",
      ".{0,50}.{0,50}.{0,50}=",
      ".*.{0,50}=",
      "\\w{1,50}a\\w{1,50}=",
      "(?:a|b){1,50}(?:a|b){1,50}(?:a|b){1,50}=",
      "a{0,30}a{0,30}a{0,30}a{0,30}=",
      "a{257}",
      "a{0,65}",
    ];

    for (const pattern of polynomialVectors) {
      expect(() => compileSafeRegex(pattern, "polynomial"), pattern).toThrow(/Unsafe regular expression/i);
      expect(refusalMs(pattern, "polynomial"), pattern).toBeLessThan(50);
    }
  });

  it("rejects unmatched parens and unclosed groups/charclasses cleanly", () => {
    expect(() => compileSafeRegex("a)b", "unmatched")).toThrow(/Invalid regular expression/i);
    expect(() => compileSafeRegex("(abc", "unclosed")).toThrow(/Invalid regular expression/i);
    expect(() => compileSafeRegex("[unclosed", "charclass")).toThrow(/Invalid regular expression/i);
  });

  it("accepts legitimate complex patterns (including ^\\s*[A-Za-z_][A-Za-z0-9_]*\\s*$) and runs fast on 10k chars", () => {
    const validPatterns: Array<{ pattern: string; sample: string; expected: boolean }> = [
      {
        pattern: "^\\s*[A-Za-z_][A-Za-z0-9_]*\\s*$",
        sample: `   ${"a".repeat(10000)}   `,
        expected: true,
      },
      {
        pattern: "^v?\\d+\\.\\d+\\.\\d+$",
        sample: "v1.23.456",
        expected: true,
      },
      {
        pattern: "^(ok|done|passed)$",
        sample: "passed",
        expected: true,
      },
      {
        pattern: "^[0-9a-f]{64}$",
        sample: "a".repeat(64),
        expected: true,
      },
      {
        pattern: "^/[a-z0-9_./-]+$",
        sample: "/var/log/astra-navi/run.log",
        expected: true,
      },
      {
        pattern: "[\\]]+",
        sample: "]]]",
        expected: true,
      },
      {
        pattern: "[a-z\\]]+",
        sample: "abc]def",
        expected: true,
      },
      {
        pattern: "((foo|bar))+$",
        sample: "foobarfoo",
        expected: true,
      },
      {
        pattern: "(([a-z]|[0-9]))+$",
        sample: "a1b2c3",
        expected: true,
      },
      // These two can take time growing with the square of the text, so they are run on
      // text within MAX_SAFE_REGEX_BACKTRACKING_INPUT_LENGTH (8,192); longer text is refused.
      {
        pattern: "[^=]*=.*",
        sample: `${"k".repeat(4000)}=${"v".repeat(4000)}`,
        expected: true,
      },
      {
        pattern: "[^/]+/[^/]+",
        sample: `${"dir".repeat(1300)}/${"file".repeat(1000)}`,
        expected: true,
      },
      {
        pattern: "(foo+|bar+)-(baz+|qux+)$",
        sample: `${"foooo"}-${"quxxx"}`,
        expected: true,
      },
      {
        pattern: "\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}",
        sample: "192.168.1",
        expected: true,
      },
      {
        pattern: "(http|https)://(www\\.)?example\\.(com|org|net)",
        sample: "https://www.example.org",
        expected: true,
      },
      {
        pattern: "(a|b)(c|d)(e|f)(g|h)(i|j)(k|l)(m|n)(o|p)",
        sample: "acegikmo",
        expected: true,
      },
      {
        pattern: "(foo|bar)-(baz|qux)-(a|b)-(c|d)-(e|f)-(g|h)-(i|j)",
        sample: "foo-qux-a-d-e-h-i",
        expected: true,
      },
      {
        pattern: `${"(a|aa)".repeat(6)}=`,
        sample: `${"a".repeat(80)}!`,
        expected: false,
      },
    ];

    for (const { pattern, sample, expected } of validPatterns) {
      const re = compileSafeRegex(pattern, "valid");
      expect(re.test(sample), pattern).toBe(expected);
      expect(fastestRunMs(() => re.test(sample), 10), pattern).toBeLessThan(10);
    }
  });

  it.runIf(engineHasRegexModifiers)(
    "accepts and runs legitimate inline-modifier patterns (needs RegExp modifiers: V8 12.5 / Node 23+)",
    () => {
      const modifierPatterns: Array<{ pattern: string; sample: string; expected: boolean }> = [
        { pattern: "(?i:a|b)+$", sample: "aBbAa", expected: true },
        {
          pattern: "(?i:[^\\u00e9]|\\u00c9)+$",
          sample: `${"a".repeat(8000)}\u00e9\u00c9`,
          expected: true,
        },
      ];
      for (const { pattern, sample, expected } of modifierPatterns) {
        const re = compileSafeRegex(pattern, "valid");
        expect(re.test(sample), pattern).toBe(expected);
        expect(fastestRunMs(() => re.test(sample), 10), pattern).toBeLessThan(10);
      }
    },
  );

  it("rejects exponential unquantified and ?-quantified alternation chains in < 50ms", () => {
    const unquantifiedAndOptionalVectors = [
      `${"(a|a)".repeat(47)}=`,
      `${"(a|a|a)".repeat(34)}=`,
      `${"(|a)".repeat(59)}=`,
      `${"(a|aa)".repeat(39)}=`,
      `${"((a|a)(a|a))".repeat(17)}=`,
      `${"(?:a|a)".repeat(29)}=`,
      `${"(.|.)".repeat(47)}=`,
      `${"(a|aa|aaa|aaaa)?".repeat(12)}=`,
      `${"(a|aa|aaa|aaaa|aaaaa)?".repeat(10)}=`,
      `${"(a|b|c|d|e)?".repeat(12)}=`,
      `${"((a|b|c|d|e))?".repeat(12)}=`,
      `${"((a|a)|(a|a))".repeat(17)}=`,
      `${"((a|a)|(b|b))".repeat(17)}=`,
      `${"(a|aa){1}".repeat(12)}=`,
    ];

    for (const pattern of unquantifiedAndOptionalVectors) {
      expect(() => compileSafeRegex(pattern, "alternationChain"), pattern).toThrow(
        /Unsafe regular expression/i,
      );
      expect(refusalMs(pattern, "alternationChain"), pattern).toBeLessThan(50);
    }
  });

  it("rejects optional charsets, single-branch optional groups, and variable-repeat branching combinations in < 50ms", () => {
    const optionalAndVariableRepeatVectors = [
      `.*${"a?".repeat(11)}${"(a|aa)".repeat(6)}=`,
      `.*${"(a)?".repeat(11)}${"(a|aa)".repeat(6)}=`,
      `.*${"a?".repeat(11)}${"(a|a|a|a|a|a|a|a)".repeat(2)}=`,
      `a{0,64}${"a?".repeat(11)}${"(a|aa)".repeat(6)}=`,
      `${"a?".repeat(12)}${"(a|aa)".repeat(6)}=`,
      `${"(?:a)?".repeat(12)}${"(?:a|aa)".repeat(6)}=`,
      `${"(?:aa)?".repeat(12)}${"(?:a|aa)".repeat(6)}=`,
      `${"a?".repeat(12)}${"(a|a)".repeat(6)}=`,
      `${"(?i:a|A)".repeat(6)}${"a?".repeat(12)}=`,
      `${"a?".repeat(12)}${"(a|aa|aaa|aaaa|aaaaa|aaaaaa|aaaaaaa|aaaaaaaa)".repeat(2)}=`,
      `${"a?".repeat(12)}${"(a|a|a|a|a|a|a|a)".repeat(2)}=`,
      `${"a?".repeat(12)}(${Array(64).fill("a").join("|")})=`,
      `${"a?".repeat(12)}${"(?:(?:a|a)|b)".repeat(6)}=`,
      `${"a?".repeat(12)}=`,
      `${"(?:a)?".repeat(12)}=`,
      "(?:.*)a?a?a?a?=",
    ];

    for (const pattern of optionalAndVariableRepeatVectors) {
      expect(() => compileSafeRegex(pattern, "optionalAndVariableRepeat"), pattern).toThrow(
        /Unsafe regular expression/i,
      );
      expect(refusalMs(pattern, "optionalAndVariableRepeat"), pattern).toBeLessThan(50);
    }
  });

  it("rejects unanchored unbounded-repeat multipliers and large-fixed-repeat branching in < 50ms", () => {
    const unanchoredAndLargeFixedVectors = [
      ".*a?a?a?=",
      "a?a?a?a*=",
      "(?:a|aa)(?:a|aa)(?:a|aa)a*=",
      "(?:a|b)*(?:a|aa)(?:a|aa)(?:a|aa)=",
      "a*(?:a)?(?:a)?(?:a)?=",
      "a*(?:a|aa)(?:a|aa)(?:a|aa)=",
      ".*(?:a|aa)(?:a|aa)(?:a|aa)=",
      ".*?(?:a|aa)(?:a|aa)(?:a|aa)=",
      ".*(a|aa|aaa|aaaa|aaaaa|aaaaaa|aaaaaaa|aaaaaaaa)=",
      "a*(a|aa|aaa|aaaa|aaaaa|aaaaaa|aaaaaaa|aaaaaaaa)=",
      "(?:.*a?a?a?)=",
      "x(?:.*a?a?a?)=",
      "(?ms:^.*a?a?a?=)",
      "a{256}(?:a|aa){6}=",
      `a{256}${"(?:a|aa)".repeat(6)}=`,
    ];

    for (const pattern of unanchoredAndLargeFixedVectors) {
      expect(() => compileSafeRegex(pattern, "unanchoredAndLargeFixed"), pattern).toThrow(
        /Unsafe regular expression/i,
      );
      expect(refusalMs(pattern, "unanchoredAndLargeFixed"), pattern).toBeLessThan(50);
    }
  });

  it("keeps anchored, bounded, and disjoint legitimate patterns accepted, fast on a match, and linear in time on 30k-60k chars", () => {
    // `mismatch(size)` is the text that does not match, made at any length: refused in linear
    // time, and so at `size` too (tests/helpers/growth.ts).
    const anchoredAndFiniteSamples: Array<{
      pattern: string;
      matchSample: string;
      mismatch: (length: number) => string;
      size: number;
    }> = [
      {
        pattern: "^.*a?a?a?=",
        matchSample: `${"a".repeat(20)}=`,
        mismatch: (n) => `${"a".repeat(n)}!`,
        size: 60000,
      },
      {
        pattern: "(?:^.*a?a?a?=)",
        matchSample: `${"a".repeat(20)}=`,
        mismatch: (n) => `${"a".repeat(n)}!`,
        size: 60000,
      },
      {
        pattern: "^v?\\d+\\.\\d+\\.\\d+$",
        matchSample: "v1.23.456",
        mismatch: (n) => `${"1".repeat(n)}!`,
        size: 60000,
      },
      {
        pattern: "(http|https)://(www\\.)?example\\.(com|org|net)",
        matchSample: "https://www.example.org",
        mismatch: (n) => `${"a".repeat(n)}!`,
        size: 60000,
      },
      {
        pattern: "^\\s*[A-Za-z_][A-Za-z0-9_]*\\s*$",
        matchSample: `  ${"a".repeat(100)}  `,
        mismatch: (n) => `${"a".repeat(n)}!`,
        size: 60000,
      },
      {
        pattern: "(foo+|bar+)-(baz+|qux+)$",
        matchSample: "fooo-quxx",
        mismatch: (n) => `${"a".repeat(n)}!`,
        size: 60000,
      },
      {
        pattern: "(?:a|b){1,64}a?a?a?=",
        matchSample: `${"ab".repeat(10)}=`,
        mismatch: (n) => `${"a".repeat(n)}!`,
        size: 30000,
      },
      {
        pattern: "a{0,64}a?a?a?=",
        matchSample: `${"a".repeat(10)}=`,
        mismatch: (n) => `${"a".repeat(n)}!`,
        size: 30000,
      },
      {
        pattern: "(?:a|b){256}=",
        matchSample: `${"ab".repeat(128)}=`,
        mismatch: (n) => `${"a".repeat(n)}!`,
        size: 30000,
      },
      {
        pattern: "^[0-9a-f]{64}$",
        matchSample: "a".repeat(64),
        mismatch: (n) => `${"a".repeat(n)}!`,
        size: 60000,
      },
    ];

    const ciBudget = (ms: number): number => (process.env["CI"] ? ms * 5 : ms);
    // How long the large mismatch takes is checked by how it grows from a quarter of its
    // length, not against a budget in ms: a Windows PC under load took 74 ms of a 50 ms budget
    // on 30k characters, and a budget passes a quadratic cost that is small at one size.
    const growths: Growth[] = [];
    for (const { pattern, matchSample, mismatch, size } of anchoredAndFiniteSamples) {
      const re = compileSafeRegex(pattern, "anchoredOrBounded");
      expect(re.test(matchSample), `${pattern} match`).toBe(true);
      const matchMs = fastestRunMs(() => re.test(matchSample), ciBudget(50));
      expect(matchMs, `${pattern} match time`).toBeLessThan(ciBudget(50));

      expect(re.test(mismatch(size)), `${pattern} mismatchLarge`).toBe(false);
      const test = (text: string): void => {
        re.test(text);
      };
      growths.push(measureGrowth(pattern, mismatch, test, { small: size / 4, large: size }));
    }
    expect(superLinear(growths)).toEqual([]);

    // `[^=]*=.*` is quadratic on text with no "=", so it is run only on text up to
    // MAX_SAFE_REGEX_BACKTRACKING_INPUT_LENGTH; 60K characters are refused at once.
    const kvRe = compileSafeRegex("[^=]*=.*", "kvDisjoint");
    const kvFits = `${"k".repeat(4000)}=${"v".repeat(4000)}`;
    const kvTooLong = `${"k".repeat(30000)}=${"v".repeat(30000)}`;
    expect(kvRe.test(kvFits)).toBe(true);
    expect(() => kvRe.test(kvTooLong)).toThrow(/Refused to match/);
    const kvMs = fastestRunMs(() => {
      kvRe.test(kvFits);
      try {
        kvRe.test(kvTooLong);
      } catch {
        // Refused, as checked just above.
      }
    }, ciBudget(50));
    expect(kvMs).toBeLessThan(ciBudget(50));
  });

  it("rejects [^](a+)+$, ((a|a))+$, .*a.*a.*=, finite variable {min,max}, non-ASCII (?i:...), and unquantified/optional alternation chains across all 5 F17e entry points without ever running one", async () => {
    const dir = await makeTempDir();
    const dataDir = join(dir, "data");
    const wsDir = join(dir, "ws");
    await mkdir(dataDir, { recursive: true });
    await mkdir(wsDir, { recursive: true });
    await writeFile(join(wsDir, "payload.txt"), "x" + "a".repeat(30) + "!\n", "utf8");

    const vectors = [
      "[^](a+)+$",
      "((a|a))+$",
      ".*a.*a.*=",
      ".{0,10000}.{0,10000}.{0,10000}=",
      "(?i:\\u00e9|\\u00c9)+$",
      `${"(a|a)".repeat(40)}=`,
      `${"(|a)".repeat(40)}=`,
      `${"(a|aa|aaa|aaaa)?".repeat(12)}=`,
      `.*${"a?".repeat(11)}${"(a|aa)".repeat(6)}=`,
      `a{0,64}${"a?".repeat(11)}${"(a|aa)".repeat(6)}=`,
      ".*a?a?a?=",
      "a?a?a?a*=",
    ];
    const rec = new WorkflowRecorder({ dataDir });
    await rec.startRecording({ name: "Base Flow", requiredCapabilities: ["fs.read"] });
    await rec.recordStep({
      id: "s1",
      tier: "os_api",
      tool: TOOLS.readFile,
      args: { path: "payload.txt" },
      expectedOutputPattern: "ok",
      capability: "fs.read",
    });
    const baseSpec = await rec.stopRecording();
    await rec.save(baseSpec);

    const synth = synthesizeSkillFromTrajectories([
      {
        taskKey: "read_payload",
        title: "Read Payload",
        at: "2026-11-20T10:00:00.000Z",
        steps: [{ tool: TOOLS.readFile, args: { path: "a.txt" }, ok: true, grantedCapabilities: ["fs.read"] }],
      },
      {
        taskKey: "read_payload",
        title: "Read Payload",
        at: "2026-11-21T10:00:00.000Z",
        steps: [{ tool: TOOLS.readFile, args: { path: "b.txt" }, ok: true, grantedCapabilities: ["fs.read"] }],
      },
      {
        taskKey: "read_payload",
        title: "Read Payload",
        at: "2026-11-22T10:00:00.000Z",
        steps: [{ tool: TOOLS.readFile, args: { path: "c.txt" }, ok: true, grantedCapabilities: ["fs.read"] }],
      },
    ]);
    expect(synth.ok).toBe(true);
    if (!synth.ok) return;

    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const runner = new WorkflowRunner({
      dataDir,
      workspaceDir: wsDir,
      trustedPublicKeysPem: [pubPem],
    });
    const skillStore = new CompiledSkillStore(join(dataDir, "skills.json"));
    const proposed = await skillStore.propose(synth.skill);
    const dryRunner = new CausalDryRunner({
      exec: async () => ({ stdout: "ext4 /dev/sda1\n", stderr: "" }),
    });

    // Every entry point must refuse these patterns before anything runs one. Run on payload.txt,
    // `[^](a+)+$` alone takes over a minute, so a run is made to fail at once instead of being
    // timed: the loop's own time is mostly a shell spawn, a clone and file writes, which a busy
    // runner stretches past any short bound.
    const unsafeSources = vectors.map((pattern) => new RegExp(pattern).source);
    const ranUnsafe: string[] = [];
    const nativeExec = RegExp.prototype.exec;
    const execSpy = vi.spyOn(RegExp.prototype, "exec").mockImplementation(function (
      this: RegExp,
      input: string,
    ) {
      if (unsafeSources.some((source) => this.source.includes(source))) {
        ranUnsafe.push(this.source);
        throw new Error(`An unsafe pattern was run: /${this.source}/`);
      }
      return nativeExec.call(this, input);
    });
    onTestFinished(() => execSpy.mockRestore());

    for (const evil of vectors) {
      // The analysis that refuses it stays quick, timed on its own at its fastest.
      expect(refusalMs(evil, "entryPoints"), evil).toBeLessThan(50);

      // 1. WorkflowRecorder.startRecording(paramsSchema)
      const schemaRec = new WorkflowRecorder({ dataDir });
      await expect(
        schemaRec.startRecording({
          name: "Bad Schema",
          paramsSchema: { type: "object", properties: { p: { type: "string", pattern: evil } } },
        }),
      ).rejects.toThrow(/Unsafe regular expression/i);

      // 2. WorkflowRecorder.recordStep
      const stepRec = new WorkflowRecorder({ dataDir });
      await stepRec.startRecording({ name: "Bad Step", requiredCapabilities: ["fs.read"] });
      await expect(
        stepRec.recordStep({
          tier: "os_api",
          tool: TOOLS.readFile,
          args: { path: "payload.txt" },
          expectedOutputPattern: evil,
          capability: "fs.read",
        }),
      ).rejects.toThrow(/Unsafe regular expression/i);

      // 3. WorkflowRecorder.fromCompiledSkill
      const badSkill = structuredClone(synth.skill);
      if (badSkill.steps[0]) badSkill.steps[0].expectedOutputPattern = evil;
      expect(() => rec.fromCompiledSkill(badSkill), evil).toThrow(/Unsafe regular expression/i);

      // 4. WorkflowRunner.importWorkflow
      const maliciousWf = structuredClone(baseSpec);
      maliciousWf.id = `evil-${vectors.indexOf(evil)}`;
      if (maliciousWf.steps[0]) maliciousWf.steps[0].expectedOutputPattern = evil;
      const hex = createHash("sha256")
        .update(Buffer.from(JSON.stringify(sortJson(maliciousWf)), "utf8"))
        .digest("hex");
      const digestSha256 = `sha256:${hex.slice(0, 16)}-${hex.slice(16, 32)}-${hex.slice(32, 48)}-${hex.slice(48, 64)}`;
      const exportedAt = new Date().toISOString();
      const sigPayload = Buffer.from(
        JSON.stringify(
          sortJson({
            schema: "astra.workflow.v1",
            exportedAt,
            workflow: maliciousWf,
            digestSha256,
          }),
        ),
        "utf8",
      );
      const badBundle = JSON.stringify({
        schema: "astra.workflow.v1",
        exportedAt,
        workflow: maliciousWf,
        digestSha256,
        signerPublicKeyPem: pubPem,
        signature: sign(null, sigPayload, privPem).toString("base64"),
      });
      await expect(runner.importWorkflow(badBundle)).rejects.toThrow(/Unsafe regular expression/i);

      // 5. CompiledSkillStore (propose, evolveMacro, recalibrate) & dryRunValidateSkill
      const badProposeSkill = structuredClone(badSkill);
      badProposeSkill.id = `${badSkill.id}-evil-${vectors.indexOf(evil)}`;
      badProposeSkill.slug = `${badSkill.slug}-evil-${vectors.indexOf(evil)}`;
      await expect(skillStore.propose(badProposeSkill)).rejects.toThrow(/Unsafe regular expression/i);
      await expect(
        skillStore.evolveMacro(proposed.id, badSkill.steps, proposed.requiredCapabilities, {
          cases: [
            {
              name: "evil",
              params: { path: "payload.txt" },
              policyContext: { workspace: wsDir, home: dir },
              simulateStep: async () => ({ ok: true, output: "ok" }),
            },
          ],
        }),
      ).rejects.toThrow(/Unsafe regular expression/i);
      await expect(
        skillStore.recalibrate(proposed.id, badSkill.steps, proposed.requiredCapabilities),
      ).rejects.toThrow(/Unsafe regular expression/i);
      const valReport = await dryRunValidateSkill(badSkill, {
        cases: [
          {
            name: "evil",
            params: { path: "payload.txt" },
            policyContext: { workspace: wsDir, home: dir },
            simulateStep: async () => ({ ok: true, output: "ok" }),
          },
        ],
      });
      expect(valReport.passed).toBe(false);
      expect(valReport.failures.join("\n")).toMatch(/Unsafe regular expression/i);

      // 6. dryRunShellPipeline (output_matches & file_contains)
      const dryRes = await dryRunner.dryRunShellPipeline({
        targetDir: wsDir,
        isolatedOnly: false,
        steps: [{ title: "Emit", command: "printf 'ok'" }],
        postConditions: [
          { kind: "output_matches", pattern: evil },
          { kind: "file_contains", path: "payload.txt", pattern: evil },
        ],
      });
      expect(dryRes.ok).toBe(false);
      expect(dryRes.postConditions[0]?.detail).toMatch(/Unsafe regular expression/i);
      expect(dryRes.postConditions[1]?.detail).toMatch(/Unsafe regular expression/i);
    }
    expect(ranUnsafe).toEqual([]);
  });
});

describe("compileSafeRegex input cap: quadratic patterns on 256K characters", () => {
  const ciBudget = (ms: number): number => (process.env["CI"] ? ms * 5 : ms);
  const BIG = 262_144;
  // Accepted by the structural checks, yet quadratic on text where no match starts early:
  // before the cap, `\s+$` took ~0.5 s on 32K characters and ~30 s on 256K.
  const quadratic: Array<[string, (n: number) => string]> = [
    ["\\s+$", (n) => `${" ".repeat(n)}x`],
    ["\\d+x", (n) => "1".repeat(n)],
    [".*x", (n) => "a".repeat(n)],
    ["[a-z]+\\d+$", (n) => `${"a".repeat(n)}!`],
    ["\\w+@\\w+", (n) => "a".repeat(n)],
    ["[^=]*=.*x", (n) => "k".repeat(n)],
  ];

  it("refuses 256K-character text for patterns quadratic in it, in under 50 ms", () => {
    for (const [pattern, make] of quadratic) {
      const re = compileSafeRegex(pattern, "quadratic");
      const text = make(BIG);
      expect(() => re.test(text), pattern).toThrow(/Refused to match quadratic/);
      const refusing = (): void => {
        try {
          re.test(text);
        } catch {
          // Refused, as checked just above: the time it took to say so is what is measured.
        }
      };
      expect(fastestRunMs(refusing, ciBudget(50)), pattern).toBeLessThan(ciBudget(50));
    }
  });

  it("still runs them on text up to the cap, in bounded time", () => {
    for (const [pattern, make] of quadratic) {
      const re = compileSafeRegex(pattern, "quadratic");
      const text = make(MAX_SAFE_REGEX_BACKTRACKING_INPUT_LENGTH - 1);
      expect(re.test(text), pattern).toBe(false);
      // ~20-30 ms measured on the development machine, at its fastest; generous for a shared CPU.
      expect(fastestRunMs(() => re.test(text), ciBudget(250)), pattern).toBeLessThan(ciBudget(250));
    }
  });

  it("caps every way of matching: exec, test, match, matchAll, replace, split, search", () => {
    const re = compileSafeRegex("\\s+$", "quadratic");
    const text = `${" ".repeat(BIG)}x`;
    const ways = [
      () => re.exec(text),
      () => text.match(re),
      () => text.replace(re, ""),
      () => text.split(re),
      () => text.search(re),
    ];
    for (const way of ways) expect(way).toThrow(/Refused to match/);
    const refusing = (): void => {
      for (const way of ways) {
        try {
          way();
        } catch {
          // Refused, as checked just above.
        }
      }
    };
    expect(fastestRunMs(refusing, ciBudget(50))).toBeLessThan(ciBudget(50));
  });

  it("lets linear-time patterns read long text, up to a hard cap", () => {
    const saved = compileSafeRegex("Saved \\d+ files", "linear");
    const anchored = compileSafeRegex("^\\s*[A-Za-z_][A-Za-z0-9_]*\\s*$", "linear");
    const longOutput = `${"x".repeat(60_000)}\nSaved 3 files`;
    const longName = `${"a".repeat(60_000)}!`;
    expect(saved.test(longOutput)).toBe(true);
    expect(anchored.test(longName)).toBe(false);
    // split() copies the pattern through its species constructor: the copy keeps the limit.
    expect(longOutput.split(saved)).toHaveLength(2);
    const reading = (): void => {
      saved.test(longOutput);
      anchored.test(longName);
      longOutput.split(saved);
    };
    expect(fastestRunMs(reading, ciBudget(50))).toBeLessThan(ciBudget(50));
    expect(() => saved.test("1".repeat(MAX_SAFE_REGEX_INPUT_LENGTH + 1))).toThrow(
      /Refused to match linear/,
    );
    expect(() => "1".repeat(MAX_SAFE_REGEX_INPUT_LENGTH + 1).split(saved)).toThrow(
      /Refused to match linear/,
    );
  });

  it("fails a workflow step and a parameter check at once instead of hanging the runner", async () => {
    const dir = await makeTempDir();
    const dataDir = join(dir, "data");
    const wsDir = join(dir, "ws");
    await mkdir(wsDir, { recursive: true });
    const rec = new WorkflowRecorder({ dataDir });
    await rec.startRecording({
      name: "Long Output",
      paramsSchema: {
        type: "object",
        properties: { amount: { type: "string", pattern: "\\d+x" } },
      },
    });
    await rec.recordStep({
      id: "s1",
      tier: "os_api",
      tool: TOOLS.calculate,
      args: { expression: "1+1" },
      expectedOutputPattern: "\\s+$",
    });
    const spec = await rec.stopRecording();
    await rec.save(spec);
    let runs = 0;
    let repairs = 0;
    const runner = new WorkflowRunner({
      dataDir,
      workspaceDir: wsDir,
      recorder: rec,
      stepExecutor: async () => {
        runs += 1;
        return { ok: true, output: `${" ".repeat(BIG)}x` };
      },
      repairModel: async () => {
        repairs += 1;
        return { expectedOutputPattern: "x" };
      },
    });

    const t0 = performance.now();
    const res = await runner.execute(spec.id, {});
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/Refused to match step "s1" expectedOutputPattern/);
    // The step had already run: it is not repaired and run a second time.
    expect(runs).toBe(1);
    expect(repairs).toBe(0);
    await expect(runner.execute(spec.id, { amount: "1".repeat(BIG) })).rejects.toThrow(
      /Refused to match parameter "amount"/,
    );
    expect(performance.now() - t0).toBeLessThan(ciBudget(250));
  });

  it("checks a step's whole output up to 8,192 characters for a possibly-quadratic pattern and 65,536 otherwise, and refuses one more", async () => {
    expect(MAX_SAFE_REGEX_BACKTRACKING_INPUT_LENGTH).toBe(8_192);
    expect(MAX_SAFE_REGEX_INPUT_LENGTH).toBe(65_536);
    const dir = await makeTempDir();
    const dataDir = join(dir, "data");
    const wsDir = join(dir, "ws");
    await mkdir(wsDir, { recursive: true });
    const rec = new WorkflowRecorder({ dataDir });
    let output = "";
    const runner = new WorkflowRunner({
      dataDir,
      workspaceDir: wsDir,
      recorder: rec,
      stepExecutor: async () => ({ ok: true, output }),
    });
    const record = async (name: string, expectedOutputPattern: string): Promise<string> => {
      await rec.startRecording({ name });
      await rec.recordStep({
        id: "s1",
        tier: "os_api",
        tool: TOOLS.calculate,
        args: { expression: "1+1" },
        expectedOutputPattern,
      });
      const spec = await rec.stopRecording();
      await rec.save(spec);
      return spec.id;
    };
    // `\s+$` can take time that grows with the square of the text; `DONE$` cannot.
    const quadratic = await record("Quadratic Check", "\\s+$");
    const linear = await record("Linear Check", "DONE$");
    const run = async (id: string, text: string): Promise<{ ok: boolean; reason?: string }> => {
      output = text;
      return runner.execute(id, {});
    };

    expect(await run(quadratic, `${"a".repeat(8_191)} `)).toMatchObject({ ok: true });
    expect((await run(quadratic, `${"a".repeat(8_192)} `)).reason).toBe(
      'Refused to match step "s1" expectedOutputPattern: the text is 8193 characters, more than the 8192 this pattern may safely be run on.',
    );
    // The other pattern reads text far past 8,192 characters, up to 65,536.
    expect(await run(linear, `${"x".repeat(8_189)}DONE`)).toMatchObject({ ok: true });
    expect(await run(linear, `${"x".repeat(65_532)}DONE`)).toMatchObject({ ok: true });
    expect((await run(linear, `${"x".repeat(65_533)}DONE`)).reason).toBe(
      'Refused to match step "s1" expectedOutputPattern: the text is 65537 characters, more than the 65536 this pattern may safely be run on.',
    );
  });
});

describe("long text is matched a piece at a time when that gives the same answer", () => {
  const ciBudget = (ms: number): number => (process.env["CI"] ? ms * 5 : ms);
  const CAP = MAX_SAFE_REGEX_INPUT_LENGTH;
  const filler = (n: number): string => "x".repeat(n);
  /** The answer from matching the whole text at once, with no limit. */
  const whole = (pattern: string, text: string): boolean => new RegExp(pattern).test(text);

  it("finds a bounded match wherever it falls, including across the joins between windows", () => {
    const re = compileSafeRegex("DONE-\\d{2}", "bounded");
    // Windows overlap by the longest match plus one, so every join is near a multiple of the
    // stride: try every position close to the first few joins.
    const stride = CAP - "DONE-42".length - 2;
    for (const join of [stride, 2 * stride]) {
      for (let at = join - 12; at <= join + 12; at += 1) {
        const text = `${filler(at)}DONE-42${filler(3 * CAP - at)}`;
        expect(testSafeRegexSync(re, text), `at ${at}`).toBe(true);
      }
    }
    expect(testSafeRegexSync(re, filler(3 * CAP))).toBe(false);
  });

  it("does not take a window's edge for the start or end of the text", () => {
    const stride = CAP - "abc".length - 2;
    const cases: Array<[string, string]> = [
      // `^` and `\b` must not fire where a window begins mid-text.
      ["^abc", `${filler(stride)}abc${filler(CAP)}`],
      ["\\babc", `${filler(stride)}abc${filler(CAP)}`],
      ["^abc", `${filler(stride - 1)}abc${filler(CAP)}`],
      // `$` and `\b` must not fire where a window ends mid-text.
      ["abc$", `${filler(stride + 1)}abc${filler(CAP)}`],
      ["abc\\b", `${filler(stride + 1)}abcx${filler(CAP)}`],
      ["abc$", `${filler(2 * CAP)}abc`],
      ["^abc", `abc${filler(2 * CAP)}`],
      ["\\Babc", `${filler(stride)}abc${filler(CAP)}`],
    ];
    for (const [pattern, text] of cases) {
      const re = compileSafeRegex(pattern, "edges");
      expect(testSafeRegexSync(re, text), pattern).toBe(whole(pattern, text));
    }
  });

  it("matches a pattern with no length limit line by line when no match can cross a line", () => {
    const re = compileSafeRegex("Saved \\d+ files", "lines");
    const lines = Array.from({ length: 20_000 }, (_, i) => `step ${i}: copying`);
    const found = [...lines.slice(0, 15_000), "Saved 1234 files", ...lines.slice(15_000)];
    expect(found.join("\n").length).toBeGreaterThan(4 * CAP);
    expect(testSafeRegexSync(re, found.join("\n"))).toBe(true);
    expect(testSafeRegexSync(re, lines.join("\n"))).toBe(false);
    // `^` still means the start of the text, and `$` its end.
    const anchoredStart = compileSafeRegex("^Saved \\d+", "lines");
    expect(testSafeRegexSync(anchoredStart, found.join("\n"))).toBe(false);
    expect(testSafeRegexSync(anchoredStart, ["Saved 9", ...lines].join("\n"))).toBe(true);
    const anchoredEnd = compileSafeRegex("copying\\d*$", "lines");
    expect(testSafeRegexSync(anchoredEnd, `${lines.join("\n")}\nend`)).toBe(false);
    expect(testSafeRegexSync(anchoredEnd, lines.join("\n"))).toBe(true);
  });

  it("refuses only what it cannot match exactly or in bounded time, and says why", () => {
    const longLines = Array.from({ length: 10_000 }, () => "1111111111").join("\n");
    expect(() => testSafeRegexSync(compileSafeRegex("\\d+x", "quadratic"), longLines)).toThrow(
      /Refused to match quadratic: the text is \d+ characters, and .*grows with the square of the text/,
    );
    expect(() => testSafeRegexSync(compileSafeRegex("<[^<]*>", "crossing"), longLines)).toThrow(
      /can match across line breaks, so it cannot be checked a piece at a time/,
    );
    expect(() =>
      testSafeRegexSync(compileSafeRegex("Saved \\d+ files", "one line"), filler(2 * CAP)),
    ).toThrow(/line 1 is 131072 characters long/);
  });

  it("matches megabytes in bounded time, yielding between pieces", async () => {
    const re = compileSafeRegex("build=ok-\\d{2}", "big");
    const text = `${filler(4_000_000)}build=ok-17`;
    // Turns of the event loop taken while it matches. Counted with setImmediate, the way it
    // yields, rather than with a timer: a timer fires only once a millisecond has passed, and
    // a fast match can be done sooner (that made this test fail about one run in eight).
    let turns = 0;
    let matching = true;
    const turn = (): void => {
      turns += 1;
      if (matching) setImmediate(turn);
    };
    setImmediate(turn);
    const t0 = performance.now();
    try {
      expect(await testSafeRegex(re, text)).toBe(true);
    } finally {
      matching = false;
    }
    expect(performance.now() - t0).toBeLessThan(ciBudget(2_000));
    // Without a yield the whole match would run before the loop turned even once.
    expect(turns).toBeGreaterThan(0);
  });

  it("checks file_contains on a file longer than the limit instead of failing it", async () => {
    const src = await makeTempDir("astra-long-file-");
    await writeFile(join(src, "build.log"), `${"compiling...\n".repeat(20_000)}build=ok-17\n`);
    const runner = new CausalDryRunner({ exec: async () => ({ stdout: "", stderr: "" }) });
    const res = await runner.dryRunShellPipeline({
      targetDir: src,
      isolatedOnly: false,
      steps: [{ title: "Nothing", command: "true" }],
      postConditions: [
        { kind: "file_contains", path: "build.log", pattern: "build=ok-\\d{2}" },
        { kind: "file_contains", path: "build.log", pattern: "^compiling" },
        { kind: "file_contains", path: "build.log", pattern: "build=failed" },
        { kind: "file_contains", path: "build.log", pattern: "\\w+=ok" },
      ],
    });
    expect(res.postConditions.map((p) => p.passed)).toEqual([true, true, false, false]);
    expect(res.postConditions[3]?.detail).toMatch(/grows with the square of the text/);
  });

  it("checks a skill parameter longer than the limit, and says why when it cannot", () => {
    const skill: CompiledSkill = {
      id: "skill-long-param",
      name: "Long Param",
      slug: "long-param",
      description: "Echoes a ticket reference.",
      params: [
        {
          name: "ticket",
          type: "string",
          description: "Ticket",
          required: true,
          pattern: "[A-Z]{2}-\\d{4}",
        },
        {
          name: "email",
          type: "string",
          description: "Email",
          required: false,
          pattern: "\\w+@\\w+",
        },
      ],
      steps: [
        { tool: "calculate", argsTemplate: { expression: "{{ticket}}" }, capability: "compute" },
      ],
      requiredCapabilities: ["compute"],
      status: "active",
      verifiedRuns: 1,
      createdAt: "2026-12-04T00:00:00.000Z",
      updatedAt: "2026-12-04T00:00:00.000Z",
      ratifiedAt: null,
      driftReason: null,
      sayings: [],
    };
    const ticket = `${"note ".repeat(30_000)}AB-1234`;
    expect(renderSkillSteps(skill, { ticket })[0]?.args["expression"]).toBe(ticket);
    expect(() => renderSkillSteps(skill, { ticket: "note ".repeat(30_000) })).toThrow(
      /failed format validation/,
    );
    expect(() =>
      renderSkillSteps(skill, { ticket: "AB-1234", email: `${"a".repeat(10_000)}@b` }),
    ).toThrow(/Refused to match parameter "email".*grows with the square of the text/);
  });
});
