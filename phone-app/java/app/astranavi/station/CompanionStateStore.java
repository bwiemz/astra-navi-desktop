package app.astranavi.station;

import android.content.Context;
import android.content.SharedPreferences;
import app.astranavi.station.llm.OnDeviceLlmEngine;
import java.io.File;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Shared state & opt-in senses configuration cached in private SharedPreferences so the
 * Home-Screen widgets, AlertPollerService, AstraNotificationListenerService, PresenceMonitorService,
 * and MainActivity stay synchronized without leaking data outside the app sandbox.
 */
final class CompanionStateStore {
    // Live Station state keys
    static final String KEY_MOOD = "state_mood";
    static final String KEY_EXPRESSION = "state_expression";
    static final String KEY_STATUS = "state_status";
    static final String KEY_MISSION_TITLE = "state_mission_title";
    static final String KEY_MISSION_PROGRESS = "state_mission_progress";
    static final String KEY_MISSION_DONE_STEPS = "state_mission_done_steps";
    static final String KEY_MISSION_TOTAL_STEPS = "state_mission_total_steps";
    static final String KEY_APPROVALS_COUNT = "state_approvals_count";
    static final String KEY_APPROVAL_ID = "state_approval_id";
    static final String KEY_APPROVAL_TITLE = "state_approval_title";
    static final String KEY_APPROVAL_PC_ONLY = "state_approval_pc_only";
    static final String KEY_DND_ACTIVE = "state_dnd_active";
    static final String KEY_GAME_ACTIVE = "state_game_active";
    static final String KEY_GAME_NAME = "state_game_name";
    static final String KEY_PRESENCE_STATE = "state_presence";
    static final String KEY_UNREAD_NOTIFS = "state_unread_notifs";
    static final String KEY_QUEUED_NOTIFS = "state_queued_notifs";
    static final String KEY_ONLINE = "state_online";
    static final String KEY_UPDATED_AT = "state_updated_at";

    // Handoff continuity keys (minimal safe card metadata only; zero thread prose)
    static final String KEY_PENDING_HANDOFF_ID = "handoff_pending_id";
    static final String KEY_PENDING_HANDOFF_TITLE = "handoff_pending_title";
    static final String KEY_PENDING_HANDOFF_MISSION = "handoff_pending_mission";
    static final String KEY_PENDING_HANDOFF_EXPIRES_AT = "handoff_pending_expires_at";
    static final String KEY_LAST_HANDOFF_NOTIFIED_ID = "handoff_last_notified_id";

    // Phase 2 hybrid mission recovery keys (non-secret metadata only)
    static final String KEY_RECOVERY_COUNT = "state_recovery_count";
    static final String KEY_RECOVERY_PROPOSAL_ID = "state_recovery_proposal_id";
    static final String KEY_RECOVERY_STEP_NUMBER = "state_recovery_step_number";
    static final String KEY_RECOVERY_TOTAL_STEPS = "state_recovery_total_steps";
    static final String KEY_RECOVERY_FAILED_TITLE = "state_recovery_failed_title";
    static final String KEY_RECOVERY_PROPOSED_TITLE = "state_recovery_proposed_title";
    static final String KEY_RECOVERY_ATTEMPT = "state_recovery_attempt";
    static final String KEY_RECOVERY_MAX_ATTEMPTS = "state_recovery_max_attempts";
    static final String KEY_RECOVERY_PC_ONLY = "state_recovery_pc_only";
    static final String KEY_LAST_RECOVERY_NOTIFIED_ID = "recovery_last_notified_id";

    // Private Mesh metadata ("lan", "tailscale", "wireguard")
    static final String KEY_MESH_TYPE = "mesh_type";

    // Cached non-secret Mission Inbox & Offline AI continuity summary
    static final String KEY_ACTIVE_OBJECTIVE_TITLE = "offline_active_objective_title";
    static final String KEY_PENDING_RECOVERY_STEP = "offline_pending_recovery_step";
    static final String KEY_QUEUED_TURN_COUNT = "offline_queued_turn_count";
    static final String KEY_MODEL_READY = "offline_model_ready";
    static final String KEY_MODEL_LABEL = "offline_model_label";

