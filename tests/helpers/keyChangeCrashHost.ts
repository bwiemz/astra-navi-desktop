/**
 * Run as its own process by the test of a key change cut short: changes her data key the way
 * the product does, and is killed by the product itself (SIGKILL, nothing cleaned up) at the
 * point named in `ASTRA_NAVI_TEST_CRASH_AT`, as a crash or a power cut there would leave it.
 *
 *   node tests/helpers/keyChangeCrashHost.ts rotate-keyring <data folder> <keystore folder>
 *   node tests/helpers/keyChangeCrashHost.ts recover-passphrase <data folder> <keystore folder>
 *
 * `rotate-keyring`: a new data key for keyring-held data (`rotateKey`). `recover-passphrase`:
 * a recovery with the data's passphrase, which moves it onto a new key in the keyring
 * (`recoverEncryptedStoreAccess`); the passphrase comes in `KEY_CHANGE_HOST_PASSPHRASE`.
 * Prints `{"done":true}` if it was not killed.
 */
import { randomBytes } from "node:crypto";
import { EncryptedStore } from "../../src/core/encryptedStore.ts";
import { recoverEncryptedStoreAccess } from "../../src/core/keyRecovery.ts";
import { fileKeyring } from "./fileKeyring.ts";

const [mode, dataDir, keystoreDir] = process.argv.slice(2);
if (!mode || !dataDir || !keystoreDir) {
  process.stderr.write("usage: keyChangeCrashHost.ts <mode> <data folder> <keystore folder>\n");
  process.exit(64);
}

if (mode === "rotate-keyring") {
  const store = new EncryptedStore({ dataDir, ...fileKeyring(keystoreDir) });
  store.verifyKeyAccess();
  await store.rotateKey(randomBytes(32));
} else if (mode === "recover-passphrase") {
  const passphrase = process.env["KEY_CHANGE_HOST_PASSPHRASE"];
  if (!passphrase) {
    process.stderr.write("KEY_CHANGE_HOST_PASSPHRASE is not set\n");
    process.exit(64);
  }
  await recoverEncryptedStoreAccess({
    dataDir,
    recoveryPassphrase: passphrase,
    ...fileKeyring(keystoreDir),
  });
} else {
  process.stderr.write(`unknown mode ${mode}\n`);
  process.exit(64);
}
process.stdout.write(`${JSON.stringify({ done: true })}\n`);
