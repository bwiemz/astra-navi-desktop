package app.astranavi.station;

import android.content.res.Configuration;
import android.text.InputType;
import android.util.Base64;
import android.util.Log;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.ImageButton;
import android.widget.LinearLayout;
import android.widget.TextView;
import app.astranavi.station.llm.OnDeviceLlmEngine;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.EnumSet;
import java.util.Set;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Talking to her: one large round button. Hold it while speaking, or tap it to start and again to
 * finish. What she says is written under her portrait and, when that is switched on, read out.
 */
final class TalkScreen implements ScreenStack.Screen, OpusStreamCoordinator.Watcher {
    private static final String TAG = "AstraPtt";
    /** A press shorter than this was a tap: she keeps listening until the next one. */
    private static final long HOLD_MS = 400L;

    private enum State {
        READY,
        LISTENING,
        SENDING,
        THINKING,
        REPLIED,
        /** The live connection is being made. */
        LIVE_OPENING,
        LIVE_LISTENING,
        /** What was said is with the PC, and she has not begun to answer. */
        LIVE_WAITING,
        LIVE_SPEAKING,
        /** She gave no answer, and what is written says why. The connection is still open. */
        LIVE_QUIET,
        LIVE_DONE
    }

    /** All of them can be ended by hand, however long the PC takes. */
    private static final Set<State> LIVE =
            EnumSet.range(State.LIVE_OPENING, State.LIVE_DONE);
    private static final Set<State> BUSY =
            EnumSet.of(State.SENDING, State.THINKING, State.LIVE_OPENING, State.LIVE_WAITING);

    private final MainActivity activity;
    private State state = State.READY;
    private boolean live;
    /** What is said under the state: her words, or what went wrong. */
    private String words = "";
    private String prefill;
    private boolean pressStarted;
    private Portrait face;
    private TextView stateLine;
    private TextView wordsLine;
    private TextView hint;
    private ImageButton button;
    private Button end;
    private Ui.Field written;
    private Ui.Fold writing;
    private Button sendWritten;

    TalkScreen(MainActivity activity, String prefill) {
        this.activity = activity;
        // Only ever put into the field: words from outside are never sent without a tap.
        this.prefill = prefill == null ? "" : prefill.trim();
    }

    /** More words from outside while this is open: they go behind what is written already. */
    void add(String more) {
        if (Ui.putBehind(written.input, more)) writing.open(true);
    }

