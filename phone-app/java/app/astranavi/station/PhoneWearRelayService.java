package app.astranavi.station;

import android.Manifest;
import android.app.NotificationManager;
import android.app.Service;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothServerSocket;
import android.bluetooth.BluetoothSocket;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.IBinder;
import android.util.Log;
import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Pattern;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;

/**
 * Non-exported local companion relay service allowing a paired Wear OS watch to forward
 * talk, approve, deny, decide_recovery, handoff_open, and status requests through the paired
 * Android phone over Bluetooth RFCOMM / companion channel when the watch lacks direct Wi-Fi
 * or Tailscale connectivity.
 *
 * Security invariants:
 * - android:exported="false" in AndroidManifest.xml; ZERO FOREGROUND_SERVICE usage.
 * - STRICTLY REFUSES pcOnly approvals & recovery approvals BEFORE touching the network.
 * - Uses TokenVault sealed credentials + PinnedTls certificate pinning exclusively.
 * - Enforces <= 64 KiB envelope cap and NEVER logs private reply prose or tokens.
 */
public final class PhoneWearRelayService extends Service {
    private static final String TAG = "AstraPhoneWearRelay";
    static final String ACTION_RELAY_REQUEST = "app.astranavi.station.WEAR_RELAY_REQUEST";
    static final String EXTRA_RELAY_PAYLOAD = "relay_payload";
    static final String KEY_LAST_RELAY_RESULT = "wear_last_relay_result";
    static final UUID BT_RELAY_UUID = UUID.fromString("0000a57a-0000-1000-8000-00805f9b34fb");
    static final int MAX_RELAY_PAYLOAD_BYTES = 65_536;

    private static final Pattern APPROVAL_ID = Pattern.compile("^[A-Za-z0-9_-]{16,40}$");
    private static final Pattern PROPOSAL_ID = Pattern.compile("^[A-Za-z0-9_:-]{6,80}$");
    private static final Pattern HANDOFF_TICKET_ID = Pattern.compile("^[A-Za-z0-9_-]{8,96}$");
    private static final Pattern TALK_HASH = Pattern.compile("^[a-f0-9]{64}$");
    private static final Pattern SESSION_KEY = Pattern.compile("^[A-Za-z0-9_-]{40,50}$");
    private static final AtomicBoolean BT_LISTENER_RUNNING = new AtomicBoolean(false);
    private static volatile BluetoothServerSocket activeServerSocket = null;
    private static volatile Thread btListenerThread = null;

    static final class RelayResult {
        final boolean ok;
        final int httpStatus;
        final String op;
        final String requestId;
        final String errorCode;
        final String detail;

        RelayResult(
                boolean ok,
                int httpStatus,
                String op,
                String requestId,
                String errorCode,
                String detail) {
            this.ok = ok;
            this.httpStatus = httpStatus;
            this.op = op;
            this.requestId = requestId;
            this.errorCode = errorCode;
            this.detail = detail;
        }

        JSONObject toNonSecretJson() {
            JSONObject obj = new JSONObject();
            try {
                obj.put("ok", ok)
                        .put("status", httpStatus)
                        .put("op", op)
                        .put("requestId", requestId)
                        .put("errorCode", errorCode)
                        .put("detail", detail)
                        .put("at", System.currentTimeMillis());
            } catch (Exception ignored) {
                // ignore
            }
            return obj;
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, final int startId) {
        if (intent == null || !ACTION_RELAY_REQUEST.equals(intent.getAction())) {
            stopSelf(startId);
            return START_NOT_STICKY;
        }
        final String payload = intent.getStringExtra(EXTRA_RELAY_PAYLOAD);
        Thread worker =
                new Thread(
                        () -> {
                            try {
                                processEnvelopeBlocking(getApplicationContext(), payload);
                            } finally {
                                stopSelf(startId);
                            }
                        },
                        "astra-phone-wear-relay");
        worker.setDaemon(true);
        worker.start();
        return START_NOT_STICKY;
    }

