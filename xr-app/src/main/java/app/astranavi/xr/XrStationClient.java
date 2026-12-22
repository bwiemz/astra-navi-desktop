package app.astranavi.xr;

import android.content.SharedPreferences;
import app.astranavi.core.PinnedTls;
import app.astranavi.core.PrivateMeshValidator;
import app.astranavi.core.StationWireHelper;
import app.astranavi.core.TokenVault;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicLong;
import java.util.regex.Pattern;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Pure-Java Station client for the Thin 2D Android XR Glimmer HUD (`xr_hud`).
 *
 * <p>Uses {@code station-client-core} exclusively for pre-transmit DER SHA-256 TLS pinning
 * ({@link PinnedTls}), AndroidKeyStore AES-256-GCM token storage ({@link TokenVault}),
 * private-mesh validation ({@link PrivateMeshValidator}), and fail-closed {@code pcOnly}
 * enforcement ({@link XrApprovalGuard} + {@link StationWireHelper}).
 *
 * <p>Phase v8.1 Track 2 adds silent OpenXR gaze-dwell + hand-pinch ambient micro-gesture
 * dispatch over pinned TLS ({@link #submitAmbientGesture}) with monotonic sequence replay
 * protection and local fail-closed {@code pcOnly} refusal before touching the wire.
 */
public final class XrStationClient {
    public static final String PREFS_NAME = "astra_xr_station";
    public static final String KEY_ADDRESS = "station_address";
    public static final String KEY_FINGERPRINT = "station_fingerprint";
    public static final String KEY_TOKEN = "xr_alert_token";
    public static final String KEY_SESSION = "xr_session_token";
    public static final String PATH_CONTINUITY_GESTURE = "/api/continuity/gesture";
    public static final String PATH_ROOM_TWIN_PINS = "/api/room-twin/pins";
    public static final String PATH_ROOM_TWIN_ANCHOR = "/api/room-twin/anchor";

    private static final AtomicLong GESTURE_SEQUENCE = new AtomicLong(0L);
    private static final Pattern PAIRING_CODE = Pattern.compile("^[A-Za-z0-9_-]{6,64}$");
    private static final Pattern DEVICE_TOKEN = Pattern.compile("^[A-Za-z0-9_-]{20,128}$");

    public static final class PairRequest {
        public final String authority;
        public final String fingerprint;
        public final String code;
        public final String meshType;

        public PairRequest(String authority, String fingerprint, String code, String meshType) {
            this.authority = authority;
            this.fingerprint = fingerprint;
            this.code = code;
            this.meshType = meshType;
        }
    }

    /**
     * Pure-Java fail-closed parser for `astranavi://pair-mesh`, `astranavi-xr://pair-mesh`,
     * `astranavi-xr://station`, and `astranavi://station` pairing URIs.
     * Validates private/mesh host authority and 64-hex DER SHA-256 certificate fingerprint.
     */
    public static PairRequest parsePairingUri(String rawUri) {
        if (rawUri == null || rawUri.trim().isEmpty()) return null;
        try {
            URI uri = new URI(rawUri.trim());
            String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
            String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase(Locale.ROOT);
            if (!"astranavi".equals(scheme) && !"astranavi-xr".equals(scheme)) return null;
            if (!"pair-mesh".equals(host) && !"station".equals(host)) return null;
            if (uri.getRawUserInfo() != null || uri.getRawFragment() != null) return null;
            String rawPath = uri.getRawPath();
            if (rawPath != null && !rawPath.isEmpty() && !"/".equals(rawPath)) return null;

            String addr = null;
            String fp = null;
            String code = "";
            String meshType = "lan";
            String rawQuery = uri.getRawQuery();
            if (rawQuery != null && !rawQuery.isEmpty()) {
                for (String pair : rawQuery.split("&")) {
                    if (pair.isEmpty()) continue;
                    int eq = pair.indexOf('=');
                    String k =
                            URLDecoder.decode(
                                    eq >= 0 ? pair.substring(0, eq) : pair,
                                    StandardCharsets.UTF_8);
                    String v =
                            eq >= 0
                                    ? URLDecoder.decode(
                                            pair.substring(eq + 1), StandardCharsets.UTF_8)
                                    : "";
                    if ("pair-mesh".equals(host) && "addr".equals(k)) {
                        addr = v.trim();
                    } else if ("station".equals(host) && "at".equals(k)) {
                        addr = v.trim();
                    } else if ("fp".equals(k)) {
                        fp = v;
                    } else if ("code".equals(k) || "token".equals(k)) {
                        if (code.isEmpty() && !v.trim().isEmpty()) code = v.replaceAll("\\s+", "");
                    } else if ("mesh".equals(k)) {
                        String m = v.trim().toLowerCase(Locale.ROOT);
                        if ("tailscale".equals(m) || "wireguard".equals(m) || "lan".equals(m)) {
                            meshType = m;
                        }
                    }
                }
            }
            if (addr == null || !PrivateMeshValidator.isAllowedPrivateAuthority(addr)) return null;
            String normFp = PrivateMeshValidator.normalizeFingerprint(fp);
            if (normFp == null) return null;
            if (!code.isEmpty() && !PAIRING_CODE.matcher(code).matches()) return null;
            return new PairRequest(addr, normFp, code, meshType);
        } catch (Exception ignored) {
            return null;
        }
    }

    /**
     * Seals a paired Station bearer token in AndroidKeyStore using {@link TokenVault} and saves
     * endpoint metadata. Fails closed without modifying prefs if sealing fails.
     */
    public static boolean storePairedCredentials(
            SharedPreferences prefs, String address, String fingerprint, String deviceToken) {
        if (prefs == null) return false;
        String cleanAddr = address == null ? "" : address.trim();
        String normFp = PrivateMeshValidator.normalizeFingerprint(fingerprint);
        String cleanTok = deviceToken == null ? "" : deviceToken.trim();
        if (!PrivateMeshValidator.isAllowedPrivateAuthority(cleanAddr) || normFp == null) {
            return false;
        }
        if (!DEVICE_TOKEN.matcher(cleanTok).matches()) return false;
        if (!TokenVault.putToken(prefs, KEY_TOKEN, cleanTok, TokenVault.DEFAULT_XR_KEY_ALIAS)) {
            return false;
        }
        TokenVault.clearToken(prefs, KEY_SESSION);
        prefs.edit()
                .putString(KEY_ADDRESS, cleanAddr)
                .putString(KEY_FINGERPRINT, normFp)
                .apply();
        return true;
    }

    /**
     * Exchanges a short-lived pairing code over pre-transmit DER SHA-256 pinned TLS (`POST /pair`)
     * and seals the returned device token with {@link TokenVault#DEFAULT_XR_KEY_ALIAS}.
     */
    public static ActionOutcome pairWithStation(
            SharedPreferences prefs,
            String address,
            String fingerprint,
            String pairingCode,
            String deviceName) {
        String cleanAddr = address == null ? "" : address.trim();
        String normFp = PrivateMeshValidator.normalizeFingerprint(fingerprint);
        String cleanCode = pairingCode == null ? "" : pairingCode.replaceAll("\\s+", "");
        if (!PrivateMeshValidator.isAllowedPrivateAuthority(cleanAddr) || normFp == null) {
            return new ActionOutcome(false, 400, "INVALID_TARGET", "Invalid address or certificate pin.");
        }
        if (!PAIRING_CODE.matcher(cleanCode).matches()) {
            return new ActionOutcome(false, 400, "INVALID_CODE", "Invalid pairing code.");
        }
        String safeName =
                deviceName == null || deviceName.trim().isEmpty()
                        ? "Android XR HUD"
                        : deviceName.trim().substring(0, Math.min(deviceName.trim().length(), 48));
        HttpsURLConnection conn = null;
        try {
            byte[] payload =
                    new JSONObject()
                            .put("code", cleanCode)
                            .put("name", safeName)
                            .toString()
                            .getBytes(StandardCharsets.UTF_8);
            conn = PinnedTls.openPinned(cleanAddr, normFp, "/pair");
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("Accept", "application/json");
            conn.setFixedLengthStreamingMode(payload.length);
            try (OutputStream out = conn.getOutputStream()) {
                out.write(payload);
            }
            int status = conn.getResponseCode();
            String body = readBody(conn);
            if (status < 200 || status >= 300) {
                return new ActionOutcome(
                        false,
                        status,
                        "PAIR_REFUSED",
                        body.isEmpty() ? ("Pairing refused (HTTP " + status + ").") : body);
            }
            String token = new JSONObject(body).optString("token", "").trim();
            if (!storePairedCredentials(prefs, cleanAddr, normFp, token)) {
                return new ActionOutcome(
                        false,
                        500,
                        "KEYSTORE_ERROR",
                        "Could not validate or seal paired device token.");
            }
            return new ActionOutcome(true, status, "PAIRED", "Paired with Station.");
        } catch (IOException | GeneralSecurityException | JSONException err) {
            return new ActionOutcome(false, 0, "TLS_ERROR", err.getClass().getSimpleName());
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    public static final class AmbientGestureEvent {
        public final String modality;
        public final String cardId;
        public final String requestedAction;
        public final long dwellMs;
        public final double confidence;
        public final long sequence;
        public final long clientTimestampMs;
        public final String gazeTargetCardId;

        public AmbientGestureEvent(
                String modality,
                String cardId,
                String requestedAction,
                long dwellMs,
                double confidence,
                long sequence,
                long clientTimestampMs,
                String gazeTargetCardId) {
            this.modality = modality;
            this.cardId = cardId;
            this.requestedAction = requestedAction;
            this.dwellMs = dwellMs;
            this.confidence = confidence;
            this.sequence = sequence;
            this.clientTimestampMs = clientTimestampMs;
            this.gazeTargetCardId = gazeTargetCardId;
        }
    }

    public static final class ApprovalCard {
        public final String approvalId;
        public final String title;
        public final String command;
        public final boolean pcOnly;
        public final XrApprovalGuard.Decision guardDecision;

        public ApprovalCard(
                String approvalId,
                String title,
                String command,
                boolean pcOnly,
                XrApprovalGuard.Decision guardDecision) {
            this.approvalId = approvalId;
            this.title = title;
            this.command = command;
            this.pcOnly = pcOnly;
            this.guardDecision = guardDecision;
        }
    }

    public static final class HudSnapshot {
        public final boolean connected;
        public final String statusPill;
        public final String liveCaption;
        public final String activeEndpoint;
        public final ApprovalCard pendingApproval;

        public HudSnapshot(
                boolean connected,
                String statusPill,
                String liveCaption,
                String activeEndpoint,
                ApprovalCard pendingApproval) {
            this.connected = connected;
            this.statusPill = statusPill;
            this.liveCaption = liveCaption;
            this.activeEndpoint = activeEndpoint;
            this.pendingApproval = pendingApproval;
        }
    }

    public static final class ActionOutcome {
        public final boolean ok;
        public final int httpStatus;
        public final String code;
        public final String detail;

        public ActionOutcome(boolean ok, int httpStatus, String code, String detail) {
            this.ok = ok;
            this.httpStatus = httpStatus;
            this.code = code;
            this.detail = detail;
        }
    }

    private XrStationClient() {}

    public static long nextGestureSequence() {
        return GESTURE_SEQUENCE.incrementAndGet();
    }

    public static boolean storePairedTokens(
            SharedPreferences prefs, String bearerToken, String sessionToken) {
        boolean ok = TokenVault.putToken(prefs, KEY_TOKEN, bearerToken, TokenVault.DEFAULT_XR_KEY_ALIAS);
        if (sessionToken != null && !sessionToken.isEmpty()) {
            TokenVault.putToken(prefs, KEY_SESSION, sessionToken, TokenVault.DEFAULT_XR_KEY_ALIAS);
        }
        return ok;
    }

    public static String readBearerToken(SharedPreferences prefs) {
        return TokenVault.getToken(prefs, KEY_TOKEN, TokenVault.DEFAULT_XR_KEY_ALIAS);
    }

    public static String readSessionToken(SharedPreferences prefs) {
        return TokenVault.getToken(prefs, KEY_SESSION, TokenVault.DEFAULT_XR_KEY_ALIAS);
    }

    public static void clearTokens(SharedPreferences prefs) {
        TokenVault.clearToken(prefs, KEY_TOKEN);
        TokenVault.clearToken(prefs, KEY_SESSION);
    }

    /** Sends an `xr_hud` presence heartbeat over pre-transmit pinned TLS. */
    public static ActionOutcome sendXrPresence(
            SharedPreferences prefs, boolean active, boolean glassesWorn) {
        String address = prefs.getString(KEY_ADDRESS, "");
        String fp = prefs.getString(KEY_FINGERPRINT, "");
        String bearer = readBearerToken(prefs);
        String session = readSessionToken(prefs);
        if (!PrivateMeshValidator.isAllowedPrivateAuthority(address) || bearer == null) {
            return new ActionOutcome(false, 0, "UNPAIRED", "XR HUD is not paired to a private Station.");
        }
        String body = StationWireHelper.buildPresencePayloadJson(
                StationWireHelper.ENDPOINT_XR_HUD, active, glassesWorn);
        return postPinnedJson(address, fp, bearer, session, StationWireHelper.PATH_CONTINUITY_PRESENCE, body);
    }

    /** Fetches current status pill, live caption, and pending approval card over pinned TLS. */
    public static HudSnapshot fetchHudSnapshot(SharedPreferences prefs) {
        String address = prefs.getString(KEY_ADDRESS, "");
        String fp = prefs.getString(KEY_FINGERPRINT, "");
        String bearer = readBearerToken(prefs);
        String session = readSessionToken(prefs);
        if (!PrivateMeshValidator.isAllowedPrivateAuthority(address) || bearer == null) {
            return new HudSnapshot(false, "Unpaired", "", StationWireHelper.ENDPOINT_XR_HUD, null);
        }
        HttpsURLConnection conn = null;
        try {
            conn = PinnedTls.openPinned(address, fp, StationWireHelper.PATH_COMPANION_STATE, 5_000, 8_000);
            conn.setRequestMethod("GET");
            conn.setRequestProperty("Accept", "application/json");
            conn.setRequestProperty("Authorization", "Bearer " + bearer);
            if (session != null && !session.isEmpty()) {
                conn.setRequestProperty("X-Session", session);
            }
            int status = conn.getResponseCode();
            if (status < 200 || status >= 300) {
                return new HudSnapshot(false, "HTTP " + status, "", StationWireHelper.ENDPOINT_XR_HUD, null);
            }
            String raw = readBody(conn);
            return parseHudSnapshot(raw);
        } catch (IOException | GeneralSecurityException | JSONException err) {
            return new HudSnapshot(false, "Offline", "", StationWireHelper.ENDPOINT_XR_HUD, null);
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    /**
     * Submits a 1-tap safe approval or denial from XR glasses.
     * Refuses high-impact `pcOnly` approvals locally fail-closed before touching the network!
     */
    public static ActionOutcome submitOneTapApproval(
            SharedPreferences prefs,
            ApprovalCard card,
            boolean allow,
            JSONObject approvalTokenJson) {
        if (card == null || card.approvalId == null || card.approvalId.trim().isEmpty()) {
            return new ActionOutcome(false, 400, "INVALID_CARD", "Missing approval card.");
        }
        if (allow) {
            XrApprovalGuard.Decision check =
                    XrApprovalGuard.evaluateForXr(card.command, card.title, card.pcOnly);
            if (!check.allowedOnXr) {
                return new ActionOutcome(false, 403, check.code, check.reason);
            }
        }
        String address = prefs.getString(KEY_ADDRESS, "");
        String fp = prefs.getString(KEY_FINGERPRINT, "");
        String bearer = readBearerToken(prefs);
        String session = readSessionToken(prefs);
        if (!PrivateMeshValidator.isAllowedPrivateAuthority(address) || bearer == null) {
            return new ActionOutcome(false, 0, "UNPAIRED", "XR HUD is not paired.");
        }
        try {
            JSONObject payload = new JSONObject();
            payload.put("approvalId", card.approvalId);
            payload.put("allow", allow);
            payload.put("endpoint", StationWireHelper.ENDPOINT_XR_HUD);
            if (approvalTokenJson != null) {
                payload.put("approvalToken", approvalTokenJson);
            }
            return postPinnedJson(
                    address,
                    fp,
                    bearer,
                    session,
                    StationWireHelper.PATH_CONTINUITY_APPROVE,
                    payload.toString());
        } catch (JSONException err) {
            return new ActionOutcome(false, 400, "JSON_ERROR", "Failed to encode XR approval.");
        }
    }

    /**
     * Submits a silent OpenXR gaze-dwell / hand-pinch / double-pinch / head-nod ambient micro-gesture
     * over pre-transmit pinned TLS. Enforces {@link XrApprovalGuard#evaluateAmbientGesture} locally
     * fail-closed BEFORE any socket bytes leave the glasses so `pcOnly` / mutating / credential
     * approvals can NEVER be sent or approved via ambient gesture.
     */
    public static ActionOutcome submitAmbientGesture(
            SharedPreferences prefs, AmbientGestureEvent event, ApprovalCard targetCard) {
        if (event == null || event.cardId == null || event.cardId.trim().isEmpty()) {
            return new ActionOutcome(false, 400, "INVALID_GESTURE_EVENT", "Missing gesture cardId.");
        }
        if (event.sequence <= 0L) {
            return new ActionOutcome(
                    false, 400, "GESTURE_SEQUENCE_REPLAY", "Gesture sequence must be positive and monotonic.");
        }
        String cmd = targetCard != null ? targetCard.command : "";
        String title = targetCard != null ? targetCard.title : "";
        boolean pcOnly = targetCard != null && targetCard.pcOnly;

        XrApprovalGuard.Decision check =
                XrApprovalGuard.evaluateAmbientGesture(
                        event.modality,
                        event.requestedAction,
                        event.dwellMs,
                        event.confidence,
                        cmd,
                        title,
                        pcOnly);
        if (!check.allowedOnXr) {
            return new ActionOutcome(false, 403, check.code, check.reason);
        }

        String address = prefs.getString(KEY_ADDRESS, "");
        String fp = prefs.getString(KEY_FINGERPRINT, "");
        String bearer = readBearerToken(prefs);
        String session = readSessionToken(prefs);
        if (!PrivateMeshValidator.isAllowedPrivateAuthority(address) || bearer == null) {
            return new ActionOutcome(false, 0, "UNPAIRED", "XR HUD is not paired.");
        }

        String body = buildAmbientGesturePayloadJson(event);
        return postPinnedJson(address, fp, bearer, session, PATH_CONTINUITY_GESTURE, body);
    }

    /** Encodes a canonical ambient micro-gesture JSON frame matching `src/core/xrAmbientGestureBus.ts`. */
    public static String buildAmbientGesturePayloadJson(AmbientGestureEvent event) {
        StringBuilder sb = new StringBuilder(256);
        sb.append("{\"endpoint\":\"").append(StationWireHelper.ENDPOINT_XR_HUD).append("\",");
        sb.append("\"gesture\":{");
        sb.append("\"modality\":\"").append(StationWireHelper.escapeJsonString(event.modality)).append("\",");
        sb.append("\"cardId\":\"").append(StationWireHelper.escapeJsonString(event.cardId)).append("\",");
        if (event.requestedAction != null && !event.requestedAction.trim().isEmpty()) {
            sb.append("\"requestedAction\":\"")
                    .append(StationWireHelper.escapeJsonString(event.requestedAction.trim()))
                    .append("\",");
        }
        sb.append("\"dwellMs\":").append(event.dwellMs).append(",");
        sb.append("\"confidence\":").append(event.confidence).append(",");
        sb.append("\"sequence\":").append(event.sequence).append(",");
        sb.append("\"clientTimestampMs\":").append(event.clientTimestampMs);
        if (event.gazeTargetCardId != null && !event.gazeTargetCardId.trim().isEmpty()) {
            sb.append(",\"gazeTargetCardId\":\"")
                    .append(StationWireHelper.escapeJsonString(event.gazeTargetCardId.trim()))
                    .append("\"");
        }
        sb.append("}}");
        return sb.toString();
    }

    /** Dismisses an alert from `xr_hud`, triggering immediate cross-device revocation across all 5 endpoints. */
    public static ActionOutcome dismissNotification(SharedPreferences prefs, String notificationId) {
        String address = prefs.getString(KEY_ADDRESS, "");
        String fp = prefs.getString(KEY_FINGERPRINT, "");
        String bearer = readBearerToken(prefs);
        String session = readSessionToken(prefs);
        if (!PrivateMeshValidator.isAllowedPrivateAuthority(address) || bearer == null) {
            return new ActionOutcome(false, 0, "UNPAIRED", "XR HUD is not paired.");
        }
        String body = StationWireHelper.buildDismissPayloadJson(
                notificationId, StationWireHelper.ENDPOINT_XR_HUD);
        return postPinnedJson(address, fp, bearer, session, StationWireHelper.PATH_CONTINUITY_DISMISS, body);
    }

    /**
     * Fetches encrypted Room Digital Twin 3D spatial object pins from Station strictly over
     * pre-transmit DER-pinned `X25519MLKEM768` TLS (`0` cleartext, `0` public WAN).
     */
    public static List<XrStereoArAnchorController.SpatialObjectPin> fetchSpatialObjectPins(
            SharedPreferences prefs) {
        String address = prefs.getString(KEY_ADDRESS, "");
        String fp = prefs.getString(KEY_FINGERPRINT, "");
        String bearer = readBearerToken(prefs);
        String session = readSessionToken(prefs);
        if (!PrivateMeshValidator.isAllowedPrivateAuthority(address) || bearer == null) {
            return Collections.emptyList();
        }
        HttpsURLConnection conn = null;
        try {
            conn = PinnedTls.openPinned(address, fp, PATH_ROOM_TWIN_PINS, 5_000, 8_000);
            conn.setRequestMethod("GET");
            conn.setRequestProperty("Accept", "application/json");
            conn.setRequestProperty("Authorization", "Bearer " + bearer);
            if (session != null && !session.isEmpty()) {
                conn.setRequestProperty("X-Session", session);
            }
            int status = conn.getResponseCode();
            if (status < 200 || status >= 300) {
                return Collections.emptyList();
            }
            return XrStereoArAnchorController.parseSpatialPinsJson(readBody(conn));
        } catch (IOException | GeneralSecurityException | JSONException err) {
            return Collections.emptyList();
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    /** Posts 6DoF room-anchor drift & XREAL Aura stereo projection telemetry over pinned TLS. */
    public static ActionOutcome postStereoAnchorTelemetry(
            SharedPreferences prefs,
            XrStereoArAnchorController.RoomAnchorState anchor,
            XrStereoArAnchorController.StereoProjectionState stereo) {
        if (anchor == null || stereo == null) {
            return new ActionOutcome(false, 400, "INVALID_TELEMETRY", "Missing stereo AR anchor state.");
        }
        String address = prefs.getString(KEY_ADDRESS, "");
        String fp = prefs.getString(KEY_FINGERPRINT, "");
        String bearer = readBearerToken(prefs);
        String session = readSessionToken(prefs);
        if (!PrivateMeshValidator.isAllowedPrivateAuthority(address) || bearer == null) {
            return new ActionOutcome(false, 0, "UNPAIRED", "XR HUD is not paired.");
        }
        String body = XrStereoArAnchorController.buildAnchorTelemetryJson(anchor, stereo);
        return postPinnedJson(address, fp, bearer, session, PATH_ROOM_TWIN_ANCHOR, body);
    }

    static HudSnapshot parseHudSnapshot(String rawJson) throws JSONException {
        JSONObject obj = new JSONObject(rawJson == null || rawJson.isEmpty() ? "{}" : rawJson);
        String mood = obj.optString("mood", "ready");
        String caption = obj.optString("caption", obj.optString("lastReply", ""));
        if (caption.length() > 160) {
            caption = caption.substring(0, 157) + "...";
        }
        String activeEndpoint = StationWireHelper.ENDPOINT_XR_HUD;
        JSONObject continuity = obj.optJSONObject("continuity");
        if (continuity != null) {
            activeEndpoint = continuity.optString("activeEndpoint", StationWireHelper.ENDPOINT_XR_HUD);
        }
        ApprovalCard card = null;
        JSONArray approvals = obj.optJSONArray("pendingApprovals");
        if (approvals != null && approvals.length() > 0) {
            JSONObject first = approvals.optJSONObject(0);
            if (first != null) {
                String id = first.optString("id", "");
                String title = first.optString("title", "Pending approval");
                String command = first.optString("command", "");
                boolean pcOnly = first.optBoolean("pcOnly", false);
                XrApprovalGuard.Decision decision =
                        XrApprovalGuard.evaluateForXr(command, title, pcOnly);
                card = new ApprovalCard(id, title, command, pcOnly || !decision.allowedOnXr, decision);
            }
        }
        return new HudSnapshot(true, "Astra · " + mood, caption, activeEndpoint, card);
    }

    private static ActionOutcome postPinnedJson(
            String address,
            String fp,
            String bearer,
            String session,
            String path,
            String jsonBody) {
        HttpsURLConnection conn = null;
        try {
            conn = PinnedTls.openPinned(address, fp, path, 5_000, 8_000);
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            conn.setRequestProperty("Accept", "application/json");
            conn.setRequestProperty("Authorization", "Bearer " + bearer);
            if (session != null && !session.isEmpty()) {
                conn.setRequestProperty("X-Session", session);
            }
            byte[] bytes = jsonBody.getBytes(StandardCharsets.UTF_8);
            try (OutputStream out = conn.getOutputStream()) {
                out.write(bytes);
            }
            int status = conn.getResponseCode();
            String text = readBody(conn);
            String code = status >= 200 && status < 300 ? "OK" : "HTTP_" + status;
            try {
                JSONObject parsed = new JSONObject(text);
                if (parsed.has("code")) {
                    code = parsed.optString("code", code);
                }
            } catch (JSONException ignored) {
                // plain response
            }
            return new ActionOutcome(status >= 200 && status < 300, status, code, text);
        } catch (IOException | GeneralSecurityException err) {
            return new ActionOutcome(false, 0, "TLS_ERROR", err.getClass().getSimpleName());
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static String readBody(HttpsURLConnection conn) throws IOException {
        InputStream stream = null;
        try {
            stream = conn.getInputStream();
        } catch (IOException err) {
            stream = conn.getErrorStream();
        }
        if (stream == null) return "";
        try (InputStream in = stream) {
            return StationWireHelper.readBoundedUtf8(in, StationWireHelper.DEFAULT_MAX_RESPONSE_BYTES);
        }
    }
}
