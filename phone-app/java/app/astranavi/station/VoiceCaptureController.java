package app.astranavi.station;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import java.io.ByteArrayOutputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;

/**
 * Modular AudioRecord PCM16 capture, floating PTT overlay banner, and scoped camera frame upload
 * controller extracted from MainActivity.
 */
final class VoiceCaptureController {
    private static final int MAX_VOICE_PCM_BYTES = 1_920_000;

    interface UploadCallback {
        void onComplete(boolean ok, int status);
    }

    private AudioRecord recorder;
    private Thread thread;
    private volatile boolean active;
    private ByteArrayOutputStream pcm;
    private boolean nativeRecording;

    private boolean bannerVisible;
    private String bannerStateText = "";
    private String bannerReplyText = "";
    private AstraFaceRenderer.Expression bannerExpr = AstraFaceRenderer.Expression.HAPPY_CALM;
    private LinearLayout overlayBanner;
    private TextView overlayStateView;
    private TextView overlayReplyView;
    private Button overlaySpeakBtn;
    private Portrait overlayFaceView;

    boolean isNativeRecording() {
        return nativeRecording;
    }

    String getBannerReplyText() {
        return bannerReplyText;
    }

    boolean startCapture(Context ctx, boolean isNative, String threadName) {
        cancelCapture();
        if (ctx.checkSelfPermission(Manifest.permission.RECORD_AUDIO)
                != PackageManager.PERMISSION_GRANTED) {
            return false;
        }
        int minBuf =
                AudioRecord.getMinBufferSize(
                        StationUiKit.VOICE_RATE,
                        AudioFormat.CHANNEL_IN_MONO,
                        AudioFormat.ENCODING_PCM_16BIT);
        int bufSize = Math.max(minBuf > 0 ? minBuf * 2 : 6400, 6400);
        try {
            AudioFormat format =
                    new AudioFormat.Builder()
                            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                            .setSampleRate(StationUiKit.VOICE_RATE)
                            .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
                            .build();
            AudioRecord rec =
                    new AudioRecord.Builder()
                            .setAudioSource(MediaRecorder.AudioSource.MIC)
                            .setAudioFormat(format)
                            .setBufferSizeInBytes(bufSize)
                            .build();
            if (rec.getState() != AudioRecord.STATE_INITIALIZED) {
                rec.release();
                return false;
            }
            ByteArrayOutputStream buf = new ByteArrayOutputStream(32_000);
            recorder = rec;
            pcm = buf;
            active = true;
            nativeRecording = isNative;
            rec.startRecording();
            Thread t =
                    new Thread(
                            () -> {
                                byte[] chunk = new byte[2048];
                                while (active) {
                                    int n = rec.read(chunk, 0, chunk.length);
                                    if (n > 0) {
                                        if (buf.size() + n > MAX_VOICE_PCM_BYTES) break;
                                        buf.write(chunk, 0, n);
                                    } else if (n < 0) {
                                        break;
                                    }
                                }
                            },
                            threadName);
            thread = t;
            t.start();
            return true;
        } catch (SecurityException | IllegalStateException | IllegalArgumentException err) {
            cancelCapture();
            return false;
        }
    }

    byte[] stopCaptureToWav() {
        nativeRecording = false;
        AudioRecord rec = recorder;
        Thread t = thread;
        ByteArrayOutputStream buf = pcm;
        active = false;
        recorder = null;
        thread = null;
        pcm = null;
        if (rec != null) {
            try {
                if (rec.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) {
                    rec.stop();
                }
            } catch (IllegalStateException ignored) {
                // already stopped
            }
            rec.release();
        }
        if (t != null) {
            try {
                t.join(500L);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }
        if (buf == null || buf.size() < 1600) return null;
        return StationUiKit.wrapPcm16MonoWav(buf.toByteArray());
    }

    void cancelCapture() {
        active = false;
        nativeRecording = false;
        AudioRecord rec = recorder;
        Thread t = thread;
        recorder = null;
        thread = null;
        pcm = null;
        if (rec != null) {
            try {
                if (rec.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) {
                    rec.stop();
                }
            } catch (IllegalStateException ignored) {
                // ignore
            }
            rec.release();
        }
        if (t != null) {
            t.interrupt();
        }
    }

    /** Keeps what the banner says. It is seen once {@link #attachBanner} has put it somewhere. */
    void setBanner(AstraFaceRenderer.Expression expr, String stateText, String replyText) {
        bannerExpr = expr == null ? AstraFaceRenderer.Expression.HAPPY_CALM : expr;
        bannerStateText = stateText == null ? "" : stateText;
        bannerReplyText = replyText == null ? "" : replyText;
        bannerVisible = true;
        paintBanner();
    }

    void dismissBanner(PttSpeechHelper speechHelper) {
        bannerVisible = false;
        if (speechHelper != null) speechHelper.stop();
        detachBanner();
    }

    void detachBanner() {
        if (overlayBanner != null && overlayBanner.getParent() instanceof ViewGroup) {
            ((ViewGroup) overlayBanner.getParent()).removeView(overlayBanner);
        }
    }

    /** The colours or the language have changed: the banner is made anew when it is next needed. */
    void forgetViews() {
        detachBanner();
        overlayBanner = null;
    }

    void refreshSpeakChip(Context ctx) {
        if (overlayBanner == null) return;
        boolean on = CompanionStateStore.isPttSpokenReplyEnabled(ctx);
        overlaySpeakBtn.setText(on ? R.string.ptt_spoken_chip_on : R.string.ptt_spoken_chip_off);
    }

    void attachBanner(Context ctx, FrameLayout root, PttSpeechHelper speechHelper) {
        if (!bannerVisible || root == null) return;
        if (overlayBanner == null) buildBanner(ctx, speechHelper);
        paintBanner();
        refreshSpeakChip(ctx);
        if (overlayBanner.getParent() == root) return;
        detachBanner();
        FrameLayout.LayoutParams lp =
                new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.WRAP_CONTENT,
                        Gravity.TOP);
        lp.setMargins(Ui.dp(ctx, 12), Ui.dp(ctx, 8), Ui.dp(ctx, 12), 0);
        root.addView(overlayBanner, lp);
    }

