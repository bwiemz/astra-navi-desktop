package app.astranavi.station;

import android.content.ComponentCallbacks2;
import android.content.Context;
import android.util.Log;
import app.astranavi.station.llm.LlamaTransformer;
import app.astranavi.station.llm.OnDeviceLlmEngine;
import java.io.File;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Hardware-gated JNI bridge for the optional 16 KB ELF native edge APK flavor.
 *
 * Hard SELinux W^X invariant:
 * - NEVER dynamically loads any shared object from filesDir or app-writable storage.
 * - ONLY probes the pre-packaged APK native library via System.loadLibrary("astra_edge_jni").
 * - On the default pure-Java APK, isNativeEdgeAvailable() cleanly returns false and falls back
 *   to OnDeviceLlmEngine (SmolLM2-135M).
 * - Immediately unloads active weights on onTrimMemory() memory pressure callbacks.
 */
public final class EdgeRuntimeBridge {
    private static final String TAG = "AstraEdgeRuntime";
    private static final String NATIVE_LIB_NAME = "astra_edge_jni";
    private static final Object RUNTIME_LOCK = new Object();

    private static final boolean NATIVE_AVAILABLE;
    private static final String NATIVE_ABI_INFO;

    private static volatile String activeModelId;
    private static volatile boolean nativeModelLoaded;
    private static final AtomicInteger TRIM_UNLOAD_COUNT = new AtomicInteger(0);
    private static volatile int lastTrimLevel;

    static {
        boolean loaded = false;
        String abi = "pure-java-tier0";
        try {
            System.loadLibrary(NATIVE_LIB_NAME);
            if (nativeSupports16KbPages()) {
                loaded = true;
                String info = nativeAbiInfo();
                abi = (info == null || info.trim().isEmpty()) ? "arm64-v8a;16kb" : info.trim();
            } else {
                Log.w(TAG, "Native edge library rejected: 16 KB page support unavailable");
            }
        } catch (UnsatisfiedLinkError | SecurityException ignored) {
            // Expected on the default pure-Java APK flavor; cleanly stays on Tier 0 SmolLM2-135M.
            loaded = false;
        }
        NATIVE_AVAILABLE = loaded;
        NATIVE_ABI_INFO = abi;
    }

    public static final class EdgeReply {
        public final boolean ok;
        public final boolean usedNative;
        public final String reply;
        public final String modelName;
        public final int generatedTokens;
        public final long durationMs;
        public final String error;

        EdgeReply(
                boolean ok,
                boolean usedNative,
                String reply,
                String modelName,
                int generatedTokens,
                long durationMs,
                String error) {
            this.ok = ok;
            this.usedNative = usedNative;
            this.reply = reply;
            this.modelName = modelName;
            this.generatedTokens = generatedTokens;
            this.durationMs = durationMs;
            this.error = error;
        }
    }

    private EdgeRuntimeBridge() {}

    public static boolean isNativeEdgeAvailable() {
        return NATIVE_AVAILABLE;
    }

    public static String getNativeAbiInfo() {
        return NATIVE_ABI_INFO;
    }

    public static String getActiveModelId() {
        return activeModelId;
    }

    public static boolean isNativeModelLoaded() {
        return nativeModelLoaded;
    }

    public static int getTrimUnloadCount() {
        return TRIM_UNLOAD_COUNT.get();
    }

    public static int getLastTrimLevel() {
        return lastTrimLevel;
    }

    /**
     * Loads a SHA-256-verified, Apache-2.0/MIT allowlisted read-only model weight file into the
     * pre-packaged native edge runtime. Fails closed on pure-Java APKs or unpinned/disallowed files.
     */
    public static boolean loadPinnedModel(
            Context context,
            EdgeModelCatalog.ModelSpec spec,
            File weightFile,
            String sha256PinHex,
            int maxCtx,
            int threads) {
        if (!NATIVE_AVAILABLE || context == null || spec == null || weightFile == null) {
            return false;
        }
        if (!EdgeModelCatalog.isAllowedLicense(spec.license)
                || EdgeModelCatalog.findApprovedById(spec.id) == null) {
            Log.w(TAG, "Rejected unapproved edge model id=" + spec.id);
            return false;
        }
        if (!EdgeModelCatalog.isSafeReadOnlyWeightFile(context, weightFile)) {
            Log.w(TAG, "Rejected unsafe weight file path outside read-only modelsDir");
            return false;
        }
        String effectivePin =
                (sha256PinHex != null && !sha256PinHex.trim().isEmpty())
                        ? sha256PinHex.trim()
                        : spec.pinnedSha256;
        if (!EdgeModelCatalog.verifyWeightSha256(weightFile, effectivePin)) {
            Log.w(TAG, "Rejected edge weight failing SHA-256 verification model=" + spec.id);
            return false;
        }
        synchronized (RUNTIME_LOCK) {
            try {
                boolean ok =
                        nativeLoadModel(
                                weightFile.getCanonicalPath(),
                                Math.max(256, Math.min(maxCtx, 4096)),
                                Math.max(1, Math.min(threads, 4)));
                if (ok) {
                    activeModelId = spec.id;
                    nativeModelLoaded = true;
                    Log.i(TAG, "Loaded native edge model=" + spec.id);
                }
                return ok;
            } catch (Exception err) {
                Log.w(TAG, "Failed loading native edge model=" + spec.id);
                return false;
            }
        }
    }

