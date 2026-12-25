package app.astranavi.station;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.util.Log;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Syncs queued offline turns from OfflineTurnQueue to Station's POST /api/sync/offline-turns
 * over certificate-pinned TLS once the desktop PC comes back online.
 */
final class OfflineSyncManager {
    private static final String TAG = "AstraOfflineSync";
    private static final int MAX_BATCH_TURNS = 50;
    private static final AtomicBoolean SYNCING = new AtomicBoolean(false);

    interface Callback {
        void onComplete(boolean ok, int syncedCount, int remainingCount, String detail);
    }

    private OfflineSyncManager() {}

    static void syncNowAsync(final Context context, final Callback callback) {
        final Context appCtx = context.getApplicationContext();
        Thread t =
                new Thread(
                        () -> {
                            SyncOutcome outcome = syncNowBlocking(appCtx);
                            if (callback != null) {
                                callback.onComplete(
                                        outcome.ok,
                                        outcome.syncedCount,
                                        outcome.remainingCount,
                                        outcome.detail);
                            }
                        },
                        "astra-offline-sync");
        t.setDaemon(true);
        t.start();
    }

    static final class SyncOutcome {
        final boolean ok;
        final int syncedCount;
        final int remainingCount;
        final String detail;

        SyncOutcome(boolean ok, int syncedCount, int remainingCount, String detail) {
            this.ok = ok;
            this.syncedCount = syncedCount;
            this.remainingCount = remainingCount;
            this.detail = detail;
        }
    }

    static SyncOutcome syncNowBlocking(Context context) {
        List<OfflineTurnQueue.Turn> pending = OfflineTurnQueue.pending(context);
        if (pending.isEmpty()) {
            return new SyncOutcome(true, 0, 0, "No offline turns pending.");
        }
        if (!SYNCING.compareAndSet(false, true)) {
            return new SyncOutcome(false, 0, pending.size(), "Sync already running.");
        }
        HttpsURLConnection conn = null;
        try {
            SharedPreferences prefs =
                    context.getSharedPreferences(MainActivity.PREFS, Context.MODE_PRIVATE);
            String address = prefs.getString(MainActivity.KEY_ADDRESS, null);
            String fingerprint = prefs.getString(MainActivity.KEY_FINGERPRINT, null);
            String token = TokenVault.getToken(prefs, MainActivity.KEY_ALERT_TOKEN);
            String sessionToken = TokenVault.getToken(prefs, MainActivity.KEY_SESSION_TOKEN);
            // Read only now, and only good if the phone still belongs to the PC they go to.
            pending = OfflineTurnQueue.pending(context);
            if (fingerprint != null
                    && !fingerprint.equals(prefs.getString(MainActivity.KEY_FINGERPRINT, null))) {
                return new SyncOutcome(false, 0, pending.size(), "Paired with another PC meanwhile.");
            }
            if (address == null
                    || fingerprint == null
                    || token == null
                    || token.isEmpty()
                    || sessionToken == null
                    || !sessionToken.matches("^[A-Za-z0-9_-]{40,50}$")) {
                return new SyncOutcome(
                        false, 0, pending.size(), "Waiting for signed-in Station session.");
            }

            String deviceId =
                    ("android-" + (Build.MODEL == null ? "phone" : Build.MODEL))
                            .replaceAll("[^A-Za-z0-9._-]", "-")
                            .toLowerCase(Locale.ROOT);
            int totalMarked = 0;
            for (int offset = 0; offset < pending.size(); offset += MAX_BATCH_TURNS) {
                int end = Math.min(pending.size(), offset + MAX_BATCH_TURNS);
                List<OfflineTurnQueue.Turn> batch = pending.subList(offset, end);
                JSONArray turnsArr = new JSONArray();
                for (OfflineTurnQueue.Turn turn : batch) {
                    turnsArr.put(turn.toSyncPayload());
                }
                JSONObject body =
                        new JSONObject().put("deviceId", deviceId).put("turns", turnsArr);
                byte[] payload = body.toString().getBytes(StandardCharsets.UTF_8);

                conn = PinnedTls.openPinned(address, fingerprint, "/api/sync/offline-turns");
                conn.setConnectTimeout(6_000);
                conn.setReadTimeout(10_000);
                conn.setRequestMethod("POST");
                conn.setDoOutput(true);
                conn.setRequestProperty("Authorization", "Bearer " + token);
                conn.setRequestProperty("X-Session", sessionToken);
                conn.setRequestProperty("Content-Type", "application/json");
                conn.setRequestProperty("Accept", "application/json");
                conn.setFixedLengthStreamingMode(payload.length);
                try (OutputStream out = conn.getOutputStream()) {
                    out.write(payload);
                }

                int status = conn.getResponseCode();
                if (status == 401) {
                    TokenVault.clearToken(prefs, MainActivity.KEY_SESSION_TOKEN);
                    return new SyncOutcome(
                            false,
                            totalMarked,
                            OfflineTurnQueue.pendingCount(context),
                            "Station session expired (401).");
                }
                if (status < 200 || status >= 300) {
                    return new SyncOutcome(
                            false,
                            totalMarked,
                            OfflineTurnQueue.pendingCount(context),
                            "Sync rejected with HTTP " + status + ".");
                }

                StringBuilder resp = new StringBuilder();
                try (BufferedReader br =
                        new BufferedReader(
                                new InputStreamReader(
                                        conn.getInputStream(), StandardCharsets.UTF_8))) {
                    char[] buf = new char[1024];
                    int n;
                    while ((n = br.read(buf)) != -1 && resp.length() < 64_000) {
                        resp.append(buf, 0, n);
                    }
                }
                conn.disconnect();
                conn = null;

                JSONObject json = new JSONObject(resp.toString());
                Set<String> confirmed = new HashSet<>();
                JSONArray syncedIds = json.optJSONArray("syncedTurnIds");
                if (syncedIds != null) {
                    for (int i = 0; i < syncedIds.length(); i++) {
                        String id = syncedIds.optString(i, "").trim();
                        if (!id.isEmpty()) confirmed.add(id);
                    }
                }
                if (confirmed.isEmpty() && json.optBoolean("ok", false)) {
                    int accepted = json.optInt("accepted", 0) + json.optInt("duplicates", 0);
                    if (accepted >= batch.size()) {
                        for (OfflineTurnQueue.Turn turn : batch) confirmed.add(turn.id);
                    }
                }
                totalMarked += OfflineTurnQueue.markSynced(context, confirmed);
            }
            int remaining = OfflineTurnQueue.pendingCount(context);
            CompanionStateStore.refreshOfflineCache(context);
            AstraStatusWidgetProvider.refreshAll(context);
            VoiceWidgetProvider.refreshAll(context);
            Log.i(
                    TAG,
                    "Synced "
                            + totalMarked
                            + " offline turns to Station (remaining="
                            + remaining
                            + ")");
            return new SyncOutcome(
                    true, totalMarked, remaining, "Synced " + totalMarked + " offline turns.");
        } catch (Exception err) {
            return new SyncOutcome(
                    false, 0, OfflineTurnQueue.pendingCount(context), "Offline: " + err.getMessage());
        } finally {
            if (conn != null) conn.disconnect();
            SYNCING.set(false);
        }
    }
}
