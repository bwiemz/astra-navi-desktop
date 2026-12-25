package app.astranavi.station;

import android.Manifest;
import android.app.KeyguardManager;
import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothProfile;
import android.content.ComponentName;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.TransportInfo;
import android.net.wifi.WifiInfo;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.util.Log;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;

/**
 * Monitors opt-in Home/Away presence using Wi-Fi SSID/BSSID-hash and paired/connected
 * Home PC Bluetooth device identifiers, debounces transitions, and posts signed transitions
 * to Station's POST /api/phone/presence over certificate-pinned TLS.
 *
 * Implemented as a JobService (zero FOREGROUND_SERVICE usage) in compliance with Android 15 limits.
 */
public final class PresenceMonitorService extends JobService {
    private static final String TAG = "AstraPresence";
    static final int JOB_ID = 47831;
    static final int JOB_ID_NOW = 47832;
    private static final long PERIODIC_INTERVAL_MS = 15L * 60L * 1000L;
    private static final int CONNECT_TIMEOUT_MS = 5_000;
    private static final int READ_TIMEOUT_MS = 8_000;

    private static final Set<String> CONNECTED_BT_NAMES = ConcurrentHashMap.newKeySet();
    private static final Set<String> CONNECTED_BT_HASHES = ConcurrentHashMap.newKeySet();

    private volatile Thread worker;
    private volatile HttpsURLConnection activeConnection;

    static void schedule(Context context) {
        JobScheduler scheduler = context.getSystemService(JobScheduler.class);
        if (scheduler == null) return;
        JobInfo job =
                new JobInfo.Builder(JOB_ID, new ComponentName(context, PresenceMonitorService.class))
                        .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                        .setPeriodic(PERIODIC_INTERVAL_MS)
                        .setPersisted(false)
                        .build();
        scheduler.schedule(job);
    }

    static void checkNow(Context context) {
        JobScheduler scheduler = context.getSystemService(JobScheduler.class);
        if (scheduler == null) return;
        JobInfo job =
                new JobInfo.Builder(
                                JOB_ID_NOW,
                                new ComponentName(context, PresenceMonitorService.class))
                        .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                        .setMinimumLatency(250L)
                        .setOverrideDeadline(5_000L)
                        .setPersisted(false)
                        .build();
        scheduler.schedule(job);
    }

    static void cancel(Context context) {
        JobScheduler scheduler = context.getSystemService(JobScheduler.class);
        if (scheduler == null) return;
        scheduler.cancel(JOB_ID);
        scheduler.cancel(JOB_ID_NOW);
    }

    static void noteBluetoothAcl(String name, String address, boolean connected) {
        String cleanName = name == null ? "" : name.trim().toLowerCase(Locale.ROOT);
        String macHash = address == null || address.isEmpty() ? "" : sha256Hex(address.toUpperCase(Locale.ROOT));
        if (connected) {
            if (!cleanName.isEmpty()) CONNECTED_BT_NAMES.add(cleanName);
            if (!macHash.isEmpty()) CONNECTED_BT_HASHES.add(macHash);
        } else {
            if (!cleanName.isEmpty()) CONNECTED_BT_NAMES.remove(cleanName);
            if (!macHash.isEmpty()) CONNECTED_BT_HASHES.remove(macHash);
        }
    }

    static void evaluateAsync(final Context context, final boolean immediate) {
        final Context appCtx = context.getApplicationContext();
        Thread t =
                new Thread(
                        () -> evaluateAndReport(appCtx, immediate, null),
                        "astra-presence-eval");
        t.setDaemon(true);
        t.start();
    }

    @Override
    public boolean onStartJob(final JobParameters params) {
        if (!CompanionStateStore.isPresenceEnabled(this)) {
            return false;
        }
        Thread t =
                new Thread(
                        () -> {
                            try {
                                evaluateAndReport(this, false, conn -> activeConnection = conn);
                            } finally {
                                activeConnection = null;
                                worker = null;
                                jobFinished(params, false);
                            }
                        },
                        "astra-presence-job");
        worker = t;
        t.setDaemon(true);
        t.start();
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        Thread t = worker;
        worker = null;
        if (t != null) t.interrupt();
        final HttpsURLConnection conn = activeConnection;
        activeConnection = null;
        if (conn != null) {
            Thread closer = new Thread(conn::disconnect, "astra-presence-close");
            closer.setDaemon(true);
            closer.start();
        }
        return false;
    }

