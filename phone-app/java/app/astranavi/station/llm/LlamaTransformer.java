package app.astranavi.station.llm;

import java.io.Closeable;
import java.io.File;
import java.io.IOException;
import java.util.Arrays;
import java.util.Random;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Real on-device quantized Transformer runtime for Llama / SmolLM2 / Qwen2 GGUF models.
 * Supports RMSNorm, RoPE (NORM adjacent-pair for Llama/SmolLM2 & NEOX half-split for Qwen2),
 * Grouped-Query Attention with KV cache, optional Q/K/V biases, SwiGLU FFN, and tied embeddings.
 */
public final class LlamaTransformer implements Closeable {
    public interface TokenListener {
        void onText(String decodedSoFar);
    }

    public static final class GenerationResult {
        public final String text;
        public final String modelName;
        public final String architecture;
        public final int promptTokens;
        public final int generatedTokens;
        public final long durationMs;

        GenerationResult(
                String text,
                String modelName,
                String architecture,
                int promptTokens,
                int generatedTokens,
                long durationMs) {
            this.text = text;
            this.modelName = modelName;
            this.architecture = architecture;
            this.promptTokens = promptTokens;
            this.generatedTokens = generatedTokens;
            this.durationMs = durationMs;
        }
    }

    private static final class LayerWeights {
        final float[] attnNorm;
        final GgufFile.TensorInfo wq;
        final GgufFile.TensorInfo wk;
        final GgufFile.TensorInfo wv;
        final GgufFile.TensorInfo wo;
        final float[] bq;
        final float[] bk;
        final float[] bv;
        final float[] ffnNorm;
        final GgufFile.TensorInfo wGate;
        final GgufFile.TensorInfo wUp;
        final GgufFile.TensorInfo wDown;

        LayerWeights(GgufFile gguf, int layer) throws IOException {
            String p = "blk." + layer + ".";
            this.attnNorm = QuantOps.readTensorF32(gguf.requireTensor(p + "attn_norm.weight"));
            this.wq = gguf.requireTensor(p + "attn_q.weight");
            this.wk = gguf.requireTensor(p + "attn_k.weight");
            this.wv = gguf.requireTensor(p + "attn_v.weight");
            this.wo = gguf.requireTensor(p + "attn_output.weight");
            GgufFile.TensorInfo bqT = gguf.tensor(p + "attn_q.bias");
            GgufFile.TensorInfo bkT = gguf.tensor(p + "attn_k.bias");
            GgufFile.TensorInfo bvT = gguf.tensor(p + "attn_v.bias");
            this.bq = bqT != null ? QuantOps.readTensorF32(bqT) : null;
            this.bk = bkT != null ? QuantOps.readTensorF32(bkT) : null;
            this.bv = bvT != null ? QuantOps.readTensorF32(bvT) : null;
            this.ffnNorm = QuantOps.readTensorF32(gguf.requireTensor(p + "ffn_norm.weight"));
            this.wGate = gguf.requireTensor(p + "ffn_gate.weight");
            this.wUp = gguf.requireTensor(p + "ffn_up.weight");
            this.wDown = gguf.requireTensor(p + "ffn_down.weight");
        }
    }

    private final GgufFile gguf;
    private final BpeTokenizer tokenizer;
    private final String architecture;
    private final String modelName;
    private final boolean neoxRope;

    private final int dim;
    private final int hiddenDim;
    private final int nLayers;
    private final int nHeads;
    private final int nKvHeads;
    private final int headDim;
    private final int kvDim;
    private final int vocabSize;
    private final int maxSeqLen;
    private final float rmsEps;
    private final float ropeFreqBase;

    private final GgufFile.TensorInfo tokenEmbd;
    private final GgufFile.TensorInfo outputWeight;
    private final float[] outputNorm;
    private final LayerWeights[] layers;

    // Reusable activation buffers (single-session synchronized)
    private final float[] x;
    private final float[] xb;
    private final float[] xb2;
    private final float[] hb;
    private final float[] hb2;
    private final float[] q;
    private final float[] k;
    private final float[] v;
    private final float[] att;
    private final float[] logits;
    private final float[][] keyCache;
    private final float[][] valCache;
    private final float[] ropeInvFreq;

    private final ExecutorService pool;
    private final int workerCount;