    public static EdgeReply generateOfflineReply(
            Context context,
            String prompt,
            int maxTokens,
            LlamaTransformer.TokenListener listener) {
        EdgeModelCatalog.HardwareSelection selection =
                EdgeModelCatalog.probeDevice(context, NATIVE_AVAILABLE);
        if (NATIVE_AVAILABLE
                && nativeModelLoaded
                && selection.tier != EdgeModelCatalog.EdgeTier.TIER_0_PURE_JAVA) {
            long start = System.currentTimeMillis();
            synchronized (RUNTIME_LOCK) {
                if (nativeModelLoaded) {
                    String nativeText = nativeGenerate(prompt, Math.max(16, Math.min(maxTokens, 256)));
                    long elapsed = Math.max(1L, System.currentTimeMillis() - start);
                    if (nativeText != null && !nativeText.trim().isEmpty()) {
                        String trimmed = nativeText.trim();
                        if (listener != null) listener.onText(trimmed);
                        return new EdgeReply(
                                true,
                                true,
                                trimmed,
                                activeModelId == null ? selection.recommendedModel.id : activeModelId,
                                Math.max(1, trimmed.split("\\s+").length),
                                elapsed,
                                null);
                    }
                }
            }
        }
        OnDeviceLlmEngine.ReplyResult pure =
                OnDeviceLlmEngine.generateOfflineReply(context, prompt, maxTokens, listener);
        return new EdgeReply(
                pure.ok,
                false,
                pure.reply,
                pure.modelName,
                pure.generatedTokens,
                pure.durationMs,
                pure.error);
    }

    static String transcribePcm16Native(byte[] pcm16, int sampleRate) {
        if (!NATIVE_AVAILABLE || !nativeModelLoaded || pcm16 == null || pcm16.length == 0) {
            return null;
        }
        synchronized (RUNTIME_LOCK) {
            if (!nativeModelLoaded) return null;
            return nativeTranscribePcm16(pcm16, sampleRate);
        }
    }

    @SuppressWarnings("deprecation")
    public static boolean shouldUnloadForTrimLevel(int level) {
        return level == ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW
                || level == ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL
                || level == ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN
                || level >= ComponentCallbacks2.TRIM_MEMORY_BACKGROUND;
    }

    /**
     * Immediately unloads active native edge weights and releases cached pure-Java mmap weights
     * when Android signals UI hidden or low/critical memory pressure.
     */
    public static boolean unloadForMemoryPressure(int level) {
        if (!shouldUnloadForTrimLevel(level)) {
            return false;
        }
        synchronized (RUNTIME_LOCK) {
            if (NATIVE_AVAILABLE) {
                try {
                    nativeUnload();
                } catch (UnsatisfiedLinkError ignored) {
                    // ignore
                }
            }
            activeModelId = null;
            nativeModelLoaded = false;
        }
        OnDeviceLlmEngine.release();
        lastTrimLevel = level;
        int count = TRIM_UNLOAD_COUNT.incrementAndGet();
        Log.i(
                TAG,
                "Edge weights unloaded onTrimMemory level="
                        + level
                        + " unloadCount="
                        + count
                        + " nativeAvailable="
                        + NATIVE_AVAILABLE);
        return true;
    }

    private static native String nativeAbiInfo();

    private static native boolean nativeSupports16KbPages();

    private static native boolean nativeLoadModel(String weightPath, int maxCtx, int threads);

    private static native String nativeGenerate(String prompt, int maxTokens);

    private static native String nativeTranscribePcm16(byte[] pcm16, int sampleRate);

    private static native void nativeUnload();
}
