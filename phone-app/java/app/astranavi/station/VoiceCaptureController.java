package app.astranavi.station;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.graphics.Typeface;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.ImageView;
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
    private ImageView overlayFaceView;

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

    void showBanner(
            Context ctx,
            FrameLayout root,
            PttSpeechHelper speechHelper,
            AstraFaceRenderer.Expression expr,
            String stateText,
            String replyText) {
        if (root == null) return;
        bannerExpr = expr == null ? AstraFaceRenderer.Expression.HAPPY_CALM : expr;
        bannerStateText = stateText == null ? "" : stateText;
        bannerReplyText = replyText == null ? "" : replyText;
        bannerVisible = true;
        ensureOverlayView(ctx, speechHelper);
        overlayFaceView.setImageBitmap(AstraFaceRenderer.render(bannerExpr, 96));
        overlayStateView.setText(bannerStateText);
        if (bannerReplyText.isEmpty()) {
            overlayReplyView.setVisibility(View.GONE);
        } else {
            overlayReplyView.setVisibility(View.VISIBLE);
            overlayReplyView.setText(bannerReplyText);
        }
        refreshSpeakChip(ctx);
        attachOverlayIfVisible(ctx, root, speechHelper);
    }

    void dismissBanner(PttSpeechHelper speechHelper) {
        bannerVisible = false;
        if (speechHelper != null) speechHelper.stop();
        if (overlayBanner != null && overlayBanner.getParent() instanceof ViewGroup) {
            ((ViewGroup) overlayBanner.getParent()).removeView(overlayBanner);
        }
    }

    void refreshSpeakChip(Context ctx) {
        if (overlaySpeakBtn == null) return;
        boolean on = CompanionStateStore.isPttSpokenReplyEnabled(ctx);
        overlaySpeakBtn.setText(on ? R.string.ptt_spoken_chip_on : R.string.ptt_spoken_chip_off);
    }

    void attachOverlayIfVisible(Context ctx, FrameLayout root, PttSpeechHelper speechHelper) {
        if (!bannerVisible || root == null) return;
        ensureOverlayView(ctx, speechHelper);
        if (overlayBanner.getParent() instanceof ViewGroup) {
            ((ViewGroup) overlayBanner.getParent()).removeView(overlayBanner);
        }
        FrameLayout.LayoutParams lp =
                new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.WRAP_CONTENT,
                        Gravity.TOP);
        lp.setMargins(StationUiKit.dp(ctx, 12), StationUiKit.dp(ctx, 10), StationUiKit.dp(ctx, 12), 0);
        root.addView(overlayBanner, lp);
        overlayBanner.bringToFront();
    }

    private void ensureOverlayView(Context ctx, PttSpeechHelper speechHelper) {
        if (overlayBanner != null) return;
        LinearLayout card = new LinearLayout(ctx);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setFilterTouchesWhenObscured(true);
        card.setBackground(
                StationUiKit.raised(
                        ctx,
                        StationUiKit.box(ctx, ctx.getColor(R.color.card), 2.5f),
                        ctx.getColor(R.color.text),
                        StationUiKit.dp(ctx, 4)));
        card.setPadding(
                StationUiKit.dp(ctx, 12),
                StationUiKit.dp(ctx, 10),
                StationUiKit.dp(ctx, 14),
                StationUiKit.dp(ctx, 12));
        card.setElevation(StationUiKit.dp(ctx, 8));

        LinearLayout topRow = new LinearLayout(ctx);
        topRow.setOrientation(LinearLayout.HORIZONTAL);
        topRow.setGravity(Gravity.CENTER_VERTICAL);

        overlayFaceView = new ImageView(ctx);
        LinearLayout.LayoutParams fLp =
                new LinearLayout.LayoutParams(StationUiKit.dp(ctx, 36), StationUiKit.dp(ctx, 36));
        fLp.setMargins(0, 0, StationUiKit.dp(ctx, 8), 0);
        topRow.addView(overlayFaceView, fLp);

        overlayStateView = StationUiKit.words(ctx, "", 13f, true);
        overlayStateView.setPadding(0, 0, StationUiKit.dp(ctx, 8), 0);
        topRow.addView(
                overlayStateView,
                new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        overlaySpeakBtn = new Button(ctx);
        overlaySpeakBtn.setAllCaps(false);
        overlaySpeakBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f);
        overlaySpeakBtn.setTypeface(Typeface.DEFAULT_BOLD);
        overlaySpeakBtn.setTextColor(ctx.getColor(R.color.ink));
        overlaySpeakBtn.setBackground(StationUiKit.box(ctx, ctx.getColor(R.color.sun), 1.5f));
        overlaySpeakBtn.setPadding(
                StationUiKit.dp(ctx, 8),
                StationUiKit.dp(ctx, 4),
                StationUiKit.dp(ctx, 8),
                StationUiKit.dp(ctx, 4));
        overlaySpeakBtn.setMinHeight(StationUiKit.dp(ctx, 32));
        overlaySpeakBtn.setMinimumHeight(StationUiKit.dp(ctx, 32));
        overlaySpeakBtn.setOnClickListener(
                (View v) -> {
                    boolean next = !CompanionStateStore.isPttSpokenReplyEnabled(ctx);
                    CompanionStateStore.setPttSpokenReplyEnabled(ctx, next);
                    if (!next && speechHelper != null) speechHelper.stop();
                    refreshSpeakChip(ctx);
                });
        LinearLayout.LayoutParams chipLp =
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        chipLp.setMargins(0, 0, StationUiKit.dp(ctx, 6), 0);
        topRow.addView(overlaySpeakBtn, chipLp);

        Button closeBtn = new Button(ctx);
        closeBtn.setText(R.string.ptt_dismiss_button);
        closeBtn.setAllCaps(false);
        closeBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f);
        closeBtn.setTextColor(ctx.getColor(R.color.text));
        closeBtn.setBackground(StationUiKit.box(ctx, ctx.getColor(R.color.page), 1.5f));
        closeBtn.setPadding(
                StationUiKit.dp(ctx, 8),
                StationUiKit.dp(ctx, 4),
                StationUiKit.dp(ctx, 8),
                StationUiKit.dp(ctx, 4));
        closeBtn.setMinHeight(StationUiKit.dp(ctx, 32));
        closeBtn.setMinimumHeight(StationUiKit.dp(ctx, 32));
        closeBtn.setOnClickListener((View v) -> dismissBanner(speechHelper));
        topRow.addView(
                closeBtn,
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        card.addView(topRow);

        overlayReplyView = StationUiKit.words(ctx, "", 14f, false);
        overlayReplyView.setPadding(0, StationUiKit.dp(ctx, 6), 0, 0);
        overlayReplyView.setMaxLines(4);
        card.addView(overlayReplyView);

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
