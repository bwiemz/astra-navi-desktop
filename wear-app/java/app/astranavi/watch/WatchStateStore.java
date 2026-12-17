package app.astranavi.watch;

import android.content.Context;
import android.content.SharedPreferences;
import java.util.Locale;

/**
 * Shared quick-glance, ambient mode, and dynamic Watch/Quick-Settings Tile state store for Wear OS.
 * Persists only non-secret status metadata (never credentials or private reply prose).
 */
final class WatchStateStore {
    static final String KEY_AMBIENT_MODE = "watch_ambient_mode";
    static final String KEY_TILE_LABEL = "tile_label";
    static final String KEY_TILE_SUBTITLE = "tile_subtitle";
    static final String KEY_TILE_ACTION = "tile_action";
    static final String KEY_TILE_URGENT = "tile_urgent";
    static final String KEY_GLANCE_STATUS = "glance_status";
    static final String KEY_GLANCE_PENDING_COUNT = "glance_pending_count";
    static final String KEY_GLANCE_EXPRESSION = "glance_expression";
    static final String KEY_CACHED_ONLINE = "cached_online";
    static final String KEY_CACHED_RECOVERY_PC_ONLY = "cached_recovery_pc_only";
    static final String KEY_CACHED_APPROVAL_PC_ONLY = "cached_approval_pc_only";
    static final String KEY_LAST_PROTOLAYOUT_JSON = "last_protolayout_json";
    static final String KEY_LAST_COMPLICATION_JSON = "last_complication_json";
    static final String KEY_AMBIENT_STATE_JSON = "ambient_state_json";
    static final String KEY_ACTIVE_ROOM = "watch_active_room";
    static final String KEY_ACTIVE_ENDPOINT = "watch_active_endpoint";

    static final String ACTION_RECOVERY = "recovery";
    static final String ACTION_HANDOFF = "handoff";
    static final String ACTION_APPROVAL = "approval";
    static final String ACTION_PC_ONLY = "pconly";
    static final String ACTION_PTT = "ptt";

    static final class TileGlance {
        final String quickGlanceStatus;
        final String tileLabel;
        final String tileSubtitle;
        final String tileAction;
        final boolean urgent;
        final int pendingCount;
        final boolean online;
        final boolean pcOnly;
        final WatchFaceRenderer.Expression expression;
        final String activeRoomId;

        TileGlance(
                String quickGlanceStatus,
                String tileLabel,
                String tileSubtitle,
                String tileAction,
                boolean urgent,
                int pendingCount,
                boolean online,
                boolean pcOnly,
                WatchFaceRenderer.Expression expression) {
            this(
                    quickGlanceStatus,
                    tileLabel,
                    tileSubtitle,
                    tileAction,
                    urgent,
                    pendingCount,
                    online,
                    pcOnly,
                    expression,
                    "");
        }

        TileGlance(
                String quickGlanceStatus,
                String tileLabel,
                String tileSubtitle,
                String tileAction,
                boolean urgent,
                int pendingCount,
                boolean online,
                boolean pcOnly,
                WatchFaceRenderer.Expression expression,
                String activeRoomId) {
            this.quickGlanceStatus = quickGlanceStatus;
            this.tileLabel = tileLabel;
            this.tileSubtitle = tileSubtitle;
            this.tileAction = tileAction;
            this.urgent = urgent;
            this.pendingCount = pendingCount;
            this.online = online;
            this.pcOnly = pcOnly;
            this.expression = expression;
            this.activeRoomId = activeRoomId == null ? "" : activeRoomId;
        }
    }

    private WatchStateStore() {}

    static boolean isAmbientMode(Context context) {
        if (context == null) return false;
        return WatchStationClient.prefs(context).getBoolean(KEY_AMBIENT_MODE, false);
    }

    static void setAmbientMode(Context context, boolean ambient) {
        if (context == null) return;
        WatchStationClient.prefs(context).edit().putBoolean(KEY_AMBIENT_MODE, ambient).apply();
    }

