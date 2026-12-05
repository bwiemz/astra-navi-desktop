/**
 * Run as its own process by the test of two programs opening one her.db at the same time (the
 * app and the background service, or either and the `astra` command): opens the database the
 * way each of them does, with her key, says what it found, and closes it.
 *
 *   node tests/helpers/herStoreOpener.ts <data folder>
 *
 * The passphrase comes in `HER_STORE_OPENER_PASSPHRASE` (a fake one, made for the test). It
 * prints one line `{"opening":true}` just before the database is opened, then one line of JSON
 * with what it found once it is open, or `{"error": ...}` and exit code 1 when it is not.
 */
import { join } from "node:path";
import { EncryptedStore } from "../../src/core/encryptedStore.ts";
import { HerStore } from "../../src/core/store.ts";

const dataDir = process.argv[2];
const passphrase = process.env["HER_STORE_OPENER_PASSPHRASE"];
if (!dataDir || !passphrase) {
  process.stderr.write("usage: HER_STORE_OPENER_PASSPHRASE=... herStoreOpener.ts <data folder>\n");
  process.exit(64);
}

const enc = new EncryptedStore({ dataDir, passphrase });
process.stdout.write(`${JSON.stringify({ opening: true })}\n`);
try {
  const store = new HerStore(join(dataDir, "her.db"), { encryptedStore: enc });
  try {
    const count = (table: string): number =>
      Number(store.one<{ n: number }>(`SELECT count(*) AS n FROM ${table}`)?.n ?? -1);
    process.stdout.write(
      `${JSON.stringify({
        layout: Number(store.one<{ user_version: number }>("PRAGMA user_version")?.user_version),
        opened: store.openedWith,
        rows: {
          turns: count("turns"),
          episodes: count("episodes"),
          memory_facts: count("memory_facts"),
          connector_items: count("connector_items"),
        },
      })}\n`,
    );
  } finally {
    store.close();
  }
} catch (error) {
  process.stdout.write(
    `${JSON.stringify({ error: error instanceof Error ? error.message : String(error) })}\n`,
  );
  process.exitCode = 1;
}
