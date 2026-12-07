package app.astranavi.watch;

import android.content.Context;
import android.os.Build;
import android.os.VibrationAttributes;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;
import android.util.Log;
import java.util.Arrays;

/**
 * Tactile haptic alert engine for Wear OS Watch Station using VibrationEffect.createWaveform
 * with distinct recognizable patterns for approval waiting, urgent notification, mission complete,
 * and action confirmation.
 */
final class WatchHaptics {
    private static final String TAG = "AstraWatchHaptics";

    static final long[] TIMINGS_APPROVAL = {0, 120, 80, 120, 80, 220};
    static final int[] AMPS_APPROVAL = {0, 210, 0, 210, 0, 255};

    static final long[] TIMINGS_URGENT = {0, 80, 60, 80, 60, 80};
    static final int[] AMPS_URGENT = {0, 240, 0, 240, 0, 240};

    static final long[] TIMINGS_MISSION_COMPLETE = {0, 70, 90, 160};
    static final int[] AMPS_MISSION_COMPLETE = {0, 140, 0, 220};

    static final long[] TIMINGS_HANDOFF = {0, 60, 70, 140, 70, 90};
    static final int[] AMPS_HANDOFF = {0, 180, 0, 240, 0, 200};

    static final long[] TIMINGS_TAP = {0, 35};
    static final int[] AMPS_TAP = {0, 180};

    private WatchHaptics() {}

    static void vibrateApprovalWaiting(Context context) {
        trigger(context, "approval_waiting", TIMINGS_APPROVAL, AMPS_APPROVAL);
    }

    static void vibrateUrgentNotification(Context context) {
        trigger(context, "urgent_notification", TIMINGS_URGENT, AMPS_URGENT);
    }

    static void vibrateMissionComplete(Context context) {
        trigger(context, "mission_complete", TIMINGS_MISSION_COMPLETE, AMPS_MISSION_COMPLETE);
    }

    static void vibrateHandoffReady(Context context) {
        trigger(context, "handoff_ready", TIMINGS_HANDOFF, AMPS_HANDOFF);
    }

    static void vibrateTapConfirm(Context context) {
        trigger(context, "tap_confirm", TIMINGS_TAP, AMPS_TAP);
    }

    @SuppressWarnings("deprecation")
    private static void trigger(Context context, String patternName, long[] timings, int[] amps) {
        if (context == null) return;
        try {
            Vibrator vibrator;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                VibratorManager vm = context.getSystemService(VibratorManager.class);
                vibrator = vm == null ? null : vm.getDefaultVibrator();
            } else {
                vibrator = (Vibrator) context.getSystemService(Context.VIBRATOR_SERVICE);
            }
            if (vibrator == null) {
                Log.w(TAG, "No Vibrator service available for pattern=" + patternName);
                return;
            }
            VibrationEffect effect =
                    vibrator.hasAmplitudeControl()
                            ? VibrationEffect.createWaveform(timings, amps, -1)
                            : VibrationEffect.createWaveform(timings, -1);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                VibrationAttributes attrs =
                        new VibrationAttributes.Builder()
                                .setUsage(VibrationAttributes.USAGE_NOTIFICATION)
                                .build();
                vibrator.vibrate(effect, attrs);
            } else {
                vibrator.vibrate(effect);
            }
            Log.i(
                    TAG,
                    "Triggered haptic pattern="
                            + patternName
                            + " hasVibrator="
                            + vibrator.hasVibrator()
                            + " timings="
                            + Arrays.toString(timings));
        } catch (Exception err) {
            Log.w(TAG, "Haptic trigger failed for " + patternName + ": " + err.getMessage());
        }
    }
}
