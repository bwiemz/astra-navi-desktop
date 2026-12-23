package app.astranavi.station;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.drawable.Icon;
import android.net.Uri;
import android.os.Build;
import android.util.Log;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Pattern;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Periodically polls the paired desktop's GET /alerts, GET /api/companion/state, and
 * GET /api/handoff/pending endpoints over pinned TLS so triggered standing orders and PC-lock
 * "Continue with Astra" handoffs notify the user's phone, Home-Screen widgets reflect Astra's
 * live face/status, and queued offline turns sync automatically when the PC returns.
 *
 * Uses Android's JobScheduler (JobService) rather than a foreground service, avoiding
 * Android 15+ foreground-service (dataSync/shortService) timeout restrictions while enforcing
 * strict per-poll HTTP timeouts and immediate socket teardown in onStopJob().
 */
public final class AlertPollerService extends JobService {
    private static final String TAG = "AstraAlertPoller";
    private static final int JOB_ID = 47821;
    private static final int JOB_ID_NOW = 47822;
    static final String CHANNEL_ID = "standing_orders";
    static final String HANDOFF_CHANNEL_ID = "handoff_continuity";
    static final int HANDOFF_NOTIFY_ID = 47890;
    static final int RECOVERY_NOTIFY_ID = 47893;
    private static final Pattern HANDOFF_TICKET_ID = Pattern.compile("^[A-Za-z0-9_-]{8,96}$");
    private static final Pattern RECOVERY_PROPOSAL_ID = Pattern.compile("^[A-Za-z0-9_:-]{6,80}$");
    private static final long POLL_INTERVAL_MS = 15L * 60L * 1000L;
    private static final int CONNECT_TIMEOUT_MS = 5_000;
    private static final int READ_TIMEOUT_MS = 8_000;

    private static final Object POLL_LOCK = new Object();
    private final ConcurrentHashMap<Integer, Thread> workers = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<Integer, HttpsURLConnection> activeConnections =
            new ConcurrentHashMap<>();
    private final ConcurrentHashMap<Integer, AtomicBoolean> cancelledFlags =
            new ConcurrentHashMap<>();

    static void schedule(Context context) {
        JobScheduler scheduler = context.getSystemService(JobScheduler.class);
        if (scheduler == null) return;
        JobInfo job =
                new JobInfo.Builder(JOB_ID, new ComponentName(context, AlertPollerService.class))
                        .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                        .setPeriodic(POLL_INTERVAL_MS)
                        .setPersisted(false)
                        .build();
        scheduler.schedule(job);
    }

