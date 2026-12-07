package app.astranavi.watch;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Base64;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Certificate-pinned Station API client for Wear OS Watch Station matching Companion API Contract:
 * - GET /api/companion/state
 * - POST /api/companion/approve
 * - POST /api/companion/ptt
 */
final class WatchStationClient {
    static final String PREFS = "watch_station";
    static final String KEY_ADDRESS = "address";
    static final String KEY_FINGERPRINT = "fingerprint";
    static final String KEY_TOKEN = "token";
    static final String KEY_SESSION = "session_token";
    static final String KEY_LAST_APPROVAL_ID = "last_approval_id";
    static final String KEY_LAST_MISSION_TITLE = "last_mission_title";
    static final String KEY_LAST_UNREAD = "last_unread_notifs";
    static final String KEY_LAST_REPLY = "last_ptt_reply";
    static final String KEY_LAST_STATUS = "last_status_label";
    static final String KEY_LAST_MOOD = "last_mood";

    static final class CompanionState {
        final boolean online;
        final String mood;
        final String expression;
        final String status;
        final String activeMissionTitle;
        final int pendingApprovalsCount;
        final String approvalId;
        final String approvalTitle;
        final boolean dndActive;
        final int unreadNotifications;

        CompanionState(
                boolean online,
                String mood,
                String expression,
                String status,
                String activeMissionTitle,
                int pendingApprovalsCount,
                String approvalId,
                String approvalTitle,
                boolean dndActive,
                int unreadNotifications) {
            this.online = online;
            this.mood = mood;
            this.expression = expression;
            this.status = status;
            this.activeMissionTitle = activeMissionTitle;
            this.pendingApprovalsCount = pendingApprovalsCount;
            this.approvalId = approvalId;
            this.approvalTitle = approvalTitle;
            this.dndActive = dndActive;
            this.unreadNotifications = unreadNotifications;
        }

        static CompanionState offline() {
            return new CompanionState(false, "offline", "offline", "offline", "", 0, "", "", false, 0);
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

        ApprovalResult(boolean ok, int httpStatus, String detail) {
            this.ok = ok;
            this.httpStatus = httpStatus;
            this.detail = detail;
        }
    }

    private WatchStationClient() {}

    static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static CompanionState fetchState(Context context) {
        SharedPreferences p = prefs(context);
        String address = p.getString(KEY_ADDRESS, null);
        String fp = p.getString(KEY_FINGERPRINT, null);
        String token = p.getString(KEY_TOKEN, null);
        String session = p.getString(KEY_SESSION, null);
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
            int approvalsCount = Math.max(0, json.optInt("pendingApprovalsCount", 0));
            String approvalId = "";
            String approvalTitle = "";
            JSONArray approvals = json.optJSONArray("pendingApprovals");
            if (approvals != null && approvals.length() > 0) {
                JSONObject first = approvals.optJSONObject(0);
                if (first != null) {
                    approvalId = first.optString("id", "");
                    approvalTitle = first.optString("title", first.optString("summary", ""));
                }
                if (approvalsCount == 0) approvalsCount = approvals.length();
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
                            approvalsCount,
                            approvalId,
                            approvalTitle,
                            dnd,
                            unread);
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

    static ApprovalResult respondApproval(Context context, String approvalId, boolean allow) {
        if (approvalId == null || !approvalId.matches("^[A-Za-z0-9_-]{16,40}$")) {
            return new ApprovalResult(false, 400, "Invalid approval id");
        }
        SharedPreferences p = prefs(context);
        String address = p.getString(KEY_ADDRESS, null);
        String fp = p.getString(KEY_FINGERPRINT, null);
        String token = p.getString(KEY_TOKEN, null);
        String session = p.getString(KEY_SESSION, null);
        if (address == null || fp == null || token == null || token.isEmpty()) {
            return new ApprovalResult(false, 0, "Watch not paired");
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
                p.edit().remove(KEY_SESSION).apply();
                return new ApprovalResult(false, 401, "Sign-in required");
            }
            if (status >= 200 && status < 300) {
                return new ApprovalResult(true, status, allow ? "Approved" : "Denied");
            }
            return new ApprovalResult(false, status, "HTTP " + status);
        } catch (Exception err) {
            return new ApprovalResult(false, 0, err.getMessage());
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
        String token = p.getString(KEY_TOKEN, null);
        String session = p.getString(KEY_SESSION, null);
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
                p.edit().remove(KEY_SESSION).apply();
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
        if (s.pendingApprovalsCount > 0) {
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
}