    public LlamaTransformer(File ggufFile, int maxContextCap) throws IOException {
        this.gguf = GgufFile.open(ggufFile);
        try {
            this.architecture = gguf.getString("general.architecture", "llama");
            if (!"llama".equals(architecture) && !"qwen2".equals(architecture)) {
                throw new IOException("Unsupported GGUF architecture: " + architecture);
            }
            this.neoxRope = "qwen2".equals(architecture);
            this.modelName = gguf.getString("general.name", ggufFile.getName());
            this.tokenizer = new BpeTokenizer(gguf);

            String a = this.architecture;
            this.dim = gguf.getInt(a + ".embedding_length", 0);
            this.hiddenDim = gguf.getInt(a + ".feed_forward_length", 0);
            this.nLayers = gguf.getInt(a + ".block_count", 0);
            this.nHeads = gguf.getInt(a + ".attention.head_count", 0);
            this.nKvHeads = gguf.getInt(a + ".attention.head_count_kv", nHeads);
            this.rmsEps = gguf.getFloat(a + ".attention.layer_norm_rms_epsilon", 1e-5f);
            this.ropeFreqBase = gguf.getFloat(a + ".rope.freq_base", 10000.0f);
            int modelCtx = gguf.getInt(a + ".context_length", 2048);
            this.maxSeqLen = Math.min(Math.max(128, maxContextCap), Math.max(128, modelCtx));

            if (dim <= 0 || hiddenDim <= 0 || nLayers <= 0 || nHeads <= 0 || nKvHeads <= 0) {
                throw new IOException("Invalid GGUF transformer hyperparameters.");
            }
            this.headDim = dim / nHeads;
            this.kvDim = headDim * nKvHeads;

            this.tokenEmbd = gguf.requireTensor("token_embd.weight");
            GgufFile.TensorInfo lmHead = gguf.tensor("output.weight");
            this.outputWeight = lmHead != null ? lmHead : tokenEmbd;
            this.vocabSize = outputWeight.rows();
            this.outputNorm = QuantOps.readTensorF32(gguf.requireTensor("output_norm.weight"));

            this.layers = new LayerWeights[nLayers];
            for (int l = 0; l < nLayers; l++) {
                this.layers[l] = new LayerWeights(gguf, l);
            }

            this.x = new float[dim];
            this.xb = new float[dim];
            this.xb2 = new float[dim];
            this.hb = new float[hiddenDim];
            this.hb2 = new float[hiddenDim];
            this.q = new float[dim];
            this.k = new float[kvDim];
            this.v = new float[kvDim];
            this.att = new float[maxSeqLen];
            this.logits = new float[vocabSize];
            this.keyCache = new float[nLayers][maxSeqLen * kvDim];
            this.valCache = new float[nLayers][maxSeqLen * kvDim];

            this.ropeInvFreq = new float[headDim / 2];
            for (int i = 0; i < ropeInvFreq.length; i++) {
                ropeInvFreq[i] = (float) (1.0 / Math.pow(ropeFreqBase, (2.0 * i) / headDim));
            }

            this.workerCount = Math.max(1, Math.min(4, Runtime.getRuntime().availableProcessors()));
            this.pool =
                    workerCount > 1
                            ? Executors.newFixedThreadPool(
                                    workerCount - 1,
                                    r -> {
                                        Thread t = new Thread(r, "astra-llm-worker");
                                        t.setDaemon(true);
                                        return t;
                                    })
                            : null;
        } catch (IOException | RuntimeException err) {
            this.gguf.close();
            throw err;
        }
    }

    public String modelName() {
        return modelName;
    }

    public String architecture() {
        return architecture;
    }

