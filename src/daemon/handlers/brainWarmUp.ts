import { stat } from "node:fs/promises";
import { freemem } from "node:os";
import type { LocalEngine } from "../../core/engine.ts";
import type { ManagedLlamaServerBackend } from "../../core/llamaServerBackend.ts";
import { PinnedDigestMismatchError } from "../../core/pinnedDigest.ts";
import { readGpu } from "../../core/status.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

const GB = 1024 ** 3;
/** What a model needs beside its file: its context, and the working buffers. */
const BESIDE_MODEL_BYTES = 1.5 * GB;
/** Memory left to everything else on the PC. */
const RAM_KEPT_FREE_BYTES = 2 * GB;
/** A second sign within this time is the same coming message, not a reason to look again. */
const LOOK_AGAIN_AFTER_MS = 15_000;

export interface FreeMemory {
  /** On the graphics card; null when it cannot be asked. */
  cardBytes: number | null;
  /** All the memory that card has. */
  cardTotalBytes: number | null;
  ramBytes: number;
}

/** Whether a model of this size can be loaded without pushing anything else out of memory. */
export function hasRoomForModel(modelBytes: number, free: FreeMemory): boolean {
  const ram = Math.max(0, free.ramBytes - RAM_KEPT_FREE_BYTES);
  return modelBytes + BESIDE_MODEL_BYTES <= (free.cardBytes ?? 0) + ram;
}

async function readFreeMemory(): Promise<FreeMemory> {
  const card = await readGpu();
  return {
    cardBytes: card === null ? null : (card.memoryTotalGb - card.memoryUsedGb) * GB,
    cardTotalBytes: card === null ? null : card.memoryTotalGb * GB,
    ramBytes: freemem(),
  };
}

export interface BrainWarmUpDeps {
  getEngine(): Pick<
    LocalEngine,
    "answersWithOwnModel" | "isLocalModelLoadingOrLoaded" | "localModelFile" | "warm"
  > | null;
  getServer(): Pick<ManagedLlamaServerBackend, "prewarmSlot0Prefix" | "status"> | null;
  isTurnActive(): boolean;
  /** Hands off, her data locked, or the app is not up: she loads nothing by herself. */
  isBlocked(): boolean;
  isGameRunning(): boolean;
  /** Tells him something he did not ask about, outside every reply. */
  showNotice(text: string): void;
  readFreeMemory?: () => Promise<FreeMemory>;
  now?: () => number;
}

/**
 * Gets her brain ready while he is still about to speak: a sign that a message is coming (the ask
 * box opened, a key pressed in it, his voice heard, his phone typing) loads the model that will
 * answer it, if it is on disk, memory allows and no game runs. One that stays unused is put away
 * after the usual idle time. Until he has said something, or a sign has got it ready, nothing she
 * tells by herself loads it.
 */
export interface BrainWarmUp {
  /** A message seems to be coming. Returns at once. */
  soon(): void;
  /** He has said something to her: from here on she may load her brain by herself. */
  noteTurn(): void;
  /** Whether her brain has been wanted, and found to have room, since the app started. */
  hasBeenUsed(): boolean;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

export function createBrainWarmUp(deps: BrainWarmUpDeps): BrainWarmUp {
  const now = deps.now ?? (() => performance.now());
  let used = false;
  let lookedAt = Number.NEGATIVE_INFINITY;
  let warming = false;

  const mayLoad = (): boolean => !deps.isBlocked() && !deps.isGameRunning() && !deps.isTurnActive();

  async function hasRoom(
    fileFor: (free: FreeMemory) => string | null | Promise<string | null>,
  ): Promise<boolean> {
    const free = await (deps.readFreeMemory ?? readFreeMemory)();
    const file = await fileFor(free);
    if (file === null) return false;
    const size = await stat(file).then(
      (info) => info.size,
      () => null,
    );
    return size !== null && hasRoomForModel(size, free);
  }

  /** True when her brain is awake now, false when it was not to be woken. */
  async function warm(): Promise<boolean> {
    const engine = deps.getEngine();
    if (!engine?.answersWithOwnModel() || !mayLoad()) return false;
    const server = deps.getServer();
    if (server) {
      const status = server.status();
      if (!status.running && !(status.available && (await hasRoom(() => status.modelPath)))) {
        return false;
      }
      // The memory took a moment to read, and much may have begun meanwhile.
      if (!mayLoad()) return false;
      await server.prewarmSlot0Prefix();
      return server.status().running;
    }
    const awake = engine.isLocalModelLoadingOrLoaded();
    const itsFile = async ({ cardBytes, cardTotalBytes }: FreeMemory): Promise<string | null> =>
      engine.localModelFile(
        cardBytes === null || cardTotalBytes === null
          ? null
          : { total: cardTotalBytes, free: cardBytes },
      );
    if (!(awake || (await hasRoom(itsFile))) || !mayLoad()) return false;
    await engine.warm();
    return engine.isLocalModelLoadingOrLoaded();
  }

  /** Nobody asked for this: a message tries again, and says itself what is wrong. */
  function failed(error: unknown): void {
    console.warn("[brain] could not be got ready ahead:", error);
    // Only here is it known why his brain is gone from the disk: the message would not find it.
    if (error instanceof PinnedDigestMismatchError) {
      deps.showNotice(
        `${error.label} on this PC is not the file its publisher lists, so it was removed. Download it again to use it.`,
      );
    }
  }

  function soon(): void {
    if (warming || now() - lookedAt < LOOK_AGAIN_AFTER_MS) return;
    lookedAt = now();
    warming = true;
    void warm()
      .then((awake) => {
        used ||= awake;
      })
      .catch(failed)
      .finally(() => {
        warming = false;
      });
  }

  return {
    soon,
    noteTurn: () => {
      used = true;
    },
    hasBeenUsed: () => used,
    buildRpcHandlers: () => ({
      "chat.soon": () => {
        soon();
        return { ok: true };
      },
    }),
  };
}