    static TileGlance computeGlance(
            WatchStationClient.CompanionState state, WatchStationClient.HandoffCard handoff) {
        if (state == null || !state.online) {
            return new TileGlance(
                    "Offline",
                    "Astra Station",
                    "Offline",
                    ACTION_PTT,
                    false,
                    0,
                    false,
                    false,
                    WatchFaceRenderer.Expression.OFFLINE);
        }

        boolean hasHandoff = handoff != null && handoff.id != null && !handoff.id.isEmpty();
        boolean hasRecovery =
                state.pendingRecoveryCount > 0
                        && state.pendingRecovery != null
                        && state.pendingRecovery.proposalId != null
                        && !state.pendingRecovery.proposalId.isEmpty();
        boolean hasApproval = state.pendingApprovalsCount > 0;
        int pendingCount =
                Math.max(0, state.pendingRecoveryCount)
                        + Math.max(0, state.pendingApprovalsCount)
                        + (hasHandoff ? 1 : 0);

        if (hasRecovery) {
            WatchStationClient.RecoveryCard rec = state.pendingRecovery;
            String stepTag =
                    "Step "
                            + rec.stepNumber
                            + " ("
                            + rec.recoveryAttempt
                            + "/"
                            + rec.maxAttempts
                            + ")";
            if (rec.pcOnly) {
                return new TileGlance(
                        "PC-only",
                        stepTag,
                        "PC-only",
                        ACTION_PC_ONLY,
                        true,
                        Math.max(1, pendingCount),
                        true,
                        true,
                        WatchFaceRenderer.Expression.ALERT_APPROVAL);
            }
            return new TileGlance(
                    stepTag,
                    "Astra Recovery",
                    stepTag,
                    ACTION_RECOVERY,
                    true,
                    Math.max(1, pendingCount),
                    true,
                    false,
                    WatchFaceRenderer.Expression.ALERT_APPROVAL);
        }

        if (hasApproval) {
            if (state.approvalPcOnly) {
                return new TileGlance(
                        "PC-only",
                        "Astra Approval",
                        "PC-only",
                        ACTION_PC_ONLY,
                        true,
                        Math.max(1, pendingCount),
                        true,
                        true,
                        WatchFaceRenderer.Expression.ALERT_APPROVAL);
            }
            return new TileGlance(
                    "Approval (" + state.pendingApprovalsCount + ")",
                    "Astra Approval",
                    "Approve (" + state.pendingApprovalsCount + ")",
                    ACTION_APPROVAL,
                    true,
                    Math.max(1, pendingCount),
                    true,
                    false,
                    WatchFaceRenderer.Expression.ALERT_APPROVAL);
        }

        if (hasHandoff) {
            return new TileGlance(
                    "Handoff ready",
                    "Continue",
                    "Continue",
                    ACTION_HANDOFF,
                    true,
                    Math.max(1, pendingCount),
                    true,
                    false,
                    WatchFaceRenderer.Expression.FOCUSED_MISSION);
        }

        if (state.dndActive) {
            return new TileGlance(
                    "DND",
                    "Astra Station",
                    "DND",
                    ACTION_PTT,
                    false,
                    0,
                    true,
                    false,
                    WatchFaceRenderer.Expression.SLEEPING);
        }

        if (state.activeMissionTitle != null && !state.activeMissionTitle.isEmpty()) {
            return new TileGlance(
                    "Mission active",
                    "Astra Station",
                    "Ready",
                    ACTION_PTT,
                    false,
                    0,
                    true,
                    false,
                    WatchFaceRenderer.Expression.FOCUSED_MISSION);
        }

        if (state.activeRoomId != null && !state.activeRoomId.isEmpty()) {
            return new TileGlance(
                    "Room: " + state.activeRoomId,
                    "Astra Station",
                    state.activeRoomId,
                    ACTION_PTT,
                    false,
                    0,
                    true,
                    false,
                    WatchFaceRenderer.Expression.HAPPY_CALM,
                    state.activeRoomId);
        }

        return new TileGlance(
                "Ready",
                "Astra Station",
                "Ready",
                ACTION_PTT,
                false,
                0,
                true,
                false,
                WatchFaceRenderer.Expression.HAPPY_CALM,
                "");
    }

