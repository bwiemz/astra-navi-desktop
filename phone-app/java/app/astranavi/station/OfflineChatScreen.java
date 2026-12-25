package app.astranavi.station;

import android.graphics.drawable.GradientDrawable;
import android.text.InputType;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageButton;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import app.astranavi.station.llm.OnDeviceLlmEngine;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * What to do while the PC is away. With a model on this phone it is a chat with that small model;
 * without one it is a place to leave messages that go to the PC by themselves later. What is
 * waiting to go stays visible, and can be taken back.
 */
final class OfflineChatScreen implements ScreenStack.Screen {
    private static final String TAG = "AstraOfflineUi";
    private static final int MOST_SHOWN = 20;

    /** Something said on this screen that is not (or not yet) in the store of turns. */
    private static final class Said {
        final String you;
        String her = "";
        boolean failed;

        Said(String you) {
            this.you = you;
        }
    }

    private final MainActivity activity;
    private final boolean canAnswer;
    private final List<Said> here = new ArrayList<>();
    /** Only ever put into the field: words from outside are never sent without a tap. */
    private String prefill;
    /** What the model is answering at this moment, or null. Its words come into its own bubble. */
    private Said running;
    private LinearLayout talk;
    private ScrollView scroll;
    private EditText input;
    private ImageButton send;
    private TextView live;

    OfflineChatScreen(MainActivity activity, String prefill) {
        this.activity = activity;
        this.prefill = prefill;
        this.canAnswer = OnDeviceLlmEngine.findModelFile(activity) != null;
    }

    /** Opened again while it is open: what is typed stays, and what has come meanwhile is shown. */
    void add(String more) {
        Ui.putBehind(input, more);
        fill();
        toEnd();
    }

