package app.astranavi.station;

import android.content.SharedPreferences;
import android.util.Log;
import android.widget.Button;
import android.widget.ImageView;
import android.widget.TextView;

/**
 * Coordinates pinned wss:// 20ms Opus voice streaming setup, listener callbacks, and teardown so
 * MainActivity stays focused on lifecycle and user actions.
 */
final class OpusStreamCoordinator {
    private OpusStreamCoordinator() {}

    static void startStream(
            MainActivity activity,
            ImageView face,
            TextView statePill,
            TextView replyTitle,
            TextView replyBody,
            Button opusStreamBtn,
            Button bargeInBtn,
            Button fallbackVoiceBtn) {
        opusStreamBtn.setEnabled(false);
        statePill.setText(R.string.ptt_state_sending);
        replyTitle.setText(R.string.ptt_state_sending);
        replyBody.setText("Checking pinned Station voice stream capabilities…");

        SharedPreferences prefs = activity.prefs;
        Thread t =
                new Thread(
                        () -> {
                            final String at = prefs.getString(MainActivity.KEY_ADDRESS, null);
                            final String fp = prefs.getString(MainActivity.KEY_FINGERPRINT, null);
                            final String bearer =
                                    TokenVault.getToken(prefs, MainActivity.KEY_ALERT_TOKEN);
                            final String session =
                                    TokenVault.getToken(prefs, MainActivity.KEY_SESSION_TOKEN);
                            if (at == null || fp == null || bearer == null || bearer.isEmpty()) {
                                activity.root.post(
                                        () -> {
                                            if (!activity.alive()) return;
                                            opusStreamBtn.setEnabled(true);
                                            statePill.setText(R.string.ptt_state_ready);
                                            replyBody.setText("Pair with your PC Station first.");
                                        });
                                return;
                            }

                            OpusVoiceStreamClient.Capabilities caps =
                                    OpusVoiceStreamClient.probeCapabilities(at, fp, bearer, session);
                            if (!caps.reachable) {
                                activity.root.post(
                                        () -> {
                                            if (!activity.alive()) return;
                                            opusStreamBtn.setEnabled(true);
                                            statePill.setText(R.string.ptt_state_offline_fallback);
                                            replyTitle.setText(R.string.ptt_state_offline_fallback);
                                            replyBody.setText(
                                                    "Pinned TLS check failed or Station unreachable.");
                                        });
                                return;
                            }
                            if (!caps.supportsOpusWss) {
                                Log.i(
                                        "AstraOpusVoice",
                                        "Station lacks opus-wss-v1 (proto="
                                                + caps.protocolVersion
                                                + "), falling back to HTTP /api/companion/ptt");
                                activity.root.post(
                                        () -> {
                                            if (!activity.alive()) return;
                                            opusStreamBtn.setEnabled(true);
                                            replyBody.setText(
                                                    "Older Station detected — falling back to WAV PTT.");
                                            fallbackVoiceBtn.performClick();
                                        });
                                return;
                            }

                            OpusVoiceStreamClient client =
                                    new OpusVoiceStreamClient(
                                            activity,
                                            new OpusVoiceStreamClient.Listener() {
                                                @Override
                                                public void onConnected(String codec, int sampleRate) {
                                                    activity.root.post(
                                                            () -> {
                                                                if (!activity.alive()) return;
                                                                opusStreamBtn.setEnabled(true);
                                                                opusStreamBtn.setText(
                                                                        R.string.ptt_stream_stop_button);
                                                                bargeInBtn.setEnabled(true);
                                                                statePill.setText(
                                                                        R.string.ptt_state_streaming);
                                                                replyTitle.setText(
                                                                        R.string.ptt_state_streaming);
                                                                replyBody.setText(
                                                                        "Live pinned wss:// ("
                                                                                + codec
                                                                                + " "
                                                                                + sampleRate
                                                                                + " Hz, 20ms)");
                                                                face.setImageBitmap(
                                                                        AstraFaceRenderer.render(
                                                                                AstraFaceRenderer
                                                                                        .Expression
                                                                                        .FOCUSED_MISSION,
                                                                                180));
                                                            });
                                                }

                                                @Override
                                                public void onLaneChanged(String lane, String reason) {
                                                    activity.root.post(
                                                            () -> {
                                                                if (!activity.alive()) return;
                                                                replyTitle.setText(
                                                                        activity.getString(
                                                                                        R.string
                                                                                                .ptt_state_streaming)
                                                                                + " ["
                                                                                + lane
                                                                                + "]");
                                                            });
                                                }

                                                @Override
                                                public void onAudioReplyChunk(
                                                        int decodedBytes, int frameCount) {
                                                    if (frameCount == 1 || frameCount % 25 == 0) {
                                                        activity.root.post(
                                                                () -> {
                                                                    if (!activity.alive()) return;
                                                                    replyBody.setText(
                                                                            "Streaming audio reply (frames="
                                                                                    + frameCount
                                                                                    + ")");
                                                                });
                                                    }
                                                }

                                                @Override
                                                public void onInterrupted() {
                                                    activity.root.post(
                                                            () -> {
                                                                if (!activity.alive()) return;
                                                                statePill.setText(
                                                                        R.string.ptt_state_interrupted);
                                                                replyTitle.setText(
                                                                        R.string.ptt_state_interrupted);
                                                                replyBody.setText(
                                                                        "Barge-in confirmed by Station.");
                                                            });
                                                }

                                                @Override
                                                public void onTurnComplete(String mood) {
                                                    activity.root.post(
                                                            () -> {
                                                                if (!activity.alive()) return;
                                                                statePill.setText(
                                                                        R.string.ptt_state_replied);
                                                                replyTitle.setText(
                                                                        R.string.ptt_state_replied);
                                                                replyBody.setText(
                                                                        "Turn complete — tap Disconnect Opus Stream to close.");
                                                                face.setImageBitmap(
                                                                        AstraFaceRenderer.render(
                                                                                AstraFaceRenderer
                                                                                        .Expression
                                                                                        .HAPPY_CALM,
                                                                                180));
                                                            });
                                                }

                                                @Override
                                                public void onFallbackToHttpPtt(String reason) {
                                                    activity.root.post(
                                                            () -> {
                                                                if (!activity.alive()) return;
                                                                activity.opusStreamClient = null;
                                                                opusStreamBtn.setEnabled(true);
                                                                opusStreamBtn.setText(
                                                                        R.string.ptt_stream_opus_button);
                                                                bargeInBtn.setEnabled(false);
                                                                replyBody.setText(
                                                                        "Switching to HTTP WAV PTT ("
                                                                                + reason
                                                                                + ")");
                                                                fallbackVoiceBtn.performClick();
                                                            });
                                                }

                                                @Override
                                                public void onClosed(int code, String closeKind) {
                                                    activity.root.post(
                                                            () -> {
                                                                if (!activity.alive()) return;
                                                                activity.opusStreamClient = null;
                                                                opusStreamBtn.setEnabled(true);
                                                                opusStreamBtn.setText(
                                                                        R.string.ptt_stream_opus_button);
                                                                bargeInBtn.setEnabled(false);
                                                                statePill.setText(
                                                                        R.string.ptt_state_ready);
                                                                replyBody.setText(
                                                                        "Voice stream closed ("
                                                                                + closeKind
                                                                                + ")");
                                                            });
                                                }

                                                @Override
                                                public void onError(String reason) {
                                                    activity.root.post(
                                                            () -> {
                                                                if (!activity.alive()) return;
                                                                activity.opusStreamClient = null;
                                                                opusStreamBtn.setEnabled(true);
                                                                opusStreamBtn.setText(
                                                                        R.string.ptt_stream_opus_button);
                                                                bargeInBtn.setEnabled(false);
                                                                statePill.setText(
                                                                        R.string.ptt_state_ready);
                                                                replyBody.setText(
                                                                        "Voice stream error: "
                                                                                + reason);
                                                            });
                                                }
                                            });
                            activity.opusStreamClient = client;
                            boolean ok = client.connect(at, fp, bearer, session, true);
                            if (!ok && activity.opusStreamClient == client) {
                                activity.opusStreamClient = null;
                            }
                        },
                        "astra-opus-connect");
        t.setDaemon(true);
        t.start();
    }
}
