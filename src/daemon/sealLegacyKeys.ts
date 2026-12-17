import { join } from "node:path";
import { LEGACY_NONCES_FILE, readSealedNoncesSync } from "../core/a2aTransport.ts";
import type { EncryptedStore } from "../core/encryptedStore.ts";
import type { Fleet } from "../core/fleet.ts";
import { stationDir } from "../core/paths.ts";
import { sealLegacyStationFiles } from "../core/station.ts";
import { sealLegacyWorkflowFiles } from "../core/workflowRunner.ts";

export async function sealLegacyKeysAndState(
  dataPath: string,
  enc: EncryptedStore,
  fleet: Fleet,
): Promise<void> {
  const steps: [string, () => Promise<void> | void][] = [
    ["The recorded workflows", () => sealLegacyWorkflowFiles(dataPath, enc)],
    ["The station's files", () => sealLegacyStationFiles(stationDir(dataPath), enc)],
    ["Her SSH keys", () => fleet.sealLegacy()],
    [
      "The A2A replay nonces",
      () => void readSealedNoncesSync(enc, join(dataPath, LEGACY_NONCES_FILE)),
    ],
  ];
  for (const [what, step] of steps) {
    try {
      await step();
    } catch (error) {
      console.warn(
        `[daemon] ${what} an older version left readable could not be sealed:`,
        error instanceof Error ? error.message : String(error),
      );
    }
  }
}