    /**
     * Validates and executes one Wear OS relay envelope against the pinned desktop Station.
     * Persists a non-secret RelayResult summary in SharedPreferences.
     */
    static RelayResult processEnvelopeBlocking(Context context, String rawJson) {
        if (context == null || rawJson == null || rawJson.trim().isEmpty()) {
            return recordResult(
                    context,
                    new RelayResult(false, 400, "unknown", "", "empty-payload", "Empty relay payload"));
        }
        byte[] rawBytes = rawJson.getBytes(StandardCharsets.UTF_8);
        if (rawBytes.length > MAX_RELAY_PAYLOAD_BYTES) {
            return recordResult(
                    context,
                    new RelayResult(false, 413, "unknown", "", "payload-too-large", "Relay cap exceeded"));
        }

        JSONObject env;
        try {
            env = new JSONObject(rawJson);
        } catch (Exception err) {
            return recordResult(
                    context,
                    new RelayResult(false, 400, "unknown", "", "invalid-json", "Malformed relay JSON"));
        }

        String op = env.optString("op", "").trim();
        String requestId = env.optString("requestId", "").trim();
        String targetId = env.optString("id", "").trim();
        boolean allow = env.optBoolean("allow", "approve".equals(op));
        boolean reqPcOnly = env.optBoolean("pcOnly", false) || env.optBoolean("sensitive", false);

        if ("handoff_open".equals(op)) {
            String ticketId = env.optString("ticketId", targetId).trim();
            if (!HANDOFF_TICKET_ID.matcher(ticketId).matches()) {
                return recordResult(
                        context,
                        new RelayResult(false, 400, op, requestId, "invalid-ticket", "Invalid handoff ticket"));
            }
            NotificationManager nm = context.getSystemService(NotificationManager.class);
            if (nm != null) nm.cancel(AlertPollerService.HANDOFF_NOTIFY_ID);
            Intent openIntent =
                    new Intent(context, MainActivity.class)
                            .setAction(MainActivity.ACTION_CLAIM_HANDOFF)
                            .putExtra(MainActivity.EXTRA_HANDOFF_TICKET_ID, ticketId)
                            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            try {
                context.startActivity(openIntent);
                return recordResult(
                        context,
                        new RelayResult(true, 200, op, requestId, "", "Opened handoff on phone"));
            } catch (Exception err) {
                return recordResult(
                        context,
                        new RelayResult(false, 500, op, requestId, "launch-failed", "Unable to open phone UI"));
            }
        }

        SharedPreferences prefs =
                context.getSharedPreferences(MainActivity.PREFS, Context.MODE_PRIVATE);

        // Hard pcOnly guard BEFORE touching the network: check both envelope flag and cached state.
        if ("approve".equals(op)) {
            boolean cachedPcOnly =
                    prefs.getBoolean(CompanionStateStore.KEY_APPROVAL_PC_ONLY, false)
                            && targetId.equals(prefs.getString(CompanionStateStore.KEY_APPROVAL_ID, ""));
            if (reqPcOnly || cachedPcOnly) {
                Log.w(TAG, "Refused pcOnly approval relay op=approve id=" + targetId);
                return recordResult(
                        context,
                        new RelayResult(
                                false, 403, op, requestId, "pc-only-approval", "Approve on PC only"));
            }
        }
        if ("decide_recovery".equals(op) && allow) {
            boolean cachedRecPcOnly =
                    prefs.getBoolean(CompanionStateStore.KEY_RECOVERY_PC_ONLY, false)
                            && targetId.equals(
                                    prefs.getString(CompanionStateStore.KEY_RECOVERY_PROPOSAL_ID, ""));
            if (reqPcOnly || cachedRecPcOnly) {
                Log.w(TAG, "Refused pcOnly recovery relay op=decide_recovery id=" + targetId);
                return recordResult(
                        context,
                        new RelayResult(
                                false, 403, op, requestId, "pc-only-approval", "Approve on PC only"));
            }
        }

        String address = prefs.getString(MainActivity.KEY_ADDRESS, null);
        String fingerprint = prefs.getString(MainActivity.KEY_FINGERPRINT, null);
        String bearer = TokenVault.getToken(prefs, MainActivity.KEY_ALERT_TOKEN);
        String session = TokenVault.getToken(prefs, MainActivity.KEY_SESSION_TOKEN);
        if (address == null || fingerprint == null || bearer == null || bearer.isEmpty()) {
            return recordResult(
                    context,
                    new RelayResult(false, 0, op, requestId, "unpaired", "Phone not paired with Station"));
        }
        // What was said to one PC is not passed on to another one the phone belongs to by now.
        String meantFor = env.optString("pc", "").trim();
        if (!meantFor.isEmpty() && !meantFor.equalsIgnoreCase(fingerprint)) {
            return recordResult(
                    context,
                    new RelayResult(false, 409, op, requestId, "other-pc", "Meant for another PC"));
        }

        if ("approve".equals(op) || "deny".equals(op)) {
            if (!APPROVAL_ID.matcher(targetId).matches()) {
                return recordResult(
                        context,
                        new RelayResult(false, 400, op, requestId, "invalid-id", "Invalid approval id"));
            }
            boolean allowFlag = "approve".equals(op);
            JSONObject approvalToken = env.optJSONObject("approvalToken");
            String routePath = approvalToken != null ? "/api/continuity/approve" : "/approve";
            return recordResult(
                    context,
                    postPinnedJson(
                            context,
                            prefs,
                            address,
                            fingerprint,
                            bearer,
                            session,
                            routePath,
                            op,
                            requestId,
                            targetId,
                            false,
                            buildApprovalJson(targetId, allowFlag, approvalToken)));
        }

        if ("dismiss".equals(op)) {
            String dismissId = env.optString("notificationId", targetId).trim();
            if (!PROPOSAL_ID.matcher(dismissId).matches()) {
                return recordResult(
                        context,
                        new RelayResult(false, 400, op, requestId, "invalid-id", "Invalid notification id"));
            }
            LiveMissionNotificationHelper.handleCrossDeviceDismissal(context, dismissId);
            return recordResult(
                    context,
                    postPinnedJson(
                            context,
                            prefs,
                            address,
                            fingerprint,
                            bearer,
                            session,
                            "/api/continuity/dismiss",
                            op,
                            requestId,
                            dismissId,
                            false,
                            buildDismissJson(dismissId, "watch")));
        }

        if ("presence".equals(op)) {
            boolean wristOn = env.optBoolean("wristOn", true);
            boolean active = env.optBoolean("active", wristOn);
            return recordResult(
                    context,
                    postPinnedJson(
                            context,
                            prefs,
                            address,
                            fingerprint,
                            bearer,
                            session,
                            "/api/continuity/presence",
                            op,
                            requestId,
                            "",
                            false,
                            buildWatchPresenceJson(active, wristOn)));
        }

        if ("decide_recovery".equals(op)) {
            if (!PROPOSAL_ID.matcher(targetId).matches()) {
                return recordResult(
                        context,
                        new RelayResult(false, 400, op, requestId, "invalid-id", "Invalid proposal id"));
            }
            return recordResult(
                    context,
                    postPinnedJson(
                            context,
                            prefs,
                            address,
                            fingerprint,
                            bearer,
                            session,
                            "/api/mission/inbox/act",
                            op,
                            requestId,
                            targetId,
                            true,
                            buildRecoveryJson(targetId, allow)));
        }

        // Named "ptt" up to beta 7, where a phone passed words on without asking for whom and for
        // which PC. By the new name such a phone refuses them, and this one refuses the old name.
        if ("talk".equals(op)) {
            String text = env.optString("text", "").trim();
            if (text.isEmpty() || text.length() > 2000) {
                return recordResult(
                        context,
                        new RelayResult(false, 400, op, requestId, "invalid-text", "Invalid words"));
            }
            // This phone's sign-in is not enough: the PC asks whether the watch may talk.
            String talkFor = env.optString("talkFor", "");
            if (!TALK_HASH.matcher(talkFor).matches()) {
                return recordResult(
                        context,
                        new RelayResult(false, 403, op, requestId, "not-allowed", "Watch may not talk"));
            }
            return recordResult(
                    context,
                    postPinnedJson(
                            context,
                            prefs,
                            address,
                            fingerprint,
                            bearer,
                            session,
                            "/api/companion/ptt",
                            op,
                            requestId,
                            "",
                            false,
                            buildTalkJson(targetId, text, talkFor)));
        }

        return recordResult(
                context,
                new RelayResult(false, 400, op, requestId, "unsupported-op", "Unsupported relay op"));
    }