    @Override
    public View draw() {
        Configuration now = activity.getResources().getConfiguration();
        boolean low = now.screenHeightDp < 600;
        LinearLayout page = Ui.column(activity);
        // On its side the phone has no height for her face and the words under it.
        boolean beside = now.screenHeightDp < 420;
        int middle = beside ? Gravity.START : Gravity.CENTER_HORIZONTAL;
        LinearLayout top = Ui.column(activity);
        top.setOrientation(beside ? LinearLayout.HORIZONTAL : LinearLayout.VERTICAL);
        top.setGravity(beside ? Gravity.CENTER_VERTICAL : Gravity.CENTER_HORIZONTAL);
        face = new Portrait(activity);
        int size = Ui.dp(activity, low ? 88 : 168);
        LinearLayout.LayoutParams facePlace = new LinearLayout.LayoutParams(size, size);
        facePlace.topMargin = Ui.dp(activity, low ? 0 : 20);
        facePlace.setMarginEnd(Ui.dp(activity, beside ? 20 : 0));
        top.addView(face, facePlace);
        LinearLayout says = Ui.column(activity);
        stateLine = Ui.live(Ui.title(activity, ""));
        stateLine.setGravity(middle);
        Ui.add(says, stateLine, beside ? 0f : 16f);
        wordsLine = Ui.live(Ui.body(activity, ""));
        wordsLine.setGravity(middle);
        Ui.add(says, wordsLine, 8f);
        top.addView(says, Ui.wide());
        page.addView(top, Ui.wide());

        written =
                new Ui.Field(
                        activity,
                        R.id.field_message,
                        R.string.ptt_input_hint,
                        null,
                        InputType.TYPE_CLASS_TEXT
                                | InputType.TYPE_TEXT_FLAG_MULTI_LINE
                                | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES);
        written.input.setMaxLines(4);
        boolean typing = Ui.putBehind(written.input, prefill);
        prefill = "";
        LinearLayout inside = Ui.column(activity);
        inside.setPadding(Ui.dp(activity, 4), 0, Ui.dp(activity, 4), Ui.dp(activity, 8));
        inside.addView(written, Ui.wide());
        sendWritten =
                Ui.button(activity, R.string.ptt_send_button, Ui.Level.QUIET, view -> sendWritten());
        Ui.add(inside, sendWritten, 8f);
        writing = Ui.fold(activity, R.string.talk_type_instead, inside, typing);
        Ui.add(page, writing, 16f);
        LinearLayout how = Ui.rows(activity);
        how.addView(
                Ui.switchRow(
                        activity,
                        R.string.ptt_spoken_toggle_label,
                        R.string.ptt_spoken_toggle_sub,
                        CompanionStateStore.isPttSpokenReplyEnabled(activity),
                        activity::setSpokenReplies));
        how.addView(Ui.divider(activity));
        how.addView(
                Ui.switchRow(
                        activity, R.string.ptt_live_label, R.string.ptt_live_sub, live, this::setLive));
        Ui.add(page, how, 8f);

        View bar =
                Ui.bar(
                        activity,
                        activity.getString(R.string.ptt_title),
                        null,
                        null,
                        null,
                        activity::goUp);
        View screen =
                Ui.screen(activity, activity.getString(R.string.ptt_title), bar, page, foot(low));
        paint();
        return screen;
    }

