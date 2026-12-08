package app.astranavi.watch;

import android.content.Context;
import android.graphics.Color;
import android.util.Log;
import android.view.View;
import org.json.JSONObject;

/**
 * Hardware AmbientLifecycleObserver-ready controller managing Wear OS low-bit OLED monochrome
 * (#000000) rendering, deterministic burn-in protection pixel shifts, and OngoingActivity status
 * chip metadata.
 */
final class WatchAmbientController {
    private static final String TAG = "AstraWatchAmbient";
    static final int AMBIENT_BG_COLOR = Color.BLACK; // #000000 true OLED off
    static final int AMBIENT_FG_COLOR = 0xFFE6EBF5;
    private static final int[] SHIFT_X_CYCLE = {2, -2, 3, -3, 1, -1, 4, -4};
    private static final int[] SHIFT_Y_CYCLE = {1, -2, -1, 2, 3, -3, -2, 1};

    private boolean ambient;
    private boolean burnInProtection = true;
    private boolean lowBitAmbient = true;
    private int tickCount;
    private int shiftXpx;
    private int shiftYpx;

    boolean isAmbient() {
        return ambient;
    }

    int getShiftXpx() {
        return shiftXpx;
    }

    int getShiftYpx() {
        return shiftYpx;
    }

    int getTickCount() {
        return tickCount;
    }

    void onEnterAmbient(Context context, View rootView, WatchStateStore.TileGlance glance) {
        ambient = true;
        tickCount++;
        applyBurnInShift(rootView);
        persistState(context, glance);
    }

    void onUpdateAmbient(Context context, View rootView, WatchStateStore.TileGlance glance) {
        if (!ambient) ambient = true;
        tickCount++;
        applyBurnInShift(rootView);
        persistState(context, glance);
    }

    void onExitAmbient(Context context, View rootView, WatchStateStore.TileGlance glance) {
        ambient = false;
        shiftXpx = 0;
        shiftYpx = 0;
        if (rootView != null) {
            rootView.setTranslationX(0f);
            rootView.setTranslationY(0f);
        }
        persistState(context, glance);
    }

    void syncAmbientState(
            Context context, boolean isAmbientNow, View rootView, WatchStateStore.TileGlance glance) {
        if (isAmbientNow) {
            if (!ambient) {
                onEnterAmbient(context, rootView, glance);
            } else {
                applyBurnInShift(rootView);
                persistState(context, glance);
            }
        } else {
            onExitAmbient(context, rootView, glance);
        }
    }

    private void applyBurnInShift(View rootView) {
        if (ambient && burnInProtection) {
            int idx = Math.abs(tickCount) % SHIFT_X_CYCLE.length;
            shiftXpx = SHIFT_X_CYCLE[idx];
            shiftYpx = SHIFT_Y_CYCLE[idx];
        } else {
            shiftXpx = 0;
            shiftYpx = 0;
        }
        if (rootView != null) {
            rootView.setTranslationX(shiftXpx);
            rootView.setTranslationY(shiftYpx);
        }
    }

    JSONObject buildOngoingActivityMetadata(WatchStateStore.TileGlance glance) {
        String statusText = glance == null ? "Ready" : glance.quickGlanceStatus;
        String action = glance == null ? WatchStateStore.ACTION_PTT : glance.tileAction;
        JSONObject obj = new JSONObject();
        try {
            obj.put("ongoingId", 47896)
                    .put("category", "mission")
                    .put("statusText", statusText)
                    .put("touchIntentAction", action)
                    .put("ambientLifecycleReady", true)
                    .put("isAmbient", ambient)
                    .put("burnInProtection", burnInProtection)
                    .put("lowBitAmbient", lowBitAmbient)
                    .put("burnInShiftX", shiftXpx)
                    .put("burnInShiftY", shiftYpx)
                    .put("tickCount", tickCount)
                    .put("backgroundHex", "#000000")
                    .put("updatedAt", System.currentTimeMillis());
        } catch (Exception ignored) {
            // ignore
        }
        return obj;
    }

    private void persistState(Context context, WatchStateStore.TileGlance glance) {
        if (context == null) return;
        JSONObject meta = buildOngoingActivityMetadata(glance);
        WatchStationClient.prefs(context)
                .edit()
                .putString(WatchStateStore.KEY_AMBIENT_STATE_JSON, meta.toString())
                .apply();
        Log.i(
                TAG,
                "AmbientState ambient="
                        + ambient
                        + " shift=("
                        + shiftXpx
                        + ","
                        + shiftYpx
                        + ") tick="
                        + tickCount);
    }
}
