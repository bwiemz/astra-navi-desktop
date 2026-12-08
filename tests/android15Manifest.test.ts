import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const PHONE_APP_DIR = join(process.cwd(), "phone-app");
const JAVA_DIR = join(PHONE_APP_DIR, "java", "app", "astranavi", "station");

describe("Android 15 (API 35) companion app manifest and AlertPollerService schedule", () => {
  it("declares ACCESS_NETWORK_STATE and strict security attributes in AndroidManifest.xml", async () => {
    const manifest = await readFile(join(PHONE_APP_DIR, "AndroidManifest.xml"), "utf8");
    // The app is the Station companion, `app.astranavi.station`, as the README names it.
    expect(manifest).toMatch(/<manifest\b[^>]*\bpackage="app\.astranavi\.station"/s);

    // Required on Android 15 (API 35) for JobInfo.Builder.setRequiredNetworkType(NETWORK_TYPE_ANY).
    expect(manifest).toMatch(
      /<uses-permission\s+android:name="android\.permission\.ACCESS_NETWORK_STATE"\s*\/>/,
    );
    expect(manifest).toMatch(
      /<uses-permission\s+android:name="android\.permission\.INTERNET"\s*\/>/,
    );
    expect(manifest).toMatch(
      /<uses-permission\s+android:name="android\.permission\.POST_NOTIFICATIONS"\s*\/>/,
    );
    expect(manifest).toMatch(
      /<uses-permission\s+android:name="android\.permission\.POST_PROMOTED_NOTIFICATIONS"\s*\/>/,
    );

    // Security baseline: no cloud backup, no cleartext traffic, uncompressed 16 KB native libs, non-exported background services/receivers.
    expect(manifest).toContain('android:allowBackup="false"');
    expect(manifest).toContain('android:extractNativeLibs="false"');
    expect(manifest).toContain('android:usesCleartextTraffic="false"');
    expect(manifest).toMatch(
      /<activity[^>]*android:name="\.AstraBubbleActivity"[^>]*android:allowEmbedded="true"[^>]*android:exported="false"[^>]*android:resizeableActivity="true"/s,
    );
    expect(manifest).toMatch(
      /<service[^>]*android:name="\.PhoneWearRelayService"[^>]*android:exported="false"/s,
    );
    expect(manifest).toMatch(
      /<service[^>]*android:name="\.AlertPollerService"[^>]*android:exported="false"[^>]*android:permission="android\.permission\.BIND_JOB_SERVICE"/s,
    );
    expect(manifest).toMatch(
      /<receiver[^>]*android:name="\.ApprovalActionReceiver"[^>]*android:exported="false"/s,
    );
    // Avoids Android 15 foregroundServiceType timeout restrictions by using JobService instead.
    expect(manifest).not.toContain("FOREGROUND_SERVICE");
    expect(manifest).not.toContain("foregroundServiceType");
  });

  it("reschedules AlertPollerService on cold start inside MainActivity.onCreate()", async () => {
    const mainActivity = await readFile(join(JAVA_DIR, "MainActivity.java"), "utf8");

    const onCreateMatch = mainActivity.match(
      /protected\s+void\s+onCreate\s*\(Bundle\s+\w+\)\s*\{([\s\S]*?)\n\s{4}\}/,
    );
    expect(onCreateMatch, "Expected MainActivity.onCreate() method").not.toBeNull();
    const onCreateBody = onCreateMatch?.[1] ?? "";

    expect(onCreateBody).toContain("KEY_ALERT_ENABLED");
    expect(onCreateBody).toContain("KEY_ALERT_TOKEN");
    expect(onCreateBody).toContain("KEY_ADDRESS");
    expect(onCreateBody).toContain("KEY_FINGERPRINT");
    expect(onCreateBody).toContain("AlertPollerService.schedule(this)");
  });

  it("uses JobService with NETWORK_TYPE_ANY, pinned TLS, and socket teardown in AlertPollerService", async () => {
    const poller = await readFile(join(JAVA_DIR, "AlertPollerService.java"), "utf8");

    expect(poller).toContain("extends JobService");
    expect(poller).toContain("JOB_ID = 47821");
    expect(poller).toContain("setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)");
    expect(poller).toContain("PinnedTls.openPinned(");
    expect(poller).toContain("onStopJob(JobParameters");
    expect(poller).toContain("conn::disconnect");
  });

  it("keeps notification on 401 and clears session_token in ApprovalActionReceiver", async () => {
    const receiver = await readFile(join(JAVA_DIR, "ApprovalActionReceiver.java"), "utf8");

    expect(receiver).toContain('PinnedTls.openPinned(address, fingerprint, "/approve")');
    expect(receiver).toContain("if (status >= 200 && status < 300)");
    expect(receiver).toContain("nm.cancel(notifyId)");
    expect(receiver).toContain("status == 401");
    expect(receiver).toContain("remove(MainActivity.KEY_SESSION_TOKEN)");
  });
});
