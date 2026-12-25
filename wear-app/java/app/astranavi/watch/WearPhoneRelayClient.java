package app.astranavi.watch;

import android.Manifest;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothSocket;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;
import android.util.Log;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Set;
import java.util.UUID;
import java.util.regex.Pattern;
import org.json.JSONObject;

/**
 * Companion Bluetooth RFCOMM / local paired-phone relay client for Wear OS Watch Station.
 *
 * Allows the watch to relay talk, approve/deny (NEVER pcOnly!), decide_recovery (NEVER pcOnly!),
 * and handoff_open requests through the paired Android phone (PhoneWearRelayService) whenever
 * the watch lacks direct Wi-Fi or Tailscale connectivity.
 */
final class WearPhoneRelayClient {
    private static final String TAG = "AstraWearRelay";
    static final String PHONE_PACKAGE = "app.astranavi.station";
    static final String PHONE_MAIN_ACTIVITY = "app.astranavi.station.MainActivity";
    static final String ACTION_CLAIM_HANDOFF = "app.astranavi.station.CLAIM_HANDOFF";
    static final String EXTRA_HANDOFF_TICKET_ID = "app.astranavi.station.HANDOFF_TICKET_ID";
    static final String EXTRA_RELAY_SOURCE = "app.astranavi.station.RELAY_SOURCE";
    static final UUID BT_RELAY_UUID = UUID.fromString("0000a57a-0000-1000-8000-00805f9b34fb");
    static final int MAX_RELAY_PAYLOAD_BYTES = 65_536;

    static final String KEY_LAST_RELAY_ENVELOPE = "wear_last_relay_envelope";
    static final String KEY_LAST_RELAY_STATUS = "wear_last_relay_status";
    static final String KEY_LAST_RELAY_ERROR = "wear_last_relay_error";

    private static final Pattern HANDOFF_TICKET_ID = Pattern.compile("^[A-Za-z0-9_-]{8,96}$");
    private static final Pattern APPROVAL_ID = Pattern.compile("^[A-Za-z0-9_-]{16,40}$");
    private static final Pattern PROPOSAL_ID = Pattern.compile("^[A-Za-z0-9_:-]{6,80}$");

    static final class RelayAttempt {
        final boolean ok;
        final String transport;
        final String errorCode;
        final String detail;
        final String envelopeJson;

        RelayAttempt(
                boolean ok,
                String transport,
                String errorCode,
                String detail,
                String envelopeJson) {
            this.ok = ok;
            this.transport = transport;
            this.errorCode = errorCode;
            this.detail = detail;
            this.envelopeJson = envelopeJson;
        }
    }

    private WearPhoneRelayClient() {}

    static Intent buildPhoneHandoffIntent(String ticketId) {
        return new Intent(ACTION_CLAIM_HANDOFF)
                .setClassName(PHONE_PACKAGE, PHONE_MAIN_ACTIVITY)
                .putExtra(EXTRA_HANDOFF_TICKET_ID, ticketId)
                .putExtra(EXTRA_RELAY_SOURCE, "wear_phone_relay")
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
    }

    /**
     * Routes "Continue on Phone" cleanly through WearPhoneRelayClient:
     * 1. Builds a validated handoff_open relay envelope.
     * 2. If the paired phone app is locally resolvable, launches MainActivity with explicit ticket.
     * 3. Otherwise attempts Bluetooth RFCOMM companion relay to PhoneWearRelayService without
     *    ever crashing on a standalone watch.
     */
    static RelayAttempt openHandoffOnPhone(Context context, String ticketId) {
        if (context == null
                || ticketId == null
                || !HANDOFF_TICKET_ID.matcher(ticketId.trim()).matches()) {
            return record(
                    context,
                    new RelayAttempt(false, "none", "invalid-ticket", words(context, R.string.problem_other), ""));
        }
        String cleanTicket = ticketId.trim();
        String env = buildEnvelope("handoff_open", cleanTicket, true, false, "", cleanTicket);
        if (env == null) {
            return record(
                    context,
                    new RelayAttempt(false, "none", "encode-error", words(context, R.string.problem_other), ""));
        }
        try {
            Intent phoneIntent = buildPhoneHandoffIntent(cleanTicket);
            if (phoneIntent.resolveActivity(context.getPackageManager()) != null) {
                context.startActivity(phoneIntent);
                return record(
                        context,
                        new RelayAttempt(
                                true, "local-phone-intent", "", words(context, R.string.go_on_phone_open), env));
            }
        } catch (Exception ignored) {
            // Standalone watch without local phone companion package: fall through to Bluetooth relay.
        }
        if (trySendBluetoothRfcomm(context, env)) {
            return record(
                    context,
                    new RelayAttempt(
                            true, "bluetooth-rfcomm", "", words(context, R.string.go_on_phone_open), env));
        }
        return record(
                context,
                new RelayAttempt(
                        false,
                        "phone-unreachable",
                        "phone-unreachable",
                        words(context, R.string.problem_phone_away),
                        env));
    }

