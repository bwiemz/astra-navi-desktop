/**
 * G23: her built-in engine standing in for a managed llama-server that would not start. While
 * self-repair holds her replies here, the cascade builds no server, whatever its settings would
 * pick. Moving back waits for her built-in model to leave the graphics card, so one model is on
 * the card at a time, and a reply running on it is never cut off.
 */
import type { LocalEngine } from "../../core/engine.ts";

/** How long her built-in model waits, at most, for a running reply before it unloads. */
export const BUILT_IN_UNLOAD_WAIT_MS = 10 * 60_000;
const BUILT_IN_UNLOAD_STEP_MS = 1_000;

export interface BuiltInEngineHoldDeps {
  getEngine(): LocalEngine | null;
  /** Whether her model router is up: with none, her replies have nowhere to be moved. */
  routerReady(): boolean;
  isTurnActive(): boolean;
  /** Registers her providers again from his settings; it reads `held()` to pick the engine. */
  register(): void;
  /** The server let go most recently, until it has stopped. */
  serverLeaving(): Promise<void>;
  /** Whether a managed server is built now, so her built-in model has one to make room for. */
  serverBuilt(): boolean;
  onError?(source: string, error: unknown): void;
}

export interface BuiltInEngineHold {
  held(): boolean;
  /**
   * Her replies go to the built-in engine (true) in place of the managed server, which is stopped
   * first, or back to the server (false), once her built-in model is off the card when no reply
   * is running. Her next reply opens a fresh session on the engine now answering: a session kept
   * from the other engine is never reused, and one a reply is using now is never disposed.
   */
  set(held: boolean): Promise<void>;
  /** Stops waiting to unload her built-in model: the server is going away too. */
  stopUnloadWait(): void;
}

export function createBuiltInEngineHold(deps: BuiltInEngineHoldDeps): BuiltInEngineHold {
  let held = false;
  /** A wait to unload her built-in model once the reply running on it ends; null when none. */
  let unloadWait: ReturnType<typeof setTimeout> | null = null;

  function stopUnloadWait(): void {
    if (unloadWait !== null) clearTimeout(unloadWait);
    unloadWait = null;
  }

  /**
   * Her built-in model, loaded (or loading) while it stood in, makes room for the server: at once
   * when no reply is running, and the returned promise ends once it is gone; else once the running
   * reply ends (checked each second, up to ten minutes). A hold that starts again, or no server to
   * make room for, keeps the model.
   */
  function unloadForServer(engine: LocalEngine, waitedMs = 0): Promise<void> {
    unloadWait = null;
    if (held || !deps.serverBuilt()) return Promise.resolve();
    if (!engine.isLocalModelLoadingOrLoaded()) return Promise.resolve();
    if (!deps.isTurnActive()) {
      return engine
        .unload()
        .catch((error: unknown) => deps.onError?.("built-in-engine-unload", error));
    }
    if (waitedMs < BUILT_IN_UNLOAD_WAIT_MS) {
      unloadWait = setTimeout(
        () => void unloadForServer(engine, waitedMs + BUILT_IN_UNLOAD_STEP_MS),
        BUILT_IN_UNLOAD_STEP_MS,
      );
      unloadWait.unref?.();
    }
    return Promise.resolve();
  }

  async function set(next: boolean): Promise<void> {
    if (next === held) return;
    const engine = deps.getEngine();
    if (!engine || !deps.routerReady()) {
      throw new Error("Her engine is not running, so her replies cannot be moved.");
    }
    stopUnloadWait();
    held = next;
    try {
      deps.register();
    } catch (error) {
      // Left as it was, so a later call makes the move again.
      held = !next;
      try {
        deps.register();
      } catch {
        // The next change of his settings registers them again.
      }
      throw error;
    }
    engine.routeMoved();
    if (next) {
      // The server's model leaves the graphics card before hers loads.
      await deps.serverLeaving();
      return;
    }
    await unloadForServer(engine);
  }

  return { held: () => held, set, stopUnloadWait };
}
