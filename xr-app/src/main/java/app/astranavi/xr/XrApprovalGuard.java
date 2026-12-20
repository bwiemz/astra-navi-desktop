package app.astranavi.xr;

import app.astranavi.core.StationWireHelper;
import java.util.Locale;

/**
 * Fail-closed 1-tap & OpenXR ambient micro-gesture approval guard for Android XR glasses (`xr_hud`).
 *
 * <p>Enforces hard `pcOnly` exclusions on shell execution, file writes, credential access,
 * payment/financial transfers, and any server-marked `pcOnly` action so high-impact actions can
 * NEVER be approved from peripheral smart glasses — whether via 1-tap or silent gaze+pinch gestures.
 */
public final class XrApprovalGuard {
    public static final long MIN_AMBIENT_DWELL_MS = 250L;
    public static final double MIN_AMBIENT_CONFIDENCE = 0.75;
    public static final long AMBIENT_GESTURE_SLA_MS = 300L;

    public static final String MODALITY_GAZE_DWELL = "gaze_dwell";
    public static final String MODALITY_HAND_PINCH = "hand_pinch";
    public static final String MODALITY_DOUBLE_PINCH = "double_pinch";
    public static final String MODALITY_HEAD_NOD_DISMISS = "head_nod_dismiss";
    /** Explicit non-XR pointer/touch fallbacks (NEVER masqueraded as XR gaze or 3D hand pinch). */
    public static final String MODALITY_POINTER_HOVER_FALLBACK = "pointer_hover_fallback";
    public static final String MODALITY_TOUCH_TAP_FALLBACK = "touch_tap_fallback";
    /** Reserved future wrist-sEMG modalities for v10 HID compatibility. */
    public static final String MODALITY_EMG_PINCH = "emg_pinch";
    public static final String MODALITY_EMG_FLICK = "emg_flick";

    public static final String ACTION_DISMISS = "dismiss";
    public static final String ACTION_SNOOZE = "snooze";
    public static final String ACTION_CONFIRM_SAFE = "confirm_safe";

    public static final class Decision {
        public final boolean allowedOnXr;
        public final String code;
        public final String reason;

        public Decision(boolean allowedOnXr, String code, String reason) {
            this.allowedOnXr = allowedOnXr;
            this.code = code;
            this.reason = reason;
        }
    }

    private XrApprovalGuard() {}

    public static boolean isTrueSpatialModality(String modality) {
        if (modality == null) return false;
        String m = modality.trim().toLowerCase(Locale.ROOT);
        return MODALITY_GAZE_DWELL.equals(m)
                || MODALITY_HAND_PINCH.equals(m)
                || MODALITY_DOUBLE_PINCH.equals(m)
                || MODALITY_HEAD_NOD_DISMISS.equals(m)
                || MODALITY_EMG_PINCH.equals(m)
                || MODALITY_EMG_FLICK.equals(m);
    }

    public static boolean isSupportedAmbientModality(String modality) {
        if (modality == null) return false;
        String m = modality.trim().toLowerCase(Locale.ROOT);
        return isTrueSpatialModality(m)
                || MODALITY_POINTER_HOVER_FALLBACK.equals(m)
                || MODALITY_TOUCH_TAP_FALLBACK.equals(m);
    }

    public static boolean isAllowedAmbientAction(String action) {
        if (action == null) return false;
        String a = action.trim().toLowerCase(Locale.ROOT);
        return ACTION_DISMISS.equals(a)
                || ACTION_SNOOZE.equals(a)
                || ACTION_CONFIRM_SAFE.equals(a);
    }

    public static Decision evaluateForXr(String command, String title, boolean serverPcOnly) {
        if (StationWireHelper.isPcOnlyHighImpactAction(command, title, serverPcOnly)) {
            return new Decision(
                    false,
                    StationWireHelper.PC_ONLY_ACTION_REJECTED_CODE,
                    "High-impact action (shell / file-write / credential / payment / pcOnly) must be approved on PC.");
        }
        return new Decision(true, "XR_SAFE_ONE_TAP_OK", "Low-impact action eligible for 1-tap XR approval.");
    }

