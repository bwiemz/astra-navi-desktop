import { execFile } from "node:child_process";
import { createPrivateKey, X509Certificate } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, readdir, readFile, rm, rmdir } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import {
  renameReplacing,
  syncFolder,
  tempPathBeside,
  writeFileDurably,
  writeFlushedFile,
} from "../durableFile.ts";
import { readFileNoFollow, type EncryptedStore } from "../encryptedStore.ts";
import { openNoFollow } from "../noFollowOpen.ts";
import { privateRuntimeDirSync, withPrivateScratch } from "../ramDir.ts";
import { SealedDocument } from "../sealedFile.ts";
import { noteBroughtIn, notePlainCopyLeft, plainCopyIsHers } from "../sealedSince.ts";
import { generateSelfSignedCertPem, writeSelfSignedCertFiles } from "../selfSignedCert.ts";
import { StationAccount } from "../stationAccount.ts";
import { field, isStoredDevice } from "./httpShared.ts";
import {
  CERT_FILE,
  DEVICES_FILE,
  KEY_FILE,
  MAX_DEVICES,
  STATION_DEVICES_FILE,
  STATION_TLS_FILE,
  type StoredDevice,
} from "./types.ts";

/** A certificate and its key as kept sealed, or null when the text is not a matching pair. */
function parseSealedTls(text: string): { cert: string; key: string } | null {
  try {
    const raw = JSON.parse(text) as { certPem?: unknown; keyPem?: unknown };
    if (typeof raw.certPem !== "string" || typeof raw.keyPem !== "string") return null;
    if (!new X509Certificate(raw.certPem).checkPrivateKey(createPrivateKey(raw.keyPem))) {
      return null;
    }
    return { cert: raw.certPem, key: raw.keyPem };
  } catch {
    return null;
  }
}

/** A readable file's bytes; null when there is none; "other" when what is there is not one. */
async function plainBytes(file: string): Promise<Buffer | null | "other"> {
  try {
    return await readFileNoFollow(file);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : "other";
  }
}

/**
 * The certificate and key an older version kept readable in `dir`, or null. Taken only when
 * both are hers (`plainCopyIsHers`: left there when her data was first sealed, as they were
 * then). When either is not, neither is read as hers: each that is not is left where it is,
 * unread, and named. Without a store (her test rigs) they are the only copy, and are hers.
 */
async function readPlainCertificate(
  enc: EncryptedStore | null,
  dir: string,
): Promise<{ cert: string; key: string } | null> {
  const files = [join(dir, CERT_FILE), join(dir, KEY_FILE)];
  const found = await Promise.all(files.map((file) => plainBytes(file)));
  let hers = true;
  files.forEach((file, i) => {
    const bytes = found[i] ?? null;
    if (bytes === null || (enc === null && bytes !== "other")) return;
    if (bytes === "other" || !enc || !plainCopyIsHers(enc, file, bytes)) {
      if (enc) notePlainCopyLeft(enc, file);
      hers = false;
    }
  });
  const [cert, key] = found;
  if (!hers || !Buffer.isBuffer(cert) || !Buffer.isBuffer(key)) return null;
  try {
    new X509Certificate(cert); // throws when the file is not a certificate
  } catch {
    return null;
  }
  return { cert: cert.toString("utf8"), key: key.toString("utf8") };
}

/**
 * The certificate and its key from the sealed store. A sealed copy that does not open (her
 * data is locked) throws. With none yet, the pair an older version kept readable in `dir` is
 * taken when it is hers (so paired devices still know her), or `make` gives a new one; it is
 * sealed and read back. The readable pair is then deleted when it is hers or holds what the
 * sealed copy holds; any other is left where it is, unread, and named. Null only when there
 * is none and no `make`.
 */
