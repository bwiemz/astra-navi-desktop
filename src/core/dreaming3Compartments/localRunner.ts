import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type {
  Dreaming3DurableUnAuditReceipt,
  Dreaming3LocalRunnerProbe,
  Dreaming3LocalSubprocessRunner,
  Dreaming3LocalTrainInvocation,
  Dreaming3LocalTrainOutput,
} from "./types.ts";

const execFileAsync = promisify(execFile);

function resolveDefaultDreaming3ScriptPath(): string {
  const fromEnv = process.env["ASTRA_DREAMING3_SCRIPT"]?.trim();
  if (fromEnv && existsSync(fromEnv)) return resolve(fromEnv);
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "../../../scripts/dreaming3-qlora-durableun.py"),
    resolve(process.cwd(), "scripts/dreaming3-qlora-durableun.py"),
  ];
  for (const cand of candidates) {
    if (existsSync(cand)) return cand;
  }
  return candidates[0] ?? resolve(process.cwd(), "scripts/dreaming3-qlora-durableun.py");
}

function resolveDefaultDreaming3Python(): { pythonBin: string; pythonPath: string | null } {
  const envPy = process.env["ASTRA_DREAMING3_PYTHON"]?.trim();
  const home = homedir();
  const voiceEnvPy = join(home, ".local/share/ai-chan/voice-env/bin/python");
  const trainLib = join(home, ".local/share/ai-chan-train/lib");
  const pythonBin =
    envPy && existsSync(envPy)
      ? envPy
      : existsSync(voiceEnvPy)
        ? voiceEnvPy
        : process.platform === "win32"
          ? "python"
          : "python3";
  const envLib = process.env["ASTRA_DREAMING3_PYTHONPATH"]?.trim();
  const pythonPath =
    envLib && existsSync(envLib)
      ? envLib
      : existsSync(trainLib)
        ? trainLib
        : null;
  return { pythonBin, pythonPath };
}

function parseJsonFromStdout(stdout: string): Record<string, unknown> {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error("Dreaming 3.0 local runner produced empty stdout.");
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      const parsed = JSON.parse(trimmed.slice(start, end + 1)) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    }
  }
  throw new Error("Dreaming 3.0 local runner returned malformed JSON output.");
}

/**
 * Default local subprocess runner invoking `scripts/dreaming3-qlora-durableun.py` via
 * `child_process.execFile` (no shell interpolation, strict arg vector).
 */
