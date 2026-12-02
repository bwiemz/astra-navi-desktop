import { join } from "node:path";
import { probeTargetModule } from "./contractProbe.ts";
import type { E2eSandbox } from "./sandbox.ts";

export interface HerStoreLike {
  readonly isOpen: boolean;
  hasTable(name: string): boolean;
  run(sql: string, ...values: unknown[]): unknown;
  all<Row = Record<string, unknown>>(sql: string, ...values: unknown[]): Row[];
  one<Row = Record<string, unknown>>(sql: string, ...values: unknown[]): Row | undefined;
  together<T>(work: () => T): T;
  close(): void;
}

export interface MemoryRecordLike {
  readonly id: string;
  readonly kind: string;
  readonly namespace?: string;
  readonly text: string;
  readonly provenanceClass?: string;
}

export interface MemoryStoreLike {
  attachStore(db: HerStoreLike): void;
  load(): Promise<void>;
  save(input: Record<string, unknown>): Promise<{ memory: MemoryRecordLike; merged: boolean }>;
  all(namespace?: string, options?: Record<string, unknown>): MemoryRecordLike[];
  search(query: string, limit?: number, namespace?: string): MemoryRecordLike[];
  update(id: string, text: string, options?: Record<string, unknown>): Promise<unknown>;
  forget(id: string): Promise<boolean>;
}

export interface ActionChainVerificationLike {
  readonly ok: boolean;
  readonly checked: number;
  readonly firstBrokenIndex: number | null;
  readonly reason: string | null;
}

export interface ActionChainProofLike {
  readonly headSeq: number;
  readonly headHash: string;
  readonly count: number;
  readonly verified: boolean;
}

export interface ActionLogLike {
  load(): Promise<void>;
  add(entry: Record<string, unknown>): void;
  verifyChain(): ActionChainVerificationLike;
  exportChainProof(): ActionChainProofLike;
  recent(count?: number): Record<string, unknown>[];
  query(filter?: Record<string, unknown>): Record<string, unknown>[];
  flush(): Promise<void>;
}

export interface CausalDryRunResultLike {
  readonly ok: boolean;
  readonly backend: string;
  readonly diffs: readonly Record<string, unknown>[];
  readonly steps: readonly Record<string, unknown>[];
  readonly summary: string;
  readonly postConditions?: readonly Record<string, unknown>[];
}

export interface CausalDryRunnerLike {
  dryRunShellPipeline(request: Record<string, unknown>): Promise<CausalDryRunResultLike>;
  dryRunGuiSequence(request: Record<string, unknown>): Promise<CausalDryRunResultLike>;
}

export interface MicroSandboxResultLike {
  readonly ok: boolean;
  readonly blocked: boolean;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly artifacts: readonly Record<string, unknown>[];
  readonly args: readonly string[];
  readonly reason?: string;
}

export interface PathsModuleLike extends Record<string, unknown> {
  dataDir(): string;
  workspaceDir(): string;
  modelsDir(): string;
  storeFile(): string;
  stationDir(): string;
  memoryFile(): string;
  actionsFile(): string;
}

export interface SemanticBridgeModuleLike extends Record<string, unknown> {
  defaultDomBridgeSocketPath(platform?: NodeJS.Platform): string;
}

export interface SecretsModuleLike extends Record<string, unknown> {
  withoutSecrets(text: string): string;
  resolveLocalSecretBackend(probe: {
    platform: NodeJS.Platform;
    safeStorageAvailable: boolean;
    hasSecretService?: boolean;
  }): { backend: string; degraded: boolean; notice: string | null };
}

interface StoreModuleLike extends Record<string, unknown> {
  LAYOUT_VERSION: number;
  HerStore: new (file: string) => HerStoreLike;
}

interface MemoryModuleLike extends Record<string, unknown> {
  MemoryStore: new (file: string, db?: HerStoreLike) => MemoryStoreLike;
  MemoryContractError: new (code: string, message: string) => Error & { code?: string };
}

