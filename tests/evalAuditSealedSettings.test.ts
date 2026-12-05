import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { SealedConfigFile } from "../src/core/sealedConfigFile.ts";

/**
 * `npm run eval -- --audit` checks her settings against the security rules. Her settings are
 * sealed, so it opens them with her key; an audit that read a (missing) config.json instead
 * would check the built-in defaults and pass whatever her settings say.
 */

const REPO = join(import.meta.dirname, "..");
const PASSPHRASE = "eval-audit-passphrase";
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function audit(dataDir: string, passphrase: string): { code: number | null; out: string } {
  const run = spawnSync(process.execPath, ["scripts/eval.ts", "--audit"], {
    cwd: REPO,
    encoding: "utf8",
    timeout: 120_000,
    env: {
      ...process.env,
      ASTRA_NAVI_DATA_DIR: dataDir,
      AI_CHAN_DATA_DIR: dataDir,
      ASTRA_NAVI_PASSPHRASE: passphrase,
    },
  });
  return { code: run.status, out: `${run.stdout}\n${run.stderr}` };
}

describe("the policy audit reads her sealed settings", () => {
  it("reports a rule her sealed settings break, and does not pass when it cannot open them", async () => {
    const dataDir = join(await mkdtemp(join(tmpdir(), "astra-eval-audit-")), "data");
    dirs.push(join(dataDir, ".."));

    // Sealed settings with a machine trusted in full that is not on a private network. Written
    // with the settings store alone: no daemon runs, and nothing contacts the machine named.
    const config = new ConfigStore(join(dataDir, "config.json"));
    config.useSealedStorage(
      new SealedConfigFile(new EncryptedStore({ dataDir, passphrase: PASSPHRASE })),
    );
    await config.load();
    expect(audit(dataDir, PASSPHRASE)).toMatchObject({ code: 0 });
    await config.update({
      fleet: {
        machines: [
          {
            id: "0123456789abcdef",
            name: "AuditBox",
            host: "audit-box.invalid",
            port: 22,
            user: "someone",
            lookWithoutAsking: false,
            fullMirrorTrusted: true,
          },
        ],
      },
    });
    expect(existsSync(join(dataDir, "config.json"))).toBe(false);

    const found = audit(dataDir, PASSPHRASE);
    expect(found.out).toContain("Static Policy Audit: FAIL");
    expect(found.out).toContain("FULL_MIRROR_NON_LAN");
    expect(found.code).toBe(1);

    // Without her key it is an error, never "PASS" on the defaults.
    const locked = audit(dataDir, "not-the-passphrase");
    expect(locked.code).not.toBe(0);
    expect(locked.out).not.toContain("Static Policy Audit: PASS");
  }, 180_000);
});
