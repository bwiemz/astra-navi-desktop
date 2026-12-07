package app.astranavi.station.llm;

import android.content.Context;
import android.util.Log;
import java.io.File;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;

/**
 * Manages the on-device small GGUF language model for Pocket Astra Offline Mode.
 * Discovers provisioned .gguf weights in app storage, loads LlamaTransformer lazily via mmap,
 * and computes real neural responses locally whenever the desktop Station is unreachable.
 */
public final class OnDeviceLlmEngine {
    private static final String TAG = "AstraOfflineLlm";
    private static final int MAX_CONTEXT_TOKENS = 512;
    private static final int DEFAULT_MAX_NEW_TOKENS = 72;
    private static final float DEFAULT_TEMPERATURE = 0.25f;
    private static final float DEFAULT_TOP_P = 0.9f;

    public static final class ReplyResult {
        public final boolean ok;
        public final String reply;
        public final String modelName;
        public final String architecture;
        public final int promptTokens;
        public final int generatedTokens;
        public final long durationMs;
        public final String error;

        private ReplyResult(
                boolean ok,
                String reply,
                String modelName,
                String architecture,
                int promptTokens,
                int generatedTokens,
                long durationMs,
                String error) {
            this.ok = ok;
            this.reply = reply;
            this.modelName = modelName;
            this.architecture = architecture;
            this.promptTokens = promptTokens;
            this.generatedTokens = generatedTokens;
            this.durationMs = durationMs;
            this.error = error;
        }

        static ReplyResult success(LlamaTransformer.GenerationResult gen) {
            return new ReplyResult(
                    true,
                    gen.text,
                    gen.modelName,
                    gen.architecture,
                    gen.promptTokens,
                    gen.generatedTokens,
                    gen.durationMs,
                    null);
        }

        static ReplyResult failure(String error) {
            return new ReplyResult(false, "", "", "", 0, 0, 0, error);
        }
    }

    private static final Object LOCK = new Object();
    private static LlamaTransformer cachedTransformer;
    private static String cachedModelPath;

    private OnDeviceLlmEngine() {}

    /** Locates the smallest valid .gguf model in external or internal app models directories. */
    public static File findModelFile(Context context) {
        if (context == null) return null;
        List<File> dirs = new ArrayList<>();
        File ext = context.getExternalFilesDir("models");
        if (ext != null) dirs.add(ext);
        dirs.add(new File(context.getFilesDir(), "models"));

        List<File> candidates = new ArrayList<>();
        for (File dir : dirs) {
            if (dir == null || !dir.isDirectory()) continue;
            File[] files = dir.listFiles();
            if (files == null) continue;
            for (File f : files) {
                if (f.isFile() && f.length() > 1_000_000L && f.getName().endsWith(".gguf")) {
                    candidates.add(f);
                }
            }
        }
        if (candidates.isEmpty()) return null;
        candidates.sort(Comparator.comparingLong(File::length));
        return candidates.get(0);
    }

    public static String modelStatusSummary(Context context) {
        File model = findModelFile(context);
        if (model == null) return "none";
        long mb = Math.max(1L, model.length() / (1024L * 1024L));
        return model.getName() + " (" + mb + " MB)";
    }

    public static ReplyResult generateOfflineReply(
            Context context,
            String userPrompt,
            int maxTokens,
            LlamaTransformer.TokenListener listener) {
        if (userPrompt == null || userPrompt.trim().isEmpty()) {
            return ReplyResult.failure("Empty prompt.");
        }
        File modelFile = findModelFile(context);
        if (modelFile == null) {
            return ReplyResult.failure(
                    "No offline GGUF model installed. Run scripts/setup-android.sh --offline-model and push it to app models storage.");
        }
        try {
            LlamaTransformer transformer = obtainTransformer(modelFile);
            String prompt = buildChatMlPrompt(userPrompt.trim());
            int cap = maxTokens > 0 ? Math.min(maxTokens, 160) : DEFAULT_MAX_NEW_TOKENS;
            LlamaTransformer.GenerationResult gen =
                    transformer.generate(
                            prompt, cap, DEFAULT_TEMPERATURE, DEFAULT_TOP_P, listener);
            String cleaned = cleanReply(gen.text);
            Log.i(
                    TAG,
                    "Offline LLM generated "
                            + gen.generatedTokens
                            + " tokens in "
                            + gen.durationMs
                            + " ms via "
                            + gen.modelName
                            + " ("
                            + gen.architecture
                            + ")");
            return ReplyResult.success(
                    new LlamaTransformer.GenerationResult(
                            cleaned,
                            gen.modelName,
                            gen.architecture,
                            gen.promptTokens,
                            gen.generatedTokens,
                            gen.durationMs));
        } catch (Exception err) {
            Log.e(TAG, "Offline LLM inference failed", err);
            release();
            return ReplyResult.failure("On-device model error: " + err.getMessage());
        }
    }

    private static LlamaTransformer obtainTransformer(File modelFile) throws IOException {
        synchronized (LOCK) {
            String path = modelFile.getAbsolutePath();
            if (cachedTransformer != null && path.equals(cachedModelPath)) {
                return cachedTransformer;
            }
            if (cachedTransformer != null) {
                try {
                    cachedTransformer.close();
                } catch (IOException ignored) {
                    // ignore close errors
                }
                cachedTransformer = null;
                cachedModelPath = null;
            }
            Log.i(TAG, "Loading on-device GGUF model: " + path);
            cachedTransformer = new LlamaTransformer(modelFile, MAX_CONTEXT_TOKENS);
            cachedModelPath = path;
            return cachedTransformer;
        }
    }

    public static void release() {
        synchronized (LOCK) {
            if (cachedTransformer != null) {
                try {
                    cachedTransformer.close();
                } catch (IOException ignored) {
                    // ignore
                }
                cachedTransformer = null;
                cachedModelPath = null;
            }
        }
    }

    private static String buildChatMlPrompt(String userPrompt) {
        String safeUser = userPrompt.replace("<|im_start|>", "").replace("<|im_end|>", "").trim();
        if (safeUser.length() > 600) safeUser = safeUser.substring(0, 600);
        return "<|im_start|>system\n"
                + "You are Astra Navi, a warm, concise local-first AI companion running offline on the user's phone while their desktop PC is unreachable. Reply helpfully in 1-2 short sentences.<|im_end|>\n"
                + "<|im_start|>user\n"
                + safeUser
                + "<|im_end|>\n"
                + "<|im_start|>assistant\n";
    }

    private static String cleanReply(String raw) {
        if (raw == null) return "";
        String trimmed = raw.trim();
        int cut = trimmed.indexOf("<|im_end|>");
        if (cut >= 0) trimmed = trimmed.substring(0, cut).trim();
        int cut2 = trimmed.indexOf("<|endoftext|>");
        if (cut2 >= 0) trimmed = trimmed.substring(0, cut2).trim();
        return trimmed;
    }
}
