import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  EncryptedStore,
  KEY_SLOTS_FILE,
  KEY_UPGRADE_LOCK_FILE,
  RECOVERY_ENVELOPE_FILE,
} from "../src/core/encryptedStore.ts";
import { quarantineLockedDataDir } from "../src/core/keyRecovery.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { boot, cleanUpRigs, makeRig, type Rig, storeOf } from "./helpers/keysAndCopiesRig.ts";

/**
 * Three files of her key stay readable, because they are read before anything can be
 * unsealed: `key-slots.json`, `recovery-envelope.json` and, while her key is upgraded,
 * `key-upgrade.lock`. None may carry an error message, a path, a time, or anything typed by
 * the user. This holds each of them, as every path that writes it leaves it, to a closed
 * set of keys, each with its one allowed value or a strict shape (base64 of a fixed number
 * of bytes, lower-case hex of a fixed length, a whole number): anything else fails.
 */

const OLD_PASSPHRASE = "zp-key-files-old-pass";
const NEW_PASSPHRASE = "zp-key-files-new-pass";
const RECOVERY_PASSPHRASE = "zp-key-files-recovery-pass";

afterEach(cleanUpRigs);

type Json = Record<string, unknown>;

/** Base64 of exactly `bytes` bytes, in the one spelling Node writes. */
function isBase64Of(value: unknown, bytes: number): boolean {
  if (typeof value !== "string") return false;
  const decoded = Buffer.from(value, "base64");
  return decoded.length === bytes && decoded.toString("base64") === value;
}

const HEX_32 = /^[0-9a-f]{32}$/;

function problemsWithKeys(where: string, value: Json, allowed: readonly string[]): string[] {
  return Object.keys(value)
    .filter((key) => !allowed.includes(key))
    .map((key) => `${where}: "${key}" is not one of its keys`);
}

/** What is wrong with the KDF settings written beside a wrapped key (none: an older file). */
function kdfParamsProblems(where: string, kdf: "scrypt" | "hkdf", params: unknown): string[] {
  if (params === undefined) return [];
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    return [`${where}: kdfParams not an object`];
  }
  const value = params as Json;
  if (kdf === "hkdf") {
    return [
      ...problemsWithKeys(`${where}.kdfParams`, value, ["hash", "keyLength"]),
      ...(value["hash"] === "sha256" && value["keyLength"] === 32 ? [] : [`${where}: kdfParams`]),
    ];
  }
  const whole = (x: unknown): boolean => Number.isSafeInteger(x) && (x as number) > 0;
  return [
    ...problemsWithKeys(`${where}.kdfParams`, value, ["N", "r", "p", "keyLength"]),
    ...(whole(value["N"]) && whole(value["r"]) && whole(value["p"]) && value["keyLength"] === 32
      ? []
      : [`${where}: kdfParams`]),
  ];
}

/** What is wrong with one wrapped key slot. */
function slotProblems(
  kind: "passphrase" | "recovery" | "next-key" | "previous-key",
  slot: unknown,
): string[] {
  if (typeof slot !== "object" || slot === null || Array.isArray(slot)) {
    return [`${kind}: not an object`];
  }
  const value = slot as Json;
  const keys = ["kdf", "salt", "iv", "tag", "ciphertext", "createdAt"];
  if (kind === "recovery") keys.push("acknowledged");
  const problems = problemsWithKeys(kind, value, [...keys, "kdfParams"]);
  for (const key of keys) {
    if (!(key in value)) problems.push(`${kind}: "${key}" is missing`);
  }
  const kdf = kind === "passphrase" ? "scrypt" : "hkdf";
  if (value["kdf"] !== kdf) {
    problems.push(`${kind}: kdf`);
  }
  problems.push(...kdfParamsProblems(kind, kdf, value["kdfParams"]));
  if (!isBase64Of(value["salt"], 32)) problems.push(`${kind}: salt`);
  if (!isBase64Of(value["iv"], 12)) problems.push(`${kind}: iv`);
  if (!isBase64Of(value["tag"], 16)) problems.push(`${kind}: tag`);
  if (!isBase64Of(value["ciphertext"], 32)) problems.push(`${kind}: ciphertext`);
  if (value["createdAt"] !== "-") problems.push(`${kind}: createdAt`);
  if (kind === "recovery" && typeof value["acknowledged"] !== "boolean") {
    problems.push(`${kind}: acknowledged`);
  }
  return problems;
}

