#!/usr/bin/env node
/**
 * Zero-dependency Google Play Android Publisher API v3 uploader for signed `.aab` bundles.
 *
 * Usage:
 *   node scripts/publish-google-play.mjs \
 *     --aab phone-app/build/astra-navi.aab \
 *     --package app.astranavi.station \
 *     --track internal \
 *     --status draft
 *
 * Credentials:
 *   Pass `--service-account-file <path.json>` or set `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`.
 *   Private key bytes and OAuth access tokens are never printed to stdout/stderr.
 */

import { Buffer } from "node:buffer";
import console from "node:console";
import { createSign } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import process from "node:process";
import { pathToFileURL, URLSearchParams } from "node:url";

const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const PUBLISHER_API_ORIGIN = "https://androidpublisher.googleapis.com";
const PUBLISHER_SCOPE = "https://www.googleapis.com/auth/androidpublisher";
const ALLOWED_TRACKS = new Set(["internal", "alpha", "beta", "production"]);
const ALLOWED_STATUSES = new Set(["draft", "completed", "inProgress", "halted"]);
const PACKAGE_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*)+$/;

function base64UrlEncode(input) {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : Buffer.from(input);
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/**
 * Validates parsed Google Cloud service account JSON credentials.
 * @param {unknown} raw
 */
export function parseServiceAccountCredentials(raw) {
  if (!raw || typeof raw !== "object") {
    throw new Error("Google Play service account JSON must be a JSON object.");
  }
  const clientEmail = typeof raw.client_email === "string" ? raw.client_email.trim() : "";
  const privateKey = typeof raw.private_key === "string" ? raw.private_key.trim() : "";
  const tokenUri =
    typeof raw.token_uri === "string" && raw.token_uri.trim().length > 0
      ? raw.token_uri.trim()
      : OAUTH_TOKEN_URL;

  if (!clientEmail || !clientEmail.includes("@")) {
    throw new Error("Service account JSON is missing a valid client_email.");
  }
  if (!privateKey.includes("BEGIN") || !privateKey.includes("PRIVATE KEY")) {
    throw new Error("Service account JSON is missing a PEM private_key.");
  }
  if (tokenUri !== OAUTH_TOKEN_URL) {
    throw new Error(`Refusing unexpected OAuth token_uri "${tokenUri}" (expected ${OAUTH_TOKEN_URL}).`);
  }
  return { clientEmail, privateKey, tokenUri };
}

/**
 * Builds a short-lived RS256 OAuth2 assertion JWT for the Google Play Android Publisher API.
 */
export function buildServiceAccountJwt(credentials, nowEpochSeconds = Math.floor(Date.now() / 1000)) {
  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64UrlEncode(
    JSON.stringify({
      iss: credentials.clientEmail,
      scope: PUBLISHER_SCOPE,
      aud: credentials.tokenUri,
      iat: nowEpochSeconds,
      exp: nowEpochSeconds + 300,
    }),
  );
  const signingInput = `${header}.${payload}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = base64UrlEncode(signer.sign(credentials.privateKey));
  return `${signingInput}.${signature}`;
}

async function assertValidAabFile(aabPath) {
  const info = await stat(aabPath);
  if (!info.isFile() || info.size < 128) {
    throw new Error(`AAB file "${aabPath}" does not exist or is too small (${info.size} bytes).`);
  }
  const bytes = await readFile(aabPath);
  // ZIP local file header magic: PK\x03\x04
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) {
    throw new Error(`File "${aabPath}" is not a valid ZIP/AAB archive.`);
  }
  return bytes;
}

async function readJsonResponse(res, stepName) {
  const text = await res.text();
  if (!res.ok) {
    const snippet = text.slice(0, 400).replace(/\s+/g, " ").trim();
    throw new Error(`Google Play API ${stepName} failed (HTTP ${res.status}): ${snippet}`);
  }
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`Google Play API ${stepName} returned non-JSON response.`);
  }
}

/**
 * Uploads a signed Android App Bundle (`.aab`) to Google Play and updates the target track.
 */
export async function publishAndroidBundle(options) {
  const packageName = (options.packageName ?? "app.astranavi.station").trim();
  const track = (options.track ?? "internal").trim();
  const status = (options.status ?? "draft").trim();
  const dryRun = Boolean(options.dryRun);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  if (!PACKAGE_NAME_RE.test(packageName)) {
    throw new Error(`Invalid Android package name "${packageName}".`);
  }
  if (!ALLOWED_TRACKS.has(track)) {
    throw new Error(`Invalid Google Play track "${track}" (expected internal|alpha|beta|production).`);
  }
  if (!ALLOWED_STATUSES.has(status)) {
    throw new Error(`Invalid release status "${status}" (expected draft|completed|inProgress|halted).`);
  }

  const aabPath = resolve(options.aabPath);
  const aabBytes = await assertValidAabFile(aabPath);
  const credentials = parseServiceAccountCredentials(options.serviceAccount);

  if (dryRun) {
    // Validate JWT signing locally without making network requests.
    buildServiceAccountJwt(credentials);
    return {
      ok: true,
      dryRun: true,
      packageName,
      track,
      status,
      aabBytes: aabBytes.length,
    };
  }

  const assertion = buildServiceAccountJwt(credentials);
  const tokenRes = await fetchImpl(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }).toString(),
  });
  const tokenData = await readJsonResponse(tokenRes, "oauth2.token");
  const accessToken = typeof tokenData.access_token === "string" ? tokenData.access_token : "";
  if (!accessToken) {
    throw new Error("Google OAuth2 response did not include an access_token.");
  }

  const authHeader = { authorization: `Bearer ${accessToken}` };
  const encodedPkg = encodeURIComponent(packageName);

  // 1. Open Play Developer API edit
  const editRes = await fetchImpl(
    `${PUBLISHER_API_ORIGIN}/androidpublisher/v3/applications/${encodedPkg}/edits`,
    {
      method: "POST",
      headers: { ...authHeader, "content-type": "application/json" },
      body: "{}",
    },
  );
  const edit = await readJsonResponse(editRes, "edits.insert");
  const editId = typeof edit.id === "string" ? edit.id.trim() : "";
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(editId)) {
    throw new Error("Google Play edits.insert did not return a valid edit id.");
  }
  const encodedEdit = encodeURIComponent(editId);

  // 2. Upload signed .aab bundle
  const uploadRes = await fetchImpl(
    `${PUBLISHER_API_ORIGIN}/upload/androidpublisher/v3/applications/${encodedPkg}/edits/${encodedEdit}/bundles?uploadType=media`,
    {
      method: "POST",
      headers: {
        ...authHeader,
        "content-type": "application/octet-stream",
      },
      body: aabBytes,
    },
  );
  const bundle = await readJsonResponse(uploadRes, "edits.bundles.upload");
  const versionCode = Number(bundle.versionCode);
  if (!Number.isSafeInteger(versionCode) || versionCode <= 0) {
    throw new Error("Google Play bundles.upload did not return a valid versionCode.");
  }

  // 3. Assign bundle to track
  const releaseEntry = {
    versionCodes: [String(versionCode)],
    status,
    ...(options.releaseName ? { name: String(options.releaseName).slice(0, 100) } : {}),
  };
  const trackRes = await fetchImpl(
    `${PUBLISHER_API_ORIGIN}/androidpublisher/v3/applications/${encodedPkg}/edits/${encodedEdit}/tracks/${encodeURIComponent(track)}`,
    {
      method: "PUT",
      headers: { ...authHeader, "content-type": "application/json" },
      body: JSON.stringify({ track, releases: [releaseEntry] }),
    },
  );
  await readJsonResponse(trackRes, "edits.tracks.update");

  // 4. Commit edit
  const commitRes = await fetchImpl(
    `${PUBLISHER_API_ORIGIN}/androidpublisher/v3/applications/${encodedPkg}/edits/${encodedEdit}:commit`,
    {
      method: "POST",
      headers: authHeader,
    },
  );
  await readJsonResponse(commitRes, "edits.commit");

  return {
    ok: true,
    dryRun: false,
    packageName,
    track,
    status,
    editId,
    versionCode,
    aabBytes: aabBytes.length,
  };
}

function parseCliArgs(argv) {
  const out = {
    aabPath: "phone-app/build/astra-navi.aab",
    packageName: "app.astranavi.station",
    track: process.env.GOOGLE_PLAY_TRACK || "internal",
    status: process.env.GOOGLE_PLAY_RELEASE_STATUS || "draft",
    releaseName: "",
    serviceAccountFile: "",
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--aab") out.aabPath = argv[++i] ?? "";
    else if (arg === "--package") out.packageName = argv[++i] ?? "";
    else if (arg === "--track") out.track = argv[++i] ?? "";
    else if (arg === "--status") out.status = argv[++i] ?? "";
    else if (arg === "--release-name") out.releaseName = argv[++i] ?? "";
    else if (arg === "--service-account-file") out.serviceAccountFile = argv[++i] ?? "";
    else if (arg === "--dry-run") out.dryRun = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return out;
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  let rawJsonText;
  if (args.serviceAccountFile) {
    rawJsonText = await readFile(resolve(args.serviceAccountFile), "utf8");
  } else if (process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON) {
    rawJsonText = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON;
  } else {
    throw new Error(
      "Provide --service-account-file <path.json> or set GOOGLE_PLAY_SERVICE_ACCOUNT_JSON.",
    );
  }
  const serviceAccount = JSON.parse(rawJsonText);
  const result = await publishAndroidBundle({
    aabPath: args.aabPath,
    packageName: args.packageName,
    track: args.track,
    status: args.status,
    releaseName: args.releaseName || undefined,
    serviceAccount,
    dryRun: args.dryRun,
  });
  console.log(
    JSON.stringify({
      published: !result.dryRun,
      dryRun: result.dryRun,
      packageName: result.packageName,
      track: result.track,
      status: result.status,
      versionCode: result.versionCode ?? null,
      aabBytes: result.aabBytes,
    }),
  );
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