    private interface ConnTracker {
        void set(HttpsURLConnection conn);
    }

    private static final class Observation {
        final String state; // "home" or "away"
        final String source; // "wifi", "bluetooth", "combined"
        final String bssidHash;

        Observation(String state, String source, String bssidHash) {
            this.state = state;
            this.source = source;
            this.bssidHash = bssidHash;
        }
    }

    static void evaluateAndReport(Context context, boolean forceImmediate, ConnTracker tracker) {
        SharedPreferences prefs = CompanionStateStore.prefs(context);
        if (!prefs.getBoolean(CompanionStateStore.KEY_PRESENCE_ENABLED, false)) return;

        String address = prefs.getString(MainActivity.KEY_ADDRESS, null);
        String fingerprint = prefs.getString(MainActivity.KEY_FINGERPRINT, null);
        String token = TokenVault.getToken(prefs, MainActivity.KEY_ALERT_TOKEN);
        if (address == null || fingerprint == null || token == null || token.isEmpty()) return;

        String homeSsid = prefs.getString(CompanionStateStore.KEY_PRESENCE_HOME_SSID, "").trim();
        String homeBssidHash =
                prefs.getString(CompanionStateStore.KEY_PRESENCE_HOME_BSSID_HASH, "")
                        .trim()
                        .toLowerCase(Locale.ROOT);
        String homeBt =
                prefs.getString(CompanionStateStore.KEY_PRESENCE_HOME_BT, "")
                        .trim()
                        .toLowerCase(Locale.ROOT);
        if (homeSsid.isEmpty() && homeBssidHash.isEmpty() && homeBt.isEmpty()) {
            return;
        }

        Observation obs = observe(context, homeSsid, homeBssidHash, homeBt);
        if (obs == null) {
            prefs.edit()
                    .remove(CompanionStateStore.KEY_PRESENCE_PENDING_STATE)
                    .remove(CompanionStateStore.KEY_PRESENCE_PENDING_SINCE)
                    .apply();
            Log.w(
                    TAG,
                    "Skipping presence report: Wi-Fi connected or sensor active but unreadable (check background location / Bluetooth permissions).");
            return;
        }
        long now = System.currentTimeMillis();
        long debounceMs =
                forceImmediate
                        ? 0L
                        : Math.max(
                                0L,
                                prefs.getLong(
                                        CompanionStateStore.KEY_PRESENCE_DEBOUNCE_MS,
                                        CompanionStateStore.DEFAULT_PRESENCE_DEBOUNCE_MS));
        String lastPosted = prefs.getString(CompanionStateStore.KEY_PRESENCE_LAST_POSTED, "");
        String pendingState = prefs.getString(CompanionStateStore.KEY_PRESENCE_PENDING_STATE, "");
        long pendingSince = prefs.getLong(CompanionStateStore.KEY_PRESENCE_PENDING_SINCE, 0L);

        if (obs.state.equals(lastPosted) && !forceImmediate) {
            prefs.edit()
                    .remove(CompanionStateStore.KEY_PRESENCE_PENDING_STATE)
                    .remove(CompanionStateStore.KEY_PRESENCE_PENDING_SINCE)
                    .apply();
            if ("home".equals(obs.state) && OfflineTurnQueue.pendingCount(context) > 0) {
                OfflineSyncManager.SyncOutcome syncOutcome =
                        OfflineSyncManager.syncNowBlocking(context);
                CompanionStateStore.refreshOfflineCache(context);
                if (syncOutcome.ok && syncOutcome.syncedCount > 0) {
                    prefs.edit()
                            .putBoolean(CompanionStateStore.KEY_ONLINE, true)
                            .putLong(
                                    CompanionStateStore.KEY_UPDATED_AT, System.currentTimeMillis())
                            .apply();
                    AstraStatusWidgetProvider.refreshAll(context);
                    VoiceWidgetProvider.refreshAll(context);
                }
            }
            return;
        }

        if (debounceMs > 0L) {
            if (!obs.state.equals(pendingState)) {
                prefs.edit()
                        .putString(CompanionStateStore.KEY_PRESENCE_PENDING_STATE, obs.state)
                        .putLong(CompanionStateStore.KEY_PRESENCE_PENDING_SINCE, now)
                        .apply();
                Log.i(TAG, "Debouncing presence transition -> " + obs.state + " (" + debounceMs + "ms)");
                return;
            }
            if ((now - pendingSince) < debounceMs) {
                return;
            }
        }

        String deviceName =
                ((Build.MANUFACTURER == null ? "Android" : Build.MANUFACTURER)
                                + " "
                                + (Build.MODEL == null ? "Phone" : Build.MODEL))
                        .trim();
        if (deviceName.length() > 60) deviceName = deviceName.substring(0, 60);
        HttpsURLConnection conn = null;
        try {
            JSONObject body =
                    new JSONObject()
                            .put("state", obs.state)
                            .put("source", obs.source)
                            .put("deviceName", deviceName)
                            .put("timestamp", now)
                            .put("immediate", forceImmediate);
            if (obs.bssidHash != null && !obs.bssidHash.isEmpty()) {
                body.put("bssidHash", obs.bssidHash);
            }
            byte[] payload = body.toString().getBytes(StandardCharsets.UTF_8);

            conn = PinnedTls.openPinned(address, fingerprint, "/api/phone/presence");
            if (tracker != null) tracker.set(conn);
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("Accept", "application/json");
            conn.setFixedLengthStreamingMode(payload.length);
            try (OutputStream out = conn.getOutputStream()) {
                out.write(payload);
            }
            int status = conn.getResponseCode();
            if (status >= 200 && status < 300) {
                StringBuilder resp = new StringBuilder();
                try (BufferedReader br =
                        new BufferedReader(
                                new InputStreamReader(
                                        conn.getInputStream(), StandardCharsets.UTF_8))) {
                    char[] buf = new char[1024];
                    int n;
                    while ((n = br.read(buf)) != -1 && resp.length() < 16_000) {
                        resp.append(buf, 0, n);
                    }
                }
                JSONObject json = new JSONObject(resp.toString());
                String acceptedState = json.optString("state", obs.state);
                String action = json.optString("action", "none");
                prefs.edit()
                        .putString(CompanionStateStore.KEY_PRESENCE_LAST_POSTED, acceptedState)
                        .putString(CompanionStateStore.KEY_PRESENCE_STATE, acceptedState)
                        .remove(CompanionStateStore.KEY_PRESENCE_PENDING_STATE)
                        .remove(CompanionStateStore.KEY_PRESENCE_PENDING_SINCE)
                        .putBoolean(CompanionStateStore.KEY_ONLINE, true)
                        .putLong(CompanionStateStore.KEY_UPDATED_AT, System.currentTimeMillis())
                        .apply();
                if (OfflineTurnQueue.pendingCount(context) > 0) {
                    OfflineSyncManager.SyncOutcome syncOutcome =
                            OfflineSyncManager.syncNowBlocking(context);
                    Log.i(
                            TAG,
                            "Presence reconnect offline sync ok="
                                    + syncOutcome.ok
                                    + " synced="
                                    + syncOutcome.syncedCount
                                    + " remaining="
                                    + syncOutcome.remainingCount);
                }
                CompanionStateStore.refreshOfflineCache(context);
                AstraStatusWidgetProvider.refreshAll(context);
                VoiceWidgetProvider.refreshAll(context);
                postContinuityPresenceHeartbeat(
                        context,
                        address,
                        fingerprint,
                        token,
                        "home".equals(acceptedState),
                        isDeviceUnlocked(context),
                        deviceName);
                Log.i(
                        TAG,
                        "Presence reported: state="
                                + acceptedState
                                + " source="
                                + obs.source
                                + " action="
                                + action);
            } else {
                Log.w(TAG, "Station rejected presence report HTTP " + status);
            }
        } catch (Exception err) {
            Log.w(TAG, "Presence report skipped (Station unreachable): " + err.getMessage());
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static Observation observe(
            Context context, String homeSsid, String homeBssidHash, String homeBt) {
        boolean checkWifi = !homeSsid.isEmpty() || !homeBssidHash.isEmpty();
        boolean checkBt = !homeBt.isEmpty();

        boolean wifiHome = false;
        boolean wifiConnected = false;
        boolean wifiUnreadable = false;
        String currentBssidHash = null;
        if (checkWifi) {
            WifiSnapshot wifi = readWifi(context);
            wifiConnected = wifi.connected;
            wifiUnreadable = wifi.unreadable;
            if (wifi.connected) {
                currentBssidHash = wifi.bssidHash;
                boolean ssidMatch = !homeSsid.isEmpty() && homeSsid.equalsIgnoreCase(wifi.ssid);
                boolean bssidMatch =
                        !homeBssidHash.isEmpty()
                                && wifi.bssidHash != null
                                && homeBssidHash.equalsIgnoreCase(wifi.bssidHash);
                wifiHome = ssidMatch || bssidMatch;
            }
        }

        boolean btPermissionMissing =
                checkBt
                        && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                        && context.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT)
                                != PackageManager.PERMISSION_GRANTED;
        boolean btHome = checkBt && isHomeBluetoothPresent(context, homeBt);

        if (!wifiHome && !btHome) {
            if (checkWifi && wifiConnected && wifiUnreadable) {
                return null;
            }
            if (!checkWifi && checkBt && btPermissionMissing) {
                return null;
            }
        }

        String state = (wifiHome || btHome) ? "home" : "away";
        String source;
        if (checkWifi && checkBt) {
            if (wifiHome && btHome) source = "combined";
            else if (btHome) source = "bluetooth";
            else if (wifiHome) source = "wifi";
            else source = "combined";
        } else if (checkBt) {
            source = "bluetooth";
        } else {
            source = "wifi";
        }
        return new Observation(state, source, currentBssidHash);
    }

    /** The name of the Wi-Fi this phone is on, or empty when there is none or it may not be read. */
    static String currentWifiName(Context context) {
        WifiSnapshot wifi = readWifi(context);
        return wifi.connected ? wifi.ssid : "";
    }

    private static final class WifiSnapshot {
        final boolean connected;
        final String ssid;
        final String bssidHash;
        final boolean unreadable;

        WifiSnapshot(boolean connected, String ssid, String bssidHash, boolean unreadable) {
            this.connected = connected;
            this.ssid = ssid;
            this.bssidHash = bssidHash;
            this.unreadable = unreadable;
        }
    }

    @SuppressWarnings("deprecation")
    private static WifiSnapshot readWifi(Context context) {
        try {
            ConnectivityManager cm = context.getSystemService(ConnectivityManager.class);
            if (cm == null) return new WifiSnapshot(false, "", null, false);
            Network active = cm.getActiveNetwork();
            if (active == null) return new WifiSnapshot(false, "", null, false);
            NetworkCapabilities caps = cm.getNetworkCapabilities(active);
            if (caps == null || !caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) {
                return new WifiSnapshot(false, "", null, false);
            }
            WifiInfo info = null;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                TransportInfo ti = caps.getTransportInfo();
                if (ti instanceof WifiInfo) info = (WifiInfo) ti;
            }
            String ssid = info == null ? "" : unquoteSsid(info.getSSID());
            String rawBssid = info == null ? null : info.getBSSID();
            if (ssid.isEmpty() || rawBssid == null || "02:00:00:00:00:00".equals(rawBssid)) {
                WifiManager wm =
                        (WifiManager)
                                context.getApplicationContext()
                                        .getSystemService(Context.WIFI_SERVICE);
                WifiInfo fallback = wm == null ? null : wm.getConnectionInfo();
                if (fallback != null) {
                    String fbSsid = unquoteSsid(fallback.getSSID());
                    if (!fbSsid.isEmpty()) ssid = fbSsid;
                    String fbBssid = fallback.getBSSID();
                    if (fbBssid != null
                            && !fbBssid.isEmpty()
                            && !"02:00:00:00:00:00".equals(fbBssid)) {
                        rawBssid = fbBssid;
                    }
                }
            }
            String bssidHash =
                    (rawBssid != null
                                    && !rawBssid.isEmpty()
                                    && !"02:00:00:00:00:00".equals(rawBssid))
                            ? sha256Hex(rawBssid.toUpperCase(Locale.ROOT))
                            : null;
            boolean unreadable = ssid.isEmpty() && bssidHash == null;
            return new WifiSnapshot(true, ssid, bssidHash, unreadable);
        } catch (RuntimeException err) {
            return new WifiSnapshot(false, "", null, false);
        }
    }

