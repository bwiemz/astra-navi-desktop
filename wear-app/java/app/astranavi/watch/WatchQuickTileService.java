package app.astranavi.watch;

import android.app.PendingIntent;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.drawable.Icon;
import android.os.Build;
import android.service.quicksettings.Tile;
import android.service.quicksettings.TileService;
import android.util.Log;

/**
 * Dynamic Quick Settings / Wear OS Tile launcher for Astra Watch Station.
 * Reflects live recovery/handoff/approval/offline status ("Step 2 (1/2)", "Continue", "PC-only",
 * "Ready", "Offline") via Tile label, subtitle, mood icon, and active/inactive state, and opens
 * WatchMainActivity straight into the matching action or 1-tap Push-to-Talk.
 */
public final class WatchQuickTileService extends TileService {
    private static final String TAG = "AstraWatchQsTile";

    static void requestRefresh(Context context) {
        if (context == null) return;
        try {
            TileService.requestListeningState(
                    context, new ComponentName(context, WatchQuickTileService.class));
        } catch (RuntimeException ignored) {
            // Tile may not be added to Quick Settings yet.
        }
    }

    @Override
    public void onStartListening() {
        Tile tile = getQsTile();
        if (tile == null) return;
        WatchStateStore.TileGlance glance = WatchStateStore.readCachedGlance(this);
        tile.setLabel(glance.tileLabel);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            tile.setSubtitle(glance.tileSubtitle);
        }
        Bitmap moodMask = WatchFaceRenderer.renderQuickGlanceIcon(glance.expression, 96, true);
        tile.setIcon(Icon.createWithBitmap(moodMask));
        tile.setState(glance.urgent ? Tile.STATE_ACTIVE : Tile.STATE_INACTIVE);
        tile.updateTile();
        Log.i(
                TAG,
                "Updated QuickTile label="
                        + glance.tileLabel
                        + " subtitle="
                        + glance.tileSubtitle
                        + " action="
                        + glance.tileAction
                        + " pending="
                        + glance.pendingCount);
    }

    @Override
    public void onClick() {
        WatchStateStore.TileGlance glance = WatchStateStore.readCachedGlance(this);
        Intent launch = buildLaunchIntent(this, glance);
        if (Build.VERSION.SDK_INT >= 34) {
            PendingIntent pi =
                    PendingIntent.getActivity(
                            this,
                            47849,
                            launch,
                            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            startActivityAndCollapse(pi);
        } else {
            launchLegacy(launch);
        }
    }

    static Intent buildLaunchIntent(Context context, WatchStateStore.TileGlance glance) {
        Intent launch = new Intent(context, WatchMainActivity.class);
        String action = glance == null ? WatchStateStore.ACTION_PTT : glance.tileAction;
        launch.putExtra(WatchMainActivity.EXTRA_TILE_ACTION, action);
        if (WatchStateStore.ACTION_PTT.equals(action)) {
            launch.putExtra(WatchMainActivity.EXTRA_START_PTT, true);
        }
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return launch;
    }

    @SuppressWarnings("deprecation")
    private void launchLegacy(Intent intent) {
        startActivityAndCollapse(intent);
    }
}
