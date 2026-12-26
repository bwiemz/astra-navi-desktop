package app.astranavi.watch;

import android.content.Context;
import android.content.SharedPreferences;
import java.util.Locale;

/**
 * What the watch knows of her at a glance, for its own page and for the tile in the watch's quick
 * settings. Facts are kept, never words: those are read in the watch's language when they are
 * shown. No keys, no messages and no answers are kept here.
 */
final class WatchStateStore {
    static final String KEY_TILE_ACTION = "tile_action";
    static final String KEY_GLANCE_PENDING_COUNT = "glance_pending_count";
    static final String KEY_GLANCE_EXPRESSION = "glance_expression";
    static final String KEY_GLANCE_MISSION = "glance_mission";
    static final String KEY_GLANCE_THINKING = "glance_thinking";

    static final String ACTION_RECOVERY = "recovery";
    static final String ACTION_HANDOFF = "handoff";
    static final String ACTION_APPROVAL = "approval";
    static final String ACTION_PC_ONLY = "pconly";
    static final String ACTION_PTT = "ptt";

    static final class TileGlance {
        final String tileAction;
        final int pendingCount;
        final WatchFaceRenderer.Expression expression;
        final String mission;
        final boolean thinking;

        TileGlance(
                String tileAction,
                int pendingCount,
                WatchFaceRenderer.Expression expression,
                String mission,
                boolean thinking) {
            this.tileAction = tileAction;
            this.pendingCount = pendingCount;
            this.expression = expression;
            this.mission = mission;
            this.thinking = thinking;
        }

        boolean urgent() {
            return !ACTION_PTT.equals(tileAction);
        }

        /** One line in plain words. */
        String words(Context context) {
            if (expression == WatchFaceRenderer.Expression.OFFLINE) {
                return context.getString(R.string.status_away);
            }
            switch (tileAction) {
                case ACTION_RECOVERY:
                    return context.getString(R.string.recovery_card_header);
                case ACTION_APPROVAL:
                    return context.getString(R.string.status_needs_ok);
                case ACTION_PC_ONLY:
                    return context.getString(R.string.ask_on_pc);
                case ACTION_HANDOFF:
                    return context.getString(R.string.go_on);
                default:
                    break;
            }
            if (expression == WatchFaceRenderer.Expression.SLEEPING) {
                return context.getString(R.string.status_quiet);
            }
            if (!mission.isEmpty()) return context.getString(R.string.status_working, mission);
            return context.getString(thinking ? R.string.status_thinking : R.string.status_ready);
        }
    }

    private WatchStateStore() {}

    static TileGlance computeGlance(
            WatchStationClient.CompanionState state, WatchStationClient.HandoffCard handoff) {
        if (state == null || !state.online) {
            return new TileGlance(
                    ACTION_PTT, 0, WatchFaceRenderer.Expression.OFFLINE, "", false);
        }
        boolean goOn = handoff != null && handoff.id != null && !handoff.id.isEmpty();
        int waiting =
                Math.max(0, state.pendingRecoveryCount)
                        + Math.max(0, state.pendingApprovalsCount)
                        + (goOn ? 1 : 0);
        WatchQuestion question = WatchQuestion.first(state);
        if (question != null) {
            String action =
                    question.pcOnly
                            ? ACTION_PC_ONLY
                            : question.secondTry ? ACTION_RECOVERY : ACTION_APPROVAL;
            return new TileGlance(
                    action,
                    Math.max(1, waiting),
                    WatchFaceRenderer.Expression.ALERT_APPROVAL,
                    state.activeMissionTitle,
                    false);
        }
        boolean thinking = "thinking".equalsIgnoreCase(state.status);
        WatchFaceRenderer.Expression look =
                state.dndActive
                        ? WatchFaceRenderer.Expression.SLEEPING
                        : !state.activeMissionTitle.isEmpty() || thinking
                                ? WatchFaceRenderer.Expression.FOCUSED_MISSION
                                : WatchFaceRenderer.Expression.HAPPY_CALM;
        return new TileGlance(
                goOn ? ACTION_HANDOFF : ACTION_PTT,
                waiting,
                look,
                state.activeMissionTitle,
                thinking);
    }

    static TileGlance saveGlance(
            Context context,
            WatchStationClient.CompanionState state,
            WatchStationClient.HandoffCard handoff) {
        TileGlance glance = computeGlance(state, handoff);
        WatchStationClient.prefs(context)
                .edit()
                .putString(KEY_TILE_ACTION, glance.tileAction)
                .putInt(KEY_GLANCE_PENDING_COUNT, glance.pendingCount)
                .putString(KEY_GLANCE_EXPRESSION, glance.expression.name().toLowerCase(Locale.ROOT))
                .putString(KEY_GLANCE_MISSION, glance.mission)
                .putBoolean(KEY_GLANCE_THINKING, glance.thinking)
                .apply();
        WatchQuickTileService.requestRefresh(context);
        return glance;
    }

    static TileGlance readCachedGlance(Context context) {
        SharedPreferences p = WatchStationClient.prefs(context);
        WatchFaceRenderer.Expression look = WatchFaceRenderer.Expression.HAPPY_CALM;
        try {
            look =
                    WatchFaceRenderer.Expression.valueOf(
                            p.getString(KEY_GLANCE_EXPRESSION, look.name()).toUpperCase(Locale.ROOT));
        } catch (IllegalArgumentException ignored) {
            // Written by another version of this app.
        }
        return new TileGlance(
                p.getString(KEY_TILE_ACTION, ACTION_PTT),
                Math.max(0, p.getInt(KEY_GLANCE_PENDING_COUNT, 0)),
                look,
                p.getString(KEY_GLANCE_MISSION, ""),
                p.getBoolean(KEY_GLANCE_THINKING, false));
    }
}
