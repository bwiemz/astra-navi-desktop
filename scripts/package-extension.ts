#!/usr/bin/env node
/**
 * Packages `browser-bridge/` into store-ready ZIP archives for Chrome Web Store (Chromium)
 * and Firefox Add-ons (AMO), stages unpacked Firefox trees for `web-ext sign --channel=unlisted`,
 * and builds self-hosted `firefox-updates.json` manifests pinned to GitHub Releases.
 *
 *   npm run package:extension
 *   node scripts/package-extension.ts --dry-run
 *   node scripts/package-extension.ts --chrome-web-store
 *   node scripts/package-extension.ts --stage-firefox-dir dist/firefox-unpacked
 *   node scripts/package-extension.ts --write-firefox-updates --xpi <file.xpi> --tag <tag> [--repo <owner/repo>] --out dist/firefox-updates.json
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { deflateRawSync } from "node:zlib";

const ROOT = resolve(import.meta.dirname, "..");
const SRC_DIR = join(ROOT, "browser-bridge");
const DIST_DIR = join(ROOT, "dist");
const DEFAULT_RELEASE_REPO = "bwiemz/astra-navi-desktop";
const DEFAULT_GECKO_ADDON_ID = "dom-bridge@astranavi.app";
const DEFAULT_GECKO_MIN_VERSION = "140.0";
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const TAG_RE = /^v[0-9A-Za-z._-]+$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

const ASSET_REL_PATHS = [
  "background.js",
  "content.js",
  "webmcp-main.js",
  "icons/icon-16.png",
  "icons/icon-32.png",
  "icons/icon-48.png",
  "icons/icon-128.png",
] as const;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = (CRC_TABLE[(c ^ (buf[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(entries: readonly { name: string; data: Buffer }[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const compressed = deflateRawSync(entry.data);
    const crc = crc32(entry.data);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x5421, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    localParts.push(local, compressed);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x5421, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralParts.push(central);

    offset += local.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

/**
 * Computes Chromium's deterministic 32-character extension ID (`[a-p]{32}`) from the
 * base64-encoded SPKI DER public key placed in `manifest.json`'s `"key"` field.
 */
export function computeChromiumExtensionIdFromKey(keyBase64: string): string {
  const compact = keyBase64.replace(/\s+/g, "");
  if (!compact || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    throw new Error("Invalid base64 public key for Chromium extension ID derivation.");
  }
  const der = Buffer.from(compact, "base64");
  if (der.length === 0) {
    throw new Error("Decoded Chromium public key is empty.");
  }
  const digest = createHash("sha256").update(der).digest();
  let id = "";
  for (let i = 0; i < 16; i += 1) {
    const byte = digest[i] ?? 0;
    id += String.fromCharCode(97 + ((byte >> 4) & 0x0f));
    id += String.fromCharCode(97 + (byte & 0x0f));
  }
  return id;
}

export interface FirefoxUpdatesManifestOptions {
  version: string;
  xpiUrl: string;
  xpiSha256: string;
  addonId?: string;
  strictMinVersion?: string;
}

export interface FirefoxUpdatesManifest {
  addons: Record<
    string,
    {
      updates: Array<{
        version: string;
        update_link: string;
        update_hash: string;
        applications?: {
          gecko: {
            strict_min_version: string;
          };
        };
      }>;
    }
  >;
}

/**
 * Builds a Firefox WebExtension self-hosted `updates.json` manifest pinned to an HTTPS
 * GitHub Releases `.xpi` asset and its lowercase SHA-256 `update_hash`.
 */
export function buildFirefoxUpdatesManifest(
  options: FirefoxUpdatesManifestOptions,
): FirefoxUpdatesManifest {
  const version = options.version.trim();
  if (!version) throw new Error("Firefox updates manifest requires a non-empty version.");
  const addonId = (options.addonId ?? DEFAULT_GECKO_ADDON_ID).trim();
  if (!addonId) throw new Error("Firefox updates manifest requires a non-empty addonId.");
  const normalizedHash = options.xpiSha256.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(normalizedHash)) {
    throw new Error(`Invalid SHA-256 hash "${options.xpiSha256}" for Firefox updates manifest.`);
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(options.xpiUrl);
  } catch {
    throw new Error(`Invalid update_link URL "${options.xpiUrl}".`);
  }
  if (parsedUrl.protocol !== "https:" || parsedUrl.hostname !== "github.com") {
    throw new Error(`Refusing non-GitHub or non-HTTPS update_link URL "${options.xpiUrl}".`);
  }
  if (!parsedUrl.pathname.endsWith(".xpi")) {
    throw new Error(`Firefox update_link must point to a .xpi file (got "${options.xpiUrl}").`);
  }
  const strictMinVersion = options.strictMinVersion?.trim() || DEFAULT_GECKO_MIN_VERSION;

  return {
    addons: {
      [addonId]: {
        updates: [
          {
            version,
            update_link: parsedUrl.toString(),
            update_hash: `sha256:${normalizedHash}`,
            applications: {
              gecko: {
                strict_min_version: strictMinVersion,
              },
            },
          },
        ],
      },
    },
  };
}