    private View foot(boolean low) {
        LinearLayout foot = Ui.column(activity);
        foot.setGravity(Gravity.CENTER_HORIZONTAL);
        foot.setPadding(
                Ui.dp(activity, 16), Ui.dp(activity, 8), Ui.dp(activity, 16), Ui.dp(activity, low ? 8 : 24));
        hint = Ui.small(activity, "");
        hint.setGravity(Gravity.CENTER_HORIZONTAL);
        foot.addView(hint, Ui.wide());
        float size = low ? 64f : 96f;
        button =
                Ui.round(
                        activity,
                        R.drawable.ic_mic,
                        R.string.ptt_hold_voice_button,
                        size,
                        R.color.sky,
                        R.color.on_sky,
                        view -> pressed());
        button.setOnTouchListener(this::touched);
        LinearLayout.LayoutParams place =
                new LinearLayout.LayoutParams(Ui.dp(activity, size), Ui.dp(activity, size));
        LinearLayout act = Ui.column(activity);
        act.setOrientation(low ? LinearLayout.HORIZONTAL : LinearLayout.VERTICAL);
        act.setGravity(Gravity.CENTER);
        act.addView(button, place);
        end =
                Ui.button(
                        activity,
                        R.string.ptt_stream_disconnect_button,
                        Ui.Level.TEXT,
                        view -> {
                            activity.stopOpusVoiceStream();
                            to(State.READY, "");
                        });
        act.addView(
                end,
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        Ui.add(foot, act, 12f);
        return foot;
    }

    // ------------------------------------------------------------------------- what is shown

    private void to(State next, String said) {
        // The recorder belongs to LISTENING alone: whatever comes next turns it off.
        if (state == State.LISTENING && next != State.LISTENING) activity.cancelVoiceNow();
        state = next;
        words = said == null ? "" : said;
        if (activity.screens.top() == this && button != null) paint();
    }

    private void paint() {
        // In a live conversation a press only opens or ends the microphone; holding does nothing.
        int start = live ? R.string.ptt_live_start_button : R.string.ptt_hold_voice_button;
        int line;
        Portrait.Mood mood;
        int below;
        switch (state) {
            case LISTENING:
            case LIVE_LISTENING:
                line = R.string.ptt_state_listening;
                mood = Portrait.Mood.LISTENING;
                below = R.string.ptt_stop_voice_button;
                break;
            case SENDING:
            case LIVE_OPENING:
                line = R.string.ptt_state_sending;
                mood = Portrait.Mood.THINKING;
                below = 0;
                break;
            case THINKING:
                line = R.string.ptt_state_offline_fallback;
                mood = Portrait.Mood.THINKING;
                below = 0;
                break;
            case LIVE_WAITING:
                line = R.string.status_thinking;
                mood = Portrait.Mood.THINKING;
                below = 0;
                break;
            case LIVE_SPEAKING:
                line = R.string.ptt_state_streaming;
                mood = Portrait.Mood.SPEAKING;
                below = R.string.ptt_barge_in_button;
                break;
            case REPLIED:
            case LIVE_DONE:
                line = R.string.ptt_state_replied;
                mood = Portrait.Mood.HERE;
                below = start;
                break;
            case LIVE_QUIET:
            case READY:
            default:
                line = R.string.ptt_state_ready;
                mood = Portrait.Mood.HERE;
                below = start;
                break;
        }
        stateLine.setText(line);
        face.show(mood);
        wordsLine.setText(words);
        wordsLine.setVisibility(words.isEmpty() ? View.GONE : View.VISIBLE);
        boolean busy = BUSY.contains(state);
        boolean stop =
                state == State.LISTENING
                        || state == State.LIVE_LISTENING
                        || state == State.LIVE_SPEAKING;
        hint.setText(below == 0 ? "" : activity.getString(below));
        float size = button.getLayoutParams() == null
                ? 96f
                : button.getLayoutParams().width / activity.getResources().getDisplayMetrics().density;
        Ui.paintRound(
                button,
                stop ? R.drawable.ic_stop : R.drawable.ic_mic,
                below == 0 ? R.string.ptt_state_sending : below,
                size,
                busy ? R.color.quiet_button : stop ? R.color.blush : R.color.sky,
                busy ? R.color.quietest : R.color.on_sky);
        button.setEnabled(!busy);
        sendWritten.setEnabled(!busy);
        end.setVisibility(LIVE.contains(state) ? View.VISIBLE : View.GONE);
    }

    // --------------------------------------------------------------------------- the button

    /** Held: she listens while it is down. Tapped: she listens until the next tap. */
    private boolean touched(View view, MotionEvent event) {
        if (live || !button.isEnabled()) return false;
        switch (event.getActionMasked()) {
            case MotionEvent.ACTION_DOWN:
                view.setPressed(true);
                pressStarted = state != State.LISTENING;
                if (pressStarted) listen();
                return true;
            case MotionEvent.ACTION_UP:
                view.setPressed(false);
                boolean held = event.getEventTime() - event.getDownTime() >= HOLD_MS;
                if (!pressStarted || held) finishListening();
                else view.playSoundEffect(android.view.SoundEffectConstants.CLICK);
                return true;
            case MotionEvent.ACTION_CANCEL:
                view.setPressed(false);
                return true;
            default:
                return true;
        }
    }

    /** A tap that did not come from a finger on the button: a keyboard, a switch, a screen reader. */
    private void pressed() {
        if (live) {
            talkLive();
        } else if (state == State.LISTENING) {
            finishListening();
        } else {
            listen();
        }
    }

    private void listen() {
        activity.pttSpeechHelper.stop();
        if (activity.startNativePttVoiceCapture()) {
            to(State.LISTENING, "");
            Log.i(TAG, "PTT state=listening source=native");
        } else {
            to(State.READY, activity.getString(R.string.ptt_no_microphone));
        }
    }

    /** Android has asked about the microphone and the person has answered. */
    void microphoneAnswered() {
        if (state == State.READY && activity.hasMicrophone()) to(State.READY, "");
    }

    private void finishListening() {
        if (state != State.LISTENING) return;
        byte[] wav = activity.stopNativePttVoiceCapture();
        if (wav == null) {
            to(State.READY, activity.getString(R.string.ptt_too_short));
            return;
        }
        sendVoice(wav);
    }

    private void setLive(boolean on) {
        live = on;
        activity.stopOpusVoiceStream();
        activity.cancelVoiceNow();
        if (state != State.SENDING && state != State.THINKING) to(State.READY, "");
    }

    private void talkLive() {
        OpusVoiceStreamClient existing = activity.opusStreamClient;
        if (existing != null && existing.isActive()) {
            if (existing.isCapturing()) {
                // The microphone goes off, and the connection stays open for what she answers.
                to(State.LIVE_WAITING, "");
                run(
                        () -> {
                            existing.stopMicrophoneCapture();
                            existing.sendEndOfSpeech();
                        },
                        "astra-opus-end-turn");
                return;
            }
            if (state == State.LIVE_SPEAKING) {
                run(existing::triggerBargeIn, "astra-opus-barge-in");
                return;
            }
        }
        if (!activity.mayRecord()) {
            to(State.READY, activity.getString(R.string.ptt_no_microphone));
            return;
        }
        to(State.LIVE_OPENING, "");
        OpusStreamCoordinator.startStream(activity, this);
    }

    private static void run(Runnable work, String name) {
        Thread t = new Thread(work, name);
        t.setDaemon(true);
        t.start();
    }

    @Override
    public void stream(OpusStreamCoordinator.Stage stage) {
        switch (stage) {
            case LISTENING:
                to(State.LIVE_LISTENING, "");
                break;
            case SPEAKING:
                to(State.LIVE_SPEAKING, "");
                break;
            case INTERRUPTED:
                to(State.LIVE_QUIET, activity.getString(R.string.ptt_state_interrupted));
                break;
            case NOT_PAIRED:
                to(State.READY, activity.getString(R.string.ptt_not_paired));
                break;
            case NOT_OFFERED:
                live = false;
                to(State.READY, activity.getString(R.string.ptt_live_not_offered));
                if (activity.screens.top() == this) activity.screens.redraw();
                break;
            case UNREACHABLE:
                if (!keepAnswer()) to(State.READY, activity.getString(R.string.ptt_unreachable));
                break;
            case CLOSED:
            default:
                if (!keepAnswer() && state != State.READY) to(State.READY, "");
                break;
        }
    }

    /** What she said is still to be read when the connection ends after it. */
    private boolean keepAnswer() {
        if (state != State.LIVE_DONE || words.isEmpty()) return false;
        to(State.REPLIED, words);
        return true;
    }

    /** The PC sends her words when she has said them; those that it only writes come on her page. */
    @Override
    public void answered(String heard, String reply) {
        if (!reply.isEmpty() || state == State.LIVE_SPEAKING) {
            to(State.LIVE_DONE, reply);
        } else if (heard.isEmpty()) {
            to(State.LIVE_QUIET, activity.getString(R.string.ptt_voice_unclear));
        } else {
            to(State.LIVE_DONE, activity.getString(R.string.ptt_heard_you));
        }
    }

    @Override
    public void hidden() {
        activity.cancelVoiceNow();
        activity.stopOpusVoiceStream();
        activity.pttSpeechHelper.stop();
        // Drawn now: when the app comes back to the front this screen is not drawn anew.
        if (state != State.SENDING && state != State.THINKING) to(State.READY, "");
    }

    // ---------------------------------------------------------------------------- what is sent

    private void sendWritten() {
        String text = written.value();
        if (text.isEmpty() || BUSY.contains(state)) return;
        activity.stopOpusVoiceStream();
        written.input.setText("");
        to(State.SENDING, "");
        Log.i(TAG, "PTT state=sending source=native promptLen=" + text.length());
        ForPc pc = ForPc.message();
        Outbox.Message message = Outbox.Message.of(text);
        run(() -> settle(pc, () -> askInWriting(message, pc)), "astra-native-ptt-text");
    }

    /** Asks, and then either way nothing of it is under way any more. */
    private void settle(ForPc pc, Runnable ask) {
        try {
            ask.run();
        } finally {
            pc.arrived();
        }
        // This phone went to another PC: neither the words nor the answer have a place here now.
        if (!pc.still()) show(State.READY, "");
    }

    /** Words that cannot be answered now are not lost: they wait on this phone and go out later. */
    private void askInWriting(Outbox.Message message, ForPc pc) {
        Reply answer;
        try {
            JSONObject body = new JSONObject().put("id", message.id).put("text", message.text);
            // The PC takes up to eight seconds, and then says itself that the answer comes later.
            answer = post(body.put("waitForReplyMs", 8_000), 10_000, pc);
        } catch (Exception err) {
            answer = Reply.failed(err.getClass().getSimpleName(), false);
        }
        final Reply reply = answer;
        if (!pc.still()) return;
        if (reply.ok) {
            replied(reply, "station");
            return;
        }
        if (activity.address() != null && reply.needsSignIn && isThere()) {
            // Her page takes what waits here with it as soon as the person has signed in.
            if (pc.whileStill(() -> Outbox.keep(activity.prefs, message))) {
                show(State.READY, activity.getString(R.string.ptt_sign_in_written));
            }
            return;
        }
        if (reply.refused) {
            // It is there and does not take the words now. This phone has nothing to add to that.
            leaveForPc(message, pc);
            return;
        }
        if (!pc.whileStill(() -> markAway(reply.reason))) return;
        if (OnDeviceLlmEngine.findModelFile(activity) == null) {
            leaveForPc(message, pc);
            return;
        }
        show(State.THINKING, activity.getString(R.string.offline_chat_thinking));
        OnDeviceLlmEngine.ReplyResult res =
                OnDeviceLlmEngine.generateOfflineReply(
                        activity,
                        message.text,
                        64,
                        partial -> show(State.THINKING, partial));
        final boolean good = res.ok && !res.reply.isEmpty();
        if (good) {
            if (!pc.whileStill(
                    () ->
                            OfflineTurnQueue.enqueue(
                                    activity, message.text, res.reply, "offline", res.modelName))) {
                return;
            }
            refreshWidgets();
        }
        int queued = CompanionStateStore.refreshOfflineCache(activity).queuedTurnCount;
        Log.i(
                TAG,
                "PTT offline fallback ok="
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
                        + queued);
        if (!good) {
            leaveForPc(message, pc);
            return;
        }
        activity.root.post(
                () -> {
                    if (!activity.alive()) return;
                    to(State.REPLIED, res.reply);
                    readAloud(res.reply);
                });
    }

    /**
     * Keeps the words for the PC and opens the screen that shows them and can take them back. The
     * PC may have them already, when only its answer did not come: it knows them by their id.
     */
    private void leaveForPc(Outbox.Message message, ForPc pc) {
        if (!pc.whileStill(() -> Outbox.keep(activity.prefs, message))) return;
        activity.root.post(
                () -> {
                    if (!activity.alive()) return;
                    to(State.READY, "");
                    if (activity.screens.top() == this) activity.showOfflineChat(null);
                });
    }

    private void sendVoice(byte[] wav) {
        to(State.SENDING, "");
        Log.i(TAG, "PTT state=sending source=native-audio bytes=" + wav.length);
        ForPc pc = ForPc.message();
        run(() -> settle(pc, () -> askAloud(wav, pc)), "astra-native-ptt-audio");
    }

    private void askAloud(byte[] wav, ForPc pc) {
        Reply answer;
        try {
            answer =
                    post(
                            new JSONObject()
                                    .put("audioBase64", Base64.encodeToString(wav, Base64.NO_WRAP))
                                    .put("mimeType", "audio/wav")
                                    .put("waitForReplyMs", 12_000),
                            // Making out the words is part of that wait, and may take longer.
                            25_000,
                            pc);
        } catch (Exception ignored) {
            answer = Reply.failed("encode-error", false);
        }
        final Reply reply = answer;
        if (!pc.still()) return;
        if (reply.ok) {
            replied(reply, "native-audio");
            return;
        }
        if (activity.address() != null && reply.needsSignIn && isThere()) {
            show(State.READY, activity.getString(R.string.ptt_sign_in));
            return;
        }
        if (reply.refused || reply.sent) {
            sayInstead(reply.sent ? R.string.ptt_voice_unanswered : reply.why, reply.refused);
            return;
        }
        if (!pc.whileStill(() -> markAway(reply.reason))) return;
        OfflineSttBridge.OfflineAudioResult heard =
                OfflineSttBridge.handleOfflinePttWav(activity, wav, pc);
        if (!pc.still()) return;
        refreshWidgets();
        Log.i(
                TAG,
                "PTT state=offline_fallback source=native-audio nativeHandled="
                        + heard.handledByNative
                        + " replyLen="
                        + heard.reply.length());
        if (!heard.handledByNative || heard.reply.isEmpty()) {
            sayInstead(R.string.ptt_voice_lost, true);
            return;
        }
        activity.root.post(
                () -> {
                    if (!activity.alive()) return;
                    to(State.REPLIED, heard.reply);
                    readAloud(heard.reply);
                });
    }

    /** @param typing whether to offer the field: not when the PC may have the words already */
    private void sayInstead(int why, boolean typing) {
        activity.root.post(
                () -> {
                    if (!activity.alive()) return;
                    to(State.READY, activity.getString(why));
                    if (typing) writing.open(true);
                });
    }

    private void replied(Reply reply, String source) {
        CompanionStateStore.updateMood(activity, reply.mood, reply.mood);
        refreshWidgets();
        Log.i(TAG, "PTT state=replied source=" + source + " replyLen=" + reply.words.length());
        activity.root.post(
                () -> {
                    if (!activity.alive()) return;
                    to(
                            State.REPLIED,
                            reply.words.isEmpty()
                                    ? activity.getString(R.string.ptt_heard_you)
                                    : reply.words);
                    readAloud(reply.words);
                });
    }

    /** Leaving this screen ends her voice, so an answer that comes after that is only written here. */
    private void readAloud(String reply) {
        if (activity.screens.top() == this) activity.pttSpeechHelper.speakIfAllowed(activity, reply);
    }

    private void show(State next, String said) {
        activity.root.post(
                () -> {
                    if (activity.alive()) to(next, said);
                });
    }

    private void markAway(String reason) {
        CompanionStateStore.markOffline(activity);
        CompanionStateStore.refreshOfflineCache(activity);
        refreshWidgets();
        Log.i(TAG, "PTT state=offline_fallback reason=" + reason);
    }

    private void refreshWidgets() {
        AstraStatusWidgetProvider.refreshAll(activity);
        VoiceWidgetProvider.refreshAll(activity);
    }

    /** Whether her PC answers at all: then it is only this phone that is not signed in. */
    private boolean isThere() {
        String at = activity.address();
        String fp = activity.prefs.getString(MainActivity.KEY_FINGERPRINT, null);
        return at != null && fp != null && PinnedTls.probeReachability(at, fp, null).tlsPinned;
    }

    private static final class Reply {
        final boolean ok;
        final String words;
        final String mood;
        final String reason;
        final boolean needsSignIn;
        /** The PC is there and said no, for another reason than a missing sign-in. */
        final boolean refused;
        /** What to say of a recording when it is refused. */
        final int why;
        /** All of it went out and nothing came back: she may have the words. */
        final boolean sent;

        private Reply(
                boolean ok,
                String words,
                String mood,
                String reason,
                boolean needsSignIn,
                int why,
                boolean sent) {
            this.ok = ok;
            this.words = words;
            this.mood = mood;
            this.reason = reason;
            this.needsSignIn = needsSignIn;
            this.refused = why != 0;
            this.why = why;
            this.sent = sent;
        }

        static Reply answer(String words, String mood) {
            return new Reply(true, words, mood, "ok", false, 0, false);
        }

        static Reply signIn(String reason) {
            return new Reply(false, "", "", reason, true, 0, false);
        }

        static Reply refused(int status, String need) {
            int why =
                    "speech-model".equals(need)
                            ? R.string.ptt_voice_no_model
                            : status == 422
                                    ? R.string.ptt_voice_unclear
                                    : status == 429
                                            ? R.string.ptt_voice_too_many
                                            : R.string.ptt_voice_failed;
            return new Reply(false, "", "", "http-" + status, false, why, false);
        }

        static Reply failed(String reason, boolean sent) {
            return new Reply(false, "", "", reason, false, 0, sent);
        }
    }

    private static String whatWouldHelp(HttpsURLConnection conn) {
        try {
            return new JSONObject(StationUiKit.readStreamFully(conn.getErrorStream())).optString("need");
        } catch (JSONException saysNothing) {
            return "";
        }
    }

    /** Asks her over the pinned connection, as the person who is signed in. Not on the main thread. */
    private Reply post(JSONObject body, int readTimeoutMs, ForPc pc) {
        // All four of one PC: its address with another one's token would go to the wrong place.
        String[] pass = new String[4];
        pc.whileStill(
                () -> {
                    pass[0] = activity.address();
                    pass[1] = activity.prefs.getString(MainActivity.KEY_FINGERPRINT, null);
                    pass[2] = TokenVault.getToken(activity.prefs, MainActivity.KEY_ALERT_TOKEN);
                    pass[3] = TokenVault.getToken(activity.prefs, MainActivity.KEY_SESSION_TOKEN);
                });
        String at = pass[0];
        String fp = pass[1];
        String bearer = pass[2];
        String session = pass[3];
        if (at == null
                || fp == null
                || bearer == null
                || bearer.isEmpty()
                || session == null
                || !MainActivity.UNLOCK_KEY.matcher(session).matches()) {
            return Reply.signIn("unpaired-or-no-session");
        }
        boolean sent = false;
        HttpsURLConnection conn = null;
        try {
            conn = PinnedTls.openPinned(at, fp, "/api/companion/ptt");
            conn.setConnectTimeout(4_000);
            conn.setReadTimeout(readTimeoutMs);
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setRequestProperty("Authorization", "Bearer " + bearer);
            conn.setRequestProperty("X-Session", session);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("Accept", "application/json");
            byte[] payload = body.toString().getBytes(StandardCharsets.UTF_8);
            conn.setFixedLengthStreamingMode(payload.length);
            try (OutputStream out = conn.getOutputStream()) {
                out.write(payload);
            }
            sent = true;
            int status = conn.getResponseCode();
            if (status >= 200 && status < 300) {
                JSONObject json =
                        new JSONObject(StationUiKit.readStreamFully(conn.getInputStream()));
                String mood = json.optString("mood", "").trim();
                return Reply.answer(
                        json.optString("reply", "").trim(), mood.isEmpty() ? "happy" : mood);
            }
            if (status == 401) return Reply.signIn("http-401");
            return Reply.refused(status, whatWouldHelp(conn));
        } catch (Exception err) {
            return Reply.failed(err.getClass().getSimpleName(), sent);
        } finally {
            if (conn != null) conn.disconnect();
        }
    }
}