    private static boolean isHomeBluetoothPresent(Context context, String targetLower) {
        if (CONNECTED_BT_NAMES.contains(targetLower) || CONNECTED_BT_HASHES.contains(targetLower)) {
            return true;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                && context.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT)
                        != PackageManager.PERMISSION_GRANTED) {
            return false;
        }
        try {
            BluetoothManager bm = context.getSystemService(BluetoothManager.class);
            if (bm == null) return false;
            BluetoothAdapter adapter = bm.getAdapter();
            if (adapter == null || !adapter.isEnabled()) return false;
            Set<BluetoothDevice> active = new HashSet<>();
            try {
                List<BluetoothDevice> gatt = bm.getConnectedDevices(BluetoothProfile.GATT);
                if (gatt != null) active.addAll(gatt);
            } catch (Exception ignored) {
                // ignore profile query failure
            }
            for (BluetoothDevice dev : active) {
                if (matchesBluetoothTarget(dev, targetLower)) return true;
            }
            return false;
        } catch (RuntimeException err) {
            return false;
        }
    }

    private static boolean matchesBluetoothTarget(BluetoothDevice dev, String targetLower) {
        if (dev == null) return false;
        try {
            String name = dev.getName();
            if (name != null && name.trim().toLowerCase(Locale.ROOT).equals(targetLower)) {
                return true;
            }
            String addr = dev.getAddress();
            if (addr != null && sha256Hex(addr.toUpperCase(Locale.ROOT)).equals(targetLower)) {
                return true;
            }
        } catch (SecurityException ignored) {
            return false;
        }
        return false;
    }

    private static String unquoteSsid(String raw) {
        if (raw == null) return "";
        String t = raw.trim();
        if ("<unknown ssid>".equalsIgnoreCase(t)) return "";
        if (t.length() >= 2 && t.startsWith("\"") && t.endsWith("\"")) {
            return t.substring(1, t.length() - 1);
        }
        return t;
    }

    static String sha256Hex(String input) {
        try {
            byte[] dig =
                    MessageDigest.getInstance("SHA-256")
                            .digest(input.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(64);
            for (byte b : dig) sb.append(String.format(Locale.ROOT, "%02x", b & 0xFF));
            return sb.toString();
        } catch (Exception err) {
            return "";
        }
    }

    private static boolean isDeviceUnlocked(Context context) {
        try {
            KeyguardManager km = context.getSystemService(KeyguardManager.class);
            return km == null || !km.isKeyguardLocked();
        } catch (RuntimeException ignored) {
            return false;
        }
    }

    private static void postContinuityPresenceHeartbeat(
            Context context,
            String address,
            String fingerprint,
            String token,
            boolean active,
            boolean unlocked,
            String deviceName) {
        if (context == null || address == null || fingerprint == null || token == null || token.isEmpty()) {
            return;
        }
        HttpsURLConnection conn = null;
        try {
            byte[] payload =
                    new JSONObject()
                            .put("endpoint", "phone")
                            .put("active", active)
                            .put("unlocked", unlocked)
                            .put("deviceName", deviceName)
                            .toString()
                            .getBytes(StandardCharsets.UTF_8);
            conn = PinnedTls.openPinned(address, fingerprint, "/api/continuity/presence");
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("Accept", "application/json");
            conn.setFixedLengthStreamingMode(payload.length);
            try (OutputStream out = conn.getOutputStream()) {
                out.write(payload);
            }
            conn.getResponseCode();
        } catch (Exception ignored) {
            // Best-effort 4-device lease heartbeat; never fails Home/Away presence job.
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    static Set<String> connectedBluetoothNamesSnapshot() {
        return Collections.unmodifiableSet(new HashSet<>(CONNECTED_BT_NAMES));
    }
}