    static RelayAttempt relayRecoveryDecision(
            Context context, String proposalId, boolean allow, boolean pcOnly) {
        if (pcOnly && allow) {
            Log.w(TAG, "WearRelay refused pcOnly decide_recovery id=" + proposalId);
            return record(
                    context,
                    new RelayAttempt(
                            false, "blocked", "pc-only-approval", words(context, R.string.ask_on_pc), ""));
        }
        if (proposalId == null || !PROPOSAL_ID.matcher(proposalId.trim()).matches()) {
            return record(
                    context,
                    new RelayAttempt(false, "none", "invalid-id", words(context, R.string.problem_other), ""));
        }
        String env = buildEnvelope("decide_recovery", proposalId.trim(), allow, pcOnly, "", "");
        return dispatchEnvelope(context, env);
    }

    static RelayAttempt relayApproval(
            Context context, String approvalId, boolean allow, boolean pcOnly) {
        if (pcOnly && allow) {
            Log.w(TAG, "WearRelay refused pcOnly approve id=" + approvalId);
            return record(
                    context,
                    new RelayAttempt(
                            false, "blocked", "pc-only-approval", words(context, R.string.ask_on_pc), ""));
        }
        if (approvalId == null || !APPROVAL_ID.matcher(approvalId.trim()).matches()) {
            return record(
                    context,
                    new RelayAttempt(false, "none", "invalid-id", words(context, R.string.problem_other), ""));
        }
        String op = allow ? "approve" : "deny";
        String env = buildEnvelope(op, approvalId.trim(), allow, pcOnly, "", "");
        return dispatchEnvelope(context, env);
    }

    /**
     * Not named "ptt": phone apps up to beta 7 know that, and read neither for which PC the words
     * are nor whose they are.
     *
     * @param pc the PC these words were said to: a phone that belongs to another one refuses them
     * @param id the one they were sent to the PC with, which may have them without having answered
     */
    static RelayAttempt relayPttText(Context context, String text, String pc, String id) {
        if (text == null || text.trim().isEmpty()) {
            return record(
                    context,
                    new RelayAttempt(false, "none", "empty-text", words(context, R.string.problem_other), ""));
        }
        String clipped = text.trim();
        if (clipped.length() > 2000) clipped = clipped.substring(0, 2000);
        String env =
                meantFor(
                        pc,
                        WatchTalk.hash(context),
                        buildEnvelope("talk", id, false, false, clipped, ""));
        return dispatchEnvelope(context, env);
    }

    /** Relays a non-prose cross-device notification dismissal from Wear OS through the paired phone. */
    static RelayAttempt relayDismiss(Context context, String notificationId) {
        if (notificationId == null || !PROPOSAL_ID.matcher(notificationId.trim()).matches()) {
            return record(
                    context,
                    new RelayAttempt(false, "none", "invalid-id", words(context, R.string.problem_other), ""));
        }
        String cleanId = notificationId.trim();
        String env = buildEnvelope("dismiss", cleanId, false, false, "", "");
        return dispatchEnvelope(context, env);
    }

    /** Relays a Wear OS wrist-on presence heartbeat through the paired phone when off-Wi-Fi. */
    static RelayAttempt relayPresence(Context context, boolean wristOn) {
        try {
            String reqId = "wrel_" + System.currentTimeMillis();
            String env =
                    new JSONObject()
                            .put("v", 1)
                            .put("op", "presence")
                            .put("requestId", reqId)
                            .put("active", wristOn)
                            .put("wristOn", wristOn)
                            .put("sentAt", System.currentTimeMillis())
                            .toString();
            return dispatchEnvelope(context, env);
        } catch (Exception ignored) {
            return record(
                    context,
                    new RelayAttempt(false, "none", "encode-error", words(context, R.string.problem_other), ""));
        }
    }

