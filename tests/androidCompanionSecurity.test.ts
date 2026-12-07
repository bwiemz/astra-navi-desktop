import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const PHONE_DIR = join(process.cwd(), "phone-app");
const PHONE_JAVA = join(PHONE_DIR, "java", "app", "astranavi", "station");
const WEAR_DIR = join(process.cwd(), "wear-app");
const WEAR_JAVA = join(WEAR_DIR, "java", "app", "astranavi", "watch");

describe("Android Companion & Wear OS Watch Station security and architecture invariants", () => {
  it("registers opt-in NotificationListenerService, PresenceMonitorService, and AstraStatusWidgetProvider securely", async () => {
    const manifest = await readFile(join(PHONE_DIR, "AndroidManifest.xml"), "utf8");
    expect(manifest).toContain('android:allowBackup="false"');
    expect(manifest).toContain('android:usesCleartextTraffic="false"');
    expect(manifest).toContain('android:hardwareAccelerated="true"');
    expect(manifest).not.toContain("FOREGROUND_SERVICE");
    expect(manifest).not.toContain("foregroundServiceType");
    expect(manifest).toMatch(
      /<service[^>]*android:name="\.AstraNotificationListenerService"[^>]*android:permission="android\.permission\.BIND_NOTIFICATION_LISTENER_SERVICE"/s,
    );
    expect(manifest).toMatch(
      /<service[^>]*android:name="\.PresenceMonitorService"[^>]*android:exported="false"[^>]*android:permission="android\.permission\.BIND_JOB_SERVICE"/s,
    );
    expect(manifest).toMatch(
      /<receiver[^>]*android:name="\.PresenceReceiver"[^>]*android:exported="false"/s,
    );
    expect(manifest).toContain('android:name=".AstraStatusWidgetProvider"');
  });

  it("enforces opt-in defaults, OTP/secret filtering, and pinned TLS in phone senses", async () => {
    const store = await readFile(join(PHONE_JAVA, "CompanionStateStore.java"), "utf8");
    expect(store).toContain("getBoolean(KEY_NOTIF_FORWARD_ENABLED, false)");
    expect(store).toContain("getBoolean(KEY_PRESENCE_ENABLED, false)");

    const notif = await readFile(join(PHONE_JAVA, "AstraNotificationListenerService.java"), "utf8");
    expect(notif).toContain("isNotifForwardEnabled");
    expect(notif).toContain("isSensitiveOtpOrSecret");
    expect(notif).toContain("Notification.VISIBILITY_SECRET");
    expect(notif).toContain("sensitive\\\\s+notification\\\\s+content\\\\s+hidden");
    expect(notif).toContain('PinnedTls.openPinned(address, fingerprint, "/api/phone/notifications")');

    const presence = await readFile(join(PHONE_JAVA, "PresenceMonitorService.java"), "utf8");
    expect(presence).toContain("sha256Hex(");
    expect(presence).toContain("deviceName.length() > 60");
    expect(presence).toContain('PinnedTls.openPinned(address, fingerprint, "/api/phone/presence")');

    const pinnedTls = await readFile(join(PHONE_JAVA, "PinnedTls.java"), "utf8");
    expect(pinnedTls).toContain("setInstanceFollowRedirects(false)");
  });

  it("enforces strict WebView origin-pinned media permissions and never auto-submits exported intent prompts", async () => {
    const main = await readFile(join(PHONE_JAVA, "MainActivity.java"), "utf8");
    expect(main).toContain("onPermissionRequest(");
    expect(main).toContain("herPage(page, origin)");
    expect(main).toContain("PermissionRequest.RESOURCE_VIDEO_CAPTURE");
    expect(main).toContain("PermissionRequest.RESOURCE_AUDIO_CAPTURE");
    expect(main).toContain("View.LAYER_TYPE_HARDWARE");
    expect(main).not.toContain("root.post(submitOffline)");
  });

  it("ships real GGUF on-device transformer engine and pinned offline sync bridge", async () => {
    const gguf = await readFile(join(PHONE_JAVA, "llm", "GgufFile.java"), "utf8");
    const transformer = await readFile(join(PHONE_JAVA, "llm", "LlamaTransformer.java"), "utf8");
    const sync = await readFile(join(PHONE_JAVA, "OfflineSyncManager.java"), "utf8");
    expect(gguf).toContain("FileChannel.MapMode.READ_ONLY");
    expect(transformer).toContain("applyRope");
    expect(transformer).toContain("rmsnorm");
    expect(sync).toContain("MAX_BATCH_TURNS = 50");
    expect(sync).toContain('PinnedTls.openPinned(address, fingerprint, "/api/sync/offline-turns")');

    const setupSh = await readFile(join(process.cwd(), "scripts", "setup-android.sh"), "utf8");
    expect(setupSh).toMatch(/offline_model_sum="[0-9a-f]{64}"/);
    expect(setupSh).toContain('fetch_checked "${offline_model_url}"');
  });

  it("builds Wear OS Watch Station with pinned TLS, Tile provider, haptics, and safe intent handling", async () => {
    const manifest = await readFile(join(WEAR_DIR, "AndroidManifest.xml"), "utf8");
    expect(manifest).toContain('package="app.astranavi.watch"');
    expect(manifest).toContain('android:allowBackup="false"');
    expect(manifest).toContain('android:usesCleartextTraffic="false"');
    expect(manifest).toContain("androidx.wear.tiles.action.BIND_TILE_PROVIDER");
    expect(manifest).toContain("android.permission.VIBRATE");
    expect(manifest).toMatch(/<receiver[^>]*android:name="\.WatchActionReceiver"[^>]*android:exported="false"/s);

    const haptics = await readFile(join(WEAR_JAVA, "WatchHaptics.java"), "utf8");
    expect(haptics).toContain("VibrationEffect.createWaveform");

    const client = await readFile(join(WEAR_JAVA, "WatchStationClient.java"), "utf8");
    expect(client).toContain('WatchPinnedTls.openPinned(address, fp, "/api/companion/state")');
    expect(client).toContain('WatchPinnedTls.openPinned(address, fp, "/api/companion/approve")');
    expect(client).toContain('WatchPinnedTls.openPinned(address, fp, "/api/companion/ptt")');

    const watchMain = await readFile(join(WEAR_JAVA, "WatchMainActivity.java"), "utf8");
    expect(watchMain).toContain("AlertDialog.Builder");
    expect(watchMain).toContain(".remove(WatchStationClient.KEY_TOKEN)");
    expect(watchMain).toContain(".remove(WatchStationClient.KEY_SESSION)");

    const watchAction = await readFile(join(WEAR_JAVA, "WatchActionReceiver.java"), "utf8");
    expect(watchAction).not.toContain("+ res.reply");
    expect(watchAction).toContain("replyLen=");

    const watchPinnedTls = await readFile(join(WEAR_JAVA, "WatchPinnedTls.java"), "utf8");
    expect(watchPinnedTls).toContain("setInstanceFollowRedirects(false)");
  });
});
