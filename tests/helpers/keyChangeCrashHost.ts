/**
 * Run as its own process by the tests of a key change cut short or run alongside another of
 * her programs: changes her data key the way the product does. The product itself kills this
 * process (SIGKILL, nothing cleaned up) at the point named in `ASTRA_NAVI_TEST_CRASH_AT`, or
 * holds it at the point named in `ASTRA_NAVI_TEST_PAUSE_AT` until a line arrives on stdin.
 *
 *   node tests/helpers/keyChangeCrashHost.ts rotate-keyring <data folder> <keystore folder>
 *   node tests/helpers/keyChangeCrashHost.ts recover-passphrase <data folder> <keystore folder>
 *   node tests/helpers/keyChangeCrashHost.ts finish <data folder> <keystore folder>
 *
 * `rotate-keyring`: a new data key for keyring-held data (`rotateKey`). `recover-passphrase`:
 * a recovery with the data's passphrase, which moves it onto a new key in the keyring
 * (`recoverEncryptedStoreAccess`); the passphrase comes in `KEY_CHANGE_HOST_PASSPHRASE`.
 * `finish`: what a start does with a key change it finds unfinished (`upgradeLegacyKeyMaterial`).
 *
 * Its last JSON line of output is one object: `{"done":true,"recoveryKey":...}` (the recovery
 * key it would show), `{"finished":<bool>,"recoveryKey":...}`, or `{"error":"..."}` with exit
 * code 1. Whenever it ends by itself it then writes one more line, not JSON (`markOwnExit`), so
 * that a kill can be told apart on Windows too, where it shows no signal.
 */
import { randomBytes } from "node:crypto";
import { EncryptedStore } from "../../src/core/encryptedStore.ts";
import { recoverEncryptedStoreAccess } from "../../src/core/keyRecovery.ts";
import { fileKeyring } from "./fileKeyring.ts";
import { markOwnExit } from "./killedChild.ts";

markOwnExit();

const [mode, dataDir, keystoreDir] = process.argv.slice(2);
if (!mode || !dataDir || !keystoreDir) {
  process.stderr.write("usage: keyChangeCrashHost.ts <mode> <data folder> <keystore folder>\n");
  process.exit(64);
}

function say(value: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

try {
  if (mode === "rotate-keyring") {
    const store = new EncryptedStore({ dataDir, ...fileKeyring(keystoreDir) });
    store.verifyKeyAccess();
    await store.rotateKey(randomBytes(32));
    say({ done: true, recoveryKey: store.takePendingRecoveryKey() });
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
    say({ done: true });
  } else if (mode === "finish") {
    const store = new EncryptedStore({ dataDir, ...fileKeyring(keystoreDir) });
    store.verifyKeyAccess();
    const finished = await store.upgradeLegacyKeyMaterial();
    say({ finished, recoveryKey: finished ? store.takePendingRecoveryKey() : null });
  } else {
    process.stderr.write(`unknown mode ${mode}\n`);
    process.exit(64);
  }
} catch (error) {
  say({ error: error instanceof Error ? error.message : String(error) });
  process.exitCode = 1;
}
