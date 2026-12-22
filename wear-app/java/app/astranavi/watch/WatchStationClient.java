package app.astranavi.watch;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Base64;
import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.regex.Pattern;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Certificate-pinned Station API client for Wear OS Watch Station matching Companion & R-5 Contracts:
 * - GET /api/companion/state (including approval pcOnly flag)
 * - GET /api/handoff/pending (Bearer-only, zero thread prose)
 * - POST /api/handoff { action: "claim", ticketId, endpoint: "mobile" }
 * - POST /api/companion/approve (handling 401 fresh-biometric & 403 pc-only-approval)
 * - POST /api/companion/ptt
 */
final class WatchStationClient {
    static final String PREFS = "watch_station";
    static final String KEY_ADDRESS = "address";
    static final String KEY_FINGERPRINT = "fingerprint";
    static final String KEY_TOKEN = "token";
    static final String KEY_SESSION = "session_token";
    static final String KEY_LAST_APPROVAL_ID = "last_approval_id";
    static final String KEY_LAST_RECOVERY_ID = "last_recovery_id";
    static final String KEY_LAST_MISSION_TITLE = "last_mission_title";
    static final String KEY_LAST_UNREAD = "last_unread_notifs";
    static final String KEY_LAST_HANDOFF_ID = "last_handoff_id";
    static final String KEY_LAST_HANDOFF_TITLE = "last_handoff_title";
    static final String KEY_LAST_REPLY = "last_ptt_reply";
    static final String KEY_LAST_STATUS = "last_status_label";
    static final String KEY_LAST_MOOD = "last_mood";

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

