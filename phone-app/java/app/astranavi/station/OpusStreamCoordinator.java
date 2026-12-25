package app.astranavi.station;

import android.content.SharedPreferences;
import android.util.Log;

/**
 * Opens the live voice connection to her PC and says, on the main thread, how it is going. What
 * that looks like is up to the screen.
 */
final class OpusStreamCoordinator {
    enum Stage {
        /** The PC hears what is said. */
        LISTENING,
        /** Her voice is coming. */
        SPEAKING,
        /** She was cut short and has stopped. */
        INTERRUPTED,
        /** She has finished. */
        DONE,
        /** The connection has ended. */
        CLOSED,
        /** This phone is not paired yet. */
        NOT_PAIRED,
        /** The PC did not answer, or not with its own certificate. */
        UNREACHABLE,
        /** The PC cannot do this; a recorded message works everywhere. */
        NOT_OFFERED
    }

    interface Watcher {
        void stream(Stage stage);
    }

    private OpusStreamCoordinator() {}

    static void startStream(MainActivity activity, Watcher watcher) {
        SharedPreferences prefs = activity.prefs;
        Thread t = new Thread(() -> connect(activity, prefs, watcher), "astra-opus-connect");
        t.setDaemon(true);
        t.start();
    }

    private static void connect(MainActivity activity, SharedPreferences prefs, Watcher watcher) {
        String at = prefs.getString(MainActivity.KEY_ADDRESS, null);
        String fp = prefs.getString(MainActivity.KEY_FINGERPRINT, null);
        String bearer = TokenVault.getToken(prefs, MainActivity.KEY_ALERT_TOKEN);
        String session = TokenVault.getToken(prefs, MainActivity.KEY_SESSION_TOKEN);
        if (at == null || fp == null || bearer == null || bearer.isEmpty()) {
            say(activity, watcher, Stage.NOT_PAIRED);
            return;
        }
        OpusVoiceStreamClient.Capabilities caps =
                OpusVoiceStreamClient.probeCapabilities(at, fp, bearer, session);
        if (!caps.reachable) {
            say(activity, watcher, Stage.UNREACHABLE);
            return;
        }
        if (!caps.supportsOpusWss) {
            Log.i(
                    "AstraOpusVoice",
                    "Station lacks opus-wss-v1 (proto="
                            + caps.protocolVersion
                            + "), falling back to HTTP /api/companion/ptt");
            say(activity, watcher, Stage.NOT_OFFERED);
            return;
        }
        OpusVoiceStreamClient client =
                new OpusVoiceStreamClient(
                        activity,
                        new OpusVoiceStreamClient.Listener() {
                            @Override
                            public void onConnected(String codec, int sampleRate) {
                                say(activity, watcher, Stage.LISTENING);
                            }

                            @Override
                            public void onLaneChanged(String lane, String reason) {}

                            @Override
                            public void onAudioReplyChunk(int decodedBytes, int frameCount) {
                                if (frameCount == 1) say(activity, watcher, Stage.SPEAKING);
                            }

                            @Override
                            public void onInterrupted() {
                                say(activity, watcher, Stage.INTERRUPTED);
                            }

                            @Override
                            public void onTurnComplete(String mood) {
                                say(activity, watcher, Stage.DONE);
                            }

                            @Override
                            public void onFallbackToHttpPtt(String reason) {
                                ended(activity, watcher, Stage.NOT_OFFERED);
                            }

                            @Override
                            public void onClosed(int code, String closeKind) {
                                ended(activity, watcher, Stage.CLOSED);
                            }

                            @Override
                            public void onError(String reason) {
                                ended(activity, watcher, Stage.UNREACHABLE);
                            }
                        });
        activity.opusStreamClient = client;
        boolean ok = client.connect(at, fp, bearer, session, true);
        if (!ok && activity.opusStreamClient == client) activity.opusStreamClient = null;
    }

    private static void say(MainActivity activity, Watcher watcher, Stage stage) {
        activity.root.post(
                () -> {
                    if (activity.alive()) watcher.stream(stage);
                });
    }

    private static void ended(MainActivity activity, Watcher watcher, Stage stage) {
        activity.root.post(
                () -> {
                    if (!activity.alive()) return;
                    activity.opusStreamClient = null;
                    watcher.stream(stage);
                });
    }
}
