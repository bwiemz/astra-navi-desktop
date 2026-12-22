import type { WasmPluginExecutionOutcome, WasmPluginHost } from "../wasmPluginHost.ts";
import type {
  ResolvedWasmHostPluginBundle,
  WasmStepExecutionRequest,
  WasmStepExecutionResponse,
  WasmStepExecutor,
} from "./types.ts";

/**
 * Cleanly adapts a `WasmPluginHost` (via structural `Pick<WasmPluginHost, "execute">` with
 * type-only import — ZERO circular value imports!) into a `WasmStepExecutor`.
 */
export function createWasmPluginHostStepExecutor(
  host: Pick<WasmPluginHost, "execute">,
  resolvePlugin: (pluginId: string) => Promise<ResolvedWasmHostPluginBundle | null> | ResolvedWasmHostPluginBundle | null,
): WasmStepExecutor {
  return async (req: WasmStepExecutionRequest): Promise<WasmStepExecutionResponse> => {
    const bundle = await resolvePlugin(req.pluginId);
    if (!bundle) {
      return { ok: false, error: `WASM plugin "${req.pluginId}" could not be resolved.` };
    }
    const outcome: WasmPluginExecutionOutcome = await host.execute({
      ...bundle.baseExecuteOptions,
      manifest: bundle.manifest,
      entryBytes: bundle.entryBytes,
      action: req.action,
      input: { ...req.input },
      fuel: req.fuelBudget,
      timeoutMs: req.timeoutMs,
      signal: req.signal,
    });
    if (outcome.cancelled) {
      return { ok: false, aborted: true, error: outcome.reason ?? "Cancelled" };
    }
    if (!outcome.ok) {
      return { ok: false, error: outcome.error ?? outcome.reason ?? "WASM step execution failed." };
    }
    const rawOut = outcome.result ?? outcome.output ?? {};
    const outputObj: Record<string, unknown> =
      rawOut && typeof rawOut === "object" && !Array.isArray(rawOut)
        ? (rawOut as Record<string, unknown>)
        : { value: rawOut };
    return {
      ok: true,
      output: outputObj,
    };
  };
}
