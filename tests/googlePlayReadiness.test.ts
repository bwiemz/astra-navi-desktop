import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import {
  buildServiceAccountJwt,
  parseServiceAccountCredentials,
  publishAndroidBundle,
} from "../scripts/publish-google-play.mjs";
import { inferRuntimeArtifactMetadata } from "../scripts/sign-release.ts";

const execFileAsync = promisify(execFile);
const ROOT = resolve(import.meta.dirname, "..");

describe("Google Play Store AAB pipeline, API 36 targeting, and Background Location Prominent Disclosure", () => {
  it("pins Android 16 (API 36) platform, build-tools 36.0.0, and bundletool 1.18.3 with SHA-256 verification", async () => {
    const setupSh = await readFile(join(ROOT, "scripts/setup-android.sh"), "utf8");
    expect(setupSh).toContain('platform="android-36"');
    expect(setupSh).toContain('build_tools="36.0.0"');
    expect(setupSh).toContain('bundletool_version="1.18.3"');
    expect(setupSh).toMatch(/platform_sum="[0-9a-f]{64}"/);
    expect(setupSh).toMatch(/build_tools_sum="[0-9a-f]{64}"/);
    expect(setupSh).toMatch(/bundletool_sum="[0-9a-f]{64}"/);
    expect(setupSh).toContain('fetch_checked "${bundletool_url}"');
    await execFileAsync("bash", ["-n", join(ROOT, "scripts/setup-android.sh")]);

    for (const rel of ["scripts/build-android.sh", "scripts/build-wear.sh"]) {
      const sh = await readFile(join(ROOT, rel), "utf8");
      await execFileAsync("bash", ["-n", join(ROOT, rel)]);
      expect(sh, rel).toContain("build-tools/36.0.0");
      expect(sh, rel).toContain("platforms/android-36/android.jar");
      expect(sh, rel).toContain("--target-sdk-version 36");
      expect(sh, rel).toContain("--aab");
      expect(sh, rel).toContain("--proto-format");
      expect(sh, rel).toContain("build-bundle");
      expect(sh, rel).toContain("-keyalg RSA -keysize 4096 -sigalg SHA256withRSA");
      expect(sh, rel).toContain("ASTRA_NAVI_ANDROID_PLAY_KEYSTORE");
      expect(sh, rel).toContain("--v1-signing-enabled true --v2-signing-enabled false");
      expect(sh, rel).toContain("--v3-signing-enabled false --v4-signing-enabled false");
      expect(sh, rel).toContain("jarsigner -verify");
      expect(sh, rel).toContain("jar verified.");
      expect(sh, rel).toContain("validate --bundle=");
    }
  });

  it("shows a non-cancelable Prominent Disclosure AlertDialog before requesting ACCESS_BACKGROUND_LOCATION", async () => {
    const mainJava = await readFile(
      join(ROOT, "phone-app/java/app/astranavi/station/MainActivity.java"),
      "utf8",
    );
    const settingsJava = await readFile(
      join(ROOT, "phone-app/java/app/astranavi/station/CompanionSettingsScreen.java"),
      "utf8",
    );
    const storeJava = await readFile(
      join(ROOT, "phone-app/java/app/astranavi/station/CompanionStateStore.java"),
      "utf8",
    );

    // Prominent disclosure dialog is triggered inside maybeRequestBackgroundLocationForPresence(),
    // never bypassing straight to requestPermissions for ACCESS_BACKGROUND_LOCATION.
    const maybeBlock = mainJava.slice(
      mainJava.indexOf("private void maybeRequestBackgroundLocationForPresence()"),
      mainJava.indexOf("private void showBackgroundLocationProminentDisclosure()"),
    );
    expect(maybeBlock).toContain("showBackgroundLocationProminentDisclosure();");
    expect(maybeBlock).not.toContain("requestPermissions(");

    const dialogBlock = mainJava.slice(
      mainJava.indexOf("private void showBackgroundLocationProminentDisclosure()"),
      mainJava.indexOf("public void onRequestPermissionsResult("),
    );
    expect(dialogBlock).toContain("new AlertDialog.Builder(this)");
    expect(dialogBlock).toContain("R.string.presence_bg_disclosure_title");
    expect(dialogBlock).toContain("R.string.presence_bg_disclosure_body");
    expect(dialogBlock).toContain(".setCancelable(false)");
    expect(dialogBlock).toContain("R.string.presence_bg_disclosure_accept");
    expect(dialogBlock).toContain("R.string.presence_bg_disclosure_decline");
    expect(dialogBlock).toContain("setBackgroundLocationDisclosureAccepted");
    expect(dialogBlock).toContain("Manifest.permission.ACCESS_BACKGROUND_LOCATION");
    expect(dialogBlock).toContain("REQ_PRESENCE_BACKGROUND_LOCATION");

    // Dialog dismissed cleanly on destroy + inline notice visible in Companion Settings
    expect(mainJava).toContain("if (bgLocationDisclosureDialog != null) bgLocationDisclosureDialog.dismiss();");
    expect(settingsJava).toContain("R.string.presence_bg_disclosure_inline");
    expect(storeJava).toContain("KEY_BG_LOCATION_DISCLOSURE_ACCEPTED");

    // Verify EN disclosure contains Google Play mandatory phrasing
    const enXml = await readFile(join(ROOT, "phone-app/res/values/strings.xml"), "utf8");
    expect(enXml).toContain("presence_bg_disclosure_title");
    expect(enXml).toContain("even when the app is closed or not in use");
    expect(enXml).toContain("Home/Away presence");
    expect(enXml).toContain("never to third parties or for advertising");

    // Verify JA and ZH translations also include all 6 disclosure keys
    for (const locale of ["values-ja", "values-zh"]) {
      const xml = await readFile(join(ROOT, `phone-app/res/${locale}/strings.xml`), "utf8");
      for (const key of [
        "presence_bg_disclosure_title",
        "presence_bg_disclosure_body",
        "presence_bg_disclosure_accept",
        "presence_bg_disclosure_decline",
        "presence_bg_disclosure_inline",
        "presence_bg_disclosure_declined_status",
      ]) {
        expect(xml, `${locale} missing ${key}`).toContain(`name="${key}"`);
      }
    }
  });

  it("wires Play Store AAB verification in CI, release AAB bundling + optional Play upload, and privacy/release docs", async () => {
    const ci = await readFile(join(ROOT, ".github/workflows/ci.yml"), "utf8");
    expect(ci).toContain("bash scripts/build-android.sh --aab");
    expect(ci).toContain("bash scripts/build-wear.sh --aab");
    expect(ci).toContain("tests/googlePlayReadiness.test.ts");

    const release = await readFile(join(ROOT, ".github/workflows/release.yml"), "utf8");
    expect(release).toContain("bash scripts/build-android.sh --release --aab");
    expect(release).toContain("bash scripts/build-wear.sh --release --aab");
    expect(release).toContain("-o -name '*.aab'");
    expect(release).toContain("scripts/publish-google-play.mjs");
    expect(release).toContain("GOOGLE_PLAY_SERVICE_ACCOUNT_JSON");

    // sign-release.ts intentionally skips .aab from desktop runtime-manifest.json
    expect(inferRuntimeArtifactMetadata("astra-navi.aab")).toBeNull();
    expect(inferRuntimeArtifactMetadata("astra-navi-wear.aab")).toBeNull();
    expect(inferRuntimeArtifactMetadata("astra-navi.apk")?.format).toBe("apk");

    const privacyDoc = await readFile(join(ROOT, "docs/PRIVACY_POLICY.md"), "utf8");
    expect(privacyDoc).toContain("app.astranavi.station");
    expect(privacyDoc).toContain("ACCESS_BACKGROUND_LOCATION");
    expect(privacyDoc).toContain("even when the app is closed or not in use");

    const playDoc = await readFile(join(ROOT, "docs/GOOGLE_PLAY_RELEASE.md"), "utf8");
    expect(playDoc).toContain("bundletool validate");
    expect(playDoc).toContain("12 testers");
    expect(playDoc).toContain("14 days");
    expect(playDoc).toContain("GOOGLE_PLAY_SERVICE_ACCOUNT_JSON");
  });

  it("builds valid RS256 JWTs and executes full Google Play Developer API v3 upload/commit flow", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const serviceAccount = {
      client_email: "play-release@astra-navi.iam.gserviceaccount.com",
      private_key: privateKeyPem,
      token_uri: "https://oauth2.googleapis.com/token",
    };

    const creds = parseServiceAccountCredentials(serviceAccount);
    const jwt = buildServiceAccountJwt(creds, 1_798_000_000);
    expect(jwt.split(".")).toHaveLength(3);

    // Reject untrusted token_uri fail-closed
    expect(() =>
      parseServiceAccountCredentials({
        ...serviceAccount,
        token_uri: "https://evil.example/token",
      }),
    ).toThrow(/unexpected OAuth token_uri/i);

    const tmp = await mkdtemp(join(tmpdir(), "astra-play-aab-"));
    try {
      const aabPath = join(tmp, "astra-navi.aab");
      // Minimal valid ZIP magic header (>128 bytes)
      const mockAab = Buffer.concat([
        Buffer.from([0x50, 0x4b, 0x03, 0x04]),
        Buffer.alloc(256, 0x41),
      ]);
      await writeFile(aabPath, mockAab);

      // Dry-run validates AAB + JWT signing without network calls
      const dryRes = await publishAndroidBundle({
        aabPath,
        packageName: "app.astranavi.station",
        track: "internal",
        status: "draft",
        serviceAccount,
        dryRun: true,
        fetchImpl: vi.fn(() => {
          throw new Error("dry-run must not call fetch");
        }),
      });
      expect(dryRes.ok).toBe(true);
      expect(dryRes.dryRun).toBe(true);
      expect(dryRes.aabBytes).toBe(mockAab.length);

      // Full API v3 sequence: OAuth2 -> edits.insert -> bundles.upload -> tracks.update -> edits.commit
      const calls: Array<{ url: string; method: string }> = [];
      const fetchMock = vi.fn(async (url: string, init?: { method?: string }) => {
        calls.push({ url, method: init?.method ?? "GET" });
        if (url === "https://oauth2.googleapis.com/token") {
          return new Response(JSON.stringify({ access_token: "ya29.mock-token" }), { status: 200 });
        }
        if (url.endsWith("/applications/app.astranavi.station/edits")) {
          return new Response(JSON.stringify({ id: "edit-42" }), { status: 200 });
        }
        if (url.includes("/edits/edit-42/bundles?uploadType=media")) {
          return new Response(JSON.stringify({ versionCode: 29966000 }), { status: 200 });
        }
        if (url.endsWith("/edits/edit-42/tracks/internal")) {
          return new Response(JSON.stringify({ track: "internal" }), { status: 200 });
        }
        if (url.endsWith("/edits/edit-42:commit")) {
          return new Response(JSON.stringify({ id: "edit-42" }), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      });

      const res = await publishAndroidBundle({
        aabPath,
        packageName: "app.astranavi.station",
        track: "internal",
        status: "draft",
        releaseName: "v1.0.0-beta.7",
        serviceAccount,
        fetchImpl: fetchMock,
      });

      expect(res.ok).toBe(true);
      expect(res.dryRun).toBe(false);
      expect(res.editId).toBe("edit-42");
      expect(res.versionCode).toBe(29966000);
      expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
        "POST https://oauth2.googleapis.com/token",
        "POST https://androidpublisher.googleapis.com/androidpublisher/v3/applications/app.astranavi.station/edits",
        "POST https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications/app.astranavi.station/edits/edit-42/bundles?uploadType=media",
        "PUT https://androidpublisher.googleapis.com/androidpublisher/v3/applications/app.astranavi.station/edits/edit-42/tracks/internal",
        "POST https://androidpublisher.googleapis.com/androidpublisher/v3/applications/app.astranavi.station/edits/edit-42:commit",
      ]);

      // Non-ZIP file rejected fail-closed
      const badFile = join(tmp, "not-a-bundle.aab");
      await writeFile(badFile, Buffer.alloc(256, 0x00));
      await expect(
        publishAndroidBundle({
          aabPath: badFile,
          serviceAccount,
          dryRun: true,
        }),
      ).rejects.toThrow(/not a valid ZIP\/AAB/i);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
