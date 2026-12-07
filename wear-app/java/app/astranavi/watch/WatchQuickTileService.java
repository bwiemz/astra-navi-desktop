package app.astranavi.watch;

import android.app.PendingIntent;
import android.content.Intent;
import android.os.Build;
import android.service.quicksettings.Tile;
import android.service.quicksettings.TileService;

/**
 * Quick Settings Tile launcher for Astra Watch Station showing cached live status and opening
 * WatchMainActivity directly into Push-to-Talk.
 */
public final class WatchQuickTileService extends TileService {
    @Override
    public void onStartListening() {
        Tile tile = getQsTile();
        if (tile == null) return;
        String status =
                WatchStationClient.prefs(this)
                        .getString(WatchStationClient.KEY_LAST_STATUS, getString(R.string.tile_label));
        tile.setLabel(getString(R.string.tile_label));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            tile.setSubtitle(status);
        }
        tile.setState(Tile.STATE_ACTIVE);
        tile.updateTile();
    }

    @Override
    public void onClick() {
        Intent launch = new Intent(this, WatchMainActivity.class);
        launch.putExtra(WatchMainActivity.EXTRA_START_PTT, true);
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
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

    @SuppressWarnings("deprecation")
    private void launchLegacy(Intent intent) {
        startActivityAndCollapse(intent);
    }
}
