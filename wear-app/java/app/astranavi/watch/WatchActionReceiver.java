package app.astranavi.watch;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

/**
 * Non-exported receiver executing one-tap Watch Tile Approve / Deny and PTT dispatches
 * over certificate-pinned TLS with Wear OS haptic feedback.
 */
public final class WatchActionReceiver extends BroadcastReceiver {
    private static final String TAG = "AstraWatchAction";
    static final String ACTION_APPROVE = "app.astranavi.watch.ACTION_APPROVE";
    static final String ACTION_DECIDE_RECOVERY = "app.astranavi.watch.ACTION_DECIDE_RECOVERY";
    static final String ACTION_PTT = "app.astranavi.watch.ACTION_PTT";
    static final String ACTION_RELAY_FALLBACK = "app.astranavi.watch.ACTION_RELAY_FALLBACK";
    static final String EXTRA_APPROVAL_ID = "approval_id";
    static final String EXTRA_PROPOSAL_ID = "proposal_id";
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
                                    WatchStationClient.ApprovalResult res =
                                            WatchStationClient.respondRecovery(
                                                    context, proposalId, allow);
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
                                    WatchStationClient.ApprovalResult res =
                                            WatchStationClient.respondApproval(context, id, allow);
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
                                } else if (ACTION_PTT.equals(action)) {
                                    String text = intent.getStringExtra(EXTRA_TEXT);
                                    WatchStationClient.PttResult res =
                                            WatchStationClient.sendPushToTalkText(context, text);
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
                                    } else if ("ptt".equals(op)) {
                                        WearPhoneRelayClient.relayPttText(
                                                context, intent.getStringExtra(EXTRA_TEXT));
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
}
