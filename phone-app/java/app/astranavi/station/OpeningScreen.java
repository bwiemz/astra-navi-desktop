package app.astranavi.station;

import android.view.Gravity;
import android.view.View;
import android.widget.LinearLayout;
import android.widget.TextView;

/** What is seen until her page has something to show. */
final class OpeningScreen implements ScreenStack.Screen {
    private final MainActivity activity;

    OpeningScreen(MainActivity activity) {
        this.activity = activity;
    }

    @Override
    public View draw() {
        LinearLayout page = Ui.column(activity);
        page.setGravity(Gravity.CENTER_HORIZONTAL);
        Portrait face = new Portrait(activity);
        face.show(Portrait.Mood.THINKING);
        LinearLayout.LayoutParams place =
                new LinearLayout.LayoutParams(Ui.dp(activity, 112), Ui.dp(activity, 112));
        place.topMargin = Ui.dp(activity, 40);
        page.addView(face, place);
        TextView words = Ui.title(activity, activity.getString(R.string.opening));
        words.setGravity(Gravity.CENTER_HORIZONTAL);
        Ui.add(page, words, 24f);
        return Ui.screen(activity, words.getText(), null, page, null);
    }
}
