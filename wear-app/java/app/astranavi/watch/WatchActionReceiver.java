package app.astranavi.watch;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;
import org.json.JSONObject;

/**
 * Sends one answer, message or sign of life over pinned TLS on behalf of this app. Not exported:
 * no other app can reach it.
 */
public final class WatchActionReceiver extends BroadcastReceiver {
    private static final String TAG = "AstraWatchAction";
    static final String ACTION_APPROVE = "app.astranavi.watch.ACTION_APPROVE";
    static final String ACTION_DECIDE_RECOVERY = "app.astranavi.watch.ACTION_DECIDE_RECOVERY";
    static final String ACTION_DISMISS = "app.astranavi.watch.ACTION_DISMISS";
    static final String ACTION_PRESENCE_HEARTBEAT = "app.astranavi.watch.ACTION_PRESENCE_HEARTBEAT";
    static final String ACTION_PTT = "app.astranavi.watch.ACTION_PTT";
    static final String ACTION_RELAY_FALLBACK = "app.astranavi.watch.ACTION_RELAY_FALLBACK";
    static final String EXTRA_APPROVAL_ID = "approval_id";
    static final String EXTRA_PROPOSAL_ID = "proposal_id";
    static final String EXTRA_NOTIFICATION_ID = "notification_id";
    static final String EXTRA_APPROVAL_TOKEN_JSON = "approval_token_json";
    static final String EXTRA_WRIST_ON = "wrist_on";
    static final String EXTRA_ALLOW = "allow";
    static final String EXTRA_PC_ONLY = "pc_only";
    static final String EXTRA_TEXT = "text";
    static final String EXTRA_OP = "op";

