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
 * Looks at the PC every quarter of an hour and tells by the way the watch vibrates what has changed:
 * a question waits, something urgent arrived, a task is finished.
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
                                WatchStationClient.HandoffCard handoff = null;
                                if (state.online && !Thread.currentThread().isInterrupted()) {
                                    handoff = WatchStationClient.fetchPendingHandoff(this);
                                    detectHandoffAndVibrate(this, handoff);
                                }
                                WatchStateStore.saveGlance(this, state, handoff);
                                WatchTalk.mindTheWrist(this);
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
        String prevRecovery = p.getString(WatchStationClient.KEY_LAST_RECOVERY_ID, "");
        String prevMission = p.getString(WatchStationClient.KEY_LAST_MISSION_TITLE, "");
        int prevUnread = p.getInt(WatchStationClient.KEY_LAST_UNREAD, 0);
        // The PC tells a watch how many questions wait and not which, so their number has to do.
        int prevCount = p.getInt(WatchStationClient.KEY_LAST_APPROVAL_COUNT, 0);
        String curRecoveryId =
                state.pendingRecovery != null ? state.pendingRecovery.proposalId : "";

        if (state.pendingRecoveryCount > 0
                && !curRecoveryId.isEmpty()
                && !curRecoveryId.equals(prevRecovery)) {
            Log.i(TAG, "New hybrid recovery proposal waiting on watch: " + curRecoveryId);
            WatchHaptics.vibrateApprovalWaiting(context);
        } else if (state.approval.id.isEmpty()
                ? state.pendingApprovalsCount > prevCount
                : !state.approval.id.equals(prevApproval)) {
            Log.i(TAG, "New approval waiting on watch: " + state.approval.id);
            WatchHaptics.vibrateApprovalWaiting(context);
        } else if (!prevMission.isEmpty() && state.activeMissionTitle.isEmpty()) {
            Log.i(TAG, "Mission completed on watch: " + prevMission);
            WatchHaptics.vibrateMissionComplete(context);
        } else if (state.unreadNotifications > prevUnread) {
            Log.i(TAG, "New urgent notification on watch: unread=" + state.unreadNotifications);
            WatchHaptics.vibrateUrgentNotification(context);
        }

        p.edit()
                .putString(WatchStationClient.KEY_LAST_APPROVAL_ID, state.approval.id)
                .putInt(WatchStationClient.KEY_LAST_APPROVAL_COUNT, state.pendingApprovalsCount)
                .putString(WatchStationClient.KEY_LAST_RECOVERY_ID, curRecoveryId)
                .putString(WatchStationClient.KEY_LAST_MISSION_TITLE, state.activeMissionTitle)
                .putInt(WatchStationClient.KEY_LAST_UNREAD, state.unreadNotifications)
                .apply();
    }

    static void detectHandoffAndVibrate(
            Context context, WatchStationClient.HandoffCard handoff) {
        SharedPreferences p = WatchStationClient.prefs(context);
        if (handoff == null || handoff.id == null || handoff.id.isEmpty()) {
            p.edit()
                    .remove(WatchStationClient.KEY_LAST_HANDOFF_ID)
                    .remove(WatchStationClient.KEY_LAST_HANDOFF_TITLE)
                    .apply();
            return;
        }
        String prevHandoff = p.getString(WatchStationClient.KEY_LAST_HANDOFF_ID, "");
        if (!handoff.id.equals(prevHandoff)) {
            Log.i(TAG, "New handoff ready on watch: " + handoff.id);
            WatchHaptics.vibrateHandoffReady(context);
        }
        p.edit()
                .putString(WatchStationClient.KEY_LAST_HANDOFF_ID, handoff.id)
                .putString(WatchStationClient.KEY_LAST_HANDOFF_TITLE, handoff.title)
                .apply();
    }
}