interface ActionLogModuleLike extends Record<string, unknown> {
  ActionLog: new (file: string, limit?: number, store?: HerStoreLike) => ActionLogLike;
  verifyActionChain: (entries: readonly Record<string, unknown>[]) => ActionChainVerificationLike;
}

interface DryRunModuleLike extends Record<string, unknown> {
  CausalDryRunner: new (deps?: Record<string, unknown>) => CausalDryRunnerLike;
}

interface MicroSandboxModuleLike extends Record<string, unknown> {
  runMicroSandbox: (
    request: Record<string, unknown>,
    deps?: Record<string, unknown>,
  ) => Promise<MicroSandboxResultLike>;
}

export async function openTestStore(
  sandbox: E2eSandbox,
  filename = "her.db",
): Promise<HerStoreLike> {
  const mod = await probeTargetModule<StoreModuleLike>("src/core/store.ts", "HerStore", [
    "HerStore",
    "LAYOUT_VERSION",
  ]);
  const dbPath = filename === ":memory:" ? ":memory:" : join(sandbox.dataDir, filename);
  const store = new mod.HerStore(dbPath);
  sandbox.onDispose(() => {
    if (store.isOpen) {
      store.close();
    }
  });
  return store;
}

export async function openTestMemory(
  sandbox: E2eSandbox,
  store?: HerStoreLike,
  filename = "memory.json",
): Promise<MemoryStoreLike> {
  const mod = await probeTargetModule<MemoryModuleLike>("src/core/memory.ts", "MemoryStore", [
    "MemoryStore",
    "MemoryContractError",
  ]);
  const memory = new mod.MemoryStore(join(sandbox.dataDir, filename), store);
  await memory.load();
  return memory;
}

export async function openTestActionLog(
  sandbox: E2eSandbox,
  store?: HerStoreLike,
  filename = "actions.jsonl",
  limit = 3000,
): Promise<ActionLogLike> {
  const mod = await probeTargetModule<ActionLogModuleLike>("src/core/actionLog.ts", "ActionLog", [
    "ActionLog",
    "verifyActionChain",
  ]);
  const log = new mod.ActionLog(join(sandbox.dataDir, filename), limit, store);
  await log.load();
  sandbox.onDispose(() => log.flush());
  return log;
}

export async function createTestDryRunner(
  sandbox: E2eSandbox,
  deps: Record<string, unknown> = {},
): Promise<CausalDryRunnerLike> {
  const mod = await probeTargetModule<DryRunModuleLike>("src/core/dryRun.ts", "CausalDryRunner", [
    "CausalDryRunner",
  ]);
  return new mod.CausalDryRunner({
    home: sandbox.homeDir,
    tempRoot: sandbox.tmpDir,
    ...deps,
  });
}

export async function runTestMicroSandbox(
  request: Record<string, unknown>,
  deps: Record<string, unknown> = {},
): Promise<MicroSandboxResultLike> {
  const mod = await probeTargetModule<MicroSandboxModuleLike>(
    "src/core/microSandbox.ts",
    "MicroSandbox",
    ["runMicroSandbox"],
  );
  return mod.runMicroSandbox(request, deps);
}

export function loadPathsModule(): Promise<PathsModuleLike> {
  return probeTargetModule<PathsModuleLike>("src/core/paths.ts", "Paths", [
    "dataDir",
    "workspaceDir",
    "modelsDir",
    "storeFile",
  ]);
}

export function loadSemanticBridgeModule(): Promise<SemanticBridgeModuleLike> {
  return probeTargetModule<SemanticBridgeModuleLike>(
    "src/core/semanticBridge.ts",
    "SemanticBridge",
    ["defaultDomBridgeSocketPath"],
  );
}

export function loadSecretsModule(): Promise<SecretsModuleLike> {
  return probeTargetModule<SecretsModuleLike>("src/core/secrets.ts", "Secrets", [
    "withoutSecrets",
    "resolveLocalSecretBackend",
  ]);
}
