package app.astranavi.station;

import android.app.Notification;
import android.app.NotificationManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;
import android.util.Log;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Pattern;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;

/**
 * Strictly opt-in Android NotificationListenerService that forwards non-sensitive phone
 * notifications over certificate-pinned LAN TLS to Station's POST /api/phone/notifications.
 *
 * Off by default. Skips own packages, ongoing/foreground/group-summary notifications,
 * authenticator/password-manager packages, and OTP/2FA/secret payloads.
 */
public final class AstraNotificationListenerService extends NotificationListenerService {
    private static final String TAG = "AstraNotifForward";
    private static final int CONNECT_TIMEOUT_MS = 5_000;
    private static final int READ_TIMEOUT_MS = 8_000;
    private static final int MAX_DEDUP = 128;

    private static final Set<String> OWN_PACKAGES =
            Collections.unmodifiableSet(
                    new HashSet<>(
                            Arrays.asList("app.astranavi.station", "app.astranavi.watch")));

    private static final Set<String> DEFAULT_SENSITIVE_PACKAGES =
            Collections.unmodifiableSet(
                    new HashSet<>(
                            Arrays.asList(
                                    "com.google.android.apps.authenticator2",
                                    "com.authy.authy",
                                    "com.x8bit.bitwarden",
                                    "com.onepassword.android",
                                    "com.agilebits.onepassword",
                                    "com.lastpass.lpandroid",
                                    "com.azure.authenticator",
                                    "com.duosecurity.duomobile",
                                    "org.keepassdroid",
                                    "keepass2android.keepass2android",
                                    "com.android.systemui")));

    private static final Pattern OTP_OR_SECRET_PATTERN =
            Pattern.compile(
                    "(?i)(\\b(otp|one[- ]?time\\s+(passcode|password|code)|verification\\s+code|"
                            + "security\\s+code|2fa\\s+code|two[- ]?factor|login\\s+code|"
                            + "sign[- ]?in\\s+code|auth(?:entication)?\\s+code|passcode|"
                            + "sensitive\\s+notification\\s+content\\s+hidden|"
                            + "notification\\s+contents?\\s+hidden)\\b|"
                            + "\\b(sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\\b)");

    private static volatile boolean listenerConnected;

    private final ExecutorService sender =
            Executors.newSingleThreadExecutor(
                    r -> {
                        Thread t = new Thread(r, "astra-notif-forward");
                        t.setDaemon(true);
                        return t;
                    });

    private final Map<String, Long> recentDedup =
            new LinkedHashMap<String, Long>(MAX_DEDUP, 0.75f, true) {
                private static final long serialVersionUID = 1L;

                @Override
                protected boolean removeEldestEntry(Map.Entry<String, Long> eldest) {
                    return size() > MAX_DEDUP;
                }
            };

    static boolean isListenerConnected() {
        return listenerConnected;
    }

    /** Whether the person has let this app read notifications, in Android's own settings. */
    static boolean isAllowed(Context context) {
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        return nm != null
                && nm.isNotificationListenerAccessGranted(
                        new ComponentName(context, AstraNotificationListenerService.class));
    }

    /** Apps that keep passwords and codes: what they say never leaves this phone. */
    static boolean isAlwaysPrivate(String pkg) {
        return DEFAULT_SENSITIVE_PACKAGES.contains(pkg);
    }

    @Override
    public void onListenerConnected() {
        super.onListenerConnected();
        listenerConnected = true;
        Log.i(TAG, "NotificationListener connected (opt-in enabled="
                + CompanionStateStore.isNotifForwardEnabled(this) + ")");
    }

    @Override
    public void onListenerDisconnected() {
        listenerConnected = false;
        super.onListenerDisconnected();
    }

    @Override
    public void onDestroy() {
        listenerConnected = false;
        sender.shutdownNow();
        super.onDestroy();
    }