    // Opt-in spoken PTT replies (OFF by default; also honors DND & mute)
    static final String KEY_PTT_SPOKEN_REPLY_ENABLED = "ptt_spoken_reply_enabled";

    // Opt-in Phase 5 Edge AI 12 GB flagship tier & Android BubbleMetadata (OFF by default)
    static final String KEY_EDGE_FLAGSHIP_OPT_IN = "edge_flagship_opt_in";
    static final String KEY_LIVE_BUBBLE_ENABLED = "live_bubble_enabled";

    // Opt-in senses config keys (OFF by default)
    static final String KEY_NOTIF_FORWARD_ENABLED = "notif_forward_enabled";
    static final String KEY_NOTIF_ALLOWLIST = "notif_allowlist";
    static final String KEY_NOTIF_DENYLIST = "notif_denylist";

    static final String KEY_PRESENCE_ENABLED = "presence_enabled";
    static final String KEY_PRESENCE_HOME_SSID = "presence_home_ssid";
    static final String KEY_PRESENCE_HOME_BSSID_HASH = "presence_home_bssid_hash";
    static final String KEY_PRESENCE_HOME_BT = "presence_home_bt";
    static final String KEY_PRESENCE_DEBOUNCE_MS = "presence_debounce_ms";
    static final String KEY_PRESENCE_LAST_POSTED = "presence_last_posted";
    static final String KEY_PRESENCE_PENDING_STATE = "presence_pending_state";
    static final String KEY_PRESENCE_PENDING_SINCE = "presence_pending_since";
    static final String KEY_BG_LOCATION_DISCLOSURE_ACCEPTED =
            "presence_bg_location_disclosure_accepted";

    static final long DEFAULT_PRESENCE_DEBOUNCE_MS = 30_000L;

    static final class OfflineContextSummary {
        final String activeObjectiveTitle;
        final String pendingRecoveryStep;
        final String pendingHandoffTitle;
        final int queuedTurnCount;
        final boolean modelReady;
        final String modelLabel;

        OfflineContextSummary(
                String activeObjectiveTitle,
                String pendingRecoveryStep,
                String pendingHandoffTitle,
                int queuedTurnCount,
                boolean modelReady,
                String modelLabel) {
            this.activeObjectiveTitle = activeObjectiveTitle;
            this.pendingRecoveryStep = pendingRecoveryStep;
            this.pendingHandoffTitle = pendingHandoffTitle;
            this.queuedTurnCount = queuedTurnCount;
            this.modelReady = modelReady;
            this.modelLabel = modelLabel;
        }

        boolean hasMissionContext() {
            return !activeObjectiveTitle.isEmpty()
                    || !pendingRecoveryStep.isEmpty()
                    || !pendingHandoffTitle.isEmpty();
        }

        String buildWhereWereWeSummary() {
            StringBuilder sb = new StringBuilder();
            if (!activeObjectiveTitle.isEmpty()) {
                sb.append("Active objective: ").append(activeObjectiveTitle).append(".");
            }
            if (!pendingRecoveryStep.isEmpty()) {
                if (sb.length() > 0) sb.append(" ");
                sb.append("Pending recovery: ").append(pendingRecoveryStep).append(".");
            }
            if (!pendingHandoffTitle.isEmpty()) {
                if (sb.length() > 0) sb.append(" ");
                sb.append("Pending handoff: ").append(pendingHandoffTitle).append(".");
            }
            if (sb.length() == 0) {
                sb.append("No active mission cached from PC yet.");
            }
            if (queuedTurnCount > 0) {
                sb.append(" ")
                        .append(queuedTurnCount)
                        .append(queuedTurnCount == 1 ? " offline turn" : " offline turns")
                        .append(" queued for sync.");
            }
            return sb.toString();
        }
    }

    static final class Snapshot {
        final String mood;
        final String expression;
        final String status;
        final String missionTitle;
        final String missionProgress;
        final int pendingApprovalsCount;
        final String pendingApprovalId;
        final String pendingApprovalTitle;
        final boolean pendingApprovalPcOnly;
        final boolean dndActive;
        final boolean gameActive;
        final String gameName;
        final String presenceState;
        final int unreadNotifications;
        final int queuedNotifications;
        final boolean online;
        final long updatedAtMs;