        RecoveryCard(
                String proposalId,
                int stepNumber,
                int totalSteps,
                String failedStepTitle,
                String proposedStepTitle,
                int recoveryAttempt,
                int maxAttempts,
                boolean pcOnly) {
            this.proposalId = proposalId;
            this.stepNumber = stepNumber;
            this.totalSteps = totalSteps;
            this.failedStepTitle = failedStepTitle;
            this.proposedStepTitle = proposedStepTitle;
            this.recoveryAttempt = recoveryAttempt;
            this.maxAttempts = maxAttempts;
            this.pcOnly = pcOnly;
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
        final String approvalId;
        final String approvalTitle;
        final boolean approvalPcOnly;
        final int pendingRecoveryCount;
        final RecoveryCard pendingRecovery;
        final boolean dndActive;
        final int unreadNotifications;
        final String activeRoomId;
        final String activeEndpoint;

        CompanionState(
                boolean online,
                String mood,
                String expression,
                String status,
                String activeMissionTitle,
                int missionDoneSteps,
                int missionTotalSteps,
                int pendingApprovalsCount,
                String approvalId,
                String approvalTitle,
                boolean approvalPcOnly,
                int pendingRecoveryCount,
                RecoveryCard pendingRecovery,
                boolean dndActive,
                int unreadNotifications) {
            this(
                    online,
                    mood,
                    expression,
                    status,
                    activeMissionTitle,
                    missionDoneSteps,
                    missionTotalSteps,
                    pendingApprovalsCount,
                    approvalId,
                    approvalTitle,
                    approvalPcOnly,
                    pendingRecoveryCount,
                    pendingRecovery,
                    dndActive,
                    unreadNotifications,
                    "",
                    "desktop");
        }

        CompanionState(
                boolean online,
                String mood,
                String expression,
                String status,
                String activeMissionTitle,
                int missionDoneSteps,
                int missionTotalSteps,
                int pendingApprovalsCount,
                String approvalId,
                String approvalTitle,
                boolean approvalPcOnly,
                int pendingRecoveryCount,
                RecoveryCard pendingRecovery,
                boolean dndActive,
                int unreadNotifications,
                String activeRoomId,
                String activeEndpoint) {
            this.online = online;
            this.mood = mood;
            this.expression = expression;
            this.status = status;
            this.activeMissionTitle = activeMissionTitle;
            this.missionDoneSteps = Math.max(0, missionDoneSteps);
            this.missionTotalSteps = Math.max(0, missionTotalSteps);
            this.pendingApprovalsCount = pendingApprovalsCount;
            this.approvalId = approvalId;
            this.approvalTitle = approvalTitle;
            this.approvalPcOnly = approvalPcOnly;
            this.pendingRecoveryCount = pendingRecoveryCount;
            this.pendingRecovery = pendingRecovery;
            this.dndActive = dndActive;
            this.unreadNotifications = unreadNotifications;
            this.activeRoomId = activeRoomId == null ? "" : activeRoomId;
            this.activeEndpoint = activeEndpoint == null || activeEndpoint.isEmpty() ? "desktop" : activeEndpoint;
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
                    "",
                    "",
                    false,
                    0,
                    null,
                    false,
                    0);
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

    /**
     * Exchanges a short-lived pairing code over certificate-pinned TLS (`POST /pair`) and seals
     * the returned device token inside AndroidKeyStore via {@link WatchTokenVault}.
     * Fails closed without persisting plaintext tokens if validation or keystore sealing fails.
     */
    static PairResult pairWithCode(
            Context context, String address, String fingerprint, String code, String deviceName) {
        if (context == null) {
            return new PairResult(false, 0, "Missing app context", "no-context");
        }
        String cleanAddr = address == null ? "" : address.trim();
        String normFp =
                fingerprint == null
                        ? ""
                        : fingerprint.replace(":", "").replace(" ", "").trim().toUpperCase(Locale.ROOT);
        String cleanCode = code == null ? "" : code.replaceAll("\\s+", "");
        if (!WatchPinnedTls.isHomeAddress(cleanAddr) || !normFp.matches("^[0-9A-F]{64}$")) {
            return new PairResult(false, 400, "Invalid address or certificate pin", "invalid-target");
        }
        if (!PAIRING_CODE.matcher(cleanCode).matches()) {
            return new PairResult(false, 400, "Invalid pairing code", "invalid-code");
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
                String errBody = readErrorBody(conn);
                String msg = parseField(errBody, "error");
                return new PairResult(
                        false,
                        status,
                        msg.isEmpty() ? ("Pairing refused (HTTP " + status + ")") : msg,
                        "http-" + status);
            }
            String token = parseField(readBody(conn), "token");
            if (!DEVICE_TOKEN.matcher(token).matches()) {
                return new PairResult(false, 502, "Station returned an invalid device token", "invalid-token");
            }
            SharedPreferences p = prefs(context);
            if (!WatchTokenVault.putToken(p, KEY_TOKEN, token)) {
                return new PairResult(
                        false, 0, "Could not seal device token in AndroidKeyStore", "keystore-error");
            }
            WatchTokenVault.clearToken(p, KEY_SESSION);
            p.edit()
                    .putString(KEY_ADDRESS, cleanAddr)
                    .putString(KEY_FINGERPRINT, normFp)
                    .apply();
            return new PairResult(true, status, "Paired", "");
        } catch (Exception err) {
            return new PairResult(
                    false,
                    0,
                    err.getMessage() == null ? err.getClass().getSimpleName() : err.getMessage(),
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
        String session = WatchTokenVault.getToken(p, KEY_SESSION);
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
            String approvalId = "";
            String approvalTitle = "";
            boolean approvalPcOnly = false;
            JSONArray approvals = json.optJSONArray("pendingApprovals");
            if (approvals != null && approvals.length() > 0) {
                JSONObject first = approvals.optJSONObject(0);
                if (first != null) {
                    approvalId = first.optString("id", "");
                    approvalTitle = first.optString("title", first.optString("summary", ""));
                    approvalPcOnly =
                            first.optBoolean("pcOnly", false)
                                    || first.optBoolean("sensitive", false)
                                    || first.optBoolean("missionResume", false);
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
                    boolean pcOnly =
                            rawRecovery.optBoolean("pcOnly", false)
                                    || rawRecovery.optBoolean("sensitive", false);
                    pendingRecovery =
                            new RecoveryCard(
                                    propId,
                                    stepNum,
                                    totalSteps,
                                    rawRecovery.optString("failedStepTitle", "").trim(),
                                    rawRecovery.optString("proposedStepTitle", "").trim(),
                                    attempt,
                                    maxAtt,
                                    pcOnly);
                }
            }
            boolean dnd = json.optBoolean("dndActive", false);
            int unread = Math.max(0, json.optInt("unreadNotifications", 0));
            String activeRoomId = "";
            String activeEndpoint = "desktop";
            JSONObject continuity = json.optJSONObject("continuity");
            if (continuity != null) {
                activeEndpoint = continuity.optString("activeEndpoint", "desktop").trim();
                JSONObject activeRoom = continuity.optJSONObject("activeRoom");
                if (activeRoom != null && activeRoom.optBoolean("fresh", true)) {
                    activeRoomId = sanitizeSafeRoomLabel(activeRoom.optString("roomId", ""));
                }
            }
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
                            approvalId,
                            approvalTitle,
                            approvalPcOnly,
                            pendingRecoveryCount,
                            pendingRecovery,
                            dnd,
                            unread,
                            activeRoomId,
                            activeEndpoint);
            p.edit()
                    .putString(KEY_LAST_MOOD, mood)
                    .putString(KEY_LAST_STATUS, describeState(cs))
                    .apply();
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
            return new HandoffClaimResult(false, 400, "", "", "Invalid handoff ticket");
        }
        SharedPreferences p = prefs(context);
        String address = p.getString(KEY_ADDRESS, null);
        String fp = p.getString(KEY_FINGERPRINT, null);
        String token = WatchTokenVault.getToken(p, KEY_TOKEN);
        String session = WatchTokenVault.getToken(p, KEY_SESSION);
        if (address == null || fp == null || token == null || token.isEmpty()) {
            return new HandoffClaimResult(false, 0, "", "", "Watch not paired");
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
                return new HandoffClaimResult(false, 401, "", "", "Sign in on phone to claim");
            }
            if (status == 403 || status == 409) {
                String errBody = readErrorBody(conn);
                String msg = parseField(errBody, "error");
                return new HandoffClaimResult(
                        false, status, "", "", msg.isEmpty() ? ("HTTP " + status) : msg);
            }
            if (status < 200 || status >= 300) {
                return new HandoffClaimResult(false, status, "", "", "HTTP " + status);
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
            return new HandoffClaimResult(false, 0, "", "", err.getMessage());
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    static boolean shouldFallbackToPhoneRelay(int httpStatus) {
        return httpStatus == 0 || httpStatus == 401;
    }

    static ApprovalResult respondApproval(Context context, String approvalId, boolean allow) {
        if (approvalId == null || !approvalId.matches("^[A-Za-z0-9_-]{16,40}$")) {
            return new ApprovalResult(false, 400, "Invalid approval id", "invalid-id");
        }
        SharedPreferences p = prefs(context);
        String address = p.getString(KEY_ADDRESS, null);
        String fp = p.getString(KEY_FINGERPRINT, null);
        String token = WatchTokenVault.getToken(p, KEY_TOKEN);
        String session = WatchTokenVault.getToken(p, KEY_SESSION);
        if (address == null || fp == null || token == null || token.isEmpty()) {
            return new ApprovalResult(false, 0, "Watch not paired", "unpaired");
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
                            false, 401, "Biometric verify on phone required (<=5m)", "fresh-biometric");
                }
                return new ApprovalResult(false, 401, "Sign-in required", "sign-in");
            }
            if (status == 403) {
                String errBody = readErrorBody(conn);
                String code = parseField(errBody, "error");
                String structured = parseField(errBody, "code");
                if ("pc-only-approval".equals(code) || "PC_ONLY_ACTION_REJECTED".equals(structured)) {
                    return new ApprovalResult(false, 403, "Approve on PC only", "pc-only-approval");
                }
                return new ApprovalResult(false, 403, "Forbidden", code);
            }
            if (status >= 200 && status < 300) {
                return new ApprovalResult(true, status, allow ? "Approved" : "Denied", "");
            }
            return new ApprovalResult(false, status, "HTTP " + status, "http-" + status);
        } catch (Exception err) {
            return new ApprovalResult(false, 0, err.getMessage(), "network");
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
            return new ApprovalResult(false, 400, "Invalid approval id", "invalid-id");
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
            return new ApprovalResult(false, 0, "Watch not paired", "unpaired");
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
                return new ApprovalResult(false, 401, "Sign-in required", "sign-in");
            }
            if (status == 403) {
                String errBody = readErrorBody(conn);
                String err = parseField(errBody, "error");
                String code = parseField(errBody, "code");
                if ("pc-only-approval".equals(err) || "PC_ONLY_ACTION_REJECTED".equals(code)) {
                    return new ApprovalResult(false, 403, "Approve on PC only", "pc-only-approval");
                }
                return new ApprovalResult(false, 403, "Token rejected", code.isEmpty() ? err : code);
            }
            if (status >= 200 && status < 300) {
                return new ApprovalResult(true, status, allow ? "Approved" : "Denied", "");
            }
            return new ApprovalResult(false, status, "HTTP " + status, "http-" + status);
        } catch (Exception err) {
            return new ApprovalResult(false, 0, err.getMessage(), "network");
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

    private static String sanitizeSafeRoomLabel(String raw) {
        if (raw == null || raw.trim().isEmpty()) return "";
        String trimmed = raw.trim();
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < trimmed.length() && out.length() < 24; i++) {
            char ch = trimmed.charAt(i);
            if (Character.isLetterOrDigit(ch) || ch == ' ' || ch == '-' || ch == '_') {
                out.append(ch);
            }
        }
        return out.toString().trim();
    }

    static ApprovalResult respondRecovery(Context context, String proposalId, boolean allow) {
        if (proposalId == null || !RECOVERY_PROPOSAL_ID.matcher(proposalId.trim()).matches()) {
            return new ApprovalResult(false, 400, "Invalid proposal id", "invalid-id");
        }
        String cleanId = proposalId.trim();
        SharedPreferences p = prefs(context);
        String address = p.getString(KEY_ADDRESS, null);
        String fp = p.getString(KEY_FINGERPRINT, null);
        String token = WatchTokenVault.getToken(p, KEY_TOKEN);
        String session = WatchTokenVault.getToken(p, KEY_SESSION);
        if (address == null || fp == null || token == null || token.isEmpty()) {
            return new ApprovalResult(false, 0, "Watch not paired", "unpaired");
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
                            false, 401, "Biometric verify on phone required (<=5m)", "fresh-biometric");
                }
                return new ApprovalResult(false, 401, "Sign-in required", "sign-in");
            }
            if (status == 403) {
                String errBody = readErrorBody(conn);
                String code = parseField(errBody, "error");
                if ("pc-only-approval".equals(code)) {
                    return new ApprovalResult(false, 403, "Approve on PC only", "pc-only-approval");
                }
                return new ApprovalResult(false, 403, "Forbidden", code);
            }
            if (status >= 200 && status < 300) {
                p.edit().remove(KEY_LAST_RECOVERY_ID).apply();
                return new ApprovalResult(true, status, allow ? "Approved" : "Denied", "");
            }
            return new ApprovalResult(false, status, "HTTP " + status, "http-" + status);
        } catch (Exception err) {
            return new ApprovalResult(false, 0, err.getMessage(), "network");
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    static PttResult sendPushToTalkText(Context context, String text) {
        if (text == null || text.trim().isEmpty()) {
            return new PttResult(false, 400, "", "", "neutral", "Empty prompt");
        }
        try {
            JSONObject body =
                    new JSONObject()
                            .put("text", text.trim())
                            .put("waitForReplyMs", 8_000);
            return postPttJson(context, body);
        } catch (Exception err) {
            return new PttResult(false, 0, "", "", "neutral", err.getMessage());
        }
    }

    static PttResult sendPushToTalkAudio(Context context, byte[] wavBytes) {
        if (wavBytes == null || wavBytes.length < 44) {
            return new PttResult(false, 400, "", "", "neutral", "Audio too short");
        }
        try {
            JSONObject body =
                    new JSONObject()
                            .put("audioBase64", Base64.encodeToString(wavBytes, Base64.NO_WRAP))
                            .put("mimeType", "audio/wav")
                            .put("waitForReplyMs", 8_000);
            return postPttJson(context, body);
        } catch (Exception err) {
            return new PttResult(false, 0, "", "", "neutral", err.getMessage());
        }
    }

    private static PttResult postPttJson(Context context, JSONObject body) {
        SharedPreferences p = prefs(context);
        String address = p.getString(KEY_ADDRESS, null);
        String fp = p.getString(KEY_FINGERPRINT, null);
        String token = WatchTokenVault.getToken(p, KEY_TOKEN);
        String session = WatchTokenVault.getToken(p, KEY_SESSION);
        if (address == null || fp == null || token == null || token.isEmpty()) {
            return new PttResult(false, 0, "", "", "offline", "Watch not paired");
        }
        HttpsURLConnection conn = null;
        try {
            byte[] payload = body.toString().getBytes(StandardCharsets.UTF_8);
            conn = WatchPinnedTls.openPinned(address, fp, "/api/companion/ptt");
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
                return new PttResult(false, 401, "", "", "neutral", "Sign-in required");
            }
            if (status < 200 || status >= 300) {
                return new PttResult(false, status, "", "", "neutral", "HTTP " + status);
            }
            JSONObject json = new JSONObject(readBody(conn));
            String transcript = json.optString("transcript", "");
            String reply = json.optString("reply", "");
            String mood = json.optString("mood", "happy");
            if (!reply.isEmpty()) {
                p.edit().putString(KEY_LAST_REPLY, reply).putString(KEY_LAST_MOOD, mood).apply();
            }
            return new PttResult(true, status, transcript, reply, mood, null);
        } catch (Exception err) {
            return new PttResult(false, 0, "", "", "offline", err.getMessage());
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    static String describeState(CompanionState s) {
        if (s == null || !s.online) return "Offline";
        if (s.pendingRecovery != null && s.pendingRecoveryCount > 0) {
            if (s.pendingRecovery.pcOnly) return "Approve on PC only";
            return "Step "
                    + s.pendingRecovery.stepNumber
                    + " failed — Revised step ("
                    + s.pendingRecovery.recoveryAttempt
                    + "/"
                    + s.pendingRecovery.maxAttempts
                    + ")";
        }
        if (s.pendingApprovalsCount > 0) {
            if (s.approvalPcOnly) return "Approve on PC only";
            return "Approval waiting (" + s.pendingApprovalsCount + ")";
        }
        if (!s.activeMissionTitle.isEmpty()) {
            return "Mission: " + s.activeMissionTitle;
        }
        if (s.dndActive) return "DND active";
        return "Ready";
    }

    private static String readBody(HttpsURLConnection conn) throws Exception {
        StringBuilder sb = new StringBuilder();
        try (BufferedReader br =
                new BufferedReader(
                        new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
            char[] buf = new char[1024];
            int n;
            while ((n = br.read(buf)) != -1 && sb.length() < 64_000) {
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
