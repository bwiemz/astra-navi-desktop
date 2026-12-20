import { join } from "node:path";
import type { AttentionArbiter } from "../core/attention.ts";
import type { EncryptedStore } from "../core/encryptedStore.ts";
import { HeldForLater } from "../core/heldForLater.ts";
import { HELD_FOR_LATER_PLAIN } from "../core/heldForLaterFiles.ts";
import { SealedDocument } from "../core/sealedFile.ts";

export type { HeldForLater } from "../core/heldForLater.ts";

/**
 * Opens what she holds for later (G44) for the daemon: her sealed `held-for-later.enc` in her data
 * folder, restored into `arbiter` at once. Call it when the arbiter is made, before it observes
 * anything, then `attachInitiative` once Initiative is built; `stop()` before anything that clears
 * a hold, and `forget()` with her conversations.
 *
 * The store is required: what she holds is never kept plainer than her conversation history.
 */
export function openHeldForLater(deps: {
  dataPath: string;
  encryptedStore: EncryptedStore;
  arbiter: AttentionArbiter;
  config: {
    readonly value: { alertsRaised: Readonly<Record<string, number>>; doNotDisturb: boolean };
  };
}): Promise<HeldForLater> {
  const { dataPath, encryptedStore, arbiter, config } = deps;
  return HeldForLater.open({
    document: new SealedDocument(join(dataPath, HELD_FOR_LATER_PLAIN), encryptedStore),
    dataDir: dataPath,
    arbiter,
    alertsRaised: () => config.value.alertsRaised,
    doNotDisturb: () => config.value.doNotDisturb,
  });
}