        Snapshot(
                String mood,
                String expression,
                String status,
                String missionTitle,
                String missionProgress,
                int pendingApprovalsCount,
                String pendingApprovalId,
                String pendingApprovalTitle,
                boolean pendingApprovalPcOnly,
                boolean dndActive,
                boolean gameActive,
                String gameName,
                String presenceState,
                int unreadNotifications,
                int queuedNotifications,
                boolean online,
                long updatedAtMs) {
            this.mood = mood;
            this.expression = expression;
            this.status = status;
            this.missionTitle = missionTitle;
            this.missionProgress = missionProgress;
            this.pendingApprovalsCount = pendingApprovalsCount;
            this.pendingApprovalId = pendingApprovalId;
            this.pendingApprovalTitle = pendingApprovalTitle;
            this.pendingApprovalPcOnly = pendingApprovalPcOnly;
            this.dndActive = dndActive;
            this.gameActive = gameActive;
            this.gameName = gameName;
            this.presenceState = presenceState;
            this.unreadNotifications = unreadNotifications;
            this.queuedNotifications = queuedNotifications;
            this.online = online;
            this.updatedAtMs = updatedAtMs;
        }
    }

    private CompanionStateStore() {}

    static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(MainActivity.PREFS, Context.MODE_PRIVATE);
    }

    static Snapshot read(Context context) {
        SharedPreferences p = prefs(context);
        return new Snapshot(
                nonNull(p.getString(KEY_MOOD, "neutral"), "neutral"),
                nonNull(p.getString(KEY_EXPRESSION, "calm"), "calm"),
                nonNull(p.getString(KEY_STATUS, "idle"), "idle"),
                nonNull(p.getString(KEY_MISSION_TITLE, ""), ""),
                nonNull(p.getString(KEY_MISSION_PROGRESS, ""), ""),
                Math.max(0, p.getInt(KEY_APPROVALS_COUNT, 0)),
                nonNull(p.getString(KEY_APPROVAL_ID, ""), ""),
                nonNull(p.getString(KEY_APPROVAL_TITLE, ""), ""),
                p.getBoolean(KEY_APPROVAL_PC_ONLY, false),
                p.getBoolean(KEY_DND_ACTIVE, false),
                p.getBoolean(KEY_GAME_ACTIVE, false),
                nonNull(p.getString(KEY_GAME_NAME, ""), ""),
                nonNull(p.getString(KEY_PRESENCE_STATE, "unknown"), "unknown"),
                Math.max(0, p.getInt(KEY_UNREAD_NOTIFS, 0)),
                Math.max(0, p.getInt(KEY_QUEUED_NOTIFS, 0)),
                p.getBoolean(KEY_ONLINE, false),
                p.getLong(KEY_UPDATED_AT, 0L));
    }

    static void updateFromStationJson(Context context, JSONObject state) {
        if (state == null) return;
        SharedPreferences.Editor ed = prefs(context).edit();
        if (state.has("mood")) ed.putString(KEY_MOOD, clip(state.optString("mood", "neutral"), 32));
        if (state.has("expression")) {
            ed.putString(KEY_EXPRESSION, clip(state.optString("expression", "calm"), 32));
        }
        if (state.has("status")) {
            ed.putString(KEY_STATUS, clip(state.optString("status", "idle"), 32));
        }

        if (state.has("activeMission")) {
            JSONObject mission = state.optJSONObject("activeMission");
            if (mission != null) {
                String mTitle = clip(mission.optString("title", ""), 80);
                ed.putString(KEY_MISSION_TITLE, mTitle);
                if (!mTitle.isEmpty()) {
                    ed.putString(KEY_ACTIVE_OBJECTIVE_TITLE, mTitle);
                }
                int done = mission.optInt("doneSteps", -1);
                int total = mission.optInt("totalSteps", -1);
                ed.putString(
                        KEY_MISSION_PROGRESS,
                        done >= 0 && total > 0 ? (done + "/" + total) : "")
                        .putInt(KEY_MISSION_DONE_STEPS, Math.max(0, done))
                        .putInt(KEY_MISSION_TOTAL_STEPS, Math.max(0, total));
            } else {
                ed.putString(KEY_MISSION_TITLE, "")
                        .putString(KEY_MISSION_PROGRESS, "")
                        .putInt(KEY_MISSION_DONE_STEPS, 0)
                        .putInt(KEY_MISSION_TOTAL_STEPS, 0);
            }
        } else if (state.has("activeMissionTitle")) {
            String mTitle = clip(state.optString("activeMissionTitle", ""), 80);
            ed.putString(KEY_MISSION_TITLE, mTitle);
            if (!mTitle.isEmpty()) {
                ed.putString(KEY_ACTIVE_OBJECTIVE_TITLE, mTitle);
            }
        }
        if (state.has("activeObjectiveTitle")) {
            ed.putString(
                    KEY_ACTIVE_OBJECTIVE_TITLE, clip(state.optString("activeObjectiveTitle", ""), 100));
        }
        if (state.has("pendingHandoffTitle")) {
            ed.putString(
                    KEY_PENDING_HANDOFF_TITLE, clip(state.optString("pendingHandoffTitle", ""), 100));
        }

        if (state.has("pendingApprovalsCount")) {
            ed.putInt(KEY_APPROVALS_COUNT, Math.max(0, state.optInt("pendingApprovalsCount", 0)));
        }
        JSONArray approvals = state.optJSONArray("pendingApprovals");
        if (approvals != null) {
            if (!state.has("pendingApprovalsCount")) {
                ed.putInt(KEY_APPROVALS_COUNT, approvals.length());
            }
            if (approvals.length() > 0) {
                JSONObject first = approvals.optJSONObject(0);
                if (first != null) {
                    ed.putString(KEY_APPROVAL_ID, clip(first.optString("id", ""), 48));
                    String title = first.optString("title", first.optString("summary", ""));
                    ed.putString(KEY_APPROVAL_TITLE, clip(title, 80));
                    boolean pcOnly =
                            first.optBoolean("pcOnly", false)
                                    || first.optBoolean("sensitive", false)
                                    || first.optBoolean("missionResume", false);
                    ed.putBoolean(KEY_APPROVAL_PC_ONLY, pcOnly);
                }
            } else {
                ed.putString(KEY_APPROVAL_ID, "")
                        .putString(KEY_APPROVAL_TITLE, "")
                        .putBoolean(KEY_APPROVAL_PC_ONLY, false);
            }
        } else if (state.has("pendingApprovalId")) {
            ed.putString(KEY_APPROVAL_ID, clip(state.optString("pendingApprovalId", ""), 48));
            ed.putString(KEY_APPROVAL_TITLE, clip(state.optString("pendingApprovalTitle", ""), 80));
            ed.putBoolean(
                    KEY_APPROVAL_PC_ONLY,
                    state.optBoolean("pendingApprovalPcOnly", false));
        }

        if (state.has("dndActive")) ed.putBoolean(KEY_DND_ACTIVE, state.optBoolean("dndActive", false));
        if (state.has("gameActive")) {
            ed.putBoolean(KEY_GAME_ACTIVE, state.optBoolean("gameActive", false));
        }
        if (state.has("gameName")) ed.putString(KEY_GAME_NAME, clip(state.optString("gameName", ""), 48));

        if (state.has("pendingRecoveryCount")
                || state.has("recoveryProposals")
                || state.has("pendingRecoverySummary")) {
            int recoveryCount = Math.max(0, state.optInt("pendingRecoveryCount", 0));
            JSONObject firstRecovery = null;
            JSONArray recoveryList = state.optJSONArray("recoveryProposals");
            if (recoveryList != null) {
                for (int i = 0; i < recoveryList.length(); i++) {
                    JSONObject cand = recoveryList.optJSONObject(i);
                    if (cand == null) continue;
                    String st = cand.optString("status", "pending");
                    if (st.isEmpty() || "pending".equals(st)) {
                        firstRecovery = cand;
                        break;
                    }
                }
                if (!state.has("pendingRecoveryCount")) {
                    recoveryCount = recoveryList.length();
                }
            }
            if (firstRecovery == null) {
                firstRecovery = state.optJSONObject("pendingRecoverySummary");
                if (firstRecovery != null && recoveryCount == 0) {
                    recoveryCount = 1;
                }
            }
            ed.putInt(KEY_RECOVERY_COUNT, recoveryCount);
            if (firstRecovery != null && recoveryCount > 0) {
                int stepNum = Math.max(1, firstRecovery.optInt("stepNumber", 1));
                int totalSteps = Math.max(stepNum, firstRecovery.optInt("totalSteps", stepNum));
                int attempt = Math.max(1, Math.min(2, firstRecovery.optInt("recoveryAttempt", 1)));
                int maxAttempts = Math.max(1, Math.min(2, firstRecovery.optInt("maxAttempts", 2)));
                boolean pcOnly =
                        firstRecovery.optBoolean("pcOnly", false)
                                || firstRecovery.optBoolean("sensitive", false);
                String failedTitle = clip(firstRecovery.optString("failedStepTitle", ""), 120);
                String proposedTitle = clip(firstRecovery.optString("proposedStepTitle", ""), 120);
                String stepDetail = !proposedTitle.isEmpty() ? proposedTitle : failedTitle;
                String recoveryStepLabel =
                        "Step "
                                + stepNum
                                + " ("
                                + attempt
                                + "/"
                                + maxAttempts
                                + ")"
                                + (stepDetail.isEmpty() ? "" : (": " + stepDetail))
                                + (pcOnly ? " · PC-only" : "");
                ed.putString(
                                KEY_RECOVERY_PROPOSAL_ID,
                                clip(firstRecovery.optString("proposalId", ""), 80))
                        .putInt(KEY_RECOVERY_STEP_NUMBER, stepNum)
                        .putInt(KEY_RECOVERY_TOTAL_STEPS, totalSteps)
                        .putString(KEY_RECOVERY_FAILED_TITLE, failedTitle)
                        .putString(KEY_RECOVERY_PROPOSED_TITLE, proposedTitle)
                        .putString(KEY_PENDING_RECOVERY_STEP, clip(recoveryStepLabel, 140))
                        .putInt(KEY_RECOVERY_ATTEMPT, attempt)
                        .putInt(KEY_RECOVERY_MAX_ATTEMPTS, maxAttempts)
                        .putBoolean(KEY_RECOVERY_PC_ONLY, pcOnly);
            } else {
                ed.putString(KEY_RECOVERY_PROPOSAL_ID, "")
                        .putInt(KEY_RECOVERY_STEP_NUMBER, 0)
                        .putInt(KEY_RECOVERY_TOTAL_STEPS, 0)
                        .putString(KEY_RECOVERY_FAILED_TITLE, "")
                        .putString(KEY_RECOVERY_PROPOSED_TITLE, "")
                        .putString(KEY_PENDING_RECOVERY_STEP, "")
                        .putInt(KEY_RECOVERY_ATTEMPT, 0)
                        .putInt(KEY_RECOVERY_MAX_ATTEMPTS, 2)
                        .putBoolean(KEY_RECOVERY_PC_ONLY, false);
            }
        }

        JSONObject presence = state.optJSONObject("presence");
        if (presence != null) {
            ed.putString(KEY_PRESENCE_STATE, clip(presence.optString("state", "unknown"), 16));
        } else if (state.has("presenceState")) {
            ed.putString(KEY_PRESENCE_STATE, clip(state.optString("presenceState", "unknown"), 16));
        }

        if (state.has("unreadNotifications")) {
            ed.putInt(KEY_UNREAD_NOTIFS, Math.max(0, state.optInt("unreadNotifications", 0)));
        }
        if (state.has("queuedNotifications")) {
            ed.putInt(KEY_QUEUED_NOTIFS, Math.max(0, state.optInt("queuedNotifications", 0)));
        }
        ed.putBoolean(KEY_ONLINE, state.optBoolean("online", true));
        ed.putLong(KEY_UPDATED_AT, System.currentTimeMillis());
        ed.apply();
    }

    static void updateMood(Context context, String mood, String expression) {
        prefs(context)
                .edit()
                .putString(KEY_MOOD, clip(mood, 32))
                .putString(KEY_EXPRESSION, clip(expression, 32))
                .putBoolean(KEY_ONLINE, true)
                .putLong(KEY_UPDATED_AT, System.currentTimeMillis())
                .apply();
    }

    static void markOffline(Context context) {
        prefs(context)
                .edit()
                .putBoolean(KEY_ONLINE, false)
                .putString(KEY_STATUS, "offline")
                .putLong(KEY_UPDATED_AT, System.currentTimeMillis())
                .apply();
    }

    static void noteApprovalAnswered(Context context, String approvalId) {
        SharedPreferences p = prefs(context);
        int count = Math.max(0, p.getInt(KEY_APPROVALS_COUNT, 0) - 1);
        SharedPreferences.Editor ed = p.edit().putInt(KEY_APPROVALS_COUNT, count);
        if (approvalId != null && approvalId.equals(p.getString(KEY_APPROVAL_ID, ""))) {
            ed.putString(KEY_APPROVAL_ID, "")
                    .putString(KEY_APPROVAL_TITLE, "")
                    .putBoolean(KEY_APPROVAL_PC_ONLY, false);
        }
        ed.putLong(KEY_UPDATED_AT, System.currentTimeMillis()).apply();
    }

    static void markApprovalPcOnly(Context context, String approvalId) {
        SharedPreferences p = prefs(context);
        SharedPreferences.Editor ed = p.edit().putBoolean(KEY_APPROVAL_PC_ONLY, true);
        if (approvalId != null && !approvalId.isEmpty() && p.getString(KEY_APPROVAL_ID, "").isEmpty()) {
            ed.putString(KEY_APPROVAL_ID, clip(approvalId, 48));
        }
        ed.putLong(KEY_UPDATED_AT, System.currentTimeMillis()).apply();
    }

    static void noteRecoveryAnswered(Context context, String proposalId) {
        SharedPreferences p = prefs(context);
        int count = Math.max(0, p.getInt(KEY_RECOVERY_COUNT, 0) - 1);
        SharedPreferences.Editor ed = p.edit().putInt(KEY_RECOVERY_COUNT, count);
        if (proposalId != null && proposalId.equals(p.getString(KEY_RECOVERY_PROPOSAL_ID, ""))) {
            ed.putString(KEY_RECOVERY_PROPOSAL_ID, "")
                    .putInt(KEY_RECOVERY_STEP_NUMBER, 0)
                    .putInt(KEY_RECOVERY_TOTAL_STEPS, 0)
                    .putString(KEY_RECOVERY_FAILED_TITLE, "")
                    .putString(KEY_RECOVERY_PROPOSED_TITLE, "")
                    .putString(KEY_PENDING_RECOVERY_STEP, "")
                    .putInt(KEY_RECOVERY_ATTEMPT, 0)
                    .putBoolean(KEY_RECOVERY_PC_ONLY, false);
        }
        ed.putLong(KEY_UPDATED_AT, System.currentTimeMillis()).apply();
    }

    static void markRecoveryPcOnly(Context context, String proposalId) {
        SharedPreferences p = prefs(context);
        SharedPreferences.Editor ed = p.edit().putBoolean(KEY_RECOVERY_PC_ONLY, true);
        if (proposalId != null
                && !proposalId.isEmpty()
                && p.getString(KEY_RECOVERY_PROPOSAL_ID, "").isEmpty()) {
            ed.putString(KEY_RECOVERY_PROPOSAL_ID, clip(proposalId, 80));
        }
        String step = nonNull(p.getString(KEY_PENDING_RECOVERY_STEP, ""), "");
        if (!step.isEmpty() && !step.contains("PC-only")) {
            ed.putString(KEY_PENDING_RECOVERY_STEP, clip(step + " · PC-only", 140));
        }
        ed.putLong(KEY_UPDATED_AT, System.currentTimeMillis()).apply();
    }

    static void updatePendingHandoff(
            Context context, String ticketId, String title, String missionTitle, long expiresAtMs) {
        String effectiveTitle =
                (title != null && !title.trim().isEmpty())
                        ? title
                        : (missionTitle == null ? "" : missionTitle);
        prefs(context)
                .edit()
                .putString(KEY_PENDING_HANDOFF_ID, clip(ticketId, 96))
                .putString(KEY_PENDING_HANDOFF_TITLE, clip(effectiveTitle, 100))
                .putString(KEY_PENDING_HANDOFF_MISSION, clip(missionTitle, 80))
                .putLong(KEY_PENDING_HANDOFF_EXPIRES_AT, Math.max(0L, expiresAtMs))
                .apply();
    }

    static void clearPendingHandoff(Context context) {
        prefs(context)
                .edit()
                .remove(KEY_PENDING_HANDOFF_ID)
                .remove(KEY_PENDING_HANDOFF_TITLE)
                .remove(KEY_PENDING_HANDOFF_MISSION)
                .remove(KEY_PENDING_HANDOFF_EXPIRES_AT)
                .apply();
    }

    static boolean isPttSpokenReplyEnabled(Context context) {
        return prefs(context).getBoolean(KEY_PTT_SPOKEN_REPLY_ENABLED, false);
    }

    static void setPttSpokenReplyEnabled(Context context, boolean enabled) {
        prefs(context).edit().putBoolean(KEY_PTT_SPOKEN_REPLY_ENABLED, enabled).apply();
    }

    static boolean isEdgeFlagshipOptIn(Context context) {
        return context != null && prefs(context).getBoolean(KEY_EDGE_FLAGSHIP_OPT_IN, false);
    }

    static void setEdgeFlagshipOptIn(Context context, boolean enabled) {
        if (context == null) return;
        prefs(context).edit().putBoolean(KEY_EDGE_FLAGSHIP_OPT_IN, enabled).apply();
    }

    static boolean isLiveBubbleEnabled(Context context) {
        return context != null && prefs(context).getBoolean(KEY_LIVE_BUBBLE_ENABLED, false);
    }

    static void setLiveBubbleEnabled(Context context, boolean enabled) {
        if (context == null) return;
        prefs(context).edit().putBoolean(KEY_LIVE_BUBBLE_ENABLED, enabled).apply();
    }

    static void updateQueuedTurnCount(Context context, int queuedCount) {
        prefs(context).edit().putInt(KEY_QUEUED_TURN_COUNT, Math.max(0, queuedCount)).apply();
    }

    static OfflineContextSummary refreshOfflineCache(Context context) {
        int queued = OfflineTurnQueue.pendingCount(context);
        File modelFile = OnDeviceLlmEngine.findModelFile(context);
        boolean ready = modelFile != null;
        String label = formatShortModelLabel(modelFile);
        prefs(context)
                .edit()
                .putInt(KEY_QUEUED_TURN_COUNT, Math.max(0, queued))
                .putBoolean(KEY_MODEL_READY, ready)
                .putString(KEY_MODEL_LABEL, label)
                .apply();
        return readOfflineContextSummary(context);
    }

    static OfflineContextSummary readOfflineContextSummary(Context context) {
        SharedPreferences p = prefs(context);
        String objective = nonNull(p.getString(KEY_ACTIVE_OBJECTIVE_TITLE, ""), "");
        if (objective.isEmpty()) {
            objective = nonNull(p.getString(KEY_MISSION_TITLE, ""), "");
        }
        String recoveryStep = nonNull(p.getString(KEY_PENDING_RECOVERY_STEP, ""), "");
        if (recoveryStep.isEmpty() && p.getInt(KEY_RECOVERY_COUNT, 0) > 0) {
            int stepNum = Math.max(1, p.getInt(KEY_RECOVERY_STEP_NUMBER, 1));
            int attempt = Math.max(1, p.getInt(KEY_RECOVERY_ATTEMPT, 1));
            int max = Math.max(1, p.getInt(KEY_RECOVERY_MAX_ATTEMPTS, 2));
            String proposed = nonNull(p.getString(KEY_RECOVERY_PROPOSED_TITLE, ""), "");
            String failed = nonNull(p.getString(KEY_RECOVERY_FAILED_TITLE, ""), "");
            String detail = !proposed.isEmpty() ? proposed : failed;
            recoveryStep =
                    "Step "
                            + stepNum
                            + " ("
                            + attempt
                            + "/"
                            + max
                            + ")"
                            + (detail.isEmpty() ? "" : (": " + detail))
                            + (p.getBoolean(KEY_RECOVERY_PC_ONLY, false) ? " · PC-only" : "");
        }
        String handoffTitle = nonNull(p.getString(KEY_PENDING_HANDOFF_TITLE, ""), "");
        if (handoffTitle.isEmpty()) {
            handoffTitle = nonNull(p.getString(KEY_PENDING_HANDOFF_MISSION, ""), "");
        }
        int queued = Math.max(0, p.getInt(KEY_QUEUED_TURN_COUNT, OfflineTurnQueue.pendingCount(context)));
        boolean ready = p.getBoolean(KEY_MODEL_READY, false);
        String label = nonNull(p.getString(KEY_MODEL_LABEL, ""), "");
        if (label.isEmpty() && ready) label = "SmolLM2-135M";
        return new OfflineContextSummary(
                objective, recoveryStep, handoffTitle, queued, ready, label);
    }

    static String formatShortModelLabel(File modelFile) {
        if (modelFile == null) return "";
        String name = modelFile.getName();
        if (name.contains("SmolLM2-135M")) return "SmolLM2-135M";
        int idx = name.indexOf("-Instruct");
        if (idx > 0) return name.substring(0, idx);
        if (name.endsWith(".gguf") && name.length() > 5) {
            return name.substring(0, name.length() - 5);
        }
        return clip(name, 40);
    }

    static boolean isNotifForwardEnabled(Context context) {
        return prefs(context).getBoolean(KEY_NOTIF_FORWARD_ENABLED, false);
    }

    static void setNotifForwardConfig(
            Context context, boolean enabled, String allowlistCsv, String denylistCsv) {
        SharedPreferences.Editor ed = prefs(context).edit().putBoolean(KEY_NOTIF_FORWARD_ENABLED, enabled);
        if (allowlistCsv != null) ed.putString(KEY_NOTIF_ALLOWLIST, clip(allowlistCsv, 1000));
        if (denylistCsv != null) ed.putString(KEY_NOTIF_DENYLIST, clip(denylistCsv, 1000));
        ed.apply();
    }

    static boolean isPresenceEnabled(Context context) {
        return prefs(context).getBoolean(KEY_PRESENCE_ENABLED, false);
    }

    static boolean isBackgroundLocationDisclosureAccepted(Context context) {
        return prefs(context).getBoolean(KEY_BG_LOCATION_DISCLOSURE_ACCEPTED, false);
    }

    static void setBackgroundLocationDisclosureAccepted(Context context, boolean accepted) {
        prefs(context).edit().putBoolean(KEY_BG_LOCATION_DISCLOSURE_ACCEPTED, accepted).apply();
    }

    static void setPresenceConfig(
            Context context,
            boolean enabled,
            String homeSsid,
            String homeBssidHash,
            String homeBtName,
            long debounceMs) {
        SharedPreferences.Editor ed = prefs(context).edit().putBoolean(KEY_PRESENCE_ENABLED, enabled);
        if (homeSsid != null) ed.putString(KEY_PRESENCE_HOME_SSID, clip(homeSsid, 128));
        if (homeBssidHash != null) {
            ed.putString(KEY_PRESENCE_HOME_BSSID_HASH, clip(homeBssidHash, 64));
        }
        if (homeBtName != null) ed.putString(KEY_PRESENCE_HOME_BT, clip(homeBtName, 128));
        if (debounceMs >= 0L) ed.putLong(KEY_PRESENCE_DEBOUNCE_MS, Math.min(debounceMs, 120_000L));
        ed.apply();
    }

    static String nonNull(String value, String fallback) {
        return value == null ? fallback : value;
    }

    private static String clip(String raw, int max) {
        if (raw == null) return "";
        String t = raw.trim();
        return t.length() > max ? t.substring(0, max) : t;
    }
}