/** What is wrong with `key-slots.json`, against its closed set. */
function keySlotsProblems(text: string): string[] {
  const value = JSON.parse(text) as Json;
  const problems = problemsWithKeys(KEY_SLOTS_FILE, value, [
    "magic",
    "version",
    "storeId",
    "keyCheck",
    "passphrase",
    "recovery",
    "resealPending",
    "keyChange",
  ]);
  if (value["magic"] !== "ASTRANAVI_KEY_SLOTS_V1") problems.push("magic");
  if (value["version"] !== 1) problems.push("version");
  if (typeof value["storeId"] !== "string" || !HEX_32.test(value["storeId"])) {
    problems.push("storeId");
  }
  if (
    "keyCheck" in value &&
    (typeof value["keyCheck"] !== "string" || !HEX_32.test(value["keyCheck"]))
  ) {
    problems.push("keyCheck");
  }
  if ("resealPending" in value && value["resealPending"] !== true) problems.push("resealPending");
  if ("passphrase" in value) problems.push(...slotProblems("passphrase", value["passphrase"]));
  if ("recovery" in value) problems.push(...slotProblems("recovery", value["recovery"]));
  if ("keyChange" in value) {
    const change = value["keyChange"];
    if (typeof change !== "object" || change === null || Array.isArray(change)) {
      problems.push("keyChange: not an object");
    } else {
      const journal = change as Json;
      problems.push(
        ...problemsWithKeys("keyChange", journal, ["next", "previous", "nextKeyCheck"]),
      );
      problems.push(...slotProblems("next-key", journal["next"]));
      problems.push(...slotProblems("previous-key", journal["previous"]));
      if (typeof journal["nextKeyCheck"] !== "string" || !HEX_32.test(journal["nextKeyCheck"])) {
        problems.push("keyChange: nextKeyCheck");
      }
    }
  }
  return problems;
}

/** What is wrong with `recovery-envelope.json`, against its closed set. */
function recoveryEnvelopeProblems(text: string): string[] {
  const value = JSON.parse(text) as Json;
  const keys = ["magic", "version", "alg", "kdf", "salt", "iv", "tag", "ciphertext"];
  const problems = problemsWithKeys(RECOVERY_ENVELOPE_FILE, value, [...keys, "kdfParams"]);
  problems.push(...kdfParamsProblems(RECOVERY_ENVELOPE_FILE, "scrypt", value["kdfParams"]));
  for (const key of keys) {
    if (!(key in value)) problems.push(`"${key}" is missing`);
  }
  if (value["magic"] !== "ASTRANAVI_RECOVERY_ENVELOPE_V1") problems.push("magic");
  if (value["version"] !== 1) problems.push("version");
  if (value["alg"] !== "aes-256-gcm") problems.push("alg");
  if (value["kdf"] !== "scrypt") problems.push("kdf");
  if (!isBase64Of(value["salt"], 32)) problems.push("salt");
  if (!isBase64Of(value["iv"], 12)) problems.push("iv");
  if (!isBase64Of(value["tag"], 16)) problems.push("tag");
  if (!isBase64Of(value["ciphertext"], 32)) problems.push("ciphertext");
  return problems;
}

/** What is wrong with `key-upgrade.lock`, against its closed set. */
function upgradeLockProblems(text: string): string[] {
  const value = JSON.parse(text) as Json;
  const problems = problemsWithKeys(KEY_UPGRADE_LOCK_FILE, value, ["pid", "token"]);
  if (!Number.isSafeInteger(value["pid"]) || (value["pid"] as number) <= 0) problems.push("pid");
  if (typeof value["token"] !== "string" || !HEX_32.test(value["token"])) problems.push("token");
  return problems;
}

function slotsOf(dir: string): string {
  return readFileSync(join(dir, KEY_SLOTS_FILE), "utf8");
}

function passphraseDaemon(rig: Rig, passphrase: string): AstraDaemon {
  return new AstraDaemon({
    dataDirOverride: rig.dataDir,
    workspaceDirOverride: rig.workspace,
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: passphrase,
  });
}

