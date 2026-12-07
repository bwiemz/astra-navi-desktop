package app.astranavi.station.llm;

import java.nio.ByteBuffer;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;

/**
 * GGML quantized dot-product, row dequantization, and multi-threaded matrix-vector kernels
 * supporting F32, F16, Q4_0, Q5_0, Q8_0, Q4_K, Q5_K, and Q6_K directly over memory-mapped GGUF data.
 */
final class QuantOps {
    private static final float[] FP16_TABLE = buildFp16Table();

    private QuantOps() {}

    private static float[] buildFp16Table() {
        float[] table = new float[65536];
        for (int h = 0; h < 65536; h++) {
            table[h] = decodeHalf(h);
        }
        return table;
    }

    private static float decodeHalf(int h) {
        int s = (h >>> 15) & 1;
        int e = (h >>> 10) & 0x1F;
        int f = h & 0x3FF;
        if (e == 0) {
            if (f == 0) return s == 0 ? 0.0f : -0.0f;
            float val = (float) (f * Math.pow(2.0, -24));
            return s == 0 ? val : -val;
        }
        if (e == 31) {
            if (f == 0) return s == 0 ? Float.POSITIVE_INFINITY : Float.NEGATIVE_INFINITY;
            return Float.NaN;
        }
        int bits = (s << 31) | ((e + 112) << 23) | (f << 13);
        return Float.intBitsToFloat(bits);
    }

    static float fp16(ByteBuffer buf, int offset) {
        return FP16_TABLE[buf.getShort(offset) & 0xFFFF];
    }

    static float[] readTensorF32(GgufFile.TensorInfo info) {
        int n = info.cols() * info.rows();
        float[] out = new float[n];
        if (info.type == GgufFile.GGML_TYPE_F32) {
            int base = (int) info.absoluteOffset;
            for (int i = 0; i < n; i++) {
                out[i] = info.data.getFloat(base + (i << 2));
            }
            return out;
        }
        if (info.type == GgufFile.GGML_TYPE_F16) {
            int base = (int) info.absoluteOffset;
            for (int i = 0; i < n; i++) {
                out[i] = fp16(info.data, base + (i << 1));
            }
            return out;
        }
        float[] rowBuf = new float[info.cols()];
        for (int r = 0; r < info.rows(); r++) {
            dequantizeRow(info, r, rowBuf);
            System.arraycopy(rowBuf, 0, out, r * info.cols(), info.cols());
        }
        return out;
    }

    static void dequantizeRow(GgufFile.TensorInfo info, int row, float[] out) {
        int cols = info.cols();
        int rowOffset = (int) (info.absoluteOffset + row * info.rowStrideBytes());
        ByteBuffer buf = info.data;
        switch (info.type) {
            case GgufFile.GGML_TYPE_F32:
                for (int i = 0; i < cols; i++) out[i] = buf.getFloat(rowOffset + (i << 2));
                return;
            case GgufFile.GGML_TYPE_F16:
                for (int i = 0; i < cols; i++) out[i] = fp16(buf, rowOffset + (i << 1));
                return;
            case GgufFile.GGML_TYPE_Q4_0:
                dequantQ4_0(buf, rowOffset, cols, out);
                return;
            case GgufFile.GGML_TYPE_Q5_0:
                dequantQ5_0(buf, rowOffset, cols, out);
                return;
            case GgufFile.GGML_TYPE_Q8_0:
                dequantQ8_0(buf, rowOffset, cols, out);
                return;
            case GgufFile.GGML_TYPE_Q4_K:
                dequantQ4_K(buf, rowOffset, cols, out);
                return;
            case GgufFile.GGML_TYPE_Q5_K:
                dequantQ5_K(buf, rowOffset, cols, out);
                return;
            case GgufFile.GGML_TYPE_Q6_K:
                dequantQ6_K(buf, rowOffset, cols, out);
                return;
            default:
                throw new IllegalArgumentException("Unsupported GGML type: " + info.type);
        }
    }

