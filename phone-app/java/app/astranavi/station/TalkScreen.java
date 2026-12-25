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
import javax.net.ssl.HttpsURLConnection;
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
        LIVE_LISTENING,
        LIVE_SPEAKING,
        LIVE_DONE
    }

    private final MainActivity activity;
    private State state = State.READY;
    private boolean live;
    private boolean typing;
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
    private Button sendWritten;

    TalkScreen(MainActivity activity, String prefill) {
        this.activity = activity;
        // Only ever put into the field: words from outside are never sent without a tap.
        this.prefill = prefill == null ? "" : prefill.trim();
        this.typing = !this.prefill.isEmpty();
    }

    @Override
    public View draw() {
        Configuration now = activity.getResources().getConfiguration();
        boolean low = now.screenHeightDp < 520;
        LinearLayout page = Ui.column(activity);
        page.setGravity(Gravity.CENTER_HORIZONTAL);
        face = new Portrait(activity);
        int size = Ui.dp(activity, low ? 88 : 168);
        LinearLayout.LayoutParams facePlace = new LinearLayout.LayoutParams(size, size);
        facePlace.topMargin = Ui.dp(activity, low ? 0 : 20);
        page.addView(face, facePlace);
        stateLine = Ui.live(Ui.title(activity, ""));
        stateLine.setGravity(Gravity.CENTER_HORIZONTAL);
        Ui.add(page, stateLine, 16f);
        wordsLine = Ui.live(Ui.body(activity, ""));
        wordsLine.setGravity(Gravity.CENTER_HORIZONTAL);
        Ui.add(page, wordsLine, 8f);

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
        if (!prefill.isEmpty()) written.input.setText(prefill);
        prefill = "";
        LinearLayout inside = Ui.column(activity);
        inside.setPadding(Ui.dp(activity, 4), 0, Ui.dp(activity, 4), Ui.dp(activity, 8));
        inside.addView(written, Ui.wide());
        sendWritten =
                Ui.button(activity, R.string.ptt_send_button, Ui.Level.QUIET, view -> sendWritten());
        Ui.add(inside, sendWritten, 8f);
        Ui.add(page, Ui.fold(activity, R.string.talk_type_instead, inside, typing), 16f);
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
        place.topMargin = Ui.dp(activity, 12);
        foot.addView(button, place);
        end =
                Ui.button(
                        activity,
                        R.string.ptt_stream_disconnect_button,
                        Ui.Level.TEXT,
                        view -> {
                            activity.stopOpusVoiceStream();
                            to(State.READY, "");
                        });
        foot.addView(
                end,
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        return foot;
    }

    // ------------------------------------------------------------------------- what is shown

    private void to(State next, String said) {
        state = next;
        words = said == null ? "" : said;
        if (activity.screens.top() == this && button != null) paint();
    }

    private void paint() {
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
                line = R.string.ptt_state_sending;
                mood = Portrait.Mood.THINKING;
                below = 0;
                break;
            case THINKING:
                line = R.string.ptt_state_offline_fallback;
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
                below = R.string.ptt_hold_voice_button;
                break;
            case READY:
            default:
                line = R.string.ptt_state_ready;
                mood = Portrait.Mood.HERE;
                below = R.string.ptt_hold_voice_button;
                break;
        }
        stateLine.setText(line);
        face.show(mood);
        wordsLine.setText(words);
        wordsLine.setVisibility(words.isEmpty() ? View.GONE : View.VISIBLE);
        boolean busy = state == State.SENDING || state == State.THINKING;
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
        end.setVisibility(
                state == State.LIVE_LISTENING
                                || state == State.LIVE_SPEAKING
                                || state == State.LIVE_DONE
                        ? View.VISIBLE
                        : View.GONE);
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
                to(State.SENDING, "");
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
        activity.stopOpusVoiceStream();
        to(State.SENDING, "");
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
                to(State.LIVE_DONE, activity.getString(R.string.ptt_state_interrupted));
                break;
            case DONE:
                to(State.LIVE_DONE, "");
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
                to(State.READY, activity.getString(R.string.ptt_unreachable));
                break;
            case CLOSED:
            default:
                if (state != State.READY) to(State.READY, "");
                break;
        }
    }

    @Override
    public void hidden() {
        activity.cancelVoiceNow();
        activity.stopOpusVoiceStream();
        activity.pttSpeechHelper.stop();
        if (state != State.SENDING && state != State.THINKING) {
            state = State.READY;
            words = "";
        }
    }

    // ---------------------------------------------------------------------------- what is sent

    private void sendWritten() {
        String text = written.value();
        if (text.isEmpty() || state == State.SENDING || state == State.THINKING) return;
        written.input.setText("");
        typing = true;
        to(State.SENDING, "");
        Log.i(TAG, "PTT state=sending source=native promptLen=" + text.length());
        run(() -> askInWriting(text), "astra-native-ptt-text");
    }

    private void askInWriting(String text) {
        Reply reply;
        try {
            reply = post(new JSONObject().put("text", text).put("waitForReplyMs", 8_000), 8_000);
        } catch (Exception err) {
            reply = Reply.failed(err.getClass().getSimpleName());
        }
        if (reply.ok) {
            replied(reply, "station");
            return;
        }
        if (activity.address() != null && reply.needsSignIn && isThere()) {
            show(State.READY, activity.getString(R.string.ptt_sign_in));
            return;
        }
        markAway(reply.reason);
        if (OnDeviceLlmEngine.findModelFile(activity) == null) {
            activity.root.post(
                    () -> {
                        if (!activity.alive()) return;
                        // What was written still goes to the PC, later, and can be taken back there.
                        activity.enqueueNativeOutbox(text);
                        to(State.READY, "");
                        if (activity.screens.top() == this) activity.showOfflineChat(null);
                    });
            return;
        }
        show(State.THINKING, activity.getString(R.string.offline_chat_thinking));
        OnDeviceLlmEngine.ReplyResult res =
                OnDeviceLlmEngine.generateOfflineReply(
                        activity,
                        text,
                        64,
                        partial -> show(State.THINKING, partial));
        final boolean good = res.ok && !res.reply.isEmpty();
        if (good) {
            OfflineTurnQueue.enqueue(activity, text, res.reply, "offline", res.modelName);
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
        activity.root.post(
                () -> {
                    if (!activity.alive()) return;
                    to(
                            good ? State.REPLIED : State.READY,
                            good ? res.reply : activity.getString(R.string.offline_failed));
                    if (good) activity.pttSpeechHelper.speakIfAllowed(activity, res.reply);
                });
    }

    private void sendVoice(byte[] wav) {
        to(State.SENDING, "");
        Log.i(TAG, "PTT state=sending source=native-audio bytes=" + wav.length);
        run(() -> askAloud(wav), "astra-native-ptt-audio");
    }

    private void askAloud(byte[] wav) {
        Reply reply;
        try {
            reply =
                    post(
                            new JSONObject()
                                    .put("audioBase64", Base64.encodeToString(wav, Base64.NO_WRAP))
                                    .put("mimeType", "audio/wav")
                                    .put("waitForReplyMs", 8_000),
                            10_000);
        } catch (Exception ignored) {
            reply = Reply.failed("encode-error");
        }
        if (reply.ok) {
            replied(reply, "native-audio");
            return;
        }
        if (activity.address() != null && reply.needsSignIn && isThere()) {
            show(State.READY, activity.getString(R.string.ptt_sign_in));
            return;
        }
        markAway(reply.reason);
        OfflineSttBridge.OfflineAudioResult heard = OfflineSttBridge.handleOfflinePttWav(activity, wav);
        refreshWidgets();
        Log.i(
                TAG,
                "PTT state=offline_fallback source=native-audio nativeHandled="
                        + heard.handledByNative
                        + " replyLen="
                        + heard.reply.length());
        final boolean good = heard.handledByNative && !heard.reply.isEmpty();
        activity.root.post(
                () -> {
                    if (!activity.alive()) return;
                    if (good) {
                        to(State.REPLIED, heard.reply);
                        activity.pttSpeechHelper.speakIfAllowed(activity, heard.reply);
                        return;
                    }
                    typing = true;
                    to(State.READY, activity.getString(R.string.ptt_voice_lost));
                    if (activity.screens.top() == this) activity.screens.redraw();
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
                    activity.pttSpeechHelper.speakIfAllowed(activity, reply.words);
                });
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

        private Reply(boolean ok, String words, String mood, String reason, boolean needsSignIn) {
            this.ok = ok;
            this.words = words;
            this.mood = mood;
            this.reason = reason;
            this.needsSignIn = needsSignIn;
        }

        static Reply failed(String reason) {
            return new Reply(false, "", "", reason, false);
        }
    }

    /** Asks her over the pinned connection, as the person who is signed in. Not on the main thread. */
    private Reply post(JSONObject body, int readTimeoutMs) {
        String at = activity.address();
        String fp = activity.prefs.getString(MainActivity.KEY_FINGERPRINT, null);
        String bearer = TokenVault.getToken(activity.prefs, MainActivity.KEY_ALERT_TOKEN);
        String session = TokenVault.getToken(activity.prefs, MainActivity.KEY_SESSION_TOKEN);
        if (at == null
                || fp == null
                || bearer == null
                || bearer.isEmpty()
                || session == null
                || !MainActivity.UNLOCK_KEY.matcher(session).matches()) {
            return new Reply(false, "", "", "unpaired-or-no-session", true);
        }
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
            int status = conn.getResponseCode();
            if (status >= 200 && status < 300) {
                JSONObject json =
                        new JSONObject(StationUiKit.readStreamFully(conn.getInputStream()));
                String mood = json.optString("mood", "").trim();
                return new Reply(
                        true,
                        json.optString("reply", "").trim(),
                        mood.isEmpty() ? "happy" : mood,
                        "ok",
                        false);
            }
            return new Reply(false, "", "", "http-" + status, status == 401);
        } catch (Exception err) {
            return Reply.failed(err.getClass().getSimpleName());
        } finally {
            if (conn != null) conn.disconnect();
        }
    }
}
