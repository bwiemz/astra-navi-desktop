package app.astranavi.station;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.util.Log;
import android.widget.Toast;
import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.regex.Pattern;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;

/**
 * Handles the "Allow once" and "Don't allow" buttons of a notification over certificate-pinned LAN/Mesh
 * TLS via POST /approve.
 *
 * Security & R-5 step-up behavior:
 * - On 2xx: cancels notification, records decision, refreshes widgets.
 * - On 401 (including { need: "fresh-biometric" } when session freshAuthAt > 5m): keeps original
 *   notification intact, clears stale session_token & fresh_auth_at, and posts a tap-to-verify
 *   biometric notification (Android 15 safe from background receiver) that opens MainActivity to
 *   run BiometricPrompt -> POST /unlock -> retry POST /approve cleanly!
 * - On 403 { error: "pc-only-approval" }: NEVER bypasses; marks approval pcOnly in store, refreshes
 *   widgets and posts a notice that this one is answered at the PC.
 */
public final class ApprovalActionReceiver extends BroadcastReceiver {
    private static final String TAG = "AstraApproval";
    static final String ACTION_RESPOND = "app.astranavi.station.APPROVAL_RESPOND";
    static final String ACTION_DISMISS_SYNC = "app.astranavi.station.CONTINUITY_DISMISS";
    static final String EXTRA_APPROVAL_ID = "approval_id";
    static final String EXTRA_PROPOSAL_ID = "proposal_id";
    static final String EXTRA_IS_RECOVERY = "is_recovery";
    static final String EXTRA_ALLOW = "allow";
    static final String EXTRA_NOTIFY_ID = "notify_id";
    static final String EXTRA_APPROVAL_TOKEN_JSON = "approval_token_json";
    static final String EXTRA_DISMISS_NOTIFICATION_ID = "dismiss_notification_id";
    static final String EXTRA_STEP_UP_NONCE = "step_up_nonce";
    static final String KEY_PENDING_STEP_UP_NONCE = "pending_step_up_nonce";
    static final String KEY_PENDING_STEP_UP_APPROVAL_ID = "pending_step_up_approval_id";
    static final String KEY_PENDING_STEP_UP_IS_RECOVERY = "pending_step_up_is_recovery";
    static final String KEY_PENDING_STEP_UP_ALLOW = "pending_step_up_allow";
    static final String KEY_PENDING_STEP_UP_EXPIRES_AT = "pending_step_up_expires_at";
    static final long STEP_UP_NONCE_TTL_MS = 5L * 60L * 1000L;
    static final int STEP_UP_NOTIFY_ID = 47891;
    static final int PC_ONLY_NOTIFY_ID = 47892;
    private static final Pattern APPROVAL_ID = Pattern.compile("^[A-Za-z0-9_-]{16,40}$");
    static final Pattern PROPOSAL_ID = Pattern.compile("^[A-Za-z0-9_:-]{6,80}$");
    private static final SecureRandom SECURE_RANDOM = new SecureRandom();

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null) return;
        final String action = intent.getAction();
        if (ACTION_DISMISS_SYNC.equals(action)) {
            handleContinuityDismissSync(context, intent);
            return;
        }
        if (!ACTION_RESPOND.equals(action)) return;
        final String proposalIdExtra = intent.getStringExtra(EXTRA_PROPOSAL_ID);
        final boolean isRecovery =
                intent.getBooleanExtra(EXTRA_IS_RECOVERY, false)
                        || (proposalIdExtra != null && !proposalIdExtra.trim().isEmpty());
        final String targetId =
                isRecovery
                        ? (proposalIdExtra != null
                                ? proposalIdExtra.trim()
                                : intent.getStringExtra(EXTRA_APPROVAL_ID))
                        : intent.getStringExtra(EXTRA_APPROVAL_ID);
        if (targetId == null) return;
        if (isRecovery) {
            if (!PROPOSAL_ID.matcher(targetId).matches()) return;
        } else {
            if (!APPROVAL_ID.matcher(targetId).matches()) return;
        }
        if (!intent.hasExtra(EXTRA_ALLOW)) return;
        final boolean allow = intent.getBooleanExtra(EXTRA_ALLOW, false);
        // Before Android 12 a button works on a locked phone too: whoever holds it must not say yes.
        if (allow && Notices.isLocked(context)) {
            showToast(context, R.string.approval_toast_unlock_first);
            return;
        }
        final int notifyId = intent.getIntExtra(EXTRA_NOTIFY_ID, 0);
        final String approvalTokenRaw = intent.getStringExtra(EXTRA_APPROVAL_TOKEN_JSON);

        final NotificationManager nm = context.getSystemService(NotificationManager.class);
        final SharedPreferences prefs =
                context.getSharedPreferences(MainActivity.PREFS, Context.MODE_PRIVATE);
        final String address = prefs.getString(MainActivity.KEY_ADDRESS, null);
        final String fingerprint = prefs.getString(MainActivity.KEY_FINGERPRINT, null);
        final String token = TokenVault.getToken(prefs, MainActivity.KEY_ALERT_TOKEN);
        final String sessionToken = TokenVault.getToken(prefs, MainActivity.KEY_SESSION_TOKEN);
        if (address == null || fingerprint == null || token == null || token.isEmpty()) {
            return;
        }

        final PendingResult pending = goAsync();
        Thread worker =
                new Thread(
                        () -> {
                            HttpsURLConnection conn = null;
                            try {
                                JSONObject parsedApprovalToken = parseApprovalTokenObject(approvalTokenRaw);
                                if (isRecovery) {
                                    conn = PinnedTls.openPinned(address, fingerprint, "/api/mission/inbox/act");
                                } else if (parsedApprovalToken != null) {
                                    conn = PinnedTls.openPinned(address, fingerprint, "/api/continuity/approve");
                                } else {
                                    conn = PinnedTls.openPinned(address, fingerprint, "/approve");
                                }
                                conn.setRequestMethod("POST");
                                conn.setDoOutput(true);
                                conn.setRequestProperty("Authorization", "Bearer " + token);
                                if (sessionToken != null
                                        && sessionToken.matches("^[A-Za-z0-9_-]{40,50}$")) {
                                    conn.setRequestProperty("X-Session", sessionToken);
                                }
                                conn.setRequestProperty("Content-Type", "application/json");
                                conn.setRequestProperty("Accept", "application/json");
                                // Signed-in session + optional cryptographic CrossDeviceApprovalToken.
                                JSONObject bodyJson =
                                        isRecovery
                                                ? new JSONObject()
                                                        .put("action", "decide_recovery")
                                                        .put("proposalId", targetId)
                                                        .put("allow", allow)
                                                : new JSONObject()
                                                        .put("id", targetId)
                                                        .put("allow", allow);
                                if (!isRecovery && parsedApprovalToken != null) {
                                    bodyJson.put("approvalId", targetId);
                                    bodyJson.put("endpoint", "phone");
                                    bodyJson.put("approvalToken", parsedApprovalToken);
                                }
                                byte[] payload =
                                        bodyJson.toString().getBytes(StandardCharsets.UTF_8);
                                conn.setFixedLengthStreamingMode(payload.length);
                                try (OutputStream out = conn.getOutputStream()) {
                                    out.write(payload);
                                }
                                int status = conn.getResponseCode();
                                String respBody = readBodySafely(conn, status >= 400);
                                if (status >= 200 && status < 300) {
                                    if (nm != null && notifyId != 0) {
                                        nm.cancel(notifyId);
                                    }
                                    if (nm != null) {
                                        nm.cancel(STEP_UP_NOTIFY_ID);
                                        if (isRecovery) {
                                            nm.cancel(AlertPollerService.RECOVERY_NOTIFY_ID);
                                        }
                                    }
                                    clearPendingStepUp(prefs);
                                    if (isRecovery) {
                                        CompanionStateStore.noteRecoveryAnswered(context, targetId);
                                    } else {
                                        CompanionStateStore.noteApprovalAnswered(context, targetId);
                                    }
                                    AstraStatusWidgetProvider.refreshAll(context);
                                    VoiceWidgetProvider.refreshAll(context);
                                    AlertPollerService.pollNow(context);
                                    showToast(
                                            context,
                                            allow
                                                    ? R.string.approval_toast_approved
                                                    : R.string.approval_toast_declined);
                                } else if (status == 401) {
                                    String need = parseJsonString(respBody, "need");
                                    TokenVault.clearToken(prefs, MainActivity.KEY_SESSION_TOKEN);
                                    prefs.edit()
                                            .remove(MainActivity.KEY_SESSION_TOKEN)
                                            .remove(MainActivity.KEY_FRESH_AUTH_AT)
                                            .apply();
                                    Log.i(
                                            TAG,
                                            (isRecovery ? "Recovery 401 need=" : "Approval 401 need=")
                                                    + (need.isEmpty() ? "sign-in" : need)
                                                    + " id="
                                                    + targetId);
                                    postBiometricStepUpNotification(
                                            context, prefs, nm, targetId, isRecovery, allow, notifyId);
                                    showToast(context, R.string.approval_toast_verify);
                                } else if (status == 404 || status == 409 || status == 410) {
                                    clearPendingStepUp(prefs);
                                    if (nm != null && notifyId != 0) {
                                        nm.cancel(notifyId);
                                    }
                                    if (nm != null) {
                                        nm.cancel(STEP_UP_NOTIFY_ID);
                                        if (isRecovery) {
                                            nm.cancel(AlertPollerService.RECOVERY_NOTIFY_ID);
                                        }
                                    }
                                    if (isRecovery) {
                                        CompanionStateStore.noteRecoveryAnswered(context, targetId);
                                    } else {
                                        CompanionStateStore.noteApprovalAnswered(context, targetId);
                                    }
                                    AstraStatusWidgetProvider.refreshAll(context);
                                    VoiceWidgetProvider.refreshAll(context);
                                    showToast(context, R.string.approval_toast_already_answered);
                                } else if (status == 403) {
                                    String errCode = parseJsonString(respBody, "error");
                                    String structuredCode = parseJsonString(respBody, "code");
                                    String reason = parseJsonString(respBody, "reason");
                                    if ("pc-only-approval".equals(errCode)
                                            || "PC_ONLY_ACTION_REJECTED".equals(structuredCode)) {
                                        Log.w(
                                                TAG,
                                                "PC-only approval blocked remotely id="
                                                        + targetId);
                                        clearPendingStepUp(prefs);
                                        if (nm != null && notifyId != 0) {
                                            nm.cancel(notifyId);
                                        }
                                        if (isRecovery) {
                                            CompanionStateStore.markRecoveryPcOnly(
                                                    context, targetId);
                                        } else {
                                            CompanionStateStore.markApprovalPcOnly(
                                                    context, targetId);
                                        }
                                        AstraStatusWidgetProvider.refreshAll(context);
                                        VoiceWidgetProvider.refreshAll(context);
                                        postPcOnlyNotification(context, nm, reason);
                                    } else {
                                        showToast(context, R.string.approval_toast_unreachable);
                                    }
                                } else {
                                    Log.w(TAG, "Approval action HTTP " + status + " id=" + targetId);
                                    showToast(context, R.string.approval_toast_unreachable);
                                }
                            } catch (Exception err) {
                                // Best-effort when away from LAN; mission remains safely paused.
                                Log.w(
                                        TAG,
                                        "Approval action failed: " + err.getClass().getSimpleName());
                                showToast(context, R.string.approval_toast_unreachable);
                            } finally {
                                if (conn != null) conn.disconnect();
                                pending.finish();
                            }
                        },
                        "astra-approval-action");
        worker.start();
    }

    static void clearPendingStepUp(SharedPreferences prefs) {
        if (prefs == null) return;
        prefs.edit()
                .remove(KEY_PENDING_STEP_UP_NONCE)
                .remove(KEY_PENDING_STEP_UP_APPROVAL_ID)
                .remove(KEY_PENDING_STEP_UP_IS_RECOVERY)
                .remove(KEY_PENDING_STEP_UP_ALLOW)
                .remove(KEY_PENDING_STEP_UP_EXPIRES_AT)
                .commit();
    }

    private static void postBiometricStepUpNotification(
            Context context,
            SharedPreferences prefs,
            NotificationManager nm,
            String targetId,
            boolean isRecovery,
            boolean allow,
            int originalNotifyId) {
        byte[] nonceBytes = new byte[24];
        SECURE_RANDOM.nextBytes(nonceBytes);
        String stepUpNonce =
                Base64.encodeToString(nonceBytes, Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP);
        long expiresAt = System.currentTimeMillis() + STEP_UP_NONCE_TTL_MS;
        prefs.edit()
                .putString(KEY_PENDING_STEP_UP_NONCE, stepUpNonce)
                .putString(KEY_PENDING_STEP_UP_APPROVAL_ID, targetId)
                .putBoolean(KEY_PENDING_STEP_UP_IS_RECOVERY, isRecovery)
                .putBoolean(KEY_PENDING_STEP_UP_ALLOW, allow)
                .putLong(KEY_PENDING_STEP_UP_EXPIRES_AT, expiresAt)
                .commit();

        Intent verifyIntent =
                new Intent(context, MainActivity.class)
                        .setAction(MainActivity.ACTION_BIOMETRIC_STEP_UP)
                        .addFlags(
                                Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP)
                        .putExtra(EXTRA_STEP_UP_NONCE, stepUpNonce)
                        .putExtra(EXTRA_APPROVAL_ID, targetId)
                        .putExtra(EXTRA_IS_RECOVERY, isRecovery)
                        .putExtra(EXTRA_ALLOW, allow)
                        .putExtra(EXTRA_NOTIFY_ID, originalNotifyId);
        if (isRecovery) {
            verifyIntent.putExtra(EXTRA_PROPOSAL_ID, targetId);
        }
        if (nm != null && canPostNotifications(context)) {
            ensureAlertChannel(context, nm);
            PendingIntent pi =
                    PendingIntent.getActivity(
                            context,
                            STEP_UP_NOTIFY_ID,
                            verifyIntent,
                            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            Notification notif =
                    Notices.builder(context, AlertPollerService.CHANNEL_ID)
                            .setContentTitle(
                                    context.getString(R.string.biometric_stepup_notif_title))
                            .setContentText(
                                    context.getString(R.string.biometric_stepup_notif_body))
                            .setStyle(
                                    new Notification.BigTextStyle()
                                            .bigText(
                                                    context.getString(
                                                            R.string.biometric_stepup_notif_body)))
                            .setContentIntent(pi)
                            .setOnlyAlertOnce(false)
                            .setAutoCancel(true)
                            .build();
            // Keep the original approval notification alive until biometric step-up actually
            // delivers the decision (MainActivity cancels originalNotifyId on HTTP 2xx).
            nm.notify(STEP_UP_NOTIFY_ID, notif);
            return;
        }
        try {
            context.startActivity(verifyIntent);
        } catch (Exception ignored) {
            // Android 15 background launch restriction when POST_NOTIFICATIONS is denied.
        }
    }

    private static void postPcOnlyNotification(
            Context context, NotificationManager nm, String serverReason) {
        if (nm == null || !canPostNotifications(context)) return;
        ensureAlertChannel(context, nm);
        String body =
                serverReason != null && !serverReason.isEmpty()
                        ? serverReason
                        : context.getString(R.string.approval_pc_only_body);
        Intent open = new Intent(context, MainActivity.class);
        PendingIntent pi =
                PendingIntent.getActivity(
                        context,
                        PC_ONLY_NOTIFY_ID,
                        open,
                        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification notif =
                Notices.builder(context, AlertPollerService.CHANNEL_ID)
                        .setContentTitle(context.getString(R.string.approval_pc_only_title))
                        .setContentText(body)
                        .setStyle(new Notification.BigTextStyle().bigText(body))
                        .setContentIntent(pi)
                        .setAutoCancel(true)
                        .build();
        nm.notify(PC_ONLY_NOTIFY_ID, notif);
    }

    private static void ensureAlertChannel(Context context, NotificationManager nm) {
        NotificationChannel channel =
                new NotificationChannel(
                        AlertPollerService.CHANNEL_ID,
                        context.getString(R.string.alerts_channel_name),
                        NotificationManager.IMPORTANCE_DEFAULT);
        channel.setDescription(context.getString(R.string.alerts_channel_desc));
        nm.createNotificationChannel(channel);
    }

    private static void showToast(final Context context, final int resId) {
        if (context == null) return;
        final Context appCtx = context.getApplicationContext();
        new Handler(Looper.getMainLooper())
                .post(() -> Toast.makeText(appCtx, resId, Toast.LENGTH_LONG).show());
    }

    private static boolean canPostNotifications(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true;
        return context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                == PackageManager.PERMISSION_GRANTED;
    }

    private static String readBodySafely(HttpsURLConnection conn, boolean errorStream) {
        try {
            InputStream stream = errorStream ? conn.getErrorStream() : conn.getInputStream();
            if (stream == null) return "";
            StringBuilder sb = new StringBuilder();
            try (BufferedReader br =
                    new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
                char[] buf = new char[512];
                int n;
                while ((n = br.read(buf)) != -1 && sb.length() < 8192) {
                    sb.append(buf, 0, n);
                }
            }
            return sb.toString();
        } catch (Exception ignored) {
            return "";
        }
    }

    private void handleContinuityDismissSync(Context context, Intent intent) {
        final String rawId = intent.getStringExtra(EXTRA_DISMISS_NOTIFICATION_ID);
        final String notifId = rawId == null ? "" : rawId.trim();
        final int localNotifyId = intent.getIntExtra(EXTRA_NOTIFY_ID, 0);
        final NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm != null && localNotifyId != 0) {
            nm.cancel(localNotifyId);
        }
        if (notifId.isEmpty() || !PROPOSAL_ID.matcher(notifId).matches()) return;
        final SharedPreferences prefs =
                context.getSharedPreferences(MainActivity.PREFS, Context.MODE_PRIVATE);
        final String address = prefs.getString(MainActivity.KEY_ADDRESS, null);
        final String fingerprint = prefs.getString(MainActivity.KEY_FINGERPRINT, null);
        final String token = TokenVault.getToken(prefs, MainActivity.KEY_ALERT_TOKEN);
        if (address == null || fingerprint == null || token == null || token.isEmpty()) return;

        final PendingResult pending = goAsync();
        Thread worker =
                new Thread(
                        () -> {
                            HttpsURLConnection conn = null;
                            try {
                                byte[] payload =
                                        new JSONObject()
                                                .put("notificationId", notifId)
                                                .put("byEndpoint", "phone")
                                                .toString()
                                                .getBytes(StandardCharsets.UTF_8);
                                conn = PinnedTls.openPinned(address, fingerprint, "/api/continuity/dismiss");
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
                                // Best-effort dismissal sync when offline.
                            } finally {
                                if (conn != null) conn.disconnect();
                                pending.finish();
                            }
                        },
                        "astra-continuity-dismiss");
        worker.start();
    }

    private static JSONObject parseApprovalTokenObject(String rawJson) {
        if (rawJson == null || rawJson.trim().isEmpty()) return null;
        try {
            JSONObject obj = new JSONObject(rawJson.trim());
            if (obj.optString("tokenId", "").trim().isEmpty()
                    || obj.optString("signature", "").trim().isEmpty()) {
                return null;
            }
            return obj;
        } catch (Exception ignored) {
            return null;
        }
    }

    private static String parseJsonString(String raw, String field) {
        if (raw == null || raw.isEmpty()) return "";
        try {
            return new JSONObject(raw).optString(field, "").trim();
        } catch (Exception ignored) {
            return "";
        }
    }
}
