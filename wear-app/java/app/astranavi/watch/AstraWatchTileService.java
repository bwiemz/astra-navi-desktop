package app.astranavi.watch;

import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.Binder;
import android.os.IBinder;
import android.util.Log;
import java.util.Locale;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Wear OS Tile provider service (androidx.wear.tiles.action.BIND_TILE_PROVIDER) exposing
 * Astra Watch Station's live dynamic tile snapshot (expression, quick-glance status, label,
 * subtitle, pending count, ambient flag, and safe one-tap actions with pcOnly Approve omitted).
 */
public final class AstraWatchTileService extends Service {
    private static final String TAG = "AstraWatchTile";

    public final class TileBinder extends Binder {
        public JSONObject buildTilePayload() {
            WatchStationClient.CompanionState state =
                    WatchStationClient.fetchState(AstraWatchTileService.this);
            WatchStationClient.HandoffCard handoff =
                    state.online
                            ? WatchStationClient.fetchPendingHandoff(AstraWatchTileService.this)
                            : null;
            return AstraWatchTileService.buildTilePayload(
                    AstraWatchTileService.this, state, handoff);
        }
    }

    static JSONObject buildTilePayload(
            Context context,
            WatchStationClient.CompanionState state,
            WatchStationClient.HandoffCard handoff) {
        WatchStateStore.TileGlance glance = WatchStateStore.saveGlance(context, state, handoff);
        WatchFaceRenderer.Expression expr = glance.expression;
        JSONObject obj = new JSONObject();
        try {
            boolean hasRecovery =
                    state != null
                            && state.online
                            && state.pendingRecoveryCount > 0
                            && state.pendingRecovery != null;
            boolean recoveryPcOnly = hasRecovery && state.pendingRecovery.pcOnly;
            boolean approvalPcOnly = state != null && state.approvalPcOnly;

            JSONArray actions = new JSONArray();
            if (hasRecovery) {
                if (!recoveryPcOnly) {
                    actions.put("approve_recovery");
                }
                actions.put("deny_recovery");
            }
            if (state != null && state.pendingApprovalsCount > 0 && !approvalPcOnly) {
                actions.put("approve");
            }
            actions.put("deny").put("ptt");
            if (handoff != null && handoff.id != null && !handoff.id.isEmpty()) {
                actions.put("continue_handoff");
            }

            obj.put("title", glance.tileLabel)
                    .put("subtitle", glance.tileSubtitle)
                    .put("status", WatchStationClient.describeState(state))
                    .put("quickGlanceStatus", glance.quickGlanceStatus)
                    .put("primaryAction", glance.tileAction)
                    .put("pendingCount", glance.pendingCount)
                    .put("urgent", glance.urgent)
                    .put("ambientMode", WatchStateStore.isAmbientMode(context))
                    .put("expression", expr.name().toLowerCase(Locale.ROOT))
                    .put("online", state != null && state.online)
                    .put("pendingApprovalsCount", state == null ? 0 : state.pendingApprovalsCount)
                    .put("approvalId", state == null ? "" : state.approvalId)
                    .put("approvalTitle", state == null ? "" : state.approvalTitle)
                    .put("approvalPcOnly", approvalPcOnly)
                    .put("pendingRecoveryCount", state == null ? 0 : state.pendingRecoveryCount)
                    .put(
                            "recoveryProposalId",
                            hasRecovery ? state.pendingRecovery.proposalId : "")
                    .put("recoveryStep", hasRecovery ? state.pendingRecovery.stepNumber : 0)
                    .put(
                            "recoveryAttempt",
                            hasRecovery ? state.pendingRecovery.recoveryAttempt : 0)
                    .put(
                            "recoveryMaxAttempts",
                            hasRecovery ? state.pendingRecovery.maxAttempts : 2)
                    .put("recoveryPcOnly", recoveryPcOnly)
                    .put("pendingHandoffId", handoff == null ? "" : handoff.id)
                    .put("actions", actions);
        } catch (Exception ignored) {
            // ignore JSON errors
        }
        return obj;
    }

    private final IBinder binder = new TileBinder();

    @Override
    public IBinder onBind(Intent intent) {
        Log.i(TAG, "Wear Tile provider bound: " + (intent == null ? "null" : intent.getAction()));
        return binder;
    }
}