    private void paintBanner() {
        if (overlayBanner == null) return;
        Context ctx = overlayBanner.getContext();
        overlayStateView.setText(bannerStateText);
        overlayReplyView.setText(bannerReplyText);
        overlayReplyView.setVisibility(bannerReplyText.isEmpty() ? View.GONE : View.VISIBLE);
        overlaySpeakBtn.setVisibility(bannerReplyText.isEmpty() ? View.GONE : View.VISIBLE);
        Portrait.Mood mood = Portrait.Mood.HERE;
        if (bannerExpr == AstraFaceRenderer.Expression.OFFLINE) {
            mood = Portrait.Mood.AWAY;
        } else if (bannerExpr == AstraFaceRenderer.Expression.FOCUSED_MISSION) {
            boolean listening = bannerStateText.equals(ctx.getString(R.string.ptt_state_listening));
            mood = listening ? Portrait.Mood.LISTENING : Portrait.Mood.THINKING;
        }
        overlayFaceView.show(mood);
    }

    private void buildBanner(Context ctx, PttSpeechHelper speechHelper) {
        LinearLayout card = Ui.column(ctx);
        card.setFilterTouchesWhenObscured(true);
        card.setBackground(Ui.shape(ctx, R.color.card, 20f));
        card.setElevation(Ui.dp(ctx, 8));
        card.setPadding(Ui.dp(ctx, 14), Ui.dp(ctx, 8), Ui.dp(ctx, 4), Ui.dp(ctx, 8));

        LinearLayout top = new LinearLayout(ctx);
        top.setGravity(Gravity.CENTER_VERTICAL);
        overlayFaceView = new Portrait(ctx);
        LinearLayout.LayoutParams facePlace =
                new LinearLayout.LayoutParams(Ui.dp(ctx, 40), Ui.dp(ctx, 40));
        facePlace.setMarginEnd(Ui.dp(ctx, 12));
        top.addView(overlayFaceView, facePlace);
        overlayStateView = Ui.live(Ui.strong(ctx, ""));
        top.addView(
                overlayStateView,
                new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        top.addView(
                Ui.iconButton(
                        ctx,
                        R.drawable.ic_close,
                        R.string.ptt_dismiss_button,
                        view -> dismissBanner(speechHelper)));
        card.addView(top, Ui.wide());

        overlayReplyView = Ui.live(Ui.body(ctx, ""));
        overlayReplyView.setPadding(0, Ui.dp(ctx, 4), Ui.dp(ctx, 10), 0);
        overlayReplyView.setMaxLines(6);
        overlayReplyView.setEllipsize(TextUtils.TruncateAt.END);
        card.addView(overlayReplyView, Ui.wide());
        overlaySpeakBtn =
                Ui.button(
                        ctx,
                        R.string.ptt_spoken_chip_off,
                        Ui.Level.TEXT,
                        view -> {
                            boolean next = !CompanionStateStore.isPttSpokenReplyEnabled(ctx);
                            CompanionStateStore.setPttSpokenReplyEnabled(ctx, next);
                            if (!next && speechHelper != null) speechHelper.stop();
                            refreshSpeakChip(ctx);
                        });
        LinearLayout.LayoutParams speakPlace =
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        speakPlace.setMarginStart(-Ui.dp(ctx, 16));
        card.addView(overlaySpeakBtn, speakPlace);
        overlayBanner = card;
    }

    static void uploadCameraFrameAsync(
            String address,
            String fingerprint,
            String authToken,
            String sessionToken,
            String reqId,
            String b64,
            UploadCallback callback) {
        new Thread(
                        () -> {
                            HttpsURLConnection conn = null;
                            try {
                                conn = PinnedTls.openPinned(address, fingerprint, "/api/camera/upload");
                                conn.setRequestMethod("POST");
                                conn.setDoOutput(true);
                                conn.setRequestProperty("Authorization", "Bearer " + authToken);
                                if (sessionToken != null
                                        && sessionToken.matches("^[A-Za-z0-9_-]{40,50}$")) {
                                    conn.setRequestProperty("X-Session", sessionToken);
                                }
                                conn.setRequestProperty("Content-Type", "application/json");
                                byte[] payload =
                                        new JSONObject()
                                                .put("requestId", reqId)
                                                .put("mimeType", "image/jpeg")
                                                .put("dataBase64", b64)
                                                .toString()
                                                .getBytes(StandardCharsets.UTF_8);
                                conn.setFixedLengthStreamingMode(payload.length);
                                try (OutputStream out = conn.getOutputStream()) {
                                    out.write(payload);
                                }
                                int status = conn.getResponseCode();
                                callback.onComplete(status >= 200 && status < 300, status);
                            } catch (Exception err) {
                                callback.onComplete(false, 0);
                            } finally {
                                if (conn != null) conn.disconnect();
                            }
                        },
                        "astranavi-camera-upload")
                .start();
    }
}