    @Override
    public View draw() {
        Portrait face = new Portrait(activity);
        face.show(canAnswer ? Portrait.Mood.HERE : Portrait.Mood.AWAY);
        View bar =
                Ui.bar(
                        activity,
                        activity.getString(
                                canAnswer ? R.string.offline_chat_title : R.string.leave_message_title),
                        activity.getString(
                                canAnswer
                                        ? R.string.offline_mode_ready_banner
                                        : R.string.offline_model_missing_queue_hint),
                        face,
                        null,
                        activity::goUp);
        talk = Ui.column(activity);
        talk.setPadding(0, 0, 0, Ui.dp(activity, 8));
        fill();

        LinearLayout foot = Ui.column(activity);
        foot.setPadding(
                Ui.dp(activity, 12), Ui.dp(activity, 8), Ui.dp(activity, 12), Ui.dp(activity, 12));
        input =
                Ui.editText(
                        activity,
                        R.id.field_message,
                        InputType.TYPE_CLASS_TEXT
                                | InputType.TYPE_TEXT_FLAG_MULTI_LINE
                                | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES);
        input.setHint(canAnswer ? R.string.offline_chat_hint : R.string.outbox_hint);
        input.setMaxLines(5);
        input.setPadding(
                Ui.dp(activity, 16), Ui.dp(activity, 12), Ui.dp(activity, 60), Ui.dp(activity, 12));
        input.setMinimumHeight(Ui.dp(activity, 52));
        Ui.putBehind(input, prefill);
        prefill = null;
        FrameLayout writing = new FrameLayout(activity);
        writing.addView(
                input,
                new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        send =
                Ui.round(
                        activity,
                        R.drawable.ic_send,
                        R.string.offline_chat_send,
                        48f,
                        R.color.sky,
                        R.color.on_sky,
                        view -> {
                            if (canAnswer) submitOffline();
                            else leaveForPc();
                        });
        send.setEnabled(running == null);
        FrameLayout.LayoutParams sendPlace =
                new FrameLayout.LayoutParams(
                        Ui.dp(activity, 48), Ui.dp(activity, 48), Gravity.BOTTOM | Gravity.END);
        sendPlace.setMarginEnd(Ui.dp(activity, 4));
        sendPlace.bottomMargin = Ui.dp(activity, 2);
        writing.addView(send, sendPlace);
        foot.addView(writing, Ui.wide());
        if (canAnswer) {
            foot.addView(
                    Ui.button(
                            activity,
                            R.string.offline_queue_for_pc_button,
                            Ui.Level.TEXT,
                            view -> leaveForPc()),
                    Ui.wide());
        }
        View screen =
                Ui.screen(
                        activity,
                        activity.getString(
                                canAnswer ? R.string.offline_chat_title : R.string.leave_message_title),
                        bar,
                        talk,
                        foot);
        scroll = screen.findViewById(R.id.page_scroll);
        toEnd();
        return screen;
    }

    // ------------------------------------------------------------------------------ the talk

    private void fill() {
        talk.removeAllViews();
        live = null;
        List<OfflineTurnQueue.Turn> turns = OfflineTurnQueue.recent(activity, MOST_SHOWN);
        List<Outbox.Message> outbox = Outbox.all(activity.prefs);
        if (turns.isEmpty() && outbox.isEmpty() && here.isEmpty()) {
            TextView hello =
                    Ui.body(
                            activity,
                            activity.getString(
                                    canAnswer ? R.string.offline_empty : R.string.leave_message_empty));
            hello.setTextColor(activity.getColor(R.color.soft));
            Ui.add(talk, hello, 8f);
        }
        if (canAnswer) {
            LinearLayout.LayoutParams place =
                    new LinearLayout.LayoutParams(
                            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            place.topMargin = Ui.dp(activity, 8);
            talk.addView(
                    Ui.button(
                            activity,
                            R.string.offline_where_were_we_button,
                            Ui.Level.QUIET,
                            view -> recap()),
                    place);
        }
        for (OfflineTurnQueue.Turn turn : turns) {
            talk.addView(mine(turn.said, false));
            Ui.add(talk, hers(turn.reply), 8f);
        }
        // Also those that are too far back to be shown.
        int waiting = OfflineTurnQueue.pendingCount(activity);
        if (waiting > 0) Ui.add(talk, notOnPcYet(waiting), 4f);
        for (Said said : here) {
            talk.addView(mine(said.you, false));
            TextView words =
                    hers(
                            said.failed
                                    ? activity.getString(R.string.offline_failed)
                                    : said.her.isEmpty()
                                            ? activity.getString(R.string.offline_chat_thinking)
                                            : said.her);
            Ui.add(talk, words, 8f);
            if (said == running) live = words;
        }
        for (Outbox.Message message : outbox) {
            talk.addView(mine(message.text, true));
            talk.addView(waitingLine(message));
        }
    }

    private TextView hers(String words) {
        return Ui.body(activity, words);
    }

    private View mine(String words, boolean waiting) {
        TextView bubble = Ui.body(activity, words);
        float r = Ui.dp(activity, 20);
        float tail = Ui.dp(activity, 6);
        GradientDrawable ground = new GradientDrawable();
        ground.setCornerRadii(new float[] {r, r, r, r, tail, tail, r, r});
        if (waiting) ground.setStroke(Ui.dp(activity, 1.5f), activity.getColor(R.color.field_line));
        else ground.setColor(activity.getColor(R.color.mine));
        bubble.setBackground(ground);
        bubble.setPadding(
                Ui.dp(activity, 16), Ui.dp(activity, 10), Ui.dp(activity, 16), Ui.dp(activity, 10));
        FrameLayout line = new FrameLayout(activity);
        // Room on the left, so that it is clear at a glance who said it.
        line.setPadding(Ui.dp(activity, 48), Ui.dp(activity, 16), 0, 0);
        line.addView(
                bubble,
                new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.WRAP_CONTENT,
                        ViewGroup.LayoutParams.WRAP_CONTENT,
                        Gravity.END));
        return line;
    }

    private View waitingLine(Outbox.Message message) {
        LinearLayout line = new LinearLayout(activity);
        line.setGravity(Gravity.CENTER_VERTICAL | Gravity.END);
        line.addView(Ui.meta(activity, activity.getString(R.string.waiting_to_send)));
        line.addView(
                Ui.button(
                        activity,
                        R.string.remove,
                        Ui.Level.TEXT,
                        view -> {
                            Outbox.drop(activity.prefs, message.id);
                            fill();
                        }));
        return line;
    }

    private View notOnPcYet(int count) {
        LinearLayout line = Ui.column(activity);
        TextView words =
                Ui.live(
                        Ui.meta(
                                activity,
                                activity
                                        .getResources()
                                        .getQuantityString(R.plurals.not_on_pc_yet, count, count)));
        line.addView(words);
        LinearLayout.LayoutParams place =
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        place.setMarginStart(-Ui.dp(activity, 16));
        line.addView(
                Ui.button(
                        activity,
                        R.string.offline_sync_now,
                        Ui.Level.TEXT,
                        view -> {
                            view.setEnabled(false);
                            words.setText(R.string.trying);
                            sync(words, view);
                        }),
                place);
        return line;
    }

    private void sync(TextView words, View button) {
        OfflineSyncManager.syncNowAsync(
                activity,
                (ok, synced, remaining, detail) ->
                        activity.root.post(
                                () -> {
                                    if (!activity.alive()) return;
                                    CompanionStateStore.refreshOfflineCache(activity);
                                    AstraStatusWidgetProvider.refreshAll(activity);
                                    if (ok && remaining == 0) {
                                        fill();
                                    } else {
                                        button.setEnabled(true);
                                        words.setText(R.string.unreachable_still);
                                    }
                                }));
    }

    private void toEnd() {
        ScrollView now = scroll;
        if (now != null) now.post(() -> now.fullScroll(View.FOCUS_DOWN));
    }

    // ----------------------------------------------------------------------------- answering

    private String typed() {
        return input.getText() == null ? "" : input.getText().toString().trim();
    }

    private void leaveForPc() {
        String text = typed();
        if (text.isEmpty()) return;
        activity.enqueueNativeOutbox(text);
        input.setText("");
        fill();
        toEnd();
        Ui.announce(talk, activity.getString(R.string.offline_queued_for_pc_status));
    }

    /** Answers from what the PC last told this phone, without the model. */
    private void recap() {
        Said said = new Said(activity.getString(R.string.offline_where_were_we_button));
        said.her = CompanionStateStore.refreshOfflineCache(activity).buildWhereWereWeSummary(activity);
        here.add(said);
        fill();
        toEnd();
        activity.pttSpeechHelper.speakIfAllowed(activity, said.her);
        Log.i(TAG, "Instant offline recap served replyLen=" + said.her.length());
    }

    private static boolean isWhereWereWePrompt(String prompt) {
        String plain =
                prompt.trim().toLowerCase(Locale.ROOT).replaceAll("[?!.,？！。]+$", "").trim();
        return "where were we".equals(plain)
                || "catch me up".equals(plain)
                || "mission status".equals(plain)
                || "what were we doing".equals(plain);
    }

    private void submitOffline() {
        final String prompt = typed();
        if (running != null || prompt.isEmpty()) return;
        input.setText("");
        if (isWhereWereWePrompt(prompt)
                || prompt.equals(activity.getString(R.string.offline_where_were_we_button))) {
            recap();
            return;
        }
        final Said said = new Said(prompt);
        here.add(said);
        final ForPc pc = ForPc.message();
        running = said;
        send.setEnabled(false);
        fill();
        toEnd();
        Thread t = new Thread(() -> answer(said, pc), "astra-offline-chat");
        t.setDaemon(true);
        t.start();
    }

    private void answer(Said said, ForPc pc) {
        OnDeviceLlmEngine.ReplyResult res =
                OnDeviceLlmEngine.generateOfflineReply(
                        activity,
                        said.you,
                        64,
                        partial ->
                                activity.root.post(
                                        () -> {
                                            said.her = partial;
                                            if (activity.alive() && live != null) live.setText(partial);
                                        }));
        final boolean good = res.ok && !res.reply.isEmpty();
        if (good) {
            pc.whileStill(
                    () ->
                            OfflineTurnQueue.enqueue(
                                    activity, said.you, res.reply, "offline", res.modelName));
        }
        pc.arrived();
        final CompanionStateStore.OfflineContextSummary summary =
                CompanionStateStore.refreshOfflineCache(activity);
        AstraStatusWidgetProvider.refreshAll(activity);
        VoiceWidgetProvider.refreshAll(activity);
        Log.i(
                TAG,
                "Offline turn ok="
                        + res.ok
                        + " model="
                        + (res.ok ? res.modelName : "on-device-unavailable")
                        + " tokens="
                        + res.generatedTokens
                        + " ms="
                        + res.durationMs
                        + " replyLen="
                        + (good ? res.reply.length() : 0)
                        + " queued="
                        + summary.queuedTurnCount);
        activity.root.post(
                () -> {
                    running = null;
                    if (!activity.alive()) return;
                    // It is in the store of turns now, and is drawn from there.
                    if (good) here.remove(said);
                    else said.failed = true;
                    // To try again, or to leave for the PC, without writing it a second time.
                    if (!good && typed().isEmpty()) input.setText(said.you);
                    if (activity.screens.top() != this) return;
                    send.setEnabled(true);
                    fill();
                    toEnd();
                    if (good) {
                        Ui.announce(talk, res.reply);
                        activity.pttSpeechHelper.speakIfAllowed(activity, res.reply);
                    }
                });
    }

    @Override
    public void hidden() {
        activity.pttSpeechHelper.stop();
    }
}
