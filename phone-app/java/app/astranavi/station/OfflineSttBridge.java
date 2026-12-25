package app.astranavi.station;

import android.content.Context;
import android.util.Log;
import java.util.Arrays;

/**
 * Bridges offline Push-to-Talk audio clips to native on-device STT / multimodal audio-in
 * (Gemma 4 E2B <= 30s audio-in on Tier 2+ native edge APKs) while falling back cleanly to
 * pure-Java SmolLM2-135M text chat on the default pure-Java APK.
 *
 * Security: NEVER logs private user transcripts or assistant reply prose to logcat.
 */
final class OfflineSttBridge {
    private static final String TAG = "AstraOfflineStt";
    static final int SAMPLE_RATE_HZ = 16_000;
    static final int WAV_HEADER_BYTES = 44;
    static final int MAX_AUDIO_PCM_BYTES =
            SAMPLE_RATE_HZ * 2 * EdgeModelCatalog.MAX_AUDIO_IN_SECONDS; // 30s mono PCM16

    static final class OfflineAudioResult {
        final boolean handledByNative;
        final boolean fallbackToPureJavaText;
        final String transcript;
        final String reply;
        final String modelName;
        final String reason;

        OfflineAudioResult(
                boolean handledByNative,
                boolean fallbackToPureJavaText,
                String transcript,
                String reply,
                String modelName,
                String reason) {
            this.handledByNative = handledByNative;
            this.fallbackToPureJavaText = fallbackToPureJavaText;
            this.transcript = transcript;
            this.reply = reply;
            this.modelName = modelName;
            this.reason = reason;
        }
    }

    private OfflineSttBridge() {}

    static byte[] extractPcm16FromWav(byte[] wavBytes) {
        if (wavBytes == null || wavBytes.length <= WAV_HEADER_BYTES) {
            return null;
        }
        int pcmLen = Math.min(wavBytes.length - WAV_HEADER_BYTES, MAX_AUDIO_PCM_BYTES);
        if (pcmLen < 320) return null;
        return Arrays.copyOfRange(wavBytes, WAV_HEADER_BYTES, WAV_HEADER_BYTES + pcmLen);
    }

    /**
     * Attempts offline native audio-in / STT transcription & reply when the native edge flavor is
     * present and hardware-eligible. When running the default pure-Java APK, returns a clean
     * fallback signal so UI opens pure-Java SmolLM2-135M text chat without dropping context.
     */
    static OfflineAudioResult handleOfflinePttWav(Context context, byte[] wavBytes, ForPc pc) {
        byte[] pcm16 = extractPcm16FromWav(wavBytes);
        if (pcm16 == null) {
            Log.i(TAG, "Offline audio clip too short; falling back to pure-Java text chat");
            return new OfflineAudioResult(false, true, "", "", "smollm2-135m", "audio_too_short");
        }
        EdgeModelCatalog.HardwareSelection hw =
                EdgeModelCatalog.probeDevice(context, EdgeRuntimeBridge.isNativeEdgeAvailable());
        if (!EdgeRuntimeBridge.isNativeEdgeAvailable()
                || !EdgeRuntimeBridge.isNativeModelLoaded()
                || hw.tier == EdgeModelCatalog.EdgeTier.TIER_0_PURE_JAVA) {
            Log.i(
                    TAG,
                    "Offline STT native unavailable tier="
                            + hw.tier.name()
                            + " pcmBytes="
                            + pcm16.length
                            + "; fallback=pure_java_text");
            return new OfflineAudioResult(
                    false, true, "", "", hw.recommendedModel.id, "pure_java_fallback");
        }

        long start = System.currentTimeMillis();
        String transcript = EdgeRuntimeBridge.transcribePcm16Native(pcm16, SAMPLE_RATE_HZ);
        long sttMs = Math.max(1L, System.currentTimeMillis() - start);
        if (transcript == null || transcript.trim().isEmpty()) {
            Log.i(
                    TAG,
                    "Offline STT produced empty transcript ms="
                            + sttMs
                            + " pcmBytes="
                            + pcm16.length
                            + "; fallback=pure_java_text");
            return new OfflineAudioResult(
                    false, true, "", "", hw.recommendedModel.id, "empty_transcript");
        }

        String cleanTranscript = transcript.trim();
        EdgeRuntimeBridge.EdgeReply gen =
                EdgeRuntimeBridge.generateOfflineReply(context, cleanTranscript, 72, null);
        String replyText = gen.ok && gen.reply != null ? gen.reply.trim() : "";
        String modelLabel =
                gen.modelName != null && !gen.modelName.isEmpty()
                        ? gen.modelName
                        : hw.recommendedModel.id;
        if (!replyText.isEmpty()) {
            pc.whileStill(
                    () ->
                            OfflineTurnQueue.enqueue(
                                    context, cleanTranscript, replyText, "offline", modelLabel));
            CompanionStateStore.refreshOfflineCache(context);
        }
        Log.i(
                TAG,
                "Offline STT handled native=true sttMs="
                        + sttMs
                        + " pcmBytes="
                        + pcm16.length
                        + " transcriptLen="
                        + cleanTranscript.length()
                        + " replyLen="
                        + replyText.length()
                        + " model="
                        + modelLabel);
        return new OfflineAudioResult(
                !replyText.isEmpty(),
                replyText.isEmpty(),
                cleanTranscript,
                replyText,
                modelLabel,
                replyText.isEmpty() ? "generation_failed" : "native_audio_ok");
    }
}
