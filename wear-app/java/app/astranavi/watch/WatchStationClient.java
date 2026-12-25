package app.astranavi.watch;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Base64;
import app.astranavi.core.QuestionFacts;
import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.UUID;
import java.util.regex.Pattern;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Certificate-pinned Station API client for Wear OS Watch Station matching Companion & R-5 Contracts:
 * - GET /api/companion/state (the whole question only for a device that is signed in)
 * - GET /api/handoff/pending (Bearer-only, zero thread prose)
 * - POST /api/handoff { action: "claim", ticketId, endpoint: "mobile" }
 * - POST /api/companion/approve (handling 401 fresh-biometric & 403 pc-only-approval)
 * - POST /api/companion/ptt (only with what lets this watch talk, see {@link WatchTalk})
 */
final class WatchStationClient {
    static final String PREFS = "watch_station";
    static final String KEY_ADDRESS = "address";
    static final String KEY_FINGERPRINT = "fingerprint";
    static final String KEY_TOKEN = "token";
    static final String KEY_SESSION = "session_token";
    static final String KEY_LAST_APPROVAL_ID = "last_approval_id";
    static final String KEY_LAST_APPROVAL_COUNT = "last_approval_count";
    static final String KEY_LAST_RECOVERY_ID = "last_recovery_id";
    static final String KEY_LAST_MISSION_TITLE = "last_mission_title";
    static final String KEY_LAST_UNREAD = "last_unread_notifs";
    static final String KEY_LAST_HANDOFF_ID = "last_handoff_id";
    static final String KEY_LAST_HANDOFF_TITLE = "last_handoff_title";

    /** How long the PC may take to answer what was said: her brain may have to wake up first. */
    private static final int WAIT_FOR_REPLY_MS = 25_000;

    private static final Pattern HANDOFF_TICKET_ID = Pattern.compile("^[A-Za-z0-9_-]{8,96}$");
    private static final Pattern RECOVERY_PROPOSAL_ID = Pattern.compile("^[A-Za-z0-9_:-]{6,80}$");
    private static final Pattern PAIRING_CODE = Pattern.compile("^[A-Za-z0-9_-]{6,64}$");
    private static final Pattern DEVICE_TOKEN = Pattern.compile("^[A-Za-z0-9_-]{20,128}$");

    static final class PairResult {
        final boolean ok;
        final int httpStatus;
        final String detail;
        final String errorCode;

        PairResult(boolean ok, int httpStatus, String detail, String errorCode) {
            this.ok = ok;
            this.httpStatus = httpStatus;
            this.detail = detail;
            this.errorCode = errorCode;
        }
    }

    static final class RecoveryCard {
        final String proposalId;
        final int stepNumber;
        final int totalSteps;
        final String failedStepTitle;
        final String proposedStepTitle;
        final int recoveryAttempt;
        final int maxAttempts;
        final boolean pcOnly;
        /** What the second try would run, and why the step failed. Empty when the PC did not say. */
        final String command;
        final String reason;
        /** What the PC has checked about it; null when it did not say. */
        final QuestionFacts facts;

        RecoveryCard(
                String proposalId,
                int stepNumber,
                int totalSteps,
                String failedStepTitle,
                String proposedStepTitle,
                int recoveryAttempt,
                int maxAttempts,
                boolean pcOnly,
                String command,
                String reason,
                QuestionFacts facts) {
            this.proposalId = proposalId;
            this.stepNumber = stepNumber;
            this.totalSteps = totalSteps;
            this.failedStepTitle = failedStepTitle;
            this.proposedStepTitle = proposedStepTitle;
            this.recoveryAttempt = recoveryAttempt;
            this.maxAttempts = maxAttempts;
            this.pcOnly = pcOnly;
            this.command = command;
            this.reason = reason;
            this.facts = facts;
        }
    }

    /** One question as the PC sends it to a signed-in device. */
    static final class ApprovalCard {
        static final ApprovalCard NONE = new ApprovalCard("", "", "", "", "", false, null);

        final String id;
        final String title;
        final String command;
        final String where;
        final String reason;
        final boolean pcOnly;
        /** What the PC has checked about it; null when it did not say. */
        final QuestionFacts facts;

        ApprovalCard(
                String id,
                String title,
                String command,
                String where,
                String reason,
                boolean pcOnly,
                QuestionFacts facts) {
            this.id = id;
            this.title = title;
            this.command = command;
            this.where = where;
            this.reason = reason;
            this.pcOnly = pcOnly;
            this.facts = facts;
        }
    }

    static final class CompanionState {
        final boolean online;
        final String mood;
        final String expression;
        final String status;
        final String activeMissionTitle;
        final int missionDoneSteps;
        final int missionTotalSteps;
        final int pendingApprovalsCount;
        final ApprovalCard approval;
        final int pendingRecoveryCount;
        final RecoveryCard pendingRecovery;
        final boolean dndActive;
        final int unreadNotifications;
        /** False with a PC that is too old to let a watch talk. */
        final boolean knowsTalk;

