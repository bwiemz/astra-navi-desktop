import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatSessionModelFunctions } from "node-llama-cpp";
import { describe, expect, it } from "vitest";
import { Brain } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import type { LanguageCode } from "../src/core/languages.ts";
import { MemoryStore } from "../src/core/memory.ts";
import {
  buildToolReceiptsFromCalls,
  CpuSpanVerifier,
  type VerifiedToolReceipt,
} from "../src/core/runtimeTruth.ts";

/**
 * The four lines the span verifier puts in place of a completion claim it cannot back
 * follow the language she is set to speak. With no language given, or English, they are
 * word for word what they were.
 */

const DRY_RUN = (): VerifiedToolReceipt[] =>
  buildToolReceiptsFromCalls(
    [
      {
        tool: "write_file",
        input: '{"path":"/workspace/notes.md","content":"hello"}',
        result: "[dry-run] Would write /workspace/notes.md.",
        outcome: "done",
        asked: false,
        ms: 2,
      },
    ],
    undefined,
    { dryRun: true },
  );
const READ_ONLY = (): VerifiedToolReceipt[] =>
  buildToolReceiptsFromCalls([
    {
      tool: "list_files",
      input: '{"path":"."}',
      result: "notes.md\nREADME.md",
      outcome: "done",
      asked: false,
      ms: 5,
    },
  ]);
const FAILED = (): VerifiedToolReceipt[] =>
  buildToolReceiptsFromCalls([
    {
      tool: "run_command",
      input: '{"command":"npm test"}',
      result: "Exit code 1\n2 tests failed",
      outcome: "done",
      asked: false,
      ms: 35,
    },
  ]);

interface Case {
  line: string;
  claim: string;
  receipts: () => VerifiedToolReceipt[];
}
const CASES: readonly Case[] = [
  { line: "zero receipts", claim: "I saved notes.md.", receipts: () => [] },
  { line: "dry run only", claim: "I saved notes.md.", receipts: DRY_RUN },
  {
    line: "unmatched receipt",
    claim: "I saved notes.md and all 12 tests passed.",
    receipts: READ_ONLY,
  },
  {
    line: "did not succeed",
    claim: "All 12 tests passed and the build succeeded!",
    receipts: FAILED,
  },
];

const EXPECTED: Record<LanguageCode, readonly string[]> = {
  en: [
    "I cannot confirm that action was completed — no matching tool was executed.",
    "Nothing was actually changed — that ran in dry-run simulation mode only.",
    "I cannot confirm that completion (file write, test run) — no verified execution receipt matched it (executed: list_files [verified]).",
    "That did not succeed — the tool check reported a failure (run_command (exit code 1)).",
  ],
  ja: [
    "その操作が完了したとは確認できません。対応するツールは実行されていません。",
    "実際には何も変更されていません。ドライラン（シミュレーション）モードで実行されただけです。",
    "その操作（file write, test run）が完了したとは確認できません。一致する確認済みの実行記録がありません（実行済み: list_files [verified]）。",
    "それは成功しませんでした。ツールの確認で失敗が報告されています（run_command (exit code 1)）。",
  ],
  zh: [
    "我无法确认该操作已完成——没有执行相应的工具。",
    "实际上没有做任何更改——这只是在模拟运行（dry-run）模式下执行的。",
    "我无法确认这项操作（file write, test run）已完成——没有与之匹配的已验证执行记录（已执行：list_files [verified]）。",
    "操作没有成功——工具检查报告了失败（run_command (exit code 1)）。",
  ],
};

