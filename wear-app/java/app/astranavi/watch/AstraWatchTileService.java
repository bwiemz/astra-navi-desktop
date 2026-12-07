package app.astranavi.watch;

import android.app.Service;
import android.content.Intent;
import android.os.Binder;
import android.os.IBinder;
import android.util.Log;
import java.util.Locale;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Wear OS Tile provider service (androidx.wear.tiles.action.BIND_TILE_PROVIDER) exposing
 * Astra Watch Station's live tile snapshot (expression, status, one-tap Approve / Deny / PTT).
 */
public final class AstraWatchTileService extends Service {
    private static final String TAG = "AstraWatchTile";

    public final class TileBinder extends Binder {
        public JSONObject buildTilePayload() {
            WatchStationClient.CompanionState state =
                    WatchStationClient.fetchState(AstraWatchTileService.this);
            WatchStationClient.HandoffCard handoff =
                    WatchStationClient.fetchPendingHandoff(AstraWatchTileService.this);
            WatchFaceRenderer.Expression expr = WatchFaceRenderer.resolve(state);
            JSONObject obj = new JSONObject();
            try {
                JSONArray actions = new JSONArray();
                if (!state.approvalPcOnly) {
                    actions.put("approve");
                }
                actions.put("deny").put("ptt");
                if (handoff != null) {
                    actions.put("continue_handoff");
                }
                obj.put("title", getString(R.string.app_name))
                        .put("status", WatchStationClient.describeState(state))
                        .put("expression", expr.name().toLowerCase(Locale.ROOT))
                        .put("online", state.online)
                        .put("pendingApprovalsCount", state.pendingApprovalsCount)
                        .put("approvalId", state.approvalId)
                        .put("approvalTitle", state.approvalTitle)
                        .put("approvalPcOnly", state.approvalPcOnly)
                        .put("pendingHandoffId", handoff == null ? "" : handoff.id)
                        .put("actions", actions);
            } catch (Exception ignored) {
                // ignore JSON errors
            }
            return obj;
        }
    }

    private final IBinder binder = new TileBinder();

    @Override
    public IBinder onBind(Intent intent) {
        Log.i(TAG, "Wear Tile provider bound: " + (intent == null ? "null" : intent.getAction()));
        return binder;
    }
}