        CompanionState(
                boolean online,
                String mood,
                String expression,
                String status,
                String activeMissionTitle,
                int missionDoneSteps,
                int missionTotalSteps,
                int pendingApprovalsCount,
                ApprovalCard approval,
                int pendingRecoveryCount,
                RecoveryCard pendingRecovery,
                boolean dndActive,
                int unreadNotifications,
                boolean knowsTalk) {
            this.online = online;
            this.mood = mood;
            this.expression = expression;
            this.status = status;
            this.activeMissionTitle = activeMissionTitle;
            this.missionDoneSteps = Math.max(0, missionDoneSteps);
            this.missionTotalSteps = Math.max(0, missionTotalSteps);
            this.pendingApprovalsCount = pendingApprovalsCount;
            this.approval = approval;
            this.pendingRecoveryCount = pendingRecoveryCount;
            this.pendingRecovery = pendingRecovery;
            this.dndActive = dndActive;
            this.unreadNotifications = unreadNotifications;
            this.knowsTalk = knowsTalk;
        }

        static CompanionState offline() {
            return new CompanionState(
                    false,
                    "offline",
                    "offline",
                    "offline",
                    "",
                    0,
                    0,
                    0,
                    ApprovalCard.NONE,
                    0,
                    null,
                    false,
                    0,
                    true);
        }
    }

    static final class HandoffCard {
        final String id;
        final String title;
        final String missionTitle;
        final String missionId;
        final String from;
        final String to;
        final long createdAt;
        final long expiresAt;

        HandoffCard(
                String id,
                String title,
                String missionTitle,
                String missionId,
                String from,
                String to,
                long createdAt,
                long expiresAt) {
            this.id = id;
            this.title = title;
            this.missionTitle = missionTitle;
            this.missionId = missionId;
            this.from = from;
            this.to = to;
            this.createdAt = createdAt;
            this.expiresAt = expiresAt;
        }
    }

    static final class HandoffClaimResult {
        final boolean ok;
        final int httpStatus;
        final String summary;
        final String missionTitle;
        final String error;

        HandoffClaimResult(
                boolean ok, int httpStatus, String summary, String missionTitle, String error) {
            this.ok = ok;
            this.httpStatus = httpStatus;
            this.summary = summary;
            this.missionTitle = missionTitle;
            this.error = error;
        }
    }

    static final class PttResult {
        final boolean ok;
        final int httpStatus;
        final String transcript;
        final String reply;
        final String mood;
        final String error;

        PttResult(
                boolean ok,
                int httpStatus,
                String transcript,
                String reply,
                String mood,
                String error) {
            this.ok = ok;
            this.httpStatus = httpStatus;
            this.transcript = transcript;
            this.reply = reply;
            this.mood = mood;
            this.error = error;
        }
    }

    static final class ApprovalResult {
        final boolean ok;
        final int httpStatus;
        final String detail;
        final String errorCode;

        ApprovalResult(boolean ok, int httpStatus, String detail, String errorCode) {
            this.ok = ok;
            this.httpStatus = httpStatus;
            this.detail = detail;
            this.errorCode = errorCode;
        }
    }

    private WatchStationClient() {}

    static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    /** Whether the watch has been introduced to a PC. */
    static boolean isPaired(Context context) {
        SharedPreferences p = prefs(context);
        String token = WatchTokenVault.getToken(p, KEY_TOKEN);
        return p.getString(KEY_ADDRESS, null) != null && token != null && !token.isEmpty();
    }