export function createDefaultDreaming3LocalRunnerImpl(options: {
  readonly scriptPath?: string;
  readonly pythonBin?: string;
  readonly pythonPath?: string | null;
  readonly timeoutMs?: number;
} = {}): Dreaming3LocalSubprocessRunner {
  const scriptPath = options.scriptPath ?? resolveDefaultDreaming3ScriptPath();
  const resolved = resolveDefaultDreaming3Python();
  const pythonBin = options.pythonBin ?? resolved.pythonBin;
  const pythonPath = options.pythonPath !== undefined ? options.pythonPath : resolved.pythonPath;
  const timeoutMs = options.timeoutMs ?? 600_000;

  const buildEnv = (): NodeJS.ProcessEnv => {
    if (!pythonPath) return { ...process.env };
    const prev = process.env["PYTHONPATH"]?.trim();
    return {
      ...process.env,
      PYTHONPATH: prev ? `${pythonPath}:${prev}` : pythonPath,
    };
  };

  return {
    async probeEnv(): Promise<Dreaming3LocalRunnerProbe> {
      if (!existsSync(scriptPath)) {
        return {
          ok: false,
          python: pythonBin,
          torchVersion: null,
          cudaAvailable: false,
          gpuName: null,
          vramTotalGb: null,
          peftVersion: null,
          transformersVersion: null,
          baseModelAvailable: false,
          ggufModelAvailable: false,
          convertScriptAvailable: false,
          llamaServerAvailable: false,
          readyForLiveTraining: false,
          readyForLiveInt4Audit: false,
          detail: `Runner script not found at ${scriptPath}.`,
        };
      }
      const { stdout } = await execFileAsync(pythonBin, [scriptPath, "probe-env"], {
        env: buildEnv(),
        timeout: Math.min(timeoutMs, 30_000),
        maxBuffer: 4 * 1024 * 1024,
      });
      const raw = parseJsonFromStdout(stdout);
      const torchAvailable = raw["torchAvailable"] === true || typeof raw["torchVersion"] === "string";
      const cudaAvailable = raw["cudaAvailable"] === true;
      const baseModelAvailable = raw["baseModelExists"] === true || raw["baseModelAvailable"] === true;
      const ggufModelAvailable = raw["ggufModelExists"] === true || raw["ggufModelAvailable"] === true;
      const convertScriptAvailable =
        raw["convertScriptExists"] === true || raw["convertScriptAvailable"] === true;
      const llamaServerAvailable =
        raw["llamaServerFound"] === true || raw["llamaServerAvailable"] === true;
      return {
        ok: true,
        python: typeof raw["python"] === "string" ? raw["python"] : pythonBin,
        torchVersion: typeof raw["torchVersion"] === "string" ? raw["torchVersion"] : null,
        cudaAvailable,
        gpuName: typeof raw["gpuName"] === "string" ? raw["gpuName"] : null,
        vramTotalGb: typeof raw["vramTotalGb"] === "number" ? raw["vramTotalGb"] : null,
        peftVersion: typeof raw["peftVersion"] === "string" ? raw["peftVersion"] : null,
        transformersVersion:
          typeof raw["transformersVersion"] === "string" ? raw["transformersVersion"] : null,
        baseModelAvailable,
        ggufModelAvailable,
        convertScriptAvailable,
        llamaServerAvailable,
        readyForLiveTraining:
          torchAvailable && cudaAvailable && baseModelAvailable && convertScriptAvailable,
        readyForLiveInt4Audit:
          torchAvailable &&
          cudaAvailable &&
          baseModelAvailable &&
          ggufModelAvailable &&
          convertScriptAvailable &&
          llamaServerAvailable,
      };
    },
    async trainCompartment(input: Dreaming3LocalTrainInvocation): Promise<Dreaming3LocalTrainOutput> {
      const { stdout } = await execFileAsync(
        pythonBin,
        [
          scriptPath,
          "train-compartment",
          "--compartment-id",
          input.compartmentId,
          "--records-json",
          input.recordsFile,
          "--out-gguf",
          input.outputGgufPath,
          "--rank",
          String(input.rank),
          "--steps",
          String(input.steps),
          "--lr",
          String(input.lr),
          "--vram-budget-gb",
          String(input.vramBudgetGb),
        ],
        {
          env: buildEnv(),
          timeout: timeoutMs,
          maxBuffer: 8 * 1024 * 1024,
        },
      );
      const raw = parseJsonFromStdout(stdout);
      const trainMeta =
        raw["training"] && typeof raw["training"] === "object"
          ? (raw["training"] as Record<string, unknown>)
          : {};
      const peakVramGb =
        typeof trainMeta["peakReservedGb"] === "number"
          ? trainMeta["peakReservedGb"]
          : typeof trainMeta["peakVramGb"] === "number"
            ? trainMeta["peakVramGb"]
            : Number.POSITIVE_INFINITY;
      return {
        ok: raw["ok"] === true,
        adapterGgufPath:
          typeof raw["ggufPath"] === "string" ? raw["ggufPath"] : input.outputGgufPath,
        adapterSha256:
          typeof raw["adapterSha256"] === "string" ? raw["adapterSha256"] : "",
        adapterBytes:
          typeof raw["adapterBytes"] === "number" ? raw["adapterBytes"] : 0,
        peakVramGb,
        rank: typeof trainMeta["rank"] === "number" ? trainMeta["rank"] : input.rank,
        steps: typeof trainMeta["steps"] === "number" ? trainMeta["steps"] : input.steps,
        withinVramBudget:
          trainMeta["withinVramBudget"] === true || peakVramGb < input.vramBudgetGb,
        baseModelName:
          typeof trainMeta["baseModel"] === "string" ? trainMeta["baseModel"] : "Qwen3.5-4B",
        gpuName: typeof trainMeta["gpuName"] === "string" ? trainMeta["gpuName"] : "local-gpu",
      };
    },
    async runAuditExperiment(input): Promise<Dreaming3DurableUnAuditReceipt> {
      const { stdout } = await execFileAsync(
        pythonBin,
        [
          scriptPath,
          "audit-experiment",
          "--work-dir",
          input.workDir,
          "--rank",
          String(input.rank),
          "--steps",
          String(input.steps),
          "--lr",
          String(input.lr),
          "--vram-budget-gb",
          String(input.vramBudgetGb),
        ],
        {
          env: buildEnv(),
          timeout: timeoutMs,
          maxBuffer: 16 * 1024 * 1024,
        },
      );
      const raw = parseJsonFromStdout(stdout);
      const summary =
        raw["summary"] && typeof raw["summary"] === "object"
          ? (raw["summary"] as Record<string, unknown>)
          : {};
      const bf16Post =
        raw["bf16PostWipeCompBOnly"] && typeof raw["bf16PostWipeCompBOnly"] === "object"
          ? (raw["bf16PostWipeCompBOnly"] as Record<string, unknown>)
          : {};
      const int4Post =
        raw["int4PostWipeCompBOnly"] && typeof raw["int4PostWipeCompBOnly"] === "object"
          ? (raw["int4PostWipeCompBOnly"] as Record<string, unknown>)
          : {};
      const digest = createHash("sha256").update(JSON.stringify(raw), "utf8").digest("hex");
      return {
        schemaVersion: 1,
        auditedAt: new Date().toISOString(),
        gpuName: typeof raw["gpuName"] === "string" ? raw["gpuName"] : "NVIDIA GPU",
        baseModel: typeof raw["baseModel"] === "string" ? raw["baseModel"] : "Qwen3.5-4B",
        vramBudgetGb:
          typeof summary["vramBudgetGb"] === "number"
            ? summary["vramBudgetGb"]
            : input.vramBudgetGb,
        peakVramGb:
          typeof summary["peakVramGb"] === "number"
            ? summary["peakVramGb"]
            : Number.POSITIVE_INFINITY,
        positiveControlLearned: summary["positiveControlLearned"] === true,
        bf16PostWipeRecovered:
          typeof bf16Post["canaryRecoveredCount"] === "number"
            ? bf16Post["canaryRecoveredCount"]
            : 1,
        bf16PostWipeTotal:
          typeof bf16Post["promptsEvaluated"] === "number" ? bf16Post["promptsEvaluated"] : 0,
        int4PostWipeRecovered:
          typeof int4Post["canaryRecoveredCount"] === "number"
            ? int4Post["canaryRecoveredCount"]
            : 1,
        int4PostWipeTotal:
          typeof int4Post["totalPromptsEvaluated"] === "number"
            ? int4Post["totalPromptsEvaluated"]
            : 0,
        compBStyleRetained: summary["compBStyleRetainedAfterCompAWipe"] === true,
        killCriterionPassed: summary["killCriterionPassed"] === true,
        artifactSha256: digest,
      };
    },
  };
}