describe("her readable key files hold a closed set of keys and shapes", () => {
  it("key-slots.json and recovery-envelope.json, kept in the keyring: first start, a new recovery key, its confirmation, the envelope, a key change, and the copy set aside", async () => {
    const rig = await makeRig("astra-zp-key-files-keyring-");
    await (await boot(rig)).stop();
    expect(keySlotsProblems(slotsOf(rig.dataDir))).toEqual([]);

    const store = storeOf(rig);
    const recoveryKey = store.createNewRecoveryKey();
    expect(keySlotsProblems(slotsOf(rig.dataDir))).toEqual([]);
    expect(store.acknowledgeRecoveryKey(recoveryKey)).toBe(true);
    const acknowledged = JSON.parse(slotsOf(rig.dataDir)) as Json;
    expect((acknowledged["recovery"] as Json)["acknowledged"]).toBe(true);
    expect(keySlotsProblems(slotsOf(rig.dataDir))).toEqual([]);

    const envelope = join(rig.dataDir, RECOVERY_ENVELOPE_FILE);
    await store.createRecoveryEnvelope(RECOVERY_PASSPHRASE);
    expect(recoveryEnvelopeProblems(readFileSync(envelope, "utf8"))).toEqual([]);

    await store.rotateKey(randomBytes(32));
    expect(keySlotsProblems(slotsOf(rig.dataDir))).toEqual([]);
    if (existsSync(envelope)) {
      expect(recoveryEnvelopeProblems(readFileSync(envelope, "utf8"))).toEqual([]);
    }

    const moved = await quarantineLockedDataDir(rig.dataDir, { confirmQuarantine: true });
    if (!moved.quarantineDir) throw new Error("Nothing was set aside.");
    expect(keySlotsProblems(slotsOf(moved.quarantineDir))).toEqual([]);
  }, 120_000);

  it("key-slots.json, with a passphrase: first start and a change of passphrase", async () => {
    const rig = await makeRig("astra-zp-key-files-pass-");
    const first = passphraseDaemon(rig, OLD_PASSPHRASE);
    await first.start();
    await first.stop();
    const store = new EncryptedStore({ dataDir: rig.dataDir, passphrase: OLD_PASSPHRASE });
    expect(keySlotsProblems(slotsOf(rig.dataDir))).toEqual([]);
    expect(JSON.parse(slotsOf(rig.dataDir))).toHaveProperty("passphrase");

    await store.rotateKey(NEW_PASSPHRASE);
    expect(keySlotsProblems(slotsOf(rig.dataDir))).toEqual([]);
  }, 120_000);

  it("key-upgrade.lock and every key-slots.json written while an older passphrase store is upgraded", async () => {
    const rig = await makeRig("astra-zp-key-files-upgrade-");
    await mkdir(rig.dataDir, { recursive: true });
    // An older version's store: sealed with the passphrase alone, no key slots.
    const seed = new EncryptedStore({ dataDir: rig.dataDir, passphrase: OLD_PASSPHRASE });
    await seed.writeEncrypted("notes.enc", "sealed before key slots");
    await seed.rotateKey(OLD_PASSPHRASE);
    await rm(join(rig.dataDir, KEY_SLOTS_FILE));

    // Both are read as often as the loop turns while the upgrade runs.
    const locks = new Set<string>();
    const slots = new Set<string>();
    let done = false;
    const read = (file: string, into: Set<string>): void => {
      try {
        const body = readFileSync(join(rig.dataDir, file), "utf8");
        if (body.length > 0) into.add(body);
      } catch {
        // Not there at this moment.
      }
    };
    const watching = (async (): Promise<void> => {
      while (!done) {
        read(KEY_UPGRADE_LOCK_FILE, locks);
        read(KEY_SLOTS_FILE, slots);
        await new Promise((resolve) => setImmediate(resolve));
      }
    })();
    const store = new EncryptedStore({ dataDir: rig.dataDir, passphrase: OLD_PASSPHRASE });
    expect(await store.upgradeLegacyKeyMaterial()).toBe(true);
    done = true;
    await watching;
    read(KEY_SLOTS_FILE, slots);

    expect(locks.size).toBeGreaterThan(0);
    for (const body of locks) expect(upgradeLockProblems(body)).toEqual([]);
    expect(slots.size).toBeGreaterThan(0);
    for (const body of slots) expect(keySlotsProblems(body)).toEqual([]);
    expect(existsSync(join(rig.dataDir, KEY_UPGRADE_LOCK_FILE))).toBe(false);
  }, 120_000);

  it("the checks fail on what they must refuse", () => {
    const good = JSON.parse(
      JSON.stringify({
        magic: "ASTRANAVI_KEY_SLOTS_V1",
        version: 1,
        storeId: "0123456789abcdef0123456789abcdef",
        passphrase: {
          kdf: "scrypt",
          salt: randomBytes(32).toString("base64"),
          iv: randomBytes(12).toString("base64"),
          tag: randomBytes(16).toString("base64"),
          ciphertext: randomBytes(32).toString("base64"),
          createdAt: "-",
        },
      }),
    ) as Json;
    expect(keySlotsProblems(JSON.stringify(good))).toEqual([]);
    const withTime = structuredClone(good);
    (withTime["passphrase"] as Json)["createdAt"] = "2026-01-02T03:04:05.678Z";
    expect(keySlotsProblems(JSON.stringify(withTime))).toContain("passphrase: createdAt");
    expect(keySlotsProblems(JSON.stringify({ ...good, note: "typed by the user" }))).toContain(
      `${KEY_SLOTS_FILE}: "note" is not one of its keys`,
    );
    expect(upgradeLockProblems(JSON.stringify({ pid: 12, token: "x", at: "now" }))).toEqual([
      `${KEY_UPGRADE_LOCK_FILE}: "at" is not one of its keys`,
      "token",
    ]);
  });
});