    static void pollNow(Context context) {
        JobScheduler scheduler = context.getSystemService(JobScheduler.class);
        if (scheduler == null) return;
        JobInfo job =
                new JobInfo.Builder(JOB_ID_NOW, new ComponentName(context, AlertPollerService.class))
                        .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                        .setMinimumLatency(500L)
                        .setOverrideDeadline(10_000L)
                        .setBackoffCriteria(30_000L, JobInfo.BACKOFF_POLICY_EXPONENTIAL)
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

    @Override
    public boolean onStartJob(final JobParameters params) {
        SharedPreferences prefs = getSharedPreferences(MainActivity.PREFS, MODE_PRIVATE);
        if (!prefs.getBoolean(MainActivity.KEY_ALERT_ENABLED, false)) {
            return false;
        }
        final String address = prefs.getString(MainActivity.KEY_ADDRESS, null);
        final String fingerprint = prefs.getString(MainActivity.KEY_FINGERPRINT, null);
        final String token = TokenVault.getToken(prefs, MainActivity.KEY_ALERT_TOKEN);
        if (address == null || fingerprint == null || token == null || token.isEmpty()) {
            return false;
        }

        final int jobId = params.getJobId();
        final AtomicBoolean cancelled = new AtomicBoolean(false);
        AtomicBoolean previousCancelled = cancelledFlags.put(jobId, cancelled);
        if (previousCancelled != null) {
            previousCancelled.set(true);
        }

        Thread t =
                new Thread(
                        () -> {
                            try {
                                synchronized (POLL_LOCK) {
                                    if (isCancelled(cancelled)) return;
                                    boolean reachable =
                                            fetchAndNotify(
                                                    jobId,
                                                    cancelled,
                                                    prefs,
                                                    address,
                                                    fingerprint,
                                                    token);
                                    if (reachable && !isCancelled(cancelled)) {
                                        fetchCompanionState(
                                                jobId,
                                                cancelled,
                                                prefs,
                                                address,
                                                fingerprint,
                                                token);
                                        if (!isCancelled(cancelled)) {
                                            fetchPendingHandoff(
                                                    jobId,
                                                    cancelled,
                                                    prefs,
                                                    address,
                                                    fingerprint,
                                                    token);
                                        }
                                        if (!isCancelled(cancelled)
                                                && OfflineTurnQueue.pendingCount(this) > 0) {
                                            OfflineSyncManager.syncNowBlocking(this);
                                        }
                                        if (!isCancelled(cancelled)) {
                                            CompanionStateStore.refreshOfflineCache(this);
                                        }
                                    } else if (!reachable
                                            && !isCancelled(cancelled)
                                            && !Thread.currentThread().isInterrupted()) {
                                        CompanionStateStore.markOffline(this);
                                        CompanionStateStore.refreshOfflineCache(this);
                                    }
                                    if (!isCancelled(cancelled)) {
                                        AstraStatusWidgetProvider.refreshAll(this);
                                        VoiceWidgetProvider.refreshAll(this);
                                    }
                                }
                            } finally {
                                workers.remove(jobId, Thread.currentThread());
                                cancelledFlags.remove(jobId, cancelled);
                                if (!cancelled.get()) {
                                    jobFinished(params, false);
                                }
                            }
                        },
                        "astranavi-alert-poll-" + jobId);
        workers.put(jobId, t);
        t.setDaemon(true);
        t.start();
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        int jobId = params.getJobId();
        AtomicBoolean flag = cancelledFlags.remove(jobId);
        if (flag != null) flag.set(true);
        Thread t = workers.remove(jobId);
        if (t != null) t.interrupt();
        final HttpsURLConnection conn = activeConnections.remove(jobId);
        if (conn != null) {
            Thread closer = new Thread(conn::disconnect, "astranavi-alert-close-" + jobId);
            closer.setDaemon(true);
            closer.start();
        }
        return false;
    }

    private static boolean isCancelled(AtomicBoolean cancelled) {
        return cancelled.get() || Thread.currentThread().isInterrupted();
    }

    private boolean fetchAndNotify(
            int jobId,
            AtomicBoolean cancelled,
            SharedPreferences prefs,
            String address,
            String fingerprint,
            String token) {
        String since = prefs.getString(MainActivity.KEY_LAST_ALERT_ID, null);
        String path = since != null && !since.isEmpty() ? "/alerts?since=" + Uri.encode(since) : "/alerts";
        HttpsURLConnection conn = null;
        try {
            if (isCancelled(cancelled)) return false;
            conn = PinnedTls.openPinned(address, fingerprint, path);
            activeConnections.put(jobId, conn);
            if (isCancelled(cancelled)) return false;
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestMethod("GET");
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setRequestProperty("Accept", "application/json");
            int status = conn.getResponseCode();
            if (status == 401) {
                // Unpaired on the PC: stop polling and drop token cleanly.
                TokenVault.clearToken(prefs, MainActivity.KEY_ALERT_TOKEN);
                prefs.edit()
                        .remove(MainActivity.KEY_ALERT_ENABLED)
                        .remove(MainActivity.KEY_LAST_ALERT_ID)
                        .apply();
                cancel(this);
                return false;
            }
            if (status != 200) {
                Log.w(TAG, "fetchAndNotify returned HTTP " + status + " (job=" + jobId + ")");
                return false;
            }

            StringBuilder body = new StringBuilder();
            try (BufferedReader reader =
                    new BufferedReader(
                            new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                char[] buf = new char[2048];
                int read;
                while (!isCancelled(cancelled)
                        && (read = reader.read(buf)) != -1
                        && body.length() < 128_000) {
                    body.append(buf, 0, read);
                }
            }
            if (isCancelled(cancelled)) return true;
            JSONObject json = new JSONObject(body.toString());
            JSONArray alerts = json.optJSONArray("alerts");
            if (alerts == null || alerts.length() == 0) return true;

            boolean seeded = since != null && !since.isEmpty();
            String newestId = since;
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) ensureChannel(nm);

            for (int i = 0; i < alerts.length(); i++) {
                JSONObject entry = alerts.optJSONObject(i);
                if (entry == null) continue;
                String id = entry.optString("id", "");
                if (!id.isEmpty()) newestId = id;
                if (!seeded && i < alerts.length() - 1) {
                    // First baseline sync: only show the most recent existing alert, not a storm.
                    continue;
                }
                if (nm != null && canPostNotifications()) {
                    String title = entry.optString("title", "").trim();
                    if (title.isEmpty()) title = getString(R.string.alerts_fallback_title);
                    String text = entry.optString("body", "").trim();
                    Intent open = new Intent(this, MainActivity.class);
                    PendingIntent pi =
                            PendingIntent.getActivity(
                                    this,
                                    0,
                                    open,
                                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
                    int notifyId = 1000 + ((id.hashCode() & 0x7fffffff) % 100_000_000);
                    Notification.Builder builder =
                            new Notification.Builder(this, CHANNEL_ID)
                                    .setSmallIcon(R.mipmap.ic_launcher)
                                    .setContentTitle(title)
                                    .setContentText(text)
                                    .setStyle(new Notification.BigTextStyle().bigText(text))
                                    .setContentIntent(pi)
                                    .setAutoCancel(true);
                    String proposalId = entry.optString("proposalId", "").trim();
                    String approvalId = entry.optString("approvalId", "").trim();
                    boolean pcOnly =
                            entry.optBoolean("pcOnly", false)
                                    || entry.optBoolean("sensitive", false)
                                    || entry.optBoolean("missionResume", false);
                    if (!proposalId.isEmpty() && RECOVERY_PROPOSAL_ID.matcher(proposalId).matches()) {
                        if (pcOnly) {
                            String pcOnlyNotice = getString(R.string.approval_pc_only_badge);
                            String bodyWithNotice =
                                    text.isEmpty() ? pcOnlyNotice : (text + "\n" + pcOnlyNotice);
                            builder.setContentText(bodyWithNotice)
                                    .setStyle(new Notification.BigTextStyle().bigText(bodyWithNotice));
                        } else {
                            Intent approveIntent =
                                    new Intent(this, ApprovalActionReceiver.class)
                                            .setAction(ApprovalActionReceiver.ACTION_RESPOND)
                                            .putExtra(ApprovalActionReceiver.EXTRA_PROPOSAL_ID, proposalId)
                                            .putExtra(ApprovalActionReceiver.EXTRA_IS_RECOVERY, true)
                                            .putExtra(ApprovalActionReceiver.EXTRA_ALLOW, true)
                                            .putExtra(ApprovalActionReceiver.EXTRA_NOTIFY_ID, notifyId);
                            PendingIntent approvePi =
                                    PendingIntent.getBroadcast(
                                            this,
                                            notifyId * 2,
                                            approveIntent,
                                            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

                            Intent declineIntent =
                                    new Intent(this, ApprovalActionReceiver.class)
                                            .setAction(ApprovalActionReceiver.ACTION_RESPOND)
                                            .putExtra(ApprovalActionReceiver.EXTRA_PROPOSAL_ID, proposalId)
                                            .putExtra(ApprovalActionReceiver.EXTRA_IS_RECOVERY, true)
                                            .putExtra(ApprovalActionReceiver.EXTRA_ALLOW, false)
                                            .putExtra(ApprovalActionReceiver.EXTRA_NOTIFY_ID, notifyId);
                            PendingIntent declinePi =
                                    PendingIntent.getBroadcast(
                                            this,
                                            notifyId * 2 + 1,
                                            declineIntent,
                                            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

                            builder.addAction(
                                    new Notification.Action.Builder(
                                                    Icon.createWithResource(this, R.mipmap.ic_launcher),
                                                    getString(R.string.action_approve),
                                                    approvePi)
                                            .build());
                            builder.addAction(
                                    new Notification.Action.Builder(
                                                    Icon.createWithResource(this, R.mipmap.ic_launcher),
                                                    getString(R.string.action_decline),
                                                    declinePi)
                                            .build());
                        }
                    } else if (!approvalId.isEmpty() && approvalId.matches("^[A-Za-z0-9_-]{16,40}$")) {
                        if (pcOnly) {
                            String pcOnlyNotice = getString(R.string.approval_pc_only_badge);
                            String bodyWithNotice =
                                    text.isEmpty() ? pcOnlyNotice : (text + "\n" + pcOnlyNotice);
                            builder.setContentText(bodyWithNotice)
                                    .setStyle(new Notification.BigTextStyle().bigText(bodyWithNotice));
                        } else {
                            Intent approveIntent =
                                    new Intent(this, ApprovalActionReceiver.class)
                                            .setAction(ApprovalActionReceiver.ACTION_RESPOND)
                                            .putExtra(ApprovalActionReceiver.EXTRA_APPROVAL_ID, approvalId)
                                            .putExtra(ApprovalActionReceiver.EXTRA_ALLOW, true)
                                            .putExtra(ApprovalActionReceiver.EXTRA_NOTIFY_ID, notifyId);
                            PendingIntent approvePi =
                                    PendingIntent.getBroadcast(
                                            this,
                                            notifyId * 2,
                                            approveIntent,
                                            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

                            Intent declineIntent =
                                    new Intent(this, ApprovalActionReceiver.class)
                                            .setAction(ApprovalActionReceiver.ACTION_RESPOND)
                                            .putExtra(ApprovalActionReceiver.EXTRA_APPROVAL_ID, approvalId)
                                            .putExtra(ApprovalActionReceiver.EXTRA_ALLOW, false)
                                            .putExtra(ApprovalActionReceiver.EXTRA_NOTIFY_ID, notifyId);
                            PendingIntent declinePi =
                                    PendingIntent.getBroadcast(
                                            this,
                                            notifyId * 2 + 1,
                                            declineIntent,
                                            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

                            builder.addAction(
                                    new Notification.Action.Builder(
                                                    Icon.createWithResource(this, R.mipmap.ic_launcher),
                                                    getString(R.string.action_approve),
                                                    approvePi)
                                            .build());
                            builder.addAction(
                                    new Notification.Action.Builder(
                                                    Icon.createWithResource(this, R.mipmap.ic_launcher),
                                                    getString(R.string.action_decline),
                                                    declinePi)
                                            .build());
                        }
                    }
                    nm.notify(notifyId, builder.build());
                }
            }
            if (newestId != null && !newestId.isEmpty()) {
                prefs.edit().putString(MainActivity.KEY_LAST_ALERT_ID, newestId).apply();
            }
            return true;
        } catch (Exception err) {
            // Away from LAN/VPN, PC asleep, or job interrupted: wait cleanly until next run.
            if (!isCancelled(cancelled)) {
                Log.w(TAG, "fetchAndNotify failed (job=" + jobId + "): " + err.getClass().getSimpleName());
            }
            return false;
        } finally {
            if (conn != null) {
                activeConnections.remove(jobId, conn);
                conn.disconnect();
            }
        }
    }

    private void fetchCompanionState(
            int jobId,
            AtomicBoolean cancelled,
            SharedPreferences prefs,
            String address,
            String fingerprint,
            String token) {
        HttpsURLConnection conn = null;
        try {
            if (isCancelled(cancelled)) return;
            conn = PinnedTls.openPinned(address, fingerprint, "/api/companion/state");
            activeConnections.put(jobId, conn);
            if (isCancelled(cancelled)) return;
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestMethod("GET");
            conn.setRequestProperty("Authorization", "Bearer " + token);
            String sessionToken = TokenVault.getToken(prefs, MainActivity.KEY_SESSION_TOKEN);
            if (sessionToken != null && sessionToken.matches("^[A-Za-z0-9_-]{40,50}$")) {
                conn.setRequestProperty("X-Session", sessionToken);
            }
            conn.setRequestProperty("Accept", "application/json");
            int status = conn.getResponseCode();
            if (status != 200) {
                Log.w(TAG, "fetchCompanionState returned HTTP " + status + " (job=" + jobId + ")");
                return;
            }

            StringBuilder body = new StringBuilder();
            try (BufferedReader reader =
                    new BufferedReader(
                            new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                char[] buf = new char[2048];
                int read;
                while (!isCancelled(cancelled)
                        && (read = reader.read(buf)) != -1
                        && body.length() < 64_000) {
                    body.append(buf, 0, read);
                }
            }
            if (isCancelled(cancelled)) return;
            JSONObject stateJson = new JSONObject(body.toString());
            stateJson.put("online", true);
            CompanionStateStore.updateFromStationJson(this, stateJson);
            LiveMissionNotificationHelper.syncFromCompanionState(this, stateJson);
            maybeNotifyHybridRecovery(prefs, stateJson);
        } catch (Exception err) {
            // Older Station builds without /api/companion/state keep existing cached state cleanly.
            if (!isCancelled(cancelled)) {
                Log.w(TAG, "fetchCompanionState failed (job=" + jobId + "): " + err.getClass().getSimpleName());
            }
        } finally {
            if (conn != null) {
                activeConnections.remove(jobId, conn);
                conn.disconnect();
            }
        }
    }

    /**
     * Posts a dedicated Android notification when a Phase 2 hybrid mission recovery proposal is
     * pending in GET /api/companion/state (either full recoveryProposals with X-Session or the
     * Bearer-only non-secret pendingRecoverySummary). Omits remote Approve actions for pcOnly
     * proposals and displays "Approve on PC only".
     */
    private void maybeNotifyHybridRecovery(SharedPreferences prefs, JSONObject stateJson) {
        NotificationManager nm = getSystemService(NotificationManager.class);
        JSONObject target = null;
        JSONArray proposals = stateJson.optJSONArray("recoveryProposals");
        if (proposals != null) {
            for (int i = 0; i < proposals.length(); i++) {
                JSONObject cand = proposals.optJSONObject(i);
                if (cand == null) continue;
                String st = cand.optString("status", "pending");
                if (st.isEmpty() || "pending".equals(st)) {
                    target = cand;
                    break;
                }
            }
        }
        if (target == null) {
            target = stateJson.optJSONObject("pendingRecoverySummary");
        }
        int pendingCount = stateJson.optInt("pendingRecoveryCount", target != null ? 1 : 0);
        if (target == null || pendingCount <= 0) {
            if (nm != null) nm.cancel(RECOVERY_NOTIFY_ID);
            prefs.edit().remove(CompanionStateStore.KEY_LAST_RECOVERY_NOTIFIED_ID).apply();
            return;
        }

        String proposalId = target.optString("proposalId", "").trim();
        if (!RECOVERY_PROPOSAL_ID.matcher(proposalId).matches()) return;
        int stepNumber = Math.max(1, target.optInt("stepNumber", 1));
        int attempt = Math.max(1, Math.min(2, target.optInt("recoveryAttempt", 1)));
        int maxAttempts = Math.max(1, Math.min(2, target.optInt("maxAttempts", 2)));
        String failedTitle = target.optString("failedStepTitle", "").trim();
        String proposedTitle = target.optString("proposedStepTitle", "").trim();
        boolean pcOnly =
                target.optBoolean("pcOnly", false) || target.optBoolean("sensitive", false);

        String dedupKey = proposalId + ":" + attempt + ":" + (pcOnly ? "pc" : "remote");
        String alreadyNotified =
                prefs.getString(CompanionStateStore.KEY_LAST_RECOVERY_NOTIFIED_ID, "");
        if (dedupKey.equals(alreadyNotified)) return;
        if (nm == null || !canPostNotifications()) return;
        ensureChannel(nm);

        String notifTitle = getString(R.string.recovery_notif_title, stepNumber, attempt, maxAttempts);
        String detail =
                !proposedTitle.isEmpty()
                        ? proposedTitle
                        : (!failedTitle.isEmpty()
                                ? failedTitle
                                : getString(R.string.recovery_notif_fallback_body));
        String notifBody =
                pcOnly
                        ? (detail + "\n" + getString(R.string.approval_pc_only_badge))
                        : detail;

        Intent openIntent = new Intent(this, MainActivity.class);
        PendingIntent openPi =
                PendingIntent.getActivity(
                        this,
                        RECOVERY_NOTIFY_ID,
                        openIntent,
                        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Notification.Builder builder =
                new Notification.Builder(this, CHANNEL_ID)
                        .setSmallIcon(R.mipmap.ic_launcher)
                        .setContentTitle(notifTitle)
                        .setContentText(notifBody)
                        .setStyle(new Notification.BigTextStyle().bigText(notifBody))
                        .setContentIntent(openPi)
                        .setAutoCancel(true);

        if (!pcOnly) {
            Intent approveIntent =
                    new Intent(this, ApprovalActionReceiver.class)
                            .setAction(ApprovalActionReceiver.ACTION_RESPOND)
                            .putExtra(ApprovalActionReceiver.EXTRA_PROPOSAL_ID, proposalId)
                            .putExtra(ApprovalActionReceiver.EXTRA_IS_RECOVERY, true)
                            .putExtra(ApprovalActionReceiver.EXTRA_ALLOW, true)
                            .putExtra(ApprovalActionReceiver.EXTRA_NOTIFY_ID, RECOVERY_NOTIFY_ID);
            PendingIntent approvePi =
                    PendingIntent.getBroadcast(
                            this,
                            RECOVERY_NOTIFY_ID * 2,
                            approveIntent,
                            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

            Intent denyIntent =
                    new Intent(this, ApprovalActionReceiver.class)
                            .setAction(ApprovalActionReceiver.ACTION_RESPOND)
                            .putExtra(ApprovalActionReceiver.EXTRA_PROPOSAL_ID, proposalId)
                            .putExtra(ApprovalActionReceiver.EXTRA_IS_RECOVERY, true)
                            .putExtra(ApprovalActionReceiver.EXTRA_ALLOW, false)
                            .putExtra(ApprovalActionReceiver.EXTRA_NOTIFY_ID, RECOVERY_NOTIFY_ID);
            PendingIntent denyPi =
                    PendingIntent.getBroadcast(
                            this,
                            RECOVERY_NOTIFY_ID * 2 + 1,
                            denyIntent,
                            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

            builder.addAction(
                    new Notification.Action.Builder(
                                    Icon.createWithResource(this, R.mipmap.ic_launcher),
                                    getString(R.string.action_approve),
                                    approvePi)
                            .build());
            builder.addAction(
                    new Notification.Action.Builder(
                                    Icon.createWithResource(this, R.mipmap.ic_launcher),
                                    getString(R.string.action_decline),
                                    denyPi)
                            .build());
        }

        nm.notify(RECOVERY_NOTIFY_ID, builder.build());
        prefs.edit()
                .putString(CompanionStateStore.KEY_LAST_RECOVERY_NOTIFIED_ID, dedupKey)
                .apply();
        Log.i(
                TAG,
                "Posted hybrid recovery notification proposalId="
                        + proposalId
                        + " step="
                        + stepNumber
                        + " attempt="
                        + attempt
                        + "/"
                        + maxAttempts
                        + " pcOnly="
                        + pcOnly);
    }

    /**
     * Polls GET /api/handoff/pending over pinned TLS (Bearer-only, zero thread prose in background
     * poll). When a PC-lock handoff ticket is pending, posts a dedicated "Continue with Astra"
     * notification deduplicated by ticket ID with a 1-tap Continue PendingIntent.
     */
    private void fetchPendingHandoff(
            int jobId,
            AtomicBoolean cancelled,
            SharedPreferences prefs,
            String address,
            String fingerprint,
            String token) {
        HttpsURLConnection conn = null;
        try {
            if (isCancelled(cancelled)) return;
            conn = PinnedTls.openPinned(address, fingerprint, "/api/handoff/pending");
            activeConnections.put(jobId, conn);
            if (isCancelled(cancelled)) return;
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestMethod("GET");
            // Strictly Bearer-only in background poll (never exports thread prose here).
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setRequestProperty("Accept", "application/json");
            int status = conn.getResponseCode();
            if (status == 403 || status == 404) {
                // Household member (403) or older Station (404): fail closed, zero handoff notif.
                return;
            }
            if (status != 200) return;

            StringBuilder body = new StringBuilder();
            try (BufferedReader reader =
                    new BufferedReader(
                            new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                char[] buf = new char[1024];
                int read;
                while (!isCancelled(cancelled)
                        && (read = reader.read(buf)) != -1
                        && body.length() < 32_000) {
                    body.append(buf, 0, read);
                }
            }
            if (isCancelled(cancelled)) return;
            JSONObject json = new JSONObject(body.toString());
            JSONObject card = json.optJSONObject("pending");
            if (card == null) {
                JSONArray tickets = json.optJSONArray("tickets");
                if (tickets != null && tickets.length() > 0) {
                    card = tickets.optJSONObject(0);
                }
            }
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (card == null) {
                CompanionStateStore.clearPendingHandoff(this);
                if (nm != null) nm.cancel(HANDOFF_NOTIFY_ID);
                return;
            }

            String ticketId = card.optString("id", "").trim();
            if (!HANDOFF_TICKET_ID.matcher(ticketId).matches()) return;
            long expiresAt = card.optLong("expiresAt", 0L);
            if (expiresAt > 0L && expiresAt <= System.currentTimeMillis()) {
                CompanionStateStore.clearPendingHandoff(this);
                if (nm != null) nm.cancel(HANDOFF_NOTIFY_ID);
                return;
            }

            String safeTitle = card.optString("title", "").trim();
            String missionTitle = card.optString("missionTitle", "").trim();
            CompanionStateStore.updatePendingHandoff(
                    this, ticketId, safeTitle, missionTitle, expiresAt);

            // Deduplicate notification by ticket ID so repeated polls never spam the user.
            String alreadyNotifiedId =
                    prefs.getString(CompanionStateStore.KEY_LAST_HANDOFF_NOTIFIED_ID, "");
            if (ticketId.equals(alreadyNotifiedId)) {
                return;
            }
            if (nm == null || !canPostNotifications()) return;
            ensureHandoffChannel(nm);

            String notifText;
            if (!safeTitle.isEmpty() && !missionTitle.isEmpty()) {
                notifText = safeTitle + " · " + missionTitle;
            } else if (!missionTitle.isEmpty()) {
                notifText = missionTitle;
            } else if (!safeTitle.isEmpty()) {
                notifText = safeTitle;
            } else {
                notifText = getString(R.string.handoff_notif_fallback_body);
            }

            Intent claimIntent =
                    new Intent(this, MainActivity.class)
                            .setAction(MainActivity.ACTION_CLAIM_HANDOFF)
                            .putExtra(MainActivity.EXTRA_HANDOFF_TICKET_ID, ticketId)
                            .putExtra(MainActivity.EXTRA_HANDOFF_NOTIFY_ID, HANDOFF_NOTIFY_ID)
                            .addFlags(
                                    Intent.FLAG_ACTIVITY_NEW_TASK
                                            | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            PendingIntent claimPi =
                    PendingIntent.getActivity(
                            this,
                            HANDOFF_NOTIFY_ID,
                            claimIntent,
                            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

            Notification notification =
                    new Notification.Builder(this, HANDOFF_CHANNEL_ID)
                            .setSmallIcon(R.mipmap.ic_launcher)
                            .setContentTitle(getString(R.string.handoff_notif_title))
                            .setContentText(notifText)
                            .setStyle(new Notification.BigTextStyle().bigText(notifText))
                            .setContentIntent(claimPi)
                            .setAutoCancel(true)
                            .addAction(
                                    new Notification.Action.Builder(
                                                    Icon.createWithResource(
                                                            this, R.mipmap.ic_launcher),
                                                    getString(R.string.handoff_action_continue),
                                                    claimPi)
                                            .build())
                            .build();
            nm.notify(HANDOFF_NOTIFY_ID, notification);
            prefs.edit()
                    .putString(CompanionStateStore.KEY_LAST_HANDOFF_NOTIFIED_ID, ticketId)
                    .apply();
            Log.i(TAG, "Posted Continue with Astra handoff notification ticketId=" + ticketId);
        } catch (Exception ignored) {
            // Best-effort background handoff poll; never disrupts standing-order alerts.
        } finally {
            if (conn != null) {
                activeConnections.remove(jobId, conn);
                conn.disconnect();
            }
        }
    }

    private void ensureHandoffChannel(NotificationManager nm) {
        if (nm.getNotificationChannel(HANDOFF_CHANNEL_ID) != null) return;
        NotificationChannel channel =
                new NotificationChannel(
                        HANDOFF_CHANNEL_ID,
                        getString(R.string.handoff_channel_name),
                        NotificationManager.IMPORTANCE_HIGH);
        channel.setDescription(getString(R.string.handoff_channel_desc));
        nm.createNotificationChannel(channel);
    }

    private void ensureChannel(NotificationManager nm) {
        if (nm.getNotificationChannel(CHANNEL_ID) != null) return;
        NotificationChannel channel =
                new NotificationChannel(
                        CHANNEL_ID,
                        getString(R.string.alerts_channel_name),
                        NotificationManager.IMPORTANCE_DEFAULT);
        channel.setDescription(getString(R.string.alerts_channel_desc));
        nm.createNotificationChannel(channel);
    }

    private boolean canPostNotifications() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true;
        return checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                == PackageManager.PERMISSION_GRANTED;
    }
}
