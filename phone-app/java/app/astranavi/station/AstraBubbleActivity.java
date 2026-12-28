package app.astranavi.station;

import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Bundle;
import android.view.Gravity;
import android.view.WindowManager;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * The bubble: what she is working on, and the way to talk to her or to open the app. It is not
 * exported, stays out of screenshots, and runs no service.
 */
public final class AstraBubbleActivity extends Activity {
    private static final String KEY_ALLOW_CAPTURE_DEBUG = "allow_capture_for_debug";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        SharedPreferences prefs = getSharedPreferences(MainActivity.PREFS, MODE_PRIVATE);
        if (!prefs.getBoolean(KEY_ALLOW_CAPTURE_DEBUG, false)) {
            getWindow().setFlags(
                    WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE);
        }
        renderBubbleUi();
    }

    private void renderBubbleUi() {
        CompanionStateStore.Snapshot snap = CompanionStateStore.read(this);
        boolean busy = !snap.missionTitle.isEmpty();
        LinearLayout page = Ui.column(this);
        page.setGravity(Gravity.CENTER_HORIZONTAL);
        Portrait face = new Portrait(this);
        face.show(
                !snap.online
                        ? Portrait.Mood.AWAY
                        : busy ? Portrait.Mood.THINKING : Portrait.Mood.HERE);
        LinearLayout.LayoutParams facePlace =
                new LinearLayout.LayoutParams(Ui.dp(this, 88), Ui.dp(this, 88));
        facePlace.topMargin = Ui.dp(this, 8);
        page.addView(face, facePlace);
        TextView state =
                Ui.title(
                        this,
                        AstraFaceRenderer.statusHeadline(
                                this, snap, OfflineTurnQueue.pendingCount(this)));
        state.setGravity(Gravity.CENTER_HORIZONTAL);
        Ui.add(page, state, 14f);
        if (busy && snap.missionProgress.matches("[0-9]+/[0-9]+")) {
            String[] steps = snap.missionProgress.split("/");
            TextView progress =
                    Ui.small(this, getString(R.string.steps_done, steps[0], steps[1]));
            progress.setGravity(Gravity.CENTER_HORIZONTAL);
            Ui.add(page, progress, 4f);
        }
        Ui.add(
                page,
                Ui.button(
                        this,
                        R.string.ptt_open_button,
                        Ui.Level.FILLED,
                        view ->
                                open(
                                        new Intent(this, MainActivity.class)
                                                .setAction(MainActivity.ACTION_NATIVE_PTT))),
                20f);
        Ui.add(
                page,
                Ui.button(
                        this,
                        R.string.open_app,
                        Ui.Level.QUIET,
                        view -> open(new Intent(this, MainActivity.class))),
                8f);
        setContentView(Ui.screen(this, getString(R.string.live_bubble_shortcut_label), null, page, null));
    }

    private void open(Intent intent) {
        startActivity(
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP));
        finish();
    }
}