async function sealedCertificate(
  enc: EncryptedStore,
  dir: string,
  make: (() => Promise<{ cert: string; key: string }>) | null,
): Promise<{ cert: string; key: string } | null> {
  let kept: { cert: string; key: string } | null = null;
  try {
    kept = parseSealedTls((await enc.readEncrypted(STATION_TLS_FILE)).toString("utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (!kept) {
    const legacy = await readPlainCertificate(enc, dir);
    const made = legacy ?? (make ? await make() : null);
    if (made) {
      const text = JSON.stringify({ version: 1, certPem: made.cert, keyPem: made.key });
      await enc.writeEncrypted(STATION_TLS_FILE, text);
      if ((await enc.readEncrypted(STATION_TLS_FILE)).toString("utf8") !== text) {
        throw new Error(`Could not verify the sealed copy "${STATION_TLS_FILE}".`);
      }
      kept = made;
    }
  }
  // The pair itself, and the copies a crash while one was being made left beside it
  // (`key.pem.new`, `key.pem.<pid>.new`), which are deleted unread.
  const names = await readdir(dir).catch(() => [] as string[]);
  for (const name of names) {
    if (!/^(?:key|cert)\.pem(?:(?:\.\d+)?\.new)?$/.test(name)) continue;
    const file = join(dir, name);
    if (name === CERT_FILE || name === KEY_FILE) {
      const bytes = await plainBytes(file);
      if (bytes === null) continue;
      const same = name === CERT_FILE ? kept?.cert : kept?.key;
      const removable =
        bytes !== "other" &&
        (plainCopyIsHers(enc, file, bytes) ||
          (same !== undefined && bytes.equals(Buffer.from(same))));
      if (!removable) {
        notePlainCopyLeft(enc, file);
        continue;
      }
      noteBroughtIn(enc, file);
    }
    await rm(file, { force: true });
  }
  return kept;
}

/**
 * Seals what an older version left readable in the station's folder (its certificate and
 * key, the paired devices, the name and password devices sign in with) and removes the
 * folder, without starting the station. Her daemon does this at every start, so that
 * nothing readable waits there for the day the station is next turned on.
 */
export async function sealLegacyStationFiles(dir: string, enc: EncryptedStore): Promise<void> {
  try {
    await readdir(dir);
  } catch {
    return; // no such folder: nothing was left
  }
  await sealedCertificate(enc, dir, null);
  await new SealedDocument(join(dir, DEVICES_FILE), enc, STATION_DEVICES_FILE).read();
  await new StationAccount({ dir, encryptedStore: enc }).load();
  await rmdir(dir).catch(() => undefined);
}

/**
 * Flushes a file openssl wrote at `path` to the disk, first giving it `mode` when one is asked
 * for, through a handle opened without following a link at its name.
 */
async function flushWrittenFile(path: string, mode?: number): Promise<void> {
  const handle = await openNoFollow(path, fsConstants.O_WRONLY);
  try {
    if (mode !== undefined) await handle.chmod(mode);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Makes the certificate and its key with openssl, falling back to pure Node crypto when openssl is absent. */
async function makeWithOpenssl(dir: string, addresses: string[]): Promise<void> {
  const names = [...new Set([...addresses, "127.0.0.1"])].filter((entry) => isIP(entry) !== 0);
  // openssl writes through a link at a name it is given (the fixed `<file>.new` names were
  // written through one), so the files it writes into are made here first: new, at names
  // nobody can guess, exclusively and never through a link, the key owner-only.
  const cert = tempPathBeside(join(dir, CERT_FILE));
  const key = tempPathBeside(join(dir, KEY_FILE));
  let missingOpenssl = false;
  try {
    await writeFlushedFile(key, "", 0o600);
    await writeFlushedFile(cert, "", 0o644);
    await new Promise<void>((resolve, reject) => {
      execFile(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "ec",
          "-pkeyopt",
          "ec_paramgen_curve:prime256v1",
          "-nodes",
          "-keyout",
          key,
          "-out",
          cert,
          "-days",
          "3650",
          "-subj",
          "/CN=Astra Navi station",
          "-addext",
          `subjectAltName=${names.map((entry) => `IP:${entry}`).join(",")}`,
        ],
        { timeout: 30_000 },
        (error) => {
          if (!error) return resolve();
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            missingOpenssl = true;
            return resolve();
          }
          reject(
            new Error(
              `The certificate for other devices could not be made: ${error.message.split("\n")[0] ?? "openssl failed"}`,
            ),
          );
        },
      );
    });
    if (missingOpenssl) {
      await writeSelfSignedCertFiles(join(dir, KEY_FILE), join(dir, CERT_FILE), {
        commonName: "Astra Navi station",
        ipAddresses: names,
        days: 3650,
      });
      return;
    }
    // Flushed, then put in place, the key first, by renames tried again while Windows refuses
    // them for a moment; then the folder is flushed, so that the renames last.
    await flushWrittenFile(key, 0o600);
    await flushWrittenFile(cert);
    await renameReplacing(key, join(dir, KEY_FILE));
    await renameReplacing(cert, join(dir, CERT_FILE));
    await syncFolder(dir);
  } finally {
    await rm(key, { force: true });
    await rm(cert, { force: true });
  }
}

/** A new certificate and key that never touch the data folder. */
async function makeCertificateInMemory(
  enc: EncryptedStore,
  addresses: string[],
  makeCertificate?: (dir: string, addresses: string[]) => Promise<void>,
): Promise<{ cert: string; key: string }> {
  if (!makeCertificate) {
    const made = generateSelfSignedCertPem({
      commonName: "Astra Navi station",
      ipAddresses: [...new Set([...addresses, "127.0.0.1"])].filter((entry) => isIP(entry) !== 0),
      days: 3650,
    });
    return { cert: made.certPem, key: made.keyPem };
  }
  // A test's own way of making one writes files: it is given a private folder outside the
  // data folder (in memory where the system has one), which is removed straight after.
  return withPrivateScratch(privateRuntimeDirSync(enc.dataDir, "station"), async (scratch) => {
    await makeCertificate(scratch, addresses);
    const [cert, key] = await Promise.all([
      readFile(join(scratch, CERT_FILE), "utf8"),
      readFile(join(scratch, KEY_FILE), "utf8"),
    ]);
    new X509Certificate(cert); // throws when the file is not a certificate
    return { cert, key };
  });
}

export async function loadStationCertificate(opts: {
  dir: string;
  encryptedStore?: EncryptedStore | null;
  makeCertificate?: (dir: string, addresses: string[]) => Promise<void>;
  localAddresses: () => string[];
}): Promise<{ cert: string; key: string }> {
  const { dir } = opts;
  const read = (): Promise<{ cert: string; key: string } | null> =>
    readPlainCertificate(null, dir);
  const enc = opts.encryptedStore;
  if (enc) {
    // Sealed: a copy that does not open throws, and the station does not start. A new
    // one is made in memory, never in the data folder.
    const kept = await sealedCertificate(enc, dir, () =>
      makeCertificateInMemory(enc, opts.localAddresses(), opts.makeCertificate),
    );
    if (!kept) throw new Error("The certificate for other devices could not be made.");
    return kept;
  }
  const existing = await read();
  if (existing) {
    await chmod(join(dir, KEY_FILE), 0o600).catch(() => undefined);
    return existing;
  }
  await (opts.makeCertificate ?? makeWithOpenssl)(dir, opts.localAddresses());
  await chmod(join(dir, KEY_FILE), 0o600).catch(() => undefined);
  const made = await read();
  if (!made) throw new Error("The certificate for other devices could not be made.");
  return made;
}

export async function loadStationDevices(
  dir: string,
  devicesDocument: SealedDocument,
): Promise<StoredDevice[]> {
  if (devicesDocument.sealed) {
    // A sealed list that does not open throws: the station does not start without it.
    const text = await devicesDocument.read();
    let list: unknown;
    try {
      list = text === null ? [] : field(JSON.parse(text) as unknown, "devices");
    } catch (error) {
      console.warn("[station] the list of paired devices could not be read:", error);
    }
    if (text !== null && !Array.isArray(list)) {
      // It opened but is not a list of devices she can read: nobody is paired, he pairs
      // again, and the next save keeps his copy beside the new list.
      devicesDocument.keepAsideOnNextWrite();
    }
    return Array.isArray(list) ? list.filter(isStoredDevice).slice(0, MAX_DEVICES) : [];
  }
  const file = join(dir, DEVICES_FILE);
  try {
    const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
    await chmod(file, 0o600).catch(() => undefined);
    const list = field(parsed, "devices");
    return Array.isArray(list) ? list.filter(isStoredDevice).slice(0, MAX_DEVICES) : [];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn("[station] the list of paired devices could not be read:", error);
    }
    return [];
  }
}

export async function writeStationDevicesSnapshot(
  dir: string,
  devicesDocument: SealedDocument,
  snapshot: string,
): Promise<void> {
  if (devicesDocument.sealed) {
    await devicesDocument.write(snapshot);
    return;
  }
  const file = join(dir, DEVICES_FILE);
  // Owner-only, flushed, at a temporary name never written through a link, and put in
  // place by a rename tried again while Windows refuses it for a moment.
  await writeFileDurably(file, snapshot);
}