    @Override
    public void onNotificationPosted(StatusBarNotification sbn) {
        if (sbn == null) return;
        if (!CompanionStateStore.isNotifForwardEnabled(this)) return;

        final String pkg = sbn.getPackageName();
        if (pkg == null || pkg.isEmpty() || OWN_PACKAGES.contains(pkg)) return;

        Notification notif = sbn.getNotification();
        if (notif == null) return;

        // Skip secret-visibility, ongoing, foreground-service, and group-summary notifications
        if (notif.visibility == Notification.VISIBILITY_SECRET) {
            return;
        }
        int flags = notif.flags;
        if ((flags & Notification.FLAG_ONGOING_EVENT) != 0
                || (flags & Notification.FLAG_FOREGROUND_SERVICE) != 0
                || (flags & Notification.FLAG_GROUP_SUMMARY) != 0) {
            return;
        }
        if (Notification.CATEGORY_TRANSPORT.equals(notif.category)
                || Notification.CATEGORY_PROGRESS.equals(notif.category)
                || Notification.CATEGORY_SERVICE.equals(notif.category)) {
            return;
        }

        SharedPreferences prefs = CompanionStateStore.prefs(this);
        if (!isPackageAllowed(pkg, prefs)) return;

        Bundle extras = notif.extras;
        String title = extractCharSeq(extras, Notification.EXTRA_TITLE);
        String text = extractCharSeq(extras, Notification.EXTRA_BIG_TEXT);
        if (text.isEmpty()) text = extractCharSeq(extras, Notification.EXTRA_TEXT);
        if (text.isEmpty()) text = extractCharSeq(extras, Notification.EXTRA_SUB_TEXT);
        if (title.isEmpty() && text.isEmpty()) return;

        // Privacy rule: never forward OTP / 2FA / credential notifications
        if (isSensitiveOtpOrSecret(title, text)) {
            Log.i(TAG, "Skipped sensitive OTP/credential notification from " + pkg);
            return;
        }

        String appLabel = resolveAppLabel(this, pkg);
        String clippedTitle = clip(title, 180);
        String clippedText = clip(text, 600);
        long postTime = sbn.getPostTime() > 0L ? sbn.getPostTime() : System.currentTimeMillis();
        String dedupKey = pkg + "|" + sbn.getId() + "|" + clippedTitle + "|" + clippedText;
        synchronized (recentDedup) {
            Long seenAt = recentDedup.get(dedupKey);
            if (seenAt != null && (postTime - seenAt.longValue()) < 5_000L) {
                return;
            }
            recentDedup.put(dedupKey, Long.valueOf(postTime));
        }

        final String notifId = buildStableId(sbn.getKey(), postTime, clippedTitle, clippedText);
        final String category = mapCategory(notif.category);
        final String priority = mapPriority(notif);

        sender.execute(
                () ->
                        forwardToStation(
                                notifId,
                                appLabel,
                                pkg,
                                clippedTitle,
                                clippedText,
                                postTime,
                                category,
                                priority));
    }

