package app.astranavi.watch;

import android.view.View;

/**
 * Keeps the page that shows only the time from burning into the display: with every minute the
 * whole picture moves by a few pixels, and never comes back to the same place at once.
 */
final class WatchAmbientController {
    private static final int[] SHIFT_X_CYCLE = {2, -2, 3, -3, 1, -1, 4, -4};
    private static final int[] SHIFT_Y_CYCLE = {1, -2, -1, 2, 3, -3, -2, 1};

    private int tickCount;

    void move(View whole) {
        tickCount = (tickCount + 1) % SHIFT_X_CYCLE.length;
        whole.setTranslationX(SHIFT_X_CYCLE[tickCount]);
        whole.setTranslationY(SHIFT_Y_CYCLE[tickCount]);
    }

    void rest(View whole) {
        whole.setTranslationX(0f);
        whole.setTranslationY(0f);
    }
}