    static void matmul(
            float[] out,
            GgufFile.TensorInfo w,
            float[] x,
            ExecutorService pool,
            int workers) {
        final int rows = w.rows();
        final int cols = w.cols();
        final int stride = (int) w.rowStrideBytes();
        final int baseOffset = (int) w.absoluteOffset;
        final ByteBuffer buf = w.data;
        final int type = w.type;

        if (pool == null || workers <= 1 || rows < 64) {
            matmulSlice(out, buf, type, baseOffset, stride, cols, x, 0, rows);
            return;
        }
        final int chunk = (rows + workers - 1) / workers;
        final int active = Math.min(workers, (rows + chunk - 1) / chunk);
        final CountDownLatch latch = new CountDownLatch(active - 1);
        for (int t = 1; t < active; t++) {
            final int start = t * chunk;
            final int end = Math.min(rows, start + chunk);
            pool.execute(
                    () -> {
                        try {
                            matmulSlice(out, buf, type, baseOffset, stride, cols, x, start, end);
                        } finally {
                            latch.countDown();
                        }
                    });
        }
        matmulSlice(out, buf, type, baseOffset, stride, cols, x, 0, Math.min(rows, chunk));
        try {
            latch.await();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    private static void matmulSlice(
            float[] out,
            ByteBuffer buf,
            int type,
            int baseOffset,
            int stride,
            int cols,
            float[] x,
            int startRow,
            int endRow) {
        for (int r = startRow; r < endRow; r++) {
            int off = baseOffset + r * stride;
            switch (type) {
                case GgufFile.GGML_TYPE_F32:
                    out[r] = dotF32(buf, off, cols, x);
                    break;
                case GgufFile.GGML_TYPE_F16:
                    out[r] = dotF16(buf, off, cols, x);
                    break;
                case GgufFile.GGML_TYPE_Q4_0:
                    out[r] = dotQ4_0(buf, off, cols, x);
                    break;
                case GgufFile.GGML_TYPE_Q5_0:
                    out[r] = dotQ5_0(buf, off, cols, x);
                    break;
                case GgufFile.GGML_TYPE_Q8_0:
                    out[r] = dotQ8_0(buf, off, cols, x);
                    break;
                case GgufFile.GGML_TYPE_Q4_K:
                    out[r] = dotQ4_K(buf, off, cols, x);
                    break;
                case GgufFile.GGML_TYPE_Q5_K:
                    out[r] = dotQ5_K(buf, off, cols, x);
                    break;
                case GgufFile.GGML_TYPE_Q6_K:
                    out[r] = dotQ6_K(buf, off, cols, x);
                    break;
                default:
                    throw new IllegalArgumentException("Unsupported GGML type: " + type);
            }
        }
    }

    private static float dotF32(ByteBuffer buf, int off, int cols, float[] x) {
        float sum = 0f;
        for (int i = 0; i < cols; i++) {
            sum += buf.getFloat(off + (i << 2)) * x[i];
        }
        return sum;
    }

    private static float dotF16(ByteBuffer buf, int off, int cols, float[] x) {
        float sum = 0f;
        for (int i = 0; i < cols; i++) {
            sum += FP16_TABLE[buf.getShort(off + (i << 1)) & 0xFFFF] * x[i];
        }
        return sum;
    }

    private static float dotQ4_0(ByteBuffer buf, int off, int cols, float[] x) {
        float sum = 0f;
        int blocks = cols >>> 5;
        int p = off;
        for (int b = 0; b < blocks; b++) {
            float d = FP16_TABLE[buf.getShort(p) & 0xFFFF];
            int qsOff = p + 2;
            int xBase = b << 5;
            float blockSum = 0f;
            for (int j = 0; j < 16; j++) {
                int v = buf.get(qsOff + j) & 0xFF;
                blockSum += ((v & 0x0F) - 8) * x[xBase + j];
                blockSum += ((v >>> 4) - 8) * x[xBase + j + 16];
            }
            sum += blockSum * d;
            p += 18;
        }
        return sum;
    }

    private static float dotQ5_0(ByteBuffer buf, int off, int cols, float[] x) {
        float sum = 0f;
        int blocks = cols >>> 5;
        int p = off;
        for (int b = 0; b < blocks; b++) {
            float d = FP16_TABLE[buf.getShort(p) & 0xFFFF];
            int qh = buf.getInt(p + 2);
            int qsOff = p + 6;
            int xBase = b << 5;
            float blockSum = 0f;
            for (int j = 0; j < 16; j++) {
                int v = buf.get(qsOff + j) & 0xFF;
                int xh0 = ((qh >>> j) & 1) << 4;
                int xh1 = ((qh >>> (j + 16)) & 1) << 4;
                blockSum += (((v & 0x0F) | xh0) - 16) * x[xBase + j];
                blockSum += (((v >>> 4) | xh1) - 16) * x[xBase + j + 16];
            }
            sum += blockSum * d;
            p += 22;
        }
        return sum;
    }

    private static float dotQ8_0(ByteBuffer buf, int off, int cols, float[] x) {
        float sum = 0f;
        int blocks = cols >>> 5;
        int p = off;
        for (int b = 0; b < blocks; b++) {
            float d = FP16_TABLE[buf.getShort(p) & 0xFFFF];
            int qsOff = p + 2;
            int xBase = b << 5;
            float blockSum = 0f;
            for (int j = 0; j < 32; j++) {
                blockSum += buf.get(qsOff + j) * x[xBase + j];
            }
            sum += blockSum * d;
            p += 34;
        }
        return sum;
    }

    private static float dotQ4_K(ByteBuffer buf, int off, int cols, float[] x) {
        float sum = 0f;
        int blocks = cols >>> 8;
        int p = off;
        for (int b = 0; b < blocks; b++) {
            float d = FP16_TABLE[buf.getShort(p) & 0xFFFF];
            float dmin = FP16_TABLE[buf.getShort(p + 2) & 0xFFFF];
            int scOff = p + 4;
            int qsBase = p + 16;
            int xBase = b << 8;

            for (int g = 0; g < 4; g++) {
                int is0 = g << 1;
                int is1 = is0 + 1;
                int sc0 = getScaleK4(buf, scOff, is0);
                int m0 = getMinK4(buf, scOff, is0);
                int sc1 = getScaleK4(buf, scOff, is1);
                int m1 = getMinK4(buf, scOff, is1);

                float d1 = d * sc0;
                float min1 = dmin * m0;
                float d2 = d * sc1;
                float min2 = dmin * m1;

                int qOff = qsBase + (g << 5);
                int xOff = xBase + (g << 6);
                float qSum1 = 0f;
                float xSum1 = 0f;
                float qSum2 = 0f;
                float xSum2 = 0f;
                for (int l = 0; l < 32; l++) {
                    int q = buf.get(qOff + l) & 0xFF;
                    float xv1 = x[xOff + l];
                    float xv2 = x[xOff + 32 + l];
                    qSum1 += (q & 0x0F) * xv1;
                    xSum1 += xv1;
                    qSum2 += (q >>> 4) * xv2;
                    xSum2 += xv2;
                }
                sum += d1 * qSum1 - min1 * xSum1 + d2 * qSum2 - min2 * xSum2;
            }
            p += 144;
        }
        return sum;
    }

    private static float dotQ5_K(ByteBuffer buf, int off, int cols, float[] x) {
        float sum = 0f;
        int blocks = cols >>> 8;
        int p = off;
        for (int b = 0; b < blocks; b++) {
            float d = FP16_TABLE[buf.getShort(p) & 0xFFFF];
            float dmin = FP16_TABLE[buf.getShort(p + 2) & 0xFFFF];
            int scOff = p + 4;
            int qhOff = p + 16;
            int qsBase = p + 48;
            int xBase = b << 8;
            int u1 = 1;
            int u2 = 2;

            for (int g = 0; g < 4; g++) {
                int is0 = g << 1;
                int is1 = is0 + 1;
                float d1 = d * getScaleK4(buf, scOff, is0);
                float min1 = dmin * getMinK4(buf, scOff, is0);
                float d2 = d * getScaleK4(buf, scOff, is1);
                float min2 = dmin * getMinK4(buf, scOff, is1);

                int qOff = qsBase + (g << 5);
                int xOff = xBase + (g << 6);
                float qSum1 = 0f;
                float xSum1 = 0f;
                float qSum2 = 0f;
                float xSum2 = 0f;
                for (int l = 0; l < 32; l++) {
                    int q = buf.get(qOff + l) & 0xFF;
                    int h = buf.get(qhOff + l) & 0xFF;
                    float xv1 = x[xOff + l];
                    float xv2 = x[xOff + 32 + l];
                    qSum1 += ((q & 0x0F) + ((h & u1) != 0 ? 16 : 0)) * xv1;
                    xSum1 += xv1;
                    qSum2 += ((q >>> 4) + ((h & u2) != 0 ? 16 : 0)) * xv2;
                    xSum2 += xv2;
                }
                sum += d1 * qSum1 - min1 * xSum1 + d2 * qSum2 - min2 * xSum2;
                u1 <<= 2;
                u2 <<= 2;
            }
            p += 176;
        }
        return sum;
    }

    private static float dotQ6_K(ByteBuffer buf, int off, int cols, float[] x) {
        float sum = 0f;
        int blocks = cols >>> 8;
        int p = off;
        for (int b = 0; b < blocks; b++) {
            int qlBase = p;
            int qhBase = p + 128;
            int scBase = p + 192;
            float d = FP16_TABLE[buf.getShort(p + 208) & 0xFFFF];
            int xBase = b << 8;
            float blockSum = 0f;

            for (int half = 0; half < 2; half++) {
                int qlOff = qlBase + (half << 6);
                int qhOff = qhBase + (half << 5);
                int scOff = scBase + (half << 3);
                int xOff = xBase + (half << 7);
                for (int l = 0; l < 32; l++) {
                    int is = l >>> 4;
                    int ql0 = buf.get(qlOff + l) & 0xFF;
                    int ql32 = buf.get(qlOff + l + 32) & 0xFF;
                    int qh0 = buf.get(qhOff + l) & 0xFF;
                    int q1 = ((ql0 & 0x0F) | (((qh0 >>> 0) & 3) << 4)) - 32;
                    int q2 = ((ql32 & 0x0F) | (((qh0 >>> 2) & 3) << 4)) - 32;
                    int q3 = ((ql0 >>> 4) | (((qh0 >>> 4) & 3) << 4)) - 32;
                    int q4 = ((ql32 >>> 4) | (((qh0 >>> 6) & 3) << 4)) - 32;
                    blockSum += buf.get(scOff + is) * q1 * x[xOff + l];
                    blockSum += buf.get(scOff + is + 2) * q2 * x[xOff + l + 32];
                    blockSum += buf.get(scOff + is + 4) * q3 * x[xOff + l + 64];
                    blockSum += buf.get(scOff + is + 6) * q4 * x[xOff + l + 96];
                }
            }
            sum += d * blockSum;
            p += 210;
        }
        return sum;
    }

    private static int getScaleK4(ByteBuffer buf, int scOff, int j) {
        if (j < 4) {
            return buf.get(scOff + j) & 63;
        }
        return (buf.get(scOff + j + 4) & 0x0F) | (((buf.get(scOff + j - 4) & 0xFF) & 0xC0) >>> 2);
    }

    private static int getMinK4(ByteBuffer buf, int scOff, int j) {
        if (j < 4) {
            return buf.get(scOff + j + 4) & 63;
        }
        return ((buf.get(scOff + j + 4) & 0xFF) >>> 4)
                | (((buf.get(scOff + j) & 0xFF) & 0xC0) >>> 2);
    }

    private static void dequantQ4_0(ByteBuffer buf, int off, int cols, float[] out) {
        int blocks = cols >>> 5;
        int p = off;
        for (int b = 0; b < blocks; b++) {
            float d = FP16_TABLE[buf.getShort(p) & 0xFFFF];
            int qsOff = p + 2;
            int outBase = b << 5;
            for (int j = 0; j < 16; j++) {
                int v = buf.get(qsOff + j) & 0xFF;
                out[outBase + j] = ((v & 0x0F) - 8) * d;
                out[outBase + j + 16] = ((v >>> 4) - 8) * d;
            }
            p += 18;
        }
    }

    private static void dequantQ5_0(ByteBuffer buf, int off, int cols, float[] out) {
        int blocks = cols >>> 5;
        int p = off;
        for (int b = 0; b < blocks; b++) {
            float d = FP16_TABLE[buf.getShort(p) & 0xFFFF];
            int qh = buf.getInt(p + 2);
            int qsOff = p + 6;
            int outBase = b << 5;
            for (int j = 0; j < 16; j++) {
                int v = buf.get(qsOff + j) & 0xFF;
                int xh0 = ((qh >>> j) & 1) << 4;
                int xh1 = ((qh >>> (j + 16)) & 1) << 4;
                out[outBase + j] = (((v & 0x0F) | xh0) - 16) * d;
                out[outBase + j + 16] = (((v >>> 4) | xh1) - 16) * d;
            }
            p += 22;
        }
    }

    private static void dequantQ8_0(ByteBuffer buf, int off, int cols, float[] out) {
        int blocks = cols >>> 5;
        int p = off;
        for (int b = 0; b < blocks; b++) {
            float d = FP16_TABLE[buf.getShort(p) & 0xFFFF];
            int qsOff = p + 2;
            int outBase = b << 5;
            for (int j = 0; j < 32; j++) {
                out[outBase + j] = buf.get(qsOff + j) * d;
            }
            p += 34;
        }
    }

    private static void dequantQ4_K(ByteBuffer buf, int off, int cols, float[] out) {
        int blocks = cols >>> 8;
        int p = off;
        for (int b = 0; b < blocks; b++) {
            float d = FP16_TABLE[buf.getShort(p) & 0xFFFF];
            float dmin = FP16_TABLE[buf.getShort(p + 2) & 0xFFFF];
            int scOff = p + 4;
            int qsBase = p + 16;
            int outBase = b << 8;
            for (int g = 0; g < 4; g++) {
                int is0 = g << 1;
                float d1 = d * getScaleK4(buf, scOff, is0);
                float min1 = dmin * getMinK4(buf, scOff, is0);
                float d2 = d * getScaleK4(buf, scOff, is0 + 1);
                float min2 = dmin * getMinK4(buf, scOff, is0 + 1);
                int qOff = qsBase + (g << 5);
                int oOff = outBase + (g << 6);
                for (int l = 0; l < 32; l++) {
                    int q = buf.get(qOff + l) & 0xFF;
                    out[oOff + l] = d1 * (q & 0x0F) - min1;
                    out[oOff + 32 + l] = d2 * (q >>> 4) - min2;
                }
            }
            p += 144;
        }
    }

    private static void dequantQ5_K(ByteBuffer buf, int off, int cols, float[] out) {
        int blocks = cols >>> 8;
        int p = off;
        for (int b = 0; b < blocks; b++) {
            float d = FP16_TABLE[buf.getShort(p) & 0xFFFF];
            float dmin = FP16_TABLE[buf.getShort(p + 2) & 0xFFFF];
            int scOff = p + 4;
            int qhOff = p + 16;
            int qsBase = p + 48;
            int outBase = b << 8;
            int u1 = 1;
            int u2 = 2;
            for (int g = 0; g < 4; g++) {
                int is0 = g << 1;
                float d1 = d * getScaleK4(buf, scOff, is0);
                float min1 = dmin * getMinK4(buf, scOff, is0);
                float d2 = d * getScaleK4(buf, scOff, is0 + 1);
                float min2 = dmin * getMinK4(buf, scOff, is0 + 1);
                int qOff = qsBase + (g << 5);
                int oOff = outBase + (g << 6);
                for (int l = 0; l < 32; l++) {
                    int q = buf.get(qOff + l) & 0xFF;
                    int h = buf.get(qhOff + l) & 0xFF;
                    out[oOff + l] = d1 * ((q & 0x0F) + ((h & u1) != 0 ? 16 : 0)) - min1;
                    out[oOff + 32 + l] = d2 * ((q >>> 4) + ((h & u2) != 0 ? 16 : 0)) - min2;
                }
                u1 <<= 2;
                u2 <<= 2;
            }
            p += 176;
        }
    }

    private static void dequantQ6_K(ByteBuffer buf, int off, int cols, float[] out) {
        int blocks = cols >>> 8;
        int p = off;
        for (int b = 0; b < blocks; b++) {
            int qlBase = p;
            int qhBase = p + 128;
            int scBase = p + 192;
            float d = FP16_TABLE[buf.getShort(p + 208) & 0xFFFF];
            int outBase = b << 8;
            for (int half = 0; half < 2; half++) {
                int qlOff = qlBase + (half << 6);
                int qhOff = qhBase + (half << 5);
                int scOff = scBase + (half << 3);
                int oOff = outBase + (half << 7);
                for (int l = 0; l < 32; l++) {
                    int is = l >>> 4;
                    int ql0 = buf.get(qlOff + l) & 0xFF;
                    int ql32 = buf.get(qlOff + l + 32) & 0xFF;
                    int qh0 = buf.get(qhOff + l) & 0xFF;
                    int q1 = ((ql0 & 0x0F) | (((qh0 >>> 0) & 3) << 4)) - 32;
                    int q2 = ((ql32 & 0x0F) | (((qh0 >>> 2) & 3) << 4)) - 32;
                    int q3 = ((ql0 >>> 4) | (((qh0 >>> 4) & 3) << 4)) - 32;
                    int q4 = ((ql32 >>> 4) | (((qh0 >>> 6) & 3) << 4)) - 32;
                    out[oOff + l] = d * buf.get(scOff + is) * q1;
                    out[oOff + l + 32] = d * buf.get(scOff + is + 2) * q2;
                    out[oOff + l + 64] = d * buf.get(scOff + is + 4) * q3;
                    out[oOff + l + 96] = d * buf.get(scOff + is + 6) * q4;
                }
            }
            p += 210;
        }
    }
}
