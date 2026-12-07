package app.astranavi.station.llm;

import java.io.Closeable;
import java.io.File;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.MappedByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;

/**
 * Zero-copy memory-mapped GGUF v2/v3 reader for on-device quantized LLM inference.
 * Keeps weight matrices outside the Dalvik/ART Java heap via FileChannel.map(READ_ONLY).
 */
public final class GgufFile implements Closeable {
    private static final int GGUF_MAGIC = 0x46554747; // "GGUF" little-endian

    // GGUF metadata value types
    private static final int TYPE_UINT8 = 0;
    private static final int TYPE_INT8 = 1;
    private static final int TYPE_UINT16 = 2;
    private static final int TYPE_INT16 = 3;
    private static final int TYPE_UINT32 = 4;
    private static final int TYPE_INT32 = 5;
    private static final int TYPE_FLOAT32 = 6;
    private static final int TYPE_BOOL = 7;
    private static final int TYPE_STRING = 8;
    private static final int TYPE_ARRAY = 9;
    private static final int TYPE_UINT64 = 10;
    private static final int TYPE_INT64 = 11;
    private static final int TYPE_FLOAT64 = 12;

    // GGML tensor quantization types
    public static final int GGML_TYPE_F32 = 0;
    public static final int GGML_TYPE_F16 = 1;
    public static final int GGML_TYPE_Q4_0 = 2;
    public static final int GGML_TYPE_Q5_0 = 6;
    public static final int GGML_TYPE_Q8_0 = 8;
    public static final int GGML_TYPE_Q4_K = 12;
    public static final int GGML_TYPE_Q5_K = 13;
    public static final int GGML_TYPE_Q6_K = 14;

    public static final class TensorInfo {
        public final String name;
        public final int type;
        public final long[] dims;
        public final long absoluteOffset;
        public final long byteSize;
        public final ByteBuffer data;

        TensorInfo(
                String name,
                int type,
                long[] dims,
                long absoluteOffset,
                long byteSize,
                ByteBuffer data) {
            this.name = name;
            this.type = type;
            this.dims = dims;
            this.absoluteOffset = absoluteOffset;
            this.byteSize = byteSize;
            this.data = data;
        }

        public int cols() {
            return dims.length > 0 ? (int) dims[0] : 0;
        }

        public int rows() {
            return dims.length > 1 ? (int) dims[1] : 1;
        }

        public long rowStrideBytes() {
            return rowBytes(type, cols());
        }
    }

    private final RandomAccessFile raf;
    private final FileChannel channel;
    private final MappedByteBuffer mapped;
    private final Map<String, Object> metadata;
    private final Map<String, TensorInfo> tensors;
    private final int version;

    private GgufFile(
            RandomAccessFile raf,
            FileChannel channel,
            MappedByteBuffer mapped,
            int version,
            Map<String, Object> metadata,
            Map<String, TensorInfo> tensors) {
        this.raf = raf;
        this.channel = channel;
        this.mapped = mapped;
        this.version = version;
        this.metadata = Collections.unmodifiableMap(metadata);
        this.tensors = Collections.unmodifiableMap(tensors);
    }

