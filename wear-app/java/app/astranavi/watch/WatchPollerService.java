package app.astranavi.watch;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.content.SharedPreferences;
import android.util.Log;

/**
 * Periodic JobService polling Station GET /api/companion/state over pinned TLS and triggering
 * distinct Wear OS haptic alerts for approval waiting, urgent notifications, and mission completion.
 */
public final class WatchPollerService extends JobService {
    private static final String TAG = "AstraWatchPoller";
    static final int JOB_ID = 47841;
    private static final long POLL_INTERVAL_MS = 15L * 60L * 1000L;

    private volatile Thread worker;

    static void schedule(Context context) {
        JobScheduler scheduler = context.getSystemService(JobScheduler.class);
        if (scheduler == null) return;
        JobInfo job =
                new JobInfo.Builder(JOB_ID, new ComponentName(context, WatchPollerService.class))
                        .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                        .setPeriodic(POLL_INTERVAL_MS)
                        .setPersisted(false)
                        .build();
        scheduler.schedule(job);
    }

    @Override
    public boolean onStartJob(final JobParameters params) {
        Thread t =
                new Thread(
                        () -> {
                            try {
                                WatchStationClient.CompanionState state =
                                        WatchStationClient.fetchState(this);
                                detectTransitionsAndVibrate(this, state);
                            } finally {
                                worker = null;
                                jobFinished(params, false);
                            }
                        },
                        "astra-watch-poll");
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
        return false;
    }

    static void detectTransitionsAndVibrate(
            Context context, WatchStationClient.CompanionState state) {
        if (state == null || !state.online) return;
        SharedPreferences p = WatchStationClient.prefs(context);
        String prevApproval = p.getString(WatchStationClient.KEY_LAST_APPROVAL_ID, "");
        String prevMission = p.getString(WatchStationClient.KEY_LAST_MISSION_TITLE, "");
        int prevUnread = p.getInt(WatchStationClient.KEY_LAST_UNREAD, 0);

        if (state.pendingApprovalsCount > 0
                && !state.approvalId.isEmpty()
                && !state.approvalId.equals(prevApproval)) {
            Log.i(TAG, "New approval waiting on watch: " + state.approvalId);
            WatchHaptics.vibrateApprovalWaiting(context);
        } else if (!prevMission.isEmpty() && state.activeMissionTitle.isEmpty()) {
            Log.i(TAG, "Mission completed on watch: " + prevMission);
            WatchHaptics.vibrateMissionComplete(context);
        } else if (state.unreadNotifications > prevUnread) {
            Log.i(TAG, "New urgent notification on watch: unread=" + state.unreadNotifications);
            WatchHaptics.vibrateUrgentNotification(context);
        }

        p.edit()
                .putString(WatchStationClient.KEY_LAST_APPROVAL_ID, state.approvalId)
                .putString(WatchStationClient.KEY_LAST_MISSION_TITLE, state.activeMissionTitle)
                .putInt(WatchStationClient.KEY_LAST_UNREAD, state.unreadNotifications)
                .apply();
    }
}
