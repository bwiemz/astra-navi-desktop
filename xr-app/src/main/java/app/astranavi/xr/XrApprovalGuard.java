package app.astranavi.xr;

import app.astranavi.core.StationWireHelper;

/**
 * Fail-closed 1-tap approval guard for Android XR glasses (`xr_hud`).
 *
 * <p>Enforces hard `pcOnly` exclusions on shell execution, file writes, credential access,
 * payment/financial transfers, and any server-marked `pcOnly` action so high-impact actions can
 * NEVER be approved from peripheral smart glasses.
 */
public final class XrApprovalGuard {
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

    public static Decision evaluateForXr(String command, String title, boolean serverPcOnly) {
        if (StationWireHelper.isPcOnlyHighImpactAction(command, title, serverPcOnly)) {
            return new Decision(
                    false,
                    StationWireHelper.PC_ONLY_ACTION_REJECTED_CODE,
                    "High-impact action (shell / file-write / credential / payment / pcOnly) must be approved on PC.");
        }
        return new Decision(true, "XR_SAFE_ONE_TAP_OK", "Low-impact action eligible for 1-tap XR approval.");
    }
}