    static String buildEnvelope(
            String op,
            String id,
            boolean allow,
            boolean pcOnly,
            String text,
            String ticketId) {
        try {
            String reqId = "wrel_" + System.currentTimeMillis();
            JSONObject obj =
                    new JSONObject()
                            .put("v", 1)
                            .put("op", op)
                            .put("requestId", reqId)
                            .put("id", id == null ? "" : id)
                            .put("allow", allow)
                            .put("pcOnly", pcOnly)
                            .put("sentAt", System.currentTimeMillis());
            if (text != null && !text.isEmpty()) obj.put("text", text);
            if (ticketId != null && !ticketId.isEmpty()) obj.put("ticketId", ticketId);
            String json = obj.toString();
            if (json.getBytes(StandardCharsets.UTF_8).length > MAX_RELAY_PAYLOAD_BYTES) {
                return null;
            }
            return json;
        } catch (Exception ignored) {
            return null;
        }
    }

    /** The phone passes words on to this PC only, and the PC takes them only from a watch that may talk. */
    private static String meantFor(String pc, String talkFor, String env) {
        try {
            return env == null
                    ? null
                    : new JSONObject(env).put("pc", pc).put("talkFor", talkFor).toString();
        } catch (Exception ignored) {
            return null;
        }
    }

    private static RelayAttempt dispatchEnvelope(Context context, String env) {
        if (env == null) {
            return record(
                    context,
                    new RelayAttempt(false, "none", "payload-too-large", words(context, R.string.problem_other), ""));
        }
        if (trySendBluetoothRfcomm(context, env)) {
            return record(
                    context,
                    new RelayAttempt(true, "bluetooth-rfcomm", "", "", env));
        }
        return record(
                context,
                new RelayAttempt(
                        false,
                        "bluetooth-unavailable",
                        "phone-bt-offline",
                        words(context, R.string.problem_no_answer),
                        env));
    }

    private static String words(Context context, int id) {
        return context == null ? "" : context.getString(id);
    }

    private static boolean trySendBluetoothRfcomm(Context context, String envelopeJson) {
        if (context == null || envelopeJson == null) return false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                && context.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT)
                        != PackageManager.PERMISSION_GRANTED) {
            return false;
        }
        try {
            BluetoothManager bm = context.getSystemService(BluetoothManager.class);
            BluetoothAdapter adapter = bm == null ? null : bm.getAdapter();
            if (adapter == null || !adapter.isEnabled()) return false;
            Set<BluetoothDevice> bonded = adapter.getBondedDevices();
            if (bonded == null || bonded.isEmpty()) return false;
            byte[] bytes = (envelopeJson + "\n").getBytes(StandardCharsets.UTF_8);
            for (BluetoothDevice dev : bonded) {
                try (BluetoothSocket sock =
                        dev.createRfcommSocketToServiceRecord(BT_RELAY_UUID)) {
                    sock.connect();
                    OutputStream out = sock.getOutputStream();
                    out.write(bytes);
                    out.flush();
                    BufferedReader br =
                            new BufferedReader(
                                    new InputStreamReader(
                                            sock.getInputStream(), StandardCharsets.UTF_8));
                    String line = br.readLine();
                    if (line != null && new JSONObject(line).optBoolean("ok", false)) {
                        return true;
                    }
                } catch (Exception ignored) {
                    // Try next bonded companion device
                }
            }
        } catch (Exception ignored) {
            return false;
        }
        return false;
    }

    /**
     * Strips user prose before storing any relay envelope in plaintext SharedPreferences.
     * Never persists op="talk" envelopes or any "text" field to watch_station.xml.
     */
    private static String sanitizeEnvelopeForPrefs(String envelopeJson) {
        if (envelopeJson == null || envelopeJson.isEmpty()) return null;
        try {
            JSONObject obj = new JSONObject(envelopeJson);
            String op = obj.optString("op", "");
            if ("talk".equals(op)) return null;
            obj.remove("text");
            return obj.toString();
        } catch (Exception ignored) {
            return null;
        }
    }

    private static RelayAttempt record(Context context, RelayAttempt attempt) {
        if (context != null) {
            SharedPreferences.Editor ed =
                    WatchStationClient.prefs(context)
                            .edit()
                            .putString(KEY_LAST_RELAY_STATUS, attempt.transport)
                            .putString(KEY_LAST_RELAY_ERROR, attempt.errorCode);
            String safeEnvelope = sanitizeEnvelopeForPrefs(attempt.envelopeJson);
            if (safeEnvelope != null && !safeEnvelope.isEmpty()) {
                ed.putString(KEY_LAST_RELAY_ENVELOPE, safeEnvelope);
            }
            ed.apply();
        }
        Log.i(
                TAG,
                "WearRelay ok="
                        + attempt.ok
                        + " transport="
                        + attempt.transport
                        + " code="
                        + attempt.errorCode);
        return attempt;
    }
}