    /**
     * Exchanges a short-lived pairing code over certificate-pinned TLS (`POST /pair`) and seals
     * the returned device token inside AndroidKeyStore via {@link WatchTokenVault}.
     * Fails closed without persisting plaintext tokens if validation or keystore sealing fails.
     */
    static PairResult pairWithCode(
            Context context, String address, String fingerprint, String code, String deviceName) {
        if (context == null) {
            return new PairResult(false, 0, "", "no-context");
        }
        String cleanAddr = address == null ? "" : address.trim();
        String normFp =
                fingerprint == null
                        ? ""
                        : fingerprint.replace(":", "").replace(" ", "").trim().toUpperCase(Locale.ROOT);
        String cleanCode = code == null ? "" : code.replaceAll("\\s+", "");
        if (!WatchPinnedTls.isHomeAddress(cleanAddr) || !normFp.matches("^[0-9A-F]{64}$")) {
            return new PairResult(false, 400, context.getString(R.string.pair_wrong_place), "invalid-target");
        }
        if (!PAIRING_CODE.matcher(cleanCode).matches()) {
            return new PairResult(false, 400, context.getString(R.string.pair_wrong_code), "invalid-code");
        }
        String safeName =
                deviceName == null || deviceName.trim().isEmpty()
                        ? "Wear OS Watch"
                        : deviceName.trim().substring(0, Math.min(deviceName.trim().length(), 48));
        HttpsURLConnection conn = null;
        try {
            byte[] payload =
                    new JSONObject()
                            .put("code", cleanCode)
                            .put("name", safeName)
                            .toString()
                            .getBytes(StandardCharsets.UTF_8);
            conn = WatchPinnedTls.openPinned(cleanAddr, normFp, "/pair");
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("Accept", "application/json");
            conn.setFixedLengthStreamingMode(payload.length);
            try (OutputStream out = conn.getOutputStream()) {
                out.write(payload);
            }
            int status = conn.getResponseCode();
            if (status < 200 || status >= 300) {
                return new PairResult(
                        false,
                        status,
                        context.getString(R.string.pair_wrong_code),
                        "http-" + status);
            }
            String token = parseField(readBody(conn), "token");
            if (!DEVICE_TOKEN.matcher(token).matches()) {
                return new PairResult(false, 502, context.getString(R.string.problem_other), "invalid-token");
            }
            SharedPreferences p = prefs(context);
            if (!WatchTokenVault.putToken(p, KEY_TOKEN, token)) {
                return new PairResult(
                        false, 0, context.getString(R.string.pair_not_kept), "keystore-error");
            }
            WatchTokenVault.clearToken(p, KEY_SESSION);
            WatchTalk.forget(p);
            p.edit()
                    .putString(KEY_ADDRESS, cleanAddr)
                    .putString(KEY_FINGERPRINT, normFp)
                    .apply();
            return new PairResult(true, status, context.getString(R.string.pair_ready), "");
        } catch (Exception err) {
            return new PairResult(
                    false,
                    0,
                    context.getString(R.string.problem_no_answer),
                    "network");
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    static CompanionState fetchState(Context context) {
        SharedPreferences p = prefs(context);
        String address = p.getString(KEY_ADDRESS, null);
        String fp = p.getString(KEY_FINGERPRINT, null);
        String token = WatchTokenVault.getToken(p, KEY_TOKEN);
        String talk = WatchTalk.token(context);
        String session = talk.isEmpty() ? WatchTokenVault.getToken(p, KEY_SESSION) : talk;
        if (address == null || fp == null || token == null || token.isEmpty()) {
            return CompanionState.offline();
        }
        HttpsURLConnection conn = null;
        try {
            conn = WatchPinnedTls.openPinned(address, fp, "/api/companion/state");
            conn.setRequestMethod("GET");
            conn.setRequestProperty("Authorization", "Bearer " + token);
            if (session != null && session.matches("^[A-Za-z0-9_-]{40,50}$")) {
                conn.setRequestProperty("X-Session", session);
            }
            conn.setRequestProperty("Accept", "application/json");
            int status = conn.getResponseCode();
            if (status != 200) return CompanionState.offline();

            JSONObject json = new JSONObject(readBody(conn));
            String mood = json.optString("mood", "neutral");
            String expression = json.optString("expression", "calm");
            String state = json.optString("status", "idle");
            JSONObject mission = json.optJSONObject("activeMission");
            String missionTitle = mission == null ? "" : mission.optString("title", "");
            int missionDone = mission == null ? 0 : Math.max(0, mission.optInt("doneSteps", 0));
            int missionTotal = mission == null ? 0 : Math.max(0, mission.optInt("totalSteps", 0));
            int approvalsCount = Math.max(0, json.optInt("pendingApprovalsCount", 0));
            ApprovalCard approval = ApprovalCard.NONE;
            JSONArray approvals = json.optJSONArray("pendingApprovals");
            if (approvals != null && approvals.length() > 0) {
                JSONObject first = approvals.optJSONObject(0);
                if (first != null) {
                    approval =
                            new ApprovalCard(
                                    first.optString("id", ""),
                                    first.optString("title", first.optString("summary", "")),
                                    first.optString("command", ""),
                                    first.optString("where", ""),
                                    first.optString("reason", ""),
                                    QuestionFacts.onlyAtPc(first),
                                    QuestionFacts.of(first));
                }
                if (approvalsCount == 0) approvalsCount = approvals.length();
            }
            int pendingRecoveryCount = Math.max(0, json.optInt("pendingRecoveryCount", 0));
            RecoveryCard pendingRecovery = null;
            JSONObject rawRecovery = null;
            JSONArray recoveryArr = json.optJSONArray("recoveryProposals");
            if (recoveryArr != null) {
                for (int i = 0; i < recoveryArr.length(); i++) {
                    JSONObject cand = recoveryArr.optJSONObject(i);
                    if (cand == null) continue;
                    String st = cand.optString("status", "pending");
                    if (st.isEmpty() || "pending".equals(st)) {
                        rawRecovery = cand;
                        break;
                    }
                }
                if (pendingRecoveryCount == 0 && rawRecovery != null) {
                    pendingRecoveryCount = recoveryArr.length();
                }
            }
            if (rawRecovery == null) {
                rawRecovery = json.optJSONObject("pendingRecoverySummary");
                if (rawRecovery != null && pendingRecoveryCount == 0) {
                    pendingRecoveryCount = 1;
                }
            }
            if (rawRecovery != null && pendingRecoveryCount > 0) {
                String propId = rawRecovery.optString("proposalId", "").trim();
                if (RECOVERY_PROPOSAL_ID.matcher(propId).matches()) {
                    int stepNum = Math.max(1, rawRecovery.optInt("stepNumber", 1));
                    int totalSteps = Math.max(stepNum, rawRecovery.optInt("totalSteps", stepNum));
                    int attempt = Math.max(1, Math.min(2, rawRecovery.optInt("recoveryAttempt", 1)));
                    int maxAtt = Math.max(1, Math.min(2, rawRecovery.optInt("maxAttempts", 2)));
                    pendingRecovery =
                            new RecoveryCard(
                                    propId,
                                    stepNum,
                                    totalSteps,
                                    rawRecovery.optString("failedStepTitle", "").trim(),
                                    rawRecovery.optString("proposedStepTitle", "").trim(),
                                    attempt,
                                    maxAtt,
                                    QuestionFacts.onlyAtPc(rawRecovery),
                                    rawRecovery.optString("proposedCommandPreview", ""),
                                    rawRecovery.optString("failureReason", "").trim(),
                                    QuestionFacts.of(rawRecovery));
                }
            }
            // Ended on the PC, on the phone, or by itself: the watch says so before anyone speaks.
            if (!talk.isEmpty() && !json.optBoolean("mayTalk", true)) {
                WatchTalk.ended(context, talk);
            }
            boolean dnd = json.optBoolean("dndActive", false);
            int unread = Math.max(0, json.optInt("unreadNotifications", 0));
            CompanionState cs =
                    new CompanionState(
                            true,
                            mood,
                            expression,
                            state,
                            missionTitle,
                            missionDone,
                            missionTotal,
                            approvalsCount,
                            approval,
                            pendingRecoveryCount,
                            pendingRecovery,
                            dnd,
                            unread,
                            json.has("mayTalk"));
            return cs;
        } catch (Exception err) {
            return CompanionState.offline();
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    /**
     * Polls GET /api/handoff/pending over pinned TLS (Bearer-only, zero thread prose).
     */
    static HandoffCard fetchPendingHandoff(Context context) {
        SharedPreferences p = prefs(context);
        String address = p.getString(KEY_ADDRESS, null);
        String fp = p.getString(KEY_FINGERPRINT, null);
        String token = WatchTokenVault.getToken(p, KEY_TOKEN);
        if (address == null || fp == null || token == null || token.isEmpty()) {
            return null;
        }
        HttpsURLConnection conn = null;
        try {
            conn = WatchPinnedTls.openPinned(address, fp, "/api/handoff/pending");
            conn.setRequestMethod("GET");
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setRequestProperty("Accept", "application/json");
            int status = conn.getResponseCode();
            if (status != 200) return null;
            JSONObject json = new JSONObject(readBody(conn));
            JSONObject card = json.optJSONObject("pending");
            if (card == null) {
                JSONArray tickets = json.optJSONArray("tickets");
                if (tickets != null && tickets.length() > 0) {
                    card = tickets.optJSONObject(0);
                }
            }
            if (card == null) return null;
            String id = card.optString("id", "").trim();
            if (!HANDOFF_TICKET_ID.matcher(id).matches()) return null;
            long expiresAt = card.optLong("expiresAt", 0L);
            if (expiresAt > 0L && expiresAt <= System.currentTimeMillis()) return null;
            return new HandoffCard(
                    id,
                    card.optString("title", "").trim(),
                    card.optString("missionTitle", "").trim(),
                    card.optString("missionId", "").trim(),
                    card.optString("from", "desktop"),
                    card.optString("to", "mobile"),
                    card.optLong("createdAt", 0L),
                    expiresAt);
        } catch (Exception err) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    static HandoffClaimResult claimHandoff(Context context, String ticketId) {
        if (ticketId == null || !HANDOFF_TICKET_ID.matcher(ticketId).matches()) {
            return new HandoffClaimResult(false, 400, "", "", context.getString(R.string.problem_other));
        }
        SharedPreferences p = prefs(context);
        String address = p.getString(KEY_ADDRESS, null);
        String fp = p.getString(KEY_FINGERPRINT, null);
        String token = WatchTokenVault.getToken(p, KEY_TOKEN);
        String session = WatchTokenVault.getToken(p, KEY_SESSION);
        if (address == null || fp == null || token == null || token.isEmpty()) {
            return new HandoffClaimResult(false, 0, "", "", context.getString(R.string.problem_unpaired));
        }
        HttpsURLConnection conn = null;
        try {
            byte[] payload =
                    new JSONObject()
                            .put("action", "claim")
                            .put("ticketId", ticketId)
                            .put("endpoint", "mobile")
                            .toString()
                            .getBytes(StandardCharsets.UTF_8);
            conn = WatchPinnedTls.openPinned(address, fp, "/api/handoff");
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            if (session != null && session.matches("^[A-Za-z0-9_-]{40,50}$")) {
                conn.setRequestProperty("X-Session", session);
            }
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("Accept", "application/json");
            conn.setFixedLengthStreamingMode(payload.length);
            try (OutputStream out = conn.getOutputStream()) {
                out.write(payload);
            }
            int status = conn.getResponseCode();
            if (status == 401) {
                WatchTokenVault.clearToken(p, KEY_SESSION);
                return new HandoffClaimResult(false, 401, "", "", context.getString(R.string.problem_sign_in));
            }
            if (status == 403 || status == 409) {
                int words = status == 403 ? R.string.go_on_at_pc : R.string.go_on_gone;
                return new HandoffClaimResult(false, status, "", "", context.getString(words));
            }
            if (status < 200 || status >= 300) {
                return new HandoffClaimResult(
                        false, status, "", "", context.getString(R.string.problem_other));
            }
            JSONObject json = new JSONObject(readBody(conn));
            JSONObject ticket = json.optJSONObject("ticket");
            JSONObject pinned = json.optJSONObject("pinnedMission");
            String summary = ticket == null ? "" : ticket.optString("summary", "").trim();
            String missionTitle =
                    pinned != null
                            ? pinned.optString("title", "").trim()
                            : (ticket == null ? "" : ticket.optString("missionTitle", "").trim());
            p.edit().remove(KEY_LAST_HANDOFF_ID).remove(KEY_LAST_HANDOFF_TITLE).apply();
            return new HandoffClaimResult(true, status, summary, missionTitle, null);
        } catch (Exception err) {
            return new HandoffClaimResult(
                    false, 0, "", "", context.getString(R.string.problem_no_answer));
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    static boolean shouldFallbackToPhoneRelay(int httpStatus) {
        return httpStatus == 0 || httpStatus == 401;
    }

    /**
     * Words go over the phone only when the PC could not be reached. When it said no, the phone's
     * own sign-in must not be the way around that.
     */
    static boolean mayGoOverPhone(PttResult direct) {
        return !direct.ok && direct.httpStatus == 0;
    }

    /** What the PC answered. The status is 0 when it did not. */
    static final class Answer {
        final int status;
        final JSONObject body;

        Answer(int status, JSONObject body) {
            this.status = status;
            this.body = body;
        }
    }

    static Answer post(Context context, String path, JSONObject body, String session) {
        SharedPreferences p = prefs(context);
        String address = p.getString(KEY_ADDRESS, null);
        String fp = p.getString(KEY_FINGERPRINT, null);
        String token = WatchTokenVault.getToken(p, KEY_TOKEN);
        if (address == null || fp == null || token == null || token.isEmpty()) {
            return new Answer(401, new JSONObject());
        }
        HttpsURLConnection conn = null;
        try {
            byte[] payload = body.toString().getBytes(StandardCharsets.UTF_8);
            conn = WatchPinnedTls.openPinned(address, fp, path);
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            if (!session.isEmpty()) conn.setRequestProperty("X-Session", session);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("Accept", "application/json");
            conn.setFixedLengthStreamingMode(payload.length);
            try (OutputStream out = conn.getOutputStream()) {
                out.write(payload);
            }
            int status = conn.getResponseCode();
            boolean ok = status >= 200 && status < 300;
            return new Answer(status, ok ? new JSONObject(readBody(conn)) : new JSONObject());
        } catch (Exception err) {
            return new Answer(0, new JSONObject());
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    static ApprovalResult respondApproval(Context context, String approvalId, boolean allow) {
        if (approvalId == null || !approvalId.matches("^[A-Za-z0-9_-]{16,40}$")) {
            return new ApprovalResult(false, 400, context.getString(R.string.problem_other), "invalid-id");
        }
        SharedPreferences p = prefs(context);
        String address = p.getString(KEY_ADDRESS, null);
        String fp = p.getString(KEY_FINGERPRINT, null);
        String token = WatchTokenVault.getToken(p, KEY_TOKEN);
        String session = WatchTokenVault.getToken(p, KEY_SESSION);
        if (address == null || fp == null || token == null || token.isEmpty()) {
            return new ApprovalResult(false, 0, context.getString(R.string.problem_unpaired), "unpaired");
        }
        HttpsURLConnection conn = null;
        try {
            byte[] payload =
                    new JSONObject()
                            .put("id", approvalId)
                            .put("allow", allow)
                            .toString()
                            .getBytes(StandardCharsets.UTF_8);
            conn = WatchPinnedTls.openPinned(address, fp, "/api/companion/approve");
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            if (session != null && session.matches("^[A-Za-z0-9_-]{40,50}$")) {
                conn.setRequestProperty("X-Session", session);
            }
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("Accept", "application/json");
            conn.setFixedLengthStreamingMode(payload.length);
            try (OutputStream out = conn.getOutputStream()) {
                out.write(payload);
            }
            int status = conn.getResponseCode();
            if (status == 401) {
                String errBody = readErrorBody(conn);
                String need = parseField(errBody, "need");
                WatchTokenVault.clearToken(p, KEY_SESSION);
                if ("fresh-biometric".equals(need)) {
                    return new ApprovalResult(
                            false, 401, context.getString(R.string.problem_sign_in), "fresh-biometric");
                }
                return new ApprovalResult(false, 401, context.getString(R.string.problem_sign_in), "sign-in");
            }
            if (status == 403) {
                String errBody = readErrorBody(conn);
                String code = parseField(errBody, "error");
                String structured = parseField(errBody, "code");
                if ("pc-only-approval".equals(code) || "PC_ONLY_ACTION_REJECTED".equals(structured)) {
                    return new ApprovalResult(false, 403, context.getString(R.string.ask_on_pc), "pc-only-approval");
                }
                return new ApprovalResult(false, 403, context.getString(R.string.problem_other), code);
            }
            if (status >= 200 && status < 300) {
                return new ApprovalResult(true, status, context.getString(allow ? R.string.ask_allowed : R.string.ask_refused), "");
            }
            return new ApprovalResult(
                    false, status, context.getString(R.string.problem_other), "http-" + status);
        } catch (Exception err) {
            return new ApprovalResult(
                    false, 0, context.getString(R.string.problem_no_answer), "network");
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    /**
     * Submits a cryptographically signed CrossDeviceApprovalToken to POST /api/continuity/approve
     * over certificate-pinned TLS. Strictly respects 403 PC_ONLY_ACTION_REJECTED fail-closed.
     */
    static ApprovalResult respondApprovalWithToken(
            Context context, String approvalId, boolean allow, JSONObject approvalToken) {
        if (approvalId == null || !RECOVERY_PROPOSAL_ID.matcher(approvalId.trim()).matches()) {
            return new ApprovalResult(false, 400, context.getString(R.string.problem_other), "invalid-id");
        }
        if (approvalToken == null) {
            return respondApproval(context, approvalId, allow);
        }
        String cleanId = approvalId.trim();
        SharedPreferences p = prefs(context);
        String address = p.getString(KEY_ADDRESS, null);
        String fp = p.getString(KEY_FINGERPRINT, null);
        String token = WatchTokenVault.getToken(p, KEY_TOKEN);
        String session = WatchTokenVault.getToken(p, KEY_SESSION);
        if (address == null || fp == null || token == null || token.isEmpty()) {
            return new ApprovalResult(false, 0, context.getString(R.string.problem_unpaired), "unpaired");
        }
        HttpsURLConnection conn = null;
        try {
            byte[] payload =
                    new JSONObject()
                            .put("approvalId", cleanId)
                            .put("allow", allow)
                            .put("endpoint", "watch")
                            .put("approvalToken", approvalToken)
                            .toString()
                            .getBytes(StandardCharsets.UTF_8);
            conn = WatchPinnedTls.openPinned(address, fp, "/api/continuity/approve");
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            if (session != null && session.matches("^[A-Za-z0-9_-]{40,50}$")) {
                conn.setRequestProperty("X-Session", session);
            }
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("Accept", "application/json");
            conn.setFixedLengthStreamingMode(payload.length);
            try (OutputStream out = conn.getOutputStream()) {
                out.write(payload);
            }
            int status = conn.getResponseCode();
            if (status == 401) {
                WatchTokenVault.clearToken(p, KEY_SESSION);
                return new ApprovalResult(false, 401, context.getString(R.string.problem_sign_in), "sign-in");
            }
            if (status == 403) {
                String errBody = readErrorBody(conn);
                String err = parseField(errBody, "error");
                String code = parseField(errBody, "code");
                if ("pc-only-approval".equals(err) || "PC_ONLY_ACTION_REJECTED".equals(code)) {
                    return new ApprovalResult(false, 403, context.getString(R.string.ask_on_pc), "pc-only-approval");
                }
                return new ApprovalResult(false, 403, context.getString(R.string.problem_other), code.isEmpty() ? err : code);
            }
            if (status >= 200 && status < 300) {
                return new ApprovalResult(true, status, context.getString(allow ? R.string.ask_allowed : R.string.ask_refused), "");
            }
            return new ApprovalResult(
                    false, status, context.getString(R.string.problem_other), "http-" + status);
        } catch (Exception err) {
            return new ApprovalResult(
                    false, 0, context.getString(R.string.problem_no_answer), "network");
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    /**
     * Broadcasts an instant cross-device notification dismissal from Wear OS via
     * POST /api/continuity/dismiss so Desktop, Phone, and Room Voice PE clear immediately.
     */
    static boolean sendContinuityDismiss(Context context, String notificationId) {
        if (context == null || notificationId == null) return false;
        String cleanId = notificationId.trim();
        if (!RECOVERY_PROPOSAL_ID.matcher(cleanId).matches()) return false;
        SharedPreferences p = prefs(context);
        String address = p.getString(KEY_ADDRESS, null);
        String fp = p.getString(KEY_FINGERPRINT, null);
        String token = WatchTokenVault.getToken(p, KEY_TOKEN);
        if (address == null || fp == null || token == null || token.isEmpty()) return false;
        HttpsURLConnection conn = null;
        try {
            byte[] payload =
                    new JSONObject()
                            .put("notificationId", cleanId)
                            .put("byEndpoint", "watch")
                            .toString()
                            .getBytes(StandardCharsets.UTF_8);
            conn = WatchPinnedTls.openPinned(address, fp, "/api/continuity/dismiss");
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("Accept", "application/json");
            conn.setFixedLengthStreamingMode(payload.length);
            try (OutputStream out = conn.getOutputStream()) {
                out.write(payload);
            }
            int status = conn.getResponseCode();
            return status >= 200 && status < 300;
        } catch (Exception ignored) {
            return false;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    /** Reports wrist-on Wear OS presence heartbeat to POST /api/continuity/presence. */
    static boolean sendWatchPresenceHeartbeat(Context context, boolean wristOn) {
        if (context == null) return false;
        SharedPreferences p = prefs(context);
        String address = p.getString(KEY_ADDRESS, null);
        String fp = p.getString(KEY_FINGERPRINT, null);
        String token = WatchTokenVault.getToken(p, KEY_TOKEN);
        if (address == null || fp == null || token == null || token.isEmpty()) return false;
        HttpsURLConnection conn = null;
        try {
            byte[] payload =
                    new JSONObject()
                            .put("endpoint", "watch")
                            .put("active", wristOn)
                            .put("wristOn", wristOn)
                            .toString()
                            .getBytes(StandardCharsets.UTF_8);
            conn = WatchPinnedTls.openPinned(address, fp, "/api/continuity/presence");
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("Accept", "application/json");
            conn.setFixedLengthStreamingMode(payload.length);
            try (OutputStream out = conn.getOutputStream()) {
                out.write(payload);
            }
            int status = conn.getResponseCode();
            return status >= 200 && status < 300;
        } catch (Exception ignored) {
            return false;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    static ApprovalResult respondRecovery(Context context, String proposalId, boolean allow) {
        if (proposalId == null || !RECOVERY_PROPOSAL_ID.matcher(proposalId.trim()).matches()) {
            return new ApprovalResult(false, 400, context.getString(R.string.problem_other), "invalid-id");
        }
        String cleanId = proposalId.trim();
        SharedPreferences p = prefs(context);
        String address = p.getString(KEY_ADDRESS, null);
        String fp = p.getString(KEY_FINGERPRINT, null);
        String token = WatchTokenVault.getToken(p, KEY_TOKEN);
        String session = WatchTokenVault.getToken(p, KEY_SESSION);
        if (address == null || fp == null || token == null || token.isEmpty()) {
            return new ApprovalResult(false, 0, context.getString(R.string.problem_unpaired), "unpaired");
        }
        HttpsURLConnection conn = null;
        try {
            byte[] payload =
                    new JSONObject()
                            .put("action", "decide_recovery")
                            .put("proposalId", cleanId)
                            .put("allow", allow)
                            .toString()
                            .getBytes(StandardCharsets.UTF_8);
            conn = WatchPinnedTls.openPinned(address, fp, "/api/mission/inbox/act");
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            if (session != null && session.matches("^[A-Za-z0-9_-]{40,50}$")) {
                conn.setRequestProperty("X-Session", session);
            }
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("Accept", "application/json");
            conn.setFixedLengthStreamingMode(payload.length);
            try (OutputStream out = conn.getOutputStream()) {
                out.write(payload);
            }
            int status = conn.getResponseCode();
            if (status == 401) {
                String errBody = readErrorBody(conn);
                String need = parseField(errBody, "need");
                WatchTokenVault.clearToken(p, KEY_SESSION);
                if ("fresh-biometric".equals(need)) {
                    return new ApprovalResult(
                            false, 401, context.getString(R.string.problem_sign_in), "fresh-biometric");
                }
                return new ApprovalResult(false, 401, context.getString(R.string.problem_sign_in), "sign-in");
            }
            if (status == 403) {
                String errBody = readErrorBody(conn);
                String code = parseField(errBody, "error");
                if ("pc-only-approval".equals(code)) {
                    return new ApprovalResult(false, 403, context.getString(R.string.ask_on_pc), "pc-only-approval");
                }
                return new ApprovalResult(false, 403, context.getString(R.string.problem_other), code);
            }
            if (status >= 200 && status < 300) {
                p.edit().remove(KEY_LAST_RECOVERY_ID).apply();
                return new ApprovalResult(true, status, context.getString(allow ? R.string.ask_allowed : R.string.ask_refused), "");
            }
            return new ApprovalResult(
                    false, status, context.getString(R.string.problem_other), "http-" + status);
        } catch (Exception err) {
            return new ApprovalResult(
                    false, 0, context.getString(R.string.problem_no_answer), "network");
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    /** Whether this watch has a sign-in of its own. Being allowed to talk is not one. */
    static boolean isSignedIn(Context context) {
        String session = WatchTokenVault.getToken(prefs(context), KEY_SESSION);
        return session != null && !session.isEmpty();
    }

    /** The PC this watch is paired with now, by its certificate. */
    static String pairedPc(Context context) {
        return prefs(context).getString(KEY_FINGERPRINT, "");
    }

    /** The PC takes words with the same id once, however often and whichever way they come. */
    static String newMessageId() {
        return UUID.randomUUID().toString();
    }

    /** @param pc the PC these words were said to; another one never gets them */
    static PttResult sendPushToTalkText(Context context, String text, String pc, String id) {
        if (text == null || text.trim().isEmpty()) {
            return new PttResult(false, 400, "", "", "neutral", context.getString(R.string.problem_other));
        }
        try {
            JSONObject body =
                    new JSONObject()
                            .put("id", id)
                            .put("text", text.trim())
                            .put("waitForReplyMs", WAIT_FOR_REPLY_MS);
            return postPttJson(context, body, pc);
        } catch (Exception err) {
            return new PttResult(false, 0, "", "", "neutral", context.getString(R.string.problem_other));
        }
    }

    static PttResult sendPushToTalkAudio(Context context, byte[] wavBytes, String pc) {
        if (wavBytes == null || wavBytes.length < 44) {
            return new PttResult(false, 400, "", "", "neutral", context.getString(R.string.talk_too_short));
        }
        try {
            JSONObject body =
                    new JSONObject()
                            .put("id", newMessageId())
                            .put("audioBase64", Base64.encodeToString(wavBytes, Base64.NO_WRAP))
                            .put("mimeType", "audio/wav")
                            .put("waitForReplyMs", WAIT_FOR_REPLY_MS);
            return postPttJson(context, body, pc);
        } catch (Exception err) {
            return new PttResult(false, 0, "", "", "neutral", context.getString(R.string.problem_other));
        }
    }

    private static PttResult postPttJson(Context context, JSONObject body, String pc) {
        SharedPreferences p = prefs(context);
        String address = p.getString(KEY_ADDRESS, null);
        String fp = p.getString(KEY_FINGERPRINT, null);
        String token = WatchTokenVault.getToken(p, KEY_TOKEN);
        String talk = WatchTalk.token(context);
        if (address == null || fp == null || token == null || token.isEmpty()) {
            return new PttResult(false, 401, "", "", "offline", context.getString(R.string.problem_unpaired));
        }
        if (!fp.equals(pc)) {
            return new PttResult(false, 409, "", "", "neutral", context.getString(R.string.problem_other_pc));
        }
        if (talk.isEmpty()) {
            return new PttResult(false, 401, "", "", "neutral", context.getString(R.string.allow_first));
        }
        byte[] payload = body.toString().getBytes(StandardCharsets.UTF_8);
        boolean asked = false;
        for (boolean again = false; ; again = true) {
            HttpsURLConnection conn = null;
            try {
                conn = WatchPinnedTls.openPinned(address, fp, "/api/companion/ptt");
                conn.setReadTimeout(WAIT_FOR_REPLY_MS + 10_000);
                conn.setRequestMethod("POST");
                conn.setDoOutput(true);
                conn.setRequestProperty("Authorization", "Bearer " + token);
                conn.setRequestProperty("X-Session", talk);
                conn.setRequestProperty("Content-Type", "application/json");
                conn.setRequestProperty("Accept", "application/json");
                conn.setFixedLengthStreamingMode(payload.length);
                try (OutputStream out = conn.getOutputStream()) {
                    out.write(payload);
                }
                asked = true;
                int status = conn.getResponseCode();
                if (status == 401) {
                    WatchTalk.ended(context, talk);
                    return new PttResult(false, 401, "", "", "neutral", context.getString(R.string.allow_first));
                }
                if (status < 200 || status >= 300) {
                    String need = parseField(readErrorBody(conn), "need");
                    return new PttResult(false, status, "", "", "neutral", context.getString(whyNot(status, need)));
                }
                JSONObject json = new JSONObject(readBody(conn));
                String transcript = json.optString("transcript", "");
                String reply = json.optString("reply", "");
                String mood = json.optString("mood", "happy");
                return new PttResult(true, status, transcript, reply, mood, null);
            } catch (Exception err) {
                // The PC may have the words and only its answer got lost: asked again, it repeats it.
                if (asked && !again) continue;
                // Written words stay in their field and are the same message when they go again.
                // Spoken ones are gone, and said once more they would be another one.
                boolean unsure = asked && body.has("audioBase64");
                int words = unsure ? R.string.talk_unanswered : R.string.problem_no_answer;
                return new PttResult(false, 0, "", "", "offline", context.getString(words));
            } finally {
                if (conn != null) conn.disconnect();
            }
        }
    }

    /** Why the PC does not take what was said. */
    private static int whyNot(int status, String need) {
        if ("speech-model".equals(need)) return R.string.talk_no_model;
        if (status == 422) return R.string.talk_unclear;
        return status == 429 ? R.string.talk_too_many : R.string.problem_other;
    }

    /** Room for many questions at once, each with a long command: one cut short cannot be read. */
    private static final int MOST_READ = 1_000_000;

    private static String readBody(HttpsURLConnection conn) throws Exception {
        StringBuilder sb = new StringBuilder();
        try (BufferedReader br =
                new BufferedReader(
                        new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
            char[] buf = new char[1024];
            int n;
            while ((n = br.read(buf)) != -1 && sb.length() < MOST_READ) {
                sb.append(buf, 0, n);
            }
        }
        return sb.toString();
    }

    private static String readErrorBody(HttpsURLConnection conn) {
        try {
            InputStream err = conn.getErrorStream();
            if (err == null) return "";
            StringBuilder sb = new StringBuilder();
            try (BufferedReader br =
                    new BufferedReader(new InputStreamReader(err, StandardCharsets.UTF_8))) {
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

    private static String parseField(String jsonText, String field) {
        if (jsonText == null || jsonText.isEmpty()) return "";
        try {
            return new JSONObject(jsonText).optString(field, "").trim();
        } catch (Exception ignored) {
            return "";
        }
    }
}
