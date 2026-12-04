import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore, SECRET_CHANGE_WHILE_VAULT_UNREADABLE } from "../src/core/config.ts";
import type { ConfigSecretVault } from "../src/core/configSecrets.ts";

const TOKEN = "astra_tok_vault_unit_local_api_123456";
const PATH = "listeners.localApi.bearerToken";

class MemoryVault implements ConfigSecretVault {
  values: Record<string, string>;
  failReads: boolean;
  writes = 0;
  constructor(values: Record<string, string> = {}, failReads = false) {
    this.values = { ...values };
    this.failReads = failReads;
  }
  read(): Record<string, string> {
    if (this.failReads) throw new Error("vault unreadable");
    return { ...this.values };
  }
  write(values: Record<string, string>): void {
    this.writes += 1;
    this.values = { ...values };
  }
}

describe("ConfigStore secret vault never loses a sealed token", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  async function configFile(content?: unknown): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "astra-config-vault-"));
    dirs.push(dir);
    const file = join(dir, "config.json");
    if (content !== undefined) await writeFile(file, JSON.stringify(content), { mode: 0o600 });
    return file;
  }

  it("leaves the vault alone when it cannot be read, and keeps plain text it found", async () => {
    const file = await configFile({ listeners: { localApi: { bearerToken: TOKEN } } });
    const vault = new MemoryVault(
      { "listeners.wyoming.authToken": "astra_tok_sealed_elsewhere_1" },
      true,
    );
    const store = new ConfigStore(file);
    store.useSecretVault(vault);
    await store.load();
    expect(store.value.listeners.localApi.bearerToken).toBe(TOKEN);
    await store.update({ handsOff: true });
    expect(vault.writes).toBe(0);
    expect(vault.values["listeners.wyoming.authToken"]).toBe("astra_tok_sealed_elsewhere_1");
    // Not sealed, so not blanked: the token an earlier version wrote is not lost.
    expect(await readFile(file, "utf8")).toContain(TOKEN);
    // A new token can be kept nowhere while the vault is unreadable (never in plain
    // text, never over the vault), so the change is refused with a reason Settings shows,
    // rather than accepted and lost at the next start.
    const cur = store.value.listeners;
    const before = store.value;
    await expect(
      store.update({
        listeners: {
          ...cur,
          mcpServer: { ...cur.mcpServer, bearerToken: "astra_tok_new_while_locked_1" },
        },
      }),
    ).rejects.toThrow(SECRET_CHANGE_WHILE_VAULT_UNREADABLE);
    expect(store.value).toBe(before);
    expect(store.value.listeners.mcpServer.bearerToken).not.toBe("astra_tok_new_while_locked_1");
    expect(await readFile(file, "utf8")).not.toContain("astra_tok_new_while_locked_1");
    expect(vault.writes).toBe(0);
    // Clearing the plain-text token is a change too: refused, and it stays.
    await expect(
      store.update({ listeners: { ...cur, localApi: { ...cur.localApi, bearerToken: "" } } }),
    ).rejects.toThrow(/could not be read/);
    expect(store.value.listeners.localApi.bearerToken).toBe(TOKEN);
    // Settings that are not tokens still save.
    await store.update({ handsOff: false });
    expect(store.value.handsOff).toBe(false);
  });

  it("keeps sealed tokens when config.json is missing or invalid", async () => {
    for (const content of [undefined, { listeners: { localApi: { port: "not a number" } } }]) {
      const file = await configFile(content);
      const vault = new MemoryVault({ [PATH]: TOKEN });
      const store = new ConfigStore(file);
      store.useSecretVault(vault);
      await store.load();
      await store.update({ handsOff: true });
      expect(vault.values[PATH]).toBe(TOKEN);
      expect(store.value.listeners.localApi.bearerToken).toBe(TOKEN);
      expect(await readFile(file, "utf8")).not.toContain(TOKEN);
    }
  });

  it("seals plain text found on load and clears the sealed copy when the token is cleared", async () => {
    const file = await configFile({ listeners: { localApi: { bearerToken: TOKEN } } });
    const vault = new MemoryVault();
    const store = new ConfigStore(file);
    store.useSecretVault(vault);
    await store.load();
    expect(vault.values[PATH]).toBe(TOKEN);
    expect(await readFile(file, "utf8")).not.toContain(TOKEN);
    const cur = store.value.listeners;
    await store.update({ listeners: { ...cur, localApi: { ...cur.localApi, bearerToken: "" } } });
    expect(vault.values[PATH]).toBeUndefined();
  });
});