    public synchronized GenerationResult generate(
            String prompt,
            int maxNewTokens,
            float temperature,
            float topP,
            TokenListener listener) {
        long startNs = System.nanoTime();
        int[] promptIds = tokenizer.encode(prompt, false);
        int promptCount = Math.min(promptIds.length, maxSeqLen - 8);
        if (promptCount <= 0) {
            return new GenerationResult("", modelName, architecture, 0, 0, 0);
        }

        // Prefill prompt tokens (only compute lm_head logits on the final prompt token)
        int pos = 0;
        for (int i = 0; i < promptCount; i++) {
            boolean needLogits = (i == promptCount - 1);
            forward(promptIds[i], pos, needLogits);
            pos++;
        }

        int cap = Math.min(Math.max(1, maxNewTokens), maxSeqLen - pos);
        int[] generated = new int[cap];
        int genCount = 0;
        Random rng = new Random(0xA574A11L ^ System.nanoTime());

        for (int step = 0; step < cap; step++) {
            applyRepetitionPenalty(logits, generated, genCount, 1.12f);
            int nextToken = sample(logits, temperature, topP, rng);
            if (tokenizer.isStopToken(nextToken)) {
                break;
            }
            generated[genCount++] = nextToken;
            if (listener != null) {
                listener.onText(tokenizer.decodeTokens(Arrays.copyOf(generated, genCount)).trim());
            }
            if (pos >= maxSeqLen - 1 || step == cap - 1) {
                break;
            }
            forward(nextToken, pos, true);
            pos++;
        }

        String text = tokenizer.decodeTokens(Arrays.copyOf(generated, genCount)).trim();
        long durationMs = Math.max(1L, (System.nanoTime() - startNs) / 1_000_000L);
        return new GenerationResult(
                text, modelName, architecture, promptCount, genCount, durationMs);
    }

    private void forward(int token, int pos, boolean computeLogits) {
        QuantOps.dequantizeRow(tokenEmbd, token, x);
        final int kvMul = nHeads / nKvHeads;
        final float invSqrtHead = (float) (1.0 / Math.sqrt(headDim));

        for (int l = 0; l < nLayers; l++) {
            LayerWeights lw = layers[l];
            rmsnorm(xb, x, lw.attnNorm, dim, rmsEps);

            QuantOps.matmul(q, lw.wq, xb, pool, workerCount);
            QuantOps.matmul(k, lw.wk, xb, pool, workerCount);
            QuantOps.matmul(v, lw.wv, xb, pool, workerCount);
            if (lw.bq != null) addInPlace(q, lw.bq, dim);
            if (lw.bk != null) addInPlace(k, lw.bk, kvDim);
            if (lw.bv != null) addInPlace(v, lw.bv, kvDim);

            applyRope(q, nHeads, pos);
            applyRope(k, nKvHeads, pos);

            int cacheOff = pos * kvDim;
            System.arraycopy(k, 0, keyCache[l], cacheOff, kvDim);
            System.arraycopy(v, 0, valCache[l], cacheOff, kvDim);

            float[] kc = keyCache[l];
            float[] vc = valCache[l];
            for (int h = 0; h < nHeads; h++) {
                int qOff = h * headDim;
                int kvHeadOff = (h / kvMul) * headDim;
                float maxScore = Float.NEGATIVE_INFINITY;
                for (int t = 0; t <= pos; t++) {
                    int kOff = t * kvDim + kvHeadOff;
                    float score = 0f;
                    for (int i = 0; i < headDim; i++) {
                        score += q[qOff + i] * kc[kOff + i];
                    }
                    score *= invSqrtHead;
                    att[t] = score;
                    if (score > maxScore) maxScore = score;
                }
                float sumExp = 0f;
                for (int t = 0; t <= pos; t++) {
                    float e = (float) Math.exp(att[t] - maxScore);
                    att[t] = e;
                    sumExp += e;
                }
                float invSum = 1.0f / sumExp;
                for (int i = 0; i < headDim; i++) xb[qOff + i] = 0f;
                for (int t = 0; t <= pos; t++) {
                    float a = att[t] * invSum;
                    int vOff = t * kvDim + kvHeadOff;
                    for (int i = 0; i < headDim; i++) {
                        xb[qOff + i] += a * vc[vOff + i];
                    }
                }
            }

            QuantOps.matmul(xb2, lw.wo, xb, pool, workerCount);
            addInPlace(x, xb2, dim);

            rmsnorm(xb, x, lw.ffnNorm, dim, rmsEps);
            QuantOps.matmul(hb, lw.wGate, xb, pool, workerCount);
            QuantOps.matmul(hb2, lw.wUp, xb, pool, workerCount);
            for (int i = 0; i < hiddenDim; i++) {
                float val = hb[i];
                float silu = val / (1.0f + (float) Math.exp(-val));
                hb[i] = silu * hb2[i];
            }
            QuantOps.matmul(xb, lw.wDown, hb, pool, workerCount);
            addInPlace(x, xb, dim);
        }

        if (computeLogits) {
            rmsnorm(xb, x, outputNorm, dim, rmsEps);
            QuantOps.matmul(logits, outputWeight, xb, pool, workerCount);
        }
    }