    /**
     * Fail-closed ambient gaze+pinch micro-gesture evaluator matching `src/core/xrAmbientGestureBus.ts`.
     * Rejects unsupported modalities, forbidden actions (e.g. `approve_pc_only`), insufficient gaze
     * dwell (`< 250 ms`), low confidence (`< 0.75`), and ANY `confirm_safe` targeting a `pcOnly` or
     * high-impact command.
     */
    public static Decision evaluateAmbientGesture(
            String modality,
            String requestedAction,
            long dwellMs,
            double confidence,
            String command,
            String title,
            boolean serverPcOnly) {
        if (!isSupportedAmbientModality(modality)) {
            return new Decision(
                    false,
                    "INVALID_GESTURE_EVENT",
                    "Unsupported ambient micro-gesture modality.");
        }
        String normAction =
                requestedAction == null ? "" : requestedAction.trim().toLowerCase(Locale.ROOT);
        if (!normAction.isEmpty() && !isAllowedAmbientAction(normAction)) {
            boolean pcOnlyAttempt =
                    normAction.contains("pc_only")
                            || normAction.contains("pconly")
                            || normAction.contains("approve")
                            || normAction.contains("shell")
                            || normAction.contains("payment")
                            || normAction.contains("credential");
            return new Decision(
                    false,
                    pcOnlyAttempt
                            ? StationWireHelper.PC_ONLY_ACTION_REJECTED_CODE
                            : "AMBIENT_ACTION_FORBIDDEN",
                    "Ambient micro-gestures allow ONLY dismiss, snooze, or confirm_safe (never approve_pc_only).");
        }
        if (Double.isNaN(confidence)
                || Double.isInfinite(confidence)
                || confidence < MIN_AMBIENT_CONFIDENCE
                || confidence > 1.0) {
            return new Decision(
                    false,
                    "LOW_GESTURE_CONFIDENCE",
                    "Ambient gesture confidence below required 0.75 threshold.");
        }
        if (dwellMs < MIN_AMBIENT_DWELL_MS) {
            return new Decision(
                    false,
                    "INSUFFICIENT_GAZE_DWELL",
                    "Gaze dwell below required 250 ms threshold.");
        }
        String effectiveAction = normAction;
        if (effectiveAction.isEmpty()) {
            String m = modality.trim().toLowerCase(Locale.ROOT);
            if (MODALITY_HAND_PINCH.equals(m) || MODALITY_EMG_PINCH.equals(m) || MODALITY_TOUCH_TAP_FALLBACK.equals(m)) {
                effectiveAction = ACTION_CONFIRM_SAFE;
            } else if (MODALITY_DOUBLE_PINCH.equals(m) || MODALITY_EMG_FLICK.equals(m)) {
                effectiveAction = ACTION_SNOOZE;
            } else if (MODALITY_HEAD_NOD_DISMISS.equals(m)) {
                effectiveAction = ACTION_DISMISS;
            } else {
                return new Decision(
                        true,
                        MODALITY_POINTER_HOVER_FALLBACK.equals(m)
                                ? "POINTER_HOVER_FALLBACK_LATCHED"
                                : "GAZE_FOCUS_LATCHED",
                        MODALITY_POINTER_HOVER_FALLBACK.equals(m)
                                ? "Pointer hover fallback dwell meets >= 250 ms threshold."
                                : "Gaze dwell meets >= 250 ms focus threshold.");
            }
        }
        if (ACTION_CONFIRM_SAFE.equals(effectiveAction)) {
            if (StationWireHelper.isPcOnlyHighImpactAction(command, title, serverPcOnly)) {
                return new Decision(
                        false,
                        StationWireHelper.PC_ONLY_ACTION_REJECTED_CODE,
                        "High-impact or pcOnly action CANNOT be approved via ambient XR gaze+pinch — approve on PC.");
            }
        }
        return new Decision(
                true,
                "XR_AMBIENT_GESTURE_OK",
                "Ambient micro-gesture permitted for silent HUD action (" + effectiveAction + ").");
    }
}