function readManifestParts(
  rawManifest: Record<string, unknown>,
  options: { chromeWebStore?: boolean } = {},
): {
  version: string;
  addonId: string;
  strictMinVersion: string;
  chromiumManifest: Record<string, unknown>;
  firefoxManifest: Record<string, unknown>;
} {
  const version = typeof rawManifest["version"] === "string" ? rawManifest["version"] : "0.2.0";
  const bss = rawManifest["browser_specific_settings"] as
    | { gecko?: { id?: string; strict_min_version?: string } }
    | undefined;
  const addonId =
    typeof bss?.gecko?.id === "string" && bss.gecko.id.trim()
      ? bss.gecko.id.trim()
      : DEFAULT_GECKO_ADDON_ID;
  const strictMinVersion =
    typeof bss?.gecko?.strict_min_version === "string" && bss.gecko.strict_min_version.trim()
      ? bss.gecko.strict_min_version.trim()
      : DEFAULT_GECKO_MIN_VERSION;

  const chromiumManifest: Record<string, unknown> = {
    ...rawManifest,
    background: { service_worker: "background.js" },
  };
  delete chromiumManifest["browser_specific_settings"];
  if (options.chromeWebStore) {
    delete chromiumManifest["key"];
  }

  const firefoxManifest: Record<string, unknown> = {
    ...rawManifest,
    background: { scripts: ["background.js"] },
  };
  delete firefoxManifest["key"];

  return { version, addonId, strictMinVersion, chromiumManifest, firefoxManifest };
}

function flagValue(args: readonly string[], name: string): string | null {
  const idx = args.indexOf(name);
  return idx !== -1 ? (args[idx + 1] ?? null) : null;
}

async function runCli(args: readonly string[]): Promise<number> {
  const dryRun = args.includes("--dry-run");
  const chromeWebStore = args.includes("--chrome-web-store");
  const stageFirefoxDir = flagValue(args, "--stage-firefox-dir");
  const writeUpdates = args.includes("--write-firefox-updates");

  const rawManifest = JSON.parse(await readFile(join(SRC_DIR, "manifest.json"), "utf8")) as Record<
    string,
    unknown
  >;
  const { version, addonId, strictMinVersion, chromiumManifest, firefoxManifest } =
    readManifestParts(rawManifest, { chromeWebStore });

  const missing = ASSET_REL_PATHS.filter((rel) => !existsSync(join(SRC_DIR, rel)));
  if (missing.length > 0) {
    console.error(`Missing browser-bridge files: ${missing.join(", ")}`);
    return 1;
  }

  if (writeUpdates) {
    const xpiPath = flagValue(args, "--xpi");
    const tag = flagValue(args, "--tag");
    const repo = flagValue(args, "--repo") ?? DEFAULT_RELEASE_REPO;
    const outPath = flagValue(args, "--out");
    if (!xpiPath || !tag || !outPath) {
      console.error(
        "Usage: node scripts/package-extension.ts --write-firefox-updates --xpi <file.xpi> --tag <vTag> [--repo <owner/repo>] --out <firefox-updates.json>",
      );
      return 2;
    }
    if (!TAG_RE.test(tag)) {
      throw new Error(`Invalid release --tag "${tag}".`);
    }
    if (!REPO_SLUG_RE.test(repo)) {
      throw new Error(`Invalid --repo "${repo}" (expected "<owner>/<repo>").`);
    }
    const xpiBytes = await readFile(xpiPath);
    const xpiSha256 = createHash("sha256").update(xpiBytes).digest("hex");
    const xpiName = basename(xpiPath);
    const xpiUrl = `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(xpiName)}`;
    const manifest = buildFirefoxUpdatesManifest({
      version,
      xpiUrl,
      xpiSha256,
      addonId,
      strictMinVersion,
    });
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    console.log(`Wrote ${outPath} for ${addonId} v${version} (${xpiName}).`);
    return 0;
  }

  if (stageFirefoxDir) {
    const targetDir = resolve(stageFirefoxDir);
    await mkdir(targetDir, { recursive: true });
    await writeFile(
      join(targetDir, "manifest.json"),
      `${JSON.stringify(firefoxManifest, null, 2)}\n`,
      "utf8",
    );
    for (const rel of ASSET_REL_PATHS) {
      const dest = join(targetDir, rel);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, await readFile(join(SRC_DIR, rel)));
    }
    console.log(`Staged Firefox extension tree at ${targetDir} (v${version}, no Chromium key).`);
    return 0;
  }

  const chromiumOut = join(DIST_DIR, `astra-navi-browser-bridge-chromium-${version}.zip`);
  const firefoxOut = join(DIST_DIR, `astra-navi-browser-bridge-firefox-${version}.zip`);

  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          version,
          chromeWebStore,
          outputs: [chromiumOut, firefoxOut],
          files: ["manifest.json", ...ASSET_REL_PATHS],
        },
        null,
        2,
      ),
    );
    return 0;
  }

  const sharedEntries = await Promise.all(
    ASSET_REL_PATHS.map(async (rel) => ({
      name: rel,
      data: await readFile(join(SRC_DIR, rel)),
    })),
  );

  const chromiumZip = buildZip([
    { name: "manifest.json", data: Buffer.from(`${JSON.stringify(chromiumManifest, null, 2)}\n`) },
    ...sharedEntries,
  ]);
  const firefoxZip = buildZip([
    { name: "manifest.json", data: Buffer.from(`${JSON.stringify(firefoxManifest, null, 2)}\n`) },
    ...sharedEntries,
  ]);

  await mkdir(DIST_DIR, { recursive: true });
  await writeFile(chromiumOut, chromiumZip);
  await writeFile(firefoxOut, firefoxZip);

  const sums = [
    `${createHash("sha256").update(chromiumZip).digest("hex")}  astra-navi-browser-bridge-chromium-${version}.zip`,
    `${createHash("sha256").update(firefoxZip).digest("hex")}  astra-navi-browser-bridge-firefox-${version}.zip`,
  ].join("\n");
  await writeFile(join(DIST_DIR, "browser-bridge-checksums.txt"), `${sums}\n`, "utf8");
  console.log(`Packaged:\n- ${chromiumOut}\n- ${firefoxOut}`);
  return 0;
}

const isCli =
  typeof process.argv[1] === "string" && resolve(process.argv[1]) === resolve(import.meta.filename);

if (isCli) {
  try {
    process.exitCode = await runCli(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