    /**
     * Starts the bounded paired-phone Bluetooth RFCOMM relay accept loop while the app is active.
     * Guarded by BLUETOOTH_CONNECT, paired Station state, and zero FOREGROUND_SERVICE usage.
     */
    static void startBluetoothRelayListener(Context context) {
        if (context == null) return;
        final Context appCtx = context.getApplicationContext();
        SharedPreferences prefs = appCtx.getSharedPreferences(MainActivity.PREFS, Context.MODE_PRIVATE);
        String address = prefs.getString(MainActivity.KEY_ADDRESS, null);
        String fingerprint = prefs.getString(MainActivity.KEY_FINGERPRINT, null);
        if (address == null || fingerprint == null) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                && appCtx.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT)
                        != PackageManager.PERMISSION_GRANTED) {
            return;
        }
        if (!BT_LISTENER_RUNNING.compareAndSet(false, true)) return;
        Thread listener =
                new Thread(
                        () -> {
                            BluetoothServerSocket server = null;
                            try {
                                BluetoothManager bm = appCtx.getSystemService(BluetoothManager.class);
                                BluetoothAdapter adapter = bm == null ? null : bm.getAdapter();
                                if (adapter == null || !adapter.isEnabled()) return;
                                server =
                                        adapter.listenUsingRfcommWithServiceRecord(
                                                "AstraWearRelay", BT_RELAY_UUID);
                                activeServerSocket = server;
                                while (BT_LISTENER_RUNNING.get()) {
                                    BluetoothSocket client = null;
                                    try {
                                        client = server.accept();
                                        if (client == null) continue;
                                        String envelope =
                                                readBoundedUtf8(
                                                        client.getInputStream(),
                                                        MAX_RELAY_PAYLOAD_BYTES);
                                        RelayResult res = processEnvelopeBlocking(appCtx, envelope);
                                        byte[] resp =
                                                (res.toNonSecretJson().toString() + "\n")
                                                        .getBytes(StandardCharsets.UTF_8);
                                        client.getOutputStream().write(resp);
                                        client.getOutputStream().flush();
                                    } catch (Exception ignored) {
                                        if (!BT_LISTENER_RUNNING.get()) break;
                                    } finally {
                                        if (client != null) {
                                            try {
                                                client.close();
                                            } catch (Exception ignored) {
                                                // ignore close failure
                                            }
                                        }
                                    }
                                }
                            } catch (Exception ignored) {
                                // Bluetooth unavailable or listener closed
                            } finally {
                                activeServerSocket = null;
                                BT_LISTENER_RUNNING.set(false);
                                btListenerThread = null;
                                if (server != null) {
                                    try {
                                        server.close();
                                    } catch (Exception ignored) {
                                        // ignore close failure
                                    }
                                }
                            }
                        },
                        "astra-phone-wear-bt-listener");
        listener.setDaemon(true);
        btListenerThread = listener;
        listener.start();
    }

    /** Stops the Bluetooth RFCOMM relay listener cleanly when the phone app leaves the foreground. */
    static void stopBluetoothRelayListener() {
        BT_LISTENER_RUNNING.set(false);
        BluetoothServerSocket server = activeServerSocket;
        activeServerSocket = null;
        if (server != null) {
            try {
                server.close();
            } catch (Exception ignored) {
                // ignore close failure
            }
        }
        Thread thread = btListenerThread;
        if (thread != null) {
            thread.interrupt();
        }
    }

    /**
     * Optional paired Bluetooth RFCOMM single-connection reader helper for physical Watch-to-Phone
     * companion link when Watch has no direct Wi-Fi/Tailscale. Guarded by BLUETOOTH_CONNECT.
     */
    static boolean handleSingleBluetoothRelayConnection(Context context) {
        if (context == null) return false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                && context.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT)
                        != PackageManager.PERMISSION_GRANTED) {
            return false;
        }
        BluetoothManager bm = context.getSystemService(BluetoothManager.class);
        BluetoothAdapter adapter = bm == null ? null : bm.getAdapter();
        if (adapter == null || !adapter.isEnabled()) return false;
        try (BluetoothServerSocket server =
                adapter.listenUsingRfcommWithServiceRecord("AstraWearRelay", BT_RELAY_UUID)) {
            try (BluetoothSocket client = server.accept(3_000)) {
                if (client == null) return false;
                String envelope = readBoundedUtf8(client.getInputStream(), MAX_RELAY_PAYLOAD_BYTES);
                RelayResult res = processEnvelopeBlocking(context, envelope);
                byte[] resp = (res.toNonSecretJson().toString() + "\n").getBytes(StandardCharsets.UTF_8);
                client.getOutputStream().write(resp);
                client.getOutputStream().flush();
                return res.ok;
            }
        } catch (Exception ignored) {
            return false;
        }
    }

    private static RelayResult postPinnedJson(
            Context context,
            SharedPreferences prefs,
            String address,
            String fingerprint,
            String bearer,
            String session,
            String path,
            String op,
            String requestId,
            String targetId,
            boolean isRecovery,
            String jsonBody) {
        if (jsonBody == null) {
            return new RelayResult(false, 400, op, requestId, "encode-error", "Failed to encode payload");
        }
        HttpsURLConnection conn = null;
        try {
            byte[] payload = jsonBody.getBytes(StandardCharsets.UTF_8);
            conn = PinnedTls.openPinned(address, fingerprint, path);
            conn.setConnectTimeout(5_000);
            conn.setReadTimeout(8_000);
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setRequestProperty("Authorization", "Bearer " + bearer);
            if (session != null && SESSION_KEY.matcher(session).matches()) {
                conn.setRequestProperty("X-Session", session);
            }
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("Accept", "application/json");
            conn.setFixedLengthStreamingMode(payload.length);
            try (OutputStream out = conn.getOutputStream()) {
                out.write(payload);
            }
            int status = conn.getResponseCode();
            if (status >= 200 && status < 300) {
                if (isRecovery && !targetId.isEmpty()) {
                    CompanionStateStore.noteRecoveryAnswered(context, targetId);
                } else if (("approve".equals(op) || "deny".equals(op)) && !targetId.isEmpty()) {
                    CompanionStateStore.noteApprovalAnswered(context, targetId);
                }
                AstraStatusWidgetProvider.refreshAll(context);
                return new RelayResult(true, status, op, requestId, "", "Relayed OK");
            }
            String errBody = readBoundedUtf8(conn.getErrorStream(), 8_192);
            String errCode = parseField(errBody, "error");
            String structuredCode = parseField(errBody, "code");
            if (status == 403
                    && ("pc-only-approval".equals(errCode)
                            || "PC_ONLY_ACTION_REJECTED".equals(structuredCode))) {
                if (isRecovery) CompanionStateStore.markRecoveryPcOnly(context, targetId);
                else CompanionStateStore.markApprovalPcOnly(context, targetId);
                return new RelayResult(false, 403, op, requestId, "pc-only-approval", "Approve on PC only");
            }
            if (status == 401) {
                String need = parseField(errBody, "need");
                TokenVault.clearToken(prefs, MainActivity.KEY_SESSION_TOKEN);
                return new RelayResult(
                        false, 401, op, requestId, need.isEmpty() ? "sign-in" : need, "Auth required");
            }
            return new RelayResult(false, status, op, requestId, "http-" + status, "HTTP " + status);
        } catch (Exception err) {
            return new RelayResult(
                    false, 0, op, requestId, "network", err.getClass().getSimpleName());
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static RelayResult recordResult(Context context, RelayResult res) {
        if (context != null) {
            SharedPreferences prefs =
                    context.getSharedPreferences(MainActivity.PREFS, Context.MODE_PRIVATE);
            prefs.edit().putString(KEY_LAST_RELAY_RESULT, res.toNonSecretJson().toString()).apply();
        }
        Log.i(
                TAG,
                "WearRelay op="
                        + res.op
                        + " ok="
                        + res.ok
                        + " status="
                        + res.httpStatus
                        + " code="
                        + res.errorCode);
        return res;
    }

    private static String buildApprovalJson(String id, boolean allow, JSONObject approvalToken) {
        try {
            JSONObject obj = new JSONObject().put("id", id).put("allow", allow);
            if (approvalToken != null) {
                obj.put("approvalId", id);
                obj.put("endpoint", "watch");
                obj.put("approvalToken", approvalToken);
            }
            return obj.toString();
        } catch (Exception ignored) {
            return null;
        }
    }

    private static String buildDismissJson(String notificationId, String byEndpoint) {
        try {
            return new JSONObject()
                    .put("notificationId", notificationId)
                    .put("byEndpoint", byEndpoint)
                    .toString();
        } catch (Exception ignored) {
            return null;
        }
    }

    private static String buildWatchPresenceJson(boolean active, boolean wristOn) {
        try {
            return new JSONObject()
                    .put("endpoint", "watch")
                    .put("active", active)
                    .put("wristOn", wristOn)
                    .toString();
        } catch (Exception ignored) {
            return null;
        }
    }

    private static String buildRecoveryJson(String proposalId, boolean allow) {
        try {
            return new JSONObject()
                    .put("action", "decide_recovery")
                    .put("proposalId", proposalId)
                    .put("allow", allow)
                    .toString();
        } catch (Exception ignored) {
            return null;
        }
    }

    /** @param id the watch's own for these words: they may have reached the PC without this phone */
    private static String buildTalkJson(String id, String text, String talkFor) {
        try {
            // Talk, and never one of the commands a signed-in phone may say. The watch is told
            // only that she has the words, so there is no answer to wait for.
            return new JSONObject()
                    .put("id", id)
                    .put("text", text)
                    .put("talkFor", talkFor)
                    .put("waitForReplyMs", 0)
                    .toString();
        } catch (Exception ignored) {
            return null;
        }
    }

    private static String readBoundedUtf8(InputStream in, int maxBytes) {
        if (in == null) return "";
        StringBuilder sb = new StringBuilder();
        try (BufferedReader br =
                new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8))) {
            char[] buf = new char[512];
            int n;
            while ((n = br.read(buf)) != -1 && sb.length() < maxBytes) {
                sb.append(buf, 0, n);
            }
        } catch (Exception ignored) {
            return sb.toString();
        }
        return sb.toString();
    }

    private static String parseField(String raw, String field) {
        if (raw == null || raw.isEmpty()) return "";
        try {
            return new JSONObject(raw).optString(field, "").trim();
        } catch (Exception ignored) {
            return "";
        }
    }
}