    private void forwardToStation(
            String id,
            String app,
            String packageName,
            String title,
            String text,
            long timestamp,
            String category,
            String priority) {
        SharedPreferences prefs = CompanionStateStore.prefs(this);
        String address = prefs.getString(MainActivity.KEY_ADDRESS, null);
        String fingerprint = prefs.getString(MainActivity.KEY_FINGERPRINT, null);
        String token = TokenVault.getToken(prefs, MainActivity.KEY_ALERT_TOKEN);
        if (address == null || fingerprint == null || token == null || token.isEmpty()) {
            return;
        }
        HttpsURLConnection conn = null;
        try {
            JSONObject body =
                    new JSONObject()
                            .put("id", id)
                            .put("app", app)
                            .put("packageName", packageName)
                            .put("title", title)
                            .put("text", text)
                            .put("timestamp", timestamp)
                            .put("category", category)
                            .put("priority", priority)
                            .put("source", "android");
            byte[] payload = body.toString().getBytes(StandardCharsets.UTF_8);

            conn = PinnedTls.openPinned(address, fingerprint, "/api/phone/notifications");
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
                String deliveryStatus = json.optString("status", "delivered");
                boolean dndActive = json.optBoolean("dndActive", false);
                int unread = json.optInt("unreadCount", 0);
                int queued = json.optInt("queueSize", 0);
                prefs.edit()
                        .putBoolean(CompanionStateStore.KEY_DND_ACTIVE, dndActive)
                        .putInt(CompanionStateStore.KEY_UNREAD_NOTIFS, Math.max(0, unread))
                        .putInt(CompanionStateStore.KEY_QUEUED_NOTIFS, Math.max(0, queued))
                        .putBoolean(CompanionStateStore.KEY_ONLINE, true)
                        .putLong(CompanionStateStore.KEY_UPDATED_AT, System.currentTimeMillis())
                        .apply();
                AstraStatusWidgetProvider.refreshAll(this);
                VoiceWidgetProvider.refreshAll(this);
                Log.i(
                        TAG,
                        "Forwarded notification id="
                                + id
                                + " pkg="
                                + packageName
                                + " -> status="
                                + deliveryStatus
                                + " dnd="
                                + dndActive
                                + " queue="
                                + queued);
            } else {
                Log.w(TAG, "Station rejected notification forward HTTP " + status);
            }
        } catch (Exception err) {
            Log.w(TAG, "Notification forward skipped (Station unreachable): " + err.getMessage());
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    static boolean isPackageAllowed(String pkg, SharedPreferences prefs) {
        if (DEFAULT_SENSITIVE_PACKAGES.contains(pkg)) return false;
        Set<String> deny = parseCsv(prefs.getString(CompanionStateStore.KEY_NOTIF_DENYLIST, ""));
        if (deny.contains(pkg)) return false;
        Set<String> allow = parseCsv(prefs.getString(CompanionStateStore.KEY_NOTIF_ALLOWLIST, ""));
        return allow.isEmpty() || allow.contains(pkg);
    }

    static boolean isSensitiveOtpOrSecret(String title, String text) {
        String combined = (title == null ? "" : title) + "\n" + (text == null ? "" : text);
        return OTP_OR_SECRET_PATTERN.matcher(combined).find();
    }

    static Set<String> parseCsv(String raw) {
        if (raw == null || raw.trim().isEmpty()) return Collections.emptySet();
        Set<String> out = new HashSet<>();
        for (String part : raw.split("[,\\s]+")) {
            String trimmed = part.trim();
            if (!trimmed.isEmpty()) out.add(trimmed);
        }
        return out;
    }

    private static String extractCharSeq(Bundle extras, String key) {
        if (extras == null) return "";
        CharSequence cs = extras.getCharSequence(key);
        return cs == null ? "" : cs.toString().trim();
    }

    private static String resolveAppLabel(Context ctx, String pkg) {
        try {
            PackageManager pm = ctx.getPackageManager();
            ApplicationInfo ai = pm.getApplicationInfo(pkg, 0);
            CharSequence label = pm.getApplicationLabel(ai);
            if (label != null && label.length() > 0) return clip(label.toString(), 64);
        } catch (Exception ignored) {
            // fallback to package name
        }
        return clip(pkg, 64);
    }

    private static String mapCategory(String cat) {
        if (cat == null) return "msg";
        switch (cat) {
            case Notification.CATEGORY_MESSAGE:
                return "msg";
            case Notification.CATEGORY_CALL:
            case Notification.CATEGORY_MISSED_CALL:
                return "call";
            case Notification.CATEGORY_EMAIL:
                return "email";
            case Notification.CATEGORY_SOCIAL:
                return "social";
            case Notification.CATEGORY_ALARM:
                return "alarm";
            case Notification.CATEGORY_REMINDER:
            case Notification.CATEGORY_EVENT:
                return "reminder";
            default:
                return "other";
        }
    }

    @SuppressWarnings("deprecation")
    private static String mapPriority(Notification notif) {
        if (Notification.CATEGORY_CALL.equals(notif.category)
                || Notification.CATEGORY_ALARM.equals(notif.category)) {
            return "urgent";
        }
        int p = notif.priority;
        if (p >= Notification.PRIORITY_MAX) return "urgent";
        if (p >= Notification.PRIORITY_HIGH) return "high";
        if (p <= Notification.PRIORITY_LOW) return "low";
        return "default";
    }

    private static String buildStableId(String key, long postTime, String title, String text) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            md.update((key + "|" + postTime + "|" + title + "|" + text).getBytes(StandardCharsets.UTF_8));
            byte[] dig = md.digest();
            StringBuilder hex = new StringBuilder(24);
            for (int i = 0; i < 12; i++) {
                hex.append(String.format(Locale.ROOT, "%02x", dig[i] & 0xFF));
            }
            return "and-" + hex;
        } catch (Exception err) {
            return "and-" + Long.toHexString(postTime);
        }
    }

    private static String clip(String raw, int max) {
        if (raw == null) return "";
        String t = raw.trim();
        return t.length() > max ? t.substring(0, max) : t;
    }
}