    @Override
    public void onReceive(final Context context, final Intent intent) {
        if (context == null || intent == null || intent.getAction() == null) return;
        final String action = intent.getAction();
        final PendingResult pending = goAsync();
        Thread t =
                new Thread(
                        () -> {
                            try {
                                if (ACTION_DECIDE_RECOVERY.equals(action)) {
                                    String proposalId = intent.getStringExtra(EXTRA_PROPOSAL_ID);
                                    boolean allow = intent.getBooleanExtra(EXTRA_ALLOW, false);
                                    boolean pcOnly = intent.getBooleanExtra(EXTRA_PC_ONLY, false);
                                    WatchStationClient.ApprovalResult res =
                                            WatchStationClient.respondRecovery(
                                                    context, proposalId, allow);
                                    if (!res.ok
                                            && WatchStationClient.shouldFallbackToPhoneRelay(
                                                    res.httpStatus)
                                            && !(allow && pcOnly)) {
                                        WearPhoneRelayClient.RelayAttempt relay =
                                                WearPhoneRelayClient.relayRecoveryDecision(
                                                        context, proposalId, allow, pcOnly);
                                        if (relay.ok) {
                                            res =
                                                    new WatchStationClient.ApprovalResult(
                                                            true, 200, relay.detail, "");
                                        }
                                    }
                                    if (res.ok) WatchHaptics.vibrateTapConfirm(context);
                                    Log.i(
                                            TAG,
                                            "WatchAction recovery id="
                                                    + proposalId
                                                    + " allow="
                                                    + allow
                                                    + " ok="
                                                    + res.ok
                                                    + " status="
                                                    + res.httpStatus
                                                    + " code="
                                                    + res.errorCode);
                                } else if (ACTION_APPROVE.equals(action)) {
                                    String id = intent.getStringExtra(EXTRA_APPROVAL_ID);
                                    boolean allow = intent.getBooleanExtra(EXTRA_ALLOW, false);
                                    boolean pcOnly = intent.getBooleanExtra(EXTRA_PC_ONLY, false);
                                    JSONObject tokenJson =
                                            parseTokenJson(
                                                    intent.getStringExtra(EXTRA_APPROVAL_TOKEN_JSON));
                                    WatchStationClient.ApprovalResult res =
                                            tokenJson != null
                                                    ? WatchStationClient.respondApprovalWithToken(
                                                            context, id, allow, tokenJson)
                                                    : WatchStationClient.respondApproval(
                                                            context, id, allow);
                                    if (!res.ok
                                            && WatchStationClient.shouldFallbackToPhoneRelay(
                                                    res.httpStatus)
                                            && !(allow && pcOnly)) {
                                        WearPhoneRelayClient.RelayAttempt relay =
                                                WearPhoneRelayClient.relayApproval(
                                                        context, id, allow, pcOnly);
                                        if (relay.ok) {
                                            res =
                                                    new WatchStationClient.ApprovalResult(
                                                            true, 200, relay.detail, "");
                                        }
                                    }
                                    if (res.ok) WatchHaptics.vibrateTapConfirm(context);
                                    Log.i(
                                            TAG,
                                            "WatchAction approve id="
                                                    + id
                                                    + " allow="
                                                    + allow
                                                    + " ok="
                                                    + res.ok
                                                    + " status="
                                                    + res.httpStatus
                                                    + " code="
                                                    + res.errorCode);
                                } else if (ACTION_DISMISS.equals(action)) {
                                    String notifId = intent.getStringExtra(EXTRA_NOTIFICATION_ID);
                                    boolean synced =
                                            WatchStationClient.sendContinuityDismiss(
                                                    context, notifId);
                                    if (!synced) {
                                        WearPhoneRelayClient.relayDismiss(context, notifId);
                                    }
                                    WatchHaptics.vibrateTapConfirm(context);
                                    Log.i(
                                            TAG,
                                            "WatchAction dismiss id="
                                                    + notifId
                                                    + " directSynced="
                                                    + synced);
                                } else if (ACTION_PRESENCE_HEARTBEAT.equals(action)) {
                                    boolean wristOn = intent.getBooleanExtra(EXTRA_WRIST_ON, true);
                                    boolean ok =
                                            WatchStationClient.sendWatchPresenceHeartbeat(
                                                    context, wristOn);
                                    if (!ok) {
                                        WearPhoneRelayClient.relayPresence(context, wristOn);
                                    }
                                } else if (ACTION_PTT.equals(action)) {
                                    String text = intent.getStringExtra(EXTRA_TEXT);
                                    String pc = WatchStationClient.pairedPc(context);
                                    String id = WatchStationClient.newMessageId();
                                    WatchStationClient.PttResult res =
                                            WatchStationClient.sendPushToTalkText(
                                                    context, text, pc, id);
                                    if (WatchStationClient.mayGoOverPhone(res)) {
                                        WearPhoneRelayClient.RelayAttempt relay =
                                                WearPhoneRelayClient.relayPttText(
                                                        context, text, pc, id);
                                        if (relay.ok) {
                                            res =
                                                    new WatchStationClient.PttResult(
                                                            true,
                                                            200,
                                                            text,
                                                            "",
                                                            "happy",
                                                            null);
                                        }
                                    }
                                    if (res.ok) WatchHaptics.vibrateMissionComplete(context);
                                    Log.i(
                                            TAG,
                                            "WatchAction ptt ok="
                                                    + res.ok
                                                    + " status="
                                                    + res.httpStatus
                                                    + " replyLen="
                                                    + (res.reply == null ? 0 : res.reply.length()));
                                } else if (ACTION_RELAY_FALLBACK.equals(action)) {
                                    String op = intent.getStringExtra(EXTRA_OP);
                                    boolean allow = intent.getBooleanExtra(EXTRA_ALLOW, false);
                                    boolean pcOnly = intent.getBooleanExtra(EXTRA_PC_ONLY, false);
                                    if ("decide_recovery".equals(op)) {
                                        WearPhoneRelayClient.relayRecoveryDecision(
                                                context,
                                                intent.getStringExtra(EXTRA_PROPOSAL_ID),
                                                allow,
                                                pcOnly);
                                    } else if ("approve".equals(op) || "deny".equals(op)) {
                                        WearPhoneRelayClient.relayApproval(
                                                context,
                                                intent.getStringExtra(EXTRA_APPROVAL_ID),
                                                "approve".equals(op),
                                                pcOnly);
                                    } else if ("ptt".equals(op) && WatchTalk.allowed(context)) {
                                        WearPhoneRelayClient.relayPttText(
                                                context,
                                                intent.getStringExtra(EXTRA_TEXT),
                                                WatchStationClient.pairedPc(context),
                                                WatchStationClient.newMessageId());
                                    } else if ("dismiss".equals(op)) {
                                        WearPhoneRelayClient.relayDismiss(
                                                context,
                                                intent.getStringExtra(EXTRA_NOTIFICATION_ID));
                                    }
                                }
                            } finally {
                                pending.finish();
                            }
                        },
                        "astra-watch-action");
        t.setDaemon(true);
        t.start();
    }

    private static JSONObject parseTokenJson(String raw) {
        if (raw == null || raw.trim().isEmpty()) return null;
        try {
            return new JSONObject(raw.trim());
        } catch (Exception ignored) {
            return null;
        }
    }
}
