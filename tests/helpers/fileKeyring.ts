import type { KeyringSecretBackend } from "../../src/core/encryptedStore.ts";
import type { LocalSecretBackendProbe } from "../../src/core/secrets.ts";
import {
  createElectronSafeStorageKeyring,
  probeElectronSafeStorage,
  type ElectronSafeStorageLike,
} from "../../src/main/safeStorageKeyring.ts";

/**
 * A stand-in for Electron's `safeStorage` (`backend` is what Chromium reports on Linux). Its
 * "encryption" is a fixed prefix and hex: it only has to round-trip, never to protect.
 */
export function fakeSafeStorage(
  backend: "basic_text" | "gnome_libsecret",
): ElectronSafeStorageLike {
  const prefix = Buffer.from("SAFE-MOCK:", "utf8");
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => backend,
    encryptString: (plainText: string) =>
      Buffer.concat([prefix, Buffer.from(Buffer.from(plainText, "utf8").toString("hex"), "utf8")]),
    decryptString: (encrypted: Buffer) => {
      if (!encrypted.subarray(0, prefix.length).equals(prefix)) {
        throw new Error("Decryption failed");
      }
      return Buffer.from(encrypted.subarray(prefix.length).toString("utf8"), "hex").toString(
        "utf8",
      );
    },
  };
}

/**
 * The OS keyring exactly as `src/main/index.ts` builds it, kept in `keystoreDir` (a temporary
 * folder of the test's): it outlives the process that wrote it, as a real keyring does, and
 * never touches the real one. `basic_text` is a machine with no usable keyring.
 */
export function fileKeyring(
  keystoreDir: string,
  backend: "basic_text" | "gnome_libsecret" = "gnome_libsecret",
): { keyring: KeyringSecretBackend; secretBackend: LocalSecretBackendProbe } {
  const safeStorage = fakeSafeStorage(backend);
  return {
    keyring: createElectronSafeStorageKeyring(safeStorage, keystoreDir, { platform: "linux" }),
    secretBackend: probeElectronSafeStorage(safeStorage, "linux"),
  };
}
