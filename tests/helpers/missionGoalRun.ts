import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ConfigStore } from "../../src/core/config.ts";
import { EncryptedStore } from "../../src/core/encryptedStore.ts";
import type { ExclusionPolicy } from "../../src/core/exclusionPolicy.ts";
import { MissionSubWorkerPool } from "../../src/core/missionSubWorkers.ts";
import { createDurableHtnHandlers, type DurableHtnController } from "../../src/daemon/handlers/durableHtnHandlers.ts";
import type { DurableHtnActionResult, DurableHtnApprovalPreview, DurableHtnMissionView } from "../../src/shared/v83DurableHtnIpc.ts";
import { createDisposableWorkspaceRoot } from "./disposableMissionWorkspace.ts";

export interface MissionRig {
  readonly base: string;
  readonly ws: string;
  readonly ctrl: DurableHtnController;
  readonly pool: MissionSubWorkerPool | null;
  write(name: string, content: string | Buffer): void;
  read(name: string): string | null;
}

export interface MissionRun {
  readonly created: DurableHtnActionResult;
  readonly last: DurableHtnActionResult;
  readonly mission: DurableHtnMissionView | undefined;
  readonly cards: readonly DurableHtnApprovalPreview[];
}

export interface MissionRigOptions {
  readonly files?: Readonly<Record<string, string | Buffer>>;
  /** Makes the workspace a git project with the files committed, with a stand-in for the sandbox. */
  readonly git?: boolean;
  /** Without the stand-in, staging finds no sandbox. */
  readonly sandbox?: "stand-in" | "missing";
  readonly exclusionPolicy?: (workspace: string) => ExclusionPolicy;
}

export function git(cwd: string, ...args: readonly string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
  });
}

/** The durable mission handlers as the daemon builds them, on a throwaway workspace. */
export function makeMissionRig(options: MissionRigOptions = {}): MissionRig {
  const base = createDisposableWorkspaceRoot("astra-goal-");
  const ws = join(base, "ws");
  const data = join(base, "data");
  mkdirSync(ws, { recursive: true });
  mkdirSync(data, { recursive: true });
  const write = (name: string, content: string | Buffer): void => {
    mkdirSync(dirname(join(ws, name)), { recursive: true });
    writeFileSync(join(ws, name), content);
  };
  for (const [name, content] of Object.entries(options.files ?? {})) write(name, content);
  let pool: MissionSubWorkerPool | null = null;
  if (options.git) {
    git(ws, "init", "-q");
    git(ws, "config", "core.autocrlf", "false");
    git(ws, "add", "-A");
    git(ws, "commit", "-qm", "init", "--allow-empty");
    pool = new MissionSubWorkerPool({});
    const registry = pool.getCowRegistry();
    const run = registry.runBuildFix.bind(registry);
    const standIn = join(base, "stand-in-sandbox");
    writeFileSync(standIn, "#!/bin/sh\nprintf cow-sandbox-verified\nexit 0\n", "utf8");
    chmodSync(standIn, 0o755);
    // Always a path: without one the registry looks for the real sandbox of this computer.
    const bwrapBinaryPath = options.sandbox === "missing" ? join(base, "no-sandbox-here") : standIn;
    registry.runBuildFix = (o) => run({ ...o, bwrapBinaryPath });
  }
  const enc = new EncryptedStore({ dataDir: data, key: Buffer.alloc(32, 0x42) });
  const exclusionPolicy = options.exclusionPolicy?.(ws);
  const ctrl = createDurableHtnHandlers({
    config: { value: { handsOff: false } } as unknown as ConfigStore,
    dataPath: data,
    getEncryptedStore: () => enc,
    getWorkspaceDir: () => ws,
    getSubWorkerPool: () => pool,
    ...(exclusionPolicy ? { getExclusionPolicy: () => exclusionPolicy } : {}),
    isLocked: () => false,
  });
  return { base, ws, ctrl, pool, write, read: (name) => (existsSync(join(ws, name)) ? readFileSync(join(ws, name), "utf8") : null) };
}

/** Creates a mission and approves every step until it stops. `onCard` runs before each approval. */
export async function runGoal(
  rig: MissionRig,
  goal: string,
  onCard?: (card: DurableHtnApprovalPreview, nth: number) => void,
): Promise<MissionRun> {
  const created = await rig.ctrl.createMission({ goal });
  const missionId = created.missionId ?? "";
  const cards: DurableHtnApprovalPreview[] = [];
  let last = created;
  const view = (): DurableHtnMissionView | undefined => last.snapshot.missions.find((m) => m.missionId === missionId);
  for (let i = 0; i < 30 && missionId; i += 1) {
    const mission = view();
    if (mission?.state === "AWAITING_USER_APPROVAL" && mission.pendingApprovalNodeId) {
      const card = mission.pendingApprovalPreview;
      if (!card) throw new Error("A step asks for approval without a card.");
      cards.push(card);
      onCard?.(card, cards.length);
      last = await rig.ctrl.resolveApproval({ missionId, nodeId: mission.pendingApprovalNodeId, decision: "approve" });
      continue;
    }
    if (mission?.state !== "READY" && mission?.state !== "RUNNING") break;
    last = await rig.ctrl.stepMission(missionId);
  }
  return { created, last, mission: view(), cards };
}