    private void applyRope(float[] vec, int heads, int pos) {
        int half = headDim / 2;
        if (neoxRope) {
            for (int h = 0; h < heads; h++) {
                int base = h * headDim;
                for (int i = 0; i < half; i++) {
                    float angle = pos * ropeInvFreq[i];
                    float cos = (float) Math.cos(angle);
                    float sin = (float) Math.sin(angle);
                    float v0 = vec[base + i];
                    float v1 = vec[base + i + half];
                    vec[base + i] = v0 * cos - v1 * sin;
                    vec[base + i + half] = v0 * sin + v1 * cos;
                }
            }
        } else {
            for (int h = 0; h < heads; h++) {
                int base = h * headDim;
                for (int i = 0; i < half; i++) {
                    float angle = pos * ropeInvFreq[i];
                    float cos = (float) Math.cos(angle);
                    float sin = (float) Math.sin(angle);
                    int idx = base + (i << 1);
                    float v0 = vec[idx];
                    float v1 = vec[idx + 1];
                    vec[idx] = v0 * cos - v1 * sin;
                    vec[idx + 1] = v0 * sin + v1 * cos;
                }
            }
        }
    }

    private static void rmsnorm(float[] out, float[] in, float[] weight, int size, float eps) {
        float ss = 0f;
        for (int i = 0; i < size; i++) {
            ss += in[i] * in[i];
        }
        float scale = (float) (1.0 / Math.sqrt(ss / size + eps));
        for (int i = 0; i < size; i++) {
            out[i] = weight[i] * (scale * in[i]);
        }
    }

    private static void addInPlace(float[] dst, float[] src, int size) {
        for (int i = 0; i < size; i++) {
            dst[i] += src[i];
        }
    }

    private static void applyRepetitionPenalty(
            float[] logits, int[] recent, int count, float penalty) {
        if (penalty <= 1.0f || count <= 0) return;
        for (int i = 0; i < count; i++) {
            int tok = recent[i];
            if (tok < 0 || tok >= logits.length) continue;
            if (logits[tok] > 0f) logits[tok] /= penalty;
            else logits[tok] *= penalty;
        }
    }

    private static int sample(float[] logits, float temperature, float topP, Random rng) {
        int n = logits.length;
        if (temperature <= 0.01f) {
            int best = 0;
            float bestVal = logits[0];
            for (int i = 1; i < n; i++) {
                if (logits[i] > bestVal) {
                    bestVal = logits[i];
                    best = i;
                }
            }
            return best;
        }
        // Top-K (40) + Top-P nucleus sampling
        final int k = Math.min(40, n);
        int[] topIdx = new int[k];
        float[] topVal = new float[k];
        Arrays.fill(topVal, Float.NEGATIVE_INFINITY);
        for (int i = 0; i < n; i++) {
            float v = logits[i];
            if (v > topVal[k - 1]) {
                int pos = k - 1;
                while (pos > 0 && v > topVal[pos - 1]) {
                    topVal[pos] = topVal[pos - 1];
                    topIdx[pos] = topIdx[pos - 1];
                    pos--;
                }
                topVal[pos] = v;
                topIdx[pos] = i;
            }
        }
        float max = topVal[0];
        float sum = 0f;
        for (int i = 0; i < k; i++) {
            float p = (float) Math.exp((topVal[i] - max) / temperature);
            topVal[i] = p;
            sum += p;
        }
        float cum = 0f;
        int cutoff = k;
        float limit = Math.max(0.05f, Math.min(1.0f, topP)) * sum;
        for (int i = 0; i < k; i++) {
            cum += topVal[i];
            if (cum >= limit) {
                cutoff = i + 1;
                break;
            }
        }
        float r = rng.nextFloat() * cum;
        float acc = 0f;
        for (int i = 0; i < cutoff; i++) {
            acc += topVal[i];
            if (r <= acc) return topIdx[i];
        }
        return topIdx[0];
    }

    @Override
    public void close() throws IOException {
        if (pool != null) pool.shutdownNow();
        gguf.close();
    }
}