    public static GgufFile open(File file) throws IOException {
        if (file == null || !file.isFile()) {
            throw new IOException("GGUF file not found: " + file);
        }
        long length = file.length();
        if (length < 24 || length > Integer.MAX_VALUE) {
            throw new IOException("Unsupported GGUF file size: " + length);
        }
        RandomAccessFile raf = new RandomAccessFile(file, "r");
        try {
            FileChannel channel = raf.getChannel();
            MappedByteBuffer mapped = channel.map(FileChannel.MapMode.READ_ONLY, 0, length);
            mapped.order(ByteOrder.LITTLE_ENDIAN);

            int[] cursor = {0};
            int magic = readInt(mapped, cursor);
            if (magic != GGUF_MAGIC) {
                throw new IOException("Invalid GGUF magic: 0x" + Integer.toHexString(magic));
            }
            int version = readInt(mapped, cursor);
            if (version < 2 || version > 3) {
                throw new IOException("Unsupported GGUF version: " + version);
            }
            long tensorCount = readLong(mapped, cursor);
            long kvCount = readLong(mapped, cursor);
            if (tensorCount < 0 || tensorCount > 100_000 || kvCount < 0 || kvCount > 100_000) {
                throw new IOException("Corrupt GGUF header counts.");
            }

            Map<String, Object> meta = new HashMap<>((int) Math.min(kvCount * 2, 4096));
            for (long i = 0; i < kvCount; i++) {
                String key = readString(mapped, cursor);
                int valueType = readInt(mapped, cursor);
                Object value = readValue(mapped, cursor, valueType);
                meta.put(key, value);
            }

            int alignment = 32;
            Object alignObj = meta.get("general.alignment");
            if (alignObj instanceof Number) {
                int parsed = ((Number) alignObj).intValue();
                if (parsed > 0 && (parsed & (parsed - 1)) == 0) alignment = parsed;
            }

            String[] names = new String[(int) tensorCount];
            int[] types = new int[(int) tensorCount];
            long[][] dimsList = new long[(int) tensorCount][];
            long[] relOffsets = new long[(int) tensorCount];

            for (int i = 0; i < tensorCount; i++) {
                names[i] = readString(mapped, cursor);
                int nDims = readInt(mapped, cursor);
                if (nDims < 1 || nDims > 4) {
                    throw new IOException("Unsupported tensor rank " + nDims + " for " + names[i]);
                }
                long[] dims = new long[nDims];
                for (int d = 0; d < nDims; d++) {
                    dims[d] = readLong(mapped, cursor);
                }
                dimsList[i] = dims;
                types[i] = readInt(mapped, cursor);
                relOffsets[i] = readLong(mapped, cursor);
            }

            long dataStart = alignUp(cursor[0], alignment);
            Map<String, TensorInfo> tensorMap = new HashMap<>((int) tensorCount * 2);
            for (int i = 0; i < tensorCount; i++) {
                long absOffset = dataStart + relOffsets[i];
                long elements = 1;
                for (long d : dimsList[i]) elements *= d;
                long size = tensorByteSize(types[i], elements);
                if (absOffset < 0 || absOffset + size > length) {
                    throw new IOException("Tensor out of bounds: " + names[i]);
                }
                tensorMap.put(
                        names[i],
                        new TensorInfo(names[i], types[i], dimsList[i], absOffset, size, mapped));
            }
            return new GgufFile(raf, channel, mapped, version, meta, tensorMap);
        } catch (IOException | RuntimeException err) {
            try {
                raf.close();
            } catch (IOException ignored) {
                // keep original exception
            }
            if (err instanceof IOException) throw (IOException) err;
            throw new IOException("Failed to parse GGUF: " + err.getMessage(), err);
        }
    }

    public int version() {
        return version;
    }

    public Map<String, Object> metadata() {
        return metadata;
    }

    public TensorInfo tensor(String name) {
        return tensors.get(name);
    }

    public TensorInfo requireTensor(String name) throws IOException {
        TensorInfo info = tensors.get(name);
        if (info == null) throw new IOException("Missing required GGUF tensor: " + name);
        return info;
    }

    public String getString(String key, String fallback) {
        Object val = metadata.get(key);
        return val instanceof String ? (String) val : fallback;
    }

    public int getInt(String key, int fallback) {
        Object val = metadata.get(key);
        return val instanceof Number ? ((Number) val).intValue() : fallback;
    }

    public float getFloat(String key, float fallback) {
        Object val = metadata.get(key);
        return val instanceof Number ? ((Number) val).floatValue() : fallback;
    }

    public String[] getStringArray(String key) {
        Object val = metadata.get(key);
        return val instanceof String[] ? (String[]) val : null;
    }

    public int[] getIntArray(String key) {
        Object val = metadata.get(key);
        return val instanceof int[] ? (int[]) val : null;
    }

    public float[] getFloatArray(String key) {
        Object val = metadata.get(key);
        return val instanceof float[] ? (float[]) val : null;
    }

    public static int blockSize(int ggmlType) {
        switch (ggmlType) {
            case GGML_TYPE_F32:
            case GGML_TYPE_F16:
                return 1;
            case GGML_TYPE_Q4_0:
            case GGML_TYPE_Q5_0:
            case GGML_TYPE_Q8_0:
                return 32;
            case GGML_TYPE_Q4_K:
            case GGML_TYPE_Q5_K:
            case GGML_TYPE_Q6_K:
                return 256;
            default:
                throw new IllegalArgumentException("Unsupported GGML quantization type: " + ggmlType);
        }
    }

    public static int typeSize(int ggmlType) {
        switch (ggmlType) {
            case GGML_TYPE_F32:
                return 4;
            case GGML_TYPE_F16:
                return 2;
            case GGML_TYPE_Q4_0:
                return 18;
            case GGML_TYPE_Q5_0:
                return 22;
            case GGML_TYPE_Q8_0:
                return 34;
            case GGML_TYPE_Q4_K:
                return 144;
            case GGML_TYPE_Q5_K:
                return 176;
            case GGML_TYPE_Q6_K:
                return 210;
            default:
                throw new IllegalArgumentException("Unsupported GGML quantization type: " + ggmlType);
        }
    }

