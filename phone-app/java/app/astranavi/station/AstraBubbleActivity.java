package app.astranavi.station;

import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

/**
 * Dedicated non-exported Android Bubble activity (allowEmbedded=true, resizeableActivity=true,
 * FLAG_SECURE) surfacing Astra's live mission status, edge AI tier, and 1-tap jump into PTT or
 * full Station without running any foreground service.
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
        EdgeModelCatalog.HardwareSelection hw =
                EdgeModelCatalog.probeDevice(this, EdgeRuntimeBridge.isNativeEdgeAvailable());

        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(getColor(R.color.page));
        scroll.setFillViewport(true);

        LinearLayout panel = StationUiKit.panel(this);
        panel.setGravity(Gravity.CENTER_HORIZONTAL);

        ImageView face = new ImageView(this);
        AstraFaceRenderer.Expression expr =
                snap.online
                        ? (snap.missionTitle.isEmpty()
                                ? AstraFaceRenderer.Expression.HAPPY_CALM
                                : AstraFaceRenderer.Expression.FOCUSED_MISSION)
                        : AstraFaceRenderer.Expression.OFFLINE;
        face.setImageBitmap(AstraFaceRenderer.render(expr, 160));
        LinearLayout.LayoutParams faceLp =
                new LinearLayout.LayoutParams(StationUiKit.dp(this, 72), StationUiKit.dp(this, 72));
        faceLp.bottomMargin = StationUiKit.dp(this, 8);
        panel.addView(face, faceLp);

        panel.addView(StationUiKit.words(this, getString(R.string.live_bubble_shortcut_label), 18f, true));
        String missionLine =
                snap.missionTitle.isEmpty()
                        ? getString(R.string.offline_mission_context_empty)
                        : (snap.missionTitle
                                + (snap.missionProgress.isEmpty() ? "" : (" (" + snap.missionProgress + ")")));
        panel.addView(StationUiKit.words(this, missionLine, 14f, false));

        TextView tierInfo =
                StationUiKit.words(
                        this,
                        "Edge tier: " + hw.tier.name() + " · " + hw.recommendedModel.displayName,
                        12f,
                        false);
        tierInfo.setTextColor(getColor(R.color.soft));
        panel.addView(tierInfo);

        Button pttBtn = StationUiKit.button(this, R.string.ptt_open_button, true);
        pttBtn.setOnClickListener(
                (View v) -> {
                    startActivity(
                            new Intent(this, MainActivity.class)
                                    .setAction(MainActivity.ACTION_NATIVE_PTT)
                                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP));
                    finish();
                });
        panel.addView(pttBtn);

        Button openBtn = StationUiKit.button(this, R.string.offline_back_station, false);
        openBtn.setOnClickListener(
                (View v) -> {
                    startActivity(
                            new Intent(this, MainActivity.class)
                                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP));
                    finish();
                });
        panel.addView(openBtn);

        LinearLayout.LayoutParams lp =
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        int m = StationUiKit.dp(this, 12);
        lp.setMargins(m, m, m, m);
        scroll.addView(panel, lp);
        setContentView(scroll);
    }
}
