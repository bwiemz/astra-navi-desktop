package app.astranavi.station;

import android.app.Dialog;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import app.astranavi.station.llm.OnDeviceLlmEngine;

/**
 * Her PC does not answer, or something that is not her PC does. While it only does not answer,
 * the app keeps asking on its own, quietly, and opens her page as soon as it does. When the PC
 * answers and it is her page that does not hold, the next try is the person's.
 */
final class ProblemScreen implements ScreenStack.Screen {
    private static final long AGAIN_MS = 20_000L;
    /** A network that has just come up is not ready at once. */
    private static final long SETTLE_MS = 1_200L;

    private final MainActivity activity;
    private final String at;
    private final boolean stranger;
    private final Runnable knock = () -> ask(false);
    /** Her page has just failed although the PC answered: it is not opened again without a tap. */
    private boolean waits;
    private boolean asking;
    /** The next question to the PC is set already, for when the network has settled. */
    private boolean due;
    private boolean onTop;
    private TextView status;
    private Button again;
    private Portrait face;

    /**
     * @param stranger something answered at her address without her certificate
     * @param waits the PC had answered, and her page did not hold all the same
     */
    ProblemScreen(MainActivity activity, String at, boolean stranger, boolean waits) {
        this.activity = activity;
        this.at = at;
        this.stranger = stranger;
        this.waits = waits;
    }

    @Override
    public View draw() {
        LinearLayout page = Ui.column(activity);
        page.setGravity(Gravity.CENTER_HORIZONTAL);
        face = new Portrait(activity);
        face.show(asking ? Portrait.Mood.THINKING : Portrait.Mood.AWAY);
        LinearLayout.LayoutParams facePlace =
                new LinearLayout.LayoutParams(Ui.dp(activity, 112), Ui.dp(activity, 112));
        facePlace.topMargin = Ui.dp(activity, 40);
        page.addView(face, facePlace);
        int title =
                stranger
                        ? R.string.mismatch_title
                        : waits ? R.string.page_closed_title : R.string.unreachable_title;
        TextView heading = Ui.pageTitle(activity, activity.getString(title));
        heading.setGravity(Gravity.CENTER_HORIZONTAL);
        Ui.add(page, heading, 24f);
        TextView words =
                Ui.body(
                        activity,
                        stranger
                                ? activity.getString(R.string.mismatch_words, at)
                                : activity.getString(
                                        waits ? R.string.page_closed_line : R.string.unreachable_line));
        words.setTextColor(activity.getColor(R.color.soft));
        words.setGravity(Gravity.CENTER_HORIZONTAL);
        Ui.add(page, words, 8f);
        if (stranger) {
            Ui.add(
                    page,
                    Ui.button(
                            activity, R.string.start_over, Ui.Level.FILLED, view -> confirmUnpair(activity)),
                    28f);
            Ui.add(
                    page,
                    Ui.button(activity, R.string.try_again, Ui.Level.QUIET, view -> activity.showStation()),
                    8f);
            return Ui.screen(activity, heading.getText(), null, page, null);
        }
        again = Ui.button(activity, R.string.try_again, Ui.Level.FILLED, view -> ask(true));
        Ui.add(page, again, 28f);
        boolean canChat = OnDeviceLlmEngine.findModelFile(activity) != null;
        Ui.add(
                page,
                Ui.button(
                        activity,
                        canChat ? R.string.offline_open_button : R.string.leave_message_button,
                        Ui.Level.QUIET,
                        view -> activity.showOfflineChat(null)),
                8f);
        status = Ui.live(Ui.small(activity, ""));
        status.setGravity(Gravity.CENTER_HORIZONTAL);
        Ui.add(page, status, 12f);
        Button settings =
                Ui.button(
                        activity,
                        R.string.companion_settings_button,
                        Ui.Level.TEXT,
                        view -> activity.showCompanionSettings());
        if (waits) {
            // The PC answers: there is nothing to check on it.
            Ui.add(page, settings, 12f);
        } else {
            TextView check = Ui.small(activity, activity.getString(R.string.unreachable_words, at));
            check.setPadding(Ui.dp(activity, 4), 0, Ui.dp(activity, 4), Ui.dp(activity, 8));
            LinearLayout inside = Ui.column(activity);
            inside.addView(check);
            inside.addView(settings);
            Ui.add(page, Ui.fold(activity, R.string.unreachable_check, inside, false), 12f);
        }
        paint();
        return Ui.screen(activity, heading.getText(), null, page, null);
    }

    private void paint() {
        if (again == null) return;
        again.setEnabled(!asking);
        again.setText(asking ? R.string.trying : R.string.try_again);
        face.show(asking ? Portrait.Mood.THINKING : Portrait.Mood.AWAY);
    }

    @Override
    public void shown() {
        onTop = true;
        if (!stranger) knockIn(0L);
    }

    @Override
    public void hidden() {
        onTop = false;
        due = false;
        activity.root.removeCallbacks(knock);
    }

    @Override
    public void networkBack() {
        if (!stranger && onTop) knockIn(SETTLE_MS);
    }

    private void knockIn(long ms) {
        activity.root.removeCallbacks(knock);
        activity.root.postDelayed(knock, ms);
        due = true;
    }

    /**
     * Asks over a connection only her own certificate can open, and changes nothing on the screen
     * unless the person asked for it or she is there.
     */
    private void ask(boolean byHand) {
        String print = activity.prefs.getString(MainActivity.KEY_FINGERPRINT, null);
        if (print == null || at == null) {
            if (byHand) activity.showStation();
            return;
        }
        if (asking) return;
        asking = byHand;
        if (byHand) {
            status.setText("");
            paint();
        }
        activity.root.removeCallbacks(knock);
        due = false;
        String token = TokenVault.getToken(activity.prefs, MainActivity.KEY_ALERT_TOKEN);
        Thread t =
                new Thread(
                        () -> {
                            boolean there = PinnedTls.probeReachability(at, print, token).tlsPinned;
                            activity.root.post(
                                    () -> {
                                        if (byHand) asking = false;
                                        if (!activity.alive() || activity.screens.top() != this) return;
                                        if (there && onTop && (byHand || !waits)) {
                                            activity.showStationThatAnswers();
                                            return;
                                        }
                                        if (!there && waits) {
                                            // The PC is away after all: this is the usual page for that.
                                            waits = false;
                                            activity.screens.redraw();
                                            return;
                                        }
                                        if (byHand) {
                                            paint();
                                            status.setText(R.string.unreachable_still);
                                        }
                                        // An old answer does not put off what the network brought.
                                        if (onTop && !due) knockIn(AGAIN_MS);
                                    });
                        },
                        "astra-knock");
        t.setDaemon(true);
        t.start();
    }

    /** Says what goes before anything goes. */
    static void confirmUnpair(MainActivity activity) {
        LinearLayout sheet = Ui.column(activity);
        sheet.addView(Ui.title(activity, activity.getString(R.string.unpair_title)));
        Ui.add(sheet, Ui.body(activity, activity.getString(R.string.unpair_words)), 8f);
        Button stay = Ui.button(activity, R.string.unpair_keep, Ui.Level.QUIET, null);
        Button go = Ui.button(activity, R.string.unpair_yes, Ui.Level.DANGER, null);
        Ui.add(sheet, Ui.pair(activity, stay, go), 20f);
        Dialog question = activity.showSheet(sheet, true);
        stay.setOnClickListener(view -> question.dismiss());
        go.setOnClickListener(
                view -> {
                    question.dismiss();
                    activity.startOver();
                });
    }
}