    public static long rowBytes(int ggmlType, long cols) {
        int bs = blockSize(ggmlType);
        return (cols / bs) * (long) typeSize(ggmlType);
    }

    private static long tensorByteSize(int ggmlType, long elements) {
        int bs = blockSize(ggmlType);
        return (elements / bs) * (long) typeSize(ggmlType);
    }

    private static long alignUp(long value, int alignment) {
        long rem = value % alignment;
        return rem == 0 ? value : value + (alignment - rem);
    }

    private static int readInt(ByteBuffer buf, int[] cursor) {
        int v = buf.getInt(cursor[0]);
        cursor[0] += 4;
        return v;
    }

    private static long readLong(ByteBuffer buf, int[] cursor) {
        long v = buf.getLong(cursor[0]);
        cursor[0] += 8;
        return v;
    }

    private static String readString(ByteBuffer buf, int[] cursor) throws IOException {
        long lenLong = readLong(buf, cursor);
        if (lenLong < 0 || lenLong > 4_000_000) {
            throw new IOException("Invalid GGUF string length: " + lenLong);
        }
        int len = (int) lenLong;
        byte[] bytes = new byte[len];
        for (int i = 0; i < len; i++) {
            bytes[i] = buf.get(cursor[0] + i);
        }
        cursor[0] += len;
        return new String(bytes, StandardCharsets.UTF_8);
    }

    private static Object readValue(ByteBuffer buf, int[] cursor, int type) throws IOException {
        switch (type) {
            case TYPE_UINT8: {
                int v = buf.get(cursor[0]) & 0xFF;
                cursor[0] += 1;
                return Integer.valueOf(v);
            }
            case TYPE_INT8: {
                byte v = buf.get(cursor[0]);
                cursor[0] += 1;
                return Integer.valueOf(v);
            }
            case TYPE_UINT16: {
                int v = buf.getShort(cursor[0]) & 0xFFFF;
                cursor[0] += 2;
                return Integer.valueOf(v);
            }
            case TYPE_INT16: {
                short v = buf.getShort(cursor[0]);
                cursor[0] += 2;
                return Integer.valueOf(v);
            }
            case TYPE_UINT32:
            case TYPE_INT32:
                return Integer.valueOf(readInt(buf, cursor));
            case TYPE_FLOAT32: {
                float v = buf.getFloat(cursor[0]);
                cursor[0] += 4;
                return Float.valueOf(v);
            }
            case TYPE_BOOL: {
                boolean v = buf.get(cursor[0]) != 0;
                cursor[0] += 1;
                return Boolean.valueOf(v);
            }
            case TYPE_STRING:
                return readString(buf, cursor);
            case TYPE_UINT64:
            case TYPE_INT64:
                return Long.valueOf(readLong(buf, cursor));
            case TYPE_FLOAT64: {
                double v = buf.getDouble(cursor[0]);
                cursor[0] += 8;
                return Double.valueOf(v);
            }
            case TYPE_ARRAY:
                return readArray(buf, cursor);
            default:
                throw new IOException("Unsupported GGUF metadata type: " + type);
        }
    }

    private static Object readArray(ByteBuffer buf, int[] cursor) throws IOException {
        int elemType = readInt(buf, cursor);
        long countLong = readLong(buf, cursor);
        if (countLong < 0 || countLong > 2_000_000) {
            throw new IOException("Invalid GGUF array length: " + countLong);
        }
        int count = (int) countLong;
        switch (elemType) {
            case TYPE_STRING: {
                String[] out = new String[count];
                for (int i = 0; i < count; i++) out[i] = readString(buf, cursor);
                return out;
            }
            case TYPE_INT32:
            case TYPE_UINT32: {
                int[] out = new int[count];
                for (int i = 0; i < count; i++) out[i] = readInt(buf, cursor);
                return out;
            }
            case TYPE_FLOAT32: {
                float[] out = new float[count];
                for (int i = 0; i < count; i++) {
                    out[i] = buf.getFloat(cursor[0]);
                    cursor[0] += 4;
                }
                return out;
            }
            default: {
                Object[] out = new Object[count];
                for (int i = 0; i < count; i++) out[i] = readValue(buf, cursor, elemType);
                return out;
            }
        }
    }

    @Override
    public void close() throws IOException {
        try {
            channel.close();
        } finally {
            raf.close();
        }
    }
}