describe("the span verifier's guard lines follow her language", () => {
  const numbered = CASES.map((c, index) => ({ ...c, index }));

  it.each(numbered)(
    "keeps the English $line line word for word when no language is given",
    ({ claim, receipts, index }) => {
      const check = new CpuSpanVerifier().verifySync(claim, receipts());
      expect(check.verified).toBe(false);
      expect(check.guardedReply).toBe(EXPECTED.en[index]);
    },
  );

  for (const language of ["en", "ja", "zh"] as const) {
    it.each(numbered)(`gives the $line line in ${language}`, ({ claim, receipts, index }) => {
      const check = new CpuSpanVerifier({ language }).verifySync(claim, receipts());
      expect(check.verified).toBe(false);
      expect(check.guardedReply).toBe(EXPECTED[language][index]);
    });
  }

  it("answers a false claim in her own language with that language's line", () => {
    const zh = new CpuSpanVerifier({ language: "zh" }).verifySync(
      "阿斯特拉已经记住，舰长的妹妹叫米拉。",
      [],
    );
    expect(zh.verified).toBe(false);
    expect(zh.guardedReply).toBe(EXPECTED.zh[0]);
    const ja = new CpuSpanVerifier({ language: "ja" }).verifySync(
      "アストラがファイルを保存しました。",
      [],
    );
    expect(ja.verified).toBe(false);
    expect(ja.guardedReply).toBe(EXPECTED.ja[0]);
  });

  it("keeps the honest sentences in front of the line, and leaves the caution notice as it was", () => {
    const check = new CpuSpanVerifier({ language: "zh" }).verifySync(
      '阿斯特拉查了：上海今天下午有雨，气温14°C。已为您设置了30分钟后"带伞"的提醒！',
      buildToolReceiptsFromCalls([
        {
          tool: "weather",
          input: '{"place":"上海","days":1}',
          result: "Weather for 上海: today 14°C, light rain in the afternoon.",
          outcome: "done",
          asked: false,
          ms: 2,
        },
      ]),
    );
    expect(check.verified).toBe(false);
    expect(check.guardedReply).toContain("上海今天下午有雨");
    expect(check.guardedReply).not.toContain("已为您设置了");
    expect(check.guardedReply).toContain("我无法确认这项操作");
    expect(check.cautionNotice).toMatch(/^Runtime truth guard:/);
  });

  it("shows the line in the language she is set to, on a real turn", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-guard-language-"));
    try {
      const config = new ConfigStore(join(dir, "config.json"));
      await config.load();
      await config.update({ language: "zh" });
      const memory = new MemoryStore(join(dir, "memory.json"));
      await memory.load();
      const shown: string[] = [];
      const claim = ["阿斯特拉", "已经", "记住，", "舰长的", "妹妹", "叫米拉。"];
      const engine = {
        getHistory: () => [],
        setHistory: () => undefined,
        renew: () => undefined,
        modelChoice: () => "auto",
        modelLabel: () => "mock-local",
        isLoaded: () => true,
        load: async () => undefined,
        unload: async () => undefined,
        dispose: async () => undefined,
        countTokens: () => 16,
        brainInfo: async () => ({ label: "mock-local" }),
        routeSummary: () => ({ activeTaskId: "default", binding: null, offline: null }),
        meter: () => ({
          held: 16,
          used: 16,
          budget: 8192,
          kind: "local",
          provider: "local-llama",
          offline: null,
        }),
        session: async () => ({
          prompt: async (
            _text: string,
            opts: { functions?: ChatSessionModelFunctions; onTextChunk?: (chunk: string) => void },
          ) => {
            for (const piece of claim) opts.onTextChunk?.(piece);
            return "done";
          },
          decide: async () => ({ claimed: { value: 0.99 } }),
        }),
        anchor: async () => undefined,
        wordBias: () => null,
        refresh: () => undefined,
        restingNow: () => undefined,
        hooks: () => null,
      } as unknown as LocalEngine;
      const environment: EnvironmentFacts = {
        userName: "tester",
        home: dir,
        workspace: dir,
        osName: "Linux",
        desktop: "none",
        commands: new Set(),
      };
      const brain = new Brain({
        config,
        memory,
        environment,
        engine,
        historyFile: join(dir, "conv.json"),
        emit: (event) => {
          if (event.type === "text") shown.push(event.delta);
        },
      });
      try {
        brain.send("跟我聊聊天吧。");
        await brain.whenIdle();
        const text = shown.join("");
        expect(text).toContain(EXPECTED.zh[0]);
        expect(text).not.toContain("已经记住");
        expect(text).not.toContain("cannot confirm");
      } finally {
        await brain.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("still takes the ONNX adapter alongside the language", async () => {
    const check = await new CpuSpanVerifier({
      language: "ja",
      onnxAdapter: { id: "stub", scoreEntailment: async () => ({ entailed: true, score: 0.99 }) },
    }).verifyAsync("I saved notes.md.", [], "nothing");
    expect(check.verified).toBe(false);
    expect(check.guardedReply).toBe(EXPECTED.ja[0]);
  });
});