    static TileGlance saveGlance(
            Context context,
            WatchStationClient.CompanionState state,
            WatchStationClient.HandoffCard handoff) {
        TileGlance glance = computeGlance(state, handoff);
        if (context == null) return glance;
        boolean recPcOnly =
                state != null
                        && state.pendingRecovery != null
                        && state.pendingRecovery.pcOnly;
        boolean appPcOnly = state != null && state.approvalPcOnly;
        WatchStationClient.prefs(context)
                .edit()
                .putString(KEY_GLANCE_STATUS, glance.quickGlanceStatus)
                .putString(KEY_TILE_LABEL, glance.tileLabel)
                .putString(KEY_TILE_SUBTITLE, glance.tileSubtitle)
                .putString(KEY_TILE_ACTION, glance.tileAction)
                .putBoolean(KEY_TILE_URGENT, glance.urgent)
                .putInt(KEY_GLANCE_PENDING_COUNT, glance.pendingCount)
                .putString(KEY_GLANCE_EXPRESSION, glance.expression.name().toLowerCase(Locale.ROOT))
                .putBoolean(KEY_CACHED_ONLINE, glance.online)
                .putBoolean(KEY_CACHED_RECOVERY_PC_ONLY, recPcOnly)
                .putBoolean(KEY_CACHED_APPROVAL_PC_ONLY, appPcOnly)
                .putString(KEY_ACTIVE_ROOM, state == null ? "" : nonNull(state.activeRoomId, ""))
                .putString(
                        KEY_ACTIVE_ENDPOINT,
                        state == null ? "desktop" : nonNull(state.activeEndpoint, "desktop"))
                .apply();
        WatchQuickTileService.requestRefresh(context);
        return glance;
    }

    static TileGlance readCachedGlance(Context context) {
        if (context == null) {
            return computeGlance(WatchStationClient.CompanionState.offline(), null);
        }
        SharedPreferences p = WatchStationClient.prefs(context);
        String glanceStatus = nonNull(p.getString(KEY_GLANCE_STATUS, ""), "");
        String tileLabel = nonNull(p.getString(KEY_TILE_LABEL, "Astra Station"), "Astra Station");
        String tileSubtitle = nonNull(p.getString(KEY_TILE_SUBTITLE, ""), "");
        if (tileSubtitle.isEmpty()) {
            tileSubtitle = nonNull(p.getString(WatchStationClient.KEY_LAST_STATUS, "Ready"), "Ready");
        }
        if (glanceStatus.isEmpty()) {
            glanceStatus = tileSubtitle;
        }
        String tileAction = nonNull(p.getString(KEY_TILE_ACTION, ACTION_PTT), ACTION_PTT);
        boolean urgent = p.getBoolean(KEY_TILE_URGENT, false);
        int pending = Math.max(0, p.getInt(KEY_GLANCE_PENDING_COUNT, 0));
        boolean online = p.getBoolean(KEY_CACHED_ONLINE, true);
        boolean pcOnly =
                ACTION_PC_ONLY.equals(tileAction)
                        || p.getBoolean(KEY_CACHED_RECOVERY_PC_ONLY, false)
                        || p.getBoolean(KEY_CACHED_APPROVAL_PC_ONLY, false);
        WatchFaceRenderer.Expression expr =
                parseExpression(p.getString(KEY_GLANCE_EXPRESSION, "happy_calm"));
        String activeRoomId = nonNull(p.getString(KEY_ACTIVE_ROOM, ""), "");
        return new TileGlance(
                glanceStatus,
                tileLabel,
                tileSubtitle,
                tileAction,
                urgent,
                pending,
                online,
                pcOnly,
                expr,
                activeRoomId);
    }

    private static WatchFaceRenderer.Expression parseExpression(String raw) {
        if (raw == null || raw.isEmpty()) return WatchFaceRenderer.Expression.HAPPY_CALM;
        try {
            return WatchFaceRenderer.Expression.valueOf(raw.trim().toUpperCase(Locale.ROOT));
        } catch (IllegalArgumentException ignored) {
            return WatchFaceRenderer.Expression.HAPPY_CALM;
        }
    }

    private static String nonNull(String value, String fallback) {
        return value == null ? fallback : value;
    }
}
