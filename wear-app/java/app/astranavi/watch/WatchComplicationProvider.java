package app.astranavi.watch;

import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.Binder;
import android.os.IBinder;
import android.util.Log;
import org.json.JSONObject;

/**
 * Wear OS Complication contract provider supporting SHORT_TEXT and RANGED_VALUE mission progress
 * watch-face slots without pulling in heavy Gradle Wear libraries on the zero-Gradle build path.
 */
public final class WatchComplicationProvider extends Service {
    private static final String TAG = "AstraWatchComplication";
    static final String TYPE_SHORT_TEXT = "SHORT_TEXT";
    static final String TYPE_RANGED_VALUE = "RANGED_VALUE";

    public final class ComplicationBinder extends Binder {
        public JSONObject readComplicationSnapshot() {
            WatchStationClient.CompanionState state =
                    WatchStationClient.fetchState(WatchComplicationProvider.this);
            WatchStationClient.HandoffCard handoff =
                    state.online
                            ? WatchStationClient.fetchPendingHandoff(WatchComplicationProvider.this)
                            : null;
            return buildComplicationSnapshot(WatchComplicationProvider.this, state, handoff);
        }
    }

    static JSONObject buildComplicationSnapshot(
            Context context,
            WatchStationClient.CompanionState state,
            WatchStationClient.HandoffCard handoff) {
        WatchStateStore.TileGlance glance = WatchStateStore.computeGlance(state, handoff);
        int totalSteps = state == null ? 0 : Math.max(0, state.missionTotalSteps);
        int doneSteps = state == null ? 0 : Math.max(0, state.missionDoneSteps);
        if (totalSteps > 0 && doneSteps > totalSteps) doneSteps = totalSteps;

        String shortText;
        if (!glance.online) {
            shortText = "Offline";
        } else if (glance.pcOnly) {
            shortText = "PC-only";
        } else if (WatchStateStore.ACTION_HANDOFF.equals(glance.tileAction)) {
            shortText = "Handoff";
        } else if (totalSteps > 0) {
            shortText = doneSteps + "/" + totalSteps;
        } else {
            shortText = glance.quickGlanceStatus;
        }
        if (shortText.length() > 12) shortText = shortText.substring(0, 12);

        float maxVal = totalSteps > 0 ? (float) totalSteps : 1f;
        float curVal = totalSteps > 0 ? (float) doneSteps : (glance.online ? 1f : 0f);
        float fraction = Math.max(0f, Math.min(1f, curVal / maxVal));

        JSONObject root = new JSONObject();
        try {
            JSONObject shortTextObj =
                    new JSONObject()
                            .put("type", TYPE_SHORT_TEXT)
                            .put("shortTitle", "Astra")
                            .put("shortText", shortText)
                            .put("contentDescription", "Astra Navi: " + glance.quickGlanceStatus)
                            .put("tapAction", glance.tileAction)
                            .put("monochromaticIcon", true);

            JSONObject rangedValueObj =
                    new JSONObject()
                            .put("type", TYPE_RANGED_VALUE)
                            .put("shortTitle", "Mission")
                            .put("shortText", totalSteps > 0 ? (doneSteps + "/" + totalSteps) : shortText)
                            .put("min", 0.0)
                            .put("max", maxVal)
                            .put("value", curVal)
                            .put("fraction", fraction)
                            .put("contentDescription", "Mission progress " + doneSteps + " of " + totalSteps)
                            .put("tapAction", glance.tileAction);

            root.put("schemaVersion", "1.2")
                    .put("supportedTypes", TYPE_SHORT_TEXT + "," + TYPE_RANGED_VALUE)
                    .put("shortText", shortTextObj)
                    .put("rangedValue", rangedValueObj)
                    .put("online", glance.online)
                    .put("pcOnly", glance.pcOnly)
                    .put("updatedAt", System.currentTimeMillis());
        } catch (Exception ignored) {
            // ignore JSON issues
        }
        if (context != null) {
            WatchStationClient.prefs(context)
                    .edit()
                    .putString(WatchStateStore.KEY_LAST_COMPLICATION_JSON, root.toString())
                    .apply();
        }
        return root;
    }

    private final IBinder binder = new ComplicationBinder();

    @Override
    public IBinder onBind(Intent intent) {
        Log.i(TAG, "Complication provider bound action=" + (intent == null ? "null" : intent.getAction()));
        return binder;
    }
}
